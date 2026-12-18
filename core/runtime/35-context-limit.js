/**
 * Part 35: Explicit context-window trims for the host renderer.
 *
 * The host falls back to a 256 000 token checkpoint whenever a model is not on its internal
 * allow-list, which makes every conversation auto-compact long before a 500k or 1M model is full.
 * There is no public setting for it, so the only supported surface is the `checkpointConfig` the
 * renderer already sends with each turn: this module wraps `sendUserCascadeMessage` and stamps
 * `maxTokenLimit` / `tokenThreshold` into that config right before the request leaves the page.
 *
 * Two properties matter more than the mechanism:
 *   1. A limit is NEVER guessed from `location.pathname`. The daemon and the host both render side
 *      panels and hidden drafts with the same URL, so a pathname-derived id leaks one conversation's
 *      override onto another. Only explicit ids inside the call arguments are trusted.
 *   2. Everything is additive. If the React provider is not mounted, if the argument shape changed
 *      after an update, if any step throws, the original call still runs untouched.
 *
 * No ESM syntax here: this file is concatenated into the renderer bundle and must stay loadable by
 * the minimal `vm` sandbox the unit tests use.
 */
((root) => {
  'use strict';

  /** Values the settings UI offers. `0` means "leave the host default alone". */
  const VALID_CONTEXT_LIMITS = [0, 256000, 500000, 1000000];

  /** Upper bound on remembered per-conversation overrides; the same number the daemon keeps. */
  const MAX_SESSION_CONTEXT_LIMITS = 256;

  const LS_GLOBAL_KEY = 'ag_theme_ctx_limit_global';
  const LS_SESSIONS_KEY = 'ag_theme_ctx_limit_sessions';

  const HOOK_POLL_MS = 3000;
  const HOOK_RECHECK_MS = 10000;

  /** Floors below which a clamp is treated as "the numbers are wrong, do not touch". */
  const MIN_SANE_BUDGET = 8192;

  /* ------------------------------------------------------------------------------------------ */
  /* Pure helpers — no DOM, no storage, safe to unit test in isolation.                          */
  /* ------------------------------------------------------------------------------------------ */

  function isFinitePositive(n) {
    return Number.isFinite(n) && n > 0;
  }

  function isValidContextLimit(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return false;
    return VALID_CONTEXT_LIMITS.indexOf(Math.round(n)) !== -1;
  }

  /**
   * Conversation ids come from the host and are opaque; the only requirement is that a tampered or
   * truncated value cannot be used to address an unrelated conversation.
   */
  function cleanCascadeId(raw) {
    const s = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!s || s.length > 128) return '';
    return s;
  }

  /**
   * Reads the conversation id out of the call arguments only.
   *
   * `location.pathname` is deliberately absent: /c/<id> is the focused tab, not necessarily the tab
   * this call belongs to (side questions, background drafts and split panes all share the route).
   */
  function extractExplicitCascadeId(args) {
    if (!args || typeof args !== 'object') return '';
    const directCandidates = [args.cascadeId, args.conversationId, args.trajectoryId];
    for (let i = 0; i < directCandidates.length; i++) {
      const id = cleanCascadeId(directCandidates[i]);
      if (id) return id;
    }
    const cfg = args.cascadeConfig || args.config;
    if (cfg && typeof cfg === 'object') {
      const nested = [cfg.cascadeId, cfg.conversationId, cfg.trajectoryId];
      for (let j = 0; j < nested.length; j++) {
        const id = cleanCascadeId(nested[j]);
        if (id) return id;
      }
    }
    return '';
  }

  /**
   * The `/compact` reachable from the composer commits an existing trajectory instead of creating a
   * new one; stamping a window into that request only confuses the host's own checkpoint bookkeeping.
   */
  function isAutoCommitRequest(args) {
    if (!args || typeof args !== 'object') return false;
    if (args.isAutoCommit === true || args.autoCommit === true) return true;
    const kind = String(args.requestKind || args.kind || '').trim().toLowerCase();
    if (kind === 'autocommit' || kind === 'auto-commit' || kind === 'compact') return true;
    const cfg = args.cascadeConfig || args.config;
    if (cfg && typeof cfg === 'object' && (cfg.isAutoCommit === true || cfg.autoCommit === true)) return true;
    return false;
  }

  /** Pulls `<window, output>` out of the various shapes the host uses across versions. */
  function readDirectBudget(payloadOrConfig) {
    const out = { maxTokens: 0, maxOutputTokens: 0 };
    const seen = [];
    const push = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (let i = 0; i < seen.length; i++) if (seen[i] === obj) return;
      seen.push(obj);
      const candidates = [
        obj.maxTokens,
        obj.contextWindow,
        obj.contextWindowLimit,
        obj.contextLimit,
        obj.maxContextTokens
      ];
      for (let i = 0; i < candidates.length; i++) {
        const n = Number(candidates[i]);
        if (isFinitePositive(n)) {
          out.maxTokens = Math.round(n);
          break;
        }
      }
      const outs = [obj.maxOutputTokens, obj.maxOutputToken, obj.outputTokenLimit, obj.maxCompletionTokens];
      for (let i = 0; i < outs.length; i++) {
        const n = Number(outs[i]);
        if (isFinitePositive(n)) {
          out.maxOutputTokens = Math.round(n);
          break;
        }
      }
    };

    push(payloadOrConfig);
    if (payloadOrConfig && typeof payloadOrConfig === 'object') {
      push(payloadOrConfig.model);
      push(payloadOrConfig.modelInfo);
      push(payloadOrConfig.cascadeConfig);
      push(payloadOrConfig.config);
    }

    return out;
  }

  function budgetLookupCandidates(rawName) {
    const name = String(rawName || '').trim();
    if (!name) return [];
    const candidates = [name];
    const slot = /^MODEL_PLACEHOLDER_M(\d+)$/i.exec(name);
    const code = slot ? 1000 + Number(slot[1]) : Number(name);
    if (slot) candidates.push(String(code));
    else if (Number.isInteger(code) && code >= 2000 && code <= 2649) {
      candidates.push(`MODEL_PLACEHOLDER_M${code - 1000}`);
    }
    const base = name.replace(/\s*·.*$/, '').trim()
      .replace(/(?:\s*\(|:)(?:none|minimal|low|medium|high|xhigh|extra[\s_-]*high|max|ultra|persistent)\)?$/i, '').trim();
    if (base && base !== name) candidates.push(base);
    return candidates;
  }

  function lookupBudget(modelBudgets, ids) {
    if (!modelBudgets) return null;
    for (const id of ids) {
      const name = String(id || '').trim();
      if (!name) continue;
      const candidates = [];
      const pushCandidate = (value) => {
        const s = String(value || '').trim();
        if (s && candidates.indexOf(s) === -1) candidates.push(s);
      };
      for (const c of budgetLookupCandidates(name)) pushCandidate(c);
      const alias = modelEnumAliases ? modelEnumAliases[name] : null;
      if (alias) {
        const aliasList = Array.isArray(alias) ? alias : [alias];
        for (const a of aliasList) {
          for (const c of budgetLookupCandidates(a)) pushCandidate(c);
        }
      }
      for (const key of candidates) {
        const hit = modelBudgets[key];
        if (!hit) continue;
        const budget = readDirectBudget(typeof hit === 'number' ? { maxTokens: hit } : hit);
        if (budget.maxTokens > 0) return budget;
      }
    }
    return null;
  }

  function safeInput(budget) {
    return budget ? budget.maxTokens - budget.maxOutputTokens : 0;
  }

  /** Accepts both plain strings/numbers and protobuf-es v2 object shapes for a model reference. */
  function extractModelRef(raw) {
    if (raw === null || raw === undefined) return '';
    if (typeof raw === 'string' || typeof raw === 'number') return String(raw).trim();
    if (typeof raw !== 'object') return '';
    const candidates = [
      raw.model,
      raw.modelId,
      raw.placeholder,
      raw.modelPlaceholder,
      raw.value,
      raw.choice && raw.choice.value
    ];
    for (const c of candidates) {
      if (typeof c === 'string' || typeof c === 'number') {
        const s = String(c).trim();
        if (s) return s;
      }
    }
    return '';
  }

  function readOrchestratorBudgets(config, modelBudgets) {
    const planner = config?.plannerConfig || config?.cascadeConfig?.plannerConfig;
    const executionModel = extractModelRef(planner?.planExecuteConfig?.executionModel);
    const dual = executionModel !== '' && executionModel !== '0';
    const planning = lookupBudget(modelBudgets, [
      extractModelRef(planner?.planModel),
      extractModelRef(planner?.requestedModel),
      extractModelRef(planner?.model),
      extractModelRef(config?.modelName),
      extractModelRef(config?.model),
      extractModelRef(config?.modelId),
      extractModelRef(config?.modelPlaceholder),
      extractModelRef(config?.cascadeConfig?.model),
      extractModelRef(config?.cascadeConfig?.modelName)
    ]);
    const execution = dual ? lookupBudget(modelBudgets, [executionModel]) : null;
    const direct = readDirectBudget(config);
    return { direct, planning, execution, dual };
  }

  function readModelBudget({ direct, planning, execution }) {
    let smallest = null;
    for (const budget of [direct, planning, execution]) {
      const input = safeInput(budget);
      if (input >= MIN_SANE_BUDGET && (!smallest || input < safeInput(smallest))) smallest = budget;
    }
    return smallest || direct;
  }

  /**
   * Keeps a requested window inside what the host itself will accept.
   *
   * Antigravity validates `MaxTokenLimit <= maxTokens - maxOutputTokens` before it builds an
   * executor. When the two numbers look implausible (a gateway that reports one field for both) the
   * requested limit is returned unchanged: guessing there is worse than letting the host decide.
   */
  function clampLimitToModelBudget(limit, payloadOrConfig, modelBudgets) {
    const want = Number(limit);
    if (!Number.isFinite(want) || want <= 0) return 0;
    const budget = readModelBudget(readOrchestratorBudgets(payloadOrConfig, modelBudgets));
    if (!isFinitePositive(budget.maxTokens)) return Math.round(want);
    const reserved = isFinitePositive(budget.maxOutputTokens) ? budget.maxOutputTokens : 0;
    const allowed = Math.round(budget.maxTokens) - Math.round(reserved);
    if (!Number.isFinite(allowed) || allowed < MIN_SANE_BUDGET) return Math.round(want);
    return Math.min(Math.round(want), allowed);
  }

  /* ------------------------------------------------------------------------------------------ */
  /* State — one global slot plus a bounded, LRU-ordered per-conversation map.                    */
  /* ------------------------------------------------------------------------------------------ */

  let globalLimit = 0;
  /** Map<cascadeId, limit>; insertion order doubles as the LRU order. */
  const sessionLimits = new Map();
  /** Magpie 模型预算字典（由 BOOT 下发），避免 1M + 200k 输出直接撞宿主 MaxTokenLimit 红线。 */
  let bootModelBudgets = null;
  /** `clientModelConfigs` 中数字枚举 -> 模型 id/展示名 别名表，由设置页同步。 */
  let modelEnumAliases = null;

  function setModelEnumAliases(map) {
    if (!map || typeof map !== 'object') {
      modelEnumAliases = null;
      return;
    }
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(map)) {
      const key = String(k || '').trim();
      if (!key) continue;
      const list = (Array.isArray(v) ? v : [v]).map((x) => String(x || '').trim()).filter(Boolean);
      if (list.length > 0) clean[key] = list;
    }
    modelEnumAliases = Object.keys(clean).length > 0 ? clean : null;
  }

  function readStorage(key) {
    try {
      return root.localStorage ? root.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      if (!root.localStorage) return;
      if (value === null || value === undefined) root.localStorage.removeItem(key);
      else root.localStorage.setItem(key, String(value));
    } catch {
      /* private mode / quota exceeded: the in-memory value is still correct for this tab. */
    }
  }

  function persistSessions() {
    const plain = {};
    for (const [cid, lim] of sessionLimits) plain[cid] = lim;
    writeStorage(LS_SESSIONS_KEY, Object.keys(plain).length ? JSON.stringify(plain) : null);
  }

  function loadSessions() {
    const raw = readStorage(LS_SESSIONS_KEY);
    if (!raw) return;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    for (const [cid, lim] of Object.entries(parsed)) {
      const id = cleanCascadeId(cid);
      const n = Math.round(Number(lim));
      if (!id || !isValidContextLimit(n) || n <= 0) continue;
      sessionLimits.set(id, n);
    }
    trimSessions();
  }

  function trimSessions() {
    while (sessionLimits.size > MAX_SESSION_CONTEXT_LIMITS) {
      const oldest = sessionLimits.keys().next();
      if (oldest.done) break;
      sessionLimits.delete(oldest.value);
    }
  }

  function touchSession(cid) {
    if (!sessionLimits.has(cid)) return;
    const lim = sessionLimits.get(cid);
    sessionLimits.delete(cid);
    sessionLimits.set(cid, lim);
  }

  function getGlobalLimit() {
    return globalLimit;
  }

  function clearAllSessionLimits(opts) {
    if (sessionLimits.size === 0) {
      writeStorage(LS_SESSIONS_KEY, null);
      return 0;
    }
    const cleared = sessionLimits.size;
    sessionLimits.clear();
    writeStorage(LS_SESSIONS_KEY, null);
    if (!(opts && opts.silent)) notifyDaemon('sync-sessions', { sessions: {} });
    return cleared;
  }

  function setGlobalLimit(value, opts) {
    const n = Math.round(Number(value));
    globalLimit = isValidContextLimit(n) && n > 0 ? n : 0;
    writeStorage(LS_GLOBAL_KEY, globalLimit > 0 ? String(globalLimit) : null);
    // 改全局档位时同步清掉本端 sessionLimits 与 localStorage，避免界面显示已清但仍把旧会话上限发给宿主。
    sessionLimits.clear();
    writeStorage(LS_SESSIONS_KEY, null);
    if (!(opts && opts.silent)) notifyDaemon('set-global', { limit: globalLimit });
    return globalLimit;
  }

  function getSessionLimit(cascadeId) {
    const cid = cleanCascadeId(cascadeId);
    if (!cid) return 0;
    const hit = sessionLimits.get(cid);
    if (!hit) return 0;
    touchSession(cid);
    return hit;
  }

  function setSessionLimit(cascadeId, value, opts) {
    const cid = cleanCascadeId(cascadeId);
    if (!cid) return 0;
    const n = Math.round(Number(value));
    if (!isValidContextLimit(n) || n <= 0) {
      sessionLimits.delete(cid);
      persistSessions();
      if (!(opts && opts.silent)) notifyDaemon('set-session', { cascadeId: cid, limit: 0 });
      return 0;
    }
    sessionLimits.set(cid, n);
    touchSession(cid);
    trimSessions();
    persistSessions();
    if (!(opts && opts.silent)) notifyDaemon('set-session', { cascadeId: cid, limit: n });
    return n;
  }

  function clearSessionLimit(cascadeId, opts) {
    const cid = cleanCascadeId(cascadeId);
    if (!cid) return;
    if (sessionLimits.delete(cid)) {
      persistSessions();
      if (!(opts && opts.silent)) notifyDaemon('set-session', { cascadeId: cid, limit: 0 });
    }
  }

  function listSessionLimits() {
    const out = [];
    for (const [cid, lim] of sessionLimits) out.push({ cascadeId: cid, limit: lim });
    return out;
  }

  /** session override > global tier > auto (host default). */
  function resolveEffectiveLimit(cascadeId) {
    const cid = cleanCascadeId(cascadeId);
    if (cid) {
      const session = sessionLimits.get(cid);
      if (session) return { limit: session, source: 'session' };
    }
    if (globalLimit > 0) return { limit: globalLimit, source: 'global' };
    return { limit: 0, source: 'auto' };
  }

  function hydrate() {
    const storedGlobal = Math.round(Number(readStorage(LS_GLOBAL_KEY)));
    if (isValidContextLimit(storedGlobal) && storedGlobal > 0) globalLimit = storedGlobal;
    loadSessions();

    // BOOT payload wins over localStorage: it is what the daemon actually persisted, and a stale
    // localStorage entry from a previous profile must not shadow it.
    try {
      if (typeof boot === 'object' && boot) {
        const bootManual = Math.round(Number(boot.manualContextLimit));
        if (isValidContextLimit(bootManual) && bootManual > 0) globalLimit = bootManual;
        else if (String(boot.contextLimit || '').trim().toLowerCase() === 'auto') globalLimit = 0;
        if (boot.magpieModelBudgets && typeof boot.magpieModelBudgets === 'object') {
          bootModelBudgets = boot.magpieModelBudgets;
        }
      }
    } catch {
      /* no boot payload (unit tests): localStorage alone is fine. */
    }
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Protobuf-safe object patching.                                                              */
  /* ------------------------------------------------------------------------------------------ */

  /**
   * Keeps the prototype: the host serialises CascadeConfig / CheckpointConfig through jspb, and a
   * plain object literal loses the `toJSON` / `serializeBinary` methods it dispatches on.
   */
  function assignPreservingProto(target, patch) {
    if (!target || typeof target !== 'object') return null;
    try {
      return Object.assign(Object.create(Object.getPrototypeOf(target)), target, patch);
    } catch {
      try {
        return Object.assign({}, target, patch);
      } catch {
        return null;
      }
    }
  }

  /** Detects an @bufbuild/protobuf v2 message (carries a non-empty `$typeName`). */
  function hasProtoV2TypeName(obj) {
    return Boolean(obj && typeof obj === 'object' && typeof obj.$typeName === 'string' && obj.$typeName.length > 0);
  }

  /**
   * Removes a copy-on-write `$typeName` from a cloned protobuf-es v2 object so the host's own
   * `create(Schema, init)` runs its recursive initializer again (filling defaults and child
   * `$typeName`s) instead of trusting a partially patched object as a ready message.
   */
  function stripProtoV2TypeName(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    try {
      delete obj.$typeName;
    } catch {}
    if (!hasProtoV2TypeName(obj)) return obj;
    const plain = Object.assign({}, obj);
    delete plain.$typeName;
    return plain;
  }

  /**
   * Stamps the resolved window onto a CascadeConfig-shaped object.
   *
   * `checkpointConfig.maxTokenLimit` is the field the host validates; `tokenThreshold` is what
   * actually triggers the auto-compaction, so both must move together or the host either compacts
   * early (threshold left at 256k) or rejects the executor (limit above the model window).
   */
  function patchResolveConfig(config, args) {
    if (!config || typeof config !== 'object') return config;
    if (isAutoCommitRequest(args)) return config;

    const cascadeId = extractExplicitCascadeId(args);
    const resolved = resolveEffectiveLimit(cascadeId);
    let desired = resolved.limit;
    // 「自动」档统一语义：当当前模型在 Magpie 目录中声明了大于 256k 的窗口时，
    // 自动按模型窗口申请并经预算夹取（maxTokens - maxOutputTokens），防止遥测显示 1M 而宿主仍在 256k 早压缩。
    if (desired <= 0 && bootModelBudgets) {
      const budgets = readOrchestratorBudgets(config, bootModelBudgets);
      const autoBudget = readModelBudget(budgets);
      // 双模型共用阈值，任一方目录未知时保留宿主默认值。
      if (budgets.dual && Math.min(safeInput(budgets.planning), safeInput(budgets.execution), safeInput(autoBudget)) <= 256000) {
        return config;
      }
      if (isFinitePositive(autoBudget.maxTokens) && autoBudget.maxTokens > 256000) {
        desired = autoBudget.maxTokens;
      }
    }
    if (desired <= 0) return config;

    const effective = clampLimitToModelBudget(desired, config, bootModelBudgets);
    if (effective <= 0) return config;
    hookState.lastLimitStamped = effective;
    hookState.lastCascadeId = cascadeId;

    const prevCheckpoint = config.checkpointConfig;
    const isProtoV2Config = hasProtoV2TypeName(config);
    const hasProtoV2Checkpoint = hasProtoV2TypeName(prevCheckpoint);
    // protobuf-es v2 rejects a plain `checkpointConfig` init object inside a message that already
    // carries `$typeName` (`ForeignFieldError: ... with message undefined`). When we have to create
    // it from scratch, hand the host a `$typeName`-less clone so its internal `create(Schema, init)`
    // fills the schema defaults and child `$typeName` itself; every other valid child message is
    // preserved as-is by `create()`.
    const needHostCheckpointInit = isProtoV2Config && !hasProtoV2Checkpoint;
    let nextCheckpoint = prevCheckpoint && typeof prevCheckpoint === 'object' ? prevCheckpoint : {};
    const already = Math.round(Number(nextCheckpoint.maxTokenLimit)) || 0;
    const alreadyThreshold = Math.round(Number(nextCheckpoint.tokenThreshold)) || 0;
    if (already === effective && alreadyThreshold === effective && !needHostCheckpointInit) return config;

    nextCheckpoint =
      assignPreservingProto(nextCheckpoint, {
        maxTokenLimit: effective,
        tokenThreshold: effective
      }) || nextCheckpoint;

    const nextConfig =
      assignPreservingProto(config, {
        checkpointConfig: nextCheckpoint
      }) || config;

    return needHostCheckpointInit && nextConfig !== config ? stripProtoV2TypeName(nextConfig) : nextConfig;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* React fiber discovery + sendUserCascadeMessage interception.                                 */
  /* ------------------------------------------------------------------------------------------ */

  const hookState = {
    installed: false,
    sendService: null,
    originalSend: null,
    propName: '',
    wrapper: null,
    installCount: 0,
    lastError: '',
    lastLimitStamped: 0,
    lastCascadeId: ''
  };

  function fiberKeyOf(node) {
    if (!node || typeof node !== 'object') return '';
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) return k;
    }
    return '';
  }

  function looksLikeSendService(value) {
    return (
      Boolean(value) &&
      typeof value === 'object' &&
      typeof value.forkConversation === 'function' &&
      typeof value.sendUserCascadeMessage === 'function'
    );
  }

  /**
   * How far the up-walk from an input node may travel before giving up.
   *
   * 2.40.0 wraps the composer in far more layers than the 2.16 builds did: the Service context now
   * sits ~190 `return` hops above `antigravity.agentSidePanelInputBox`. The old 40-hop ceiling stopped
   * miles short, which silently disabled the whole checkpoint hook.
   */
  const MAX_FIBER_RETURN_DEPTH = 400;

  /** Node budget for the detached-tree fallback; one pass costs a few dozen microseconds. */
  const MAX_FIBER_TREE_NODES = 4000;

  /** Returns the Service held by a `tag === 10` fiber, or null. */
  function serviceOnFiber(fiber) {
    if (!fiber || fiber.tag !== 10) return null;
    const val = fiber.memoizedProps && fiber.memoizedProps.value;
    if (looksLikeSendService(val)) return val;
    const nested = val && val.service;
    if (looksLikeSendService(nested)) return nested;
    return null;
  }

  /**
   * Walks up from any mounted node looking for the conversation Service context.
   *
   * `tag === 10` is a FunctionComponent's fiber tag; the Service itself is the context value, which
   * is why the check is on `memoizedProps.value` rather than on the props of the element.
   */
  function findSendServiceFrom(node) {
    const fk = fiberKeyOf(node);
    if (!fk) return null;
    let cur = node[fk];
    for (let depth = 0; depth < MAX_FIBER_RETURN_DEPTH && cur; depth++, cur = cur.return) {
      const hit = serviceOnFiber(cur);
      if (hit) return hit;
    }
    return null;
  }

  /** Pulls the React root/host fiber parked on a container element, whichever key React used. */
  function rootFiberOf(el) {
    if (!el || typeof el !== 'object') return null;
    let keys;
    try {
      keys = Object.keys(el);
    } catch {
      return null;
    }
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (
        k.indexOf('__reactContainer$') === 0 ||
        k.indexOf('__reactFiber$') === 0 ||
        k.indexOf('__reactInternalInstance$') === 0
      ) {
        const fiber = el[k];
        if (fiber && typeof fiber === 'object') return fiber;
      }
    }
    return null;
  }

  /**
   * Depth-first sweep of a detached fiber tree.
   *
   * A Provider that is not on the up-walk path of any probe node is unreachable by `return` hops; this
   * walks `child` / `sibling` instead and is only paid when every up-walk probe came back empty.
   */
  function findSendServiceInTree(rootEl) {
    const start = rootFiberOf(rootEl);
    if (!start) return null;
    const stack = [start];
    let seen = 0;
    while (stack.length > 0 && seen < MAX_FIBER_TREE_NODES) {
      const cur = stack.pop();
      seen += 1;
      if (!cur || typeof cur !== 'object') continue;
      const hit = serviceOnFiber(cur);
      if (hit) return hit;
      if (cur.sibling) stack.push(cur.sibling);
      if (cur.child) stack.push(cur.child);
    }
    return null;
  }

  function collectProbeNodes() {
    const nodes = [];
    const push = (el) => {
      if (el && nodes.indexOf(el) === -1) nodes.push(el);
    };
    try {
      const doc = root.document;
      if (!doc) return nodes;
      push(doc.getElementById('antigravity.agentSidePanelInputBox'));
      push(doc.querySelector('[data-testid="model-selector-trigger"]'));
      push(doc.querySelector('[data-testid="agent-side-panel"]'));
      push(doc.querySelector('[data-testid="conversation-view"]'));
      const anyBox = doc.querySelector('[id^="antigravity."][id$="InputBox"]');
      push(anyBox);
      push(doc.body);
    } catch {
      /* detached document during teardown */
    }
    return nodes;
  }

  function findSendService() {
    const nodes = collectProbeNodes();
    for (let i = 0; i < nodes.length; i++) {
      const hit = findSendServiceFrom(nodes[i]);
      if (hit) return hit;
    }
    // Last resort: the Provider may live on a branch no probe node can reach by walking `return`.
    let treeRoot = null;
    try {
      const doc = root.document;
      treeRoot = doc && (doc.getElementById('root') || doc.body);
    } catch {
      /* detached document during teardown */
    }
    return treeRoot ? findSendServiceInTree(treeRoot) : null;
  }

  /** Runs the original call with a patched config, and never swallows a legitimate throw. */
  function makeSendWrapper(service, originalSend) {
    return function patchedSendUserCascadeMessage() {
      const args = arguments;
      try {
        const patched = patchSendArguments(service, args);
        if (patched) return originalSend.apply(service, patched);
      } catch (err) {
        hookState.lastError = err && err.message ? String(err.message) : String(err || 'patch_failed');
      }
      return originalSend.apply(service, args);
    };
  }

  /**
   * Returns a patched argument list, or null when nothing needed to change.
   *
   * The host passes the cascade config either as a named field or as a positional object; both
   * shapes are handled, and any other shape falls through to the untouched call.
   */
  function patchSendArguments(service, args) {
    if (!args || args.length === 0) return null;
    const first = args[0];
    const second = args.length > 1 ? args[1] : null;
    const copyOfArgs = () => Array.prototype.slice.call(args);

    const tryPatchIn = (argIndex, holder, parentKey, key) => {
      const cfg = holder[key];
      if (!cfg || typeof cfg !== 'object') return null;
      const next = patchResolveConfig(cfg, first);
      if (next === cfg) return null;
      const nextHolder = assignPreservingProto(holder, { [key]: next });
      if (!nextHolder) return null;
      // When `patchResolveConfig` stripped `$typeName` from a proto v2 CascadeConfig so the host
      // could finish schema initialisation, strip `$typeName` from the wrapper containers too —
      // otherwise the host's `create()` would skip recursive initialisation on the whole request.
      const lostProto = hasProtoV2TypeName(cfg) && !hasProtoV2TypeName(next);
      const finalizedHolder = lostProto && hasProtoV2TypeName(holder) ? stripProtoV2TypeName(nextHolder) : nextHolder;
      const copy = copyOfArgs();
      if (!parentKey) {
        copy[argIndex] = finalizedHolder;
        return copy;
      }
      const root = args[argIndex];
      const nextRoot = assignPreservingProto(root, { [parentKey]: finalizedHolder });
      if (!nextRoot) return null;
      copy[argIndex] = lostProto && hasProtoV2TypeName(root) ? stripProtoV2TypeName(nextRoot) : nextRoot;
      return copy;
    };

    if (first && typeof first === 'object') {
      const holders = [[first, null]];
      if (first.request && typeof first.request === 'object') holders.push([first.request, 'request']);
      if (first.params && typeof first.params === 'object') holders.push([first.params, 'params']);
      for (let i = 0; i < holders.length; i++) {
        const [holder, parentKey] = holders[i];
        const byCascade = tryPatchIn(0, holder, parentKey, 'cascadeConfig');
        if (byCascade) return byCascade;
        const byConfig = tryPatchIn(0, holder, parentKey, 'config');
        if (byConfig) return byConfig;
      }
      // Some builds send the CascadeConfig itself as the first positional argument.
      if (typeof first.checkpointConfig === 'object' || typeof first.trajectoryId === 'string') {
        const next = patchResolveConfig(first, first);
        if (next !== first) {
          const copy = copyOfArgs();
          copy[0] = next;
          return copy;
        }
      }
    }

    if (second && typeof second === 'object') {
      const byCascade = tryPatchIn(1, second, null, 'cascadeConfig');
      if (byCascade) return byCascade;
      const byConfig = tryPatchIn(1, second, null, 'config');
      if (byConfig) return byConfig;
    }

    return null;
  }

  function tryHookSendService(service) {
    if (!looksLikeSendService(service)) return false;
    if (hookState.installed && hookState.sendService === service) return true;

    // A provider rebuild hands over a brand-new Service instance; the old wrapper must be undone so
    // the new one is not wrapping a stale object.
    restoreOriginalSend();

    const originalSend = service.sendUserCascadeMessage;
    const wrapper = makeSendWrapper(service, originalSend);
    try {
      service.sendUserCascadeMessage = wrapper;
    } catch {
      hookState.lastError = 'send_service_readonly';
      return false;
    }
    hookState.installed = true;
    hookState.sendService = service;
    hookState.originalSend = originalSend;
    hookState.wrapper = wrapper;
    hookState.installCount += 1;
    hookState.lastError = '';
    return true;
  }

  function restoreOriginalSend() {
    if (!hookState.installed || !hookState.sendService || !hookState.originalSend) return;
    try {
      if (hookState.sendService.sendUserCascadeMessage === hookState.wrapper) {
        hookState.sendService.sendUserCascadeMessage = hookState.originalSend;
      }
    } catch {
      /* frozen service: nothing to restore */
    }
    hookState.installed = false;
    hookState.sendService = null;
    hookState.originalSend = null;
    hookState.wrapper = null;
  }

  let pollTimer = null;
  let pollDelay = HOOK_POLL_MS;

  function tick() {
    try {
      if (!hookState.installed) {
        const service = findSendService();
        if (service) {
          tryHookSendService(service);
          pollDelay = HOOK_RECHECK_MS;
        } else {
          pollDelay = HOOK_POLL_MS;
        }
      } else {
        // Cheap liveness check: if the Service object is gone the wrapper went with it.
        const service = findSendService();
        if (service && service !== hookState.sendService) {
          tryHookSendService(service);
        }
      }
    } catch (err) {
      hookState.lastError = err && err.message ? String(err.message) : String(err || 'tick_failed');
    }
    pollTimer = root.setTimeout(tick, pollDelay);
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = root.setTimeout(tick, 0);
  }

  function stopPolling() {
    if (!pollTimer) return;
    try {
      root.clearTimeout(pollTimer);
    } catch {}
    pollTimer = null;
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Daemon channel — writes go through a CDP binding added in cdp-bridge.mjs.                    */
  /* ------------------------------------------------------------------------------------------ */

  function notifyDaemon(action, extra) {
    const fn = root.__agContextLimitAction;
    if (typeof fn !== 'function') return;
    const payload = Object.assign(
      {
        reqId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        action
      },
      extra || {}
    );
    try {
      fn(JSON.stringify(payload));
    } catch {
      /* binding rejected the payload: the daemon copy is best-effort only */
    }
  }

  function getStatus() {
    return {
      installed: hookState.installed,
      installCount: hookState.installCount,
      globalLimit,
      sessionCount: sessionLimits.size,
      budgetCount: bootModelBudgets ? Object.keys(bootModelBudgets).length : 0,
      aliasCount: modelEnumAliases ? Object.keys(modelEnumAliases).length : 0,
      lastLimitStamped: hookState.lastLimitStamped,
      lastCascadeId: hookState.lastCascadeId,
      lastError: hookState.lastError
    };
  }

  /* ------------------------------------------------------------------------------------------ */
  /* Public surface + boot.                                                                      */
  /* ------------------------------------------------------------------------------------------ */

  hydrate();

  root.__ag_ctx_limit = {
    VALID_LIMITS: VALID_CONTEXT_LIMITS.slice(),
    MAX_SESSION_LIMITS: MAX_SESSION_CONTEXT_LIMITS,
    isValidContextLimit,
    cleanCascadeId,
    extractExplicitCascadeId,
    isAutoCommitRequest,
    clampLimitToModelBudget,
    getGlobalLimit,
    setGlobalLimit,
    getSessionLimit,
    setSessionLimit,
    clearSessionLimit,
    clearAllSessionLimits,
    listSessionLimits,
    setModelBudgets: (map) => {
      bootModelBudgets = map && typeof map === 'object' ? map : null;
    },
    setModelEnumAliases,
    resolveEffectiveLimit,
    patchResolveConfig,
    installResolveHook,
    tryHookSendService,
    findSendService,
    findSendServiceFrom,
    restoreOriginalSend,
    notifyDaemon,
    getStatus
  };

  /**
   * B-point hook: some builds resolve the config through a separate service method instead of
   * mutating the argument. The caller names the property so an update that renames the minified
   * symbol only needs a new constant, not a new traversal strategy.
   */
  function installResolveHook(target, propName) {
    if (!target || typeof target !== 'object') return false;
    const name = String(propName || hookState.propName || '').trim();
    if (!name || typeof target[name] !== 'function') return false;
    if (target[name].__agCtxResolveWrapped === true) return true;
    const original = target[name];
    const wrapped = function patchedResolve() {
      const out = original.apply(target, arguments);
      try {
        return patchResolveConfig(out, arguments[0] || arguments[1]);
      } catch {
        return out;
      }
    };
    wrapped.__agCtxResolveWrapped = true;
    wrapped.__agCtxResolveOriginal = original;
    try {
      target[name] = wrapped;
    } catch {
      return false;
    }
    hookState.propName = name;
    return true;
  }

  // Daemon 下行回执处理器：用于同步服务端拒绝/重置后的真实状态，避免两端漂移。
  root.__ag_on_ctx_limit_response = (reqId, res) => {
    try {
      if (!res || typeof res !== 'object') return;
      if (res.resetSessions === true) {
        clearAllSessionLimits({ silent: true });
      }
      if (res.ok && typeof res.globalLimit === 'number') {
        const g = Math.round(Number(res.globalLimit));
        globalLimit = isValidContextLimit(g) && g > 0 ? g : 0;
        writeStorage(LS_GLOBAL_KEY, globalLimit > 0 ? String(globalLimit) : null);
      }
    } catch {}
  };

  if (typeof root.addEventListener === 'function') {
    startPolling();
    // A reload (or a daemon reconnect) loses whatever the previous tab had pushed; one sync keeps
    // the daemon's session map and the renderer's localStorage view from drifting apart.
    if (sessionLimits.size > 0) {
      const plain = {};
      for (const [cid, lim] of sessionLimits) plain[cid] = lim;
      notifyDaemon('sync-sessions', { sessions: plain });
    }
    if (Array.isArray(root.__ag_cleanup_fns)) {
      root.__ag_cleanup_fns.push(() => {
        stopPolling();
        restoreOriginalSend();
      });
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
