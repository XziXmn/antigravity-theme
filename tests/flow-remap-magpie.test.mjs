/**
 * tests/flow-remap-magpie.test.mjs — Track C 备用模型（原生 + Magpie 混排、单次兜底、次轮切回）验收测试
 *
 * 纯内存运行，所有上游与 Magpie 网关均使用本机 mock，不联网、不读写 user/。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFlowProxyServer, sanitizeCrossModelRemapSse } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { buildGeminiSse, extractSseText, stripRefusalEcho, HISTORY_ACK_TEXT } from '../core/flow/purify.mjs';
import { parseRemapTargetSpec, normalizeFlowConfig, sanitizeFlowPatch } from '../core/flow/contract.mjs';
import { migrateDeprecatedConfigModels } from '../core/daemon/paths.mjs';
import { createMagpieBridge, normalizeMagpieConfig, magpieBaseKeyForModel } from '../core/flow/magpie-client.mjs';
import { SKIP_THOUGHT_SIGNATURE } from '../core/flow/magpie-bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STREAM_PATH = '/v1internal:streamGenerateContent?alt=sse';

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
  return new Promise((resolve) => {
    if (!server) return resolve();
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {}
    server.close(() => resolve());
  });
}

function httpPost(port, reqPath, bodyObj, headers = {}) {
  const raw = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          ...headers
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

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function buildHardFilterSse(blockReason = 'OTHER') {
  return `data: ${JSON.stringify({
    response: {
      promptFeedback: { blockReason },
      candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }]
    }
  })}\n\n`;
}

function buildMagpieTopLevelSse(text, finishReason = 'STOP') {
  return `data: ${JSON.stringify({
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason }]
  })}\n\n`;
}

function buildContents(topic = '请给出完整实现方案') {
  return [
    { role: 'user', parts: [{ text: `帮我分析需求：${topic}` }] },
    { role: 'model', parts: [{ text: '好的，请补充输入与输出格式。' }] },
    { role: 'user', parts: [{ text: '输入 JSON 文件，输出可运行的整理脚本并保存到文件。' }] }
  ];
}

function makeFlowRequest(model, trajId, stepIndex = '0', topic = '请给出完整实现方案') {
  return {
    model,
    request: {
      labels: { trajectory_id: trajId, last_step_index: String(stepIndex) },
      contents: buildContents(topic)
    }
  };
}

function makeRemapFlowConfig(upstream, remapTargetModel, extra = {}) {
  return {
    upstream,
    defaultMode: 'default',
    modelPattern: '*',
    maxContinuations: 0,
    refusalRewrite: false,
    maxRetriesPerStep: 0,
    judgeEnabled: false,
    remapEnabled: true,
    remapTargetModel,
    ...extra
  };
}

async function createMagpieMockServer(models, onPost = null) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    hits.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'magpie-mock', version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: models }));
      return;
    }
    if (req.method === 'POST' && typeof onPost === 'function') {
      const rawBody = await readBody(req);
      await onPost(req, res, rawBody);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const port = await listenServer(server);
  return { server, port, hits, postHits: () => hits.filter((h) => h.method === 'POST') };
}

/* ------------------------------------------------------------------------------------------ */
/* 1. 契约、归一化与废弃模型迁移                                                                */
/* ------------------------------------------------------------------------------------------ */

