/**
 * tests/quota-auto-resume.test.mjs — Quota Reset Auto-Resume Tests
 *
 * The scheduler is allowed to type into a conversation on its own, so the interesting behaviour is
 * everything that makes it refuse: wrong error text, a stale reset stamp, a newer user turn, a live
 * session, a later model step, a non-empty draft, and the per-session cap.
 *
 * Every controller case runs against a real `<cid>.db` on disk, because the read-only pre-send gate
 * opens that file with node:sqlite. A mocked gate would hide the one bug that matters most: a
 * scheduler that resumes a conversation the user already took back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  DEFAULT_QUOTA_AUTO_RESUME,
  normalizeQuotaAutoResumeConfig,
  isQuotaExhaustedErrorText,
  parseResetTimeFromError,
  classifyModelQuotaFamily,
  resolveQuotaResetFromStatus,
  verifyConversationStillBlocked,
  createQuotaAutoResumeController
} = await import('../core/daemon/quota-auto-resume.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}

/** Canonical fixture: one finished user turn and one finished checkpoint step. */
const BASE_STEPS = [
  { idx: 1, step_type: 14, status: 3 },
  { idx: 3, step_type: 17, status: 3 }
];

function writeStepsDb(dbPath, steps) {
  // Idempotent on purpose: a test rewrites the same `<cid>.db` to simulate the user taking over
  // while the resume is armed, and CREATE TABLE would otherwise fail on the second pass.
  try {
    fs.rmSync(dbPath, { force: true });
  } catch {}
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
  for (const s of steps) ins.run(s.idx, s.step_type, s.status == null ? 3 : s.status);
  db.close();
}

/* ------------------------------------------------------------------ */
/* Config normalization                                               */
/* ------------------------------------------------------------------ */

test('quota auto-resume config clamps every field and stays disabled by default', () => {
  const dflt = normalizeQuotaAutoResumeConfig(undefined);
  assert.equal(dflt.enabled, false);
  assert.equal(dflt.delayAfterResetSec, DEFAULT_QUOTA_AUTO_RESUME.delayAfterResetSec);
  assert.equal(dflt.maxPerSession, DEFAULT_QUOTA_AUTO_RESUME.maxPerSession);
  assert.ok(dflt.promptText.length > 0);

  const clamped = normalizeQuotaAutoResumeConfig({
    enabled: 'yes',
    delayAfterResetSec: 9999,
    maxPerSession: -3,
    promptText: '   '
  });
  assert.equal(clamped.enabled, false, 'only literal true enables it');
  assert.equal(clamped.delayAfterResetSec, 120);
  assert.equal(clamped.maxPerSession, 1);
  assert.equal(clamped.promptText, DEFAULT_QUOTA_AUTO_RESUME.promptText, 'blank prompt falls back');

  const tooLow = normalizeQuotaAutoResumeConfig({ enabled: true, delayAfterResetSec: 1, maxPerSession: 99 });
  assert.equal(tooLow.enabled, true);
  assert.equal(tooLow.delayAfterResetSec, 5);
  assert.equal(tooLow.maxPerSession, 10);

  const longPrompt = normalizeQuotaAutoResumeConfig({ promptText: '继'.repeat(500) });
  assert.equal(longPrompt.promptText.length, 200, 'prompt is capped at 200 chars');
});

/* ------------------------------------------------------------------ */
/* Error-text recognition                                             */
/* ------------------------------------------------------------------ */

test('only genuine quota exhaustion text is recognised', () => {
  assert.equal(isQuotaExhaustedErrorText('QUOTA_EXHAUSTED'), true);
  assert.equal(isQuotaExhaustedErrorText('You have exhausted your capacity for this model'), true);
  assert.equal(isQuotaExhaustedErrorText('429 rate limit reached'), true);
  assert.equal(isQuotaExhaustedErrorText('配额已耗尽，请稍后重试'), true);
  assert.equal(isQuotaExhaustedErrorText(''), false);
  assert.equal(isQuotaExhaustedErrorText(null), false);
  assert.equal(isQuotaExhaustedErrorText('HTTP 502 Bad Gateway'), false);
  assert.equal(isQuotaExhaustedErrorText('user cancelled the request'), false);
});

test('model names map onto the quota dashboard pool families', () => {
  assert.equal(classifyModelQuotaFamily('gemini-4-neon-high'), 'gemini');
  assert.equal(classifyModelQuotaFamily('Gemini 3.8 Flash (High)'), 'gemini');
  assert.equal(classifyModelQuotaFamily('claude-sonnet-5-5-medium'), 'claude-gpt');
  assert.equal(classifyModelQuotaFamily('gpt-oss-120b-medium'), 'claude-gpt');
  assert.equal(classifyModelQuotaFamily('deepseek-v3-chat'), 'deepseek');
  assert.equal(classifyModelQuotaFamily('some-unlisted-model'), 'other');
  assert.equal(classifyModelQuotaFamily(''), 'other');
});

