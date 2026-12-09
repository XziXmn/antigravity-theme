/**
 * core/installer/features.mjs — Selective Feature Profiles & Sparse Checkout Paths
 */

export const BASE_SPARSE_PATHS = Object.freeze([
  '/install.mjs',
  '/package.json',
  '/SKILL.md',
  '/LICENSE',
  '/user/config.json',
  '/user/custom.css',
  '/user/custom.js',
  '/core/daemon.mjs',
  '/core/shared.mjs',
  '/core/manifest.json',
  '/core/installer',
  '/core/daemon/paths.mjs',
  '/core/daemon/hook-runner.mjs',
  '/core/daemon/hooks-sync.mjs',
  '/core/daemon/cdp-bridge.mjs',
  '/core/daemon/cdp-relaunch.mjs',
  '/core/daemon/updater.mjs',
  '/core/daemon/ls-client.mjs',
  '/core/daemon/title-updater.mjs',
  '/core/daemon/flow-watchdog.mjs',
  '/core/daemon/credential-vault.mjs',
  '/core/daemon/device-profile.mjs',
  '/core/daemon/account-oauth.mjs',
  '/core/daemon/accounts.mjs',
  '/core/daemon/usage-analytics.mjs',
  '/core/daemon/quota-auto-resume.mjs',
  '/core/daemon/task-watchdog.mjs',
  '/core/flow/subagent-routing.mjs',
  '/core/flow/prompt-writer-lock.mjs',
  '/core/styles/45-settings-ui.css',
  '/core/styles/49-accounts-dashboard.css',
  '/core/runtime/00-head.js',
  '/core/runtime/35-context-limit.js',
  '/core/runtime/75-settings-ui.js',
  '/core/runtime/79-accounts-dashboard.js',
  '/core/runtime/90-tail.js'
]);

export const FEATURE_GROUPS = Object.freeze({
  theme: {
    id: 'theme',
    label: 'Codex 风格昼夜主题 (codex-pure-white / codex-dark)',
    configKeys: ['theme'],
    sparsePaths: [
      '/core/styles/00-base.css',
      '/core/styles/10-light-codex.css',
      '/core/styles/20-dark-codex.css',
      '/core/runtime/20-theme-sync.js'
    ],
    coreRelPaths: [
      'styles/00-base.css',
      'styles/10-light-codex.css',
      'styles/20-dark-codex.css',
      'runtime/20-theme-sync.js'
    ],
    aliases: ['theme', 'codex', 'style', 'styles', 'css', 'dark', 'light']
  },
  i18n: {
    id: 'i18n',
    label: '中文系界面本地化（3,000+ 词条，支持简中 / 英文术语简中 / 繁體）',
    configKeys: ['i18n'],
    sparsePaths: [
      '/core/i18n.json',
      '/core/i18n/zh-CN.json',
      '/core/i18n/zh-SG.json',
      '/core/i18n/zh-TW.json',
      '/core/upstreams.json',
      '/core/runtime/60-i18n-engine.js',
      '/user/i18n.override.json'
    ],
    coreRelPaths: [
      'i18n.json',
      'i18n/zh-CN.json',
      'i18n/zh-SG.json',
      'i18n/zh-TW.json',
      'upstreams.json',
      'runtime/60-i18n-engine.js'
    ],
    aliases: ['i18n', 'zh', 'cn', 'chinese', 'locale', 'l10n', 'translate']
  },
  metrics: {
    id: 'metrics',
    label: '实时会话状态指示、一/二级统计面板与每轮尾部统计',
    configKeys: ['metrics'],
    sparsePaths: [
      '/core/styles/30-telemetry.css',
      '/core/runtime/30-antigravity-probe.js',
      '/core/runtime/40-status-machine.js',
      '/core/runtime/50-telemetry-ui.js',
      '/core/daemon/ls-log.mjs',
      '/core/daemon/protobuf.mjs',
      '/core/daemon/sqlite-metrics.mjs',
      '/core/daemon/ssh-remote.mjs',
      '/core/daemon/telemetry-renderer.mjs'
    ],
    coreRelPaths: [
      'styles/30-telemetry.css',
      'runtime/30-antigravity-probe.js',
      'runtime/40-status-machine.js',
      'runtime/50-telemetry-ui.js',
      'daemon/ls-log.mjs',
      'daemon/protobuf.mjs',
      'daemon/sqlite-metrics.mjs',
      'daemon/ssh-remote.mjs',
      'daemon/telemetry-renderer.mjs'
    ],
    aliases: ['metrics', 'status', 'telemetry', 'stats', 'panel', 'metricscapsule']
  },
  fixes: {
    id: 'fixes',
    label: '设置死锁修复与 Cmd/Ctrl + -/=/0 界面缩放快捷键',
    configKeys: ['deadlockHealer', 'zoomShortcuts'],
    sparsePaths: ['/core/runtime/10-guards.js'],
    coreRelPaths: ['runtime/10-guards.js'],
    aliases: ['fixes', 'fix', 'guards', 'deadlock', 'deadlockhealer', 'zoom', 'zoomshortcuts']
  },
  suggest: {
    id: 'suggest',
    label: '输入框下一句预测（Ghost Text + Tab 补全，默认关闭）',
    defaultEnabled: false,
    configKeys: ['promptSuggestions'],
    sparsePaths: [
      '/core/styles/40-prompt-suggestions.css',
      '/core/runtime/70-prompt-suggestions.js',
      '/core/daemon/prompt-suggest.mjs'
    ],
    coreRelPaths: [
      'styles/40-prompt-suggestions.css',
      'runtime/70-prompt-suggestions.js',
      'daemon/prompt-suggest.mjs'
    ],
    aliases: ['suggest', 'suggestions', 'promptsuggestions', 'prompt-suggestions', 'ghost', 'ghosttext']
  },
  flow: {
    id: 'flow',
    label: '输出恢复与会话模式（按会话切模式、自动续写与拒绝改写，默认开启）',
    defaultEnabled: true,
    configKeys: ['flow'],
    sparsePaths: [
      '/core/styles/48-flow-mode-picker.css',
      '/core/runtime/78-flow-mode-picker.js',
      '/core/flow'
    ],
    coreRelPaths: [
      'styles/48-flow-mode-picker.css',
      'runtime/78-flow-mode-picker.js',
      'flow/contract.mjs',
      'flow/detect.mjs',
      'flow/staging.mjs',
      'flow/recover.mjs',
      'flow/purify.mjs',
      'flow/sessions.mjs',
      'flow/proxy.mjs',
      'flow/asar-patch.mjs'
    ],
    aliases: ['flow', 'relay', 'armor', 'nsfw-flow', 'recovery', 'guard']
  }
});

