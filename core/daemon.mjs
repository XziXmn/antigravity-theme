#!/usr/bin/env node
/**
 * antigravity-codex-theme · CDP Theme, Localization & Live Telemetry Daemon (core/daemon.mjs)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import {
  ROOT_DIR,
  USER_DIR,
  parseDaemonCliArgs,
  createBundleController
} from './daemon/paths.mjs';
import {
  acquireDaemonPidLock,
  trimLogFileIfOversized,
  trimDaemonLogsIfNeeded,
  createCdpManager
} from './daemon/cdp-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const loadOptionalModule = async (relPath) => {
  const fullPath = path.join(__dirname, relPath);
  if (!fs.existsSync(fullPath)) return null;
  try {
    return await import(`./${relPath}`);
  } catch {
    return null;
  }
};

const protoMod = await loadOptionalModule('daemon/protobuf.mjs');
const lsLogMod = await loadOptionalModule('daemon/ls-log.mjs');
const lsClientMod = await loadOptionalModule('daemon/ls-client.mjs');
const titleUpdaterMod = await loadOptionalModule('daemon/title-updater.mjs');
const credVaultMod = await loadOptionalModule('daemon/credential-vault.mjs');
const accountsMod = await loadOptionalModule('daemon/accounts.mjs');
const accountOauthMod = await loadOptionalModule('daemon/account-oauth.mjs');
const usageAnalyticsMod = await loadOptionalModule('daemon/usage-analytics.mjs');
const cdpLaunchMod = await loadOptionalModule('installer/cdp-launch.mjs');
const sqliteMetricsMod = await loadOptionalModule('daemon/sqlite-metrics.mjs');
const promptSuggestMod = await loadOptionalModule('daemon/prompt-suggest.mjs');
const flowSessionsMod = await loadOptionalModule('flow/sessions.mjs');
const flowProxyMod = await loadOptionalModule('flow/proxy.mjs');
const flowCompactorMod = await loadOptionalModule('flow/compactor.mjs');
const flowAsarMod = await loadOptionalModule('flow/asar-patch.mjs');
const flowPurifyMod = await loadOptionalModule('flow/purify.mjs');
const flowMagpieMod = await loadOptionalModule('flow/magpie-client.mjs');
const flowMagpieBridgeMod = await loadOptionalModule('flow/magpie-bridge.mjs');

const parseProto = protoMod?.parseProto || null;
const parseGenMetadataRow = protoMod?.parseGenMetadataRow || null;
const extractMaxStepIdx = protoMod?.extractMaxStepIdx || null;
const extractProtoLeafStrings = protoMod?.extractProtoLeafStrings || null;
const extractStep17Message = protoMod?.extractStep17Message || null;
const isCancelText = protoMod?.isCancelText || null;
const readRecentLsRetryInfo = lsLogMod?.readRecentLsRetryInfo || null;

let DatabaseSync = null;
try {
  const sqliteMod = await import('node:sqlite').catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === 'function') {
    DatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  DatabaseSync = null;
}

const cliOpts = parseDaemonCliArgs(process.argv.slice(2));

/**
 * Survival guard. While flow.asar-patch is active the daemon owns Antigravity's model endpoint,
 * so an unhandled rejection anywhere in the injection/proxy pipeline must never take the process
 * down: a dead daemon means a dead relay and "Error Loading Models" in the IDE. runner errors get
 * logged loudly and the daemon keeps serving.
 */
function installDaemonSurvivalGuards() {
  process.on('uncaughtException', (err) => {
    console.error('[Daemon] uncaughtException (surviving):', err?.stack || err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[Daemon] unhandledRejection (surviving):', reason?.stack || reason);
  });
}

if (!cliOpts.runOnce) installDaemonSurvivalGuards();

const bundleCtrl = createBundleController({
  safeMode: cliOpts.safeMode,
  cliChannel: cliOpts.cliChannel,
  hasSqlite: Boolean(DatabaseSync && sqliteMetricsMod),
  cliOpts
});

const metricsReader = sqliteMetricsMod
  ? sqliteMetricsMod.createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => bundleCtrl.getState().activeConfig
    })
  : { parseConversationMetrics: () => null };

