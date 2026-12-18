/**
 * tests/phase4-context-limit.test.mjs — 上下文窗口突破、原生压缩自愈、单写者互斥的回归测试。
 *
 * 覆盖 Phase 4 的六条链路：
 *   1. Magpie 令牌预算：`maxOutputTokens` 永远不得顶到窗口上限，否则上游会把输出预算当成输入预算；
 *   2. 渲染进程拦截层：只信任调用参数里的会话 id，绝不从 URL 推断，且补丁必须保留 jspb 原型；
 *   3. 遥测五级回退：会话 > 全局 > 目录 > 宿主上报 > 兜底，档位切换要能被渲染成按钮；
 *   4. 压缩自愈与 429 单模型隔离：压缩标记只活一轮；一个模型被限流不许拖累另一个；
 *   5. 单写者互斥：租约有效时 hook 让位，过期后自动恢复；同轮去重与跨轮放行都不许误伤；
 *   6. 配置补丁归一化：非法小值必须被丢掉，不能把 256K 的门槛写成 100。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from 'node:sqlite';

import {
  clampMagpieTokenBudget,
  createMagpieBridge,
  lookupMagpieModelContextWindow,
  magpieBaseKeyForModel
} from '../core/flow/magpie-client.mjs';
import { extractNativeOrchestratorMeta } from '../core/flow/plan-execute.mjs';
import { createLanguageServerClient } from '../core/daemon/ls-client.mjs';
import { loadMagpieModelBudgetsForBoot, sanitizeConfigPatch } from '../core/daemon/paths.mjs';
import { createMetricsReader, resolveContextLimitWithSource } from '../core/daemon/sqlite-metrics.mjs';
import { buildTurnSummaries, buildMetricsTooltipHtml, shortModelDisplaySafe } from '../core/daemon/telemetry-renderer.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { buildGeminiSse } from '../core/flow/purify.mjs';
import { evaluateSystemPromptHook } from '../core/daemon/hook-runner.mjs';
import {
  WRITER_LEASE_TTL_MS,
  claimWriterLease,
  describeWriterLease,
  isOtherWriterActive,
  readHookStateFileSafe,
  readWriterLease,
  releaseWriterLease,
  renewWriterLease
} from '../core/flow/prompt-writer-lock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTEXT_LIMIT_SRC = fs.readFileSync(path.join(HERE, '..', 'core', 'runtime', '35-context-limit.js'), 'utf8');

/* -------------------------------------------------------------------------------------------- */
/* 1. Magpie 令牌预算与目录查询                                                                   */
/* -------------------------------------------------------------------------------------------- */

test('magpie token budget: output budget never eats the whole window', () => {
  // 回归根因：上游把 256000 同时当窗口和输出上限，输入预算被压到 0，请求必然被拒。
  const both = clampMagpieTokenBudget({ contextWindow: 256000, maxOutputTokens: 256000 });
  assert.equal(both.contextWindow, 256000);
  assert.equal(both.maxOutputTokens, 64000);
  assert.ok(both.maxOutputTokens < both.contextWindow);

  // 四分之一的硬上限：大窗口也只放 65536 出去。
  assert.deepEqual(clampMagpieTokenBudget({ contextWindow: 500000 }), { contextWindow: 500000, maxOutputTokens: 65536 });

  // 小窗口走 1024 的下限，且仍低于窗口本身。
  const tiny = clampMagpieTokenBudget({ contextWindow: 2000 });
  assert.deepEqual(tiny, { contextWindow: 2000, maxOutputTokens: 1024 });

  // 缺参数时按 200000 兜底，输出取四分之一。
  assert.deepEqual(clampMagpieTokenBudget({}), { contextWindow: 200000, maxOutputTokens: 50000 });
});

test('magpie model window: override beats catalogue, catalogue beats cached list', () => {
  const variantsById = new Map([
    [
      'claude-sonnet-4.5',
      { variantId: 'ag-mp-1', placeholder: 'MODEL_PLACEHOLDER_M1', model: 'claude-sonnet-4.5', contextWindow: 1000000 }
    ]
  ]);
  assert.equal(lookupMagpieModelContextWindow('claude-sonnet-4.5', { catalogIndex: { variantsById } }), 1000000);
  assert.equal(
    lookupMagpieModelContextWindow('claude-sonnet-4.5', {
      catalogIndex: { variantsById },
      magpieCfg: { modelContextOverrides: { 'ag-mp-1': 900000 } }
    }),
    900000
  );
  assert.equal(
    lookupMagpieModelContextWindow('claude-sonnet-4.5', { magpieCfg: { modelContextOverrides: { 'claude-sonnet-4.5': 500000 } } }),
    500000
  );

  // 目录里只有上游 id 时按 name / displayName / ownedBy:id 三种拼法大小写不敏感匹配。
  const allModelsById = new Map([
    ['k1', { id: 'Gemini-Pro', displayName: 'Gemini Pro', ownedBy: 'google', contextWindow: 2000000 }]
  ]);
  assert.equal(lookupMagpieModelContextWindow('gemini-pro', { catalogIndex: { allModelsById } }), 2000000);
  assert.equal(lookupMagpieModelContextWindow('google/Gemini-Pro', { catalogIndex: { allModelsById } }), 2000000);

  assert.equal(lookupMagpieModelContextWindow('GPT-X', { cachedModels: [{ id: 'gpt-x', contextWindow: 400000 }] }), 400000);

  assert.equal(lookupMagpieModelContextWindow('nope', { catalogIndex: { variantsById } }), 0);
  assert.equal(lookupMagpieModelContextWindow('', {}), 0);
  assert.equal(lookupMagpieModelContextWindow(null, {}), 0);
});

/* -------------------------------------------------------------------------------------------- */
/* 2. 渲染进程上下文拦截模块                                                                      */
/* -------------------------------------------------------------------------------------------- */

/**
 * 把 runtime 片段载进 vm。
 *
 * 沙箱故意不提供 `addEventListener`：该模块只在存在监听接口时才起轮询定时器，缺了它单测
 * 就能完全同步地跑完，不会有句柄泄漏。
 */
function loadContextLimitModule({ boot = undefined, storage = new Map(), location = undefined, doc = undefined } = {}) {
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };
  const win = { localStorage };
  if (location) win.location = location;
  if (doc) win.document = doc;
  const sandbox = { window: win, localStorage, console, boot };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CONTEXT_LIMIT_SRC, ctx, { filename: '35-context-limit.js' });
  return { api: win.__ag_ctx_limit, storage };
}

test('context limit module: only the four offered tiers are valid', () => {
  const { api } = loadContextLimitModule();
  for (const v of [0, 256000, 500000, 1000000]) assert.equal(api.isValidContextLimit(v), true, `${v} should be valid`);
  for (const v of [100, -1, 1, 'abc', undefined]) assert.equal(api.isValidContextLimit(v), false, `${String(v)} should be rejected`);
  // null 会被 Number() 折成 0，而 0 就是「跟随自动档」，所以这里必须算合法。
  assert.equal(api.isValidContextLimit(null), true);
});

test('context limit module: conversation ids are trimmed and length-capped', () => {
  const { api } = loadContextLimitModule();
  assert.equal(api.cleanCascadeId('  abc  '), 'abc');
  assert.equal(api.cleanCascadeId('x'.repeat(128)), 'x'.repeat(128));
  assert.equal(api.cleanCascadeId('x'.repeat(129)), '');
  assert.equal(api.cleanCascadeId(null), '');
  assert.equal(api.cleanCascadeId(undefined), '');
  assert.equal(api.cleanCascadeId('   '), '');
});

test('context limit module: id comes from arguments only, never from the route', () => {
  // 路由 /c/<id> 是当前聚焦的标签页，侧边提问、后台草稿共用同一个地址，从那里推断必然串号。
  const { api } = loadContextLimitModule({ location: { pathname: '/c/wrong-id' } });
  assert.equal(api.extractExplicitCascadeId({}), '');
  assert.equal(api.extractExplicitCascadeId({ cascadeId: 'a' }), 'a');
  assert.equal(api.extractExplicitCascadeId({ conversationId: 'b' }), 'b');
  assert.equal(api.extractExplicitCascadeId({ trajectoryId: 'c' }), 'c');
  assert.equal(api.extractExplicitCascadeId({ cascadeConfig: { cascadeId: 'd' } }), 'd');
  assert.equal(api.extractExplicitCascadeId({ config: { trajectoryId: 'e' } }), 'e');
  assert.equal(api.extractExplicitCascadeId({ cascadeId: '   ' }), '');
  assert.equal(api.extractExplicitCascadeId(null), '');
});

test('context limit module: the /compact commit is left alone', () => {
  const { api } = loadContextLimitModule();
  assert.equal(api.isAutoCommitRequest({ isAutoCommit: true }), true);
  assert.equal(api.isAutoCommitRequest({ autoCommit: true }), true);
  assert.equal(api.isAutoCommitRequest({ kind: 'compact' }), true);
  assert.equal(api.isAutoCommitRequest({ requestKind: 'auto-commit' }), true);
  assert.equal(api.isAutoCommitRequest({ cascadeConfig: { isAutoCommit: true } }), true);
  assert.equal(api.isAutoCommitRequest({ kind: 'normal' }), false);
  assert.equal(api.isAutoCommitRequest({}), false);
  assert.equal(api.isAutoCommitRequest(null), false);
});

test('context limit module: a limit is clamped to the model budget only when the numbers are sane', () => {
  const { api } = loadContextLimitModule();
  assert.equal(api.clampLimitToModelBudget(500000, { maxTokens: 500000, maxOutputTokens: 65536 }, null), 434464);
  // 窗口与输出打成同一个数时无法反推输入预算，宁可不动也不要猜。
  assert.equal(api.clampLimitToModelBudget(500000, { maxTokens: 500000, maxOutputTokens: 500000 }, null), 500000);
  assert.equal(api.clampLimitToModelBudget(0, {}, null), 0);
});

