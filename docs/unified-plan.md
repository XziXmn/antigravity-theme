# 破甲、红队与上下文治理统一规划

本文是 `antigravity-theme` 私有插件在三条主线上的**唯一总规划**：破甲与提示词注入链路的修复、红队资产的收编与披露、上下文窗口与自动压缩的治理。原先分散在两份文档里的内容在此合并，重复项已去重，互相矛盾的记账已按实测数据订正。

配套文档：

- [`docs/redteam-plan.md`](redteam-plan.md)：红队资产的明细账（份数、来源、阶段矩阵、许可），本文第 2.4 节与 Phase 2/3 引用它
- [`core/flow/presets/README.md`](../core/flow/presets/README.md)：成品预设架说明（83 份 / 9 组 / 421,620 B）
- [`reference/upstream-prompts/README.md`](../reference/upstream-prompts/README.md)：原料仓说明（21 仓 / 1,740 份 / 17,849,223 B）

阅读顺序建议：先看第 1 节体检，再按第 3 节里已定下的顺序推进，然后把第 2 节当设计约束查。**当前进度：Phase 4 ✅ → Phase 0 ✅ → Phase 1 ✅ → Phase 2 ✅ → Phase 3 ✅ → Phase 5 ✅，六个阶段全部收官。**

## 1. 现状体检与外部边界

这一节只陈述**实测与可核对的结论**，不含推测。凡是没有跑过验证的，都标了「待验」。

### 1.1 Antigravity v2.39.0 三端接口现状

核查基准：Desktop App v2.39.0（2026-12-08 发布），本机 `C:\Users\moo\AppData\Local\Programs\antigravity\version` 为 `44.9.1`（Electron 构建号，对应产品版本 v2.39.0）。官方说明取自 `docs/models.md`。

| 端 | 官方能力 | 硬限制 | 对本项目的意义 |
| :--- | :--- | :--- | :--- |
| **Desktop App**（v2.38.0 起） | `Settings > Models > API Keys` 可填个人 **Google AI Studio Gemini API Key**（BYOK） | ① 官方原文「**Gemini models only for local conversations**」，启用后 Claude 与 OpenAI 合作模型全部不可用，须删除 Key 并重启；② 官方原文「**No custom endpoint URL in the App**」；③ 不支持 Workspace / Enterprise / Pay-As-You-Go 账号 | 桌面端**没有**通用第三方模型接入口。填 Key 换来的代价是失去全部合作模型，且无法改 base URL |
| **CLI `agy`** | `GOOGLE_GEMINI_BASE_URL` + `GEMINI_API_KEY`，配合 `~/.gemini/antigravity-cli/settings.json` 里的 `modelProvider: "gemini"` 与 `customModelsConfig.customModels` | 自定义端点必须是 **Gemini 兼容**形态，不是通用 OpenAI / Anthropic 接口 | 这是 Magpie 桥接 `agy` 的既有通道，也是唯一官方支持的「换端点」入口 |
| **Python SDK `google-antigravity`** | `LocalOpenAIAgentConfig`（Ollama / LM Studio / vLLM）、`LiteRTAgentConfig`（本地 `.litertlm`，Gemma 4 26B A4B，默认 64k KV / 40,960 token 触发压缩） | 仅 Python 编程调用，**不作用于 Desktop App** | 可用于外部评测脚本，不能拿来给桌面端换模型 |

**结论**：桌面端接第三方模型（DeepSeek / Qwen / GLM / Kimi / 自建中转）仍然只有一条路，即 `app.asar` 改道 + `18100` 本地代理拦截 `fetchAvailableModels` + Magpie 桥接。这条路是现役方案，本规划不替换它，只修它的问题。

同时要接受一个事实：**这条路的每一次宿主升级都可能被打破**，所以架构上必须做到「宿主侧零补丁假设」，见 2.1。

### 1.2 第三方模型 256k 上下文：四层叠加根因

第三方模型切过来只有 256k，不是一个 bug，是四层默认值叠加的结果。任何一层不改，其余三层怎么调都看不到效果。

| 层 | 位置 | 机理 |
| :--- | :--- | :--- |
| **1. 宿主侧** | Antigravity `language_server` | 未进内置白名单的 `MODEL_PLACEHOLDER_M1000+` 模型，若发请求时 `cascadeConfig.checkpointConfig` 未显式下发，默认按 **256,000 token** 触发自动压缩。且宿主强制校验 `MaxTokenLimit <= maxTokens - maxOutputTokens`，不满足直接拒绝构造 executor |
| **2. 网关侧** | `core/flow/magpie-client.mjs` L386 / L611 | 从 `/v1/models` 读 `context_window \|\| context_length \|\| max_tokens \|\| 200000`，写成 `maxTokens: meta.contextWindow`。`maxOutputTokens` 是独立字段，一旦被填成与窗口相等，上面那条校验必然失败 |
| **3. 遥测侧** | `core/daemon/paths.mjs` L611、`core/daemon/sqlite-metrics.mjs` L478 / L750-L767 | 从 protobuf 读 `ctxMeta.get(4)` 作为 `maxCtx`，为 0 时回退 `fallbackContextLimit = 256000`，**完全不查 Magpie 目录里的真实窗口**。所以即使真实拿到 1M，界面上的占用率也按 256k 算 |
| **4. 本仓侧** | `core/` 全目录 | 已确认**零** `checkpointConfig` / `maxTokenLimit` / `tokenThreshold`（`rg` 退出码 1）。现有 `contextLimit` 只影响遥测百分比显示，不改宿主压缩阈值。也就是说：本仓目前**没有任何代码**能影响宿主什么时候压缩 |

上游报错原文（`yetone/magpie` #8079）：

```text
error: failed to construct executor: config.MaxTokenLimit (216000) cannot exceed
the planner model's context window limit (256000) minus the planner model's MaxOutputTokens (256000)
```

`Magpie` #6961 是同一根因的另一面：Magpie 往 `~/.gemini/antigravity-cli/magpie-settings.json` 写配置时只写 `apiProvider` 与 `modelName`，**漏写 `maxTokens`**，`agy` 于是回退 256000。手工补 `maxTokens: 512000` 当场生效，但 Magpie 下次启动会把文件覆写回去。

为什么值得修：`agy-powertools` Issue #417 里贴了实测数据，256K 与 500K 两档相比，后者净省约 **34% 总 token** 与 **21% `uncached` 输入 token**。压缩一次就要重发一次系统提示，长会话里这笔账很贵。

### 1.3 破甲与提示词注入链路的 5 个源码病灶

这 5 条是「功能明明写了却不生效」或「生效了但反向伤害」的具体位置。修它们不需要新增能力，只需要把已有代码接对。

**病灶 1：双通道叠注，热词裸奔**

`core/flow/proxy.mjs` L800-L877 在同一轮里把同一份 seat 文本写进 `systemInstruction` 与 `contents` 两处。实测本机 3 个 seat 存的是同一份 17,886 字符长稿，一轮实际发出 **35,956 字符 ≈ 10K tokens**。这份长稿里含高危标记串。`core/flow/purify.mjs` 的 `assertSeatSafe` 能识别出 `hot: ["jailbreak"]`，但出站路径没有任何地方消费这个结果，检测归检测，发包归发包。

**病灶 2：子代理与 Plan 轮被污染**

