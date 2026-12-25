<div align="center">

<h1>antigravity-theme</h1>

<p><strong>Google Antigravity 的 Codex 昼夜主题、智能额度预测看板、本地 Flow 滑动压缩接管、Magpie 外部模型网关与中文增强套件</strong></p>

<p>
  <a href="#界面预览">界面预览</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#功能全景">功能全景</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#自定义与运维">自定义与运维</a> ·
  <a href="#致谢与参考">致谢与参考</a> ·
  <a href="#english-overview">English</a>
</p>

<p>
  <img src="https://img.shields.io/static/v1?label=Antigravity&message=2.36%2B&color=2B7FFF&labelColor=363636" alt="Antigravity 2.36+">
  <img src="https://img.shields.io/static/v1?label=Node.js&message=%3E%3D%2022.13.0&color=339933&labelColor=363636&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.13.0">
  <img src="https://img.shields.io/static/v1?label=platform&message=macOS%20%C2%B7%20Windows%20%C2%B7%20Linux&color=4B5563&labelColor=363636" alt="macOS · Windows · Linux">
  <img src="https://img.shields.io/static/v1?label=version&message=v1.6.11&color=2B7FFF&labelColor=363636" alt="version v1.6.11">
  <a href="LICENSE"><img src="https://img.shields.io/static/v1?label=license&message=GPL--3.0&color=10B981&labelColor=363636" alt="GPL-3.0 License"></a>
</p>

<p>
  <a href="#界面预览"><img src="https://img.shields.io/static/v1?label=UI%20SHOWCASE&message=6%20PANELS&color=0D9488&style=for-the-badge&labelColor=181818" alt="UI Showcase"></a>
  <a href="#ai-一键引导安装"><img src="https://img.shields.io/static/v1?label=AI%20SETUP&message=SKILL.md&color=2B7FFF&style=for-the-badge&labelColor=181818&logo=googlegemini&logoColor=white" alt="AI Setup"></a>
  <a href="#命令行安装"><img src="https://img.shields.io/static/v1?label=CLI%20INSTALL&message=--only&color=6366F1&style=for-the-badge&labelColor=181818&logo=gnubash&logoColor=white" alt="CLI Install"></a>
</p>

</div>

> 通过本机 CDP 热注入与轻量本地 Flow 代理运行，不修改客户端界面资源结构；统计账单、请求明细、多账号凭据与外部模型密钥全部留存本地，支持 `--only` 按需安装与设置面板内热重载。

---

## 界面预览

<table>
  <tr>
    <th width="50%">智能额度预测 & 统一用量看板</th>
    <th width="50%">本地 Flow 滑动压缩接管 & 双栏遥测</th>
  </tr>
  <tr>
    <td>
      <img src="assets/quota-prediction-dashboard.png" alt="智能额度预测与统一用量看板" width="100%" />
      <p>实时跟踪 5 小时 / 7 天双窗口、60 分钟滑窗燃速与 Empirical Bayes 冷启动预测，配合 3-Card KPI 趋势与 24 小时活动热力图。</p>
    </td>
    <td>
      <img src="assets/sliding-compaction-telemetry.png" alt="本地 Flow 滑动压缩接管与双栏遥测" width="100%" />
      <p>左侧拆分展示上下文窗口占比与真实压缩接管状态（原生压缩 / 滑动压缩），右侧汇总生成速度、缓存命中、思考与正文拆分。</p>
    </td>
  </tr>
  <tr>
    <th>无限滚动请求明细 & 8 维单次诊断</th>
    <th>6 Tab 增强设置 & 多账号凭据库</th>
  </tr>
  <tr>
    <td>
      <img src="assets/requests-detail-panel.png" alt="无限滚动请求明细与 8 维单次诊断" width="100%" />
      <p>解除 200 条硬截断实现无感滚动加载，行内以极简红绿圆点标示状态与缓存骤降，点击任意记录原地展开 8 维单次诊断。</p>
    </td>
    <td>
      <img src="assets/settings-accounts-panel.png" alt="6 Tab 增强设置与多账号凭据库" width="100%" />
      <p>原生嵌入 Antigravity 设置弹窗，集中管理 OAuth2 多账号捕获、防串写切换、低额度自动切号，以及主题、代理、汉化与外部模型网关开关。</p>
    </td>
  </tr>
  <tr>
    <th>Magpie 外部模型网关 & 双向镜像配置</th>
    <th>Orchestrator 分层 & 原生模型注入</th>
  </tr>
  <tr>
    <td>
      <img src="assets/magpie-gateway-panel.png" alt="Magpie 外部模型网关与双向镜像配置" width="100%" />
      <p>自动发现本地网关模型与默认思考档位，集中配置 Orchestrator 规划 / 执行模型与执行降级链，并与原生 Orchestrator 设置实时双向同步。</p>
    </td>
    <td>
      <img src="assets/orchestrator-model-picker.png" alt="Orchestrator 分层与原生模型注入" width="100%" />
      <p>直接在原生模型选择器与 Orchestrator 二级菜单中注入 Magpie 网关模型，支持规划走原生、执行走网关，并在失败时按降级链自动切换。</p>
    </td>
  </tr>
