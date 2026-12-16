/**
 * core/daemon/sqlite-metrics.mjs — Incremental Conversation DB Reader (node:sqlite)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseGenMetadataRow,
  parseExecutorMetadataRow,
  parseCheckpointStepInfo,
  extractStepStartMs,
  extractUserStepSig,
  extractStep17Message,
  extractProtoLeafStrings,
  extractStepTimingMs,
  parseStepToolSummary,
  extractStepsChecklistFromRows,
  isCancelText
} from './protobuf.mjs';
import { readRecentLsRetryInfo } from './ls-log.mjs';
import {
  fmtTok,
  formatContextLimitLabel,
  buildInlineTelemetryHtml,
  buildMetricsTooltipHtml,
  buildTurnSummaries,
  shortModelDisplaySafe
} from './telemetry-renderer.mjs';
import { estimateRequestCostUsd } from './usage-analytics.mjs';

/**
 * 紧凑短名：先交给渲染层统一清洗（渠道尾缀、括号、网关前缀、档位），Gemini 家族再缩到词干，
 * 这样左下角既不会出现 `DeepSeek V4.1 Flash · Com` 这种把「当前」徽章挤掉的半截尾巴，
 * 也保留了 `Neon` / `Hydrogen` / `3.8 Flash` 一贯的短名风格。
 */
function shortModelDisplay(name) {
  const clean = shortModelDisplaySafe(name);
  if (!clean) return 'Unknown';
  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (g4) return g4[1].charAt(0).toUpperCase() + g4[1].slice(1).toLowerCase();
  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i);
  if (gVer) return `${gVer[1]} ${gVer[2].charAt(0).toUpperCase()}${gVer[2].slice(1).toLowerCase()}`;
  return clean;
}

function buildContextBreakdown(last, contextLimitTokens, compactedPending, summaryTokens, valid = []) {
  const baseUsedTokens = last.ctx > 0 ? last.ctx : last.ctxUsed || 0;
  const maxTokens = contextLimitTokens > 0 ? contextLimitTokens : null;
  let usedTokens = baseUsedTokens;
  let groups = Array.isArray(last.ctxCategories) ? last.ctxCategories.filter((g) => g && g.tokens > 0) : [];
  if (groups.length === 0 && Array.isArray(valid) && valid.length > 1 && baseUsedTokens > 0) {
    for (let i = valid.length - 2; i >= 0; i--) {
      const prevCats = valid[i]?.ctxCategories;
      if (Array.isArray(prevCats) && prevCats.length > 0) {
        const nonMsgs = prevCats.filter((g) => g && g.tokens > 0 && !/^(?:chat\s+)?messages$/i.test(String(g.label || '')));
        const fixedTok = nonMsgs.reduce((s, g) => s + g.tokens, 0);
        if (nonMsgs.length > 0 && baseUsedTokens > fixedTok) {
          groups = [...nonMsgs, { key: 'messages-inherited', label: 'Chat Messages', tokens: baseUsedTokens - fixedTok }];
        } else {
          groups = prevCats.filter((g) => g && g.tokens > 0);
        }
        break;
      }
    }
  }
  let preCompactPercent = null;

  if (compactedPending && baseUsedTokens > 0) {
    const sumEst = summaryTokens > 0 ? summaryTokens : Math.min(Math.round(baseUsedTokens * 0.12), 12000);
    const nonMsgs = groups.filter((g) => !/^(?:chat\s+)?messages$/i.test(String(g.label || '')));
    const fixedTok = nonMsgs.length
      ? nonMsgs.reduce((s, g) => s + Math.max(0, g.tokens), 0)
      : Math.min(Math.round(baseUsedTokens * 0.12), 18000);
    const estTotal = fixedTok + sumEst;
    if (estTotal < baseUsedTokens) {
      preCompactPercent = maxTokens ? Number(((baseUsedTokens / maxTokens) * 100).toFixed(1)) : null;
      usedTokens = estTotal;
      groups = nonMsgs.length
        ? [...nonMsgs, { key: 'messages-compacted', label: 'Chat Messages', tokens: sumEst }]
        : [];
    }
  }

  const pct = (tok) => (maxTokens && maxTokens > 0 ? Number(((tok / maxTokens) * 100).toFixed(1)) : null);
  const rawTotal = groups.reduce((s, g) => s + Math.max(0, g.tokens), 0);
  let categories = [];
  if (rawTotal > 0 && usedTokens > 0) {
    const apportioned = groups.map((g) => (usedTokens * Math.max(0, g.tokens)) / rawTotal);
    const counts = apportioned.map(Math.floor);
    const rem = apportioned.map((v, idx) => ({ idx, r: v - counts[idx] })).sort((a, b) => b.r - a.r);
    for (let i = 0, left = Math.max(0, usedTokens - counts.reduce((a, b) => a + b, 0)); i < left; i++) {
      counts[rem[i % rem.length].idx]++;
    }
    categories = groups.map((g, idx) => ({
      key: g.key,
      label: g.label,
      tokens: counts[idx],
      percent: pct(counts[idx])
    }));
  } else if (usedTokens > 0) {
    categories.push({ key: 'input', label: 'Chat Messages', tokens: usedTokens, percent: pct(usedTokens) });
  }
  const freeTokens = maxTokens != null ? Math.max(0, maxTokens - usedTokens) : null;
  if (freeTokens != null) {
    categories.push({ key: 'free', label: 'Free', tokens: freeTokens, percent: pct(freeTokens) });
  }
  return {
    usedTokens,
    maxTokens,
    usedPercent: pct(usedTokens),
    preCompactPercent,
    categories
  };
}

const SLASH_COMPACT_RE = /^\/compact(?:\s|$)/i;
const COMPACT_DONE_STATUSES = new Set([3, 5]);
const SLASH_COMPACT_MAX_MS = 180000;

/**
 * Turns the raw checkpoint list into a before/after context ledger so the tooltip can quote a real
 * `202k → 49k (−76%)` instead of only a count.
 *
 * A checkpoint is only measured when both neighbours exist and context actually shrank; a model
 * switch or a failed compaction would otherwise be reported as a saving. The most recent compaction
 * wins the headline slot and falls back to the in-flight estimate while its next request is pending.
 */
export function computeCompactionStats(checkpointRows, valid, opts = {}) {
  const rows = Array.isArray(checkpointRows) ? checkpointRows : [];
  const items = Array.isArray(valid) ? valid : [];
  const {
    compactedPending = false,
    compactedEstTokens = 0,
    lastCtx = 0,
    activeCheckpointIdx = -1,
    count = 0
  } = opts || {};
  let measuredCount = 0;
  let totalBeforeTokens = 0;
  let totalSavedTokens = 0;
  let lastMeasured = null;

  for (let i = 0; i < rows.length; i++) {
    const cp = rows[i];
    if (!cp || cp.idx === activeCheckpointIdx) continue;
    if (!COMPACT_DONE_STATUSES.has(Number(cp.status))) continue;
    let before = null;
    let after = null;
    for (let j = 0; j < items.length; j++) {
      const g = items[j];
      const stepIdx = g && typeof g.maxStepIdx === 'number' ? g.maxStepIdx : -1;
      if (stepIdx < 0) continue;
      if (stepIdx <= cp.idx) before = g;
      else if (!after) after = g;
    }
    if (!before || !after) continue;
    const beforeTok = before.ctx || before.ctxUsed || 0;
    const afterTok = after.ctx || after.ctxUsed || 0;
    if (beforeTok <= 0 || afterTok <= 0 || beforeTok <= afterTok) continue;
    measuredCount++;
    totalBeforeTokens += beforeTok;
    totalSavedTokens += beforeTok - afterTok;
    lastMeasured = {
      beforeTokens: beforeTok,
      afterTokens: afterTok,
      savedTokens: beforeTok - afterTok,
      savedPct: Math.round(((beforeTok - afterTok) / beforeTok) * 100),
      estimated: false
    };
  }

  const pending =
    compactedPending && lastCtx > 0 && compactedEstTokens > 0 && lastCtx > compactedEstTokens
      ? {
          beforeTokens: lastCtx,
          afterTokens: compactedEstTokens,
          savedTokens: lastCtx - compactedEstTokens,
          savedPct: Math.round(((lastCtx - compactedEstTokens) / lastCtx) * 100),
          estimated: true
        }
      : null;
  const headline = pending || lastMeasured;
  return {
    count: count > 0 ? count : rows.length,
    measuredCount,
    totalSavedTokens,
    avgSavedPct: totalBeforeTokens > 0 ? Math.round((totalSavedTokens / totalBeforeTokens) * 100) : 0,
    lastBeforeTokens: headline ? headline.beforeTokens : 0,
    lastAfterTokens: headline ? headline.afterTokens : 0,
    lastSavedTokens: headline ? headline.savedTokens : 0,
    lastSavedPct: headline ? headline.savedPct : 0,
    lastIsEstimated: Boolean(headline && headline.estimated)
  };
}

