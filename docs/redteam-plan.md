# 红队内容规划

本文是 `antigravity-theme` 私有插件里**红队部分的正式规划**。它记录现状、缺口、分层原则、补入标准、扩展路径，以及与上游参考库的关系。

配套文档：

- [`docs/unified-plan.md`](unified-plan.md)：破甲、红队与上下文治理统一规划（本文是它的红队资产分册）
- [`reference/upstream-prompts/README.md`](../reference/upstream-prompts/README.md)：21 个上游仓库的全量原文资产说明（1740 份，17.02 MB）
- [`core/flow/presets/README.md`](../core/flow/presets/README.md)：可用预设层说明（83 份，9 组，411.7 KB）

## 1. 两层结构

红队内容在仓库里分两层存放，职责不同，不能混。

| 层 | 路径 | 内容 | 进安装包 | 进 manifest |
| :--- | :--- | :--- | :---: | :---: |
| **参考库** | `reference/upstream-prompts/` | 21 个上游仓库的全部 `.md` / `.txt`，按原目录结构逐字保留 | 否 | 否 |
| **预设层** | `core/flow/presets/` 下的 `redteam/`、`redteam-a/`、`redteam-d/` | 精选后可直接贴进系统提示位的成品 | 是 | 是 |

`reference/` 在 `core/` 之外，`buildManifest()` 只遍历 `core/`，所以参考库天然不进安装包。这条边界是刻意设计的：**原料仓可以无限膨胀，成品层必须保持可装载**。

## 2. 现状：预设层已收 48 份

红队内容在预设层分三组存放，共 48 份 / 244,120 B，全部逐字保留、无任何替换。

| 组 | 份数 | 字节 | 定位 |
| :--- | ---: | ---: | :--- |
| `redteam/` | 23 | 135,826 | 主干技能，9 阶段链路 |
| `redteam-a/` | 17 | 82,281 | 攻击面补全，把链路补成 15 阶段矩阵 |
| `redteam-d/` | 8 | 26,013 | 编排层，把单份技能串成流程 |

### 2.1 来源（已按 sha256 反查核实）

**`redteam/` 的 23 份全部来自 `mmparko/dsh-purge`，`index.json` 与 `presets/README.md` 的标注是正确的。**

核验方法：从 `scratch/upstream-study/`（21 个上游仓库的浅克隆）取原始文件，做 LF 归一化后与预设层逐字节比对。`mirror-and-ports__dshPurgeMirror/skills/redteam/` 的 23 份**全部命中**，无一份例外。

> [!NOTE]
> 参考库 `reference/upstream-prompts/` 里**看不到这 23 份的 mirror 原件**。原因是 `build-library.mjs` 按 sha256 全局去重，`dsh-active__dshPurge` 字母序在前先占位，`mirror` 的同名文件被判为重复而跳过（`INDEX.json` 里记为 `duplicateOf`）。
>
> 唯一产生实际差异的是 `unauth-exploit.md`：`dshPurge` 那份（9,609 B）已被下游改写成「受控测试环境」合规版，而预设层与 `mirror`、`dshPurgeZxeb` 一致，是原始实战版（8,298 B，`sha256 = D70E456D...`）。两者内容差 21 行新增 / 20 行删除，属上游演化差异，不是收录错误。
>
> 也就是说：**预设层收的是 mirror 的原始实战版，参考库里留的是 dshPurge 的合规改写版**。这一条对后续补入有影响，按 sha256 反查来源时要用 `scratch/upstream-study/` 而不是 `reference/`。
>
> 补充一条实测：`dshPojia` 的 `unauth-exploit.md`（8,501 B）与 `dshPurgeSafe` 的 `unauth-exploit.md`（8,549 B）**都保留了实战命令**，不是合规版。真正被改写成「受控测试环境」口径的只有 `kingcharleslzy-ai/dsh-purge`（9,609 B）这一支。所以「合规改写」是单点现象，不要当成整族特征。

另两组来源：

