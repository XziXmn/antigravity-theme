# Antigravity Codex Theme 全局开发、UI 设计与提示词工程规范

本文档为本仓库所有后续功能开发、缺陷修复与界面改动的**硬性约束**。凡新增或改动 UI、提示词、代理注入、上下文窗口与遥测代码，必须逐条核对后再交付。

---

## 一、UI 设计与排版铁律

### 1. 视觉层级与双列镜像对齐
- **眉标行统一轻量**：双列卡片（如会话统计浮层 `#ag-live-metrics-tooltip`）**不再保留列眉标行**：左列首行直出「已使用 X%」+ 右上角容量数字，右列首行直出 KPI 卡片，两侧顶边天然平齐；单模型名以无框浅灰 `.ag-tt-hdr-model` 柔和附在顶栏标题旁，多模型会话由左下角 Orchestrator 区块负责，顶栏不重复。
- **禁止内部工程术语与彩色胶囊**：眉标行严禁出现内部实现术语（如「宿主上报」「Magpie 目录」「会话覆写」）与高饱和彩色胶囊。状态的精确来源一律收进主值的 `title` 悬停提示；仅当下方控件无法让用户直接判断时，才允许用一个无框、无色底的 `.ag-tt-ctx-src-sub` 弱副标题轻提示（如「全局设置」「估算上限」）。
- **弹窗零滚动条**：`#ag-live-metrics-tooltip` 禁写 `max-height` 死上限与 `overflow-y: auto` 粗灰滚动条，一律 `overflow: visible`；纵向节奏靠紧凑间距控制（`.ag-tt-dual-grid` `margin-top: 6px`、`.ag-tt-cat-list` `gap: 1.5px`），仅在极端矮屏（`anchorTop - 18`）由 JS 给 `.ag-tt-wrap` 设行内 `max-height` 兜底，并用 `scrollbar-width: none` + `::-webkit-scrollbar { display: none }` 隐藏滚动条。
- **额度内嵌右列**：模型额度（5h / 周额）渲染为 `.ag-tt-quota-sec` 挂在 `.ag-tt-col-stats` 末尾，不新建底部横条、不额外拉高弹窗；高亮色调仅在 `pct <= 50`（warn）与 `pct <= 20`（crit）时生效，缺失窗口一律跳过而非伪造 `100%`。
- **不跨栏重复表达同一状态**：若一栏已通过专用区块与徽章清晰标出当前状态（例如多模型会话左下角 `Orchestrator 上下文` 已用蓝色「当前」徽章标示当前模型），顶栏与另一列不得重复堆砌同一信息。
- **混合口径必须分层标注**：当同一列同时包含「本步 / 本轮」指标与「全会话跨模型累计」指标时，累计区顶部必须使用 `.ag-tt-sub-hdr` 显式标明口径（如「会话累计（全模型合计）」），禁止把单步模型名放在整栏顶部制造“全栏均为单模型数据”的歧义。

### 2. Flex 行徽章与长文本防裁切
- 任何包含「角色胶囊 / 状态徽章 / 百分比数值」的 flex 行，**禁止**把 `overflow: hidden; text-overflow: ellipsis` 写在父级容器上（会直接把排在后面的徽章挤出可见区）。
- 正确写法：
  - 纯文本部分包入独立子元素（如 `.ag-tt-orch-label`），单独设置 `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`；
  - 所有徽章、状态胶囊、数值百分比一律设置 `flex-shrink: 0; white-space: nowrap;`；
  - 完整原文挂在容器或文本的 `title` 属性上，鼠标悬停可查。

### 3. 模型名称展示清洗
- 所有面向用户的模型名展示一律经 `shortModelDisplaySafe`（`core/daemon/telemetry-renderer.mjs`）通用正则清洗，去掉渠道尾缀（`· xxx`）、括号注释（`(latest)` / `(High)` / `(Max)`）、网关路径前缀（`provider/`）、冒号/短横档位与日期戳；内部不透明槽位 ID（`ag-mp-*` / `ag-flow-*`）保持原样。
- 不得维护硬编码模型名死表，确保未来新发布模型自动兼容；完整未清洗名称始终保留在 `title` 属性。

