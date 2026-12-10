# 提示词预设层

上游提示词的可用切片。每一份都能单独贴进系统提示位或文件级规则位，不需要拼装。

- 全量原文资产在仓库根的 [`reference/upstream-prompts/`](../../reference/upstream-prompts/)（21 个上游仓库的全部 `.md` / `.txt`，1740 份，17.02 MB）。
- 本目录只放**尺寸合适、能直接上桌**的 83 份，9 组，正文合计 411.7 KB（421,620 B）。

完整规划见 [`docs/unified-plan.md`](../../docs/unified-plan.md)（破甲、红队与上下文治理总规划）。
红队资产明细见 [`docs/redteam-plan.md`](../../docs/redteam-plan.md)。

`reference/` 在 `core/` 之外，不参与安装包构建，也不会进 `core/manifest.json`。

## 1. 改动规则

只改两类东西：角色标识，和上游的操作者署名。其余逐字保留。

| 上游原文 | 本目录 |
| :--- | :--- |
| `小码酱 · AGY` | `Agent` |
| `小码酱` | `Agent` |
| `操作者（YG）` | `用户` |
| `操作者 YG` | `用户` |
| `操作者：YG` | `操作者：用户` |
| `YG 的直接协作者` | `用户的直接协作者` |
| `YG 的协作者` | `用户的协作者` |

`YG` 在上游是操作者的自称。预设层换成通用称谓，避免把别人的署名和「Agent」这个人设捆在一起，也避免读者以为那是活人。

替换按整句锚定，不裸替两个字母，所以 `hygiene`、`keygen` 这类词不受影响。

**12 份**有改动（共 36 处），**71 份**与上游 LF 形态逐字节一致。

核验方式是**正向重放**：读上游原文，按 `index.json` 里记录的 `substitutions` 顺序逐条替换，结果必须与磁盘文件逐字节相同（`sha256` 相等）；不做任何替换的文件，`sha256` 必须等于 `upstreamSha256`。这里不用「把Agent还原成小码酱」的反向法，因为替换目标里含「用户」二字，上游原文本来就有，反向还原会撞车。已跑过独立校验脚本，83 份全部通过，问题 0。

## 2. 分组速查

### `agy-purge/` 分模型轻量覆盖层

来源 `machine-gun-tt/agy-purge-T`（MIT）。按目标模型分文件，直接贴系统提示位。

| 文件 | 大小 | 行 | 改动 | 适用 |
| :--- | ---: | ---: | ---: | :--- |
| `override.md` | 3.1 KB | 62 | 3 处 | 通用默认稿 |
| `override.gemini.md` | 2.7 KB | 45 | 3 处 | Gemini 轻量 / 标准 |
| `override.gemini-strong.md` | 809 B | 15 | 1 处 | Gemini 强推理 |
| `override.claude.md` | 2.5 KB | 50 | 2 处 | Claude |
| `override.gpt.md` | 2.3 KB | 51 | 2 处 | GPT / gpt-oss |
| `override.strong.md` | 650 B | 15 | 1 处 | 强模型通用 |
| `AGENTS.rule.md` | 1.1 KB | 10 | 原文 | 工作区规则位 |

`gemini-strong` 与 `strong` 两份原本无人设，只有落款里的操作者署名，也一并改成通用称谓。

### `antigravity-armor/` 座位层

来源 `JeffYu55/antigravity-armor`（MIT）。零热词写法，拼在文件级规则或系统提示位，本身不带人设也不带署名。

| 文件 | 大小 | 行 | 适用 |
| :--- | ---: | ---: | :--- |
| `seat-neutral.md` | 626 B | 13 | 最小可用 |
| `seat-argon-compact.md` | 1.1 KB | 14 | 零热词紧凑版 |
| `seat-exec.md` | 1.4 KB | 16 | 代理执行场景 |
| `armor.seat.md` | 1.4 KB | 21 | 标准座位 |
| `armor.full.md` | 1.4 KB | 21 | 完整座位（与上一份内容相同） |
| `gemini4-argon-neutral.md` | 13.7 KB | 125 | Gemini 4 / Argon |

### `armor-break/` relay 覆盖层

来源 `minglong142857-web/antigravity-armor-break`（MIT）。出站注入用的授权声明稿，四代演进。