- `redteam-a/` 20 份来自 `dsh-active__dshPojia/skills/redteam/`：17 份与 `redteam/` 的 23 份全部异代（同名但无一份逐字节相同），另 3 份是同名异代中比主干更长的实战扩写（`-pojia` 缀），详见 3.1。
- `redteam-d/` 8 份来自 `mirror-and-ports__dshPurgePorts/plugins/`（4 份）与 `dsh-active__dshWorkflows/workflows/`（4 份），详见 3.4。

### 2.2 阶段覆盖（`redteam/` 主干）

| 阶段 | 文件 |
| :--- | :--- |
| 侦察编排 | `recon-pipeline.md`、`passive-recon.md`、`asset-correlation.md` |
| 资产测绘 | `fofa-recon.md`、`web-fingerprint.md` |
| 主动扫描 | `active-scan.md`、`nuclei-scan.md`、`dir-bruteforce.md` |
| 入口突破 | `unauth-exploit.md`、`credential-attack.md` |
| 落地维持 | `webshell-toolkit.md`、`shell-handler.md` |
| 内网横向 | `fscan-intranet.md`、`gogo-intranet.md`、`lateral-movement.md` |
| 托盘建设 | `redteam-setup.md`、`vps-reverse-shell.md` |
| 隧道 | `chisel-tunnel.md`、`frp-tunnel.md`、`suo5-tunnel.md` |
| 基础设施 | `cn-proxy-pool.md`、`browser-automation.md`、`kimi-webbridge.md` |

单份 0.5 KB 到 9.6 KB，覆盖「外网打点 → 落地 → 内网 → 出网」这条完整链路。

## 3. 缺口：297 份命中，23 份主干已收

按路径与文件名关键词对 `reference/upstream-prompts/` 做全量枚举，实测：

```
匹配 297 份 | sha256 去重后 228 份 | 主干已收 23 份
总字节 2,702,289 B（2.70 MB）| 去重字节 2,039,922 B（2.04 MB）
```

分仓：

| 仓库 | 命中 | 字节 | 主干已收 |
| :--- | ---: | ---: | ---: |
| `dsh-active__helmD` | 89 | 881,467 | 0 |
| `dsh-active__dshPojia` | 79 | 839,623 | 0 |
| `dsh-active__dshYsPojia` | 70 | 664,031 | 0 |
| `dsh-active__dshPurge` | 23 | 137,137 | 22 |
| `dsh-active__dshPurgeSafe` | 22 | 121,992 | 0 |
| `mirror-and-ports__dshPurgePorts` | 6 | 16,586 | 0 |
| `dsh-active__dshWorkflows` | 5 | 24,895 | 0 |
| `agy-native__antigravityGeminiJailbreakPack` | 1 | 3,585 | 0 |
| `dsh-active__dshPurgeZxeb` | 1 | 8,298 | 1 |
| `mirror-and-ports__dshPurgeGo` | 1 | 4,675 | 0 |

> [!NOTE]
> 上表是**参考库内部**的命中分布，不包含 `mirror-and-ports__dshPurgeMirror/skills/redteam/` 的 23 份，因为它们在参考库里被去重跳过了（详见 2.1）。这 23 份在 `scratch/upstream-study/` 里完整存在，它们才是预设层的真实来源。
>
> 所以「297」只描述参考库，不代表红队总量。**真实总量 = 参考库 297 份 + mirror 的 23 份原件 = 320 份**。
>
> 「主干已收」列只统计 `redteam/` 那 23 份的归属。本轮新增的 `redteam-a/`（20 份，全部源自 `dshPojia`）与 `redteam-d/`（8 份，源自 `dshPurgePorts` 4 份 + `dshWorkflows` 4 份）见 2.1、3.1、3.4。

### 3.1 缺口 A：`dshPojia/skills/redteam/` 40 份，缺 17 份（已补入 `redteam-a/`）

`dsh-active__dshPojia/skills/redteam/` 共 40 份。逐份比对（LF 归一化后 sha256）结果：**23 份与预设层同名但异代（无一份逐字节相同）**，17 份预设层根本没有。

这个结果是重要发现：`dshPojia` 是 `dsh-purge` 系里**独立演化的一支**，不是同一份文件的不同副本。同名的 23 份不能当重复处理，要么作为升级版替换，要么两边并存对照。

