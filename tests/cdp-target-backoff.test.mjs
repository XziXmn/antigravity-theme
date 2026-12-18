/**
 * tests/cdp-target-backoff.test.mjs — Bounded Backoff & Cold-Start Retry Tests for Skipped CDP Targets
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  SKIPPED_TARGET_BACKOFF_MS,
  createCdpManager,
  getNextSkippedTargetEntry,
  isSkippedTargetCoolingDown
} from '../core/daemon/cdp-bridge.mjs';

test('getNextSkippedTargetEntry backs off 4s -> 10s -> 25s and exhausts genuine non-host targets', () => {
  const origin = 'http://127.0.0.1:49152';
  let entry = null;
  let t = 1_000_000;

  for (let i = 0; i < SKIPPED_TARGET_BACKOFF_MS.length; i++) {
    entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: false });
    assert.equal(entry.attempts, i + 1);
    assert.equal(entry.exhausted, false);
    assert.equal(entry.nextRetryAtMs, t + SKIPPED_TARGET_BACKOFF_MS[i]);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + SKIPPED_TARGET_BACKOFF_MS[i] - 1), true);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + SKIPPED_TARGET_BACKOFF_MS[i]), false);
    t = entry.nextRetryAtMs;
  }

  // 4th consecutive confirmed non-host probe stops infinite retries for the same origin
  entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: false });
  assert.equal(entry.exhausted, true);
  assert.equal(isSkippedTargetCoolingDown(entry, origin, t + 60 * 60 * 1000), true);

  // Origin navigation immediately clears cooldown
  assert.equal(isSkippedTargetCoolingDown(entry, 'http://127.0.0.1:49999', t), false);
});

test('Transient Runtime.evaluate timeouts retry quickly without exhausting non-host retry budget', () => {
  const origin = 'http://127.0.0.1:49152';
  let entry = null;
  let t = 2_000_000;

  for (let i = 0; i < 4; i++) {
    entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: true });
    assert.equal(entry.exhausted, false);
    assert.equal(entry.attempts, 0);
    assert.equal(entry.timeoutCount, i + 1);
    const expectedDelay = i < 3 ? 3000 : 12000;
    assert.equal(entry.nextRetryAtMs, t + expectedDelay);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + expectedDelay - 1), true);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + expectedDelay), false);
    t = entry.nextRetryAtMs;
  }
});

test('ATTACH_TIMEOUT_MS cleans up hung unconfirmed WebSocket attach so subsequent sync can retry', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-attach-timeout-'));
  const portFile = path.join(tmpRoot, 'DevToolsActivePort');
  const sockets = [];
  let upgradeCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'hung-target-1',
            type: 'page',
            url: 'vscode-file://vscode-app/workbench.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/hung-target-1`
          }
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (_req, socket) => {
    upgradeCount += 1;
    sockets.push(socket);
    // Intentionally leave handshake unanswered to trigger ATTACH_TIMEOUT_MS
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of sockets) {
      try { s.destroy(); } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const port = server.address().port;
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const manager = createCdpManager({
    bundleCtrl: {
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        activeConfig: {
          enabled: true,
          channel: 'stable',
          modules: {},
          endpoints: [{ channel: 'stable', channelInstalled: true, portFile }],
          allowedOrigins: ['vscode-file://vscode-app']
        },
        cachedPatchVersion: '1.6.5-test',
        cachedInjectScript: ''
      })
    },
    metricsReader: { parseConversationMetrics: () => null },
    hasSqlite: () => false,
    runOnce: false,
    attachTimeoutMs: 120,
    discoveryIntervalMs: 0,
    launchWatchCooldownMs: 999999
  });
  t.after(() => manager.closeAll());

  const firstSync = manager.sync();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(upgradeCount, 1);

  // Immediately calling sync while hung attach is still within attachTimeoutMs must NOT spawn duplicate attach
  await manager.sync();
  assert.equal(upgradeCount, 1);

  // After attachTimeoutMs expires and firstSync finishes, unconfirmed target is cleaned up and next sync retries cleanly
  await firstSync;
  await manager.sync();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(upgradeCount, 2);
});
