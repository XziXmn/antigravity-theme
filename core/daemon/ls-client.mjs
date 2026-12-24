/**
 * core/daemon/ls-client.mjs — Local Antigravity Language Server Discovery, Quota Aggregator & Conversation RPC
 *
 * Discovers the live language_server hub via ~/.gemini/antigravity/daemon/hub_*.json (verified by PID liveness),
 * fetches sanitized model quota buckets via GetUserStatus (zero PII retained), and invokes
 * product.v1.ConversationService (GetConversation / UpdateConversation) for progress-based title updates.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPidAlive, stripUtf8Bom } from '../shared.mjs';

const QUOTA_CACHE_TTL_MS = 8_000;
const MODELS_CACHE_TTL_MS = 60_000;

const LS_EFFORT_RANK = Object.freeze({
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8
});

const LS_EFFORT_DISPLAY = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent'
});

function normalizeLsEffortKey(raw) {
  const low = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (low === 'minimal') return 'minimal';
  if (low === 'low') return 'low';
  if (low === 'medium') return 'medium';
  if (low === 'high') return 'high';
  if (low === 'xhigh' || low === 'extrahigh' || low === 'extra') return 'xhigh';
  if (low === 'max') return 'max';
  if (low === 'ultra') return 'ultra';
  if (low === 'persistent') return 'persistent';
  return '';
}

function longestGroupedFamilyKey(modelId, grouped = {}) {
  const mid = String(modelId || '');
  let best = '';
  for (const key of Object.keys(grouped || {})) {
    if (!key) continue;
    if (mid === key || mid.startsWith(key + '-')) {
      if (key.length > best.length) best = key;
    }
  }
  return best;
}

/**
 * Parse `GetUserStatus` (`cascadeModelConfigData`) into normalized native model families and a flat
 * model list, filtering out disabled/custom/Magpie/orchestrator entries.
 */
export function parseLsAvailableModelFamilies(rawJson) {
  const cfgData = rawJson?.userStatus?.cascadeModelConfigData || {};
  const configs = Array.isArray(cfgData.clientModelConfigs) ? cfgData.clientModelConfigs : [];
  const grouped = cfgData.groupedModels && typeof cfgData.groupedModels === 'object' ? cfgData.groupedModels : {};

  const familyMap = new Map();
  const seenIds = new Set();
  const models = [];

  for (const item of configs) {
    if (!item || typeof item !== 'object' || item.disabled || item.isCustom) continue;
    const id = String(item.modelId || item.modelOrAlias?.model || '').trim();
    if (!id || seenIds.has(id)) continue;
    const lowId = id.toLowerCase();
    if (
      lowId.startsWith('ag-mp-') ||
      lowId.startsWith('ag-ext-') ||
      item.tagTitle === 'Magpie' ||
      /^gemini-pro-orchestrator(?:-|$)/i.test(id) ||
      lowId === 'gemini-pro-coordinator'
    ) {
      continue;
    }
    seenIds.add(id);

    const displayName = String(item.label || id).trim();
    models.push({ id, label: displayName });

    const effMatch = displayName.match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra\s*High|Max|Ultra|Persistent)\)\s*$/i);
    const idEffortMatch = id.match(/-(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i);
    const effKey = effMatch
      ? normalizeLsEffortKey(effMatch[2])
      : idEffortMatch
      ? normalizeLsEffortKey(idEffortMatch[1])
      : '';
    const groupedKey = longestGroupedFamilyKey(id, grouped);
    const grpMeta = groupedKey ? grouped[groupedKey] : null;
    const baseName =
      String(grpMeta?.displayName || '').trim() ||
      (effMatch ? effMatch[1].trim() : displayName) ||
      id;
    const familyKey =
      groupedKey ||
      baseName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') ||
      id;

    let fam = familyMap.get(familyKey);
    if (!fam) {
      fam = {
        key: familyKey,
        name: baseName,
        rawSingleName: displayName,
        entries: []
      };
      familyMap.set(familyKey, fam);
    }
    fam.entries.push({
      id,
      displayName,
      effKey,
      label: effKey ? LS_EFFORT_DISPLAY[effKey] : ''
    });
  }

  const families = [];
  for (const fam of familyMap.values()) {
    const hasDistinctEfforts = fam.entries.length > 1 && fam.entries.every((e) => Boolean(e.effKey));
    const isHelium = /gemini.*helium/i.test(fam.name) || /gemini.*helium/i.test(fam.key);
    const isFlash = /gemini.*flash/i.test(fam.name) || /gemini.*flash/i.test(fam.key);
    const isHydrogen = /gemini.*hydrogen/i.test(fam.name) || /gemini.*hydrogen/i.test(fam.key);
    if (hasDistinctEfforts) {
      fam.entries.sort((a, b) => (LS_EFFORT_RANK[a.effKey] || 99) - (LS_EFFORT_RANK[b.effKey] || 99));
      const defaultEntry =
        fam.entries.find((e) => e.effKey === 'low') ||
        fam.entries.find((e) => e.effKey === 'medium') ||
        fam.entries[0];
      families.push({
        key: fam.key,
        name: fam.name,
        recommended: false,
        _isHelium: isHelium,
        _isFlash: isFlash,
        _isHydrogen: isHydrogen,
        defaultEffort: defaultEntry ? defaultEntry.label : '',
        efforts: fam.entries.map((e) => ({ label: e.label, id: e.id }))
      });
    } else {
      const first = fam.entries[0];
      families.push({
        key: fam.key,
        name: first.displayName,
        recommended: false,
        _isHelium: isHelium,
        _isFlash: isFlash,
        _isHydrogen: isHydrogen,
        singleId: first.id,
        efforts: []
      });
    }
  }

  const hasHelium = families.some((f) => f._isHelium);
  const hasFlash = families.some((f) => f._isFlash);
  for (const f of families) {
    f.recommended = hasHelium ? f._isHelium : hasFlash ? f._isFlash : f._isHydrogen;
    delete f._isHelium;
    delete f._isFlash;
    delete f._isHydrogen;
  }

  families.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return 0;
  });

  return { families, models };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * Scan ~/.gemini/antigravity/daemon/hub_*.json (and insiders) to find all live language_server candidates sorted by mtime desc.
 */
