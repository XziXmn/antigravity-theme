/**
 * tests/prompt-suggestions.test.mjs — Prompt Suggestions Engine, Text Cleaning & Worker Rotation Race Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  cleanPromptSuggestionText,
  createPromptSuggestionEngine
} from '../core/daemon/prompt-suggest.mjs';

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

  function makePane({ cascadeId, userText = '', assistantText = '' }) {
    const view = doc.createElement('div');
    view.setAttribute('data-testid', 'conversation-view');
    view.setAttribute('data-cascade-id', cascadeId || 'conv-test');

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

    view.appendChild(userEl);
    view.appendChild(assistantEl);
    view.appendChild(host);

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
    finishGeneration(pane) {
      pane.setGenerating(true);
      triggerObserver(pane.view);
      flushTimers({ maxDelay: 1000 });
      pane.setGenerating(false);
      triggerObserver(pane.view);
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