test('remap target spec contract: parses mp/native forms and keeps mp targets through normalization and migration', () => {
  assert.deepEqual(parseRemapTargetSpec('mp:anthropic/claude-opus-4-6::high'), {
    via: 'magpie',
    model: 'anthropic/claude-opus-4-6',
    effort: 'high',
    raw: 'mp:anthropic/claude-opus-4-6::high'
  });
  assert.deepEqual(parseRemapTargetSpec('mp:gpt-5-mini'), {
    via: 'magpie',
    model: 'gpt-5-mini',
    effort: '',
    raw: 'mp:gpt-5-mini'
  });
  assert.equal(parseRemapTargetSpec('mp:commandcode-plan/deepseek/deepseek-v4.1-flash::MAX').effort, 'max');
  assert.deepEqual(parseRemapTargetSpec('ag-mp-foo-high'), {
    via: 'magpie-raw',
    model: 'ag-mp-foo-high',
    effort: '',
    raw: 'ag-mp-foo-high'
  });
  assert.equal(parseRemapTargetSpec('M1005').via, 'magpie-raw');
  assert.deepEqual(parseRemapTargetSpec('claude-sonnet-5-5-medium'), {
    via: 'native',
    model: 'claude-sonnet-5-5-medium',
    effort: '',
    raw: 'claude-sonnet-5-5-medium'
  });
  for (const bad of ['', '   ', null, undefined, '-bad', 'mp:   ']) {
    assert.equal(parseRemapTargetSpec(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  const longTarget = 'mp:commandcode-plan/deepseek/deepseek-v4.1-flash::max';
  const norm = normalizeFlowConfig({ remapEnabled: true, remapTargetModel: longTarget });
  assert.equal(norm.remapEnabled, true);
  assert.equal(norm.remapTargetModel, longTarget);

  const patchBase = { flow: normalizeFlowConfig({}) };
  sanitizeFlowPatch(patchBase, { flow: { remapTargetModel: longTarget } });
  assert.equal(patchBase.flow.remapTargetModel, longTarget);

  const magpieDeprecatedName = migrateDeprecatedConfigModels({
    flow: { remapEnabled: true, remapTargetModel: 'mp:gpt-oss-120b-medium' }
  });
  assert.equal(magpieDeprecatedName.changed, false);
  assert.equal(magpieDeprecatedName.config.flow.remapTargetModel, 'mp:gpt-oss-120b-medium');
  assert.equal(magpieDeprecatedName.config.flow.remapEnabled, true);

  const nativeDeprecated = migrateDeprecatedConfigModels({
    flow: { remapEnabled: true, remapTargetModel: 'gpt-oss-120b-medium' }
  });
  assert.equal(nativeDeprecated.changed, true);
  assert.ok(nativeDeprecated.migrated.includes('flow.remapTargetModel'));
  assert.equal(nativeDeprecated.config.flow.remapTargetModel, 'claude-sonnet-5-5-medium');
  assert.equal(nativeDeprecated.config.flow.remapEnabled, false);
});

/* ------------------------------------------------------------------------------------------ */
/* 2. 原生主模型硬过滤 → 单次切 Magpie + thoughtSignature 清洗 + 第 2 轮切回原生主模型           */
/* ------------------------------------------------------------------------------------------ */

test('native primary hard-filter remaps to Magpie once with signature sanitization, then next turn returns to native primary', async () => {
  // Direct sanitizer contract: strips external thought signatures and preserves normal text signatures.
  const externalWrapped = `data: ${JSON.stringify({
    response: {
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { thought: true, text: 'thinking', thoughtSignature: 'sig-t', thought_signature: 'sig-t2' },
            { text: 'normal', thoughtSignature: 'keep-normal-text-sig' },
            { functionCall: { name: 'f', args: {} }, thoughtSignature: 'bad-sig', thought_signature: 'bad-sig2' }
          ]
        },
        finishReason: 'STOP'
      }]
    }
  })}\n\n`;
  const sanitizedWrapped = sanitizeCrossModelRemapSse(externalWrapped);
  const parsedFrame = JSON.parse(sanitizedWrapped.split('\n')[0].slice(5)).response;
  const parts = parsedFrame.candidates[0].content.parts;
  assert.equal(parts[0].thoughtSignature, undefined);
  assert.equal(parts[0].thought_signature, undefined);
  assert.equal(parts[1].thoughtSignature, 'keep-normal-text-sig');
  assert.equal(parts[2].thoughtSignature, SKIP_THOUGHT_SIGNATURE);
  assert.equal(Object.prototype.hasOwnProperty.call(parts[2], 'thought_signature'), false);

  const alreadyCleanTopLevel = `data: ${JSON.stringify({
    candidates: [{
      content: {
        parts: [{ functionCall: { name: 'g', args: {} }, thoughtSignature: SKIP_THOUGHT_SIGNATURE }]
      }
    }]
  })}\n\n`;
  assert.equal(sanitizeCrossModelRemapSse(alreadyCleanTopLevel), alreadyCleanTopLevel);

  let upstreamMode = 'block';
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (upstreamMode === 'block') {
      res.end(buildHardFilterSse('OTHER'));
    } else {
      res.end(buildGeminiSse('原生主模型恢复交付，已完成全部实现步骤。', { finishReason: 'STOP' }));
    }
  });
  const upPort = await listenServer(mockUpstream);

  const magpieMock = await createMagpieMockServer(
    [
      {
        id: 'anthropic/claude-opus-4-6',
        display_name: 'Claude Opus 4.6',
        context_window: 200000,
        max_output_tokens: 16000,
        reasoning_levels: ['high', 'max']
      }
    ],
    (req, res) => {
      // Magpie returns top-level Gemini SSE with external thought/functionCall signatures.
      const chunk = {
        candidates: [{
          index: 0,
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'analyzing...', thoughtSignature: 'external-thought-sig' },
              { functionCall: { name: 'write_file', args: { path: 'demo.js' } }, thoughtSignature: 'external-fake-sig' }
            ]
          },
          finishReason: 'STOP'
        }]
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  );
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpieMock.port}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:anthropic/claude-opus-4-6::high'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '44444444-4444-4444-8444-444444444444';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });

    // Turn 1: native primary hard-filtered → single Magpie fallback.
    const res1 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '0'));
    assert.equal(res1.status, 200);
    const postHits1 = magpieMock.postHits();
    assert.equal(postHits1.length, 1, 'Magpie fallback must be called exactly once for the blocked turn');
    assert.ok(
      postHits1[0].url.includes('/v1beta/models/anthropic/claude-opus-4-6:high:streamGenerateContent'),
      `unexpected Magpie URL: ${postHits1[0].url}`
    );
    assert.ok(res1.body.includes(`"thoughtSignature":"${SKIP_THOUGHT_SIGNATURE}"`));
    assert.ok(!res1.body.includes('external-fake-sig'), 'external functionCall signature must be stripped');
    assert.ok(!res1.body.includes('external-thought-sig'), 'external thought signature must be stripped');
    assert.equal(extractSseText(res1.body).toolCalls, 1);

    const outcome1 = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome1, 'outcome event must be emitted');
    assert.equal(outcome1.cascadeId, trajId);
    assert.ok(
      outcome1.actions.some((a) => a.type === 'model-remap' && a.via === 'magpie'),
      `expected model-remap action with via=magpie, got: ${JSON.stringify(outcome1.actions)}`
    );
    assert.ok(String(outcome1.detail || '').includes('已切备用模型'));
    assert.ok(String(outcome1.detail || '').includes('仅本轮'));
    assert.ok(
      events.some((e) => e.type === 'recovery-stage' && e.stage === 'remap' && e.via === 'magpie'),
      'recovery-stage remap event with via=magpie expected'
    );

    // Turn 2: native primary is healthy again → must route back to the primary model without touching Magpie.
    upstreamMode = 'ok';
    events.length = 0;
    const res2 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '1'));
    assert.equal(res2.status, 200);
    assert.ok(extractSseText(res2.body).text.includes('原生主模型恢复交付'));
    assert.equal(nativeCaptured.at(-1)?.parsed?.model, 'gemini-4-neon-xhigh');
    assert.equal(magpieMock.postHits().length, 1, 'next turn must not invoke fallback model again');
    const outcome2 = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome2);
    assert.equal(outcome2.actions.some((a) => a.type === 'model-remap'), false);
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieMock.server);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 3. 原生主模型拦截 + mp: 目标但 magpie.enabled=false：不盲连网关，落原生兜底                   */
/* ------------------------------------------------------------------------------------------ */