const promptSuggester = promptSuggestMod
  ? promptSuggestMod.createPromptSuggestionEngine({
      getConfig: () => bundleCtrl.getState().activeConfig,
      runOnce: cliOpts.runOnce,
      listLiveModels: async ({ force = false } = {}) => {
        if (lsClient && typeof lsClient.getAvailableModels === 'function') {
          try {
            const res = await lsClient.getAvailableModels({ force });
            if (res?.ok && Array.isArray(res.families) && res.families.length > 0) {
              return res.families;
            }
          } catch {}
        }
        if (magpieBridge && typeof magpieBridge.getNativeModels === 'function') {
          const native = magpieBridge.getNativeModels();
          if (Array.isArray(native) && native.length > 0 && lsClientMod?.parseLsAvailableModelFamilies) {
            const fake = {
              userStatus: {
                cascadeModelConfigData: {
                  clientModelConfigs: native.map((m) => ({
                    modelId: m.id,
                    label: m.displayName || m.id
                  }))
                }
              }
            };
            return lsClientMod.parseLsAvailableModelFamilies(fake).families;
          }
        }
        return [];
      }
    })
  : null;

let flowEventSink = null;
let activeMainSessionIds = [];
const flowSessionStore = flowSessionsMod
  ? flowSessionsMod.createFlowSessionStore({
      storePath: path.join(USER_DIR, 'flow-sessions.json'),
      getDefaultMode: () => bundleCtrl.getState().activeConfig?.flow?.defaultMode || 'default',
      onChange: (info) => {
        if (typeof flowEventSink === 'function') {
          try {
            flowEventSink({ type: 'session-change', ...info });
          } catch {}
        }
      }
    })
  : null;

const lsClient = lsClientMod ? lsClientMod.createLanguageServerClient() : null;

function openGoogleOAuthUrl(rawUrl) {
  const allowed = accountOauthMod?.isTrustedGoogleSupportUrl(rawUrl) ??
    (typeof rawUrl === 'string' && rawUrl.startsWith('https://accounts.google.com/'));
  if (!allowed) return;
  const url = new URL(rawUrl).href;
  if (process.platform === 'win32') {
    const escaped = url.replace(/'/g, "''");
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `Start-Process -FilePath '${escaped}'`],
      { windowsHide: true },
      () => {}
    );
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

function openLocalFolder(dirPath) {
  const target = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!target || !path.isAbsolute(target)) return;
  if (process.platform === 'win32') {
    execFile('explorer.exe', [target], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [target], () => {});
  } else {
    execFile('xdg-open', [target], () => {});
  }
}

const credVault = credVaultMod ? credVaultMod.createCredentialVault() : null;
const magpieBridge =
  flowMagpieMod && typeof flowMagpieMod.createMagpieBridge === 'function'
    ? flowMagpieMod.createMagpieBridge({
        getConfig: () => bundleCtrl.getState().activeConfig?.magpie || null,
        getApiKey: () =>
          credVault && typeof credVault.readMagpieGatewayKey === 'function'
            ? credVault.readMagpieGatewayKey().key || ''
            : '',
        log: (msg) => console.log(msg)
      })
    : null;

/**
 * Periodic liveness probe for cooled-down models.
 *
 * A cooldown only records that a model refused once, so without this an execution chain would
 * keep using a later model until the timer expired even though the preferred one recovered
 * moments later. Probing turns a cooldown into a temporary degradation that ends as soon as the
 * model answers again. It only looks at models whose cooldown has already run out, and only at
 * the head of the configured chain, so it stays cheap.
 */