export function discoverLiveHubCandidates({ customHome = '', isAliveFn = isPidAlive, channel = 'auto' } = {}) {
  const home = customHome || os.homedir();
  const dirs = [];
  if (channel === 'insiders') {
    dirs.push(path.join(home, '.gemini', 'antigravity-insiders', 'daemon'));
  } else if (channel === 'stable') {
    dirs.push(path.join(home, '.gemini', 'antigravity', 'daemon'));
  } else {
    dirs.push(
      path.join(home, '.gemini', 'antigravity', 'daemon'),
      path.join(home, '.gemini', 'antigravity-insiders', 'daemon')
    );
  }

  const candidates = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_\d+\.json$/i.test(name)) continue;
      const fullPath = path.join(dir, name);
      const data = readJsonSafe(fullPath);
      if (!data || typeof data !== 'object') continue;
      const port = Number(data.httpPort || data.port || 0);
      const csrfToken = typeof data.csrfToken === 'string' ? data.csrfToken.trim() : '';
      const pid = Number(data.pid || 0);
      if (!Number.isInteger(port) || port <= 0 || !csrfToken) continue;
      if (pid > 0 && typeof isAliveFn === 'function' && !isAliveFn(pid)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
      } catch {}
      candidates.push({
        host: '127.0.0.1',
        port,
        address: `127.0.0.1:${port}`,
        csrfToken,
        pid,
        lsVersion: String(data.lsVersion || ''),
        mtimeMs
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

/**
 * Return the newest live language_server hub via ~/.gemini/antigravity/daemon/hub_*.json.
 */
export function discoverLiveHub(opts = {}) {
  return discoverLiveHubCandidates(opts)[0] || null;
}

/**
 * Classify one model row into a quota pool family before bucketing.
 *
 * Buckets are keyed by (fraction, resetTime), so an account sitting at a full 100% across every
 * model reports one identical window for all of them. Without a family component in the key the
 * Gemini and Claude/GPT rows collapse into a single mixed bucket, and classifyBucketName() then
 * labels that whole bucket "Claude" because it sees a Claude label inside it. Grouping by family
 * first keeps each pool separate even when their windows happen to match exactly.
 */
function classifySingleModelFamily(label = '', modelId = '') {
  const joined = `${label} ${modelId}`.toLowerCase();
  if (/\bgemini\b/.test(joined)) return 'gemini';
  if (/\bclaude\b/.test(joined) || /\bgpt\b/.test(joined)) return 'claude-gpt';
  if (/\bdeepseek\b/.test(joined)) return 'deepseek';
  return 'other';
}

function classifyBucketName(labels = []) {
  const joined = labels.join(' | ').toLowerCase();
  const hasGemini = /\bgemini\b/.test(joined);
  const hasClaude = /\bclaude\b/.test(joined);
  const hasGpt = /\bgpt\b/.test(joined);
  const hasDeepSeek = /\bdeepseek\b/.test(joined);
  if (hasGemini && !hasClaude && !hasGpt) return { key: 'gemini', label: 'Gemini' };
  if (hasClaude && hasGpt) return { key: 'claude-gpt', label: 'Claude / GPT' };
  if (hasClaude) return { key: 'claude', label: 'Claude' };
  if (hasGpt) return { key: 'gpt', label: 'GPT' };
  if (hasDeepSeek) return { key: 'deepseek', label: 'DeepSeek' };
  const first = String(labels[0] || 'Other').replace(/\s*\([^)]*\)\s*$/, '').trim();
  return { key: first.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'other', label: first || 'Other' };
}

/**
 * Normalize raw GetUserStatus response into a compact, PII-free quota summary suitable for UI display.
 */
export function parseUserStatusQuota(rawJson, nowMs = Date.now()) {
  const us = rawJson?.userStatus && typeof rawJson.userStatus === 'object' ? rawJson.userStatus : {};
  const planStatus = us.planStatus && typeof us.planStatus === 'object' ? us.planStatus : {};
  const planInfo = planStatus.planInfo && typeof planStatus.planInfo === 'object' ? planStatus.planInfo : {};
  const configs = Array.isArray(us.cascadeModelConfigData?.clientModelConfigs)
    ? us.cascadeModelConfigData.clientModelConfigs
    : [];

  const grouped = new Map();
  for (const item of configs) {
    if (!item || typeof item !== 'object') continue;
    const mid = String(item.modelId || '').trim().toLowerCase();
    if (mid.startsWith('ag-ext-') || mid.startsWith('ag-mp-') || item.tagTitle === 'Magpie') continue;
    const label = String(item.label || item.modelOrAlias?.model || '').trim();
    if (!label) continue;
    const qi = item.quotaInfo && typeof item.quotaInfo === 'object' ? item.quotaInfo : null;
    if (!qi) continue;
    const hasFraction = typeof qi.remainingFraction === 'number' && Number.isFinite(qi.remainingFraction);
    const resetTime = typeof qi.resetTime === 'string' ? qi.resetTime.trim() : '';
    if (!hasFraction && !resetTime) continue;
    const frac = hasFraction ? Math.max(0, Math.min(1, qi.remainingFraction)) : null;
    const family = classifySingleModelFamily(label, mid);
    const groupKey = `${family}|${frac === null ? 'na' : frac.toFixed(4)}|${resetTime}`;
    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, { remainingFraction: frac, resetTime, labels: [] });
    }
    grouped.get(groupKey).labels.push(label);
  }

  const buckets = [];
  const seenKeys = new Set();
  for (const g of grouped.values()) {
    const meta = classifyBucketName(g.labels);
    let key = meta.key;
    if (seenKeys.has(key)) key = `${key}-${buckets.length + 1}`;
    seenKeys.add(key);
    const resetMs = g.resetTime ? Date.parse(g.resetTime) : NaN;
    const isExpired = Number.isFinite(resetMs) && resetMs <= nowMs;
    const resetInSec = isExpired
      ? 0
      : Number.isFinite(resetMs)
      ? Math.max(0, Math.round((resetMs - nowMs) / 1000))
      : null;
    const remainingFraction = isExpired ? 1 : g.remainingFraction;
    const remainingPct = isExpired
      ? 100
      : g.remainingFraction === null
      ? null
      : Math.round(g.remainingFraction * 100);
    buckets.push({
      key,
      label: meta.label,
      remainingFraction,
      remainingPct,
      resetTime: isExpired ? '' : g.resetTime,
      resetInSec,
      modelCount: g.labels.length
    });
  }

  // Stable order: Gemini first, then Claude/GPT, then others
  const rank = (k) => (k === 'gemini' ? 0 : k.startsWith('claude') ? 1 : k.startsWith('gpt') ? 2 : 3);
  buckets.sort((a, b) => rank(a.key) - rank(b.key) || b.modelCount - a.modelCount);

  return {
    ok: true,
    fetchedAt: nowMs,
    planName: String(planInfo.planName || us.userTier?.name || '').trim(),
    availablePromptCredits:
      typeof planStatus.availablePromptCredits === 'number' ? planStatus.availablePromptCredits : null,
    availableFlowCredits:
      typeof planStatus.availableFlowCredits === 'number' ? planStatus.availableFlowCredits : null,
    groups: buckets.map((b) => {
      // GetUserStatus reports a single quota window per model group. A window whose reset lands more
      // than 6 hours out is the weekly bucket, anything shorter belongs to the 5-hour bucket.
      const win = {
        remainingFraction: b.remainingFraction,
        remainingPct: b.remainingPct,
        resetTime: b.resetTime,
        resetInSec: b.resetInSec
      };
      const isWeekly = typeof b.resetInSec === 'number' && b.resetInSec > 6 * 3600;
      // The status endpoint reports min(5h, weekly) and never says which pool is tighter. An untrimmed
      // 100% with a live reset means neither pool was consumed, so the weekly row must not vanish.
      const bothFull = !isWeekly && b.remainingFraction === 1 && b.resetInSec !== 0;
      const fullWeekly = { remainingFraction: 1, remainingPct: 100, resetTime: '', resetInSec: null };
      return {
        key: b.key,
        label: b.label,
        fiveHour: isWeekly ? null : win,
        weekly: isWeekly ? win : bothFull ? fullWeekly : null
      };
    }),
    buckets
  };
}

