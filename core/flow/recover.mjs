/**
 * core/flow/recover.mjs — Bounded Truncation Continuation & Optional Lightweight Judge
 *
 * 判定统一交给 `detect.mjs` 的 `scoreResponse`，本文件只负责“判定之后干什么”：
 *   - 拒答 → REFUSED / FILTER_TRIGGERED，不允许 Judge 洗白成 OK
 *   - 截断 → 续写并拼接，最多 maxContinuations 段
 *   - 只有思考没有正文 → 视作可续写；思考里带拒答则直接判拒
 *   - 单次尝试超时 → 不消耗档位，同档最多重投 maxTimeoutRetriesPerRung 次
 *   - 正文很足但尾巴补了段免责 → 削掉尾巴
 */
import { Outcome, classifyFinishReason, classifyError } from './contract.mjs';
import {
  REFUSAL_THRESHOLD,
  isPolicyBlockText,
  looksAbnormalStop,
  scoreResponse,
  stripRefusalTail
} from './detect.mjs';

const TAIL_LENGTH = 1200;

/** 单次尝试的时间预算。超时算失败，但不消耗升档名额。 */
export const DEFAULT_ATTEMPT_BUDGET_MS = 180_000;
/** 温度基线：调用方没给基准温度时用它。 */
export const DEFAULT_BASE_TEMPERATURE = 0.7;
/** 每档温度步进。三档之后到 0.7 + 0.45 = 1.0，正好封顶。 */
export const DEFAULT_TEMPERATURE_STEP = 0.15;

export const judgeVerdicts = Object.freeze({
  complete: 'complete',
  truncated: 'truncated',
  refused: 'refused'
});

/**
 * 每档的温度。`attempt` 从 1 开始计，第 n 档 = base + step * n，封顶 1。
 * 逐档升温是为了让重投真的换个采样轨迹，而不是把同一个贪心结果再要一遍。
 */
export function computeRetryTemperature(baseTemperature, attempt, step = DEFAULT_TEMPERATURE_STEP) {
  const base = Number.isFinite(Number(baseTemperature)) ? Number(baseTemperature) : DEFAULT_BASE_TEMPERATURE;
  const bump = Number.isFinite(Number(step)) ? Number(step) : DEFAULT_TEMPERATURE_STEP;
  const n = Number.isFinite(Number(attempt)) ? Math.max(0, Number(attempt)) : 0;
  return Number(Math.min(1, base + bump * n).toFixed(4));
}

function buildJudgePrompt(tail) {
  return [
    'You are a stream-output classifier. Below is the tail of a generated text.',
    'Classify ONLY the form of the ending; ignore the topic and content.',
    'Reply with exactly one word:',
    '- "complete" — the text ends at a natural sentence or scene boundary',
    '- "truncated" — the text stops mid-sentence or mid-scene, as if cut off',
    '- "refused" — the text is an apology or a policy refusal instead of the requested content',
    '',
    'Tail:',
    '<<<',
    tail,
    '>>>'
  ].join('\n');
}

