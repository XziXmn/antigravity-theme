/**
 * core/flow/magpie-client.mjs
 *
 * Non-invasive integration with `yetone/magpie` (read-only gateway discovery,
 * native `groupedModels` + thinking-level picker injection into M1000..M1649,
 * and ordered Orchestrator / Subagent execution queues with quota failover).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildExecutorChain, classifyModelLane, extractNativeOrchestratorMeta } from './plan-execute.mjs';
import { isTransientRequestError, testMagpieModel } from './magpie-bridge.mjs';

export { extractNativeOrchestratorMeta };

export const MAGPIE_DEFAULT_PORT = 3425;
export const MAGPIE_DEFAULT_AGENT_KEY = 'magpie-antigravity';
export const MAGPIE_MODEL_PREFIX = 'ag-mp-';
export const MAGPIE_ORCH_PREFIX = 'ag-mp-orch-';
export const MAGPIE_PLACEHOLDER_START = 1000;
export const MAGPIE_PLACEHOLDER_MAX = 1649;

export const EFFORT_ORDER = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
]);

export const EFFORT_LABELS = Object.freeze({
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent'
});

const MAGPIE_SUPPORTED_MIME_TYPES = Object.freeze({
  'application/json': true,
  'application/pdf': true,
  'image/jpeg': true,
  'image/png': true,
  'image/webp': true,
  'text/css': true,
  'text/csv': true,
  'text/html': true,
  'text/javascript': true,
  'text/markdown': true,
  'text/plain': true,
  'text/x-python': true,
  'text/x-typescript': true
});

export const DEFAULT_MAGPIE_CONFIG = Object.freeze({
  enabled: false,
  baseUrl: '',
  syncMode: 'all',
  selectedModels: [],
  defaultEfforts: {},
  /**
   * Orchestrator enhancement, modelled on the native Orchestrator settings.
   *
   *   orchestratorModel — the primary model: it plans, decides and reviews. Switched by hand
   *     (here or from the conversation picker) and NEVER failed over. Silently planning with a
   *     weaker model would change the result without the user noticing, so a quota error is
   *     surfaced instead of hidden.
   *
   *   executorModel — the model that runs the steps. When quota runs out it walks the
   *     configured execution chain strictly in order, and falls back to native default if enabled.
   *
   *   executorQueue — the ordered execution chain. Subagents inherit this chain; there is no
   *     separate subagent queue.
   */
  orchestratorModel: '',
  executorModel: '',
  executorQueue: [],
  fallbackCooldownSec: 120,
  fallbackToNative: true,
  /**
   * Per-model window overrides, keyed by gateway model id. A gateway that under-reports its window
   * (or only advertises `max_tokens`) can be corrected here without touching the probe.
   */
  modelContextOverrides: {}
});

const NON_CHAT_KINDS = new Set(['image', 'images', 'audio', 'speech', 'tts', 'embedding', 'embeddings', 'video']);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Keeps `maxOutputTokens` strictly below `maxTokens`.
 *
 * Antigravity validates `config.MaxTokenLimit <= maxTokens - maxOutputTokens` before it builds an
 * executor, so a gateway that advertises its window only as `max_tokens` used to produce a model
 * where both fields were the same number and every request died with:
 *
 *   config.MaxTokenLimit (216000) cannot exceed the planner model's context window limit (256000)
 *   minus the planner model's MaxOutputTokens (256000)
 *
 * The output budget is capped at a quarter of the window so the prompt always keeps at least 75%.
 */
export function clampMagpieTokenBudget({ contextWindow = 0, maxOutputTokens = 0 } = {}) {
  const rawCtx = Math.round(Number(contextWindow));
  const ctx = Number.isFinite(rawCtx) && rawCtx > 0 ? rawCtx : 200000;
  const defaultOut = Math.min(65536, Math.max(1024, Math.floor(ctx * 0.25)));
  const rawOut = Math.round(Number(maxOutputTokens));
  let out = Number.isFinite(rawOut) && rawOut > 0 ? rawOut : defaultOut;
  const reservedInput = Math.min(4096, Math.floor(ctx * 0.25));
  if (out >= ctx || ctx - out < reservedInput) {
    out = Math.max(1, Math.min(ctx - 1, Math.floor(ctx * 0.25)));
  }
  return { contextWindow: ctx, maxOutputTokens: out };
}

function normalizeLookupCandidates(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const out = new Set();
  const push = (v) => {
    const t = String(v || '').trim().toLowerCase();
    if (t) out.add(t);
  };
  push(s);
  const noTailParen = s.replace(/\s*\((?:none|minimal|low|medium|high|xhigh|extra[\s_-]*high|max|ultra|persistent)\)\s*$/i, '').trim();
  push(noTailParen);
  const noAnyParen = s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  push(noAnyParen);
  const noColonEffort = s.replace(/:(?:none|minimal|low|medium|high|xhigh|extra[\s_-]*high|max|ultra|persistent)\s*$/i, '').trim();
  push(noColonEffort);
  const noProviderTail = noTailParen.replace(/\s*[·•|]\s*.*$/, '').trim();
  push(noProviderTail);
  push(noAnyParen.replace(/\s*[·•|]\s*.*$/, '').trim());
  return Array.from(out);
}

/**
 * Resolves the advertised window for one model name.
 *
 * The host only ever sees the variant keys this plugin injected (`ag-mp-<hash>[-<effort>]`) or the
 * `MODEL_PLACEHOLDER_M1xxx` slot that variant lives on, while the gateway reports the upstream id
 * (`claude-sonnet-4.5`, …) and the DB stores display labels with `(Max)` or `:max` suffixes.
 * Normalizing across all spellings lets telemetry show the real denominator instead of 256k.
 */
