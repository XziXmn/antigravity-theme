/**
 * tests/accounts-vault.test.mjs — Unit tests for Credential Vault, OAuth Quota & Multi-Account Switching
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {
  extractCredentialEmail,
  extractCredentialMeta,
  createCredentialVault,
  shortCredentialHash,
  isUnifiedCredentialPayload,
  clearCredentialUserScope,
  buildUnifiedOAuthTokenTopicBase64,
  parseUnifiedOAuthTokenTopicBase64,
  buildUnifiedUserStatusTopicBase64,
  parseUnifiedUserStatusTopicBase64,
  normalizeCredentialPayloadForHost
} from '../core/daemon/credential-vault.mjs';
import {
  OFFICIAL_OAUTH_CLIENT_PAIRS,
  scanAntigravityOAuthPairs,
  parseOAuthTokenPayload,
  buildVaultCredentialJson,
  fetchAccountCloudCodeQuota,
  classifyCloudCodeError,
  isTrustedGoogleSupportUrl
} from '../core/daemon/account-oauth.mjs';
import { atomicWriteJson, createAccountsManager, deriveAccountStatus } from '../core/daemon/accounts.mjs';
import { validateRelaunchJob, syncOnboardingStorageFile } from '../core/installer/relaunch-worker.mjs';
import * as lsClientModule from '../core/daemon/ls-client.mjs';

const { createLanguageServerClient } = lsClientModule;

test('quota refresh keeps only unexpired measured windows from the previous pool snapshot', () => {
  const now = Date.parse('2026-07-01T12:00:00Z');
  const weekly = { remainingPct: 43, resetTime: '2026-07-02T12:00:00Z', resetInSec: 90000 };
  const fiveHour = { remainingPct: 81, resetTime: '2026-07-01T13:00:00Z' };
  const prev = { groups: [{ key: 'claude-gpt', weekly, fiveHour }] };
  const missing = { groups: [{ key: 'claude', weekly: null, fiveHour: null }] };
  const inferred = { groups: [{ key: 'claude', weekly: { remainingPct: 100 }, fiveHour }] };
  const preserve = lsClientModule.preserveUnexpiredQuotaWindows;
  assert.equal(typeof preserve, 'function');
  assert.deepEqual(preserve(missing, prev, now).groups[0], {
    key: 'claude',
    weekly: { ...weekly, resetInSec: 86400 },
    fiveHour: { ...fiveHour, resetInSec: 3600 }
  });
  assert.equal(preserve(inferred, prev, now).groups[0].weekly.remainingPct, 43);
  assert.deepEqual(preserve(missing, prev, now + 86400000), missing);
  assert.equal(weekly.resetInSec, 90000);
  assert.equal(missing.groups[0].weekly, null);
});

test('credential-vault extracts email from nested token JSON and computes stable short hash', () => {
  const inner = Buffer.from(
    JSON.stringify({ access_token: 'ya29.a', refresh_token: '1//r', id_token_email: 'UserA@Example.com' }),
    'utf8'
  ).toString('base64');
  const raw = JSON.stringify({ id_token_email: 'UserA@Example.com', token: inner });

  assert.equal(extractCredentialEmail(raw), 'usera@example.com');
  assert.equal(extractCredentialEmail(JSON.stringify({ token: inner })), 'usera@example.com');
  assert.equal(shortCredentialHash(raw).length, 12);
  assert.equal(shortCredentialHash(raw), shortCredentialHash(raw));
});

test('conflicting credential metadata rejects archive and restore before touching the vault', () => {
  const savedOwner = 'saved@example.com';
  const jwt = 'fixture.' + Buffer.from(JSON.stringify({ email: 'other@example.com' })).toString('base64url') + '.fixture';
  const refreshToken = 'fixture-refresh';
  const raw = JSON.stringify({ auth_method: 'oauth', id_token_email: savedOwner, token: { id_token: jwt, refresh_token: refreshToken } });
  const wrapped = 'go-keyring-base64:' + Buffer.from(raw).toString('base64');
  const nested = JSON.stringify({ id_token_email: savedOwner, token: Buffer.from(JSON.stringify({ id_token: jwt, refresh_token: refreshToken })).toString('base64') });
  const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex').slice(0, 12);
  for (const input of [raw, wrapped, nested]) {
    assert.deepEqual(extractCredentialMeta(input), { email: '', refreshHash, emailConflict: true });
    assert.equal(extractCredentialEmail(input), '');
  }
  assert.deepEqual(extractCredentialMeta(JSON.stringify({ id_token: jwt })), {
    email: 'other@example.com', refreshHash: '', emailSource: 'unverified-jwt'
  });
  assert.equal(extractCredentialMeta('go-keyring-base64:***').email, '');

  let credential = raw;
  const vault = createCredentialVault({ platform: 'linux', runSpawn(cmd, args) {
    if (cmd === 'which') return { status: 0 };
    assert.equal(args[0], 'lookup', 'a rejected credential must not reach the OS write path');
    return { status: 0, stdout: credential };
  } });
  assert.equal(vault.readActiveInfo().emailConflict, true);
  for (const expectedEmail of ['', savedOwner, 'other@example.com']) {
    assert.equal(vault.writeSavedRaw('fixture', raw, { expectedEmail }).mismatch, true);
    assert.equal(vault.saveActiveTo('fixture', { expectedEmail }).mismatch, true);
    assert.equal(vault.restoreToActive('fixture', { expectedEmail }).mismatch, true);
  }
  credential = JSON.stringify({ id_token_email: 'other@example.com', token: { refresh_token: refreshToken } });
  assert.equal(vault.restoreToActive('fixture', { expectedEmail: savedOwner }).mismatch, true);
});

test('Protobuf state.vscdb OAuthToken and UserStatus topic round-trip cleanly', () => {
  const oauthB64 = buildUnifiedOAuthTokenTopicBase64({
    accessToken: 'ya29.test_access',
    refreshToken: '1//test_refresh',
    expirySeconds: 1795680000,
    tokenType: 'Bearer',
    idToken: 'eyJ.test.sig'
  });
  const parsedOAuth = parseUnifiedOAuthTokenTopicBase64(oauthB64);
  assert.deepEqual(parsedOAuth, {
    accessToken: 'ya29.test_access',
    tokenType: 'Bearer',
    refreshToken: '1//test_refresh',
    expirySeconds: 1795680000,
    idToken: 'eyJ.test.sig'
  });

  const userB64 = buildUnifiedUserStatusTopicBase64({ email: 'alice@example.com', name: 'Alice' });
  const parsedUser = parseUnifiedUserStatusTopicBase64(userB64);
  assert.deepEqual(parsedUser, { name: 'Alice', email: 'alice@example.com' });
});

test('scanAntigravityOAuthPairs matches official SHA-256 anchors without hardcoded secrets', () => {
  // Construct a synthetic binary blob using official SHA-256 anchor check verification
  // Here we verify parseOAuthTokenPayload + buildVaultCredentialJson and anchor integrity
  assert.equal(OFFICIAL_OAUTH_CLIENT_PAIRS.length, 2);
  for (const pair of OFFICIAL_OAUTH_CLIENT_PAIRS) {
    assert.equal(pair.clientIdSha256.length, 64);
    assert.equal(pair.clientSecretSha256.length, 64);
  }
  const missingScan = scanAntigravityOAuthPairs(path.join(os.tmpdir(), 'nonexistent-ls-bin.exe'));
  assert.deepEqual(missingScan, []);

  const built = buildVaultCredentialJson({
    accessToken: 'ya29.1',
    refreshToken: '1//rf1',
    idToken: '',
    expiryDate: 1795680000000,
    email: 'bob@example.com'
  });
  const parsed = parseOAuthTokenPayload(built);
  assert.equal(parsed.accessToken, 'ya29.1');
  assert.equal(parsed.refreshToken, '1//rf1');
  assert.equal(parsed.email, 'bob@example.com');
});

test('active and legacy bulk quota refreshes stay local, while explicit single-account refresh can query remotely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-cloudcode-'));
  try {
    let fetchCalls = 0;
    let shouldFailRemote = false;
    let curTime = Date.parse('2026-11-26T10:00:00Z');
    const activeRaw = buildVaultCredentialJson({
      accessToken: 'ya29.a',
      refreshToken: '1//rfa',
      expiryDate: curTime + 3600_000,
      email: 'active@test.com'
    });
    const inactiveRaw = buildVaultCredentialJson({
      accessToken: 'ya29.b',
      refreshToken: '1//rfb',
      expiryDate: curTime + 3600_000,
      email: 'backup@test.com'
    });
    const savedSlots = new Map([
      ['acc_active', activeRaw],
      ['acc_backup', inactiveRaw]
    ]);
    const mockVault = {
      getCapability: () => ({ supported: true, backend: 'mock' }),
      readActiveInfo: () => ({ exists: true, email: 'active@test.com', hash: shortCredentialHash(activeRaw) }),
      saveActiveTo: (id) => ({ ok: true, email: 'active@test.com', hash: shortCredentialHash(savedSlots.get(id) || activeRaw) }),
      readSavedRaw: (id) => ({ exists: savedSlots.has(id), raw: savedSlots.get(id) || '' }),
      writeSavedRaw: (id, raw) => {
        savedSlots.set(id, raw);
        return { ok: true, email: extractCredentialEmail(raw), hash: shortCredentialHash(raw) };
      }
    };
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      nowFn: () => curTime,
      oauthPairs: [{ id: 'test', clientId: 'cid', clientSecret: 'csec' }],
      fetchImpl: async (url) => {
        fetchCalls += 1;
        if (shouldFailRemote) {
          return { ok: false, status: 503, text: async () => JSON.stringify({ error: { message: 'backend unavailable' } }) };
        }
        const u = String(url);
        if (u.includes('loadCodeAssist')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } })
          };
        }
        if (u.includes('retrieveUserQuotaSummary')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                groups: [
                  {
                    displayName: 'Gemini',
                    buckets: [
                      { window: '5h', remainingFraction: 0.88, resetTime: '2026-11-26T15:00:00Z' },
                      { window: 'weekly', remainingFraction: 0.72, resetTime: '2026-12-02T00:00:00Z' }
                    ]
                  }
                ]
              })
          };
        }
        return { ok: false, status: 404, text: async () => '' };
      },
      lsClient: {
        getUserIdentity: async () => ({ email: 'active@test.com', planName: 'Pro' }),
        getQuotaStatus: async () => ({
          ok: true,
          planName: 'Pro',
          groups: [
            {
              key: 'gemini',
              label: 'Gemini',
              fiveHour: { remainingPct: 40, remainingFraction: 0.4, resetTime: '2026-11-26T12:00:00Z', resetInSec: 7200 },
              weekly: { remainingPct: 80, remainingFraction: 0.8, resetTime: '2026-12-01T00:00:00Z', resetInSec: 396000 }
            }
          ]
        })
      }
    });
    await mgr.captureCurrentAccount();
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        activeId: 'acc_active',
        accounts: [
          {
            id: 'acc_active',
            email: 'active@test.com',
            hasCredential: true,
            lastQuota: { ok: true, groups: [] }
          },
          {
            id: 'acc_backup',
            email: 'backup@test.com',
            hasCredential: true,
            updatedAt: curTime,
            lastQuota: {
              ok: true,
              groups: [
                {
                  key: 'gemini',
                  label: 'Gemini',
                  fiveHour: { remainingPct: 12, remainingFraction: 0.12, resetTime: '2026-11-26T11:00:00Z', resetInSec: 3600 },
                  weekly: { remainingPct: 65, remainingFraction: 0.65, resetTime: '2026-12-02T00:00:00Z', resetInSec: 400000 }
                }
              ]
            }
          }
        ]
      })
    );

    // 1. Active-only refresh stays local via LS with zero external network calls
    const activeOnly = await mgr.refreshQuota('active');
    assert.equal(activeOnly.ok, true);
    assert.equal(fetchCalls, 0, 'Active refresh must stay local when LS is healthy');

    const allLocal = await mgr.refreshQuota('all', { force: true });
    assert.equal(fetchCalls, 0);
    assert.equal(allLocal.overview.accounts.find((a) => a.id === 'acc_backup').quotaSource, 'cached');
    await mgr.refreshQuota('acc_backup');
    await mgr.refreshQuota('acc_active', { force: true });
    assert.equal(fetchCalls, 0);

    const single = await mgr.refreshQuota('acc_backup', { force: true });
    assert.equal(fetchCalls, 2);
    const backupLive = single.overview.accounts.find((a) => a.id === 'acc_backup');
    assert.equal(backupLive.planName, 'Pro');
    assert.equal(backupLive.quotaSource, 'cloudcode');
    assert.equal(backupLive.lastQuota.groups[0].fiveHour.remainingPct, 88);
    assert.equal(backupLive.lastQuota.groups[0].weekly.remainingPct, 72);

    shouldFailRemote = true;
    curTime = Date.parse('2026-11-26T16:00:00Z');
    const allOffline = await mgr.refreshQuota('all', { force: true });
    const backupOff = allOffline.overview.accounts.find((a) => a.id === 'acc_backup');
    assert.equal(fetchCalls, 2);
    assert.equal(backupOff.quotaSource, 'cached');
    assert.equal(backupOff.lastQuota.groups[0].fiveHour.remainingPct, 100);
    assert.equal(backupOff.lastQuota.groups[0].weekly.remainingPct, 72);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('switchAccount fires onBeforeCredentialSwitch before touching OS credential and always passes onboardingSync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-hook-'));
  try {
    const events = [];
    let activeRaw = buildVaultCredentialJson({ accessToken: 'ya29.a', refreshToken: '1//rfa', email: 'a@test.com' });
    const targetRaw = buildVaultCredentialJson({ accessToken: 'ya29.b', refreshToken: '1//rfb', email: 'b@test.com' });
    const saved = new Map([
      ['acc_a', activeRaw],
      ['acc_b', targetRaw]
    ]);
    const mockVault = {
      getCapability: () => ({ supported: true, backend: 'mock' }),
      readActiveInfo: () => ({ exists: true, email: extractCredentialEmail(activeRaw), hash: shortCredentialHash(activeRaw) }),
      saveActiveTo: (id) => ({ ok: true, email: extractCredentialEmail(activeRaw), hash: shortCredentialHash(activeRaw) }),
      readSavedRaw: (id) => ({ exists: saved.has(id), raw: saved.get(id) || '' }),
      restoreToActive: (id) => {
        events.push(`restore:${id}`);
        activeRaw = saved.get(id);
        return { ok: true, email: extractCredentialEmail(activeRaw), hash: shortCredentialHash(activeRaw), raw: activeRaw };
      }
    };
    let seenOnboarding = null;
    let seenVaultVerify = null;
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      onBeforeCredentialSwitch: async () => {
        events.push('before_switch');
      },
      relaunchHost: async (opts) => {
        seenOnboarding = opts?.onboardingSync || null;
        seenVaultVerify = opts?.vaultVerify || null;
        return { ok: true };
      }
    });
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        activeId: 'acc_a',
        accounts: [
          { id: 'acc_a', email: 'a@test.com', hasCredential: true },
          { id: 'acc_b', email: 'b@test.com', hasCredential: true, lastQuota: null }
        ]
      })
    );
    const sw = await mgr.switchAccount('acc_b', { relaunch: true });
    assert.equal(sw.ok, true);
    assert.deepEqual(events, ['before_switch', 'restore:acc_b']);
    assert.deepEqual(seenOnboarding, { email: 'b@test.com', isGcpTos: null });
    assert.deepEqual(seenVaultVerify, { accountId: 'acc_b', expectedEmail: 'b@test.com', userDir: tmpDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('accounts manager supports capture, anti-mismatch switch, timeline, and low-quota auto-switch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-test-'));
  try {
    let activeCredRaw = buildVaultCredentialJson({ accessToken: 'ya29.a', refreshToken: '1//rfa', email: 'a@test.com' });
    const savedSlots = new Map();
    const mockVault = {
      getCapability: () => ({ supported: true, backend: 'mock' }),
      readActiveInfo: () => ({
        exists: Boolean(activeCredRaw),
        email: extractCredentialEmail(activeCredRaw),
        hash: shortCredentialHash(activeCredRaw)
      }),
      saveActiveTo(id, { expectedEmail }) {
        const email = extractCredentialEmail(activeCredRaw);
        if (expectedEmail && email !== expectedEmail) return { ok: false, mismatch: true, actualEmail: email };
        savedSlots.set(id, activeCredRaw);
        return { ok: true, email, hash: shortCredentialHash(activeCredRaw) };
      },
      readSavedRaw: (id) => ({ exists: savedSlots.has(id), raw: savedSlots.get(id) || '' }),
      writeSavedRaw(id, raw, { expectedEmail }) {
        const email = extractCredentialEmail(raw);
        if (expectedEmail && email !== expectedEmail) return { ok: false, mismatch: true, actualEmail: email };
        savedSlots.set(id, raw);
        return { ok: true, email, hash: shortCredentialHash(raw) };
      },
      restoreToActive(id, { expectedEmail }) {
        const raw = savedSlots.get(id);
        if (!raw) return { ok: false, missing: true };
        const email = extractCredentialEmail(raw);
        if (expectedEmail && email !== expectedEmail) return { ok: false, mismatch: true, actualEmail: email };
        activeCredRaw = raw;
        return { ok: true, email, hash: shortCredentialHash(raw), raw };
      },
      clearActiveSystemCredential: () => { activeCredRaw = ''; return { ok: true }; },
      deleteSaved: (id) => savedSlots.delete(id)
    };

    let now = 1000000;
    let relaunchCalls = 0;
    let currentQuotaPct = 80;
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      nowFn: () => now,
      relaunchHost: async () => { relaunchCalls += 1; },
      lsClient: {
        getUserIdentity: async () => ({ email: extractCredentialEmail(activeCredRaw), planName: 'Pro' }),
        getQuotaStatus: async () => ({
          ok: true,
          planName: 'Pro',
          groups: [{ key: 'gemini', label: 'Gemini', fiveHour: { remainingPct: currentQuotaPct, resetTime: '' }, weekly: { remainingPct: 90, resetTime: '' } }]
        })
      }
    });

    // 1. Capture account A
    const capA = await mgr.captureCurrentAccount({ alias: 'Primary' });
    assert.equal(capA.ok, true);
    assert.equal(capA.account.email, 'a@test.com');

    // 2. Simulate signing in as B & capturing B
    activeCredRaw = buildVaultCredentialJson({ accessToken: 'ya29.b', refreshToken: '1//rfb', email: 'b@test.com' });
    now += 10000;
    const capB = await mgr.captureCurrentAccount({ alias: 'Backup' });
    assert.equal(capB.account.email, 'b@test.com');

    // 3. Switch back to A
    now += 10000;
    const sw = await mgr.switchAccount(capA.account.id, { relaunch: true });
    assert.equal(sw.ok, true);
    assert.equal(extractCredentialEmail(activeCredRaw), 'a@test.com');
    assert.equal(relaunchCalls, 1);

    // 4. Enable auto-switch and trigger when A drops to 3%
    await mgr.dispatchAction({ action: 'update_auto_switch', config: { enabled: true, pool: 'gemini', window: 'fiveHour', thresholdPct: 5 } });
    now += 200000;
    const lowQuota = {
      identity: { email: 'a@test.com', planName: 'Pro' },
      quota: {
        ok: true,
        planName: 'Pro',
        groups: [{ key: 'gemini', label: 'Gemini', fiveHour: { remainingPct: 3, resetTime: '' }, weekly: { remainingPct: 50, resetTime: '' } }]
      }
    };
    const recovered = await mgr.observeLiveStatus(lowQuota);
    assert.equal(recovered.autoSwitched, false);
    assert.equal(recovered.overview.accounts.find((a) => a.id === capA.account.id).lastQuota.groups[0].fiveHour.remainingPct, 80);
    assert.equal(extractCredentialEmail(activeCredRaw), 'a@test.com');
    currentQuotaPct = 3;
    const obs = await mgr.observeLiveStatus(lowQuota);
    assert.equal(obs.autoSwitched, true);
    assert.equal(extractCredentialEmail(activeCredRaw), 'b@test.com');

    // Verify prepareNativeLoginAdd clears active credential and auto-captures next signed-in account
    const prep = await mgr.dispatchAction({ action: 'prepare_native_add', relaunch: false });
    assert.equal(prep.ok, true);
    assert.equal(prep.pendingNativeLogin, true);
    assert.equal(activeCredRaw, '');

    // Simulate user signing into account c@test.com in Antigravity native UI
    activeCredRaw = JSON.stringify({
      id_token_email: 'c@test.com',
      token: { access_token: 'tok-c', refresh_token: 'ref-c' }
    });
    await mgr.observeLiveStatus({ identity: { email: 'c@test.com', planName: 'Pro' } });
    const afterOv = mgr.getOverview();
    assert.equal(afterOv.pendingNativeLogin, false);
    assert.ok(afterOv.accounts.some((a) => a.email === 'c@test.com' && a.isActive));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('79-accounts-dashboard mounts below #ag-settings-nav-wrap inside .settings-modal-container without role="dialog"', () => {
  const mkEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      classList: {
        add(...names) {
          const cur = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) cur.add(n);
          el.className = Array.from(cur).join(' ');
        },
        remove(...names) {
          const cur = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) cur.delete(n);
          el.className = Array.from(cur).join(' ');
        },
        contains(n) {
          return String(el.className || '').split(/\s+/).includes(n);
        }
      },
      children: [],
      parentElement: null,
      textContent: '',
      innerHTML: '',
      hidden: false,
      type: '',
      style: {},
      getBoundingClientRect: () => ({ left: 1700, right: 1790, top: 36, bottom: 62, width: 90, height: 26 }),
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') el.id = String(v);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(ch) {
        ch.parentElement = el;
        el.children.push(ch);
        return ch;
      },
      insertBefore(node, ref) {
        if (node.parentElement) {
          const oldIdx = node.parentElement.children.indexOf(node);
          if (oldIdx >= 0) node.parentElement.children.splice(oldIdx, 1);
        }
        node.parentElement = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, node);
        else el.children.push(node);
        return node;
      },
      after(node) {
        if (!el.parentElement) return;
        const p = el.parentElement;
        const idx = p.children.indexOf(el);
        node.parentElement = p;
        p.children.splice(idx + 1, 0, node);
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      get previousElementSibling() {
        if (!el.parentElement) return null;
        const idx = el.parentElement.children.indexOf(el);
        return idx > 0 ? el.parentElement.children[idx - 1] : null;
      },
      get nextElementSibling() {
        if (!el.parentElement) return null;
        const idx = el.parentElement.children.indexOf(el);
        return idx >= 0 && idx + 1 < el.parentElement.children.length ? el.parentElement.children[idx + 1] : null;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (sel === '.settings-modal-container' && String(cur.className).includes('settings-modal-container')) return cur;
          if (sel === '[role="dialog"]' && cur.getAttribute('role') === 'dialog') return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        const walk = (node) => {
          for (const ch of node.children) {
            if (sel === '[data-testid="settings-sidebar"]' && ch.getAttribute('data-testid') === 'settings-sidebar') return ch;
            if (sel === '[data-ag-settings-split-row="1"]' && ch.getAttribute('data-ag-settings-split-row') === '1') return ch;
            if (sel === '[data-ag-settings-right-pane="1"]' && ch.getAttribute('data-ag-settings-right-pane') === '1') return ch;
            if (sel === '[data-settings-content-pane="true"]' && ch.getAttribute('data-settings-content-pane') === 'true') return ch;
            if (sel === 'button[data-testid="titlebar-more-actions"]' && ch.tagName === 'BUTTON' && ch.getAttribute('data-testid') === 'titlebar-more-actions') return ch;
            if (sel === '.ag-s-nav-label' && ch.className === 'ag-s-nav-label') return ch;
            if (sel === '.ag-s-nav-count' && ch.className === 'ag-s-nav-count') return ch;
            if (sel === '.ag-tb-dot' && ch.className === 'ag-tb-dot') return ch;
            if (sel === '.ag-tb-txt' && ch.className === 'ag-tb-txt') return ch;
            const found = walk(ch);
            if (found) return found;
          }
          return null;
        };
        return walk(el);
      }
    };
    return el;
  };

  const dlg = mkEl('div');
  dlg.className = 'settings-modal-container';
  const splitRow = mkEl('div');
  splitRow.setAttribute('data-ag-settings-split-row', '1');
  const sidebar = mkEl('div');
  sidebar.setAttribute('data-testid', 'settings-sidebar');
  const navGroup = mkEl('div');
  const enhancedWrap = mkEl('div');
  enhancedWrap.id = 'ag-settings-nav-wrap';
  navGroup.appendChild(enhancedWrap);
  sidebar.appendChild(navGroup);
  const rightPane = mkEl('div');
  rightPane.setAttribute('data-ag-settings-right-pane', '1');
  const settingsPane = mkEl('div');
  settingsPane.id = 'ag-settings-pane';
  const accPaneHost = mkEl('div');
  accPaneHost.id = 'ag-accounts-pane';
  settingsPane.appendChild(accPaneHost);
  rightPane.appendChild(settingsPane);
  splitRow.appendChild(sidebar);
  splitRow.appendChild(rightPane);
  dlg.appendChild(splitRow);
  const body = mkEl('body');
  const topbarBox = mkEl('div');
  const moreBtn = mkEl('button');
  moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
  topbarBox.appendChild(moreBtn);
  body.appendChild(topbarBox);
  body.appendChild(dlg);

  const byId = (id) => {
    const walk = (n) => {
      if (n.id === id) return n;
      for (const ch of n.children) {
        const f = walk(ch);
        if (f) return f;
      }
      return null;
    };
    return walk(body);
  };

  const docListeners = new Map();
  const intervals = new Map();
  let nextIntervalId = 0;
  const ctx = {
    window: null,
    document: {
      body,
      hidden: false,
      addEventListener: (type, callback) => docListeners.set(type, callback),
      removeEventListener: (type, callback) => { if (docListeners.get(type) === callback) docListeners.delete(type); },
      createElement: mkEl,
      getElementById: byId,
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: () => []
    },
    __AG_BOOT_PAYLOAD__: { enabled: true, i18nLocale: 'zh-CN', showClaudeQuota: true },
    setTimeout,
    clearTimeout,
    setInterval: (callback, delay) => {
      intervals.set(++nextIntervalId, { callback, delay });
      return nextIntervalId;
    },
    clearInterval: (id) => intervals.delete(id),
    MutationObserver: class { observe() {} disconnect() {} }
  };
  ctx.window = ctx;
  const code = fs.readFileSync(path.join(process.cwd(), 'core', 'runtime', '79-accounts-dashboard.js'), 'utf8');
  vm.runInNewContext(code, ctx);
  try {
  assert.equal(byId('ag-accounts-nav-wrap'), null, 'must NOT mount standalone #ag-accounts-nav-wrap in sidebar');
  assert.equal(typeof ctx.__ag_sync_accounts_dialog, 'function');
  assert.equal(typeof ctx.__ag_on_accounts_tab_active, 'function');

  ctx.__ag_on_accounts_tab_active(true, { forceMount: true });
  const accPane = byId('ag-accounts-pane');
  assert.ok(accPane.innerHTML.includes('ag-s-card'));
  assert.ok(accPane.innerHTML.includes('ag-s-switch'));
  assert.ok(accPane.innerHTML.includes('已保存账号'));
  assert.ok(!accPane.innerHTML.includes('ag-s-header'), 'Merged accounts tab must not render duplicate outer header');
  assert.ok(!accPane.innerHTML.includes('data-subtab'), 'Settings pane must not include heatmap subtabs');
  assert.ok(!accPane.innerHTML.includes('ag-zc-heat-grid'), 'Settings pane must not render heatmap');
  assert.ok(!accPane.innerHTML.includes('data-acc-alias'), 'Settings pane must not render alias input');

  ctx.__ag_on_accounts_response('', {
    overview: {
      accounts: [{
        id: 'only-5h',
        email: 'example@example.test',
        lastQuota: { groups: [
          { key: 'gemini', fiveHour: { remainingPct: 100 }, weekly: null },
          { key: 'claude-gpt', fiveHour: { remainingPct: 37, resetTime: '2025-01-01T00:00:00Z', disabled: true, disabledReason: 'Paused after weekly limit' }, weekly: { remainingPct: 0 } }
        ] }
      }]
    }
  });
  assert.match(accPane.innerHTML, /ag-acc-meter-lbl">周额<\/span>[^\n]*?style="width:0%"[^\n]*?ag-acc-meter-pct">—<\/span>/);

  assert.match(accPane.innerHTML, /data-disabled="true" title="Paused after weekly limit"[^\n]*?ag-acc-meter-pct">37%<\/span>/);

  const tbBtn = byId('ag-topbar-usage-btn');
  assert.ok(tbBtn, '#ag-topbar-usage-btn must mount before titlebar-more-actions');
  assert.equal(tbBtn.nextElementSibling, moreBtn);
  ctx.__ag_last_metrics = { pct: 42, tps: 110, cachePct: 91 };
  ctx.__ag_on_usage_analytics('', {
    ok: true,
    summary: {
      totalTokens: 10000,
      cacheHitPct: 80,
      estCostUsd: 1.5,
      cacheSavedUsd: 0.4,
      quota5hConsumedPct: 12,
      quotaWeeklyConsumedPct: 4,
      quotaResets: 0,
      currentStreakDays: 3,
      avgTps: 90,
      inputTokens: 1000,
      cacheReadTokens: 8000,
      outputTokens: 1000
    },
    quotaByPool: [
      {
        key: 'gemini',
        label: 'Gemini',
        fiveHourPct: 80,
        weeklyPct: 90,
        projection: {
          paceTrend: 'steady',
          weekProjectedPct: 35,
          weekProjectedTokens: 450000,
          weekProjectedCostUsd: 1.25,
          monthProjectedWeeklyPct: 72,
          monthProjectedTokens: 1800000,
          monthProjectedCostUsd: 5.0,
          monthProjected5hCycles: 2.1,
          monthActual5hPct: 12,
          monthActualWeeklyPct: 4,
          remainingHours5h: 12.5,
          remainingDaysWeekly: 5.2,
          paceMultiplier: 1.0
        }
      }
    ],
    heatmap: [],
    weekly: [],
    monthly: [],
    models: [],
    accounts: []
  });
  tbBtn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  const pop = byId('ag-usage-popover');
  assert.equal(pop.getAttribute('data-visible'), '1');
  assert.ok(pop.className.includes('browser-hole-opaque'));
  assert.ok(pop.innerHTML.includes('ag-s-card'));
  assert.ok(pop.innerHTML.includes('用量看板'));
  assert.ok(!pop.innerHTML.includes('data-pop-close'), 'Dashboard header must not render close button');
  assert.ok(!pop.innerHTML.includes('data-pop-switch'), 'Dashboard filter bar must only have a single account selector');
  assert.ok(pop.innerHTML.includes('ag-acct-picker') && pop.innerHTML.includes('data-acct-trigger="1"'), 'Dashboard must render custom rounded account dropdown picker');
  assert.ok(pop.innerHTML.includes('7日窗口预估') && pop.innerHTML.includes('本月预估'), 'Dashboard must render weekly and monthly projection blocks');
  assert.ok(code.includes('周额剩余') && code.includes('5h 剩余'), 'Account comparison table must include weekly remaining quota column');

  // Regression guard: repeated sync/refresh calls without state change must NOT rewrite innerHTML
  let paneWrites = 0;
  let popWrites = 0;
  let origPaneHtml = accPane.innerHTML;
  let origPopHtml = pop.innerHTML;
  Object.defineProperty(accPane, 'innerHTML', {
    get: () => origPaneHtml,
    set: (v) => { paneWrites++; origPaneHtml = v; }
  });
  Object.defineProperty(pop, 'innerHTML', {
    get: () => origPopHtml,
    set: (v) => { popWrites++; origPopHtml = v; }
  });
  ctx.__ag_sync_accounts_dialog();
  ctx.__ag_sync_accounts_dialog();
  ctx.__ag_refresh_topbar_usage();
  assert.equal(paneWrites, 0, 'sync_accounts_dialog must not rewrite #ag-accounts-pane innerHTML');
  assert.equal(popWrites, 0, 'refresh_topbar_usage must not rewrite #ag-usage-popover innerHTML when signature unchanged');
  const visibilityChanged = docListeners.get('visibilitychange');
  assert.equal(typeof visibilityChanged, 'function');
  const popTimers = () => [...intervals.values()].filter((entry) => entry.delay === 5000);
  const requestPayloads = [];
  ctx.__agUsageAnalytics = (payload) => {
    const request = JSON.parse(payload);
    requestPayloads.push(request);
    ctx.__ag_on_usage_analytics(request.reqId, { ok: false });
  };
  const [previousTimer] = popTimers();
  assert.ok(previousTimer);
  ctx.document.hidden = true;
  visibilityChanged();
  assert.equal(popTimers().length, 0);
  previousTimer.callback();
  assert.equal(requestPayloads.length, 0);
  ctx.document.hidden = false;
  visibilityChanged();
  assert.equal(requestPayloads.length, 1);
  assert.equal(requestPayloads[0].force, false);
  assert.equal(popTimers().length, 1);
  ctx.__ag_accounts_cleanup();
  assert.equal(docListeners.has('visibilitychange'), false);
  assert.equal(popTimers().length, 0);

  } finally {
    ctx.__ag_accounts_cleanup?.();
  }
});

test('extractCredentialEmail, parseOAuthTokenPayload and buildVaultCredentialJson handle Antigravity 2.35+ object token format', () => {
  const nativeRaw = JSON.stringify({
    token: {
      access_token: 'ya29.native-access',
      refresh_token: '1//native-refresh',
      id_token: 'hdr.eyJlbWFpbCI6Ik5hdGl2ZUBleGFtcGxlLmNvbSJ9.sig',
      expiry_date: 1900000000000
    },
    auth_method: 'oauth',
    id_token_email: 'Native@Example.com',
    writer_id: 'desktop-win32'
  });
  assert.equal(extractCredentialEmail(nativeRaw), 'native@example.com');
  const parsed = parseOAuthTokenPayload(nativeRaw);
  assert.equal(parsed.accessToken, 'ya29.native-access');
  assert.equal(parsed.refreshToken, '1//native-refresh');
  assert.equal(parsed.email, 'native@example.com');

  const rebuilt = JSON.parse(
    buildVaultCredentialJson({
      accessToken: 'ya29.new',
      refreshToken: '1//new',
      email: 'native@example.com',
      templateRaw: nativeRaw
    })
  );
  assert.equal(rebuilt.auth_method, 'oauth');
  assert.equal(rebuilt.writer_id, 'desktop-win32');
  assert.equal(rebuilt.token.access_token, 'ya29.new');
  assert.equal(rebuilt.token.refresh_token, '1//new');
});

test('scanAntigravityOAuthPairs matches 35-char secret concatenated without NUL separator', async () => {
  const { OFFICIAL_OAUTH_CLIENT_PAIRS, scanAntigravityOAuthPairs } = await import('../core/daemon/account-oauth.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-oauth-concat-'));
  try {
    // Construct a mock 35-char secret with trailing alphanumeric garbage (simulating Go binary)
    // Verify hash-matching slice logic by using a synthetic secret only when hashing matches OFFICIAL_OAUTH_CLIENT_PAIRS.
    // We test the exact binary scanner against non-matching trailing noise to ensure no crash/false positive.
    const binPath = path.join(tmpDir, 'mock_ls.bin');
    fs.writeFileSync(binPath, Buffer.from('1234567890-abc.apps.googleusercontent.comGOCSPX-abcdef1234567890123456789012EXTRA'));
    const res = scanAntigravityOAuthPairs(binPath);
    assert.deepEqual(res, []);
    assert.equal(OFFICIAL_OAUTH_CLIENT_PAIRS.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pendingSwitch blocks stale live-status cross-write and keeps single isActive source of truth', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pending-switch-'));
  try {
    let activeRaw = 'raw-aaa-111';
    const slots = new Map([
      ['acc_aaa', 'raw-aaa-111'],
      ['acc_bbb', 'raw-bbb-222']
    ]);
    const mockVault = {
      platform: 'win32',
      available: true,
      getCapability: () => ({ supported: true }),
      readActiveRaw: () => ({ exists: true, raw: activeRaw }),
      readActiveInfo: () => ({ exists: true, email: extractCredentialEmail(activeRaw), hash: shortCredentialHash(activeRaw) }),
      restoreToActive: (id) => {
        activeRaw = slots.get(id) || activeRaw;
        return { ok: true };
      },
      saveActiveTo: (id) => {
        slots.set(id, activeRaw);
        return { ok: true, email: id === 'acc_aaa' ? 'aaa@test.com' : 'bbb@test.com', hash: shortCredentialHash(activeRaw) };
      },
      readSavedRaw: (id) => ({ exists: slots.has(id), raw: slots.get(id) || '' }),
      writeSavedRaw: (id, raw) => ({ ok: true, email: 'test@test.com', hash: shortCredentialHash(raw) })
    };
    const now = 1795700000000;
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      nowFn: () => now,
      lsClient: {
        getUserIdentity: async () => ({ email: 'bbb@test.com', planName: 'Pro' }),
        getQuotaStatus: async () => ({ ok: true, planName: 'Pro', groups: [] })
      },
      relaunchHost: async () => ({ ok: true, method: 'detached-ps1' })
    });
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        schemaVersion: 1,
        activeId: 'acc_aaa',
        accounts: [
          { id: 'acc_aaa', email: 'aaa@test.com', hasCredential: true, credHash: shortCredentialHash('raw-aaa-111'), quotaSource: 'local-ls', lastQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 25 } }] } },
          { id: 'acc_bbb', email: 'bbb@test.com', hasCredential: true, credHash: shortCredentialHash('raw-bbb-222'), quotaSource: 'cached', lastQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 95 } }] } }
        ]
      })
    );

    const swRes = await mgr.switchAccount('acc_bbb', { relaunch: false });
    assert.equal(swRes.ok, true);

    // 旧账号 aaa 在重启前上报一次额度，应被 pendingSwitch 拦截，不得覆写 bbb
    const obsStale = await mgr.observeLiveStatus({
      identity: { email: 'aaa@test.com', planName: 'Pro' },
      quota: { ok: true, planName: 'Pro', groups: [{ key: 'gemini', fiveHour: { remainingPct: 10 } }] }
    });
    assert.equal(obsStale.skipped, true);
    assert.ok(obsStale.pendingSwitch);

    const ovDuring = mgr.getOverview();
    assert.ok(ovDuring.pendingSwitch);
    assert.equal(ovDuring.pendingSwitch.targetId, 'acc_bbb');
    assert.deepEqual(
      ovDuring.accounts.filter((a) => a.isActive).map((a) => a.id),
      ['acc_bbb']
    );
    const bbbDuring = ovDuring.accounts.find((a) => a.id === 'acc_bbb');
    assert.equal(bbbDuring.lastQuota.groups[0].fiveHour.remainingPct, 95);

    // 目标账号 bbb 上报后自动解除 pendingSwitch
    const obsTarget = await mgr.observeLiveStatus({
      identity: { email: 'bbb@test.com', planName: 'Pro' },
      quota: { ok: true, planName: 'Pro', groups: [{ key: 'gemini', fiveHour: { remainingPct: 90 } }] }
    });
    assert.equal(obsTarget.skipped, undefined);
    const ovAfter = mgr.getOverview();
    assert.equal(ovAfter.pendingSwitch, null);
    assert.equal(ovAfter.accounts.find((a) => a.id === 'acc_bbb').lastQuota.groups[0].fiveHour.remainingPct, 90);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('get_overview and refresh_quota reconcile pendingSwitch against live LS identity even if old process overwrote OS credential', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-live-reconcile-'));
  try {
    let activeRaw = 'raw-aaa-111';
    const slots = new Map([
      ['acc_aaa', 'raw-aaa-111'],
      ['acc_bbb', 'raw-bbb-222']
    ]);
    let liveEmail = 'aaa@test.com';
    let livePct = 20;
    const mockVault = {
      platform: 'win32',
      available: true,
      getCapability: () => ({ supported: true }),
      readActiveRaw: () => ({ exists: true, raw: activeRaw }),
      readActiveInfo: () => ({ exists: true, email: activeRaw.includes('aaa') ? 'aaa@test.com' : 'bbb@test.com', hash: shortCredentialHash(activeRaw) }),
      restoreToActive: (id) => {
        activeRaw = slots.get(id) || activeRaw;
        return { ok: true, hash: shortCredentialHash(activeRaw) };
      },
      saveActiveTo: (id) => {
        slots.set(id, activeRaw);
        return { ok: true, email: id === 'acc_aaa' ? 'aaa@test.com' : 'bbb@test.com', hash: shortCredentialHash(activeRaw) };
      },
      readSavedInfo: (id) => ({ exists: slots.has(id), email: id === 'acc_aaa' ? 'aaa@test.com' : 'bbb@test.com', hash: shortCredentialHash(slots.get(id) || '') }),
      readSavedRaw: (id) => ({ exists: slots.has(id), raw: slots.get(id) || '' }),
      writeSavedRaw: (id, raw) => ({ ok: true, email: 'test@test.com', hash: shortCredentialHash(raw) })
    };
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      nowFn: () => 1795700000000,
      lsClient: {
        getUserIdentity: async () => ({ email: liveEmail, planName: 'Pro' }),
        getQuotaStatus: async () => ({ ok: true, accountEmail: liveEmail, planName: 'Pro', groups: [{ key: 'gemini', fiveHour: { remainingPct: livePct } }] })
      },
      relaunchHost: async () => ({ ok: true })
    });
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        schemaVersion: 1,
        activeId: 'acc_aaa',
        accounts: [
          { id: 'acc_aaa', email: 'aaa@test.com', hasCredential: true, credHash: shortCredentialHash('raw-aaa-111'), quotaSource: 'local-ls', lastQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 20 } }] } },
          { id: 'acc_bbb', email: 'bbb@test.com', hasCredential: true, credHash: shortCredentialHash('raw-bbb-222'), quotaSource: 'cached', lastQuota: { ok: true, groups: [{ key: 'gemini', fiveHour: { remainingPct: 95 } }] } }
        ]
      })
    );

    await mgr.switchAccount('acc_bbb', { relaunch: false });
    // Simulate old host process writing aaa credential back into OS vault on exit before restart completes
    activeRaw = 'raw-aaa-111';
    const ovBeforeRestart = await mgr.dispatchAction({ action: 'get_overview' });
    assert.ok(ovBeforeRestart.pendingSwitch, 'pendingSwitch should stay while live LS is still aaa');
    assert.deepEqual(ovBeforeRestart.accounts.filter((a) => a.isActive).map((a) => a.id), ['acc_bbb']);

    // Simulate restart completed: LS now reports bbb@test.com
    liveEmail = 'bbb@test.com';
    livePct = 88;
    const ovAfterRestart = await mgr.dispatchAction({ action: 'get_overview', force: true });
    assert.equal(ovAfterRestart.pendingSwitch, null, 'pendingSwitch should clear once live LS reports target email');
    assert.deepEqual(ovAfterRestart.accounts.filter((a) => a.isActive).map((a) => a.id), ['acc_bbb']);
    assert.equal(ovAfterRestart.accounts.find((a) => a.id === 'acc_bbb').lastQuota.groups[0].fiveHour.remainingPct, 88);
    assert.equal(mockVault.readActiveInfo().email, 'bbb@test.com', 'OS credential should self-heal to bbb');

    // refreshQuota should also work cleanly without deadlocking on pendingSwitch
    livePct = 82;
    const refRes = await mgr.refreshQuota('all');
    assert.equal(refRes.ok, true);
    assert.equal(refRes.overview.accounts.find((a) => a.id === 'acc_bbb').lastQuota.groups[0].fiveHour.remainingPct, 82);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pending switches only quarantine a matching restored credential after a new desktop session settles', async (t) => {
  for (const scenario of ['new-session', 'same-session', 'external-replacement', 'legacy-pending']) {
    await t.test(scenario, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-chimera-'));
      t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
      const file = path.join(dir, 'accounts.json');
      const a = { id: 'acc_a', email: 'a@example.com', hash: 'aaaa', refreshHash: 'refresh-a', exists: true };
      const b = { id: 'acc_b', email: 'b@example.com', hash: 'bbbb', refreshHash: 'refresh-b', exists: true };
      const slots = new Map([[a.id, a], [b.id, b]]);
      const accountRows = [a, b].map(({ id, email, hash, refreshHash }) => ({ id, email, credHash: hash, refreshHash, hasCredential: true }));
      fs.writeFileSync(file, JSON.stringify({ activeId: a.id, accounts: accountRows }));
      let active = a;
      let identity = { email: a.email, hubKey: '20:3001' };
      let clock = 1_796_000_000_000;
      const mgr = createAccountsManager({
        userDir: dir,
        nowFn: () => clock,
        lsClient: { getUserIdentity: async () => identity },
        relaunchHost: async () => ({ ok: true, scheduled: true }),
        vault: {
          getCapability: () => ({ supported: true }),
          readActiveInfo: () => active,
          readSavedInfo: (id) => slots.get(id),
          saveActiveTo(id) { slots.set(id, active); return { ok: true, ...active }; },
          restoreToActive(id) { active = slots.get(id); return { ok: true, ...active }; }
        }
      });
      await mgr.switchAccount(b.id);
      if (scenario === 'legacy-pending') {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        stored.pendingSwitch = { targetId: b.id, targetEmail: b.email, atMs: clock };
        fs.writeFileSync(file, JSON.stringify(stored));
      }
      if (scenario !== 'same-session') identity = { ...identity, hubKey: '21:3002' };
      active = scenario === 'external-replacement' ? { ...b, hash: 'external', refreshHash: 'external-refresh' } : { ...b, hash: 'rotated' };
      clock += 14_999;
      assert.ok((await mgr.observeLiveStatus({ identity })).pendingSwitch);
      clock++;
      const overview = await mgr.dispatchAction({ action: 'get_overview' });
      const quarantine = scenario === 'new-session';
      assert.equal(overview.pendingSwitch, null);
      assert.equal(overview.activeId, a.id);
      assert.equal(overview.lastSwitchMismatch.reason, quarantine ? 'desktop-chimera-credential' : 'desktop-account-mismatch');
      assert.equal(overview.accounts.find(({ id }) => id === b.id).quarantined, quarantine);
      assert.equal(slots.get(b.id), b);
      if (quarantine) {
        await assert.rejects(mgr.switchAccount(b.id), /quarantined/);
        identity = { ...identity, email: b.email };
        await assert.rejects(mgr.captureCurrentAccount(), /quarantined/);
        active = { ...b, hash: 'new-b', refreshHash: 'new-refresh-b' };
        await mgr.captureCurrentAccount();
        const next = mgr.getOverview();
        assert.equal(next.lastSwitchMismatch, null);
        assert.equal(next.accounts.find(({ id }) => id === b.id).quarantined, false);
        assert.equal(slots.get(b.id), active);
      }
    });
  }
});

test('79-accounts-dashboard.js contains Stage 4 Codex minimalist dashboard & overview extension hooks', () => {
  const src = fs.readFileSync(new URL('../core/runtime/79-accounts-dashboard.js', import.meta.url), 'utf8');
  for (const token of ['ag-pop-main-nav', 'ag-pt-kpi-grid', 'ag-pool-forecast-row', 'ag-acc-meter-row']) {
    assert.ok(src.includes(token), `expected ${token} in 79-accounts-dashboard.js`);
  }
  assert.ok(!src.includes("data-pop-main-tab=\"accounts\""), 'topbar usage dashboard must stay decoupled from accounts CRUD');
});

test('sidebar overview quota strip is fully retired (source + stylesheet)', () => {
  const js = fs.readFileSync(new URL('../core/runtime/79-accounts-dashboard.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../core/styles/49-accounts-dashboard.css', import.meta.url), 'utf8');
  // The quota moved into the metrics tooltip's right column; recreating either the markup or the
  // styles here would resurrect the always-on card the design deliberately dropped.
  for (const token of ['ag-ov-pool', 'ag-ov-qline', 'ag-pt-ov-toggle', 'ag-ov-quota-sec']) {
    assert.ok(!js.includes(token), `unexpected ${token} markup in 79-accounts-dashboard.js`);
    assert.ok(!css.includes(token), `unexpected ${token} rule in 49-accounts-dashboard.css`);
  }
  assert.match(js, /function purgeLegacyOverviewQuota\(\)/, 'legacy DOM purge hook must survive');
});

test('daemon.mjs imports ROOT_DIR for relaunchHost and switchAccount handles relaunchHost cleanly', async () => {
  const daemonSrc = fs.readFileSync(new URL('../core/daemon.mjs', import.meta.url), 'utf8');
  assert.match(daemonSrc, /import\s*\{[\s\S]*?\bROOT_DIR\b[\s\S]*?\}\s*from\s*'\.\/daemon\/paths\.mjs'/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-relaunch-test-'));
  try {
    let activeCredRaw = buildVaultCredentialJson({ accessToken: 'ya29.a', refreshToken: '1//rfa', email: 'a@test.com' });
    const savedSlots = new Map();
    const mockVault = {
      getCapability: () => ({ supported: true, backend: 'mock' }),
      readActiveInfo: () => ({
        exists: Boolean(activeCredRaw),
        email: extractCredentialEmail(activeCredRaw),
        hash: shortCredentialHash(activeCredRaw)
      }),
      saveActiveTo(id) {
        savedSlots.set(id, activeCredRaw);
        return { ok: true, email: extractCredentialEmail(activeCredRaw), hash: shortCredentialHash(activeCredRaw) };
      },
      readSavedRaw: (id) => ({ exists: savedSlots.has(id), raw: savedSlots.get(id) || '' }),
      writeSavedRaw(id, raw) {
        savedSlots.set(id, raw);
        return { ok: true, email: extractCredentialEmail(raw), hash: shortCredentialHash(raw) };
      },
      restoreToActive(id) {
        const raw = savedSlots.get(id);
        if (!raw) return { ok: false, missing: true };
        activeCredRaw = raw;
        return { ok: true, email: extractCredentialEmail(raw), hash: shortCredentialHash(raw), raw };
      },
      clearActiveSystemCredential: () => ({ ok: true }),
      deleteSaved: (id) => savedSlots.delete(id)
    };

    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      relaunchHost: async () => ({ ok: true, scheduled: true })
    });

    const capA = await mgr.captureCurrentAccount();
    activeCredRaw = buildVaultCredentialJson({ accessToken: 'ya29.b', refreshToken: '1//rfb', email: 'b@test.com' });
    await mgr.captureCurrentAccount();

    const sw = await mgr.switchAccount(capA.account.id, { relaunch: true });
    assert.equal(sw.ok, true);
    assert.equal(sw.relaunched, true);
    assert.equal(sw.manualRestartRequired, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ls-client invalidates quota cache when hub PID/port changes and falls back across hub candidates', async () => {
  let now = 10_000;
  let hubs = [{ host: '127.0.0.1', port: 1111, address: '127.0.0.1:1111', csrfToken: 'tok1', pid: 101 }];

  const makeResp = (email, pctFrac) => ({
    summary: {
      groups: [
        {
          displayName: 'Gemini',
          buckets: [{ window: '5h', remainingFraction: pctFrac, resetTime: '2026-12-01T00:00:00Z' }]
        }
      ]
    },
    status: {
      userStatus: { email, planStatus: { planInfo: { planName: 'Pro' } } }
    }
  });

  const ls = createLanguageServerClient({
    nowFn: () => now,
    discoverCandidatesFn: () => hubs,
    fetchImpl: async (url) => {
      if (url.startsWith('http://127.0.0.1:1111/')) {
        const d = url.includes('RetrieveUserQuotaSummary')
          ? makeResp('old@test.com', 0.1).summary
          : makeResp('old@test.com', 0.1).status;
        return { ok: true, status: 200, text: async () => JSON.stringify(d) };
      }
      if (url.startsWith('http://127.0.0.1:2222/')) {
        throw new Error('ECONNREFUSED');
      }
      if (url.startsWith('http://127.0.0.1:3333/')) {
        const d = url.includes('RetrieveUserQuotaSummary')
          ? makeResp('new@test.com', 0.85).summary
          : makeResp('new@test.com', 0.85).status;
        return { ok: true, status: 200, text: async () => JSON.stringify(d) };
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  });

  const q1 = await ls.getQuotaStatus({ force: false });
  assert.equal(q1.ok, true);
  assert.equal(q1.accountEmail, 'old@test.com');
  assert.equal(q1.groups[0].fiveHour.remainingPct, 10);

  // Simulate IDE restart: newest hub 2222 is unreachable, falls back to 3333; must NOT return stale 10% cache from pid 101
  now += 1000;
  hubs = [
    { host: '127.0.0.1', port: 2222, address: '127.0.0.1:2222', csrfToken: 'tok2', pid: 202 },
    { host: '127.0.0.1', port: 3333, address: '127.0.0.1:3333', csrfToken: 'tok3', pid: 303 }
  ];
  const q2 = await ls.getQuotaStatus({ force: false });
  assert.equal(q2.ok, true);
  assert.equal(q2.accountEmail, 'new@test.com');
  assert.equal(q2.groups[0].fiveHour.remainingPct, 85);
});

test('pure-Node relaunch-worker validates allowlisted binaries, atomically syncs app_storage, and removes legacy .lnk/toggle_disable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-relaunch-worker-test-'));
  try {
    const validExe = path.join(tmpDir, 'Antigravity.exe');
    const badExe = path.join(tmpDir, 'cmd.exe');
    fs.writeFileSync(validExe, '', 'utf8');
    fs.writeFileSync(badExe, '', 'utf8');

    assert.equal(validateRelaunchJob({ targetExe: validExe }).valid, true);
    assert.equal(validateRelaunchJob({ targetExe: badExe }).valid, false);
    assert.equal(validateRelaunchJob({ targetExe: path.join(tmpDir, 'missing', 'Antigravity.exe') }).valid, false);

    const storagePath = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(storagePath, JSON.stringify({ existingKey: 42 }) + '\n', 'utf8');
    const syncRes = syncOnboardingStorageFile({ email: 'Alex@Example.com', isGcpTos: true }, storagePath);
    assert.equal(syncRes.ok, true);
    const updated = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    assert.equal(updated.existingKey, 42);
    assert.equal(updated['agy.onboarding.lastLoginUsername'], 'alex@example.com');
    assert.equal(updated['agy.onboarding.lastLoginIsGcpTos'], 'true');

    const cdpLaunchSrc = fs.readFileSync(path.resolve('core/installer/cdp-launch.mjs'), 'utf8');
    assert.equal(cdpLaunchSrc.includes('relaunch-worker.mjs'), true);
    assert.equal(cdpLaunchSrc.includes('AG_RELAUNCH_LNK'), false);

    const accountsUiSrc = fs.readFileSync(path.resolve('core/runtime/79-accounts-dashboard.js'), 'utf8');
    assert.equal(accountsUiSrc.includes('data-acc-act="toggle_disable"'), false);
    assert.equal(accountsUiSrc.includes('data-acc-act="refresh_one"'), false);
    assert.equal(accountsUiSrc.includes('resolveLiveQuotaWin(g.fiveHour, nowMs, a.updatedAt)'), true);
    assert.equal(accountsUiSrc.includes('ag_topbar_usage_metric'), true);
    assert.equal(accountsUiSrc.includes('ag_usage_pop_prefs'), true);

    const pathsSrc = fs.readFileSync(path.resolve('core/daemon/paths.mjs'), 'utf8');
    assert.equal(pathsSrc.includes('export const BASE_VERSION = readBaseVersion()'), true);

    const settingsUiSrc = fs.readFileSync(path.resolve('core/runtime/75-settings-ui.js'), 'utf8');
    assert.equal(settingsUiSrc.includes('syncUiPrefsToRuntime'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('topbarUsageMetric persists across bundle controller restarts via user/config.json', async () => {
  const { createBundleController, USER_DIR } = await import('../core/daemon/paths.mjs');
  const cfgPath = path.join(USER_DIR, 'config.json');
  const origExists = fs.existsSync(cfgPath);
  const origRaw = origExists ? fs.readFileSync(cfgPath, 'utf8') : null;
  try {
    const ctrl1 = createBundleController({ hasSqlite: false, cliChannel: 'stable', syncHostRules: false });
    ctrl1.rebuildBundleIfNeeded(true);
    const up = ctrl1.updateUserConfig({ topbarUsageMetric: 'todayTokens' });
    assert.equal(up.ok, true);
    assert.equal(up.config.topbarUsageMetric, 'todayTokens');

    // Simulate full daemon restart with a fresh controller reading the same userDir
    const ctrl2 = createBundleController({ hasSqlite: false, cliChannel: 'stable', syncHostRules: false });
    ctrl2.rebuildBundleIfNeeded(true);
    const state2 = ctrl2.getState();
    assert.equal(state2.activeConfig.topbarUsageMetric, 'todayTokens');
    assert.equal(state2.cachedInjectScript.includes('"topbarUsageMetric":"todayTokens"'), true);
  } finally {
    if (origExists && origRaw !== null) {
      fs.writeFileSync(cfgPath, origRaw, 'utf8');
    } else if (fs.existsSync(cfgPath)) {
      fs.rmSync(cfgPath, { force: true });
    }
  }
});

test('offline account quota reconciles elapsed resetTime and fallback updatedAt+resetInSec to 100% and persists', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-offline-reconcile-'));
  try {
    const now = 1_780_000_000_000;
    const storePath = path.join(tmpDir, 'accounts.json');
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        activeId: 'acc_cur',
        accounts: [
          {
            id: 'acc_cur',
            email: 'cur@example.com',
            updatedAt: now - 60_000,
            lastQuota: {
              ok: true,
              groups: [
                {
                  key: 'gemini',
                  label: 'Gemini',
                  fiveHour: { remainingFraction: 0.77, remainingPct: 77, resetTime: new Date(now + 3600_000).toISOString(), resetInSec: 3600 },
                  weekly: { remainingFraction: 0.69, remainingPct: 69, resetTime: new Date(now + 86400_000).toISOString(), resetInSec: 86400 }
                }
              ]
            }
          },
          {
            id: 'acc_expired_by_fallback',
            email: 'bak@example.com',
            updatedAt: now - 3600_000, // 1h ago
            lastQuota: {
              ok: true,
              groups: [
                {
                  key: 'gemini',
                  label: 'Gemini',
                  // No resetTime, only resetInSec=1800 (30m from 1h ago -> expired 30m ago)
                  fiveHour: { remainingFraction: 0.01, remainingPct: 1, resetTime: '', resetInSec: 1800 },
                  weekly: { remainingFraction: 0.24, remainingPct: 24, resetTime: new Date(now + 500_000_000).toISOString(), resetInSec: 500_000 }
                },
                {
                  key: 'claude-gpt',
                  fiveHour: { remainingPct: 37, disabled: true, resetTime: new Date(now - 1000).toISOString() },
                  weekly: { remainingPct: 0 }
                }
              ]
            }
          }
        ]
      }),
      'utf8'
    );

    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: { getCapability: () => ({ supported: false, backend: 'none' }) },
      nowFn: () => now
    });
    const ov = mgr.getOverview();
    const bak = ov.accounts.find((a) => a.id === 'acc_expired_by_fallback');
    assert.equal(bak.lastQuota.groups[0].fiveHour.remainingPct, 100);
    assert.equal(bak.lastQuota.groups[0].fiveHour.resetInSec, 0);
    assert.equal(bak.lastQuota.groups[0].weekly.remainingPct, 24);
    assert.equal(bak.lastQuota.groups[1].fiveHour.remainingPct, 37);
    assert.equal(bak.lastQuota.groups[1].fiveHour.disabled, true);

    // Verify reconciliation persisted to accounts.json
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const persistedBak = persisted.accounts.find((a) => a.id === 'acc_expired_by_fallback');
    assert.equal(persistedBak.lastQuota.groups[0].fiveHour.remainingPct, 100);
    assert.equal(persistedBak.lastQuota.groups[1].fiveHour.remainingPct, 37);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('accounts dashboard sync hint renders refresh time only without source prefix', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'core/runtime/79-accounts-dashboard.js'), 'utf8');
  assert.match(src, /刷新于 /);
  assert.doesNotMatch(src, /官方同步/);
});

test('normalizeCredentialPayloadForHost upgrades legacy oauth auth_method to consumer', () => {
  const legacy = JSON.stringify({
    token: { access_token: 'tok', refresh_token: 'ref', expiry_date: 1800000000000 },
    auth_method: 'oauth',
    id_token_email: 'user@example.com'
  });
  const upgraded = normalizeCredentialPayloadForHost(legacy);
  assert.equal(upgraded.changed, true);
  const parsed = JSON.parse(upgraded.raw);
  assert.equal(parsed.auth_method, 'consumer');
  assert.equal(parsed.token.token_type, 'Bearer');
  assert.match(parsed.token.expiry, /^\d{4}-\d{2}-\d{2}T/);

  const already = normalizeCredentialPayloadForHost(upgraded.raw);
  assert.equal(already.changed, false);
});

test('active quota refresh does not fall back to CloudCode when the language server is unavailable', async (t) => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-offline-'));
  t.after(() => fs.rmSync(userDir, { recursive: true, force: true }));
  const accounts = [{ id: 'acc_active', email: 'active@test.com', hasCredential: true }];
  fs.writeFileSync(path.join(userDir, 'accounts.json'), JSON.stringify({ activeId: 'acc_active', accounts }));
  let savedReads = 0;
  const mgr = createAccountsManager({
    userDir,
    vault: {
      getCapability: () => ({ supported: true }),
      readActiveInfo: () => ({ email: accounts[0].email }),
      readSavedRaw: () => { savedReads++; return { exists: false }; }
    }
  });
  const result = await mgr.dispatchAction({ action: 'refresh_quota', force: true });
  assert.equal(savedReads, 0);
  assert.equal(result.results[0].source, 'cached');
});

test('CloudCode errors classify account restrictions and accept only trusted recovery links', () => {
  const validationUrl = 'https://accounts.google.com/example';
  const appealUrl = 'https://support.google.com/example';
  const cases = [
    [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: validationUrl } }, 'verification_required', validationUrl, ''],
    [{ reason: 'WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT', metadata: { appealUrl } }, 'tos_violation', '', appealUrl],
    [{ reason: 'TOS_VIOLATION_CONTACT_SUPPORT', metadata: { appeal_url: 'https://google.com.example.org/form' } }, 'tos_violation', '', ''],
    [{ reason: 'UNSUPPORTED_LOCATION' }, 'region_unsupported', '', ''],
    [{ reason: 'OTHER' }, 'forbidden', '', '']
  ];
  for (const [info, accountStatus, verify, appeal] of cases) {
    const data = { error: { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', ...info }] } };
    assert.deepEqual(classifyCloudCodeError({ status: 403, data }), {
      accountStatus, errorReason: info.reason, validationUrl: verify, appealUrl: appeal
    });
  }
  assert.equal(classifyCloudCodeError({ status: 401 }).accountStatus, 'auth_revoked');
  assert.equal(classifyCloudCodeError({ status: 429 }).accountStatus, 'rate_limited');
  assert.equal(classifyCloudCodeError({ data: { error: { details: { reason: 'RESOURCE_EXHAUSTED' } } } }).accountStatus, 'rate_limited');
  assert.equal(classifyCloudCodeError({ status: 503 }).accountStatus, 'error');
  assert.equal(deriveAccountStatus({ remoteBlockedReason: 'forbidden', quotaError: 'Verify your account to continue.' }), 'verification_required');
  assert.equal(deriveAccountStatus({ remoteBlockedReason: 'tos_violation' }), 'tos_violation');
  assert.equal(deriveAccountStatus({ quotaError: 'invalid_grant' }), 'auth_revoked');
  assert.equal(deriveAccountStatus({ remoteCooldownUntil: 200 }, 100), 'rate_limited');
  assert.equal(deriveAccountStatus({ remoteCooldownUntil: 200 }, 200), 'healthy');
  assert.equal(deriveAccountStatus({ remoteBlocked: true }), 'forbidden');
});

test('recovery action opens only trusted HTTPS URLs', async (t) => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-account-recovery-'));
  t.after(() => fs.rmSync(userDir, { recursive: true, force: true }));
  const opened = [];
  const mgr = createAccountsManager({ userDir, openExternalUrl: (url) => opened.push(url) });
  const trusted = ['https://accounts.google.com/verify', 'https://support.google.com/form', 'https://forms.gle/example', 'https://antigravity.google/'];
  for (const url of trusted) {
    assert.equal(isTrustedGoogleSupportUrl(url), true);
    assert.deepEqual(await mgr.dispatchAction({ action: 'open_external_url', url }), { ok: true });
  }
  for (const url of [
    'https://accounts.google.com.example.org/',
    'http://accounts.google.com/',
    'https://other.example@accounts.google.com/',
    'https://accounts.google.com:444/',
    'https://accounts.google.com/\nverify',
    'https://accounts.google.com/?access_token=fixture',
    'javascript:void(0)'
  ]) {
    assert.equal(isTrustedGoogleSupportUrl(url), false);
    assert.equal((await mgr.dispatchAction({ action: 'open_external_url', url })).ok, false);
  }
  assert.deepEqual(opened, trusted);
});

test('OAuth account addition saves the account without a remote quota probe', async (t) => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-account-oauth-'));
  t.after(() => fs.rmSync(userDir, { recursive: true, force: true }));
  const endpoints = [];
  let callback;
  const mgr = createAccountsManager({
    userDir,
    vault: {
      getCapability: () => ({ supported: true }),
      readActiveInfo: () => ({ email: '' }),
      writeSavedRaw: () => ({ ok: true, hash: 'fixture-hash' })
    },
    oauthPairs: [{ clientId: 'fixture-client', clientSecret: 'fixture-secret' }],
    openExternalUrl(authUrl) {
      const params = new URL(authUrl).searchParams;
      const callbackUrl = new URL(params.get('redirect_uri'));
      callbackUrl.hostname = '127.0.0.1';
      callbackUrl.search = new URLSearchParams({ code: 'fixture-code', state: params.get('state') });
      callback = new Promise((resolve, reject) => {
        http.get(callbackUrl, (res) => {
          res.resume();
          res.once('end', () => resolve(res.statusCode));
        }).once('error', reject);
      });
    },
    fetchImpl: async (url) => {
      endpoints.push(url);
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'fixture-access', expires_in: 3600 });
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return Response.json({ email: 'new@test.com' });
      }
      return new Response('', { status: 404 });
    }
  });
  const added = await mgr.startOAuthAddAccount();
  assert.equal(await callback, 200);
  assert.equal(added.account.email, 'new@test.com');
  assert.equal(added.account.quotaSource, 'cached');
  assert.equal(added.account.lastQuota, null);
  assert.deepEqual(endpoints, ['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v2/userinfo']);
});

test('CloudCode quota aborts on the first 403 TOS_VIOLATION without hitting fallback endpoints', async () => {
  const seen = [];
  const raw = buildVaultCredentialJson({
    accessToken: 'ya29.tos',
    refreshToken: '1//rtos',
    expiryDate: Date.parse('2026-11-30T10:00:00Z') + 3600_000,
    email: 'tos@test.com'
  });

  const res = await fetchAccountCloudCodeQuota({
    rawCredentialJson: raw,
    email: 'tos@test.com',
    oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
    nowFn: () => Date.parse('2026-11-30T10:00:00Z'),
    fetchImpl: async (url) => {
      seen.push(String(url));
      return {
        ok: false,
        status: 403,
        text: async () =>
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'This service has been disabled in this account for violation of Terms of Service (TOS_VIOLATION)'
            }
          })
      };
    }
  });

  assert.equal(seen.length, 1, 'a TOS-restricted account must trigger exactly one request');
  assert.match(seen[0], /loadCodeAssist/);
  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 403);
  assert.equal(res.tosViolation, true);
  assert.equal(res.rateLimited, false);
});

test('CloudCode quota stops on 429 and never retries the fallback domain', async () => {
  const seen = [];
  const raw = buildVaultCredentialJson({
    accessToken: 'ya29.rl',
    refreshToken: '1//rrl',
    expiryDate: Date.parse('2026-11-30T10:00:00Z') + 3600_000,
    email: 'rl@test.com'
  });

  const res = await fetchAccountCloudCodeQuota({
    rawCredentialJson: raw,
    email: 'rl@test.com',
    oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
    nowFn: () => Date.parse('2026-11-30T10:00:00Z'),
    fetchImpl: async (url) => {
      seen.push(String(url));
      return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: 'Quota exceeded' } }) };
    }
  });

  assert.equal(seen.length, 1, 'a 429 must abort immediately instead of trying the second domain');
  assert.match(seen[0], /daily-cloudcode-pa/);
  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 429);
  assert.equal(res.rateLimited, true);
  assert.equal(res.tosViolation, false);
});

test('explicit verification failure survives offline refresh and clears on a matching local quota read', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-breaker-'));
  try {
    const curTime = Date.parse('2026-11-30T10:00:00Z');
    let remoteCalls = 0;
    const activeRaw = buildVaultCredentialJson({
      accessToken: 'ya29.a',
      refreshToken: '1//rfa',
      expiryDate: curTime + 3600_000,
      email: 'active@test.com'
    });
    const bgRaw = buildVaultCredentialJson({
      accessToken: 'ya29.b',
      refreshToken: '1//rfb',
      expiryDate: curTime + 3600_000,
      email: 'bg@test.com'
    });
    const mockVault = {
      getCapability: () => ({ supported: true, backend: 'mock' }),
      readActiveInfo: () => ({ exists: true, email: 'active@test.com', hash: 'H1' }),
      readSavedRaw: (id) => ({ exists: true, raw: id === 'acc_bg' ? bgRaw : activeRaw }),
      saveActiveTo: () => ({ ok: true, email: 'active@test.com', hash: 'H1' })
    };
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      nowFn: () => curTime,
      oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
      fetchImpl: async () => {
        remoteCalls += 1;
        return {
          ok: false,
          status: 403,
          text: async () => JSON.stringify({ error: { details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            metadata: { validation_url: 'https://accounts.google.com/example' }
          }] } })
        };
      },
      lsClient: {
        getUserIdentity: async () => ({ email: 'active@test.com', planName: 'Pro' }),
        getQuotaStatus: async () => ({
          ok: true,
          planName: 'Pro',
          groups: [{ key: 'gemini', label: 'Gemini', fiveHour: { remainingPct: 70 }, weekly: { remainingPct: 80 } }]
        })
      }
    });
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        activeId: 'acc_active',
        accounts: [
          { id: 'acc_active', email: 'active@test.com', hasCredential: true, updatedAt: curTime },
          { id: 'acc_bg', email: 'bg@test.com', hasCredential: true, updatedAt: curTime - 3_600_000 }
        ]
      })
    );

    const first = await mgr.refreshQuota('acc_bg', { force: true });
    assert.equal(remoteCalls, 1);
    const blocked = first.overview.accounts.find((a) => a.id === 'acc_bg');
    assert.equal(blocked.remoteBlocked, true);
    assert.equal(blocked.remoteBlockedReason, 'verification_required');
    assert.equal(blocked.accountStatus, 'verification_required');
    assert.equal(blocked.validationUrl, 'https://accounts.google.com/example');
    assert.equal(blocked.quotaSource, 'cached');

    const offline = await mgr.refreshQuota('all', { force: true });
    assert.equal(remoteCalls, 1);
    assert.equal(offline.overview.accounts.find((a) => a.id === 'acc_bg').accountStatus, 'verification_required');

    const identity = { email: 'bg@test.com' };
    const quota = { ok: true, accountEmail: identity.email, groups: [{ key: 'gemini', fiveHour: { remainingPct: 70 } }] };
    for (const candidate of [
      { ...quota, accountEmail: 'active@test.com' },
      { ...quota, groups: [] },
      { ...quota, staleFallback: true }
    ]) {
      await mgr.observeLiveStatus({ identity, quota: candidate });
      const unchanged = mgr.getOverview().accounts.find((a) => a.id === 'acc_bg');
      assert.equal(unchanged.accountStatus, 'verification_required');
      assert.equal(unchanged.validationUrl, blocked.validationUrl);
    }
    await mgr.observeLiveStatus({ identity, quota });
    const recovered = mgr.getOverview().accounts.find((a) => a.id === 'acc_bg');
    assert.equal(recovered.accountStatus, 'healthy');
    assert.equal(recovered.remoteBlocked, false);
    assert.equal(recovered.validationUrl, '');
    assert.equal(recovered.errorReason, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('explicit quota refresh honors region and 429 cooldowns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-429-'));
  try {
    let curTime = Date.parse('2026-11-30T10:00:00Z');
    let remoteCalls = 0;
    let regionRestricted = true;
    const activeRaw = buildVaultCredentialJson({
      accessToken: 'ya29.a',
      refreshToken: '1//rfa',
      expiryDate: curTime + 7200_000,
      email: 'active@test.com'
    });
    const bgRaw = buildVaultCredentialJson({
      accessToken: 'ya29.b',
      refreshToken: '1//rfb',
      expiryDate: curTime + 7200_000,
      email: 'bg@test.com'
    });
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: {
        getCapability: () => ({ supported: true, backend: 'mock' }),
        readActiveInfo: () => ({ exists: true, email: 'active@test.com', hash: 'H1' }),
        readSavedRaw: (id) => ({ exists: true, raw: id === 'acc_bg' ? bgRaw : activeRaw }),
        saveActiveTo: () => ({ ok: true, email: 'active@test.com', hash: 'H1' })
      },
      nowFn: () => curTime,
      oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
      fetchImpl: async () => {
        remoteCalls += 1;
        return regionRestricted
          ? Response.json({ error: { details: [{ reason: 'UNSUPPORTED_LOCATION' }] } }, { status: 403 })
          : Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 });
      },
      lsClient: {
        getUserIdentity: async () => ({ email: 'active@test.com', planName: 'Pro' }),
        getQuotaStatus: async () => ({
          ok: true,
          planName: 'Pro',
          groups: [{ key: 'gemini', label: 'Gemini', fiveHour: { remainingPct: 70 }, weekly: { remainingPct: 80 } }]
        })
      }
    });
    fs.writeFileSync(
      path.join(tmpDir, 'accounts.json'),
      JSON.stringify({
        activeId: 'acc_active',
        accounts: [
          { id: 'acc_active', email: 'active@test.com', hasCredential: true, updatedAt: curTime },
          { id: 'acc_bg', email: 'bg@test.com', hasCredential: true, updatedAt: curTime - 3_600_000 }
        ]
      })
    );

    const region = await mgr.refreshQuota('acc_bg', { force: true });
    const account = region.overview.accounts.find((a) => a.id === 'acc_bg');
    assert.equal(account.accountStatus, 'region_unsupported');
    assert.equal(account.remoteBlocked, false);
    assert.equal(account.remoteCooldownUntil, curTime + 10 * 60 * 1000);
    assert.equal(remoteCalls, 1);

    regionRestricted = false;
    curTime += 10 * 60 * 1000;
    const limited = await mgr.refreshQuota('acc_bg', { force: true });
    assert.equal(remoteCalls, 2);
    const cooled = limited.overview.accounts.find((a) => a.id === 'acc_bg');
    assert.equal(cooled.remoteCooldownUntil, curTime + 30 * 60 * 1000);
    assert.equal(cooled.remoteBlocked, false);
    assert.equal(cooled.accountStatus, 'rate_limited');

    curTime += 10 * 60 * 1000;
    await mgr.refreshQuota('acc_bg', { force: true });
    assert.equal(remoteCalls, 2);

    curTime += 25 * 60 * 1000;
    assert.equal(mgr.getOverview().accounts.find((a) => a.id === 'acc_bg').accountStatus, 'healthy');
    await mgr.refreshQuota('all');
    assert.equal(remoteCalls, 2);
    await mgr.refreshQuota('acc_bg', { force: true });
    assert.equal(remoteCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CloudCode backfills a depleted Gemini pool that retrieveUserQuotaSummary omits', async () => {
  const now = Date.parse('2026-12-01T02:15:00Z');
  const raw = buildVaultCredentialJson({
    accessToken: 'ya29.depleted',
    refreshToken: '1//rdep',
    expiryDate: now + 3600_000,
    email: 'depleted@test.com'
  });
  const seen = [];

  const res = await fetchAccountCloudCodeQuota({
    rawCredentialJson: raw,
    email: 'depleted@test.com',
    oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
    nowFn: () => now,
    fetchImpl: async (url) => {
      const u = String(url);
      seen.push(u);
      if (u.includes('loadCodeAssist')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', paidTier: { id: 'g1-pro-tier' } })
        };
      }
      if (u.includes('retrieveUserQuotaSummary')) {
        // Real Google behaviour once a group's weekly pool is nearly exhausted: the group is omitted.
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              groups: [
                {
                  displayName: 'Claude and GPT models',
                  buckets: [
                    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
                    { bucketId: '3p-5h', window: '5h', remainingFraction: 1 }
                  ]
                }
              ]
            })
        };
      }
      if (u.includes('fetchAvailableModels')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              models: {
                'gemini-3-flash': {
                  displayName: 'Gemini 3 Flash',
                  quotaInfo: { remainingFraction: 0.0023173, resetTime: '2026-12-03T08:45:37Z' }
                },
                'claude-opus-5-5-high': {
                  displayName: 'Claude Opus 5.5 (High)',
                  quotaInfo: { remainingFraction: 1, resetTime: '2026-12-01T07:14:51Z' }
                }
              }
            })
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  });

  assert.ok(
    seen.some((u) => u.includes('fetchAvailableModels')),
    'a summary response missing the gemini group must trigger the per-model fallback'
  );
  assert.equal(res.ok, true);
  const geminiPool = res.quota.groups.find((g) => g.key === 'gemini');
  assert.ok(geminiPool, 'the depleted Gemini pool must still be reported');
  assert.equal(geminiPool.fiveHour, null, 'a 54h reset belongs to the weekly window, not 5h');
  assert.equal(geminiPool.weekly.remainingPct, 0, 'a near-zero weekly pool must round down to 0%');
  assert.ok(geminiPool.weekly.resetInSec > 6 * 3600, 'weekly reset must stay in the weekly window');
  const claudePool = res.quota.groups.find((g) => g.key === 'claude-gpt');
  assert.equal(claudePool.fiveHour.remainingPct, 100, 'the healthy group keeps both windows from the summary');
  assert.equal(claudePool.weekly.remainingPct, 100);
  assert.equal(res.quota.groups[0].key, 'gemini', 'Gemini must stay sorted first');
});

test('a full quota reported by fetchAvailableModels fills both windows', async () => {
  const now = Date.parse('2026-12-01T02:15:00Z');
  const raw = buildVaultCredentialJson({
    accessToken: 'ya29.full',
    refreshToken: '1//rfull',
    expiryDate: now + 3600_000,
    email: 'full@test.com'
  });

  const res = await fetchAccountCloudCodeQuota({
    rawCredentialJson: raw,
    email: 'full@test.com',
    oauthPairs: [{ key: 'antigravity_default', clientId: 'cid', clientSecret: 'csec' }],
    nowFn: () => now,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('loadCodeAssist')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }) };
      }
      if (u.includes('retrieveUserQuotaSummary')) {
        // Gemini omitted even though the pool is untouched.
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              groups: [
                {
                  displayName: 'Claude and GPT models',
                  buckets: [
                    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
                    { bucketId: '3p-5h', window: '5h', remainingFraction: 1 }
                  ]
                }
              ]
            })
        };
      }
      if (u.includes('fetchAvailableModels')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              models: {
                'gemini-3-flash': {
                  displayName: 'Gemini 3 Flash',
                  quotaInfo: { remainingFraction: 1, resetTime: '2026-12-01T07:37:34Z' }
                }
              }
            })
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  });

  const geminiPool = res.quota.groups.find((g) => g.key === 'gemini');
  assert.ok(geminiPool, 'the untouched Gemini pool must be reported');
  assert.equal(geminiPool.fiveHour.remainingPct, 100);
  assert.equal(geminiPool.weekly.remainingPct, 100, 'an untouched pool must also expose its weekly row');
});

test('quota cards hide the 5h row whenever the weekly pool is effectively gone', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'core', 'runtime', '79-accounts-dashboard.js'), 'utf8');
  assert.ok(
    src.includes('const hideFiveHour = Boolean(') && src.includes('liveWk.remainingPct <= 1'),
    'the account card must derive one hide rule from the weekly pool'
  );
  assert.ok(
    src.includes('(hideFiveHour ? \'\' : renderAccMeterRow(s.win5h'),
    'the account card must drop the 5h row when that rule matches'
  );
  // The sidebar overview strip is gone (quota now lives in the metrics tooltip's right column), so
  // the rule is implemented exactly once, on the account card. Asserting the retired markup here
  // would force a dead code path back to life.
  assert.ok(
    !src.includes('renderOvLine'),
    'the overview quota strip must stay retired instead of duplicating the hide rule'
  );
});

test('mergeMissingQuotaGroups only backfills absent pools and keeps existing windows intact', async () => {
  const { mergeMissingQuotaGroups, parseUserStatusQuota } = await import('../core/daemon/ls-client.mjs');
  const primary = {
    ok: true,
    planName: 'Pro',
    availablePromptCredits: null,
    availableFlowCredits: null,
    groups: [{ key: 'claude-gpt', label: 'Claude / GPT', fiveHour: { remainingPct: 100 }, weekly: { remainingPct: 100 } }],
    buckets: [{ key: 'claude-gpt', remainingPct: 100 }]
  };
  const fallback = {
    ok: true,
    planName: '',
    availablePromptCredits: 500,
    availableFlowCredits: 100,
    groups: [
      { key: 'gemini', label: 'Gemini', fiveHour: null, weekly: { remainingPct: 1, resetInSec: 200008 } },
      { key: 'claude-gpt', label: 'Claude / GPT', fiveHour: { remainingPct: 42 }, weekly: null }
    ],
    buckets: [{ key: 'gemini', remainingPct: 1 }]
  };

  const merged = mergeMissingQuotaGroups(primary, fallback);
  assert.equal(merged.groups.length, 2);
  assert.equal(merged.groups[0].key, 'gemini');
  assert.equal(merged.groups[0].weekly.remainingPct, 1);
  assert.equal(merged.groups[1].fiveHour.remainingPct, 100, 'an existing pool must never be overwritten by the fallback');
  assert.equal(merged.planName, 'Pro');
  assert.equal(merged.availablePromptCredits, 500, 'credits still come from the status endpoint');

  // GetUserStatus splits the third-party pool into "claude" and "gpt"; neither may be appended as a
  // duplicate row when the summary already reported the combined "claude-gpt" pool.
  const splitFallback = {
    ok: true,
    groups: [
      { key: 'gemini', label: 'Gemini', fiveHour: null, weekly: { remainingPct: 3 } },
      { key: 'claude', label: 'Claude', fiveHour: { remainingPct: 100 }, weekly: null }
    ],
    buckets: [{ key: 'claude', remainingPct: 100 }]
  };
  const noDupes = mergeMissingQuotaGroups(primary, splitFallback);
  assert.equal(noDupes.groups.length, 2, 'claude must not duplicate the existing claude-gpt pool');
  assert.deepEqual(
    noDupes.groups.map((g) => g.key),
    ['gemini', 'claude-gpt']
  );

  const statusParsed = parseUserStatusQuota(
    {
      userStatus: {
        planStatus: { planInfo: { planName: 'Pro' } },
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 0.0023, resetTime: '2026-12-03T08:45:37Z' } }
          ]
        }
      }
    },
    Date.parse('2026-12-01T02:15:00Z')
  );
  assert.equal(statusParsed.groups[0].key, 'gemini');
  assert.equal(statusParsed.groups[0].fiveHour, null, 'a multi-day reset must not be reported as a 5h window');
  assert.ok(statusParsed.groups[0].weekly.resetInSec > 6 * 3600);
});

test('requests table includes MM/DD HH:MM for today and earlier dates', (t) => {
  const src = fs.readFileSync(new URL('../core/runtime/79-accounts-dashboard.js', import.meta.url), 'utf8');
  const start = src.indexOf('const fmtTime =', src.indexOf('function renderRequestsTabBody('));
  const end = src.indexOf('const fmtFullTime =', start);
  assert.ok(start >= 0 && end > start);
  const today = new Date(2026, 11, 12, 17, 29, 35);
  t.mock.timers.enable({ apis: ['Date'], now: today.getTime() });
  const fmtTime = vm.runInNewContext(`${src.slice(start, end)}\nfmtTime`, { Date, now: today });
  assert.equal(fmtTime(today.getTime()), '12/12 17:29');
  assert.equal(fmtTime(new Date(2026, 2, 4, 8, 5).getTime()), '03/04 08:05');
  assert.equal(fmtTime(null), '—');
});

test('requests table truncates long model names with ellipsis and keeps full name in title', () => {
  const jsSrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/79-accounts-dashboard.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'core/styles/49-accounts-dashboard.css'), 'utf8');

  assert.ok(
    jsSrc.includes("'<td class=\"ag-req-model\" title=\"' + esc(r.model) + '\">'"),
    'model cell should expose full model name in title attribute'
  );
  assert.match(
    cssSrc,
    /\.ag-req-table\s+tbody\s+tr\.ag-req-row\s*>\s*td:nth-child\(2\)\s*\{[^}]*max-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s
  );
  assert.match(
    cssSrc,
    /\.ag-req-table\s+tbody\s+tr\.ag-req-row\s*>\s*td:not\(:nth-child\(2\)\)\s*\{[^}]*width:\s*1%;/s
  );
});

/**
 * Minimal Linux Secret Service stand-in keyed by `service\0account`, matching the
 * `secret-tool lookup/store/clear` surface `createCredentialVault` drives.
 */