/* ------------------------------------------------------------------ */
/* Reset-time parsing                                                 */
/* ------------------------------------------------------------------ */

test('reset moments are read from both absolute stamps and relative phrasing', () => {
  const now = Date.parse('2026-03-01T00:00:00.000Z');
  const future = '2026-03-01T01:30:00.000Z';
  assert.equal(parseResetTimeFromError(`QUOTA_EXHAUSTED, resets at ${future}`, now), Date.parse(future));
  assert.equal(parseResetTimeFromError('quota exhausted, try again in 25m', now), now + 25 * 60 * 1000);
  assert.equal(parseResetTimeFromError('reset in 1h 30m', now), now + 90 * 60 * 1000);
  assert.equal(parseResetTimeFromError('retry after 45s', now), now + 45 * 1000);

  assert.equal(parseResetTimeFromError('', now), 0);
  assert.equal(parseResetTimeFromError(null, now), 0);
  assert.equal(parseResetTimeFromError('something unrelated broke', now), 0);
  // A stamp in the past must never become a schedule.
  assert.equal(parseResetTimeFromError('resets at 2026-02-01T00:00:00.000Z', now), 0);
});

/* ------------------------------------------------------------------ */
/* Live quota snapshot interpretation                                 */
/* ------------------------------------------------------------------ */

test('the quota snapshot separates depleted, recovered and unknown pools', () => {
  const now = Date.parse('2026-03-01T00:00:00.000Z');
  const future = '2026-03-01T00:40:00.000Z';

  const depleted = resolveQuotaResetFromStatus(
    { groups: [{ key: 'gemini', fiveHour: { remainingPct: 0, resetTime: future } }] },
    'gemini',
    now
  );
  assert.equal(depleted.found, true);
  assert.equal(depleted.depleted, true);
  assert.equal(depleted.resetAtMs, Date.parse(future));

  const healthy = resolveQuotaResetFromStatus(
    { groups: [{ key: 'gemini', fiveHour: { remainingPct: 74, resetTime: future } }] },
    'gemini',
    now
  );
  assert.equal(healthy.found, true);
  assert.equal(healthy.depleted, false);
  assert.equal(healthy.recovered, true);
  assert.equal(healthy.remainingPct, 74);

  const missing = resolveQuotaResetFromStatus({ groups: [{ key: 'gemini' }] }, 'claude-gpt', now);
  assert.equal(missing.found, false);
  assert.equal(missing.depleted, false);
});

/* ------------------------------------------------------------------ */
/* Read-only pre-send gate                                            */
/* ------------------------------------------------------------------ */

function makeGateDb(t, steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-qr-gate-'));
  const dbPath = path.join(dir, 'conv.db');
  writeStepsDb(dbPath, steps);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dbPath;
}

test('the pre-send gate passes only for an untouched, idle, unadvanced conversation', (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const dbPath = makeGateDb(t, BASE_STEPS);
  assert.deepEqual(verifyConversationStillBlocked({ DatabaseSync, dbPath, blockedStepIdx: 3 }), { ok: true });
});

