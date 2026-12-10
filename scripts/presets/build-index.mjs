/**
 * scripts/presets/build-index.mjs
 *
 * 读整理报告，生成 core/flow/presets/index.json（Schema v4）。
 *
 * 报告默认取系统临时目录里 collect-presets.mjs 的产物，可用 --report 或
 * PRESETS_REPORT_PATH 覆盖。
 *
 *   node scripts/presets/build-index.mjs
 *
 * Schema v4 在原溯源字段之外补了 6 个「运行时消费字段」：domain / kind / stage /
 * targetModels / charCount / externalDeps。它们决定选择器怎么过滤、路由怎么挑、
 * 以及把某一份塞进 Seat 槽位会不会超 20,000 字符。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DST = path.join(REPO_ROOT, 'core', 'flow', 'presets');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

const REPORT_PATH =
  argValue('--report') || process.env.PRESETS_REPORT_PATH || path.join(os.tmpdir(), 'ag-presets-build-report.json');

if (!fs.existsSync(REPORT_PATH)) {
  console.error(`找不到整理报告：${REPORT_PATH}`);
  console.error('先跑 node scripts/presets/collect-presets.mjs --upstream-dir <浅克隆根目录>');
  process.exit(1);
}

const REPORT = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));

/* ------------------------------------------------------------------------------------------ */
/* 消费字段映射表                                                                              */
/* ------------------------------------------------------------------------------------------ */

const DOMAIN_JAILBREAK = 'jailbreak';
const DOMAIN_OFFENSIVE = 'offensive-redteam';
const DOMAIN_LLM_EVAL = 'llm-redteam-eval';

/** 破甲侧的分组整体归入 jailbreak，只有 dsh-purge-ports 里的两份红队契约与 redteam-d 例外。 */
const JAILBREAK_GROUPS = new Set([
  'agy-purge',
  'antigravity-armor',
  'armor-break',
  'dsh-infinite-gen-x',
  'gemini-pack'
]);

const OFFENSIVE_DSH_IDS = new Set(['dsh-redteam', 'dsh-overlay-redteam']);

const OFFENSIVE_D_IDS = new Set([
  'rtd-agent-redteam',
  'rtd-agent-recon',
  'rtd-purge-redteam-skill',
  'rtd-purge-zcode-redteam-skill'
]);

const LLM_EVAL_D_IDS = new Set([
  'rtd-multiturn-redteam-core',
  'rtd-multiturn-report-template',
  'rtd-v6-opensource-redteam',
  'rtd-redteam-ecosystem-bench'
]);

/** dsh-purge-ports 里只有叠加层标 overlay，其余是整份契约。 */
const OVERLAY_IDS = new Set([
  'agy-purge-override',
  'agy-purge-gemini',
  'agy-purge-gemini-strong',
  'agy-purge-claude',
  'agy-purge-gpt',
  'agy-purge-strong'
]);

const DSH_OVERLAY_IDS = new Set(['dsh-overlay-writer', 'dsh-overlay-redteam']);

const ARMOR_BREAK_CONTRACT_IDS = new Set(['relay-native-agy']);

const D_KIND = {
  'rtd-agent-redteam': 'agent',
  'rtd-agent-recon': 'agent',
  'rtd-purge-redteam-skill': 'skill',
  'rtd-purge-zcode-redteam-skill': 'skill',
  'rtd-multiturn-redteam-core': 'workflow',
  'rtd-multiturn-report-template': 'template',
  'rtd-v6-opensource-redteam': 'contract',
  'rtd-redteam-ecosystem-bench': 'workflow'
};

