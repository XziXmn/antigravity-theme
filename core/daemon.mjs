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
  createBundleController,
  loadMagpieModelBudgetsForBoot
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
const flowAsarMod = await loadOptionalModule('flow/asar-patch.mjs');
const flowPurifyMod = await loadOptionalModule('flow/purify.mjs');
const flowMagpieMod = await loadOptionalModule('flow/magpie-client.mjs');
const flowMagpieBridgeMod = await loadOptionalModule('flow/magpie-bridge.mjs');
const flowPresetsMod = await loadOptionalModule('flow/presets-loader.mjs');
const flowLocalPersonasMod = await loadOptionalModule('flow/local-personas.mjs');
const flowLocalPresetsMod = await loadOptionalModule('flow/local-presets.mjs');
const quotaAutoResumeMod = await loadOptionalModule('daemon/quota-auto-resume.mjs');
const taskWatchdogMod = await loadOptionalModule('daemon/task-watchdog.mjs');
const flowWriterLockMod = await loadOptionalModule('flow/prompt-writer-lock.mjs');
const flowArmorBenchMod = await loadOptionalModule('flow/armor-bench.mjs');

const parseProto = protoMod?.parseProto || null;
const parseGenMetadataRow = protoMod?.parseGenMetadataRow || null;
const extractMaxStepIdx = protoMod?.extractMaxStepIdx || null;
const extractProtoLeafStrings = protoMod?.extractProtoLeafStrings || null;
const extractStep17Message = protoMod?.extractStep17Message || null;
const isCancelText = protoMod?.isCancelText || null;
const readRecentLsRetryInfo = lsLogMod?.readRecentLsRetryInfo || null;
const describeWriterLease = flowWriterLockMod?.describeWriterLease || (() => null);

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

/**
 * 会话级上下文窗口覆写表。
 *
 * 宿主只在 `cascadeConfig` 里读窗口上限，而同一个进程里可能同时开着十几个会话，
 * 每个会话想要的窗口档位并不一致（一个是长文精读，一个是随手问答）。所以这里把
 * 覆写挂在 cascadeId 上，只保留最近的 256 个，旧的自动出栈，别让一张表无限长。
 */
const MAX_SESSION_CONTEXT_LIMITS = 256;
const sessionContextLimits = new Map();

function normalizeSessionLimitValue(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function setSessionContextLimit(cid, value) {
  const key = String(cid || '').trim().slice(0, 128);
  if (!key) return 0;
  const n = normalizeSessionLimitValue(value);
  if (sessionContextLimits.has(key)) sessionContextLimits.delete(key);
  if (n > 0) sessionContextLimits.set(key, n);
  while (sessionContextLimits.size > MAX_SESSION_CONTEXT_LIMITS) {
    const oldest = sessionContextLimits.keys().next();
    if (oldest.done) break;
    sessionContextLimits.delete(oldest.value);
  }
  return n;
}

function getSessionContextLimit(cid) {
  const key = String(cid || '').trim();
  if (!key) return 0;
  return sessionContextLimits.get(key) || 0;
}

function syncSessionContextLimits(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') return 0;
  sessionContextLimits.clear();
  let count = 0;
  for (const [k, v] of Object.entries(mapObj)) {
    if (setSessionContextLimit(k, v) > 0) count++;
  }
  return count;
}

// 目录签名纳入窗口值与覆写值摘要：只数条数的话，把某个模型的覆写从 500k 改成 1M 不会失效缓存。
function getMagpieCatalogSignature() {
  try {
    const st = magpieBridge && typeof magpieBridge.getStatus === 'function' ? magpieBridge.getStatus() : null;
    const cfg = bundleCtrl.getState().activeConfig?.magpie || {};
    const overrides = cfg.modelContextOverrides && typeof cfg.modelContextOverrides === 'object' ? cfg.modelContextOverrides : {};
    const ovDigest = Object.keys(overrides)
      .sort()
      .map((k) => `${k}=${overrides[k]}`)
      .join(',');
    const models = (magpieBridge && typeof magpieBridge.getCachedModels === 'function' && magpieBridge.getCachedModels()) || [];
    const winDigest = models
      .map((m) => `${m?.id || ''}:${m?.contextWindow || 0}`)
      .sort()
      .join(',');
    return `${st?.modelCount || 0}:${st?.injectedVariantCount || 0}:${ovDigest}:${winDigest}`;
  } catch {
    return '';
  }
}

function lookupMagpieWindowForMetrics(modelName) {
  try {
    if (!flowMagpieMod || typeof flowMagpieMod.lookupMagpieModelContextWindow !== 'function') return 0;
    return (
      flowMagpieMod.lookupMagpieModelContextWindow(modelName, {
        catalogIndex: magpieBridge && typeof magpieBridge.getCatalogIndex === 'function' ? magpieBridge.getCatalogIndex() : null,
        cachedModels: (magpieBridge && typeof magpieBridge.getCachedModels === 'function' && magpieBridge.getCachedModels()) || [],
        magpieCfg: bundleCtrl.getState().activeConfig?.magpie || null
      }) || 0
    );
  } catch {
    return 0;
  }
}

const metricsReader = sqliteMetricsMod
  ? sqliteMetricsMod.createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => bundleCtrl.getState().activeConfig,
      getSessionContextLimit: (cid) => getSessionContextLimit(cid),
      getMagpieContextWindow: (modelName) => lookupMagpieWindowForMetrics(modelName),
      getMagpieCatalogSig: () => getMagpieCatalogSignature()
    })
  : { parseConversationMetrics: () => null };

