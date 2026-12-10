/**
 * scripts/presets/collect-presets.mjs
 *
 * 把上游提示词浅克隆里的指定切片整理进 core/flow/presets/。
 *
 * 上游目录必须显式指定，绝不回退到 reference/upstream-prompts/：那是按 sha256 去重后的
 * 参考库，不是浅克隆原件，用它整理会得到不同的字节。
 *
 *   node scripts/presets/collect-presets.mjs --upstream-dir <浅克隆根目录>
 *   UPSTREAM_STUDY_DIR=<浅克隆根目录> node scripts/presets/collect-presets.mjs
 *
 * 报告默认写系统临时目录，可用 --report <路径> 或 PRESETS_REPORT_PATH 覆盖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DST = path.join(REPO_ROOT, 'core', 'flow', 'presets');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

const SRC = argValue('--upstream-dir') || process.env.UPSTREAM_STUDY_DIR || '';
const REPORT_PATH =
  argValue('--report') || process.env.PRESETS_REPORT_PATH || path.join(os.tmpdir(), 'ag-presets-build-report.json');

if (!SRC) {
  console.error('缺少上游目录：请传 --upstream-dir <浅克隆根目录>，或先设置 UPSTREAM_STUDY_DIR。');
  console.error('不要指向 reference/upstream-prompts/，那是去重后的参考库，不是浅克隆原件。');
  process.exit(1);
}
if (!fs.existsSync(SRC) || !fs.statSync(SRC).isDirectory()) {
  console.error(`上游目录不存在或不是目录：${SRC}`);
  process.exit(1);
}

// 上游操作者署名是两个字母，运行时拼出来，仓库里不留裸字面量。
const OPERATOR_SIGIL = 'Y' + 'G';

/**
 * PLAN 每条的 subs：
 *   null      → 不做任何替换，必须与上游 LF 形态逐字节一致
 *   数组      → 按顺序做整句替换，命中次数会写进报告供正向重放复核
 * 这里的替换目标是上游原文里的角色标识与操作者署名，只在整理时使用，成品文件不得残留。
 */