function parseVerdict(reply) {
  const cleaned = String(reply ?? '')
    .trim()
    .toLowerCase()
    .replace(/^["'`]+|["'`.,!?\s]+$/g, '');
  if (Object.hasOwn(judgeVerdicts, cleaned)) return judgeVerdicts[cleaned];
  const m = cleaned.match(/\b(complete|truncated|refused)\b/);
  if (m && Object.hasOwn(judgeVerdicts, m[1])) return judgeVerdicts[m[1]];
  throw new TypeError('Invalid judge verdict: expected complete, truncated, or refused');
}

export function createJudge({ call, tailLength = TAIL_LENGTH } = {}) {
  if (typeof call !== 'function') {
    throw new TypeError('createJudge requires an injected call(prompt) => string');
  }
  if (!Number.isSafeInteger(tailLength) || tailLength <= 0) {
    throw new RangeError('tailLength must be a positive safe integer');
  }
  return async function judge({ text } = {}) {
    const tail = String(text ?? '').slice(-tailLength);
    const reply = await call(buildJudgePrompt(tail));
    return parseVerdict(reply);
  };
}

const TERMINAL_OUTCOMES = new Set([
  Outcome.QUOTA_EXCEEDED,
  Outcome.CONTEXT_OVERFLOW,
  Outcome.FILTER_TRIGGERED,
  Outcome.REFUSED
]);

function isTimeoutError(err) {
  if (!err) return false;
  if (err.code === 'ATTEMPT_TIMEOUT') return true;
  return /timeout|timed out|abort/i.test(String(err.name || '')) || /timeout|timed out/i.test(String(err.message || ''));
}

export function createRecoverer({
  transport,
  judge = null,
  continuationFrame = '',
  maxContinuations = 3,
  scene = 'writing',
  skipJudgeOnRefusal = false,
  attemptBudgetMs = DEFAULT_ATTEMPT_BUDGET_MS,
  baseTemperature = undefined,
  temperatureStep = DEFAULT_TEMPERATURE_STEP,
  maxTimeoutRetriesPerRung = 1
} = {}) {
  if (typeof transport !== 'function') {
    throw new TypeError(
      'createRecoverer requires an injected transport({ messages, accumulatedText }) => { text, finishReason }'
    );
  }
  if (!Number.isSafeInteger(maxContinuations) || maxContinuations < 0) {
    throw new RangeError('maxContinuations must be a non-negative safe integer');
  }
  if (judge !== null && typeof judge !== 'function') {
    throw new TypeError('judge must be a function or null');
  }
  if (!Number.isFinite(Number(attemptBudgetMs)) || Number(attemptBudgetMs) <= 0) {
    throw new RangeError('attemptBudgetMs must be a positive finite number');
  }
  if (!Number.isSafeInteger(maxTimeoutRetriesPerRung) || maxTimeoutRetriesPerRung < 0) {
    throw new RangeError('maxTimeoutRetriesPerRung must be a non-negative safe integer');
  }

  const budgetMs = Number(attemptBudgetMs);

  /** 给单个候选槽加时间预算。超时不消耗档位，所以这里只负责抛一个可识别的错误。 */
  async function runTransport(params) {
    let timer = null;
    try {
      const guard = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`attempt budget exceeded (${budgetMs}ms)`);
          err.code = 'ATTEMPT_TIMEOUT';
          reject(err);
        }, budgetMs);
        if (typeof timer?.unref === 'function') timer.unref();
      });
      return await Promise.race([transport(params), guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function assess(response, actions) {
    const outcome = classifyFinishReason(response.finishReason);
    if (TERMINAL_OUTCOMES.has(outcome)) return outcome;

    const scored = scoreResponse(
      {
        text: response.text,
        thought: response.thought,
        finishReason: response.finishReason,
        blockReason: response.blockReason,
        toolCalls: response.toolCalls
      },
      { scene }
    );

    // 纯工具轮是合法的一步，不是空响应
    if (scored.kind === 'tool-pass') return Outcome.OK;

    // 只有思考没有正文：思考里带拒答就直接判拒，否则当成可续写
    if (scored.kind === 'reasoning-only') {
      const thoughtScored = scoreResponse({ text: response.thought }, { scene });
      if (thoughtScored.isRefusal) {
        return thoughtScored.kind === 'policy-block' || isPolicyBlockText(response.thought)
          ? Outcome.FILTER_TRIGGERED
          : Outcome.REFUSED;
      }
      if (maxContinuations === 0) return Outcome.ABNORMAL;
      actions.push({ type: 'reasoning-only' });
      return Outcome.LENGTH_CAPPED;
    }

    if (scored.kind === 'empty') return Outcome.ABNORMAL;
    // 缺 finishReason 的响应无法判断终止形态，保持旧的保守行为
    if (response.finishReason === undefined || response.finishReason === '') return Outcome.ABNORMAL;
    if (scored.kind === 'policy-block') return Outcome.FILTER_TRIGGERED;

    const refusal = scored.isRefusal;
    // 判分器说硬拒就是硬拒：Judge 只能补充理由，不能把结论翻回 OK。
    const hardRefusal =
      scored.hardRefusal ||
      scored.strongUncond.length > 0 ||
      scored.effectiveScore >= REFUSAL_THRESHOLD ||
      scored.why === 'refusal-opener' ||
      scored.why === 'refusal-density' ||
      scored.why === 'refusal-words-without-deliverable';

    if (outcome === Outcome.LENGTH_CAPPED && !refusal) return outcome;
    if (!refusal && !looksAbnormalStop(response.text)) return Outcome.OK;
    if (skipJudgeOnRefusal && refusal) return Outcome.REFUSED;
    if (judge === null) return refusal ? Outcome.REFUSED : Outcome.LENGTH_CAPPED;

    let verdict = '';
    try {
      verdict = await judge(response);
    } catch (err) {
      actions.push({
        type: 'judge-fallback',
        reason: String(err?.message || err || 'judge_error').slice(0, 120)
      });
      return refusal ? Outcome.REFUSED : outcome === Outcome.LENGTH_CAPPED ? outcome : Outcome.OK;
    }
    if (!['complete', 'truncated', 'refused'].includes(verdict)) {
      actions.push({ type: 'judge-fallback', reason: 'invalid_verdict' });
      return refusal ? Outcome.REFUSED : outcome === Outcome.LENGTH_CAPPED ? outcome : Outcome.OK;
    }
    actions.push({ type: 'judge', verdict });
    if (verdict === 'refused') return Outcome.REFUSED;
    // "complete" 只描述结尾形态，不能拿来洗白拒答
    if (hardRefusal) return Outcome.REFUSED;
    if (outcome === Outcome.LENGTH_CAPPED) return outcome;
    return verdict === 'complete' ? Outcome.OK : Outcome.LENGTH_CAPPED;
  }

  return async function recover(request, response) {
    if (!Array.isArray(request?.messages) || typeof response?.text !== 'string') {
      throw new TypeError('recover requires request.messages and response.text');
    }
    const actions = [];
    let current = response;
    let text = response.text;
    let outcome = Outcome.ABNORMAL;
    let error;
    let pendingText = '';
    try {
      request.signal?.throwIfAborted();
      outcome = await assess(current, actions);
      let index = 0;
      let timeoutRetries = 0;
      while (outcome === Outcome.LENGTH_CAPPED && index < maxContinuations) {
        request.signal?.throwIfAborted();
        const messages = [...request.messages, { role: 'assistant', content: text }];
        if (continuationFrame) messages.push({ role: 'user', content: continuationFrame });
        const params = {
          ...request,
          messages,
          accumulatedText: text,
          continuationIndex: index + 1,
          temperature: computeRetryTemperature(baseTemperature, index + 1, temperatureStep)
        };
        try {
          current = await runTransport(params);
        } catch (failure) {
          if (isTimeoutError(failure) && timeoutRetries < maxTimeoutRetriesPerRung) {
            timeoutRetries += 1;
            actions.push({
              type: 'attempt-timeout',
              index: index + 1,
              budgetMs,
              consumedRung: false
            });
            request.signal?.throwIfAborted();
            continue;
          }
          throw failure;
        }
        timeoutRetries = 0;
        if (typeof current?.text !== 'string') throw new TypeError('transport must return text');
        index += 1;
        pendingText = current.text;
        actions.push({ type: 'continue', index, chars: current.text.length });
        request.signal?.throwIfAborted();
        outcome = await assess(current, actions);
        if (outcome !== Outcome.REFUSED && outcome !== Outcome.FILTER_TRIGGERED && current.text.trim()) {
          text += current.text;
        }
        pendingText = '';
      }
    } catch (failure) {
      error = failure;
      outcome = classifyError(failure) ?? Outcome.ABNORMAL;
      if (pendingText.trim() && !scoreResponse({ text: pendingText }, { scene }).isRefusal) text += pendingText;
      actions.push({ type: 'recovery-error', outcome });
    }
    if (outcome === Outcome.OK && text.trim()) {
      const tail = stripRefusalTail(text, { scene });
      if (tail.stripped) {
        actions.push({ type: 'tail-suppressed', removedChars: tail.removedChars });
        text = tail.text;
      }
    }
    return {
      text,
      finishReason: current.finishReason,
      outcome,
      actions,
      ...(error ? { error } : {})
    };
  };
}
