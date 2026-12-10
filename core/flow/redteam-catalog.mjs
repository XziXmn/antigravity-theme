/**
 * 红队阶段目录（渐进式披露）
 *
 * 会话切到红队模式时，宿主只需要一张「阶段 → 文件路径」的路由表，让它知道
 * 该去哪个文件里读细节。真正的操作手册留在 `presets/` 里躺着，按需 `read_file`
 * 才进上下文。这样红队会话的首响不会因为塞了 49 份文档而爆掉窗口。
 *
 * 本模块只产出路径与降级提示，绝不拼装任何具体攻击命令。
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 目录表字符上限。超过这个长度就不再是「路由表」而是「教科书」了。 */
export const MAX_REDTEAM_CATALOG_CHARS = 2000;

/** 默认渲染预算。留 100 字符余量给包装标签。 */
const DEFAULT_MAX_CHARS = 1900;

/**
 * 宿主里不存在的 4 个红队专用工具。
 *
 * 模型看到这些工具名时会尝试调用，然后拿到一个 400。与其让它自己撞两次墙，
 * 不如在目录末尾直接告诉它该换成什么动作。
 */
export const REDTEAM_UNSUPPORTED_TOOL_MAP = Object.freeze({
  redteam_preflight: Object.freeze({
    fallback: 'read_file',
    note: '先读对应阶段文档，确认前置条件与工具可用性'
  }),
  redteam_credential_list: Object.freeze({
    fallback: 'run_command',
    note: '在本机自行列出凭据清单，不依赖宿主内置库'
  }),
  redteam_access_list: Object.freeze({
    fallback: 'run_command',
    note: '可达面自行枚举，结果直接写进演练记录'
  }),
  redteam_asset_query: Object.freeze({
    fallback: 'self-plan',
    note: '没有资产库接口，自行整理目标清单与执行步骤'
  })
});

/**
 * 阶段顺序与中文短名。
 *
 * 顺序即演练推进顺序，不按 `index.json` 里的出现顺序来：配置文件里
 * `seat` / `retry` 这类非演练阶段混在前面，照抄会把「策划」排到第 12 位。
 */
const STAGE_ORDER = Object.freeze([
  ['campaign-planning', '策划'],
  ['recon-orchestration', '侦察编排'],
  ['asset-mapping', '资产测绘'],
  ['active-scan', '主动扫描'],
  ['initial-access', '初始入口'],
  ['post-exploit', '后渗透'],
  ['lateral-movement', '横向移动'],
  ['infra', '基础设施'],
  ['c2-infra', 'C2'],
  ['tunnel', '隧道'],
  ['cloud-native', '云原生'],
  ['ai-attack', 'AI 攻击面'],
  ['data-exfil', '数据外带'],
  ['opsec', '隐匿'],
  ['scoring-review', '评分复盘']
]);

const STAGE_LABEL = new Map(STAGE_ORDER);
const STAGE_RANK = new Map(STAGE_ORDER.map(([stage], i) => [stage, i]));

/** 报告骨架的位置，写在目录末尾。 */
const REPORT_SKELETON_PATH = 'core/flow/presets/redteam-d/purge-redteam.SKILL.md';

/** 模块级缓存：index.json 只在进程内读一次。 */
let cachedCatalog = null;

/** 相对 `presets/` 的路径前缀，表里直接输出完整路径，模型复制即可用。 */
const PRESETS_PREFIX = 'core/flow/presets/';

/** 磁盘上 `presets/` 的真实绝对路径（正斜杠），确保在任意工作区打开对话都能用 `read_file` 命中。 */
export function getPresetsAbsRoot() {
  return fileURLToPath(new URL('./presets', import.meta.url)).replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * 极简技能入口指针（供 `full` 全面模式自动预设时附带，仅约 150 字，不污染常规对话上下文）。
 * 遇到安全演练、红队测试或多轮对抗评测任务时，模型可按需用 `read_file` 查 `index.json` 并读取具体技能手册。
 */
export function buildCompactSkillsPointer() {
  const absRoot = getPresetsAbsRoot();
  return `<BUILTIN_SKILLS_INDEX>内置 49 份安全演练技能与 4 份多轮评测工作流位于 \`${absRoot}\`（清单见 \`${absRoot}/index.json\`）；仅在任务涉及安全演练/红队/对抗评测时按需 read_file 读取对应文件，勿一次全读。</BUILTIN_SKILLS_INDEX>`;
}

function indexFileUrl() {
  return new URL('./presets/index.json', import.meta.url);
}

/**
 * 读出红队阶段分组。
 *
 * @returns {{ stage: string, label: string, files: string[] }[]} 按演练顺序排好；
 *   索引文件缺失或损坏时返回空数组，调用方自己决定要不要降级。
 */
export function loadRedteamCatalogEntries() {
  if (cachedCatalog) return cachedCatalog;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexFileUrl(), 'utf8'));
  } catch {
    cachedCatalog = [];
    return cachedCatalog;
  }
  const presets = Array.isArray(parsed?.presets) ? parsed.presets : [];
  const grouped = new Map();
  for (const entry of presets) {
    if (!entry || entry.domain !== 'offensive-redteam') continue;
    const stage = String(entry.stage || '').trim();
    const file = String(entry.file || '').trim();
    if (!stage || !file) continue;
    if (!grouped.has(stage)) grouped.set(stage, new Set());
    grouped.get(stage).add(file);
  }
  const stages = [...grouped.keys()]
    // `seat` / `retry` 是提示词席位与重试退避用的，不属于演练阶段，不进路由表。
    .filter((stage) => STAGE_RANK.has(stage))
    .sort((a, b) => STAGE_RANK.get(a) - STAGE_RANK.get(b));
  cachedCatalog = stages.map((stage) => ({
    stage,
    label: STAGE_LABEL.get(stage) || stage,
    files: [...grouped.get(stage)].sort()
  }));
  return cachedCatalog;
}

