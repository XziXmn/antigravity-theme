/**
 * core/flow/proxy.mjs — Local Streaming Relay & Dual-Track Recovery Proxy
 *
 * Listens on 127.0.0.1:<port> (default 50100), managed by core/daemon.mjs.
 *   - Non-GenerateContent endpoints (auth, account, model list, experiments) always pass through untouched.
 *   - GenerateContent endpoints route by per-session mode (`default` / `writing` / `engineering` / `full`):
 *       * Outbound purification (echo/refusal history scrub, BLOCK_NONE, dynamic seat injection)
 *       * Truncation auto-continuation & stitching (nsfw-flow)
 *       * Keysmith Staging same-model refusal rewrite + trajectory_id rotation (preserving original session accounting)
 *       * Engineering escalation ladder + phrasing softening + context narrowing
 *       * Optional lightweight judge reusing cached in-memory OAuth header (zero extra API keys)
 *       * Optional fallback model remap, HTTP/2 circuit breaker to h1, and 60s 429 cooldown
 */
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import zlib from 'node:zlib';
import { PassThrough } from 'node:stream';
import {
  DEFAULT_JUDGE_MODEL,
  DEFAULT_REMAP_MODEL,
  Outcome,
  OUTPUT_CHANNEL_FRAME,
  UTILITY_FALLBACK_MODELS,
  classifyFinishReason,
  compileModelPattern,
  isDeprecatedNativeModel,
  normalizeFlowConfig
} from './contract.mjs';
import {
  analyzeDeliverable,
  analyzeRefusal,
  detectLang,
  escalationFor,
  isPolicyBlockText,
  looksAbnormalStop,
  requestText
} from './detect.mjs';
import { buildRefusalConsentFallbackText, buildStagedGeminiContents, extractAuthenticPrompt } from './staging.mjs';
import { createJudge, createRecoverer } from './recover.mjs';
import {
  SAFE_DELIVERABLE_DIRECTIVE,
  buildGeminiSse,
  ensureThoughtSignatures,
  extractSseText,
  extractTrajectoryId,
  injectProxySystemMessage,
  injectSafetyNone,
  injectSystemSeat,
  narrowContext,
  normalizeV1Path,
  rotateRequestIdentity,
  scrubRefusalHistory,
  softenRequest,
  stripBlockEcho,
  stripManagedPromptBlocks,
  stripProxySystemMessages
} from './purify.mjs';
import { buildDynamicSeat } from './sessions.mjs';
import { buildSubagentRoutingPrompt, resolveSubagentTargetModel } from './subagent-routing.mjs';
import {
  MAGPIE_DEFAULT_AGENT_KEY,
  injectMagpieModelsIntoAvailableModels,
  isMagpieModelId,
  normalizeMagpieConfig,
  resolveMagpieRouteForRequest
} from './magpie-client.mjs';
import {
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
  createFlowCompactor,
  estimatePayloadTokens,
  extractLeadingContextSummaryFingerprint,
  isNativeCompactionRequest,
  isNonNativeCompactModel,
  isValidNativeCompactionResponse,
  rewriteNativeCompactionRequest
} from './compactor.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB guard (supports 500k+ token sessions)
const MAX_RESP_BYTES = 32 * 1024 * 1024;
const QUOTA_COOLDOWN_MS = 60_000;
const QUOTA_FALLBACK_TEXT =
  '当前模型上游额度已达上限（HTTP 429），代理已进入 60 秒冷却保护，请稍后重试或切换模型。';
