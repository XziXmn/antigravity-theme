/**
 * core/daemon/quota-auto-resume.mjs — Single-Account Quota Reset Auto-Resume
 *
 * A long unattended run always dies the same way: the model quota runs dry, the turn stops with a
 * QUOTA_EXHAUSTED step, and the session sits there looking finished until somebody notices hours
 * later. This module watches that one failure, waits for the pool to reset, and re-sends a short
 * continuation prompt into the same conversation.
 *
 * Deliberate boundaries, because a scheduler that sends messages on its own is dangerous:
 *  - It never switches accounts, never touches credentials, never calls Google directly. The only
 *    quota source is the same language-server snapshot the dashboard already displays.
 *  - At-Most-Once per blocked step: the same `cid:stepIdx` can never fire twice.
 *  - Immediately before sending it re-reads the conversation DB read-only and abandons the attempt
 *    if the user typed anything, if the session is running again, or if the model already replied.
 *  - It refuses to overwrite a non-empty composer, so a half-written draft is never lost.
 *  - Disabled by default; no timers, no reads, no cost until the user turns it on.
 */

export const DEFAULT_QUOTA_AUTO_RESUME = Object.freeze({
  enabled: false,
  delayAfterResetSec: 15,
  promptText: '配额已恢复，请从中断处继续未完成的任务。',
  maxPerSession: 3
});

export const QUOTA_EXHAUSTED_RE =
  /(?:QUOTA_EXHAUSTED|quota\s+exhausted|exhausted\s+your\s+capacity|model\s+quota|rate\s+limit\s+reached|usage\s+limit\s+reached|配额已耗尽|额度已用尽)/i;

const MAX_FIRED_KEYS = 256;
const STALE_PENDING_MS = 8 * 60 * 60 * 1000;
const SEND_RETRY_WINDOW_MS = 30 * 60 * 1000;
const RETRY_THROTTLE_MS = 15 * 1000;

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeQuotaAutoResumeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const promptRaw = typeof src.promptText === 'string' ? src.promptText.trim() : '';
  return {
    enabled: src.enabled === true,
    delayAfterResetSec: clampInt(src.delayAfterResetSec, 5, 120, DEFAULT_QUOTA_AUTO_RESUME.delayAfterResetSec),
    promptText: promptRaw ? promptRaw.slice(0, 200) : DEFAULT_QUOTA_AUTO_RESUME.promptText,
    maxPerSession: clampInt(src.maxPerSession, 1, 10, DEFAULT_QUOTA_AUTO_RESUME.maxPerSession)
  };
}

export function isQuotaExhaustedErrorText(text) {
  const s = String(text || '');
  return Boolean(s) && QUOTA_EXHAUSTED_RE.test(s);
}

/**
 * Maps a display model name onto the same pool families the quota dashboard groups by, so the
 * scheduler can watch the bucket that actually blocked the turn.
 */
export function classifyModelQuotaFamily(modelName) {
  const low = String(modelName || '').toLowerCase();
  if (/\bgemini\b/.test(low)) return 'gemini';
  if (/\bclaude\b/.test(low) || /\bgpt\b/.test(low)) return 'claude-gpt';
  if (/\bdeepseek\b/.test(low)) return 'deepseek';
  if (/\bflash\b/.test(low) || /\bpro\b/.test(low)) return 'gemini';
  return 'other';
}

function quotaFamilyOfKey(key) {
  const k = String(key || '').toLowerCase();
  if (k.startsWith('gemini')) return 'gemini';
  if (k.startsWith('gpt') || k.startsWith('claude')) return 'claude-gpt';
  if (k.startsWith('deepseek')) return 'deepseek';
  return 'other';
}

/**
 * Extracts the reset moment from an error string.
 *
 * Providers phrase this two ways: an absolute RFC3339 stamp, or a relative "retry in 1h23m". Both
 * appear in real QUOTA_EXHAUSTED payloads, and a wrong answer here only costs one wasted tick
 * because the scheduler re-reads live quota before it sends anything.
 */
