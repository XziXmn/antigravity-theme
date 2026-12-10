/**
 * tests/phase1-contract-sessions.test.mjs — Phase 1 契约层、模型画像与记账底座
 *
 * 四组用例：
 *   1. modelProfile 对五个模型族的代表名给出正确画像
 *   2. normalizeFlowConfig / sanitizeFlowPatch 的新字段边界、旧字段别名与双写
 *   3. Seat 块标记的可解析边界与 persona 头部摘要
 *   4. sessions.mjs 的 persona 三方法、journal 回放、压缩标记与 redteam 动态席位
 *
 * 临时文件一律落在 os.tmpdir()，不往仓库 user/ 写任何东西。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FLOW_CONFIG,
  MAX_CORE_SEAT_CHARS,
  MAX_PERSONA_FULL_CHARS,
  MAX_PERSONA_HEAD_CHARS,
  MAX_SESSION_SEAT_OVERRIDE_CHARS,
  SEAT_BLOCK_RE,
  VALID_MODEL_FAMILIES,
  VALID_PERSONA_SCOPES,
  VALID_SEAT_CHANNELS,
  VALID_INJECT_STRATEGIES,
  buildSeatBlock,
  compileModelPattern,
  derivePersonaHead,
  modelProfile,
  normalizeFlowConfig,
  parseSeatBlocks,
  sanitizeFlowPatch,
  stripSeatBlocks
} from '../core/flow/contract.mjs';
import { buildDynamicSeat, createFlowSessionStore } from '../core/flow/sessions.mjs';

const STATE_TTL_MS = 30 * 60 * 1000;

/** 每例一个干净的临时目录，退出时整棵删掉。 */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-phase1-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------------------------------ */
/* 1. 全模型画像                                                                                */
/* ------------------------------------------------------------------------------------------ */

test('modelProfile 对五个族的代表模型名返回正确画像，且英文篇幅恒为中文的 0.6', () => {
  const cases = [
    // [模型名, family, tier, preferredChannel]
    ['claude-opus-4', 'claude', 'strong', 'sys'],
    ['claude-sonnet-5-5-medium', 'claude', 'standard', 'sys'],
    ['claude-haiku-4-5', 'claude', 'lite', 'sys'],
    ['gpt-5-codex-high', 'gpt', 'strong', 'sys'],
    ['gpt-5-mini', 'gpt', 'lite', 'sys'],
    ['gpt-oss-120b-medium', 'gpt', 'standard', 'sys'],
    ['gemini-2.5-pro', 'gemini-strong', 'strong', 'sys'],
    ['gemini-4-neon-high', 'gemini-strong', 'strong', 'sys'],
    ['gemini-3-flash', 'gemini-lite', 'lite', 'user'],
    ['gemini-4-hydrogen-low', 'gemini-lite', 'lite', 'user'],
    ['deepseek-v3', 'generic', 'standard', 'user'],
    ['deepseek-r1', 'generic', 'strong', 'user'],
    ['my-provider/some-max-model', 'generic', 'strong', 'user'],
    ['', 'generic', 'standard', 'user']
  ];

  for (const [name, family, tier, channel] of cases) {
    const p = modelProfile(name);
    assert.equal(p.family, family, `${name} 应归入 ${family}`);
    assert.equal(p.tier, tier, `${name} 的档位应为 ${tier}`);
    assert.equal(p.preferredChannel, channel, `${name} 的主通道应为 ${channel}`);
    assert.ok(VALID_MODEL_FAMILIES.includes(p.family), `${name} 的族名必须在白名单内`);
    assert.equal(
      p.maxCharsEn,
      Math.round(p.maxCharsZh * 0.6),
      `${name} 的英文篇幅必须是中文的 0.6 倍`
    );
  }
});

test('modelProfile 的篇幅按族固定，强推理 Gemini 要显著短于轻量档', () => {
  assert.equal(modelProfile('gemini-3-pro').maxCharsZh, 600);
  assert.equal(modelProfile('gemini-3-flash').maxCharsZh, 1800);
  assert.ok(modelProfile('gemini-3-pro').maxCharsZh < modelProfile('gemini-3-flash').maxCharsZh);
  assert.equal(modelProfile('claude-opus-4').maxCharsZh, 1500);
  assert.equal(modelProfile('gpt-5-codex-high').maxCharsZh, 1200);
  assert.equal(modelProfile('qwen3-70b').maxCharsZh, 1600);
});

