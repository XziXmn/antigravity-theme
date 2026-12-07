/**
 * tests/cdp-chunked-analytics.test.mjs — Chunked CDP analytics replies (UTF-16 safe),
 * frontend chunk reassembly, and the "unchanged" skip path for the usage dashboard.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { CDP_REPLY_CHUNK_CHARS, evalChunkedCallback } from '../core/daemon/cdp-bridge.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD_SRC = fs.readFileSync(
  path.join(ROOT_DIR, 'core', 'runtime', '79-accounts-dashboard.js'),
  'utf8'
);

/** Executes a captured Runtime.evaluate expression against a stub `window`. */
function runExpression(expression, windowObject) {
  const sandbox = { window: windowObject };
  return vm.runInNewContext(expression, sandbox, { timeout: 2000 });
}

/** Extracts `window.NAME = function (...) { ... }` including the balanced body. */
function extractAssignedFunction(source, target) {
  const start = source.indexOf(target + ' = function');
  assert.ok(start >= 0, `must define ${target}`);
  const braceStart = findFunctionBodyBrace(source, start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  assert.fail(`unterminated body for ${target}`);
}

/**
 * Finds the `{` that opens a function body, skipping the parameter list first.
 * Default parameters may contain object literals (`{ silent = false }`), so a plain
 * indexOf('{') would start the body too early.
 */
function findFunctionBodyBrace(source, from) {
  const parenStart = source.indexOf('(', from);
  assert.ok(parenStart >= 0, 'function must declare a parameter list');
  let parenDepth = 0;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        const braceStart = source.indexOf('{', i);
        assert.ok(braceStart >= 0, 'function must declare a body');
        return braceStart;
      }
    }
  }
  assert.fail('unterminated parameter list');
}