function quotaPoolFamily(key) {
  const k = String(key || '').toLowerCase();
  if (k.startsWith('gemini')) return 'gemini';
  if (k.startsWith('gpt') || k.startsWith('claude')) return 'claude-gpt';
  return k;
}

function cloneIfLiveTimestampedWindow(win, nowMs) {
  if (typeof win?.resetTime !== 'string') return null;
  const resetMs = Date.parse(win.resetTime);
  if (!(resetMs > nowMs)) return null;
  return { ...win, resetInSec: Math.round((resetMs - nowMs) / 1000) };
}

export function preserveUnexpiredQuotaWindows(nextQuota, prevQuota, nowMs = Date.now()) {
  if (!Array.isArray(nextQuota?.groups) || !Array.isArray(prevQuota?.groups)) return nextQuota;

  const groups = nextQuota.groups.map((group) => {
    if (!group?.key) return group;
    const family = quotaPoolFamily(group.key);
    const previous = prevQuota.groups.find((entry) => entry?.key === group.key) ||
      prevQuota.groups.find((entry) => quotaPoolFamily(entry?.key) === family);
    if (!previous) return group;

    const oldWeekly = cloneIfLiveTimestampedWindow(previous.weekly, nowMs);
    const inferredFull = group.weekly?.remainingPct === 100 && !group.weekly.resetTime;
    const keepWeekly = oldWeekly && (!group.weekly ||
      (inferredFull && typeof oldWeekly.remainingPct === 'number' && oldWeekly.remainingPct < 100));
    const weekly = keepWeekly ? oldWeekly : group.weekly;
    const weeklyExhausted = typeof weekly?.remainingPct === 'number' && weekly.remainingPct <= 1;
    const fiveHour = !group.fiveHour && !weeklyExhausted
      ? cloneIfLiveTimestampedWindow(previous.fiveHour, nowMs) || group.fiveHour
      : group.fiveHour;
    return { ...group, weekly, fiveHour };
  });
  return { ...nextQuota, groups };
}