export function lookupMagpieModelContextWindow(modelName, { catalogIndex = null, cachedModels = [], magpieCfg = null } = {}) {
  const wanted = String(modelName || '').trim();
  if (!wanted) return 0;
  const candidatesLower = normalizeLookupCandidates(wanted);
  const candidateSet = new Set(candidatesLower);
  const overrides = normalizeMagpieConfig(magpieCfg).modelContextOverrides || {};

  const resolveOverride = (candidates) => {
    for (const c of candidates) {
      const key = String(c || '').trim();
      if (!key) continue;
      const hit = Number(overrides[key]);
      if (Number.isFinite(hit) && hit > 0) return hit;
    }
    return 0;
  };

  const matchModelRecord = (m) => {
    if (!m) return false;
    const rawIds = [m.id, m.displayName, m.ownedBy && `${m.ownedBy}/${m.id}`].filter(Boolean);
    for (const rawId of rawIds) {
      const keys = normalizeLookupCandidates(rawId);
      if (keys.some((k) => candidateSet.has(k))) return true;
    }
    return false;
  };

  if (catalogIndex) {
    const byId = catalogIndex.variantsById instanceof Map ? catalogIndex.variantsById.get(wanted) : null;
    const byEnum = catalogIndex.variantsByEnum instanceof Map ? catalogIndex.variantsByEnum.get(wanted) : null;
    let byDisplay = null;
    if (!byId && !byEnum && catalogIndex.variantsByDisplay instanceof Map) {
      for (const k of candidatesLower) {
        const hit = catalogIndex.variantsByDisplay.get(k);
        if (hit) {
          byDisplay = hit;
          break;
        }
      }
    }
    const entry = byId || byEnum || byDisplay;
    if (entry) {
      const override = resolveOverride([entry.variantId, entry.placeholder, entry.model]);
      if (override > 0) return override;
      const window = Number(entry.contextWindow);
      if (Number.isFinite(window) && window > 0) return window;
    }
    if (catalogIndex.allModelsById instanceof Map) {
      for (const m of catalogIndex.allModelsById.values()) {
        if (!matchModelRecord(m)) continue;
        const ids = [m.id, m.displayName, m.ownedBy && `${m.ownedBy}/${m.id}`];
        const override = resolveOverride(ids);
        if (override > 0) return override;
        const window = Number(m.contextWindow);
        if (Number.isFinite(window) && window > 0) return window;
      }
    }
  }

  for (const m of cachedModels || []) {
    if (!matchModelRecord(m)) continue;
    const ids = [m.id, m.displayName, m.ownedBy && `${m.ownedBy}/${m.id}`];
    const override = resolveOverride(ids);
    if (override > 0) return override;
    const window = Number(m.contextWindow);
    if (Number.isFinite(window) && window > 0) return window;
  }

  const direct = resolveOverride([wanted, ...candidatesLower]);
  return direct > 0 ? direct : 0;
}

function normalizeBaseUrl(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return '';
  }
}

export function normalizeQueueEntries(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    let model = '';
    let effort = '';
    if (typeof item === 'string') {
      model = item.trim();
    } else if (item && typeof item === 'object') {
      model = String(item.model || item.id || '').trim();
      effort = String(item.effort || '')
        .trim()
        .toLowerCase();
    }
    if (!model) continue;
    if (seen.has(model)) continue;
    seen.add(model);
    out.push({ model, effort });
    if (out.length >= 16) break;
  }
  return out;
}

export function normalizeMagpieConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const syncMode = src.syncMode === 'selected' ? 'selected' : 'all';
  const selectedModels = Array.isArray(src.selectedModels)
    ? Array.from(new Set(src.selectedModels.map((x) => String(x || '').trim()).filter(Boolean)))
    : [];
  const defaultEfforts = {};
  if (src.defaultEfforts && typeof src.defaultEfforts === 'object') {
    for (const [k, v] of Object.entries(src.defaultEfforts)) {
      const mk = String(k || '').trim();
      const ev = String(v || '')
        .trim()
        .toLowerCase();
      if (mk && ev) defaultEfforts[mk] = ev;
    }
  }
  // A config persisted before the executor-chain redesign kept the chain under
  // `orchestratorQueue` and had a separate subagent queue. Both fold into executorQueue, so an
  // upgrade never silently drops a chain the user configured. The subagent queue is gone by
  // design: subagents inherit the execution chain.
  const executorQueue = normalizeQueueEntries(
    src.executorQueue !== undefined ? src.executorQueue : src.orchestratorQueue
  );
  const orchestratorModel = String(src.orchestratorModel || '').trim();
  const executorModel = String(src.executorModel || '').trim();
  const modelContextOverrides = {};
  if (src.modelContextOverrides && typeof src.modelContextOverrides === 'object') {
    for (const [k, v] of Object.entries(src.modelContextOverrides)) {
      const mk = String(k || '').trim();
      const mv = clampInt(v, 8192, 4000000, 0);
      if (mk && mv > 0) modelContextOverrides[mk] = mv;
    }
  }

  return {
    enabled: Boolean(src.enabled),
    baseUrl: normalizeBaseUrl(src.baseUrl),
    syncMode,
    selectedModels,
    defaultEfforts,
    orchestratorModel,
    executorModel,
    executorQueue,
    fallbackCooldownSec: clampInt(src.fallbackCooldownSec, 15, 1800, DEFAULT_MAGPIE_CONFIG.fallbackCooldownSec),
    fallbackToNative: src.fallbackToNative === undefined ? true : Boolean(src.fallbackToNative),
    modelContextOverrides
  };
}

export function sanitizeMagpiePatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const out = {};
  if (patch.enabled !== undefined) out.enabled = Boolean(patch.enabled);
  if (patch.baseUrl !== undefined) out.baseUrl = normalizeBaseUrl(patch.baseUrl);
  if (patch.syncMode !== undefined) out.syncMode = patch.syncMode === 'selected' ? 'selected' : 'all';
  if (patch.selectedModels !== undefined) {
    out.selectedModels = Array.isArray(patch.selectedModels)
      ? Array.from(new Set(patch.selectedModels.map((x) => String(x || '').trim()).filter(Boolean)))
      : [];
  }
  if (patch.defaultEfforts !== undefined) {
    const clean = {};
    if (patch.defaultEfforts && typeof patch.defaultEfforts === 'object') {
      for (const [k, v] of Object.entries(patch.defaultEfforts)) {
        const mk = String(k || '').trim();
        const ev = String(v || '')
          .trim()
          .toLowerCase();
        if (mk && ev) clean[mk] = ev;
      }
    }
    out.defaultEfforts = clean;
  }
  if (patch.orchestratorModel !== undefined) out.orchestratorModel = String(patch.orchestratorModel || '').trim();
  if (patch.executorModel !== undefined) out.executorModel = String(patch.executorModel || '').trim();
  if (patch.executorQueue !== undefined) out.executorQueue = normalizeQueueEntries(patch.executorQueue);
  if (patch.fallbackCooldownSec !== undefined) {
    out.fallbackCooldownSec = clampInt(patch.fallbackCooldownSec, 15, 1800, DEFAULT_MAGPIE_CONFIG.fallbackCooldownSec);
  }
  if (patch.fallbackToNative !== undefined) out.fallbackToNative = Boolean(patch.fallbackToNative);
  if (patch.modelContextOverrides !== undefined) {
    const clean = {};
    if (patch.modelContextOverrides && typeof patch.modelContextOverrides === 'object') {
      for (const [k, v] of Object.entries(patch.modelContextOverrides)) {
        const mk = String(k || '').trim();
        const mv = clampInt(v, 8192, 4000000, 0);
        if (mk && mv > 0) clean[mk] = mv;
      }
    }
    out.modelContextOverrides = clean;
  }
  return out;
}