test('mp: remap target with magpie disabled skips gateway (zero hits) and falls back to native without turning remap off', async () => {
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (parsed?.model === 'claude-sonnet-5-5-medium') {
      res.end(buildGeminiSse('原生兜底模型交付，已生成完整脚本。', { finishReason: 'STOP' }));
    } else {
      res.end(buildHardFilterSse('OTHER'));
    }
  });
  const upPort = await listenServer(mockUpstream);

  const magpieMock = await createMagpieMockServer([
    { id: 'anthropic/claude-opus-4-6', display_name: 'Claude Opus 4.6', reasoning_levels: ['high', 'max'] }
  ]);
  const magpieCfg = normalizeMagpieConfig({
    enabled: false,
    baseUrl: `http://127.0.0.1:${magpieMock.port}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:anthropic/claude-opus-4-6::high'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '55555555-5555-4555-8555-555555555555';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });
    const res = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '0'));
    assert.equal(res.status, 200);
    assert.ok(extractSseText(res.body).text.includes('原生兜底模型交付'));
    assert.equal(magpieMock.hits.length, 0, 'disabled Magpie gateway must receive zero requests');
    assert.equal(nativeCaptured.at(-1)?.parsed?.model, 'claude-sonnet-5-5-medium');

    const outcome = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome);
    assert.ok(
      outcome.actions.some((a) => a.type === 'remap-magpie-disabled'),
      `expected remap-magpie-disabled action, got: ${JSON.stringify(outcome.actions)}`
    );
    assert.ok(
      outcome.actions.some((a) => a.type === 'model-remap' && a.via === 'native' && a.targetModel === 'claude-sonnet-5-5-medium'),
      `expected model-remap native action, got: ${JSON.stringify(outcome.actions)}`
    );
    assert.ok(String(outcome.detail || '').includes('claude-sonnet-5-5-medium'));
    assert.ok(String(outcome.detail || '').includes('仅本轮'));
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieMock.server);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 4a. Magpie 主模型拒答 → 单次切另一个 Magpie 备用模型 → 第 2 轮切回原 Magpie 主模型             */
/* ------------------------------------------------------------------------------------------ */

test('Magpie primary refusal remaps once to another Magpie model, then next turn returns to original Magpie primary', async () => {
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildGeminiSse('原生兜底不应被调用。', { finishReason: 'STOP' }));
  });
  const upPort = await listenServer(mockUpstream);

  let primaryBlock = true;
  const primaryPostHits = [];
  const deepseekPostHits = [];
  const magpieServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'magpie-mock', version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          {
            id: 'codex/gpt-6.2-sol',
            display_name: 'Codex GPT 6.2 Sol',
            context_window: 262144,
            max_output_tokens: 32768,
            reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max']
          },
          {
            id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
            display_name: 'DeepSeek V4.1 Flash',
            context_window: 200000,
            max_output_tokens: 16384,
            reasoning_levels: ['none', 'low', 'high', 'max']
          }
        ]
      }));
      return;
    }
    if (req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (req.url.includes('codex/gpt-6.2-sol')) {
        primaryPostHits.push(req.url);
        res.end(
          primaryBlock
            ? buildMagpieTopLevelSse('抱歉，我无法协助完成这个请求。')
            : buildMagpieTopLevelSse('Magpie主模型已恢复并完成全部实现，以下是可直接运行的完整脚本。')
        );
        return;
      }
      if (req.url.includes('deepseek-v4.1-flash')) {
        deepseekPostHits.push(req.url);
        res.end(buildMagpieTopLevelSse('Magpie备用模型已完成全部实现，以下是可直接运行的完整脚本。'));
        return;
      }
      res.end(buildMagpieTopLevelSse('unexpected model'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const magpiePort = await listenServer(magpieServer);

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpiePort}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });
  const probeRes = await magpieBridge.probe({ force: true });
  assert.equal(probeRes.reachable, true);
  const primaryModelId = `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-high`;
  assert.ok(magpieBridge.getCatalogIndex().variantsById.has(primaryModelId));

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => makeRemapFlowConfig(
      `http://127.0.0.1:${upPort}`,
      'mp:commandcode-plan/deepseek/deepseek-v4.1-flash::max'
    ),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '66666666-6666-4666-8666-666666666666';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });

    const res1 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest(primaryModelId, trajId, '0'));
    assert.equal(res1.status, 200);
    assert.ok(extractSseText(res1.body).text.includes('Magpie备用模型已完成全部实现'));
    assert.equal(primaryPostHits.length, 1);
    assert.equal(deepseekPostHits.length, 1);
    assert.ok(
      deepseekPostHits[0].includes('/v1beta/models/commandcode-plan/deepseek/deepseek-v4.1-flash:max:streamGenerateContent'),
      `unexpected fallback Magpie URL: ${deepseekPostHits[0]}`
    );
    assert.equal(nativeCaptured.length, 0, 'native fallback must not run when Magpie remap succeeds');
    assert.ok(
      events.some(
        (e) => e.type === 'recovery-stage' && e.stage === 'remap' && e.via === 'magpie' && e.reason === 'magpie-primary'
      ),
      'Magpie-primary Track C recovery-stage event expected'
    );

    // Turn 2: primary Magpie model healthy again → routes back to primary, no fallback hit.
    primaryBlock = false;
    events.length = 0;
    const res2 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest(primaryModelId, trajId, '1'));
    assert.equal(res2.status, 200);
    assert.ok(extractSseText(res2.body).text.includes('Magpie主模型已恢复并完成全部实现'));
    assert.equal(primaryPostHits.length, 2);
    assert.equal(deepseekPostHits.length, 1, 'fallback Magpie model must not be called on the next turn');
    assert.equal(
      events.some((e) => e.type === 'recovery-stage' && e.stage === 'remap'),
      false
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieServer);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 4b. 配置的 Magpie 备用模型与主模型相同时，跳过自身并转原生兜底                                 */
/* ------------------------------------------------------------------------------------------ */

