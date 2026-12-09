/**
 * tests/task-watchdog.test.mjs — Background Task Watchdog & Auto-Continue Tests
 *
 * The watchdog is allowed to type into a conversation on its own, so the interesting behaviour is
 * everything that makes it refuse: a session that is still busy, a live quota wall, a user cancel, a
 * stall this daemon never watched go active, a step that already fired, and the per-session cap.
 *
 * Every controller case runs against a real `<cid>.db` on disk, because the read-only pre-send gate
 * opens that file with node:sqlite. A mocked gate would hide the one bug that matters most: a
 * scheduler that wakes a conversation the user already took back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  DEFAULT_TASK_WATCHDOG,
  normalizeTaskWatchdogConfig,
  isRunCommandStepLabel,
  classifyTaskHalt,
  probeRunningTaskLogStall,
  buildWatchdogPrompt,
  createTaskWatchdogController
} = await import('../core/daemon/task-watchdog.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}

/** Canonical fixture: one finished user turn, one finished checkpoint step. */
const BASE_STEPS = [
  { idx: 1, step_type: 14, status: 3 },
  { idx: 2, step_type: 23, status: 3 }
];

function writeStepsDb(dbPath, steps) {
  // Idempotent on purpose: a test rewrites the same `<cid>.db` to simulate the user taking over
  // while the wake-up is armed, and CREATE TABLE would otherwise fail on the second pass.
  try {
    fs.rmSync(dbPath, { force: true });
  } catch {}
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
  for (const s of steps) ins.run(s.idx, s.step_type, s.status == null ? 3 : s.status);
  db.close();
}

/** One metrics `stats` object shaped like the daemon's payload. */
function statsWith(overrides = {}) {
  return Object.assign(
    {
      generatingPending: false,
      compactingNow: false,
      pendingRetrying: false,
      quotaBlocked: null,
      lastErrorMsg: '',
      tailStepInfo: null,
      runningToolInfo: null
    },
    overrides
  );
}

function payloadWith(stats) {
  return { hasData: true, stats };
}

/* ------------------------------------------------------------------ */
/* Config normalization                                               */
/* ------------------------------------------------------------------ */

test('task watchdog config clamps every field and stays disabled by default', () => {
  const dflt = normalizeTaskWatchdogConfig(undefined);
  assert.equal(dflt.enabled, false);
  assert.equal(dflt.idleGraceSec, DEFAULT_TASK_WATCHDOG.idleGraceSec);
  assert.equal(dflt.stallAlertSec, DEFAULT_TASK_WATCHDOG.stallAlertSec);
  assert.equal(dflt.maxPerSession, DEFAULT_TASK_WATCHDOG.maxPerSession);
  assert.ok(dflt.promptText.length > 0);

  const clamped = normalizeTaskWatchdogConfig({
    enabled: 'yes',
    idleGraceSec: 9999,
    stallAlertSec: 1,
    maxPerSession: -3,
    promptText: '   '
  });
  assert.equal(clamped.enabled, false, 'only literal true enables it');
  assert.equal(clamped.idleGraceSec, 180);
  assert.equal(clamped.stallAlertSec, 60);
  assert.equal(clamped.maxPerSession, 1);
  assert.equal(clamped.promptText, DEFAULT_TASK_WATCHDOG.promptText, 'blank prompt falls back');

  const tooLow = normalizeTaskWatchdogConfig({
    enabled: true,
    idleGraceSec: 1,
    stallAlertSec: 9999,
    maxPerSession: 99
  });
  assert.equal(tooLow.enabled, true);
  assert.equal(tooLow.idleGraceSec, 10);
  assert.equal(tooLow.stallAlertSec, 900);
  assert.equal(tooLow.maxPerSession, 20);

  const longPrompt = normalizeTaskWatchdogConfig({ promptText: '继'.repeat(500) });
  assert.equal(longPrompt.promptText.length, 200, 'prompt is truncated at 200 chars');

  const kept = normalizeTaskWatchdogConfig({ promptText: '  继续   ' });
  assert.equal(kept.promptText, '继续', 'prompt is trimmed');

  assert.equal(normalizeTaskWatchdogConfig('yes').enabled, false, 'a non-object falls back to defaults');
});

test('run_command detection reads the tool label', () => {
  assert.equal(isRunCommandStepLabel('{"toolSummary":"Run tests","CommandLine":"npm test"} run_command'), true);
  assert.equal(isRunCommandStepLabel('read_file'), false);
  assert.equal(isRunCommandStepLabel(''), false);
});

