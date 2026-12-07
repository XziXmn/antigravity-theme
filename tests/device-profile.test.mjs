/**
 * tests/device-profile.test.mjs — Unit & Integration Tests for Per-Account Device Fingerprints
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  generateDeviceProfile,
  normalizeDeviceProfile,
  profilesEqual,
  storageJsonSubpath,
  resolveStoragePath,
  readDeviceProfile,
  writeDeviceProfile,
  listStorageBackups,
  loadGlobalOriginalProfile,
  saveGlobalOriginalProfile
} from '../core/daemon/device-profile.mjs';
import { createAccountsManager } from '../core/daemon/accounts.mjs';
import { extractCredentialEmail, shortCredentialHash } from '../core/daemon/credential-vault.mjs';
import { buildVaultCredentialJson } from '../core/daemon/account-oauth.mjs';

let DatabaseSync = null;
try {
  const mod = await import('node:sqlite').catch(() => null);
  if (mod && typeof mod.DatabaseSync === 'function') DatabaseSync = mod.DatabaseSync;
} catch {}

test('generateDeviceProfile produces valid Antigravity-Manager format fingerprints and normalizes snake_case', () => {
  const p1 = generateDeviceProfile();
  const p2 = generateDeviceProfile();

  assert.match(p1.machineId, /^auth0\|user_[a-z0-9]{32}$/);
  assert.match(p1.macMachineId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(p1.devDeviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(p1.sqmId, /^\{[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/);
  assert.equal(profilesEqual(p1, p2), false, 'two generated profiles must be unique');

  const snake = normalizeDeviceProfile({
    machine_id: p1.machineId,
    mac_machine_id: p1.macMachineId,
    dev_device_id: p1.devDeviceId,
    sqm_id: p1.sqmId
  });
  assert.deepEqual(snake, p1);
  assert.equal(normalizeDeviceProfile({ machineId: 'only-one' }), null);
});

test('writeDeviceProfile auto-creates missing storage.json, preserves existing keys, dual-writes telemetry, and syncs state.vscdb', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dev-profile-'));
  try {
    const storagePath = path.join(tmpDir, 'Antigravity', 'User', 'globalStorage', 'storage.json');
    const profile1 = generateDeviceProfile();

    // 1. Self-heal when directory and storage.json are missing
    const wr1 = writeDeviceProfile(storagePath, profile1, { getDatabaseSync: () => DatabaseSync });
    assert.equal(wr1.ok, true);
    assert.equal(fs.existsSync(storagePath), true);
    assert.deepEqual(readDeviceProfile(storagePath), profile1);

    // 2. Preserve unrelated keys and create backup when requested
    const existing = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    existing.theme = 'codex-pure-white';
    fs.writeFileSync(storagePath, JSON.stringify(existing, null, 2), 'utf8');

    // Create adjacent state.vscdb if node:sqlite is available
    const dbPath = path.join(path.dirname(storagePath), 'state.vscdb');
    if (DatabaseSync) {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);');
      db.close();
    }

    const profile2 = generateDeviceProfile();
    const wr2 = writeDeviceProfile(storagePath, profile2, {
      getDatabaseSync: () => DatabaseSync,
      backup: true
    });
    assert.equal(wr2.ok, true);

    const writtenJson = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    assert.equal(writtenJson.theme, 'codex-pure-white');
    assert.equal(writtenJson.telemetry.machineId, profile2.machineId);
    assert.equal(writtenJson.telemetry.macMachineId, profile2.macMachineId);
    assert.equal(writtenJson.telemetry.devDeviceId, profile2.devDeviceId);
    assert.equal(writtenJson.telemetry.sqmId, profile2.sqmId);
    assert.equal(writtenJson['telemetry.machineId'], profile2.machineId);
    assert.equal(writtenJson['telemetry.macMachineId'], profile2.macMachineId);
    assert.equal(writtenJson['telemetry.devDeviceId'], profile2.devDeviceId);
    assert.equal(writtenJson['telemetry.sqmId'], profile2.sqmId);
    assert.equal(writtenJson['storage.serviceMachineId'], profile2.devDeviceId);

    const backups = listStorageBackups(storagePath);
    assert.equal(backups.length, 1);

    if (DatabaseSync) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = Object.fromEntries(
        db.prepare("SELECT key, value FROM ItemTable WHERE key IN ('storage.serviceMachineId', 'telemetry.serviceMachineId')").all()
          .map((r) => [r.key, r.value])
      );
      db.close();
      assert.equal(rows['storage.serviceMachineId'], profile2.devDeviceId);
      assert.equal(rows['telemetry.serviceMachineId'], profile2.macMachineId);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveStoragePath prefers existing storage.json and falls back to existing app root for fresh installs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dev-resolve-'));
  try {
    // Pass 1: Classic app root exists without storage.json, IDE has storage.json -> prefers existing storage.json
    fs.mkdirSync(path.join(tmpDir, 'Antigravity'), { recursive: true });
    const ideStorage = storageJsonSubpath(path.join(tmpDir, 'Antigravity IDE'));
    fs.mkdirSync(path.dirname(ideStorage), { recursive: true });
    fs.writeFileSync(ideStorage, '{}', 'utf8');

    const resolvedAuto = resolveStoragePath({ channel: 'stable', baseDirs: [tmpDir] });
    assert.equal(resolvedAuto, ideStorage);

    // Strict channel isolation for insiders
    const resolvedInsiders = resolveStoragePath({ channel: 'insiders', baseDirs: [tmpDir] });
    assert.equal(resolvedInsiders, '');

    // Pass 2: Fresh install with only app root folder
    fs.rmSync(path.join(tmpDir, 'Antigravity IDE'), { recursive: true, force: true });
    const freshPath = resolveStoragePath({ channel: 'stable', baseDirs: [tmpDir] });
    assert.equal(freshPath, storageJsonSubpath(path.join(tmpDir, 'Antigravity')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('saveGlobalOriginalProfile is immutable once written', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dev-base-'));
  try {
    const p1 = generateDeviceProfile();
    const p2 = generateDeviceProfile();
    assert.equal(loadGlobalOriginalProfile(tmpDir), null);

    const s1 = saveGlobalOriginalProfile(tmpDir, p1);
    assert.equal(s1.saved, true);
    assert.deepEqual(loadGlobalOriginalProfile(tmpDir), p1);

    const s2 = saveGlobalOriginalProfile(tmpDir, p2);
    assert.equal(s2.saved, false);
    assert.equal(s2.alreadyExists, true);
    assert.deepEqual(loadGlobalOriginalProfile(tmpDir), p1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('accounts manager isolates device fingerprints across capture, switch, history restore/delete, and native add', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-acc-dev-'));
  const hostRoot = path.join(tmpDir, 'host-appdata');
  const storagePath = storageJsonSubpath(path.join(hostRoot, 'Antigravity'));
  try {
    // Seed an initial original fingerprint on disk
    const originalHostProfile = generateDeviceProfile();
    writeDeviceProfile(storagePath, originalHostProfile);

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
      readSavedInfo: (id) => {
        const raw = savedSlots.get(id);
        return raw ? { exists: true, email: extractCredentialEmail(raw), hash: shortCredentialHash(raw) } : { exists: false };
      },
      readSavedRaw: (id) => ({ exists: savedSlots.has(id), raw: savedSlots.get(id) || '' }),
      restoreToActive(id, { expectedEmail }) {
        const raw = savedSlots.get(id);
        if (!raw) return { ok: false, missing: true };
        const email = extractCredentialEmail(raw);
        if (expectedEmail && email !== expectedEmail) return { ok: false, mismatch: true, actualEmail: email };
        activeCredRaw = raw;
        return { ok: true, email, hash: shortCredentialHash(raw), raw };
      },
      clearActiveSystemCredential: () => {
        activeCredRaw = '';
        return { ok: true };
      },
      deleteSaved: (id) => savedSlots.delete(id)
    };

    const relaunchCalls = [];
    const openedFolders = [];
    let now = 1700000000000;
    const mgr = createAccountsManager({
      userDir: tmpDir,
      vault: mockVault,
      getDatabaseSync: () => DatabaseSync,
      deviceStorageOpts: { storagePath },
      nowFn: () => now,
      openDeviceFolder: async (dir) => openedFolders.push(dir),
      relaunchHost: async (opts) => {
        relaunchCalls.push(opts);
        return { ok: true };
      },
      lsClient: {
        getUserIdentity: async () => ({ email: extractCredentialEmail(activeCredRaw), planName: 'Pro' }),
        getQuotaStatus: async () => ({ ok: false })
      }
    });

    // 1. Capture A -> binds originalHostProfile & records immutable global baseline
    const capA = await mgr.captureCurrentAccount();
    assert.deepEqual(capA.account.deviceProfile, originalHostProfile);
    assert.deepEqual(loadGlobalOriginalProfile(tmpDir), originalHostProfile);

    // 2. Capture B on same machine -> since originalHostProfile is already bound to A, B gets a distinct generated fingerprint
    activeCredRaw = buildVaultCredentialJson({ accessToken: 'ya29.b', refreshToken: '1//rfb', email: 'b@test.com' });
    now += 5000;
    const capB = await mgr.captureCurrentAccount();
    assert.ok(capB.account.deviceProfile);
    assert.equal(profilesEqual(capB.account.deviceProfile, capA.account.deviceProfile), false);

    // 3. Switch back to A -> writes A's profile to storage.json and forwards deviceProfile to relaunchHost
    now += 5000;
    const swA = await mgr.switchAccount(capA.account.id, { relaunch: true });
    assert.equal(swA.ok, true);
    assert.equal(swA.deviceProfileApplied, true);
    assert.deepEqual(readDeviceProfile(storagePath), capA.account.deviceProfile);
    assert.deepEqual(relaunchCalls.at(-1)?.deviceProfile, capA.account.deviceProfile);

    // 4. Switch to B -> writes B's isolated profile to storage.json
    now += 5000;
    const swB = await mgr.switchAccount(capB.account.id, { relaunch: true });
    assert.equal(swB.ok, true);
    assert.deepEqual(readDeviceProfile(storagePath), capB.account.deviceProfile);
    assert.deepEqual(relaunchCalls.at(-1)?.deviceProfile, capB.account.deviceProfile);

    // 5. Preview -> Bind custom profile -> History tracking -> Restore -> Delete guards
    const preview = await mgr.dispatchAction({ action: 'preview_device_profile' });
    assert.equal(preview.ok, true);
    assert.ok(normalizeDeviceProfile(preview.profile));

    now += 5000;
    const boundRes = await mgr.dispatchAction({
      action: 'bind_device_profile',
      accountId: capB.account.id,
      mode: 'custom',
      profile: preview.profile,
      label: 'custom-test'
    });
    assert.equal(boundRes.ok, true);
    assert.equal(boundRes.applied, true, 'binding active account applies immediately');
    assert.deepEqual(readDeviceProfile(storagePath), preview.profile);

    const info = await mgr.dispatchAction({ action: 'get_device_profiles', accountId: capB.account.id });
    assert.equal(info.ok, true);
    assert.equal(info.isApplied, true);
    assert.equal(info.history.length, 2);
    assert.deepEqual(info.baseline, originalHostProfile);

    const oldVer = info.history.find((h) => !h.isCurrent);
    const curVer = info.history.find((h) => h.isCurrent);
    assert.ok(oldVer && curVer);

    // Deleting current version or baseline must fail
    await assert.rejects(
      () => mgr.dispatchAction({ action: 'delete_device_version', accountId: capB.account.id, versionId: curVer.id }),
      /Currently bound profile cannot be deleted/
    );
    await assert.rejects(
      () => mgr.dispatchAction({ action: 'delete_device_version', accountId: capB.account.id, versionId: 'baseline' }),
      /Original baseline profile cannot be deleted/
    );

    // Restoring previous version works and updates storage.json for active account
    const restOld = await mgr.dispatchAction({
      action: 'restore_device_version',
      accountId: capB.account.id,
      versionId: oldVer.id
    });
    assert.equal(restOld.ok, true);
    assert.deepEqual(readDeviceProfile(storagePath), oldVer.profile);

    // Now the formerly-current version is inactive and can be deleted
    const delRes = await mgr.dispatchAction({
      action: 'delete_device_version',
      accountId: capB.account.id,
      versionId: curVer.id
    });
    assert.equal(delRes.ok, true);

    // Restoring global original baseline works
    const restBase = await mgr.dispatchAction({
      action: 'restore_device_version',
      accountId: capB.account.id,
      versionId: 'baseline'
    });
    assert.equal(restBase.ok, true);
    assert.deepEqual(readDeviceProfile(storagePath), originalHostProfile);

    // Open storage folder invokes callback with globalStorage directory
    const openRes = await mgr.dispatchAction({ action: 'open_device_folder' });
    assert.equal(openRes.ok, true);
    assert.deepEqual(openedFolders, [path.dirname(storagePath)]);

    // 6. prepare_native_add rotates host storage.json to a fresh isolated fingerprint
    const beforeNative = readDeviceProfile(storagePath);
    const nativeRes = await mgr.dispatchAction({ action: 'prepare_native_add', relaunch: false });
    assert.equal(nativeRes.ok, true);
    const afterNative = readDeviceProfile(storagePath);
    assert.ok(afterNative);
    assert.equal(profilesEqual(beforeNative, afterNative), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('79-accounts-dashboard renders device fingerprint badge and modal interactions', async () => {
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
      style: {},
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
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      }
    };
    return el;
  };

  const body = mkEl('body');
  const pane = mkEl('div');
  pane.id = 'ag-accounts-pane';
  body.appendChild(pane);

  const byId = (id) => {
    const walk = (n) => {
      if (n.id === id) return n;
      for (const ch of n.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(body);
  };

  const profileA = generateDeviceProfile();
  const profilePreview = generateDeviceProfile();
  const calls = [];
  const ctx = {
    window: null,
    document: {
      body,
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      createElement: mkEl,
      getElementById: byId,
      querySelector: () => null,
      querySelectorAll: () => []
    },
    __AG_BOOT_PAYLOAD__: { enabled: true, i18nLocale: 'zh-CN' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  };
  ctx.window = ctx;
  ctx.__agAccountsAction = (raw) => {
    const req = JSON.parse(raw);
    calls.push(req);
    if (req.action === 'get_overview') {
      ctx.__ag_on_accounts_response(req.reqId, {
        ok: true,
        activeId: 'acc_1',
        accounts: [
          {
            id: 'acc_1',
            email: 'alice@example.com',
            isActive: true,
            deviceProfile: profileA,
            hasDeviceProfile: true,
            deviceProfileApplied: true,
            lastQuota: null
          }
        ]
      });
    } else if (req.action === 'get_device_profiles') {
      ctx.__ag_on_accounts_response(req.reqId, {
        ok: true,
        accountId: 'acc_1',
        email: 'alice@example.com',
        currentStorage: profileA,
        boundProfile: profileA,
        baseline: profileA,
        isApplied: true,
        history: [{ id: 'v1', createdAt: Date.now(), label: 'captured', profile: profileA, isCurrent: true }]
      });
    } else if (req.action === 'preview_device_profile') {
      ctx.__ag_on_accounts_response(req.reqId, { ok: true, profile: profilePreview });
    } else if (req.action === 'bind_device_profile') {
      ctx.__ag_on_accounts_response(req.reqId, { ok: true, profile: req.profile, applied: true });
    } else {
      ctx.__ag_on_accounts_response(req.reqId, { ok: true });
    }
  };

  const code = fs.readFileSync(path.join(process.cwd(), 'core', 'runtime', '79-accounts-dashboard.js'), 'utf8');
  vm.runInNewContext(code, ctx);
  try {
    ctx.__ag_on_accounts_tab_active(true, { forceMount: true });
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(pane.innerHTML.includes('data-acc-act="device_fp"'), 'Account card must render device fingerprint trigger');
    assert.ok(pane.innerHTML.includes(profileA.devDeviceId.slice(0, 8)), 'Account card must show short devDeviceId');
    assert.ok(pane.innerHTML.includes('已生效'), 'Applied fingerprint must render active badge');

    // Simulate clicking the device_fp button on the account card
    pane.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) =>
          sel === '[data-acc-act]'
            ? {
                getAttribute: (k) => (k === 'data-acc-act' ? 'device_fp' : k === 'data-acc-id' ? 'acc_1' : null)
              }
            : null
      }
    });
    await new Promise((r) => setTimeout(r, 20));

    const modal = byId('ag-device-modal');
    assert.ok(modal, '#ag-device-modal must mount on document.body');
    assert.equal(modal.getAttribute('data-visible'), '1');
    assert.ok(modal.innerHTML.includes(profileA.machineId));
    assert.ok(modal.innerHTML.includes('独立设备指纹'));

    // Simulate clicking Generate & Bind -> opens preview confirmation
    modal.dispatchEvent({
      type: 'click',
      stopPropagation() {},
      target: {
        closest: (sel) =>
          sel === '[data-fp-act]'
            ? { getAttribute: (k) => (k === 'data-fp-act' ? 'preview_generate' : null) }
            : null
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(modal.innerHTML.includes(profilePreview.machineId), 'Confirm dialog must preview generated machineId');

    // Simulate confirming generation -> dispatches bind_device_profile with preview profile
    modal.dispatchEvent({
      type: 'click',
      stopPropagation() {},
      target: {
        closest: (sel) =>
          sel === '[data-fp-act]'
            ? { getAttribute: (k) => (k === 'data-fp-act' ? 'confirm_generate' : null) }
            : null
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    const bindCall = calls.find((c) => c.action === 'bind_device_profile');
    assert.ok(bindCall);
    assert.deepEqual(bindCall.profile, profilePreview);
  } finally {
    ctx.__ag_accounts_cleanup?.();
  }
});

test('accounts dashboard highlights active account fingerprint mismatch without marking inactive accounts', async () => {
  const mkEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      className: '',
      classList: {
        add(...names) {
          const cur = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) cur.add(n);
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
      style: {},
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
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      }
    };
    return el;
  };

  const body = mkEl('body');
  const pane = mkEl('div');
  pane.id = 'ag-accounts-pane';
  body.appendChild(pane);
  const byId = (id) => {
    const walk = (n) => {
      if (n.id === id) return n;
      for (const ch of n.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(body);
  };

  const profileBound = generateDeviceProfile();
  const profileHost = generateDeviceProfile();
  const profileIdle = generateDeviceProfile();

  const ctx = {
    window: null,
    document: {
      body,
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      createElement: mkEl,
      getElementById: byId,
      querySelector: () => null,
      querySelectorAll: () => []
    },
    __AG_BOOT_PAYLOAD__: { enabled: true, i18nLocale: 'zh-CN' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  };
  ctx.window = ctx;
  ctx.__agAccountsAction = (raw) => {
    const req = JSON.parse(raw);
    if (req.action === 'get_overview') {
      ctx.__ag_on_accounts_response(req.reqId, {
        ok: true,
        activeId: 'acc_active',
        accounts: [
          {
            id: 'acc_active',
            email: 'active@example.com',
            isActive: true,
            deviceProfile: profileBound,
            hasDeviceProfile: true,
            deviceProfileApplied: false,
            lastQuota: null
          },
          {
            id: 'acc_idle',
            email: 'idle@example.com',
            isActive: false,
            deviceProfile: profileIdle,
            hasDeviceProfile: true,
            deviceProfileApplied: false,
            lastQuota: null
          }
        ]
      });
    } else if (req.action === 'get_device_profiles') {
      ctx.__ag_on_accounts_response(req.reqId, {
        ok: true,
        accountId: req.accountId,
        email: 'active@example.com',
        currentStorage: profileHost,
        boundProfile: profileBound,
        baseline: profileHost,
        isApplied: false,
        history: []
      });
    } else {
      ctx.__ag_on_accounts_response(req.reqId, { ok: true });
    }
  };

  const code = fs.readFileSync(path.join(process.cwd(), 'core', 'runtime', '79-accounts-dashboard.js'), 'utf8');
  vm.runInNewContext(code, ctx);
  try {
    ctx.__ag_on_accounts_tab_active(true, { forceMount: true });
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(pane.innerHTML.includes('ag-acc-fp-badge is-mismatch'), 'Active mismatch must render red mismatch badge');
    assert.ok(pane.innerHTML.includes('指纹错位 · 需应用重启'), 'Active mismatch must render restart hint label');
    assert.ok(pane.innerHTML.includes('切号生效'), 'Inactive account must still render pending-on-switch badge');
    const mismatchCount = pane.innerHTML.split('ag-acc-fp-badge is-mismatch').length - 1;
    assert.equal(mismatchCount, 1, 'Inactive account must not receive mismatch badge');

    pane.dispatchEvent({
      type: 'click',
      target: {
        closest: (sel) =>
          sel === '[data-acc-act]'
            ? {
                getAttribute: (k) => (k === 'data-acc-act' ? 'device_fp' : k === 'data-acc-id' ? 'acc_active' : null)
              }
            : null
      }
    });
    await new Promise((r) => setTimeout(r, 20));

    const modal = byId('ag-device-modal');
    assert.ok(modal, '#ag-device-modal must open for active mismatch account');
    assert.ok(modal.innerHTML.includes('ag-acc-fp-badge is-mismatch'), 'Modal must mirror red mismatch badge for active account');
    assert.ok(modal.innerHTML.includes('指纹错位 · 需应用重启'), 'Modal must display mismatch badge label');
  } finally {
    ctx.__ag_accounts_cleanup?.();
  }
});