</table>

<details>
<summary>展开查看：Codex 纯白浅色与炭灰深色双主题对比</summary>

![Codex 浅色与深色模式对比](assets/light-dark-themes.png)

</details>

---

## 核心能力

### 1. 智能额度预测 & 统一用量看板

将本地 SQLite 会话账单与后台实时采样序列融合，直观掌握多模型池额度消耗节奏：

- **5h / 7 天混合额度预测**：采用 60 分钟活跃滑窗燃速 + Empirical Bayes 冷启动平滑，结合 7 天均匀先验稳健推算约余时长（`5h 安全 · 周额 X.Xd`），避免刚切号或单日冲刺引发恐慌误报。
- **独立周窗、跨月隔离与重置追踪**：按 `weeklyResetTime - 7d` 精确隔离本轮周消耗基数，周预估与自然月预估独立计算；支持官方手工/全员提前重置与建档前重置识别，准确记录 `5h ×N · 周额 ×M`。
- **顶栏 8 阶动态呼吸彩点**：支持「剩余额度 / 当前会话 / 今日用量 / 本月用量 / 本月费用 / 纯图标」6 种显示模式，圆点、光环与字体同步呈现 8 阶梯度色带（翠绿 → 青绿 → 晴蓝 → 靛紫 → 金黄 → 炽橙 → 绯红 → 深玫红），生成中自动加快呼吸频率。
- **单行自适应 KPI 与无限滚动明细**：`fitSingleLineNodes` 自动微缩溢出副标题确保单行零截断；请求明细支持无感滚动加载与状态/缓存骤降筛选。

### 2. 本地 Flow 滑动压缩代理接管

通过轻量级本地 Flow 代理与最小化入口路由接管，在不打断长链路任务的前提下稳定托管上下文窗口：

- **自动增量滑动压缩**：按模型真实上下文上限（512k / 200k）判定阈值（默认 `70%` / `80%`），后台自动汇总早期历史并保留最近安全尾窗，严格保护 `functionCall` / `functionResponse` 工具调用链不被拆散，支持多轮增量接力与原子回滚。
- **原生压缩接管与主会话绑定**：拦截并改写客户端原生 `/compact` 提示词；通过 `trajectory_meta` 双向映射精准锁定主会话，不受系统提示词中 `<subagents>` 文档干扰。
- **长连接保活与自愈守护**：解除 Node.js 默认 5 分钟请求超时与短 KeepAlive 限制，支持首包前瞬断自动重连、异常退避自愈及看门狗二次复核防误杀。
- **`app.asar` 启动自愈与状态分离**：守护进程启动时自动检测并修复客户端入口补丁，Antigravity 升级后接管不会静默失效，无需手动重开设置开关；界面把「流量接管状态」与「压缩接管次数」拆开呈现，`hijackCount=0` 只代表本轮未触发压缩，不再被误读为接管失败。

### 3. Magpie 外部模型网关 & Orchestrator 路由

把第三方模型中转站接成 Antigravity 的原生模型来源，同时保留官方额度用于调度与降级：