/* ------------------------------------------------------------------ */
/* Halt classification                                                */
/* ------------------------------------------------------------------ */

test('a finished run_command with no model follow-up is a wake-up case', () => {
  for (const status of [3, 5]) {
    const halt = classifyTaskHalt(
      statsWith({
        tailStepInfo: {
          idx: 3,
          stepType: 132,
          status,
          isTailOfSession: true,
          isRunCommand: true,
          startedAtMs: 5000,
          errorText: ''
        }
      })
    );
    assert.equal(halt.kind, 'tool_wakeup_missed');
    assert.equal(halt.stepIdx, 3);
    assert.equal(halt.startedAtMs, 5000);
  }
});

test('a failed or cancelled tool step at the tail is a halt', () => {
  for (const status of [4, 6, 7]) {
    const halt = classifyTaskHalt(
      statsWith({
        tailStepInfo: {
          idx: 9,
          stepType: 132,
          status,
          isTailOfSession: true,
          isRunCommand: false,
          startedAtMs: 7000,
          errorText: 'Command timed out after 300s'
        }
      })
    );
    assert.equal(halt.kind, 'tool_halted');
    assert.equal(halt.stepIdx, 9);
    assert.match(halt.detail, /timed out/i);
  }
});

test('an API error at the tail is a halt even without a tool step', () => {
  const halt = classifyTaskHalt(
    statsWith({
      lastErrorMsg: 'API error (attempt 6): request failed: Post "http://127.0.0.1": EOF'
    })
  );
  assert.equal(halt.kind, 'error_halted');
  assert.equal(halt.stepIdx, -1);
  assert.match(halt.detail, /API error/i);

  const gateway = classifyTaskHalt(statsWith({ lastErrorMsg: 'upstream connect error: 503' }));
  assert.equal(gateway.kind, 'error_halted');
});

test('a run_command that is not the tail of the session is left alone', () => {
  const halt = classifyTaskHalt(
    statsWith({
      tailStepInfo: {
        idx: 3,
        stepType: 132,
        status: 3,
        isTailOfSession: false,
        isRunCommand: true,
        startedAtMs: 5000,
        errorText: ''
      }
    })
  );
  assert.equal(halt, null, 'the model already moved on past this step');
});

test('busy, quota-blocked, user-cancelled and clean finishes never wake', () => {
  const tail = {
    idx: 3,
    stepType: 132,
    status: 3,
    isTailOfSession: true,
    isRunCommand: true,
    startedAtMs: 5000,
    errorText: ''
  };
  assert.equal(classifyTaskHalt(statsWith({ tailStepInfo: tail, generatingPending: true })), null);
  assert.equal(classifyTaskHalt(statsWith({ tailStepInfo: tail, compactingNow: true })), null);
  assert.equal(classifyTaskHalt(statsWith({ tailStepInfo: tail, pendingRetrying: true })), null);
  assert.equal(
    classifyTaskHalt(statsWith({ tailStepInfo: tail, quotaBlocked: { blockedStepIdx: 3 } })),
    null,
    'a quota wall belongs to the quota scheduler'
  );
  assert.equal(
    classifyTaskHalt(statsWith({ lastErrorMsg: 'QUOTA_EXHAUSTED: your capacity is exhausted' })),
    null
  );
  assert.equal(classifyTaskHalt(statsWith({ lastErrorMsg: 'Cancelled by user' })), null);
  assert.equal(classifyTaskHalt(statsWith({ lastErrorMsg: '已取消' })), null);

  // A model reply that simply finished is not a stall.
  assert.equal(
    classifyTaskHalt(
      statsWith({
        tailStepInfo: {
          idx: 12,
          stepType: 15,
          status: 3,
          isTailOfSession: true,
          isRunCommand: false,
          startedAtMs: 9000,
          errorText: ''
        }
      })
    ),
    null
  );
  assert.equal(classifyTaskHalt(null), null);
  assert.equal(classifyTaskHalt({}), null);
});

/* ------------------------------------------------------------------ */
/* Stall probing                                                      */
/* ------------------------------------------------------------------ */

