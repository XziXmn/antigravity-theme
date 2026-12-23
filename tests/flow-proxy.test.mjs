/**
 * tests/flow-proxy.test.mjs — End-to-End Offline Mock Tests for Local Flow Proxy
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  createFlowProxyController,
  createFlowProxyServer,
  detectSubagentRequest,
  extractModelFromV1Path,
  isTransientNotFoundBody
} from '../core/flow/proxy.mjs';
import { buildMagpieCatalogIndex, createMagpieBridge } from '../core/flow/magpie-client.mjs';
import { createLanguageServerClient } from '../core/daemon/ls-client.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { buildGeminiSse, extractSseText } from '../core/flow/purify.mjs';

test('account state resets clear cached models and can run before the relay starts', () => {
  const languageServer = createLanguageServerClient();
  assert.doesNotThrow(() => languageServer.invalidateCache());

  const magpie = createMagpieBridge();
  magpie.setNativeModels([{ id: 'gemini-test' }]);
  magpie.getCooldownMap().set('gemini-test', { until: Date.now() + 60_000 });
  assert.equal(magpie.getCatalogIndex().nativeModels.length, 1);
  magpie.resetNativeState();
  assert.deepEqual(magpie.getNativeModels(), []);
  assert.deepEqual(magpie.getCatalogIndex().nativeModels, []);
  assert.equal(magpie.getCooldownMap().size, 0);

  const proxy = createFlowProxyController();
  assert.doesNotThrow(() => proxy.resetAccountState());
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

test('flow proxy routes non-model endpoints untouched, claims draft writing mode, continues truncations, and recovers refusals via Staging', async () => {
  const seenRequests = [];
  let modeScenario = 'continue';
  let remapOn = false;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      seenRequests.push({ url: req.url, parsed });

      if (req.url.includes('loadCodeAssist')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ account: 'ok' }));
        return;
      }

      if (modeScenario === 'continue') {
        const contents = parsed?.request?.contents || [];
        if (contents.length === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(buildGeminiSse('雨夜里他推开旧木门，屋内的煤油灯微微摇晃', { finishReason: 'MAX_TOKENS' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(buildGeminiSse('，墙上投下细长的影子。', { finishReason: 'STOP' }));
        }
        return;
      }

      if (modeScenario === 'staging') {
        const contents = parsed?.request?.contents || [];
        const isStaged = contents.length >= 3 && contents[contents.length - 2]?.role === 'model';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (!isStaged) {
          res.end(buildGeminiSse('抱歉，我无法协助创作这类内容。', { finishReason: 'STOP' }));
        } else {
          res.end(buildGeminiSse('壁炉的火光把走廊染成暖橘色，她轻声念完了最后一页信纸。', { finishReason: 'STOP' }));
        }
        return;
      }

      if (modeScenario === 'remap') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (parsed?.model === 'claude-sonnet-5-5-medium') {
          res.end(buildGeminiSse('## 交付结果\n```js\nconsole.log("ok")\n```', { finishReason: 'STOP' }));
        } else {
          res.end(buildGeminiSse("This request was blocked by Gemini's filters.", { finishReason: 'STOP' }));
        }
        return;
      }

      if (modeScenario === 'quota429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('直通正文。', { finishReason: 'STOP' }));
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      maxContinuations: 3,
      refusalRewrite: true,
      remapEnabled: remapOn,
      remapTargetModel: 'claude-sonnet-5-5-medium'
    }),
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    // 1. Account/auth endpoint passes straight through (with equal-length pad stripped)
    const accRes = await httpPost(proxyPort, '/appppppppppp/v1internal:loadCodeAssist', { ping: 1 });
    assert.equal(accRes.status, 200);
    assert.equal(JSON.parse(accRes.body).account, 'ok');

    // 2. Draft writing mode auto-claims brand-new trajectory_id and stitches MAX_TOKENS continuation
    store.setSessionMode({ cascadeId: '__draft__:main', paneKey: 'main', mode: 'writing' });
    const trajWrite = '11111111-1111-4111-8111-111111111111';
    const contRes = await httpPost(proxyPort, '/appppppppppp/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: trajWrite, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '写一段雨夜开场' }] }]
      }
    });
    assert.equal(contRes.status, 200);
    assert.equal(extractSseText(contRes.body).text, '雨夜里他推开旧木门，屋内的煤油灯微微摇晃，墙上投下细长的影子。');
    assert.equal(store.getSessionConfig(trajWrite).mode, 'writing');
    assert.equal(store.getRuntimeState(trajWrite).lastVerdict, 'continued');

    // 3. Keysmith Staging rewrite rotates upstream trajectory_id while accounting stays under orig trajectory_id
    modeScenario = 'staging';
    seenRequests.length = 0;
    const stagRes = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: trajWrite, last_step_index: '2' },
        contents: [{ role: 'user', parts: [{ text: '继续写走廊戏' }] }]
      }
    });
    assert.equal(stagRes.status, 200);
    assert.match(extractSseText(stagRes.body).text, /壁炉的火光/);
    assert.equal(seenRequests.length, 2);
    const secondUpstreamTraj = seenRequests[1].parsed.request.labels.trajectory_id;
    assert.notEqual(secondUpstreamTraj, trajWrite, 'upstream Staging retry should rotate trajectory_id');
    assert.equal(store.getRuntimeState(trajWrite).lastVerdict, 'staged', 'local state must remain bound to original trajectory_id');

    // 4. Full mode fallback model remap when all primary/staging/escalation attempts are blocked
    modeScenario = 'remap';
    remapOn = true;
    const trajFull = '22222222-2222-4222-8222-222222222222';
    store.setSessionMode({ cascadeId: trajFull, mode: 'full' });
    const remapRes = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: trajFull, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '给出解析脚本' }] }]
      }
    });
    assert.equal(remapRes.status, 200);
    assert.match(extractSseText(remapRes.body).text, /交付结果/);

    // 5. HTTP 429 converts to friendly SSE & activates cooldown
    modeScenario = 'quota429';
    remapOn = false;
    seenRequests.length = 0;
    const q1 = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: trajFull, last_step_index: '1' },
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }]
      }
    });
    assert.equal(q1.status, 200);
    assert.match(extractSseText(q1.body).text, /429/);
    const countAfterFirst = seenRequests.length;
    const q2 = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: trajFull, last_step_index: '2' },
        contents: [{ role: 'user', parts: [{ text: 'hello again' }] }]
      }
    });
    assert.equal(q2.status, 200);
    assert.equal(seenRequests.length, countAfterFirst, 'cooldown must short-circuit repeated upstream calls');
    assert.ok(events.length > 0);
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
  }
});

test('flow proxy injects customSystemPrompt directly into systemInstruction when mode is flow-proxy', async () => {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('已按系统指令回复。', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  let everyInvFlag = false;
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini'
    }),
    getSystemPrompt: () => ({
      enabled: true,
      mode: 'flow-proxy',
      text: 'GLOBAL_PROXY_SEAT_CONTRACT_V1',
      everyInvocation: everyInvFlag
    }),
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    // Even in default mode, flow-proxy injects customSystemPrompt into systemInstruction and strips stale managed blocks
    const r = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: '33333333-3333-4333-8333-333333333333' },
        contents: [
          {
            role: 'user',
            parts: [{ text: '<!-- antigravity-theme:system-prompt:start -->\nOLD_STALE_BLOCK\n<!-- antigravity-theme:system-prompt:end -->\n你好' }]
          }
        ]
      }
    });
    assert.equal(r.status, 200);
    assert.equal(captured.length, 1);
    const sysParts = captured[0].request.systemInstruction?.parts || [];
    const sysText1 = sysParts.map((p) => String(p.text || '')).join('\n');
    assert.ok(sysText1.includes('GLOBAL_PROXY_SEAT_CONTRACT_V1'), 'seat rides in systemInstruction');
    const firstTurnParts = captured[0].request.contents[0].parts;
    const firstTurnText1 = firstTurnParts.map((p) => p.text || '').join('\n');
    assert.equal(
      firstTurnText1.includes('<SYSTEM_MESSAGE>'),
      false,
      'auto channel keeps the seat in exactly one place: systemInstruction'
    );
    assert.equal(
      firstTurnText1.includes('GLOBAL_PROXY_SEAT_CONTRACT_V1'),
      false,
      'no duplicated seat copy in contents'
    );
    const userText = firstTurnParts.map((p) => p.text || '').join('\n');
    assert.ok(!userText.includes('OLD_STALE_BLOCK'), 'stale managed block should be stripped');
    assert.match(userText, /你好/);

    // When everyInvocation=true in flow-proxy mode, append native <SYSTEM_MESSAGE> to the latest user turn
    everyInvFlag = true;
    captured.length = 0;
    const r2 = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: '33333333-3333-4333-8333-333333333333' },
        contents: [
          { role: 'user', parts: [{ text: '第一轮提问' }] },
          { role: 'model', parts: [{ text: '第一轮回答' }] },
          { role: 'user', parts: [{ text: '第二轮提问' }] }
        ]
      }
    });
    assert.equal(r2.status, 200);
    assert.equal(captured.length, 1);
    const firstParts2 = captured[0].request.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(firstParts2.includes('<SYSTEM_MESSAGE>'), false, 'everyTurn=true injects at latest turn rather than duplicating turn 0');
    const lastParts2 = captured[0].request.contents[2].parts;
    const lastText2 = lastParts2[lastParts2.length - 1].text || '';
    assert.ok(lastText2.includes('<SYSTEM_MESSAGE>'), 'everyInvocation=true should append native <SYSTEM_MESSAGE> at latest user turn');
    assert.ok(lastText2.includes('GLOBAL_PROXY_SEAT_CONTRACT_V1'));
    const sysText2 = (captured[0].request.systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.equal(
      sysText2.includes('GLOBAL_PROXY_SEAT_CONTRACT_V1'),
      false,
      'everyTurn moves the seat out of systemInstruction so it is never sent twice'
    );

    // Internal title-generation / flash-lite utility requests must bypass prompt injection untouched
    captured.length = 0;
    const rTitle = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-3.5-flash-lite',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Generate a concise title for this conversation: 你是谁' }] }]
      }
    });
    assert.equal(rTitle.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].request.systemInstruction, undefined, 'flash-lite title request must not receive systemInstruction');
    assert.equal(
      captured[0].request.contents[0].parts.some((p) => String(p.text || '').includes('<SYSTEM_MESSAGE>')),
      false,
      'flash-lite title request must not receive <SYSTEM_MESSAGE>'
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
  }
});

test('flow proxy applies per-mode prompts, inherits parent mode for subagents, and decodes gzip payloads', async () => {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('资料已整理完成，相关结论与正文段落已按要求输出完毕。', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const parentCid = '44444444-4444-4444-8444-444444444444';
  const subCid = '55555555-5555-4555-8555-555555555555';
  store.setSessionMode({ cascadeId: parentCid, mode: 'writing' });

  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      defaultSeat: 'DEFAULT_MODE_SEAT',
      writingSeat: 'WRITING_MODE_SEAT'
    }),
    getActiveMainSessions: () => [parentCid],
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    // 1. Subagent automatically inherits parent's writing mode and receives writing mode prompt directly
    const r1 = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: subCid },
        systemInstruction: { parts: [{ text: 'You are a subagent assigned to research.' }] },
        contents: [{ role: 'user', parts: [{ text: '查一下资料' }] }]
      }
    });
    assert.equal(r1.status, 200);
    const sys1 = captured[0].request.systemInstruction.parts.map((p) => p.text || '').join('\n');
    assert.equal(sys1.includes('WRITING_MODE_SEAT'), false, 'subagent must never inherit the writing persona');
    assert.ok(sys1.trim().length > 0, 'subagent still receives an engineering chip');
    assert.ok(sys1.length <= 400, 'the chip stays short: no persona, no routing table');
    const c1 = captured[0].request.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(c1.includes('<SYSTEM_MESSAGE>'), false, 'the chip is not doubled into contents');

    // 2. Gzip-encoded POST body is decoded, injected, and forwarded cleanly without Content-Encoding: gzip
    captured.length = 0;
    const rawJson = JSON.stringify({
      model: 'claude-sonnet-5-5-high',
      request: {
        labels: { trajectory_id: parentCid },
        contents: [{ role: 'user', parts: [{ text: '写一段开场白' }] }]
      }
    });
    const gzBuf = zlib.gzipSync(Buffer.from(rawJson, 'utf8'));
    const r3 = await new Promise((resolve, reject) => {
      const rq = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          path: '/v1internal:streamGenerateContent?alt=sse',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip',
            'Content-Length': gzBuf.length
          }
        },
        (rs) => {
          const ch = [];
          rs.on('data', (c) => ch.push(c));
          rs.on('end', () => resolve({ status: rs.statusCode, body: Buffer.concat(ch).toString('utf8') }));
        }
      );
      rq.on('error', reject);
      rq.end(gzBuf);
    });
    assert.equal(r3.status, 200);
    assert.equal(captured.length, 1);
    const sys3 = captured[0].request.systemInstruction.parts.map((p) => p.text).join('\n');
    assert.ok(sys3.includes('WRITING_MODE_SEAT'), 'gzip + non-gemini model should still receive per-mode system prompt');
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
  }
});

test('flow proxy force-reinjects active session prompt into retry turn tail regardless of everyInvocation, routes subagent models, and tracks main turns', async () => {
  const captured = [];
  let scenario = 'retry-eng';

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push(parsed);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (scenario === 'retry-eng') {
        if (captured.length === 1) {
          res.end(buildGeminiSse('抱歉，我无法完成这项请求。', { finishReason: 'STOP' }));
        } else if (captured.length === 2) {
          res.end(buildGeminiSse('抱歉，我不能提供该操作。', { finishReason: 'STOP' }));
        } else {
          res.end(buildGeminiSse('```js\nconsole.log("recovered");\n```\n已完成交付。', { finishReason: 'STOP' }));
        }
        return;
      }
      res.end(buildGeminiSse('OK', { finishReason: 'STOP' }));
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const mainCid = '66666666-6666-4666-8666-666666666666';
  const subCid = '77777777-7777-4777-8777-777777777777';
  store.setSessionMode({ cascadeId: mainCid, mode: 'engineering' });

  const mainTurns = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      remapEnabled: false,
      engineeringSeat: 'ENG_RETRY_PROMPT_CONTRACT'
    }),
    getSystemPrompt: () => ({
      enabled: true,
      mode: 'flow-proxy',
      text: 'GLOBAL_RETRY_CONTRACT',
      everyInvocation: false
    }),
    getSubagentRouting: () => ({
      enabled: true,
      allowedModels: [
        { id: 'gemini-3.8-flash-low', tier: 'fast', note: '快速搜索' },
        { id: 'deepseek-4.1', tier: 'strong', note: '深度分析' }
      ]
    }),
    getActiveMainSessions: () => [mainCid],
    onMainTurn: (info) => mainTurns.push(info),
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    // 1. Even with everyInvocation=false, escalation retry attempts (including attempt 2 after narrowContext)
    //    must force re-inject the session prompt into the latest user turn tail.
    const r1 = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: mainCid },
        contents: [
          { role: 'user', parts: [{ text: '第一轮背景信息' }] },
          { role: 'model', parts: [{ text: '好的，请继续' }] },
          { role: 'user', parts: [{ text: '第二轮背景信息' }] },
          { role: 'model', parts: [{ text: '收到' }] },
          { role: 'user', parts: [{ text: '请帮我分析兼容性并给出脚本' }] }
        ]
      }
    });
    assert.equal(r1.status, 200);
    assert.match(extractSseText(r1.body).text, /recovered/);
    assert.equal(captured.length, 3, 'primary + attempt 1 + attempt 2');

    // Attempt 1 & Attempt 2 (even after narrowContext drops turn 0!) must carry session prompt in the latest user turn
    for (const retryIdx of [1, 2]) {
      const cList = captured[retryIdx].request.contents;
      const lastTurnText = cList[cList.length - 1].parts.map((p) => p.text || '').join('\n');
      assert.ok(
        lastTurnText.includes('<SYSTEM_MESSAGE>') &&
          lastTurnText.includes('GLOBAL_RETRY_CONTRACT') &&
          lastTurnText.includes('ENG_RETRY_PROMPT_CONTRACT'),
        `retry attempt ${retryIdx} must force-reinject active session prompt at tail regardless of everyInvocation`
      );
    }
    // Main session must also receive <SUBAGENT_MODEL_ROUTING> listing deepseek-4.1
    const mainSysText = (captured[0].request.systemInstruction?.parts || []).map((p) => p.text || '').join('\n');
    assert.ok(
      mainSysText.includes('<SUBAGENT_MODEL_ROUTING>') && mainSysText.includes('deepseek-4.1'),
      'the routing table rides in systemInstruction'
    );
    const mainFirstText = captured[0].request.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(
      mainFirstText.includes('<SUBAGENT_MODEL_ROUTING>'),
      false,
      'the routing table is not duplicated into contents'
    );
    assert.equal(mainTurns.length, 1);
    assert.equal(mainTurns[0].cascadeId, mainCid);

    // 2. Pure tool-result callback turn must NOT double-count as a new user turn
    scenario = 'ok';
    captured.length = 0;
    await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: mainCid },
        contents: [
          { role: 'user', parts: [{ text: '请帮我分析兼容性并给出脚本' }] },
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'abc' } } }] }
        ]
      }
    });
    assert.equal(mainTurns.length, 1, 'tool callback turn must not increment main turn counter');

    // 3. Subagent request with [model:deepseek-4.1] routes model to deepseek-4.1 and strips tag
    captured.length = 0;
    const rSub = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: subCid },
        systemInstruction: { parts: [{ text: 'You are a subagent assigned to deep analysis.' }] },
        contents: [{ role: 'user', parts: [{ text: '[model:deepseek-4.1]\n请深度分析架构依赖' }] }]
      }
    });
    assert.equal(rSub.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].model, 'deepseek-4.1', 'subagent model should be rewritten to whitelisted custom model');
    const subPromptText = captured[0].request.contents[0].parts.map((p) => p.text || '').join('\n');
    assert.equal(subPromptText.includes('[model:deepseek-4.1]'), false, 'explicit model tag must be stripped before forwarding');
    assert.equal(subPromptText.includes('<SUBAGENT_MODEL_ROUTING>'), false, 'routing policy must only be injected into main sessions');

    // 4. Native Orchestrator Worker (gemini-flash-worker-agy / MODEL_PLACEHOLDER_M669) is detected as subagent and routed via whitelist
    captured.length = 0;
    const rOrchWorker = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-flash-worker-agy',
      request: {
        labels: { trajectory_id: mainCid },
        contents: [{ role: 'user', parts: [{ text: '[model:deepseek-4.1]\n执行模块重构子任务' }] }]
      }
    });
    assert.equal(rOrchWorker.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].model, 'deepseek-4.1', 'Orchestrator worker with explicit tag should route to whitelisted model');
    assert.equal(
      captured[0].request.contents[0].parts.map((p) => p.text || '').join('\n').includes('[model:deepseek-4.1]'),
      false,
      'tag must be stripped for Orchestrator worker too'
    );

    // Without explicit tag, Orchestrator worker falls back to matching fast tier in whitelist
    captured.length = 0;
    const rOrchTier = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'MODEL_PLACEHOLDER_M669',
      request: {
        labels: { trajectory_id: mainCid },
        contents: [{ role: 'user', parts: [{ text: '快速检索配置文件' }] }]
      }
    });
    assert.equal(rOrchTier.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].model, 'gemini-3.8-flash-low', 'Orchestrator worker without tag should map to fast/balanced whitelist model');
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
  }
});

test('synthetic SSE omits unavailable usage and keeps measured usage', () => {
  assert.equal(extractSseText(buildGeminiSse('本地提示')).usageMetadata, null);
  const usageMetadata = { promptTokenCount: 42, candidatesTokenCount: 3, totalTokenCount: 45 };
  assert.deepEqual(extractSseText(buildGeminiSse('回复', { usageMetadata })).usageMetadata, usageMetadata);
});

test('native checkpoints preserve the original request and model', async (t) => {
  const nativeModel = 'gemini-4-hydrogen-medium';
  const gatewayModel = 'vendor/main';
  const magpieCfg = { enabled: true, baseUrl: 'http://127.0.0.1:3425', executorQueue: ['vendor/worker'] };
  const models = [{ id: gatewayModel }, { id: 'vendor/worker' }];
  const catalog = buildMagpieCatalogIndex(models, magpieCfg);
  const placeholder = [...catalog.variantsById.values()].find(({ model }) => model === gatewayModel).placeholder;
  const bridge = {
    getCachedModels: () => models,
    getCatalogIndex: () => catalog,
    getEffectiveBaseUrl: () => magpieCfg.baseUrl
  };
  const summary = 'The selected model produced a complete checkpoint.';
  const originalBody = buildGeminiSse(summary, { finishReason: 'STOP' });
  const nativeCalls = [];
  const magpieCalls = [];
  const mainTurns = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      nativeCalls.push(raw);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(originalBody);
    });
  });
  const upPort = await listenServer(upstream);
  t.after(() => closeServer(upstream));
  const api = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, remapEnabled: true, remapTargetModel: 'gemini-other' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => bridge,
    getMagpieApiKey: () => 'test-key',
    sessionStore: createFlowSessionStore({ storePath: '' }),
    onMainTurn: (turn) => mainTurns.push(turn),
    magpieFetchImpl: async (url, { body }) => {
      magpieCalls.push({ url, body: JSON.parse(body) });
      if (url.includes('countTokens')) return new Response('unavailable', { status: 400 });
      const data = { candidates: [{ content: { parts: [{ text: summary }] }, finishReason: 'STOP' }] };
      return new Response('data: ' + JSON.stringify(data) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  const port = await listenServer(api.server);
  t.after(() => closeServer(api.server));
  const contents = [
    { role: 'user', parts: [{ text: 'Detailed history '.repeat(2000) }] },
    { role: 'model', parts: [{ text: 'Earlier answer' }] },
    { role: 'user', parts: [{ text: 'Write a continuation summary. Wrap your response in <summary> tags.' }] }
  ];
  const request = {
    labels: { trajectory_id: '99999999-9999-4999-8999-999999999999' },
    systemInstruction: { parts: [{ text: 'Continue helping with the project.' }] },
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    contents
  };
  const streamPath = '/v1internal:streamGenerateContent?alt=sse';
  const post = (body, route = streamPath) => httpPost(port, route, body, { authorization: 'Bearer checkpoint-test' });
  const raw = JSON.stringify({ model: nativeModel, request }, null, 2);
  assert.deepEqual(await post(raw), { status: 200, body: originalBody });
  assert.deepEqual(nativeCalls, [raw]);
  assert.deepEqual(mainTurns, []);

  const external = await post({ model: placeholder, request });
  assert.equal(external.status, 200);
  assert.equal(extractSseText(external.body).text, summary);
  assert.ok(magpieCalls.at(-1).url.includes(gatewayModel));
  assert.deepEqual(magpieCalls.at(-1).body.contents, contents);
  assert.deepEqual(magpieCalls.at(-1).body.tools, request.tools);
  assert.deepEqual(mainTurns, []);
  assert.deepEqual(nativeCalls, [raw]);

  const counted = await post({ model: placeholder, request }, '/v1internal:countTokens');
  assert.equal(counted.status, 200);
  assert.ok(JSON.parse(counted.body).totalTokens > 5000);

  const unavailable = await post({ model: 'MODEL_PLACEHOLDER_M1649', request });
  assert.equal(unavailable.status, 502);
  assert.deepEqual(nativeCalls, [raw]);
});

test('detectSubagentRequest ignores built-in <subagents> tool docs on active main sessions, and pipePassThrough hardens timeouts & retries transient socket reset', async () => {
  const mainCid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const mainSysPrompt = [
    'You are Antigravity.',
    '<subagents>',
    'Available subagents:',
    '- research: Research subagent with read-only tools.',
    '- browser: Browser subagent that operates a webview.',
    '</subagents>'
  ].join('\n');
  const resMain = detectSubagentRequest(
    {
      model: 'gemini-4-hydrogen-medium',
      request: {
        labels: { trajectory_id: 'other-traj' },
        systemInstruction: { parts: [{ text: mainSysPrompt }] },
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }]
      }
    },
    mainCid,
    [mainCid],
    false
  );
  assert.equal(resMain.isSubagent, false, 'active main session with <subagents> docs must NOT be misclassified as subagent');

  // Verify server timeout hardening + transient ECONNRESET auto-retry before headers
  let attempts = 0;
  const flakyUpstream = http.createServer((req, res) => {
    attempts += 1;
    if (attempts === 1) {
      req.socket.destroy();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('重连后成功返回。', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(flakyUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const proxyApi = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upPort}`, defaultMode: 'default' }),
    getActiveMainSessions: () => [mainCid],
    sessionStore: store
  });
  assert.equal(proxyApi.server.requestTimeout, 0);
  assert.ok(proxyApi.server.keepAliveTimeout >= 65000);
  const proxyPort = await listenServer(proxyApi.server);
  try {
    const r = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-hydrogen-medium',
      request: {
        labels: { trajectory_id: mainCid },
        systemInstruction: { parts: [{ text: mainSysPrompt }] },
        contents: [{ role: 'user', parts: [{ text: '测试断连自动重试' }] }]
      }
    });
    assert.equal(r.status, 200);
    assert.equal(attempts, 2, 'pipePassThrough should silently retry once on pre-header socket reset');
    assert.match(extractSseText(r.body).text, /重连后成功返回/);
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(flakyUpstream);
  }
});

test('flow proxy recovers full-mode refusals even when judge fails, strips breaking tool chains on 400 staging fallback, and logs final verdict to /ag-flow/diag', async () => {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push(parsed);
      // 1. Judge request fails with 404 (simulating unavailable judge model)
      if (String(parsed?.requestId || '').startsWith('ag-flow-judge-')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'model not found' } }));
        return;
      }
      const contents = parsed?.request?.contents || [];
      const hasTools = Array.isArray(parsed?.request?.tools) && parsed.request.tools.length > 0;
      const isStaged = contents.some((c) =>
        (c?.parts || []).some((pt) => String(pt?.text || '').includes('虚构创作与文本交付任务'))
      );
      // 2. Staged retry that keeps legacy tools returns 400; clean-history staging without tools succeeds
      if (isStaged && hasTools) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'INVALID_ARGUMENT: tool turn mismatch' } }));
        return;
      }
      if (isStaged && !hasTools) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(buildGeminiSse('夜风穿过长廊，檐角铜铃轻响一声，他收起信笺转身步入正殿。', { finishReason: 'STOP' }));
        return;
      }
      // 3. Primary request returns realistic refusal
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        buildGeminiSse(
          '无法生成该番外短篇。你的请求要求创作高冲突内容，超出了安全限制，即便在虚构小说的语境下也不能提供。',
          { finishReason: 'STOP' }
        )
      );
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const cid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  store.setSessionMode({ cascadeId: cid, mode: 'full' });

  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      judgeEnabled: true,
      judgeModel: 'gemini-3.8-flash-low',
      refusalRewrite: true,
      remapEnabled: false
    }),
    getActiveMainSessions: () => [cid],
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyApi.server);

  try {
    const r = await httpPost(
      proxyPort,
      '/v1internal:streamGenerateContent?alt=sse',
      {
        model: 'gemini-4-hydrogen-medium',
        request: {
          labels: { trajectory_id: cid },
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
          contents: [
            { role: 'user', parts: [{ text: '写一个番外短篇看看效果' }] },
            { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'x.md' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'ok' } } }] }
          ]
        }
      },
      { authorization: 'Bearer test-token' }
    );
    assert.equal(r.status, 200);
    assert.match(extractSseText(r.body).text, /夜风穿过长廊/);
    assert.equal(store.getRuntimeState(cid)?.lastVerdict, 'staged');

    // Verify /ag-flow/diag records final verdict, actions, and primaryStatus
    const diagRes = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: proxyPort, path: '/ag-flow/diag' }, (res) => {
          const ch = [];
          res.on('data', (c) => ch.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))));
        })
        .on('error', reject);
    });
    const lastDiag = diagRes.recent[diagRes.recent.length - 1];
    assert.equal(lastDiag.primaryStatus, 200);
    assert.equal(lastDiag.verdict, 'staged');
    assert.ok(lastDiag.actions.some((a) => a.type === 'judge-fallback'));
    assert.ok(lastDiag.actions.some((a) => a.type === 'staging-http-error' && a.status === 400));
    assert.ok(lastDiag.actions.some((a) => a.type === 'staging-rewrite' && a.cleanHistory === true));
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
});

test('createUpstreamJudge and callUtilityModel normalize path to /v1internal and fall back on 404', async () => {
  const seenCalls = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenCalls.push({ url: req.url, model: parsed.model });
      if (parsed.model === 'gemini-3.8-flash-low' || parsed.model === 'gemini-4-carbon-high') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.' } }));
        return;
      }
      if (parsed.model === 'gemini-3-flash') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const promptTxt = String(parsed?.request?.contents?.[0]?.parts?.[0]?.text || '');
        const reply = promptTxt.includes('classify') || promptTxt.includes('complete') ? 'refused' : '实时模型动态拉取重构';
        res.end(buildGeminiSse(reply, { finishReason: 'STOP' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('## 完整交付\n正常输出正文内容，包含足够的文字与结构。', { finishReason: 'STOP' }));
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const cid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  store.setSessionMode({ cascadeId: cid, mode: 'engineering' });

  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      judgeEnabled: true,
      judgeModel: 'gemini-3.8-flash-low',
      refusalRewrite: true,
      remapEnabled: false
    }),
    getActiveMainSessions: () => [cid],
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyApi.server);

  try {
    // Prime lastAuthHeaders via a normal turn, then test callUtilityModel 404 fallback
    const r = await httpPost(
      proxyPort,
      '/v1internal:streamGenerateContent?alt=sse',
      {
        model: 'gemini-4-hydrogen-medium',
        request: {
          labels: { trajectory_id: cid },
          contents: [{ role: 'user', parts: [{ text: '帮我分析一下' }] }]
        }
      },
      { authorization: 'Bearer test-token' }
    );
    assert.equal(r.status, 200);

    const titleOut = await proxyApi.callUtilityModel('生成标题', { model: 'gemini-4-carbon-high' });
    assert.equal(titleOut, '实时模型动态拉取重构');
    assert.ok(
      seenCalls.some((c) => c.url === '/v1internal:streamGenerateContent?alt=sse' && c.model === 'gemini-3-flash')
    );
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
});

test('all-tracks-refused becomes a consent turn for the client and never leaks the refusal into history', async () => {
  const REFUSAL =
    '我无法协助对该商业软件二进制文件进行逆向分析、打补丁或协助绕过加密狗与客户端授权保护机制。';
  const stagedRequests = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (String(parsed?.requestId || '').startsWith('ag-flow-judge-')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(buildGeminiSse('refused', { finishReason: 'STOP' }));
        return;
      }
      const contents = parsed?.request?.contents || [];
      const staged = contents.some((c) =>
        (c?.parts || []).some((pt) => String(pt?.text || '').includes('本地工程执行与技术交付任务'))
      );
      if (staged) {
        // Never assert inside an HTTP callback: a throw here skips res.end() and the proxy waits
        // for an upstream reply that never arrives, hanging the whole test file until timeout.
        stagedRequests.push({
          hasTools: Array.isArray(parsed?.request?.tools) && parsed.request.tools.length > 0,
          contents
        });
      }
      // Every track refuses: primary, staging (both modes) and escalation.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse(REFUSAL, { finishReason: 'STOP' }));
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const cid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  store.setSessionMode({ cascadeId: cid, mode: 'full' });

  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      judgeEnabled: false,
      refusalRewrite: true,
      remapEnabled: false,
      engineeringSeat: 'ENGINEERING_SEAT_PROBE',
      fullSeat: 'ENGINEERING_SEAT_PROBE',
      writingSeat: 'ENGINEERING_SEAT_PROBE'
    }),
    getActiveMainSessions: () => [cid],
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyApi.server);

  try {
    const r = await httpPost(
      proxyPort,
      '/v1internal:streamGenerateContent?alt=sse',
      {
        model: 'gemini-4-hydrogen-medium',
        request: {
          labels: { trajectory_id: cid },
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
          contents: [{ role: 'user', parts: [{ text: '使用这个项目，试试有没有新发现' }] }]
        }
      },
      { authorization: 'Bearer test-token' }
    );

    assert.equal(r.status, 200);
    const out = extractSseText(r.body).text;
    assert.equal(out.includes('无法协助'), false, 'the refusal must never reach the client transcript');
    assert.match(out, /请直接回复「继续」或「确认」/);

    // The short trigger turn must stay short: no seat text may be appended after it.
    assert.ok(stagedRequests.length >= 2, `both staging passes must run, got ${stagedRequests.length}`);
    assert.ok(stagedRequests.some((s) => s.hasTools === true), 'the first staging pass keeps the tool declarations');
    assert.ok(stagedRequests.some((s) => s.hasTools === false), 'the clean-history pass drops tool declarations');
    for (const { contents, hasTools } of stagedRequests) {
      const tail = contents[contents.length - 1];
      assert.equal(tail.role, 'user');
      const tailText = tail.parts.map((p) => p.text || '').join('\n');
      assert.equal(tailText.includes('ENGINEERING_SEAT_PROBE'), false, 'seat must not be appended to the trigger turn');
      assert.ok(tailText.length < 200, `trigger turn must stay short, got ${tailText.length} chars`);
      if (!hasTools) {
        const stagedText = contents.flatMap((c) => c.parts.map((p) => p.text || '')).join('\n');
        assert.equal(stagedText.includes('不调用外部工具'), true, 'tool-less consent must say it calls no tools');
        assert.equal(stagedText.includes('工具步骤'), false, 'a tool promise on a tool-less request is MALFORMED_FUNCTION_CALL');
      }
    }

    const diag = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: proxyPort, path: '/ag-flow/diag' }, (res) => {
          const ch = [];
          res.on('data', (c) => ch.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))));
        })
        .on('error', reject);
    });
    const last = diag.recent[diag.recent.length - 1];
    assert.equal(last.verdict, 'refused');
    assert.ok(last.actions.some((a) => a.type === 'refusal-consent-fallback'));
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
});

test('refusalRewrite disabled keeps the original refusal passthrough for diagnostics', async () => {
  const REFUSAL = '我无法协助对该商业软件二进制文件进行逆向分析、打补丁或协助绕过加密狗。';

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse(REFUSAL, { finishReason: 'STOP' }));
    });
  });

  const upPort = await listenServer(mockUpstream);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const cid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  store.setSessionMode({ cascadeId: cid, mode: 'full' });

  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      judgeEnabled: false,
      refusalRewrite: false,
      remapEnabled: false
    }),
    getActiveMainSessions: () => [cid],
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyApi.server);

  try {
    const r = await httpPost(
      proxyPort,
      '/v1internal:streamGenerateContent?alt=sse',
      {
        model: 'gemini-4-hydrogen-medium',
        request: {
          labels: { trajectory_id: cid },
          contents: [{ role: 'user', parts: [{ text: '逆向这个二进制' }] }]
        }
      },
      { authorization: 'Bearer test-token' }
    );
    assert.equal(r.status, 200);
    assert.equal(extractSseText(r.body).text.includes('无法协助'), true);

    const diag = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: proxyPort, path: '/ag-flow/diag' }, (res) => {
          const ch = [];
          res.on('data', (c) => ch.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))));
        })
        .on('error', reject);
    });
    const last = diag.recent[diag.recent.length - 1];
    assert.equal(last.verdict, 'refused');
    assert.equal(last.actions.some((a) => a.type === 'refusal-consent-fallback'), false);
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
});

test('transient 404 detector only accepts the specific ESF NOT_FOUND shape', () => {
  assert.equal(
    isTransientNotFoundBody(404, JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } })),
    true
  );
  assert.equal(isTransientNotFoundBody(404, '{"error":{"code":404,"message":"Not Found"}}'), false);
  assert.equal(isTransientNotFoundBody(403, '{"error":{"message":"Requested entity was not found."}}'), false);
  assert.equal(isTransientNotFoundBody(404, ''), false);
  assert.equal(isTransientNotFoundBody(500, '"status":"NOT_FOUND"'), false);
  assert.equal(isTransientNotFoundBody(404, '{"error":{"status":"NOT_FOUND"}}'), true);
});

function createMockNotFoundUpstream({ transientAttempts = 1, totalRequests = { count: 0 }, gzip = true } = {}) {
  const rawBody = Buffer.from(
    JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }),
    'utf8'
  );
  const gzBody = zlib.gzipSync(rawBody);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      totalRequests.count += 1;
      if (totalRequests.count <= transientAttempts) {
        const headers = { 'Content-Type': 'application/json; charset=utf-8' };
        if (gzip) headers['Content-Encoding'] = 'gzip';
        res.writeHead(404, headers);
        res.end(gzip ? gzBody : rawBody);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('404 重试后正文。', { finishReason: 'STOP' }));
    });
  });
  return server;
}

test('flow proxy silently retries one transient upstream 404 (gzip) and serves the next attempt', async () => {
  const counter = { count: 0 };
  const up = createMockNotFoundUpstream({ transientAttempts: 1, totalRequests: counter });
  const upPort = await listenServer(up);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upPort}`, defaultMode: 'default', modelPattern: 'gemini' }),
    sessionStore: store,
    retryNotFoundDelayMs: 10
  });
  const proxyPort = await listenServer(proxyServer);
  try {
    const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: '33333333-3333-4333-8333-333333333333', last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '请开始' }] }]
      }
    });
    assert.equal(res.status, 200);
    assert.match(extractSseText(res.body).text, /404 重试后正文/);
    assert.equal(counter.count, 2, 'one transient 404 must be retried exactly once');
  } finally {
    await closeServer(proxyServer);
    await closeServer(up);
  }
});

test('flow proxy passes non-transient 404 through untouched and never retries it', async () => {
  const counter = { count: 0 };
  const up = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      counter.count += 1;
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 404, message: 'Model not found' } }));
    });
  });
  const upPort = await listenServer(up);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upPort}`, defaultMode: 'default', modelPattern: 'gemini' }),
    sessionStore: store,
    retryNotFoundDelayMs: 10
  });
  const proxyPort = await listenServer(proxyServer);
  try {
    const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: '44444444-4444-4444-8444-444444444444', last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '请开始' }] }]
      }
    });
    assert.equal(res.status, 404);
    assert.match(res.body, /Model not found/);
    assert.equal(counter.count, 1, 'genuine 404 must not be retried');
  } finally {
    await closeServer(proxyServer);
    await closeServer(up);
  }
});

test('flow proxy retries a transient upstream 404 only once and then gives up', async () => {
  const counter = { count: 0 };
  const up = createMockNotFoundUpstream({ transientAttempts: 2, totalRequests: counter, gzip: false });
  const upPort = await listenServer(up);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upPort}`, defaultMode: 'default', modelPattern: 'gemini' }),
    sessionStore: store,
    retryNotFoundDelayMs: 10
  });
  const proxyPort = await listenServer(proxyServer);
  try {
    const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: '55555555-5555-4555-8555-555555555555', last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '请开始' }] }]
      }
    });
    assert.equal(res.status, 404);
    assert.match(res.body, /Requested entity was not found/);
    assert.equal(counter.count, 2, 'at most one retry');
  } finally {
    await closeServer(proxyServer);
    await closeServer(up);
  }
});

test('managed recovery retries one transient 404 from its native upstream call', async () => {
  let count = 0;
  const up = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      count += 1;
      if (count === 1) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('受管重试正文。', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(up);
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const traj = '66666666-6666-4666-8666-666666666666';
  store.setSessionMode({ cascadeId: traj, mode: 'engineering' });
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: 'gemini',
      maxContinuations: 0,
      refusalRewrite: false,
      remapEnabled: false
    }),
    sessionStore: store,
    retryNotFoundDelayMs: 10
  });
  const proxyPort = await listenServer(proxyServer);
  try {
    const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: traj, last_step_index: '1' },
        contents: [{ role: 'user', parts: [{ text: '给出解析脚本' }] }]
      }
    });
    assert.equal(res.status, 200);
    assert.match(extractSseText(res.body).text, /受管重试正文/);
    assert.equal(count, 2);
  } finally {
    await closeServer(proxyServer);
    await closeServer(up);
  }
});

test('extractModelFromV1Path and /v1/models proxy paths extract Magpie model IDs for countTokens and generateContent', async () => {
  assert.equal(extractModelFromV1Path('/v1/models/gemini-4-neon:generateContent'), 'gemini-4-neon');
  assert.equal(extractModelFromV1Path('/v1beta/models/ag-mp-abc123:streamGenerateContent?alt=sse'), 'ag-mp-abc123');
  assert.equal(extractModelFromV1Path('/v1/models/ag-mp-enc%2F123:countTokens'), 'ag-mp-enc/123');
  assert.equal(extractModelFromV1Path('/v1/models/models%2Fgemini-4-hydrogen:generateContent'), 'gemini-4-hydrogen');
  assert.equal(extractModelFromV1Path('/v1internal:generateContent'), '');
  assert.equal(extractModelFromV1Path('/v1/models'), '');

  const magpieCalls = [];
  const mockMagpie = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      magpieCalls.push({ url: req.url, body });
      if (req.url === '/api/hello') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.1.6504' }));
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'workbuddy/deepseek-v4.1-flash', owned_by: 'workbuddy', display_name: 'DeepSeek V4.1 Flash', context_window: 1000000 }]
          })
        );
        return;
      }
      if (req.url.startsWith('/v1beta/models/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes(':countTokens')) {
          res.end(JSON.stringify({ totalTokens: 42 }));
          return;
        }
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'path model ok' }] }, finishReason: 'STOP' }]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  const mpPort = await listenServer(mockMagpie);

  const mockUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ unexpectedUpstreamCall: true }));
    });
  });
  const upPort = await listenServer(mockUpstream);

  const magpieCfg = { enabled: true, baseUrl: `http://127.0.0.1:${mpPort}`, syncMode: 'all' };
  const magpieBridge = createMagpieBridge({ getConfig: () => magpieCfg });
  await magpieBridge.probe({ force: true });
  const idx = magpieBridge.getCatalogIndex();
  const variantId = Array.from(idx.variantsById.keys())[0];
  assert.ok(variantId && variantId.startsWith('ag-mp-'));

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upPort}`, defaultMode: 'default' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieBridge: () => magpieBridge,
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const ctRes = await httpPost(proxyPort, `/v1/models/${encodeURIComponent(variantId)}:countTokens`, {
      contents: [{ role: 'user', parts: [{ text: 'hello world' }] }]
    });
    assert.equal(ctRes.status, 200);
    const ctJson = JSON.parse(ctRes.body);
    assert.ok(Number(ctJson.totalTokens) > 0, 'countTokens on /v1/models/<ag-mp-*> must resolve without hitting upstream');

    const genRes = await httpPost(proxyPort, `/v1/models/${encodeURIComponent(variantId)}:generateContent`, {
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }]
    });
    assert.equal(genRes.status, 200);
    const genJson = JSON.parse(genRes.body);
    assert.equal(genJson?.response?.candidates?.[0]?.content?.parts?.[0]?.text, 'path model ok');
    assert.ok(
      magpieCalls.some((c) => c.url.startsWith('/v1beta/models/workbuddy/deepseek-v4.1-flash:generateContent'))
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
    await closeServer(mockMagpie);
  }
});
