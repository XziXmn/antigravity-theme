#!/usr/bin/env node
/**
 * scripts/sync-i18n.mjs — Upstream Chinese Localization Dictionary Synchronizer
 *
 * Merges curated Chinese locale packs from tracked upstreams:
 *   1. CHANPAJN/antigravity-langpack (MIT): primary zh-CN / zh-SG / zh-TW packs
 *   2. guuguo/antigravity-zh-launcher (MIT): supplementary IDE & UI phrases (zh-CN / zh-TW)
 *   3. Local 2.35.1+ clean supplements (no redundant parenthetical tails, keeps model/effort labels English)
 *
 * Usage:
 *   node scripts/sync-i18n.mjs                        # Fetch latest from GitHub upstreams
 *   node scripts/sync-i18n.mjs --from-local <refsDir> # Merge from local cloned upstreams
 *   node scripts/sync-i18n.mjs --dry-run              # Print diff stats without writing
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CORE_DIR = path.join(ROOT_DIR, 'core');
const I18N_DIR = path.join(CORE_DIR, 'i18n');
const UPSTREAMS_PATH = path.join(CORE_DIR, 'upstreams.json');

export const SUPPORTED_CHINESE_LOCALES = Object.freeze(['zh-CN', 'zh-SG', 'zh-TW']);

// Model names, thinking effort tiers & technical labels that must stay untranslated
export const KEEP_UNTRANSLATED_KEYS = new Set([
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
  'Orchestrator (Neon)'
]);

export const UPSTREAM_SPECS = Object.freeze({
  theme: {
    id: 'antigravity-codex-theme',
    role: 'theme-and-runtime-base',
    repo: 'nkjDSLcvanv/antigravity-codex-theme',
    url: 'https://github.com/nkjDSLcvanv/antigravity-codex-theme',
    branch: 'main',
    license: 'MIT'
  },
  langpack: {
    id: 'antigravity-langpack',
    role: 'i18n-primary',
    repo: 'CHANPAJN/antigravity-langpack',
    url: 'https://github.com/CHANPAJN/antigravity-langpack',
    branch: 'main',
    license: 'MIT',
    files: {
      'zh-CN': 'dict/base.zh-CN.json',
      'zh-SG': 'dict/base.zh-SG.json',
      'zh-TW': 'dict/base.zh-TW.json'
    }
  },
  zhLauncher: {
    id: 'antigravity-zh-launcher',
    role: 'i18n-supplement-and-rules',
    repo: 'guuguo/antigravity-zh-launcher',
    url: 'https://github.com/guuguo/antigravity-zh-launcher',
    branch: 'main',
    license: 'MIT',
    files: {
      'zh-CN': 'locales/zh-CN.json',
      'zh-TW': 'locales/zh-TW.json'
    }
  },
  chuanban: {
    id: 'chuanban-antigravity-theme-patch',
    role: 'inspiration-and-research',
    repo: 'Anarcadia/chuanban-antigravity-theme-patch',
    url: 'https://github.com/Anarcadia/chuanban-antigravity-theme-patch',
    branch: 'main',
    license: 'MIT'
  },
  contextViewer: {
    id: 'antigravity-context-viewer',
    role: 'multi-account-oauth-and-heatmap-reference',
    repo: 'elviscjn-cjn/antigravity-context-viewer',
    url: 'https://github.com/elviscjn-cjn/antigravity-context-viewer',
    branch: 'main',
    license: 'MIT'
  },
  agyPowertools: {
    id: 'agy-powertools',
    role: 'credential-vault-and-analytics-reference',
    repo: 'WhiteBr1ck/agy-powertools',
    url: 'https://github.com/WhiteBr1ck/agy-powertools',
    branch: 'main',
    license: 'MIT'
  }
});

// Clean Antigravity 2.35.1+ supplements missing from upstream packs
// Connector and dialog copy from theme upstream 86ea1d4, followed by Antigravity 2.38 UI copy.
const HOST_UI_SUPPLEMENTS = [
  ["Default (Gemini Pro)", "默认 (Gemini Pro)", "預設 (Gemini Pro)"],
  ["Sign In", "登录", "登入"],
  ["No connectors available in this project", "此项目中没有可用的连接器", "此專案沒有可用的連接器"],
  ["Loading connectors…", "正在加载连接器…", "正在載入連接器…"],
  ["Loading connectors...", "正在加载连接器...", "正在載入連接器..."],
  ["Turned off by your admin", "已被管理员停用", "已被管理員停用"],
  ["Needs sign-in", "需要登录", "需要登入"],
  ["Not responding", "无响应", "沒有回應"],
  ["Starting…", "正在启动…", "正在啟動…"],
  ["Starting...", "正在启动...", "正在啟動..."],
  ["Paste a code instead", "改为粘贴授权码", "改為貼上授權碼"],
  ["on for this conversation", "个已在此对话启用", "個已在此對話啟用"],
  ["Create with Prompt", "用提示词创建", "使用提示詞建立"],
  ["Set up remote automation in chat", "在对话中设置远程自动化", "在對話中設定遠端自動化"],
  ["Set up or change a remote automation in chat", "在对话中设置或修改远程自动化", "在對話中設定或變更遠端自動化"],
  ["Describe what should run and when — the agent will ask any follow-up questions and configure the schedule for you.", "描述要执行的任务和时间。智能体会询问所需细节并设置运行计划。", "描述要執行的工作與時間。代理會詢問所需細節並設定執行排程。"],
  ["Set up in chat", "在对话中设置", "在對話中設定"],
  ["Edit in chat", "在对话中编辑", "在對話中編輯"],
  ["Copy thread link", "复制话题链接", "複製討論串連結"],
  ["Copied thread link", "已复制话题链接", "已複製討論串連結"],
  ["Thread link copied", "话题链接已复制", "討論串連結已複製"],
  ["Quoted message", "引用的消息", "引用的訊息"],
  ["Accept all", "全部接受", "全部接受"],
  ["Reject all", "全部拒绝", "全部拒絕"],
  ["Import from Chrome", "从 Chrome 导入", "從 Chrome 匯入"],
  ["Chrome profile", "Chrome 配置文件", "Chrome 設定檔"],
  ["Select Chrome profile", "选择 Chrome 配置文件", "選擇 Chrome 設定檔"],
  ["Checking Chrome profiles...", "正在检查 Chrome 配置文件...", "正在檢查 Chrome 設定檔..."],
  ["Could not check Chrome profiles.", "无法检查 Chrome 配置文件。", "無法檢查 Chrome 設定檔。"],
  ["No local Chrome profile available. Managed and work profiles are excluded.", "没有可用的本地 Chrome 配置文件。受管理和工作用的配置文件已排除。", "沒有可用的本機 Chrome 設定檔。受管理和工作用的設定檔已排除。"],
  ["Sites in Chrome", "Chrome 中的站点", "Chrome 中的網站"],
  ["Signed in in Chrome", "已在 Chrome 中登录", "已在 Chrome 中登入"],
  ["Search Chrome sites", "搜索 Chrome 中的站点", "搜尋 Chrome 中的網站"],
  ["Back to Cookies by Site", "返回站点 Cookie 列表", "返回各網站的 Cookie 清單"],
  ["No sites have cookies in this Chrome profile.", "此 Chrome 配置文件中没有保存任何站点的 Cookie。", "此 Chrome 設定檔沒有儲存任何網站的 Cookie。"],
  ["No cookies found for the selected sites in Chrome.", "Chrome 中没有所选站点的 Cookie。", "Chrome 中沒有所選網站的 Cookie。"],
  ["Couldn't load Chrome profiles.", "无法加载 Chrome 配置文件。", "無法載入 Chrome 設定檔。"],
  ["Couldn't load Chrome sites.", "无法加载 Chrome 中的站点。", "無法載入 Chrome 中的網站。"],
  ["Choose sites to sign into using your Chrome sessions. Nothing is selected until you choose it.", "选择要使用 Chrome 登录状态的站点。默认不选中任何站点。", "選擇要使用 Chrome 登入狀態的網站。預設不勾選任何網站。"],
  ["Chrome blocked cookie access while running. Open chrome://inspect/#remote-debugging in Chrome, turn on remote debugging, then try again.", "Chrome 运行时阻止了 Cookie 访问。请在 Chrome 中打开 chrome://inspect/#remote-debugging，启用远程调试后重试。", "Chrome 執行時封鎖了 Cookie 存取。請在 Chrome 中開啟 chrome://inspect/#remote-debugging，啟用遠端偵錯後再試。"],
  ["Chrome blocked cookie access while running. Open", "Chrome 运行时阻止了 Cookie 访问。请打开", "Chrome 執行時封鎖了 Cookie 存取。請開啟"],
  ["in Chrome, turn on remote debugging, then try again.", "（在 Chrome 中），启用远程调试后重试。", "（在 Chrome 中），啟用遠端偵錯後再試。"],
  ["Copy Chrome remote debugging link", "复制 Chrome 远程调试链接", "複製 Chrome 遠端偵錯連結"],
  ["Copied Chrome remote debugging link", "已复制 Chrome 远程调试链接", "已複製 Chrome 遠端偵錯連結"],
  ["Open Google Chrome on the machine running Antigravity.", "在运行 Antigravity 的电脑上打开 Google Chrome。", "在執行 Antigravity 的電腦上開啟 Google Chrome。"],
  ["DevTools port is still closed. Please make sure Chrome is running with remote debugging enabled.", "DevTools 端口仍未开启。请确认 Chrome 正在运行并已启用远程调试。", "DevTools 連接埠仍未開啟。請確認 Chrome 正在執行並已啟用遠端偵錯。"],
  ["No sites have cookies in the built-in browser.", "内置浏览器中没有保存任何站点的 Cookie。", "內建瀏覽器沒有儲存任何網站的 Cookie。"],
  ["Cleared built-in browser data", "已清除内置浏览器数据", "已清除內建瀏覽器資料"],
  ["Cleared built-in browser history", "已清除内置浏览器的浏览记录", "已清除內建瀏覽器的瀏覽記錄"],
  ["Choose what to clear from the built-in browser. It can't be undone.", "选择要从内置浏览器中清除的数据。此操作无法撤销。", "選擇要從內建瀏覽器清除的資料。此操作無法復原。"],
  ["Cookies, site storage and cache. Signs you out of all sites in the built-in browser and reloads its open tabs.", "清除 Cookie、站点存储和缓存。你会退出内置浏览器中所有站点的登录，已打开的标签页会重新加载。", "清除 Cookie、網站儲存空間和快取。你會登出內建瀏覽器中的所有網站，已開啟的分頁會重新載入。"],
  ["An agent is using the built-in browser. Clearing its data signs the agent out of sites and may interrupt its task.", "智能体正在使用内置浏览器。清除数据会使智能体退出站点登录，可能中断任务。", "代理正在使用內建瀏覽器。清除資料會讓代理登出網站，可能中斷工作。"],
  ["Clear visited URLs and autocomplete suggestions from the built-in browser.", "清除内置浏览器的访问记录和自动补全建议。", "清除內建瀏覽器的瀏覽記錄與自動完成建議。"],
  ["Cookie name", "Cookie 名称", "Cookie 名稱"],
  ["Computer app access", "桌面应用访问权限", "桌面應用程式存取權限"],
  ["Computer use: app permissions", "桌面控制：应用权限", "桌面控制：應用程式權限"],
  ["This app is blocked for computer use.", "桌面控制无法访问此应用。", "桌面控制無法存取此應用程式。"],
  ["Waiting for you to approve computer app access", "正在等待你批准访问桌面应用", "正在等待你核准存取桌面應用程式"],
  ["Waiting for computer app access approval", "正在等待桌面应用访问授权", "正在等待桌面應用程式存取授權"],
  ["Stop all agents", "停止所有智能体", "停止所有代理"],
  ["Context Window", "上下文窗口", "上下文視窗"],
  ["Instructions and tools", "指令与工具", "指令與工具"],
  ["Compacted since the last response; counts update after the next one.", "自上次回复后已压缩。计数将在下一次回复后更新。", "自上次回覆後已壓縮。計數將在下一次回覆後更新。"],
  ["Compacting", "正在压缩", "正在壓縮"],
  ["Compacting...", "正在压缩...", "正在壓縮..."],
  ["Compacting…", "正在压缩…", "正在壓縮…"],
  ["Cloud", "云端", "雲端"],
  ["Controls permissions for cloud conversations.", "控制智能体在云端对话中的操作权限。", "控制代理在雲端對話中的操作權限。"],
  ["Your Cloud setting", "当前为您的云端默认设置", "目前為您的雲端預設設定"],
  ["Clone from Cloud", "从云端克隆", "從雲端複製"],
  ["Open in Cloud", "在云端打开", "在雲端開啟"],
  ["Open in Remote", "在远程打开", "在遠端開啟"],
  ["Search Cloud…", "搜索云端…", "搜尋雲端…"],
  ["Search Remote…", "搜索远程…", "搜尋遠端…"],
  ["The cloud workspace is not running", "云端工作区未运行", "雲端工作區未執行"],
  ["The remote workspace is not running", "远程工作区未运行", "遠端工作區未執行"],
  ["Messaging subagents isn't supported in cloud conversations yet.", "云端对话暂不支持直接向子智能体发送消息。", "雲端對話暫不支援直接向子代理傳送訊息。"],
  ["Messaging subagents isn't supported in remote conversations yet.", "远程对话暂不支持直接向子智能体发送消息。", "遠端對話暫不支援直接向子代理傳送訊息。"],
  ["Cloud agents are busy", "云端智能体繁忙", "雲端代理忙碌中"],
  ["Only GitHub repos are included in Cloud", "云端模式仅包含 GitHub 仓库", "雲端模式僅包含 GitHub 儲存庫"],
  ["Failed to create cloud project", "创建云端项目失败", "建立雲端專案失敗"],
  ["Pick up this cloud conversation on your phone or in any browser. Scan the QR code or open the link below.", "在手机或任意浏览器中接续此云端对话。请扫描二维码或打开下方链接。", "在手機或任何瀏覽器中繼續此雲端對話。請掃描 QR 碼或開啟下方連結。"],
  ["Error: Artifacts from cloud conversations are not available here.", "错误：此处无法访问云端对话中的交付工件。", "錯誤：此處無法存取雲端對話中的交付成品。"],
  ["Available in Cloud", "云端可用", "可在雲端使用"],
  ["Uses your local files and tools. Schedules only.", "使用您的本地文件与工具，仅支持定时计划。", "使用您的本機檔案與工具，僅支援排程。"],
  ["Runs even when your computer is off. Schedules and events.", "即使电脑关机也能运行，支持定时计划与事件触发。", "即使電腦關機也能執行，支援排程與事件觸發。"],
  ["Runs even when your computer is off. Schedules only.", "即使电脑关机也能运行，仅支持定时计划。", "即使電腦關機也能執行，僅支援排程。"],
  ["Subtitle", "副标题", "副標題"],
  ["Automatically pin conversations when you send a message. Unpin as needed to keep your Pinned list focused.", "发送消息时自动置顶对话。可按需取消置顶，保持置顶列表精简聚焦。", "傳送訊息時自動釘選對話。可視需要取消釘選，讓清單保持精簡。"],
  ["Keep running conversations in a separate Working section instead of in the Inbox.", "将运行中的对话单独归入「正在工作」分组，而不放在收件箱中。", "將執行中的對話移到獨立的「工作中」區段。"],
  ["Move idle Inbox conversations to Resolved automatically after the selected time.", "在选定时间后自动将空闲的收件箱对话移至「已解决」。", "在選定的時間後，自動將收件匣中閒置的對話移到「已解決」。"],
  ["Working Section", "「正在工作」分组", "「工作中」區段"],
  ["Locked while grouped by Status", "按状态分组时已锁定", "依狀態分組時鎖定"],
  ["Workspace + Worktree", "工作区 + Worktree", "工作區 + Worktree"],
  ["Project + Worktree", "项目 + Worktree", "專案 + Worktree"],
  // Antigravity 2.39 / 2.40.0 — 归档会话视图与恢复/移动操作
  ["Projects (Archived)", "项目管理（已归档）", "專案管理（已封存）"],
  ["Workspaces (Archived)", "工作区（已归档）", "工作區（已封存）"],
  ["Conversations (Archived)", "对话管理（已归档）", "對話管理（已封存）"],
  ["Restore Conversation", "恢复对话", "還原對話"],
  ["Move Conversation", "移动对话", "移動對話"],
  ["Couldn't restore conversation", "无法恢复对话", "無法還原對話"],
  ["Couldn't move conversation", "无法移动对话", "無法移動對話"],
  ["Failed to restore conversation", "恢复对话失败", "還原對話失敗"],
  ["Failed to move conversation", "移动对话失败", "移動對話失敗"],
  // Antigravity 2.39 / 2.40.0 — Banked Resets 与额度提示
  ["Banked Resets", "备选重置次数", "備用重設次數"],
  ["Refill your Gemini limits to 100%. The soonest-expiring reset is used first.", "将 Gemini 额度恢复至 100%，优先消耗最早过期的重置次数。", "將 Gemini 額度恢復至 100%，優先消耗最早過期的重設次數。"],
  ["Use 1 banked reset?", "使用 1 次备选重置？", "使用 1 次備用重設？"],
  ["Resetting...", "正在重置...", "正在重設..."],
  ["soonest-expiring banked reset", "最早过期的额度重置券", "最早到期的額度重設券"],
  ["Gemini quota restored to 100%! Your banked reset was applied.", "Gemini 额度已恢复至 100%！额度重置券已生效。", "Gemini 額度已恢復至 100%！額度重設券已套用。"],
  ["Could not reset quota right now. Please try again in a moment.", "暂时无法重置额度，请稍后再试。", "暫時無法重設額度，請稍後再試。"],
  ["Only your Google One family plan manager can redeem banked resets.", "仅 Google One 家庭方案管理员可兑换备选重置。", "僅 Google One 家庭方案管理員可兌換備用重設。"],
  ["Banked resets cannot be used right now.", "当前无法使用备选重置。", "目前無法使用備用重設。"],
  ["Out of quota", "额度已用完", "額度已用完"],
  ["Antigravity Starter Quota", "Antigravity 入门额度", "Antigravity 入門額度"],
  ["Starter Quota", "入门额度", "入門額度"],
  ["AI Credits are used when you've exceeded your model quota.", "超出模型额度后将使用 AI 积分。", "超出模型額度後將使用 AI 點數。"],
  // Antigravity 2.39 / 2.40.0 — 权限体系
  ["Grant permission", "授予权限", "授予權限"],
  ["Review permissions", "查看权限", "檢視權限"],
  ["Next: Review Permissions", "下一步：查看权限", "下一步：檢視權限"],
  ["Cloud Permissions", "云端权限", "雲端權限"],
  ["Approved Sites", "已批准的网站", "已核准的網站"],
  ["Site Access", "网站访问权限", "網站存取權限"],
  ["Configure the websites the agent can visit or read.", "配置智能体可访问或读取的网站。", "設定代理程式可造訪或讀取的網站。"],
  ["Needs permission to continue.", "需要权限才能继续。", "需要權限才能繼續。"],
  ["App permissions are unavailable right now.", "当前无法获取应用权限。", "目前無法取得應用程式權限。"],
  ["Failed to resolve permissions. Please try again.", "解析权限失败，请重试。", "解析權限失敗，請重試。"],
  ["Failed to update permissions. Please try again.", "更新权限失败，请重试。", "更新權限失敗，請重試。"],
  ["Could not apply the selected permissions.", "无法应用所选权限。", "無法套用所選權限。"],
  ["Manage workspace agent settings and permissions.", "管理工作区智能体设置与权限。", "管理工作區代理程式設定與權限。"],
  ["Manage project agent settings and permissions.", "管理项目智能体设置与权限。", "管理專案代理程式設定與權限。"],
  ["The app needs both permissions to use your computer.", "应用需要这两项权限才能操作你的电脑。", "應用程式需要這兩項權限才能操作你的電腦。"],
  ["Requesting your permission:", "请求你的权限：", "請求你的權限："],
  ["Requesting your permission to open site:", "请求权限以打开网站：", "請求權限以開啟網站："],
  ["Requesting your permission to download from:", "请求权限以下载自：", "請求權限以下載自："],
  ["Requesting your permission in Terminal:", "在终端中请求你的权限：", "在終端機中請求你的權限："],
  ["Requesting your permission to open URL:", "请求权限以打开链接：", "請求權限以開啟連結："],
  ["Conflicts with your configured Ask permission:", "与你已配置的询问权限冲突：", "與你已設定的詢問權限衝突："],
  // Antigravity 2.40.0 — Voice、Seasonal Touches 与其它新增文案
  ["Hide Seasonal Touches", "隐藏节日装饰", "隱藏節慶裝飾"],
  ["Your sign-in needs an update. Sign in again to use Voice.", "你的登录状态需要更新，请重新登录以使用语音功能。", "你的登入狀態需要更新，請重新登入以使用語音功能。"],
  ["Dismiss voice dictation error", "关闭语音听写错误提示", "關閉語音聽寫錯誤提示"],
  ["Previous voice", "上一个音色", "上一個音色"],
  ["Next voice", "下一个音色", "下一個音色"],
  ["Choose Antigravity's Voice", "选择 Antigravity 语音音色", "選擇 Antigravity 語音音色"],
  ["End Voice mode", "结束语音模式", "結束語音模式"],
  ["Natural voice", "声音自然", "聲音自然"],
  ["Good voice call", "语音通话良好", "語音通話良好"],
  ["Bad voice call", "语音通话不佳", "語音通話不佳"],
  ["Additional voice call feedback", "更多语音通话反馈", "更多語音通話回饋"],
  ["Forked conversation ready", "分支对话已就绪", "分支對話已就緒"],
  ["Your MCP servers", "你的 MCP 服务器", "你的 MCP 伺服器"],
  ["Input required", "需要输入", "需要輸入"],
  ["Get more access", "获取更多权限", "取得更多權限"],
  ["Send feedback or report a problem.", "发送反馈或报告问题。", "傳送意見回饋或回報問題。"],
  ["Use /feedback on its own to open the feedback form", "单独使用 /feedback 以打开反馈表单", "單獨使用 /feedback 以開啟意見回饋表單"],
  ["Feedback is not available here", "此处暂不支持反馈", "此處暫不支援意見回饋"],
  ["Side Question Conversation Log", "支线提问对话记录", "支線提問對話紀錄"],
  ["When toggled on, Antigravity collects usage data to help Google enhance performance and features.", "开启后，Antigravity 将收集使用数据，帮助 Google 改进性能与功能。", "開啟後，Antigravity 將收集使用資料，協助 Google 改進效能與功能。"]
];

function hostUiSupplements(locale) {
  const terms = Object.fromEntries(HOST_UI_SUPPLEMENTS.map(([key, cn, tw]) => [key, locale === 'zh-TW' ? tw : cn]));
  if (locale === 'zh-SG') {
    terms["Describe what should run and when — the agent will ask any follow-up questions and configure the schedule for you."] = "描述要执行的任务和时间。Agent会询问所需细节并设置运行计划。";
    terms["An agent is using the built-in browser. Clearing its data signs the agent out of sites and may interrupt its task."] = "Agent正在使用内置浏览器。清除数据会使Agent退出站点登录，可能中断任务。";
    terms["Stop all agents"] = "停止所有 Agent";
    terms["Controls permissions for cloud conversations."] = "控制 Agent 在云端对话中的操作权限。";
    terms["Messaging subagents isn't supported in cloud conversations yet."] = "云端对话暂不支持直接向 Subagent 发送消息。";
    terms["Messaging subagents isn't supported in remote conversations yet."] = "远程对话暂不支持直接向 Subagent 发送消息。";
    terms["Cloud agents are busy"] = "云端 Agent 繁忙";
  }
  return terms;
}

const LOCAL_SUPPLEMENTS = {
  'zh-CN': {
    ...hostUiSupplements('zh-CN'),
    'Higher limits on AI Ultra': 'AI Ultra 享有更高额度',
    'Upgrade to AI Ultra': '升级到 AI Ultra',
    'Applies to messages sent after this turn': '对本轮之后发送的消息生效',
    'Applies to /btw and messages sent after this turn': '对支线提问 (/btw) 及本轮之后发送的消息生效',
    'Customizations views': '自定义视图',
    'Too many requests, please try again in a bit!': '请求过于频繁，请稍后再试！',
    'Resource exhausted': '配额已耗尽',
    'Quota exhausted': '配额已耗尽',
    'Model quota exhausted': '模型配额已耗尽',
    'Model cannot be changed while the agent is running': '智能体运行期间无法切换模型',
    'Permissions cannot be changed while the agent is running': '智能体运行期间无法更改权限',
    'New automation': '新建自动化',
    'Failed to create automation.': '创建自动化失败。',
    'Failed to send queued message': '发送排队消息失败',
    'Plugin permissions': '插件权限',
    'Terminal window': '终端窗口',
    'Model selection': '模型选择',
    'Auto (detected)': '自动（检测）',
    'Search by name or username': '按名称或用户名搜索',
    'Ignore events triggered by the automation owner to avoid self-trigger loops.': '忽略由自动化所有者触发的事件，避免自触发循环。',
    "Matches this automation's active identity.": '匹配此自动化的当前身份。',
    'No plugin loads from this folder.': '该文件夹下未加载任何插件。',
    'Terminal: Select All': '终端：全选',
    'Select Sidebar Item 1': '选择侧边栏第 1 项',
    'Select Sidebar Item 2': '选择侧边栏第 2 项',
    'Select Sidebar Item 3': '选择侧边栏第 3 项',
    'Select Sidebar Item 4': '选择侧边栏第 4 项',
    'Select Sidebar Item 5': '选择侧边栏第 5 项',
    'Select Sidebar Item 6': '选择侧边栏第 6 项',
    'Select Sidebar Item 7': '选择侧边栏第 7 项',
    'Select Sidebar Item 8': '选择侧边栏第 8 项',
    'Select Sidebar Item 9': '选择侧边栏第 9 项',
    'Paste': '粘贴',
    'Leaving Soon': '即将下线'
  },
  'zh-SG': {
    ...hostUiSupplements('zh-SG'),
    'Higher limits on AI Ultra': 'AI Ultra 享有更高额度',
    'Upgrade to AI Ultra': '升级到 AI Ultra',
    'Applies to messages sent after this turn': '对本轮之后发送的消息生效',
    'Applies to /btw and messages sent after this turn': '对支线提问 (/btw) 及本轮之后发送的消息生效',
    'Customizations views': '自定义视图',
    'Too many requests, please try again in a bit!': '请求过于频繁，请稍后再试！',
    'Resource exhausted': '配额已耗尽',
    'Quota exhausted': '配额已耗尽',
    'Model quota exhausted': '模型配额已耗尽',
    'Model cannot be changed while the agent is running': 'Agent 运行期间无法切换模型',
    'Permissions cannot be changed while the agent is running': 'Agent 运行期间无法更改权限',
    'New automation': '新建 Automation',
    'Failed to create automation.': '创建 Automation 失败。',
    'Failed to send queued message': '发送排队消息失败',
    'Plugin permissions': 'Plugin 权限',
    'Terminal window': '终端窗口',
    'Model selection': '模型选择',
    'Auto (detected)': '自动（检测）',
    'Search by name or username': '按名称或用户名搜索',
    'Ignore events triggered by the automation owner to avoid self-trigger loops.': '忽略由 Automation 所有者触发的事件，避免自触发循环。',
    "Matches this automation's active identity.": '匹配此 Automation 的当前身份。',
    'No plugin loads from this folder.': '该文件夹下未加载任何 Plugin。',
    'Terminal: Select All': '终端：全选',
    'Select Sidebar Item 1': '选择侧边栏第 1 项',
    'Select Sidebar Item 2': '选择侧边栏第 2 项',
    'Select Sidebar Item 3': '选择侧边栏第 3 项',
    'Select Sidebar Item 4': '选择侧边栏第 4 项',
    'Select Sidebar Item 5': '选择侧边栏第 5 项',
    'Select Sidebar Item 6': '选择侧边栏第 6 项',
    'Select Sidebar Item 7': '选择侧边栏第 7 项',
    'Select Sidebar Item 8': '选择侧边栏第 8 项',
    'Select Sidebar Item 9': '选择侧边栏第 9 项',
    'Paste': '粘贴',
    'Leaving Soon': '即将下线'
  },
  'zh-TW': {
    ...hostUiSupplements('zh-TW'),
    'Higher limits on AI Ultra': 'AI Ultra 享有更高額度',
    'Upgrade to AI Ultra': '升級至 AI Ultra',
    'Applies to messages sent after this turn': '對本輪之後發送的訊息生效',
    'Applies to /btw and messages sent after this turn': '對支線提問 (/btw) 及本輪之後發送的訊息生效',
    'Customizations views': '自訂視圖',
    'Too many requests, please try again in a bit!': '請求過於頻繁，請稍後再試！',
    'Resource exhausted': '配額已用盡',
    'Quota exhausted': '配額已用盡',
    'Model quota exhausted': '模型配額已用盡',
    'Model cannot be changed while the agent is running': '代理執行期間無法切換模型',
    'Permissions cannot be changed while the agent is running': '代理執行期間無法變更權限',
    'New automation': '新增自動化',
    'Failed to create automation.': '建立自動化失敗。',
    'Failed to send queued message': '傳送佇列訊息失敗',
    'Plugin permissions': '外掛權限',
    'Terminal window': '終端機視窗',
    'Model selection': '模型選擇',
    'Auto (detected)': '自動（偵測）',
    'Search by name or username': '依名稱或使用者名稱搜尋',
    'Ignore events triggered by the automation owner to avoid self-trigger loops.': '忽略由自動化擁有者觸發的事件，避免自我觸發迴圈。',
    "Matches this automation's active identity.": '符合此自動化目前使用的身分。',
    'No plugin loads from this folder.': '此資料夾未載入任何外掛。',
    'Terminal: Select All': '終端機：全選',
    'Select Sidebar Item 1': '選取側邊欄第 1 項',
    'Select Sidebar Item 2': '選取側邊欄第 2 項',
    'Select Sidebar Item 3': '選取側邊欄第 3 項',
    'Select Sidebar Item 4': '選取側邊栏第 4 項'.replace('栏', '欄'),
    'Select Sidebar Item 5': '選取側邊欄第 5 項',
    'Select Sidebar Item 6': '選取側邊欄第 6 項',
    'Select Sidebar Item 7': '選取側邊欄第 7 項',
    'Select Sidebar Item 8': '選取側邊欄第 8 項',
    'Select Sidebar Item 9': '選取側邊欄第 9 項',
    'Paste': '貼上',
    'Leaving Soon': '即將下線'
  }
};

const LOCAL_OVERRIDES = {
  'zh-CN': {
    'When toggled on, Antigravity collects usage data to help Google enhance performance and features.':
      '开启后，Antigravity 将收集使用数据，帮助 Google 改进性能与功能。'
  },
  'zh-SG': {
    'When toggled on, Antigravity collects usage data to help Google enhance performance and features.':
      '开启后，Antigravity 将收集使用数据，帮助 Google 改进性能与功能。'
  },
  'zh-TW': {
    'When toggled on, Antigravity collects usage data to help Google enhance performance and features.':
      '開啟後，Antigravity 將收集使用資料，協助 Google 改進效能與功能。'
  }
};

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function stripBom(raw) {
  return typeof raw === 'string' && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : String(raw || '');
}

function readGitHeadInfo(repoDir) {
  try {
    const sha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const date = execFileSync('git', ['-C', repoDir, 'log', '-1', '--format=%cs'], { encoding: 'utf8' }).trim();
    const subject = execFileSync('git', ['-C', repoDir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim();
    return { commit: sha, shortCommit: sha.slice(0, 7), commitDate: date, commitSubject: subject };
  } catch {
    return { commit: '', shortCommit: '', commitDate: '', commitSubject: '' };
  }
}

async function fetchJson(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'antigravity-theme-sync-i18n', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return JSON.parse(stripBom(await res.text()));
}

async function fetchGithubHead(repo, branch) {
  try {
    const data = await fetchJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, 10000);
    const sha = String(data?.sha || '');
    const commitDate = String(data?.commit?.committer?.date || '').slice(0, 10);
    const commitSubject = String(data?.commit?.message || '').split('\n')[0].trim();
    return { commit: sha, shortCommit: sha.slice(0, 7), commitDate, commitSubject };
  } catch {
    return { commit: '', shortCommit: '', commitDate: '', commitSubject: '' };
  }
}

function buildRawUrl(repo, ref, relPath) {
  return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${relPath.replace(/^\/+/, '')}`;
}

export function mergeLocaleDictionaries({ langpackDict = {}, zhLauncherPhrases = {}, localSupplements = {}, localOverrides = {}, locale = 'zh-CN' }) {
  const merged = {};
  const seenLower = new Set();

  const tryAdd = (k, v, { overwrite = false } = {}) => {
    const key = String(k || '').trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (!key || !val) return;
    if (key.startsWith('__') || key.startsWith('_')) return;
    if (KEEP_UNTRANSLATED_KEYS.has(key)) return;
    const low = key.toLowerCase();
    if (!overwrite && (Object.prototype.hasOwnProperty.call(merged, key) || seenLower.has(low))) {
      return;
    }
    merged[key] = val;
    seenLower.add(low);
  };

  // 1. Primary curated entries from antigravity-langpack
  for (const [k, v] of Object.entries(langpackDict || {})) {
    tryAdd(k, v, { overwrite: true });
  }

  // 2. Supplementary IDE & UI entries from antigravity-zh-launcher (only fill missing keys)
  //    For zh-SG (English-tech-term variant), skip terms that translate Agent/Subagent/Artifact/Workspace
  const skipTechTermForSg = locale === 'zh-SG' ? /\b(?:agent|subagent|artifact|workspace|skill|plugin|mcp)\b/i : null;
  for (const [k, v] of Object.entries(zhLauncherPhrases || {})) {
    if (skipTechTermForSg && skipTechTermForSg.test(k)) continue;
    tryAdd(k, v, { overwrite: false });
  }

  // 3. Clean local 2.35.1+ supplements (fill missing keys)
  for (const [k, v] of Object.entries(localSupplements || {})) {
    tryAdd(k, v, { overwrite: false });
  }

  // 4. Explicit local overrides (correct upstream mistranslations, e.g. telemetry privacy wording)
  for (const [k, v] of Object.entries(localOverrides || {})) {
    tryAdd(k, v, { overwrite: true });
  }

  // Ensure keep-untranslated terms are never present
  for (const keep of KEEP_UNTRANSLATED_KEYS) {
    delete merged[keep];
  }

  return merged;
}

export async function syncChineseLocales({ fromLocalDir = '', dryRun = false } = {}) {
  const existingUpstreams = fs.existsSync(UPSTREAMS_PATH)
    ? JSON.parse(stripBom(fs.readFileSync(UPSTREAMS_PATH, 'utf8')))
    : {};

  let lpHead;
  let zlHead;
  const lpDicts = {};
  const zlDicts = {};

  if (fromLocalDir) {
    const lpDir = path.join(fromLocalDir, 'antigravity-langpack');
    const zlDir = path.join(fromLocalDir, 'antigravity-zh-launcher');
    if (!fs.existsSync(lpDir)) throw new Error(`Missing local antigravity-langpack directory: ${lpDir}`);
    if (!fs.existsSync(zlDir)) throw new Error(`Missing local antigravity-zh-launcher directory: ${zlDir}`);
    lpHead = readGitHeadInfo(lpDir);
    zlHead = readGitHeadInfo(zlDir);
    for (const [loc, rel] of Object.entries(UPSTREAM_SPECS.langpack.files)) {
      lpDicts[loc] = JSON.parse(stripBom(fs.readFileSync(path.join(lpDir, rel), 'utf8')));
    }
    for (const [loc, rel] of Object.entries(UPSTREAM_SPECS.zhLauncher.files)) {
      const raw = JSON.parse(stripBom(fs.readFileSync(path.join(zlDir, rel), 'utf8')));
      zlDicts[loc] = raw && typeof raw.phrases === 'object' ? raw.phrases : raw;
    }
  } else {
    lpHead = await fetchGithubHead(UPSTREAM_SPECS.langpack.repo, UPSTREAM_SPECS.langpack.branch);
    zlHead = await fetchGithubHead(UPSTREAM_SPECS.zhLauncher.repo, UPSTREAM_SPECS.zhLauncher.branch);
    const lpRef = lpHead.commit || UPSTREAM_SPECS.langpack.branch;
    const zlRef = zlHead.commit || UPSTREAM_SPECS.zhLauncher.branch;
    for (const [loc, rel] of Object.entries(UPSTREAM_SPECS.langpack.files)) {
      lpDicts[loc] = await fetchJson(buildRawUrl(UPSTREAM_SPECS.langpack.repo, lpRef, rel));
    }
    for (const [loc, rel] of Object.entries(UPSTREAM_SPECS.zhLauncher.files)) {
      const raw = await fetchJson(buildRawUrl(UPSTREAM_SPECS.zhLauncher.repo, zlRef, rel));
      zlDicts[loc] = raw && typeof raw.phrases === 'object' ? raw.phrases : raw;
    }
  }

  let cbHead;
  if (fromLocalDir) {
    const cbDir = path.join(fromLocalDir, 'chuanban-antigravity-theme-patch');
    if (fs.existsSync(cbDir)) cbHead = readGitHeadInfo(cbDir);
  } else {
    try {
      cbHead = await fetchGithubHead(UPSTREAM_SPECS.chuanban.repo, UPSTREAM_SPECS.chuanban.branch);
    } catch {
      cbHead = existingUpstreams?.upstreams?.chuanban;
    }
  }

  const themeHead = (() => {
    try {
      const sha = execFileSync('git', ['-C', ROOT_DIR, 'rev-parse', 'upstream/main'], { encoding: 'utf8' }).trim();
      const date = execFileSync('git', ['-C', ROOT_DIR, 'log', '-1', '--format=%cs', 'upstream/main'], { encoding: 'utf8' }).trim();
      return { commit: sha, shortCommit: sha.slice(0, 7), commitDate: date };
    } catch {
      return existingUpstreams?.upstreams?.theme || { commit: 'e3be59c', shortCommit: 'e3be59c', commitDate: '' };
    }
  })();

  const summary = {};
  const localeStats = {};

  if (!dryRun) {
    fs.mkdirSync(I18N_DIR, { recursive: true });
  }

  for (const loc of SUPPORTED_CHINESE_LOCALES) {
    const zlPhrases = loc === 'zh-TW' ? zlDicts['zh-TW'] : zlDicts['zh-CN'];
    const merged = mergeLocaleDictionaries({
      langpackDict: lpDicts[loc],
      zhLauncherPhrases: zlPhrases,
      localSupplements: LOCAL_SUPPLEMENTS[loc],
      localOverrides: LOCAL_OVERRIDES[loc],
      locale: loc
    });
    const serialized = JSON.stringify(merged, null, 2) + '\n';
    const outPath = path.join(I18N_DIR, `${loc}.json`);
    const prevCount = fs.existsSync(outPath)
      ? Object.keys(JSON.parse(stripBom(fs.readFileSync(outPath, 'utf8')))).length
      : 0;
    if (!dryRun) {
      fs.writeFileSync(outPath, serialized, 'utf8');
      if (loc === 'zh-CN') {
        // Keep core/i18n.json in sync as backward-compatible default fallback
        fs.writeFileSync(path.join(CORE_DIR, 'i18n.json'), serialized, 'utf8');
      }
    }
    const count = Object.keys(merged).length;
    localeStats[loc] = {
      file: `core/i18n/${loc}.json`,
      entries: count,
      sha256: sha256Text(serialized)
    };
    summary[loc] = { prevCount, count, delta: count - prevCount };
  }

  const nowIso = new Date().toISOString();
  const upstreamsDoc = {
    schemaVersion: 1,
    updatedAt: nowIso,
    upstreams: {
      theme: {
        ...UPSTREAM_SPECS.theme,
        commit: themeHead.commit || existingUpstreams?.upstreams?.theme?.commit || '',
        shortCommit: themeHead.shortCommit || existingUpstreams?.upstreams?.theme?.shortCommit || '',
        commitDate: themeHead.commitDate || existingUpstreams?.upstreams?.theme?.commitDate || ''
      },
      langpack: {
        ...UPSTREAM_SPECS.langpack,
        commit: lpHead.commit || existingUpstreams?.upstreams?.langpack?.commit || '',
        shortCommit: lpHead.shortCommit || existingUpstreams?.upstreams?.langpack?.shortCommit || '',
        commitDate: lpHead.commitDate || existingUpstreams?.upstreams?.langpack?.commitDate || '',
        commitSubject: lpHead.commitSubject || existingUpstreams?.upstreams?.langpack?.commitSubject || ''
      },
      zhLauncher: {
        ...UPSTREAM_SPECS.zhLauncher,
        commit: zlHead.commit || existingUpstreams?.upstreams?.zhLauncher?.commit || '',
        shortCommit: zlHead.shortCommit || existingUpstreams?.upstreams?.zhLauncher?.shortCommit || '',
        commitDate: zlHead.commitDate || existingUpstreams?.upstreams?.zhLauncher?.commitDate || '',
        commitSubject: zlHead.commitSubject || existingUpstreams?.upstreams?.zhLauncher?.commitSubject || ''
      },
      chuanban: {
        ...UPSTREAM_SPECS.chuanban,
        commit: cbHead?.commit || existingUpstreams?.upstreams?.chuanban?.commit || 'bd8b937000000000000000000000000000000000',
        shortCommit: cbHead?.shortCommit || existingUpstreams?.upstreams?.chuanban?.shortCommit || 'bd8b937',
        commitDate: cbHead?.commitDate || existingUpstreams?.upstreams?.chuanban?.commitDate || '2026-11-25',
        commitSubject: cbHead?.commitSubject || existingUpstreams?.upstreams?.chuanban?.commitSubject || 'release: v6.0.4 — Antigravity 2.35.2 adaptation, Claude context menu (PR #46) & native menu i18n (#44)'
      },
      contextViewer: { ...UPSTREAM_SPECS.contextViewer },
      agyPowertools: { ...UPSTREAM_SPECS.agyPowertools }
    },
    locales: localeStats
  };

  const trackedUpstreams = existingUpstreams?.upstreams || {};
  for (const [name, upstream] of Object.entries(upstreamsDoc.upstreams)) {
    upstreamsDoc.upstreams[name] = { ...trackedUpstreams[name], ...upstream };
  }
  upstreamsDoc.upstreams = { ...trackedUpstreams, ...upstreamsDoc.upstreams };

  if (!dryRun) {
    fs.writeFileSync(UPSTREAMS_PATH, JSON.stringify(upstreamsDoc, null, 2) + '\n', 'utf8');
  }

  return { ok: true, dryRun, summary, upstreams: upstreamsDoc };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirect) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  let fromLocalDir = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from-local' && i + 1 < argv.length) fromLocalDir = argv[i + 1];
    else if (argv[i].startsWith('--from-local=')) fromLocalDir = argv[i].slice('--from-local='.length);
  }
  try {
    const res = await syncChineseLocales({ fromLocalDir, dryRun });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error('[sync-i18n] Failed:', err?.message || err);
    process.exit(1);
  }
}