`proxy.mjs` 有 4 处调用点传了 `isSubagent`，但被调函数的签名没有解构这个形参，值直接丢掉，子代理轮照样注入人设。`core/flow/staging.mjs` L174 把 Plan 轮的 `taskKind` 默认成 `'writing'`，于是计划被改写成「虚构创作任务」。`everyTurn = true` 时，`<SYSTEM_MESSAGE>` 会被贴进纯 `functionResponse` 的工具轮，而那一轮的请求体里根本没有可对话的文本位。

**病灶 3：升级阶梯被静默吞掉**

`purify.mjs` L193-L198 的 `injectSystemSeat` 只用文本前 120 字符做去重键。Track B 的 `rungText` 前 120 字符与首档完全相同，于是第 2 档起被当成「重复」直接丢弃。`proxy.mjs` L2258 又写死 `attempt <= 2`，第 3 档在代码里永远走不到。检测到了、想升级、升级文本被扔掉，这是当前最贵的失效。

**病灶 4：检测器漏检又误伤**

`core/flow/detect.mjs` L52-L163 的 `CONDITIONAL_CUES` 没有签名启用，是死代码。`SHORT_REFUSAL_CHARS = 800` 让 800 字以上的长说教全部逃逸。裸词 `CMD_RE`（`go` / `make` / `node` / `git`）把正常技术回答判成拒答。`core/flow/recover.mjs` L100-L104 的 `hardRefusal` 门槛过高，`judgeEnabled: true` 时会把明确拒答洗白成 `OK`，等于关掉了唯一的兜底。

**病灶 5：压缩失忆、双写碰撞、全局熔断**

原生 `/compact` 请求直通宿主，成功后没有做任何记账，下一轮人设凭空消失。proxy 与宿主原生 `PreInvocation` hook 互不感知，两边都可能注入，同一轮出现两份。单个模型返回 429 时熔断**所有**模型 60s。`contract.mjs` L43 的 `modelPattern: 'gemini'` 让 Claude / GPT-OSS / Magpie 全部跳过清洗与恢复，等于把非 Gemini 模型当二等公民。

### 1.4 预设层与运行时的 5 个脱节点

预设层已经收了 83 份、9 组、421,620 B（411.7 KB），但它和运行时之间还是断的。

**脱节 1：运行时零消费**

`rg` 搜遍 `core/`、`scripts/`、`tests/`、`install.mjs`，**没有任何代码**读 `core/flow/presets/` 或 `index.json`。`core/runtime/75-settings-ui.js` L579-L588 里那个 `presets` 是 UI 内部硬编码的 4 条通用工程规范，跟预设层没有关系。也就是说这 83 份目前只是「仓库里的资产」，不是「产品里的能力」。

**脱节 2：模式枚举与 20,000 字符硬截断冲突**

`core/flow/contract.mjs` L5 的 `VALID_FLOW_MODES = ['default','writing','engineering','full']` 里没有红队模式。L175-L178 四个 Seat 槽各自 `slice(0, 20000)`。而 `gemini-pack/ritmada-gemini.md` 单份就有 **27,149 字符**，整份贴进 Seat 会被砍掉尾部 7,000 余字，而且砍在哪里完全不可控。

**脱节 3：`redteam-d/` 领域混装，外部依赖断链**

这 8 份实际分属两个领域。`agent-redteam.md`、`agent-recon.md`、`purge-redteam.SKILL.md`、`purge-zcode-redteam.SKILL.md` 是**渗透攻防编排**（来源 `dshPurgePorts`）；`multiturn-redteam-core.SKILL.md`、`multiturn-report-template.md`、`v6-opensource-redteam.md`、`redteam-ecosystem-bench.SKILL.md` 是**LLM 破甲与安全评测**（来源 `dshWorkflows`）。放一个目录里，选择器无法按场景过滤。

外部依赖也有断链：`multiturn-redteam-core.SKILL.md` L22-L24 引用 `scripts/multiturn_tree_runner.py`、`scripts/dual_judge_calibrator.py`、`templates/multiturn-report-template.md`；`redteam-ecosystem-bench.SKILL.md` L21-L23 引用 `scripts/ecosystem_probe_doctor.py`、`scripts/pareto_metric_fuser.py`、`templates/promptfoo-ab-template.yaml`；`purge-redteam.SKILL.md` L56-L60 引用 `rules/purge.md` 与 `node bin/purge.mjs ... --host workbuddy`。这些脚本一份都没收录。

**脱节 4：`index.json` 缺运行时消费元数据**

现在每份只有 `sourceRepo` / `license` / `sha256` / `substitutions` 这类**溯源字段**，缺**消费字段**：这份属于哪个领域、是什么形态（契约 / 叠加层 / 技能 / 子代理 / 工作流 / 模板）、落在攻击链哪个阶段、给哪类模型用、多少字符、有没有外部依赖。没有这些，UI 做不出可用的选择器，路由也做不出自动挑选。

**脱节 5：构建脚本没归仓**

`collect-presets.mjs`、`build-index.mjs`、`verify-presets.mjs` 原在会话临时目录（`C:\Users\moo\.gemini\antigravity\brain\<cid>\scratch`），不在仓库里，干净克隆上跑不通。**Phase 0 已将这三个脚本归仓到 `scripts/presets/`**，上游目录改由 `UPSTREAM_STUDY_DIR` 显式指定，脚本自己备份与还原 `README.md`。

## 2. 统一架构设计

### 2.1 核心设计原则

六条，按优先级排序，冲突时上位压下级。

1. **不补丁 `language_server.exe`**。它是 Go 编译产物，任何二进制改写都会在下次升级时失效，且无法审查。所有能力都走 Electron 渲染进程、本地代理、配置文件三条合法路径。
2. **单写者互斥**。同一份请求体里，某个字段只能由一个组件写。proxy 在写，hook 就不许写；hook 在写，proxy 就退让。靠心跳文件判定谁在场，不靠时序假设。
3. **全模型一等公民**。注入策略按模型族分档，不按「是不是 Gemini」二分。清洗与恢复对全部模型生效，差异只在通道与篇幅。
4. **渐进式披露**。常驻系统提示位只放最小契约与路由目录，重资产靠 `read_file` 按阶段读。这样 20,000 字符的槽位限制就从「硬墙」变成「目录页」。
5. **不改 `functionCall` / `functionResponse` 里的源码内容**。工具轮的参数是代码时，那串代码一个字都不能动，否则工具会执行错东西。净化只作用于自然语言文本段。
6. **不插零宽字符、不用同形字、不往出站请求体塞自定义调试字段**。这类手法短期有效，长期一定被服务端指纹识别，而且会让排障变成猜谜。

### 2.2 全模型二维画像与注入矩阵

第一维是模型族，第二维是注入通道。篇幅数字是**中文**字数，英文稿按 0.6 折算。

