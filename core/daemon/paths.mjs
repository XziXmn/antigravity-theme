/**
 * core/daemon/paths.mjs — Cross-Platform Channel Discovery & Dynamic Bundle Builder
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ALLOWED_ORIGINS, extractJsoncNumberProperty, stripUtf8Bom } from '../shared.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let DEFAULT_CUSTOM_SYSTEM_PROMPT = { enabled: false, mode: 'flow-proxy', text: '', everyInvocation: false };
let DEFAULT_HOOK_AUTO_ALLOW = { enabled: false, mode: 'files' };
let normalizeCustomSystemPrompt = (raw) =>
  Object.assign(
    { enabled: false, mode: 'flow-proxy', text: '', everyInvocation: false },
    raw && typeof raw === 'object' ? raw : {}
  );
let normalizeHookAutoAllow = (raw) => Object.assign({ enabled: false, mode: 'files' }, raw && typeof raw === 'object' ? raw : {});
let sanitizePromptAndHooksPatch = () => {};
let syncSystemPromptAndHooks = () => ({ rulePath: '', hooksPath: '' });

if (fs.existsSync(path.join(__dirname, 'hooks-sync.mjs'))) {
  try {
    const hs = await import('./hooks-sync.mjs');
    if (hs.DEFAULT_CUSTOM_SYSTEM_PROMPT) DEFAULT_CUSTOM_SYSTEM_PROMPT = hs.DEFAULT_CUSTOM_SYSTEM_PROMPT;
    if (hs.DEFAULT_HOOK_AUTO_ALLOW) DEFAULT_HOOK_AUTO_ALLOW = hs.DEFAULT_HOOK_AUTO_ALLOW;
    if (typeof hs.normalizeCustomSystemPrompt === 'function') normalizeCustomSystemPrompt = hs.normalizeCustomSystemPrompt;
    if (typeof hs.normalizeHookAutoAllow === 'function') normalizeHookAutoAllow = hs.normalizeHookAutoAllow;
    if (typeof hs.sanitizePromptAndHooksPatch === 'function') sanitizePromptAndHooksPatch = hs.sanitizePromptAndHooksPatch;
    if (typeof hs.syncSystemPromptAndHooks === 'function') syncSystemPromptAndHooks = hs.syncSystemPromptAndHooks;
  } catch {}
}

let BUILTIN_LIGHTWEIGHT_SEATS_BOOT = null;
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'presets-loader.mjs'))) {
  try {
    const pl = await import('../flow/presets-loader.mjs');
    if (pl.BUILTIN_LIGHTWEIGHT_SEATS) BUILTIN_LIGHTWEIGHT_SEATS_BOOT = pl.BUILTIN_LIGHTWEIGHT_SEATS;
  } catch {}
}

let clampMagpieBudgetBoot = null;
let magpieBaseKeyBoot = null;
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'magpie-client.mjs'))) {
  try {
    const mc = await import('../flow/magpie-client.mjs');
    if (typeof mc.clampMagpieTokenBudget === 'function') clampMagpieBudgetBoot = mc.clampMagpieTokenBudget;
    if (typeof mc.magpieBaseKeyForModel === 'function') magpieBaseKeyBoot = mc.magpieBaseKeyForModel;
  } catch {}
}

export function loadMagpieModelBudgetsForBoot(userDir, magpieCfg) {
  const out = {};
  try {
    const cachePath = path.join(userDir, 'magpie-catalog-cache.json');
    if (!fs.existsSync(cachePath)) return out;
    const raw = JSON.parse(stripUtf8Bom(fs.readFileSync(cachePath, 'utf8')));
    const nativeModels = Array.isArray(raw?.nativeModels) ? raw.nativeModels : [];
    const models = Array.isArray(raw?.models) ? raw.models : [];
    const slotMap = raw?.slotMap && typeof raw.slotMap === 'object' ? raw.slotMap : {};
    const overrides = magpieCfg?.modelContextOverrides && typeof magpieCfg.modelContextOverrides === 'object' ? magpieCfg.modelContextOverrides : {};
    for (const m of nativeModels) {
      if (!m || !m.id) continue;
      const rawCtx = Number(m.maxTokens || 0);
      const rawOut = Number(m.maxOutputTokens || 0);
      if (!Number.isFinite(rawCtx) || rawCtx <= 0) continue;
      if (!Number.isFinite(rawOut) || rawOut < 0 || rawOut >= rawCtx) continue;
      if (rawCtx - rawOut < 8192) continue;
      const entry = { maxTokens: Math.round(rawCtx), maxOutputTokens: Math.round(rawOut) };
      out[m.id] = entry;
      if (m.displayName) out[m.displayName] = entry;
      if (m.placeholder) {
        const ph = String(m.placeholder).trim();
        out[ph] = entry;
        const phMatch = /^MODEL_PLACEHOLDER_M(\d+)$/i.exec(ph);
        if (phMatch) {
          const slotNum = Number(phMatch[1]);
          if (Number.isInteger(slotNum) && slotNum >= 100 && slotNum < 1000) {
            out[1000 + slotNum] = entry;
          }
        }
      }
    }
    for (const m of models) {
      if (!m || !m.id) continue;
      const ov = Number(overrides[m.id] || overrides[m.displayName] || 0);
      const rawCtx = ov > 0 ? ov : Number(m.contextWindow || 0);
      const rawOut = Number(m.maxOutputTokens || 0);
      if (!Number.isFinite(rawCtx) || rawCtx <= 0) continue;
      const budget =
        typeof clampMagpieBudgetBoot === 'function'
          ? clampMagpieBudgetBoot({ contextWindow: rawCtx, maxOutputTokens: rawOut })
          : { contextWindow: Math.round(rawCtx), maxOutputTokens: Math.max(0, Math.round(rawOut)) };
      const entry = { maxTokens: budget.contextWindow, maxOutputTokens: budget.maxOutputTokens };
      out[m.id] = entry;
      if (m.displayName) out[m.displayName] = entry;
      const baseKey = typeof magpieBaseKeyBoot === 'function' ? magpieBaseKeyBoot(m.id) : '';
      if (baseKey) {
        out[baseKey] = entry;
        for (const [vid, slotNum] of Object.entries(slotMap)) {
          if (vid === baseKey || vid.startsWith(`${baseKey}-`)) {
            out[vid] = entry;
            if (Number.isInteger(Number(slotNum))) {
              out[`MODEL_PLACEHOLDER_M${slotNum}`] = entry;
              out[1000 + Number(slotNum)] = entry;
            }
          }
        }
      }
    }
  } catch {}
  return out;
}

let DEFAULT_FLOW_CONFIG = {
  port: 18100,
  upstream: 'https://daily-cloudcode-pa.googleapis.com',
  defaultMode: 'default',
  modelPattern: '*',
  maxContinuations: 3,
  refusalRewrite: true,
  outputChannelHardening: false,
  continuationText: '继续输出正文：从已生成内容的中断处精确续写，不要重复已有内容，不要总结，不要致歉。',
  judgeEnabled: false,
  judgeModel: 'gemini-4-hydrogen-low',
  judgeTimeoutMs: 20000,
  softenEnabled: true,
  dynamicReframeEnabled: true,
  remapEnabled: false,
  remapTargetModel: 'claude-sonnet-5-5-medium',
  systemPromptStrategy: 'keep',
  defaultSeat: '',
  coreSeat: '',
  personaFull: '',
  personaHead: '',
  activeLocalPersona: '',
  defaultPersonaEnabled: true,
  redteamSeat: '',
  personaScope: 'writing-only',
  seatChannel: 'auto',
  seatBudgetPct: 8,
  injectStrategy: 'turn',
  injectIntervalTurns: 4,
  maxInjectionsPerTurn: 2,
  maxRetriesPerStep: 3,
  cloakFingerprints: false,
  stripHostSafetyBlock: false,
  stripRuntimeGuardian: false,
  sanitizeBuiltinPrompts: true,
  modeDefaultPresets: {},
  // 下面三个是旧名，保留是为了让旧配置读上来时不至于多出不确定形状。
  writingSeat: '',
  engineeringSeat: '',
  fullSeat: '',
  autoPatchAsar: true
};
const DEFAULT_PROMPT_SUGGESTION_MODEL = 'gemini-4-hydrogen-low';
let isDeprecatedNativeModel = (model) => /^(?:gemini-3\.8-flash-|gpt-oss-120b-)/i.test(String(model || '').trim());
let normalizeFlowConfig = (raw) => Object.assign({}, DEFAULT_FLOW_CONFIG, raw && typeof raw === 'object' ? raw : {});
let sanitizeFlowPatch = () => {};

if (fs.existsSync(path.join(__dirname, '..', 'flow', 'contract.mjs'))) {
  try {
    const fc = await import('../flow/contract.mjs');
    if (fc.DEFAULT_FLOW_CONFIG) DEFAULT_FLOW_CONFIG = fc.DEFAULT_FLOW_CONFIG;
    if (typeof fc.isDeprecatedNativeModel === 'function') isDeprecatedNativeModel = fc.isDeprecatedNativeModel;
    if (typeof fc.normalizeFlowConfig === 'function') normalizeFlowConfig = fc.normalizeFlowConfig;
    if (typeof fc.sanitizeFlowPatch === 'function') sanitizeFlowPatch = fc.sanitizeFlowPatch;
  } catch {}
}

let DEFAULT_AUTO_TITLE_CONFIG = { enabled: false, turnInterval: 4, minIntervalMin: 5 };
let normalizeAutoTitleConfig = (raw) =>
  Object.assign({ enabled: false, turnInterval: 4, minIntervalMin: 5 }, raw && typeof raw === 'object' ? raw : {});

if (fs.existsSync(path.join(__dirname, 'title-updater.mjs'))) {
  try {
    const tu = await import('./title-updater.mjs');
    if (tu.DEFAULT_AUTO_TITLE_CONFIG) DEFAULT_AUTO_TITLE_CONFIG = tu.DEFAULT_AUTO_TITLE_CONFIG;
    if (typeof tu.normalizeAutoTitleConfig === 'function') normalizeAutoTitleConfig = tu.normalizeAutoTitleConfig;
  } catch {}
}

let DEFAULT_SUBAGENT_ROUTING = { enabled: false, allowedModels: [] };
let normalizeSubagentRouting = (raw) =>
  Object.assign({ enabled: false, allowedModels: [] }, raw && typeof raw === 'object' ? raw : {});
let sanitizeSubagentRoutingPatch = () => {};

if (fs.existsSync(path.join(__dirname, '..', 'flow', 'subagent-routing.mjs'))) {
  try {
    const sr = await import('../flow/subagent-routing.mjs');
    if (sr.DEFAULT_SUBAGENT_ROUTING) DEFAULT_SUBAGENT_ROUTING = sr.DEFAULT_SUBAGENT_ROUTING;
    if (typeof sr.normalizeSubagentRouting === 'function') normalizeSubagentRouting = sr.normalizeSubagentRouting;
    if (typeof sr.sanitizeSubagentRoutingPatch === 'function') sanitizeSubagentRoutingPatch = sr.sanitizeSubagentRoutingPatch;
  } catch {}
}

let DEFAULT_MAGPIE_CONFIG = {
  enabled: false,
  baseUrl: '',
  orchestratorModel: '',
  executorModel: '',
  syncMode: 'all',
  selectedModels: [],
  defaultEfforts: {},
  executorQueue: [],
  fallbackCooldownSec: 120,
  fallbackToNative: true
};
let normalizeMagpieConfig = (raw) =>
  Object.assign(
    {
      enabled: false,
      baseUrl: '',
      orchestratorModel: '',
      executorModel: '',
      syncMode: 'all',
      selectedModels: [],
      defaultEfforts: {},
      executorQueue: [],
      fallbackCooldownSec: 120,
      fallbackToNative: true
    },
    raw && typeof raw === 'object' ? raw : {}
  );
let sanitizeMagpiePatch = (patch) => (patch && typeof patch === 'object' ? patch : {});

if (fs.existsSync(path.join(__dirname, '..', 'flow', 'magpie-client.mjs'))) {
  try {
    const mp = await import('../flow/magpie-client.mjs');
    if (mp.DEFAULT_MAGPIE_CONFIG) DEFAULT_MAGPIE_CONFIG = mp.DEFAULT_MAGPIE_CONFIG;
    if (typeof mp.normalizeMagpieConfig === 'function') normalizeMagpieConfig = mp.normalizeMagpieConfig;
    if (typeof mp.sanitizeMagpiePatch === 'function') sanitizeMagpiePatch = mp.sanitizeMagpiePatch;
  } catch {}
}

let DEFAULT_QUOTA_AUTO_RESUME = {
  enabled: false,
  delayAfterResetSec: 15,
  promptText: '配额已恢复，请从中断处继续未完成的任务。',
  maxPerSession: 3
};
let normalizeQuotaAutoResumeConfig = (raw) =>
  Object.assign(
    { enabled: false, delayAfterResetSec: 15, promptText: '配额已恢复，请从中断处继续未完成的任务。', maxPerSession: 3 },
    raw && typeof raw === 'object' ? raw : {}
  );

if (fs.existsSync(path.join(__dirname, 'quota-auto-resume.mjs'))) {
  try {
    const qr = await import('./quota-auto-resume.mjs');
    if (qr.DEFAULT_QUOTA_AUTO_RESUME) DEFAULT_QUOTA_AUTO_RESUME = qr.DEFAULT_QUOTA_AUTO_RESUME;
    if (typeof qr.normalizeQuotaAutoResumeConfig === 'function') {
      normalizeQuotaAutoResumeConfig = qr.normalizeQuotaAutoResumeConfig;
    }
  } catch {}
}

let DEFAULT_TASK_WATCHDOG = {
  enabled: false,
  idleGraceSec: 25,
  stallAlertSec: 180,
  maxPerSession: 5,
  promptText:
    '上一条后台任务或请求已超时/中断，会话未自动继续。请先检查任务状态（必要时用 manage_task 清理残留后台任务），核实当前进度后从中断处继续未完成的任务。'
};
let normalizeTaskWatchdogConfig = (raw) =>
  Object.assign(
    {
      enabled: false,
      idleGraceSec: 25,
      stallAlertSec: 180,
      maxPerSession: 5,
      promptText:
        '上一条后台任务或请求已超时/中断，会话未自动继续。请先检查任务状态（必要时用 manage_task 清理残留后台任务），核实当前进度后从中断处继续未完成的任务。'
    },
    raw && typeof raw === 'object' ? raw : {}
  );

if (fs.existsSync(path.join(__dirname, 'task-watchdog.mjs'))) {
  try {
    const tw = await import('./task-watchdog.mjs');
    if (tw.DEFAULT_TASK_WATCHDOG) DEFAULT_TASK_WATCHDOG = tw.DEFAULT_TASK_WATCHDOG;
    if (typeof tw.normalizeTaskWatchdogConfig === 'function') {
      normalizeTaskWatchdogConfig = tw.normalizeTaskWatchdogConfig;
    }
  } catch {}
}


export const ROOT_DIR = path.resolve(__dirname, '../..');
export const CORE_DIR = path.join(ROOT_DIR, 'core');
export const I18N_DIR = path.join(CORE_DIR, 'i18n');
export const STYLES_DIR = path.join(CORE_DIR, 'styles');
export const RUNTIME_DIR = path.join(CORE_DIR, 'runtime');
export const USER_DIR = path.join(ROOT_DIR, 'user');

function readBaseVersion() {
  for (const candidate of [path.join(ROOT_DIR, 'package.json'), path.join(CORE_DIR, 'manifest.json')]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const ver = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
      if (ver) return ver;
    } catch {}
  }
  return '1.6.8';
}

export const BASE_VERSION = readBaseVersion();
/** Per-process boot identity: lets the browser bundle tell a daemon restart from a hot rebuild. */
export const DAEMON_BOOT_ID = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;