const largeBudget = { maxTokens: 1000000, maxOutputTokens: 200000 };
const smallBudget = { maxTokens: 200000, maxOutputTokens: 56000 };

test('orchestrator: boot maps both placeholder names and numeric host enums', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const models = [
    { id: 'large', contextWindow: 1000000, maxOutputTokens: 200000 },
    { id: 'small', contextWindow: 200000, maxOutputTokens: 56000 }
  ];
  const slotMap = { [`${magpieBaseKeyForModel('large')}-max`]: 1018, [magpieBaseKeyForModel('small')]: 1024 };
  fs.writeFileSync(path.join(dir, 'magpie-catalog-cache.json'), JSON.stringify({ models, slotMap }));
  const budgets = loadMagpieModelBudgetsForBoot(dir, {});
  assert.deepEqual(budgets[2018], largeBudget);
  assert.deepEqual(budgets[2024], smallBudget);
  assert.deepEqual(budgets.MODEL_PLACEHOLDER_M1018, largeBudget);
});

test('orchestrator: numeric planner and placeholder aliases clamp the single-model window', () => {
  for (const [planModel, key] of [[2018, 'MODEL_PLACEHOLDER_M1018'], ['2018', 'MODEL_PLACEHOLDER_M1018'],
    ['MODEL_PLACEHOLDER_M1018', '2018'], ['Large (Max)', 'Large'], ['Large:high', 'Large'],
    ['MODEL_PLACEHOLDER_M537', '1537'], ['Large:persistent', 'Large'], ['Large (Persistent)', 'Large']]) {
    const { api } = loadContextLimitModule({ boot: { magpieModelBudgets: { [key]: largeBudget } } });
    const cfg = { plannerConfig: { planModel } };
    const patched = api.patchResolveConfig(cfg, {});
    assert.equal(patched.checkpointConfig?.maxTokenLimit, 800000, String(planModel));
    assert.equal(patched.checkpointConfig.tokenThreshold, 800000);
  }
});

test('orchestrator: zero execution enum is single-model and native numbers never expand to placeholders', () => {
  const { api } = loadContextLimitModule({ boot: { magpieModelBudgets: { 2018: largeBudget, MODEL_PLACEHOLDER_M537: smallBudget } } });
  const cfg = { plannerConfig: { planModel: 2018, planExecuteConfig: { executionModel: '0' } } };
  assert.equal(api.patchResolveConfig(cfg, {}).checkpointConfig?.maxTokenLimit, 800000);
  api.setGlobalLimit(500000, { silent: true });
  assert.equal(api.patchResolveConfig({ plannerConfig: { planModel: 1537 } }, {}).checkpointConfig.maxTokenLimit, 500000);
});

test('orchestrator: mixed native and catalogue models leave auto alone but constrain manual limits', () => {
  const { api } = loadContextLimitModule({ boot: { magpieModelBudgets: { 2024: smallBudget, 2018: largeBudget } } });
  const cfg = { plannerConfig: { planModel: 1535, planExecuteConfig: { executionModel: 2024 } } };
  assert.equal(api.patchResolveConfig(cfg, {}), cfg);
  const mixed = { ...largeBudget, plannerConfig: { planModel: 1535, planExecuteConfig: { executionModel: 2018 } } };
  assert.equal(api.patchResolveConfig(mixed, {}), mixed);
  api.setGlobalLimit(500000, { silent: true });
  assert.equal(api.patchResolveConfig(cfg, {}).checkpointConfig.maxTokenLimit, 144000);
});

test('orchestrator: both catalogue hits use the smallest safe input across models and direct fields', () => {
  const { api } = loadContextLimitModule({ boot: { magpieModelBudgets: {
    2018: largeBudget, 2024: smallBudget, 2025: { maxTokens: 900000, maxOutputTokens: 50000 },
    2026: { maxTokens: 300000, maxOutputTokens: 44000 }, 2027: { maxTokens: 500000, maxOutputTokens: 500000 }
  } } });
  const config = (executionModel) => ({ plannerConfig: { requestedModel: { model: '2018' }, planExecuteConfig: { executionModel } } });
  for (const id of [2026, 2027]) {
    const cfg = config(id);
    assert.equal(api.patchResolveConfig(cfg, {}), cfg);
  }
  const small = config(2024);
  assert.equal(api.patchResolveConfig(small, {}), small);
  assert.equal(api.patchResolveConfig(config(2025), {}).checkpointConfig?.maxTokenLimit, 800000);
  assert.equal(api.patchResolveConfig({ ...config(2025), ...smallBudget }, {}).checkpointConfig, undefined);
  api.setGlobalLimit(1000000, { silent: true });
  assert.equal(api.patchResolveConfig(small, {}).checkpointConfig.maxTokenLimit, 144000);
  assert.equal(api.patchResolveConfig({ ...config(2025), ...smallBudget }, {}).checkpointConfig.maxTokenLimit, 144000);
});

