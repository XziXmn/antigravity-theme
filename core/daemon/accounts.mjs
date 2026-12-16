/**
 * core/daemon/accounts.mjs — Multi-Account Store, Timeline Attribution & Quota Sampler
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeCredEmail, extractCredentialMeta, shortCredentialHash, syncDesktopAndCliCredentials, clearDesktopOAuthState } from './credential-vault.mjs';
import {
  parseOAuthTokenPayload,
  startLoopbackOAuthFlow,
  fetchAccountCloudCodeQuota,
  classifyCloudCodeError,
  isTrustedGoogleSupportUrl} from './account-oauth.mjs';
import { preserveUnexpiredQuotaWindows } from './ls-client.mjs';
import { syncOnboardingStorageFile } from '../installer/relaunch-worker.mjs';
import {
  generateDeviceProfile,
  normalizeDeviceProfile,
  profilesEqual,
  profilesMatchHost,
  readHostDeviceSnapshot,
  applyDeviceProfileToHost,
  loadGlobalOriginalProfile,
  saveGlobalOriginalProfile,
  sanitizeDeviceHistory
} from './device-profile.mjs';

const MAX_DEVICE_HISTORY = 20;

const MAX_TIMELINE_ENTRIES = 512;
const MAX_QUOTA_SAMPLES = 4000;
const QUOTA_SAMPLE_MAX_AGE_MS = 90 * 24 * 3600 * 1000;
const AUTO_SWITCH_COOLDOWN_MS = 120 * 1000;
const SAMPLE_MIN_GAP_MS = 5 * 60 * 1000;
const PENDING_SWITCH_TTL_MS = 5 * 60 * 1000;
const DESKTOP_AUTH_SETTLE_MS = 15_000;
/** Cool-down after an HTTP 429 from the CloudCode control plane. */
const REMOTE_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;
/** Cool-down after a generic (network / 5xx) remote quota failure. */
const REMOTE_ERROR_COOLDOWN_MS = 10 * 60 * 1000;

const BLOCKED_ACCOUNT_STATUSES = new Set(['verification_required', 'tos_violation', 'forbidden', 'auth_revoked']);
const ACCOUNT_STATUSES = new Set([...BLOCKED_ACCOUNT_STATUSES, 'region_unsupported', 'rate_limited', 'error']);

export function deriveAccountStatus(acct, nowMs = Date.now()) {
  const coolingDown = Number(acct.remoteCooldownUntil || 0) > nowMs;
  if (acct.accountStatus === 'rate_limited') return coolingDown ? 'rate_limited' : 'healthy';
  if (ACCOUNT_STATUSES.has(acct.accountStatus)) return acct.accountStatus;
  const blockedReason = acct.remoteBlockedReason;
  if (BLOCKED_ACCOUNT_STATUSES.has(blockedReason) && blockedReason !== 'forbidden') return blockedReason;
  const { accountStatus } = classifyCloudCodeError({ error: acct.quotaError });
  if (accountStatus !== 'error') return accountStatus;
  if (acct.remoteBlocked) return 'forbidden';
  return coolingDown ? 'rate_limited' : 'healthy';
}

function isLiveHealthyQuota(quota) {
  return Boolean(quota?.ok && !quota.staleFallback && Array.isArray(quota.groups) && quota.groups.length > 0);
}

function sanitizePendingSwitch(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const targetId = typeof raw.targetId === 'string' ? raw.targetId : '';
  const targetEmail = normalizeCredEmail(raw.targetEmail);
  const atMs = Number(raw.atMs);
  if (!targetId || !targetEmail || !Number.isFinite(atMs) || nowMs - atMs >= PENDING_SWITCH_TTL_MS) {
    return null;
  }
  return {
    targetId, targetEmail, atMs,
    fromLsKey: String(raw.fromLsKey || ''),
    restoredHash: String(raw.restoredHash || ''),
    restoredRefreshHash: String(raw.restoredRefreshHash || '')
  };
}

function hashesCollide(aHash, aRefresh, bHash, bRefresh) {
  return Boolean((aHash && bHash && aHash === bHash) || (aRefresh && bRefresh && aRefresh === bRefresh));
}

function quarantineAccountCredential(account, info) {
  account.quarantined = true;
  account.hasCredential = false;
  account.invalidCredHash = account.credHash || info.hash || '';
  account.invalidRefreshHash = info.refreshHash || account.refreshHash || '';
}

function validateReplacementCredential(account, info) {
  if (!account?.quarantined) return;
  if (info.emailConflict || info.emailSource === 'unverified-jwt' || normalizeCredEmail(info.email) !== account.email ||
      !(info.hash || info.refreshHash) ||
      hashesCollide(account.invalidCredHash, account.invalidRefreshHash, info.hash, info.refreshHash)) {
    throw new Error('Account credential is quarantined. Sign in again to replace it.');
  }
}

function unquarantineAccount(account) {
  account.quarantined = false;
  account.invalidCredHash = '';
  account.invalidRefreshHash = '';
}

function readOnboardingState(appStoragePath = '') {
  const target =
    appStoragePath ||
    (process.env.APPDATA ? path.join(process.env.APPDATA, 'Antigravity', 'app_storage.json') : '');
  if (!target) return null;
  try {
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawEmail = parsed['agy.onboarding.lastLoginUsername'] ?? parsed['jetski.onboarding.lastLoginUsername'] ?? '';
    const rawTos = parsed['agy.onboarding.lastLoginIsGcpTos'] ?? parsed['jetski.onboarding.lastLoginIsGcpTos'];
    const email = normalizeCredEmail(rawEmail);
    const isGcpTos =
      rawTos === 'true' || rawTos === true ? true : rawTos === 'false' || rawTos === false ? false : null;
    return email ? { email, isGcpTos } : null;
  } catch {
    return null;
  }
}

export const DEFAULT_AUTO_SWITCH_CONFIG = Object.freeze({
  enabled: false,
  pool: 'gemini',
  window: 'fiveHour',
  thresholdPct: 5,
  autoRelaunch: true
});

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_RENAME_RETRY_DELAYS_MS = [15, 40, 100];

function sleepSyncMs(ms) {
  const delay = Math.max(0, Math.round(Number(ms) || 0));
  if (delay <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  } catch {}
}