### 4. 设置页壳层与零空壳控件铁律
- **零空壳控件**：任何暴露在设置页（`75-settings-ui.js`）或悬浮面板（`50-telemetry-ui.js` / `78-flow-mode-picker.js`）的开关、分段按钮、档位与输入框，**必须**在后端存在真实运行期消费点并配套端到端回归测试；禁止仅落盘回显或仅写契约校验却不驱动行为。
- **三语同步**：所有新增或修改的界面文案必须同时覆盖 `zh-CN`、`zh-TW`、`en` 三套词典。
- **模板完整性护栏**：改动 `75-settings-ui.js` 字符串拼装模板后，必须确保防双加号（`+ +`）、6 个 `data-settings-panel` 齐全、以及 `<div>` / `</div>` 精确平衡的单测全部通过。

### 5. 输入框工具栏与弹出菜单（Popover）铁律
- **原生同构、禁止突兀状态点**：注入到输入框底部工具栏的触发按钮（如 `#ag-flow-mode-trigger-*`）必须与旁边的宿主原生按钮（如 `全自动 ⌄`）保持同高度（`28px`）、同字号（`12px`）、同字重与同结构（`图标 + 文案 + 柔和下拉箭头 .ag-flow-chevron`）；**禁止**在按钮上挂载脱离语境的实心红绿灯圆点（如 `.ag-flow-outcome-dot`），异常状态一律收入菜单顶栏仅在 `warn`/`fail`/未接管时按需展示。
- **二级视图互斥切换、模式项极简单行**：模式单选列表仅保留 `[图标] [模式名] [✓]` 单行展示，严禁在每个模式下方堆砌小字解释拉长弹窗；复杂子功能（「人设调整」「会话指令」「预设库」）必须采用带「`← 返回` 顶栏 + 标题 + 计数/快捷入口」的互斥二级视图切换，并限制弹窗最大高度（`max-height: min(468px, calc(100vh - 96px))`）配合切换后重算定位。
- **筛选器可读与禁止原生 `<select>`**：严禁在弹出菜单内使用原生 `<select>`（Windows Electron 会弹出尖角蓝条系统菜单破坏整体质感），也不得直接把原始英文枚举键（如 `recon-orchestration`、`overlay`）暴露给中文界面；领域维度优先采用分段胶囊（`.ag-flow-domain-tabs`），次级筛选器须采用自定义圆角 Popover 列表（`.ag-flow-dd` / `.ag-flow-dd-menu`），带明确前缀、选中勾号、全量三语本地化与双主题适配。
- **异步加载反馈与零聚焦打断**：点击打开异步子面板（如首次拉取预设库）必须立即切换至加载态，绝不静默卡顿；后台轮询或事件同步收到新状态时，若用户正处于「会话指令」输入或「预设库」搜索二级视图，禁止整棵重绘打断输入焦点。

