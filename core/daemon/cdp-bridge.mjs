/**
 * core/daemon/cdp-bridge.mjs — CDP Target Discovery, Host Fingerprint Gate, Swarm Relay, M2 Cold-Start Relay & Log Hygiene
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isAllowedOrigin as sharedIsAllowedOrigin,
  readPortFromFile,
  fetchTargetsFromPort,
  isConfirmedDaemonPid,
  isPidAlive,
  findRunningDaemonPids,
  getDaemonPidCandidateDirs,
  terminateDaemonPids
} from '../shared.mjs';
import { ROOT_DIR } from './paths.mjs';
import { createCdpRelaunchController } from './cdp-relaunch.mjs';

export const ALLOWED_EXTERNAL_LINKS = Object.freeze({
  github: 'https://github.com/XziXmn/antigravity-theme',
  feedback: 'https://github.com/XziXmn/antigravity-theme/issues'
});

/**
 * A single Runtime.evaluate reply carrying an entire large dashboard payload can
 * stall or drop the CDP socket. Above this many UTF-16 code units we split the
 * JSON text and stream it through a chunk receiver on the page side.
 */
export const CDP_REPLY_CHUNK_CHARS = 4 * 1024 * 1024;

function escapeJsStringLiteral(text) {
  // JSON.stringify already escapes quotes/backslashes; U+2028/U+2029 are only a hazard
  // for older JS parsers, so escape them explicitly for the injected expression.
  return String(text).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function splitJsonForChunks(serialized, limit) {
  const chunks = [];
  for (let offset = 0; offset < serialized.length; ) {
    let end = Math.min(offset + limit, serialized.length);
    if (end < serialized.length) {
      const lastCode = serialized.charCodeAt(end - 1);
      const nextCode = serialized.charCodeAt(end);
      // Never split a surrogate pair: a lone high surrogate would decode as U+FFFD.
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) end += 1;
    }
    chunks.push(serialized.slice(offset, end));
    offset = end;
  }
  return chunks;
}

/**
 * Invokes `window[callbackName](reqId, payload)` inside the page, transparently
 * chunking oversized payloads through `window[chunkCallbackName](reqId, index, total, chunk)`.
 * Returns `{ chunked, chunks, aborted }`; the receiver can answer `'abort'` to stop the stream.
 */
export async function evalChunkedCallback(
  send,
  { callbackName, chunkCallbackName, reqId, payload, chunkChars = CDP_REPLY_CHUNK_CHARS } = {}
) {
  const limit = Number.isInteger(chunkChars) && chunkChars > 0 ? chunkChars : CDP_REPLY_CHUNK_CHARS;
  const idJson = JSON.stringify(String(reqId || ''));
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch (err) {
    serialized = JSON.stringify({ ok: false, error: err?.message || 'serialization failed' });
  }
  if (serialized === undefined) serialized = 'null';

  if (serialized.length <= limit) {
    await send('Runtime.evaluate', {
      expression: `if (typeof window.${callbackName} === 'function') { window.${callbackName}(${idJson}, ${escapeJsStringLiteral(
        serialized
      )}); }`,
      returnByValue: false
    });
    return { chunked: false, chunks: 1, aborted: false };
  }

  const chunks = splitJsonForChunks(serialized, limit);
  let sentAny = false;
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const res = await send('Runtime.evaluate', {
        expression: `typeof window.${chunkCallbackName} === 'function' ? window.${chunkCallbackName}(${idJson}, ${i}, ${
          chunks.length
        }, ${escapeJsStringLiteral(JSON.stringify(chunks[i]))}) : 'abort'`,
        returnByValue: true
      });
      sentAny = true;
      if (res?.result?.value === 'abort') return { chunked: true, chunks: i + 1, aborted: true };
    }
    return { chunked: true, chunks: chunks.length, aborted: false };
  } catch (err) {
    if (sentAny) {
      try {
        await send('Runtime.evaluate', {
          expression: `typeof window.${chunkCallbackName} === 'function' && window.${chunkCallbackName}(${idJson}, -1, 0, "")`,
          returnByValue: true
        });
      } catch {
        // Best-effort cleanup: the renderer context or the socket may already be gone.
      }
    }
    throw err;
  }
}

const BACKEND_ONLY_CONFIG_KEYS = new Set([
  'customSystemPrompt',
  'hookAutoAllow',
  'flow',
  'autoTitle',
  'subagentRouting',
  'syncAiOutputLang',
  'sshHosts',
  'promptSuggestionModel',
  'magpie',
  'quotaAutoResume',
  'taskWatchdog'
]);
const BACKEND_ONLY_MODULE_KEYS = new Set(['sshRemote', 'cdpAutoRelaunch']);

export function patchNeedsFullReinject(patch) {
  if (!patch || typeof patch !== 'object') return true;
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key === 'modules') {
      const mods = patch.modules;
      if (!mods || typeof mods !== 'object') return true;
      for (const mk of Object.keys(mods)) {
        if (!BACKEND_ONLY_MODULE_KEYS.has(mk)) return true;
      }
      continue;
    }
    if (!BACKEND_ONLY_CONFIG_KEYS.has(key)) return true;
  }
  return false;
}

export function openAllowlistedExternalLink(key, { execFileFn = execFile, platform = process.platform } = {}) {
  const url = Object.prototype.hasOwnProperty.call(ALLOWED_EXTERNAL_LINKS, key)
    ? ALLOWED_EXTERNAL_LINKS[key]
    : '';
  if (!url) return { ok: false, url: '' };
  try {
    if (platform === 'darwin') {
      execFileFn('open', [url], { timeout: 5000 }, () => {});
    } else if (platform === 'win32') {
      execFileFn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { timeout: 5000, windowsHide: true }, () => {});
    } else {
      execFileFn('xdg-open', [url], { timeout: 5000 }, () => {});
    }
    return { ok: true, url };
  } catch {
    return { ok: false, url };
  }
}

const __bridgeDir = path.dirname(fileURLToPath(import.meta.url));
let getLsLogSig = () => '';
let getDbSignature = () => null;
let createSshRemoteController = () => ({
  getRemoteMetricsSource: () => null,
  syncState: () => {},
  stop: () => {}
});
let checkForUpdates = async () => ({ ok: false, status: 'error', error: 'updater unavailable' });
let applyPluginUpdate = async () => ({ ok: false, applied: false, error: 'updater unavailable' });
let updateApplyInFlight = false;
if (fs.existsSync(path.join(__bridgeDir, 'ls-log.mjs'))) {
  try {
    const lsMod = await import('./ls-log.mjs');
    if (typeof lsMod.getLsLogSig === 'function') getLsLogSig = lsMod.getLsLogSig;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'sqlite-metrics.mjs'))) {
  try {
    const sqMod = await import('./sqlite-metrics.mjs');
    if (typeof sqMod.getDbSignature === 'function') getDbSignature = sqMod.getDbSignature;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'ssh-remote.mjs'))) {
  try {
    const sshMod = await import('./ssh-remote.mjs');
    if (typeof sshMod.createSshRemoteController === 'function') {
      createSshRemoteController = sshMod.createSshRemoteController;
    }
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'updater.mjs'))) {
  try {
    const updMod = await import('./updater.mjs');
    if (typeof updMod.checkForUpdates === 'function') checkForUpdates = updMod.checkForUpdates;
    if (typeof updMod.applyPluginUpdate === 'function') applyPluginUpdate = updMod.applyPluginUpdate;
  } catch {}
}

function getTargetOriginKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(urlStr || '').slice(0, 64);
  }
}

export const SKIPPED_TARGET_BACKOFF_MS = Object.freeze([4000, 10000, 25000]);
export const SKIPPED_TARGET_MAX_RETRIES = SKIPPED_TARGET_BACKOFF_MS.length;

export function getNextSkippedTargetEntry(prevEntry, { origin, nowMs = Date.now(), timedOut = false } = {}) {
  const sameOrigin = Boolean(prevEntry && prevEntry.origin === origin);
  if (timedOut) {
    const prevTimeouts = sameOrigin ? Number(prevEntry.timeoutCount || 0) : 0;
    const delayMs = prevTimeouts < 3 ? 3000 : 12000;
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: nowMs + delayMs,
      attempts: sameOrigin ? Number(prevEntry.attempts || 0) : 0,
      timeoutCount: prevTimeouts + 1,
      exhausted: false
    };
  }
  const attempts = (sameOrigin ? Number(prevEntry.attempts || 0) : 0) + 1;
  if (attempts > SKIPPED_TARGET_MAX_RETRIES) {
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: Number.POSITIVE_INFINITY,
      attempts,
      timeoutCount: 0,
      exhausted: true
    };
  }
  return {
    origin,
    atMs: nowMs,
    nextRetryAtMs: nowMs + SKIPPED_TARGET_BACKOFF_MS[attempts - 1],
    attempts,
    timeoutCount: 0,
    exhausted: false
  };
}

export function isSkippedTargetCoolingDown(entry, currentOrigin, nowMs = Date.now()) {
  if (!entry || entry.origin !== currentOrigin) return false;
  if (entry.exhausted) return true;
  return nowMs < Number(entry.nextRetryAtMs || 0);
}