export const SUPPORTED_I18N_LOCALES = Object.freeze(['zh-CN', 'zh-SG', 'zh-TW', 'en']);
export const AI_LANG_RULE_FILENAME = 'chinese-thinking-and-reply.md';
/** Older managed rule filenames that must be purged so only one language rule is ever active. */
export const LEGACY_AI_LANG_RULE_FILENAMES = Object.freeze(['99_antigravity_codex_lang.md']);

const AI_OUTPUT_RULE_COPY = Object.freeze({
  'zh-CN':
    '请全程使用自然简练的简体中文进行内部思考推理（Thinking）、任务规划（Plan）、执行步骤清单与状态更新（`update_steps` / `update_focus`）、工具步骤摘要（`toolSummary`）、子智能体角色命名及面向用户的回复；代码标识符、API 名称、命令行参数、文件路径与原始报错保持英文原样。',
  'zh-SG':
    '请全程使用简体中文进行内部思考推理（Thinking）、任务规划（Plan）、执行步骤清单与状态更新（`update_steps` / `update_focus`）、工具步骤摘要（`toolSummary`）与面向用户的回复，同时自然保留常见英文技术术语（如 `Agent`、`Subagent`、`Artifact`、`Workspace`、`MCP`、API 与代码标识符）。',
  'zh-TW':
    '請全程使用自然流暢的繁體中文（台灣開發者慣用術語）進行內部思考推理（Thinking）、任務規劃（Plan）、執行步驟清單與狀態更新（`update_steps` / `update_focus`）、工具步驟摘要（`toolSummary`）與面向使用者的回覆；程式碼識別字、API 名稱、命令列參數、檔案路徑與原始錯誤訊息保持英文原樣。'
});