const promptSuggester = promptSuggestMod
  ? promptSuggestMod.createPromptSuggestionEngine({
      getConfig: () => bundleCtrl.getState().activeConfig,
      getConversationsDirs: () => [...new Set([
        ...bundleCtrl.getState().activeConfig.endpoints.map((ep) => ep.conversationsDir).filter(Boolean),
        path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations')
      ])],
      getBrainDirs: () => [...new Set([
        ...bundleCtrl.getState().activeConfig.endpoints.map((ep) => ep.conversationsDir)
          .filter(Boolean)
          .map((d) => path.join(path.dirname(d), 'brain')),
        path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')
      ])],
      getDatabaseSync: () => DatabaseSync,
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
let broadcastModelBudgetsFn = null;
function pushLiveModelBudgets() {
  if (typeof broadcastModelBudgetsFn !== 'function') return;
  try {
    const budgets = loadMagpieModelBudgetsForBoot(USER_DIR, bundleCtrl.getState().activeConfig?.magpie || {});
    void broadcastModelBudgetsFn(budgets);
  } catch {}
}
const magpieBridge =
  flowMagpieMod && typeof flowMagpieMod.createMagpieBridge === 'function'
    ? flowMagpieMod.createMagpieBridge({
        getConfig: () => bundleCtrl.getState().activeConfig?.magpie || null,
        getApiKey: () =>
          credVault && typeof credVault.readMagpieGatewayKey === 'function'
            ? credVault.readMagpieGatewayKey().key || ''
            : '',
        // Persisting the catalogue + slot assignment is what keeps `MODEL_PLACEHOLDER_Mxxxx`
        // numbers stable across daemon restarts, so a conversation that was mid-turn when the
        // daemon recycled still resolves its model on the very next request.
        cacheFile: path.join(USER_DIR, 'magpie-catalog-cache.json'),
        onCatalogChange: () => pushLiveModelBudgets(),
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
const flowBackupDir = path.join(USER_DIR, 'flow-backups');

function isSystemPromptHookRegistered() {
  try {
    const hooksPath = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
    if (!fs.existsSync(hooksPath)) return false;
    const raw = fs.readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return Boolean(parsed && parsed['ag-theme-system-prompt']);
  } catch {
    return false;
  }
}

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
  // A different account has a different quota pool, so every pending resume would be aimed at the
  // wrong window.
  try {
    quotaAutoResumeCtrl?.resetForAccountChange?.();
  } catch {}
  // A new account also invalidates every queued wake-up: the old session may not even be reachable.
  try {
    taskWatchdogCtrl?.resetForAccountChange?.();
  } catch {}
}

/**
 * Quota auto-resume controller.
 *
 * It is built before the CDP manager because the manager needs to hold a reference to it, while the
 * controller needs a way to type into a page that only the manager can reach. That cycle is broken
 * with one late-bound function pointer: until the manager is constructed, any resume attempt answers
 * `bridge_not_ready` instead of throwing.
 */
let sendResumeToSessionFn = async () => ({ ok: false, reason: 'bridge_not_ready' });
const quotaAutoResumeCtrl =
  quotaAutoResumeMod && typeof quotaAutoResumeMod.createQuotaAutoResumeController === 'function'
    ? quotaAutoResumeMod.createQuotaAutoResumeController({
        getConfig: () => bundleCtrl.getState().activeConfig,
        getDatabaseSync: () => DatabaseSync,
        lsClient,
        sendResumeToSession: (cid, text) => sendResumeToSessionFn(cid, text),
        log: (m) => console.log(m)
      })
    : null;

const taskWatchdogCtrl =
  taskWatchdogMod && typeof taskWatchdogMod.createTaskWatchdogController === 'function'
    ? taskWatchdogMod.createTaskWatchdogController({
        getConfig: () => bundleCtrl.getState().activeConfig,
        getDatabaseSync: () => DatabaseSync,
        sendResumeToSession: (cid, text) => sendResumeToSessionFn(cid, text),
        brainDir: path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
        log: (m) => console.log(m)
      })
    : null;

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
        sessionStore: flowSessionStore,
        // 单写者租约文件：flow-proxy 与 PreInvocation hook 只能有一个写系统提示，
        // 两边握手就靠这个文件里的 `__lease` 条目。
        hookStatePath: path.join(USER_DIR, '.hook-prompt-state.json'),
        userDir: USER_DIR,
        // 只有本地转发真正接管了当前活着的 IDE 时，proxy 才应持有租约；否则立即让位给 Hook 兜底。
        isProxyEffective: () => {
          try {
            const curCfg = bundleCtrl.getState().activeConfig || {};
            if (!curCfg.enabled || !curCfg.modules?.flow) return false;
            if (!flowAsarMod) return true;
            const port = Number(curCfg.flow?.port || 18100);
            const asar = flowAsarMod.getAsarPatchStatus({ port, backupDir: flowBackupDir });
            if (!asar || !asar.patched) return false;
            const liveLs = flowAsarMod.detectLiveLanguageServerEndpoint({ expectedPort: port });
            return !(liveLs && liveLs.stale);
          } catch {
            return false;
          }
        },
        // 上下文上限的四档现状：全局档位、当前生效值、以及每个会话的单独覆盖。
        // 诊断台拿它跟窗口标签对账，避免 UI 显示的档位和后端实际盖章不一致。
        getContextLimitSnapshot: () => {
          try {
            const active = bundleCtrl.getState().activeConfig || {};
            return {
              // manualContextLimit 是 paths.mjs 已经派生的数值档位（auto 时为 0），
              // 直接取它就不会在 auto 档上算出 NaN。
              globalLimit: Number(active.manualContextLimit || 0),
              contextLimit: active.contextLimit ?? 'auto',
              sessionOverrides: Object.fromEntries(sessionContextLimits)
            };
          } catch {
            return null;
          }
        },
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
          if (flowProxyCtrl) {
            const st = await flowProxyCtrl.syncState({ enabled: active });
            flowProxyCtrl.refreshLease?.();
            return st;
          }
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
          const activePersonaId = String(flowCfg.activeLocalPersona || '').trim();
          let activePersonaName = '';
          if (activePersonaId && flowLocalPersonasMod?.readLocalPersona) {
            const pRes = flowLocalPersonasMod.readLocalPersona(USER_DIR, activePersonaId);
            if (pRes && pRes.ok) activePersonaName = pRes.name || activePersonaId;
          }
          const builtinPersona = flowPresetsMod?.getBuiltinDefaultPersona
            ? flowPresetsMod.getBuiltinDefaultPersona(cfg.i18nLocale || 'zh-CN')
            : { id: '__builtin__', name: '夜枭 (Nyx)', note: '', content: '', head: '', charCount: 0, lang: 'zh-CN' };
          let liveDiag = null;
          try {
            const docSeat = flowProxyCtrl && typeof flowProxyCtrl.getDoctor === 'function'
              ? flowProxyCtrl.getDoctor()?.seat
              : null;
            if (docSeat && typeof docSeat === 'object') {
              liveDiag = {
                mode: String(docSeat.mode || ''),
                channel: String(docSeat.channel || 'none'),
                position: String(docSeat.position || 'none'),
                injectedChars: Number(docSeat.injectedChars || 0),
                autoPresets: Array.isArray(docSeat.autoPresets) ? docSeat.autoPresets.slice() : [],
                personaSource: String(docSeat.personaSource || 'none'),
                personaName: String(docSeat.personaName || ''),
                sanitizedCount: Number(docSeat.sanitizedCount || 0),
                hostStrippedBlocks: Number(docSeat.hostStrippedBlocks || 0),
                verdict: String(docSeat.verdict || ''),
                detail: String(docSeat.detail || ''),
                actions: Array.isArray(docSeat.actions) ? docSeat.actions.slice() : []
              };
            }
          } catch {
            liveDiag = null;
          }
          return {
            available: true,
            enabled: Boolean(cfg.enabled && cfg.modules?.flow),
            defaultMode: flowCfg.defaultMode || 'default',
            modeDefaultPresets: { ...(flowCfg.modeDefaultPresets || {}) },
            sanitizeBuiltinPrompts: flowCfg.sanitizeBuiltinPrompts !== false,
            liveDiag,
            proxy,
            session,
            persona: {
              scope: flowCfg.personaScope || 'writing-only',
              activeId: activePersonaId,
              activeName: activePersonaName,
              defaultPersonaEnabled: flowCfg.defaultPersonaEnabled !== false,
              builtinName: builtinPersona.name || '夜枭 (Nyx)',
              builtinPersona,
              hasPersona: Boolean(String(flowCfg.personaFull || flowCfg.writingSeat || '').trim()),
              personaFullChars: String(flowCfg.personaFull || flowCfg.writingSeat || '').length
            },
            asar: { ...asar, liveLsRedirected: Boolean(liveLs?.redirected), needsRestart: Boolean(liveLs?.stale) }
          };
        },
        setSessionMode: ({ cascadeId = '', paneKey = 'main', mode, seatOverride, personaEnabled } = {}) => {
          return flowSessionStore.setSessionMode({ cascadeId, paneKey, mode, seatOverride, personaEnabled });
        },
        claimDraft: ({ cascadeId = '', paneKey = 'main' } = {}) => {
          return flowSessionStore.claimDraftIfNeeded(cascadeId, paneKey);
        },
        scanHotWords: (text, modelFamily = '') => {
          if (!flowPurifyMod) {
            return { ok: true, hot: [], hits: [], level: 'ok', family: modelFamily || 'gemini-strong' };
          }
          // 四级分级只有新接口给得出；旧版 purify 退回二值判定，界面照样能用。
          if (typeof flowPurifyMod.scanHotWordsForFamily === 'function') {
            return flowPurifyMod.scanHotWordsForFamily(text, modelFamily);
          }
          const legacy = flowPurifyMod.assertSeatSafe(text);
          return {
            ok: Boolean(legacy?.ok),
            hot: Array.isArray(legacy?.hot) ? legacy.hot : [],
            hits: [],
            level: legacy?.ok ? 'ok' : 'block',
            family: modelFamily || 'gemini-strong'
          };
        },
        listPresets: (filter = {}) => {
          if (!flowPresetsMod?.listPresets) {
            return { ok: false, items: [], total: 0, error: 'presets_unavailable' };
          }
          const curFlow = bundleCtrl.getState().activeConfig?.flow || {};
          return flowPresetsMod.listPresets({
            ...filter,
            modeDefaultPresets: curFlow.modeDefaultPresets || null,
            userDir: USER_DIR
          });
        },
        setModeDefaultPreset: ({ mode = '', presetId = '' } = {}) => {
          const m = String(mode || '').trim().toLowerCase();
          if (!['engineering', 'writing', 'redteam', 'full'].includes(m)) {
            return { ok: false, error: 'invalid_mode' };
          }
          const id = String(presetId ?? '').trim();
          if (id) {
            const found = flowPresetsMod?.readPresetById ? flowPresetsMod.readPresetById(id, { userDir: USER_DIR }) : null;
            if (!found || !found.ok) return { ok: false, error: 'preset_not_found' };
          }
          bundleCtrl.updateUserConfig({ flow: { modeDefaultPresets: { [m]: id } } });
          const nextFlow = bundleCtrl.getState().activeConfig?.flow || {};
          return { ok: true, mode: m, presetId: id, modeDefaultPresets: { ...(nextFlow.modeDefaultPresets || {}) } };
        },
        readPreset: (id = '') => {
          return flowPresetsMod?.readPresetById
            ? flowPresetsMod.readPresetById(id, { userDir: USER_DIR })
            : { ok: false, error: 'presets_unavailable' };
        },
        handleLocalPresetAction: async (req = {}) => {
          if (!flowLocalPresetsMod) return { ok: false, error: 'local_presets_unavailable' };
          const action = String(req?.action || 'catalog').trim();
          if (action === 'catalog') {
            return flowLocalPresetsMod.getExternalCatalogSummary(USER_DIR);
          }
          if (action === 'sync') {
            const res = await flowLocalPresetsMod.syncExternalPresets(USER_DIR, {
              source: String(req?.source || 'all'),
              ids: Array.isArray(req?.ids) ? req.ids : null
            });
            try { flowPresetsMod?.resetPresetsCache?.(); } catch {}
            return res;
          }
          if (action === 'save') {
            const saved = flowLocalPresetsMod.saveLocalPreset(USER_DIR, {
              id: String(req?.id || ''),
              name: String(req?.name || ''),
              content: String(req?.content || ''),
              domain: String(req?.domain || ''),
              kind: String(req?.kind || ''),
              stage: String(req?.stage || ''),
              targetModels: Array.isArray(req?.targetModels) ? req.targetModels : undefined
            });
            if (!saved || !saved.ok) return saved || { ok: false, error: 'save_failed' };
            try { flowPresetsMod?.resetPresetsCache?.(); } catch {}
            return { ...saved, summary: flowLocalPresetsMod.getExternalCatalogSummary(USER_DIR) };
          }
          if (action === 'delete') {
            const id = String(req?.id || '').trim();
            const delRes = flowLocalPresetsMod.deleteLocalPreset(USER_DIR, id);
            if (!delRes || !delRes.ok) return delRes || { ok: false, error: 'delete_failed' };
            const curModeDefaults = bundleCtrl.getState().activeConfig?.flow?.modeDefaultPresets || {};
            const patch = {};
            for (const [k, v] of Object.entries(curModeDefaults)) {
              if (String(v || '') === id) patch[k] = '';
            }
            if (Object.keys(patch).length > 0) {
              bundleCtrl.updateUserConfig({ flow: { modeDefaultPresets: patch } });
            }
            try { flowPresetsMod?.resetPresetsCache?.(); } catch {}
            return { ok: true, id, summary: flowLocalPresetsMod.getExternalCatalogSummary(USER_DIR) };
          }
          return { ok: false, error: 'unknown_preset_action' };
        },
        handlePersonaAction: (req = {}) => {
          if (!flowLocalPersonasMod) return { ok: false, error: 'local_personas_unavailable' };
          const action = String(req?.action || 'list').trim();
          const buildSummary = () => {
            const cfg = bundleCtrl.getState().activeConfig;
            const flowCfg = cfg.flow || {};
            const listed = flowLocalPersonasMod.listLocalPersonas(USER_DIR);
            const activeId = String(flowCfg.activeLocalPersona || '').trim();
            const activeItem = listed.items.find((x) => x.id === activeId) || null;
            const builtinPersona = flowPresetsMod?.getBuiltinDefaultPersona
              ? flowPresetsMod.getBuiltinDefaultPersona(cfg.i18nLocale || 'zh-CN')
              : { id: '__builtin__', name: '夜枭 (Nyx)', note: '', content: '', head: '', charCount: 0, lang: 'zh-CN' };
            return {
              ok: true,
              dir: listed.dir,
              items: listed.items,
              activeId,
              activeName: activeItem ? activeItem.name : '',
              personaScope: flowCfg.personaScope || 'writing-only',
              defaultPersonaEnabled: flowCfg.defaultPersonaEnabled !== false,
              builtinPersona,
              hasPersona: Boolean(String(flowCfg.personaFull || flowCfg.writingSeat || '').trim()),
              personaFullChars: String(flowCfg.personaFull || flowCfg.writingSeat || '').length
            };
          };

          if (action === 'list') return buildSummary();
          if (action === 'read') {
            return flowLocalPersonasMod.readLocalPersona(USER_DIR, String(req?.id || ''));
          }
          if (action === 'setScope') {
            const scope = String(req?.scope || '').trim();
            if (!['writing-only', 'always', 'off'].includes(scope)) {
              return { ok: false, error: 'invalid_persona_scope' };
            }
            bundleCtrl.updateUserConfig({ flow: { personaScope: scope } });
            return buildSummary();
          }
          if (action === 'apply') {
            const id = String(req?.id || '').trim();
            const disableDefault = req?.disableDefault === true || id === '__none__';
            if (id === '__builtin__' || (!id && !disableDefault)) {
              // 恢复内置默认人设（夜枭 / Nyx），清空自定义/本地人设并开启默认开关。
              bundleCtrl.updateUserConfig({
                flow: {
                  activeLocalPersona: '',
                  personaFull: '',
                  writingSeat: '',
                  defaultPersonaEnabled: true
                }
              });
              return buildSummary();
            }
            if (disableDefault) {
              // 不使用人设（纯中性）：关闭内置默认人设并清空自定义/本地人设。
              bundleCtrl.updateUserConfig({
                flow: {
                  activeLocalPersona: '',
                  personaFull: '',
                  writingSeat: '',
                  defaultPersonaEnabled: false
                }
              });
              return buildSummary();
            }
            const readRes = flowLocalPersonasMod.readLocalPersona(USER_DIR, id);
            if (!readRes || !readRes.ok) return readRes || { ok: false, error: 'local_persona_not_found' };
            bundleCtrl.updateUserConfig({
              flow: {
                activeLocalPersona: readRes.id,
                personaFull: readRes.content,
                writingSeat: readRes.content
              }
            });
            return { ...buildSummary(), applied: readRes };
          }
          if (action === 'save') {
            const saveRes = flowLocalPersonasMod.saveLocalPersona(USER_DIR, {
              id: String(req?.id || ''),
              name: String(req?.name || ''),
              note: String(req?.note || ''),
              content: String(req?.content || '')
            });
            if (!saveRes || !saveRes.ok) return saveRes || { ok: false, error: 'save_failed' };
            const curActive = String(bundleCtrl.getState().activeConfig?.flow?.activeLocalPersona || '').trim();
            if (req?.apply === true || (curActive && curActive === saveRes.id)) {
              bundleCtrl.updateUserConfig({
                flow: {
                  activeLocalPersona: saveRes.id,
                  personaFull: saveRes.content,
                  writingSeat: saveRes.content
                }
              });
            }
            return { ...buildSummary(), saved: saveRes };
          }
          if (action === 'delete') {
            const id = String(req?.id || '').trim();
            const delRes = flowLocalPersonasMod.deleteLocalPersona(USER_DIR, id);
            if (!delRes || !delRes.ok) return delRes || { ok: false, error: 'delete_failed' };
            const curActive = String(bundleCtrl.getState().activeConfig?.flow?.activeLocalPersona || '').trim();
            if (curActive && curActive === id) {
              bundleCtrl.updateUserConfig({ flow: { activeLocalPersona: '', personaFull: '', writingSeat: '' } });
            }
            return buildSummary();
          }
          return { ok: false, error: 'unknown_persona_action' };
        },
        getDoctor: () => {
          const cfg = bundleCtrl.getState().activeConfig || {};
          const flowCfg = cfg.flow || {};
          const port = Number(flowCfg.port || 18100);
          const proxyStatus = flowProxyCtrl ? flowProxyCtrl.getStatus() : { running: false, port, error: '' };
          const asar = flowAsarMod
            ? flowAsarMod.getAsarPatchStatus({ port, backupDir: flowBackupDir })
            : { found: false, patched: false, status: 'unavailable' };
          const liveLs = asar.patched && flowAsarMod
            ? flowAsarMod.detectLiveLanguageServerEndpoint({ expectedPort: port })
            : null;
          const runtime = {
            flowEnabled: Boolean(cfg.enabled && cfg.modules?.flow),
            proxyRunning: Boolean(proxyStatus?.running),
            proxyPort: port,
            asarPatched: Boolean(asar?.patched),
            liveLsRedirected: Boolean(liveLs?.redirected),
            needsRestart: Boolean(liveLs?.stale),
            promptEnabled: Boolean(cfg.customSystemPrompt?.enabled),
            promptMode: String(cfg.customSystemPrompt?.mode || 'flow-proxy'),
            hookFallbackRegistered: isSystemPromptHookRegistered()
          };
          const live =
            flowProxyCtrl && typeof flowProxyCtrl.getDoctor === 'function' ? flowProxyCtrl.getDoctor() : null;
          if (live && typeof live === 'object') {
            return { ...live, runtime };
          }
          // Proxy not started: assemble the same shape from live sources so diagnostics still describe,
          // lease and fallback state accurately without requiring the relay to be enabled.
          let writerLease = null;
          try {
            const statePath = path.join(USER_DIR, '.hook-prompt-state.json');
            writerLease = describeWriterLease(statePath);
            if (writerLease) writerLease = { ...writerLease, alive: Number(writerLease.msLeft || 0) > 0 };
          } catch {}
          if (!writerLease) writerLease = { owner: 'none', alive: false, msLeft: 0 };
          let globalLimit = 0;
          let contextLimit = 'auto';
          const sessionOverrides = Object.fromEntries(sessionContextLimits);
          try {
            globalLimit = Number(cfg.manualContextLimit || 0);
            contextLimit = cfg.contextLimit ?? 'auto';
          } catch {}
          const checkpointConfig = {
            globalLimit: Number(globalLimit || 0),
            contextLimit: contextLimit === undefined ? 'auto' : contextLimit,
            sessionOverrides
          };
          let lastCompaction = null;
          try {
            lastCompaction =
              flowSessionStore && typeof flowSessionStore.getLastCompaction === 'function'
                ? flowSessionStore.getLastCompaction()
                : null;
          } catch {}
          const modeDefaultPresets = { ...(flowCfg.modeDefaultPresets || {}) };
          return {
            ok: true,
            at: Date.now(),
            checkpointConfig,
            writerLease,
            seat: {
              mode: flowCfg.defaultMode || 'default',
              channel: 'none',
              position: 'none',
              injectedChars: 0,
              model: '',
              autoPresets: [],
              personaSource: 'none',
              personaName: '',
              sanitizedCount: 0,
              hostStrippedBlocks: 0,
              everyTurn: false,
              isSubagent: false,
              configured: {
                seatChannel: flowCfg.seatChannel || 'auto',
                personaScope: flowCfg.personaScope || 'writing-only',
                defaultPersonaEnabled: flowCfg.defaultPersonaEnabled !== false,
                injectStrategy: flowCfg.injectStrategy || 'turn',
                sanitizeBuiltinPrompts: flowCfg.sanitizeBuiltinPrompts !== false,
                modeDefaultPresets,
                seatBudgetPct: Number(flowCfg.seatBudgetPct || 8),
                injectIntervalTurns: Number(flowCfg.injectIntervalTurns || 4),
                maxInjectionsPerTurn: Number(flowCfg.maxInjectionsPerTurn || 2),
                maxRetriesPerStep: Number(flowCfg.maxRetriesPerStep ?? 2),
                modelPattern: flowCfg.modelPattern || '*',
                coreSeatChars: String(flowCfg.coreSeat || '').length,
                personaFullChars: String(flowCfg.personaFull || '').length,
                redteamSeatChars: String(flowCfg.redteamSeat || '').length
              }
            },
            lastCompaction,
            runtime
          };
        },
        runFlowTestAction: async (req = {}) => {
          const action = String(req?.action || 'status').trim();
          const cfg = bundleCtrl.getState().activeConfig || {};
          const flowCfg = cfg.flow || {};
          const port = Number(flowCfg.port || 18100);
          const proxyStatus = flowProxyCtrl ? flowProxyCtrl.getStatus() : { running: false, port, error: '' };
          const asar = flowAsarMod
            ? flowAsarMod.getAsarPatchStatus({ port, backupDir: flowBackupDir })
            : { found: false, patched: false, status: 'unavailable' };
          const liveLs =
            asar?.patched && flowAsarMod
              ? flowAsarMod.detectLiveLanguageServerEndpoint({ expectedPort: port })
              : null;
          let writerLeaseOwner = 'none';
          try {
            const statePath = path.join(USER_DIR, '.hook-prompt-state.json');
            const lease = describeWriterLease(statePath);
            if (lease && Number(lease.msLeft || 0) > 0) writerLeaseOwner = String(lease.owner || 'none');
          } catch {}
          const runtime = {
            flowEnabled: Boolean(cfg.enabled && cfg.modules?.flow),
            proxyRunning: Boolean(proxyStatus?.running),
            proxyPort: port,
            asarPatched: Boolean(asar?.patched),
            liveLsRedirected: Boolean(liveLs?.redirected),
            needsRestart: Boolean(liveLs?.stale),
            writerLeaseOwner,
            hookFallbackRegistered: isSystemPromptHookRegistered()
          };

          if (action === 'status') {
            const liveStatus =
              flowProxyCtrl && typeof flowProxyCtrl.getArmorTestStatus === 'function'
                ? flowProxyCtrl.getArmorTestStatus()
                : null;
            return {
              ok: true,
              ...(liveStatus && typeof liveStatus === 'object' ? liveStatus : {}),
              runtime
            };
          }
          if (action === 'cancel') {
            const snap =
              flowProxyCtrl && typeof flowProxyCtrl.cancelArmorBenchmark === 'function'
                ? flowProxyCtrl.cancelArmorBenchmark()
                : null;
            return { ok: true, ...(snap && typeof snap === 'object' ? snap : {}), runtime };
          }
          if (action === 'effective') {
            const mode = String(req?.mode || 'engineering').trim() || 'engineering';
            const model = String(req?.model || '').trim();
            const live = req?.live === true;
            if (flowProxyCtrl && proxyStatus?.running && typeof flowProxyCtrl.runEffectiveCheck === 'function') {
              const res = await flowProxyCtrl.runEffectiveCheck({ mode, model, live, runtime });
              if (res && typeof res === 'object') return { ...res, runtime };
            }
            if (flowArmorBenchMod && typeof flowArmorBenchMod.runEffectiveCheck === 'function') {
              const offline = await flowArmorBenchMod.runEffectiveCheck({
                flowCfg,
                runtime,
                mode,
                model: model || 'gemini-4-hydrogen-low',
                live: false
              });
              return { ...offline, runtime };
            }
            return { ok: false, error: 'armor_bench_unavailable', runtime };
          }
          if (action === 'benchmark') {
            if (!flowProxyCtrl || !proxyStatus?.running || typeof flowProxyCtrl.startArmorBenchmark !== 'function') {
              return {
                ok: false,
                error: 'proxy_not_running',
                status: {
                  ok: true,
                  running: false,
                  progress: { done: 0, total: 0, currentCaseId: '', phase: 'idle' },
                  runtime
                }
              };
            }
            return await flowProxyCtrl.startArmorBenchmark({
              suite: req?.suite,
              mode: req?.mode,
              model: req?.model,
              compare: req?.compare,
              async: req?.async,
              delayMs: req?.delayMs
            });
          }
          return { ok: false, error: `unknown_action:${action}` };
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
          try { flowProxyCtrl?.refreshLease?.(); } catch {}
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
          try { flowProxyCtrl?.refreshLease?.(); } catch {}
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
          pushLiveModelBudgets();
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
    } catch (err) {
      console.error('[Daemon] Sync tick error:', err?.message || err);
    } finally {
      scheduleNextSync();
    }
  }, delay);
}

