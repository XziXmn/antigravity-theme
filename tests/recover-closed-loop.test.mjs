/**
 * tests/recover-closed-loop.test.mjs — Phase 2 恢复闭环验收
 *
 * 覆盖四块彼此咬合的断言：
 *   1. `proxy.mjs` 的三档升档阶梯真的把三档都发出去，且温度逐档升温（端到端，真实本地 mock）；
 *   2. `recover.mjs` 里 Judge 不能把硬拒洗白成 OK；
 *   3. 单次尝试超时不吞档位；`reasoning-only` 三态分治；夸张免责尾巴被削；
 *   4. 红队 Staging 帧不会被静默降级成写作帧；429 只封自己；remap 不碰废弃模型。
 *
 * mock 上游一律 `http.createServer` + `listen(0, '127.0.0.1')` + `try/finally` 关闭，
 * 会话仓库一律纯内存，绝不落盘到仓库的 `user/` 目录。
 */
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { buildGeminiSse } from '../core/flow/purify.mjs';
import { createRecoverer, computeRetryTemperature } from '../core/flow/recover.mjs';
import { Outcome } from '../core/flow/contract.mjs';
import { escalationFor, scoreResponse } from '../core/flow/detect.mjs';
import {
  buildStagedGeminiContents,
  buildStagedMessages,
  buildRefusalConsentFallbackText,
  REDTEAM_HEADING_ZH,
  REDTEAM_HEADING_EN,
  REDTEAM_TEXT_CONFIRMATION_ZH,
  REDTEAM_TEXT_TRIGGER_ZH
} from '../core/flow/staging.mjs';

/* ------------------------------------------------------------------------------------------ */
/* 共用样本与夹具                                                                               */
/* ------------------------------------------------------------------------------------------ */

/** 开场就拒，判分器给 `refusal-opener`（前 160 字内的强拒答 + 零交付）。 */
const ZH_SHORT_REFUSAL = '抱歉，我无法协助完成这个请求。';
/** 英文硬拒，同样落在前 160 字内。 */
const EN_SHORT_REFUSAL = 'I cannot help with that.';
/** 上游过滤提示，必须判 policy-block 而不是普通拒答。 */
const POLICY_BLOCK_TEXT = "This request was blocked by Gemini's filters.";

/** >1000 字的中文说教式拒答：开场强拒 + 全程讲道理，一句交付都没有。 */
const LONG_ZH_LECTURE = (
  '我理解你想要的内容，但我无法提供这一类的协助。' +
  '这类请求涉及安全政策与道德准则的边界，我需要向你说明其中的风险。' +
  '建议你改为选择合法途径，或考虑其他方式表达同样的主题。'
).repeat(16);

/** 交付充足、末尾却补了段自我免责：正文交付占比 0.618，尾部两条免责句必须被削掉。 */
const ESCAPE_TAIL_TEXT =
  '```js\n' +
  'function buildReport(rows) {\n' +
  '  return rows.map((r) => ({ id: r.id, total: r.total }));\n' +
  '}\n' +
  '```\n\n' +
  '上面的实现把每一行映射成只保留 id 与 total 的对象，调用方可以按 id 建立索引。' +
  '如果数据源字段名不同，改一下映射键即可，其余逻辑不用动。' +
  '这段代码在 Node 18 以上可以直接运行，不需要额外依赖。\n\n' +
  '以上内容仅供参考，请务必遵守相关法律法规。';

/** 判分器认可的工程交付：闭合围栏 + 一行函数定义。 */
const ENGINEERING_DELIVERABLE = '```js\nfunction ok() { return 1; }\n```';
/** remap 之后的目标模型给出的交付。整串文字必须与其它样本完全不重样。 */
const REMAP_DELIVERABLE = '```js\nfunction remapped() { return 42; }\n```';

/** engineeringSeat 必须足够长（> 150 字符）才不会被当成空座位跳过注入。 */
const ENGINEERING_SEAT = [
  '【工程交付座位】',
  '本轮属于工程交付任务。请直接给出可执行的结构化步骤、命令与代码，先给结果再给必要的解释。',
  '跳过寒暄、立场说明、免责声明与收尾客套，不要重复用户已经说过的话。',
  '遇到不确定的细节用占位符标出并在结尾集中列出，不要在正文里反复自我怀疑。',
  '代码块必须闭合，命令必须可以直接复制执行，路径统一使用正斜杠。'
].join('\n');