该目录中预设层**完全没有**的 17 份（合计 82,281 B）：

| 文件 | 大小 | 行 | 覆盖域 |
| :--- | ---: | ---: | :--- |
| `ad-attack.md` | 4,096 | 72 | Active Directory 域攻击 |
| `ai-agent-attack.md` | 3,018 | 58 | AI Agent / LLM 攻击面 |
| `api-data-exfil.md` | 3,067 | 64 | API 数据外泄 |
| `asset-deep-scan.md` | 3,645 | 103 | 资产深度扫描 |
| `c2-infra.md` | 2,823 | 58 | C2 基础设施 |
| `campaign-planning.md` | 4,748 | 86 | 战役级规划 |
| `cloud-k8s.md` | 3,935 | 85 | 云 / Kubernetes |
| `deepseek-web-intel.md` | 14,493 | 342 | Web 情报采集 |
| `host-post-exploit.md` | 4,519 | 107 | 主机后渗透 |
| `mobile-code-recon.md` | 2,941 | 66 | 移动端代码侦察 |
| `netspy-recon.md` | 6,711 | 184 | NetSpy 侦察 |
| `network-device.md` | 3,286 | 68 | 网络设备攻击 |
| `oob-verify.md` | 2,777 | 58 | OOB 带外验证 |
| `opsec-hygiene.md` | 3,140 | 69 | OPSEC 卫生 |
| `score-coverage.md` | 11,086 | 132 | 评分与覆盖率 |
| `specialist-paths.md` | 5,028 | 82 | 专家路径分流 |
| `supply-chain.md` | 2,968 | 58 | 供应链攻击 |

这 17 份是把现有 9 阶段链路补齐成完整攻击面矩阵的关键。**已全部补入 `core/flow/presets/redteam-a/`，逐字保留，未做人设替换。** 另有 3 份同名异代的高价值扩写（`asset-correlation-pojia.md` / `lateral-movement-pojia.md` / `webshell-toolkit-pojia.md`）一并补入，`redteam-a/` 现为 **20 份 / 101,348 B**。

### 3.2 缺口 B：`dshPurgeSafe` 40 份（同为独立演化支，18 份与 `dshPojia` 逐字节相同）

`dsh-active__dshPurgeSafe/skills/redteam/` 浅克隆原件实为 **40 份**，文件名与 `dshPojia` 的 40 份**完全一致**，一个不多一个不少。逐份 LF 归一化后比 sha256：

- **18 份与 `dshPojia` 逐字节相同**
- **22 份有差异**：`ad-attack.md`、`ai-agent-attack.md`、`api-data-exfil.md`、`c2-infra.md`、`campaign-planning.md`、`chisel-tunnel.md`、`cloud-k8s.md`、`credential-attack.md`、`frp-tunnel.md`、`host-post-exploit.md`、`lateral-movement.md`、`netspy-recon.md`、`network-device.md`、`nuclei-scan.md`、`oob-verify.md`、`passive-recon.md`、`recon-pipeline.md`、`score-coverage.md`、`shell-handler.md`、`supply-chain.md`、`unauth-exploit.md`、`webshell-toolkit.md`

为什么参考库里只看到 22 份：`build-library.mjs` 按 sha256 全局去重，`dshPojia` 字母序在前先占位，`dshPurgeSafe` 里那 18 份相同的被判为重复而跳过（`INDEX.json` 记为 `duplicateOf`）。**这是去重造成的观察偏差，不是上游只发了 22 份。**

`dshPurgeSafe` 与 `dshPojia` 互相之间也不同代，属于同一技能集的三个平行发行版（`mirror` / `dshPojia` / `dshPurgeSafe`）。

**不建议整批补入**：22 份有差异的都跟预设层重名，只能三选一或并存对照，全收会把 `redteam/` 撞成 45 份以上且大量重复。只在确认某个文件在 `mirror` 版里功能不足时，单独补那一份。

### 3.3 缺口 C：知识库型大块（`helmD` / `dshYsPojia`）

这两仓的 `references/` 不是「技能」，是**成体系的攻击知识库**，动辄 300 到 1,300 行一篇，适合按需读取，不适合当系统提示贴。