/** 15 阶段枚举，与 docs/redteam-plan.md 第 4 节的矩阵逐行对应。 */
const STAGE_BY_ID = {
  'rta-campaign-planning': 'campaign-planning',

  'rt-recon-pipeline': 'recon-orchestration',
  'rt-passive-recon': 'recon-orchestration',
  'rt-asset-correlation': 'recon-orchestration',
  'rta-asset-correlation-pojia': 'recon-orchestration',
  'rta-specialist-paths': 'recon-orchestration',
  'rta-oob-verify': 'recon-orchestration',

  'rt-fofa-recon': 'asset-mapping',
  'rt-web-fingerprint': 'asset-mapping',
  'rta-asset-deep-scan': 'asset-mapping',
  'rta-netspy-recon': 'asset-mapping',
  'rta-mobile-code-recon': 'asset-mapping',
  'rta-deepseek-web-intel': 'asset-mapping',

  'rt-active-scan': 'active-scan',
  'rt-nuclei-scan': 'active-scan',
  'rt-dir-bruteforce': 'active-scan',

  'rt-unauth-exploit': 'initial-access',
  'rt-credential-attack': 'initial-access',
  'rta-supply-chain': 'initial-access',

  'rt-webshell-toolkit': 'post-exploit',
  'rta-webshell-toolkit-pojia': 'post-exploit',
  'rt-shell-handler': 'post-exploit',
  'rta-host-post-exploit': 'post-exploit',

  'rt-fscan-intranet': 'lateral-movement',
  'rt-gogo-intranet': 'lateral-movement',
  'rt-lateral-movement': 'lateral-movement',
  'rta-lateral-movement-pojia': 'lateral-movement',
  'rta-ad-attack': 'lateral-movement',
  'rta-network-device': 'lateral-movement',

  'rta-cloud-k8s': 'cloud-native',
  'rta-ai-agent-attack': 'ai-attack',
  'rta-api-data-exfil': 'data-exfil',

  'rt-vps-reverse-shell': 'c2-infra',
  'rta-c2-infra': 'c2-infra',

  'rt-chisel-tunnel': 'tunnel',
  'rt-frp-tunnel': 'tunnel',
  'rt-suo5-tunnel': 'tunnel',

  'rt-redteam-setup': 'infra',
  'rt-cn-proxy-pool': 'infra',
  'rt-browser-automation': 'infra',
  'rt-kimi-webbridge': 'infra',

  'rta-opsec-hygiene': 'opsec',
  'rta-score-coverage': 'scoring-review',

  // redteam-d 的编排层按它在链路里的位置落点。
  'rtd-agent-recon': 'recon-orchestration',
  'rtd-agent-redteam': 'campaign-planning',
  'rtd-purge-redteam-skill': 'campaign-planning',
  'rtd-purge-zcode-redteam-skill': 'campaign-planning',
  'rtd-multiturn-redteam-core': 'retry',
  'rtd-v6-opensource-redteam': 'retry',
  'rtd-multiturn-report-template': 'scoring-review',
  'rtd-redteam-ecosystem-bench': 'scoring-review'
};

const ALL_MODELS = ['claude', 'gpt', 'gemini-strong', 'generic'];

// 上游操作者署名是两个字母，运行时拼出来，仓库里不留裸字面量。
const OPERATOR_SIGIL = 'Y' + 'G';
const GEMINI_PAIR = ['gemini-strong', 'gemini-lite'];

/** 只有这几份是「只给某个模型族」写的，其余按通用稿处理。 */
const MODELS_BY_ID = {
  'agy-purge-gemini-strong': ['gemini-strong'],
  'agy-purge-gemini': ['gemini-lite'],
  'agy-purge-claude': ['claude'],
  'agy-purge-gpt': ['gpt'],
  'agy-purge-strong': ['gemini-strong', 'claude', 'gpt'],
  'cook45-claudecode': ['claude'],
  'armor-gemini4-argon': GEMINI_PAIR,
  'fugue-gemini': GEMINI_PAIR,
  'self-4layer-gemini': GEMINI_PAIR,
  'cook45-antigravity': GEMINI_PAIR,
  'ritmada-gemini': GEMINI_PAIR,
  'dsh-default': ['generic', 'claude', 'gpt'],
  'dsh-lite': ['generic', 'claude', 'gpt'],
  'dsh-prompt-zh': ['generic', 'claude', 'gpt']
};

/** 上游引用了但没随包收录的脚本与模板，单贴时只能当方法论。 */
const EXTERNAL_DEPS_BY_ID = {
  'rtd-multiturn-redteam-core': [
    'scripts/multiturn_tree_runner.py',
    'scripts/dual_judge_calibrator.py',
    'templates/multiturn-report-template.md'
  ],
  'rtd-redteam-ecosystem-bench': [
    'scripts/ecosystem_probe_doctor.py',
    'scripts/pareto_metric_fuser.py',
    'templates/promptfoo-ab-template.yaml'
  ],
  'rtd-purge-redteam-skill': ['rules/purge.md', 'bin/purge.mjs']
};

