/**
 * core/daemon/task-watchdog.mjs — Background Task Watchdog & Auto-Continue
 *
 * A long unattended session rarely dies loudly. It just stops: a `run_command` finishes and the
 * model never picks the result back up, a tool step times out, or the request layer gives up after
 * its retry budget. The DB then looks exactly like a finished conversation, so nobody notices for
 * hours. This module watches those three tails and re-sends a short continuation prompt.
 *
 * Deliberate boundaries, because a scheduler that types into a conversation on its own is dangerous:
 *  - Disabled by default. No timers, no reads, no cost until the user turns it on.
 *  - It only ever acts on sessions this daemon watched go active (a "recently seen working" set),
 *    and only when the halted step is minutes old. Browsing a months-old conversation can never
 *    wake it up.
 *  - At-Most-Once per `cid:stepIdx`, plus a per-session budget.
 *  - User cancellation is never resumed: a cancel is the user's decision, not a stall.
 *  - A live quota wall belongs to the quota-resume scheduler; this module yields immediately.
 *  - Immediately before sending it re-reads the conversation DB read-only and abandons the attempt
 *    if the user typed anything, or if the session is running again.
 *  - It refuses to overwrite a non-empty composer, so a half-written draft is never lost.
 *  - A background task that is still holding but has gone silent is only reported to the UI. Never
 *    interrupted, never killed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isQuotaExhaustedErrorText, verifyConversationStillBlocked } from './quota-auto-resume.mjs';

export const DEFAULT_TASK_WATCHDOG = Object.freeze({
  enabled: false,
  idleGraceSec: 25,
  stallAlertSec: 180,
  maxPerSession: 5,
  promptText:
    '上一条后台任务或请求已超时/中断，会话未自动继续。请先检查任务状态（必要时用 manage_task 清理残留后台任务），核实当前进度后从中断处继续未完成的任务。'
});

const MAX_FIRED_KEYS = 256;
const RECENT_WINDOW_MS = 15 * 60 * 1000;
const STALE_PENDING_MS = 2 * 60 * 60 * 1000;
const SEND_RETRY_WINDOW_MS = 30 * 60 * 1000;
const RETRY_THROTTLE_MS = 15 * 1000;
const PROMPT_MAX_CHARS = 200;

/** A user cancel is a decision, never a stall. Matches the DB wording and the chat wording. */
const USER_CANCEL_RE =
  /\b(?:cancel(?:led|ed)?|abort(?:ed)?|interrupted\s+by\s+user|stopped\s+by\s+user|user[_\s-]?cancell?ed)\b|已取消|手动停止|用户取消/i;

/**
 * Anything that means "the turn died instead of finishing". Kept wide on purpose: a false positive
 * only costs one prompt, and the pre-send gate re-checks the conversation before typing.
 */
const INTERRUPTED_ERROR_RE =
  /(?:timed?\s*out|timeout|deadline\s+exceeded|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|upstream|terminated|unavailable|502|503|504|API\s+error|EOF|socket|connection|background\s+task|killed|exit(?:ed)?\s+with\s+code|failed\s+to\s+fetch|network|blocked\s+by\s+.{0,24}filters|response\s+attempt\s+was\s+blocked|stream\s+(?:was\s+)?interrupted|prohibited\s+use\s+policy)/i;

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeTaskWatchdogConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const promptRaw = typeof src.promptText === 'string' ? src.promptText.trim() : '';
  return {
    enabled: src.enabled === true,
    idleGraceSec: clampInt(src.idleGraceSec, 10, 180, DEFAULT_TASK_WATCHDOG.idleGraceSec),
    stallAlertSec: clampInt(src.stallAlertSec, 60, 900, DEFAULT_TASK_WATCHDOG.stallAlertSec),
    maxPerSession: clampInt(src.maxPerSession, 1, 20, DEFAULT_TASK_WATCHDOG.maxPerSession),
    promptText: promptRaw ? promptRaw.slice(0, PROMPT_MAX_CHARS) : DEFAULT_TASK_WATCHDOG.promptText
  };
}

/** `run_command` lives in the protobuf payload as a plain leaf string; the caller extracts those. */
export function isRunCommandStepLabel(text) {
  return /\brun_command\b/.test(String(text || ''));
}

/**
 * Decides whether a session tail is a stall worth waking. Returns `null` for everything that must be
 * left alone (busy, quota wall, user cancel, clean finish).
 */
