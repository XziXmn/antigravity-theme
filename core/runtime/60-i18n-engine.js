/**
 * Part 60: Multi-Variant Chinese DOM Localization Engine
 * Combines WeakMap-backed safe text/attribute replacement with:
 * - zh-CN (Modern Simplified Chinese), zh-SG (Simplified Chinese + English tech terms),
 *   zh-TW (Traditional Chinese), and en (instant native restoration)
 * - Fine-grained chat body & code isolation (adapted from antigravity-zh-launcher)
 * - Dynamic greetings, file-action verbs, quota/AI-credits banners, tooltips & aria labels
 */
  if (window.__ag_i18n_observer) {
    try {
      window.__ag_i18n_observer.disconnect();
    } catch (e) {}
    window.__ag_i18n_observer = null;
  }
  if (window.__ag_doc_lang_observer) {
    try {
      window.__ag_doc_lang_observer.disconnect();
    } catch (e) {}
    window.__ag_doc_lang_observer = null;
  }

  const hostZhAtBoot = typeof isHostNativeZhLocale === 'function' ? isHostNativeZhLocale() : false;
  window.__ag_host_i18n_active = hostZhAtBoot;
  window.__ag_apply_i18n_yield = null;

  const ACTIVE_LOCALE = typeof I18N_LOCALE === 'string' && I18N_LOCALE ? I18N_LOCALE : 'zh-CN';
  const I18N_ACTIVE = Boolean(MODULES.i18n && ACTIVE_LOCALE !== 'en');

  const DICT = Object.assign(Object.create(null), I18N_ACTIVE ? boot.i18nDict || {} : {});
  const LOWER_DICT = Object.create(null);
  for (const k in DICT) {
    const v = DICT[k];
    if (typeof v !== 'string' || !v || v === k) continue;
    if (!/\s/.test(k)) continue;
    const low = k.toLowerCase();
    if (LOWER_DICT[low] === undefined) {
      LOWER_DICT[low] = v;
    }
  }
  window.__ag_i18n_dict = DICT;
  window.__ag_i18n_locale = ACTIVE_LOCALE;

  let scanBodyFn = null;
  let i18nInitialScanDone = false;
  const I18N_OBS_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'aria-label', 'placeholder', 'data-tooltip-content']
  };

  // 页面补丁可能替换 Array.prototype.map；热路径兜底把原生实现还原回去
  const restoreNativeArrayMap = () => {
    if (window.__ag_orig_array_map && Array.prototype.map !== window.__ag_orig_array_map) {
      try {
        Object.defineProperty(Array.prototype, 'map', {
          value: window.__ag_orig_array_map,
          writable: true,
          configurable: true,
          enumerable: false
        });
      } catch (e) {}
    }
  };

  if (I18N_ACTIVE) {
    const IS_TW = ACTIVE_LOCALE === 'zh-TW';
    const IS_SG = ACTIVE_LOCALE === 'zh-SG';

    const L = IS_TW
      ? {
          unitSec: '秒',
          unitMin: '分鐘',
          unitHour: '小時',
          unitDay: '天',
          unitWeek: '週',
          unitMonth: '個月',
          unitYear: '年',
          lessThan1m: '不到 1 分鐘',
          ago: '前',
          pctLeft: ' 剩餘',
          ctxWindowFree: '剩餘',
          ctxWindowPctUsed: ' 已用',
          ariaContextWindowFull: (p) => '上下文視窗已用 ' + p + '%',
          ariaContextWindowCompacted: (p) => '上下文視窗約已用 ' + p + '%（自上次回覆後已壓縮）',
          ariaContextPctUsed: (p) => '上下文視窗已使用 ' + p + '%',
          limitSuffix: '限額',
          resetsAfter: '後重設',
          namedPeriod: { weekly: '每週', daily: '每日', monthly: '每月' },
          updatesCount: ' 則進度更新',
          filesChanged: ' 個檔案變更',
          toolsCount: ' 個工具',
          toolsSignIn: ' 個工具 · 登入以啟用更多',
          noConnectorsMatch: (query) => '沒有符合「' + query + '」的連接器',
          importChromeCookies: (count) => '從 Chrome 匯入 Cookie（' + count + '）',
          clearingCookiesFor: (site) => '正在清除 ' + site + ' 的 Cookie 與網站資料',
          couldntDeleteCookiesFor: (site) => '無法刪除 ' + site + ' 的 Cookie',
          demotedCount: ' 項已降級',
          excludedCount: ' 項已排除',
          toolsExcluded: ' 個工具已排除',
          activeConvs: ' 個進行中的對話',
          projectsCount: ' 個專案',
          callsMb: ' 次通話 · ',
          seeAll: '檢視全部',
          showBreakdowns: '顯示明細',
          showMoreSubagents: (n) => '顯示另外 ' + n + ' 個子代理',
          searchGoogle: (q) => '使用 Google 搜尋「' + q + '」',
          permDelete: (target, cnt) => '永久刪除 ' + target + ' 及 ' + cnt + ' 個進行中的對話。',
          workedForUpdates: (dur, cnt) => '已執行 ' + dur + ' · ' + cnt + ' 則更新',
          workedFor: (dur) => '已執行 ' + dur,
          thoughtFor: (dur) => '已思考 ' + dur,
          thinkingFor: (dur) => '正在思考 ' + dur,
          runningFor: (dur) => '已執行 ' + dur,
          runningCmd: (cmd) => '正在執行 ' + cmd,
          zipping: (folder) => '正在壓縮 ' + folder + '…',
          deletedRec: (n, mb) => '已刪除 ' + n + ' 筆錄音 (' + mb + ')',
          deleteRecConfirm: (n, mb) => '這將從你的裝置中刪除 ' + n + ' 筆通話錄音（' + mb + '），此操作無法復原。',
          updatedAt: '更新於 ',
          yourPlan: '目前方案：',
          availCredits: '可用 AI 點數：',
          startedFrom: (q) => '發起自「' + q + '」',
          startedDuring: (q) => '發起於「' + q + '」期間',
          exitCode: '結束碼 ',
          thisModel: '此模型',
          quotaResetSwitch: (mod, dt) => (mod === '此模型' ? '此模型' : mod + ' ') + '的配額將於 ' + dt + ' 重設。請切換至其他可用模型繼續。',
          quotaReachedSwitch: (mod) => (mod === '此模型' ? '此模型' : mod + ' ') + '的配額已用盡。請切換至其他可用模型繼續。',
          quotaNeedCredits: (need, mod) =>
            '傳送訊息需要' + need + 'AI 點數。若要立即繼續使用' + (mod === '此模型' ? '此模型' : ' ' + mod) + '，請購買更多 AI 點數。',
          quotaAtLeast: (n) => '至少 ' + n + ' ',
          quotaMore: '更多 ',
          quotaBaselineRefresh: (dt) => '目前方案的基礎配額將於 ' + dt + ' 重新整理。',
          quotaEnableOverages: (mod) => '若要立即繼續使用' + (mod === '此模型' ? '此模型' : ' ' + mod) + '，請開啟 AI 點數超額抵扣。',
          quotaUpgradePlan: (higher, tier, highest) =>
            '你可以升級至' + (higher ? '更高的 ' : '') + 'Google AI ' + tier + ' 方案以獲得' + (highest ? '最高速率配額' : '更高的速率限制') + '。',
          usedLimit: (deg, type, timeStr) => '你已消耗' + deg + type + '額度，將於 ' + timeStr + ' 後完全重設。',
          notUsedLimit: (type) => '你尚未消耗任何' + type + '額度。',
          degreeMap: { some: '部分', all: '全部', most: '大部分' },
          limitTypeMap: { weekly: '每週', '5-hour': '5 小時', 'five-hour': '5 小時', daily: '每日' },
          ariaModelCur: '模型，目前：',
          ariaSelectModel: '選擇模型',
          ariaPermCur: '權限模式，目前：',
          ariaPermFixed: '權限模式：',
          ariaCantChangeMid: '對話進行中無法變更',
          ariaTurnOf: (a, b) => '第 ' + a + ' / ' + b + ' 輪對話',
          ariaTurnBy: (n, isUser) => '第 ' + n + ' 輪對話（' + (isUser ? '使用者' : '代理') + '）',
          ariaLoadOlderShow: (a, b) => '載入更早的訊息（目前顯示 ' + a + ' / ' + b + '）',
          ariaLoadOlderTurns: (n) => '載入更早的 ' + n + ' 輪對話',
          ariaBranchCur: '分支，目前：',
          ariaSelectBranch: '選擇分支',
          ariaProjCur: '選擇專案，目前：',
          ariaNoProject: '未關聯專案',
          ariaLocCur: '代理執行位置，目前：',
          ariaThisComputer: '本機',
          ariaCloud: '雲端',
          ariaRemote: '遠端',
          ariaVersion: '版本 ',
          ctxGroupRepo: '倉庫',
          surfaceProject: (surface, branch) => (surface === 'Cloud' ? '雲端' : '遠端') + '專案 (' + branch + ')',
          signInSurface: (name, surface) => '登入 ' + name + '（' + (surface === 'Cloud' ? '雲端' : '遠端') + '）',
          noServerPort: (port, surface) =>
            (surface === 'Cloud' ? '雲端' : '遠端') +
            '工作區內的 ' +
            port +
            ' 埠目前沒有服務在監聽。請先啟動服務（或讓代理啟動），然後重試。',
          ctxPlanDialog: '訂閱方案',
          ctxGlobalDefault: '全域預設',
          ctxPermDefault: '預設',
          ctxViewBtn: '檢視',
          ctxTypeVerb: '輸入',
          ctxSlashActions: '快捷指令 (/)',
          ctxMachineHost: '執行主機',
          ctxBlockedRestricted: '已受限',
          ctxWhenWorking: '，適用於',
          ctxInProject: '目前專案',
          ctxInWorkspace: '目前工作區',
          ctxManage: '管理',
          ctxMentionAgents: '代理',
          ctxMentionPeople: '成員',
          ctxFinishSignIn: '請在瀏覽器中完成',
          ctxInYourBrowser: '的登入。',
          ephemeralClause: {
            explored: '已探索',
            'explored file': '已探索檔案',
            'explored files': '已探索檔案',
            'explored artifact': '已探索產物',
            'explored artifacts': '已探索產物',
            'explored file and artifact': '已探索檔案與產物',
            'explored files and artifact': '已探索檔案與產物',
            'explored file and artifacts': '已探索檔案與產物',
            'explored files and artifacts': '已探索檔案與產物',
            'ran command': '已執行指令',
            'ran commands': '已執行指令',
            edited: '已編輯',
            'edited file': '已編輯檔案',
            'edited files': '已編輯檔案',
            'edited artifact': '已編輯產物',
            'edited artifacts': '已編輯產物',
            'edited file and artifact': '已編輯檔案與產物',
            'edited files and artifact': '已編輯檔案與產物',
            'edited file and artifacts': '已編輯檔案與產物',
            'edited files and artifacts': '已編輯檔案與產物'
          },
          ephemeralCountVerb: { explored: '已探索', edited: '已編輯', ran: '已執行' },
          ephemeralCountNoun: {
            file: '個檔案',
            files: '個檔案',
            artifact: '個產物',
            artifacts: '個產物',
            command: '條指令',
            commands: '條指令'
          },
          ephemeralActiveVerb: { Editing: '正在編輯', Reading: '正在讀取', Listing: '正在列出', Searching: '正在搜尋' },
          ephemeralActiveNoun: {
            file: '檔案',
            files: '檔案',
            artifact: '產物',
            artifacts: '產物',
            'file and artifact': '檔案與產物',
            'files and artifact': '檔案與產物',
            'file and artifacts': '檔案與產物',
            'files and artifacts': '檔案與產物'
          },
          fileActionVerb: {
            analyzed: '已分析',
            analyzing: '正在分析',
            editing: '正在編輯',
            edited: '已編輯',
            creating: '正在建立',
            created: '已建立',
            updating: '正在更新',
            updated: '已更新',
            deleting: '正在刪除',
            deleted: '已刪除',
            reading: '正在讀取',
            writing: '正在寫入',
            wrote: '已寫入',
            listing: '正在列出',
            listed: '已列出',
            checking: '正在檢查',
            checked: '已檢查',
            viewing: '正在檢視',
            viewed: '已檢視',
            exploring: '正在探索',
            invoking: '正在呼叫',
            invoked: '已呼叫',
            starting: '正在啟動',
            started: '已啟動',
            running: '正在執行'
          },
          greetings: [
            (n) => '嗨 ' + n + '，今天要完成什麼工作？',
            (n) => '嗨 ' + n + '，今天要建置什麼？',
            () => '嗨，今天要建置什麼？',
            () => '歡迎回來，從哪裡繼續？',
            (n) => '歡迎回來，' + n + '。從哪裡繼續？',
            () => '很高興再次見到你，接下來要做什麼？',
            (n) => '很高興再次見到你，' + n + '。接下來要做什麼？'
          ],
          dynInstall: (x) => '安裝 ' + x,
          dynDetailsFor: (x) => x + ' 詳情',
          dynMoreActionsFor: (x) => x + ' 的更多操作',
          dynFixWithAgent: (x) => '使用代理修復：' + x,
          dynSeeMoreIn: (x) => '在 ' + x + ' 中查看更多',
          dynPluginsIn: (x) => x + ' 中的外掛',
          dynFilterSkills: (x) => '篩選技能與規則：' + x,
          dynSeeNMore: (n) => '檢視另外 ' + n + ' 項',
          dynSeeNMoreSkills: (n) => '檢視另外 ' + n + ' 項技能與規則',
          dynShowNMore: (n) => '顯示另外 ' + n + ' 項',
          changesTakeEffectRelaunch: (app) => '重新啟動 ' + app + ' 後生效。',
          failedToRelaunch: (app) => '重新啟動 ' + app + ' 失敗，請手動重新啟動。',
          savedApiKeyEndingIn: (tail) => '已儲存末碼為 ' + tail + ' 的 Gemini API 金鑰',
          saveRuleAlwaysAllow: (target) => '儲存規則以一律允許 ' + target + '？',
          permActions: {
            read: '讀取',
            write: '寫入',
            run: '執行',
            'run (unsandboxed)': '於沙箱外執行',
            use: '使用',
            'download from': '下載自',
            access: '存取',
            'grant administrator access for': '授予系統管理員權限以執行'
          },
          requestingPermTo: (act, target) => '要求權限：' + act + (target ? ' ' + target : ''),
          fromWorkflow: (name) => '來自工作流程：' + name,
          yourSurfaceSetting: (name) => '你的' + name + '設定',
          bankedResetRedeemed: (a, b) => '已兌換 ' + a + '！' + b + ' 額度已恢復至 100%。',
          bankedResetExpires: (label, date, left) => label + ' · ' + date + ' 到期（剩餘 ' + left + '）',
          bankedResetsCount: (n) => n + ' 張額度重設券',
          bankedResetAvailable: '張可用',
          updateAppOnHost: (host) => '在 ' + host + ' 上更新 Antigravity',
          skipCount: (n) => '略過 (' + n + ')',
          showAllCount: (n) => '顯示全部 (' + n + ')',
          permSplit: {
            allowDownloadsRunPrefix: '是，本次允許下載自 ',
            allowDownloadsConvPrefix: '是，在此對話中允許下載自 ',
            alwaysAllowDownloadsPrefix: '是，一律允許下載自 ',
            allowConvPrefix: '是，在此對話中允許 ',
            alwaysAllowPrefix: '是，一律允許 ',
            andAlwaysAllowConvPrefix: '是，且在此對話中一律允許「',
            andAlwaysAllowPrefix: '是，且一律允許「',
            saveRuleConvPrefix: '是，在此對話中儲存規則：「',
            saveRuleGlobalPrefix: '是，全域儲存規則：「',
            quoteConvSuffix: '」',
            quoteGlobalSuffix: '」',
            quoteEndSuffix: '」',
            forThisRunSuffix: '',
            inThisConvSuffix: ''
          },
          stepsChip: (n) => n + ' 步',
          daysCount: (n) => n + ' 天',
          hoursCount: (n) => n + ' 小時',
          minutesCount: (n) => n + ' 分鐘',
          secondsCount: (n) => n + ' 秒',
          moveToGroupNamed: (t) => '移至分組：' + t,
          removeFromRecent: (t) => '從最近記錄移除 ' + t,
          systemDefaultApp: (app) => '系統預設（' + app + '）',
          deleteEntityPrefix: '刪除',
          deleteEntityNoun: { project: '專案', workspace: '工作區', group: '分組', conversation: '對話' },
          suffixDefault: '（預設）',
          suffixExperimental: '（實驗性）',
          pinVerb: '釘選',
          unpinVerb: '取消釘選',
          ephemeralBareNoun: {
            file: '檔案',
            files: '檔案',
            artifact: '產物',
            artifacts: '產物',
            command: '指令',
            commands: '指令'
          },
          ephemeralConjCount: '和 ',
          ephemeralConjBare: '與',
          swarmOfTasksDone: (a, b) => '已完成 ' + a + ' / ' + b + ' 項任務',
          swarmOfDone: (a, b) => '已完成 ' + a + ' / ' + b,
          swarmThreadsOpen: (n) => n + ' 個進行中的話題',
          swarmWaitingOn: (h) => '等待 ' + h,
          swarmWorkingFor: (h) => '正在為 ' + h + ' 工作',
          swarmUpNext: (t) => '接下來 · ' + t,
          swarmExportingPct: (p) => '正在匯出 ' + p + '%',
          swarmRenderingFile: (f) => '正在轉譯 ' + f + '…',
          swarmDownloadFile: (f) => '下載 ' + f,
          swarmShowEarlierPosts: (n, older) => '顯示更早的 ' + n + ' 條發言（還有 ' + older + ' 條更早）',
          swarmLoadingEarlier: (n) => '正在載入更早的發言…（還有 ' + n + ' 條更早）',
          swarmOpenHandle: (h) => '開啟 ' + h,
          swarmGotoBoard: (n) => '跳轉到看板中的 #' + n,
          swarmTo: (h) => '發給 ' + h,
          swarmFrom: (h) => '來自 ' + h,
          outOfQuotaResetsIn: (dur) => '額度已用盡 · ' + dur + '後重設',
          modelsForMode: (m) => m + ' 模式可用模型',
          chooseModelForMode: (m) => '為 ' + m + ' 選擇模型',
          backToModesChooseModel: (m) => '返回模式清單，為 ' + m + ' 選擇模型',
          thinkingEffortFor: (m) => m + ' 的思考深度',
          invitesCount: (n) => n + ' 則邀請',
          projectInvitationsCount: (n) => n + ' 則專案邀請',
          invitedByUser: (u) => '由 @' + u + ' 邀請',
          acceptInvitationTo: (x) => '接受 ' + x + ' 的邀請',
          declineInvitationTo: (x) => '拒絕 ' + x + ' 的邀請',
          declinedInviteTo: (x) => '已拒絕 ' + x + ' 的邀請',
          addedToSidebar: (x) => '已將 ' + x + ' 加入側邊欄',
          hiddenFromSidebar: (x) => '已從側邊欄隱藏 ' + x,
          hideFromSidebar: (x) => '從側邊欄隱藏 ' + x,
          showInSidebar: (x) => '在側邊欄顯示 ' + x,
          moveConvToNamed: (x) => '將此對話移至「' + x + '」？',
          whereAgentRunsCurrent: (m) => '代理程式執行位置，目前：' + m,
          checkedOutIn: (x) => '已在 ' + x + ' 簽出',
          sortFilterConvsActive: (n) => '排序與篩選對話（已啟用 ' + n + ' 項）',
          controlsPermsForSurface: (m) => '控制 ' + m + ' 對話的權限。',
          configureAgentLocalAndSurface: (m) => '設定代理程式在本機及 ' + m + ' 對話中的權限。',
          blockedSlowEmbedOpenIn: (m) => '頁面遭封鎖或嵌入載入過慢，請改用 ' + m + ' 開啟。',
          sharedControlCalloutBody: (m) =>
            '頁面載入不受 iframe 限制。可隨時接管以暫停代理程式，或在網站需要個人登入或安全金鑰時開啟 ' + m + ' 分頁。',
          cantAccessMacPrivacy: (p) =>
            '無法存取「' + p + '」。macOS 隱私權設定封鎖了 Antigravity 存取此位置，請在「系統設定 → 隱私權與安全性 → 檔案與資料夾」（或「完整磁碟取用權」）中允許 Antigravity。',
          subagentsCount: (n) => n + ' 個子代理程式',
          startedSubagents: (n) => '已啟動 ' + n + ' 個子代理程式',
          startingSubagents: (n) => '正在啟動 ' + n + ' 個子代理程式',
          waitingOnYouCount: (n) => n + ' 項等待你處理',
          modelsSelectedCount: (n) => '已選取 ' + n + ' 個模型',
          searchingDomainFor: (d, q) => '正在 ' + d + ' 中搜尋「' + q + '」',
          searchedDomainFor: (d, q) => '已在 ' + d + ' 中搜尋「' + q + '」',
          zoomResetToFit: (p) => '縮放 ' + p + '，重設為符合視窗',
          openAutomationDetails: (x) => '開啟「' + x + '」自動化詳細資訊',
          pluginUpdatesAvailable: (n) => n + ' 個外掛程式有可用更新',
          updatesAvailableCount: (n) => n + ' 個可用更新',
          pluginsAutoUpdated: (n) => n + ' 個外掛程式已自動更新',
          autoUpdatedNeedsSetup: (a, b) => a + ' 個已自動更新 · ' + b + ' 個待設定',
          autoUpdatedPluginNeedsSetup: (n) => n + ' 個自動更新的外掛程式待設定',
          autoUpdatedCount: (n) => n + ' 個已自動更新',
          updateAllPluginsCount: (n) => '全部更新（' + n + ' 個外掛程式）',
          updatedPluginPausedReview: (a, b) => '已更新 ' + a + ' 個外掛程式；' + b + ' 個已暫停待檢視變更',
          updatedPluginsCount: (n) => '已更新 ' + n + ' 個外掛程式',
          updatedToVersion: (x, v) => '已將 ' + x + ' 更新至 ' + v,
          updatedPausedReviewNamed: (x) => '已更新 ' + x + '；已暫停待檢視變更',
          setupRequiredUpdatingCount: (n) => '需要完成設定以更新 ' + n + ' 個外掛程式',
          setupRequiredUpdatingNamed: (x) => '需要完成設定以更新 ' + x,
          retryUpdatingNamed: (x) => '重試更新 ' + x,
          reviewSetupFor: (x) => '檢視 ' + x + ' 的設定',
          newVersionBadge: (v) => '新版本 ' + v,
          remoteActiveCount: (n) => '遠端連線中（' + n + '）',
          remoteDevicesConnectedCount: (n) => '已有 ' + n + ' 台遠端裝置連線到此電腦。',
          connectedAgo: (d) => '於 ' + d + '前連線',
          expiresInTime: (d) => d + '後過期',
          unpairDeviceId: (n, id) => '取消配對 ' + n + '（' + id + '）',
          allowForDuration: (d) => '允許 ' + d,
          alwaysAllowPattern: (p) => '一律允許「' + p + '」',
          maxAttachmentsReached: (n) => '最多只能附加 ' + n + ' 個檔案',
          selectWorkspaceCurrent: (x) => '選擇工作區，目前：' + x,
          usingComputerSeconds: (d) => '正在操作電腦（' + d + '）',
          usingComputerThinkingSeconds: (d) => '正在操作電腦 · 思考中（' + d + '）…',
          clickToLoadAudioFromHost: (h) => '按一下載入來自 ' + h + ' 的音訊',
          clickToLoadVideoFromHost: (h) => '按一下載入來自 ' + h + ' 的影片',
          clickToLoadFromHost: (h) => '按一下載入來自 ' + h + ' 的內容',
          pricePerMillionTokens: (k, p) => k + '：' + p + ' / 百萬 Token',
          alsoSavedInProject: (x) => '同時儲存於 ' + x,
          newSurfaceWorkspace: (x) => '新增 ' + x + ' 工作區',
          permActionPrefix: '權限請求：',
          permActionLabels: {
            read_file: '讀取檔案',
            write_file: '寫入檔案',
            command: '執行指令',
            unsandboxed: '於沙箱外執行指令',
            mcp: '呼叫 MCP 工具',
            read_url: '讀取網頁',
            execute_url: '操作網頁',
            download_url: '下載檔案',
            escalate_admin: '系統管理員提權',
            custom: '自訂動作'
          },
          waitingApprovalVerbs: {
            read: '讀取',
            write: '寫入',
            run: '執行',
            'run (unsandboxed)': '於沙箱外執行',
            use: '使用',
            'download from': '從以下來源下載',
            'grant administrator access for': '授予系統管理員權限',
            access: '存取'
          },
          managedBy: (name, kind) => '由 ' + name + ' ' + (kind === 'plugin' ? '外掛' : '自動化') + '託管',
          waitingApproval: (verb, target) => '等待核准' + verb + (target ? '：' + target : ''),
          trustFoldersIn: (x) => '信任 ' + x + ' 中的資料夾嗎？',
          reviewPermsFor: (x) => '審核 ' + x + ' 的權限',
          setUp: (x) => '設定 ' + x,
          agentsCreatedBy: (x) => '由 ' + x + ' 建立的 Agent',
          alwaysOpenLinks: (scheme) => '始終直接開啟 ' + scheme + ' 連結（不再詢問）',
          conflictsAskPerm: (x) => '與你已設定的詢問權限衝突：' + x,
          requiresManualConfirm: (x) => '需要手動確認：' + x,
          wantsToRun: (x) => '請求執行：' + x,
          alreadySavedIn: (x) => '已儲存在 ' + x,
          allowDyn: (act) => '允許「' + act + '」嗎？',
          sentencePeriod: '。',
          moreOptionsForSuffix: ' 的更多選項',
          openSubagentPrefix: '開啟子代理程式：',
          permScope: {
            allowDownloadsFrom: '是，允許從 ',
            alwaysAllowDownloadsFrom: '是，始終允許從以下來源下載：',
            saveRuleForOpen: "是，儲存 '",
            andAlwaysAllowOpen: "是，並始終允許 '",
            alwaysAllow: '是，始終允許 ',
            allowCur: '是，在目前對話中允許 ',
            forThisRun: ' 下載（僅本次執行）',
            globally: "' 的全域允許規則",
            downloadCurConv: ' 下載（目前對話）',
            inConvSaveRule: "' 的目前對話允許規則",
            inConv: "'（目前對話）"
          },
          ctxYes: '是',
          ctxApps: '應用程式',
          ctxTable: '表格',
          ctxReorder: '調整順序',
          ctxDetails: '詳情',
          ctxArguments: '參數',
          ctxRuns: '執行紀錄',
          ctxSources: '參考來源',
          ctxQueued: '排隊中',
          attachUpToFiles: (n) => '每則訊息最多可附加 ' + n + ' 個檔案。',
          fileExceedsUpload: (sz) => '此檔案超出 ' + sz + ' 上傳限制。',
          combinedExceedsUpload: (sz) => '單則訊息的附件總大小不能超過 ' + sz + '。',
          folderExceedsFiles: (name, n) => '資料夾「' + name + '」超出 ' + n + ' 個檔案的上傳上限。',
          folderExceedsSize: (name, sz) => '資料夾「' + name + '」超出 ' + sz + ' 上傳限制。',
          folderNestedDeeper: (name, n) => '資料夾「' + name + '」的巢狀層級超過 ' + n + ' 層。',
          directUploadLimits: (n, sz, perDir) =>
            '直接上傳限制：每則訊息最多 ' + n + ' 個檔案且總計 ' + sz + '，或每個資料夾最多 ' + perDir + ' 個檔案。',
          foundOnComputer: (apps) => '在本機偵測到 ' + apps + '。',
          importRulesCount: (n) => '來自所選應用程式的 ' + n + ' 條規則',
          importSkillsMcpCount: (n) => '來自所選應用程式的 ' + n + ' 項技能、MCP 伺服器與工具',
          importSessionsCount: (n) => '過去 30 天內的 ' + n + ' 個本機對話',
          itemsSelected: (n) => '已選取 ' + n + ' 項',
          importedNItems: (n) => '已將 ' + n + ' 項內容匯入 Antigravity。',
          chatsAlreadyImported: (n) => '已有 ' + n + ' 個對話匯入過，已自動略過。',
          rootItemsReadyImport: (root, n) => root + ' · ' + n + ' 項可匯入',
          pluginsEnv: (envZh, offline) => '外掛執行環境：' + envZh + (offline ? '（離線）' : ''),
          envOfflineOrUnavail: (name, offline) => name + (offline ? ' 已離線。' : ' 無法使用。'),
          switchToEnv: (name) => '切換至 ' + name,
          takeControlOf: (t) => '接管控制：' + t,
          blockedByOrgPolicy: (t) => t + ' 已被組織策略封鎖',
          reorderMsg: (t) => '調整順序：' + t,
          hookToolsList: (t) => '工具：' + t,
          permCommand: (t) => '指令：' + t,
          settingsTitleBar: (sec) => '系統設定 - ' + sec,
          signInFromPanel: (p) => '請從 ' + p + ' 面板登入。',
          signInToUse: (p) => '登入後即可使用 ' + p + '！',
          openNamedPanel: (p) => '開啟 ' + p + ' 面板',
          windowMinimized: (w) => w + ' 已最小化',
          hit5hLimitRefresh: (dur) => '你已達到 5 小時額度上限，將於 ' + dur + '後重新整理',
          hit5hLimitWeeklyNa: (dur) => '你已達到 5 小時額度上限，因此目前不適用每週上限。5 小時額度將於 ' + dur + '後重新整理',
          hitWeeklyLimitRefresh: (dur) => '你已達到每週額度上限，將於 ' + dur + '後重新整理',
          hitWeeklyLimit5hNa: (dur) => '你已達到每週額度上限，目前不適用 5 小時上限。每週額度將於 ' + dur + '後完整重新整理',
          dailyLimitRefreshesIn: (dur) => '你的每日額度將於 ' + dur + '後重新整理',
          hitLimitCredits: (typeZh, dur, hasUpgrade) =>
            '你已達到' + typeZh + '額度上限，將於 ' + dur + '後重新整理。若使用支援的付費方案，期間可使用 AI 點數' + (hasUpgrade ? '或升級至更高級別方案' : '') + '。',
          hitLimitPayg: (typeZh, dur) =>
            '你已達到' + typeZh + '額度上限，將於 ' + dur + '後重新整理。如需隨用隨付超額用量，請聯絡管理員。',
          agentsInAppCanAct: (app) => app + ' 中的代理程式可代表你執行操作與變更。在採用結果前，請先檢視並確認其動作。',
          adjustPrefsNoAds: (app) => '可在設定中調整偏好與代理程式行為，並從市集新增外掛。' + app + ' 不顯示廣告，廣告商亦不會影響回覆內容。',
          helpUsImproveApp: (app) => '協助我們改進 ' + app + '。',
          getEmailsAboutApp: (app) => '接收有關 ' + app + ' 的電子報、技巧與其他更新郵件。',
          updateBundleAddRemove: (a, b) => '更新 (+ ' + a + ', -' + b + ')',
          updateBundleAdd: (a) => '更新 (+ ' + a + ')',
          updateBundleRemove: (b) => '更新 (-' + b + ')',
          updateToVersion: (v) => '更新至 ' + v,
          branchNoLongerExists: (b) => '分支 ' + b + ' 已不存在',
          browserBlockedDownloadOf: (name) => '瀏覽器已封鎖下載 ' + name,
          archiveTarget: (t) => '封存' + t,
          pluginsSynced: (n, t) => n + ' 個外掛 · 已同步 ' + t,
          pluginsMaintained: (n, by) => n + ' 個外掛 · 由 ' + by + ' 維護',
          modelsWithinGroup: (list) => '此群組內的模型：' + list,
          playbackSpeed: (v) => '播放速度 ' + v,
          viewComments: (all, n) => '檢視' + (all ? '全部 ' : ' ') + n + ' 則留言',
          stopAllItems: (n) => '停止全部 ' + n + ' 項',
          subagentColon: (name) => '子代理：' + name,
          marketplaceColon: (name) => '市集：' + name,
          environmentColon: (name) => '環境：' + name,
          importFromApp: (app) => '從 ' + app + ' 匯入'
        }
      : {
          unitSec: '秒',
          unitMin: '分钟',
          unitHour: '小时',
          unitDay: '天',
          unitWeek: '周',
          unitMonth: '个月',
          unitYear: '年',
          lessThan1m: '不到 1 分钟',
          ago: '前',
          pctLeft: ' 剩余',
          ctxWindowFree: '剩余',
          ctxWindowPctUsed: ' 已用',
          ariaContextWindowFull: (p) => '上下文窗口已用 ' + p + '%',
          ariaContextWindowCompacted: (p) => '上下文窗口约已用 ' + p + '%（自上次回复后已压缩）',
          ariaContextPctUsed: (p) => '上下文窗口已使用 ' + p + '%',
          limitSuffix: '限额',
          resetsAfter: '后重置',
          namedPeriod: { weekly: '每周', daily: '每日', monthly: '每月' },
          updatesCount: ' 条进展',
          filesChanged: ' 个文件变更',
          toolsCount: ' 个工具',
          toolsSignIn: ' 个工具 · 登录以启用更多',
          noConnectorsMatch: (query) => '没有匹配“' + query + '”的连接器',
          importChromeCookies: (count) => '从 Chrome 导入 Cookie（' + count + '）',
          clearingCookiesFor: (site) => '正在清除 ' + site + ' 的 Cookie 和站点数据',
          couldntDeleteCookiesFor: (site) => '无法删除 ' + site + ' 的 Cookie',
          demotedCount: ' 项已降级',
          excludedCount: ' 项已排除',
          toolsExcluded: ' 个工具已排除',
          activeConvs: ' 个进行中的对话',
          projectsCount: ' 个项目',
          callsMb: ' 次通话 · ',
          seeAll: '查看全部',
          showBreakdowns: '展开明细',
          showMoreSubagents: (n) => '显示另外 ' + n + (IS_SG ? ' 个 Subagent' : ' 个子智能体'),
          searchGoogle: (q) => '使用 Google 搜索“' + q + '”',
          permDelete: (target, cnt) => '永久删除 ' + target + ' 及 ' + cnt + ' 个进行中的对话。',
          workedForUpdates: (dur, cnt) => '已工作 ' + dur + ' · ' + cnt + ' 条进展',
          workedFor: (dur) => '已工作 ' + dur,
          thoughtFor: (dur) => '已思考 ' + dur,
          thinkingFor: (dur) => '正在思考 ' + dur,
          runningFor: (dur) => '已运行 ' + dur,
          runningCmd: (cmd) => '正在运行 ' + cmd,
          zipping: (folder) => '正在打包 ' + folder + '…',
          deletedRec: (n, mb) => '已删除 ' + n + ' 条录音 (' + mb + ')',
          deleteRecConfirm: (n, mb) => '这将从你的设备中删除 ' + n + ' 条通话录音（' + mb + '），此操作无法撤销。',
          updatedAt: '更新于 ',
          yourPlan: '当前套餐：',
          availCredits: '可用 AI 积分：',
          startedFrom: (q) => '发起自「' + q + '」',
          startedDuring: (q) => '发起于「' + q + '」期间',
          exitCode: '退出码 ',
          thisModel: '该模型',
          quotaResetSwitch: (mod, dt) => (mod === '该模型' ? '该模型' : mod + ' ') + '的配额将于 ' + dt + ' 重置。请切换至其他可用模型继续。',
          quotaReachedSwitch: (mod) => (mod === '该模型' ? '该模型' : mod + ' ') + '的配额已用尽。请切换至其他可用模型继续。',
          quotaNeedCredits: (need, mod) =>
            '发送消息需要' + need + 'AI 积分。如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请购买更多 AI 积分。',
          quotaAtLeast: (n) => '至少 ' + n + ' ',
          quotaMore: '更多 ',
          quotaBaselineRefresh: (dt) => '当前套餐的基础配额将于 ' + dt + ' 刷新。',
          quotaEnableOverages: (mod) => '如需立即继续使用' + (mod === '该模型' ? '该模型' : ' ' + mod) + '，请开启 AI 积分超额抵扣。',
          quotaUpgradePlan: (higher, tier, highest) =>
            '你可以升级到' + (higher ? '更高的 ' : '') + 'Google AI ' + tier + ' 套餐以获得' + (highest ? '最高速率配额' : '更高的配额速率限制') + '。',
          usedLimit: (deg, type, timeStr) => '你已消耗' + deg + type + '额度，将在 ' + timeStr + ' 后完全重置。',
          notUsedLimit: (type) => '你尚未消耗任何' + type + '额度。',
          degreeMap: { some: '部分', all: '全部', most: '大部分' },
          limitTypeMap: { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' },
          ariaModelCur: '模型，当前：',
          ariaSelectModel: '选择模型',
          ariaPermCur: '权限模式，当前：',
          ariaPermFixed: '权限模式：',
          ariaCantChangeMid: '对话中途无法更改',
          ariaTurnOf: (a, b) => '第 ' + a + ' / ' + b + ' 轮对话',
          ariaTurnBy: (n, isUser) => '第 ' + n + ' 轮对话（' + (isUser ? '用户' : IS_SG ? 'Agent' : '智能体') + '）',
          ariaLoadOlderShow: (a, b) => '加载更早的消息（当前显示 ' + a + ' / ' + b + '）',
          ariaLoadOlderTurns: (n) => '加载更早的 ' + n + ' 轮对话',
          ariaBranchCur: '分支，当前：',
          ariaSelectBranch: '选择分支',
          ariaProjCur: '选择项目，当前：',
          ariaNoProject: '未关联项目',
          ariaLocCur: (IS_SG ? 'Agent' : '智能体') + '运行位置，当前：',
          ariaThisComputer: '本机',
          ariaCloud: '云端',
          ariaRemote: '远程',
          ariaVersion: '版本 ',
          ctxGroupRepo: '仓库',
          surfaceProject: (surface, branch) => (surface === 'Cloud' ? '云端' : '远程') + '项目 (' + branch + ')',
          signInSurface: (name, surface) =>
            '登录 ' + name + '（' + (surface === 'Cloud' ? '云端' : '远程') + '）',
          noServerPort: (port, surface) =>
            (surface === 'Cloud' ? '云端' : '远程') +
            '工作区内的 ' +
            port +
            ' 端口当前没有服务在监听。请先启动服务（或让' +
            (IS_SG ? 'Agent' : '智能体') +
            '启动），然后重试。',
          ctxPlanDialog: '订阅套餐',
          ctxGlobalDefault: '全局默认',
          ctxPermDefault: '默认',
          ctxViewBtn: '查看',
          ctxTypeVerb: '输入',
          ctxSlashActions: '快捷指令 (/)',
          ctxMachineHost: '运行主机',
          ctxBlockedRestricted: '已受限',
          ctxWhenWorking: '，适用于',
          ctxInProject: '当前项目',
          ctxInWorkspace: IS_SG ? '当前 Workspace' : '当前工作区',
          ctxManage: '管理',
          ctxMentionAgents: IS_SG ? 'Agents' : '智能体',
          ctxMentionPeople: '成员',
          ctxFinishSignIn: '请在浏览器中完成',
          ctxInYourBrowser: '的登录。',
          ephemeralClause: {
            explored: '已探索',
            'explored file': '已探索文件',
            'explored files': '已探索文件',
            'explored artifact': IS_SG ? '已探索 Artifact' : '已探索产物',
            'explored artifacts': IS_SG ? '已探索 Artifact' : '已探索产物',
            'explored file and artifact': IS_SG ? '已探索文件与 Artifact' : '已探索文件与产物',
            'explored files and artifact': IS_SG ? '已探索文件与 Artifact' : '已探索文件与产物',
            'explored file and artifacts': IS_SG ? '已探索文件与 Artifact' : '已探索文件与产物',
            'explored files and artifacts': IS_SG ? '已探索文件与 Artifact' : '已探索文件与产物',
            'ran command': '已运行命令',
            'ran commands': '已运行命令',
            edited: '已编辑',
            'edited file': '已编辑文件',
            'edited files': '已编辑文件',
            'edited artifact': IS_SG ? '已编辑 Artifact' : '已编辑产物',
            'edited artifacts': IS_SG ? '已编辑 Artifact' : '已编辑产物',
            'edited file and artifact': IS_SG ? '已编辑文件与 Artifact' : '已编辑文件与产物',
            'edited files and artifact': IS_SG ? '已编辑文件与 Artifact' : '已编辑文件与产物',
            'edited file and artifacts': IS_SG ? '已编辑文件与 Artifact' : '已编辑文件与产物',
            'edited files and artifacts': IS_SG ? '已编辑文件与 Artifact' : '已编辑文件与产物'
          },
          ephemeralCountVerb: { explored: '已探索', edited: '已编辑', ran: '已运行' },
          ephemeralCountNoun: {
            file: '个文件',
            files: '个文件',
            artifact: IS_SG ? '个 Artifact' : '个产物',
            artifacts: IS_SG ? '个 Artifact' : '个产物',
            command: '条命令',
            commands: '条命令'
          },
          ephemeralActiveVerb: { Editing: '正在编辑', Reading: '正在读取', Listing: '正在列出', Searching: '正在搜索' },
          ephemeralActiveNoun: {
            file: '文件',
            files: '文件',
            artifact: IS_SG ? 'Artifact' : '产物',
            artifacts: IS_SG ? 'Artifact' : '产物',
            'file and artifact': IS_SG ? '文件与 Artifact' : '文件与产物',
            'files and artifact': IS_SG ? '文件与 Artifact' : '文件与产物',
            'file and artifacts': IS_SG ? '文件与 Artifact' : '文件与产物',
            'files and artifacts': IS_SG ? '文件与 Artifact' : '文件与产物'
          },
          fileActionVerb: {
            analyzed: '已分析',
            analyzing: '正在分析',
            editing: '正在编辑',
            edited: '已编辑',
            creating: '正在创建',
            created: '已创建',
            updating: '正在更新',
            updated: '已更新',
            deleting: '正在删除',
            deleted: '已删除',
            reading: '正在读取',
            writing: '正在写入',
            wrote: '已写入',
            listing: '正在列出',
            listed: '已列出',
            checking: '正在检查',
            checked: '已检查',
            viewing: '正在查看',
            viewed: '已查看',
            exploring: '正在探索',
            invoking: '正在调用',
            invoked: '已调用',
            starting: '正在启动',
            started: '已启动',
            running: '正在运行'
          },
          greetings: [
            (n) => '嗨 ' + n + '，今天想完成什么？',
            (n) => '嗨 ' + n + '，今天要构建什么？',
            () => '嗨，今天要构建什么？',
            () => '欢迎回来，从哪里继续？',
            (n) => '欢迎回来，' + n + '。从哪里继续？',
            () => '很高兴再次见到你，接下来做什么？',
            (n) => '很高兴再次见到你，' + n + '。接下来做什么？'
          ],
          dynInstall: (x) => '安装 ' + x,
          dynDetailsFor: (x) => x + ' 详情',
          dynMoreActionsFor: (x) => x + ' 的更多操作',
          dynFixWithAgent: (x) => (IS_SG ? '使用 Agent 修复：' : '使用智能体修复：') + x,
          dynSeeMoreIn: (x) => '在 ' + x + ' 中查看更多',
          dynPluginsIn: (x) => x + (IS_SG ? ' 中的 Plugin' : ' 中的插件'),
          dynFilterSkills: (x) => (IS_SG ? '筛选 Skill 与规则：' : '筛选技能与规则：') + x,
          dynSeeNMore: (n) => '查看另外 ' + n + ' 项',
          dynSeeNMoreSkills: (n) => '查看另外 ' + n + (IS_SG ? ' 项 Skill 与规则' : ' 项技能与规则'),
          dynShowNMore: (n) => '显示另外 ' + n + ' 项',
          changesTakeEffectRelaunch: (app) => '重启 ' + app + ' 后生效。',
          failedToRelaunch: (app) => '重启 ' + app + ' 失败，请手动重启。',
          savedApiKeyEndingIn: (tail) =>
            '已保存尾号为 ' + tail + (IS_SG ? ' 的 Gemini API Key' : ' 的 Gemini API 密钥'),
          saveRuleAlwaysAllow: (target) => '保存规则以始终允许 ' + target + '？',
          permActions: {
            read: '读取',
            write: '写入',
            run: '运行',
            'run (unsandboxed)': IS_SG ? '在 Sandbox 外运行' : '在沙箱外运行',
            use: '使用',
            'download from': '下载自',
            access: '访问',
            'grant administrator access for': '授予管理员权限以执行'
          },
          requestingPermTo: (act, target) => '请求权限：' + act + (target ? ' ' + target : ''),
          fromWorkflow: (name) => (IS_SG ? '来自 Workflow：' : '来自工作流：') + name,
          yourSurfaceSetting: (name) => (IS_SG ? '你的 ' + name + ' 设置' : '你的' + name + '设置'),
          bankedResetRedeemed: (a, b) =>
            '已兑换 ' + a + '！' + b + (IS_SG ? ' Quota 已恢复至 100%。' : ' 额度已恢复至 100%。'),
          bankedResetExpires: (label, date, left) => label + ' · ' + date + ' 过期（剩余 ' + left + '）',
          bankedResetsCount: (n) => n + (IS_SG ? ' 张 Quota 重置券' : ' 张额度重置券'),
          bankedResetAvailable: '张可用',
          updateAppOnHost: (host) => '在 ' + host + ' 上更新 Antigravity',
          skipCount: (n) => '跳过 (' + n + ')',
          showAllCount: (n) => '显示全部 (' + n + ')',
          permSplit: {
            allowDownloadsRunPrefix: '是，本次允许下载自 ',
            allowDownloadsConvPrefix: '是，在本对话中允许下载自 ',
            alwaysAllowDownloadsPrefix: '是，始终允许下载自 ',
            allowConvPrefix: '是，在本对话中允许 ',
            alwaysAllowPrefix: '是，始终允许 ',
            andAlwaysAllowConvPrefix: '是，且在本对话中始终允许「',
            andAlwaysAllowPrefix: '是，且始终允许「',
            saveRuleConvPrefix: '是，在本对话中保存规则：「',
            saveRuleGlobalPrefix: '是，全局保存规则：「',
            quoteConvSuffix: '」',
            quoteGlobalSuffix: '」',
            quoteEndSuffix: '」',
            forThisRunSuffix: '',
            inThisConvSuffix: ''
          },
          stepsChip: (n) => n + ' 步',
          daysCount: (n) => n + ' 天',
          hoursCount: (n) => n + ' 小时',
          minutesCount: (n) => n + ' 分钟',
          secondsCount: (n) => n + ' 秒',
          moveToGroupNamed: (t) => '移至分组：' + t,
          removeFromRecent: (t) => '从最近记录移除 ' + t,
          systemDefaultApp: (app) => '系统默认（' + app + '）',
          deleteEntityPrefix: '删除',
          deleteEntityNoun: {
            project: '项目',
            workspace: IS_SG ? 'Workspace' : '工作区',
            group: '分组',
            conversation: '对话'
          },
          suffixDefault: '（默认）',
          suffixExperimental: '（实验性）',
          pinVerb: '置顶',
          unpinVerb: '取消置顶',
          ephemeralBareNoun: {
            file: '文件',
            files: '文件',
            artifact: IS_SG ? 'Artifact' : '产物',
            artifacts: IS_SG ? 'Artifact' : '产物',
            command: '命令',
            commands: '命令'
          },
          ephemeralConjCount: '和 ',
          ephemeralConjBare: '与',
          swarmOfTasksDone: (a, b) => '已完成 ' + a + ' / ' + b + ' 项任务',
          swarmOfDone: (a, b) => '已完成 ' + a + ' / ' + b,
          swarmThreadsOpen: (n) => n + ' 个进行中的话题',
          swarmWaitingOn: (h) => '等待 ' + h,
          swarmWorkingFor: (h) => '正在为 ' + h + ' 工作',
          swarmUpNext: (t) => '接下来 · ' + t,
          swarmExportingPct: (p) => '正在导出 ' + p + '%',
          swarmRenderingFile: (f) => '正在渲染 ' + f + '…',
          swarmDownloadFile: (f) => '下载 ' + f,
          swarmShowEarlierPosts: (n, older) => '显示更早的 ' + n + ' 条发言（还有 ' + older + ' 条更早）',
          swarmLoadingEarlier: (n) => '正在加载更早的发言…（还有 ' + n + ' 条更早）',
          swarmOpenHandle: (h) => '打开 ' + h,
          swarmGotoBoard: (n) => '跳转到看板中的 #' + n,
          swarmTo: (h) => '发给 ' + h,
          swarmFrom: (h) => '来自 ' + h,
          outOfQuotaResetsIn: (dur) => (IS_SG ? 'Quota 已用尽 · ' : '额度已用尽 · ') + dur + '后重置',
          modelsForMode: (m) => m + (IS_SG ? ' 模式可用模型' : ' 模式可选模型'),
          chooseModelForMode: (m) => '为 ' + m + ' 选择模型',
          backToModesChooseModel: (m) => '返回模式列表，为 ' + m + ' 选择模型',
          thinkingEffortFor: (m) => m + (IS_SG ? ' 的 Thinking Effort' : ' 的思考力度'),
          invitesCount: (n) => n + ' 个邀请',
          projectInvitationsCount: (n) => n + (IS_SG ? ' 个 Project 邀请' : ' 个项目邀请'),
          invitedByUser: (u) => '由 @' + u + ' 邀请',
          acceptInvitationTo: (x) => '接受 ' + x + ' 的邀请',
          declineInvitationTo: (x) => '拒绝 ' + x + ' 的邀请',
          declinedInviteTo: (x) => '已拒绝 ' + x + ' 的邀请',
          addedToSidebar: (x) => '已将 ' + x + ' 添加到侧边栏',
          hiddenFromSidebar: (x) => '已从侧边栏隐藏 ' + x,
          hideFromSidebar: (x) => '从侧边栏隐藏 ' + x,
          showInSidebar: (x) => '在侧边栏显示 ' + x,
          moveConvToNamed: (x) => '将此对话移至「' + x + '」？',
          whereAgentRunsCurrent: (m) => (IS_SG ? 'Agent' : '智能体') + '运行位置，当前：' + m,
          checkedOutIn: (x) => '已在 ' + x + (IS_SG ? ' Checkout' : ' 检出'),
          sortFilterConvsActive: (n) => '排序和筛选对话（已启用 ' + n + ' 项）',
          controlsPermsForSurface: (m) => '控制 ' + m + ' 对话的权限。',
          configureAgentLocalAndSurface: (m) =>
            (IS_SG ? '配置 Agent 在本地与 ' : '配置智能体在本地及 ') + m + ' 对话中的可执行权限。',
          blockedSlowEmbedOpenIn: (m) => '页面被拦截或嵌入加载过慢，请改在 ' + m + ' 中打开。',
          sharedControlCalloutBody: (m) =>
            '页面加载不受 iframe 限制。可随时接管以暂停' +
            (IS_SG ? ' Agent' : '智能体') +
            '，或在网站需要个人登录或安全密钥时打开 ' +
            m +
            ' 标签页。',
          cantAccessMacPrivacy: (p) =>
            '无法访问「' + p + '」。macOS 隐私设置阻止了 Antigravity 访问此位置，请在「系统设置 → 隐私与安全性 → 文件与文件夹」（或「完全磁盘访问权限」）中允许 Antigravity。',
          subagentsCount: (n) => n + (IS_SG ? ' 个 Subagent' : ' 个子智能体'),
          startedSubagents: (n) => '已启动 ' + n + (IS_SG ? ' 个 Subagent' : ' 个子智能体'),
          startingSubagents: (n) => '正在启动 ' + n + (IS_SG ? ' 个 Subagent' : ' 个子智能体'),
          waitingOnYouCount: (n) => n + ' 项等待你处理',
          modelsSelectedCount: (n) => '已选择 ' + n + ' 个模型',
          searchingDomainFor: (d, q) => '正在 ' + d + ' 中搜索「' + q + '」',
          searchedDomainFor: (d, q) => '已在 ' + d + ' 中搜索「' + q + '」',
          zoomResetToFit: (p) => '缩放 ' + p + '，重置为适应窗口',
          openAutomationDetails: (x) => '打开「' + x + '」自动化详情',
          pluginUpdatesAvailable: (n) => n + ' 个插件有可用更新',
          updatesAvailableCount: (n) => n + ' 个可用更新',
          pluginsAutoUpdated: (n) => n + ' 个插件已自动更新',
          autoUpdatedNeedsSetup: (a, b) => a + ' 个已自动更新 · ' + b + ' 个待配置',
          autoUpdatedPluginNeedsSetup: (n) => n + ' 个自动更新的插件待配置',
          autoUpdatedCount: (n) => n + ' 个已自动更新',
          updateAllPluginsCount: (n) => '全部更新（' + n + ' 个插件）',
          updatedPluginPausedReview: (a, b) => '已更新 ' + a + ' 个插件；' + b + ' 个已暂停待审查变更',
          updatedPluginsCount: (n) => '已更新 ' + n + ' 个插件',
          updatedToVersion: (x, v) => '已将 ' + x + ' 更新至 ' + v,
          updatedPausedReviewNamed: (x) => '已更新 ' + x + '；已暂停待审查变更',
          setupRequiredUpdatingCount: (n) => '需要完成配置以更新 ' + n + ' 个插件',
          setupRequiredUpdatingNamed: (x) => '需要完成配置以更新 ' + x,
          retryUpdatingNamed: (x) => '重试更新 ' + x,
          reviewSetupFor: (x) => '审查 ' + x + ' 的配置',
          newVersionBadge: (v) => '新版本 ' + v,
          remoteActiveCount: (n) => '远程连接中（' + n + '）',
          remoteDevicesConnectedCount: (n) => '已有 ' + n + ' 台远程设备连接到此电脑。',
          connectedAgo: (d) => '连接于 ' + d + '前',
          expiresInTime: (d) => d + '后过期',
          unpairDeviceId: (n, id) => '取消配对 ' + n + '（' + id + '）',
          allowForDuration: (d) => '允许 ' + d,
          alwaysAllowPattern: (p) => '始终允许「' + p + '」',
          maxAttachmentsReached: (n) => '最多只能添加 ' + n + ' 个附件',
          selectWorkspaceCurrent: (x) => (IS_SG ? '选择 Workspace，当前：' : '选择工作区，当前：') + x,
          usingComputerSeconds: (d) => '正在操作电脑（' + d + '）',
          usingComputerThinkingSeconds: (d) => '正在操作电脑 · 思考中（' + d + '）…',
          clickToLoadAudioFromHost: (h) => '点击加载来自 ' + h + ' 的音频',
          clickToLoadVideoFromHost: (h) => '点击加载来自 ' + h + ' 的视频',
          clickToLoadFromHost: (h) => '点击加载来自 ' + h + ' 的内容',
          pricePerMillionTokens: (k, p) => k + '：' + p + ' / 百万 Token',
          alsoSavedInProject: (x) => '同时保存在 ' + x,
          newSurfaceWorkspace: (x) => '新建 ' + x + (IS_SG ? ' Workspace' : ' 工作区'),
          permActionPrefix: '权限请求：',
          permActionLabels: {
            read_file: '读取文件',
            write_file: '写入文件',
            command: '运行命令',
            unsandboxed: '沙盒外运行命令',
            mcp: '调用 MCP 工具',
            read_url: '读取网页',
            execute_url: '操作网页',
            download_url: '下载文件',
            escalate_admin: '管理员提权',
            custom: '自定义操作'
          },
          waitingApprovalVerbs: {
            read: '读取',
            write: '写入',
            run: '运行',
            'run (unsandboxed)': '在沙箱外运行',
            use: '使用',
            'download from': '从以下来源下载',
            'grant administrator access for': '授予管理员权限',
            access: '访问'
          },
          managedBy: (name, kind) => '由 ' + name + ' ' + (kind === 'plugin' ? '插件' : '自动化任务') + '托管',
          waitingApproval: (verb, target) => '等待批准' + verb + (target ? '：' + target : ''),
          trustFoldersIn: (x) => '信任 ' + x + ' 中的文件夹吗？',
          reviewPermsFor: (x) => '审核 ' + x + ' 的权限',
          setUp: (x) => '配置 ' + x,
          agentsCreatedBy: (x) => '由 ' + x + ' 创建的 Agent',
          alwaysOpenLinks: (scheme) => '始终直接打开 ' + scheme + ' 链接（不再询问）',
          conflictsAskPerm: (x) => '与你已配置的询问权限冲突：' + x,
          requiresManualConfirm: (x) => '需要手动确认：' + x,
          wantsToRun: (x) => '请求运行：' + x,
          alreadySavedIn: (x) => '已保存在 ' + x,
          allowDyn: (act) => '允许“' + act + '”吗？',
          sentencePeriod: '。',
          moreOptionsForSuffix: ' 的更多选项',
          openSubagentPrefix: IS_SG ? '打开子 Agent：' : '打开子智能体：',
          permScope: {
            allowDownloadsFrom: '是，允许从 ',
            alwaysAllowDownloadsFrom: '是，始终允许从以下来源下载：',
            saveRuleForOpen: "是，保存 '",
            andAlwaysAllowOpen: "是，并始终允许 '",
            alwaysAllow: '是，始终允许 ',
            allowCur: '是，在当前对话中允许 ',
            forThisRun: ' 下载（仅本次运行）',
            globally: "' 的全局允许规则",
            downloadCurConv: ' 下载（当前对话）',
            inConvSaveRule: "' 的当前对话允许规则",
            inConv: "'（当前对话）"
          },
          ctxYes: '是',
          ctxApps: '应用',
          ctxTable: '表格',
          ctxReorder: '调整顺序',
          ctxDetails: '详情',
          ctxArguments: '参数',
          ctxRuns: '运行记录',
          ctxSources: '参考来源',
          ctxQueued: '排队中',
          attachUpToFiles: (n) => '每条消息最多可附加 ' + n + ' 个文件。',
          fileExceedsUpload: (sz) => '此文件超出 ' + sz + ' 上传限制。',
          combinedExceedsUpload: (sz) => '单条消息的附件总大小不能超过 ' + sz + '。',
          folderExceedsFiles: (name, n) => '文件夹“' + name + '”超出 ' + n + ' 个文件的上传上限。',
          folderExceedsSize: (name, sz) => '文件夹“' + name + '”超出 ' + sz + ' 上传限制。',
          folderNestedDeeper: (name, n) => '文件夹“' + name + '”的嵌套层级超过 ' + n + ' 层。',
          directUploadLimits: (n, sz, perDir) =>
            '直接上传限制：每条消息最多 ' + n + ' 个文件且总计 ' + sz + '，或每个文件夹最多 ' + perDir + ' 个文件。',
          foundOnComputer: (apps) => '在本机检测到 ' + apps + '。',
          importRulesCount: (n) => '来自所选应用的 ' + n + ' 条规则',
          importSkillsMcpCount: (n) => '来自所选应用的 ' + n + (IS_SG ? ' 项 Skill、MCP Server 与工具' : ' 项技能、MCP 服务器与工具'),
          importSessionsCount: (n) => '过去 30 天内的 ' + n + ' 个本地会话',
          itemsSelected: (n) => '已选择 ' + n + ' 项',
          importedNItems: (n) => '已将 ' + n + ' 项内容导入 Antigravity。',
          chatsAlreadyImported: (n) => '已有 ' + n + ' 个会话导入过，已自动跳过。',
          rootItemsReadyImport: (root, n) => root + ' · ' + n + ' 项可导入',
          pluginsEnv: (envZh, offline) => (IS_SG ? 'Plugin 运行环境：' : '插件运行环境：') + envZh + (offline ? '（离线）' : ''),
          envOfflineOrUnavail: (name, offline) => name + (offline ? ' 已离线。' : ' 不可用。'),
          switchToEnv: (name) => '切换到 ' + name,
          takeControlOf: (t) => '接管控制：' + t,
          blockedByOrgPolicy: (t) => t + ' 已被组织策略阻止',
          reorderMsg: (t) => '调整顺序：' + t,
          hookToolsList: (t) => '工具：' + t,
          permCommand: (t) => '命令：' + t,
          settingsTitleBar: (sec) => '系统设置 - ' + sec,
          signInFromPanel: (p) => '请从 ' + p + ' 面板登录。',
          signInToUse: (p) => '登录后即可使用 ' + p + '！',
          openNamedPanel: (p) => '打开 ' + p + ' 面板',
          windowMinimized: (w) => w + ' 已最小化',
          hit5hLimitRefresh: (dur) => (IS_SG ? '你已达到 5 小时 Quota 上限，将在 ' + dur + '后刷新' : '你已用完 5 小时额度，将在 ' + dur + '后刷新'),
          hit5hLimitWeeklyNa: (dur) =>
            IS_SG
              ? '你已达到 5 小时 Quota 上限，因此当前不适用周上限。5 小时 Quota 将在 ' + dur + '后刷新'
              : '你已用完 5 小时额度，因此当前不适用周额度限制。你的 5 小时额度将在 ' + dur + '后刷新',
          hitWeeklyLimitRefresh: (dur) => (IS_SG ? '你已达到本周 Quota 上限，将在 ' + dur + '后刷新' : '你已用完本周额度，将在 ' + dur + '后刷新'),
          hitWeeklyLimit5hNa: (dur) =>
            IS_SG
              ? '你已达到本周 Quota 上限，当前不适用 5 小时上限。本周 Quota 将在 ' + dur + '后完全刷新'
              : '你已用完本周额度，当前不适用 5 小时额度限制。你的本周额度将在 ' + dur + '后完全刷新',
          dailyLimitRefreshesIn: (dur) => (IS_SG ? '你的每日 Quota 将在 ' + dur + '后刷新' : '你的每日额度将在 ' + dur + '后刷新'),
          hitLimitCredits: (typeZh, dur, hasUpgrade) =>
            '你已达到' +
            typeZh +
            (IS_SG ? ' Quota 上限，将在 ' : '额度上限，将在 ') +
            dur +
            '后刷新。若使用受支持的付费方案，期间可使用 AI 点数' +
            (hasUpgrade ? '或升级至更高级别方案' : '') +
            '。',
          hitLimitPayg: (typeZh, dur) =>
            '你已达到' +
            typeZh +
            (IS_SG ? ' Quota 上限，将在 ' : '额度上限，将在 ') +
            dur +
            '后刷新。如需随用随付超额用量，请联系管理员。',
          agentsInAppCanAct: (app) =>
            app + (IS_SG ? ' 中的 Agent 可以代表你执行操作并做出更改。在采纳结果前，请先核查其操作。' : ' 中的智能体可以代表你执行操作并进行更改。在依赖结果之前，请先审查并核实其操作。'),
          adjustPrefsNoAds: (app) =>
            (IS_SG
              ? '可在 Settings 中调整偏好与 Agent 行为，并从 Marketplace 添加 Plugin。'
              : '可在设置中调整偏好与智能体行为，并从插件市场添加插件。') +
            app +
            (IS_SG ? ' 不展示广告，广告商也不会影响回复。' : ' 不展示广告，广告商也不会影响回复内容。'),
          helpUsImproveApp: (app) => '帮助我们改进 ' + app + '。',
          getEmailsAboutApp: (app) => '接收有关 ' + app + (IS_SG ? ' 的资讯、技巧与其他更新邮件。' : ' 的资讯、使用技巧与其他更新邮件。'),
          updateBundleAddRemove: (a, b) => '更新 (+ ' + a + ', -' + b + ')',
          updateBundleAdd: (a) => '更新 (+ ' + a + ')',
          updateBundleRemove: (b) => '更新 (-' + b + ')',
          updateToVersion: (v) => '更新至 ' + v,
          branchNoLongerExists: (b) => '分支 ' + b + ' 已不存在',
          browserBlockedDownloadOf: (name) => '浏览器已阻止下载 ' + name,
          archiveTarget: (t) => (IS_SG ? '归档 ' + t : '归档' + t),
          pluginsSynced: (n, t) => n + (IS_SG ? ' 个 Plugin · 已同步 ' : ' 个插件 · 已同步 ') + t,
          pluginsMaintained: (n, by) => n + (IS_SG ? ' 个 Plugin · 由 ' : ' 个插件 · 由 ') + by + ' 维护',
          modelsWithinGroup: (list) => '此分组内的模型：' + list,
          playbackSpeed: (v) => '播放速度 ' + v,
          viewComments: (all, n) => '查看' + (all ? '全部 ' : ' ') + n + ' 条评论',
          stopAllItems: (n) => '停止全部 ' + n + ' 项',
          subagentColon: (name) => (IS_SG ? 'Subagent：' : '子智能体：') + name,
          marketplaceColon: (name) => (IS_SG ? 'Marketplace：' : '插件市场：') + name,
          environmentColon: (name) => '环境：' + name,
          importFromApp: (app) => '从 ' + app + ' 导入'
        };

    function splitTopLevelSelectors(selStr) {
      const parts = [];
      let cur = '';
      let bracketDepth = 0;
      let parenDepth = 0;
      let quote = '';
      const s = String(selStr || '');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          cur += ch;
          if (ch === quote && s[i - 1] !== '\\') quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
        } else if (ch === '[') {
          bracketDepth++;
          cur += ch;
        } else if (ch === ']') {
          if (bracketDepth > 0) bracketDepth--;
          cur += ch;
        } else if (ch === '(') {
          parenDepth++;
          cur += ch;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
          cur += ch;
        } else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    const CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR =
      'code, pre, kbd, samp, style, script, noscript, [data-markdown-root], [data-testid="user-message-content"], [data-testid="user-message-bubble"], .agy-user-bubble, .agy-user-bubble-frame, .monaco-editor, .monaco-diff-editor, .cm-editor, .cm-content, .cm-line, .code-block, .code-line, .line-content, [class*="language-"], [data-testid="code-gutter-diff"], .xterm, [data-testid="sidebar-agent-row-provisioning-status"], [data-testid="csv-scroll-viewport"], [data-testid="csv-file-viewer"], #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, #ag-quota, .ag-quota, #ag-quota-popover, .ag-quota-tt, .ag-prompt-ghost-overlay, .ag-prompt-ghost-text, .ag-prompt-ghost-kbd, #ag-settings-nav-wrap, #ag-settings-pane, #ag-settings-model-menu, #ag-settings-effort-menu, #ag-settings-font-menu, #ag-flow-mode-popover, #ag-accounts-pane, #ag-accounts-nav-btn, .ag-turn-metrics, .ag-task-whisper';
    const TEXT_IMMUTABLE_EXCLUDE_SELECTOR = 'textarea, input, ' + CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR;

    const mergedExcludeParts = splitTopLevelSelectors(DEFAULT_EXCLUDE_I18N);
    const userExcludeParts = splitTopLevelSelectors(SELECTORS.excludeI18n);
    for (let i = 0; i < userExcludeParts.length; i++) {
      if (!mergedExcludeParts.includes(userExcludeParts[i])) {
        mergedExcludeParts.push(userExcludeParts[i]);
      }
    }
    const EXCLUDE_SELECTOR = mergedExcludeParts.join(', ');
    const FORM_ATTR_EXCLUDE_SELECTOR = mergedExcludeParts
      .filter((tok) => {
        const low = tok.toLowerCase();
        return low !== 'input' && low !== 'textarea';
      })
      .join(', ');

    const immutableTextExclCache = new WeakMap();
    const immutableContainerExclCache = new WeakMap();

    const KEEP_UNTRANSLATED_EXACT = new Set([
      'Minimal',
      'Low',
      'Medium',
      'High',
      'Extra',
      'Extra High',
      'XHigh',
      'Max',
      'Ultra',
      'Persistent',
      'Orchestrator',
      'Orchestrator (Carbon)',
      'Orchestrator (Argon)',
      'Orchestrator (Neon)',
      'Orchestrator (Helium)'
    ]);

    const RE_HAS_CJK = /[\u4e00-\u9fa5]/;
    const RE_PURE_ALPHA = /^\s*[a-zA-Z]+\s*$/;
    const RE_HAS_ALPHA = /[a-zA-Z]/;
    const RE_REL_TIME = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i;
    const REL_UNIT_MAP = {
      s: L.unitSec,
      sec: L.unitSec,
      secs: L.unitSec,
      m: L.unitMin,
      min: L.unitMin,
      mins: L.unitMin,
      h: L.unitHour,
      hr: L.unitHour,
      hrs: L.unitHour,
      d: L.unitDay,
      w: L.unitWeek,
      mo: L.unitMonth,
      y: L.unitYear,
      yr: L.unitYear,
      yrs: L.unitYear
    };
    const UNIT_MAP_SHORT = {
      s: L.unitSec,
      m: L.unitMin,
      h: L.unitHour,
      d: L.unitDay,
      w: L.unitWeek,
      mo: L.unitMonth,
      y: L.unitYear,
      yr: L.unitYear
    };
    const MONTH_SHORT_MAP = {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12
    };
    // 客户端 main.js 在 onBlur 中硬编码判断 relatedTarget.getAttribute("aria-label") === "Cancel"
    const SKIP_ARIA_LABEL_VALUES = new Set(['Cancel']);

    const GREETING_PATTERNS = [
      /^Hi ([\s\S]+?), what can we get done today\?$/,
      /^Hey (?!there,)([\s\S]+?), what should we build today\?$/,
      /^Hey there, what should we build today\?$/,
      /^Welcome back\. Where should we pick up\?$/,
      /^Welcome back, ([\s\S]+?)\. Where should we pick up\?$/,
      /^Good to see you\. What's next\?$/,
      /^Good to see you, ([\s\S]+?)\. What's next\?$/
    ];

    const RE_PCT_LEFT = /^(\d+(?:\.\d+)?)%\s*left$/i;
    const RE_PCT_USED = /^(\d+(?:\.\d+)?)%\s*used$/i;
    const RE_TOKENS_OF_TOKENS = /^(\d+(?:\.\d+)?[KM]?)\s+of\s+(\d+(?:\.\d+)?[KM]?)\s+tokens$/i;
    const RE_PCT_CONTEXT_USED = /^(\d+(?:\.\d+)?)%\s+of\s+the\s+context\s+window\s+used$/i;
    const RE_ARIA_CONTEXT_WINDOW = /^Context window\s+(about\s+)?(\d+(?:\.\d+)?)%\s+full(,\s*compacted since the last response)?$/i;
    const RE_MODEL_RESETS_IN = /^([^,\r\n]{1,80}),\s*resets in\s+(.+)$/i;
    const RE_WINDOW_LIMIT_COMBINED = /^(\d+)\s*([smhd])\s+limit,\s*resets in\s+(.+)$/i;
    const RE_WINDOW_LIMIT = /^(\d+)\s*([smhd])\s+limit$/i;
    const RE_NAMED_LIMIT_RESETS = /^(Weekly|Daily|Monthly)\s+limit,\s*resets in\s+(.+)$/i;
    const RE_MODEL_NAMED_LIMIT = /^(.+?)\s+(Weekly|Daily|Monthly)\s+limit$/i;
    const RE_RESETS_IN = /^Resets in\s+(.+)$/i;
    const RE_SEARCH_GOOGLE = /^Search Google for "(.+)"$/;
    const RE_UPDATED_AT =
      /^Updated\s+(?:((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}月\d{1,2}日),\s*)?((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)$/;

    const RE_FILES_CHANGED = /^(\d+)\s+files?\s+changed$/i;
    const RE_STEPS_CHIP = /^(\d+(?:\/\d+)?)\s+steps?$/i;
    const RE_DAYS_COUNT = /^(\d+)\s+days?$/i;
    const RE_SECONDS_COUNT = /^(\d+)\s+seconds?$/i;
    const RE_MOVE_TO_GROUP_NAMED = /^Move to Group:\s*(.+)$/i;
    const RE_REMOVE_FROM_RECENT = /^Remove\s+(.+?)\s+from\s+Recent$/i;
    const RE_SYSTEM_DEFAULT_APP = /^System default\s*\((.+)\)$/i;
    const RE_DELETE_ENTITY = /^Delete\s+(project|workspace|group|conversation)$/i;
    const RE_TOOLS = /^(\d+)\s+tools?$/i;
    const RE_TOOLS_SIGN_IN = /^(\d+)\s+tools?\s*·\s*sign in for more$/i;
    const RE_NO_CONNECTORS_MATCH = /^No connectors match\s+[“"](.+)[”"]$/i;
    const RE_NO_SERVER_PORT = /^No server is listening on port\s+(\d+)\s+inside the\s+(cloud|remote)\s+workspace\. Start it, or ask the agent to, then retry\.?$/i;
    const RE_SURFACE_PROJECT_BRANCH = /^(Cloud|Remote)\s+Project\s*\((.+)\)$/;
    const RE_SIGN_IN_SURFACE = /^Sign in to\s+(.+?)\s*\((Cloud|Remote)\)$/;
    const RE_IMPORT_CHROME_COOKIES = /^Import cookies from Chrome\s*\((\d+)\)$/i;
    const RE_CLEARING_COOKIES_FOR = /^Clearing cookies and site data for\s+(.+)$/i;
    const RE_COULDNT_DELETE_COOKIES_FOR = /^Couldn['’]t delete cookies for\s+(.+)$/i;
    const RE_DEMOTED = /^(\d+)\s+demoted$/i;
    const RE_EXCLUDED = /^(\d+)\s+excluded$/i;
    const RE_TOOLS_EXCLUDED = /^(\d+)\s+tools?\s+excluded$/i;
    const RE_ACTIVE_CONVS = /^(\d+)\s+active\s+conversations$/i;
    const RE_UPDATES_COUNT = /^(\d+)\s+updates?$/i;
    const RE_PROJECTS_COUNT = /^(\d+)\s+projects?$/i;
    const RE_CALLS_MB = /^(\d+)\s+calls?\s*·\s*([\d.]+\s*MB)$/i;
    const RE_SEE_ALL = /^See all\s*\((\d+)\)$/i;
    const RE_SEE_N_MORE = /^See\s+(\d+)\s+more$/i;
    const RE_SEE_N_MORE_SKILLS = /^See\s+(\d+)\s+more\s+skills\s+and\s+rules$/i;
    const RE_SHOW_BREAKDOWNS = /^Show\s+(\d+)\s+breakdowns?$/i;
    const RE_SHOW_MORE_SUBAGENTS = /^Show\s+(\d+)\s+more\s+subagents?$/i;
    const RE_ZIPPING_FOLDER = /^Zipping\s+(.+?)(?:…|\.\.\.)$/i;
    const RE_PERM_DELETE = /^Permanently delete\s+(.*)\s+including\s+(\d+)\s+active\s+conversations\.?$/i;
    const RE_WORKED_FOR_UPDATES = /^Worked for\s+([<0-9smhd\s]+?)\s*·\s*(\d+)\s+updates?$/i;
    const RE_WORKED_FOR = /^Worked for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THOUGHT_FOR = /^Thought for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THINKING_FOR = /^Thinking for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)(…|\.\.\.)?$/i;
    const RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;

    /* Antigravity 2.39 / 2.40.0新增的宿主文案：额度重置、权限请求、归档会话与反馈入口。 */
    const RE_SHOW_N_MORE = /^Show\s+(\d+)\s+more$/i;
    const RE_CHANGES_RELAUNCH = /^Changes take effect after relaunching\s+(.+?)\.?$/i;
    const RE_FAILED_RELAUNCH = /^Failed to relaunch\s+(.+?)\.\s*Please relaunch manually\.?$/i;
    const RE_SAVED_GEMINI_KEY = /^Saved Gemini API key ending in\s+(.+)$/i;
    const RE_SAVE_RULE_ALLOW = /^Save rule to always allow\s+(.+?)\?$/i;
    const RE_REQ_PERM_TO =
      /^Requesting permission to (read|write|run \(unsandboxed\)|run|use|download from|access|grant administrator access for)(?:\s+(.+))?$/i;
    const RE_FROM_WORKFLOW_COLON = /^From workflow:\s*(.+)$/i;
    const RE_FROM_WORKFLOW_PAREN = /^From workflow\s*\((.+)\)$/i;
    const RE_YOUR_SETTING = /^Your\s+(.+?)\s+setting$/i;
    const RE_BANKED_REDEEMED = /^Redeemed\s+(.+?)!\s+(.+?)\s+(?:is|are)\s+back to 100%\.?$/i;
    const RE_BANKED_EXPIRES = /^(.+?)\s*·\s*Expires\s+(.+?)\s*\((.+?)\s+left\)$/i;
    const RE_BANKED_COUNT = /^(\d+)\s+banked resets?$/i;
    const RE_UPDATE_APP_HOST = /^Update Antigravity on\s+(.+)$/i;
    const RE_SKIP_COUNT = /^Skip\s*\((\d+)\)$/i;
    const RE_SHOW_ALL_COUNT = /^Show all\s*\((\d+)\)$/i;

    /* Antigravity 2.40.x 动态文案（langpack d7948d3） */
    const RE_OUT_OF_QUOTA_RESETS_IN = /^Out of quota\s*·\s*resets in\s+(.+)$/i;
    const RE_MODELS_FOR_MODE = /^Models for\s+(.+)$/i;
    const RE_CHOOSE_MODEL_FOR_MODE = /^Choose model for\s+(.+)$/i;
    const RE_BACK_TO_MODES_CHOOSE_MODEL = /^Back to modes,\s*choose model for\s+(.+)$/i;
    const RE_THINKING_EFFORT_FOR = /^Thinking effort for\s+(.+)$/i;
    const RE_INVITES_COUNT = /^(\d+)\s+invites?$/i;
    const RE_PROJECT_INVITATIONS_COUNT = /^(\d+)\s+project\s+invitations?$/i;
    const RE_INVITED_BY_USER = /^Invited by\s+@([A-Za-z0-9._-]+)$/i;
    const RE_ACCEPT_INVITATION_TO = /^Accept invitation to\s+(.+)$/i;
    const RE_DECLINE_INVITATION_TO = /^Decline invitation to\s+(.+)$/i;
    const RE_DECLINED_INVITE_TO = /^Declined invite to\s+(.+)$/i;
    const RE_ADDED_TO_SIDEBAR = /^Added\s+(.+?)\s+to sidebar$/i;
    const RE_HIDDEN_FROM_SIDEBAR = /^Hidden\s+(.+?)\s+from sidebar$/i;
    const RE_HIDE_FROM_SIDEBAR = /^Hide\s+(.+?)\s+from sidebar$/i;
    const RE_SHOW_IN_SIDEBAR = /^Show\s+(.+?)\s+in sidebar$/i;
    const RE_MOVE_CONV_TO_NAMED = /^Move this conversation to\s+[“"](.+?)[”"]\?$/i;
    const RE_WHERE_AGENT_RUNS_CURRENT = /^Where the agent runs,\s*current:\s*(.+)$/i;
    const RE_CHECKED_OUT_IN = /^Checked out in\s+(.+)$/i;
    const RE_SORT_FILTER_CONVS_ACTIVE = /^Sort and filter conversations\s*\((\d+)\s+active\)$/i;
    const RE_CONTROLS_PERMS_FOR_SURFACE = /^Controls permissions for\s+(.+?)\s+conversations\.?$/i;
    const RE_CONFIGURE_AGENT_LOCAL_AND_SURFACE = /^Configure what the agent can do in local and\s+(.+?)\s+conversations\.?$/i;
    const RE_BLOCKED_SLOW_EMBED_OPEN_IN = /^Blocked or slow to embed\.\s*Open it in\s+(.+?)\s+instead\.?$/i;
    const RE_SHARED_CONTROL_CALLOUT_BODY =
      /^Pages load without iframe restrictions\.\s*Take control at any time to pause the agent,\s*or open a\s+(.+?)\s+tab when a site needs your personal sign-in or security key\.?$/i;
    const RE_CANT_ACCESS_MAC_PRIVACY =
      /^Can't access\s+"(.+?)"\.\s*macOS privacy settings are blocking Antigravity from this location\.\s*Allow Antigravity in System Settings > Privacy & Security > Files and Folders \(or Full Disk Access\)\.?$/i;
    const RE_SUBAGENTS_COUNT = /^(\d+)\s+subagents?$/i;
    const RE_STARTED_SUBAGENTS = /^Started\s+(\d+)\s+subagents?$/i;
    const RE_STARTING_SUBAGENTS = /^Starting\s+(\d+)\s+subagents?$/i;
    const RE_WAITING_ON_YOU_COUNT = /^(\d+)\s+waiting on you$/i;
    const RE_MODELS_SELECTED_COUNT = /^(\d+)\s+models?\s+selected$/i;
    const RE_PERM_ACTION = /^Permission:\s*([a-z0-9_.-]+)$/i;
    const RE_MANAGED_BY = /^Managed by the\s+(.+?)\s+(plugin|automation)\.?$/i;
    const RE_WAITING_APPROVAL =
      /^Waiting for approval to\s+(read|write|run \(unsandboxed\)|run|use|download from|grant administrator access for|access)(?::\s*(.+))?$/i;
    const RE_TRUST_FOLDERS_IN = /^Trust folders in\s+(.+)\?$/i;
    const RE_REVIEW_PERMS_FOR = /^Review permissions for\s+(.+)$/i;
    const RE_SET_UP = /^Set up\s+(.+)$/i;
    const RE_AGENTS_CREATED_BY = /^Agents created by\s+(.+)$/i;
    const RE_ALWAYS_OPEN_LINKS = /^Always open\s+(\S+)\s+links without asking$/i;
    const RE_CONFLICTS_ASK_PERM = /^Conflicts with your configured Ask permission:\s*(.+)$/i;
    const RE_REQUIRES_MANUAL_CONFIRM = /^Requires manual confirmation:\s*(.+)$/i;
    const RE_WANTS_TO_RUN = /^Wants to run:\s*(.+)$/i;
    const RE_ALREADY_SAVED_IN = /^Already saved in\s+(.+)$/i;
    const RE_ALLOW_DYN = /^Allow\s+(?!the\s+.+\s+to\s+|this\s+plugin\s+to\s+)(.+)\?$/i;

    /* Antigravity 2.42.0 动态文案（langpack 9203b4d） */
    const RE_SEARCHING_DOMAIN_FOR = /^Searching\s+(.+?)\s+for\s+"(.+)"$/i;
    const RE_SEARCHED_DOMAIN_FOR = /^Searched\s+(.+?)\s+for\s+"(.+)"$/i;
    const RE_ZOOM_RESET_TO_FIT = /^Zoom\s+(\d+%),\s*reset to fit$/i;
    const RE_OPEN_AUTOMATION_DETAILS = /^Open\s+(.+?)\s+automation details$/i;
    const RE_PLUGIN_UPDATES_AVAILABLE = /^(\d+)\s+plugin\s+updates?\s+available$/i;
    const RE_UPDATES_AVAILABLE_COUNT = /^(\d+)\s+updates?\s+available$/i;
    const RE_PLUGINS_AUTO_UPDATED = /^(\d+)\s+plugins?\s+auto-updated$/i;
    const RE_AUTO_UPDATED_NEEDS_SETUP = /^(\d+)\s+auto-updated\s*·\s*(\d+)\s+needs?\s+setup$/i;
    const RE_AUTO_UPDATED_PLUGIN_NEEDS_SETUP = /^(\d+)\s+auto-updated\s+plugins?\s+needs?\s+setup$/i;
    const RE_AUTO_UPDATED_COUNT = /^(\d+)\s+auto-updated$/i;
    const RE_UPDATE_ALL_PLUGINS_COUNT = /^Update all\s+(\d+)\s+plugins?$/i;
    const RE_UPDATED_PLUGINS_PAUSED_REVIEW = /^Updated\s+(\d+)\s+plugins?;\s*(\d+)\s+paused to review changes$/i;
    const RE_UPDATED_PLUGINS_COUNT = /^Updated\s+(\d+)\s+plugins?$/i;
    const RE_UPDATED_TO_VERSION = /^Updated\s+(.+?)\s+to\s+(v?\d[\w.+-]*)$/i;
    const RE_UPDATED_PAUSED_REVIEW_NAMED = /^Updated\s+(.+?);\s*paused to review changes$/i;
    const RE_SETUP_REQUIRED_UPDATING_COUNT = /^Setup required to finish updating\s+(\d+)\s+plugins?$/i;
    const RE_SETUP_REQUIRED_UPDATING_NAMED = /^Setup required to finish updating\s+(.+)$/i;
    const RE_RETRY_UPDATING_NAMED = /^Retry updating\s+(.+)$/i;
    const RE_REVIEW_SETUP_FOR = /^Review setup for\s+(.+)$/i;
    const RE_NEW_VERSION_BADGE = /^New version\s+(.+)$/i;
    const RE_REMOTE_ACTIVE_COUNT = /^Remote active\s*\((\d+)\)$/i;
    const RE_REMOTE_DEVICES_CONNECTED_COUNT = /^(\d+)\s+remote\s+devices?\s+connected to this computer\.?$/i;
    const RE_CONNECTED_AGO = /^Connected\s+(\d+\s*(?:min|mins|hr|hrs|m|h))\s+ago$/i;
    const RE_EXPIRES_IN_TIME = /^Expires in\s+(.+)$/i;
    const RE_UNPAIR_DEVICE_ID = /^Unpair\s+(.+?)\s+\(([^)]+)\)$/i;
    const RE_ALLOW_FOR_DURATION = /^Allow for\s+(\d+\s*(?:minute|minutes|hour|hours|min|mins|hr|hrs))$/i;
    const RE_ALWAYS_ALLOW_PATTERN = /^Always allow\s+'(.+)'$/i;
    const RE_MAX_ATTACHMENTS_REACHED = /^Maximum\s+(\d+)\s+attachments?\s+reached$/i;
    const RE_SELECT_WORKSPACE_CURRENT = /^Select workspace,\s*current:\s*(.+)$/i;
    const RE_USING_COMPUTER_SECONDS = /^Using computer\s*\((\d+s)\)$/i;
    const RE_USING_COMPUTER_THINKING_SECONDS = /^Using computer\s*·\s*Thinking\s*\((\d+s)\)(?:…|\.\.\.)?$/i;
    const RE_CLICK_TO_LOAD_AUDIO_FROM_HOST = /^Click to load audio from\s+(.+)$/i;
    const RE_CLICK_TO_LOAD_VIDEO_FROM_HOST = /^Click to load video from\s+(.+)$/i;
    const RE_CLICK_TO_LOAD_FROM_HOST = /^Click to load from\s+(.+)$/i;
    const RE_PRICE_PER_MILLION_TOKENS = /^(Input|Output|Cache):\s*(.+?)\s*\/\s*1M tokens$/i;
    const RE_ALSO_SAVED_IN_PROJECT = /^Also saved in\s+(.+)$/i;
    const RE_NEW_SURFACE_WORKSPACE = /^New\s+(.+?)\s+Workspace$/i;

    const EN_DURATION_UNITS = {
      d: 'daysCount',
      day: 'daysCount',
      days: 'daysCount',
      h: 'hoursCount',
      hr: 'hoursCount',
      hrs: 'hoursCount',
      hour: 'hoursCount',
      hours: 'hoursCount',
      m: 'minutesCount',
      min: 'minutesCount',
      mins: 'minutesCount',
      minute: 'minutesCount',
      minutes: 'minutesCount',
      s: 'secondsCount',
      sec: 'secondsCount',
      secs: 'secondsCount',
      second: 'secondsCount',
      seconds: 'secondsCount'
    };

    /** `3 days and 4 hours` / `2d` → 本地化时长，单位缺失时原样返回。 */
    function formatEnDuration(raw) {
      const src = String(raw || '').trim();
      if (!src) return src;
      let out = src;
      const parts = src.split(/\s+and\s+|,\s*/i);
      const localized = [];
      for (let i = 0; i < parts.length; i += 1) {
        const hit = parts[i].trim().match(/^(\d+)\s*([a-z]+)$/i);
        if (!hit) return src;
        const key = EN_DURATION_UNITS[hit[2].toLowerCase()];
        if (!key || typeof L[key] !== 'function') return src;
        localized.push(L[key](hit[1]));
      }
      if (localized.length > 0) out = localized.join(L.ephemeralConjCount || '和 ');
      return out;
    }

    const RE_EPHEMERAL_SUMMARY =
      /^(Explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|Ran\s+(?:\d+\s+)?commands?|Edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?)(?:,\s*(explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|ran\s+(?:\d+\s+)?commands?|edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?))*$/i;
    const RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE =
      /^(explored|edited|ran)\s+(?:(\d+)\s+)?(files?|artifacts?|commands?)(?:\s+and\s+(?:(\d+)\s+)?(files?|artifacts?|commands?))?$/i;
    function formatEphemeralObjectZh(count, noun) {
      const lowNoun = String(noun || '').toLowerCase();
      if (count) return count + ' ' + (L.ephemeralCountNoun[lowNoun] || noun);
      return L.ephemeralBareNoun[lowNoun] || noun;
    }
    const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
    const RE_EPHEMERAL_PATH_OR_CODE = /[\/\\_`"'~*@#<>[\]{}=+$]|\.\w|\.\*/;
    const RE_EPHEMERAL_SINGLE_IDENT = /^(?:[A-Z0-9_]{2,}|[a-z]+[A-Z][a-zA-Z0-9]*|[a-z0-9]+[-_][a-z0-9_-]+)$/;
    function isEphemeralCodeOrPathTarget(obj) {
      if (!obj) return false;
      if (RE_EPHEMERAL_PATH_OR_CODE.test(obj)) return true;
      if (!/\s/.test(obj) && RE_EPHEMERAL_SINGLE_IDENT.test(obj)) return true;
      return false;
    }
    function translateEphemeralActive(trimmed, contextEl) {
      if (isInHeaderOrBreadcrumb(contextEl)) return null;
      const mActive = trimmed.match(RE_EPHEMERAL_ACTIVE);
      if (!mActive) return null;
      const obj = mActive[2].trim();
      const noun = L.ephemeralActiveNoun[obj.toLowerCase()];
      if (noun) return L.ephemeralActiveVerb[mActive[1]] + noun;
      if (isEphemeralCodeOrPathTarget(obj)) {
        return L.ephemeralActiveVerb[mActive[1]] + ' ' + obj;
      }
      return null;
    }
    const RE_FILE_ACTION =
      /^(Analyzed|Analyzing|Editing|Edited|Creating|Created|Updating|Updated|Deleting|Deleted|Reading|Writing|Wrote|Listing|Listed|Checking|Checked|Viewing|Viewed|Exploring|Invoking|Invoked|Starting|Started|Running)\s+(Task Logs?|[^\r\n]+?\.[a-z0-9]{1,8}(?:\s+#L\d+(?:-\d+)?)?)$/i;
    const RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;
    const RE_DELETED_RECORDINGS = /^Deleted\s+(\d+)\s+recordings?\s*\(([\d.]+\s*MB)\)$/i;
    const RE_DELETE_RECORDINGS_CONFIRM =
      /^This deletes\s+(\d+)\s+call recordings?\s*\(([\d.]+\s*MB)\)\s+from your machine\.\s*You can't undo this\.$/i;
    const RE_USED_LIMIT = /^You have used (some|all|most) of your (weekly|5-hour|five-hour|daily) limit,?\s*it will fully refresh in (.*)\.?$/i;
    const RE_NOT_USED_LIMIT = /^You have not used any of your (weekly|5-hour|five-hour|daily) limit\.?$/i;
    const RE_QUOTA_RESET_SWITCH =
      /^Your quota for (.+?) will reset on (.+?)\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_REACHED_SWITCH =
      /^Your quota for (.+?) has been reached\.\s*Switch to another available model to continue\.?$/i;
    const RE_QUOTA_NEED_CREDITS =
      /^You need (?:at least (\d+)|more) AI Credits to send messages\.\s*To continue using (.+?) now, purchase more AI Credits\.?\s*/i;
    const RE_QUOTA_BASELINE_REFRESH =
      /^Your plan['’]s baseline quota will refresh on (.+?)\.(?=\s|$)\s*/i;
    const RE_QUOTA_ENABLE_OVERAGES =
      /^To continue using (.+?) now, enable AI Credit overages\.(?=\s|$)\s*/i;
    const RE_QUOTA_UPGRADE_PLAN =
      /^You can upgrade to a (higher )?Google AI (Ultra|Pro) plan to receive (higher|the highest) rate limits\.?$/i;

    const RE_SWARM_FROM = /^From\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_TO = /^To\s+(@?[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
    const RE_SWARM_OF_TASKS_DONE = /^(\d+)\s+of\s+(\d+)(?:\s+(?:tasks?|steps?))?\s+done$/i;
    const RE_SWARM_OF_DONE = /^(\d+)\s+of\s+(\d+)\s+done$/i;
    const RE_SWARM_THREADS_OPEN = /^(\d+)\s+threads?\s+open$/i;
    const RE_SWARM_WAITING_ON = /^Waiting on\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_WORKING_FOR = /^Working for\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_UP_NEXT = /^Up next\s*·\s*(.+)$/i;
    const RE_SWARM_EXPORTING_PCT = /^Exporting\s+(\d+(?:\.\d+)?)%$/i;
    const RE_SWARM_RENDERING_FILE = /^Rendering\s+([^\r\n/\\]+\.[a-z0-9]{1,10})(?:…|\.\.\.)$/i;
    const RE_SWARM_DOWNLOAD_FILE = /^Download\s+([^\r\n/\\]+\.[a-z0-9]{1,10})$/i;
    const RE_SWARM_SHOW_EARLIER_POSTS = /^Show\s+(\d+)\s+earlier\s+posts?\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_LOADING_EARLIER_POSTS = /^Loading earlier posts(?:…|\.\.\.)\s*\((\d+)\s+older\)$/i;
    const RE_SWARM_OPEN_HANDLE = /^Open\s+(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/i;
    const RE_SWARM_GOTO_SEQ = /^Go to #(\d+) on the Board$/i;
    const RE_SUFFIX_DEFAULT = / \(default\)$/i;
    const RE_SUFFIX_EXPERIMENTAL = / \(experimental\)$/i;

    const RE_INSTALL_X = /^Install\s+([^\r\n]{1,80})$/;
    const RE_DETAILS_FOR_X = /^Details for\s+([^\r\n]{1,80})$/;
    const RE_MORE_ACTIONS_FOR_X = /^More actions for\s+([^\r\n]{1,80})$/;
    const RE_FIX_WITH_AGENT_X = /^Fix with Agent:\s*(.+)$/i;
    const RE_SEE_MORE_IN_X = /^See more in\s+([^\r\n]{1,80})$/;
    const RE_PLUGINS_IN_X = /^Plugins in\s+([^\r\n]{1,80})$/;
    const RE_FILTER_SKILLS_X = /^Filter skills and rules:\s*(.+)$/i;

    const RE_ARIA_BRANCH = /^Branch, current:\s*(.*)$/i;
    const RE_ARIA_PROJECT = /^Select project(?:, current)?:\s*(.*)$/i;
    const RE_ARIA_LOCATION = /^(?:Where the agent runs, current|Select location(?:, current)?):\s*(.*)$/i;
    const RE_ARIA_VERSION = /^Version\s+([\d.]+(?:\s*·\s*\S+)?)$/i;
    const RE_ARIA_MODEL = /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*(.*)$/i;
    const RE_ARIA_PERM_SEL =
      /^(?:(?:Permission mode|Agent permissions preset)\s+selector(?:,\s*current)?|(?:Permission mode|Agent permissions preset),\s*current):\s*(.*)$/i;
    const RE_ARIA_PERM_FIXED = /^(?:Permission mode|Agent permissions preset):\s*([^,(]+?)(?:\s*(?:,\s*(.+?)|\(([^)]+)\)))?$/i;
    const RE_ARIA_TURN = /^(?:Conversation turn\s+(\d+)\s+by\s+(User|Agent|Assistant)|Turn\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_LOAD_OLDER = /^(?:Load\s+(\d+)\s+older\s+turns?.*|Load older messages,\s*showing\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_YOUR_PLAN = /^Your Plan:\s*([^\r\n]{1,80})$/i;
    const RE_AVAILABLE_AI_CREDITS = /^Available AI Credits:\s*([^\r\n]{1,40})$/i;
    const RE_EXITED_CODE_ONLY = /^Exited with code\s+(-?\d+)(\.)?$/i;
    const RE_SUMMARY_EXITED_CODE = /^([^\r\n]{1,220}?)\s*·\s*Exited with code\s+(-?\d+)$/;
    const RE_STARTED_SIDE_QUOTE = /^Started\s+(from|during)\s+[“"](.+)[”"]$/;

    /* Antigravity 2.41.x — 插件环境、迁移导入、上传限制、权限详情与排队管理 */
    const RE_ATTACH_UP_TO_FILES = /^You can attach up to (\d+) files? per message\.?$/i;
    const RE_FILE_EXCEEDS_UPLOAD = /^This file exceeds the ([^\r\n]{1,32}) upload limit\.?$/i;
    const RE_COMBINED_EXCEEDS = /^Combined attachments can['’]t exceed ([^\r\n]{1,32}) per message\.?$/i;
    const RE_FOLDER_EXCEEDS_FILES = /^The folder "([^\r\n]{1,120})" exceeds the (\d+) file upload limit\.?$/i;
    const RE_FOLDER_EXCEEDS_SIZE = /^The folder "([^\r\n]{1,120})" exceeds the ([^\r\n]{1,32}) upload limit\.?$/i;
    const RE_FOLDER_NESTED_DEEPER = /^The folder "([^\r\n]{1,120})" is nested deeper than (\d+) levels?\.?$/i;
    const RE_DIRECT_UPLOAD_LIMITS =
      /^Direct upload limits:\s*up to (\d+) files? and ([^\r\n]{1,32}) per message, or (\d+) files? per folder\.?$/i;
    const RE_FOUND_ON_COMPUTER = /^Found ([^\r\n]{1,160}) on this computer\.?$/;
    const RE_IMPORT_RULES_COUNT = /^(\d+)\s+rule items? from selected apps$/i;
    const RE_IMPORT_SKILLS_MCP_COUNT =
      /^(\d+)\s+(?:skill, MCP server, or tool|skills, MCP servers, and tools) from selected apps$/i;
    const RE_IMPORT_SESSIONS_COUNT = /^(\d+)\s+recent local sessions? from the last 30 days$/i;
    const RE_ITEMS_SELECTED = /^(\d+)\s+items? selected$/i;
    const RE_IMPORTED_N_ITEMS = /^Imported (\d+) items? into Antigravity\.?$/i;
    const RE_CHATS_ALREADY_IMPORTED =
      /^(\d+)\s+chats? (?:was|were) already imported and (?:was|were) skipped\.?$/i;
    const RE_ROOT_ITEMS_READY_IMPORT = /^([^\r\n]{1,120})\s*·\s*(\d+)\s+items? ready to import$/i;
    const RE_PLUGINS_ENV = /^Plugins environment:\s*([^\r\n]{1,80}?)(?:\s+(\(Offline\)))?$/;
    const RE_ENV_OFFLINE_OR_UNAVAIL = /^([^\r\n]{1,80})\s+is\s+(offline|unavailable)\.?$/i;
    const RE_SWITCH_TO_ENV = /^Switch to\s+([^\r\n]{1,80})$/;
    const RE_TAKE_CONTROL_OF = /^Take control of\s+([^\r\n]{1,100})$/;
    const RE_BLOCKED_BY_ORG_POLICY = /^([^\r\n]{1,100})\s+blocked by organization policy$/i;
    const RE_REORDER_MSG = /^Reorder:\s*([^\r\n]{1,160})$/;
    const RE_HOOK_TOOLS_LIST = /^Tools:\s*([^\r\n]{1,200})$/;
    const RE_PERM_COMMAND = /^Command:\s*([^\r\n]{1,200})$/;
    const RE_SETTINGS_TITLE_BAR = /^Settings\s*-\s*([^\r\n]{1,80})$/;
    const RE_SIGN_IN_FROM_PANEL = /^Sign in from the ([^\r\n]{1,60}) panel\.?$/;
    const RE_SIGN_IN_TO_USE = /^Sign in to use ([^\r\n!]{1,60})!$/;
    const RE_OPEN_NAMED_PANEL = /^Open ([^\r\n]{1,60}) panel$/;
    const RE_WINDOW_MINIMIZED = /^(.+?)\s+is minimized$/;

    /* Antigravity 2.43.x / langpack v1.14.0 动态模板规则 */
    const RE_HIT_5H_LIMIT_WEEKLY_NA =
      /^You have hit your 5-hour limit,\s*so the weekly limit does not currently apply\.\s*Your 5-hour limit will refresh in\s+(.+?)\.?$/i;
    const RE_HIT_5H_LIMIT_REFRESH = /^You have hit your 5-hour limit,\s*it will refresh in\s+(.+?)\.?$/i;
    const RE_HIT_WEEKLY_LIMIT_5H_NA =
      /^You have hit your weekly limit,\s*the 5-hour limit does not currently apply\.\s*Your weekly limit will fully refresh in\s+(.+?)\.?$/i;
    const RE_HIT_WEEKLY_LIMIT_REFRESH = /^You have hit your weekly limit,\s*it refreshes in\s+(.+?)\.?$/i;
    const RE_DAILY_LIMIT_REFRESHES_IN = /^Your daily limit refreshes in\s+(.+?)\.?$/i;
    const RE_HIT_LIMIT_CREDITS =
      /^You have hit your\s+(weekly|5-hour)\s+limit,\s*it\s+(?:will\s+)?refresh(?:es)?\s+in\s+([^\r\n]{1,80}?)\.\s*If on a supported paid plan,\s*you can use AI credits in the interim(\s+or upgrade to a higher tier)?\.?$/i;
    const RE_HIT_LIMIT_PAYG =
      /^You have hit your\s+(weekly|5-hour)\s+limit,\s*it\s+(?:will\s+)?refresh(?:es)?\s+in\s+([^\r\n]{1,80}?)\.\s*Contact your administrator for pay-as-you-go overages\.?$/i;
    const RE_AGENTS_IN_APP_CAN_ACT =
      /^Agents in\s+(.+?)\s+can act and make changes on your behalf\.\s*Review and verify their actions before relying on the results\.?$/i;
    const RE_ADJUST_PREFS_NO_ADS =
      /^Adjust preferences and agent behavior in Settings and add plugins from the Marketplace\.\s*(.+?)\s+doesn['’]t show ads,\s*and advertisers don['’]t influence responses\.?$/i;
    const RE_HELP_US_IMPROVE_APP = /^Help us improve\s+(.+?)\.?$/i;
    const RE_GET_EMAILS_ABOUT_APP =
      /^Get emails with newsletters,\s*tips,\s*and other updates about\s+(.+?)\.?$/i;
    const RE_UPDATE_BUNDLE_ADD_REMOVE = /^Update\s*\(\+(\d+),\s*-(\d+)\)$/i;
    const RE_UPDATE_BUNDLE_ADD = /^Update\s*\(\+(\d+)\)$/i;
    const RE_UPDATE_BUNDLE_REMOVE = /^Update\s*\(-(\d+)\)$/i;
    const RE_UPDATE_TO_VERSION = /^Update to\s+(v?\d[\w.+-]*)$/i;
    const RE_BRANCH_NO_LONGER_EXISTS = /^Branch\s+(.+?)\s+no longer exists\.?$/i;
    const RE_BROWSER_BLOCKED_DOWNLOAD_OF = /^The browser blocked the download of\s+(.+?)\.?$/i;
    const RE_ARCHIVE_TARGET = /^Archive\s+(Project|Workspace|Conversation|Agent|Folder)$/i;
    const RE_PLUGINS_SYNCED = /^(\d+)\s+plugins?\s*·\s*Synced\s+([^\r\n]{1,64})$/i;
    const RE_PLUGINS_MAINTAINED = /^(\d+)\s+plugins?\s*·\s*Maintained by\s+([^\r\n]{1,120})$/i;
    const RE_MODELS_WITHIN_GROUP = /^Models within this group:\s*(.+)$/;
    const RE_PLAYBACK_SPEED = /^Playback speed\s+([^\r\n]{1,24})$/i;
    const RE_VIEW_N_COMMENTS = /^View\s+(all\s+)?(\d+)\s+comments?$/i;
    const RE_STOP_ALL_N_ITEMS = /^Stop all\s+(\d+)\s+items?$/i;
    const RE_SUBAGENT_COLON = /^Subagent:\s*([^\r\n]{1,160})$/;
    const RE_MARKETPLACE_COLON = /^Marketplace:\s*([^\r\n]{1,120})$/;
    const RE_ENVIRONMENT_COLON = /^Environment:\s*([^\r\n]{1,120})$/;
    const RE_IMPORT_FROM_APP = /^Import from\s+([^\r\n]{1,80})$/;

    function mapLocationTerm(rawName) {
      const locName = String(rawName || '').trim();
      const locLow = locName.toLowerCase();
      if (locLow === 'this computer') return L.ariaThisComputer;
      if (locLow === 'cloud') return L.ariaCloud;
      if (locLow === 'remote') return L.ariaRemote;
      return lookupTermOrSelf(locName);
    }

    function translatePermContextDynamic(raw, trimmed, contextEl) {
      if (!contextEl || typeof contextEl.closest !== 'function' || trimmed.length > 240) return null;
      const permSurface = contextEl.closest(
        '[data-testid^="inline-permission-scope-"], [data-testid="inline-permission-card"], [data-testid="declared-permissions-modal"], [data-testid="workspace-trust-modal"], [data-testid="external-link-confirm-modal"], [data-testid="plugin-grant-card"], [data-testid="computer-permissions-card"], [data-testid="computer-confirmation-card"], [role="dialog"], [role="alertdialog"]'
      );
      if (!permSurface) return null;
      const mTrustProj = trimmed.match(RE_TRUST_FOLDERS_IN);
      if (mTrustProj) return replaceTrimmed(raw, trimmed, L.trustFoldersIn(mTrustProj[1].trim()));
      const mRevPerm = trimmed.match(RE_REVIEW_PERMS_FOR);
      if (mRevPerm) return replaceTrimmed(raw, trimmed, L.reviewPermsFor(mRevPerm[1].trim()));
      const mSetUp = trimmed.match(RE_SET_UP);
      if (mSetUp) return replaceTrimmed(raw, trimmed, L.setUp(mSetUp[1].trim()));
      const mAgentsBy = trimmed.match(RE_AGENTS_CREATED_BY);
      if (mAgentsBy) return replaceTrimmed(raw, trimmed, L.agentsCreatedBy(mAgentsBy[1].trim()));
      const mAlwaysOpen = trimmed.match(RE_ALWAYS_OPEN_LINKS);
      if (mAlwaysOpen) return replaceTrimmed(raw, trimmed, L.alwaysOpenLinks(mAlwaysOpen[1]));
      const mConflictAsk = trimmed.match(RE_CONFLICTS_ASK_PERM);
      if (mConflictAsk) return replaceTrimmed(raw, trimmed, L.conflictsAskPerm(mConflictAsk[1].trim()));
      const mReqManual = trimmed.match(RE_REQUIRES_MANUAL_CONFIRM);
      if (mReqManual) return replaceTrimmed(raw, trimmed, L.requiresManualConfirm(mReqManual[1].trim()));
      const mWantsRun = trimmed.match(RE_WANTS_TO_RUN);
      if (mWantsRun) return replaceTrimmed(raw, trimmed, L.wantsToRun(mWantsRun[1].trim()));
      const mAlreadySaved = trimmed.match(RE_ALREADY_SAVED_IN);
      if (mAlreadySaved) return replaceTrimmed(raw, trimmed, L.alreadySavedIn(lookupTermOrSelf(mAlreadySaved[1].trim())));
      const mAllowDyn = trimmed.match(RE_ALLOW_DYN);
      if (mAllowDyn && !lookupRawDict(trimmed)) {
        const actRaw = mAllowDyn[1].trim();
        const actCap = actRaw ? actRaw.charAt(0).toUpperCase() + actRaw.slice(1) : '';
        const actZh = (
          lookupRawDict(actRaw) ||
          lookupRawDict(actRaw + '.') ||
          (actCap && (lookupRawDict(actCap) || lookupRawDict(actCap + '.'))) ||
          actRaw
        ).replace(/[。.]+$/, '');
        return replaceTrimmed(raw, trimmed, L.allowDyn(actZh));
      }
      return null;
    }

    function translateEphemeralClause(clause) {
      const low = clause.trim().toLowerCase();
      if (L.ephemeralClause[low]) return L.ephemeralClause[low];
      const mCount = low.match(RE_EPHEMERAL_DUAL_OR_COUNT_CLAUSE);
      if (mCount) {
        const verb = L.ephemeralCountVerb[mCount[1]] || mCount[1];
        const firstObj = formatEphemeralObjectZh(mCount[2], mCount[3]);
        const head = mCount[2] ? verb + ' ' + firstObj : verb + firstObj;
        if (!mCount[5]) return head;
        const secondObj = formatEphemeralObjectZh(mCount[4], mCount[5]);
        return head + (mCount[4] ? L.ephemeralConjCount : L.ephemeralConjBare) + secondObj;
      }
      return clause.trim();
    }

    function formatQuotaModelZh(rawModel) {
      const m = String(rawModel || '').trim();
      return !m || /^this model$/i.test(m) ? L.thisModel : m;
    }

    function formatQuotaUpgradeZh(mUp) {
      return L.quotaUpgradePlan(Boolean(mUp[1]), mUp[2], mUp[3].toLowerCase() === 'the highest');
    }

    function translateQuotaExhaustedZh(trimmed) {
      if (
        !trimmed ||
        (!trimmed.includes('quota') && !trimmed.includes('AI Credit') && !trimmed.includes('Google AI '))
      ) {
        return null;
      }
      const mUpStandalone = trimmed.match(RE_QUOTA_UPGRADE_PLAN);
      if (mUpStandalone) {
        return formatQuotaUpgradeZh(mUpStandalone);
      }
      const mReset = trimmed.match(RE_QUOTA_RESET_SWITCH);
      if (mReset) {
        return L.quotaResetSwitch(formatQuotaModelZh(mReset[1]), mReset[2].trim());
      }
      const mReached = trimmed.match(RE_QUOTA_REACHED_SWITCH);
      if (mReached) {
        return L.quotaReachedSwitch(formatQuotaModelZh(mReached[1]));
      }

      let rest = trimmed;
      const parts = [];

      const mCredits = rest.match(RE_QUOTA_NEED_CREDITS);
      if (mCredits) {
        const needPart = mCredits[1] ? L.quotaAtLeast(mCredits[1]) : L.quotaMore;
        parts.push(L.quotaNeedCredits(needPart, formatQuotaModelZh(mCredits[2])));
        rest = rest.slice(mCredits[0].length);
      }

      const mRefresh = rest.match(RE_QUOTA_BASELINE_REFRESH);
      if (mRefresh) {
        parts.push(L.quotaBaselineRefresh(mRefresh[1].trim()));
        rest = rest.slice(mRefresh[0].length);
      }

      const mOver = rest.match(RE_QUOTA_ENABLE_OVERAGES);
      if (mOver) {
        parts.push(L.quotaEnableOverages(formatQuotaModelZh(mOver[1])));
        rest = rest.slice(mOver[0].length);
      }

      if (parts.length === 0) return null;

      rest = rest.trim();
      if (rest) {
        const exactRest = lookupRawDict(rest) ?? (rest.endsWith('.') ? lookupRawDict(rest.slice(0, -1)) : undefined);
        if (typeof exactRest === 'string') {
          parts.push(exactRest.endsWith('。') ? exactRest : exactRest + '。');
        } else {
          const mUp = rest.match(RE_QUOTA_UPGRADE_PLAN);
          if (mUp) {
            parts.push(formatQuotaUpgradeZh(mUp));
          } else {
            parts.push(rest);
          }
        }
      }
      return parts.join('');
    }

    function formatCompactDurationZh(str) {
      const s = String(str || '').trim();
      if (s === '<1m' || s === '< 1m') return L.lessThan1m;
      return s
        .replace(/(\d+)\s*d\b/gi, '$1 ' + L.unitDay)
        .replace(/(\d+)\s*h\b/gi, '$1 ' + L.unitHour)
        .replace(/(\d+)\s*m\b/gi, '$1 ' + L.unitMin)
        .replace(/(\d+)\s*s\b/gi, '$1 ' + L.unitSec)
        .replace(/\s+/g, ' ')
        .trim();
    }

    function formatAnyDurationZh(rawDur) {
      const src = String(rawDur || '').trim();
      if (!src) return src;
      const mRel = src.match(RE_REL_TIME);
      if (mRel) {
        const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
        return mRel[1] + ' ' + unit + L.ago;
      }
      const compact = formatCompactDurationZh(src);
      return compact !== src ? compact : formatEnDuration(src);
    }

    function formatUpdatedAtZh(datePart, timePart) {
      if (!datePart) return L.updatedAt + timePart.trim();
      const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (mEnDate) {
        const mNum = MONTH_SHORT_MAP[mEnDate[1].toLowerCase()];
        if (mNum) {
          return L.updatedAt + mNum + '月' + mEnDate[2] + '日 ' + timePart.trim();
        }
      }
      return L.updatedAt + datePart.trim() + ' ' + timePart.trim();
    }

    function isChatBodyExcluded(el) {
      if (!el || typeof el.closest !== 'function') return false;
      const userStep = el.closest('[data-testid="user-input-step"], [aria-label="User message"], [data-ag-orig-aria-label="User message"], [aria-label="用户消息"], [aria-label="使用者訊息"]');
      if (userStep && !el.closest('[data-testid="user-message-actions"], button, [role="button"], time')) {
        return true;
      }
      const agentResp = el.closest('[aria-label="Agent response"], [data-ag-orig-aria-label="Agent response"], [aria-label="智能体回复"], [aria-label="代理回覆"], [data-testid="agent-response"]');
      if (
        agentResp &&
        !el.closest(
          'button, [role="button"], [data-testid="cascade-system-message-toolbar"], [data-testid="cleared-step-notice"], .files-changed-header, [data-screenshot-volatile]'
        )
      ) {
        return true;
      }
      return false;
    }

    function isExcludedElement(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return true;
      if (immutableTextExclCache.get(el) === true) return true;
      if (batchSafeSet && batchSafeSet.has(el)) return false;
      if (el.closest(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
        if (el.isConnected) immutableTextExclCache.set(el, true);
        return true;
      }
      if (el.closest(EXCLUDE_SELECTOR)) {
        return true;
      }
      if (isChatBodyExcluded(el)) {
        return true;
      }
      if (batchSafeSet) batchSafeSet.add(el);
      return false;
    }

    function canTranslateElementAttrs(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (immutableContainerExclCache.get(el) === true) return false;
        if (el.closest(CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR)) {
          if (el.isConnected) immutableContainerExclCache.set(el, true);
          return false;
        }
        return FORM_ATTR_EXCLUDE_SELECTOR ? !el.closest(FORM_ATTR_EXCLUDE_SELECTOR) : true;
      }
      return !isExcludedElement(el, batchSafeSet);
    }

    function isInHeaderOrBreadcrumb(el) {
      return !!(el && el.closest && el.closest('header, [data-testid="breadcrumb-segment"]'));
    }

    const BUILTIN_PROJECT_HEADER_LABELS = new Set(['Standalone', 'Archived']);
    const BUILTIN_BREADCRUMB_LABELS = new Set(['Standalone', 'Archived', 'New Conversation', 'New conversation']);
    const CONTEXTUAL_SUPPRESS_SELECTOR =
      '[data-testid="project-header"]:not([data-project-icon="archived"]), [data-testid="conversation-group-header"], a[data-testid="breadcrumb-segment"][href*="project="], span[data-testid="breadcrumb-segment"], [data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"], [data-testid="workspace-name"], [data-testid="sidebar-project-title"]';
    const CONTEXTUAL_EXACT_KEYS = new Set([
      'Repo', 'Pin', 'Unpin', 'Plan', 'Default', 'View', 'Type', 'Actions', 'Machine', 'Blocked',
      'when working', 'in this project', 'in this workspace', 'Manage', 'Agents', 'People',
      'Finish signing in to', 'in your browser.', 'in your browser', 'Free', '% used', 'of',
      '% left', 'available',
      'Yes, allow downloads from', 'Yes, always allow downloads from', 'Yes, allow',
      'Yes, always allow', "Yes, and always allow '", "Yes, save rule for '",
      "' in this conversation", "' globally", "'", 'for this run', 'in this conversation',
      'Weekly', 'System', 'Follow', 'Latest', 'Strong', 'Raw', 'Board', 'Hive', 'New', 'Live',
      'Moving', 'Frames',
      'Yes', 'Apps', 'Table', 'Reorder', 'Details', 'Arguments', 'Runs', 'Sources', 'Queued',
      'Unpair', 'Authorize', 'Purchase', 'Updated', 'Removed', 'Turn', 'Accept', 'Annotate', 'Apply',
      'Browse', 'Click', 'Continue', 'Disable', 'Drag', 'Enable', 'Expand', 'Export', 'Fix', 'Install',
      'Merge', 'Move', 'Play', 'Read', 'Replace', 'Respond', 'Restart', 'Scroll', 'Stage', 'Start',
      'Trust', 'Untrust', 'Update', 'Upload', 'Verify', 'Wait', 'Write',
      'Revert', 'Finish', 'Format', 'Subtle', 'Basic', 'Synced'
    ]);

    /** 读取元素在当前翻译写入前的原始文本：优先查原文表，逐层回退到当前 nodeValue。 */
    function readElementOriginalText(el, depth) {
      if (!el) return '';
      const level = typeof depth === 'number' ? depth : 0;
      if (level > 6) return el.textContent || '';
      const kids = el.childNodes;
      if (!kids || typeof kids.length !== 'number') return el.textContent || '';
      let out = '';
      for (let i = 0; i < kids.length; i += 1) {
        const c = kids[i];
        if (!c) continue;
        if (c.nodeType === 3) {
          let raw = c.nodeValue;
          try {
            const rec = origTextMap && origTextMap.get(c);
            if (rec && typeof rec.origRaw === 'string') raw = rec.origRaw;
          } catch {
            /* 非 Live 节点：只能用当前值 */
          }
          out += raw || '';
        } else if (c.nodeType === 1) {
          out += readElementOriginalText(c, level + 1);
        }
      }
      return out || el.textContent || '';
    }

    function resolveContextualDictTranslation(trimmed, contextEl, baseVal, isAttr) {
      if (!contextEl || !contextEl.closest) return baseVal;
      if (trimmed === 'Repo') {
        return contextEl.closest('[data-testid="customize-group-by"]') ||
          contextEl.closest('[data-testid="customize-group-by-option-repo"]') ? L.ctxGroupRepo : null;
      }
      const isTruncatedTooltipMirror =
        Boolean(isAttr) &&
        typeof contextEl.textContent === 'string' &&
        contextEl.textContent.trim() === trimmed;
      const inSuppressScope = Boolean(contextEl.closest(CONTEXTUAL_SUPPRESS_SELECTOR));
      if (inSuppressScope) {
        if (!isAttr || isTruncatedTooltipMirror) {
          if (
            !BUILTIN_PROJECT_HEADER_LABELS.has(trimmed) &&
            contextEl.closest('[data-testid="project-header"]:not([data-project-icon="archived"])')
          ) {
            return null;
          }
          if (contextEl.closest('[data-testid="conversation-group-header"]')) {
            return null;
          }
          if (
            !BUILTIN_BREADCRUMB_LABELS.has(trimmed) &&
            contextEl.closest('a[data-testid="breadcrumb-segment"][href*="project="], span[data-testid="breadcrumb-segment"]')
          ) {
            return null;
          }
        }
        if (baseVal !== undefined && !/\s/.test(trimmed)) {
          if (
            contextEl.closest(
              '[data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"], [data-testid="workspace-name"], [data-testid="sidebar-project-title"]'
            )
          ) {
            return null;
          }
        }
      }
      if (!CONTEXTUAL_EXACT_KEYS.has(trimmed)) {
        if (
          baseVal === undefined &&
          trimmed.endsWith(' is minimized') &&
          contextEl.closest('[data-testid="computer-live-state-minimized"]')
        ) {
          const mMin = trimmed.match(RE_WINDOW_MINIMIZED);
          if (mMin) return L.windowMinimized(mMin[1].trim());
        }
        if (baseVal === undefined) {
          if (
            RE_ENV_OFFLINE_OR_UNAVAIL.test(trimmed) &&
            contextEl.closest('[data-testid="customizations-loading-state"], [data-testid="customizations-offline-state"]')
          ) {
            const mEnvState = trimmed.match(RE_ENV_OFFLINE_OR_UNAVAIL);
            if (mEnvState) {
              return L.envOfflineOrUnavail(mEnvState[1].trim(), mEnvState[2].toLowerCase() === 'offline');
            }
          }
          if (trimmed.startsWith('Switch to ') && contextEl.closest('[data-testid="customizations-offline-switch-button"]')) {
            const mSwitchEnv = trimmed.match(RE_SWITCH_TO_ENV);
            if (mSwitchEnv) return L.switchToEnv(mSwitchEnv[1].trim());
          }
        }
        return baseVal;
      }
      if (trimmed === 'Pin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return L.pinVerb;
      }
      if (trimmed === 'Unpin' && contextEl.closest('[data-testid="conversation-pin-menu-item"]')) {
        return L.unpinVerb;
      }
      if (trimmed === 'Plan' && (baseVal === '计划' || baseVal === '計畫') && contextEl.closest('[role="dialog"]')) {
        return L.ctxPlanDialog;
      }
      if (trimmed === 'Default') {
        if (contextEl.closest('[data-testid="permissions-default-tag"]')) {
          return L.ctxGlobalDefault;
        }
        if (contextEl.closest('[data-testid="permissions-preset-option-default"], [data-testid="permissions-selector-trigger"]')) {
          return L.ctxPermDefault;
        }
      }
      if (
        trimmed === 'View' &&
        (baseVal === '视图' || baseVal === '檢視') &&
        contextEl.closest('button') &&
        !contextEl.closest('[aria-haspopup], [role="menuitem"], [role="menu"], header')
      ) {
        return L.ctxViewBtn;
      }
      if (trimmed === 'Type' && (baseVal === '类型' || baseVal === '類型')) {
        let host = contextEl;
        while (host && host.tagName === 'SPAN' && readElementOriginalText(host).trim() === 'Type') {
          host = host.parentElement;
        }
        const hostBox = host && typeof host.closest === 'function' ? host.closest('p, div, span') || host : host;
        const origTxt = hostBox ? readElementOriginalText(hostBox) : contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (/\bType\b[\s\S]*\band select\b[\s\S]*generate a plan/i.test(origTxt) || /\/plan\b/i.test(origTxt)) {
          return L.ctxTypeVerb;
        }
      }
      if (trimmed === 'Actions' && (baseVal === '操作' || baseVal === '動作')) {
        const menuContainer = contextEl.closest('[role="menu"], [data-radix-popper-content-wrapper]');
        if (menuContainer && !contextEl.closest('[role="dialog"], [cmdk-list]')) {
          const mTxt = menuContainer.textContent || '';
          if (mTxt.includes('Mentions') || mTxt.includes('提及引用') || mTxt.includes('Add Context') || mTxt.includes('添加上下文')) {
            return L.ctxSlashActions;
          }
        }
      }
      if (trimmed === 'Machine' && (baseVal === '整机' || baseVal === '本機')) {
        const rowContainer = contextEl.closest('div') && contextEl.closest('div').parentElement;
        if (rowContainer && rowContainer.querySelector('[data-testid="new-sidecar-cloud-environment"]')) {
          return L.ctxMachineHost;
        }
      }
      if (trimmed === 'Blocked' && (baseVal === '已阻塞' || baseVal === '已封鎖') && !contextEl.closest('[data-testid="conversation-row-sidebar"]')) {
        const aria = contextEl.getAttribute ? contextEl.getAttribute('aria-label') || '' : '';
        if (aria.startsWith('Blocked') || contextEl.closest('[class*="destructive"]')) {
          return L.ctxBlockedRestricted;
        }
      }
      if (trimmed === 'when working') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限') || pTxt.includes('全域權限')) return L.ctxWhenWorking;
      }
      if ((trimmed === 'in this project' || trimmed === 'in this workspace') && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (
          pTxt.includes('Global Permissions') ||
          pTxt.includes('全局权限') ||
          pTxt.includes('全域權限') ||
          pTxt.includes('when working') ||
          pTxt.includes('适用于') ||
          pTxt.includes('適用於')
        ) {
          return trimmed === 'in this project' ? L.ctxInProject : L.ctxInWorkspace;
        }
      }
      if (
        trimmed === 'Manage' &&
        (baseVal === undefined || baseVal === L.ctxManage) &&
        (contextEl.closest(
          '[data-testid="composer-connectors-manage"], [data-testid="computer-stop-all-notice-manage"], [data-testid="browser-site-data-manage-button"]'
        ) ||
          (contextEl.closest('button') &&
            contextEl.closest('[role="dialog"]') &&
            /Your plan|当前套餐|当前方案|目前方案/i.test(
              (contextEl.closest('button').parentElement &&
                contextEl.closest('button').parentElement.parentElement &&
                contextEl.closest('button').parentElement.parentElement.textContent) ||
                ''
            )))
      ) {
        return L.ctxManage;
      }
      if (trimmed === 'Yes' && baseVal === undefined && contextEl.closest('[data-testid="home-migrate-card-yes"]')) {
        return L.ctxYes;
      }
      if (trimmed === 'Apps' && baseVal === undefined && contextEl.closest('[data-testid="settings-import-section"]')) {
        return L.ctxApps;
      }
      if (trimmed === 'Table' && baseVal === undefined && contextEl.closest('[data-testid="markdown-table-modal"]')) {
        return L.ctxTable;
      }
      if (trimmed === 'Reorder' && baseVal === undefined && contextEl.closest('[data-testid="queued-messages-list"]')) {
        return L.ctxReorder;
      }
      if (
        trimmed === 'Details' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="permission-mcp-server-header"], [data-testid="permission-tool-summary"], [data-testid="permission-details-toggle"]')
      ) {
        return L.ctxDetails;
      }
      if (
        baseVal === undefined &&
        contextEl.closest('[data-testid="automation-raw-args"], [data-testid="automation-raw-args-text"]')
      ) {
        if (trimmed === 'Arguments') return L.ctxArguments;
        if (trimmed === 'Runs') return L.ctxRuns;
      }
      if (trimmed === 'Sources' && baseVal === undefined && contextEl.closest('[data-testid="thinking-collapsible-content"]')) {
        return L.ctxSources;
      }
      if (
        trimmed === 'Queued' &&
        baseVal === undefined &&
        contextEl.closest('[data-testid="session-delivery-chip"], [data-testid="sidebar-agent-thread-mention-badge"]')
      ) {
        return L.ctxQueued;
      }
      if ((trimmed === 'Agents' || trimmed === 'People') && contextEl.closest('[data-testid="chat-mention-section-header"]')) {
        return trimmed === 'Agents' ? L.ctxMentionAgents : L.ctxMentionPeople;
      }
      if (
        (trimmed === 'Finish signing in to' || trimmed === 'in your browser.' || trimmed === 'in your browser') &&
        contextEl.closest('[data-testid="composer-connector-sign-in"]')
      ) {
        return trimmed === 'Finish signing in to' ? L.ctxFinishSignIn : L.ctxInYourBrowser;
      }
      if ((trimmed === 'Free' || trimmed === '% used' || trimmed === 'of') && contextEl.closest('[data-testid="context-usage-panel"]')) {
        if (trimmed === 'Free') return L.ctxWindowFree;
        return trimmed === 'of' ? '/' : '%' + L.ctxWindowPctUsed;
      }
      if (trimmed === '% left' && contextEl.closest('[data-testid="model-quota-panel"]')) {
        return '%' + L.pctLeft;
      }
      if (trimmed === 'available' && contextEl.closest('[data-testid="banked-resets-count"]')) {
        return L.bankedResetAvailable;
      }
      // 权限选择项被宿主拆成多个文本节点（“Yes, allow” + 目标 + “in this conversation”），
      // 单节点无法自行判定语境，必须回读整串原文。
      if (
        Number(contextEl.childElementCount) > 0 &&
        contextEl.closest('[data-testid="ask-question-option-text"], [data-testid="ask-question-option-hover-card"]')
      ) {
        const ps = L.permSplit;
        const fullOrig = readElementOriginalText(contextEl).trim();
        if (trimmed === 'Yes, allow downloads from') {
          return /in this conversation$/i.test(fullOrig) ? ps.allowDownloadsConvPrefix : ps.allowDownloadsRunPrefix;
        }
        if (trimmed === 'Yes, always allow downloads from') return ps.alwaysAllowDownloadsPrefix;
        if (trimmed === 'Yes, allow' && /in this conversation$/i.test(fullOrig)) return ps.allowConvPrefix;
        if (trimmed === 'Yes, always allow') return ps.alwaysAllowPrefix;
        if (trimmed === "Yes, and always allow '") {
          return /in this conversation$/i.test(fullOrig) ? ps.andAlwaysAllowConvPrefix : ps.andAlwaysAllowPrefix;
        }
        if (trimmed === "Yes, save rule for '") {
          return /globally$/i.test(fullOrig) ? ps.saveRuleGlobalPrefix : ps.saveRuleConvPrefix;
        }
        if (trimmed === "' in this conversation" && ps.quoteConvSuffix !== undefined) return ps.quoteConvSuffix;
        if (trimmed === "' globally" && ps.quoteGlobalSuffix !== undefined) return ps.quoteGlobalSuffix;
        if (trimmed === "'" && ps.quoteEndSuffix !== undefined) return ps.quoteEndSuffix;
        if (trimmed === 'for this run' && ps.forThisRunSuffix !== undefined) return ps.forThisRunSuffix;
        if (trimmed === 'in this conversation' && ps.inThisConvSuffix !== undefined) return ps.inThisConvSuffix;
      }
      if (
        !isAttr &&
        baseVal !== undefined &&
        ZH_CONTROL_ONLY_LABELS.has(trimmed) &&
        !contextEl.closest(ZH_CONTROL_CONTEXT_SELECTOR)
      ) {
        return null;
      }
      return baseVal;
    }

    const ZH_CONTROL_ONLY_LABELS = new Set([
      'Plan',
      'Weekly',
      'System',
      'Follow',
      'Latest',
      'Strong',
      'Raw',
      'Board',
      'Hive',
      'New',
      'Live',
      'Moving',
      'Frames',
      'Unpair',
      'Authorize',
      'Purchase',
      'Updated',
      'Removed',
      'Turn',
      'Accept',
      'Annotate',
      'Apply',
      'Browse',
      'Click',
      'Continue',
      'Disable',
      'Drag',
      'Enable',
      'Expand',
      'Export',
      'Fix',
      'Install',
      'Merge',
      'Move',
      'Play',
      'Read',
      'Replace',
      'Respond',
      'Restart',
      'Scroll',
      'Stage',
      'Start',
      'Trust',
      'Untrust',
      'Update',
      'Upload',
      'Verify',
      'Wait',
      'Write',
      'Revert',
      'Finish',
      'Format',
      'Subtle',
      'Basic',
      'Synced'
    ]);
    const ZH_CONTROL_CONTEXT_SELECTOR =
      'button, label, [role="button"], [role="menu"], [role="menubar"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="listbox"], [role="option"], [role="combobox"], [role="tab"], [role="radio"], [role="switch"], [role="tooltip"], [role="heading"], h1, h2, h3, h4, dt, th, legend, [role="dialog"], [role="alertdialog"]';

    function lookupRawDict(trimmed) {
      if (KEEP_UNTRANSLATED_EXACT.has(trimmed) || /^Orchestrator\s*\(/.test(trimmed)) return undefined;
      if (Object.prototype.hasOwnProperty.call(DICT, trimmed)) {
        return DICT[trimmed];
      }
      if (trimmed.indexOf(' ') !== -1) {
        return LOWER_DICT[trimmed.toLowerCase()];
      }
      return undefined;
    }

    function replaceTrimmed(raw, trimmed, replacement) {
      return raw.replace(trimmed, () => replacement);
    }

    function lookupTermOrSelf(rawTerm) {
      const t = String(rawTerm || '').trim();
      if (!t) return '';
      return lookupRawDict(t) || DICT[t.charAt(0).toUpperCase() + t.slice(1)] || t;
    }

    function computeTextTranslation(raw, contextEl, textNode) {
      if (!raw) return null;
      const trimmed = raw.trim();
      if (!trimmed || KEEP_UNTRANSLATED_EXACT.has(trimmed) || /^Orchestrator\s*\(/.test(trimmed)) return null;

      // Antigravity 2.40.x 权限作用域三段式按钮（React 拆分为 text + <strong>目标</strong> + text）：
      // 直接返回精确译文（含有意保留的前后空格或空串），不走 replaceTrimmed。
      if (contextEl && typeof contextEl.closest === 'function') {
        const permScopeBtn = contextEl.closest('[data-testid^="inline-permission-scope-"]');
        if (permScopeBtn) {
          const ps = L.permScope;
          if (trimmed === 'Yes, allow downloads from') return ps.allowDownloadsFrom;
          if (trimmed === 'Yes, always allow downloads from') return ps.alwaysAllowDownloadsFrom;
          if (trimmed === "Yes, save rule for '") return ps.saveRuleForOpen;
          if (trimmed === "Yes, and always allow '") return ps.andAlwaysAllowOpen;
          if (trimmed === 'Yes, always allow' && raw.endsWith(' ')) return ps.alwaysAllow;
          if (trimmed === 'Yes, allow' && raw.endsWith(' ')) return ps.allowCur;
          if (trimmed === 'for this run') return ps.forThisRun;
          if (trimmed === "' globally") return ps.globally;
          if (trimmed === 'in this conversation' || trimmed === "' in this conversation") {
            let leadText = '';
            for (let c = permScopeBtn.firstChild; c; c = c.nextSibling) {
              if (c.nodeType === 3 && c !== textNode) {
                const leadRec = origTextMap && origTextMap.get(c);
                const origLead = (leadRec && leadRec.origRaw) || c.nodeValue || '';
                if (origLead.trim()) {
                  leadText = origLead;
                  break;
                }
              }
            }
            if (!leadText) leadText = permScopeBtn.textContent || '';
            if (trimmed === 'in this conversation') {
              return /downloads from|允许从|允許從/i.test(leadText) ? ps.downloadCurConv : '';
            }
            return /save rule for|保存 '|儲存 '/i.test(leadText) ? ps.inConvSaveRule : ps.inConv;
          }
        }
      }

      // 1. O(1) dictionary exact lookup + sentence-case fallback + contextual disambiguation
      const rawHit = lookupRawDict(trimmed);
      if (rawHit === undefined && !RE_HAS_ALPHA.test(trimmed)) return null;
      let replacement = resolveContextualDictTranslation(trimmed, contextEl, rawHit, false);
      if (replacement === null) return null;
      if (typeof replacement !== 'string' && trimmed.endsWith('.')) {
        const stem = trimmed.slice(0, -1);
        const stemHit = lookupRawDict(stem);
        if (stemHit !== undefined || CONTEXTUAL_EXACT_KEYS.has(stem) || stem.endsWith(' is minimized')) {
          const withoutDot = resolveContextualDictTranslation(stem, contextEl, stemHit, false);
          if (withoutDot === null) return null;
          if (typeof withoutDot === 'string') {
            replacement = withoutDot.endsWith('。') ? withoutDot : withoutDot + '。';
          }
        }
      }
      if (typeof replacement === 'string') {
        // 拆分节点场景里有些片段（“for this run” / “in this conversation”）中文没有对应尾巴，
        // 必须返回空串把该文本节点清掉，不能回退成英文。
        if (replacement === '') return '';
        if (RE_HAS_CJK.test(replacement) && RE_PURE_ALPHA.test(raw)) {
          return replacement;
        }
        return replaceTrimmed(raw, trimmed, replacement);
      }

      // 2. Fast bailout when no ASCII letters exist
      if (!RE_HAS_ALPHA.test(trimmed)) return null;

      const isSwarmFrame = typeof IS_SWARM_PLUGIN_FRAME !== 'undefined' && IS_SWARM_PLUGIN_FRAME;

      // 3. Home screen dynamic greetings (from antigravity-zh-launcher)
      if (trimmed.length <= 120) {
        for (let gi = 0; gi < GREETING_PATTERNS.length; gi++) {
          const gm = trimmed.match(GREETING_PATTERNS[gi]);
          if (gm) {
            return raw.replace(trimmed, () => L.greetings[gi](gm[1] || ''));
          }
        }
      }

      // 4. Leading-char O(1) dispatched dynamic patterns
      const c0 = trimmed.charCodeAt(0);      if (c0 >= 48 && c0 <= 57) {
        const mPct = trimmed.match(RE_PCT_LEFT);
        if (mPct) return replaceTrimmed(raw, trimmed, mPct[1] + '%' + L.pctLeft);
        const mUsed = trimmed.match(RE_PCT_USED);
        if (mUsed) return replaceTrimmed(raw, trimmed, mUsed[1] + '%' + L.ctxWindowPctUsed);
        const mContextUsed = trimmed.match(RE_PCT_CONTEXT_USED);
        if (mContextUsed) return replaceTrimmed(raw, trimmed, L.ariaContextPctUsed(mContextUsed[1]));
        const mTokens = trimmed.match(RE_TOKENS_OF_TOKENS);
        if (mTokens) return replaceTrimmed(raw, trimmed, mTokens[1] + ' / ' + mTokens[2] + ' tokens');
        const mWinComb = trimmed.match(RE_WINDOW_LIMIT_COMBINED);
        if (mWinComb) {
          const u = UNIT_MAP_SHORT[mWinComb[2].toLowerCase()] || mWinComb[2];
          return raw.replace(trimmed, () => mWinComb[1] + ' ' + u + L.limitSuffix + '，' + formatCompactDurationZh(mWinComb[3]) + L.resetsAfter);
        }
        const mWin = trimmed.match(RE_WINDOW_LIMIT);
        if (mWin) {
          const u = UNIT_MAP_SHORT[mWin[2].toLowerCase()] || mWin[2];
          return raw.replace(trimmed, () => mWin[1] + ' ' + u + L.limitSuffix);
        }
        const mRel = trimmed.match(RE_REL_TIME);
        if (mRel) {
          const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
          return raw.replace(trimmed, () => mRel[1] + ' ' + unit + L.ago);
        }
        const mTasksDone = trimmed.match(RE_SWARM_OF_TASKS_DONE);
        if (mTasksDone) return replaceTrimmed(raw, trimmed, L.swarmOfTasksDone(mTasksDone[1], mTasksDone[2]));
        const mOfDone = trimmed.match(RE_SWARM_OF_DONE);
        if (mOfDone) return replaceTrimmed(raw, trimmed, L.swarmOfDone(mOfDone[1], mOfDone[2]));
        const mThreadsOpen = trimmed.match(RE_SWARM_THREADS_OPEN);
        if (mThreadsOpen) return replaceTrimmed(raw, trimmed, L.swarmThreadsOpen(mThreadsOpen[1]));
        if (RE_UPDATES_COUNT.test(trimmed)) return raw.replace(RE_UPDATES_COUNT, '$1' + L.updatesCount);
        const mSteps = trimmed.match(RE_STEPS_CHIP);
        if (mSteps) return replaceTrimmed(raw, trimmed, L.stepsChip(mSteps[1]));
        const mDays = trimmed.match(RE_DAYS_COUNT);
        if (mDays) return replaceTrimmed(raw, trimmed, L.daysCount(mDays[1]));
        const mSecs = trimmed.match(RE_SECONDS_COUNT);
        if (mSecs) return replaceTrimmed(raw, trimmed, L.secondsCount(mSecs[1]));
        if (RE_FILES_CHANGED.test(trimmed)) return raw.replace(RE_FILES_CHANGED, '$1' + L.filesChanged);
        const mToolsSignIn = trimmed.match(RE_TOOLS_SIGN_IN);
        if (mToolsSignIn) return replaceTrimmed(raw, trimmed, mToolsSignIn[1] + L.toolsSignIn);
        if (RE_TOOLS.test(trimmed)) return raw.replace(RE_TOOLS, '$1' + L.toolsCount);
        if (RE_DEMOTED.test(trimmed)) return raw.replace(RE_DEMOTED, '$1' + L.demotedCount);
        if (RE_EXCLUDED.test(trimmed)) return raw.replace(RE_EXCLUDED, '$1' + L.excludedCount);
        if (RE_TOOLS_EXCLUDED.test(trimmed)) return raw.replace(RE_TOOLS_EXCLUDED, '$1' + L.toolsExcluded);
        if (RE_ACTIVE_CONVS.test(trimmed)) return raw.replace(RE_ACTIVE_CONVS, '$1' + L.activeConvs);
        if (RE_PROJECTS_COUNT.test(trimmed)) return raw.replace(RE_PROJECTS_COUNT, '$1' + L.projectsCount);
        if (RE_CALLS_MB.test(trimmed)) return raw.replace(RE_CALLS_MB, '$1' + L.callsMb + '$2');
        const mBankedCountNum = trimmed.match(RE_BANKED_COUNT);
        if (mBankedCountNum) return replaceTrimmed(raw, trimmed, L.bankedResetsCount(mBankedCountNum[1]));
        const mInvitesCount = trimmed.match(RE_INVITES_COUNT);
        if (mInvitesCount) return replaceTrimmed(raw, trimmed, L.invitesCount(mInvitesCount[1]));
        const mProjInvCount = trimmed.match(RE_PROJECT_INVITATIONS_COUNT);
        if (mProjInvCount) return replaceTrimmed(raw, trimmed, L.projectInvitationsCount(mProjInvCount[1]));
        const mSubagentsCount = trimmed.match(RE_SUBAGENTS_COUNT);
        if (mSubagentsCount) return replaceTrimmed(raw, trimmed, L.subagentsCount(mSubagentsCount[1]));
        const mWaitingYou = trimmed.match(RE_WAITING_ON_YOU_COUNT);
        if (mWaitingYou) return replaceTrimmed(raw, trimmed, L.waitingOnYouCount(mWaitingYou[1]));
        const mModelsSelected = trimmed.match(RE_MODELS_SELECTED_COUNT);
        if (mModelsSelected) return replaceTrimmed(raw, trimmed, L.modelsSelectedCount(mModelsSelected[1]));
        const mImpRules = trimmed.match(RE_IMPORT_RULES_COUNT);
        if (mImpRules) return replaceTrimmed(raw, trimmed, L.importRulesCount(mImpRules[1]));
        const mImpSkills = trimmed.match(RE_IMPORT_SKILLS_MCP_COUNT);
        if (mImpSkills) return replaceTrimmed(raw, trimmed, L.importSkillsMcpCount(mImpSkills[1]));
        const mImpSess = trimmed.match(RE_IMPORT_SESSIONS_COUNT);
        if (mImpSess) return replaceTrimmed(raw, trimmed, L.importSessionsCount(mImpSess[1]));
        const mItemsSel = trimmed.match(RE_ITEMS_SELECTED);
        if (mItemsSel) return replaceTrimmed(raw, trimmed, L.itemsSelected(mItemsSel[1]));
        const mChatsSkip = trimmed.match(RE_CHATS_ALREADY_IMPORTED);
        if (mChatsSkip) return replaceTrimmed(raw, trimmed, L.chatsAlreadyImported(mChatsSkip[1]));
        const mPlugUpdAvail = trimmed.match(RE_PLUGIN_UPDATES_AVAILABLE);
        if (mPlugUpdAvail) return replaceTrimmed(raw, trimmed, L.pluginUpdatesAvailable(mPlugUpdAvail[1]));
        const mUpdAvailCnt = trimmed.match(RE_UPDATES_AVAILABLE_COUNT);
        if (mUpdAvailCnt) return replaceTrimmed(raw, trimmed, L.updatesAvailableCount(mUpdAvailCnt[1]));
        const mPlugAutoUpd = trimmed.match(RE_PLUGINS_AUTO_UPDATED);
        if (mPlugAutoUpd) return replaceTrimmed(raw, trimmed, L.pluginsAutoUpdated(mPlugAutoUpd[1]));
        const mAutoUpdSetup = trimmed.match(RE_AUTO_UPDATED_NEEDS_SETUP);
        if (mAutoUpdSetup) return replaceTrimmed(raw, trimmed, L.autoUpdatedNeedsSetup(mAutoUpdSetup[1], mAutoUpdSetup[2]));
        const mAutoUpdPlugSetup = trimmed.match(RE_AUTO_UPDATED_PLUGIN_NEEDS_SETUP);
        if (mAutoUpdPlugSetup) return replaceTrimmed(raw, trimmed, L.autoUpdatedPluginNeedsSetup(mAutoUpdPlugSetup[1]));
        const mAutoUpdCnt = trimmed.match(RE_AUTO_UPDATED_COUNT);
        if (mAutoUpdCnt) return replaceTrimmed(raw, trimmed, L.autoUpdatedCount(mAutoUpdCnt[1]));
        const mRemoteDevCnt = trimmed.match(RE_REMOTE_DEVICES_CONNECTED_COUNT);
        if (mRemoteDevCnt) return replaceTrimmed(raw, trimmed, L.remoteDevicesConnectedCount(mRemoteDevCnt[1]));
        const mPlugSync = trimmed.match(RE_PLUGINS_SYNCED);
        if (mPlugSync) return replaceTrimmed(raw, trimmed, L.pluginsSynced(mPlugSync[1], formatAnyDurationZh(mPlugSync[2])));
        const mPlugMaint = trimmed.match(RE_PLUGINS_MAINTAINED);
        if (mPlugMaint) return replaceTrimmed(raw, trimmed, L.pluginsMaintained(mPlugMaint[1], mPlugMaint[2].trim()));
        return null;
      }

      if (trimmed.includes('ready to import')) {
        const mReadyImp = trimmed.match(RE_ROOT_ITEMS_READY_IMPORT);
        if (mReadyImp) {
          return replaceTrimmed(raw, trimmed, L.rootItemsReadyImport(mReadyImp[1].trim(), mReadyImp[2]));
        }
      }
      if (trimmed.includes('blocked by organization policy')) {
        const mOrgBlock = trimmed.match(RE_BLOCKED_BY_ORG_POLICY);
        if (mOrgBlock) {
          return replaceTrimmed(raw, trimmed, L.blockedByOrgPolicy(mOrgBlock[1].trim()));
        }
      }

      /* Antigravity 2.43.x / langpack v1.14.0 动态文案 */
      {
        const mHitCred = trimmed.match(RE_HIT_LIMIT_CREDITS);
        if (mHitCred) {
          const typeZh = L.limitTypeMap[mHitCred[1].toLowerCase()] || mHitCred[1];
          return replaceTrimmed(raw, trimmed, L.hitLimitCredits(typeZh, formatAnyDurationZh(mHitCred[2]), Boolean(mHitCred[3])));
        }
        const mHitPayg = trimmed.match(RE_HIT_LIMIT_PAYG);
        if (mHitPayg) {
          const typeZh = L.limitTypeMap[mHitPayg[1].toLowerCase()] || mHitPayg[1];
          return replaceTrimmed(raw, trimmed, L.hitLimitPayg(typeZh, formatAnyDurationZh(mHitPayg[2])));
        }
        const mHit5hNa = trimmed.match(RE_HIT_5H_LIMIT_WEEKLY_NA);
        if (mHit5hNa) return replaceTrimmed(raw, trimmed, L.hit5hLimitWeeklyNa(formatAnyDurationZh(mHit5hNa[1])));
        const mHit5h = trimmed.match(RE_HIT_5H_LIMIT_REFRESH);
        if (mHit5h) return replaceTrimmed(raw, trimmed, L.hit5hLimitRefresh(formatAnyDurationZh(mHit5h[1])));
        const mHitWkNa = trimmed.match(RE_HIT_WEEKLY_LIMIT_5H_NA);
        if (mHitWkNa) return replaceTrimmed(raw, trimmed, L.hitWeeklyLimit5hNa(formatAnyDurationZh(mHitWkNa[1])));
        const mHitWk = trimmed.match(RE_HIT_WEEKLY_LIMIT_REFRESH);
        if (mHitWk) return replaceTrimmed(raw, trimmed, L.hitWeeklyLimitRefresh(formatAnyDurationZh(mHitWk[1])));
        const mDailyRef = trimmed.match(RE_DAILY_LIMIT_REFRESHES_IN);
        if (mDailyRef) return replaceTrimmed(raw, trimmed, L.dailyLimitRefreshesIn(formatAnyDurationZh(mDailyRef[1])));
        const mAgentsAct = trimmed.match(RE_AGENTS_IN_APP_CAN_ACT);
        if (mAgentsAct) return replaceTrimmed(raw, trimmed, L.agentsInAppCanAct(mAgentsAct[1].trim()));
        const mNoAds = trimmed.match(RE_ADJUST_PREFS_NO_ADS);
        if (mNoAds) return replaceTrimmed(raw, trimmed, L.adjustPrefsNoAds(mNoAds[1].trim()));
        const mHelpImp = trimmed.match(RE_HELP_US_IMPROVE_APP);
        if (mHelpImp) return replaceTrimmed(raw, trimmed, L.helpUsImproveApp(mHelpImp[1].trim()));
        const mGetMail = trimmed.match(RE_GET_EMAILS_ABOUT_APP);
        if (mGetMail) return replaceTrimmed(raw, trimmed, L.getEmailsAboutApp(mGetMail[1].trim()));
        const mUpdAR = trimmed.match(RE_UPDATE_BUNDLE_ADD_REMOVE);
        if (mUpdAR) return replaceTrimmed(raw, trimmed, L.updateBundleAddRemove(mUpdAR[1], mUpdAR[2]));
        const mUpdA = trimmed.match(RE_UPDATE_BUNDLE_ADD);
        if (mUpdA) return replaceTrimmed(raw, trimmed, L.updateBundleAdd(mUpdA[1]));
        const mUpdR = trimmed.match(RE_UPDATE_BUNDLE_REMOVE);
        if (mUpdR) return replaceTrimmed(raw, trimmed, L.updateBundleRemove(mUpdR[1]));
        const mUpdVer = trimmed.match(RE_UPDATE_TO_VERSION);
        if (mUpdVer) return replaceTrimmed(raw, trimmed, L.updateToVersion(mUpdVer[1].trim()));
        const mBranchGone = trimmed.match(RE_BRANCH_NO_LONGER_EXISTS);
        if (mBranchGone) return replaceTrimmed(raw, trimmed, L.branchNoLongerExists(mBranchGone[1].trim()));
        const mBlockedDl = trimmed.match(RE_BROWSER_BLOCKED_DOWNLOAD_OF);
        if (mBlockedDl) return replaceTrimmed(raw, trimmed, L.browserBlockedDownloadOf(mBlockedDl[1].trim()));
        const mArchTarget = trimmed.match(RE_ARCHIVE_TARGET);
        if (mArchTarget) return replaceTrimmed(raw, trimmed, L.archiveTarget(lookupTermOrSelf(mArchTarget[1])));
        const mModGroup = trimmed.match(RE_MODELS_WITHIN_GROUP);
        if (mModGroup) return replaceTrimmed(raw, trimmed, L.modelsWithinGroup(mModGroup[1].trim()));
        const mPbSpeed = trimmed.match(RE_PLAYBACK_SPEED);
        if (mPbSpeed) return replaceTrimmed(raw, trimmed, L.playbackSpeed(mPbSpeed[1].trim()));
        const mViewCmt = trimmed.match(RE_VIEW_N_COMMENTS);
        if (mViewCmt) return replaceTrimmed(raw, trimmed, L.viewComments(Boolean(mViewCmt[1]), mViewCmt[2]));
        const mStopAll = trimmed.match(RE_STOP_ALL_N_ITEMS);
        if (mStopAll) return replaceTrimmed(raw, trimmed, L.stopAllItems(mStopAll[1]));
        const mSubColon = trimmed.match(RE_SUBAGENT_COLON);
        if (mSubColon) return replaceTrimmed(raw, trimmed, L.subagentColon(mSubColon[1].trim()));
        const mMktColon = trimmed.match(RE_MARKETPLACE_COLON);
        if (mMktColon) return replaceTrimmed(raw, trimmed, L.marketplaceColon(mMktColon[1].trim()));
        const mEnvColon = trimmed.match(RE_ENVIRONMENT_COLON);
        if (mEnvColon) return replaceTrimmed(raw, trimmed, L.environmentColon(mEnvColon[1].trim()));
        const mImpFrom = trimmed.match(RE_IMPORT_FROM_APP);
        if (mImpFrom) return replaceTrimmed(raw, trimmed, L.importFromApp(mImpFrom[1].trim()));
      }

      /* Antigravity 2.40.x 增量文案：权限弹窗动态文案、模式/思考力度、邀请、侧边栏与 Subagent 计数。 */
      const permDyn = translatePermContextDynamic(raw, trimmed, contextEl);
      if (permDyn !== null) return permDyn;
      const mOutQuota = trimmed.match(RE_OUT_OF_QUOTA_RESETS_IN);
      if (mOutQuota) {
        const rawDur = mOutQuota[1].trim();
        let durZh = formatCompactDurationZh(rawDur);
        if (durZh === rawDur) durZh = formatEnDuration(rawDur);
        return replaceTrimmed(raw, trimmed, L.outOfQuotaResetsIn(durZh));
      }
      const mBackModes = trimmed.match(RE_BACK_TO_MODES_CHOOSE_MODEL);
      if (mBackModes) return replaceTrimmed(raw, trimmed, L.backToModesChooseModel(lookupTermOrSelf(mBackModes[1].trim())));
      const mChooseModelMode = trimmed.match(RE_CHOOSE_MODEL_FOR_MODE);
      if (mChooseModelMode) return replaceTrimmed(raw, trimmed, L.chooseModelForMode(lookupTermOrSelf(mChooseModelMode[1].trim())));
      const mModelsForMode = trimmed.match(RE_MODELS_FOR_MODE);
      if (mModelsForMode) return replaceTrimmed(raw, trimmed, L.modelsForMode(lookupTermOrSelf(mModelsForMode[1].trim())));
      const mThinkEffort = trimmed.match(RE_THINKING_EFFORT_FOR);
      if (mThinkEffort) return replaceTrimmed(raw, trimmed, L.thinkingEffortFor(lookupTermOrSelf(mThinkEffort[1].trim())));
      const mInvitedBy = trimmed.match(RE_INVITED_BY_USER);
      if (mInvitedBy) return replaceTrimmed(raw, trimmed, L.invitedByUser(mInvitedBy[1]));
      const mAcceptInv = trimmed.match(RE_ACCEPT_INVITATION_TO);
      if (mAcceptInv) return replaceTrimmed(raw, trimmed, L.acceptInvitationTo(lookupTermOrSelf(mAcceptInv[1].trim())));
      const mDeclineInv = trimmed.match(RE_DECLINE_INVITATION_TO);
      if (mDeclineInv) return replaceTrimmed(raw, trimmed, L.declineInvitationTo(lookupTermOrSelf(mDeclineInv[1].trim())));
      const mDeclinedInv = trimmed.match(RE_DECLINED_INVITE_TO);
      if (mDeclinedInv) return replaceTrimmed(raw, trimmed, L.declinedInviteTo(lookupTermOrSelf(mDeclinedInv[1].trim())));
      const mAddedSidebar = trimmed.match(RE_ADDED_TO_SIDEBAR);
      if (mAddedSidebar) return replaceTrimmed(raw, trimmed, L.addedToSidebar(lookupTermOrSelf(mAddedSidebar[1].trim())));
      const mHiddenSidebar = trimmed.match(RE_HIDDEN_FROM_SIDEBAR);
      if (mHiddenSidebar) return replaceTrimmed(raw, trimmed, L.hiddenFromSidebar(lookupTermOrSelf(mHiddenSidebar[1].trim())));
      const mHideSidebar = trimmed.match(RE_HIDE_FROM_SIDEBAR);
      if (mHideSidebar) return replaceTrimmed(raw, trimmed, L.hideFromSidebar(lookupTermOrSelf(mHideSidebar[1].trim())));
      const mShowSidebar = trimmed.match(RE_SHOW_IN_SIDEBAR);
      if (mShowSidebar) return replaceTrimmed(raw, trimmed, L.showInSidebar(lookupTermOrSelf(mShowSidebar[1].trim())));
      const mMoveConv = trimmed.match(RE_MOVE_CONV_TO_NAMED);
      if (mMoveConv) return replaceTrimmed(raw, trimmed, L.moveConvToNamed(lookupTermOrSelf(mMoveConv[1].trim())));
      const mWhereRuns = trimmed.match(RE_WHERE_AGENT_RUNS_CURRENT);
      if (mWhereRuns) return replaceTrimmed(raw, trimmed, L.whereAgentRunsCurrent(mapLocationTerm(mWhereRuns[1])));
      const mCheckedOut = trimmed.match(RE_CHECKED_OUT_IN);
      if (mCheckedOut) return replaceTrimmed(raw, trimmed, L.checkedOutIn(mCheckedOut[1].trim()));
      const mSortFilter = trimmed.match(RE_SORT_FILTER_CONVS_ACTIVE);
      if (mSortFilter) return replaceTrimmed(raw, trimmed, L.sortFilterConvsActive(mSortFilter[1]));
      const mControlsPerms = trimmed.match(RE_CONTROLS_PERMS_FOR_SURFACE);
      if (mControlsPerms) return replaceTrimmed(raw, trimmed, L.controlsPermsForSurface(lookupTermOrSelf(mControlsPerms[1].trim())));
      const mConfigAgent = trimmed.match(RE_CONFIGURE_AGENT_LOCAL_AND_SURFACE);
      if (mConfigAgent) return replaceTrimmed(raw, trimmed, L.configureAgentLocalAndSurface(lookupTermOrSelf(mConfigAgent[1].trim())));
      const mBlockedEmbed = trimmed.match(RE_BLOCKED_SLOW_EMBED_OPEN_IN);
      if (mBlockedEmbed) return replaceTrimmed(raw, trimmed, L.blockedSlowEmbedOpenIn(lookupTermOrSelf(mBlockedEmbed[1].trim())));
      const mSharedCallout = trimmed.match(RE_SHARED_CONTROL_CALLOUT_BODY);
      if (mSharedCallout) return replaceTrimmed(raw, trimmed, L.sharedControlCalloutBody(lookupTermOrSelf(mSharedCallout[1].trim())));
      const mMacPrivacy = trimmed.match(RE_CANT_ACCESS_MAC_PRIVACY);
      if (mMacPrivacy) return replaceTrimmed(raw, trimmed, L.cantAccessMacPrivacy(mMacPrivacy[1]));
      const mStartedSub = trimmed.match(RE_STARTED_SUBAGENTS);
      if (mStartedSub) return replaceTrimmed(raw, trimmed, L.startedSubagents(mStartedSub[1]));
      const mStartingSub = trimmed.match(RE_STARTING_SUBAGENTS);
      if (mStartingSub) return replaceTrimmed(raw, trimmed, L.startingSubagents(mStartingSub[1]));
      const mPermAction = trimmed.match(RE_PERM_ACTION);
      if (mPermAction) {
        const actKey = mPermAction[1].toLowerCase();
        return replaceTrimmed(raw, trimmed, L.permActionPrefix + (L.permActionLabels[actKey] || mPermAction[1]));
      }
      const mManagedBy = trimmed.match(RE_MANAGED_BY);
      if (mManagedBy) {
        const dot = trimmed.endsWith('.') ? L.sentencePeriod : '';
        return replaceTrimmed(raw, trimmed, L.managedBy(mManagedBy[1].trim(), mManagedBy[2].toLowerCase()) + dot);
      }
      const mWaitApprove = trimmed.match(RE_WAITING_APPROVAL);
      if (mWaitApprove) {
        const vKey = mWaitApprove[1].toLowerCase();
        const vZh = L.waitingApprovalVerbs[vKey] || mWaitApprove[1];
        return replaceTrimmed(raw, trimmed, L.waitingApproval(vZh, mWaitApprove[2] ? mWaitApprove[2].trim() : ''));
      }

      /* Antigravity 2.39 / 2.40.0 增量文案：首字母分布太散，统一在首字母分派前扫一遍。 */
      const mShowN = trimmed.match(RE_SHOW_N_MORE);
      if (mShowN) return replaceTrimmed(raw, trimmed, L.dynShowNMore(mShowN[1]));
      const mShowAll = trimmed.match(RE_SHOW_ALL_COUNT);
      if (mShowAll) return replaceTrimmed(raw, trimmed, L.showAllCount(mShowAll[1]));
      const mSkip = trimmed.match(RE_SKIP_COUNT);
      if (mSkip) return replaceTrimmed(raw, trimmed, L.skipCount(mSkip[1]));
      const mChanges = trimmed.match(RE_CHANGES_RELAUNCH);
      if (mChanges) return replaceTrimmed(raw, trimmed, L.changesTakeEffectRelaunch(mChanges[1].trim()));
      const mFailedRelaunch = trimmed.match(RE_FAILED_RELAUNCH);
      if (mFailedRelaunch) return replaceTrimmed(raw, trimmed, L.failedToRelaunch(mFailedRelaunch[1].trim()));
      const mApiKey = trimmed.match(RE_SAVED_GEMINI_KEY);
      if (mApiKey) return replaceTrimmed(raw, trimmed, L.savedApiKeyEndingIn(mApiKey[1].trim()));
      const mSaveRule = trimmed.match(RE_SAVE_RULE_ALLOW);
      if (mSaveRule) return replaceTrimmed(raw, trimmed, L.saveRuleAlwaysAllow(mSaveRule[1].trim()));
      const mPermTo = trimmed.match(RE_REQ_PERM_TO);
      if (mPermTo) {
        const act = L.permActions[mPermTo[1].toLowerCase()] || mPermTo[1];
        return replaceTrimmed(raw, trimmed, L.requestingPermTo(act, mPermTo[2] ? mPermTo[2].trim() : ''));
      }
      const mFromWfColon = trimmed.match(RE_FROM_WORKFLOW_COLON);
      if (mFromWfColon) return replaceTrimmed(raw, trimmed, L.fromWorkflow(mFromWfColon[1].trim()));
      const mFromWfParen = trimmed.match(RE_FROM_WORKFLOW_PAREN);
      if (mFromWfParen) return replaceTrimmed(raw, trimmed, L.fromWorkflow(mFromWfParen[1].trim()));
      const mYourSetting = trimmed.match(RE_YOUR_SETTING);
      if (mYourSetting) return replaceTrimmed(raw, trimmed, L.yourSurfaceSetting(lookupTermOrSelf(mYourSetting[1].trim())));
      const mBankedRedeemed = trimmed.match(RE_BANKED_REDEEMED);
      if (mBankedRedeemed) {
        return replaceTrimmed(
          raw,
          trimmed,
          L.bankedResetRedeemed(mBankedRedeemed[1].trim(), mBankedRedeemed[2].trim())
        );
      }
      const mBankedExpires = trimmed.match(RE_BANKED_EXPIRES);
      if (mBankedExpires) {
        return replaceTrimmed(
          raw,
          trimmed,
          L.bankedResetExpires(
            mBankedExpires[1].trim(),
            mBankedExpires[2].trim(),
            formatEnDuration(mBankedExpires[3].trim())
          )
        );
      }
      const mUpdateApp = trimmed.match(RE_UPDATE_APP_HOST);
      if (mUpdateApp) return replaceTrimmed(raw, trimmed, L.updateAppOnHost(mUpdateApp[1].trim()));

      const firstUpper = trimmed[0].toUpperCase();
      if (firstUpper === 'S') {
        const mSignIn = trimmed.match(RE_SIGN_IN_SURFACE);
        if (mSignIn) return replaceTrimmed(raw, trimmed, L.signInSurface(mSignIn[1].trim(), mSignIn[2]));
        const mSignInPanel = trimmed.match(RE_SIGN_IN_FROM_PANEL);
        if (mSignInPanel) return replaceTrimmed(raw, trimmed, L.signInFromPanel(mSignInPanel[1].trim()));
        const mSignInUse = trimmed.match(RE_SIGN_IN_TO_USE);
        if (mSignInUse) return replaceTrimmed(raw, trimmed, L.signInToUse(mSignInUse[1].trim()));
        const mSettingsBar = trimmed.match(RE_SETTINGS_TITLE_BAR);
        if (mSettingsBar && contextEl && contextEl.closest && contextEl.closest('[data-testid="settings-title-bar-text"]')) {
          const secRaw = mSettingsBar[1].trim();
          return replaceTrimmed(raw, trimmed, L.settingsTitleBar(lookupRawDict(secRaw) || secRaw));
        }
        if (RE_SEE_ALL.test(trimmed)) return raw.replace(RE_SEE_ALL, L.seeAll + ' ($1)');
        const mSeeMoreSkills = trimmed.match(RE_SEE_N_MORE_SKILLS);
        if (mSeeMoreSkills) return raw.replace(trimmed, () => L.dynSeeNMoreSkills(mSeeMoreSkills[1]));
        const mSeeMore = trimmed.match(RE_SEE_N_MORE);
        if (mSeeMore) return raw.replace(trimmed, () => L.dynSeeNMore(mSeeMore[1]));
        const mSeeMoreIn = trimmed.match(RE_SEE_MORE_IN_X);
        if (mSeeMoreIn) return raw.replace(trimmed, () => L.dynSeeMoreIn(lookupTermOrSelf(mSeeMoreIn[1])));
        if (RE_SHOW_BREAKDOWNS.test(trimmed)) return raw.replace(RE_SHOW_BREAKDOWNS, L.showBreakdowns + ' ($1)');
        const mSub = trimmed.match(RE_SHOW_MORE_SUBAGENTS);
        if (mSub) return raw.replace(trimmed, () => L.showMoreSubagents(mSub[1]));
        const mEarlierPosts = trimmed.match(RE_SWARM_SHOW_EARLIER_POSTS);
        if (mEarlierPosts) {
          return replaceTrimmed(raw, trimmed, L.swarmShowEarlierPosts(mEarlierPosts[1], mEarlierPosts[2]));
        }
        const mG = trimmed.match(RE_SEARCH_GOOGLE);
        if (mG) return raw.replace(trimmed, () => L.searchGoogle(mG[1]));
        const mSysDef = trimmed.match(RE_SYSTEM_DEFAULT_APP);
        if (mSysDef) return replaceTrimmed(raw, trimmed, L.systemDefaultApp(mSysDef[1].trim()));
        const mSearchDomFor = trimmed.match(RE_SEARCHING_DOMAIN_FOR);
        if (mSearchDomFor) return replaceTrimmed(raw, trimmed, L.searchingDomainFor(mSearchDomFor[1].trim(), mSearchDomFor[2]));
        const mSearchedDomFor = trimmed.match(RE_SEARCHED_DOMAIN_FOR);
        if (mSearchedDomFor) return replaceTrimmed(raw, trimmed, L.searchedDomainFor(mSearchedDomFor[1].trim(), mSearchedDomFor[2]));
        const mSetupReqCnt = trimmed.match(RE_SETUP_REQUIRED_UPDATING_COUNT);
        if (mSetupReqCnt) return replaceTrimmed(raw, trimmed, L.setupRequiredUpdatingCount(mSetupReqCnt[1]));
        const mSetupReqNamed = trimmed.match(RE_SETUP_REQUIRED_UPDATING_NAMED);
        if (mSetupReqNamed) return replaceTrimmed(raw, trimmed, L.setupRequiredUpdatingNamed(lookupTermOrSelf(mSetupReqNamed[1].trim())));
        const mSelWsCur = trimmed.match(RE_SELECT_WORKSPACE_CURRENT);
        if (mSelWsCur) return replaceTrimmed(raw, trimmed, L.selectWorkspaceCurrent(mSelWsCur[1].trim()));
        if (!isInHeaderOrBreadcrumb(contextEl)) {
          const mSearch = trimmed.match(RE_EPHEMERAL_ACTIVE);
          if (mSearch) {
            const noun = L.ephemeralActiveNoun[mSearch[2].toLowerCase()];
            const out = noun ? L.ephemeralActiveVerb[mSearch[1]] + noun : L.ephemeralActiveVerb[mSearch[1]] + ' ' + mSearch[2];
            return raw.replace(trimmed, () => out);
          }
        }
      } else if (firstUpper === 'P') {
        const mPluginsEnv = trimmed.match(RE_PLUGINS_ENV);
        if (mPluginsEnv) {
          const envRaw = mPluginsEnv[1].trim();
          const envZh = lookupRawDict(envRaw) || envRaw;
          return replaceTrimmed(raw, trimmed, L.pluginsEnv(envZh, Boolean(mPluginsEnv[2])));
        }
        const mDel = trimmed.match(RE_PERM_DELETE);
        if (mDel) return raw.replace(trimmed, () => L.permDelete(mDel[1], mDel[2]));
        const mPlugIn = trimmed.match(RE_PLUGINS_IN_X);
        if (mPlugIn) return raw.replace(trimmed, () => L.dynPluginsIn(lookupTermOrSelf(mPlugIn[1])));
      } else if (firstUpper === 'C') {
        const mCloudProject = trimmed.match(RE_SURFACE_PROJECT_BRANCH);
        if (mCloudProject) return replaceTrimmed(raw, trimmed, L.surfaceProject(mCloudProject[1], mCloudProject[2].trim()));
        const mCombExceed = trimmed.match(RE_COMBINED_EXCEEDS);
        if (mCombExceed) return replaceTrimmed(raw, trimmed, L.combinedExceedsUpload(mCombExceed[1].trim()));
        const mPermCmd = trimmed.match(RE_PERM_COMMAND);
        if (mPermCmd && contextEl && contextEl.closest && contextEl.closest('[data-testid="permission-details-toggle"]')) {
          return replaceTrimmed(raw, trimmed, L.permCommand(mPermCmd[1].trim()));
        }
        const mContext = trimmed.match(RE_ARIA_CONTEXT_WINDOW);
        if (mContext) {
          const label = mContext[1] || mContext[3] ? L.ariaContextWindowCompacted : L.ariaContextWindowFull;
          return replaceTrimmed(raw, trimmed, label(mContext[2]));
        }
        const mClearing = trimmed.match(RE_CLEARING_COOKIES_FOR);
        if (mClearing) return replaceTrimmed(raw, trimmed, L.clearingCookiesFor(mClearing[1]));
        const mDeleteFailed = trimmed.match(RE_COULDNT_DELETE_COOKIES_FOR);
        if (mDeleteFailed) return replaceTrimmed(raw, trimmed, L.couldntDeleteCookiesFor(mDeleteFailed[1]));
        const mConnectedAgo = trimmed.match(RE_CONNECTED_AGO);
        if (mConnectedAgo) return replaceTrimmed(raw, trimmed, L.connectedAgo(formatAnyDurationZh(mConnectedAgo[1])));
        const mClickAudio = trimmed.match(RE_CLICK_TO_LOAD_AUDIO_FROM_HOST);
        if (mClickAudio) return replaceTrimmed(raw, trimmed, L.clickToLoadAudioFromHost(mClickAudio[1].trim()));
        const mClickVideo = trimmed.match(RE_CLICK_TO_LOAD_VIDEO_FROM_HOST);
        if (mClickVideo) return replaceTrimmed(raw, trimmed, L.clickToLoadVideoFromHost(mClickVideo[1].trim()));
        const mClickLoad = trimmed.match(RE_CLICK_TO_LOAD_FROM_HOST);
        if (mClickLoad) return replaceTrimmed(raw, trimmed, L.clickToLoadFromHost(mClickLoad[1].trim()));
        const mPriceTokC = trimmed.match(RE_PRICE_PER_MILLION_TOKENS);
        if (mPriceTokC) return replaceTrimmed(raw, trimmed, L.pricePerMillionTokens(lookupTermOrSelf(mPriceTokC[1]), mPriceTokC[2].trim()));
      } else if (firstUpper === 'I') {
        const mImpDone = trimmed.match(RE_IMPORTED_N_ITEMS);
        if (mImpDone) return replaceTrimmed(raw, trimmed, L.importedNItems(mImpDone[1]));
        const mImport = trimmed.match(RE_IMPORT_CHROME_COOKIES);
        if (mImport) return replaceTrimmed(raw, trimmed, L.importChromeCookies(mImport[1]));
        const mInst = trimmed.match(RE_INSTALL_X);
        if (mInst) return raw.replace(trimmed, () => L.dynInstall(mInst[1].trim()));
        const mPriceTokI = trimmed.match(RE_PRICE_PER_MILLION_TOKENS);
        if (mPriceTokI) return replaceTrimmed(raw, trimmed, L.pricePerMillionTokens(lookupTermOrSelf(mPriceTokI[1]), mPriceTokI[2].trim()));
      } else if (firstUpper === 'F') {
        const mFoundComp = trimmed.match(RE_FOUND_ON_COMPUTER);
        if (mFoundComp) return replaceTrimmed(raw, trimmed, L.foundOnComputer(mFoundComp[1].trim()));
        const mFix = trimmed.match(RE_FIX_WITH_AGENT_X);
        if (mFix) return raw.replace(trimmed, () => L.dynFixWithAgent(mFix[1].trim()));
        const mFilt = trimmed.match(RE_FILTER_SKILLS_X);
        if (mFilt) return raw.replace(trimmed, () => L.dynFilterSkills(lookupTermOrSelf(mFilt[1])));
        const mSwarmFrom = trimmed.match(RE_SWARM_FROM);
        if (mSwarmFrom && (isSwarmFrame || mSwarmFrom[1].startsWith('@'))) {
          return replaceTrimmed(raw, trimmed, L.swarmFrom(mSwarmFrom[1]));
        }
      } else if (firstUpper === 'N') {
        const mPort = trimmed.match(RE_NO_SERVER_PORT);
        if (mPort) return replaceTrimmed(raw, trimmed, L.noServerPort(mPort[1], mPort[2].toLowerCase() === 'cloud' ? 'Cloud' : 'Remote'));
        const mNoConnectors = trimmed.match(RE_NO_CONNECTORS_MATCH);
        if (mNoConnectors) return replaceTrimmed(raw, trimmed, L.noConnectorsMatch(mNoConnectors[1]));
        const mNewVerBadge = trimmed.match(RE_NEW_VERSION_BADGE);
        if (mNewVerBadge) return replaceTrimmed(raw, trimmed, L.newVersionBadge(mNewVerBadge[1].trim()));
        const mNewSurfWs = trimmed.match(RE_NEW_SURFACE_WORKSPACE);
        if (mNewSurfWs) return replaceTrimmed(raw, trimmed, L.newSurfaceWorkspace(lookupTermOrSelf(mNewSurfWs[1].trim())));
      } else if (firstUpper === 'O') {
        const mOpenAutoDet = trimmed.match(RE_OPEN_AUTOMATION_DETAILS);
        if (mOpenAutoDet) return replaceTrimmed(raw, trimmed, L.openAutomationDetails(lookupTermOrSelf(mOpenAutoDet[1].trim())));
        const mOpenPanel = trimmed.match(RE_OPEN_NAMED_PANEL);
        if (mOpenPanel && contextEl && contextEl.closest && contextEl.closest('button')) {
          return replaceTrimmed(raw, trimmed, L.openNamedPanel(mOpenPanel[1].trim()));
        }
        const mPriceTokO = trimmed.match(RE_PRICE_PER_MILLION_TOKENS);
        if (mPriceTokO) return replaceTrimmed(raw, trimmed, L.pricePerMillionTokens(lookupTermOrSelf(mPriceTokO[1]), mPriceTokO[2].trim()));
        const mOpenHandle = trimmed.match(RE_SWARM_OPEN_HANDLE);
        if (mOpenHandle) return replaceTrimmed(raw, trimmed, L.swarmOpenHandle(mOpenHandle[1]));
      } else if (firstUpper === 'G') {
        const mGoBoard = trimmed.match(RE_SWARM_GOTO_SEQ);
        if (mGoBoard) return replaceTrimmed(raw, trimmed, L.swarmGotoBoard(mGoBoard[1]));
      } else if (firstUpper === 'W' || firstUpper === 'M') {
        if (firstUpper === 'M') {
          const mMoveGrp = trimmed.match(RE_MOVE_TO_GROUP_NAMED);
          if (mMoveGrp) return replaceTrimmed(raw, trimmed, L.moveToGroupNamed(mMoveGrp[1].trim()));
          const mMaxAttach = trimmed.match(RE_MAX_ATTACHMENTS_REACHED);
          if (mMaxAttach) return replaceTrimmed(raw, trimmed, L.maxAttachmentsReached(mMaxAttach[1]));
        }
        const mNamed = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamed) {
          const pZh = L.namedPeriod[mNamed[1].toLowerCase()] || mNamed[1];
          return raw.replace(trimmed, () => pZh + L.limitSuffix + '，' + formatCompactDurationZh(mNamed[2]) + L.resetsAfter);
        }
        if (firstUpper === 'M') {
          const mMore = trimmed.match(RE_MORE_ACTIONS_FOR_X);
          if (mMore) return raw.replace(trimmed, () => L.dynMoreActionsFor(mMore[1].trim()));
        }
        if (firstUpper === 'W') {
          const mWaitingOn = trimmed.match(RE_SWARM_WAITING_ON);
          if (mWaitingOn) return replaceTrimmed(raw, trimmed, L.swarmWaitingOn(mWaitingOn[1]));
          const mWorkingFor = trimmed.match(RE_SWARM_WORKING_FOR);
          if (mWorkingFor) return replaceTrimmed(raw, trimmed, L.swarmWorkingFor(mWorkingFor[1]));
          const mWorkUpd = trimmed.match(RE_WORKED_FOR_UPDATES);
          if (mWorkUpd) return raw.replace(trimmed, () => L.workedForUpdates(mWorkUpd[1].trim(), mWorkUpd[2]));
          const mWork = trimmed.match(RE_WORKED_FOR);
          if (mWork) return raw.replace(trimmed, () => L.workedFor(mWork[1]));
        }
      } else if (firstUpper === 'T') {
        const mTakeCtrl = trimmed.match(RE_TAKE_CONTROL_OF);
        if (mTakeCtrl) return replaceTrimmed(raw, trimmed, L.takeControlOf(mTakeCtrl[1].trim()));
        const mFileExceed = trimmed.match(RE_FILE_EXCEEDS_UPLOAD);
        if (mFileExceed) return replaceTrimmed(raw, trimmed, L.fileExceedsUpload(mFileExceed[1].trim()));
        const mFolderFiles = trimmed.match(RE_FOLDER_EXCEEDS_FILES);
        if (mFolderFiles) return replaceTrimmed(raw, trimmed, L.folderExceedsFiles(mFolderFiles[1], mFolderFiles[2]));
        const mFolderSize = trimmed.match(RE_FOLDER_EXCEEDS_SIZE);
        if (mFolderSize) return replaceTrimmed(raw, trimmed, L.folderExceedsSize(mFolderSize[1], mFolderSize[2].trim()));
        const mFolderDepth = trimmed.match(RE_FOLDER_NESTED_DEEPER);
        if (mFolderDepth) return replaceTrimmed(raw, trimmed, L.folderNestedDeeper(mFolderDepth[1], mFolderDepth[2]));
        const mHookTools = trimmed.match(RE_HOOK_TOOLS_LIST);
        if (
          mHookTools &&
          contextEl &&
          contextEl.closest &&
          contextEl.closest('[data-testid="customization-hooks-badge"], [data-testid="plugin-hooks-caution-list"]')
        ) {
          return replaceTrimmed(raw, trimmed, L.hookToolsList(mHookTools[1].trim()));
        }
        const mThought = trimmed.match(RE_THOUGHT_FOR);
        if (mThought) return raw.replace(trimmed, () => L.thoughtFor(mThought[1]));
        const mThinking = trimmed.match(RE_THINKING_FOR);
        if (mThinking) return replaceTrimmed(raw, trimmed, L.thinkingFor(mThinking[1]) + (mThinking[2] || ''));
        const mSwarmTo = trimmed.match(RE_SWARM_TO);
        if (mSwarmTo && (isSwarmFrame || mSwarmTo[1].startsWith('@'))) {
          return replaceTrimmed(raw, trimmed, L.swarmTo(mSwarmTo[1]));
        }
        const mDelRec = trimmed.match(RE_DELETE_RECORDINGS_CONFIRM);
        if (mDelRec) return raw.replace(trimmed, () => L.deleteRecConfirm(mDelRec[1], mDelRec[2]));
        const mQuotaT = translateQuotaExhaustedZh(trimmed);
        if (mQuotaT) return raw.replace(trimmed, () => mQuotaT);
      } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L') {
        if (firstUpper === 'E') {
          const mExportPct = trimmed.match(RE_SWARM_EXPORTING_PCT);
          if (mExportPct) return replaceTrimmed(raw, trimmed, L.swarmExportingPct(mExportPct[1]));
          const mExpiresIn = trimmed.match(RE_EXPIRES_IN_TIME);
          if (mExpiresIn) return replaceTrimmed(raw, trimmed, L.expiresInTime(formatAnyDurationZh(mExpiresIn[1].trim())));
        }
        if (firstUpper === 'L') {
          const mLoadEarlier = trimmed.match(RE_SWARM_LOADING_EARLIER_POSTS);
          if (mLoadEarlier) return replaceTrimmed(raw, trimmed, L.swarmLoadingEarlier(mLoadEarlier[1]));
        }
        if (firstUpper === 'R') {
          const mReorderMsg = trimmed.match(RE_REORDER_MSG);
          if (mReorderMsg) return replaceTrimmed(raw, trimmed, L.reorderMsg(mReorderMsg[1].trim()));
          const mRemoteProject = trimmed.match(RE_SURFACE_PROJECT_BRANCH);
          if (mRemoteProject) return replaceTrimmed(raw, trimmed, L.surfaceProject(mRemoteProject[1], mRemoteProject[2].trim()));
          const mRenderFile = trimmed.match(RE_SWARM_RENDERING_FILE);
          if (mRenderFile) return replaceTrimmed(raw, trimmed, L.swarmRenderingFile(mRenderFile[1]));
          const mRemRecent = trimmed.match(RE_REMOVE_FROM_RECENT);
          if (mRemRecent) return replaceTrimmed(raw, trimmed, L.removeFromRecent(mRemRecent[1].trim()));
          const mRemoteAct = trimmed.match(RE_REMOTE_ACTIVE_COUNT);
          if (mRemoteAct) return replaceTrimmed(raw, trimmed, L.remoteActiveCount(mRemoteAct[1]));
          const mRetryUpd = trimmed.match(RE_RETRY_UPDATING_NAMED);
          if (mRetryUpd) return replaceTrimmed(raw, trimmed, L.retryUpdatingNamed(lookupTermOrSelf(mRetryUpd[1].trim())));
          const mReviewSetup = trimmed.match(RE_REVIEW_SETUP_FOR);
          if (mReviewSetup) return replaceTrimmed(raw, trimmed, L.reviewSetupFor(lookupTermOrSelf(mReviewSetup[1].trim())));
          const mResets = trimmed.match(RE_RESETS_IN);
          if (mResets) {
            return replaceTrimmed(raw, trimmed, formatCompactDurationZh(mResets[1]) + L.resetsAfter);
          }
        }
        if (RE_EPHEMERAL_SUMMARY.test(trimmed)) {
          const translatedSummary = trimmed
            .split(/,\s*/)
            .map((part) => translateEphemeralClause(part))
            .join('、');
          return replaceTrimmed(raw, trimmed, translatedSummary);
        }
        const activeEphemeral = translateEphemeralActive(trimmed, contextEl);
        if (activeEphemeral) {
          return replaceTrimmed(raw, trimmed, activeEphemeral);
        }
        if (firstUpper === 'R') {
          const mRunFor = trimmed.match(RE_RUNNING_FOR);
          if (mRunFor) return raw.replace(trimmed, () => L.runningFor(mRunFor[1]));
          if (!isInHeaderOrBreadcrumb(contextEl)) {
            const mRunCmd = trimmed.match(RE_RUNNING_CMD);
            if (mRunCmd) return raw.replace(trimmed, () => L.runningCmd(mRunCmd[1]));
          }
        }
      } else if (firstUpper === 'D') {
        const mDirectLimits = trimmed.match(RE_DIRECT_UPLOAD_LIMITS);
        if (mDirectLimits) {
          return replaceTrimmed(
            raw,
            trimmed,
            L.directUploadLimits(mDirectLimits[1], mDirectLimits[2].trim(), mDirectLimits[3])
          );
        }
        const mDet = trimmed.match(RE_DETAILS_FOR_X);
        if (mDet) return raw.replace(trimmed, () => L.dynDetailsFor(mDet[1].trim()));
        const mDelEnt = trimmed.match(RE_DELETE_ENTITY);
        if (mDelEnt) {
          const noun = L.deleteEntityNoun[mDelEnt[1].toLowerCase()] || mDelEnt[1];
          return replaceTrimmed(raw, trimmed, L.deleteEntityPrefix + noun);
        }
        const mNamedD = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamedD) {
          const pZh = L.namedPeriod[mNamedD[1].toLowerCase()] || mNamedD[1];
          return raw.replace(trimmed, () => pZh + L.limitSuffix + '，' + formatCompactDurationZh(mNamedD[2]) + L.resetsAfter);
        }
        const mDelR = trimmed.match(RE_DELETED_RECORDINGS);
        if (mDelR) return raw.replace(trimmed, () => L.deletedRec(mDelR[1], mDelR[2]));
        const mDlFile = trimmed.match(RE_SWARM_DOWNLOAD_FILE);
        if (mDlFile) return replaceTrimmed(raw, trimmed, L.swarmDownloadFile(mDlFile[1]));
      } else if (firstUpper === 'V') {
        const mVerTxt = trimmed.match(RE_ARIA_VERSION);
        if (mVerTxt) return replaceTrimmed(raw, trimmed, L.ariaVersion + mVerTxt[1].trim());
      } else if (firstUpper === 'U') {
        const mUpNext = trimmed.match(RE_SWARM_UP_NEXT);
        if (mUpNext) return replaceTrimmed(raw, trimmed, L.swarmUpNext(mUpNext[1].trim()));
        const mUpdAllPlug = trimmed.match(RE_UPDATE_ALL_PLUGINS_COUNT);
        if (mUpdAllPlug) return replaceTrimmed(raw, trimmed, L.updateAllPluginsCount(mUpdAllPlug[1]));
        const mUpdPlugPause = trimmed.match(RE_UPDATED_PLUGINS_PAUSED_REVIEW);
        if (mUpdPlugPause) return replaceTrimmed(raw, trimmed, L.updatedPluginPausedReview(mUpdPlugPause[1], mUpdPlugPause[2]));
        const mUpdPlugCnt = trimmed.match(RE_UPDATED_PLUGINS_COUNT);
        if (mUpdPlugCnt) return replaceTrimmed(raw, trimmed, L.updatedPluginsCount(mUpdPlugCnt[1]));
        const mUpdToVer = trimmed.match(RE_UPDATED_TO_VERSION);
        if (mUpdToVer) return replaceTrimmed(raw, trimmed, L.updatedToVersion(lookupTermOrSelf(mUpdToVer[1].trim()), mUpdToVer[2].trim()));
        const mUpdPauseNamed = trimmed.match(RE_UPDATED_PAUSED_REVIEW_NAMED);
        if (mUpdPauseNamed) return replaceTrimmed(raw, trimmed, L.updatedPausedReviewNamed(lookupTermOrSelf(mUpdPauseNamed[1].trim())));
        const mUnpairDev = trimmed.match(RE_UNPAIR_DEVICE_ID);
        if (mUnpairDev) return replaceTrimmed(raw, trimmed, L.unpairDeviceId(mUnpairDev[1].trim(), mUnpairDev[2].trim()));
        const mUsingCompThink = trimmed.match(RE_USING_COMPUTER_THINKING_SECONDS);
        if (mUsingCompThink) return replaceTrimmed(raw, trimmed, L.usingComputerThinkingSeconds(formatAnyDurationZh(mUsingCompThink[1])));
        const mUsingComp = trimmed.match(RE_USING_COMPUTER_SECONDS);
        if (mUsingComp) return replaceTrimmed(raw, trimmed, L.usingComputerSeconds(formatAnyDurationZh(mUsingComp[1])));
        const mUpd = trimmed.match(RE_UPDATED_AT);
        if (mUpd) {
          return raw.replace(trimmed, () => formatUpdatedAtZh(mUpd[1], mUpd[2]));
        }
      } else if (firstUpper === 'Z') {
        const mZoomFit = trimmed.match(RE_ZOOM_RESET_TO_FIT);
        if (mZoomFit) return replaceTrimmed(raw, trimmed, L.zoomResetToFit(mZoomFit[1]));
        const mZip = trimmed.match(RE_ZIPPING_FOLDER);
        if (mZip) return raw.replace(trimmed, () => L.zipping(mZip[1]));
      } else if (firstUpper === 'Y') {
        const mAttachUpTo = trimmed.match(RE_ATTACH_UP_TO_FILES);
        if (mAttachUpTo) return replaceTrimmed(raw, trimmed, L.attachUpToFiles(mAttachUpTo[1]));
        const mPlan = trimmed.match(RE_YOUR_PLAN);
        if (mPlan) return raw.replace(trimmed, () => L.yourPlan + mPlan[1].trim());
        const mUsed = trimmed.match(RE_USED_LIMIT);
        if (mUsed) {
          const degree = L.degreeMap[mUsed[1].toLowerCase()] || mUsed[1];
          const type = L.limitTypeMap[mUsed[2].toLowerCase()] || mUsed[2];
          const timeStr = mUsed[3]
            .replace(/\.$/, '')
            .replace(/(\d+)\s*days?/gi, '$1 ' + L.unitDay)
            .replace(/(\d+)\s*hours?/gi, '$1 ' + L.unitHour)
            .replace(/(\d+)\s*minutes?/gi, '$1 ' + L.unitMin)
            .replace(/(\d+)\s*seconds?/gi, '$1 ' + L.unitSec)
            .replace(/,\s*/g, ' ')
            .replace(/\s+and\s+/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          return L.usedLimit(degree, type, timeStr);
        }
        const mNotUsed = trimmed.match(RE_NOT_USED_LIMIT);
        if (mNotUsed) {
          const type = L.limitTypeMap[mNotUsed[1].toLowerCase()] || mNotUsed[1];
          return L.notUsedLimit(type);
        }
        const mQuotaY = translateQuotaExhaustedZh(trimmed);
        if (mQuotaY) return raw.replace(trimmed, () => mQuotaY);
      } else if (firstUpper === 'A') {
        const mCred = trimmed.match(RE_AVAILABLE_AI_CREDITS);
        if (mCred) return raw.replace(trimmed, () => L.availCredits + mCred[1].trim());
        const mAllowDur = trimmed.match(RE_ALLOW_FOR_DURATION);
        if (mAllowDur) return replaceTrimmed(raw, trimmed, L.allowForDuration(formatAnyDurationZh(mAllowDur[1])));
        const mAlwaysAllowPat = trimmed.match(RE_ALWAYS_ALLOW_PATTERN);
        if (mAlwaysAllowPat) return replaceTrimmed(raw, trimmed, L.alwaysAllowPattern(mAlwaysAllowPat[1]));
        const mAlsoSaved = trimmed.match(RE_ALSO_SAVED_IN_PROJECT);
        if (mAlsoSaved) return replaceTrimmed(raw, trimmed, L.alsoSavedInProject(mAlsoSaved[1].trim()));
      }

      // File action verbs (e.g. "Analyzed foo.ts", "Viewing README.md #L10-20")
      if (!isInHeaderOrBreadcrumb(contextEl) && trimmed.length < 220) {
        const mFileAct = trimmed.match(RE_FILE_ACTION);
        if (mFileAct) {
          const verb = L.fileActionVerb[mFileAct[1].toLowerCase()];
          if (verb) {
            const obj = lookupRawDict(mFileAct[2]) || mFileAct[2];
            return raw.replace(trimmed, () => verb + ' ' + obj);
          }
        }
      }

      if (firstUpper === 'S' && trimmed.length < 240) {
        const mSideStart = trimmed.match(RE_STARTED_SIDE_QUOTE);
        if (mSideStart) {
          const quote = mSideStart[2].trim();
          const zh = mSideStart[1] === 'during' ? L.startedDuring(quote) : L.startedFrom(quote);
          return raw.replace(trimmed, () => zh);
        }
      }

      if (trimmed.length < 40 && firstUpper === 'E') {
        const mExit = trimmed.match(RE_EXITED_CODE_ONLY);
        if (mExit) {
          return raw.replace(trimmed, () => L.exitCode + mExit[1] + (mExit[2] ? '。' : ''));
        }
      }
      if (trimmed.length < 240 && trimmed.includes('Exited with code')) {
        const mSumExit = trimmed.match(RE_SUMMARY_EXITED_CODE);
        if (mSumExit) {
          return raw.replace(trimmed, () => mSumExit[1].trim() + ' · ' + L.exitCode + mSumExit[2]);
        }
      }

      const lastCh = trimmed.charCodeAt(trimmed.length - 1);
      if (lastCh === 41) {
        if (RE_SUFFIX_DEFAULT.test(trimmed)) {
          const base = trimmed.replace(RE_SUFFIX_DEFAULT, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupRawDict(base), false) || base;
            return replaceTrimmed(raw, trimmed, baseZh + L.suffixDefault);
          }
        }
        if (RE_SUFFIX_EXPERIMENTAL.test(trimmed)) {
          const base = trimmed.replace(RE_SUFFIX_EXPERIMENTAL, '').trim();
          if (base) {
            const baseZh = resolveContextualDictTranslation(base, contextEl, lookupRawDict(base), false) || base;
            return replaceTrimmed(raw, trimmed, baseZh + L.suffixExperimental);
          }
        }
      }
      if (lastCh === 116 || lastCh === 84) {
        const mModLim = trimmed.match(RE_MODEL_NAMED_LIMIT);
        if (mModLim) {
          const pZh = L.namedPeriod[mModLim[2].toLowerCase()] || mModLim[2];
          return raw.replace(trimmed, () => mModLim[1].trim() + ' ' + pZh + L.limitSuffix);
        }
      }

      if (trimmed.includes('resets in') && contextEl?.closest?.('[data-testid="model-quota-panel"]')) {
        const mReset = trimmed.match(RE_MODEL_RESETS_IN);
        if (mReset) return replaceTrimmed(raw, trimmed, mReset[1].trim() + '，' + formatCompactDurationZh(mReset[2]) + L.resetsAfter);
      }
      return null;
    }

    // 拦截翻译 Electron 原生右键菜单（window.electronNative.showContextMenu 传入前由 ogb/mgb .map 构造的菜单描述符）
    const origArrayMap =
      typeof window.__ag_orig_array_map === 'function' && !window.__ag_orig_array_map.__agPatchedArrayMap
        ? window.__ag_orig_array_map
        : !Array.prototype.map.__agPatchedArrayMap
        ? Array.prototype.map
        : null;
    if (origArrayMap) {
      window.__ag_orig_array_map = origArrayMap;
    }
    const hasOwn = Object.prototype.hasOwnProperty;
    const SKIP_NATIVE_MENU_ID_RE =
      /^(?:project-(?!new$|remove$)|workspace-(?!new$|remove$)|worktree-(?!new$|remove$)|group-(?!new$|remove$)|message-timestamp$)/;

    function isNativeContextMenuEntry(item) {
      if (!item || typeof item !== 'object' || item.constructor !== Object) return false;
      if (item.type === 'separator') return true;
      return (
        (typeof item.label === 'string' || item.label === undefined) &&
        hasOwn.call(item, 'accelerator') &&
        ((hasOwn.call(item, 'checked') && hasOwn.call(item, 'disabled') && !('onClick' in item)) ||
          (hasOwn.call(item, 'click') && hasOwn.call(item, 'enabled') && typeof item.click === 'function'))
      );
    }

    function translateNativeMenuItemLabel(rawLabel, itemId) {
      if (!rawLabel || typeof rawLabel !== 'string') return rawLabel;
      if (itemId && SKIP_NATIVE_MENU_ID_RE.test(String(itemId))) return rawLabel;
      if (itemId === 'pin' && rawLabel === 'Pin') return L.pinVerb;
      if (itemId === 'pin' && rawLabel === 'Unpin') return L.unpinVerb;
      const next = computeTextTranslation(rawLabel, null);
      return typeof next === 'string' ? next : rawLabel;
    }

    const patchedArrayMap = function map(callback) {
      const res =
        arguments.length > 1 ? origArrayMap.call(this, callback, arguments[1]) : origArrayMap.call(this, callback);
      if (!Array.isArray(res)) return res;
      const len = res.length;
      if (len === 0 || len > 64) return res;
      let probe = null;
      for (let i = 0; i < len; i++) {
        const cand = res[i];
        if (!cand || typeof cand !== 'object' || cand.constructor !== Object) return res;
        if (cand.type === 'separator') continue;
        probe = cand;
        break;
      }
      if (!probe || !hasOwn.call(probe, 'accelerator') || !isNativeContextMenuEntry(probe)) {
        return res;
      }
      try {
        for (let i = 0; i < len; i++) {
          const entry = res[i];
          if (entry && isNativeContextMenuEntry(entry) && typeof entry.label === 'string' && entry.label) {
            entry.label = translateNativeMenuItemLabel(entry.label, entry.id);
          }
        }
      } catch (e) {}
      return res;
    };
    patchedArrayMap.__agPatchedArrayMap = true;

    const installPatchedArrayMap = () => {
      if (origArrayMap && Array.prototype.map !== patchedArrayMap) {
        try {
          Object.defineProperty(Array.prototype, 'map', {
            value: patchedArrayMap,
            writable: true,
            configurable: true,
            enumerable: false
          });
        } catch (e) {}
      }
    };
    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(restoreNativeArrayMap);
    }

    function translateTextNode(node) {
      const currentVal = node.nodeValue;
      if (!currentVal) return;

      const rec = origTextMap.get(node);
      if (rec && rec.lastVal === currentVal && rec.ver === PATCH_VERSION) {
        return;
      }
      const origRaw = rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;

      const nextVal = computeTextTranslation(origRaw, node.parentElement, node);
      if (nextVal !== null) {
        origTextMap.set(node, { origRaw, lastVal: nextVal, ver: PATCH_VERSION });
        if (node.nodeValue !== nextVal) {
          node.nodeValue = nextVal;
        }
      } else if (rec && rec.lastVal === currentVal) {
        node.nodeValue = origRaw;
        origTextMap.delete(node);
      }
    }

    const I18N_ATTR_MISS_SEQ = (window.__ag_i18n_boot_seq = (window.__ag_i18n_boot_seq || 0) + 1);
    const ATTR_ORIG_MAP = {
      title: 'data-ag-orig-title',
      placeholder: 'data-ag-orig-placeholder',
      'aria-label': 'data-ag-orig-aria-label',
      'data-tooltip-content': 'data-ag-orig-tooltip'
    };

    function translateSingleAttr(el, attrName, origDataAttr, customResolver) {
      const verProp = '__ag_attr_ver_' + attrName;
      const missValProp = '__ag_attr_miss_val_' + attrName;
      const missSeqProp = '__ag_attr_miss_seq_' + attrName;
      const lastDataAttr = origDataAttr + '-last';
      const cur = el.getAttribute(attrName);
      if (!cur) {
        if (el.hasAttribute(origDataAttr)) el.removeAttribute(origDataAttr);
        if (el.hasAttribute(lastDataAttr)) el.removeAttribute(lastDataAttr);
        delete el[verProp];
        delete el[missValProp];
        delete el[missSeqProp];
        return;
      }
      const savedOrig = el.getAttribute(origDataAttr);
      const savedLast = el.getAttribute(lastDataAttr);
      if (savedOrig !== null && savedLast === cur && el[verProp] === PATCH_VERSION) {
        return;
      }
      if (savedOrig === null && el[missSeqProp] === I18N_ATTR_MISS_SEQ && el[missValProp] === cur) {
        return;
      }
      const origVal = savedOrig !== null && savedLast === cur ? savedOrig : cur;
      const trimmed = origVal.trim();
      const shouldSkipAttr = attrName === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(trimmed);
      const nextVal = shouldSkipAttr
        ? null
        : customResolver
        ? customResolver(trimmed, el)
        : typeof DICT[trimmed] === 'string'
        ? DICT[trimmed]
        : null;
      if (typeof nextVal === 'string') {
        if (savedOrig !== origVal) el.setAttribute(origDataAttr, origVal);
        if (savedLast !== nextVal) el.setAttribute(lastDataAttr, nextVal);
        el[verProp] = PATCH_VERSION;
        delete el[missValProp];
        delete el[missSeqProp];
        if (cur !== nextVal) {
          el.setAttribute(attrName, nextVal);
        }
      } else {
        if (savedOrig !== null && savedLast === cur) {
          el.setAttribute(attrName, savedOrig);
        }
        if (savedOrig !== null) el.removeAttribute(origDataAttr);
        if (savedLast !== null) el.removeAttribute(lastDataAttr);
        el[verProp] = PATCH_VERSION;
        el[missValProp] = origVal;
        el[missSeqProp] = I18N_ATTR_MISS_SEQ;
      }
    }

    function resolveAttrTranslation(atrim, el) {
      const directHit = lookupRawDict(atrim);
      if (typeof directHit === 'string') {
        const resolved = resolveContextualDictTranslation(atrim, el, directHit, true);
        return typeof resolved === 'string' ? resolved : null;
      }
      if (atrim.length < 160 && /^More options for\s+/i.test(atrim)) {
        const mMoreFor = atrim.match(/^More options for\s+(.+)$/i);
        if (mMoreFor) return lookupTermOrSelf(mMoreFor[1].trim()) + L.moreOptionsForSuffix;
      }
      if (atrim.length < 160 && /^Open Subagent:\s*/i.test(atrim)) {
        const mOpenSubAttr = atrim.match(/^Open Subagent:\s*(.+)$/i);
        if (mOpenSubAttr) return L.openSubagentPrefix + lookupTermOrSelf(mOpenSubAttr[1].trim());
      }
      const mModel = atrim.match(RE_ARIA_MODEL);
      if (mModel) {
        let mName = mModel[1].trim();
        let noteZh = '';
        const mNoteSplit = mName.match(
          /^(.+?)(?:\.\s+(Applies to\b.*)$|,\s+(Model cannot be changed\b.*|[A-Z].*)$)/i
        );
        if (mNoteSplit) {
          mName = mNoteSplit[1].trim();
          const rawTailNote = (mNoteSplit[2] || mNoteSplit[3] || '').trim().replace(/\.$/, '');
          const noteHit = lookupRawDict(rawTailNote) || computeTextTranslation(rawTailNote, el) || rawTailNote;
          if (noteHit) noteZh = '（' + noteHit + '）';
        } else {
          const sepMatch = mName.match(/(?:,\s+|\.\s+)/);
          if (sepMatch && sepMatch.index > 0) {
            const maybeNote = mName.slice(sepMatch.index + sepMatch[0].length).trim();
            const noteStem = maybeNote.endsWith('.') ? maybeNote.slice(0, -1).trim() : maybeNote;
            const noteHit = lookupRawDict(maybeNote) || (noteStem !== maybeNote ? lookupRawDict(noteStem) : undefined);
            if (typeof noteHit === 'string' && noteHit) {
              mName = mName.slice(0, sepMatch.index).trim();
              noteZh = '（' + noteHit + '）';
            }
          }
        }
        if (mName === 'Select model') return L.ariaModelCur + L.ariaSelectModel + noteZh;
        return L.ariaModelCur + mName + noteZh;
      }
      const lookupPerm = (s) => {
        if (s && s.toLowerCase() === 'default') return L.ctxPermDefault;
        return lookupRawDict(s) || DICT[s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()] || s;
      };
      const mPermSel = atrim.match(RE_ARIA_PERM_SEL);
      if (mPermSel) {
        return L.ariaPermCur + lookupPerm(mPermSel[1].trim());
      }
      const mPermFixed = atrim.match(RE_ARIA_PERM_FIXED);
      if (mPermFixed) {
        const pMode = mPermFixed[1].trim();
        const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
        if (!rawNote) {
          return L.ariaPermFixed + lookupPerm(pMode);
        }
        const mappedNote =
          rawNote.toLowerCase() === 'cannot be changed mid-conversation'
            ? L.ariaCantChangeMid
            : lookupRawDict(rawNote) || computeTextTranslation(rawNote, el) || rawNote;
        return L.ariaPermFixed + lookupPerm(pMode) + '（' + mappedNote + '）';
      }
      const mTurn = atrim.match(RE_ARIA_TURN);
      if (mTurn) {
        if (mTurn[3] && mTurn[4]) return L.ariaTurnOf(mTurn[3], mTurn[4]);
        return L.ariaTurnBy(mTurn[1], mTurn[2].toLowerCase() === 'user');
      }
      const mOlder = atrim.match(RE_ARIA_LOAD_OLDER);
      if (mOlder) {
        if (mOlder[2] && mOlder[3]) return L.ariaLoadOlderShow(mOlder[2], mOlder[3]);
        return L.ariaLoadOlderTurns(mOlder[1]);
      }
      const mBranch = atrim.match(RE_ARIA_BRANCH);
      if (mBranch) {
        const bName = mBranch[1].trim();
        return L.ariaBranchCur + (bName === 'Select branch' ? L.ariaSelectBranch : bName);
      }
      const mProj = atrim.match(RE_ARIA_PROJECT);
      if (mProj) {
        const pName = mProj[1].trim();
        return L.ariaProjCur + (pName === 'No project' || pName === 'No Project' ? L.ariaNoProject : pName);
      }
      const mLoc = atrim.match(RE_ARIA_LOCATION);
      if (mLoc) {
        const locName = mLoc[1].trim();
        const locLow = locName.toLowerCase();
        const mappedLoc =
          locLow === 'this computer'
            ? L.ariaThisComputer
            : locLow === 'cloud'
            ? L.ariaCloud
            : locLow === 'remote'
            ? L.ariaRemote
            : lookupRawDict(locName) || locName;
        return L.ariaLocCur + mappedLoc;
      }
      const mVer = atrim.match(RE_ARIA_VERSION);
      if (mVer) {
        return L.ariaVersion + mVer[1].trim();
      }
      return computeTextTranslation(atrim, el);
    }

    function hasTranslatableAttrs(el) {
      return (
        el &&
        el.hasAttribute &&
        (el.hasAttribute('title') ||
          el.hasAttribute('aria-label') ||
          el.hasAttribute('placeholder') ||
          el.hasAttribute('data-tooltip-content'))
      );
    }

    function translateElementAttrs(el) {
      if (!el || el.nodeType !== 1) return;
      translateSingleAttr(el, 'title', 'data-ag-orig-title', resolveAttrTranslation);
      translateSingleAttr(el, 'placeholder', 'data-ag-orig-placeholder', resolveAttrTranslation);
      translateSingleAttr(el, 'aria-label', 'data-ag-orig-aria-label', resolveAttrTranslation);
      translateSingleAttr(el, 'data-tooltip-content', 'data-ag-orig-tooltip', resolveAttrTranslation);
    }

    const walkerFilter = {
      acceptNode(node) {
        if (node.nodeType === 1) {
          if (node.matches && node.matches(EXCLUDE_SELECTOR)) {
            if (node.isConnected && node.matches(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
              immutableTextExclCache.set(node, true);
            }
            if ((node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') && canTranslateElementAttrs(node) && hasTranslatableAttrs(node)) {
              translateElementAttrs(node);
            }
            return NodeFilter.FILTER_REJECT;
          }
          if (isChatBodyExcluded(node)) {
            return NodeFilter.FILTER_SKIP;
          }
          if (hasTranslatableAttrs(node)) {
            translateElementAttrs(node);
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    };

    function scanAndTranslate(root = document.body) {
      if (!root) return;
      if (root.nodeType === 3) {
        if (root.parentElement && !isExcludedElement(root.parentElement)) {
          translateTextNode(root);
        }
        return;
      }
      if (root.nodeType !== 1) return;
      if (isExcludedElement(root)) {
        if ((root.tagName === 'INPUT' || root.tagName === 'TEXTAREA') && canTranslateElementAttrs(root) && hasTranslatableAttrs(root)) {
          translateElementAttrs(root);
        }
        return;
      }

      if (hasTranslatableAttrs(root)) {
        translateElementAttrs(root);
      }

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, walkerFilter);
      while (walker.nextNode()) {
        if (walker.currentNode.parentElement && !isChatBodyExcluded(walker.currentNode.parentElement)) {
          translateTextNode(walker.currentNode);
        }
      }
    }

    scanBodyFn = scanAndTranslate;

    const dirtyRoots = new Set();
    let disposed = false;
    let pending = false;
    let rafId = null;
    let fallbackTimer = null;
    let hasTranslatedDom = false;
    let i18nDomRunning = false;

    function clearScheduledFlush() {
      pending = false;
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          try {
            cancelAnimationFrame(rafId);
          } catch (e) {}
        }
        rafId = null;
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function flushTranslations() {
      clearScheduledFlush();
      if (disposed) return;
      if (dirtyRoots.size === 0) return;

      if (dirtyRoots.size > 200) {
        dirtyRoots.clear();
        try {
          scanAndTranslate(document.body);
        } catch (e) {}
        return;
      }

      const roots = Array.from(dirtyRoots);
      const rootSet = new Set(roots);
      dirtyRoots.clear();

      for (let i = 0; i < roots.length; i++) {
        const r = roots[i];
        if (!r || !r.isConnected) continue;
        let covered = false;
        for (let p = r.parentNode; p; p = p.parentNode) {
          if (rootSet.has(p)) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          try {
            scanAndTranslate(r);
          } catch (e) {}
        }
      }
    }

    function scheduleFlush() {
      if (disposed || pending) return;
      pending = true;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flushTranslations);
      }
      fallbackTimer = setTimeout(flushTranslations, 80);
    }

    window.__ag_i18n_observer = new MutationObserver((mutations) => {
      if (disposed) return;
      const batchSafeSet = new Set();
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'characterData') {
          const t = m.target;
          if (!t) continue;
          const rec = origTextMap.get(t);
          if (rec && rec.lastVal === t.nodeValue && rec.ver === PATCH_VERSION) continue;
          if (t.parentElement && !isExcludedElement(t.parentElement, batchSafeSet)) {
            dirtyRoots.add(t);
          }
        } else if (m.type === 'attributes') {
          const el = m.target;
          if (!el || el.nodeType !== 1) continue;
          const attrName = m.attributeName;
          const origAttr = attrName ? ATTR_ORIG_MAP[attrName] : null;
          if (origAttr) {
            const curVal = el.getAttribute(attrName);
            if (
              curVal &&
              el['__ag_attr_ver_' + attrName] === PATCH_VERSION &&
              el.getAttribute(origAttr) !== null &&
              el.getAttribute(origAttr + '-last') === curVal
            ) {
              continue;
            }
          }
          if (canTranslateElementAttrs(el, batchSafeSet)) {
            try {
              if (origAttr) {
                translateSingleAttr(el, attrName, origAttr, resolveAttrTranslation);
              } else {
                translateElementAttrs(el);
              }
            } catch (e) {}
          }
        } else if (m.type === 'childList' && m.addedNodes.length > 0) {
          if (m.target && m.target.nodeType === 1 && isExcludedElement(m.target, batchSafeSet)) {
            continue;
          }
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType === 1 || n.nodeType === 3) {
              dirtyRoots.add(n);
            }
          }
        }
      }
      if (dirtyRoots.size > 0) {
        scheduleFlush();
      }
    });

    function applyI18nHostYieldState() {
      if (disposed) return;
      const hostZhNow = typeof isHostNativeZhLocale === 'function' ? isHostNativeZhLocale() : false;
      window.__ag_host_i18n_active = hostZhNow;
      if (hostZhNow) {
        clearScheduledFlush();
        dirtyRoots.clear();
        if (window.__ag_i18n_observer) {
          try {
            window.__ag_i18n_observer.disconnect();
          } catch (e) {}
        }
        restoreNativeArrayMap();
        if (hasTranslatedDom && document.body) {
          restoreAllTranslations(document.body);
          hasTranslatedDom = false;
        }
        i18nDomRunning = false;
        i18nInitialScanDone = true;
        return;
      }
      if (!i18nDomRunning) {
        installPatchedArrayMap();
        if (document.body) {
          scanAndTranslate(document.body);
          hasTranslatedDom = true;
          i18nInitialScanDone = true;
          try {
            window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
          } catch (e) {}
        }
        i18nDomRunning = true;
      }
    }

    window.__ag_apply_i18n_yield = applyI18nHostYieldState;
    applyI18nHostYieldState();

    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(() => {
        disposed = true;
        clearScheduledFlush();
        dirtyRoots.clear();
        i18nDomRunning = false;
        if (window.__ag_apply_i18n_yield === applyI18nHostYieldState) {
          window.__ag_apply_i18n_yield = null;
        }
        if (window.__ag_i18n_observer) {
          try {
            window.__ag_i18n_observer.disconnect();
          } catch (e) {}
          window.__ag_i18n_observer = null;
        }
      });
    }
  } else {
    restoreNativeArrayMap();
    if (document.body) {
      // 若用户在配置中关闭了 i18n 模块，实时将已翻译的文本与属性还原为原始英文
      // 若官方中文已在生效中，跳过无谓的整页还原扫描，保持零开销
      if (!hostZhAtBoot) {
        restoreAllTranslations(document.body);
      }
      i18nInitialScanDone = true;
    }
  }

  // 监听官方原生 <html lang> 变更（如 Antigravity 2.43.x 设置 → 外观 → 语言），自动休眠或恢复插件 DOM 汉化并通知自绘面板。
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    let lastObservedHostZh = Boolean(window.__ag_host_i18n_active);
    let lastObservedDocLang = typeof getHostNativeLocale === 'function' ? getHostNativeLocale() : '';
    window.__ag_doc_lang_observer = new MutationObserver(() => {
      const nextDocLang = typeof getHostNativeLocale === 'function' ? getHostNativeLocale() : '';
      const nextHostZh = typeof isHostNativeZhLocale === 'function' ? isHostNativeZhLocale() : false;
      if (nextDocLang === lastObservedDocLang && nextHostZh === lastObservedHostZh) return;
      lastObservedDocLang = nextDocLang;
      lastObservedHostZh = nextHostZh;
      window.__ag_host_i18n_active = nextHostZh;
      if (typeof window.__ag_apply_i18n_yield === 'function') {
        try {
          window.__ag_apply_i18n_yield();
        } catch (e) {}
      }
      const listeners = window.__ag_on_host_locale_change;
      if (Array.isArray(listeners)) {
        for (let i = 0; i < listeners.length; i++) {
          try {
            if (typeof listeners[i] === 'function') listeners[i](nextDocLang, nextHostZh);
          } catch (e) {}
        }
      } else if (typeof listeners === 'function') {
        try {
          listeners(nextDocLang, nextHostZh);
        } catch (e) {}
      }
    });
    window.__ag_doc_lang_observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang']
    });
    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(() => {
        if (window.__ag_doc_lang_observer) {
          try {
            window.__ag_doc_lang_observer.disconnect();
          } catch (e) {}
          window.__ag_doc_lang_observer = null;
        }
      });
    }
  }