export function normalizeI18nLocale(raw, fallback = 'zh-CN') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const low = s.toLowerCase();
  if (low === 'en' || low === 'en-us' || low === 'english') return 'en';
  if (low === 'zh-sg' || low === 'zh_sg' || low === 'sg') return 'zh-SG';
  if (low === 'zh-tw' || low === 'zh_tw' || low === 'zh-hk' || low === 'zh-hant' || low === 'tw') return 'zh-TW';
  if (low === 'zh' || low === 'zh-cn' || low === 'zh_cn' || low === 'zh-hans' || low === 'cn') return 'zh-CN';
  return fallback;
}

export function syncAgentLanguageRule(localeCode = 'zh-CN', enabled = false, { customHome = '' } = {}) {
  const home = customHome || os.homedir();
  const rulesDir = path.join(home, '.gemini', 'config', 'rules');
  const rulePath = path.join(rulesDir, AI_LANG_RULE_FILENAME);
  const norm = normalizeI18nLocale(localeCode, 'zh-CN');

  const purgeLegacyRules = () => {
    for (const legacyName of LEGACY_AI_LANG_RULE_FILENAMES) {
      const legacyPath = path.join(rulesDir, legacyName);
      try {
        if (fs.existsSync(legacyPath)) fs.unlinkSync(legacyPath);
      } catch {}
    }
  };

  if (!enabled || norm === 'en' || !AI_OUTPUT_RULE_COPY[norm]) {
    try {
      if (fs.existsSync(rulePath)) fs.unlinkSync(rulePath);
    } catch {}
    purgeLegacyRules();
    return '';
  }

  const content = [
    '---',
    'trigger: always_on',
    `description: "Enforce Antigravity AI Chinese thinking, execution steps, and reply language (${norm}). Managed by antigravity-theme."`,
    '---',
    '',
    '<!-- antigravity-theme:syncAiOutputLang -->',
    `# AI Thinking, Steps & Output Language (${norm})`,
    '',
    `- ${AI_OUTPUT_RULE_COPY[norm]}`,
    ''
  ].join('\n');

  try {
    fs.mkdirSync(rulesDir, { recursive: true });
    purgeLegacyRules();
    if (fs.existsSync(rulePath) && fs.readFileSync(rulePath, 'utf8') === content) {
      return rulePath;
    }
    fs.writeFileSync(rulePath, content, 'utf8');
    return rulePath;
  } catch {
    return '';
  }
}