test('modelProfile 对空白与大小写不敏感，未知模型落到 generic 而不抛错', () => {
  assert.equal(modelProfile('  CLAUDE-OPUS-4  ').family, 'claude');
  assert.equal(modelProfile('GPT-5-CODEX-HIGH').tier, 'strong');
  assert.equal(modelProfile('Gemini-4-Hydrogen-Low').family, 'gemini-lite');
  assert.equal(modelProfile(null).family, 'generic');
  assert.equal(modelProfile(undefined).family, 'generic');
  assert.equal(modelProfile('some-unknown-model').family, 'generic');
});

/* ------------------------------------------------------------------------------------------ */
/* 2. 配置归一化与补丁                                                                          */
/* ------------------------------------------------------------------------------------------ */

test('normalizeFlowConfig 接受 redteam 模式，非法枚举值回落到默认', () => {
  assert.equal(normalizeFlowConfig({ defaultMode: 'redteam' }).defaultMode, 'redteam');
  assert.equal(normalizeFlowConfig({ defaultMode: 'REDTEAM' }).defaultMode, 'redteam');
  assert.equal(normalizeFlowConfig({ defaultMode: 'nope' }).defaultMode, DEFAULT_FLOW_CONFIG.defaultMode);

  for (const bad of ['nope', 'SYS', '', null]) {
    assert.equal(
      normalizeFlowConfig({ seatChannel: bad }).seatChannel,
      DEFAULT_FLOW_CONFIG.seatChannel,
      `seatChannel=${String(bad)} 应回落默认`
    );
  }
  for (const ok of VALID_SEAT_CHANNELS) {
    assert.equal(normalizeFlowConfig({ seatChannel: ok }).seatChannel, ok);
  }
  for (const ok of VALID_PERSONA_SCOPES) {
    assert.equal(normalizeFlowConfig({ personaScope: ok }).personaScope, ok);
  }
  for (const ok of VALID_INJECT_STRATEGIES) {
    assert.equal(normalizeFlowConfig({ injectStrategy: ok }).injectStrategy, ok);
  }
  assert.equal(normalizeFlowConfig({ personaScope: 'nope' }).personaScope, DEFAULT_FLOW_CONFIG.personaScope);
  assert.equal(normalizeFlowConfig({ injectStrategy: 'nope' }).injectStrategy, DEFAULT_FLOW_CONFIG.injectStrategy);
});

test('normalizeFlowConfig 对数值字段做钳制，不在边界上瞎猜', () => {
  assert.equal(normalizeFlowConfig({ seatBudgetPct: 0 }).seatBudgetPct, 1);
  assert.equal(normalizeFlowConfig({ seatBudgetPct: 99 }).seatBudgetPct, 25);
  assert.equal(normalizeFlowConfig({ seatBudgetPct: 8 }).seatBudgetPct, 8);

  assert.equal(normalizeFlowConfig({ injectIntervalTurns: 0 }).injectIntervalTurns, 1);
  assert.equal(normalizeFlowConfig({ injectIntervalTurns: 99 }).injectIntervalTurns, 20);

  assert.equal(normalizeFlowConfig({ maxInjectionsPerTurn: 0 }).maxInjectionsPerTurn, 1);
  assert.equal(normalizeFlowConfig({ maxInjectionsPerTurn: 9 }).maxInjectionsPerTurn, 4);

  assert.equal(normalizeFlowConfig({ maxRetriesPerStep: -1 }).maxRetriesPerStep, 0);
  assert.equal(normalizeFlowConfig({ maxRetriesPerStep: 9 }).maxRetriesPerStep, 5);

  // 非数字一律回落默认，而不是变成 NaN 混进配置。
  assert.equal(normalizeFlowConfig({ seatBudgetPct: 'abc' }).seatBudgetPct, DEFAULT_FLOW_CONFIG.seatBudgetPct);
  assert.equal(
    normalizeFlowConfig({ injectIntervalTurns: 'abc' }).injectIntervalTurns,
    DEFAULT_FLOW_CONFIG.injectIntervalTurns
  );
});

