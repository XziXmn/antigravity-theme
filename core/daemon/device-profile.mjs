/**
 * core/daemon/device-profile.mjs — Per-Account Device Fingerprint Isolation
 *
 * Modeled after Antigravity-Manager's `device.rs` & `db.rs`:
 * - Generates isolated VS Code / Antigravity telemetry fingerprints per account
 *   (`machineId`, `macMachineId`, `devDeviceId`, `sqmId`).
 * - Resolves `storage.json` across Classic / Insiders / IDE directories with
 *   automatic directory & file creation when missing.
 * - Dual-writes nested `telemetry.*` and flat `"telemetry.*"` keys plus
 *   `"storage.serviceMachineId"`, and synchronizes `state.vscdb` `ItemTable`
 *   (`storage.serviceMachineId` and `telemetry.serviceMachineId`).
 * - Antigravity 2.x reads none of that: its real identity lives in
 *   `~/.gemini/antigravity/installation_id`, `antigravity_state.pbtxt` (`installation_uuid`)
 *   and `%APPDATA%/Antigravity/.updaterId`. Those are detected and written here as well.
 * - Preserves immutable global original baselines (`device-original.json` for 1.x,
 *   `device-original-v2.json` for 2.x).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { stripUtf8Bom } from '../shared.mjs';

let defaultDatabaseSync = null;
try {
  const sqliteMod = await import('node:sqlite').catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === 'function') {
    defaultDatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  defaultDatabaseSync = null;
}

export const GLOBAL_BASELINE_FILENAME = 'device-original.json';
export const GLOBAL_V2_BASELINE_FILENAME = 'device-original-v2.json';

/** Shape shared by every real 2.x identifier file. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Keys this theme alone ever wrote into a 1.x `storage.json`. A file holding nothing else has no
 * host state behind it at all (it is our own shell artifact), so 2.x identity must win there.
 */
const V1_THEME_OWNED_KEYS = Object.freeze([
  'telemetry',
  'telemetry.machineId',
  'telemetry.macMachineId',
  'telemetry.devDeviceId',
  'telemetry.sqmId',
  'storage.serviceMachineId'
]);

const ALNUM_LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';

const CLASSIC_STORAGE_FOLDERS = Object.freeze(['Antigravity', 'antigravity']);
const INSIDERS_STORAGE_FOLDERS = Object.freeze(['Antigravity - Insiders', 'antigravity-insiders']);
const IDE_STORAGE_FOLDERS = Object.freeze([
  'Antigravity IDE',
  'antigravity-ide',
  'AntigravityIDE',
  'antigravity_ide'
]);

function randomAlnumLower(length = 32) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALNUM_LOWER[bytes[i] % ALNUM_LOWER.length];
  }
  return out;
}

function generateUuidV4() {
  return crypto.randomUUID().toLowerCase();
}

/**
 * Generates a fresh Cursor/VSCode/Antigravity-style device fingerprint profile.
 */
export function generateDeviceProfile() {
  return {
    machineId: `auth0|user_${randomAlnumLower(32)}`,
    macMachineId: generateUuidV4(),
    devDeviceId: generateUuidV4(),
    sqmId: `{${generateUuidV4().toUpperCase()}}`
  };
}

/**
 * Normalizes and validates a device profile object (supports camelCase and snake_case).
 */
export function normalizeDeviceProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const machineId = String(raw.machineId ?? raw.machine_id ?? '').trim();
  const macMachineId = String(raw.macMachineId ?? raw.mac_machine_id ?? '').trim();
  const devDeviceId = String(raw.devDeviceId ?? raw.dev_device_id ?? '').trim();
  const sqmId = String(raw.sqmId ?? raw.sqm_id ?? '').trim();
  if (!machineId || !macMachineId || !devDeviceId || !sqmId) return null;
  if (
    machineId.length > 160 ||
    macMachineId.length > 160 ||
    devDeviceId.length > 160 ||
    sqmId.length > 160
  ) {
    return null;
  }
  return { machineId, macMachineId, devDeviceId, sqmId };
}