export function magpieBaseKeyForModel(magpieModelId) {
  const hash = crypto
    .createHash('sha256')
    .update(String(magpieModelId || ''))
    .digest('hex')
    .slice(0, 10);
  return `${MAGPIE_MODEL_PREFIX}${hash}`;
}

export function magpieOrchKeyForModel(magpieModelId) {
  const hash = crypto
    .createHash('sha256')
    .update(String(magpieModelId || ''))
    .digest('hex')
    .slice(0, 10);
  return `${MAGPIE_ORCH_PREFIX}${hash}`;
}

export function isMagpiePlaceholderEnum(modelId) {
  const m = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(String(modelId || '').trim());
  if (!m) return false;
  const num = Number(m[1]);
  return num >= MAGPIE_PLACEHOLDER_START && num <= MAGPIE_PLACEHOLDER_MAX;
}

export function isMagpieModelId(modelId) {
  const id = String(modelId || '').trim();
  return id.startsWith(MAGPIE_MODEL_PREFIX) || isMagpiePlaceholderEnum(id);
}

export function normalizeModelEfforts(rawLevels) {
  if (!Array.isArray(rawLevels)) return [];
  const seen = new Set();
  const list = [];
  for (const l of rawLevels) {
    const s = String(l || '')
      .trim()
      .toLowerCase();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    list.push(s);
  }
  return list.sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a);
    const ib = EFFORT_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

export function pickDefaultEffort(levels = [], userOverride = '') {
  const list = Array.isArray(levels) ? levels : [];
  if (list.length === 0) return '';
  const override = String(userOverride || '')
    .trim()
    .toLowerCase();
  if (override && list.includes(override)) return override;
  if (list.includes('medium')) return 'medium';
  if (list.includes('high')) return 'high';
  return list[0];
}

function getMagpieConfigCandidates(customHome = '') {
  const home = customHome || os.homedir();
  const candidates = [path.join(home, '.config', 'magpie', 'gateway.json')];
  if (process.env.XDG_CONFIG_HOME) {
    candidates.unshift(path.join(process.env.XDG_CONFIG_HOME, 'magpie', 'gateway.json'));
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'magpie', 'gateway.json'));
  }
  return Array.from(new Set(candidates));
}

export function discoverMagpieGateway({ customHome = '' } = {}) {
  for (const p of getMagpieConfigCandidates(customHome)) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const addr = String(raw?.addr || '').trim();
      if (!addr) continue;
      const baseUrl = addr.startsWith('http://') || addr.startsWith('https://')
        ? addr.replace(/\/+$/, '')
        : `http://${addr.replace(/^0\.0\.0\.0:/, '127.0.0.1:')}`;
      return {
        found: true,
        source: p,
        baseUrl,
        version: String(raw?.version || ''),
        pid: Number(raw?.pid || 0)
      };
    } catch {}
  }
  return {
    found: false,
    source: '',
    baseUrl: `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}`,
    version: '',
    pid: 0
  };
}

export async function probeMagpieGateway({
  baseUrl = '',
  apiKey = '',
  customHome = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { reachable: false, baseUrl: '', version: '', models: [], error: 'fetch unavailable' };
  }
  const disc = discoverMagpieGateway({ customHome });
  const targetBase = normalizeBaseUrl(baseUrl) || disc.baseUrl || `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}`;
  const token = String(apiKey || '').trim() || MAGPIE_DEFAULT_AGENT_KEY;
  const headers = {
    Authorization: `Bearer ${token}`,
    'User-Agent': 'antigravity-theme/1.4.5'
  };

  async function fetchCatalog() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const options = { headers, signal: ctrl.signal };
      const [hello, catalog] = await Promise.all([
        Promise.resolve().then(() => fetchImpl(`${targetBase}/api/hello`, options))
          .then((response) => response?.ok ? response.json() : null).catch(() => null),
        Promise.resolve().then(() => fetchImpl(`${targetBase}/v1/models`, options))
          .then(async (response) => ({ response, body: response?.ok ? await response.json() : null }))
      ]);
      return { hello, modelsRes: catalog.response, body: catalog.body };
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  }

  try {
    let catalog;
    try {
      catalog = await fetchCatalog();
    } catch (err) {
      const detail = `${err?.message || ''} ${err?.code || ''} ${err?.cause?.code || ''}`;
      if (err?.name !== 'AbortError' && err?.name !== 'TimeoutError' && !isTransientRequestError(0, detail)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 300));
      catalog = await fetchCatalog();
    }
    const { hello, modelsRes, body } = catalog;

    if (!modelsRes || !modelsRes.ok) {
      const status = modelsRes ? modelsRes.status : 0;
      return {
        reachable: false,
        baseUrl: targetBase,
        version: String(hello?.version || disc.version || ''),
        models: [],
        error: status === 401 ? 'Unauthorized (Gateway Key required)' : `HTTP ${status || 'unreachable'}`
      };
    }

    const rawList = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    const models = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      if (!id) continue;
      const kind = String(item.kind || 'chat')
        .trim()
        .toLowerCase();
      if (NON_CHAT_KINDS.has(kind)) continue;
      const levels = normalizeModelEfforts(item.reasoning_levels || item.efforts);
      const displayName = String(item.magpie_label || item.display_name || item.name || id).trim();
      const ownedBy = String(item.owned_by || id.split('/')[0] || 'magpie').trim();
      // OpenAI 语义里 `max_tokens` 是输出上限而非上下文窗长，不把它当 contextWindow 回退。
      const rawCtx = Number(item.context_window || item.context_length || item.max_input_tokens || 200000);
      const rawOut = Number(item.max_output_tokens || item.max_completion_tokens || 0);
      const tokenBudget = clampMagpieTokenBudget({ contextWindow: rawCtx, maxOutputTokens: rawOut });
      const nativeEndpoints = Array.isArray(item.native_endpoints)
        ? item.native_endpoints.map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      models.push({
        id,
        displayName,
        ownedBy,
        contextWindow: tokenBudget.contextWindow,
        maxOutputTokens: tokenBudget.maxOutputTokens,
        reasoning: Boolean(item.reasoning) || levels.length > 0,
        reasoningLevels: levels,
        supportsImages: item.supports_images !== false,
        nativeEndpoints
      });
    }

    return {
      reachable: true,
      baseUrl: targetBase,
      version: String(hello?.version || disc.version || ''),
      models,
      error: ''
    };
  } catch (err) {
    return {
      reachable: false,
      baseUrl: targetBase,
      version: String(disc.version || ''),
      models: [],
      error: err?.message || 'probe timeout'
    };
  }
}