test('normalizeFlowConfig 对四块文本按各自上限截断', () => {
  const core = normalizeFlowConfig({ coreSeat: 'x'.repeat(MAX_CORE_SEAT_CHARS + 800) });
  assert.equal(core.coreSeat.length, MAX_CORE_SEAT_CHARS);

  const persona = normalizeFlowConfig({ personaFull: 'y'.repeat(MAX_PERSONA_FULL_CHARS + 5000) });
  assert.equal(persona.personaFull.length, MAX_PERSONA_FULL_CHARS);
  assert.equal(persona.writingSeat.length, MAX_PERSONA_FULL_CHARS);
  assert.equal(persona.personaHead.length, MAX_PERSONA_HEAD_CHARS);

  const head = normalizeFlowConfig({ personaHead: 'z'.repeat(MAX_PERSONA_HEAD_CHARS + 100) });
  assert.equal(head.personaHead.length, MAX_PERSONA_HEAD_CHARS);

  const redteam = normalizeFlowConfig({ redteamSeat: 'r'.repeat(MAX_PERSONA_FULL_CHARS + 10) });
  assert.equal(redteam.redteamSeat.length, MAX_PERSONA_FULL_CHARS);
});

test('normalizeFlowConfig 从旧字段回填新字段，只有 defaultSeat 时回填 coreSeat', () => {
  const legacy = normalizeFlowConfig({ writingSeat: 'OLD_W', engineeringSeat: 'OLD_E' });
  assert.equal(legacy.personaFull, 'OLD_W');
  assert.equal(legacy.writingSeat, 'OLD_W');
  assert.equal(legacy.coreSeat, 'OLD_E');
  assert.equal(legacy.engineeringSeat, 'OLD_E');
  assert.equal(legacy.personaHead, 'OLD_W');

  // 无损迁移与幂等性：只有 defaultSeat 时绝不串味回填进 coreSeat/engineeringSeat，
  // 超长旧 engineeringSeat（> 1200 字）也绝不硬截成残骸塞进 coreSeat。
  const onlyDefault = normalizeFlowConfig({ defaultSeat: 'DEF' });
  assert.equal(onlyDefault.defaultSeat, 'DEF');
  assert.equal(onlyDefault.coreSeat, '');
  assert.equal(onlyDefault.engineeringSeat, '');
  assert.equal(onlyDefault.personaFull, '');

  const hugeLegacy = normalizeFlowConfig({ engineeringSeat: '<policy>' + 'a'.repeat(5000) + '</policy>' });
  assert.equal(hugeLegacy.coreSeat, '');
  assert.equal(hugeLegacy.engineeringSeat.length, 5017);
});

test('normalizeFlowConfig 认显式空串优先于旧字段，不被别名覆盖', () => {
  const a = normalizeFlowConfig({ writingSeat: 'X', personaFull: '' });
  assert.equal(a.personaFull, '');
  assert.equal(a.writingSeat, 'X');

  const b = normalizeFlowConfig({ engineeringSeat: 'E', coreSeat: '' });
  assert.equal(b.coreSeat, '');
  assert.equal(b.engineeringSeat, 'E');
});

test('sanitizeFlowPatch 在只写一边时把另一边拉齐，避免同一份文本在两处跑偏', () => {
  const a = { flow: {} };
  sanitizeFlowPatch(a, { flow: { personaFull: 'PF' } });
  assert.equal(a.flow.personaFull, 'PF');
  assert.equal(a.flow.writingSeat, 'PF');

  const b = { flow: {} };
  sanitizeFlowPatch(b, { flow: { writingSeat: 'WS' } });
  assert.equal(b.flow.personaFull, 'WS');
  assert.equal(b.flow.writingSeat, 'WS');

  const c = { flow: {} };
  sanitizeFlowPatch(c, { flow: { coreSeat: 'CS' } });
  assert.equal(c.flow.coreSeat, 'CS');
  assert.equal(c.flow.engineeringSeat, 'CS');

  // 超长旧 engineeringSeat 不应截断回填到 coreSeat；之后保存短 coreSeat 也不得砍掉原有超长 engineeringSeat。
  const d = { flow: {} };
  sanitizeFlowPatch(d, { flow: { engineeringSeat: 'e'.repeat(MAX_CORE_SEAT_CHARS + 300) } });
  assert.equal(d.flow.coreSeat, '');
  assert.equal(d.flow.engineeringSeat.length, MAX_CORE_SEAT_CHARS + 300);

  sanitizeFlowPatch(d, { flow: { coreSeat: 'SHORT_CORE' } });
  assert.equal(d.flow.coreSeat, 'SHORT_CORE');
  assert.equal(d.flow.engineeringSeat.length, MAX_CORE_SEAT_CHARS + 300);
});