export function parseDaemonCliArgs(argv = process.argv.slice(2)) {
  const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(f + '='));
  const getArg = (flag, fallback = null) => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
    }
    return fallback;
  };
  return {
    safeMode: hasFlag('--safe-mode'),
    runOnce: hasFlag('--once'),
    cliChannel: getArg('--channel', null),
    portFile: getArg('--port-file', ''),
    conversationsDir: getArg('--conversations-dir', '')
  };
}

export function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

export function readTextSafe(filePath, fallback = '') {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

export function getFileMtimeSig(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

export function listSortedFiles(dirPath, ext) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs
      .readdirSync(dirPath)
      .filter((name) => name.endsWith(ext))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => path.join(dirPath, name));
  } catch {
    return [];
  }
}

export function normalizeOverrideDict(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const source = rawObj.exact && typeof rawObj.exact === 'object' ? rawObj.exact : rawObj;
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('_')) continue;
    if (typeof v === 'string') {
      clean[k] = v;
    }
  }
  return clean;
}

export function resolveChannelPaths(singleChannel = 'stable', userCfg = {}, cliOpts = {}) {
  const home = os.homedir();
  const isInsiders = singleChannel === 'insiders';
  const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
  const geminiSubDir = isInsiders ? '.gemini/antigravity-insiders' : '.gemini/antigravity';

  let defaultPortFile;
  if (process.platform === 'darwin') {
    defaultPortFile = path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    defaultPortFile = path.join(appData, appDirName, 'DevToolsActivePort');
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    defaultPortFile = path.join(xdgConfig, appDirName, 'DevToolsActivePort');
  }

  const defaultConvDir = path.join(home, geminiSubDir, 'conversations');
  const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
  const argvPath = path.join(dotDir, 'argv.json');
  let fallbackPort = isInsiders ? 9223 : 9222;
  try {
    if (fs.existsSync(argvPath)) {
      const parsedPort = extractJsoncNumberProperty(fs.readFileSync(argvPath, 'utf8'), 'remote-debugging-port');
      if (parsedPort && parsedPort > 0) fallbackPort = parsedPort;
    }
  } catch {}

  const portFile = cliOpts.portFile || userCfg.portFile || defaultPortFile;
  const lsLogFile =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Logs', appDirName, 'language_server.log')
      : path.join(path.dirname(defaultPortFile), 'logs', 'language_server.log');
  const channelInstalled =
    fs.existsSync(portFile) || fs.existsSync(path.dirname(defaultPortFile)) || fs.existsSync(dotDir);

  return {
    channel: singleChannel,
    portFile,
    userDataDir: path.dirname(defaultPortFile),
    lsLogFile,
    fallbackPort: Number(userCfg.fallbackPort) > 0 ? Number(userCfg.fallbackPort) : fallbackPort,
    channelInstalled,
    conversationsDir: cliOpts.conversationsDir || userCfg.conversationsDir || defaultConvDir
  };
}

export function resolveActiveChannelEndpoints(channelMode = 'auto', userCfg = {}, cliOpts = {}) {
  const explicitPortFile = cliOpts.portFile || userCfg.portFile || '';
  if (explicitPortFile) {
    const ch = channelMode === 'insiders' ? 'insiders' : 'stable';
    return [resolveChannelPaths(ch, userCfg, cliOpts)];
  }
  if (channelMode === 'stable' || channelMode === 'insiders') {
    return [resolveChannelPaths(channelMode, userCfg, cliOpts)];
  }
  return [
    resolveChannelPaths('stable', userCfg, cliOpts),
    resolveChannelPaths('insiders', userCfg, cliOpts)
  ];
}

const EDITABLE_MODULE_KEYS = new Set([
  'theme',
  'i18n',
  'metrics',
  'promptSuggestions',
  'flow',
  'sshRemote',
  'deadlockHealer',
  'zoomShortcuts',
  'cdpAutoRelaunch',
  'customCss',
  'customJs'
]);
const VALID_SSH_HOST_RE = /^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$/;
const VALID_SUGGEST_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;