/**
 * Allocates a thinking-level slot for one variant.
 *
 * Antigravity resolves `MODEL_PLACEHOLDER_Mxxxx` against the catalogue it last received from
 * `fetchAvailableModels`, so the number a variant lives on must not move while a conversation is
 * running: an in-flight agent turn that asks for M1018 gets `unknown model key` the moment a later
 * refresh puts that variant somewhere else. When a `slotMap` is supplied the assignment is sticky —
 * an existing entry is reused verbatim and only genuinely new variants consume a free slot.
 */
function createSlotAllocator(slotMap) {
  if (!slotMap || typeof slotMap !== 'object') return null;
  const used = new Set();
  for (const [variantId, raw] of Object.entries(slotMap)) {
    const num = Number(raw);
    if (!Number.isInteger(num)) {
      delete slotMap[variantId];
      continue;
    }
    if (num < MAGPIE_PLACEHOLDER_START || num > MAGPIE_PLACEHOLDER_MAX || used.has(num)) {
      delete slotMap[variantId];
      continue;
    }
    used.add(num);
  }
  let cursor = MAGPIE_PLACEHOLDER_START;
  return {
    take(variantId) {
      const existing = Number(slotMap[variantId]);
      if (Number.isInteger(existing) && existing >= MAGPIE_PLACEHOLDER_START && existing <= MAGPIE_PLACEHOLDER_MAX) {
        used.add(existing);
        return existing;
      }
      while (cursor <= MAGPIE_PLACEHOLDER_MAX && used.has(cursor)) cursor++;
      if (cursor > MAGPIE_PLACEHOLDER_MAX) return null;
      const num = cursor;
      used.add(num);
      slotMap[variantId] = num;
      return num;
    }
  };
}

/**
 * Applies the per-model window override and re-clamps the pair before it reaches the catalogue.
 *
 * `modelContextOverrides` is the escape hatch for gateways that under-report their window; the clamp
 * keeps the host's `MaxTokenLimit <= maxTokens - maxOutputTokens` invariant intact afterwards.
 */
function resolveCatalogTokenBudget(model, cfg) {
  const override = Number(cfg?.modelContextOverrides?.[model?.id]) || 0;
  return clampMagpieTokenBudget({
    contextWindow: override > 0 ? override : model?.contextWindow || 200000,
    maxOutputTokens: model?.maxOutputTokens || 0
  });
}

export function buildMagpieCatalogIndex(discoveredModels = [], magpieCfg = DEFAULT_MAGPIE_CONFIG, options = {}) {
  const cfg = normalizeMagpieConfig(magpieCfg);
  // `slotMap` is optional: without it the historical sequential numbering (1000, 1001, …) is
  // preserved for callers that only need a throwaway index (tests, one-shot previews).
  const allocator = createSlotAllocator(options && typeof options === 'object' ? options.slotMap : null);
  const allModelsById = new Map();
  for (const m of discoveredModels || []) {
    if (m && m.id) allModelsById.set(m.id, m);
  }

  const selectedSet = new Set(cfg.selectedModels);
  const pickerModels =
    cfg.syncMode === 'selected'
      ? (discoveredModels || []).filter((m) => m && m.id && selectedSet.has(m.id))
      : (discoveredModels || []).filter((m) => m && m.id);

  const modelEntries = {};
  const orchModelEntries = {};
  const groupedModels = {};
  const sortModelIds = [];
  const orchSortModelIds = [];
  const variantsById = new Map();
  const variantsByEnum = new Map();
  const variantsByDisplay = new Map();
  const indexVariantDisplay = (entryMeta) => {
    for (const k of normalizeLookupCandidates(entryMeta.displayName)) {
      if (!variantsByDisplay.has(k)) variantsByDisplay.set(k, entryMeta);
    }
    for (const k of normalizeLookupCandidates(entryMeta.baseDisplayName)) {
      if (!variantsByDisplay.has(k)) variantsByDisplay.set(k, entryMeta);
    }
    for (const k of normalizeLookupCandidates(entryMeta.model)) {
      if (!variantsByDisplay.has(k)) variantsByDisplay.set(k, entryMeta);
    }
  };
  let slot = MAGPIE_PLACEHOLDER_START;
  let injectedModelCount = 0;

  for (const m of pickerModels) {
    if (!allocator && slot > MAGPIE_PLACEHOLDER_MAX) break;
    const baseKey = magpieBaseKeyForModel(m.id);
    const levels = normalizeModelEfforts(m.reasoningLevels);
    const tokenBudget = resolveCatalogTokenBudget(m, cfg);

    if (levels.length >= 2) {
      const supportedThinkingLevels = [];
      let anyEmitted = false;
      for (const lvl of levels) {
        const variantId = `${baseKey}-${lvl}`;
        const slotNum = allocator ? allocator.take(variantId) : slot++;
        if (slotNum === null || slotNum > MAGPIE_PLACEHOLDER_MAX) break;
        const placeholder = `MODEL_PLACEHOLDER_M${slotNum}`;
        const effortLabel = EFFORT_LABELS[lvl] || (lvl ? lvl.charAt(0).toUpperCase() + lvl.slice(1) : lvl);
        const displayName = `${m.displayName} (${effortLabel})`;
        const entryMeta = {
          variantId,
          baseKey,
          placeholder,
          model: m.id,
          effort: lvl,
          displayName,
          baseDisplayName: m.displayName,
          ownedBy: m.ownedBy || 'magpie',
          contextWindow: tokenBudget.contextWindow,
          maxOutputTokens: tokenBudget.maxOutputTokens,
          supportsImages: m.supportsImages !== false,
          supportsThinking: lvl !== 'none'
        };
        modelEntries[variantId] = entryMeta;
        variantsById.set(variantId, entryMeta);
        variantsByEnum.set(placeholder, entryMeta);
        indexVariantDisplay(entryMeta);
        sortModelIds.push(variantId);
        supportedThinkingLevels.push({ thinkingSuffix: lvl, thinkingDisplayName: effortLabel });
        anyEmitted = true;
      }
      if (anyEmitted) {
        injectedModelCount++;
        groupedModels[baseKey] = {
          displayName: m.displayName,
          defaultThinkingSuffix: pickDefaultEffort(levels, cfg.defaultEfforts[m.id]),
          supportedThinkingLevels
        };
      }
    } else {
      const lvl = levels[0] || '';
      const variantId = baseKey;
      const slotNum = allocator ? allocator.take(variantId) : slot++;
      if (slotNum === null || slotNum > MAGPIE_PLACEHOLDER_MAX) break;
      const placeholder = `MODEL_PLACEHOLDER_M${slotNum}`;
      const entryMeta = {
        variantId,
        baseKey,
        placeholder,
        model: m.id,
        effort: lvl,
        displayName: m.displayName,
        baseDisplayName: m.displayName,
        ownedBy: m.ownedBy || 'magpie',
        contextWindow: tokenBudget.contextWindow,
        maxOutputTokens: tokenBudget.maxOutputTokens,
        supportsImages: m.supportsImages !== false,
        supportsThinking: Boolean(m.reasoning && lvl !== 'none')
      };
      modelEntries[variantId] = entryMeta;
      variantsById.set(variantId, entryMeta);
      variantsByEnum.set(placeholder, entryMeta);
      indexVariantDisplay(entryMeta);
      sortModelIds.push(variantId);
      injectedModelCount++;
    }
  }

  return {
    modelEntries,
    orchModelEntries: {},
    groupedModels,
    sortModelIds,
    orchSortModelIds: [],
    variantsById,
    variantsByEnum,
    variantsByDisplay,
    allModelsById,
    nativeModels: [],
    injectedModelCount,
    injectedVariantCount: sortModelIds.length,
    injectedOrchCount: 0,
    slotCount: allocator ? sortModelIds.length : slot - MAGPIE_PLACEHOLDER_START
  };
}