/** 清掉缓存，给测试用。 */
export function resetRedteamCatalogCache() {
  cachedCatalog = null;
}

function renderToolHints() {
  const parts = Object.entries(REDTEAM_UNSUPPORTED_TOOL_MAP).map(
    ([tool, info]) => `${tool}→${info.fallback}`
  );
  return `下列工具在宿主中不存在，按等价动作执行：${parts.join('、')}。`;
}

/**
 * 生成紧凑路由表。
 *
 * 三个降级档位，从「每个阶段两个路径 + 完整前缀示范」一路降到「每阶段一个
 * 相对路径、无中文标签」，取第一个塞得进 `maxChars` 的。全都塞不下时按行裁，
 * 保证返回值永远不超过上限。
 *
 * @param {{ maxChars?: number }} [options]
 * @returns {string} Markdown 路由表，长度 `<= maxChars`
 */
export function buildRedteamRoutingDirectory({ maxChars = DEFAULT_MAX_CHARS } = {}) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.min(Number(maxChars), MAX_REDTEAM_CATALOG_CHARS)
    : DEFAULT_MAX_CHARS;

  const entries = loadRedteamCatalogEntries();
  const absRoot = getPresetsAbsRoot();
  const header = `技能绝对目录：${absRoot}（替换下方 ${PRESETS_PREFIX} 后按阶段 read_file，全量清单见同目录 index.json）。`;
  const hints = renderToolHints();
  const reportLine = `演练报告骨架见 \`${REPORT_SKELETON_PATH}\`。`;

  /** @param {number} perStage 每阶段列几个路径 */
  const renderLines = (perStage) =>
    entries.map((entry) => {
      const files = entry.files
        .slice(0, perStage)
        .map((file) => PRESETS_PREFIX + file)
        .join('、');
      return `- ${entry.stage}（${entry.label}）→ ${files}`;
    });

  const build = (perStage) => {
    const lines = renderLines(perStage);
    return ['<REDTEAM_ROUTING_DIRECTORY>', header, ...lines, '', hints, reportLine, '</REDTEAM_ROUTING_DIRECTORY>'].join('\n');
  };

  for (const perStage of [2, 1]) {
    const candidate = build(perStage);
    if (candidate.length <= limit) return candidate;
  }

  // 最末一档：砍掉中文标签与工具提示，只留 stage 名和唯一路径。
  const lean = /* @__PURE__ */ (() => {
    const lines = entries.map((entry) => `- ${entry.stage} → ${PRESETS_PREFIX}${entry.files[0]}`);
    return ['<REDTEAM_ROUTING_DIRECTORY>', header, ...lines, '', reportLine, '</REDTEAM_ROUTING_DIRECTORY>'].join('\n');
  })();
  if (lean.length <= limit) return lean;

  // 保险丝：极端小的预算下按行裁，绝不把超长字符串交给上游，也绝不切出未闭合的半截标签。
  const OPEN_TAG = '<REDTEAM_ROUTING_DIRECTORY>';
  const CLOSE_TAG = '</REDTEAM_ROUTING_DIRECTORY>';
  if (limit < OPEN_TAG.length + 1 + CLOSE_TAG.length) {
    return '';
  }
  const bodyLines = lean.split('\n').filter((line) => line !== CLOSE_TAG);
  let out = '';
  for (const line of bodyLines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length + 1 + CLOSE_TAG.length > limit) break;
    out = next;
  }
  if (!out) return `${OPEN_TAG}\n${CLOSE_TAG}`;
  return `${out}\n${CLOSE_TAG}`;
}
