/**
 * core/daemon/prompt-suggest.mjs — Claude Code-style Background Prompt Suggestion Engine
 *
 * Uses a persistent `agy --input-format stream-json --output-format stream-json`
 * worker powered by the user's Antigravity account (zero external API key,
 * zero sidebar conversation pollution, prompt-cache accelerated).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseProto } from './protobuf.mjs';

const execFileAsync = promisify(execFile);

const MAX_TURNS_PER_WORKER = 40;
const WARMUP_TIMEOUT_MS = 75000;
const TURN_TIMEOUT_MS = 30000;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 25000;
const CACHE_LIMIT = 100;
const SAFE_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORPHAN_PROMPT_SUGGEST_HEADER_RE = /^你是一个(?:无状态的)?聊天输入框(?:的)?「下一句(?:提示词|用户消息)预测器」/;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_WAL_TEMP_COPY_BYTES = 16 * 1024 * 1024;
const PROMPT_SUGGEST_WORKDIR_NAME = 'ag-codex-prompt-suggest';
const MAX_BRAIN_TRANSCRIPT_PROBE_BYTES = 16384;

export const DEFAULT_PROMPT_SUGGESTION_MODEL = 'gemini-4-hydrogen-low';
const DEPRECATED_UTILITY_MODEL_RE = /^(?:gemini-3\.8-flash-|gpt-oss-120b-)/i;

const EFFORT_RANK = Object.freeze({
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8
});

const EFFORT_DISPLAY = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent'
});

export const DEFAULT_MODEL_FAMILIES = Object.freeze([
  {
    key: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    recommended: true,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-4-hydrogen-low' },
      { label: 'Medium', id: 'gemini-4-hydrogen-medium' },
      { label: 'High', id: 'gemini-4-hydrogen-high' },
      { label: 'Extra High', id: 'gemini-4-hydrogen-xhigh' }
    ]
  },
  {
    key: 'gemini-helium',
    name: 'Gemini Helium',
    recommended: false,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-helium-low' },
      { label: 'Medium', id: 'gemini-helium-medium' },
      { label: 'High', id: 'gemini-helium-high' },
      { label: 'Extra High', id: 'gemini-helium-xhigh' }
    ]
  },
  {
    key: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-carbon-low' },
      { label: 'Medium', id: 'gemini-4-carbon-medium' },
      { label: 'High', id: 'gemini-4-carbon-high' }
    ]
  },
  {
    key: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-neon-low' },
      { label: 'Medium', id: 'gemini-4-neon-medium' },
      { label: 'High', id: 'gemini-4-neon-high' },
      { label: 'Extra High', id: 'gemini-4-neon-xhigh' }
    ]
  },
  {
    key: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-sonnet-5-5-low' },
      { label: 'Medium', id: 'claude-sonnet-5-5-medium' },
      { label: 'High', id: 'claude-sonnet-5-5-high' }
    ]
  },
  {
    key: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-opus-5-5-low' },
      { label: 'Medium', id: 'claude-opus-5-5-medium' },
      { label: 'High', id: 'claude-opus-5-5-high' }
    ]
  }
]);

export function pickLightweightModelFromFamilies(families, fallback = DEFAULT_PROMPT_SUGGESTION_MODEL) {
  const list = Array.isArray(families) ? families : [];
  const preferredFam =
    list.find((f) => f && f.recommended) ||
    list.find((f) => f && /gemini.*flash/i.test(String(f.name || f.key || ''))) ||
    list.find((f) => f && /gemini.*helium/i.test(String(f.name || f.key || ''))) ||
    list.find((f) => f && /gemini.*hydrogen/i.test(String(f.name || f.key || ''))) ||
    list.find((f) => f && /gemini/i.test(String(f.name || f.key || ''))) ||
    list[0];
  if (!preferredFam) return fallback;
  if (preferredFam.singleId) return String(preferredFam.singleId);
  const efforts = Array.isArray(preferredFam.efforts) ? preferredFam.efforts : [];
  if (efforts.length === 0) return fallback;
  const low = efforts.find((e) => e && /low/i.test(String(e.label || e.id || '')));
  return String((low || efforts[0]).id || fallback);
}

export function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max|ultra|persistent)$/);
  return m ? m[1] : 'low';
}

function normalizeEffortKey(raw) {
  const low = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (low === 'minimal') return 'minimal';
  if (low === 'low') return 'low';
  if (low === 'medium') return 'medium';
  if (low === 'high') return 'high';
  if (low === 'xhigh' || low === 'extrahigh' || low === 'extra') return 'xhigh';
  if (low === 'max') return 'max';
  if (low === 'ultra') return 'ultra';
  if (low === 'persistent') return 'persistent';
  return '';
}

export function parseAgyModelsOutput(rawOutput, { includeOrchestrator = false } = {}) {
  const cleaned = String(rawOutput || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1].trim();
    })
    .filter(Boolean);

  const familyMap = new Map();
  const seenIds = new Set();

  for (const line of cleaned) {
    // Antigravity <=2.35 uses multi-space padding; 2.36.0+ separates columns with a single tab (\t).
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})(?:[ \t]*\t+|\s{2,})(.+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const displayName = m[2].trim();
    if (!id || !displayName || seenIds.has(id)) continue;
    if (!includeOrchestrator && (/orchestrator/i.test(id) || /^Orchestrator\b/i.test(displayName))) {
      continue;
    }
    seenIds.add(id);

    const effMatch = displayName.match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra\s*High|Max|Ultra|Persistent)\)\s*$/i);
    const baseName = effMatch ? effMatch[1].trim() : displayName;
    const effKey = effMatch ? normalizeEffortKey(effMatch[2]) : '';
    const familyKey = baseName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') || id;

    let fam = familyMap.get(familyKey);
    if (!fam) {
      fam = {
        key: familyKey,
        name: baseName,
        rawSingleName: displayName,
        recommended: false,
        entries: []
      };
      familyMap.set(familyKey, fam);
    }
    fam.entries.push({
      id,
      displayName,
      effKey,
      label: effKey ? EFFORT_DISPLAY[effKey] : ''
    });
  }

  const familyValues = Array.from(familyMap.values());
  // Exactly one family may carry the recommended badge, otherwise the picker
  // shows several "recommended" rows and the default model becomes ambiguous.
  const recFam =
    familyValues.find((f) => /gemini(?:\s*4)?\s*helium/i.test(f.name)) ||
    familyValues.find((f) => /gemini(?:\s*4)?\s*hydrogen/i.test(f.name)) ||
    familyValues.find((f) => /gemini\s*3\.8\s*flash/i.test(f.name)) ||
    familyValues.find((f) => /gemini[\s\S]*flash/i.test(f.name)) ||
    familyValues.find((f) => /gemini[\s\S]*hydrogen/i.test(f.name));
  if (recFam) recFam.recommended = true;

  const families = [];
  for (const fam of familyValues) {
    const hasDistinctEfforts = fam.entries.length > 1 && fam.entries.every((e) => Boolean(e.effKey));
    if (hasDistinctEfforts) {
      fam.entries.sort((a, b) => (EFFORT_RANK[a.effKey] || 99) - (EFFORT_RANK[b.effKey] || 99));
      const defaultEntry =
        (fam.recommended && fam.entries.find((e) => e.effKey === 'low')) ||
        fam.entries.find((e) => e.effKey === 'medium') ||
        fam.entries[0];
      families.push({
        key: fam.key,
        name: fam.name,
        recommended: fam.recommended,
        defaultEffort: defaultEntry ? defaultEntry.label : '',
        efforts: fam.entries.map((e) => ({ label: e.label, id: e.id }))
      });
    } else {
      const first = fam.entries[0];
      families.push({
        key: fam.key,
        name: first.displayName,
        recommended: fam.recommended,
        singleId: first.id,
        efforts: []
      });
    }
  }

  families.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return 0;
  });

  return families;
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句提示词预测器」（类似 Claude Code 的 Prompt Suggestions）。',
  '每条消息仅包含一个独立的 <independent_dialogue_snapshot> 对话快照；请彻底忽略本进程之前所有轮次的内容、路径与任务，严禁跨会话带入信息。',
  '请站在快照中「用户」对 AI 下达指令的第一人称视角，预测用户下一步最自然、最具体的一句后续指令或拍板回复：',
  '1. 【按任务推进预测】围绕快照中尚未完成的自然下一步预测（切勿重复助手刚执行完的动作）：如刚定位问题或给出方案待拍板、刚改完代码待测试或本地生效、刚验证通过待收尾或关联检查、或助手正等待用户确认选项；即便助手以陈述句结尾，只要存在明确高把握的下一步，就应给出具体指令。',
  '2. 【宁缺毋滥与禁万金油】若闲聊致谢已收尾、独立问答已完整解答且无后续动作、或仅凭当前快照没有高把握的具体下一步，直接输出 NONE；若只能想到「继续」「好的」「谢谢」「还有其他问题吗」这类空洞套话，也直接输出 NONE。',
  '3. 【用户口吻与纯文本格式】必须写成用户发给助手的话，严禁反串成助手口吻反问或提供服务（如「需要我帮你…吗？」）；只输出预测的那一句话本身，不要前缀、引号、解释、编号、Markdown 或换行，保持与当前快照用户语言一致（中文控制在 4~28 字以内，英文控制在 3~14 词以内），且绝对不要调用任何工具。'
].join('\n');

function escapeSnapshotTagContent(text) {
  return String(text || '')
    .replace(/<independent_dialogue_snapshot(?=\s|>|\/|$)/gi, '<independent_dialogue_snapshot_escaped')
    .replace(/<\/independent_dialogue_snapshot(?=\s*>)/gi, '</independent_dialogue_snapshot_escaped')
    .trim();
}

export function buildPromptSuggestionPrompt({
  conversationId = '',
  turnSeq = 0,
  lastUser = '',
  lastAssistant = ''
} = {}) {
  const safeCid = String(conversationId || '')
    .replace(/[^a-zA-Z0-9._:/-]/g, '')
    .slice(0, 64);
  const attrs = [];
  if (turnSeq > 0) attrs.push(`request="${turnSeq}"`);
  if (safeCid) attrs.push(`session="${safeCid}"`);
  const openTag =
    attrs.length > 0
      ? `<independent_dialogue_snapshot ${attrs.join(' ')}>`
      : '<independent_dialogue_snapshot>';
  const safeUser = escapeSnapshotTagContent(lastUser);
  const safeAssistant = escapeSnapshotTagContent(lastAssistant);

  return [
    '[独立会话快照：彻底忽略此前所有历史轮次与项目背景，仅依据下方快照预测]',
    openTag,
    safeUser ? `用户：${safeUser}` : '',
    `助手：${safeAssistant}`,
    '</independent_dialogue_snapshot>',
    '站在用户视角，仅基于上方 <independent_dialogue_snapshot> 输出下一步最自然的具体指令（中文 4~28 字 / 英文 3~14 词，禁空洞套话与助手反问口吻，无引号无解释；若无高把握下一步则输出 NONE）：'
  ]
    .filter(Boolean)
    .join('\n');
}

export function cleanPromptSuggestionText(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!text) return '';
  text = text
    .replace(/^["'“”‘’`⟫>:\-\s]+/, '')
    .replace(/["'“”‘’`]+$/, '')
    .trim();
  if (!text || /^none$/i.test(text) || /^无$/i.test(text) || text.length < 2 || text.length > 60) {
    return '';
  }
  return text;
}

export function resolveAgyCliBinary({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const isWin = platform === 'win32';
  const candidates = [
    env.AGY_BIN,
    ...(isWin
      ? [
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd'),
          path.join(env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'bin', 'agy.exe')
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ])
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found) return found;
    }
  } catch {}

  return '';
}

const STOP_KILL_TIMEOUT_MS = 4000;
const RESTART_GRACE_MS = 150;
const MAX_QUEUE_SIZE = 6;

function isChildAlive(child) {
  return Boolean(
    child &&
      (child.exitCode === null || child.exitCode === undefined) &&
      (child.signalCode === null || child.signalCode === undefined)
  );
}

/**
 * Windows 上 `child.kill()` 只拿到直接子进程，`agy` 派生出来的 MCP 子进程会变成孤儿；
 * 必须用 `taskkill /T` 连整棵树一起收掉。其他平台继续走信号。
 */