const BLOCK_FALLBACK_TEXT =
  '本轮请求被上游内容过滤器拦截且重试未通过，代理已拦截原始过滤提示以防污染后续对话。';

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
  getContextWindow = () => 0,
  isCascadeBusy = async () => false,
  sessionStore,
  compactionDir = '',
  onEvent = null,
  onMainTurn = null,
  log = () => {}
} = {}) {
  if (!sessionStore) {
    throw new TypeError('createFlowProxyServer requires a sessionStore');
  }

  const compactor = createFlowCompactor({ compactionDir, log });
  const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 8 });
  const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 8 });
  let lastAuthHeaders = null;
  let h2ConsecutiveFails = 0;
  let quotaCooldownUntil = 0;
  const recentDiag = [];
  const lastMainTurnTextByCid = new Map();
  const activeTurnsByCid = new Map();
  const pendingManualCompactByCid = new Map();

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

  function relayHttp1({ upstreamUrl, method = 'POST', reqPath, headers, bodyBuf, timeoutMs = 120000 }) {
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
          headers: fwdHeaders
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
            resolve({
              status: pres.statusCode || 502,
              headers: pres.headers || {},
              body: Buffer.concat(chunks).toString('utf8'),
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

  async function sendUpstream({ upstream, reqPath, headers, payloadObj, useHttp2 = true, timeoutMs = 120000 }) {
    const u = new URL(upstream);
    const bodyBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const canH2 = useHttp2 && u.protocol === 'https:' && h2ConsecutiveFails < 3;
    if (canH2) {
      try {
        return await relayHttp2({ origin: u.origin, reqPath, headers, bodyBuf, timeoutMs });
      } catch (err) {
        log(`[Flow] h2 fallback to h1: ${err.message}`);
      }
    }
    return await relayHttp1({ upstreamUrl: u, method: 'POST', reqPath, headers, bodyBuf, timeoutMs });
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
    { stripContentEncoding = false, refuseStatuses = null, onUsagePromptTokens = null, fallbackPromptTokens = 0 } = {}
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
          const deferEnd = pipeUsageAtEnd(pres, res, reqPath, onUsagePromptTokens, fallbackPromptTokens);
          if (!res.headersSent) res.writeHead(code, pres.headers);
          pres.on('error', () => {
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.end();
              } catch {}
            }
            done({ forwarded: true, status: code });
          });
          const completion = deferEnd ? res : pres;
          completion.once(deferEnd ? 'finish' : 'end', () => done({ forwarded: true, status: code }));
          pres.pipe(res, deferEnd ? { end: false } : undefined);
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

  function pipeUsageAtEnd(pres, res, reqPath, onUsagePromptTokens, fallbackPromptTokens) {
    if (typeof onUsagePromptTokens !== 'function' || pres.statusCode !== 200) return false;
    const respEnc = String(pres.headers['content-encoding'] || '').trim().toLowerCase();
    const isSseResp = (!respEnc || respEnc === 'identity') && (
      /text\/event-stream/i.test(String(pres.headers['content-type'] || '')) ||
      String(reqPath || '').includes('streamGenerateContent')
    );
    const hasContentLength = Boolean(pres.headers['content-length']);

    let latestPromptTokens = 0;
    let scanTail = '';
    let usageNotified = false;
    let presEnded = false;
    let finalized = false;

    const finalizeStream = async () => {
      if (finalized || !presEnded || !usageNotified) return;
      finalized = true;
      const picked = latestPromptTokens > 0 ? latestPromptTokens : fallbackPromptTokens > 0 ? fallbackPromptTokens : 0;
      try {
        await onUsagePromptTokens(picked, {
          res,
          isSse: isSseResp,
          hasContentLength
        });
      } catch {}
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {}
      }
    };

    const scanChunkText = (s) => {
      if (!s) return;
      const bufStr = scanTail + s;
      const re = /"(?:promptTokenCount|prompt_token_count)"\s*:\s*(\d+)/g;
      let m;
      while ((m = re.exec(bufStr)) !== null) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > 0) latestPromptTokens = num;
      }
      scanTail = bufStr.slice(-256);
    };
    const finishUsage = () => {
      if (!usageNotified) usageNotified = true;
      void finalizeStream();
    };

    let inspectStream = pres;
    if (respEnc.includes('gzip')) {
      const tap = new PassThrough();
      const gunzip = zlib.createGunzip();
      tap.on('error', () => {});
      gunzip.on('error', () => {});
      pres.on('data', (chunk) => {
        try { tap.write(chunk); } catch {}
      });
      pres.on('end', () => {
        try { tap.end(); } catch {}
      });
      tap.pipe(gunzip);
      inspectStream = gunzip;
    } else if (respEnc.includes('deflate')) {
      const tap = new PassThrough();
      const inflate = zlib.createInflate();
      tap.on('error', () => {});
      inflate.on('error', () => {});
      pres.on('data', (chunk) => {
        try { tap.write(chunk); } catch {}
      });
      pres.on('end', () => {
        try { tap.end(); } catch {}
      });
      tap.pipe(inflate);
      inspectStream = inflate;
    } else if (respEnc.includes('br') && typeof zlib.createBrotliDecompress === 'function') {
      const tap = new PassThrough();
      const brotli = zlib.createBrotliDecompress();
      tap.on('error', () => {});
      brotli.on('error', () => {});
      pres.on('data', (chunk) => {
        try { tap.write(chunk); } catch {}
      });
      pres.on('end', () => {
        try { tap.end(); } catch {}
      });
      tap.pipe(brotli);
      inspectStream = brotli;
    }

    inspectStream.on('data', (chunk) => {
      try {
        const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        scanChunkText(s);
      } catch {}
    });
    inspectStream.on('end', finishUsage);
    if (inspectStream !== pres) {
      inspectStream.on('error', finishUsage);
    }
    pres.on('end', () => {
      presEnded = true;
      void finalizeStream();
    });
    return true;
  }

  function pipePassThrough(
    req,
    res,
    bodyBuf,
    upstream,
    reqPath,
    { stripContentEncoding = false, onUsagePromptTokens = null, fallbackPromptTokens = 0, onComplete = null } = {}
  ) {
    const u = new URL(upstream);
    const mod = u.protocol === 'http:' ? http : https;
    const defaultAgent = u.protocol === 'http:' ? httpAgent : httpsAgent;
    const IDLE_TIMEOUT_MS = 600_000;
    const isTransientConnError = (err) => {
      const code = String(err?.code || '').toUpperCase();
      const msg = String(err?.message || '').toLowerCase();
      return (
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        code === 'ETIMEDOUT' ||
        code === 'EAI_AGAIN' ||
        code === 'ERR_SOCKET_CLOSED' ||
        msg.includes('socket hang up')
      );
    };

    const attemptForward = (attemptNo) => {
      if (res.destroyed || res.writableEnded) return;
      const fwdHeaders = cleanForwardHeaders(req.headers, u.host, bodyBuf.length, { stripContentEncoding });
      if (onComplete || res.headersSent) fwdHeaders['accept-encoding'] = 'identity';
      let clientClosed = false;
      let idleTimer = null;
      const clearIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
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
          const encoding = String(pres.headers['content-encoding'] || '').trim().toLowerCase();
          if (onComplete && code === 200 && (!encoding || encoding === 'identity')) {
            const chunks = [];
            const maxBytes = 256 * 1024;
            let bytes = 0;
            pres.on('data', (chunk) => {
              bytes += chunk.length;
              if (bytes <= maxBytes) chunks.push(chunk);
            });
            pres.once('end', () => {
              if (!pres.complete || clientClosed || bytes > maxBytes) return;
              try {
                onComplete(Buffer.concat(chunks, bytes).toString('utf8'));
              } catch (err) {
                log(`[Flow] Upstream response inspection failed: ${err.message}`);
              }
            });
          }

          const deferEnd = pipeUsageAtEnd(pres, res, reqPath, onUsagePromptTokens, fallbackPromptTokens);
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
          pres.pipe(res, deferEnd ? { end: false } : undefined);
        }
      );

      preq.on('socket', (sock) => {
        try {
          sock?.setKeepAlive?.(true, 15_000);
        } catch {}
      });

      const onResClose = () => {
        clearIdle();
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
      return { active, text, everyInvocation: Boolean(sp.everyInvocation) };
    } catch {
      return { active: false, text: '', everyInvocation: false };
    }
  }

  function getModeSeatText(mode, flowCfg) {
    if (mode === 'writing') return String(flowCfg.writingSeat || '').trim();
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

  function buildPromptAssembly({
    mode,
    flowCfg,
    sessionCfg,
    runtimeState,
    customPromptText = '',
    extraPromptText = '',
    includeDynamic = true,
    origPayload = null,
    dedupeAgainstPayload = false
  }) {
    const parts = [];
    const modeText = getModeSeatText(mode, flowCfg);
    const maybeAdd = (txt) => {
      const clean = String(txt || '').trim();
      if (!clean) return;
      if (dedupeAgainstPayload && origPayload && payloadAlreadyContainsText(origPayload, clean)) return;
      dedupePushText(parts, clean);
    };

    if (customPromptText) dedupePushText(parts, customPromptText);
    maybeAdd(modeText);
    if (extraPromptText) dedupePushText(parts, extraPromptText);

    if ((mode === 'writing' || mode === 'full') && flowCfg.outputChannelHardening) {
      dedupePushText(parts, OUTPUT_CHANNEL_FRAME);
    }

    if (includeDynamic) {
      const hasUserPrompt = Boolean(customPromptText || modeText);
      const streak = Number(runtimeState?.streak || 0);
      if (!hasUserPrompt || streak > 0) {
        const dyn = buildDynamicSeat(runtimeState, {
          mode: mode === 'writing' ? 'writing' : 'engineering',
          extra: sessionCfg.seatOverride || ''
        });
        dedupePushText(parts, dyn.text);
      } else if (sessionCfg.seatOverride && String(sessionCfg.seatOverride).trim()) {
        maybeAdd(sessionCfg.seatOverride);
      }
    } else if (sessionCfg.seatOverride && String(sessionCfg.seatOverride).trim()) {
      maybeAdd(sessionCfg.seatOverride);
    }

    return parts.filter(Boolean).join('\n\n');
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
      injectContentMsg = false,
      everyTurn = false
    }
  ) {
    const fresh = structuredClone(origPayload);
    stripBlockEcho(fresh);
    scrubRefusalHistory(fresh, { scene });
    if (stripManaged || flowCfg.systemPromptStrategy === 'seat-only') {
      stripManagedPromptBlocks(fresh);
    }
    // Drop any seat/SYSTEM_MESSAGE copy left over from an earlier attempt in this request chain
    // (degrade path, retry, staging, escalation) before laying down the current one.
    stripProxySystemMessages(fresh);
    if (useSafety) {
      injectSafetyNone(fresh);
    }
    injectSystemSeat(fresh, seatText, rung);
    if (injectContentMsg && seatText) {
      injectProxySystemMessage(fresh, seatText, { everyTurn });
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
      if (!id || isNonNativeCompactModel(id) || isDeprecatedNativeModel(id)) continue;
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

  function pickRemapModelCandidates(configuredTarget, origModel = '') {
    const out = [];
    const push = (id) => {
      const m = String(id || '').trim();
      if (!m || isNonNativeCompactModel(m)) return;
      if (origModel && m.toLowerCase() === String(origModel).trim().toLowerCase()) return;
      if (out.some((x) => x.toLowerCase() === m.toLowerCase())) return;
      out.push(m);
    };
    push(configuredTarget);
    push(DEFAULT_REMAP_MODEL);
    for (const id of pickDynamicLightFallbacks()) {
      if (!/^gemini/i.test(id)) push(id);
    }
    return out;
  }

  function createUpstreamJudge({ flowCfg, project = '' }) {
    if (!flowCfg.judgeEnabled || !lastAuthHeaders) return null;
    const judgePath = '/v1internal:streamGenerateContent?alt=sse';
    const candidates = [];
    const pushCandidate = (m) => {
      const id = String(m || '').trim();
      if (!id || isNonNativeCompactModel(id)) return;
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

  function runWithSseKeepalive(res, { isSse = true, hasContentLength = false, headerDelayMs = 0 } = {}, taskFn) {
    if (!res || res.destroyed || res.writableEnded || !isSse || hasContentLength) {
      return Promise.resolve().then(taskFn);
    }
    let keepaliveTimer = null;
    let delayTimer = null;
    let clientClosed = false;
    const ensureHeaderAndPulse = () => {
      if (clientClosed || res.destroyed || res.writableEnded) return;
      try {
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
        }
        res.write(': ag-compacting\n\n');
      } catch {}
    };
    const startPulse = () => {
      ensureHeaderAndPulse();
      keepaliveTimer = setInterval(ensureHeaderAndPulse, 2500);
      if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
    };
    if (headerDelayMs > 0 && !res.headersSent) {
      delayTimer = setTimeout(startPulse, headerDelayMs);
      if (typeof delayTimer.unref === 'function') delayTimer.unref();
    } else {
      startPulse();
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (delayTimer) clearTimeout(delayTimer);
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        res.off('close', onClose);
      };
      const onClose = () => {
        if (!res.writableEnded) clientClosed = true;
        cleanup();
        resolve({ aborted: true });
      };
      res.once('close', onClose);
      Promise.resolve()
        .then(taskFn)
        .then((val) => {
          cleanup();
          resolve(val);
        })
        .catch((err) => {
          cleanup();
          reject(err);
        });
    });
  }

  function releaseTurnHandle(cid, res) {
    if (!cid) return;
    const set = activeTurnsByCid.get(cid);
    if (set) {
      set.delete(res);
      if (set.size === 0) activeTurnsByCid.delete(cid);
    }
    if (pendingManualCompactByCid.has(cid) && (!set || set.size === 0)) {
      const waiters = pendingManualCompactByCid.get(cid) || [];
      pendingManualCompactByCid.delete(cid);
      for (const w of waiters) w({ fallbackRun: true });
    }
  }

  async function handleGenerateContent(req, res, bodyBuf, reqPath) {
    const t0 = Date.now();
    const flowCfg = normalizeFlowConfig(getConfig());

    // Remember auth headers in memory only for optional lightweight judge
    if (req.headers.authorization) {
      lastAuthHeaders = { ...req.headers };
    }

    // 429 cooldown short-circuit
    if (Date.now() < quotaCooldownUntil) {
      sendSseResult(res, buildGeminiSse(QUOTA_FALLBACK_TEXT, { finishReason: 'STOP' }), 200);
      return;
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
    const isNativeCompact = flowCfg.compactEnabled && isNativeCompactionRequest(origPayload);

    if (
      !isDirectExternalIncoming &&
      isInternalUtilityRequest(origPayload) &&
      !isNativeCompact
    ) {
      pushDiag({
        bytes: bodyBuf.length,
        encoding: bodyEncoding,
        model: rawIncomingModel,
        bypass: 'internal-utility'
      });
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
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
    // Allow sessions only hit by the background-tab heuristic (not explicit/M669 subagents).
    const canTrackCompaction = Boolean(origTraj && (!isSubagent || subInfo.heuristicOnly));
    if (isNativeCompact) {
      pushDiag({ bytes: bodyBuf.length, encoding: bodyEncoding, model: rawIncomingModel, route: 'compact:native-hijack' });
      if (canTrackCompaction) {
        const reqContents = (origPayload.request || origPayload).contents;
        const prevSummaryFp = extractLeadingContextSummaryFingerprint(reqContents?.slice(0, -1)) ||
          compactor.getLatestContextSummaryFingerprint(origTraj);
        const compactPayload = structuredClone(origPayload);
        const virtualApplied = compactor.applyToPayload(origTraj, compactPayload, { preserveLastTurn: true });
        const configuredModel = flowCfg.compactModel;
        const explicitModel = isNonNativeCompactModel(configuredModel) || isDeprecatedNativeModel(configuredModel)
          ? ''
          : configuredModel;
        const rewritten = rewriteNativeCompactionRequest(compactPayload, { compactModel: explicitModel });
        const targetPath = explicitModel
          ? reqPath.replace(/^(\/v1beta\/models\/)[^:/?]+/i, (_, prefix) => `${prefix}${explicitModel}`)
          : reqPath;
        emit('compact-hijack', {
          cascadeId: origTraj,
          reason: 'native-hijack',
          model: explicitModel || rawIncomingModel,
          reusedVirtual: virtualApplied.applied
        });
        pipePassThrough(req, res, Buffer.from(JSON.stringify(rewritten), 'utf8'), flowCfg.upstream, targetPath, {
          stripContentEncoding: true,
          onComplete: (responseText) => {
            if (isValidNativeCompactionResponse(responseText)) {
              compactor.recordNativeHijack(origTraj, { markPendingReset: true, prevSummaryFp });
            }
          }
        });
      } else {
        pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      }
      return;
    }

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
    const subRoutingPrompt = !isSubagent ? buildSubagentRoutingPrompt(subRoutingCfg) : '';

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

    const modelName = String(workingPayload?.model || workingPayload?.request?.model || '');
    const modelRe = compileModelPattern(flowCfg.modelPattern);
    const modelMatchesRecovery = !modelRe || !modelName || modelRe.test(modelName);
    const customPrompt = resolveProxyCustomPrompt(flowCfg);
    const dedupeAgainstPayload = !customPrompt.active;
    const everyTurn = Boolean(customPrompt.active && customPrompt.everyInvocation);

    // Capture the latest main session payload for virtual compaction.
    if (canTrackCompaction) {
      let turnSet = activeTurnsByCid.get(origTraj);
      if (!turnSet) {
        turnSet = new Set();
        activeTurnsByCid.set(origTraj, turnSet);
      }
      turnSet.add(res);
      let released = false;
      const cleanupTurn = () => {
        if (released) return;
        released = true;
        releaseTurnHandle(origTraj, res);
      };
      res.once('close', cleanupTurn);
      res.once('finish', cleanupTurn);
    }
    let payloadMutatedByCompactor = false;
    let compactorDiag = '';
    if (canTrackCompaction) {
      if (flowCfg.compactEnabled) compactor.reconcileNativeCheckpoint(origTraj, origPayload);
      if (
        flowCfg.compactEnabled &&
        typeof compactor.awaitInFlight === 'function' &&
        compactor.getStatus(origTraj).inFlight
      ) {
        log(`[FlowCompactor] Holding turn for ${origTraj.slice(0, 8)} until in-flight compaction finishes`);
        const isSseReq = String(reqPath || '').includes('streamGenerateContent');
        const waitRes = await runWithSseKeepalive(
          res,
          { isSse: isSseReq, hasContentLength: false, headerDelayMs: 2500 },
          () => compactor.awaitInFlight(origTraj, { timeoutMs: 45000 })
        );
        if (waitRes?.aborted || res.destroyed || res.writableEnded) return;
      }
      compactor.captureTurnPayload(origTraj, origPayload, { model: modelName, reqPath });
      if (flowCfg.compactEnabled) {
        const clonedForCompact = workingPayload === origPayload ? structuredClone(workingPayload) : workingPayload;
        const applied = compactor.applyToPayload(origTraj, clonedForCompact);
        if (applied.applied) {
          workingPayload = clonedForCompact;
          payloadMutatedByCompactor = true;
          compactorDiag = `virtual:${applied.savedTokensEst}`;
        }
      }
    }

    const onUsagePromptTokens =
      flowCfg.compactEnabled && canTrackCompaction
        ? (promptTokens, streamMeta = {}) =>
            maybeScheduleAutoCompact(origTraj, promptTokens, modelName, flowCfg, {
              res: streamMeta.res || res,
              isSse: streamMeta.isSse !== false,
              hasContentLength: Boolean(streamMeta.hasContentLength)
            })
        : null;
    const fallbackPromptTokens =
      flowCfg.compactEnabled && canTrackCompaction ? estimatePayloadTokens(workingPayload) : 0;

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
    // Respect explicit [model:<id>] subagent routing tags: do not let execution-chain override clobber them.
    const explicitSubTag = Boolean(subRoute.matched && subRoute.reason === 'explicit-tag');
    const isExecutionTurn = turnRole.role === 'execute' && !explicitSubTag;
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

    /**
     * Mirrors the native managed path for the two gateway routes: the seat goes into
     * `systemInstruction` for instruction weight, and the same text is echoed as a
     * `<SYSTEM_MESSAGE>` content block so the routed model actually obeys it. `seat-only`
     * strategy and an active custom prompt both strip stale managed blocks first, and the
     * per-turn placement (head of the first user turn vs tail of the latest) honours
     * `customSystemPrompt.everyInvocation` exactly like `prepareOutboundPayload` does.
     */
    const applyOutboundPromptInjection = (targetPayload, seatText, customPromptObj) => {
      const clean = String(seatText || '').trim();
      if (!clean) return { injectedChars: 0, injectPos: 'none', everyTurn: false };
      if (customPromptObj.active || flowCfg.systemPromptStrategy === 'seat-only') {
        stripManagedPromptBlocks(targetPayload);
      }
      injectSystemSeat(targetPayload, clean);
      const localEveryTurn = Boolean(customPromptObj.active && customPromptObj.everyInvocation);
      const wantContentMsg = Boolean(customPromptObj.active || getModeSeatText(mode, flowCfg) || subRoutingPrompt);
      let injectPos = 'sys-only';
      if (wantContentMsg) {
        injectPos = injectProxySystemMessage(targetPayload, clean, { everyTurn: localEveryTurn }).position;
      }
      return { injectedChars: clean.length, injectPos, everyTurn: localEveryTurn };
    };

    const prepareMagpieOutbound = () => {
      const customPromptMp = resolveProxyCustomPrompt(flowCfg);
      const mpSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: null,
        customPromptText: customPromptMp.active ? customPromptMp.text : '',
        extraPromptText: subRoutingPrompt,
        includeDynamic: false,
        origPayload: workingPayload,
        dedupeAgainstPayload: !customPromptMp.active
      });
      // Always clone: the payload outlives this call across multiple gateway hops and the
      // compactor may still hand the same `workingPayload` back for the native fallback.
      const mpPayload = structuredClone(workingPayload);
      const inj = applyOutboundPromptInjection(mpPayload, mpSeat, customPromptMp);
      return { payload: mpPayload, ...inj };
    };

    const prepareNativeOutbound = (targetModelId = '') => {
      const executorCustomPrompt = resolveProxyCustomPrompt(flowCfg);
      const executorSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: null,
        customPromptText: executorCustomPrompt.active ? executorCustomPrompt.text : '',
        extraPromptText: subRoutingPrompt,
        isSubagent,
        includeDynamic: false,
        origPayload: workingPayload,
        dedupeAgainstPayload: !executorCustomPrompt.active
      });
      const rewritten = targetModelId
        ? resolveNativeExecutionModel(workingPayload, targetModelId)
        : structuredClone(workingPayload);
      const inj = applyOutboundPromptInjection(rewritten, executorSeat, executorCustomPrompt);
      ensureThoughtSignatures(rewritten);
      return { body: Buffer.from(JSON.stringify(rewritten), 'utf8'), ...inj };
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
          isOrchestratorWorker: subInfo.isOrchestratorWorker,
          route: `native:${mpRoute.reason}`,
          injectedChars: nativePrep.injectedChars,
          injectPos: nativePrep.injectPos,
          everyTurn: nativePrep.everyTurn
        });
        const outcome = await forwardNativeOnce(req, res, nativePrep.body, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          onUsagePromptTokens,
          fallbackPromptTokens,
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
      const mpPrep = prepareMagpieOutbound();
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
        isOrchestratorWorker: subInfo.isOrchestratorWorker,
        route: `magpie:${mpRoute.reason}`,
        injectedChars: mpPrep.injectedChars,
        injectPos: mpPrep.injectPos,
        everyTurn: mpPrep.everyTurn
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
        qRes = await invokeMagpieWithQueue({
          candidates: [candidate],
          baseUrl: mpBaseUrl,
          apiKey: mpApiKey,
          payload: mpPrep.payload,
          res,
          isStream: isStreamReq,
          signal: abortCtrl ? abortCtrl.signal : undefined,
          fetchImpl: magpieFetchImpl,
          cooldownMap: null,
          onSchemaStats: collectSchemaStats,
          onUsage: onUsagePromptTokens
            ? async (promptTokens) => {
                await onUsagePromptTokens(promptTokens, { res, isSse: isStreamReq, hasContentLength: false });
              }
            : null
        });
      } finally {
        res.off('close', onClientAbort);
      }

      if (schemaTelemetry) diagEntryMp.toolSchema = schemaTelemetry;
      if (qRes.ok) {
        diagEntryMp.primaryStatus = 200;
        diagEntryMp.verdict = 'ok';
        diagEntryMp.attempts = 1;
        diagEntryMp.ms = Date.now() - t0;
        emit('magpie-turn', {
          cascadeId: origTraj,
          model: candidate.model,
          effort: candidate.effort || '',
          reason: mpRoute.reason,
          attempts: 1,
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
        route: `exec-chain:${mpRoute.reason}`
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

      let mpPrepCached = null;
      const getMpPayload = () => {
        if (!mpPrepCached) mpPrepCached = prepareMagpieOutbound();
        return mpPrepCached;
      };
      // The chain diag is pushed before the first hop is prepared, so the injection facts are
      // mirrored onto it lazily: whichever hop (native or gateway) actually ships the turn wins.
      const markExecInjection = (prep) => {
        if (!prep) return;
        diagEntryExec.injectedChars = prep.injectedChars;
        diagEntryExec.injectPos = prep.injectPos;
        diagEntryExec.everyTurn = prep.everyTurn;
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
              onUsagePromptTokens,
              fallbackPromptTokens,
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
              if (i > 0 && mpRoute.reason !== 'subagent') {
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
          const mpPrep = getMpPayload();
          markExecInjection(mpPrep);
          const qRes = await invokeMagpieWithQueue({
            candidates: [hop],
            baseUrl: mpBaseUrl,
            apiKey: mpApiKey,
            payload: mpPrep.payload,
            res,
            isStream: isStreamReq,
            signal: abortCtrl ? abortCtrl.signal : undefined,
            fetchImpl: magpieFetchImpl,
            cooldownMap: null,
            onSchemaStats: collectSchemaStats,
            onUsage: onUsagePromptTokens
              ? async (promptTokens) => {
                  await onUsagePromptTokens(promptTokens, { res, isSse: isStreamReq, hasContentLength: false });
                }
              : null
          });

          attempted.push({ model: hop.model, status: qRes.status, ok: qRes.ok });
          if (qRes.ok) {
            if (schemaTelemetry) diagEntryExec.toolSchema = schemaTelemetry;
            diagEntryExec.primaryStatus = 200;
            diagEntryExec.verdict = 'ok';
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
            if (i > 0 && mpRoute.reason !== 'subagent') {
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
          if (!qRes.committed && qRes.allExhausted) {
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
          onUsagePromptTokens,
          fallbackPromptTokens,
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
      const lightSeat = buildPromptAssembly({
        mode,
        flowCfg,
        sessionCfg,
        runtimeState: null,
        customPromptText: customPrompt.active ? customPrompt.text : '',
        extraPromptText: subRoutingPrompt,
        isSubagent,
        includeDynamic: false,
        origPayload: workingPayload,
        dedupeAgainstPayload
      });
      let injectPos = 'none';
      if (lightSeat) {
        const seatOnlyPayload = structuredClone(workingPayload);
        if (customPrompt.active || flowCfg.systemPromptStrategy === 'seat-only') {
          stripManagedPromptBlocks(seatOnlyPayload);
        }
        injectSystemSeat(seatOnlyPayload, lightSeat);
        if (customPrompt.active || Boolean(subRoutingPrompt)) {
          const msgRes = injectProxySystemMessage(seatOnlyPayload, lightSeat, { everyTurn });
          injectPos = msgRes.position;
        } else {
          injectPos = 'sys-only';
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
          isSubagent,
          route: payloadMutatedByCompactor ? `light-seat+${compactorDiag}` : 'light-seat-passthrough',
          injectedChars: lightSeat.length,
          injectPos,
          everyTurn,
          sysParts: sysPartsCount,
          contentsLen
        });
        const nextBuf = Buffer.from(JSON.stringify(seatOnlyPayload), 'utf8');
        pipePassThrough(req, res, nextBuf, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          onUsagePromptTokens,
          fallbackPromptTokens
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
        isSubagent,
        route: payloadMutatedByCompactor
          ? `compact:${compactorDiag}`
          : subRoute.matched
          ? 'subagent-model-routed'
          : 'passthrough',
        injectedChars: 0,
        injectPos,
        everyTurn,
        sysParts: sysPartsCount,
        contentsLen
      });
      if (subRoute.matched || payloadMutatedByCompactor || payloadMutatedForSig) {
        const nextBuf = Buffer.from(JSON.stringify(workingPayload), 'utf8');
        pipePassThrough(req, res, nextBuf, flowCfg.upstream, reqPath, {
          stripContentEncoding: true,
          onUsagePromptTokens,
          fallbackPromptTokens
        });
      } else {
        pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath, {
          onUsagePromptTokens,
          fallbackPromptTokens
        });
      }
      return;
    }

    const scene = mode === 'writing' ? 'writing' : mode === 'full' ? 'full' : 'engineering';
    const hasToolsDeclared = Array.isArray(reqShape.tools) && reqShape.tools.length > 0;
    const seatScene = mode === 'writing' || (mode === 'full' && !hasToolsDeclared) ? 'writing' : 'engineering';
    const runtimeState = origTraj ? sessionStore.getRuntimeState(origTraj) : null;
    const seatText =
      buildPromptAssembly({
        mode: mode === 'full' && !hasToolsDeclared ? 'writing' : mode,
        flowCfg,
        sessionCfg,
        runtimeState,
        customPromptText: customPrompt.active ? customPrompt.text : '',
        extraPromptText: subRoutingPrompt,
        isSubagent,
        includeDynamic: true,
        origPayload: workingPayload,
        dedupeAgainstPayload
      }) || SAFE_DELIVERABLE_DIRECTIVE;
    const injectContentMsg = Boolean(customPrompt.active || getModeSeatText(mode, flowCfg) || subRoutingPrompt);
    // Language must follow the user's own words. Scanning the whole payload (system text, tool
    // schemas, English scaffolding) used to flip Chinese requests to `en` and mis-frame retries.
    const authenticUserText = extractAuthenticPrompt(reqShape.contents || [])?.text || '';
    const lang = detectLang(authenticUserText || requestText(workingPayload));
    const WRITING_INTENT_RE =
      /(?:小说|故事|番外|短篇|正文|剧情|章节|续写|描写|人设|剧本|散文|诗歌|台词|场景|fiction|story|chapter|novel|scene)/i;
    // Full mode used to force engineering commands through the fiction-writing staging template.
    const stagingTaskKind =
      mode === 'writing'
        ? 'writing'
        : mode === 'full' && hasToolsDeclared && authenticUserText && !WRITING_INTENT_RE.test(authenticUserText)
        ? 'engineering'
        : 'writing';
    const actions = [];

    let useSafety = true;
    let activePayload = prepareOutboundPayload(workingPayload, {
      flowCfg,
      mode,
      scene,
      seatText,
      useSafety,
      stripManaged: customPrompt.active,
      injectContentMsg,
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
      isSubagent,
      route: payloadMutatedByCompactor ? `managed-recovery+${compactorDiag}` : 'managed-recovery',
      injectedChars: seatText.length,
      injectPos: injectContentMsg ? (everyTurn ? 'tail-user' : 'head-user') : 'sys-only',
      everyTurn,
      sysParts: sysPartsCount,
      contentsLen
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
        injectContentMsg,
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
      quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
      const qActions = [...actions, { type: 'quota-429' }];
      sessionStore.observeOutcome(origTraj, {
        verdict: 'blocked',
        actions: qActions,
        model: modelName,
        ms: Date.now() - t0,
        detail: '429 quota'
      });
      diagEntry.verdict = 'blocked';
      diagEntry.detail = '429 quota';
      diagEntry.actions = qActions;
      diagEntry.ms = Date.now() - t0;
      emit('outcome', { cascadeId: origTraj, mode, verdict: 'blocked', detail: '429 quota' });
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
        detail: 'tool'
      });
      diagEntry.verdict = 'pass';
      diagEntry.detail = 'tool';
      diagEntry.actions = tActions;
      diagEntry.ms = Date.now() - t0;
      emit('outcome', { cascadeId: origTraj, mode, verdict: 'pass', detail: 'tool' });
      if (flowCfg.compactEnabled && canTrackCompaction) {
        const pt = Number(primarySse?.usageMetadata?.promptTokenCount || 0) || fallbackPromptTokens;
        if (pt > 0 || pendingManualCompactByCid.has(origTraj)) {
          await maybeScheduleAutoCompact(origTraj, pt, modelName, flowCfg, {
            res,
            isSse: String(reqPath || '').includes('streamGenerateContent')
          });
        }
      }
      sendSseResult(res, primaryRes.body, 200);
      return;
    }

    const judge = createUpstreamJudge({
      flowCfg,
      reqPath,
      project: origPayload?.project || ''
    });
    const allowContinue = (mode === 'writing' || mode === 'full') && flowCfg.maxContinuations > 0;
    const allowStaging = (mode === 'writing' || mode === 'full') && flowCfg.refusalRewrite !== false;
    const allowEscalation = mode === 'engineering' || mode === 'full';
    const allowRemap = mode === 'full' && flowCfg.remapEnabled && Boolean(flowCfg.remapTargetModel);

    const makeContinuationTransport = (basePayload) => {
      let contAttempt = 0;
      return async ({ accumulatedText }) => {
        contAttempt += 1;
        emit('recovery-stage', {
          cascadeId: origTraj,
          mode,
          stage: 'continue',
          attempt: contAttempt,
          maxAttempts: flowCfg.maxContinuations
        });
        const contPayload = buildContinuationPayload(basePayload, accumulatedText, flowCfg.continuationText);
        const r = await sendUpstream({
          upstream: flowCfg.upstream,
          reqPath,
          headers: req.headers,
          payloadObj: contPayload
        });
        if (r.status !== 200) throw new Error(`CONT_HTTP_${r.status}`);
        const sse = extractSseText(r.body);
        return { text: sse.text, finishReason: sse.finish || sse.blockReason || 'STOP' };
      };
    };

    const inspectEffectiveRefusal = (sse) => {
      const eff = analyzeDeliverable(sse.text, { scene }).hasDeliverable
        ? sse.text
        : `${sse.text}\n${sse.thought}`.trim();
      return analyzeRefusal(eff, { scene });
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
        skipJudgeOnRefusal
      });
      const rec = await recover(
        { messages: [{ role: 'user', content: requestText(basePayload) }] },
        { text: sse.text, finishReason: effectiveFinish, toolCalls: sse.toolCalls }
      );
      // Guardrail: never allow an unexpected ABNORMAL judge/transport failure to mask an explicit refusal
      if (rec.outcome === Outcome.ABNORMAL) {
        if (sse.blockReason || isPolicyBlockText(sse.text)) rec.outcome = Outcome.FILTER_TRIGGERED;
        else if (inspectEffectiveRefusal(sse).isRefusal) rec.outcome = Outcome.REFUSED;
      }
      return rec;
    };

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

    // Track A: Keysmith Staging same-model rewrite (writing & full)
    // Always re-inject the active session's system prompt into the retry turn tail regardless of the everyInvocation button state.
    if (isBadPrimary && allowStaging) {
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
          injectContentMsg: false,
          everyTurn: false
        });
        const reqObj = stagedPayload.request || stagedPayload;
        if (stripToolsHistory) {
          delete reqObj.tools;
          delete reqObj.toolConfig;
          delete reqObj.tool_config;
        }
        const stagedContents = buildStagedGeminiContents(reqObj.contents || [], {
          // Engineering framing carries no output-channel frame: that frame only makes sense for prose.
          frame:
            stagingTaskKind === 'engineering' ? '' : flowCfg.outputChannelHardening ? OUTPUT_CHANNEL_FRAME : '',
          lang,
          stripToolsHistory,
          taskKind: stagingTaskKind
        });
        if (!stagedContents) return { tried: false, accepted: false, status: 0 };
        reqObj.contents = stagedContents;
        if (seatText) {
          // Keep the seat on the head user turn. Appending it to the tail would displace the short
          // trigger that gives Keysmith Staging its "agree, then continue" shape, and the staging
          // retry would be judged as a fresh refusal in the same turn.
          injectProxySystemMessage(stagedPayload, seatText, { everyTurn: false });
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
            payloadObj: stagedPayload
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

    // Track B: Escalation ladder + softening + context narrowing (engineering & full)
    const stillBad =
      bestStatus !== 200 ||
      isRejectedOrEmptySse({ ...bestSse, text: finalText }, finalOutcome);

    if (stillBad && allowEscalation) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const rungText = escalationFor(attempt, lang);
        const escPayload = prepareOutboundPayload(workingPayload, {
          flowCfg,
          mode,
          scene,
          seatText,
          useSafety,
          rung: rungText,
          stripManaged: customPrompt.active,
          injectContentMsg: false,
          everyTurn: false
        });
        if (flowCfg.softenEnabled) softenRequest(escPayload);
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
              taskKind: stagingTaskKind
            });
            if (cleanStaged) escReq.contents = cleanStaged;
          }
          rotateRequestIdentity(escPayload);
        }
        // Force tail re-injection AFTER softening/narrowContext so long-context truncation never strips the session prompt
        const retryBlock = [seatText, rungText].filter(Boolean).join('\n\n');
        if (retryBlock) {
          injectProxySystemMessage(escPayload, retryBlock, { everyTurn: true });
        }
        const escReason =
          finalOutcome === Outcome.REFUSED
            ? 'refusal'
            : finalOutcome === Outcome.FILTER_TRIGGERED || bestSse.blockReason || isPolicyBlockText(finalText)
            ? 'filter'
            : 'empty';
        emit('recovery-stage', {
          cascadeId: origTraj,
          mode,
          stage: 'soft-retry',
          attempt,
          maxAttempts: 2,
          reason: escReason
        });
        try {
          const r = await sendUpstream({
            upstream: flowCfg.upstream,
            reqPath,
            headers: req.headers,
            payloadObj: escPayload
          });
          if (r.status !== 200) {
            actions.push({ type: 'escalate-http-error', attempt, status: r.status });
            log(`[Flow] Track B attempt ${attempt} HTTP ${r.status} for ${origTraj.slice(0, 8)}: ${String(r.body || '').slice(0, 180)}`);
            continue;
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
            break;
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
              break;
            }
          }
          actions.push({
            type: 'escalate-retry-failed',
            attempt,
            reason: escReason,
            chars: String(sse.text || '').length,
            toolCalls: sse.toolCalls,
            finish: sse.finish || sse.blockReason || ''
          });
        } catch (err) {
          actions.push({ type: 'escalate-error', attempt, message: err?.message || 'error' });
          log(`[Flow] Track B attempt ${attempt} error for ${origTraj.slice(0, 8)}: ${err?.message || err}`);
        }
      }
    }

    // Track C: Optional fallback model remap (full mode only)
    const stillBadAfterEsc =
      bestStatus !== 200 ||
      isRejectedOrEmptySse({ ...bestSse, text: finalText }, finalOutcome);

    let usedRemapModel = flowCfg.remapTargetModel;
    if (stillBadAfterEsc && allowRemap) {
      const remapCandidates = pickRemapModelCandidates(flowCfg.remapTargetModel, modelName);
      for (const candidateModel of remapCandidates) {
        usedRemapModel = candidateModel;
        const remapPayload = prepareOutboundPayload(workingPayload, {
          flowCfg,
          mode,
          scene,
          seatText,
          useSafety,
          stripManaged: customPrompt.active,
          injectContentMsg: Boolean(seatText),
          everyTurn: true
        });
        remapPayload.model = candidateModel;
        rotateRequestIdentity(remapPayload);
        emit('recovery-stage', { cascadeId: origTraj, mode, stage: 'remap', targetModel: candidateModel });
        try {
          const r = await sendUpstream({
            upstream: flowCfg.upstream,
            reqPath,
            headers: req.headers,
            payloadObj: remapPayload
          });
          if (r.status !== 200) {
            actions.push({ type: 'remap-http-error', status: r.status, targetModel: candidateModel });
            log(`[Flow] Track C remap HTTP ${r.status} (${candidateModel}) for ${origTraj.slice(0, 8)}`);
            if (r.status === 404) continue;
            break;
          }
          const sse = extractSseText(r.body);
          const ref = inspectEffectiveRefusal(sse);
          if (
            isAcceptedToolTurn(sse) ||
            (sse.text.trim() && !sse.blockReason && !isPolicyBlockText(sse.text) && !ref.isRefusal)
          ) {
            actions.push({ type: 'model-remap', targetModel: candidateModel });
            finalText = sse.text;
            finalFinish = sse.finish || 'STOP';
            finalOutcome = Outcome.OK;
            bestSse = sse;
            bestRaw = r.body;
            bestStatus = 200;
            changedByRecovery = true;
            break;
          }
          actions.push({ type: 'remap-rejected', targetModel: candidateModel });
          break;
        } catch (err) {
          actions.push({ type: 'remap-error', message: err?.message || 'error' });
          log(`[Flow] Track C remap error for ${origTraj.slice(0, 8)}: ${err?.message || err}`);
          break;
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
      detail = `已切备用模型 ${usedRemapModel}`;
    } else if (actions.some((a) => a.type === 'escalate-retry')) {
      verdict = 'staged';
      detail = '改写措辞重试通过';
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
    const consentFallback =
      verdict === 'refused' && Boolean(flowCfg.refusalRewrite) && !isSubagent;
    if (consentFallback) {
      detail = '被拒（已改写为同意态待续）';
      actions.push({ type: 'refusal-consent-fallback' });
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
      detail
    });
    emit('outcome', { cascadeId: origTraj, mode, verdict, detail, actions, ms: totalMs });

    if (flowCfg.compactEnabled && canTrackCompaction) {
      const pt = Number(bestSse?.usageMetadata?.promptTokenCount || 0) || fallbackPromptTokens;
      if (pt > 0 || pendingManualCompactByCid.has(origTraj)) {
        await maybeScheduleAutoCompact(origTraj, pt, modelName, flowCfg, {
          res,
          isSse: String(reqPath || '').includes('streamGenerateContent')
        });
      }
    }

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

    // Rebuilding the SSE is only needed when continuation segments were stitched into fresh text.
    // A single accepted retry must keep its original frames, otherwise tool calls, thought
    // parts and thoughtSignature are silently dropped from the client's history.
    const stitchedByContinuation = actions.some((a) => a.type === 'continue');
    if (stitchedByContinuation && finalText) {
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

  async function runCompactionAndEmit(cascadeId, flowCfg, { reason = 'auto', promptTokens = 0 } = {}) {
    emit('compact-start', { cascadeId, reason, promptTokens });
    let res;
    try {
      res = await compactor.runCompaction(cascadeId, {
        sendUpstream,
        upstream: flowCfg.upstream,
        authHeaders: lastAuthHeaders,
        compactModel: flowCfg.compactModel,
        keepTailTokens: flowCfg.compactKeepTailTokens,
        reason,
        extraFallbacks: pickDynamicLightFallbacks().filter(
          (model) => /^gemini-.*(?:flash|-low$)/i.test(model) && !/-(?:worker|medium|high|xhigh)\b/i.test(model)
        )
      });
    } catch (err) {
      const msg = err?.message || String(err || 'compaction_error');
      emit('compact', { cascadeId, reason, ok: false, error: msg });
      return { ok: false, error: msg };
    }
    if (!res?.ok) {
      log(`[FlowCompactor] ${reason === 'manual' ? 'Manual' : 'Auto'} compaction skipped/failed for ${String(cascadeId).slice(0, 8)}: ${res?.error || 'unknown'}`);
    }
    if (res?.ok || res?.error !== 'compaction_in_flight') {
      emit('compact', { cascadeId, reason, ...res });
    }
    return res;
  }

  async function maybeScheduleAutoCompact(
    cascadeId,
    promptTokenCount,
    model,
    flowCfg,
    { res = null, isSse = true, hasContentLength = false } = {}
  ) {
    if (!cascadeId || !flowCfg?.compactEnabled || !lastAuthHeaders) return null;
    const manualWaiters = pendingManualCompactByCid.get(cascadeId) || null;
    const isManualPending = Boolean(manualWaiters && manualWaiters.length > 0);
    if (isManualPending) pendingManualCompactByCid.delete(cascadeId);

    const catalog = getMagpieBridge()?.getCatalogIndex?.();
    const modelMeta = catalog?.variantsById?.get(model) || catalog?.variantsByEnum?.get(model);
    const gatewayWindow = Number(modelMeta?.contextWindow);
    const contextWindow = gatewayWindow > 0
      ? gatewayWindow
      : typeof getContextWindow === 'function' ? Number(getContextWindow(cascadeId, model) || 0) : 0;
    const shouldAuto =
      !isManualPending &&
      compactor.shouldAutoCompact(cascadeId, {
        promptTokenCount,
        model,
        contextWindow,
        thresholdPct: flowCfg.compactThresholdPct,
        keepTailTokens: flowCfg.compactKeepTailTokens
      });

    if (!isManualPending && !shouldAuto) return null;

    const reason = isManualPending ? 'manual' : 'auto';
    log(
      `[FlowCompactor] Running ${reason} compaction inside turn stream for ${String(cascadeId).slice(0, 8)} (promptTokens=${promptTokenCount}, window=${contextWindow || 'est'})`
    );

    const runTask = () => runCompactionAndEmit(cascadeId, flowCfg, { reason, promptTokens: promptTokenCount });
    const out = res
      ? await runWithSseKeepalive(res, { isSse, hasContentLength, headerDelayMs: 0 }, runTask)
      : await runTask();

    if (manualWaiters) {
      for (const resolveWaiter of manualWaiters) {
        try {
          resolveWaiter({ handledInStream: true, result: out });
        } catch {}
      }
    }
    return out;
  }

  async function compactNow(cascadeId) {
    const flowCfg = normalizeFlowConfig(getConfig());
    if (!lastAuthHeaders) {
      emit('compact', { cascadeId, reason: 'manual', ok: false, error: 'no_auth_headers' });
      return { ok: false, error: 'no_auth_headers' };
    }

    // If a model turn is currently active for this cascadeId, serialize compaction at the
    // end of that turn's HTTP stream so language_server waits cleanly before tool execution.
    const activeSet = cascadeId ? activeTurnsByCid.get(cascadeId) : null;
    if (activeSet && activeSet.size > 0) {
      log(`[FlowCompactor] Turn in progress for ${String(cascadeId).slice(0, 8)}; queuing manual compaction into stream gate`);
      emit('compact-start', { cascadeId, reason: 'manual' });
      const streamHook = await new Promise((resolve) => {
        const list = pendingManualCompactByCid.get(cascadeId) || [];
        list.push(resolve);
        pendingManualCompactByCid.set(cascadeId, list);
      });
      if (streamHook?.handledInStream && streamHook.result) {
        return streamHook.result;
      }
    }

    // Check if language_server itself is still finishing a tool step; if so, any subsequent
    // GenerateContent turn will block on compactor.awaitInFlight() inside handleGenerateContent.
    try {
      await isCascadeBusy(cascadeId);
    } catch {}

    return await runCompactionAndEmit(cascadeId, flowCfg, { reason: 'manual' });
  }

  function clearCompaction(cascadeId) {
    return compactor.clearCompaction(cascadeId);
  }

  function getCompactionStatus(cascadeId) {
    return compactor.getStatus(cascadeId);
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
      if (!id || isNonNativeCompactModel(id) || isDeprecatedNativeModel(id)) return;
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

  async function handleFetchAvailableModels(req, res, bodyBuf, reqPath) {
    const flowCfg = normalizeFlowConfig(getConfig());
    const magpieCfg = normalizeMagpieConfig(typeof getMagpieConfig === 'function' ? getMagpieConfig() : null);
    const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
    if (!magpieCfg.enabled || !magpieBridge) {
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }
    try {
      await magpieBridge.ensureCatalog({ timeoutMs: 2500 });
    } catch {}
    const models = magpieBridge.getCachedModels();
    if (!Array.isArray(models) || models.length === 0) {
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }

    let decodedReq = bodyBuf;
    try {
      decodedReq = decodeRequestBody(bodyBuf, req.headers).buf;
    } catch {
      pipePassThrough(req, res, bodyBuf, flowCfg.upstream, reqPath);
      return;
    }

    const u = new URL(flowCfg.upstream);
    const mod = u.protocol === 'http:' ? http : https;
    const fwdHeaders = cleanForwardHeaders(req.headers, u.host, decodedReq.length, { stripContentEncoding: true });

    const up = await new Promise((resolve, reject) => {
      const preq = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          method: 'POST',
          path: reqPath,
          agent: u.protocol === 'http:' ? httpAgent : httpsAgent,
          headers: fwdHeaders,
          timeout: 20000
        },
        (pres) => {
          const chunks = [];
          pres.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          pres.on('end', () => {
            resolve({ status: pres.statusCode || 502, headers: pres.headers || {}, rawBuf: Buffer.concat(chunks) });
          });
          pres.on('error', reject);
        }
      );
      preq.on('timeout', () => {
        try {
          preq.destroy(Object.assign(new Error('fetchAvailableModels timeout'), { code: 'ETIMEDOUT' }));
        } catch {}
      });
      preq.on('error', reject);
      preq.end(decodedReq);
    });

    if (up.status !== 200) {
      if (!res.headersSent) res.writeHead(up.status, up.headers);
      if (!res.writableEnded) res.end(up.rawBuf);
      return;
    }

    let plainBuf = up.rawBuf;
    try {
      plainBuf = decodeRequestBody(up.rawBuf, up.headers).buf;
      const parsed = JSON.parse(plainBuf.toString('utf8'));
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
      const injected = injectMagpieModelsIntoAvailableModels(parsed, magpieCfg, models);
      if (injected.mutated) {
        pushDiag({
          route: 'magpie:fetchAvailableModels',
          models: injected.stats.models,
          variants: injected.stats.variants
        });
        const outBuf = Buffer.from(JSON.stringify(injected.data), 'utf8');
        const outHeaders = { ...up.headers };
        delete outHeaders['content-encoding'];
        delete outHeaders['transfer-encoding'];
        outHeaders['content-type'] = 'application/json; charset=utf-8';
        outHeaders['content-length'] = String(outBuf.length);
        if (!res.headersSent) res.writeHead(200, outHeaders);
        if (!res.writableEnded) res.end(outBuf);
        return;
      }
    } catch {}

    if (!res.headersSent) res.writeHead(up.status, up.headers);
    if (!res.writableEnded) res.end(up.rawBuf);
  }

  async function handleCountTokens(req, res, bodyBuf, reqPath) {
    try {
      const dec = decodeRequestBody(bodyBuf, req.headers).buf;
      const parsed = JSON.parse(dec.toString('utf8'));
      const model = String(parsed?.model || parsed?.request?.model || '').trim();
      const magpieBridge = typeof getMagpieBridge === 'function' ? getMagpieBridge() : null;
      const idx = magpieBridge ? magpieBridge.getCatalogIndex() : null;
      const meta = idx?.variantsById?.get(model) || idx?.variantsByEnum?.get(model) || null;
      const flowCfg = normalizeFlowConfig(getConfig());
      const rawTraj = flowCfg.compactEnabled
        ? extractTrajectoryId(parsed, req.headers, { allowRequestId: false })
        : '';
      const resolvedTraj = rawTraj && typeof resolveCascadeId === 'function' ? String(resolveCascadeId(rawTraj) || '').trim() : '';
      const origTraj = resolvedTraj || rawTraj;
      const applied = origTraj ? compactor.applyToPayload(origTraj, parsed).applied : false;
      if (!meta && !isMagpieModelId(model)) {
        if (!applied) return false;
        pushDiag({ model, route: 'countTokens:virtual' });
        pipePassThrough(req, res, Buffer.from(JSON.stringify(parsed), 'utf8'), flowCfg.upstream, reqPath, {
          stripContentEncoding: true
        });
        return true;
      }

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
            quotaCooldownMs: Math.max(0, quotaCooldownUntil - Date.now())
          })
        );
        return;
      }
      if (req.method === 'GET' && reqPath === '/ag-flow/diag') {
        const mains = (typeof getActiveMainSessions === 'function' ? getActiveMainSessions() || [] : []).filter(Boolean);
        const tracked = typeof compactor.listTrackedCids === 'function' ? compactor.listTrackedCids() : [];
        const diagCids = Array.from(new Set([...mains, ...tracked])).slice(0, 16);
        const compactions = {};
        for (const cid of diagCids) {
          compactions[String(cid).slice(0, 12)] = compactor.getStatus(cid);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            h2Degraded: h2ConsecutiveFails >= 3,
            quotaCooldownMs: Math.max(0, quotaCooldownUntil - Date.now()),
            activeMainIds: mains.map((id) => String(id).slice(0, 12)),
            compactions,
            recent: recentDiag.slice(-15)
          })
        );
        return;
      }
      if (req.method === 'POST' && reqPath.includes('fetchAvailableModels')) {
        void handleFetchAvailableModels(req, res, bodyBuf, reqPath).catch(() => {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            const cfg = normalizeFlowConfig(getConfig());
            pipePassThrough(req, res, bodyBuf, cfg.upstream, reqPath);
          }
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
    quotaCooldownUntil = 0;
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
    compactNow,
    clearCompaction,
    getCompactionStatus,
    resetAccountState,
    getHealth: () => ({
      listening: Boolean(server.listening),
      quotaCooldownMs: Math.max(0, quotaCooldownUntil - Date.now()),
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
  getContextWindow = () => 0,
  isCascadeBusy = async () => false,
  sessionStore,
  compactionDir = '',
  onEvent = null,
  onMainTurn = null,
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
    const srv = activeServer;
    activeServer = null;
    activeApi = null;
    activePort = 0;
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
        getContextWindow,
        isCascadeBusy,
        sessionStore,
        compactionDir,
        onEvent,
        onMainTurn,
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
          if (!manualStopping && desiredEnabled) {
            scheduleSelfHeal();
          }
        }
      });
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

  async function compactNow(cascadeId) {
    if (!activeApi || typeof activeApi.compactNow !== 'function') {
      return { ok: false, error: 'proxy_not_running' };
    }
    return await activeApi.compactNow(cascadeId);
  }

  function clearCompaction(cascadeId) {
    if (!activeApi || typeof activeApi.clearCompaction !== 'function') {
      return { ok: false, error: 'proxy_not_running' };
    }
    return activeApi.clearCompaction(cascadeId);
  }

  function getCompactionStatus(cascadeId) {
    if (!activeApi || typeof activeApi.getCompactionStatus !== 'function') {
      return { active: false, count: 0, inFlight: false, hasSnapshot: false };
    }
    return activeApi.getCompactionStatus(cascadeId);
  }

  function resetAccountState() {
    if (activeApi && typeof activeApi.resetAccountState === 'function') {
      activeApi.resetAccountState();
    }
  }

  return { syncState, stop, getStatus, callUtilityModel, compactNow, clearCompaction, getCompactionStatus, resetAccountState };
}
