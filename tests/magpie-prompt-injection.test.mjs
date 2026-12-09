import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  buildMagpieCatalogIndex,
  magpieBaseKeyForModel,
  normalizeMagpieConfig
} from '../core/flow/magpie-client.mjs';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';

const SAMPLE_MODELS = [
  {
    id: 'codex/gpt-6.2-sol',
    displayName: 'GPT-6.2-Sol · Codex',
    ownedBy: 'codex',
    contextWindow: 500000,
    maxOutputTokens: 128000,
    reasoning: true,
    reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    supportsImages: true,
    nativeEndpoints: ['/v1/responses']
  }
];

const WRITING_SEAT = 'MAGPIE_WRITING_SEAT_MARKER_V1';
const EVERY_TURN_PROMPT = 'MAGPIE_EVERY_TURN_MARKER_V1';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function buildSse() {
  const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * Every gateway route must hand the routed model the same two-channel prompt the native
 * `managed-recovery` path already sends: the seat inside `systemInstruction`, plus the same text
 * framed as Antigravity's own `<SYSTEM_MESSAGE>` content block. Before the fix the two Magpie
 * branches only called `injectSystemSeat`, so a user on a Magpie model or on a Magpie
 * Orchestrator executor saw the seat vanish — the model got a weak system preamble and nothing
 * else, and `customSystemPrompt.everyInvocation` was ignored entirely.
 */
function buildProxy({ magpieCfg, getSystemPrompt = () => null, captured, seatText = '', seatChannel }) {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  // The bridge is a plain object on purpose: these tests only exercise the routing table and the
  // outbound payload builder, never the real gateway discovery.
  const bridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS,
    getNativeModels: () => []
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({
      upstream: 'http://127.0.0.1:1',
      defaultMode: 'default',
      modelPattern: 'gemini',
      writingSeat: seatText,
      ...(seatChannel ? { seatChannel } : {})
    }),
    getSystemPrompt,
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => bridge,
    magpieFetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body));
      return new Response(buildSse(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
    sessionStore: store
  });
  return { server, store };
}

function pickGatewayPlaceholder(magpieCfg) {
  const catalog = buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg);
  const base = magpieBaseKeyForModel('codex/gpt-6.2-sol');
  for (const [id, meta] of catalog.variantsById.entries()) {
    if (id.startsWith(`${base}-`) && meta.placeholder) return { placeholder: meta.placeholder, channel: 'magpie' };
  }
  throw new Error('no gateway placeholder generated for codex/gpt-6.2-sol');
}

async function readDiag(proxyPort) {
  const resp = await fetch(`http://127.0.0.1:${proxyPort}/ag-flow/diag`);
  const body = await resp.json();
  return body.recent[body.recent.length - 1];
}

test('Magpie direct route keeps the seat in exactly one channel: systemInstruction', async () => {
  const captured = [];
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    syncMode: 'all',
    fallbackToNative: false
  });
  const { placeholder } = pickGatewayPlaceholder(magpieCfg);
  const { server, store } = buildProxy({ magpieCfg, captured, seatText: WRITING_SEAT });
  const proxyPort = await listen(server);
  const traj = '11111111-1111-4111-8111-111111111111';
  store.setSessionMode({ cascadeId: traj, mode: 'full' });

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: placeholder,
        request: { labels: { trajectory_id: traj }, contents: [{ role: 'user', parts: [{ text: '写一段' }] }] }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    assert.equal(captured.length, 1, 'exactly one gateway call');

    const sysText = (captured[0].systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.ok(sysText.includes(WRITING_SEAT), 'seat must ride in systemInstruction');

    const headText = captured[0].contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(headText.includes('<SYSTEM_MESSAGE>'), false, 'single-channel injection must not duplicate the seat');
    assert.equal(headText.includes(WRITING_SEAT), false);
    assert.match(headText, /写一段/, 'the original user text survives');

    const diag = await readDiag(proxyPort);
    assert.equal(diag.route, 'magpie:direct');
    assert.equal(diag.injectedChars, WRITING_SEAT.length);
    assert.equal(diag.injectPos, 'sys-only');
    assert.equal(diag.injectChannel, 'sys');
    assert.equal(diag.everyTurn, false);
  } finally {
    await close(server);
  }
});

test('Magpie direct route honours everyInvocation by placing the block on the latest user turn', async () => {
  const captured = [];
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    syncMode: 'all',
    fallbackToNative: false
  });
  const { placeholder } = pickGatewayPlaceholder(magpieCfg);
  const { server, store } = buildProxy({
    magpieCfg,
    captured,
    getSystemPrompt: () => ({
      enabled: true,
      mode: 'flow-proxy',
      text: EVERY_TURN_PROMPT,
      everyInvocation: true
    })
  });
  const proxyPort = await listen(server);
  const traj = '22222222-2222-4222-8222-222222222222';

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: placeholder,
        request: {
          labels: { trajectory_id: traj },
          contents: [
            { role: 'user', parts: [{ text: '第一轮' }] },
            { role: 'model', parts: [{ text: '第一轮回答' }] },
            { role: 'user', parts: [{ text: '第二轮' }] }
          ]
        }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    assert.equal(captured.length, 1);

    const headText = captured[0].contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(headText.includes('<SYSTEM_MESSAGE>'), false, 'everyTurn=true must not duplicate onto the first turn');

    const tailParts = captured[0].contents[2].parts;
    const tailText = tailParts[tailParts.length - 1].text || '';
    assert.ok(tailText.includes('<SYSTEM_MESSAGE>'), 'everyInvocation=true appends to the latest user turn');
    assert.ok(tailText.includes(EVERY_TURN_PROMPT));

    const sysText = (captured[0].systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.equal(sysText.includes(EVERY_TURN_PROMPT), false, 'everyTurn moves the seat out of systemInstruction');

    const diag = await readDiag(proxyPort);
    assert.equal(diag.injectPos, 'tail-user');
    assert.equal(diag.injectChannel, 'user');
    assert.equal(diag.everyTurn, true);
  } finally {
    await close(server);
  }
});

