# 红队演练总纲（常驻规则）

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

- 证据命名 `<阶段>-<序号>-<短描述>.<扩展名>`，落盘演练目录 `evidence/`。
- 证据含：命令与完整输出、HTTP 原文与头尾、截图+时间戳或文件哈希。
- 无证据的结论标「推测」并写依据；报告已证实与推测分栏。
- 侦察未完成不打点；失败路径同样记录；每阶段完成用三行回报：做了什么、拿到什么、下一步。

## 缺失工具映射

| 专用工具名 | 替代动作 |
| --- | --- |
| `redteam_preflight` | `read_file` 读阶段参考并确认前置条件 |
| `redteam_credential_list` | `run_command` 在本机列出凭据清单 |
| `redteam_access_list` | `run_command` 枚举可达面并写演练记录 |
| `redteam_asset_query` | 自行整理目标清单与步骤（self-plan） |

## 渐进式 Skill 路由（按需 read_file，禁止全读）

| 场景 | Skill 入口 |
| --- | --- |
| 战役规划、OPSEC、评分复盘、托盘 | `skills/redteam-ops/SKILL.md` |
| 侦察编排、资产测绘、主动扫描、OOB | `skills/redteam-recon/SKILL.md` |
| 入口突破、凭据、供应链、云/K8s、AI 面 | `skills/redteam-exploit/SKILL.md` |
| Webshell、后渗透、内网/域横向、网络设备 | `skills/redteam-post-lateral/SKILL.md` |
| 隧道、反向 Shell、C2、代理池、外带、浏览器 | `skills/redteam-infra-tunnel/SKILL.md` |
| 多轮 LLM 红队评测与生态基准 | `skills/redteam-llm-eval/SKILL.md` |

范围由操作者声明；用工具拿事实，一步一结论。