- **本地网关自动发现**：探测 `yetone/magpie` 等本地网关的监听端口与可用模型清单，按需在模型选择器中原生注入「网关模型」分组，无需替换客户端资源文件。
- **Orchestrator / 执行模型分层**：可将规划能力留给官方高配额模型，把执行步骤批量下沉到网关模型；两条链路各自独立选择模型与思考档位。
- **原生设置 ↔ 插件设置双向镜像**：原生 Orchestrator 面板与插件「模型网关」页是同一份配置的两个入口 —— 在任意一侧改规划或执行模型，另一侧实时对齐，不存在「两边各存一套、谁都不生效」的中间态。
- **降级链、冷却自愈与自动回写**：按顺序尝试候选模型，单点失败自动冷却并在窗口结束后重新纳入；跨方言请求统一归一化 `tools` / `tool_choice` / 图片与思考字段，避免上游 Schema 差异导致的整轮失败。执行链一旦降级，后台自动把实际生效的模型回写进配置与原生选项。
- **真实模型名与配额池隔离**：底栏悬浮卡、轮次流转、用量看板与请求明细一律展示上游响应里的真实调用模型，不再被客户端发包前写入的本地回退标签遮蔽；同族模型仍保留可读标签，带 `/` 或 `ag-mp-` / `ag-ext-` 前缀的网关模型自动排除在官方 `Gemini` / `Claude-GPT` 配额池之外。
- **密钥与用量本地留存**：网关地址、密钥与模型别名只写入 `user/config.json`，请求明细与额度统计仍由本地面板统一呈现。

### 4. 中文体验与原生细节

- **多变体中文汉化**：融精校 `3,000+` 词条，`zh-CN` / `zh-SG` / `zh-TW` / `en` 即时切换，含分支名、项目名与代码块防误译守卫。
- **Electron 原生右键菜单汉化**：覆盖复制/粘贴、移动到分组、从最近移除、系统默认打开方式等原生菜单项，并适配 Antigravity `2.36.0` 新的 `data-model-label` 与 `agy models` 制表符输出。
- **AI 中文思考与执行步骤规则**：一键在 `~/.gemini/config/rules/chinese-thinking-and-reply.md` 写入 Always-On 规则，约束思考推理、任务规划、步骤清单（`update_steps` / `update_focus`）、工具摘要与回复语言，代码标识符与原始报错保持英文。

---

## 功能全景

| 模块 | 核心能力 | 默认状态 |
| :--- | :--- | :--- |
| **Codex 昼夜主题** | 纯白浅色 (`codex-pure-white`) 与中性炭灰深色 (`codex-dark`)，随系统外观自动同步 | 默认开启 |
| **额度预测与用量看板** | 顶栏 8 阶呼吸彩点、3-Card KPI 趋势、5h/7 天混合预测、24h 热力图与无限滚动请求明细 | 默认内置 |
| **Flow 代理与滑动压缩** | 本地代理接管、自动增量滑动压缩、原生压缩改写、长连接保活与子智能体模型路由、`app.asar` 启动自愈 | 按需开启接管 |
| **Magpie 外部模型网关** | 本地网关发现、原生模型选择器注入、Orchestrator / 执行模型分层、原生 ↔ 插件双向镜像、降级自动回写与配额池隔离 | 按需开启（随 `flow` 模块提供） |
| **多账号凭据库管理** | 凭据捕获、OAuth2 回环登录、防串写 `pendingSwitch` 切换、低额度自动切号与平滑重启 | 默认内置 |
| **会话统计与状态机** | 输入框底栏紧凑胶囊、四态指示灯、双栏悬浮详情卡（支持可选 **SSH Remote** 远端只读统计） | 默认开启（SSH 可选） |
| **中文系界面本地化** | 融合精校 `3,000+` 词条，支持 **简体中文 (`zh-CN`) / 英文术语简中 (`zh-SG`) / 繁體中文 (`zh-TW`) / 英文** 即时切换，含分支/项目名防误译守卫与原生右键菜单汉化 | 默认开启 |
| **嵌入式增强设置面板** | 原生设置内 6 Tab 面板（外观与状态 / 账号管理 / 提示词与权限 / 代理与恢复 / 模型网关 / 扩展与更新），实时热重载 | 默认内置 |
| **系统级提示词与 Hooks** | 无损托管 `GEMINI.md`、`rules/*.md` 与 `hooks.json`；输入框 Ghost Text 下一句预测（可选） | 默认关闭（按需开启） |

---

## 快速安装

> **前置要求**：**Node.js >= 22.13.0**（见 [package.json](package.json)），已在 **macOS / Windows / Linux** 桌面端验证。插件部署至 `~/.gemini/antigravity/codex-theme`，支持开机自启与热更新；若安装前客户端未开启调试端口，执行 `node install.mjs relaunch` 即可生效。

### AI 一键引导安装