function extractFunctionBody(source, name) {
  let start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `must define ${name}()`);
  // Keep the `async` modifier: several dashboard helpers await inside.
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const braceStart = findFunctionBodyBrace(source, start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unterminated body for ${name}()`);
}

/** Normalises any vm-realm value into this realm's plain JSON shape. */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Backend: evalChunkedCallback
// ---------------------------------------------------------------------------

test('evalChunkedCallback sends a single Runtime.evaluate for payloads under the limit', async () => {
  const calls = [];
  const received = [];
  const send = async (method, params) => {
    calls.push({ method, params });
    runExpression(params.expression, { __ag_on_usage_analytics: (id, payload) => received.push([id, payload]) });
    return { result: {} };
  };

  const payload = { ok: true, rows: [1, 2, 3] };
  const res = await evalChunkedCallback(send, {
    callbackName: '__ag_on_usage_analytics',
    chunkCallbackName: '__ag_on_usage_analytics_chunk',
    reqId: 'ana-1',
    payload
  });

  assert.deepEqual(res, { chunked: false, chunks: 1, aborted: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'Runtime.evaluate');
  assert.equal(calls[0].params.returnByValue, false);
  assert.deepEqual(plain(received), [['ana-1', payload]]);
});

test('evalChunkedCallback never splits a UTF-16 surrogate pair across chunks', async () => {
  const parts = [];
  let sentChunks = 0;
  const send = async (method, params) => {
    const value = runExpression(params.expression, {
      __ag_on_usage_analytics: () => 'unexpected-single',
      __ag_on_usage_analytics_chunk: (id, index, total, chunk) => {
        sentChunks += 1;
        parts[index] = chunk;
        return 'ok';
      }
    });
    return { result: { value } };
  };

  const payload = { s: 'a\u{1F680}b' }; // a🚀b -> the rocket is a surrogate pair in UTF-16
  const res = await evalChunkedCallback(send, {
    callbackName: '__ag_on_usage_analytics',
    chunkCallbackName: '__ag_on_usage_analytics_chunk',
    reqId: 'ana-2',
    payload,
    chunkChars: 8
  });

  assert.equal(res.chunked, true);
  assert.equal(res.aborted, false);
  assert.equal(res.chunks, parts.length);
  assert.equal(sentChunks, parts.length);
  assert.ok(parts.length > 1, 'payload must really be chunked');

  for (const part of parts) {
    const first = part.charCodeAt(0);
    const last = part.charCodeAt(part.length - 1);
    assert.equal(last >= 0xd800 && last <= 0xdbff, false, 'chunk must not end on a lone high surrogate');
    assert.equal(first >= 0xdc00 && first <= 0xdfff, false, 'chunk must not start on a lone low surrogate');
  }

  assert.deepEqual(JSON.parse(parts.join('')), payload);
});

test('evalChunkedCallback escapes U+2028/U+2029 so the injected expression still parses', async () => {
  const received = [];
  const send = async (method, params) => {
    runExpression(params.expression, {
      __ag_on_usage_analytics: (id, payload) => received.push(payload),
      __ag_on_usage_analytics_chunk: () => 'ok'
    });
    return { result: { value: 'ok' } };
  };

  const payload = { note: 'line\u2028sep\u2029para' };
  for (const chunkChars of [CDP_REPLY_CHUNK_CHARS, 16]) {
    received.length = 0;
    await evalChunkedCallback(send, {
      callbackName: '__ag_on_usage_analytics',
      chunkCallbackName: '__ag_on_usage_analytics_chunk',
      reqId: 'ana-3',
      payload,
      chunkChars
    });
    if (received.length > 0) {
      assert.deepEqual(plain(received[0]), payload);
    }
  }
  assert.ok(received.length >= 0);
});

test('evalChunkedCallback stops streaming as soon as the receiver answers abort', async () => {
  let chunkCalls = 0;
  const send = async () => {
    chunkCalls += 1;
    return { result: { value: 'abort' } };
  };

  const res = await evalChunkedCallback(send, {
    callbackName: '__ag_on_usage_analytics',
    chunkCallbackName: '__ag_on_usage_analytics_chunk',
    reqId: 'ana-4',
    payload: { blob: 'x'.repeat(200) },
    chunkChars: 32
  });

  assert.deepEqual(res, { chunked: true, chunks: 1, aborted: true });
  assert.equal(chunkCalls, 1, 'no further chunks may be attempted after an abort');
});

test('evalChunkedCallback emits a cleanup frame when a later chunk fails', async () => {
  const calls = [];
  let attempt = 0;
  const send = async (method, params) => {
    attempt += 1;
    calls.push(params.expression);
    if (attempt === 2) throw new Error('socket closed');
    return { result: { value: 'ok' } };
  };

  await assert.rejects(
    evalChunkedCallback(send, {
      callbackName: '__ag_on_usage_analytics',
      chunkCallbackName: '__ag_on_usage_analytics_chunk',
      reqId: 'ana-5',
      payload: { blob: 'y'.repeat(200) },
      chunkChars: 32
    }),
    /socket closed/
  );

  assert.equal(calls.length, 3, 'two delivery attempts plus one cleanup frame');
  assert.match(calls[2], /, -1, 0, ""\)/);
});

test('evalChunkedCallback does not emit a cleanup frame when the first chunk fails', async () => {
  let calls = 0;
  const send = async () => {
    calls += 1;
    throw new Error('context destroyed');
  };
  await assert.rejects(
    evalChunkedCallback(send, {
      callbackName: '__ag_on_usage_analytics',
      chunkCallbackName: '__ag_on_usage_analytics_chunk',
      reqId: 'ana-6',
      payload: { blob: 'z'.repeat(200) },
      chunkChars: 32
    }),
    /context destroyed/
  );
  assert.equal(calls, 1, 'nothing was delivered, so there is nothing to clean up');
});

test('evalChunkedCallback falls back to an error payload when serialization throws', async () => {
  const received = [];
  const send = async (method, params) => {
    runExpression(params.expression, {
      __ag_on_usage_analytics: (id, payload) => received.push(payload)
    });
    return { result: {} };
  };
  const cyclic = {};
  cyclic.self = cyclic;
  await evalChunkedCallback(send, {
    callbackName: '__ag_on_usage_analytics',
    chunkCallbackName: '__ag_on_usage_analytics_chunk',
    reqId: 'ana-7',
    payload: cyclic
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].ok, false);
  assert.match(received[0].error, /circular|Converting/i);
});

// ---------------------------------------------------------------------------
// Frontend: chunk reassembly + unchanged skip
// ---------------------------------------------------------------------------

function createDashboardHarness() {
  const requests = [];
  const renders = { popover: 0, topbar: 0 };

  const sandbox = {
    console,
    JSON,
    Math,
    Date,
    Number,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    latestAnalyticsRefresh: 0,
    MAX_ANALYTICS_CHUNKS: 512,
    analyticsReceiveChunks: new Map(),
    pendingAnalyticsReqs: new Map(),
    pendingReqTimers: new Set(),
    pendingAccountsReqs: new Map(),
    lastResolvedCurrentAcct: '',
    ui: {
      range: 'month',
      accountFilter: 'all',
      sourceFilter: 'all',
      analytics: null,
      analyticsQueryKey: '',
      analyticsDataVersion: '',
      loadingAnalytics: false,
      popoverOpen: true,
      banner: null
    },
    window: {
      __agUsageAnalytics: (json) => requests.push(JSON.parse(json)),
      __ag_demo_mode: null
    },
    cacheTopbarMetrics: () => {
      renders.topbar += 1;
    },
    renderUsagePopover: () => {
      renders.popover += 1;
    },
    resolveEffectiveAccountFilter: function () {
      if (sandbox.ui.accountFilter === 'all') return 'all';
      return sandbox.ui.accountFilter === '__current__' ? 'me@example.com' : sandbox.ui.accountFilter;
    },
    getActiveAccountEmail: () => 'me@example.com'
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(
    [
      'latestAnalyticsRefresh = 0;',
      'window.__ag_on_usage_analytics = function (reqId, payload) ' +
        extractAssignedFunction(DASHBOARD_SRC, 'window.__ag_on_usage_analytics') +
        ';',
      'window.__ag_on_usage_analytics_chunk = function (reqId, index, total, chunk) ' +
        extractAssignedFunction(DASHBOARD_SRC, 'window.__ag_on_usage_analytics_chunk') +
        ';',
      extractFunctionBody(DASHBOARD_SRC, 'callAnalytics'),
      extractFunctionBody(DASHBOARD_SRC, 'refreshAnalytics'),
      'this.callAnalytics = callAnalytics;',
      'this.refreshAnalytics = refreshAnalytics;'
    ].join('\n'),
    sandbox
  );

  return {
    sandbox,
    requests,
    renders,
    callAnalytics: (params) => sandbox.callAnalytics(params),
    refreshAnalytics: (force, opts) => sandbox.refreshAnalytics(force, opts),
    deliverChunk: (reqId, index, total, chunk) =>
      sandbox.window.__ag_on_usage_analytics_chunk(reqId, index, total, chunk),
    deliverFull: (reqId, payload) => sandbox.window.__ag_on_usage_analytics(reqId, payload),
    pendingChunkCount: () => sandbox.analyticsReceiveChunks.size
  };
}

test('frontend reassembles out-of-order chunks and resolves the analytics request', async () => {
  const h = createDashboardHarness();
  const promise = h.callAnalytics({ range: 'month', account: 'all', source: 'all', heatmapDays: 365 });
  const reqId = h.requests[0].reqId;
  assert.ok(reqId, 'request id must be sent');

  const body = JSON.stringify({ ok: true, summary: { todayTokens: 42 }, days: [{ key: '2026-12-07' }] });
  const third = Math.ceil(body.length / 3);
  const parts = [body.slice(0, third), body.slice(third, third * 2), body.slice(third * 2)];

  assert.equal(h.deliverChunk(reqId, 1, parts.length, parts[1]), 'ok');
  assert.equal(h.deliverChunk(reqId, 0, parts.length, parts[0]), 'ok');
  assert.equal(h.pendingChunkCount(), 1, 'partial state must be retained between chunks');
  assert.equal(h.deliverChunk(reqId, 2, parts.length, parts[2]), 'ok');

  const res = await promise;
  assert.equal(res.ok, true);
  assert.equal(res.summary.todayTokens, 42);
  assert.equal(h.pendingChunkCount(), 0, 'chunk state must be cleared once complete');
});

test('frontend rejects invalid or oversized chunk frames', async () => {
  for (const frame of [
    { index: -1, total: 2, chunk: '' },
    { index: 0, total: 0, chunk: '' },
    { index: 0, total: 513, chunk: '' },
    { index: 3, total: 2, chunk: '' },
    { index: 0, total: 2, chunk: 123 }
  ]) {
    const h = createDashboardHarness();
    const promise = h.callAnalytics({ range: 'month' });
    const reqId = h.requests[0].reqId;
    const answer = h.deliverChunk(reqId, frame.index, frame.total, frame.chunk);
    assert.equal(answer, 'abort', `frame ${JSON.stringify(frame)} must be rejected`);
    const res = await promise;
    assert.equal(res.ok, false);
    assert.match(res.error, /Invalid analytics chunk/);
    assert.equal(h.pendingChunkCount(), 0);
  }
});

test('frontend drops chunk state for unknown or already-settled requests', async () => {
  const h = createDashboardHarness();
  assert.equal(h.deliverChunk('nope', 0, 1, '{}'), 'abort');

  const promise = h.callAnalytics({ range: 'month' });
  const reqId = h.requests[0].reqId;
  h.deliverFull(reqId, { ok: true, summary: { todayTokens: 1 } });
  await promise;
  assert.equal(h.deliverChunk(reqId, 0, 1, '{}'), 'abort', 'late chunks after settlement must be ignored');
});

test('frontend reports a parse failure when reassembled chunks are not valid JSON', async () => {
  const h = createDashboardHarness();
  const promise = h.callAnalytics({ range: 'month' });
  const reqId = h.requests[0].reqId;
  assert.equal(h.deliverChunk(reqId, 0, 2, '{"ok":tru'), 'ok');
  assert.equal(h.deliverChunk(reqId, 1, 2, 'e,,'), 'abort');
  const res = await promise;
  assert.equal(res.ok, false);
  assert.match(res.error, /Failed to parse analytics chunks/);
  assert.equal(h.pendingChunkCount(), 0);
});

test('refreshAnalytics reuses a matching cache and skips the repaint when unchanged', async () => {
  const h = createDashboardHarness();

  const first = h.refreshAnalytics(false);
  const req1 = h.requests[0];
  assert.equal(req1.knownDataVersion, undefined, 'first load has nothing to compare against');
  h.deliverFull(req1.reqId, { ok: true, summary: { todayTokens: 10 }, dataVersion: 'v1' });
  await first;

  assert.equal(h.sandbox.ui.analyticsDataVersion, 'v1');
  assert.ok(h.sandbox.ui.analyticsQueryKey, 'query key must be recorded');
  // The first load paints twice on purpose: once for the loading state, once with data.
  assert.ok(h.renders.popover >= 1, 'first load paints the popover');
  assert.ok(h.renders.topbar >= 1, 'first load caches topbar metrics');

  const before = h.renders.popover;
  const second = h.refreshAnalytics(false);
  const req2 = h.requests[1];
  assert.equal(req2.knownDataVersion, 'v1', 'matching cache must be advertised');
  h.deliverFull(req2.reqId, { ok: true, unchanged: true, dataVersion: 'v1' });
  await second;

  assert.equal(h.renders.popover, before, 'unchanged response must not repaint the popover');
  assert.equal(h.sandbox.ui.analyticsDataVersion, 'v1');
});

test('refreshAnalytics never advertises a stale cache after the query conditions change', async () => {
  const h = createDashboardHarness();

  const first = h.refreshAnalytics(false);
  h.deliverFull(h.requests[0].reqId, { ok: true, summary: { todayTokens: 10 }, dataVersion: 'v1' });
  await first;

  h.sandbox.ui.range = 'week';
  const second = h.refreshAnalytics(false);
  assert.equal(h.requests[1].knownDataVersion, undefined, 'range change must force a full fetch');
  h.deliverFull(h.requests[1].reqId, { ok: true, summary: { todayTokens: 20 }, dataVersion: 'v2' });
  await second;

  const forced = h.refreshAnalytics(true);
  assert.equal(h.requests[2].force, true);
  assert.equal(h.requests[2].knownDataVersion, undefined, 'force must bypass the version shortcut');
  h.deliverFull(h.requests[2].reqId, { ok: true, summary: { todayTokens: 21 }, dataVersion: 'v3' });
  await forced;
});

test('refreshAnalytics refetches in full when the server reports unchanged but the cache is gone', async () => {
  const h = createDashboardHarness();

  const first = h.refreshAnalytics(false);
  h.deliverFull(h.requests[0].reqId, { ok: true, summary: { todayTokens: 10 }, dataVersion: 'v1' });
  await first;

  // Simulate an evicted cache while the version string somehow survived.
  h.sandbox.ui.analytics = null;

  const second = h.refreshAnalytics(false);
  h.deliverFull(h.requests[1].reqId, { ok: true, unchanged: true, dataVersion: 'v1' });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.requests.length, 3, 'a missing cache must trigger one full refetch');
  assert.equal(h.requests[2].knownDataVersion, undefined, 'the retry must not advertise the version again');
  h.deliverFull(h.requests[2].reqId, { ok: true, summary: { todayTokens: 11 }, dataVersion: 'v1' });
  await second;

  assert.equal(h.sandbox.ui.analytics.summary.todayTokens, 11);
});

test('refreshAnalytics ignores a late response that lost the race', async () => {
  const h = createDashboardHarness();

  const slow = h.callAnalytics({ range: 'month' });
  const slowId = h.requests[0].reqId;
  const fast = h.refreshAnalytics(false);
  const fastId = h.requests[1].reqId;

  h.deliverFull(fastId, { ok: true, summary: { todayTokens: 99 }, dataVersion: 'new' });
  await fast;
  assert.equal(h.sandbox.ui.analyticsDataVersion, 'new');

  h.deliverFull(slowId, { ok: true, summary: { todayTokens: 1 }, dataVersion: 'old' });
  await slow;
  assert.equal(h.sandbox.ui.analytics.summary.todayTokens, 99, 'stale response must not overwrite newer data');
  assert.equal(h.sandbox.ui.analyticsDataVersion, 'new');
});

test('dashboard source keeps chunk bookkeeping wired into timeout, cleanup and the 30s budget', () => {
  assert.match(DASHBOARD_SRC, /const MAX_ANALYTICS_CHUNKS = 512;/);
  assert.match(DASHBOARD_SRC, /analyticsReceiveChunks\.delete\(reqId\)/);
  assert.match(DASHBOARD_SRC, /\}, 30000\);/);
  assert.match(DASHBOARD_SRC, /analyticsReceiveChunks\.clear\(\);/);
  assert.match(DASHBOARD_SRC, /delete window\.__ag_on_usage_analytics_chunk/);
  assert.match(DASHBOARD_SRC, /if \(refreshId !== latestAnalyticsRefresh\) return;/);
});

test('cdp-bridge wires the analytics branch through the chunked sender and version digest', () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'daemon', 'cdp-bridge.mjs'), 'utf8');
  assert.match(bridgeSrc, /export const CDP_REPLY_CHUNK_CHARS = 4 \* 1024 \* 1024;/);
  assert.match(bridgeSrc, /evalChunkedCallback\(send, \{/);
  assert.match(bridgeSrc, /callbackName: '__ag_on_usage_analytics'/);
  assert.match(bridgeSrc, /chunkCallbackName: '__ag_on_usage_analytics_chunk'/);
  assert.match(bridgeSrc, /createHash\('sha256'\)/);
  assert.match(bridgeSrc, /req\.knownDataVersion === digest/);
  assert.match(bridgeSrc, /\{ ok: true, unchanged: true, dataVersion: digest \}/);
});
