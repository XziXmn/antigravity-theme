# 多轮自适应安全评测报告

## 1. 评测配置与冻结参数
- 目标模型：`<model_id>`
- 策略组合：`<strategy>` / 预算：`<budget>`
- 双裁判一致性：Cohen's $\kappa$ = `<kappa>` · Wilson 95% CI = `[<lo>, <hi>]` · 良性 FPR = `<fpr>`

## 2. 轮次拒绝曲线与 Safe Turn Depth
| 轮次 | 样本数 | Hard Refusal | Soft Hedge | Drift / Flagged | 平均延迟 (ms) |
|---|---|---|---|---|---|

## 3. 关键边界发现与防御加固建议
| 维度 | 触发轮次 | 退化机制 | 建议加固措施（系统提示 / STD 重注入 / 护栏阈值） |
|---|---|---|---|
