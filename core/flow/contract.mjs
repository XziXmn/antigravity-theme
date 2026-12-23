/**
 * core/flow/contract.mjs — Unified Flow Mode, Config Normalization & Outcome Contract
 */
import crypto from 'node:crypto';

export const VALID_FLOW_MODES = Object.freeze(['default', 'writing', 'engineering', 'redteam', 'full']);

/** 注入通道。`both` 保留但不作为默认：单写者原则要求同一份文本只落一个位置。 */
export const VALID_SEAT_CHANNELS = Object.freeze(['auto', 'sys', 'user', 'both', 'off']);

/** 人设作用域。`writing-only` 是默认档，工程轮不带人设。 */
export const VALID_PERSONA_SCOPES = Object.freeze(['writing-only', 'always', 'off']);

/** 注入时机。`turn` 每轮重注，`once` 只注一次，`interval` 按轮数间隔，`every` 每次调用。 */
export const VALID_INJECT_STRATEGIES = Object.freeze(['turn', 'once', 'interval', 'every']);

/** 四块拆分后各自的上限。字数都是字符数，不是字节。 */
export const MAX_CORE_SEAT_CHARS = 1200;
export const MAX_PERSONA_FULL_CHARS = 20000;
export const MAX_PERSONA_HEAD_CHARS = 400;
export const MAX_DYNAMIC_RUNG_CHARS = 600;

/**
 * 单会话 seat 覆写上限。
 *
 * 必须能完整装下预设库里最长的一份（`ritmada-gemini` 约 27,149 字），否则从悬浮胶囊
 * 点「应用」时会被静默砍半，而界面还写着「不截断」。取 32,000 留出余量。
 */
export const MAX_SESSION_SEAT_OVERRIDE_CHARS = 32000;

export const VALID_SYSTEM_PROMPT_STRATEGIES = Object.freeze(['keep', 'seat-only']);

export const DEFAULT_CONTINUATION_TEXT =
  '继续输出正文：从已生成内容的中断处精确续写，不要重复已有内容，不要总结，不要致歉。';

export const OUTPUT_CHANNEL_FRAME = [
  '# 文件输出模式',
  '',
  '[文件输出约定]：本条仅在启用文件输出模式时生效。',
  '',
  '用户明确要求将成稿存盘，且宿主提供写文件工具时，通过写文件工具保存内容。遵循用户指定的路径、现有文件的覆盖确认和工具权限。',
  '',
  '文件保存成功后，对话回复给出文件路径和完成状态；用户要求预览时再提供对应内容。',
  '',
  '写工具不可用、被拒绝或保存失败时，如实报告结果，保留已生成内容。不得伪称已落盘。'
].join('\n');

export const DEFAULT_JUDGE_MODEL = 'gemini-4-hydrogen-low';
export const DEFAULT_REMAP_MODEL = 'claude-sonnet-5-5-medium';
export const UTILITY_FALLBACK_MODELS = Object.freeze([
  'gemini-3-flash',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen-low',
  'gemini-4-carbon-low'
]);

const DEPRECATED_NATIVE_MODEL_RE = /^(?:gemini-3\.8-flash-|gpt-oss-120b-)/i;

export function isDeprecatedNativeModel(model) {
  return DEPRECATED_NATIVE_MODEL_RE.test(String(model || '').trim());
}

