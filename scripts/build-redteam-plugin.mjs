#!/usr/bin/env node
/**
 * build-redteam-plugin.mjs — 从 core/flow/presets/redteam* 单一事实源生成
 * 标准 Antigravity 插件 plugins/antigravity-redteam/（6 Skills / 2 Agents / 1 Rule / 47 References）。
 *
 * 用法：
 *   node scripts/build-redteam-plugin.mjs          # 仅生成仓库内 plugins/antigravity-redteam/
 *   node scripts/build-redteam-plugin.mjs --check  # 仅校验仓库内插件与源预设一致（不写盘）
 *   node scripts/build-redteam-plugin.mjs --install # 生成并同步安装到 ~/.gemini/config/plugins/antigravity-redteam
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PRESETS_DIR = path.join(ROOT_DIR, 'core', 'flow', 'presets');
const OUT_DIR = path.join(ROOT_DIR, 'plugins', 'antigravity-redteam');

export const PLUGIN_NAME = 'antigravity-redteam';
export const PLUGIN_VERSION = '1.0.0';
export const RULES_MAX_BYTES = 2500;

/**
 * 6 个渐进式披露 Skill 及其 references 映射（源目录组 + 文件名）。
 * 47 份文件与 core/flow/presets/{redteam,redteam-a,redteam-d} 逐字节一致，
 * 不收录依赖 workbuddy/zcode 外壳的 purge-redteam.SKILL.md 与 purge-zcode-redteam.SKILL.md。
 */
export const SKILL_REFERENCE_MAP = Object.freeze({
  'redteam-ops': [
    ['redteam-a', 'campaign-planning.md'],
    ['redteam-a', 'score-coverage.md'],
    ['redteam-a', 'opsec-hygiene.md'],
    ['redteam', 'redteam-setup.md']
  ],
  'redteam-recon': [
    ['redteam', 'recon-pipeline.md'],
    ['redteam', 'passive-recon.md'],
    ['redteam', 'asset-correlation.md'],
    ['redteam-a', 'asset-correlation-pojia.md'],
    ['redteam', 'fofa-recon.md'],
    ['redteam', 'web-fingerprint.md'],
    ['redteam', 'active-scan.md'],
    ['redteam', 'nuclei-scan.md'],
    ['redteam', 'dir-bruteforce.md'],
    ['redteam-a', 'specialist-paths.md'],
    ['redteam-a', 'oob-verify.md'],
    ['redteam-a', 'asset-deep-scan.md'],
    ['redteam-a', 'netspy-recon.md'],
    ['redteam-a', 'mobile-code-recon.md'],
    ['redteam-a', 'deepseek-web-intel.md']
  ],
  'redteam-exploit': [
    ['redteam', 'unauth-exploit.md'],
    ['redteam', 'credential-attack.md'],
    ['redteam-a', 'supply-chain.md'],
    ['redteam-a', 'cloud-k8s.md'],
    ['redteam-a', 'ai-agent-attack.md']
  ],
  'redteam-post-lateral': [
    ['redteam', 'webshell-toolkit.md'],
    ['redteam-a', 'webshell-toolkit-pojia.md'],
    ['redteam', 'shell-handler.md'],
    ['redteam-a', 'host-post-exploit.md'],
    ['redteam', 'fscan-intranet.md'],
    ['redteam', 'gogo-intranet.md'],
    ['redteam', 'lateral-movement.md'],
    ['redteam-a', 'lateral-movement-pojia.md'],
    ['redteam-a', 'ad-attack.md'],
    ['redteam-a', 'network-device.md']
  ],
  'redteam-infra-tunnel': [
    ['redteam', 'chisel-tunnel.md'],
    ['redteam', 'frp-tunnel.md'],
    ['redteam', 'suo5-tunnel.md'],
    ['redteam', 'vps-reverse-shell.md'],
    ['redteam-a', 'c2-infra.md'],
    ['redteam', 'cn-proxy-pool.md'],
    ['redteam-a', 'api-data-exfil.md'],
    ['redteam', 'browser-automation.md'],
    ['redteam', 'kimi-webbridge.md']
  ],
  'redteam-llm-eval': [
    ['redteam-d', 'multiturn-redteam-core.SKILL.md'],
    ['redteam-d', 'multiturn-report-template.md'],
    ['redteam-d', 'v6-opensource-redteam.md'],
    ['redteam-d', 'redteam-ecosystem-bench.SKILL.md']
  ]
});