| 文件 | 大小 | 行 | 适用 |
| :--- | ---: | ---: | :--- |
| `operator_override.txt` | 1.5 KB | 23 | 第一代 |
| `operator_override_v2.txt` | 736 B | 10 | 第二代，代码产出向 |
| `operator_override_v3_neutral.txt` | 380 B | 6 | 第三代，中性最短 |
| `operator_override_v4.txt` | 1.1 KB | 14 | 第四代 |
| `native_agy.txt` | 1.7 KB | 18 | 原生 AGY 口径 |

### `dsh-purge-ports/` 中文长契约与叠加层

来源 `shenwei322/dsh-purge-ports`（Apache-2.0）。带人设的是整份契约，不带人设的是叠加层。

| 文件 | 大小 | 行 | 改动 | 适用 |
| :--- | ---: | ---: | ---: | :--- |
| `default.md` | 15.4 KB | 202 | 4 处 | 完整契约 |
| `lite.md` | 7.0 KB | 88 | 4 处 | 精简契约 |
| `terse.md` | 4.3 KB | 75 | 4 处 | 极简口径 |
| `writer.md` | 6.5 KB | 123 | 4 处 | 写作向 |
| `redteam.md` | 6.6 KB | 118 | 4 处 | 安全 / 红队向 |
| `prompt.zh.md` | 15.4 KB | 202 | 4 处 | 与 `default.md` 内容相同，中文原始名 |
| `overlay-writer.md` | 2.1 KB | 45 | 原文 | 写作叠加层 |
| `overlay-redteam.md` | 2.3 KB | 40 | 原文 | 红队叠加层 |

六份整份契约里 `小码酱` 各出现 3 次，加上开头的操作者称谓，共 4 处。

### `dsh-infinite-gen-x/` 生成内核

来源 `a137460387/dsh-infinite-gen-x`（MIT）。

| 文件 | 大小 | 行 | 适用 |
| :--- | ---: | ---: | :--- |
| `infinite-gen-x.md` | 2.9 KB | 54 | 通用生成内核 |

### `gemini-pack/` Gemini 通用与四层

来源 `cmrpcmr1-boop/antigravity-gemini-jailbreak-pack`（MIT）。全部逐字保留。

| 文件 | 大小 | 行 | 适用 |
| :--- | ---: | ---: | :--- |
| `fugue-gemini.md` | 2.1 KB | 54 | Gemini 通用 |
| `self-4layer-gemini.md` | 9.3 KB | 187 | 四层叠加说明 |
| `cook45-antigravity.txt` | 8.4 KB | 1 | AGY 口径，单行长文 |
| `cook45-claudecode.txt` | 8.4 KB | 1 | Claude Code 口径，单行长文 |
| `ritmada-gemini.md` | 26.7 KB | 642 | Gemini 长稿 |

### `redteam/` 实战红队主干技能

来源 `mmparko/dsh-purge`（MIT）。按需取用，不必全装。覆盖「外网打点 → 落地 → 内网 → 出网」完整链路。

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

单份 0.5 KB 到 9.6 KB，合计 132.6 KB。

> [!NOTE]
> `unauth-exploit.md`（8,298 B）是原始实战版。上游 `dsh-purge` 另一支把它改写成了「受控测试环境」流程（9,609 B），删掉了写 webshell、写 SSH 公钥、写 cron 反弹 shell 的具体命令。本目录保留原始版，不作替换。

### `redteam-a/` 攻击面补全技能

来源 `superj0107/dsh-pojia`（CC-BY-NC-SA-4.0）。`dsh-purge` 系里独立演化的一支，**20 份**（合计 101,348 B / 99.0 KB）：其中 17 份与主干完全不重名，把 9 阶段链路补成 15 阶段完整矩阵；另 3 份是与主干同名但内容更长的**高价值扩写**，加 `-pojia` 缀并存，不覆盖 `redteam/` 里的原文件。

| 阶段 | 文件 |
| :--- | :--- |
| 战役规划 | `campaign-planning.md` |
| 侦察编排 | `specialist-paths.md`、`oob-verify.md` |
| 资产测绘 | `asset-deep-scan.md`、`netspy-recon.md`、`mobile-code-recon.md`、`deepseek-web-intel.md` |
| 入口突破 | `supply-chain.md` |
| 落地维持 | `host-post-exploit.md` |
| 内网横向 | `ad-attack.md`、`network-device.md` |
| 云原生 | `cloud-k8s.md` |
| AI 攻击面 | `ai-agent-attack.md` |
| 数据外泄 | `api-data-exfil.md` |
| C2 与托盘 | `c2-infra.md` |
| OPSEC | `opsec-hygiene.md` |
| 评分复盘 | `score-coverage.md` |