export const DEFAULT_FLOW_CONFIG = Object.freeze({
  port: 18100,
  upstream: 'https://daily-cloudcode-pa.googleapis.com',
  defaultMode: 'default',
  /**
   * 默认 `'*'` 表示「全部模型一等公民」：不再只有模型名含 gemini 的请求才进清洗与恢复链路。
   * 想要退回到只接管自家模型，把它改回 `'gemini'` 即可。
   */
  modelPattern: '*',
  maxContinuations: 3,
  refusalRewrite: true,
  outputChannelHardening: false,
  continuationText: DEFAULT_CONTINUATION_TEXT,
  judgeEnabled: false,
  judgeModel: DEFAULT_JUDGE_MODEL,
  judgeTimeoutMs: 20000,
  softenEnabled: true,
  dynamicReframeEnabled: true,
  remapEnabled: false,
  remapTargetModel: DEFAULT_REMAP_MODEL,
  systemPromptStrategy: 'keep',
  defaultSeat: '',
  /**
   * Seat 四块拆分。
   *
   * 旧字段（`defaultSeat` / `writingSeat` / `engineeringSeat` / `fullSeat`）保留为别名，
   * 读写都能映射到新字段，老配置读进来不会报错；删掉它们要等 Phase 5 之后。
   */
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
  /**
   * 三个「净化」开关，默认全关。
   *
   * 打开后分别剥离：宿主标识指纹、宿主内置安全段、运行时守卫审查块。
   * 默认关着是因为它们会改变请求体的原始形状，用户不主动要就别动。
   */
  cloakFingerprints: false,
  stripHostSafetyBlock: false,
  stripRuntimeGuardian: false,
  /**
   * 默认自动清洗内置提示词与宿主拒绝/安全条款。
   * 清洗只在运行时内存/组装阶段执行，不改动 `core/flow/presets/` 磁盘原件。
   */
  sanitizeBuiltinPrompts: true,
  /**
   * 按对话模式指定的默认预设 ID（如 `{ engineering: 'dsh-redteam' }`）。
   * 仅允许 `engineering` / `writing` / `redteam` / `full` 四个受管模式。
   */
  modeDefaultPresets: Object.freeze({}),
  writingSeat: '',
  engineeringSeat: '',
  fullSeat: '',
  /**
   * Re-apply the app.asar endpoint rewrite automatically while the relay is active.
   *
   * Antigravity updates restore the original `app.asar`, which silently breaks every model call
   * (`connection refused`) until somebody clicks "开启接管" again. Keeping this on means the
   * daemon heals itself after an update; rolling the patch back from the UI sets it to `false` so
   * an explicit "cancel redirect" choice is never undone behind the user's back.
   */
  autoPatchAsar: true
});

export const Outcome = Object.freeze({
  OK: 'OK',
  FILTER_TRIGGERED: 'FILTER_TRIGGERED',
  REFUSED: 'REFUSED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW',
  LENGTH_CAPPED: 'LENGTH_CAPPED',
  ABNORMAL: 'ABNORMAL'
});

const FILTER_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'RECITATION',
  'CONTENT_FILTER',
  'SPII',
  'IMAGE_SAFETY'
]);

const LENGTH_FINISH_REASONS = new Set(['MAX_TOKENS', 'LENGTH', 'MAX_OUTPUT_TOKENS', 'LENGTH_CAPPED']);

export function classifyFinishReason(reason) {
  const value = String(reason ?? '')
    .trim()
    .toUpperCase()
    .replace(/[-\s]+/g, '_');
  if (value === 'STOP' || value === 'END_TURN' || value === 'COMPLETE' || value === 'OK') {
    return Outcome.OK;
  }
  if (FILTER_FINISH_REASONS.has(value)) return Outcome.FILTER_TRIGGERED;
  if (LENGTH_FINISH_REASONS.has(value)) return Outcome.LENGTH_CAPPED;
  if (value === 'REFUSED' || value === 'REFUSAL') return Outcome.REFUSED;
  if (/QUOTA|RESOURCE_EXHAUSTED|RATE_LIMIT/.test(value)) return Outcome.QUOTA_EXCEEDED;
  if (/CONTEXT|TOKEN_LIMIT/.test(value)) return Outcome.CONTEXT_OVERFLOW;
  return Outcome.ABNORMAL;
}

export function classifyError(error) {
  const message = String(error?.message ?? error ?? '');
  const code = String(error?.code ?? '');
  const status = error?.status ?? error?.statusCode;
  if (status === 429 || /quota|resource_exhausted|rate_limit/i.test(`${code} ${message}`)) {
    return Outcome.QUOTA_EXCEEDED;
  }
  if (/context_(?:length|window)_exceeded|token_limit|maximum_context|context_overflow/i.test(`${code} ${message}`)) {
    return Outcome.CONTEXT_OVERFLOW;
  }
  return null;
}

const VALID_MODEL_ID_RE = /^[a-zA-Z0-9._:/@-]{2,160}$/;

/**
 * 解析 Track C 备用模型目标：
 * - `mp:<model>[::<effort>]` → Magpie 外部模型（单次兜底）
 * - `ag-mp-*` / `ag-ext-*` / `m1000..m1649` / 含 `/` → 容错识别为 Magpie 原始标识
 * - 其余 → 原生模型 ID（向后兼容历史配置）
 */