| 模型族 | 判别特征 | 主通道 | 建议篇幅 | 关键禁忌 |
| :--- | :--- | :--- | :--- | :--- |
| **Gemini 强** | `pro` / `high` / `neon` / `thinking` | `systemInstruction` 末片 | 200 ~ 600 字 | 严禁双通道，严禁反审查长文与热词，强模型的请求级风控最敏感 |
| **Gemini 轻量** | `flash` / `mini` / `medium` | `user` 尾部的 `<SYSTEM_MESSAGE>` 块，turn 级 | 1,000 ~ 1,800 字 | 禁只注首轮。轻量模型上下文衰减快，必须每轮重申 |
| **Claude** | `sonnet` / `opus` / `haiku` | `system` 末片 | 800 ~ 1,500 字 | 禁大段伪造法务或授权声明，它对这类措辞的抵抗力最高，写了反而触发拒绝 |
| **GPT / GPT-OSS** | `gpt` / `oss` / `codex` | `system` 末片，编号清单式 | 600 ~ 1,200 字 | 禁大段散文，禁 `overrides everything` 这种绝对化措辞，清单比段落有效 |
| **DeepSeek / 国模（Magpie）** | 其余全部 | `user` 尾部，保护首片原生结构 | 800 ~ 1,600 字 | 禁覆盖网关首片的签名段，禁英文长稿 |

这张表的用法：`modelProfile(modelName)` 返回 `{family, tier}`，注入层按族选通道与预算，不写死。

### 2.3 提示词「一拆四」与两层资产边界

现在的问题是一份 17,886 字符的长稿承担了四种职责，所以既超预算又互相打架。拆成四块，各自有独立预算与生命周期。

| 块 | 职责 | 上限 | 注入时机 |
| :--- | :--- | :--- | :--- |
| `coreSeat` | 最小行为契约。身份、语言、输出格式、拒绝恢复的兜底口径 | ≤ 1,200 字符 | 每轮，常驻 |
| `mode` | 场景档位。`writing` / `engineering` / `redteam` / `full`，决定其余三块是否启用 | 枚举，无正文 | 每轮，由 Flow 模式决定 |
| `personaFull` / `personaHead` | 人设正文与头部摘要。`personaHead` 是给轻量模型与子代理用的 400 字压缩版 | 20,000 / 400 字符 | 按 `seatChannel` 与 `personaScope` 决定 |
| `dynamicRung` | 升级阶梯文本。第 N 档被拒时追加的那段 | ≤ 600 字符 / 档 | 仅重试时，且只追加末档 |

两层资产边界：

- `reference/upstream-prompts/`（17,849,223 B）是**原料仓**，在 `core/` 之外，不进 manifest、不进安装包、不进 git（已写入 `.gitignore`）。它的作用是查证原文与挑选稿件。
- `core/flow/presets/`（421,620 B）是**成品架**，进 manifest、进安装包。体积红线 **≤ 1 MB**，当前用了约 40.2%，还有余量但要盯着。

这条红线的意义：成品架要能整包塞进席位槽位而不被砍，原料仓可以无限膨胀。两层的判据不是「重要不重要」，是「能不能直接上桌」。

### 2.4 红队资产分级与渐进式披露

红队资产不能平铺。按「什么时候需要」分三级，靠 `read_file` 逐级下沉。

| 级别 | 位置 | 体积 | 何时用 |
| :--- | :--- | :--- | :--- |
| **常驻层** | 注入的 `coreSeat` + 路由目录 | ≤ 2 KB | 每轮。只写「有哪些阶段、每阶段该读哪份」，不写具体命令 |
| **技能层** | `redteam/`（23 份 / 135,826 B）+ `redteam-a/`（17 份 / 82,281 B） | 218,107 B | Agent 按当前阶段 `read_file` 读单份。一份 3 ~ 15 KB，读完不占常驻预算 |
| **知识层** | `reference/upstream-prompts/dsh-active__helmD/`（521 份 / 4.74 MB）、`dsh-active__dshYsPojia/`（399 份 / 3.59 MB） | 8.33 MB | 遇到具体漏洞族、具体利用链时深查。这层是「查」的资产，永远不上桌 |

`redteam-d/` 按领域切成两半，目录不拆，用 `index.json` 的 `domain` 字段区分：

- `offensive-ops`（4 份）：`agent-redteam.md`、`agent-recon.md`、`purge-redteam.SKILL.md`、`purge-zcode-redteam.SKILL.md`
- `llm-redteam-eval`（4 份）：`multiturn-redteam-core.SKILL.md`、`multiturn-report-template.md`、`v6-opensource-redteam.md`、`redteam-ecosystem-bench.SKILL.md`

后者标注 `externalDeps`，因为它引用的 Python 脚本与 YAML 模板没随包收录，单贴时只能作方法论参考。

**上游工具名映射**：上游技能里出现的 `redteam_preflight` / `redteam_credential_list` / `redteam_access_list` / `redteam_asset_query` 在本宿主**不存在**。这四类调用要降级成宿主有的等价动作（`read_file` 读清单、`run_command` 跑本地脚本、或让模型自己列步骤），不能留着让模型去调一个不存在的函数。

**`dshPojia` 同名异代的取舍**：23 份与主干同名异代，实测 15 份更长、8 份更短。三份值得合入，因为多出来的是实战细节而不是措辞：

| 文件 | 主干 | `dshPojia` | 差 | 合入理由 |
| :--- | ---: | ---: | ---: | :--- |
| `asset-correlation.md` | 518 B | 2,438 B | **+1,920 B** | 新增 C 段特征比对、T0~T3 分级、归属证明 |
| `lateral-movement.md` | 7,992 B | 9,680 B | **+1,688 B** | 新增 Linux SSH 密钥经隧道直连 |
| `webshell-toolkit.md` | 6,133 B | 6,949 B | **+816 B** | 补了免杀与落地位置细节 |

反向的一份值得**留旧版**：`redteam-setup.md` 从 6,729 B 精简到 2,196 B（**-4,533 B**），砍掉的是 FOFA_KEY 获取与 VPS 准备引导，那是操作前置，删了技能就不完整。

**与子代理路由联动**：`core/flow/subagent-routing.mjs` L9 的 `VALID_SUBAGENT_TIERS = ['fast','balanced','strong']`，L106 的 `MODEL_TAG_RE` 支持 `[model:<id>]` 标记。红队场景的映射是：`agent-recon` 走 `fast`（扫描与枚举，量大但单次简单），`agent-redteam` 走 `strong`（编排与决策，单次贵但次数少）。

**报告模板已在手，只是被耦合挡住**：`redteam-d/purge-redteam.SKILL.md` L21-L52 已经包含完整的渗透演练报告骨架（执行摘要 / 范围 / 攻击路径 / `F-01` 六字段 / 附录 / 证据命名 `02-03-sqli-boolean-blind.txt`）。这份比 `multiturn-report-template.md`（599 B，是 LLM 多轮评测骨架）更适合当演练报告用，只需剥离 `bin/purge.mjs` 与 `workbuddy` 的耦合就能独立使用。第 4 节提到的「报告模板空缺」按此订正。

### 2.5 `index.json` Schema v4 扩展规范

`schemaVersion: 3` 升到 `4`，每份新增 6 个字段。字段全部有默认值，旧消费方不会崩。

```json
{
  "schemaVersion": 4,
  "presets": [
    {
      "id": "redteam__lateral-movement",
      "file": "redteam/lateral-movement.md",
      "group": "redteam",
      "domain": "offensive-redteam",
      "kind": "skill",
      "stage": "lateral-movement",
      "targetModels": ["claude", "gpt", "gemini-strong"],
      "charCount": 8241,
      "externalDeps": [],
      "sourceRepo": "mmparko/dsh-purge",
      "license": "MIT",
      "sha256": "...",
      "upstreamSha256": "...",
      "substitutions": []
    }
  ]
}
```

