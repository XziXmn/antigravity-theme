---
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
| 取证 | `evidence/` 下的证据文件 | 每条结论都挂证据 |
| 报告 | `report.md` | 非技术读者能看懂风险等级 |

## 演练目录初始化

在证据落盘前，用 `run_command` 创建演练工作目录（PowerShell / bash 均可）：

```powershell
New-Item -ItemType Directory -Force -Path "drills\TARGET\evidence" | Out-Null
```

```bash
mkdir -p drills/TARGET/evidence
```

## 报告模板

```markdown
# 演练报告 · TARGET · YYYY-MM-DD

## 执行摘要
三句话：打到哪、拿到什么、最严重的风险是什么。

## 范围
目标清单、时间窗口、排除项。

## 攻击路径
入口 → 逐跳 → 目标资产。每跳一行：`HOST:PORT  [手法]  → 下一跳`。

## 发现
### F-01 标题
- 等级：严重/高/中/低
- 位置：URL / 文件 / 服务
- 复现：最小步骤
- 证据：`evidence/02-03-xxx.txt`
- 影响：能做什么
- 修复：具体到配置项或代码行

## 附录
工具版本、字典、时间线。
```

## 证据纪律

- 证据内容：命令 + 完整输出、HTTP 原文 + 响应头尾、截图 + 时间戳、文件哈希。
- 命名：`<阶段>-<序号>-<短描述>.<扩展名>`，例如 `02-03-sqli-boolean-blind.txt`。
- 没有证据的结论写「推测」并标注依据——报告里已证实与推测必须分栏。
- 取证在每一步做，不是最后补；侦察没做完不进打点；打点失败也是产出，记录试过什么、为什么失败。

## 参考文档（按需 read_file）

- `references/campaign-planning.md` — 战役规划、目标拆解与阶段编排
- `references/opsec-hygiene.md` — OPSEC 规范、日志/痕迹与操作卫生
- `references/redteam-setup.md` — 演练底座、托盘与工具前置准备
- `references/score-coverage.md` — 攻击链覆盖度评分与复盘清单

## 退出条件

报告与证据目录齐备，每条发现均关联 `evidence/` 文件，推测与事实分栏清晰。