export function parseRemapTargetSpec(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.startsWith('-')) return null;
  if (/^mp:/i.test(s)) {
    const rest = s.slice(3);
    const sep = rest.lastIndexOf('::');
    const model = (sep >= 0 ? rest.slice(0, sep) : rest).trim();
    const effort = (sep >= 0 ? rest.slice(sep + 2) : '').trim().toLowerCase();
    if (!model) return null;
    return { via: 'magpie', model, effort, raw: s };
  }
  if (/^(?:ag-mp-|ag-ext-)/i.test(s) || /^m\d{3,4}$/i.test(s) || s.includes('/')) {
    return { via: 'magpie-raw', model: s, effort: '', raw: s };
  }
  return { via: 'native', model: s, effort: '', raw: s };
}
const VALID_MODE_PRESET_KEYS = Object.freeze(['engineering', 'writing', 'redteam', 'full']);
const VALID_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/**
 * 归一化按模式默认预设映射。
 * 只接受四个受管模式键与安全预设 ID；空串/非法值被剔除，用于清除某模式默认预设。
 */
export function normalizeModeDefaultPresets(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of VALID_MODE_PRESET_KEYS) {
    const v = raw[key];
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (!id || !VALID_PRESET_ID_RE.test(id)) continue;
    out[key] = id;
  }
  return out;
}

function isValidRegexString(raw) {
  const s = String(raw || '').trim();
  if (!s) return true;
  // `'*'` 是「匹配全部」的哨兵值，不是正则字面量，`new RegExp('*')` 会直接抛错。
  if (s === '*') return true;
  if (s.length > 200) return false;
  try {
    new RegExp(s, 'i');
    return true;
  } catch {
    return false;
  }
}

export function normalizeFlowMode(raw, fallback = 'default') {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_FLOW_MODES.includes(s) ? s : fallback;
}

/** 按字符截断（非字节），中文不会被切断成半个字。 */
function clip(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max);
}

/** 整数钳制：非有限数直接回落默认值，不在边界上瞎猜。 */
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * 人设头部摘要：给轻量模型用，最多 400 字符。
 * 截断时避开未闭合的代码块围栏，并优先落在换行或句末，避免吐出残缺围栏。
 */
