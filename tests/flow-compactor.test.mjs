/**
 * tests/flow-compactor.test.mjs — Unit tests for Codex CLI-Style Virtual Compactor & Contract Bounds
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_FLOW_CONFIG,
  normalizeFlowConfig,
  sanitizeFlowPatch
} from '../core/flow/contract.mjs';
import {
  CODEX_COMPACTION_MARKER,
  estimateModelContextWindow,
  estimatePayloadTokens,
  splitHistoryForCodexCompact,
  isNativeCompactionRequest,
  isValidNativeCompactionResponse,
  resolveCompactModelCandidates,
  rewriteNativeCompactionRequest,
  buildCompactionSummaryPayload,
  buildCompactedContents,
  createFlowCompactor
} from '../core/flow/compactor.mjs';
import { createMetricsReader } from '../core/daemon/sqlite-metrics.mjs';
import { buildInlineTelemetryHtml, buildMetricsTooltipHtml } from '../core/daemon/telemetry-renderer.mjs';
import { detectSubagentRequest, createFlowProxyServer } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { DatabaseSync } from 'node:sqlite';

function makeTurn(role, text, extraParts = []) {
  return { role, parts: [{ text }, ...extraParts] };
}

test('contract normalizes and clamps compaction settings safely', () => {
  assert.equal(DEFAULT_FLOW_CONFIG.compactEnabled, false);
  assert.equal(DEFAULT_FLOW_CONFIG.compactThresholdPct, 70);
  assert.equal(DEFAULT_FLOW_CONFIG.compactKeepTailTokens, 20000);

  const clamped = normalizeFlowConfig({
    compactEnabled: true,
    compactThresholdPct: 120,
    compactKeepTailTokens: 100,
    compactModel: '-bad-flag'
  });
  assert.equal(clamped.compactEnabled, true);
  assert.equal(clamped.compactThresholdPct, 88);
  assert.equal(clamped.compactKeepTailTokens, 4000);
  assert.equal(clamped.compactModel, '');

  const base = { flow: { ...DEFAULT_FLOW_CONFIG } };
  sanitizeFlowPatch(base, {
    flow: {
      compactEnabled: true,
      compactThresholdPct: 80,
      compactKeepTailTokens: 40000,
      compactModel: 'gemini-3.8-flash-low'
    }
  });
  assert.equal(base.flow.compactEnabled, true);
  assert.equal(base.flow.compactThresholdPct, 80);
  assert.equal(base.flow.compactKeepTailTokens, 40000);
  assert.equal(base.flow.compactModel, 'gemini-3.8-flash-low');
});

test('splitHistoryForCodexCompact preserves tail budget and never splits functionCall/functionResponse pairs', () => {
  const longBody = 'A'.repeat(24000); // ~6000 tokens per turn
  const contents = [
    makeTurn('user', 'U0: ' + longBody),
    makeTurn('model', 'M0: ' + longBody),
    makeTurn('user', 'U1: ' + longBody),
    makeTurn('model', 'M1: ' + longBody),
    makeTurn('user', 'U2: run tool please'),
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: '/tmp/a.js' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: longBody } } }] },
    makeTurn('model', 'M3: final answer ' + 'B'.repeat(4000)),
    makeTurn('user', 'U4: follow up question'),
    makeTurn('model', 'M4: final reply')
  ];

  const split = splitHistoryForCodexCompact(contents, { keepTailTokens: 10000 });
  assert.equal(split.canCompact, true);
  // Cut point MUST land on a pure user turn (U2 at index 4 or U4 at index 8), never on index 6 (functionResponse)
  const cutTurn = contents[split.splitIdx];
  assert.equal(cutTurn.role, 'user');
  assert.ok(!cutTurn.parts.some((p) => p.functionResponse));
  assert.ok(split.head.length >= 4);
  assert.ok(split.anchorFingerprint);
});

test('buildCompactedContents injects first-person anchor and resists anchor drift', () => {
  const contents = [
    makeTurn('user', 'initial goal '.repeat(200)),
    makeTurn('model', 'ack '.repeat(200)),
    makeTurn('user', 'step 1 '.repeat(200)),
    makeTurn('model', 'done 1 '.repeat(200)),
    makeTurn('user', 'Anchor User Turn'),
    makeTurn('model', 'Latest reply')
  ];
  const split = splitHistoryForCodexCompact(contents, { keepTailTokens: 100 });
  assert.equal(split.canCompact, true);

  const built = buildCompactedContents(contents, {
    splitIdx: split.splitIdx,
    anchorFingerprint: split.anchorFingerprint,
    summaryText: 'Completed step 1 and verified outputs.'
  });
  assert.equal(built.applied, true);
  assert.ok(built.contents[0].parts[0].text.includes(CODEX_COMPACTION_MARKER));
  assert.ok(!/Another language model/i.test(built.contents[0].parts[0].text));
  assert.equal(built.contents[2].parts[0].text, 'Anchor User Turn');

  // Drift protection: mismatched fingerprint must refuse to apply rather than corrupt history
  const badBuilt = buildCompactedContents(contents, {
    splitIdx: split.splitIdx,
    anchorFingerprint: 'deadbeef00000000',
    summaryText: 'Summary'
  });
  assert.equal(badBuilt.applied, false);
});

test('token estimates include declared tools', () => {
  const request = { contents: [makeTurn('user', 'Compile the project')] };
  const tools = [{ functionDeclarations: [{ name: 'build', description: 'Build the project' }] }];
  assert.ok(estimatePayloadTokens({ request: { ...request, tools } }) > estimatePayloadTokens({ request }));
});

test('single-message native compaction requires a checkpoint signal', () => {
  const payload = (text) => ({ request: { contents: [makeTurn('user', text)] } });
  assert.equal(isNativeCompactionRequest(payload('Prepare a handoff summary. ' + 'a'.repeat(49000))), false);
  assert.equal(isNativeCompactionRequest(payload('Create a conversation checkpoint.')), true);
});

test('isNativeCompactionRequest and rewriteNativeCompactionRequest strip tools and inlineData', () => {
  const nativePayload = {
    model: 'gemini-4-neon',
    request: {
      systemInstruction: { parts: [{ text: 'Create a conversation checkpoint summary.' }] },
      contents: [
        { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }, { text: 'Inspect this' }] },
        { role: 'model', parts: [{ text: 'Done' }] },
        { role: 'user', parts: [{ text: 'Please compact the conversation into a checkpoint.' }] }
      ]
    }
  };
  assert.equal(isNativeCompactionRequest(nativePayload), true);
  const rewritten = rewriteNativeCompactionRequest(nativePayload);
  assert.equal(rewritten.model, nativePayload.model);
  assert.equal(rewriteNativeCompactionRequest(nativePayload, { compactModel: 'gemini-4-carbon-low' }).model, 'gemini-4-carbon-low');
  assert.equal(rewritten.request.tools, undefined);
  assert.ok(rewritten.request.contents[0].parts[0].text.includes('媒体附件已省略'));
  assert.ok(rewritten.request.contents[2].parts.some((p) => p.text.includes('Codex 精简压缩规范')));

  const summaryPayload = buildCompactionSummaryPayload(
    {
      model: 'gemini-4-neon',
      request: {
        tools: [{ functionDeclarations: [{ name: 'run_command' }] }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        contents: []
      }
    },
    nativePayload.request.contents.slice(0, 2)
  );
  assert.equal(summaryPayload.request.tools, undefined);
  assert.equal(summaryPayload.request.toolConfig, undefined);
});

test('createFlowCompactor persists snapshots and rolls back atomically on failed upstream summary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-'));
  try {
    const cid = '11111111-2222-3333-4444-555555555555';
    const compactor = createFlowCompactor({ compactionDir: tmpDir });
    const bigText = 'Detailed engineering context '.repeat(300);
    const samplePayload = {
      model: 'gemini-4-neon',
      request: {
        contents: [
          makeTurn('user', 'U0 ' + bigText),
          makeTurn('model', 'M0 ' + bigText),
          makeTurn('user', 'U1 ' + bigText),
          makeTurn('model', 'M1 ' + bigText),
          makeTurn('user', 'U2 latest question'),
          makeTurn('model', 'M2 latest answer')
        ]
      }
    };
    compactor.captureTurnPayload(cid, samplePayload, { model: 'gemini-4-neon' });

    const okRes = await compactor.runCompaction(cid, {
      upstream: 'https://daily-cloudcode-pa.googleapis.com',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 200,
      sendUpstream: async () => ({
        status: 200,
        body: 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"## 当前目标与用户约束\\n已完成第一阶段构建与测试验证，所有文件路径 core/flow/compactor.mjs 已检查。"}]}}]}}\n\n'
      })
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status.active, true);
    assert.equal(okRes.status.count, 1);

    // Reload from disk in a fresh compactor instance
    const compactor2 = createFlowCompactor({ compactionDir: tmpDir });
    assert.equal(compactor2.getStatus(cid).active, true);
    const cloned = structuredClone(samplePayload);
    const applied = compactor2.applyToPayload(cid, cloned);
    assert.equal(applied.applied, true);
    assert.ok(cloned.request.contents.length < samplePayload.request.contents.length);

    // Atomic rollback on HTTP 500: existing snapshot must remain untouched
    compactor2.captureTurnPayload(cid, samplePayload, { model: 'gemini-4-neon' });
    const failRes = await compactor2.runCompaction(cid, {
      upstream: 'https://daily-cloudcode-pa.googleapis.com',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 200,
      sendUpstream: async () => ({ status: 500, body: 'upstream error' })
    });
    assert.equal(failRes.ok, false);
    assert.equal(compactor2.getStatus(cid).active, true);
    assert.equal(compactor2.getStatus(cid).count, 1);

    compactor2.clearCompaction(cid);
    assert.equal(compactor2.getStatus(cid).active, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('estimateModelContextWindow matches 512k Gemini 4 window, shouldAutoCompact honors contextWindow, and long tool chains snap safely to model anchor', () => {
  assert.equal(estimateModelContextWindow('gemini-4-hydrogen-medium'), 512000);
  assert.equal(estimateModelContextWindow('gemini-4-neon-high'), 512000);
  assert.equal(estimateModelContextWindow('claude-opus-5-5-high'), 200000);
  assert.equal(estimateModelContextWindow('gemini-2.5-pro'), 1000000);

  // Long agentic tool-call chain after a single user message: must fall back to model anchor without splitting call/response pairs
  const chain = [makeTurn('user', 'U0: start long agentic task ' + 'X'.repeat(8000))];
  for (let i = 0; i < 30; i += 1) {
    chain.push({ role: 'model', parts: [{ functionCall: { name: 'read_file', args: { idx: i, pad: 'Y'.repeat(1200) } } }] });
    chain.push({ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { idx: i, content: 'Z'.repeat(3000) } } }] });
  }
  const split = splitHistoryForCodexCompact(chain, { keepTailTokens: 20000 });
  assert.equal(split.canCompact, true);
  assert.equal(split.anchorMode, 'model');
  assert.equal(chain[split.splitIdx].role, 'model');
  assert.ok(chain[split.splitIdx].parts.some((p) => p.functionCall));

  const built = buildCompactedContents(chain, {
    splitIdx: split.splitIdx,
    anchorMode: split.anchorMode,
    anchorFingerprint: split.anchorFingerprint,
    summaryText: 'Completed first 20 tool calls.'
  });
  assert.equal(built.applied, true);
  assert.equal(built.contents[0].role, 'user');
  assert.equal(built.contents[1].role, 'model');
  assert.ok(built.contents[1].parts.some((p) => p.functionCall));
  assert.equal(built.contents[2].role, 'user');
  assert.ok(built.contents[2].parts.some((p) => p.functionResponse));

  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const compactor = createFlowCompactor();
  compactor.captureTurnPayload(cid, { model: 'gemini-4-hydrogen-medium', request: { contents: chain } }, { model: 'gemini-4-hydrogen-medium' });
  assert.equal(
    compactor.shouldAutoCompact(cid, {
      promptTokenCount: 420000,
      model: 'gemini-4-hydrogen-medium',
      thresholdPct: 80,
      keepTailTokens: 20000
    }),
    true
  );
  assert.equal(
    compactor.shouldAutoCompact(cid, {
      promptTokenCount: 165000,
      model: 'gemini-4-hydrogen-medium',
      contextWindow: 200000,
      thresholdPct: 80,
      keepTailTokens: 20000
    }),
    true
  );
});

test('metricsReader.resolveCascadeId maps trajectory_id to cascade_id from trajectory_meta', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-traj-map-'));
  const cascadeId = 'b7afbd4c-b283-4bce-baca-e48eb3dee864';
  const trajectoryId = '1437b883-d200-4e46-9f5a-98697ac47ac7';
  const dbPath = path.join(tmpDir, `${cascadeId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)');
  db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 4, 1)').run(
    trajectoryId,
    cascadeId
  );
  db.close();

  try {
    const reader = createMetricsReader({ getDatabaseSync: () => DatabaseSync, getConfig: () => ({}) });
    const resolved = reader.resolveCascadeId(trajectoryId, {
      conversationsDir: tmpDir,
      candidateCascadeIds: [cascadeId]
    });
    assert.equal(resolved, cascadeId);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    } catch {}
  }
});

test('createFlowCompactor supports incremental multi-round compaction and recordNativeHijack', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-inc-'));
  try {
    const cid = '11111111-2222-4333-8444-555555555555';
    const compactor = createFlowCompactor({ storeDir: tmpDir });

    const makeTurns = (n) => {
      const arr = [];
      for (let i = 0; i < n; i++) {
        arr.push({ role: 'user', parts: [{ text: `User turn ${i}: ${'x'.repeat(3200)}` }] });
        arr.push({ role: 'model', parts: [{ text: `Model reply ${i}: ${'y'.repeat(3200)}` }] });
      }
      return arr;
    };

    const round1Turns = makeTurns(18);
    compactor.captureTurnPayload(cid, { model: 'gemini-4-hydrogen-medium', request: { contents: round1Turns } });

    const seenLengths = [];
    const sendUpstream = async ({ payloadObj }) => {
      const c = payloadObj?.request?.contents || payloadObj?.contents || [];
      seenLengths.push(c.length);
      return {
        status: 200,
        body: 'data: {"candidates":[{"content":{"parts":[{"text":"## Summary\\nCompleted turns cleanly with full context preserved for incremental handoff."}]}}]}\n\n'
      };
    };

    const r1 = await compactor.runCompaction(cid, {
      sendUpstream,
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 8000,
      reason: 'auto'
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.status.count, 1);

    // Round 2 adds more turns: incremental compaction must run on compacted effective history (smaller than full raw)
    const round2Turns = makeTurns(30);
    compactor.captureTurnPayload(cid, { model: 'gemini-4-hydrogen-medium', request: { contents: round2Turns } });
    const r2 = await compactor.runCompaction(cid, {
      sendUpstream,
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 8000,
      reason: 'auto'
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.status.count, 2);
    assert.equal(compactor.recordNativeHijack(cid).count, 3);
    assert.equal(compactor.getStatus(cid).count, 3);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('proxy emits compact-start/compact-hijack and telemetry-ui mounts rim glow with bottom pill swap', () => {
  const proxySrc = fs.readFileSync(path.join(process.cwd(), 'core/flow/proxy.mjs'), 'utf8');
  const pickerSrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/78-flow-mode-picker.js'), 'utf8');
  const telemetrySrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/50-telemetry-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'core/styles/30-telemetry.css'), 'utf8');

  assert.match(proxySrc, /emit\('compact-start'/);
  assert.match(proxySrc, /emit\('compact-hijack'/);
  assert.match(pickerSrc, /window\.__ag_on_flow_compact_fx/);
  assert.match(pickerSrc, /isSlashCompactCommand/);
  assert.match(pickerSrc, /isEditorSlashCompactCommand/);
  assert.match(pickerSrc, /isCompactSlashChipEl/);
  assert.match(pickerSrc, /aria-activedescendant/);
  assert.match(pickerSrc, /agy-send-button/);
  assert.match(pickerSrc, /window\.addEventListener\('keydown',\s*onSlashKeyDown,\s*true\)/);
  assert.match(pickerSrc, /window\.addEventListener\('pointerdown',\s*onSlashPointer,\s*true\)/);
  assert.match(pickerSrc, /suppressPointerUntil/);
  assert.match(pickerSrc, /__agFlowCompactAction/);
  assert.match(telemetrySrc, /ag-composer-compact-rim/);
  assert.match(telemetrySrc, /data-ag-compact-fx/);
  assert.match(telemetrySrc, /ag-compact-swap-line/);
  assert.match(telemetrySrc, /data-ag-compact-phase/);
  assert.match(cssSrc, /\.ag-composer-compact-rim::before/);
  assert.match(cssSrc, /ag-compact-text-flow/);
  assert.doesNotMatch(cssSrc, /prefers-reduced-motion:\s*reduce[\s\S]*ag-composer-compact-rim/);
});

test('isNativeCompactionRequest detects flash-lite checkpoint summaries while ignoring titles and safety monitors', () => {
  const flashLiteCheckpoint = {
    model: 'gemini-3.5-flash-lite',
    request: {
      contents: [
        { role: 'user', parts: [{ text: 'Earlier turn' }] },
        { role: 'model', parts: [{ text: 'Reply' }] },
        { role: 'user', parts: [{ text: 'Please summarize the conversation so far into a <CONTEXT_SUMMARY>.' }] }
      ]
    }
  };
  assert.equal(isNativeCompactionRequest(flashLiteCheckpoint), true);

  const singleTurnLongCheckpoint = {
    model: 'gemini-3.5-flash-lite',
    request: {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Summarize the conversation below so we can continue cleanly:\n' +
                'A'.repeat(4200)
            }
          ]
        }
      ]
    }
  };
  assert.equal(isNativeCompactionRequest(singleTurnLongCheckpoint), true);

  const titleReq = {
    model: 'gemini-3.5-flash-lite',
    request: {
      contents: [
        { role: 'user', parts: [{ text: 'Generate a short conversation title for this chat.' }] }
      ]
    }
  };
  assert.equal(isNativeCompactionRequest(titleReq), false);

  const safetyMonitorReq = {
    model: 'gemini-3.5-flash-lite',
    request: {
      systemInstruction: { parts: [{ text: 'You are a safety monitor for severe_internal_risks.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Check <CONTEXT_SUMMARY> safety.' }] },
        { role: 'model', parts: [{ text: 'ok' }] }
      ]
    }
  };
  assert.equal(isNativeCompactionRequest(safetyMonitorReq), false);
});

test('splitHistoryForCodexCompact allowAdaptive splits mid-length manual sessions', () => {
  const turns = [];
  for (let i = 0; i < 2; i += 1) {
    turns.push(makeTurn('user', `User turn ${i}: ${'A'.repeat(1600)}`));
    turns.push(makeTurn('model', `Model turn ${i}: ${'B'.repeat(1600)}`));
  }
  const strictRes = splitHistoryForCodexCompact(turns, { keepTailTokens: 20000, allowAdaptive: false });
  assert.equal(strictRes.canCompact, false);
  assert.equal(strictRes.reason, 'too_few_turns');

  const adaptiveRes = splitHistoryForCodexCompact(turns, { keepTailTokens: 20000, allowAdaptive: true });
  assert.equal(adaptiveRes.canCompact, true);
  assert.equal(adaptiveRes.splitIdx, 2);
  assert.ok(adaptiveRes.head.length >= 2);
  assert.ok(adaptiveRes.tail.length >= 2);
});

test('buildCompactionSummaryPayload merges consecutive user roles and uses clean systemInstruction', () => {
  const basePayload = {
    model: 'gemini-4-neon-high',
    request: {
      systemInstruction: { parts: [{ text: 'CUSTOM_PERSONA_SHOULD_NOT_LEAK_TO_COMPACTOR' }] },
      contents: []
    }
  };
  const head = [
    makeTurn('user', 'First user request'),
    makeTurn('user', 'Second adjacent user turn')
  ];
  const out = buildCompactionSummaryPayload(basePayload, head);
  assert.equal(out.model, 'gemini-4-hydrogen-low');
  assert.ok(out.request.generationConfig.maxOutputTokens >= 8192);
  const sysText = out.request.systemInstruction.parts.map((p) => p.text).join('\n');
  assert.doesNotMatch(sysText, /CUSTOM_PERSONA_SHOULD_NOT_LEAK_TO_COMPACTOR/);
  assert.equal(out.request.contents.length, 1);
  assert.equal(out.request.contents[0].role, 'user');
  assert.equal(out.request.contents[0].parts.length, 3);
});

test('runCompaction starts with Hydrogen Low and falls back in order without inheriting the conversation model', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-fb-'));
  try {
    const cid = '22222222-3333-4444-8555-666666666666';
    const compactor = createFlowCompactor({ compactionDir: tmpDir });
    const turns = [];
    for (let i = 0; i < 6; i += 1) {
      turns.push(makeTurn('user', `U${i}: ${'X'.repeat(2400)}`));
      turns.push(makeTurn('model', `M${i}: ${'Y'.repeat(2400)}`));
    }
    compactor.captureTurnPayload(cid, { model: 'gemini-4-neon-high', request: { contents: turns } }, { model: 'gemini-4-neon-high' });

    const seenModels = [];
    const rOk = await compactor.runCompaction(cid, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 20000,
      reason: 'manual',
      sendUpstream: async ({ payloadObj }) => {
        seenModels.push(payloadObj.model);
        if (payloadObj.model !== 'gemini-3.5-flash-lite') {
          return { status: 500, body: 'internal error' };
        }
        return {
          status: 200,
          body: 'data: {"candidates":[{"content":{"parts":[{"text":"## Summary\\nFallback model succeeded cleanly with complete handoff context preserved."}]}}]}\n\n'
        };
      }
    });
    assert.equal(rOk.ok, true);
    const expectedModels = ['gemini-4-hydrogen-low', 'gemini-4-carbon-low', 'gemini-3-flash', 'gemini-3.5-flash-lite'];
    assert.deepEqual(seenModels, expectedModels);
    assert.equal(compactor.getStatus(cid).lastError, '');

    assert.equal(resolveCompactModelCandidates({ compactModel: 'gemini-4-carbon-low' })[0], 'gemini-4-carbon-low');
    const failedModels = [];
    const cidFail = '33333333-4444-4555-8666-777777777777';
    compactor.captureTurnPayload(cidFail, { model: 'gemini-4-neon-high', request: { contents: turns } }, { model: 'gemini-4-neon-high' });
    const rFail = await compactor.runCompaction(cidFail, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 20000,
      reason: 'manual',
      sendUpstream: async ({ payloadObj }) => {
        failedModels.push(payloadObj.model);
        return { status: 502, body: 'bad gateway' };
      }
    });
    assert.equal(rFail.ok, false);
    assert.deepEqual(failedModels, expectedModels);
    assert.equal(compactor.getStatus(cidFail).lastError, 'COMPACT_HTTP_502');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('runCompaction skips non-native Magpie models, rewrites /v1beta path to /v1internal, and falls back to Carbon Low', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-mp-'));
  try {
    const cidMp = '44444444-5555-4666-8777-888888888888';
    const compactor = createFlowCompactor({ compactionDir: tmpDir });
    const turns = [];
    for (let i = 0; i < 6; i += 1) {
      turns.push(makeTurn('user', `U${i}: ${'X'.repeat(2400)}`));
      turns.push(makeTurn('model', `M${i}: ${'Y'.repeat(2400)}`));
    }
    compactor.captureTurnPayload(
      cidMp,
      { model: 'ag-mp-dbb9899470-max', request: { contents: turns } },
      {
        model: 'ag-mp-dbb9899470-max',
        reqPath: '/v1beta/models/ag-mp-dbb9899470-max:streamGenerateContent?alt=sse'
      }
    );

    const seenCalls = [];
    const rMp = await compactor.runCompaction(cidMp, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 20000,
      reason: 'manual',
      sendUpstream: async ({ reqPath, payloadObj }) => {
        seenCalls.push({ reqPath, model: payloadObj.model });
        return {
          status: 200,
          body: 'data: {"candidates":[{"content":{"parts":[{"text":"## Summary\\nNative fallback succeeded cleanly for Magpie-routed session."}]}}]}\n\n'
        };
      }
    });
    assert.equal(rMp.ok, true);
    assert.deepEqual(seenCalls, [
      { reqPath: '/v1internal:streamGenerateContent?alt=sse', model: 'gemini-4-hydrogen-low' }
    ]);

    const cidCascade = '55555555-6666-4777-8888-999999999999';
    compactor.captureTurnPayload(
      cidCascade,
      { model: 'ag-mp-dbb9899470-max', request: { contents: turns } },
      {
        model: 'ag-mp-dbb9899470-max',
        reqPath: '/v1beta/models/ag-mp-dbb9899470-max:streamGenerateContent?alt=sse'
      }
    );
    const seenCascadeModels = [];
    const rCascade = await compactor.runCompaction(cidCascade, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 20000,
      reason: 'manual',
      sendUpstream: async ({ payloadObj }) => {
        seenCascadeModels.push(payloadObj.model);
        if (payloadObj.model === 'gemini-4-hydrogen-low') {
          return { status: 404, body: 'not found' };
        }
        return {
          status: 200,
          body: 'data: {"candidates":[{"content":{"parts":[{"text":"## Summary\\nSecondary fallback gemini-4-carbon-low succeeded cleanly."}]}}]}\n\n'
        };
      }
    });
    assert.equal(rCascade.ok, true);
    assert.deepEqual(seenCascadeModels, ['gemini-4-hydrogen-low', 'gemini-4-carbon-low']);
    assert.equal(compactor.getStatus(cidCascade).lastError, '');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('only a valid native summary can arm checkpoint reconciliation', () => {
  const text = 'The work is complete through the build checks and the next step is the integration test.';
  const response = (value, finishReason = 'STOP') => ({
    response: { candidates: [{ content: { parts: [{ text: value }] }, finishReason }] }
  });
  const sse = (frame) => `data: ${JSON.stringify(frame)}\n\n`;
  assert.equal(isValidNativeCompactionResponse(sse(response(text))), true);
  assert.equal(isValidNativeCompactionResponse(JSON.stringify(response(text))), true);
  for (const body of [
    '',
    sse(response('short')),
    sse(response(text, 'MAX_TOKENS')),
    sse(response(text, 'SAFETY')),
    sse(response(text)) + sse({ error: { message: 'stream failed' } })
  ]) {
    assert.equal(isValidNativeCompactionResponse(body), false);
  }
});

test('native checkpoint reconciliation retains the old snapshot until adoption and supersedes an in-flight summary', async () => {
  const compactionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-native-'));
  try {
    const cid = 'native-checkpoint-cid';
    const compactor = createFlowCompactor({ compactionDir });
    const oldSummary = 'Shared checkpoint history. '.repeat(30);
    const summaryTurn = (suffix) => makeTurn('user', `<CONTEXT_SUMMARY>\n${oldSummary}${suffix}\n</CONTEXT_SUMMARY>`);
    const contents = [summaryTurn('old')];
    for (let i = 0; i < 18; i += 1) {
      contents.push(makeTurn('model', `M${i}: ${'X'.repeat(2400)}`));
      contents.push(makeTurn('user', `U${i}: ${'Y'.repeat(2400)}`));
    }
    const checkpoint = makeTurn('user', 'Create a conversation checkpoint.');
    const summaryResult = {
      status: 200,
      body: 'data: {"candidates":[{"content":{"parts":[{"text":"A complete handoff preserves the checked file paths and records remaining implementation work."}]}}]}\n\n'
    };
    const options = {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 4000,
      sendUpstream: async () => summaryResult
    };
    compactor.captureTurnPayload(cid, { contents });
    assert.equal((await compactor.runCompaction(cid, options)).ok, true);

    const previousSummary = compactor.getLatestContextSummaryFingerprint(cid);
    const nativeRequest = { contents: [...contents, checkpoint] };
    assert.equal(compactor.applyToPayload(cid, nativeRequest, { preserveLastTurn: true }).applied, true);
    assert.equal(nativeRequest.contents.at(-1), checkpoint);
    assert.match(nativeRequest.contents[0].parts[0].text, /CODEX_VIRTUAL_COMPACTION_V1/);
    compactor.recordNativeHijack(cid, { markPendingReset: true, prevSummaryFp: previousSummary });
    assert.equal(compactor.applyToPayload(cid, { contents }).applied, true);
    assert.equal(compactor.getStatus(cid).pendingNativeReset, true);
    assert.equal(createFlowCompactor({ compactionDir }).getStatus(cid).pendingNativeReset, true);

    const laterContents = [...contents, ...contents.slice(1, 16)];
    compactor.captureTurnPayload(cid, { contents: laterContents });
    const { promise, resolve } = Promise.withResolvers();
    const sliding = compactor.runCompaction(cid, { ...options, sendUpstream: () => promise });
    assert.equal(compactor.getStatus(cid).inFlight, true);
    const adopted = { contents: [summaryTurn('new'), ...contents.slice(-2)] };
    assert.equal(compactor.applyToPayload(cid, adopted).applied, false);
    resolve(summaryResult);
    assert.equal((await sliding).error, 'superseded_by_native_compaction');

    for (const instance of [compactor, createFlowCompactor({ compactionDir })]) {
      const status = instance.getStatus(cid);
      assert.equal(status.virtualActive, false);
      assert.equal(status.compactedAt, 0);
      assert.equal(status.pendingNativeReset, false);
      assert.equal(status.count, 2);
      assert.equal(status.hijackCount, 1);
      assert.equal(status.hasSnapshot, false);
    }
  } finally {
    fs.rmSync(compactionDir, { recursive: true, force: true });
  }
});

test('detectSubagentRequest marks background-tab heuristic with heuristicOnly: true vs explicit subagents', () => {
  const activeMainIds = ['aaaa1111-2222-4333-8444-555555555555'];
  const bgMainRes = detectSubagentRequest(
    { model: 'gemini-4-neon-high', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
    'bbbb1111-2222-4333-8444-555555555555',
    activeMainIds,
    false
  );
  assert.equal(bgMainRes.isSubagent, true);
  assert.equal(bgMainRes.heuristicOnly, true);

  const workerRes = detectSubagentRequest(
    { model: 'gemini-flash-worker-agy', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
    'cccc1111-2222-4333-8444-555555555555',
    activeMainIds,
    false
  );
  assert.equal(workerRes.isSubagent, true);
  assert.equal(workerRes.heuristicOnly, false);

  const explicitParentRes = detectSubagentRequest(
    {
      model: 'gemini-4-hydrogen-high',
      request: {
        labels: { parent_cascade_id: activeMainIds[0] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }]
      }
    },
    'dddd1111-2222-4333-8444-555555555555',
    activeMainIds,
    false
  );
  assert.equal(explicitParentRes.isSubagent, true);
  assert.equal(explicitParentRes.heuristicOnly, false);
});

test('telemetry-ui persists compact fx by cid with deferredReveal and picker syncs on session switch', () => {
  const telemetrySrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/50-telemetry-ui.js'), 'utf8');
  const pickerSrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/78-flow-mode-picker.js'), 'utf8');

  assert.match(telemetrySrc, /compactFxByCid/);
  assert.match(telemetrySrc, /deferredReveal/);
  assert.match(telemetrySrc, /window\.__ag_sync_flow_compact_status/);
  assert.match(pickerSrc, /window\.__ag_sync_flow_compact_status\(/);
});

test('multi-round incremental compaction stores global splitIdx and keeps applyToPayload working', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compactor-multi-'));
  try {
    const cid = '44444444-5555-4666-8777-888888888888';
    const compactor = createFlowCompactor({ compactionDir: tmpDir });
    const turns = [];
    for (let i = 0; i < 8; i += 1) {
      turns.push(makeTurn('user', `Round1 User ${i}: ${'A'.repeat(2400)}`));
      turns.push(makeTurn('model', `Round1 Model ${i}: ${'B'.repeat(2400)}`));
    }
    compactor.captureTurnPayload(cid, { model: 'gemini-4-neon-high', request: { contents: turns } }, { model: 'gemini-4-neon-high' });

    const mockUpstream = async () => ({
      status: 200,
      body: 'data: {"candidates":[{"content":{"parts":[{"text":"## Summary\\nMulti-round incremental compaction summary with full engineering context preserved."}]}}]}\n\n'
    });

    const r1 = await compactor.runCompaction(cid, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 6000,
      reason: 'auto',
      sendUpstream: mockUpstream
    });
    assert.equal(r1.ok, true);

    const recent = [...turns, ...turns.slice(-4)];
    compactor.captureTurnPayload(cid, { request: { contents: recent } });
    const check = (promptTokenCount, keepTailTokens) => compactor.shouldAutoCompact(cid, {
      promptTokenCount, contextWindow: 10000, thresholdPct: 80, keepTailTokens
    });
    assert.equal(check(8500, 3000), false);
    assert.equal(compactor.getStatus(cid).lastCheck.reason, 'cooldown');
    assert.equal(check(9100, 3000), true);
    compactor.captureTurnPayload(cid, { request: { contents: turns.slice(0, 11) } });
    assert.equal(check(9100, 3000), false);
    assert.equal(compactor.getStatus(cid).lastCheck.reason, 'too_few_turns');

    // Append more turns so round 2 compacts the already-compacted effective history
    const turns2 = [...turns];
    for (let i = 8; i < 16; i += 1) {
      turns2.push(makeTurn('user', `Round2 User ${i}: ${'C'.repeat(2400)}`));
      turns2.push(makeTurn('model', `Round2 Model ${i}: ${'D'.repeat(2400)}`));
    }
    turns2[30] = structuredClone(turns2[24]);
    compactor.captureTurnPayload(cid, { model: 'gemini-4-neon-high', request: { contents: turns2 } }, { model: 'gemini-4-neon-high' });

    const r2 = await compactor.runCompaction(cid, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 6000,
      reason: 'auto',
      sendUpstream: mockUpstream
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.status.count, 2);

    const diskState = JSON.parse(fs.readFileSync(path.join(tmpDir, `${cid}.json`), 'utf8'));
    assert.equal(diskState.splitIdx, 24, 'keep the selected anchor even when its text repeats later');

    const outbound = { request: { contents: structuredClone(turns2) } };
    const applied = compactor.applyToPayload(cid, outbound);
    assert.equal(applied.applied, true);
    assert.ok(outbound.request.contents.length < turns2.length);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('buildCompactedContents heals drifted splitIdx by scanning full contents array for anchorFingerprint', () => {
  const turns = [];
  for (let i = 0; i < 25; i += 1) {
    turns.push(makeTurn('user', `Turn U${i}: ${'X'.repeat(600)}`));
    turns.push(makeTurn('model', `Turn M${i}: ${'Y'.repeat(600)}`));
  }
  const split = splitHistoryForCodexCompact(turns, { keepTailTokens: 3000 });
  assert.equal(split.canCompact, true);
  // Intentionally drift splitIdx far away from actual anchor position
  const driftedState = {
    summaryText: '## Hand-off\nDrifted snapshot summary text that is long enough.',
    splitIdx: 5,
    anchorMode: split.anchorMode,
    anchorFingerprint: split.anchorFingerprint
  };
  const res = buildCompactedContents(turns, driftedState);
  assert.equal(res.applied, true);
  assert.ok(res.contents.length < turns.length);
});

test('resolveCascadeId scans recent conversation DBs even when candidateCascadeIds is empty', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-resolve-cid-'));
  try {
    const cid = '55555555-6666-4777-8888-999999999999';
    const trajId = '1437b883-d20a-4b1c-8e00-111111111111';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT);');
    db.prepare('INSERT INTO trajectory_meta (trajectory_id) VALUES (?)').run(trajId);
    db.close();

    const reader = createMetricsReader({ getDatabaseSync: () => DatabaseSync, getConfig: () => ({}) });
    const resolved = reader.resolveCascadeId(trajId, { conversationsDir: tmpDir, candidateCascadeIds: [] });
    assert.equal(resolved, cid);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('proxy tool-pass fast-return still invokes maybeScheduleAutoCompact', () => {
  const proxySrc = fs.readFileSync(path.join(process.cwd(), 'core/flow/proxy.mjs'), 'utf8');
  const toolPassIdx = proxySrc.indexOf("detail: 'tool'");
  assert.ok(toolPassIdx > 0);
  const slice = proxySrc.slice(toolPassIdx, toolPassIdx + 700);
  assert.match(slice, /maybeScheduleAutoCompact\(/);
});

test('telemetry renderer shows estimated ctx pct and savings immediately on flowCompactedPending without marking native pending', () => {
  const inlineHtml = buildInlineTelemetryHtml({
    telemetryLayout: 'compact',
    telemetryCacheMode: 'session',
    statusDotHtml: '<span class="ag-ctx-pending-dot ag-dot-idle"></span>',
    displayTps: 88,
    ttft: 1.2,
    lastCtx: 420000,
    limitKStr: '512k',
    ctxClass: 'ag-ctx-warn',
    ctxPct: 82,
    compactedPending: true,
    compactedEstPct: 12,
    compactedEstTokens: 62000,
    outTok: 500,
    lastCacheRate: '80.0',
    sessionCacheRate: '82.0'
  });
  assert.match(inlineHtml, /class="ag-ctx-compacted">Ctx ~12%<\/span>/);
  assert.doesNotMatch(inlineHtml, /已压缩/);

  const tooltipHtml = buildMetricsTooltipHtml({
    genIdx: 10,
    streamTps: 88,
    e2eTps: 70,
    streamTpsValid: true,
    last: { ctx: 420000, inTok: 12000, cacheWrite: 0, cacheRead: 408000, ttft: 1.2, stream: 3.1, totDur: 4.3, outTok: 500, thinkTok: 200, respTok: 300, modelName: 'gemini-4-neon-high' },
    lastCacheRate: '80.0',
    ctxPct: 82,
    contextLimitTokens: 512000,
    limitKStr: '512k',
    remainCtx: 92000,
    compactedPending: true,
    nativeCompactedPending: false,
    nativeCompactingNow: false,
    flowCompactedPending: true,
    compactedEstPct: 12,
    compactedEstTokens: 62000,
    flowSavedTokensEst: 201657,
    compactSummaryKb: 0,
    compactingNow: false,
    generatingPending: false,
    pendingRetrying: false,
    lastErrorMsg: '',
    turnSteps: 1,
    turnOut: 500,
    turnThink: 200,
    turnResp: 300,
    turnDur: 4.3,
    userStepsCount: 5,
    validCount: 10,
    totalIn: 50000,
    totalCacheWrite: 0,
    totalCache: 350000,
    totalPrompt: 400000,
    sessionCacheRate: '82.0',
    totalOut: 3000,
    totalThink: 1000,
    totalResp: 2000
  });
  assert.match(tooltipHtml, /约已使用 12%/);
  assert.match(tooltipHtml, /≈62k \/ 512k/);
  assert.match(tooltipHtml, /已省 ~202k/);
  assert.match(tooltipHtml, /data-native-pending="0"/);
});

test('sqlite-metrics includes flowCompSig in cache signature and cdp-bridge pushes immediate refresh on compact events', () => {
  const metricsSrc = fs.readFileSync(path.join(process.cwd(), 'core/daemon/sqlite-metrics.mjs'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(process.cwd(), 'core/daemon/cdp-bridge.mjs'), 'utf8');

  assert.match(metricsSrc, /flowCompSig/);
  assert.match(metricsSrc, /flowCompactedPending/);
  assert.match(bridgeSrc, /ev\.type === 'compact-cleared'/);
  assert.match(bridgeSrc, /syncMetricsForSession\(true\)/);
});

test('compactor awaitInFlight blocks until running compaction completes and proxy gates next turn on it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compact-wait-'));
  try {
    const compactor = createFlowCompactor({ compactionDir: tmpDir });
    const cid = 'wait-session-1234';
    const contents = [];
    for (let i = 0; i < 8; i += 1) {
      contents.push({ role: 'user', parts: [{ text: `User step ${i}: ` + 'x'.repeat(300) }] });
      contents.push({ role: 'model', parts: [{ text: `Model step ${i}: ` + 'y'.repeat(300) }] });
    }
    compactor.captureTurnPayload(cid, { model: 'gemini-4-neon-high', request: { contents } });

    let releaseSummary = null;
    const summaryGate = new Promise((resolve) => {
      releaseSummary = resolve;
    });
    const compactPromise = compactor.runCompaction(cid, {
      upstream: 'https://example.invalid',
      authHeaders: { authorization: 'Bearer test' },
      keepTailTokens: 200,
      reason: 'auto',
      sendUpstream: async () => {
        await summaryGate;
        const summary = '- **当前目标与用户约束**：继续测试压缩门控。\n- **已验证事实与完成进度**：已捕获前序轮次。\n- **待完成下一步**：等待总结完成后再放行下一轮请求。';
        return {
          status: 200,
          body: `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: summary }] }, finishReason: 'STOP' }] } })}\n\n`
        };
      }
    });

    assert.equal(compactor.getStatus(cid).inFlight, true);
    let waiterResolved = false;
    const waitPromise = compactor.awaitInFlight(cid, { timeoutMs: 5000 }).then((r) => {
      waiterResolved = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(waiterResolved, false, 'session turn must wait while compaction is still running');

    releaseSummary();
    const [cRes, wRes] = await Promise.all([compactPromise, waitPromise]);
    assert.equal(cRes.ok, true);
    assert.equal(wRes.waited, true);
    assert.equal(wRes.timedOut, false);
    assert.equal(compactor.getStatus(cid).inFlight, false);

    const nextPayload = { request: { contents: structuredClone(contents) } };
    const applied = compactor.applyToPayload(cid, nextPayload);
    assert.equal(applied.applied, true);

    const proxySrc = fs.readFileSync(path.join(process.cwd(), 'core/flow/proxy.mjs'), 'utf8');
    assert.match(proxySrc, /compactor\.awaitInFlight/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('proxy holds passthrough SSE stream open until auto-compaction finishes and serializes manual compactNow during active turn', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-stream-gate-'));
  let releaseCompact = null;
  let manualTurnRelease = null;
  let compactRequests = 0;
  let turnRequests = 0;
  let nextTurnEncoding;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const isCompactReq = raw.includes('ag-codex-compact-') || raw.includes('高密度工程上下文交接摘要生成器');
      if (isCompactReq) {
        compactRequests += 1;
        await new Promise((r) => {
          releaseCompact = r;
        });
        const summary = '- **当前目标与用户约束**：保持流内串行。\n- **已验证事实与完成进度**：已完成前置步骤。\n- **待完成下一步**：继续执行。';
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.end(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: summary }] }, finishReason: 'STOP' }] } })}\n\n`);
        return;
      }
      turnRequests += 1;
      if (turnRequests === 2) nextTurnEncoding = req.headers['accept-encoding'];
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'First chunk' }] } }] } })}\n\n`);
      res.end(
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { parts: [{ text: ' done' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: turnRequests === 1 ? 7000 : 200, candidatesTokenCount: 10 }
          }
        })}\n\n`
      );
    });
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upPort = mockUpstream.address().port;

  const events = [];
  const { server, compactNow } = createFlowProxyServer({
    getConfig: () => ({
      enabled: true,
      defaultMode: 'default',
      upstream: `http://127.0.0.1:${upPort}`,
      compactEnabled: true,
      compactThresholdPct: 75,
      compactKeepTailTokens: 4000
    }),
    getContextWindow: () => 8000,
    getActiveMainSessions: () => ['gate-cid-00112233'],
    sessionStore: createFlowSessionStore({ storePath: path.join(tmpDir, 'flow-sessions.json') }),
    compactionDir: path.join(tmpDir, 'compactions'),
    onEvent: (ev) => events.push(ev)
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const cid = 'gate-cid-00112233';
    const contents = [];
    for (let i = 0; i < 8; i += 1) {
      contents.push({ role: 'user', parts: [{ text: `Turn ${i}: ` + 'a'.repeat(1800) }] });
      contents.push({ role: 'model', parts: [{ text: `Resp ${i}: ` + 'b'.repeat(1800) }] });
    }

    // 1. Auto-compaction holds passthrough SSE stream open until summary completes
    const payload1 = JSON.stringify({
      model: 'gemini-4-neon-high',
      request: {
        labels: { trajectory_id: cid },
        contents
      }
    });
    let stream1Ended = false;
    const req1Promise = new Promise((resolve, reject) => {
      const creq = http.request(
        {
          hostname: '127.0.0.1',
          port: proxyPort,
          method: 'POST',
          path: '/v1internal:streamGenerateContent?alt=sse',
          headers: { 'Content-Type': 'application/json', authorization: 'Bearer test-token' }
        },
        (cres) => {
          const bufs = [];
          cres.on('data', (d) => bufs.push(d));
          cres.on('end', () => {
            stream1Ended = true;
            resolve(Buffer.concat(bufs).toString('utf8'));
          });
        }
      );
      creq.on('error', reject);
      creq.end(payload1);
    });

    // Wait until upstream compaction call has started while client SSE is still open
    for (let i = 0; i < 40 && compactRequests === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(turnRequests, 1);
    assert.equal(compactRequests, 1);
    assert.equal(stream1Ended, false, 'client SSE response must stay open until auto-compaction completes');

    const waitingTurn = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: 'Bearer test-token',
        'Accept-Encoding': 'gzip'
      },
      body: payload1,
      signal: AbortSignal.timeout(10000)
    });
    const reader = waitingTurn.body.pipeThrough(new TextDecoderStream()).getReader();
    let waitingBody = '';
    while (!waitingBody.includes(': ag-compacting\n\n')) {
      const { done, value } = await reader.read();
      assert.equal(done, false, 'waiting turn must receive a heartbeat before the summary completes');
      waitingBody += value;
    }
    assert.equal(turnRequests, 1, 'waiting turn must stay local while compaction is in flight');

    releaseCompact();
    const body1 = await req1Promise;
    assert.equal(stream1Ended, true);
    assert.match(body1, /First chunk/);
    assert.ok(events.some((e) => e.type === 'compact' && e.ok === true));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      waitingBody += value;
    }
    assert.match(waitingBody, /First chunk/);
    assert.match(waitingBody, / done/);
    assert.equal(nextTurnEncoding, 'identity');

    // 2. Manual compactNow during active turn queues into the active turn's stream gate (never concurrent)
    let manualTurnStarted = false;
    mockUpstream.removeAllListeners('request');
    mockUpstream.on('request', (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw.includes('ag-codex-compact-') || raw.includes('高密度工程上下文交接摘要生成器')) {
          compactRequests += 1;
          await new Promise((r) => {
            releaseCompact = r;
          });
          const summary = '- **当前目标与用户约束**：手动压缩排队验证。\n- **已验证事实与完成进度**：活跃流结束后执行。\n- **待完成下一步**：完成并返回。';
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: summary }] }, finishReason: 'STOP' }] } })}\n\n`);
          return;
        }
        manualTurnStarted = true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'Active turn' }] } }] } })}\n\n`);
        await new Promise((r) => {
          manualTurnRelease = r;
        });
        res.end(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: ' finished' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 10 }
            }
          })}\n\n`
        );
      });
    });

    let stream2Ended = false;
    const req2Promise = new Promise((resolve, reject) => {
      const creq = http.request(
        {
          hostname: '127.0.0.1',
          port: proxyPort,
          method: 'POST',
          path: '/v1internal:streamGenerateContent?alt=sse',
          headers: { 'Content-Type': 'application/json', authorization: 'Bearer test-token' }
        },
        (cres) => {
          const bufs = [];
          cres.on('data', (d) => bufs.push(d));
          cres.on('end', () => {
            stream2Ended = true;
            resolve(Buffer.concat(bufs).toString('utf8'));
          });
        }
      );
      creq.on('error', reject);
      creq.end(payload1);
    });

    for (let i = 0; i < 40 && !manualTurnStarted; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(manualTurnStarted, true);

    const compact2Promise = compactNow(cid);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(compactRequests, 1, 'compactNow must NOT run concurrently while active turn stream is still generating');

    manualTurnRelease();
    for (let i = 0; i < 40 && compactRequests < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(compactRequests, 2, 'queued manual compactNow runs once active turn stream finishes');
    assert.equal(stream2Ended, false, 'client SSE response remains held open during queued manual compaction');

    releaseCompact();
    const [c2Res, body2] = await Promise.all([compact2Promise, req2Promise]);
    assert.equal(c2Res.ok, true);
    assert.equal(stream2Ended, true);
    assert.match(body2, /Active turn/);
  } finally {
    releaseCompact?.();
    manualTurnRelease?.();
    await Promise.all([
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
      new Promise((r) => {
        mockUpstream.close(r);
        mockUpstream.closeAllConnections();
      })
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