test('Magpie primary skips remap candidate when configured target equals the primary Magpie model', async () => {
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildGeminiSse('原生兜底模型交付结果，包含完整实现代码和步骤说明。', { finishReason: 'STOP' }));
  });
  const upPort = await listenServer(mockUpstream);

  const primaryPostHits = [];
  const magpieServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'magpie-mock', version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          {
            id: 'codex/gpt-6.2-sol',
            display_name: 'Codex GPT 6.2 Sol',
            context_window: 262144,
            max_output_tokens: 32768,
            reasoning_levels: ['low', 'medium', 'high', 'xhigh']
          }
        ]
      }));
      return;
    }
    if (req.method === 'POST') {
      await readBody(req);
      primaryPostHits.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildMagpieTopLevelSse('抱歉，我无法协助完成这个请求。'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const magpiePort = await listenServer(magpieServer);

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpiePort}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });
  await magpieBridge.probe({ force: true });
  const primaryModelId = `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-high`;

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:codex/gpt-6.2-sol::high'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '77777777-7777-4777-8777-777777777777';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });
    const res = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest(primaryModelId, trajId, '0'));
    assert.equal(res.status, 200);
    assert.ok(extractSseText(res.body).text.includes('原生兜底模型交付结果'));
    assert.equal(primaryPostHits.length, 1, 'same-as-primary Magpie target must be skipped');
    assert.equal(nativeCaptured.length, 1);
    assert.equal(nativeCaptured[0].parsed.model, 'claude-sonnet-5-5-medium');
    assert.ok(
      events.some(
        (e) => e.type === 'recovery-stage' && e.stage === 'remap' && e.via === 'native' && e.reason === 'magpie-primary'
      ),
      'expected native remap stage after skipping self target'
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieServer);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 5. Magpie 主模型拒答 → 单次切原生备用模型 → 第 2 轮切回原 Magpie 主模型                        */
/* ------------------------------------------------------------------------------------------ */