function killWindowsProcessTree(
  pid,
  { sync = false, allowRealTaskkill = true, winTreeKillImpl = null, onAsyncFailure = null } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (typeof winTreeKillImpl === 'function') {
    try {
      return winTreeKillImpl(pid, { sync: Boolean(sync) }) !== false;
    } catch {
      return false;
    }
  }
  if (!allowRealTaskkill) return false;
  const args = ['/PID', String(pid), '/T', '/F'];
  if (sync) {
    try {
      const res = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 4000 });
      return !res?.error && res?.status === 0;
    } catch {
      return false;
    }
  }
  try {
    execFile('taskkill', args, { windowsHide: true, timeout: 4000 }, (err) => {
      if (err && typeof onAsyncFailure === 'function') onAsyncFailure(err);
    });
    return true;
  } catch {
    return false;
  }
}

function extractFirstUserPrompt(payload) {
  if (!(payload instanceof Uint8Array)) return '';
  const user = parseProto(payload).get(19);
  const text = user instanceof Uint8Array ? parseProto(user).get(2) : undefined;
  if (text instanceof Uint8Array) return Buffer.from(text).toString('utf8').trim();

  // Older payloads can wrap the user text differently. Use the first text chunk.
  return Buffer.from(user instanceof Uint8Array ? user : payload)
    .toString('utf8')
    .split(/[\x00-\x08\x0e-\x1f\x7f-\x9f\ufffd]+/u)
    .find((chunk) => chunk.trim())?.trim() || '';
}