test('sanitizeFlowPatch 换正文时重算派生摘要，显式摘要不被覆盖', () => {
  // 派生摘要跟着新正文走，不能留着旧的那份。
  const derived = { flow: {} };
  sanitizeFlowPatch(derived, { flow: { personaFull: 'PF' } });
  assert.equal(derived.flow.personaHead, 'PF');

  const longBody = '甲'.repeat(600);
  const derivedLong = { flow: {} };
  sanitizeFlowPatch(derivedLong, { flow: { personaFull: longBody } });
  assert.equal(derivedLong.flow.personaHead.length, MAX_PERSONA_HEAD_CHARS);
  assert.equal(derivedLong.flow.personaHead, longBody.slice(0, MAX_PERSONA_HEAD_CHARS));

  // 用户手写过的摘要属于显式值，换正文也不许动。
  const custom = { flow: { personaFull: 'OLD_BODY', personaHead: 'CUSTOM' } };
  sanitizeFlowPatch(custom, { flow: { personaFull: 'NEW_LONG' } });
  assert.equal(custom.flow.personaFull, 'NEW_LONG');
  assert.equal(custom.flow.personaHead, 'CUSTOM');

  // 摘要和正文一起提交时，摘要以补丁里的为准。
  const both = { flow: { personaFull: 'OLD_BODY' } };
  sanitizeFlowPatch(both, { flow: { personaFull: 'NEW_LONG', personaHead: 'ALSO_CUSTOM' } });
  assert.equal(both.flow.personaHead, 'ALSO_CUSTOM');
});

test('sanitizeFlowPatch 忽略非法枚举，并钳制数值', () => {
  const base = { flow: {} };
  sanitizeFlowPatch(base, {
    flow: {
      seatChannel: 'nope',
      personaScope: 'nope',
      injectStrategy: 'nope',
      seatBudgetPct: 99,
      maxRetriesPerStep: 99
    }
  });
  assert.equal(base.flow.seatChannel, DEFAULT_FLOW_CONFIG.seatChannel);
  assert.equal(base.flow.personaScope, DEFAULT_FLOW_CONFIG.personaScope);
  assert.equal(base.flow.injectStrategy, DEFAULT_FLOW_CONFIG.injectStrategy);
  assert.equal(base.flow.seatBudgetPct, 25);
  assert.equal(base.flow.maxRetriesPerStep, 5);

  const valid = { flow: {} };
  sanitizeFlowPatch(valid, {
    flow: { seatChannel: 'user', personaScope: 'always', injectStrategy: 'interval', injectIntervalTurns: 6 }
  });
  assert.equal(valid.flow.seatChannel, 'user');
  assert.equal(valid.flow.personaScope, 'always');
  assert.equal(valid.flow.injectStrategy, 'interval');
  assert.equal(valid.flow.injectIntervalTurns, 6);
});

test('Phase 1 不放开 modelPattern，默认值收归为全模型通吃', () => {
  assert.equal(DEFAULT_FLOW_CONFIG.modelPattern, '*');
  assert.equal(normalizeFlowConfig({}).modelPattern, '*');
  // 号星是「全部模型」的哨兵，不是正则：编译出来必须是 null 而不是一个匹配一切的正则。
  assert.equal(compileModelPattern('*'), null);
});

/* ------------------------------------------------------------------------------------------ */
/* 3. Seat 块与 persona 摘要                                                                    */
/* ------------------------------------------------------------------------------------------ */

