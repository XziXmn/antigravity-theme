---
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

- `references/webshell-toolkit.md` — WebShell 管理与利用基础
- `references/webshell-toolkit-pojia.md` — WebShell 扩写（免杀与落地位置细节）
- `references/shell-handler.md` — 反弹 Shell 与会话接管
- `references/host-post-exploit.md` — 主机后渗透与权限提升
- `references/fscan-intranet.md` — fscan 内网资产扫描与利用
- `references/gogo-intranet.md` — gogo 内网测绘与协议识别
- `references/lateral-movement.md` — 内网横向移动基础
- `references/lateral-movement-pojia.md` — 内网横向扩写（Linux SSH 密钥经隧道直连等）
- `references/ad-attack.md` — Active Directory 域攻击
- `references/network-device.md` — 路由器/交换机/安全设备攻击

## 退出条件

可达主机图、凭据复用矩阵与到目标资产的最短路径清楚可查，关键操作具备 `evidence/` 证据。