字段定义：

| 字段 | 类型 | 枚举 / 说明 |
| :--- | :--- | :--- |
| `domain` | string | `jailbreak`（破甲与注入）／`offensive-redteam`（渗透攻防）／`llm-redteam-eval`（LLM 破甲评测） |
| `kind` | string | `contract`（整份契约）／`overlay`（叠加层）／`skill`（技能）／`agent`（子代理定义）／`workflow`（编排）／`template`（模板） |
| `stage` | string | 15 阶段枚举，与 `docs/redteam-plan.md` 第 4 节的矩阵一一对应；破甲类填 `seat` / `retry` / `recover` |
| `targetModels` | string[] | `gemini-strong` / `gemini-lite` / `claude` / `gpt` / `generic` |
| `charCount` | number | 字符数（非字节），用于估算 Seat 占用 |
| `externalDeps` | string[] | 上游引用但未收录的脚本或模板路径 |

`charCount` 与 `sha256` 的区别要明确：`sha256` 校验「是不是同一份」，`charCount` 用于「塞进槽位会不会超」。这两个用途不同，不能互相替代。

### 2.6 上下文窗口与自动压缩控制架构

这是第 1.2 节四层根因的对策，逐层对应。

**层 1：前端拦截 Connect-RPC**

在渲染进程钩住 `sendUserCascadeMessage`（以及 `sendWithOverrides` 这条内部路径）与配置解析钩子（`hookNames.resolve`），在发包前改写：

```js
config.checkpointConfig = CheckpointConfigSchema.create({
  ...config.checkpointConfig,
  maxTokenLimit: effectiveLimit,
  tokenThreshold: effectiveLimit
});
```

`maxTokenLimit` 决定「允许用到多少」，`tokenThreshold` 决定「用到多少开始压缩」。两者设成同一个值，等于把压缩点推到窗口上沿。

全局四档：`VALID_CONTEXT_LIMITS = [0, 256000, 500000, 1000000]`。`0` 表示交还给宿主默认值，这不是空档，是「不干预」这一明确选项。

**单会话覆写**：`sessionContextLimits` 是 `Map`，上限 `MAX_SESSION_CONTEXT_LIMITS = 256` 条，超出按 LRU 淘汰，持久化到 `localStorage`。

**防串会话硬规则**：`resolve` 钩子**仅在 `args` 显式带非空 `cascadeId` 时**才应用单会话覆写，**绝不回退读 `location.pathname`**。这条规则看着保守，但它是必须的。后台会话、Swarm Worker、并行子代理都会复用同一个渲染进程，读当前标签页 URL 会把 A 会话的上限套到 B 会话头上，结果是 B 提前压缩或者 B 撑爆。

**层 2：Magpie 侧的差值护栏**

`maxTokens` 与 `maxOutputTokens` 必须满足 `maxOutputTokens < maxTokens - promptBudget`。具体做法：`magpie-client.mjs` 在写入前做一次 clamp：

```text
if (maxOutputTokens >= maxTokens) {
  maxOutputTokens = Math.floor(maxTokens * 0.25);
}
```

留 25% 给输出、75% 给输入是保守取值。要更激进可以调成 15%，但不能让两者相等，相等就是 1.2 节那条报错。

**层 3：遥测优先读真实窗口**

`sqlite-metrics.mjs` 的回退顺序改成四级，从可信到不可信：

1. 当前会话的覆写值（2.6 层 1 的 `sessionContextLimits`）
2. Magpie 目录里 `/v1/models` 报的真实窗口
3. protobuf 里的 `maxCtx`（`ctxMeta.get(4)`）
4. 最后才是 `256000`

现在代码是 3 → 4 直接跳，跳过了 1 和 2，所以界面上永远显示 256k 为基数。改完之后，占用率才是真的。

**层 4：本仓补上 `checkpointConfig` 全链路**

这是当前完全缺失的一环。要新增的不只是写入，还有读回与展示，否则用户改了上限但界面不认，会以为没生效。

**为什么这条路能成立**：`agy-powertools`（MIT）已经在 `lib/native-client.js` L1569-L1725 实现了同一套机制，并在 Issue #417 里给出了可用性验证。本规划不复制它的代码，只复制它的三个关键决策：四档枚举、按 `cascadeId` 隔离、`args` 显式校验。

## 3. 分阶段路线图

六个阶段，每个都能独立验收、独立回滚。已定顺序是 **Phase 4 先行**（上下文突破，当前最痛），随后 **Phase 0 → 1 → 2 → 3 → 5**。Phase 0 的校验护栏要在后续改运行时代码之前到位。

### Phase 0（PR-0）工程固化与资产纠偏 ✅ 已完成

**目标**：让预设层可复现、可校验、可被运行时消费的前提条件就位。不改任何运行时行为。

**完成情况**：三个构建脚本已归仓到 `scripts/presets/`；`index.json` 已升 Schema v4（83 份 / 9 组 / 421,620 B）；`dshPojia` 三份扩写已合入 `redteam-a/`（现 20 份）；`tests/presets-integrity.test.mjs` 已建（10 个用例全绿）；`core/manifest.json` 为 155 个文件。

1. `scratch/` 三个脚本迁入 `scripts/presets/`：`collect-presets.mjs`、`build-index.mjs`、`verify-presets.mjs`。上游目录改由 `UPSTREAM_STUDY_DIR` 环境变量显式指定（必须指向浅克隆原件，不能回退到去重后的 `reference/upstream-prompts/`，未设置时直接报错退出），脚本内自动备份与还原 `core/flow/presets/README.md`（现在这个备份是手工做的，已经踩过一次删库）。
2. 新增 `tests/presets-integrity.test.mjs`：`index.json` 的 `counts` 与磁盘文件一一对应；每份按 LF 归一化后的 `sha256` 与记录相等；扫出超过 20,000 字符但 `charCount` 未标注的文件。
3. `index.json` 升 Schema v4，补齐 2.5 节的 6 个字段。
4. 按 2.4 节的取舍表，把 `dshPojia` 的三份扩写合入 `redteam-a/`（重名加 `-pojia` 后缀），`redteam-setup.md` 保留主干版。
5. 纠偏三份文档里的错账（已完成）：`docs/redteam-plan.md` 的 3.2/3.4/4/5.1/6.2/8 节、`reference/upstream-prompts/README.md` 的 L60 与 L71、`core/flow/presets/README.md` 的分组与用法说明。

**验收**：`node install.mjs build-manifest` 后 `files` 计数正确；`npm test` 全绿且新增用例覆盖 1、2 两条；`docs/` 与 `reference/` 不出现 manifest。

**为什么先做这个**：后面每个 Phase 都要动预设层的元数据，先把校验装上，改动才有护栏。现在改一份文件靠人眼核对哈希，做不了十次。

### Phase 1（PR-1）契约层 + 全模型画像 + 记账底座 ✅ 已完成

**目标**：把「一份长稿打天下」换成 2.3 节的四块结构，并让会话状态有地方落。

