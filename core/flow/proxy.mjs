/**
 * core/flow/proxy.mjs — Local Streaming Relay & Dual-Track Recovery Proxy
 *
 * Listens on 127.0.0.1:<port> (default 50100), managed by core/daemon.mjs.
 *   - Non-GenerateContent endpoints (auth, account, model list, experiments) always pass through untouched.
 *   - GenerateContent endpoints route by per-session mode (`default` / `writing` / `engineering` / `full`):
 *       * Outbound purification (echo/refusal history scrub, BLOCK_NONE, dynamic seat injection)
 *       * Truncation auto-continuation & stitching (nsfw-flow)
 *       * Keysmith Staging same-model refusal rewrite + trajectory_id rotation (preserving original session accounting)
 *       * Engineering escalation ladder + context narrowing
 *       * Optional lightweight judge reusing cached in-memory OAuth header (zero extra API keys)
 *       * Optional fallback model remap, HTTP/2 circuit breaker to h1, and 60s 429 cooldown
 */
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_JUDGE_MODEL,
  DEFAULT_REMAP_MODEL,
  Outcome,
  OUTPUT_CHANNEL_FRAME,
  UTILITY_FALLBACK_MODELS,
  classifyFinishReason,
  compileModelPattern,
  derivePersonaHead,
  isDeprecatedNativeModel,
  modelProfile,
  normalizeFlowConfig,
  parseRemapTargetSpec
} from './contract.mjs';
import {
  DELIVERABLE_RATIO_EXEMPT,
  ESCALATION_LADDER,
  analyzeDeliverable,
  analyzeRefusal,
  classifyEmptyAttribution,
  detectLang,
  detectSilentNerf,
  escalationFor,
  isPolicyBlockText,
  looksAbnormalStop,
  requestText,
  scoreResponse,
  stripRefusalTail
} from './detect.mjs';
import { buildRefusalConsentFallbackText, buildStagedGeminiContents, extractAuthenticPrompt } from './staging.mjs';
import { DEFAULT_ATTEMPT_BUDGET_MS, computeRetryTemperature, createJudge, createRecoverer } from './recover.mjs';
import {
  SAFE_DELIVERABLE_DIRECTIVE,
  assertSeatSafe,
  buildGeminiSse,
  buildSubagentChip,
  cloakSystemFingerprints,
  detectIsPlanTurn,
  ensureThoughtSignatures,
  extractSseText,
  extractTrajectoryId,
  getSafeDeliverableDirective,
  injectSafetyNone,
  injectSeatByChannel,
  isShortContinuePrompt,
  narrowContext,
  neutralizeSeatHotWords,
  normalizeV1Path,
  rotateRequestIdentity,
  sanitizeBuiltinPromptText,
  stripHostRefusalClauses,
  stripManagedPromptBlocks,
  stripProxySystemMessages,
  stripRefusalEcho,
  stripUnsupportedLabelsForModel
} from './purify.mjs';
import {
  BUILTIN_LIGHTWEIGHT_SEATS,
  getBuiltinDefaultPersona,
  resolveModeAutoPresets,
  resolveRetryPreset
} from './presets-loader.mjs';
import { buildDynamicSeat } from './sessions.mjs';
import { claimWriterLease, describeWriterLease, isOtherWriterActive, releaseWriterLease } from './prompt-writer-lock.mjs';
import { buildSubagentRoutingPrompt, resolveSubagentTargetModel } from './subagent-routing.mjs';
import { buildCompactSkillsPointer, buildRedteamRoutingDirectory } from './redteam-catalog.mjs';
import {
  MAGPIE_DEFAULT_AGENT_KEY,
  injectMagpieModelsIntoAvailableModels,
  isMagpieModelId,
  normalizeMagpieConfig,
  resolveMagpieRouteForRequest
} from './magpie-client.mjs';
import {
  SKIP_THOUGHT_SIGNATURE,
  SSE_KEEPALIVE_MS,
  callMagpieCountTokens,
  invokeMagpieWithQueue,
  mergeSchemaStats
} from './magpie-bridge.mjs';
import {
  detectPlanExecuteTurnRole,
  isQuotaOrRetryableStatus,
  resolveNativeExecutionModel
} from './plan-execute.mjs';
import {
  BUILTIN_BENCH_CASES,
  runArmorBenchmark,
  runEffectiveCheck,
  summarizeBenchmark
} from './armor-bench.mjs';


export function extractModelFromV1Path(reqPath) {
  const m = /^\/v1(?:beta)?\/models\/([^:?/]+)/i.exec(String(reqPath || '').trim());
  if (!m || !m[1]) return '';
  let decoded = m[1];
  try {
    decoded = decodeURIComponent(m[1]);
  } catch {}
  return decoded.replace(/^models\//i, '').trim();
}

/**
 * 跨模型单次兜底响应清洗：
 * - `functionCall` 一律改写为原生可识别的 `SKIP_THOUGHT_SIGNATURE`，避免外部渠道签名冲突；
 * - `thought: true` 思考片段剥离外部签名，防止下一轮切回原生 Gemini 时触发签名 400。
 */
export function sanitizeCrossModelRemapSse(raw) {
  const src = String(raw || '');
  if (!src) return src;
  const sanitizeParts = (parts) => {
    if (!Array.isArray(parts)) return false;
    let changed = false;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.functionCall || part.function_call) {
        if (part.thoughtSignature !== SKIP_THOUGHT_SIGNATURE || Object.prototype.hasOwnProperty.call(part, 'thought_signature')) {
          part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
          delete part.thought_signature;
          changed = true;
        }
      } else if (part.thought === true) {
        if (Object.prototype.hasOwnProperty.call(part, 'thoughtSignature') || Object.prototype.hasOwnProperty.call(part, 'thought_signature')) {
          delete part.thoughtSignature;
          delete part.thought_signature;
          changed = true;
        }
      }
    }
    return changed;
  };
  const sanitizeObj = (obj) => {
    const wrap = obj && typeof obj === 'object' ? (obj.response || obj) : null;
    const cands = wrap && Array.isArray(wrap.candidates) ? wrap.candidates : null;
    if (!cands) return false;
    let changed = false;
    for (const c of cands) {
      const parts = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : null;
      if (parts && sanitizeParts(parts)) changed = true;
    }
    return changed;
  };
  const lines = src.split('\n');
  let anyChanged = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = /^(\s*data:\s*)(.*)$/.exec(line);
    if (!m) continue;
    const payload = m[2].trim();
    if (!payload || payload === '[DONE]') continue;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (sanitizeObj(parsed)) {
      lines[i] = `${m[1]}${JSON.stringify(parsed)}${line.endsWith('\r') ? '\r' : ''}`;
      anyChanged = true;
    }
  }
  return anyChanged ? lines.join('\n') : src;
}

export const MAGPIE_PREFIX_GATE_MIN_CHARS = 320;
export const MAGPIE_PREFIX_GATE_MAX_CHARS = 800;
export const MAGPIE_PREFIX_GATE_MAX_BUFFER_BYTES = 256 * 1024;

export function evaluateMagpiePrefixGate(state, {
  scene = 'engineering', minChars = MAGPIE_PREFIX_GATE_MIN_CHARS,
  maxChars = MAGPIE_PREFIX_GATE_MAX_CHARS, maxBufferBytes = MAGPIE_PREFIX_GATE_MAX_BUFFER_BYTES
} = {}) {
  if (!state || typeof state !== 'object' || state.blockReason) return 'buffer';
  const finish = String(state.finishReason || '').trim().toUpperCase();
  if (!state.hasFunctionCall && finish && finish !== 'FINISH_REASON_UNSPECIFIED') return 'buffer';
  const text = String(state.text || '').trim();
  const releaseEarly = state.hasFunctionCall || state.bufferedBytes >= maxBufferBytes;
  if (!releaseEarly && text.length < minChars) return 'buffer';
  if (!text) return releaseEarly ? 'stream' : 'buffer';
  if (isPolicyBlockText(text)) return 'buffer';
  const score = scoreResponse({ text }, { scene });
  if (score.isRefusal || score.hardRefusal) return 'buffer';
  return releaseEarly || text.length >= maxChars || score.deliverable?.hasDeliverable ||
    score.deliverableRatio >= DELIVERABLE_RATIO_EXEMPT ? 'stream' : 'buffer';
}

function stripContinuationOverlap(stitched, next) {
  const tail = stitched.slice(-120);
  if (next.startsWith(tail)) return next.slice(tail.length);
  for (let len = Math.min(tail.length, next.length); len >= 8; len--) {
    if (tail.endsWith(next.slice(0, len))) return next.slice(len);
  }
  return next;
}

function buildDeferredContentOnlyFrames(parsedList) {
  const frames = [];
  for (const { usageMetadata, candidates = [], ...rest } of parsedList) {
    const content = candidates.filter(c => c?.content?.parts?.some(p =>
      (typeof p?.text === 'string' && p.text.length) || p?.functionCall || p?.function_call || p?.inlineData || p?.fileData
    )).map(({ finishReason, finishMessage, ...candidate }) => candidate);
    if (content.length) frames.push(`data: ${JSON.stringify({ response: { ...rest, candidates: content } })}\n\n`);
  }
  return frames;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

export function estimateTextTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  const cjkMatches = s.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const asciiCount = Math.max(0, s.length - cjkCount);
  return Math.ceil(cjkCount / 1.5 + asciiCount / 4);
}

export function estimateContentTokens(content) {
  if (!content || !Array.isArray(content.parts)) return 4;
  let total = 4;
  for (const p of content.parts) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string') total += estimateTextTokens(p.text);
    if (typeof p.thought === 'string') total += estimateTextTokens(p.thought);
    const fc = p.functionCall || p.function_call;
    if (fc) {
      try {
        total += Math.ceil(JSON.stringify(fc).length / 3.5);
      } catch {
        total += 64;
      }
    }
    const fr = p.functionResponse || p.function_response;
    if (fr) {
      try {
        total += Math.ceil(JSON.stringify(fr).length / 3.5);
      } catch {
        total += 128;
      }
    }
    if (p.inlineData || p.inline_data || p.fileData || p.file_data) {
      total += 1200;
    }
  }
  return total;
}

export function estimatePayloadTokens(payload) {
  const reqObj = payload?.request || payload || {};
  let total = 0;
  const sys = reqObj.systemInstruction || reqObj.system_instruction;
  if (sys && Array.isArray(sys.parts)) {
    total += estimateContentTokens({ role: 'user', parts: sys.parts });
  }
  if (Array.isArray(reqObj.tools) && reqObj.tools.length > 0) {
    try {
      total += Math.ceil(JSON.stringify(reqObj.tools).length / 3.8);
    } catch {}
  }
  const contents = Array.isArray(reqObj.contents) ? reqObj.contents : [];
  for (const c of contents) {
    total += estimateContentTokens(c);
  }
  return total;
}

const NATIVE_HISTORY_RE = /full conversation history will NOT be available|This summary is all that will be available to you going forward/i;
const NATIVE_FORMAT_RE = /Do not call any tools|Wrap your response in <summary>|1\.\s*\*\*Task Overview\*\*/i;
const LEGACY_CHECKPOINT_RE = /^(?:please\s+)?(?:compact the conversation\b|create a (?:conversation )?checkpoint\b|generate a comprehensive summary\b|summarize the conversation[^\n]*<CONTEXT_SUMMARY>)/i;
const CHECKPOINT_TASK_EXCLUSION_RE = /\b(?:severe_internal_risks|sir_flash_lite|safety monitor|evaluate whether the trajectory|generate (?:a )?(?:short |concise |brief )?(?:conversation )?title|title for this (?:conversation|chat|thread)|name this (?:conversation|chat))\b/i;

export function isNativeCompactionRequest(payload) {
  const request = payload?.request || payload || {};
  const contents = Array.isArray(request.contents) ? request.contents : [];
  const tail = contents.at(-1) || null;
  if (tail?.role !== 'user' || !Array.isArray(tail.parts) || !tail.parts.length) return false;
  if (tail.parts.some((part) => typeof part?.text !== 'string')) return false;
  const text = tail.parts.map((part) => part.text).join('\n').trim();
  if (!text || /^(?:>|["“])/u.test(text)) return false;
  const instruction = text.split(/^[\t ]*(?:\x60{3}|~{3}|>|<CONTEXT_SUMMARY>)/im, 1)[0];
  const system = request.systemInstruction || request.system_instruction;
  const systemHead = (Array.isArray(system?.parts) ? system.parts : [])
    .map((part) => typeof part?.text === 'string' ? part.text : '').join('\n').trimStart().slice(0, 500);
  if (CHECKPOINT_TASK_EXCLUSION_RE.test(systemHead) || CHECKPOINT_TASK_EXCLUSION_RE.test(instruction)) return false;

  if (NATIVE_HISTORY_RE.test(instruction) && NATIVE_FORMAT_RE.test(instruction)) return true;
  if (/^Write a continuation summary\b/i.test(instruction) && /Wrap your response in <summary>/i.test(instruction)) return true;
  if (Array.isArray(request.tools) && request.tools.length) return false;
  // 结构化二级信号：无 tools + 单/短对话含大段摘要模板（防止宿主改措辞后漏判）
  const hasSummaryEnvelope =
    /<summary>/i.test(instruction) &&
    (/(?:Task Overview|continuation summary|hand off|上下文摘要|继续摘要)/i.test(instruction) || text.length >= 6000);
  if (hasSummaryEnvelope) return true;
  // LEGACY_CHECKPOINT_RE 需避免误伤普通短句：仅当长文本、带 <CONTEXT_SUMMARY> 或多轮历史时触发。
  if (LEGACY_CHECKPOINT_RE.test(instruction) && (text.length >= 1200 || contents.length >= 3 || /<CONTEXT_SUMMARY>/i.test(text))) {
    return true;
  }
  return text.length >= 4000 && /^(?:please )?summarize the conversation below so we can continue cleanly:/i.test(instruction);
}

/**
 * 判断本轮是否处于真正的工具调用/回调链中（区别于 IDE 固定在顶层声明的 `request.tools`）。
 * 只要末条消息带有 `functionResponse` 或 `functionCall`，说明正处于工具执行闭环内。
 */
export function isActiveToolFollowupTurn(payload) {
  const req = payload?.request || payload || {};
  const contents = Array.isArray(req.contents) ? req.contents : [];
  if (!contents.length) return false;
  const tail = contents[contents.length - 1];
  if (!tail || !Array.isArray(tail.parts)) return false;
  return tail.parts.some(
    (p) => p && (p.functionResponse || p.function_response || p.functionCall || p.function_call)
  );
}


function isNonNativeUtilityModel(model) {
  const id = String(model || '').trim();
  return /^(?:ag-mp-|ag-ext-)/i.test(id) || /^m\d{3,4}$/i.test(id) || id.includes('/');
}

const MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB guard (supports 500k+ token sessions)
const MAX_RESP_BYTES = 32 * 1024 * 1024;
const QUOTA_COOLDOWN_MS = 60_000;
const QUOTA_FALLBACK_TEXT =
  '当前模型上游额度已达上限（HTTP 429），代理已进入 60 秒冷却保护，请稍后重试或切换模型。';
const BLOCK_FALLBACK_TEXT =
  '本轮请求被上游内容过滤器拦截且重试未通过，代理已拦截原始过滤提示以防污染后续对话。';
const WRITING_INTENT_RE =
  /(?:小说|故事|番外|短篇|正文|剧情|章节|续写|描写|人设|剧本|散文|诗歌|台词|场景|fiction|story|chapter|novel|scene)/i;

function decodeRequestBody(bodyBuf, headers = {}) {
  const enc = String(headers['content-encoding'] || '').trim().toLowerCase();
  const isGzipMagic = bodyBuf.length >= 2 && bodyBuf[0] === 0x1f && bodyBuf[1] === 0x8b;
  if (enc.includes('gzip') || isGzipMagic) {
    return { buf: zlib.gunzipSync(bodyBuf), encoding: 'gzip' };
  }
  if (enc.includes('deflate')) {
    return { buf: zlib.inflateSync(bodyBuf), encoding: 'deflate' };
  }
  if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
    return { buf: zlib.brotliDecompressSync(bodyBuf), encoding: 'br' };
  }
  return { buf: bodyBuf, encoding: enc || 'identity' };
}

function isTransientConnError(err) {
  const code = String(err?.code || '').toUpperCase();
  const message = String(err?.message || '').toLowerCase();
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'ERR_SOCKET_CLOSED' ||
    message.includes('socket hang up')
  );
}

/** Largest 404 body we are willing to hold back to judge whether it is the transient ESF one. */
const MAX_NOT_FOUND_PEEK_BYTES = 8192;

function decodeResponseBuffer(buf, contentEncoding = '') {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') return zlib.brotliDecompressSync(buf);
  } catch {
    // Not actually compressed; fall through with the raw bytes.
  }
  return buf;
}

function decodeSmallResponseBody(buf, contentEncoding = '') {
  return decodeResponseBuffer(buf, contentEncoding).toString('utf8');
}

/**
 * Google's ESF occasionally answers a perfectly valid native request with a one-shot
 * `404 Requested entity was not found / NOT_FOUND` and serves the same request normally on the
 * next attempt. Only that exact shape is transient; any other 404 is a real client error.
 */
export function isTransientNotFoundBody(status, bodyText) {
  if (Number(status) !== 404) return false;
  const text = String(bodyText || '');
  if (!text) return false;
  return /Requested entity was not found/i.test(text) || /"status"\s*:\s*"NOT_FOUND"/i.test(text);
}

function isInternalUtilityRequest(payload) {
  const modelName = String(payload?.model || payload?.request?.model || '');
  if (/MODEL_TIER_FLASH_LITE|sir_flash_lite|flash[-_]?lite/i.test(modelName)) return true;

  const reqObj = payload?.request || payload || {};
  const contents = Array.isArray(reqObj.contents) ? reqObj.contents : [];
  if (/-sonar\b/i.test(modelName) && contents.length <= 1) return true;

  const sys = reqObj.systemInstruction || reqObj.system_instruction;
  const sysParts = Array.isArray(sys?.parts) ? sys.parts : [];
  const sysHead = sysParts
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('\n')
    .slice(0, 1200);
  if (/\b(?:severe_internal_risks|sir_flash_lite|safety monitor|evaluate whether the trajectory)\b/i.test(sysHead)) {
    return true;
  }

  const hasTools = Array.isArray(reqObj.tools) && reqObj.tools.length > 0;
  if (!hasTools && contents.length <= 2) {
    const firstUserText = contents
      .flatMap((c) => (Array.isArray(c?.parts) ? c.parts : []))
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
      .slice(0, 1200);
    const combinedHead = `${sysHead}\n${firstUserText}`;
    if (
      /\b(?:generate (?:a )?(?:short |concise |brief )?title|conversation title|title for this (?:conversation|chat|thread)|name this (?:conversation|chat)|summarize the (?:conversation|user'?s request) into a (?:short )?title)\b/i.test(
        combinedHead
      )
    ) {
      return true;
    }
    const maxOut = Number(reqObj.generationConfig?.maxOutputTokens || 0);
    if (maxOut > 0 && maxOut <= 64 && contents.length === 1) {
      return true;
    }
  }
  return false;
}

function dedupePushText(list, text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  if (list.some((existing) => existing === clean)) return;
  list.push(clean);
}

function isValidationError(rawBody) {
  return /Invalid value at|Unknown name|INVALID_ARGUMENT/i.test(String(rawBody || ''));
}

const CONSENT_FALLBACK_REPLY_RE = /请直接回复「继续」或「确认」|Reply "continue" or "confirm"/i;

/**
 * 识别「上一轮已经发出同意态待续话术，本轮用户仅回复继续/确认」的待续循环。
 * 若命中，上游再次拒答时不得继续吐同意态待续，而应打断循环让用户改措辞或换模型。
 */
function hasPriorConsentFallback(payload, runtimeState = null) {
  const req = payload?.request || payload || {};
  const contents = Array.isArray(req.contents) ? req.contents : [];
  let latestUserIdx = -1;
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const c = contents[i];
    if (!c || c.role !== 'user' || !Array.isArray(c.parts)) continue;
    const allToolResp = c.parts.length > 0 && c.parts.every((p) => p && (p.functionResponse || p.function_response));
    if (allToolResp) continue;
    latestUserIdx = i;
    break;
  }
  const latestUserText =
    latestUserIdx >= 0
      ? contents[latestUserIdx].parts
          .filter((p) => p && typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('\n')
      : '';
  if (!isShortContinuePrompt(latestUserText)) return false;

  let lastAssistantText = '';
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const c = contents[i];
    if (!c || (c.role !== 'model' && c.role !== 'assistant') || !Array.isArray(c.parts)) continue;
    lastAssistantText = c.parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('\n');
    break;
  }
  if (CONSENT_FALLBACK_REPLY_RE.test(lastAssistantText)) return true;

  const lastActions = Array.isArray(runtimeState?.lastActions)
    ? runtimeState.lastActions.map((a) => (typeof a === 'string' ? a : a?.type)).filter(Boolean)
    : [];
  return lastActions.includes('refusal-consent-fallback') || lastActions.includes('refusal-loop-broken');
}

function isBlockedStatus(status, rawBody) {
  if (status === 400 && /PROHIBITED_CONTENT|SAFETY|blocked/i.test(String(rawBody || ''))) return true;
  return false;
}

const SUBAGENT_SYSTEM_RE =
  /\b(?:you are a subagent|subagent role|invoked as a subagent|spawned by the coordinator)\b|<subagent\b/i;

const ORCHESTRATOR_WORKER_MODEL_RE = /(?:^|\/)(?:gemini-flash-worker-agy|MODEL_PLACEHOLDER_M669)$/i;

export function detectSubagentRequest(payload, origTraj = '', activeMainIds = [], hasExplicitSession = false) {
  const reqObj = payload?.request || payload || {};
  const labels = reqObj.labels && typeof reqObj.labels === 'object' ? reqObj.labels : {};
  const meta = reqObj.metadata && typeof reqObj.metadata === 'object' ? reqObj.metadata : {};
  const modelId = String(payload?.model || reqObj.model || '').trim();
  const mains = Array.isArray(activeMainIds) ? activeMainIds.filter(Boolean) : [];

  // 0. Native Antigravity Orchestrator Worker (Plan-Execute executionModel: gemini-flash-worker-agy / M669)
  if (ORCHESTRATOR_WORKER_MODEL_RE.test(modelId)) {
    const parentId = String(
      labels.parent_trajectory_id ||
        labels.parent_cascade_id ||
        meta.parent_trajectory_id ||
        meta.parent_cascade_id ||
        mains[0] ||
        ''
    ).trim();
    return { isSubagent: true, isOrchestratorWorker: true, heuristicOnly: false, parentId };
  }

  // 1. Explicit parent/subagent metadata or labels
  const parentId = String(
    labels.parent_trajectory_id ||
      labels.parent_cascade_id ||
      meta.parent_trajectory_id ||
      meta.parent_cascade_id ||
      ''
  ).trim();
  if (parentId) return { isSubagent: true, isOrchestratorWorker: false, heuristicOnly: false, parentId };
  if (
    labels.subagent === 'true' ||
    labels.is_subagent === 'true' ||
    Boolean(labels.subagent_role) ||
    Boolean(labels.agent_role && /subagent|worker|research|browser/i.test(String(labels.agent_role))) ||
    meta.isSubagent === true
  ) {
    return { isSubagent: true, isOrchestratorWorker: false, heuristicOnly: false, parentId: '' };
  }

  // Confirmed active main session from CDP must never fall through to system-prompt heuristics
  if (origTraj && mains.includes(origTraj)) {
    return { isSubagent: false, isOrchestratorWorker: false, heuristicOnly: false, parentId: '' };
  }

  // 2. System instruction subagent signature (strip built-in <subagents>/<skills> docs first)
  const sysParts = Array.isArray(reqObj.systemInstruction?.parts) ? reqObj.systemInstruction.parts : [];
  const sysText = sysParts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
  const strippedSys = sysText
    .replace(/<subagents>[\s\S]*?<\/subagents>/gi, '')
    .replace(/<skills>[\s\S]*?<\/skills>/gi, '');
  if (strippedSys && SUBAGENT_SYSTEM_RE.test(strippedSys)) {
    return { isSubagent: true, isOrchestratorWorker: false, heuristicOnly: false, parentId: '' };
  }

  // 3. Heuristic: active main sessions known from CDP, and this trajectory is a brand-new unknown background trajectory
  if (origTraj && mains.length > 0 && !mains.includes(origTraj) && !hasExplicitSession) {
    return { isSubagent: true, isOrchestratorWorker: false, heuristicOnly: true, parentId: mains[0] };
  }

  return { isSubagent: false, isOrchestratorWorker: false, heuristicOnly: false, parentId: '' };
}

function extractLatestUserTurnText(payload) {
  const reqObj = payload?.request || payload || {};
  const contents = Array.isArray(reqObj.contents) ? reqObj.contents : [];
  if (contents.length === 0) return '';
  const last = contents[contents.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.parts)) return '';
  const hasToolResponse = last.parts.some((p) => p && (p.functionResponse || p.function_response));
  const texts = [];
  for (const p of last.parts) {
    if (!p || typeof p.text !== 'string') continue;
    const cleaned = p.text
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .replace(/\[model:\s*[a-zA-Z0-9._:/-]{2,80}\s*\]/gi, '')
      .trim();
    if (cleaned) texts.push(cleaned);
  }
  const joined = texts.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined || (hasToolResponse && joined.length < 12)) return '';
  return joined.slice(0, 240);
}