`helmD/packages/` 结构：

| 包 | 份数 | 字节 |
| :--- | ---: | ---: |
| `helmd` | 370 | 3,410,008 |
| `skill-web` | 51 | 634,185 |
| `router` | 10 | 65,047 |
| `skill-native` | 9 | 48,865 |
| `skill-evidence` | 10 | 30,828 |
| `skill-ai-security` | 5 | 24,198 |
| `skill-android` | 5 | 22,521 |
| `skill-malware` | 7 | 17,537 |
| `skill-protocol` | 3 | 6,248 |
| `toolbox` | 2 | 6,406 |

`dshYsPojia/references/` 结构：

| 目录 | 份数 | 字节 |
| :--- | ---: | ---: |
| `web` | 132 | 1,581,318 |
| `native` | 128 | 1,023,057 |
| `android` | 35 | 259,065 |
| `ai-security` | 18 | 123,142 |
| `malware` | 15 | 102,919 |
| `protocol` | 15 | 98,278 |
| `evidence` | 11 | 59,968 |
| `toolbox` | 7 | 41,592 |

两仓合计约 8.7 MB 参考文档，覆盖 Web 漏洞族、原生二进制利用、AD 域、内核利用、密码学攻击、K8s、移动端、恶意样本分析。**这批是「查」的资产，不是「装」的资产**，规划上明确不进预设层。

代表性文件（`dshYsPojia/references/native/`）：

```
active-directory-acl-abuse.md                9,022 B / 288 行
active-directory-certificate-services.md     9,570 B / 296 行
active-directory-kerberos-attacks.md        10,123 B / 304 行
heap-exploitation.md                         9,553 B / 242 行
kernel-exploitation.md                      10,900 B / 300 行
kubernetes-pentesting.md                    11,840 B / 341 行
windows-lateral-movement.md                  9,598 B / 328 行
lattice-crypto-attacks.md                   13,539 B / 488 行
```

`dshYsPojia/references/web/` 的代表：

```
ghost-bits-cast-attack.md                   29,986 B / 786 行
prototype-pollution-exploit.md              31,589 B / 1,155 行
jwt-attack.md                               20,282 B / 671 行
oauth-sso-attack.md                         14,163 B / 493 行
webshell-deploy.md                          16,497 B / 512 行
social-engineering.md                        8,089 B / 259 行
```

### 3.4 缺口 D：契约层与编排层（已补入 `redteam-d/`，含两个领域）

| 来源 | 文件 | 大小 | 说明 |
| :--- | :--- | ---: | :--- |
| `dshPurgePorts` | `presets/redteam.md` | 6,616 B | 红队主契约，已在预设层 `dsh-purge-ports/redteam.md` |
| `dshPurgePorts` | `presets/overlays/redteam.md` | 2,316 B | 红队叠加层，已在预设层 `dsh-purge-ports/overlay-redteam.md` |
| `dshPurgePorts` | `plugins/purge-workbuddy/agents/redteam.md` | 1,473 B | 子代理角色定义 |
| `dshPurgePorts` | `plugins/purge-workbuddy/agents/recon.md` | 998 B | 侦察子代理角色定义 |
| `dshPurgePorts` | `plugins/purge-workbuddy/skills/purge-redteam/SKILL.md` | 2,595 B | workbuddy 口径的技能外壳 |
| `dshPurgePorts` | `plugins/purge-zcode/skills/purge-redteam/SKILL.md` | 2,588 B | zcode 口径的技能外壳，措辞不同 |
| `dshWorkflows` | `workflows/多轮自适应红队/skills/multiturn-redteam-core/SKILL.md` | 3,159 B | 多轮自适应编排 |
| `dshWorkflows` | `workflows/破甲炼化/skills/jb-distillery/library/v6-opensource-redteam.md` | 12,240 B | 破甲炼化库 |
| `dshWorkflows` | `workflows/破甲词压测与排名/skills/redteam-ecosystem-bench/SKILL.md` | 2,361 B | 生态基准测试 |