export function shouldTriggerImmediateTargetDiscovery(msg, attachedTargetIds = null, options = {}) {
  if (!msg || typeof msg !== 'object') return false;
  const method = msg.method;
  const hasAttached = (id) =>
    Boolean(id && typeof attachedTargetIds?.has === 'function' && attachedTargetIds.has(id));

  if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
    const info = msg.params?.targetInfo;
    if (!info || typeof info !== 'object') return false;
    const targetId = String(info.targetId || '');
    if (!targetId || hasAttached(targetId)) return false;
    const type = String(info.type || '');
    const url = String(info.url || '');
    const title = String(info.title || '');
    if (type === 'iframe') {
      return url.startsWith('plugin://swarm--');
    }
    if (type === 'page') {
      if (!url || url.startsWith('devtools://') || title.includes('Launchpad')) return false;
      if (!sharedIsAllowedOrigin(url, options?.allowedOrigins)) return false;
      const skippedEntry = options?.skippedTargets?.get?.(targetId);
      if (skippedEntry && isSkippedTargetCoolingDown(skippedEntry, getTargetOriginKey(url), options?.nowMs)) {
        return false;
      }
      return true;
    }
    return false;
  }

  if (method === 'Page.frameNavigated') {
    const frame = msg.params?.frame;
    if (!frame || !frame.parentId) return false;
    const frameUrl = String(frame.url || '');
    if (!frameUrl.startsWith('plugin://swarm--')) return false;
    const frameId = String(frame.id || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  if (method === 'Page.frameAttached') {
    if (!msg.params?.parentFrameId) return false;
    const frameId = String(msg.params?.frameId || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  return false;
}

const DAEMON_EXTRA_PATTERNS = ['theme-patch', 'antigravity-font-daemon.mjs', 'antigravity-codex-daemon.mjs'];
const DAEMON_PID_PREFIXES = ['ag-theme-daemon-', 'ag-codex-daemon-'];

export function acquireDaemonPidLock(cliChannel = null, runOnce = false, onShutdown = null, options = {}) {
  const {
    platform = process.platform,
    pidDir = os.tmpdir(),
    pidDirs = null,
    selfPid = process.pid,
    registerSignals = true,
    findRunningDaemonPidsImpl = findRunningDaemonPids,
    isConfirmedDaemonPidImpl = isConfirmedDaemonPid,
    terminateDaemonPidsImpl = terminateDaemonPids,
    isPidAliveImpl = isPidAlive
  } = options || {};

  if (runOnce) {
    return {
      pidFile: null,
      ownerPid: selfPid,
      isOwner: () => true,
      getOwnerPid: () => selfPid,
      release: () => {}
    };
  }

  const pidKey = cliChannel || 'default';
  const pidFile = path.join(pidDir, `ag-codex-daemon-${pidKey}.pid`);
  const scanDirs = Array.isArray(pidDirs)
    ? pidDirs
    : getDaemonPidCandidateDirs({ platform, tmpDir: pidDir });

  try {
    const oldPids = new Set();

    // 1. Collect confirmed daemon PIDs from existing .pid files across candidate temp dirs
    for (const dir of scanDirs) {
      try {
        if (!dir || !fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.pid')) continue;
          const matchesTargetFile = cliChannel
            ? f === `ag-codex-daemon-${pidKey}.pid` || f.startsWith('ag-theme-daemon-')
            : DAEMON_PID_PREFIXES.some((prefix) => f.startsWith(prefix));
          if (!matchesTargetFile) continue;
          const candidatePath = path.join(dir, f);
          const oldPid = parseInt(fs.readFileSync(candidatePath, 'utf8').trim(), 10);
          if (
            Number.isInteger(oldPid) &&
            oldPid > 0 &&
            oldPid !== selfPid &&
            isConfirmedDaemonPidImpl(oldPid, DAEMON_EXTRA_PATTERNS, {
              platform,
              excludePids: [selfPid],
              isAliveImpl: isPidAliveImpl
            })
          ) {
            oldPids.add(oldPid);
          }
        }
      } catch {}
    }

    // 2. In default singleton mode, also sweep the real OS process table to catch orphaned daemons
    //    whose .pid files were missing, overwritten, or written to a different TEMP directory.
    if (!cliChannel) {
      try {
        for (const pid of findRunningDaemonPidsImpl({
          platform,
          excludePids: [selfPid],
          extraPatterns: DAEMON_EXTRA_PATTERNS
        })) {
          if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) {
            oldPids.add(pid);
          }
        }
      } catch {}
    }

    if (oldPids.size > 0) {
      const termRes = terminateDaemonPidsImpl([...oldPids], {
        platform,
        excludePids: [selfPid],
        isAliveImpl: isPidAliveImpl
      });
      if (termRes?.stopped?.length > 0) {
        console.log(`[Daemon] Stopped previous daemon instance(s): ${termRes.stopped.join(', ')}`);
      }
      if (termRes?.stillAlive?.length > 0) {
        console.warn(`[Daemon] Previous daemon PID(s) still alive after termination: ${termRes.stillAlive.join(', ')}`);
      }
    }

    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(selfPid), 'utf8');
  } catch {}

  let shutdownRan = false;
  const runShutdown = () => {
    if (!shutdownRan) {
      shutdownRan = true;
      if (typeof onShutdown === 'function') {
        try {
          onShutdown();
        } catch {}
      }
    }
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(selfPid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };

  if (registerSignals) {
    process.on('exit', runShutdown);
    process.on('SIGINT', () => {
      runShutdown();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      runShutdown();
      process.exit(0);
    });
  }

  const getOwnerPid = () => {
    try {
      if (!fs.existsSync(pidFile)) return selfPid;
      const parsed = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : selfPid;
    } catch {
      return selfPid;
    }
  };

  const isOwner = () => {
    const holderPid = getOwnerPid();
    if (holderPid === selfPid) return true;
    if (isPidAliveImpl(holderPid)) return false;
    try {
      fs.writeFileSync(pidFile, String(selfPid), 'utf8');
    } catch {}
    return true;
  };

  return { pidFile, ownerPid: selfPid, isOwner, getOwnerPid, release: runShutdown };
}

export function trimLogFileIfOversized(filePath, maxBytes = 256 * 1024, keepBytes = 64 * 1024) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size <= maxBytes) return false;
    const readLen = Math.min(keepBytes, st.size);
    const fd = fs.openSync(filePath, 'r');
    let tail;
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
      if (bytesRead <= 0) return false;
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a);
      tail = nlIdx !== -1 && nlIdx + 1 < slice.length ? slice.subarray(nlIdx + 1) : slice;
    } finally {
      fs.closeSync(fd);
    }
    const header = Buffer.from(`[Daemon] Log trimmed at ${new Date().toISOString()} (kept ${tail.length}B)\n`, 'utf8');
    fs.writeFileSync(filePath, Buffer.concat([header, tail]));
    return true;
  } catch {
    return false;
  }
}

export function trimDaemonLogsIfNeeded(runOnce = false) {
  if (runOnce || process.platform !== 'darwin') return;
  trimLogFileIfOversized('/tmp/antigravity-codex-daemon.log');
  trimLogFileIfOversized('/tmp/antigravity-codex-daemon.err');
}

