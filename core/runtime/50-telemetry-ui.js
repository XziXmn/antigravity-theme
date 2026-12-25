/**
 * Part 50: Telemetry Pill, Hover Bento Tooltip, Per-Turn Badges & Live 4-State Probe Loop
 * Supports single, split-screen (multi-conversation), and Side Question (旁路提问) panes.
 */
  // Remove any stale DOM nodes and observers from a prior bundle version so fresh listeners attach cleanly
  try {
    for (const staleId of ['ag-live-metrics-pill', 'ag-side-metrics-pill', 'ag-subagent-metrics-pill', 'ag-live-metrics-tooltip', 'ag-turn-metrics-tooltip', 'ag-composer-quota-halo']) {
      const staleEl = document.getElementById(staleId);
      if (staleEl) staleEl.remove();
    }
    document.querySelectorAll('.ag-live-metrics-pill, .ag-composer-compact-rim, .ag-compact-swap-line, .ag-task-whisper, #ag-composer-quota-halo, svg[id*="quota-halo"]').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
    document.querySelectorAll('[data-ag-turn-row]').forEach((el) => el.removeAttribute('data-ag-turn-row'));
    document.querySelectorAll('[data-ag-compact-fx]').forEach((el) => el.removeAttribute('data-ag-compact-fx'));
    document.querySelectorAll('[data-ag-compact-phase]').forEach((el) => el.removeAttribute('data-ag-compact-phase'));
    if (window.__ag_pane_states && typeof window.__ag_pane_states === 'object') {
      for (const k of Object.keys(window.__ag_pane_states)) {
        const ps = window.__ag_pane_states[k];
        if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        }
        if (ps && ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
        }
      }
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
  } catch (e) {}

  let disposed = false;
  let popStateTimer = null;
  const AG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const metricsByCid = (window.__ag_metrics_by_cid = {});
  const paneStates = (window.__ag_pane_states = {});

  function getOrCreatePaneState(key) {
    if (!paneStates[key]) {
      paneStates[key] = {
        cid: '',
        unconnStartMs: 0,
        pendingKind: 'idle',
        waitStartMs: 0,
        lastSteps: 0,
        lastGens: 0,
        lastStreamLen: 0,
        slashCompacting: false,
        rowMode: '',
        layoutSig: '',
        ro: null,
        roObserved: null,
        roRaf: 0,
        lastSnap: null
      };
    }
    return paneStates[key];
  }

  function storeMetricsPayload(cid, payload) {
    if (!cid || !payload) return;
    if (Object.prototype.hasOwnProperty.call(metricsByCid, cid)) {
      delete metricsByCid[cid];
    }
    metricsByCid[cid] = payload;
    const keys = Object.keys(metricsByCid);
    if (keys.length > 12) {
      delete metricsByCid[keys[0]];
    }
    if (typeof window.__ag_sync_overview_extensions === 'function') {
      try { window.__ag_sync_overview_extensions(); } catch {}
    }
  }

  function extractCascadeId() {
    try {
      const pathStr = String(window.location && window.location.pathname ? window.location.pathname : '');
      const mRoute = pathStr.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-zA-Z_-]{8,})/i);
      if (mRoute && mRoute[1] && !/^conversation$/i.test(mRoute[1])) return mRoute[1];
      const mainView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const viewCid = mainView ? String(mainView.getAttribute('data-cascade-id') || '').trim() : '';
      if (AG_UUID_RE.test(viewCid)) return viewCid;
      if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
        const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
        const selCid = selRow ? String(selRow.getAttribute('data-cascade-id') || '').trim() : '';
        if (selCid && !/^conversation$/i.test(selCid)) return selCid;
      }
    } catch (e) {}
    return '';
  }

  function isPaneElementHidden(el) {
    if (!el) return false;
    try {
      if (el.closest && el.closest('[hidden]')) return true;
      if (typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs && cs.display === 'none') return true;
      }
    } catch (e) {}
    return false;
  }

  function findElementFiber(el) {
    if (!el || typeof el !== 'object') return null;
    const fk = Object.keys(el).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
    );
    return fk ? el[fk] : null;
  }

  function extractBoxFiberCascadeId(box, boundaryEl = null) {
    try {
      if (!box) return '';
      let cur = findElementFiber(box);
      const stop = boundaryEl ? findElementFiber(boundaryEl) : null;
      const maxSteps = boundaryEl ? 60 : 40;
      let candidate = '';
      for (let i = 0; i < maxSteps && cur; i++, cur = cur.return) {
        if (boundaryEl && (cur === stop || (stop && stop.alternate && cur === stop.alternate) || cur.stateNode === boundaryEl)) {
          return candidate;
        }
        if (!candidate) {
          const props = cur.memoizedProps;
          const val = props && props.value;
          const asp =
            val &&
            ((val.cascadeContext && val.cascadeContext.state && val.cascadeContext.state.agentStateProvider) ||
              val.agentStateProvider);
          let found = '';
          if (asp && typeof asp.getState === 'function') {
            const st = asp.getState();
            const cid = st && st.conversationId ? String(st.conversationId).trim() : '';
            if (AG_UUID_RE.test(cid)) found = cid;
          }
          if (!found && props) {
            const cands = [
              props.cascadeId,
              props.conversationId,
              props.effectiveCascadeId,
              val && val.cascadeId,
              val && val.cascadeContext && val.cascadeContext.cascadeId
            ];
            for (let j = 0; j < cands.length; j++) {
              const s = typeof cands[j] === 'string' ? cands[j].trim() : '';
              if (AG_UUID_RE.test(s)) {
                found = s;
                break;
              }
            }
          }
          if (found) {
            if (!boundaryEl) return found;
            candidate = found;
          }
        }
      }
      return boundaryEl ? '' : candidate;
    } catch (e) {}
    return '';
  }

  function extractMainPaneCascadeId(box, convView, allowGlobalFallback) {
    try {
      if (convView) {
        const attrCid = String(
          convView.getAttribute('data-cascade-id') ||
            convView.getAttribute('data-quotable-pane-cascade-id') ||
            ''
        ).trim();
        if (AG_UUID_RE.test(attrCid)) return attrCid;
      }
      const cidHolder = box && box.closest ? box.closest('[data-cascade-id]') : null;
      if (
        cidHolder &&
        (!cidHolder.closest ||
          (!cidHolder.closest('[data-testid="side-question-tab-content"]') &&
            !cidHolder.closest('[data-testid="subagent-tab-composer"]') &&
            !cidHolder.closest('[data-media-drop-scope="subpane"]')))
      ) {
        const holderCid = String(cidHolder.getAttribute('data-cascade-id') || '').trim();
        if (AG_UUID_RE.test(holderCid)) return holderCid;
      }
      const fiberCid = extractBoxFiberCascadeId(box);
      if (AG_UUID_RE.test(fiberCid)) return fiberCid;
    } catch (e) {}
    return allowGlobalFallback ? extractCascadeId() : '';
  }

  function extractSideCascadeId(sideContent, box) {
    try {
      if (sideContent) {
        const convEl = sideContent.querySelector('[data-testid="side-question-tab-conversation"]');
        const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
        if (AG_UUID_RE.test(attrCid)) return attrCid;
      }
      const holder = box && box.closest ? box.closest('[data-cascade-id]') : null;
      if (holder && (!sideContent || sideContent === holder || (sideContent.contains && sideContent.contains(holder)))) {
        const holderCid = String(holder.getAttribute('data-cascade-id') || '').trim();
        if (AG_UUID_RE.test(holderCid)) return holderCid;
      }
      const fiberCid = extractBoxFiberCascadeId(box, sideContent || null);
      if (AG_UUID_RE.test(fiberCid)) return fiberCid;
    } catch (e) {}
    return '';
  }

  function extractSubagentCascadeId(subpane, box) {
    try {
      if (subpane) {
        const convEl = subpane.querySelector('[data-testid="subagent-tab-conversation"]');
        const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
        if (AG_UUID_RE.test(attrCid)) return attrCid;
        const selfCid = String(subpane.getAttribute('data-cascade-id') || '').trim();
        if (AG_UUID_RE.test(selfCid)) return selfCid;
      }
      const holder = box && box.closest ? box.closest('[data-cascade-id]') : null;
      if (holder && (!subpane || subpane.contains(holder))) {
        const holderCid = String(holder.getAttribute('data-cascade-id') || '').trim();
        if (AG_UUID_RE.test(holderCid)) return holderCid;
      }
      const fiberCid = extractBoxFiberCascadeId(box, subpane || null);
      if (AG_UUID_RE.test(fiberCid)) return fiberCid;
    } catch (e) {}
    return '';
  }

  function discoverConversationPanes() {
    const panes = [];
    try {
      const boxes = document.querySelectorAll('[id="' + SELECTORS.inputBoxId + '"]');
      const mainEntries = [];
      const sideEntries = [];
      const subagentEntries = [];
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const sideContent = box.closest ? box.closest('[data-testid="side-question-tab-content"]') : null;
        const inSide = Boolean(
          sideContent || (box.closest && box.closest('[data-testid="side-question-tab-composer"]'))
        );
        const subagentComposer = !inSide && box.closest ? box.closest('[data-testid="subagent-tab-composer"]') : null;
        if (inSide) {
          const container = sideContent || box.parentElement || document;
          if (isPaneElementHidden(box) || (sideContent && isPaneElementHidden(sideContent))) continue;
          sideEntries.push({ box, sideContent, container });
        } else if (subagentComposer) {
          const subpane =
            (subagentComposer.closest ? subagentComposer.closest('[data-media-drop-scope="subpane"]') : null) ||
            subagentComposer.parentElement ||
            null;
          const container = subpane || subagentComposer;
          if (isPaneElementHidden(box) || (subpane && isPaneElementHidden(subpane))) continue;
          subagentEntries.push({ box, subpane, container });
        } else {
          const convView = box.closest ? box.closest('[data-testid="conversation-view"]') : null;
          if (isPaneElementHidden(box) || (convView && isPaneElementHidden(convView))) continue;
          mainEntries.push({ box, convView });
        }
      }
      const allowGlobalFallback = mainEntries.length === 1;
      for (let i = 0; i < mainEntries.length; i++) {
        const { box, convView } = mainEntries[i];
        panes.push({
          key: i === 0 ? 'main' : 'main-' + i,
          pillId: i === 0 ? 'ag-live-metrics-pill' : 'ag-live-metrics-pill-' + i,
          inputBox: box,
          container: convView || document,
          cid: extractMainPaneCascadeId(box, convView, allowGlobalFallback)
        });
      }
      for (let i = 0; i < sideEntries.length; i++) {
        const { box, sideContent, container } = sideEntries[i];
        panes.push({
          key: i === 0 ? 'side' : 'side-' + i,
          pillId: i === 0 ? 'ag-side-metrics-pill' : 'ag-side-metrics-pill-' + i,
          inputBox: box,
          container,
          cid: extractSideCascadeId(sideContent, box)
        });
      }
      for (let i = 0; i < subagentEntries.length; i++) {
        const { box, subpane, container } = subagentEntries[i];
        panes.push({
          key: i === 0 ? 'subagent' : 'subagent-' + i,
          pillId: i === 0 ? 'ag-subagent-metrics-pill' : 'ag-subagent-metrics-pill-' + i,
          inputBox: box,
          container,
          cid: extractSubagentCascadeId(subpane, box)
        });
      }
    } catch (e) {}
    return panes;
  }

  function getPaneByKey(paneKey) {
    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      if (panes[i].key === paneKey) return panes[i];
    }
    return null;
  }

  function getWatchedCascadeIds(existingPanes) {
    const out = [];
    const add = (id) => {
      const s = String(id || '').trim();
      if (AG_UUID_RE.test(s) && !out.includes(s)) out.push(s);
    };
    const panes = Array.isArray(existingPanes) ? existingPanes : discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      add(panes[i].cid);
    }
    try {
      document.querySelectorAll('[data-testid="conversation-view"]').forEach((cv) => {
        if (isPaneElementHidden(cv)) return;
        add(cv.getAttribute('data-cascade-id') || cv.getAttribute('data-quotable-pane-cascade-id'));
      });
    } catch (e) {}
    if (out.length === 0) {
      add(extractCascadeId());
    }
    try {
      document.querySelectorAll('[data-testid="side-question-tab-content"]').forEach((sc) => {
        if (isPaneElementHidden(sc)) return;
        add(extractSideCascadeId(sc));
      });
    } catch (e) {}
    try {
      document.querySelectorAll('[data-testid="subagent-tab-conversation"]').forEach((sc) => {
        if (isPaneElementHidden(sc)) return;
        add(sc.getAttribute('data-cascade-id'));
      });
    } catch (e) {}
    return out;
  }

  window.__ag_get_watched_cascade_ids = getWatchedCascadeIds;

  function isMetricsRouteActive(pane) {
    if (!MODULES.metrics) return false;
    if (!pane) return false;
    if (pane.cid) return true;
    return Boolean(pane.inputBox);
  }

  function positionMetricsTooltip(pill, tt, inputBox) {
    if (!pill || !tt) return;
    try {
      const rect = pill.getBoundingClientRect();
      const textEl = pill.querySelector('.ag-live-metrics-text');
      const textRect = textEl ? textEl.getBoundingClientRect() : null;
      const anchorRect = textRect && textRect.width > 0 && textRect.height > 0 ? textRect : rect;
      const box = inputBox || pill.closest('[id="' + SELECTORS.inputBoxId + '"]') || document.getElementById(SELECTORS.inputBoxId);
      const boxRect = box ? box.getBoundingClientRect() : null;
      const anchorTop = rect.height > 0 ? rect.top : boxRect ? boxRect.top : 0;
      const anchorLeft =
        anchorRect && anchorRect.width > 0
          ? anchorRect.left + anchorRect.width / 2
          : boxRect
          ? boxRect.left + boxRect.width / 2
          : 0;
      const ttW = tt.offsetWidth || tt.getBoundingClientRect().width || 332;
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const left = Math.max(12, Math.min(Math.round(anchorLeft - ttW / 2), vw - ttW - 12));
      const bottomPx = Math.max(12, Math.round(vh - anchorTop + 10));
      const wrap = tt.querySelector('.ag-tt-wrap');
      if (wrap) {
        wrap.style.maxHeight = Math.max(180, Math.round(anchorTop - 24)) + 'px';
        wrap.style.overflowY = 'auto';
      }
      tt.style.top = 'auto';
      tt.style.bottom = bottomPx + 'px';
      tt.style.left = left + 'px';
    } catch (e) {}
  }

  function classifyFlowArmorChip({
    mode = 'default',
    isActive = false,
    needsRestart = false,
    verdict = '',
    actionTypes = [],
    modeLabel = '',
    statusMap = {}
  } = {}) {
    const m = String(mode || 'default');
    const v = String(verdict || '').toLowerCase();
    const acts = Array.isArray(actionTypes) ? actionTypes.map((a) => String(a || '')) : [];
    if (!isActive && m !== 'default') {
      return { kind: 'unpatched', text: statusMap.unpatched || 'Direct', className: 'is-warn' };
    }
    if (
      m !== 'default' &&
      acts.includes('staging-rewrite') &&
      (v === 'staged' || v === 'pass' || v === 'continued')
    ) {
      return { kind: 'reframed', text: statusMap.reframed || 'Reframed', className: 'is-reframed' };
    }
    if (
      m !== 'default' &&
      (acts.includes('escalate-retry') ||
        acts.includes('model-remap') ||
        acts.includes('continue') ||
        v === 'staged' ||
        v === 'continued')
    ) {
      return { kind: 'recovered', text: statusMap.recovered || 'Recovered', className: 'is-recovered' };
    }
    if (m !== 'default' && (v === 'refused' || v === 'blocked' || v === 'empty')) {
      return { kind: 'blocked', text: statusMap.blocked || 'Blocked', className: 'is-err' };
    }
    return {
      kind: 'mode',
      text: modeLabel,
      className: isActive && m !== 'default' && !needsRestart ? 'is-on' : ''
    };
  }

  function resolveFlowInjectRowModel({
    mode = 'default',
    unpatchedWarn = false,
    chars = 0,
    stripped = 0,
    sanitized = 0,
    personaName = '',
    isEn = false,
    isTw = false,
    statusMap = {},
    injectCopy = {}
  } = {}) {
    const m = String(mode || 'default');
    const c = Math.max(0, Number(chars) || 0);
    const clean = Math.max(0, Number(stripped) || 0) + Math.max(0, Number(sanitized) || 0);
    const pName = String(personaName || '').trim();
    const fmtChars = c >= 1000 ? (c / 1000).toFixed(1) + 'k' : String(c);
    const unit = injectCopy.unitChars || (isEn ? 'chars' : '字');
    const cleanTxt = (n) => String(injectCopy.cleanFmt || '{n} cleaned').replace('{n}', String(n));
    if (unpatchedWarn) {
      return { dotTone: 'is-warn', value: statusMap.unpatched || (isEn ? 'Direct' : '未接管') };
    }
    if (m === 'default' && c === 0 && clean === 0) {
      return { dotTone: 'is-idle', value: injectCopy.direct || (isEn ? 'Direct' : '直通') };
    }
    if (c > 0 && clean > 0) {
      const value = isEn ? fmtChars + ' · ' + cleanTxt(clean) : fmtChars + ' ' + unit + ' · ' + cleanTxt(clean);
      return { dotTone: 'is-ready', value };
    }
    if (c > 0) {
      const base = fmtChars + ' ' + unit;
      return { dotTone: 'is-ready', value: pName ? base + ' · ' + pName : base };
    }
    if (clean > 0) {
      return { dotTone: 'is-ready', value: cleanTxt(clean) };
    }
    if (m === 'default') {
      return { dotTone: 'is-idle', value: injectCopy.direct || (isEn ? 'Direct' : '直通') };
    }
    return { dotTone: 'is-idle', value: injectCopy.pending || (isTw ? '待發首輪' : isEn ? 'Pending' : '待发首轮') };
  }

  function getTelemetryLoc() {
    return typeof resolvePluginUiLocale === 'function' ? resolvePluginUiLocale() : I18N_LOCALE || 'zh-CN';
  }

  function syncTooltipFlowOverlay(tt, paneKey) {
    if (!tt) return;
    const wrap = tt.querySelector('.ag-tt-wrap');
    if (!wrap) return;
    wrap.querySelectorAll('.ag-tt-flow-bar').forEach((el) => el.remove());

    const loc = getTelemetryLoc();
    const isEn = loc === 'en';
    const isTw = loc === 'zh-TW';
    const modeMap = isEn
      ? { default: 'Default', writing: 'Writing', engineering: 'Eng', redteam: 'Redteam', full: 'Full' }
      : isTw
      ? { default: '預設', writing: '寫作', engineering: '工程', redteam: '紅隊', full: '全面' }
      : { default: '默认', writing: '写作', engineering: '工程', redteam: '红队', full: '全面' };
    const statusMap = isEn
      ? { unpatched: 'Direct', reframed: 'Reframed', recovered: 'Recovered', blocked: 'Blocked' }
      : isTw
      ? { unpatched: '未接管', reframed: '已改寫', recovered: '已撈回', blocked: '受阻' }
      : { unpatched: '未接管', reframed: '已改写', recovered: '已捞回', blocked: '受阻' };
    const injectCopy = isEn
      ? { lbl: 'Prompt', direct: 'Direct', pending: 'Pending', unitChars: 'chars', cleanFmt: '{n} cleaned' }
      : isTw
      ? { lbl: '注入', direct: '直通', pending: '待發首輪', unitChars: '字', cleanFmt: '清理 {n} 處' }
      : { lbl: '注入', direct: '直通', pending: '待发首轮', unitChars: '字', cleanFmt: '清理 {n} 处' };

    const cache = window.__ag_flow_status_state;
    const pk = paneKey === 'side' ? 'side' : 'main';
    const paneSt = (cache && cache.panes && cache.panes[pk]) || {
      mode: (boot.flow && boot.flow.defaultMode) || 'default',
      runtime: null
    };
    const proxy = (cache && cache.proxy) || { running: false, port: (boot.flow && boot.flow.port) || 18100 };
    const asar = (cache && cache.asar) || { found: false, patched: false };

    const mode = String(paneSt.mode || 'default');
    const modeLabel = modeMap[mode] || modeMap.default;
    const isActive = Boolean(proxy.running && asar.patched && !asar.needsRestart);
    const unpatchedWarn = !isActive && mode !== 'default';
    const rt = paneSt.runtime && typeof paneSt.runtime === 'object' ? paneSt.runtime : null;
    const rawActs = Array.isArray(rt?.lastActions) ? rt.lastActions : [];
    const actionTypes = rawActs
      .map((a) => String(a && typeof a === 'object' ? a.type || '' : a || ''))
      .filter(Boolean);
    const verdict = String(rt?.lastVerdict || '').toLowerCase();
    const lastDetail = String(rt?.lastDetail || '');
    const chip = classifyFlowArmorChip({
      mode,
      isActive,
      needsRestart: Boolean(asar.needsRestart),
      verdict,
      actionTypes,
      modeLabel,
      statusMap
    });

    const relayTxt = proxy.running
      ? asar.needsRestart
        ? isEn
          ? 'Restart needed :'
          : isTw
          ? '需重啟 :'
          : '需重启 :'
        : (asar.patched ? (isEn ? 'Relay Active :' : '接管 :') : isEn ? 'Unpatched (Direct) :' : '未接管(直连) :') +
          proxy.port
      : isEn
      ? 'Relay Off'
      : '未启动';
    const tipParts = [modeLabel, relayTxt];
    if (lastDetail) tipParts.push(lastDetail);
    const tipText = tipParts.join(' · ');

    const slot = wrap.querySelector('.ag-tt-flow-chip-slot');
    if (slot) {
      if (!MODULES.flow) {
        slot.innerHTML = '';
        slot.removeAttribute('data-ag-flow-sig');
      } else {
        const sig = chip.text + '|' + chip.className + '|' + tipText;
        if (slot.getAttribute('data-ag-flow-sig') !== sig) {
          slot.setAttribute('data-ag-flow-sig', sig);
          slot.innerHTML =
            '<span class="ag-tt-flow-chip' +
            (chip.className ? ' ' + chip.className : '') +
            '" title="' +
            escapeStatusHtml(tipText) +
            '">' +
            '<i class="ag-tt-flow-chip-dot"></i>' +
            escapeStatusHtml(chip.text) +
            '</span>';
        }
      }
    }

    const compStatus = wrap.querySelector('.ag-tt-comp-status');
    if (!compStatus) return;
    const existingRow = compStatus.querySelector('.ag-tt-flow-inject-row');
    if (!MODULES.flow) {
      if (existingRow) existingRow.remove();
      return;
    }

    const fallbackDiag = cache && cache.liveDiag && typeof cache.liveDiag === 'object' ? cache.liveDiag : null;
    let diag = rt && rt.lastDiag && typeof rt.lastDiag === 'object' ? rt.lastDiag : null;
    if (!diag && fallbackDiag && mode !== 'default' && (!fallbackDiag.mode || fallbackDiag.mode === mode)) {
      diag = fallbackDiag;
    }
    const chars = Number(diag?.injectedChars || 0);
    const stripped = Number(diag?.hostStrippedBlocks || 0);
    const sanitized = Number(diag?.sanitizedCount || 0);
    const personaName =
      diag && diag.personaSource && diag.personaSource !== 'none' ? String(diag.personaName || '').trim() : '';
    const presetIds = Array.isArray(diag?.autoPresets) ? diag.autoPresets.filter(Boolean) : [];
    const rowModel = resolveFlowInjectRowModel({
      mode,
      unpatchedWarn,
      chars,
      stripped,
      sanitized,
      personaName,
      isEn,
      isTw,
      statusMap,
      injectCopy
    });

    const titleParts = [modeLabel];
    if (diag) {
      const ch = String(diag.channel || 'none');
      if (ch !== 'none') titleParts.push((isEn ? 'Channel: ' : '通道：') + ch);
      if (chars > 0) titleParts.push((isEn ? 'Injected ' : '注入 ') + chars + (isEn ? ' chars' : ' 字'));
      if (stripped > 0) titleParts.push((isEn ? 'Stripped ' : '剥离护栏 ') + stripped + (isEn ? ' blocks' : ' 段'));
      if (sanitized > 0) titleParts.push((isEn ? 'Sanitized ' : '中和热词 ') + sanitized + (isEn ? ' terms' : ' 处'));
      if (presetIds.length > 0) titleParts.push((isEn ? 'Preset: ' : '预设：') + presetIds.join(', '));
      if (personaName) titleParts.push((isEn ? 'Persona: ' : '人设：') + personaName);
    } else if (!unpatchedWarn) {
      titleParts.push(relayTxt);
    }
    if (actionTypes.length > 0) titleParts.push((isEn ? 'Actions: ' : '最近动作：') + [...new Set(actionTypes)].join(' / '));
    const rowTitle = titleParts.join(' · ');
    const rowSig = [rowModel.dotTone, rowModel.value, rowTitle, injectCopy.lbl].join('|');

    if (existingRow && existingRow.getAttribute('data-ag-flow-inject-sig') === rowSig) return;
    if (existingRow) existingRow.remove();
    compStatus.insertAdjacentHTML(
      'beforeend',
      '<div class="ag-tt-comp-row ag-tt-flow-inject-row" data-ag-flow-inject-sig="' +
        escapeStatusHtml(rowSig) +
        '" title="' +
        escapeStatusHtml(rowTitle) +
        '">' +
        '<span class="ag-tt-comp-lbl"><i class="ag-tt-comp-dot ' +
        rowModel.dotTone +
        '"></i>' +
        escapeStatusHtml(injectCopy.lbl) +
        '</span>' +
        '<span class="ag-tt-comp-val">' +
        escapeStatusHtml(rowModel.value) +
        '</span>' +
        '</div>'
    );
  }

  window.__ag_refresh_telemetry_flow = function () {
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt) return;
    syncTooltipCacheObs(tt);
    syncTooltipQuotaOverlay(tt);
    syncTooltipFlowOverlay(tt, window.__ag_tt_owner_pane || 'main');
  };

  function formatQuotaResetDuration(sec, loc) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
    if (sec < 60) return loc === 'en' ? '<1m' : '<1分';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return d + 'd' + (h > 0 ? h + 'h' : '');
    if (h > 0) return h + 'h' + (m > 0 ? m + 'm' : '');
    return m + 'm';
  }

  function requestQuotaStatus(force = false, minGapMs = 3000) {
    if (typeof window.__agGetQuotaStatus !== 'function') return;
    const now = Date.now();
    const last = window.__ag_quota_state;
    if (window.__ag_quota_loading) return;
    if (last && last.fetchedAt && now - last.fetchedAt < minGapMs) return;
    window.__ag_quota_loading = true;
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt) {
      tt.querySelectorAll('.ag-tt-quota-refresh').forEach((btn) => btn.classList.add('is-loading'));
    }
    try {
      window.__agGetQuotaStatus(JSON.stringify({ reqId: 'q-' + now, force: Boolean(force) }));
    } catch {
      window.__ag_quota_loading = false;
    }
  }

  function resolveLiveQuotaWindow(win, nowMs) {
    if (!win || typeof win !== 'object') return null;
    const pct = typeof win.remainingPct === 'number' ? Math.max(0, Math.min(100, win.remainingPct)) : null;
    let resetInSec =
      typeof win.resetInSec === 'number' && Number.isFinite(win.resetInSec) ? Math.max(0, win.resetInSec) : null;
    const resetMs = win.resetTime ? Date.parse(win.resetTime) : NaN;
    if (Number.isFinite(resetMs)) {
      const liveSec = Math.round((resetMs - nowMs) / 1000);
      if (liveSec <= 0) {
        return { pct: 100, resetInSec: 0, expired: true };
      }
      resetInSec = liveSec;
    }
    return { pct, resetInSec, expired: false };
  }

  function syncTooltipCacheObs(tt) {
    if (!tt) return;
    const el = tt.querySelector('.ag-tt-cache-obs-val');
    if (!el) return;
    const ts = Number(el.getAttribute('data-last-req-ts') || 0);
    const model = el.getAttribute('data-model') || '';
    if (!ts || !/gemini|claude/i.test(model)) {
      el.textContent = '—';
      return;
    }
    const remMs = 300000 - (Date.now() - ts);
    if (remMs <= 0) {
      el.textContent = getTelemetryLoc() === 'en' ? 'Expired' : '已过 5m';
      return;
    }
    const sec = Math.ceil(remMs / 1000);
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    el.textContent = `≈ ${m}:${s}`;
  }

  const QUOTA_REFRESH_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 8a6 6 0 1 1-1.76-4.24"/><path d="M14 2v4h-4"/></svg>';

  function escQuotaHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isShowClaudeQuotaForTooltip() {
    const prefs = window.__ag_ui_prefs && typeof window.__ag_ui_prefs === 'object' ? window.__ag_ui_prefs : {};
    if (prefs.showClaudeQuota !== undefined) return Boolean(prefs.showClaudeQuota);
    return Boolean(boot.userConfig?.showClaudeQuota ?? boot.showClaudeQuota);
  }

  function filterTooltipQuotaGroups(groups) {
    const list = Array.isArray(groups) ? groups.filter(Boolean) : [];
    if (isShowClaudeQuotaForTooltip()) return list;
    const nonClaude = list.filter((g) => !/claude|gpt/i.test(`${g?.key || ''} ${g?.label || ''}`));
    return nonClaude.length > 0 ? nonClaude : list.slice(0, 1);
  }

  function shortQuotaGroupLabel(g) {
    const raw = String(g?.label || g?.key || '');
    if (/claude|gpt/i.test(raw)) return 'Claude / GPT';
    if (/gemini/i.test(raw)) return 'Gemini';
    return raw;
  }

  function quotaWindowLabel(kind) {
    if (kind === 'weekly') {
      const loc = getTelemetryLoc();
      return loc === 'en' ? '7d' : loc === 'zh-TW' ? '週額' : '周额';
    }
    return '5h';
  }

  function resolveQuotaWindowForTooltip(win, nowMs) {
    if (!win || typeof win !== 'object') return null;
    if (win.disabled) {
      return { pct: null, resetInSec: 0, disabled: true, resetTxt: '' };
    }
    const live = resolveLiveQuotaWindow(win, nowMs);
    const pct = live && typeof live.pct === 'number' ? live.pct : null;
    const resetInSec = live && typeof live.resetInSec === 'number' ? live.resetInSec : 0;
    const resetTxt =
      pct !== null && pct < 100 && resetInSec > 0 ? formatQuotaResetDuration(resetInSec, getTelemetryLoc()) : '';
    return { pct, resetInSec, disabled: false, resetTxt };
  }

  function buildTooltipQuotaSection(visibleGroups, nowMs) {
    const loc = getTelemetryLoc();
    const secTitle = loc === 'en' ? 'Quota' : loc === 'zh-TW' ? '模型額度' : '模型额度';
    const only = visibleGroups.length === 1 ? visibleGroups[0] : null;
    const metaBits = [];
    if (only) {
      const poolName = shortQuotaGroupLabel(only);
      if (poolName) metaBits.push(poolName);
    }
    const planName = String(window.__ag_quota_state?.planName || '').trim();
    if (planName && !metaBits.includes(planName)) metaBits.push(planName);
    const metaHtml = metaBits.length
      ? `<span class="ag-tt-quota-meta">${escQuotaHtml(metaBits.join(' · '))}</span>`
      : '';

    const rows = [];
    const sigParts = [loc, planName];
    for (const g of visibleGroups) {
      const l5 = resolveQuotaWindowForTooltip(g.fiveHour, nowMs);
      const lw = resolveQuotaWindowForTooltip(g.weekly, nowMs);
      const hasLwPct = lw && typeof lw.pct === 'number';
      const hideFiveHour = Boolean(l5 && !l5.disabled && hasLwPct && lw.pct <= 1);
      const groupName = shortQuotaGroupLabel(g);
      const multi = visibleGroups.length > 1;
      const inner = [];
      for (const kind of ['five', 'weekly']) {
        const win = kind === 'five' ? l5 : lw;
        if (!win) continue;
        if (kind === 'five' && hideFiveHour) continue;
        if (!win.disabled && typeof win.pct !== 'number') continue;
        const pct = typeof win.pct === 'number' ? win.pct : null;
        const tone = pct === null ? '' : pct <= 20 ? ' is-crit' : pct <= 50 ? ' is-warn' : '';
        const winLbl = quotaWindowLabel(kind === 'five' ? '5h' : 'weekly');
        const resetTxt = win.disabled ? '' : win.resetTxt;
        const valTxt = win.disabled || pct === null ? '—' : `${pct}%`;
        const poolPrefix = multi ? `${groupName} ` : '';
        const tipParts = [`${poolPrefix}${winLbl}`.trim()];
        if (win.disabled) {
          tipParts.push(loc === 'en' ? 'unavailable' : '不可用');
        } else if (pct !== null) {
          tipParts.push(loc === 'en' ? `${pct}% left` : `剩余 ${pct}%`);
          if (resetTxt) tipParts.push(loc === 'en' ? `resets in ${resetTxt}` : `${resetTxt} 后重置`);
        }
        inner.push(
          `<div class="ag-tt-quota-row${win.disabled ? ' is-disabled' : ''}" title="${escQuotaHtml(
            tipParts.join(' · ')
          )}">` +
            `<span class="ag-tt-quota-win">${escQuotaHtml(winLbl)}</span>` +
            `<span class="ag-tt-quota-track"><span class="ag-tt-quota-fill${tone}" style="width:${
              pct === null ? 0 : pct
            }%"></span></span>` +
            `<span class="ag-tt-quota-val${tone}">${escQuotaHtml(valTxt)}</span>` +
            `<span class="ag-tt-quota-reset">${escQuotaHtml(resetTxt)}</span>` +
            `</div>`
        );
        sigParts.push(`${g.key}|${kind}|${pct}|${resetTxt}|${win.disabled ? 1 : 0}`);
      }
      if (inner.length === 0) continue;
      if (multi) {
        rows.push(`<div class="ag-tt-quota-gname">${escQuotaHtml(groupName)}</div>`);
      }
      rows.push(inner.join(''));
    }
    if (rows.length === 0) return null;

    const loading = window.__ag_quota_loading ? ' is-loading' : '';
    const refreshTitle = loc === 'en' ? 'Refresh quota' : '刷新额度';
    const html =
      `<div class="ag-tt-quota-sec" data-quota-sig="${escQuotaHtml(sigParts.join('~'))}">` +
      `<div class="ag-tt-quota-hdr">` +
      `<span class="ag-tt-quota-hdr-left"><span>${escQuotaHtml(secTitle)}</span>${metaHtml}</span>` +
      `<button type="button" class="ag-tt-quota-refresh${loading}" title="${escQuotaHtml(
        refreshTitle
      )}" aria-label="${escQuotaHtml(refreshTitle)}">${QUOTA_REFRESH_SVG}</button>` +
      `</div>` +
      `<div class="ag-tt-quota-rows">${rows.join('')}</div>` +
      `</div>`;
    return html;
  }

  function syncTooltipQuotaOverlay(tt) {
    if (!tt) return;
    const wrap = tt.querySelector('.ag-tt-wrap');
    if (!wrap) return;
    const statsCol = wrap.querySelector('.ag-tt-col-stats');
    const existing = statsCol ? statsCol.querySelector('.ag-tt-quota-sec') : null;
    if (!statsCol) {
      wrap.querySelectorAll('.ag-tt-quota-box, .ag-tt-quota-l1, .ag-tt-quota-sec').forEach((el) => el.remove());
    }

    const q = window.__ag_quota_state;
    const nowMs = Date.now();
    const groups = q && Array.isArray(q.groups) ? q.groups : [];
    let hasExpiredWindow = false;
    for (const g of groups) {
      const l5 = resolveLiveQuotaWindow(g.fiveHour, nowMs);
      const lw = resolveLiveQuotaWindow(g.weekly, nowMs);
      if ((l5 && l5.expired) || (lw && lw.expired)) {
        hasExpiredWindow = true;
        break;
      }
    }
    if (hasExpiredWindow && q && q.fetchedAt && nowMs - q.fetchedAt >= 15000) {
      requestQuotaStatus(true, 15000);
    }

    if (!statsCol) return;

    const visibleGroups = q && q.ok !== false ? filterTooltipQuotaGroups(groups) : [];
    const html = visibleGroups.length > 0 ? buildTooltipQuotaSection(visibleGroups, nowMs) : null;
    if (!html) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      const nextSig = /data-quota-sig="([^"]*)"/.exec(html);
      if (nextSig && existing.getAttribute('data-quota-sig') === nextSig[1]) {
        const btn = existing.querySelector('.ag-tt-quota-refresh');
        if (btn) btn.classList.toggle('is-loading', Boolean(window.__ag_quota_loading));
        return;
      }
      existing.remove();
    }
    statsCol.insertAdjacentHTML('beforeend', html);
  }

  window.__ag_on_quota_status = function (_reqId, payload) {
    window.__ag_quota_loading = false;
    if (payload && typeof payload === 'object' && Array.isArray(payload.buckets)) {
      window.__ag_quota_state = payload;
    }
    if (typeof window.__ag_refresh_topbar_usage === 'function') {
      try { window.__ag_refresh_topbar_usage(); } catch {}
    }
    if (typeof window.__ag_sync_overview_extensions === 'function') {
      try { window.__ag_sync_overview_extensions(); } catch {}
    }
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt) return;
    syncTooltipQuotaOverlay(tt);
    if (tt.getAttribute('data-visible') === '1') {
      const ownerKey = window.__ag_tt_owner_pane || 'main';
      const ownerPane = getPaneByKey(ownerKey);
      const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
      if (pill) positionMetricsTooltip(pill, tt, ownerPane ? ownerPane.inputBox : null);
    }
  };

  const flowRecoveryByCid = Object.create(null);

  function clearFlowRecoveryForCid(cid) {
    if (!cid) return;
    const cur = flowRecoveryByCid[cid];
    if (cur && cur.timerId) clearTimeout(cur.timerId);
    delete flowRecoveryByCid[cid];
  }

  window.__ag_on_flow_recovery_event = function (ev) {
    if (!ev || typeof ev !== 'object') return;
    const cid = String(ev.cascadeId || '').trim();
    if (!cid) return;
    const type = String(ev.type || '');
    if (type === 'recovery-stage') {
      clearFlowRecoveryForCid(cid);
      const ttlMs = 90000;
      const timerId = setTimeout(() => {
        const cur = flowRecoveryByCid[cid];
        if (cur && cur.timerId === timerId) {
          delete flowRecoveryByCid[cid];
          try { applyPendingWaitVisuals(); } catch {}
        }
      }, ttlMs);
      flowRecoveryByCid[cid] = {
        active: true,
        stage: String(ev.stage || ''),
        reason: String(ev.reason || ''),
        attempt: Number(ev.attempt || 0),
        maxAttempts: Number(ev.maxAttempts || 0),
        targetModel: String(ev.targetModel || ''),
        doneText: '',
        expiresAt: Date.now() + ttlMs,
        timerId
      };
      try { applyPendingWaitVisuals(); } catch {}
      return;
    }
    if (type === 'outcome') {
      const verdict = String(ev.verdict || '');
      if (verdict === 'staged' || verdict === 'continued') {
        clearFlowRecoveryForCid(cid);
        const ttlMs = 6000;
        const doneText = String(ev.detail || (verdict === 'continued' ? '自动续写完成' : '已软重试通过'));
        const timerId = setTimeout(() => {
          const cur = flowRecoveryByCid[cid];
          if (cur && cur.timerId === timerId) {
            delete flowRecoveryByCid[cid];
            try { applyPendingWaitVisuals(); } catch {}
          }
        }, ttlMs);
        flowRecoveryByCid[cid] = {
          active: false,
          stage: '',
          reason: '',
          attempt: 0,
          maxAttempts: 0,
          targetModel: '',
          doneText,
          expiresAt: Date.now() + ttlMs,
          timerId
        };
        try { applyPendingWaitVisuals(); } catch {}
      } else if (flowRecoveryByCid[cid]) {
        clearFlowRecoveryForCid(cid);
        try { applyPendingWaitVisuals(); } catch {}
      }
    }
  };

  function syncTooltipLiveOverlay(tt, snap, ownerPill, ownerBox) {
    if (!tt || !snap) return;
    const chipEl = tt.querySelector('.ag-tt-live-chip');
    if (chipEl) {
      if (chipEl.textContent !== snap.chipText) chipEl.textContent = snap.chipText;
      const targetChipClass = 'ag-tt-live-chip' + (snap.chipClass ? ' ' + snap.chipClass : '');
      if (chipEl.className !== targetChipClass) chipEl.className = targetChipClass;
      if (snap.chipText && snap.dotTitle) {
        if (chipEl.getAttribute('title') !== snap.dotTitle) chipEl.setAttribute('title', snap.dotTitle);
      } else if (chipEl.hasAttribute('title')) {
        chipEl.removeAttribute('title');
      }
    }
    const noteEl = tt.querySelector('.ag-tt-wait-note');
    if (noteEl) {
      noteEl.remove();
    }
    syncTooltipCacheObs(tt);
    syncTooltipQuotaOverlay(tt);
    syncTooltipFlowOverlay(tt, window.__ag_tt_owner_pane || 'main');
  }

  function ensureMetricsTooltipEl() {
    let tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-live-metrics-tooltip';
      document.body.appendChild(tt);
      tt.addEventListener('mouseenter', () => {
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        if (window.__ag_tt_pinned) return;
        if (window.__ag_tt_hide_timer) clearTimeout(window.__ag_tt_hide_timer);
        window.__ag_tt_hide_timer = setTimeout(() => {
          const curTt = document.getElementById('ag-live-metrics-tooltip');
          if (curTt && !window.__ag_tt_pinned) {
            curTt.removeAttribute('data-visible');
            window.__ag_tt_hover_opened_at = 0;
          }
        }, 180);
      });
      tt.addEventListener('click', (e) => {
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        const qBtn = e.target && e.target.closest ? e.target.closest('.ag-tt-quota-refresh') : null;
        if (qBtn) {
          e.preventDefault();
          e.stopPropagation();
          requestQuotaStatus(true);
          return;
        }
        const ctxBtn = e.target && e.target.closest ? e.target.closest('[data-ag-ctx-limit]') : null;
        if (ctxBtn) {
          e.preventDefault();
          e.stopPropagation();
          const ownerKey = window.__ag_tt_owner_pane || 'main';
          const ownerPane = getPaneByKey(ownerKey);
          const cid = String((ownerPane && ownerPane.cid) || (ownerKey === 'main' ? extractCascadeId() : '') || '').trim();
          const val = Number(ctxBtn.getAttribute('data-ag-ctx-limit')) || 0;
          if (cid && window.__ag_ctx_limit && typeof window.__ag_ctx_limit.setSessionLimit === 'function') {
            try {
              window.__ag_ctx_limit.setSessionLimit(cid, val);
            } catch {}
          }
          const group = ctxBtn.parentNode;
          if (group && group.querySelectorAll) {
            const siblings = group.querySelectorAll('[data-ag-ctx-limit]');
            for (let i = 0; i < siblings.length; i++) {
              siblings[i].setAttribute('aria-pressed', siblings[i] === ctxBtn ? 'true' : 'false');
            }
          }
          if (cid && typeof window.__agRequestMetrics === 'function') {
            try {
              window.__agRequestMetrics(cid);
            } catch {}
          }
          return;
        }
        const btn = e.target && e.target.closest ? e.target.closest('.ag-tt-btn-toggle') : null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const expanded = tt.getAttribute('data-expanded') === '1';
        if (expanded) {
          tt.removeAttribute('data-expanded');
        } else {
          tt.setAttribute('data-expanded', '1');
          requestQuotaStatus(true);
        }
        const ownerKey = window.__ag_tt_owner_pane || 'main';
        const ownerPane = getPaneByKey(ownerKey);
        const pill = ownerPane
          ? document.getElementById(ownerPane.pillId)
          : document.getElementById(
              ownerKey === 'side'
                ? 'ag-side-metrics-pill'
                : ownerKey === 'subagent'
                ? 'ag-subagent-metrics-pill'
                : 'ag-live-metrics-pill'
            );
        if (pill) positionMetricsTooltip(pill, tt, ownerPane ? ownerPane.inputBox : null);
      });
    }
    return tt;
  }

  function fitSingleLineNodes(root, selector, minPx = 8.5) {
    if (!root || !root.querySelectorAll) return;
    const nodes = root.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!el) continue;
      el.style.fontSize = '';
      const cw = el.clientWidth;
      const sw = el.scrollWidth;
      if (cw > 0 && sw > cw + 1) {
        const curPx = parseFloat(getComputedStyle(el).fontSize) || 10;
        const nextPx = Math.max(minPx, Number((curPx * (cw / sw) - 0.2).toFixed(2)));
        el.style.fontSize = nextPx + 'px';
      }
    }
  }

  function hydrateTooltipForPane(paneKey) {
    const tt = ensureMetricsTooltipEl();
    if (!tt) return null;
    const pane = getPaneByKey(paneKey);
    const cid = pane ? pane.cid : paneKey === 'main' ? extractCascadeId() : '';
    const m = cid ? metricsByCid[cid] : null;
    if (!m || !m.tooltipHtml) return null;
    const ownerChanged = window.__ag_tt_owner_pane !== paneKey;
    window.__ag_tt_owner_pane = paneKey;
    tt.setAttribute('data-ag-owner-pane', paneKey);
    if (tt.getAttribute('data-ag-raw-tt') !== m.tooltipHtml) {
      tt.setAttribute('data-ag-raw-tt', m.tooltipHtml);
      tt.innerHTML = m.tooltipHtml;
      if (typeof window.__ag_quota_decorate_tt === 'function') {
        window.__ag_quota_decorate_tt(tt, pane ? pane.inputBox : null);
      }
    } else if (ownerChanged && typeof window.__ag_quota_decorate_tt === 'function') {
      window.__ag_quota_decorate_tt(tt, pane ? pane.inputBox : null);
    }
    const ps = paneStates[paneKey];
    if (ps && ps.lastSnap) {
      const pill = document.getElementById(pane ? pane.pillId : 'ag-live-metrics-pill');
      syncTooltipLiveOverlay(tt, ps.lastSnap, pill, pane ? pane.inputBox : null);
    } else {
      syncTooltipCacheObs(tt);
      syncTooltipQuotaOverlay(tt);
      syncTooltipFlowOverlay(tt, paneKey);
    }
    requestQuotaStatus(false);
    fitSingleLineNodes(tt, '.ag-tt-kpi-sub', 8.5);
    return { tt, pane };
  }

  function isMetricsPillEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === 'ag-live-metrics-pill' || el.id === 'ag-side-metrics-pill' || el.id === 'ag-subagent-metrics-pill') {
      return true;
    }
    return Boolean(el.classList && el.classList.contains('ag-live-metrics-pill'));
  }

  function getNonPillChildren(el) {
    const out = [];
    if (!el || !el.children) return out;
    for (let i = 0; i < el.children.length; i++) {
      const ch = el.children[i];
      if (!isMetricsPillEl(ch)) out.push(ch);
    }
    return out;
  }

  function isHorizontalFlexContainer(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return true;
    try {
      const cs = window.getComputedStyle(el);
      const disp = cs && cs.display ? String(cs.display) : '';
      const dir = cs && cs.flexDirection ? String(cs.flexDirection) : '';
      return disp.includes('flex') && dir.startsWith('row');
    } catch (e) {
      return true;
    }
  }

  function isVerticalFlowContainer(el) {
    if (!el || typeof window.getComputedStyle !== 'function') return true;
    try {
      const cs = window.getComputedStyle(el);
      const disp = cs && cs.display ? String(cs.display) : '';
      const dir = cs && cs.flexDirection ? String(cs.flexDirection) : '';
      if (disp.includes('flex')) return dir.startsWith('column');
      return disp !== 'inline' && disp !== 'inline-block' && !disp.includes('inline-grid');
    } catch (e) {
      return true;
    }
  }

  function clearStaleRowModes(inputBox, activeRow, activePill) {
    if (!inputBox || !inputBox.querySelectorAll) return;
    try {
      inputBox.querySelectorAll('[data-ag-row-mode]').forEach((el) => {
        if (el !== activeRow && el !== activePill) {
          el.removeAttribute('data-ag-row-mode');
        }
      });
    } catch (e) {}
  }

  function findInputToolbarContext(inputBox) {
    if (!inputBox) return null;
    const modelTrigger = inputBox.querySelector('[data-testid="model-selector-trigger"]');
    if (!modelTrigger) return null;

    const extractPair = (candidate) => {
      if (!candidate || candidate === inputBox || !inputBox.contains(candidate) || isMetricsPillEl(candidate)) {
        return null;
      }
      const kids = getNonPillChildren(candidate);
      if (kids.length < 2) return null;
      const leftGroup = kids[0];
      const rightGroup = kids[kids.length - 1];
      if (!leftGroup || !rightGroup || leftGroup === rightGroup) return null;
      if (!leftGroup.contains(modelTrigger)) return null;
      return { row: candidate, leftGroup, rightGroup };
    };

    // Prefer Antigravity's canonical composer footer row so inner dropdown/tooltip siblings
    // mounted around model-selector-trigger can never hijack row detection.
    if (modelTrigger.closest) {
      const explicitRow = modelTrigger.closest('.agy-composer-footer, [data-agent-composer-root]');
      const explicitCtx = extractPair(explicitRow);
      if (explicitCtx) return explicitCtx;
    }

    // Structural fallback: pick the outermost full-width horizontal row inside inputBox
    // whose parent flows vertically (so bottom-mode stacking never lands inside a flex-row).
    const boxWidth = inputBox.getBoundingClientRect ? Math.round(inputBox.getBoundingClientRect().width || 0) : 0;
    let best = null;
    let row = modelTrigger.parentElement;
    for (let i = 0; i < 12 && row && row !== inputBox; i++, row = row.parentElement) {
      const ctx = extractPair(row);
      if (!ctx) continue;
      if (!isHorizontalFlexContainer(row)) continue;
      if (row.parentElement && !isVerticalFlowContainer(row.parentElement)) continue;
      if (boxWidth > 0 && row.getBoundingClientRect) {
        const rw = Math.round(row.getBoundingClientRect().width || 0);
        if (rw > 0 && rw < boxWidth * 0.7) continue;
      }
      best = ctx;
    }
    return best;
  }

  function ensureMetricsPillForPane(pane, forceLayout = false, resetHysteresis = false) {
    if (!pane || !pane.inputBox) return null;
    const { key: paneKey, pillId, inputBox, cid } = pane;
    const ctx = findInputToolbarContext(inputBox);
    if (!ctx) return null;
    const { row, leftGroup, rightGroup } = ctx;
    const ps = getOrCreatePaneState(paneKey);

    let pill =
      (inputBox.querySelector && inputBox.querySelector('.ag-live-metrics-pill')) ||
      document.getElementById(pillId);
    if (pill && !inputBox.contains(pill)) {
      const pillOwnerBox = pill.closest ? pill.closest('[id="' + SELECTORS.inputBoxId + '"]') : null;
      if (pillOwnerBox && pillOwnerBox !== inputBox) {
        pill = null;
      }
    }
    if (pill) {
      if (pill.id !== pillId) pill.id = pillId;
      if (pill.getAttribute('data-ag-pane') !== paneKey) {
        pill.setAttribute('data-ag-pane', paneKey);
      }
      const existingTextEl = pill.querySelector ? pill.querySelector('.ag-live-metrics-text') : null;
      if (existingTextEl) {
        if (paneKey === 'main') {
          if (existingTextEl.id !== 'ag-live-metrics-text') existingTextEl.id = 'ag-live-metrics-text';
        } else if (existingTextEl.id) {
          existingTextEl.id = '';
          existingTextEl.removeAttribute('id');
        }
      }
    }
    if (!pill) {
      pill = document.createElement('div');
      pill.id = pillId;
      pill.className = 'ag-live-metrics-pill';
      pill.setAttribute('data-ag-pane', paneKey);
      const textSpanId = paneKey === 'main' ? ' id="ag-live-metrics-text"' : '';
      pill.innerHTML = '<span' + textSpanId + ' class="ag-live-metrics-text"><span class="ag-ctx-pending-dot ag-dot-idle"></span></span>';
      const cachedM = cid ? metricsByCid[cid] : null;
      if (cachedM && cachedM.inlineHtml) {
        const textEl = pill.querySelector('.ag-live-metrics-text');
        if (textEl) {
          textEl.setAttribute('data-ag-raw-html', cachedM.inlineHtml);
          textEl.innerHTML = cachedM.inlineHtml;
        }
      }

      pill.addEventListener('mouseenter', () => {
        const curKey = pill.getAttribute('data-ag-pane') || 'main';
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        if (window.__ag_tt_pinned && window.__ag_tt_owner_pane && window.__ag_tt_owner_pane !== curKey) {
          return;
        }
        if (window.__ag_tt_show_timer) clearTimeout(window.__ag_tt_show_timer);
        window.__ag_tt_show_timer = setTimeout(() => {
          const liveKey = pill.getAttribute('data-ag-pane') || 'main';
          const res = hydrateTooltipForPane(liveKey);
          if (!res || !res.tt || !res.tt.innerHTML.trim()) return;
          if (res.tt.getAttribute('data-visible') !== '1') {
            window.__ag_tt_hover_opened_at = Date.now();
          }
          const ownerBox =
            (res.pane && res.pane.inputBox) ||
            (pill.closest && pill.closest('[id="' + SELECTORS.inputBoxId + '"]')) ||
            null;
          positionMetricsTooltip(pill, res.tt, ownerBox);
          res.tt.setAttribute('data-visible', '1');
          requestQuotaStatus(true);
          if (typeof window.__ag_refresh_flow_state_for_pane === 'function') {
            window.__ag_refresh_flow_state_for_pane(paneKey);
          }
        }, 85);
      });

      pill.addEventListener('mouseleave', () => {
        if (window.__ag_tt_show_timer) {
          clearTimeout(window.__ag_tt_show_timer);
          window.__ag_tt_show_timer = null;
        }
        if (window.__ag_tt_pinned) return;
        if (window.__ag_tt_hide_timer) clearTimeout(window.__ag_tt_hide_timer);
        window.__ag_tt_hide_timer = setTimeout(() => {
          const tt = document.getElementById('ag-live-metrics-tooltip');
          if (tt && !window.__ag_tt_pinned) {
            tt.removeAttribute('data-visible');
            window.__ag_tt_hover_opened_at = 0;
          }
        }, 180);
      });

      pill.addEventListener('click', (e) => {
        e.stopPropagation();
        if (window.__ag_tt_show_timer) {
          clearTimeout(window.__ag_tt_show_timer);
          window.__ag_tt_show_timer = null;
        }
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        const curKey = pill.getAttribute('data-ag-pane') || 'main';
        const prevOwner = window.__ag_tt_owner_pane || '';
        const res = hydrateTooltipForPane(curKey);
        if (!res || !res.tt || !res.tt.innerHTML.trim()) return;
        const tt = res.tt;
        const isVisible = tt.getAttribute('data-visible') === '1';
        const isExpanded = tt.getAttribute('data-expanded') === '1';
        const switchedOwner = prevOwner && prevOwner !== curKey;

        if (!isVisible || !window.__ag_tt_pinned || switchedOwner) {
          // 1st click (or switching from another pane): open & pin L1 summary panel
          tt.removeAttribute('data-expanded');
          tt.setAttribute('data-visible', '1');
          window.__ag_tt_pinned = true;
          window.__ag_tt_hover_opened_at = 0;
          requestQuotaStatus(true);
        } else if (!isExpanded) {
          // 2nd click: expand L2 detail breakdown
          tt.setAttribute('data-expanded', '1');
          tt.setAttribute('data-visible', '1');
          window.__ag_tt_pinned = true;
          requestQuotaStatus(true);
        } else {
          // 3rd click: close panel
          tt.removeAttribute('data-expanded');
          tt.removeAttribute('data-visible');
          window.__ag_tt_pinned = false;
          window.__ag_tt_hover_opened_at = 0;
        }
        if (tt.getAttribute('data-visible') === '1') {
          const ownerBox =
            (res.pane && res.pane.inputBox) ||
            (pill.closest && pill.closest('[id="' + SELECTORS.inputBoxId + '"]')) ||
            null;
          positionMetricsTooltip(pill, tt, ownerBox);
          if (typeof window.__ag_refresh_flow_state_for_pane === 'function') {
            window.__ag_refresh_flow_state_for_pane(paneKey);
          }
        }
      });
    }

    const boxRect = inputBox.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const rowWidth = Math.round(rowRect.width || boxRect.width || 0);
    if (resetHysteresis) ps.rowMode = '';
    const prevMode = ps.rowMode || '';

    let leftUsed = 0;
    for (let i = 0; i < leftGroup.children.length; i++) {
      const ch = leftGroup.children[i];
      if (ch === pill || isMetricsPillEl(ch)) continue;
      leftUsed += Math.ceil(ch.getBoundingClientRect().width || 0);
    }
    const rightUsed = Math.ceil(rightGroup.getBoundingClientRect().width || 0);
    const freeWidth = rowWidth - leftUsed - rightUsed - 16;

    const swapEl = pill.hasAttribute('data-ag-compact-phase') ? pill.querySelector('.ag-compact-swap-line') : null;
    const textEl = pill.querySelector('.ag-live-metrics-text');
    const measuredTextWidth = swapEl
      ? Math.ceil(swapEl.scrollWidth || 0)
      : textEl
      ? Math.ceil(textEl.scrollWidth || 0)
      : 0;
    const isDetailed =
      boot.telemetryLayout === 'detailed' ||
      Boolean(boot.userConfig && boot.userConfig.telemetryLayout === 'detailed');
    const neededWidth = measuredTextWidth > 24 ? measuredTextWidth + 20 : isDetailed ? 320 : 204;
    const threshold = swapEl
      ? Math.max(120, neededWidth + 8)
      : prevMode === 'middle'
      ? Math.max(168, neededWidth)
      : Math.max(202, neededWidth + 24);
    const mode = !isDetailed && rowWidth > 0 && freeWidth >= threshold ? 'middle' : 'bottom';
    const sig = mode + ':' + Math.round(rowWidth / 8) + ':' + Math.round(neededWidth / 16);

    const isMountedCorrectly =
      pill.isConnected &&
      inputBox.contains(pill) &&
      row.getAttribute('data-ag-row-mode') === mode &&
      pill.getAttribute('data-ag-row-mode') === mode &&
      (mode === 'middle'
        ? pill.parentElement === leftGroup
        : Boolean(row.parentElement && pill.parentElement === row.parentElement && row.nextElementSibling === pill));

    if (forceLayout || !isMountedCorrectly || ps.rowMode !== mode || ps.layoutSig !== sig) {
      ps.rowMode = mode;
      ps.layoutSig = sig;
      clearStaleRowModes(inputBox, row, pill);
      row.setAttribute('data-ag-row-mode', mode);
      pill.setAttribute('data-ag-row-mode', mode);
      if (mode === 'middle') {
        if (pill.parentElement !== leftGroup) {
          leftGroup.appendChild(pill);
        }
      } else if (row.parentElement) {
        if (pill.parentElement !== row.parentElement || row.nextElementSibling !== pill) {
          row.parentElement.insertBefore(pill, row.nextSibling);
        }
      }
    }

    if (ps.roObserved !== inputBox && typeof ResizeObserver !== 'undefined') {
      if (ps.roRaf && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        ps.roRaf = 0;
      }
      if (ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
      }
      ps.roObserved = inputBox;
      ps.ro = new ResizeObserver(() => {
        if (disposed || !ENABLED || !MODULES.metrics) return;
        if (ps.roRaf) return;
        const runLayout = () => {
          ps.roRaf = 0;
          if (disposed || !ENABLED || !MODULES.metrics) return;
          const curPane = getPaneByKey(paneKey);
          if (!curPane) return;
          ensureMetricsPillForPane(curPane, false, false);
          const tt = document.getElementById('ag-live-metrics-tooltip');
          const p = document.getElementById(curPane.pillId);
          if (tt && p && tt.getAttribute('data-visible') === '1' && (window.__ag_tt_owner_pane || 'main') === curPane.key) {
            positionMetricsTooltip(p, tt, curPane.inputBox);
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          ps.roRaf = requestAnimationFrame(runLayout);
        } else {
          runLayout();
        }
      });
      try { ps.ro.observe(inputBox); } catch (e) {}
    }

    return pill;
  }

  function pruneStalePills(activePanes) {
    const activeKeys = new Set(activePanes.map((p) => p.key));
    const activeBoxToPane = new Map();
    for (let i = 0; i < activePanes.length; i++) {
      if (activePanes[i] && activePanes[i].inputBox) {
        activeBoxToPane.set(activePanes[i].inputBox, activePanes[i]);
      }
    }

    try {
      const claimedBoxes = new Set();
      const keptPills = [];
      const allPills = document.querySelectorAll('.ag-live-metrics-pill, #ag-live-metrics-pill, #ag-side-metrics-pill, #ag-subagent-metrics-pill');
      for (let i = 0; i < allPills.length; i++) {
        const el = allPills[i];
        const ownerBox = el.closest ? el.closest('[id="' + SELECTORS.inputBoxId + '"]') : null;
        const ownerPane = ownerBox ? activeBoxToPane.get(ownerBox) : null;
        if (!ownerPane || claimedBoxes.has(ownerBox)) {
          el.remove();
          continue;
        }
        claimedBoxes.add(ownerBox);
        keptPills.push({ el, pane: ownerPane });
      }
      for (let i = 0; i < keptPills.length; i++) {
        const { el, pane } = keptPills[i];
        if (el.id !== pane.pillId) {
          el.id = '';
          el.removeAttribute('id');
        }
      }
      for (let i = 0; i < keptPills.length; i++) {
        const { el, pane } = keptPills[i];
        if (el.id !== pane.pillId) el.id = pane.pillId;
        if (el.getAttribute('data-ag-pane') !== pane.key) {
          el.setAttribute('data-ag-pane', pane.key);
        }
        const textEl = el.querySelector ? el.querySelector('.ag-live-metrics-text') : null;
        if (textEl) {
          if (pane.key === 'main') {
            if (textEl.id !== 'ag-live-metrics-text') textEl.id = 'ag-live-metrics-text';
          } else if (textEl.id) {
            textEl.id = '';
            textEl.removeAttribute('id');
          }
        }
      }
    } catch (e) {}

    const staleKeys = new Set(Object.keys(paneStates));
    staleKeys.add('main');
    staleKeys.add('side');
    staleKeys.add('subagent');
    for (const k of staleKeys) {
      if (activeKeys.has(k)) continue;
      const ps = paneStates[k];
      if (ps) {
        if (ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
          ps.roRaf = 0;
        }
        if (ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
          ps.ro = null;
          ps.roObserved = null;
        }
        delete paneStates[k];
      }
      if ((window.__ag_tt_owner_pane || '') === k) {
        window.__ag_tt_pinned = false;
        window.__ag_tt_hover_opened_at = 0;
        const tt = document.getElementById('ag-live-metrics-tooltip');
        if (tt) {
          tt.removeAttribute('data-visible');
          tt.removeAttribute('data-expanded');
        }
      }
    }
  }

  function ensureMetricsPill(forceLayout = false, resetHysteresis = false) {
    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    let mainPill = null;
    for (let i = 0; i < panes.length; i++) {
      const pill = ensureMetricsPillForPane(panes[i], forceLayout, resetHysteresis);
      if (panes[i].key === 'main') mainPill = pill;
    }
    return mainPill;
  }

  const nativeCompactFxByCid = new Map();
  const COMPACT_SUCCESS_MS = 4500;
  // A `/compact` slash run is observable the moment Enter lands, roughly a second before the host
  // writes any checkpoint row. Hold an optimistic window so the rim lights instantly, and drop it
  // again if the send never turned into real work (menu pick, cancelled prompt, failed send).
  const slashCompactPendingByCid = new Map();
  const SLASH_COMPACT_MAX_MS = 180000;
  const SLASH_COMPACT_IDLE_GRACE_MS = 6000;
  const SLASH_COMPACT_RE = /^\/compact(?:\s|$)/i;

  function readComposerPlainText(inputBox) {
    if (!inputBox || !inputBox.querySelector) return '';
    try {
      const editor = inputBox.querySelector('[data-lexical-editor="true"], [contenteditable="true"], textarea');
      if (!editor) return '';
      if (typeof editor.value === 'string') return editor.value;
      return editor.innerText || editor.textContent || '';
    } catch (e) {
      return '';
    }
  }

  function armSlashCompactIfMatched(inputBox, now) {
    const text = readComposerPlainText(inputBox).trim();
    if (!text || !SLASH_COMPACT_RE.test(text)) return false;
    const pane = discoverConversationPanes().find((p) => p.inputBox === inputBox);
    const cid = pane && pane.cid ? String(pane.cid) : '';
    if (!cid) return false;
    const metrics = metricsByCid[cid];
    slashCompactPendingByCid.delete(cid);
    slashCompactPendingByCid.set(cid, {
      startedAt: now,
      expiresAt: now + SLASH_COMPACT_MAX_MS,
      baselineCheckpointIdx:
        metrics && metrics.stats && typeof metrics.stats.lastCheckpointIdx === 'number'
          ? metrics.stats.lastCheckpointIdx
          : -1
    });
    if (slashCompactPendingByCid.size > 16) {
      slashCompactPendingByCid.delete(slashCompactPendingByCid.keys().next().value);
    }
    applyPendingWaitVisuals();
    return true;
  }

  const _onCompactSlashKeydown = (e) => {
    if (disposed || !ENABLED || !MODULES.metrics) return;
    if (!e || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    const t = e.target;
    if (!t || !t.closest) return;
    const box = t.closest('[id="' + SELECTORS.inputBoxId + '"]');
    if (!box) return;
    armSlashCompactIfMatched(box, Date.now());
  };
  const _onCompactSlashSendClick = (e) => {
    if (disposed || !ENABLED || !MODULES.metrics) return;
    const t = e && e.target;
    if (!t || !t.closest) return;
    const btn = t.closest('button[data-testid="send-button"], .agy-send-button');
    if (!btn) return;
    const box = btn.closest && btn.closest('[id="' + SELECTORS.inputBoxId + '"]');
    if (!box) return;
    armSlashCompactIfMatched(box, Date.now());
  };

  function collectNativeCompactFx(cid, metrics, now, extra = {}) {
    const stats = metrics && metrics.stats ? metrics.stats : null;
    const prev = cid ? nativeCompactFxByCid.get(cid) : null;
    const extraRunning = Boolean(extra && (extra.liveCompacting || extra.slashCompacting));
    if (!cid || (!stats && !extraRunning)) return null;
    const {
      compactingNow = false,
      pendingKind = 'idle',
      compactSummaryKb = 0
    } = stats || {};
    const lastCheckpointIdx =
      stats && typeof stats.lastCheckpointIdx === 'number'
        ? stats.lastCheckpointIdx
        : prev && typeof prev.lastCheckpointIdx === 'number'
        ? prev.lastCheckpointIdx
        : -1;
    const running = Boolean(compactingNow || pendingKind === 'compact' || extraRunning);
    let phase = prev ? prev.phase : '';
    let expiresAt = prev ? prev.expiresAt : 0;
    if (running) {
      phase = 'running';
      expiresAt = 0;
    } else if (prev && lastCheckpointIdx > prev.lastCheckpointIdx) {
      phase = 'success';
      expiresAt = now + COMPACT_SUCCESS_MS;
    } else if (phase === 'running' || expiresAt <= now || lastCheckpointIdx < prev.lastCheckpointIdx) {
      phase = '';
      expiresAt = 0;
    }
    const state = { phase, expiresAt, lastCheckpointIdx, compactSummaryKb };
    nativeCompactFxByCid.delete(cid);
    nativeCompactFxByCid.set(cid, state);
    if (nativeCompactFxByCid.size > 64) nativeCompactFxByCid.delete(nativeCompactFxByCid.keys().next().value);
    return phase ? state : null;
  }

  function formatNativeCompactFxText(fx) {
    const loc = getTelemetryLoc();
    const isEn = loc === 'en';
    const isTw = loc === 'zh-TW';
    if (fx.phase === 'running') return isEn ? 'Compacting context…' : isTw ? '正在壓縮上下文…' : '正在压缩上下文…';
    const label = isEn ? 'Context compacted' : isTw ? '已完成上下文壓縮' : '已完成上下文压缩';
    return fx.compactSummaryKb > 0 ? label + ' · ' + fx.compactSummaryKb + ' KB' : label;
  }

  function resolveComposerCardEl(inputBox) {
    if (!inputBox || !inputBox.querySelector) return null;
    return (
      inputBox.querySelector('.surface-composer-card') ||
      inputBox.querySelector(':scope > div.bg-card') ||
      inputBox
    );
  }

  function syncNativeCompactFxForPane(pane, pill, fx, auroraEnabled = true) {
    const card = resolveComposerCardEl(pane.inputBox);
    if (card) {
      const wantFx = Boolean(auroraEnabled && fx);
      let rim = card.querySelector(':scope > .ag-composer-compact-rim');
      if (wantFx) {
        if (!rim) {
          rim = document.createElement('div');
          rim.className = 'ag-composer-compact-rim';
          rim.setAttribute('aria-hidden', 'true');
          card.insertBefore(rim, card.firstChild);
        }
        if (card.getAttribute('data-ag-compact-fx') !== fx.phase) {
          card.setAttribute('data-ag-compact-fx', fx.phase);
        }
      } else {
        if (card.hasAttribute('data-ag-compact-fx')) {
          card.removeAttribute('data-ag-compact-fx');
        }
        // Leaving the rim in the tree keeps a 2.4s conic gradient animation compositing forever on an
        // invisible layer, so a finished or disabled effect drops the node rather than parking it.
        if (rim && rim.parentNode) rim.parentNode.removeChild(rim);
      }
    }

    if (pill) {
      let layoutDirty = false;
      if (fx) {
        if (pill.getAttribute('data-ag-compact-phase') !== fx.phase) {
          pill.setAttribute('data-ag-compact-phase', fx.phase);
          layoutDirty = true;
        }
        let swapLine = pill.querySelector(':scope > .ag-compact-swap-line');
        if (!swapLine) {
          swapLine = document.createElement('span');
          swapLine.className = 'ag-compact-swap-line';
          swapLine.innerHTML = '<span class="ag-ctx-pending-dot"></span><span class="ag-compact-swap-text"></span>';
          pill.appendChild(swapLine);
          layoutDirty = true;
        }
        const swapDot = swapLine.querySelector('.ag-ctx-pending-dot');
        const swapTxt = swapLine.querySelector('.ag-compact-swap-text');
        if (swapDot) {
          const dotCls =
            'ag-ctx-pending-dot ' + (fx.phase === 'running' ? 'ag-dot-compact-running' : 'ag-dot-compact-success');
          if (swapDot.className !== dotCls) swapDot.className = dotCls;
        }
        if (swapTxt) {
          const txtCls =
            'ag-compact-swap-text ' + (fx.phase === 'running' ? 'ag-compact-shimmer' : 'ag-compact-tone-success');
          if (swapTxt.className !== txtCls) swapTxt.className = txtCls;
          const text = formatNativeCompactFxText(fx);
          if (swapTxt.textContent !== text) {
            swapTxt.textContent = text;
            layoutDirty = true;
          }
        }
      } else if (pill.hasAttribute('data-ag-compact-phase')) {
        pill.removeAttribute('data-ag-compact-phase');
        layoutDirty = true;
      }
      if (layoutDirty) {
        ensureMetricsPillForPane(pane, false, false);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Composer task-progress line (.ag-task-whisper).
  //
  // Replaces the old sidebar progress card that a previous build dropped for being too heavy. The
  // design rules are strict and encode product decisions, not style preferences:
  //   * at rest the header is frameless and borderless (a single breathing dot + one line of text);
  //   * hover / open paints a full-radius pill with a soft shadow, and NOTHING inside the header may
  //     hint at expansion (no chevron: the whole line is the toggle);
  //   * opening moves the header UP while the drawer grows DOWNWARD towards the composer, which is
  //     why header and drawer share one column flexbox with the drawer last;
  //   * a finished turn lingers for 18s and then disappears instead of permanently occupying height.
  // ---------------------------------------------------------------------------
  const TASK_WHISPER_LINGER_MS = 18000;
  const taskWhisperStateByPane = Object.create(null);

  const TASK_WHISPER_TXT = {
    'zh-CN': {
      tool: '正在执行',
      thinking: '思考与生成中',
      retrying: '重试中',
      compacting: '正在压缩上下文',
      error: '执行异常',
      done: '本轮完成',
      steps: (n) => `${n} 步`,
      retryNth: (n) => `第 ${n} 次`,
      progress: '进度',
      empty: '暂无详细步骤'
    },
    'zh-TW': {
      tool: '正在執行',
      thinking: '思考與生成中',
      retrying: '重試中',
      compacting: '正在壓縮上下文',
      error: '執行異常',
      done: '本輪完成',
      steps: (n) => `${n} 步`,
      retryNth: (n) => `第 ${n} 次`,
      progress: '進度',
      empty: '暫無詳細步驟'
    },
    en: {
      tool: 'Running',
      thinking: 'Thinking & generating',
      retrying: 'Retrying',
      compacting: 'Compacting context',
      error: 'Execution error',
      done: 'Done',
      steps: (n) => `${n} steps`,
      retryNth: (n) => `#${n}`,
      progress: 'Progress',
      empty: 'No step details yet'
    }
  };

  function taskWhisperLang() {
    const loc = String(getTelemetryLoc() || 'zh-CN');
    if (/^en/i.test(loc)) return 'en';
    if (/tw|hk|hant/i.test(loc)) return 'zh-TW';
    return 'zh-CN';
  }

  function taskWhisperText() {
    return TASK_WHISPER_TXT[taskWhisperLang()] || TASK_WHISPER_TXT['zh-CN'];
  }

  function twEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTwElapsed(ms) {
    const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    if (total < 60) return `${Math.round(total)}s`;
    const m = Math.floor(total / 60);
    const s = Math.floor(total % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function formatTwDuration(ms) {
    if (ms == null || !isFinite(Number(ms)) || Number(ms) < 0) return '';
    const sec = Number(ms) / 1000;
    return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
  }

  function syncTaskWhisperState(key) {
    if (!taskWhisperStateByPane[key]) {
      taskWhisperStateByPane[key] = {
        el: null,
        open: false,
        cid: '',
        lastTurnIdx: -1,
        lastStatus: '',
        finishedSeenAtMs: 0,
        sig: '',
        lastProgress: null,
        inputBound: false
      };
    }
    return taskWhisperStateByPane[key];
  }

  function hideTaskWhisperEl(el) {
    if (el && el.getAttribute('data-visible') !== '0') el.setAttribute('data-visible', '0');
  }

  function applyTaskWhisperOpenState(st, el) {
    if (!el) return;
    el.setAttribute('data-open', st.open ? '1' : '0');
    const head = el.querySelector('.ag-tw-head');
    const drawer = el.querySelector('.ag-tw-drawer');
    if (head) head.setAttribute('aria-expanded', st.open ? 'true' : 'false');
    if (drawer) drawer.setAttribute('aria-hidden', st.open ? 'false' : 'true');
  }

  function closeAllTaskWhisperDrawers() {
    for (const key of Object.keys(taskWhisperStateByPane)) {
      const st = taskWhisperStateByPane[key];
      if (!st || !st.open) continue;
      st.open = false;
      applyTaskWhisperOpenState(st, st.el);
    }
  }

  function ensureTaskWhisperEl(pane) {
    if (!pane || pane.key === 'side') return null;
    if (!pane.inputBox || !pane.inputBox.parentElement) return null;
    const st = syncTaskWhisperState(pane.key);
    const host = pane.inputBox.parentElement;
    if (st.el && st.el.isConnected && st.el.parentElement === host) return st.el;
    let el = st.el && st.el.isConnected ? st.el : host.querySelector(':scope > .ag-task-whisper');
    if (!el) {
      el = document.createElement('div');
      el.className = 'ag-task-whisper';
      el.setAttribute('data-visible', '0');
      el.setAttribute('data-open', '0');
      el.setAttribute('data-pane-key', pane.key);
      el.innerHTML =
        '<button type="button" class="ag-tw-head" aria-expanded="false">' +
        '<span class="ag-tw-dot" data-tone="idle" aria-hidden="true"></span>' +
        '<span class="ag-tw-text"></span>' +
        '<span class="ag-tw-step"></span>' +
        '<span class="ag-tw-time"></span>' +
        '</button>' +
        '<div class="ag-tw-drawer" aria-hidden="true">' +
        '<div class="ag-tw-drawer-inner"><div class="ag-tw-card"></div></div>' +
        '</div>';
      const head = el.querySelector('.ag-tw-head');
      if (head) {
        head.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const cur = syncTaskWhisperState(pane.key);
          cur.open = !cur.open;
          applyTaskWhisperOpenState(cur, el);
          if (cur.open) el.setAttribute('data-visible', '1');
        });
      }
    }
    if (el.parentElement !== host) host.insertBefore(el, pane.inputBox);
    st.el = el;
    if (!st.inputBound && pane.inputBox.addEventListener) {
      st.inputBound = true;
      pane.inputBox.addEventListener('input', () => {
        const cur = syncTaskWhisperState(pane.key);
        if (cur.open || cur.lastStatus !== 'complete') return;
        if (cur.el && cur.el.getAttribute('data-visible') === '1') hideTaskWhisperEl(cur.el);
      });
    }
    return el;
  }

  function taskWhisperHeadText(tp) {
    const t = taskWhisperText();
    switch (tp.phase) {
      case 'tool':
        return tp.phaseDetail ? `${t.tool} · ${tp.phaseDetail}` : t.tool;
      case 'thinking':
        return t.thinking;
      case 'retrying':
        return tp.retryCount > 0 ? `${t.retrying} · ${t.retryNth(tp.retryCount)}` : t.retrying;
      case 'compacting':
        return t.compacting;
      case 'error':
        return t.error;
      default: {
        const total = Array.isArray(tp.tasks) ? tp.tasks.length : 0;
        if (total > 0) return `${t.done} · ${t.steps(total)}`;
        if (tp.toolCount > 0) return `${t.done} · ${t.steps(tp.toolCount)}`;
        return t.done;
      }
    }
  }

  function taskWhisperHeadStep(tp) {
    if (Array.isArray(tp.tasks) && tp.tasks.length > 0) {
      const done = tp.tasks.filter((x) => x.status === 'complete').length;
      return `${done}/${tp.tasks.length}`;
    }
    if (tp.status === 'running' && tp.toolCount > 0) return taskWhisperText().steps(tp.toolCount);
    return '';
  }

  function taskWhisperTone(tp) {
    if (tp.status === 'error') return 'error';
    if (tp.phase === 'retrying' || tp.phase === 'compacting') return 'warning';
    if (tp.status === 'running') return 'running';
    return 'done';
  }

  const TW_TASK_GLYPH = { complete: '✓', running: '●', error: '✕', pending: '○' };

  function renderTaskWhisperCard(tp) {
    const t = taskWhisperText();
    const tasks = Array.isArray(tp.tasks) ? tp.tasks.slice(0, 8) : [];
    const acts = Array.isArray(tp.recentActivity) ? tp.recentActivity.slice(-5) : [];
    if (tasks.length === 0 && acts.length === 0) {
      return `<div class="ag-tw-empty">${twEsc(t.empty)}</div>`;
    }
    let html = '';
    if (tasks.length > 0) {
      const done = tasks.filter((x) => x.status === 'complete').length;
      html +=
        `<div class="ag-tw-sec-hdr"><span class="ag-tw-sec-lbl">${twEsc(t.progress)}</span>` +
        `<span class="ag-tw-sec-val">${done}/${tp.tasks.length}</span></div>`;
      for (const task of tasks) {
        const stt = TW_TASK_GLYPH[task.status] ? task.status : 'pending';
        html +=
          `<div class="ag-tw-task" data-st="${stt}">` +
          `<span class="ag-tw-task-g" aria-hidden="true">${TW_TASK_GLYPH[stt]}</span>` +
          `<span class="ag-tw-task-t" title="${twEsc(task.title)}">${twEsc(task.title)}</span>` +
          '</div>';
      }
    }
    if (acts.length > 0) {
      if (tasks.length > 0) html += '<div class="ag-tw-sep"></div>';
      for (const act of acts) {
        const stt = TW_TASK_GLYPH[act.status] ? act.status : 'complete';
        const dur = formatTwDuration(act.durationMs);
        html +=
          `<div class="ag-tw-act" data-st="${stt}">` +
          `<span class="ag-tw-act-dot" aria-hidden="true"></span>` +
          `<span class="ag-tw-act-lbl" title="${twEsc(act.detail || act.label)}">${twEsc(act.label)}</span>` +
          (dur ? `<span class="ag-tw-act-dur">${dur}</span>` : '') +
          '</div>';
      }
    }
    return html;
  }

  function paintTaskWhisperTime(el, tp) {
    if (!el) return;
    const timeEl = el.querySelector('.ag-tw-time');
    if (!timeEl) return;
    const ms = tp.status === 'running' && tp.startedAtMs > 0 ? Date.now() - tp.startedAtMs : tp.elapsedMs;
    const txt = formatTwElapsed(ms);
    if (timeEl.textContent !== txt) timeEl.textContent = txt;
  }

  function inputHasDraft(inputBox) {
    if (!inputBox) return false;
    try {
      const editor = inputBox.querySelector('[data-lexical-editor="true"], [contenteditable="true"], textarea');
      if (!editor) return false;
      const raw = editor.value != null ? String(editor.value) : String(editor.textContent || '');
      return raw.trim().length > 0;
    } catch (e) {
      return false;
    }
  }

  function syncTaskWhisperForPane(pane, payload) {
    if (disposed || !ENABLED) return;
    if (!pane || pane.key === 'side') return;
    const tp = payload && payload.stats ? payload.stats.taskProgress : null;
    const st = syncTaskWhisperState(pane.key);
    const el = ensureTaskWhisperEl(pane);
    if (!el) return;
    if (!MODULES.metrics || !tp || !tp.conversationId) {
      hideTaskWhisperEl(el);
      return;
    }

    const now = Date.now();
    if (st.cid !== tp.conversationId || st.lastTurnIdx !== tp.turnIdx) {
      st.cid = tp.conversationId;
      st.lastTurnIdx = tp.turnIdx;
      st.open = false;
      st.finishedSeenAtMs = 0;
      applyTaskWhisperOpenState(st, el);
    }
    st.lastProgress = tp;
    st.lastStatus = tp.status;

    let visible;
    if (tp.status === 'running' || tp.status === 'error') {
      st.finishedSeenAtMs = 0;
      visible = true;
    } else {
      if (st.finishedSeenAtMs === 0) st.finishedSeenAtMs = tp.completedAtMs > 0 ? tp.completedAtMs : now;
      const stale = now - st.finishedSeenAtMs >= TASK_WHISPER_LINGER_MS;
      visible = st.open ? true : !stale && !inputHasDraft(pane.inputBox);
      if (!visible && !st.open) st.finishedSeenAtMs = st.finishedSeenAtMs || now;
    }

    el.setAttribute('data-visible', visible ? '1' : '0');

    const tone = taskWhisperTone(tp);
    const headText = taskWhisperHeadText(tp);
    const stepText = taskWhisperHeadStep(tp);

    const dot = el.querySelector('.ag-tw-dot');
    if (dot && dot.getAttribute('data-tone') !== tone) dot.setAttribute('data-tone', tone);
    const textEl = el.querySelector('.ag-tw-text');
    if (textEl && textEl.textContent !== headText) textEl.textContent = headText;
    const stepEl = el.querySelector('.ag-tw-step');
    if (stepEl && stepEl.textContent !== stepText) stepEl.textContent = stepText;
    paintTaskWhisperTime(el, tp);

    const sig = JSON.stringify([
      tone,
      headText,
      stepText,
      tp.tasks,
      tp.recentActivity.map((a) => [a.id, a.status, a.durationMs, a.label])
    ]);
    if (st.sig !== sig) {
      st.sig = sig;
      const card = el.querySelector('.ag-tw-card');
      if (card) card.innerHTML = renderTaskWhisperCard(tp);
    }
  }

  function syncTaskWhisperTickForPane(pane, now) {
    if (!pane || pane.key === 'side') return;
    const st = taskWhisperStateByPane[pane.key];
    if (!st || !st.el || !st.el.isConnected) return;
    const tp = st.lastProgress;
    if (!tp) return;
    if (tp.status === 'running') {
      paintTaskWhisperTime(st.el, tp);
      return;
    }
    if (!st.open && st.finishedSeenAtMs > 0 && now - st.finishedSeenAtMs >= TASK_WHISPER_LINGER_MS) {
      hideTaskWhisperEl(st.el);
    }
  }

  // Test hook: feed a synthetic snapshot through the same code path the daemon uses, so a live-window
  // probe can verify the open/hover geometry without waiting for a real turn to finish.
  window.__ag_sync_task_whisper = (tp) => {
    const panes = discoverConversationPanes();
    let applied = 0;
    for (let i = 0; i < panes.length; i++) {
      if (panes[i].key === 'side') continue;
      syncTaskWhisperForPane(panes[i], { stats: { taskProgress: tp } });
      applied++;
    }
    return applied;
  };

  function applyPendingWaitVisualsForPane(pane, now) {
    const { key: paneKey, pillId, inputBox, container, cid: curCid } = pane;
    const ps = getOrCreatePaneState(paneKey);
    const m = curCid && metricsByCid[curCid] ? metricsByCid[curCid] : null;
    const st = m && m.status ? m.status : null;
    const live =
      typeof readLiveCascadeRuntimeState === 'function'
        ? readLiveCascadeRuntimeState(curCid, inputBox, container)
        : null;

    if (ps.cid !== curCid) {
      ps.cid = curCid;
      ps.unconnStartMs = 0;
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      ps.lastSteps = 0;
      ps.lastGens = 0;
      ps.lastStreamLen = 0;
      ps.slashCompacting = false;
    }

    const isUnconnNow = Boolean(
      curCid && live && live.matched && live.hasProvider && Number(live.aspStatus) === 0 && !live.hasTrajectory
    );
    if (isUnconnNow) {
      if (!ps.unconnStartMs) ps.unconnStartMs = now;
    } else {
      ps.unconnStartMs = 0;
    }
    const unconnSec = ps.unconnStartMs ? Math.max(0, Math.floor((now - ps.unconnStartMs) / 1000)) : 0;

    const stKind = st && st.pendingKind ? String(st.pendingKind) : 'idle';
    const stSteps = st && typeof st.totalSteps === 'number' ? st.totalSteps : 0;
    const stGens = st && typeof st.totalGenerations === 'number' ? st.totalGenerations : 0;
    const curStreamLen =
      typeof readActiveStreamProgressLen === 'function' ? readActiveStreamProgressLen(container) : 0;

    const activeProbe = Boolean(
      stKind !== 'idle' ||
        (live &&
          live.matched &&
          (live.stopBtnActive || (live.hasProvider && (Number(live.effRunStatus) === 2 || live.execCase === 'modelRequest'))))
    );

    if (activeProbe) {
      const progressed =
        stSteps > ps.lastSteps ||
        stGens > ps.lastGens ||
        curStreamLen > ps.lastStreamLen + 1;
      if (!ps.waitStartMs || ps.pendingKind !== stKind || progressed) {
        ps.waitStartMs = now;
      }
      ps.pendingKind = stKind;
      ps.lastSteps = Math.max(ps.lastSteps, stSteps);
      ps.lastGens = Math.max(ps.lastGens, stGens);
      ps.lastStreamLen = Math.max(ps.lastStreamLen, curStreamLen);
    } else {
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      if (ps.lastSteps > 0 || ps.lastGens > 0 || ps.lastStreamLen > 0) {
        requestQuotaStatus(true, 5000);
      }
      ps.lastSteps = stSteps;
      ps.lastGens = stGens;
      ps.lastStreamLen = curStreamLen;
    }

    const waitSec = ps.waitStartMs ? Math.max(0, Math.floor((now - ps.waitStartMs) / 1000)) : 0;
    // A `/compact` is armed on Enter/click and disarmed the moment the run proves itself (a newer
    // finished checkpoint), hard-fails, times out, or never leaves the idle grace window at all.
    ps.slashCompacting = false;
    const slashPending = curCid ? slashCompactPendingByCid.get(curCid) : null;
    if (slashPending) {
      const lastCpIdx =
        m && m.stats && typeof m.stats.lastCheckpointIdx === 'number' ? m.stats.lastCheckpointIdx : -1;
      const hardError = Boolean(st && st.lastErrorMsg);
      const idleTooLong = !activeProbe && now - slashPending.startedAt >= SLASH_COMPACT_IDLE_GRACE_MS;
      if (
        lastCpIdx > slashPending.baselineCheckpointIdx ||
        now >= slashPending.expiresAt ||
        hardError ||
        idleTooLong
      ) {
        slashCompactPendingByCid.delete(curCid);
      } else {
        ps.slashCompacting = true;
      }
    }
    let flowRecovery = curCid && flowRecoveryByCid[curCid] ? flowRecoveryByCid[curCid] : null;
    if (flowRecovery && flowRecovery.expiresAt && flowRecovery.expiresAt <= now) {
      clearFlowRecoveryForCid(curCid);
      flowRecovery = null;
    }
    const compactFx = collectNativeCompactFx(curCid, m, now, {
      liveCompacting: Boolean(live && live.matched && live.liveCompacting),
      slashCompacting: Boolean(ps.slashCompacting)
    });
    const isCompactFxRunning = compactFx?.phase === 'running';
    const auroraEnabled =
      window.__ag_compact_aurora_fx !== undefined
        ? Boolean(window.__ag_compact_aurora_fx)
        : typeof COMPACT_AURORA_FX === 'undefined'
        ? true
        : Boolean(COMPACT_AURORA_FX);

    const snap = computeStatusSnapshot({
      now,
      st,
      live,
      waitSec,
      unconnSec,
      lastHb: window.__ag_last_daemon_hb || 0,
      visibleSince: window.__ag_visible_since || 0,
      documentHidden: Boolean(document.hidden),
      navigatorOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      hasConversation: Boolean(curCid),
      curModel: typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(inputBox) : '',
      flowRecovery,
      flowCompacting: isCompactFxRunning
    });
    ps.lastSnap = snap;

    const routeVisible =
      isMetricsRouteActive(pane) || snap.visualState === 'error' || snap.visualState === 'slow' || snap.isExecuting || Boolean(compactFx);

    let pill =
      (inputBox && inputBox.querySelector && inputBox.querySelector('.ag-live-metrics-pill')) ||
      document.getElementById(pillId);
    if (routeVisible && !pill) {
      pill = ensureMetricsPillForPane(pane, false, false);
    }

    if (pill) {
      const hasInlineData = Boolean(m && m.hasData && m.inlineHtml);
      const showPill = Boolean(hasInlineData || routeVisible);
      const nextDisplay = showPill ? 'inline-flex' : 'none';
      const displayChanged = pill.style.display !== nextDisplay;
      pill.style.display = nextDisplay;

      const textEl = pill.querySelector('.ag-live-metrics-text');
      let inlineTextChanged = false;
      if (textEl && hasInlineData) {
        if (textEl.getAttribute('data-ag-raw-html') !== m.inlineHtml) {
          textEl.setAttribute('data-ag-raw-html', m.inlineHtml);
          textEl.innerHTML = m.inlineHtml;
          inlineTextChanged = true;
        }
      } else if (textEl && !hasInlineData && showPill) {
        const fallbackLabel =
          snap.visualState === 'error'
            ? (snap.chipText || '连接异常')
            : snap.visualState === 'slow'
            ? (snap.chipText || '等待响应...')
            : snap.isExecuting
            ? (snap.chipText || '生成中...')
            : curCid && !m
            ? '读取中...'
            : '就绪';
        const fallbackHtml =
          '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>' +
          escapeStatusHtml(fallbackLabel) +
          '</span>';
        if (textEl.getAttribute('data-ag-raw-html') !== fallbackHtml) {
          textEl.setAttribute('data-ag-raw-html', fallbackHtml);
          textEl.innerHTML = fallbackHtml;
          inlineTextChanged = true;
        }
      }
      if ((inlineTextChanged || displayChanged) && showPill) {
        ensureMetricsPillForPane(pane, false, false);
      }

      const dotEl = pill.querySelector('.ag-ctx-pending-dot');
      if (dotEl) {
        const targetClass =
          'ag-ctx-pending-dot ' +
          (snap.visualState === 'error'
            ? 'ag-dot-error'
            : snap.visualState === 'slow'
            ? 'ag-dot-slow'
            : snap.visualState === 'running'
            ? 'ag-dot-running'
            : 'ag-dot-idle');
        if (dotEl.className !== targetClass) {
          dotEl.className = targetClass;
        }
        if (dotEl.hasAttribute('title')) {
          dotEl.removeAttribute('title');
        }
        if (dotEl.getAttribute('aria-label') !== snap.dotTitle) {
          dotEl.setAttribute('aria-label', snap.dotTitle);
        }
      }
      if (pill.hasAttribute('title')) {
        pill.removeAttribute('title');
      }
      if (pill.getAttribute('aria-label') !== snap.dotTitle) {
        pill.setAttribute('aria-label', snap.dotTitle);
      }
    }

    syncNativeCompactFxForPane(pane, pill, compactFx, auroraEnabled);

    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt && (window.__ag_tt_owner_pane || 'main') === paneKey) {
      syncTooltipLiveOverlay(tt, snap, pill, inputBox);
    }

    return snap;
  }

  function applyPendingWaitVisuals(existingPanes) {
    if (disposed || !ENABLED || !MODULES.metrics) return null;
    const now = Date.now();
    const hasPanes = Array.isArray(existingPanes);
    const panes = hasPanes ? existingPanes : discoverConversationPanes();
    if (!hasPanes) pruneStalePills(panes);
    let mainSnap = null;
    for (let i = 0; i < panes.length; i++) {
      const snap = applyPendingWaitVisualsForPane(panes[i], now);
      syncTaskWhisperTickForPane(panes[i], now);
      if (panes[i].key === 'main') mainSnap = snap;
    }
    return mainSnap;
  }

  window.__ag_refresh_wait_ui = applyPendingWaitVisuals;

  // ---------------------------------------------------------------------------
  // Quota auto-resume injection hook.
  // The daemon cannot type into a React/Lexical composer from outside the page, so it calls this
  // hook over CDP. Every guard here is deliberately conservative: a busy pane, a non-empty draft or
  // a disabled send button all abort instead of clobbering whatever the user was doing.
  // ---------------------------------------------------------------------------
  const AUTO_RESUME_BUSY_SEL =
    '[data-testid="input-cancel-button"], [data-tooltip-id="input-send-button-cancel-tooltip"], [aria-label^="Cancel ("], [aria-label^="取消生成"], [aria-label^="取消 ("]';
  const AUTO_RESUME_EDITOR_SEL = '[data-lexical-editor="true"], [contenteditable="true"], textarea';
  const AUTO_RESUME_SEND_SEL = 'button[data-testid="send-button"]:not([disabled]), .agy-send-button:not([disabled])';

  function findPaneByCid(cid) {
    if (!cid) return null;
    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      if (panes[i] && String(panes[i].cid || '') === String(cid)) return panes[i];
    }
    return null;
  }

  function nextFrame() {
    return new Promise((resolve) => setTimeout(resolve, 32));
  }

  function insertTextIntoEditor(editor, text) {
    if (!editor) return false;
    try {
      editor.focus();
    } catch (e) {}
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      try {
        const proto = Object.getPrototypeOf(editor);
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(editor, text);
        else editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      } catch (e) {
        return false;
      }
    }
    try {
      const ok = editor.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: text,
          bubbles: true,
          cancelable: true
        })
      );
      return ok !== false;
    } catch (e) {
      return false;
    }
  }

  function pasteTextIntoEditor(editor, text) {
    if (!editor || typeof DataTransfer !== 'function' || typeof ClipboardEvent !== 'function') return false;
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      editor.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      );
      return true;
    } catch (e) {
      return false;
    }
  }

  window.__ag_auto_resume_send = async function (cid, text) {
    const body = String(text || '');
    if (!cid || !body) return { ok: false, reason: 'invalid_args' };
    const pane = findPaneByCid(cid);
    if (!pane || !pane.inputBox) return { ok: false, reason: 'pane_not_visible' };
    const box = pane.inputBox;

    const container = pane.container;
    const compactRunning =
      Boolean(box.querySelector('[data-ag-compact-fx="running"]')) ||
      Boolean(container && container.querySelector && container.querySelector('[data-ag-compact-fx="running"]'));
    if (box.querySelector(AUTO_RESUME_BUSY_SEL) || compactRunning) {
      return { ok: false, reason: 'pane_busy' };
    }

    const editor = box.querySelector(AUTO_RESUME_EDITOR_SEL);
    if (!editor) return { ok: false, reason: 'editor_not_found' };
    // A draft in the box belongs to the user. Never overwrite it, even to resume a stalled turn.
    if (readComposerPlainText(box).trim().length > 0) return { ok: false, reason: 'editor_not_empty' };

    insertTextIntoEditor(editor, body);
    await nextFrame();
    if (readComposerPlainText(box).trim().length === 0) {
      pasteTextIntoEditor(editor, body);
      await nextFrame();
    }
    if (readComposerPlainText(box).trim().length === 0) return { ok: false, reason: 'insert_failed' };

    const sendBtn = box.querySelector(AUTO_RESUME_SEND_SEL);
    if (sendBtn) {
      try {
        sendBtn.click();
        return { ok: true, via: 'button' };
      } catch (e) {}
    }
    try {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true })
      );
      return { ok: true, via: 'enter' };
    } catch (e) {
      return { ok: false, reason: 'insert_failed' };
    }
  };

  function extractToolbarStepMeta(tb) {
    try {
      const sideTab = tb.closest
        ? tb.closest('[data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]')
        : null;
      const domCidEl = tb.closest ? tb.closest('[data-cascade-id]') : null;
      const domCidAllowed =
        domCidEl && (!sideTab || sideTab === domCidEl || (sideTab.contains && sideTab.contains(domCidEl)));
      const domCid = domCidAllowed ? String(domCidEl.getAttribute('data-cascade-id') || '').trim() : '';

      let f = findElementFiber(tb);
      if (!f) return null;
      const sideStop = sideTab ? findElementFiber(sideTab) : null;
      let nrcProps = null;
      let iEcProps = null;
      let sliceProps = null;
      for (let i = 0; i < 20 && f; i++) {
        if (sideTab && (f === sideStop || (sideStop && sideStop.alternate && f === sideStop.alternate) || f.stateNode === sideTab)) {
          break;
        }
        const p = f.memoizedProps;
        if (p) {
          if (!nrcProps && Array.isArray(p.steps) && 'showThumbsUpDown' in p) nrcProps = p;
          if (!iEcProps && p.cascadeId && Array.isArray(p.trajectorySteps) && typeof p.trajectoryLength === 'number') {
            iEcProps = p;
          }
          if (!sliceProps && p.trajectorySlice && Array.isArray(p.trajectorySlice.stepsInSlice)) {
            sliceProps = p;
          }
        }
        if (nrcProps && (iEcProps || sliceProps)) break;
        f = f.return;
      }
      if (!nrcProps) return null;

      const tSteps = iEcProps
        ? iEcProps.trajectorySteps
        : sliceProps && sliceProps.trajectorySlice
        ? sliceProps.trajectorySlice.stepsInSlice
        : [];
      const base = iEcProps
        ? iEcProps.trajectoryLength - tSteps.length
        : sliceProps && sliceProps.trajectorySlice && typeof sliceProps.trajectorySlice.totalStepsLength === 'number'
        ? sliceProps.trajectorySlice.totalStepsLength - tSteps.length
        : 0;

      let maxStep = -1;
      let maxMeta = -1;
      for (let i = 0; i < nrcProps.steps.length; i++) {
        const s = nrcProps.steps[i];
        if (!s) continue;
        const srcInfo = s.metadata && s.metadata.sourceTrajectoryStepInfo;
        let si = srcInfo && typeof srcInfo.stepIndex === 'number' ? srcInfo.stepIndex : -1;
        if (si < 0 && tSteps.length > 0) {
          const pos = tSteps.indexOf(s);
          if (pos >= 0) si = base + pos;
        }
        if (si > maxStep) maxStep = si;
        if (srcInfo && typeof srcInfo.metadataIndex === 'number' && srcInfo.metadataIndex > maxMeta) {
          maxMeta = srcInfo.metadataIndex;
        }
      }
      const fiberCid = iEcProps && iEcProps.cascadeId ? String(iEcProps.cascadeId).trim() : '';
      const resolvedCid = AG_UUID_RE.test(domCid) ? domCid : fiberCid;
      if (!resolvedCid && maxStep < 0 && maxMeta < 0) return null;
      return {
        cascadeId: resolvedCid,
        maxStep,
        maxMeta
      };
    } catch {
      return null;
    }
  }

  function matchTurnForToolbar(turns, meta) {
    if (!turns || turns.length === 0 || !meta) return null;
    if (meta.maxStep >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxStep >= t.startStepIdx && (t.endStepIdx < 0 || meta.maxStep <= t.endStepIdx)) {
          return t;
        }
      }
    }
    if (meta.maxMeta >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxMeta >= t.minGenIdx && meta.maxMeta <= t.maxGenIdx) {
          return t;
        }
      }
    }
    return null;
  }

  function formatTurnBadgeData(t) {
    const parts = [];
    if (t.model) parts.push('<span class="ag-turn-model">' + escapeStatusHtml(t.model) + '</span>');
    const promptTok = typeof t.promptTok === 'number' ? t.promptTok : t.inTok + t.cacheWrite + t.cacheRead;
    const promptStr = t.promptStr || '';
    if (promptTok > 0 && promptStr) {
      parts.push('<span>In ' + escapeStatusHtml(promptStr) + '</span>');
    }
    if (t.outTok > 0) parts.push('<span>Out ' + escapeStatusHtml(t.outStr) + '</span>');
    if (promptTok > 0 && t.cacheRate) {
      parts.push('<span>Cache ' + escapeStatusHtml(t.cacheRate) + '</span>');
    }
    if (t.tps > 0) parts.push('<span>' + t.tps + ' tok/s</span>');
    const html = parts.join('<span class="ag-sep"> · </span>');

    const rows = [];
    if (t.lastCtx > 0) {
      const ctxCls = t.ctxPct >= 90 ? 'ag-tmt-ctx-crit' : t.ctxPct >= 75 ? 'ag-tmt-ctx-warn' : '';
      const ctxVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(t.lastCtx.toLocaleString('en-US')) +
        ' / ' +
        escapeStatusHtml(t.limitStr) +
        ' <span class="' +
        ctxCls +
        '">(' +
        escapeStatusHtml(String(t.ctxPct)) +
        '%)</span></span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">当前上下文</span><span class="ag-tmt-val">' + ctxVal + '</span></div>');
    }
    if (t.outTok > 0) {
      const outVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(t.outTok.toLocaleString('en-US')) +
        '</span> <span class="ag-tmt-nowrap ag-tmt-sub">(思考 ' +
        escapeStatusHtml(t.thinkTok.toLocaleString('en-US')) +
        ' + 正文/工具 ' +
        escapeStatusHtml(t.respTok.toLocaleString('en-US')) +
        ')</span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">本轮输出</span><span class="ag-tmt-val">' + outVal + '</span></div>');
    }
    const promptSum = t.inTok + t.cacheWrite + t.cacheRead;
    if (promptSum > 0) {
      const inVal =
        '<span class="ag-tmt-nowrap">新增 ' +
        escapeStatusHtml(t.inTok.toLocaleString('en-US')) +
        '</span>' +
        (t.cacheWrite > 0
          ? ' <span class="ag-tmt-nowrap">+ 写缓存 ' + escapeStatusHtml(t.cacheWrite.toLocaleString('en-US')) + '</span>'
          : '') +
        ' <span class="ag-tmt-nowrap">+ 读缓存 ' +
        escapeStatusHtml(t.cacheRead.toLocaleString('en-US')) +
        '</span> <span class="ag-tmt-nowrap ag-tmt-sub">(命中率 ' +
        escapeStatusHtml(t.cacheRate) +
        ')</span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">本轮累计输入</span><span class="ag-tmt-val">' + inVal + '</span></div>');
    }
    if (t.tps > 0 || t.totDur > 0) {
      const spdVal =
        (t.tps > 0
          ? '<span class="ag-tmt-nowrap">' +
            escapeStatusHtml(String(t.tps)) +
            ' tok/s <span class="ag-tmt-sub">(端到端 ' +
            escapeStatusHtml(String(t.e2eTps)) +
            ' tok/s)</span></span> · '
          : '') +
        '<span class="ag-tmt-nowrap">流式 ' +
        escapeStatusHtml(String(t.streamDur)) +
        's / 总计 ' +
        escapeStatusHtml(String(t.totDur)) +
        's</span>';
      rows.push('<div class="ag-tmt-row"><span class="ag-tmt-lbl">速度与耗时</span><span class="ag-tmt-val">' + spdVal + '</span></div>');
    }

    const hdrHtml = t.model
      ? '<div class="ag-tmt-hdr"><span class="ag-tmt-model">' +
        escapeStatusHtml(t.model) +
        '</span><span class="ag-tmt-chip">' +
        escapeStatusHtml(String(t.steps || 1)) +
        ' 步</span></div>'
      : '';
    const tooltipHtml = hdrHtml || rows.length > 0 ? hdrHtml + '<div class="ag-tmt-grid">' + rows.join('') + '</div>' : '';
    return { html, tooltipHtml };
  }

  let activeTurnBadgeEl = null;

  function clearTurnTooltipTimers() {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
  }

  function hideTurnMetricsTooltip(immediate = false) {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    const doHide = () => {
      window.__ag_turn_tt_hide_timer = null;
      activeTurnBadgeEl = null;
      const tt = document.getElementById('ag-turn-metrics-tooltip');
      if (tt) tt.removeAttribute('data-visible');
    };
    if (immediate) {
      if (window.__ag_turn_tt_hide_timer) {
        clearTimeout(window.__ag_turn_tt_hide_timer);
        window.__ag_turn_tt_hide_timer = null;
      }
      doHide();
      return;
    }
    if (window.__ag_turn_tt_hide_timer) clearTimeout(window.__ag_turn_tt_hide_timer);
    window.__ag_turn_tt_hide_timer = setTimeout(doHide, 110);
  }

  function ensureTurnMetricsTooltipEl() {
    let tt = document.getElementById('ag-turn-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-turn-metrics-tooltip';
      document.body.appendChild(tt);
      tt.addEventListener('mouseenter', () => {
        if (window.__ag_turn_tt_hide_timer) {
          clearTimeout(window.__ag_turn_tt_hide_timer);
          window.__ag_turn_tt_hide_timer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        hideTurnMetricsTooltip(false);
      });
    }
    return tt;
  }

  function positionTurnMetricsTooltip(badge, tt) {
    if (!badge || !tt) return;
    try {
      const rect = badge.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      tt.style.left = '12px';
      const ttRect = tt.getBoundingClientRect();
      const ttW = tt.offsetWidth || ttRect.width || 320;
      const ttH = tt.offsetHeight || ttRect.height || 130;

      const preferAbove = rect.top >= ttH + 16 || rect.top >= vh - rect.bottom;
      const left = Math.max(12, Math.min(Math.round(rect.left), vw - ttW - 12));
      if (preferAbove) {
        const top = Math.max(12, Math.round(rect.top - ttH - 8));
        tt.setAttribute('data-placement', 'above');
        tt.style.top = top + 'px';
      } else {
        const top = Math.min(vh - ttH - 12, Math.round(rect.bottom + 8));
        tt.setAttribute('data-placement', 'below');
        tt.style.top = Math.max(12, top) + 'px';
      }
      tt.style.left = left + 'px';
    } catch (e) {}
  }

  function scheduleShowTurnMetricsTooltip(badge) {
    if (!badge || !badge.__agTurnTtHtml) return;
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
    if (activeTurnBadgeEl === badge) {
      const existingTt = document.getElementById('ag-turn-metrics-tooltip');
      if (existingTt && existingTt.getAttribute('data-visible') === '1') return;
    }
    if (window.__ag_turn_tt_show_timer) clearTimeout(window.__ag_turn_tt_show_timer);
    window.__ag_turn_tt_show_timer = setTimeout(() => {
      window.__ag_turn_tt_show_timer = null;
      if (!badge.isConnected || !badge.__agTurnTtHtml) return;
      const tt = ensureTurnMetricsTooltipEl();
      if (!tt) return;
      activeTurnBadgeEl = badge;
      if (tt.getAttribute('data-ag-turn-tt-raw') !== badge.__agTurnTtHtml) {
        tt.setAttribute('data-ag-turn-tt-raw', badge.__agTurnTtHtml);
        tt.innerHTML = badge.__agTurnTtHtml;
      }
      positionTurnMetricsTooltip(badge, tt);
      tt.setAttribute('data-visible', '1');
    }, 80);
  }

  function renderTurnMetrics(optionalPayload, optionalCid) {
    try {
      if (optionalPayload && typeof optionalPayload === 'object') {
        const pCid = optionalCid || optionalPayload.cid || optionalPayload.cascadeId || '';
        if (pCid) storeMetricsPayload(pCid, optionalPayload);
      }
      const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
      if (!toolbars || toolbars.length === 0) return;

      for (let i = 0; i < toolbars.length; i++) {
        const tb = toolbars[i];
        tb.querySelectorAll(':scope > button > .ag-turn-metrics').forEach((el) => el.remove());
        const directDivs = tb.querySelectorAll(':scope > div');
        const row = (directDivs.length > 0 ? directDivs[directDivs.length - 1] : null) || tb.lastElementChild;
        if (!row) continue;
        let badge = row.querySelector(':scope > .ag-turn-metrics');
        if (!MODULES.metrics) {
          if (badge) badge.remove();
          if (row.hasAttribute('data-ag-turn-row')) row.removeAttribute('data-ag-turn-row');
          continue;
        }
        if (row.getAttribute('data-ag-turn-row') !== '1') {
          row.setAttribute('data-ag-turn-row', '1');
        }
        const meta = extractToolbarStepMeta(tb);
        if (!meta) {
          if (badge) badge.remove();
          continue;
        }
        const tbCid = meta.cascadeId || '';
        const payload = tbCid ? metricsByCid[tbCid] : null;
        const turns =
          payload && payload.hasData && Array.isArray(payload.turns) && payload.turns.length > 0
            ? payload.turns
            : null;
        if (!turns) {
          if (badge) badge.remove();
          continue;
        }
        const turn = matchTurnForToolbar(turns, meta);
        if (!turn) {
          if (badge) badge.remove();
          continue;
        }
        const { html, tooltipHtml } = formatTurnBadgeData(turn);
        if (!html) {
          if (badge) badge.remove();
          continue;
        }
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'ag-turn-metrics';
          badge.setAttribute('data-ag-turn-metrics', '1');
          row.prepend(badge);
        } else if (row.firstElementChild !== badge) {
          row.prepend(badge);
        }
        if (badge.getAttribute('data-ag-turn-html') !== html) {
          badge.setAttribute('data-ag-turn-html', html);
          badge.innerHTML = html;
        }
        if (badge.hasAttribute('title')) badge.removeAttribute('title');
        badge.__agTurnTtHtml = tooltipHtml;
        if (activeTurnBadgeEl === badge) {
          const tt = document.getElementById('ag-turn-metrics-tooltip');
          if (tt && tt.getAttribute('data-visible') === '1' && tt.getAttribute('data-ag-turn-tt-raw') !== tooltipHtml) {
            tt.setAttribute('data-ag-turn-tt-raw', tooltipHtml);
            tt.innerHTML = tooltipHtml;
            positionTurnMetricsTooltip(badge, tt);
          }
        }
      }
    } catch (e) {}
  }

  function ensureTurnMetricsObserver() {
    if (disposed || !ENABLED || !MODULES.metrics || !document.body || typeof MutationObserver === 'undefined') return;
    if (window.__ag_turn_metrics_observer) return;
    const scheduleSync = (withPaneCheck) => {
      if (disposed || !ENABLED || !MODULES.metrics) return;
      if (withPaneCheck) window.__ag_turn_sync_needs_pane = true;
      if (window.__ag_turn_sync_raf) return;
      window.__ag_turn_sync_raf = requestAnimationFrame(() => {
        window.__ag_turn_sync_raf = null;
        if (disposed || !ENABLED || !MODULES.metrics) return;
        const needPane = Boolean(window.__ag_turn_sync_needs_pane);
        window.__ag_turn_sync_needs_pane = false;
        if (needPane) {
          checkRouteAndMountMetrics();
        } else {
          renderTurnMetrics();
        }
      });
    };
    window.__ag_turn_metrics_observer = new MutationObserver((mutations) => {
      if (disposed || !ENABLED || !MODULES.metrics) return;
      let hitToolbar = false;
      let hitPane = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'attributes') {
          if (m.attributeName === 'data-cascade-id' || m.attributeName === 'data-quotable-pane-cascade-id') {
            hitPane = true;
            break;
          }
          continue;
        }
        const checkList = (nodes) => {
          if (!nodes || nodes.length === 0) return;
          for (let j = 0; j < nodes.length; j++) {
            const n = nodes[j];
            if (n.nodeType !== 1) continue;
            const tid = n.getAttribute ? n.getAttribute('data-testid') || '' : '';
            const dropScope = n.getAttribute ? n.getAttribute('data-media-drop-scope') || '' : '';
            if (
              n.id === SELECTORS.inputBoxId ||
              tid === 'conversation-view' ||
              tid === 'side-question-tab-content' ||
              tid === 'side-question-tab-composer' ||
              tid === 'side-question-tab-conversation' ||
              tid === 'subagent-tab-composer' ||
              tid === 'subagent-tab-conversation' ||
              dropScope === 'subpane' ||
              (n.querySelector &&
                n.querySelector(
                  '[data-testid="conversation-view"], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="subagent-tab-conversation"], [id="' + SELECTORS.inputBoxId + '"]'
                ))
            ) {
              hitPane = true;
              return;
            }
            if (
              tid === 'cascade-system-message-toolbar' ||
              (n.querySelector && n.querySelector('[data-testid="cascade-system-message-toolbar"]'))
            ) {
              hitToolbar = true;
            }
          }
        };
        checkList(m.addedNodes);
        if (!hitPane) checkList(m.removedNodes);
        if (hitPane) break;
      }
      if (hitPane) {
        scheduleSync(true);
      } else if (hitToolbar) {
        scheduleSync(false);
      }
    });
    try {
      window.__ag_turn_metrics_observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-cascade-id', 'data-quotable-pane-cascade-id']
      });
    } catch (e) {}
  }

  const renderMetricsHandler = function (payload) {
    if (disposed || !ENABLED) return;
    window.__ag_last_daemon_hb = Date.now();
    if (window.__ag_demo_mode && window.__ag_demo_mode.lockTelemetry) return;
    if (!payload || typeof payload !== 'object') return;
    const payloadCid = String(payload.cid || payload.cascadeId || '').trim();
    const panes = discoverConversationPanes();
    const watched = getWatchedCascadeIds(panes);
    if (!payloadCid || !watched.includes(payloadCid)) return;

    storeMetricsPayload(payloadCid, payload);
    const mainCid = extractCascadeId();
    if (payloadCid === mainCid) {
      window.__ag_last_metrics = payload;
      if (typeof window.__ag_refresh_topbar_usage === 'function') {
        try { window.__ag_refresh_topbar_usage(); } catch {}
      }
    }
    if (!MODULES.metrics) return;

    pruneStalePills(panes);
    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      if (pane.cid !== payloadCid) continue;
      const pill = ensureMetricsPillForPane(pane, false, false);
      if (pill && payload.inlineHtml) {
        const textEl = pill.querySelector('.ag-live-metrics-text');
        if (textEl && textEl.getAttribute('data-ag-raw-html') !== payload.inlineHtml) {
          textEl.setAttribute('data-ag-raw-html', payload.inlineHtml);
          textEl.innerHTML = payload.inlineHtml;
          ensureMetricsPillForPane(pane, false, false);
        }
      }
      if (payload.tooltipHtml && (window.__ag_tt_owner_pane || 'main') === pane.key) {
        const tt = ensureMetricsTooltipEl();
        if (tt && tt.getAttribute('data-ag-raw-tt') !== payload.tooltipHtml) {
          tt.setAttribute('data-ag-raw-tt', payload.tooltipHtml);
          tt.innerHTML = payload.tooltipHtml;
          fitSingleLineNodes(tt, '.ag-tt-kpi-sub', 8.5);
          if (typeof window.__ag_quota_decorate_tt === 'function') {
            window.__ag_quota_decorate_tt(tt, pane.inputBox);
          }
          if (pill && tt.getAttribute('data-visible') === '1') {
            positionMetricsTooltip(pill, tt, pane.inputBox);
          }
        }
      }
      syncTaskWhisperForPane(pane, payload);
    }

    ensureTurnMetricsObserver();
    renderTurnMetrics();
    applyPendingWaitVisuals(panes);
  };
  window.__ag_render_metrics = renderMetricsHandler;

  function checkRouteAndMountMetrics() {
    if (disposed || !ENABLED || !MODULES.metrics) return;
    const mainCid = extractCascadeId();
    const panes = discoverConversationPanes();
    pruneStalePills(panes);

    const watchedIds = getWatchedCascadeIds(panes);
    const watchedSig = watchedIds.join(',');
    window.__ag_watched_cascade_id = mainCid || '';
    if (window.__ag_last_watched_sig !== watchedSig) {
      window.__ag_last_watched_sig = watchedSig;
      if (typeof window.__agRequestMetrics === 'function') {
        try { window.__agRequestMetrics(watchedSig); } catch (e) {}
      }
    }

    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const ps = getOrCreatePaneState(pane.key);
      if (ps.cid !== pane.cid) {
        ps.cid = pane.cid;
        ps.unconnStartMs = 0;
        ps.waitStartMs = 0;
        ps.pendingKind = 'idle';
        ps.lastSteps = 0;
        ps.lastGens = 0;
        ps.lastStreamLen = 0;
        if (pane.key === 'main') {
          window.__ag_last_metrics = pane.cid && metricsByCid[pane.cid] ? metricsByCid[pane.cid] : null;
          if (typeof window.__ag_refresh_topbar_usage === 'function') {
            try { window.__ag_refresh_topbar_usage(); } catch {}
          }
        }
        if ((window.__ag_tt_owner_pane || 'main') === pane.key) {
          window.__ag_tt_pinned = false;
          window.__ag_tt_hover_opened_at = 0;
          const tt = document.getElementById('ag-live-metrics-tooltip');
          if (tt) {
            tt.removeAttribute('data-visible');
            tt.removeAttribute('data-expanded');
            tt.removeAttribute('data-ag-raw-tt');
            tt.innerHTML = '';
          }
        }
        hideTurnMetricsTooltip(true);
        try {
          const scopeRoot = pane.container && pane.container.querySelectorAll ? pane.container : document;
          scopeRoot.querySelectorAll('.ag-turn-metrics').forEach((el) => el.remove());
        } catch (e) {}
        const pill =
          (pane.inputBox && pane.inputBox.querySelector && pane.inputBox.querySelector('.ag-live-metrics-pill')) ||
          document.getElementById(pane.pillId);
        const textEl = pill && pill.querySelector('.ag-live-metrics-text');
        if (textEl) {
          const cachedM = pane.cid ? metricsByCid[pane.cid] : null;
          if (cachedM && cachedM.hasData && cachedM.inlineHtml) {
            textEl.setAttribute('data-ag-raw-html', cachedM.inlineHtml);
            textEl.innerHTML = cachedM.inlineHtml;
          } else {
            const fallbackHtml =
              '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>' +
              (pane.cid && !cachedM ? '读取中...' : '就绪') +
              '</span>';
            textEl.setAttribute('data-ag-raw-html', fallbackHtml);
            textEl.innerHTML = fallbackHtml;
          }
        }
      }
      ensureMetricsPillForPane(pane, false, false);
      syncTaskWhisperForPane(pane, pane.cid && metricsByCid[pane.cid] ? metricsByCid[pane.cid] : null);
    }

    ensureTurnMetricsObserver();
    renderTurnMetrics();
    applyPendingWaitVisuals(panes);
  }

  window.__ag_on_route_change = checkRouteAndMountMetrics;

  if (!window.__ag_route_hooked && typeof history !== 'undefined' && history) {
    const alreadyHadLegacyHook = Boolean(window.__ag_history_hooked);
    window.__ag_route_hooked = true;
    window.__ag_history_hooked = true;
    const origPush = typeof history.pushState === 'function' ? history.pushState : null;
    const origReplace = typeof history.replaceState === 'function' ? history.replaceState : null;
    const notifyRoute = () => {
      try {
        if (typeof window.dispatchEvent === 'function') {
          const ev = typeof Event === 'function' ? new Event('ag-route-change') : { type: 'ag-route-change' };
          window.dispatchEvent(ev);
        }
      } catch (e) {}
      if (!alreadyHadLegacyHook) {
        setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 40);
      }
    };
    if (origPush) {
      history.pushState = function () {
        const res = origPush.apply(this, arguments);
        notifyRoute();
        return res;
      };
    }
    if (origReplace) {
      history.replaceState = function () {
        const res = origReplace.apply(this, arguments);
        notifyRoute();
        return res;
      };
    }
  }

  const _onPopState = () => {
    if (disposed || !ENABLED) return;
    if (popStateTimer) clearTimeout(popStateTimer);
    popStateTimer = setTimeout(() => {
      popStateTimer = null;
      if (!disposed) checkRouteAndMountMetrics();
    }, 40);
  };
  const _onVisibility = () => {
    if (disposed || !ENABLED) return;
    if (!document.hidden) {
      window.__ag_visible_since = Date.now();
      applyPendingWaitVisuals();
    }
  };
  const _onNetworkChange = () => {
    if (disposed || !ENABLED) return;
    applyPendingWaitVisuals();
  };
  const _closeMetricsTooltip = () => {
    window.__ag_tt_pinned = false;
    window.__ag_tt_hover_opened_at = 0;
    hideTurnMetricsTooltip(true);
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt) {
      tt.removeAttribute('data-expanded');
      tt.removeAttribute('data-visible');
    }
  };
  const _onEscapeKey = (e) => {
    if (e && e.key === 'Escape') {
      closeAllTaskWhisperDrawers();
      _closeMetricsTooltip();
    }
  };
  const _onDocClick = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    if (!t.closest('.ag-task-whisper')) closeAllTaskWhisperDrawers();
    if (
      t.closest('.ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-tooltip') ||
      t.closest('#ag-turn-metrics-tooltip')
    ) {
      return;
    }
    _closeMetricsTooltip();
  };
  const _onTurnMouseOver = (e) => {
    if (!MODULES.metrics) return;
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    scheduleShowTurnMetricsTooltip(badge);
  };
  const _onTurnMouseOut = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    const rel = e.relatedTarget;
    if (rel && rel.closest && (rel.closest('.ag-turn-metrics') === badge || rel.closest('#ag-turn-metrics-tooltip'))) {
      return;
    }
    hideTurnMetricsTooltip(false);
  };
  const _onTurnScroll = () => {
    if (activeTurnBadgeEl || window.__ag_turn_tt_show_timer) {
      hideTurnMetricsTooltip(true);
    }
  };

  window.__ag_tt_pinned = false;
  window.__ag_tt_hover_opened_at = 0;
  window.__ag_tt_owner_pane = 'main';
  window.__ag_last_watched_sig = '';

  window.addEventListener('popstate', _onPopState);
  document.addEventListener('visibilitychange', _onVisibility);
  window.addEventListener('online', _onNetworkChange);
  window.addEventListener('offline', _onNetworkChange);
  window.addEventListener('keydown', _onEscapeKey, true);
  document.addEventListener('click', _onDocClick, true);
  document.addEventListener('mouseover', _onTurnMouseOver, true);
  document.addEventListener('mouseout', _onTurnMouseOut, true);
  document.addEventListener('keydown', _onCompactSlashKeydown, true);
  document.addEventListener('click', _onCompactSlashSendClick, true);
  window.addEventListener('scroll', _onTurnScroll, true);

  if (MODULES.metrics) {
    if (!window.__ag_visible_since) window.__ag_visible_since = Date.now();
    window.__ag_metrics_route_watcher = setInterval(() => {
      if (!disposed && !document.hidden) checkRouteAndMountMetrics();
    }, 2000);
    window.__ag_live_probe_timer = setInterval(() => {
      if (!disposed && !document.hidden) applyPendingWaitVisuals();
    }, 1000);
  } else {
    try {
      hideTurnMetricsTooltip(true);
      document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
      for (const k of Object.keys(paneStates)) {
        const ps = paneStates[k];
        if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
          ps.roRaf = 0;
        }
        if (ps && ps.ro) {
          ps.ro.disconnect();
          ps.ro = null;
          ps.roObserved = null;
        }
      }
    } catch (e) {}
  }

  window.__ag_cleanup_fns.push(() => {
    disposed = true;
    window.__ag_on_route_change = null;
    if (window.__ag_refresh_wait_ui === applyPendingWaitVisuals) {
      window.__ag_refresh_wait_ui = null;
    }
    window.__ag_auto_resume_send = null;
    window.__ag_sync_task_whisper = null;
    if (window.__ag_render_metrics === renderMetricsHandler) {
      window.__ag_render_metrics = null;
    }
    if (window.__ag_get_watched_cascade_ids === getWatchedCascadeIds) {
      window.__ag_get_watched_cascade_ids = null;
    }
    if (popStateTimer) {
      clearTimeout(popStateTimer);
      popStateTimer = null;
    }
    if (window.__ag_turn_sync_raf) {
      if (typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(window.__ag_turn_sync_raf); } catch (e) {}
      }
      window.__ag_turn_sync_raf = null;
    }
    window.removeEventListener('popstate', _onPopState);
    document.removeEventListener('visibilitychange', _onVisibility);
    window.removeEventListener('online', _onNetworkChange);
    window.removeEventListener('offline', _onNetworkChange);
    window.removeEventListener('keydown', _onEscapeKey, true);
    document.removeEventListener('click', _onDocClick, true);
    document.removeEventListener('mouseover', _onTurnMouseOver, true);
    document.removeEventListener('mouseout', _onTurnMouseOut, true);
    document.removeEventListener('keydown', _onCompactSlashKeydown, true);
    document.removeEventListener('click', _onCompactSlashSendClick, true);
    window.removeEventListener('scroll', _onTurnScroll, true);
    clearTurnTooltipTimers();
    activeTurnBadgeEl = null;
    window.__ag_tt_pinned = false;
    window.__ag_tt_hover_opened_at = 0;
    try {
      nativeCompactFxByCid.clear();
      slashCompactPendingByCid.clear();
      document.querySelectorAll('.ag-composer-compact-rim, .ag-compact-swap-line').forEach((el) => el.remove());
      document.querySelectorAll('.ag-task-whisper').forEach((el) => el.remove());
      document.querySelectorAll('[data-ag-compact-fx]').forEach((el) => el.removeAttribute('data-ag-compact-fx'));
      document.querySelectorAll('[data-ag-compact-phase]').forEach((el) => el.removeAttribute('data-ag-compact-phase'));
      document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
    } catch (e) {}
    for (const k of Object.keys(paneStates)) {
      const ps = paneStates[k];
      if (ps && ps.roRaf && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(ps.roRaf); } catch (e) {}
        ps.roRaf = 0;
      }
      if (ps && ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
        ps.ro = null;
        ps.roObserved = null;
      }
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
    if (window.__ag_metrics_route_watcher) {
      clearInterval(window.__ag_metrics_route_watcher);
      window.__ag_metrics_route_watcher = null;
    }
    if (window.__ag_live_probe_timer) {
      clearInterval(window.__ag_live_probe_timer);
      window.__ag_live_probe_timer = null;
    }
    if (window.__ag_tt_show_timer) {
      clearTimeout(window.__ag_tt_show_timer);
      window.__ag_tt_show_timer = null;
    }
    if (window.__ag_tt_hide_timer) {
      clearTimeout(window.__ag_tt_hide_timer);
      window.__ag_tt_hide_timer = null;
    }
  });