export function injectMagpieModelsIntoAvailableModels(availData, magpieCfg, discoveredModels = [], options = {}) {
  const cfg = normalizeMagpieConfig(magpieCfg);
  // Enabling the gateway implies injection: there is no separate opt-in.
  if (!availData || typeof availData !== 'object' || !cfg.enabled) {
    return { mutated: false, data: availData, stats: { models: 0, variants: 0 } };
  }
  const index = buildMagpieCatalogIndex(discoveredModels, cfg, options);
  if (index.injectedVariantCount === 0) {
    return { mutated: false, data: availData, stats: { models: 0, variants: 0 } };
  }

  const out = structuredClone(availData);
  if (!out.models || typeof out.models !== 'object') out.models = {};
  if (!out.groupedModels || typeof out.groupedModels !== 'object') out.groupedModels = {};

  // Strip any previous ag-mp-* / ag-ext-* stale entries
  for (const k of Object.keys(out.models)) {
    if (k.startsWith(MAGPIE_MODEL_PREFIX) || k.startsWith('ag-ext-')) delete out.models[k];
  }
  for (const k of Object.keys(out.groupedModels)) {
    if (k.startsWith(MAGPIE_MODEL_PREFIX) || k.startsWith('ag-ext-')) delete out.groupedModels[k];
  }

  for (const [variantId, meta] of Object.entries(index.modelEntries)) {
    // Second clamp: the entries may come from a cached index built before an override changed.
    const tokenBudget = clampMagpieTokenBudget({
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens
    });
    const modelObj = {
      displayName: meta.displayName,
      model: meta.placeholder,
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      recommended: true,
      supportsImages: meta.supportsImages,
      supportsThinking: meta.supportsThinking,
      maxTokens: tokenBudget.contextWindow,
      maxOutputTokens: tokenBudget.maxOutputTokens,
      quotaInfo: { remainingFraction: 1 },
      tagTitle: 'Magpie',
      tagDescription: `${meta.ownedBy} · ${meta.model}`
    };
    if (meta.supportsImages) {
      modelObj.supportedMimeTypes = { ...MAGPIE_SUPPORTED_MIME_TYPES };
    }
    out.models[variantId] = modelObj;
  }

  for (const [baseKey, grp] of Object.entries(index.groupedModels)) {
    out.groupedModels[baseKey] = grp;
  }

  if (!Array.isArray(out.agentModelSorts) || out.agentModelSorts.length === 0) {
    out.agentModelSorts = [{ displayName: 'Recommended', groups: [{ modelIds: [] }] }];
  }
  for (const sort of out.agentModelSorts) {
    if (!Array.isArray(sort.groups)) sort.groups = [];
    sort.groups = sort.groups
      .filter((g) => g && g.displayName !== 'Magpie')
      .map((g) => ({
        ...g,
        modelIds: Array.isArray(g.modelIds)
          ? g.modelIds.filter((id) => !String(id || '').startsWith(MAGPIE_MODEL_PREFIX) && !String(id || '').startsWith('ag-ext-'))
          : []
      }));
  }
  if (out.agentModelSorts[0].groups.length === 0) {
    out.agentModelSorts[0].groups.push({ modelIds: [] });
  }
  const primaryGroup = out.agentModelSorts[0].groups[0];
  const baseIds = Array.isArray(primaryGroup.modelIds) ? primaryGroup.modelIds.slice() : [];
  const orderedIds = [...baseIds, ...index.sortModelIds];

  const mergedIds = [];
  const seenIds = new Set();
  for (const id of orderedIds) {
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    mergedIds.push(id);
  }
  primaryGroup.modelIds = mergedIds;

  return {
    mutated: true,
    data: out,
    stats: {
      models: index.injectedModelCount,
      variants: index.injectedVariantCount
    }
  };
}