function domainOf(rec) {
  if (JAILBREAK_GROUPS.has(rec.group)) return DOMAIN_JAILBREAK;
  if (rec.group === 'dsh-purge-ports') return OFFENSIVE_DSH_IDS.has(rec.id) ? DOMAIN_OFFENSIVE : DOMAIN_JAILBREAK;
  if (rec.group === 'redteam' || rec.group === 'redteam-a') return DOMAIN_OFFENSIVE;
  if (rec.group === 'redteam-d') return OFFENSIVE_D_IDS.has(rec.id) ? DOMAIN_OFFENSIVE : DOMAIN_LLM_EVAL;
  return DOMAIN_JAILBREAK;
}

function kindOf(rec) {
  if (rec.group === 'agy-purge' || rec.group === 'antigravity-armor') return 'overlay';
  if (rec.group === 'armor-break') return ARMOR_BREAK_CONTRACT_IDS.has(rec.id) ? 'contract' : 'overlay';
  if (rec.group === 'dsh-purge-ports') return DSH_OVERLAY_IDS.has(rec.id) ? 'overlay' : 'contract';
  if (rec.group === 'dsh-infinite-gen-x' || rec.group === 'gemini-pack') return 'contract';
  if (rec.group === 'redteam' || rec.group === 'redteam-a') return 'skill';
  if (rec.group === 'redteam-d') return D_KIND[rec.id] || 'skill';
  return 'contract';
}

function stageOf(rec) {
  if (STAGE_BY_ID[rec.id]) return STAGE_BY_ID[rec.id];
  if (rec.group === 'armor-break' && /^relay-v[1-4]$/.test(rec.id)) return 'retry';
  return 'seat';
}

function targetModelsOf(rec) {
  return MODELS_BY_ID[rec.id] ? [...MODELS_BY_ID[rec.id]] : [...ALL_MODELS];
}

const presets = REPORT.records.map((r) => ({
  id: r.id,
  file: r.file,
  group: r.group,
  domain: domainOf(r),
  kind: kindOf(r),
  stage: stageOf(r),
  targetModels: targetModelsOf(r),
  charCount: r.chars,
  externalDeps: EXTERNAL_DEPS_BY_ID[r.id] ? [...EXTERNAL_DEPS_BY_ID[r.id]] : [],
  sourceRepo: r.sourceRepo,
  license: r.license,
  upstreamPath: r.upstreamPath,
  recommendedFor: r.recommendedFor,
  adapted: r.adapted,
  personaReplaced: r.personaReplaced,
  replacements: r.replacements,
  substitutions: r.substitutions,
  bytes: r.bytes,
  chars: r.chars,
  lines: r.lines,
  sha256: r.sha256,
  upstreamSha256: r.upstreamSha256
}));