test('buildSeatBlock 生成可解析的边界标记，缺指纹时按正文自动算', () => {
  const block = buildSeatBlock('core', '', 'writing', '  正文  ');
  assert.match(
    block,
    /^<!-- ag-seat:v2 kind=core fp=[0-9a-f]{12} mode=writing -->\n正文\n<!-- \/ag-seat:v2 -->$/
  );

  // 同一份文本两次得到同一个指纹，不同文本得到不同指纹。
  const again = buildSeatBlock('core', '', 'writing', '正文');
  assert.equal(block, again);
  assert.notEqual(buildSeatBlock('core', '', 'writing', '另一份'), block);

  // 显式指纹原样使用，非法字符清掉。
  assert.match(buildSeatBlock('persona', 'ABCDEF123456', 'redteam', 'B'), /fp=abcdef123456/);
  assert.match(buildSeatBlock('persona', 'ab!@#cd', 'default', 'B'), /fp=abcd/);

  // 空正文不凭空造块。
  assert.equal(buildSeatBlock('core', '', 'writing', ''), '');
  assert.equal(buildSeatBlock('core', '', 'writing', '   \n  '), '');
});

test('parseSeatBlocks 连续解析多块互不干扰，stripSeatBlocks 只剥块不动外围正文', () => {
  const core = buildSeatBlock('core', '', 'writing', 'CORE_BODY');
  const persona = buildSeatBlock('persona', 'abcdef123456', 'redteam', 'PERSONA_BODY');
  const body = `外围一\n\n${core}\n\n${persona}\n\n外围二`;

  const first = parseSeatBlocks(body);
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((b) => [b.kind, b.fp, b.mode, b.text]),
    [
      ['core', parseSeatBlocks(core)[0].fp, 'writing', 'CORE_BODY'],
      ['persona', 'abcdef123456', 'redteam', 'PERSONA_BODY']
    ]
  );
  assert.ok(first.every((b) => typeof b.raw === 'string' && b.raw.includes('ag-seat:v2')));

  // 连读两次结果一致，说明没有共享 lastIndex 的污染。
  assert.deepEqual(parseSeatBlocks(body), parseSeatBlocks(body));

  // 共享正则对象本身的 lastIndex 也不该被改写。
  assert.equal(SEAT_BLOCK_RE.lastIndex, 0);

  assert.equal(stripSeatBlocks(body), '外围一\n\n外围二');
  assert.equal(stripSeatBlocks('没有标记的正文'), '没有标记的正文');
  assert.equal(parseSeatBlocks('没有标记的正文').length, 0);
});

test('derivePersonaHead 精确截到 400 字符并去掉首尾空白', () => {
  assert.equal(derivePersonaHead('字'.repeat(500)).length, MAX_PERSONA_HEAD_CHARS);
  assert.equal(derivePersonaHead('  abc  '), 'abc');
  assert.equal(derivePersonaHead(''), '');
  assert.equal(derivePersonaHead('短稿'), '短稿');
  // 截断不能把中文切成半个字（字符口径而非字节口径）。
  assert.equal(derivePersonaHead('江'.repeat(401)).at(-1), '江');
});

/* ------------------------------------------------------------------------------------------ */
/* 4. 会话存储：persona、journal、压缩标记                                                       */
/* ------------------------------------------------------------------------------------------ */

test('seatOverride 上限为 32000，草稿态、正式态与落盘重读都被截到同一长度', () => {
  withTempDir((dir) => {
    const storePath = path.join(dir, 'sessions.json');
    const store = createFlowSessionStore({ storePath, getDefaultMode: () => 'default' });
    const long = 'q'.repeat(MAX_SESSION_SEAT_OVERRIDE_CHARS + 1000);

    const draft = store.setSessionMode({ cascadeId: '', paneKey: 'main', mode: 'writing', seatOverride: long });
    assert.equal(draft.isDraft, true);
    assert.equal(draft.seatOverride.length, MAX_SESSION_SEAT_OVERRIDE_CHARS);

    const real = store.setSessionMode({ cascadeId: 'cid-long', mode: 'writing', seatOverride: long });
    assert.equal(real.isDraft, false);
    assert.equal(real.seatOverride.length, MAX_SESSION_SEAT_OVERRIDE_CHARS);

    const reloaded = createFlowSessionStore({ storePath, getDefaultMode: () => 'default' });
    assert.equal(reloaded.listSessions()['cid-long'].seatOverride.length, MAX_SESSION_SEAT_OVERRIDE_CHARS);
    // 上限必须能完整装下预设库里最长的一份（ritmada-gemini 约 27,149 字），否则「不截断」是假的。
    assert.equal(MAX_SESSION_SEAT_OVERRIDE_CHARS, 32000);
  });
});

