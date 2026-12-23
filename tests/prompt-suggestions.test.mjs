/**
 * tests/prompt-suggestions.test.mjs — Prompt Suggestions Engine, Text Cleaning & Worker Rotation Race Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  PROMPT_SUGGEST_SYSTEM_INSTRUCTION,
  cleanOrphanedPromptSuggestBrains,
  cleanOrphanedPromptSuggestDbs,
  cleanPromptSuggestionText,
  createPromptSuggestionEngine,
  ensurePromptSuggestWorkDir,
  formatShellCommand
} from '../core/daemon/prompt-suggest.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMockChild(bin, args) {
  const child = new EventEmitter();
  child.bin = bin;
  child.args = args;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.signals = [];
  child.written = [];
  child.stdin = {
    ended: false,
    destroyed: false,
    write(chunk) {
      child.written.push(String(chunk));
      return true;
    },
    end() {
      this.ended = true;
    },
    destroy() {
      this.destroyed = true;
    }
  };
  child.stdout = new EventEmitter();
  child.stdout.destroyed = false;
  child.stdout.destroy = function () {
    this.destroyed = true;
  };
  child.stderr = new EventEmitter();
  child.stderr.destroyed = false;
  child.stderr.resume = function () {};
  child.stderr.destroy = function () {
    this.destroyed = true;
  };
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    child.signals.push(sig);
    return true;
  };
  child.emitStdout = (obj) => {
    const line = typeof obj === 'string' ? obj : JSON.stringify(obj) + '\n';
    child.stdout.emit('data', Buffer.from(line, 'utf8'));
  };
  child.finishExit = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  return child;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('cleanPromptSuggestionText strips quotes, markers, and filters NONE or empty strings', () => {
  assert.equal(cleanPromptSuggestionText('“帮我跑一下单元测试”'), '帮我跑一下单元测试');
  assert.equal(cleanPromptSuggestionText('⟫ 提交这次改动吧\n多余第二行'), '提交这次改动吧');
  assert.equal(cleanPromptSuggestionText('NONE'), '');
  assert.equal(cleanPromptSuggestionText('none'), '');
  assert.equal(cleanPromptSuggestionText('无'), '');
  assert.equal(cleanPromptSuggestionText('a'), '');
  assert.equal(cleanPromptSuggestionText('```text\ncode\n```'), '');
});

test('createPromptSuggestionEngine degrades cleanly when disabled or agy binary is missing', async () => {
  const disabledEngine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: false } }),
    resolveBin: () => ''
  });
  assert.equal(
    await disabledEngine.suggest({ fingerprint: 'fp-1', lastUser: 'hi', lastAssistant: 'hello' }),
    ''
  );

  const missingBinEngine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => ''
  });
  assert.equal(
    await missingBinEngine.suggest({ fingerprint: 'fp-2', lastUser: 'hi', lastAssistant: 'hello' }),
    ''
  );
  missingBinEngine.stop();
});

test('worker rotation waits for old agy exit, ignores stale events, and never leaks under syncState heartbeat (Issue #8)', async () => {
  const spawned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-3.8-flash-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      spawned.push(c);
      return c;
    },
    stopKillTimeoutMs: 200,
    restartGraceMs: 20,
    maxTurnsPerWorker: 1
  });

  engine.syncState();
  assert.equal(spawned.length, 1);
  const workerA = spawned[0];

  // Warmup worker A
  workerA.emitStdout({ event: 'init' });
  assert.equal(workerA.written.length, 1, 'warmup prompt should be written');
  workerA.emitStdout({ event: 'result', result: { response: 'OK' } });
  assert.equal(engine.getStatus().warmed, true);

  // Run 1 turn -> hits maxTurnsPerWorker = 1 and triggers rotation
  const suggestPromise = engine.suggest({
    fingerprint: 'fp-rotate-1',
    lastUser: '修一下 bug',
    lastAssistant: '已修好并测试通过'
  });
  assert.equal(workerA.written.length, 2);
  workerA.emitStdout({ event: 'result', result: { response: '帮我提交并推送' } });
  assert.equal(await suggestPromise, '帮我提交并推送');

  // Worker A was asked to stop via SIGTERM, but has NOT exited yet
  assert.deepEqual(workerA.signals, ['SIGTERM']);
  assert.equal(engine.getStatus().stoppingCount, 1);
  assert.equal(engine.getStatus().starting, true);

  // Heartbeat syncState() ticks while Worker A is still shutting down -> MUST NOT spawn Worker B concurrently
  engine.syncState();
  engine.syncState();
  await wait(40);
  assert.equal(spawned.length, 1, 'must wait for old worker exit before spawning replacement');

  // Stray output from retiring Worker A must be ignored
  workerA.emitStdout({ event: 'init' });
  assert.equal(workerA.written.length, 2, 'stale init must not write warmup');

  // Worker A finally exits -> streams destroyed, single Worker B spawns after grace delay
  workerA.finishExit(0, 'SIGTERM');
  assert.equal(workerA.stdin.destroyed, true);
  assert.equal(workerA.stdout.destroyed, true);
  assert.equal(workerA.stderr.destroyed, true);
  assert.equal(engine.getStatus().stoppingCount, 0);

  await wait(45);
  assert.equal(spawned.length, 2, 'exactly one replacement worker B should spawn after A exits');
  const workerB = spawned[1];
  assert.equal(engine.getStatus().running, true);

  // Even if an old child somehow emits a late exit/error after B is active, B must stay owned
  workerA.emit('error', new Error('late error'));
  workerA.emit('exit', 0, null);
  engine.syncState();
  assert.equal(spawned.length, 2, 'late events from A must never null B or trigger worker C');
  assert.equal(engine.getStatus().running, true);

  // Clean shutdown
  engine.stop();
  workerB.finishExit(0, 'SIGTERM');
});

test('stop() escalates to SIGKILL when a hung agy worker ignores SIGTERM', async () => {
  const spawned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-3.8-flash-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      spawned.push(c);
      return c;
    },
    stopKillTimeoutMs: 35,
    restartGraceMs: 15
  });

  engine.syncState();
  const workerA = spawned[0];
  engine.stop({ wantRestart: true });
  assert.deepEqual(workerA.signals, ['SIGTERM']);

  // Worker A ignores SIGTERM -> watchdog sends SIGKILL
  await wait(60);
  assert.deepEqual(workerA.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(workerA.stdin.destroyed, true);

  // Once killed process exits, replacement starts cleanly
  workerA.finishExit(null, 'SIGKILL');
  await wait(40);
  assert.equal(spawned.length, 2);

  engine.stop();
  spawned[1].finishExit(0, 'SIGTERM');
});

test('Windows worker teardown tree-kills the agy process group instead of leaking MCP children', async () => {
  // 回归根因：Windows 上 `child.kill('SIGKILL')` 只能杀掉 agy 本体，agy 派生出的 MCP 子进程会变孤儿；
  // 必须用 taskkill /T /F 收整棵树，否则每轮换模型/改设置都会泄漏一组常驻进程。
  const spawned = [];
  const treeKills = [];
  const engine = createPromptSuggestionEngine({
    platform: 'win32',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      c.pid = 8200 + spawned.length;
      spawned.push(c);
      return c;
    },
    winTreeKillImpl: (pid, opts) => {
      treeKills.push({ pid, sync: Boolean(opts && opts.sync) });
      return true;
    },
    stopKillTimeoutMs: 40,
    restartGraceMs: 10
  });

  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 1);

  // 优雅停：只关 stdin，不发 SIGTERM（Windows 上 `agy` 不认 SIGTERM）
  engine.stop({ wantRestart: false });
  assert.equal(spawned[0].stdin.ended, true, 'graceful stop must close stdin');
  assert.deepEqual(spawned[0].signals, [], 'win32 graceful stop must never send SIGTERM');

  // 超时仍未退出 → 异步 taskkill 整棵树
  await wait(120);
  assert.deepEqual(treeKills, [{ pid: 8200, sync: false }], 'hung worker must be tree-killed asynchronously');
  spawned[0].finishExit(1, null);
  await wait(20);

  // daemon 退出路径：terminateAll 必须同步收树，不能留给进程自己退
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 2);
  engine.stop({ wantRestart: false });
  assert.deepEqual(spawned[1].signals, [], 'second graceful stop must also skip SIGTERM');
  engine.stop({ wantRestart: false, terminateAll: true });
  assert.deepEqual(
    treeKills[treeKills.length - 1],
    { pid: 8201, sync: true },
    'terminateAll on Windows must synchronously tree-kill lingering workers'
  );
  spawned[1].finishExit(1, null);

  // taskkill 不可用（或 stdin 已被销毁）时必须退回 SIGKILL，不能静静挂死
  const spawned3 = [];
  const eng3 = createPromptSuggestionEngine({
    platform: 'win32',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => 'C:\\Users\\demo\\agy.exe',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      c.pid = 8300;
      spawned3.push(c);
      return c;
    },
    winTreeKillImpl: () => false,
    stopKillTimeoutMs: 500
  });
  eng3.syncState({ eagerStart: true });
  spawned3[0].stdin.destroyed = true;
  eng3.stop({ wantRestart: false });
  assert.deepEqual(
    spawned3[0].signals,
    ['SIGKILL'],
    'destroyed stdin plus a failed tree kill must fall back to SIGKILL'
  );
  spawned3[0].finishExit(1, null);
});

test('model switch serializes teardown before spawning new model and disabling during rotation cancels restart', async () => {
  const spawned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-3.8-flash-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      spawned.push(c);
      return c;
    },
    stopKillTimeoutMs: 200,
    restartGraceMs: 15
  });

  engine.syncState();
  assert.equal(spawned.length, 1);
  const workerA = spawned[0];

  // Switch model while Worker A is running -> must retire A first, NOT spawn B concurrently
  cfg.promptSuggestionModel = 'gemini-4-neon-medium';
  engine.syncState();
  assert.deepEqual(workerA.signals, ['SIGTERM']);
  assert.equal(spawned.length, 1, 'model switch must not spawn concurrently while old worker is alive');

  workerA.finishExit(0, 'SIGTERM');
  await wait(40);
  assert.equal(spawned.length, 2);
  assert.ok(spawned[1].args.includes('gemini-4-neon-medium'));

  // Now trigger another model switch, then disable before workerB exits -> must NOT spawn workerC
  cfg.promptSuggestionModel = 'gemini-3.8-flash-high';
  engine.syncState();
  cfg.modules.promptSuggestions = false;
  engine.syncState();
  spawned[1].finishExit(0, 'SIGTERM');
  await wait(40);
  assert.equal(spawned.length, 2, 'disabling promptSuggestions during rotation must cancel pending spawn');
});

test('runUtilityPrompt executes isolated one-shot call and never reuses promptSuggestions warm worker', async () => {
  const spawned = [];
  let execCalls = 0;
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, promptSuggestionModel: 'gemini-3.8-flash-low', modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args) => {
      const c = createMockChild(bin, args);
      spawned.push(c);
      return c;
    },
    execFileImpl: async (_bin, args) => {
      execCalls += 1;
      assert.ok(args.includes('--print'));
      return { stdout: '重构账号管理与预测卡片\n' };
    }
  });

  engine.syncState();
  assert.equal(spawned.length, 1);
  // Warm up the persistent worker
  spawned[0].stdout.emit('data', Buffer.from(JSON.stringify({ event: 'init' }) + '\n'));
  spawned[0].stdout.emit('data', Buffer.from(JSON.stringify({ event: 'result', result: { response: 'OK' } }) + '\n'));
  await wait(20);
  const writesBefore = spawned[0].written.length;

  const out = await engine.runUtilityPrompt('总结会话标题');
  assert.equal(out, '重构账号管理与预测卡片');
  assert.equal(execCalls, 1);
  assert.equal(spawned[0].written.length, writesBefore, 'runUtilityPrompt must not write to persistent suggestion worker');
  engine.stop();
  spawned[0].finishExit(0, 'SIGTERM');
});

test('listModels prefers live LS catalog even when agy CLI binary is absent', async () => {
  const liveFamilies = [
    {
      key: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen',
      recommended: true,
      defaultEffort: 'Low',
      efforts: [{ label: 'Low', id: 'gemini-4-hydrogen-low' }]
    }
  ];
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '',
    listLiveModels: async () => liveFamilies
  });

  const res = await engine.listModels({ force: true });
  assert.equal(res.fetched, true);
  assert.equal(res.source, 'ls');
  assert.deepEqual(res.families, liveFamilies);
});

test('agy startup ERROR result never fakes warmed=true, exposes errorCode/lastError, halts respawn loop until model change or resetError, and omits --effort for suffixless models', async () => {
  let fakeNow = 10000;
  const spawned = [];
  const cfg = {
    enabled: true,
    modules: { promptSuggestions: true },
    promptSuggestionModel: 'gemini-3.8-flash-low'
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/Users/demo/.local/bin/agy',
    spawnImpl: (bin, args) => {
      const child = createMockChild(bin, args);
      spawned.push(child);
      return child;
    },
    now: () => fakeNow
  });

  // 1. Default deprecated model emits ERROR result before init (exact agy 1.5.25 output)
  engine.syncState();
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes('--effort'));
  spawned[0].stderr.emit(
    'data',
    Buffer.from('error: invalid model selection (--model "gemini-3.8-flash-low" --effort "low"): --effort is not supported for model "gemini-3.8-flash-low"\n')
  );
  spawned[0].stdout.emit(
    'data',
    Buffer.from(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '',
          status: 'ERROR',
          response: '',
          error:
            'invalid model selection (--model "gemini-3.8-flash-low" --effort "low"): --effort is not supported for model "gemini-3.8-flash-low"'
        }
      }) + '\n'
    )
  );
  spawned[0].finishExit(1, null);

  const errStatus = engine.getStatus();
  assert.equal(errStatus.ready, false, 'Must not mark ready when init never arrived');
  assert.equal(errStatus.warmed, false, 'Startup ERROR result must NEVER fake warmed=true');
  assert.equal(errStatus.errorCode, 'invalid_model');
  assert.match(errStatus.lastError, /invalid model selection/);

  // 2. Subsequent background syncState() polls MUST NOT respawn in a loop for the same invalid model
  fakeNow += 120000;
  engine.syncState();
  engine.syncState();
  assert.equal(spawned.length, 1, 'Circuit breaker must halt respawn loop for invalid_model');

  // 3. Suggest request while circuit-open settles immediately as uncompleted without spawning
  const res = await engine.suggestWithMeta({
    fingerprint: 'fp-blocked',
    conversationId: 'c1',
    lastUser: 'hi',
    lastAssistant: 'done'
  });
  assert.deepEqual(res, { completed: false, suggestion: '' });
  assert.equal(spawned.length, 1);

  // 4. Switching to a suffixless custom model clears error & omits --effort flag
  cfg.promptSuggestionModel = 'custom-single-tier';
  engine.syncState();
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].args.includes('--effort'), false, 'Suffixless model must omit --effort');
  assert.equal(engine.getStatus().errorCode, '');

  // 5. Real init + warmup OK result sets warmed=true cleanly
  spawned[1].stdout.emit('data', Buffer.from(JSON.stringify({ event: 'init' }) + '\n'));
  assert.equal(engine.getStatus().ready, true);
  assert.equal(engine.getStatus().warmed, false);
  spawned[1].stdout.emit(
    'data',
    Buffer.from(JSON.stringify({ event: 'result', result: { status: 'OK', response: 'OK' } }) + '\n')
  );
  assert.equal(engine.getStatus().warmed, true);
  assert.equal(engine.getStatus().lastError, '');

  engine.stop({ terminateAll: true });
  spawned[1].finishExit(0, 'SIGTERM');
});

test('agy pre-ready non-zero exit captures stderr and applies exponential backoff (5s -> 15s)', () => {
  let fakeNow = 50000;
  const spawned = [];
  const cfg = {
    enabled: true,
    modules: { promptSuggestions: true },
    promptSuggestionModel: 'gemini-4-hydrogen-low'
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/Users/demo/.local/bin/agy',
    spawnImpl: (bin, args) => {
      const child = createMockChild(bin, args);
      spawned.push(child);
      return child;
    },
    now: () => fakeNow
  });

  // First crash -> 5s backoff
  engine.syncState();
  assert.equal(spawned.length, 1);
  spawned[0].stderr.emit('data', Buffer.from('error: temporary upstream disconnect\n'));
  spawned[0].finishExit(1, null);
  assert.equal(engine.getStatus().errorCode, 'worker_error');
  assert.equal(engine.getStatus().lastError, 'temporary upstream disconnect');

  fakeNow += 4999;
  engine.syncState();
  assert.equal(spawned.length, 1, 'Must hold off before 5s backoff expires');

  // After 5s -> retries once; second crash -> 15s backoff
  fakeNow += 1;
  engine.syncState();
  assert.equal(spawned.length, 2);
  spawned[1].stderr.emit('data', Buffer.from('error: temporary upstream disconnect\n'));
  spawned[1].finishExit(1, null);

  fakeNow += 14999;
  engine.syncState();
  assert.equal(spawned.length, 2, 'Second failure must back off 15s');

  // Explicit resetError bypasses backoff immediately
  engine.syncState({ resetError: true });
  assert.equal(spawned.length, 3);
  engine.stop({ terminateAll: true });
  spawned[2].finishExit(0, 'SIGTERM');
});

// ---------------------------------------------------------------------------
// Inline minimal DOM harness that really executes core/runtime/70-prompt-suggestions.js.
// Selector matching uses matchAll (no /g lastIndex state) and supports '^=' so
// that CANCEL_BTN_SELECTOR like [aria-label^="Cancel ("] resolves correctly.
// ---------------------------------------------------------------------------
const PROMPT_SUGGESTIONS_SOURCE = fs.readFileSync(
  fileURLToPath(new URL('../core/runtime/70-prompt-suggestions.js', import.meta.url)),
  'utf8'
);

function createPromptSuggestionsHarness() {
  const timers = new Map();
  const rafs = new Map();
  const observers = [];
  const requests = [];
  let timerSeq = 0;
  let rafSeq = 0;

  function matchesSingle(el, selector) {
    const s = String(selector || '').trim();
    if (!s) return false;
    for (const m of s.matchAll(/\[([^=^\]~|*$:]+)(?:(\^?=)["']?([^"'\]]*)["']?)?\]/g)) {
      const attrName = m[1];
      const op = m[2] || '';
      const expected = m[3];
      const val = attrName === 'hidden' && el.hidden ? '' : el.getAttribute(attrName);
      if (val === null || val === undefined) return false;
      if (op === '=' && val !== expected) return false;
      if (op === '^=' && !String(val).startsWith(expected)) return false;
    }
    for (const m of s.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      if (!String(el.className || '').split(/\s+/).filter(Boolean).includes(m[1])) return false;
    }
    const tagMatch = s.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
    return true;
  }

  function matches(el, selectorList) {
    if (!el || !selectorList) return false;
    return String(selectorList)
      .split(',')
      .some((part) => (part.trim() ? matchesSingle(el, part) : false));
  }

  class El {
    constructor(tag, ownerDocument) {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.ownerDocument = ownerDocument || null;
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.className = '';
      this.style = {};
      this.innerText = undefined;
      this.title = '';
      this.hidden = false;
      this.isConnected = false;
      this.listeners = new Map();
      this._text = '';
    }
    get textContent() {
      return this._text;
    }
    set textContent(value) {
      this._text = value === null || value === undefined ? '' : String(value);
    }
    get classList() {
      const self = this;
      const read = () => String(self.className || '').split(/\s+/).filter(Boolean);
      return {
        contains: (cls) => read().includes(cls),
        add: (cls) => {
          const list = read();
          if (!list.includes(cls)) list.push(cls);
          self.className = list.join(' ');
        },
        remove: (cls) => {
          self.className = read().filter((c) => c !== cls).join(' ');
        }
      };
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'hidden') this.hidden = true;
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === 'hidden') this.hidden = false;
    }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentElement = null;
      child.isConnected = false;
      return child;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matches(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      const all = this.querySelectorAll(selector);
      return all.length ? all[0] : null;
    }
    getBoundingClientRect() {
      return { width: 800, height: this.hidden ? 0 : 20, top: 0, left: 0, right: 800, bottom: 20 };
    }
    compareDocumentPosition(other) {
      let root = this;
      while (root.parentElement) root = root.parentElement;
      const order = [];
      const walk = (node) => {
        order.push(node);
        for (const child of node.children) walk(child);
      };
      walk(root);
      const selfIdx = order.indexOf(this);
      const otherIdx = order.indexOf(other);
      if (selfIdx < 0 || otherIdx < 0 || selfIdx === otherIdx) return 0;
      return selfIdx < otherIdx ? 4 : 2;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(ev) {
      const list = this.listeners.get(ev.type) || [];
      for (const fn of list.slice()) fn(ev);
      return !ev.defaultPrevented;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {}
  }

  const createEvent = (type, init = {}) => {
    const ev = Object.assign({ type, defaultPrevented: false }, init);
    ev.preventDefault = () => {
      ev.defaultPrevented = true;
    };
    ev.stopPropagation = () => {};
    return ev;
  };

  class FakeInputEvent {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = type;
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
  }

  class FakeClipboardEvent extends FakeInputEvent {}

  class FakeDataTransfer {
    constructor() {
      this.data = {};
    }
    setData(kind, value) {
      this.data[kind] = String(value);
    }
    getData(kind) {
      return this.data[kind] || '';
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger(records) {
      if (!this.disconnected) this.callback(records);
    }
  }

  const doc = {
    nodeType: 9,
    title: '',
    activeElement: null,
    listeners: new Map(),
    createElement(tag) {
      return new El(tag, doc);
    },
    createRange() {
      return { selectNodeContents() {}, collapse() {} };
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(doc.body);
      return out;
    },
    querySelector(selector) {
      const all = doc.querySelectorAll(selector);
      return all.length ? all[0] : null;
    },
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = doc.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(typeOrEvent, init) {
      const ev = typeof typeOrEvent === 'string' ? createEvent(typeOrEvent, init) : typeOrEvent;
      const list = doc.listeners.get(ev.type) || [];
      for (const fn of list.slice()) fn(ev);
      return ev;
    }
  };
  doc.body = new El('body', doc);
  doc.body.isConnected = true;
  doc.activeElement = doc.body;

  const win = {
    __ag_cleanup_fns: [],
    __agRequestPromptSuggestion: (json) => {
      requests.push(JSON.parse(json));
    },
    location: { pathname: '/', search: '' },
    getSelection: () => null,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!win.listeners.has(type)) win.listeners.set(type, []);
      win.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = win.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = win.listeners.get(ev.type) || [];
      for (const fn of list.slice()) fn(ev);
      return true;
    }
  };

  const sandbox = {
    window: win,
    document: doc,
    console,
    JSON,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Promise,
    Error,
    TypeError,
    setTimeout(fn, delay) {
      timerSeq += 1;
      const id = timerSeq;
      timers.set(id, { id, fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(fn) {
      rafSeq += 1;
      const id = rafSeq;
      rafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      position: 'relative',
      paddingTop: '8px',
      paddingLeft: '12px',
      paddingRight: '12px',
      fontSize: '14px',
      lineHeight: '20px'
    }),
    InputEvent: FakeInputEvent,
    ClipboardEvent: FakeClipboardEvent,
    DataTransfer: FakeDataTransfer,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_PRECEDING: 2 },
    IS_SWARM_PLUGIN_FRAME: false,
    ENABLED: true,
    MODULES: { promptSuggestions: true, i18n: false }
  };
  sandbox.self = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(PROMPT_SUGGESTIONS_SOURCE, context, { filename: '70-prompt-suggestions.js' });
  vm.runInContext('mountPromptSuggestions();', context, { filename: 'mount-prompt-suggestions.js' });

  function makePane({ cascadeId, isSide = false, userText = '', assistantText = '' }) {
    const view = doc.createElement('div');
    view.setAttribute('data-testid', isSide ? 'side-question-tab-content' : 'conversation-view');
    if (!isSide) view.setAttribute('data-cascade-id', cascadeId || 'conv-test');

    const userEl = doc.createElement('div');
    userEl.setAttribute('data-testid', 'user-message-content');
    userEl.textContent = userText;

    const assistantEl = doc.createElement('div');
    assistantEl.setAttribute('data-markdown-root', '');
    assistantEl.textContent = assistantText;

    const host = doc.createElement('div');
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    editor.appendChild(doc.createElement('p'));
    host.appendChild(editor);

    if (isSide) {
      const convContainer = doc.createElement('div');
      convContainer.setAttribute('data-testid', 'side-question-tab-conversation');
      convContainer.setAttribute('data-cascade-id', cascadeId || 'side-test');
      const composerContainer = doc.createElement('div');
      composerContainer.setAttribute('data-testid', 'side-question-tab-composer');
      convContainer.appendChild(userEl);
      convContainer.appendChild(assistantEl);
      composerContainer.appendChild(host);
      view.appendChild(convContainer);
      view.appendChild(composerContainer);
    } else {
      view.appendChild(userEl);
      view.appendChild(assistantEl);
      view.appendChild(host);
    }

    return {
      view,
      host,
      editor,
      userEl,
      assistantEl,
      setGenerating(on) {
        const existing = view.querySelector('[data-testid="input-cancel-button"]');
        if (on && !existing) {
          const btn = doc.createElement('button');
          btn.setAttribute('data-testid', 'input-cancel-button');
          view.appendChild(btn);
        } else if (!on && existing) {
          existing.remove();
        }
      }
    };
  }

  function triggerObserver(target) {
    const obs = observers[0];
    if (!obs) return;
    obs.trigger([
      { type: 'childList', target: target || doc.body, addedNodes: [], removedNodes: [] }
    ]);
  }

  function flushTimers({ maxDelay = 1000 } = {}) {
    let guard = 0;
    while (timers.size > 0 && guard < 200) {
      guard += 1;
      const due = Array.from(timers.values())
        .filter((t) => t.delay <= maxDelay)
        .sort((a, b) => a.delay - b.delay || a.id - b.id);
      if (due.length === 0) break;
      const next = due[0];
      timers.delete(next.id);
      next.fn();
    }
  }

  function flushRafs() {
    let guard = 0;
    while (rafs.size > 0 && guard < 50) {
      guard += 1;
      const pending = Array.from(rafs.entries());
      rafs.clear();
      for (const [, fn] of pending) fn();
    }
  }

  return {
    document: doc,
    window: win,
    body: doc.body,
    observers,
    rafs,
    requests,
    makePane,
    triggerObserver,
    flushTimers,
    flushRafs,
    getVisibleOverlayText(host) {
      const overlay = host ? host.querySelector('.ag-prompt-ghost-overlay') : null;
      if (!overlay || overlay.hidden) return '';
      const textEl = overlay.querySelector('.ag-prompt-ghost-text');
      return textEl ? textEl.textContent : '';
    },
    finishGeneration(...panes) {
      const list = panes.filter(Boolean);
      for (const pane of list) pane.setGenerating(true);
      for (const pane of list) triggerObserver(pane.view);
      flushTimers({ maxDelay: 1000 });
      for (const pane of list) pane.setGenerating(false);
      for (const pane of list) triggerObserver(pane.view);
      flushTimers({ maxDelay: 1000 });
    }
  };
}

test('frontend skips historical idle sessions & virtual-scroll changes, triggering only on generation end or empty -> reply', () => {
  const h = createPromptSuggestionsHarness();
  const pane = h.makePane({
    cascadeId: 'conv-history',
    userText: '旧问题',
    assistantText: '旧回答。'
  });
  h.body.appendChild(pane.view);

  // Opening an already-ended conversation must NOT fire a request
  h.flushTimers({ maxDelay: 1000 });
  assert.equal(h.requests.length, 0, 'opening historical conversation must not waste quota');

  // Simulating virtual scroll revealing a different earlier assistant node without generating must NOT trigger
  pane.assistantEl.textContent = '更早的历史回答。';
  h.observers[0].trigger([{ type: 'childList', target: pane.view, addedNodes: [], removedNodes: [] }]);
  h.flushTimers({ maxDelay: 1000 });
  assert.equal(h.requests.length, 0, 'idle DOM text shift (e.g. scroll) must not trigger suggestion');

  // Cancelling a generation BEFORE any new assistant text arrives must NOT re-trigger old turn
  h.finishGeneration(pane);
  assert.equal(h.requests.length, 0, 'cancelling before new reply text must not re-predict old turn');

  // Brand-new reply after empty/user-last state triggers even without observing cancel button
  pane.assistantEl.textContent = '';
  h.observers[0].trigger([{ type: 'childList', target: pane.view, addedNodes: [], removedNodes: [] }]);
  h.flushTimers({ maxDelay: 1000 });
  pane.assistantEl.textContent = '新的快速回复已完成。';
  h.observers[0].trigger([{ type: 'childList', target: pane.view, addedNodes: [], removedNodes: [] }]);
  h.flushTimers({ maxDelay: 1000 });
  assert.equal(h.requests.length, 1, 'new reply after user-last/empty turn should trigger');

  for (const fn of h.window.__ag_cleanup_fns) fn();
});

test('acceptSuggestion restores ghost text when Lexical rejects synthetic insertion, and dismisses when inserted', () => {
  const h = createPromptSuggestionsHarness();
  const pane = h.makePane({
    cascadeId: 'conv-accept-restore',
    userText: '帮我跑测试',
    assistantText: '测试已全部通过。'
  });
  h.body.appendChild(pane.view);
  h.finishGeneration(pane);
  assert.equal(h.requests.length, 1);

  h.window.__ag_on_prompt_suggestion(h.requests[0].reqId, {
    ok: true,
    completed: true,
    suggestion: '提交并推送代码'
  });
  assert.equal(h.getVisibleOverlayText(pane.host), '提交并推送代码');

  // 1. Lexical rejects both beforeinput & paste (editor stays empty) -> suggestion MUST be restored!
  pane.editor.focus();
  const tab1 = h.document.dispatchEvent('keydown', { key: 'Tab' });
  assert.equal(tab1.defaultPrevented, true);
  assert.equal(h.getVisibleOverlayText(pane.host), '', 'temporarily hidden while insertion runs');
  h.flushRafs();
  assert.equal(h.getVisibleOverlayText(pane.host), '提交并推送代码', 'failed insertion must restore suggestion');

  // 2. Lexical accepts insertion (editor becomes non-empty) -> suggestion dismissed and stays hidden even if cleared
  const origDispatch = pane.editor.dispatchEvent.bind(pane.editor);
  pane.editor.dispatchEvent = (ev) => {
    if (ev && ev.type === 'beforeinput' && ev.data) {
      pane.editor.textContent = ev.data;
    }
    return origDispatch(ev);
  };
  const tab2 = h.document.dispatchEvent('keydown', { key: 'Tab' });
  assert.equal(tab2.defaultPrevented, true);
  h.flushRafs();
  assert.equal(pane.editor.textContent, '提交并推送代码');
  pane.editor.textContent = '';
  h.document.dispatchEvent('input');
  assert.equal(h.getVisibleOverlayText(pane.host), '', 'successful insertion must mark fingerprint dismissed');

  for (const fn of h.window.__ag_cleanup_fns) fn();
});

test('backend suggestion cache is keyed by model so switching promptSuggestionModel never serves stale results', async () => {
  const spawned = [];
  const cfg = {
    enabled: true,
    modules: { promptSuggestions: true },
    promptSuggestionModel: 'gemini-4-hydrogen-low'
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/Users/demo/.local/bin/agy',
    spawnImpl: (bin, args) => {
      const child = createMockChild(bin, args);
      spawned.push(child);
      return child;
    },
    restartGraceMs: 5
  });

  const warm = (child) => {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ event: 'init' }) + '\n'));
    child.stdout.emit('data', Buffer.from(JSON.stringify({ event: 'result', result: { status: 'OK', response: 'OK' } }) + '\n'));
  };

  // Turn under Model A
  const pA = engine.suggestWithMeta({ fingerprint: 'fp-same', conversationId: 'c1', lastUser: 'u', lastAssistant: 'a' });
  warm(spawned[0]);
  spawned[0].stdout.emit(
    'data',
    Buffer.from(JSON.stringify({ event: 'result', result: { status: 'OK', response: '来自 Hydrogen 的建议' } }) + '\n')
  );
  assert.deepEqual(await pA, { completed: true, suggestion: '来自 Hydrogen 的建议' });

  // Switch to Model B -> MUST NOT return Model A's cached suggestion for identical fingerprint
  cfg.promptSuggestionModel = 'gemini-4-carbon-low';
  const pB = engine.suggestWithMeta({ fingerprint: 'fp-same', conversationId: 'c1', lastUser: 'u', lastAssistant: 'a' });
  spawned[0].finishExit(0, 'SIGTERM');
  for (let i = 0; i < 30 && spawned.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(spawned.length, 2);
  warm(spawned[1]);
  spawned[1].stdout.emit(
    'data',
    Buffer.from(JSON.stringify({ event: 'result', result: { status: 'OK', response: '来自 Carbon 的建议' } }) + '\n')
  );
  assert.deepEqual(await pB, { completed: true, suggestion: '来自 Carbon 的建议' });

  // Switching back to Model A still hits Model A's isolated cache
  cfg.promptSuggestionModel = 'gemini-4-hydrogen-low';
  assert.deepEqual(
    await engine.suggestWithMeta({ fingerprint: 'fp-same', conversationId: 'c1', lastUser: 'u', lastAssistant: 'a' }),
    { completed: true, suggestion: '来自 Hydrogen 的建议' }
  );

  engine.stop({ terminateAll: true });
  spawned[1].finishExit(0, 'SIGTERM');
});

// ---------------------------------------------------------------------------
// Prompt suggestions: IME isolation, ghost overlay CSS, startup orphan cleanup
// ---------------------------------------------------------------------------
const UUID_A = '12d18da9-1e97-4b6a-b2d0-ee99996f225d';
const UUID_B = '7b026256-a585-4f15-96f9-ef0550431ed4';
const UUID_C = 'b5771a1b-4c2e-4f88-9a01-112233445566';

function showImeTestSuggestions(h, ...panes) {
  for (const pane of panes) h.body.appendChild(pane.view);
  h.finishGeneration(...panes);
  for (const request of h.requests) {
    h.window.__ag_on_prompt_suggestion(request.reqId, { ok: true, suggestion: `Review ${request.conversationId}` });
  }
}

test('IME keyCode 229 hides the active editor suggestion until the next frame or composition end', () => {
  const h = createPromptSuggestionsHarness();
  const pane = h.makePane({
    cascadeId: 'ime-active', userText: 'Update the component', assistantText: 'The component update is complete.'
  });
  showImeTestSuggestions(h, pane);
  pane.editor.focus();
  const visibleText = () => h.getVisibleOverlayText(pane.host);
  const key229 = () => h.document.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(visibleText(), 'Review ime-active');

  assert.equal(key229().defaultPrevented, false);
  assert.equal(visibleText(), '');
  key229();
  assert.equal(h.rafs.size, 1);
  h.flushRafs();
  assert.equal(visibleText(), 'Review ime-active');

  key229();
  h.document.dispatchEvent('compositionstart');
  h.flushRafs();
  assert.equal(visibleText(), '');
  assert.equal(h.document.dispatchEvent('keydown', { key: 'Tab' }).defaultPrevented, false);
  h.document.dispatchEvent('compositionend');
  assert.equal(visibleText(), '');
  h.flushRafs();
  assert.equal(visibleText(), 'Review ime-active');

  h.document.activeElement = h.body;
  key229();
  assert.equal(visibleText(), '');
  h.document.dispatchEvent('compositionstart');
  assert.equal(visibleText(), '');
  h.document.dispatchEvent('compositionend');
  h.flushRafs();
  assert.equal(visibleText(), 'Review ime-active');
  for (const fn of h.window.__ag_cleanup_fns) fn();
});

test('IME events in the main pane leave the split-screen side pane suggestion visible', () => {
  const h = createPromptSuggestionsHarness();
  const main = h.makePane({
    cascadeId: 'ime-main', userText: 'Update the main pane', assistantText: 'The main pane update is complete.'
  });
  const side = h.makePane({
    cascadeId: 'ime-side', isSide: true, userText: 'Update the side pane', assistantText: 'The side pane update is complete.'
  });
  showImeTestSuggestions(h, main, side);
  const assertOverlays = (mainText) => {
    assert.equal(h.getVisibleOverlayText(main.host), mainText);
    assert.equal(h.getVisibleOverlayText(side.host), 'Review ime-side');
  };
  assertOverlays('Review ime-main');

  // The composition target can be inside the main editor even after focus moves to the side pane.
  side.editor.focus();
  const target = { parentElement: main.editor };
  h.document.dispatchEvent('keydown', { keyCode: 229, target });
  assertOverlays('');
  h.flushRafs();
  assertOverlays('Review ime-main');

  h.document.dispatchEvent('compositionstart', { target });
  assertOverlays('');
  h.document.dispatchEvent('compositionend', { target });
  assertOverlays('');
  h.flushRafs();
  assertOverlays('Review ime-main');
  for (const fn of h.window.__ag_cleanup_fns) fn();
});

test('IME events in an unrelated input leave the chat suggestion visible', () => {
  const h = createPromptSuggestionsHarness();
  const pane = h.makePane({
    cascadeId: 'ime-chat', userText: 'Update the chat', assistantText: 'The chat update is complete.'
  });
  showImeTestSuggestions(h, pane);
  const search = h.document.createElement('input');
  h.body.appendChild(search);
  const visibleText = () => h.getVisibleOverlayText(pane.host);

  for (const activeElement of [search, h.body]) {
    h.document.activeElement = activeElement;
    h.document.dispatchEvent('keydown', { keyCode: 229, target: search });
    assert.equal(visibleText(), 'Review ime-chat');
    h.document.dispatchEvent('compositionstart', { target: search });
    assert.equal(visibleText(), 'Review ime-chat');
    h.document.dispatchEvent('compositionend', { target: search });
    assert.equal(h.rafs.size, 0);
  }
  search.focus();
  h.document.dispatchEvent('keydown', { keyCode: 229 });
  assert.equal(visibleText(), 'Review ime-chat');
  h.document.dispatchEvent('compositionstart');
  assert.equal(visibleText(), 'Review ime-chat');
  for (const fn of h.window.__ag_cleanup_fns) fn();
});

test('all three composer toolbar rules exclude the prompt ghost overlay and its descendants', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'core', 'styles', '00-base.css'), 'utf8');
  const rules = [...css.matchAll(/^([^\n]*antigravity[^\n]+) \{\n  (?:color: var\(--ag-composer-(?:top|ctrl)-fg,|font-weight: 500 !important;)/gm)];
  assert.equal(rules.length, 3);
  for (const [, selector] of rules) {
    assert.ok(selector.endsWith(':not(.ag-prompt-ghost-overlay):not(.ag-prompt-ghost-overlay *)'), selector);
  }
});

async function flushAsyncWork() {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
}

async function orphanDbFixture(t) {
  const { DatabaseSync } = await import('node:sqlite');
  const conversationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orphan-db-'));
  t.after(() => fs.rmSync(conversationsDir, { recursive: true, force: true }));
  const now = Date.now();
  const age = (file, ms = 120_000) => fs.utimesSync(file, new Date(now - ms), new Date(now - ms));
  const header = PROMPT_SUGGEST_SYSTEM_INSTRUCTION.split('\n')[0];
  // Fixture strings fit a two-byte protobuf length varint.
  const field = (tag, bytes) => Buffer.concat([
    Buffer.from([...tag, ...(bytes.length < 128 ? [bytes.length] : [(bytes.length & 127) | 128, bytes.length >>> 7])]),
    bytes
  ]);
  const userPrompt = (text) => field([0x9a, 0x01], field([0x12], Buffer.from(text)));
  function writeDb(cid, steps = [[14, userPrompt(header)]], { wal = false, walCheckpointed = false } = {}) {
    const file = path.join(conversationsDir, `${cid}.db`);
    const source = wal && !walCheckpointed ? `${file}.fixture` : file;
    const db = new DatabaseSync(source);
    try {
      if (wal) db.exec('PRAGMA journal_mode=WAL');
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
      steps.forEach(([type, payload], idx) => insert.run(idx, type, payload));
      if (wal && !walCheckpointed) {
        // Snapshot before close so SQLite leaves uncheckpointed commits in the WAL.
        for (const suffix of ['', '-wal', '-shm']) {
          fs.copyFileSync(`${source}${suffix}`, `${file}${suffix}`);
          age(`${file}${suffix}`);
        }
      }
    } finally {
      db.close();
    }
    age(file);
    return file;
  }
  return { DatabaseSync, conversationsDir, now: () => now, age, header, userPrompt, writeDb };
}

test('startup cleanup recognizes current and historical worker headers in the first user step', async (t) => {
  const { DatabaseSync, conversationsDir, now, header, userPrompt, writeDb } = await orphanDbFixture(t);
  const current = writeDb(UUID_A);
  const historical = writeDb(UUID_B.toUpperCase(), [[14, userPrompt('你是一个聊天输入框的「下一句提示词预测器」')]], { wal: true });
  const fallback = writeDb('11111111-1111-1111-1111-111111111111', [[14, Buffer.from(`\u0000 ${header}`)]]);
  const ordinary = writeDb(UUID_C, [
    [15, userPrompt(header)],
    [14, userPrompt(`Explain what this means: ${header}`)],
    [14, userPrompt(header)]
  ]);
  const oversizedFirst = writeDb('22222222-2222-2222-2222-222222222222', [
    [14, Buffer.alloc(65537)], [14, userPrompt(header)]
  ]);
  const removed = [current, historical, fallback, `${historical}-wal`, `${historical}-shm`];
  const bytesReclaimed = removed.reduce((total, file) => total + fs.statSync(file).size, 0);

  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => DatabaseSync, now }), {
    scanned: 5, cleaned: 3, bytesReclaimed, skipped: 2
  });
  for (const file of removed) assert.equal(fs.existsSync(file), false, file);
  for (const file of [ordinary, oversizedFirst]) assert.equal(fs.existsSync(file), true, file);
});

test('startup cleanup skips excluded, recent, and unreadable DBs and caps the scan', async (t) => {
  const { DatabaseSync, conversationsDir, now, age, writeDb } = await orphanDbFixture(t);
  const excluded = writeDb(UUID_A.toUpperCase());
  const recent = writeDb(UUID_B);
  age(recent, 1000);
  const recentWal = writeDb(UUID_C);
  fs.writeFileSync(`${recentWal}-wal`, '');
  age(`${recentWal}-wal`, 1000);
  const corrupt = path.join(conversationsDir, '11111111-1111-1111-1111-111111111111.db');
  fs.writeFileSync(corrupt, 'invalid SQLite file');
  age(corrupt);
  const opts = { conversationsDir, getDatabaseSync: () => DatabaseSync, excludeIds: new Set([UUID_A]), now };
  const empty = { scanned: 0, cleaned: 0, bytesReclaimed: 0, skipped: 0 };
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, maxScan: 1 }), { ...empty, scanned: 1, skipped: 1 });
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs(opts), { ...empty, scanned: 4, skipped: 4 });
  for (const file of [excluded, recent, recentWal, `${recentWal}-wal`, corrupt]) assert.equal(fs.existsSync(file), true, file);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, getDatabaseSync: () => null }), empty);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, conversationsDir: path.join(conversationsDir, 'missing') }), empty);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, conversationsDir: '' }), empty);
});

test('startup cleanup closes SQLite before unlink and skips a DB Windows refuses to remove', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  const blocked = writeDb(UUID_A);
  const other = writeDb(UUID_B);
  const size = fs.statSync(other).size;
  let open = false;
  class ObservedDb {
    constructor(...args) {
      this.db = new DatabaseSync(...args);
      open = true;
    }
    prepare(sql) { return this.db.prepare(sql); }
    close() {
      this.db.close();
      open = false;
    }
  }
  const attempts = [];
  const fsImpl = { ...fs, rmSync(file, options) {
    attempts.push([file, open]);
    if (file === blocked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.rmSync(file, options);
  } };
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => ObservedDb, fsImpl, now }), {
    scanned: 2, cleaned: 1, bytesReclaimed: size, skipped: 1
  });
  assert.deepEqual(attempts.sort(), [[blocked, false], [other, false]].sort());
  assert.equal(fs.existsSync(blocked), true);
  assert.equal(fs.existsSync(other), false);
});

test('startup cleanup prefers batched agy conversations clean --yes before rmSync fallback and respects Windows .cmd shell', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  const f1 = writeDb(UUID_A);
  const f2 = writeDb(UUID_B);
  const f3 = writeDb(UUID_C);
  const totalBytes = [f1, f2, f3].reduce((acc, f) => acc + fs.statSync(f).size, 0);
  let dbOpen = false;
  class ObservedDb {
    constructor(...args) {
      this.db = new DatabaseSync(...args);
      dbOpen = true;
    }
    prepare(sql) { return this.db.prepare(sql); }
    close() {
      this.db.close();
      dbOpen = false;
    }
  }

  const cliCalls = [];
  const res = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => ObservedDb,
    agyBin: 'C:\\Users\\demo\\agy.cmd',
    platform: 'win32',
    chunkSize: 2,
    now,
    execFileImpl: async (bin, args, opts) => {
      assert.equal(dbOpen, false, 'SQLite handles must be closed before invoking agy CLI');
      cliCalls.push({ bin, args, shell: opts.shell, windowsHide: opts.windowsHide });
      // First chunk succeeds via CLI; second chunk throws to exercise rmSync fallback
      if (cliCalls.length === 1) {
        for (const cid of args.slice(3)) {
          fs.rmSync(path.join(conversationsDir, `${cid}.db`), { force: true });
        }
        return { stdout: '', stderr: '' };
      }
      throw new Error('simulated cli failure');
    }
  });

  assert.equal(cliCalls.length, 2, '3 orphans with chunkSize=2 must batch into 2 CLI calls');
  assert.equal(cliCalls[0].bin, 'C:\\Users\\demo\\agy.cmd');
  assert.deepEqual(cliCalls[0].args.slice(0, 3), ['conversations', 'clean', '--yes']);
  assert.equal(cliCalls[0].args.length, 5);
  assert.equal(cliCalls[0].shell, true);
  assert.equal(cliCalls[0].windowsHide, true);
  assert.equal(cliCalls[1].args.length, 4);
  assert.deepEqual(res, { scanned: 3, cleaned: 3, bytesReclaimed: totalBytes, skipped: 0 });
  for (const file of [f1, f2, f3]) assert.equal(fs.existsSync(file), false, file);
});

test('startup cleanup cleans cleanly-closed WAL-mode orphan DBs without creating -wal/-shm sidecars on ordinary WAL DBs', async (t) => {
  const { DatabaseSync, conversationsDir, now, userPrompt, writeDb } = await orphanDbFixture(t);
  const walOrphan = writeDb(UUID_A, undefined, { wal: true, walCheckpointed: true });
  const walOrdinary = writeDb(UUID_B, [[14, userPrompt('Regular user conversation')]], { wal: true, walCheckpointed: true });
  assert.equal(fs.existsSync(`${walOrphan}-wal`), false);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false);
  const expectedBytes = fs.statSync(walOrphan).size;

  const res = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => DatabaseSync,
    now
  });
  assert.deepEqual(res, { scanned: 2, cleaned: 1, bytesReclaimed: expectedBytes, skipped: 1 });
  assert.equal(fs.existsSync(walOrphan), false, 'cleanly-closed WAL orphan DB must not be self-skipped by readOnly -wal creation');
  assert.equal(fs.existsSync(walOrdinary), true);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false, 'scanning ordinary WAL DB must not leave a 0-byte -wal sidecar');
  assert.equal(fs.existsSync(`${walOrdinary}-shm`), false, 'scanning ordinary WAL DB must not leave a -shm sidecar');

  // Simulate Node 22.13–22.14 where node:sqlite does not enable SQLITE_OPEN_URI (file://...?immutable=1 throws).
  class NoUriDatabaseSync extends DatabaseSync {
    constructor(location, options) {
      if (String(location).startsWith('file:')) {
        throw new Error('unable to open database file');
      }
      super(location, options);
    }
  }
  const rollbackOrphan = writeDb(UUID_C);
  const walOrphan2 = writeDb(UUID_A, undefined, { wal: true, walCheckpointed: true });
  const expectedFallbackBytes = fs.statSync(rollbackOrphan).size + fs.statSync(walOrphan2).size;
  const fallbackRes = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => NoUriDatabaseSync,
    now
  });
  assert.deepEqual(fallbackRes, { scanned: 3, cleaned: 2, bytesReclaimed: expectedFallbackBytes, skipped: 1 });
  assert.equal(fs.existsSync(rollbackOrphan), false);
  assert.equal(fs.existsSync(walOrphan2), false);
  assert.equal(fs.existsSync(walOrdinary), true);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false, 'Node 22.14 fallback must not leave a 0-byte -wal sidecar');
  assert.equal(fs.existsSync(`${walOrdinary}-shm`), false, 'Node 22.14 fallback must not leave a -shm sidecar');
});

test('engine schedules startup cleanup once, uses agy CLI clean when available, and protects a live worker conversation', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = writeDb(UUID_A);
  const orphan = writeDb(UUID_B);
  let dirReads = 0;
  const cliCalls = [];
  const spawned = [];
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args) => {
      const child = createMockChild(bin, args);
      spawned.push(child);
      return child;
    },
    execFileImpl: async (bin, args) => {
      cliCalls.push({ bin, args });
      for (const cid of args.slice(3)) {
        fs.rmSync(path.join(conversationsDir, `${cid}.db`), { force: true });
      }
      return { stdout: '', stderr: '' };
    },
    getConversationsDirs: () => {
      dirReads += 1;
      return [conversationsDir, conversationsDir];
    },
    getDatabaseSync: () => DatabaseSync,
    orphanCleanupDelayMs: 20,
    now
  });
  t.after(() => {
    engine.stop({ terminateAll: true });
    for (const child of spawned) if (child.exitCode === null) child.finishExit(0, 'SIGTERM');
  });
  engine.syncState();
  assert.equal(spawned.length, 1);
  spawned[0].emitStdout({ event: 'init', conversation_id: UUID_A });
  t.mock.timers.tick(19);
  await flushAsyncWork();
  assert.equal(fs.existsSync(orphan), true);
  t.mock.timers.tick(1);
  await flushAsyncWork();
  assert.deepEqual(cliCalls, [{ bin: '/usr/local/bin/agy', args: ['conversations', 'clean', '--yes', UUID_B] }]);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(active), true);
  const later = writeDb(UUID_C);
  engine.syncState();
  t.mock.timers.tick(20);
  await flushAsyncWork();
  assert.equal(dirReads, 1);
  assert.equal(fs.existsSync(later), true);
});

test('engine cancels pending startup cleanup on disable and full stop', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const orphan = writeDb(UUID_A);
  const modules = { promptSuggestions: true };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules }),
    resolveBin: () => '',
    getConversationsDirs: () => [conversationsDir],
    getDatabaseSync: () => DatabaseSync,
    orphanCleanupDelayMs: 20,
    now
  });
  t.after(() => engine.stop({ terminateAll: true }));
  engine.syncState();
  modules.promptSuggestions = false;
  engine.syncState();
  modules.promptSuggestions = true;
  t.mock.timers.tick(20);
  await flushAsyncWork();
  assert.equal(fs.existsSync(orphan), true);

  engine.syncState();
  engine.stop({ terminateAll: true });
  t.mock.timers.tick(20);
  await flushAsyncWork();
  assert.equal(fs.existsSync(orphan), true);

  engine.syncState();
  t.mock.timers.tick(20);
  await flushAsyncWork();
  assert.equal(fs.existsSync(orphan), false);
});

test('formatShellCommand, ensurePromptSuggestWorkDir, cleanOrphanedPromptSuggestBrains and StringDecoder UTF-8 streaming', async (t) => {
  assert.equal(formatShellCommand('C:\\Program Files\\agy.cmd', true), '"C:\\Program Files\\agy.cmd"');
  assert.equal(formatShellCommand('C:\\Program Files\\agy.cmd', false), 'C:\\Program Files\\agy.cmd');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ps-hardening-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const workDir = ensurePromptSuggestWorkDir({ tmpDir: tmpRoot, platform: 'win32' });
  assert.equal(workDir, path.join(tmpRoot, 'ag-codex-prompt-suggest'));
  assert.equal(fs.statSync(workDir).isDirectory(), true);

  // Regular file blocking workDir name must safely fall back to baseDir
  const badTmp = path.join(tmpRoot, 'bad-tmp');
  fs.mkdirSync(badTmp, { recursive: true });
  fs.writeFileSync(path.join(badTmp, 'ag-codex-prompt-suggest'), 'not-a-dir', 'utf8');
  assert.equal(ensurePromptSuggestWorkDir({ tmpDir: badTmp, platform: 'win32' }), badTmp);

  // Orphan brain directory cleanup
  const brainDir = path.join(tmpRoot, 'brain');
  const convDir = path.join(tmpRoot, 'conversations');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });

  const oldMtime = new Date(Date.now() - 120_000);
  const mkBrain = (cid, firstPrompt, withDb = false, recent = false) => {
    const dir = path.join(brainDir, cid);
    const logsDir = path.join(dir, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const tr = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(tr, JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>\n${firstPrompt}` }) + '\n');
    if (withDb) fs.writeFileSync(path.join(convDir, `${cid}.db`), 'stub');
    const ts = recent ? new Date() : oldMtime;
    fs.utimesSync(tr, ts, ts);
    fs.utimesSync(dir, ts, ts);
    return dir;
  };

  const orphanHeader = PROMPT_SUGGEST_SYSTEM_INSTRUCTION.split('\n')[0];
  const dirOrphan = mkBrain(UUID_A, orphanHeader, false, false);
  const dirHasDb = mkBrain(UUID_B, orphanHeader, true, false);
  const dirOrdinary = mkBrain(UUID_C, '帮我看看这个报错', false, false);
  const dirRecent = mkBrain('44444444-4444-4444-8444-444444444444', orphanHeader, false, true);

  const brainRes = await cleanOrphanedPromptSuggestBrains({
    brainDir,
    conversationsDir: convDir,
    excludeIds: [],
    minAgeMs: 60_000
  });
  assert.deepEqual(brainRes, { scanned: 4, cleaned: 1, skipped: 3 });
  assert.equal(fs.existsSync(dirOrphan), false);
  assert.equal(fs.existsSync(dirHasDb), true);
  assert.equal(fs.existsSync(dirOrdinary), true);
  assert.equal(fs.existsSync(dirRecent), true);

  // Split multibyte UTF-8 sequence across stdout chunks in worker
  let childRef = null;
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true }, promptSuggestionModel: 'gemini-4-hydrogen-low' }),
    resolveBin: () => 'agy',
    tmpDir: tmpRoot,
    spawnImpl: (bin, args) => {
      childRef = createMockChild(bin, args);
      queueMicrotask(() => childRef.emitStdout({ event: 'init', conversation_id: UUID_B }));
      return childRef;
    }
  });
  t.after(() => engine.stop({ terminateAll: true }));
  engine.syncState();
  await flushAsyncWork();
  childRef.emitStdout({ event: 'result', result: { response: 'OK' } });
  await flushAsyncWork();

  const reqPromise = engine.suggestWithMeta({ conversationId: 'conv-utf8', lastUser: 'x', lastAssistant: 'y', fingerprint: 'fp-utf8' });
  await flushAsyncWork();
  const lineBytes = Buffer.from(JSON.stringify({ event: 'result', result: { response: '继续运行测试验证修复效果' } }) + '\n', 'utf8');
  const splitAt = lineBytes.indexOf(Buffer.from('测试', 'utf8')) + 1;
  childRef.stdout.emit('data', lineBytes.subarray(0, splitAt));
  childRef.stdout.emit('data', lineBytes.subarray(splitAt));
  const out = await reqPromise;
  assert.deepEqual(out, { completed: true, suggestion: '继续运行测试验证修复效果' });
});

test('frontend yields overlay and Tab/ArrowRight/Escape when native suggested-input-tab-badge is mounted', () => {
  const h = createPromptSuggestionsHarness();
  const pane = h.makePane({
    cascadeId: 'conv-native-yield',
    userText: '跑下测试',
    assistantText: '代码已改完。'
  });
  h.body.appendChild(pane.view);

  h.finishGeneration(pane);
  assert.equal(h.requests.length, 1);
  h.window.__ag_on_prompt_suggestion(h.requests[0].reqId, { ok: true, completed: true, suggestion: '继续跑单测' });
  assert.equal(h.getVisibleOverlayText(pane.host), '继续跑单测');
  assert.equal(pane.host.getAttribute('data-ag-has-suggestion'), 'true');

  // Mount Antigravity 2.42.0+ native suggested-input-tab-badge inside editor host
  const nativeBadge = h.document.createElement('BUTTON');
  nativeBadge.setAttribute('data-testid', 'suggested-input-tab-badge');
  nativeBadge.textContent = 'Tab ⇥';
  pane.host.appendChild(nativeBadge);

  // Even before MutationObserver flush, keydown must yield immediately and hide plugin overlay
  pane.editor.focus();
  const tabEv = h.document.dispatchEvent('keydown', { key: 'Tab' });
  assert.equal(tabEv.defaultPrevented, false, 'Tab must not be hijacked when native suggested-input-tab-badge is mounted');
  assert.equal(h.getVisibleOverlayText(pane.host), '');
  assert.equal(pane.host.getAttribute('data-ag-has-suggestion'), null);

  const rightEv = h.document.dispatchEvent('keydown', { key: 'ArrowRight' });
  assert.equal(rightEv.defaultPrevented, false, 'ArrowRight must pass through while native suggestion badge is active');

  const escEv = h.document.dispatchEvent('keydown', { key: 'Escape' });
  assert.equal(escEv.defaultPrevented, false, 'Escape must pass through without dismissing plugin cached suggestion');

  // Once native badge disappears, plugin overlay restores and Tab accepts normally
  nativeBadge.remove();
  h.observers[0].trigger([{ type: 'childList', target: pane.host, addedNodes: [], removedNodes: [nativeBadge] }]);
  h.flushTimers({ maxDelay: 1000 });
  h.flushRafs();
  assert.equal(h.getVisibleOverlayText(pane.host), '继续跑单测');
  assert.equal(pane.host.getAttribute('data-ag-has-suggestion'), 'true');

  const restoredTabEv = h.document.dispatchEvent('keydown', { key: 'Tab' });
  assert.equal(restoredTabEv.defaultPrevented, true, 'Tab must accept plugin suggestion once native badge is removed');

  for (const fn of h.window.__ag_cleanup_fns) fn();
});