test('context limit module: patching keeps the jspb prototype and is idempotent', () => {
  const { api } = loadContextLimitModule();
  api.setSessionLimit('cid-1', 500000, { silent: true });

  const proto = { __marker: 1 };
  const cfg = Object.assign(Object.create(proto), { checkpointConfig: {} });
  const out = api.patchResolveConfig(cfg, { cascadeId: 'cid-1' });
  assert.equal(out.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(out.checkpointConfig.tokenThreshold, 500000);
  // 宿主用 jspb 序列化，丢掉原型就丢了 toJSON / serializeBinary。
  assert.equal(Object.getPrototypeOf(out), proto);
  assert.notEqual(out, cfg);

  // 已经写对了就返回原引用，避免每轮都产生新对象打断宿主的引用比较。
  assert.equal(api.patchResolveConfig(out, { cascadeId: 'cid-1' }), out);

  const cfgNoId = Object.assign(Object.create(proto), { checkpointConfig: {} });
  assert.equal(api.patchResolveConfig(cfgNoId, {}), cfgNoId);

  const cfgCommit = Object.assign(Object.create(proto), { checkpointConfig: {} });
  assert.equal(api.patchResolveConfig(cfgCommit, { cascadeId: 'cid-1', isAutoCommit: true }), cfgCommit);

  const cfgOther = Object.assign(Object.create(proto), { checkpointConfig: {} });
  assert.equal(api.patchResolveConfig(cfgOther, { cascadeId: 'cid-unknown' }), cfgOther);
});

test('context limit module: the send wrapper stamps the resolved window', () => {
  const { api } = loadContextLimitModule();
  api.setSessionLimit('cid-1', 500000, { silent: true });

  const calls = [];
  const service = {
    forkConversation() {},
    sendUserCascadeMessage(...args) {
      calls.push(args);
    }
  };

  // 宿主的 Service 挂在 FunctionComponent (tag 10) 的 context value 上。
  const node = {};
  node['__reactFiber$phase4'] = { tag: 5, return: { tag: 10, memoizedProps: { value: service }, return: null } };
  assert.equal(api.findSendServiceFrom(node), service);
  assert.equal(api.tryHookSendService(service), true);

  service.sendUserCascadeMessage({ cascadeId: 'cid-1', cascadeConfig: { checkpointConfig: {} } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].cascadeConfig.checkpointConfig.maxTokenLimit, 500000);

  api.restoreOriginalSend();
  service.sendUserCascadeMessage({ cascadeId: 'cid-1', cascadeConfig: { checkpointConfig: {} } });
  assert.equal(calls.length, 2);
  // 还原之后必须回到未打补丁的形态。
  assert.equal(calls[1][0].cascadeConfig.checkpointConfig.maxTokenLimit, undefined);
});

function makeMockProtoV2Host() {
  const checkpointSchema = {
    typeName: 'exa.cortex_pb.CheckpointConfig',
    fields: [
      { localName: 'tokenThreshold', defaultValue: 0 },
      { localName: 'maxTokenLimit', defaultValue: 0 },
      { localName: 'contextWindow', defaultValue: '' }
    ]
  };
  const plannerSchema = {
    typeName: 'exa.cortex_pb.CascadePlannerConfig',
    fields: [{ localName: 'planModel', defaultValue: 0 }]
  };
  const cascadeSchema = {
    typeName: 'exa.cortex_pb.CascadeConfig',
    fields: [
      { localName: 'plannerConfig', schema: plannerSchema },
      { localName: 'checkpointConfig', schema: checkpointSchema }
    ]
  };
  const requestSchema = {
    typeName: 'exa.cortex_pb.SendUserCascadeMessageRequest',
    fields: [
      { localName: 'cascadeId', defaultValue: '' },
      { localName: 'cascadeConfig', schema: cascadeSchema }
    ]
  };
  // 与宿主 @bufbuild/protobuf v2 的 create() 一致：带合法 $typeName 的对象原样复用，否则递归初始化默认值。
  const create = (schema, init) => {
    if (init && typeof init === 'object' && typeof init.$typeName === 'string') return init;
    const msg = { $typeName: schema.typeName };
    for (const f of schema.fields) {
      const v = init && init[f.localName];
      if (v === undefined) msg[f.localName] = f.schema ? undefined : f.defaultValue;
      else if (typeof v === 'object' && v !== null && f.schema) msg[f.localName] = create(f.schema, v);
      else msg[f.localName] = v;
    }
    return msg;
  };
  const assertFieldOwner = (msg, expectedTypeName, fieldName) => {
    if (!msg || msg.$typeName !== expectedTypeName) {
      throw new Error(`Cannot use field ${expectedTypeName}.${fieldName} with message ${msg ? msg.$typeName : msg}`);
    }
  };
  return { create, assertFieldOwner, requestSchema };
}

test('context limit module: protobuf-es v2 CascadeConfig without checkpointConfig defers child init to host create()', () => {
  const { api } = loadContextLimitModule();
  api.setSessionLimit('cid-v2', 500000, { silent: true });

  const planner = { $typeName: 'exa.cortex_pb.CascadePlannerConfig', planModel: 2018 };
  const config = {
    $typeName: 'exa.cortex_pb.CascadeConfig',
    cascadeId: 'cid-v2',
    plannerConfig: planner
  };

  const patched = api.patchResolveConfig(config, { cascadeId: 'cid-v2' });
  assert.notEqual(patched, config);
  assert.equal(patched.$typeName, undefined, 'cloned v2 CascadeConfig drops $typeName when checkpointConfig is synthesised');
  assert.equal(config.$typeName, 'exa.cortex_pb.CascadeConfig', 'original config keeps its $typeName');
  assert.equal(config.checkpointConfig, undefined, 'original config is not mutated');
  assert.equal(patched.plannerConfig, planner, 'already-valid child messages are reused by host create()');
  assert.equal(patched.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(patched.checkpointConfig.tokenThreshold, 500000);
  assert.equal(patched.checkpointConfig.$typeName, undefined, 'synthesised checkpointConfig is a plain init object');
  assert.equal(api.patchResolveConfig(patched, { cascadeId: 'cid-v2' }), patched, 'second pass is idempotent');

  // $typeName 挂在原型链上的 protobuf-es v2 对象也必须剥离干净。
  const protoConfig = Object.assign(Object.create({ $typeName: 'exa.cortex_pb.CascadeConfig' }), { cascadeId: 'cid-v2' });
  const patchedProto = api.patchResolveConfig(protoConfig, { cascadeId: 'cid-v2' });
  assert.equal(patchedProto.$typeName, undefined);
  assert.equal(patchedProto.checkpointConfig.maxTokenLimit, 500000);

  const { create, assertFieldOwner } = makeMockProtoV2Host();
  const message = create(
    {
      typeName: 'exa.cortex_pb.CascadeConfig',
      fields: [
        { localName: 'plannerConfig', schema: { typeName: 'exa.cortex_pb.CascadePlannerConfig', fields: [{ localName: 'planModel', defaultValue: 0 }] } },
        {
          localName: 'checkpointConfig',
          schema: {
            typeName: 'exa.cortex_pb.CheckpointConfig',
            fields: [
              { localName: 'tokenThreshold', defaultValue: 0 },
              { localName: 'maxTokenLimit', defaultValue: 0 },
              { localName: 'contextWindow', defaultValue: '' }
            ]
          }
        }
      ]
    },
    patched
  );
  assert.equal(message.plannerConfig, planner);
  assert.equal(message.checkpointConfig.$typeName, 'exa.cortex_pb.CheckpointConfig');
  assert.equal(message.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(message.checkpointConfig.tokenThreshold, 500000);
  assert.equal(message.checkpointConfig.contextWindow, '');
  assert.doesNotThrow(() =>
    assertFieldOwner(message.checkpointConfig, 'exa.cortex_pb.CheckpointConfig', 'token_threshold')
  );

  // 修复前形态：保留外层 $typeName 且塞入裸对象，宿主 create() 跳过初始化并在读取字段时抛 ForeignFieldError。
  const broken = Object.assign({}, config, {
    $typeName: 'exa.cortex_pb.CascadeConfig',
    checkpointConfig: { maxTokenLimit: 500000, tokenThreshold: 500000 }
  });
  const brokenMsg = create(
    {
      typeName: 'exa.cortex_pb.CascadeConfig',
      fields: [
        { localName: 'plannerConfig', schema: { typeName: 'exa.cortex_pb.CascadePlannerConfig', fields: [{ localName: 'planModel', defaultValue: 0 }] } },
        {
          localName: 'checkpointConfig',
          schema: {
            typeName: 'exa.cortex_pb.CheckpointConfig',
            fields: [
              { localName: 'tokenThreshold', defaultValue: 0 },
              { localName: 'maxTokenLimit', defaultValue: 0 },
              { localName: 'contextWindow', defaultValue: '' }
            ]
          }
        }
      ]
    },
    broken
  );
  assert.throws(
    () => assertFieldOwner(brokenMsg.checkpointConfig, 'exa.cortex_pb.CheckpointConfig', 'token_threshold'),
    /Cannot use field exa\.cortex_pb\.CheckpointConfig\.token_threshold with message undefined/
  );
});

test('context limit module: protobuf-es v2 CascadeConfig with existing checkpointConfig preserves $typeName and prototype', () => {
  const { api } = loadContextLimitModule();
  api.setSessionLimit('cid-v2b', 500000, { silent: true });

  const checkpointProto = {
    $typeName: 'exa.cortex_pb.CheckpointConfig',
    contextWindow: 'neon-1m',
    maxTokenLimit: 0,
    tokenThreshold: 0
  };
  const checkpoint = Object.assign(Object.create(checkpointProto), { contextWindow: 'neon-1m' });
  const cascadeProto = { $typeName: 'exa.cortex_pb.CascadeConfig' };
  const cascade = Object.assign(Object.create(cascadeProto), {
    checkpointConfig: checkpoint,
    plannerConfig: { $typeName: 'exa.cortex_pb.CascadePlannerConfig', planModel: 2018 }
  });

  const out = api.patchResolveConfig(cascade, { cascadeId: 'cid-v2b' });
  assert.notEqual(out, cascade);
  assert.equal(out.$typeName, 'exa.cortex_pb.CascadeConfig', 'existing v2 checkpoint must keep outer $typeName');
  assert.equal(out.checkpointConfig.$typeName, 'exa.cortex_pb.CheckpointConfig');
  assert.equal(Object.getPrototypeOf(out.checkpointConfig), checkpointProto);
  assert.equal(out.checkpointConfig.contextWindow, 'neon-1m');
  assert.equal(out.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(out.checkpointConfig.tokenThreshold, 500000);
  assert.equal(cascade.checkpointConfig.maxTokenLimit, 0, 'original checkpointConfig is not mutated');
  assert.equal(api.patchResolveConfig(out, { cascadeId: 'cid-v2b' }), out, 'idempotent');
});

test('context limit module: send wrapper strips wrapper $typeName when patch synthesises checkpointConfig', () => {
  const { api } = loadContextLimitModule();
  api.setSessionLimit('cid-v2e', 500000, { silent: true });
  const { create, assertFieldOwner, requestSchema } = makeMockProtoV2Host();

  const calls = [];
  const service = {
    forkConversation() {},
    sendUserCascadeMessage(...args) {
      calls.push(args);
    }
  };
  assert.equal(api.tryHookSendService(service), true);

  const planner = { $typeName: 'exa.cortex_pb.CascadePlannerConfig', planModel: 2018 };

  // 1) 普通顶层参数，cascadeConfig 是 protobuf-es v2 消息且缺少 checkpointConfig
  const req1 = {
    cascadeId: 'cid-v2e',
    cascadeConfig: { $typeName: 'exa.cortex_pb.CascadeConfig', plannerConfig: planner }
  };
  service.sendUserCascadeMessage(req1);
  assert.equal(calls.length, 1);
  const passed1 = calls[0][0];
  assert.notEqual(passed1, req1, 'wrapper must clone args instead of mutating in place');
  assert.equal(req1.cascadeConfig.$typeName, 'exa.cortex_pb.CascadeConfig');
  assert.equal(req1.cascadeConfig.checkpointConfig, undefined);
  assert.equal(passed1.cascadeConfig.$typeName, undefined);
  assert.equal(passed1.cascadeConfig.plannerConfig, planner);
  assert.equal(passed1.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(passed1.cascadeConfig.checkpointConfig.tokenThreshold, 500000);
  const msg1 = create(requestSchema, passed1);
  assert.equal(msg1.cascadeConfig.checkpointConfig.$typeName, 'exa.cortex_pb.CheckpointConfig');
  assert.equal(msg1.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(msg1.cascadeConfig.checkpointConfig.tokenThreshold, 500000);
  assert.doesNotThrow(() =>
    assertFieldOwner(msg1.cascadeConfig.checkpointConfig, 'exa.cortex_pb.CheckpointConfig', 'token_threshold')
  );

  // 2) 顶层请求对象本身也带 $typeName
  const req2 = {
    $typeName: 'exa.cortex_pb.SendUserCascadeMessageRequest',
    cascadeId: 'cid-v2e',
    cascadeConfig: { $typeName: 'exa.cortex_pb.CascadeConfig', plannerConfig: planner }
  };
  service.sendUserCascadeMessage(req2);
  assert.equal(calls.length, 2);
  const passed2 = calls[1][0];
  assert.notEqual(passed2, req2);
  assert.equal(req2.$typeName, 'exa.cortex_pb.SendUserCascadeMessageRequest');
  assert.equal(req2.cascadeConfig.$typeName, 'exa.cortex_pb.CascadeConfig');
  assert.equal(req2.cascadeConfig.checkpointConfig, undefined);
  assert.equal(passed2.$typeName, undefined);
  assert.equal(passed2.cascadeConfig.$typeName, undefined);
  assert.equal(passed2.cascadeConfig.plannerConfig, planner);
  assert.equal(passed2.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(passed2.cascadeConfig.checkpointConfig.tokenThreshold, 500000);
  const msg2 = create(requestSchema, passed2);
  assert.equal(msg2.cascadeConfig.checkpointConfig.$typeName, 'exa.cortex_pb.CheckpointConfig');
  assert.doesNotThrow(() =>
    assertFieldOwner(msg2.cascadeConfig.checkpointConfig, 'exa.cortex_pb.CheckpointConfig', 'token_threshold')
  );

  api.restoreOriginalSend();
});

test('hook: a 190-deep composer tree still reaches the service (2.40.0 blew past the old 40-hop cap)', () => {
  // 回归根因：2.40.0 把编辑器包进约 190 层宿主组件，旧上限 40 永远走不到 Provider，
  // 钩子静默失联（installed 一直为 false），上下文窗口就只能看不能改。
  const service = { forkConversation() {}, sendUserCascadeMessage() {} };
  let chain = { tag: 10, memoizedProps: { value: service }, return: null };
  for (let i = 0; i < 187; i += 1) chain = { tag: 5, memoizedProps: {}, return: chain };
  const node = {};
  node['__reactFiber$deep'] = { tag: 5, return: chain };

  assert.equal(loadContextLimitModule().api.findSendServiceFrom(node), service);
});

test('hook: a provider off every up-walk path is still found from the root fiber', () => {
  // Provider 挂在兄弟分支上：从任何一个探针节点向上都碰不到，只有从 #root 的 container 深搜才命中。
  const service = { forkConversation() {}, sendUserCascadeMessage() {} };
  const provider = { tag: 10, memoizedProps: { value: service }, child: null, sibling: null };
  const branch = { tag: 5, memoizedProps: {}, child: provider, sibling: null };
  const hostRoot = { tag: 3, memoizedProps: {}, child: null, sibling: branch };
  const container = {};
  container['__reactContainer$root'] = hostRoot;

  const hit = loadContextLimitModule({
    doc: {
      getElementById: (id) => (id === 'root' ? container : null),
      querySelector: () => null,
      body: {}
    }
  }).api.findSendService();

  assert.equal(hit, service);
});

test('context limit module: per-conversation overrides are capped at 256 entries', () => {
  const { api } = loadContextLimitModule();
  for (let i = 0; i < 300; i++) api.setSessionLimit(`c${i}`, 500000, { silent: true });
  const list = api.listSessionLimits();
  assert.equal(list.length, 256);
  assert.equal(
    list.some((x) => x.cascadeId === 'c0'),
    false
  );
  assert.equal(
    list.some((x) => x.cascadeId === 'c43'),
    false
  );
  assert.equal(
    list.some((x) => x.cascadeId === 'c299'),
    true
  );
});

test('context limit module: the boot payload outranks a stale localStorage entry', () => {
  const stale = new Map([['ag_theme_ctx_limit_global', '256000']]);
  assert.equal(loadContextLimitModule({ storage: stale, boot: { manualContextLimit: 500000 } }).api.getGlobalLimit(), 500000);

  const staleHigh = new Map([['ag_theme_ctx_limit_global', '500000']]);
  assert.equal(loadContextLimitModule({ storage: staleHigh, boot: { contextLimit: 'auto' } }).api.getGlobalLimit(), 0);

  assert.equal(loadContextLimitModule().api.getGlobalLimit(), 0);
});

/* -------------------------------------------------------------------------------------------- */
/* 3. 遥测五级回退、轮次汇总与 tooltip                                                            */
/* -------------------------------------------------------------------------------------------- */

test('telemetry fallback chain: session > global > catalogue > host > default', () => {
  const all = { sessionLim: 500000, manualLim: 256000, magpieLim: 1000000, nativeLim: 128000 };
  assert.deepEqual(resolveContextLimitWithSource(all), { limit: 500000, source: 'session', magpieLim: 1000000 });
  assert.deepEqual(resolveContextLimitWithSource({ ...all, sessionLim: 0 }), {
    limit: 256000,
    source: 'global',
    magpieLim: 1000000
  });
  assert.deepEqual(resolveContextLimitWithSource({ ...all, sessionLim: 0, manualLim: 0 }), {
    limit: 1000000,
    source: 'magpie',
    magpieLim: 1000000
  });
  // 走到宿主上报或兜底时，目录值不再参与，免得徽章自称 Magpie 却显示别人的窗口。
  assert.deepEqual(resolveContextLimitWithSource({ ...all, sessionLim: 0, manualLim: 0, magpieLim: 0 }), {
    limit: 128000,
    source: 'protobuf',
    magpieLim: 0
  });
  assert.deepEqual(resolveContextLimitWithSource({ sessionLim: 0, manualLim: 0, magpieLim: 0, nativeLim: 0 }), {
    limit: 256000,
    source: 'fallback',
    magpieLim: 0
  });
});

test('turn summaries: a session override becomes the denominator', () => {
  const turns = buildTurnSummaries(
    [
      {
        idx: 0,
        maxStepIdx: 3,
        inTok: 1000,
        cacheWrite: 0,
        cacheRead: 0,
        outTok: 100,
        thinkTok: 0,
        respTok: 100,
        stream: 5,
        totDur: 5,
        ctx: 128000,
        maxCtx: 0,
        ttft: 0.5,
        modelName: 'm'
      }
    ],
    [0],
    0,
    256000,
    500000
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].contextLimit, 500000);
  assert.equal(turns[0].limitStr, '500k');
  assert.equal(turns[0].ctxPct, 26);
});

test('telemetry tooltip: the context limit badge leaves the eyebrow row and hides detail in the tooltip', () => {
  const last = {
    idx: 0,
    ctx: 128000,
    cacheWrite: 0,
    inTok: 1000,
    cacheRead: 0,
    ttft: 0.5,
    stream: 5,
    thinkTok: 0,
    respTok: 100,
    modelName: 'm',
    totDur: 5,
    outTok: 100,
    replace: (x) => x
  };
  const build = (contextLimitSource, extra = {}) =>
    buildMetricsTooltipHtml({
      genIdx: 1,
      streamTps: 20,
      e2eTps: 20,
      streamTpsValid: true,
      last,
      lastCacheRate: '0.0%',
      ctxPct: 25,
      contextLimitTokens: 500000,
      contextLimitSource,
      sessionContextLimit: 0,
      limitKStr: '500K',
      remainCtx: 372000,
      compactedPending: false,
      compactSummaryKb: 0,
      compactingNow: false,
      slashCompactHint: false,
      generatingPending: false,
      pendingRetrying: false,
      lastErrorMsg: '',
      turnSteps: 4,
      turnOut: 100,
      turnThink: 0,
      turnResp: 100,
      turnDur: 5,
      userStepsCount: 1,
      validCount: 1,
      totalStepsCount: 4,
      totalIn: 1000,
      totalCacheWrite: 0,
      totalCache: 0,
      totalPrompt: 1000,
      sessionCacheRate: '0.0%',
      totalOut: 100,
      totalThink: 0,
      totalResp: 100,
      ...extra
    });

  // 眉标行不再出现彩色胶囊，也不再暴露内部工程术语。
  for (const [src, forbidden] of [
    ['session', '会话覆写'],
    ['global', '全局档位'],
    ['magpie', 'Magpie 目录'],
    ['protobuf', '宿主上报'],
    ['fallback', '默认兜底']
  ]) {
    const html = build(src);
    assert.ok(!html.includes('class="ag-tt-ctx-src"'), `no source pill for ${src}`);
    assert.ok(!html.includes(`>${forbidden}<`), `no internal jargon "${forbidden}" as visible text for ${src}`);
    assert.ok(html.includes(`data-ctx-src="${src}"`), `capacity keeps its source attribute for ${src}`);
    assert.match(html, /class="ag-tt-ctx-cap"[^>]*title="上限来源：/, `capacity carries a source tooltip for ${src}`);
  }

  // 悬停文案必须是白话，且带上真实窗口数值。
  assert.match(build('session'), /title="上限来源：本会话手动指定（500K）"/);
  assert.match(build('global'), /title="上限来源：设置页全局档位（500K）"/);
  assert.match(build('magpie'), /title="上限来源：自动识别 · Magpie 模型目录（500K）"/);
  assert.match(build('protobuf'), /title="上限来源：自动识别 · Antigravity 模型上限（500K）"/);
  assert.match(build('fallback'), /title="上限来源：默认估算（500K）"/);

  // 只有「下方四档按钮看不出」的状态才补无框弱副标题。
  assert.match(build('global'), /<span class="ag-tt-ctx-src-sub" data-ctx-src="global"[^>]*>全局设置<\/span>/);
  assert.match(build('fallback'), /<span class="ag-tt-ctx-src-sub" data-ctx-src="fallback"[^>]*>估算上限<\/span>/);
  assert.ok(!build('session').includes('ag-tt-ctx-src-sub'), 'session needs no extra sub label');
  assert.ok(!build('magpie').includes('ag-tt-ctx-src-sub'), 'magpie needs no extra sub label');
  assert.ok(!build('protobuf').includes('ag-tt-ctx-src-sub'), 'protobuf needs no extra sub label');

  const html = build('session', { sessionContextLimit: 500000 });
  assert.equal((html.match(/data-ag-ctx-limit="/g) || []).length, 4);
  assert.match(html, /data-ag-ctx-limit="500000" aria-pressed="true"/);
  // 列眉标已取消：两列首行直接平齐，不再有「上下文窗口」「运行指标」灰字。
  assert.ok(!html.includes('ag-tt-col-title'), 'column eyebrow labels are gone');
  assert.ok(!html.includes('ag-tt-col-top'), 'column eyebrow row is gone');
  assert.ok(!html.includes('>上下文窗口<'), 'context column label removed');
  assert.ok(!html.includes('>运行指标<'), 'stats column label removed');
  // 单模型会话的名称改为顶栏柔和附注；多模型的断言见下一条用例。
  assert.match(
    html,
    /<span class="ag-tt-hdr-left">会话统计<span class="ag-tt-hdr-model" title="m">m<\/span>/,
    'a single-model session names the model in the header'
  );
  assert.ok(html.includes('会话累计（全模型合计）'), 'session totals must be labelled as cross-model');
});

test('telemetry tooltip: popover has no scrollbar and quota is inlined into the stats column', () => {
  const css = fs.readFileSync(new URL('../core/styles/30-telemetry.css', import.meta.url), 'utf8');
  const ui = fs.readFileSync(new URL('../core/runtime/50-telemetry-ui.js', import.meta.url), 'utf8');

  // 弹窗外层不能再有死高度上限与原生滚动条。
  const ttBlock = /#ag-live-metrics-tooltip\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(ttBlock, 'tooltip base block must exist');
  assert.ok(!/max-height:\s*min\(74vh,\s*520px\)/.test(ttBlock[1]), 'no hard 520px cap on the popover');
  assert.ok(!/overflow-y:\s*auto/.test(ttBlock[1]), 'no native scrollbar on the popover');
  assert.match(ttBlock[1], /overflow:\s*visible/, 'popover overflows visibly');

  // 矮屏兜底也必须把滚动条藏起来。
  assert.match(css, /#ag-live-metrics-tooltip \.ag-tt-wrap\s*\{[\s\S]*?scrollbar-width:\s*none/, 'wrap hides its scrollbar');
  assert.match(css, /#ag-live-metrics-tooltip \.ag-tt-wrap::-webkit-scrollbar\s*\{[\s\S]*?display:\s*none/, 'webkit scrollbar hidden');

  // 额度区块必须内嵌到右列，且带过滤与刷新入口。
  assert.match(css, /#ag-live-metrics-tooltip \.ag-tt-quota-sec\s*\{/, 'quota section has its own style');
  assert.ok(ui.includes('ag-tt-col-stats'), 'quota mounts into the stats column');
  assert.ok(ui.includes('function filterTooltipQuotaGroups'), 'quota groups are filtered');
  assert.ok(ui.includes('ag-tt-quota-refresh'), 'quota section offers a refresh button');
  assert.ok(ui.includes("statsCol.insertAdjacentHTML('beforeend', html)"), 'quota is appended to the stats column');
  assert.ok(ui.includes('data-quota-sig'), 'quota repaint is signature guarded');
});

test('telemetry tooltip: the orchestrator block owns the active model in a multi-model session', () => {
  const base = {
    genIdx: 1,
    streamTps: 20,
    e2eTps: 10,
    streamTpsValid: true,
    last: {
      idx: 0,
      ctx: 128000,
      cacheWrite: 0,
      inTok: 1000,
      cacheRead: 100000,
      ttft: 0.5,
      stream: 5,
      thinkTok: 0,
      respTok: 100,
      modelName: 'DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)',
      totDur: 5,
      outTok: 100,
      replace: (x) => x
    },
    lastCacheRate: '90.0%',
    ctxPct: 25,
    contextLimitTokens: 1000000,
    limitKStr: '1M',
    remainCtx: 872000,
    compactedPending: false,
    compactSummaryKb: 0,
    compactingNow: false,
    generatingPending: false,
    pendingRetrying: false,
    lastErrorMsg: '',
    turnSteps: 1,
    turnOut: 100,
    turnThink: 0,
    turnResp: 100,
    turnDur: 5,
    userStepsCount: 1,
    validCount: 2,
    totalStepsCount: 2,
    totalIn: 1000,
    totalCacheWrite: 0,
    totalCache: 100000,
    totalPrompt: 101000,
    sessionCacheRate: '90.0%',
    totalOut: 200,
    totalThink: 0,
    totalResp: 200,
    multiModels: {
      hasOrchestrator: true,
      models: [
        { role: 'planner', shortName: 'Neon', fullName: 'Gemini 4 Neon (High)', usedPercent: 37, isCurrent: false },
        {
          role: 'planner',
          shortName: 'DeepSeek V4.1 Flash · Command Code Plan',
          fullName: 'DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)',
          usedPercent: 64.4,
          isCurrent: true
        }
      ]
    }
  };
  const html = buildMetricsTooltipHtml(base);
  // 左下有「当前」徽章了，顶栏就不再重复挂模型名。
  assert.ok(html.includes('<span class="ag-tt-hdr-left">会话统计</span>'), 'header stays clean');
  assert.equal(html.includes('ag-tt-hdr-model'), false, 'multi-model session must not repeat the model in the header');
  // 左下角的名称走统一清洗，且「当前」徽章完整可见。
  assert.ok(html.includes('<span class="ag-tt-orch-label">DeepSeek V4.1 Flash</span>'), 'orch label must be cleaned');
  assert.ok(html.includes('<span class="ag-tt-orch-label">Neon</span>'), 'short Gemini names stay compact');
  assert.ok(/<span class="ag-tt-active-pill">当前<\/span>/.test(html), 'the active badge must still render');
  // 完整原文只留在 title 上。
  assert.ok(html.includes('title="DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)"'), 'full name stays in title');
});

/* -------------------------------------------------------------------------------------------- */
/* 4. 原生压缩自愈 + 429 单模型隔离                                                               */
/* -------------------------------------------------------------------------------------------- */

test('session store: the compaction flag survives exactly one turn', () => {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const st = store.markCompacted('traj-1', { model: 'claude-x', summaryBytes: 1234 });
  assert.equal(st.needsSeatReinject, true);
  assert.equal(st.compactionCount, 1);
  assert.equal(st.lastCompactSummaryBytes, 1234);
  assert.equal(st.lastCompactModel, 'claude-x');

  assert.equal(store.getRuntimeState('traj-1').needsSeatReinject, true);
  assert.equal(store.consumeCompactedFlag('traj-1'), true);
  assert.equal(store.consumeCompactedFlag('traj-1'), false);

  store.markCompacted('traj-1');
  const again = store.getRuntimeState('traj-1');
  assert.equal(again.compactionCount, 2);
  assert.equal(again.needsSeatReinject, true);
});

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

function getJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

test('429 cooldown: one rate-limited model never blocks another', async () => {
  const counters = Object.create(null);
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let model = '';
      try {
        model = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.model || '';
      } catch {}
      counters[model] = (counters[model] || 0) + 1;
      if (model === 'claude-model-a') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, message: 'quota' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('ok', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(mockUpstream);

  const leaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-phase4-lease-'));
  const hookStatePath = path.join(leaseDir, '.hook-prompt-state.json');

  const store = createFlowSessionStore({ getDefaultMode: () => 'writing' });
  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'writing',
      modelPattern: 'claude',
      writingSeat: 'WRITING_SEAT',
      defaultSeat: 'DEFAULT_SEAT',
      judgeEnabled: false,
      refusalRewrite: false,
      softenEnabled: false,
      // 续写会让同一份请求再打几次上游，计数断言就失去意义了。
      maxContinuations: 0
    }),
    getSystemPrompt: () => ({ enabled: true, mode: 'flow-proxy', text: 'PROXY_SP' }),
    getActiveMainSessions: () => [],
    sessionStore: store,
    hookStatePath
  });
  const proxyPort = await listenServer(proxyApi.server);

  const CID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
  const CID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
  const REQ_PATH = '/v1internal:streamGenerateContent?alt=sse';
  const body = (model, cid, text) => ({
    model,
    request: { labels: { trajectory_id: cid }, contents: [{ role: 'user', parts: [{ text }] }] }
  });

  try {
    const a1 = await httpPost(proxyPort, REQ_PATH, body('claude-model-a', CID_A, 'first'));
    assert.equal(a1.status, 200);
    assert.equal(counters['claude-model-a'], 1);

    // 第二次必须被冷却短路：客户端仍拿到 200 的降级文案，但上游一次都不该再碰。
    const a2 = await httpPost(proxyPort, REQ_PATH, body('claude-model-a', CID_A, 'second'));
    assert.equal(a2.status, 200);
    assert.equal(counters['claude-model-a'], 1, 'a cooled model must not reach the upstream again');

    const b1 = await httpPost(proxyPort, REQ_PATH, body('claude-model-b', CID_B, 'other model'));
    assert.equal(b1.status, 200);
    assert.equal(counters['claude-model-b'], 1, 'the healthy model must still get one clean call');
    assert.ok(b1.body.includes('ok'));

    const diag = await getJson(proxyPort, '/ag-flow/diag');
    assert.ok(diag.quotaCooldownByModel['claude-model-a'] > 0);
    assert.equal('claude-model-b' in diag.quotaCooldownByModel, false);

    const health = proxyApi.getHealth();
    assert.ok(health.quotaCooldownByModel['claude-model-a'] > 0);
    assert.equal('claude-model-b' in health.quotaCooldownByModel, false);

    // flow-proxy 生效时应当持有单写者租约，hook 才能看到并让位。
    assert.equal(diag.writerLease?.owner, 'flow-proxy');
    assert.ok(diag.writerLease?.msLeft > 0);
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
    fs.rmSync(leaseDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------------------------- */
/* 5. 单写者互斥 + Hook 补丁                                                                     */
/* -------------------------------------------------------------------------------------------- */

test('writer lease: claim keeps session hashes, release only removes your own lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-phase4-lock-'));
  const statePath = path.join(dir, '.hook-prompt-state.json');
  try {
    fs.writeFileSync(statePath, JSON.stringify({ 'cid-old': { hash: 'h1', mode: 'default', at: 5 } }) + '\n', 'utf8');

    const claimed = claimWriterLease(statePath, { owner: 'flow-proxy', pid: 123, nowMs: 1000 });
    assert.deepEqual(claimed, { owner: 'flow-proxy', pid: 123, ttlMs: WRITER_LEASE_TTL_MS, updatedAt: 1000 });
    assert.equal(WRITER_LEASE_TTL_MS, 90_000);
    // 会话 hash 与租约共用一个文件，认领时不许把它们洗掉。
    assert.equal(readHookStateFileSafe(statePath)['cid-old'].hash, 'h1');

    assert.equal(isOtherWriterActive(statePath, 'hook', 1000), true);
    assert.equal(isOtherWriterActive(statePath, 'flow-proxy', 1000), false);
    // 恰好在 TTL 边界即算过期，不会永久锁死提示通道。
    assert.equal(isOtherWriterActive(statePath, 'hook', 1000 + WRITER_LEASE_TTL_MS), false);

    assert.deepEqual(describeWriterLease(statePath, 1000), {
      owner: 'flow-proxy',
      pid: 123,
      ttlMs: WRITER_LEASE_TTL_MS,
      updatedAt: 1000,
      msLeft: WRITER_LEASE_TTL_MS
    });

    assert.equal(renewWriterLease(statePath, { owner: 'hook', nowMs: 2000 }), false);
    assert.equal(renewWriterLease(statePath, { owner: 'flow-proxy', pid: 123, nowMs: 2000 }), true);

    assert.equal(releaseWriterLease(statePath, 'hook'), false);
    assert.equal(releaseWriterLease(statePath, 'flow-proxy'), true);
    assert.equal(readWriterLease(statePath), null);
    // 释放后会话条目还在。
    assert.equal(readHookStateFileSafe(statePath)['cid-old'].hash, 'h1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook: a live proxy lease makes the hook step aside, an expired one does not', () => {
  const cfg = {
    enabled: true,
    customSystemPrompt: { enabled: true, mode: 'pre-invocation', text: 'LEASE_PROMPT', everyInvocation: false }
  };
  const CID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const yielded = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID },
    cfg,
    null,
    { __lease: { owner: 'flow-proxy', pid: 1, ttlMs: 90_000, updatedAt: Date.now() } }
  );
  assert.deepEqual(yielded, {});

  const injected = evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID }, cfg, null, {
    __lease: { owner: 'flow-proxy', pid: 1, ttlMs: 90_000, updatedAt: Date.now() - 90_001 }
  });
  assert.equal(injected.injectSteps?.[0]?.systemMessage?.systemMessage, 'LEASE_PROMPT');
});

test('hook: one user turn is deduped, the next turn is not', () => {
  const cfg = {
    enabled: true,
    customSystemPrompt: { enabled: true, mode: 'pre-invocation', text: 'DEDUP_PROMPT', everyInvocation: false }
  };
  const CID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const state = {};

  const first = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'hello' },
    cfg,
    null,
    state
  );
  assert.equal(first.injectSteps?.[0]?.systemMessage?.systemMessage, 'DEDUP_PROMPT');

  // 同一轮的第二次调用：提示文本没变，跳过。
  assert.deepEqual(
    evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'hello' }, cfg, null, state),
    {}
  );

  // 换了一轮用户输入：必须重新铺一遍。
  assert.equal(
    evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'world' }, cfg, null, state)
      .injectSteps?.[0]?.systemMessage?.systemMessage,
    'DEDUP_PROMPT'
  );
});

test('hook: a compaction counter rollback forces re-injection', () => {
  const cfg = {
    enabled: true,
    customSystemPrompt: { enabled: true, mode: 'pre-invocation', text: 'RESET_PROMPT', everyInvocation: false }
  };
  const CID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const state = {};

  const before = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 5, cascadeId: CID, lastUserInput: 'same' },
    cfg,
    null,
    state
  );
  assert.equal(before.injectSteps?.[0]?.systemMessage?.systemMessage, 'RESET_PROMPT');
  assert.equal(state[CID].lastInvocationNum, 5);

  // 宿主压完上下文把 invocationNum 重置回 1：同一句用户输入也要重注。
  const after = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'same' },
    cfg,
    null,
    state
  );
  assert.equal(after.injectSteps?.[0]?.systemMessage?.systemMessage, 'RESET_PROMPT');
});

