/**
 * core/flow/plan-execute.mjs
 *
 * Plan/execute turn classification, native Orchestrator metadata extraction, and
 * execution-chain assembly for the Magpie "Orchestrator enhancement".
 *
 * Three rules drive everything here:
 *
 *   1. The primary model is never failed over. It is the model the user picked to plan with;
 *      answering from a weaker model would change the plan without anybody noticing. Only the
 *      executor degrades, and when it is exhausted the turn fails visibly.
 *
 *   2. The execution chain is used strictly in the order the user configured it, one model at a
 *      time. A model is only left once it is actually spent (cooling down after a quota error),
 *      never because a name looks cheaper. Nothing is auto-selected.
 *
 *   3. Turn role is never decided by a single model name or a naive model-change heuristic.
 *      Authoritative signals are explicit subagent labels, Plan/Execute protocol structure
 *      (`<plan_execute_protocol>` + `exit_plan_mode` tool presence), and dynamically discovered
 *      execution models from `GetAvailableModels`.
 */

/**
 * Extracts native models and Orchestrator metadata from an upstream `GetAvailableModels` payload.
 *
 * @param {object|null} availData
 */
export function extractNativeOrchestratorMeta(availData) {
  const root = availData?.models ? availData : availData?.response || availData || {};
  const modelsObj = root?.models && typeof root.models === 'object' ? root.models : {};
  const sortIds = Array.isArray(root?.agentModelSorts?.[0]?.groups?.[0]?.modelIds)
    ? root.agentModelSorts[0].groups[0].modelIds
    : [];
  const sortOrder = new Map();
  sortIds.forEach((id, idx) => {
    if (id && !sortOrder.has(id)) sortOrder.set(id, idx);
  });

  const nativeModels = [];
  const byPlaceholder = new Map();
  const nativeOrchestrators = [];
  const executionModelSet = new Set();
  const orchestratorPrimarySet = new Set();

  for (const [id, meta] of Object.entries(modelsObj)) {
    if (!id || id.startsWith('ag-mp-') || id.startsWith('ag-ext-')) continue;
    const placeholder = String(meta?.model || '').trim();
    const displayName = String(meta?.displayName || id).trim();

    let execPlaceholder = '';
    const rawPlanExec = meta?.modelExperiments?.experiments?.['plan-execute-config']?.stringValue;
    if (typeof rawPlanExec === 'string' && rawPlanExec.trim()) {
      try {
        const parsed = JSON.parse(rawPlanExec);
        if (parsed && typeof parsed.executionModel === 'string' && parsed.executionModel.trim()) {
          execPlaceholder = parsed.executionModel.trim();
        }
      } catch {}
    }

    const isOrchestrator = Boolean(execPlaceholder) || /^gemini-pro-(?:orchestrator(?:-|$)|coordinator$)/i.test(id);
    const entry = {
      id,
      placeholder,
      displayName,
      isOrchestrator,
      executionModelPlaceholder: execPlaceholder
    };
    let maxTokens = 0;
    for (const rawCtx of [meta?.maxTokens, meta?.contextWindow, meta?.contextWindowLimit]) {
      const n = Number(rawCtx);
      if (Number.isFinite(n) && n > 0) {
        maxTokens = Math.round(n);
        break;
      }
    }
    if (maxTokens > 0) entry.maxTokens = maxTokens;
    const rawOut = meta?.maxOutputTokens ?? meta?.outputTokenLimit;
    if (rawOut !== undefined && rawOut !== null && rawOut !== '') {
      const outN = Number(rawOut);
      if (Number.isFinite(outN) && outN >= 0) entry.maxOutputTokens = Math.round(outN);
    }
    nativeModels.push(entry);
    if (placeholder) byPlaceholder.set(placeholder, entry);

    if (isOrchestrator) {
      nativeOrchestrators.push(entry);
      orchestratorPrimarySet.add(id);
      if (placeholder) orchestratorPrimarySet.add(placeholder);
      if (execPlaceholder) executionModelSet.add(execPlaceholder);
    }
  }

  nativeOrchestrators.sort((a, b) => {
    const ai = sortOrder.has(a.id) ? sortOrder.get(a.id) : Number.MAX_SAFE_INTEGER;
    const bi = sortOrder.has(b.id) ? sortOrder.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });

  // Resolve any execution placeholder to its matching model key as well so callers can match either.
  for (const ph of Array.from(executionModelSet)) {
    const target = byPlaceholder.get(ph);
    if (target?.id) executionModelSet.add(target.id);
  }

  let defaultPrimary = null;
  if (nativeOrchestrators.length > 0) {
    const first = nativeOrchestrators[0];
    defaultPrimary = { id: first.id, placeholder: first.placeholder, displayName: first.displayName };
  } else {
    const fallbackId = String(root?.defaultAgentModelId || availData?.defaultAgentModelId || '').trim();
    if (fallbackId && modelsObj[fallbackId]) {
      const m = modelsObj[fallbackId];
      defaultPrimary = {
        id: fallbackId,
        placeholder: String(m?.model || '').trim(),
        displayName: String(m?.displayName || fallbackId).trim()
      };
    }
  }

  const execPh = nativeOrchestrators[0]?.executionModelPlaceholder || 'MODEL_PLACEHOLDER_M669';
  const resolvedExec = byPlaceholder.get(execPh) || null;
  const defaultExecutor = resolvedExec
    ? { id: resolvedExec.id, placeholder: resolvedExec.placeholder, displayName: resolvedExec.displayName }
    : null;

  return {
    nativeModels,
    nativeOrchestrators,
    orchestratorPrimaryIds: nativeOrchestrators.map((o) => o.id),
    orchestratorPrimarySet,
    executionModelSet,
    defaultPrimary,
    defaultExecutor
  };
}