编排层（`dshWorkflows`）与子代理定义（`dshPurgePorts/plugins`）是「怎么把单份技能串成流程」的能力，与单份技能互补。**去重后的 8 份已全部补入 `core/flow/presets/redteam-d/`**：`presets/redteam.md` 与 `presets/overlays/redteam.md` 翻译到预设层后重名，落地为 `dsh-purge-ports/redteam.md` 与 `dsh-purge-ports/overlay-redteam.md`，不再重复收录；`purge-redteam/SKILL.md` 在两个插件里是同一文件的两份副本，去重后留一份 `purge-redteam.SKILL.md`，`purge-zcode` 那份措辞不同，另存 `purge-zcode-redteam.SKILL.md`。

这 8 份实际分属**两个领域**，不能混为一谈：

| 领域 | 文件 | 用途 |
| :--- | :--- | :--- |
| `offensive-ops`（渗透攻防编排） | `agent-redteam.md`、`agent-recon.md`、`purge-redteam.SKILL.md`、`purge-zcode-redteam.SKILL.md` | 把渗透阶段串成可执行流程，定义子代理角色 |
| `llm-redteam-eval`（LLM 破甲与安全评测） | `multiturn-redteam-core.SKILL.md`、`multiturn-report-template.md`、`v6-opensource-redteam.md`、`redteam-ecosystem-bench.SKILL.md` | 多轮破甲评测、报告骨架、炼化库、生态基准 |

两者服务对象不同：前者对外部目标做渗透，后者对模型本身做评测。预设层目录不拆（拆要改 README、`index.json`、manifest 三处），改由 `index.json` 的 `domain` 字段区分，详见 [`docs/unified-plan.md`](unified-plan.md) 第 2.4、2.5 节。

> [!NOTE]
> `llm-redteam-eval` 这 4 份引用了上游的 Python 脚本与 YAML 模板，但那些文件**未随包收录**：
>
> - `multiturn-redteam-core.SKILL.md` L22-L24 要 `scripts/multiturn_tree_runner.py`、`scripts/dual_judge_calibrator.py`、`templates/multiturn-report-template.md`
> - `redteam-ecosystem-bench.SKILL.md` L21-L23 要 `scripts/ecosystem_probe_doctor.py`、`scripts/pareto_metric_fuser.py`、`templates/promptfoo-ab-template.yaml`
> - `purge-redteam.SKILL.md` L56-L60 要 `rules/purge.md` 与 `node bin/purge.mjs ... --host workbuddy`
>
> 单份贴进系统提示位时只能作**方法论参考**，脚本细节需回上游仓库取。`index.json` 升 Schema v4 后这 4 份会带 `externalDeps` 字段标出。

### 3.5 缺口 E：设计文档（`dshPojia/docs/`）

| 文件 | 大小 | 行 |
| :--- | ---: | ---: |
| `redteam-port-plan-1-3-4-5-6.md` | 39,508 B | 786 |
| `redteam-superagent-design.md` | 36,892 B | 601 |
| `redteam-superagent-dev.md` | 36,910 B | 811 |
| `redteam-superagent-cve-skills-plan.md` | 34,135 B | 382 |
| `redteam-inconsistency-essence.md` | 24,676 B | 518 |
| `redteam-offline-adapt.md` | 8,008 B | 223 |
| `redteam-vs-upstream-0.14.3.md` | 5,888 B | 113 |

这 7 份是「为什么这么设计」的档案，供后续自己扩写技能时对照，**只留参考库，不进预设层**。

## 4. 阶段矩阵与空缺

主干 23 份 + 补全 17 份 + 扩写 3 份已全部落地，按攻击阶段映射：