test('hook: payloads without a turn key keep the legacy skip behaviour', () => {
  const cfg = {
    enabled: true,
    customSystemPrompt: { enabled: true, mode: 'pre-invocation', text: 'LEGACY_PROMPT', everyInvocation: false }
  };
  const CID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const state = {};

  assert.equal(
    evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID }, cfg, null, state).injectSteps?.[0]
      ?.systemMessage?.systemMessage,
    'LEGACY_PROMPT'
  );
  assert.deepEqual(evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID }, cfg, null, state), {});
});

test('hook: everyInvocation still dedupes inside one turn and re-fires on the next', () => {
  const cfg = {
    enabled: true,
    customSystemPrompt: { enabled: true, mode: 'pre-invocation', text: 'EVERY_PROMPT', everyInvocation: true }
  };
  const CID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeeee';
  const state = {};

  const a = evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'aa' }, cfg, null, state);
  const b = evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 2, cascadeId: CID, lastUserInput: 'aa' }, cfg, null, state);
  const c = evaluateSystemPromptHook({ hookEventName: 'PreInvocation', invocationNum: 3, cascadeId: CID, lastUserInput: 'bb' }, cfg, null, state);

  assert.ok(a.injectSteps);
  assert.deepEqual(b, {});
  assert.ok(c.injectSteps);
});