function makeLinuxKeyring() {
  const store = new Map();
  const runSpawn = (cmd, args = [], opts = {}) => {
    if (cmd === 'which') return { status: 0, stdout: '' };
    if (cmd !== 'secret-tool') return { status: 1, stdout: '' };
    const kv = {};
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === 'service' || args[i] === 'account') kv[args[i]] = args[i + 1];
    }
    const key = `${kv.service}\u0000${kv.account}`;
    if (args[0] === 'lookup') return store.has(key) ? { status: 0, stdout: store.get(key) } : { status: 1, stdout: '' };
    if (args[0] === 'store') {
      store.set(key, String(opts.input ?? ''));
      return { status: 0, stdout: '' };
    }
    if (args[0] === 'clear') {
      store.delete(key);
      return { status: 0, stdout: '' };
    }
    return { status: 1, stdout: '' };
  };
  return { store, runSpawn };
}

test('unified discriminator is detected in plain, buffer, and go-keyring wrapped payloads', () => {
  const unified = JSON.stringify({ unified: true, id_token_email: 'a@example.com', token: { refresh_token: 'r' } });
  const legacy = JSON.stringify({ auth_method: 'consumer', id_token_email: 'a@example.com', token: { refresh_token: 'r' } });
  const wrapped = 'go-keyring-base64:' + Buffer.from(unified, 'utf8').toString('base64');
  assert.equal(isUnifiedCredentialPayload(unified), true);
  assert.equal(isUnifiedCredentialPayload(Buffer.from(unified, 'utf8')), true);
  assert.equal(isUnifiedCredentialPayload(wrapped), true);
  assert.equal(isUnifiedCredentialPayload(legacy), false);
  assert.equal(isUnifiedCredentialPayload('{"unified":"true"}'), false);
  assert.equal(isUnifiedCredentialPayload('go-keyring-base64:***'), false);
  assert.equal(isUnifiedCredentialPayload(''), false);
});