export function createCdpManager({
  bundleCtrl,
  metricsReader,
  promptSuggester = null,
  flowController = null,
  lsClient = null,
  autoTitleUpdater = null,
  accountsManager = null,
  usageAnalytics = null,
  hasSqlite,
  runOnce = false,
  safeMode = false,
  pidLock = null,
  getPidLock = null,
  onSuperseded = null,
  onFastWatch = null,
  cdpRelaunchCtrl: customRelaunchCtrl = null,
  quotaAutoResumeCtrl = null,
  taskWatchdogCtrl = null,
  onContextLimitAction = null,
  getSessionContextLimit = null,
  getMagpieCatalogSig = null,
  attachTimeoutMs = 6000
}) {
  const attachedTargets = new Map();
  const targetCascadeIds = new Map();
  const fallbackBackoffUntil = new Map();
  const endpointConsecutiveEmpty = new Map();
  const ATTACH_TIMEOUT_MS = Number.isFinite(attachTimeoutMs) && attachTimeoutMs >= 10 ? attachTimeoutMs : 6000;
  let lastFocusedCascadeId = '';

  function syncFlowActiveMainSessions() {
    if (!flowController || typeof flowController.setActiveMainSessions !== 'function') return;
    const all = [];
    if (lastFocusedCascadeId) all.push(lastFocusedCascadeId);
    for (const ids of targetCascadeIds.values()) {
      for (const id of ids) {
        if (id && !all.includes(id)) all.push(id);
      }
    }
    flowController.setActiveMainSessions(all);
  }
  const skippedNonHostTargets = new Map();
  const targetMetaMap = new Map();
  const targetThemeModes = new Map();
  const cdpRelaunchCtrl = customRelaunchCtrl || createCdpRelaunchController();
  const sshRemoteCtrl = createSshRemoteController();
  let isSyncing = false;

  async function broadcastFlowEvent(payload) {
    const payloadJson = JSON.stringify(payload || {})
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    for (const entry of attachedTargets.values()) {
      if (!entry.hostConfirmed || entry.isSwarmIframe || entry.ws?.readyState !== WebSocket.OPEN) continue;
      try {
        await entry.send('Runtime.evaluate', {
          expression: `if (typeof window.__ag_on_flow_event === 'function') { window.__ag_on_flow_event(${payloadJson}); }`,
          returnByValue: false
        });
      } catch {}
    }
  }

  async function broadcastModelBudgets(budgets) {
    if (!budgets || typeof budgets !== 'object') return;
    let payloadJson = '{}';
    try {
      payloadJson = JSON.stringify(budgets)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    } catch {}
    for (const entry of attachedTargets.values()) {
      if (!entry.hostConfirmed || entry.isSwarmIframe || entry.ws?.readyState !== WebSocket.OPEN) continue;
      try {
        await entry.send('Runtime.evaluate', {
          expression: `if (window.__ag_ctx_limit && typeof window.__ag_ctx_limit.setModelBudgets === 'function') { window.__ag_ctx_limit.setModelBudgets(${payloadJson}); }`,
          returnByValue: false
        });
      } catch {}
    }
  }

  if (flowController && typeof flowController.setEventListener === 'function') {
    flowController.setEventListener((ev) => {
      void broadcastFlowEvent(ev);
    });
  }
  let superseded = false;
  let syncTickCount = 0;
  let lastTargetDiscoveryMs = 0;
  let hadAttachedTarget = false;
  let fastWatchUntilMs = 0;
  let immediateDiscoveryTimer = null;
  let pendingImmediateDiscovery = false;
  let lastFrameAttachedDiscoveryMs = 0;
  let closed = false;
  const TARGET_DISCOVERY_INTERVAL_MS = 12500;
  const FAST_WATCH_INTERVAL_MS = 650;
  const NORMAL_SYNC_INTERVAL_MS = 2500;
  const FRAME_ATTACHED_COOLDOWN_MS = 500;

  function clearImmediateDiscoveryTimer() {
    if (immediateDiscoveryTimer) {
      clearTimeout(immediateDiscoveryTimer);
      immediateDiscoveryTimer = null;
    }
  }

  function scheduleImmediateTargetDiscovery(delayMs = 60) {
    if (runOnce || superseded || closed) return;
    lastTargetDiscoveryMs = 0;
    if (isSyncing) {
      pendingImmediateDiscovery = true;
      return;
    }
    if (immediateDiscoveryTimer) return;
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 60;
    immediateDiscoveryTimer = setTimeout(() => {
      immediateDiscoveryTimer = null;
      if (runOnce || superseded || closed) return;
      if (isSyncing) {
        pendingImmediateDiscovery = true;
        return;
      }
      void sync().catch(() => {});
    }, waitMs);
    immediateDiscoveryTimer.unref?.();
  }

  function triggerFastWatch(durationMs = 30000) {
    fastWatchUntilMs = Math.max(fastWatchUntilMs, Date.now() + durationMs);
    if (typeof onFastWatch === 'function') {
      try {
        onFastWatch(FAST_WATCH_INTERVAL_MS);
      } catch {}
    }
  }

  function checkLockOwnership() {
    if (superseded) return false;
    const activeLock = typeof getPidLock === 'function' ? getPidLock() : pidLock;
    if (runOnce || !activeLock || typeof activeLock.isOwner !== 'function') return true;
    if (activeLock.isOwner()) return true;
    superseded = true;
    const newerPid = typeof activeLock.getOwnerPid === 'function' ? activeLock.getOwnerPid() : null;
    console.log(
      `[Daemon] Superseded by newer daemon${newerPid ? ` (PID ${newerPid})` : ''}; shutting down cleanly.`
    );
    closeAll();
    if (typeof onSuperseded === 'function') {
      onSuperseded(newerPid);
    } else {
      process.exit(0);
    }
    return false;
  }

  function resolveParentThemeMode(targetId, channel) {
    let curId = targetId;
    for (let depth = 0; depth < 6 && curId; depth += 1) {
      const meta = targetMetaMap.get(curId);
      const pid = meta?.parentId || null;
      if (pid && targetThemeModes.has(pid)) {
        return targetThemeModes.get(pid);
      }
      curId = pid;
    }
    for (const [id, mode] of targetThemeModes.entries()) {
      const meta = targetMetaMap.get(id);
      if (!channel || !meta?.channel || meta.channel === channel) {
        return mode;
      }
    }
    return '';
  }

  async function relayThemeModeToChildIframes(parentId, channel, mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    for (const [id, entry] of attachedTargets.entries()) {
      if (!entry.isSwarmIframe || !entry.hostConfirmed) continue;
      if (channel && entry.endpoint?.channel && entry.endpoint.channel !== channel) continue;
      if (parentId && entry.parentId && entry.parentId !== parentId) {
        const resolved = resolveParentThemeMode(id, entry.endpoint?.channel);
        if (resolved && resolved !== mode) continue;
      }
      try {
        await entry.send('Runtime.evaluate', {
          expression: `window.__ag_host_theme_mode = ${JSON.stringify(mode)}; if (typeof window.__ag_set_host_theme_mode === 'function') window.__ag_set_host_theme_mode(${JSON.stringify(mode)});`,
          returnByValue: false
        });
        if (entry.updateNewDocScript) {
          await entry.updateNewDocScript();
        }
      } catch {}
    }
  }

  function attachTarget(target, endpoint) {
    const wsUrl = target.webSocketDebuggerUrl;
    if (!wsUrl) return Promise.resolve(false);
    const isSwarmIframe = target.type === 'iframe' && String(target.url || '').startsWith('plugin://swarm--');

    return new Promise((resolveAttach) => {
      let settled = false;
      let attachTimeout = null;
      const finishAttach = (ok) => {
        if (!settled) {
          settled = true;
          if (attachTimeout) {
            clearTimeout(attachTimeout);
            attachTimeout = null;
          }
          resolveAttach(ok);
        }
      };

      try {
        const ws = new WebSocket(wsUrl);
        let msgId = 1;
        let activeCascadeIds = [];
        const pushedSessions = new Map();
        let evalScriptId = null;
        let hostConfirmed = false;
        let currentTargetUrl = target.url || '';
        const pendingCallbacks = new Map();
        // Recent dashboard digests (bounded LRU) powering the "unchanged" fast path.
        const analyticsDataVersions = new Map();

        const cleanupUnconfirmedSocket = () => {
          if (hostConfirmed) return;
          if (attachedTargets.get(target.id)?.ws === ws) {
            attachedTargets.delete(target.id);
            targetCascadeIds.delete(target.id);
            targetThemeModes.delete(target.id);
          }
          for (const [, cb] of pendingCallbacks) cb(null);
          pendingCallbacks.clear();
          try {
            ws.close();
          } catch {}
        };

        attachTimeout = setTimeout(() => {
          attachTimeout = null;
          if (settled) return;
          cleanupUnconfirmedSocket();
          finishAttach(false);
        }, ATTACH_TIMEOUT_MS);
        attachTimeout.unref?.();

        const parseCascadeIdList = (raw) => {
          const out = [];
          const pushId = (val) => {
            const s = String(val || '').trim();
            if (/^[0-9a-f-]{36}$/i.test(s) && !out.includes(s)) out.push(s);
          };
          if (Array.isArray(raw)) {
            for (const item of raw) pushId(item);
            return out.slice(0, 6);
          }
          const str = String(raw || '').trim();
          if (!str) return out;
          if (str.startsWith('[')) {
            try {
              const parsed = JSON.parse(str);
              if (Array.isArray(parsed)) {
                for (const item of parsed) pushId(item);
                return out.slice(0, 6);
              }
            } catch {}
          }
          for (const part of str.split(/[,\s]+/)) pushId(part);
          return out.slice(0, 6);
        };

        const send = (method, params = {}) =>
          new Promise((resolve) => {
            if (ws.readyState !== WebSocket.OPEN) return resolve(null);
            const id = msgId++;
            const timer = setTimeout(() => {
              pendingCallbacks.delete(id);
              resolve(null);
            }, 2500);
            timer.unref?.();
            pendingCallbacks.set(id, (msg) => {
              clearTimeout(timer);
              resolve(msg);
            });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch {
              clearTimeout(timer);
              pendingCallbacks.delete(id);
              resolve(null);
            }
          });

        const buildEffectiveScript = () => {
          const { cachedInjectScript } = bundleCtrl.getState();
          if (!isSwarmIframe) return cachedInjectScript;
          const inheritedMode = resolveParentThemeMode(target.id, endpoint.channel);
          const preamble = inheritedMode ? `window.__ag_host_theme_mode = ${JSON.stringify(inheritedMode)};\n` : '';
          return `${preamble}${cachedInjectScript}`;
        };

        const verifyHostTarget = async () => {
          if (isSwarmIframe) return { isHost: true, timedOut: false };
          const probe = await send('Runtime.evaluate', {
            expression: `(() => {
              const loc = window.location;
              const isHost = Boolean(
                (loc && loc.protocol === 'vscode-file:') ||
                (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') ||
                (window.electronNative && (
                  typeof window.electronNative.setTitleBarOverlay === 'function' ||
                  typeof window.electronNative.getZoomLevel === 'function'
                )) ||
                (typeof document !== 'undefined' && document.querySelector &&
                  document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]'))
              );
              return isHost;
            })()`,
            returnByValue: true
          });
          if (!probe) return { isHost: false, timedOut: true };
          return { isHost: probe?.result?.result?.value === true, timedOut: false };
        };

        let newDocUpdateInFlight = null;
        let newDocUpdatePending = false;
        const runSingleNewDocUpdate = async () => {
          if (!hostConfirmed || ws.readyState !== WebSocket.OPEN) return;
          const { activeConfig } = bundleCtrl.getState();
          if (evalScriptId) {
            const oldId = evalScriptId;
            evalScriptId = null;
            await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: oldId });
          }
          if (activeConfig.enabled && ws.readyState === WebSocket.OPEN) {
            const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: buildEffectiveScript() });
            if (addRes?.result?.identifier) {
              if (ws.readyState === WebSocket.OPEN && bundleCtrl.getState().activeConfig.enabled) {
                evalScriptId = addRes.result.identifier;
              } else {
                await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: addRes.result.identifier });
              }
            }
          }
        };

        const updateNewDocScript = async () => {
          if (!hostConfirmed) return;
          if (newDocUpdateInFlight) {
            newDocUpdatePending = true;
            await newDocUpdateInFlight;
            return;
          }
          newDocUpdateInFlight = (async () => {
            try {
              do {
                newDocUpdatePending = false;
                await runSingleNewDocUpdate();
              } while (newDocUpdatePending && hostConfirmed && ws.readyState === WebSocket.OPEN);
            } finally {
              newDocUpdateInFlight = null;
            }
          })();
          await newDocUpdateInFlight;
        };

        const inject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return false;
          const { cachedPatchVersion } = bundleCtrl.getState();
          const res = await send('Runtime.evaluate', {
            expression: buildEffectiveScript(),
            returnByValue: true
          });
          if (res?.error) {
            console.error(`[Daemon] Injection error on ${target.id}:`, res.error.message || res.error);
            return false;
          }
          if (res?.result?.exceptionDetails) {
            console.error(
              `[Daemon] Injection failed on ${target.id}:`,
              res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text
            );
            return false;
          }
          console.log(
            `[Daemon] Injected (${cachedPatchVersion}) into ${isSwarmIframe ? 'swarm iframe' : 'target'} ${target.id} [${endpoint.channel}]`
          );
          return true;
        };

        const syncMetricsForSessionInner = async (force = false) => {
          if (isSwarmIframe || !hostConfirmed) return;
          const { activeConfig } = bundleCtrl.getState();
          if (!hasSqlite() || !activeConfig.modules.metrics || !activeConfig.enabled) return;

          if (activeCascadeIds.length === 0 || force) {
            const evalRes = await send('Runtime.evaluate', {
              expression: `(function(){
                if (typeof window.__ag_get_watched_cascade_ids === 'function') {
                  const list = window.__ag_get_watched_cascade_ids();
                  if (Array.isArray(list)) return list;
                }
                const out = [];
                const add = (id) => {
                  const s = String(id || '').trim();
                  if (/^[0-9a-f-]{36}$/i.test(s) && !out.includes(s)) out.push(s);
                };
                if (window.__ag_watched_cascade_id) add(window.__ag_watched_cascade_id);
                document.querySelectorAll('[data-testid="conversation-view"]').forEach((el) => {
                  add(el.getAttribute('data-cascade-id') || el.getAttribute('data-quotable-pane-cascade-id'));
                });
                const m = window.location.pathname.match(/\\/c\\/([0-9a-f-]{36})/i);
                if (m) {
                  add(m[1]);
                } else if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
                  const el = document.querySelector('[data-testid=conversation-row-sidebar][data-selected=true]');
                  if (el) add(el.getAttribute('data-cascade-id'));
                }
                document.querySelectorAll('[data-testid="side-question-tab-conversation"][data-cascade-id]').forEach((el) => {
                  if (!el.querySelector('[data-testid="side-question-tab-empty"]')) {
                    add(el.getAttribute('data-cascade-id'));
                  }
                });
                return out;
              })()`,
              returnByValue: true
            });
            const detected = parseCascadeIdList(evalRes?.result?.result?.value);
            activeCascadeIds = detected;
            targetCascadeIds.set(target.id, activeCascadeIds);
            syncFlowActiveMainSessions();
            for (const existingCid of [...pushedSessions.keys()]) {
              if (!activeCascadeIds.includes(existingCid)) {
                pushedSessions.delete(existingCid);
              }
            }
          }
          if (activeCascadeIds.length === 0) return;

          for (const cid of activeCascadeIds) {
            const prev = pushedSessions.get(cid) || { hash: '', pendingActive: false };
            let rawSig = getDbSignature(cid, endpoint.conversationsDir);
            let remoteSource = null;
            if (!rawSig && activeConfig.modules?.sshRemote === true) {
              remoteSource = sshRemoteCtrl.getRemoteMetricsSource(cid, {
                sshHosts: activeConfig.sshHosts,
                force
              });
              if (remoteSource?.sig && typeof remoteSource.openDb === 'function') {
                rawSig = remoteSource.sig;
              }
            }
            rawSig = rawSig || 'empty';
            const isRemote = Boolean(remoteSource?.sig && typeof remoteSource.openDb === 'function');
            const lsSig = prev.pendingActive && !isRemote ? getLsLogSig(endpoint.lsLogFile) : '';
            const sessionKey = `${cid}@${rawSig}|lim:${activeConfig.manualContextLimit || 0}:${activeConfig.fallbackContextLimit || 256000}|sLim:${(() => {
              try {
                return typeof getSessionContextLimit === 'function' ? Number(getSessionContextLimit(cid) || 0) : 0;
              } catch {
                return 0;
              }
            })()}|mp:${(() => {
              try {
                return typeof getMagpieCatalogSig === 'function' ? String(getMagpieCatalogSig() || '') : '';
              } catch {
                return '';
              }
            })()}|ly:${activeConfig.telemetryLayout}:${activeConfig.telemetryCacheMode}${lsSig ? `|ls:${lsSig}` : ''}`;
            if (!force && sessionKey === prev.hash) continue;

            const payload = metricsReader.parseConversationMetrics(
              cid,
              endpoint.conversationsDir,
              isRemote
                ? {
                    cacheKey: `ssh://${remoteSource.host || 'remote'}/${cid}`,
                    rawDbSig: remoteSource.sig,
                    openDb: remoteSource.openDb,
                    lsLogFile: '',
                    lsSig: ''
                  }
                : {
                    lsLogFile: endpoint.lsLogFile,
                    lsSig
                  }
            );
            if (!payload || payload.transientError) {
              if (force && payload?.cachedPayload) {
                await send('Runtime.evaluate', {
                  expression: `(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload.cachedPayload)}))`,
                  returnByValue: false
                });
              }
              continue;
            }

            const nextPendingActive = Boolean(
              payload.stats &&
                (payload.stats.generatingPending || payload.stats.compactingNow || payload.stats.pendingRetrying)
            );
            await send('Runtime.evaluate', {
              expression: `(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload)}))`,
              returnByValue: false
            });
            pushedSessions.set(cid, { hash: sessionKey, pendingActive: nextPendingActive });
            // Quota auto-resume watches the same payload the UI gets: a `quotaBlocked` marker plus the
            // error text is what arms a pending resume, so nothing extra has to be queried.
            if (!isRemote) {
              quotaAutoResumeCtrl?.observeMetrics?.(cid, payload, endpoint.conversationsDir);
              taskWatchdogCtrl?.observeMetrics?.(cid, payload, endpoint.conversationsDir);
            }
            if (
              !isRemote &&
              payload.hasData &&
              activeConfig.autoTitle?.enabled &&
              autoTitleUpdater &&
              typeof autoTitleUpdater.observeTurnCount === 'function'
            ) {
              const turnCnt = Array.isArray(payload.turns) ? payload.turns.length : 0;
              const snippets =
                typeof metricsReader.extractTitleSnippets === 'function'
                  ? metricsReader.extractTitleSnippets(cid, endpoint.conversationsDir, 4)
                  : [];
              autoTitleUpdater.observeTurnCount({ cascadeId: cid, turnCount: turnCnt, snippets });
            }
          }
        };
        const syncMetricsForSession = (force = false) => syncMetricsForSessionInner(force).catch(() => {});

        const syncPatchVersion = async (nextVersion) => {
          if (!hostConfirmed || !checkLockOwnership() || !nextVersion) return false;
          try {
            await send('Runtime.evaluate', {
              expression:
                '(window.__ag_body_ready === true && document.getElementById("ag-codex-theme") && (window.__ag_patch_version = ' +
                JSON.stringify(String(nextVersion)) +
                '))',
              returnByValue: false
            });
            return true;
          } catch {
            return false;
          }
        };

        const checkAndInject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return false;
          try {
            const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
            const checkRes = await send('Runtime.evaluate', {
              expression:
                '((window.__ag_last_daemon_hb = Date.now()), window.__ag_refresh_wait_ui && window.__ag_refresh_wait_ui(), window.__ag_patch_version === ' +
                JSON.stringify(cachedPatchVersion) +
                ' && (' +
                JSON.stringify(!activeConfig.enabled) +
                ' || (window.__ag_body_ready === true && !!document.getElementById("ag-codex-theme"))))',
              returnByValue: true
            });
            if (!checkRes || !checkRes.result || !checkRes.result.result) {
              return false;
            }
            if (checkRes.result.result.value !== true) {
              await inject();
              await syncMetricsForSession(true);
              return true;
            }
            return false;
          } catch {
            return false;
          }
        };

        let initialAttachDone = false;
        let navDebounceTimer = null;

        const handleWsOpen = async () => {
          await Promise.all([send('Page.enable'), send('Runtime.enable')]);
          if (settled || closed || ws.readyState !== WebSocket.OPEN) {
            cleanupUnconfirmedSocket();
            finishAttach(false);
            return;
          }

          const { isHost, timedOut } = await verifyHostTarget();
          if (settled || closed || ws.readyState !== WebSocket.OPEN) {
            cleanupUnconfirmedSocket();
            finishAttach(false);
            return;
          }
          if (!isHost) {
            const origin = getTargetOriginKey(currentTargetUrl);
            skippedNonHostTargets.set(
              target.id,
              getNextSkippedTargetEntry(skippedNonHostTargets.get(target.id), {
                origin,
                nowMs: Date.now(),
                timedOut
              })
            );
            cleanupUnconfirmedSocket();
            finishAttach(false);
            return;
          }
          skippedNonHostTargets.delete(target.id);
          hostConfirmed = true;
          const entryRef = attachedTargets.get(target.id);
          if (entryRef && entryRef.ws === ws) entryRef.hostConfirmed = true;
          hadAttachedTarget = true;
          fastWatchUntilMs = 0;
          if (!isSwarmIframe && typeof cdpRelaunchCtrl.markCdpAttached === 'function') {
            cdpRelaunchCtrl.markCdpAttached(endpoint.channel);
          }

          console.log(
            `[Daemon] Attached ${isSwarmIframe ? 'swarm iframe' : 'target'}: ${target.id} (${target.title || 'Untitled'}) [${endpoint.channel}]`
          );
          if (!isSwarmIframe) {
            await Promise.all([
              send('Target.setDiscoverTargets', { discover: true }).catch(() => {}),
              send('Runtime.addBinding', { name: '__agRequestMetrics' }),
              send('Runtime.addBinding', { name: '__agSyncHostThemeMode' }),
              send('Runtime.addBinding', { name: '__agRequestPromptSuggestion' }),
              send('Runtime.addBinding', { name: '__agGetSettingsState' }),
              send('Runtime.addBinding', { name: '__agUpdateSettings' }),
              send('Runtime.addBinding', { name: '__agOpenExternalUrl' }),
              send('Runtime.addBinding', { name: '__agCheckPluginUpdate' }),
              send('Runtime.addBinding', { name: '__agApplyPluginUpdate' }),
              send('Runtime.addBinding', { name: '__agFlowGetState' }),
              send('Runtime.addBinding', { name: '__agFlowSetSessionMode' }),
              send('Runtime.addBinding', { name: '__agFlowAsarAction' }),
              send('Runtime.addBinding', { name: '__agFlowScanHotWords' }),
              send('Runtime.addBinding', { name: '__agFlowListPresets' }),
              send('Runtime.addBinding', { name: '__agFlowReadPreset' }),
              send('Runtime.addBinding', { name: '__agFlowLocalPresetAction' }),
              send('Runtime.addBinding', { name: '__agFlowPersonaAction' }),
              send('Runtime.addBinding', { name: '__agFlowDoctor' }),
              send('Runtime.addBinding', { name: '__agFlowTestAction' }),
              send('Runtime.addBinding', { name: '__agFlowSetModeDefaultPreset' }),
              send('Runtime.addBinding', { name: '__agGetQuotaStatus' }),
              send('Runtime.addBinding', { name: '__agRefreshConversationTitle' }),
              send('Runtime.addBinding', { name: '__agAccountsAction' }),
              send('Runtime.addBinding', { name: '__agUsageAnalytics' }),
              send('Runtime.addBinding', { name: '__agMagpieAction' }),
              send('Runtime.addBinding', { name: '__agQuotaResumeAction' }),
              send('Runtime.addBinding', { name: '__agTaskWatchdogAction' }),
              send('Runtime.addBinding', { name: '__agContextLimitAction' })
            ]);
          }
          await updateNewDocScript();
          const ok = await inject();
          if (!isSwarmIframe) {
            const modeRes = await send('Runtime.evaluate', {
              expression: `document.documentElement ? (document.documentElement.getAttribute('data-ag-theme-mode') || '') : ''`,
              returnByValue: true
            });
            const resolvedMode = String(modeRes?.result?.result?.value || '').trim();
            if (resolvedMode === 'dark' || resolvedMode === 'light') {
              targetThemeModes.set(target.id, resolvedMode);
            }
          }
          await syncMetricsForSession(true);
          if (!isSwarmIframe && lsClient && typeof lsClient.getQuotaStatus === 'function') {
            void lsClient
              .getQuotaStatus({ force: true })
              .then((q) => {
                if (!q || ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = JSON.stringify(q).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                return send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_quota_status === 'function') { window.__ag_on_quota_status('', ${payloadJson}); } else { window.__ag_quota_state = ${payloadJson}; }`,
                  returnByValue: false
                });
              })
              .catch(() => {});
          }
          initialAttachDone = true;
          finishAttach(ok);
        };

        ws.addEventListener('open', () => {
          void handleWsOpen().catch(() => {
            cleanupUnconfirmedSocket();
            finishAttach(false);
          });
        });

        ws.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data));
            if (msg.id && pendingCallbacks.has(msg.id)) {
              const cb = pendingCallbacks.get(msg.id);
              pendingCallbacks.delete(msg.id);
              cb(msg);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestMetrics') {
              const nextIds = parseCascadeIdList(msg.params.payload);
              activeCascadeIds = nextIds;
              if (nextIds.length > 0 && nextIds[0]) lastFocusedCascadeId = nextIds[0];
              targetCascadeIds.set(target.id, activeCascadeIds);
              syncFlowActiveMainSessions();
              for (const existingCid of [...pushedSessions.keys()]) {
                if (!activeCascadeIds.includes(existingCid)) {
                  pushedSessions.delete(existingCid);
                }
              }
              if (activeCascadeIds.length > 0) {
                for (const cid of activeCascadeIds) {
                  const prev = pushedSessions.get(cid);
                  if (prev) pushedSessions.set(cid, { hash: '', pendingActive: prev.pendingActive });
                }
                syncMetricsForSession(true);
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agSyncHostThemeMode') {
              const nextMode = String(msg.params.payload || '').trim();
              if (nextMode === 'dark' || nextMode === 'light') {
                const prevMode = targetThemeModes.get(target.id);
                targetThemeModes.set(target.id, nextMode);
                if (prevMode !== nextMode) {
                  relayThemeModeToChildIframes(target.id, endpoint.channel, nextMode);
                }
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestPromptSuggestion') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const replyPromptSuggestion = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = JSON.stringify(outObj)
                  .replace(/\u2028/g, '\\u2028')
                  .replace(/\u2029/g, '\\u2029');
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_prompt_suggestion === 'function') { window.__ag_on_prompt_suggestion(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!promptSuggester || !activeConfig.enabled || !activeConfig.modules.promptSuggestions) {
                if (reqId) {
                  void replyPromptSuggestion({ ok: false, completed: false, suggestion: '' });
                }
                return;
              }
              const fingerprint = String(req?.fingerprint || '').trim();
              const conversationId = String(req?.conversationId || '').trim().slice(0, 128);
              const scopeId = conversationId || (target && target.id ? `target:${target.id}` : '');
              const lastUser = String(req?.lastUser || '').trim().slice(-600);
              const lastAssistant = String(req?.lastAssistant || '').trim().slice(-1400);
              void (async () => {
                let out;
                try {
                  if (typeof promptSuggester.suggestWithMeta === 'function') {
                    const res = await promptSuggester.suggestWithMeta({
                      fingerprint,
                      conversationId,
                      scopeId,
                      lastUser,
                      lastAssistant
                    });
                    out = {
                      ok: true,
                      completed: Boolean(res?.completed),
                      suggestion: String(res?.suggestion || '')
                    };
                  } else {
                    const suggestion = await promptSuggester.suggest({
                      fingerprint,
                      conversationId,
                      scopeId,
                      lastUser,
                      lastAssistant
                    });
                    out = { ok: true, completed: true, suggestion: String(suggestion || '') };
                  }
                } catch (err) {
                  out = {
                    ok: false,
                    completed: false,
                    suggestion: '',
                    error: err?.message || String(err || 'prompt suggestion failed')
                  };
                }
                await replyPromptSuggestion(out);
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agOpenExternalUrl') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const key = String(req?.key || '').trim();
              if (key) openAllowlistedExternalLink(key);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agCheckPluginUpdate') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out;
                try {
                  out = await checkForUpdates({ targetDir: ROOT_DIR });
                } catch (err) {
                  out = { ok: false, status: 'error', error: err?.message || String(err || 'Check failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agApplyPluginUpdate') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const ref = typeof req?.ref === 'string' && req.ref.trim() ? req.ref.trim() : 'main';
              void (async () => {
                let out;
                if (updateApplyInFlight) {
                  out = { ok: false, applied: false, error: 'Update already in progress' };
                } else {
                  updateApplyInFlight = true;
                  let keepLockForRestart = false;
                  try {
                    out = await applyPluginUpdate({ targetDir: ROOT_DIR, ref, scheduleRestart: true });
                    keepLockForRestart = Boolean(out?.ok && out?.restarting);
                  } catch (err) {
                    out = { ok: false, applied: false, error: err?.message || String(err || 'Update failed') };
                  } finally {
                    if (keepLockForRestart) {
                      setTimeout(() => {
                        updateApplyInFlight = false;
                      }, 18000).unref?.();
                    } else {
                      updateApplyInFlight = false;
                    }
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowGetState') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const cascadeId = String(req?.cascadeId || '').trim();
              const paneKey = req?.paneKey === 'side' ? 'side' : 'main';
              if (req?.claimDraft && cascadeId && flowController && typeof flowController.claimDraft === 'function') {
                try {
                  flowController.claimDraft({ cascadeId, paneKey });
                } catch {}
              }
              const out =
                flowController && typeof flowController.getState === 'function'
                  ? { ok: true, ...flowController.getState({ cascadeId, paneKey }) }
                  : { ok: false, available: false, error: 'flow module unavailable' };
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowSetSessionMode') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                if (!flowController || typeof flowController.setSessionMode !== 'function') {
                  out = { ok: false, error: 'flow module unavailable' };
                } else {
                  const res = flowController.setSessionMode({
                    cascadeId: String(req?.cascadeId || ''),
                    paneKey: req?.paneKey === 'side' ? 'side' : 'main',
                    mode: String(req?.mode || 'default'),
                    seatOverride: req?.seatOverride !== undefined ? String(req.seatOverride) : undefined,
                    // 四态：true / false / null（跟随全局）/ undefined（不碰）
                    personaEnabled:
                      req?.personaEnabled === true
                        ? true
                        : req?.personaEnabled === false
                          ? false
                          : req?.personaEnabled === null ||
                              req?.personaEnabled === 'inherit' ||
                              req?.personaEnabled === 'auto'
                            ? null
                            : undefined
                  });
                  if (res?.cascadeId && !res.isDraft) {
                    lastFocusedCascadeId = res.cascadeId;
                    syncFlowActiveMainSessions();
                  }
                  const full = flowController.getState({
                    cascadeId: res.cascadeId,
                    paneKey: req?.paneKey === 'side' ? 'side' : 'main'
                  });
                  out = { ok: true, ...full };
                }
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'set mode failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowAsarAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const action = String(req?.action || '').trim();
              let out;
              try {
                if (!flowController) {
                  out = { ok: false, error: 'flow module unavailable' };
                } else if (action === 'apply') {
                  out = flowController.applyAsarPatch({ allowDarwin: Boolean(req?.allowDarwin) });
                } else if (action === 'rollback') {
                  out = flowController.rollbackAsarPatch();
                } else {
                  out = { ok: true };
                }
                if (flowController && typeof flowController.getState === 'function') {
                  out = { ...out, state: flowController.getState({}) };
                }
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'asar action failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowScanHotWords') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const res =
                flowController && typeof flowController.scanHotWords === 'function'
                  ? flowController.scanHotWords(String(req?.text || ''), String(req?.modelFamily || ''))
                  : { ok: true, hot: [], hits: [], level: 'ok', family: String(req?.modelFamily || '') };
              const out = {
                ok: true,
                safe: res.ok !== false && res.level !== 'block',
                hot: res.hot || [],
                hits: res.hits || [],
                level: res.level || (res.ok === false ? 'block' : 'ok'),
                family: res.family || String(req?.modelFamily || '')
              };
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowListPresets') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                out = flowController && typeof flowController.listPresets === 'function'
                  ? flowController.listPresets({
                      domain: String(req?.domain || ''),
                      kind: String(req?.kind || ''),
                      stage: String(req?.stage || ''),
                      query: String(req?.query || '')
                    })
                  : { ok: false, items: [], total: 0, error: 'flow module unavailable' };
              } catch (err) {
                out = { ok: false, items: [], total: 0, error: err?.message || String(err || 'list presets failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowReadPreset') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                out = flowController && typeof flowController.readPreset === 'function'
                  ? flowController.readPreset(String(req?.id || ''))
                  : { ok: false, error: 'flow module unavailable' };
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'read preset failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowLocalPresetAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out = { ok: false, error: 'flow_module_unavailable' };
                try {
                  if (flowController && typeof flowController.handleLocalPresetAction === 'function') {
                    out = await flowController.handleLocalPresetAction(req);
                  }
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'local_preset_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowPersonaAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                out = flowController && typeof flowController.handlePersonaAction === 'function'
                  ? flowController.handlePersonaAction(req)
                  : { ok: false, error: 'flow module unavailable' };
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'persona action failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowDoctor') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                out = flowController && typeof flowController.getDoctor === 'function'
                  ? { ok: true, doctor: flowController.getDoctor() }
                  : { ok: false, error: 'flow module unavailable' };
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'doctor failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowSetModeDefaultPreset') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              let out;
              try {
                out = flowController && typeof flowController.setModeDefaultPreset === 'function'
                  ? flowController.setModeDefaultPreset({
                      mode: String(req?.mode || ''),
                      presetId: String(req?.presetId || '')
                    })
                  : { ok: false, error: 'flow module unavailable' };
              } catch (err) {
                out = { ok: false, error: err?.message || String(err || 'set mode default failed') };
              }
              if (ws.readyState === WebSocket.OPEN) {
                const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                void send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                  returnByValue: false
                }).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agFlowTestAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out = { ok: false, error: 'flow_module_unavailable' };
                try {
                  if (flowController && typeof flowController.runFlowTestAction === 'function') {
                    out = await flowController.runFlowTestAction(req);
                  }
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'flow_test_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_flow_response === 'function') { window.__ag_on_flow_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agMagpieAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const action = String(req?.action || 'status').trim();
              void (async () => {
                let out = { ok: false, error: 'flow_module_unavailable' };
                try {
                  if (!flowController) {
                    out = { ok: false, error: 'flow_module_unavailable' };
                  } else if (action === 'status') {
                    out = { ok: true, state: flowController.getMagpieState() };
                  } else if (action === 'probe') {
                    out = await flowController.probeMagpie({ force: true });
                  } else if (action === 'save') {
                    out = await flowController.saveMagpieConfig(req?.magpie || {});
                  } else if (action === 'testModel') {
                    out = await flowController.testMagpieModel({
                      model: req?.model || '',
                      effort: req?.effort || ''
                    });
                  } else if (action === 'clearCooldowns') {
                    out = flowController.clearMagpieCooldowns();
                  } else if (action === 'refreshPicker') {
                    out = await flowController.refreshNativeModelPicker();
                  } else {
                    out = { ok: false, error: `unknown_action:${action}` };
                  }
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'magpie_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_magpie_response === 'function') { window.__ag_on_magpie_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agContextLimitAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out = { ok: false, error: 'context_limit_unavailable' };
                try {
                  out =
                    typeof onContextLimitAction === 'function'
                      ? await onContextLimitAction(req)
                      : { ok: false, error: 'context_limit_unavailable' };
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'context_limit_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_ctx_limit_response === 'function') { window.__ag_on_ctx_limit_response(${JSON.stringify(
                        reqId
                      )}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                  // 上限一变，旧缓存里的百分比就是错的，得让遥测重新算一遍。
                  try {
                    await syncMetricsForSession(true);
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agQuotaResumeAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const action = String(req?.action || 'status').trim();
              void (async () => {
                let out = { ok: false, error: 'quota_auto_resume_unavailable' };
                try {
                  if (!quotaAutoResumeCtrl) {
                    out = { ok: false, error: 'quota_auto_resume_unavailable' };
                  } else if (action === 'cancel') {
                    quotaAutoResumeCtrl.cancelPending(req?.cid ? String(req.cid) : undefined);
                    out = { ok: true, status: quotaAutoResumeCtrl.getStatus() };
                  } else if (action === 'status') {
                    out = { ok: true, status: quotaAutoResumeCtrl.getStatus() };
                  } else {
                    out = { ok: false, error: `unknown_action:${action}` };
                  }
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'quota_resume_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_quota_resume_response === 'function') { window.__ag_on_quota_resume_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agTaskWatchdogAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const action = String(req?.action || 'status').trim();
              void (async () => {
                let out = { ok: false, error: 'task_watchdog_unavailable' };
                try {
                  if (!taskWatchdogCtrl) {
                    out = { ok: false, error: 'task_watchdog_unavailable' };
                  } else if (action === 'cancel') {
                    taskWatchdogCtrl.cancelPending(req?.cid ? String(req.cid) : undefined);
                    out = { ok: true, status: taskWatchdogCtrl.getStatus() };
                  } else if (action === 'status') {
                    out = { ok: true, status: taskWatchdogCtrl.getStatus() };
                  } else {
                    out = { ok: false, error: `unknown_action:${action}` };
                  }
                } catch (err) {
                  out = { ok: false, error: err?.message || String(err || 'task_watchdog_action_failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_task_watchdog_response === 'function') { window.__ag_on_task_watchdog_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agGetQuotaStatus') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const force = Boolean(req?.force);
              void (async () => {
                let out = { ok: false, error: 'quota unavailable', buckets: [] };
                if (lsClient && typeof lsClient.getQuotaStatus === 'function') {
                  try {
                    out = await lsClient.getQuotaStatus({ force });
                  } catch (err) {
                    out = { ok: false, error: err?.message || String(err || 'quota failed'), buckets: [] };
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_quota_status === 'function') { window.__ag_on_quota_status(${JSON.stringify(reqId)}, ${payloadJson}); } else { window.__ag_quota_state = ${payloadJson}; }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agAccountsAction') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out = { ok: false, error: 'accounts manager unavailable' };
                if (accountsManager && typeof accountsManager.dispatchAction === 'function') {
                  try {
                    out = await accountsManager.dispatchAction(req);
                  } catch (err) {
                    out = { ok: false, error: err?.message || String(err || 'accounts action failed') };
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_accounts_response === 'function') { window.__ag_on_accounts_response(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agUsageAnalytics') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const normRange = String(req?.range || 'month');
              const normAccount = String(req?.account || 'all');
              const normSource = String(req?.source || 'all');
              const normHeatmapDays = Number(req?.heatmapDays) || 365;
              const forceAnalytics = Boolean(req?.force);
              void (async () => {
                let out = { ok: false, error: 'usage analytics unavailable' };
                if (usageAnalytics && typeof usageAnalytics.getDashboardData === 'function') {
                  try {
                    out = usageAnalytics.getDashboardData({
                      range: normRange,
                      account: normAccount,
                      source: normSource,
                      heatmapDays: normHeatmapDays,
                      force: forceAnalytics
                    });
                  } catch (err) {
                    out = { ok: false, error: err?.message || String(err || 'usage analytics failed') };
                  }
                }
                let reply = out;
                if (out && out.ok) {
                  try {
                    const digest = createHash('sha256')
                      .update(JSON.stringify(out))
                      .digest('hex')
                      .slice(0, 24);
                    // LRU of recent digests so an unchanged poll can answer with a stub
                    // instead of resending the whole dashboard payload.
                    analyticsDataVersions.delete(digest);
                    analyticsDataVersions.set(digest, Date.now());
                    while (analyticsDataVersions.size > 16) {
                      analyticsDataVersions.delete(analyticsDataVersions.keys().next().value);
                    }
                    if (
                      !forceAnalytics &&
                      typeof req?.knownDataVersion === 'string' &&
                      req.knownDataVersion &&
                      req.knownDataVersion === digest
                    ) {
                      reply = { ok: true, unchanged: true, dataVersion: digest };
                    } else {
                      reply = { ...out, dataVersion: digest };
                    }
                  } catch {
                    reply = out;
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  try {
                    await evalChunkedCallback(send, {
                      callbackName: '__ag_on_usage_analytics',
                      chunkCallbackName: '__ag_on_usage_analytics_chunk',
                      reqId,
                      payload: reply
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRefreshConversationTitle') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const cid = String(req?.cascadeId || activeCascadeIds[0] || lastFocusedCascadeId || '').trim();
              void (async () => {
                let out = { ok: false, error: 'auto-title unavailable' };
                if (autoTitleUpdater && typeof autoTitleUpdater.maybeRefreshTitle === 'function') {
                  try {
                    if (cid && typeof metricsReader.extractTitleSnippets === 'function' && typeof autoTitleUpdater.recordSnippet === 'function') {
                      let snippets = metricsReader.extractTitleSnippets(cid, endpoint.conversationsDir, 4);
                      if (!snippets || snippets.length === 0) {
                        const endpoints = bundleCtrl.getState().activeConfig?.endpoints || [];
                        for (const ep of endpoints) {
                          if (!ep?.conversationsDir || ep.conversationsDir === endpoint.conversationsDir) continue;
                          const extra = metricsReader.extractTitleSnippets(cid, ep.conversationsDir, 4);
                          if (extra && extra.length > 0) {
                            snippets = extra;
                            break;
                          }
                        }
                      }
                      for (const sn of snippets || []) autoTitleUpdater.recordSnippet(cid, sn);
                    }
                    out = await autoTitleUpdater.maybeRefreshTitle(cid, { force: true });
                  } catch (err) {
                    out = { ok: false, error: err?.message || String(err || 'refresh failed') };
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agGetSettingsState') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const includeModels = req?.includeModels !== false;
              const refreshModels = Boolean(req?.refreshModels);
              const forceReload = Boolean(req?.forceReload);
              void (async () => {
                if (forceReload) {
                  try {
                    bundleCtrl.rebuildBundleIfNeeded(true);
                  } catch {}
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    try {
                      const stCfg = bundleCtrl.getState().activeConfig;
                      sshRemoteCtrl.syncState({
                        enabled: Boolean(stCfg.enabled && stCfg.modules?.sshRemote),
                        sshHosts: stCfg.sshHosts
                      });
                    } catch {}
                  }
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (entry.inject) await entry.inject();
                      if (entry.syncMetricsForSession) await entry.syncMetricsForSession(true);
                    } catch {}
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                // An explicit model refresh or a forced bundle reload is the user
                // asking for a fresh worker; clear the halted-backoff state so the
                // retry button actually restarts agy. Plain status polling keeps it.
                if (
                  (refreshModels || forceReload) &&
                  promptSuggester &&
                  typeof promptSuggester.syncState === 'function'
                ) {
                  try {
                    promptSuggester.syncState({ refreshBin: true, resetError: true });
                  } catch {}
                }
                const agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus()
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' };
                let modelsInfo = null;
                if (includeModels && promptSuggester && typeof promptSuggester.listModels === 'function') {
                  try {
                    modelsInfo = await promptSuggester.listModels({ force: refreshModels });
                  } catch {}
                }
                const out = {
                  ok: true,
                  version: cachedPatchVersion,
                  config: {
                    enabled: activeConfig.enabled,
                    i18nLocale: activeConfig.i18nLocale || 'zh-CN',
                    syncAiOutputLang: Boolean(activeConfig.syncAiOutputLang),
                    compactTypography: activeConfig.compactTypography !== false,
                    compactAuroraFx: activeConfig.compactAuroraFx !== false,
                    topbarUsageMetric: activeConfig.topbarUsageMetric || 'quota',
                    showClaudeQuota: Boolean(activeConfig.showClaudeQuota),
                    customSystemPrompt: activeConfig.customSystemPrompt || {
                      enabled: false,
                      mode: 'flow-proxy',
                      text: '',
                      everyInvocation: false
                    },
                    hookAutoAllow: activeConfig.hookAutoAllow || { enabled: false, mode: 'files' },
                    flow: activeConfig.flow || {},
                    autoTitle: activeConfig.autoTitle || { enabled: false, turnInterval: 4, minIntervalMin: 5 },
                    subagentRouting: activeConfig.subagentRouting || { enabled: false, allowedModels: [] },
                    telemetryLayout: activeConfig.telemetryLayout,
                    telemetryCacheMode: activeConfig.telemetryCacheMode,
                    promptSuggestionModel: activeConfig.promptSuggestionModel,
                    quotaAutoResume: activeConfig.quotaAutoResume,
                    taskWatchdog: activeConfig.taskWatchdog,
                    sshHosts: Array.isArray(activeConfig.sshHosts) ? activeConfig.sshHosts : [],
                    modules: Object.assign({}, activeConfig.modules)
                  },
                  flowStatus: flowController && typeof flowController.getState === 'function' ? flowController.getState({}) : null,
                  quotaResumeStatus: quotaAutoResumeCtrl?.getStatus?.() || null,
                  taskWatchdogStatus: taskWatchdogCtrl?.getStatus?.() || null,
                  agyStatus,
                  modelsInfo
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agUpdateSettings') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const patch = req?.patch && typeof req.patch === 'object' ? req.patch : {};
              void (async () => {
                const writeRes =
                  typeof bundleCtrl.updateUserConfig === 'function'
                    ? bundleCtrl.updateUserConfig(patch)
                    : { ok: false, error: 'updateUserConfig unavailable' };
                if (writeRes.ok) {
                  if (promptSuggester && typeof promptSuggester.syncState === 'function') {
                    const shouldResetAgy =
                      Boolean(
                        patch?.modules && Object.prototype.hasOwnProperty.call(patch.modules, 'promptSuggestions')
                      ) ||
                      Object.prototype.hasOwnProperty.call(patch || {}, 'promptSuggestionModel') ||
                      Object.prototype.hasOwnProperty.call(patch || {}, 'enabled');
                    promptSuggester.syncState({
                      refreshBin: Boolean(patch?.modules?.promptSuggestions || patch?.enabled),
                      resetError: Boolean(shouldResetAgy)
                    });
                  }
                  const { activeConfig } = bundleCtrl.getState();
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    sshRemoteCtrl.syncState({
                      enabled: Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote),
                      sshHosts: activeConfig.sshHosts
                    });
                  }
                  if (flowController && typeof flowController.syncState === 'function') {
                    await flowController.syncState();
                  }
                  // 全局上下文档位被改动后，daemon 内存与渲染进程 localStorage 里的旧会话覆写必须同步清空，
                  // 否则设置页选了 500K，某个会话还咬着 256K 不放，遥测和实跑会各说各话。
                  if (
                    Object.prototype.hasOwnProperty.call(patch || {}, 'contextLimit') &&
                    typeof onContextLimitAction === 'function'
                  ) {
                    try {
                      await onContextLimitAction({ action: 'sync-sessions', sessions: {} });
                    } catch {}
                    if (ws.readyState === WebSocket.OPEN) {
                      try {
                        await send('Runtime.evaluate', {
                          expression:
                            'if (window.__ag_ctx_limit && typeof window.__ag_ctx_limit.clearAllSessionLimits === "function") { window.__ag_ctx_limit.clearAllSessionLimits({ silent: true }); }',
                          returnByValue: false
                        });
                      } catch {}
                    }
                  }
                  if (!activeConfig.enabled) {
                    targetThemeModes.clear();
                  }
                  if (
                    Object.prototype.hasOwnProperty.call(patch || {}, 'quotaAutoResume') ||
                    Object.prototype.hasOwnProperty.call(patch || {}, 'taskWatchdog') ||
                    Object.prototype.hasOwnProperty.call(patch || {}, 'enabled')
                  ) {
                    try {
                      quotaAutoResumeCtrl?.syncState?.();
                    } catch {}
                    try {
                      taskWatchdogCtrl?.syncState?.();
                    } catch {}
                  }
                  const { cachedPatchVersion: nextPatchVersion } = bundleCtrl.getState();
                  const needsFullReinject = patchNeedsFullReinject(patch);
                  const needsMetricsRefresh =
                    needsFullReinject ||
                    Object.prototype.hasOwnProperty.call(patch, 'sshHosts') ||
                    Boolean(patch?.modules && Object.prototype.hasOwnProperty.call(patch.modules, 'sshRemote'));
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (needsFullReinject) {
                        if (entry.inject) await entry.inject();
                      } else if (entry.syncPatchVersion) {
                        await entry.syncPatchVersion(nextPatchVersion);
                      }
                      if (needsMetricsRefresh && entry.syncMetricsForSession) {
                        await entry.syncMetricsForSession(true);
                      }
                    } catch {}
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                const agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus()
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' };
                const out = {
                  ok: Boolean(writeRes.ok),
                  error: writeRes.error || '',
                  version: cachedPatchVersion,
                  config: {
                    enabled: activeConfig.enabled,
                    i18nLocale: activeConfig.i18nLocale || 'zh-CN',
                    syncAiOutputLang: Boolean(activeConfig.syncAiOutputLang),
                    compactTypography: activeConfig.compactTypography !== false,
                    compactAuroraFx: activeConfig.compactAuroraFx !== false,
                    topbarUsageMetric: activeConfig.topbarUsageMetric || 'quota',
                    showClaudeQuota: Boolean(activeConfig.showClaudeQuota),
                    customSystemPrompt: activeConfig.customSystemPrompt || {
                      enabled: false,
                      mode: 'flow-proxy',
                      text: '',
                      everyInvocation: false
                    },
                    hookAutoAllow: activeConfig.hookAutoAllow || { enabled: false, mode: 'files' },
                    flow: activeConfig.flow || {},
                    autoTitle: activeConfig.autoTitle || { enabled: false, turnInterval: 4, minIntervalMin: 5 },
                    subagentRouting: activeConfig.subagentRouting || { enabled: false, allowedModels: [] },
                    telemetryLayout: activeConfig.telemetryLayout,
                    telemetryCacheMode: activeConfig.telemetryCacheMode,
                    promptSuggestionModel: activeConfig.promptSuggestionModel,
                    quotaAutoResume: activeConfig.quotaAutoResume,
                    taskWatchdog: activeConfig.taskWatchdog,
                    sshHosts: Array.isArray(activeConfig.sshHosts) ? activeConfig.sshHosts : [],
                    modules: Object.assign({}, activeConfig.modules)
                  },
                  flowStatus: flowController && typeof flowController.getState === 'function' ? flowController.getState({}) : null,
                  quotaResumeStatus: quotaAutoResumeCtrl?.getStatus?.() || null,
                  taskWatchdogStatus: taskWatchdogCtrl?.getStatus?.() || null,
                  agyStatus
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (!initialAttachDone) return;
            if (!isSwarmIframe && hostConfirmed) {
              const { activeConfig } = bundleCtrl.getState();
              if (
                shouldTriggerImmediateTargetDiscovery(msg, attachedTargets, {
                  allowedOrigins: activeConfig.allowedOrigins,
                  skippedTargets: skippedNonHostTargets
                })
              ) {
                if (msg.method === 'Page.frameAttached') {
                  const nowMs = Date.now();
                  if (nowMs - lastFrameAttachedDiscoveryMs >= FRAME_ATTACHED_COOLDOWN_MS) {
                    lastFrameAttachedDiscoveryMs = nowMs;
                    scheduleImmediateTargetDiscovery(60);
                  }
                } else {
                  scheduleImmediateTargetDiscovery(60);
                }
                return;
              }
            }
            if (
              msg.method === 'Page.frameNavigated' ||
              msg.method === 'Page.loadEventFired' ||
              msg.method === 'Page.domContentEventFired'
            ) {
              if (!msg.params?.frame || !msg.params.frame.parentId) {
                if (navDebounceTimer) clearTimeout(navDebounceTimer);
                navDebounceTimer = setTimeout(() => {
                  navDebounceTimer = null;
                  void checkAndInject().catch(() => {});
                }, 120);
                navDebounceTimer.unref?.();
              }
            }
          } catch {}
        });

        const closeHandler = () => {
          if (attachTimeout) {
            clearTimeout(attachTimeout);
            attachTimeout = null;
          }
          if (navDebounceTimer) {
            clearTimeout(navDebounceTimer);
            navDebounceTimer = null;
          }
          for (const [, cb] of pendingCallbacks) cb(null);
          pendingCallbacks.clear();
          const isCurrent = attachedTargets.get(target.id)?.ws === ws;
          if (isCurrent) {
            attachedTargets.delete(target.id);
            targetCascadeIds.delete(target.id);
            syncFlowActiveMainSessions();
            targetThemeModes.delete(target.id);
          }
          if (isCurrent && hadAttachedTarget && attachedTargets.size === 0 && !runOnce && !superseded && !closed) {
            triggerFastWatch(30000);
          }
          finishAttach(false);
        };
        ws.addEventListener('close', closeHandler);
        ws.addEventListener('error', closeHandler);

        attachedTargets.set(target.id, {
          ws,
          send,
          updateNewDocScript,
          inject,
          syncPatchVersion,
          checkAndInject,
          syncMetricsForSession,
          endpoint,
          isSwarmIframe,
          parentId: target.parentId || null,
          hostConfirmed,
          updateTargetUrl: (u) => {
            if (u) currentTargetUrl = u;
          }
        });
      } catch {
        if (attachTimeout) {
          clearTimeout(attachTimeout);
          attachTimeout = null;
        }
        finishAttach(false);
      }
    });
  }

  async function sync() {
    if (isSyncing) return;
    if (!checkLockOwnership()) return;
    closed = false;
    isSyncing = true;
    syncTickCount = (syncTickCount + 1) % 6000;
    try {
      if (syncTickCount % 24 === 1) trimDaemonLogsIfNeeded(runOnce);
      const bundleChanged = bundleCtrl.rebuildBundleIfNeeded();
      if (promptSuggester && typeof promptSuggester.syncState === 'function') {
        const accOv =
          accountsManager && typeof accountsManager.getOverview === 'function' ? accountsManager.getOverview() : null;
        if (!accOv?.pendingSwitch && !accOv?.pendingNativeLogin) {
          promptSuggester.syncState();
        }
      }
      const { activeConfig } = bundleCtrl.getState();
      if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
        sshRemoteCtrl.syncState({
          enabled: Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote),
          sshHosts: activeConfig.sshHosts
        });
      }
      if (flowController && typeof flowController.syncState === 'function') {
        await flowController.syncState();
      }
      if (!activeConfig.enabled) {
        targetThemeModes.clear();
      }
      const shouldHeartbeatCheck = bundleChanged || syncTickCount % 6 === 1;
      const shouldBroadcastQuota = syncTickCount % 4 === 1;
      if (shouldBroadcastQuota && lsClient && typeof lsClient.getQuotaStatus === 'function') {
        void lsClient
          .getQuotaStatus({ force: true })
          .then(async (q) => {
            const broadcastAccountsOverview = (overview) => {
              if (!overview) return;
              const ovJson = JSON.stringify({ ok: true, overview })
                .replace(/\u2028/g, '\\u2028')
                .replace(/\u2029/g, '\\u2029');
              for (const entry of attachedTargets.values()) {
                if (!entry.hostConfirmed || entry.isSwarmIframe || entry.ws?.readyState !== WebSocket.OPEN) continue;
                entry
                  .send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_accounts_response === 'function') { window.__ag_on_accounts_response('', ${ovJson}); }`,
                    returnByValue: false
                  })
                  .catch(() => {});
              }
            };
            if (!q || !q.ok) {
              if (accountsManager && typeof accountsManager.observeLiveStatus === 'function' && typeof lsClient.getUserIdentity === 'function') {
                try {
                  const identity = await lsClient.getUserIdentity({ force: true });
                  if (identity?.email) {
                    const obs = await accountsManager.observeLiveStatus({ identity, quota: null });
                    if (obs?.changed && obs?.overview) broadcastAccountsOverview(obs.overview);
                  }
                } catch {}
              }
              return;
            }
            if (accountsManager && typeof accountsManager.observeLiveStatus === 'function') {
              try {
                const identity = typeof lsClient.getUserIdentity === 'function' ? await lsClient.getUserIdentity() : null;
                const obs = await accountsManager.observeLiveStatus({ identity, quota: q });
                if (obs?.changed && obs?.overview) broadcastAccountsOverview(obs.overview);
              } catch {}
            }
            // Quota readings are also what tells the auto-resume controller the pool came back.
            try {
              quotaAutoResumeCtrl?.observeQuota?.(q);
            } catch {}
            const payloadJson = JSON.stringify(q).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
            for (const entry of attachedTargets.values()) {
              if (!entry.hostConfirmed || entry.isSwarmIframe || entry.ws?.readyState !== WebSocket.OPEN) continue;
              entry
                .send('Runtime.evaluate', {
                  expression: `if (typeof window.__ag_on_quota_status === 'function') { window.__ag_on_quota_status('', ${payloadJson}); } else { window.__ag_quota_state = ${payloadJson}; }`,
                  returnByValue: false
                })
                .catch(() => {});
            }
          })
          .catch(() => {});
      }
      const nowMs = Date.now();
      const shouldDiscoverTargets =
        runOnce ||
        bundleChanged ||
        attachedTargets.size === 0 ||
        nowMs - lastTargetDiscoveryMs >= TARGET_DISCOVERY_INTERVAL_MS;

      if (!shouldDiscoverTargets) {
        await Promise.allSettled(
          Array.from(attachedTargets.values()).map(async (entry) => {
            if (!entry.hostConfirmed) return;
            let didReinject = false;
            if (shouldHeartbeatCheck && entry.checkAndInject) {
              didReinject = Boolean(await entry.checkAndInject());
            }
            if (!didReinject && entry.syncMetricsForSession) await entry.syncMetricsForSession(false);
          })
        );
        return;
      }

      lastTargetDiscoveryMs = nowMs;
      clearImmediateDiscoveryTimer();
      pendingImmediateDiscovery = false;
      const activeTargetIds = new Set();
      const seenRawTargetIds = new Set();
      const reachableChannels = new Set();
      const succeededChannels = new Set();
      const configuredChannels = new Set((activeConfig.endpoints || []).map((ep) => ep?.channel).filter(Boolean));
      for (const ch of endpointConsecutiveEmpty.keys()) {
        if (!configuredChannels.has(ch)) endpointConsecutiveEmpty.delete(ch);
      }
      const fallbackProbedEndpoints = [];
      const pendingPages = [];
      const pendingIframes = [];
      const probedPorts = new Set();

      for (const endpoint of activeConfig.endpoints) {
        const port = readPortFromFile(endpoint.portFile);
        let targets = [];
        let usedFallback = false;
        if (port && !probedPorts.has(port)) {
          probedPorts.add(port);
          targets = await fetchTargetsFromPort(port);
        }
        if (
          targets.length === 0 &&
          endpoint.channelInstalled !== false &&
          endpoint.fallbackPort &&
          !probedPorts.has(endpoint.fallbackPort) &&
          (runOnce || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
        ) {
          probedPorts.add(endpoint.fallbackPort);
          usedFallback = true;
          targets = await fetchTargetsFromPort(endpoint.fallbackPort);
          if (targets.length === 0) {
            fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
          } else {
            fallbackProbedEndpoints.push(endpoint);
          }
        }
        if (targets.length === 0) {
          endpointConsecutiveEmpty.set(endpoint.channel, (endpointConsecutiveEmpty.get(endpoint.channel) || 0) + 1);
          continue;
        }
        endpointConsecutiveEmpty.delete(endpoint.channel);
        succeededChannels.add(endpoint.channel);
        if (!usedFallback) reachableChannels.add(endpoint.channel);

        for (const t of targets) {
          if (!t?.id) continue;
          seenRawTargetIds.add(t.id);
          targetMetaMap.set(t.id, { type: t.type, parentId: t.parentId || null, channel: endpoint.channel });
          const skipped = skippedNonHostTargets.get(t.id);
          if (
            skipped &&
            (!sharedIsAllowedOrigin(t.url, activeConfig.allowedOrigins) ||
              getTargetOriginKey(t.url) !== skipped.origin)
          ) {
            skippedNonHostTargets.delete(t.id);
          }
        }

        const pages = targets.filter(
          (t) =>
            (t.type === 'page' || (t.type === 'iframe' && String(t.url || '').startsWith('plugin://swarm--'))) &&
            t.webSocketDebuggerUrl &&
            !String(t.url || '').startsWith('devtools://') &&
            sharedIsAllowedOrigin(t.url, activeConfig.allowedOrigins) &&
            !String(t.title || '').includes('Launchpad') &&
            !isSkippedTargetCoolingDown(skippedNonHostTargets.get(t.id), getTargetOriginKey(t.url), nowMs)
        );

        for (const page of pages) {
          activeTargetIds.add(page.id);
          if (page.type === 'iframe') {
            pendingIframes.push({ page, endpoint });
          } else {
            pendingPages.push({ page, endpoint });
          }
        }
      }

      const syncTargetBatch = async (items) => {
        const tasks = [];
        for (const { page, endpoint } of items) {
          if (!attachedTargets.has(page.id)) {
            tasks.push(attachTarget(page, endpoint));
          } else {
            const entry = attachedTargets.get(page.id);
            entry.endpoint = endpoint;
            entry.parentId = page.parentId || entry.parentId || null;
            entry.updateTargetUrl?.(page.url);
            if (entry.hostConfirmed) {
              tasks.push(
                (async () => {
                  if (bundleChanged && entry.updateNewDocScript) {
                    await entry.updateNewDocScript();
                  }
                  let didReinject = false;
                  if (shouldHeartbeatCheck && entry.checkAndInject) {
                    didReinject = Boolean(await entry.checkAndInject());
                  }
                  if (!didReinject && entry.syncMetricsForSession) {
                    await entry.syncMetricsForSession(bundleChanged);
                  }
                })()
              );
            }
          }
        }
        if (tasks.length > 0) {
          await Promise.allSettled(tasks);
        }
      };

      await syncTargetBatch(pendingPages);
      await syncTargetBatch(pendingIframes);

      for (const [id, entry] of attachedTargets.entries()) {
        if (activeTargetIds.has(id)) continue;
        const ch = entry.endpoint?.channel || '';
        const endpointFailedThisTick = !succeededChannels.has(ch);
        const wsIsOpen = Boolean(entry.ws && entry.ws.readyState === WebSocket.OPEN);
        const missCount = endpointConsecutiveEmpty.get(ch) || 0;
        if (configuredChannels.has(ch) && endpointFailedThisTick && wsIsOpen && missCount < 3) {
          continue;
        }
        try {
          entry.ws.close();
        } catch {}
        attachedTargets.delete(id);
        targetCascadeIds.delete(id);
        targetThemeModes.delete(id);
      }

      for (const endpoint of fallbackProbedEndpoints) {
        if (hasConfirmedHost(endpoint.channel)) {
          reachableChannels.add(endpoint.channel);
          fallbackBackoffUntil.delete(endpoint.fallbackPort);
        } else {
          fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
        }
      }
      if (!hasConfirmedHost()) {
        const relaunched = await cdpRelaunchCtrl.maybeAutoRelaunchColdStartWithoutCdp({
          activeConfig,
          safeMode,
          runOnce,
          rootDir: ROOT_DIR,
          reachableChannels
        });
        if (relaunched) {
          triggerFastWatch(20000);
        }
      }

      if (seenRawTargetIds.size > 0) {
        for (const id of skippedNonHostTargets.keys()) {
          if (!seenRawTargetIds.has(id)) skippedNonHostTargets.delete(id);
        }
        for (const id of targetMetaMap.keys()) {
          if (!seenRawTargetIds.has(id)) targetMetaMap.delete(id);
        }
      } else if (attachedTargets.size === 0) {
        targetMetaMap.clear();
      }
    } finally {
      isSyncing = false;
      if (pendingImmediateDiscovery && !runOnce && !superseded && !closed) {
        pendingImmediateDiscovery = false;
        lastTargetDiscoveryMs = 0;
        scheduleImmediateTargetDiscovery(30);
      }
      // Auto-resume rides the same tick as everything else. It is a no-op until a pending entry
      // exists, and it throttles itself to 1s internally.
      try {
        const { activeConfig: tickCfg } = bundleCtrl.getState();
        if (tickCfg.enabled && tickCfg.quotaAutoResume?.enabled) {
          await quotaAutoResumeCtrl?.tick?.();
        }
        if (tickCfg.enabled && tickCfg.taskWatchdog?.enabled) {
          await taskWatchdogCtrl?.tick?.();
        }
      } catch {}
    }
  }

  function closeAll() {
    closed = true;
    pendingImmediateDiscovery = false;
    endpointConsecutiveEmpty.clear();
    clearImmediateDiscoveryTimer();
    try {
      quotaAutoResumeCtrl?.stop?.();
    } catch {}
    try {
      taskWatchdogCtrl?.stop?.();
    } catch {}
    if (promptSuggester && typeof promptSuggester.stop === 'function') {
      promptSuggester.stop({ terminateAll: true });
    }
    if (sshRemoteCtrl && typeof sshRemoteCtrl.stop === 'function') {
      sshRemoteCtrl.stop();
    }
    if (flowController && typeof flowController.stop === 'function') {
      void flowController.stop();
    }
    for (const [, entry] of attachedTargets.entries()) {
      try {
        entry.ws.close();
      } catch {}
    }
    attachedTargets.clear();
    targetThemeModes.clear();
  }

  function getNextSyncDelayMs() {
    if (!runOnce && attachedTargets.size === 0 && Date.now() < fastWatchUntilMs) {
      return FAST_WATCH_INTERVAL_MS;
    }
    return NORMAL_SYNC_INTERVAL_MS;
  }

  function hasConfirmedHost(channel) {
    for (const entry of attachedTargets.values()) {
      if (entry.hostConfirmed && !entry.isSwarmIframe && (!channel || entry.endpoint?.channel === channel)) return true;
    }
    return false;
  }

  /**
   * Types the resume prompt into an already-open conversation and sends it.
   *
   * CDP cannot reach into a React composer from the daemon side, so every visible host page gets the
   * same tiny hook call and the first page that actually owns this cascade id answers. Any definitive
   * refusal (`editor_not_empty`, `pane_busy`, `insert_failed`) stops the loop immediately: retrying on
   * another page would duplicate the send.
   */
  async function sendResumeToSession(cid, text) {
    const id = String(cid || '').trim();
    const body = String(text || '');
    if (!id || !body) return { ok: false, reason: 'invalid_args' };
    const expr = `(typeof window.__ag_auto_resume_send === 'function' ? window.__ag_auto_resume_send(${JSON.stringify(id)}, ${JSON.stringify(body)}) : { ok: false, reason: 'hook_missing' })`;
    let last = { ok: false, reason: 'pane_not_visible' };
    for (const entry of attachedTargets.values()) {
      if (!entry.hostConfirmed || entry.isSwarmIframe || entry.ws?.readyState !== WebSocket.OPEN) continue;
      try {
        const res = await entry.send('Runtime.evaluate', {
          expression: expr,
          awaitPromise: true,
          returnByValue: true
        });
        const out = res?.result?.result?.value;
        if (!out || typeof out !== 'object') continue;
        if (out.ok) return out;
        last = out;
        if (['editor_not_empty', 'pane_busy', 'insert_failed'].includes(out.reason)) return out;
      } catch {}
    }
    return last;
  }

  return { sync, closeAll, getNextSyncDelayMs, hasConfirmedHost, sendResumeToSession, broadcastModelBudgets };
}