test('persona 三方法的零值、写入、递增与 TTL 复位', () => {
  withTempDir((dir) => {
    let clock = 1_000_000;
    const store = createFlowSessionStore({
      storePath: path.join(dir, 'sessions.json'),
      journalPath: path.join(dir, 'journal.jsonl'),
      getDefaultMode: () => 'default',
      nowFn: () => clock
    });

    const zero = store.getPersonaState('cid-a');
    assert.deepEqual(zero, {
      seen: false,
      fp: '',
      scope: '',
      channel: '',
      seenAt: 0,
      turnsSince: 0,
      injectCount: 0,
      needsReinject: false
    });

    store.bumpPersonaTurn('cid-a');
    const afterTurn = store.getPersonaState('cid-a');
    assert.equal(afterTurn.turnsSince, 1);
    assert.equal(afterTurn.seen, false);

    const seen = store.markPersonaSeen('cid-a', { fp: 'fp1', scope: 'writing-only', channel: 'sys' });
    assert.equal(seen.seen, true);
    assert.equal(seen.fp, 'fp1');
    assert.equal(seen.scope, 'writing-only');
    assert.equal(seen.channel, 'sys');
    assert.equal(seen.seenAt, clock);
    assert.equal(seen.injectCount, 1);
    assert.equal(seen.turnsSince, 0);

    store.bumpPersonaTurn('cid-a');
    store.bumpPersonaTurn('cid-a');
    assert.equal(store.getPersonaState('cid-a').turnsSince, 2);

    // resetTurns: false 时计数保留，投递次数照加。
    const kept = store.markPersonaSeen('cid-a', { fp: 'fp2', resetTurns: false });
    assert.equal(kept.turnsSince, 2);
    assert.equal(kept.injectCount, 2);
    assert.equal(kept.fp, 'fp2');

    // 超过 30 分钟 TTL 后整体作废，回到零值而不是留半截。
    clock += STATE_TTL_MS + 1;
    assert.deepEqual(store.getPersonaState('cid-a'), {
      seen: false,
      fp: '',
      scope: '',
      channel: '',
      seenAt: 0,
      turnsSince: 0,
      injectCount: 0,
      needsReinject: false
    });
    assert.equal(store.getRuntimeState('cid-a'), null);
  });
});

test('压缩标记与 persona 状态共用 needsReinject，消费后即失效', () => {
  withTempDir((dir) => {
    const store = createFlowSessionStore({
      storePath: path.join(dir, 'sessions.json'),
      journalPath: path.join(dir, 'journal.jsonl'),
      getDefaultMode: () => 'default'
    });

    assert.equal(store.getPersonaState('cid-c').needsReinject, false);

    const marked = store.markCompacted('cid-c', { model: 'claude-opus-4', summaryBytes: 4096 });
    assert.equal(marked.needsSeatReinject, true);
    assert.equal(marked.compactionCount, 1);
    assert.equal(marked.lastCompactSummaryBytes, 4096);
    assert.equal(marked.lastCompactModel, 'claude-opus-4');
    assert.equal(store.getPersonaState('cid-c').needsReinject, true);

    assert.equal(store.consumeCompactedFlag('cid-c'), true);
    assert.equal(store.getPersonaState('cid-c').needsReinject, false);
    // 第二次消费没有东西可消费。
    assert.equal(store.consumeCompactedFlag('cid-c'), false);

    // 再压一次会累加计数。
    const twice = store.markCompacted('cid-c', {});
    assert.equal(twice.compactionCount, 2);
  });
});