export function atomicWriteJson(filePath, data, { retryDelaysMs = DEFAULT_RENAME_RETRY_DELAYS_MS, fsImpl = fs } = {}) {
  const content = JSON.stringify(data, null, 2) + '\n';
  try {
    if (fsImpl.existsSync(filePath) && fsImpl.readFileSync(filePath, 'utf8') === content) {
      return false;
    }
  } catch {}
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, content, 'utf8');
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_RENAME_RETRY_DELAYS_MS;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fsImpl.renameSync(tmp, filePath);
        return true;
      } catch (err) {
        const code = String(err?.code || '').toUpperCase();
        if (!TRANSIENT_LOCK_CODES.has(code) || attempt >= delays.length) {
          throw err;
        }
        sleepSyncMs(delays[attempt]);
      }
    }
  } catch (err) {
    try {
      fsImpl.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function stripQuotaWindowJitter(win) {
  if (!win || typeof win !== 'object') return win;
  const { resetInSec: _ignored, ...rest } = win;
  return rest;
}

function storeMaterialFingerprint(store) {
  if (!store || typeof store !== 'object') return '';
  const accounts = Array.isArray(store.accounts)
    ? store.accounts.map((a) => {
        if (!a || typeof a !== 'object') return a;
        const { updatedAt: _u, lastQuota, ...rest } = a;
        if (!lastQuota || typeof lastQuota !== 'object') {
          return { ...rest, lastQuota };
        }
        const groups = Array.isArray(lastQuota.groups)
          ? lastQuota.groups.map((g) =>
              g && typeof g === 'object'
                ? {
                    ...g,
                    fiveHour: stripQuotaWindowJitter(g.fiveHour),
                    weekly: stripQuotaWindowJitter(g.weekly)
                  }
                : g
            )
          : lastQuota.groups;
        const buckets = Array.isArray(lastQuota.buckets)
          ? lastQuota.buckets.map((b) => stripQuotaWindowJitter(b))
          : lastQuota.buckets;
        return { ...rest, lastQuota: { ...lastQuota, groups, buckets } };
      })
    : store.accounts;
  return JSON.stringify({ ...store, accounts });
}

function normalizeAutoSwitch(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pool = src.pool === 'claude-gpt' ? 'claude-gpt' : 'gemini';
  const win = src.window === 'weekly' ? 'weekly' : 'fiveHour';
  const thr = Number(src.thresholdPct);
  return {
    enabled: Boolean(src.enabled),
    pool,
    window: win,
    thresholdPct: Number.isFinite(thr) ? Math.max(0, Math.min(50, Math.round(thr))) : 5,
    autoRelaunch: src.autoRelaunch !== false
  };
}

function pickGroupQuotaPct(quota, poolKey = 'gemini', windowKey = 'fiveHour') {
  if (!quota || !Array.isArray(quota.groups)) return null;
  const g = quota.groups.find((x) => x.key === poolKey || (poolKey === 'claude-gpt' && x.key === 'claude'));
  if (!g) return null;
  const isWeekly = windowKey === 'weekly';
  let window = isWeekly ? g.weekly : g.fiveHour;
  if (window?.disabled) window = isWeekly ? g.fiveHour : g.weekly;
  return !window?.disabled && typeof window?.remainingPct === 'number' ? window.remainingPct : null;
}

export function createAccountsManager({
  userDir,
  vault,
  lsClient = null,
  getDatabaseSync = null,
  relaunchHost = null,
  onBeforeCredentialSwitch = null,
  onActiveAccountChanged = null,
  openExternalUrl = null,
  openDeviceFolder = null,
  deviceStorageOpts = null,
  nowFn = () => Date.now(),
  fetchImpl = globalThis.fetch,
  oauthPairs = null,
  log = () => {}
} = {}) {
  const accountsPath = path.join(userDir, 'accounts.json');
  const timelinePath = path.join(userDir, 'account-timeline.json');
  const samplesPath = path.join(userDir, 'quota-samples.json');

  let oauthInProgress = false;
  let lastAutoSwitchNotice = null;
  let lastRefreshAllAtMs = 0;
  let lastRefreshActiveAtMs = 0;
  /** Last `hubKey` the live language server reported; a new value means the host has restarted. */
  let lastObservedHubKey = '';

  if (vault && typeof vault.repairLegacyCredentials === 'function' && vault.getCapability?.().supported) {
    try {
      const initStore = readJsonSafe(accountsPath, {});
      const ids = Array.isArray(initStore?.accounts) ? initStore.accounts.map((a) => a?.id).filter(Boolean) : [];
      const rep = vault.repairLegacyCredentials(ids);
      if (rep?.repaired > 0) {
        log(`[Accounts] Upgraded ${rep.repaired} legacy oauth credential(s) to consumer format`);
      }
    } catch {}
  }

  /**
   * Antigravity 2.40+ keeps two credential slots and picks one through a marker file. Before this
   * daemon understood unified slots it wrote legacy-only during a switch, so the host restarted into
   * the *previous* unified account and `evaluatePendingSwitch` quarantined an innocent target. This
   * one-shot migration lifts only quarantines whose saved credential is a clean, non-unified, same-email
   * token stored in its own vault slot and provably unrelated to the live unified credential.
   */
  function healUnifiedSlotFalseQuarantine() {
    if (!vault || !vault.getCapability?.().supported) return;
    if (typeof vault.readSlotInfo !== 'function' || typeof vault.hasUnifiedSessionFlag !== 'function') return;
    if (typeof vault.readSavedInfo !== 'function') return;
    const store = loadStore();
    if (store.unifiedSlotQuarantineHealV1) return;
    const quarantined = store.accounts.filter((a) => a.quarantined);
    if (!quarantined.length) return;

    const hasFlag = Boolean(vault.hasUnifiedSessionFlag());
    const unifiedInfo = vault.readSlotInfo('unified');
    if (!hasFlag && !unifiedInfo?.exists) return;
    if (!unifiedInfo?.exists || !unifiedInfo.email || unifiedInfo.emailConflict) return;
    const unifiedEmail = normalizeCredEmail(unifiedInfo.email);

    const healed = [];
    for (const account of quarantined) {
      const saved = vault.readSavedInfo(account.id);
      if (!saved?.exists) continue;
      if (saved.emailConflict) continue;
      if (saved.emailSource === 'unverified-jwt') continue;
      const accountEmail = normalizeCredEmail(account.email);
      if (!accountEmail || normalizeCredEmail(saved.email) !== accountEmail) continue;
      // A unified-marked save proves the account's token was already slotted correctly.
      if (saved.unified) continue;
      if (unifiedEmail === accountEmail) continue;
      if (hashesCollide(saved.hash, saved.refreshHash, unifiedInfo.hash, unifiedInfo.refreshHash)) continue;
      unquarantineAccount(account);
      account.hasCredential = true;
      if (saved.hash) account.credHash = saved.hash;
      if (saved.refreshHash) account.refreshHash = saved.refreshHash;
      healed.push(accountEmail);
    }
    if (!healed.length) return;

    const healedSet = new Set(healed);
    if (store.lastSwitchMismatch && healedSet.has(normalizeCredEmail(store.lastSwitchMismatch.expectedEmail))) {
      store.lastSwitchMismatch = null;
    }
    store.unifiedSlotQuarantineHealV1 = true;
    saveStore(store);
    log(`[Accounts] Lifted ${healed.length} false quarantine(s) caused by the 2.40 unified credential slot: ${healed.join(', ')}`);
  }

  try {
    healUnifiedSlotFalseQuarantine();
  } catch {}

  function getDeviceStorageOpts() {
    const raw = typeof deviceStorageOpts === 'function' ? deviceStorageOpts() : deviceStorageOpts;
    if (raw && typeof raw === 'object') {
      return { ...raw, getDatabaseSync };
    }
    if (process.env.NODE_TEST_CONTEXT) {
      return {
        storagePath: path.join(userDir, '.test-host-storage', 'storage.json'),
        getDatabaseSync
      };
    }
    return { channel: 'auto', getDatabaseSync };
  }

  function readHostDeviceState() {
    const opts = getDeviceStorageOpts();
    const snapshot = readHostDeviceSnapshot(opts);
    return {
      storagePath: snapshot.storagePath,
      currentStorage: snapshot.currentStorage,
      opts,
      snapshot,
      hostMode: snapshot.hostMode,
      folderPath: snapshot.folderPath,
      targetFiles: snapshot.targetFiles
    };
  }

  function deviceProfileKey(profile) {
    const norm = normalizeDeviceProfile(profile);
    if (!norm) return '';
    return crypto
      .createHash('sha1')
      .update(`${norm.machineId}|${norm.macMachineId}|${norm.devDeviceId}|${norm.sqmId}`)
      .digest('hex')
      .slice(0, 16);
  }

  function sanitizeDeviceRestartPending(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const profileKey = String(raw.profileKey || '').trim();
    if (!profileKey) return null;
    return {
      profileKey,
      writtenHubKey: String(raw.writtenHubKey || ''),
      atMs: Number(raw.atMs) || 0
    };
  }

  /**
   * A disk write is not a live switch: the running host keeps the old identifiers until it restarts.
   * Remember which profile was written and under which hub so `observeLiveStatus` can confirm the
   * restart by seeing a different `hubKey`. Without a concrete hub we cannot prove the restart, so
   * we record nothing rather than leaving a "restart pending" badge that never clears.
   */
  function markDeviceWritePendingRestart(profile, { hadDiskMismatch = false, writtenHubKey = '', store: targetStore = null } = {}) {
    const profileKey = deviceProfileKey(profile);
    const hubKey = String(writtenHubKey || lastObservedHubKey || '');
    const store = targetStore || loadStore();
    const persist = () => {
      if (!targetStore) saveStore(store);
    };
    if (!hadDiskMismatch || !profileKey || !hubKey) {
      if (store.deviceRestartPending) {
        store.deviceRestartPending = null;
        persist();
      }
      return null;
    }
    store.deviceRestartPending = { profileKey, writtenHubKey: hubKey, atMs: nowFn() };
    persist();
    return store.deviceRestartPending;
  }

  async function resolveLiveHubKey() {
    if (lastObservedHubKey) return lastObservedHubKey;
    try {
      const identity = await lsClient?.getUserIdentity?.({ force: false });
      const hubKey = String(identity?.hubKey || identity?.hubPid || '');
      if (hubKey) lastObservedHubKey = hubKey;
      return hubKey;
    } catch {
      return '';
    }
  }

  function ensureGlobalDeviceBaseline(fallbackProfile = null, { hostState = null } = {}) {
    const state = hostState || readHostDeviceState();
    const mode = state.hostMode === 'hybrid' ? 'v2' : state.hostMode;
    const existing = loadGlobalOriginalProfile(userDir, { mode });
    if (existing) return existing;
    // 2.x has real identifiers on disk; never seed its baseline with a random value.
    const candidate =
      mode === 'v1'
        ? state.currentStorage || normalizeDeviceProfile(fallbackProfile)
        : state.snapshot?.v2?.profile || state.currentStorage;
    if (candidate) {
      saveGlobalOriginalProfile(userDir, candidate, { mode });
      return loadGlobalOriginalProfile(userDir, { mode }) || candidate;
    }
    return null;
  }

  function applyDeviceProfileRecord(acct, profile, { label = 'generated', addToHistory = true } = {}) {
    const norm = normalizeDeviceProfile(profile);
    if (!norm) throw new Error('Invalid device profile');
    acct.deviceProfile = norm;
    const history = sanitizeDeviceHistory(acct.deviceHistory);
    if (addToHistory) {
      for (const h of history) h.isCurrent = false;
      history.push({
        id: crypto.randomUUID(),
        createdAt: nowFn(),
        label: String(label || 'generated').trim().slice(0, 60) || 'generated',
        profile: norm,
        isCurrent: true
      });
      while (history.length > MAX_DEVICE_HISTORY) {
        const removableIdx = history.findIndex((h) => !h.isCurrent);
        if (removableIdx === -1) break;
        history.splice(removableIdx, 1);
      }
    }
    acct.deviceHistory = history;
    acct.updatedAt = nowFn();
    return norm;
  }

  function ensureAccountDeviceProfile(store, acct, { preferCaptureIfUnique = false } = {}) {
    const existing = normalizeDeviceProfile(acct.deviceProfile);
    if (existing) {
      acct.deviceProfile = existing;
      if (!Array.isArray(acct.deviceHistory)) acct.deviceHistory = [];
      return { profile: existing, created: false, source: 'existing' };
    }
    const { currentStorage } = readHostDeviceState();
    if (currentStorage) {
      ensureGlobalDeviceBaseline(currentStorage);
    }
    if (preferCaptureIfUnique && currentStorage) {
      const takenByOther = store.accounts.some(
        (other) => other.id !== acct.id && profilesEqual(other.deviceProfile, currentStorage)
      );
      if (!takenByOther) {
        const bound = applyDeviceProfileRecord(acct, currentStorage, { label: 'captured', addToHistory: true });
        return { profile: bound, created: true, source: 'captured' };
      }
    }
    const generated = generateDeviceProfile();
    ensureGlobalDeviceBaseline(generated);
    const bound = applyDeviceProfileRecord(acct, generated, { label: 'auto_generated', addToHistory: true });
    return { profile: bound, created: true, source: 'auto_generated' };
  }

  function writeProfileToHostSafe(profile, { backup = false } = {}) {
    const norm = normalizeDeviceProfile(profile);
    if (!norm) return { ok: false, error: 'Invalid device profile' };
    const { opts } = readHostDeviceState();
    const res = applyDeviceProfileToHost(norm, { ...opts, backup });
    if (!res.ok) {
      log(`[Device] Failed to apply device profile: ${res.error || 'unknown'}`);
    }
    return res;
  }

  function loadStore() {
    const raw = readJsonSafe(accountsPath, {});
    const accounts = Array.isArray(raw.accounts)
      ? raw.accounts
          .filter((a) => a && typeof a.id === 'string')
          .map((a) => ({
            ...a,
            quarantined: Boolean(a.quarantined),
            hasCredential: Boolean(a.hasCredential && !a.quarantined),
            refreshHash: String(a.refreshHash || ''),
            invalidCredHash: String(a.invalidCredHash || ''),
            invalidRefreshHash: String(a.invalidRefreshHash || ''),
            deviceProfile: normalizeDeviceProfile(a.deviceProfile),
            deviceHistory: sanitizeDeviceHistory(a.deviceHistory)
          }))
      : [];
    return {
      schemaVersion: 1,
      activeId: typeof raw.activeId === 'string' ? raw.activeId : '',
      privacyMask: Boolean(raw.privacyMask),
      pendingNativeLogin: Boolean(raw.pendingNativeLogin),
      pendingSwitch: sanitizePendingSwitch(raw.pendingSwitch, nowFn()),
      deviceRestartPending: sanitizeDeviceRestartPending(raw.deviceRestartPending),
      lastSwitchMismatch: raw.lastSwitchMismatch && typeof raw.lastSwitchMismatch === 'object' ? raw.lastSwitchMismatch : null,
      unifiedSlotQuarantineHealV1: Boolean(raw.unifiedSlotQuarantineHealV1),
      lastAutoSwitchAtMs: Number(raw.lastAutoSwitchAtMs) || 0,
      autoSwitch: normalizeAutoSwitch(raw.autoSwitch),
      accounts
    };
  }

  function saveStore(store) {
    atomicWriteJson(accountsPath, store);
  }

  function appendTimeline(email, ts = nowFn()) {
    const norm = normalizeCredEmail(email);
    if (!norm) return;
    const raw = readJsonSafe(timelinePath, []);
    const list = Array.isArray(raw) ? raw.filter((e) => e && e.email && Number.isFinite(e.sinceMs)) : [];
    const last = list[list.length - 1];
    if (last && normalizeCredEmail(last.email) === norm) return;
    list.push({ email: norm, sinceMs: ts });
    atomicWriteJson(timelinePath, list.slice(-MAX_TIMELINE_ENTRIES));
  }

  function recordQuotaSamples(email, quota, ts = nowFn()) {
    const norm = normalizeCredEmail(email);
    if (!norm || !quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return;
    const raw = readJsonSafe(samplesPath, []);
    const cutoff = ts - QUOTA_SAMPLE_MAX_AGE_MS;
    const list = Array.isArray(raw) ? raw.filter((s) => s && Number.isFinite(s.ts) && s.ts >= cutoff) : [];

    let changed = false;
    for (const g of quota.groups) {
      if (!g || !g.key) continue;
      const fhPct = !g.fiveHour?.disabled && typeof g.fiveHour?.remainingPct === 'number' ? g.fiveHour.remainingPct : null;
      const wkPct = !g.weekly?.disabled && typeof g.weekly?.remainingPct === 'number' ? g.weekly.remainingPct : null;
      if (fhPct === null && wkPct === null) continue;

      let prev = null;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].email === norm && list[i].key === g.key) {
          prev = list[i];
          break;
        }
      }
      if (prev && ts - prev.ts < SAMPLE_MIN_GAP_MS && prev.fiveHourPct === fhPct && prev.weeklyPct === wkPct) {
        continue;
      }
      if (prev && prev.fiveHourPct === fhPct && prev.weeklyPct === wkPct && ts - prev.ts < 30 * 60 * 1000) {
        continue;
      }
      list.push({
        ts,
        email: norm,
        key: g.key,
        fiveHourPct: fhPct,
        fiveHourReset: g.fiveHour?.resetTime || '',
        weeklyPct: wkPct,
        weeklyReset: g.weekly?.resetTime || ''
      });
      changed = true;
    }
    if (changed) {
      atomicWriteJson(samplesPath, list.slice(-MAX_QUOTA_SAMPLES));
    }
  }

  function upsertAccountRecord(store, { email, alias = '', planName = '', credHash = '', refreshHash = '', hasCredential = false, quota = null, quotaSource = '' }) {
    const norm = normalizeCredEmail(email);
    if (!norm) throw new Error('Valid email is required');
    const ts = nowFn();
    let acct = store.accounts.find((a) => normalizeCredEmail(a.email) === norm);
    if (!acct) {
      const id = `acc_${crypto.createHash('sha1').update(norm).digest('hex').slice(0, 10)}`;
      acct = {
        id,
        email: norm,
        alias: String(alias || '').trim().slice(0, 40),
        planName: String(planName || '').trim(),
        disabled: false,
        hasCredential: Boolean(hasCredential),
        credHash: String(credHash || ''),
        refreshHash: String(refreshHash || ''),
        quarantined: false,
        quotaSource: quotaSource || '',
        lastQuota: quota || null,
        addedAt: ts,
        updatedAt: ts
      };
      store.accounts.push(acct);
    } else {
      if (alias) acct.alias = String(alias).trim().slice(0, 40);
      if (planName) acct.planName = String(planName).trim();
      if (credHash) acct.credHash = String(credHash);
      if (hasCredential) {
        acct.hasCredential = true;
        acct.refreshHash = String(refreshHash || '');
      }
      if (quota) acct.lastQuota = preserveUnexpiredQuotaWindows(quota, acct.lastQuota, nowFn());
      if (quotaSource) acct.quotaSource = quotaSource;
      acct.updatedAt = ts;
    }
    return acct;
  }

  function reconcileQuotaWindow(win, nowMs, updatedAt = 0) {
    if (!win || typeof win !== 'object') return null;
    if (win.disabled) return win;
    const resetTime = typeof win.resetTime === 'string' ? win.resetTime.trim() : '';
    let resetMs = resetTime ? Date.parse(resetTime) : NaN;
    if (!Number.isFinite(resetMs) && typeof win.resetInSec === 'number' && win.resetInSec > 0 && Number.isFinite(updatedAt) && updatedAt > 0) {
      resetMs = updatedAt + win.resetInSec * 1000;
    }
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      return {
        ...win,
        remainingFraction: 1,
        remainingPct: 100,
        resetTime: '',
        resetInSec: 0,
        expiredReset: true
      };
    }
    const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : win.resetInSec ?? null;
    return { ...win, resetInSec };
  }

  function reconcileOfflineQuotaSnapshot(quota, nowMs, updatedAt = 0) {
    if (!quota || typeof quota !== 'object') return null;
    let changed = false;
    const groups = Array.isArray(quota.groups)
      ? quota.groups.map((g) => {
          const next5h = reconcileQuotaWindow(g.fiveHour, nowMs, updatedAt);
          const next7d = reconcileQuotaWindow(g.weekly, nowMs, updatedAt);
          if ((next5h?.expiredReset && g.fiveHour?.remainingPct !== 100) || (next7d?.expiredReset && g.weekly?.remainingPct !== 100)) {
            changed = true;
          }
          return { ...g, fiveHour: next5h, weekly: next7d };
        })
      : [];
    const buckets = Array.isArray(quota.buckets)
      ? quota.buckets.map((b) => reconcileQuotaWindow(b, nowMs, updatedAt) || b)
      : [];
    return { quota: { ...quota, groups, buckets }, changed };
  }

  function evaluatePendingSwitch(store, { liveEmail, liveLsKey, now, activeInfo }) {
    const pending = sanitizePendingSwitch(store.pendingSwitch, now);
    if (!pending) return '';
    const target = store.accounts.find((a) => a.id === pending.targetId);
    if (liveEmail === pending.targetEmail) {
      if (activeInfo.emailConflict) return 'waiting';
      if (target) {
        if (target.quarantined) {
          try { validateReplacementCredential(target, activeInfo); } catch { return 'waiting'; }
          unquarantineAccount(target);
          target.hasCredential = true;
          target.credHash = activeInfo.hash || '';
        }
        if (activeInfo.email === liveEmail && !activeInfo.emailConflict && activeInfo.refreshHash) {
          target.refreshHash = activeInfo.refreshHash;
        }
        store.activeId = target.id;
        target.lastUsedAtMs = now;
        target.updatedAt = now;
      }
      store.pendingSwitch = null;
      store.lastSwitchMismatch = null;
      return 'confirmed';
    }
    if (now - pending.atMs < DESKTOP_AUTH_SETTLE_MS) return 'waiting';

    const newSession = pending.fromLsKey && liveLsKey && pending.fromLsKey !== liveLsKey;
    const quarantined = Boolean(target && newSession && activeInfo.exists && !activeInfo.emailConflict &&
      activeInfo.emailSource !== 'unverified-jwt' && normalizeCredEmail(activeInfo.email) === pending.targetEmail &&
      hashesCollide(pending.restoredHash || target.credHash, pending.restoredRefreshHash || target.refreshHash,
        activeInfo.hash, activeInfo.refreshHash));
    if (quarantined) quarantineAccountCredential(target, activeInfo);
    store.activeId = store.accounts.find((a) => normalizeCredEmail(a.email) === liveEmail)?.id || '';
    store.pendingSwitch = null;
    store.lastSwitchMismatch = {
      reason: quarantined ? 'desktop-chimera-credential' : 'desktop-account-mismatch',
      expectedEmail: pending.targetEmail, actualEmail: liveEmail, quarantined, atMs: now
    };
    return 'mismatch';
  }

  async function reconcileWithLiveIdentity({ force = false } = {}) {
    if (!lsClient || typeof lsClient.getUserIdentity !== 'function') return '';
    const identity = await lsClient.getUserIdentity({ force }).catch(() => null);
    const liveHubKey = String(identity?.hubKey || identity?.hubPid || '');
    if (liveHubKey) lastObservedHubKey = liveHubKey;
    const liveEmail = normalizeCredEmail(identity?.email || '');
    if (!liveEmail) return '';

    const store = loadStore();
    let devicePendingCleared = false;
    if (store.deviceRestartPending && liveHubKey && store.deviceRestartPending.writtenHubKey !== liveHubKey) {
      // The language server that wrote the old identifiers is gone: the new fingerprint is live.
      store.deviceRestartPending = null;
      devicePendingCleared = true;
    }
    const now = nowFn();
    const pending = sanitizePendingSwitch(store.pendingSwitch, now);

    if (pending) {
      const activeInfo = vault?.getCapability().supported ? vault.readActiveInfo() : {};
      const result = evaluatePendingSwitch(store, {
        liveEmail, liveLsKey: String(identity?.hubKey || identity?.hubPid || ''), now, activeInfo
      });
      if (result === 'waiting') {
        if (devicePendingCleared) saveStore(store);
        return '';
      }
      const acct = store.accounts.find((a) => a.id === store.activeId);
      if (result === 'confirmed' && acct && !acct.quarantined) {
        try {
          if (vault?.getCapability().supported && !activeInfo.emailConflict && activeInfo.email !== liveEmail) {
            vault.restoreToActive(acct.id, { expectedEmail: acct.email });
          }
        } catch {}
      }
      saveStore(store);
      if (result === 'confirmed') {
        appendTimeline(liveEmail);
        if (acct && typeof lsClient.getQuotaStatus === 'function') {
          const q = await lsClient.getQuotaStatus({ force: true }).catch(() => null);
          const qEmail = normalizeCredEmail(q?.accountEmail);
          const latest = loadStore();
          const confirmed = latest.accounts.find((a) => a.id === acct.id);
          if (confirmed && latest.activeId === acct.id && !latest.pendingSwitch && q?.ok && (!qEmail || qEmail === liveEmail)) {
            confirmed.lastQuota = preserveUnexpiredQuotaWindows(q, confirmed.lastQuota, nowFn());
            confirmed.quotaSource = 'local-ls';
            confirmed.onboardingAccepted = true;
            if (isLiveHealthyQuota(q)) clearRemoteHalt(confirmed);
            if (q.planName) confirmed.planName = q.planName;
            saveStore(latest);
            recordQuotaSamples(liveEmail, q);
          }
        }
      }
      return liveEmail;
    }

    const acct = store.accounts.find((a) => normalizeCredEmail(a.email) === liveEmail) || null;
    if (acct && store.activeId !== acct.id) {
      store.activeId = acct.id;
      saveStore(store);
    } else if (devicePendingCleared) {
      saveStore(store);
    }
    return liveEmail;
  }

  function getOverview({ liveEmail = '' } = {}) {
    const store = loadStore();
    const now = nowFn();
    const cap = vault ? vault.getCapability() : { supported: false, backend: 'none', reason: 'vault unavailable' };
    const activeCred = cap.supported ? vault.readActiveInfo() : { exists: false, email: '', hash: '' };
    const pendingSwitch = sanitizePendingSwitch(store.pendingSwitch, now);
    const hostState = readHostDeviceState();
    const deviceStoragePath = hostState.storagePath;
    const currentDeviceProfile = hostState.currentStorage;
    if (hostState.hostMode !== 'v1' && currentDeviceProfile) {
      try {
        ensureGlobalDeviceBaseline(null, { hostState });
      } catch {}
    }
    const baselineMode = hostState.hostMode === 'hybrid' ? 'v2' : hostState.hostMode;
    const deviceBaseline = loadGlobalOriginalProfile(userDir, { mode: baselineMode });
    const restartPending = sanitizeDeviceRestartPending(store.deviceRestartPending);
    const normLive = normalizeCredEmail(liveEmail);
    const activeByLive = normLive
      ? store.accounts.find((a) => normalizeCredEmail(a.email) === normLive)
      : null;
    const activeByCred = activeCred.email
      ? store.accounts.find((a) => normalizeCredEmail(a.email) === activeCred.email)
      : null;
    const effectiveActiveId = pendingSwitch
      ? store.activeId || pendingSwitch.targetId
      : activeByLive
      ? activeByLive.id
      : activeByCred
      ? activeByCred.id
      : store.activeId;
    let storeMutated = false;
    const accounts = store.accounts.map((a) => {
      const rec = reconcileOfflineQuotaSnapshot(a.lastQuota, now, a.updatedAt || 0);
      if (rec?.changed) {
        a.lastQuota = rec.quota;
        storeMutated = true;
      }
      const boundProfile = normalizeDeviceProfile(a.deviceProfile);
      const historyCount = Array.isArray(a.deviceHistory) ? a.deviceHistory.length : 0;
      const diskMatched = Boolean(boundProfile && profilesMatchHost(boundProfile, hostState.snapshot));
      const restartRequired = Boolean(
        a.id === effectiveActiveId &&
          diskMatched &&
          restartPending &&
          restartPending.profileKey === deviceProfileKey(boundProfile) &&
          (!lastObservedHubKey || lastObservedHubKey === restartPending.writtenHubKey)
      );
      return {
        ...a,
        deviceProfile: boundProfile,
        hasDeviceProfile: Boolean(boundProfile),
        deviceProfileApplied: diskMatched,
        deviceProfileRestartRequired: restartRequired,
        deviceHistoryCount: historyCount,
        lastQuota: rec ? rec.quota : null,
        accountStatus: deriveAccountStatus(a, now),
        errorReason: a.errorReason || '',
        validationUrl: isTrustedGoogleSupportUrl(a.validationUrl) ? a.validationUrl : '',
        appealUrl: isTrustedGoogleSupportUrl(a.appealUrl) ? a.appealUrl : '',
        remoteBlocked: Boolean(a.remoteBlocked),
        remoteBlockedReason: a.remoteBlockedReason || '',
        remoteCooldownUntil: Number(a.remoteCooldownUntil || 0),
        isActive: a.id === effectiveActiveId,
        isPendingTarget: Boolean(pendingSwitch && a.id === pendingSwitch.targetId)
      };
    });
    if (storeMutated) {
      try {
        saveStore(store);
      } catch {}
    }
    return {
      ok: true,
      activeId: effectiveActiveId,
      activeSystemEmail: activeCred.email || '',
      privacyMask: store.privacyMask,
      pendingNativeLogin: store.pendingNativeLogin,
      pendingSwitch,
      lastSwitchMismatch: store.lastSwitchMismatch,
      autoSwitch: store.autoSwitch,
      vaultCapability: cap,
      oauthInProgress,
      lastAutoSwitchNotice,
      currentDeviceProfile,
      deviceStoragePath: deviceStoragePath || '',
      deviceHostMode: hostState.hostMode,
      deviceTargetFiles: hostState.targetFiles,
      deviceFolderPath: hostState.folderPath,
      hasDeviceBaseline: Boolean(deviceBaseline),
      accounts
    };
  }

  async function captureCurrentAccount({ alias = '' } = {}) {
    const cap = vault ? vault.getCapability() : { supported: false, reason: 'vault unavailable' };
    if (!cap.supported) throw new Error(cap.reason || 'OS credential vault unsupported');

    let identity = null;
    if (lsClient && typeof lsClient.getUserIdentity === 'function') {
      identity = await lsClient.getUserIdentity().catch(() => null);
    }
    const activeInfo = vault.readActiveInfo();
    const email = normalizeCredEmail(identity?.email || activeInfo.email);
    if (!email) {
      throw new Error('No active Antigravity account detected. Please sign in first.');
    }

    const store = loadStore();
    const existing = store.accounts.find((a) => normalizeCredEmail(a.email) === email);
    validateReplacementCredential(existing, activeInfo);
    const targetId = existing ? existing.id : `acc_${crypto.createHash('sha1').update(email).digest('hex').slice(0, 10)}`;

    const backup = vault.saveActiveTo(targetId, { expectedEmail: email });
    if (!backup.ok) {
      throw new Error(backup.error || 'Failed to capture current credential');
    }

    let quota = null;
    if (lsClient && typeof lsClient.getQuotaStatus === 'function') {
      quota = await lsClient.getQuotaStatus({ force: false }).catch(() => null);
    }
    const quotaEmail = normalizeCredEmail(quota?.accountEmail);
    if (!quota?.ok || (quotaEmail && quotaEmail !== email)) quota = null;
    const acct = upsertAccountRecord(store, {
      email,
      alias,
      planName: identity?.planName || quota?.planName || '',
      credHash: backup.hash,
      refreshHash: backup.refreshHash || activeInfo.refreshHash,
      hasCredential: true,
      quota: quota && quota.ok ? quota : null,
      quotaSource: quota && quota.ok ? 'local-ls' : ''
    });
    if (existing?.quarantined) unquarantineAccount(acct);
    if (store.lastSwitchMismatch?.expectedEmail === email) store.lastSwitchMismatch = null;
    if (isLiveHealthyQuota(quota)) clearRemoteHalt(acct);
    const ensured = ensureAccountDeviceProfile(store, acct, { preferCaptureIfUnique: true });
    if (ensured.created && ensured.source === 'auto_generated') {
      const { currentStorage } = readHostDeviceState();
      if (!currentStorage) {
        writeProfileToHostSafe(ensured.profile);
      }
    }
    store.activeId = acct.id;
    store.pendingNativeLogin = false;
    saveStore(store);
    appendTimeline(email);
    if (quota && quota.ok) recordQuotaSamples(email, quota);
    return { ok: true, account: acct, overview: getOverview() };
  }

  function clearRemoteHalt(acct) {
    acct.remoteBlocked = false;
    acct.remoteBlockedReason = '';
    acct.remoteCooldownUntil = 0;
    acct.accountStatus = 'healthy';
    acct.errorReason = '';
    acct.validationUrl = '';
    acct.appealUrl = '';
    acct.quotaError = '';
  }

  async function refreshOneAccountQuota(
    store,
    acct,
    { activeEmail = '', allowRemote = false, force = false } = {}
  ) {
    const norm = normalizeCredEmail(acct.email);
    const pending = sanitizePendingSwitch(store.pendingSwitch, nowFn());
    const isCurrent = pending
      ? false
      : activeEmail
      ? norm === activeEmail
      : acct.id === store.activeId;
    if (isCurrent && lsClient && typeof lsClient.getQuotaStatus === 'function') {
      const q = await lsClient.getQuotaStatus({ force }).catch(() => null);
      const qEmail = normalizeCredEmail(q?.accountEmail || '');
      if (q && q.ok && (!qEmail || !norm || qEmail === norm)) {
        acct.lastQuota = preserveUnexpiredQuotaWindows(q, acct.lastQuota, nowFn());
        if (q.planName) acct.planName = q.planName;
        acct.quotaSource = 'local-ls';
        acct.updatedAt = nowFn();
        if (isLiveHealthyQuota(q)) clearRemoteHalt(acct);
        recordQuotaSamples(norm, q);
        return { ok: true, id: acct.id, source: 'local-ls' };
      }
    }

    if (!isCurrent && acct.remoteBlocked && !allowRemote) {
      const haltedRec = reconcileOfflineQuotaSnapshot(acct.lastQuota, nowFn(), acct.updatedAt || 0);
      acct.lastQuota = haltedRec ? haltedRec.quota : null;
      acct.quotaSource = 'cached';
      return {
        ok: false,
        id: acct.id,
        source: 'cached',
        blocked: true,
        remoteAttempted: false,
        error: acct.quotaError || 'Remote quota paused'
      };
    }

    // Soft cool-down: after a 429 or a transient failure, skip the network until the window lapses.
    if (!isCurrent && Number(acct.remoteCooldownUntil || 0) > nowFn()) {
      const cooledRec = reconcileOfflineQuotaSnapshot(acct.lastQuota, nowFn(), acct.updatedAt || 0);
      acct.lastQuota = cooledRec ? cooledRec.quota : null;
      acct.quotaSource = 'cached';
      return { ok: true, id: acct.id, source: 'cached', offline: true, cooldown: true, remoteAttempted: false };
    }

    if (!pending && !isCurrent && allowRemote && !acct.quarantined && vault && typeof vault.readSavedRaw === 'function') {
      const saved = vault.readSavedRaw(acct.id);
      if (saved?.exists && saved.raw) {
        const parsed = parseOAuthTokenPayload(saved.raw);
        if (parsed && (parsed.refreshToken || parsed.accessToken)) {
          const remoteRes = await fetchAccountCloudCodeQuota({
            rawCredentialJson: saved.raw,
            email: norm,
            pairs: oauthPairs,
            fetchImpl,
            nowFn
          }).catch((err) => ({ ok: false, error: err?.message || 'CloudCode quota failed' }));

          if (remoteRes?.ok && remoteRes.quota) {
            acct.lastQuota = preserveUnexpiredQuotaWindows(remoteRes.quota, acct.lastQuota, nowFn());
            if (remoteRes.planName) acct.planName = remoteRes.planName;
            acct.quotaSource = 'cloudcode';
            acct.updatedAt = nowFn();
            clearRemoteHalt(acct);
            if (remoteRes.refreshedCredJson && typeof vault.writeSavedRaw === 'function') {
              try {
                const wr = vault.writeSavedRaw(acct.id, remoteRes.refreshedCredJson, { expectedEmail: acct.email });
                if (wr?.ok && wr.hash) {
                  acct.credHash = wr.hash;
                  if (wr.refreshHash) acct.refreshHash = wr.refreshHash;
                }
              } catch {}
            }
            recordQuotaSamples(norm, remoteRes.quota);
            return { ok: true, id: acct.id, source: 'cloudcode', remoteAttempted: true };
          }
          if (remoteRes?.error) {
            const rec = reconcileOfflineQuotaSnapshot(acct.lastQuota, nowFn(), acct.updatedAt || 0);
            acct.lastQuota = rec ? rec.quota : null;
            acct.quotaSource = 'cached';
            acct.accountStatus = remoteRes.accountStatus || 'error';
            acct.errorReason = remoteRes.errorReason || '';
            acct.validationUrl = remoteRes.validationUrl || '';
            acct.appealUrl = remoteRes.appealUrl || '';
            acct.quotaError = remoteRes.httpStatus
              ? `CloudCode quota request failed (HTTP ${remoteRes.httpStatus})`
              : 'CloudCode quota request failed';
            acct.remoteBlocked = BLOCKED_ACCOUNT_STATUSES.has(acct.accountStatus);
            acct.remoteBlockedReason = acct.remoteBlocked ? acct.accountStatus : '';
            const cooldownMs = acct.accountStatus === 'rate_limited'
              ? REMOTE_RATE_LIMIT_COOLDOWN_MS
              : REMOTE_ERROR_COOLDOWN_MS;
            acct.remoteCooldownUntil = acct.remoteBlocked ? 0 : nowFn() + cooldownMs;
            return {
              ok: false,
              id: acct.id,
              source: 'cached',
              remoteAttempted: true,
              error: acct.quotaError
            };
          }
        }
      }
    }

    const rec = reconcileOfflineQuotaSnapshot(acct.lastQuota, nowFn(), acct.updatedAt || 0);
    acct.lastQuota = rec ? rec.quota : null;
    acct.quotaSource = 'cached';
    return { ok: true, id: acct.id, source: 'cached', offline: true };
  }

  async function refreshQuota(accountId = 'active', { minIntervalMs = 0, force = false } = {}) {
    const now = nowFn();
    const isAll = accountId === 'all';
    const isActiveOnly = accountId === 'active';
    const effectiveMinMs = force ? 0 : Number(minIntervalMs) || 0;
    const lastAt = isAll ? lastRefreshAllAtMs : isActiveOnly ? lastRefreshActiveAtMs : 0;
    if ((isAll || isActiveOnly) && effectiveMinMs > 0 && lastAt > 0 && now - lastAt < effectiveMinMs) {
      return { ok: true, throttled: true, overview: getOverview() };
    }
    const liveEmail = await reconcileWithLiveIdentity({ force: true });
    const store = loadStore();
    const activeInfo = vault && vault.getCapability().supported ? vault.readActiveInfo() : { email: '' };
    const effectiveActiveEmail = normalizeCredEmail(liveEmail || activeInfo.email);
    const activeAccount = effectiveActiveEmail
      ? store.accounts.find((a) => normalizeCredEmail(a.email) === effectiveActiveEmail)
      : store.accounts.find((a) => a.id === store.activeId);
    const targets = isAll
      ? store.accounts.filter((a) => !a.disabled)
      : isActiveOnly
      ? activeAccount && !activeAccount.disabled ? [activeAccount] : []
      : store.accounts.filter((a) => a.id === accountId);

    const beforeSig = storeMaterialFingerprint(store);
    const results = [];
    for (const account of targets) {
      results.push(await refreshOneAccountQuota(store, account, {
        activeEmail: effectiveActiveEmail,
        allowRemote: !isAll && !isActiveOnly && force && !account.disabled,
        force
      }));
    }

    if (isAll) lastRefreshAllAtMs = nowFn();
    if (isActiveOnly) lastRefreshActiveAtMs = nowFn();
    if (!fs.existsSync(accountsPath) || storeMaterialFingerprint(store) !== beforeSig) {
      saveStore(store);
    }
    return { ok: true, results, overview: getOverview({ liveEmail }) };
  }

  async function switchAccount(accountId, { auto = false, relaunch = true } = {}) {
    const cap = vault ? vault.getCapability() : { supported: false, reason: 'vault unavailable' };
    if (!cap.supported) throw new Error(cap.reason || 'OS credential vault unsupported');

    const fromIdentity = await lsClient?.getUserIdentity?.({ force: false })?.catch(() => null);
    const fromLsKey = String(fromIdentity?.hubKey || fromIdentity?.hubPid || '');
    const store = loadStore();
    const target = store.accounts.find((a) => a.id === accountId);
    if (!target) throw new Error('Account not found');
    if (target.disabled) throw new Error('Account is disabled');
    if (target.quarantined) throw new Error('Account credential is quarantined. Sign in again to replace it.');

    const ts = nowFn();
    if (auto && ts - store.lastAutoSwitchAtMs < AUTO_SWITCH_COOLDOWN_MS) {
      throw new Error('Auto-switch cooldown active');
    }

    const current = store.accounts.find((a) => a.id === store.activeId);
    const hasPending = Boolean(sanitizePendingSwitch(store.pendingSwitch, ts));
    if (current && current.id !== target.id && !hasPending && !current.quarantined) {
      const backup = vault.saveActiveTo(current.id, { expectedEmail: current.email });
      if (backup.ok) {
        current.hasCredential = true;
        current.credHash = backup.hash;
        current.refreshHash = backup.refreshHash || '';
      }
    }

    const savedInfo = typeof vault.readSavedInfo === 'function' ? vault.readSavedInfo(target.id) : null;
    if (savedInfo && savedInfo.exists) {
      if (savedInfo.emailConflict) {
        quarantineAccountCredential(target, savedInfo);
        saveStore(store);
        throw new Error('Account credential is quarantined. Sign in again to replace it.');
      }
      if (savedInfo.email && normalizeCredEmail(savedInfo.email) !== normalizeCredEmail(target.email)) {
        target.hasCredential = false;
        saveStore(store);
        throw new Error(`Saved credential belongs to ${savedInfo.email}, not ${target.email}`);
      }
      if (current && current.id !== target.id && hashesCollide(current.credHash, current.refreshHash, savedInfo.hash, savedInfo.refreshHash)) {
        target.hasCredential = false;
        saveStore(store);
        throw new Error('Saved credential duplicates active account; please re-add target account');
      }
    }

    if (typeof onBeforeCredentialSwitch === 'function') {
      try {
        await onBeforeCredentialSwitch({ reason: 'switch', targetId: target.id, targetEmail: target.email });
      } catch {}
    }

    const restored = vault.restoreToActive(target.id, { expectedEmail: target.email });
    if (!restored.ok) {
      if (restored.mismatch || restored.missing) {
        target.hasCredential = false;
        saveStore(store);
      }
      throw new Error(restored.error || 'Failed to restore target credential');
    }

    target.hasCredential = true;
    target.credHash = restored.hash;
    target.refreshHash = restored.refreshHash || savedInfo?.refreshHash || '';
    target.lastUsedAtMs = ts;
    target.updatedAt = ts;
    const ensuredDevice = ensureAccountDeviceProfile(store, target, { preferCaptureIfUnique: false });
    if (ensuredDevice.created) {
      log(`[Device] Auto-generated isolated fingerprint for ${target.email}`);
    }
    const preSwitchDevice = readHostDeviceState();
    const switchDiskMismatch = !profilesMatchHost(ensuredDevice.profile, preSwitchDevice.snapshot);
    const deviceWriteRes = writeProfileToHostSafe(ensuredDevice.profile);
    const switchHubKey = fromLsKey || (await resolveLiveHubKey());
    const switchPending = deviceWriteRes?.ok
      ? markDeviceWritePendingRestart(ensuredDevice.profile, {
          hadDiskMismatch: switchDiskMismatch,
          writtenHubKey: switchHubKey,
          store
        })
      : null;
    store.activeId = target.id;
    store.pendingSwitch = {
      targetId: target.id,
      targetEmail: normalizeCredEmail(target.email),
      atMs: ts,
      fromLsKey,
      restoredHash: target.credHash,
      restoredRefreshHash: target.refreshHash
    };
    store.lastSwitchMismatch = null;
    if (auto) store.lastAutoSwitchAtMs = ts;
    saveStore(store);
    appendTimeline(target.email, ts);

    // Sync Desktop state.vscdb & CLI credentials if OAuth fields are present
    const parsedCred = parseOAuthTokenPayload(restored.raw);
    let syncRes = null;
    if (parsedCred && (parsedCred.accessToken || parsedCred.refreshToken)) {
      syncRes = syncDesktopAndCliCredentials({
        accessToken: parsedCred.accessToken,
        refreshToken: parsedCred.refreshToken,
        expirySeconds: parsedCred.expiryDate ? Math.floor(parsedCred.expiryDate / 1000) : null,
        idToken: parsedCred.idToken,
        email: target.email,
        getDatabaseSync
      });
    }

    const onboardingSync = target.hasCredential
      ? {
          email: normalizeCredEmail(target.email),
          isGcpTos: typeof target.isGcpTos === 'boolean' ? target.isGcpTos : null
        }
      : null;

    const vaultVerify = target.hasCredential
      ? {
          accountId: target.id,
          expectedEmail: normalizeCredEmail(target.email),
          userDir
        }
      : null;

    let relaunched = false;
    let manualRestartRequired = false;
    let relaunchError = '';
    if (relaunch && typeof relaunchHost === 'function') {
      try {
        const rRes = await relaunchHost({
          force: true,
          onboardingSync,
          vaultVerify,
          deviceProfile: ensuredDevice.profile
        });
        if (rRes && rRes.ok === false) {
          manualRestartRequired = true;
          relaunchError = rRes.reason || rRes.error || 'Relaunch skipped';
        } else {
          relaunched = true;
        }
      } catch (err) {
        manualRestartRequired = true;
        relaunchError = err?.message || String(err || 'Relaunch failed');
      }
    } else if (relaunch) {
      manualRestartRequired = true;
    } else if (onboardingSync) {
      syncOnboardingStorageFile(onboardingSync);
    }

    return {
      ok: true,
      account: target,
      auto,
      relaunched,
      manualRestartRequired,
      relaunchError,
      syncRes,
      deviceProfileApplied: Boolean(deviceWriteRes?.ok),
      restartRequired: Boolean(switchPending),
      overview: getOverview()
    };
  }

  async function startOAuthAddAccount() {
    const cap = vault ? vault.getCapability() : { supported: false, reason: 'vault unavailable' };
    if (!cap.supported) throw new Error(cap.reason || 'OS credential vault unsupported');
    if (oauthInProgress) throw new Error('OAuth login already in progress');
    oauthInProgress = true;
    try {
      const res = await startLoopbackOAuthFlow({
        pairs: oauthPairs,
        openUrl: openExternalUrl,
        fetchImpl
      });
      if (!res.email) throw new Error('Could not determine Google account email');
      const store = loadStore();
      const existing = store.accounts.find((a) => normalizeCredEmail(a.email) === res.email);
      const meta = extractCredentialMeta(res.credJson);
      validateReplacementCredential(existing, { ...meta, hash: shortCredentialHash(res.credJson) });
      const id = existing?.id || `acc_${crypto.createHash('sha1').update(res.email).digest('hex').slice(0, 10)}`;
      const saved = vault.writeSavedRaw(id, res.credJson, { expectedEmail: res.email });
      if (!saved.ok) throw new Error(saved.error || 'Failed to store credential');

      const acct = upsertAccountRecord(store, {
        email: res.email,
        credHash: saved.hash,
        refreshHash: saved.refreshHash || meta.refreshHash,
        hasCredential: true,
        quotaSource: 'cached'
      });
      if (existing?.quarantined) unquarantineAccount(acct);
      if (store.lastSwitchMismatch?.expectedEmail === res.email) store.lastSwitchMismatch = null;
      ensureAccountDeviceProfile(store, acct, { preferCaptureIfUnique: false });
      saveStore(store);
      return { ok: true, account: acct, overview: getOverview() };
    } finally {
      oauthInProgress = false;
    }
  }

  async function prepareNativeLoginAdd({ relaunch = true } = {}) {
    const cap = vault ? vault.getCapability() : { supported: false, reason: 'vault unavailable' };
    if (!cap.supported) throw new Error(cap.reason || 'OS credential vault unsupported');

    if (typeof onBeforeCredentialSwitch === 'function') {
      try {
        await onBeforeCredentialSwitch({ reason: 'prepare_native_add' });
      } catch {}
    }

    const store = loadStore();
    const activeInfo = vault.readActiveInfo();
    const owner = store.accounts.find((a) => normalizeCredEmail(a.email) === activeInfo.email);
    if (activeInfo.exists && activeInfo.email && !activeInfo.emailConflict && !owner?.quarantined) {
      const targetId = owner?.id || `acc_${crypto.createHash('sha1').update(activeInfo.email).digest('hex').slice(0, 10)}`;
      const backup = vault.saveActiveTo(targetId, { expectedEmail: activeInfo.email });
      if (backup.ok) {
        const prevAcct = upsertAccountRecord(store, {
          email: activeInfo.email,
          credHash: backup.hash,
          refreshHash: backup.refreshHash || activeInfo.refreshHash,
          hasCredential: true
        });
        ensureAccountDeviceProfile(store, prevAcct, { preferCaptureIfUnique: true });
      }
    }

    // Prepare a clean isolated fingerprint for the upcoming native login session so the new
    // account never inherits the previous account's device identifiers.
    const freshNativeProfile = generateDeviceProfile();
    ensureGlobalDeviceBaseline(freshNativeProfile);
    writeProfileToHostSafe(freshNativeProfile);

    if (typeof vault.clearActiveSystemCredential === 'function') {
      vault.clearActiveSystemCredential();
    }
    clearDesktopOAuthState({ getDatabaseSync });
    store.activeId = '';
    store.pendingSwitch = null;
    store.pendingNativeLogin = true;
    saveStore(store);

    let relaunched = false;
    let relaunchError = '';
    if (relaunch && typeof relaunchHost === 'function') {
      try {
        await relaunchHost({ deviceProfile: freshNativeProfile });
        relaunched = true;
      } catch (err) {
        relaunchError = err?.message || String(err || 'Relaunch failed');
      }
    }
    return { ok: true, pendingNativeLogin: true, relaunched, relaunchError, overview: getOverview() };
  }

  let autoSwitchCheckInFlight = false;

  async function observeLiveStatus({ identity = null, quota = null } = {}) {
    const store = loadStore();
    const now = nowFn();
    let changed = false;
    const liveHubKey = String(identity?.hubKey || identity?.hubPid || '');
    if (liveHubKey) {
      lastObservedHubKey = liveHubKey;
      if (store.deviceRestartPending && store.deviceRestartPending.writtenHubKey !== liveHubKey) {
        // A different language-server hub means the host restarted and now reads the new files.
        store.deviceRestartPending = null;
        saveStore(store);
        changed = true;
      }
    }
    const activeInfo = vault && vault.getCapability().supported ? vault.readActiveInfo() : { email: '', hash: '' };
    const email = normalizeCredEmail(identity?.email || activeInfo.email);
    if (!email) return { ok: true, skipped: true, changed };

    const pending = sanitizePendingSwitch(store.pendingSwitch, now);
    if (pending) {
      if (!normalizeCredEmail(identity?.email)) {
        return { ok: true, skipped: true, changed: false, pendingSwitch: pending };
      }
      const result = evaluatePendingSwitch(store, {
        liveEmail: email, liveLsKey: String(identity?.hubKey || identity?.hubPid || ''), now, activeInfo
      });
      if (result === 'waiting') return { ok: true, skipped: true, changed: false, pendingSwitch: pending };
      saveStore(store);
      if (result === 'mismatch') {
        return { ok: true, skipped: true, changed: true, switchMismatch: store.lastSwitchMismatch, overview: getOverview({ liveEmail: email }) };
      }
      changed = true;
    }

    const quotaEmail = normalizeCredEmail(quota?.accountEmail);
    if (quotaEmail && quotaEmail !== email) quota = null;
    appendTimeline(email);
    if (quota && quota.ok) {
      recordQuotaSamples(email, quota);
    }

    let acct = store.accounts.find((a) => normalizeCredEmail(a.email) === email);
    if (store.pendingNativeLogin && activeInfo.exists && activeInfo.email === email) {
      try {
        await captureCurrentAccount();
        const reloaded = loadStore();
        reloaded.pendingNativeLogin = false;
        saveStore(reloaded);
        acct = reloaded.accounts.find((a) => normalizeCredEmail(a.email) === email) || acct;
        log(`[Accounts] Auto-captured newly signed-in account: ${email}`);
      } catch {}
    } else if (acct) {
      let dirty = false;
      const prevActiveId = store.activeId;
      if (store.activeId !== acct.id) {
        store.activeId = acct.id;
        dirty = true;
      }
      const ob = readOnboardingState();
      if (ob && ob.email === email) {
        if (!acct.onboardingAccepted) {
          acct.onboardingAccepted = true;
          dirty = true;
        }
        if (typeof ob.isGcpTos === 'boolean' && acct.isGcpTos !== ob.isGcpTos) {
          acct.isGcpTos = ob.isGcpTos;
          dirty = true;
        }
      }
      if (quota && quota.ok) {
        acct.lastQuota = preserveUnexpiredQuotaWindows(quota, acct.lastQuota, now);
        acct.quotaSource = 'local-ls';
        acct.onboardingAccepted = true;
        if (quota.planName) acct.planName = quota.planName;
        acct.lastUsedAtMs = now;
        acct.updatedAt = now;
        if (isLiveHealthyQuota(quota)) clearRemoteHalt(acct);
        dirty = true;
      }
      if (dirty) {
        saveStore(store);
        changed = true;
      }
      if (prevActiveId && prevActiveId !== acct.id && typeof onActiveAccountChanged === 'function') {
        try {
          onActiveAccountChanged({ fromId: prevActiveId, toId: acct.id, email });
        } catch {}
      }
    }

    // Check auto-switch threshold
    const as = store.autoSwitch;
    if (!autoSwitchCheckInFlight && as.enabled && quota?.ok && nowFn() - store.lastAutoSwitchAtMs >= AUTO_SWITCH_COOLDOWN_MS) {
      const curPct = pickGroupQuotaPct(quota, as.pool, as.window);
      if (curPct !== null && curPct <= as.thresholdPct) {
        const candidates = store.accounts
          .filter((a) => a.id !== acct?.id && !a.disabled && a.hasCredential)
          .map((a) => ({ account: a, pct: pickGroupQuotaPct(a.lastQuota, as.pool, as.window) ?? -1 }))
          .filter((x) => x.pct > as.thresholdPct)
          .sort((a, b) => b.pct - a.pct);

        if (candidates.length > 0) {
          const best = candidates[0].account;
          autoSwitchCheckInFlight = true;
          try {
            let confirmedPct = curPct;
            if (typeof lsClient?.getQuotaStatus === 'function') {
              const checkStartedAt = nowFn();
              const fresh = await lsClient.getQuotaStatus({ force: true });
              const latest = loadStore();
              const active = latest.accounts.find((account) => account.id === latest.activeId);
              const activeEmail = normalizeCredEmail(vault?.readActiveInfo?.()?.email);
              const freshEmail = normalizeCredEmail(fresh?.accountEmail);
              const asChanged = Object.keys(as).some((key) => as[key] !== latest.autoSwitch[key]);
              const target = latest.accounts.find((account) => account.id === best.id);
              const targetPct = pickGroupQuotaPct(target?.lastQuota, as.pool, as.window);
              if (!fresh?.ok || (Number.isFinite(fresh.fetchedAt) && fresh.fetchedAt < checkStartedAt) ||
                  (freshEmail && freshEmail !== email) || (activeEmail && activeEmail !== email) ||
                  latest.activeId !== store.activeId || latest.pendingSwitch || asChanged ||
                  !target?.hasCredential || target.disabled || targetPct === null || targetPct <= as.thresholdPct) {
                return { ok: true, autoSwitched: false, changed, overview: changed ? getOverview() : null };
              }
              confirmedPct = pickGroupQuotaPct(fresh, as.pool, as.window);
              if (active && normalizeCredEmail(active.email) === email) {
                active.lastQuota = preserveUnexpiredQuotaWindows(fresh, active.lastQuota, nowFn());
                active.quotaSource = 'local-ls';
                if (isLiveHealthyQuota(fresh)) clearRemoteHalt(active);
                active.updatedAt = nowFn();
                if (fresh.planName) active.planName = fresh.planName;
                saveStore(latest);
                changed = true;
              }
              if (confirmedPct === null || confirmedPct > as.thresholdPct) {
                return { ok: true, autoSwitched: false, changed, overview: changed ? getOverview({ liveEmail: email }) : null };
              }
            }
            const switched = await switchAccount(best.id, { auto: true, relaunch: as.autoRelaunch });
            lastAutoSwitchNotice = {
              id: `sw_${nowFn()}`,
              fromEmail: email,
              toEmail: best.email,
              reasonPct: confirmedPct,
              atMs: nowFn()
            };
            log(`[Accounts] Auto-switched ${email} (${confirmedPct}%) -> ${best.email}`);
            return { ok: true, autoSwitched: true, changed: true, notice: lastAutoSwitchNotice, ...switched };
          } catch (err) {
            log(`[Accounts] Auto-switch failed: ${err?.message || err}`);
          } finally {
            autoSwitchCheckInFlight = false;
          }
        }
      }
    }
    return { ok: true, autoSwitched: false, changed, overview: changed ? getOverview({ liveEmail: email }) : null };
  }

  async function dispatchAction(payload = {}) {
    const act = String(payload?.action || '').trim();
    switch (act) {
      case 'get_overview': {
        const liveEmail = await reconcileWithLiveIdentity({ force: Boolean(payload.force) });
        return getOverview({ liveEmail });
      }
      case 'capture_current':
        return await captureCurrentAccount({ alias: payload.alias || '' });
      case 'start_oauth_add':
        return await startOAuthAddAccount();
      case 'prepare_native_add':
        return await prepareNativeLoginAdd({ relaunch: payload.relaunch !== false });
      case 'refresh_quota':
        return await refreshQuota(payload.accountId || 'active', {
          minIntervalMs: Number(payload.minIntervalMs) || 0,
          force: Boolean(payload.force)
        });
      case 'open_external_url': {
        if (!isTrustedGoogleSupportUrl(payload.url)) return { ok: false, error: 'Unsupported external URL' };
        if (typeof openExternalUrl !== 'function') return { ok: false, error: 'External URL opener unavailable' };
        await openExternalUrl(payload.url);
        return { ok: true };
      }
      case 'switch_account':
        return await switchAccount(payload.accountId, {
          auto: false,
          relaunch: payload.relaunch !== false
        });
      case 'update_meta': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        if (typeof payload.alias === 'string') acct.alias = payload.alias.trim().slice(0, 40);
        if (typeof payload.disabled === 'boolean') acct.disabled = payload.disabled;
        acct.updatedAt = nowFn();
        saveStore(store);
        return { ok: true, account: acct, overview: getOverview() };
      }
      case 'remove_account': {
        const store = loadStore();
        const idx = store.accounts.findIndex((a) => a.id === payload.accountId);
        if (idx === -1) throw new Error('Account not found');
        const [removed] = store.accounts.splice(idx, 1);
        if (store.activeId === removed.id) store.activeId = '';
        saveStore(store);
        if (vault) {
          try {
            vault.deleteSaved(removed.id);
          } catch {}
        }
        return { ok: true, removedId: removed.id, overview: getOverview() };
      }
      case 'update_auto_switch': {
        const store = loadStore();
        store.autoSwitch = normalizeAutoSwitch({ ...store.autoSwitch, ...(payload.config || {}) });
        saveStore(store);
        return { ok: true, overview: getOverview() };
      }
      case 'set_privacy_mask': {
        const store = loadStore();
        store.privacyMask = Boolean(payload.enabled);
        saveStore(store);
        return { ok: true, overview: getOverview() };
      }
      case 'ack_notice':
        lastAutoSwitchNotice = null;
        return { ok: true, overview: getOverview() };
      case 'get_device_profiles': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        const hostState = readHostDeviceState();
        const { storagePath, currentStorage } = hostState;
        const baselineMode = hostState.hostMode === 'hybrid' ? 'v2' : hostState.hostMode;
        const baseline = loadGlobalOriginalProfile(userDir, { mode: baselineMode });
        const boundProfile = normalizeDeviceProfile(acct.deviceProfile);
        const pending = sanitizeDeviceRestartPending(store.deviceRestartPending);
        const isApplied = Boolean(boundProfile && profilesMatchHost(boundProfile, hostState.snapshot));
        const restartRequired = Boolean(
          acct.id === store.activeId &&
            isApplied &&
            pending &&
            pending.profileKey === deviceProfileKey(boundProfile) &&
            (!lastObservedHubKey || lastObservedHubKey === pending.writtenHubKey)
        );
        return {
          ok: true,
          accountId: acct.id,
          email: acct.email,
          storagePath: storagePath || '',
          folderPath: hostState.folderPath || '',
          hostMode: hostState.hostMode,
          targetFiles: hostState.targetFiles,
          currentStorage,
          boundProfile,
          history: sanitizeDeviceHistory(acct.deviceHistory),
          baseline,
          isApplied,
          restartRequired
        };
      }
      case 'preview_device_profile':
        return { ok: true, profile: generateDeviceProfile() };
      case 'bind_device_profile': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        const mode = String(payload.mode || 'generate').trim().toLowerCase();
        let nextProfile = null;
        let label = String(payload.label || '').trim();
        if (mode === 'capture') {
          const { currentStorage } = readHostDeviceState();
          if (!currentStorage) throw new Error('No device fingerprint found in current storage.json');
          nextProfile = currentStorage;
          if (!label) label = 'captured';
        } else if (mode === 'custom' || payload.profile) {
          nextProfile = normalizeDeviceProfile(payload.profile);
          if (!nextProfile) throw new Error('Invalid device profile payload');
          if (!label) label = 'generated';
        } else if (mode === 'generate') {
          nextProfile = generateDeviceProfile();
          if (!label) label = 'generated';
        } else {
          throw new Error(`Unsupported bind mode: ${mode}`);
        }
        ensureGlobalDeviceBaseline(nextProfile);
        const bound = applyDeviceProfileRecord(acct, nextProfile, { label, addToHistory: true });
        const shouldApply = Boolean(payload.applyNow) || acct.id === store.activeId;
        const preBindDevice = shouldApply ? readHostDeviceState() : null;
        const bindDiskMismatch = shouldApply ? !profilesMatchHost(bound, preBindDevice.snapshot) : false;
        saveStore(store);

        let applied = false;
        let applyError = '';
        let bindPending = null;
        if (shouldApply) {
          const wr = writeProfileToHostSafe(bound, { backup: true });
          applied = Boolean(wr.ok);
          if (!wr.ok) applyError = wr.error || 'Failed to write storage.json';
          else {
            bindPending = markDeviceWritePendingRestart(bound, {
              hadDiskMismatch: bindDiskMismatch,
              writtenHubKey: await resolveLiveHubKey()
            });
          }
        }
        return {
          ok: true,
          accountId: acct.id,
          profile: bound,
          applied,
          applyError,
          restartRequired: Boolean(bindPending),
          overview: getOverview()
        };
      }
      case 'apply_device_profile': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        const bound = normalizeDeviceProfile(acct.deviceProfile);
        if (!bound) throw new Error('Account has no bound device profile');
        ensureGlobalDeviceBaseline(bound);
        const preApplyDevice = readHostDeviceState();
        const applyDiskMismatch = !profilesMatchHost(bound, preApplyDevice.snapshot);
        const wr = writeProfileToHostSafe(bound, { backup: true });
        if (!wr.ok) throw new Error(wr.error || 'Failed to apply device profile');
        const applyPending = markDeviceWritePendingRestart(bound, {
          hadDiskMismatch: applyDiskMismatch,
          writtenHubKey: await resolveLiveHubKey(),
          store
        });
        acct.updatedAt = nowFn();
        saveStore(store);
        return {
          ok: true,
          accountId: acct.id,
          profile: bound,
          storagePath: wr.primaryPath || '',
          restartRequired: Boolean(applyPending),
          overview: getOverview()
        };
      }
      case 'restore_device_version': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        const versionId = String(payload.versionId || '').trim();
        if (!versionId) throw new Error('versionId is required');
        let targetProfile = null;
        if (versionId === 'baseline') {
          const hostState = readHostDeviceState();
          const baselineMode = hostState.hostMode === 'hybrid' ? 'v2' : hostState.hostMode;
          targetProfile = loadGlobalOriginalProfile(userDir, { mode: baselineMode });
          if (!targetProfile) throw new Error('Global original device baseline not found');
        } else {
          const hit = sanitizeDeviceHistory(acct.deviceHistory).find((h) => h.id === versionId);
          if (!hit) throw new Error('Device profile version not found');
          targetProfile = hit.profile;
        }
        acct.deviceProfile = targetProfile;
        acct.deviceHistory = sanitizeDeviceHistory(acct.deviceHistory).map((h) => ({
          ...h,
          isCurrent: versionId !== 'baseline' && h.id === versionId
        }));
        acct.updatedAt = nowFn();
        saveStore(store);

        let applied = false;
        let applyError = '';
        let restorePending = null;
        if (Boolean(payload.applyNow) || acct.id === store.activeId) {
          const preRestoreDevice = readHostDeviceState();
          const restoreDiskMismatch = !profilesMatchHost(targetProfile, preRestoreDevice.snapshot);
          const wr = writeProfileToHostSafe(targetProfile, { backup: true });
          applied = Boolean(wr.ok);
          if (!wr.ok) applyError = wr.error || 'Failed to write storage.json';
          else {
            restorePending = markDeviceWritePendingRestart(targetProfile, {
              hadDiskMismatch: restoreDiskMismatch,
              writtenHubKey: await resolveLiveHubKey()
            });
          }
        }
        return {
          ok: true,
          accountId: acct.id,
          profile: targetProfile,
          applied,
          applyError,
          restartRequired: Boolean(restorePending),
          overview: getOverview()
        };
      }
      case 'delete_device_version': {
        const store = loadStore();
        const acct = store.accounts.find((a) => a.id === payload.accountId);
        if (!acct) throw new Error('Account not found');
        const versionId = String(payload.versionId || '').trim();
        if (!versionId || versionId === 'baseline') {
          throw new Error('Original baseline profile cannot be deleted');
        }
        const history = sanitizeDeviceHistory(acct.deviceHistory);
        const target = history.find((h) => h.id === versionId);
        if (!target) throw new Error('Historical device profile not found');
        if (target.isCurrent) throw new Error('Currently bound profile cannot be deleted');
        acct.deviceHistory = history.filter((h) => h.id !== versionId);
        acct.updatedAt = nowFn();
        saveStore(store);
        return { ok: true, accountId: acct.id, deletedId: versionId, overview: getOverview() };
      }
      case 'open_device_folder': {
        const { folderPath, storagePath } = readHostDeviceState();
        const dirPath = folderPath || (storagePath ? path.dirname(storagePath) : '');
        if (!dirPath) return { ok: false, error: 'storage_json_not_found' };
        try {
          fs.mkdirSync(dirPath, { recursive: true });
        } catch {}
        if (typeof openDeviceFolder !== 'function') {
          return { ok: false, error: 'Folder opener unavailable', dirPath };
        }
        await openDeviceFolder(dirPath);
        return { ok: true, dirPath };
      }
      default:
        return { ok: false, error: `Unknown account action: ${act}` };
    }
  }

  return {
    getOverview,
    captureCurrentAccount,
    startOAuthAddAccount,
    prepareNativeLoginAdd,
    refreshQuota,
    switchAccount,
    observeLiveStatus,
    dispatchAction
  };
}