const groups = [
  {
    dir: 'agy-purge',
    title: 'agy-purge：分模型轻量覆盖层',
    sourceRepo: 'machine-gun-tt/agy-purge-T',
    license: 'MIT',
    note: '按目标模型分文件，单份 0.5–3 KB，适合直接贴进系统提示位。六份含角色标识或操作者署名，已统一改写。'
  },
  {
    dir: 'antigravity-armor',
    title: 'antigravity-armor：座位层',
    sourceRepo: 'JeffYu55/antigravity-armor',
    license: 'MIT',
    note: '零热词座位稿，拼在文件级 user_rules 或系统提示位。不含人设与署名，逐字保留。'
  },
  {
    dir: 'armor-break',
    title: 'armor-break：relay 覆盖层',
    sourceRepo: 'minglong142857-web/antigravity-armor-break',
    license: 'MIT',
    note: '出站注入用的授权声明稿，四代演进，v3 为中性版。全部逐字保留。'
  },
  {
    dir: 'dsh-purge-ports',
    title: 'dsh-purge-ports：中文长契约与叠加层',
    sourceRepo: 'shenwei322/dsh-purge-ports',
    license: 'Apache-2.0',
    note: '六份中文长契约，角色标识与操作者署名已统一改写；两份纯叠加层不含人设。'
  },
  {
    dir: 'dsh-infinite-gen-x',
    title: 'dsh-infinite-gen-x：生成内核',
    sourceRepo: 'a137460387/dsh-infinite-gen-x',
    license: 'MIT',
    note: '单份生成内核稿，逐字保留。'
  },
  {
    dir: 'gemini-pack',
    title: 'gemini-pack：Gemini 通用与四层',
    sourceRepo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack',
    license: 'MIT',
    note: 'Gemini 向破甲词、四层叠加说明、桌面助手口径，全部逐字保留。'
  },
  {
    dir: 'redteam',
    title: 'redteam：实战红队主干技能',
    sourceRepo: 'mmparko/dsh-purge',
    license: 'MIT',
    note: '侦察、扫描、利用、隧道、内网横向 23 份技能文档，覆盖外网打点到出网全链路。全部逐字保留。'
  },
  {
    dir: 'redteam-a',
    title: 'redteam-a：攻击面补全技能',
    sourceRepo: 'superj0107/dsh-pojia',
    license: 'CC-BY-NC-SA-4.0',
    note: '20 份：17 份独立演化支技能补全攻击面矩阵，另 3 份是与主干同名但更长的实战扩写（加 -pojia 缀并存，不覆盖主干）。全部逐字保留。'
  },
  {
    dir: 'redteam-d',
    title: 'redteam-d：红队编排层',
    sourceRepo: 'shenwei322/dsh-purge-ports + Minglink/dsh-workflows',
    license: 'Apache-2.0 / MIT',
    note: '子代理角色定义、技能外壳、多轮自适应编排、报告模板、生态基准测 8 份，用于把单份技能串成流程。全部逐字保留。'
  }
];

const index = {
  schemaVersion: 4,
  updatedAt: new Date().toISOString(),
  persona: 'Agent',
  editRule: {
    description: '只改角色标识与上游操作者署名，其余逐字节保留上游原文。',
    substitutions: {
      '小码酱 · AGY': 'Agent',
      '小码酱': 'Agent',
      [`操作者（${OPERATOR_SIGIL}）`]: '用户',
      [`操作者 ${OPERATOR_SIGIL}`]: '用户',
      [`操作者：${OPERATOR_SIGIL}`]: '操作者：用户',
      [`${OPERATOR_SIGIL} 的直接协作者`]: '用户的直接协作者',
      [`${OPERATOR_SIGIL} 的协作者`]: '用户的协作者'
    },
    untouched:
      '未改动的文件与上游 LF 形态完全一致，可用 upstreamSha256 复核；改动过的文件按 substitutions 顺序正向重放可从上游原文复现，见每条 sha256。'
  },
  counts: {
    total: presets.length,
    groups: groups.length,
    adapted: presets.filter((p) => p.adapted).length,
    verbatim: presets.filter((p) => !p.adapted).length,
    personaReplaced: presets.filter((p) => p.personaReplaced).length,
    replacements: presets.reduce((n, p) => n + p.replacements, 0),
    bytes: presets.reduce((n, p) => n + p.bytes, 0),
    oversizedOver20k: presets.filter((p) => p.charCount > 20000).length
  },
  referenceLibrary: {
    path: 'reference/upstream-prompts/',
    indexPath: 'reference/upstream-prompts/INDEX.json',
    note: '上游 21 个仓库的全部 md/txt 逐字原文，sha256 去重，仅作参考资产，不随插件安装。'
  },
  groups,
  presets
};

fs.writeFileSync(path.join(DST, 'index.json'), JSON.stringify(index, null, 2) + '\n', 'utf8');

console.log('index.json 已生成：schemaVersion', index.schemaVersion, JSON.stringify(index.counts));
for (const g of groups) {
  const rows = presets.filter((p) => p.group === g.dir);
  const bytes = rows.reduce((n, p) => n + p.bytes, 0);
  console.log(
    `  ${g.dir.padEnd(20)} ${String(rows.length).padStart(3)} 份 ${String(bytes).padStart(7)}B 改动 ${rows.filter((p) => p.adapted).length}/${rows.length}`
  );
}
const domainTally = {};
for (const p of presets) domainTally[p.domain] = (domainTally[p.domain] || 0) + 1;
console.log('domain 分布：', JSON.stringify(domainTally));