export function profilesEqual(a, b) {
  const na = normalizeDeviceProfile(a);
  const nb = normalizeDeviceProfile(b);
  if (!na || !nb) return false;
  return (
    na.machineId === nb.machineId &&
    na.macMachineId === nb.macMachineId &&
    na.devDeviceId === nb.devDeviceId &&
    na.sqmId === nb.sqmId
  );
}

export function storageJsonSubpath(appRoot) {
  return path.join(appRoot, 'User', 'globalStorage', 'storage.json');
}

/** `{UUID}` → lowercase bare UUID. */
export function stripBracesLower(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const inner = s.startsWith('{') && s.endsWith('}') ? s.slice(1, -1) : s;
  return inner.trim().toLowerCase();
}

/**
 * The 2.x host derives its `machineId` from the state file's `installation_uuid` rather than
 * storing it, so keep an equivalent stable `auth0|user_<32 hex>` value for the same fingerprint.
 */
export function deriveMachineIdFromUuid(uuid) {
  const norm = String(uuid || '').trim().toLowerCase();
  if (!norm) return '';
  return `auth0|user_${crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32)}`;
}

function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.ag.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    // rename can be refused while the host holds the file (EPERM/EBUSY); write through instead.
    fs.writeFileSync(filePath, text, 'utf8');
  }
}