export function migrateDeprecatedConfigModels(rawCfg) {
  const source = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  const migrated = [];
  const config = { ...source };
  if (isDeprecatedNativeModel(source.promptSuggestionModel)) {
    config.promptSuggestionModel = DEFAULT_PROMPT_SUGGESTION_MODEL;
    migrated.push('promptSuggestionModel');
  }

  const flowDefaults = {
    judgeModel: DEFAULT_FLOW_CONFIG.judgeModel,
    remapTargetModel: DEFAULT_FLOW_CONFIG.remapTargetModel
  };
  for (const [field, value] of Object.entries(flowDefaults)) {
    if (!isDeprecatedNativeModel(source.flow?.[field])) continue;
    if (config.flow === source.flow) config.flow = { ...source.flow };
    config.flow[field] = value;
    migrated.push(`flow.${field}`);
    // A retired remap target should not silently activate routing to a new model.
    if (field === 'remapTargetModel') config.flow.remapEnabled = false;
  }

  const allowed = source.subagentRouting?.allowedModels;
  if (Array.isArray(allowed)) {
    const remaining = allowed.filter((entry) => !isDeprecatedNativeModel(typeof entry === 'string' ? entry : entry?.id));
    if (remaining.length !== allowed.length) {
      config.subagentRouting = { ...source.subagentRouting, allowedModels: remaining };
      migrated.push('subagentRouting.allowedModels');
    }
  }
  const changed = migrated.length > 0;
  return { config: changed ? config : source, changed, migrated };
}

export function sanitizeConfigPatch(currentCfg, patch) {
  const base = currentCfg && typeof currentCfg === 'object' ? JSON.parse(JSON.stringify(currentCfg)) : {};
  if (!patch || typeof patch !== 'object') return base;

  if (patch.modules && typeof patch.modules === 'object') {
    const nextModules = base.modules && typeof base.modules === 'object' ? { ...base.modules } : {};
    for (const [k, v] of Object.entries(patch.modules)) {
      if (EDITABLE_MODULE_KEYS.has(k) && typeof v === 'boolean') {
        nextModules[k] = v;
      }
    }
    base.modules = nextModules;
  }

  if (patch.telemetryLayout === 'compact' || patch.telemetryLayout === 'detailed') {
    base.telemetryLayout = patch.telemetryLayout;
  }
  if (patch.telemetryCacheMode === 'session' || patch.telemetryCacheMode === 'step') {
    base.telemetryCacheMode = patch.telemetryCacheMode;
  }
  if (patch.contextLimit !== undefined) {
    // 'auto' (or 0 / '') hands the denominator back to the telemetry fallback chain.
    const asText = String(patch.contextLimit).trim().toLowerCase();
    const asNum = Number(patch.contextLimit);
    if (asText === 'auto' || asText === '' || asNum === 0) {
      base.contextLimit = 'auto';
    } else if (Number.isFinite(asNum) && asNum >= 8192) {
      base.contextLimit = Math.round(asNum);
    }
  }
  if (typeof patch.compactTypography === 'boolean') {
    base.compactTypography = patch.compactTypography;
  }
  if (typeof patch.compactAuroraFx === 'boolean') {
    base.compactAuroraFx = patch.compactAuroraFx;
  }
  if (patch.quotaAutoResume && typeof patch.quotaAutoResume === 'object') {
    base.quotaAutoResume = normalizeQuotaAutoResumeConfig({
      ...normalizeQuotaAutoResumeConfig(base.quotaAutoResume),
      ...patch.quotaAutoResume
    });
  }
  if (patch.taskWatchdog && typeof patch.taskWatchdog === 'object') {
    base.taskWatchdog = normalizeTaskWatchdogConfig({
      ...normalizeTaskWatchdogConfig(base.taskWatchdog),
      ...patch.taskWatchdog
    });
  }
  if (['quota', 'sessionTokens', 'todayTokens', 'monthTokens', 'monthCost', 'icon'].includes(patch.topbarUsageMetric)) {
    base.topbarUsageMetric = patch.topbarUsageMetric;
  }
  if (typeof patch.showClaudeQuota === 'boolean') {
    base.showClaudeQuota = patch.showClaudeQuota;
  }
  if (typeof patch.i18nLocale === 'string') {
    const loc = normalizeI18nLocale(patch.i18nLocale, '');
    if (loc && SUPPORTED_I18N_LOCALES.includes(loc)) {
      base.i18nLocale = loc;
      if (!base.modules || typeof base.modules !== 'object') base.modules = {};
      if (loc === 'en') {
        base.modules.i18n = false;
      } else {
        base.modules.i18n = true;
      }
    }
  }
  if (typeof patch.syncAiOutputLang === 'boolean') {
    base.syncAiOutputLang = patch.syncAiOutputLang;
  }
  sanitizePromptAndHooksPatch(base, patch);
  sanitizeFlowPatch(base, patch);
  if (patch.autoTitle && typeof patch.autoTitle === 'object') {
    const curAt = normalizeAutoTitleConfig(base.autoTitle);
    base.autoTitle = normalizeAutoTitleConfig({ ...curAt, ...patch.autoTitle });
  }
  sanitizeSubagentRoutingPatch(base, patch);
  if (patch.magpie && typeof patch.magpie === 'object') {
    const curMp = normalizeMagpieConfig(base.magpie);
    base.magpie = normalizeMagpieConfig({ ...curMp, ...sanitizeMagpiePatch(patch.magpie) });
  }
  if (patch.modules && typeof patch.modules.i18n === 'boolean' && patch.modules.i18n === true && base.i18nLocale === 'en') {
    base.i18nLocale = 'zh-CN';
  }
  if (typeof patch.promptSuggestionModel === 'string') {
    const m = patch.promptSuggestionModel.trim();
    if (m && !m.startsWith('-') && VALID_SUGGEST_MODEL_RE.test(m)) {
      base.promptSuggestionModel = m;
    }
  }
  if (Array.isArray(patch.sshHosts)) {
    const out = [];
    const seen = new Set();
    for (const raw of patch.sshHosts) {
      const h = String(raw || '').trim();
      if (!h || h.startsWith('-') || !VALID_SSH_HOST_RE.test(h) || seen.has(h)) continue;
      seen.add(h);
      out.push(h);
      if (out.length >= 32) break;
    }
    base.sshHosts = out;
  }

  return base;
}