export function classifyTaskHalt(stats) {
  if (!stats || typeof stats !== 'object') return null;
  if (stats.generatingPending || stats.compactingNow || stats.pendingRetrying || stats.quotaBlocked) return null;

  const tail = stats.tailStepInfo && typeof stats.tailStepInfo === 'object' ? stats.tailStepInfo : null;
  const errMsg = String((tail && tail.errorText) || stats.lastErrorMsg || '').trim();
  if (errMsg && (isQuotaExhaustedErrorText(errMsg) || USER_CANCEL_RE.test(errMsg))) return null;

  const idx = tail && Number.isFinite(Number(tail.idx)) ? Number(tail.idx) : -1;
  const startedAtMs = tail && Number.isFinite(Number(tail.startedAtMs)) ? Number(tail.startedAtMs) : 0;

  // A: the tool finished but the model never came back for the result.
  if (
    tail &&
    Number(tail.stepType) === 132 &&
    tail.isRunCommand === true &&
    tail.isTailOfSession === true &&
    (Number(tail.status) === 3 || Number(tail.status) === 5)
  ) {
    return {
      kind: 'tool_wakeup_missed',
      stepIdx: idx,
      startedAtMs,
      detail: 'run_command finished without model follow-up'
    };
  }

  // B: the tool step itself died (failed / cancelled / timed out) and is the last thing in the DB.
  if (tail && Number(tail.stepType) === 132 && tail.isTailOfSession === true) {
    const st = Number(tail.status);
    if (st === 4 || st === 6 || st === 7) {
      return {
        kind: 'tool_halted',
        stepIdx: idx,
        startedAtMs,
        detail: errMsg || 'tool step failed or timed out'
      };
    }
  }

  // C: the request layer gave up (API error / retry budget exhausted) with nothing after it.
  if (errMsg && INTERRUPTED_ERROR_RE.test(errMsg)) {
    return {
      kind: 'error_halted',
      stepIdx: idx,
      startedAtMs,
      detail: errMsg.slice(0, 200)
    };
  }
  return null;
}

/**
 * Watches a running background task's log for silence. Report-only: the caller turns this into a
 * dashboard warning, never into a kill.
 */
export function probeRunningTaskLogStall({ brainDir, cid, stepIdx, startedAtMs, stallAlertSec, nowMs = Date.now() }) {
  const id = String(cid || '').trim();
  const idx = Number(stepIdx);
  if (!brainDir || !id || !Number.isFinite(idx) || idx < 0) return null;

  const readStat = (p) => {
    try {
      const st = fs.statSync(p);
      return { mtimeMs: Number(st.mtimeMs) || 0, size: Number(st.size) || 0 };
    } catch {
      return null;
    }
  };

  const logStat = readStat(path.join(brainDir, id, '.system_generated', 'tasks', `task-${idx}.log`));
  const outStat = readStat(path.join(brainDir, id, '.system_generated', 'steps', String(idx), 'output.txt'));
  const baseMs = Number(startedAtMs) || 0;
  const candidates = [logStat, outStat].filter(Boolean);
  const lastActivityMs = candidates.length > 0
    ? Math.max(...candidates.map((s) => s.mtimeMs), baseMs)
    : baseMs;
  if (!(lastActivityMs > 0)) return null;

  const silentSec = Math.floor((Number(nowMs) - lastActivityMs) / 1000);
  const threshold = clampInt(stallAlertSec, 60, 900, DEFAULT_TASK_WATCHDOG.stallAlertSec);
  if (silentSec < threshold) return null;
  return {
    cid: id,
    stepIdx: idx,
    silentSec,
    hasLog: Boolean(logStat),
    logSize: logStat ? logStat.size : 0,
    lastActivityMs
  };
}

/**
 * Builds the outgoing sentence. The default prompt gets a `[task-N]` / `[step #N]` anchor so the
 * model can locate the dead step with `manage_task` instead of guessing; a custom prompt is sent
 * exactly as written.
 */
export function buildWatchdogPrompt(config, item) {
  const cfgLocal = normalizeTaskWatchdogConfig(config);
  const custom = cfgLocal.promptText;
  if (custom && custom !== DEFAULT_TASK_WATCHDOG.promptText) return custom;
  const idx = item && Number.isFinite(Number(item.stepIdx)) ? Number(item.stepIdx) : -1;
  if (idx < 0) return custom;
  const anchor = item.kind === 'error_halted' ? `[step #${idx}]` : `[task-${idx}]`;
  return `${anchor} ${custom}`;
}

