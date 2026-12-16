/**
 * tests/usage-analytics.test.mjs — Unit tests for Usage Analytics, Quota Reset Accounting & Monthly Projection
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  estimateRequestCostUsd,
  resolveAccountAtTimestamp,
  sanitizePoolSeries,
  detectWindowReset,
  inferPreSampleResets,
  computeQuotaStats,
  projectPoolMonthlyQuota,
  classifyModelQuotaPool,
  classifyModelSource,
  extractThirdPartyProvider,
  createUsageAnalytics
} from '../core/daemon/usage-analytics.mjs';

function encodeVarint(num) {
  const bytes = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function encodeDuration(ms) {
  return Buffer.concat([encodeVarintField(1, Math.floor(ms / 1000)), encodeVarintField(2, (ms % 1000) * 1e6)]);
}

function buildGenMetaBlob({
  inputTokens, cacheReadTokens, outputTokens, modelName, stepIdx = 0, errCode = 0,
  ttftMs = 1000, streamMs = 2000, attributes = [], errMsg = ''
}) {
  const usage = Buffer.concat([
    encodeVarintField(2, inputTokens),
    encodeVarintField(3, outputTokens),
    encodeVarintField(5, cacheReadTokens)
  ]);
  const parts = [
    encodeBytes(4, usage),
    encodeBytes(11, encodeDuration(ttftMs)),
    encodeBytes(12, encodeDuration(streamMs)),
    encodeBytes(21, Buffer.from(modelName, 'utf8'))
  ];
  for (const [key, value] of attributes) {
    parts.push(encodeBytes(20, Buffer.concat([
      encodeBytes(1, Buffer.from(key)), encodeBytes(2, Buffer.from(value))
    ])));
  }
  if (errCode) parts.push(encodeBytes(17, Buffer.concat([
    encodeVarintField(5, errCode), encodeBytes(3, Buffer.from(errMsg))
  ])));
  const chat = Buffer.concat(parts);
  const step = stepIdx >= 0 ? encodeVarintField(2, stepIdx) : Buffer.alloc(0);
  return Buffer.concat([encodeBytes(1, chat), step]);
}

function buildStepMetaBlob(ms) {
  const sec = Math.floor(ms / 1000);
  const tsMsg = encodeVarintField(1, sec);
  return encodeBytes(1, tsMsg);
}

function createUsageFixture(t, DatabaseSync, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-usage-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir);
  const nowMs = new Date(2026, 10, 26, 12).getTime();
  const analytics = createUsageAnalytics({
    getDatabaseSync: () => DatabaseSync, conversationsDir, userDir: root, nowFn: () => nowMs, ...options
  });
  return { root, conversationsDir, analytics, nowMs };
}

function usageCid(number) {
  return `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
}

function writeUsageConversation(DatabaseSync, conversationsDir, cid, {
  when, events, trajectoryType = 4, refs = [], parentCid = '', rootCid = ''
}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE trajectory_meta (trajectory_type INTEGER);
      CREATE TABLE trajectory_metadata_blob (data BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);`);
    db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(trajectoryType);
    if (parentCid || rootCid) {
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(Buffer.concat([
        encodeBytes(5, Buffer.from(parentCid)), encodeBytes(6, Buffer.from(rootCid))
      ]));
    }
    const addRef = db.prepare('INSERT INTO parent_references VALUES (?, ?)');
    for (const [index, [refCid, cutoff]] of refs.entries()) {
      const step = cutoff === undefined ? Buffer.alloc(0) : encodeVarintField(2, cutoff);
      addRef.run(index, Buffer.concat([encodeBytes(6, Buffer.from(refCid)), step]));
    }
    const addStep = db.prepare('INSERT OR IGNORE INTO steps VALUES (?, ?)');
    const addGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    for (const [index, event] of events.entries()) {
      const { ts = when, stepIdx = index, genIdx = index, ...metadata } = event;
      if (stepIdx >= 0) addStep.run(stepIdx, buildStepMetaBlob(ts));
      addGen.run(genIdx, buildGenMetaBlob({
        modelName: 'Gemini 4 Neon', inputTokens: 10, cacheReadTokens: 0, outputTokens: 0, stepIdx, ...metadata
      }));
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('fork cutoffs include zero and reconcile cached copies as parents appear and disappear', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbOpens = [];
  class CountedDb extends DatabaseSync {
    constructor(filename, options) {
      super(filename, options);
      dbOpens.push(path.basename(filename));
    }
  }
  const { conversationsDir, analytics, nowMs } = createUsageFixture(t, DatabaseSync, { getDatabaseSync: () => CountedDb });
  const parent = usageCid(9);
  const forks = [usageCid(1), usageCid(2)];
  const when = nowMs - 60_000;
  for (const [index, fork] of forks.entries()) {
    writeUsageConversation(DatabaseSync, conversationsDir, fork, {
      when, refs: [[parent, index === 0 ? 0 : undefined]], events: [{}, { inputTokens: 20 }]
    });
  }
  const dashboard = () => analytics.getDashboardData({ range: 'today', heatmapDays: 30 });
  assert.equal(dashboard().summary.totalTokens, 60);
  const parentFile = writeUsageConversation(DatabaseSync, conversationsDir, parent, { when, events: [{}] });
  assert.deepEqual(dashboard().recentRequests.map(({ cid, genIdx, totalTokens }) => [cid, genIdx, totalTokens]).sort(), [
    [forks[0], 1, 20], [forks[1], 1, 20], [parent, 0, 10]
  ]);
  fs.unlinkSync(parentFile);
  assert.equal(dashboard().summary.totalTokens, 60);
  assert.deepEqual(dbOpens, [...forks, parent].map((cid) => `${cid}.db`));
});

test('keeps a distinct request in a fork prefix when the parent has another request at that step', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { conversationsDir, analytics, nowMs } = createUsageFixture(t, DatabaseSync);
  const parent = usageCid(1);
  const fork = usageCid(2);
  const when = nowMs - 60_000;
  writeUsageConversation(DatabaseSync, conversationsDir, parent, {
    when, events: [{ attributes: [['request_id', 'parent-request']] }]
  });
  writeUsageConversation(DatabaseSync, conversationsDir, fork, {
    when, refs: [[parent, 0]], events: [
      { inputTokens: 30, attributes: [['request_id', 'distinct-request']] },
      { stepIdx: 0, inputTokens: 50, errCode: 503 },
      { stepIdx: 0, attributes: [['cascade_id', fork]] }
    ]
  });
  const { summary } = analytics.getDashboardData({ range: 'today', heatmapDays: 30 });
  assert.equal(summary.requests, 4);
  assert.equal(summary.totalTokens, 100);
  assert.equal(summary.errorCount, 1);
});

test('uses authoritative request IDs and preserves unique /btw and child request attribution', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { root, conversationsDir, analytics, nowMs } = createUsageFixture(t, DatabaseSync);
  const parent = usageCid(9);
  const sideQuestion = usageCid(1);
  const worker = usageCid(2);
  const unrelated = usageCid(3);
  const missing = usageCid(4);
  const when = nowMs - 60_000;
  const request = (cid, id) => [['cascade_id', cid], ['request_id', id]];
  fs.writeFileSync(path.join(root, 'account-timeline.json'), JSON.stringify([
    { email: 'first@test.com', sinceMs: when - 1000 }, { email: 'second@test.com', sinceMs: when + 1000 }
  ]));
  writeUsageConversation(DatabaseSync, conversationsDir, sideQuestion, {
    when: when + 2000, trajectoryType: 22, refs: [[parent, 0]], events: [
      { stepIdx: 5, attributes: request(parent, 'main'), errCode: 503, modelName: 'openrouter/side-copy' },
      { stepIdx: 7, genIdx: 1, attributes: request(sideQuestion, 'side'), inputTokens: 20 }
    ]
  });
  writeUsageConversation(DatabaseSync, conversationsDir, worker, {
    when: when + 3000, events: [{
      attributes: [...request(worker, 'worker'), ['parent_cascade_id', sideQuestion]],
      inputTokens: 0, errCode: 429, errMsg: 'Rate limited', modelName: 'openrouter/worker'
    }]
  });
  writeUsageConversation(DatabaseSync, conversationsDir, unrelated, {
    when, events: [{}, { genIdx: 2, attributes: request(missing, 'orphan') }]
  });
  writeUsageConversation(DatabaseSync, conversationsDir, parent, {
    when, events: [{ attributes: request(parent, 'main') }, { genIdx: 7, attributes: request(parent, 'main') }]
  });
  const { summary, recentRequests } = analytics.getDashboardData({ range: 'today', heatmapDays: 30 });
  assert.equal(summary.requests, 5);
  assert.equal(summary.totalTokens, 50);
  assert.equal(summary.errorCount, 1);
  const main = recentRequests.find((r) => r.cid === parent);
  assert.equal(main.accountEmail, 'first@test.com');
  assert.equal(main.source, 'official');
  assert.equal(main.status, 'success');
  const side = recentRequests.find((r) => r.cid === sideQuestion);
  assert.equal(side.ownerCid, parent);
  assert.equal(side.accountEmail, 'second@test.com');
  assert.equal(side.totalTokens, 20);
  const error = recentRequests.find((r) => r.cid === worker);
  assert.equal(error.ownerCid, parent);
  assert.equal(error.accountEmail, 'second@test.com');
  assert.equal(error.source, 'third-party');
  assert.equal(error.errCode, 429);
  assert.equal(error.errMsg, 'Rate limited');
  assert.equal(recentRequests.filter((r) => r.cid === unrelated).length, 2);
});

test('manual refresh rereads active WAL with a pinned signature and reuses cold DBs', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbOpens = [];
  class CountedDb extends DatabaseSync {
    constructor(filename, options) {
      super(filename, options);
      dbOpens.push(path.basename(filename));
      assert.equal(options.readOnly, true);
    }
  }
  const { conversationsDir, analytics, nowMs } = createUsageFixture(t, DatabaseSync, { getDatabaseSync: () => CountedDb });
  const active = usageCid(1);
  const cold = usageCid(2);
  const when = nowMs - 60_000;
  const activePath = writeUsageConversation(DatabaseSync, conversationsDir, active, { when, events: [{}] });
  const coldPath = writeUsageConversation(DatabaseSync, conversationsDir, cold, { when, events: [{}] });
  const old = new Date(nowMs - 48 * 60 * 60 * 1000);
  const writer = new DatabaseSync(activePath);
  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    const update = writer.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0');
    const setTokens = (inputTokens) => update.run(buildGenMetaBlob({
      modelName: 'Gemini 4 Neon', inputTokens, cacheReadTokens: 0, outputTokens: 0
    }));
    setTokens(11);
    writer.exec('PRAGMA wal_checkpoint(RESTART)');
    const walPath = `${activePath}-wal`;
    for (const file of [activePath, walPath, coldPath]) fs.utimesSync(file, old, old);
    const walSize = fs.statSync(walPath).size;
    const dashboard = (force = false) => analytics.getDashboardData({ range: 'today', force, heatmapDays: 30 });
    assert.equal(dashboard().summary.totalTokens, 21);
    setTokens(12);
    fs.utimesSync(walPath, old, old);
    assert.equal(fs.statSync(walPath).size, walSize);
    assert.equal(dashboard().summary.totalTokens, 21);
    assert.equal(dashboard(true).summary.totalTokens, 22);
    assert.deepEqual(dbOpens, [active, cold, active].map((cid) => `${cid}.db`));
  } finally {
    writer.close();
  }
});

test('request TPS uses valid streaming duration and bounded end-to-end fallback', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { conversationsDir, analytics, nowMs } = createUsageFixture(t, DatabaseSync);
  writeUsageConversation(DatabaseSync, conversationsDir, usageCid(1), {
    when: nowMs - 60_000, events: [
      { outputTokens: 10, streamMs: 500, ttftMs: 500 },
      { outputTokens: 100, streamMs: 499, ttftMs: 501, modelName: 'openrouter/fallback' },
      { outputTokens: 500, streamMs: 500, ttftMs: 500 },
      { outputTokens: 600, streamMs: 500, ttftMs: 500, modelName: 'openrouter/fallback' },
      { outputTokens: 1500, streamMs: 500, ttftMs: 500, modelName: 'openrouter/fallback' },
      { outputTokens: 10, streamMs: 0, ttftMs: 0 },
      { outputTokens: 45, streamMs: 1500, ttftMs: 500 }
    ]
  });
  const dashboard = (source) => analytics.getDashboardData({ range: 'today', heatmapDays: 30, source });
  const all = dashboard('all');
  assert.deepEqual(all.recentRequests.toSorted((a, b) => a.genIdx - b.genIdx).map((r) => r.tps), [20, 100, 1000, 600, 0, 0, 30]);
  assert.equal(all.summary.avgTps, 222);
  assert.equal(dashboard('third-party').summary.avgTps, 350);
});

test('model source classification gives gateway identifiers precedence over official model names', () => {
  for (const model of ['Gemini 4 Neon', 'Claude Opus 5.5', 'GPT-OSS 120B']) {
    assert.equal(classifyModelSource(model), 'official');
  }
  const gatewayModels = [
    ['Gemini 4 Neon', 'wb2api/deepseek-v4.1-flash:max', 'wb2api'],
    ['openrouter/gpt-oss-120b', '', 'openrouter'],
    ['DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)', '', 'Command Code Plan'],
    ['Claude Opus 5.5', 'ag-mp-xxx', 'Third-Party']
  ];
  for (const [name, id, provider] of gatewayModels) {
    assert.equal(classifyModelSource(name, id), 'third-party');
    assert.equal(extractThirdPartyProvider(name, id), provider);
  }
});

test('source filters separate gateway usage from Google account quota and filter request details', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ana-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const convDir = path.join(root, 'conversations');
  const userDir = path.join(root, 'user');
  fs.mkdirSync(convDir);
  fs.mkdirSync(userDir);

  const nowMs = new Date(2026, 10, 26, 12).getTime();
  const firstTs = nowMs - 3_600_000;
  const email = 'alice@test.com';
  const db = new DatabaseSync(path.join(convDir, '11111111-1111-1111-1111-111111111111.db'));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    const addStep = db.prepare('INSERT INTO steps VALUES (?, 14, 3, ?)');
    const addGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const entries = [
      ['Gemini 4 Neon', 1_000_000, 0],
      ['wb2api/deepseek-v4.1-flash:max', 200_000, 0],
      ['wb2api/claude-opus-5-5', 300_000, 429],
      ['openrouter/gpt-oss-120b', 100_000, 0]
    ];
    for (const [index, [modelName, inputTokens, errCode]] of entries.entries()) {
      const stepIdx = index + 1;
      addStep.run(stepIdx, buildStepMetaBlob(firstTs + index * 60_000));
      addGen.run(index, buildGenMetaBlob({ modelName, inputTokens, cacheReadTokens: 0, outputTokens: 0, stepIdx, errCode }));
    }
  } finally {
    db.close();
  }
  fs.writeFileSync(path.join(userDir, 'account-timeline.json'), JSON.stringify([{ email, sinceMs: firstTs - 1000 }]));
  fs.writeFileSync(path.join(userDir, 'quota-samples.json'), JSON.stringify([
    { ts: firstTs, email, key: 'gemini', fiveHourPct: 100, weeklyPct: 100 },
    { ts: nowMs - 60_000, email, key: 'gemini', fiveHourPct: 75, weeklyPct: 90 }
  ]));
  const analytics = createUsageAnalytics({ getDatabaseSync: () => DatabaseSync, conversationsDir: convDir, userDir, nowFn: () => nowMs });
  const getDashboard = (source) => analytics.getDashboardData({ source, account: email, heatmapDays: 31 });
  const all = getDashboard('all');
  const official = getDashboard('official');
  const thirdParty = getDashboard('third-party');

  assert.equal(all.hasThirdPartyUsage, true);
  assert.equal(all.summary.requests, 4);
  assert.equal(all.summary.totalTokens, 1_600_000);
  assert.equal(all.summary.bySource.official.totalTokens, 1_000_000);
  assert.equal(all.summary.bySource.thirdParty.totalTokens, 600_000);
  assert.equal(all.summary.bySource.thirdParty.requests, 3);
  assert.deepEqual(official.summary.bySource, all.summary.bySource);
  assert.deepEqual(thirdParty.summary.bySource, all.summary.bySource);
  assert.equal(all.summary.estCostUsd, Number((all.summary.bySource.official.estCostUsd + all.summary.bySource.thirdParty.estCostUsd).toFixed(4)));
  const google = all.accountComparison.find((row) => row.email === email);
  assert.equal(google.requests, 4);
  assert.equal(google.totalTokens, 1_600_000);
  assert.equal(google.estCostUsd, all.summary.estCostUsd);
  assert.equal(google.officialTokens, 1_000_000);
  assert.equal(google.thirdPartyTokens, 600_000);
  assert.equal(google.mixedTokens, 1_600_000);
  const officialGoogle = official.accountComparison.find((row) => row.email === email);
  assert.equal(officialGoogle.requests, 1);
  assert.equal(officialGoogle.totalTokens, 1_000_000);
  assert.equal(officialGoogle.estCostUsd, official.summary.bySource.official.estCostUsd);
  const thirdPartyGoogle = thirdParty.accountComparison.find((row) => row.email === email);
  assert.equal(thirdPartyGoogle.requests, 3);
  assert.equal(thirdPartyGoogle.totalTokens, 600_000);
  assert.equal(thirdPartyGoogle.estCostUsd, thirdParty.summary.bySource.thirdParty.estCostUsd);
  assert.equal(google.fiveHourRemainingPct, 75);
  assert.equal(google.weeklyRemainingPct, 90);
  assert.deepEqual(all.thirdPartyComparison.map(({ provider, totalTokens, requests }) => [provider, totalTokens, requests]), [
    ['wb2api', 500_000, 2], ['openrouter', 100_000, 1]
  ]);

  const allDay = all.heatmap.at(-1);
  assert.equal(allDay.officialTokens, 1_000_000);
  assert.equal(allDay.thirdPartyTokens, 600_000);
  assert.equal(official.summary.totalTokens, 1_000_000);
  assert.equal(official.summary.errorCount, 0);
  assert.equal(official.heatmap.at(-1).tokens, 1_000_000);
  assert.equal(official.heatmap.at(-1).quotaDropPct, 25);
  assert.equal(thirdParty.summary.totalTokens, 600_000);
  assert.equal(thirdParty.summary.errorCount, 1);
  assert.equal(thirdParty.summary.quota5hConsumedPct, 0);
  assert.equal(thirdParty.summary.quotaWeeklyConsumedPct, 0);
  assert.equal(thirdParty.heatmap.at(-1).tokens, 600_000);
  assert.ok(thirdParty.heatmap.every((cell) => cell.quotaDropPct === 0));
  assert.deepEqual(thirdParty.quotaByPool, []);
  assert.equal(thirdParty.sparkline.reduce((requests, point) => requests + point.requests, 0), 3);
  assert.equal(all.recentRequests.length, 4);
  assert.equal(all.totalRequestsCount, 4);
  assert.equal(official.recentRequests.length, 1);
  assert.equal(official.totalRequestsCount, 1);
  assert.ok(official.recentRequests.every((r) => r.source === 'official'));
  assert.equal(thirdParty.recentRequests.length, 3);
  assert.equal(thirdParty.totalRequestsCount, 3);
  assert.ok(thirdParty.recentRequests.every((r) => r.source === 'third-party'));
  assert.deepEqual(official.modelHealth.map((row) => row.total), [1]);
  assert.equal(thirdParty.modelHealth.reduce((sum, row) => sum + row.total, 0), 3);
});

test('estimateRequestCostUsd and resolveAccountAtTimestamp compute accurate costs and attribution', () => {
  const { costUsd, savedUsd } = estimateRequestCostUsd('Gemini 4 Neon (High)', {
    inputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    outputTokens: 100_000
  });
  assert.ok(Math.abs(costUsd - (1.25 + 0.31 + 1.0)) < 0.001);
  assert.ok(Math.abs(savedUsd - (1.25 - 0.31)) < 0.001);

  const timeline = [
    { email: 'a@test.com', sinceMs: 1000 },
    { email: 'b@test.com', sinceMs: 5000 }
  ];
  assert.equal(resolveAccountAtTimestamp(500, timeline), 'a@test.com');
  assert.equal(resolveAccountAtTimestamp(3000, timeline), 'a@test.com');
  assert.equal(resolveAccountAtTimestamp(5000, timeline), 'b@test.com');
  assert.equal(resolveAccountAtTimestamp(9000, timeline), 'b@test.com');
});

test('computeQuotaStats counts consumption across 5h and weekly resets accurately', () => {
  const t0 = Date.parse('2026-11-10T01:00:00.000Z');
  const h = 3_600_000;
  const samples = [
    // Window 1: drops 100 -> 20 (consumes 80% 5h, 15% weekly)
    { ts: t0, email: 'u@test.com', key: 'gemini', fiveHourPct: 100, fiveHourReset: '2026-11-10T06:00:00Z', weeklyPct: 100, weeklyReset: '2026-11-17T01:00:00Z' },
    { ts: t0 + 3 * h, email: 'u@test.com', key: 'gemini', fiveHourPct: 20, fiveHourReset: '2026-11-10T06:00:00Z', weeklyPct: 85, weeklyReset: '2026-11-17T01:00:00Z' },
    // 5h Reset happens -> sampled at 88% (already consumed 12% after reset), weekly continues down to 81% (+4%)
    { ts: t0 + 7 * h, email: 'u@test.com', key: 'gemini', fiveHourPct: 88, fiveHourReset: '2026-11-10T11:00:00Z', weeklyPct: 81, weeklyReset: '2026-11-17T01:00:00Z' },
    // Drops 88 -> 58 (+30% 5h), then next week resets weekly -> sampled at 90% (+10% new week)
    { ts: t0 + 9 * h, email: 'u@test.com', key: 'gemini', fiveHourPct: 58, fiveHourReset: '2026-11-10T11:00:00Z', weeklyPct: 75, weeklyReset: '2026-11-17T01:00:00Z' },
    { ts: t0 + 180 * h, email: 'u@test.com', key: 'gemini', fiveHourPct: 95, fiveHourReset: '2026-11-17T16:00:00Z', weeklyPct: 90, weeklyReset: '2026-11-24T01:00:00Z' }
  ];

  const stats = computeQuotaStats(samples, { startMs: 0, accountFilter: 'u@test.com', nowMs: t0 + 180 * h });
  // 5h drops: 80 + 12 (post reset1) + 30 + 5 (post reset2) = 127
  assert.equal(Math.round(stats.quota5hConsumedPct), 127);
  // Weekly drops: 15 + 4 + 6 + 10 (post weekly reset) = 35
  assert.equal(Math.round(stats.quotaWeeklyConsumedPct), 35);
  const gem = stats.perPool.get('gemini');
  assert.equal(gem.fiveHourResets, 2);
  assert.equal(gem.weeklyResets, 1);
});

test('projectPoolMonthlyQuota adapts monthly projection for velocity changes and reset limits', () => {
  const nowMs = new Date(2026, 10, 16, 12, 0, 0).getTime(); // Nov 16 (mid-month of 30d month)
  const slow = projectPoolMonthlyQuota({
    monthPoolStat: {
      weeklyDrop: 40,
      fiveHourDrop: 120,
      fiveHourResets: 2,
      weeklyResets: 0,
      recent24h5hDrop: 5,
      recent24hSpanHours: 20,
      firstSampleTs: new Date(2026, 10, 2, 0, 0, 0).getTime()
    },
    fiveHourRemainingPct: 95,
    weeklyRemainingPct: 60,
    weeklyResetTime: new Date(2026, 10, 20, 0, 0, 0).toISOString(),
    nowMs
  });
  const accel = projectPoolMonthlyQuota({
    monthPoolStat: {
      weeklyDrop: 40,
      fiveHourDrop: 120,
      fiveHourResets: 2,
      weeklyResets: 0,
      recent24h5hDrop: 90,
      recent24hSpanHours: 6,
      firstSampleTs: new Date(2026, 10, 2, 0, 0, 0).getTime()
    },
    poolTokens: 2400000,
    poolCostUsd: 3.6,
    fiveHourRemainingPct: 10,
    weeklyRemainingPct: 60,
    weeklyResetTime: new Date(2026, 10, 20, 0, 0, 0).toISOString(),
    nowMs
  });

  assert.equal(slow.paceTrend, 'cooling');
  assert.equal(accel.paceTrend, 'accelerating');
  assert.ok(accel.monthProjectedWeeklyPct > slow.monthProjectedWeeklyPct);
  assert.ok(accel.monthProjected5hCycles > slow.monthProjected5hCycles);
  assert.ok(accel.monthProjectedUtilPct > 0 && accel.monthProjectedUtilPct <= 100);
  assert.ok(accel.weekProjectedPct > 0 && accel.weekProjectedPct <= 100);
  assert.ok(accel.weekProjectedTokens > 2400000);
  assert.ok(accel.weekProjectedCostUsd > 3.6);
  assert.ok(accel.monthProjectedTokens >= accel.weekProjectedTokens);
  assert.ok(accel.monthProjectedCostUsd >= accel.weekProjectedCostUsd);
});

test('createUsageAnalytics aggregates SQLite DBs, per-pool projections, models, and heatmap cleanly', async () => {
  const { DatabaseSync } = await import('node:sqlite').catch(() => ({ DatabaseSync: null }));
  if (!DatabaseSync) return;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ana-test-'));
  const convDir = path.join(tmpRoot, 'conversations');
  const userDir = path.join(tmpRoot, 'user');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });

  try {
    const nowMs = Date.parse('2026-11-26T12:00:00.000Z');
    const day1 = Date.parse('2026-11-24T10:00:00.000Z');
    const day2 = Date.parse('2026-11-26T10:00:00.000Z');

    const dbPath = path.join(convDir, '11111111-1111-1111-1111-111111111111.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.prepare('INSERT INTO steps VALUES (1, 14, 3, ?)').run(buildStepMetaBlob(day1));
    db.prepare('INSERT INTO steps VALUES (2, 14, 3, ?)').run(buildStepMetaBlob(day2));
    db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
      buildGenMetaBlob({ inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 500, modelName: 'Gemini 4 Neon', stepIdx: 1 })
    );
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
      buildGenMetaBlob({ inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 1000, modelName: 'Claude Opus 5.5', stepIdx: 2 })
    );
    db.close();

    fs.writeFileSync(
      path.join(userDir, 'account-timeline.json'),
      JSON.stringify([
        { email: 'alice@test.com', sinceMs: day1 - 1000 },
        { email: 'bob@test.com', sinceMs: day2 - 1000 }
      ])
    );
    fs.writeFileSync(
      path.join(userDir, 'quota-samples.json'),
      JSON.stringify([
        { ts: day1, email: 'alice@test.com', key: 'gemini', fiveHourPct: 100, weeklyPct: 100 },
        { ts: day1 + 600000, email: 'alice@test.com', key: 'gemini', fiveHourPct: 60, weeklyPct: 90 },
        { ts: day2, email: 'bob@test.com', key: 'gemini', fiveHourPct: 90, weeklyPct: 80 },
        { ts: day2 + 600000, email: 'bob@test.com', key: 'gemini', fiveHourPct: 70, weeklyPct: 75 },
        { ts: day2, email: 'bob@test.com', key: 'claude-gpt', fiveHourPct: 100, weeklyPct: 100 },
        { ts: day2 + 600000, email: 'bob@test.com', key: 'claude-gpt', fiveHourPct: 80, weeklyPct: 96 }
      ])
    );

    const analytics = createUsageAnalytics({
      getDatabaseSync: () => DatabaseSync,
      conversationsDir: convDir,
      userDir,
      nowFn: () => nowMs
    });

    const dashAll = analytics.getDashboardData({ range: 'month', account: 'all', heatmapDays: 90 });
    assert.equal(dashAll.ok, true);
    assert.equal(dashAll.summary.requests, 2);
    assert.equal(dashAll.summary.totalTokens, 16500);
    assert.equal(dashAll.summary.quota5hConsumedPct, 80); // gemini (40+20) + claude (20)
    assert.equal(dashAll.summary.quotaWeeklyConsumedPct, 19); // gemini (10+5) + claude (4)
    assert.equal(dashAll.quotaByPool.length, 2);
    const gemPool = dashAll.quotaByPool.find((p) => p.key === 'gemini');
    assert.ok(gemPool.projection && gemPool.projection.monthProjectedWeeklyPct >= 15);
    assert.equal(dashAll.models.length, 2);
    assert.ok(dashAll.models.every((m) => typeof m.estMonthWeeklyQuotaPct === 'number'));
    assert.equal(dashAll.heatmap.length, 90);

    const dashAlice = analytics.getDashboardData({ range: 'month', account: 'alice@test.com', heatmapDays: 90 });
    assert.equal(dashAlice.summary.requests, 1);
    assert.equal(dashAlice.summary.totalTokens, 5500);
    assert.equal(dashAlice.summary.quota5hConsumedPct, 40);
    assert.ok(Array.isArray(dashAlice.accountComparison) && dashAlice.accountComparison.length >= 2, 'accountComparison must retain all accounts even when filtered');
    assert.ok(dashAlice.accountComparison.some((a) => a.email === 'bob@test.com' && a.totalTokens === 11000));

    // Verify extractDbEvents preserves cid/genIdx so distinct DBs sharing identical timestamps are not deduped
    const dbPath2 = path.join(convDir, '22222222-2222-2222-2222-222222222222.db');
    const db2 = new DatabaseSync(dbPath2);
    db2.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
    db2.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db2.prepare('INSERT INTO steps VALUES (1, 14, 3, ?)').run(buildStepMetaBlob(day1));
    db2.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
      buildGenMetaBlob({ inputTokens: 500, cacheReadTokens: 1000, outputTokens: 200, modelName: 'Gemini 4 Hydrogen (High)', stepIdx: 1 })
    );
    db2.close();
    const dashAfter2 = analytics.getDashboardData({ range: 'month', account: 'all', heatmapDays: 90, force: true });
    assert.equal(dashAfter2.summary.requests, 3);
    assert.ok(dashAfter2.models.some((m) => m.model === 'Gemini 4 Hydrogen (High)' && m.requests === 1));

    // Stage 4: sparkline, recentRequests, modelHealth & summary.errorCount
    assert.ok(Array.isArray(dashAll.sparkline) && dashAll.sparkline.length > 0);
    assert.ok(Array.isArray(dashAll.recentRequests) && dashAll.recentRequests.length === 2);
    assert.equal(dashAll.totalRequestsCount, 2);
    assert.ok(dashAll.recentRequests[0].cacheAnomaly === null || typeof dashAll.recentRequests[0].cacheAnomaly === 'object');
    assert.ok(Array.isArray(dashAll.modelHealth) && dashAll.modelHealth.length > 0);
    assert.equal(typeof dashAll.summary.errorCount, 'number');
    assert.equal(typeof dashAll.summary.todayTokens, 'number');
    assert.equal(typeof dashAll.summary.monthTokens, 'number');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('usage-analytics keeps unlinked historical errors at neighbor timestamps and counts quota resets without false positives', async (t) => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    t.skip('node:sqlite unavailable');
    return;
  }
  const { DatabaseSync } = sqlite;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-err-'));
  try {
    const convDir = path.join(tmpRoot, 'conversations');
    const userDir = path.join(tmpRoot, 'user');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartSec = Math.floor(todayStart.getTime() / 1000) * 1000;
    const nowSec = Math.floor(Date.now() / 1000) * 1000;
    const tOld = Math.max(todayStartSec + 1000, nowSec - 4 * 3600 * 1000);
    const tNew = Math.max(tOld + 2000, nowSec - 5 * 60 * 1000);
    const db = new DatabaseSync(path.join(convDir, 'conv-err.db'));
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    db.prepare('INSERT INTO steps VALUES (0, ?)').run(buildStepMetaBlob(tOld));
    db.prepare('INSERT INTO steps VALUES (1, ?)').run(buildStepMetaBlob(tNew));
    // Valid old step at idx 0
    db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
      buildGenMetaBlob({ inputTokens: 100, cacheReadTokens: 200, outputTokens: 50, modelName: 'Gemini 4 Hydrogen (Medium)', stepIdx: 0 })
    );
    // Unlinked error row at idx 1 (stepIdx=999 not in steps) -> must inherit tOld, NOT tNew
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
      buildGenMetaBlob({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, modelName: 'Gemini 4 Neon (High)', stepIdx: 999, errCode: 500 })
    );
    // Latest valid step at idx 2 -> tNew
    db.prepare('INSERT INTO gen_metadata VALUES (2, ?)').run(
      buildGenMetaBlob({ inputTokens: 200, cacheReadTokens: 300, outputTokens: 80, modelName: 'Gemini 4 Hydrogen (Medium)', stepIdx: 1 })
    );
    db.close();

    const ua = createUsageAnalytics({ getDatabaseSync: () => DatabaseSync, conversationsDir: convDir, userDir });
    const dash = ua.getDashboardData({ range: 'today', account: 'all', heatmapDays: 30, force: true });
    const errReq = dash.recentRequests.find((r) => r.status === 'error');
    assert.ok(errReq, 'error request must exist');
    assert.equal(errReq.ts, tOld, 'unlinked historical error must anchor to preceding tOld rather than latestStepMs');
    assert.equal(dash.recentRequests[0].status, 'success', 'latest request must stay at top');

    // Quota reset accuracy: small jitter within same reset window = 0 resets; real window jump = 1 reset
    const baseMs = Date.now() - 10 * 3600 * 1000;
    const qStats = computeQuotaStats(
      [
        { ts: baseMs, email: 'a@b.com', key: 'gemini', fiveHourPct: 80, fiveHourReset: '2026-11-27T05:00:00Z', weeklyPct: 60, weeklyReset: '2026-12-03T08:00:00Z' },
        { ts: baseMs + 10 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 82, fiveHourReset: '2026-11-27T05:00:00Z', weeklyPct: 60, weeklyReset: '2026-12-03T08:00:00Z' },
        { ts: baseMs + 4 * 3600_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 95, fiveHourReset: '2026-11-27T10:00:00Z', weeklyPct: 58, weeklyReset: '2026-12-03T08:00:00Z' }
      ],
      { accountFilter: 'a@b.com', nowMs: Date.now() }
    );
    assert.equal(qStats.perPool.get('gemini').fiveHourResets, 1);
    assert.equal(qStats.perPool.get('gemini').weeklyResets, 0);
    assert.ok(errReq.model === 'Gemini 4 Neon (High)' && typeof errReq.ttftMs === 'number' && typeof errReq.thinkingTokens === 'number');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('sanitizePoolSeries filters cross-account glitches, detectWindowReset ignores 100->100 idle slides, inferPreSampleResets counts pre-sample cycles, and projection keeps month >= week', () => {
  const t0 = Date.parse('2026-11-26T10:00:00Z');
  const glitched = [
    { ts: t0, email: 'a@b.com', key: 'gemini', fiveHourPct: 50, fiveHourReset: '2026-11-26T14:44:25Z', weeklyPct: 60, weeklyReset: '2026-12-03T08:45:37Z' },
    { ts: t0 + 10 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 75, fiveHourReset: '2026-11-26T14:43:21Z', weeklyPct: 75, weeklyReset: '2026-12-03T09:43:21Z' },
    { ts: t0 + 15 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 45, fiveHourReset: '2026-11-26T14:44:25Z', weeklyPct: 58, weeklyReset: '2026-12-03T08:45:37Z' }
  ];
  const cleaned = sanitizePoolSeries(glitched);
  assert.equal(cleaned.length, 2, 'transient cross-account weeklyReset glitch must be stripped');

  // 100% -> 100% idle slide is NOT a reset
  assert.equal(
    detectWindowReset(100, 100, '2026-11-27T01:00:00Z', '2026-11-27T05:00:00Z', 4 * 3600_000, 5 * 3600_000, Date.parse('2026-11-27T01:30:00Z')),
    false
  );
  // 1% -> 100% with empty curResetStr past prevResetStr IS a reset
  assert.equal(
    detectWindowReset(1, 100, '2026-11-26T19:44:25Z', '', 3600_000, 5 * 3600_000, Date.parse('2026-11-26T19:44:48Z')),
    true
  );

  // Pre-sample history resets: events on Nov 22 & Nov 24 before weekly window start (Nov 26)
  const preRes = inferPreSampleResets({
    eventTimestamps: [Date.parse('2026-11-22T10:00:00Z'), Date.parse('2026-11-24T12:00:00Z')],
    firstSampleTs: Date.parse('2026-11-26T08:45:00Z'),
    startMs: Date.parse('2026-11-01T00:00:00Z'),
    fiveHourResetTime: '2026-11-27T05:43:41Z',
    weeklyResetTime: '2026-12-03T08:45:37Z'
  });
  assert.equal(preRes.weeklyResets, 1);
  assert.ok(preRes.fiveHourResets >= 1);

  // Hybrid projection sanity: monthProjectedTokens >= weekProjectedTokens, safe-until-reset flags accurate
  const nowMs = Date.parse('2026-11-27T01:20:00Z');
  const qStats = computeQuotaStats(
    [
      { ts: nowMs - 2 * 3600_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 98, fiveHourReset: '2026-11-27T05:43:41Z', weeklyPct: 68, weeklyReset: '2026-12-03T08:45:37Z' },
      { ts: nowMs - 3600_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 94, fiveHourReset: '2026-11-27T05:43:41Z', weeklyPct: 66, weeklyReset: '2026-12-03T08:45:37Z' },
      { ts: nowMs, email: 'a@b.com', key: 'gemini', fiveHourPct: 90, fiveHourReset: '2026-11-27T05:43:41Z', weeklyPct: 63, weeklyReset: '2026-12-03T08:45:37Z' }
    ],
    { accountFilter: 'a@b.com', nowMs }
  );
  const proj = projectPoolMonthlyQuota({
    monthPoolStat: qStats.perPool.get('gemini'),
    poolTokens: 1_200_000_000,
    poolCostUsd: 520,
    curWeekPoolTokens: 400_000_000,
    curWeekPoolCostUsd: 160,
    monthPoolTokens: 1_200_000_000,
    monthPoolCostUsd: 520,
    activeDaysInMonth: 6,
    fiveHourRemainingPct: 90,
    weeklyRemainingPct: 63,
    fiveHourResetTime: '2026-11-27T05:43:41Z',
    weeklyResetTime: '2026-12-03T08:45:37Z',
    accountCount: 3,
    nowMs
  });
  assert.ok(proj.monthProjectedTokens >= proj.weekProjectedTokens, 'month tokens projection must be >= week projection');
  assert.ok(proj.monthProjectedCostUsd >= proj.weekProjectedCostUsd, 'month cost projection must be >= week projection');
  assert.equal(proj.fiveHourSafeUntilReset, true, '4%/h burn with 90% left should safely last 4.4h until reset');

  // Cluster glitch: 2 consecutive cross-account samples within 45m must be stripped
  const clusterGlitched = [
    { ts: t0, email: 'a@b.com', key: 'gemini', fiveHourPct: 50, fiveHourReset: '2026-11-26T14:44:25Z', weeklyPct: 60, weeklyReset: '2026-12-03T08:45:37Z' },
    { ts: t0 + 8 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 80, fiveHourReset: '2026-11-26T14:43:21Z', weeklyPct: 80, weeklyReset: '2026-12-03T09:43:21Z' },
    { ts: t0 + 14 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 75, fiveHourReset: '2026-11-26T14:43:21Z', weeklyPct: 75, weeklyReset: '2026-12-03T09:43:21Z' },
    { ts: t0 + 20 * 60_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 45, fiveHourReset: '2026-11-26T14:44:25Z', weeklyPct: 58, weeklyReset: '2026-12-03T08:45:37Z' }
  ];
  assert.equal(sanitizePoolSeries(clusterGlitched).length, 2, '2-sample cross-account cluster glitch must be stripped');

  // Cold-start day-1 burst (63% remaining on day 1): Empirical Bayes smoothing prevents 0.5d panic depletion
  const coldStartStats = computeQuotaStats(
    [
      { ts: nowMs - 14 * 3600_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 100, fiveHourReset: '2026-11-27T05:43:41Z', weeklyPct: 100, weeklyReset: '2026-12-03T08:45:37Z' },
      { ts: nowMs, email: 'a@b.com', key: 'gemini', fiveHourPct: 53, fiveHourReset: '2026-11-27T05:43:41Z', weeklyPct: 37, weeklyReset: '2026-12-03T08:45:37Z' }
    ],
    { accountFilter: 'a@b.com', nowMs }
  );
  const coldProj = projectPoolMonthlyQuota({
    monthPoolStat: coldStartStats.perPool.get('gemini'),
    poolTokens: 180_000_000,
    poolCostUsd: 82,
    curWeekPoolTokens: 180_000_000,
    curWeekPoolCostUsd: 82,
    monthPoolTokens: 180_000_000,
    monthPoolCostUsd: 82,
    activeDaysInMonth: 2,
    fiveHourRemainingPct: 53,
    weeklyRemainingPct: 37,
    fiveHourResetTime: '2026-11-27T05:43:41Z',
    weeklyResetTime: '2026-12-03T08:45:37Z',
    accountCount: 1,
    nowMs
  });
  assert.ok(coldProj.estDepleteWeeklyDays >= 0.8, `Empirical Bayes smoothing should prevent <0.8d panic depletion (got ${coldProj.estDepleteWeeklyDays})`);
  assert.equal(coldProj.remainingMonthDays, 3.6);

  // Official early / manual platform-wide weekly reset (e.g., 40% -> 100% after 1.5 days, resetTime shifts +1.5d)
  const manualStats = computeQuotaStats(
    [
      { ts: nowMs - 36 * 3600_000, email: 'a@b.com', key: 'gemini', fiveHourPct: 20, fiveHourReset: '2026-11-26T00:00:00Z', weeklyPct: 40, weeklyReset: '2026-12-01T12:00:00Z' },
      { ts: nowMs, email: 'a@b.com', key: 'gemini', fiveHourPct: 100, fiveHourReset: '2026-11-27T06:00:00Z', weeklyPct: 100, weeklyReset: '2026-12-03T00:00:00Z' }
    ],
    { accountFilter: 'a@b.com', nowMs }
  );
  assert.equal(manualStats.perPool.get('gemini').weeklyResets, 1, 'manual/early weekly reset must be counted even when resetTime shifts <2.8d');

  // Pre-timeline fallback: account whose first sample starts at fresh 100% weekly cycle after prior pre-timeline usage
  const preTlRes = inferPreSampleResets({
    eventTimestamps: [],
    preTimelineEventTimestamps: [Date.parse('2026-11-24T12:00:00Z')],
    firstSampleTs: Date.parse('2026-11-26T08:45:39Z'),
    firstSampleWeeklyPct: 100,
    startMs: Date.parse('2026-11-01T00:00:00Z'),
    fiveHourResetTime: '2026-11-27T05:43:41Z',
    weeklyResetTime: '2026-12-03T08:45:37Z'
  });
  assert.equal(preTlRes.weeklyResets, 1, 'pre-timeline usage before fresh 100% weekly cycle must count 1 weekly reset');
});

test('accountComparison includes weeklyRemainingPct, pre-timeline events do not leak false resets to new accounts, and low usage does not explode to 100%', async (t) => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    t.skip('node:sqlite unavailable');
    return;
  }
  const { DatabaseSync } = sqlite;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-new-acct-'));
  try {
    const convDir = path.join(tmpRoot, 'conversations');
    const userDir = path.join(tmpRoot, 'user');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const nowMs = Date.parse('2026-11-28T16:25:00Z');
    // Old pre-timeline usage belonged to old@test.com
    const db = new DatabaseSync(path.join(convDir, 'conv-old.db'));
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    db.prepare('INSERT INTO steps VALUES (0, ?)').run(buildStepMetaBlob(Date.parse('2026-11-24T10:00:00Z')));
    db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
      buildGenMetaBlob({ inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 500, modelName: 'Gemini 4 Neon (High)', stepIdx: 0 })
    );
    db.close();

    fs.writeFileSync(
      path.join(userDir, 'account-timeline.json'),
      JSON.stringify([
        { email: 'old@test.com', sinceMs: Date.parse('2026-11-26T08:00:00Z') },
        { email: 'new@test.com', sinceMs: Date.parse('2026-11-28T15:50:00Z') }
      ])
    );
    fs.writeFileSync(
      path.join(userDir, 'accounts.json'),
      JSON.stringify({
        activeId: 'acc_new',
        accounts: [
          {
            id: 'acc_old',
            email: 'old@test.com',
            lastQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 100, disabled: true, resetTime: '2026-11-28T20:50:00Z' }, weekly: { remainingPct: 12 } }] }
          },
          {
            id: 'acc_new',
            email: 'new@test.com',
            lastQuota: {
              ok: true,
              groups: [
                {
                  key: 'gemini',
                  fiveHour: { remainingPct: 95, resetTime: '2026-11-28T20:50:00Z' },
                  weekly: { remainingPct: 97, resetTime: '2026-12-05T10:50:00Z' }
                }
              ]
            }
          }
        ]
      })
    );
    fs.writeFileSync(
      path.join(userDir, 'quota-samples.json'),
      JSON.stringify([
        {
          ts: Date.parse('2026-11-28T15:56:00Z'),
          email: 'new@test.com',
          key: 'gemini',
          fiveHourPct: 100,
          fiveHourReset: '2026-11-28T20:50:00Z',
          weeklyPct: 99,
          weeklyReset: '2026-12-05T10:50:00Z'
        },
        {
          ts: Date.parse('2026-11-28T16:20:00Z'),
          email: 'new@test.com',
          key: 'gemini',
          fiveHourPct: 95,
          fiveHourReset: '2026-11-28T20:50:00Z',
          weeklyPct: 97,
          weeklyReset: '2026-12-05T10:50:00Z'
        }
      ])
    );

    const ua = createUsageAnalytics({
      getDatabaseSync: () => DatabaseSync,
      conversationsDir: convDir,
      userDir,
      nowFn: () => nowMs
    });
    const dash = ua.getDashboardData({ range: 'month', account: 'new@test.com', force: true });
    const gem = dash.quotaByPool.find((p) => p.key === 'gemini');
    assert.equal(gem.weeklyResets, 0, 'brand-new account must not inherit pre-timeline weekly resets from old account');
    assert.equal(gem.fiveHourResets, 0);
    assert.ok(gem.projection.weekProjectedPct < 80, `low 3% usage must not explode to 100% weekly projection (got ${gem.projection.weekProjectedPct}%)`);

    const cmpOld = dash.accountComparison.find((a) => a.email === 'old@test.com');
    const cmpNew = dash.accountComparison.find((a) => a.email === 'new@test.com');
    assert.equal(cmpOld.fiveHourRemainingPct, null);
    assert.equal(cmpOld.weeklyRemainingPct, 12);
    const disabledPool = ua.getDashboardData({ range: 'month', account: 'old@test.com' }).quotaByPool.find((p) => p.key === 'gemini');
    assert.equal(disabledPool.fiveHourRemainingPct, null);
    assert.equal(disabledPool.fiveHourResetTime, '');
    assert.equal(cmpNew.weeklyRemainingPct, 97);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('classifyModelQuotaPool and classifyModelSource isolate Hy4, Grok, and Basalt gateway models from official pools', () => {
  for (const label of ['Hy4 flash · WorkBuddy', 'Grok 4.7', 'Qwen4 35B A3B Abliterated · Basalt']) {
    assert.equal(classifyModelQuotaPool(label), 'other', `${label} must classify into other pool`);
    assert.equal(classifyModelSource(label), 'third-party', `${label} must classify as third-party`);
  }
  assert.equal(classifyModelQuotaPool('Gemini 3.8 Flash'), 'gemini');
  assert.equal(classifyModelSource('Gemini 3.8 Flash'), 'official');
});
