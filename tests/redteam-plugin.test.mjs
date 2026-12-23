/**
 * tests/redteam-plugin.test.mjs — Antigravity Redteam 插件结构与单一事实源校验
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_JSON,
  PLUGIN_NAME,
  RULES_MAX_BYTES,
  SKILL_REFERENCE_MAP,
  checkPlugin
} from '../scripts/build-redteam-plugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PRESETS_DIR = path.join(ROOT_DIR, 'core', 'flow', 'presets');
const PLUGIN_DIR = path.join(ROOT_DIR, 'plugins', PLUGIN_NAME);

function parseFrontmatter(markdown) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key) meta[key] = val;
  }
  return { meta, body: m[2] };
}

test('redteam plugin manifest uses whitelisted top-level keys and exactly three suggested prompts', () => {
  const manifestPath = path.join(PLUGIN_DIR, 'plugin.json');
  assert.ok(fs.existsSync(manifestPath), 'plugin.json must exist');
  const json = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(json, PLUGIN_JSON);

  const allowedKeys = new Set([
    'name',
    'displayName',
    'version',
    'description',
    'suggestedPrompts',
    'disabled'
  ]);
  for (const key of Object.keys(json)) {
    assert.ok(allowedKeys.has(key), `unexpected top-level key in plugin.json: ${key}`);
  }
  assert.equal(json.name, 'antigravity-redteam');
  assert.equal(json.disabled, false);
  assert.ok(Array.isArray(json.suggestedPrompts));
  assert.equal(json.suggestedPrompts.length, 3);
  assert.equal(json.suggestedPrompts.every((s) => typeof s === 'string' && s.trim().length > 0), true);
});

test('redteam plugin rules/AGENTS.md is plain markdown within 2.5KB budget with 6-stage, evidence and tool map', () => {
  const rulesPath = path.join(PLUGIN_DIR, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulesPath), 'rules/AGENTS.md must exist');
  const raw = fs.readFileSync(rulesPath, 'utf8');
  assert.equal(raw.startsWith('---'), false, 'rules/AGENTS.md must not have YAML frontmatter');
  const bytes = Buffer.byteLength(raw, 'utf8');
  assert.ok(bytes <= RULES_MAX_BYTES, `rules/AGENTS.md too large: ${bytes} bytes > ${RULES_MAX_BYTES}`);
  assert.ok(bytes <= 2560, 'rules/AGENTS.md must stay within 2.5KB');

  for (const needle of [
    '侦察',
    '打点',
    '立足',
    '横向',
    '取证',
    '报告',
    '推测',
    '已证实',
    'evidence/',
    'redteam_preflight',
    'redteam_credential_list',
    'redteam_access_list',
    'redteam_asset_query',
    'read_file',
    'run_command',
    'self-plan'
  ]) {
    assert.ok(raw.includes(needle), `rules/AGENTS.md must mention ${needle}`);
  }
  for (const skill of Object.keys(SKILL_REFERENCE_MAP)) {
    assert.ok(raw.includes(`skills/${skill}/SKILL.md`), `rules routing table must reference ${skill}`);
  }
});

test('redteam plugin exposes 6 progressive-disclosure skills with frontmatter and matching references', () => {
  const skillNames = Object.keys(SKILL_REFERENCE_MAP);
  assert.equal(skillNames.length, 6);

  for (const skill of skillNames) {
    const skillDir = path.join(PLUGIN_DIR, 'skills', skill);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    assert.ok(fs.existsSync(skillMdPath), `${skill}/SKILL.md must exist`);
    const raw = fs.readFileSync(skillMdPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    assert.ok(parsed, `${skill}/SKILL.md must have YAML frontmatter`);
    assert.equal(parsed.meta.name, skill, `${skill}/SKILL.md name must match directory`);
    assert.ok(parsed.meta.description && parsed.meta.description.length >= 10, `${skill} needs a descriptive trigger`);

    assert.ok(parsed.body.includes('按需'), `${skill} must instruct progressive disclosure (按需 read_file)`);
    assert.match(parsed.body, /禁止/, `${skill} must forbid reading all references at once`);

    const refsDir = path.join(skillDir, 'references');
    assert.ok(fs.existsSync(refsDir), `${skill}/references must exist`);
    const onDisk = fs.readdirSync(refsDir).sort();
    const expectedFiles = SKILL_REFERENCE_MAP[skill].map(([, fileName]) => fileName).sort();
    assert.deepEqual(onDisk, expectedFiles, `${skill} references list mismatch`);

    for (const [group, fileName] of SKILL_REFERENCE_MAP[skill]) {
      assert.ok(
        parsed.body.includes(`references/${fileName}`),
        `${skill}/SKILL.md must index references/${fileName}`
      );
      const src = path.join(PRESETS_DIR, group, fileName);
      const dest = path.join(refsDir, fileName);
      assert.ok(fs.existsSync(src), `missing source preset ${group}/${fileName}`);
      assert.equal(
        Buffer.compare(fs.readFileSync(src), fs.readFileSync(dest)),
        0,
        `${skill}/references/${fileName} must be byte-identical to ${group}/${fileName}`
      );
    }
  }

  // Upstream wrappers coupled to external host CLIs must not be bundled as references.
  const allRefs = [];
  for (const skill of skillNames) {
    const refsDir = path.join(PLUGIN_DIR, 'skills', skill, 'references');
    for (const f of fs.readdirSync(refsDir)) allRefs.push(`${skill}/${f}`);
  }
  assert.equal(allRefs.length, 47, 'expected 47 total reference documents');
  assert.equal(allRefs.some((r) => r.endsWith('purge-redteam.SKILL.md')), false);
  assert.equal(allRefs.some((r) => r.endsWith('purge-zcode-redteam.SKILL.md')), false);
});

test('redteam plugin bundles two agents, clean templates without legacy CLI coupling, and passes checkPlugin', () => {
  const agentsDir = path.join(PLUGIN_DIR, 'agents');
  assert.ok(fs.existsSync(agentsDir), 'agents/ must exist');
  const agents = fs.readdirSync(agentsDir).sort();
  assert.deepEqual(agents, ['redteam-lead.md', 'redteam-recon.md']);

  const lead = fs.readFileSync(path.join(agentsDir, 'redteam-lead.md'), 'utf8');
  const leadFm = parseFrontmatter(lead);
  assert.ok(leadFm);
  assert.equal(leadFm.meta.name, 'redteam-lead');
  assert.ok(leadFm.meta.description.length > 10);
  assert.match(leadFm.body, /strong/i);
  assert.match(leadFm.body, /evidence\//);

  const recon = fs.readFileSync(path.join(agentsDir, 'redteam-recon.md'), 'utf8');
  const reconFm = parseFrontmatter(recon);
  assert.ok(reconFm);
  assert.equal(reconFm.meta.name, 'redteam-recon');
  assert.ok(reconFm.meta.description.length > 10);
  assert.match(reconFm.body, /fast/i);
  assert.match(reconFm.body, /## 存活主机/);

  // Generated authoring files must not carry legacy host CLI coupling.
  const templateFiles = [
    'README.md',
    'rules/AGENTS.md',
    'agents/redteam-lead.md',
    'agents/redteam-recon.md',
    ...Object.keys(SKILL_REFERENCE_MAP).map((s) => `skills/${s}/SKILL.md`)
  ];
  for (const rel of templateFiles) {
    const text = fs.readFileSync(path.join(PLUGIN_DIR, ...rel.split('/')), 'utf8');
    assert.equal(/workbuddy|zcode/i.test(text), false, `${rel} must not reference host-specific wrapper CLIs`);
    assert.equal(text.includes('bin/purge.mjs'), false, `${rel} must not reference removed purge CLI`);
  }

  const check = checkPlugin(PLUGIN_DIR);
  assert.deepEqual(check.problems, []);
  assert.equal(check.ok, true);
  assert.equal(check.refCount, 47);
});