const ALIAS_TO_FEATURE = (() => {
  const map = new Map();
  for (const [id, meta] of Object.entries(FEATURE_GROUPS)) {
    map.set(id, id);
    for (const alias of meta.aliases) {
      map.set(alias.toLowerCase(), id);
    }
  }
  return map;
})();

function parseFeatureTokenList(raw) {
  const tokens = String(raw || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('Empty feature list. Expected one or more of: theme, i18n, metrics, fixes, suggest, flow, all');
  }
  const ids = [];
  for (const tok of tokens) {
    if (tok === 'all' || tok === 'full') {
      return Object.keys(FEATURE_GROUPS);
    }
    const resolved = ALIAS_TO_FEATURE.get(tok);
    if (!resolved) {
      throw new Error(`Unknown feature "${tok}". Valid options: theme, i18n, metrics, fixes, suggest, flow, all`);
    }
    if (!ids.includes(resolved)) ids.push(resolved);
  }
  return ids;
}

export function parseFeatureSelection({ onlyArg = null, withoutArg = null } = {}) {
  const hasOnly = onlyArg !== null && onlyArg !== undefined && String(onlyArg).trim() !== '';
  const hasWithout = withoutArg !== null && withoutArg !== undefined && String(withoutArg).trim() !== '';
  const selected = {};
  for (const [id, meta] of Object.entries(FEATURE_GROUPS)) {
    selected[id] = meta.defaultEnabled !== false;
  }

  if (hasOnly) {
    for (const k of Object.keys(selected)) selected[k] = false;
    for (const id of parseFeatureTokenList(onlyArg)) {
      selected[id] = true;
    }
  }
  if (hasWithout) {
    for (const id of parseFeatureTokenList(withoutArg)) {
      selected[id] = false;
    }
  }

  const modulesPatch = {};
  for (const [id, meta] of Object.entries(FEATURE_GROUPS)) {
    const enabled = Boolean(selected[id]);
    for (const cfgKey of meta.configKeys) {
      modulesPatch[cfgKey] = enabled;
    }
  }

  return {
    explicit: hasOnly || hasWithout,
    selected,
    modulesPatch
  };
}

export function getSparseCheckoutPaths(
  selected = { theme: true, i18n: true, metrics: true, fixes: true, suggest: false, flow: true }
) {
  const out = [...BASE_SPARSE_PATHS];
  for (const [id, meta] of Object.entries(FEATURE_GROUPS)) {
    if (selected[id]) {
      for (const p of meta.sparsePaths) {
        if (!out.includes(p)) out.push(p);
      }
    }
  }
  return out;
}

export function getExcludedCoreRelPaths(selected) {
  const excluded = [];
  for (const [id, meta] of Object.entries(FEATURE_GROUPS)) {
    if (!selected[id]) {
      excluded.push(...meta.coreRelPaths);
    }
  }
  return excluded;
}