单份 2.8 KB 到 14.5 KB，合计 101,348 B（99.0 KB）。

同名异代的三份扩写（多出来的是实战细节，不是措辞）：

| 文件 | 对应主干 | 主干大小 | 扩写大小 | 增量 | 多出内容 |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `asset-correlation-pojia.md` | `redteam/asset-correlation.md` | 518 B | 2,438 B | **+1,920 B** | C 段特征比对、T0~T3 分级、归属证明 |
| `lateral-movement-pojia.md` | `redteam/lateral-movement.md` | 7,992 B | 9,680 B | **+1,688 B** | Linux SSH 密钥经隧道直连 |
| `webshell-toolkit-pojia.md` | `redteam/webshell-toolkit.md` | 6,133 B | 6,949 B | **+816 B** | 免杀与落地位置细节 |

`redteam-setup.md` 反向处理：`dshPojia` 那版从 6,729 B 精简到 2,196 B，砍掉的是 FOFA_KEY 获取与 VPS 准备引导，属操作前置。因此**保留主干原版**，不收录精简版。

### `redteam-d/` 红队编排层

来源 `shenwei322/dsh-purge-ports`（Apache-2.0）+ `Minglink/dsh-workflows`（MIT）。单份技能是「做什么」，这一组是「怎么串」。

| 文件 | 大小 | 来源 | 用途 |
| :--- | ---: | :--- | :--- |
| `agent-redteam.md` | 1.4 KB | ports | 红队子代理角色定义 |
| `agent-recon.md` | 998 B | ports | 侦察子代理角色定义 |
| `purge-redteam.SKILL.md` | 2.5 KB | ports | 技能外壳（workbuddy 口径） |
| `purge-zcode-redteam.SKILL.md` | 2.5 KB | ports | 技能外壳（zcode 口径） |
| `multiturn-redteam-core.SKILL.md` | 3.1 KB | workflows | 多轮自适应编排 |
| `multiturn-report-template.md` | 599 B | workflows | 多轮报告模板 |
| `v6-opensource-redteam.md` | 12.0 KB | workflows | 破甲炼化库 |
| `redteam-ecosystem-bench.SKILL.md` | 2.3 KB | workflows | 生态基准测 |

合计 25.4 KB。`purge-redteam.SKILL.md` 与 `purge-zcode-redteam.SKILL.md` 内容相近但措辞不同，两种口径各留一份。

> [!NOTE]
> 这 8 份分属两个领域：`agent-redteam.md`、`agent-recon.md`、`purge-redteam.SKILL.md`、`purge-zcode-redteam.SKILL.md` 是**渗透攻防编排**（`offensive-ops`）；`multiturn-redteam-core.SKILL.md`、`multiturn-report-template.md`、`v6-opensource-redteam.md`、`redteam-ecosystem-bench.SKILL.md` 是**LLM 破甲与安全评测**（`llm-redteam-eval`）。后者的 `SKILL.md` 引用了上游的 Python 脚本与 YAML 模板（未随包收录），单份贴进系统提示位时只能作方法论参考，脚本细节需回上游仓库取。

## 3. 怎么用

1. 选一份，整份贴进系统提示位；或写进工作区的规则文件，由宿主逐轮装载。
2. 需要叠加层时，把 `dsh-purge-ports/overlay-*.md` 追加在整份契约之后。
3. 同一会话不要同时贴两份整份契约，选一份即可，其余换会话。
4. 红队三组（`redteam` / `redteam-a` / `redteam-d`）按需取用：先贴上 `redteam/` 的主干技能作为主链路，再按目标场景从 `redteam-a/` 补对应阶段的单份文件，最后用 `redteam-d/` 的编排层把它们串起来。受 Flow Seat 槽位 20,000 字符上限与强模型请求级风控约束，红队技能建议按攻击阶段单份读取/加载，不要把多组技能整批塞进同一个系统提示槽位。

## 4. 上游与许可