test('a newer user turn cancels the resume', (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const dbPath = makeGateDb(t, [...BASE_STEPS, { idx: 5, step_type: 14, status: 3 }]);
  const res = verifyConversationStillBlocked({ DatabaseSync, dbPath, blockedStepIdx: 3 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'user_took_over');
  assert.equal(res.maxUserIdx, 5);
});

test('a session that is running again cancels the resume', (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const dbPath = makeGateDb(t, [...BASE_STEPS, { idx: 6, step_type: 15, status: 2 }]);
  const res = verifyConversationStillBlocked({ DatabaseSync, dbPath, blockedStepIdx: 3 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'session_running');
});

test('a model step after the blocked one cancels the resume', (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const dbPath = makeGateDb(t, [...BASE_STEPS, { idx: 7, step_type: 15, status: 3 }]);
  const res = verifyConversationStillBlocked({ DatabaseSync, dbPath, blockedStepIdx: 3 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'already_progressed');
  assert.equal(res.stepIdx, 7);
});

test('a missing database is reported instead of being treated as blocked', () => {
  const res = verifyConversationStillBlocked({ DatabaseSync: null, dbPath: '/nope.db', blockedStepIdx: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'db_unavailable');
});

/* ------------------------------------------------------------------ */
/* Controller harness                                                 */
/* ------------------------------------------------------------------ */

/**
 * Builds a controller wired to a real conversations directory. `observe()` writes the canonical DB
 * before pushing metrics, so the pre-send gate sees the same shape production sees.
 */
function makeHarness({ quotaBlocked = {}, lsQuota = null, sendResult = { ok: true }, config = {} } = {}) {
  let nowMs = 1_000_000;
  let liveQuota = lsQuota;
  const sent = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-qr-ctrl-'));

  const state = {
    quotaAutoResume: Object.assign({}, DEFAULT_QUOTA_AUTO_RESUME, { enabled: true }, config)
  };

  const ctrl = createQuotaAutoResumeController({
    getConfig: () => ({ enabled: true, quotaAutoResume: state.quotaAutoResume }),
    getDatabaseSync: () => DatabaseSync,
    lsClient: lsQuota ? { getQuotaStatus: async () => liveQuota } : null,
    sendResumeToSession: async (cid, text) => {
      sent.push({ cid, text });
      return typeof sendResult === 'function' ? sendResult(cid, text) : sendResult;
    },
    nowFn: () => nowMs
  });

  const payload = {
    stats: {
      quotaBlocked: quotaBlocked
        ? { blockedStepIdx: 3, modelName: 'gemini-4-neon-high', errorMsg: 'QUOTA_EXHAUSTED', ...quotaBlocked }
        : null,
      generatingPending: false,
      compactingNow: false,
      pendingRetrying: false
    }
  };

  return {
    ctrl,
    sent,
    payload,
    conversationsDir: dir,
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
    setConfig(patch) {
      state.quotaAutoResume = Object.assign({}, state.quotaAutoResume, patch);
    },
    setLiveQuota(q) {
      liveQuota = q;
    },
    writeDb(cid, steps = BASE_STEPS) {
      writeStepsDb(path.join(dir, `${cid}.db`), steps);
    },
    observe(cid, override = null) {
      // The gate always reads the file, so even a custom payload needs a DB on disk.
      this.writeDb(cid);
      return override ? ctrl.observeMetrics(cid, override, dir) : ctrl.observeMetrics(cid, payload, dir);
    },
    healthyQuota() {
      ctrl.observeQuota({ ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 80 } }] });
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('a blocked, reset conversation resumes exactly once', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {}, config: { delayAfterResetSec: 5 } });
  t.after(h.cleanup);

  h.observe('cid-a');
  h.healthyQuota();

  // First tick records the schedule (recovered pool => now + delay), it must not send yet.
  await h.ctrl.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.ctrl.getStatus().pendingCount, 1);

  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].cid, 'cid-a');
  assert.equal(h.sent[0].text, DEFAULT_QUOTA_AUTO_RESUME.promptText);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);

  // At-Most-Once: the same blocked step can never fire again.
  h.advance(60000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.ctrl.getStatus().totalResumed, 1);
});

test('the same blocked step is not re-queued after it already fired', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {}, config: { delayAfterResetSec: 5 } });
  t.after(h.cleanup);

  h.observe('cid-b');
  h.healthyQuota();
  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);

  // A later metrics push for the same step must be ignored outright.
  h.observe('cid-b');
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
  h.advance(60000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
});

test('the per-session cap stops further resumes', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {}, config: { delayAfterResetSec: 5, maxPerSession: 1 } });
  t.after(h.cleanup);

  h.observe('cid-c');
  h.healthyQuota();
  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);

  // A brand-new blocked step in the same session is over the cap.
  const next = JSON.parse(JSON.stringify(h.payload));
  next.stats.quotaBlocked.blockedStepIdx = 60;
  h.ctrl.observeMetrics('cid-c', next, h.conversationsDir);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
});

test('a non-empty composer cancels the pending resume instead of hijacking the draft', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({
    quotaBlocked: {},
    sendResult: { ok: false, reason: 'editor_not_empty' },
    config: { delayAfterResetSec: 5 }
  });
  t.after(h.cleanup);

  h.observe('cid-d');
  h.healthyQuota();
  h.advance(6000);
  await h.ctrl.tick();

  assert.equal(h.sent.length, 1);
  const st = h.ctrl.getStatus();
  assert.equal(st.pendingCount, 0, 'pending entry is dropped, not retried');
  assert.equal(st.totalResumed, 0);
  assert.equal(st.recentEvent.type, 'cancelled');
  assert.equal(st.recentEvent.reason, 'editor_not_empty');

  h.advance(120000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
});