function backupFileWithStamp(filePath, now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backupPath = path.join(path.dirname(filePath), `${path.basename(filePath)}.backup_${stamp}`);
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

export function getDefaultStorageBaseDirs({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = ''
} = {}) {
  if (platform === 'darwin') {
    return [path.join(homeDir, 'Library', 'Application Support')];
  }
  if (platform === 'win32') {
    const base = appDataDir || process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return [base];
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return [xdgConfig];
}

function getFolderSetsForChannel(channel = 'auto') {
  if (channel === 'insiders') {
    return { primary: INSIDERS_STORAGE_FOLDERS, fallback: [] };
  }
  if (channel === 'ide') {
    return { primary: IDE_STORAGE_FOLDERS, fallback: [] };
  }
  if (channel === 'stable' || channel === 'classic') {
    return { primary: CLASSIC_STORAGE_FOLDERS, fallback: IDE_STORAGE_FOLDERS };
  }
  return {
    primary: [...CLASSIC_STORAGE_FOLDERS, ...INSIDERS_STORAGE_FOLDERS],
    fallback: IDE_STORAGE_FOLDERS
  };
}

/**
 * Resolves the primary `storage.json` path (Antigravity-Manager two-pass strategy):
 * Pass 1: Prefer an existing `storage.json` on disk.
 * Pass 2: Fall back to an existing app root folder so fresh installs self-heal on write.
 */
export function resolveStoragePath({
  channel = 'auto',
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = '',
  baseDirs = null,
  storagePath = ''
} = {}) {
  if (storagePath && typeof storagePath === 'string') {
    return path.resolve(storagePath);
  }
  const roots = Array.isArray(baseDirs) && baseDirs.length > 0
    ? baseDirs
    : getDefaultStorageBaseDirs({ platform, homeDir, appDataDir });
  const { primary, fallback } = getFolderSetsForChannel(channel);
  const folderGroups = [primary, fallback].filter((arr) => arr.length > 0);

  for (const folders of folderGroups) {
    for (const base of roots) {
      for (const folder of folders) {
        const candidate = storageJsonSubpath(path.join(base, folder));
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  for (const folders of folderGroups) {
    for (const base of roots) {
      for (const folder of folders) {
        const appRoot = path.join(base, folder);
        if (fs.existsSync(appRoot)) return storageJsonSubpath(appRoot);
      }
    }
  }

  return '';
}

/**
 * Resolves all candidate `storage.json` paths whose app root exists on disk,
 * with the primary path first (deduplicated).
 */
export function resolveAllTargetStoragePaths(opts = {}) {
  if (Array.isArray(opts.storagePaths) && opts.storagePaths.length > 0) {
    return Array.from(new Set(opts.storagePaths.filter(Boolean).map((p) => path.resolve(p))));
  }
  if (opts.storagePath) {
    return [path.resolve(opts.storagePath)];
  }
  const found = [];
  const primary = resolveStoragePath(opts);
  if (primary) found.push(primary);

  const roots = Array.isArray(opts.baseDirs) && opts.baseDirs.length > 0
    ? opts.baseDirs
    : getDefaultStorageBaseDirs(opts);
  const { primary: pFolders, fallback: fFolders } = getFolderSetsForChannel(opts.channel || 'auto');
  for (const folders of [pFolders, fFolders]) {
    for (const base of roots) {
      for (const folder of folders) {
        const appRoot = path.join(base, folder);
        if (!fs.existsSync(appRoot)) continue;
        const candidate = storageJsonSubpath(appRoot);
        if (!found.includes(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * Resolves the three files Antigravity 2.x actually reads for its device identity:
 *   `~/.gemini/antigravity/installation_id`               (devDeviceId)
 *   `~/.gemini/antigravity/antigravity_state.pbtxt`       (installation_uuid → macMachineId)
 *   `%APPDATA%/Antigravity/.updaterId`                    (sqmId)
 *
 * Test sandboxes pass an explicit 1.x `storagePath`/`storagePaths`/`baseDirs`; unless they also
 * point 2.x paths somewhere disposable, never reach into the real home directory from a test.
 */
export function resolveV2DevicePaths(opts = {}) {
  const empty = {
    geminiDir: '',
    installationIdPath: '',
    statePbtxtPath: '',
    updaterIdPath: '',
    appStoragePath: ''
  };
  const hasV1Sandbox =
    Boolean(opts.storagePath) ||
    (Array.isArray(opts.storagePaths) && opts.storagePaths.length > 0) ||
    (Array.isArray(opts.baseDirs) && opts.baseDirs.length > 0);
  const hasV2Sandbox = Boolean(opts.geminiDir || opts.appDataRoot || opts.enableV2);
  if (opts.enableV2 === false || (hasV1Sandbox && !hasV2Sandbox)) return empty;

  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();
  const channel = String(opts.channel || 'auto');
  const geminiDir = opts.geminiDir
    ? path.resolve(opts.geminiDir)
    : path.join(homeDir, '.gemini', channel === 'insiders' ? 'antigravity-insiders' : 'antigravity');
  let appDataRoot = opts.appDataRoot ? path.resolve(opts.appDataRoot) : '';
  if (!appDataRoot) {
    if (platform === 'darwin') {
      appDataRoot = path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
    } else if (platform === 'win32') {
      const roaming = opts.appDataDir || process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
      appDataRoot = path.join(roaming, 'Antigravity');
    } else {
      appDataRoot = path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Antigravity');
    }
  }
  return {
    geminiDir,
    installationIdPath: path.join(geminiDir, 'installation_id'),
    statePbtxtPath: path.join(geminiDir, 'antigravity_state.pbtxt'),
    updaterIdPath: path.join(appDataRoot, '.updaterId'),
    appStoragePath: path.join(appDataRoot, 'app_storage.json')
  };
}

/**
 * A genuine 1.x `storage.json` sits beside a `state.vscdb` or carries host keys beyond the six
 * this theme writes. Without either, the file is a theme-created shell the host never reads.
 */
export function isGenuineV1StorageFile(storagePath) {
  if (!storagePath || !fs.existsSync(storagePath)) return false;
  try {
    if (fs.existsSync(path.join(path.dirname(storagePath), 'state.vscdb'))) return true;
  } catch {}
  try {
    const raw = stripUtf8Bom(fs.readFileSync(storagePath, 'utf8'));
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
    return Object.keys(json).some((key) => !V1_THEME_OWNED_KEYS.includes(key));
  } catch {
    return false;
  }
}

/** Reads the real 2.x identity files (never generates or repairs anything). */
export function readV2DeviceState(opts = {}) {
  const paths = resolveV2DevicePaths(opts);
  const fields = { installationId: '', installationUuid: '', updaterId: '', machineId: '' };
  const existing = { installationId: false, statePbtxt: false, updaterId: false };
  if (!paths.installationIdPath) {
    return { detected: false, paths, profile: null, fields, existing, existingFiles: [] };
  }
  const readText = (target) => {
    try {
      return stripUtf8Bom(fs.readFileSync(target, 'utf8'));
    } catch {
      return '';
    }
  };
  if (fs.existsSync(paths.installationIdPath)) {
    existing.installationId = true;
    fields.installationId = readText(paths.installationIdPath).trim();
  }
  if (fs.existsSync(paths.statePbtxtPath)) {
    existing.statePbtxt = true;
    const pbtxt = readText(paths.statePbtxtPath);
    fields.installationUuid = String(/^\s*installation_uuid\s*:\s*"([^"]+)"/m.exec(pbtxt)?.[1] || '').trim();
  }
  if (fs.existsSync(paths.updaterIdPath)) {
    existing.updaterId = true;
    fields.updaterId = stripBracesLower(readText(paths.updaterIdPath));
  }
  fields.machineId = deriveMachineIdFromUuid(fields.installationUuid);

  const devUuid = UUID_RE.test(fields.installationId) ? fields.installationId.toLowerCase() : '';
  const macUuid = UUID_RE.test(fields.installationUuid) ? fields.installationUuid.toLowerCase() : '';
  const updaterUuid = UUID_RE.test(fields.updaterId) ? fields.updaterId : '';
  // Partial installs are normal (the pbtxt is created on first run): derive a deterministic profile
  // from whatever real file exists rather than reporting "no identity" and writing blind.
  const fallbackUuid = devUuid || macUuid || updaterUuid;
  const devDeviceId = devUuid || fallbackUuid;
  const macMachineId = macUuid || fallbackUuid;
  const sqmId = updaterUuid || fallbackUuid ? `{${(updaterUuid || fallbackUuid).toUpperCase()}}` : '';
  const machineId = deriveMachineIdFromUuid(macMachineId);
  const profile =
    devDeviceId && macMachineId && sqmId && machineId
      ? { machineId, macMachineId, devDeviceId, sqmId }
      : null;
  const existingFiles = [
    existing.installationId ? paths.installationIdPath : '',
    existing.statePbtxt ? paths.statePbtxtPath : '',
    existing.updaterId ? paths.updaterIdPath : ''
  ].filter(Boolean);
  return { detected: existingFiles.length > 0, paths, profile, fields, existing, existingFiles };
}

/**
 * Single synchronous view of the host: which identity generation it actually reads, the live
 * profile, and the files a write must land in.
 */
export function readHostDeviceSnapshot(opts = {}) {
  const storagePaths = resolveAllTargetStoragePaths(opts);
  const storagePath = storagePaths[0] || '';
  const v1Profile = storagePath ? readDeviceProfile(storagePath) : null;
  const v1Genuine = storagePaths.some((candidate) => isGenuineV1StorageFile(candidate));
  const v2 = readV2DeviceState(opts);

  let hostMode;
  if (v2.detected && v1Genuine) hostMode = 'hybrid';
  else if (v2.detected) hostMode = 'v2';
  else if (v1Genuine) hostMode = 'v1';
  else hostMode = v2.paths.installationIdPath ? 'v2' : 'v1';

  const currentStorage =
    hostMode === 'v1' ? v1Profile : v2.profile || (hostMode === 'hybrid' ? v1Profile : null);
  const targetFiles =
    hostMode === 'v1'
      ? storagePaths
      : hostMode === 'hybrid'
      ? Array.from(new Set([...storagePaths, ...v2.existingFiles]))
      : v2.existingFiles.length
      ? v2.existingFiles
      : [v2.paths.installationIdPath, v2.paths.statePbtxtPath, v2.paths.updaterIdPath].filter(Boolean);
  const folderPath =
    hostMode === 'v1' ? (storagePath ? path.dirname(storagePath) : '') : v2.paths.geminiDir || '';
  return {
    hostMode,
    storagePath,
    storagePaths,
    v1Profile,
    v1Genuine,
    v2,
    currentStorage,
    targetFiles,
    folderPath
  };
}

/**
 * Writes a profile into the three real 2.x files. `installation_id` and `.updaterId` are written as
 * exact 36-byte UUIDs without trailing newlines (the host string-compares them), and the pbtxt is
 * only patched in place when it already exists so no other state is ever invented or dropped.
 */
export function writeV2DeviceProfile(profile, opts = {}) {
  const norm = normalizeDeviceProfile(profile);
  if (!norm) return { ok: false, error: 'Invalid device profile', written: [], errors: [] };
  const paths = resolveV2DevicePaths(opts);
  if (!paths.installationIdPath) {
    return { ok: false, error: 'v2_device_paths_not_found', written: [], errors: ['v2_device_paths_not_found'] };
  }
  const written = [];
  const errors = [];
  const writeExact = (target, value) => {
    try {
      atomicWriteText(target, value);
      written.push(target);
    } catch (err) {
      errors.push(`${target}: ${err?.message || err}`);
    }
  };

  writeExact(paths.installationIdPath, stripBracesLower(norm.devDeviceId));
  writeExact(paths.updaterIdPath, stripBracesLower(norm.sqmId));

  let pbtxtWritten = false;
  let pbtxtSkipped = true;
  if (fs.existsSync(paths.statePbtxtPath)) {
    pbtxtSkipped = false;
    try {
      if (opts.backup) backupFileWithStamp(paths.statePbtxtPath);
      const raw = stripUtf8Bom(fs.readFileSync(paths.statePbtxtPath, 'utf8'));
      const re = /^(\s*installation_uuid\s*:\s*")([^"]*)(")/m;
      const next = re.test(raw)
        ? raw.replace(re, `$1${norm.macMachineId.toLowerCase()}$3`)
        : `${raw}${raw.endsWith('\n') || !raw ? '' : '\n'}installation_uuid:  "${norm.macMachineId.toLowerCase()}"\n`;
      atomicWriteText(paths.statePbtxtPath, next);
      written.push(paths.statePbtxtPath);
      pbtxtWritten = true;
    } catch (err) {
      errors.push(`${paths.statePbtxtPath}: ${err?.message || err}`);
    }
  }
  return {
    ok: written.length > 0,
    profile: norm,
    written,
    primaryPath: written[0] || '',
    errors,
    pbtxtWritten,
    pbtxtSkipped
  };
}

/**
 * True when every real file of the host's identity generation matches the bound profile.
 * Missing files are ignored (nothing to compare); at least one real file must exist.
 */
export function profilesMatchHost(boundProfile, snapshot) {
  const norm = normalizeDeviceProfile(boundProfile);
  if (!norm || !snapshot) return false;
  const mode = snapshot.hostMode || 'v1';
  if (mode === 'v1') return profilesEqual(norm, snapshot.v1Profile);

  const v2 = snapshot.v2;
  if (!v2 || !v2.detected) return false;
  const same = (actual, expected) =>
    Boolean(actual) && String(actual).toLowerCase() === String(expected).toLowerCase();
  const checks = [];
  if (v2.existing.installationId) checks.push(same(v2.fields.installationId, norm.devDeviceId));
  if (v2.existing.statePbtxt) checks.push(same(v2.fields.installationUuid, norm.macMachineId));
  if (v2.existing.updaterId) checks.push(same(v2.fields.updaterId, stripBracesLower(norm.sqmId)));
  if (checks.length === 0 || checks.some((ok) => !ok)) return false;
  if (mode === 'hybrid') return profilesEqual(norm, snapshot.v1Profile);
  return true;
}

/**
 * Reads a DeviceProfile from `storage.json` (supports nested `telemetry.*` and flat `"telemetry.*"`).
 */
export function readDeviceProfile(storagePath) {
  if (!storagePath || !fs.existsSync(storagePath)) return null;
  try {
    const raw = stripUtf8Bom(fs.readFileSync(storagePath, 'utf8'));
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;

    const getField = (key) => {
      if (json.telemetry && typeof json.telemetry === 'object' && typeof json.telemetry[key] === 'string') {
        return json.telemetry[key];
      }
      if (typeof json[`telemetry.${key}`] === 'string') {
        return json[`telemetry.${key}`];
      }
      return '';
    };

    return normalizeDeviceProfile({
      machineId: getField('machineId'),
      macMachineId: getField('macMachineId'),
      devDeviceId: getField('devDeviceId'),
      sqmId: getField('sqmId')
    });
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.ag.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Synchronizes `storage.serviceMachineId` and `telemetry.serviceMachineId` in `state.vscdb`
 * sitting next to `storage.json` (if the database exists and SQLite is available).
 */
export function syncStateDbServiceMachineIds(storagePath, profile, { getDatabaseSync = null } = {}) {
  const norm = normalizeDeviceProfile(profile);
  if (!storagePath || !norm) return { ok: false, skipped: true, reason: 'invalid_input' };
  const dbPath = path.join(path.dirname(storagePath), 'state.vscdb');
  if (!fs.existsSync(dbPath)) {
    return { ok: true, skipped: true, reason: 'state_db_missing', dbPath };
  }
  const DatabaseSync =
    typeof getDatabaseSync === 'function'
      ? getDatabaseSync()
      : getDatabaseSync === false
      ? null
      : defaultDatabaseSync;
  if (!DatabaseSync) {
    return { ok: true, skipped: true, reason: 'sqlite_unavailable', dbPath };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { timeout: 500 });
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    const stmt = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
    stmt.run('storage.serviceMachineId', norm.devDeviceId);
    stmt.run('telemetry.serviceMachineId', norm.macMachineId);
    return { ok: true, skipped: false, dbPath };
  } catch (err) {
    return { ok: false, skipped: false, dbPath, error: err?.message || String(err) };
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
}

/**
 * Creates a timestamped backup of `storage.json` in the same directory.
 */
export function backupStorageFile(storagePath, now = new Date()) {
  if (!storagePath || !fs.existsSync(storagePath)) {
    return { ok: false, error: 'storage_json_missing' };
  }
  try {
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const backupPath = path.join(path.dirname(storagePath), `storage.json.backup_${stamp}`);
    fs.copyFileSync(storagePath, backupPath);
    return { ok: true, backupPath };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Lists timestamped `storage.json.backup_*` files sorted newest-first.
 */
export function listStorageBackups(storagePath) {
  if (!storagePath) return [];
  const dir = path.dirname(storagePath);
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('storage.json.backup_'))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {}
        return { name, path: full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

/**
 * Writes a DeviceProfile to `storage.json` (auto-creating missing directories/file)
 * and synchronizes adjacent `state.vscdb` machine IDs when present.
 */
export function writeDeviceProfile(
  storagePath,
  profile,
  { getDatabaseSync = null, backup = false } = {}
) {
  const norm = normalizeDeviceProfile(profile);
  if (!norm) return { ok: false, error: 'Invalid device profile' };
  if (!storagePath) return { ok: false, error: 'storage_json_not_found' };

  let json = {};
  if (fs.existsSync(storagePath)) {
    try {
      const raw = stripUtf8Bom(fs.readFileSync(storagePath, 'utf8'));
      const parsed = raw.trim() ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'storage.json top level is not an object' };
      }
      json = parsed;
      if (backup) backupStorageFile(storagePath);
    } catch (err) {
      return { ok: false, error: `Failed to parse storage.json: ${err?.message || err}` };
    }
  }

  if (!json.telemetry || typeof json.telemetry !== 'object' || Array.isArray(json.telemetry)) {
    json.telemetry = {};
  }
  json.telemetry.machineId = norm.machineId;
  json.telemetry.macMachineId = norm.macMachineId;
  json.telemetry.devDeviceId = norm.devDeviceId;
  json.telemetry.sqmId = norm.sqmId;

  // Also write flat keys for full compatibility across VS Code / Antigravity versions.
  json['telemetry.machineId'] = norm.machineId;
  json['telemetry.macMachineId'] = norm.macMachineId;
  json['telemetry.devDeviceId'] = norm.devDeviceId;
  json['telemetry.sqmId'] = norm.sqmId;
  json['storage.serviceMachineId'] = norm.devDeviceId;

  try {
    atomicWriteJson(storagePath, json);
  } catch (err) {
    return { ok: false, error: `Failed to write storage.json: ${err?.message || err}` };
  }

  const dbSync = syncStateDbServiceMachineIds(storagePath, norm, { getDatabaseSync });
  return { ok: true, storagePath, profile: norm, dbSync };
}

/** Applies a DeviceProfile to every discovered 1.x `storage.json` target. */
function writeV1Targets(norm, targets, opts = {}) {
  if (targets.length === 0) {
    return { ok: false, error: 'storage_json_not_found', written: [], errors: ['storage_json_not_found'] };
  }
  const written = [];
  const errors = [];
  for (const target of targets) {
    const res = writeDeviceProfile(target, norm, {
      getDatabaseSync: opts.getDatabaseSync || null,
      backup: Boolean(opts.backup)
    });
    if (res.ok) written.push(target);
    else errors.push(`${target}: ${res.error}`);
  }
  return {
    ok: written.length > 0,
    profile: norm,
    written,
    primaryPath: written[0] || targets[0],
    errors
  };
}

/**
 * Applies a DeviceProfile to the generation of identity files the running host actually reads:
 * 1.x `storage.json` (untouched legacy behavior), the 2.x UUID files, or both on a hybrid host.
 */
export function applyDeviceProfileToHost(profile, opts = {}) {
  const norm = normalizeDeviceProfile(profile);
  if (!norm) return { ok: false, error: 'Invalid device profile', written: [], errors: [] };

  const snapshot = readHostDeviceSnapshot(opts);
  const hostMode = opts.forceHostMode || snapshot.hostMode || 'v1';

  if (hostMode === 'v2') {
    return { ...writeV2DeviceProfile(norm, opts), hostMode };
  }

  const v1Res = writeV1Targets(norm, snapshot.storagePaths, opts);
  if (hostMode === 'hybrid') {
    const v2Res = writeV2DeviceProfile(norm, opts);
    const written = [...(v1Res.written || []), ...(v2Res.written || [])];
    return {
      ok: (v1Res.written || []).length > 0 || (v2Res.written || []).length > 0,
      hostMode,
      profile: norm,
      written,
      primaryPath: v2Res.primaryPath || v1Res.primaryPath || '',
      errors: [...(v1Res.errors || []), ...(v2Res.errors || [])],
      pbtxtWritten: v2Res.pbtxtWritten,
      pbtxtSkipped: v2Res.pbtxtSkipped
    };
  }
  return { ...v1Res, hostMode };
}

function baselineFilenameForMode(mode) {
  return String(mode || 'v1').toLowerCase() === 'v1' ? GLOBAL_BASELINE_FILENAME : GLOBAL_V2_BASELINE_FILENAME;
}

/**
 * Loads the immutable global original baseline device profile (`device-original.json` for 1.x,
 * `device-original-v2.json` for the real 2.x identity).
 */
export function loadGlobalOriginalProfile(userDir, { mode = 'v1' } = {}) {
  if (!userDir) return null;
  const baselinePath = path.join(userDir, baselineFilenameForMode(mode));
  if (!fs.existsSync(baselinePath)) return null;
  try {
    const raw = stripUtf8Bom(fs.readFileSync(baselinePath, 'utf8'));
    return normalizeDeviceProfile(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Saves the global original baseline device profile once (never overwrites an existing baseline).
 */
export function saveGlobalOriginalProfile(userDir, profile, { mode = 'v1' } = {}) {
  const norm = normalizeDeviceProfile(profile);
  if (!userDir || !norm) return { ok: false, saved: false };
  const baselinePath = path.join(userDir, baselineFilenameForMode(mode));
  if (fs.existsSync(baselinePath)) {
    return { ok: true, saved: false, alreadyExists: true, path: baselinePath };
  }
  try {
    atomicWriteJson(baselinePath, norm);
    return { ok: true, saved: true, path: baselinePath };
  } catch (err) {
    return { ok: false, saved: false, error: err?.message || String(err) };
  }
}

/**
 * Sanitizes a persisted `deviceHistory` array loaded from `accounts.json`.
 */
export function sanitizeDeviceHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const out = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') continue;
    const profile = normalizeDeviceProfile(item.profile);
    if (!profile) continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateUuidV4();
    const createdAt = Number.isFinite(Number(item.createdAt ?? item.created_at))
      ? Number(item.createdAt ?? item.created_at)
      : 0;
    const label = String(item.label || 'generated').trim().slice(0, 60) || 'generated';
    out.push({
      id,
      createdAt,
      label,
      profile,
      isCurrent: Boolean(item.isCurrent ?? item.is_current)
    });
  }
  return out;
}