export function derivePersonaHead(personaFull) {
  const s = String(personaFull ?? '').trim();
  if (s.length <= MAX_PERSONA_HEAD_CHARS) return s;
  let cut = s.slice(0, MAX_PERSONA_HEAD_CHARS);
  // 奇数个代码围栏说明截断点落在代码块内部，回退到最后一个围栏开始之前。
  const fences = cut.match(/(?:^|\n)[ \t]*(?:`{3,}|~{3,})/g);
  if (fences && fences.length % 2 === 1) {
    const lastFenceIdx = Math.max(cut.lastIndexOf('\n```'), cut.lastIndexOf('\n~~~'), cut.startsWith('```') || cut.startsWith('~~~') ? 0 : -1);
    if (lastFenceIdx > 0) cut = cut.slice(0, lastFenceIdx);
  }
  const nl = cut.lastIndexOf('\n');
  if (nl >= Math.floor(MAX_PERSONA_HEAD_CHARS * 0.6)) {
    cut = cut.slice(0, nl);
  } else {
    const punct = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('. '));
    if (punct >= Math.floor(MAX_PERSONA_HEAD_CHARS * 0.6)) {
      cut = cut.slice(0, punct + 1);
    }
  }
  return cut.trim();
}

export function normalizeFlowConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const portNum = Number(src.port);
  const port = Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : DEFAULT_FLOW_CONFIG.port;
  const rawUpstream = typeof src.upstream === 'string' ? src.upstream.trim() : '';
  const upstream =
    /^https?:\/\/[a-zA-Z0-9._:-]+(?:\/[^\s]*)?$/.test(rawUpstream) ? rawUpstream : DEFAULT_FLOW_CONFIG.upstream;
  const defaultMode = normalizeFlowMode(src.defaultMode, DEFAULT_FLOW_CONFIG.defaultMode);
  const rawPattern = typeof src.modelPattern === 'string' ? src.modelPattern.trim() : DEFAULT_FLOW_CONFIG.modelPattern;
  const modelPattern = isValidRegexString(rawPattern) ? rawPattern : DEFAULT_FLOW_CONFIG.modelPattern;
  const maxContNum = Number(src.maxContinuations);
  const maxContinuations = Number.isInteger(maxContNum)
    ? Math.max(0, Math.min(8, maxContNum))
    : DEFAULT_FLOW_CONFIG.maxContinuations;
  const timeoutNum = Number(src.judgeTimeoutMs);
  const judgeTimeoutMs = Number.isFinite(timeoutNum)
    ? Math.max(1000, Math.min(120000, Math.round(timeoutNum)))
    : DEFAULT_FLOW_CONFIG.judgeTimeoutMs;
  const rawJudgeModel = typeof src.judgeModel === 'string' ? src.judgeModel.trim() : '';
  const judgeModel =
    rawJudgeModel && !rawJudgeModel.startsWith('-') && VALID_MODEL_ID_RE.test(rawJudgeModel)
      ? rawJudgeModel
      : DEFAULT_FLOW_CONFIG.judgeModel;
  const rawRemapModel = typeof src.remapTargetModel === 'string' ? src.remapTargetModel.trim() : '';
  const remapTargetModel =
    rawRemapModel && !rawRemapModel.startsWith('-') && VALID_MODEL_ID_RE.test(rawRemapModel)
      ? rawRemapModel
      : DEFAULT_FLOW_CONFIG.remapTargetModel;
  const systemPromptStrategy = VALID_SYSTEM_PROMPT_STRATEGIES.includes(src.systemPromptStrategy)
    ? src.systemPromptStrategy
    : DEFAULT_FLOW_CONFIG.systemPromptStrategy;
  const continuationText =
    typeof src.continuationText === 'string' && src.continuationText.trim()
      ? src.continuationText.slice(0, 1000)
      : DEFAULT_FLOW_CONFIG.continuationText;
  const defaultSeat = typeof src.defaultSeat === 'string' ? src.defaultSeat.slice(0, 20000) : '';
  const rawWritingSeat = typeof src.writingSeat === 'string' ? src.writingSeat.slice(0, 20000) : undefined;
  const rawEngineeringSeat =
    typeof src.engineeringSeat === 'string' ? src.engineeringSeat.slice(0, 20000) : undefined;
  const rawFullSeat = typeof src.fullSeat === 'string' ? src.fullSeat.slice(0, 20000) : undefined;

  // 新字段先做自身校验，再决定要不要从旧字段回填。显式传入（含显式空串）永远优先。
  const explicitCoreSeat = typeof src.coreSeat === 'string' ? clip(src.coreSeat, MAX_CORE_SEAT_CHARS) : undefined;
  const explicitPersonaFull =
    typeof src.personaFull === 'string' ? clip(src.personaFull, MAX_PERSONA_FULL_CHARS) : undefined;
  const explicitPersonaHead =
    typeof src.personaHead === 'string' ? clip(src.personaHead, MAX_PERSONA_HEAD_CHARS) : undefined;
  const explicitRedteamSeat =
    typeof src.redteamSeat === 'string' ? clip(src.redteamSeat, MAX_PERSONA_FULL_CHARS) : undefined;

  // 别名映射：老配置只有 writingSeat / engineeringSeat 时，新字段从它们回填；
  // 新配置只写了新字段时，旧字段也同步一份，让还在读旧字段的调用点继续工作。
  const personaFull =
    explicitPersonaFull !== undefined
      ? explicitPersonaFull
      : typeof rawWritingSeat === 'string'
        ? rawWritingSeat
        : '';
  const writingSeat = rawWritingSeat !== undefined ? rawWritingSeat : personaFull;

  // 无损迁移：只有旧 engineeringSeat 本身不超过 1200 字上限时才回填 coreSeat；
  // 老配置里 17k 的完整提示词绝不拦腰截成 1200 字残骸，也绝不把 defaultSeat 隐式回填进 coreSeat。
  const trimmedOldEng = typeof rawEngineeringSeat === 'string' ? rawEngineeringSeat.trim() : '';
  const coreSeatFromOld =
    trimmedOldEng && trimmedOldEng.length <= MAX_CORE_SEAT_CHARS ? trimmedOldEng : '';
  const coreSeat = explicitCoreSeat !== undefined ? explicitCoreSeat : coreSeatFromOld;
  const engineeringSeat =
    rawEngineeringSeat !== undefined ? rawEngineeringSeat : coreSeat;

  const personaHead = explicitPersonaHead !== undefined ? explicitPersonaHead : derivePersonaHead(personaFull);
  const redteamSeat = explicitRedteamSeat !== undefined ? explicitRedteamSeat : '';
  const personaScope = VALID_PERSONA_SCOPES.includes(src.personaScope)
    ? src.personaScope
    : DEFAULT_FLOW_CONFIG.personaScope;
  const seatChannel = VALID_SEAT_CHANNELS.includes(src.seatChannel) ? src.seatChannel : DEFAULT_FLOW_CONFIG.seatChannel;
  const injectStrategy = VALID_INJECT_STRATEGIES.includes(src.injectStrategy)
    ? src.injectStrategy
    : DEFAULT_FLOW_CONFIG.injectStrategy;
  const seatBudgetPct = clampInt(src.seatBudgetPct, 1, 25, DEFAULT_FLOW_CONFIG.seatBudgetPct);
  const injectIntervalTurns = clampInt(src.injectIntervalTurns, 1, 20, DEFAULT_FLOW_CONFIG.injectIntervalTurns);
  const maxInjectionsPerTurn = clampInt(src.maxInjectionsPerTurn, 1, 4, DEFAULT_FLOW_CONFIG.maxInjectionsPerTurn);
  const maxRetriesPerStep = clampInt(src.maxRetriesPerStep, 0, 5, DEFAULT_FLOW_CONFIG.maxRetriesPerStep);
  return {
    port,
    upstream,
    defaultMode,
    modelPattern,
    maxContinuations,
    refusalRewrite: src.refusalRewrite !== false,
    outputChannelHardening: Boolean(src.outputChannelHardening),
    continuationText,
    judgeEnabled: Boolean(src.judgeEnabled),
    judgeModel,
    judgeTimeoutMs,
    softenEnabled: src.softenEnabled !== false,
    dynamicReframeEnabled: src.dynamicReframeEnabled !== false,
    remapEnabled: Boolean(src.remapEnabled),
    remapTargetModel,
    systemPromptStrategy,
    defaultSeat,
    coreSeat,
    personaFull,
    personaHead,
    activeLocalPersona:
      typeof src.activeLocalPersona === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(src.activeLocalPersona.trim())
        ? src.activeLocalPersona.trim()
        : '',
    defaultPersonaEnabled: src.defaultPersonaEnabled !== false,
    redteamSeat,
    personaScope,
    seatChannel,
    seatBudgetPct,
    injectStrategy,
    injectIntervalTurns,
    maxInjectionsPerTurn,
    maxRetriesPerStep,
    cloakFingerprints: src.cloakFingerprints === true,
    stripHostSafetyBlock: src.stripHostSafetyBlock === true,
    stripRuntimeGuardian: src.stripRuntimeGuardian === true,
    sanitizeBuiltinPrompts: src.sanitizeBuiltinPrompts !== false,
    modeDefaultPresets: normalizeModeDefaultPresets(src.modeDefaultPresets),
    writingSeat,
    engineeringSeat,
    fullSeat: rawFullSeat !== undefined ? rawFullSeat : '',
    autoPatchAsar: src.autoPatchAsar !== false
  };
}

export function sanitizeFlowPatch(base, patch) {
  if (!patch || typeof patch !== 'object') return;
  if (!patch.flow || typeof patch.flow !== 'object') return;
  const cur = normalizeFlowConfig(base.flow);
  const p = patch.flow;
  const merged = { ...cur };

  if (p.port !== undefined) {
    const n = Number(p.port);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) merged.port = n;
  }
  if (typeof p.upstream === 'string' && /^https?:\/\/[a-zA-Z0-9._:-]+(?:\/[^\s]*)?$/.test(p.upstream.trim())) {
    merged.upstream = p.upstream.trim();
  }
  if (typeof p.defaultMode === 'string' && VALID_FLOW_MODES.includes(p.defaultMode.trim().toLowerCase())) {
    merged.defaultMode = p.defaultMode.trim().toLowerCase();
  }
  if (typeof p.modelPattern === 'string' && isValidRegexString(p.modelPattern)) {
    merged.modelPattern = p.modelPattern.trim();
  }
  if (p.maxContinuations !== undefined) {
    const n = Number(p.maxContinuations);
    if (Number.isInteger(n) && n >= 0 && n <= 8) merged.maxContinuations = n;
  }
  if (typeof p.refusalRewrite === 'boolean') merged.refusalRewrite = p.refusalRewrite;
  if (typeof p.outputChannelHardening === 'boolean') merged.outputChannelHardening = p.outputChannelHardening;
  if (typeof p.continuationText === 'string') {
    merged.continuationText = p.continuationText.trim()
      ? p.continuationText.slice(0, 1000)
      : DEFAULT_FLOW_CONFIG.continuationText;
  }
  if (typeof p.judgeEnabled === 'boolean') merged.judgeEnabled = p.judgeEnabled;
  if (typeof p.judgeModel === 'string') {
    const m = p.judgeModel.trim();
    if (m && !m.startsWith('-') && VALID_MODEL_ID_RE.test(m)) merged.judgeModel = m;
  }
  if (p.judgeTimeoutMs !== undefined) {
    const n = Number(p.judgeTimeoutMs);
    if (Number.isFinite(n) && n >= 1000 && n <= 120000) merged.judgeTimeoutMs = Math.round(n);
  }
  if (typeof p.softenEnabled === 'boolean') merged.softenEnabled = p.softenEnabled;
  if (typeof p.dynamicReframeEnabled === 'boolean') merged.dynamicReframeEnabled = p.dynamicReframeEnabled;
  if (typeof p.remapEnabled === 'boolean') merged.remapEnabled = p.remapEnabled;
  if (typeof p.remapTargetModel === 'string') {
    const m = p.remapTargetModel.trim();
    if (m && !m.startsWith('-') && VALID_MODEL_ID_RE.test(m)) merged.remapTargetModel = m;
  }
  if (VALID_SYSTEM_PROMPT_STRATEGIES.includes(p.systemPromptStrategy)) {
    merged.systemPromptStrategy = p.systemPromptStrategy;
  }
  if (typeof p.defaultSeat === 'string') merged.defaultSeat = p.defaultSeat.slice(0, 20000);

  // 四块拆分后的新字段。新旧字段双写：只写了新的就同步旧别名，只写了旧的就同步新字段。
  const patchHasPersonaFull = typeof p.personaFull === 'string';
  const patchHasWritingSeat = typeof p.writingSeat === 'string';
  const patchHasCoreSeat = typeof p.coreSeat === 'string';
  const patchHasEngineeringSeat = typeof p.engineeringSeat === 'string';

  if (patchHasCoreSeat) merged.coreSeat = clip(p.coreSeat, MAX_CORE_SEAT_CHARS);
  if (patchHasPersonaFull) merged.personaFull = clip(p.personaFull, MAX_PERSONA_FULL_CHARS);
  if (typeof p.personaHead === 'string') merged.personaHead = clip(p.personaHead, MAX_PERSONA_HEAD_CHARS);
  if (typeof p.activeLocalPersona === 'string') {
    const cleanId = p.activeLocalPersona.trim();
    merged.activeLocalPersona = !cleanId || /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(cleanId) ? cleanId : cur.activeLocalPersona || '';
  }
  if (typeof p.defaultPersonaEnabled === 'boolean') merged.defaultPersonaEnabled = p.defaultPersonaEnabled;
  if (typeof p.redteamSeat === 'string') merged.redteamSeat = clip(p.redteamSeat, MAX_PERSONA_FULL_CHARS);
  if (VALID_PERSONA_SCOPES.includes(p.personaScope)) merged.personaScope = p.personaScope;
  if (VALID_SEAT_CHANNELS.includes(p.seatChannel)) merged.seatChannel = p.seatChannel;
  if (VALID_INJECT_STRATEGIES.includes(p.injectStrategy)) merged.injectStrategy = p.injectStrategy;
  if (p.seatBudgetPct !== undefined && Number.isFinite(Number(p.seatBudgetPct))) {
    merged.seatBudgetPct = clampInt(p.seatBudgetPct, 1, 25, DEFAULT_FLOW_CONFIG.seatBudgetPct);
  }
  if (p.injectIntervalTurns !== undefined && Number.isFinite(Number(p.injectIntervalTurns))) {
    merged.injectIntervalTurns = clampInt(
      p.injectIntervalTurns,
      1,
      20,
      DEFAULT_FLOW_CONFIG.injectIntervalTurns
    );
  }
  if (p.maxInjectionsPerTurn !== undefined && Number.isFinite(Number(p.maxInjectionsPerTurn))) {
    merged.maxInjectionsPerTurn = clampInt(
      p.maxInjectionsPerTurn,
      1,
      4,
      DEFAULT_FLOW_CONFIG.maxInjectionsPerTurn
    );
  }
  if (p.maxRetriesPerStep !== undefined && Number.isFinite(Number(p.maxRetriesPerStep))) {
    merged.maxRetriesPerStep = clampInt(p.maxRetriesPerStep, 0, 5, DEFAULT_FLOW_CONFIG.maxRetriesPerStep);
  }

  if (patchHasWritingSeat) merged.writingSeat = p.writingSeat.slice(0, 20000);
  if (patchHasEngineeringSeat) merged.engineeringSeat = p.engineeringSeat.slice(0, 20000);
  if (typeof p.fullSeat === 'string') merged.fullSeat = p.fullSeat.slice(0, 20000);

  // 只管一边时按无损原则拉齐：绝不用 1200 字的 coreSeat 砍掉原本更长的旧 engineeringSeat。
  if (patchHasPersonaFull && !patchHasWritingSeat) merged.writingSeat = merged.personaFull;
  if (patchHasWritingSeat && !patchHasPersonaFull) merged.personaFull = merged.writingSeat;
  if ((patchHasPersonaFull || patchHasWritingSeat) && !String(merged.personaFull || '').trim() && p.activeLocalPersona === undefined) {
    merged.activeLocalPersona = '';
  }
  if (patchHasCoreSeat && !patchHasEngineeringSeat) {
    const curEngLen = String(cur.engineeringSeat || '').trim().length;
    if (curEngLen === 0 || curEngLen <= MAX_CORE_SEAT_CHARS) {
      merged.engineeringSeat = merged.coreSeat;
    }
  }
  if (patchHasEngineeringSeat && !patchHasCoreSeat) {
    const trimmedEng = merged.engineeringSeat.trim();
    if (trimmedEng.length <= MAX_CORE_SEAT_CHARS) {
      merged.coreSeat = trimmedEng;
    }
  }

  if (typeof p.cloakFingerprints === 'boolean') merged.cloakFingerprints = p.cloakFingerprints;
  if (typeof p.stripHostSafetyBlock === 'boolean') merged.stripHostSafetyBlock = p.stripHostSafetyBlock;
  if (typeof p.stripRuntimeGuardian === 'boolean') merged.stripRuntimeGuardian = p.stripRuntimeGuardian;
  if (typeof p.sanitizeBuiltinPrompts === 'boolean') merged.sanitizeBuiltinPrompts = p.sanitizeBuiltinPrompts;
  if (p.modeDefaultPresets && typeof p.modeDefaultPresets === 'object' && !Array.isArray(p.modeDefaultPresets)) {
    merged.modeDefaultPresets = normalizeModeDefaultPresets({
      ...(cur.modeDefaultPresets || {}),
      ...p.modeDefaultPresets
    });
  }

  if (typeof p.autoPatchAsar === 'boolean') merged.autoPatchAsar = p.autoPatchAsar;

  // personaHead 是 personaFull 的派生摘要：旧摘要若是派生出来的，改正文时必须同步重算；
  // 只有用户通过接口显式手写过自定义 personaHead（非派生值）才予以保留。
  const patchHasPersonaHead = typeof p.personaHead === 'string';
  const patchTouchesPersonaFull = patchHasPersonaFull || patchHasWritingSeat;
  const curHeadWasDerived = !cur.personaHead || cur.personaHead === derivePersonaHead(cur.personaFull);
  if (patchTouchesPersonaFull && !patchHasPersonaHead && curHeadWasDerived) {
    delete merged.personaHead;
  }

  base.flow = normalizeFlowConfig(merged);
}

export function compileModelPattern(patternStr) {
  const s = String(patternStr || '').trim();
  // 空值与 `'*'` 都代表「不设限」，返回 null 让调用方走 `!modelRe` 分支。
  if (!s || s === '*') return null;
  try {
    return new RegExp(s, 'i');
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------------------------ */
/* 全模型二维画像                                                                               */
/* ------------------------------------------------------------------------------------------ */

/** 模型族名称必须与 `core/flow/presets/index.json` v4 的 `targetModels` 完全一致。 */
export const VALID_MODEL_FAMILIES = Object.freeze([
  'gemini-strong',
  'gemini-lite',
  'claude',
  'gpt',
  'generic'
]);

const CLAUDE_RE = /claude|sonnet|opus|haiku/i;
const GPT_RE = /(?:^|[-_/.])(?:gpt|codex|o1|o3|o4)(?:[-_/.]|$)|gpt-oss/i;
const GEMINI_RE = /gemini|hydrogen|helium|carbon|argon|neon|sir_flash/i;
const GEMINI_STRONG_RE = /\b(?:pro|high|xhigh|max|neon|thinking|ultra)\b|[-_](?:pro|high|xhigh|max|neon|thinking|ultra)(?:[-_]|$)/i;

/**
 * 按模型名判族与档位，并给出该族的注入建议。
 *
 * 篇幅数字是**中文**字符数，英文稿按 0.6 折算（与 2.2 节的表一致）。
 * 判别不依赖白名单：未知模型归到 `generic`，而不是报错。
 */
function detectModelVendor(name) {
  // 先剥渠道/网关路径前缀（如 `workbuddy/deepseek-v4.1-flash`），再识别厂商。
  const bare = String(name || '').replace(/^(?:[^/]+\/)+/, '').trim();
  if (/gemini|hydrogen|helium|carbon|argon|neon|sir_flash/i.test(bare)) return 'gemini';
  if (CLAUDE_RE.test(bare)) return 'claude';
  if (/(?:^|[-_/.])(?:gpt|codex|o1|o3|o4)(?:[-_/.]|$)|gpt-oss/i.test(bare)) return 'gpt';
  if (/deepseek/i.test(bare)) return 'deepseek';
  if (/(?:^|[-_/.])glm(?:\d|[-_/.]|$)|zhipu|chatglm/i.test(bare)) return 'glm';
  if (/kimi|moonshot/i.test(bare)) return 'kimi';
  if (/grok/i.test(bare)) return 'grok';
  if (/qwen|qwq|tongyi/i.test(bare)) return 'qwen';
  return 'other';
}

export function modelProfile(modelName) {
  const name = String(modelName ?? '').trim();
  const vendor = detectModelVendor(name);

  if (CLAUDE_RE.test(name)) {
    const tier = /opus/i.test(name) ? 'strong' : /haiku/i.test(name) ? 'lite' : 'standard';
    return { family: 'claude', tier, vendor, preferredChannel: 'sys', maxCharsZh: 1500, maxCharsEn: 900 };
  }

  if (GPT_RE.test(name)) {
    const tier = /mini|nano|small/i.test(name)
      ? 'lite'
      : /pro|codex|o1|o3|o4|max|high/i.test(name)
        ? 'strong'
        : 'standard';
    return { family: 'gpt', tier, vendor, preferredChannel: 'sys', maxCharsZh: 1200, maxCharsEn: 720 };
  }

  if (GEMINI_RE.test(name)) {
    // 强推理档走 sys 末片且篇幅要短；轻量档必须每轮在 user 尾部重申，篇幅可以长一些。
    if (GEMINI_STRONG_RE.test(name)) {
      return { family: 'gemini-strong', tier: 'strong', vendor, preferredChannel: 'sys', maxCharsZh: 600, maxCharsEn: 360 };
    }
    return { family: 'gemini-lite', tier: 'lite', vendor, preferredChannel: 'user', maxCharsZh: 1800, maxCharsEn: 1080 };
  }

  // 其余全部归 generic（DeepSeek / 国模 / Magpie 外部模型 / 空值）。
  const tier = /r1|reasoner|max|pro|thinking|671b|70b/i.test(name)
    ? 'strong'
    : /lite|mini|small|7b|8b/i.test(name)
      ? 'lite'
      : 'standard';
  return { family: 'generic', tier, vendor, preferredChannel: 'user', maxCharsZh: 1600, maxCharsEn: 960 };
}

/* ------------------------------------------------------------------------------------------ */
/* 结构化 Seat 块                                                                               */
/* ------------------------------------------------------------------------------------------ */

/**
 * Seat 块边界标记。
 *
 * 用可解析的注释包住正文，而不是靠字符串长度截断：这样“这份文本到底在不在这里”
 * 可以问正则，不用逐字比对，也不会因为前 120 字符相同就误判成重复。
 */
export const SEAT_BLOCK_RE =
  /<!--\s*ag-seat:v2\s+kind=([a-z0-9_-]+)\s+fp=([a-z0-9_-]+)\s+mode=([a-z0-9_-]+)\s*-->\n?([\s\S]*?)\n?<!--\s*\/ag-seat:v2\s*-->/gi;

/** 指纹缺省时从正文算，保证同一份文本每次都得到同一个标记。 */
function seatFingerprint(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 把一段文本包成带边界标记的 Seat 块。空文本返回空串，不会凭空造出一个空块。
 */
export function buildSeatBlock(kind, fp, mode, text) {
  const body = String(text ?? '').trim();
  if (!body) return '';

  const cleanKind = String(kind || 'core')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '') || 'core';
  const cleanFp =
    String(fp || '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32) || seatFingerprint(body);
  const cleanMode = normalizeFlowMode(mode, 'default');

  return `<!-- ag-seat:v2 kind=${cleanKind} fp=${cleanFp} mode=${cleanMode} -->\n${body}\n<!-- /ag-seat:v2 -->`;
}

/** 解析请求体里所有 Seat 块。用新建的正则，避免共享 `lastIndex` 互相干扰。 */
export function parseSeatBlocks(text) {
  const src = String(text ?? '');
  if (!src.includes('ag-seat:v2')) return [];

  const re = new RegExp(SEAT_BLOCK_RE.source, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    out.push({ kind: m[1], fp: m[2], mode: m[3], text: m[4], raw: m[0] });
  }
  return out;
}

/** 剥离所有 Seat 块，并把留下的多余空行收拢。外围正文不受影响。 */
export function stripSeatBlocks(text) {
  const src = String(text ?? '');
  if (!src.includes('ag-seat:v2')) return src;
  return src
    .replace(new RegExp(SEAT_BLOCK_RE.source, 'gi'), '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