/**
 * Per-model `fetchAvailableModels` and the grouped `retrieveUserQuotaSummary` answer different
 * questions: Google omits a model group from the summary once that group's weekly pool is nearly
 * exhausted, while the per-model endpoint still reports its remaining fraction. Merge the two so a
 * depleted pool shows up as 0% instead of silently disappearing from the dashboard.
 */
export function mergeMissingQuotaGroups(primary, fallback) {
  if (!primary) return fallback || null;
  if (!fallback) return primary;

  // `retrieveUserQuotaSummary` names the third-party pool "claude-gpt", while `GetUserStatus`
  // splits it into separate "claude" and "gpt" keys. Match by pool family, otherwise the fallback
  // would add a duplicate row next to a pool the summary already reported.
  const rank = (k) => {
    const f = quotaPoolFamily(k);
    return f === 'gemini' ? 0 : f === 'claude-gpt' ? 1 : 2;
  };
  const primaryGroups = Array.isArray(primary.groups) ? primary.groups : [];
  const fallbackGroups = Array.isArray(fallback.groups) ? fallback.groups : [];
  const seen = new Set(primaryGroups.map((g) => g && quotaPoolFamily(g.key)).filter(Boolean));

  const merged = primaryGroups.slice();
  for (const g of fallbackGroups) {
    if (!g || !g.key) continue;
    const fam = quotaPoolFamily(g.key);
    if (!fam || seen.has(fam)) continue;
    seen.add(fam);
    merged.push(g);
  }
  merged.sort((a, b) => rank(a.key) - rank(b.key));

  const primaryBuckets = Array.isArray(primary.buckets) ? primary.buckets : [];
  const buckets = primaryBuckets.slice();
  const seenBucket = new Set(primaryBuckets.map((b) => b && quotaPoolFamily(b.key)).filter(Boolean));
  for (const g of merged) {
    if (!g || !g.key) continue;
    const fam = quotaPoolFamily(g.key);
    if (!fam || seenBucket.has(fam)) continue;
    const win = g.fiveHour || g.weekly;
    if (!win) continue;
    seenBucket.add(fam);
    buckets.push({
      key: g.key,
      label: g.label,
      remainingFraction: win.remainingFraction ?? null,
      remainingPct: win.remainingPct ?? null,
      resetTime: win.resetTime || '',
      resetInSec: win.resetInSec ?? null,
      modelCount: 0
    });
  }
  buckets.sort((a, b) => rank(a.key) - rank(b.key));

  return {
    ...primary,
    planName: primary.planName || fallback.planName || '',
    availablePromptCredits: primary.availablePromptCredits ?? fallback.availablePromptCredits ?? null,
    availableFlowCredits: primary.availableFlowCredits ?? fallback.availableFlowCredits ?? null,
    groups: merged,
    buckets
  };
}