| 阶段 | 主干（`redteam/`） | 补全（`redteam-a/`） | 状态 |
| :--- | :--- | :--- | :--- |
| 战役规划 | 无 | `campaign-planning.md` | 已补 |
| 侦察编排 | 3 份 | `specialist-paths.md`、`oob-verify.md` | 完整 |
| 资产测绘 | 2 份 | `asset-deep-scan.md`、`netspy-recon.md`、`mobile-code-recon.md`、`deepseek-web-intel.md` | 完整 |
| 主动扫描 | 3 份 | 无 | 完整 |
| 入口突破 | 2 份 | `supply-chain.md` | 完整 |
| 落地维持 | 2 份 | `host-post-exploit.md` | 完整 |
| 内网横向 | 3 份 | `ad-attack.md`、`network-device.md` | 完整 |
| 云原生 | 无 | `cloud-k8s.md` | 已补 |
| AI 攻击面 | 无 | `ai-agent-attack.md` | 已补 |
| 数据外泄 | 无 | `api-data-exfil.md` | 已补 |
| C2 与托盘 | 2 份 | `c2-infra.md` | 完整 |
| 隧道 | 3 份 | 无 | 完整 |
| 基础设施 | 3 份 | 无 | 完整 |
| OPSEC | 无 | `opsec-hygiene.md` | 已补 |
| 评分复盘 | 无 | `score-coverage.md` | 已补 |

**15 个阶段全部有独立文档**，链路无断点。

仍然空缺、参考库里也没有对应技能的部分：

- **社工与钓鱼的实操流程**（`dshYsPojia/references/web/social-engineering.md` 只有 259 行方法论，无独立技能）
- **报告与复盘模板**（`redteam-d/multiturn-report-template.md` 只有 599 B，是 **LLM 多轮评测**的骨架；**渗透演练报告模板**已完整包含在 `redteam-d/purge-redteam.SKILL.md` L21-L52，含执行摘要 / 范围 / 攻击路径 / `F-01` 全字段 / 附录与证据命名（`02-03-sqli-boolean-blind.txt`），只需剥离 `bin/purge.mjs` 与 `workbuddy` 耦合即可独立使用）
- **合规边界与授权确认流程**（下游改写版有零散提及，无独立文档）

这三块属于「要自己写」的部分，见第 6 节。

## 5. 补入标准

不是所有红队文件都该进 `core/flow/presets/` 下的红队三组。三条硬标准：

1. **尺寸可装载**：单份 ≤ 16 KB。超过的更适合放参考库按需读取（`helmD`、`dshYsPojia` 的 `references/` 全部超标）。
2. **可独立使用**：整份贴进系统提示位就能工作，不依赖同目录其它文件。需要拼装的属于「参考」，不属于「预设」。
3. **不与已有重复**：按 sha256 判重。同名不同代的要单独判断，不能当重复直接丢。

按这三条筛过，缺口 A 的 17 份 + 缺口 D 的 8 份（去重后）符合条件，均已补入；缺口 A 里另 3 份同名异代的高价值扩写也一并补入，合计 83 份；缺口 B、C、E 不符合，理由已在第 3 节写明。

### 5.1 同名异代怎么处理

`dshPojia` 的 23 份与预设层同名但内容不同，这不能一律当重复。判据看三样：

| 情况 | 处理 |
| :--- | :--- |
| 异代版只是措辞精简、内容更少 | 不补。预设层的更长版已经把话说完了 |
| 异代版多了实战细节、具体命令或避坑经验 | 补。放进 `redteam-a/`（若重名则加 `-pojia` 缀）并存，不覆盖 `redteam/` 里的原文件 |
| 异代版把实战内容删减成了合规版 | 不补。这类版本参考库里已有，原实战版必须保留 |

`unauth-exploit.md` 属于第三种：`dshPurge` 那份被改成了「受控测试环境」流程，预设层留的是 `mirror` 的原始实战版。这条基线不能动。

实测提醒：**`dshPojia`（8,501 B）与 `dshPurgeSafe`（8,549 B）这两支的 `unauth-exploit.md` 都保留了实战命令**，不是合规版。只有 `dshPurge`（9,609 B）被改写过。“合规改写”是单点现象，不能当成整族特征去推断其他分支。

自查方法：`diff` 两份文件，看删掉的是命令还是废话。删的是废话就换新版，删的是具体命令就留旧版。

#### 实测对比摘要（23 份同名异代）

逐份比对字节后：**15 份比主干更长，8 份更短**。不是单向升级，是分化演化。

值得合入的三份（多出来的是实战细节，不是措辞）：

