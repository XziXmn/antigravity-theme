/**
 * tests/cdp-relaunch-detach.test.mjs — Windows double-fork relaunch worker detachment
 * (survives Antigravity 2.38+ `taskkill /T /F` on its own process tree).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runRelaunchWorkerCli } from '../core/installer/relaunch-worker.mjs';

test('runRelaunchWorkerCli double-forks into a grandchild when AG_RELAUNCH_DETACH_SELF is set', async () => {
  const spawns = [];
  const unrefCalls = [];
  const exits = [];
  const jobRuns = [];
  const res = await runRelaunchWorkerCli('C:\\agent\\relaunch-worker.mjs', {
    jobPath: 'C:\\agent\\relaunch-job.json',
    platform: 'win32',
    env: { AG_RELAUNCH_DETACH_SELF: '1', ELECTRON_RUN_AS_NODE: '1', PATH: 'C:\\Windows' },
    execPath: 'C:\\node\\node.exe',
    spawnProcess: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      return {
        pid: 4321,
        unref() {
          unrefCalls.push(true);
        }
      };
    },
    runJob: async (job) => {
      jobRuns.push(job);
      return { ok: true };
    },
    exitProcess: (code) => exits.push(code)
  });

  assert.deepEqual(res, { ok: true, detached: true, pid: 4321 });
  assert.equal(spawns.length, 1, 'exactly one grandchild spawn is attempted');
  assert.equal(spawns[0].bin, 'C:\\node\\node.exe');
  assert.deepEqual(spawns[0].args, [
    '--disable-warning=ExperimentalWarning',
    'C:\\agent\\relaunch-worker.mjs',
    'C:\\agent\\relaunch-job.json'
  ]);
  assert.equal(spawns[0].opts.detached, true);
  assert.equal(spawns[0].opts.stdio, 'ignore');
  assert.equal(spawns[0].opts.windowsHide, true);
  assert.equal(spawns[0].opts.env.AG_RELAUNCH_DETACH_SELF, undefined, 'recursion marker must be stripped');
  assert.equal(spawns[0].opts.env.ELECTRON_RUN_AS_NODE, '1', 'unrelated env survives');
  assert.equal(spawns[0].opts.env.PATH, 'C:\\Windows');
  assert.equal(unrefCalls.length, 1, 'grandchild must be unrefed so the parent can exit');
  assert.deepEqual(exits, [0]);
  assert.equal(jobRuns.length, 0, 'detached parent must not also run the job inline');
});

test('runRelaunchWorkerCli honours the AGY_RELAUNCH_DETACH_SELF alias and strips both markers', async () => {
  let seenEnv = null;
  let exitCode = null;
  const res = await runRelaunchWorkerCli('worker.mjs', {
    jobPath: 'job.json',
    platform: 'win32',
    env: { AGY_RELAUNCH_DETACH_SELF: '1', AG_RELAUNCH_DETACH_SELF: '1' },
    spawnProcess: (bin, args, opts) => {
      seenEnv = opts.env;
      return { pid: 99, unref() {} };
    },
    runJob: async () => ({ ok: true }),
    exitProcess: (code) => {
      exitCode = code;
    }
  });
  assert.equal(res.detached, true);
  assert.equal(seenEnv.AGY_RELAUNCH_DETACH_SELF, undefined);
  assert.equal(seenEnv.AG_RELAUNCH_DETACH_SELF, undefined);
  assert.equal(exitCode, 0);
});

test('runRelaunchWorkerCli only double-forks on win32', async () => {
  let spawned = false;
  const exits = [];
  const jobPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-detach-posix-')), 'job.json');
  fs.writeFileSync(jobPath, JSON.stringify({ format: 1 }), 'utf8');
  try {
    const res = await runRelaunchWorkerCli('worker.mjs', {
      jobPath,
      platform: 'linux',
      env: { AG_RELAUNCH_DETACH_SELF: '1' },
      spawnProcess: () => {
        spawned = true;
        return { pid: 1, unref() {} };
      },
      runJob: async () => ({ ok: true }),
      exitProcess: (code) => exits.push(code)
    });
    assert.equal(spawned, false, 'posix must never take the Windows detach path');
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(exits, [0]);
    assert.equal(fs.existsSync(jobPath), false, 'inline run must clean up its job file');
  } finally {
    fs.rmSync(path.dirname(jobPath), { recursive: true, force: true });
  }
});

test('runRelaunchWorkerCli falls back inline when the detached spawn throws or yields no pid', async () => {
  for (const spawnProcess of [
    () => {
      throw new Error('spawn EPERM');
    },
    () => ({ pid: 0, unref() {} }),
    () => null
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-detach-fallback-'));
    const jobPath = path.join(tmpDir, 'job.json');
    fs.writeFileSync(jobPath, JSON.stringify({ format: 1, targetExe: 'C:\\Antigravity.exe' }), 'utf8');
    const jobRuns = [];
    const exits = [];
    try {
      const res = await runRelaunchWorkerCli('worker.mjs', {
        jobPath,
        platform: 'win32',
        env: { AG_RELAUNCH_DETACH_SELF: '1' },
        spawnProcess,
        runJob: async (job) => {
          jobRuns.push(job);
          return { ok: true };
        },
        exitProcess: (code) => exits.push(code)
      });
      assert.equal(jobRuns.length, 1, 'fallback must execute the job inline');
      assert.equal(jobRuns[0].targetExe, 'C:\\Antigravity.exe');
      assert.deepEqual(res, { ok: true });
      assert.deepEqual(exits, [0]);
      assert.equal(fs.existsSync(jobPath), false, 'fallback must remove the job file in finally');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('runRelaunchWorkerCli reports missing job path and unreadable job files without hanging', async () => {
  const exits = [];
  const missing = await runRelaunchWorkerCli('worker.mjs', {
    jobPath: '',
    platform: 'win32',
    env: {},
    runJob: async () => ({ ok: true }),
    exitProcess: (code) => exits.push(code)
  });
  assert.deepEqual(missing, { ok: false, error: 'missing_job_path' });
  assert.deepEqual(exits, [1]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-detach-bad-'));
  const badJob = path.join(tmpDir, 'job.json');
  fs.writeFileSync(badJob, '\uFEFF{ not json', 'utf8');
  const badExits = [];
  try {
    const res = await runRelaunchWorkerCli('worker.mjs', {
      jobPath: badJob,
      platform: 'win32',
      env: {},
      runJob: async () => ({ ok: true }),
      exitProcess: (code) => badExits.push(code)
    });
    assert.equal(res.ok, false);
    assert.deepEqual(badExits, [1]);
    assert.equal(fs.existsSync(badJob), false, 'unparsable job files must not linger');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  'Windows real tree kill leaves the detached grandchild alive (double-fork survives taskkill /T /F)',
  { skip: process.platform !== 'win32' },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-double-fork-'));
    const workerScript = path.join(tmpDir, 'worker.mjs');
    const doneFile = path.join(tmpDir, 'grandchild-done.txt');
    const pidFile = path.join(tmpDir, 'grandchild.pid');

    // Mirrors runRelaunchWorkerCli: the middle worker sees the detach marker, re-spawns
    // itself as a detached grandchild with the marker stripped, records the pid and exits.
    // The grandchild has no marker and does the real work (here: write a marker file).
    fs.writeFileSync(
      workerScript,
      [
        "import fs from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        `const doneFile = ${JSON.stringify(doneFile)};`,
        `const pidFile = ${JSON.stringify(pidFile)};`,
        "if (process.env.AG_RELAUNCH_DETACH_SELF === '1') {",
        '  const childEnv = { ...process.env };',
        '  delete childEnv.AG_RELAUNCH_DETACH_SELF;',
        "  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', process.argv[1]], {",
        '    detached: true,',
        "    stdio: 'ignore',",
        '    windowsHide: true,',
        '    env: childEnv',
        '  });',
        '  fs.writeFileSync(pidFile, String(child.pid));',
        '  child.unref();',
        '  process.exit(0);',
        '}',
        "setTimeout(() => { fs.writeFileSync(doneFile, 'alive'); }, 1500);"
      ].join('\n'),
      'utf8'
    );

    // The ancestor is the process Antigravity would tree-kill. It spawns the middle worker
    // as a child, so the grandchild really does descend from the ancestor's own tree.
    const ancestor = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '-e',
        `import('node:child_process').then(({ spawn }) => { spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(
          workerScript
        )}], { stdio: 'ignore', windowsHide: true, env: { ...process.env, AG_RELAUNCH_DETACH_SELF: '1' } }); }); setTimeout(() => {}, 60000);`
      ],
      { cwd: tmpDir, detached: true, stdio: 'ignore', windowsHide: true }
    );

    let grandchildPid = null;
    try {
      const pidDeadline = Date.now() + 15000;
      while (Date.now() < pidDeadline && !fs.existsSync(pidFile)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(fs.existsSync(pidFile), true, 'middle worker must spawn and record the grandchild pid');
      grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(grandchildPid > 0, 'grandchild pid must be valid');

      // Kill the ancestor together with its whole tree, exactly like Antigravity 2.38+ does.
      spawnSync('taskkill', ['/PID', String(ancestor.pid), '/T', '/F'], { windowsHide: true });

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !fs.existsSync(doneFile)) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(fs.existsSync(doneFile), true, 'detached grandchild must survive the ancestor tree kill');
      assert.equal(fs.readFileSync(doneFile, 'utf8'), 'alive');
    } finally {
      if (grandchildPid) {
        spawnSync('taskkill', ['/PID', String(grandchildPid), '/T', '/F'], { windowsHide: true });
      }
      try {
        process.kill(ancestor.pid, 'SIGKILL');
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