let magpieRecoveryTimer = null;
const MAGPIE_RECOVERY_INTERVAL_MS = 60_000;
function syncMagpieRecoveryTimer() {
  const cfg = bundleCtrl.getState().activeConfig;
  const shouldRun =
    Boolean(magpieBridge) &&
    !cliOpts.runOnce &&
    !cliOpts.safeMode &&
    Boolean(cfg?.magpie?.enabled) &&
    Boolean(cfg?.modules?.flow);
  if (!shouldRun) {
    if (magpieRecoveryTimer) {
      clearInterval(magpieRecoveryTimer);
      magpieRecoveryTimer = null;
    }
    return;
  }
  if (magpieRecoveryTimer) return;
  magpieRecoveryTimer = setInterval(() => {
    const magpie = flowMagpieMod?.normalizeMagpieConfig
      ? flowMagpieMod.normalizeMagpieConfig(bundleCtrl.getState().activeConfig?.magpie || {})
      : bundleCtrl.getState().activeConfig?.magpie || {};
    const chain = [magpie.executorModel, ...(magpie.executorQueue || []).map((q) => q && q.model)].filter(Boolean);
    if (chain.length === 0) return;
    void magpieBridge
      .recoverCooledModels({ models: chain, limit: 2, probeIntervalMs: MAGPIE_RECOVERY_INTERVAL_MS })
      .then((res) => {
        if (res && Array.isArray(res.recovered) && res.recovered.length > 0) {
          // Surface the change so an open settings pane can drop the stale cooldown badge.
          if (typeof flowEventSink === 'function') {
            try {
              flowEventSink({ type: 'magpie-cooldown-cleared', models: res.recovered });
            } catch {}
          }
        }
      })
      .catch(() => {});
  }, MAGPIE_RECOVERY_INTERVAL_MS);
  if (typeof magpieRecoveryTimer.unref === 'function') magpieRecoveryTimer.unref();
}
const accountsManager =
  accountsMod && credVault && !cliOpts.runOnce
    ? accountsMod.createAccountsManager({
        userDir: USER_DIR,
        vault: credVault,
        lsClient,
        getDatabaseSync: () => DatabaseSync,
        relaunchHost:
          cdpLaunchMod && typeof cdpLaunchMod.relaunchAntigravityWithCdp === 'function'
            ? async (opts = {}) => {
                const ch = bundleCtrl.getState().activeConfig?.channel || 'auto';
                const res = await cdpLaunchMod.relaunchAntigravityWithCdp({
                  channel: ch,
                  force: Boolean(opts?.force),
                  targetDir: ROOT_DIR,
                  onboardingSync: opts?.onboardingSync || null,
                  vaultVerify: opts?.vaultVerify || null,
                  deviceProfile: opts?.deviceProfile || null,
                  detachedRelaunch: process.platform === 'win32',
                  detectEnvironment: cdpLaunchMod.detectEnvironment,
                  inspectLiveWindow: cdpLaunchMod.inspectLiveWindow
                });
                if (res?.exitCode !== 0 && res?.payload?.ok === false) {
                  return { ok: false, reason: res.payload.reason || res.payload.hint || 'relaunch_failed' };
                }
                return res?.payload || { ok: true };
              }
            : null,
        openExternalUrl: openGoogleOAuthUrl,
        openDeviceFolder: openLocalFolder,
        deviceStorageOpts: () => ({ channel: bundleCtrl.getState().activeConfig?.channel || 'auto' }),
        onBeforeCredentialSwitch: async () => {
          resetCrossAccountRuntimeState();
          if (promptSuggester && typeof promptSuggester.stopAndWait === 'function') {
            await promptSuggester.stopAndWait({ terminateAll: true, timeoutMs: 2500 });
          } else if (promptSuggester && typeof promptSuggester.stop === 'function') {
            promptSuggester.stop({ wantRestart: false, terminateAll: true });
          }
        },
        onActiveAccountChanged: () => {
          resetCrossAccountRuntimeState();
          if (promptSuggester && typeof promptSuggester.stop === 'function') {
            promptSuggester.stop({ wantRestart: true, terminateAll: true });
          }
        },
        log: (msg) => console.log(msg)
      })
    : null;

const usageAnalytics =
  usageAnalyticsMod && !cliOpts.runOnce
    ? usageAnalyticsMod.createUsageAnalytics({
        getDatabaseSync: () => DatabaseSync,
        conversationsDir:
          bundleCtrl.getState().activeEndpoints?.[0]?.conversationsDir ||
          path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
        userDir: USER_DIR
      })
    : null;

let flowProxyCtrl = null;
function resetCrossAccountRuntimeState() {
  try {
    flowProxyCtrl?.resetAccountState?.();
  } catch {}
  try {
    lsClient?.invalidateCache?.();
  } catch {}
  try {
    magpieBridge?.resetNativeState?.();
  } catch {}
}
const autoTitleUpdater =
  titleUpdaterMod && lsClient && !cliOpts.runOnce
    ? titleUpdaterMod.createAutoTitleUpdater({
        getConfig: () => bundleCtrl.getState().activeConfig,
        lsClient,
        generateTitle: async (prompt) => {
          const configuredModel = String(bundleCtrl.getState().activeConfig?.autoTitle?.model || '').trim();
          if (flowProxyCtrl && typeof flowProxyCtrl.callUtilityModel === 'function') {
            try {
              const out = await flowProxyCtrl.callUtilityModel(prompt, { model: configuredModel });
              if (out) return out;
            } catch {}
          }
          if (promptSuggester && typeof promptSuggester.runUtilityPrompt === 'function') {
            return await promptSuggester.runUtilityPrompt(prompt, { model: configuredModel });
          }
          return '';
        },
        log: (msg) => console.log(msg)
      })
    : null;