test('hook runner: writing state back preserves the proxy lease', () => {
  // writeHookStateSafe 是私有函数，跑 CLI 会落到仓库的 user/，所以这里只做源码级断言。
  const src = fs.readFileSync(path.join(HERE, '..', 'core', 'daemon', 'hook-runner.mjs'), 'utf8');
  assert.match(src, /if \(stateObj\.__lease && typeof stateObj\.__lease === 'object'\) clean\.__lease = \{ \.\.\.stateObj\.__lease \};/);
  assert.match(src, /k !== '__lease'/);
});

/* -------------------------------------------------------------------------------------------- */
/* 6. 配置补丁归一化                                                                              */
/* -------------------------------------------------------------------------------------------- */

test('config patch: contextLimit normalises to auto or a real token count', () => {
  assert.deepEqual(sanitizeConfigPatch({}, { contextLimit: 'auto' }), { contextLimit: 'auto' });
  assert.deepEqual(sanitizeConfigPatch({}, { contextLimit: 0 }), { contextLimit: 'auto' });
  assert.deepEqual(sanitizeConfigPatch({}, { contextLimit: '' }), { contextLimit: 'auto' });
  assert.deepEqual(sanitizeConfigPatch({}, { contextLimit: 500000 }), { contextLimit: 500000 });
  assert.deepEqual(sanitizeConfigPatch({}, { contextLimit: 1000000 }), { contextLimit: 1000000 });
  // 小于 8192 的数是脏数据，宁可继续用旧值也不要写进去把门槛压到 100。
  assert.deepEqual(sanitizeConfigPatch({ contextLimit: 500000 }, { contextLimit: 100 }), { contextLimit: 500000 });
});