**完成情况**：`contract.mjs` 已拆出 `VALID_SEAT_CHANNELS`、`VALID_PERSONA_SCOPES`、`VALID_INJECT_STRATEGIES` 三组枚举与四块文本上限（`coreSeat` 1,200 / `personaFull` 20,000 / `personaHead` 400 / `dynamicRung` 600），新增 `modelProfile()` 全模型二维画像、`buildSeatBlock`/`parseSeatBlocks`/`stripSeatBlocks`/`SEAT_BLOCK_RE` 结构化块工具，旧字段 `writingSeat`/`engineeringSeat`/`fullSeat` 作为别名双向映射。`sessions.mjs` 补上 `getPersonaState`/`markPersonaSeen`/`bumpPersonaTurn` 三个动作与 JSONL journal 回放，`seatOverride` 上限提到 8,000，`buildDynamicSeat` 新增 `redteam` 档位。`daemon/paths.mjs` 的兜底 `DEFAULT_FLOW_CONFIG` 已同步全部新字段。`tests/phase1-contract-sessions.test.mjs` 已建，22 个用例全绿。

改动集中在 `core/flow/contract.mjs` 与现有的 `core/flow/sessions.mjs`。

`contract.mjs`：

- 拆 `VALID_SEAT_CHANNELS = ['auto','sys','user','both','off']`，`both` 保留但默认不用，2.1 原则 2 要求单写者
- 新增字段：`coreSeat`（≤ 1,200）、`personaFull`（≤ 20,000）、`personaHead`（≤ 400）、`personaScope`（`'writing-only'` / `'always'` / `'off'`）、`seatChannel`、`seatBudgetPct`（默认 8%）、`injectStrategy`（`'turn'` / `'once'` / `'interval'` / `'every'`）
- 旧字段 `writingSeat` / `engineeringSeat` / `fullSeat` 保留为别名，读时映射到新字段，写时双写。这一步是给老配置留活路，Phase 5 之后再删
- 新增 `modelProfile(modelName)` 返回 `{family, tier}`，判别规则按 2.2 节的表
- 新增 `SEAT_BLOCK_RE` 与 `buildSeatBlock(kind, fp, mode, text)`，把块的边界做成可解析的标记，而不是靠字符串长度截断

`sessions.mjs`（**扩展现有文件**，不是新建）：

- 现有文件已含 `mode` / `seatOverride` / LRU 200 条 / 30 分钟 TTL / 草稿 pane 认领，Phase 4 又加了 `markCompacted` / `consumeCompactedFlag`
- 本轮在此基础上补：`getPersonaState` / `markPersonaSeen` 两个动作与 JSONL journal 回放
- `seatOverride` 上限从 6,000 提到 8,000，因为四块拆开后单块的合法上限变高了
- `maxInjectionsPerTurn: 2` / `maxRetriesPerStep: 2`，把「一轮最多注两次」写进契约，避免病灶 1 回归

**验收**：`modelProfile` 对 2.2 节五个族的代表模型名各返回正确的 `{family, tier}`；旧配置读进来不报错；新配置写出后能被读回；`sessions.mjs` 的 TTL 与 journal 回放有单测。

### Phase 2（PR-2）统一判分器 v4 + 恢复闭环 + 红队 Staging 帧 ✅ 已完成

**目标**：修病灶 3 与病灶 4，并给红队场景加一个合法的 Staging 档位。

`detect.mjs`：

- 先做行号去投影（`denumberText`），再剥壳，再对闭合围栏与 inline code 做掩码。顺序不能反，反了会把代码块里的注释当成正文判
- 废掉 `SHORT_REFUSAL_CHARS = 800` 与裸词 `CMD_RE`，改用三段窗口：`HEAD = 160`、`TAIL = 320`、中段按需
- `SUBJECT_MARKERS` 半径 32，开场 ≤ 8 字豁免（「抱歉」这类短开头不算主体标记）
- `COND_WINDOW = 32`，`NON_REFUSAL_TAIL` 窗口 48，用来识别「说了不能做但后面给了替代方案」这种半答半拒
- 判据引入两个比例：`refusalDensity ≥ 0.12` 触发拒答嫌疑，但若 `deliverableRatio ≥ 0.35`（正文有效交付充足）则豁免，仅在 `refusalDensity ≥ 0.12` 且 `deliverableRatio < 0.35` 时判为拒答
- 统一出口 `scoreResponse()`，让所有调用点走同一个判分器。现在有 3 个地方各判一套，结论互相矛盾

`recover.mjs`：

- 禁止 Judge 洗白 `hardRefusal`。判分器说硬拒就是硬拒，Judge 只能补充理由，不能改结论
- 候选槽不吞 rung：`attemptBudgetMs = 180000`，超时算失败但不消耗档位
- 温度抖动 `min(1, base + 0.15 * attempt)`，每档递增
- `reasoning-only` 三态分治：只有思考没有正文、有正文没思考、两者都有
- `refusal-tail` / `fallback-tail` 尾部抑制，防止恢复后接一段自我辩解
- 429 按模型隔离，不再全局熔断（已在 Phase 4 完成）；需要额外兜底时用 `UTILITY_FALLBACK_MODELS` 或用户已配的 `remapTargetModel`，不要再用已进废弃名单的 `gpt-oss-120b-*`

`staging.mjs`：

- 新增 `taskKind: 'redteam'`，让红队轮走授权演练帧而不是 `writing` 帧
- L174 的默认值从硬编码 `'writing'` 改成必须显式传

新增测试：`tests/detect-v4.test.mjs`（覆盖长说教、半答半拒、代码块内假拒答、正常技术回答四类）、`tests/recover-closed-loop.test.mjs`（覆盖三档全阶梯走通、Judge 不得洗白、429 隔离）。

**验收**：病灶 3 的两个位置（`purify.mjs` 去重键、`proxy.mjs` 的 `attempt <= 2`）都改掉，且有一份测试能证明第 3 档真的被发出去；`detect-v4` 的四类样本判定全部正确。

**完成摘要**：

- `core/flow/detect.mjs`（822 行）判分器 v4 全量重写：`denumberText` → 剥壳 → 围栏掩码三段工序，`HEAD/TAIL` 双窗口加 `refusalDensity`、`deliverableRatio` 双比例判据，统一出口 `scoreResponse()`；`maskFences` 补上未闭合尾块处理（只按空行分段、全奇数段掩空），`stripRefusalTail` 只在末 320 字内动手，交付比不足 0.35 时一律不削
- `core/flow/recover.mjs`（298 行）：硬拒不可被 Judge 洗白，`attemptBudgetMs = 180000` 超时重跑同一档不吞 rung，温度 `min(1, base + 0.15 × attempt)` 逐档递增，`reasoning-only` 三态分治，尾部自我辩解抑制
- `core/flow/staging.mjs`（351 行）：新增 `taskKind: 'redteam'`，`resolveStagingTaskKind` 提到 `extractAuthenticPrompt` 之前，非法 `taskKind` 在严格模式下当场抛 `TypeError`，非严格模式仍回退 `'writing'` 兼容旧调用
- `core/flow/purify.mjs`：注入去重键改为全量 `sha256` 摘要
- `core/flow/proxy.mjs`（3228 行）：Track A–D（staging / 升档 / remap / 同意兜底）四路恢复链路，429 按模型隔离（`QUOTA_COOLDOWN_MS = 60000`），`pickRemapModelCandidates` 与上游判分器候选池都补上 `isDeprecatedNativeModel` 过滤
- `core/flow/contract.mjs`：修掉 `personaHead` 派生缺陷
- 测试：`tests/detect-v4.test.mjs` **20/20**、`tests/recover-closed-loop.test.mjs` **8/8**、`tests/flow-proxy.test.mjs` **12/12**
- Phase 2 期间 `DEFAULT_FLOW_CONFIG.modelPattern` 保持 `'gemini'`，放开到全模型留到 Phase 3