function normalizeQuotaWindow(bucket, nowMs) {
  if (!bucket || typeof bucket !== 'object') return null;
  const disabled = bucket.disabled === true;
  const hasFrac = typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction);
  const frac = hasFrac ? Math.max(0, Math.min(1, bucket.remainingFraction)) : null;
  const resetTime = typeof bucket.resetTime === 'string' ? bucket.resetTime.trim() : '';
  const resetMs = resetTime ? Date.parse(resetTime) : NaN;
  if (frac === null && !resetTime && !disabled) return null;
  if (!disabled && Number.isFinite(resetMs) && resetMs <= nowMs) {
    // Antigravity LS reports stale pre-reset fraction until the next request; treat elapsed resetTime as restored
    return {
      remainingFraction: 1,
      remainingPct: 100,
      resetTime: '',
      resetInSec: 0,
      expiredReset: true
    };
  }
  const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;
  return {
    remainingFraction: frac,
    remainingPct: frac === null ? null : Math.round(frac * 100),
    resetTime,
    resetInSec,
    ...(disabled ? { disabled, disabledReason: String(bucket.description || '').trim() } : {})
  };
}

/**
 * Parse RetrieveUserQuotaSummary response (contains both 5-hour and weekly quota windows per model group).
 */
export function parseQuotaSummary(rawJson, nowMs = Date.now(), { planName = '' } = {}) {
  const resp = rawJson?.response && typeof rawJson.response === 'object' ? rawJson.response : rawJson || {};
  const rawGroups = Array.isArray(resp.groups) ? resp.groups : [];
  if (rawGroups.length === 0) return null;

  const groups = [];
  const buckets = [];
  const seenKeys = new Set();

  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const displayName = String(g.displayName || '').trim();
    const meta = classifyBucketName([displayName, String(g.description || '')]);
    let key = meta.key;
    if (seenKeys.has(key)) key = `${key}-${groups.length + 1}`;
    seenKeys.add(key);

    const gBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    let fiveHour = null;
    let fallbackFiveHour = null;
    let weekly = null;
    for (const b of gBuckets) {
      const win = String(b?.window || b?.bucketId || '').toLowerCase();
      const next = normalizeQuotaWindow(b, nowMs);
      if (!next) continue;
      if (win.includes('week')) {
        if (!weekly || (weekly.disabled && !next.disabled)) weekly = next;
      } else if (win.includes('5h') || win.includes('hour')) {
        if (!fiveHour || (fiveHour.disabled && !next.disabled)) fiveHour = next;
      } else if (!fallbackFiveHour || (fallbackFiveHour.disabled && !next.disabled)) {
        fallbackFiveHour = next;
      }
    }
    fiveHour ??= fallbackFiveHour;
    if (!fiveHour && !weekly) continue;
    groups.push({ key, label: meta.label, fiveHour, weekly });
    const primary = [fiveHour, weekly].find((window) => window && !window.disabled) || fiveHour || weekly;
    buckets.push({
      key,
      label: meta.label,
      remainingFraction: primary.remainingFraction,
      remainingPct: primary.remainingPct,
      resetTime: primary.resetTime,
      resetInSec: primary.resetInSec,
      modelCount: 0,
      ...(primary.disabled ? { disabled: true, disabledReason: primary.disabledReason } : {})
    });
  }

  if (groups.length === 0) return null;
  const rank = (k) => (k === 'gemini' ? 0 : k.startsWith('claude') ? 1 : k.startsWith('gpt') ? 2 : 3);
  groups.sort((a, b) => rank(a.key) - rank(b.key));
  buckets.sort((a, b) => rank(a.key) - rank(b.key));

  return {
    ok: true,
    fetchedAt: nowMs,
    planName: String(planName || '').trim(),
    availablePromptCredits: null,
    availableFlowCredits: null,
    groups,
    buckets
  };
}

