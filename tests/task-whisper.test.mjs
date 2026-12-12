/**
 * Task-progress pill contract tests.
 *
 * The composer progress line replaced the sidebar quota card, so both halves of the pipeline need
 * pinning: the daemon must recover the agent's own `update_steps` checklist (newest snapshot only)
 * and the renderer must never reintroduce an expansion chevron — the whole header is the toggle.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const {
  extractStepsChecklistFromRows,
  parseStepToolSummary
} = await import('../core/daemon/protobuf.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

// ---------------------------------------------------------------------------
// Minimal protobuf encoder (mirrors the wire shape the host writes for steps).
// ---------------------------------------------------------------------------
function encVarint(n) {
  const out = [];
  let v = Math.max(0, Math.floor(n));
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
  return Buffer.from(out);
}

function pbVarint(field, value) {
  return Buffer.concat([encVarint(field << 3), encVarint(value)]);
}

function pbBytes(field, buf) {
  const body = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encVarint((field << 3) | 2), encVarint(body.length), body]);
}

function tsMessage(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

/**
 * Builds step metadata with timing fields plus arbitrary leaf strings.
 *
 * The flattened leaf list is what the parsers scan, so the order of `leaves` decides which string
 * the tool-name detector pairs with the preceding `call_` marker.
 */
function stepMeta({ createdMs = 0, startedMs = 0, completedMs = 0, leaves = [] } = {}) {
  const parts = [];
  if (createdMs > 0) parts.push(pbBytes(1, tsMessage(createdMs)));
  if (startedMs > 0) parts.push(pbBytes(32, tsMessage(startedMs)));
  if (completedMs > 0) parts.push(pbBytes(8, tsMessage(completedMs)));
  for (let i = 0; i < leaves.length; i++) parts.push(pbBytes(10 + i, leaves[i]));
  return Buffer.concat(parts);
}

function toolMeta(toolName, args, { startedMs = 0, completedMs = 0 } = {}) {
  return stepMeta({
    startedMs,
    completedMs,
    leaves: [`call_${toolName}_1`, toolName, JSON.stringify(args || {})]
  });
}

// ---------------------------------------------------------------------------
// Checklist parser
// ---------------------------------------------------------------------------
test('extractStepsChecklistFromRows maps statuses and truncates at 12', () => {
  const meta = stepMeta({
    leaves: [
      JSON.stringify({
        steps: [
          { title: '读取源码', status: 'done' },
          { title: '改写逻辑', status: 'in_progress' },
          { title: '跑测试', status: 'failed' },
          { title: '收尾', status: 'pending' }
        ]
      })
    ]
  });
  const tasks = extractStepsChecklistFromRows([{ idx: 5, metadata: meta }]);
  assert.deepEqual(tasks, [
    { title: '读取源码', status: 'complete' },
    { title: '改写逻辑', status: 'running' },
    { title: '跑测试', status: 'error' },
    { title: '收尾', status: 'pending' }
  ]);

  const many = Array.from({ length: 20 }, (_, i) => ({ title: `步骤 ${i}`, status: 'pending' }));
  const capped = extractStepsChecklistFromRows([{ idx: 6, metadata: stepMeta({ leaves: [JSON.stringify({ steps: many })] }) }]);
  assert.equal(capped.length, 12, 'checklist must be capped at 12 entries');
});

test('extractStepsChecklistFromRows prefers the newest snapshot in a DESC row list', () => {
  const newest = stepMeta({ leaves: [JSON.stringify({ steps: [{ title: '新', status: 'done' }] })] });
  const older = stepMeta({ leaves: [JSON.stringify({ steps: [{ title: '旧', status: 'pending' }] })] });
  // Rows arrive newest-first; the stale snapshot must never win.
  const tasks = extractStepsChecklistFromRows([
    { idx: 9, metadata: newest },
    { idx: 7, metadata: older }
  ]);
  assert.deepEqual(tasks, [{ title: '新', status: 'complete' }]);
});

test('extractStepsChecklistFromRows tolerates junk and empty input', () => {
  assert.deepEqual(extractStepsChecklistFromRows([]), []);
  assert.deepEqual(extractStepsChecklistFromRows(null), []);
  assert.deepEqual(extractStepsChecklistFromRows([{ idx: 1, metadata: null }]), []);
  assert.deepEqual(
    extractStepsChecklistFromRows([
      { idx: 2, metadata: stepMeta({ leaves: ['{not json', '{"steps":[]}', '{"steps":[{"title":""}]}'] }) }
    ]),
    []
  );
});

