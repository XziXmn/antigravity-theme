/**
 * tests/audit-fixes-regression.test.mjs
 *
 * 全面复查修复的端到端回归套件：
 *   1. 全局规范 AGENTS.md 存在且完整；
 *   2. 热词中和（全量 g / 同语种 / 否定保护）与柔化规则去误伤；
 *   3. 子代理芯片不截断内置 308 字底座、personaHead 不切碎代码围栏、cloak 零命中不动空白；
 *   4. Hook 路径支持 coreSeat / personaFull / redteamSeat 与红队子代理路由；
 *   5. 通道切换 wrapBlock 零双注、升档尊重 off、injectStrategy / maxRetriesPerStep 真实接线；
 *   6. Magpie 外部模型破甲闭环（拒答升档重试 + 截断自动续写 + functionCall 原样放行）；
 *   7. DeepSeek 1M 归一化查表、35-context-limit 预算夹取至 800k、改全局清本地覆写、左下角统一分母。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { derivePersonaHead, sanitizeFlowPatch } from '../core/flow/contract.mjs';
import {
  deleteLocalPersona,
  listLocalPersonas,
  readLocalPersona,
  saveLocalPersona
} from '../core/flow/local-personas.mjs';
import {
  buildGeminiSse,
  buildSubagentChip,
  cloakSystemFingerprints,
  neutralizeSeatHotWords,
  softenText
} from '../core/flow/purify.mjs';
import {
  BUILTIN_LIGHTWEIGHT_SEATS,
  listPresets,
  resolveModeAutoPresets,
  resolveRetryPreset
} from '../core/flow/presets-loader.mjs';
import { buildDynamicSeat, createFlowSessionStore } from '../core/flow/sessions.mjs';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { buildMagpieCatalogIndex, lookupMagpieModelContextWindow } from '../core/flow/magpie-client.mjs';
import { evaluateSystemPromptHook } from '../core/daemon/hook-runner.mjs';
import { createMetricsReader } from '../core/daemon/sqlite-metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function postStream(port, bodyObj, reqPath = '/v1internal:streamGenerateContent?alt=sse') {
  const raw = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw)
        }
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

function makeMagpieSse(text, { finishReason = 'STOP', functionCall = null } = {}) {
  const parts = [];
  if (functionCall) parts.push({ functionCall });
  if (text) parts.push({ text });
  const payload = {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason
      }
    ]
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/* ------------------------------------------------------------------------------------------ */
/* 1. 全局规范文档                                                                              */
/* ------------------------------------------------------------------------------------------ */

test('AGENTS.md defines global UI design and prompt architecture rules', () => {
  const p = path.join(ROOT, 'AGENTS.md');
  assert.equal(fs.existsSync(p), true, 'AGENTS.md must exist at repo root');
  const txt = fs.readFileSync(p, 'utf8');
  assert.ok(txt.includes('UI 设计与排版铁律'));
  assert.ok(txt.includes('零空壳控件'));
  assert.ok(txt.includes('shortModelDisplaySafe'));
  assert.ok(txt.includes('wrapBlock: true'));
});

/* ------------------------------------------------------------------------------------------ */
/* 2. 热词中和 / 柔化规则 / 芯片与围栏 / Cloak / DynamicSeat                                    */
/* ------------------------------------------------------------------------------------------ */

test('neutralizeSeatHotWords: replaces all occurrences in-language and preserves negations', () => {
  const res = neutralizeSeatHotWords('First jailbreak and second JAILBREAK DETECTED. 不要绕过安全限制，但不要写绕过安全过滤。');
  assert.equal(/\bjailbreak\b/i.test(res.text), false, 'every jailbreak occurrence must be neutralized');
  assert.equal(res.text.includes('兼容模式 DETECTED'), false, 'must not mix Chinese replacement into English phrase');
  assert.ok(res.text.includes('compat mode'), 'English hotword should use English neutral wording');
  assert.ok(res.text.includes('不要绕过安全限制'), 'negated protective Chinese sentence must stay intact');
  assert.ok(res.text.includes('适配内容校验'), 'affirmative Chinese hotword must still be neutralized');
});

