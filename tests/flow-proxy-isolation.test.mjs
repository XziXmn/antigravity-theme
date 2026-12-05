/**
 * tests/flow-proxy-isolation.test.mjs — Cross-window flow-mode isolation regression tests.
 *
 * Guards the 1.5.7 fix in `core/flow/proxy.mjs`: a plain `default` conversation must never inherit
 * the seat text of another window's `full` / `writing` / `engineering` conversation just because
 * both trajectories happen to be listed in `getActiveMainSessions()` (the daemon keeps up to 12 of
 * them). Four independent leak paths are covered:
 *   1. a main session with no explicit record borrowing a sibling window's mode;
 *   2. a genuine subagent walking past a `default` parent into a sibling `full` window;
 *   3. the background-tab heuristic (`heuristicOnly`) borrowing the foreground mode;
 *   4. an old chat stealing the `__draft__:main` binding of a blank new chat in another window.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { buildGeminiSse } from '../core/flow/purify.mjs';

const FULL_SEAT = 'FULL_MODE_SEAT';
const DEFAULT_SEAT = 'DEFAULT_MODE_SEAT';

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

function getDiag(port) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/ag-flow/diag' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      })
      .on('error', reject);
  });
}

/** Full inbound text of one captured upstream payload (system instruction + every content part). */
function payloadText(payload) {
  const reqObj = payload?.request || payload || {};
  const sys = reqObj.systemInstruction || reqObj.system_instruction;
  const sysText = Array.isArray(sys?.parts) ? sys.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : '';
  const contents = Array.isArray(reqObj.contents) ? reqObj.contents : [];
  const contentText = contents
    .map((m) => (Array.isArray(m?.parts) ? m.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : ''))
    .join('\n');
  return `${sysText}\n${contentText}`;
}

/** Most recent diag entry for a given (truncated) trajectory id. */
function latestDiagFor(diag, trajPrefix) {
  const hits = diag.recent.filter((e) => String(e.traj || '') === trajPrefix.slice(0, 12));
  return hits.length > 0 ? hits[hits.length - 1] : null;
}

async function withProxy({ activeMains, store, run }) {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildGeminiSse('已完成。', { finishReason: 'STOP' }));
    });
  });
  const upPort = await listenServer(mockUpstream);
  const proxyApi = createFlowProxyServer({
    getConfig: () => ({
      upstream: `http://127.0.0.1:${upPort}`,
      defaultMode: 'default',
      // Anything not matching the recovery pattern takes the light-seat path, which still injects
      // the mode seat verbatim, so the isolation assertions stay focused and deterministic.
      modelPattern: 'claude',
      defaultSeat: DEFAULT_SEAT,
      writingSeat: 'WRITING_MODE_SEAT',
      engineeringSeat: 'ENGINEERING_MODE_SEAT',
      fullSeat: FULL_SEAT,
      judgeEnabled: false,
      refusalRewrite: false,
      softenEnabled: false
    }),
    getActiveMainSessions: () => activeMains,
    sessionStore: store
  });
  const proxyPort = await listenServer(proxyApi.server);
  try {
    await run({ proxyPort, captured });
  } finally {
    await closeServer(proxyApi.server);
    await closeServer(mockUpstream);
  }
}

test('cross-window flow isolation: default main chat never borrows a sibling full seat', async () => {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const defaultMainCid = 'aaa11111-1111-4111-8111-111111111111';
  const fullMainCid = 'bbb22222-2222-4222-8222-222222222222';
  store.setSessionMode({ cascadeId: fullMainCid, mode: 'full' });

  await withProxy({
    activeMains: [defaultMainCid, fullMainCid],
    store,
    run: async ({ proxyPort, captured }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-4-neon-high',
        request: {
          labels: { trajectory_id: defaultMainCid },
          contents: [{ role: 'user', parts: [{ text: '排查当前书源可用性' }] }]
        }
      });
      assert.equal(res.status, 200);
      assert.ok(!payloadText(captured[0]).includes(FULL_SEAT), 'default main chat must not receive the sibling full seat');

      const diag = await getDiag(proxyPort);
      const entry = latestDiagFor(diag, defaultMainCid);
      assert.ok(entry, 'diag must record the default main chat request');
      assert.equal(entry.mode, 'default');
    }
  });
});