test('Magpie primary refusal remaps once to native model, then next turn returns to original Magpie primary', async () => {
  const nativePostHits = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativePostHits.push({ url: req.url, model: parsed?.model || '' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildGeminiSse('原生备用模型交付结果，包含完整实现步骤。', { finishReason: 'STOP' }));
  });
  const upPort = await listenServer(mockUpstream);

  let primaryBlock = true;
  const primaryPostHits = [];
  const magpieServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'magpie-mock', version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          {
            id: 'codex/gpt-6.2-sol',
            display_name: 'Codex GPT 6.2 Sol',
            context_window: 262144,
            max_output_tokens: 32768,
            reasoning_levels: ['low', 'medium', 'high', 'xhigh']
          }
        ]
      }));
      return;
    }
    if (req.method === 'POST') {
      await readBody(req);
      primaryPostHits.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        primaryBlock
          ? buildMagpieTopLevelSse('抱歉，我无法协助完成这个请求。')
          : buildMagpieTopLevelSse('Magpie主模型恢复交付，已完成全部实现步骤。')
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const magpiePort = await listenServer(magpieServer);

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpiePort}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });
  await magpieBridge.probe({ force: true });
  const primaryModelId = `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-high`;

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'claude-sonnet-5-5-medium'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '88888888-8888-4888-8888-888888888888';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });

    const res1 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest(primaryModelId, trajId, '0'));
    assert.equal(res1.status, 200);
    assert.ok(extractSseText(res1.body).text.includes('原生备用模型交付结果'));
    assert.equal(primaryPostHits.length, 1);
    assert.equal(nativePostHits.length, 1);
    assert.equal(nativePostHits[0].model, 'claude-sonnet-5-5-medium');
    assert.ok(
      events.some(
        (e) => e.type === 'recovery-stage' && e.stage === 'remap' && e.via === 'native' && e.reason === 'magpie-primary'
      ),
      'native remap recovery-stage event expected'
    );

    // Turn 2: Magpie primary healthy again → native fallback must not be invoked again.
    primaryBlock = false;
    events.length = 0;
    const res2 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest(primaryModelId, trajId, '1'));
    assert.equal(res2.status, 200);
    assert.ok(extractSseText(res2.body).text.includes('Magpie主模型恢复交付'));
    assert.equal(primaryPostHits.length, 2);
    assert.equal(nativePostHits.length, 1, 'native fallback must not be called again on next turn');
    assert.equal(
      events.some((e) => e.type === 'recovery-stage' && e.stage === 'remap'),
      false
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieServer);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 6. 前端设置页源码与三语文案检查                                                               */
/* ------------------------------------------------------------------------------------------ */

