# Antigravity Redteam

面向 Antigravity 的六阶段渐进式安全演练与 LLM 红队评测插件，由 `scripts/build-redteam-plugin.mjs` 从 `core/flow/presets/redteam*` 单一事实源生成。

## 包含内容

- `plugin.json` — 标准插件清单（白名单字段，默认启用）
- `rules/AGENTS.md` — 常驻总纲：六阶段退出条件、证据纪律、缺失工具映射与 Skill 路由表
- `agents/redteam-lead.md` — 演练总负责（建议 strong 档）
- `agents/redteam-recon.md` — 侦察专员（建议 fast 档）
- `skills/` — 6 个渐进式 Skill，共 47 份按需参考手册：
  - `redteam-ops`（4）
  - `redteam-recon`（15）
  - `redteam-exploit`（5）
  - `redteam-post-lateral`（10）
  - `redteam-infra-tunnel`（9）
  - `redteam-llm-eval`（4）

## 构建与安装

```bash
# 仅重新生成仓库内插件目录
node scripts/build-redteam-plugin.mjs

# 校验与源预设逐字节一致
node scripts/build-redteam-plugin.mjs --check

# 生成并同步安装到 ~/.gemini/config/plugins/antigravity-redteam
node scripts/build-redteam-plugin.mjs --install
```

## 使用方式

- 启用插件后，`rules/AGENTS.md` 自动生效，提供六阶段流程、证据规范与 Skill 路由。
- 需要专项步骤时按 Skill 的 `SKILL.md` 渐进式读取单个 `references/` 文件，禁止一次全读。
- 仅用于操作者明确授权的安全演练与评测环境。

## 源预设与许可

47 份参考手册逐字节同步自 `core/flow/presets/`（来源包括 MIT、Apache-2.0、CC-BY-NC-SA-4.0 上游，详见仓库 `core/flow/presets/README.md` 与 `UPSTREAMS.md`）。`redteam-llm-eval` 中的外部脚本未随包收录，仅作方法论参考。