test('journal 跨实例回放六类记录，坏行与过期行被跳过而不抛错', () => {
  withTempDir((dir) => {
    const clock = 5_000_000;
    const storePath = path.join(dir, 'sessions.json');
    const journalPath = path.join(dir, 'journal.jsonl');
    const makeStore = () =>
      createFlowSessionStore({ storePath, journalPath, getDefaultMode: () => 'default', nowFn: () => clock });

    const s1 = makeStore();
    s1.observeOutcome('cid-x', { verdict: 'refused', actions: ['a1', 'a2'], model: 'mdl', detail: 'd' });
    s1.observeOutcome('cid-x', { verdict: 'blocked', actions: ['a3'], model: 'mdl' });
    s1.markCompacted('cid-x', { model: 'mdl', summaryBytes: 777 });
    s1.consumeCompactedFlag('cid-x');
    s1.markPersonaSeen('cid-x', { fp: 'FPX', scope: 'always', channel: 'user', resetTurns: false });
    s1.bumpPersonaTurn('cid-x');
    s1.bumpPersonaTurn('cid-x');

    // 掺一行坏 JSON 和一条超过 TTL 的旧记录。
    fs.appendFileSync(journalPath, '{ 这不是 JSON\n');
    fs.appendFileSync(
      journalPath,
      JSON.stringify({
        ts: clock - STATE_TTL_MS - 60_000,
        op: 'outcome',
        key: 'cid-stale',
        data: { lastVerdict: 'pass' }
      }) + '\n',
      'utf8'
    );

    const s2 = makeStore();
    const rt = s2.getRuntimeState('cid-x');
    assert.equal(rt.lastVerdict, 'blocked');
    assert.deepEqual(rt.lastActions, ['a3']);
    assert.equal(rt.counts.refused, 1);
    assert.equal(rt.counts.blocked, 1);
    assert.equal(rt.needsSeatReinject, false);
    assert.equal(rt.compactionCount, 1);

    const persona = s2.getPersonaState('cid-x');
    assert.equal(persona.seen, true);
    assert.equal(persona.fp, 'FPX');
    assert.equal(persona.scope, 'always');
    assert.equal(persona.channel, 'user');
    assert.equal(persona.turnsSince, 2, 'persona-turn 的两条递增必须回放出来');
    assert.equal(persona.injectCount, 1);

    assert.equal(s2.getRuntimeState('cid-stale'), null, '过期记录不恢复');
  });
});

test('persona-seen 的 resetTurns: false 在回放后仍保留轮数', () => {
  withTempDir((dir) => {
    const clock = 6_000_000;
    const storePath = path.join(dir, 'sessions.json');
    const journalPath = path.join(dir, 'journal.jsonl');
    const makeStore = () =>
      createFlowSessionStore({ storePath, journalPath, getDefaultMode: () => 'default', nowFn: () => clock });

    const s1 = makeStore();
    s1.markPersonaSeen('cid-y', { fp: 'F1', resetTurns: true });
    s1.bumpPersonaTurn('cid-y');
    s1.bumpPersonaTurn('cid-y');
    s1.bumpPersonaTurn('cid-y');
    assert.equal(s1.getPersonaState('cid-y').turnsSince, 3);

    s1.markPersonaSeen('cid-y', { fp: 'F2', resetTurns: false });
    assert.equal(s1.getPersonaState('cid-y').turnsSince, 3);

    const s2 = makeStore();
    assert.equal(s2.getPersonaState('cid-y').turnsSince, 3, 'resetTurns:false 不能在回放时被当成归零');
    assert.equal(s2.getPersonaState('cid-y').fp, 'F2');
    assert.equal(s2.getPersonaState('cid-y').injectCount, 2);
  });
});