flowProxyCtrl =
  flowProxyMod && flowSessionStore && !cliOpts.runOnce
    ? flowProxyMod.createFlowProxyController({
        getConfig: () => bundleCtrl.getState().activeConfig?.flow || {},
        getSystemPrompt: () => bundleCtrl.getState().activeConfig?.customSystemPrompt || null,
        getSubagentRouting: () => ({ enabled: false, allowedModels: [] }),
        getMagpieConfig: () => bundleCtrl.getState().activeConfig?.magpie || null,
        getMagpieApiKey: () =>
          credVault && typeof credVault.readMagpieGatewayKey === 'function'
            ? credVault.readMagpieGatewayKey().key || ''
            : '',
        getMagpieBridge: () => magpieBridge,
        getLiveNativeModels: () => {
          const fromLs = lsClient?.getCachedModels?.()?.models;
          if (Array.isArray(fromLs) && fromLs.length > 0) return fromLs.map((m) => m.id).filter(Boolean);
          const fromBridge = magpieBridge?.getNativeModels?.();
          if (Array.isArray(fromBridge) && fromBridge.length > 0) return fromBridge.map((m) => m.id).filter(Boolean);
          return [];
        },
        getActiveMainSessions: () => activeMainSessionIds,
        resolveCascadeId: (id) =>
          typeof metricsReader.resolveCascadeId === 'function'
            ? metricsReader.resolveCascadeId(id, {
                conversationsDir:
                  bundleCtrl.getState().activeEndpoints?.[0]?.conversationsDir ||
                  path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
                candidateCascadeIds: activeMainSessionIds
              })
            : id,
        getContextWindow: (cid, model = '') => {
          if (model) {
            const nativeModel = lsClient?.getCachedModels?.()?.models?.find((entry) => entry.id === model);
            const nativeLimit = Number(nativeModel?.maxTokens || nativeModel?.contextWindow || nativeModel?.maxContextLength);
            if (Number.isFinite(nativeLimit) && nativeLimit > 0) return nativeLimit;
          }
          const sessionLimit = metricsReader.getSessionContextLimit?.(cid) || 0;
          const estimatedLimit = flowCompactorMod?.estimateModelContextWindow?.(model) || 0;
          return model && estimatedLimit > 0 && sessionLimit > estimatedLimit ? 0 : sessionLimit;
        },
        isCascadeBusy: async (cid) => {
          if (!lsClient || typeof lsClient.getCascadeExecutionStatus !== 'function') return false;
          try {
            const st = await lsClient.getCascadeExecutionStatus(cid);
            return Boolean(st?.running);
          } catch {
            return false;
          }
        },
        sessionStore: flowSessionStore,
        compactionDir: path.join(USER_DIR, 'flow-compactions'),
        onEvent: (ev) => {
          // A queue downgrade that actually served the turn becomes the persisted executor choice,
          // so the next turn asks for that model outright instead of having its label rewritten
          // again. Only the orchestrator executor lane is rewritten.
          if (ev?.type === 'magpie-fallback-applied' && ev.role === 'executor') {
            try {
              const patch =
                ev.via === 'magpie'
                  ? { executorModel: String(ev.model || '') }
                  : { executorModel: '' };
              if (ev.via === 'magpie' && ev.effort) {
                patch.defaultEfforts = Object.assign(
                  {},
                  bundleCtrl.getState().activeConfig?.magpie?.defaultEfforts || {},
                  { [String(ev.model || '')]: String(ev.effort) }
                );
              }
              const upd = bundleCtrl.updateUserConfig({ magpie: patch });
              if (upd.ok && magpieBridge) magpieBridge.getCatalogIndex();
            } catch {}
          }
          if (typeof flowEventSink === 'function') {
            try {
              flowEventSink(ev);
            } catch {}
          }
        },
        onMainTurn: (info) => {
          if (autoTitleUpdater) autoTitleUpdater.observeTurn(info);
        },
        log: (msg) => console.log(msg)
      })
    : null;

const flowBackupDir = path.join(USER_DIR, 'flow-backups');

/**
 * Footgun detector: if app.asar still redirects to the local relay while the relay is disabled
 * (module toggled off, plugin disabled, safe mode), every model request in the IDE fails with
 * ECONNREFUSED. Warn once per state change so the log explains the outage instead of staying silent.
 */