将以下引导词直接发送给你的 AI Agent（Antigravity / Claude Code / Codex 等）：

> 请克隆 `https://github.com/XziXmn/antigravity-theme.git`，先阅读仓库根目录的 `SKILL.md`，然后按顺序执行 `node install.mjs install` 与 `node --disable-warning=ExperimentalWarning install.mjs doctor`。如果我在 Antigravity 内部对话中运行且需要重启以开启调试端口，请不要强行中断当前会话，只需提醒我在空闲时运行 `node install.mjs relaunch`。

### 命令行安装

```bash
git clone https://github.com/XziXmn/antigravity-theme.git
cd antigravity-theme
node install.mjs install
node --disable-warning=ExperimentalWarning install.mjs doctor
```

### 按需精简安装（`--only`）

支持从 `theme`、`i18n`、`metrics`、`fixes`、`flow`（默认）和 `suggest`（可选）中按需组合，也可通过 `sparse-checkout` 跳过 `assets/` 与 `tests/`：

```bash
git clone --depth=1 --filter=blob:none --sparse https://github.com/XziXmn/antigravity-theme.git
cd antigravity-theme
git sparse-checkout set core user
node install.mjs install --only theme,i18n,metrics
```

<details>
<summary>展开查看：常用运维、更新、同步词库、回滚与卸载命令</summary>

| 命令 | 用途 |
| :--- | :--- |
| `node install.mjs install [--channel auto\|stable\|insiders] [--only <features>] [--minimal]` | 部署插件并注册后台守护服务 |
| `node install.mjs update [--check] [--ref <branch\|tag>]` | 检查更新并升级：按固定 commit SHA 拉取（避开 CDN 缓存撕裂）、未变更文件增量复用、SHA-256 全量校验、更新后强制重启守护进程，失败自动回滚（备份 `core.prev/`，保留 `user/`） |
| `node install.mjs ensure` | 自愈巡检：守护进程失活时拉起，并复核本地转发端口与 `app.asar` 补丁状态 |
| `node install.mjs relaunch [--channel auto\|stable\|insiders] [--force]` | 携带调试端口重启客户端并校验注入（含活跃会话保护） |
| `node --disable-warning=ExperimentalWarning install.mjs doctor` | 检查 Node 环境、CDP 状态、`core/manifest.json` 哈希及页面挂载 |
| `node install.mjs sync-i18n` / `npm run sync-i18n` | 同步上游中文词库与 `core/upstreams.json` |
| `node install.mjs rollback` | 回滚至上一份备份的 `core/` 版本 |
| `node install.mjs uninstall` | 停止服务、清理自启项与代理配置，恢复原生英文界面与样式 |
| `node install.mjs build-manifest && npm run check && npm test` | 重建 `66` 个核心文件清单、校验全量语法并运行 `node:test` 单元测试 |

</details>

---

## 自定义与运维

- **日常可视化配置**：直接在 Antigravity **设置 → 增强设置** 中切换主题、顶栏指标模式、Flow 滑动压缩阈值、Magpie 网关模型、多账号自动切换与系统提示词/Hooks，保存后实时写入 `~/.gemini/antigravity/codex-theme/user/config.json`，升级插件时不会覆盖 `user/`。
- **源码定制与构建**：核心模块共 `66` 个文件（`core/daemon/`、`core/flow/`、`core/runtime/`、`core/styles/`、`core/installer/`、`core/i18n/`），修改后执行以下命令构建清单、校验测试并部署：

```bash
node install.mjs build-manifest && npm run check && npm test && node install.mjs install
```

---

## 致谢与参考

本项目的诞生与持续演进离不开以下优秀开源参考项目与社区贡献者，特此致谢（机器可读同步清单见 [`UPSTREAMS.md`](UPSTREAMS.md) 与 [`core/upstreams.json`](core/upstreams.json)）。

**初始来源**：本项目最初基于 **[nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)**（MIT）fork，在选择性同步其 `v1.4.4` 之后，新增能力与本仓库自研模块已独立演进，不再与上游保持逐 commit 同步。

**各组件来源**：