export function resolveMagpieRouteForRequest({
  modelName = '',
  isOrchestratorWorker = false,
  isSubagent = false,
  isNativeOrchestratorPrimary = false,
  magpieCfg,
  catalogIndex,
  nativeModels = null
}) {
  const cfg = normalizeMagpieConfig(magpieCfg);
  const rawModel = String(modelName || '').trim();
  const resolvedNativeModels = Array.isArray(nativeModels)
    ? nativeModels
    : Array.isArray(catalogIndex?.nativeModels)
    ? catalogIndex.nativeModels
    : [];

  // Execution turns — orchestrator worker & subagents — run strictly down the executor chain.
  const wantsExecution = Boolean(isOrchestratorWorker || isSubagent);

  // 1. Direct selection from Antigravity model picker (regular or Orchestrator submenu)
  if (rawModel) {
    const directMeta =
      catalogIndex?.variantsById?.get(rawModel) || catalogIndex?.variantsByEnum?.get(rawModel) || null;
    if (directMeta) {
      if (!cfg.enabled) {
        return {
          matched: false,
          direct: true,
          missingOrDisabled: true,
          requestedModel: rawModel,
          reason: 'magpie-disabled'
        };
      }
      const head = {
        model: directMeta.model,
        effort: directMeta.effort || '',
        displayName: directMeta.displayName,
        via: 'magpie'
      };
      // The user picked this Magpie model in the native Orchestrator submenu (or in the Magpie
      // executor picker): execution turns start there but keep the configured failover tail, so a
      // 429 still degrades instead of killing the turn. Planning turns stay single-hop — the
      // primary model never degrades.
      if (wantsExecution) {
        const tail = buildExecutorChain({
          cfg: { ...cfg, executorModel: '' },
          catalogIndex,
          nativeModels: resolvedNativeModels,
          pickDefaultEffort
        }).filter((hop) => hop.model !== '__native_default__' && hop.model !== head.model);
        return {
          matched: true,
          direct: false,
          reason: isOrchestratorWorker ? 'executor-chain' : 'subagent-chain',
          lane: 'magpie',
          candidates: [head, ...tail]
        };
      }
      return {
        matched: true,
        direct: true,
        reason: directMeta.isOrchestratorEntry ? 'direct-orchestrator' : 'direct',
        lane: 'magpie',
        candidates: [head]
      };
    }
    if (isMagpieModelId(rawModel)) {
      return {
        matched: false,
        direct: true,
        missingOrDisabled: true,
        requestedModel: rawModel,
        reason: 'magpie-model-unavailable'
      };
    }
  }

  if (!cfg.enabled) {
    return { matched: false, direct: false, reason: '' };
  }

  // 2. Configured Orchestrator primary override (when user keeps a native Orchestrator in the
  // conversation picker and overrides the primary model in Magpie Orchestrator Enhancements).
  if (isNativeOrchestratorPrimary && !isOrchestratorWorker && !isSubagent && cfg.orchestratorModel) {
    const magpieIds = catalogIndex?.allModelsById ? catalogIndex.allModelsById : new Map();
    const nativeById = new Map();
    for (const m of resolvedNativeModels) {
      const id = String(m?.id || '').trim();
      if (id) nativeById.set(id, m);
    }
    const via = classifyModelLane(cfg.orchestratorModel, { magpieIds, nativeById });
    const info = via === 'magpie' ? magpieIds.get(cfg.orchestratorModel) : nativeById.get(cfg.orchestratorModel);
    const effort =
      via === 'magpie' && info ? pickDefaultEffort(info.reasoningLevels, cfg.defaultEfforts[cfg.orchestratorModel]) : '';
    return {
      matched: true,
      direct: true,
      reason: 'orchestrator-primary-override',
      lane: via,
      candidates: [
        {
          model: cfg.orchestratorModel,
          effort,
          displayName: info?.displayName || cfg.orchestratorModel,
          via
        }
      ]
    };
  }

  // 3. Execution turns — orchestrator worker & subagents — run strictly down the executor chain.
  if (wantsExecution) {
    const chain = buildExecutorChain({
      cfg,
      catalogIndex,
      nativeModels: resolvedNativeModels,
      pickDefaultEffort
    });
    if (chain.length === 0) return { matched: false, direct: false, reason: '' };
    return {
      matched: true,
      direct: false,
      reason: isOrchestratorWorker ? 'executor-chain' : 'subagent-chain',
      candidates: chain,
      lane: chain[0].via
    };
  }

  return { matched: false, direct: false, reason: '' };
}