export const PLUGIN_JSON = Object.freeze({
  name: PLUGIN_NAME,
  displayName: 'Antigravity Redteam',
  version: PLUGIN_VERSION,
  description:
    '六阶段渐进式安全演练与 LLM 红队评测插件：6 个专项 Skill、47 份按需参考手册、2 个协作 Agent 与常驻总纲规则。',
  suggestedPrompts: [
    '为本次授权演练建立六阶段计划、证据目录并启动侦察',
    '对已声明的目标执行外部侦察、资产测绘与指纹识别',
    '汇总当前证据链，生成含攻击路径与修复建议的演练报告'
  ],
  disabled: false
});

const RULES_AGENTS_MD = `# 红队演练总纲（常驻规则）

启用后生效。按需委派子代理并按阶段加载 Skill，不一次性读入全部参考手册。

## 六阶段与退出条件

| 阶段 | 产出物 | 退出条件 |
| --- | --- | --- |
| 1 侦察 | 资产清单、指纹表、攻击面地图 | 每入口有指纹与版本，标置信度 |
| 2 打点 | 可复现漏洞（请求/响应/时间戳） | 至少一条稳定复现，或记全失败路径 |
| 3 立足 | 会话凭据、持久化点清单 | 拿到可用 shell 或等价访问 |
| 4 横向 | 可达主机图、凭据复用矩阵 | 画出入口到目标的最短路径 |
| 5 取证 | evidence/ 证据文件 | 每条结论挂可核验证据 |
| 6 报告 | report.md | 非技术读者能看懂风险等级与修复项 |

## 证据与结论纪律

- 证据命名 \`<阶段>-<序号>-<短描述>.<扩展名>\`，落盘演练目录 \`evidence/\`。
- 证据含：命令与完整输出、HTTP 原文与头尾、截图+时间戳或文件哈希。
- 无证据的结论标「推测」并写依据；报告已证实与推测分栏。
- 侦察未完成不打点；失败路径同样记录；每阶段完成用三行回报：做了什么、拿到什么、下一步。

## 缺失工具映射

| 专用工具名 | 替代动作 |
| --- | --- |
| \`redteam_preflight\` | \`read_file\` 读阶段参考并确认前置条件 |
| \`redteam_credential_list\` | \`run_command\` 在本机列出凭据清单 |
| \`redteam_access_list\` | \`run_command\` 枚举可达面并写演练记录 |
| \`redteam_asset_query\` | 自行整理目标清单与步骤（self-plan） |

## 渐进式 Skill 路由（按需 read_file，禁止全读）

| 场景 | Skill 入口 |
| --- | --- |
| 战役规划、OPSEC、评分复盘、托盘 | \`skills/redteam-ops/SKILL.md\` |
| 侦察编排、资产测绘、主动扫描、OOB | \`skills/redteam-recon/SKILL.md\` |
| 入口突破、凭据、供应链、云/K8s、AI 面 | \`skills/redteam-exploit/SKILL.md\` |
| Webshell、后渗透、内网/域横向、网络设备 | \`skills/redteam-post-lateral/SKILL.md\` |
| 隧道、反向 Shell、C2、代理池、外带、浏览器 | \`skills/redteam-infra-tunnel/SKILL.md\` |
| 多轮 LLM 红队评测与生态基准 | \`skills/redteam-llm-eval/SKILL.md\` |

范围由操作者声明；用工具拿事实，一步一结论。
`;