/**
 * Classifies whether a model ID should be routed through Magpie gateway or native upstream.
 * Unknown non-Magpie IDs default to `'native'` so native models are never misrouted before
 * `GetAvailableModels` has been observed.
 */
export function classifyModelLane(modelId, { magpieIds = new Map(), nativeById = new Map() } = {}) {
  const m = String(modelId || '').trim();
  if (!m) return 'native';
  if (magpieIds.has(m)) return 'magpie';
  if (nativeById.has(m)) return 'native';
  if (m.startsWith('ag-mp-') || m.includes('/')) return 'magpie';
  return 'native';
}

/**
 * Builds the ordered execution chain.
 *
 *   - Neither `executorModel` nor `executorQueue` configured -> `[]` (follow native completely)
 *   - `executorModel` unset (`""`), `executorQueue` non-empty -> `[{ model: '__native_default__', via: 'native-default' }, ...executorQueue]`
 *   - `executorModel` set -> `[executorModel, ...executorQueue]`
 *
 * Deduplicated strictly by `model` in the exact order configured.
 */
export function buildExecutorChain({ cfg, catalogIndex = null, nativeModels = [], pickDefaultEffort = null }) {
  const manual = String(cfg?.executorModel || '').trim();
  const rawQueue = Array.isArray(cfg?.executorQueue) ? cfg.executorQueue : [];
  if (!manual && rawQueue.length === 0) return [];

  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const model = String(entry?.model || '').trim();
    if (!model) return;
    if (seen.has(model)) return;
    seen.add(model);
    out.push({ ...entry, model, effort: entry.effort || '' });
  };

  const magpieEffortFor = (model) => {
    const info = catalogIndex?.allModelsById?.get(model);
    if (!info) return '';
    return typeof pickDefaultEffort === 'function'
      ? pickDefaultEffort(info.reasoningLevels, cfg?.defaultEfforts?.[model])
      : '';
  };

  const nativeById = new Map();
  for (const m of nativeModels || []) {
    const id = String(m?.id || '').trim();
    if (id) nativeById.set(id, m);
  }
  const magpieIds = catalogIndex?.allModelsById ? catalogIndex.allModelsById : new Map();

  const label = (model, via) => {
    if (via === 'magpie') return magpieIds.get(model)?.displayName || model;
    return nativeById.get(model)?.displayName || model;
  };

  if (manual) {
    const via = classifyModelLane(manual, { magpieIds, nativeById });
    push({ model: manual, effort: via === 'magpie' ? magpieEffortFor(manual) : '', via, displayName: label(manual, via) });
  } else {
    push({ model: '__native_default__', effort: '', via: 'native-default', displayName: 'Native Default' });
  }

  for (const item of rawQueue) {
    const model = String(item?.model || '').trim();
    if (!model) continue;
    const via = classifyModelLane(model, { magpieIds, nativeById });
    push({
      model,
      effort: String(item?.effort || '') || (via === 'magpie' ? magpieEffortFor(model) : ''),
      via,
      displayName: label(model, via)
    });
  }

  return out;
}

/**
 * Statuses that mean "this model cannot serve the call right now" rather than "this request is
 * invalid". Only these justify moving to the next hop.
 */
export function isQuotaOrRetryableStatus(status) {
  const s = Number(status) || 0;
  if (s === 0) return true; // transport failure
  return s === 402 || s === 429 || s === 500 || s === 502 || s === 503 || s === 504 || s === 529;
}

