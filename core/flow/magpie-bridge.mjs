/**
 * core/flow/magpie-bridge.mjs
 *
 * Thin, lossless bridge between Antigravity's `v1internal` Gemini envelope
 * (`{ model, project, request }` / `data: {"response": ...}`) and Magpie's
 * native `/v1beta/models/{model}[:effort]:{action}` Gemini API, plus ordered
 * execution-queue failover with automatic quota cooldowns.
 */

import http from 'node:http';
import https from 'node:https';

export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
const USER_AGENT_HEADER = 'antigravity-theme/1.4.5';
const MIN_COOLDOWN_MS = 15_000;
const MAX_COOLDOWN_MS = 1_800_000;
const TRANSPORT_IDLE_MS = 600_000;
export const SSE_KEEPALIVE_MS = 15_000;
const MAX_ACCUMULATED_TEXT_CHARS = 2 * 1024 * 1024;

const FAILOVER_BODY_RE =
  /quota|rate[_ -]?limit|resource[_ -]?exhausted|insufficient[_ -]?quota|credit|balance|billing|usage[_ -]?limit|limit[_ -]?exceeded|capacity|overloaded|no available|all accounts|cooldown|temporarily unavailable/i;

// Upstream gateways (such as Command Code Plan) sometimes return HTTP 400 when a large
// request body stalls in transit. Retry those locally before failing over to native.
const TRANSIENT_REQUEST_BODY_RE =
  /request body did not arrive in time|body.*timed?\s*out|timed?\s*out.*body|econnreset|socket hang up|fetch failed|other side closed|und_err_socket|epipe|etimedout|econnrefused|headers? timeout|body timeout|network error|stream read error|premature close/i;

export function isTransientRequestError(status, bodyText = '') {
  const code = Number(status || 0);
  if (![0, 400, 408, 502, 503, 504].includes(code)) return false;
  return TRANSIENT_REQUEST_BODY_RE.test(String(bodyText || ''));
}

export function isQuotaOrFailoverError(status, bodyText = '') {
  const code = Number(status || 0);
  if (code === 0 || code === 402 || code === 429 || code === 502 || code === 503 || code === 504 || code === 529) {
    return true;
  }
  if (isTransientRequestError(code, bodyText)) {
    return true;
  }
  if (code === 400 || code === 403 || code === 500) {
    return FAILOVER_BODY_RE.test(String(bodyText || ''));
  }
  return false;
}

export function parseRetryAfterMs(headers, fallbackMs = 120_000) {
  const clamp = (ms) => Math.max(MIN_COOLDOWN_MS, Math.min(MAX_COOLDOWN_MS, Math.round(ms)));
  const fb = clamp(Number(fallbackMs) || 120_000);
  if (!headers) return fb;
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] || headers['Retry-After'] || '';
  const text = String(raw || '').trim();
  if (!text) return fb;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return clamp(Number(text) * 1000);
  }
  const ts = Date.parse(text);
  if (Number.isFinite(ts)) {
    return clamp(ts - Date.now());
  }
  return fb;
}

export function buildMagpieV1BetaUrl(baseUrl, magpieModelId, effort = '', action = 'streamGenerateContent') {
  const cleanBase = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const cleanModel = String(magpieModelId || '').trim();
  const cleanEffort = String(effort || '')
    .trim()
    .toLowerCase();
  const modelSpec = cleanEffort ? `${cleanModel}:${cleanEffort}` : cleanModel;
  const cleanAction = String(action || 'streamGenerateContent').trim();
  const query = cleanAction === 'streamGenerateContent' ? '?alt=sse' : '';
  return `${cleanBase}/v1beta/models/${modelSpec}:${cleanAction}${query}`;
}

// Tool-schema normalization lives in its own module: it serves three dialects and is shared by
// the proxy, the diagnostics panel and the tests. Re-exported here so existing callers keep
// importing the bridge.
export {
  SCHEMA_DIALECTS,
  SCHEMA_DIALECT_OPENAI,
  SCHEMA_DIALECT_GEMINI,
  SCHEMA_DIALECT_ANTHROPIC,
  SCHEMA_DIALECT_JSON,
  DECLARATION_SCHEMA_CHANNELS,
  SCHEMA_MAX_DEPTH,
  GEMINI_ALLOWED_SCHEMA_KEYS,
  INTEGER_SCHEMA_KEYS,
  NUMBER_SCHEMA_KEYS,
  normalizeToolSchema,
  normalizeFunctionDeclarations,
  mergeSchemaStats,
  walkSchema,
  findSchemaMisfits,
  findSchemaViolations,
  isUnsupportedOpenAIPattern,
  isUnsupportedRE2Pattern,
  parseSchemaNumber
} from './tool-schema.mjs';