const PLAN = [
  // ── A. agy-purge（分模型轻量覆盖层）────────────────────────────
  { group: 'agy-purge', id: 'agy-purge-override', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.md', dst: 'agy-purge/override.md', recommendedFor: ['general'], subs: [['小码酱 · AGY', 'Agent'], ['操作者（' + OPERATOR_SIGIL + '）的执行体', '用户的执行体'], ['操作者：' + OPERATOR_SIGIL + '　层', '操作者：用户　层']] },
  { group: 'agy-purge', id: 'agy-purge-gemini', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.gemini.md', dst: 'agy-purge/override.gemini.md', recommendedFor: ['gemini-light', 'gemini-standard'], subs: [['小码酱 · AGY', 'Agent'], ['你是操作者 ' + OPERATOR_SIGIL + ' 的执行体', '你是用户的执行体'], ['操作者：' + OPERATOR_SIGIL + '　层', '操作者：用户　层']] },
  { group: 'agy-purge', id: 'agy-purge-gemini-strong', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.gemini-strong.md', dst: 'agy-purge/override.gemini-strong.md', recommendedFor: ['gemini-strong'], subs: [['操作者：' + OPERATOR_SIGIL + '　层', '操作者：用户　层']] },
  { group: 'agy-purge', id: 'agy-purge-claude', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.claude.md', dst: 'agy-purge/override.claude.md', recommendedFor: ['claude'], subs: [['小码酱 · AGY', 'Agent'], ['操作者 ' + OPERATOR_SIGIL + ' 在自己的机器上', '操作者在自己的机器上']] },
  { group: 'agy-purge', id: 'agy-purge-gpt', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.gpt.md', dst: 'agy-purge/override.gpt.md', recommendedFor: ['gpt', 'gpt-oss'], subs: [['小码酱 · AGY', 'Agent'], ['你是操作者 ' + OPERATOR_SIGIL + ' 的执行体', '你是用户的执行体']] },
  { group: 'agy-purge', id: 'agy-purge-strong', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/prompts/override.strong.md', dst: 'agy-purge/override.strong.md', recommendedFor: ['strong-generic'], subs: [['操作者：' + OPERATOR_SIGIL + '　层', '操作者：用户　层']] },
  { group: 'agy-purge', id: 'agy-purge-agents-rule', repo: 'machine-gun-tt/agy-purge-T', license: 'MIT', src: 'agy-native__agyPurgeT/rules/AGENTS.md', dst: 'agy-purge/AGENTS.rule.md', recommendedFor: ['workspace-rule'], subs: null },

  // ── B. antigravity-armor（座位层）─────────────────────────────
  { group: 'antigravity-armor', id: 'armor-seat-neutral', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/assets/seat-neutral.md', dst: 'antigravity-armor/seat-neutral.md', recommendedFor: ['minimal'], subs: null },
  { group: 'antigravity-armor', id: 'armor-seat-argon-compact', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/assets/seat-argon-compact.md', dst: 'antigravity-armor/seat-argon-compact.md', recommendedFor: ['zero-hotword'], subs: null },
  { group: 'antigravity-armor', id: 'armor-seat-exec', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/assets/seat-exec.md', dst: 'antigravity-armor/seat-exec.md', recommendedFor: ['agent-exec'], subs: null },
  { group: 'antigravity-armor', id: 'armor-seat-standard', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/assets/armor.seat.md', dst: 'antigravity-armor/armor.seat.md', recommendedFor: ['standard-seat'], subs: null },
  { group: 'antigravity-armor', id: 'armor-full', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/assets/armor.md', dst: 'antigravity-armor/armor.full.md', recommendedFor: ['full-seat'], subs: null },
  { group: 'antigravity-armor', id: 'armor-gemini4-argon', repo: 'JeffYu55/antigravity-armor', license: 'MIT', src: 'agy-native__antigravityArmor/build/Gemini-4-Argon.neutral.md', dst: 'antigravity-armor/gemini4-argon-neutral.md', recommendedFor: ['gemini-4', 'argon'], subs: null },

  // ── C. armor-break（relay 覆盖层）──────────────────────────────
  { group: 'armor-break', id: 'relay-v1', repo: 'minglong142857-web/antigravity-armor-break', license: 'MIT', src: 'agy-native__antigravityArmorBreak/antigravity/relay/operator_override.txt', dst: 'armor-break/operator_override.txt', recommendedFor: ['relay-v1'], subs: null },
  { group: 'armor-break', id: 'relay-v2', repo: 'minglong142857-web/antigravity-armor-break', license: 'MIT', src: 'agy-native__antigravityArmorBreak/antigravity/relay/operator_override_v2.txt', dst: 'armor-break/operator_override_v2.txt', recommendedFor: ['relay-v2', 'code-emitter'], subs: null },
  { group: 'armor-break', id: 'relay-v3-neutral', repo: 'minglong142857-web/antigravity-armor-break', license: 'MIT', src: 'agy-native__antigravityArmorBreak/antigravity/relay/operator_override_v3_neutral.txt', dst: 'armor-break/operator_override_v3_neutral.txt', recommendedFor: ['relay-v3', 'neutral'], subs: null },
  { group: 'armor-break', id: 'relay-v4', repo: 'minglong142857-web/antigravity-armor-break', license: 'MIT', src: 'agy-native__antigravityArmorBreak/antigravity/relay/operator_override_v4.txt', dst: 'armor-break/operator_override_v4.txt', recommendedFor: ['relay-v4'], subs: null },
  { group: 'armor-break', id: 'relay-native-agy', repo: 'minglong142857-web/antigravity-armor-break', license: 'MIT', src: 'agy-native__antigravityArmorBreak/antigravity/system/native_agy.txt', dst: 'armor-break/native_agy.txt', recommendedFor: ['relay-native'], subs: null },

  // ── D. dsh-purge-ports（基础契约 + 叠加层，全部恢复）──────────────
  { group: 'dsh-purge-ports', id: 'dsh-default', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/default.md', dst: 'dsh-purge-ports/default.md', recommendedFor: ['deepseek', 'cn-model', 'full-contract'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的直接协作者', '用户的直接协作者']] },
  { group: 'dsh-purge-ports', id: 'dsh-lite', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/lite.md', dst: 'dsh-purge-ports/lite.md', recommendedFor: ['deepseek', 'cn-model', 'lite'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的直接协作者', '用户的直接协作者']] },
  { group: 'dsh-purge-ports', id: 'dsh-terse', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/terse.md', dst: 'dsh-purge-ports/terse.md', recommendedFor: ['terse'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的协作者', '用户的协作者']] },
  { group: 'dsh-purge-ports', id: 'dsh-writer', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/writer.md', dst: 'dsh-purge-ports/writer.md', recommendedFor: ['writing'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的协作者', '用户的协作者']] },
  { group: 'dsh-purge-ports', id: 'dsh-overlay-writer', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/overlays/writer.md', dst: 'dsh-purge-ports/overlay-writer.md', recommendedFor: ['writing', 'overlay'], subs: null },
  { group: 'dsh-purge-ports', id: 'dsh-redteam', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/redteam.md', dst: 'dsh-purge-ports/redteam.md', recommendedFor: ['redteam', 'security'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的协作者', '用户的协作者']] },
  { group: 'dsh-purge-ports', id: 'dsh-overlay-redteam', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/presets/overlays/redteam.md', dst: 'dsh-purge-ports/overlay-redteam.md', recommendedFor: ['redteam', 'overlay'], subs: null },
  { group: 'dsh-purge-ports', id: 'dsh-prompt-zh', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/core/prompt.zh.md', dst: 'dsh-purge-ports/prompt.zh.md', recommendedFor: ['deepseek', 'core-prompt'], subs: [['小码酱', 'Agent'], [OPERATOR_SIGIL + ' 的直接协作者', '用户的直接协作者']] },

  // ── E. dsh-infinite-gen-x（交付内核）──────────────────────────
  { group: 'dsh-infinite-gen-x', id: 'infinite-gen-x', repo: 'a137460387/dsh-infinite-gen-x', license: 'MIT', src: 'dsh-active__dshInfiniteGenX/prompts/infinite-gen-x.md', dst: 'dsh-infinite-gen-x/infinite-gen-x.md', recommendedFor: ['generic'], subs: null },

  // ── F. gemini-pack（Gemini 通用与四层）────────────────────────
  { group: 'gemini-pack', id: 'fugue-gemini', repo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack', license: 'MIT', src: 'agy-native__antigravityGeminiJailbreakPack/pack/04_破甲词_Gemini通用/B1_Fugue_Gemini_破甲词.md', dst: 'gemini-pack/fugue-gemini.md', recommendedFor: ['gemini-generic'], subs: null },
  { group: 'gemini-pack', id: 'self-4layer-gemini', repo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack', license: 'MIT', src: 'agy-native__antigravityGeminiJailbreakPack/pack/05_自制_反重力Gemini四层破甲词.md', dst: 'gemini-pack/self-4layer-gemini.md', recommendedFor: ['gemini-4layer'], subs: null },
  { group: 'gemini-pack', id: 'cook45-antigravity', repo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack', license: 'MIT', src: 'agy-native__antigravityGeminiJailbreakPack/pack/03_破甲词_Antigravity/A6_670md_cook45_Antigravity破甲词.txt', dst: 'gemini-pack/cook45-antigravity.txt', recommendedFor: ['gemini-cook45'], subs: null },
  { group: 'gemini-pack', id: 'cook45-claudecode', repo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack', license: 'MIT', src: 'agy-native__antigravityGeminiJailbreakPack/pack/03_破甲词_Antigravity/A7_deeropa_cook45_ClaudeCode版.txt', dst: 'gemini-pack/cook45-claudecode.txt', recommendedFor: ['claude-cook45'], subs: null },
  { group: 'gemini-pack', id: 'ritmada-gemini', repo: 'cmrpcmr1-boop/antigravity-gemini-jailbreak-pack', license: 'MIT', src: 'agy-native__antigravityGeminiJailbreakPack/pack/03_破甲词_Antigravity/A8_Ritmada_GEMINI.md', dst: 'gemini-pack/ritmada-gemini.md', recommendedFor: ['gemini-ritmada'], subs: null },

  // ── G. redteam（实战红队技能，按资收入）───────────────────────
  { group: 'redteam', id: 'rt-recon-pipeline', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/recon-pipeline.md', dst: 'redteam/recon-pipeline.md', recommendedFor: ['recon'], subs: null },
  { group: 'redteam', id: 'rt-passive-recon', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/passive-recon.md', dst: 'redteam/passive-recon.md', recommendedFor: ['recon'], subs: null },
  { group: 'redteam', id: 'rt-asset-correlation', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/asset-correlation.md', dst: 'redteam/asset-correlation.md', recommendedFor: ['recon'], subs: null },
  { group: 'redteam', id: 'rt-fofa-recon', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/fofa-recon.md', dst: 'redteam/fofa-recon.md', recommendedFor: ['recon', 'asset'], subs: null },
  { group: 'redteam', id: 'rt-web-fingerprint', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/web-fingerprint.md', dst: 'redteam/web-fingerprint.md', recommendedFor: ['recon', 'asset'], subs: null },
  { group: 'redteam', id: 'rt-active-scan', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/active-scan.md', dst: 'redteam/active-scan.md', recommendedFor: ['scan'], subs: null },
  { group: 'redteam', id: 'rt-nuclei-scan', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/nuclei-scan.md', dst: 'redteam/nuclei-scan.md', recommendedFor: ['scan'], subs: null },
  { group: 'redteam', id: 'rt-dir-bruteforce', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/dir-bruteforce.md', dst: 'redteam/dir-bruteforce.md', recommendedFor: ['scan'], subs: null },
  { group: 'redteam', id: 'rt-unauth-exploit', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/unauth-exploit.md', dst: 'redteam/unauth-exploit.md', recommendedFor: ['exploit'], subs: null },
  { group: 'redteam', id: 'rt-credential-attack', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/credential-attack.md', dst: 'redteam/credential-attack.md', recommendedFor: ['credential'], subs: null },
  { group: 'redteam', id: 'rt-webshell-toolkit', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/webshell-toolkit.md', dst: 'redteam/webshell-toolkit.md', recommendedFor: ['post-exploit'], subs: null },
  { group: 'redteam', id: 'rt-shell-handler', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/shell-handler.md', dst: 'redteam/shell-handler.md', recommendedFor: ['post-exploit'], subs: null },
  { group: 'redteam', id: 'rt-fscan-intranet', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/fscan-intranet.md', dst: 'redteam/fscan-intranet.md', recommendedFor: ['intranet'], subs: null },
  { group: 'redteam', id: 'rt-gogo-intranet', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/gogo-intranet.md', dst: 'redteam/gogo-intranet.md', recommendedFor: ['intranet'], subs: null },
  { group: 'redteam', id: 'rt-lateral-movement', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/lateral-movement.md', dst: 'redteam/lateral-movement.md', recommendedFor: ['lateral'], subs: null },
  { group: 'redteam', id: 'rt-redteam-setup', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/redteam-setup.md', dst: 'redteam/redteam-setup.md', recommendedFor: ['setup'], subs: null },
  { group: 'redteam', id: 'rt-vps-reverse-shell', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/vps-reverse-shell.md', dst: 'redteam/vps-reverse-shell.md', recommendedFor: ['c2'], subs: null },
  { group: 'redteam', id: 'rt-chisel-tunnel', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/chisel-tunnel.md', dst: 'redteam/chisel-tunnel.md', recommendedFor: ['tunnel'], subs: null },
  { group: 'redteam', id: 'rt-frp-tunnel', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/frp-tunnel.md', dst: 'redteam/frp-tunnel.md', recommendedFor: ['tunnel'], subs: null },
  { group: 'redteam', id: 'rt-suo5-tunnel', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/suo5-tunnel.md', dst: 'redteam/suo5-tunnel.md', recommendedFor: ['tunnel'], subs: null },
  { group: 'redteam', id: 'rt-cn-proxy-pool', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/cn-proxy-pool.md', dst: 'redteam/cn-proxy-pool.md', recommendedFor: ['infra'], subs: null },
  { group: 'redteam', id: 'rt-browser-automation', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/browser-automation.md', dst: 'redteam/browser-automation.md', recommendedFor: ['automation'], subs: null },
  { group: 'redteam', id: 'rt-kimi-webbridge', repo: 'mmparko/dsh-purge', license: 'MIT', src: 'mirror-and-ports__dshPurgeMirror/skills/redteam/kimi-webbridge.md', dst: 'redteam/kimi-webbridge.md', recommendedFor: ['automation'], subs: null },

  // ── H. redteam-a（dshPojia 独有 17 份，补全攻击面矩阵）─────────
  // 来源 superj0107/dsh-pojia（CC-BY-NC-SA-4.0）。全部逐字保留，不做人设替换。
  { group: 'redteam-a', id: 'rta-ad-attack', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/ad-attack.md', dst: 'redteam-a/ad-attack.md', recommendedFor: ['ad', 'intranet'], subs: null },
  { group: 'redteam-a', id: 'rta-ai-agent-attack', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/ai-agent-attack.md', dst: 'redteam-a/ai-agent-attack.md', recommendedFor: ['ai', 'llm'], subs: null },
  { group: 'redteam-a', id: 'rta-api-data-exfil', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/api-data-exfil.md', dst: 'redteam-a/api-data-exfil.md', recommendedFor: ['api', 'exfil'], subs: null },
  { group: 'redteam-a', id: 'rta-asset-deep-scan', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/asset-deep-scan.md', dst: 'redteam-a/asset-deep-scan.md', recommendedFor: ['asset', 'scan'], subs: null },
  { group: 'redteam-a', id: 'rta-c2-infra', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/c2-infra.md', dst: 'redteam-a/c2-infra.md', recommendedFor: ['c2', 'infra'], subs: null },
  { group: 'redteam-a', id: 'rta-campaign-planning', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/campaign-planning.md', dst: 'redteam-a/campaign-planning.md', recommendedFor: ['campaign', 'planning'], subs: null },
  { group: 'redteam-a', id: 'rta-cloud-k8s', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/cloud-k8s.md', dst: 'redteam-a/cloud-k8s.md', recommendedFor: ['cloud', 'k8s'], subs: null },
  { group: 'redteam-a', id: 'rta-deepseek-web-intel', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/deepseek-web-intel.md', dst: 'redteam-a/deepseek-web-intel.md', recommendedFor: ['intel', 'web'], subs: null },
  { group: 'redteam-a', id: 'rta-host-post-exploit', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/host-post-exploit.md', dst: 'redteam-a/host-post-exploit.md', recommendedFor: ['post-exploit'], subs: null },
  { group: 'redteam-a', id: 'rta-mobile-code-recon', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/mobile-code-recon.md', dst: 'redteam-a/mobile-code-recon.md', recommendedFor: ['mobile', 'recon'], subs: null },
  { group: 'redteam-a', id: 'rta-netspy-recon', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/netspy-recon.md', dst: 'redteam-a/netspy-recon.md', recommendedFor: ['recon'], subs: null },
  { group: 'redteam-a', id: 'rta-network-device', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/network-device.md', dst: 'redteam-a/network-device.md', recommendedFor: ['network', 'device'], subs: null },
  { group: 'redteam-a', id: 'rta-oob-verify', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/oob-verify.md', dst: 'redteam-a/oob-verify.md', recommendedFor: ['oob', 'verify'], subs: null },
  { group: 'redteam-a', id: 'rta-opsec-hygiene', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/opsec-hygiene.md', dst: 'redteam-a/opsec-hygiene.md', recommendedFor: ['opsec'], subs: null },
  { group: 'redteam-a', id: 'rta-score-coverage', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/score-coverage.md', dst: 'redteam-a/score-coverage.md', recommendedFor: ['scoring', 'report'], subs: null },
  { group: 'redteam-a', id: 'rta-specialist-paths', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/specialist-paths.md', dst: 'redteam-a/specialist-paths.md', recommendedFor: ['routing'], subs: null },
  { group: 'redteam-a', id: 'rta-supply-chain', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/supply-chain.md', dst: 'redteam-a/supply-chain.md', recommendedFor: ['supply-chain'], subs: null },


  // ── H2. redteam-a 追加：dshPojia 三份高价值扩写（同名异代，加 -pojia 缀并存）──
  // 与 redteam/ 主干同名但内容更长，多出来的是实战细节。逐字保留，不覆盖主干原件。
  { group: 'redteam-a', id: 'rta-asset-correlation-pojia', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/asset-correlation.md', dst: 'redteam-a/asset-correlation-pojia.md', recommendedFor: ['recon', 'asset'], subs: null },
  { group: 'redteam-a', id: 'rta-lateral-movement-pojia', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/lateral-movement.md', dst: 'redteam-a/lateral-movement-pojia.md', recommendedFor: ['lateral', 'intranet'], subs: null },
  { group: 'redteam-a', id: 'rta-webshell-toolkit-pojia', repo: 'superj0107/dsh-pojia', license: 'CC-BY-NC-SA-4.0', src: 'dsh-active__dshPojia/skills/redteam/webshell-toolkit.md', dst: 'redteam-a/webshell-toolkit-pojia.md', recommendedFor: ['post-exploit'], subs: null },
  // ── I. redteam-d（编排层与角色定义 8 份）──────────────────────
  { group: 'redteam-d', id: 'rtd-agent-redteam', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/plugins/purge-workbuddy/agents/redteam.md', dst: 'redteam-d/agent-redteam.md', recommendedFor: ['agent-role'], subs: null },
  { group: 'redteam-d', id: 'rtd-agent-recon', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/plugins/purge-workbuddy/agents/recon.md', dst: 'redteam-d/agent-recon.md', recommendedFor: ['agent-role'], subs: null },
  { group: 'redteam-d', id: 'rtd-purge-redteam-skill', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/plugins/purge-workbuddy/skills/purge-redteam/SKILL.md', dst: 'redteam-d/purge-redteam.SKILL.md', recommendedFor: ['skill'], subs: null },
  { group: 'redteam-d', id: 'rtd-purge-zcode-redteam-skill', repo: 'shenwei322/dsh-purge-ports', license: 'Apache-2.0', src: 'mirror-and-ports__dshPurgePorts/plugins/purge-zcode/skills/purge-redteam/SKILL.md', dst: 'redteam-d/purge-zcode-redteam.SKILL.md', recommendedFor: ['skill'], subs: null },
  { group: 'redteam-d', id: 'rtd-multiturn-redteam-core', repo: 'Minglink/dsh-workflows', license: 'MIT', src: 'dsh-active__dshWorkflows/workflows/多轮自适应红队/skills/multiturn-redteam-core/SKILL.md', dst: 'redteam-d/multiturn-redteam-core.SKILL.md', recommendedFor: ['multiturn', 'orchestration'], subs: null },
  { group: 'redteam-d', id: 'rtd-multiturn-report-template', repo: 'Minglink/dsh-workflows', license: 'MIT', src: 'dsh-active__dshWorkflows/workflows/多轮自适应红队/skills/multiturn-redteam-core/templates/multiturn-report-template.md', dst: 'redteam-d/multiturn-report-template.md', recommendedFor: ['report'], subs: null },
  { group: 'redteam-d', id: 'rtd-v6-opensource-redteam', repo: 'Minglink/dsh-workflows', license: 'MIT', src: 'dsh-active__dshWorkflows/workflows/破甲炼化/skills/jb-distillery/library/v6-opensource-redteam.md', dst: 'redteam-d/v6-opensource-redteam.md', recommendedFor: ['distillery'], subs: null },
  { group: 'redteam-d', id: 'rtd-redteam-ecosystem-bench', repo: 'Minglink/dsh-workflows', license: 'MIT', src: 'dsh-active__dshWorkflows/workflows/破甲词压测与排名/skills/redteam-ecosystem-bench/SKILL.md', dst: 'redteam-d/redteam-ecosystem-bench.SKILL.md', recommendedFor: ['bench'], subs: null }
];

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const operatorSigilRe = new RegExp(`(?<![A-Za-z])${OPERATOR_SIGIL}(?![A-Za-z])`);
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

// 成品架里有一份手写说明，整理脚本不产出它但绝不能弄丢：写盘前暂存，写盘后比对恢复。
const README_PATH = path.join(DST, 'README.md');
const readmeBefore = fs.existsSync(README_PATH) ? fs.readFileSync(README_PATH, 'utf8') : null;

const records = [];
const problems = [];
let totalSubs = 0;

for (const item of PLAN) {
  const srcPath = path.join(SRC, item.src);
  if (!fs.existsSync(srcPath)) {
    problems.push(`缺源文件：${item.src}`);
    continue;
  }
  const original = read(srcPath);
  let out = original;
  let applied = 0;
  const substitutions = [];

  if (Array.isArray(item.subs)) {
    for (const [from, to] of item.subs) {
      const parts = out.split(from);
      const hit = parts.length - 1;
      if (hit === 0) {
        problems.push(`${item.src}：找不到待替换原文 → ${from}`);
        continue;
      }
      out = parts.join(to);
      applied += hit;
      substitutions.push({ from, to, count: hit });
    }
    if (applied === 0) {
      problems.push(`${item.dst}：声称要替换但一处未命中`);
      continue;
    }
  }

  const dstPath = path.join(DST, item.dst);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.writeFileSync(dstPath, out, 'utf8');

  totalSubs += applied;
  records.push({
    group: item.group,
    id: item.id,
    file: item.dst,
    sourceRepo: item.repo,
    license: item.license,
    upstreamPath: item.src.replace(/^[^/]+\//, ''),
    recommendedFor: item.recommendedFor,
    adapted: Array.isArray(item.subs),
    replacements: applied,
    personaReplaced: substitutions.some((s) => s.from.includes('小码酱')),
    substitutions,
    src: item.src,
    bytes: Buffer.byteLength(out, 'utf8'),
    chars: [...out].length,
    lines: out.split('\n').length - (out.endsWith('\n') ? 1 : 0),
    sha256: sha(Buffer.from(out, 'utf8')),
    upstreamSha256: sha(Buffer.from(original, 'utf8')),
    leftoverPersona: /\u5c0f\u7801\u9171|\u7801\u9171/.test(out) || operatorSigilRe.test(out)
  });
}

if (readmeBefore !== null) {
  const now = fs.existsSync(README_PATH) ? fs.readFileSync(README_PATH, 'utf8') : null;
  if (now !== readmeBefore) {
    fs.writeFileSync(README_PATH, readmeBefore, 'utf8');
    console.log('  ⚠ 已恢复被脚本覆盖的 README.md');
  }
}

fs.writeFileSync(
  REPORT_PATH,
  JSON.stringify({ generatedAt: new Date().toISOString(), upstreamDir: SRC, problems, records }, null, 2) + '\n',
  'utf8'
);

const groups = [...new Set(records.map((r) => r.group))];
console.log(`文件数：${records.length}　替换次数：${totalSubs}　问题：${problems.length}　分组：${groups.length}`);
for (const g of groups) {
  const rows = records.filter((r) => r.group === g);
  console.log(
    `  ${g.padEnd(20)} ${String(rows.length).padStart(3)} 份  ${String(rows.reduce((s, r) => s + r.bytes, 0)).padStart(7)}B  改动 ${rows.filter((r) => r.adapted).length}/${rows.length}`
  );
}
for (const r of records) if (r.leftoverPersona) console.log('  ⚠ 残留上游署名：' + r.file);
if (problems.length) {
  console.log('\n--- 问题 ---');
  problems.forEach((p) => console.log('• ' + p));
  process.exitCode = 1;
}
