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
