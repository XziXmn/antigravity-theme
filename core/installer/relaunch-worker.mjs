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
import { createCredentialVault } from '../daemon/credential-vault.mjs';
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
      const vault = createCredentialVault({ userDir: String(job.vaultVerify.userDir) });
      const activeInfo = vault.readActiveInfo();
      const expectedEmail = String(job.vaultVerify.expectedEmail || '').trim().toLowerCase();
      if (activeInfo.exists && expectedEmail && activeInfo.email.trim().toLowerCase() === expectedEmail) {
        appendWorkerLog(logPath, 'vault verify: active account already matched');
      } else {
        const restored = vault.restoreToActive(String(job.vaultVerify.accountId), { expectedEmail });
        appendWorkerLog(logPath, `vault verify: ok=${Boolean(restored?.ok)}`);
      }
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

const isDirectMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectMain) {
  const jobPath = process.argv[2];
  if (!jobPath) process.exit(1);
  try {
    const job = JSON.parse(stripUtf8Bom(fs.readFileSync(jobPath, 'utf8')));
    const res = runWindowsRelaunchJob(job);
    try {
      fs.rmSync(jobPath, { force: true });
    } catch {}
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.exit(1);
  }
}