// ---------------------------------------------------------------------------
// Tool summary: the pill must not narrate its own bookkeeping tools
// ---------------------------------------------------------------------------
test('parseStepToolSummary flags update_steps / update_focus as meta tools', () => {
  const stepsRow = {
    idx: 3,
    status: 3,
    metadata: toolMeta('update_steps', { steps: [{ title: 'a', status: 'done' }] }, { startedMs: 1000, completedMs: 1500 })
  };
  const parsedSteps = parseStepToolSummary(stepsRow);
  assert.equal(parsedSteps.toolName, 'update_steps');
  assert.equal(parsedSteps.isMetaTool, true);

  const focusRow = {
    idx: 4,
    status: 3,
    metadata: toolMeta('update_focus', { focus: '写样式' }, { startedMs: 1000, completedMs: 2000 })
  };
  const parsedFocus = parseStepToolSummary(focusRow);
  assert.equal(parsedFocus.isMetaTool, true);

  const readRow = {
    idx: 5,
    status: 3,
    metadata: toolMeta('read_file', { Path: 'c:/x/y.mjs', toolSummary: '读取 y.mjs' }, { startedMs: 1000, completedMs: 1200 })
  };
  const parsedRead = parseStepToolSummary(readRow);
  assert.equal(parsedRead.isMetaTool, false);
  assert.equal(parsedRead.label, '读取 y.mjs');
  assert.equal(parsedRead.status, 'complete');
});

// ---------------------------------------------------------------------------
// End-to-end: payload.stats.taskProgress
// ---------------------------------------------------------------------------
test('metrics reader emits stats.taskProgress with newest-five activity in chronological order', { skip: DatabaseSync ? false : 'node:sqlite unavailable' }, async () => {
  const { createMetricsReader } = await import('../core/daemon/sqlite-metrics.mjs');
  const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const turnStartMs = 1_700_000_000_000;

  const openDb = () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT)');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB)');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details TEXT)');

    // One generation row so the reader has a `last` sample to build stats from.
    const usage = Buffer.concat([pbVarint(2, 12000), pbVarint(3, 400), pbVarint(5, 50000)]);
    const chatStart = pbBytes(10, pbVarint(4, 256000));
    const chat = Buffer.concat([pbBytes(4, usage), pbBytes(9, chatStart), pbBytes(21, Buffer.from('Gemini 4 Neon', 'utf8'))]);
    const genBuf = Buffer.concat([pbBytes(1, chat), pbVarint(2, 20)]);
    db.prepare('INSERT INTO gen_metadata (idx, size, data) VALUES (?, ?, ?)').run(0, genBuf.length, genBuf);

    const insStep = db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload, error_details) VALUES (?, ?, ?, ?, ?, ?)'
    );

    // User turn marker with a real start timestamp.
    insStep.run(0, 14, 3, stepMeta({ startedMs: turnStartMs }), null, null);

    // Seven tool steps (idx 10..16). idx 16 is still running, which is what makes the pill "live".
    for (let i = 0; i < 7; i++) {
      const idx = 10 + i;
      const running = idx === 16;
      insStep.run(
        idx,
        running ? 2 : 3,
        running ? 2 : 3,
        toolMeta(
          'read_file',
          { Path: `c:/repo/file-${idx}.mjs`, toolSummary: `读取 file-${idx}.mjs` },
          { startedMs: turnStartMs + idx * 1000, completedMs: turnStartMs + idx * 1000 + 250 }
        ),
        null,
        null
      );
    }

    // Newest row is the agent's own checklist; it must be lifted out of the activity feed.
    insStep.run(
      17,
      5,
      3,
      stepMeta({
        startedMs: turnStartMs + 17_000,
        completedMs: turnStartMs + 17_200,
        leaves: [
          'call_update_steps_1',
          'update_steps',
          JSON.stringify({
            steps: [
              { title: '读代码', status: 'done' },
              { title: '写实现', status: 'in_progress' }
            ]
          })
        ]
      }),
      null,
      null
    );

    return db;
  };

  const reader = createMetricsReader({
    getDatabaseSync: () => DatabaseSync,
    getConfig: () => ({
      manualContextLimit: 0,
      fallbackContextLimit: 256000,
      telemetryLayout: 'compact',
      telemetryCacheMode: 'session',
      contextLimit: 'auto'
    }),
    getSessionContextLimit: () => 0,
    getMagpieContextWindow: () => 0,
    getMagpieCatalogSig: () => ''
  });

  const payload = reader.parseConversationMetrics(cid, '/nonexistent', {
    cacheKey: `mem://${cid}`,
    rawDbSig: 'sig-task-whisper',
    openDb
  });

  assert.ok(payload && payload.hasData, 'fixture must produce a payload');
  const tp = payload.stats.taskProgress;
  assert.ok(tp, 'stats.taskProgress must exist');
  assert.equal(tp.conversationId, cid);
  assert.equal(tp.turnIdx, 0);
  assert.deepEqual(tp.tasks, [
    { title: '读代码', status: 'complete' },
    { title: '写实现', status: 'running' }
  ]);
  assert.equal(tp.status, 'running');
  assert.equal(tp.phase, 'tool');
  assert.equal(tp.toolCount, 7, 'tool count excludes user/generation/error/checkpoint rows');
  assert.equal(tp.recentActivity.length, 5, 'activity feed keeps the newest five tools');
  assert.equal(
    tp.recentActivity.some((a) => a.label && a.label.indexOf('update_steps') >= 0),
    false,
    'the checklist call must not be narrated as a tool'
  );
  // Newest-five means the last entry is the most recent tool (idx 15, since 16 is filtered by the
  // LIMIT window ordering only if it had been dropped; it is included, so it must be last).
  const idxs = tp.recentActivity.map((a) => a.idx);
  assert.deepEqual(idxs, [...idxs].sort((a, b) => a - b), 'activity must be chronological');
  assert.equal(idxs[idxs.length - 1], 16, 'newest tool must be last');
  assert.equal(tp.recentActivity[tp.recentActivity.length - 1].status, 'running');
  assert.ok(tp.startedAtMs > 0, 'turn start must come from the user step');
});