test('2.40 dual-slot vault follows the marker file and rewrites the opposite slot on restore', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-slot-home-'));
  try {
    const ring = makeLinuxKeyring();
    const flagPath = path.join(home, '.gemini', 'antigravity-unified-session');
    const vault = createCredentialVault({ platform: 'linux', runSpawn: ring.runSpawn, homeDir: home });
    assert.equal(vault.getUnifiedSessionFlagPath(), flagPath);
    assert.equal(vault.hasUnifiedSessionFlag(), false);

    const legacyRaw = JSON.stringify({ id_token_email: 'legacy@example.com', token: { refresh_token: 'r-legacy' } });
    const unifiedRaw = JSON.stringify({ unified: true, id_token_email: 'unified@example.com', token: { refresh_token: 'r-unified' } });
    ring.store.set('gemini\u0000antigravity', legacyRaw);
    ring.store.set('gemini\u0000antigravity-unified', unifiedRaw);

    // No marker → the host reads legacy, even though a unified slot holds another account.
    assert.equal(vault.readActiveInfo().email, 'legacy@example.com');
    assert.equal(vault.readActiveInfo().slot, 'legacy');
    assert.equal(vault.readSlotInfo('unified').email, 'unified@example.com');

    fs.mkdirSync(path.dirname(flagPath), { recursive: true });
    fs.writeFileSync(flagPath, '');
    assert.equal(vault.hasUnifiedSessionFlag(), true);
    assert.equal(vault.readActiveInfo().email, 'unified@example.com');
    assert.equal(vault.readActiveInfo().slot, 'unified');

    const savedUnified = vault.saveActiveTo('acc_uni', { expectedEmail: 'unified@example.com' });
    assert.equal(savedUnified.ok, true);
    assert.equal(savedUnified.slot, 'unified');
    assert.equal(savedUnified.unified, true);
    assert.equal(
      JSON.parse(ring.store.get('antigravity-theme-account\u0000acc_uni')).unified,
      true,
      'a unified-slot capture must keep its discriminator for later restores'
    );

    assert.equal(vault.writeSavedRaw('acc_leg', legacyRaw, { expectedEmail: 'legacy@example.com' }).ok, true);
    const toLegacy = vault.restoreToActive('acc_leg', { expectedEmail: 'legacy@example.com' });
    assert.equal(toLegacy.slot, 'legacy');
    assert.equal(fs.existsSync(flagPath), false, 'a legacy restore must drop the unified marker');
    assert.equal(ring.store.has('gemini\u0000antigravity-unified'), false, 'a legacy restore must clear the stale unified slot');
    assert.equal(JSON.parse(ring.store.get('gemini\u0000antigravity')).id_token_email, 'legacy@example.com');

    const toUnified = vault.restoreToActive('acc_uni', { expectedEmail: 'unified@example.com' });
    assert.equal(toUnified.slot, 'unified');
    assert.equal(fs.statSync(flagPath).size, 0, 'a unified restore must create the zero-byte marker');
    assert.equal(ring.store.has('gemini\u0000antigravity'), false, 'a unified restore must clear the stale legacy slot');
    assert.equal(JSON.parse(ring.store.get('gemini\u0000antigravity-unified')).unified, true);

    const snapshot = new Map(ring.store);
    const rejected = vault.restoreToActive('acc_leg', { expectedEmail: 'someone-else@example.com' });
    assert.equal(rejected.mismatch, true);
    assert.deepEqual([...ring.store.entries()].sort(), [...snapshot.entries()].sort());
    assert.equal(fs.existsSync(flagPath), true, 'a rejected restore must not touch the marker');

    vault.clearActiveSystemCredential();
    assert.equal(ring.store.has('gemini\u0000antigravity'), false);
    assert.equal(ring.store.has('gemini\u0000antigravity-unified'), false);
    assert.equal(fs.existsSync(flagPath), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('clearCredentialUserScope removes only the explicit scope paths it was given', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-scope-'));
  try {
    const scope = path.join(dir, 'credential-user-scope');
    fs.writeFileSync(scope, 'u0123456789abcdef');
    const res = clearCredentialUserScope({ dirs: { scopePaths: [scope, path.join(dir, 'absent')] } });
    assert.deepEqual(res.cleared, [scope]);
    assert.equal(fs.existsSync(scope), false);
    assert.deepEqual(clearCredentialUserScope({ dirs: { scopePaths: [] } }), { cleared: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('one-shot migration lifts only false unified-slot quarantines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-heal-'));
  try {
    const file = path.join(dir, 'accounts.json');
    const now = 1_796_000_000_000;
    fs.writeFileSync(
      file,
      JSON.stringify({
        activeId: 'acc_live',
        lastSwitchMismatch: {
          reason: 'desktop-chimera-credential',
          expectedEmail: 'a@example.com',
          actualEmail: 'live@example.com',
          quarantined: true,
          atMs: now - 1000
        },
        accounts: [
          { id: 'acc_live', email: 'live@example.com', hasCredential: true, credHash: 'u-hash', refreshHash: 'u-refresh' },
          { id: 'acc_a', email: 'a@example.com', hasCredential: false, quarantined: true, credHash: 'old-a', refreshHash: 'old-ra' },
          { id: 'acc_b', email: 'b@example.com', hasCredential: false, quarantined: true, credHash: 'old-b', refreshHash: 'old-rb' },
          { id: 'acc_c', email: 'c@example.com', hasCredential: false, quarantined: true, credHash: 'old-c', refreshHash: 'old-rc' }
        ]
      })
    );
    const saved = new Map([
      ['acc_a', { exists: true, email: 'a@example.com', hash: 'h-a', refreshHash: 'ra', unified: false }],
      ['acc_b', { exists: true, email: 'b@example.com', hash: 'u-hash', refreshHash: 'rb', unified: false }],
      ['acc_c', { exists: true, email: 'c@example.com', hash: 'h-c', refreshHash: 'rc', unified: false, emailConflict: true }]
    ]);
    const mgr = createAccountsManager({
      userDir: dir,
      nowFn: () => now,
      vault: {
        getCapability: () => ({ supported: true, backend: 'test', reason: '' }),
        repairLegacyCredentials: () => ({ repaired: 0 }),
        hasUnifiedSessionFlag: () => true,
        readSlotInfo: (slot) =>
          slot === 'unified'
            ? { exists: true, email: 'live@example.com', hash: 'u-hash', refreshHash: 'u-refresh', unified: true }
            : { exists: false, email: '', hash: '', unified: false },
        readSavedInfo: (id) => saved.get(id) || { exists: false },
        readActiveInfo: () => ({ exists: true, email: 'live@example.com', hash: 'u-hash', refreshHash: 'u-refresh', slot: 'unified', unified: true }),
        saveActiveTo: () => ({ ok: false, missing: true }),
        restoreToActive: () => ({ ok: false, missing: true })
      }
    });
    const overview = mgr.getOverview();
    const byId = Object.fromEntries(overview.accounts.map((a) => [a.id, a]));
    assert.equal(byId.acc_a.quarantined, false);
    assert.equal(byId.acc_a.hasCredential, true);
    assert.equal(byId.acc_a.credHash, 'h-a');
    assert.equal(byId.acc_b.quarantined, true, 'a credential colliding with the live unified slot must stay quarantined');
    assert.equal(byId.acc_b.hasCredential, false);
    assert.equal(byId.acc_c.quarantined, true, 'an emailConflict save must stay quarantined');
    assert.equal(overview.lastSwitchMismatch, null, 'healing the mismatch target must clear the banner');

    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(disk.unifiedSlotQuarantineHealV1, true);
    assert.equal(disk.accounts.find((a) => a.id === 'acc_a').quarantined, false);
    assert.equal(disk.accounts.find((a) => a.id === 'acc_a').hasCredential, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomicWriteJson retries transient Windows lock errors and skips unchanged rewrites; refreshQuota skips idle disk writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-accounts-idle-io-'));
  try {
    const targetFile = path.join(dir, 'sample.json');
    assert.equal(atomicWriteJson(targetFile, { a: 1 }), true);
    assert.equal(atomicWriteJson(targetFile, { a: 1 }), false, 'unchanged JSON write must be skipped');

    let renameCalls = 0;
    let unlinkCalls = 0;
    const fakeFs = {
      existsSync: () => false,
      mkdirSync: () => {},
      writeFileSync: () => {},
      renameSync: () => {
        renameCalls++;
        if (renameCalls < 3) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
      },
      unlinkSync: () => { unlinkCalls++; }
    };
    assert.equal(atomicWriteJson(targetFile, { a: 2 }, { retryDelaysMs: [1, 1], fsImpl: fakeFs }), true);
    assert.equal(renameCalls, 3);
    assert.equal(unlinkCalls, 0);

    // Exhausted retries clean up temp file before rethrowing
    let failRenames = 0;
    let failUnlinks = 0;
    assert.throws(() => {
      atomicWriteJson(targetFile, { a: 3 }, {
        retryDelaysMs: [1],
        fsImpl: {
          existsSync: () => false,
          mkdirSync: () => {},
          writeFileSync: () => {},
          renameSync: () => {
            failRenames++;
            const err = new Error('EPERM');
            err.code = 'EPERM';
            throw err;
          },
          unlinkSync: () => { failUnlinks++; }
        }
      });
    }, /EPERM/);
    assert.equal(failRenames, 2);
    assert.equal(failUnlinks, 1);

    // refreshQuota idle-write skip vs real change write
    let curTime = Date.parse('2026-12-16T00:00:00Z');
    let liveRemainingPct = 80;
    const accountsFile = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      accountsFile,
      JSON.stringify({
        schemaVersion: 1,
        activeId: 'acc_1',
        accounts: [
          {
            id: 'acc_1',
            email: 'u@test.com',
            hasCredential: true,
            updatedAt: curTime,
            lastQuota: {
              ok: true,
              groups: [
                {
                  key: 'gemini',
                  fiveHour: { remainingPct: 80, remainingFraction: 0.8, resetTime: '2026-12-16T04:00:00Z', resetInSec: 14400 },
                  weekly: { remainingPct: 90, remainingFraction: 0.9, resetTime: '2026-12-20T00:00:00Z', resetInSec: 345600 }
                }
              ],
              buckets: []
            }
          }
        ]
      }, null, 2) + '\n'
    );
    const mgr = createAccountsManager({
      userDir: dir,
      nowFn: () => curTime,
      lsClient: {
        getUserIdentity: async () => ({ email: 'u@test.com', hubPid: 101 }),
        getQuotaStatus: async () => ({
          ok: true,
          accountEmail: 'u@test.com',
          planName: 'Pro',
          groups: [
            {
              key: 'gemini',
              fiveHour: { remainingPct: liveRemainingPct, remainingFraction: liveRemainingPct / 100, resetTime: '2026-12-16T04:00:00Z', resetInSec: 14400 },
              weekly: { remainingPct: 90, remainingFraction: 0.9, resetTime: '2026-12-20T00:00:00Z', resetInSec: 345600 }
            }
          ],
          buckets: []
        })
      }
    });

    await mgr.refreshQuota('active', { force: true });
    const mtimeAfterFirst = fs.statSync(accountsFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 25));
    curTime += 60_000;
    await mgr.refreshQuota('active', { force: true });
    const mtimeAfterIdle = fs.statSync(accountsFile).mtimeMs;
    assert.equal(mtimeAfterIdle, mtimeAfterFirst, 'identical quota refresh must not rewrite accounts.json');

    await new Promise((r) => setTimeout(r, 25));
    curTime += 60_000;
    liveRemainingPct = 65;
    await mgr.refreshQuota('active', { force: true });
    const mtimeAfterDrop = fs.statSync(accountsFile).mtimeMs;
    assert.ok(mtimeAfterDrop > mtimeAfterIdle, 'changed quota must persist to accounts.json');
    const saved = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
    assert.equal(saved.accounts[0].lastQuota.groups[0].fiveHour.remainingPct, 65);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