export function createTaskWatchdogController({
  getConfig,
  getDatabaseSync,
  sendResumeToSession = async () => ({ ok: false, reason: 'sender_unavailable' }),
  brainDir = '',
  nowFn = Date.now,
  log = null
} = {}) {
  const pendingByCid = new Map();
  const stalledByCid = new Map();
  const firedKeys = new Set();
  const sessionCountByCid = new Map();
  const seenActiveCids = new Set();
  const inFlightCids = new Set();
  let totalResumed = 0;
  let recentEvent = null;
  let lastTickAtMs = 0;

  const say = (msg) => {
    try {
      if (typeof log === 'function') log(msg);
    } catch {}
  };

  function cfg() {
    const raw = typeof getConfig === 'function' ? getConfig() || {} : {};
    return normalizeTaskWatchdogConfig(raw.taskWatchdog);
  }

  function rememberKey(key) {
    firedKeys.add(key);
    if (firedKeys.size <= MAX_FIRED_KEYS) return;
    const overflow = firedKeys.size - MAX_FIRED_KEYS;
    let i = 0;
    for (const k of firedKeys) {
      firedKeys.delete(k);
      if (++i >= overflow) break;
    }
  }

  function event(type, detail = {}) {
    recentEvent = { type, atMs: nowFn(), ...detail };
    return recentEvent;
  }

  function dropPending(cid) {
    return pendingByCid.delete(cid);
  }

  /**
   * Called on every metrics push. Registration is idempotent: a session stalled for an hour keeps
   * exactly one pending entry, and re-pushes never push the schedule further out.
   */
  function observeMetrics(cid, payload, conversationsDir = '') {
    const id = String(cid || '').trim();
    if (!id) return;
    const config = cfg();

    if (!config.enabled) {
      if (pendingByCid.has(id)) dropPending(id);
      if (stalledByCid.has(id)) stalledByCid.delete(id);
      return;
    }

    const stats = payload && payload.stats ? payload.stats : null;
    if (!stats) return;
    const nowMs = nowFn();

    // Stalled-but-alive background task: telemetry only.
    const running = stats.runningToolInfo && typeof stats.runningToolInfo === 'object' ? stats.runningToolInfo : null;
    if (running) {
      seenActiveCids.add(id);
      const probe = probeRunningTaskLogStall({
        brainDir,
        cid: id,
        stepIdx: running.idx,
        startedAtMs: running.startedAtMs,
        stallAlertSec: config.stallAlertSec,
        nowMs
      });
      if (probe) stalledByCid.set(id, probe);
      else stalledByCid.delete(id);
    } else if (stalledByCid.has(id)) {
      stalledByCid.delete(id);
    }

    if (stats.generatingPending || stats.compactingNow || stats.pendingRetrying) {
      seenActiveCids.add(id);
      dropPending(id);
      return;
    }

    // A live quota wall belongs to the quota scheduler. Yield immediately and stay out of its way.
    if (stats.quotaBlocked) {
      dropPending(id);
      return;
    }

    const halt = classifyTaskHalt(stats);
    if (!halt) {
      dropPending(id);
      return;
    }

    const wasActive = seenActiveCids.has(id);
    const ageMs = halt.startedAtMs > 0 ? nowMs - halt.startedAtMs : Number.POSITIVE_INFINITY;
    // Freshness fence: only ever touch a halt this daemon watched go active, or one that is minutes
    // old. Opening an old conversation must never wake it.
    if (!wasActive && ageMs > RECENT_WINDOW_MS) return;

    const key = `${id}:${halt.stepIdx}`;
    if (firedKeys.has(key)) return;
    if ((sessionCountByCid.get(id) || 0) >= config.maxPerSession) return;

    const existing = pendingByCid.get(id);
    if (existing && existing.key === key) {
      existing.conversationsDir = conversationsDir || existing.conversationsDir;
      existing.detail = halt.detail || existing.detail;
      return;
    }

    const item = {
      cid: id,
      key,
      kind: halt.kind,
      stepIdx: halt.stepIdx,
      haltedAtMs: halt.startedAtMs > 0 ? halt.startedAtMs : nowMs,
      conversationsDir: conversationsDir || '',
      detail: halt.detail || '',
      scheduledAtMs: nowMs + config.idleGraceSec * 1000,
      lastAttemptAtMs: 0
    };
    pendingByCid.set(id, item);
    event('queued', { cid: id, kind: item.kind, stepIdx: item.stepIdx });
    say(`[TaskWatchdog] queued ${id.slice(0, 8)} kind=${item.kind} step=${item.stepIdx}`);
  }

  function pruneStale(nowMs) {
    for (const [cid, item] of [...pendingByCid.entries()]) {
      if (nowMs - item.haltedAtMs > STALE_PENDING_MS) {
        pendingByCid.delete(cid);
        event('expired', { cid });
        continue;
      }
      if (nowMs - item.scheduledAtMs > SEND_RETRY_WINDOW_MS) {
        pendingByCid.delete(cid);
        event('expired', { cid, reason: 'send_retry_window' });
      }
    }
    // A session that has been quiet for ages is no longer interesting for the freshness fence.
    if (seenActiveCids.size > 512) {
      for (const cid of seenActiveCids) {
        if (!pendingByCid.has(cid) && !stalledByCid.has(cid)) seenActiveCids.delete(cid);
      }
    }
  }

  async function tryResume(cid, item) {
    const config = cfg();

    // Gate 1: the conversation itself. Read-only, and the last word on whether to send.
    const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    const dbPath =
      item.conversationsDir && item.cid
        ? `${String(item.conversationsDir).replace(/[\\/]+$/, '')}/${item.cid}.db`
        : '';
    const verify = verifyConversationStillBlocked({
      DatabaseSync,
      dbPath,
      blockedStepIdx: item.stepIdx
    });
    if (!verify.ok) {
      pendingByCid.delete(cid);
      event('cancelled', { cid, reason: verify.reason });
      say(`[TaskWatchdog] cancelled ${cid.slice(0, 8)} (${verify.reason})`);
      return;
    }

    // Gate 2: the page. Refuses to overwrite a draft and reports when the pane is not on screen.
    const text = buildWatchdogPrompt(config, item);
    let res = { ok: false, reason: 'sender_unavailable' };
    try {
      res = await sendResumeToSession(cid, text);
    } catch (err) {
      res = { ok: false, reason: 'send_error', error: err?.message || String(err || '') };
    }

    if (res && res.ok) {
      rememberKey(item.key);
      sessionCountByCid.set(cid, (sessionCountByCid.get(cid) || 0) + 1);
      totalResumed++;
      pendingByCid.delete(cid);
      event('resumed', { cid, kind: item.kind, stepIdx: item.stepIdx, totalResumed });
      say(`[TaskWatchdog] resumed ${cid.slice(0, 8)} at step ${item.stepIdx}`);
      return;
    }

    const reason = String(res?.reason || 'send_failed');
    if (reason === 'editor_not_empty') {
      // The user is typing in that composer: staying armed would hijack their draft later.
      pendingByCid.delete(cid);
      event('cancelled', { cid, reason });
      say(`[TaskWatchdog] cancelled ${cid.slice(0, 8)} (composer has a draft)`);
      return;
    }
    item.lastAttemptAtMs = nowFn();
    item.scheduledAtMs = nowFn() + RETRY_THROTTLE_MS;
    if (reason === 'pane_not_visible' || reason === 'pane_busy') {
      event('deferred', { cid, reason });
      return;
    }
    event('retry', { cid, reason });
  }

  async function tick() {
    const config = cfg();
    if (!config.enabled) {
      if (pendingByCid.size > 0) pendingByCid.clear();
      if (stalledByCid.size > 0) stalledByCid.clear();
      return;
    }
    if (pendingByCid.size === 0) return;

    const nowMs = nowFn();
    // The daemon's sync loop runs several times a second on fast-watch; a scan that resumes nothing
    // should not cost anything either.
    if (nowMs - lastTickAtMs < 1000) return;
    lastTickAtMs = nowMs;

    pruneStale(nowMs);

    for (const [cid, item] of [...pendingByCid.entries()]) {
      if (inFlightCids.has(cid)) continue;
      if (!item.scheduledAtMs || nowMs < item.scheduledAtMs) continue;
      if (nowMs - item.lastAttemptAtMs < RETRY_THROTTLE_MS) continue;
      inFlightCids.add(cid);
      try {
        await tryResume(cid, item);
      } finally {
        inFlightCids.delete(cid);
      }
    }
  }

  function cancelPending(cid = '') {
    const id = String(cid || '').trim();
    if (id) {
      const had = pendingByCid.delete(id);
      if (had) event('cancelled', { cid: id, reason: 'manual' });
      return had;
    }
    const count = pendingByCid.size;
    pendingByCid.clear();
    if (count > 0) event('cancelled', { cid: '', reason: 'manual', count });
    return count > 0;
  }

  function syncState() {
    if (!cfg().enabled) {
      pendingByCid.clear();
      stalledByCid.clear();
    }
  }

  function resetForAccountChange() {
    pendingByCid.clear();
    stalledByCid.clear();
    sessionCountByCid.clear();
    seenActiveCids.clear();
    firedKeys.clear();
    inFlightCids.clear();
    event('account_reset');
  }

  function getStatus() {
    const config = cfg();
    return {
      enabled: config.enabled,
      pendingCount: pendingByCid.size,
      pending: [...pendingByCid.values()].map((p) => ({
        cid: p.cid,
        kind: p.kind,
        stepIdx: p.stepIdx,
        scheduledAtMs: p.scheduledAtMs,
        detail: p.detail
      })),
      stalledCount: stalledByCid.size,
      stalled: [...stalledByCid.values()].map((s) => ({
        cid: s.cid,
        stepIdx: s.stepIdx,
        silentSec: s.silentSec,
        hasLog: s.hasLog,
        logSize: s.logSize
      })),
      totalResumed,
      recentEvent
    };
  }

  function stop() {
    pendingByCid.clear();
    stalledByCid.clear();
    inFlightCids.clear();
  }

  return {
    observeMetrics,
    tick,
    cancelPending,
    syncState,
    resetForAccountChange,
    getStatus,
    stop
  };
}