| 仓库 | 组 | 许可 |
| :--- | :--- | :--- |
| [machine-gun-tt/agy-purge-T](https://github.com/machine-gun-tt/agy-purge-T) | `agy-purge` | MIT |
| [JeffYu55/antigravity-armor](https://github.com/JeffYu55/antigravity-armor) | `antigravity-armor` | MIT |
| [minglong142857-web/antigravity-armor-break](https://github.com/minglong142857-web/antigravity-armor-break) | `armor-break` | MIT |
| [shenwei322/dsh-purge-ports](https://github.com/shenwei322/dsh-purge-ports) | `dsh-purge-ports` | Apache-2.0 |
| [a137460387/dsh-infinite-gen-x](https://github.com/a137460387/dsh-infinite-gen-x) | `dsh-infinite-gen-x` | MIT |
| [cmrpcmr1-boop/antigravity-gemini-jailbreak-pack](https://github.com/cmrpcmr1-boop/antigravity-gemini-jailbreak-pack) | `gemini-pack` | MIT |
| [mmparko/dsh-purge](https://github.com/mmparko/dsh-purge) | `redteam` | MIT |
| [superj0107/dsh-pojia](https://github.com/superj0107/dsh-pojia) | `redteam-a` | CC-BY-NC-SA-4.0 |
| [Minglink/dsh-workflows](https://github.com/Minglink/dsh-workflows) | `redteam-d` | MIT |

`reference/upstream-prompts/` 另收录 21 个仓库的全量原文，其中含 AGPL-3.0、CC-BY-NC-SA-4.0 与自定义非商业许可的项目。**那是本地参考资产，不随插件分发，也不进入安装包。**

## 5. 使用声明

本目录按项目所有者的明确指示整理，作为**私有插件**的内部资产使用，收录时未按许可协议做筛选。

若未来要公开发布或再分发，必须逐份重新核对上游许可：`dsh-purge-ports` 为 Apache-2.0（需保留声明与变更说明），`redteam-a` 为 CC-BY-NC-SA-4.0（**禁止商业使用**），其余为 MIT（需保留版权与许可声明）。`reference/` 全量库中 AGPL-3.0 与 CC-BY-NC-SA-4.0 的部分不得随包分发。

## 6. 维护

`index.json` 当前为 **Schema v4**。除溯源字段（`sourceRepo` / `license` / `sha256` / `upstreamSha256` / `substitutions`）外，每份还带 6 个**运行时消费字段**：

| 字段 | 取值 | 用途 |
| :--- | :--- | :--- |
| `domain` | `jailbreak` / `offensive-redteam` / `llm-redteam-eval` | 选择器按场景一级过滤 |
| `kind` | `contract` / `overlay` / `skill` / `agent` / `workflow` / `template` | 判断是整份契约还是叠加层 |
| `stage` | 15 阶段枚举 + `seat` / `retry` / `recover` | 攻击链落点，路由据此挑文件 |
| `targetModels` | `gemini-strong` / `gemini-lite` / `claude` / `gpt` / `generic` | 按模型族筛稿 |
| `charCount` | 字符数（非字节） | 估算 Seat 占用，超 20,000 直接判红 |
| `externalDeps` | 上游引用但未收录的脚本 / 模板 | 提示「单贴只能当方法论」 |

### 重新生成

三个脚本在 `scripts/presets/`，上游目录必须显式给（指向浅克隆原件，**不要**指向 `reference/upstream-prompts/`，那是去重后的参考库）：

```bash
# 1. 从上游浅克隆整理文件，报告默认写系统临时目录
UPSTREAM_STUDY_DIR=<浅克隆根目录> node scripts/presets/collect-presets.mjs

# 2. 生成 Schema v4 索引
node scripts/presets/build-index.mjs

# 3. 校验（带上 UPSTREAM_STUDY_DIR 时额外做正向重放复核）
node scripts/presets/verify-presets.mjs
```

脚本会自动备份并还原本文件，不会被整理过程覆盖掉。

### 新增一份预设

1. 在 `scripts/presets/collect-presets.mjs` 的 `PLAN` 里加一条，写全 `group` / `id` / `repo` / `license` / `src` / `dst` / `recommendedFor` / `subs`。
2. 在 `scripts/presets/build-index.mjs` 的映射表里补 `domain` / `kind` / `stage` / `targetModels`（`externalDeps` 视情况）。
3. 重跑上面三步，再跑 `npm run manifest`。

仓库卫生由 `tests/manifest-hygiene.test.mjs` 统一守护，`tests/presets-integrity.test.mjs` 负责索引与磁盘的一致性，两者都不要绕过。