function readSqliteHeaderInfo(dbPath, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(dbPath, 'r');
    const buf = Buffer.alloc(20);
    const bytesRead = fsImpl.readSync(fd, buf, 0, 20, 0);
    if (bytesRead < 20 || !buf.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
      return { valid: false, isWal: false };
    }
    return { valid: true, isWal: buf[18] === 2 || buf[19] === 2 };
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

export function formatShellCommand(bin, useShell) {
  const raw = String(bin || '');
  if (!useShell || !raw) return raw;
  if (raw.startsWith('"') && raw.endsWith('"')) return raw;
  return /[\s&()^%!;,=]/.test(raw) ? `"${raw}"` : raw;
}

export function ensurePromptSuggestWorkDir({
  tmpDir = os.tmpdir(),
  platform = process.platform,
  fsImpl = fs,
  pathImpl = path,
  uid = typeof process.getuid === 'function' ? process.getuid() : null
} = {}) {
  const baseDir = tmpDir || os.tmpdir();
  const dirName =
    platform === 'linux' && Number.isInteger(uid)
      ? `${PROMPT_SUGGEST_WORKDIR_NAME}-${uid}`
      : PROMPT_SUGGEST_WORKDIR_NAME;
  const workDir = pathImpl.join(baseDir, dirName);
  try {
    const existing = fsImpl.lstatSync(workDir, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        return baseDir;
      }
      if (
        platform !== 'win32' &&
        Number.isInteger(uid) &&
        Number.isInteger(existing.uid) &&
        existing.uid !== uid
      ) {
        return baseDir;
      }
      return workDir;
    }
    fsImpl.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    return workDir;
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return baseDir;
  }
}

export async function cleanOrphanedPromptSuggestDbs({
  conversationsDir,
  getDatabaseSync,
  excludeIds,
  agyBin = '',
  platform = process.platform,
  tmpDir = os.tmpdir(),
  execFileImpl = execFileAsync,
  allowRealCli = true,
  chunkSize = 20,
  cliTimeoutMs = 15_000,
  minAgeMs = 60_000,
  maxScan = 500,
  yieldEvery = 16,
  isCancelled = null,
  now = () => Date.now(),
  fsImpl = fs
} = {}) {
  const result = { scanned: 0, cleaned: 0, bytesReclaimed: 0, skipped: 0 };
  if (!conversationsDir || !fsImpl.existsSync(conversationsDir) || maxScan <= 0) return result;

  let dir;
  let DatabaseSync;
  try {
    DatabaseSync = getDatabaseSync?.();
    if (!DatabaseSync) return result;
    dir = fsImpl.opendirSync(conversationsDir);
  } catch {
    return result;
  }

  const excluded = new Set(Array.from(excludeIds || [], (cid) => cid.toLowerCase()));
  const cutoff = now() - minAgeMs;
  const stat = (file) => fsImpl.lstatSync(file, { throwIfNoEntry: false });

  function isUnchangedOrphan(item) {
    const latestDb = stat(item.dbPath);
    const latestWal = stat(item.walPath);
    if (
      !latestDb?.isFile() ||
      latestDb.ino !== item.ino ||
      latestDb.mtimeMs > cutoff ||
      (latestWal && (!latestWal.isFile() || latestWal.mtimeMs > cutoff))
    ) {
      return null;
    }
    return latestDb;
  }

  let uriImmutableSupported = null;

  function checkUriImmutableSupport() {
    if (uriImmutableSupported !== null) return uriImmutableSupported;
    let probeDb = null;
    try {
      probeDb = new DatabaseSync('file::memory:?immutable=1', { readOnly: true });
      uriImmutableSupported = true;
    } catch {
      uriImmutableSupported = false;
    } finally {
      if (probeDb) {
        try { probeDb.close(); } catch {}
      }
    }
    return uriImmutableSupported;
  }

  function openReadOnlyDb(dbPath, dbStat, walStat) {
    const header = readSqliteHeaderInfo(dbPath, fsImpl);
    if (!header.valid) return null;

    // Rollback-journal DBs and WAL DBs with an active non-empty -wal can be opened directly by path.
    if (!header.isWal || (walStat && walStat.size > 0)) {
      return { db: new DatabaseSync(dbPath, { readOnly: true }), tempDir: '' };
    }

    // Cleanly closed WAL-mode DBs have no -wal (or 0-byte -wal); plain readOnly open would create a
    // fresh 0-byte -wal with mtime=now, tripping the recency guard and littering sidecars on ordinary DBs.
    // Prefer SQLite URI ?immutable=1 (Node >= 22.15), falling back to a temp copy on Node 22.13–22.14.
    if (checkUriImmutableSupport()) {
      return {
        db: new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true }),
        tempDir: ''
      };
    }

    if (dbStat.size > MAX_WAL_TEMP_COPY_BYTES) return null;
    const tempDir = fsImpl.mkdtempSync(path.join(tmpDir || os.tmpdir(), 'ag-orphan-check-'));
    const tempDbPath = path.join(tempDir, 'check.db');
    try {
      fsImpl.copyFileSync(dbPath, tempDbPath);
      return { db: new DatabaseSync(tempDbPath, { readOnly: true }), tempDir };
    } catch (err) {
      try { fsImpl.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }

  function inspectCandidate(dbPath, cid) {
    if (excluded.has(cid.toLowerCase())) return null;
    const walPath = `${dbPath}-wal`;
    const dbStat = stat(dbPath);
    const walStat = stat(walPath);
    if (!dbStat?.isFile() || dbStat.mtimeMs > cutoff ||
      (walStat && (!walStat.isFile() || walStat.mtimeMs > cutoff))) return null;

    const handle = openReadOnlyDb(dbPath, dbStat, walStat);
    if (!handle) return null;
    let row;
    try {
      // Apply the size limit after selecting the first user step.
      row = handle.db.prepare(
        'SELECT step_payload FROM (SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1) WHERE length(step_payload) <= 65536'
      ).get();
    } finally {
      handle.db.close();
      if (handle.tempDir) {
        try { fsImpl.rmSync(handle.tempDir, { recursive: true, force: true }); } catch {}
      }
    }
    if (!ORPHAN_PROMPT_SUGGEST_HEADER_RE.test(extractFirstUserPrompt(row?.step_payload))) return null;
    return { cid, dbPath, walPath, ino: dbStat.ino };
  }

  const matched = [];
  const yieldStride = Math.max(1, Number(yieldEvery) || 16);
  try {
    // Bound directory reads too, allowing for two SQLite sidecars per DB.
    for (let i = 0; i < maxScan * 3 && result.scanned < maxScan; i += 1) {
      if (typeof isCancelled === 'function' && isCancelled()) break;
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isFile() || entry.name.slice(-3).toLowerCase() !== '.db') continue;
      const cid = entry.name.slice(0, -3);
      if (cid.length !== 36 || !SAFE_CONVERSATION_ID_RE.test(cid)) continue;
      result.scanned += 1;
      try {
        const candidate = inspectCandidate(path.join(conversationsDir, entry.name), cid);
        if (candidate) {
          matched.push(candidate);
        } else {
          result.skipped += 1;
        }
      } catch {
        result.skipped += 1;
      }
      if (result.scanned % yieldStride === 0 && result.scanned < maxScan) {
        await new Promise((r) => setImmediate(r));
      }
    }
  } catch {
    // A directory read can fail if it disappears during the sweep.
  } finally {
    try { dir.closeSync(); } catch {}
  }

  if (matched.length === 0 || (typeof isCancelled === 'function' && isCancelled())) return result;

  const canUseCli = Boolean(
    agyBin &&
      typeof execFileImpl === 'function' &&
      (allowRealCli || execFileImpl !== execFileAsync)
  );
  const remaining = [];

  if (canUseCli) {
    const isWin = platform === 'win32';
    const extraPath = isWin
      ? ''
      : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
    const useShell = isWin && /\.(cmd|bat)$/i.test(agyBin);
    const cliWorkDir = ensurePromptSuggestWorkDir({ tmpDir, platform, fsImpl });
    const stepSize = Math.max(1, Number(chunkSize) || 20);
    for (let i = 0; i < matched.length; i += stepSize) {
      const liveChunk = [];
      for (const item of matched.slice(i, i + stepSize)) {
        const latestDb = isUnchangedOrphan(item);
        if (!latestDb) {
          result.skipped += 1;
          continue;
        }
        const walSize = stat(item.walPath)?.size || 0;
        const shmSize = stat(`${item.dbPath}-shm`)?.size || 0;
        liveChunk.push({ ...item, expectedBytes: latestDb.size + walSize + shmSize });
      }
      if (liveChunk.length === 0) continue;
      try {
        await execFileImpl(
          formatShellCommand(agyBin, useShell),
          ['conversations', 'clean', '--yes', ...liveChunk.map((item) => item.cid)],
          {
            cwd: cliWorkDir,
            timeout: cliTimeoutMs,
            maxBuffer: 512 * 1024,
            shell: useShell,
            windowsHide: true,
            env: {
              ...process.env,
              PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
            }
          }
        );
      } catch {}
      for (const item of liveChunk) {
        if (!stat(item.dbPath)) {
          result.cleaned += 1;
          result.bytesReclaimed += item.expectedBytes;
        } else {
          remaining.push(item);
        }
      }
    }
  } else {
    remaining.push(...matched);
  }

  for (const item of remaining) {
    try {
      const latestDb = isUnchangedOrphan(item);
      if (!latestDb) {
        result.skipped += 1;
        continue;
      }
      fsImpl.rmSync(item.dbPath, { force: true });
      result.bytesReclaimed += latestDb.size;
      for (const file of [item.walPath, `${item.dbPath}-shm`]) {
        try {
          const sidecar = stat(file);
          if (!sidecar?.isFile()) continue;
          fsImpl.rmSync(file, { force: true });
          result.bytesReclaimed += sidecar.size;
        } catch {}
      }
      result.cleaned += 1;
    } catch {
      result.skipped += 1;
    }
  }

  return result;
}