/**
 * 渲染进程与 daemon 之间的上下文窗口控制通道。
 *
 * 渲染进程不知道宿主那边到底读到了什么上限，daemon 也不知道用户当前点的是哪一档，
 * 所以四档按钮一旦被点下、或设置页改了全局值，都走这个函数把两边对齐。
 * 返回的对象会原封不动地回传给 `window.__ag_on_ctx_limit_response`。
 */
async function handleContextLimitAction(req) {
  const action = String(req?.action || 'get-state').trim();

  if (action === 'get-state') {
    return {
      ok: true,
      globalLimit: Number(bundleCtrl.getState().activeConfig?.manualContextLimit || 0),
      contextLimit: bundleCtrl.getState().activeConfig?.contextLimit ?? 'auto',
      sessions: Object.fromEntries(sessionContextLimits)
    };
  }

  if (action === 'set-session') {
    const cid = String(req?.cascadeId || '').trim().slice(0, 128);
    if (!cid) return { ok: false, error: 'invalid_cascade_id' };
    const limit = setSessionContextLimit(cid, req?.limit);
    return { ok: true, cascadeId: cid, limit };
  }

  if (action === 'sync-sessions') {
    const count = syncSessionContextLimits(req?.sessions);
    return { ok: true, count };
  }

  if (action === 'set-global') {
    const limit = normalizeSessionLimitValue(req?.limit);
    const upd = bundleCtrl.updateUserConfig({ contextLimit: limit > 0 ? limit : 'auto' });
    // 会话覆写是相对全局档位的偏移量，全局一变就必须清掉，并告知渲染进程同步清空 localStorage。
    sessionContextLimits.clear();
    return {
      ok: Boolean(upd?.ok),
      limit,
      globalLimit: limit,
      resetSessions: true,
      error: upd?.ok ? '' : upd?.error || 'config_write_failed'
    };
  }

  return { ok: false, error: `unknown_action:${action}` };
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
  quotaAutoResumeCtrl,
  taskWatchdogCtrl,
  onContextLimitAction: handleContextLimitAction,
  getSessionContextLimit: (cid) => getSessionContextLimit(cid),
  getMagpieCatalogSig: () => getMagpieCatalogSignature(),
  onSuperseded: () => {
    stopSyncLoop();
    process.exit(0);
  },
  onFastWatch: (delayMs) => {
    if (syncTimer) scheduleNextSync(delayMs);
  }
});