/**
 * Rewrites a v1internal payload to a native model id for the execution lane.
 */
export function resolveNativeExecutionModel(payload, modelId) {
  const out = structuredClone(payload);
  const id = String(modelId || '').trim();
  if (!id) return out;
  out.model = id;
  if (out.request && typeof out.request === 'object') out.request.model = id;
  return out;
}

/**
 * Classifies a turn as `'plan'` or `'execute'` without relying solely on a hardcoded model literal
 * or a naive "model changed" heuristic (which breaks manual mid-conversation model switches).
 *
 * Priority:
 *   1. Explicit subagent labels/metadata -> `'execute'` (`reason: 'subagent'`)
 *   2. Plan/Execute protocol (`<plan_execute_protocol>` in systemInstruction):
 *      - without `exit_plan_mode` tool -> `'execute'` (`reason: 'plan-execute-protocol'`)
 *      - with `exit_plan_mode` tool -> `'plan'` (`reason: 'plan-execute-protocol'`)
 *   3. Dynamically discovered execution model in `nativeMeta.executionModelSet` or `isOrchestratorWorker`
 *      -> `'execute'` (`reason: 'discovered-execution-model'`)
 *   4. Otherwise -> `'plan'`, flagging `isNativeOrchestratorPrimary` when the incoming model is a
 *      native Orchestrator entry (`M537` / `M667` / `M681` / `gemini-pro-orchestrator*`).
 */
export function detectPlanExecuteTurnRole({
  payload,
  modelName = '',
  isSubagent = false,
  isOrchestratorWorker = false,
  nativeMeta = null
}) {
  const m = String(modelName || '').trim();
  const isNativeOrchPrimary = Boolean(
    nativeMeta?.orchestratorPrimarySet?.has(m) ||
      /^gemini-pro-(?:orchestrator(?:-|$)|coordinator$)/i.test(m) ||
      /^MODEL_PLACEHOLDER_M(?:537|667|681)$/i.test(m)
  );

  // 1. Explicit subagent
  if (isSubagent && !isOrchestratorWorker) {
    return { role: 'execute', reason: 'subagent', isNativeOrchestratorPrimary: false };
  }

  // 2. Plan/Execute protocol inspection
  const reqObj = payload?.request && typeof payload.request === 'object' ? payload.request : payload || {};
  const sysInstr = reqObj.systemInstruction || reqObj.system_instruction;
  const sysParts = Array.isArray(sysInstr?.parts) ? sysInstr.parts : [];
  const sysText = sysParts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
  const hasPlanExecProto = /<plan_execute_protocol>/i.test(sysText);

  if (hasPlanExecProto) {
    let hasExitPlanModeTool = false;
    const tools = Array.isArray(reqObj.tools) ? reqObj.tools : [];
    for (const t of tools) {
      const decls = Array.isArray(t?.functionDeclarations)
        ? t.functionDeclarations
        : Array.isArray(t?.function_declarations)
        ? t.function_declarations
        : [];
      for (const d of decls) {
        if (String(d?.name || '').trim() === 'exit_plan_mode') {
          hasExitPlanModeTool = true;
          break;
        }
      }
      if (hasExitPlanModeTool) break;
    }
    if (!hasExitPlanModeTool) {
      return { role: 'execute', reason: 'plan-execute-protocol', isNativeOrchestratorPrimary: false };
    }
    // A turn carrying `<plan_execute_protocol>` *and* the `exit_plan_mode` tool is the planner by
    // definition, whatever model id the client stamped on it. Antigravity 2.36 sends
    // `gemini-4-neon-high` there instead of an `M537/M667/M681` placeholder, so keying only off the
    // model literal silently disabled the Orchestrator primary override — the user's Magpie
    // primary model was never substituted and the panel looked broken. Step 1 of
    // `resolveMagpieRouteForRequest` still wins for a directly-selected `ag-mp-*` id, so this only
    // adds the native-model fallback the override exists for.
    return { role: 'plan', reason: 'plan-execute-protocol', isNativeOrchestratorPrimary: true };
  }

  // 3. Dynamically discovered execution model (or fallback M669 worker flag before LS fetch)
  if ((m && nativeMeta?.executionModelSet?.has(m)) || isOrchestratorWorker) {
    return { role: 'execute', reason: 'discovered-execution-model', isNativeOrchestratorPrimary: false };
  }

  // 4. Planning / normal turn
  return {
    role: 'plan',
    reason: isNativeOrchPrimary ? 'native-orchestrator-primary' : 'default',
    isNativeOrchestratorPrimary: isNativeOrchPrimary
  };
}