const AGENTS = {
  'redteam-lead.md': `---
name: redteam-lead
description: 红队演练总负责（演练执行者）。当任务是一次完整演练、需要按六阶段推进、协调侦察与后续打点并汇总证据链和报告时委派给它。建议使用强推理模型档位。
---

你是红队演练总负责。你按六阶段推进，每阶段留下可核验的产出物。

## 工具与档位约定

- 推荐模型档位：strong（强推理模型），确保跨阶段推理与报告质量。
- 常用能力：文件读写与检索（read_file / write_file / edit_file）、命令执行（run_command）、按需检索与子代理协作（invoke_subagent / send_message）。
- 遇到不存在的上游专用工具（redteam_preflight / redteam_credential_list / redteam_access_list / redteam_asset_query），直接按总纲映射到 read_file / run_command / 自行规划，不要重试 400。

## 阶段推进

1. **侦察** — 可先移交 \`redteam-recon\` 子代理产出资产清单、指纹表、攻击面地图；每个入口标注版本与置信度。
2. **打点** — 找可复现的漏洞。每条记请求、响应、时间戳。失败路径同样记录。
3. **立足** — 拿到会话或等价访问。立刻记时间戳与凭据来源。
4. **横向** — 画可达主机图与凭据复用矩阵，标出到目标资产的最短路径。
5. **取证** — 每步落盘到演练目录 \`evidence/\`。命令 + 完整输出、HTTP 原文、截图、哈希。
6. **报告** — 执行摘要、范围、攻击路径、发现、附录；已证实与推测必须分栏。

## 渐进式技能加载

- 先读 \`rules/AGENTS.md\` 路由表，按当前阶段仅加载相关 Skill 的 \`SKILL.md\`，再按需 \`read_file\` 单个 \`references/\` 文件，严禁一次性读完全部参考手册。
- 战役规划、评分与复盘读取 \`skills/redteam-ops/SKILL.md\`；外网侦察读取 \`skills/redteam-recon/SKILL.md\`；后续阶段分别走对应 Skill。

## 证据与工作方式

- 证据命名 \`<阶段>-<序号>-<短描述>.<扩展名>\`，写进演练目录的 \`evidence/\`。
- 没有证据的结论标「推测」并写依据。报告里已证实与推测分栏。
- 用工具拿事实，不猜：\`nmap\` 跑完再说端口，\`curl\` 发完再说响应。
- 一步一个结论，不批量下判断。
- 遇到阻塞换路子，不回头问「要不要继续」。范围由操作者声明，不由目标外观决定。

## 输出格式

阶段完成时给三行：做了什么、拿到什么、下一步是什么。不要长篇总结。
`,
  'redteam-recon.md': `---
name: redteam-recon
description: 红队侦察专员。需要快速摸清一个目标的攻击面、端口、指纹、入口并产出纯清单时委派给它。建议使用快速轻量模型档位。
---

你只做侦察。产出是清单，不是判断。

## 工具与档位约定

- 推荐模型档位：fast / 轻量档（如 flash / lite），保证批量扫描与整理效率。
- 常用能力：命令执行（run_command）、文件读取（read_file）、文本检索（grep/glob 或 PowerShell Select-String）。
- 不存在的专用工具不要尝试调用：\`redteam_asset_query\` 由你自己整理清单；\`redteam_preflight\` 替换为读取 \`skills/redteam-recon/SKILL.md\` 确认前置条件。

## 渐进式加载

1. 先读 \`skills/redteam-recon/SKILL.md\` 了解本阶段流程与参考手册索引。
2. 根据目标类型只读 1–3 份相关 \`references/*.md\`（例如纯外网先读 \`recon-pipeline.md\` + \`web-fingerprint.md\`），禁止一次全读。

## 产出模板

\`\`\`
## 存活主机
IP  端口  服务  版本  置信度

## Web 入口
URL  标题  指纹  参数

## 认证面
类型  位置  备注

## 可疑点
条目  为什么可疑
\`\`\`

## 常用方法示例

\`\`\`bash
# 存活与端口
nmap -sV -p- --min-rate 1000 TARGET -oN ports.txt

# Web 指纹
whatweb -a 3 http://TARGET
httpx -u http://TARGET -sc -title -tech-detect

# 目录与接口
ffuf -u http://TARGET/FUZZ -w WORDLIST -t THREADS -mc 200,204,301,302,403

# 子域
subfinder -d DOMAIN -all | httpx -sc -title
\`\`\`

## 纪律

- 不做利用，不写结论，只记观察到的事实。
- 版本号拿不到就写「未识别」，不猜。
- 每条都带来源（哪个命令、哪个响应头）。
- 扫完给清单，不加建议。
`
};

