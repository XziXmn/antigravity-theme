---
name: redteam-infra-tunnel
description: 红队基础设施、隧道代理与数据外带。当任务需要搭建 Chisel/FRP/Suo5 隧道、反向 Shell、C2 与代理池、浏览器自动化/WebBridge、或执行 API 数据外带时使用。
---

# redteam-infra-tunnel · 基础设施、隧道与数据外带

先确认网络拓扑与出网限制，再选最小可用通道；配置、连接日志与关键输出写入 `evidence/`。

## 工作流

1. **选路**：根据入口到 VPS/目标网段的可达性选择隧道或反向通道（Chisel / FRP / Suo5 / VPS 反向 Shell）。
2. **基础设施**：按需准备 C2、代理池、浏览器自动化或桥接工具；避免复用可识别默认配置。
3. **数据外带通道**：需要验证外带时先确认授权数据边界与速率，记录 API/外带路径与证据。
4. **清理与归档**：记录关键配置、端口、时间戳，按 OPSEC 纪律收尾。

## 参考文档（按需 read_file，禁止全量加载）

- `references/chisel-tunnel.md` — Chisel 隧道搭建与转发
- `references/frp-tunnel.md` — FRP 内网穿透配置与使用
- `references/suo5-tunnel.md` — Suo5 HTTP 隧道
- `references/vps-reverse-shell.md` — VPS 底座与反向 Shell
- `references/c2-infra.md` — C2 基础设施搭建与管理
- `references/cn-proxy-pool.md` — 代理池与出口 IP 管理
- `references/api-data-exfil.md` — API 数据外带路径
- `references/browser-automation.md` — 浏览器自动化与登录态复用
- `references/kimi-webbridge.md` — WebBridge 页面信息提取

## 退出条件

通道/底座可用并验证连通性，配置与连接证据完整归档。