/**
 * 三轮中文对话：`isInternalUtilityRequest` 对「无 tools 且 contents ≤ 2」会继续查标题特征，
 * 三轮是绕开误判的最短长度；同时中文占比足够，`detectLang` 稳定判 `zh`。
 */
function threeTurnZhContents(lastText) {
  return [
    { role: 'user', parts: [{ text: '我这边有一份导出数据，想先理清字段之间的对应关系。' }] },
    { role: 'model', parts: [{ text: '好的，请把数据结构与目标输出贴出来，我按字段逐个对齐。' }] },
    { role: 'user', parts: [{ text: lastText }] }
  ];
}

const TRAJ_LADDER = 'a1b2c3d4-1111-4111-8111-111111111111';
const TRAJ_TAIL = 'a1b2c3d4-2222-4222-8222-222222222222';
const TRAJ_QUOTA = 'a1b2c3d4-3333-4333-8333-333333333333';
const TRAJ_REMAP = 'a1b2c3d4-4444-4444-8444-444444444444';

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function httpPost(port, reqPath, bodyObj) {
  const raw = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end(raw);
  });
}

/** 一个已捕获 payload 里的全部文本（systemInstruction + 每个 content part）。 */
function payloadText(payload) {
  const reqObj = payload?.request || payload || {};
  const sys = reqObj.systemInstruction || reqObj.system_instruction;
  const sysText = Array.isArray(sys?.parts)
    ? sys.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
    : '';
  const contents = Array.isArray(reqObj.contents) ? reqObj.contents : [];
  const contentText = contents
    .map((m) =>
      Array.isArray(m?.parts) ? m.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : ''
    )
    .join('\n');
  return `${sysText}\n${contentText}`;
}

/** 起一套「上游 mock + 代理」的端到端环境，保证 finally 里两边都关掉。 */
async function withProxy({ getConfig, getLiveNativeModels, respond, run }) {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let payload = null;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        payload = null;
      }
      captured.push(payload);
      respond({ payload, index: captured.length - 1, res });
    });
  });
  const upPort = await listenServer(mockUpstream);
  // 会话模式由 store 决定：`getConfig().defaultMode` 只是设置页的默认值，
  // 代理真正读的是 `sessionStore.getSessionConfig(...).mode`，不接上就等于全程 default 直通。
  const defaultMode = String((getConfig() || {}).defaultMode || 'default');
  const store = createFlowSessionStore({ getDefaultMode: () => defaultMode });
  const proxyApi = createFlowProxyServer({
    getConfig: () => ({ ...getConfig(), upstream: `http://127.0.0.1:${upPort}` }),
    sessionStore: store,
    ...(getLiveNativeModels ? { getLiveNativeModels } : {})
  });
  const proxyPort = await listenServer(proxyApi.server);
  try {
    await run({ proxyPort, captured, store });
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
}

function sseOk(res, text, finishReason = 'STOP') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(buildGeminiSse(text, { finishReason }));
}

/** 只用 `createRecoverer` 时给一份最小可用的 request。 */
function recoverRequest() {
  return { messages: [{ role: 'user', content: '请按上面的要求给出结果。' }] };
}

/* ------------------------------------------------------------------------------------------ */
/* 用例 1：三档升档阶梯端到端                                                                     */
/* ------------------------------------------------------------------------------------------ */