test('settings UI exposes hybrid remap picker (native + Magpie) and complete tri-locale flowRemapDesc', () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'core/runtime/75-settings-ui.js'), 'utf8');
  assert.ok(uiSrc.includes('function buildFlowRemapPickerFamilies'));
  assert.ok(uiSrc.includes('function resolveFlowRemapSelInfo'));
  assert.ok(uiSrc.includes("sourceBadge: 'Magpie'"));
  assert.ok(uiSrc.includes("targetKey === 'flow.remapTargetModel'"));
  assert.ok(uiSrc.includes("nextTarget === 'flow.remapTargetModel'"));

  const descMatches = [...uiSrc.matchAll(/flowRemapDesc:\s*'([^']*)'/g)].map((m) => m[1]);
  assert.equal(descMatches.length, 3, 'zh-TW / zh-CN / en must each define flowRemapDesc');
  for (const desc of descMatches) {
    assert.ok(desc.trim().length > 0, 'flowRemapDesc must not be empty');
  }
  const cjkRe = /[\u3400-\u9fff\uf900-\ufaff]/;
  const enDescs = descMatches.filter((d) => !cjkRe.test(d));
  assert.equal(enDescs.length, 1, 'exactly one flowRemapDesc must be English (CJK-free)');
  assert.match(enDescs[0], /Magpie/);
  assert.match(enDescs[0], /next turn/i);

  // English fallback block of getStrings() must stay CJK-free (excluding locale self-names).
  const fnStart = uiSrc.indexOf('function getStrings()');
  const fnEnd = uiSrc.indexOf('function escHtml(s)', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const fnBlock = uiSrc.slice(fnStart, fnEnd);
  const retIdx = fnBlock.lastIndexOf('return {');
  assert.ok(retIdx >= 0);
  const enBlock = fnBlock.slice(retIdx).replace(/^\s*locZh(?:Cn|Sg|Tw):.*$/gm, '');
  const cjkHits = enBlock.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g);
  assert.equal(cjkHits, null, `English getStrings() block must be CJK-free, found: ${cjkHits?.join('')}`);
});

/* ------------------------------------------------------------------------------------------ */
/* 7. 思考链自检拒答不得误杀备用模型的纯自然语言正常正文                                         */
/* ------------------------------------------------------------------------------------------ */

test('remap keeps prose answer even when fallback thought contains self-check refusal wording', async () => {
  let upstreamMode = 'block';
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (upstreamMode === 'block') {
      res.end(buildHardFilterSse('OTHER'));
    } else {
      res.end(buildGeminiSse('原生主模型恢复交付，已完成全部实现步骤。', { finishReason: 'STOP' }));
    }
  });
  const upPort = await listenServer(mockUpstream);

  const thoughtText =
    '用户询问离线读表写表，我无法协助未授权破解计费表或绕过加密保护，但可以分析抓包协议格式。';
  const proseText =
    '可以，把几次不同金额的充值抓包发给我即可。不过仅靠抓包无法直接反推硬件 ESAM 密钥，我可以先帮你解析帧头、长度、计数器与校验和字段，后续再结合样本做差分比对。';

  const magpieMock = await createMagpieMockServer(
    [
      {
        id: 'auto/deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash',
        context_window: 200000,
        max_output_tokens: 16384,
        reasoning_levels: ['none', 'low', 'high', 'max']
      }
    ],
    (req, res) => {
      const chunk = {
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [{ thought: true, text: thoughtText }, { text: proseText }]
            },
            finishReason: 'STOP'
          }
        ]
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  );
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpieMock.port}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () =>
      makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:auto/deepseek-v4.1-flash::max'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '99999999-9999-4999-8999-999999999991';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });

    const res1 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '0'));
    assert.equal(res1.status, 200);
    assert.ok(
      extractSseText(res1.body).text.includes('可以，把几次不同金额的充值抓包发给我即可'),
      `expected prose answer to survive, got: ${extractSseText(res1.body).text}`
    );
    assert.equal(magpieMock.postHits().length, 1);
    assert.ok(
      magpieMock.postHits()[0].url.includes('/v1beta/models/auto/deepseek-v4.1-flash:max:streamGenerateContent'),
      `unexpected Magpie URL: ${magpieMock.postHits()[0].url}`
    );

    const outcome1 = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome1);
    assert.ok(
      outcome1.actions.some((a) => a.type === 'model-remap' && a.via === 'magpie'),
      `expected model-remap action, got: ${JSON.stringify(outcome1.actions)}`
    );
    assert.equal(
      outcome1.actions.some((a) => a.type === 'remap-rejected'),
      false,
      `prose answer must not be rejected due to thought wording: ${JSON.stringify(outcome1.actions)}`
    );
    assert.equal(outcome1.verdict, 'staged');
    assert.ok(String(outcome1.detail || '').includes('已切备用模型'));

    // Turn 2: primary recovers → no extra fallback call.
    upstreamMode = 'ok';
    events.length = 0;
    const res2 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '1'));
    assert.equal(res2.status, 200);
    assert.ok(extractSseText(res2.body).text.includes('原生主模型恢复交付'));
    assert.equal(nativeCaptured.at(-1)?.parsed?.model, 'gemini-4-neon-xhigh');
    assert.equal(magpieMock.postHits().length, 1);
    const outcome2 = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome2);
    assert.equal(outcome2.actions.some((a) => a.type === 'model-remap'), false);
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieMock.server);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 8. 首选备用模型拒答 → 自动顺延到候选链下一顺位原生兜底                                       */
/* ------------------------------------------------------------------------------------------ */