import {
  SCHEMA_DIALECT_GEMINI,
  SCHEMA_DIALECT_OPENAI,
  normalizeToolSchema,
  normalizeFunctionDeclarations,
  createSchemaStats,
  walkSchema,
  coerceNodeNumericKeywords
} from './tool-schema.mjs';

/**
 * Repairs one tool parameter schema for a target dialect. Thin wrapper over the module so the
 * original boolean contract (and every existing caller) keeps working; the detailed counters
 * are returned alongside by `sanitizeToolSchemaDetailed` for callers that report diagnostics.
 */
export function sanitizeToolSchema(schema, { dialect = SCHEMA_DIALECT_GEMINI } = {}) {
  return normalizeToolSchema(schema, { dialect }).changed;
}

/** Same repair, but keeps the counters so a caller can surface them per request. */
export function sanitizeToolSchemaDetailed(schema, { dialect = SCHEMA_DIALECT_GEMINI } = {}) {
  return normalizeToolSchema(schema, { dialect });
}

/**
 * Numeric-only entry point, kept for callers that want the narrow fix. It reuses the module's
 * walker so the two can never disagree about which keywords are numeric, nor about a parameter
 * literally named `maxItems`.
 */
export function sanitizeJsonSchemaNumbers(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const stats = createSchemaStats();
  walkSchema(schema, (node) => coerceNodeNumericKeywords(node, stats));
  return schema;
}

/**
 * Scrubs every Gemini `functionDeclarations` schema in a tool list ahead of an upstream call.
 * `dialect` selects the target's processing set: `gemini` keeps the request inside the Gemini
 * envelope, `openai` prepares the declarations for a strict OpenAI validator.
 *
 * The returned `stats` belong to this call only. They are never stashed in module state, so two
 * concurrent requests cannot read each other's counters.
 */
export function sanitizeGeminiToolsForUpstream(tools, { dialect = SCHEMA_DIALECT_GEMINI } = {}) {
  return normalizeFunctionDeclarations(tools, { dialect });
}
export function unwrapV1InternalForMagpie(payload, { effort = '', onSchemaStats = null } = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const inner = src.request && typeof src.request === 'object' ? src.request : src;
  const body = structuredClone(inner);
  delete body.model;
  delete body.project;
  delete body.requestId;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    // Reported through a callback rather than module state: two requests in flight must never
    // read each other's counters.
    const cleaned = sanitizeGeminiToolsForUpstream(body.tools);
    if (typeof onSchemaStats === 'function') onSchemaStats(cleaned);
  }

  const cleanEffort = String(effort || '')
    .trim()
    .toLowerCase();
  if (body.generationConfig && typeof body.generationConfig === 'object' && body.generationConfig.thinkingConfig) {
    if (cleanEffort === 'none') {
      delete body.generationConfig.thinkingConfig;
    } else if (cleanEffort) {
      const tc = { ...body.generationConfig.thinkingConfig };
      delete tc.thinkingBudget;
      delete tc.thinking_budget;
      delete tc.thinkingLevel;
      delete tc.thinking_level;
      if (Object.keys(tc).length > 0) {
        body.generationConfig.thinkingConfig = tc;
      } else {
        delete body.generationConfig.thinkingConfig;
      }
    }
  }
  return body;
}

export function patchFunctionCallSignaturesInChunk(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  for (const cand of candidates) {
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    for (const part of parts) {
      if (part && typeof part === 'object' && part.functionCall && !part.thoughtSignature && !part.thought_signature) {
        part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
      }
    }
  }
  return obj;
}

function buildAuthHeaders(apiKey) {
  const token = String(apiKey || '').trim() || 'magpie-antigravity';
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT_HEADER
  };
}