export function createLanguageServerClient({
  customHome = '',
  fetchImpl = globalThis.fetch,
  discoverFn = discoverLiveHub,
  discoverCandidatesFn = null,
  nowFn = () => Date.now(),
  cacheTtlMs = QUOTA_CACHE_TTL_MS
} = {}) {
  let cachedQuota = null;
  let cachedIdentity = null;
  let cachedModels = null;
  let inFlightQuota = null;
  let inFlightModels = null;
  let lastHubKey = '';
  let cachedEmail = '';

  function updateCachedModelsFromStatus(rawJson, hKey, fetchedAt = nowFn()) {
    if (!rawJson || typeof rawJson !== 'object') return null;
    const parsed = parseLsAvailableModelFamilies(rawJson);
    if (parsed.families.length > 0) {
      cachedModels = {
        ok: true,
        fetchedAt,
        hubKey: hKey || '',
        families: parsed.families,
        models: parsed.models
      };
    }
    return parsed;
  }

  function hubKeyOf(hub) {
    if (!hub) return '';
    return `${hub.pid || 0}:${hub.port || 0}`;
  }

  function extractIdentityFromStatus(rawJson) {
    const us = rawJson?.userStatus && typeof rawJson.userStatus === 'object' ? rawJson.userStatus : null;
    if (!us) return null;
    const email = String(us.email || us.userEmail || '').trim().toLowerCase();
    const name = String(us.name || us.displayName || '').trim();
    const planName = String(us.planStatus?.planInfo?.planName || us.userTier?.name || '').trim();
    if (!email && !name) return null;
    return { email, name, planName, fetchedAt: nowFn() };
  }

  function resolveHubCandidates() {
    if (typeof discoverCandidatesFn === 'function') {
      const list = discoverCandidatesFn({ customHome });
      return Array.isArray(list) ? list.filter(Boolean) : [];
    }
    if (discoverFn === discoverLiveHub) {
      return discoverLiveHubCandidates({ customHome });
    }
    const single = typeof discoverFn === 'function' ? discoverFn({ customHome }) : null;
    return single ? [single] : [];
  }

  function resolveHub() {
    return resolveHubCandidates()[0] || null;
  }

  async function postLs(hub, endpointPath, bodyObj, { connectProtocol = false, timeoutMs = 6000 } = {}) {
    if (!hub || typeof fetchImpl !== 'function') {
      return { ok: false, status: 0, data: null, error: 'language_server unavailable' };
    }
    const headers = { 'Content-Type': 'application/json' };
    if (connectProtocol) {
      headers['Connect-Protocol-Version'] = '1';
      headers['x-antigravity-csrf-token'] = hub.csrfToken;
    } else {
      headers['x-codeium-csrf-token'] = hub.csrfToken;
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(`http://${hub.address}${endpointPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj || {}),
        signal: ctrl ? ctrl.signal : undefined
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {}
      return { ok: res.ok, status: res.status, data, error: res.ok ? '' : `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, status: 0, data: null, error: err?.message || String(err || 'request failed') };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function getQuotaStatus({ force = false } = {}) {
    const now = nowFn();
    const candidates = resolveHubCandidates().slice(0, 3);
    const primaryHubKey = hubKeyOf(candidates[0]);
    if (primaryHubKey && lastHubKey && primaryHubKey !== lastHubKey) {
      cachedQuota = null;
      cachedIdentity = null;
    }
    if (
      !force &&
      cachedQuota &&
      now - cachedQuota.fetchedAt < cacheTtlMs &&
      (!primaryHubKey || cachedQuota.hubKey === primaryHubKey)
    ) {
      return cachedQuota;
    }
    if (candidates.length === 0) {
      return { ok: false, error: 'hub not found', groups: [], buckets: [], fetchedAt: now };
    }
    if (inFlightQuota) return await inFlightQuota;
    let settled = false;
    const promise = (async () => {
      try {
        let lastErr = '';
        for (const hub of candidates) {
          const hKey = hubKeyOf(hub);
          const [summaryRes, statusRes] = await Promise.all([
            postLs(hub, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {}),
            postLs(hub, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {})
          ]);
          const nowDone = nowFn();
          if (statusRes.ok && statusRes.data) {
            updateCachedModelsFromStatus(statusRes.data, hKey, nowDone);
          }
          const extractedId = statusRes.ok && statusRes.data ? extractIdentityFromStatus(statusRes.data) : null;
          if (extractedId?.email && cachedEmail && extractedId.email !== cachedEmail) {
            cachedQuota = null;
          }
          if (extractedId) {
            cachedIdentity = { ...extractedId, hubKey: hKey };
            if (extractedId.email) cachedEmail = extractedId.email;
          }
          const statusParsed = statusRes.ok && statusRes.data ? parseUserStatusQuota(statusRes.data, nowDone) : null;
          const summaryParsed =
            summaryRes.ok && summaryRes.data
              ? parseQuotaSummary(summaryRes.data, nowDone, { planName: statusParsed?.planName || '' })
              : null;
          // The summary drops a group once its weekly pool is nearly exhausted; backfill it from the
          // per-model status endpoint so depleted pools still render instead of vanishing.
          const parsed = mergeMissingQuotaGroups(summaryParsed, statusParsed);
          if (parsed) {
            const enriched = {
              ...parsed,
              accountEmail: extractedId?.email || '',
              hubPid: hub.pid || 0,
              hubKey: hKey
            };
            lastHubKey = hKey;
            cachedQuota = enriched;
            return enriched;
          }
          lastErr = summaryRes.error || statusRes.error || 'Quota RPC failed';
        }
        if (
          cachedQuota &&
          primaryHubKey &&
          cachedQuota.hubKey === primaryHubKey &&
          now - cachedQuota.fetchedAt < 120_000
        ) {
          return { ...cachedQuota, staleFallback: true };
        }
        return {
          ok: false,
          error: lastErr || 'Quota RPC failed',
          groups: [],
          buckets: [],
          fetchedAt: now
        };
      } finally {
        settled = true;
        if (inFlightQuota === promise) inFlightQuota = null;
      }
    })();
    if (!settled) inFlightQuota = promise;
    return await promise;
  }

  async function getConversation(conversationId) {
    const cid = String(conversationId || '').trim();
    if (!cid) return { ok: false, error: 'missing conversationId' };
    const hub = resolveHub();
    if (!hub) return { ok: false, error: 'hub not found' };
    return await postLs(
      hub,
      '/product.v1.ConversationService/GetConversation',
      { conversationId: cid },
      { connectProtocol: true }
    );
  }

  async function updateConversationTitle(conversationId, title) {
    const cid = String(conversationId || '').trim();
    const cleanTitle = String(title || '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/^["'“”「」『』《》【】\[\]]+|["'“”「」『』《》【】\[\]]+$/g, '')
      .trim()
      .slice(0, 48);
    if (!cid || !cleanTitle) return { ok: false, error: 'invalid arguments' };
    const hub = resolveHub();
    if (!hub) return { ok: false, error: 'hub not found' };
    return await postLs(
      hub,
      '/product.v1.ConversationService/UpdateConversation',
      { conversationId: cid, annotations: { title: cleanTitle } },
      { connectProtocol: true }
    );
  }

  async function getUserIdentity({ force = false } = {}) {
    const now = nowFn();
    const candidates = resolveHubCandidates().slice(0, 3);
    const primaryHubKey = hubKeyOf(candidates[0]);
    if (primaryHubKey && lastHubKey && primaryHubKey !== lastHubKey) {
      cachedQuota = null;
      cachedIdentity = null;
    }
    if (
      !force &&
      cachedIdentity &&
      now - cachedIdentity.fetchedAt < 60000 &&
      (!primaryHubKey || cachedIdentity.hubKey === primaryHubKey)
    ) {
      return cachedIdentity;
    }
    for (const hub of candidates) {
      const hKey = hubKeyOf(hub);
      const statusRes = await postLs(hub, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {});
      const extracted = statusRes.ok && statusRes.data ? extractIdentityFromStatus(statusRes.data) : null;
      if (extracted) {
        lastHubKey = hKey;
        if (extracted.email) cachedEmail = extracted.email;
        cachedIdentity = { ...extracted, hubKey: hKey };
        return cachedIdentity;
      }
    }
    return cachedIdentity && (!primaryHubKey || cachedIdentity.hubKey === primaryHubKey) ? cachedIdentity : null;
  }

  async function getCascadeExecutionStatus(cascadeId) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return { ok: false, running: false };
    const hub = resolveHub();
    if (!hub) return { ok: false, running: false };
    const res = await postLs(hub, '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {}, { timeoutMs: 2500 });
    if (!res.ok || !res.data) return { ok: false, running: false };
    const summaries = res.data.trajectorySummaries || res.data.trajectory_summaries || {};
    const entry = summaries[cid] || null;
    const rawStatus = String(entry?.status || '').toUpperCase();
    const running = rawStatus.includes('RUNNING') || rawStatus === '2';
    return { ok: true, running, status: rawStatus };
  }

  async function refreshAvailableModels({ forceRefresh = true } = {}) {
    const candidates = resolveHubCandidates().slice(0, 3);
    if (candidates.length === 0) return { ok: false, error: 'hub not found' };
    let lastErr = 'GetAvailableModels failed';
    for (const hub of candidates) {
      const r = await postLs(
        hub,
        '/exa.language_server_pb.LanguageServerService/GetAvailableModels',
        { forceRefresh: Boolean(forceRefresh) },
        { timeoutMs: 8000 }
      );
      if (r.ok) {
        if (forceRefresh) {
          void postLs(hub, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {}, { timeoutMs: 4000 }).catch(
            () => {}
          );
        }
        const availData = r.data?.response || r.data || {};
        const modelsObj = availData.models && typeof availData.models === 'object' ? availData.models : {};
        return {
          ok: true,
          status: r.status || 200,
          hubPid: hub.pid || 0,
          modelCount: Object.keys(modelsObj).length,
          availData
        };
      }
      lastErr = r.error || lastErr;
    }
    return { ok: false, error: lastErr };
  }

  async function getAvailableModels({ force = false } = {}) {
    const now = nowFn();
    const candidates = resolveHubCandidates().slice(0, 3);
    const primaryHubKey = hubKeyOf(candidates[0]);
    if (primaryHubKey && lastHubKey && primaryHubKey !== lastHubKey) {
      cachedModels = null;
    }
    if (
      !force &&
      cachedModels &&
      now - cachedModels.fetchedAt < MODELS_CACHE_TTL_MS &&
      (!primaryHubKey || cachedModels.hubKey === primaryHubKey)
    ) {
      return cachedModels;
    }
    if (candidates.length === 0) {
      return { ok: false, error: 'hub not found', fetchedAt: now, families: [], models: [] };
    }
    if (inFlightModels) return await inFlightModels;
    let settled = false;
    const promise = (async () => {
      try {
        let lastErr = 'GetUserStatus failed';
        for (const hub of candidates) {
          const hKey = hubKeyOf(hub);
          const statusRes = await postLs(hub, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {});
          if (statusRes.ok && statusRes.data) {
            const nowDone = nowFn();
            const parsed = updateCachedModelsFromStatus(statusRes.data, hKey, nowDone);
            lastHubKey = hKey;
            if (parsed && parsed.families.length > 0) {
              return cachedModels;
            }
          }
          lastErr = statusRes.error || lastErr;
        }
        if (cachedModels && (!primaryHubKey || cachedModels.hubKey === primaryHubKey)) {
          return cachedModels;
        }
        return { ok: false, error: lastErr, fetchedAt: now, families: [], models: [] };
      } finally {
        settled = true;
        if (inFlightModels === promise) inFlightModels = null;
      }
    })();
    if (!settled) inFlightModels = promise;
    return await promise;
  }

  function invalidateCache() {
    cachedQuota = null;
    cachedIdentity = null;
    cachedModels = null;
    lastHubKey = '';
    cachedEmail = '';
  }

  return {
    resolveHub,
    getQuotaStatus,
    getUserIdentity,
    getCachedQuota: () => cachedQuota,
    getAvailableModels,
    getCachedModels: () => cachedModels,
    invalidateCache,
    getConversation,
    updateConversationTitle,
    getCascadeExecutionStatus,
    refreshAvailableModels
  };
}