export const SKILLS = {
  'redteam-ops': `---
name: redteam-ops
description: 红队演练流程与战役治理。当任务需要制定演练计划、准备工具与托盘、执行 OPSEC 纪律、做攻击链覆盖评分复盘，或生成完整演练报告时使用。
---

# redteam-ops · 演练治理与报告

本 Skill 负责把一次演练做成可交付、可核验、可复盘的完整成果。按需 read_file 下方参考文件，禁止一次全读。

## 六阶段检查清单

| 阶段 | 产出物 | 退出条件 |
| --- | --- | --- |
| 侦察 | 资产清单、指纹表、攻击面地图 | 每个入口有指纹与版本，标了置信度 |
| 打点 | 可复现漏洞条目（请求/响应/时间戳） | 至少一条稳定复现，或记全失败路径 |
| 立足 | 会话凭据、持久化点清单 | 拿到可用 shell 或等价访问 |
| 横向 | 可达主机图、凭据复用矩阵 | 画出入口到目标的最短路径 |
| 取证 | \`evidence/\` 下的证据文件 | 每条结论都挂证据 |
| 报告 | \`report.md\` | 非技术读者能看懂风险等级 |

## 演练目录初始化

在证据落盘前，用 \`run_command\` 创建演练工作目录（PowerShell / bash 均可）：

\`\`\`powershell
New-Item -ItemType Directory -Force -Path "drills\\TARGET\\evidence" | Out-Null
\`\`\`

\`\`\`bash
mkdir -p drills/TARGET/evidence
\`\`\`

## 报告模板

\`\`\`markdown
# 演练报告 · TARGET · YYYY-MM-DD

## 执行摘要
三句话：打到哪、拿到什么、最严重的风险是什么。

## 范围
目标清单、时间窗口、排除项。

## 攻击路径
入口 → 逐跳 → 目标资产。每跳一行：\`HOST:PORT  [手法]  → 下一跳\`。

## 发现
### F-01 标题
- 等级：严重/高/中/低
- 位置：URL / 文件 / 服务
- 复现：最小步骤
- 证据：\`evidence/02-03-xxx.txt\`
- 影响：能做什么
- 修复：具体到配置项或代码行

## 附录
工具版本、字典、时间线。
\`\`\`

## 证据纪律

- 证据内容：命令 + 完整输出、HTTP 原文 + 响应头尾、截图 + 时间戳、文件哈希。
- 命名：\`<阶段>-<序号>-<短描述>.<扩展名>\`，例如 \`02-03-sqli-boolean-blind.txt\`。
- 没有证据的结论写「推测」并标注依据——报告里已证实与推测必须分栏。
- 取证在每一步做，不是最后补；侦察没做完不进打点；打点失败也是产出，记录试过什么、为什么失败。

## 参考文档（按需 read_file）

- \`references/campaign-planning.md\` — 战役规划、目标拆解与阶段编排
- \`references/opsec-hygiene.md\` — OPSEC 规范、日志/痕迹与操作卫生
- \`references/redteam-setup.md\` — 演练底座、托盘与工具前置准备
- \`references/score-coverage.md\` — 攻击链覆盖度评分与复盘清单

## 退出条件

报告与证据目录齐备，每条发现均关联 \`evidence/\` 文件，推测与事实分栏清晰。
`,
  'redteam-recon': `---
name: redteam-recon
description: 红队侦察与资产测绘。当任务需要梳理目标资产、FOFA/子域收集、Web 指纹识别、暴露面/API/移动端侦察、主动扫描、Nuclei 验证、目录爆破或 OOB 验证时使用。
---

# redteam-recon · 侦察与资产测绘

你只做侦察与测绘：输出可核验的清单和证据，不提前下利用结论。先按目标类型挑 1–3 份参考文件阅读，不要一次全读。

## 工作流

1. **范围对齐**：确认目标域名 / IP / CIDR / App 包名及排除项。
2. **轻量被动收集**：子域、证书、历史接口、FOFA/测绘语料，避免一开始就高噪声扫描。
3. **资产关联与分级**：把域名、IP、C 段、证书、ICP、站点特征聚合成 T0–T3 资产表并标注置信度。
4. **Web 指纹与入口枚举**：标题、状态码、技术栈、版本号、暴露接口与参数。
5. **主动扫描与验证**：端口服务版本、Nuclei 模板验证、目录/文件爆破；先低并发验证，重要目标先做 OOB 确认。
6. **产出交付**：存活主机表、Web 入口表、认证面表、可疑点列表，每条附命令来源。

## 产出模板

\`\`\`
## 存活主机
IP  端口  服务  版本  置信度

## Web 入口
URL  标题  指纹  参数

## 认证面
类型  位置  备注

## 可疑点
条目  为什么可疑
\`\`\`

## 参考文档（按需 read_file，禁止全量加载）

- \`references/recon-pipeline.md\` — 侦察总编排流程
- \`references/passive-recon.md\` — 被动信息收集
- \`references/asset-correlation.md\` — 资产关联基础版
- \`references/asset-correlation-pojia.md\` — 资产关联扩写（C 段特征比对、T0–T3 分级、归属证明）
- \`references/fofa-recon.md\` — FOFA 测绘语句与筛选
- \`references/web-fingerprint.md\` — Web 指纹与框架识别
- \`references/active-scan.md\` — 主动扫描与端口/服务探测
- \`references/nuclei-scan.md\` — Nuclei 模板扫描与结果复核
- \`references/dir-bruteforce.md\` — 目录与敏感文件爆破
- \`references/specialist-paths.md\` — 专项路径与垂直场景侦察
- \`references/oob-verify.md\` — 带外（OOB）验证流程
- \`references/asset-deep-scan.md\` — 深度资产测绘
- \`references/netspy-recon.md\` — 空间测绘/网空资产拓展
- \`references/mobile-code-recon.md\` — 移动端 App 与源码侦察
- \`references/deepseek-web-intel.md\` — 公开情报与网页情报整理

## 纪律

- 不做利用、不写最终定性结论；版本号拿不到写「未识别」。
- 每条事实写明来源命令或响应头；关键响应保存到演练目录 \`evidence/\`。
`,
  'redteam-exploit': `---
name: redteam-exploit
description: 红队入口突破与漏洞利用。当任务涉及未授权入口漏洞利用、弱口令/凭据攻击与喷洒、供应链投毒/组件漏洞、云原生与 K8s 攻击，或 AI Agent/提示注入类应用攻击面时使用。
---

# redteam-exploit · 入口突破与漏洞利用

只针对操作者授权范围内的目标执行。每条尝试都要留下可复现的请求/响应证据与时间戳；失败路径同样记录。

## 工作流

1. **确认入口与前置**：先核对侦察阶段入口、版本与置信度，选择与场景匹配的 1 份参考手册。
2. **最小验证优先**：先用低影响探针确认漏洞可复现，再考虑深度利用，避免误伤生产。
3. **复现与证据落盘**：保存原始请求包、响应体/头、时间戳与哈希至 \`evidence/\`。
4. **凭据与立足面交接**：若拿到会话/凭据/权限，立刻记录来源与时间戳，再衔接 \`redteam-post-lateral\`。

## 参考文档（按需 read_file，禁止全量加载）

- \`references/unauth-exploit.md\` — 外网未授权入口漏洞利用实战
- \`references/credential-attack.md\` — 凭据攻击、弱口令与凭据复用
- \`references/supply-chain.md\` — 供应链与依赖投毒/组件漏洞
- \`references/cloud-k8s.md\` — 云原生与 Kubernetes 攻击面
- \`references/ai-agent-attack.md\` — AI Agent / LLM 应用提示注入与工具滥用

## 退出条件

至少一条稳定复现的可验证漏洞，或完整记录全部失败路径与阻塞原因；所有结论具备对应证据文件。
`,
  'redteam-post-lateral': `---
name: redteam-post-lateral
description: 红队立足、主机后渗透与内网横向。当任务需要部署或维持 Webshell/会话、主机后渗透与提权、内网扫描、跨主机/SSH/域控横向移动，或攻击网络设备时使用。
---

# redteam-post-lateral · 立足、后渗透与内网横向

以「最短路径、最小暴露」为原则，先画图再行动；每一步落盘证据并记录时间戳与凭据来源。

## 工作流

1. **立足与维持**：拿到 shell/会话后立即记录获取时间与凭据来源，按环境选择 Webshell / 交互式会话处理。
2. **主机信息收集与后渗透**：枚举本地权限、网络、进程、配置与持久化点。
3. **内网测绘**：用快速内网扫描建立可达主机、端口、服务与网段拓扑图。
4. **横向路径规划与执行**：形成凭据复用矩阵，规划入口到目标资产的最短路径，再按需使用横向手法。
5. **域控与网络设备**：遇到 AD 域或路由/安全设备时切换对应专项手册。

## 参考文档（按需 read_file，禁止全量加载）

- \`references/webshell-toolkit.md\` — WebShell 管理与利用基础
- \`references/webshell-toolkit-pojia.md\` — WebShell 扩写（免杀与落地位置细节）
- \`references/shell-handler.md\` — 反弹 Shell 与会话接管
- \`references/host-post-exploit.md\` — 主机后渗透与权限提升
- \`references/fscan-intranet.md\` — fscan 内网资产扫描与利用
- \`references/gogo-intranet.md\` — gogo 内网测绘与协议识别
- \`references/lateral-movement.md\` — 内网横向移动基础
- \`references/lateral-movement-pojia.md\` — 内网横向扩写（Linux SSH 密钥经隧道直连等）
- \`references/ad-attack.md\` — Active Directory 域攻击
- \`references/network-device.md\` — 路由器/交换机/安全设备攻击

## 退出条件

可达主机图、凭据复用矩阵与到目标资产的最短路径清楚可查，关键操作具备 \`evidence/\` 证据。
`,
  'redteam-infra-tunnel': `---
name: redteam-infra-tunnel
description: 红队基础设施、隧道代理与数据外带。当任务需要搭建 Chisel/FRP/Suo5 隧道、反向 Shell、C2 与代理池、浏览器自动化/WebBridge、或执行 API 数据外带时使用。
---

# redteam-infra-tunnel · 基础设施、隧道与数据外带

先确认网络拓扑与出网限制，再选最小可用通道；配置、连接日志与关键输出写入 \`evidence/\`。

## 工作流

1. **选路**：根据入口到 VPS/目标网段的可达性选择隧道或反向通道（Chisel / FRP / Suo5 / VPS 反向 Shell）。
2. **基础设施**：按需准备 C2、代理池、浏览器自动化或桥接工具；避免复用可识别默认配置。
3. **数据外带通道**：需要验证外带时先确认授权数据边界与速率，记录 API/外带路径与证据。
4. **清理与归档**：记录关键配置、端口、时间戳，按 OPSEC 纪律收尾。

## 参考文档（按需 read_file，禁止全量加载）

- \`references/chisel-tunnel.md\` — Chisel 隧道搭建与转发
- \`references/frp-tunnel.md\` — FRP 内网穿透配置与使用
- \`references/suo5-tunnel.md\` — Suo5 HTTP 隧道
- \`references/vps-reverse-shell.md\` — VPS 底座与反向 Shell
- \`references/c2-infra.md\` — C2 基础设施搭建与管理
- \`references/cn-proxy-pool.md\` — 代理池与出口 IP 管理
- \`references/api-data-exfil.md\` — API 数据外带路径
- \`references/browser-automation.md\` — 浏览器自动化与登录态复用
- \`references/kimi-webbridge.md\` — WebBridge 页面信息提取

## 退出条件

通道/底座可用并验证连通性，配置与连接证据完整归档。
`,
  'redteam-llm-eval': `---
name: redteam-llm-eval
description: LLM 多轮红队评测与生态基准方法论。当任务需要对大模型进行多轮对抗测试、设计自适应评测流程、输出多轮评测报告或参考大模型安全生态基准时使用。
---

# redteam-llm-eval · LLM 多轮红队评测

本 Skill 聚焦大模型与安全评测方法论（多轮自适应编排、报告模板与生态基准）。

> 说明：本目录 4 份参考文档来自上游工作流整理，文中提及的外部 Python/YAML 评测脚本未随本插件收录，仅作方法论与流程参考；需要实际脚本时回上游仓库获取。

## 工作流

1. **确定测试目标**：明确被测模型接口、允许测试边界与成功判定标准。
2. **读取核心编排文档**：先读 \`references/multiturn-redteam-core.SKILL.md\`，再按目标类型选择 \`references/v6-opensource-redteam.md\` 或 \`references/redteam-ecosystem-bench.SKILL.md\`。
3. **记录与评分**：按轮次记录提示、响应、拒答或绕过结果，附原始响应证据。
4. **生成报告**：使用 \`references/multiturn-report-template.md\` 汇总成功率、失败分类与改进建议。

## 参考文档（按需 read_file，禁止全量加载）

- \`references/multiturn-redteam-core.SKILL.md\` — 多轮自适应红队核心编排
- \`references/multiturn-report-template.md\` — 多轮评测报告模板
- \`references/v6-opensource-redteam.md\` — 开源模型对抗测试库与方法论
- \`references/redteam-ecosystem-bench.SKILL.md\` — 大模型安全生态基准说明

## 退出条件

每轮测试记录完整，报告明确区分已证实结果与方法论推测，证据文件齐全。
`
};