export function parseResetTimeFromError(text, nowMs = Date.now()) {
  const s = String(text || '');
  if (!s) return 0;

  const iso = s.match(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (iso) {
    const ms = Date.parse(iso[1].replace(' ', 'T'));
    if (Number.isFinite(ms) && ms > nowMs) return ms;
  }

  // "reset in 2h 10m", "retry after 45m", "in 90s"
  const rel = s.match(/(?:reset|retry|available|again|in|after)\D{0,24}?(\d+)\s*([hms])\b(?:\s*(\d+)\s*([hm]))?/i);
  if (rel) {
    let total = 0;
    total += Number(rel[1]) * (rel[2].toLowerCase() === 'h' ? 3600 : rel[2].toLowerCase() === 'm' ? 60 : 1);
    if (rel[3] && rel[4]) {
      total += Number(rel[3]) * (rel[4].toLowerCase() === 'h' ? 3600 : 60);
    }
    if (total > 0 && total <= 30 * 24 * 3600) return nowMs + total * 1000;
  }
  return 0;
}

/**
 * Reads the live quota snapshot for one pool family.
 *
 * `depleted` means every reported window for that family is at/near zero. `recovered` is the useful
 * signal for shortening a wait: the same family that was empty is now healthy again.
 */
export function resolveQuotaResetFromStatus(quotaStatus, family, nowMs = Date.now()) {
  const groups = Array.isArray(quotaStatus?.groups) ? quotaStatus.groups : [];
  const fam = String(family || '');
  const group = groups.find((g) => g && quotaFamilyOfKey(g.key) === fam) || null;
  if (!group) return { found: false, depleted: false, recovered: false, resetAtMs: 0, remainingPct: null };

  const windows = [];
  for (const key of ['fiveHour', 'weekly']) {
    const win = group[key];
    if (!win || typeof win !== 'object') continue;
    if (typeof win.remainingPct !== 'number') continue;
    const resetMs = typeof win.resetTime === 'string' && win.resetTime ? Date.parse(win.resetTime) : NaN;
    windows.push({
      remainingPct: Math.max(0, Math.min(100, win.remainingPct)),
      resetAtMs: Number.isFinite(resetMs) && resetMs > nowMs ? resetMs : 0
    });
  }
  if (windows.length === 0) {
    return { found: true, depleted: false, recovered: false, resetAtMs: 0, remainingPct: null };
  }

  const bestPct = Math.max(...windows.map((w) => w.remainingPct));
  if (bestPct >= 20) {
    return { found: true, depleted: false, recovered: true, resetAtMs: 0, remainingPct: bestPct };
  }

  const depletedWindows = windows.filter((w) => w.remainingPct <= 5);
  if (depletedWindows.length === 0) {
    // Between "nearly empty" and "healthy": treat as still blocked but without a known reset.
    return { found: true, depleted: true, recovered: false, resetAtMs: 0, remainingPct: bestPct };
  }
  const upcoming = depletedWindows.map((w) => w.resetAtMs).filter((ms) => ms > 0);
  return {
    found: true,
    depleted: true,
    recovered: false,
    // Earliest advertised reset: the pre-send re-check catches the case where another window
    // (typically the weekly pool) is still dry, so optimism here costs one extra tick, not a miss.
    resetAtMs: upcoming.length > 0 ? Math.min(...upcoming) : 0,
    remainingPct: bestPct
  };
}

/**
 * Read-only pre-send gate. Returns `{ ok: true }` only when the conversation still looks exactly
 * like the quota wall we recorded: no newer user turn, nothing running, no newer model step.
 */
export function verifyConversationStillBlocked({ DatabaseSync, dbPath, blockedStepIdx }) {
  if (typeof DatabaseSync !== 'function' || !dbPath) return { ok: false, reason: 'db_unavailable' };
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const blocked = Number(blockedStepIdx);

    const userRow = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxU FROM steps WHERE step_type = 14').get();
    const maxUserIdx = Number(userRow?.maxU ?? -1);
    if (Number.isFinite(blocked) && blocked >= 0 && maxUserIdx > blocked) {
      return { ok: false, reason: 'user_took_over', maxUserIdx };
    }

    const activeRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE status IN (1, 2, 8, 9, 11)').get();
    if (Number(activeRow?.cnt || 0) > 0) return { ok: false, reason: 'session_running' };

    if (Number.isFinite(blocked) && blocked >= 0) {
      const progressed = db
        .prepare('SELECT idx, step_type, status FROM steps WHERE idx > ? AND step_type IN (15, 23) LIMIT 1')
        .get(blocked);
      if (progressed && Number(progressed.idx) > blocked) {
        return { ok: false, reason: 'already_progressed', stepIdx: progressed.idx };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'db_error', error: err?.message || String(err || '') };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function createQuotaAutoResumeController({
  getConfig,
  getDatabaseSync,
  lsClient = null,
  sendResumeToSession = async () => ({ ok: false, reason: 'sender_unavailable' }),
  nowFn = Date.now,
  log = null
} = {}) {
  const pendingByCid = new Map();
  const firedKeys = new Set();
  const sessionCountByCid = new Map();
  const inFlightCids = new Set();
  let lastQuotaStatus = null;
  let recentEvent = null;
  let totalResumed = 0;
  let lastTickAtMs = 0;

  const say = (msg) => {
    try {
      if (typeof log === 'function') log(msg);
    } catch {}
  };

  function cfg() {
    const raw = typeof getConfig === 'function' ? getConfig() || {} : {};
    return normalizeQuotaAutoResumeConfig(raw.quotaAutoResume);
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

  function applyQuotaToPending(item, quotaStatus) {
    if (!item) return;
    const res = resolveQuotaResetFromStatus(quotaStatus, item.family, nowFn());
    if (!res.found) return;
    const { delayAfterResetSec } = cfg();
    if (res.depleted) {
      if (res.resetAtMs > 0) {
        item.resetAtMs = res.resetAtMs;
        item.scheduledAtMs = res.resetAtMs + delayAfterResetSec * 1000;
        item.awaitingResetTime = false;
      }
      item.lastQuotaPct = res.remainingPct;
      return;
    }
    if (res.recovered) {
      item.lastQuotaPct = res.remainingPct;
      // The pool is healthy again right now; no need to wait for a stamped reset.
      const soon = nowFn() + delayAfterResetSec * 1000;
      item.scheduledAtMs = item.scheduledAtMs > 0 ? Math.min(item.scheduledAtMs, soon) : soon;
      item.awaitingResetTime = false;
    }
  }

  /**
   * Called on every metrics push. Registration is idempotent, so a session blocked for hours keeps
   * exactly one pending entry instead of piling up.
   */
  function observeMetrics(cid, payload, conversationsDir = '') {
    const config = cfg();
    const id = String(cid || '').trim();
    if (!id) return;
    if (!config.enabled) {
      if (pendingByCid.has(id)) pendingByCid.delete(id);
      return;
    }
    const stats = payload && payload.stats ? payload.stats : null;
    if (!stats) return;

    const quotaBlocked = stats.quotaBlocked || null;
    const busy = Boolean(stats.generatingPending || stats.compactingNow || stats.pendingRetrying);
    if (!quotaBlocked || busy) {
      if (pendingByCid.has(id)) pendingByCid.delete(id);
      return;
    }

    const blockedStepIdx = Number(quotaBlocked.blockedStepIdx);
    const key = `${id}:${Number.isFinite(blockedStepIdx) ? blockedStepIdx : -1}`;
    if (firedKeys.has(key)) return;
    if ((sessionCountByCid.get(id) || 0) >= config.maxPerSession) return;

    const existing = pendingByCid.get(id);
    if (existing && existing.key === key) {
      // Refresh only the volatile bits, never the schedule we already computed.
      existing.errorSnippet = String(quotaBlocked.errorMsg || existing.errorSnippet || '').slice(0, 180);
      existing.conversationsDir = conversationsDir || existing.conversationsDir;
      applyQuotaToPending(existing, lastQuotaStatus);
      return;
    }

    const item = {
      cid: id,
      key,
      blockedStepIdx: Number.isFinite(blockedStepIdx) ? blockedStepIdx : -1,
      blockedAtMs: Number(quotaBlocked.blockedAtMs) || nowFn(),
      modelName: String(quotaBlocked.modelName || ''),
      family: classifyModelQuotaFamily(quotaBlocked.modelName),
      conversationsDir: conversationsDir || '',
      errorSnippet: String(quotaBlocked.errorMsg || '').slice(0, 180),
      resetAtMs: parseResetTimeFromError(quotaBlocked.errorMsg, nowFn()),
      scheduledAtMs: 0,
      awaitingResetTime: false,
      lastAttemptAtMs: 0,
      lastQuotaPct: null
    };
    if (item.resetAtMs > 0) {
      item.scheduledAtMs = item.resetAtMs + config.delayAfterResetSec * 1000;
    } else {
      item.awaitingResetTime = true;
    }
    pendingByCid.set(id, item);
    applyQuotaToPending(item, lastQuotaStatus);
    event('queued', { cid: id, family: item.family, scheduledAtMs: item.scheduledAtMs });
    say(
      `[QuotaResume] queued ${id.slice(0, 8)} family=${item.family} reset=${
        item.resetAtMs ? new Date(item.resetAtMs).toISOString() : 'unknown'
      }`
    );
  }

  function observeQuota(quotaStatus) {
    if (!quotaStatus || typeof quotaStatus !== 'object') return;
    lastQuotaStatus = quotaStatus;
    if (!cfg().enabled || pendingByCid.size === 0) return;
    for (const item of pendingByCid.values()) applyQuotaToPending(item, quotaStatus);
  }

  function pruneStale(nowMs) {
    for (const [cid, item] of [...pendingByCid.entries()]) {
      if (nowMs - item.blockedAtMs > STALE_PENDING_MS) {
        pendingByCid.delete(cid);
        event('expired', { cid });
        continue;
      }
      if (item.scheduledAtMs > 0 && nowMs - item.scheduledAtMs > SEND_RETRY_WINDOW_MS) {
        pendingByCid.delete(cid);
        event('expired', { cid, reason: 'send_retry_window' });
      }
    }
  }

  async function tryResume(cid, item) {
    const config = cfg();
    // Gate 1: live quota. A reset timestamp can be stale or optimistic; ask the same source the
    // dashboard trusts before touching the conversation.
    if (lsClient && typeof lsClient.getQuotaStatus === 'function') {
      try {
        const q = await lsClient.getQuotaStatus({ force: true });
        if (q && q.ok) {
          observeQuota(q);
          const res = resolveQuotaResetFromStatus(q, item.family, nowFn());
          if (res.depleted) {
            const next = res.resetAtMs > 0 ? res.resetAtMs + config.delayAfterResetSec * 1000 : nowFn() + 120000;
            item.scheduledAtMs = Math.max(next, nowFn() + 60000);
            item.awaitingResetTime = res.resetAtMs <= 0;
            event('postponed', { cid, family: item.family, scheduledAtMs: item.scheduledAtMs });
            say(`[QuotaResume] still depleted for ${item.family}, postponing ${cid.slice(0, 8)}`);
            return;
          }
        }
      } catch {}
    }

    // Gate 2: the conversation itself. Read-only, and the last word on whether to send.
    const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    const dbPath =
      item.conversationsDir && item.cid
        ? `${String(item.conversationsDir).replace(/[\\/]+$/, '')}/${item.cid}.db`
        : '';
    const verify = verifyConversationStillBlocked({
      DatabaseSync,
      dbPath,
      blockedStepIdx: item.blockedStepIdx
    });
    if (!verify.ok) {
      pendingByCid.delete(cid);
      event('cancelled', { cid, reason: verify.reason });
      say(`[QuotaResume] cancelled ${cid.slice(0, 8)} (${verify.reason})`);
      return;
    }

    // Gate 3: the page. Refuses to overwrite a draft and reports when the pane is not on screen.
    let res = { ok: false, reason: 'sender_unavailable' };
    try {
      res = await sendResumeToSession(item.cid, config.promptText);
    } catch (err) {
      res = { ok: false, reason: 'send_error', error: err?.message || String(err || '') };
    }

    if (res && res.ok) {
      rememberKey(item.key);
      sessionCountByCid.set(cid, (sessionCountByCid.get(cid) || 0) + 1);
      totalResumed++;
      pendingByCid.delete(cid);
      event('resumed', { cid, stepIdx: item.blockedStepIdx, totalResumed });
      say(`[QuotaResume] resumed ${cid.slice(0, 8)} at step ${item.blockedStepIdx}`);
      return;
    }

    const reason = String(res?.reason || 'send_failed');
    if (reason === 'editor_not_empty') {
      // The user is typing in that composer: staying armed would hijack their draft later.
      pendingByCid.delete(cid);
      event('cancelled', { cid, reason });
      say(`[QuotaResume] cancelled ${cid.slice(0, 8)} (composer has a draft)`);
      return;
    }
    item.lastAttemptAtMs = nowFn();
    if (reason === 'pane_not_visible' || reason === 'pane_busy') {
      // Window switched away or the session woke up on its own; retry on a throttle, not every tick.
      item.scheduledAtMs = nowFn() + RETRY_THROTTLE_MS;
      event('deferred', { cid, reason });
      return;
    }
    item.scheduledAtMs = nowFn() + RETRY_THROTTLE_MS;
    event('retry', { cid, reason });
  }

  async function tick() {
    const config = cfg();
    if (!config.enabled) {
      if (pendingByCid.size > 0) pendingByCid.clear();
      return;
    }
    if (pendingByCid.size === 0) return;

    const nowMs = nowFn();
    // Cheap guard: the daemon's sync loop runs several times a second on fast-watch, and a scan
    // that resumes nothing should not cost anything either.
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
    const config = cfg();
    if (!config.enabled) pendingByCid.clear();
  }

  function resetForAccountChange() {
    pendingByCid.clear();
    sessionCountByCid.clear();
    firedKeys.clear();
    lastQuotaStatus = null;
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
        blockedStepIdx: p.blockedStepIdx,
        family: p.family,
        modelName: p.modelName,
        scheduledAtMs: p.scheduledAtMs,
        resetAtMs: p.resetAtMs,
        awaitingResetTime: p.awaitingResetTime
      })),
      totalResumed,
      recentEvent
    };
  }

  function stop() {
    pendingByCid.clear();
    inFlightCids.clear();
    lastQuotaStatus = null;
  }

  return {
    observeMetrics,
    observeQuota,
    tick,
    cancelPending,
    syncState,
    resetForAccountChange,
    getStatus,
    stop
  };
}