test('cross-window flow isolation: subagent of a default parent never walks into a sibling full seat', async () => {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const defaultMainCid = 'ccc33333-3333-4333-8333-333333333333';
  const fullMainCid = 'ddd44444-4444-4444-8444-444444444444';
  const subCid = 'eee55555-5555-4555-8555-555555555555';
  store.setSessionMode({ cascadeId: fullMainCid, mode: 'full' });

  await withProxy({
    activeMains: [defaultMainCid, fullMainCid],
    store,
    run: async ({ proxyPort, captured }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-4-neon-high',
        request: {
          labels: { trajectory_id: subCid, parent_cascade_id: defaultMainCid },
          systemInstruction: { parts: [{ text: 'You are a subagent assigned to research.' }] },
          contents: [{ role: 'user', parts: [{ text: '查一下资料' }] }]
        }
      });
      assert.equal(res.status, 200);
      assert.ok(
        !payloadText(captured[0]).includes(FULL_SEAT),
        'subagent of a default parent must stay on default, not borrow a sibling window mode'
      );
    }
  });
});

test('cross-window flow isolation: background-tab heuristic never borrows the foreground mode', async () => {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const fullMainCid = 'fff66666-6666-4666-8666-666666666666';
  const bgMainCid = 'aaa77777-7777-4777-8777-777777777777';
  store.setSessionMode({ cascadeId: fullMainCid, mode: 'full' });

  await withProxy({
    activeMains: [fullMainCid],
    store,
    run: async ({ proxyPort, captured }) => {
      const res = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-4-neon-high',
        request: {
          labels: { trajectory_id: bgMainCid },
          contents: [{ role: 'user', parts: [{ text: '后台标签页里的普通对话' }] }]
        }
      });
      assert.equal(res.status, 200);
      assert.ok(
        !payloadText(captured[0]).includes(FULL_SEAT),
        'an unknown background trajectory must not inherit the foreground window seat'
      );
    }
  });
});

test('cross-window flow isolation: an old chat cannot steal a blank new chat draft binding', async () => {
  const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
  const oldMainCid = 'bbb88888-8888-4888-8888-888888888888';
  const brandNewCid = 'ccc99999-9999-4999-8999-999999999999';
  // A different window just picked `full` for its blank new conversation.
  store.setSessionMode({ cascadeId: '', paneKey: 'main', mode: 'full' });

  await withProxy({
    activeMains: [oldMainCid],
    store,
    run: async ({ proxyPort, captured }) => {
      const oldRes = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-4-neon-high',
        request: {
          labels: { trajectory_id: oldMainCid },
          contents: [
            { role: 'user', parts: [{ text: '第一轮问题' }] },
            { role: 'model', parts: [{ text: '第一轮回答' }] },
            { role: 'user', parts: [{ text: '第二轮问题' }] }
          ]
        }
      });
      assert.equal(oldRes.status, 200);
      assert.ok(!payloadText(captured[0]).includes(FULL_SEAT), 'an ongoing chat must not claim the pending draft');

      const diagAfterOld = await getDiag(proxyPort);
      const oldEntry = latestDiagFor(diagAfterOld, oldMainCid);
      assert.ok(oldEntry);
      assert.equal(oldEntry.mode, 'default');

      // The draft is still waiting, so the genuinely new first-turn chat claims it and gets `full`.
      const newRes = await httpPost(proxyPort, '/v1internal:streamGenerateContent?alt=sse', {
        model: 'gemini-4-neon-high',
        request: {
          labels: { trajectory_id: brandNewCid },
          contents: [{ role: 'user', parts: [{ text: '全新的第一个问题' }] }]
        }
      });
      assert.equal(newRes.status, 200);
      assert.ok(payloadText(captured[1]).includes(FULL_SEAT), 'the brand-new first turn must claim the draft full seat');

      const diagAfterNew = await getDiag(proxyPort);
      const newEntry = latestDiagFor(diagAfterNew, brandNewCid);
      assert.ok(newEntry);
      assert.equal(newEntry.mode, 'full');
      assert.equal(store.getSessionConfig(oldMainCid).mode, 'default');
      assert.equal(store.getSessionConfig(brandNewCid).mode, 'full');
    }
  });
});
