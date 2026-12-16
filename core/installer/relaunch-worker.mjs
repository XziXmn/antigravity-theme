/**
 * core/installer/relaunch-worker.mjs — Static Pure-Node Windows Antigravity Relaunch Worker
 * Replaces dynamic PowerShell / .lnk / WScript.Shell shortcuts to avoid antivirus false positives.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCleanLaunchEnv, isPidAlive, sleepSync, stripUtf8Bom } from '../shared.mjs';
import { createCredentialVault, clearCredentialUserScope } from '../daemon/credential-vault.mjs';
import { applyDeviceProfileToHost, normalizeDeviceProfile } from '../daemon/device-profile.mjs';

export { buildCleanLaunchEnv };

const ALLOWED_EXE_RE = /^Antigravity(?:\s*-\s*Insiders)?\.exe$/i;

export function validateRelaunchJob(job, { existsSyncImpl = fs.existsSync } = {}) {
  if (!job || typeof job !== 'object') {
    return { valid: false, reason: 'Job must be an object' };
  }
  const targetExe = typeof job.targetExe === 'string' ? job.targetExe.trim() : '';
  if (!targetExe || !path.isAbsolute(targetExe)) {
    return { valid: false, reason: 'targetExe must be an absolute path' };
  }
  const baseName = path.basename(targetExe);
  if (!ALLOWED_EXE_RE.test(baseName)) {
    return { valid: false, reason: `Unsupported executable name: ${baseName}` };
  }
  if (!existsSyncImpl(targetExe)) {
    return { valid: false, reason: `Executable not found: ${targetExe}` };
  }
  return { valid: true, targetExe, baseName };
}

export function isRunInBackgroundEnabled(storagePath = getDefaultAppStoragePath()) {
  try {
    if (!fs.existsSync(storagePath)) return false;
    const raw = stripUtf8Bom(fs.readFileSync(storagePath, 'utf8'));
    const obj = JSON.parse(raw);
    const v = obj && typeof obj === 'object' ? obj.runInBackground : false;
    return v === true || String(v).toLowerCase() === 'true';
  } catch {
    return false;
  }
}

export function listInstallDirLanguageServerPids(installDir, { spawnSyncImpl = spawnSync } = {}) {
  if (!installDir) return [];
  try {
    const installDirEsc = String(installDir).replace(/'/g, "''");
    const psList = `Get-CimInstance Win32_Process -Filter "Name='language_server.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${installDirEsc}', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }`;
    const res = spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psList], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 4000
    });
    return String(res?.stdout || '')
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

export function waitForLanguageServerExit(installDir, timeoutMs = 4000, { spawnSyncImpl = spawnSync } = {}) {
  if (!installDir) return true;
  try {
    const installDirEsc = String(installDir).replace(/'/g, "''");
    const psCleanLs = `Get-CimInstance Win32_Process -Filter "Name='language_server.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${installDirEsc}', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCleanLs], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 4000
    });
  } catch {}
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  while (Date.now() < deadline) {
    if (listInstallDirLanguageServerPids(installDir, { spawnSyncImpl }).length === 0) {
      return true;
    }
    sleepSync(200);
  }
  return listInstallDirLanguageServerPids(installDir, { spawnSyncImpl }).length === 0;
}

function getWindowsAppDataFolder(channel) {
  return channel === 'insiders' ? 'Antigravity - Insiders' : 'Antigravity';
}

export function cleanupStaleHubFiles({ channel = 'stable', customHome = '', appDataDir = '' } = {}) {
  const home = customHome || os.homedir();
  const userFolder = channel === 'insiders' ? 'antigravity-insiders' : 'antigravity';
  const daemonDir = path.join(home, '.gemini', userFolder, 'daemon');
  let removedHubs = 0;
  try {
    for (const name of fs.readdirSync(daemonDir)) {
      if (!/^hub_\d+\.json$/i.test(name)) continue;
      const fullPath = path.join(daemonDir, name);
      try {
        const data = JSON.parse(stripUtf8Bom(fs.readFileSync(fullPath, 'utf8')));
        const pid = Number(data?.pid);
        if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
          fs.rmSync(fullPath, { force: true });
          removedHubs += 1;
        }
      } catch {}
    }
  } catch {}

  let removedActivePort = false;
  const baseAppData = appDataDir || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const portFile = path.join(baseAppData, getWindowsAppDataFolder(channel), 'DevToolsActivePort');
  try {
    fs.rmSync(portFile);
    removedActivePort = true;
  } catch {}
  return { removedHubs, removedActivePort };
}

export function getDefaultAppStoragePath(channel = 'stable') {
  const appDataDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appDataDir, getWindowsAppDataFolder(channel), 'app_storage.json');
}

export function syncOnboardingStorageFile(onboardingSync, storagePath = getDefaultAppStoragePath()) {
  const cleanEmail =
    onboardingSync && typeof onboardingSync.email === 'string' ? onboardingSync.email.trim().toLowerCase() : '';
  if (!cleanEmail) return { ok: true, skipped: true };
  const cleanTos = typeof onboardingSync?.isGcpTos === 'boolean' ? onboardingSync.isGcpTos : null;

  try {
    if (!fs.existsSync(storagePath)) {
      return { ok: true, skipped: true, reason: 'app_storage_missing' };
    }
    const raw = stripUtf8Bom(fs.readFileSync(storagePath, 'utf8'));
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, error: 'app_storage.json is not an object' };
    }
    obj['agy.onboarding.lastLoginUsername'] = cleanEmail;
    if (cleanTos !== null) {
      obj['agy.onboarding.lastLoginIsGcpTos'] = String(cleanTos);
    }
    const tmpPath = `${storagePath}.ag.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, storagePath);
    return { ok: true, skipped: false, email: cleanEmail };
  } catch (err) {
    return { ok: false, error: err?.message || String(err || 'onboarding sync failed') };
  }
}

export function listMatchingWindowsPids(exeName, { spawnSyncImpl = spawnSync } = {}) {
  if (!exeName) return [];
  try {
    const res = spawnSyncImpl('tasklist', ['/FI', `IMAGENAME eq ${exeName}`, '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 4000
    });
    const out = String(res?.stdout || '').trim();
    if (!out || /INFO:\s*No tasks/i.test(out)) return [];
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const cols = line
        .trim()
        .split('","')
        .map((s) => s.replace(/^"|"$/g, ''));
      if (cols.length >= 2 && cols[0].toLowerCase() === exeName.toLowerCase()) {
        const pid = Number(cols[1]);
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

function appendWorkerLog(logPath, line) {
  if (!logPath) return;
  try {
    const ts = new Date().toISOString();
    fs.appendFileSync(logPath, `[${ts}] ${line}\n`, 'utf8');
  } catch {}
}

export function runWindowsRelaunchJob(job) {
  const check = validateRelaunchJob(job);
  if (!check.valid) {
    appendWorkerLog(job?.logPath, `invalid job: ${check.reason}`);
    return { ok: false, error: check.reason };
  }

  const { targetExe, baseName } = check;
  const channel = /insiders/i.test(baseName) ? 'insiders' : 'stable';
  const appStoragePath = getDefaultAppStoragePath(channel);
  const logPath = typeof job.logPath === 'string' ? job.logPath : '';
  appendWorkerLog(logPath, `relaunch worker started pid=${process.pid} target=${targetExe}`);

  // Let IPC / CDP send response back to UI before closing Antigravity
  sleepSync(350);

  // A background-enabled host may hide in the tray instead of exiting on close.
  const runInBg = isRunInBackgroundEnabled(appStoragePath);
  try {
    spawnSync('taskkill', ['/IM', baseName], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
  } catch {}

  const gracefulDeadline = Date.now() + (runInBg ? 600 : 3000);
  while (Date.now() < gracefulDeadline) {
    if (listMatchingWindowsPids(baseName).length === 0) break;
    sleepSync(200);
  }

  // Force-terminate remaining processes and wait for the host to exit.
  if (listMatchingWindowsPids(baseName).length > 0) {
    try {
      spawnSync('taskkill', ['/F', '/IM', baseName, '/T'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } catch {}
    const forceDeadline = Date.now() + 6000;
    while (Date.now() < forceDeadline) {
      if (listMatchingWindowsPids(baseName).length === 0) break;
      sleepSync(250);
    }
  }
  if (listMatchingWindowsPids(baseName).length > 0) {
    appendWorkerLog(logPath, `aborting relaunch: ${baseName} still running after force terminate`);
    return { ok: false, error: 'host_process_still_running' };
  }

  // Wait for orphaned language servers from this installation to exit.
  const lsExited = waitForLanguageServerExit(path.dirname(targetExe), 4000);
  appendWorkerLog(logPath, `ls cleanup exited=${lsExited}`);

  sleepSync(500);

  const cleaned = cleanupStaleHubFiles({ channel });
  appendWorkerLog(logPath, `stale cleanup: ${JSON.stringify(cleaned)}`);

  if (job.vaultVerify && job.vaultVerify.accountId && job.vaultVerify.userDir) {
    try {
      const vault = createCredentialVault();
      const accountId = String(job.vaultVerify.accountId);
      const expectedEmail = String(job.vaultVerify.expectedEmail || '').trim().toLowerCase();
      const activeInfo = vault.readActiveInfo();
      const savedInfo = typeof vault.readSavedInfo === 'function' ? vault.readSavedInfo(accountId) : null;
      const expectedUnified = savedInfo && savedInfo.exists ? Boolean(savedInfo.unified) : Boolean(activeInfo.unified);
      const expectedSlot = expectedUnified ? 'unified' : 'legacy';
      const flagPath = typeof vault.getUnifiedSessionFlagPath === 'function' ? vault.getUnifiedSessionFlagPath() : '';
      const identityMatched = Boolean(
        activeInfo.exists && expectedEmail && String(activeInfo.email || '').trim().toLowerCase() === expectedEmail
      );
      // The host selects its live slot purely from the marker file, so a matching email in the
      // legacy slot proves nothing when the marker routes reads to the unified slot.
      const slotMatched =
        (activeInfo.slot || (activeInfo.unified ? 'unified' : 'legacy')) === expectedSlot &&
        Boolean(activeInfo.unified) === expectedUnified;
      const flagMatched = !flagPath || vault.hasUnifiedSessionFlag() === expectedUnified;
      const oppositeSlot = expectedUnified ? 'legacy' : 'unified';
      const oppositeClean =
        typeof vault.readSlotInfo !== 'function' ? true : vault.readSlotInfo(oppositeSlot).exists === false;
      if (identityMatched && slotMatched && flagMatched && oppositeClean) {
        appendWorkerLog(logPath, `vault verify: active account already matched (slot=${expectedSlot})`);
      } else {
        const restored = vault.restoreToActive(accountId, { expectedEmail });
        appendWorkerLog(
          logPath,
          `vault verify: restored ok=${Boolean(restored?.ok)} slot=${restored?.slot || '?'} ` +
            `identity=${identityMatched} slotMatch=${slotMatched} flag=${flagMatched} oppositeClean=${oppositeClean}`
        );
      }
      // switchAccount already wrote the credential before the host exited, so the normal
      // "already matched" path still needs the stale user-scope cache dropped.
      try {
        clearCredentialUserScope();
      } catch {}
    } catch {
      appendWorkerLog(logPath, 'vault verify: credential store check failed');
    }
  }

  if (job.onboardingSync) {
    const obRes = syncOnboardingStorageFile(job.onboardingSync, appStoragePath);
    appendWorkerLog(logPath, `onboarding sync: ${JSON.stringify(obRes)}`);
  }

  const deviceProfile = normalizeDeviceProfile(job.deviceProfile);
  if (deviceProfile) {
    try {
      const devRes = applyDeviceProfileToHost(deviceProfile, { channel });
      appendWorkerLog(
        logPath,
        `device profile sync: ok=${Boolean(devRes?.ok)} written=${Array.isArray(devRes?.written) ? devRes.written.length : 0}`
      );
    } catch (err) {
      appendWorkerLog(logPath, `device profile sync error: ${err?.message || err}`);
    }
  }

  // 4. Spawn fresh Antigravity instance with clean env and --remote-debugging-port=0
  try {
    const child = spawn(targetExe, ['--remote-debugging-port=0'], {
      cwd: path.dirname(targetExe),
      env: buildCleanLaunchEnv(process.env),
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    appendWorkerLog(logPath, `spawned ${baseName} pid=${child.pid || 'unknown'}`);
    return { ok: true, pid: child.pid || null };
  } catch (err) {
    const msg = err?.message || String(err || 'spawn failed');
    appendWorkerLog(logPath, `spawn error: ${msg}`);
    return { ok: false, error: msg };
  }
}

export async function runRelaunchWorkerCli(
  scriptPath,
  {
    jobPath,
    platform = process.platform,
    env = process.env,
    execPath = process.execPath,
    spawnProcess = spawn,
    runJob = runWindowsRelaunchJob,
    exitProcess = process.exit
  } = {}
) {
  if (!jobPath) {
    exitProcess(1);
    return { ok: false, error: 'missing_job_path' };
  }

  // Layer 2 of the Windows double-detach: the launcher already spawned this worker
  // detached from the Electron tree, but Antigravity 2.38+ runs `taskkill /T /F` on its own
  // process tree during relaunch. Re-spawning into a grandchild (with the marker stripped so
  // it cannot recurse) puts the real work outside the reach of that tree kill.
  const detachSelf = env.AG_RELAUNCH_DETACH_SELF === '1' || env.AGY_RELAUNCH_DETACH_SELF === '1';
  if (platform === 'win32' && detachSelf) {
    const childEnv = { ...env };
    delete childEnv.AG_RELAUNCH_DETACH_SELF;
    delete childEnv.AGY_RELAUNCH_DETACH_SELF;
    try {
      const child = spawnProcess(execPath, ['--disable-warning=ExperimentalWarning', scriptPath, jobPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: childEnv
      });
      if (child && Number(child.pid) > 0) {
        try {
          child.unref?.();
        } catch {}
        exitProcess(0);
        return { ok: true, detached: true, pid: child.pid };
      }
    } catch {
      // Spawn refused (AV, EMFILE, or a shimmed execPath): fall through to inline execution.
    }
  }

  let job = null;
  try {
    job = JSON.parse(stripUtf8Bom(fs.readFileSync(jobPath, 'utf8')));
  } catch (err) {
    try {
      fs.rmSync(jobPath, { force: true });
    } catch {}
    exitProcess(1);
    return { ok: false, error: err?.message || 'invalid_job_file' };
  }

  let res;
  try {
    res = await runJob(job);
  } catch (err) {
    res = { ok: false, error: err?.message || String(err || 'relaunch failed') };
  } finally {
    try {
      fs.rmSync(jobPath, { force: true });
    } catch {}
  }
  exitProcess(res?.ok ? 0 : 1);
  return res;
}

const isDirectMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectMain) {
  await runRelaunchWorkerCli(fileURLToPath(import.meta.url), { jobPath: process.argv[2] });
}