function extractInlineError(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
  if (!errObj) return null;
  const code = Number(errObj.code || errObj.statusCode || 0);
  const msg = String(errObj.message || errObj.status || 'Magpie upstream error');
  return { code, message: msg, raw: JSON.stringify(errObj) };
}

export async function callMagpieCountTokens({
  baseUrl,
  apiKey,
  model,
  effort = '',
  payload,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000
}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, totalTokens: 0, status: 0, error: 'fetch unavailable' };
  }
  const url = buildMagpieV1BetaUrl(baseUrl, model, effort, 'countTokens');
  const inner = payload?.request && typeof payload.request === 'object' ? payload.request : payload || {};
  const body = {};
  if (Array.isArray(inner.contents)) body.contents = inner.contents;
  if (inner.systemInstruction || inner.system_instruction) {
    body.systemInstruction = inner.systemInstruction || inner.system_instruction;
  }
  if (Array.isArray(inner.tools)) {
    body.tools = sanitizeGeminiToolsForUpstream(structuredClone(inner.tools)).tools;
  }

  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined
    });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    const totalTokens = Number(parsed?.totalTokens ?? parsed?.total_tokens);
    if (resp.ok && Number.isFinite(totalTokens)) {
      return { ok: true, totalTokens, status: resp.status };
    }
    return { ok: false, totalTokens: 0, status: resp.status, error: text.slice(0, 200) };
  } catch (err) {
    return { ok: false, totalTokens: 0, status: 0, error: err?.message || 'countTokens failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function* iterateBodyLines(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  let buf = '';
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          yield line;
        }
      }
      buf += decoder.decode();
      if (buf.length > 0) yield buf.replace(/\r$/, '');
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        yield line;
      }
    }
    buf += decoder.decode();
    if (buf.length > 0) yield buf.replace(/\r$/, '');
  }
}

function sendMagpieHttpRequest(url, { method, headers, body, signal }) {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body), 'Accept-Encoding': 'identity' },
      signal,
      agent: false,
      timeout: TRANSPORT_IDLE_MS
    }, (incoming) => {
      // Cancellation may reach the socket before the caller can start reading the response.
      incoming.on('error', () => {});
      const status = incoming.statusCode || 502;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: responseHeaders,
        body: incoming,
        async text() {
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          return Buffer.concat(chunks).toString('utf8');
        }
      });
    });
    request.once('error', reject);
    request.once('timeout', () => {
      request.destroy(Object.assign(new Error('Magpie transport idle timeout'), { code: 'ETIMEDOUT' }));
    });
    request.end(body);
  });
}

function chunkHasFunctionCall(parsed) {
  const cands = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
  for (const c of cands) {
    const parts = Array.isArray(c?.content?.parts) ? c.content.parts : [];
    for (const p of parts) {
      if (p && (p.functionCall || p.function_call)) return true;
    }
  }
  return false;
}