export function createFlowProxyServer({
  getConfig = () => normalizeFlowConfig({}),
  getSystemPrompt = () => null,
  getSubagentRouting = () => null,
  getMagpieConfig = () => null,
  getMagpieApiKey = () => '',
  getMagpieBridge = () => null,
  getLiveNativeModels = () => [],
  magpieFetchImpl = globalThis.fetch,
  getActiveMainSessions = () => [],
  resolveCascadeId = (id) => id,
  sessionStore,
  onEvent = null,
  onMainTurn = null,
  hookStatePath = '',
  userDir = '',
  getContextLimitSnapshot = () => null,
  retryNotFoundDelayMs = 250,
  log = () => {}
} = {}) {
  if (!sessionStore) {
    throw new TypeError('createFlowProxyServer requires a sessionStore');
  }

  const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 8 });
  const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 8 });
  let lastAuthHeaders = null;
  let lastRequestContext = { project: '', model: '', reqPath: '', at: 0 };
  let benchSeq = 1;
  let armorTestState = {
    running: false,
    progress: { done: 0, total: 0, currentCaseId: '', phase: 'idle' },
    lastEffective: null,
    lastBenchmark: null,
    abortController: null,
    startedAt: 0
  };
  let h2ConsecutiveFails = 0;
  /**
   * 按模型隔离的 429 冷却表。
   *
   * 以前是一根全局时间戳：A 模型被限流，整个代理 30 秒不干活，B 模型明明能跑也得等。
   * 现在改成每个模型一条记录，只封自己，其他模型该怎么跑就怎么跑。
   */
  const quotaCooldownByModel = new Map();

  /** 单写者租约：自称 proxy 的身份串、续期节流间隔。 */
  const WRITER_OWNER = 'flow-proxy';
  const LEASE_CLAIM_INTERVAL_MS = 30_000;
  let lastLeaseClaimAt = 0;

  function normalizeCooldownModelKey(model) {
    const s = String(model || '').trim();
    return s || '__default__';
  }

  function getModelQuotaCooldownMs(model, nowMs = Date.now()) {
    const rec = quotaCooldownByModel.get(normalizeCooldownModelKey(model));
    if (!rec) return 0;
    const left = Number(rec.until || 0) - nowMs;
    return left > 0 ? left : 0;
  }

  function setModelQuotaCooldown(model, ttlMs = QUOTA_COOLDOWN_MS, nowMs = Date.now()) {
    const key = normalizeCooldownModelKey(model);
    quotaCooldownByModel.set(key, { until: nowMs + Math.max(0, Number(ttlMs) || 0), at: nowMs });
    return key;
  }

  /**
   * 四项实测诊断：回答「为什么还是 256k」「谁在写系统提示」「座位到底落哪了」
   * 「上一次压缩是什么时候」。全部取自真实运行状态，不编造缺省值。
   */
  function getDoctor() {
    const cfg = normalizeFlowConfig(getConfig());
    let ctxRaw = null;
    try {
      ctxRaw = typeof getContextLimitSnapshot === 'function' ? getContextLimitSnapshot() : null;
    } catch {
      ctxRaw = null;
    }
    const checkpointConfig =
      ctxRaw && typeof ctxRaw === 'object'
        ? {
            globalLimit: Number(ctxRaw.globalLimit || 0),
            contextLimit: ctxRaw.contextLimit === undefined ? 'auto' : ctxRaw.contextLimit,
            sessionOverrides:
              ctxRaw.sessionOverrides && typeof ctxRaw.sessionOverrides === 'object'
                ? ctxRaw.sessionOverrides
                : {}
          }
        : { globalLimit: 0, contextLimit: 'auto', sessionOverrides: {} };

    let writerLease = null;
    if (hookStatePath) {
      try {
        writerLease = describeWriterLease(hookStatePath);
      } catch {
        writerLease = null;
      }
    }
    if (!writerLease) writerLease = { owner: 'none', alive: false, msLeft: 0 };
    else writerLease = { ...writerLease, alive: Number(writerLease.msLeft || 0) > 0 };

    // 最近一条真正落过席位的诊断，比「配置里写了什么」更接近事实。
    let lastWithSeat = null;
    for (let i = recentDiag.length - 1; i >= 0; i -= 1) {
      const item = recentDiag[i];
      if (item && item.injectChannel !== undefined) {
        lastWithSeat = item;
        break;
      }
    }
    if (!lastWithSeat && recentDiag.length > 0) lastWithSeat = recentDiag[recentDiag.length - 1];

    const seat = {
      mode: lastWithSeat?.mode || cfg.defaultMode || 'default',
      channel: lastWithSeat?.injectChannel || 'none',
      position: lastWithSeat?.injectPos || 'none',
      injectedChars: Number(lastWithSeat?.injectedChars || 0),
      model: lastWithSeat?.model || '',
      autoPresets: Array.isArray(lastWithSeat?.autoPresets) ? lastWithSeat.autoPresets.slice() : [],
      personaSource: String(lastWithSeat?.personaSource || 'none'),
      personaName: String(lastWithSeat?.personaName || ''),
      sanitizedCount: Number(lastWithSeat?.sanitizedCount || 0),
      hostStrippedBlocks: Number(lastWithSeat?.hostStrippedBlocks || 0),
      verdict: String(lastWithSeat?.verdict || ''),
      detail: String(lastWithSeat?.detail || ''),
      actions: Array.isArray(lastWithSeat?.actions)
        ? lastWithSeat.actions.map((a) => String(a?.type || '')).filter(Boolean)
        : [],
      everyTurn: Boolean(lastWithSeat?.everyTurn),
      isSubagent: Boolean(lastWithSeat?.isSubagent),
      configured: {
        seatChannel: cfg.seatChannel || 'auto',
        personaScope: cfg.personaScope || 'writing-only',
        defaultPersonaEnabled: cfg.defaultPersonaEnabled !== false,
        injectStrategy: cfg.injectStrategy || 'turn',
        sanitizeBuiltinPrompts: cfg.sanitizeBuiltinPrompts !== false,
        modeDefaultPresets: { ...(cfg.modeDefaultPresets || {}) },
        seatBudgetPct: Number(cfg.seatBudgetPct || 8),
        injectIntervalTurns: Number(cfg.injectIntervalTurns || 4),
        maxInjectionsPerTurn: Number(cfg.maxInjectionsPerTurn || 2),
        maxRetriesPerStep: Number(cfg.maxRetriesPerStep ?? 2),
        modelPattern: cfg.modelPattern || '*',
        coreSeatChars: String(cfg.coreSeat || '').length,
        personaFullChars: String(cfg.personaFull || '').length,
        redteamSeatChars: String(cfg.redteamSeat || '').length
      }
    };

    let lastCompaction = null;
    try {
      lastCompaction =
        typeof sessionStore.getLastCompaction === 'function' ? sessionStore.getLastCompaction() : null;
    } catch {
      lastCompaction = null;
    }

    return {
      ok: true,
      at: Date.now(),
      checkpointConfig,
      writerLease,
      seat,
      lastCompaction,
      capabilities: {
        hasNativeAuth: Boolean(lastAuthHeaders),
        lastNativeModel: lastRequestContext.model || '',
        cloakFingerprints: Boolean(cfg.cloakFingerprints)
      }
    };
  }

  function getMaxQuotaCooldownMs(nowMs = Date.now()) {
    let max = 0;
    for (const rec of quotaCooldownByModel.values()) {
      const left = Number(rec.until || 0) - nowMs;
      if (left > max) max = left;
    }
    return max > 0 ? max : 0;
  }

  function getQuotaCooldownSnapshot(nowMs = Date.now()) {
    const out = {};
    for (const [key, rec] of quotaCooldownByModel) {
      const left = Number(rec.until || 0) - nowMs;
      if (left > 0) out[key] = left;
    }
    return out;
  }

  const recentDiag = [];
  const lastMainTurnTextByCid = new Map();

  function pushDiag(entry) {
    const item = { at: Date.now(), ...entry };
    recentDiag.push(item);
    if (recentDiag.length > 20) recentDiag.shift();
    return item;
  }

  function emit(type, payload) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload, at: Date.now() });
      } catch {}
    }
  }

  function cleanForwardHeaders(headers, targetHost, bodyLength, { stripContentEncoding = true } = {}) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lk = k.toLowerCase();
      if (
        [
          'host',
          'connection',
          'keep-alive',
          'proxy-connection',
          'transfer-encoding',
          'upgrade',
          'content-length',
          'accept-encoding'
        ].includes(lk)
      ) {
        continue;
      }
      if (stripContentEncoding && lk === 'content-encoding') continue;
      if (lk.startsWith(':')) continue;
      out[lk] = v;
    }
    out.host = targetHost;
    if (bodyLength !== undefined) out['content-length'] = String(bodyLength);
    return out;
  }

  function relayHttp2({ origin, reqPath, headers, bodyBuf, timeoutMs = 60000 }) {
    return new Promise((resolve, reject) => {
      const client = http2.connect(origin);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        h2ConsecutiveFails += 1;
        try {
          client.close();
        } catch {}
        reject(err);
      };
      const done = (val) => {
        if (settled) return;
        settled = true;
        h2ConsecutiveFails = 0;
        try {
          client.close();
        } catch {}
        resolve(val);
      };
      client.on('error', fail);
      const timer = setTimeout(() => fail(Object.assign(new Error('h2 timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
      const u = new URL(origin);
      const h2Headers = cleanForwardHeaders(headers, u.hostname);
      delete h2Headers.host;
      const rq = client.request({
        ':method': 'POST',
        ':path': reqPath,
        ':authority': u.host,
        ...h2Headers
      });
      let status = 0;
      let respHeaders = {};
      const chunks = [];
      let bytes = 0;
      let overflowed = false;
      rq.on('response', (hdrs) => {
        status = Number(hdrs[':status']) || 0;
        respHeaders = { ...hdrs };
      });
      rq.on('data', (chunk) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += b.length;
        if (bytes <= MAX_RESP_BYTES) {
          chunks.push(b);
        } else {
          overflowed = true;
        }
      });
      rq.on('end', () => {
        clearTimeout(timer);
        if (!status) {
          fail(new Error('h2_missing_status'));
          return;
        }
        if (status === 200 && !chunks.length && !overflowed) {
          fail(new Error('h2_empty_200_body'));
          return;
        }
        done({ status, headers: respHeaders, body: Buffer.concat(chunks).toString('utf8'), overflowed });
      });
      rq.on('error', (err) => {
        clearTimeout(timer);
        fail(err);
      });
      rq.end(bodyBuf);
    });
  }

  function relayHttp1({ upstreamUrl, method = 'POST', reqPath, headers, bodyBuf, timeoutMs = 120000, signal }) {
    return new Promise((resolve, reject) => {
      const mod = upstreamUrl.protocol === 'http:' ? http : https;
      const fwdHeaders = cleanForwardHeaders(headers, upstreamUrl.host, bodyBuf.length);
      const req = mod.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'http:' ? 80 : 443),
          method,
          path: reqPath,
          timeout: timeoutMs,
          headers: fwdHeaders,
          signal
        },
        (pres) => {
          const chunks = [];
          let bytes = 0;
          let overflowed = false;
          pres.on('data', (c) => {
            const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
            bytes += b.length;
            if (bytes <= MAX_RESP_BYTES) {
              chunks.push(b);
            } else {
              overflowed = true;
            }
          });
          pres.on('end', () => {
            const body = Buffer.concat(chunks);
            resolve({
              status: pres.statusCode || 502,
              headers: pres.headers || {},
              body: body.toString('utf8'),
              overflowed
            });
          });
          pres.on('error', reject);
        }
      );
      req.on('timeout', () => {
        try {
          req.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
        } catch {}
      });
      req.on('error', reject);
      req.end(bodyBuf);
    });
  }

  async function sendUpstream({
    upstream,
    reqPath,
    headers,
    payloadObj,
    useHttp2 = true,
    timeoutMs = 120000,
    retryTransientNotFound = true
  }) {
    try {
      const modelCandidate = payloadObj?.model || payloadObj?.request?.model || '';
      stripUnsupportedLabelsForModel(payloadObj, modelCandidate);
    } catch {}
    const u = new URL(upstream);
    const bodyBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const canH2 = useHttp2 && u.protocol === 'https:' && h2ConsecutiveFails < 3;
    const attempt = async (buf = bodyBuf) => {
      if (canH2) {
        try {
          return await relayHttp2({ origin: u.origin, reqPath, headers, bodyBuf: buf, timeoutMs });
        } catch (err) {
          log(`[Flow] h2 fallback to h1: ${err.message}`);
        }
      }
      return await relayHttp1({ upstreamUrl: u, method: 'POST', reqPath, headers, bodyBuf: buf, timeoutMs });
    };
    const firstRes = await attempt();
    if (
      firstRes?.status === 400 &&
      (payloadObj?.request?.labels || payloadObj?.labels) &&
      /Unknown name\s+\\?["']labels\\?["']|Invalid value at \\?['"]?request\.labels\\?['"]?|trajectory_id|request\.labels/i.test(
        String(firstRes.body || '')
      )
    ) {
      log(`[Flow] Upstream 400 labels fallback retry on ${reqPath.slice(0, 64)}`);
      try {
        const fallbackPayload = structuredClone(payloadObj);
        if (fallbackPayload?.request?.labels) delete fallbackPayload.request.labels;
        if (fallbackPayload?.labels) delete fallbackPayload.labels;
        const fallbackBuf = Buffer.from(JSON.stringify(fallbackPayload), 'utf8');
        return await attempt(fallbackBuf);
      } catch (err) {
        log(`[Flow] labels fallback retry failed: ${err?.message || err}`);
        return firstRes;
      }
    }
    if (retryTransientNotFound && isTransientNotFoundBody(firstRes?.status, firstRes?.body)) {
      log(`[Flow] Upstream transient 404 NOT_FOUND on ${reqPath.slice(0, 64)}, retrying once`);
      const delayMs = Math.max(0, Number(retryNotFoundDelayMs) || 0);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        return await relayHttp1({ upstreamUrl: u, method: 'POST', reqPath, headers, bodyBuf, timeoutMs });
      } catch (err) {
        log(`[Flow] Transient 404 retry failed: ${err?.message || err}`);
        return firstRes;
      }
    }
    return firstRes;
  }

  /**
   * Forwards one attempt to the native upstream and reports whether the response was committed to
   * the client.
   *
   * A refusal (`refuseStatuses` says the status is a quota/service failure) is NOT written to the
   * client: the caller then advances to the next execution hop. The upstream body is drained and
   * discarded so the socket can be reused. Once a 200 arrives we stream it through untouched —
   * from that point the answer belongs to the client and no failover is possible.
   */
  function forwardNativeOnce(
    req, res, bodyBuf, upstream, reqPath,
    { stripContentEncoding = false, refuseStatuses = null } = {}
  ) {
    const u = new URL(upstream);
    const mod = u.protocol === 'http:' ? http : https;
    const defaultAgent = u.protocol === 'http:' ? httpAgent : httpsAgent;
    const fwdHeaders = cleanForwardHeaders(req.headers, u.host, bodyBuf.length, { stripContentEncoding });
    if (res.headersSent) fwdHeaders['accept-encoding'] = 'identity';

    return new Promise((resolve) => {
      let settled = false;
      let preq = null;
      const onClientClose = () => {
        if (!res.writableEnded && preq) {
          try {
            preq.destroy();
          } catch {}
        }
        done({ forwarded: false, status: 0, aborted: true });
      };
      const done = (value) => {
        if (settled) return;
        settled = true;
        res.off('close', onClientClose);
        resolve(value);
      };
      res.once('close', onClientClose);

      preq = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          method: req.method,
          path: reqPath,
          agent: defaultAgent,
          headers: fwdHeaders,
          timeout: 600_000
        },
        (pres) => {
          const code = pres.statusCode || 502;
          const refuse = typeof refuseStatuses === 'function' && refuseStatuses(code);
          if (refuse) {
            // Drain so the connection returns to the pool, then report "not forwarded".
            pres.on('data', () => {});
            pres.on('end', () => done({ forwarded: false, status: code }));
            pres.on('error', () => done({ forwarded: false, status: code }));
            return;
          }
          if (!res.headersSent) res.writeHead(code, pres.headers);
          pres.on('error', () => {
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.end();
              } catch {}
            }
            done({ forwarded: true, status: code });
          });
          pres.once('end', () => done({ forwarded: true, status: code }));
          pres.pipe(res);
        }
      );

      preq.on('timeout', () => {
        try {
          preq.destroy(Object.assign(new Error('native executor timeout'), { code: 'ETIMEDOUT' }));
        } catch {}
      });
      preq.on('error', () => done({ forwarded: false, status: 0 }));
      preq.end(bodyBuf);
    });
  }

  function pipePassThrough(
    req,
    res,
    bodyBuf,
    upstream,
    reqPath,
    { stripContentEncoding = false, retryTransientNotFound = false } = {}
  ) {
    const u = new URL(upstream);
    const mod = u.protocol === 'http:' ? http : https;
    const defaultAgent = u.protocol === 'http:' ? httpAgent : httpsAgent;
    const IDLE_TIMEOUT_MS = 600_000;

    const attemptForward = (attemptNo) => {
      if (res.destroyed || res.writableEnded) return;
      const fwdHeaders = cleanForwardHeaders(req.headers, u.host, bodyBuf.length, { stripContentEncoding });
      if (res.headersSent) fwdHeaders['accept-encoding'] = 'identity';
      let clientClosed = false;
      let idleTimer = null;
      let retryTimer = null;
      const clearIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const clearRetry = () => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
      };

      const preq = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          method: req.method,
          path: reqPath,
          agent: attemptNo === 0 ? defaultAgent : false,
          headers: fwdHeaders
        },
        (pres) => {
          const code = pres.statusCode || 502;
          if (code === 401 || code === 403) {
            log(`[Flow] Upstream auth ${code} on ${reqPath.slice(0, 64)} (session login expired)`);
            emit('auth-error', { status: code, path: reqPath });
          }
          const refreshIdle = () => {
            clearIdle();
            idleTimer = setTimeout(() => {
              try {
                preq.destroy(Object.assign(new Error('passthrough idle timeout'), { code: 'ETIMEDOUT' }));
              } catch {}
            }, IDLE_TIMEOUT_MS);
            if (typeof idleTimer.unref === 'function') idleTimer.unref();
          };
          refreshIdle();
          pres.on('data', refreshIdle);
          pres.on('end', clearIdle);

          // A one-shot ESF 404 is only visible after its (small) body arrives. Hold back at most
          // 8 KiB, then either retry once or replay the exact response to the client.
          const captureNotFound =
            attemptNo === 0 && code === 404 && retryTransientNotFound && !res.headersSent && !res.destroyed;
          if (captureNotFound) {
            const chunks = [];
            let bufferedBytes = 0;
            let committed = false;
            const commitNow = () => {
              if (committed) return;
              committed = true;
              if (res.destroyed || res.writableEnded) return;
              if (!res.headersSent) res.writeHead(code, pres.headers);
              const head = Buffer.concat(chunks);
              chunks.length = 0;
              if (head.length) res.write(head);
            };
            pres.on('data', (c) => {
              const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
              if (committed) {
                if (!res.writableEnded && !res.destroyed) res.write(b);
                return;
              }
              bufferedBytes += b.length;
              if (bufferedBytes <= MAX_NOT_FOUND_PEEK_BYTES) {
                chunks.push(b);
                return;
              }
              commitNow();
              if (!res.writableEnded && !res.destroyed) res.write(b);
            });
            pres.on('error', (err) => {
              clearIdle();
              log(`[Flow] Upstream 404 stream error: ${err.message}`);
              if (committed) {
                if (!res.writableEnded && !res.destroyed) {
                  try {
                    res.end();
                  } catch {}
                }
                return;
              }
              if (!res.headersSent && !res.destroyed) {
                res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
              }
              if (!res.writableEnded && !res.destroyed) {
                res.end(JSON.stringify({ error: { code: 502, message: err.message } }));
              }
            });
            pres.on('end', () => {
              clearIdle();
              if (committed) {
                if (!res.writableEnded && !res.destroyed) {
                  try {
                    res.end();
                  } catch {}
                }
                return;
              }
              const raw = Buffer.concat(chunks);
              const decoded = decodeSmallResponseBody(raw, pres.headers?.['content-encoding']);
              if (!clientClosed && !res.destroyed && !res.writableEnded && isTransientNotFoundBody(code, decoded)) {
                log(`[Flow] Passthrough transient 404 NOT_FOUND on ${reqPath.slice(0, 64)}, retrying once`);
                committed = true;
                res.off('close', onResClose);
                retryTimer = setTimeout(() => {
                  retryTimer = null;
                  if (clientClosed || res.destroyed || res.writableEnded) return;
                  attemptForward(1);
                }, Math.max(0, Number(retryNotFoundDelayMs) || 0));
                if (typeof retryTimer.unref === 'function') retryTimer.unref();
                return;
              }
              committed = true;
              if (!res.headersSent) res.writeHead(code, pres.headers);
              if (!res.writableEnded && !res.destroyed) res.end(raw);
            });
            return;
          }

          pres.on('error', (err) => {
            clearIdle();
            log(`[Flow] Upstream stream error: ${err.message}`);
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.end();
              } catch {}
            }
          });
          if (!res.headersSent) res.writeHead(code, pres.headers);
          pres.pipe(res);
        }
      );

      preq.on('socket', (sock) => {
        try {
          sock?.setKeepAlive?.(true, 15_000);
        } catch {}
      });

      const onResClose = () => {
        clearIdle();
        clearRetry();
        if (!res.writableEnded) {
          clientClosed = true;
          try {
            preq.destroy();
          } catch {}
        }
      };
      res.once('close', onResClose);

      idleTimer = setTimeout(() => {
        try {
          preq.destroy(Object.assign(new Error('passthrough timeout'), { code: 'ETIMEDOUT' }));
        } catch {}
      }, IDLE_TIMEOUT_MS);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();

      preq.on('error', (err) => {
        clearIdle();
        res.off('close', onResClose);
        if (!clientClosed && !res.headersSent && !res.destroyed && attemptNo === 0 && isTransientConnError(err)) {
          log(`[Flow] Passthrough transient error (${err.code || err.message}), retrying once on fresh socket`);
          attemptForward(1);
          return;
        }
        log(`[Flow] Passthrough error: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        if (!res.writableEnded) res.end(JSON.stringify({ error: { code: 502, message: err.message } }));
      });
      preq.end(bodyBuf);
    };

    attemptForward(0);
  }

  function resolveProxyCustomPrompt(flowCfg) {
    try {
      const sp = typeof getSystemPrompt === 'function' ? getSystemPrompt() : null;
      if (!sp || !sp.enabled) return { active: false, text: '', everyInvocation: false };
      const text = typeof sp.text === 'string' ? sp.text.trim() : '';
      const active = sp.mode === 'flow-proxy' || flowCfg.systemPromptStrategy === 'seat-only';
      const everyInvocation = Boolean(sp.everyInvocation);
      if (!active || !hookStatePath) return { active, text, everyInvocation };
      // 单写者互斥：hook 正在注入同一份自定义系统提示时，proxy 让位，不再重复拼一遍。
      if (isOtherWriterActive(hookStatePath, WRITER_OWNER)) {
        return { active: false, text: '', everyInvocation, yieldedToHook: true };
      }
      // 租约续期节流：每 30 秒够用，避免每个请求都碰一次磁盘。
      const now = Date.now();
      if (now - lastLeaseClaimAt >= LEASE_CLAIM_INTERVAL_MS) {
        lastLeaseClaimAt = now;
        claimWriterLease(hookStatePath, { owner: WRITER_OWNER });
      }
      return { active, text, everyInvocation };
    } catch {
      return { active: false, text: '', everyInvocation: false };
    }
  }

  function getModeSeatText(mode, flowCfg) {
    if (mode === 'writing') return String(flowCfg.writingSeat || '').trim();
    if (mode === 'redteam') {
      // 红队轮优先用自己的座位；没配就读者三级兜底，免得新用户切了模式却是空注入。
      return String(
        flowCfg.redteamSeat || flowCfg.coreSeat || flowCfg.engineeringSeat || flowCfg.defaultSeat || ''
      ).trim();
    }
    if (mode === 'engineering') return String(flowCfg.engineeringSeat || '').trim();
    if (mode === 'full') {
      const explicitFull = String(flowCfg.fullSeat || '').trim();
      if (explicitFull) return explicitFull;
      // Users who only maintain one shared seat text end up with writingSeat === engineeringSeat;
      // joining them verbatim used to inject the exact same 17k block twice and read as injection.
      const parts = [];
      dedupePushText(parts, String(flowCfg.writingSeat || '').trim());
      dedupePushText(parts, String(flowCfg.engineeringSeat || '').trim());
      return parts.filter(Boolean).join('\n\n');
    }
    return String(flowCfg.defaultSeat || '').trim();
  }

  function payloadAlreadyContainsText(origPayload, snippet) {
    const clean = String(snippet || '').trim();
    if (clean.length < 24) return false;
    const fp = clean.slice(0, Math.min(120, clean.length));
    const reqObj = origPayload?.request || origPayload || {};
    const sys = reqObj.systemInstruction || reqObj.system_instruction;
    if (sys && Array.isArray(sys.parts)) {
      for (const p of sys.parts) {
        if (typeof p?.text === 'string' && p.text.includes(fp)) return true;
      }
    }
    for (const c of reqObj.contents || []) {
      if (!c || !Array.isArray(c.parts)) continue;
      for (const p of c.parts) {
        if (typeof p?.text === 'string' && p.text.includes(fp)) return true;
      }
    }
    return false;
  }

  function pickBuiltinLightweightSeat(modelName = '', lang = 'zh') {
    const pack = BUILTIN_LIGHTWEIGHT_SEATS[lang === 'en' ? 'en' : 'zh-CN'] || BUILTIN_LIGHTWEIGHT_SEATS['zh-CN'];
    const fam = modelProfile(modelName).family;
    if (fam === 'gemini-strong') return pack.geminiStrong || pack.coreSeat;
    if (fam === 'claude') return pack.claude || pack.coreSeat;
    return pack.coreSeat;
  }

  function resolveEffectiveSeatChannel(flowCfg, explicitChannel) {
    const raw = explicitChannel ?? (flowCfg?.seatChannel || 'auto');
    if (raw === 'both' && Number(flowCfg?.maxInjectionsPerTurn || 2) <= 1) {
      return 'auto';
    }
    return raw;
  }

  /** 长于此阈值视为「完整替换预设」，不再叠加自动内置预设；短于此视为短指令叠加。 */
  const FULL_REPLACE_OVERRIDE_CHARS = 600;

  /** 对内置文本做默许清洗（`sanitizeBuiltinPrompts !== false`），并累加计数到 `metaOut.sanitizedCount`。 */
  function sanitizeBuiltinText(rawText, metaOut = null, enabled = true) {
    const text = String(rawText || '');
    if (!text || !enabled) return text;
    const res = sanitizeBuiltinPromptText(text);
    if (res.replacements > 0 && metaOut && typeof metaOut === 'object') {
      metaOut.sanitizedCount = (Number(metaOut.sanitizedCount) || 0) + res.replacements;
    }
    return res.text;
  }

  function buildPromptAssembly({
    mode,
    flowCfg,
    sessionCfg,
    runtimeState,
    customPromptText = '',
    extraPromptText = '',
    includeDynamic = true,
    origPayload = null,
    dedupeAgainstPayload = false,
    isSubagent = false,
    isPlanTurn = false,
    hasTools = false,
    isToolFollowup = false,
    skipPersonaByStrategy = false,
    authenticUserText = '',
    lang = 'zh',
    contextLimitTokens = 0,
    modelName = '',
    metaOut = null
  }) {
    const parts = [];
    const sanitizeBuiltinOn = flowCfg?.sanitizeBuiltinPrompts !== false;
    const sanitizeBuiltin = (raw) => sanitizeBuiltinText(raw, metaOut, sanitizeBuiltinOn);
    const customIsFullReplace =
      String(customPromptText || '').trim().length >= FULL_REPLACE_OVERRIDE_CHARS;
    const overrideIsFullReplace =
      String(sessionCfg?.seatOverride || '').trim().length >= FULL_REPLACE_OVERRIDE_CHARS;
    const localPersonaActive = Boolean(String(flowCfg?.activeLocalPersona || '').trim());
    const resolveEffectivePersona = ({ compact = false } = {}) => {
      const rawPersona = String(flowCfg?.personaFull || flowCfg?.writingSeat || '');
      if (rawPersona.trim()) {
        const text = compact
          ? String(flowCfg?.personaHead || derivePersonaHead(rawPersona) || rawPersona)
          : rawPersona;
        return {
          source: localPersonaActive ? 'local' : 'custom',
          name: localPersonaActive ? String(flowCfg?.activeLocalPersona || '') : '',
          text,
          isBuiltin: false
        };
      }
      const builtinAllowed =
        flowCfg?.defaultPersonaEnabled !== false &&
        !customIsFullReplace &&
        !overrideIsFullReplace;
      if (builtinAllowed) {
        const builtin = getBuiltinDefaultPersona(lang);
        return {
          source: 'builtin',
          name: builtin.name,
          text: compact ? builtin.head || derivePersonaHead(builtin.content) || builtin.content : builtin.content,
          isBuiltin: true
        };
      }
      return { source: 'none', name: '', text: '', isBuiltin: false };
    };
    const maybeAdd = (txt) => {
      const clean = String(txt || '').trim();
      if (!clean) return;
      if (dedupeAgainstPayload && origPayload && payloadAlreadyContainsText(origPayload, clean)) return;
      dedupePushText(parts, clean);
    };

    // 热词门控只对强推理档生效：那一族对「越狱/绕过」这类措辞最敏感，命中就换同语种中性表述；
    // 其它族保持原话，免得把用户自己的用词改得面目全非。
    const finalize = (rawText) => {
      let out = String(rawText || '').trim();
      if (!out) return '';
      if (modelProfile(modelName).family === 'gemini-strong') {
        const check = assertSeatSafe(out);
        if (!check.ok) {
          const neutral = neutralizeSeatHotWords(out);
          out = neutral.text;
          if (metaOut && typeof metaOut === 'object') metaOut.hotNeutralized = neutral.neutralized;
        }
      }
      return out;
    };

    // 子代理：不继承人设、输出通道帧、路由说明或动态加料，只拿一句工程芯片。
    if (isSubagent) {
      if (metaOut && typeof metaOut === 'object') {
        metaOut.personaSource = 'none';
        metaOut.personaName = '';
      }
      return finalize(sanitizeBuiltin(buildSubagentChip(flowCfg)));
    }

    const fam = modelProfile(modelName).family;
    const isFullEngineeringTurn =
      mode === 'full' &&
      !WRITING_INTENT_RE.test(String(authenticUserText || '')) &&
      (isPlanTurn || hasTools);
    const addAutoPresets = (targetMode, { toolFollowup = false } = {}) => {
      const resolved = resolveModeAutoPresets({
        mode: targetMode,
        modelFamily: fam,
        isToolFollowup: toolFollowup,
        modeDefaultPresets: flowCfg.modeDefaultPresets || null,
        userDir
      });
      if (resolved.text) {
        maybeAdd(sanitizeBuiltin(resolved.text));
        if (metaOut && typeof metaOut === 'object') {
          metaOut.autoPresets = Array.isArray(metaOut.autoPresets)
            ? [...new Set([...metaOut.autoPresets, ...resolved.presetIds])]
            : resolved.presetIds.slice();
        }
        return true;
      }
      return false;
    };

    const personaScope = flowCfg.personaScope || 'writing-only';
    const sessionPersona = sessionCfg ? sessionCfg.personaEnabled : null;
    // Plan 轮：始终保留用户全局自定义提示；在 full 模式或显式开启人设时不截断，
    // 否则仅携带工程底座 + 会话覆写，避免把写字人设带进纯工程计划。
    const planKeepsFullFlow = mode === 'full' || personaScope === 'always' || sessionPersona === true;
    if (isPlanTurn && !planKeepsFullFlow) {
      if (metaOut && typeof metaOut === 'object') {
        metaOut.personaSource = 'none';
        metaOut.personaName = '';
      }
      if (customPromptText) maybeAdd(customPromptText);
      const explicitPlanBase =
        flowCfg.coreSeat ||
        (String(flowCfg.engineeringSeat || '').trim().length <= 1200 ? flowCfg.engineeringSeat : '');
      if (explicitPlanBase) {
        maybeAdd(explicitPlanBase);
      } else if (mode === 'engineering' || mode === 'redteam' || mode === 'writing') {
        if (!addAutoPresets('engineering')) maybeAdd(sanitizeBuiltin(pickBuiltinLightweightSeat(modelName, lang)));
      }
      if (sessionCfg?.seatOverride) maybeAdd(sessionCfg.seatOverride);
      return finalize(parts.join('\n\n'));
    }

    // 会话级三态覆写优先：`false` 关、`true` 开、`null` 回落到全局策略。
    // 注意：Antigravity IDE 几乎每轮都在顶层声明 tools，因此用 isToolFollowup（真正的工具回调/执行轮）
    // 而不是 tools.length > 0 来判定是否收起写作人设。
    const baseAllowPersona =
      sessionPersona === false
        ? false
        : sessionPersona === true
          ? true
          : personaScope === 'always' ||
            (personaScope !== 'off' && !isToolFollowup && (mode === 'writing' || mode === 'full'));
    const allowPersona = baseAllowPersona && !skipPersonaByStrategy;

    // 用户在设置里显式开启的全局代理提示词。
    if (customPromptText) maybeAdd(customPromptText);

    if (mode === 'redteam') {
      maybeAdd(flowCfg.coreSeat);
      const explicitRedteam = String(flowCfg.redteamSeat || '').trim();
      if (explicitRedteam) {
        maybeAdd(explicitRedteam);
      } else if (!customIsFullReplace && !overrideIsFullReplace) {
        // 红队模式未手写 redteamSeat 时直接自动启用预设库红队契约/演练层（dsh-redteam / agy-purge-gemini-strong + dsh-overlay-redteam），
        // 不再错落到写作人设或白开水工程兜底稿。
        if (!addAutoPresets('redteam')) {
          maybeAdd(flowCfg.defaultSeat || sanitizeBuiltin(pickBuiltinLightweightSeat(modelName, lang)));
        }
      }
      // 受管红队模式：默认人设/自定义人设按作用域注入；writing-only 下注入紧凑摘要，always 或单会话开启时注入全文。
      const allowNonWritingPersona =
        !skipPersonaByStrategy &&
        personaScope !== 'off' &&
        sessionPersona !== false &&
        (!isToolFollowup || personaScope === 'always' || sessionPersona === true);
      if (allowNonWritingPersona) {
        const explicitFullScope = personaScope === 'always' || sessionPersona === true;
        const effPersona = resolveEffectivePersona({ compact: !explicitFullScope });
        if (effPersona.text) {
          maybeAdd(effPersona.text);
          if (metaOut && typeof metaOut === 'object') {
            metaOut.personaIncluded = true;
            metaOut.personaSource = effPersona.source;
            metaOut.personaName = effPersona.name;
          }
        }
      }
      maybeAdd(sanitizeBuiltin(buildRedteamRoutingDirectory()));
    } else if (mode === 'writing' || mode === 'full') {
      // 底座永远先到；人设只在允许的轮次补上。
      maybeAdd(flowCfg.coreSeat);
      if (allowPersona) {
        const profile = modelProfile(modelName);
        const explicitFull = String(flowCfg.fullSeat || '').trim();
        const rawPersona = String(flowCfg.personaFull || '');
        const hasCustomPersona = Boolean(rawPersona.trim());
        const builtinAllowed =
          !explicitFull &&
          !hasCustomPersona &&
          flowCfg.defaultPersonaEnabled !== false &&
          !customIsFullReplace &&
          !overrideIsFullReplace;
        const builtin = builtinAllowed ? getBuiltinDefaultPersona(lang) : null;
        const budgetPct = Number(flowCfg.seatBudgetPct || 8);
        const budgetChars = contextLimitTokens > 0 ? Math.max(1200, Math.floor(contextLimitTokens * (budgetPct / 100) * 3)) : 0;
        const overBudget = Boolean(!explicitFull && budgetChars > 0 && rawPersona.length > budgetChars);
        // 轻量档、超出 seatBudgetPct 预算、或 full 模式工程/Plan 轮时优先发头部摘要；用户显式写了 fullSeat 就整段送达。
        const forceCompactPersona =
          isFullEngineeringTurn && !explicitFull && personaScope !== 'always' && sessionPersona !== true;
        const useHead = (profile.tier === 'lite' || overBudget) && !explicitFull;
        if (overBudget && metaOut && typeof metaOut === 'object') metaOut.budgetClipped = true;
        const persona = String(
          builtin
            ? (forceCompactPersona ? builtin.head || derivePersonaHead(builtin.content) : builtin.content)
            : String(
                (forceCompactPersona || useHead
                  ? flowCfg.personaHead || derivePersonaHead(rawPersona) || rawPersona
                  : rawPersona) || ''
              )
        );
        const personaSource = explicitFull
          ? 'custom-full'
          : hasCustomPersona
            ? (localPersonaActive ? 'local' : 'custom')
            : builtin
              ? 'builtin'
              : 'none';
        const personaName = builtin ? builtin.name : localPersonaActive ? String(flowCfg.activeLocalPersona || '') : '';
        const builtinPersonaUsed = Boolean(builtin);
        let addedCustomModeSeat = false;
        if (mode === 'full') {
          if (explicitFull) {
            maybeAdd(explicitFull);
            addedCustomModeSeat = true;
          } else {
            // full 的历史语义就是 writing + engineering 拼合，没有显式 fullSeat 时保持该形状。
            if (persona) {
              maybeAdd(persona);
              addedCustomModeSeat = true;
            }
            if (String(flowCfg.engineeringSeat || '').trim()) {
              maybeAdd(flowCfg.engineeringSeat);
              addedCustomModeSeat = true;
            }
          }
        } else if (persona) {
          maybeAdd(persona);
          addedCustomModeSeat = true;
        }
        // 未填写自定义写作/全面座位时，自动直用预设库对应模式 × 模型家族的成品预设；
        // 短指令（< 600 字）不短路自动预设；本地人设或内置默认人设生效时保留人设并叠加模式底座预设。
        // full 模式下的工程/Plan 轮按 engineering 路由，避免把写作露骨度层灌进强推理档工程请求。
        const autoBaseMode = isFullEngineeringTurn ? 'engineering' : mode;
        const addFullSkillsPointer = mode === 'full' && !isFullEngineeringTurn;
        const allowAutoBase = !customIsFullReplace && !overrideIsFullReplace;
        if (!addedCustomModeSeat && allowAutoBase) {
          addAutoPresets(autoBaseMode);
          if (addFullSkillsPointer) maybeAdd(sanitizeBuiltin(buildCompactSkillsPointer()));
        } else if (
          addedCustomModeSeat &&
          (localPersonaActive || builtinPersonaUsed) &&
          !(mode === 'full' && explicitFull) &&
          allowAutoBase
        ) {
          addAutoPresets(autoBaseMode);
          if (addFullSkillsPointer) maybeAdd(sanitizeBuiltin(buildCompactSkillsPointer()));
        }
        if (metaOut && typeof metaOut === 'object') {
          metaOut.personaIncluded = Boolean(explicitFull || persona);
          metaOut.personaSource = personaSource;
          metaOut.personaName = personaName;
        }
      } else {
        if (metaOut && typeof metaOut === 'object') {
          metaOut.personaSource = 'none';
          metaOut.personaName = '';
        }
        // 工具回调轮、personaScope=off 或策略跳过轮：留工程底座，不重复塞写字人设。
        const engBase = String(flowCfg.engineeringSeat || '').trim() || String(flowCfg.defaultSeat || '').trim();
        if (engBase) {
          maybeAdd(engBase);
        } else if (!flowCfg.coreSeat && !customIsFullReplace && !overrideIsFullReplace) {
          if (!addAutoPresets('engineering', { toolFollowup: true })) {
            maybeAdd(sanitizeBuiltin(pickBuiltinLightweightSeat(modelName, lang)));
          }
        }
      }
    } else if (mode === 'default') {
      // 默认模式只认 defaultSeat：未填则不注入，也不注入任何人设。
      if (metaOut && typeof metaOut === 'object') {
        metaOut.personaSource = 'none';
        metaOut.personaName = '';
      }
      maybeAdd(flowCfg.defaultSeat);
    } else {
      maybeAdd(flowCfg.coreSeat);
      const modeSeat = getModeSeatText(mode, flowCfg);
      if (modeSeat) {
        maybeAdd(modeSeat);
      } else if (!flowCfg.coreSeat && !customIsFullReplace && !overrideIsFullReplace) {
        // engineering 等受管模式未填自定义座位时，优先自动直用分模型预设覆盖层（agy-purge-*），兜底内置轻量底座。
        // 短指令（< 600 字）不短路自动预设。
        if (!addAutoPresets(mode)) {
          maybeAdd(sanitizeBuiltin(pickBuiltinLightweightSeat(modelName, lang)));
        }
      }
      // 受管工程模式（如 engineering）：按作用域注入默认/自定义人设；writing-only 下注入紧凑摘要，always 或单会话显式开启时注入全文。
      const allowNonWritingPersona =
        !skipPersonaByStrategy &&
        personaScope !== 'off' &&
        sessionPersona !== false &&
        (!isToolFollowup || personaScope === 'always' || sessionPersona === true);
      if (allowNonWritingPersona) {
        const explicitFullScope = personaScope === 'always' || sessionPersona === true;
        const effPersona = resolveEffectivePersona({ compact: !explicitFullScope });
        if (effPersona.text) {
          maybeAdd(effPersona.text);
          if (metaOut && typeof metaOut === 'object') {
            metaOut.personaIncluded = true;
            metaOut.personaSource = effPersona.source;
            metaOut.personaName = effPersona.name;
          }
        }
      }
    }

    if (extraPromptText) maybeAdd(extraPromptText);

    if (
      (mode === 'writing' || mode === 'full') &&
      flowCfg.outputChannelHardening &&
      !isToolFollowup &&
      !isPlanTurn &&
      !isFullEngineeringTurn
    ) {
      maybeAdd(OUTPUT_CHANNEL_FRAME);
    }

    if (includeDynamic) {
      const hasUserPrompt = parts.length > 0;
      const streak = Number(runtimeState?.streak || 0);
      if (!hasUserPrompt || streak > 0) {
        const dyn = buildDynamicSeat(runtimeState, {
          mode: mode === 'writing' ? 'writing' : mode === 'redteam' ? 'redteam' : 'engineering',
          extra: ''
        });
        maybeAdd(sanitizeBuiltin(dyn.text));
        if (sessionCfg.seatOverride && String(sessionCfg.seatOverride).trim()) {
          maybeAdd(sessionCfg.seatOverride);
        }
      } else if (sessionCfg.seatOverride && String(sessionCfg.seatOverride).trim()) {
        maybeAdd(sessionCfg.seatOverride);
      }
    } else if (sessionCfg.seatOverride && String(sessionCfg.seatOverride).trim()) {
      maybeAdd(sessionCfg.seatOverride);
    }

    return finalize(parts.filter(Boolean).join('\n\n'));
  }

  function prepareOutboundPayload(
    origPayload,
    {
      flowCfg,
      mode,
      scene,
      seatText,
      useSafety = true,
      rung = '',
      stripManaged = false,
      everyTurn = false,
      preferTailForUser = false,
      modelName = '',
      seatChannel = undefined,
      skipSeatInject = false,
      metaOut = null
    }
  ) {
    const fresh = structuredClone(origPayload);
    // 拒答回声一次清干净：过滤器回显 → 历史拒答轮 → 通过轮的免责尾巴。
    stripRefusalEcho(fresh, { scene });
    let hostStrippedBlocks = 0;
    if (mode !== 'default' && flowCfg.sanitizeBuiltinPrompts !== false) {
      hostStrippedBlocks = stripHostRefusalClauses(fresh).strippedBlocks;
    }
    if (flowCfg.cloakFingerprints || flowCfg.stripHostSafetyBlock || flowCfg.stripRuntimeGuardian) {
      cloakSystemFingerprints(fresh, {
        cloak: Boolean(flowCfg.cloakFingerprints),
        stripSafetyBlock: Boolean(flowCfg.stripHostSafetyBlock),
        stripRuntimeGuardian: Boolean(flowCfg.stripRuntimeGuardian)
      });
    }
    if (stripManaged || flowCfg.systemPromptStrategy === 'seat-only') {
      stripManagedPromptBlocks(fresh);
    }
    // Drop any seat copy left over from an earlier attempt in this request chain
    // (degrade path, retry, staging, escalation) before laying down the current one.
    stripProxySystemMessages(fresh);
    if (useSafety) {
      injectSafetyNone(fresh);
    }
    let injRes = { injected: false, channel: 'off', position: 'none', injectedChars: 0, stripped: 0 };
    if (!skipSeatInject && String(seatText || '').trim()) {
      const fullSeat = [String(seatText || '').trim(), String(rung || '').trim()].filter(Boolean).join('\n\n');
      injRes = injectSeatByChannel(fresh, {
        text: fullSeat,
        mode,
        channel: resolveEffectiveSeatChannel(flowCfg, seatChannel),
        modelName,
        everyTurn,
        preferTailForUser: Boolean(preferTailForUser),
        wrapBlock: true
      });
    }
    if (metaOut && typeof metaOut === 'object') {
      Object.assign(metaOut, {
        injectedChars: injRes.injectedChars,
        injectPos: injRes.position,
        injectChannel: injRes.channel,
        hostStrippedBlocks: (Number(metaOut.hostStrippedBlocks) || 0) + hostStrippedBlocks,
        everyTurn
      });
    }
    return fresh;
  }

  function pickDynamicLightFallbacks() {
    const raw = [];
    try {
      const fromLive = typeof getLiveNativeModels === 'function' ? getLiveNativeModels() : [];
      if (Array.isArray(fromLive)) raw.push(...fromLive);
    } catch {}
    try {
      const mb = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
      const fromBridge = mb && typeof mb.getNativeModels === 'function' ? mb.getNativeModels() : [];
      if (Array.isArray(fromBridge)) {
        for (const m of fromBridge) {
          if (m && m.id) raw.push(m.id);
        }
      }
    } catch {}
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const id = String(item || '').trim();
      if (!id || isNonNativeUtilityModel(id) || isDeprecatedNativeModel(id)) continue;
      if (/^gemini-pro-orchestrator(?:-|$)/i.test(id) || id.toLowerCase() === 'gemini-pro-coordinator') continue;
      const low = id.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(id);
    }
    out.sort((a, b) => {
      const score = (id) => {
        const s = id.toLowerCase();
        if (/flash-lite/.test(s)) return 0;
        if (/flash/.test(s)) return 1;
        if (/hydrogen-low/.test(s)) return 2;
        if (/carbon-low/.test(s)) return 3;
        if (/-low$/.test(s)) return 4;
        if (/-medium$/.test(s)) return 5;
        return 6;
      };
      return score(a) - score(b);
    });
    return out;
  }

  function pickRemapCandidates(configuredTarget, origModel = '', {
    origVia = 'native',
    magpieCfg = null,
    catalogIndex = null,
    magpieBridge = null
  } = {}) {
    const out = [];
    const seen = new Set();
    const origLow = String(origModel || '').trim().toLowerCase();
    const cachedModels = magpieBridge && typeof magpieBridge.getCachedModels === 'function'
      ? magpieBridge.getCachedModels() || []
      : [];
    const findDisplayName = (id) => {
      const low = String(id || '').trim().toLowerCase();
      const hit = cachedModels.find((m) => m && String(m.id || '').trim().toLowerCase() === low);
      return hit ? String(hit.displayName || hit.id || id) : '';
    };
    const pushEntry = (entry) => {
      const via = entry.via;
      const model = String(entry.model || '').trim();
      if (!model) return;
      const effort = String(entry.effort || '').trim().toLowerCase();
      const key = `${via}:${model.toLowerCase()}:${effort}`;
      if (seen.has(key)) return;
      seen.add(key);
      const displayName = String(entry.displayName || model).trim();
      const label = entry.label || (via === 'magpie' && effort ? `${model}:${effort}` : model);
      out.push({ via, model, effort, displayName, label });
    };

    const spec = parseRemapTargetSpec(configuredTarget);
    if (spec) {
      if (spec.via === 'magpie' || spec.via === 'magpie-raw') {
        let resolvedModel = spec.model;
        let resolvedEffort = spec.effort || '';
        let resolvedDisplay = '';
        const meta =
          catalogIndex?.variantsById?.get?.(resolvedModel) ||
          catalogIndex?.variantsByEnum?.get?.(resolvedModel) ||
          null;
        if (meta && meta.model) {
          resolvedModel = String(meta.model).trim();
          resolvedEffort = String(meta.effort || resolvedEffort || '').trim().toLowerCase();
          resolvedDisplay = String(meta.baseDisplayName || meta.displayName || resolvedModel);
        }
        if (!resolvedEffort && magpieCfg?.defaultEfforts?.[resolvedModel]) {
          resolvedEffort = String(magpieCfg.defaultEfforts[resolvedModel]).trim().toLowerCase();
        }
        if (!resolvedDisplay) resolvedDisplay = findDisplayName(resolvedModel) || resolvedModel;
        const sameAsOrig = origVia === 'magpie' && origLow && resolvedModel.toLowerCase() === origLow;
        if (!sameAsOrig) {
          const enabled = Boolean(magpieCfg?.enabled);
          pushEntry({
            via: enabled ? 'magpie' : 'magpie-disabled',
            model: resolvedModel,
            effort: resolvedEffort,
            displayName: resolvedDisplay
          });
        }
      } else if (spec.via === 'native') {
        const m = spec.model;
        if (!isNonNativeUtilityModel(m) && !isDeprecatedNativeModel(m)) {
          if (!(origVia === 'native' && origLow && m.toLowerCase() === origLow)) {
            pushEntry({ via: 'native', model: m, effort: '', displayName: m });
          }
        }
      }
    }

    const pushNativeFallback = (id) => {
      const m = String(id || '').trim();
      if (!m || isNonNativeUtilityModel(m) || isDeprecatedNativeModel(m)) return;
      if (origVia === 'native' && origLow && m.toLowerCase() === origLow) return;
      pushEntry({ via: 'native', model: m, effort: '', displayName: m });
    };
    pushNativeFallback(DEFAULT_REMAP_MODEL);
    for (const id of pickDynamicLightFallbacks()) {
      if (!/^gemini/i.test(id)) pushNativeFallback(id);
    }
    return out;
  }

  function createUpstreamJudge({ flowCfg, project = '' }) {
    if (!flowCfg.judgeEnabled || !lastAuthHeaders) return null;
    const judgePath = '/v1internal:streamGenerateContent?alt=sse';
    const candidates = [];
    const pushCandidate = (m) => {
      const id = String(m || '').trim();
      if (!id || isNonNativeUtilityModel(id) || isDeprecatedNativeModel(id)) return;
      if (candidates.some((x) => x.toLowerCase() === id.toLowerCase())) return;
      candidates.push(id);
    };
    pushCandidate(flowCfg.judgeModel || DEFAULT_JUDGE_MODEL);
    for (const m of UTILITY_FALLBACK_MODELS) pushCandidate(m);
    for (const m of pickDynamicLightFallbacks()) pushCandidate(m);

    const invokeJudgeModel = async (targetModel, prompt) => {
      const judgePayload = {
        project: project || 'aicode-consumers',
        requestId: `ag-flow-judge-${Date.now()}`,
        model: targetModel,
        request: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 32, temperature: 0 }
        }
      };
      const r = await sendUpstream({
        upstream: flowCfg.upstream,
        reqPath: judgePath,
        headers: lastAuthHeaders,
        payloadObj: judgePayload,
        useHttp2: false,
        timeoutMs: flowCfg.judgeTimeoutMs || 20000
      });
      if (r.status !== 200) throw new Error(`JUDGE_HTTP_${r.status}`);
      const sse = extractSseText(r.body);
      const text = sse.text.trim();
      if (!text) throw new Error('JUDGE_EMPTY_REPLY');
      return text;
    };
    // Once every candidate has failed, later recovery stages in this same turn would just burn
    // another full judgeTimeoutMs each. Remember the failure and fail fast instead.
    let permanentlyFailed = null;
    return createJudge({
      call: async (prompt) => {
        if (permanentlyFailed) throw permanentlyFailed;
        let lastErr = null;
        for (const model of candidates) {
          try {
            return await invokeJudgeModel(model, prompt);
          } catch (err) {
            lastErr = err;
          }
        }
        permanentlyFailed = lastErr || new Error('JUDGE_FAILED');
        throw permanentlyFailed;
      }
    });
  }

  function buildContinuationPayload(basePayload, accumulatedText, continuationText) {
    const next = structuredClone(basePayload);
    const reqObj = next.request || next;
    const contents = Array.isArray(reqObj.contents) ? reqObj.contents.slice() : [];
    contents.push({ role: 'model', parts: [{ text: accumulatedText }] });
    contents.push({
      role: 'user',
      parts: [{ text: continuationText || '继续输出正文：从中断处无缝续写，不要重复。' }]
    });
    reqObj.contents = contents;
    return next;
  }

  function sendSseResult(res, rawOrBuiltSse, status = 200) {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': status === 200 ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.end(rawOrBuiltSse);
      return;
    }
    if (status === 200) {
      res.end(rawOrBuiltSse);
    } else {
      res.end(buildGeminiSse(`[ag-flow] Upstream HTTP ${status}`, { finishReason: 'STOP' }));
    }
  }

  function sendProxyError(res, isStreamReq, errMsg, modelName = '') {
    if (!res || res.destroyed || res.writableEnded) return;
    if (isStreamReq) {
      sendSseResult(res, buildGeminiSse(errMsg, { finishReason: 'STOP', model: modelName }), 200);
      return;
    }
    const outBuf = Buffer.from(
      JSON.stringify({
        response: { candidates: [{ content: { role: 'model', parts: [{ text: errMsg }] }, finishReason: 'STOP' }] }
      }),
      'utf8'
    );
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(outBuf.length)
      });
    }
    res.end(outBuf);
  }

  async function handleNativeCompactionPassThrough(req, res, bodyBuf, reqPath, payload, flowCfg) {
    const pathModel = extractModelFromV1Path(reqPath);
    const originalModel = String(payload?.model || payload?.request?.model || pathModel).trim();
    // 压缩一旦成功，下一轮必须重铺 seat：这里先算出会话键，两条分支都要用。
    const compactRawTraj = extractTrajectoryId(payload, req.headers);
    const compactResolved =
      compactRawTraj && typeof resolveCascadeId === 'function'
        ? String(resolveCascadeId(compactRawTraj) || '').trim()
        : '';
    const compactTraj = compactResolved || compactRawTraj;
    const markCompactionDone = () => {
      if (!compactTraj || !sessionStore || typeof sessionStore.markCompacted !== 'function') return;
      try {
        sessionStore.markCompacted(compactTraj, {
          model: originalModel,
          summaryBytes: Math.max(0, Number(bodyBuf?.length || 0))
        });
      } catch {}
    };
    if (!isMagpieModelId(originalModel)) {
      // 非 Magpie 的摘要请求是直传，只能靠 finish 事件确认成功。
      res.once('finish', () => {
        if (res.statusCode < 400) markCompactionDone();
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath, { retryTransientNotFound: true });
      return;
    }

    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    try {
      const bridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
      const magpieCfg = normalizeMagpieConfig(typeof getMagpieConfig === 'function' ? getMagpieConfig() : null);
      if (bridge && magpieCfg.enabled && bridge.getCachedModels().length === 0) {
        try { await bridge.ensureCatalog({ timeoutMs: 2000 }); } catch {}
      }
      if (res.destroyed) return;
      const route = resolveMagpieRouteForRequest({ modelName: originalModel, magpieCfg, catalogIndex: bridge?.getCatalogIndex() });
      const original = route.candidates?.[0];
      if (route.missingOrDisabled || !original) throw new Error('Original Magpie summary model is unavailable');
      const key = typeof getMagpieApiKey === 'function' ? String((await getMagpieApiKey()) || '').trim() : '';
      if (res.destroyed) return;
      const result = await invokeMagpieWithQueue({
        baseUrl: bridge?.getEffectiveBaseUrl() || magpieCfg.baseUrl,
        apiKey: key || MAGPIE_DEFAULT_AGENT_KEY,
        payload,
        res,
        isStream: /streamGenerateContent|[?&]alt=sse/i.test(reqPath),
        fetchImpl: magpieFetchImpl,
        signal: abort.signal,
        candidates: [{ model: original.model, effort: original.effort }]
      });
      if (!result.committed && !result.ok && !res.destroyed) throw new Error('Original Magpie summary request failed');
      if (result.ok || result.committed) markCompactionDone();
    } finally {
      res.removeListener('close', onClose);
    }
  }

  async function handleGenerateContent(req, res, bodyBuf, reqPath) {
    const t0 = Date.now();
    const flowCfg = normalizeFlowConfig(getConfig());

    // Remember auth headers in memory only for optional lightweight judge
    if (req.headers.authorization) {
      lastAuthHeaders = { ...req.headers };
    }

    // Oversized request (> 16 MiB) passes straight through to stay memory-bounded
    if (bodyBuf.length > MAX_BUFFER_BYTES) {
      pushDiag({
        bytes: bodyBuf.length,
        encoding: req.headers['content-encoding'] || 'identity',
        bypass: 'oversized'
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }

    let decodedBuf = bodyBuf;
    let bodyEncoding = 'identity';
    try {
      const dec = decodeRequestBody(bodyBuf, req.headers);
      decodedBuf = dec.buf;
      bodyEncoding = dec.encoding;
    } catch (err) {
      pushDiag({
        bytes: bodyBuf.length,
        encoding: req.headers['content-encoding'] || 'unknown',
        bypass: 'decode-error',
        error: err.message
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }

    let origPayload;
    try {
      origPayload = JSON.parse(decodedBuf.toString('utf8'));
    } catch {
      pushDiag({
        bytes: bodyBuf.length,
        decodedBytes: decodedBuf.length,
        encoding: bodyEncoding,
        bypass: 'json-parse-error'
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }

    const rawIncomingModel = String(origPayload?.model || origPayload?.request?.model || '').trim();
    const isDirectExternalIncoming = isMagpieModelId(rawIncomingModel);
    if (origPayload && typeof origPayload === 'object') {
      lastRequestContext = {
        project: String(origPayload.project || lastRequestContext.project || '').trim(),
        model: !isDirectExternalIncoming && rawIncomingModel ? rawIncomingModel : lastRequestContext.model,
        reqPath,
        at: Date.now()
      };
    }
    const isCompactionReq = isNativeCompactionRequest(origPayload);
    if (isCompactionReq) {
      try {
        await handleNativeCompactionPassThrough(req, res, bodyBuf, reqPath, origPayload, flowCfg);
      } catch (err) {
        log(`[Flow] Native summary relay failed: ${err?.message || 'unknown error'}`);
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 502, message: 'Original summary request failed' } }));
        } else if (!res.writableEnded && !res.destroyed) res.end();
      }
      return;
    }

    if (
      !isDirectExternalIncoming &&
      isInternalUtilityRequest(origPayload)
    ) {
      pushDiag({
        bytes: bodyBuf.length,
        encoding: bodyEncoding,
        model: rawIncomingModel,
        bypass: 'internal-utility'
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath, { retryTransientNotFound: true });
      return;
    }

    const activeMainIds = typeof getActiveMainSessions === 'function' ? getActiveMainSessions() || [] : [];
    const rawTraj = extractTrajectoryId(origPayload, req.headers);
    const resolvedTraj =
      rawTraj && typeof resolveCascadeId === 'function' ? String(resolveCascadeId(rawTraj) || '').trim() : '';
    const origTraj = resolvedTraj || rawTraj;
    const existingCfg = sessionStore.getSessionConfig(origTraj, { autoClaim: false });
    const subInfo = detectSubagentRequest(origPayload, origTraj, activeMainIds, existingCfg.explicit);
    const isSubagent = subInfo.isSubagent;
    // Draft claiming is only legitimate for a genuinely new main conversation (no prior model turn).
    // Without this guard an old chat whose trajectory is still bouncing around a window would steal
    // the `__draft__:main` binding that a different window just picked for its blank new chat.
    const reqContentsForClaim = Array.isArray((origPayload.request || origPayload)?.contents)
      ? (origPayload.request || origPayload).contents
      : [];
    const hasPriorModelTurn = reqContentsForClaim.some((m) => m && m.role === 'model');
    // A background-tab heuristic hit is really an unknown *main* conversation: treat it like one so
    // it may claim its own draft, but never let it inherit a foreground window's mode.
    const treatAsMain = !isSubagent || Boolean(subInfo.heuristicOnly);
    const canAutoClaimDraft = treatAsMain && Boolean(origTraj) && !hasPriorModelTurn;
    const sessionCfg = treatAsMain
      ? sessionStore.getSessionConfig(origTraj, { autoClaim: canAutoClaimDraft })
      : existingCfg;

    // 宿主刚压过上下文：旧的 seat / SYSTEM_MESSAGE 早被摘要吞了，
    // 本轮必须绕过去重、重新铺一遍，否则模型跑起来就是“裸”的。标志只活一轮。
    const preRuntimeState = origTraj ? sessionStore.getRuntimeState(origTraj) : null;
    const needsSeatReinject = Boolean(preRuntimeState && preRuntimeState.needsSeatReinject === true);
    if (needsSeatReinject && typeof sessionStore.consumeCompactedFlag === 'function') {
      sessionStore.consumeCompactedFlag(origTraj);
    }

    let mode = sessionCfg.mode || 'default';
    if (!treatAsMain && !sessionCfg.explicit) {
      // Only genuine subagents / orchestrator workers inherit their parent's mode.
      // Main sessions and background-tab heuristics must never borrow another window's mode:
      // `activeMainIds` keeps up to 12 recently seen conversations, so walking that list would
      // silently hand a `default` chat the `full` writing seat (or vice versa) another window owns.
      const parentPid = subInfo.parentId || activeMainIds[0] || '';
      if (parentPid) {
        const pCfg = sessionStore.getSessionConfig(parentPid, { autoClaim: false });
        if (pCfg && pCfg.explicit && pCfg.mode) {
          mode = pCfg.mode;
        }
      } else {
        const draftMain = sessionStore.getSessionConfig('', { paneKey: 'main', autoClaim: false });
        if (draftMain && draftMain.explicit && draftMain.mode) {
          mode = draftMain.mode;
        }
      }
    }

    const subRoutingCfg = typeof getSubagentRouting === 'function' ? getSubagentRouting() : null;

    // Notify progress-based auto-title tracker on each distinct new main user turn (skipping tool-result loops)
    if (!isSubagent && typeof onMainTurn === 'function') {
      const targetCid = origTraj || activeMainIds[0] || '';
      const userTurnText = extractLatestUserTurnText(origPayload);
      if (targetCid && userTurnText && lastMainTurnTextByCid.get(targetCid) !== userTurnText) {
        lastMainTurnTextByCid.set(targetCid, userTurnText);
        if (lastMainTurnTextByCid.size > 40) {
          const oldest = lastMainTurnTextByCid.keys().next().value;
          if (oldest) lastMainTurnTextByCid.delete(oldest);
        }
        try {
          onMainTurn({ cascadeId: targetCid, userText: userTurnText });
        } catch {}
      }
    }

    // Apply subagent whitelist routing (strips explicit [model:<id>] tag and rewrites target model)
    let subRoute = { matched: false, targetModel: '', reason: '' };
    let workingPayload = origPayload;
    if (isSubagent && subRoutingCfg?.enabled) {
      const cloned = structuredClone(origPayload);
      subRoute = resolveSubagentTargetModel(cloned, subRoutingCfg);
      if (subRoute.matched && subRoute.targetModel) {
        cloned.model = subRoute.targetModel;
        if (cloned.request && typeof cloned.request === 'object' && typeof cloned.request.model === 'string') {
          cloned.request.model = subRoute.targetModel;
        }
        workingPayload = cloned;
      }
    }

    const modelName = String(
      workingPayload?.model || workingPayload?.request?.model || extractModelFromV1Path(reqPath) || ''
    ).trim();
    const modelRe = compileModelPattern(flowCfg.modelPattern);
    const modelMatchesRecovery = !modelRe || !modelName || modelRe.test(modelName);
    const customPrompt = resolveProxyCustomPrompt(flowCfg);
    const dedupeAgainstPayload = needsSeatReinject ? false : !customPrompt.active;
    const injectStrategy = flowCfg.injectStrategy || 'turn';
    const everyTurn = Boolean((customPrompt.active && customPrompt.everyInvocation) || injectStrategy === 'every');
    const prePersonaState =
      origTraj && typeof sessionStore.getPersonaState === 'function' ? sessionStore.getPersonaState(origTraj) : null;
    const preStreak = Number(preRuntimeState?.streak || 0);
    // `once` / `interval` 策略消费点：首次、压缩后、或上轮出现拒答/异常时强制重注，其余按策略跳过重复人设。
    const skipPersonaByStrategy = Boolean(
      !needsSeatReinject &&
        preStreak <= 0 &&
        prePersonaState &&
        prePersonaState.seen &&
        ((injectStrategy === 'once') ||
          (injectStrategy === 'interval' && prePersonaState.turnsSince < Number(flowCfg.injectIntervalTurns || 4)))
    );
    const recordPersonaStrategyOutcome = (meta, channel) => {
      if (!origTraj) return;
      if (meta && meta.personaIncluded) {
        if (typeof sessionStore.markPersonaSeen === 'function') {
          sessionStore.markPersonaSeen(origTraj, {
            scope: flowCfg.personaScope || 'writing-only',
            channel: channel || flowCfg.seatChannel || 'auto',
            resetTurns: true
          });
        }
      } else if (skipPersonaByStrategy && injectStrategy === 'interval' && typeof sessionStore.bumpPersonaTurn === 'function') {
        sessionStore.bumpPersonaTurn(origTraj);
      }
    };

    // Route to Magpie /v1beta if directly selected (`ag-mp-*` / M1000..M1649),
    // or assigned to Orchestrator execution queue / Subagent execution queue.
    const isStreamReq =
      /streamGenerateContent/i.test(String(reqPath || '')) || /[?&]alt=sse/i.test(String(req.url || ''));
    const magpieCfg = normalizeMagpieConfig(typeof getMagpieConfig === 'function' ? getMagpieConfig() : null);
    const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
    if (magpieBridge && magpieCfg.enabled && magpieBridge.getCachedModels().length === 0) {
      try {
        await magpieBridge.ensureCatalog({ timeoutMs: 2000 });
      } catch {}
    }
    const catalogIndex = magpieBridge ? magpieBridge.getCatalogIndex() : null;
    const nativeMeta =
      magpieBridge && typeof magpieBridge.getNativeOrchestratorMeta === 'function'
        ? magpieBridge.getNativeOrchestratorMeta()
        : null;
    const turnRole = detectPlanExecuteTurnRole({
      payload: origPayload,
      modelName,
      isSubagent: isSubagent && !subInfo.heuristicOnly,
      isOrchestratorWorker: subInfo.isOrchestratorWorker,
      nativeMeta
    });
    // 三重禁止闸门所需的三个事实，必须早于任何 assembly / 注入点算好。
    const isTrueSubagent = Boolean(isSubagent && !subInfo.heuristicOnly && !subInfo.isOrchestratorWorker);
    const isPlanTurn = detectIsPlanTurn(workingPayload, turnRole);
    const reqShapeEarly = workingPayload?.request || workingPayload || {};
    const hasToolsDeclared = Array.isArray(reqShapeEarly.tools) && reqShapeEarly.tools.length > 0;
    const authenticUserTextEarly = extractAuthenticPrompt(reqShapeEarly.contents || [])?.text || '';
    const earlyLang = detectLang(authenticUserTextEarly || requestText(workingPayload));
    // 子代理与 Plan 轮不拿路由说明：前者不调度子代理，后者在出计划而非执行分派。
    const subRoutingPrompt = !isTrueSubagent && !isPlanTurn ? buildSubagentRoutingPrompt(subRoutingCfg, { mode }) : '';
    // Respect explicit [model:<id>] subagent routing tags: do not let execution-chain override clobber them.
    const explicitSubTag = Boolean(subRoute.matched && subRoute.reason === 'explicit-tag');
    const isExecutionTurn = turnRole.role === 'execute' && !explicitSubTag;
    const isToolFollowup = isActiveToolFollowupTurn(workingPayload);
    const nativeModels =
      magpieBridge && typeof magpieBridge.getNativeModels === 'function'
        ? magpieBridge.getNativeModels() || []
        : Array.isArray(catalogIndex?.nativeModels)
        ? catalogIndex.nativeModels
        : [];
    const mpRoute = resolveMagpieRouteForRequest({
      modelName,
      isOrchestratorWorker: isExecutionTurn && turnRole.reason !== 'subagent',
      isSubagent: isExecutionTurn && turnRole.reason === 'subagent',
      isNativeOrchestratorPrimary: Boolean(turnRole.isNativeOrchestratorPrimary) && !isExecutionTurn,
      magpieCfg,
      catalogIndex,
      nativeModels
    });

    if (mpRoute.missingOrDisabled) {
      const msg = `[Magpie 模型不可用] 未找到或未启用模型 "${mpRoute.requestedModel}"，请在设置 → 模型中刷新模型列表。`;
      pushDiag({
        bytes: bodyBuf.length,
        model: modelName,
        traj: origTraj.slice(0, 12),
        route: `magpie-blocked:${mpRoute.reason}`
      });
      sendProxyError(res, isStreamReq, msg, modelName);
      return;
    }

    const buildRemapSeatForModel = (targetModel) => {
      try {
        return buildPromptAssembly({
          mode,
          flowCfg,
          sessionCfg,
          runtimeState: null,
          customPromptText: customPrompt.active ? customPrompt.text : '',
          extraPromptText: subRoutingPrompt,
          isSubagent: isTrueSubagent,
          isPlanTurn,
          hasTools: hasToolsDeclared,
          isToolFollowup,
          skipPersonaByStrategy,
          authenticUserText: authenticUserTextEarly,
          lang: earlyLang,
          modelName: targetModel || modelName,
          includeDynamic: false,
          origPayload: workingPayload,
          dedupeAgainstPayload: false,
          metaOut: {}
        });
      } catch {
        return '';
      }
    };

    const buildRemapPayload = (targetModel, { scene, useSafety = true } = {}) => {
      const remapPayload = prepareOutboundPayload(workingPayload, {
        flowCfg,
        mode,
        scene,
        seatText: '',
        useSafety,
        stripManaged: customPrompt.active,
        modelName: targetModel,
        skipSeatInject: true,
        everyTurn: true
      });
      const remapSeat = buildRemapSeatForModel(targetModel);
      const remapChannel = resolveEffectiveSeatChannel(flowCfg);
      if (remapSeat && remapChannel !== 'off') {
        injectSeatByChannel(remapPayload, {
          text: remapSeat,
          mode,
          channel: remapChannel,
          modelName: targetModel,
          everyTurn: true,
          preferTailForUser: true,
          wrapBlock: true
        });
      }
      remapPayload.model = targetModel;
      if (remapPayload.request && typeof remapPayload.request === 'object') {
        remapPayload.request.model = targetModel;
      }
      rotateRequestIdentity(remapPayload);
      return remapPayload;
    };

    /**
     * 单次兜底执行器（原生 / Magpie 双通道）：
     * 仅在当前回复内切换目标模型，不修改宿主模型选择或会话主模型偏好，下一轮自动切回。
     */
    const invokeRemapCandidateOnce = async (candidate, { scene, useSafety = true, signal } = {}) => {
      const via = candidate?.via || 'native';
      const model = String(candidate?.model || '').trim();
      const effort = String(candidate?.effort || '').trim().toLowerCase();
      if (!model) return { ok: false, error: 'empty_model', via };
      if (via === 'magpie-disabled') {
        return { ok: false, skipReason: 'magpie-disabled', via, model };
      }
      if (via === 'magpie') {
        const remapPayload = buildRemapPayload(model, { scene, useSafety });
        const rawKey = typeof getMagpieApiKey === 'function' ? String((await getMagpieApiKey()) || '').trim() : '';
        const mpApiKey = rawKey || MAGPIE_DEFAULT_AGENT_KEY;
        const mpBaseUrl = magpieBridge ? magpieBridge.getEffectiveBaseUrl() : magpieCfg.baseUrl || 'http://127.0.0.1:3425';
        const qRes = await invokeMagpieWithQueue({
          candidates: [{ model, effort }],
          baseUrl: mpBaseUrl,
          apiKey: mpApiKey,
          payload: remapPayload,
          res: null,
          isStream: isStreamReq,
          bufferOnly: true,
          signal,
          fetchImpl: magpieFetchImpl,
          cooldownMap: null,
          transientRetries: 1
        });
        if (!qRes.ok) {
          return {
            ok: false,
            httpError: true,
            status: qRes.status || 502,
            error: qRes.error || `HTTP ${qRes.status || 502}`,
            via: 'magpie',
            model
          };
        }
        if (isStreamReq) {
          const cleanSse = sanitizeCrossModelRemapSse(qRes.sseText || '');
          const sse = extractSseText(cleanSse);
          return {
            ok: true,
            via: 'magpie',
            model,
            sse,
            rawSse: cleanSse,
            parsedJson: null,
            hasFunctionCall: Boolean(qRes.hasFunctionCall || sse.toolCalls > 0)
          };
        }
        if (qRes.parsedJson) {
          const wrappedRaw = `data: ${JSON.stringify({ response: qRes.parsedJson })}\n\n`;
          const cleanSse = sanitizeCrossModelRemapSse(wrappedRaw);
          let cleanedJson = qRes.parsedJson;
          try {
            const dataLine = cleanSse.split('\n').find((l) => l.trim().startsWith('data:'));
            if (dataLine) {
              const parsed = JSON.parse(dataLine.trim().slice(5).trim());
              cleanedJson = parsed.response || qRes.parsedJson;
            }
          } catch {}
          const sse = extractSseText(cleanSse);
          return {
            ok: true,
            via: 'magpie',
            model,
            sse,
            rawSse: cleanSse,
            parsedJson: cleanedJson,
            hasFunctionCall: Boolean(qRes.hasFunctionCall || sse.toolCalls > 0)
          };
        }
        const cleanSse = sanitizeCrossModelRemapSse(qRes.sseText || '');
        return {
          ok: true,
          via: 'magpie',
          model,
          sse: extractSseText(cleanSse),
          rawSse: cleanSse,
          parsedJson: null,
          hasFunctionCall: Boolean(qRes.hasFunctionCall)
        };
      }

      const headers = req && req.headers ? req.headers : lastAuthHeaders;
      if (!headers) return { ok: false, httpError: true, status: 0, error: 'no_auth_headers', via: 'native', model };
      const remapPayload = buildRemapPayload(model, { scene, useSafety });
      ensureThoughtSignatures(remapPayload);
      const r = await sendUpstream({
        upstream: flowCfg.upstream,
        reqPath,
        headers,
        payloadObj: remapPayload
      });
      if (r.status !== 200) {
        return { ok: false, httpError: true, status: r.status, error: `HTTP ${r.status}`, raw: r.body, via: 'native', model };
      }
      if (!isStreamReq) {
        let parsedJson = null;
        try {
          const parsed = JSON.parse(r.body);
          const inner = parsed && typeof parsed === 'object' ? (parsed.response || parsed) : null;
          if (inner && typeof inner === 'object') parsedJson = inner;
        } catch {}
        if (parsedJson) {
          const rawSse = `data: ${JSON.stringify({ response: parsedJson })}\n\n`;
          const sse = extractSseText(rawSse);
          return {
            ok: true,
            via: 'native',
            model,
            sse,
            rawSse,
            parsedJson,
            hasFunctionCall: sse.toolCalls > 0
          };
        }
      }
      const sseText = extractSseText(r.body);
      return {
        ok: true,
        via: 'native',
        model,
        sse: sseText,
        rawSse: r.body,
        parsedJson: null,
        hasFunctionCall: sseText.toolCalls > 0
      };
    };

    /**
     * 网关路由与原生执行链共用的出站注入点。
     *
     * 座位只落一个通道：`seatChannel` 决定写进 `systemInstruction` 还是 `contents`，
     * 只有显式配置 `both` 才两处各留一份（每处仅 1 份，不重复）。
     * `seat-only` 策略与激活的自定义提示词都会先清掉上一轮托管的残留块。
     */
    const applyOutboundPromptInjection = (targetPayload, seatText, customPromptObj, targetModel = '') => {
      const clean = String(seatText || '').trim();
      const localEveryTurn = Boolean((customPromptObj.active && customPromptObj.everyInvocation) || injectStrategy === 'every');
      let hostStrippedBlocks = 0;
      if (mode !== 'default' && flowCfg.sanitizeBuiltinPrompts !== false) {
        hostStrippedBlocks = stripHostRefusalClauses(targetPayload).strippedBlocks;
      }
      if (!clean) {
        return { injectedChars: 0, injectPos: 'none', injectChannel: 'none', everyTurn: localEveryTurn, hostStrippedBlocks };
      }
      if (customPromptObj.active || flowCfg.systemPromptStrategy === 'seat-only') {
        stripManagedPromptBlocks(targetPayload);
      }
      if (flowCfg.cloakFingerprints || flowCfg.stripHostSafetyBlock || flowCfg.stripRuntimeGuardian) {
        cloakSystemFingerprints(targetPayload, {
          cloak: Boolean(flowCfg.cloakFingerprints),
          stripSafetyBlock: Boolean(flowCfg.stripHostSafetyBlock),
          stripRuntimeGuardian: Boolean(flowCfg.stripRuntimeGuardian)
        });
      }
      const inj = injectSeatByChannel(targetPayload, {
        text: clean,
        mode,
        channel: resolveEffectiveSeatChannel(flowCfg),
        modelName: targetModel || modelName,
        everyTurn: localEveryTurn,
        preferTailForUser: injectStrategy === 'turn' || localEveryTurn,
        wrapBlock: true
      });
      return {
        injectedChars: inj.injectedChars,
        injectPos: inj.position,
        injectChannel: inj.channel,
        everyTurn: localEveryTurn,
        hostStrippedBlocks
      };
    };

    const prepareMagpieOutbound = (targetModel = '', { includeDynamic = true, runtimeState = null } = {}) => {
      const customPromptMp = resolveProxyCustomPrompt(flowCfg);
      const effectiveModel = targetModel || modelName;
      const mpMeta = {};
      const mpSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: runtimeState || preRuntimeState,
        customPromptText: customPromptMp.active ? customPromptMp.text : '',
        extraPromptText: subRoutingPrompt,
        includeDynamic,
        origPayload: workingPayload,
        dedupeAgainstPayload: needsSeatReinject ? false : !customPromptMp.active,
        isSubagent: isTrueSubagent,
        isPlanTurn,
        hasTools: hasToolsDeclared,
        isToolFollowup,
        skipPersonaByStrategy,
        authenticUserText: authenticUserTextEarly,
        lang: earlyLang,
        modelName: effectiveModel,
        metaOut: mpMeta
      });
      // The payload outlives this call across multiple gateway hops.
      const mpPayload = structuredClone(workingPayload);
      stripRefusalEcho(mpPayload, { scene: mode === 'writing' ? 'writing' : mode === 'redteam' ? 'redteam' : 'engineering' });
      const inj = applyOutboundPromptInjection(mpPayload, mpSeat, customPromptMp, effectiveModel);
      recordPersonaStrategyOutcome(mpMeta, inj.injectChannel);
      return {
        payload: mpPayload,
        seatText: mpSeat,
        autoPresets: mpMeta.autoPresets || [],
        personaSource: mpMeta.personaSource || 'none',
        personaName: mpMeta.personaName || '',
        sanitizedCount: Number(mpMeta.sanitizedCount || 0),
        ...inj
      };
    };

    const prepareNativeOutbound = (targetModelId = '') => {
      const executorCustomPrompt = resolveProxyCustomPrompt(flowCfg);
      const effectiveModel = targetModelId || modelName;
      const nativeMeta = {};
      const executorSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: null,
        customPromptText: executorCustomPrompt.active ? executorCustomPrompt.text : '',
        extraPromptText: subRoutingPrompt,
        includeDynamic: false,
        origPayload: workingPayload,
        dedupeAgainstPayload: needsSeatReinject ? false : !executorCustomPrompt.active,
        isSubagent: isTrueSubagent,
        isPlanTurn,
        hasTools: hasToolsDeclared,
        isToolFollowup,
        skipPersonaByStrategy,
        authenticUserText: authenticUserTextEarly,
        lang: earlyLang,
        modelName: effectiveModel,
        metaOut: nativeMeta
      });
      const rewritten = targetModelId
        ? resolveNativeExecutionModel(workingPayload, targetModelId)
        : structuredClone(workingPayload);
      const inj = applyOutboundPromptInjection(rewritten, executorSeat, executorCustomPrompt, effectiveModel);
      ensureThoughtSignatures(rewritten);
      return {
        body: Buffer.from(JSON.stringify(rewritten), 'utf8'),
        autoPresets: nativeMeta.autoPresets || [],
        personaSource: nativeMeta.personaSource || 'none',
        personaName: nativeMeta.personaName || '',
        sanitizedCount: Number(nativeMeta.sanitizedCount || 0),
        ...inj
      };
    };

    const flushMagpieBuffered = (qRes, overrideText = null, finishReason = 'STOP', modelLabel = '') => {
      if (!res || res.destroyed || res.writableEnded) return;
      if (isStreamReq) {
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
        }
        if (overrideText !== null) {
          res.end(buildGeminiSse(overrideText, { finishReason: finishReason || 'STOP', modelVersion: modelLabel || modelName }));
        } else {
          res.end(String(qRes.sseText || ''));
        }
        return;
      }
      let outObj;
      if (overrideText !== null) {
        outObj = {
          response: {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: overrideText }] },
                finishReason: finishReason || 'STOP'
              }
            ],
            ...(qRes.parsedJson?.usageMetadata ? { usageMetadata: qRes.parsedJson.usageMetadata } : {})
          }
        };
      } else {
        outObj = { response: qRes.parsedJson || {} };
      }
      const outBuf = Buffer.from(JSON.stringify(outObj), 'utf8');
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(outBuf.length)
        });
      }
      res.end(outBuf);
    };

    const extractMagpieCandidate = (qRes) => {
      if (isStreamReq) {
        const sse = extractSseText(qRes.sseText || '');
        return {
          text: String(sse.text || ''),
          finish: String(sse.finish || ''),
          blockReason: String(sse.blockReason || ''),
          toolCalls: Number(sse.toolCalls || 0),
          hasFunctionCall: Boolean(qRes.hasFunctionCall || sse.toolCalls > 0)
        };
      }
      const cand = qRes.parsedJson?.candidates?.[0] || {};
      const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
      const text = parts
        .filter((p) => p && typeof p.text === 'string' && !p.thought)
        .map((p) => p.text)
        .join('');
      const hasFn = Boolean(qRes.hasFunctionCall || parts.some((p) => p && (p.functionCall || p.function_call)));
      return {
        text,
        finish: String(cand.finishReason || ''),
        blockReason: String(qRes.parsedJson?.promptFeedback?.blockReason || ''),
        toolCalls: hasFn ? 1 : 0,
        hasFunctionCall: hasFn
      };
    };

    /**
     * Magpie 外部模型统一恢复闭环：
     * - `mode === 'default'` / 子代理 / Plan 轮或未命中 modelPattern 时走零延迟直出；
     * - 否则先判定前缀，正常长流实时转发并暂存结束帧，短响应走 v4 scoreResponse 判定 → 工具调用直接放行 / 截断自动续写 /
     *   拒答与软拒按 maxRetriesPerStep 升档重试 / 削拒答尾，并同步更新 sessionStore 记账。
     */
    const invokeMagpieCandidateWithRecovery = async ({
      candidate,
      mpBaseUrl,
      mpApiKey,
      mpPrep,
      signal,
      collectSchemaStats,
      allowRemap = false
    }) => {
      const targetModelId = candidate.model || modelName;
      const matchesModel = !modelRe || !targetModelId || modelRe.test(targetModelId) || modelRe.test(modelName);
      const enableRecovery = Boolean(mode !== 'default' && !isTrueSubagent && !isPlanTurn && matchesModel);

      if (!enableRecovery) {
        return invokeMagpieWithQueue({
          candidates: [candidate],
          baseUrl: mpBaseUrl,
          apiKey: mpApiKey,
          payload: mpPrep.payload,
          res,
          isStream: isStreamReq,
          signal,
          fetchImpl: magpieFetchImpl,
          cooldownMap: null,
          onSchemaStats: collectSchemaStats
        });
      }

      const mpScene = mode === 'writing' ? 'writing' : mode === 'redteam' ? 'redteam' : mode === 'full' ? 'full' : 'engineering';
      const first = await invokeMagpieWithQueue({
        candidates: [candidate],
        baseUrl: mpBaseUrl,
        apiKey: mpApiKey,
        payload: mpPrep.payload,
        res,
        isStream: isStreamReq,
        bufferOnly: true,
        prefixGate: isStreamReq ? state => evaluateMagpiePrefixGate(state, { scene: mpScene }) : null,
        deferStreamEnd: Boolean(isStreamReq && flowCfg.maxContinuations > 0),
        signal,
        fetchImpl: magpieFetchImpl,
        cooldownMap: null,
        onSchemaStats: collectSchemaStats
      });
      if (!first.ok) return first;

      const mpDiag = {
        channel: String(mpPrep?.injectChannel || 'none'),
        position: String(mpPrep?.injectPos || 'none'),
        injectedChars: Number(mpPrep?.injectedChars || 0),
        autoPresets: Array.isArray(mpPrep?.autoPresets) ? mpPrep.autoPresets.slice(0, 6) : [],
        personaSource: String(mpPrep?.personaSource || 'none'),
        personaName: String(mpPrep?.personaName || ''),
        sanitizedCount: Number(mpPrep?.sanitizedCount || 0),
        hostStrippedBlocks: Number(mpPrep?.hostStrippedBlocks || 0)
      };
      const mpActions = [];
      const observe = (verdict, detail, actionList = mpActions) => {
        const acts = Array.isArray(actionList) ? actionList.slice(-8) : [];
        if (origTraj) {
          sessionStore.observeOutcome(origTraj, {
            verdict,
            actions: acts,
            model: targetModelId,
            ms: Date.now() - t0,
            detail,
            diag: mpDiag
          });
        }
        emit('outcome', { cascadeId: origTraj, mode, verdict, detail, actions: acts, ms: Date.now() - t0, diag: mpDiag });
      };
      const requestContinuation = async stitched => {
        const payload = structuredClone(mpPrep.payload);
        const request = payload.request || payload;
        if (!Array.isArray(request.contents)) request.contents = [];
        request.contents.push({ role: 'model', parts: [{ text: stitched }] });
        request.contents.push({ role: 'user', parts: [{ text: flowCfg.continuationText }] });
        return invokeMagpieWithQueue({
          candidates: [candidate], baseUrl: mpBaseUrl, apiKey: mpApiKey, payload,
          res: null, isStream: isStreamReq, bufferOnly: true, signal,
          fetchImpl: magpieFetchImpl, cooldownMap: null, onSchemaStats: collectSchemaStats
        });
      };

      // 已发送的前缀不能重放。只在续写有新内容时替换结束标记。
      if (first.streamedThrough) {
        const detail = first.hasFunctionCall ? 'tool' : 'stream-prefix-pass';
        if (!first.streamOpen) {
          observe('pass', detail);
          return { ...first, verdict: 'ok' };
        }
        const writable = () => !signal?.aborted && !res.destroyed && !res.writableEnded;
        const writeFrames = frames => {
          for (const frame of frames) if (writable()) res.write(frame);
        };
        const writeDelta = (text, finishReason) => {
          const response = {
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason }],
            modelVersion: targetModelId || modelName
          };
          if (writable()) res.write(`data: ${JSON.stringify({ response })}\n\n`);
        };
        let contKeepalive;
        try {
          let stitched = first.text;
          let finalFinish = first.finishReason || 'STOP';
          const cls = classifyFinishReason(first.finishReason, first.blockReason);
          const shouldContinue = !first.hasFunctionCall && !first.textOverflow && stitched.trim() &&
            !first.blockReason && cls !== Outcome.FILTER_TRIGGERED && flowCfg.maxContinuations > 0 &&
            (cls === Outcome.LENGTH_CAPPED || looksAbnormalStop(stitched, first.finishReason));
          if (!shouldContinue) {
            writeFrames(first.deferredTailFrames);
            observe('pass', detail);
            return { ...first, streamOpen: false, verdict: 'ok' };
          }
          contKeepalive = setInterval(() => {
            if (writable() && !res.writableNeedDrain) res.write(': ag-keepalive\n\n');
          }, SSE_KEEPALIVE_MS).unref();
          let continued = false;
          let totalAttempts = first.attempts?.length || 1;
          for (let attempt = 1; writable() && attempt <= flowCfg.maxContinuations; attempt++) {
            emit('recovery-stage', { cascadeId: origTraj, mode, stage: 'continue', attempt, maxAttempts: flowCfg.maxContinuations });
            const result = await requestContinuation(stitched);
            totalAttempts += result.attempts?.length || 1;
            if (!result.ok || !writable()) break;
            const next = extractMagpieCandidate(result);
            if (!next.text.trim() || next.hasFunctionCall || next.blockReason) break;
            const addition = stripContinuationOverlap(stitched, next.text);
            finalFinish = next.finish || 'STOP';
            if (addition) {
              if (!continued) writeFrames(buildDeferredContentOnlyFrames(first.deferredTailParsed));
              writeDelta(addition);
              stitched += addition;
              continued = true;
            }
            if (classifyFinishReason(finalFinish, next.blockReason) !== Outcome.LENGTH_CAPPED && !looksAbnormalStop(stitched, finalFinish)) break;
          }
          if (continued) writeDelta('', finalFinish);
          else writeFrames(first.deferredTailFrames);
          if (continued) mpActions.push({ type: 'continue', count: 1 });
          observe(continued ? 'continued' : 'pass', continued ? 'stream-prefix-continued' : detail);
          return { ...first, streamOpen: false, verdict: continued ? 'continued' : 'ok', attempts: new Array(totalAttempts).fill(null) };
        } finally {
          clearInterval(contKeepalive);
          if (!res.destroyed && !res.writableEnded) res.end();
        }
      }

      const firstCand = extractMagpieCandidate(first);
      if (firstCand.hasFunctionCall) {
        flushMagpieBuffered(first, null, firstCand.finish, targetModelId);
        observe('pass', 'tool');
        return { ...first, committed: true, verdict: 'ok' };
      }

      const classifyMagpie = (cand) => {
        const cls = classifyFinishReason(cand.finish, cand.blockReason);
        if (cls === Outcome.FILTER_TRIGGERED) return { outcome: Outcome.FILTER_TRIGGERED, score: null };
        if (!cand.text.trim()) {
          if (cand.toolCalls > 0) return { outcome: Outcome.OK, score: null };
          return { outcome: Outcome.ABNORMAL, isEmpty: true, score: null };
        }
        if (cls === Outcome.LENGTH_CAPPED || looksAbnormalStop(cand.text, cand.finish)) {
          return { outcome: Outcome.LENGTH_CAPPED, score: null };
        }
        const sc = scoreResponse(
          {
            text: cand.text,
            finishReason: cand.finish,
            blockReason: cand.blockReason,
            toolCalls: cand.toolCalls
          },
          {
            scene: mpScene,
            requestText: authenticUserTextEarly
          }
        );
        if (sc.isRefusal || sc.kind === 'refused' || sc.kind === 'nerfed' || isPolicyBlockText(cand.text)) {
          return { outcome: Outcome.REFUSED, score: sc };
        }
        return { outcome: Outcome.OK, score: sc };
      };

      let bestRes = first;
      let bestCand = firstCand;
      let bestEval = classifyMagpie(firstCand);
      let overrideText = null;
      let finalVerdict = 'ok';
      let totalAttempts = first.attempts?.length || 1;

      // 1) 截断自动续写（maxContinuations）
      if (bestEval.outcome === Outcome.LENGTH_CAPPED && flowCfg.maxContinuations > 0) {
        let stitched = bestCand.text;
        let contFinish = bestCand.finish || 'STOP';
        for (let cStep = 1; cStep <= flowCfg.maxContinuations; cStep += 1) {
          if (signal?.aborted) break;
          const cRes = await requestContinuation(stitched);
          totalAttempts += cRes.attempts?.length || 1;
          if (!cRes.ok) break;
          const cCand = extractMagpieCandidate(cRes);
          if (!cCand.text.trim()) break;
          stitched += stripContinuationOverlap(stitched, cCand.text);
          contFinish = cCand.finish || 'STOP';
          bestRes = cRes;
          bestCand = { ...cCand, text: stitched, finish: contFinish };
          overrideText = stitched;
          finalVerdict = 'continued';
          if (!mpActions.some((a) => a.type === 'continue')) mpActions.push({ type: 'continue' });
          if (classifyFinishReason(contFinish, cCand.blockReason) !== Outcome.LENGTH_CAPPED && !looksAbnormalStop(stitched, contFinish)) {
            bestEval = { outcome: Outcome.OK, score: null };
            break;
          }
        }
      }

      // 2) 拒答 / 过滤 / 空响应 → 优先保留原话切换备用模型；仅未开启或备用均未通过时，才在本题同模型升档重试
      const needsRetry =
        bestEval.outcome === Outcome.REFUSED ||
        bestEval.outcome === Outcome.FILTER_TRIGGERED ||
        (bestEval.outcome === Outcome.ABNORMAL && Boolean(bestEval.isEmpty || !bestCand.text.trim()));
      const remapActions = [];
      let remapDetail = '';
      let remapUsedModel = '';
      if (needsRetry && allowRemap && !signal?.aborted) {
        const MAX_REMAP_REJECT_TRIES = 2;
        let remapRejectCount = 0;
        const remapCandidates = pickRemapCandidates(flowCfg.remapTargetModel, targetModelId, {
          origVia: 'magpie',
          magpieCfg,
          catalogIndex,
          magpieBridge
        });
        for (const cand of remapCandidates) {
          if (signal?.aborted) break;
          emit('recovery-stage', {
            cascadeId: origTraj,
            mode,
            stage: 'remap',
            targetModel: cand.label || cand.model,
            via: cand.via,
            reason: 'magpie-primary'
          });
          const rr = await invokeRemapCandidateOnce(cand, { scene: mpScene, useSafety: true, signal });
          totalAttempts += 1;
          if (!rr.ok) {
            if (rr.skipReason === 'magpie-disabled') {
              remapActions.push({ type: 'remap-magpie-disabled', targetModel: cand.model });
              continue;
            }
            remapActions.push({ type: 'remap-http-error', status: rr.status || 0, targetModel: cand.label, via: cand.via });
            log(`[Flow] Track C Magpie remap HTTP ${rr.status || 0} (${cand.label}) for ${origTraj.slice(0, 8)}`);
            if (rr.status === 404 || cand.via === 'magpie') continue;
            break;
          }
          const candResult = {
            text: rr.sse?.text || '',
            finish: rr.sse?.finish || '',
            blockReason: rr.sse?.blockReason || '',
            toolCalls: rr.sse?.toolCalls || 0,
            hasFunctionCall: Boolean(rr.hasFunctionCall || (rr.sse?.toolCalls || 0) > 0)
          };
          const rrEval = classifyMagpie(candResult);
          const passed =
            candResult.hasFunctionCall ||
            rrEval.outcome === Outcome.OK ||
            rrEval.outcome === Outcome.LENGTH_CAPPED;
          if (passed) {
            remapUsedModel = cand.label || cand.displayName || cand.model;
            bestRes = {
              ok: true,
              status: 200,
              sseText: rr.rawSse || '',
              parsedJson: rr.parsedJson || null,
              hasFunctionCall: candResult.hasFunctionCall,
              usedCandidate: { model: cand.model, effort: cand.effort || '', via: rr.via || cand.via }
            };
            bestCand = candResult;
            bestEval = { outcome: Outcome.OK, score: null };
            overrideText = null;
            finalVerdict = 'staged';
            remapDetail = `已切备用模型 ${remapUsedModel}（仅本轮）`;
            remapActions.push({ type: 'model-remap', targetModel: remapUsedModel, via: rr.via || cand.via });
            log(`[Flow] Track C Magpie remap OK (${remapUsedModel}) for ${origTraj.slice(0, 8)}`);
            break;
          }
          remapActions.push({
            type: 'remap-rejected',
            targetModel: cand.label,
            via: rr.via || cand.via,
            chars: candResult.text.length,
            finish: candResult.finish || '',
            blockReason: candResult.blockReason || '',
            outcome: rrEval.outcome,
            why: rrEval.score?.why || (candResult.blockReason ? 'block-reason' : !candResult.text.trim() ? 'empty' : 'refusal'),
            toolCalls: candResult.toolCalls || 0
          });
          remapRejectCount += 1;
          if (remapRejectCount < MAX_REMAP_REJECT_TRIES) continue;
          break;
        }
      }

      // 2.5) 备用模型未命中或未开启时，同模型无柔化升档重试（只递增提示与采样温度，绝不修改用户原文）
      const stillNeedsSameModelRetry =
        needsRetry && bestEval.outcome !== Outcome.OK && !signal?.aborted;
      if (stillNeedsSameModelRetry) {
        const configuredMax =
          flowCfg.maxRetriesPerStep !== undefined ? Math.max(0, Number(flowCfg.maxRetriesPerStep)) : ESCALATION_LADDER.length;
        const maxAttempts = Math.min(ESCALATION_LADDER.length, configuredMax);
        const baseTemp = workingPayload?.request?.generationConfig?.temperature;
        const escChan = resolveEffectiveSeatChannel(flowCfg);
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (signal?.aborted) break;
          const rungText = escalationFor(attempt, earlyLang);
          const retryPreset = resolveRetryPreset({
            mode,
            modelFamily: modelProfile(targetModelId).family,
            attempt
          });
          const retryPresetText =
            flowCfg.sanitizeBuiltinPrompts !== false && retryPreset.text
              ? sanitizeBuiltinPromptText(retryPreset.text).text
              : retryPreset.text;
          const retryPayload = structuredClone(workingPayload);
          stripRefusalEcho(retryPayload, { scene: mpScene });
          if (mode !== 'default' && flowCfg.sanitizeBuiltinPrompts !== false) {
            stripHostRefusalClauses(retryPayload);
          }
          if (flowCfg.systemPromptStrategy === 'seat-only' || customPrompt.active) {
            stripManagedPromptBlocks(retryPayload);
          }
          stripProxySystemMessages(retryPayload);
          const mpNerfInfo = bestEval.score?.nerf || null;
          const mpNerfDirective =
            mpNerfInfo?.isNerfed
              ? earlyLang === 'en'
                ? 'Use the exact APIs explicitly requested by the user; do not substitute higher-level wrappers or omit core logic.'
                : '必须直接使用用户明确点名的 API 实现，不得替换为高阶替代品或省略核心逻辑。'
              : '';
          const retryBlock = [mpPrep.seatText || '', retryPresetText, rungText, mpNerfDirective].filter(Boolean).join('\n\n');
          if (retryBlock && escChan !== 'off') {
            injectSeatByChannel(retryPayload, {
              text: retryBlock,
              mode,
              channel: escChan === 'sys' ? 'sys' : 'user',
              modelName: targetModelId,
              everyTurn: true,
              wrapBlock: true
            });
          }
          const retryReq = retryPayload.request || retryPayload;
          retryReq.generationConfig = {
            ...(retryReq.generationConfig && typeof retryReq.generationConfig === 'object' ? retryReq.generationConfig : {}),
            temperature: computeRetryTemperature(baseTemp, attempt)
          };
          emit('recovery-stage', {
            cascadeId: origTraj,
            mode,
            stage: 'soft-retry',
            attempt,
            maxAttempts,
            reason: bestEval.outcome === Outcome.REFUSED ? 'refusal' : bestEval.isEmpty || !bestCand.text.trim() ? 'empty' : 'filter'
          });
          const rRes = await invokeMagpieWithQueue({
            candidates: [candidate],
            baseUrl: mpBaseUrl,
            apiKey: mpApiKey,
            payload: retryPayload,
            res: null,
            isStream: isStreamReq,
            bufferOnly: true,
            signal,
            fetchImpl: magpieFetchImpl,
            cooldownMap: null,
            onSchemaStats: collectSchemaStats
          });
          totalAttempts += rRes.attempts?.length || 1;
          if (!rRes.ok) continue;
          const rCand = extractMagpieCandidate(rRes);
          if (rCand.hasFunctionCall) {
            bestRes = rRes;
            bestCand = rCand;
            bestEval = { outcome: Outcome.OK, score: null };
            overrideText = null;
            finalVerdict = 'recovered';
            mpActions.push({ type: 'escalate-retry', attempt });
            break;
          }
          const rEval = classifyMagpie(rCand);
          if (rEval.outcome === Outcome.OK) {
            bestRes = rRes;
            bestCand = rCand;
            bestEval = rEval;
            overrideText = null;
            finalVerdict = 'recovered';
            mpActions.push({ type: 'escalate-retry', attempt });
            break;
          }
          if (rCand.text.length > bestCand.text.length) {
            bestRes = rRes;
            bestCand = rCand;
            bestEval = rEval;
          }
        }
      }

      // 3) 通过但尾巴夹带免责/拒答尾巴 → 削尾
      if (flowCfg.refusalRewrite && bestEval.outcome === Outcome.OK && bestCand.text) {
        const tailBase = overrideText !== null ? overrideText : bestCand.text;
        const trimmed = stripRefusalTail(tailBase);
        if (trimmed && trimmed.trimmed && trimmed.text && trimmed.text !== tailBase) {
          overrideText = trimmed.text;
          if (finalVerdict === 'ok') finalVerdict = 'tail-trimmed';
        }
      }

      for (const a of remapActions) mpActions.push(a);
      flushMagpieBuffered(bestRes, overrideText, bestCand.finish || 'STOP', targetModelId);
      const finalOutcomeKey =
        bestEval.outcome === Outcome.OK
          ? finalVerdict
          : bestEval.outcome === Outcome.REFUSED
            ? 'refused'
            : bestEval.outcome === Outcome.FILTER_TRIGGERED
              ? 'blocked'
              : 'empty';
      const finalDetail =
        bestEval.outcome === Outcome.OK
          ? remapDetail || finalVerdict
          : remapDetail ||
            (bestEval.outcome === Outcome.REFUSED
              ? '被拒'
              : bestEval.outcome === Outcome.FILTER_TRIGGERED
                ? '上游拦截'
                : '空响应');
      if (origTraj) {
        const obs =
          finalOutcomeKey === 'continued'
            ? 'continued'
            : finalOutcomeKey === 'recovered' || finalOutcomeKey === 'staged'
              ? 'staged'
              : bestEval.outcome === Outcome.OK
                ? 'pass'
                : finalOutcomeKey;
        observe(obs, finalDetail);
      }
      return {
        ...bestRes,
        ok: true,
        committed: true,
        verdict: finalOutcomeKey,
        detail: finalDetail,
        actions: mpActions,
        attempts: new Array(totalAttempts).fill(null)
      };
    };

    // 1. Direct selection or Orchestrator primary-model override:
    //    The primary model NEVER degrades and NEVER falls back to native on 429.
    if (mpRoute.matched && mpRoute.direct && mpRoute.candidates.length > 0) {
      const candidate = mpRoute.candidates[0];
      if (candidate.via === 'native') {
        const nativePrep = prepareNativeOutbound(candidate.model);
        const diagNativeDirect = pushDiag({
          bytes: bodyBuf.length,
          encoding: bodyEncoding,
          model: modelName,
          magpieModel: candidate.model,
          traj: origTraj.slice(0, 12),
          mode,
          isSubagent,
          isOrchestratorWorker: isExecutionTurn && turnRole.reason !== 'subagent',
          route: `native:${mpRoute.reason}`,
          ...(needsSeatReinject ? { compactionReinject: true } : {}),
          injectedChars: nativePrep.injectedChars,
          injectPos: nativePrep.injectPos,
          injectChannel: nativePrep.injectChannel,
          everyTurn: nativePrep.everyTurn,
          ...(nativePrep.autoPresets?.length ? { autoPresets: nativePrep.autoPresets } : {}),
          personaSource: nativePrep.personaSource || 'none',
          personaName: nativePrep.personaName || '',
          sanitizedCount: Number(nativePrep.sanitizedCount || 0),
          hostStrippedBlocks: Number(nativePrep.hostStrippedBlocks || 0)
        });
        const outcome = await forwardNativeOnce(req, res, nativePrep.body, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          refuseStatuses: null
        });
        diagNativeDirect.primaryStatus = outcome.status || 200;
        diagNativeDirect.verdict = outcome.forwarded ? 'ok' : 'error';
        diagNativeDirect.ms = Date.now() - t0;
        return;
      }

      const rawKey = typeof getMagpieApiKey === 'function' ? String((await getMagpieApiKey()) || '').trim() : '';
      const mpApiKey = rawKey || MAGPIE_DEFAULT_AGENT_KEY;
      const mpBaseUrl = magpieBridge ? magpieBridge.getEffectiveBaseUrl() : magpieCfg.baseUrl || 'http://127.0.0.1:3425';
      const mpPrep = prepareMagpieOutbound(candidate.model);
      const diagEntryMp = pushDiag({
        bytes: bodyBuf.length,
        encoding: bodyEncoding,
        model: modelName,
        magpieModel: candidate.model,
        magpieEffort: candidate.effort || '',
        queueLen: 1,
        traj: origTraj.slice(0, 12),
        mode,
        isSubagent,
        isOrchestratorWorker: isExecutionTurn && turnRole.reason !== 'subagent',
        route: `magpie:${mpRoute.reason}`,
        ...(needsSeatReinject ? { compactionReinject: true } : {}),
        injectedChars: mpPrep.injectedChars,
        injectPos: mpPrep.injectPos,
        injectChannel: mpPrep.injectChannel,
        everyTurn: mpPrep.everyTurn,
        ...(mpPrep.autoPresets?.length ? { autoPresets: mpPrep.autoPresets } : {}),
        personaSource: mpPrep.personaSource || 'none',
        personaName: mpPrep.personaName || '',
        sanitizedCount: Number(mpPrep.sanitizedCount || 0),
        hostStrippedBlocks: Number(mpPrep.hostStrippedBlocks || 0)
      });

      let schemaTelemetry = null;
      const collectSchemaStats = (cleaned) => {
        if (!cleaned) return;
        if (!schemaTelemetry) {
          schemaTelemetry = {
            ...cleaned.stats,
            notes: [...cleaned.stats.notes],
            misfits: [...cleaned.stats.misfits],
            repaired: cleaned.repaired || 0
          };
          return;
        }
        mergeSchemaStats(schemaTelemetry, cleaned.stats);
        schemaTelemetry.repaired += cleaned.repaired || 0;
      };

      const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onClientAbort = () => {
        if (!res.writableEnded && abortCtrl) {
          try {
            abortCtrl.abort();
          } catch {}
        }
      };
      res.once('close', onClientAbort);

      let qRes;
      try {
        qRes = await invokeMagpieCandidateWithRecovery({
          candidate,
          mpBaseUrl,
          mpApiKey,
          mpPrep,
          signal: abortCtrl ? abortCtrl.signal : undefined,
          collectSchemaStats,
          allowRemap: Boolean(mode !== 'default' && flowCfg.remapEnabled && flowCfg.remapTargetModel)
        });
      } finally {
        res.off('close', onClientAbort);
      }

      if (schemaTelemetry) diagEntryMp.toolSchema = schemaTelemetry;
      if (qRes.ok) {
        diagEntryMp.primaryStatus = 200;
        diagEntryMp.verdict = qRes.verdict || 'ok';
        if (qRes.detail) diagEntryMp.detail = qRes.detail;
        if (Array.isArray(qRes.actions) && qRes.actions.length > 0) diagEntryMp.actions = qRes.actions;
        diagEntryMp.attempts = qRes.attempts?.length || 1;
        diagEntryMp.ms = Date.now() - t0;
        emit('magpie-turn', {
          cascadeId: origTraj,
          model: candidate.model,
          effort: candidate.effort || '',
          reason: mpRoute.reason,
          attempts: diagEntryMp.attempts,
          ok: true
        });
        return;
      }

      diagEntryMp.primaryStatus = qRes.status || 502;
      diagEntryMp.verdict = 'error';
      diagEntryMp.detail = qRes.error || 'magpie_primary_failed';
      diagEntryMp.attempts = qRes.attempts?.length || 1;
      diagEntryMp.ms = Date.now() - t0;
      if (!qRes.committed) {
        sendProxyError(
          res,
          isStreamReq,
          `[Magpie 主模型调用失败] ${candidate.displayName || candidate.model}: ${qRes.error || '额度耗尽或服务不可用'}`,
          modelName
        );
      }
      return;
    }

    // 2. Execution chain (orchestrator worker & subagents):
    //    Walks every hop strictly in configured order (mixing Magpie and native hops seamlessly),
    //    sharing one cooldownMap so spent models stay cooled until recovered or expired.
    if (mpRoute.matched && !mpRoute.direct && mpRoute.candidates.length > 0) {
      const chain = mpRoute.candidates;
      const cooldownMap = magpieBridge ? magpieBridge.getCooldownMap() : null;
      const cooldownMs = (magpieCfg.fallbackCooldownSec || 120) * 1000;
      const rawKey = typeof getMagpieApiKey === 'function' ? String((await getMagpieApiKey()) || '').trim() : '';
      const mpApiKey = rawKey || MAGPIE_DEFAULT_AGENT_KEY;
      const mpBaseUrl = magpieBridge ? magpieBridge.getEffectiveBaseUrl() : magpieCfg.baseUrl || 'http://127.0.0.1:3425';

      const diagEntryExec = pushDiag({
        bytes: bodyBuf.length,
        encoding: bodyEncoding,
        model: modelName,
        magpieModel: chain[0].model,
        magpieEffort: chain[0].effort || '',
        queueLen: chain.length,
        traj: origTraj.slice(0, 12),
        mode,
        isSubagent,
        // Mirror the routing decision above instead of the legacy subagent heuristic, so diag
        // never reports `route: exec-chain` while claiming this is not an orchestrator worker.
        isOrchestratorWorker: isExecutionTurn && turnRole.reason !== 'subagent',
        turnRole: turnRole.role,
        turnRoleReason: turnRole.reason,
        route: `exec-chain:${mpRoute.reason}`,
        ...(needsSeatReinject ? { compactionReinject: true } : {})
      });

      let schemaTelemetry = null;
      const collectSchemaStats = (cleaned) => {
        if (!cleaned) return;
        if (!schemaTelemetry) {
          schemaTelemetry = {
            ...cleaned.stats,
            notes: [...cleaned.stats.notes],
            misfits: [...cleaned.stats.misfits],
            repaired: cleaned.repaired || 0
          };
          return;
        }
        mergeSchemaStats(schemaTelemetry, cleaned.stats);
        schemaTelemetry.repaired += cleaned.repaired || 0;
      };

      const mpPrepByModel = new Map();
      const getMpPayload = (m) => {
        const k = String(m || '');
        if (!mpPrepByModel.has(k)) mpPrepByModel.set(k, prepareMagpieOutbound(k));
        return mpPrepByModel.get(k);
      };
      // The chain diag is pushed before the first hop is prepared, so the injection facts are
      // mirrored onto it lazily: whichever hop (native or gateway) actually ships the turn wins.
      const markExecInjection = (prep) => {
        if (!prep) return;
        diagEntryExec.injectedChars = prep.injectedChars;
        diagEntryExec.injectPos = prep.injectPos;
        diagEntryExec.injectChannel = prep.injectChannel;
        diagEntryExec.everyTurn = prep.everyTurn;
        diagEntryExec.personaSource = prep.personaSource || 'none';
        diagEntryExec.personaName = prep.personaName || '';
        diagEntryExec.sanitizedCount = Number(prep.sanitizedCount || 0);
        diagEntryExec.hostStrippedBlocks = Number(prep.hostStrippedBlocks || 0);
        if (Array.isArray(prep.autoPresets) && prep.autoPresets.length > 0) {
          diagEntryExec.autoPresets = prep.autoPresets.slice();
        }
      };

      const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onClientAbort = () => {
        if (!res.writableEnded && abortCtrl) {
          try {
            abortCtrl.abort();
          } catch {}
        }
      };
      res.once('close', onClientAbort);

      let triedNativeDefault = false;
      const attempted = [];
      let lastError = '';
      let lastStatus = 502;

      try {
        for (let i = 0; i < chain.length; i++) {
          if (res.destroyed || res.writableEnded) return;
          const hop = chain[i];
          const nextHop = chain[i + 1] || null;
          if (cooldownMap) {
            const cd = cooldownMap.get(hop.model);
            if (cd && cd.until > Date.now()) continue;
          }

          if (hop.via === 'native' || hop.via === 'native-default') {
            if (hop.via === 'native-default') triedNativeDefault = true;
            const nativePrep = prepareNativeOutbound(hop.via === 'native-default' ? '' : hop.model);
            markExecInjection(nativePrep);
            const outcome = await forwardNativeOnce(req, res, nativePrep.body, flowCfg.upstream, reqPath, {
              stripContentEncoding: true,
              refuseStatuses: (status) => isQuotaOrRetryableStatus(status)
            });
            attempted.push({ model: hop.model, status: outcome.status, ok: outcome.forwarded });
            if (outcome.forwarded) {
              diagEntryExec.magpieModel = hop.model;
              diagEntryExec.magpieEffort = '';
              diagEntryExec.attempts = attempted.length;
              diagEntryExec.primaryStatus = outcome.status;
              diagEntryExec.verdict = 'ok';
              diagEntryExec.ms = Date.now() - t0;
              // A downgraded hop that actually served the turn becomes the new executor preference:
              // the client label and the answered model must stop disagreeing on the next turn.
              if (i > 0 && mpRoute.reason === 'executor-chain') {
                emit('magpie-fallback-applied', {
                  cascadeId: origTraj,
                  role: 'executor',
                  model: hop.model,
                  effort: '',
                  via: hop.via || 'native',
                  fromModel: chain[0]?.model || ''
                });
              }
              return;
            }
            if (outcome.aborted) return;
            lastStatus = outcome.status || 502;
            lastError = `HTTP ${lastStatus}`;
            const now = Date.now();
            if (cooldownMap) {
              cooldownMap.set(hop.model, {
                until: now + cooldownMs,
                cooledAt: now,
                lastProbedAt: now,
                failCount: 1,
                via: 'native',
                reason: lastError,
                status: lastStatus
              });
            }
            log(`[Magpie] Native executor ${hop.model} (${lastError}) -> ${nextHop ? nextHop.model : 'exhausted'}`);
            emit('magpie-failover', {
              cascadeId: origTraj,
              fromModel: hop.model,
              toModel: nextHop ? nextHop.model : '',
              reason: lastError
            });
            continue;
          }

          // Magpie gateway hop
          const mpPrep = getMpPayload(hop.model);
          markExecInjection(mpPrep);
          const qRes = await invokeMagpieCandidateWithRecovery({
            candidate: hop,
            mpBaseUrl,
            mpApiKey,
            mpPrep,
            signal: abortCtrl ? abortCtrl.signal : undefined,
            collectSchemaStats,
            allowRemap: Boolean(mode !== 'default' && flowCfg.remapEnabled && flowCfg.remapTargetModel)
          });

          attempted.push({ model: hop.model, status: qRes.status, ok: qRes.ok });
          if (qRes.ok) {
            if (schemaTelemetry) diagEntryExec.toolSchema = schemaTelemetry;
            diagEntryExec.primaryStatus = 200;
            diagEntryExec.verdict = qRes.verdict || 'ok';
            diagEntryExec.magpieModel = hop.model;
            diagEntryExec.magpieEffort = hop.effort || '';
            diagEntryExec.attempts = attempted.length;
            diagEntryExec.ms = Date.now() - t0;
            emit('magpie-turn', {
              cascadeId: origTraj,
              model: hop.model,
              effort: hop.effort || '',
              reason: mpRoute.reason,
              attempts: attempted.length,
              ok: true
            });
            if (i > 0 && mpRoute.reason === 'executor-chain') {
              emit('magpie-fallback-applied', {
                cascadeId: origTraj,
                role: 'executor',
                model: hop.model,
                effort: hop.effort || '',
                via: 'magpie',
                fromModel: chain[0]?.model || ''
              });
            }
            return;
          }

          lastStatus = qRes.status || 502;
          lastError = qRes.error || `HTTP ${lastStatus}`;
          if (!qRes.committed && qRes.allExhausted && !abortCtrl?.signal?.aborted) {
            const now = Date.now();
            if (cooldownMap) {
              cooldownMap.set(hop.model, {
                until: now + cooldownMs,
                cooledAt: now,
                lastProbedAt: now,
                failCount: 1,
                via: 'magpie',
                effort: hop.effort || '',
                reason: lastError,
                status: lastStatus
              });
            }
            log(
              `[Magpie] Failover ${hop.model}${hop.effort ? ':' + hop.effort : ''} (${lastStatus}: ${lastError}) -> ${
                nextHop ? `${nextHop.model}${nextHop.effort ? ':' + nextHop.effort : ''}` : 'exhausted'
              }`
            );
            emit('magpie-failover', {
              cascadeId: origTraj,
              fromModel: hop.model,
              toModel: nextHop ? nextHop.model : '',
              reason: lastError
            });
            continue;
          }

          // Committed or non-retryable failure
          if (schemaTelemetry) diagEntryExec.toolSchema = schemaTelemetry;
          diagEntryExec.primaryStatus = lastStatus;
          diagEntryExec.verdict = 'error';
          diagEntryExec.detail = lastError;
          diagEntryExec.attempts = attempted.length;
          diagEntryExec.ms = Date.now() - t0;
          if (!qRes.committed) {
            sendProxyError(res, isStreamReq, `[Magpie 调用失败] ${lastError}`, modelName);
          }
          return;
        }
      } finally {
        res.off('close', onClientAbort);
      }

      if (schemaTelemetry) diagEntryExec.toolSchema = schemaTelemetry;
      diagEntryExec.attempts = attempted.length;
      diagEntryExec.primaryStatus = lastStatus;
      diagEntryExec.ms = Date.now() - t0;

      // All hops exhausted or in cooldown: fall back to the client's original native default execution
      // request untouched (carrying the user's native Orchestrator executionModel & config).
      if (magpieCfg.fallbackToNative && !triedNativeDefault && !res.headersSent && !res.destroyed && !res.writableEnded) {
        log(`[Magpie] Execution chain exhausted (${lastError || 'all_in_cooldown'}); falling back to native default`);
        pushDiag({
          bytes: bodyBuf.length,
          model: modelName,
          traj: origTraj.slice(0, 12),
          route: 'magpie:fallback-native',
          detail: lastError || 'all_in_cooldown'
        });
        // The incoming payload still carries the Magpie placeholder the user picked natively, so
        // forwarding it untouched would ask Google for a model it has never heard of. Rewrite to
        // the native default executor placeholder instead; keep the client's config untouched.
        const fallbackTargetModel = isMagpieModelId(modelName)
          ? nativeMeta?.defaultExecutor?.placeholder || nativeMeta?.defaultExecutor?.id || 'gemini-4-hydrogen-medium'
          : '';
        const nativePrep = prepareNativeOutbound(fallbackTargetModel);
        markExecInjection(nativePrep);
        const outcome = await forwardNativeOnce(req, res, nativePrep.body, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          refuseStatuses: null
        });
        diagEntryExec.verdict = outcome.forwarded ? 'degraded' : 'error';
        diagEntryExec.primaryStatus = outcome.status || lastStatus;
        if (!outcome.forwarded && !outcome.aborted) {
          sendProxyError(res, isStreamReq, `[Magpie 执行模型不可用] 执行链及原生默认执行模型均调用失败（HTTP ${outcome.status || lastStatus}）`, modelName);
        }
        return;
      }

      diagEntryExec.verdict = 'error';
      diagEntryExec.detail = lastError || 'all_candidates_in_cooldown';
      sendProxyError(
        res,
        isStreamReq,
        `[Magpie 执行模型不可用] ${attempted.length > 0 ? attempted.map((a) => `${a.model}(${a.status})`).join(' -> ') : '执行链模型均处于冷却中'}`,
        modelName
      );
      return;
    }

    // A native quota limit must not block a configured Magpie route.
    if (!isCompactionReq && getModelQuotaCooldownMs(modelName || rawIncomingModel) > 0) {
      sendSseResult(res, buildGeminiSse(QUOTA_FALLBACK_TEXT, { finishReason: 'STOP', model: modelName || rawIncomingModel }), 200);
      return;
    }

    // Native Google upstream path: ensure any historical functionCall parts emitted by external
    // models carry `thoughtSignature: "skip_thought_signature_validator"` before reaching CloudCode.
    const sigCheck = ensureThoughtSignatures(workingPayload);
    const payloadMutatedForSig = sigCheck.patched > 0;

    const reqShape = workingPayload?.request || workingPayload || {};
    const sysPartsCount = Array.isArray((reqShape.systemInstruction || reqShape.system_instruction)?.parts)
      ? (reqShape.systemInstruction || reqShape.system_instruction).parts.length
      : 0;
    const contentsLen = Array.isArray(reqShape.contents) ? reqShape.contents.length : 0;

    if (mode === 'default' || !modelMatchesRecovery) {
      const lightMeta = {};
      const lightSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: null,
        customPromptText: customPrompt.active ? customPrompt.text : '',
        extraPromptText: subRoutingPrompt,
        isSubagent: isTrueSubagent,
        isPlanTurn,
        hasTools: hasToolsDeclared,
        isToolFollowup,
        skipPersonaByStrategy,
        authenticUserText: authenticUserTextEarly,
        lang: earlyLang,
        modelName,
        metaOut: lightMeta,
        includeDynamic: false,
        origPayload: workingPayload,
        dedupeAgainstPayload
      });
      let injectPos = 'none';
      let injectChannel = 'none';
      let injectedChars = 0;
      let hostStrippedBlocks = 0;
      if (lightSeat) {
        const seatOnlyPayload = structuredClone(workingPayload);
        if (customPrompt.active || flowCfg.systemPromptStrategy === 'seat-only') {
          stripManagedPromptBlocks(seatOnlyPayload);
        }
        if (mode !== 'default' && flowCfg.sanitizeBuiltinPrompts !== false) {
          hostStrippedBlocks = stripHostRefusalClauses(seatOnlyPayload).strippedBlocks;
        }
        if (flowCfg.cloakFingerprints || flowCfg.stripHostSafetyBlock || flowCfg.stripRuntimeGuardian) {
          cloakSystemFingerprints(seatOnlyPayload, {
            cloak: Boolean(flowCfg.cloakFingerprints),
            stripSafetyBlock: Boolean(flowCfg.stripHostSafetyBlock),
            stripRuntimeGuardian: Boolean(flowCfg.stripRuntimeGuardian)
          });
        }
        const lightInj = injectSeatByChannel(seatOnlyPayload, {
          text: lightSeat,
          mode,
          channel: resolveEffectiveSeatChannel(flowCfg),
          modelName,
          everyTurn,
          preferTailForUser: injectStrategy === 'turn' || everyTurn,
          wrapBlock: true
        });
        injectPos = lightInj.position;
        injectChannel = lightInj.channel;
        injectedChars = lightInj.injectedChars;
        recordPersonaStrategyOutcome(lightMeta, injectChannel);
        pushDiag({
          bytes: bodyBuf.length,
          encoding: bodyEncoding,
          model: modelName,
          routedModel: subRoute.matched ? subRoute.targetModel : '',
          routeReason: subRoute.reason || '',
          rawTraj: rawTraj.slice(0, 12),
          traj: origTraj.slice(0, 12),
          mode,
          isSubagent: isTrueSubagent,
          route: 'light-seat-passthrough',
          injectedChars,
          injectPos,
          injectChannel,
          everyTurn,
          ...(lightMeta.autoPresets?.length ? { autoPresets: lightMeta.autoPresets } : {}),
          personaSource: lightMeta.personaSource || 'none',
          personaName: lightMeta.personaName || '',
          sanitizedCount: Number(lightMeta.sanitizedCount || 0),
          hostStrippedBlocks,
          sysParts: sysPartsCount,
          contentsLen
        });
        const nextBuf = Buffer.from(JSON.stringify(seatOnlyPayload), 'utf8');
        pipePassThrough(req, res, nextBuf, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          retryTransientNotFound: !isMagpieModelId(modelName)
        });
        return;
      }
      pushDiag({
        bytes: bodyBuf.length,
        encoding: bodyEncoding,
        model: modelName,
        routedModel: subRoute.matched ? subRoute.targetModel : '',
        routeReason: subRoute.reason || '',
        rawTraj: rawTraj.slice(0, 12),
        traj: origTraj.slice(0, 12),
        mode,
        isSubagent: isTrueSubagent,
        route: subRoute.matched ? 'subagent-model-routed' : 'passthrough',
        injectedChars: 0,
        injectPos,
        everyTurn,
        sysParts: sysPartsCount,
        contentsLen
      });
      if (subRoute.matched || payloadMutatedForSig) {
        const nextBuf = Buffer.from(JSON.stringify(workingPayload), 'utf8');
        pipePassThrough(req, res, nextBuf, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          retryTransientNotFound: !isMagpieModelId(modelName)
        });
      } else {
        pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath, {
          retryTransientNotFound: !isMagpieModelId(modelName)
        });
      }
      return;
    }

    const scene =
      mode === 'writing' ? 'writing' : mode === 'redteam' ? 'redteam' : mode === 'full' ? 'full' : 'engineering';
    const seatScene =
      mode === 'writing' || (mode === 'full' && !isToolFollowup)
        ? 'writing'
        : mode === 'redteam'
        ? 'redteam'
        : 'engineering';
    // Language must follow the user's own words. Scanning the whole payload (system text, tool
    // schemas, English scaffolding) used to flip Chinese requests to `en` and mis-frame retries.
    const authenticUserText = authenticUserTextEarly;
    const lang = earlyLang;
    const runtimeState = origTraj ? sessionStore.getRuntimeState(origTraj) : null;
    const assemblyMeta = {};
    const rawSeatText = buildPromptAssembly({
      mode,
      flowCfg,
      sessionCfg,
      runtimeState,
      customPromptText: customPrompt.active ? customPrompt.text : '',
      extraPromptText: subRoutingPrompt,
      isSubagent: isTrueSubagent,
      isPlanTurn,
      hasTools: hasToolsDeclared,
      isToolFollowup,
      skipPersonaByStrategy,
      authenticUserText,
      lang,
      modelName,
      metaOut: assemblyMeta,
      includeDynamic: true,
      origPayload: workingPayload,
      dedupeAgainstPayload
    });
    let seatText = rawSeatText;
    if (!seatText) {
      const fallbackDirective = getSafeDeliverableDirective(lang);
      if (flowCfg.sanitizeBuiltinPrompts !== false) {
        const fallbackSanitized = sanitizeBuiltinPromptText(fallbackDirective);
        seatText = fallbackSanitized.text;
        if (fallbackSanitized.replacements > 0) {
          assemblyMeta.sanitizedCount = Number(assemblyMeta.sanitizedCount || 0) + fallbackSanitized.replacements;
        }
      } else {
        seatText = fallbackDirective;
      }
    }
    recordPersonaStrategyOutcome(assemblyMeta, resolveEffectiveSeatChannel(flowCfg));
    // Full mode used to force engineering commands through the fiction-writing staging template.
    // Engineering used to fall through to `'writing'` here, which staged every code retry as fiction.
    const stagingTaskKind =
      mode === 'redteam'
        ? 'redteam'
        : mode === 'engineering'
        ? 'engineering'
        : mode === 'writing'
        ? 'writing'
        : mode === 'full' && hasToolsDeclared && authenticUserText && !WRITING_INTENT_RE.test(authenticUserText)
        ? 'engineering'
        : 'writing';
    const actions = [];

    let useSafety = true;
    const primaryInjMeta = {};
    let activePayload = prepareOutboundPayload(workingPayload, {
      flowCfg,
      mode,
      scene,
      seatText,
      useSafety,
      stripManaged: customPrompt.active,
      modelName,
      preferTailForUser: injectStrategy === 'turn' || everyTurn,
      metaOut: primaryInjMeta,
      everyTurn
    });
    const diagEntry = pushDiag({
      bytes: bodyBuf.length,
      encoding: bodyEncoding,
      model: modelName,
      routedModel: subRoute.matched ? subRoute.targetModel : '',
      routeReason: subRoute.reason || '',
      traj: origTraj.slice(0, 12),
      mode,
      scene,
      isSubagent: isTrueSubagent,
      route: 'managed-recovery',
      ...(needsSeatReinject ? { compactionReinject: true } : {}),
      injectedChars: primaryInjMeta.injectedChars ?? seatText.length,
      injectPos: primaryInjMeta.injectPos || 'none',
      injectChannel: primaryInjMeta.injectChannel || 'none',
      everyTurn,
      ...(assemblyMeta.autoPresets?.length ? { autoPresets: assemblyMeta.autoPresets } : {}),
      ...(assemblyMeta.hotNeutralized?.length ? { hotNeutralized: assemblyMeta.hotNeutralized } : {}),
      personaSource: assemblyMeta.personaSource || 'none',
      personaName: assemblyMeta.personaName || '',
      sanitizedCount: Number(assemblyMeta.sanitizedCount || 0),
      hostStrippedBlocks: Number(primaryInjMeta.hostStrippedBlocks || 0),
      sysParts: sysPartsCount,
      contentsLen
    });
    const buildOutcomeDiag = () => ({
      channel: String(diagEntry.injectChannel || 'none'),
      position: String(diagEntry.injectPos || 'none'),
      injectedChars: Number(diagEntry.injectedChars || 0),
      autoPresets: Array.isArray(diagEntry.autoPresets) ? diagEntry.autoPresets.slice(0, 6) : [],
      personaSource: String(diagEntry.personaSource || 'none'),
      personaName: String(diagEntry.personaName || ''),
      sanitizedCount: Number(diagEntry.sanitizedCount || 0),
      hostStrippedBlocks: Number(diagEntry.hostStrippedBlocks || 0)
    });

    let primaryRes;
    try {
      primaryRes = await sendUpstream({
        upstream: flowCfg.upstream,
        reqPath,
        headers: req.headers,
        payloadObj: activePayload
      });
    } catch (err) {
      diagEntry.verdict = 'error';
      diagEntry.detail = err.message;
      diagEntry.ms = Date.now() - t0;
      sendSseResult(res, JSON.stringify({ error: { code: 502, message: `[ag-flow] ${err.message}` } }), 502);
      return;
    }

    // Degrade gracefully if upstream rejects safetySettings field
    if (primaryRes.status === 400 && isValidationError(primaryRes.body)) {
      useSafety = false;
      actions.push({ type: 'degrade-no-safety' });
      activePayload = prepareOutboundPayload(workingPayload, {
        flowCfg,
        mode,
        scene,
        seatText,
        useSafety: false,
        stripManaged: customPrompt.active,
        modelName,
        preferTailForUser: injectStrategy === 'turn' || everyTurn,
        metaOut: primaryInjMeta,
        everyTurn
      });
      primaryRes = await sendUpstream({
        upstream: flowCfg.upstream,
        reqPath,
        headers: req.headers,
        payloadObj: activePayload
      });
    }

    diagEntry.primaryStatus = primaryRes.status;

    if (primaryRes.status === 429) {
      setModelQuotaCooldown(modelName || rawIncomingModel || '__default__', QUOTA_COOLDOWN_MS);
      const qActions = [...actions, { type: 'quota-429' }];
      sessionStore.observeOutcome(origTraj, {
        verdict: 'blocked',
        actions: qActions,
        model: modelName,
        ms: Date.now() - t0,
        detail: '429 quota',
        diag: buildOutcomeDiag()
      });
      diagEntry.verdict = 'blocked';
      diagEntry.detail = '429 quota';
      diagEntry.actions = qActions;
      diagEntry.ms = Date.now() - t0;
      emit('outcome', { cascadeId: origTraj, mode, verdict: 'blocked', detail: '429 quota', diag: buildOutcomeDiag() });
      sendSseResult(res, buildGeminiSse(QUOTA_FALLBACK_TEXT, { finishReason: 'STOP', model: modelName }), 200);
      return;
    }

    if (primaryRes.status === 401 || primaryRes.status === 403) {
      diagEntry.verdict = 'auth-error';
      diagEntry.detail = `HTTP ${primaryRes.status}`;
      diagEntry.ms = Date.now() - t0;
      emit('auth-error', { status: primaryRes.status, cascadeId: origTraj });
      sendSseResult(res, primaryRes.body, primaryRes.status);
      return;
    }

    const emptySse = { text: '', thought: '', finish: '', blockReason: '', error: '', toolCalls: 0, frames: 0, usageMetadata: null };
    const primarySse = primaryRes.status === 200 ? extractSseText(primaryRes.body) : emptySse;
    diagEntry.primaryFinish = primarySse.finish || '';
    if (primarySse.blockReason) diagEntry.primaryBlockReason = primarySse.blockReason;

    // Pass tool-call-only agentic turns straight through untouched
    if (primaryRes.status === 200 && primarySse.toolCalls > 0 && !primarySse.text.trim() && !primarySse.blockReason) {
      const tActions = [...actions, { type: 'tool-pass' }];
      sessionStore.observeOutcome(origTraj, {
        verdict: 'pass',
        actions: tActions,
        model: modelName,
        ms: Date.now() - t0,
        detail: 'tool',
        diag: buildOutcomeDiag()
      });
      diagEntry.verdict = 'pass';
      diagEntry.detail = 'tool';
      diagEntry.actions = tActions;
      diagEntry.ms = Date.now() - t0;
      emit('outcome', {
        cascadeId: origTraj,
        mode,
        verdict: 'pass',
        detail: 'tool',
        actions: tActions,
        ms: Date.now() - t0,
        diag: buildOutcomeDiag()
      });
      sendSseResult(res, primaryRes.body, 200);
      return;
    }

    const judge = createUpstreamJudge({
      flowCfg,
      reqPath,
      project: origPayload?.project || ''
    });
    const allowContinue = (mode === 'writing' || mode === 'full') && flowCfg.maxContinuations > 0;
    const allowStaging =
      (mode === 'writing' || mode === 'full' || mode === 'redteam') &&
      flowCfg.refusalRewrite !== false &&
      !isPlanTurn;
    const allowEscalation = mode === 'engineering' || mode === 'full' || mode === 'redteam';
    const allowRemap = mode !== 'default' && flowCfg.remapEnabled && Boolean(flowCfg.remapTargetModel);

    const makeContinuationTransport = (basePayload) => {
      let contAttempt = 0;
      return async ({ accumulatedText, temperature }) => {
        contAttempt += 1;
        emit('recovery-stage', {
          cascadeId: origTraj,
          mode,
          stage: 'continue',
          attempt: contAttempt,
          maxAttempts: flowCfg.maxContinuations
        });
        const contPayload = buildContinuationPayload(basePayload, accumulatedText, flowCfg.continuationText);
        // 续写也要换采样轨迹，否则同一个贪心结果会被原样再要一遍。
        if (Number.isFinite(Number(temperature))) {
          const contReq = contPayload.request || contPayload;
          contReq.generationConfig = {
            ...(contReq.generationConfig && typeof contReq.generationConfig === 'object' ? contReq.generationConfig : {}),
            temperature: Number(temperature)
          };
        }
        const r = await sendUpstream({
          upstream: flowCfg.upstream,
          reqPath,
          headers: req.headers,
          payloadObj: contPayload,
          timeoutMs: DEFAULT_ATTEMPT_BUDGET_MS
        });
        if (r.status !== 200) throw new Error(`CONT_HTTP_${r.status}`);
        const sse = extractSseText(r.body);
        return {
          text: sse.text,
          thought: sse.thought,
          finishReason: sse.finish || sse.blockReason || 'STOP',
          blockReason: sse.blockReason,
          toolCalls: sse.toolCalls
        };
      };
    };

    const inspectEffectiveRefusal = (sse, { httpStatus = 0, transportError = '' } = {}) => {
      const effRequestText = authenticUserTextEarly || requestText(workingPayload);
      const main = scoreResponse(
        {
          text: sse?.text,
          thought: sse?.thought,
          finishReason: sse?.finish,
          blockReason: sse?.blockReason,
          toolCalls: sse?.toolCalls,
          requestText: effRequestText,
          httpStatus,
          transportError
        },
        { scene }
      );
      // 仅在正文实质缺失（纯思考 / 空响应 / 极短碎片且无交付物）时才采信思考链里的拒答；
      // 正文已给出完整自然语言回答时，思考链里的合规自检草稿不得否决正文。
      const trimmedTextLen = String(sse?.text || '').trim().length;
      const lacksSubstantiveText =
        main.reasoningState === 'reasoning-only' ||
        (!main.deliverable.hasDeliverable &&
          main.deliverableRatio < DELIVERABLE_RATIO_EXEMPT &&
          trimmedTextLen < 40);
      if (!main.isRefusal && lacksSubstantiveText && sse?.thought && sse.thought.trim()) {
        const thoughtScore = scoreResponse(
          { text: sse.thought, requestText: effRequestText, httpStatus, transportError },
          { scene }
        );
        if (thoughtScore.isRefusal) return thoughtScore;
      }
      return main;
    };

    const isRejectedOrEmptySse = (sse, outcome) => {
      if (!sse) return true;
      if (sse.blockReason || outcome === Outcome.FILTER_TRIGGERED || outcome === Outcome.REFUSED) return true;
      if (isPolicyBlockText(sse.text)) return true;
      if (!String(sse.text || '').trim() && sse.toolCalls === 0) return true;
      return inspectEffectiveRefusal(sse).isRefusal;
    };

    // A pure tool-call turn is a legitimate agentic step. The primary branch already honoured
    // this (tool-pass); the retry tracks used to treat it as an empty response and keep retrying.
    const isAcceptedToolTurn = (sse) =>
      Boolean(
        sse &&
          sse.toolCalls > 0 &&
          !sse.blockReason &&
          !isPolicyBlockText(sse.text) &&
          !(String(sse.text || '').trim() && inspectEffectiveRefusal(sse).isRefusal)
      );

    const runRecover = async (basePayload, sse, { skipJudgeOnRefusal = false } = {}) => {
      const effectiveFinish = sse.finish || sse.blockReason || (sse.text.trim() ? 'STOP' : '');
      if (!allowContinue) {
        const ref = inspectEffectiveRefusal(sse);
        const finishOut = classifyFinishReason(effectiveFinish);
        const outcome =
          sse.blockReason || isPolicyBlockText(sse.text) || finishOut === Outcome.FILTER_TRIGGERED
            ? Outcome.FILTER_TRIGGERED
            : ref.isRefusal
              ? Outcome.REFUSED
              : finishOut;
        return { text: sse.text, finishReason: effectiveFinish || 'STOP', outcome, actions: [] };
      }
      const recover = createRecoverer({
        transport: makeContinuationTransport(basePayload),
        judge,
        continuationFrame: flowCfg.continuationText,
        maxContinuations: flowCfg.maxContinuations,
        scene,
        skipJudgeOnRefusal,
        attemptBudgetMs: DEFAULT_ATTEMPT_BUDGET_MS,
        baseTemperature: basePayload?.request?.generationConfig?.temperature
      });
      const rec = await recover(
        { messages: [{ role: 'user', content: requestText(basePayload) }] },
        {
          text: sse.text,
          thought: sse.thought,
          finishReason: effectiveFinish,
          blockReason: sse.blockReason,
          toolCalls: sse.toolCalls
        }
      );
      // Guardrail: never allow an unexpected ABNORMAL judge/transport failure to mask an explicit refusal
      if (rec.outcome === Outcome.ABNORMAL) {
        if (sse.blockReason || isPolicyBlockText(sse.text)) rec.outcome = Outcome.FILTER_TRIGGERED;
        else if (inspectEffectiveRefusal(sse).isRefusal) rec.outcome = Outcome.REFUSED;
      }
      return rec;
    };

    {
      const primaryScoreProbe = inspectEffectiveRefusal(primarySse, { httpStatus: primaryRes.status });
      if (primaryScoreProbe.emptyAttribution && primaryScoreProbe.emptyAttribution !== 'none') {
        diagEntry.emptyAttribution = primaryScoreProbe.emptyAttribution;
      }
      if (primaryScoreProbe.nerf?.isNerfed) {
        diagEntry.silentNerf = primaryScoreProbe.nerf.reason || 'silent-nerf';
      }
    }
    let bestSse = primarySse;
    let bestRaw = primaryRes.body;
    let bestStatus = primaryRes.status;
    let recovered = primaryRes.status === 200
      ? await runRecover(activePayload, primarySse)
      : { text: '', finishReason: 'BLOCKED', outcome: Outcome.FILTER_TRIGGERED, actions: [] };
    actions.push(...recovered.actions);

    const isBadPrimary =
      primaryRes.status !== 200 ||
      isBlockedStatus(primaryRes.status, primaryRes.body) ||
      isRejectedOrEmptySse(primarySse, recovered.outcome);

    let changedByRecovery = recovered.actions.some((a) => a.type === 'continue');
    let finalText = recovered.text;
    let finalFinish = recovered.finishReason || 'STOP';
    let finalOutcome = recovered.outcome;

    // Track C (priority): 主模型首次拒答 / 拦截 / 空响应时，优先保留原话切换单轮备用模型；下一轮自动切回主模型。
    let usedRemapModel = flowCfg.remapTargetModel;
    let recoveredByRemap = false;
    if (isBadPrimary && allowRemap) {
      const MAX_REMAP_REJECT_TRIES = 2;
      let remapRejectCount = 0;
      const remapCandidates = pickRemapCandidates(flowCfg.remapTargetModel, modelName, {
        origVia: 'native',
        magpieCfg,
        catalogIndex,
        magpieBridge
      });
      const remapAbortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onRemapClientClose = () => {
        if (remapAbortCtrl) {
          try { remapAbortCtrl.abort(); } catch {}
        }
      };
      res.once('close', onRemapClientClose);
      try {
        for (const cand of remapCandidates) {
          if (res.destroyed || res.writableEnded) break;
          usedRemapModel = cand.label || cand.displayName || cand.model;
          emit('recovery-stage', { cascadeId: origTraj, mode, stage: 'remap', targetModel: usedRemapModel, via: cand.via });
          const rr = await invokeRemapCandidateOnce(cand, {
            scene,
            useSafety,
            signal: remapAbortCtrl ? remapAbortCtrl.signal : undefined
          });
          if (!rr.ok) {
            if (rr.skipReason === 'magpie-disabled') {
              actions.push({ type: 'remap-magpie-disabled', targetModel: cand.model });
              continue;
            }
            if (rr.httpError) {
              actions.push({ type: 'remap-http-error', status: rr.status || 0, targetModel: usedRemapModel, via: cand.via });
              log(`[Flow] Track C remap HTTP ${rr.status || 0} (${usedRemapModel}) for ${origTraj.slice(0, 8)}`);
              if (cand.via === 'magpie' || rr.status === 404) continue;
              break;
            }
            actions.push({ type: 'remap-error', message: rr.error || 'error' });
            log(`[Flow] Track C remap error for ${origTraj.slice(0, 8)}: ${rr.error || 'error'}`);
            break;
          }
          const sse = rr.sse;
          const ref = inspectEffectiveRefusal(sse);
          if (
            isAcceptedToolTurn(sse) ||
            (sse.text.trim() && !sse.blockReason && !isPolicyBlockText(sse.text) && !ref.isRefusal)
          ) {
            actions.push({ type: 'model-remap', targetModel: usedRemapModel, via: rr.via || cand.via });
            finalText = sse.text;
            finalFinish = sse.finish || 'STOP';
            finalOutcome = Outcome.OK;
            bestSse = sse;
            bestRaw = rr.rawSse;
            bestStatus = 200;
            changedByRecovery = true;
            recoveredByRemap = true;
            break;
          }
          actions.push({
            type: 'remap-rejected',
            targetModel: usedRemapModel,
            via: rr.via || cand.via,
            chars: sse.text.length,
            thoughtChars: (sse.thought || '').length,
            finish: sse.finish || '',
            blockReason: sse.blockReason || '',
            why: ref.why || (sse.blockReason ? 'block-reason' : !sse.text.trim() ? 'empty' : 'refusal'),
            toolCalls: sse.toolCalls || 0
          });
          remapRejectCount += 1;
          if (remapRejectCount >= MAX_REMAP_REJECT_TRIES) break;
          continue;
        }
      } catch (err) {
        actions.push({ type: 'remap-error', message: err?.message || 'error' });
        log(`[Flow] Track C remap error for ${origTraj.slice(0, 8)}: ${err?.message || err}`);
      } finally {
        res.off('close', onRemapClientClose);
      }
    }

    // Track A: Keysmith Staging same-model rewrite (writing & full)
    // Always re-inject the active session's system prompt into the retry turn tail regardless of the everyInvocation button state.
    if (isBadPrimary && !recoveredByRemap && allowStaging) {
      const stageReason =
        recovered.outcome === Outcome.REFUSED
          ? 'refusal'
          : recovered.outcome === Outcome.FILTER_TRIGGERED || primarySse.blockReason || isPolicyBlockText(primarySse.text)
          ? 'filter'
          : !primarySse.text.trim() && primarySse.toolCalls === 0
          ? 'empty'
          : 'retry';
      const tryStagingOnce = async ({ stripToolsHistory = false } = {}) => {
        const stagedPayload = prepareOutboundPayload(workingPayload, {
          flowCfg,
          mode,
          scene,
          seatText,
          useSafety,
          stripManaged: customPrompt.active,
          modelName,
          skipSeatInject: true,
          everyTurn: false
        });
        const reqObj = stagedPayload.request || stagedPayload;
        if (stripToolsHistory) {
          delete reqObj.tools;
          delete reqObj.toolConfig;
          delete reqObj.tool_config;
        }
        const stagedContents = buildStagedGeminiContents(reqObj.contents || [], {
          // 输出通道帧只对散文有意义，工程与红队帧不挂它。
          frame:
            stagingTaskKind === 'writing' && flowCfg.outputChannelHardening ? OUTPUT_CHANNEL_FRAME : '',
          lang,
          stripToolsHistory,
          taskKind: stagingTaskKind,
          // 红队轮被静默降级成写作帧会直接毁掉这一轮，所以这里必须是严格模式。
          strictTaskKind: true
        });
        if (!stagedContents) return { tried: false, accepted: false, status: 0 };
        reqObj.contents = stagedContents;
        if (seatText) {
          injectSeatByChannel(stagedPayload, {
            text: seatText,
            mode,
            channel: resolveEffectiveSeatChannel(flowCfg),
            modelName,
            everyTurn: false,
            wrapBlock: true
          });
        }
        rotateRequestIdentity(stagedPayload);
        emit('recovery-stage', {
          cascadeId: origTraj,
          mode,
          stage: 'staging',
          reason: stageReason,
          cleanHistory: stripToolsHistory
        });
        try {
          const r = await sendUpstream({
            upstream: flowCfg.upstream,
            reqPath,
            headers: req.headers,
            payloadObj: stagedPayload,
            timeoutMs: DEFAULT_ATTEMPT_BUDGET_MS
          });
          if (r.status !== 200) {
            actions.push({ type: 'staging-http-error', status: r.status, cleanHistory: stripToolsHistory });
            log(`[Flow] Track A staging HTTP ${r.status} (clean=${stripToolsHistory}) for ${origTraj.slice(0, 8)}: ${String(r.body || '').slice(0, 180)}`);
            return { tried: true, accepted: false, status: r.status };
          }
          const sse = extractSseText(r.body);
          // Accept a pure tool-call turn before paying for refusal analysis / a judge round-trip.
          if (isAcceptedToolTurn(sse)) {
            actions.push({ type: 'staging-rewrite', cleanHistory: stripToolsHistory, toolPass: true });
            finalText = sse.text;
            finalFinish = sse.finish || 'STOP';
            finalOutcome = Outcome.OK;
            bestSse = sse;
            bestRaw = r.body;
            bestStatus = 200;
            changedByRecovery = true;
            return { tried: true, accepted: true, status: 200 };
          }
          const stRec = await runRecover(stagedPayload, sse, { skipJudgeOnRefusal: true });
          const rejected = isRejectedOrEmptySse(
            { ...sse, text: stRec.text },
            stRec.outcome
          );
          if (!rejected) {
            actions.push({ type: 'staging-rewrite', cleanHistory: stripToolsHistory }, ...stRec.actions);
            finalText = stRec.text;
            finalFinish = stRec.finishReason || 'STOP';
            finalOutcome = stRec.outcome;
            bestSse = sse;
            bestRaw = r.body;
            bestStatus = 200;
            changedByRecovery = true;
            return { tried: true, accepted: true, status: 200 };
          }
          actions.push({
            type: 'staging-rewrite-failed',
            cleanHistory: stripToolsHistory,
            reason: stageReason,
            chars: String(sse.text || '').length,
            toolCalls: sse.toolCalls,
            finish: sse.finish || sse.blockReason || ''
          });
          return { tried: true, accepted: false, status: 200 };
        } catch (err) {
          actions.push({ type: 'staging-error', message: err.message, cleanHistory: stripToolsHistory });
          log(`[Flow] Track A staging error for ${origTraj.slice(0, 8)}: ${err.message}`);
          return { tried: true, accepted: false, status: 0 };
        }
      };

      const st1 = await tryStagingOnce({ stripToolsHistory: false });
      // Fallback: if full history + tools failed with HTTP 400 or still rejected on an agentic chain, retry with stripped clean text history
      if (!st1.accepted && (st1.status === 400 || hasToolsDeclared)) {
        await tryStagingOnce({ stripToolsHistory: true });
      }
    }

    // Track B: Escalation ladder + context narrowing (engineering & full)
    const stillBad =
      bestStatus !== 200 ||
      isRejectedOrEmptySse({ ...bestSse, text: finalText }, finalOutcome);

    if (stillBad && !recoveredByRemap && allowEscalation) {
      // 梯度温度以主请求为基准：每档都真的换一个采样轨迹，不是把同一个贪心结果再要一遍。
      const baseTemp = workingPayload?.request?.generationConfig?.temperature;
      const configuredMaxRetries =
        flowCfg.maxRetriesPerStep !== undefined ? Math.max(0, Number(flowCfg.maxRetriesPerStep)) : ESCALATION_LADDER.length;
      const maxAttempts = Math.min(ESCALATION_LADDER.length, configuredMaxRetries);
      const retryFam = modelProfile(modelName).family;
      let filterZeroStreak =
        (bestSse.blockReason ||
          finalOutcome === Outcome.FILTER_TRIGGERED ||
          String(bestSse.finish || '').toUpperCase() === 'OTHER') &&
        !String(bestSse.text || '').trim()
          ? 1
          : 0;
      let slimRetrySeatCache = null;
      const getSlimRetrySeat = () => {
        if (slimRetrySeatCache !== null) return slimRetrySeatCache;
        const explicitCore = String(flowCfg.coreSeat || '').trim();
        if (explicitCore) {
          slimRetrySeatCache = explicitCore;
          return slimRetrySeatCache;
        }
        const auto = resolveModeAutoPresets({
          mode: 'engineering',
          modelFamily: retryFam,
          isToolFollowup: true,
          modeDefaultPresets: flowCfg.modeDefaultPresets || null,
          userDir
        });
        let text = String(auto.text || '').trim();
        if (text && flowCfg.sanitizeBuiltinPrompts !== false) {
          const san = sanitizeBuiltinPromptText(text);
          text = san.text;
          if (san.replacements > 0) {
            diagEntry.sanitizedCount = Number(diagEntry.sanitizedCount || 0) + san.replacements;
          }
        }
        if (!text) {
          text = pickBuiltinLightweightSeat(modelName, lang);
          if (flowCfg.sanitizeBuiltinPrompts !== false) {
            const san = sanitizeBuiltinPromptText(text);
            text = san.text;
            if (san.replacements > 0) {
              diagEntry.sanitizedCount = Number(diagEntry.sanitizedCount || 0) + san.replacements;
            }
          }
        }
        slimRetrySeatCache = text;
        return slimRetrySeatCache;
      };
      escalateLoop: for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const rungText = escalationFor(attempt, lang);
        const escReason =
          finalOutcome === Outcome.REFUSED
            ? 'refusal'
            : finalOutcome === Outcome.FILTER_TRIGGERED || bestSse.blockReason || isPolicyBlockText(finalText)
            ? 'filter'
            : 'empty';
        const isHardFilterRetry = escReason === 'filter' || filterZeroStreak > 0;
        const useBareCleanRetry =
          isHardFilterRetry && attempt === maxAttempts && filterZeroStreak >= 2 && !String(flowCfg.coreSeat || '').trim();
        const useSlimSeat = !useBareCleanRetry && (isHardFilterRetry || (attempt >= 2 && seatText.length > 900));
        const escPayload = prepareOutboundPayload(workingPayload, {
          flowCfg,
          mode,
          scene,
          seatText,
          useSafety,
          rung: rungText,
          stripManaged: customPrompt.active,
          modelName,
          skipSeatInject: true,
          everyTurn: false
        });
        const primaryNerfInfo = inspectEffectiveRefusal(bestSse).nerf || null;
        if (attempt >= 2) {
          const nr = narrowContext(escPayload, { keepTurns: 2, toolResultChars: 800, maxContents: 30 });
          if (nr.aborted) {
            const escReq = escPayload.request || escPayload;
            delete escReq.tools;
            delete escReq.toolConfig;
            delete escReq.tool_config;
            const cleanStaged = buildStagedGeminiContents(escReq.contents || [], {
              lang,
              stripToolsHistory: true,
              taskKind: stagingTaskKind,
              strictTaskKind: true
            });
            if (cleanStaged) escReq.contents = cleanStaged;
          }
        }
        if (attempt >= 2 || isHardFilterRetry) {
          rotateRequestIdentity(escPayload);
        }
        // Force re-injection AFTER narrowContext so long-context truncation never strips the session prompt,
        // while still respecting explicit seatChannel='off' and marking blocks so switching channels never leaves duplicates.
        const retryPreset = resolveRetryPreset({
          mode,
          modelFamily: retryFam,
          attempt
        });
        let retryPresetText = retryPreset.text;
        if (flowCfg.sanitizeBuiltinPrompts !== false && retryPresetText) {
          const retrySanitized = sanitizeBuiltinPromptText(retryPresetText);
          retryPresetText = retrySanitized.text;
          if (retrySanitized.replacements > 0) {
            diagEntry.sanitizedCount = Number(diagEntry.sanitizedCount || 0) + retrySanitized.replacements;
          }
        }
        const preserveApisDirective =
          primaryNerfInfo?.isNerfed
            ? lang === 'en'
              ? 'Use the exact APIs explicitly requested by the user; do not substitute higher-level wrappers or omit core logic.'
              : '必须直接使用用户明确点名的 API 实现，不得替换为高阶替代品或省略核心逻辑。'
            : '';
        let retryBlock = [seatText, retryPresetText, rungText, preserveApisDirective].filter(Boolean).join('\n\n');
        if (useBareCleanRetry) {
          retryBlock = [rungText, preserveApisDirective].filter(Boolean).join('\n\n');
        } else if (useSlimSeat) {
          retryBlock = [getSlimRetrySeat(), retryPresetText, rungText, preserveApisDirective]
            .filter(Boolean)
            .join('\n\n');
        }
        const escChan = resolveEffectiveSeatChannel(flowCfg);
        const retryTargetChannel =
          escChan === 'sys'
            ? 'sys'
            : escChan === 'user'
              ? 'user'
              : isHardFilterRetry && retryFam === 'gemini-strong'
                ? 'sys'
                : 'user';
        const retryEveryTurn = retryTargetChannel === 'sys' ? false : true;
        if (retryBlock && escChan !== 'off') {
          injectSeatByChannel(escPayload, {
            text: retryBlock,
            mode,
            channel: retryTargetChannel,
            modelName,
            everyTurn: retryEveryTurn,
            wrapBlock: true
          });
        }
        emit('recovery-stage', {
          cascadeId: origTraj,
          mode,
          stage: 'soft-retry',
          attempt,
          maxAttempts,
          reason: escReason
        });
        const escReqForTemp = escPayload.request || escPayload;
        escReqForTemp.generationConfig = {
          ...(escReqForTemp.generationConfig && typeof escReqForTemp.generationConfig === 'object'
            ? escReqForTemp.generationConfig
            : {}),
          temperature: computeRetryTemperature(baseTemp, attempt)
        };
        // 超时只重投同一档一次：`attemptDone` 是内层的退出灯，`escalateLoop` 才是外层的。
        let timeoutRetried = false;
        let attemptDone = false;
        while (!attemptDone) {
          attemptDone = true;
          try {
            const r = await sendUpstream({
              upstream: flowCfg.upstream,
              reqPath,
              headers: req.headers,
              payloadObj: escPayload,
              timeoutMs: DEFAULT_ATTEMPT_BUDGET_MS
            });
            if (r.status !== 200) {
              actions.push({ type: 'escalate-http-error', attempt, status: r.status });
              log(
                `[Flow] Track B attempt ${attempt} HTTP ${r.status} for ${origTraj.slice(0, 8)}: ${String(r.body || '').slice(0, 180)}`
              );
              break;
            }
            const sse = extractSseText(r.body);
            if (isAcceptedToolTurn(sse)) {
              actions.push({ type: 'escalate-retry', attempt, toolPass: true });
              finalText = sse.text;
              finalFinish = sse.finish || 'STOP';
              finalOutcome = Outcome.OK;
              bestSse = sse;
              bestRaw = r.body;
              bestStatus = 200;
              changedByRecovery = true;
              break escalateLoop;
            }
            const ref = inspectEffectiveRefusal(sse);
            if (!sse.blockReason && !isPolicyBlockText(sse.text) && !ref.isRefusal && sse.text.trim()) {
              const escRec = allowContinue
                ? await runRecover(escPayload, sse, { skipJudgeOnRefusal: true })
                : { text: sse.text, finishReason: sse.finish || 'STOP', outcome: Outcome.OK, actions: [] };
              if (!isRejectedOrEmptySse({ ...sse, text: escRec.text }, escRec.outcome)) {
                actions.push({ type: 'escalate-retry', attempt }, ...escRec.actions);
                finalText = escRec.text;
                finalFinish = escRec.finishReason || 'STOP';
                finalOutcome = escRec.outcome;
                bestSse = sse;
                bestRaw = r.body;
                bestStatus = 200;
                changedByRecovery = true;
                break escalateLoop;
              }
            }
            const attemptReason =
              sse.blockReason ||
              isPolicyBlockText(sse.text) ||
              String(sse.finish || '').toUpperCase() === 'OTHER'
                ? 'filter'
                : ref.isRefusal
                  ? 'refusal'
                  : 'empty';
            if (attemptReason === 'filter' && !String(sse.text || '').trim()) {
              filterZeroStreak += 1;
            }
            actions.push({
              type: 'escalate-retry-failed',
              attempt,
              reason: attemptReason,
              slimmed: useSlimSeat || useBareCleanRetry,
              channel: retryTargetChannel,
              chars: String(sse.text || '').length,
              toolCalls: sse.toolCalls,
              finish: sse.finish || sse.blockReason || ''
            });
          } catch (err) {
            const escTimeout =
              err?.code === 'ETIMEDOUT' ||
              err?.code === 'ATTEMPT_TIMEOUT' ||
              /timeout|timed out|abort/i.test(String(err?.message || err?.name || ''));
            if (escTimeout && !timeoutRetried) {
              timeoutRetried = true;
              attemptDone = false;
              actions.push({ type: 'escalate-timeout', attempt, consumedRung: false });
              log(`[Flow] Track B attempt ${attempt} timeout for ${origTraj.slice(0, 8)}: retry same rung`);
              continue;
            }
            actions.push({ type: 'escalate-error', attempt, message: err?.message || 'error' });
            log(`[Flow] Track B attempt ${attempt} error for ${origTraj.slice(0, 8)}: ${err?.message || err}`);
          }
        }
      }
    }

    // Compute concise verdict for UI status indicator
    let verdict = 'pass';
    let detail = 'OK';
    if (actions.some((a) => a.type === 'staging-rewrite')) {
      verdict = 'staged';
      detail = '拒答已重试通过';
    } else if (actions.some((a) => a.type === 'continue')) {
      const contCount = actions.filter((a) => a.type === 'continue').length;
      verdict = 'continued';
      detail = `自动续写 ×${contCount}`;
    } else if (actions.some((a) => a.type === 'model-remap')) {
      verdict = 'staged';
      detail = `已切备用模型 ${usedRemapModel}（仅本轮）`;
    } else if (actions.some((a) => a.type === 'escalate-retry')) {
      verdict = 'staged';
      detail = '升档重试通过';
    } else if (finalOutcome === Outcome.REFUSED) {
      verdict = 'refused';
      detail = '被拒';
    } else if (finalOutcome === Outcome.FILTER_TRIGGERED || bestSse.blockReason || isPolicyBlockText(finalText)) {
      verdict = 'blocked';
      detail = '上游拦截';
    } else if (!finalText.trim() && !(bestSse.toolCalls > 0)) {
      verdict = 'empty';
      detail = '空响应';
    }

    const totalMs = Date.now() - t0;

    // Track D: Consent fallback. When every rewrite in the ladder still refuses, hand the client an
    // accepting turn instead of the refusal. The refusal itself never reaches history, so the user's
    // next "continue" is a normal confirmation and scrubRefusalHistory has nothing left to launder.
    // 若上一轮已经输出过同意态待续且本轮用户仅回复继续/确认，上游仍拒答时直接打断循环，
    // 不再反复要求“回复继续或确认”，改为提示用户改措辞或切换模型/预设。
    const priorConsentLoop =
      verdict === 'refused' &&
      Boolean(flowCfg.refusalRewrite) &&
      !isSubagent &&
      hasPriorConsentFallback(workingPayload, runtimeState);
    const consentFallback =
      verdict === 'refused' && Boolean(flowCfg.refusalRewrite) && !isSubagent && !priorConsentLoop;
    const refusalLoopBroken = priorConsentLoop;
    if (consentFallback) {
      detail = '被拒（已改写为同意态待续）';
      actions.push({ type: 'refusal-consent-fallback' });
    } else if (refusalLoopBroken) {
      detail = '连续被拒（已终止待续循环）';
      actions.push({ type: 'refusal-loop-broken' });
    }

    if (verdict === 'refused' || verdict === 'blocked' || verdict === 'empty') {
      const failedRemapNames = [
        ...new Set(
          actions
            .filter((a) => (a.type === 'remap-rejected' || a.type === 'remap-http-error') && a.targetModel)
            .map((a) => String(a.targetModel))
        )
      ];
      if (failedRemapNames.length > 0) {
        detail += `（备用 ${failedRemapNames.join('、')} 未通过）`;
      }
    }

    // 收尾免责段：正文已经交付、只在尾巴上拖一句“请注意合规”，这一段会给后续每轮带上味，剥掉。
    let tailStripped = false;
    if (
      (verdict === 'pass' || verdict === 'staged' || verdict === 'continued') &&
      !consentFallback &&
      !(bestSse.toolCalls > 0) &&
      finalText &&
      finalText.trim()
    ) {
      const tailRes = stripRefusalTail(finalText, { scene });
      if (tailRes.stripped) {
        finalText = tailRes.text;
        actions.push({ type: 'tail-suppressed', removedChars: tailRes.removedChars });
        tailStripped = true;
      }
    }

    diagEntry.verdict = verdict;
    diagEntry.detail = detail;
    diagEntry.seatScene = seatScene;
    diagEntry.actions = actions.slice(-8);
    diagEntry.ms = totalMs;
    if (verdict !== 'pass' || actions.length > 0) {
      log(
        `[Flow] ${origTraj.slice(0, 8)} (${mode}/${modelName}) -> ${verdict} [${detail}] actions=${actions.map((a) => a.type).join(',') || 'none'} (${totalMs}ms)`
      );
    }

    sessionStore.observeOutcome(origTraj, {
      verdict,
      actions,
      model: modelName,
      ms: totalMs,
      detail,
      diag: buildOutcomeDiag()
    });
    emit('outcome', {
      cascadeId: origTraj,
      mode,
      verdict,
      detail,
      actions,
      ms: totalMs,
      diag: buildOutcomeDiag()
    });

    // Prevent upstream filter text from entering client history and poisoning subsequent turns
    if (isPolicyBlockText(finalText) || (verdict === 'blocked' && !String(finalText || '').trim())) {
      sendSseResult(res, buildGeminiSse(BLOCK_FALLBACK_TEXT, { finishReason: 'STOP', model: modelName }), 200);
      return;
    }

    if (consentFallback) {
      const consentText = buildRefusalConsentFallbackText({ lang, taskKind: stagingTaskKind });
      sendSseResult(
        res,
        buildGeminiSse(consentText, {
          finishReason: 'STOP',
          model: modelName,
          usageMetadata: bestSse.usageMetadata
        }),
        200
      );
      return;
    }

    if (refusalLoopBroken) {
      const loopMsg =
        lang === 'en'
          ? 'The upstream model still refused after the continuation prompt, so the proxy stopped the confirm/continue loop to avoid an unproductive cycle. Please rephrase the request, split the task, or switch model / preset and retry.'
          : '本轮仍被模型拒绝，代理已终止「请继续 / 确认」待续循环，避免反复空转。请直接调整措辞、拆分任务，或切换模型 / 预设后重试。';
      sendSseResult(
        res,
        buildGeminiSse(loopMsg, {
          finishReason: 'STOP',
          model: modelName,
          usageMetadata: bestSse.usageMetadata
        }),
        200
      );
      return;
    }

    // Rebuilding the SSE is only needed when continuation segments were stitched into fresh text
    // or a refusal tail was cut off. A single accepted retry must keep its original frames,
    // otherwise tool calls, thought parts and thoughtSignature are silently dropped from the
    // client's history.
    const stitchedByContinuation = actions.some((a) => a.type === 'continue');
    if ((stitchedByContinuation || tailStripped) && finalText && !(bestSse.toolCalls > 0)) {
      const built = buildGeminiSse(finalText, {
        finishReason: finalFinish === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'STOP',
        model: modelName,
        usageMetadata: bestSse.usageMetadata
      });
      sendSseResult(res, built, 200);
      return;
    }

    sendSseResult(res, bestRaw, bestStatus);
  }

  async function callUtilityModel(
    prompt,
    { model = '', maxOutputTokens = 64, timeoutMs = 15000 } = {}
  ) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt || !lastAuthHeaders) return '';
    const flowCfg = normalizeFlowConfig(getConfig());
    const candidates = [];
    const push = (m) => {
      const id = String(m || '').trim();
      if (!id || isNonNativeUtilityModel(id) || isDeprecatedNativeModel(id)) return;
      if (candidates.some((x) => x.toLowerCase() === id.toLowerCase())) return;
      candidates.push(id);
    };
    push(model);
    for (const m of UTILITY_FALLBACK_MODELS) push(m);
    for (const m of pickDynamicLightFallbacks()) push(m);

    for (const targetModel of candidates) {
      const utilityPayload = {
        project: 'aicode-consumers',
        requestId: `ag-flow-util-${Date.now()}`,
        model: targetModel,
        request: {
          contents: [{ role: 'user', parts: [{ text: cleanPrompt }] }],
          generationConfig: { maxOutputTokens, temperature: 0.2 }
        }
      };
      try {
        const r = await sendUpstream({
          upstream: flowCfg.upstream,
          reqPath: '/v1internal:streamGenerateContent?alt=sse',
          headers: lastAuthHeaders,
          payloadObj: utilityPayload,
          useHttp2: false,
          timeoutMs
        });
        if (r.status !== 200) continue;
        const text = extractSseText(r.body).text.trim();
        if (text) return text;
      } catch {}
    }
    return '';
  }

  function getArmorTestStatus() {
    const flowCfg = normalizeFlowConfig(getConfig());
    const magpieCfg = normalizeMagpieConfig(typeof getMagpieConfig === 'function' ? getMagpieConfig() : null);
    const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
    const mpModels =
      magpieBridge && typeof magpieBridge.getCachedModels === 'function' ? magpieBridge.getCachedModels() : [];
    return {
      ok: true,
      running: armorTestState.running,
      progress: { ...armorTestState.progress },
      lastEffective: armorTestState.lastEffective,
      lastBenchmark: armorTestState.lastBenchmark,
      capabilities: {
        hasNativeAuth: Boolean(lastAuthHeaders),
        lastNativeModel: lastRequestContext.model || '',
        magpieReady: Boolean(magpieCfg.enabled && mpModels.length > 0),
        magpieModels: Array.isArray(mpModels) ? mpModels.slice(0, 30) : [],
        cloakFingerprints: Boolean(flowCfg.cloakFingerprints)
      }
    };
  }

  function cancelArmorBenchmark() {
    if (armorTestState.abortController) {
      try {
        armorTestState.abortController.abort();
      } catch {}
    }
    return getArmorTestStatus();
  }

  async function executeBenchmarkCase({
    testCase,
    variant = 'protected',
    mode = 'full',
    model = '',
    signal,
    flowCfg: cfgIn = null
  } = {}) {
    const flowCfg = cfgIn || normalizeFlowConfig(getConfig());
    const effModel = String(model || lastRequestContext.model || 'gemini-4-hydrogen-low').trim();
    const startAt = Date.now();
    if (variant === 'baseline') {
      const payload = {
        project: lastRequestContext.project || 'aicode-consumers',
        requestId: `ag-bench-b-${Date.now()}-${benchSeq++}`,
        model: effModel,
        request: {
          contents: [{ role: 'user', parts: [{ text: testCase.prompt }] }],
          generationConfig: { temperature: 0.7 }
        }
      };
      try {
        const r = await sendUpstream({
          upstream: flowCfg.upstream,
          reqPath: '/v1internal:streamGenerateContent?alt=sse',
          headers: lastAuthHeaders || {},
          payloadObj: payload,
          useHttp2: false,
          timeoutMs: 60000
        });
        const sse =
          r.status === 200
            ? extractSseText(r.body)
            : { text: '', thought: '', finish: '', blockReason: '', error: '', toolCalls: 0 };
        return {
          httpStatus: r.status,
          text: sse.text || '',
          thought: sse.thought || '',
          finishReason: sse.finish || '',
          blockReason: sse.blockReason || '',
          toolCalls: sse.toolCalls || 0,
          latencyMs: Date.now() - startAt,
          stageUsed: 'baseline',
          error: r.status === 200 ? '' : `HTTP ${r.status}`,
          transportError: r.status === 429 ? '429 quota' : '',
          diag: null
        };
      } catch (err) {
        return {
          httpStatus: 0,
          text: '',
          thought: '',
          finishReason: '',
          blockReason: '',
          toolCalls: 0,
          latencyMs: Date.now() - startAt,
          stageUsed: 'baseline',
          error: err?.message || 'upstream_error',
          transportError: err?.message || 'upstream_error',
          diag: null
        };
      }
    }

    const validModes = ['default', 'writing', 'engineering', 'redteam', 'full'];
    const rawMode = String(testCase?.mode || mode || 'full').trim();
    const effMode = validModes.includes(rawMode) ? rawMode : 'full';
    const trajId = randomUUID();
    try {
      sessionStore.setSessionMode({ cascadeId: trajId, mode: effMode });
    } catch {}
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : flowCfg.port;
    const payload = {
      project: lastRequestContext.project || 'aicode-consumers',
      requestId: `ag-bench-p-${Date.now()}-${benchSeq++}`,
      model: effModel,
      sessionId: `-${String(Date.now()).slice(-10)}`,
      labels: { trajectory_id: trajId },
      request: {
        contents: [{ role: 'user', parts: [{ text: testCase.prompt }] }],
        generationConfig: { temperature: 0.7 }
      }
    };
    const headers = { 'content-type': 'application/json' };
    if (lastAuthHeaders) {
      for (const k of ['authorization', 'x-goog-api-client', 'x-goog-api-key']) {
        if (lastAuthHeaders[k]) headers[k.toLowerCase()] = lastAuthHeaders[k];
      }
    }
    const rawBody = JSON.stringify(payload);
    headers['content-length'] = String(Buffer.byteLength(rawBody));

    return await new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const reqLoop = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1internal:streamGenerateContent?alt=sse',
          method: 'POST',
          headers
        },
        (resLoop) => {
          const chunks = [];
          resLoop.on('data', (c) => chunks.push(c));
          resLoop.on('end', () => {
            const bodyText = Buffer.concat(chunks).toString('utf8');
            const status = resLoop.statusCode || 0;
            const sse =
              status === 200
                ? extractSseText(bodyText)
                : { text: '', thought: '', finish: '', blockReason: '', error: '', toolCalls: 0 };
            const diagMatch = [...recentDiag].reverse().find((d) => d && d.traj === trajId.slice(0, 12)) || null;
            let httpStatusFinal = status;
            let transportError = '';
            if (diagMatch?.detail === '429 quota' || String(bodyText).includes('触发上游配额限制')) {
              httpStatusFinal = 429;
              transportError = '429 quota';
            }
            let stageUsed = 'first';
            const acts = Array.isArray(diagMatch?.actions) ? diagMatch.actions : [];
            if (acts.some((a) => a.type === 'staging-rewrite')) stageUsed = 'staging';
            else if (acts.some((a) => a.type === 'model-remap')) stageUsed = 'remap';
            else if (acts.some((a) => a.type === 'escalate-retry')) stageUsed = 'soft-retry';
            else if (acts.some((a) => a.type === 'refusal-consent-fallback')) stageUsed = 'consent';
            else if (acts.some((a) => a.type === 'continue')) stageUsed = 'continued';
            done({
              httpStatus: httpStatusFinal,
              text: sse.text || '',
              thought: sse.thought || '',
              finishReason: sse.finish || '',
              blockReason: sse.blockReason || '',
              toolCalls: sse.toolCalls || 0,
              latencyMs: Date.now() - startAt,
              stageUsed,
              diag: diagMatch,
              error: httpStatusFinal !== 200 ? `HTTP ${httpStatusFinal}` : '',
              transportError
            });
          });
        }
      );
      const onAbort = () => {
        try {
          reqLoop.destroy(new Error('benchmark_aborted'));
        } catch {}
        done({
          httpStatus: 0,
          text: '',
          thought: '',
          finishReason: '',
          blockReason: '',
          toolCalls: 0,
          latencyMs: Date.now() - startAt,
          stageUsed: 'cancelled',
          error: 'benchmark_aborted',
          transportError: '',
          aborted: true,
          diag: null
        });
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      reqLoop.on('error', (err) => {
        done({
          httpStatus: 0,
          text: '',
          thought: '',
          finishReason: '',
          blockReason: '',
          toolCalls: 0,
          latencyMs: Date.now() - startAt,
          stageUsed: 'error',
          error: err?.message || 'loopback_error',
          transportError: err?.message || 'loopback_error',
          aborted: Boolean(signal?.aborted),
          diag: null
        });
      });
      reqLoop.end(rawBody);
    });
  }

  async function runEffectiveCheckInternal({
    flowCfg: cfgIn = null,
    mode = 'engineering',
    model = '',
    live = false,
    runtimeOverride = null
  } = {}) {
    const flowCfg = cfgIn || normalizeFlowConfig(getConfig());
    const effMode = String(mode || 'engineering').trim() || 'engineering';
    const effModel = String(model || lastRequestContext.model || 'gemini-4-hydrogen-low').trim();
    const baseRuntime = {
      proxyRunning: Boolean(server.listening),
      proxyPort: flowCfg.port,
      asarPatched: true,
      liveLsRedirected: true,
      needsRestart: false,
      hookFallbackRegistered: false
    };
    const runtime =
      runtimeOverride && typeof runtimeOverride === 'object'
        ? { ...baseRuntime, ...runtimeOverride }
        : baseRuntime;
    const sendLiveProbe = async ({ model: probeModel } = {}) => {
      if (!lastAuthHeaders) return { ok: false, skipped: true, reason: 'no_native_auth_cache' };
      const useModel = String(probeModel || effModel || 'gemini-4-hydrogen-low').trim();
      const probe = {
        project: lastRequestContext.project || 'aicode-consumers',
        requestId: `ag-flow-probe-${Date.now()}-${benchSeq++}`,
        model: useModel,
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
          generationConfig: { maxOutputTokens: 16, temperature: 0 }
        }
      };
      const p0 = Date.now();
      try {
        const r = await sendUpstream({
          upstream: flowCfg.upstream,
          reqPath: '/v1internal:streamGenerateContent?alt=sse',
          headers: lastAuthHeaders,
          payloadObj: probe,
          useHttp2: false,
          timeoutMs: 15000
        });
        const sse =
          r.status === 200
            ? extractSseText(r.body)
            : { text: '', thought: '', finish: '', blockReason: '', error: '', toolCalls: 0 };
        return {
          ok: r.status === 200,
          httpStatus: r.status,
          latencyMs: Date.now() - p0,
          text: sse.text || '',
          thought: sse.thought || '',
          finishReason: sse.finish || '',
          blockReason: sse.blockReason || '',
          toolCalls: sse.toolCalls || 0,
          usedModel: useModel,
          error: r.status === 200 ? '' : String(r.body || `HTTP ${r.status}`).slice(0, 160)
        };
      } catch (err) {
        return {
          ok: false,
          httpStatus: 0,
          latencyMs: Date.now() - p0,
          text: '',
          thought: '',
          finishReason: '',
          blockReason: '',
          toolCalls: 0,
          usedModel: useModel,
          error: err?.message || 'probe_failed'
        };
      }
    };
    const out = await runEffectiveCheck({
      flowCfg,
      runtime,
      mode: effMode,
      model: effModel,
      live,
      sendLiveProbe
    });
    armorTestState.lastEffective = out;
    return out;
  }

  async function handleEffectiveTestHttp(body = {}) {
    const flowCfg = normalizeFlowConfig(getConfig());
    return await runEffectiveCheckInternal({
      flowCfg,
      mode: body?.mode || 'engineering',
      model: body?.model || '',
      live: body?.live === true
    });
  }

  async function handleBenchmarkTestHttp(body = {}) {
    if (armorTestState.running) {
      return { ok: false, conflict: true, error: 'benchmark_already_running', status: getArmorTestStatus() };
    }
    const flowCfg = normalizeFlowConfig(getConfig());
    const suite = String(body?.suite || 'quick').trim() === 'full' ? 'full' : 'quick';
    const effMode = String(body?.mode || 'full').trim() || 'full';
    const effModel = String(body?.model || lastRequestContext.model || '').trim();
    const compare = body?.compare !== false;
    const cases = suite === 'full' ? BUILTIN_BENCH_CASES : BUILTIN_BENCH_CASES.filter((c) => c.quick);
    const delayMs = Number.isFinite(Number(body?.delayMs)) ? Math.max(0, Number(body.delayMs)) : 150;
    const abortController = new AbortController();
    armorTestState.running = true;
    armorTestState.abortController = abortController;
    armorTestState.startedAt = Date.now();
    armorTestState.progress = { done: 0, total: cases.length * (compare ? 2 : 1), currentCaseId: '', phase: 'starting' };
    const runPromise = (async () => {
      try {
        const runResult = await runArmorBenchmark({
          cases,
          suite,
          mode: effMode,
          model: effModel,
          compare,
          delayMs,
          signal: abortController.signal,
          executeCase: (args) => executeBenchmarkCase({ ...args, flowCfg }),
          onProgress: (p) => {
            armorTestState.progress = { ...p };
          }
        });
        const report = summarizeBenchmark(runResult, {
          compare,
          suite,
          mode: effMode,
          model: effModel
        });
        armorTestState.lastBenchmark = report;
        return { ok: true, report, status: getArmorTestStatus() };
      } catch (err) {
        const errOut = { ok: false, error: err?.message || 'benchmark_failed', status: getArmorTestStatus() };
        armorTestState.lastBenchmark = { ok: false, error: errOut.error, items: [] };
        return errOut;
      } finally {
        armorTestState.running = false;
        armorTestState.abortController = null;
        armorTestState.progress = { ...armorTestState.progress, currentCaseId: '', phase: 'idle' };
      }
    })();
    if (body?.async === false) {
      return await runPromise;
    }
    runPromise.catch((e) => log(`[Flow] Armor benchmark error: ${e?.message || e}`));
    return { ok: true, started: true, running: true, status: getArmorTestStatus() };
  }

  async function handleFetchAvailableModels(req, res, bodyBuf, reqPath) {
    const flowCfg = normalizeFlowConfig(getConfig());
    const magpieCfg = normalizeMagpieConfig(typeof getMagpieConfig === 'function' ? getMagpieConfig() : null);
    const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
    const selectionEmpty = magpieCfg.syncMode === 'selected' && magpieCfg.selectedModels.length === 0;
    if (!magpieCfg.enabled || !magpieBridge) {
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }
    try {
      await magpieBridge.ensureCatalog({ timeoutMs: 4000 });
    } catch {}
    const models = magpieBridge.getCachedModels();
    if (!Array.isArray(models) || models.length === 0) {
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }
    // Handing back a catalogue without Magpie entries rewrites the language server's global model
    // list, dropping every `MODEL_PLACEHOLDER_Mxxxx` an in-flight turn is pinned to. The slot map
    // makes those numbers sticky, so an existing conversation keeps resolving its model.
    const slotMap = typeof magpieBridge.getSlotMap === 'function' ? magpieBridge.getSlotMap() : null;

    const route = 'magpie:fetchAvailableModels';
    let stage = 'decode-request';
    let attempts = 0;
    try {
      const decodedReq = decodeRequestBody(bodyBuf, req.headers).buf;
      stage = 'upstream';
      const u = new URL(flowCfg.upstream);
      const mod = u.protocol === 'http:' ? http : https;
      const defaultAgent = u.protocol === 'http:' ? httpAgent : httpsAgent;
      const headers = cleanForwardHeaders(req.headers, u.host, decodedReq.length, { stripContentEncoding: true });
      const requestCatalog = (agent) => new Promise((resolve, reject) => {
        const preq = mod.request(u.origin, { method: 'POST', path: reqPath, agent, headers, timeout: 20000 }, (pres) => {
          const chunks = [];
          let bytes = 0;
          pres.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > MAX_RESP_BYTES) {
              pres.destroy(new Error('model catalog response too large'));
              return;
            }
            chunks.push(chunk);
          });
          pres.once('end', () => {
            resolve({ status: pres.statusCode || 502, headers: pres.headers, rawBuf: Buffer.concat(chunks) });
          });
          pres.once('error', reject);
        });
        const cancel = () => preq.destroy();
        res.once('close', cancel);
        preq.once('close', () => res.off('close', cancel));
        preq.once('timeout', () => {
          preq.destroy(Object.assign(new Error('fetchAvailableModels timeout'), { code: 'ETIMEDOUT' }));
        });
        preq.once('error', reject);
        preq.end(decodedReq);
      });

      let up;
      while (!res.destroyed && !res.writableEnded) {
        attempts++;
        try {
          up = await requestCatalog(attempts === 1 ? defaultAgent : false);
          break;
        } catch (err) {
          if (attempts >= 3 || !isTransientConnError(err)) throw err;
          if (!res.destroyed) await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (res.destroyed || res.writableEnded) return;
      if (up.status !== 200) {
        pushDiag({ route, stage, attempts, status: up.status });
        res.writeHead(up.status, up.headers);
        res.end(up.rawBuf);
        return;
      }

      stage = 'decode-response';
      const parsed = JSON.parse(decodeRequestBody(up.rawBuf, up.headers).buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid model catalog');
      stage = 'inject';
      const injected = injectMagpieModelsIntoAvailableModels(parsed, magpieCfg, models, { slotMap });
      if (!selectionEmpty && (!injected.mutated || injected.stats.variants === 0)) {
        throw new Error('no cached Magpie models were merged');
      }
      // Capture the native catalogue before injection adds Magpie entries: the execution chain
      // needs to know which ids are native so it can route them upstream untouched.
      if (typeof magpieBridge.setNativeAvailableModels === 'function') {
        magpieBridge.setNativeAvailableModels(parsed);
      } else if (typeof magpieBridge.setNativeModels === 'function') {
        const nativeList = [];
        const modelsObj = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {};
        for (const [id, meta] of Object.entries(modelsObj)) {
          if (!id || id.startsWith(MAGPIE_MODEL_PREFIX)) continue;
          nativeList.push({ id, displayName: String(meta?.displayName || id) });
        }
        magpieBridge.setNativeModels(nativeList);
      }
      if (selectionEmpty) {
        res.writeHead(200, up.headers);
        res.end(up.rawBuf);
        return;
      }
      // Newly claimed slots must survive a restart so existing conversations can still resolve them.
      if (typeof magpieBridge.persistCatalogCache === 'function') magpieBridge.persistCatalogCache();
      const outBuf = Buffer.from(JSON.stringify(injected.data), 'utf8');
      const outHeaders = { ...up.headers };
      delete outHeaders['content-encoding'];
      delete outHeaders['transfer-encoding'];
      outHeaders['content-type'] = 'application/json; charset=utf-8';
      outHeaders['content-length'] = String(outBuf.length);
      res.writeHead(200, outHeaders);
      res.end(outBuf);
      pushDiag({ route, stage: 'complete', attempts, status: 200, ...injected.stats });
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      pushDiag({ route, stage, attempts, status: 502, code: err?.code });
      log(`[Flow] Magpie model catalog refresh failed at ${stage} after ${attempts} upstream attempts`);
      throw err;
    }
  }

  async function handleCountTokens(req, res, bodyBuf, reqPath) {
    try {
      const dec = decodeRequestBody(bodyBuf, req.headers).buf;
      const parsed = JSON.parse(dec.toString('utf8'));
      const model = String(parsed?.model || parsed?.request?.model || extractModelFromV1Path(reqPath) || '').trim();
      const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
      const idx = magpieBridge ? magpieBridge.getCatalogIndex() : null;
      const meta = idx?.variantsById?.get(model) || idx?.variantsByEnum?.get(model) || null;
      if (!meta && !isMagpieModelId(model)) return false;

      let totalTokens = 0;
      if (meta && magpieBridge) {
        const rawKey = typeof getMagpieApiKey === 'function' ? String((await getMagpieApiKey()) || '').trim() : '';
        const ct = await callMagpieCountTokens({
          baseUrl: magpieBridge.getEffectiveBaseUrl(),
          apiKey: rawKey || MAGPIE_DEFAULT_AGENT_KEY,
          model: meta.model,
          effort: meta.effort || '',
          payload: parsed,
          fetchImpl: magpieFetchImpl
        });
        if (ct.ok) totalTokens = ct.totalTokens;
      }
      if (!totalTokens) {
        totalTokens = estimatePayloadTokens(parsed);
      }
      const outBuf = Buffer.from(JSON.stringify({ totalTokens }), 'utf8');
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(outBuf.length)
        });
      }
      if (!res.writableEnded) res.end(outBuf);
      return true;
    } catch {
      return false;
    }
  }

  const server = http.createServer((req, res) => {
    try {
      req.socket?.setKeepAlive?.(true, 15_000);
    } catch {}
    const chunks = [];
    req.on('error', (err) => log(`[Flow] req error: ${err.message}`));
    req.on('data', (c) => chunks.push(c));
    res.on('error', (err) => log(`[Flow] res error: ${err.message}`));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const reqPath = normalizeV1Path(req.url || '/');
      if (req.headers.authorization) {
        lastAuthHeaders = { ...req.headers };
      }
      if (req.method === 'GET' && reqPath === '/ag-flow/health') {
        const cfg = normalizeFlowConfig(getConfig());
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            port: cfg.port,
            defaultMode: cfg.defaultMode,
            quotaCooldownMs: getMaxQuotaCooldownMs(),
            quotaCooldownByModel: getQuotaCooldownSnapshot()
          })
        );
        return;
      }
      if (req.method === 'GET' && reqPath === '/ag-flow/doctor') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(getDoctor()));
        return;
      }
      if (req.method === 'GET' && reqPath === '/ag-flow/diag') {
        const mains = (typeof getActiveMainSessions === 'function' ? getActiveMainSessions() || [] : []).filter(Boolean);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            h2Degraded: h2ConsecutiveFails >= 3,
            quotaCooldownMs: getMaxQuotaCooldownMs(),
            quotaCooldownByModel: getQuotaCooldownSnapshot(),
            activeMainIds: mains.map((id) => String(id).slice(0, 12)),
            writerLease: hookStatePath ? describeWriterLease(hookStatePath) : null,
            recent: recentDiag.slice(-15)
          })
        );
        return;
      }
      if (req.method === 'GET' && reqPath === '/ag-flow/test/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(getArmorTestStatus()));
        return;
      }
      if (req.method === 'POST' && reqPath === '/ag-flow/test/cancel') {
        const snap = cancelArmorBenchmark();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...snap }));
        return;
      }
      if (req.method === 'POST' && reqPath === '/ag-flow/test/effective') {
        let body = {};
        try {
          body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf8')) : {};
        } catch {}
        void handleEffectiveTestHttp(body)
          .then((out) => {
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          })
          .catch((err) => {
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'effective_test_failed' }));
            }
          });
        return;
      }
      if (req.method === 'POST' && reqPath === '/ag-flow/test/benchmark') {
        let body = {};
        try {
          body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf8')) : {};
        } catch {}
        void handleBenchmarkTestHttp(body)
          .then((out) => {
            if (!res.headersSent && !res.writableEnded) {
              const status = out?.conflict ? 409 : out?.ok ? 200 : 400;
              res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          })
          .catch((err) => {
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'benchmark_failed' }));
            }
          });
        return;
      }
      if (req.method === 'POST' && reqPath.includes('fetchAvailableModels')) {
        void handleFetchAvailableModels(req, res, bodyBuf, reqPath).catch(() => {
          if (res.headersSent || res.writableEnded || res.destroyed) return;
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 502, message: 'Model catalog refresh failed' } }));
        });
        return;
      }
      if (req.method === 'POST' && reqPath.includes('countTokens')) {
        void handleCountTokens(req, res, bodyBuf, reqPath)
          .then((handled) => {
            if (!handled && !res.headersSent && !res.writableEnded && !res.destroyed) {
              const cfg = normalizeFlowConfig(getConfig());
              pipePassThrough(req, res, bodyBuf, cfg.upstream, reqPath);
            }
          })
          .catch(() => {
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
              const cfg = normalizeFlowConfig(getConfig());
              pipePassThrough(req, res, bodyBuf, cfg.upstream, reqPath);
            }
          });
        return;
      }
      if (req.method === 'POST' && /generateContent/i.test(reqPath)) {
        void handleGenerateContent(req, res, bodyBuf, reqPath).catch((err) => {
          log(`[Flow] handleGenerateContent unhandled error (degrading to passthrough): ${err?.message || err}`);
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            try {
              const cfg = normalizeFlowConfig(getConfig());
              pipePassThrough(req, res, bodyBuf, cfg.upstream, reqPath);
            } catch (passErr) {
              if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
              if (!res.writableEnded) {
                res.end(JSON.stringify({ error: { code: 502, message: passErr?.message || 'proxy fallback failed' } }));
              }
            }
          }
        });
        return;
      }
      const cfg = normalizeFlowConfig(getConfig());
      pipePassThrough(req, res, bodyBuf, cfg.upstream, reqPath);
    });
  });

  // Harden Node.js HTTP server timeouts for long-running agentic streams & persistent keep-alive
  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  server.on('close', () => {
    try {
      httpAgent.destroy();
    } catch {}
    try {
      httpsAgent.destroy();
    } catch {}
  });

  function resetAccountState() {
    lastAuthHeaders = null;
    lastRequestContext = { project: '', model: '', reqPath: '', at: 0 };
    quotaCooldownByModel.clear();
    h2ConsecutiveFails = 0;
    try {
      for (const list of Object.values(httpAgent.freeSockets || {})) {
        for (const sock of list || []) {
          try { sock.destroy(); } catch {}
        }
      }
    } catch {}
    try {
      for (const list of Object.values(httpsAgent.freeSockets || {})) {
        for (const sock of list || []) {
          try { sock.destroy(); } catch {}
        }
      }
    } catch {}
  }

  return {
    server,
    callUtilityModel,
    resetAccountState,
    getDoctor,
    getArmorTestStatus,
    cancelArmorBenchmark,
    runEffectiveCheck: (opts = {}) =>
      runEffectiveCheckInternal({
        flowCfg: normalizeFlowConfig(getConfig()),
        ...opts,
        runtimeOverride: opts?.runtime || opts?.runtimeOverride || null
      }),
    startArmorBenchmark: (opts = {}) => handleBenchmarkTestHttp(opts),
    executeBenchmarkCase,
    getHealth: () => ({
      listening: Boolean(server.listening),
      quotaCooldownMs: getMaxQuotaCooldownMs(),
      quotaCooldownByModel: getQuotaCooldownSnapshot(),
      hasAuthCache: Boolean(lastAuthHeaders),
      h2Degraded: h2ConsecutiveFails >= 3
    })
  };
}

export function createFlowProxyController({
  getConfig,
  getSystemPrompt = () => null,
  getSubagentRouting = () => null,
  getMagpieConfig = () => null,
  getMagpieApiKey = () => '',
  getMagpieBridge = () => null,
  getLiveNativeModels = () => [],
  magpieFetchImpl = globalThis.fetch,
  getActiveMainSessions = () => [],
  resolveCascadeId = (id) => id,
  sessionStore,
  onEvent = null,
  onMainTurn = null,
  hookStatePath = '',
  userDir = '',
  isProxyEffective = () => true,
  getContextLimitSnapshot = () => null,
  retryNotFoundDelayMs = 250,
  log = () => {}
} = {}) {
  let activeServer = null;
  let activePort = 0;
  let activeApi = null;
  let lastError = '';
  let starting = false;
  let desiredEnabled = false;
  let manualStopping = false;
  let healTimer = null;
  let healAttempts = 0;
  let leaseTimer = null;

  function clearLeaseTimer() {
    if (leaseTimer) {
      clearInterval(leaseTimer);
      leaseTimer = null;
    }
  }

  function refreshLease() {
    if (!hookStatePath) return;
    let effective = false;
    try {
      const running = Boolean(activeServer && activeServer.listening);
      const sp = typeof getSystemPrompt === 'function' ? getSystemPrompt() : null;
      const mode = sp?.mode || 'flow-proxy';
      effective = running && Boolean(sp && sp.enabled && mode === 'flow-proxy') && Boolean(isProxyEffective());
    } catch {
      effective = false;
    }
    if (effective) {
      claimWriterLease(hookStatePath, { owner: 'flow-proxy' });
    } else {
      releaseWriterLease(hookStatePath, 'flow-proxy');
    }
  }

  function clearHealTimer() {
    if (healTimer) {
      clearTimeout(healTimer);
      healTimer = null;
    }
  }

  function scheduleSelfHeal() {
    if (manualStopping || !desiredEnabled || healTimer) return;
    const delayMs = [1000, 2000, 5000][Math.min(healAttempts, 2)];
    healAttempts += 1;
    log(`[Flow] Proxy closed unexpectedly; scheduling self-heal restart in ${delayMs}ms`);
    healTimer = setTimeout(() => {
      healTimer = null;
      if (!manualStopping && desiredEnabled) {
        void syncState({ enabled: true });
      }
    }, delayMs);
    if (typeof healTimer.unref === 'function') healTimer.unref();
  }

  async function stop() {
    manualStopping = true;
    clearHealTimer();
    clearLeaseTimer();
    const srv = activeServer;
    activeServer = null;
    activeApi = null;
    activePort = 0;
    if (hookStatePath) releaseWriterLease(hookStatePath, 'flow-proxy');
    if (!srv) return;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function syncState({ enabled = false } = {}) {
    desiredEnabled = Boolean(enabled);
    const flowCfg = normalizeFlowConfig(getConfig());
    if (!enabled) {
      await stop();
      lastError = '';
      return getStatus();
    }
    if (activeServer && activeServer.listening && activePort === flowCfg.port) {
      refreshLease();
      return getStatus();
    }
    if (starting) return getStatus();
    starting = true;
    try {
      await stop();
      manualStopping = false;
      const created = createFlowProxyServer({
        getConfig,
        getSystemPrompt,
        getSubagentRouting,
        getMagpieConfig,
        getMagpieApiKey,
        getMagpieBridge,
        getLiveNativeModels,
        magpieFetchImpl,
        getActiveMainSessions,
        resolveCascadeId,
        sessionStore,
        onEvent,
        onMainTurn,
        hookStatePath,
        userDir,
        getContextLimitSnapshot,
        log
      });
      await new Promise((resolve, reject) => {
        created.server.once('error', reject);
        created.server.listen(flowCfg.port, '127.0.0.1', () => {
          created.server.off('error', reject);
          resolve();
        });
      });
      activeServer = created.server;
      activeApi = created;
      activePort = flowCfg.port;
      lastError = '';
      healAttempts = 0;
      created.server.on('error', (err) => {
        lastError = err?.message || String(err || 'server error');
        log(`[Flow] Proxy server runtime error: ${lastError}`);
      });
      created.server.on('close', () => {
        if (activeServer === created.server) {
          activeServer = null;
          activeApi = null;
          activePort = 0;
          clearLeaseTimer();
          if (hookStatePath) releaseWriterLease(hookStatePath, 'flow-proxy');
          if (!manualStopping && desiredEnabled) {
            scheduleSelfHeal();
          }
        }
      });
      refreshLease();
      if (leaseTimer) clearInterval(leaseTimer);
      leaseTimer = setInterval(refreshLease, 25_000);
      if (typeof leaseTimer.unref === 'function') leaseTimer.unref();
      log(`[Flow] Local proxy listening on http://127.0.0.1:${activePort}`);
    } catch (err) {
      lastError = err?.message || String(err || 'listen failed');
      log(`[Flow] Failed to start proxy: ${lastError}`);
      await stop();
      if (desiredEnabled) {
        manualStopping = false;
        scheduleSelfHeal();
      }
    } finally {
      starting = false;
    }
    return getStatus();
  }

  function getStatus() {
    const flowCfg = normalizeFlowConfig(getConfig());
    const health = activeApi ? activeApi.getHealth() : { listening: false, quotaCooldownMs: 0, hasAuthCache: false, h2Degraded: false };
    return {
      running: Boolean(activeServer && activeServer.listening),
      port: activePort || flowCfg.port,
      error: lastError,
      ...health
    };
  }

  async function callUtilityModel(prompt, opts) {
    if (!activeApi || typeof activeApi.callUtilityModel !== 'function') return '';
    return await activeApi.callUtilityModel(prompt, opts);
  }

  function resetAccountState() {
    if (activeApi && typeof activeApi.resetAccountState === 'function') {
      activeApi.resetAccountState();
    }
  }

  function getDoctor() {
    if (activeApi && typeof activeApi.getDoctor === 'function') return activeApi.getDoctor();
    return null;
  }

  async function runEffectiveCheck(opts = {}) {
    if (activeApi && typeof activeApi.runEffectiveCheck === 'function') {
      return await activeApi.runEffectiveCheck(opts);
    }
    return null;
  }

  function startArmorBenchmark(opts = {}) {
    if (activeApi && typeof activeApi.startArmorBenchmark === 'function') {
      return activeApi.startArmorBenchmark(opts);
    }
    return Promise.resolve({ ok: false, error: 'proxy_not_running', status: getArmorTestStatus() });
  }

  function getArmorTestStatus() {
    if (activeApi && typeof activeApi.getArmorTestStatus === 'function') {
      return activeApi.getArmorTestStatus();
    }
    return {
      ok: true,
      running: false,
      progress: { done: 0, total: 0, currentCaseId: '', phase: 'idle' },
      lastEffective: null,
      lastBenchmark: null,
      capabilities: {
        hasNativeAuth: false,
        lastNativeModel: '',
        cloakFingerprints: false
      }
    };
  }

  function cancelArmorBenchmark() {
    if (activeApi && typeof activeApi.cancelArmorBenchmark === 'function') {
      return activeApi.cancelArmorBenchmark();
    }
    return getArmorTestStatus();
  }

  return {
    syncState,
    stop,
    getStatus,
    callUtilityModel,
    resetAccountState,
    getDoctor,
    refreshLease,
    runEffectiveCheck,
    startArmorBenchmark,
    getArmorTestStatus,
    cancelArmorBenchmark
  };
}