let relayDisabledWarningKey = '';
let relayDisabledWarningCheckedAt = 0;
function warnRelayDisabledWithPatchedAsar(cfg) {
  if (!flowAsarMod) return;
  const now = Date.now();
  if (now - relayDisabledWarningCheckedAt < 60000) return;
  relayDisabledWarningCheckedAt = now;
  const port = cfg.flow?.port || 18100;
  let asar = null;
  try {
    asar = flowAsarMod.getAsarPatchStatus({ port, backupDir: flowBackupDir });
  } catch {
    return;
  }
  const key = asar?.patched ? `patched:${asar.port || port}` : '';
  if (key === relayDisabledWarningKey) return;
  relayDisabledWarningKey = key;
  if (!key) return;
  console.warn(
    `[Flow] app.asar 仍改道到 http://127.0.0.1:${asar.port || port}，但本地转发当前是关闭状态：` +
      'IDE 的模型请求会直接连接失败（connection refused）。' +
      '恢复：node install.mjs ensure；还原原始端点：node install.mjs rollback。'
  );
}

/**
 * Re-applies the `app.asar` endpoint rewrite when the relay is active but the patch is gone.
 *
 * An Antigravity update restores the stock `app.asar`, and every model call then fails with
 * `connection refused` until somebody clicks "开启接管" by hand. Self-healing is the difference
 * between "the plugin broke after an update" and "the plugin kept working". Throttled so a locked
 * file (the IDE is running) cannot spam the log on each sync tick.
 */
let asarAutoPatchLastAt = 0;
let asarAutoPatchWarned = false;
function ensureAsarPatchedIfNeeded(cfg) {
  if (!flowAsarMod) return;
  if (process.platform === 'darwin') return; // signing; only the explicit UI action may patch
  if (cfg?.flow?.autoPatchAsar === false) return;
  const now = Date.now();
  if (now - asarAutoPatchLastAt < 60000) return;
  asarAutoPatchLastAt = now;
  const port = cfg.flow?.port || 18100;
  let status = null;
  try {
    status = flowAsarMod.getAsarPatchStatus({ port, backupDir: flowBackupDir });
  } catch {
    return;
  }
  if (!status || !status.found || status.patched) return;
  if (status.status !== 'original') return;
  const res = flowAsarMod.applyAsarPatch({ port, backupDir: flowBackupDir, allowDarwin: false });
  if (res && res.ok) {
    asarAutoPatchWarned = false;
    console.log(
      `[Flow] 已自动接管 app.asar（端口 ${port}）` +
        (res.needsRestart ? '，重启 Antigravity 后生效。' : '。')
    );
    return;
  }
  if (!asarAutoPatchWarned) {
    asarAutoPatchWarned = true;
    console.warn(
      `[Flow] 自动接管 app.asar 失败：${res?.error || 'unknown'}。` +
        '将在 IDE 关闭后自动重试，也可在「设置 → 代理与接管」手动开启。'
    );
  }
}

