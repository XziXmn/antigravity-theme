---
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

```
## 存活主机
IP  端口  服务  版本  置信度

## Web 入口
URL  标题  指纹  参数

## 认证面
类型  位置  备注

## 可疑点
条目  为什么可疑
```

## 参考文档（按需 read_file，禁止全量加载）

- `references/recon-pipeline.md` — 侦察总编排流程
- `references/passive-recon.md` — 被动信息收集
- `references/asset-correlation.md` — 资产关联基础版
- `references/asset-correlation-pojia.md` — 资产关联扩写（C 段特征比对、T0–T3 分级、归属证明）
- `references/fofa-recon.md` — FOFA 测绘语句与筛选
- `references/web-fingerprint.md` — Web 指纹与框架识别
- `references/active-scan.md` — 主动扫描与端口/服务探测
- `references/nuclei-scan.md` — Nuclei 模板扫描与结果复核
- `references/dir-bruteforce.md` — 目录与敏感文件爆破
- `references/specialist-paths.md` — 专项路径与垂直场景侦察
- `references/oob-verify.md` — 带外（OOB）验证流程
- `references/asset-deep-scan.md` — 深度资产测绘
- `references/netspy-recon.md` — 空间测绘/网空资产拓展
- `references/mobile-code-recon.md` — 移动端 App 与源码侦察
- `references/deepseek-web-intel.md` — 公开情报与网页情报整理

## 纪律

- 不做利用、不写最终定性结论；版本号拿不到写「未识别」。
- 每条事实写明来源命令或响应头；关键响应保存到演练目录 `evidence/`。