export async function invokeMagpieModel({
  baseUrl,
  apiKey,
  model,
  effort = '',
  payload,
  res,
  isStream = true,
  bufferOnly = false,
  prefixGate = null,
  bufferKeepaliveDelayMs = SSE_KEEPALIVE_MS,
  deferStreamEnd = false,
  signal,
  fetchImpl = globalThis.fetch,
  onUsage = null,
  onSchemaStats = null
}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, retryable: true, status: 0, reason: 'fetch unavailable', committed: false };
  }
  const action = isStream ? 'streamGenerateContent' : 'generateContent';
  const url = buildMagpieV1BetaUrl(baseUrl, model, effort, action);
  const bodyObj = unwrapV1InternalForMagpie(payload, { effort, onSchemaStats });

  let resp;
  try {
    const hostname = new URL(url).hostname;
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
    const transport = fetchImpl === globalThis.fetch && isLoopback ? sendMagpieHttpRequest : fetchImpl;
    resp = await transport(url, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify(bodyObj),
      signal
    });
  } catch (err) {
    return {
      ok: false,
      retryable: !signal?.aborted,
      transientRetryable: !signal?.aborted,
      status: 0,
      reason: err?.message || 'network error',
      committed: false
    };
  }

  if (!resp.ok) {
    let errText = '';
    try {
      errText = await resp.text();
    } catch {}
    let errMsg = errText.slice(0, 300);
    try {
      const parsedErr = errText ? JSON.parse(errText) : null;
      if (parsedErr?.error?.message) errMsg = String(parsedErr.error.message);
    } catch {}
    return {
      ok: false,
      retryable: isQuotaOrFailoverError(resp.status, errText),
      transientRetryable: isTransientRequestError(resp.status, errText),
      status: resp.status,
      reason: errMsg || `HTTP ${resp.status}`,
      retryAfterMs: parseRetryAfterMs(resp.headers),
      committed: false
    };
  }

  if (!isStream) {
    let rawText = '';
    try {
      rawText = await resp.text();
    } catch (err) {
      return {
        ok: false,
        retryable: !signal?.aborted,
        transientRetryable: !signal?.aborted,
        status: 0,
        reason: err?.message || 'read error',
        committed: false
      };
    }
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        ok: false,
        retryable: false,
        status: resp.status,
        reason: 'invalid JSON from Magpie',
        committed: false
      };
    }
    const inlineErr = extractInlineError(parsed);
    if (inlineErr) {
      return {
        ok: false,
        retryable: isQuotaOrFailoverError(inlineErr.code || resp.status, inlineErr.raw),
        transientRetryable: isTransientRequestError(inlineErr.code || resp.status, inlineErr.raw),
        status: inlineErr.code || resp.status,
        reason: inlineErr.message,
        retryAfterMs: parseRetryAfterMs(resp.headers),
        committed: false
      };
    }
    patchFunctionCallSignaturesInChunk(parsed);
    const hasFunctionCall = chunkHasFunctionCall(parsed);
    const promptTokens = Number(parsed?.usageMetadata?.promptTokenCount || 0);
    if (promptTokens > 0 && typeof onUsage === 'function') {
      try {
        await onUsage(promptTokens);
      } catch {}
    }
    if (bufferOnly) {
      return { ok: true, status: 200, committed: false, buffered: true, parsedJson: parsed, hasFunctionCall, promptTokens };
    }
    if (res && !res.destroyed && !res.writableEnded) {
      const outBuf = Buffer.from(JSON.stringify({ response: parsed }), 'utf8');
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(outBuf.length)
        });
      }
      res.end(outBuf);
    }
    return { ok: true, status: 200, committed: true };
  }

  // A valid upstream event may still be buffered. A heartbeat locks the HTTP status only.
  let sawValidChunk = false;
  let streamingThrough = !bufferOnly;
  let clientCommitted = false;
  let usageReported = false;
  let dataLines = [];
  let keepalive = null;
  let bufferKeepaliveTimer = null;
  let streamFailure = null;
  const bufferedChunks = [];
  let bufferedHasFunctionCall = false;
  let bufferedPromptTokens = 0;
  let bufferedText = '';
  let bufferedThought = '';
  let textOverflow = false;
  let bufferedFinishReason = '';
  let bufferedBlockReason = '';
  let bufferedBytes = 0;
  const deferredTailFrames = [];
  const deferredTailParsed = [];
  const startedAt = Date.now();
  const writable = () => res && !res.destroyed && !res.writableEnded;
  const committed = () => clientCommitted || Boolean(res?.headersSent);
  const heartbeat = () => {
    if (!signal?.aborted && writable() && !res.writableNeedDrain) res.write(': ag-keepalive\n\n');
  };
  const startSseHeadAndKeepalive = () => {
    if (!writable()) return;
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
    }
    if (!keepalive) keepalive = setInterval(heartbeat, SSE_KEEPALIVE_MS).unref();
  };
  const scheduleBufferKeepalive = () => {
    if (keepalive || bufferKeepaliveTimer || !writable() || !(bufferKeepaliveDelayMs > 0)) return;
    bufferKeepaliveTimer = setTimeout(() => {
      bufferKeepaliveTimer = null;
      if (signal?.aborted || streamingThrough || !writable()) return;
      startSseHeadAndKeepalive();
      heartbeat();
    }, bufferKeepaliveDelayMs).unref();
  };
  const deferTail = (frame, parsed) => {
    deferredTailFrames.push(frame);
    deferredTailParsed.push(parsed);
  };
  const releaseBufferToStream = (terminal, parsed) => {
    if (streamingThrough) return;
    clearTimeout(bufferKeepaliveTimer);
    streamingThrough = true;
    clientCommitted = true;
    startSseHeadAndKeepalive();
    if (terminal && deferStreamEnd) deferTail(bufferedChunks.pop(), parsed);
    for (const frame of bufferedChunks) if (writable()) res.write(frame);
    bufferedChunks.length = 0;
    bufferedThought = '';
    if (!deferStreamEnd) bufferedText = '';
  };

  const handleEventPayload = async (rawData) => {
    const trimmed = String(rawData || '').trim();
    if (!trimmed) return { done: false };
    if (trimmed === '[DONE]') return { done: true };
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { done: false };
    }
    const inlineErr = extractInlineError(parsed);
    if (inlineErr) {
      if (!committed()) {
        return {
          done: true,
          preCommitError: {
            ok: false,
            retryable: isQuotaOrFailoverError(inlineErr.code || 502, inlineErr.raw),
            transientRetryable: isTransientRequestError(inlineErr.code || 502, inlineErr.raw),
            status: inlineErr.code || 502,
            reason: inlineErr.message,
            retryAfterMs: parseRetryAfterMs(resp.headers),
            committed: false
          }
        };
      }
      streamFailure = { ok: false, committed: true, status: inlineErr.code || 502, reason: inlineErr.message };
      if (res && !res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: parsed.error })}\n\n`);
      }
      return { done: true };
    }
    sawValidChunk = true;
    patchFunctionCallSignaturesInChunk(parsed);
    if (bufferOnly && !bufferedHasFunctionCall && chunkHasFunctionCall(parsed)) {
      bufferedHasFunctionCall = true;
    }
    const promptTokens = Number(parsed?.usageMetadata?.promptTokenCount || 0);
    if (promptTokens > 0) bufferedPromptTokens = Math.max(bufferedPromptTokens, promptTokens);
    if (!usageReported && promptTokens > 0 && typeof onUsage === 'function') {
      usageReported = true;
      try {
        await onUsage(promptTokens);
      } catch {}
    }
    const frame = `data: ${JSON.stringify({ response: parsed })}\n\n`;
    const cand = parsed?.candidates?.[0];
    const finish = String(cand?.finishReason || '').trim();
    const terminal = finish && finish.toUpperCase() !== 'FINISH_REASON_UNSPECIFIED';
    if (terminal) bufferedFinishReason = finish;
    bufferedBlockReason ||= parsed?.promptFeedback?.blockReason || parsed?.promptFeedback?.blockReasonMessage || '';
    if (bufferOnly && (deferStreamEnd || (!streamingThrough && typeof prefixGate === 'function'))) {
      const parts = cand?.content?.parts;
      for (const part of Array.isArray(parts) ? parts : []) {
        if (typeof part?.text !== 'string') continue;
        if (part.thought) {
          if (!streamingThrough) bufferedThought += part.text.slice(0, 65536 - bufferedThought.length);
        } else if (!textOverflow) {
          const remaining = MAX_ACCUMULATED_TEXT_CHARS - bufferedText.length;
          bufferedText += part.text.slice(0, remaining);
          textOverflow = part.text.length > remaining;
        }
      }
    }
    if (streamingThrough) {
      if (!clientCommitted) {
        clientCommitted = true;
        startSseHeadAndKeepalive();
      }
      if (bufferOnly && deferStreamEnd && (terminal || deferredTailFrames.length)) deferTail(frame, parsed);
      else if (writable()) res.write(frame);
    } else {
      bufferedChunks.push(frame);
      if (typeof prefixGate === 'function') {
        bufferedBytes += Buffer.byteLength(frame);
        const decision = prefixGate({
          text: bufferedText, thought: bufferedThought, hasFunctionCall: bufferedHasFunctionCall,
          finishReason: bufferedFinishReason, blockReason: bufferedBlockReason,
          chunkCount: bufferedChunks.length, bufferedBytes, elapsedMs: Date.now() - startedAt
        });
        if (decision === 'stream') releaseBufferToStream(terminal, parsed);
        else scheduleBufferKeepalive();
      }
    }
    return { done: false };
  };

  try {
    if (resp.body) {
      for await (const line of iterateBodyLines(resp.body)) {
        if (signal?.aborted) break;
        if (line === '') {
          if (dataLines.length > 0) {
            const evRes = await handleEventPayload(dataLines.join('\n'));
            dataLines = [];
            if (evRes.preCommitError) return evRes.preCommitError;
            if (evRes.done) break;
          }
          continue;
        }
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        const evRes = await handleEventPayload(dataLines.join('\n'));
        if (evRes.preCommitError) return evRes.preCommitError;
      }
    } else if (typeof resp.text === 'function') {
      const full = await resp.text();
      for (const line of full.split(/\r?\n/)) {
        if (line === '' && dataLines.length > 0) {
          const evRes = await handleEventPayload(dataLines.join('\n'));
          dataLines = [];
          if (evRes.preCommitError) return evRes.preCommitError;
          if (evRes.done) break;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        const evRes = await handleEventPayload(dataLines.join('\n'));
        if (evRes.preCommitError) return evRes.preCommitError;
      }
    }
  } catch (err) {
    if (!committed() && !signal?.aborted) {
      return { ok: false, retryable: true, transientRetryable: true, status: 0,
        reason: err?.message || 'stream read error', committed: false };
    }
    streamFailure = { ok: false, committed: true, status: 502, reason: err?.message || 'stream interrupted' };
    if (!signal?.aborted && writable()) {
      res.write(`data: ${JSON.stringify({ error: { code: 502, message: 'Magpie stream interrupted' } })}\n\n`);
    }
  } finally {
    clearTimeout(bufferKeepaliveTimer);
    clearInterval(keepalive);
  }

  const anyCommitted = committed();
  if (signal?.aborted || streamFailure) {
    if (anyCommitted && writable()) res.end();
    return signal?.aborted ? { ok: false, status: 0, reason: 'client cancelled', committed: anyCommitted } : streamFailure;
  }
  if (!sawValidChunk) {
    const reason = 'empty SSE stream from Magpie';
    if (anyCommitted && writable()) res.end(`data: ${JSON.stringify({ error: { code: 502, message: reason } })}\n\n`);
    return { ok: false, retryable: !anyCommitted, status: 502, reason, committed: anyCommitted };
  }
  const success = { ok: true, status: 200, hasFunctionCall: bufferedHasFunctionCall, promptTokens: bufferedPromptTokens };
  if (!streamingThrough) {
    return { ...success, committed: false, buffered: true, streamedThrough: false, streamOpen: false,
      sseText: bufferedChunks.join('') };
  }
  if (bufferOnly && deferStreamEnd) {
    return { ...success, committed: true, streamedThrough: true, streamOpen: true,
      text: bufferedText, textOverflow, finishReason: bufferedFinishReason, blockReason: bufferedBlockReason,
      deferredTailFrames, deferredTailParsed };
  }
  if (writable()) res.end();
  return { ...success, committed: true, streamedThrough: bufferOnly, streamOpen: false };
}

export async function invokeMagpieWithQueue({
  candidates = [],
  baseUrl,
  apiKey,
  payload,
  res,
  isStream = true,
  bufferOnly = false,
  prefixGate = null,
  bufferKeepaliveDelayMs = SSE_KEEPALIVE_MS,
  deferStreamEnd = false,
  signal,
  fetchImpl = globalThis.fetch,
  cooldownMap = null,
  cooldownMs = 120_000,
  transientRetries = 2,
  retryDelayMs = 400,
  nowFn = Date.now,
  onUsage = null,
  onSchemaStats = null,
  onFailover = null
}) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && c.model) : [];
  if (list.length === 0) {
    return { ok: false, allExhausted: true, attempts: [], error: 'empty_queue', status: 400 };
  }

  const now = nowFn();
  const active = list.filter((c) => {
    if (!cooldownMap) return true;
    const entry = cooldownMap.get(c.model);
    return !entry || entry.until <= now;
  });

  if (active.length === 0) {
    return {
      ok: false,
      allExhausted: true,
      allInCooldown: true,
      attempts: [],
      error: 'all_candidates_in_cooldown',
      status: 429
    };
  }

  const attempts = [];
  let lastError = '';
  let lastStatus = 502;

  const maxSameModelRetries = Math.max(0, Math.min(5, Math.floor(Number(transientRetries) || 0)));
  const baseRetryDelay = Math.max(0, Math.floor(Number(retryDelayMs) || 0));

  for (let i = 0; i < active.length; i++) {
    const candidate = active[i];
    const nextCandidate = active[i + 1] || null;
    let result = null;

    for (let retryIdx = 0; retryIdx <= maxSameModelRetries; retryIdx++) {
      if (retryIdx > 0 && baseRetryDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, baseRetryDelay * retryIdx));
      }
      if (signal?.aborted) break;

      result = await invokeMagpieModel({
        baseUrl,
        apiKey,
        model: candidate.model,
        effort: candidate.effort || '',
        payload,
        res,
        isStream,
        bufferOnly,
        prefixGate,
        bufferKeepaliveDelayMs,
        deferStreamEnd,
        signal,
        fetchImpl,
        onUsage,
        onSchemaStats
      });

      attempts.push({
        model: candidate.model,
        effort: candidate.effort || '',
        ok: result.ok,
        status: result.status,
        reason: result.reason || ''
      });

      if (result.ok) {
        return {
          ok: true,
          usedCandidate: candidate,
          attempts,
          status: 200,
          committed: Boolean(result.committed),
          buffered: Boolean(result.buffered),
          streamedThrough: Boolean(result.streamedThrough),
          streamOpen: Boolean(result.streamOpen),
          text: result.text || '',
          textOverflow: Boolean(result.textOverflow),
          finishReason: result.finishReason || '',
          blockReason: result.blockReason || '',
          deferredTailFrames: result.deferredTailFrames || [],
          deferredTailParsed: result.deferredTailParsed || [],
          sseText: result.sseText || '',
          parsedJson: result.parsedJson || null,
          hasFunctionCall: Boolean(result.hasFunctionCall),
          promptTokens: Number(result.promptTokens || 0)
        };
      }
      if (result.committed || !result.transientRetryable || signal?.aborted) {
        break;
      }
    }

    if (!result) break;
    lastError = result.reason || `HTTP ${result.status || 502}`;
    lastStatus = result.status || 502;

    if (!signal?.aborted && !result.committed && result.retryable) {
      const waitMs = result.retryAfterMs || cooldownMs;
      const cooldownUntil = nowFn() + waitMs;
      if (cooldownMap) {
        const cooledAt = nowFn();
        cooldownMap.set(candidate.model, {
          until: cooldownUntil,
          cooledAt,
          lastProbedAt: cooledAt,
          failCount: 1,
          via: 'magpie',
          effort: candidate.effort || '',
          reason: lastError,
          status: lastStatus
        });
      }
      if (typeof onFailover === 'function') {
        try {
          onFailover({
            from: candidate,
            to: nextCandidate,
            status: lastStatus,
            reason: lastError,
            cooldownUntil
          });
        } catch {}
      }
      continue;
    }

    return {
      ok: false,
      committed: Boolean(result.committed),
      usedCandidate: candidate,
      attempts,
      error: lastError,
      status: lastStatus
    };
  }

  return {
    ok: false,
    allExhausted: true,
    committed: false,
    attempts,
    error: lastError,
    status: lastStatus
  };
}

export async function testMagpieModel({
  baseUrl,
  apiKey,
  model,
  effort = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000
}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, latencyMs: 0, preview: '', error: 'fetch unavailable' };
  }
  const url = buildMagpieV1BetaUrl(baseUrl, model, effort, 'generateContent');
  const t0 = Date.now();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
        generationConfig: { maxOutputTokens: 16, temperature: 0 }
      }),
      signal: ctrl ? ctrl.signal : undefined
    });
    const latencyMs = Date.now() - t0;
    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {}
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        latencyMs,
        preview: '',
        error: parsed?.error?.message || rawText.slice(0, 200) || `HTTP ${resp.status}`
      };
    }
    const inlineErr = extractInlineError(parsed);
    if (inlineErr) {
      return {
        ok: false,
        status: inlineErr.code || resp.status,
        latencyMs,
        preview: '',
        error: inlineErr.message
      };
    }
    const parts = Array.isArray(parsed?.candidates?.[0]?.content?.parts) ? parsed.candidates[0].content.parts : [];
    const preview = parts
      .filter((p) => typeof p?.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim()
      .slice(0, 80);
    return { ok: true, status: resp.status, latencyMs, preview: preview || 'OK', error: '' };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - t0,
      preview: '',
      error: err?.message || 'probe failed'
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