test('Orchestrator execution chain over Magpie carries the seat in one channel and reports it in diag', async () => {
  const captured = [];
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    executorQueue: [{ model: 'codex/gpt-6.2-sol', effort: 'high' }],
    fallbackToNative: false
  });
  const { server, store } = buildProxy({ magpieCfg, captured, seatText: WRITING_SEAT });
  const proxyPort = await listen(server);
  const traj = '33333333-3333-4333-8333-333333333333';
  store.setSessionMode({ cascadeId: traj, mode: 'full' });

  try {
    // `<plan_execute_protocol>` without `exit_plan_mode` is an execution turn, which is what puts
    // this request on `exec-chain` instead of the primary override.
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M669',
        request: {
          labels: { trajectory_id: traj },
          systemInstruction: { parts: [{ text: '<plan_execute_protocol>worker</plan_execute_protocol>' }] },
          contents: [{ role: 'user', parts: [{ text: 'run the plan' }] }]
        }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    assert.equal(captured.length, 1, 'the executor chain serves the turn from the gateway hop');

    const sysText = (captured[0].systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.ok(sysText.includes(WRITING_SEAT));

    const headText = captured[0].contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(headText.includes('<SYSTEM_MESSAGE>'), false, 'gpt-family exec hop keeps the seat in systemInstruction only');
    assert.equal(headText.includes(WRITING_SEAT), false);

    const diag = await readDiag(proxyPort);
    assert.ok(String(diag.route || '').startsWith('exec-chain:'), `unexpected route ${diag.route}`);
    assert.equal(diag.injectedChars, WRITING_SEAT.length);
    assert.equal(diag.injectPos, 'sys-only');
    assert.equal(diag.injectChannel, 'sys');
    assert.equal(diag.everyTurn, false);
  } finally {
    await close(server);
  }
});

test('native Magpie executor hop keeps the seat injection too', async () => {
  const captured = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'native-ok' }] }, finishReason: 'STOP' }] } })}\n\n`);
    });
  });
  const upPort = await listen(upstream);

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    executorQueue: [{ model: 'gemini-4-hydrogen-medium', effort: '' }],
    fallbackToNative: false
  });
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const { server } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      writingSeat: WRITING_SEAT
    }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => ({
      getCachedModels: () => SAMPLE_MODELS,
      getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
      getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
      getCooldownMap: () => new Map(),
      ensureCatalog: async () => SAMPLE_MODELS,
      getNativeModels: () => [{ id: 'gemini-4-hydrogen-medium', displayName: 'Hydrogen' }]
    }),
    magpieFetchImpl: async () => {
      throw new Error('the native hop must not call the gateway');
    },
    sessionStore: store
  });
  const proxyPort = await listen(server);
  const traj = '44444444-4444-4444-8444-444444444444';
  store.setSessionMode({ cascadeId: traj, mode: 'full' });

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M669',
        request: {
          labels: { trajectory_id: traj },
          systemInstruction: { parts: [{ text: '<plan_execute_protocol>worker</plan_execute_protocol>' }] },
          contents: [{ role: 'user', parts: [{ text: 'run' }] }]
        }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    assert.ok(text.includes('native-ok'));

    assert.equal(captured.length, 1);
    const body = captured[0].request || captured[0];
    const sysText = (body.systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.equal(sysText.includes(WRITING_SEAT), false, 'gemini-lite prefers the user channel, not systemInstruction');
    const headText = body.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.ok(headText.includes('<SYSTEM_MESSAGE>') && headText.includes(WRITING_SEAT));

    const diag = await readDiag(proxyPort);
    assert.ok(String(diag.route || '').startsWith('exec-chain:'), `unexpected route ${diag.route}`);
    assert.equal(diag.injectPos, 'head-user');
    assert.equal(diag.injectChannel, 'user');
    assert.equal(diag.everyTurn, false);
  } finally {
    await close(server);
    await close(upstream);
  }
});

test('an explicit seatChannel=both is the only way the seat lands in two places', async () => {
  const captured = [];
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    syncMode: 'all',
    fallbackToNative: false
  });
  const { placeholder } = pickGatewayPlaceholder(magpieCfg);
  const { server, store } = buildProxy({ magpieCfg, captured, seatText: WRITING_SEAT, seatChannel: 'both' });
  const proxyPort = await listen(server);
  const traj = '55555555-5555-4555-8555-555555555555';
  store.setSessionMode({ cascadeId: traj, mode: 'full' });

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: placeholder,
        request: { labels: { trajectory_id: traj }, contents: [{ role: 'user', parts: [{ text: '写一段' }] }] }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);

    const bodyText = JSON.stringify(captured[0]);
    const occurrences = bodyText.split(WRITING_SEAT).length - 1;
    assert.equal(occurrences, 2, 'both means one copy per channel, never more');

    const sysText = (captured[0].systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    const headText = captured[0].contents[0].parts.map((p) => p.text || '').join('\n');
    assert.ok(sysText.includes(WRITING_SEAT));
    assert.ok(headText.includes(WRITING_SEAT));

    const diag = await readDiag(proxyPort);
    assert.equal(diag.injectChannel, 'both');
  } finally {
    await close(server);
  }
});