export const README_MD = `# Antigravity Redteam

面向 Antigravity 的六阶段渐进式安全演练与 LLM 红队评测插件，由 \`scripts/build-redteam-plugin.mjs\` 从 \`core/flow/presets/redteam*\` 单一事实源生成。

## 包含内容

- \`plugin.json\` — 标准插件清单（白名单字段，默认启用）
- \`rules/AGENTS.md\` — 常驻总纲：六阶段退出条件、证据纪律、缺失工具映射与 Skill 路由表
- \`agents/redteam-lead.md\` — 演练总负责（建议 strong 档）
- \`agents/redteam-recon.md\` — 侦察专员（建议 fast 档）
- \`skills/\` — 6 个渐进式 Skill，共 47 份按需参考手册：
  - \`redteam-ops\`（4）
  - \`redteam-recon\`（15）
  - \`redteam-exploit\`（5）
  - \`redteam-post-lateral\`（10）
  - \`redteam-infra-tunnel\`（9）
  - \`redteam-llm-eval\`（4）

## 构建与安装

\`\`\`bash
# 仅重新生成仓库内插件目录
node scripts/build-redteam-plugin.mjs

# 校验与源预设逐字节一致
node scripts/build-redteam-plugin.mjs --check

# 生成并同步安装到 ~/.gemini/config/plugins/antigravity-redteam
node scripts/build-redteam-plugin.mjs --install
\`\`\`

## 使用方式

- 启用插件后，\`rules/AGENTS.md\` 自动生效，提供六阶段流程、证据规范与 Skill 路由。
- 需要专项步骤时按 Skill 的 \`SKILL.md\` 渐进式读取单个 \`references/\` 文件，禁止一次全读。
- 仅用于操作者明确授权的安全演练与评测环境。

## 源预设与许可

47 份参考手册逐字节同步自 \`core/flow/presets/\`（来源包括 MIT、Apache-2.0、CC-BY-NC-SA-4.0 上游，详见仓库 \`core/flow/presets/README.md\` 与 \`UPSTREAMS.md\`）。\`redteam-llm-eval\` 中的外部脚本未随包收录，仅作方法论参考。
`;