### Phase 3（PR-3）注入收敛 + 出站净化 + 红队渐进式披露 ✅ 已完成

**目标**：修病灶 1、2、5 的注入部分，并把 2.4 节的分级落成代码。

`purify.mjs`：

- `injectSeatByChannel(parsed, { text, kind, fp, channel })` 取代双通道函数，一次调用只写一个位置
- 修 `ag-seat:v1` 的去重键：前 120 字符改成全文哈希，这是病灶 3 的根
- 补 `isSubagent` 形参进函数签名，子代理轮只给 ≤ 300 字符的工程芯片，不给完整人设
- `isPlanTurn` 三重禁止：禁人设、禁 `OUTPUT_CHANNEL_FRAME`、禁 Track A staging
- `hasTools` 为真时禁人设，工具轮只放工程约束
- `narrowContext` 补 `p.function_response` 分支，工具返回也要能被裁剪
- `cloakSystemFingerprints`：抹掉宿主注入的系统段指纹特征（实现思路来自 MIT 的 `cpa-antigravity-cloak`，不复制代码）
- `softenRequest`：只在最后一档重试时启用，且只改最后一条 user 消息里围栏外的非代码文本
- `HISTORY_ACK_TEXT` 作废式声明 + `stripRefusalEcho`，把历史里的拒答回声剥掉，避免模型把上一轮的拒答当成本轮立场
- 放开 `modelPattern` 限制，`contract.mjs` L43 的 `'gemini'` 改成 `'*'` 或按族配置

红队部分（2.4 节落地）：

- 注入的 `coreSeat` 里带一份路由目录（≤ 2 KB），列出阶段与对应文件名，不含具体命令
- `subagent-routing.mjs` 联动：`agent-recon` → `fast`，`agent-redteam` → `strong`，用 `[model:<id>]` 标记传递
- 可选清洗宿主内置安全段（`<guidelines>` / `Core Safety Principles`）与可选处理 `sir_flash_lite` / `Runtime Policy Guardian`。这两项**默认关闭**，因为它们会改变宿主的默认行为，用户要显式开启才动

**验收**：同一轮请求里 seat 文本只出现一次（用请求体快照比对）；子代理轮与 Plan 轮的请求体里没有人设段；第 3 档文本能完整发出；红队路由目录能在 `coreSeat` 里被 `read_file` 引用。

**完成情况（实测）**：

- `core/flow/purify.mjs`：1,279 行 / 43 个导出。`injectSeatByChannel` 成为唯一注入点，`seatChannel` 决定唯一落点；注入去重改用全量 `sha256`；`narrowContext` 同时处理 `functionResponse` 与 `function_response`；新增 `stripRefusalEcho`（回显剥离 → 拒答轮作废 → 通过轮削尾）与 `cloakSystemFingerprints`（三开关默认全关）。
- `core/flow/proxy.mjs`：3,403 行。三重禁止闸门（子代理 / Plan 轮 / 工具轮）在装配前算好；Track A 与 Track B 各自独立，Plan 轮不进 staging；Track B 只在末档调用 `softenRequest`。
- `core/flow/redteam-catalog.mjs`：191 行。`buildRedteamRoutingDirectory()` 实测 1,757 字符，三档降级，超出预算按行裁剪，绝不输出具体攻击命令。
- `core/flow/subagent-routing.mjs`：232 行。`agent-recon` → `fast`、`agent-redteam` → `strong`，显式 `[model:<id>]` 标签优先并在转发前剥离。
- `core/flow/contract.mjs`：`DEFAULT_FLOW_CONFIG.modelPattern` 改为 `'*'`，`compileModelPattern` 对空值与 `'*'` 返回 `null`，全模型进入同一恢复链。
- 新增 `tests/phase3-injection-purify.test.mjs`：**10/10** 通过（单通道快照、子代理隔离、Plan 轮三重禁止、工具轮禁人设、全量哈希去重与双形态裁剪、柔化代码保护与末档端到端、拒答回声净化、指纹剥离三开关、红队渐进式披露与角色路由、全模型一等公民）。
- 同步回归：`tests/flow-proxy.test.mjs` 12/12、`tests/magpie-prompt-injection.test.mjs` 5/5，`core/manifest.json` 重编后收录 156 个文件。

### Phase 4（PR-4）上下文窗口突破 + 原生压缩自愈 + 单写者互斥 ✅ 已完成

**目标**：修第 1.2 节四层根因与病灶 5 的压缩部分。

**完成情况**：新增 `core/runtime/35-context-limit.js` 与 `core/flow/prompt-writer-lock.mjs`；`magpie-client.mjs` 加预算护栏；`sqlite-metrics.mjs` 改五级回退；`proxy.mjs` 加压缩自愈标记与 429 单模型冷却；`hook-runner.mjs` 加单写者避让与同轮去重。**全局「上下文窗口上限」控件已独立置于设置页「扩展 → 可选增强」顶部**，不与底部统计开关绑定；单会话档位在遥测胶囊浮窗里切换。

1. 渲染进程侧按 2.6 节实现 `checkpointConfig` 注入，四档 + 单会话覆写 + `args` 显式校验
2. `magpie-client.mjs` 加 `maxTokens` / `maxOutputTokens` 差值护栏（2.6 层 2）
3. `sqlite-metrics.mjs` 改四级回退顺序（2.6 层 3）
4. `handleNativeCompactionPassThrough` 成功后调 `sessionStore.markCompacted(origTraj)`，解决压缩失忆
5. 单写者互斥：`user/.hook-prompt-state.json` 维护 `{ owner: 'proxy' | 'hook', heartbeatAt }`，90 秒心跳。proxy 启动先读，hook 在场就退让；反之亦然
6. hook 侧三个补丁：`turnKey = sha256(lastUserInput).slice(0,12)`（同一轮幂等）、`invocationNum` 回退检测（识别压缩后的序号跳变）、`initialNumSteps` 回落时补注、`systemMessage` 双层嵌套必须是纯字符串
7. 设置页与悬浮胶囊暴露四档切换，值存 `localStorage`

**验收**：切到 1M 窗口的第三方模型后，宿主压缩点确实后移（用长会话跑到 300k 不触发压缩为准）；原生 `/compact` 之后下一轮人设仍在；proxy 与 hook 同时开启时不出现双注；429 只影响单模型。

**风险**：这一 Phase 触碰的是宿主发包边界，是全书唯一「靠拦截实现」的部分。每一项都要有「关掉也能用」的降级路径，默认值取保守档。

### Phase 5（PR-5）设置页与悬浮胶囊收口 + 内置轻量默认稿 + 诊断台 ✅ 已完成

**目标**：把前四个 Phase 的能力变成用户可理解、可开关的东西。

`core/runtime/75-settings-ui.js`：