function readFirstBrainTranscriptPrompt(transcriptPath, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(MAX_BRAIN_TRANSCRIPT_PROBE_BYTES);
    const bytesRead = fsImpl.readSync(fd, buf, 0, MAX_BRAIN_TRANSCRIPT_PROBE_BYTES, 0);
    if (bytesRead <= 0) return '';
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const newlineIdx = text.indexOf('\n');
    if (newlineIdx === -1 && bytesRead === MAX_BRAIN_TRANSCRIPT_PROBE_BYTES) {
      return '';
    }
    const firstLine = (newlineIdx === -1 ? text : text.slice(0, newlineIdx)).trim();
    if (!firstLine) return '';
    const parsed = JSON.parse(firstLine);
    if (!parsed || parsed.type !== 'USER_INPUT' || typeof parsed.content !== 'string') {
      return '';
    }
    return parsed.content.replace(/^<USER_REQUEST>\s*/i, '').trim();
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return '';
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

export async function cleanOrphanedPromptSuggestBrains({
  brainDir,
  conversationsDir = '',
  excludeIds,
  minAgeMs = 60_000,
  maxScan = 500,
  yieldEvery = 16,
  isCancelled = null,
  now = () => Date.now(),
  fsImpl = fs
} = {}) {
  const result = { scanned: 0, cleaned: 0, skipped: 0 };
  if (!brainDir || !fsImpl.existsSync(brainDir) || maxScan <= 0) return result;

  let dir;
  try {
    dir = fsImpl.opendirSync(brainDir);
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return result;
  }

  const excluded = new Set(Array.from(excludeIds || [], (cid) => cid.toLowerCase()));
  const cutoff = now() - minAgeMs;
  const stat = (file) => fsImpl.lstatSync(file, { throwIfNoEntry: false });
  const yieldStride = Math.max(1, Number(yieldEvery) || 16);
  const matched = [];

  try {
    for (let i = 0; i < maxScan * 3 && result.scanned < maxScan; i += 1) {
      if (typeof isCancelled === 'function' && isCancelled()) break;
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isDirectory()) continue;
      const cid = entry.name;
      if (cid.length !== 36 || !SAFE_CONVERSATION_ID_RE.test(cid)) continue;
      result.scanned += 1;

      try {
        if (excluded.has(cid.toLowerCase())) {
          result.skipped += 1;
          continue;
        }
        const dirPath = path.join(brainDir, cid);
        const dirStat = stat(dirPath);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.mtimeMs > cutoff) {
          result.skipped += 1;
          continue;
        }
        if (conversationsDir && stat(path.join(conversationsDir, `${cid}.db`))) {
          result.skipped += 1;
          continue;
        }
        const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
        const trStat = stat(transcriptPath);
        if (!trStat || trStat.isSymbolicLink() || !trStat.isFile() || trStat.mtimeMs > cutoff) {
          result.skipped += 1;
          continue;
        }
        const promptText = readFirstBrainTranscriptPrompt(transcriptPath, fsImpl);
        if (!ORPHAN_PROMPT_SUGGEST_HEADER_RE.test(promptText)) {
          result.skipped += 1;
          continue;
        }
        matched.push({ cid, dirPath, transcriptPath, ino: dirStat.ino });
      } catch (err) {
        if (err instanceof TypeError) throw err;
        result.skipped += 1;
      }

      if (result.scanned % yieldStride === 0 && result.scanned < maxScan) {
        await new Promise((r) => setImmediate(r));
      }
    }
  } catch (err) {
    if (err instanceof TypeError) throw err;
  } finally {
    try { dir.closeSync(); } catch {}
  }

  if (matched.length === 0 || (typeof isCancelled === 'function' && isCancelled())) return result;

  for (const item of matched) {
    if (typeof isCancelled === 'function' && isCancelled()) break;
    try {
      const latestDir = stat(item.dirPath);
      const latestTr = stat(item.transcriptPath);
      if (
        !latestDir ||
        latestDir.isSymbolicLink() ||
        !latestDir.isDirectory() ||
        latestDir.ino !== item.ino ||
        latestDir.mtimeMs > cutoff ||
        !latestTr ||
        latestTr.isSymbolicLink() ||
        !latestTr.isFile() ||
        latestTr.mtimeMs > cutoff ||
        (conversationsDir && stat(path.join(conversationsDir, `${item.cid}.db`)))
      ) {
        result.skipped += 1;
        continue;
      }
      fsImpl.rmSync(item.dirPath, { recursive: true, force: true });
      result.cleaned += 1;
    } catch (err) {
      if (err instanceof TypeError) throw err;
      result.skipped += 1;
    }
  }

  return result;
}

