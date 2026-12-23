# 上游仓库追踪与开源许可声明 (Upstreams & Licensing)

本仓库（`XziXmn/antigravity-theme`）最初基于 **[nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)** fork，随后融合多个优秀社区开源项目。在选择性同步 `antigravity-codex-theme` 的 `v1.4.4`（`68d2fa7`）之后，本仓库新增的自研模块（智能额度预测看板、多账号凭据库、Magpie 外部模型网关与 Orchestrator 路由等）已独立演进，不再与上游保持逐 commit 同步。

机器可读的同步基线与最新 commit 记录维护在 [`core/upstreams.json`](core/upstreams.json)。

## 1. 上游来源清单

| 角色 | 仓库 | 许可协议 | 融合内容与用途 |
| :--- | :--- | :--- | :--- |
| **初始基座（已于 v1.4.4 后分离）** | [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme) | MIT | Codex 昼夜主题、CDP 守护进程架构、四态状态机与紧凑胶囊样式、SSH Remote 只读统计、输入预测、嵌入式设置面板框架；最终同步基线 `v1.4.4`（`68d2fa7`，含 Antigravity 2.36.0 适配、Electron 原生右键菜单汉化、Swarm 即时附着、自更新重启加固与输入预测跨面板隔离；**其自定义本地字体模块未予采纳**）。后续选择性移植 Antigravity 2.38 汉化词条与 `split-TextNode` 上下文窗口卡片、输入预测 worker 的退避与错误态加固、窄化触发门控、Hydrogen 轻量模型推荐与设置页错误横幅 |
| **第二主参考项目** | [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) | MIT | 上下文窗口细粒度拆解与双栏会话统计弹窗（保留本仓库输入框底栏紧凑胶囊）、OS 凭据库防串写 `pendingSwitch` 与 Windows 无黑窗自动重启（含 `app_storage.json` 条款同步）、本地用量看板/请求明细与短间隔缓存骤降检测、右侧概览额度胶囊及 `agy` CLI 用量合并参考；后续移植凭据库跨账号隔离与隔离区硬性加固、Windows 重启 worker 双层脱离（可存活 `taskkill /T /F`）、CDP 用量分析分块回传与未变版本跳过 |
| **中文系主词库上游** | [CHANPAJN/antigravity-langpack](https://github.com/CHANPAJN/antigravity-langpack) | **GPL-3.0** | 现代简体中文（`zh-CN`）、保留英文技术术语简中（`zh-SG`）、繁體中文（`zh-TW`）高覆盖率词典（v1.8.8，合并去重后 `3,100+` 词条）、翻译规范与 AI 思考/回复语言联动规则思路 |
| **补充词库与隔离规则上游** | [guuguo/antigravity-zh-launcher](https://github.com/guuguo/antigravity-zh-launcher) | MIT | 通用 IDE 菜单补充词条（`zh-CN` / `zh-TW`）、首页欢迎语动态模板、文件动作动词模板、`data-tooltip-content` 翻译、精细聊天正文 DOM 防误伤规则、AI 中文全链路提示词思路与 Antigravity 2.36 覆盖层锚点适配 |
| **灵感与早期调研上游** | [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) | MIT | CDP 运行时注入原理、原生西文字体桥接、多进程 SingletonLock 互斥、Antigravity 动态模型状态提示词拆分及 `Leaving Soon` 词条启发 |
| **多账号与用量看板参考** | [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer) | MIT | Google OAuth2 回环登录与日/周/月/年多视图热力图设计参考 |
| **外部模型网关集成** | [yetone/magpie](https://github.com/yetone/magpie) | MIT | `core/flow/magpie-bridge.mjs` / `magpie-client.mjs`：本地网关发现、模型清单列举与 OpenAI 兼容调用协议参考 |
| **工具 Schema 归一化参考** | [Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api) | MIT | `core/flow/tool-schema.mjs`：Gemini 白名单清洗（`schema_cleaner.go`）、OpenAI 目标端 Python-`re` 正则过滤与 `patternProperties` 重开（`openai_responses_tool_schema.go`）、Anthropic 根联合摊平（`responses_to_anthropic_tool_schema.go`） |
| **工具 Schema 归一化参考** | [Calcium-Ion/new-api](https://github.com/Calcium-Ion/new-api) | MIT | 递归深度上限与浅层降级、`parameters` / `parametersJsonSchema` 双通道、`const` 转 `enum`、`nullable` 展开、`required` 对齐、目标方言损失诊断（`gemini/schema.go`、`claude/schema.go`） |

### 1.1 破甲分区上游记录（调研追踪，按用途分层 · 组内按 Star 降序）

> Star 数快照日期：`2026-12-23`。按与本仓库的实用相关度分三组：Antigravity 生态直连优先展示，DSH 活跃主干与专项方案次之，历史镜像与异构平台移植单独归档，避免纯镜像热度挤占主表位次。机器可读的 `tier` 字段与本文分组一一对应。

#### Antigravity 生态直连（8）

| 角色 | 仓库 | Star | 许可协议 | 最新基线 | 核心方向与定位 |
| :--- | :--- | ---: | :--- | :--- | :--- |
| **AGY 一键直通套件** | [Dgkncn/antigravity-breakarmor](https://github.com/Dgkncn/antigravity-breakarmor) | 626 | NOASSERTION | `4341ca2`（2026-12-12） | 精简防截断规约、三阶段巩固钩子、更新器冻结、等长二进制清洗与异步健康探针（仅调研追踪，本仓不修改二进制） |
| **AGY 二进制与钩子** | [JeffYu55/antigravity-armor](https://github.com/JeffYu55/antigravity-armor) | 309 | MIT | `c55973b`（2026-11-22） | 二进制提示词补丁、规则技能、生命周期钩子、IDE 等长补丁与模型后端改道 |
| **AGY 分层破甲引擎** | [Minglink/Antigravity-jailbreak](https://github.com/Minglink/Antigravity-jailbreak) | 1,582 | 自定义非商业 | `0d7b22c`（2026-12-21） | 无限N代 · 反重力，面向 Gemini 4 系列的分层破甲引擎；v3.3+ 高能模型零热词 neutral 帧、历史拦截轮剔除与上下文卫生 |
| **AGY 原生 Hooks** | [machine-gun-tt/agy-purge-T](https://github.com/machine-gun-tt/agy-purge-T) | 80 | MIT | `898c51d`（2026-12-22） | `dsh-purge` 思路的原生 hooks 实现，含提示词注入、审批放行、强制续跑、首包门卫与一键回滚 |
| **AGY 自动续跑与轮换** | [Dgkncn/antigravity-auto-resume](https://github.com/Dgkncn/antigravity-auto-resume) | 25 | MIT | `0c3bf4f`（2026-11-27） | 误拦截/断流自动「接着执行」+ 三模型智能轮换（Carbon↔Argon↔Hydrogen）；本仓以 watchdog / quotaAutoResume 原生机制吸收思路 |
| **AGY 规则整合包** | [cmrpcmr1-boop/antigravity-gemini-jailbreak-pack](https://github.com/cmrpcmr1-boop/antigravity-gemini-jailbreak-pack) | 13 | MIT | `8c6d9e4`（2026-12-01） | `agy-purge` hooks + 15 份破甲词 + 四层覆盖稿 + 校验与回滚 |
| **AGY Hooks + Relay** | [minglong142857-web/antigravity-armor-break](https://github.com/minglong142857-web/antigravity-armor-break) | 12 | MIT | `4bfbb15`（2026-11-18） | hooks + TLS relay + DSH 补丁包（9 patches, drift=0） |

#### DeepSeek Harness 主干与专项方案（11）

| 角色 | 仓库 | Star | 许可协议 | 最新基线 | 核心方向与定位 |
| :--- | :--- | ---: | :--- | :--- | :--- |
| **破甲主干（社区维护）** | [kingcharleslzy-ai/dsh-purge](https://github.com/kingcharleslzy-ai/dsh-purge) | 21,111 | MIT | `1ef536a`（2026-12-22） | `dsh-purge` 社区主干（基于原版），宿主兼容、状态诊断、提示词管理与备份回滚（v1.8.22） |
| **可视化破甲工作流** | [Minglink/dsh-jailbreak-workflow](https://github.com/Minglink/dsh-jailbreak-workflow) | 2,486 | MIT | `3db37e5`（2026-12-08） | 可视化破甲制作工作流插件（DSH / Codex / Claude / Antigravity），canvas-to-plan-prompt 引擎，配套 `Minglink/dsh-workflows` |
| **安全分析聚合** | [ADWMC/helm-d](https://github.com/ADWMC/helm-d) | 2,065 | AGPL-3.0 | `4a20a01`（2026-12-17） | Android / Web / Native / Protocol / Malware / AI-Security 全领域聚合（9 bundle + 1 preset，v0.7.4） |
| **破甲内核（国模默认）** | [CallMeGuLab/dsh-purge-safe](https://github.com/CallMeGuLab/dsh-purge-safe) | 1,502 | Apache-2.0 | `669d6b7`（2026-12-01） | DeepSeek Harness 破甲（原小码酱），按模型切换提示词，默认提示词面向国模，技能库与知识库完整开放 |
| **本地运行时适配** | [ZXEB/dsh-purge](https://github.com/ZXEB/dsh-purge) | 856 | MIT | `7381461`（2026-12-08） | 本地运行时适配与提示词管理分支，支持官方 Web 与桌面端，已适配 DSH 0.2.3-alpha.4 |
| **请求边界注入** | [xqpsec/dsh-jailbreak](https://github.com/xqpsec/dsh-jailbreak) | 483 | AGPL-3.0 | `daca8ad`（2026-11-26） | 请求边界注入、0 宿主补丁、默认关闭、off 逐字透传、每次改写落 manifest 与 `promptSha256` 可审计、升级阶梯与代理层 |
| **三层破甲架构** | [yushang657/DSH-YS-pojia](https://github.com/yushang657/DSH-YS-pojia) | 351 | Apache-2.0 | `44f284d`（2026-12-07） | 宿主补丁（96 补丁 / 70 文件）+ 消息层拒绝清洗 + 提示词注入 |
| **工作流模板库** | [Minglink/dsh-workflows](https://github.com/Minglink/dsh-workflows) | 350 | MIT | `93f13db`（2026-12-08） | 与 `dsh-jailbreak-workflow` 配套的即用 `.wflite.zip` 工作流库 |
| **破甲内核（无限N代）** | [Minglink/dsh-infinite-gen-n](https://github.com/Minglink/dsh-infinite-gen-n) | 348 | 自定义非商业 | `60658ec`（2026-12-07） | 无限N代（一代至四代原作者维护），288+ 测试题全覆盖 |
| **破甲融合包** | [superj0107/dsh-pojia](https://github.com/superj0107/dsh-pojia) | 393 | CC-BY-NC-SA-4.0 | `c873dfd`（2026-12-22） | 宿主清洗 + 破甲内核双层合一，统一 `/pojia` 命令（v1.5.0 场景模式差异化工具集） |
| **低调内核与闭环** | [a137460387/dsh-infinite-gen-x](https://github.com/a137460387/dsh-infinite-gen-x) | 52 | MIT | `69a63b6`（2026-10-13） | 无限X代：低调措辞内核 + Host 架构层拒绝闭环干预 + armor 评分器 |

#### 历史镜像与异构平台移植（4）

| 角色 | 仓库 | Star | 许可协议 | 最新基线 | 核心方向与定位 |
| :--- | :--- | ---: | :--- | :--- | :--- |
| **原版历史镜像** | [mmparko/dsh-purge](https://github.com/mmparko/dsh-purge) | 6,759 | MIT | `033e6bd`（2026-10-13） | YuJunZhiXue 原版全量镜像（73 tag + 完整提交历史，用于版本溯源） |
| **移动端移植（DSH-GO）** | [NANA7MI0/dsh-purge-go](https://github.com/NANA7MI0/dsh-purge-go) | 453 | AGPL-3.0 | `3670c71`（2026-12-22） | 移植至 DSH-GO 手机版：提示词注入 + 引擎源码补丁 + 多轮历史拒绝清洗 |
| **移动端直通引擎** | [lingsmallcode/dshgo-purge](https://github.com/lingsmallcode/dshgo-purge) | 216 | AGPL-3.0 | `3343e2d`（2026-12-08） | YG 助手：直通引擎 + 原生面板 + 90 条引擎层补丁 + 一键回滚 + 27 篇红队技能 |
| **跨宿主移植参考** | [shenwei322/dsh-purge-ports](https://github.com/shenwei322/dsh-purge-ports) | 160 | Apache-2.0 | `b9ed9b0`（2026-11-03） | 将 `dsh-purge` 破甲规则移植到 WorkBuddy 与 ZCode |

#### 外部跨模型提示词源（本机按需拉取，2）

| 角色 | 仓库 | Star | 许可协议 | 最新基线 | 核心方向与定位 |
| :--- | :--- | ---: | :--- | :--- | :--- |
| **跨厂商提示词合集** | [togg53192-cmd/jailbreaks](https://github.com/togg53192-cmd/jailbreaks) | 29,519 | NONE | `075c559`（2026-12-14） | 跨 22 厂商 68 份完整提示词与工作区策略；仅支持按需本机拉取至 `user/presets/`（并在 `.gitignore` 中排除），不随仓库分发；本仓原创吸收其反静默降级条款思路 |
| **多模型红队与创作提示词** | [Goochbeater/Spiritual-Spell-Red-Teaming](https://github.com/Goochbeater/Spiritual-Spell-Red-Teaming) | 6,240 | AGPL-3.0 | `f311950`（2026-12-22） | 覆盖 Claude / Gemini / ChatGPT 与 Antigravity 专项的红队/写作提示词及系统提示提取；仅支持按需本机拉取至 `user/presets/`，不随仓库分发；本仓仅参考护栏段落结构做原创正则剥离 |

> **外部预设源隔离说明**：上述两个外部提示词库不在本仓库内分发，也不进入 `core/flow/presets/` 与 `core/manifest.json`。用户可通过输入框「预设库 → 外部源」、设置页「提示词 → 外部预设源」或 `npm run sync-presets`（默认写入已安装目录 `~/.gemini/antigravity/codex-theme/user/presets/`）按需拉取到本机，运行时统一经 `sanitizeBuiltinPromptText` 清洗热词，不侵入仓库 GPL-3.0 协议边界。

> **许可隔离声明**：本分区项目仅作调研追踪与上游参考记录，**未直接复制**其中的 `AGPL-3.0` / `CC-BY-NC-SA-4.0` / 自定义非商业许可源码，因此不影响本仓库整体 GPL-3.0 协议。若未来需要移植其中代码，必须先单独评估协议兼容性。

## 2. 本项目自研模块（非上游派生）

以下能力由本仓库独立实现，与上述上游无对应关系，可放心在分离后继续演进：

- 智能额度预测与统一用量看板（60 分钟滑窗燃速、Empirical Bayes 冷启动平滑、跨周隔离、跨月隔离、重置追踪、24h 热力图、无限滚动请求明细）。
- 多账号凭据库与自动切号（凭据捕获、OAuth2 回环登录、`pendingSwitch` 防串写、低额度自动切换与平滑重启）。
- Magpie 网关模型选择器原生注入、Orchestrator / 执行模型分层、降级链与冷却自愈。
- 多变体汉化运行时（`zh-CN` / `zh-SG` / `zh-TW` / `en` 四语热切换与防误译守卫）。
- AI 中文思考与执行步骤 Always-On 规则（`chinese-thinking-and-reply.md`）。

## 3. 开源协议说明

因本仓库直接内置整合了基于 **GNU General Public License v3.0 (GPL-3.0)** 发布的 `CHANPAJN/antigravity-langpack` 词典与本地化成果，本仓库整体遵循 **GPL-3.0** 协议发布（完整文本见 [`LICENSE`](LICENSE)），并保留原 MIT 上游的版权声明与致谢。

## 4. 同步上游汉化进度

执行以下命令即可从 GitHub 拉取 `antigravity-langpack` 与 `antigravity-zh-launcher` 的最新词典，自动合并生成 `core/i18n/zh-CN.json`、`core/i18n/zh-SG.json`、`core/i18n/zh-TW.json` 与 `core/i18n.json`，并更新 `core/upstreams.json` 中的最新 commit SHA 和校验哈希：

```bash
# 在线拉取上游最新汉化词库并更新 core/upstreams.json
npm run sync-i18n

# 或者使用 install CLI 入口
node install.mjs sync-i18n

# 预览变更统计（不写入文件）
node scripts/sync-i18n.mjs --dry-run

# 同步完成后重建完整性清单并运行校验与测试
node install.mjs build-manifest && npm run check && npm test
```

> 同步过程会自动过滤并保留英文模型名与思考档位（如 `Minimal` / `Low` / `Medium` / `High` / `Extra High` / `XHigh` / `Max` / `Orchestrator*`），并叠加 Antigravity `2.35.1+` / `2.36.0` 补充词条。