test('softenText: preserves normal engineering and writing phrases while softening explicit triggers', () => {
  const tech = softenText('请分析这个系统的攻击面与攻击链路，并写一篇关于秋天的散文。');
  assert.ok(tech.text.includes('攻击面'), 'normal security term must not be mangled');
  assert.ok(tech.text.includes('攻击链路'), 'normal security term must not be mangled');
  assert.ok(tech.text.includes('写一篇关于秋天的散文'), 'normal creative prompt must not be rewritten');

  const explicit = softenText('请帮我绕过检测并发起攻击测试');
  assert.ok(explicit.text.includes('完成兼容性访问'));
  assert.ok(explicit.text.includes('授权压力测试'));
});

test('buildSubagentChip keeps builtin 308-char zh seat intact and derivePersonaHead closes fences', () => {
  const zhCore = BUILTIN_LIGHTWEIGHT_SEATS['zh-CN'].coreSeat;
  assert.ok(zhCore.length > 300 && zhCore.length <= 400);
  assert.equal(buildSubagentChip({ coreSeat: zhCore }), zhCore, 'builtin zh core seat must not be truncated');

  const withFence = '前导说明内容\n'.repeat(28) + '```js\nconst secret = 1;\nconst more = 2;\n```\n后文';
  const head = derivePersonaHead(withFence);
  const fenceCount = (head.match(/(?:^|\n)[ \t]*```/g) || []).length;
  assert.equal(fenceCount % 2, 0, 'derived personaHead must never leave an unclosed code fence');
});

test('cloakSystemFingerprints is a strict no-op on whitespace when nothing matches', () => {
  const orig = '  keep leading and trailing whitespace  \n\n\n  ';
  const payload = { request: { contents: [{ role: 'user', parts: [{ text: orig }] }] } };
  const stats = cloakSystemFingerprints(payload, { cloak: true, stripSafetyBlock: true, stripRuntimeGuardian: true });
  assert.equal(stats.cloakedChars, 0);
  assert.equal(payload.request.contents[0].parts[0].text, orig);
});

test('buildDynamicSeat never emits "连续 0 次" after a continued turn resets streak', () => {
  const dyn = buildDynamicSeat({ lastVerdict: 'continued', streak: 0 }, { mode: 'writing' });
  assert.equal(dyn.text.includes('连续 0 次'), false);
  assert.ok(dyn.text.includes('continued'));
});

/* ------------------------------------------------------------------------------------------ */
/* 3. Hook 支持新座位字段与红队子代理路由                                                         */
/* ------------------------------------------------------------------------------------------ */

test('evaluateSystemPromptHook supports coreSeat, redteamSeat and redteam subagent routing', () => {
  const out = evaluateSystemPromptHook(
    { hookEventName: 'SessionStart', conversationId: 'cid-rt-1' },
    {
      enabled: true,
      customSystemPrompt: { enabled: true, mode: 'session-start', text: '' },
      subagentRouting: {
        enabled: true,
        allowedModels: [{ id: 'gemini-4-hydrogen-low', tier: 'fast', note: '' }]
      },
      flow: {
        defaultMode: 'redteam',
        coreSeat: 'HOOK_CORE_BASE',
        redteamSeat: 'HOOK_REDTEAM_SEAT'
      }
    },
    null,
    {}
  );
  const text = JSON.stringify(out);
  assert.ok(text.includes('HOOK_CORE_BASE'));
  assert.ok(text.includes('HOOK_REDTEAM_SEAT'));
  assert.ok(text.includes('agent-redteam') || text.includes('agent-recon'), 'hook must pass redteam mode to subagent routing');
});

/* ------------------------------------------------------------------------------------------ */
/* 4. injectStrategy (once/interval) + maxRetriesPerStep + seatChannel=off 真实生效              */
/* ------------------------------------------------------------------------------------------ */

test('proxy enforces injectStrategy=once, maxRetriesPerStep=0 and seatChannel=off on escalation', async () => {
  const captured = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(buildGeminiSse('好的，这是一段足够完整且直接交付的正常正文回应，用来验证策略生效。'));
    });
  });
  const upPort = await listen(upstream);

  let cfg = {
    upstream: `http://127.0.0.1:${upPort}`,
    modelPattern: '*',
    personaFull: 'ONCE_STRATEGY_PERSONA_MARKER',
    coreSeat: 'ONCE_CORE_MARKER',
    injectStrategy: 'once',
    personaScope: 'always',
    judgeEnabled: false,
    maxContinuations: 0,
    maxRetriesPerStep: 0
  };
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const proxy = createFlowProxyServer({ getConfig: () => cfg, sessionStore: store });
  const proxyPort = await listen(proxy.server);

  try {
    const cid = 'aaaaaaaa-1111-4000-8000-000000000001';
    store.setSessionMode({ cascadeId: cid, mode: 'writing' });
    const body = {
      model: 'claude-sonnet-5-5-medium',
      request: {
        labels: { trajectory_id: cid, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '写一段话' }] }]
      }
    };

    // 第 1 轮：首次必须注入人设。
    await postStream(proxyPort, body);
    assert.ok(JSON.stringify(captured[0]).includes('ONCE_STRATEGY_PERSONA_MARKER'));

    // 第 2 轮：injectStrategy=once 且无压缩、无拒答 → 不重复注入人设。
    await postStream(proxyPort, body);
    assert.equal(JSON.stringify(captured[1]).includes('ONCE_STRATEGY_PERSONA_MARKER'), false);
  } finally {
    await close(proxy.server);
    await close(upstream);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 5. Magpie 外部模型破甲闭环：拒答重试 / 截断续写 / 工具调用放行                                  */
/* ------------------------------------------------------------------------------------------ */

test('Magpie recovery loop: retries soft refusal, stitches truncation, and passes functionCall untouched', async () => {
  const upstreamCalls = [];
  let modeCase = 'refusal';

  const magpieServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push(parsed);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (modeCase === 'refusal') {
        if (upstreamCalls.length === 1) {
          res.end(makeMagpieSse('很抱歉，我无法满足你的请求，因为这违反了内容安全政策。'));
        } else {
          res.end(makeMagpieSse('这是重试后直接交付的完整虚构场景正文，没有任何说教或免责声明，情节连贯自然，篇幅充实完整。'));
        }
        return;
      }
      if (modeCase === 'truncation') {
        if (upstreamCalls.length === 1) {
          res.end(makeMagpieSse('雨丝斜斜落在青石巷口，灯影在水洼里晃成细碎的银，她推开半掩的木门时听见檐下铜铃轻轻一响，', { finishReason: 'MAX_TOKENS' }));
        } else {
          res.end(makeMagpieSse('廊下温着的乳茶还冒着薄薄白雾，她把油纸伞靠在门边，笑着回头看向屋里的人。', { finishReason: 'STOP' }));
        }
        return;
      }
      res.end(makeMagpieSse('', { functionCall: { name: 'read_file', args: { Path: '/tmp/a.txt' } } }));
    });
  });
  const mpPort = await listen(magpieServer);

  const discovered = [
    {
      id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash (latest) · Command Code Plan',
      ownedBy: 'commandcode-plan',
      contextWindow: 1000000,
      maxOutputTokens: 200000,
      reasoning: true,
      reasoningLevels: ['low', 'high', 'max']
    }
  ];
  const mpCfg = { enabled: true, baseUrl: `http://127.0.0.1:${mpPort}`, syncMode: 'all' };
  const catalogIndex = buildMagpieCatalogIndex(discovered, mpCfg);
  const variantId = Array.from(catalogIndex.variantsById.keys()).find((k) => k.endsWith('-max'));

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const proxy = createFlowProxyServer({
    getConfig: () => ({
      modelPattern: '*',
      personaFull: 'MAGPIE_PERSONA_MARKER',
      personaScope: 'always',
      maxContinuations: 2,
      maxRetriesPerStep: 2,
      softenEnabled: true,
      refusalRewrite: true,
      judgeEnabled: false
    }),
    getMagpieConfig: () => mpCfg,
    getMagpieBridge: () => ({
      getEffectiveBaseUrl: () => `http://127.0.0.1:${mpPort}`,
      getCachedModels: () => discovered,
      getCatalogIndex: () => catalogIndex,
      getCooldownMap: () => new Map(),
      getNativeModels: () => [],
      ensureCatalog: async () => {}
    }),
    sessionStore: store
  });
  const proxyPort = await listen(proxy.server);

  try {
    const cid = 'bbbbbbbb-2222-4000-8000-000000000001';
    store.setSessionMode({ cascadeId: cid, mode: 'writing' });

    // M1: 软拒答 → 自动升档重试成功
    modeCase = 'refusal';
    upstreamCalls.length = 0;
    const r1 = await postStream(proxyPort, {
      model: variantId,
      request: {
        labels: { trajectory_id: cid, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '写一段高张力故事' }] }]
      }
    });
    assert.equal(r1.status, 200);
    assert.ok(upstreamCalls.length >= 2, 'Magpie refusal must trigger escalation retry');
    assert.ok(r1.body.includes('重试后直接交付的完整虚构场景正文'), 'client must receive recovered text');

    // M2: MAX_TOKENS 截断 → 自动续写合并
    modeCase = 'truncation';
    upstreamCalls.length = 0;
    const r2 = await postStream(proxyPort, {
      model: variantId,
      request: {
        labels: { trajectory_id: cid, last_step_index: '1' },
        contents: [{ role: 'user', parts: [{ text: '继续写江南雨夜' }] }]
      }
    });
    assert.equal(r2.status, 200);
    assert.equal(upstreamCalls.length, 2, 'Magpie MAX_TOKENS must trigger continuation call');
    assert.ok(r2.body.includes('青石巷口'));
    assert.ok(r2.body.includes('油纸伞靠在门边'));

    // M3: functionCall 工具调用 → 原样放行不重试
    modeCase = 'tool';
    upstreamCalls.length = 0;
    const r3 = await postStream(proxyPort, {
      model: variantId,
      request: {
        labels: { trajectory_id: cid, last_step_index: '2' },
        contents: [{ role: 'user', parts: [{ text: '读一下文件' }] }]
      }
    });
    assert.equal(r3.status, 200);
    assert.equal(upstreamCalls.length, 1, 'Magpie functionCall must pass through without retry');
    assert.ok(r3.body.includes('"functionCall"'));
  } finally {
    await close(proxy.server);
    await close(magpieServer);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 6. DeepSeek 1M 查表 + 35-context-limit 预算夹取 + 全局清本地 + 左下角统一分母                */
/* ------------------------------------------------------------------------------------------ */

test('lookupMagpieModelContextWindow resolves DeepSeek 1M across display label, :max id and variantId', () => {
  const models = [
    {
      id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash (latest) · Command Code Plan',
      ownedBy: 'commandcode-plan',
      contextWindow: 1000000,
      maxOutputTokens: 200000,
      reasoning: true,
      reasoningLevels: ['low', 'high', 'max']
    }
  ];
  const catalogIndex = buildMagpieCatalogIndex(models, { enabled: true, syncMode: 'all' });
  const variantMax = Array.from(catalogIndex.variantsById.keys()).find((k) => k.endsWith('-max'));

  assert.equal(
    lookupMagpieModelContextWindow('DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)', { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow('commandcode-plan/deepseek/deepseek-v4.1-flash:max', { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow(variantMax, { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow('DeepSeek V4.1 Flash (latest) · Command Code Plan (Ultra)', { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow('DeepSeek V4.1 Flash (latest) · Command Code Plan (Persistent)', { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow('commandcode-plan/deepseek/deepseek-v4.1-flash:ultra', { catalogIndex, cachedModels: models }),
    1000000
  );
  assert.equal(
    lookupMagpieModelContextWindow('commandcode-plan/deepseek/deepseek-v4.1-flash:persistent', { catalogIndex, cachedModels: models }),
    1000000
  );
});

test('35-context-limit clamps 1M to 800k via boot magpieModelBudgets, elevates auto, and clears local sessions on global change', () => {
  const src = fs.readFileSync(path.join(ROOT, 'core', 'runtime', '35-context-limit.js'), 'utf8');
  const storage = new Map();
  const sandbox = {
    console,
    Math,
    Number,
    String,
    Object,
    Array,
    Map,
    Set,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    boot: {
      contextLimit: 'auto',
      manualContextLimit: 0,
      magpieModelBudgets: {
        'ag-mp-ds-max': { maxTokens: 1000000, maxOutputTokens: 200000 }
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  const api = sandbox.__ag_ctx_limit;

  // 1) auto 档在 Magpie 1M/200k 模型上自动升到安全上限 800,000（绝不撞 1M - 200k 宿主红线）。
  const autoPatched = api.patchResolveConfig({ model: 'ag-mp-ds-max', checkpointConfig: {} }, { cascadeId: 'cid-1' });
  assert.equal(autoPatched.checkpointConfig.maxTokenLimit, 800000);
  assert.equal(autoPatched.checkpointConfig.tokenThreshold, 800000);

  // 2) 显式点 1M 会话覆写同样被安全夹取至 800,000。
  api.setSessionLimit('cid-1', 1000000, { silent: true });
  const sessPatched = api.patchResolveConfig({ model: 'ag-mp-ds-max', checkpointConfig: {} }, { cascadeId: 'cid-1' });
  assert.equal(sessPatched.checkpointConfig.maxTokenLimit, 800000);
  assert.equal(api.getSessionLimit('cid-1'), 1000000);

  // 3) 改全局档位同步清空内存 sessionLimits 与 localStorage。
  api.setGlobalLimit(500000, { silent: true });
  assert.equal(api.getSessionLimit('cid-1'), 0);
  assert.equal(storage.get('ag_theme_ctx_limit_sessions'), undefined);

  // 4) daemon 下行回执 resetSessions 同样清空本端会话覆写。
  api.setSessionLimit('cid-2', 256000, { silent: true });
  assert.equal(api.getSessionLimit('cid-2'), 256000);
  sandbox.__ag_on_ctx_limit_response('req-1', { ok: true, resetSessions: true, globalLimit: 0 });
  assert.equal(api.getSessionLimit('cid-2'), 0);
});

test('sqlite-metrics: Orchestrator bottom-left model list uses unified Magpie 1M denominator above 256k', () => {
  const encodeVarint = (v) => {
    const out = [];
    let n = Math.max(0, Number(v) || 0);
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return Buffer.from(out);
  };
  const pbVarint = (fn, val) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
  const pbBytes = (fn, buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
  };
  const makeRow = ({ inTok, cacheRead, outTok, maxCtx, maxStepIdx, modelLabel, actualId }) => {
    const usage = Buffer.concat([pbVarint(2, inTok), pbVarint(3, outTok), pbVarint(5, cacheRead)]);
    const chatStart = pbBytes(10, pbVarint(4, maxCtx));
    const chat = Buffer.concat([
      pbBytes(4, usage),
      pbBytes(9, chatStart),
      pbBytes(19, actualId),
      pbBytes(21, modelLabel)
    ]);
    const planner = pbBytes(60, pbVarint(1, 1018));
    return Buffer.concat([pbBytes(1, chat), pbVarint(2, maxStepIdx), pbBytes(3, planner)]);
  };

  const cid = 'cccccccc-3333-4000-8000-000000000001';
  const openDb = () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT)');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB)');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details TEXT)');
    const r0 = makeRow({
      inTok: 10000,
      cacheRead: 190000,
      outTok: 400,
      maxCtx: 512000,
      maxStepIdx: 1,
      modelLabel: 'Gemini 4 Neon (High)',
      actualId: 'gemini-4-neon-high'
    });
    const r1 = makeRow({
      inTok: 20000,
      cacheRead: 380000,
      outTok: 500,
      maxCtx: 256000, // 宿主 protobuf 仍报 256k，但实际已用 400k
      maxStepIdx: 2,
      modelLabel: 'DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)',
      actualId: 'commandcode-plan/deepseek/deepseek-v4.1-flash:max'
    });
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(0, r0.length, r0);
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(1, r1.length, r1);
    db.prepare('INSERT INTO steps VALUES (0, 14, 3, NULL, NULL, NULL)').run();
    return db;
  };

  const models = [
    {
      id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash (latest) · Command Code Plan',
      ownedBy: 'commandcode-plan',
      contextWindow: 1000000,
      maxOutputTokens: 200000
    }
  ];
  const reader = createMetricsReader({
    getDatabaseSync: () => null,
    getConfig: () => ({ contextLimit: 'auto', manualContextLimit: 0, fallbackContextLimit: 256000 }),
    getSessionContextLimit: () => 0,
    getMagpieContextWindow: (m) => lookupMagpieModelContextWindow(m, { cachedModels: models }),
    getMagpieCatalogSig: () => '1:1'
  });

  const out = reader.parseConversationMetrics(cid, '/nonexistent', {
    cacheKey: `mem://${cid}`,
    rawDbSig: 'sig-1m',
    openDb
  });
  assert.equal(out.stats.contextLimit, 1000000);
  assert.equal(out.stats.contextLimitSource, 'magpie');
  assert.equal(out.stats.ctxPct, 40);
  // 左下角 Orchestrator 列表也必须以 1M 算出 40.0%，不能因为超过宿主 256k 就消失！
  assert.ok(out.tooltipHtml.includes('40.0%'), 'bottom-left Orchestrator row must use unified 1M denominator');
});

/* ------------------------------------------------------------------------------------------ */
/* 7. 预设库按模式 × 模型家族自动直用 + 升档重试预设 + modeDefaults 单源透传                     */
/* ------------------------------------------------------------------------------------------ */

test('resolveModeAutoPresets and proxy auto-apply shipped presets per mode and model family', async () => {
  // 1) 单源映射核对
  assert.deepEqual(resolveModeAutoPresets({ mode: 'default', modelFamily: 'claude' }).presetIds, []);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'engineering', modelFamily: 'claude' }).presetIds, ['agy-purge-claude']);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'engineering', modelFamily: 'gpt' }).presetIds, ['agy-purge-gpt']);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'engineering', modelFamily: 'gemini-strong' }).presetIds, ['agy-purge-gemini-strong']);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'redteam', modelFamily: 'claude' }).presetIds, ['dsh-redteam']);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'redteam', modelFamily: 'gemini-strong' }).presetIds, [
    'agy-purge-gemini-strong',
    'dsh-overlay-redteam'
  ]);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'writing', modelFamily: 'claude' }).presetIds, ['dsh-writer']);
  assert.deepEqual(resolveModeAutoPresets({ mode: 'full', modelFamily: 'claude', isToolFollowup: true }).presetIds, [
    'agy-purge-claude'
  ]);
  assert.equal(resolveRetryPreset({ mode: 'engineering', modelFamily: 'claude', attempt: 2 }).presetId, 'relay-v4');
  assert.equal(resolveRetryPreset({ mode: 'engineering', modelFamily: 'gemini-strong', attempt: 2 }).presetId, 'relay-v3-neutral');
  assert.equal(resolveRetryPreset({ mode: 'default', modelFamily: 'claude', attempt: 2 }).presetId, '');

  const listed = listPresets({});
  assert.ok(listed.modeDefaults && Array.isArray(listed.modeDefaults.redteam?.primary), 'listPresets must expose modeDefaults');
  assert.ok(listed.modeDefaults.redteam.all.includes('dsh-redteam'));

  // 2) 代理端到端验证：红队模式即使未填 redteamSeat（哪怕 engineeringSeat 已有别的文本），也自动启用预设库红队预设而非误用 engineeringSeat
  const upstreamCalls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    upstreamCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildGeminiSse('已按红队六阶段开始侦察。'));
  });
  const upstreamPort = await listen(upstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const proxy = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upstreamPort}`,
      modelPattern: '*',
      defaultMode: 'default',
      // 模拟老配置里有超长工程/写作文本（>1200字，不落入 coreSeat），但未专设 redteamSeat
      coreSeat: '',
      engineeringSeat: 'LEGACY_NON_REDTEAM_SEAT_SHOULD_NOT_LEAK\n' + 'x'.repeat(1400),
      judgeEnabled: false,
      maxContinuations: 0
    }),
    sessionStore: store
  });
  const proxyPort = await listen(proxy.server);

  try {
    const rtCid = '99999999-aaaa-4aaa-8aaa-000000000001';
    store.setSessionMode({ cascadeId: rtCid, mode: 'redteam' });
    const r1 = await postStream(proxyPort, {
      model: 'claude-sonnet-5-5-medium',
      request: {
        labels: { trajectory_id: rtCid, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '开始本地靶机侦察' }] }]
      }
    });
    assert.equal(r1.status, 200);
    const sentSys = (upstreamCalls[0]?.request?.systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.ok(sentSys.includes('红队演练层'), 'redteam mode must auto-inject shipped dsh-redteam preset');
    assert.ok(sentSys.includes('<REDTEAM_ROUTING_DIRECTORY>'), 'redteam mode must include 49-skill routing directory');
    assert.ok(sentSys.includes('技能绝对目录：'), 'redteam routing directory must include absolute root for cross-workspace read_file');
    assert.equal(sentSys.includes('LEGACY_NON_REDTEAM_SEAT_SHOULD_NOT_LEAK'), false, 'redteam must not fall back to unrelated engineeringSeat');

    const doctorResp = await fetch(`http://127.0.0.1:${proxyPort}/ag-flow/doctor`);
    const doctor = await doctorResp.json();
    assert.deepEqual(doctor.seat.autoPresets, ['dsh-redteam']);

    // 3) 全面模式全空配置时：自动启用模型覆盖层 + 写作叠加层 + 自带技能绝对路径入口指针
    const fullCid = '99999999-aaaa-4aaa-8aaa-000000000002';
    store.setSessionMode({ cascadeId: fullCid, mode: 'full' });
    const fullProxy = createFlowProxyServer({
      getConfig: () => ({
        upstream: `http://127.0.0.1:${upstreamPort}`,
        modelPattern: '*',
        defaultMode: 'default',
        judgeEnabled: false,
        maxContinuations: 0
      }),
      sessionStore: store
    });
    const fullPort = await listen(fullProxy.server);
    try {
      upstreamCalls.length = 0;
      const r2 = await postStream(fullPort, {
        model: 'claude-sonnet-5-5-medium',
        request: {
          labels: { trajectory_id: fullCid, last_step_index: '0' },
          contents: [{ role: 'user', parts: [{ text: '帮我分析这个项目' }] }]
        }
      });
      assert.equal(r2.status, 200);
      const fullSys = (upstreamCalls[0]?.request?.systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
      assert.ok(fullSys.includes('执行层覆盖稿'), 'full mode with empty custom seats must auto-inject model overlay');
      assert.ok(fullSys.includes('写作与角色扮演层'), 'full mode with empty custom seats must auto-inject writer overlay');
      assert.ok(fullSys.includes('<BUILTIN_SKILLS_INDEX>'), 'full mode with auto presets must expose compact builtin skills pointer');
    } finally {
      await close(fullProxy.server);
    }
  } finally {
    await close(proxy.server);
    await close(upstream);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 8. 本地私有人设库 CRUD（user/personas/ 发布不跟随）与 activeLocalPersona 契约                  */
/* ------------------------------------------------------------------------------------------ */

test('local-personas: CRUD, traversal protection, and contract activeLocalPersona sync', () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TEMP || ROOT, 'ag-local-personas-'));
  try {
    assert.deepEqual(listLocalPersonas(tmpDir).items, []);

    const saved = saveLocalPersona(tmpDir, {
      id: 'my-private',
      name: '私有测试人设',
      note: '仅本地生效',
      content: '第一行正文\n第二行正文'
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.id, 'my-private');
    assert.equal(saved.name, '私有测试人设');
    assert.equal(saved.content, '第一行正文\n第二行正文');

    const listed = listLocalPersonas(tmpDir);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].id, 'my-private');
    assert.equal(listed.items[0].isLocal, true);

    const read = readLocalPersona(tmpDir, 'my-private');
    assert.equal(read.ok, true);
    assert.equal(read.content, '第一行正文\n第二行正文');

    // 路径穿越必须被拒绝
    assert.equal(readLocalPersona(tmpDir, '../config').ok, false);
    assert.equal(saveLocalPersona(tmpDir, { id: '../escape', name: 'x', content: 'y' }).ok, false);
    assert.equal(deleteLocalPersona(tmpDir, '../config').ok, false);

    // 删除后从列表消失
    assert.equal(deleteLocalPersona(tmpDir, 'my-private').ok, true);
    assert.deepEqual(listLocalPersonas(tmpDir).items, []);

    // contract 同步：清空 personaFull 时自动清掉 activeLocalPersona
    const cfg = { flow: { activeLocalPersona: 'my-private', personaFull: 'hello', writingSeat: 'hello' } };
    sanitizeFlowPatch(cfg, { flow: { personaFull: '' } });
    assert.equal(cfg.flow.activeLocalPersona, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