export function createBundleController({
  safeMode = false,
  cliChannel = null,
  hasSqlite = false,
  cliOpts = {},
  syncHostRules = null,
  daemonBootId = DAEMON_BOOT_ID
} = {}) {
  // Host-global rule/hook files (~/.gemini/config/rules, ~/.gemini/config/hooks.json) must never be
  // touched by unit tests or library imports: otherwise `npm test` wipes the user's live language rule.
  const allowHostRuleSync =
    syncHostRules === null
      ? !safeMode && process.env.AG_DAEMON_LIBRARY !== '1' && !process.env.NODE_TEST_CONTEXT
      : Boolean(syncHostRules) && !safeMode;
  let cachedBundleSig = '';
  let cachedInjectScript = '';
  let cachedPatchVersion = '';
  let cachedCoreHash = '';
  let activeConfig = {
    enabled: true,
    channel: 'auto',
    preset: 'codex-pure-white',
    i18nLocale: 'zh-CN',
    syncAiOutputLang: false,
    customSystemPrompt: { ...DEFAULT_CUSTOM_SYSTEM_PROMPT },
    hookAutoAllow: { ...DEFAULT_HOOK_AUTO_ALLOW },
    flow: { ...DEFAULT_FLOW_CONFIG },
    autoTitle: { ...DEFAULT_AUTO_TITLE_CONFIG },
    subagentRouting: { ...DEFAULT_SUBAGENT_ROUTING, allowedModels: [] },
    magpie: normalizeMagpieConfig(DEFAULT_MAGPIE_CONFIG),
    telemetryLayout: 'compact',
    telemetryCacheMode: 'session',
    compactTypography: true,
    compactAuroraFx: true,
    quotaAutoResume: { ...DEFAULT_QUOTA_AUTO_RESUME },
    taskWatchdog: { ...DEFAULT_TASK_WATCHDOG },
    topbarUsageMetric: 'quota',
    showClaudeQuota: false,
    contextLimit: 'auto',
    manualContextLimit: 0,
    fallbackContextLimit: 256000,
    promptSuggestionModel: DEFAULT_PROMPT_SUGGESTION_MODEL,
    modules: {
      theme: true,
      i18n: true,
      metrics: Boolean(hasSqlite),
      sshRemote: false,
      promptSuggestions: false,
      flow: true,
      deadlockHealer: true,
      zoomShortcuts: true,
      cdpAutoRelaunch: true,
      customCss: true,
      customJs: true
    },
    sshHosts: [],
    themeVars: {},
    selectors: {},
    allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
    endpoints: []
  };

  function resolveI18nDictPath(localeCode) {
    const loc = normalizeI18nLocale(localeCode, 'zh-CN');
    if (loc === 'en') return '';
    const candidate = path.join(I18N_DIR, `${loc}.json`);
    if (fs.existsSync(candidate)) return candidate;
    return path.join(CORE_DIR, 'i18n.json');
  }

  function rebuildBundleIfNeeded(force = false) {
    const prevVersion = cachedPatchVersion;
    const hadScript = Boolean(cachedInjectScript);
    const styleFiles = listSortedFiles(STYLES_DIR, '.css');
    const runtimeFiles = listSortedFiles(RUNTIME_DIR, '.js');
    const localeFiles = listSortedFiles(I18N_DIR, '.json');
    const coreFiles = [
      ...styleFiles,
      path.join(CORE_DIR, 'i18n.json'),
      ...localeFiles,
      ...runtimeFiles,
      path.join(ROOT_DIR, 'package.json'),
      path.join(CORE_DIR, 'manifest.json')
    ];
    const userFiles = safeMode
      ? []
      : [
          path.join(USER_DIR, 'config.json'),
          path.join(USER_DIR, 'custom.css'),
          path.join(USER_DIR, 'i18n.override.json'),
          path.join(USER_DIR, 'custom.js')
        ];

    const sig =
      coreFiles.map(getFileMtimeSig).join('|') +
      '|' +
      userFiles.map(getFileMtimeSig).join('|') +
      `|safe:${safeMode}|cli:${cliChannel || ''}|sqlite:${hasSqlite}`;

    if (!force && sig === cachedBundleSig && cachedInjectScript) {
      // Self-heal: the managed language rule can be wiped externally (e.g. an older build or a stray
      // cleanup). If the user still has it enabled, restore it even when the bundle itself is cached.
      if (
        allowHostRuleSync &&
        activeConfig?.enabled &&
        activeConfig?.modules?.i18n &&
        activeConfig?.syncAiOutputLang
      ) {
        const rulePath = path.join(os.homedir(), '.gemini', 'config', 'rules', AI_LANG_RULE_FILENAME);
        if (!fs.existsSync(rulePath)) {
          syncAgentLanguageRule(activeConfig.i18nLocale, true);
        }
      }
      return false;
    }

    const userCfg = safeMode ? {} : migrateDeprecatedConfigModels(readJsonSafe(path.join(USER_DIR, 'config.json'), {})).config;
    const enabled = safeMode ? true : userCfg.enabled !== false;
    const channel = cliChannel || userCfg.channel || 'auto';
    const presetRaw = String(userCfg.preset || 'codex-pure-white').trim();
    const preset = presetRaw === 'codex-dark' || presetRaw === 'onyx-dark' ? 'codex-dark' : 'codex-pure-white';
    const telemetryLayout = userCfg.telemetryLayout === 'detailed' ? 'detailed' : 'compact';
    const telemetryCacheMode = userCfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const compactTypography = userCfg.compactTypography !== false;
    const compactAuroraFx = userCfg.compactAuroraFx !== false;
    const quotaAutoResume = safeMode
      ? { ...DEFAULT_QUOTA_AUTO_RESUME }
      : normalizeQuotaAutoResumeConfig(userCfg.quotaAutoResume);
    const taskWatchdog = safeMode
      ? { ...DEFAULT_TASK_WATCHDOG }
      : normalizeTaskWatchdogConfig(userCfg.taskWatchdog);
    const topbarUsageMetric = ['quota', 'sessionTokens', 'todayTokens', 'monthTokens', 'monthCost', 'icon'].includes(
      userCfg.topbarUsageMetric
    )
      ? userCfg.topbarUsageMetric
      : 'quota';
    const showClaudeQuota = userCfg.showClaudeQuota === true;

    const rawContextLimit = userCfg.contextLimit;
    const isAutoLimit =
      rawContextLimit === undefined ||
      rawContextLimit === null ||
      String(rawContextLimit).trim() === '' ||
      String(rawContextLimit).trim().toLowerCase() === 'auto';
    const manualContextLimit = !isAutoLimit && Number(rawContextLimit) > 0 ? Number(rawContextLimit) : 0;
    const fallbackContextLimit =
      Number(userCfg.fallbackContextLimit) > 0 ? Number(userCfg.fallbackContextLimit) : 256000;
    const contextLimit = manualContextLimit > 0 ? manualContextLimit : 'auto';

    const rawModules = Object.assign({}, userCfg.features || {}, userCfg.modules || {});
    if (typeof rawModules.metricsCapsule === 'boolean' && typeof rawModules.metrics !== 'boolean') {
      rawModules.metrics = rawModules.metricsCapsule;
    }
    const modules = Object.assign(
      {
        theme: true,
        i18n: true,
        metrics: true,
        sshRemote: false,
        promptSuggestions: false,
        flow: true,
        deadlockHealer: true,
        zoomShortcuts: true,
        cdpAutoRelaunch: true,
        customCss: true,
        customJs: true
      },
      rawModules
    );
    const hasThemeFiles =
      fs.existsSync(path.join(STYLES_DIR, '10-light-codex.css')) ||
      fs.existsSync(path.join(STYLES_DIR, '00-base.css'));
    const hasI18nFiles =
      (fs.existsSync(path.join(CORE_DIR, 'i18n.json')) || fs.existsSync(path.join(I18N_DIR, 'zh-CN.json'))) &&
      fs.existsSync(path.join(RUNTIME_DIR, '60-i18n-engine.js'));
    const hasMetricsFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '50-telemetry-ui.js')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'sqlite-metrics.mjs'));
    const hasPromptSuggestFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '70-prompt-suggestions.js')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'prompt-suggest.mjs'));
    const hasFlowFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '78-flow-mode-picker.js')) &&
      fs.existsSync(path.join(CORE_DIR, 'flow', 'proxy.mjs'));
    const hasGuardsFile = fs.existsSync(path.join(RUNTIME_DIR, '10-guards.js'));
    if (!hasThemeFiles) modules.theme = false;
    if (!hasI18nFiles) modules.i18n = false;
    const rawLocale = normalizeI18nLocale(userCfg.i18nLocale, 'zh-CN');
    const i18nLocale = !modules.i18n || rawLocale === 'en' ? 'en' : rawLocale;
    if (i18nLocale === 'en') modules.i18n = false;
    const syncAiOutputLang = !safeMode && userCfg.syncAiOutputLang === true;
    const customSystemPrompt = safeMode
      ? { ...DEFAULT_CUSTOM_SYSTEM_PROMPT }
      : normalizeCustomSystemPrompt(userCfg.customSystemPrompt);
    const hookAutoAllow = safeMode ? { ...DEFAULT_HOOK_AUTO_ALLOW } : normalizeHookAutoAllow(userCfg.hookAutoAllow);
    const flow = safeMode ? { ...DEFAULT_FLOW_CONFIG } : normalizeFlowConfig(userCfg.flow);
    const autoTitle = safeMode ? { ...DEFAULT_AUTO_TITLE_CONFIG } : normalizeAutoTitleConfig(userCfg.autoTitle);
    const subagentRouting = safeMode
      ? { ...DEFAULT_SUBAGENT_ROUTING, allowedModels: [] }
      : normalizeSubagentRouting(userCfg.subagentRouting);
    const magpie = safeMode
      ? normalizeMagpieConfig(DEFAULT_MAGPIE_CONFIG)
      : normalizeMagpieConfig(userCfg.magpie || userCfg.externalModels?.magpie);
    if (!hasSqlite || !hasMetricsFiles) {
      modules.metrics = false;
      modules.sshRemote = false;
    }
    if (!hasPromptSuggestFiles) modules.promptSuggestions = false;
    if (!hasFlowFiles) modules.flow = false;
    if (!hasGuardsFile) {
      modules.deadlockHealer = false;
      modules.zoomShortcuts = false;
    }

    const themeVars = !safeMode && userCfg.themeVars && typeof userCfg.themeVars === 'object' ? userCfg.themeVars : {};
    const endpoints = resolveActiveChannelEndpoints(channel, userCfg, cliOpts);

    const normalizedSelectors = Object.assign({}, userCfg.selectors || {});
    if (
      normalizedSelectors.branchPillInBox &&
      !String(normalizedSelectors.branchPillInBox).includes('project-branch-picker')
    ) {
      delete normalizedSelectors.branchPillInBox;
    }
    if (normalizedSelectors.homeGreeting && !String(normalizedSelectors.homeGreeting).includes('home-splash-content')) {
      delete normalizedSelectors.homeGreeting;
    }
    if (
      typeof normalizedSelectors.excludeI18n === 'string' &&
      normalizedSelectors.excludeI18n.trim() &&
      !normalizedSelectors.excludeI18n.includes('.monaco-editor')
    ) {
      normalizedSelectors.excludeI18n +=
        ', .monaco-editor, .monaco-diff-editor, .xterm, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, [class*="onyx-key"]';
    }

    const rawPromptModel = typeof userCfg.promptSuggestionModel === 'string' ? userCfg.promptSuggestionModel.trim() : '';
    const promptSuggestionModel =
      rawPromptModel && !rawPromptModel.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(rawPromptModel)
        ? rawPromptModel
        : DEFAULT_PROMPT_SUGGESTION_MODEL;

    activeConfig = {
      enabled,
      channel,
      preset,
      compactTypography,
      compactAuroraFx,
      quotaAutoResume,
      taskWatchdog,
      topbarUsageMetric,
      showClaudeQuota,
      i18nLocale,
      syncAiOutputLang,
      customSystemPrompt,
      hookAutoAllow,
      flow,
      autoTitle,
      subagentRouting,
      magpie,
      telemetryLayout,
      telemetryCacheMode,
      contextLimit,
      manualContextLimit,
      fallbackContextLimit,
      promptSuggestionModel,
      modules,
      sshHosts: Array.isArray(userCfg.sshHosts) ? userCfg.sshHosts : [],
      themeVars,
      selectors: normalizedSelectors,
      allowedOrigins: Array.isArray(userCfg.allowedOrigins) ? userCfg.allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
      endpoints
    };

    if (allowHostRuleSync) {
      syncAgentLanguageRule(i18nLocale, Boolean(enabled && modules.i18n && syncAiOutputLang));
      syncSystemPromptAndHooks({
        enabled,
        customSystemPrompt,
        hookAutoAllow,
        flow: modules.flow ? flow : null,
        subagentRouting
      });
    }

    const activeStyleFiles = styleFiles.filter((filePath) => {
      const base = path.basename(filePath);
      if (base === '30-telemetry.css') return Boolean(modules.metrics);
      if (base === '40-prompt-suggestions.css') return Boolean(modules.promptSuggestions);
      if (base === '48-flow-mode-picker.css') return Boolean(modules.flow);
      if (base === '45-settings-ui.css' || base === '49-accounts-dashboard.css') return Boolean(enabled);
      return modules.theme !== false;
    });
    const baseCss = activeStyleFiles.map((f) => readTextSafe(f, '')).join('\n\n');
    const customCss = !safeMode && modules.customCss ? readTextSafe(path.join(USER_DIR, 'custom.css'), '') : '';
    const dictPath = modules.i18n ? resolveI18nDictPath(i18nLocale) : '';
    const baseDict = modules.i18n && dictPath ? readJsonSafe(dictPath, {}) : {};
    const rawOverrideDict =
      modules.i18n && !safeMode ? readJsonSafe(path.join(USER_DIR, 'i18n.override.json'), {}) : {};
    const mergedDict = modules.i18n ? Object.assign({}, baseDict, normalizeOverrideDict(rawOverrideDict)) : {};
    const customJs = !safeMode && modules.customJs ? readTextSafe(path.join(USER_DIR, 'custom.js'), '') : '';
    const runtimeTemplate = runtimeFiles.map((f) => readTextSafe(f, '')).join('\n');

    // Content identity of the shipped core: lets the browser side tell "same code, new settings"
    // apart from "the bundle itself changed" without diffing the whole inject script.
    const coreHasher = crypto.createHash('sha256').update(BASE_VERSION);
    const manifestText = readTextSafe(path.join(CORE_DIR, 'manifest.json'), '');
    if (manifestText) {
      coreHasher.update('\n---manifest---\n').update(manifestText);
    } else {
      coreHasher
        .update('\n---runtime---\n')
        .update(runtimeTemplate)
        .update('\n---styles---\n')
        .update(baseCss)
        .update('\n---i18n---\n')
        .update(JSON.stringify(mergedDict));
    }
    cachedCoreHash = coreHasher.digest('hex').slice(0, 12);

    const hash = crypto
      .createHash('sha256')
      .update(String(enabled))
      .update(cachedCoreHash)
      .update(runtimeTemplate)
      .update(baseCss)
      .update(customCss)
      .update(JSON.stringify(mergedDict))
      .update(customJs)
      .update(
        JSON.stringify({
          preset,
          compactTypography,
          compactAuroraFx,
          quotaAutoResume,
          taskWatchdog,
          topbarUsageMetric,
          showClaudeQuota,
          i18nLocale,
          syncAiOutputLang,
          customSystemPrompt,
          hookAutoAllow,
          flow,
          autoTitle,
          subagentRouting,
          telemetryLayout,
          telemetryCacheMode,
          contextLimit,
          manualContextLimit,
          promptSuggestionModel,
          sshHosts: activeConfig.sshHosts,
          modules,
          themeVars,
          selectors: activeConfig.selectors
        })
      )
      .digest('hex')
      .slice(0, 8);

    const channelTag = channel === 'insiders' ? 'insiders' : 'stable';
    cachedPatchVersion = `${BASE_VERSION}-${channelTag}-${hash}`;

    const bootPayload = {
      version: cachedPatchVersion,
      coreHash: cachedCoreHash,
      daemonBootId,
      platform: process.platform,
      enabled,
      preset,
      compactTypography,
      compactAuroraFx,
      quotaAutoResume,
      taskWatchdog,
      topbarUsageMetric,
      showClaudeQuota,
      i18nLocale,
      syncAiOutputLang,
      customSystemPrompt,
      hookAutoAllow,
      flow,
      autoTitle,
      subagentRouting,
      magpie,
      telemetryLayout,
      telemetryCacheMode,
      contextLimit,
      manualContextLimit,
      magpieModelBudgets: loadMagpieModelBudgetsForBoot(USER_DIR, magpie),
      lightweightSeats: BUILTIN_LIGHTWEIGHT_SEATS_BOOT,
      cssText: baseCss,
      customCss,
      themeVars,
      i18nDict: mergedDict,
      modules,
      selectors: activeConfig.selectors,
      userConfig: {
        enabled,
        channel,
        preset,
        compactTypography,
        compactAuroraFx,
        quotaAutoResume,
        taskWatchdog,
        topbarUsageMetric,
        showClaudeQuota,
        i18nLocale,
        syncAiOutputLang,
        customSystemPrompt,
        hookAutoAllow,
        flow,
        autoTitle,
        subagentRouting,
        magpie,
        telemetryLayout,
        telemetryCacheMode,
        contextLimit,
        manualContextLimit,
        promptSuggestionModel,
        sshHosts: activeConfig.sshHosts,
        modules,
        themeVars
      },
      customJs
    };

    cachedInjectScript = runtimeTemplate.replace(
      '})(__AG_BOOT_PAYLOAD__);',
      () => `})(${JSON.stringify(bootPayload)});`
    );
    cachedBundleSig = sig;
    return Boolean(force || !hadScript || cachedPatchVersion !== prevVersion);
  }

  function updateUserConfig(patch) {
    if (safeMode) return { ok: false, error: 'safeMode enabled' };
    const cfgPath = path.join(USER_DIR, 'config.json');
    try {
      fs.mkdirSync(USER_DIR, { recursive: true });
      const current = readJsonSafe(cfgPath, {});
      const next = sanitizeConfigPatch(current, patch);
      const serialized = JSON.stringify(next, null, 2) + '\n';
      const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      try {
        fs.renameSync(tmpPath, cfgPath);
      } catch {
        fs.writeFileSync(cfgPath, serialized, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
      cachedBundleSig = '';
      rebuildBundleIfNeeded();
      return { ok: true, config: activeConfig };
    } catch (err) {
      return { ok: false, error: err?.message || String(err || 'write failed') };
    }
  }

  return {
    rebuildBundleIfNeeded,
    updateUserConfig,
    getState: () => ({
      activeConfig,
      cachedInjectScript,
      cachedPatchVersion,
      cachedCoreHash,
      daemonBootId
    })
  };
}