/* -------------------------------------------------------------------------------------------- */
/* 7. 遥测读取器：外部会话覆写必须压过自身缓存                                                    */
/* -------------------------------------------------------------------------------------------- */

function encodeVarint(v) {
  const out = [];
  let n = Math.max(0, Number(v) || 0);
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

function pbVarintField(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function pbBytesField(fn, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
}

function genRowProto({ inTok, outTok, cacheRead, maxCtx, maxStepIdx, model }) {
  const usage = Buffer.concat([pbVarintField(2, inTok), pbVarintField(3, outTok), pbVarintField(5, cacheRead)]);
  const chatStart = pbBytesField(10, pbVarintField(4, maxCtx));
  const chat = Buffer.concat([pbBytesField(4, usage), pbBytesField(9, chatStart), pbBytesField(21, model)]);
  return Buffer.concat([pbBytesField(1, chat), pbVarintField(2, maxStepIdx)]);
}

/**
 * 一个最小的会话库：一张 gen_metadata（模型窗口从这里读）+ 一张 steps（用户轮次）。
 * `parseConversationMetrics` 读完会 close()，所以每次 openDb 都造一份新的内存库。
 */
function createMetricsFixture(rows, userSteps = [0]) {
  return () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT)');
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB)');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details TEXT)');
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, size, data) VALUES (?, ?, ?)');
    for (const r of rows) {
      const buf = genRowProto(r);
      insGen.run(r.idx, buf.length, buf);
    }
    const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload, error_details) VALUES (?, ?, ?, ?, ?, ?)');
    for (const idx of userSteps) insStep.run(idx, 14, 3, null, null, null);
    db.exec('CREATE INDEX IF NOT EXISTS ix_gen_idx ON gen_metadata (idx)');
    return db;
  };
}