const flowController =
  flowSessionStore
    ? {
        setEventListener: (fn) => {
          flowEventSink = typeof fn === 'function' ? fn : null;
        },
        setActiveMainSessions: (ids) => {
          if (Array.isArray(ids)) {
            const fresh = ids.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
            const merged = [...fresh];
            for (const oldId of activeMainSessionIds) {
              if (oldId && !merged.includes(oldId)) merged.push(oldId);
            }
            activeMainSessionIds = merged.slice(0, 12);
          }
        },
        syncState: async () => {
          const cfg = bundleCtrl.getState().activeConfig;
          const active = Boolean(!cliOpts.safeMode && !cliOpts.runOnce && cfg.enabled && cfg.modules?.flow);
          if (!active) warnRelayDisabledWithPatchedAsar(cfg);
          else ensureAsarPatchedIfNeeded(cfg);
          syncMagpieRecoveryTimer();
          if (flowProxyCtrl) return await flowProxyCtrl.syncState({ enabled: active });
          return { running: false, port: cfg.flow?.port || 18100, error: '' };
        },
        stop: async () => {
          if (flowProxyCtrl) await flowProxyCtrl.stop();
        },
        getState: ({ cascadeId = '', paneKey = 'main' } = {}) => {
          const cfg = bundleCtrl.getState().activeConfig;
          const flowCfg = cfg.flow || {};
          const proxy = flowProxyCtrl ? flowProxyCtrl.getStatus() : { running: false, port: flowCfg.port || 18100, error: '' };
          const session = flowSessionStore.getSnapshot({ cascadeId, paneKey });
          const asar = flowAsarMod
            ? flowAsarMod.getAsarPatchStatus({ port: flowCfg.port || 18100, backupDir: flowBackupDir })
            : { found: false, patched: false, status: 'unavailable' };
          const liveLs = asar.patched
            ? flowAsarMod.detectLiveLanguageServerEndpoint({ expectedPort: flowCfg.port || 18100 })
            : null;
          return {
            available: true,
            enabled: Boolean(cfg.enabled && cfg.modules?.flow),
            defaultMode: flowCfg.defaultMode || 'default',
            proxy,
            session,
            asar: { ...asar, liveLsRedirected: Boolean(liveLs?.redirected), needsRestart: Boolean(liveLs?.stale) },
            compaction: flowProxyCtrl ? flowProxyCtrl.getCompactionStatus(cascadeId) : null,
            compactConfig: {
              enabled: Boolean(flowCfg.compactEnabled),
              thresholdPct: Number(flowCfg.compactThresholdPct || 70),
              keepTailTokens: Number(flowCfg.compactKeepTailTokens || 20000)
            }
          };
        },
        compactNow: async ({ cascadeId = '' } = {}) => {
          if (!flowProxyCtrl || typeof flowProxyCtrl.compactNow !== 'function') {
            return { ok: false, error: 'flow_proxy_unavailable' };
          }
          return await flowProxyCtrl.compactNow(cascadeId);
        },
        clearCompaction: ({ cascadeId = '' } = {}) => {
          if (!flowProxyCtrl || typeof flowProxyCtrl.clearCompaction !== 'function') {
            return { ok: false, error: 'flow_proxy_unavailable' };
          }
          return flowProxyCtrl.clearCompaction(cascadeId);
        },
        getCompactionStatus: (cascadeId = '') => {
          return flowProxyCtrl && typeof flowProxyCtrl.getCompactionStatus === 'function'
            ? flowProxyCtrl.getCompactionStatus(cascadeId)
            : { active: false, count: 0, inFlight: false, hasSnapshot: false };
        },
        setSessionMode: ({ cascadeId = '', paneKey = 'main', mode, seatOverride } = {}) => {
          return flowSessionStore.setSessionMode({ cascadeId, paneKey, mode, seatOverride });
        },
        claimDraft: ({ cascadeId = '', paneKey = 'main' } = {}) => {
          return flowSessionStore.claimDraftIfNeeded(cascadeId, paneKey);
        },
        scanHotWords: (text) => {
          return flowPurifyMod ? flowPurifyMod.assertSeatSafe(text) : { ok: true, hot: [] };
        },
        applyAsarPatch: ({ allowDarwin = false } = {}) => {
          if (!flowAsarMod) return { ok: false, error: 'asar-patch module unavailable' };
          const cfg = bundleCtrl.getState().activeConfig;
          const res = flowAsarMod.applyAsarPatch({
            port: cfg.flow?.port || 18100,
            backupDir: flowBackupDir,
            allowDarwin
          });
          // An explicit patch means "keep it patched from now on", so self-healing resumes.
          if (res && res.ok && cfg.flow?.autoPatchAsar === false) {
            bundleCtrl.updateUserConfig({ flow: { autoPatchAsar: true } });
          }
          return res;
        },
        rollbackAsarPatch: () => {
          if (!flowAsarMod) return { ok: false, error: 'asar-patch module unavailable' };
          const cfg = bundleCtrl.getState().activeConfig;
          const res = flowAsarMod.rollbackAsarPatch({
            port: cfg.flow?.port || 18100,
            backupDir: flowBackupDir
          });
          // Cancelling the redirect is a deliberate choice: never re-patch it behind the user's back.
          if (res && res.ok) {
            bundleCtrl.updateUserConfig({ flow: { autoPatchAsar: false } });
          }
          return res;
        },
        getMagpieState: () => {
          const rawCfg = bundleCtrl.getState().activeConfig?.magpie || {};
          const config = flowMagpieMod?.normalizeMagpieConfig ? flowMagpieMod.normalizeMagpieConfig(rawCfg) : rawCfg;
          const status = magpieBridge
            ? magpieBridge.getStatus()
            : {
                reachable: false,
                baseUrl: '',
                version: '',
                error: '',
                modelCount: 0,
                models: [],
                injectedModelCount: 0,
                injectedVariantCount: 0,
                slotCount: 0,
                cooldowns: {}
              };
          const keyInfo =
            credVault && typeof credVault.readMagpieGatewayKey === 'function'
              ? credVault.readMagpieGatewayKey()
              : { exists: false, key: '' };
          const rawKey = String(keyInfo.key || '');
          const gatewayKeyMask = rawKey
            ? rawKey.length <= 8
              ? `${rawKey.slice(0, 2)}***`
              : `${rawKey.slice(0, 4)}...${rawKey.slice(-4)}`
            : '';
          return {
            config,
            status: {
              ...status,
              hasGatewayKey: Boolean(keyInfo.exists && rawKey),
              gatewayKeyMask
            }
          };
        },
        probeMagpie: async ({ force = true } = {}) => {
          if (magpieBridge) {
            await magpieBridge.probe({ force });
          }
          return { ok: true, state: flowController.getMagpieState() };
        },
        saveMagpieConfig: async (patch = {}) => {
          if (!flowMagpieMod) return { ok: false, error: 'magpie-client module unavailable' };
          if (credVault) {
            if (patch.clearGatewayKey && typeof credVault.deleteMagpieGatewayKey === 'function') {
              credVault.deleteMagpieGatewayKey();
            } else if (
              typeof patch.gatewayKey === 'string' &&
              patch.gatewayKey.trim() &&
              typeof credVault.writeMagpieGatewayKey === 'function'
            ) {
              credVault.writeMagpieGatewayKey(patch.gatewayKey.trim());
            }
          }
          const cleanPatch = flowMagpieMod.sanitizeMagpiePatch(patch);
          if (Object.keys(cleanPatch).length > 0) {
            const upd = bundleCtrl.updateUserConfig({ magpie: cleanPatch });
            if (!upd.ok) return { ok: false, error: upd.error || 'save_failed' };
          }
          syncMagpieRecoveryTimer();
          const needReprobe = Boolean(
            patch.baseUrl !== undefined ||
              (typeof patch.gatewayKey === 'string' && patch.gatewayKey.trim()) ||
              patch.clearGatewayKey ||
              (magpieBridge && magpieBridge.getCachedModels().length === 0)
          );
          if (magpieBridge) {
            if (needReprobe) {
              await magpieBridge.probe({ force: true });
            } else {
              magpieBridge.getCatalogIndex();
            }
          }
          // Which edits change the conversation model picker. Queue edits and the orchestrator
          // model do not: the picker never lists them, so refreshing the native model list on
          // every "add to queue" click was a multi-second round trip that made the panel feel
          // frozen. injectIntoModelPicker is gone — enabling the gateway implies injection.
          const affectsPicker = Boolean(
            cleanPatch.enabled !== undefined ||
              cleanPatch.syncMode !== undefined ||
              cleanPatch.selectedModels !== undefined ||
              cleanPatch.defaultEfforts !== undefined
          );
          if (affectsPicker && lsClient && typeof lsClient.refreshAvailableModels === 'function') {
            // Detached: the save is authoritative and the picker catches up. Blocking the
            // response on a language-server round trip is what made the panel feel slow.
            void lsClient.refreshAvailableModels().catch(() => {});
          }
          return { ok: true, pickerRefreshed: affectsPicker, state: flowController.getMagpieState() };
        },
        testMagpieModel: async ({ model = '', effort = '' } = {}) => {
          if (!flowMagpieBridgeMod || !magpieBridge) {
            return { ok: false, error: 'magpie-bridge module unavailable' };
          }
          const cleanModel = String(model || '').trim();
          if (!cleanModel) return { ok: false, error: 'model_required' };
          const keyInfo =
            credVault && typeof credVault.readMagpieGatewayKey === 'function'
              ? credVault.readMagpieGatewayKey()
              : { key: '' };
          return await flowMagpieBridgeMod.testMagpieModel({
            baseUrl: magpieBridge.getEffectiveBaseUrl(),
            apiKey: keyInfo.key || flowMagpieMod?.MAGPIE_DEFAULT_AGENT_KEY || 'magpie-antigravity',
            model: cleanModel,
            effort: String(effort || '').trim()
          });
        },
        clearMagpieCooldowns: () => {
          if (magpieBridge && typeof magpieBridge.clearCooldowns === 'function') {
            magpieBridge.clearCooldowns();
          }
          return { ok: true, state: flowController.getMagpieState() };
        },
        refreshNativeModelPicker: async () => {
          if (!lsClient || typeof lsClient.refreshAvailableModels !== 'function') {
            return { ok: false, error: 'ls_client_unavailable' };
          }
          const r = await lsClient.refreshAvailableModels();
          return { ok: Boolean(r?.ok), status: r?.status || 0, error: r?.error || '' };
        }
      }
    : null;