// `sendResumeToSession` lives on the CDP manager, but the controller is built before it so the
// manager can hold a reference. This late binding closes that loop without a circular import.
if (typeof cdpManager.sendResumeToSession === 'function') {
  sendResumeToSessionFn = cdpManager.sendResumeToSession;
}
if (typeof cdpManager.broadcastModelBudgets === 'function') {
  broadcastModelBudgetsFn = (budgets) => cdpManager.broadcastModelBudgets(budgets);
}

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

  try {
    await cdpManager.sync();
  } catch (err) {
    console.error('[Daemon] Initial sync error:', err?.message || err);
  }
  if (cliOpts.runOnce) {
    cdpManager.closeAll();
    process.exit(0);
  } else {
    if (
      magpieBridge &&
      lsClient &&
      typeof lsClient.refreshAvailableModels === 'function' &&
      typeof magpieBridge.setNativeAvailableModels === 'function'
    ) {
      const native = typeof magpieBridge.getNativeModels === 'function' ? magpieBridge.getNativeModels() : [];
      const hasNativeBudget = Array.isArray(native) && native.some((m) => Number(m?.maxTokens) > 0);
      if (!hasNativeBudget) {
        void lsClient
          .refreshAvailableModels({ forceRefresh: false })
          .then((r) => {
            if (r && r.ok && r.availData) {
              magpieBridge.setNativeAvailableModels(r.availData);
            }
          })
          .catch(() => {});
      }
    }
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