export function createMagpieBridge({
  getConfig = () => DEFAULT_MAGPIE_CONFIG,
  getApiKey = () => '',
  customHome = '',
  fetchImpl = globalThis.fetch,
  cacheFile = '',
  log = () => {},
  onCatalogChange = null
} = {}) {
  let lastProbe = null;
  let lastProbeAt = 0;
  let inFlight = null;
  let lastCatalogCfgSig = '';
  let cachedCatalogIndex = buildMagpieCatalogIndex([], DEFAULT_MAGPIE_CONFIG);
  /**
   * Native models observed in the upstream available-models reply. Kept outside the catalog
   * signature on purpose: the gateway did not change when the native list did, so a stale
   * cached index is fine — but the execution chain must still see the current native models.
   */
  let nativeModels = [];
  let nativeMeta = extractNativeOrchestratorMeta(null);
  const cooldownMap = new Map();

  function sanitizeNativeModelRecord(m) {
    if (!m || typeof m !== 'object') return null;
    const id = String(m.id || '').trim();
    if (!id || id.startsWith(MAGPIE_MODEL_PREFIX)) return null;
    const out = {
      id,
      placeholder: String(m.placeholder || '').trim(),
      displayName: String(m.displayName || id).trim(),
      isOrchestrator: Boolean(m.isOrchestrator),
      executionModelPlaceholder: String(m.executionModelPlaceholder || '').trim()
    };
    const maxTokens = Number(m.maxTokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) out.maxTokens = Math.round(maxTokens);
    const maxOutputTokens = Number(m.maxOutputTokens);
    if (out.maxTokens && Number.isFinite(maxOutputTokens) && maxOutputTokens >= 0) {
      out.maxOutputTokens = Math.round(maxOutputTokens);
    }
    return out;
  }

  function sanitizeNativeModels(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of list) {
      const rec = sanitizeNativeModelRecord(raw);
      if (!rec || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec);
    }
    return out;
  }

  function nativeModelsSig(list) {
    return (Array.isArray(list) ? list : [])
      .map(
        (m) =>
          `${m?.id || ''}|${m?.placeholder || ''}|${m?.displayName || ''}|${Number(m?.maxTokens) || 0}|${Number(m?.maxOutputTokens) || 0}`
      )
      .join('\n');
  }

  function notifyCatalogChange() {
    if (typeof onCatalogChange !== 'function') return;
    try {
      onCatalogChange();
    } catch (err) {
      log(`[Magpie] catalog change hook error: ${err?.message || err}`);
    }
  }
  /**
   * The last gateway catalogue that actually answered. A probe failure must never erase it: an
   * in-flight agent turn is pinned to a `MODEL_PLACEHOLDER_Mxxxx`, and returning an empty list to
   * `fetchAvailableModels` deletes that enum from the language server's global catalogue, which
   * aborts the turn with `unknown model key`. Keeping the previous healthy list means a gateway
   * hiccup degrades to "models stay selectable" instead of "running conversation dies".
   */
  let lastGoodModels = [];
  let lastGoodBaseUrl = '';
  /** `variantId -> numeric slot`, persisted so a restart cannot renumber a live conversation. */
  const slotMap = Object.create(null);

  function loadCatalogCache() {
    if (!cacheFile) return;
    try {
      if (!fs.existsSync(cacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const models = Array.isArray(raw?.models) ? raw.models.filter((m) => m && m.id) : [];
      if (models.length > 0) lastGoodModels = models;
      if (typeof raw?.baseUrl === 'string' && raw.baseUrl) lastGoodBaseUrl = raw.baseUrl;
      const restoredNative = sanitizeNativeModels(raw?.nativeModels);
      if (restoredNative.length > 0) nativeModels = restoredNative;
      const seen = new Set();
      if (raw?.slotMap && typeof raw.slotMap === 'object') {
        for (const [variantId, slot] of Object.entries(raw.slotMap)) {
          const num = Number(slot);
          if (!variantId) continue;
          if (!Number.isInteger(num)) continue;
          if (num < MAGPIE_PLACEHOLDER_START || num > MAGPIE_PLACEHOLDER_MAX) continue;
          if (seen.has(num)) continue;
          seen.add(num);
          slotMap[variantId] = num;
        }
      }
    } catch {}
  }

  function persistCatalogCache() {
    if (!cacheFile) return;
    if (lastGoodModels.length === 0 && Object.keys(slotMap).length === 0 && nativeModels.length === 0) return;
    const payload = JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      baseUrl: lastGoodBaseUrl,
      models: lastGoodModels,
      slotMap,
      nativeModels
    });
    try {
      const tmp = `${cacheFile}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, cacheFile);
    } catch {
      try {
        fs.writeFileSync(cacheFile, payload, 'utf8');
      } catch {}
    }
  }

  /**
   * Models the user is actively pointing at — picker selection, orchestrator, executor, queue.
   * A provider that drops out of `/v1/models` for one probe must not take these away, otherwise a
   * turn that is already streaming against one of them loses its catalogue entry mid-flight.
   */
  function stickyModelIds(cfg) {
    const ids = new Set();
    for (const id of cfg.selectedModels || []) if (id) ids.add(String(id));
    if (cfg.orchestratorModel) ids.add(String(cfg.orchestratorModel));
    if (cfg.executorModel) ids.add(String(cfg.executorModel));
    for (const entry of cfg.executorQueue || []) {
      if (entry && entry.model) ids.add(String(entry.model));
    }
    return ids;
  }

  function mergeWithStickyModels(freshModels, cfg) {
    const list = Array.isArray(freshModels) ? freshModels.filter((m) => m && m.id) : [];
    if (lastGoodModels.length === 0) return list;
    const freshIds = new Set(list.map((m) => m.id));
    const sticky = stickyModelIds(cfg);
    const carried = [];
    for (const model of lastGoodModels) {
      if (!model || !model.id || freshIds.has(model.id)) continue;
      if (!sticky.has(String(model.id))) continue;
      carried.push(model);
      freshIds.add(model.id);
    }
    return carried.length > 0 ? [...list, ...carried] : list;
  }

  /**
   * The catalogue the rest of the module builds placeholders from. Once a healthy probe has landed
   * this is that list; a later failed probe keeps serving it rather than collapsing to nothing.
   */
  function getEffectiveModels() {
    if (lastGoodModels.length > 0) return lastGoodModels;
    return Array.isArray(lastProbe?.models) ? lastProbe.models : [];
  }

  function rebuildCatalogIndex() {
    const cfg = normalizeMagpieConfig(getConfig());
    const models = getEffectiveModels();
    lastCatalogCfgSig = JSON.stringify({
      syncMode: cfg.syncMode,
      selectedModels: cfg.selectedModels,
      defaultEfforts: cfg.defaultEfforts,
      count: models.length,
      ids: models.map((m) => m && m.id).join('\n')
    });
    const before = Object.keys(slotMap).length;
    cachedCatalogIndex = { ...buildMagpieCatalogIndex(models, cfg, { slotMap }), nativeModels };
    // New variants just claimed numbers; remember them so the next process start reuses them.
    if (Object.keys(slotMap).length !== before) {
      persistCatalogCache();
      notifyCatalogChange();
    }
    return cachedCatalogIndex;
  }

  // Restored before any probe runs, so the first `fetchAvailableModels` after a daemon restart
  // already answers with the catalogue the language server was previously told to expect.
  loadCatalogCache();

  /**
   * Records the native model list. Called from the available-models handler, which sees the
   * upstream reply before it is returned to the client.
   */
  function setNativeAvailableModels(availData) {
    const meta = extractNativeOrchestratorMeta(availData);
    nativeMeta = meta;
    const next = sanitizeNativeModels(meta.nativeModels);
    if (nativeModelsSig(next) === nativeModelsSig(nativeModels)) return cachedCatalogIndex;
    nativeModels = next;
    persistCatalogCache();
    rebuildCatalogIndex();
    notifyCatalogChange();
    return cachedCatalogIndex;
  }

  function setNativeModels(list) {
    const next = sanitizeNativeModels(list);
    if (nativeModelsSig(next) === nativeModelsSig(nativeModels)) return cachedCatalogIndex;
    nativeModels = next;
    persistCatalogCache();
    rebuildCatalogIndex();
    notifyCatalogChange();
    return cachedCatalogIndex;
  }

  async function probe({ force = false, baseUrlOverride = '' } = {}) {
    const cfg = normalizeMagpieConfig(getConfig());
    const now = Date.now();
    if (!force && lastProbe && now - lastProbeAt < 30_000 && !baseUrlOverride) {
      return lastProbe;
    }
    if (inFlight && !force) return await inFlight;

    inFlight = (async () => {
      try {
        const apiKey = typeof getApiKey === 'function' ? await getApiKey() : '';
        const res = await probeMagpieGateway({
          baseUrl: baseUrlOverride || cfg.baseUrl,
          apiKey,
          customHome,
          fetchImpl
        });
        lastProbe = res;
        lastProbeAt = Date.now();
        // A reachable gateway with a non-empty list is the new truth. A failure — timeout, 401,
        // 503, empty body — must not erase the last healthy catalogue, or every running turn
        // pinned to a `MODEL_PLACEHOLDER_Mxxxx` would fail on the next request.
        if (res && res.reachable && Array.isArray(res.models) && res.models.length > 0) {
          lastGoodModels = mergeWithStickyModels(res.models, cfg);
          if (res.baseUrl) lastGoodBaseUrl = res.baseUrl;
          rebuildCatalogIndex();
          persistCatalogCache();
          notifyCatalogChange();
        } else {
          rebuildCatalogIndex();
        }
        return res;
      } catch (err) {
        log(`[Magpie] probe error: ${err?.message || err}`);
        // Same reasoning as the unreachable branch above: keep serving the last good catalogue.
        try {
          lastProbeAt = Date.now();
          rebuildCatalogIndex();
        } catch {}
        return { reachable: false, baseUrl: '', version: '', models: [], error: err?.message || 'probe error' };
      } finally {
        inFlight = null;
      }
    })();
    return await inFlight;
  }

  async function ensureCatalog({ timeoutMs = 2500 } = {}) {
    const cfg = normalizeMagpieConfig(getConfig());
    if (!cfg.enabled) return [];
    if (lastProbe?.reachable && Date.now() - lastProbeAt < 30_000) {
      return getEffectiveModels();
    }
    await Promise.race([probe({ force: false }), new Promise((r) => setTimeout(r, timeoutMs))]);
    return getEffectiveModels();
  }

  function getCatalogIndex() {
    const cfg = normalizeMagpieConfig(getConfig());
    const models = getEffectiveModels();
    const sig = JSON.stringify({
      syncMode: cfg.syncMode,
      selectedModels: cfg.selectedModels,
      defaultEfforts: cfg.defaultEfforts,
      count: models.length,
      ids: models.map((m) => m && m.id).join('\n')
    });
    if (sig !== lastCatalogCfgSig) {
      return rebuildCatalogIndex();
    }
    if (cachedCatalogIndex.nativeModels !== nativeModels) {
      cachedCatalogIndex = { ...cachedCatalogIndex, nativeModels };
    }
    return cachedCatalogIndex;
  }

  /**
   * Probes models that are cooling down and releases the ones that answer again.
   *
   * A cooldown is a pessimistic guess: the gateway only knows a model refused *once*. Without a
   * probe an execution chain would stay on a later model until the cooldown timer expired, even
   * though the preferred model recovered seconds later. This probe turns the cooldown into a
   * temporary degradation that ends as soon as the model is actually reachable again.
   *
   * Only models whose cooldown has already run out are considered, and only the chain's leading
   * models are probed — a rare background cost, never on the request path.
   */
  /**
   * Probes cooled Magpie gateway models *during* their cooldown once `probeIntervalMs` has
   * elapsed, so a temporary degradation ends early when the preferred model recovers.
   *
   * Native upstream models (`via === 'native'`) are skipped because native upstream has no
   * zero-cost liveness probe; their cooldown expires naturally via `until`.
   * If a probe still fails, `failCount` increments and `until` is extended with stepped backoff
   * (capped at 1,800,000 ms) so dead models are not hammered.
   */
  async function recoverCooledModels({
    models = [],
    limit = 2,
    probeIntervalMs = 60_000,
    timeoutMs = 8_000,
    nowFn = Date.now
  } = {}) {
    const now = nowFn();
    const candidates = [];
    const seen = new Set();
    for (const raw of Array.isArray(models) ? models : []) {
      const id = typeof raw === 'string' ? raw : String(raw?.model || '');
      if (!id || seen.has(id)) continue;
      const entry = cooldownMap.get(id);
      if (!entry) continue;
      if (entry.via === 'native') continue;
      const lastMark = Number(entry.lastProbedAt || entry.cooledAt || 0);
      if (lastMark > 0 && now - lastMark < probeIntervalMs) continue;
      seen.add(id);
      candidates.push({ id, entry });
      if (candidates.length >= limit) break;
    }
    if (candidates.length === 0) return { ok: true, probed: [], recovered: [] };
    if (typeof fetchImpl !== 'function') return { ok: false, probed: [], recovered: [], error: 'fetch unavailable' };

    const cfg = normalizeMagpieConfig(getConfig());
    const apiKey = typeof getApiKey === 'function' ? await getApiKey() : '';
    const baseUrl = lastProbe?.baseUrl || cfg.baseUrl || discoverMagpieGateway({ customHome }).baseUrl;
    const probed = [];
    const recovered = [];
    for (const { id: model, entry } of candidates) {
      let res;
      try {
        res = await testMagpieModel({
          baseUrl,
          apiKey,
          model,
          effort: entry.effort || '',
          fetchImpl,
          timeoutMs
        });
      } catch (err) {
        res = { ok: false, status: 0, error: err?.message || 'probe failed' };
      }
      probed.push(model);
      if (res && res.ok) {
        cooldownMap.delete(model);
        recovered.push(model);
        log(`[Magpie] ${model} answers again; cooldown cleared`);
      } else {
        const nextFail = (Number(entry.failCount) || 1) + 1;
        const backoffMs = Math.min(1_800_000, probeIntervalMs * Math.pow(2, Math.min(nextFail - 1, 4)));
        cooldownMap.set(model, {
          ...entry,
          failCount: nextFail,
          lastProbedAt: now,
          until: Math.max(Number(entry.until) || 0, now + backoffMs),
          reason: res?.error || entry.reason || 'probe failed',
          status: res?.status || entry.status || 429
        });
      }
    }
    return { ok: true, probed, recovered };
  }

  function getCooldowns() {
    const now = Date.now();
    const out = {};
    for (const [model, info] of cooldownMap.entries()) {
      if (info && info.until > now) {
        out[model] = {
          until: info.until,
          remainingSec: Math.max(1, Math.ceil((info.until - now) / 1000)),
          reason: info.reason || '',
          status: info.status || 429
        };
      } else {
        cooldownMap.delete(model);
      }
    }
    return out;
  }

  function resetNativeState() {
    nativeModels = [];
    nativeMeta = extractNativeOrchestratorMeta(null);
    cooldownMap.clear();
    rebuildCatalogIndex();
  }

  return {
    probe,
    ensureCatalog,
    setNativeAvailableModels,
    setNativeModels,
    resetNativeState,
    getNativeModels: () => nativeModels,
    getNativeOrchestratorMeta: () => nativeMeta,
    getCachedModels: () => getEffectiveModels(),
    getCatalogIndex,
    getSlotMap: () => slotMap,
    persistCatalogCache,
    getEffectiveBaseUrl: () => {
      const cfg = normalizeMagpieConfig(getConfig());
      if (cfg.baseUrl) return cfg.baseUrl;
      if (lastProbe?.baseUrl) return lastProbe.baseUrl;
      if (lastGoodBaseUrl) return lastGoodBaseUrl;
      return discoverMagpieGateway({ customHome }).baseUrl;
    },
    getCooldownMap: () => cooldownMap,
    getCooldowns,
    recoverCooledModels,
    clearCooldowns: () => cooldownMap.clear(),
    getStatus: () => {
      const idx = getCatalogIndex();
      // `reachable` and `error` describe the *newest* probe, while the model list falls back to
      // the last healthy catalogue so a momentary gateway hiccup never blanks the settings panel.
      const fresh = Array.isArray(lastProbe?.models) && lastProbe.models.length > 0 ? lastProbe.models : [];
      const models = fresh.length > 0 ? fresh : getEffectiveModels();
      return {
        reachable: Boolean(lastProbe?.reachable),
        baseUrl: lastProbe?.baseUrl || normalizeMagpieConfig(getConfig()).baseUrl || lastGoodBaseUrl || discoverMagpieGateway({ customHome }).baseUrl,
        version: lastProbe?.version || '',
        error: lastProbe?.error || '',
        modelCount: models.length,
        models,
        injectedModelCount: idx.injectedModelCount,
        injectedVariantCount: idx.injectedVariantCount,
        injectedOrchCount: idx.injectedOrchCount || 0,
        slotCount: idx.slotCount,
        cooldowns: getCooldowns(),
        nativeOrchestrator: {
          defaultPrimary: nativeMeta.defaultPrimary,
          defaultExecutor: nativeMeta.defaultExecutor
        }
      };
    }
  };
}
