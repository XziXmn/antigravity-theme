/**
 * tests/cache-drop-attribution.test.mjs — Cache Drop Root-Cause Attribution Tests
 *
 * `classifyCacheDrop` turns a cold cache into one label the user can act on.
 * Every branch is a mutually exclusive guess, so each case below pins exactly
 * one signal and asserts nothing else can win.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { classifyCacheDrop } = await import('../core/daemon/sqlite-metrics.mjs');

/** A warm step pair: high hit rate before, near-zero after. */
function pair(prevOverrides = {}, lastOverrides = {}) {
  return [
    {
      maxStepIdx: 10,
      ctx: 100000,
      cacheRead: 90000,
      inTok: 5000,
      modelName: 'gemini-4-neon-high',
      modelEnum: 3,
      ...prevOverrides
    },
    {
      maxStepIdx: 20,
      ctx: 100000,
      cacheRead: 0,
      inTok: 9000,
      modelName: 'gemini-4-neon-high',
      modelEnum: 3,
      ...lastOverrides
    }
  ];
}

function classify({ valid, checkpointRows = [], prevStepTsMs = 0, lastStepTsMs = 0, errorStepsBetween = 0, items = [] }) {
  const rows = valid || pair();
  return classifyCacheDrop({
    items,
    valid: rows,
    checkpointRows,
    prevStepTsMs,
    lastStepTsMs,
    errorStepsBetween
  });
}

test('a warm cache that stays warm never reports a drop', () => {
  const warm = pair({}, { cacheRead: 88000 });
  assert.equal(classify({ valid: warm }), null);

  // A single sample has nothing to compare against.
  assert.equal(classify({ valid: [warm[0]] }), null);
});

test('compaction wins whenever a finished checkpoint sits between the two steps', () => {
  // Context barely shrinks here, which is exactly the case the old 20% shrink rule missed.
  const result = classify({
    valid: pair({ ctx: 100000 }, { ctx: 98000 }),
    checkpointRows: [{ idx: 15, status: 3 }]
  });
  assert.equal(result.code, 'compaction');
  assert.equal(result.severity, 'info');
  assert.equal(result.label, '对话压缩');

  // An unfinished checkpoint is not evidence of anything.
  const running = classify({ checkpointRows: [{ idx: 15, status: 2 }] });
  assert.notEqual(running.code, 'compaction');
});

test('a model family change attributes to model_switch', () => {
  const result = classify({
    valid: pair({ modelName: 'gemini-4-neon-high' }, { modelName: 'claude-sonnet-5-5-medium' })
  });
  assert.equal(result.code, 'model_switch');
  assert.equal(result.label, '切换模型');
});

test('the same family at a different effort attributes to effort_switch', () => {
  const result = classify({ valid: pair({ modelName: 'gemini-4-neon-high' }, { modelName: 'gemini-4-neon-low' }) });
  assert.equal(result.code, 'effort_switch');
  assert.equal(result.label, '切换思考档位');
  assert.equal(
    classify({ valid: pair({ modelName: 'gemini-4-neon-high' }, { modelName: 'gemini-4-neon-persistent' }) }).code,
    'effort_switch'
  );
  assert.equal(
    classify({ valid: pair({ modelName: 'gemini-4-neon-high' }, { modelName: 'gemini-4-neon-ultra' }) }).code,
    'effort_switch'
  );
  assert.equal(
    classify({ valid: pair({ modelName: 'Gemini 4 Neon (High)' }, { modelName: 'Gemini 4 Neon (Persistent)' }) }).code,
    'effort_switch'
  );
});

test('error rows between the two steps attribute to error_retry', () => {
  const byCount = classify({ errorStepsBetween: 2 });
  assert.equal(byCount.code, 'error_retry');
  assert.equal(byCount.severity, 'warn');

  // The same verdict is reachable from the step list alone.
  const byItem = classify({ items: [{ idx: 15, errCode: 1 }] });
  assert.equal(byItem.code, 'error_retry');
  assert.equal(byItem.label, '异常重试');
});

test('a long idle gap attributes to idle_timeout', () => {
  const result = classify({ prevStepTsMs: 1_000_000, lastStepTsMs: 1_000_000 + 400_000 });
  assert.equal(result.code, 'idle_timeout');
  assert.equal(result.label, '空闲超时');
  assert.ok(result.gapSec >= 400);
});

test('a system-prompt category change attributes to host_rebuild', () => {
  const result = classify({
    valid: pair(
      { ctxCategories: [{ label: 'Rules', tokens: 2000 }] },
      { ctxCategories: [{ label: 'Rules', tokens: 9000 }] }
    )
  });
  assert.equal(result.code, 'host_rebuild');
  assert.equal(result.label, '宿主重建');
});

test('a shrunken context without any checkpoint still means host_rebuild', () => {
  const result = classify({ valid: pair({ ctx: 100000 }, { ctx: 70000 }) });
  assert.equal(result.code, 'host_rebuild');
});

test('a partial prefix hit attributes to partial_invalidation', () => {
  const result = classify({ valid: pair({}, { cacheRead: 20000, inTok: 80000 }) });
  assert.equal(result.code, 'partial_invalidation');
  assert.equal(result.label, '部分失效');
});

test('a total miss with a stable prefix attributes to node_miss', () => {
  const result = classify({ valid: pair({ ctx: 100000 }, { ctx: 100000, cacheRead: 0, inTok: 50000 }) });
  assert.equal(result.code, 'node_miss');
  assert.equal(result.label, '节点穿透');
});

test('the classification always carries the rate pair and a readable detail line', () => {
  const result = classify({ checkpointRows: [{ idx: 15, status: 3 }] });
  assert.equal(result.prevRatePct, 90);
  assert.equal(result.curRatePct, 0);
  assert.equal(result.dropPct, 90);
  assert.match(result.detail, /命中率 90% → 0%/);
  assert.match(result.detail, /保留 0 \/ 新增 9\.0k/);
});

test('tiny-context steps are excluded from attribution entirely', () => {
  const tiny = pair({ ctx: 1200, cacheRead: 1100 }, { ctx: 1200, cacheRead: 0, inTok: 1000 });
  assert.equal(classify({ valid: tiny }), null);
});