// ---------------------------------------------------------------------------
// Static design contract
// ---------------------------------------------------------------------------
test('task pill header renders no expansion chevron and keeps the frameless rest state', () => {
  const uiSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/50-telemetry-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/styles/30-telemetry.css'), 'utf8');
  const headSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/00-head.js'), 'utf8');

  const start = uiSrc.indexOf('<button type="button" class="ag-tw-head"');
  assert.ok(start > 0, 'header template must exist');
  const end = uiSrc.indexOf("'</button>'", start);
  assert.ok(end > start, 'header template must terminate');
  const tpl = uiSrc.slice(start, end);
  for (const glyph of ['⌄', '›', '▾', '▼', '∨']) {
    assert.equal(tpl.includes(glyph), false, `header must not contain an expansion glyph ${glyph}`);
  }
  assert.match(tpl, /aria-expanded="false"/, 'header is a real toggle button');

  // At rest: frameless and borderless, but already full-radius so hover can paint without a jump.
  assert.match(cssSrc, /\.ag-tw-head\s*\{[\s\S]*?border:\s*0;[\s\S]*?border-radius:\s*999px;/);
  assert.match(cssSrc, /\.ag-tw-head\s*\{[\s\S]*?background:\s*transparent;/);
  // Opening grows the drawer downwards, which is what pushes the header up.
  assert.match(cssSrc, /\.ag-tw-drawer\s*\{[\s\S]*?grid-template-rows:\s*0fr;/);
  assert.match(cssSrc, /\[data-open="1"\]\s*\.ag-tw-drawer\s*\{[\s\S]*?grid-template-rows:\s*1fr;/);
  // The i18n engine must not translate filenames inside the pill.
  assert.match(headSrc, /\.ag-task-whisper/);
});

test('executor metadata preserves step zero and identifies the running model', async () => {
  const { parseExecutorMetadataRow } = await import('../core/daemon/protobuf.mjs');
  const config = Buffer.concat([pbVarint(1, 2018), pbBytes(60, pbVarint(1, 2018))]);
  const data = Buffer.concat([pbVarint(3, 0), pbBytes(10, pbBytes(1, config))]);
  assert.deepEqual(parseExecutorMetadataRow({ idx: 4, data }), {
    idx: 4, lastStepIdx: 0, runModelEnum: 2018, executionModelEnum: 2018, role: 'execution'
  });
  assert.equal(parseExecutorMetadataRow({ data: pbVarint(1, 4) }), null);
  assert.equal(parseExecutorMetadataRow({ data: 'invalid' }), null);
});

test('role recovery respects single-model history, active turns and immutable cached rows', async () => {
  const { enrichRolesFromExecutorMetadata, buildModelContexts } = await import('../core/daemon/sqlite-metrics.mjs');
  const row = (maxStepIdx, modelEnum, modelName, extra = {}) => Object.freeze({
    maxStepIdx, modelEnum, modelName, ctx: 100, role: '', ...extra
  });
  const rows = [row(0, 1, 'Solo'), row(1, 2, 'Worker'), row(2, 3, 'Plan'), row(4, 2, 'Worker'),
    row(5, 4, 'Next'), row(6, 3, 'Plan', { executionModelEnum: 4, role: 'planner' })];
  const ranges = Object.freeze([{ lastStepIdx: 4, executionModelEnum: 2 }, null, { lastStepIdx: 1, executionModelEnum: 0 }]);
  assert.deepEqual(enrichRolesFromExecutorMetadata(rows, ranges).map(g => g.role),
    ['', '', 'planner', 'execution', 'execution', 'planner']);
  const result = buildModelContexts(rows, 0, null, ranges);
  assert.deepEqual(result.models.map(m => m.role), ['', 'execution', 'planner', 'execution']);
  assert.equal(result.models.find(m => m.isCurrent).fullName, 'Plan');
  const dual = buildModelContexts([rows[2], row(3, 3, 'Plan', { role: 'execution' })], 0, null, ranges);
  assert.deepEqual(dual.models.map(m => m.role), ['planner', 'execution']);
  assert.equal(buildModelContexts([rows[0]], 0).hasOrchestrator, false);
});
