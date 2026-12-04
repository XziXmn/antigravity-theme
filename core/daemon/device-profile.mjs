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
 * - Preserves a single immutable global original baseline (`device-original.json`).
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

/**
 * Applies a DeviceProfile across all discovered target `storage.json` files for the channel.
 */
export function applyDeviceProfileToHost(profile, opts = {}) {
  const norm = normalizeDeviceProfile(profile);
  if (!norm) return { ok: false, error: 'Invalid device profile', written: [], errors: [] };

  const targets = resolveAllTargetStoragePaths(opts);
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
 * Loads the immutable global original baseline device profile from `userDir/device-original.json`.
 */
export function loadGlobalOriginalProfile(userDir) {
  if (!userDir) return null;
  const baselinePath = path.join(userDir, GLOBAL_BASELINE_FILENAME);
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
export function saveGlobalOriginalProfile(userDir, profile) {
  const norm = normalizeDeviceProfile(profile);
  if (!userDir || !norm) return { ok: false, saved: false };
  const baselinePath = path.join(userDir, GLOBAL_BASELINE_FILENAME);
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