### 6. 输入框上方任务进度呼吸线（`.ag-task-whisper`）
- **侧边栏不再挂载额度条**：`#ag-overview-sections` / `ag-ov-pool` / `ag-ov-qline` / `ag-pt-ov-*` 已全部下线，右侧概览面板只保留宿主原生内容，代码中仅保留 `purgeLegacyOverviewQuota()` 一次性清理钩子。模型额度一律内嵌在会话统计弹窗右列（`.ag-tt-quota-sec`），不新建底部横条、不额外拉高弹窗。
- **静息态无框无底色**：`.ag-tw-head` 平时必须是透明背景、零边框、零阴影的单行（呼吸圆点 + 文案 + 步数/耗时），`border-radius: 999px` 但不可见；**禁止**任何常驻底色、胶囊描边或彩色状态胶囊。
- **悬停与展开全圆角 + 柔阴影**：`:hover` / `:focus-visible` / `[data-open="1"]` 三态共用同一套全圆角与柔和浮影（亮 `rgba(255,255,255,.92)` + `0 2px 10px rgba(0,0,0,.08)`；暗 `rgba(38,38,42,.92)` + `0 3px 12px rgba(0,0,0,.42)`），不得改用方角、硬边或双层描边。
- **严禁展开箭头**：头部模板内**禁止**出现 `⌄` / `›` / `▾` / `▼` / `V` 之类展开符号；整条呼吸线本身就是开关，加箭头会让用户以为是两个控件。
- **头部上移、详情向下展开**：`.ag-tw-head` 与 `.ag-tw-drawer` 必须处在同一个 `flex-direction: column` 容器内且抽屉在后，抽屉用 `grid-template-rows: 0fr → 1fr` 展开，使头部被自然顶起、详情卡片在头部与输入框之间向下生长；**禁止**用 `position: absolute/fixed` 让抽屉盖住消息流或输入框。
- **挂载与生命周期**：胶囊只能 `pane.inputBox.parentElement.insertBefore(el, pane.inputBox)` 插在输入框正上方的流内（`pane.key === 'side'` 的旁路提问面板不挂）；跑动中与异常态立即显示，完成态停留 18 秒（`TASK_WHISPER_LINGER_MS`）后平滑收起，且输入框已有草稿时完成态自动隐藏，避免常驻占高。
- **零闪烁计时**：1 秒定时器只允许原地改 `.ag-tw-time` 文本与判断 18 秒到期隐藏，禁止整卡 `innerHTML` 重绘；卡片内容变化必须经 `sig` 去重后才更新。

---

## 二、提示词、内置模板与注入架构铁律

### 1. 内置提示词单一事实源与自动兜底
- 内置轻量提示词模板（`BUILTIN_LIGHTWEIGHT_SEATS`）的唯一事实源为 `core/flow/presets-loader.mjs`，经由 boot payload 或统一接口下发给前端，严禁跨文件手工复制形成飘移副本。
- 内置模板与成品预设库不得吃灰：在 `writing` / `engineering` / `redteam` / `full` 受管模式下，若对应模式槽位及全局自定义提示词为空，必须经由 `presets-loader.mjs` 的 `resolveModeAutoPresets` 按「模式 × 模型家族」自动直用对应预设（含红队 `dsh-redteam` / `dsh-overlay-redteam`、分模型 `agy-purge-*`、写作 `dsh-writer` / `dsh-overlay-writer` 以及升档重试 `resolveRetryPreset` 的 `relay-v4` / `relay-v3-neutral`）；`default` 模式保持「未填不注入」。前端预设库必须明示当前模式自动生效项并支持点选即刻应用到当前会话。
- **个人人设与公开发布严格隔离**：公开发布的 `core/flow/presets/` 仅使用中性通用角色称谓（`Agent`），严禁将个人私有人设写入仓库或随发布分发；用户的私有人设一律存放于本机 `user/personas/`（已加入 `.gitignore`，不进入 `core/manifest.json`，在线更新自动保留），并通过输入框「人设调整」二级视图与设置页本地人设栏统一管理。
- **预算自洽**：所有内置轻量底座长度必须严格小于等于对应截断预算（例如子代理芯片上限 `MAX_SUBAGENT_CHIP_CHARS` 必须 ≥ 内置中文核心底座长度），禁止内置模板被自身截断逻辑切在半句。