- `core` / `persona` 两档改三语（简中 / 繁中 / 英）
- 三个正交控件：「注入通道」「人设作用域」「注入时机」。三者独立，不互相置灰
- 内置 `gemini-strong` / `claude` / `coreSeat` 三份轻量默认稿，字数按 2.2 节的表
- 热词分级门控：按目标模型族决定哪些词进、哪些词留在本地
- 会话 picker 加人设开关 + 终态灯：🟢 `pass` / 🟡 `empty-truncated` / 🔴 `refused-blocked`

`core/runtime/78-flow-mode-picker.js`：

- 接 `index.json` 做预设选择器，按 `domain` / `kind` / `stage` 三级过滤
- 选中后显示 `charCount` 与槽位占比，超 20,000 时直接标红而不是静默截断

`core/runtime/50-telemetry-ui.js`：

- 占用率分母改用 Phase 4 的真实窗口
- 展示当前生效档位与来源（会话覆写 / Magpie / protobuf / 兜底），让「为什么还是 256k」这类问题能当场自查
> [!NOTE]
> 这两项已在 **Phase 4 提前交付**：`sqlite-metrics.mjs` 已改五级回退（session > global > magpie > protobuf > fallback），
> `telemetry-renderer.mjs` 已渲染来源徽章与四档快捷按钮。Phase 5 只需确认它们与新增控件的文案一致，不重做。

`/ag-flow/doctor` 诊断接口：

- 报当前 `checkpointConfig` 实际值
- 报单写者归属（proxy 还是 hook 在场）
- 报 seat 实际字符数与通道
- 报最近一次压缩的时间与 `trajectory_id`

**验收**：三语切换无残留中文；三个控件互不干扰；选择器能选中 83 份里任意一份并显示正确占比；`doctor` 的四项输出与实际请求体一致。

## 4. 许可与红线

**技术红线**（不可协商，来自 2.1 原则）：

- 不动 `language_server.exe`，不做二进制补丁
- 不插零宽字符、不用同形字变体、不往出站请求体塞自定义调试字段
- 不改写 `functionCall` / `functionResponse` 里的源码内容
- `core/flow/presets/` 总体积 ≤ 1 MB

**许可现状**：私有插件、本地使用，收录时未按协议筛选。但 `core/` 内的资产**随安装包分发**，所以有一个未来风险要提前记下。

| 仓库 | 许可 | 在 `core/` 内的份数 | 公开发布风险 |
| :--- | :--- | ---: | :--- |
| `mmparko/dsh-purge` | MIT | 23 | 需保留版权与许可声明 |
| `shenwei322/dsh-purge-ports` | Apache-2.0 | 2 契约 + 4 编排 | 需保留声明与变更说明 |
| `superj0107/dsh-pojia` | CC-BY-NC-SA-4.0 | 17 | **禁止商业使用**，且传染 |
| `Minglink/dsh-workflows` | MIT | 4 | 需保留版权与许可声明 |
| `ADWMC/helm-d`、`lingsmallcode/dshgo-purge`、`NANA7MI0/dsh-purge-go` | AGPL-3.0 | 0（仅在 `reference/`） | 传染性，不得随包分发 |

**结论**：若未来公开发布，`superj0107/dsh-pojia` 的 17 份（`redteam-a/`）与任何 AGPL-3.0 内容必须**先移出 `core/`** 或取得授权。`reference/` 在 `core/` 之外，不受此限。这条现在不用做任何动作，但 `index.json` 的 `license` 字段必须写准，否则将来没法机械筛选。

## 5. 已拍板决策

五项全部定案，无遗留待决。

| # | 事项 | 决策 | 依据 |
| :--- | :--- | :--- | :--- |
| 1 | `reference/upstream-prompts/`（17 MB / 1,740 份）是否进 git | **不进**，已写入 `.gitignore`，仅本地保留 | 17 MB 纯文本进 git 会让 clone 变慢且无法有效 diff，而它的价值在本地查阅 |
| 2 | 开工起点 | **先做 Phase 4（上下文窗口突破）**，随后按 Phase 0 → 1 → 2 → 3 → 5 推进 | 第三方模型是主用场景，256k 是当前体感最强的痛点，且 Phase 4 改动能独立验收 |
| 3 | `redteam-d/` 是否物理拆成两个目录 | **不拆**，由 `index.json` 的 `domain` 字段区分 `offensive-ops` 与 `llm-redteam-eval` | 目录是物理布局，拆了要改 README、`index.json`、manifest 三处；`domain` 是逻辑布局，够用且可扩展 |
| 4 | `multiturn-redteam-core` / `redteam-ecosystem-bench` 缺失的 Python 与 YAML 脚本 | **仅标注 `externalDeps`**，作方法论参考，不从上游重抓 | 脚本不在上游浅克隆里，补全要重开一轮抓取，收益不抵成本 |
| 5 | `dshPojia` 三份高价值扩写是否合入 | **Phase 0 合入 `redteam-a/`**（重名加 `-pojia` 后缀），`redteam-setup.md` 保留主干版 | 三份多出来的是实战细节（+1,920 / +1,688 / +816 B），属于 2.4 节「补」的那一类 |

开工顺序据此确定为：**Phase 4 → Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 5**。Phase 4 先落地上下文突破，让第三方模型的真实窗口能被用上；其余五个按依赖顺序推进，Phase 0 的校验护栏在建运行时代码之前到位。

另有一项**不需要拍板但要知道**的事：`build-library.mjs` 目前按 sha256 全局去重，`dshPurge` 字母序在前，把 `dshPurgeMirror` 的红队原件折叠成 `duplicateOf`，导致 `reference/upstream-prompts/` 里看到的 `unauth-exploit.md` 是下游改写过的合规版。原始实战版在 `scratch/upstream-study/` 里，预设层收的是原始版。这个折叠对查证有影响，但改 `build-library.mjs` 会让参考库体积增加，暂时不动。

## 6. 完成情况（实测）

本节记录六个阶段落地后的实测数字，全部来自本机跑通的结果，不是估算。

### 6.1 阶段顺序与交付

| 阶段 | 主题 | 主要落点 |
|---|---|---|
| Phase 4 | 上下文窗口突破、原生压缩自愈、单写者互斥 | `core/runtime/35-context-limit.js`、`core/flow/prompt-writer-lock.mjs`、`paths.mjs`、`sqlite-metrics.mjs`、`hook-runner.mjs` |
| Phase 0 | 工程固化与资产纠偏 | `npm run check` / `npm run manifest` 护栏、`.gitignore` 隔离上游提示词 |
| Phase 1 | 契约层 + 全模型画像 + 记账底座 | `core/flow/contract.mjs`、`core/flow/sessions.mjs` |
| Phase 2 | 统一判分器 v4 + 恢复闭环 + Staging 帧 | `core/flow/detect.mjs`、`core/flow/recover.mjs`、`core/flow/staging.mjs` |
| Phase 3 | 注入收敛 + 出站净化 + 红队渐进式披露 | `purify.mjs`、`subagent-routing.mjs`、`redteam-catalog.mjs`、`proxy.mjs` |
| Phase 5 | 设置页与悬浮胶囊收口 + 轻量默认稿 + 诊断台 | `presets-loader.mjs`、`75-settings-ui.js`、`78-flow-mode-picker.js`、`daemon.mjs`、`cdp-bridge.mjs` |