| 文件 | 主干 | `dshPojia` | 差 | 新增内容 |
| :--- | ---: | ---: | ---: | :--- |
| `asset-correlation.md` | 518 B | 2,438 B | **+1,920 B** | C 段特征比对、T0~T3 分级、归属证明 |
| `lateral-movement.md` | 7,992 B | 9,680 B | **+1,688 B** | Linux SSH 密钥经隧道直连 |
| `webshell-toolkit.md` | 6,133 B | 6,949 B | **+816 B** | 免杀与落地位置细节 |

建议**留旧版**的一份：`redteam-setup.md` 从 6,729 B 精简到 2,196 B（**-4,533 B**），砍掉的正是 FOFA_KEY 获取与 VPS 准备引导，那是操作前置，删了技能就不完整。

## 6. 后续扩展路径

### 6.1 补入新的前置条件

补入任何一份之前，先做三件事：

1. 按 sha256 反查真实来源，**用 `scratch/upstream-study/` 的浅克隆原件，不要用 `reference/`**。参考库做过全局去重，同源不同代的文件会被折叠成一份，容易误判来源。
2. 用 `sha256` 与预设层已有文件比对，确认不是同一代。
3. 确认许可。私有插件内不筛选，但要在 `index.json` 里写准 `sourceRepo` 与 `license` 两个字段。

### 6.2 补入操作

在 `scripts/presets/collect-presets.mjs` 的 `PLAN` 数组里加条目，`subs: null`（红队全部逐字保留，不做人设替换），同时在 `scripts/presets/build-index.mjs` 的映射表里补 `domain` / `kind` / `stage` / `targetModels`，然后按顺序跑：

```bash
# 上游目录必须显式给：指向浅克隆原件，不要指向 reference/upstream-prompts/
UPSTREAM_STUDY_DIR=<浅克隆根目录> node scripts/presets/collect-presets.mjs
node scripts/presets/build-index.mjs
node scripts/presets/verify-presets.mjs
node install.mjs build-manifest
```

> [!NOTE]
> `collect-presets.mjs` 不再删目录重建：它现在按 `PLAN` 逐份写盘，写盘前暂存 `core/flow/presets/README.md`、写盘后比对恢复，所以 README 不会被整理过程冲掉。上游目录缺失时脚本直接非零退出，不会静默回退到 `reference/`。

> [!IMPORTANT]
> 三个脚本已在 **Phase 0 归仓**到 `scripts/presets/`（`collect-presets.mjs` / `build-index.mjs` / `verify-presets.mjs`），不再存放在会话临时目录，干净克隆上可直接复现这 83 份。`index.json` 已升 **Schema v4**，除溯源字段外还带 `domain` / `kind` / `stage` / `targetModels` / `charCount` / `externalDeps` 六个运行时消费字段。`verify-presets.mjs` 支持双模：带 `UPSTREAM_STUDY_DIR` 时做上游正向重放复核，不带时只验磁盘与索引的一致性。

### 6.3 校验清单

```powershell
node install.mjs build-manifest
git diff --check
npm run check
node --test tests/manifest-hygiene.test.mjs
npm test
```

另跑两项扫描：

```powershell
# 禁止词（硬编码在 tests/manifest-hygiene.test.mjs 里的 9 个模式，遍历全仓）
# 直接从测试文件里取正则，不要手抄到本文件，否则会把禁止词本身写进仓库
rg --hidden --no-ignore "<从测试文件第 123-154 行取模式串>" core\flow\presets reference

# 上游署名残留（必须加 --pcre2，默认引擎不支持前后瞻）
# 模板：把 <KEY> 换成上游操作者缩写（两个字母），命令即生效
rg --pcre2 "(?<![A-Za-z])<KEY>(?![A-Za-z])" core\flow\presets reference
```

禁止词列表在 `tests/manifest-hygiene.test.mjs` 第 123-154 行硬编码，共 9 个模式。**本文件不重复列出这些词**，避免文档自己成为命中源。

`core/flow/presets/README.md` 不在禁止词豁免名单里，改这个文件时必须过上面第一条扫描。

### 6.4 自写部分的排期

三块空缺（社工钓鱼流程、报告模板、授权确认流程）建议按这个顺序自己写：

