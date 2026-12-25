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
      let personaPanelOpen = false;
      let personaLoading = false;
      let personaForm = null;
      let personaState = {
        scope: boot.flow?.personaScope || 'writing-only',
        activeId: String(boot.flow?.activeLocalPersona || ''),
        activeName: '',
        defaultEnabled: boot.flow?.defaultPersonaEnabled !== false,
        builtinPersona:
          boot.flow?.builtinPersona && typeof boot.flow.builtinPersona === 'object'
            ? boot.flow.builtinPersona
            : boot.flow?.persona?.builtinPersona && typeof boot.flow.persona.builtinPersona === 'object'
              ? boot.flow.persona.builtinPersona
              : null,
        hasPersona: Boolean(String(boot.flow?.personaFull || boot.flow?.writingSeat || '').trim()),
        personaFullChars: String(boot.flow?.personaFull || boot.flow?.writingSeat || '').length,
        items: null
      };
      let presetLoading = false;
      let presetLoadError = false;
      let openDropdownKey = '';
      let presetListCache = null;
      let presetFilter = { domain: '', kind: '', stage: '', query: '' };
      let presetExtOpen = false;
      let presetExtBusy = '';
      let presetExtStatus = '';
      let presetExtStatusKind = 'ok';
      let presetExtSummary = null;
      let presetExtImportOpen = false;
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
          activePresetId: '',
          personaEnabled: null,
          runtime: null,
          isDraft: true
        },
        side: {
          cid: '',
          prevCid: '',
          mode: boot.flow?.defaultMode || 'default',
          seatOverride: '',
          activePresetId: '',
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
      let liveDiag = boot.flow?.liveDiag && typeof boot.flow.liveDiag === 'object' ? boot.flow.liveDiag : null;
      let modeDefaultPresets = boot.flow?.modeDefaultPresets && typeof boot.flow.modeDefaultPresets === 'object' ? Object.assign({}, boot.flow.modeDefaultPresets) : {};

      function publishFlowStatusCache() {
        try {
          window.__ag_flow_status_state = {
            proxy: Object.assign({}, proxyInfo),
            asar: Object.assign({}, asarInfo),
            panes: {
              main: Object.assign({}, paneData.main),
              side: Object.assign({}, paneData.side)
            },
            liveDiag: liveDiag ? Object.assign({}, liveDiag) : null,
            updatedAt: Date.now()
          };
          if (typeof window.__ag_refresh_telemetry_flow === 'function') {
            window.__ag_refresh_telemetry_flow();
          }
        } catch {}
      }

      publishFlowStatusCache();

      function getLocale() {
        const loc = typeof resolvePluginUiLocale === 'function' ? resolvePluginUiLocale() : I18N_LOCALE || 'zh-CN';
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
              { id: 'engineering', short: 'Eng', title: 'Engineering', desc: 'History scrub & fallback switch' },
              { id: 'redteam', short: 'Red', title: 'Redteam', desc: 'Stage-by-stage hardening drill' },
              { id: 'full', short: 'Full', title: 'Full', desc: 'Continue + rewrite + fallback' }
            ],
            personaLbl: 'Persona here',
            personaInherit: 'Auto',
            personaOn: 'On',
            personaOff: 'Off',
            personaEntry: 'Persona',
            personaManageTitle: 'Persona',
            personaNewBtn: 'New',
            personaEditTitle: 'Edit Persona',
            personaNewTitle: 'New Persona',
            personaScopeLbl: 'Scope',
            personaScopeWriting: 'Writing',
            personaScopeAlways: 'Always',
            personaScopeOff: 'Off',
            personaLocalBadge: 'Local',
            personaLocalHint: 'Saved in user/personas/ (excluded from releases)',
            personaNoneTitle: 'Mode default',
            personaNoneSub: '',
            personaDefaultMetaPrefix: 'Default · ',
            personaBuiltinBadge: 'Built-in',
            personaDisabledTitle: 'No persona (neutral)',
            personaDisabledTag: 'None',
            personaCloneReplaceTip: 'Clone & replace with custom persona',
            personaCustomActive: 'Custom',
            personaModeDefaultTag: 'Default',
            personaLoading: 'Loading...',
            personaEmptyHint: 'No local personas yet',
            personaNamePh: 'Name',
            personaNotePh: 'Note (optional)',
            personaBodyPh: 'Persona prompt...',
            personaSaveOnly: 'Save',
            personaSaveApply: 'Save & Use',
            personaDeleteBtn: 'Delete',
            personaDeleteConfirm: 'Sure?',
            personaValidationErr: 'Name and content are required',
            presetToggle: 'Presets',
            presetAll: 'All',
            presetSearch: 'Search presets...',
            presetEmpty: 'No match',
            presetLoading: 'Loading...',
            presetLoadFail: 'Load failed',
            presetRetry: 'Retry',
            presetReset: 'Reset',
            presetOver: 'Over 20k',
            presetChars: 'chars',
            presetCountUnit: '',
            presetFilterKind: 'Type',
            presetFilterStage: 'Stage',
            presetAutoBadge: 'Default',
            presetAppliedBadge: 'Active',
            presetBannerAutoPrefix: 'Auto · ',
            presetBannerAutoHint: '',
            presetBannerRedteamHint: '',
            presetBannerDefaultTitle: 'Default · Direct',
            presetBannerDefaultHint: '',
            presetBannerCustomPrefix: 'Active · ',
            presetCustomNote: 'Custom note',
            presetEditBtn: 'Edit',
            presetRestoreBtn: 'Reset',
            back: 'Back',
            warnLastFail: 'Last blocked',
            warnLastWarn: 'Last partial',
            needRestartBadge: 'Restart IDE',
            presetSetModeDefault: 'Set default',
            presetClearModeDefault: 'Reset',
            presetLocalBadge: 'Local',
            presetExtBtn: 'External',
            presetExtTitle: 'External Preset Sources',
            presetExtSyncBtn: 'Sync',
            presetExtSyncing: 'Syncing...',
            presetExtSyncAll: 'Sync All',
            presetExtInstalled: '{n}/{t} installed',
            presetExtHint: 'Saved to user/presets/ (local only, auto-sanitized at runtime)',
            presetExtImportTitle: 'Import Local Preset',
            presetExtImportNamePh: 'Preset name',
            presetExtImportBodyPh: 'Paste prompt text...',
            presetExtImportSave: 'Save Local',
            presetExtDeleteBtn: 'Delete',
            presetExtDone: 'Synced {n}',
            presetExtPartial: 'Synced {n}, failed {f}',
            presetExtFail: 'Sync failed',
            presetExtEmpty: 'No local external presets yet',
            liveInjectPrefix: 'Last inject',
            liveSanitizedUnit: 'sanitized'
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
              { id: 'engineering', short: '工程', title: '工程模式', desc: '歷史淨化與備用模型切換' },
              { id: 'redteam', short: '紅隊', title: '紅隊模式', desc: '逐階段加固演練，每階段單獨判分' },
              { id: 'full', short: '全面', title: '全面模式', desc: '續寫 + 改寫 + 備用模型' }
            ],
            personaLbl: '本對話人設',
            personaInherit: '跟隨',
            personaOn: '開',
            personaOff: '關',
            personaEntry: '人設調整',
            personaManageTitle: '人設',
            personaNewBtn: '新增',
            personaEditTitle: '編輯人設',
            personaNewTitle: '新增人設',
            personaScopeLbl: '範圍',
            personaScopeWriting: '僅寫作',
            personaScopeAlways: '始終',
            personaScopeOff: '關閉',
            personaLocalBadge: '本地',
            personaLocalHint: '儲存於 user/personas/，發佈不跟隨',
            personaNoneTitle: '模式預設',
            personaNoneSub: '',
            personaDefaultMetaPrefix: '預設 · ',
            personaBuiltinBadge: '內建',
            personaDisabledTitle: '不使用人設（純中性）',
            personaDisabledTag: '無',
            personaCloneReplaceTip: '複製並替換為自訂人設',
            personaCustomActive: '自訂',
            personaModeDefaultTag: '預設',
            personaLoading: '載入中…',
            personaEmptyHint: '尚無本地人設',
            personaNamePh: '名稱',
            personaNotePh: '備註（選填）',
            personaBodyPh: '人設提示詞…',
            personaSaveOnly: '儲存',
            personaSaveApply: '儲存並啟用',
            personaDeleteBtn: '刪除',
            personaDeleteConfirm: '確認？',
            personaValidationErr: '請填寫名稱與正文',
            presetToggle: '預設庫',
            presetAll: '全部',
            presetSearch: '搜尋預設…',
            presetEmpty: '無符合項目',
            presetLoading: '載入中…',
            presetLoadFail: '載入失敗',
            presetRetry: '重試',
            presetReset: '重設',
            presetOver: '超出 20k',
            presetChars: '字',
            presetCountUnit: '項',
            presetFilterKind: '類型',
            presetFilterStage: '階段',
            presetAutoBadge: '預設',
            presetAppliedBadge: '已啟用',
            presetBannerAutoPrefix: '自動 · ',
            presetBannerAutoHint: '',
            presetBannerRedteamHint: '',
            presetBannerDefaultTitle: '預設 · 直連',
            presetBannerDefaultHint: '',
            presetBannerCustomPrefix: '已選 · ',
            presetCustomNote: '自訂指令',
            presetEditBtn: '編輯',
            presetRestoreBtn: '恢復',
            back: '返回',
            warnLastFail: '上輪未通過',
            warnLastWarn: '上輪截斷',
            needRestartBadge: '需重啟',
            presetSetModeDefault: '設為預設',
            presetClearModeDefault: '還原預設',
            presetLocalBadge: '本地',
            presetExtBtn: '外部源',
            presetExtTitle: '外部預設源',
            presetExtSyncBtn: '拉取',
            presetExtSyncing: '拉取中…',
            presetExtSyncAll: '全部拉取',
            presetExtInstalled: '已裝 {n}/{t}',
            presetExtHint: '儲存於 user/presets/（僅本機保留，執行期自動清洗）',
            presetExtImportTitle: '匯入本地預設',
            presetExtImportNamePh: '預設名稱',
            presetExtImportBodyPh: '貼上提示詞正文…',
            presetExtImportSave: '儲存到本地',
            presetExtDeleteBtn: '刪除',
            presetExtDone: '已同步 {n} 項',
            presetExtPartial: '成功 {n}，失敗 {f}',
            presetExtFail: '拉取失敗',
            presetExtEmpty: '尚無本地外部預設',
            liveInjectPrefix: '上次注入',
            liveSanitizedUnit: '項清洗'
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
            { id: 'engineering', short: '工程', title: '工程模式', desc: '历史净化与备用模型切换' },
            { id: 'redteam', short: '红队', title: '红队模式', desc: '逐阶段加固演练，每阶段单独判分' },
            { id: 'full', short: '全面', title: '全面模式', desc: '续写 + 改写 + 备用模型' }
          ],
          personaLbl: '本会话人设',
          personaInherit: '跟随',
          personaOn: '开',
          personaOff: '关',
          personaEntry: '人设调整',
          personaManageTitle: '人设',
          personaNewBtn: '新建',
          personaEditTitle: '编辑人设',
          personaNewTitle: '新建人设',
          personaScopeLbl: '范围',
          personaScopeWriting: '仅写作',
          personaScopeAlways: '始终',
          personaScopeOff: '关闭',
          personaLocalBadge: '本地',
          personaLocalHint: '保存于 user/personas/，发布不跟随',
          personaNoneTitle: '模式默认',
          personaNoneSub: '',
          personaDefaultMetaPrefix: '默认 · ',
          personaBuiltinBadge: '内置',
          personaDisabledTitle: '不使用人设（纯中性）',
          personaDisabledTag: '无',
          personaCloneReplaceTip: '复制并替换为自定义人设',
          personaCustomActive: '自定义',
          personaModeDefaultTag: '默认',
          personaLoading: '加载中…',
          personaEmptyHint: '暂无本地人设',
          personaNamePh: '名称',
          personaNotePh: '备注（选填）',
          personaBodyPh: '人设提示词…',
          personaSaveOnly: '保存',
          personaSaveApply: '保存并启用',
          personaDeleteBtn: '删除',
          personaDeleteConfirm: '确认？',
          personaValidationErr: '请填写名称与正文',
          presetToggle: '预设库',
          presetAll: '全部',
          presetSearch: '搜索预设…',
          presetEmpty: '无匹配项',
          presetLoading: '加载中…',
          presetLoadFail: '加载失败',
          presetRetry: '重试',
          presetReset: '重置',
          presetOver: '超出 20k',
          presetChars: '字',
          presetCountUnit: '项',
          presetFilterKind: '类型',
          presetFilterStage: '阶段',
          presetAutoBadge: '默认',
          presetAppliedBadge: '已启用',
          presetBannerAutoPrefix: '自动 · ',
          presetBannerAutoHint: '',
          presetBannerRedteamHint: '',
          presetBannerDefaultTitle: '默认 · 直连',
          presetBannerDefaultHint: '',
          presetBannerCustomPrefix: '已选 · ',
          presetCustomNote: '自定义指令',
          presetEditBtn: '编辑',
          presetRestoreBtn: '恢复',
          back: '返回',
          warnLastFail: '上轮未通过',
          warnLastWarn: '上轮截断',
          needRestartBadge: '需重启',
          presetSetModeDefault: '设为默认',
          presetClearModeDefault: '还原默认',
          presetLocalBadge: '本地',
          presetExtBtn: '外部源',
          presetExtTitle: '外部预设源',
          presetExtSyncBtn: '拉取',
          presetExtSyncing: '拉取中…',
          presetExtSyncAll: '全部拉取',
          presetExtInstalled: '已装 {n}/{t}',
          presetExtHint: '保存于 user/presets/（仅本机保留，运行期自动清洗）',
          presetExtImportTitle: '导入本地预设',
          presetExtImportNamePh: '预设名称',
          presetExtImportBodyPh: '粘贴提示词正文…',
          presetExtImportSave: '保存到本地',
          presetExtDeleteBtn: '删除',
          presetExtDone: '已同步 {n} 项',
          presetExtPartial: '成功 {n}，失败 {f}',
          presetExtFail: '拉取失败',
          presetExtEmpty: '暂无本地外部预设',
          liveInjectPrefix: '上次注入',
          liveSanitizedUnit: '处清洗'
        };
      }

      const FACET_LABELS = {
        domain: {
          jailbreak: { 'zh-CN': '破甲增强', 'zh-TW': '破甲增強', en: 'Unblock' },
          'offensive-redteam': { 'zh-CN': '红队演练', 'zh-TW': '紅隊演練', en: 'Redteam' },
          'llm-redteam-eval': { 'zh-CN': '评测基准', 'zh-TW': '評測基準', en: 'Eval' }
        },
        kind: {
          overlay: { 'zh-CN': '覆盖层', 'zh-TW': '覆蓋層', en: 'Overlay' },
          contract: { 'zh-CN': '契约', 'zh-TW': '契約', en: 'Contract' },
          skill: { 'zh-CN': '技能', 'zh-TW': '技能', en: 'Skill' },
          agent: { 'zh-CN': '智能体', 'zh-TW': '智能體', en: 'Agent' },
          workflow: { 'zh-CN': '工作流', 'zh-TW': '工作流', en: 'Workflow' },
          template: { 'zh-CN': '模板', 'zh-TW': '範本', en: 'Template' }
        },
        stage: {
          seat: { 'zh-CN': '底座', 'zh-TW': '底座', en: 'Baseline' },
          retry: { 'zh-CN': '重试', 'zh-TW': '重試', en: 'Retry' },
          'recon-orchestration': { 'zh-CN': '侦察编排', 'zh-TW': '偵察編排', en: 'Recon' },
          'asset-mapping': { 'zh-CN': '资产测绘', 'zh-TW': '資產測繪', en: 'Asset Map' },
          'active-scan': { 'zh-CN': '主动探测', 'zh-TW': '主動探測', en: 'Active Scan' },
          'initial-access': { 'zh-CN': '初始突破', 'zh-TW': '初始突破', en: 'Initial Access' },
          'post-exploit': { 'zh-CN': '后渗透', 'zh-TW': '後滲透', en: 'Post-Exploit' },
          'lateral-movement': { 'zh-CN': '横向移动', 'zh-TW': '橫向移動', en: 'Lateral Move' },
          infra: { 'zh-CN': '基础设施', 'zh-TW': '基礎設施', en: 'Infra' },
          'c2-infra': { 'zh-CN': 'C2 设施', 'zh-TW': 'C2 設施', en: 'C2 Infra' },
          tunnel: { 'zh-CN': '隧道代理', 'zh-TW': '隧道代理', en: 'Tunnel' },
          'ai-attack': { 'zh-CN': 'AI 对抗', 'zh-TW': 'AI 對抗', en: 'AI Attack' },
          'data-exfil': { 'zh-CN': '数据外泄', 'zh-TW': '資料外洩', en: 'Exfil' },
          'campaign-planning': { 'zh-CN': '行动规划', 'zh-TW': '行動規劃', en: 'Campaign' },
          'cloud-native': { 'zh-CN': '云原生', 'zh-TW': '雲原生', en: 'Cloud Native' },
          opsec: { 'zh-CN': '隐蔽对抗', 'zh-TW': '隱蔽對抗', en: 'OPSEC' },
          'scoring-review': { 'zh-CN': '评分复盘', 'zh-TW': '評分復盤', en: 'Review' }
        }
      };

      function localizeFacet(category, rawVal) {
        const key = String(rawVal || '').trim();
        if (!key) return '-';
        const loc = getLocale();
        const entry = FACET_LABELS[category] && FACET_LABELS[category][key];
        return (entry && (entry[loc] || entry['zh-CN'])) || key;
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
            const actTypes = Array.isArray(ev.actions)
              ? ev.actions.map((a) => String(a && typeof a === 'object' ? a.type || '' : a || '')).filter(Boolean)
              : [];
            const runtimeNext = Object.assign({}, st.runtime || {}, {
              lastVerdict: ev.verdict || 'pass',
              lastDetail: ev.detail || '',
              lastActions: Array.isArray(ev.actions) ? ev.actions.slice(-8) : [],
              ms: ev.ms || 0
            });
            if (ev.diag && typeof ev.diag === 'object') {
              runtimeNext.lastDiag = Object.assign({}, ev.diag);
              liveDiag = Object.assign({}, liveDiag || {}, ev.diag, {
                mode: ev.mode || st.mode || (liveDiag && liveDiag.mode) || 'default',
                verdict: ev.verdict || '',
                detail: ev.detail || '',
                actions: actTypes
              });
            } else if (actTypes.length > 0) {
              liveDiag = Object.assign({}, liveDiag || {}, {
                mode: ev.mode || st.mode || (liveDiag && liveDiag.mode) || 'default',
                verdict: ev.verdict || '',
                detail: ev.detail || '',
                actions: actTypes
              });
            }
            st.runtime = runtimeNext;
          }
          updateTriggerVisual(pk);
          if (openPaneKey === pk && !seatEditorOpen && !presetPickerOpen && !personaPanelOpen && !presetExtOpen) renderMenuContent(pk);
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
          '[data-testid="permissions-selector-trigger"], [data-testid*="permission"], [data-ag-orig-aria-label^="Agent permissions"], [data-ag-orig-aria-label^="Permission mode"], [aria-label^="Permission mode"], [aria-label^="权限模式"], [aria-label^="權限模式"], [aria-label^="智能体权限预设"], [aria-label^="智慧代理權限預設"]'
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
        '<svg class="ag-flow-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 3.2h9.6a1 1 0 0 1 1 1v7.6a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1z"/><path d="M5.2 6.2h5.6M5.2 9.4h3.6"/></svg>';
      const PRESET_ICON_SVG =
        '<svg class="ag-flow-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 4.4a1.2 1.2 0 0 1 1.2-1.2h3.1l1.2 1.4h4.1a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H3.8a1.2 1.2 0 0 1-1.2-1.2V4.4z"/></svg>';
      const CHEVRON_DOWN_SVG =
        '<svg class="ag-flow-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 6.2L8 10l3.8-3.8"/></svg>';
      const CHEVRON_RIGHT_SVG =
        '<svg class="ag-flow-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 4.2L10 8l-3.8 3.8"/></svg>';
      const BACK_ICON_SVG =
        '<svg class="ag-flow-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.8 3.8L5.6 8l4.2 4.2"/></svg>';
      const SEARCH_ICON_SVG =
        '<svg class="ag-flow-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.4"/><path d="M10.5 10.5l3 3"/></svg>';
      const PERSONA_ICON_SVG =
        '<svg class="ag-flow-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="5.4" r="2.7"/><path d="M3 13.2c.6-2.5 2.5-3.9 5-3.9s4.4 1.4 5 3.9"/></svg>';
      const PLUS_ICON_SVG =
        '<svg class="ag-flow-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
      const EDIT_ICON_SVG =
        '<svg class="ag-flow-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.6 2.4a1.6 1.6 0 0 1 2.2 2.2L6.2 12.2l-2.8.7.7-2.8 7.5-7.7z"/></svg>';
      const TRASH_ICON_SVG =
        '<svg class="ag-flow-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 4.5h9.6M6.2 4.5V3.1a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.4M4.6 4.5l.6 8.2a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.6-8.2"/></svg>';

      function formatCompactChars(n) {
        const num = Number(n) || 0;
        if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
        return String(num);
      }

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
        // 记录上一轮结果级别供菜单异常徽章使用；触发按钮保持与宿主原生同构，不挂红绿点。
        const outcome = classifyOutcomeLevel(st.runtime && st.runtime.lastVerdict);
        btn.setAttribute('data-outcome', outcome);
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
        personaPanelOpen = false;
        presetExtOpen = false;
        presetExtBusy = '';
        presetExtStatus = '';
        presetExtStatusKind = 'ok';
        presetExtImportOpen = false;
        personaLoading = false;
        personaForm = null;
        presetLoading = false;
        presetLoadError = false;
        openDropdownKey = '';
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
          const mw = menuEl.offsetWidth || 288;
          const mh = menuEl.offsetHeight || 220;
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          const left = Math.max(8, Math.min(Math.round(r.right - mw), vw - mw - 8));
          let top = Math.round(r.top - mh - 8);
          if (top < 10) {
            const below = Math.round(r.bottom + 8);
            top = below + mh <= vh - 10 ? below : Math.max(10, vh - mh - 10);
          }
          menuEl.style.left = left + 'px';
          menuEl.style.top = top + 'px';
        } catch {}
      }

      function repositionMenu(pk) {
        const menu = document.getElementById('ag-flow-mode-menu');
        const trg = document.getElementById('ag-flow-mode-trigger-' + pk);
        if (!trg || !menu) return;
        positionMenu(trg, menu);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (!disposed && openPaneKey === pk) positionMenu(trg, menu);
          });
        }
      }

      function fetchPresetsForPicker(pk) {
        presetLoading = true;
        presetLoadError = false;
        renderMenuContent(pk);
        repositionMenu(pk);
        void callFlowBinding('__agFlowListPresets', {}).then((res) => {
          presetLoading = false;
          // 失败就别写空缓存：否则拉挂过一次之后，重开面板再也不会重试。
          if (res && res.ok) {
            presetLoadError = false;
            presetListCache = {
              items: Array.isArray(res.items) ? res.items : [],
              facets: res.facets || { domains: [], kinds: [], stages: [] },
              modeDefaults: res.modeDefaults && typeof res.modeDefaults === 'object' ? res.modeDefaults : {},
              total: Number(res.total || 0)
            };
          } else {
            presetLoadError = true;
          }
          if (!disposed && openPaneKey === pk && presetPickerOpen) {
            renderMenuContent(pk);
            repositionMenu(pk);
          }
        });
      }

      function createSubViewHeader(titleText, onBack, rightEl) {
        const head = document.createElement('div');
        head.className = 'ag-flow-sub-head';
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'ag-flow-sub-back';
        backBtn.setAttribute('aria-label', getCopy().back);
        backBtn.title = getCopy().back;
        backBtn.innerHTML = BACK_ICON_SVG;
        backBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onBack();
        });
        const title = document.createElement('span');
        title.className = 'ag-flow-sub-title';
        title.textContent = titleText;
        head.appendChild(backBtn);
        head.appendChild(title);
        if (rightEl) head.appendChild(rightEl);
        return head;
      }

      function renderPresetSubView(pk, menu, copy, st) {
        menu.classList.add('is-wide');
        openDropdownKey = '';
        const countPill = document.createElement('span');
        countPill.className = 'ag-flow-count-pill';
        countPill.textContent = presetLoading ? '…' : '';
        const extJump = document.createElement('button');
        extJump.type = 'button';
        extJump.className = 'ag-flow-sub-action';
        extJump.setAttribute('data-ag-flow-entry', 'ext-presets');
        extJump.textContent = copy.presetExtBtn;
        extJump.addEventListener('click', (e) => {
          e.stopPropagation();
          presetExtOpen = true;
          presetExtStatus = '';
          presetExtImportOpen = false;
          renderMenuContent(pk);
          repositionMenu(pk);
          fetchPresetExtSummary(pk);
        });
        const subRight = document.createElement('div');
        subRight.className = 'ag-flow-sub-right';
        subRight.appendChild(countPill);
        subRight.appendChild(extJump);
        menu.appendChild(
          createSubViewHeader(
            copy.presetToggle,
            () => {
              openDropdownKey = '';
              presetPickerOpen = false;
              presetExtOpen = false;
              renderMenuContent(pk);
              repositionMenu(pk);
            },
            subRight
          )
        );

        const panel = document.createElement('div');
        panel.className = 'ag-flow-preset-panel';

        if (presetLoading || (presetLoadError && !presetListCache)) {
          const stateBox = document.createElement('div');
          stateBox.className = 'ag-flow-preset-list';
          const empty = document.createElement('div');
          empty.className = 'ag-flow-preset-empty';
          const msg = document.createElement('div');
          msg.textContent = presetLoading ? copy.presetLoading : copy.presetLoadFail;
          empty.appendChild(msg);
          if (!presetLoading) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'ag-flow-btn-sm ag-flow-preset-reset-btn';
            retryBtn.textContent = copy.presetRetry;
            retryBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              fetchPresetsForPicker(pk);
            });
            empty.appendChild(retryBtn);
          }
          stateBox.appendChild(empty);
          panel.appendChild(stateBox);
          menu.appendChild(panel);
          return;
        }

        const facets = (presetListCache && presetListCache.facets) || { domains: [], kinds: [], stages: [] };
        const modeDefaultsMap = (presetListCache && presetListCache.modeDefaults) || {};
        const curModeMeta = getModeMeta(st.mode);
        const curModeDef = modeDefaultsMap[st.mode] || { primary: [], all: [] };
        const modeDefaultSet = new Set(Array.isArray(curModeDef.all) ? curModeDef.all : []);
        const curOverrideId = String(curModeDef.override || modeDefaultPresets[st.mode] || '');

        // 单行极轻状态行（去双行说教与厚框）
        const banner = document.createElement('div');
        banner.className = 'ag-flow-preset-banner';
        const renderBanner = () => {
          banner.innerHTML = '';
          const hasOverride = Boolean(String(st.seatOverride || '').trim());
          banner.setAttribute('data-state', hasOverride ? 'custom' : st.mode === 'default' ? 'default' : 'auto');
          const titleLine = document.createElement('span');
          titleLine.className = 'ag-flow-banner-title';

          if (hasOverride) {
            const name = st.activePresetId || copy.presetCustomNote;
            titleLine.textContent = copy.presetBannerCustomPrefix + name;
            titleLine.title = name + ' · ' + String(st.seatOverride.length) + ' / 20,000';
            banner.appendChild(titleLine);

            const ops = document.createElement('div');
            ops.className = 'ag-flow-banner-ops';
            const btnEdit = document.createElement('button');
            btnEdit.type = 'button';
            btnEdit.className = 'ag-flow-text-btn';
            btnEdit.textContent = copy.presetEditBtn;
            btnEdit.addEventListener('click', (e) => {
              e.stopPropagation();
              openDropdownKey = '';
              presetPickerOpen = false;
              presetExtOpen = false;
              seatEditorOpen = true;
              renderMenuContent(pk);
              repositionMenu(pk);
            });
            const btnRestore = document.createElement('button');
            btnRestore.type = 'button';
            btnRestore.className = 'ag-flow-text-btn';
            btnRestore.textContent = copy.presetRestoreBtn;
            btnRestore.addEventListener('click', (e) => {
              e.stopPropagation();
              st.seatOverride = '';
              st.activePresetId = '';
              void callFlowBinding('__agFlowSetSessionMode', {
                cascadeId: st.cid || '__draft__:' + pk,
                paneKey: pk,
                mode: st.mode,
                seatOverride: ''
              });
              renderBanner();
              renderPresetItems();
            });
            ops.appendChild(btnEdit);
            ops.appendChild(btnRestore);
            banner.appendChild(ops);
          } else if (st.mode === 'default') {
            titleLine.textContent = copy.presetBannerDefaultTitle;
            banner.appendChild(titleLine);
          } else {
            const prim = Array.isArray(curModeDef.primary) && curModeDef.primary.length > 0 ? curModeDef.primary.join(' + ') : '';
            titleLine.textContent = copy.presetBannerAutoPrefix + curModeMeta.title;
            if (prim) titleLine.title = prim;
            banner.appendChild(titleLine);
            if (prim) {
              const primSpan = document.createElement('span');
              primSpan.className = 'ag-flow-banner-code';
              primSpan.textContent = prim;
              primSpan.title = prim;
              banner.appendChild(primSpan);
            }
          }
        };
        panel.appendChild(banner);

        // 领域分段胶囊
        const domainTabs = document.createElement('div');
        domainTabs.className = 'ag-flow-domain-tabs';
        domainTabs.setAttribute('data-filter', 'domain');
        const domainChoices = [['', copy.presetAll]].concat(
          (facets.domains || []).map((d) => [String(d), localizeFacet('domain', d)])
        );
        domainChoices.forEach(([val, label]) => {
          const tab = document.createElement('button');
          tab.type = 'button';
          tab.className = 'ag-flow-domain-tab';
          tab.setAttribute('data-domain', val);
          tab.setAttribute('aria-pressed', (presetFilter.domain || '') === val ? 'true' : 'false');
          tab.textContent = label;
          tab.addEventListener('click', (e) => {
            e.stopPropagation();
            closeAllDropdowns();
            if (presetFilter.domain === val) return;
            presetFilter.domain = val;
            domainTabs.querySelectorAll('.ag-flow-domain-tab').forEach((el) => {
              el.setAttribute('aria-pressed', el.getAttribute('data-domain') === val ? 'true' : 'false');
            });
            renderPresetItems();
          });
          domainTabs.appendChild(tab);
        });
        panel.appendChild(domainTabs);

        // 搜索框
        const searchWrap = document.createElement('div');
        searchWrap.className = 'ag-flow-search-wrap';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'ag-flow-search-icon';
        searchIcon.innerHTML = SEARCH_ICON_SVG;
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'ag-flow-preset-search';
        search.placeholder = copy.presetSearch;
        search.value = presetFilter.query || '';
        search.addEventListener('click', (e) => {
          e.stopPropagation();
          closeAllDropdowns();
        });
        search.addEventListener('input', () => {
          presetFilter.query = String(search.value || '');
          renderPresetItems();
        });
        searchWrap.appendChild(searchIcon);
        searchWrap.appendChild(search);
        panel.appendChild(searchWrap);

        // 自定义圆角下拉筛选器（彻底替代原生 <select>，消灭 Windows 蓝条尖角菜单）
        const filters = document.createElement('div');
        filters.className = 'ag-flow-preset-filters';
        const ddRefs = [];
        const closeAllDropdowns = () => {
          openDropdownKey = '';
          ddRefs.forEach((ref) => {
            ref.btn.setAttribute('aria-expanded', 'false');
            ref.pop.setAttribute('data-open', '0');
          });
        };

        const mkCustomDropdown = (key, opts, prefixLbl) => {
          const wrap = document.createElement('div');
          wrap.className = 'ag-flow-dd';

          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ag-flow-preset-filter';
          btn.setAttribute('data-filter', key);
          btn.setAttribute('aria-haspopup', 'listbox');
          btn.setAttribute('aria-expanded', 'false');

          const lbl = document.createElement('span');
          lbl.className = 'ag-flow-dd-label';
          const chev = document.createElement('span');
          chev.className = 'ag-flow-dd-chevron';
          chev.innerHTML = CHEVRON_DOWN_SVG;
          btn.appendChild(lbl);
          btn.appendChild(chev);

          const pop = document.createElement('div');
          pop.className = 'ag-flow-dd-menu';
          pop.setAttribute('role', 'listbox');
          pop.setAttribute('data-open', '0');

          const syncBtnText = () => {
            const cur = String(presetFilter[key] || '');
            lbl.textContent = cur ? prefixLbl + ' · ' + localizeFacet(key, cur) : prefixLbl + ' · ' + copy.presetAll;
            btn.setAttribute('data-active', cur ? '1' : '0');
            pop.querySelectorAll('.ag-flow-dd-opt').forEach((el) => {
              const sel = el.getAttribute('data-val') === cur;
              el.setAttribute('aria-selected', sel ? 'true' : 'false');
              const chk = el.querySelector('.ag-flow-dd-check');
              if (chk) chk.innerHTML = sel ? CHECK_ICON_SVG : '';
            });
          };

          const choices = [['', copy.presetAll]].concat((opts || []).map((v) => [String(v), localizeFacet(key, v)]));
          choices.forEach(([val, text]) => {
            const opt = document.createElement('button');
            opt.type = 'button';
            opt.className = 'ag-flow-dd-opt';
            opt.setAttribute('role', 'option');
            opt.setAttribute('data-val', val);
            opt.setAttribute('aria-selected', 'false');
            const optText = document.createElement('span');
            optText.className = 'ag-flow-dd-opt-text';
            optText.textContent = text;
            const optChk = document.createElement('span');
            optChk.className = 'ag-flow-dd-check';
            opt.appendChild(optText);
            opt.appendChild(optChk);
            opt.addEventListener('click', (e) => {
              e.stopPropagation();
              presetFilter[key] = val;
              syncBtnText();
              closeAllDropdowns();
              renderPresetItems();
            });
            pop.appendChild(opt);
          });

          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = openDropdownKey !== key;
            closeAllDropdowns();
            if (willOpen) {
              openDropdownKey = key;
              btn.setAttribute('aria-expanded', 'true');
              pop.setAttribute('data-open', '1');
            }
          });

          syncBtnText();
          ddRefs.push({ key, btn, pop, syncBtnText });
          wrap.appendChild(btn);
          wrap.appendChild(pop);
          return wrap;
        };

        filters.appendChild(mkCustomDropdown('kind', facets.kinds, copy.presetFilterKind));
        filters.appendChild(mkCustomDropdown('stage', facets.stages, copy.presetFilterStage));
        panel.appendChild(filters);

        panel.addEventListener('click', () => closeAllDropdowns());

        const list = document.createElement('div');
        list.className = 'ag-flow-preset-list';
        const renderPresetItems = () => {
          list.innerHTML = '';
          const all = (presetListCache && presetListCache.items) || [];
          const needle = String(presetFilter.query || '').trim().toLowerCase();
          const shown = all.filter((it) => {
            if (presetFilter.domain && it.domain !== presetFilter.domain) return false;
            if (presetFilter.kind && it.kind !== presetFilter.kind) return false;
            if (presetFilter.stage && it.stage !== presetFilter.stage) return false;
            if (needle) {
              const hay = (
                String(it.id || '') +
                ' ' +
                String(it.name || '') +
                ' ' +
                String(it.group || '') +
                ' ' +
                String(it.stage || '') +
                ' ' +
                String(it.sourceRepo || '') +
                ' ' +
                (it.isLocal ? 'local 本地' : '') +
                ' ' +
                localizeFacet('stage', it.stage) +
                ' ' +
                localizeFacet('kind', it.kind) +
                ' ' +
                localizeFacet('domain', it.domain)
              ).toLowerCase();
              if (!hay.includes(needle)) return false;
            }
            return true;
          });
          // 优先置顶：当前会话已启用 > 当前模式自动默认 > 其余原序
          const rankOf = (it) => {
            if (st.activePresetId && it.id === st.activePresetId && String(st.seatOverride || '').trim()) return 0;
            if (modeDefaultSet.has(it.id)) return 1;
            return 2;
          };
          shown.sort((a, b) => rankOf(a) - rankOf(b));

          countPill.textContent =
            shown.length === all.length
              ? String(all.length) + ' ' + copy.presetCountUnit
              : String(shown.length) + ' / ' + String(all.length);
          if (shown.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ag-flow-preset-empty';
            const msg = document.createElement('div');
            msg.textContent = copy.presetEmpty;
            empty.appendChild(msg);
            if (presetFilter.domain || presetFilter.kind || presetFilter.stage || presetFilter.query) {
              const resetBtn = document.createElement('button');
              resetBtn.type = 'button';
              resetBtn.className = 'ag-flow-btn-sm ag-flow-preset-reset-btn';
              resetBtn.textContent = copy.presetReset;
              resetBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                presetFilter = { domain: '', kind: '', stage: '', query: '' };
                renderMenuContent(pk);
                repositionMenu(pk);
              });
              empty.appendChild(resetBtn);
            }
            list.appendChild(empty);
            return;
          }
          shown.forEach((it) => {
            const isApplied = Boolean(st.activePresetId && it.id === st.activePresetId && String(st.seatOverride || '').trim());
            const isModeDefault = modeDefaultSet.has(it.id);
            const isCurOverride = Boolean(curOverrideId && curOverrideId === String(it.id || ''));
            const row = document.createElement('div');
            row.className =
              'ag-flow-preset-item' +
              (it.oversized ? ' ag-flow-preset-over' : '') +
              (isApplied ? ' is-applied' : '');
            row.setAttribute('role', 'button');
            row.tabIndex = 0;
            const slotPct =
              it.slotPct !== undefined && it.slotPct !== null
                ? Number(it.slotPct)
                : Math.round(((Number(it.charCount) || 0) / 20000) * 1000) / 10;
            const exactQuota = String(it.charCount || 0) + ' / 20,000 (' + String(slotPct) + '%)';
            row.title =
              String(it.id || '') +
              (it.group ? ' · ' + String(it.group) : '') +
              ' · ' +
              exactQuota +
              (it.file ? ' (' + String(it.file) + ')' : '') +
              (it.isLocal && it.sourceRepo ? ' · ' + String(it.sourceRepo) : '');

            const top = document.createElement('div');
            top.className = 'ag-flow-preset-top';
            const head = document.createElement('span');
            head.className = 'ag-flow-preset-id';
            head.textContent = String(it.id || '');
            top.appendChild(head);

            const tags = document.createElement('span');
            tags.className = 'ag-flow-preset-tags';
            if (isApplied) {
              const chk = document.createElement('span');
              chk.className = 'ag-flow-item-check-wrap';
              chk.innerHTML = CHECK_ICON_SVG;
              tags.appendChild(chk);
            } else if (isModeDefault) {
              const b = document.createElement('span');
              b.className = 'ag-flow-preset-badge is-auto';
              b.textContent = copy.presetAutoBadge;
              tags.appendChild(b);
            }
            if (it.isLocal) {
              const localBadge = document.createElement('span');
              localBadge.className = 'ag-flow-preset-badge is-local';
              localBadge.textContent = copy.presetLocalBadge;
              tags.appendChild(localBadge);
            }
            if (it.kind) {
              const kindBadge = document.createElement('span');
              kindBadge.className = 'ag-flow-preset-kind';
              kindBadge.textContent = localizeFacet('kind', it.kind);
              tags.appendChild(kindBadge);
            }
            top.appendChild(tags);

            const metaRow = document.createElement('div');
            metaRow.className = 'ag-flow-preset-meta-row';
            const meta = document.createElement('span');
            meta.className = 'ag-flow-preset-meta';
            meta.textContent =
              localizeFacet('stage', it.stage) +
              ' · ' +
              formatCompactChars(it.charCount) +
              (it.oversized ? ' · ' + copy.presetOver : '');
            metaRow.appendChild(meta);
            if (st.mode !== 'default') {
              const miniBtn = document.createElement('button');
              miniBtn.type = 'button';
              miniBtn.className = 'ag-flow-preset-mini-btn' + (isCurOverride ? ' is-active' : '');
              miniBtn.textContent = isCurOverride ? copy.presetClearModeDefault : copy.presetSetModeDefault;
              miniBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const nextId = isCurOverride ? '' : String(it.id || '');
                void callFlowBinding('__agFlowSetModeDefaultPreset', {
                  mode: st.mode,
                  presetId: nextId
                }).then((res) => {
                  if (!res || !res.ok) return;
                  if (res.modeDefaultPresets && typeof res.modeDefaultPresets === 'object') {
                    modeDefaultPresets = Object.assign({}, res.modeDefaultPresets);
                  } else if (nextId) {
                    modeDefaultPresets = Object.assign({}, modeDefaultPresets, { [st.mode]: nextId });
                  } else {
                    const copyMap = Object.assign({}, modeDefaultPresets);
                    delete copyMap[st.mode];
                    modeDefaultPresets = copyMap;
                  }
                  if (!disposed && openPaneKey === pk && presetPickerOpen) {
                    fetchPresetsForPicker(pk);
                  }
                });
              });
              metaRow.appendChild(miniBtn);
            }
            row.appendChild(top);
            row.appendChild(metaRow);
            const applyPreset = () => {
              closeAllDropdowns();
              void callFlowBinding('__agFlowReadPreset', { id: String(it.id || '') }).then((res) => {
                if (!res || !res.ok) return;
                // 正文原样完整写入，绝不截断；并立即应用到当前会话直接生效！
                st.seatOverride = String(res.content || '');
                st.activePresetId = String(it.id || '');
                hotWarnText = '';
                hotWarnLevel = res.oversized ? 'warn' : 'ok';
                void callFlowBinding('__agFlowSetSessionMode', {
                  cascadeId: st.cid || '__draft__:' + pk,
                  paneKey: pk,
                  mode: st.mode,
                  seatOverride: st.seatOverride
                });
                if (!disposed && openPaneKey === pk && presetPickerOpen) {
                  renderBanner();
                  renderPresetItems();
                }
              });
            };
            row.addEventListener('click', (e) => {
              e.stopPropagation();
              applyPreset();
            });
            row.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                applyPreset();
              }
            });
            list.appendChild(row);
          });
        };
        panel.appendChild(list);
        menu.appendChild(panel);
        renderBanner();
        renderPresetItems();
      }

      function fetchPresetExtSummary(pk) {
        void callFlowBinding('__agFlowLocalPresetAction', { action: 'catalog' }, 15000).then((res) => {
          if (res && res.ok) {
            presetExtSummary = res;
          } else if (!presetExtSummary) {
            presetExtSummary = { ok: false, sources: [], catalog: [], installedCount: 0, localItems: [] };
          }
          if (!disposed && openPaneKey === pk && presetPickerOpen && presetExtOpen) {
            renderMenuContent(pk);
            repositionMenu(pk);
          }
        });
      }

      function runPresetExtSync(pk, source) {
        if (presetExtBusy) return;
        presetExtBusy = String(source || 'all');
        presetExtStatus = '';
        if (!disposed && openPaneKey === pk && presetPickerOpen && presetExtOpen) {
          renderMenuContent(pk);
          repositionMenu(pk);
        }
        void callFlowBinding('__agFlowLocalPresetAction', { action: 'sync', source: presetExtBusy }, 45000).then((res) => {
          const copy = getCopy();
          presetExtBusy = '';
          presetListCache = null;
          const n = res && Array.isArray(res.synced) ? res.synced.length : 0;
          const f = res && Array.isArray(res.failed) ? res.failed.length : 0;
          if (res && res.summary) presetExtSummary = res.summary;
          if (res && res.ok) {
            presetExtStatusKind = f > 0 ? 'warn' : 'ok';
            presetExtStatus = f > 0
              ? copy.presetExtPartial.replace('{n}', String(n)).replace('{f}', String(f))
              : copy.presetExtDone.replace('{n}', String(n));
          } else {
            presetExtStatusKind = 'err';
            presetExtStatus = n > 0 || f > 0
              ? copy.presetExtPartial.replace('{n}', String(n)).replace('{f}', String(f))
              : copy.presetExtFail;
          }
          if (!disposed && openPaneKey === pk && presetPickerOpen && presetExtOpen) {
            renderMenuContent(pk);
            repositionMenu(pk);
          } else if (!disposed && openPaneKey === pk && presetPickerOpen) {
            fetchPresetsForPicker(pk);
          }
        });
      }

      function renderPresetExtSubView(pk, menu, copy, st) {
        menu.classList.add('is-wide');
        openDropdownKey = '';
        const syncAllBtn = document.createElement('button');
        syncAllBtn.type = 'button';
        syncAllBtn.className = 'ag-flow-sub-action';
        syncAllBtn.setAttribute('data-ag-flow-ext-sync', 'all');
        syncAllBtn.textContent = presetExtBusy ? copy.presetExtSyncing : copy.presetExtSyncAll;
        syncAllBtn.disabled = Boolean(presetExtBusy);
        syncAllBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          runPresetExtSync(pk, 'all');
        });
        menu.appendChild(
          createSubViewHeader(
            copy.presetExtTitle,
            () => {
              presetExtOpen = false;
              presetExtStatus = '';
              presetExtImportOpen = false;
              if (!presetListCache) {
                fetchPresetsForPicker(pk);
                return;
              }
              renderMenuContent(pk);
              repositionMenu(pk);
            },
            syncAllBtn
          )
        );

        const panel = document.createElement('div');
        panel.className = 'ag-flow-ext-panel';

        if (presetExtStatus) {
          const statusEl = document.createElement('div');
          statusEl.className = 'ag-flow-ext-status';
          statusEl.setAttribute('data-kind', presetExtStatusKind || 'ok');
          statusEl.textContent = presetExtStatus;
          panel.appendChild(statusEl);
        }

        if (!presetExtSummary || !presetExtSummary.ok) {
          const loading = document.createElement('div');
          loading.className = 'ag-flow-preset-empty';
          loading.textContent = copy.presetLoading;
          panel.appendChild(loading);
          menu.appendChild(panel);
          return;
        }

        const loc = getLocale();
        const sources = Array.isArray(presetExtSummary.sources) ? presetExtSummary.sources : [];
        sources.forEach((src) => {
          const card = document.createElement('div');
          card.className = 'ag-flow-ext-card';
          const info = document.createElement('div');
          info.className = 'ag-flow-ext-card-info';
          const nameEl = document.createElement('span');
          nameEl.className = 'ag-flow-ext-card-name';
          nameEl.textContent =
            loc === 'en'
              ? src.labelEn || src.repo
              : loc === 'zh-TW'
                ? src.labelZhTw || src.labelZh || src.repo
                : src.labelZh || src.repo;
          const metaEl = document.createElement('span');
          metaEl.className = 'ag-flow-ext-card-meta';
          const installedTxt = String(copy.presetExtInstalled || '{n}/{t}')
            .replace('{n}', String(Number(src.installedCount) || 0))
            .replace('{t}', String(Number(src.totalCount) || 0));
          metaEl.textContent = (src.license || '') + ' · ' + installedTxt;
          info.appendChild(nameEl);
          info.appendChild(metaEl);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ag-flow-sub-action';
          btn.setAttribute('data-ag-flow-ext-sync', String(src.id || ''));
          const isBusy = presetExtBusy === String(src.id || '');
          btn.textContent = isBusy ? copy.presetExtSyncing : copy.presetExtSyncBtn;
          btn.disabled = Boolean(presetExtBusy);
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            runPresetExtSync(pk, src.id);
          });
          card.appendChild(info);
          card.appendChild(btn);
          panel.appendChild(card);
        });

        const importWrap = document.createElement('div');
        importWrap.className = 'ag-flow-ext-import';
        const importToggle = document.createElement('button');
        importToggle.type = 'button';
        importToggle.className = 'ag-flow-ext-import-toggle';
        importToggle.textContent = copy.presetExtImportTitle;
        importToggle.addEventListener('click', (e) => {
          e.stopPropagation();
          presetExtImportOpen = !presetExtImportOpen;
          renderMenuContent(pk);
          repositionMenu(pk);
        });
        importWrap.appendChild(importToggle);
        if (presetExtImportOpen) {
          const nameIn = document.createElement('input');
          nameIn.type = 'text';
          nameIn.id = 'ag-flow-ext-import-name';
          nameIn.className = 'ag-flow-input-sm';
          nameIn.placeholder = copy.presetExtImportNamePh;
          nameIn.addEventListener('click', (e) => e.stopPropagation());
          const bodyTa = document.createElement('textarea');
          bodyTa.id = 'ag-flow-ext-import-body';
          bodyTa.className = 'ag-flow-input-sm ag-flow-ext-import-body';
          bodyTa.placeholder = copy.presetExtImportBodyPh;
          bodyTa.addEventListener('click', (e) => e.stopPropagation());
          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.className = 'ag-flow-btn-sm is-primary';
          saveBtn.textContent = copy.presetExtImportSave;
          saveBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const name = String(nameIn.value || '').trim();
            const content = String(bodyTa.value || '');
            if (!content.trim()) return;
            void callFlowBinding('__agFlowLocalPresetAction', { action: 'save', name, content }, 15000).then((res) => {
              if (!res || !res.ok) return;
              const curCopy = getCopy();
              presetExtImportOpen = false;
              presetListCache = null;
              if (res.summary) presetExtSummary = res.summary;
              presetExtStatusKind = 'ok';
              presetExtStatus = curCopy.presetExtDone.replace('{n}', '1');
              if (!disposed && openPaneKey === pk && presetPickerOpen && presetExtOpen) {
                renderMenuContent(pk);
                repositionMenu(pk);
              }
            });
          });
          importWrap.appendChild(nameIn);
          importWrap.appendChild(bodyTa);
          importWrap.appendChild(saveBtn);
        }
        panel.appendChild(importWrap);

        const localItems = Array.isArray(presetExtSummary.localItems) ? presetExtSummary.localItems : [];
        if (localItems.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ag-flow-preset-empty';
          empty.textContent = copy.presetExtEmpty;
          panel.appendChild(empty);
        } else {
          const list = document.createElement('div');
          list.className = 'ag-flow-ext-list';
          localItems.forEach((it) => {
            const row = document.createElement('div');
            row.className = 'ag-flow-ext-item';
            const main = document.createElement('span');
            main.className = 'ag-flow-ext-item-name';
            main.textContent = String(it.name || it.id || '');
            main.title = String(it.id || '') + ' · ' + String(it.sourceRepo || '') + ' · ' + Number(it.charCount || 0) + ' / 20,000';
            const meta = document.createElement('span');
            meta.className = 'ag-flow-ext-item-meta';
            meta.textContent = formatCompactChars(it.charCount) + ' ' + copy.presetChars;
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'ag-flow-ext-del';
            del.textContent = copy.presetExtDeleteBtn;
            del.addEventListener('click', (e) => {
              e.stopPropagation();
              void callFlowBinding('__agFlowLocalPresetAction', { action: 'delete', id: String(it.id || '') }, 15000).then((res) => {
                if (!res || !res.ok) return;
                presetListCache = null;
                if (res.summary) presetExtSummary = res.summary;
                if (!disposed && openPaneKey === pk && presetPickerOpen && presetExtOpen) {
                  renderMenuContent(pk);
                  repositionMenu(pk);
                }
              });
            });
            row.appendChild(main);
            row.appendChild(meta);
            row.appendChild(del);
            list.appendChild(row);
          });
          panel.appendChild(list);
        }

        const hint = document.createElement('div');
        hint.className = 'ag-flow-ext-hint';
        hint.textContent = copy.presetExtHint;
        panel.appendChild(hint);

        menu.appendChild(panel);
      }

      function renderSeatSubView(pk, menu, copy, st) {
        menu.classList.add('is-wide');
        const libJump = document.createElement('button');
        libJump.type = 'button';
        libJump.className = 'ag-flow-sub-action';
        libJump.innerHTML = '<span>' + copy.presetToggle + '</span>' + CHEVRON_RIGHT_SVG;
        libJump.addEventListener('click', (e) => {
          e.stopPropagation();
          seatEditorOpen = false;
          presetPickerOpen = true;
          presetExtOpen = false;
          if (!presetListCache) {
            fetchPresetsForPicker(pk);
            return;
          }
          renderMenuContent(pk);
          repositionMenu(pk);
        });
        menu.appendChild(
          createSubViewHeader(
            copy.seatToggle,
            () => {
              seatEditorOpen = false;
              clearSeatScanDeb();
              renderMenuContent(pk);
              repositionMenu(pk);
            },
            libJump
          )
        );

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

        ta.addEventListener('click', (e) => e.stopPropagation());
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

        const foot = document.createElement('div');
        foot.className = 'ag-flow-seat-foot';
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
          st.activePresetId = '';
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
            repositionMenu(pk);
          });
        });
        actions.appendChild(btnClear);
        actions.appendChild(btnSave);
        foot.appendChild(count);
        foot.appendChild(actions);
        box.appendChild(ta);
        box.appendChild(warn);
        box.appendChild(foot);
        menu.appendChild(box);
      }

      function getBuiltinPersonaInfo() {
        const bp =
          personaState.builtinPersona && typeof personaState.builtinPersona === 'object'
            ? personaState.builtinPersona
            : null;
        if (bp && bp.name) return bp;
        const loc = getLocale();
        const fallbackName = loc === 'en' ? 'Nyx' : loc === 'zh-TW' ? '夜梟 (Nyx)' : '夜枭 (Nyx)';
        return { id: '__builtin__', name: fallbackName, note: '', content: '', head: '', charCount: 0 };
      }

      function syncPersonaSummary(res) {
        if (!res || !res.ok) return;
        if (Array.isArray(res.items)) personaState.items = res.items;
        if (typeof res.activeId === 'string') personaState.activeId = res.activeId;
        if (typeof res.activeName === 'string') personaState.activeName = res.activeName;
        if (typeof res.personaScope === 'string') personaState.scope = res.personaScope;
        if (typeof res.hasPersona === 'boolean') personaState.hasPersona = res.hasPersona;
        if (typeof res.defaultPersonaEnabled === 'boolean') personaState.defaultEnabled = res.defaultPersonaEnabled;
        if (res.builtinPersona && typeof res.builtinPersona === 'object') {
          personaState.builtinPersona = res.builtinPersona;
        }
        if (res.personaFullChars !== undefined) personaState.personaFullChars = Number(res.personaFullChars) || 0;
      }

      function fetchLocalPersonasForPicker(pk) {
        personaLoading = true;
        renderMenuContent(pk);
        repositionMenu(pk);
        void callFlowBinding('__agFlowPersonaAction', { action: 'list' }).then((res) => {
          personaLoading = false;
          syncPersonaSummary(res);
          if (!disposed && openPaneKey === pk && personaPanelOpen) {
            renderMenuContent(pk);
            repositionMenu(pk);
          }
        });
      }

      function renderPersonaSubView(pk, menu, copy) {
        menu.classList.add('is-wide');
        // 子态 B：新建 / 编辑本地人设表单
        if (personaForm) {
          const form = personaForm;
          menu.appendChild(
            createSubViewHeader(
              form.isNew ? copy.personaNewTitle : copy.personaEditTitle,
              () => {
                personaForm = null;
                renderMenuContent(pk);
                repositionMenu(pk);
              },
              null
            )
          );
          const wrap = document.createElement('div');
          wrap.className = 'ag-flow-persona-form';

          const nameIn = document.createElement('input');
          nameIn.type = 'text';
          nameIn.className = 'ag-flow-input-sm';
          nameIn.placeholder = copy.personaNamePh;
          nameIn.value = form.name || '';
          nameIn.addEventListener('click', (e) => e.stopPropagation());
          nameIn.addEventListener('input', () => {
            form.name = nameIn.value;
          });

          const noteIn = document.createElement('input');
          noteIn.type = 'text';
          noteIn.className = 'ag-flow-input-sm';
          noteIn.placeholder = copy.personaNotePh;
          noteIn.value = form.note || '';
          noteIn.addEventListener('click', (e) => e.stopPropagation());
          noteIn.addEventListener('input', () => {
            form.note = noteIn.value;
          });

          const ta = document.createElement('textarea');
          ta.className = 'ag-flow-persona-ta';
          ta.placeholder = copy.personaBodyPh;
          ta.value = form.content || '';
          ta.addEventListener('click', (e) => e.stopPropagation());

          const errEl = document.createElement('div');
          errEl.className = 'ag-flow-hot-warn';
          errEl.setAttribute('data-level', 'block');

          const count = document.createElement('div');
          count.className = 'ag-flow-seat-count';
          const syncLen = () => {
            const over = ta.value.length > 20000;
            count.textContent = ta.value.length + ' / 20,000' + (over ? ' · ' + copy.presetOver : '');
            count.classList.toggle('ag-flow-preset-over', over);
          };
          syncLen();
          ta.addEventListener('input', () => {
            form.content = ta.value;
            errEl.textContent = '';
            syncLen();
          });

          const doSave = (applyNow) => {
            const cleanName = String(nameIn.value || '').trim();
            const cleanBody = String(ta.value || '');
            if (!cleanName || !cleanBody.trim()) {
              errEl.textContent = copy.personaValidationErr;
              return;
            }
            btnSaveOnly.disabled = true;
            btnSaveApply.disabled = true;
            void callFlowBinding('__agFlowPersonaAction', {
              action: 'save',
              id: form.id || '',
              name: cleanName,
              note: String(noteIn.value || '').trim(),
              content: cleanBody,
              apply: Boolean(applyNow)
            }).then((res) => {
              btnSaveOnly.disabled = false;
              btnSaveApply.disabled = false;
              if (!res || !res.ok) {
                errEl.textContent = String((res && res.error) || copy.personaValidationErr);
                return;
              }
              syncPersonaSummary(res);
              personaForm = null;
              if (!disposed && openPaneKey === pk && personaPanelOpen) {
                renderMenuContent(pk);
                repositionMenu(pk);
              }
            });
          };

          const foot = document.createElement('div');
          foot.className = 'ag-flow-seat-foot';
          const acts = document.createElement('div');
          acts.className = 'ag-flow-seat-actions';
          const btnSaveOnly = document.createElement('button');
          btnSaveOnly.type = 'button';
          btnSaveOnly.className = 'ag-flow-btn-sm';
          btnSaveOnly.textContent = copy.personaSaveOnly;
          btnSaveOnly.addEventListener('click', (e) => {
            e.stopPropagation();
            doSave(false);
          });
          const btnSaveApply = document.createElement('button');
          btnSaveApply.type = 'button';
          btnSaveApply.className = 'ag-flow-btn-sm is-primary';
          btnSaveApply.textContent = copy.personaSaveApply;
          btnSaveApply.addEventListener('click', (e) => {
            e.stopPropagation();
            doSave(true);
          });
          acts.appendChild(btnSaveOnly);
          acts.appendChild(btnSaveApply);
          foot.appendChild(count);
          foot.appendChild(acts);

          wrap.appendChild(nameIn);
          wrap.appendChild(noteIn);
          wrap.appendChild(ta);
          wrap.appendChild(errEl);
          wrap.appendChild(foot);
          menu.appendChild(wrap);
          return;
        }

        // 子态 A：本地人设列表与作用域调整
        const newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.className = 'ag-flow-sub-action';
        newBtn.innerHTML = PLUS_ICON_SVG + '<span>' + copy.personaNewBtn + '</span>';
        newBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          personaForm = { id: '', name: '', note: '', content: '', isNew: true };
          renderMenuContent(pk);
          repositionMenu(pk);
        });
        const subHead = createSubViewHeader(
          copy.personaManageTitle,
          () => {
            personaPanelOpen = false;
            personaForm = null;
            renderMenuContent(pk);
            repositionMenu(pk);
          },
          newBtn
        );
        subHead.title = copy.personaLocalHint;
        menu.appendChild(subHead);

        const panel = document.createElement('div');
        panel.className = 'ag-flow-persona-panel';

        // 全局人设作用域分段
        const scopeBar = document.createElement('div');
        scopeBar.className = 'ag-flow-persona-scope-bar';
        const scopeLbl = document.createElement('span');
        scopeLbl.className = 'ag-flow-persona-lbl';
        scopeLbl.textContent = copy.personaScopeLbl;
        const scopeSeg = document.createElement('div');
        scopeSeg.className = 'ag-flow-persona-seg';
        [
          ['writing-only', copy.personaScopeWriting],
          ['always', copy.personaScopeAlways],
          ['off', copy.personaScopeOff]
        ].forEach(([val, lbl]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ag-flow-persona-btn';
          b.setAttribute('data-persona-scope', val);
          b.setAttribute('aria-pressed', personaState.scope === val ? 'true' : 'false');
          b.textContent = lbl;
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            if (personaState.scope === val) return;
            personaState.scope = val;
            scopeSeg.querySelectorAll('.ag-flow-persona-btn').forEach((el) => {
              el.setAttribute('aria-pressed', el.getAttribute('data-persona-scope') === val ? 'true' : 'false');
            });
            void callFlowBinding('__agFlowPersonaAction', { action: 'setScope', scope: val }).then((res) => {
              syncPersonaSummary(res);
            });
          });
          scopeSeg.appendChild(b);
        });
        scopeBar.appendChild(scopeLbl);
        scopeBar.appendChild(scopeSeg);
        panel.appendChild(scopeBar);

        const list = document.createElement('div');
        list.className = 'ag-flow-persona-list';

        if (personaLoading) {
          const loading = document.createElement('div');
          loading.className = 'ag-flow-preset-empty';
          loading.textContent = copy.personaLoading;
          list.appendChild(loading);
          panel.appendChild(list);
          menu.appendChild(panel);
          return;
        }

        // 首项：内置默认人设（夜枭 / Nyx），允许一键替换或关闭
        const builtinInfo = getBuiltinPersonaInfo();
        const hasCustomPersona = Boolean(personaState.activeId || personaState.hasPersona);
        const builtinActive = personaState.defaultEnabled !== false && !hasCustomPersona;
        const builtinRow = document.createElement('div');
        builtinRow.className = 'ag-flow-persona-card' + (builtinActive ? ' is-applied' : '');
        const builtinMain = document.createElement('button');
        builtinMain.type = 'button';
        builtinMain.className = 'ag-flow-persona-card-main';
        builtinMain.title =
          String(builtinInfo.name || '') +
          (builtinInfo.note ? ' · ' + builtinInfo.note : '') +
          (Number(builtinInfo.charCount) > 0 ? ' · ' + Number(builtinInfo.charCount) + ' / 20,000' : '');
        const builtinTitle = document.createElement('span');
        builtinTitle.className = 'ag-flow-preset-id';
        builtinTitle.textContent = String(builtinInfo.name || '');
        const builtinTag = document.createElement('span');
        builtinTag.className = 'ag-flow-persona-size';
        builtinTag.textContent = copy.personaBuiltinBadge;
        builtinMain.appendChild(builtinTitle);
        builtinMain.appendChild(builtinTag);
        if (builtinActive) {
          const chk = document.createElement('span');
          chk.className = 'ag-flow-item-check-wrap';
          chk.innerHTML = CHECK_ICON_SVG;
          builtinMain.appendChild(chk);
        }
        builtinMain.addEventListener('click', (e) => {
          e.stopPropagation();
          void callFlowBinding('__agFlowPersonaAction', { action: 'apply', id: '__builtin__' }).then((res) => {
            syncPersonaSummary(res);
            if (!disposed && openPaneKey === pk && personaPanelOpen) {
              renderMenuContent(pk);
              repositionMenu(pk);
            }
          });
        });
        const builtinOps = document.createElement('div');
        builtinOps.className = 'ag-flow-persona-card-ops';
        const cloneBtn = document.createElement('button');
        cloneBtn.type = 'button';
        cloneBtn.className = 'ag-flow-icon-op';
        cloneBtn.id = 'ag-flow-persona-clone-builtin';
        cloneBtn.setAttribute('data-ag-flow-clone-builtin', '1');
        cloneBtn.title = copy.personaCloneReplaceTip;
        cloneBtn.setAttribute('aria-label', copy.personaCloneReplaceTip);
        cloneBtn.innerHTML = EDIT_ICON_SVG;
        cloneBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const info = getBuiltinPersonaInfo();
          personaForm = {
            id: '',
            name: String(info.name || ''),
            note: '',
            content: String(info.content || ''),
            isNew: true
          };
          if (!disposed && openPaneKey === pk && personaPanelOpen) {
            renderMenuContent(pk);
            repositionMenu(pk);
          }
        });
        builtinOps.appendChild(cloneBtn);
        builtinRow.appendChild(builtinMain);
        builtinRow.appendChild(builtinOps);
        list.appendChild(builtinRow);

        // 次项：不使用人设（纯中性）
        const noneActive = personaState.defaultEnabled === false && !hasCustomPersona;
        const noneRow = document.createElement('div');
        noneRow.className = 'ag-flow-persona-card' + (noneActive ? ' is-applied' : '');
        const noneMain = document.createElement('button');
        noneMain.type = 'button';
        noneMain.className = 'ag-flow-persona-card-main';
        const noneTitle = document.createElement('span');
        noneTitle.className = 'ag-flow-preset-id';
        noneTitle.textContent = copy.personaDisabledTitle;
        noneMain.appendChild(noneTitle);
        if (noneActive) {
          const chk = document.createElement('span');
          chk.className = 'ag-flow-item-check-wrap';
          chk.innerHTML = CHECK_ICON_SVG;
          noneMain.appendChild(chk);
        }
        noneMain.addEventListener('click', (e) => {
          e.stopPropagation();
          void callFlowBinding('__agFlowPersonaAction', { action: 'apply', id: '__none__' }).then((res) => {
            syncPersonaSummary(res);
            if (!disposed && openPaneKey === pk && personaPanelOpen) {
              renderMenuContent(pk);
              repositionMenu(pk);
            }
          });
        });
        noneRow.appendChild(noneMain);
        list.appendChild(noneRow);

        const items = Array.isArray(personaState.items) ? personaState.items : [];
        if (items.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ag-flow-preset-empty';
          empty.textContent = copy.personaEmptyHint;
          list.appendChild(empty);
        } else {
          items.forEach((it) => {
            const isApplied = Boolean(personaState.activeId && personaState.activeId === it.id);
            const card = document.createElement('div');
            card.className = 'ag-flow-persona-card' + (isApplied ? ' is-applied' : '');

            const mainBtn = document.createElement('button');
            mainBtn.type = 'button';
            mainBtn.className = 'ag-flow-persona-card-main';
            mainBtn.title =
              String(it.name || it.id) +
              (it.note ? ' · ' + it.note : '') +
              ' · ' +
              String(it.charCount || 0) +
              ' / 20,000' +
              (it.file ? ' (' + it.file + ')' : '');

            const titleEl = document.createElement('span');
            titleEl.className = 'ag-flow-preset-id';
            titleEl.textContent = String(it.name || it.id || '');
            const sizeEl = document.createElement('span');
            sizeEl.className = 'ag-flow-persona-size';
            sizeEl.textContent = formatCompactChars(it.charCount);
            mainBtn.appendChild(titleEl);
            mainBtn.appendChild(sizeEl);
            if (isApplied) {
              const chk = document.createElement('span');
              chk.className = 'ag-flow-item-check-wrap';
              chk.innerHTML = CHECK_ICON_SVG;
              mainBtn.appendChild(chk);
            }
            mainBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              void callFlowBinding('__agFlowPersonaAction', { action: 'apply', id: String(it.id || '') }).then((res) => {
                syncPersonaSummary(res);
                if (!disposed && openPaneKey === pk && personaPanelOpen) {
                  renderMenuContent(pk);
                  repositionMenu(pk);
                }
              });
            });

            const ops = document.createElement('div');
            ops.className = 'ag-flow-persona-card-ops';
            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'ag-flow-icon-op';
            editBtn.title = copy.presetEditBtn;
            editBtn.setAttribute('aria-label', copy.presetEditBtn);
            editBtn.innerHTML = EDIT_ICON_SVG;
            editBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              void callFlowBinding('__agFlowPersonaAction', { action: 'read', id: String(it.id || '') }).then((res) => {
                if (!res || !res.ok) return;
                personaForm = {
                  id: String(res.id || ''),
                  name: String(res.name || ''),
                  note: String(res.note || ''),
                  content: String(res.content || ''),
                  isNew: false
                };
                if (!disposed && openPaneKey === pk && personaPanelOpen) {
                  renderMenuContent(pk);
                  repositionMenu(pk);
                }
              });
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'ag-flow-icon-op is-danger';
            delBtn.title = copy.personaDeleteBtn;
            delBtn.setAttribute('aria-label', copy.personaDeleteBtn);
            delBtn.innerHTML = TRASH_ICON_SVG;
            let armTimer = null;
            delBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              if (delBtn.getAttribute('data-armed') !== '1') {
                delBtn.setAttribute('data-armed', '1');
                delBtn.textContent = copy.personaDeleteConfirm;
                if (armTimer) clearTimeout(armTimer);
                armTimer = setTimeout(() => {
                  delBtn.removeAttribute('data-armed');
                  delBtn.innerHTML = TRASH_ICON_SVG;
                }, 3000);
                return;
              }
              if (armTimer) clearTimeout(armTimer);
              void callFlowBinding('__agFlowPersonaAction', { action: 'delete', id: String(it.id || '') }).then((res) => {
                syncPersonaSummary(res);
                if (!disposed && openPaneKey === pk && personaPanelOpen) {
                  renderMenuContent(pk);
                  repositionMenu(pk);
                }
              });
            });

            ops.appendChild(editBtn);
            ops.appendChild(delBtn);
            card.appendChild(mainBtn);
            card.appendChild(ops);
            list.appendChild(card);
          });
        }

        panel.appendChild(list);
        menu.appendChild(panel);
      }

      function renderMenuContent(pk) {
        const menu = ensureMenuEl();
        const copy = getCopy();
        const st = paneData[pk];
        menu.innerHTML = '';

        // 二级视图互斥切换：人设调整 / 预设库 / 会话指令各自独立展开，避免堆叠顶出视口。
        if (personaPanelOpen) {
          renderPersonaSubView(pk, menu, copy);
          return;
        }
        if (presetPickerOpen) {
          if (presetExtOpen) {
            renderPresetExtSubView(pk, menu, copy, st);
          } else {
            renderPresetSubView(pk, menu, copy, st);
          }
          return;
        }
        if (seatEditorOpen) {
          renderSeatSubView(pk, menu, copy, st);
          return;
        }
        menu.classList.remove('is-wide');

        const head = document.createElement('div');
        head.className = 'ag-flow-menu-head';
        const scopeSpan = document.createElement('span');
        scopeSpan.textContent = st.isDraft ? copy.scopeDraft : copy.scopeSession;
        head.appendChild(scopeSpan);
        const outcome = classifyOutcomeLevel(st.runtime && st.runtime.lastVerdict);
        if (!proxyInfo.running || (asarInfo.found && !asarInfo.patched)) {
          const warnBadge = document.createElement('span');
          warnBadge.className = 'ag-flow-menu-badge-warn';
          warnBadge.textContent = !proxyInfo.running ? copy.proxyOff : copy.asarUnpatched;
          head.appendChild(warnBadge);
        } else if (asarInfo.needsRestart) {
          const rstBadge = document.createElement('span');
          rstBadge.className = 'ag-flow-menu-badge-warn';
          rstBadge.textContent = copy.needRestartBadge;
          head.appendChild(rstBadge);
        } else if (outcome === 'fail' || outcome === 'warn') {
          const outBadge = document.createElement('span');
          outBadge.className = outcome === 'fail' ? 'ag-flow-menu-badge-fail' : 'ag-flow-menu-badge-warn';
          outBadge.textContent = outcome === 'fail' ? copy.warnLastFail : copy.warnLastWarn;
          const tip = st.runtime && st.runtime.lastDetail ? String(st.runtime.lastDetail) : '';
          if (tip) outBadge.title = tip;
          head.appendChild(outBadge);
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
          iconCol.innerHTML = getModeIconSvg(m.id, 15);

          const body = document.createElement('div');
          body.className = 'ag-flow-item-body';
          const t = document.createElement('div');
          t.className = 'ag-flow-item-title';
          t.textContent = m.title;
          body.appendChild(t);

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

        const sep2 = document.createElement('div');
        sep2.className = 'ag-flow-menu-sep';
        menu.appendChild(sep2);

        const footer = document.createElement('div');
        footer.className = 'ag-flow-footer-links';

        const btnPersona = document.createElement('button');
        btnPersona.type = 'button';
        btnPersona.className = 'ag-flow-link-btn';
        btnPersona.setAttribute('data-ag-flow-entry', 'persona');
        const personaMeta = personaState.activeName
          ? personaState.activeName
          : personaState.activeId
            ? personaState.activeId
            : personaState.hasPersona
              ? copy.personaCustomActive
              : personaState.defaultEnabled !== false
                ? copy.personaDefaultMetaPrefix + getBuiltinPersonaInfo().name
                : copy.personaDisabledTag;
        btnPersona.innerHTML =
          PERSONA_ICON_SVG +
          '<span class="ag-flow-link-text">' +
          copy.personaEntry +
          '</span>' +
          '<span class="ag-flow-link-meta">' +
          personaMeta +
          '</span>' +
          '<span class="ag-flow-link-arrow">' +
          CHEVRON_RIGHT_SVG +
          '</span>';
        btnPersona.addEventListener('click', (e) => {
          e.stopPropagation();
          personaPanelOpen = true;
          personaForm = null;
          seatEditorOpen = false;
          presetPickerOpen = false;
          presetExtOpen = false;
          fetchLocalPersonasForPicker(pk);
        });

        const btnSeat = document.createElement('button');
        btnSeat.type = 'button';
        btnSeat.className = 'ag-flow-link-btn';
        btnSeat.setAttribute('data-ag-flow-entry', 'seat');
        const seatMeta = st.seatOverride ? String(st.seatOverride.length) + ' ' + copy.presetChars : '';
        btnSeat.innerHTML =
          NOTE_ICON_SVG +
          '<span class="ag-flow-link-text">' +
          copy.seatToggle +
          '</span>' +
          (seatMeta ? '<span class="ag-flow-link-meta">' + seatMeta + '</span>' : '') +
          '<span class="ag-flow-link-arrow">' +
          CHEVRON_RIGHT_SVG +
          '</span>';
        btnSeat.addEventListener('click', (e) => {
          e.stopPropagation();
          seatEditorOpen = true;
          presetPickerOpen = false;
          presetExtOpen = false;
          personaPanelOpen = false;
          renderMenuContent(pk);
          repositionMenu(pk);
        });

        const btnPreset = document.createElement('button');
        btnPreset.type = 'button';
        btnPreset.className = 'ag-flow-link-btn';
        btnPreset.setAttribute('data-ag-flow-entry', 'presets');
        const presetMeta =
          presetListCache && Array.isArray(presetListCache.items)
            ? String(presetListCache.items.length) + ' ' + copy.presetCountUnit
            : '';
        btnPreset.innerHTML =
          PRESET_ICON_SVG +
          '<span class="ag-flow-link-text">' +
          copy.presetToggle +
          '</span>' +
          (presetMeta ? '<span class="ag-flow-link-meta">' + presetMeta + '</span>' : '') +
          '<span class="ag-flow-link-arrow">' +
          CHEVRON_RIGHT_SVG +
          '</span>';
        btnPreset.addEventListener('click', (e) => {
          e.stopPropagation();
          presetPickerOpen = true;
          presetExtOpen = false;
          seatEditorOpen = false;
          personaPanelOpen = false;
          if (!presetListCache) {
            fetchPresetsForPicker(pk);
            return;
          }
          renderMenuContent(pk);
          repositionMenu(pk);
        });

        footer.appendChild(btnPersona);
        footer.appendChild(btnSeat);
        footer.appendChild(btnPreset);
        menu.appendChild(footer);

        if (
          liveDiag &&
          (Number(liveDiag.injectedChars || 0) > 0 ||
            (Array.isArray(liveDiag.autoPresets) && liveDiag.autoPresets.length > 0))
        ) {
          const diagLine = document.createElement('div');
          diagLine.className = 'ag-flow-live-diag';
          const presetIds = Array.isArray(liveDiag.autoPresets) ? liveDiag.autoPresets.filter(Boolean) : [];
          const sanitizedCount = Number(liveDiag.sanitizedCount || 0);
          const diagText = [
            copy.liveInjectPrefix +
              ' ' +
              formatCompactChars(liveDiag.injectedChars) +
              (getLocale() === 'en' ? ' ' : '') +
              copy.presetChars,
            presetIds.length > 0 ? presetIds.join(', ') : '',
            liveDiag.personaSource && liveDiag.personaSource !== 'none'
              ? String(liveDiag.personaName || liveDiag.personaSource)
              : '',
            sanitizedCount > 0 ? String(sanitizedCount) + ' ' + copy.liveSanitizedUnit : ''
          ]
            .filter(Boolean)
            .join(' · ');
          diagLine.textContent = diagText;
          diagLine.title = diagText;
          menu.appendChild(diagLine);
        }
      }

      function applyFlowStateResponse(pk, res) {
        if (!res || !res.ok) return;
        lastSuccessfulSyncAt = Date.now();
        if (res.proxy) proxyInfo = res.proxy;
        if (res.asar) asarInfo = res.asar;
        if (res.modeDefaultPresets && typeof res.modeDefaultPresets === 'object') {
          modeDefaultPresets = Object.assign({}, res.modeDefaultPresets);
        }
        if ('liveDiag' in res) {
          liveDiag = res.liveDiag && typeof res.liveDiag === 'object' ? res.liveDiag : null;
        }
        if (res.persona && typeof res.persona === 'object') {
          if (typeof res.persona.scope === 'string') personaState.scope = res.persona.scope;
          if (typeof res.persona.activeId === 'string') personaState.activeId = res.persona.activeId;
          if (typeof res.persona.activeName === 'string') personaState.activeName = res.persona.activeName;
          if (typeof res.persona.defaultPersonaEnabled === 'boolean') {
            personaState.defaultEnabled = res.persona.defaultPersonaEnabled;
          }
          if (res.persona.builtinPersona && typeof res.persona.builtinPersona === 'object') {
            personaState.builtinPersona = res.persona.builtinPersona;
          }
          if (typeof res.persona.hasPersona === 'boolean') personaState.hasPersona = res.persona.hasPersona;
          if (res.persona.personaFullChars !== undefined) personaState.personaFullChars = Number(res.persona.personaFullChars) || 0;
        }
        const st = paneData[pk];
        if (res.session) {
          st.mode = res.session.mode || st.mode;
          if (!res.session.seatOverride) st.activePresetId = '';
          st.seatOverride = res.session.seatOverride || '';
          st.runtime = res.session.runtime || st.runtime;
          // 三态必须原样落位：null 是「跟随全局」，不能被当成 false。
          st.personaEnabled =
            res.session.personaEnabled === true ? true : res.session.personaEnabled === false ? false : null;
        }
        updateTriggerVisual(pk);
        publishFlowStatusCache();
        if (openPaneKey === pk && !seatEditorOpen && !presetPickerOpen && !personaPanelOpen && !presetExtOpen) renderMenuContent(pk);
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
            'ag-flow-mode-trigger flex cursor-pointer items-center h-7 gap-1 rounded-full pl-1.5 pr-1.5 text-sm text-secondary-foreground select-none outline-none hover:bg-secondary transition-colors shrink-0 whitespace-nowrap';
          btn.setAttribute('data-agi18n-ignore', 'true');
          btn.setAttribute('aria-haspopup', 'menu');
          btn.setAttribute('aria-expanded', 'false');
          btn.innerHTML =
            '<span class="ag-flow-icon-wrap" data-mode=""></span><span class="ag-flow-label"></span><span class="ag-flow-chevron">' +
            CHEVRON_DOWN_SVG +
            '</span>';
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (openPaneKey === pk) {
              closeMenu();
              return;
            }
            openPaneKey = pk;
            seatEditorOpen = false;
            presetPickerOpen = false;
            personaPanelOpen = false;
            presetExtOpen = false;
            personaForm = null;
            const menu = ensureMenuEl();
            renderMenuContent(pk);
            menu.setAttribute('data-open', '1');
            repositionMenu(pk);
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
        if (e.key !== 'Escape' || !openPaneKey) return;
        if (openDropdownKey) {
          openDropdownKey = '';
          const menu = document.getElementById('ag-flow-mode-menu');
          if (menu) {
            menu.querySelectorAll('.ag-flow-preset-filter[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
            menu.querySelectorAll('.ag-flow-dd-menu[data-open="1"]').forEach((p) => p.setAttribute('data-open', '0'));
          }
          return;
        }
        closeMenu();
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