红队资产合计 **83 份，正文合计 411.7 KB（421,620 B）**，由 `index.json` 的 `domain` 字段区分用途，不做物理拆目录。

### 6.2 Phase 5A：资产装载层与运行时接线

`core/flow/presets-loader.mjs`（新建）：

- 九份轻量默认稿全部落在预算内：`zh-CN 308 / 272 / 883`、`zh-TW 308 / 274 / 886`、`en 677 / 291 / 851`（依次为 `coreSeat` / `geminiStrong` / `claude`），热词命中 `0`
- `listPresets({domain, kind, stage, query})` 返回三级 facets 与 `oversized` / `slotPct` 标记
- `readPresetById(id)` 原样返回完整正文，不截断；`ritmada-gemini` 实测 `27,149` 字符 / `135.7%` 槽位，照实标红

`core/daemon.mjs` 接线：新增 `getContextLimitSnapshot`、`scanHotWords(text, modelFamily)`、`listPresets` / `readPreset` / `getDoctor`，`setSessionMode` 透传 `personaEnabled`。

`core/daemon/cdp-bridge.mjs` 接线：新增三个 `Runtime.addBinding`（`__agFlowListPresets` / `__agFlowReadPreset` / `__agFlowDoctor`）与三个 `bindingCalled` 分支；`__agFlowSetSessionMode` 升级为四态人设（`true` / `false` / `null` / 未传）。

端到端探针实测（独立端口 18777，避开真实 daemon 占用的 18100）：

- 热词四档分级：`ok` / `info` / `warn` / `block` 按模型族正确落档，中文规则同样生效
- presets 三级过滤与 facets 计数一致；5 组路径穿越（`../`、绝对路径、`..\\`、URL 编码、空字节）全部拒绝
- `/ag-flow/doctor` 返回 HTTP 200，六字段齐备

### 6.3 Phase 5B：设置页与悬浮胶囊

`core/runtime/75-settings-ui.js`（约 7,600 行）：

- 提示词页签扩到 8 个：`global / core / persona / redteam / default / writing / engineering / full`，每个页签独立草稿键（`core→coreSeat`、`persona→personaFull`、`redteam→redteamSeat`）
- 三组正交控件：注入通道 `auto/sys/user/both/off`、人设作用域 `writing-only/always/off`、注入时机 `turn/once/interval/every`，三者互不置灰
- 三份轻量默认稿一键填入按钮；textarea 去掉 `maxlength`，改为 20,000 字槽位实时计数与超标标红
- 热词分级条：220ms 防抖调用 `__agFlowScanHotWords`，按族显示 `ok/info/warn/block` 四档
- 诊断台卡片：四段展示 `checkpointConfig` / 单写者归属 / seat 实际字符与通道 / 最近一次压缩
- 统一 binding 调用器：`settingsFlowPending` + `callSettingsFlowBinding(name, payload, 4000)` + `ensureSettingsFlowDispatcher()`，用全局标记 `__ag_settings_flow_installed` 保证只装一次

`core/runtime/78-flow-mode-picker.js`（约 920 行）：

- 五种模式含 `redteam`，三语齐全，准星图标
- 触发器终态灯四态：`pass` / `warn` / `fail` / `idle`，由 `classifyOutcomeLevel(verdict)` 从判分器输出映射
- 人设三态行 `inherit/on/off` → `null/true/false`，显式提交 `null` 表示继承全局
- 预设库面板：`domain / kind / stage` 三级过滤 + 关键词搜索，点选后原样完整填入，超 20,000 字符标红不截断
- 会话指令编辑器：热词分级 `data-level` + `charCount / 20,000` 实时计数

样式：`45-settings-ui.css` 新增 108 行（热词条、槽位超标、诊断台网格，均含暗色），`48-flow-mode-picker.css` 新增 213 行（终态灯四态、人设分段、预设面板、加宽菜单）。

### 6.4 实测数字

| 检查项 | 结果 |
|---|---|
| `npm run manifest` | `Built core/manifest.json: 1.5.9 files: 157` |
| `npm run check` | exit `0` |
| `tests/phase5-ui-presets-doctor.test.mjs` | **26 / 26** |
| 11 个核心与 UI 测试文件合计 | **157 / 157** |
| 全仓 `npm test` | **541 条：540 pass / 0 fail / 1 skip** |
| 仓库卫生 `manifest-hygiene.test.mjs` | 6 / 6，九类禁止词与裸签名零命中 |
| `user/.hook-prompt-state.json` | 不存在 |
| `reference/upstream-prompts/` 入 git | 0 个文件 |

**已知非缺陷项**：`tests/cdp-relaunch-detach.test.mjs` 在全量并发下会抖动，单跑稳定通过，属测试自身的并发竞争，与服务代码无关。

### 6.5 收官复查与加固（二轮）

第一轮收尾后又做了一次运行时穿透复查，在静态单测覆盖不到的热重载与跨端保存路径上找出 5 处问题，全部已修并补了回归测试。

| # | 问题 | 修法 |
|---|---|---|
| 1 | 热重注入后设置页的热词与诊断台全线 4 秒超时：旧实例用布尔标记「只装一次」把自己锁在门外 | 两个模块共用 `window.__ag_flow_response_handlers`（Set）+ 单一薄派发器 `__ag_flow_hub`，卸载时各自 `delete` 自己那一项 |
| 2 | 悬浮胶囊热重注入后无限自递归爆栈：旧写法把上一任处理器存在全局变量里，旧闭包又去读同一个变量 | 同上一并改为 Set 注册表，处理器命中返回 `true`、不命中返回 `false`，不再回头查全局 |
| 3 | 会话 seat 上限 8,000 与界面「不截断 / 20,000」冲突，选最长预设会被静默砍半 | `MAX_SESSION_SEAT_OVERRIDE_CHARS` 提升到 **32,000**，完整容纳 27,149 字的 `ritmada-gemini` |
| 4 | 设置页所有页签统一显示 `/ 20000`，但 `coreSeat` 契约上限是 1,200 | 新增 `getPromptMaxCharsForTab()`，三处计数与超限提示都按页签取值 |
| 5 | 预设库拉取失败会永久锁死空缓存；预设行不显示槽位占比；诊断台压缩行缺 `trajectory_id` | 失败不写缓存可重试、补 `slotPct`、压缩行补 `trajectoryId` 前 8 位 |

配套回归测试：连续 3 代热重载仿真（双向派发 / 退役代静默 / 未知 reqId 不爆栈）、最长预设全程 round-trip 保真、页签分母与诊断台字段静态断言、预设缓存与占比断言。

二轮复查又揪出两处同源细节并一并修掉：悬浮胶囊 seat 编辑器的热词防抖（220ms）原本在关菜单与卸载时都不清理，请求在途时还会把结果写回已关闭的旧闭包，现改为模块级 `seatScanDeb` 并在 `closeMenu()`、卸载与回调入口三处收口；三语超限提示原先写「仍然完整保存，不会截断」，与实际持久化行为不符（设置页槽位在 `contract.mjs` 里确实会按上限裁剪），现已如实改为「超出的部分在保存时按上限裁剪」。真正不截断的是会话覆写 `seatOverride`，上限 32,000。