test('a busy pane defers instead of cancelling', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  let attempt = 0;
  const h = makeHarness({
    quotaBlocked: {},
    sendResult: () => {
      attempt += 1;
      return attempt === 1 ? { ok: false, reason: 'pane_busy' } : { ok: true };
    },
    config: { delayAfterResetSec: 5 }
  });
  t.after(h.cleanup);

  h.observe('cid-e');
  h.healthyQuota();
  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.ctrl.getStatus().pendingCount, 1, 'still armed');

  h.advance(16000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.ctrl.getStatus().totalResumed, 1);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
});

test('the live quota re-check postpones a send while the pool is still dry', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const futureReset = new Date(1_000_000 + 30000).toISOString();
  const h = makeHarness({
    quotaBlocked: {},
    lsQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 0, resetTime: futureReset } }] },
    config: { delayAfterResetSec: 5 }
  });
  t.after(h.cleanup);

  h.observe('cid-f');
  h.healthyQuota();
  h.advance(6000);
  await h.ctrl.tick();

  assert.equal(h.sent.length, 0, 'gate 1 blocks the send even though the timer elapsed');
  assert.equal(h.ctrl.getStatus().pendingCount, 1, 'stays queued for the real reset');
  assert.equal(h.ctrl.getStatus().recentEvent.type, 'postponed');

  // The pool recovers: the next attempt goes through.
  h.setLiveQuota({ ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 90 } }] });
  h.advance(70000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
});

test('a future reset stamp keeps the resume parked until it arrives', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ config: {} });
  t.after(h.cleanup);

  const resetAt = new Date(h.now() + 3600000).toISOString();
  h.observe('cid-g', {
    stats: {
      quotaBlocked: {
        blockedStepIdx: 3,
        modelName: 'gemini-4-neon-high',
        errorMsg: `QUOTA_EXHAUSTED; resets at ${resetAt}`
      },
      generatingPending: false,
      compactingNow: false,
      pendingRetrying: false
    }
  });
  // No live quota push: the schedule must come from the stamp inside the error text alone. A
  // "recovered" snapshot would legitimately shorten the wait, which is a different scenario.

  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 0, 'nowhere near the advertised reset');

  h.advance(3610000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 1);
});

test('a user turn written before the send cancels it at gate 2', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {}, config: { delayAfterResetSec: 5 } });
  t.after(h.cleanup);

  h.observe('cid-h');
  h.healthyQuota();
  // The user keeps talking while the resume is armed.
  h.writeDb('cid-h', [...BASE_STEPS, { idx: 9, step_type: 14, status: 3 }]);

  h.advance(6000);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
  assert.equal(h.ctrl.getStatus().recentEvent.type, 'cancelled');
  assert.equal(h.ctrl.getStatus().recentEvent.reason, 'user_took_over');
});

test('a busy conversation is never queued', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {} });
  t.after(h.cleanup);

  const busy = JSON.parse(JSON.stringify(h.payload));
  busy.stats.generatingPending = true;
  h.ctrl.observeMetrics('cid-i', busy, h.conversationsDir);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
});

test('a healthy conversation with no quota marker is never queued', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: null });
  t.after(h.cleanup);
  h.ctrl.observeMetrics('cid-j', h.payload, h.conversationsDir);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
});

test('cancelling by cid and cancelling everything both clear the queue', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {} });
  t.after(h.cleanup);

  h.observe('cid-k');
  h.observe('cid-k2');
  assert.equal(h.ctrl.getStatus().pendingCount, 2);

  assert.equal(h.ctrl.cancelPending('cid-k'), true);
  assert.equal(h.ctrl.getStatus().pendingCount, 1);

  assert.equal(h.ctrl.cancelPending(), true);
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
  assert.equal(h.ctrl.cancelPending(), false, 'cancelling an empty queue reports nothing');
});

test('disabling the feature or switching accounts drops every pending resume', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {} });
  t.after(h.cleanup);

  h.observe('cid-l');
  assert.equal(h.ctrl.getStatus().pendingCount, 1);
  h.setConfig({ enabled: false });
  h.ctrl.syncState();
  assert.equal(h.ctrl.getStatus().pendingCount, 0);

  h.setConfig({ enabled: true });
  h.observe('cid-m');
  assert.equal(h.ctrl.getStatus().pendingCount, 1);
  h.ctrl.resetForAccountChange();
  const st = h.ctrl.getStatus();
  assert.equal(st.pendingCount, 0);
  assert.equal(st.totalResumed, 0);
  assert.equal(st.recentEvent.type, 'account_reset');
});

test('a disabled controller queues nothing even when metrics say the quota is gone', async (t) => {
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const h = makeHarness({ quotaBlocked: {}, config: { enabled: false } });
  t.after(h.cleanup);

  h.observe('cid-n');
  assert.equal(h.ctrl.getStatus().pendingCount, 0);
  await h.ctrl.tick();
  assert.equal(h.sent.length, 0);
});
