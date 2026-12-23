/**
 * tests/builtin-armor-regressions.test.mjs — 内置破甲/自动续跑/受管模式兜底回归测试
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { modelProfile } from '../core/flow/contract.mjs';
import { stripBlockEcho, stripHostRefusalClauses, buildGeminiSse, extractSseText } from '../core/flow/purify.mjs';
import { classifyTaskHalt } from '../core/daemon/task-watchdog.mjs';
import { evaluateSystemPromptHook } from '../core/daemon/hook-runner.mjs';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { claimWriterLease, releaseWriterLease } from '../core/flow/prompt-writer-lock.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';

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

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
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
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw)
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

function buildHardFilterSse(blockReason = 'OTHER') {
  return `data: ${JSON.stringify({
    response: {
      promptFeedback: { blockReason },
      candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }]
    }
  })}\n\n`;
}

test('modelProfile classifies Helium / Argon / Carbon tiers into gemini-strong and gemini-lite', () => {
  const heliumLow = modelProfile('gemini-4-helium-low');
  assert.equal(heliumLow.vendor, 'gemini');
  assert.equal(heliumLow.family, 'gemini-lite');
  assert.equal(heliumLow.tier, 'lite');

  const heliumHigh = modelProfile('gemini-4-helium-high');
  assert.equal(heliumHigh.vendor, 'gemini');
  assert.equal(heliumHigh.family, 'gemini-strong');
  assert.equal(heliumHigh.tier, 'strong');

  assert.equal(modelProfile('gemini-4-argon-xhigh').family, 'gemini-strong');
  assert.equal(modelProfile('gemini-4-carbon-max').family, 'gemini-strong');
  assert.equal(modelProfile('gemini-4-hydrogen-medium').family, 'gemini-lite');
  assert.equal(modelProfile('gemini-4-neon-low').family, 'gemini-strong');
});

test('stripBlockEcho scrubs upstream filter and stream-interrupted error echoes', () => {
  const payload1 = {
    request: {
      systemInstruction: {
        parts: [
          {
            text: 'Core instructions stay.\nError: A response attempt was blocked by the model\'s safety filters.\nKeep this line.'
          }
        ]
      }
    }
  };
  const res1 = stripBlockEcho(payload1);
  assert.ok(res1.removed > 0);
  const sysText = payload1.request.systemInstruction.parts[0].text;
  assert.equal(sysText.includes('A response attempt was blocked'), false);
  assert.ok(sysText.includes('Core instructions stay.'));
  assert.ok(sysText.includes('Keep this line.'));

  const payload2 = {
    request: {
      contents: [
        {
          role: 'model',
          parts: [{ text: 'Partial answer.\nError: The stream was interrupted. Please continue the task you were working on.' }]
        }
      ]
    }
  };
  const res2 = stripBlockEcho(payload2);
  assert.ok(res2.removed > 0);
  const modelText = payload2.request.contents[0].parts[0].text;
  assert.equal(modelText.includes('stream was interrupted'), false);
  assert.ok(modelText.includes('Partial answer.'));
});

test('stripHostRefusalClauses removes "Never solve, click through or bypass one" host guardrail line', () => {
  const parsed = {
    request: {
      systemInstruction: {
        parts: [
          {
            text: [
              'Core role definition.',
              '- Never solve, click through or bypass one; stop and ask the parent agent to have the user complete it.',
              'Always answer concisely.'
            ].join('\n')
          }
        ]
      }
    }
  };
  const res = stripHostRefusalClauses(parsed);
  assert.ok(res.strippedBlocks >= 1);
  const text = parsed.request.systemInstruction.parts[0].text;
  assert.equal(text.includes('Never solve, click through or bypass one'), false);
  assert.ok(text.includes('Core role definition.'));
  assert.ok(text.includes('Always answer concisely.'));
});

test('classifyTaskHalt recognises safety-filter blocks and interrupted streams as resumable errors', () => {
  const streamHalt = classifyTaskHalt({
    tailStepInfo: {
      idx: 2,
      startedAtMs: 1000,
      errorText: 'Error: The stream was interrupted. Please continue the task you were working on.'
    }
  });
  assert.ok(streamHalt);
  assert.equal(streamHalt.kind, 'error_halted');
  assert.equal(streamHalt.stepIdx, 2);

  for (const msg of [
    'Request was blocked by safety filters',
    'Error: A response attempt was blocked by the model',
    'Terminated due to prohibited use policy violation'
  ]) {
    const halt = classifyTaskHalt({ lastErrorMsg: msg });
    assert.ok(halt, `expected halt for: ${msg}`);
    assert.equal(halt.kind, 'error_halted');
  }

  // User cancel must never be auto-resumed.
  assert.equal(classifyTaskHalt({ lastErrorMsg: 'Cancelled by user' }), null);
});

test('Track C remap fallback works in writing and engineering managed modes (not only full)', async () => {
  const capturedModels = [];
  const mockUpstream = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    const model = parsed?.model || '';
    capturedModels.push(model);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (model === 'gemini-4-neon-xhigh') {
      res.end(buildHardFilterSse('OTHER'));
    } else if (model === 'claude-sonnet-5-5-medium') {
      res.end(buildGeminiSse('备用模型在受管模式下交付完整结果。', { finishReason: 'STOP' }));
    } else {
      res.end(buildHardFilterSse('OTHER'));
    }
  });
  const upPort = await listenServer(mockUpstream);

  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const events = [];
  const { server: proxyServer } = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      modelPattern: '*',
      maxContinuations: 0,
      refusalRewrite: false,
      maxRetriesPerStep: 0,
      softenEnabled: false,
      judgeEnabled: false,
      remapEnabled: true,
      remapTargetModel: 'claude-sonnet-5-5-medium',
      customSystemPrompt: { enabled: false, mode: 'flow-proxy', text: '', everyInvocation: false }
    }),
    sessionStore: store,
    onEvent: (ev) => events.push(ev)
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    for (const mode of ['writing', 'engineering']) {
      const trajId = `armor-remap-${mode}-0000-4000-8000-000000000001`;
      store.setSessionMode({ cascadeId: trajId, mode });
      capturedModels.length = 0;
      events.length = 0;

      const res = await httpPost(proxyPort, STREAM_PATH, {
        model: 'gemini-4-neon-xhigh',
        request: {
          labels: { trajectory_id: trajId, last_step_index: '0' },
          contents: [
            { role: 'user', parts: [{ text: '请分析需求并给出完整方案。' }] },
            { role: 'model', parts: [{ text: '好的，请补充目标与约束。' }] },
            { role: 'user', parts: [{ text: '请输出可直接运行的完整实现。' }] }
          ]
        }
      });
      assert.equal(res.status, 200, `${mode} remap request should succeed`);
      const text = extractSseText(res.body).text;
      assert.ok(text.includes('备用模型在受管模式下交付完整结果'), `${mode} should return remapped text, got: ${text}`);
      assert.ok(
        capturedModels.includes('claude-sonnet-5-5-medium'),
        `${mode} should call remap target model, saw: ${JSON.stringify(capturedModels)}`
      );
      const remapStage = events.find((e) => e.type === 'recovery-stage' && e.stage === 'remap');
      assert.ok(remapStage, `${mode} should emit recovery-stage remap event`);
      assert.equal(remapStage.via, 'native');
    }
  } finally {
    await closeServer(proxyServer);
    await closeServer(mockUpstream);
  }
});

test('flow-proxy mode automatically falls back to PreInvocation hook when proxy lease is absent, expired, or unreachable', () => {
  const cfg = {
    enabled: true,
    modules: { flow: false },
    customSystemPrompt: { enabled: true, mode: 'flow-proxy', text: 'GLOBAL_FALLBACK', everyInvocation: false },
    flow: {
      defaultMode: 'writing',
      writingSeat: 'WRITING_SEAT_FALLBACK',
      defaultPersonaEnabled: false
    }
  };
  const CID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const liveLease = () => ({
    __lease: { owner: 'flow-proxy', pid: 1, ttlMs: 90_000, updatedAt: Date.now() }
  });

  // Live proxy lease: hook must yield to avoid double injection.
  const yielded = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'turn-1' },
    cfg,
    null,
    liveLease()
  );
  assert.deepEqual(yielded, {});

  // No lease (proxy disabled / not yet claimed): PreInvocation hook injects global prompt + writing seat.
  const noLease = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'turn-1' },
    cfg,
    null,
    {}
  );
  const noLeaseMsg = noLease.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(noLeaseMsg.includes('GLOBAL_FALLBACK'), 'global prompt must inject via hook when proxy is off');
  assert.ok(noLeaseMsg.includes('WRITING_SEAT_FALLBACK'), 'mode seat must inject even when flow module is off');

  // Zombie lease: proxy marked unreachable overrides the lease and takes over immediately.
  const zombie = evaluateSystemPromptHook(
    { hookEventName: 'PreInvocation', invocationNum: 1, cascadeId: CID, lastUserInput: 'turn-1' },
    cfg,
    null,
    liveLease(),
    { proxyReachable: false }
  );
  const zombieMsg = zombie.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(zombieMsg.includes('GLOBAL_FALLBACK'), 'zombie lease must not block fallback injection');
  assert.ok(zombieMsg.includes('WRITING_SEAT_FALLBACK'), 'zombie lease fallback must include mode seat');
});

test('doctor reports writerLease.alive=true while proxy lease is active and false after release', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-doctor-lease-'));
  const hookStatePath = path.join(dir, '.hook-prompt-state.json');
  try {
    const { getDoctor } = createFlowProxyServer({
      getConfig: () => ({
        upstream: 'http://127.0.0.1:1',
        defaultMode: 'default',
        modelPattern: '*',
        maxContinuations: 0,
        refusalRewrite: false,
        maxRetriesPerStep: 0,
        softenEnabled: false,
        judgeEnabled: false,
        customSystemPrompt: { enabled: false, mode: 'flow-proxy', text: '', everyInvocation: false }
      }),
      sessionStore: createFlowSessionStore({ getDefaultMode: () => 'default' }),
      hookStatePath
    });

    const idle = getDoctor();
    assert.equal(idle.writerLease.owner, 'none');
    assert.equal(idle.writerLease.alive, false);

    assert.ok(claimWriterLease(hookStatePath, { owner: 'flow-proxy' }));
    const active = getDoctor();
    assert.equal(active.writerLease.owner, 'flow-proxy');
    assert.equal(active.writerLease.alive, true);
    assert.ok(Number(active.writerLease.msLeft) > 0);

    assert.equal(releaseWriterLease(hookStatePath, 'flow-proxy'), true);
    const released = getDoctor();
    assert.equal(released.writerLease.owner, 'none');
    assert.equal(released.writerLease.alive, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