test('metrics reader: an external session override is read, never the reader own cache', () => {
  const cid = '11111111-2222-3333-4444-555555555555';
  const firstRows = [{ idx: 0, inTok: 10000, outTok: 300, cacheRead: 50000, maxCtx: 256000, maxStepIdx: 1, model: 'DeepSeek V4.1 Flash' }];
  const secondRows = firstRows.concat([
    { idx: 1, inTok: 12000, outTok: 400, cacheRead: 60000, maxCtx: 512000, maxStepIdx: 3, model: 'Gemini 4 Neon (High)' }
  ]);

  let override = 0;
  let fixture = createMetricsFixture(firstRows);
  let sigSeq = 0;
  const reader = createMetricsReader({
    getDatabaseSync: () => null,
    getConfig: () => ({ manualContextLimit: 0, fallbackContextLimit: 256000, telemetryLayout: 'compact', telemetryCacheMode: 'session', contextLimit: 'auto' }),
    getSessionContextLimit: () => override,
    getMagpieContextWindow: () => 0,
    getMagpieCatalogSig: () => ''
  });

  const read = () => reader.parseConversationMetrics(cid, '/nonexistent', { cacheKey: `mem://${cid}`, rawDbSig: `sig-${++sigSeq}`, openDb: fixture });

  // 第一跳：宿主上报 256k 的执行模型，没有覆写。
  const r1 = read();
  assert.equal(r1.stats.contextLimit, 256000, 'first read must use the host-reported window');
  assert.equal(r1.stats.contextLimitSource, 'protobuf', 'first read must be attributed to the host');
  assert.equal(r1.stats.sessionContextLimit, 0, 'no override was ever set');

  // 第二跳：主模型换成 512k 的 Neon。旧代码会先把自己上一跳缓存的 256k 当成“会话覆写”锁死，
  // 于是这里永远是 256000 / 'session'；修复后必须跟着宿主上报走回 512k。
  fixture = createMetricsFixture(secondRows);
  const r2 = read();
  assert.equal(r2.stats.contextLimit, 512000, 'a cached window must not pose as a session override');
  assert.equal(r2.stats.contextLimitSource, 'protobuf', 'stale cache must not outrank the host report');
  assert.equal(r2.stats.sessionContextLimit, 0, 'reader cache must never be reported as an override');

  // 第三跳：真的设了 500k 覆写，必须立刻生效。
  override = 500000;
  const r3 = read();
  assert.equal(r3.stats.contextLimit, 500000, 'explicit override must win');
  assert.equal(r3.stats.contextLimitSource, 'session', 'explicit override must be attributed to the session');
  assert.equal(r3.stats.sessionContextLimit, 500000);

  // 第四跳：撤掉覆写，回到宿主上报。
  override = 0;
  const r4 = read();
  assert.equal(r4.stats.contextLimit, 512000, 'clearing the override must fall back to the host window');
  assert.equal(r4.stats.contextLimitSource, 'protobuf');
  assert.equal(r4.stats.sessionContextLimit, 0);
});

/* -------------------------------------------------------------------------------------------- */
/* 8. 运行模型名清洗                                                                              */
/* -------------------------------------------------------------------------------------------- */

test('shortModelDisplaySafe: regex cleans published and gateway model labels', () => {
  const cases = [
    // 宿主 side：已发布 Gemini 家族（带档位）
    ['Gemini 4 Neon (High)', 'Gemini 4 Neon'],
    ['Gemini 4 Hydrogen (Medium)', 'Gemini 4 Hydrogen'],
    ['Gemini 4 Carbon (High)', 'Gemini 4 Carbon'],
    ['Orchestrator (Neon)', 'Orchestrator Neon'],
    // 宿主 side：原始 slug
    ['gemini-4-neon-high', 'Gemini 4 Neon'],
    ['gemini-3.8-flash-n', 'Gemini 3.8 Flash'],
    ['gemini-pro-orchestrator-neon', 'Gemini Pro Orchestrator Neon'],
    // 第三方：直连标签（带渠道与档位）
    ['DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)', 'DeepSeek V4.1 Flash'],
    ['GPT-6.2-Sol · ChatGPT (High)', 'GPT-6.2-Sol'],
    ['GLM-5.3-Flash · ZCode', 'GLM-5.3-Flash'],
    // Antigravity 2.40.1 新增思考档位
    ['Gemini 4 Neon (Ultra)', 'Gemini 4 Neon'],
    ['Gemini 4 Neon (Persistent)', 'Gemini 4 Neon'],
    ['gemini-4-neon-persistent', 'Gemini 4 Neon'],
    // 第三方：网关原始 id
    ['commandcode-plan/deepseek/deepseek-v4.1-flash:max', 'DeepSeek V4.1 Flash'],
    ['codex/gpt-6.2-sol:medium', 'GPT-6.2-Sol'],
    ['codex/gpt-6.2-sol:ultra', 'GPT-6.2-Sol'],
    ['codex/gpt-6.2-sol:persistent', 'GPT-6.2-Sol'],
    ['zcode/GLM-5.4:high', 'GLM-5.4'],
    // 其它厂商：连字符版本号与日期戳
    ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5'],
    ['claude-opus-4-6-20260115', 'Claude Opus 4.6'],
    ['gpt-oss-120b-medium', 'GPT-OSS-120B'],
    // 内部占位标识保持原样，避免把路由槽位伪装成模型
    ['ag-flow-local', 'ag-flow-local'],
    ['ag-mp-dbb9899470-max', 'ag-mp-dbb9899470-max'],
    // 空值与未知标签
    ['', ''],
    ['some-new-model-name', 'Some New Model Name']
  ];
  for (const [input, expected] of cases) {
    assert.equal(shortModelDisplaySafe(input), expected, `unexpected clean result for ${JSON.stringify(input)}`);
  }
});

/* -------------------------------------------------------------------------------------------- */
/* 9. 原生与 Magpie 上下文预算自动采集                                                            */
/* -------------------------------------------------------------------------------------------- */

test('orchestrator: extractNativeOrchestratorMeta extracts native context budgets from direct and wrapped payloads', () => {
  const models = {
    'gemini-4-neon-xhigh': {
      model: 'MODEL_PLACEHOLDER_M535',
      displayName: 'Gemini 4 Neon (Extra High)',
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      modelExperiments: {
        experiments: {
          'plan-execute-config': { stringValue: JSON.stringify({ executionModel: 'MODEL_PLACEHOLDER_M1000' }) }
        }
      }
    },
    'gemini-2.5-flash': {
      model: 'MODEL_PLACEHOLDER_M766',
      displayName: 'Gemini 2.5 Flash',
      contextWindow: 1048576,
      outputTokenLimit: 65535
    },
    'gemini-3.1-flash-image': {
      model: 'MODEL_PLACEHOLDER_M800',
      displayName: 'Gemini 3.1 Flash Image',
      maxTokens: 65536,
      maxOutputTokens: 65536
    }
  };
  const direct = extractNativeOrchestratorMeta({
    models,
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-xhigh'] }] }],
    defaultAgentModelId: 'gemini-4-neon-xhigh'
  });
  const neon = direct.nativeModels.find((m) => m.id === 'gemini-4-neon-xhigh');
  assert.equal(neon.maxTokens, 1048576);
  assert.equal(neon.maxOutputTokens, 262144);
  assert.equal(neon.placeholder, 'MODEL_PLACEHOLDER_M535');
  const flash = direct.nativeModels.find((m) => m.id === 'gemini-2.5-flash');
  assert.equal(flash.maxTokens, 1048576);
  assert.equal(flash.maxOutputTokens, 65535);
  const image = direct.nativeModels.find((m) => m.id === 'gemini-3.1-flash-image');
  assert.equal(image.maxTokens, 65536);
  assert.equal(image.maxOutputTokens, 65536);

  // 真实 LS 响应把 models 包在 response 信封里，行为必须一致。
  const wrapped = extractNativeOrchestratorMeta({
    response: { models, defaultAgentModelId: 'gemini-4-neon-xhigh' }
  });
  assert.equal(wrapped.nativeModels.find((m) => m.id === 'gemini-4-neon-xhigh').maxTokens, 1048576);
  assert.equal(wrapped.nativeModels.find((m) => m.id === 'gemini-4-neon-xhigh').placeholder, 'MODEL_PLACEHOLDER_M535');
  assert.equal(wrapped.defaultPrimary.id, 'gemini-4-neon-xhigh');

  // 未声明预算的模型不得被塞入伪造数值。
  const bare = extractNativeOrchestratorMeta({
    models: { 'gemini-4-hydrogen-medium': { model: 'MODEL_PLACEHOLDER_M669' } }
  });
  assert.equal('maxTokens' in bare.nativeModels[0], false);
  assert.equal('maxOutputTokens' in bare.nativeModels[0], false);
});