export function createPromptSuggestionEngine({
  getConfig,
  runOnce = false,
  resolveBin = resolveAgyCliBinary,
  listLiveModels = null,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  winTreeKillImpl = null,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  getConversationsDirs,
  getBrainDirs,
  getDatabaseSync,
  orphanCleanupDelayMs = 1500,
  orphanMinAgeMs = 60_000,
  stopKillTimeoutMs = STOP_KILL_TIMEOUT_MS,
  restartGraceMs = RESTART_GRACE_MS,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  maxTurnsPerWorker = MAX_TURNS_PER_WORKER,
  maxQueueSize = MAX_QUEUE_SIZE,
  now = Date.now
} = {}) {
  let agyBinCache = undefined;
  let proc = null;
  let activeModel = '';
  let ready = false;
  let warmed = false;
  let turns = 0;
  let requestSeq = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let restartTimer = null;
  let orphanSweepScheduled = false;
  let orphanSweepDone = false;
  let orphanSweepTimer = null;
  let modelsCache = null;
  let modelsCacheAt = 0;
  let modelsInFlight = null;
  let consecutiveWorkerFailures = 0;
  let workerRetryAt = 0;
  let errorModel = '';
  let errorCode = '';
  let lastError = '';
  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const childConversationIds = new Map();
  const queue = [];
  const cache = new Map();

  function getAgyBin({ refresh = false } = {}) {
    if (!refresh && agyBinCache !== undefined) return agyBinCache;
    agyBinCache = resolveBin() || '';
    return agyBinCache;
  }

  function isEnabled() {
    if (runOnce) return false;
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return Boolean(cfg && cfg.enabled !== false && cfg.modules && cfg.modules.promptSuggestions);
  }

  function clearOrphanSweepTimer() {
    clearTimeout(orphanSweepTimer);
    orphanSweepTimer = null;
    orphanSweepScheduled = false;
  }

  function scheduleOrphanSweep() {
    if (
      orphanSweepScheduled ||
      orphanSweepDone ||
      (typeof getConversationsDirs !== 'function' && typeof getBrainDirs !== 'function')
    ) {
      return;
    }
    orphanSweepScheduled = true;
    const timer = setTimeout(async () => {
      try {
        const hasConvDirsFn = typeof getConversationsDirs === 'function';
        const hasBrainDirsFn = typeof getBrainDirs === 'function';
        const DatabaseSync = hasConvDirsFn
          ? (typeof getDatabaseSync === 'function'
              ? getDatabaseSync()
              : (await import('node:sqlite').catch(() => null))?.DatabaseSync)
          : null;
        if (orphanSweepTimer !== timer || !isEnabled()) return;
        orphanSweepDone = true;
        const collectExcludeIds = () => {
          const ids = new Set([proc, ...stoppingProcs].map((child) => childConversationIds.get(child)));
          ids.delete(undefined);
          return ids;
        };
        const convDirs = hasConvDirsFn ? Array.from(new Set(getConversationsDirs())).filter(Boolean) : [];
        if (convDirs.length > 0 && DatabaseSync) {
          const excludeIds = collectExcludeIds();
          const agyBin = getAgyBin();
          const allowRealCli = spawnImpl === spawn;
          for (const conversationsDir of convDirs) {
            if (orphanSweepTimer !== timer || !isEnabled()) break;
            await cleanOrphanedPromptSuggestDbs({
              conversationsDir,
              getDatabaseSync: () => DatabaseSync,
              excludeIds,
              agyBin,
              platform,
              tmpDir,
              execFileImpl,
              allowRealCli,
              minAgeMs: orphanMinAgeMs,
              isCancelled: () => orphanSweepTimer !== timer || !isEnabled(),
              now
            });
          }
        }
        if (hasBrainDirsFn && orphanSweepTimer === timer && isEnabled()) {
          const brainDirs = Array.from(new Set(getBrainDirs())).filter(Boolean);
          const excludeIds = collectExcludeIds();
          for (const brainDir of brainDirs) {
            if (orphanSweepTimer !== timer || !isEnabled()) break;
            const pairedConvDir = convDirs.find((d) => path.dirname(d) === path.dirname(brainDir)) || '';
            await cleanOrphanedPromptSuggestBrains({
              brainDir,
              conversationsDir: pairedConvDir,
              excludeIds,
              minAgeMs: orphanMinAgeMs,
              isCancelled: () => orphanSweepTimer !== timer || !isEnabled(),
              now
            });
          }
        }
      } catch {
        // Startup cleanup is best effort.
      } finally {
        if (orphanSweepTimer === timer) clearOrphanSweepTimer();
      }
    }, orphanCleanupDelayMs);
    orphanSweepTimer = timer;
    timer.unref?.();
  }

  function getWorkDir() {
    return ensurePromptSuggestWorkDir({ tmpDir, platform });
  }

  function getTargetModel() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const m = cfg && typeof cfg.promptSuggestionModel === 'string' ? cfg.promptSuggestionModel.trim() : '';
    return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : DEFAULT_PROMPT_SUGGESTION_MODEL;
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  /**
   * 强杀一个 worker。Windows 必须走 `taskkill /T /F`，否则 `agy` 派生出的 MCP 子进程不会被回收。
   * 调度失败时退回 `SIGKILL`，绝不让一个挂死的 worker 永远占着进程表。
   */
  function forceTerminateChild(child, { sync = false, onFallbackError = null } = {}) {
    if (!child) return false;
    if (platform === 'win32') {
      const dispatched = killWindowsProcessTree(child.pid, {
        sync,
        allowRealTaskkill: spawnImpl === spawn,
        winTreeKillImpl,
        onAsyncFailure: () => {
          if (!isChildAlive(child)) return;
          try {
            child.kill('SIGKILL');
          } catch {
            if (typeof onFallbackError === 'function') onFallbackError();
          }
        }
      });
      if (dispatched) return true;
      try {
        child.kill('SIGKILL');
        return true;
      } catch {
        if (typeof onFallbackError === 'function') onFallbackError();
        return false;
      }
    }
    try {
      child.kill('SIGKILL');
      return true;
    } catch {
      if (typeof onFallbackError === 'function') onFallbackError();
      return false;
    }
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
    childConversationIds.delete(child);
  }

  function flushQueueUncompleted() {
    while (queue.length > 0) {
      const dropped = queue.shift();
      dropped.resolve({ completed: false, text: '' });
    }
  }

  function maybeScheduleAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart) return;
    pendingStart = false;
    if (isEnabled() && !proc) {
      scheduleStart(restartGraceMs);
    } else if (!isEnabled()) {
      flushQueueUncompleted();
    }
  }

  function retireChild(child, { wantRestart = false, forceImmediate = false, syncTerminate = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;

    const alreadyExited =
      (child.exitCode !== null && child.exitCode !== undefined) ||
      (child.signalCode !== null && child.signalCode !== undefined);
    if (alreadyExited) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
      return;
    }

    if (!stoppingProcs.has(child)) {
      stoppingProcs.add(child);
      const finalizeStopped = () => {
        if (!stoppingProcs.has(child)) return;
        clearStoppingChild(child);
        maybeScheduleAfterStopping();
      };
      if (typeof child.once === 'function') {
        child.once('exit', finalizeStopped);
        child.once('close', finalizeStopped);
      }
      const killTimer = setTimeout(() => {
        stoppingKillTimers.delete(child);
        if (isChildAlive(child)) {
          const ok = forceTerminateChild(child, { sync: false, onFallbackError: finalizeStopped });
          if (!ok) return;
        } else {
          finalizeStopped();
          return;
        }
        destroyChildStreams(child);
      }, stopKillTimeoutMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      stoppingKillTimers.set(child, killTimer);
    }

    let stdinEnded = false;
    if (child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.end();
        stdinEnded = true;
      } catch {}
    }

    const giveUp = () => {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    };

    if (platform === 'win32') {
      // Windows 上 SIGTERM 不是 `agy` 认的优雅退出信号，关 stdin 才是；
      // 剩下的靠 `taskkill /T /F` 把 MCP 子进程一并收掉。
      if (forceImmediate || syncTerminate || !stdinEnded) {
        const ok = forceTerminateChild(child, { sync: syncTerminate, onFallbackError: giveUp });
        if (!ok) giveUp();
      }
      return;
    }

    if (forceImmediate) {
      const ok = forceTerminateChild(child, { sync: syncTerminate, onFallbackError: giveUp });
      if (!ok) giveUp();
      return;
    }

    let termThrew = false;
    try {
      child.kill('SIGTERM');
    } catch {
      termThrew = true;
    }
    if (termThrew) giveUp();
  }

  function stop({ wantRestart = false, terminateAll = false, preserveQueue = false, forceImmediate = false } = {}) {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingStart = Boolean(wantRestart);
    const old = proc;
    proc = null;
    ready = false;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.resolve({ completed: false, text: '' });
      }
    }
    if (!preserveQueue) {
      flushQueueUncompleted();
    }
    if (old) {
      retireChild(old, { wantRestart, forceImmediate, syncTerminate: terminateAll && platform === 'win32' });
    } else if (wantRestart && stoppingProcs.size === 0 && isEnabled()) {
      pendingStart = false;
      scheduleStart(restartGraceMs);
    }
    if (terminateAll) {
      clearOrphanSweepTimer();
      for (const lingering of [...stoppingProcs]) {
        if (platform === 'win32') {
          forceTerminateChild(lingering, { sync: true });
          continue;
        }
        try { lingering.stdin?.end?.(); } catch {}
        try { lingering.kill('SIGTERM'); } catch {}
      }
    }
  }

  async function stopAndWait({ terminateAll = true, timeoutMs = 2500 } = {}) {
    stop({ wantRestart: false, terminateAll });
    const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 2500);
    while (stoppingProcs.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 60));
    }
    if (stoppingProcs.size > 0) {
      for (const lingering of [...stoppingProcs]) {
        try {
          if (platform === 'win32') {
            forceTerminateChild(lingering, { sync: true });
          } else {
            lingering.kill('SIGKILL');
          }
        } catch {}
        clearStoppingChild(lingering);
      }
    }
    return { stopped: true, remaining: stoppingProcs.size };
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (isEnabled()) {
        if (!ensureStarted()) flushQueueUncompleted();
      } else {
        flushQueueUncompleted();
      }
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function cacheKey(model, fingerprint) {
    return fingerprint ? JSON.stringify([model, fingerprint]) : '';
  }

  function clearWorkerError() {
    consecutiveWorkerFailures = 0;
    workerRetryAt = 0;
    errorModel = '';
    errorCode = '';
    lastError = '';
  }

  function classifyWorkerError(message) {
    if (/invalid model selection|not recognized as a known model|unknown model|--effort is not supported/i.test(message)) return 'invalid_model';
    if (/not (?:authenticated|logged into Antigravity)|unauthenticated|unauthorized|please sign in|login required|authentication required|oauth.*expired|triggering interactive OAuth|Unknown auth method|starting OAuth flow/i.test(message)) return 'auth';
    return 'worker_error';
  }

  function recordWorkerError(raw, model = activeModel) {
    const message = String(raw || 'agy worker exited unexpectedly').slice(0, 1024);
    errorModel = model;
    errorCode = classifyWorkerError(message);
    lastError = (message.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split(/\r?\n/)
      .map((line) => line.trim()).find(Boolean) || 'agy worker exited unexpectedly').replace(/^error:\s*/i, '').slice(0, 180);
    consecutiveWorkerFailures += 1;
    workerRetryAt = errorCode === 'worker_error'
      ? now() + [5000, 15000, 45000, 60000][Math.min(consecutiveWorkerFailures - 1, 3)]
      : Infinity;
    stop();
  }

  function restart({ preserveQueue = false } = {}) {
    stop({ wantRestart: isEnabled(), preserveQueue: Boolean(preserveQueue && isEnabled()) });
  }

  function sendWarmup() {
    if (pending || warmed || !proc) return;
    const owner = proc;
    const warmupPrompt = `${PROMPT_SUGGEST_SYSTEM_INSTRUCTION}\n\n收到以上规则请只回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        recordWorkerError('agy worker warmup timed out');
      }
    }, WARMUP_TIMEOUT_MS);

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: warmupPrompt } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart();
    }
  }

  function drain() {
    if (pending || !warmed || queue.length === 0) return;
    const runModel = activeModel || getTargetModel();
    while (queue.length > 0 && queue[0].fingerprint) {
      const key = cacheKey(runModel, queue[0].fingerprint);
      if (!cache.has(key)) break;
      const hit = queue.shift();
      hit.resolve({ completed: true, text: cache.get(key), fromCache: true });
    }
    if (queue.length === 0) return;
    if (!proc || proc.killed || proc.exitCode !== null) {
      ensureStarted();
      return;
    }
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve({ completed: false, text: '' });
        }
        restart();
      }
    }, turnTimeoutMs);

    pending = {
      owner,
      model: runModel,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: item.resolve,
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        pending.settled = true;
        pending = null;
      }
      item.resolve({ completed: false, text: '' });
      if (proc === owner) restart();
    }
  }

  function ensureStarted({ resetError = false } = {}) {
    if (!isEnabled()) return false;
    scheduleOrphanSweep();
    const model = getTargetModel();
    if (resetError || (errorModel && errorModel !== model)) clearWorkerError();
    if (now() < workerRetryAt) return false;
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel === model) return true;
      // Model changed: retire old worker and wait for exit before spawning the replacement
      stop({ wantRestart: true });
      return true;
    }
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;
    const bin = getAgyBin();
    if (!bin) {
      flushQueueUncompleted();
      return false;
    }

    starting = true;
    pendingStart = false;
    activeModel = model;
    ready = false;
    warmed = false;
    turns = 0;

    let child;
    try {
      const isWin = process.platform === 'win32';
      const extraPath = isWin
        ? ''
        : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
      const effort = model.match(/-(low|medium|high|xhigh|max|ultra|persistent)$/i)?.[1]?.toLowerCase();
      const args = ['--model', model];
      if (effort) args.push('--effort', effort);
      args.push('--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json');
      child = spawnImpl(formatShellCommand(bin, useShell), args, {
        cwd: getWorkDir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      });
    } catch (err) {
      starting = false;
      recordWorkerError(err?.message, model);
      return false;
    }

    proc = child;
    starting = false;
    let childBuf = '';
    const stdoutDecoder = new StringDecoder('utf8');
    let childStderr = '';
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        if (proc !== child) return;
        if (childStderr.length < 1024) childStderr += String(chunk || '').slice(0, 1024 - childStderr.length);
        if (classifyWorkerError(childStderr) === 'auth') recordWorkerError(childStderr, model);
      });
    } else if (child.stderr && typeof child.stderr.resume === 'function') {
      child.stderr.resume();
    }

    child.stdout.on('data', (chunk) => {
      if (proc !== child) return;
      childBuf += chunk instanceof Uint8Array ? stdoutDecoder.write(chunk) : String(chunk);
      const lines = childBuf.split('\n');
      childBuf = lines.pop() || '';
      for (const line of lines) {
        if (proc !== child) return;
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const rawCid =
          (typeof evt.conversation_id === 'string' && evt.conversation_id) ||
          (evt.init && typeof evt.init.conversation_id === 'string' && evt.init.conversation_id) ||
          (evt.step_update && typeof evt.step_update.conversation_id === 'string' && evt.step_update.conversation_id) ||
          (evt.result && typeof evt.result.conversation_id === 'string' && evt.result.conversation_id) ||
          (typeof evt.session_id === 'string' && evt.session_id) ||
          '';
        const cid = String(rawCid).trim();
        if (SAFE_CONVERSATION_ID_RE.test(cid) && !childConversationIds.has(child)) {
          childConversationIds.set(child, cid);
        }
        if (evt.event === 'init') {
          ready = true;
          sendWarmup();
        } else if (evt.event === 'step_update') {
          const su = evt.step_update;
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
            if (su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
              pending.settled = true;
              pending.resolve({ completed: true, text: pending.chunks.join('').trim(), model: pending.model });
            }
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          const detail = String(evt.result?.error || evt.error || '');
          const hasErr = Boolean(evt.is_error || evt.result?.is_error ||
            String(evt.result?.status || '').toUpperCase() === 'ERROR' || (detail && !evt.result?.response));
          if (hasErr) {
            recordWorkerError(detail || childStderr, model);
            return;
          }
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.settled) {
              cur.settled = true;
              const raw = String(evt.result?.response || cur.chunks.join('') || '').trim();
              cur.resolve({ completed: true, text: raw, model: cur.model });
            }
          }
          if (!warmed) {
            if (!ready || !cur?.isWarmup) continue;
            warmed = true;
            clearWorkerError();
          } else {
            turns += 1;
          }
          if (turns >= maxTurnsPerWorker) {
            restart({ preserveQueue: true });
            return;
          }
          drain();
        }
      }
    });

    child.on('error', (err) => {
      if (proc !== child) return;
      recordWorkerError(err?.message || childStderr, model);
    });
    child.on('exit', (code, signal) => {
      destroyChildStreams(child);
      childConversationIds.delete(child);
      if (proc !== child) return;
      const wasWarmed = warmed;
      ready = false;
      warmed = false;
      proc = null;
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.resolve({ completed: false, text: '' });
        }
      }
      if (!wasWarmed || code !== 0 || signal) {
        recordWorkerError(childStderr || `agy exited (${signal || `code ${code}`})`, model);
        return;
      }
      if (queue.length > 0 && isEnabled()) {
        scheduleStart(800);
      } else if (queue.length > 0) {
        flushQueueUncompleted();
      }
    });

    return true;
  }

  function syncState({ resetError = false, refreshBin = false } = {}) {
    if (refreshBin) getAgyBin({ refresh: true });
    if (!isEnabled()) {
      clearOrphanSweepTimer();
      clearWorkerError();
      // 用户主动关掉功能时立即收尾：Windows 上等 SIGTERM 只会留下 MCP 子进程孤儿。
      stop({ forceImmediate: platform === 'win32' });
      return;
    }
    scheduleOrphanSweep();
    ensureStarted({ resetError });
  }

  async function suggestWithMeta({
    fingerprint = '',
    conversationId = '',
    scopeId = '',
    lastUser = '',
    lastAssistant = ''
  } = {}) {
    if (!isEnabled() || !lastAssistant) {
      return { completed: false, suggestion: '' };
    }
    const targetModel = getTargetModel();
    const wantedKey = cacheKey(targetModel, fingerprint);
    if (wantedKey && cache.has(wantedKey)) {
      return { completed: true, suggestion: cache.get(wantedKey) };
    }

    requestSeq += 1;
    const effectiveScope = String(scopeId || conversationId || '').trim();
    const promptText = buildPromptSuggestionPrompt({
      conversationId,
      turnSeq: requestSeq,
      lastUser,
      lastAssistant
    });

    const outcome = await new Promise((resolve) => {
      if (!ensureStarted()) {
        resolve({ completed: false, text: '' });
        return;
      }
      // Supersede older queued requests ONLY for the same conversation/scope so split-screen panes do not drop each other.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].scopeKey === effectiveScope) {
          const [dropped] = queue.splice(i, 1);
          dropped.resolve({ completed: false, text: '' });
        }
      }
      const cap = Math.max(1, Number(maxQueueSize) || MAX_QUEUE_SIZE);
      while (queue.length >= cap) {
        const evicted = queue.shift();
        evicted.resolve({ completed: false, text: '' });
      }
      queue.push({ scopeKey: effectiveScope, fingerprint, promptText, resolve });
      if (warmed) drain();
    });

    if (outcome && outcome.fromCache) {
      return {
        completed: true,
        suggestion: typeof outcome.text === 'string' ? outcome.text : ''
      };
    }
    const completed = Boolean(outcome && outcome.completed);
    const raw = outcome && typeof outcome.text === 'string' ? outcome.text : '';
    const suggestion = completed ? cleanPromptSuggestionText(raw) : '';
    const storedKey = cacheKey(outcome?.model || targetModel, fingerprint);
    if (completed && storedKey) {
      if (cache.size >= CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(storedKey, suggestion);
    }
    return { completed, suggestion };
  }

  async function suggest(params = {}) {
    const res = await suggestWithMeta(params);
    return res.suggestion;
  }

  async function listModels({ force = false } = {}) {
    const now = Date.now();
    const bin = getAgyBin({ refresh: force });
    if (!force && modelsCache && now - modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return {
        available: Boolean(bin),
        fetched: true,
        cached: true,
        families: modelsCache
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      // 1. Prefer live Language Server catalog (millisecond local RPC, works even without agy CLI)
      if (typeof listLiveModels === 'function') {
        try {
          const live = await listLiveModels({ force });
          const liveFamilies = Array.isArray(live) ? live : Array.isArray(live?.families) ? live.families : [];
          if (liveFamilies.length > 0) {
            modelsCache = liveFamilies;
            modelsCacheAt = Date.now();
            return {
              available: Boolean(bin),
              fetched: true,
              cached: false,
              source: 'ls',
              families: liveFamilies
            };
          }
        } catch {}
      }

      // 2. Fallback to `agy models` CLI
      if (bin) {
        try {
          const isWin = process.platform === 'win32';
          const extraPath = isWin
            ? ''
            : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
          const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
          const { stdout } = await execFileImpl(formatShellCommand(bin, useShell), ['models'], {
            cwd: getWorkDir(),
            timeout: MODELS_FETCH_TIMEOUT_MS,
            maxBuffer: 512 * 1024,
            shell: useShell,
            windowsHide: true,
            env: {
              ...process.env,
              PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
            }
          });
          const parsed = parseAgyModelsOutput(stdout);
          if (parsed.length > 0) {
            modelsCache = parsed;
            modelsCacheAt = Date.now();
            return {
              available: true,
              fetched: true,
              cached: false,
              source: 'agy',
              families: parsed
            };
          }
        } catch {}
      }

      return {
        available: Boolean(bin),
        fetched: false,
        families: modelsCache || DEFAULT_MODEL_FAMILIES
      };
    })();

    try {
      return await modelsInFlight;
    } finally {
      modelsInFlight = null;
    }
  }

  async function runUtilityPromptWithModel(cleanPrompt, model) {
    const bin = getAgyBin();
    if (!bin) return '';
    const effortFlag = deriveEffortFromModelId(model);
    const isWin = process.platform === 'win32';
    const extraPath = isWin ? '' : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
    const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
    const env = { ...process.env, PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH };

    try {
      const { stdout } = await execFileImpl(
        formatShellCommand(bin, useShell),
        ['--print', '--output-format', 'text', '--model', model, '--effort', 'low', '--disable-slash-commands', cleanPrompt],
        {
          cwd: getWorkDir(),
          timeout: 35000,
          maxBuffer: 256 * 1024,
          shell: useShell,
          windowsHide: true,
          env
        }
      );
      const textOut = String(stdout || '').trim();
      if (textOut) return textOut;
    } catch {}

    return await new Promise((resolve) => {
      let settled = false;
      const chunks = [];
      let child = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child) {
          try { child.stdin?.end?.(); } catch {}
          try { child.kill('SIGTERM'); } catch {}
        }
        resolve(String(val || '').trim());
      };
      const timer = setTimeout(() => done(chunks.join('')), 35000);
      try {
        child = spawnImpl(
          formatShellCommand(bin, useShell),
          ['--model', model, '--effort', effortFlag, '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json'],
          {
            cwd: getWorkDir(),
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: useShell,
            windowsHide: true,
            env
          }
        );
      } catch {
        done('');
        return;
      }
      let sent = false;
      let buf = '';
      if (child.stderr && typeof child.stderr.resume === 'function') child.stderr.resume();
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt;
          try { evt = JSON.parse(line); } catch { continue; }
          if (evt.event === 'init' && !sent) {
            sent = true;
            try {
              child.stdin.write(JSON.stringify({ event: 'user', message: { content: cleanPrompt } }) + '\n');
            } catch {
              done('');
            }
          } else if (evt.event === 'step_update') {
            const su = evt.step_update;
            if (su?.step_type === 'agent_response' && su.text_delta) {
              chunks.push(String(su.text_delta));
            }
          } else if (evt.event === 'result') {
            done((evt.result && evt.result.response) || chunks.join(''));
          }
        }
      });
      child.on('error', () => done(''));
      child.on('exit', () => done(chunks.join('')));
    });
  }

  async function runUtilityPrompt(promptText, { model = '' } = {}) {
    const cleanPrompt = String(promptText || '').trim();
    if (!cleanPrompt || runOnce) return '';
    // Never reuse the persistent promptSuggestions worker (it carries PROMPT_SUGGEST_SYSTEM_INSTRUCTION).
    const bin = getAgyBin();
    if (!bin) return '';
    const explicit = String(model || '').trim();
    const target =
      explicit && !explicit.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(explicit) ? explicit : getTargetModel();
    const first = await runUtilityPromptWithModel(cleanPrompt, target);
    if (first) return first;
    if (DEPRECATED_UTILITY_MODEL_RE.test(target)) {
      const fallbackModel = pickLightweightModelFromFamilies(modelsCache || DEFAULT_MODEL_FAMILIES);
      if (fallbackModel && fallbackModel !== target) {
        return await runUtilityPromptWithModel(cleanPrompt, fallbackModel);
      }
    }
    return '';
  }

  return {
    syncState,
    suggest,
    runUtilityPrompt,
    suggestWithMeta,
    stop,
    stopAndWait,
    listModels,
    getStatus: () => ({
      available: Boolean(getAgyBin()),
      running: Boolean(proc && !proc.killed && proc.exitCode === null),
      starting: Boolean(starting || (stoppingProcs.size > 0 && pendingStart) || restartTimer),
      stoppingCount: stoppingProcs.size,
      ready,
      warmed,
      turns,
      activeModel,
      errorCode,
      lastError,
      cacheSize: cache.size
    })
  };
}