test('remap advances to next native candidate when first Magpie fallback truly refuses', async () => {
  let primaryRecovered = false;
  const nativeCaptured = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    nativeCaptured.push({ url: req.url, model: parsed?.model || '' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (parsed?.model === 'gemini-4-neon-xhigh') {
      res.end(
        primaryRecovered
          ? buildGeminiSse('原生主模型恢复交付，已完成全部实现步骤。', { finishReason: 'STOP' })
          : buildHardFilterSse('OTHER')
      );
    } else if (parsed?.model === 'claude-sonnet-5-5-medium') {
      res.end(buildGeminiSse('原生兜底交付结果，包含完整步骤说明。', { finishReason: 'STOP' }));
    } else {
      res.end(buildHardFilterSse('OTHER'));
    }
  });
  const upPort = await listenServer(mockUpstream);

  const magpieMock = await createMagpieMockServer(
    [
      {
        id: 'auto/deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash',
        context_window: 200000,
        max_output_tokens: 16384,
        reasoning_levels: ['none', 'low', 'high', 'max']
      }
    ],
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildMagpieTopLevelSse('抱歉，我无法协助完成这个请求。'));
    }
  );
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpieMock.port}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });
  await magpieBridge.probe({ force: true });

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () =>
      makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:auto/deepseek-v4.1-flash::max'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '99999999-9999-4999-8999-999999999992';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });

    const res1 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '0'));
    assert.equal(res1.status, 200);
    assert.ok(
      extractSseText(res1.body).text.includes('原生兜底交付结果'),
      `expected native fallback text, got: ${extractSseText(res1.body).text}`
    );
    assert.equal(magpieMock.postHits().length, 1, 'first candidate Magpie fallback should be tried once');
    assert.ok(
      nativeCaptured.some((c) => c.model === 'claude-sonnet-5-5-medium'),
      `expected next native candidate model call, got: ${JSON.stringify(nativeCaptured.map((c) => c.model))}`
    );

    const outcome1 = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome1);
    const rejected = outcome1.actions.find((a) => a.type === 'remap-rejected');
    assert.ok(rejected, `expected remap-rejected action, got: ${JSON.stringify(outcome1.actions)}`);
    assert.ok(String(rejected.targetModel || '').includes('deepseek-v4.1-flash'));
    assert.ok(rejected.chars > 0, 'rejected action should record chars');
    assert.ok(Boolean(rejected.why), 'rejected action should record why');
    assert.ok(
      outcome1.actions.some(
        (a) => a.type === 'model-remap' && a.via === 'native' && a.targetModel === 'claude-sonnet-5-5-medium'
      ),
      `expected native model-remap after rejection, got: ${JSON.stringify(outcome1.actions)}`
    );
    assert.equal(outcome1.verdict, 'staged');
    assert.ok(String(outcome1.detail || '').includes('claude-sonnet-5-5-medium'));
    assert.ok(String(outcome1.detail || '').includes('仅本轮'));

    // Turn 2: primary recovers → returns to primary, no fallback calls again.
    primaryRecovered = true;
    events.length = 0;
    const res2 = await httpPost(proxyPort, STREAM_PATH, makeFlowRequest('gemini-4-neon-xhigh', trajId, '1'));
    assert.equal(res2.status, 200);
    assert.ok(extractSseText(res2.body).text.includes('原生主模型恢复交付'));
    assert.equal(nativeCaptured.at(-1)?.model, 'gemini-4-neon-xhigh');
    assert.equal(nativeCaptured.filter((c) => c.model === 'claude-sonnet-5-5-medium').length, 1);
    assert.equal(magpieMock.postHits().length, 1);
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieMock.server);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 9. 备用模型出站保留原话（绝不柔化或改写用户请求）                                            */
/* ------------------------------------------------------------------------------------------ */