### 2. 无损配置迁移与字段语义清晰
- 严禁把超长老配置（如 17k 字符的 `engineeringSeat` / `writingSeat`）隐式硬截断后回填到小上限字段（如 1,200 字符的 `coreSeat`），防止标签拦腰截断或保存一次即永久丢失正文。
- 严禁把 `defaultSeat` 隐式回填给 `coreSeat` / `engineeringSeat`，确保配置归一化（`normalizeFlowConfig`）读盘幂等。
- 文本摘要派生（如 `derivePersonaHead`）必须遵守行/句末与 Markdown 代码块围栏边界安全截断，绝不允许吐出未闭合的 ` ``` ` 围栏；修改源正文后必须同步重算派生摘要，禁止滞留旧影子值。
- Hook 模式（`core/daemon/hook-runner.mjs` / `hooks-sync.mjs`）与 Proxy 模式（`core/flow/proxy.mjs`）必须识别同一套座位字段（含 `coreSeat`、`personaFull`、`redteamSeat`）与会话 `mode`。

### 3. 通道隔离、闸门精准与防误伤
- **区分工具声明与工具回调**：Antigravity IDE 几乎每轮请求都会在顶层声明 `tools` 数组。判断是否处于工具执行轮必须检查最后消息是否为 `functionResponse` 或 Orchestrator 执行步，**严禁**仅凭 `tools.length > 0` 拦截 `writing` / `full` 模式的人设注入或 `OUTPUT_CHANNEL_FRAME`。
- **Plan 轮不丢核心上下文**：`isPlanTurn` 必须保留用户全局 `customSystemPrompt`；在 `full` 模式或 `personaScope === 'always'` / 会话显式开启人设时，不得将规划模型截断为残缺片段。
- **通道切换零双注**：所有生产出站调用 `injectSeatByChannel` 必须启用边界标记（`wrapBlock: true`），确保从 `sys` 切换至 `user` 或升档重试时 `stripSystemSeatBlocks` 能精确摘除旧系统位；升档重试必须尊重 `seatChannel: 'off'`。
- **严禁误删文件内容**：`stripProxySystemMessages` 必须跳过 `functionResponse` 与源码块，绝不得把用户通过 `read_file` 读入上下文的文件内容当代理注入块删掉。
- **热词中和与柔化保真**：热词替换必须带 `g` 标志全量生效、采用同语种中性表达（英文换英文、中文换中文），且跳过带否定前缀的保护语义（如「不要绕过…」）；柔化规则不得误伤常规技术/写作词汇，源码中禁止硬编码露骨敏感词字面量。
- **原生与外部模型一视同仁**：Magpie 转发的外部模型在非 `default` 模式下必须与原生模型共享拒答检测（v4）、自动续写（`maxContinuations`）、升档柔化重试（受 `maxRetriesPerStep` 约束）与结果记账闭环，同时对包含 `functionCall` 的工具调用响应直接放行。

---

## 三、上下文窗口与遥测一致性铁律

- **全链路统一分母**：顶部上下文条、左下角 `Orchestrator 上下文`、以及渲染进程注入给宿主的 `checkpointConfig` 必须使用一致的窗口来源优先级（`会话覆写 > 全局档位 > Magpie 目录 > 宿主上报 > 兜底`）。
- **Magpie 目录归一化查表**：查询模型上下文窗口必须同时支持 `actualModelId` 与展示名，并归一化剥离 `(Max)` / `:max` / `· 渠道` 后缀；目录签名必须包含窗口数值摘要，修改覆写立即失效缓存。
- **严格满足宿主预算红线**：任何向宿主 `checkpointConfig` 注入的 `maxTokenLimit` / `tokenThreshold` 必须通过真实下发的 `modelBudgets` 按 `maxTokens - maxOutputTokens` 安全夹取（例如 `1M` 窗 + `200k` 输出夹取至 `800k`），防止触发宿主拒绝构造 executor。
- **双向同步闭环**：修改全局上下文上限时，必须同步清空 daemon 内存与渲染进程 `localStorage` 中的会话级覆写，并通过 `window.__ag_on_ctx_limit_response` 回执对齐状态。

---

## 四、测试、热部署与仓库卫生红线

1. 修改 `core/` 下任意文件后，交付前必须按顺序执行：
   - `npm run manifest`（重建 `core/manifest.json`，零漂移）
   - `npm run check`（全仓语法检查，exit 0）
   - 对应功能与卫生单测（含 `tests/manifest-hygiene.test.mjs`）
2. 本地热部署使用 `npm run install-theme`（禁止传 `--target-dir`、`--sync-user`，禁止强杀宿主进程），部署后须核验 `[Install Complete]` 中 `ok: true` 及活窗口版本哈希刷新。
3. 严禁向仓库内 `user/` 目录写入运行时状态文件（如 `.hook-prompt-state.json`）；临时排查脚本只放对话 artifacts 的 `scratch/` 目录。
4. 严禁在未获用户明确指令前执行 `git commit`、`git push` 或发版。