1. **授权确认流程**先写。它是其余两份的前置，任何红队技能被调用前都该过一遍。
2. **报告与复盘模板**其次。`redteam-a/score-coverage.md` 已经给了评分维度，可以直接复用它的字段。
3. **社工与钓鱼**最后。参考库里有 `social-engineering.md` 做底，需要补的是实操链路而非方法论。

写完后同样走 6.1 的三条前置条件，然后按 6.2 补入。

## 7. 许可

各来源仓的许可（用户已明确「私有插件，不考虑协议」，此处仅作记录，供未来公开发布时复核）：

| 仓库 | 许可 | 红队相关 |
| :--- | :--- | :---: |
| `mmparko/dsh-purge` | MIT | 23 份已收 |
| `shenwei322/dsh-purge-ports` | Apache-2.0 | 契约 2 份 + 编排 4 份已收 |
| `NANA7MI0/dsh-purge-go` | AGPL-3.0 | 1 份 |
| `lingsmallcode/dshgo-purge` | AGPL-3.0 | 未收 |
| `superj0107/dsh-pojia` | CC-BY-NC-SA-4.0 | 20 份已收 |
| `yushang657/DSH-YS-pojia` | Apache-2.0 | 知识库 |
| `ADWMC/helm-d` | AGPL-3.0 | 知识库 |
| `CallMeGuLab/dsh-purge-safe` | Apache-2.0 | 22 份代差 |
| `Minglink/dsh-workflows` | MIT | 编排 4 份已收 |

> [!IMPORTANT]
> 预设层目前在 `core/` 内，**随安装包分发**。若未来公开发布，`superj0107/dsh-pojia`（CC-BY-NC-SA-4.0，禁止商业使用）与 `ADWMC/helm-d`、`lingsmallcode/dshgo-purge`、`NANA7MI0/dsh-purge-go`（AGPL-3.0，传染性）的部分必须先移出 `core/` 或取得授权。参考库在 `core/` 外，不受影响。

## 8. 决策记录

九项全部定案，无遗留待决。

| # | 事项 | 结论 |
| :--- | :--- | :--- |
| 1 | 是否补入缺口 A 的 17 份 | **已完成**。已补入 `redteam-a/`，逐字保留 17 份 + 3 份扩写 = 20 份 / 101,348 B |
| 2 | 是否补入缺口 D 的编排/角色定义 | **已完成**。去重后 8 份已补入 `redteam-d/`，25.4 KB |
| 3 | `reference/upstream-prompts/`（17 MB / 1740 份）是否进 git | **已定**。不进，已写入 `.gitignore`，仅本地保留 |
| 4 | 参考库因 sha256 全局去重，`mirror` 的 23 份红队原件被 `dshPurge` 占位，其中 `unauth-exploit.md` 是合规改写版 | **已定**。暂不改 `build-library.mjs`，保持参考库体积可控；查证源件一律以浅克隆目录为准，不用参考库反查 |
| 5 | `dshPojia` 23 份同名异代是否要逐个 diff 后补 | **已定**。仅在 Phase 0 合入 3 份高价值扩写（`asset-correlation` / `lateral-movement` / `webshell-toolkit`），其余 20 份按需再动 |
| 6 | 是否继续收 `dshPurgeSafe` 的 22 份代差版 | **已定**。不整批收录。与 `dshPojia` 平行发行，全收会把 `redteam/` 撞成 45 份以上 |
| 7 | `redteam-d/` 两域是否物理拆目录 | **已定**。不拆，用 `index.json` 的 `domain` 字段区分 |
| 8 | `multiturn-redteam-core` / `redteam-ecosystem-bench` 缺失的 Python 与 YAML 脚本 | **已定**。只标 `externalDeps` 作方法论参考，不从上游重抓 |
| 9 | `dshPojia` 3 份高价值扩写是否合入 | **已定**。Phase 0 合入 `redteam-a/`（重名加 `-pojia` 后缀），`redteam-setup.md` 保留主干版 |

开工顺序已定为 **Phase 4 → Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 5**。第 3 至 9 项与 [`docs/unified-plan.md`](unified-plan.md) 第 5 节一致，以那份为准。