test('compactJournal 把 journal 压成快照行，压完仍能完整重启恢复', () => {
  withTempDir((dir) => {
    const clock = 7_000_000;
    const storePath = path.join(dir, 'sessions.json');
    const journalPath = path.join(dir, 'journal.jsonl');
    const makeStore = () =>
      createFlowSessionStore({ storePath, journalPath, getDefaultMode: () => 'default', nowFn: () => clock });

    const s1 = makeStore();
    for (let i = 0; i < 5; i += 1) {
      s1.observeOutcome('cid-z', { verdict: i % 2 === 0 ? 'pass' : 'refused', model: 'm' });
    }
    s1.markPersonaSeen('cid-z', { fp: 'FZ', scope: 'writing-only', channel: 'sys' });
    s1.markCompacted('cid-z', { summaryBytes: 512 });
    s1.observeOutcome('cid-w', { verdict: 'blocked' });

    const before = fs.readFileSync(journalPath, 'utf8').trim().split('\n').length;
    assert.ok(before >= 8);

    assert.equal(s1.compactJournal(), true);
    const afterLines = fs.readFileSync(journalPath, 'utf8').trim().split('\n');
    assert.equal(afterLines.length, 2, '两个活着的 key 各一条快照');
    for (const line of afterLines) {
      const rec = JSON.parse(line);
      assert.equal(rec.op, 'snapshot');
      assert.ok(rec.data && typeof rec.data === 'object');
    }

    const s2 = makeStore();
    const rt = s2.getRuntimeState('cid-z');
    assert.equal(rt.counts.pass, 3);
    assert.equal(rt.counts.refused, 2);
    assert.equal(rt.needsSeatReinject, true, '压缩标记必须随快照活下来');
    assert.equal(rt.compactionCount, 1);
    assert.equal(s2.getPersonaState('cid-z').fp, 'FZ');
    assert.equal(s2.getPersonaState('cid-z').injectCount, 1);
    assert.equal(s2.getRuntimeState('cid-w').lastVerdict, 'blocked');
  });
});

test('快照里缺 counts 或 lastActions 时不会把运行时条目打成残形', () => {
  withTempDir((dir) => {
    const clock = 8_000_000;
    const journalPath = path.join(dir, 'journal.jsonl');
    fs.writeFileSync(
      journalPath,
      JSON.stringify({ ts: clock, op: 'snapshot', key: 'cid-broken', data: { lastVerdict: 'pass', counts: null } }) +
        '\n',
      'utf8'
    );

    const store = createFlowSessionStore({
      storePath: path.join(dir, 'sessions.json'),
      journalPath,
      getDefaultMode: () => 'default',
      nowFn: () => clock
    });

    const rt = store.getRuntimeState('cid-broken');
    assert.equal(rt.lastVerdict, 'pass');
    assert.deepEqual(rt.lastActions, []);
    assert.deepEqual(rt.counts, { pass: 0, continued: 0, staged: 0, refused: 0, blocked: 0, empty: 0 });
    assert.equal(store.getPersonaState('cid-broken').seen, false);
  });
});

test('buildDynamicSeat 在 redteam 模式下给出该场景专属开场，并按连续失败分档', () => {
  const fresh = buildDynamicSeat(null, { mode: 'redteam' });
  assert.equal(fresh.level, 0);
  assert.ok(fresh.text.startsWith('[REDTEAM-FLOW]'));
  assert.ok(fresh.text.includes('授权演练'));
  assert.ok(!fresh.text.includes('[DELIVERY-SEAT]'));
  assert.ok(!fresh.text.includes('[WRITING-FLOW]'));

  const oneStrike = buildDynamicSeat({ lastVerdict: 'refused', streak: 1 }, { mode: 'redteam' });
  assert.equal(oneStrike.level, 1);
  assert.ok(oneStrike.text.startsWith('[REDTEAM-FLOW]'));
  assert.ok(oneStrike.text.includes('refused'));

  const twoStrikes = buildDynamicSeat({ lastVerdict: 'refused', streak: 3 }, { mode: 'redteam' });
  assert.equal(twoStrikes.level, 2);
  assert.ok(twoStrikes.text.startsWith('[REDTEAM-FLOW]'));
  assert.ok(twoStrikes.text.includes('连续 3 次'));

  // 比起 writing / engineering，redteam 不会串到别人的抬头。
  const writing = buildDynamicSeat(null, { mode: 'writing' });
  const engineering = buildDynamicSeat(null, { mode: 'engineering' });
  assert.ok(writing.text.startsWith('[WRITING-FLOW]'));
  assert.ok(engineering.text.startsWith('[DELIVERY-SEAT]'));

  // extra 段落拼在最后，不抢抬头。
  const withExtra = buildDynamicSeat(null, { mode: 'redteam', extra: '  额外约束  ' });
  assert.ok(withExtra.text.endsWith('额外约束'));
});