const CACHE_DROP_MIN_CTX = 4000;
const CACHE_DROP_IDLE_MS = 5 * 60 * 1000;

const BRAIN_TASK_CHECKLIST_RE = /^\s*[-*+]\s+\[([ xX/\-])\]\s+(.+)$/;

/**
 * Fallback checklist source for turns where the agent never called `update_steps`.
 *
 * Antigravity mirrors its own plan into `brain/<cascade>/task.md`; reading it keeps the pill honest
 * for workflows driven by that file instead of the tool, and a missing file is ordinary (the agent
 * may simply not have written a plan), so every failure collapses to an empty list.
 */
function readBrainTaskChecklist(cascadeId) {
  if (!cascadeId || !/^[0-9a-f-]{36}$/i.test(cascadeId)) return [];
  try {
    const file = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cascadeId, 'task.md');
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (out.length >= 12) break;
      const m = line.match(BRAIN_TASK_CHECKLIST_RE);
      if (!m) continue;
      const title = String(m[2] || '').trim();
      if (!title) continue;
      const mark = m[1];
      const status = mark === 'x' || mark === 'X' ? 'complete' : mark === '/' ? 'running' : 'pending';
      out.push({ title, status });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Strips the effort suffix so "Gemini 4 Neon (High)" and "Gemini 4 Neon (Low)" compare as the
 * same family. A family change means the prompt cache key changed for a different reason than an
 * effort change, and the tooltip wants to say which one it was.
 */
function normalizeModelStem(name) {
  return String(name || '')
    .replace(/\s*\((?:minimal|low|medium|high|xhigh|extra\s*high|max|ultra|persistent)\)\s*$/i, '')
    .replace(/:(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i, '')
    .replace(/-(?:minimal|low|medium|high|xhigh|extra-high|max|ultra|persistent)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function systemCategoryTotal(g) {
  const cats = Array.isArray(g?.ctxCategories) ? g.ctxCategories : [];
  let total = 0;
  for (const c of cats) {
    const label = String(c?.label || '');
    if (/^(?:chat\s+)?messages$/i.test(label) || /^free$/i.test(label)) continue;
    total += Math.max(0, Number(c?.tokens) || 0);
  }
  return total;
}

function systemCategoryKeys(g) {
  const cats = Array.isArray(g?.ctxCategories) ? g.ctxCategories : [];
  return cats
    .map((c) => String(c?.label || ''))
    .filter((label) => label && !/^(?:chat\s+)?messages$/i.test(label) && !/^free$/i.test(label))
    .sort()
    .join('|');
}

/**
 * Explains why the prompt cache hit rate fell between the previous and the latest request.
 *
 * A cache miss is the single most expensive surprise in a long session, and the raw percentage in
 * the pill never says whether the user changed models, the host rebuilt, or the provider simply
 * re-prefilled the prefix. Attribution here is heuristic by design: every branch reads data we
 * already parsed, so the tooltip gains an explanation without a single extra request.
 */
export function classifyCacheDrop({
  items = [],
  valid = [],
  checkpointRows = [],
  prevStepTsMs = 0,
  lastStepTsMs = 0,
  errorStepsBetween = 0
} = {}) {
  const rows = Array.isArray(valid) ? valid : [];
  if (rows.length < 2) return null;
  const prev = rows[rows.length - 2];
  const last = rows[rows.length - 1];
  if (!prev || !last) return null;
  const prevCtx = Math.max(0, Number(prev.ctx) || 0);
  const lastCtx = Math.max(0, Number(last.ctx) || 0);
  if (prevCtx < CACHE_DROP_MIN_CTX || lastCtx < CACHE_DROP_MIN_CTX) return null;

  const prevRead = Math.max(0, Number(prev.cacheRead) || 0);
  const lastRead = Math.max(0, Number(last.cacheRead) || 0);
  const prevRate = prevCtx > 0 ? prevRead / prevCtx : 0;
  const curRate = lastCtx > 0 ? lastRead / lastCtx : 0;
  const drop = prevRate - curRate;
  const dropped =
    (curRate < 0.55 && drop >= 0.2) ||
    (lastRead === 0 && prevRead >= CACHE_DROP_MIN_CTX) ||
    (curRate < 0.7 && lastRead < prevCtx * 0.72 && (Number(last.inTok) || 0) >= 8000);
  if (!dropped) return null;

  const prevIdx = typeof prev.maxStepIdx === 'number' ? prev.maxStepIdx : -1;
  const lastIdx = typeof last.maxStepIdx === 'number' ? last.maxStepIdx : -1;
  const gapSec = prevStepTsMs > 0 && lastStepTsMs > 0 ? Math.max(0, Math.round((lastStepTsMs - prevStepTsMs) / 1000)) : 0;

  let code = '';
  let label = '';
  let severity = 'warn';

  const cpRows = Array.isArray(checkpointRows) ? checkpointRows : [];
  const compactedBetween = cpRows.some((cp) => {
    if (!cp || !COMPACT_DONE_STATUSES.has(Number(cp.status))) return false;
    if (prevIdx < 0) return Number(cp.idx) <= lastIdx || lastIdx < 0;
    if (lastIdx < 0) return Number(cp.idx) > prevIdx;
    return Number(cp.idx) > prevIdx && Number(cp.idx) <= lastIdx;
  });
  // A finished checkpoint between the two steps is proof enough on its own: compaction rewrites the
  // prefix, so the cache is expected to fall even when the token count barely shrinks (a same-size
  // summary still invalidates everything behind it).
  const compactionLikely = compactedBetween;

  if (compactionLikely) {
    code = 'compaction';
    label = '对话压缩';
    severity = 'info';
  } else if (normalizeModelStem(prev.modelName) !== normalizeModelStem(last.modelName)) {
    code = 'model_switch';
    label = '切换模型';
    severity = 'info';
  } else if (
    String(prev.modelName || '').trim().toLowerCase() !== String(last.modelName || '').trim().toLowerCase() ||
    (Number(prev.modelEnum) > 0 && Number(last.modelEnum) > 0 && Number(prev.modelEnum) !== Number(last.modelEnum))
  ) {
    code = 'effort_switch';
    label = '切换思考档位';
    severity = 'info';
  } else if (
    Number(errorStepsBetween) > 0 ||
    // Step rows carry their position as `maxStepIdx`, so compare against that rather than the
    // (nonexistent) `idx` on the summary object; the old field made this fallback dead code.
    (Array.isArray(items) ? items : []).some(
      (it) =>
        it &&
        it.errCode === 1 &&
        typeof it.idx === 'number' &&
        it.idx > prevIdx &&
        (lastIdx < 0 || it.idx < lastIdx)
    )
  ) {
    code = 'error_retry';
    label = '异常重试';
  } else if (gapSec >= Math.round(CACHE_DROP_IDLE_MS / 1000)) {
    code = 'idle_timeout';
    label = '空闲超时';
  } else {
    const prevSys = systemCategoryTotal(prev);
    const lastSys = systemCategoryTotal(last);
    const prevKeys = systemCategoryKeys(prev);
    const lastKeys = systemCategoryKeys(last);
    const systemChanged =
      (prevKeys || lastKeys) && prevKeys !== lastKeys && (Math.abs(lastSys - prevSys) >= 1500 || !prevKeys || !lastKeys);
    const systemJumped = prevSys > 0 && Math.abs(lastSys - prevSys) >= 1500;
    const shrankWithoutCompaction = lastCtx < prevCtx * 0.85;
    if (systemChanged || systemJumped || shrankWithoutCompaction) {
      code = 'host_rebuild';
      label = '宿主重建';
    } else if (lastRead > 0) {
      code = 'partial_invalidation';
      label = '部分失效';
    } else {
      code = 'node_miss';
      label = '节点穿透';
    }
  }

  const prevRatePct = Number((prevRate * 100).toFixed(1));
  const curRatePct = Number((curRate * 100).toFixed(1));
  const detailParts = [
    `${label} · 命中率 ${prevRatePct}% → ${curRatePct}%`,
    `保留 ${fmtTok(lastRead)} / 新增 ${fmtTok(last.inTok)}`
  ];
  if (gapSec > 0) detailParts.push(`间隔 ${gapSec}s`);
  if (code === 'node_miss' || code === 'partial_invalidation') {
    detailParts.push(`缓存前缀 ${fmtTok(prevCtx)} → ${fmtTok(lastCtx)}`);
  }

  return {
    code,
    label,
    severity,
    prevRatePct,
    curRatePct,
    dropPct: Number((drop * 100).toFixed(1)),
    prevCtx,
    curCtx: lastCtx,
    cacheRead: lastRead,
    inTok: Number(last.inTok) || 0,
    gapSec,
    detail: detailParts.join(' · ')
  };
}

const QUOTA_EXHAUSTED_HINT_RE = /(?:QUOTA_EXHAUSTED|quota\s+exhausted|exhausted\s+your\s+capacity|model\s+quota|rate\s+limit\s+reached|usage\s+limit\s+reached|配额已耗尽|额度已用尽)/i;

export function enrichRolesFromExecutorMetadata(valid, executorRanges = []) {
  const ranges = executorRanges.filter(r => Number.isSafeInteger(r?.lastStepIdx) && r.lastStepIdx >= 0)
    .sort((a, b) => a.lastStepIdx - b.lastStepIdx);
  const lastStep = ranges.at(-1)?.lastStepIdx ?? -1;
  // The active executor is only persisted when it finishes. Never extend it into closed ranges.
  const active = valid.findLast(g => g.maxStepIdx > lastStep && g.executionModelEnum > 0);
  return valid.map(g => {
    if (g.role || !Number.isSafeInteger(g.maxStepIdx) || g.maxStepIdx < 0) return g;
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid].lastStepIdx < g.maxStepIdx) lo = mid + 1;
      else hi = mid;
    }
    const range = ranges[lo] ?? active;
    if (!(range?.executionModelEnum > 0)) return g;
    const role = g.modelEnum > 0 ? (g.modelEnum === range.executionModelEnum ? 'execution' : 'planner') : ranges[lo]?.role;
    return role ? { ...g, role } : g;
  });
}

export function buildModelContexts(valid, checkpointCount, resolveModelLimit = null, executorRanges = []) {
  valid = enrichRolesFromExecutorMetadata(valid, executorRanges);
  const roles = new Map();
  for (const g of valid) {
    if (!g.modelName || !g.role) continue;
    const name = shortModelDisplay(g.modelName).toLowerCase();
    if (!roles.has(name)) roles.set(name, new Set());
    roles.get(name).add(g.role);
  }
  const hasOrchestrator = valid.some((g) => g.role === 'execution' || g.role === 'planner' || /orchestrator/i.test(g.modelName || ''));
  const map = new Map();
  let lastKey = '';
  for (const g of valid) {
    const used = g.ctx > 0 ? g.ctx : g.ctxUsed || 0;
    if (used <= 0 || !g.modelName) continue;
    const resolvedByPolicy = typeof resolveModelLimit === 'function' ? Number(resolveModelLimit(g) || 0) : 0;
    const maxTok = resolvedByPolicy > 0 ? resolvedByPolicy : g.maxCtx > 0 ? g.maxCtx : null;
    const shortName = shortModelDisplay(g.modelName);
    const known = roles.get(shortName.toLowerCase());
    const role = g.role || (known?.size === 1 ? known.values().next().value : /orchestrator/i.test(g.modelName) ? 'planner' : '');
    const key = `${role}:${shortName.toLowerCase()}`;
    const prev = map.get(key);
    const resolvedMax = maxTok ?? prev?.maxTokens ?? null;
    map.set(key, {
      key,
      role,
      shortName,
      fullName: g.modelName,
      usedTokens: used,
      maxTokens: resolvedMax,
      usedPercent: resolvedMax ? Number(((used / resolvedMax) * 100).toFixed(1)) : null,
      compactions: 0,
      isCurrent: false
    });
    lastKey = key;
  }
  const models = [...map.values()].map((m) => ({ ...m, isCurrent: m.key === lastKey }));
  // Native compactions must come strictly from real SQLite checkpoint steps (step_type = 23),
  // never from context drop heuristics which miscount sliding compaction & model switches.
  const compactions = Math.max(0, Number(checkpointCount) || 0);
  if (models.length === 1 && compactions > 0) models[0].compactions = compactions;
  return { models, hasOrchestrator, compactions };
}

export function getDbSignature(cascadeId, conversationsDir) {
  try {
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}`;
  } catch {
    return null;
  }
}

/**
 * Resolves the denominator the ctx bar divides by, and records where it came from.
 *
 * Order matters. A per-conversation override is an explicit action for THIS chat, so it beats the
 * global tier; the global tier beats the gateway catalogue, which is only known after Magpie has
 * probed; the protobuf value is whatever the host itself reported; the configured fallback is last.
 * The source surfaces in the tooltip badge so a 256k denominator is never mistaken for the model
 * window.
 */
export function resolveContextLimitWithSource({
  sessionLim = 0,
  manualLim = 0,
  magpieLim = 0,
  nativeLim = 0,
  fallbackLim = 256000
} = {}) {
  const pick = (v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const session = pick(sessionLim);
  const manual = pick(manualLim);
  const magpie = pick(magpieLim);
  const native = pick(nativeLim);
  const fallback = pick(fallbackLim) || 256000;

  if (session > 0) return { limit: session, source: 'session', magpieLim: magpie };
  if (manual > 0) return { limit: manual, source: 'global', magpieLim: magpie };
  if (magpie > 0) return { limit: magpie, source: 'magpie', magpieLim: magpie };
  if (native > 0) return { limit: native, source: 'protobuf', magpieLim: 0 };
  return { limit: fallback, source: 'fallback', magpieLim: 0 };
}

export function createMetricsReader({
  getDatabaseSync,
  getConfig,
  // The parameter must not share a name with the accessor declared at the bottom of this factory:
  // a function declaration hoists over the destructured binding, so `getSessionContextLimit(cid)`
  // silently returned this module's own cache, which is how a 256k executor window got promoted to
  // an explicit "session override" and pinned every later turn.
  getSessionContextLimit: readSessionOverride,
  getMagpieContextWindow,
  getMagpieCatalogSig
}) {
  const metricsCache = new Map();
  const incrementalMetricsMap = new Map();
  const trajToCascadeMap = new Map();
  const cascadeToTrajMap = new Map();
  const sessionContextLimitMap = new Map();
  const MAX_METRICS_CACHE_SIZE = 30;
  const MAX_ID_MAP_SIZE = 128;

  function setBoundedMap(map, key, val, limit = MAX_ID_MAP_SIZE) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size > limit) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }

  function recordTrajectoryMapping(trajId, cid) {
    const t = String(trajId || '').trim();
    const c = String(cid || '').trim();
    if (!t || !c) return;
    setBoundedMap(trajToCascadeMap, t, c);
    setBoundedMap(cascadeToTrajMap, c, t);
  }
  const dbTrajIndexedMtime = new Map();

  function setMetricsCache(dbPath, entry) {
    if (metricsCache.has(dbPath)) metricsCache.delete(dbPath);
    metricsCache.set(dbPath, entry);
    if (metricsCache.size > MAX_METRICS_CACHE_SIZE) {
      const oldestKey = metricsCache.keys().next().value;
      if (oldestKey) {
        metricsCache.delete(oldestKey);
        incrementalMetricsMap.delete(oldestKey);
      }
    }
  }

  function setIncrementalMetrics(dbPath, state) {
    if (incrementalMetricsMap.has(dbPath)) incrementalMetricsMap.delete(dbPath);
    incrementalMetricsMap.set(dbPath, state);
    if (incrementalMetricsMap.size > MAX_METRICS_CACHE_SIZE) {
      const oldestKey = incrementalMetricsMap.keys().next().value;
      if (oldestKey) incrementalMetricsMap.delete(oldestKey);
    }
  }

  function parseConversationMetrics(cascadeId, conversationsDir, extraOpts = {}) {
    const customOpenDb = extraOpts && typeof extraOpts.openDb === 'function' ? extraOpts.openDb : null;
    const DatabaseSync = customOpenDb ? null : getDatabaseSync();
    if (!customOpenDb && !DatabaseSync) return null;
    if (!cascadeId || !/^[0-9a-f-]{36}$/i.test(cascadeId)) return null;

    const cfg = getConfig() || {};
    const dbPath =
      (extraOpts && typeof extraOpts.cacheKey === 'string' && extraOpts.cacheKey) ||
      path.join(conversationsDir, `${cascadeId}.db`);
    const rawDbSig =
      (extraOpts && typeof extraOpts.rawDbSig === 'string' && extraOpts.rawDbSig) ||
      getDbSignature(cascadeId, conversationsDir);
    if (!rawDbSig) return { cid: cascadeId, cascadeId, hasData: false };

    const manualLim = cfg.manualContextLimit || 0;
    const fallbackLim = cfg.fallbackContextLimit || 256000;
    // A per-conversation override outranks every configured tier, so it has to participate in the
    // cache signature: without it the pill kept showing the previous denominator after a switch.
    const sessionLim = Math.max(
      0,
      Math.round(Number(typeof readSessionOverride === 'function' ? readSessionOverride(cascadeId) : 0) || 0)
    );
    const magpieSig = String((typeof getMagpieCatalogSig === 'function' ? getMagpieCatalogSig() : '') || '');
    const telemetryLayout = cfg.telemetryLayout === 'detailed' ? 'detailed' : 'compact';
    const telemetryCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const lsLogFile = extraOpts && typeof extraOpts.lsLogFile === 'string' ? extraOpts.lsLogFile : '';
    const lsSig = extraOpts && typeof extraOpts.lsSig === 'string' ? extraOpts.lsSig : '';
    // `task.md` is a fallback checklist source that lives outside the conversation DB, so its stat
    // has to join the cache signature; otherwise a rewritten plan would sit behind a stale payload.
    let taskMdSig = '';
    try {
      const tst = fs.statSync(
        path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cascadeId, 'task.md'),
        { throwIfNoEntry: false }
      );
      if (tst) taskMdSig = `${tst.mtimeMs}:${tst.size}`;
    } catch {}
    const sig = `${rawDbSig}|lim:${manualLim}:${fallbackLim}|sLim:${sessionLim}|mp:${magpieSig}|ly:${telemetryLayout}:${telemetryCacheMode}${
      lsSig ? `|ls:${lsSig}` : ''
    }${taskMdSig ? `|tm:${taskMdSig}` : ''}`;

    const cached = metricsCache.get(dbPath);
    if (cached && cached.sig === sig) {
      return cached.payload;
    }

    let db;
    try {
      db = customOpenDb ? customOpenDb() : new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
      if (!cascadeToTrajMap.has(cascadeId)) {
        try {
          const metaRows = db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 4').all();
          for (const mr of metaRows) {
            const tid = String(mr?.trajectory_id || '').trim();
            const cid = String(mr?.cascade_id || '').trim() || cascadeId;
            if (tid) recordTrajectoryMapping(tid, cid);
          }
        } catch {}
      }
      const metaStat = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata').get();
      const rowCount = metaStat?.cnt ?? 0;
      const maxIdx = metaStat?.maxIdx ?? -1;
      if (rowCount === 0 || maxIdx < 0) {
        db.close();
        db = null;
        incrementalMetricsMap.delete(dbPath);
        const emptyPayload = { cid: cascadeId, cascadeId, hasData: false, sig };
        setMetricsCache(dbPath, { sig, payload: emptyPayload });
        return emptyPayload;
      }

      const userStepRows = db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC').all();
      const userStepIdxs = userStepRows.map((row) => row.idx);
      const userStepsCount = userStepIdxs.length;
      const lastUserStepIdx = userStepsCount > 0 ? userStepIdxs[userStepsCount - 1] : -1;
      const lastUserMetaRow =
        lastUserStepIdx >= 0
          ? db
              .prepare('SELECT metadata, length(step_payload) AS plen, step_payload FROM steps WHERE idx = ?')
              .get(lastUserStepIdx)
          : null;
      const lastUserStepSig = extractUserStepSig(lastUserStepIdx, lastUserMetaRow);

      const stepStat = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM steps').get();
      const totalStepsCount = stepStat?.cnt ?? 0;
      const maxStepIdxAll = stepStat?.maxIdx ?? -1;

      const cpCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23').get();
      const checkpointCount = cpCountRow?.cnt ?? 0;
      const errStepRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 17 OR status = 7').get();
      const stepErrorCount = errStepRow?.cnt ?? 0;
      const toolStepRow = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type NOT IN (14, 15, 17, 23)').get();
      const toolCount = toolStepRow?.cnt ?? 0;
      const lastNonErrRow = db.prepare('SELECT metadata FROM steps WHERE step_type != 14 AND status != 7 ORDER BY idx DESC LIMIT 1').get();
      const lastReqTsMs = lastNonErrRow ? extractStepStartMs(lastNonErrRow.metadata) : 0;

      // Older builds leave historical checkpoints at status 5 even though they really did compact
      // (verified against a live 11-checkpoint session), so the newest finished one is 3 or 5.
      const lastCpRow = db
        .prepare('SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 AND status IN (3, 5) ORDER BY idx DESC LIMIT 1')
        .get();
      const checkpointRows = checkpointCount > 0
        ? db
            .prepare('SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 23 ORDER BY idx ASC')
            .all()
        : [];
      const lastCheckpoint = parseCheckpointStepInfo(lastCpRow);
      const lastCheckpointIdx = lastCheckpoint ? lastCheckpoint.idx : -1;

      const activeStepRows = db
        .prepare('SELECT idx, step_type, status, metadata, length(step_payload) AS plen FROM steps WHERE status IN (1, 2, 8, 9, 11) ORDER BY idx DESC LIMIT 10')
        .all();

      const lastModelStepRow = db
        .prepare('SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type IN (15, 17, 23) ORDER BY idx DESC LIMIT 1')
        .get();

      const latestNonUserStep = db
        .prepare('SELECT idx, step_type, status, error_details, step_payload, metadata FROM steps WHERE step_type != 14 ORDER BY idx DESC LIMIT 1')
        .get();

      const lastGenMetaRow = db.prepare('SELECT size, length(data) AS dlen FROM gen_metadata WHERE idx = ?').get(maxIdx);
      const lastGenSig = lastGenMetaRow ? `${maxIdx}:${lastGenMetaRow.size}:${lastGenMetaRow.dlen}` : '';

      const turnStat = db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 15 AND idx > ?').get(lastUserStepIdx);
      const rawTurnSteps = turnStat?.cnt ?? 0;

      // The task pill only narrates the CURRENT turn, so every read below is bounded by the last
      // user message. Without that bound, a finished turn would keep showing tools from three turns
      // ago and the step counter would contradict the transcript.
      const turnToolRows =
        lastUserStepIdx >= 0
          ? db
              .prepare(
                'SELECT idx, step_type, status, metadata FROM steps WHERE idx > ? AND step_type NOT IN (14, 15, 17, 23) ORDER BY idx DESC LIMIT 16'
              )
              .all(lastUserStepIdx)
          : [];
      const turnToolCountRow =
        lastUserStepIdx >= 0
          ? db
              .prepare('SELECT COUNT(*) AS cnt FROM steps WHERE idx > ? AND step_type NOT IN (14, 15, 17, 23)')
              .get(lastUserStepIdx)
          : null;
      // `update_steps` / `update_focus` are bookkeeping calls: the pill renders the checklist itself,
      // so counting them as "steps" would make the counter contradict the visible activity list.
      // A raw LIKE on the metadata blob keeps this cheap (single scan over the turn's rows) without
      // needing the 16-row activity window to be exhaustive.
      const turnMetaToolCountRow =
        lastUserStepIdx >= 0
          ? db
              .prepare(
                'SELECT COUNT(*) AS cnt FROM steps WHERE idx > ? AND step_type NOT IN (14, 15, 17, 23) ' +
                  "AND (instr(CAST(metadata AS TEXT), 'update_steps') > 0 OR instr(CAST(metadata AS TEXT), 'update_focus') > 0)"
              )
              .get(lastUserStepIdx)
          : null;

      let inc = incrementalMetricsMap.get(dbPath);
      if (
        inc &&
        (typeof inc.totalCacheWrite !== 'number' ||
          (inc.items.length > 0 &&
            (typeof inc.items[0].modelName !== 'string' ||
              typeof inc.items[0].errCode !== 'number' ||
              typeof inc.items[0].ctxUsed !== 'number')) ||
          typeof inc.lastGenSig !== 'string' ||
          rowCount < inc.rowCount ||
          maxIdx < inc.maxIdx ||
          totalStepsCount < inc.totalStepsCount ||
          maxStepIdxAll < inc.maxStepIdxAll ||
          userStepsCount < inc.userStepsCount ||
          lastUserStepIdx < inc.lastUserStepIdx ||
          lastCheckpointIdx < inc.lastCheckpointIdx ||
          (lastUserStepIdx === inc.lastUserStepIdx && lastUserStepSig !== inc.lastUserStepSig) ||
          (rowCount === inc.rowCount && maxIdx === inc.maxIdx && lastGenSig !== inc.lastGenSig) ||
          (lastUserStepIdx !== inc.lastUserStepIdx && userStepsCount <= inc.userStepsCount))
      ) {
        inc = null;
      }

      if (inc) {
        const startIdx = inc.maxIdx;
        const deltaRows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC').all(startIdx);
        while (inc.items.length > 0 && inc.items[inc.items.length - 1].idx >= startIdx) {
          const popped = inc.items.pop();
          inc.totalIn -= popped.inTok;
          inc.totalCacheWrite -= popped.cacheWrite;
          inc.totalCache -= popped.cacheRead;
          inc.totalOut -= popped.outTok;
          inc.totalThink -= popped.thinkTok;
          inc.totalResp -= popped.respTok;
        }
        while (inc.validItems.length > 0 && inc.validItems[inc.validItems.length - 1].idx >= startIdx) {
          inc.validItems.pop();
        }
        if (inc.items.length + deltaRows.length === rowCount) {
          for (let i = 0; i < deltaRows.length; i++) {
            const p = parseGenMetadataRow(deltaRows[i]);
            inc.items.push(p);
            inc.totalIn += p.inTok;
            inc.totalCacheWrite += p.cacheWrite;
            inc.totalCache += p.cacheRead;
            inc.totalOut += p.outTok;
            inc.totalThink += p.thinkTok;
            inc.totalResp += p.respTok;
            if (p.ctx > 0 || p.outTok > 0) {
              inc.validItems.push(p);
            }
          }
          inc.rowCount = rowCount;
          inc.maxIdx = maxIdx;
          inc.userStepsCount = userStepsCount;
          inc.lastUserStepIdx = lastUserStepIdx;
          inc.lastUserStepSig = lastUserStepSig;
          inc.totalStepsCount = totalStepsCount;
          inc.maxStepIdxAll = maxStepIdxAll;
          inc.lastCheckpointIdx = lastCheckpointIdx;
          inc.lastGenSig = lastGenSig;
        } else {
          inc = null;
        }
      }

      if (!inc) {
        const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
        const items = [];
        const validItems = [];
        let totalIn = 0;
        let totalCacheWrite = 0;
        let totalCache = 0;
        let totalOut = 0;
        let totalThink = 0;
        let totalResp = 0;
        for (let i = 0; i < rows.length; i++) {
          const p = parseGenMetadataRow(rows[i]);
          items.push(p);
          totalIn += p.inTok;
          totalCacheWrite += p.cacheWrite;
          totalCache += p.cacheRead;
          totalOut += p.outTok;
          totalThink += p.thinkTok;
          totalResp += p.respTok;
          if (p.ctx > 0 || p.outTok > 0) {
            validItems.push(p);
          }
        }
        inc = {
          rowCount: rows.length,
          maxIdx: rows.length > 0 ? rows[rows.length - 1].idx : -1,
          userStepsCount,
          lastUserStepIdx,
          lastUserStepSig,
          totalStepsCount,
          maxStepIdxAll,
          lastCheckpointIdx,
          lastGenSig,
          items,
          validItems,
          totalIn,
          totalCacheWrite,
          totalCache,
          totalOut,
          totalThink,
          totalResp
        };
      }

      // Cache-drop attribution needs exactly two neighbouring step timestamps plus a count of failed
      // steps between them. Both are index lookups on the already-open handle, so the tooltip gains
      // a real explanation at the cost of three tiny reads.
      let cacheDropPrevTsMs = 0;
      let cacheDropLastTsMs = 0;
      let cacheDropErrorSteps = 0;
      if (inc.validItems.length >= 2) {
        const dropPrev = inc.validItems[inc.validItems.length - 2];
        const dropLast = inc.validItems[inc.validItems.length - 1];
        const prevIdx = typeof dropPrev?.maxStepIdx === 'number' ? dropPrev.maxStepIdx : -1;
        const lastIdx = typeof dropLast?.maxStepIdx === 'number' ? dropLast.maxStepIdx : -1;
        try {
          if (prevIdx >= 0) {
            const r = db.prepare('SELECT metadata FROM steps WHERE idx = ?').get(prevIdx);
            cacheDropPrevTsMs = r ? extractStepStartMs(r.metadata) : 0;
          }
          if (lastIdx >= 0) {
            const r = db.prepare('SELECT metadata FROM steps WHERE idx = ?').get(lastIdx);
            cacheDropLastTsMs = r ? extractStepStartMs(r.metadata) : 0;
          }
          if (prevIdx >= 0 && lastIdx > prevIdx) {
            const r = db
              .prepare('SELECT COUNT(*) AS cnt FROM steps WHERE (step_type = 17 OR status = 7) AND idx > ? AND idx < ?')
              .get(prevIdx, lastIdx);
            cacheDropErrorSteps = r?.cnt || 0;
          }
        } catch {}
      }

      let executorRanges = [];
      try {
        executorRanges = db.prepare('SELECT idx, data FROM executor_metadata ORDER BY idx ASC').all().map(parseExecutorMetadataRow);
      } catch { /* Older databases lack executor_metadata. */ }
      db.close();
      db = null;
      setIncrementalMetrics(dbPath, inc);

      const { validItems: valid, totalIn, totalCacheWrite, totalCache, totalOut, totalThink, totalResp } = inc;
      if (valid.length === 0) {
        const emptyPayload = { cid: cascadeId, cascadeId, hasData: false, sig };
        setMetricsCache(dbPath, { sig, payload: emptyPayload });
        return emptyPayload;
      }

      let turnSlice;
      if (lastUserStepIdx >= 0 && valid.some((it) => it.maxStepIdx >= 0)) {
        turnSlice = [];
        for (let i = valid.length - 1; i >= 0; i--) {
          const si = valid[i].maxStepIdx;
          if (si > lastUserStepIdx) {
            turnSlice.push(valid[i]);
          } else if (si >= 0) {
            break;
          }
        }
        turnSlice.reverse();
      } else {
        turnSlice = rawTurnSteps > 0 ? valid.slice(-rawTurnSteps) : [];
      }

      const turnSteps = turnSlice.length;
      let turnOut = 0;
      let turnThink = 0;
      let turnResp = 0;
      let turnDur = 0;
      for (let i = 0; i < turnSlice.length; i++) {
        turnOut += turnSlice[i].outTok;
        turnThink += turnSlice[i].thinkTok;
        turnResp += turnSlice[i].respTok;
        turnDur += turnSlice[i].totDur;
      }

      const last = valid[valid.length - 1];
      let nativeContextLimit = last.maxCtx > 0 ? last.maxCtx : 0;
      if (!nativeContextLimit) {
        for (let i = valid.length - 1; i >= 0; i--) {
          if (valid[i].maxCtx > 0) {
            nativeContextLimit = valid[i].maxCtx;
            break;
          }
        }
      }
      if (!nativeContextLimit) {
        for (let i = inc.items.length - 1; i >= 0; i--) {
          if (inc.items[i].maxCtx > 0) {
            nativeContextLimit = inc.items[i].maxCtx;
            break;
          }
        }
      }
      const lookupMagpieWindow = (item) => {
        if (typeof getMagpieContextWindow !== 'function' || !item) return 0;
        const fromActual = item.actualModelId ? Math.round(Number(getMagpieContextWindow(item.actualModelId) || 0)) : 0;
        if (fromActual > 0) return fromActual;
        const fromLabel = item.modelName ? Math.round(Number(getMagpieContextWindow(item.modelName) || 0)) : 0;
        return fromLabel > 0 ? fromLabel : 0;
      };
      const contextLimitResolution = resolveContextLimitWithSource({
        sessionLim,
        manualLim,
        magpieLim: lookupMagpieWindow(last),
        nativeLim: nativeContextLimit,
        fallbackLim
      });
      const contextLimitTokens = contextLimitResolution.limit;
      const contextLimitSource = contextLimitResolution.source;
      const magpieContextLimit = Math.max(0, Math.round(Number(contextLimitResolution.magpieLim) || 0));
      if (nativeContextLimit > 0 || manualLim > 0 || sessionLim > 0 || magpieContextLimit > 0) {
        setBoundedMap(sessionContextLimitMap, cascadeId, contextLimitTokens);
      }
      const MIN_STREAM_DUR_SEC = 0.5;
      const MAX_SANITY_STREAM_TPS = 1000;
      const streamTps = last.stream >= MIN_STREAM_DUR_SEC ? last.outTok / last.stream : 0;
      const e2eTps = last.totDur > 0 ? last.outTok / last.totDur : 0;
      const displayTps = streamTps > 0 && streamTps <= MAX_SANITY_STREAM_TPS ? streamTps : e2eTps;
      const ctxPct = Math.round((last.ctx / contextLimitTokens) * 100);
      const ctxClass = ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
      const lastCacheRate = last.ctx > 0 ? ((last.cacheRead / last.ctx) * 100).toFixed(1) : '0.0';
      const totalPrompt = totalIn + totalCacheWrite + totalCache;
      const sessionCacheRate = totalPrompt > 0 ? ((totalCache / totalPrompt) * 100).toFixed(1) : '0.0';
      const remainCtx = Math.max(0, contextLimitTokens - last.ctx);
      const limitKStr = formatContextLimitLabel(contextLimitTokens);
      const compactedPending = Boolean(
        lastCheckpoint &&
          (last.maxStepIdx >= 0 ? lastCheckpoint.idx > last.maxStepIdx : lastCheckpoint.cpMetaIdx > last.idx)
      );
      const compactSummaryKb =
        compactedPending && lastCheckpoint && lastCheckpoint.summaryBytes > 0
          ? Number((lastCheckpoint.summaryBytes / 1024).toFixed(1))
          : 0;
      // `/compact` writes a user step and then a checkpoint step; between the two the DB looks idle
      // even though the host is compacting, which is why the rim glow used to stay dark for slash runs.
      const lastUserPayloadText = lastUserMetaRow?.step_payload
        ? extractProtoLeafStrings(Buffer.from(lastUserMetaRow.step_payload))
        : [];
      const lastUserIsSlashCompact = lastUserPayloadText.some((s) => SLASH_COMPACT_RE.test(String(s).trim()));
      const lastUserStepStartMs = lastUserMetaRow ? extractStepStartMs(lastUserMetaRow.metadata) : 0;
      const replyAfterSlash = Boolean(
        lastModelStepRow &&
          lastModelStepRow.idx > lastUserStepIdx &&
          (lastModelStepRow.step_type === 15 || lastModelStepRow.step_type === 17) &&
          lastModelStepRow.status === 3
      );
      const slashCompactingInDb = Boolean(
        lastUserIsSlashCompact &&
          lastUserStepIdx > lastCheckpointIdx &&
          !replyAfterSlash &&
          (activeStepRows.length > 0 ||
            (lastUserStepStartMs > 0 &&
              Date.now() - lastUserStepStartMs <= SLASH_COMPACT_MAX_MS &&
              last.maxStepIdx < lastUserStepIdx))
      );
      const activeCompactRow = activeStepRows.find((r) => r.step_type === 23) || null;
      const compactingNow = Boolean(activeCompactRow || slashCompactingInDb);
      const nonUserActive = activeStepRows.filter(
        (r) => r.step_type !== 14 && (last.maxStepIdx < 0 || r.idx > last.maxStepIdx)
      );
      const generatingPending = compactingNow || nonUserActive.length > 0;
      const latestActiveRow = activeCompactRow || nonUserActive[0] || null;
      const pendingKind = !latestActiveRow
        ? 'idle'
        : latestActiveRow.step_type === 23
        ? 'compact'
        : latestActiveRow.step_type === 15
        ? 'llm'
        : 'tool';
      const pendingStepIdx = latestActiveRow ? latestActiveRow.idx : -1;
      const pendingStartedAtMs = latestActiveRow ? extractStepStartMs(latestActiveRow.metadata) : 0;
      const pendingPayloadLen = latestActiveRow ? latestActiveRow.plen || 0 : 0;

      const latestAnyGen = inc.items.length > 0 ? inc.items[inc.items.length - 1] : null;
      let tailRetryErrCount = 0;
      let tailRetryErrMsg = '';
      for (let i = inc.items.length - 1; i >= 0; i--) {
        const it = inc.items[i];
        if (it && it.errCode === 1 && it.errMsg && (it.maxStepIdx < 0 || it.maxStepIdx >= lastUserStepIdx)) {
          tailRetryErrCount++;
          if (!tailRetryErrMsg) tailRetryErrMsg = it.errMsg;
        } else {
          break;
        }
      }

      const step17InTail = Boolean(
        latestNonUserStep &&
          latestNonUserStep.step_type === 17 &&
          (lastUserStepIdx < 0 || latestNonUserStep.idx >= lastUserStepIdx) &&
          (last.maxStepIdx < 0 || latestNonUserStep.idx > last.maxStepIdx)
      );
      const step17RawMsg = step17InTail ? extractStep17Message(latestNonUserStep) : '';
      const step17TailActive = Boolean(step17InTail && !isCancelText(step17RawMsg));
      const step17TsMs = step17TailActive ? extractStepStartMs(latestNonUserStep.metadata) : 0;
      const step17Msg = step17TailActive ? step17RawMsg : '';
      const lsRetrySinceMs = generatingPending ? pendingStartedAtMs : step17TsMs;
      const lsRetryInfo =
        (generatingPending || step17TailActive) && lsLogFile
          ? readRecentLsRetryInfo(lsLogFile, lsRetrySinceMs)
          : null;
      const pendingRetrying = Boolean(
        (generatingPending && (tailRetryErrCount > 0 || (lsRetryInfo && lsRetryInfo.attempt > 0))) ||
          (step17TailActive && lsRetryInfo && lsRetryInfo.attempt > 0 && Date.now() - lsRetryInfo.tsMs <= 240000)
      );
      const pendingRetryCount = Math.max(tailRetryErrCount, lsRetryInfo ? lsRetryInfo.attempt : 0);
      const pendingRetryReason = (lsRetryInfo && lsRetryInfo.reason) || tailRetryErrMsg || step17Msg || '';

      let stepErrMsg = '';
      if (lastModelStepRow && lastModelStepRow.idx >= lastUserStepIdx) {
        if (lastModelStepRow.status === 7) {
          const rawDetail = lastModelStepRow.error_details
            ? Buffer.from(lastModelStepRow.error_details)
                .toString('utf8')
                .replace(/[^\x20-\x7e\u4e00-\u9fff]+/g, ' ')
                .trim()
                .slice(0, 180)
            : '步骤执行失败 (ERROR)';
          if (!isCancelText(rawDetail)) stepErrMsg = rawDetail;
        } else if (step17TailActive) {
          stepErrMsg = step17Msg || 'API 调用失败 (ERROR_MESSAGE)';
        }
      }

      const latestGenErrored = Boolean(
        !generatingPending &&
          latestAnyGen &&
          latestAnyGen.errCode === 1 &&
          latestAnyGen.errMsg &&
          !isCancelText(latestAnyGen.errMsg) &&
          (lastUserStepIdx < 0 || latestAnyGen.maxStepIdx < 0 || latestAnyGen.maxStepIdx >= lastUserStepIdx)
      );
      const effectiveExecuting = generatingPending || pendingRetrying;
      const rawLastErrorMsg = !effectiveExecuting
        ? stepErrMsg || (latestGenErrored ? latestAnyGen.errMsg : '')
        : '';
      const lastErrorMsg = rawLastErrorMsg && !isCancelText(rawLastErrorMsg) ? rawLastErrorMsg : '';

      const statusLevel = lastErrorMsg
        ? 'error'
        : pendingRetrying
        ? 'retrying'
        : generatingPending
        ? 'running'
        : 'idle';
      const statusDotClass =
        statusLevel === 'error'
          ? 'ag-ctx-pending-dot ag-dot-error'
          : statusLevel === 'retrying'
          ? 'ag-ctx-pending-dot ag-dot-slow'
          : statusLevel === 'running'
          ? 'ag-ctx-pending-dot ag-dot-running'
          : 'ag-ctx-pending-dot ag-dot-idle';
      const statusTitle =
        statusLevel === 'error'
          ? `会话状态：异常 · ${lastErrorMsg.slice(0, 120)}`
          : statusLevel === 'retrying'
          ? `会话状态：等待或重试（第 ${pendingRetryCount} 次${pendingRetryReason ? `：${pendingRetryReason.slice(0, 100)}` : ''}）`
          : compactingNow
          ? '会话状态：执行中 · 上下文压缩中…'
          : generatingPending
          ? '会话状态：执行中 · 新一步执行中'
          : '会话状态：就绪 · 悬停或点击查看统计';
      const safeDotTitle = statusTitle.replace(/"/g, '&quot;');
      const statusDotHtml = `<span class="${statusDotClass}" aria-label="${safeDotTitle}"></span>`;

      const ctxBreakdown = buildContextBreakdown(
        last,
        contextLimitTokens,
        compactedPending,
        lastCheckpoint?.summaryTokens || 0,
        valid
      );
      const compactedEstTokens = compactedPending && ctxBreakdown?.usedTokens > 0 ? ctxBreakdown.usedTokens : 0;
      const compactedEstPct =
        compactedPending && typeof ctxBreakdown?.usedPercent === 'number' ? Math.round(ctxBreakdown.usedPercent) : null;
      const compactionStats = computeCompactionStats(checkpointRows, valid, {
        compactedPending,
        compactedEstTokens,
        lastCtx: last.ctx,
        activeCheckpointIdx: activeCompactRow ? activeCompactRow.idx : -1,
        count: checkpointCount
      });
      const cacheDrop = classifyCacheDrop({
        items: inc.items,
        valid,
        checkpointRows,
        prevStepTsMs: cacheDropPrevTsMs,
        lastStepTsMs: cacheDropLastTsMs,
        errorStepsBetween: cacheDropErrorSteps
      });
      // A quota wall looks exactly like a finished session in the DB, so the daemon needs to be told
      // apart from "nothing left to do" before the auto-resume scheduler can trust it.
      const quotaBlocked =
        !effectiveExecuting && lastErrorMsg && QUOTA_EXHAUSTED_HINT_RE.test(lastErrorMsg)
          ? {
              blockedStepIdx: latestNonUserStep && latestNonUserStep.idx >= 0 ? latestNonUserStep.idx : last.idx,
              blockedAtMs: latestNonUserStep ? extractStepStartMs(latestNonUserStep.metadata) : lastReqTsMs,
              modelName: last.modelName || '',
              errorMsg: lastErrorMsg
            }
          : null;

      // Watchdog inputs: what the session tail actually is, and whether a tool step is still holding.
      // Both are derived from rows already fetched above, so no extra SQL is spent on a scheduler
      // that is off by default.
      let tailRunCommand = false;
      if (latestNonUserStep && Number(latestNonUserStep.step_type) === 132 && latestNonUserStep.step_payload) {
        try {
          const leaves = extractProtoLeafStrings(Buffer.from(latestNonUserStep.step_payload));
          tailRunCommand = leaves.some((s) => /\brun_command\b/.test(s));
        } catch {
          tailRunCommand = false;
        }
      }
      let tailErrorText = '';
      if (latestNonUserStep) {
        if (Number(latestNonUserStep.status) === 7 && latestNonUserStep.error_details) {
          tailErrorText = Buffer.from(latestNonUserStep.error_details)
            .toString('utf8')
            .replace(/[^\x20-\x7e\u4e00-\u9fff]+/g, ' ')
            .trim()
            .slice(0, 200);
        } else if (Number(latestNonUserStep.step_type) === 17) {
          tailErrorText = extractStep17Message(latestNonUserStep);
        }
        if (tailErrorText && isCancelText(tailErrorText)) tailErrorText = '';
      }
      const tailStepInfo = latestNonUserStep
        ? {
            idx: latestNonUserStep.idx,
            stepType: Number(latestNonUserStep.step_type),
            status: Number(latestNonUserStep.status),
            isTailOfSession: maxStepIdxAll < 0 || Number(latestNonUserStep.idx) === maxStepIdxAll,
            isRunCommand: tailRunCommand,
            startedAtMs: extractStepStartMs(latestNonUserStep.metadata) || lastReqTsMs,
            errorText: tailErrorText
          }
        : null;
      const runningToolRow = activeStepRows.find((r) => Number(r.step_type) === 132) || null;
      const runningToolInfo = runningToolRow
        ? {
            idx: runningToolRow.idx,
            stepType: 132,
            status: Number(runningToolRow.status),
            startedAtMs: extractStepStartMs(runningToolRow.metadata)
          }
        : null;

      const turns = buildTurnSummaries(valid, userStepIdxs, manualLim, fallbackLim, sessionLim);
      const inlineHtml = buildInlineTelemetryHtml({
        telemetryLayout,
        telemetryCacheMode,
        statusDotHtml,
        displayTps,
        ttft: last.ttft,
        lastCtx: last.ctx,
        limitKStr,
        ctxClass,
        ctxPct,
        compactedPending,
        compactedEstPct,
        compactedEstTokens,
        outTok: last.outTok,
        lastCacheRate,
        sessionCacheRate
      });

      const streamTpsValid = streamTps > 0 && streamTps <= MAX_SANITY_STREAM_TPS;
      let sessSpeedOut = 0;
      let sessSpeedDur = 0;
      let peakTps = 0;
      let latestTps = 0;
      let modelTimeSec = 0;
      let ttftSum = 0;
      let ttftCount = 0;
      let estCostUsd = 0;
      for (let i = 0; i < valid.length; i++) {
        const it = valid[i];
        if (it.totDur > 0) modelTimeSec += it.totDur;
        if (it.ttft > 0) {
          ttftSum += it.ttft;
          ttftCount++;
        }
        const reqCost = estimateRequestCostUsd(it.modelName, {
          inputTokens: it.inTok,
          cacheReadTokens: it.cacheRead,
          outputTokens: it.outTok
        });
        estCostUsd += Number(reqCost?.costUsd || 0);
        if (it.outTok > 0) {
          const isStream = it.stream >= 0.5 && it.outTok >= 20;
          const dur = isStream ? it.stream : it.totDur;
          if (dur >= MIN_STREAM_DUR_SEC) {
            const tpsVal = it.outTok / dur;
            if (tpsVal <= MAX_SANITY_STREAM_TPS) {
              sessSpeedOut += it.outTok;
              sessSpeedDur += dur;
              if (tpsVal > peakTps) peakTps = tpsVal;
              latestTps = tpsVal;
            }
          }
        }
      }
      const sessAvgTps = sessSpeedDur > 0 ? Number((sessSpeedOut / sessSpeedDur).toFixed(1)) : Number(displayTps.toFixed(1));
      const avgTtftSec = ttftCount > 0 ? ttftSum / ttftCount : last.ttft;
      const genErrors = inc.items.filter((it) => it && it.errCode === 1).length;
      const totalErrorCount = stepErrorCount + genErrors;

      const multiModels = buildModelContexts(valid, checkpointCount, (g) => {
        const res = resolveContextLimitWithSource({
          sessionLim,
          manualLim,
          magpieLim: lookupMagpieWindow(g),
          nativeLim: g.maxCtx > 0 ? g.maxCtx : 0,
          fallbackLim
        });
        return res.limit;
      }, executorRanges);

      const tooltipHtml = buildMetricsTooltipHtml({
        genIdx: last.idx + 1,
        streamTps,
        e2eTps,
        streamTpsValid,
        last,
        lastCacheRate,
        ctxPct,
        contextLimitTokens,
        limitKStr,
        remainCtx,
        compactedPending,
        compactedEstPct,
        compactedEstTokens,
        compactSummaryKb,
        compactingNow,
        compactionStats,
        cacheDrop,
        slashCompactHint: slashCompactingInDb,
        generatingPending,
        pendingRetrying,
        lastErrorMsg,
        turnSteps,
        turnOut,
        turnThink,
        turnResp,
        turnDur,
        userStepsCount,
        validCount: valid.length,
        totalStepsCount,
        totalIn,
        totalCacheWrite,
        totalCache,
        totalPrompt,
        sessionCacheRate,
        totalOut,
        totalThink,
        totalResp,
        ctxBreakdown,
        multiModels,
        sessAvgTps,
        peakTps: Number(peakTps.toFixed(1)),
        latestTps: Number(latestTps.toFixed(1)),
        avgTtftSec,
        modelTimeSec,
        estCostUsd,
        totalErrorCount,
        toolCount,
        lastReqTsMs,
        contextLimitSource,
        sessionContextLimit: sessionLim
      });

      // Task-progress snapshot for the composer pill. `tasks` prefers the agent's own
      // `update_steps` checklist and only falls back to brain/task.md, so the pill never invents a
      // plan the agent did not publish.
      const turnStartTiming = lastUserMetaRow ? extractStepTimingMs(lastUserMetaRow.metadata) : null;
      const turnStartMs = turnStartTiming?.startedMs || turnStartTiming?.createdMs || 0;
      const recentActivity = [];
      // turnToolRows is idx DESC (newest first), so walking it forward collects the NEWEST five and
      // the reverse() below restores chronological order; walking it backwards would have shown the
      // oldest five tools of a long turn forever.
      for (let i = 0; i < turnToolRows.length && recentActivity.length < 5; i++) {
        let row = null;
        try {
          row = parseStepToolSummary(turnToolRows[i]);
        } catch {
          row = null;
        }
        if (!row || row.isMetaTool) continue;
        recentActivity.push({
          id: row.id,
          idx: row.idx,
          label: row.label,
          detail: row.detail,
          durationMs: row.durationMs,
          status: row.status
        });
      }
      recentActivity.reverse();
      let tasks = [];
      try {
        tasks = extractStepsChecklistFromRows(turnToolRows);
      } catch {
        tasks = [];
      }
      if (tasks.length === 0) tasks = readBrainTaskChecklist(cascadeId);
      const runningStep = [...recentActivity].reverse().find((a) => a.status === 'running') || null;
      const tpPhase = statusLevel === 'error'
        ? 'error'
        : pendingRetrying
        ? 'retrying'
        : compactingNow
        ? 'compacting'
        : runningStep
        ? 'tool'
        : generatingPending
        ? 'thinking'
        : 'complete';
      const tpStatus = tpPhase === 'error'
        ? 'error'
        : generatingPending || pendingRetrying || compactingNow || runningStep
        ? 'running'
        : 'complete';
      const tpElapsedMs =
        tpStatus === 'running' && turnStartMs > 0
          ? Math.max(0, Date.now() - turnStartMs)
          : turnStartMs > 0 && lastReqTsMs >= turnStartMs
          ? lastReqTsMs - turnStartMs
          : Math.round((last.totDur || 0) * 1000);
      const taskProgress = {
        conversationId: cascadeId,
        turnIdx: lastUserStepIdx,
        status: tpStatus,
        phase: tpPhase,
        phaseDetail: runningStep?.label || (pendingRetrying ? pendingRetryReason : '') || '',
        retryCount: pendingRetryCount || 0,
        toolCount: Math.max(0, (turnToolCountRow?.cnt ?? 0) - (turnMetaToolCountRow?.cnt ?? 0)),
        startedAtMs: turnStartMs,
        elapsedMs: tpElapsedMs,
        completedAtMs: tpStatus === 'complete' ? lastReqTsMs || Date.now() : 0,
        tasks,
        recentActivity
      };

      const payload = {
        cid: cascadeId,
        cascadeId,
        hasData: true,
        sig,
        inlineHtml,
        tooltipHtml,
        turns,
        status: {
          pendingKind,
          pendingRetrying,
          retryReason: pendingRetryReason,
          lastErrorMsg,
          totalSteps: totalStepsCount,
          totalGenerations: valid.length,
          lastModelLabel: last.modelName || ''
        },
        stats: {
          genIdx: last.idx + 1,
          tps: Math.round(displayTps),
          streamTps: Number(streamTps.toFixed(1)),
          e2eTps: Number(e2eTps.toFixed(1)),
          ttft: Number(last.ttft.toFixed(2)),
          streamDur: Number(last.stream.toFixed(2)),
          totDur: Number(last.totDur.toFixed(2)),
          ctx: last.ctx,
          inTok: last.inTok,
          cacheWrite: last.cacheWrite,
          cacheRead: last.cacheRead,
          outTok: last.outTok,
          sessionTotalTokens: totalPrompt + totalOut,
          sessionCostUsd: Number(estCostUsd.toFixed(4)),
          contextLimit: contextLimitTokens,
          contextLimitSource,
          sessionContextLimit: sessionLim,
          magpieContextLimit,
          nativeContextLimit,
          limitStr: limitKStr,
          remainCtx,
          ctxPct,
          ctxClass,
          compactedPending,
          compactionCount: multiModels.compactions,
          lastCheckpointIdx: lastCheckpoint?.idx ?? -1,
          compactSummaryKb,
          compactingNow,
          compactionStats,
          cacheDrop,
          quotaBlocked,
          tailStepInfo,
          runningToolInfo,
          generatingPending,
          lastModel: last.modelName || '',
          lastCacheRead: last.cacheRead || 0,
          pendingKind,
          pendingStepIdx,
          pendingStartedAtMs,
          pendingPayloadLen,
          pendingRetrying,
          pendingRetryCount,
          pendingRetryReason,
          lastErrorMsg,
          statusLevel,
          statusDotHtml,
          stepCacheRate: lastCacheRate + '%',
          sessionCacheRate: sessionCacheRate + '%',
          taskProgress
        }
      };
      setMetricsCache(dbPath, { sig, payload });
      return payload;
    } catch {
      return {
        cid: cascadeId,
        cascadeId,
        transientError: true,
        cachedPayload: cached?.payload || null
      };
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  function extractTitleSnippets(cascadeId, conversationsDir, limit = 4) {
    const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    if (!DatabaseSync || !cascadeId || !conversationsDir || !/^[0-9a-f-]{36}$/i.test(cascadeId)) return [];
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    if (!fs.existsSync(dbPath)) return [];
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
      const rows = db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT ?').all(Math.max(1, limit));
      const out = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const sp = rows[i]?.step_payload;
        if (!sp) continue;
        const strs = extractProtoLeafStrings(Buffer.from(sp));
        const pick = strs
          .map((x) => x.replace(/[\r\n]+/g, ' ').trim())
          .find(
            (x) =>
              x.length >= 2 &&
              !/^(?:image|text|application|audio|video)\/[a-z0-9.+-]+$/i.test(x) &&
              !/^[0-9a-f-]{6,}$/i.test(x)
          );
        if (pick) out.push(pick.slice(0, 220));
      }
      return out;
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  function resolveCascadeId(id, { conversationsDir = '', candidateCascadeIds = [] } = {}) {
    const raw = String(id || '').trim();
    if (!raw) return '';
    if (trajToCascadeMap.has(raw)) return trajToCascadeMap.get(raw);
    const candidates = Array.isArray(candidateCascadeIds) ? candidateCascadeIds : [];
    if (candidates.includes(raw)) return raw;

    const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    if (!DatabaseSync || !conversationsDir) return raw;

    const indexDbFile = (cleanCid) => {
      if (!cleanCid || !/^[0-9a-f-]{36}$/i.test(cleanCid)) return;
      const dbPath = path.join(conversationsDir, `${cleanCid}.db`);
      let mtimeMs = 0;
      try {
        if (!fs.existsSync(dbPath)) return;
        mtimeMs = fs.statSync(dbPath).mtimeMs || 0;
      } catch {
        return;
      }
      if (dbTrajIndexedMtime.get(cleanCid) === mtimeMs && mtimeMs > 0) return;
      let db = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true, timeout: 100 });
        const rows = db.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 8').all();
        for (const r of rows) {
          const tid = String(r?.trajectory_id || '').trim();
          if (tid) recordTrajectoryMapping(tid, cleanCid);
        }
        setBoundedMap(dbTrajIndexedMtime, cleanCid, mtimeMs);
      } catch {
      } finally {
        try {
          db?.close();
        } catch {}
      }
    };

    for (const cid of candidates) {
      indexDbFile(String(cid || '').trim());
      if (trajToCascadeMap.has(raw)) return trajToCascadeMap.get(raw);
    }

    // Fallback: scan up to 24 most recently modified conversation DBs when session is switched/backgrounded
    try {
      const entries = fs.readdirSync(conversationsDir);
      const recentDbs = [];
      for (const name of entries) {
        if (!/^[0-9a-f-]{36}\.db$/i.test(name)) continue;
        const cleanCid = name.slice(0, -3);
        try {
          const st = fs.statSync(path.join(conversationsDir, name));
          recentDbs.push({ cleanCid, mtimeMs: st.mtimeMs || 0 });
        } catch {}
      }
      recentDbs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of recentDbs.slice(0, 24)) {
        indexDbFile(item.cleanCid);
        if (trajToCascadeMap.has(raw)) return trajToCascadeMap.get(raw);
      }
    } catch {}

    return raw;
  }

  /**
   * What this reader last resolved for a conversation, kept only so the picker can render a
   * denominator it already paid to compute. It is NOT the user's override: the override lives in
   * the daemon's own map and comes in through `readSessionOverride`.
   */
  function getCachedSessionContextLimit(cascadeId) {
    const cid = String(cascadeId || '').trim();
    return cid ? sessionContextLimitMap.get(cid) || 0 : 0;
  }

  return {
    parseConversationMetrics,
    extractTitleSnippets,
    resolveCascadeId,
    getSessionContextLimit: getCachedSessionContextLimit
  };
}