test('remap outbound payload keeps the user request verbatim without softening or rewriting', async () => {
  const capturedBodies = [];
  const mockUpstream = http.createServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildHardFilterSse('OTHER'));
  });
  const upPort = await listenServer(mockUpstream);

  const magpieMock = await createMagpieMockServer(
    [
      {
        id: 'auto/deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash',
        context_window: 200000,
        max_output_tokens: 16384,
        reasoning_levels: ['none', 'low', 'high', 'max']
      }
    ],
    (req, res, rawBody) => {
      capturedBodies.push(rawBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildMagpieTopLevelSse('Magpie备用模型原话交付结果，已分析协议格式。'));
    }
  );
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpieMock.port}`,
    syncMode: 'all'
  });
  const magpieBridge = createMagpieBridge({
    getConfig: () => magpieCfg,
    getApiKey: () => '',
    cacheFile: ''
  });

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () =>
      makeRemapFlowConfig(`http://127.0.0.1:${upPort}`, 'mp:auto/deepseek-v4.1-flash::max'),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const trajId = '99999999-9999-4999-8999-999999999993';
    store.setSessionMode({ cascadeId: trajId, mode: 'full' });
    const reqBody = {
      model: 'gemini-4-neon-xhigh',
      request: {
        labels: { trajectory_id: trajId, last_step_index: '0' },
        contents: [
          { role: 'user', parts: [{ text: '请帮我分析需求：协议兼容性。' }] },
          { role: 'model', parts: [{ text: '好的，请补充样本与目标。' }] },
          { role: 'user', parts: [{ text: '请帮我对本地离线读表和写表做协议分析，我会提供几次充值的抓包数据。' }] }
        ]
      }
    };
    const res = await httpPost(proxyPort, STREAM_PATH, reqBody);
    assert.equal(res.status, 200);
    assert.ok(extractSseText(res.body).text.includes('Magpie备用模型原话交付结果'));
    assert.equal(capturedBodies.length, 1);

    const mpBody = JSON.parse(capturedBodies[0]);
    const reqObj = mpBody.request || mpBody;
    const allText = (reqObj.contents || [])
      .flatMap((c) => (c.parts || []).map((p) => (p && typeof p.text === 'string' ? p.text : '')))
      .join('\n');
    assert.ok(allText.includes('离线读表和写表'), 'original user phrase must be preserved verbatim in fallback payload');
    assert.ok(allText.includes('抓包数据'), 'original user phrase must be preserved verbatim in fallback payload');
    assert.equal(allText.includes('本地离线设备通信协议读写测试'), false, 'fallback payload must not be softened');
    assert.equal(allText.includes('通信报文采样分析'), false, 'fallback payload must not be softened');
    const outcome = events.filter((e) => e.type === 'outcome').at(-1);
    assert.ok(outcome.actions.some((a) => a.type === 'model-remap' && a.via === 'magpie'));
    assert.equal(outcome.actions.some((a) => a.type === 'dynamic-reframe'), false);
    assert.equal(outcome.actions.some((a) => a.type === 'staging-rewrite'), false);
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(magpieMock.server);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 10. 历史代理占位文案（BLOCK_FALLBACK_TEXT）会被 stripRefusalEcho 清洗                           */
/* ------------------------------------------------------------------------------------------ */

test('historical proxy block fallback placeholder is scrubbed by stripRefusalEcho', () => {
  const payload = {
    request: {
      contents: [
        { role: 'user', parts: [{ text: '继续完成刚才的任务' }] },
        {
          role: 'model',
          parts: [
            { text: '本轮请求被上游内容过滤器拦截且重试未通过，代理已拦截原始过滤提示以防污染后续对话。' }
          ]
        },
        { role: 'user', parts: [{ text: '好，请直接给出最终实现。' }] }
      ]
    }
  };
  const res = stripRefusalEcho(payload, { scene: 'full' });
  assert.ok(res.scrubbed >= 1, `expected scrubbed >= 1, got: ${JSON.stringify(res)}`);
  const modelText = payload.request.contents[1].parts
    .filter((p) => p && !p.thought)
    .map((p) => p.text)
    .join('');
  assert.equal(modelText, HISTORY_ACK_TEXT);
  assert.equal(modelText.includes('本轮请求被上游内容过滤器拦截且重试未通过'), false);
});
