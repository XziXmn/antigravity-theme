/**
 * Part 78: Per-Conversation Flow Mode Picker (mounted beside Antigravity's permission selector)
 * Allows switching between default / writing / engineering / full per conversation (including new drafts),
 * shows live proxy/outcome status indicator, and offers quick per-session seat override with hot-word check.
 */
  function cleanupFlowModePickerDom() {
    try {
      for (const id of ['ag-flow-mode-menu', 'ag-flow-mode-trigger-main', 'ag-flow-mode-trigger-side']) {
        const el = document.getElementById(id);
        if (el) el.remove();
      }
      document.querySelectorAll('.ag-flow-mode-trigger').forEach((el) => el.remove());
    } catch {}
  }

  function mountFlowModePicker() {
    if (IS_SWARM_PLUGIN_FRAME || !ENABLED || !MODULES.flow) {
      cleanupFlowModePickerDom();
      return;
    }
    if (typeof document === 'undefined' || !document.body) return;

    (function initFlowModePicker() {
      const FLOW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const PERM_TEXT_RE = /^(?:Turbo|Auto|Default|Strict|Ask|全自动|智能判断|默认|严格|全自動|智慧判斷|預設|嚴格)$/i;
      let disposed = false;
      let reqSeq = 0;
      const pendingReqs = new Map();
      let openPaneKey = '';
      let seatEditorOpen = false;
      let presetPickerOpen = false;
      let presetListCache = null;
      let presetFilter = { domain: '', kind: '', stage: '', query: '' };
      let hotWarnText = '';
      let hotWarnLevel = 'ok';
      // seat 编辑器的热词防抖。关菜单或卸载时不清，就会在 DOM 已经拆掉后回调。
      let seatScanDeb = null;
      function clearSeatScanDeb() {
        if (seatScanDeb) {
          clearTimeout(seatScanDeb);
          seatScanDeb = null;
        }
      }
      let scanTimer = null;
      let mo = null;

      const paneData = {
        main: {
          cid: '',
          prevCid: '',
          mode: boot.flow?.defaultMode || 'default',
          seatOverride: '',
          personaEnabled: null,
          runtime: null,
          isDraft: true
        },
        side: {
          cid: '',
          prevCid: '',
          mode: boot.flow?.defaultMode || 'default',
          seatOverride: '',
          personaEnabled: null,
          runtime: null,
          isDraft: true
        }
      };

      /**
       * 终态灯三分类。
       *
       * pass  = 这一轮真的交付了；warn = 交得残缺；fail = 根本没交。
       * 其余（含无记录）一律 idle，不猜。
       */
      function classifyOutcomeLevel(verdict) {
        const v = String(verdict || '').trim().toLowerCase();
        if (v === 'pass' || v === 'continued' || v === 'staged') return 'pass';
        if (v === 'empty' || v === 'truncated' || v === 'abnormal') return 'warn';
        if (v === 'refused' || v === 'blocked') return 'fail';
        return 'idle';
      }
      const prevFlowCache = window.__ag_flow_status_state && typeof window.__ag_flow_status_state === 'object' ? window.__ag_flow_status_state : null;
      let proxyInfo = prevFlowCache?.proxy ? Object.assign({}, prevFlowCache.proxy) : { running: false, port: boot.flow?.port || 18100, error: '' };
      let asarInfo = prevFlowCache?.asar ? Object.assign({}, prevFlowCache.asar) : { found: false, patched: false, status: 'original' };
      let lastSuccessfulSyncAt = Number(prevFlowCache?.updatedAt || 0);

      function publishFlowStatusCache() {
        try {
          window.__ag_flow_status_state = {
            proxy: Object.assign({}, proxyInfo),
            asar: Object.assign({}, asarInfo),
            panes: {
              main: Object.assign({}, paneData.main),
              side: Object.assign({}, paneData.side)
            },
            updatedAt: Date.now()
          };
          if (typeof window.__ag_refresh_telemetry_flow === 'function') {
            window.__ag_refresh_telemetry_flow();
          }
        } catch {}
      }

      publishFlowStatusCache();

      function getLocale() {
        const loc = I18N_LOCALE || 'zh-CN';
        return loc === 'zh-TW' || loc === 'en' ? loc : 'zh-CN';
      }

      function getCopy() {
        const loc = getLocale();
        if (loc === 'en') {
          return {
            scopeSession: 'Chat Mode',
            scopeDraft: 'New Chat',
            proxyOn: 'Relay',
            proxyOff: 'Off',
            asarUnpatched: 'Direct',
            seatToggle: 'Chat Note',
            seatPlaceholder: 'Optional instruction for this chat only...',
            save: 'Apply',
            clear: 'Clear',
            moreSettings: 'Settings ->',
            lastLabel: 'Last: ',
            lastNone: 'Idle',
            hotPrefix: 'Sensitive: ',
            modes: [
              { id: 'default', short: 'Default', title: 'Default', desc: 'Direct passthrough' },
              { id: 'writing', short: 'Writing', title: 'Writing', desc: 'Auto-continue & refusal rewrite' },
              { id: 'engineering', short: 'Eng', title: 'Engineering', desc: 'History scrub & softened retry' },
              { id: 'redteam', short: 'Red', title: 'Redteam', desc: 'Stage-by-stage hardening drill' },
              { id: 'full', short: 'Full', title: 'Full', desc: 'Continue + rewrite + fallback' }
            ],
            personaLbl: 'Persona here',
            personaInherit: 'Auto',
            personaOn: 'On',
            personaOff: 'Off',
            presetToggle: 'Presets',
            presetAll: 'All',
            presetSearch: 'Search...',
            presetEmpty: 'No presets match',
            presetOver: 'Over 20,000 chars',
            presetChars: 'chars'
          };
        }
        if (loc === 'zh-TW') {
          return {
            scopeSession: '對話模式',
            scopeDraft: '新對話',
            proxyOn: '轉發',
            proxyOff: '未啟',
            asarUnpatched: '未接管',
            seatToggle: '對話指令',
            seatPlaceholder: '選填：僅對目前對話生效的補充提示詞…',
            save: '套用',
            clear: '清除',
            moreSettings: '設定 →',
            lastLabel: '上輪：',
            lastNone: '待命',
            hotPrefix: '敏感詞：',
            modes: [
              { id: 'default', short: '預設', title: '預設模式', desc: '直接連線，不做處理' },
              { id: 'writing', short: '寫作', title: '寫作模式', desc: '自動續寫、拒絕改寫與對白保護' },
              { id: 'engineering', short: '工程', title: '工程模式', desc: '歷史淨化與措辭軟化重試' },
              { id: 'redteam', short: '紅隊', title: '紅隊模式', desc: '逐階段加固演練，每階段單獨判分' },
              { id: 'full', short: '全面', title: '全面模式', desc: '續寫 + 改寫 + 備用模型' }
            ],
            personaLbl: '本對話人設',
            personaInherit: '跟隨',
            personaOn: '開',
            personaOff: '關',
            presetToggle: '預設庫',
            presetAll: '全部',
            presetSearch: '搜尋…',
            presetEmpty: '沒有符合的預設',
            presetOver: '超出 20,000 字元',
            presetChars: '字元'
          };
        }
        return {
          scopeSession: '会话模式',
          scopeDraft: '新会话',
          proxyOn: '转发',
          proxyOff: '未启',
          asarUnpatched: '未接管',
          seatToggle: '会话指令',
          seatPlaceholder: '选填：仅对当前会话生效的补充提示词…',
          save: '应用',
          clear: '清空',
          moreSettings: '设置 →',
          lastLabel: '上轮：',
          lastNone: '待命',
          hotPrefix: '敏感词：',
          modes: [
            { id: 'default', short: '默认', title: '默认模式', desc: '直接连接，不做处理' },
            { id: 'writing', short: '写作', title: '写作模式', desc: '自动续写、拒绝改写与对白保护' },
            { id: 'engineering', short: '工程', title: '工程模式', desc: '历史净化与措辞软化重试' },
            { id: 'redteam', short: '红队', title: '红队模式', desc: '逐阶段加固演练，每阶段单独判分' },
            { id: 'full', short: '全面', title: '全面模式', desc: '续写 + 改写 + 备用模型' }
          ],
          personaLbl: '本会话人设',
          personaInherit: '跟随',
          personaOn: '开',
          personaOff: '关',
          presetToggle: '预设库',
          presetAll: '全部',
          presetSearch: '搜索…',
          presetEmpty: '没有符合条件的预设',
          presetOver: '超出 20,000 字符',
          presetChars: '字符'
        };
      }

      function callFlowBinding(bindingName, payload, timeoutMs = 5000) {
        // 外部脚本可能在我们之后换掉全局派发器，每次调用前补挂一次才不会被遮蔽。
        ensurePickerFlowHub();
        return new Promise((resolve) => {
          const fn = window[bindingName];
          if (typeof fn !== 'function') {
            resolve({ ok: false, error: 'binding unavailable' });
            return;
          }
          const reqId = 'fl_' + Date.now().toString(36) + '_' + ++reqSeq;
          const timer = setTimeout(() => {
            pendingReqs.delete(reqId);
            resolve({ ok: false, error: 'timeout' });
          }, timeoutMs);
          pendingReqs.set(reqId, (res) => {
            clearTimeout(timer);
            resolve(res || { ok: false });
          });
          try {
            fn(JSON.stringify(Object.assign({ reqId }, payload || {})));
          } catch {
            clearTimeout(timer);
            pendingReqs.delete(reqId);
            resolve({ ok: false });
          }
        });
      }

      /**
       * 与设置页共用一张响应注册表。
       *
       * 以前这里用 `window.__ag_prev_flow_response` 存上一任处理器，热重注入后新一任会指回
       * 旧闭包，旧闭包又去读同一个全局变量调自己，遇到不认识的 reqId 就无限递归。
       * 现在只把自己挂进 Set，命中返回 true，不命中返回 false 交给下一位，永不回头查全局。
       */
      const handleBindingResponse = function (reqId, payload) {
        const cb = pendingReqs.get(reqId);
        if (!cb) return false;
        pendingReqs.delete(reqId);
        try {
          cb(payload);
        } catch {}
        return true;
      };

      function ensurePickerFlowHub() {
        const handlers =
          window.__ag_flow_response_handlers instanceof Set
            ? window.__ag_flow_response_handlers
            : (window.__ag_flow_response_handlers = new Set());
        handlers.add(handleBindingResponse);
        const cur = window.__ag_on_flow_response;
        if (cur && cur.__ag_flow_hub) return;
        if (typeof cur === 'function' && typeof handlers.__legacy !== 'function') {
          handlers.__legacy = cur;
        }
        const hub = function (reqId, payload) {
          for (const h of Array.from(handlers)) {
            try {
              if (h(reqId, payload) === true) return;
            } catch {}
          }
          if (typeof handlers.__legacy === 'function') {
            try {
              handlers.__legacy(reqId, payload);
            } catch {}
          }
        };
        hub.__ag_flow_hub = true;
        window.__ag_on_flow_response = hub;
      }
      ensurePickerFlowHub();

      let lastPaneRefreshAt = { main: 0, side: 0 };
      window.__ag_refresh_flow_state_for_pane = function (pkRaw) {
        const pk = pkRaw === 'side' ? 'side' : 'main';
        const now = Date.now();
        if (now - (lastPaneRefreshAt[pk] || 0) < 1500) return;
        lastPaneRefreshAt[pk] = now;
        const st = paneData[pk];
        void callFlowBinding('__agFlowGetState', {
          cascadeId: st.cid || '__draft__:' + pk,
          paneKey: pk
        }).then((res) => applyFlowStateResponse(pk, res));
      };

      window.__ag_on_flow_event = function (ev) {
        if (disposed || !ev || typeof ev !== 'object') return;
        if (
          ev.type === 'magpie-cooldown-cleared' ||
          ev.type === 'magpie-failover' ||
          ev.type === 'magpie-fallback-applied'
        ) {
          if (typeof window.__ag_on_magpie_event === 'function') {
            try { window.__ag_on_magpie_event(ev); } catch {}
          }
          return;
        }
        for (const pk of ['main', 'side']) {
          const st = paneData[pk];
          const matchCid =
            (ev.cascadeId && st.cid && ev.cascadeId === st.cid) ||
            (ev.cascadeId && st.isDraft && ev.cascadeId === '__draft__:' + pk);
          if (!matchCid) continue;
          if (ev.mode) st.mode = ev.mode;
          if (typeof ev.seatOverride === 'string') st.seatOverride = ev.seatOverride;
          if (ev.runtime) st.runtime = ev.runtime;
          if (ev.type === 'outcome') {
            st.runtime = Object.assign({}, st.runtime || {}, {
              lastVerdict: ev.verdict || 'pass',
              lastDetail: ev.detail || '',
              ms: ev.ms || 0
            });
          }
          updateTriggerVisual(pk);
          if (openPaneKey === pk) renderMenuContent(pk);
        }
        if (
          (ev.type === 'recovery-stage' || ev.type === 'outcome') &&
          typeof window.__ag_on_flow_recovery_event === 'function'
        ) {
          window.__ag_on_flow_recovery_event(ev);
        }
        publishFlowStatusCache();
      };

      function getMainCid() {
        try {
          const p = String(window.location?.pathname || '');
          const m = p.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-zA-Z_-]{8,})/i);
          if (m && m[1]) return m[1];
          const view = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
          const vcid = view ? String(view.getAttribute('data-cascade-id') || '').trim() : '';
          if (FLOW_UUID_RE.test(vcid)) return vcid;
          if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
            const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
            const scid = sel ? String(sel.getAttribute('data-cascade-id') || '').trim() : '';
            if (scid) return scid;
          }
        } catch {}
        return '';
      }

      function getSideCid(sideContent) {
        try {
          if (!sideContent) return '';
          const conv = sideContent.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id]');
          const cid = conv ? String(conv.getAttribute('data-cascade-id') || '').trim() : '';
          if (FLOW_UUID_RE.test(cid)) return cid;
        } catch {}
        return '';
      }

      function discoverPanes() {
        const out = [];
        try {
          const boxes = document.querySelectorAll('[id="' + SELECTORS.inputBoxId + '"]');
          let mainSeen = false;
          let sideSeen = false;
          for (let i = 0; i < boxes.length; i += 1) {
            const box = boxes[i];
            const sideContent = box.closest ? box.closest('[data-testid="side-question-tab-content"]') : null;
            const inSide = Boolean(sideContent || (box.closest && box.closest('[data-testid="side-question-tab-composer"]')));
            if (inSide) {
              if (sideSeen) continue;
              sideSeen = true;
              out.push({ key: 'side', inputBox: box, cid: getSideCid(sideContent) });
            } else {
              if (mainSeen) continue;
              mainSeen = true;
              out.push({ key: 'main', inputBox: box, cid: getMainCid() });
            }
          }
        } catch {}
        return out;
      }

      function findToolbarAnchor(inputBox) {
        if (!inputBox || !inputBox.querySelector) return null;
        const modelTrigger = inputBox.querySelector('[data-testid="model-selector-trigger"]');
        const footer =
          (modelTrigger && modelTrigger.closest && modelTrigger.closest('.agy-composer-footer, [data-agent-composer-root]')) ||
          inputBox.querySelector('.agy-composer-footer') ||
          inputBox;

        // 1. Direct match on Antigravity's native permission selector (right side beside Send button)
        const explicitPerm = footer.querySelector(
          '[data-testid="permissions-selector-trigger"], [data-testid*="permission"], [data-ag-orig-aria-label^="Agent permissions"], [data-ag-orig-aria-label^="Permission mode"], [aria-label^="Permission mode"], [aria-label^="权限模式"], [aria-label^="權限模式"]'
        );
        if (explicitPerm && !explicitPerm.classList.contains('ag-flow-mode-trigger')) {
          return { anchor: explicitPerm, position: 'beforebegin' };
        }

        // 2. Text fallback across footer buttons (search right-to-left so rightGroup permission pill wins)
        const btns = Array.from(footer.querySelectorAll('button, [role="button"]'));
        for (let i = btns.length - 1; i >= 0; i -= 1) {
          const b = btns[i];
          if (b === modelTrigger || b.classList.contains('ag-flow-mode-trigger')) continue;
          const txt = String(b.innerText || b.textContent || '').trim();
          if (PERM_TEXT_RE.test(txt)) {
            return { anchor: b, position: 'beforebegin' };
          }
        }

        // 3. Fallback: prepend inside the right toolbar group if present
        if (footer && footer.children && footer.children.length >= 2) {
          const rightGroup = footer.children[footer.children.length - 1];
          if (rightGroup && rightGroup.firstElementChild && !rightGroup.contains(modelTrigger)) {
            return { anchor: rightGroup.firstElementChild, position: 'beforebegin' };
          }
        }

        if (modelTrigger && modelTrigger.parentElement) {
          return { anchor: modelTrigger, position: 'afterend' };
        }
        return null;
      }

      function getModeIconSvg(modeId, size = 14) {
        const s = String(size || 14);
        if (modeId === 'writing') {
          return (
            '<svg class="ag-flow-icon" width="' +
            s +
            '" height="' +
            s +
            '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M11.8 2.2a1.7 1.7 0 0 1 2.4 2.4L6.1 12.7l-3.1.8.8-3.1 8-8.2z"/>' +
            '<path d="M10.2 3.8l2 2"/>' +
            '</svg>'
          );
        }
        if (modeId === 'engineering') {
          return (
            '<svg class="ag-flow-icon" width="' +
            s +
            '" height="' +
            s +
            '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<rect x="2" y="2.8" width="12" height="10.4" rx="2"/>' +
            '<path d="M5 6.4l2 1.8-2 1.8M8.5 10h2.5"/>' +
            '</svg>'
          );
        }
        if (modeId === 'redteam') {
          return (
            '<svg class="ag-flow-icon" width="' +
            s +
            '" height="' +
            s +
            '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<circle cx="8" cy="8" r="5.6"/>' +
            '<circle cx="8" cy="8" r="2.2"/>' +
            '<path d="M8 0.8v2.4M8 12.8v2.4M0.8 8h2.4M12.8 8h2.4"/>' +
            '</svg>'
          );
        }
        if (modeId === 'full') {
          return (
            '<svg class="ag-flow-icon" width="' +
            s +
            '" height="' +
            s +
            '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M8 1.9l5 2v3.9c0 3.1-2.1 5.3-5 6.3-2.9-1-5-3.2-5-6.3V3.9l5-2z"/>' +
            '<path d="M5.9 8.1l1.5 1.5 2.9-3"/>' +
            '</svg>'
          );
        }
        return (
          '<svg class="ag-flow-icon" width="' +
          s +
          '" height="' +
          s +
          '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="5.6"/>' +
          '<path d="M10.4 5.6l-1.5 3.3-3.3 1.5 1.5-3.3 3.3-1.5z"/>' +
          '</svg>'
        );
      }

      const CHECK_ICON_SVG =
        '<svg class="ag-flow-item-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg>';
      const NOTE_ICON_SVG =
        '<svg class="ag-flow-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 3.2h9.6a1 1 0 0 1 1 1v7.6a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1z"/><path d="M5.2 6.2h5.6M5.2 9.4h3.6"/></svg>';

      function getModeMeta(modeId) {
        const copy = getCopy();
        return copy.modes.find((m) => m.id === modeId) || copy.modes[0];
      }

      function updateTriggerVisual(pk) {
        const btn = document.getElementById('ag-flow-mode-trigger-' + pk);
        if (!btn) return;
        const st = paneData[pk];
        const copy = getCopy();
        const meta = getModeMeta(st.mode);
        const iconWrap = btn.querySelector('.ag-flow-icon-wrap');
        const lbl = btn.querySelector('.ag-flow-label');
        if (iconWrap && iconWrap.getAttribute('data-mode') !== st.mode) {
          iconWrap.setAttribute('data-mode', st.mode);
          iconWrap.innerHTML = getModeIconSvg(st.mode, 14);
        }
        // 终态灯只看上一轮真实结果，没跑过就一直空着，不靠默认值装点门面。
        const outcome = classifyOutcomeLevel(st.runtime && st.runtime.lastVerdict);
        btn.setAttribute('data-outcome', outcome);
        const dot = btn.querySelector('.ag-flow-outcome-dot');
        if (dot) {
          dot.setAttribute('data-outcome', outcome);
          const tip = st.runtime && st.runtime.lastDetail ? String(st.runtime.lastDetail) : '';
          if (tip) dot.setAttribute('title', tip);
          else dot.removeAttribute('title');
        }
        const needsRelay = st.mode !== 'default';
        const unpatched = needsRelay && (!proxyInfo.running || (asarInfo.found && !asarInfo.patched));
        if (lbl) lbl.textContent = unpatched ? meta.short + ' · ' + copy.asarUnpatched : meta.short;
        btn.setAttribute('data-ag-flow-active', st.mode !== 'default' ? '1' : '0');
        if (unpatched) {
          btn.setAttribute('data-ag-flow-unpatched', '1');
          btn.title =
            getLocale() === 'en'
              ? 'Flow relay not intercepting (app.asar unpatched or proxy off). Enable Traffic Redirect in Settings.'
              : 'Flow 未接管（app.asar 未改道或代理未启动，客户端更新后需重新在「设置 → 代理与接管」开启接管）';
        } else {
          btn.removeAttribute('data-ag-flow-unpatched');
          btn.removeAttribute('title');
        }
        btn.setAttribute('aria-expanded', openPaneKey === pk ? 'true' : 'false');
      }

      function ensureMenuEl() {
        let menu = document.getElementById('ag-flow-mode-menu');
        if (!menu) {
          menu = document.createElement('div');
          menu.id = 'ag-flow-mode-menu';
          menu.setAttribute('data-agi18n-ignore', 'true');
          menu.setAttribute('role', 'menu');
          document.body.appendChild(menu);
        }
        return menu;
      }

      function closeMenu() {
        const prev = openPaneKey;
        openPaneKey = '';
        seatEditorOpen = false;
        presetPickerOpen = false;
        hotWarnText = '';
        hotWarnLevel = 'ok';
        clearSeatScanDeb();
        const menu = document.getElementById('ag-flow-mode-menu');
        if (menu) {
          menu.removeAttribute('data-open');
          menu.classList.remove('is-wide');
        }
        if (prev) updateTriggerVisual(prev);
      }

      function positionMenu(triggerEl, menuEl) {
        if (!triggerEl || !menuEl) return;
        try {
          const r = triggerEl.getBoundingClientRect();
          const mw = menuEl.offsetWidth || 292;
          const mh = menuEl.offsetHeight || 220;
          const vw = window.innerWidth || 1280;
          const left = Math.max(8, Math.min(Math.round(r.right - mw), vw - mw - 8));
          let top = Math.round(r.top - mh - 8);
          if (top < 8) top = Math.round(r.bottom + 8);
          menuEl.style.left = left + 'px';
          menuEl.style.top = top + 'px';
        } catch {}
      }

      function renderMenuContent(pk) {
        const menu = ensureMenuEl();
        const copy = getCopy();
        const st = paneData[pk];
        menu.innerHTML = '';

        const head = document.createElement('div');
        head.className = 'ag-flow-menu-head';
        const scopeSpan = document.createElement('span');
        scopeSpan.textContent = st.isDraft ? copy.scopeDraft : copy.scopeSession;
        head.appendChild(scopeSpan);
        if (!proxyInfo.running || (asarInfo.found && !asarInfo.patched)) {
          const warnBadge = document.createElement('span');
          warnBadge.className = 'ag-flow-menu-badge-warn';
          warnBadge.textContent = !proxyInfo.running ? copy.proxyOff : copy.asarUnpatched;
          head.appendChild(warnBadge);
        }
        menu.appendChild(head);

        for (const m of copy.modes) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'ag-flow-menu-item';
          item.setAttribute('role', 'menuitemradio');
          item.setAttribute('aria-checked', st.mode === m.id ? 'true' : 'false');

          const iconCol = document.createElement('span');
          iconCol.className = 'ag-flow-item-icon';
          iconCol.innerHTML = getModeIconSvg(m.id, 16);

          const body = document.createElement('div');
          body.className = 'ag-flow-item-body';
          const t = document.createElement('div');
          t.className = 'ag-flow-item-title';
          t.textContent = m.title;
          const d = document.createElement('div');
          d.className = 'ag-flow-item-desc';
          d.textContent = m.desc;
          body.appendChild(t);
          body.appendChild(d);

          const chk = document.createElement('span');
          chk.className = 'ag-flow-item-check-wrap';
          chk.innerHTML = st.mode === m.id ? CHECK_ICON_SVG : '';

          item.appendChild(iconCol);
          item.appendChild(body);
          item.appendChild(chk);
          item.addEventListener('click', (e) => {
            e.stopPropagation();
            st.mode = m.id;
            updateTriggerVisual(pk);
            publishFlowStatusCache();
            const targetCid = st.cid || '__draft__:' + pk;
            void callFlowBinding('__agFlowSetSessionMode', {
              cascadeId: targetCid,
              paneKey: pk,
              mode: m.id
            }).then((res) => {
              if (res && res.ok) applyFlowStateResponse(pk, res);
            });
            closeMenu();
          });
          menu.appendChild(item);
        }

        const sep = document.createElement('div');
        sep.className = 'ag-flow-menu-sep';
        menu.appendChild(sep);

        // 本会话人设三态：跟随全局 / 开 / 关。null 是真值，不能被折叠成 undefined。
        const personaRow = document.createElement('div');
        personaRow.className = 'ag-flow-persona-row';
        const personaLbl = document.createElement('span');
        personaLbl.className = 'ag-flow-persona-lbl';
        personaLbl.textContent = copy.personaLbl;
        personaRow.appendChild(personaLbl);
        const personaSeg = document.createElement('div');
        personaSeg.className = 'ag-flow-persona-seg';
        [
          ['inherit', copy.personaInherit, null],
          ['on', copy.personaOn, true],
          ['off', copy.personaOff, false]
        ].forEach(([key, label, value]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ag-flow-persona-btn';
          b.setAttribute('data-persona-val', key);
          b.setAttribute('aria-pressed', st.personaEnabled === value ? 'true' : 'false');
          b.textContent = label;
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            st.personaEnabled = value;
            void callFlowBinding('__agFlowSetSessionMode', {
              cascadeId: st.cid || '__draft__:' + pk,
              paneKey: pk,
              mode: st.mode,
              personaEnabled: value
            }).then((res) => {
              if (res && res.ok) applyFlowStateResponse(pk, res);
              else renderMenuContent(pk);
            });
          });
          personaSeg.appendChild(b);
        });
        personaRow.appendChild(personaSeg);
        menu.appendChild(personaRow);

        if (seatEditorOpen) {
          const box = document.createElement('div');
          box.className = 'ag-flow-seat-box';
          const ta = document.createElement('textarea');
          ta.value = st.seatOverride || '';
          ta.placeholder = copy.seatPlaceholder;
          const warn = document.createElement('div');
          warn.className = 'ag-flow-hot-warn';
          warn.setAttribute('data-level', hotWarnLevel);
          warn.textContent = hotWarnText;
          // 字数条：超出 20,000 只标红，绝不动正文。
          const count = document.createElement('div');
          count.className = 'ag-flow-seat-count';
          // 20,000 是槽位预算（与预设库 oversized 标记同一口径），不是存储上限。
          // 超了只标红提示上下文占用，正文照样原样保存。
          const syncCount = () => {
            const over = ta.value.length > 20000;
            count.textContent = ta.value.length + ' / 20,000' + (over ? ' · ' + copy.presetOver : '');
            count.classList.toggle('ag-flow-preset-over', over);
          };
          syncCount();

          ta.addEventListener('input', () => {
            syncCount();
            clearSeatScanDeb();
            seatScanDeb = setTimeout(() => {
              seatScanDeb = null;
              void callFlowBinding('__agFlowScanHotWords', { text: ta.value, modelFamily: '' }).then((r) => {
                // 请求在途时菜单可能已经关掉，此时旧闭包不该再写状态。
                if (disposed || !seatEditorOpen) return;
                const level = String((r && (r.level || (r.safe === false ? 'block' : 'ok'))) || 'ok');
                hotWarnLevel = level;
                const hits = r && Array.isArray(r.hits) ? r.hits : [];
                const names = hits.map((h) => (h && (h.label || h.id)) || '').filter(Boolean);
                if (names.length === 0 && Array.isArray(r && r.hot) && r.hot.length > 0) {
                  names.push(...r.hot);
                }
                hotWarnText = names.length === 0 ? '' : copy.hotPrefix + names.join(', ');
                warn.setAttribute('data-level', level === 'ok' && !hotWarnText ? 'ok' : level);
                warn.textContent = hotWarnText;
              });
            }, 220);
          });

          const actions = document.createElement('div');
          actions.className = 'ag-flow-seat-actions';
          const btnClear = document.createElement('button');
          btnClear.type = 'button';
          btnClear.className = 'ag-flow-btn-sm';
          btnClear.textContent = copy.clear;
          btnClear.addEventListener('click', (e) => {
            e.stopPropagation();
            ta.value = '';
            hotWarnText = '';
            hotWarnLevel = 'ok';
            warn.textContent = '';
            warn.setAttribute('data-level', 'ok');
            syncCount();
            st.seatOverride = '';
            void callFlowBinding('__agFlowSetSessionMode', {
              cascadeId: st.cid || '__draft__:' + pk,
              paneKey: pk,
              mode: st.mode,
              seatOverride: ''
            });
          });
          const btnSave = document.createElement('button');
          btnSave.type = 'button';
          btnSave.className = 'ag-flow-btn-sm is-primary';
          btnSave.textContent = copy.save;
          btnSave.addEventListener('click', (e) => {
            e.stopPropagation();
            st.seatOverride = ta.value;
            void callFlowBinding('__agFlowSetSessionMode', {
              cascadeId: st.cid || '__draft__:' + pk,
              paneKey: pk,
              mode: st.mode,
              seatOverride: ta.value
            }).then(() => {
              seatEditorOpen = false;
              renderMenuContent(pk);
            });
          });
          actions.appendChild(btnClear);
          actions.appendChild(btnSave);
          box.appendChild(ta);
          box.appendChild(warn);
          box.appendChild(count);
          box.appendChild(actions);
          menu.appendChild(box);
        }

        const footer = document.createElement('div');
        footer.className = 'ag-flow-footer-links';
        const btnSeat = document.createElement('button');
        btnSeat.type = 'button';
        btnSeat.className = 'ag-flow-link-btn';
        btnSeat.innerHTML =
          NOTE_ICON_SVG +
          '<span>' +
          copy.seatToggle +
          (st.seatOverride ? ' •' : '') +
          '</span>';
        btnSeat.addEventListener('click', (e) => {
          e.stopPropagation();
          seatEditorOpen = !seatEditorOpen;
          if (seatEditorOpen) presetPickerOpen = false;
          renderMenuContent(pk);
          const trg = document.getElementById('ag-flow-mode-trigger-' + pk);
          if (trg) positionMenu(trg, menu);
        });
        const btnPreset = document.createElement('button');
        btnPreset.type = 'button';
        btnPreset.className = 'ag-flow-link-btn';
        btnPreset.innerHTML = '<span>' + copy.presetToggle + '</span>';
        btnPreset.addEventListener('click', (e) => {
          e.stopPropagation();
          presetPickerOpen = !presetPickerOpen;
          if (presetPickerOpen) seatEditorOpen = false;
          if (presetPickerOpen && !presetListCache) {
            void callFlowBinding('__agFlowListPresets', {}).then((res) => {
              // 失败就别写空缓存：否则拉挂过一次之后，重开面板再也不会重试。
              if (res && res.ok) {
                presetListCache = {
                  items: Array.isArray(res.items) ? res.items : [],
                  facets: res.facets || { domains: [], kinds: [], stages: [] },
                  total: Number(res.total || 0)
                };
              }
              renderMenuContent(pk);
              const trg2 = document.getElementById('ag-flow-mode-trigger-' + pk);
              if (trg2) positionMenu(trg2, menu);
            });
            return;
          }
          renderMenuContent(pk);
          const trg = document.getElementById('ag-flow-mode-trigger-' + pk);
          if (trg) positionMenu(trg, menu);
        });
        footer.appendChild(btnSeat);
        footer.appendChild(btnPreset);
        menu.appendChild(footer);

        if (presetPickerOpen) {
          menu.classList.add('is-wide');
          const panel = document.createElement('div');
          panel.className = 'ag-flow-preset-panel';

          const filters = document.createElement('div');
          filters.className = 'ag-flow-preset-filters';
          const mkSelect = (key, opts, allLbl) => {
            const sel = document.createElement('select');
            sel.className = 'ag-flow-preset-filter';
            sel.setAttribute('data-filter', key);
            const optAll = document.createElement('option');
            optAll.value = '';
            optAll.textContent = allLbl;
            sel.appendChild(optAll);
            (opts || []).forEach((v) => {
              const o = document.createElement('option');
              o.value = String(v);
              o.textContent = String(v);
              sel.appendChild(o);
            });
            sel.value = presetFilter[key] || '';
            sel.addEventListener('change', () => {
              presetFilter[key] = String(sel.value || '');
              renderMenuContent(pk);
              const trg = document.getElementById('ag-flow-mode-trigger-' + pk);
              if (trg) positionMenu(trg, menu);
            });
            return sel;
          };
          const facets = (presetListCache && presetListCache.facets) || { domains: [], kinds: [], stages: [] };
          filters.appendChild(mkSelect('domain', facets.domains, copy.presetAll));
          filters.appendChild(mkSelect('kind', facets.kinds, copy.presetAll));
          filters.appendChild(mkSelect('stage', facets.stages, copy.presetAll));
          const search = document.createElement('input');
          search.type = 'search';
          search.className = 'ag-flow-preset-search';
          search.placeholder = copy.presetSearch;
          search.value = presetFilter.query || '';
          search.addEventListener('input', () => {
            presetFilter.query = String(search.value || '');
            renderPresetItems();
          });
          panel.appendChild(filters);
          panel.appendChild(search);

          const list = document.createElement('div');
          list.className = 'ag-flow-preset-list';
          const renderPresetItems = () => {
            list.innerHTML = '';
            const all = (presetListCache && presetListCache.items) || [];
            const needle = String(presetFilter.query || '').toLowerCase();
            const shown = all.filter((it) => {
              if (presetFilter.domain && it.domain !== presetFilter.domain) return false;
              if (presetFilter.kind && it.kind !== presetFilter.kind) return false;
              if (presetFilter.stage && it.stage !== presetFilter.stage) return false;
              if (needle) {
                const hay = (String(it.id) + ' ' + String(it.group || '') + ' ' + String(it.stage || '')).toLowerCase();
                if (!hay.includes(needle)) return false;
              }
              return true;
            });
            if (shown.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'ag-flow-preset-empty';
              empty.textContent = copy.presetEmpty;
              list.appendChild(empty);
              return;
            }
            shown.forEach((it) => {
              const row = document.createElement('button');
              row.type = 'button';
              row.className = 'ag-flow-preset-item' + (it.oversized ? ' ag-flow-preset-over' : '');
              const head = document.createElement('span');
              head.className = 'ag-flow-preset-id';
              head.textContent = String(it.id || '');
              const meta = document.createElement('span');
              meta.className = 'ag-flow-preset-meta';
              // slotPct 是后端算好的，直接展示；万一缺字段就按同一口径就地补算。
              const slotPct =
                it.slotPct !== undefined && it.slotPct !== null
                  ? Number(it.slotPct)
                  : Math.round(((Number(it.charCount) || 0) / 20000) * 1000) / 10;
              meta.textContent =
                String(it.stage || '-') +
                ' · ' +
                String(it.charCount || 0) +
                ' / 20,000 (' +
                String(slotPct) +
                '%)' +
                (it.oversized ? ' · ' + copy.presetOver : '');
              row.appendChild(head);
              row.appendChild(meta);
              row.addEventListener('click', (e) => {
                e.stopPropagation();
                void callFlowBinding('__agFlowReadPreset', { id: String(it.id || '') }).then((res) => {
                  if (!res || !res.ok) return;
                  // 正文原样完整写入，绝不截断；超限只靠下面的标红提示。
                  st.seatOverride = String(res.content || '');
                  presetPickerOpen = false;
                  seatEditorOpen = true;
                  hotWarnText = '';
                  hotWarnLevel = res.oversized ? 'warn' : 'ok';
                  renderMenuContent(pk);
                  const trg = document.getElementById('ag-flow-mode-trigger-' + pk);
                  if (trg) positionMenu(trg, menu);
                });
              });
              list.appendChild(row);
            });
          };
          panel.appendChild(list);
          menu.appendChild(panel);
          renderPresetItems();
        } else {
          menu.classList.remove('is-wide');
        }
      }

      function applyFlowStateResponse(pk, res) {
        if (!res || !res.ok) return;
        lastSuccessfulSyncAt = Date.now();
        if (res.proxy) proxyInfo = res.proxy;
        if (res.asar) asarInfo = res.asar;
        const st = paneData[pk];
        if (res.session) {
          st.mode = res.session.mode || st.mode;
          st.seatOverride = res.session.seatOverride || '';
          st.runtime = res.session.runtime || st.runtime;
          // 三态必须原样落位：null 是「跟随全局」，不能被当成 false。
          st.personaEnabled =
            res.session.personaEnabled === true ? true : res.session.personaEnabled === false ? false : null;
        }
        updateTriggerVisual(pk);
        publishFlowStatusCache();
        if (openPaneKey === pk) renderMenuContent(pk);
      }

      function syncPaneTrigger(pane) {
        const { key: pk, inputBox, cid } = pane;
        const st = paneData[pk];
        const transitionedFromDraft = Boolean(!st.prevCid && cid);
        const cidChanged = st.cid !== cid;
        st.prevCid = st.cid;
        st.cid = cid;
        st.isDraft = !cid;

        const target = findToolbarAnchor(inputBox);
        if (!target || !target.anchor || !target.anchor.parentElement) return;
        const { anchor, position } = target;

        const btnId = 'ag-flow-mode-trigger-' + pk;
        let btn = document.getElementById(btnId);
        if (!btn) {
          btn = document.createElement('button');
          btn.id = btnId;
          btn.type = 'button';
          btn.className =
            'ag-flow-mode-trigger flex cursor-pointer items-center h-7 gap-1 rounded-full pl-1.5 pr-2 text-sm text-secondary-foreground select-none outline-none hover:bg-secondary transition-colors shrink-0 whitespace-nowrap';
          btn.setAttribute('data-agi18n-ignore', 'true');
          btn.setAttribute('aria-haspopup', 'menu');
          btn.setAttribute('aria-expanded', 'false');
          btn.innerHTML =
            '<span class="ag-flow-icon-wrap" data-mode=""></span><span class="ag-flow-label"></span><span class="ag-flow-outcome-dot" data-outcome="idle"></span>';
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (openPaneKey === pk) {
              closeMenu();
              return;
            }
            openPaneKey = pk;
            seatEditorOpen = false;
            const menu = ensureMenuEl();
            renderMenuContent(pk);
            menu.setAttribute('data-open', '1');
            positionMenu(btn, menu);
            updateTriggerVisual(pk);
            void callFlowBinding('__agFlowGetState', {
              cascadeId: st.cid || '__draft__:' + pk,
              paneKey: pk
            }).then((res) => applyFlowStateResponse(pk, res));
          });
        }

        const alreadyPlaced =
          position === 'beforebegin'
            ? btn.nextElementSibling === anchor
            : btn.previousElementSibling === anchor;
        if (!alreadyPlaced) {
          anchor.insertAdjacentElement(position, btn);
        }
        updateTriggerVisual(pk);

        if (cidChanged || transitionedFromDraft || !btn.getAttribute('data-ag-flow-synced')) {
          btn.setAttribute('data-ag-flow-synced', '1');
          void callFlowBinding('__agFlowGetState', {
            cascadeId: cid || '__draft__:' + pk,
            paneKey: pk,
            claimDraft: transitionedFromDraft
          }).then((res) => applyFlowStateResponse(pk, res));
        }
      }

      function scanAllPanes() {
        if (disposed) return;
        const panes = discoverPanes();
        for (let i = 0; i < panes.length; i += 1) {
          syncPaneTrigger(panes[i]);
        }
      }

      const onDocClick = (e) => {
        if (!openPaneKey) return;
        const menu = document.getElementById('ag-flow-mode-menu');
        const trg = document.getElementById('ag-flow-mode-trigger-' + openPaneKey);
        if (menu && menu.contains(e.target)) return;
        if (trg && trg.contains(e.target)) return;
        closeMenu();
      };
      const onKeyDown = (e) => {
        if (e.key === 'Escape' && openPaneKey) closeMenu();
      };

      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onKeyDown, true);

      scanAllPanes();
      scanTimer = setInterval(scanAllPanes, 1500);
      const statusPollTimer = setInterval(() => {
        if (disposed) return;
        const stale = Date.now() - lastSuccessfulSyncAt >= 20000;
        if (!proxyInfo.running || !asarInfo.patched || stale) {
          const st = paneData.main;
          void callFlowBinding('__agFlowGetState', {
            cascadeId: st.cid || '__draft__:main',
            paneKey: 'main'
          }).then((res) => applyFlowStateResponse('main', res));
        }
      }, 5000);
      if (typeof MutationObserver === 'function') {
        let moScheduled = false;
        mo = new MutationObserver(() => {
          if (moScheduled || disposed) return;
          moScheduled = true;
          setTimeout(() => {
            moScheduled = false;
            scanAllPanes();
          }, 180);
        });
        try {
          mo.observe(document.body, { childList: true, subtree: true });
        } catch {}
      }

      if (Array.isArray(window.__ag_cleanup_fns)) {
        window.__ag_cleanup_fns.push(() => {
          disposed = true;
          if (scanTimer) clearInterval(scanTimer);
          if (statusPollTimer) clearInterval(statusPollTimer);
          if (mo) {
            try {
              mo.disconnect();
            } catch {}
          }
          document.removeEventListener('click', onDocClick, true);
          document.removeEventListener('keydown', onKeyDown, true);
          // 在途请求的定时器与回调一起丢弃，注册表里也只摘掉自己那一项。
          pendingReqs.clear();
          clearSeatScanDeb();
          if (window.__ag_flow_response_handlers instanceof Set) {
            window.__ag_flow_response_handlers.delete(handleBindingResponse);
          }
          try { delete window.__ag_refresh_flow_state_for_pane; } catch {}
          cleanupFlowModePickerDom();
        });
      }
    })();
  }