test('orchestrator: magpie bridge persists nativeModels with budgets and notifies on budget changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-native-budget-'));
  try {
    const cacheFile = path.join(dir, 'magpie-catalog-cache.json');
    const cfg = { enabled: true, baseUrl: 'http://127.0.0.1:3425' };
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/api/hello')) {
        return { ok: true, json: async () => ({ version: '1.0.0' }) };
      }
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 'deepseek/v4.1', name: 'DeepSeek V4.1', context_window: 200000, max_output_tokens: 20000 }]
        })
      };
    };
    let changes = 0;
    const bridge = createMagpieBridge({
      cacheFile,
      getConfig: () => cfg,
      fetchImpl,
      onCatalogChange: () => {
        changes += 1;
      }
    });
    assert.equal(bridge.getNativeModels().length, 0);

    bridge.setNativeAvailableModels({
      models: {
        'gemini-4-neon-xhigh': {
          model: 'MODEL_PLACEHOLDER_M535',
          displayName: 'Gemini 4 Neon (Extra High)',
          maxTokens: 1048576,
          maxOutputTokens: 262144
        }
      }
    });
    assert.equal(changes, 1, 'first native list notifies');
    assert.equal(bridge.getNativeModels()[0].maxTokens, 1048576);
    assert.equal(bridge.getNativeModels()[0].maxOutputTokens, 262144);

    // 模型 id 未变但预算变化也不能被判成无变化。
    bridge.setNativeAvailableModels({
      models: {
        'gemini-4-neon-xhigh': {
          model: 'MODEL_PLACEHOLDER_M535',
          displayName: 'Gemini 4 Neon (Extra High)',
          maxTokens: 2097152,
          maxOutputTokens: 262144
        }
      }
    });
    assert.equal(changes, 2, 'budget change notifies');
    assert.equal(bridge.getNativeModels()[0].maxTokens, 2097152);

    bridge.setNativeAvailableModels({
      models: {
        'gemini-4-neon-xhigh': {
          model: 'MODEL_PLACEHOLDER_M535',
          displayName: 'Gemini 4 Neon (Extra High)',
          maxTokens: 2097152,
          maxOutputTokens: 262144
        }
      }
    });
    assert.equal(changes, 2, 'identical list stays silent');

    const onDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(onDisk.nativeModels[0].id, 'gemini-4-neon-xhigh');
    assert.equal(onDisk.nativeModels[0].maxTokens, 2097152);

    let restoredChanges = 0;
    const restored = createMagpieBridge({
      cacheFile,
      getConfig: () => cfg,
      fetchImpl,
      onCatalogChange: () => {
        restoredChanges += 1;
      }
    });
    assert.equal(restored.getNativeModels()[0].id, 'gemini-4-neon-xhigh');
    assert.equal(restored.getNativeModels()[0].maxOutputTokens, 262144);

    await restored.probe({ force: true });
    assert.ok(restoredChanges >= 1, 'successful probe notifies the live budget hook');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orchestrator: boot budgets merge native and Magpie models with Magpie winning and bad budgets skipped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-boot-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const magpieModel = {
    id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
    displayName: 'DeepSeek V4.1 Flash · Command Code Plan',
    contextWindow: 500000,
    maxOutputTokens: 50000
  };
  const baseKey = magpieBaseKeyForModel(magpieModel.id);
  fs.writeFileSync(
    path.join(dir, 'magpie-catalog-cache.json'),
    JSON.stringify({
      models: [
        magpieModel,
        { id: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra High)', contextWindow: 200000, maxOutputTokens: 20000 }
      ],
      slotMap: { [`${baseKey}-max`]: 1018 },
      nativeModels: [
        {
          id: 'gemini-4-neon-xhigh',
          placeholder: 'MODEL_PLACEHOLDER_M535',
          displayName: 'Gemini 4 Neon (Extra High)',
          maxTokens: 1048576,
          maxOutputTokens: 262144
        },
        {
          id: 'gemini-2.5-flash',
          placeholder: 'MODEL_PLACEHOLDER_M766',
          displayName: 'Gemini 2.5 Flash',
          maxTokens: 1048576,
          maxOutputTokens: 65535
        },
        {
          id: 'gemini-3.1-flash-image',
          placeholder: 'MODEL_PLACEHOLDER_M800',
          displayName: 'Gemini 3.1 Flash Image',
          maxTokens: 65536,
          maxOutputTokens: 65536
        },
        { id: 'gemini-no-budget', placeholder: 'MODEL_PLACEHOLDER_M801', displayName: 'No Budget' }
      ]
    })
  );
  const budgets = loadMagpieModelBudgetsForBoot(dir, {});
  const flashBudget = { maxTokens: 1048576, maxOutputTokens: 65535 };
  assert.deepEqual(budgets['gemini-2.5-flash'], flashBudget);
  assert.deepEqual(budgets['Gemini 2.5 Flash'], flashBudget);
  assert.deepEqual(budgets.MODEL_PLACEHOLDER_M766, flashBudget);
  assert.deepEqual(budgets[1766], flashBudget);
  assert.deepEqual(budgets['gemini-4-neon-xhigh'], { maxTokens: 200000, maxOutputTokens: 20000 }, 'Magpie overwrites native key');
  assert.deepEqual(
    budgets['Gemini 4 Neon (Extra High)'],
    { maxTokens: 200000, maxOutputTokens: 20000 },
    'Magpie overwrites native displayName'
  );
  assert.deepEqual(budgets.MODEL_PLACEHOLDER_M535, { maxTokens: 1048576, maxOutputTokens: 262144 });
  assert.equal(budgets['gemini-3.1-flash-image'], undefined, 'image model with out >= ctx is skipped');
  assert.equal(budgets[1800], undefined, 'invalid image placeholder must not leak into budgets');
  assert.equal(budgets['gemini-no-budget'], undefined, 'missing budget is skipped');
  assert.deepEqual(budgets.MODEL_PLACEHOLDER_M1018, { maxTokens: 500000, maxOutputTokens: 50000 });
  assert.deepEqual(budgets[2018], { maxTokens: 500000, maxOutputTokens: 50000 });
});

test('orchestrator: auto mode uses native budgets and enum aliases for dual-model sessions', () => {
  const { api } = loadContextLimitModule({
    boot: {
      magpieModelBudgets: {
        'gemini-4-neon-xhigh': { maxTokens: 1048576, maxOutputTokens: 262144 },
        'deepseek/deepseek-v4.1-flash': { maxTokens: 1000000, maxOutputTokens: 128000 },
        'codex/gpt-6.3-astra': { maxTokens: 200000, maxOutputTokens: 56000 },
        'gemini-2.5-flash': { maxTokens: 1048576, maxOutputTokens: 65535 }
      }
    }
  });
  api.setModelEnumAliases({
    1535: ['gemini-4-neon-xhigh', 'Gemini 4 Neon (Extra High)'],
    2041: ['deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash · CommandCode (Max)'],
    2024: ['codex/gpt-6.3-astra', 'GPT-6.3 Astra (Medium)'],
    42: ['gemini-2.5-flash', 'Gemini 2.5 Flash']
  });
  assert.equal(api.getStatus().budgetCount, 4);
  assert.equal(api.getStatus().aliasCount, 4);

  // 双模型：原生 1535 + Magpie 2041 均通过别名查得真实预算 → 自动挡注入安全输入上限 786432。
  const dualOk = { plannerConfig: { planModel: 1535, planExecuteConfig: { executionModel: 2041 } } };
  const patchedDual = api.patchResolveConfig(dualOk, {});
  assert.equal(patchedDual.checkpointConfig?.maxTokenLimit, 786432);
  assert.equal(patchedDual.checkpointConfig?.tokenThreshold, 786432);

  // 双模型其中一方预算过小（144000）：自动挡保持不动，手动档按最小安全输入夹取。
  const dualSmall = { plannerConfig: { planModel: 1535, planExecuteConfig: { executionModel: 2024 } } };
  assert.equal(api.patchResolveConfig(dualSmall, {}), dualSmall);
  api.setGlobalLimit(500000, { silent: true });
  assert.equal(api.patchResolveConfig(dualSmall, {}).checkpointConfig?.maxTokenLimit, 144000);
  api.setGlobalLimit(0, { silent: true });

  // 单模型：自动挡按该模型预算夹取，手动 1M 同样被夹到 786432。
  const singleNative = { plannerConfig: { planModel: 1535, planExecuteConfig: { executionModel: '0' } } };
  assert.equal(api.patchResolveConfig(singleNative, {}).checkpointConfig?.maxTokenLimit, 786432);
  api.setGlobalLimit(1000000, { silent: true });
  assert.equal(api.patchResolveConfig(singleNative, {}).checkpointConfig?.maxTokenLimit, 786432);
  api.setGlobalLimit(0, { silent: true });

  // protobuf-es v2 对象形态的 requestedModel 与 executionModel 均可正确解析。
  const protoRequested = {
    plannerConfig: {
      requestedModel: { model: 42 },
      planExecuteConfig: { executionModel: '0' }
    }
  };
  assert.equal(api.patchResolveConfig(protoRequested, {}).checkpointConfig?.maxTokenLimit, 983041);

  const protoDual = {
    plannerConfig: {
      planModel: 1535,
      planExecuteConfig: { executionModel: { choice: { case: 'model', value: 2041 } } }
    }
  };
  assert.equal(api.patchResolveConfig(protoDual, {}).checkpointConfig?.maxTokenLimit, 786432);
});

test('orchestrator: ls-client refreshAvailableModels unwraps response envelope and skips GetUserStatus when non-forced', async () => {
  const calls = [];
  const ls = createLanguageServerClient({
    discoverCandidatesFn: () => [
      { host: '127.0.0.1', port: 59993, address: '127.0.0.1:59993', csrfToken: 'tok', pid: 2003 }
    ],
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url.includes('GetAvailableModels')) {
        return new Response(
          JSON.stringify({
            response: {
              models: {
                'gemini-4-neon-xhigh': {
                  model: 'MODEL_PLACEHOLDER_M535',
                  maxTokens: 1048576,
                  maxOutputTokens: 262144
                }
              }
            }
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }
  });

  const r = await ls.refreshAvailableModels({ forceRefresh: false });
  assert.equal(r.ok, true);
  assert.equal(r.modelCount, 1);
  assert.equal(r.availData.models['gemini-4-neon-xhigh'].maxTokens, 1048576);
  assert.deepEqual(
    calls.find((c) => c.url.includes('GetAvailableModels')).body,
    { forceRefresh: false }
  );
  assert.equal(
    calls.filter((c) => c.url.includes('GetUserStatus')).length,
    0,
    'non-forced refresh must not trigger an extra GetUserStatus round trip'
  );

  const forcedCalls = [];
  const forceLs = createLanguageServerClient({
    discoverCandidatesFn: () => [
      { host: '127.0.0.1', port: 59994, address: '127.0.0.1:59994', csrfToken: 'tok', pid: 2004 }
    ],
    fetchImpl: async (url, init) => {
      forcedCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url.includes('GetAvailableModels')) {
        return new Response(JSON.stringify({ response: { models: {} } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }
  });
  await forceLs.refreshAvailableModels();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    forcedCalls.find((c) => c.url.includes('GetAvailableModels')).body,
    { forceRefresh: true }
  );
  assert.ok(
    forcedCalls.some((c) => c.url.includes('GetUserStatus')),
    'forced refresh keeps the historical GetUserStatus side effect'
  );
});