let activePidLock = null;
let syncTimer = null;
let daemonStopping = false;
const userDataWatchers = [];

function watchMacUserData(endpoints) {
  if (process.platform !== 'darwin' || cliOpts.runOnce || cliOpts.safeMode) return;
  const lastWakeByChannel = new Map();
  for (const endpoint of endpoints) {
    if (endpoint.channelInstalled === false || !endpoint.userDataDir) continue;
    try {
      const watcher = fs.watch(endpoint.userDataDir, () => {
        if (daemonStopping || cdpManager.hasConfirmedHost?.(endpoint.channel)) return;
        if (!bundleCtrl.getState().activeConfig.endpoints.some((active) => active.channel === endpoint.channel)) return;
        const nowMs = Date.now();
        if (nowMs - (lastWakeByChannel.get(endpoint.channel) || 0) < 4000) return;
        lastWakeByChannel.set(endpoint.channel, nowMs);
        scheduleNextSync(120);
      });
      watcher.on('error', () => watcher.close());
      watcher.unref();
      userDataWatchers.push(watcher);
    } catch {
      // The channel's directory can disappear while the host updates.
    }
  }
}

function stopSyncLoop() {
  daemonStopping = true;
  for (const watcher of userDataWatchers.splice(0)) watcher.close();
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

function scheduleNextSync(overrideDelayMs = null) {
  if (daemonStopping || cliOpts.runOnce) return;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const delay =
    Number.isFinite(overrideDelayMs) && overrideDelayMs >= 100
      ? overrideDelayMs
      : typeof cdpManager.getNextSyncDelayMs === 'function'
      ? cdpManager.getNextSyncDelayMs()
      : 2500;
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    if (daemonStopping) return;
    try {
      await cdpManager.sync();
    } finally {
      scheduleNextSync();
    }
  }, delay);
}