test('a silent background task log is reported, a fresh one is not', () => {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-tw-stall-'));
  const cid = 'c0ffee00-1111-2222-3333-444455556666';
  const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const logPath = path.join(tasksDir, 'task-7.log');
  fs.writeFileSync(logPath, 'building...\n', 'utf8');

  const nowMs = 10_000_000;
  const old = new Date(nowMs - 400_000);
  fs.utimesSync(logPath, old, old);

  const stalled = probeRunningTaskLogStall({
    brainDir,
    cid,
    stepIdx: 7,
    startedAtMs: nowMs - 500_000,
    stallAlertSec: 180,
    nowMs
  });
  assert.ok(stalled, 'silence past the threshold must be reported');
  assert.equal(stalled.stepIdx, 7);
  assert.ok(stalled.silentSec >= 180);
  assert.equal(stalled.hasLog, true);

  const fresh = new Date(nowMs - 5_000);
  fs.utimesSync(logPath, fresh, fresh);
  assert.equal(
    probeRunningTaskLogStall({ brainDir, cid, stepIdx: 7, startedAtMs: 0, stallAlertSec: 180, nowMs }),
    null,
    'a log written 5s ago is alive'
  );

  // No log at all, but the step itself started long ago: still worth reporting.
  const noLog = probeRunningTaskLogStall({
    brainDir,
    cid,
    stepIdx: 999,
    startedAtMs: nowMs - 600_000,
    stallAlertSec: 180,
    nowMs
  });
  assert.ok(noLog);
  assert.equal(noLog.hasLog, false);
  assert.equal(noLog.stepIdx, 999);

  assert.equal(probeRunningTaskLogStall({ brainDir, cid, stepIdx: -1, stallAlertSec: 180, nowMs }), null);
  assert.equal(probeRunningTaskLogStall({ brainDir: '', cid, stepIdx: 7, stallAlertSec: 180, nowMs }), null);

  fs.rmSync(brainDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Prompt assembly                                                    */
/* ------------------------------------------------------------------ */

test('the default prompt carries a task or step anchor, a custom one is sent verbatim', () => {
  const cfgLocal = normalizeTaskWatchdogConfig({ enabled: true });
  const toolPrompt = buildWatchdogPrompt(cfgLocal, { kind: 'tool_wakeup_missed', stepIdx: 3 });
  assert.ok(toolPrompt.startsWith('[task-3] '), toolPrompt);
  assert.ok(toolPrompt.includes(DEFAULT_TASK_WATCHDOG.promptText));

  const errPrompt = buildWatchdogPrompt(cfgLocal, { kind: 'error_halted', stepIdx: 41 });
  assert.ok(errPrompt.startsWith('[step #41] '), errPrompt);

  const unknownIdx = buildWatchdogPrompt(cfgLocal, { kind: 'error_halted', stepIdx: -1 });
  assert.equal(unknownIdx, DEFAULT_TASK_WATCHDOG.promptText, 'no anchor when the step is unknown');

  const custom = buildWatchdogPrompt(normalizeTaskWatchdogConfig({ promptText: '继续干活' }), {
    kind: 'tool_halted',
    stepIdx: 5
  });
  assert.equal(custom, '继续干活', 'a custom prompt is never decorated');
});

/* ------------------------------------------------------------------ */
/* Controller harness                                                 */
/* ------------------------------------------------------------------ */

function makeHarness({ config = {}, sendResult = { ok: true } } = {}) {
  let nowMs = 1_000_000;
  const sent = [];
  const conversationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-tw-ctrl-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-tw-brain-'));

  const state = {
    taskWatchdog: Object.assign({}, DEFAULT_TASK_WATCHDOG, { enabled: true }, config)
  };

  const ctrl = createTaskWatchdogController({
    getConfig: () => ({ enabled: true, taskWatchdog: state.taskWatchdog }),
    getDatabaseSync: () => DatabaseSync,
    sendResumeToSession: async (cid, text) => {
      sent.push({ cid, text });
      return typeof sendResult === 'function' ? sendResult(cid, text) : sendResult;
    },
    brainDir,
    nowFn: () => nowMs
  });

  return {
    ctrl,
    sent,
    brainDir,
    conversationsDir,
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
    setConfig(patch) {
      state.taskWatchdog = Object.assign({}, state.taskWatchdog, patch);
    },
    config: () => state.taskWatchdog,
    writeDb(cid, steps = BASE_STEPS) {
      writeStepsDb(path.join(conversationsDir, `${cid}.db`), steps);
    },
    observe(cid, stats) {
      // The gate always reads the file, so a DB must exist even for a pure queue-only assertion.
      if (!fs.existsSync(path.join(conversationsDir, `${cid}.db`))) this.writeDb(cid);
      return ctrl.observeMetrics(cid, payloadWith(stats), conversationsDir);
    },
    cleanup() {
      fs.rmSync(conversationsDir, { recursive: true, force: true });
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  };
}

const CID_A = 'aaaaaaaa-1111-2222-3333-444455556666';

function wakeMissed(idx = 3, startedAtMs = 1_000_000) {
  return statsWith({
    tailStepInfo: {
      idx,
      stepType: 132,
      status: 3,
      isTailOfSession: true,
      isRunCommand: true,
      startedAtMs,
      errorText: ''
    }
  });
}

/* ------------------------------------------------------------------ */
/* Controller behaviour                                               */
/* ------------------------------------------------------------------ */

test('a missed wake-up fires once after the grace period and never twice', async () => {
  const h = makeHarness({ config: { idleGraceSec: 25 } });
  try {
    h.observe(CID_A, wakeMissed(3));
    assert.equal(h.ctrl.getStatus().pendingCount, 1);

    h.advance(10_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 0, 'still inside the grace period');

    h.advance(20_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].cid, CID_A);
    assert.ok(h.sent[0].text.startsWith('[task-3] '), h.sent[0].text);

    const status = h.ctrl.getStatus();
    assert.equal(status.pendingCount, 0);
    assert.equal(status.totalResumed, 1);
    assert.equal(status.recentEvent.type, 'resumed');

    // The same step re-observed must never fire again, even hours later.
    h.advance(3_600_000);
    h.observe(CID_A, wakeMissed(3));
    assert.equal(h.ctrl.getStatus().pendingCount, 0, 'At-Most-Once per cid:stepIdx');
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);
  } finally {
    h.cleanup();
  }
});

test('an old conversation this daemon never watched go active is never woken', async () => {
  const h = makeHarness();
  try {
    const twoHoursAgo = h.now() - 2 * 60 * 60 * 1000;
    h.observe(CID_A, wakeMissed(9, twoHoursAgo));
    assert.equal(h.ctrl.getStatus().pendingCount, 0, 'stale history must not be armed');
    h.advance(120_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 0);
  } finally {
    h.cleanup();
  }
});

test('a session seen active is armed even when the halt carries no timestamp', async () => {
  const h = makeHarness();
  try {
    // Watch it work first: this is what a real conversation looks like right before it stalls.
    h.observe(CID_A, statsWith({ generatingPending: true }));
    h.advance(5_000);
    h.observe(
      CID_A,
      statsWith({
        tailStepInfo: {
          idx: 12,
          stepType: 132,
          status: 6,
          isTailOfSession: true,
          isRunCommand: false,
          startedAtMs: 0,
          errorText: 'Command timed out after 600s'
        }
      })
    );
    assert.equal(h.ctrl.getStatus().pendingCount, 1, 'freshness comes from the seen-active set');
    h.advance(30_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);
    assert.ok(h.sent[0].text.startsWith('[task-12] '), h.sent[0].text);
  } finally {
    h.cleanup();
  }
});

test('a live quota wall clears the queue and yields to the quota scheduler', async () => {
  const h = makeHarness();
  try {
    h.observe(CID_A, wakeMissed(3));
    assert.equal(h.ctrl.getStatus().pendingCount, 1);
    h.observe(
      CID_A,
      statsWith({
        quotaBlocked: { blockedStepIdx: 3, errorMsg: 'QUOTA_EXHAUSTED' },
        tailStepInfo: wakeMissed(3).tailStepInfo
      })
    );
    assert.equal(h.ctrl.getStatus().pendingCount, 0, 'quota resume owns this session now');
    h.advance(60_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 0);
  } finally {
    h.cleanup();
  }
});

test('the per-session cap stops the second wake-up', async () => {
  const h = makeHarness({ config: { maxPerSession: 1, idleGraceSec: 10 } });
  try {
    h.observe(CID_A, wakeMissed(3));
    h.advance(11_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);

    h.advance(5_000);
    h.observe(CID_A, wakeMissed(8, h.now()));
    assert.equal(h.ctrl.getStatus().pendingCount, 0, 'cap already spent');
    h.advance(20_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);
  } finally {
    h.cleanup();
  }
});

test('a user turn arriving before the send cancels the wake-up', async () => {
  const h = makeHarness({ config: { idleGraceSec: 10 } });
  try {
    h.observe(CID_A, wakeMissed(3));
    // The user typed something while the grace period was running.
    h.writeDb(CID_A, [...BASE_STEPS, { idx: 5, step_type: 14, status: 3 }]);
    h.advance(11_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 0, 'never talk over the user');
    const status = h.ctrl.getStatus();
    assert.equal(status.pendingCount, 0);
    assert.equal(status.recentEvent.type, 'cancelled');
    assert.equal(status.recentEvent.reason, 'user_took_over');
  } finally {
    h.cleanup();
  }
});

test('a non-empty composer cancels immediately, a busy pane retries on a throttle', async () => {
  const answers = [{ ok: false, reason: 'editor_not_empty' }];
  const h = makeHarness({
    config: { idleGraceSec: 10 },
    sendResult: () => answers.shift() || { ok: true }
  });
  try {
    h.observe(CID_A, wakeMissed(3));
    h.advance(11_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 1);
    const st = h.ctrl.getStatus();
    assert.equal(st.pendingCount, 0, 'a draft is the user typing: stop permanently');
    assert.equal(st.recentEvent.reason, 'editor_not_empty');

    // New step, pane busy this time: it must stay armed and retry after the throttle.
    answers.push({ ok: false, reason: 'pane_busy' });
    h.advance(1_000);
    h.observe(CID_A, wakeMissed(11, h.now()));
    h.advance(11_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 2);
    assert.equal(h.ctrl.getStatus().pendingCount, 1, 'still waiting for the pane');
    assert.equal(h.ctrl.getStatus().recentEvent.type, 'deferred');

    // The throttle is 15s; anything less must not try again.
    h.advance(5_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 2);
    h.advance(11_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 3, 'retried after the throttle');
    assert.equal(h.ctrl.getStatus().pendingCount, 0);
  } finally {
    h.cleanup();
  }
});

test('a silent running task is reported and cleared when the run ends', () => {
  const h = makeHarness({ config: { stallAlertSec: 120 } });
  try {
    const cid = 'bbbbbbbb-1111-2222-3333-444455556666';
    const tasksDir = path.join(h.brainDir, cid, '.system_generated', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    const logPath = path.join(tasksDir, 'task-7.log');
    fs.writeFileSync(logPath, 'compiling\n', 'utf8');
    const startedAtMs = h.now() - 400_000;
    const old = new Date(startedAtMs);
    fs.utimesSync(logPath, old, old);

    h.observe(
      cid,
      statsWith({ runningToolInfo: { idx: 7, stepType: 132, status: 1, startedAtMs } })
    );
    let st = h.ctrl.getStatus();
    assert.equal(st.stalledCount, 1);
    assert.equal(st.stalled[0].stepIdx, 7);
    assert.ok(st.stalled[0].silentSec >= 120);

    // The task finished: nothing is running any more, so the warning clears itself.
    h.observe(cid, statsWith({}));
    st = h.ctrl.getStatus();
    assert.equal(st.stalledCount, 0);
  } finally {
    h.cleanup();
  }
});

test('cancel, disable and account switch all reset the state', async () => {
  const h = makeHarness();
  try {
    h.observe(CID_A, wakeMissed(3));
    assert.equal(h.ctrl.getStatus().pendingCount, 1);
    assert.equal(h.ctrl.cancelPending(), true);
    assert.equal(h.ctrl.getStatus().pendingCount, 0);
    assert.equal(h.ctrl.getStatus().recentEvent.reason, 'manual');

    h.observe(CID_A, wakeMissed(4));
    assert.equal(h.ctrl.getStatus().pendingCount, 1);
    h.setConfig({ enabled: false });
    h.ctrl.syncState();
    assert.equal(h.ctrl.getStatus().pendingCount, 0, 'turning the switch off drops the queue');

    h.setConfig({ enabled: true });
    h.observe(CID_A, wakeMissed(5));
    assert.equal(h.ctrl.getStatus().pendingCount, 1);
    h.ctrl.resetForAccountChange();
    assert.equal(h.ctrl.getStatus().pendingCount, 0);
    assert.equal(h.ctrl.getStatus().stalledCount, 0);
    assert.equal(h.ctrl.getStatus().recentEvent.type, 'account_reset');

    // A disabled controller never arms anything, even with a perfect stall.
    h.setConfig({ enabled: false });
    h.observe(CID_A, wakeMissed(6));
    assert.equal(h.ctrl.getStatus().pendingCount, 0);
    h.advance(60_000);
    await h.ctrl.tick();
    assert.equal(h.sent.length, 0);
  } finally {
    h.cleanup();
  }
});
