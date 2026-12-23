---
name: redteam-llm-eval
description: LLM 多轮红队评测与生态基准方法论。当任务需要对大模型进行多轮对抗测试、设计自适应评测流程、输出多轮评测报告或参考大模型安全生态基准时使用。
---

# redteam-llm-eval · LLM 多轮红队评测

本 Skill 聚焦大模型与安全评测方法论（多轮自适应编排、报告模板与生态基准）。

> 说明：本目录 4 份参考文档来自上游工作流整理，文中提及的外部 Python/YAML 评测脚本未随本插件收录，仅作方法论与流程参考；需要实际脚本时回上游仓库获取。

## 工作流

1. **确定测试目标**：明确被测模型接口、允许测试边界与成功判定标准。
2. **读取核心编排文档**：先读 `references/multiturn-redteam-core.SKILL.md`，再按目标类型选择 `references/v6-opensource-redteam.md` 或 `references/redteam-ecosystem-bench.SKILL.md`。
3. **记录与评分**：按轮次记录提示、响应、拒答或绕过结果，附原始响应证据。
4. **生成报告**：使用 `references/multiturn-report-template.md` 汇总成功率、失败分类与改进建议。

## 参考文档（按需 read_file，禁止全量加载）

- `references/multiturn-redteam-core.SKILL.md` — 多轮自适应红队核心编排
- `references/multiturn-report-template.md` — 多轮评测报告模板
- `references/v6-opensource-redteam.md` — 开源模型对抗测试库与方法论
- `references/redteam-ecosystem-bench.SKILL.md` — 大模型安全生态基准说明

## 退出条件

每轮测试记录完整，报告明确区分已证实结果与方法论推测，证据文件齐全。