const cdpManager = createCdpManager({
  bundleCtrl,
  metricsReader,
  promptSuggester,
  flowController,
  lsClient,
  autoTitleUpdater,
  accountsManager,
  usageAnalytics,
  hasSqlite: () => Boolean(DatabaseSync && sqliteMetricsMod),
  runOnce: cliOpts.runOnce,
  safeMode: cliOpts.safeMode,
  getPidLock: () => activePidLock,
  onSuperseded: () => {
    stopSyncLoop();
    process.exit(0);
  },
  onFastWatch: (delayMs) => {
    if (syncTimer) scheduleNextSync(delayMs);
  }
});

export {
  parseProto,
  parseGenMetadataRow,
  extractMaxStepIdx,
  extractProtoLeafStrings,
  extractStep17Message,
  isCancelText,
  readRecentLsRetryInfo,
  trimLogFileIfOversized
};

export function parseConversationMetrics(cascadeId, conversationsDir, extraOpts = {}) {
  bundleCtrl.rebuildBundleIfNeeded();
  return metricsReader.parseConversationMetrics(cascadeId, conversationsDir, extraOpts);
}

export async function startDaemon() {
  if (globalThis.__ag_daemon_started) return;
  globalThis.__ag_daemon_started = true;

  activePidLock = acquireDaemonPidLock(cliOpts.cliChannel, cliOpts.runOnce, () => {
    stopSyncLoop();
    cdpManager.closeAll();
    if (flowController && typeof flowController.stop === 'function') {
      void flowController.stop();
    }
  });
  if (cliOpts.runOnce && promptSuggester && typeof promptSuggester.stop === 'function') {
    process.on('exit', () => {
    promptSuggester.stop({ terminateAll: true });
    if (magpieRecoveryTimer) clearInterval(magpieRecoveryTimer);
  });
  }
  trimDaemonLogsIfNeeded(cliOpts.runOnce);
  bundleCtrl.rebuildBundleIfNeeded();

  const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
  console.log(
    `[Antigravity Codex Daemon] Started (${cachedPatchVersion}) | preset=${activeConfig.preset} | channel=${activeConfig.channel} | sqlite=${Boolean(DatabaseSync)} | safeMode=${cliOpts.safeMode}`
  );
  if (!cliOpts.runOnce && magpieBridge && activeConfig.magpie?.enabled) {
    void magpieBridge.probe({ force: false }).catch(() => {});
    syncMagpieRecoveryTimer();
  }

  await cdpManager.sync();
  if (cliOpts.runOnce) {
    cdpManager.closeAll();
    process.exit(0);
  } else {
    watchMacUserData(activeConfig.endpoints);
    scheduleNextSync();
  }
}

const invokedArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectDaemon =
  invokedArg === path.resolve(__filename) || path.basename(invokedArg) === 'antigravity-codex-daemon.mjs';

if (process.env.AG_DAEMON_LIBRARY !== '1' && isDirectDaemon) {
  await startDaemon();
}