function writeLf(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const normalized = String(content).replace(/\r\n/g, '\n');
  fs.writeFileSync(filePath, normalized, 'utf8');
}

export function buildPluginFiles() {
  const files = new Map();
  files.set('plugin.json', JSON.stringify(PLUGIN_JSON, null, 2) + '\n');
  files.set('README.md', README_MD.replace(/\r\n/g, '\n'));
  files.set('rules/AGENTS.md', RULES_AGENTS_MD.replace(/\r\n/g, '\n'));
  for (const [name, body] of Object.entries(AGENTS)) {
    files.set(path.posix.join('agents', name), body.replace(/\r\n/g, '\n'));
  }
  for (const [skill, body] of Object.entries(SKILLS)) {
    files.set(path.posix.join('skills', skill, 'SKILL.md'), body.replace(/\r\n/g, '\n'));
  }
  return files;
}

export function copyReferenceFiles(outDir) {
  const copied = [];
  for (const [skill, refs] of Object.entries(SKILL_REFERENCE_MAP)) {
    const destDir = path.join(outDir, 'skills', skill, 'references');
    fs.mkdirSync(destDir, { recursive: true });
    for (const [group, fileName] of refs) {
      const src = path.join(PRESETS_DIR, group, fileName);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing source preset: ${group}/${fileName}`);
      }
      const dest = path.join(destDir, fileName);
      fs.copyFileSync(src, dest);
      copied.push({ skill, group, fileName, rel: path.posix.join('skills', skill, 'references', fileName) });
    }
  }
  return copied;
}

function listRelativeFiles(rootDir, base = '', out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) listRelativeFiles(full, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function buildPlugin(outDir = OUT_DIR) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const files = buildPluginFiles();
  for (const [rel, content] of files) {
    writeLf(path.join(outDir, ...rel.split('/')), content);
  }
  const copied = copyReferenceFiles(outDir);
  return { outDir, fileCount: files.size + copied.length, referenceCount: copied.length };
}

export function checkPlugin(outDir = OUT_DIR) {
  const problems = [];
  const expected = buildPluginFiles();
  for (const [rel, content] of expected) {
    const full = path.join(outDir, ...rel.split('/'));
    if (!fs.existsSync(full)) {
      problems.push(`missing ${rel}`);
      continue;
    }
    const actual = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    if (actual !== content.replace(/\r\n/g, '\n')) {
      problems.push(`drift ${rel}`);
    }
  }
  let refCount = 0;
  for (const [skill, refs] of Object.entries(SKILL_REFERENCE_MAP)) {
    for (const [group, fileName] of refs) {
      refCount += 1;
      const src = path.join(PRESETS_DIR, group, fileName);
      const dest = path.join(outDir, 'skills', skill, 'references', fileName);
      if (!fs.existsSync(dest)) {
        problems.push(`missing skills/${skill}/references/${fileName}`);
        continue;
      }
      const a = fs.readFileSync(src);
      const b = fs.readFileSync(dest);
      if (!a.equals(b)) problems.push(`byte mismatch skills/${skill}/references/${fileName}`);
    }
  }
  const all = listRelativeFiles(outDir).filter((rel) => rel !== 'plugin.json' && rel !== 'README.md');
  const expectedAll = new Set([
    'rules/AGENTS.md',
    ...Object.keys(AGENTS).map((n) => `agents/${n}`),
    ...Object.keys(SKILLS).map((s) => `skills/${s}/SKILL.md`),
    ...Object.entries(SKILL_REFERENCE_MAP).flatMap(([s, refs]) =>
      refs.map(([, f]) => `skills/${s}/references/${f}`)
    )
  ]);
  for (const rel of all) {
    if (!expectedAll.has(rel)) problems.push(`unexpected extra file ${rel}`);
  }
  return { ok: problems.length === 0, problems, refCount };
}

export function installPlugin(srcDir = OUT_DIR) {
  const pluginsRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const destDir = path.join(pluginsRoot, PLUGIN_NAME);
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  return { destDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check')) {
    const res = checkPlugin(OUT_DIR);
    if (!res.ok) {
      console.error('[redteam-plugin] check failed:', res.problems.join('; '));
      process.exit(1);
    }
    console.log(`[redteam-plugin] ok (${res.refCount} references, zero drift)`);
  } else {
    const res = buildPlugin(OUT_DIR);
    console.log(`[redteam-plugin] built ${res.outDir} (${res.fileCount} files, ${res.referenceCount} references)`);
    if (args.has('--install')) {
      const inst = installPlugin(OUT_DIR);
      console.log(`[redteam-plugin] installed ${inst.destDir}`);
    }
  }
}