| 组件 / 模块 | 来源 | 许可协议 |
| :--- | :--- | :--- |
| 初始基座、Codex 昼夜主题、CDP 守护进程架构、四态状态机、嵌入式设置面板框架 | [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme) | MIT |
| 上下文窗口细粒度拆解、双栏会话统计弹窗、OS 凭据库防串写 `pendingSwitch`、Windows 无黑窗自动重启、本地用量与缓存骤降分析 | [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) | MIT |
| Google OAuth2 回环登录与多视图热力图设计参考 | [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer) | MIT |
| 简体 / 简中保留术语 / 繁體三语主词库（`3,000+` 词条）与翻译规范 | [CHANPAJN/antigravity-langpack](https://github.com/CHANPAJN/antigravity-langpack) | **GPL-3.0** |
| 通用 IDE 菜单补充词条、首页欢迎语与文件动作模板、聊天正文防误伤 DOM 隔离规则 | [guuguo/antigravity-zh-launcher](https://github.com/guuguo/antigravity-zh-launcher) | MIT |
| 早期 CDP 运行时注入原理、原生西文字体桥接与单图标冷启动接力调研 | [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) | MIT |
| 外部模型网关协议与本地模型清单发现 | [yetone/magpie](https://github.com/yetone/magpie) | MIT |
| 跨方言工具 Schema 归一化：Gemini 白名单清洗、Python-`re` 正则过滤、Anthropic 根联合摊平 | [Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api) | MIT |
| 跨方言工具 Schema 归一化：递归深度上限、`parameters` / `parametersJsonSchema` 双通道、`const` / `nullable` / `required` 对齐与损失诊断 | [Calcium-Ion/new-api](https://github.com/Calcium-Ion/new-api) | MIT |
| 社区贡献 | `@isdou`（输入框下一句预测）、`@xiaoxiami-zyx`（SSH Remote 只读元数据提取）、`@chunbin1`（冷启动目标退避重试）、`@tz8899`（早期汉化反馈） | — |

本项目遵循 **[GNU General Public License v3.0 (GPL-3.0)](LICENSE)** 开源，欢迎 Star、Fork 与反馈。

---

## 友情链接

- [LINUX DO](https://linux.do/)

---

## English Overview

**antigravity-theme** is an enhancement suite for **Google Antigravity**, delivering a Codex light/dark theme, **hybrid 5h / 7-day quota forecasting & unified analytics**, **local Flow sliding-window compaction hijacking**, **a Magpie external-model gateway with Orchestrator routing**, multi-account credential management, and multi-variant Chinese localization (`3,000+` entries) via local CDP injection without modifying app UI assets.

- **Quota Prediction & Analytics**: 60-minute sliding-window burn rate + Empirical Bayes cold-start smoothing, separated rolling 7-day vs calendar-month projections, manual/early reset detection, an 8-level breathing topbar badge, infinite-scroll request logs with 8-dimension per-request diagnostics, and a multi-account credential vault.
- **Sliding Compaction Proxy (Local Flow Engine)**: Intercepts main-session requests, protects `functionCall`/`functionResponse` pairs during incremental multi-round compaction with atomic rollback, hijacks native `/compact` prompts, and keeps long-lived upstream streams resilient. The daemon re-asserts the `app.asar` entry patch on startup so client updates never silently drop the takeover, and the UI now separates throughput-takeover state from compaction-takeover count.
- **Magpie Gateway & Orchestrator Routing**: Discovers local gateways, injects their models natively into the model picker, splits planning (official models) from execution (gateway models), and walks a cooling-down fallback chain while normalizing tool schemas across providers. Native Orchestrator settings and the plugin's gateway tab mirror each other in both directions, degraded execution turns write the effective model back into both, telemetry reports the upstream response model instead of the client-side fallback label, and gateway models are kept out of the official Gemini / Claude-GPT quota pools.
- **Chinese & Native Polish**: `zh-CN` / `zh-SG` / `zh-TW` / `en` switching with code/branch/project mistranslation guards, localized Electron context menus, Antigravity `2.36.0` compatibility, and an always-on rule that enforces Chinese thinking, execution steps, and replies.
- **Quick Start**: `git clone https://github.com/XziXmn/antigravity-theme.git && cd antigravity-theme && node install.mjs install` (requires **Node.js >= 22.13.0**).
- **Credits & License**: Initially forked from `antigravity-codex-theme` and now evolving independently, with components from `agy-powertools`, `antigravity-context-viewer`, `antigravity-langpack`, `antigravity-zh-launcher`, `chuanban-antigravity-theme-patch`, `magpie`, `sub2api`, and `new-api`. Licensed under **GPL-3.0**.