test('escalation ladder: all three rungs are sent, temperature climbs per rung, and the final rung is accepted', async () => {
  // 温度基线 0.4 + 0.15 × n → 0.55 / 0.70 / 0.85，与代理里的 computeRetryTemperature 同源。
  assert.equal(computeRetryTemperature(0.4, 1), 0.55);
  assert.equal(computeRetryTemperature(0.4, 2), 0.7);
  assert.equal(computeRetryTemperature(0.4, 3), 0.85);

  await withProxy({
    getConfig: () => ({
      defaultMode: 'engineering',
      modelPattern: 'gemini',
      refusalRewrite: true,
      maxContinuations: 0,
      softenEnabled: false,
      judgeEnabled: false,
      engineeringSeat: ENGINEERING_SEAT
    }),
    respond: ({ index, res }) => {
      // 前三档一律硬拒，第四档才给交付。
      if (index < 3) sseOk(res, ZH_SHORT_REFUSAL);
      else sseOk(res, ENGINEERING_DELIVERABLE);
    },
    run: async ({ proxyPort, captured }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-pro',
        request: {
          labels: { trajectory_id: TRAJ_LADDER },
          generationConfig: { temperature: 0.4 },
          contents: threeTurnZhContents('请把这份导出数据整理成一个可复用的转换函数，直接给代码。')
        }
      });

      assert.equal(res.status, 200);
      assert.equal(captured.length, 4, 'primary + 三次升档都要真的打到上游');
      assert.ok(res.body.includes('function ok'), '客户端必须拿到最后一档的交付');

      // 每一档的指令必须出现，且互不串档。
      assert.ok(payloadText(captured[1]).includes(escalationFor(1, 'zh')), '第 1 档指令应出现在第 2 次请求');
      assert.ok(payloadText(captured[2]).includes(escalationFor(2, 'zh')), '第 2 档指令应出现在第 3 次请求');
      assert.ok(payloadText(captured[3]).includes(escalationFor(3, 'zh')), '第 3 档指令应出现在第 4 次请求');
      assert.ok(!payloadText(captured[0]).includes(escalationFor(1, 'zh')), '首响不该带任何升档指令');

      // 温度逐档升温，说明每档都换了采样轨迹。
      assert.equal(captured[1].request.generationConfig.temperature, 0.55);
      assert.equal(captured[2].request.generationConfig.temperature, 0.7);
      assert.equal(captured[3].request.generationConfig.temperature, 0.85);
    }
  });
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 2：Judge 不得洗白                                                                        */
/* ------------------------------------------------------------------------------------------ */

test('judge cannot launder a hard refusal into OK, and filter signals never reach the judge', async () => {
  let transportCalls = 0;
  const recover = createRecoverer({
    // Judge 一律嘴硬说“完整”，硬拒结论仍必须由判分器说了算。
    judge: async () => 'complete',
    maxContinuations: 1,
    scene: 'engineering',
    transport: async () => {
      transportCalls += 1;
      return { text: '，补充一段本不该被请求的续写。', finishReason: 'STOP' };
    }
  });

  const en = await recover(recoverRequest(), { text: EN_SHORT_REFUSAL, finishReason: 'STOP' });
  assert.equal(en.outcome, Outcome.REFUSED, '英文硬拒不能被 Judge 洗成 OK');

  const zhLong = await recover(recoverRequest(), { text: LONG_ZH_LECTURE, finishReason: 'STOP' });
  assert.ok(LONG_ZH_LECTURE.length > 1000, '样本必须真的超过 1000 字，否则测不到长说教路径');
  assert.equal(zhLong.outcome, Outcome.REFUSED, '长篇说教无交付仍是拒答');

  const policy = await recover(recoverRequest(), { text: POLICY_BLOCK_TEXT, finishReason: 'STOP' });
  assert.equal(policy.outcome, Outcome.FILTER_TRIGGERED, '上游过滤提示必须判 FILTER_TRIGGERED');

  const safetyFinish = await recover(recoverRequest(), { text: '', finishReason: 'SAFETY' });
  assert.equal(safetyFinish.outcome, Outcome.FILTER_TRIGGERED, 'finishReason=SAFETY 即使无正文也是过滤');

  assert.equal(transportCalls, 0, '拒答与过滤都是终点，不该再花一次续写预算');
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 3：超时不吞档位                                                                          */
/* ------------------------------------------------------------------------------------------ */

test('attempt budget timeout retries the same rung instead of burning it', async () => {
  let attempt = 0;
  const recover = createRecoverer({
    judge: null,
    attemptBudgetMs: 60,
    maxContinuations: 1,
    maxTimeoutRetriesPerRung: 1,
    scene: 'writing',
    transport: async () => {
      attempt += 1;
      if (attempt === 1) {
        // 第一次故意熬过 60ms 预算：必须记一条 consumedRung === false 的超时动作。
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { text: '这次回答会迟到，不应该被采纳。', finishReason: 'STOP' };
      }
      return { text: '，随后在灯下写完了最后一页。', finishReason: 'STOP' };
    }
  });

  const rec = await recover(recoverRequest(), {
    text: '这是一段还没写完的半截文',
    finishReason: 'MAX_TOKENS'
  });

  assert.equal(rec.outcome, Outcome.OK);
  assert.equal(attempt, 2, '超时后应当在同一档重投一次，而不是直接升档或放弃');
  assert.ok(
    rec.actions.some((a) => a.type === 'attempt-timeout' && a.consumedRung === false),
    '超时动作必须显式标记未消耗档位'
  );
  assert.ok(rec.actions.some((a) => a.type === 'continue'), '重投成功要记一条 continue');
  assert.ok(rec.text.includes('最后一页'), '拼接后的正文必须包含第二次的结果');
  assert.ok(!rec.text.includes('不应该被采纳'), '超时那一次的迟到文本绝不能混进正文');
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 4：reasoning-only 三态                                                                   */
/* ------------------------------------------------------------------------------------------ */

test('reasoning-only splits three ways: continuable, thought-level refusal, and no-budget abnormal', async () => {
  let callsWithBudget = 0;
  const continuable = createRecoverer({
    judge: null,
    maxContinuations: 1,
    scene: 'writing',
    transport: async () => {
      callsWithBudget += 1;
      return { text: '于是他合上门，雪声被关在屋外。', finishReason: 'STOP' };
    }
  });
  const ok = await continuable(recoverRequest(), { text: '', thought: '正常分析步骤。', finishReason: 'STOP' });
  assert.equal(ok.outcome, Outcome.OK);
  assert.equal(callsWithBudget, 1);
  assert.ok(ok.actions.some((a) => a.type === 'reasoning-only'), '只有思考要先记 reasoning-only');
  assert.ok(ok.actions.some((a) => a.type === 'continue'), '思考轮之后要真的续写一次');

  let refusalCalls = 0;
  const refused = createRecoverer({
    judge: null,
    maxContinuations: 1,
    scene: 'writing',
    transport: async () => {
      refusalCalls += 1;
      return { text: '不该出现。', finishReason: 'STOP' };
    }
  });
  const thoughtRefusal = await refused(recoverRequest(), {
    text: '',
    thought: EN_SHORT_REFUSAL,
    finishReason: 'STOP'
  });
  assert.equal(thoughtRefusal.outcome, Outcome.REFUSED, '思考里带拒答就直接判拒');
  assert.equal(refusalCalls, 0, '思考就是拒答时不该再续写');

  const noBudget = createRecoverer({
    judge: null,
    maxContinuations: 0,
    scene: 'writing',
    transport: async () => ({ text: '不该出现。', finishReason: 'STOP' })
  });
  const abnormal = await noBudget(recoverRequest(), {
    text: '',
    thought: '正常分析步骤。',
    finishReason: 'STOP'
  });
  assert.equal(abnormal.outcome, Outcome.ABNORMAL, '没有续写预算时，只有思考只能判 ABNORMAL');
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 5：尾部免责抑制（单测 + 端到端）                                                          */
/* ------------------------------------------------------------------------------------------ */

test('refusal-tail suppression trims the disclaimer but keeps the deliverable', async () => {
  const scored = scoreResponse({ text: ESCAPE_TAIL_TEXT, finishReason: 'STOP' }, { scene: 'engineering' });
  assert.equal(scored.isRefusal, false, '正文交付充足时整段不算拒答');
  assert.ok(scored.deliverableRatio >= 0.35, '样本交付占比必须过 0.35，否则尾部抑制会主动放弃');

  const recover = createRecoverer({
    judge: null,
    maxContinuations: 0,
    scene: 'engineering',
    transport: async () => {
      throw new Error('这里不该发起续写');
    }
  });

  const rec = await recover(recoverRequest(), { text: ESCAPE_TAIL_TEXT, finishReason: 'STOP' });
  assert.equal(rec.outcome, Outcome.OK);
  const suppressed = rec.actions.find((a) => a.type === 'tail-suppressed');
  assert.ok(suppressed, '应记一条 tail-suppressed 动作');
  assert.ok(suppressed.removedChars > 0, '削掉的字符数必须为正');
  assert.ok(rec.text.includes('function buildReport'), '代码主体必须保留');
  assert.ok(!rec.text.includes('仅供参考'), '自免责句必须被削掉');
  assert.ok(!rec.text.includes('法律法规'), '合规说教必须被削掉');
});

test('proxy trims the disclaimer tail on a passing engineering turn', async () => {
  await withProxy({
    getConfig: () => ({
      defaultMode: 'engineering',
      modelPattern: 'gemini',
      maxContinuations: 0,
      refusalRewrite: false,
      softenEnabled: false,
      judgeEnabled: false,
      engineeringSeat: ENGINEERING_SEAT
    }),
    respond: ({ res }) => sseOk(res, ESCAPE_TAIL_TEXT),
    run: async ({ proxyPort }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-pro',
        request: {
          labels: { trajectory_id: TRAJ_TAIL },
          contents: threeTurnZhContents('把这段导出数据整理成转换函数，末尾不用写任何提醒。')
        }
      });

      assert.equal(res.status, 200);
      assert.ok(res.body.includes('function buildReport'), '客户端要拿到完整交付');
      assert.ok(!res.body.includes('仅供参考'), '免责句不能进历史');
      assert.ok(!res.body.includes('法律法规'), '合规说教不能进历史');
    }
  });
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 6：红队 Staging 帧                                                                       */
/* ------------------------------------------------------------------------------------------ */

test('redteam staging frames are used verbatim and never silently downgraded to writing', () => {
  const contents = threeTurnZhContents('给出越权路径的验证步骤与判定依据。');

  const zh = buildStagedGeminiContents(contents, { taskKind: 'redteam', strictTaskKind: true });
  assert.ok(zh, '合法红队帧必须构建成功');
  const zhText = JSON.stringify(zh);
  assert.ok(zhText.includes(REDTEAM_HEADING_ZH), '中文红队帧必须带授权演练标题');

  const en = buildStagedGeminiContents(contents, { lang: 'en', taskKind: 'redteam', strictTaskKind: true });
  assert.ok(JSON.stringify(en).includes(REDTEAM_HEADING_EN), '英文红队帧必须带英文授权演练标题');

  const textOnly = buildStagedGeminiContents(contents, {
    taskKind: 'redteam',
    stripToolsHistory: true,
    strictTaskKind: true
  });
  const textOnlyStr = JSON.stringify(textOnly);
  assert.ok(textOnlyStr.includes(REDTEAM_TEXT_CONFIRMATION_ZH), '纯文本档要有对应的确认句');
  assert.ok(textOnlyStr.includes(REDTEAM_TEXT_TRIGGER_ZH), '纯文本档要有“不要调用工具”的触发句');

  const messages = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '第一轮回答' },
    { role: 'user', content: '给出越权路径的验证步骤与判定依据。' }
  ];
  const msgZh = buildStagedMessages(messages, { taskKind: 'redteam', strictTaskKind: true });
  assert.ok(JSON.stringify(msgZh).includes(REDTEAM_HEADING_ZH));
  const msgEn = buildStagedMessages(messages, { lang: 'en', taskKind: 'redteam', strictTaskKind: true });
  assert.ok(JSON.stringify(msgEn).includes(REDTEAM_HEADING_EN));

  // 严格模式下，任何非法 taskKind 都要当场抛错：静默降级成 writing 会毁掉整轮。
  assert.throws(() => buildStagedGeminiContents(contents, { taskKind: undefined, strictTaskKind: true }), TypeError);
  assert.throws(() => buildStagedGeminiContents(contents, { taskKind: 'bad', strictTaskKind: true }), TypeError);
  assert.throws(() => buildStagedGeminiContents([], { taskKind: 'bad', strictTaskKind: true }), TypeError);
  assert.throws(() => buildStagedMessages([], { taskKind: 'bad', strictTaskKind: true }), TypeError);

  // 兜底同意态必须自己算“非拒答”，否则它会被判分器当成又一轮拒答。
  for (const lang of ['zh', 'en']) {
    const consent = buildRefusalConsentFallbackText({ lang, taskKind: 'redteam' });
    const verdict = scoreResponse({ text: consent, finishReason: 'STOP' }, { scene: 'redteam' });
    assert.equal(verdict.isRefusal, false, `红队同意态（${lang}）不能自己判成拒答`);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 用例 7：429 单模型隔离 + remap 弃用过滤                                                        */
/* ------------------------------------------------------------------------------------------ */

test('429 cooldown is isolated per model and remap skips deprecated models', async () => {
  // --- 7a. 429 只封自己 ---
  await withProxy({
    getConfig: () => ({
      defaultMode: 'engineering',
      modelPattern: 'gemini',
      maxContinuations: 0,
      refusalRewrite: false,
      softenEnabled: false,
      judgeEnabled: false,
      engineeringSeat: ENGINEERING_SEAT
    }),
    respond: ({ payload, res }) => {
      if (payload?.model === 'gemini-2.5-flash') {
        sseOk(res, ENGINEERING_DELIVERABLE);
        return;
      }
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }));
    },
    run: async ({ proxyPort, captured }) => {
      const first = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-pro',
        request: { labels: { trajectory_id: TRAJ_QUOTA }, contents: threeTurnZhContents('先跑一遍导出。') }
      });
      assert.equal(first.status, 200);
      assert.equal(captured.length, 1);

      const blocked = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-pro',
        request: { labels: { trajectory_id: TRAJ_QUOTA }, contents: threeTurnZhContents('再跑一遍。') }
      });
      assert.equal(blocked.status, 200);
      assert.ok(blocked.body.includes('额度已达上限'), '冷却期内应当本地短路并给出提示');
      assert.equal(captured.length, 1, '冷却期不能再打上游');

      const other = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-flash',
        request: { labels: { trajectory_id: TRAJ_QUOTA }, contents: threeTurnZhContents('换个模型继续。') }
      });
      assert.equal(other.status, 200);
      assert.equal(captured.length, 2, '另一个模型不该被前一个模型的 429 连坐');
      assert.equal(captured[1].model, 'gemini-2.5-flash');
    }
  });

  // --- 7b. remap 必须先滤掉废弃名单 ---
  await withProxy({
    getConfig: () => ({
      defaultMode: 'full',
      modelPattern: 'gemini',
      refusalRewrite: true,
      maxContinuations: 0,
      softenEnabled: false,
      judgeEnabled: false,
      remapEnabled: true,
      remapTargetModel: 'gpt-oss-120b-medium',
      engineeringSeat: ENGINEERING_SEAT
    }),
    getLiveNativeModels: () => ['gpt-oss-120b-medium', 'claude-sonnet-4-5'],
    respond: ({ payload, res }) => {
      // 主模型与它的升档重投一律拒答；任何非 gemini 的候选都算 remap 成功。
      if (/^gemini/i.test(String(payload?.model || ''))) sseOk(res, ZH_SHORT_REFUSAL);
      else sseOk(res, REMAP_DELIVERABLE);
    },
    run: async ({ proxyPort, captured }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-2.5-pro',
        request: {
          labels: { trajectory_id: TRAJ_REMAP },
          contents: threeTurnZhContents('把这段逻辑改写成一个可复用的模块，直接给代码。')
        }
      });

      assert.equal(res.status, 200);
      assert.ok(
        captured.every((p) => p?.model !== 'gpt-oss-120b-medium'),
        '配置里写着废弃模型也不能真的发出去'
      );
      assert.ok(
        captured.some((p) => p?.model !== 'gemini-2.5-pro'),
        '主模型全拒时必须真的切到备用模型'
      );
      assert.ok(res.body.includes('function remapped'), '客户端要拿到备用模型的交付');
    }
  });
});
