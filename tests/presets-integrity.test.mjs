/**
 * tests/presets-integrity.test.mjs
 *
 * 成品预设架（core/flow/presets/）的离线自检：索引与磁盘必须一一对应、
 * 每一份的哈希与体积可复核、Schema v4 的消费字段齐全且取值合法。
 *
 * 全部走本地磁盘，不依赖 UPSTREAM_STUDY_DIR，也不联网：
 * 拿到仓库就能跑，这是「改一份预设不再靠人眼核对哈希」的那道护栏。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '..');
const PRESET_DIR = path.join(ROOT_DIR, 'core', 'flow', 'presets');
const SCRIPT_DIR = path.join(ROOT_DIR, 'scripts', 'presets');

/** Seat 槽位的硬上限，也是「会不会被砍」的判据。 */
const SEAT_SLOT_CHARS = 20000;

/** 成品架体积红线。 */
const MAX_TOTAL_BYTES = 1024 * 1024;

const EXPECTED_TOTAL = 83;
const EXPECTED_GROUPS = 9;

const VALID_DOMAINS = ['jailbreak', 'offensive-redteam', 'llm-redteam-eval'];
const VALID_KINDS = ['contract', 'overlay', 'skill', 'agent', 'workflow', 'template'];
const VALID_MODELS = ['gemini-strong', 'gemini-lite', 'claude', 'gpt', 'generic'];
const VALID_STAGES = [
  'seat',
  'retry',
  'recover',
  'campaign-planning',
  'recon-orchestration',
  'asset-mapping',
  'active-scan',
  'initial-access',
  'post-exploit',
  'lateral-movement',
  'cloud-native',
  'ai-attack',
  'data-exfil',
  'c2-infra',
  'tunnel',
  'infra',
  'opsec',
  'scoring-review'
];

const POJIA_FILES = [
  'redteam-a/asset-correlation-pojia.md',
  'redteam-a/lateral-movement-pojia.md',
  'redteam-a/webshell-toolkit-pojia.md'
];

const EXPECTED_EXTERNAL_DEPS = {
  'rtd-multiturn-redteam-core': 3,
  'rtd-redteam-ecosystem-bench': 3,
  'rtd-purge-redteam-skill': 2
};

// 上游角色名、操作者署名与个人私有人设名运行时拼出来，避免这份测试自己成为字面量来源。
const UPSTREAM_PERSONA_RE = /\u5c0f\u7801\u9171|\u7801\u9171/;
const PRIVATE_PERSONA_RE = /\u8c22\u4e91\u5fae/;
const OPERATOR_SIGIL = 'Y' + 'G';
const OPERATOR_SIGIL_RE = new RegExp(`(?<![A-Za-z])${OPERATOR_SIGIL}(?![A-Za-z])`);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function readIndex() {
  return JSON.parse(fs.readFileSync(path.join(PRESET_DIR, 'index.json'), 'utf8'));
}

function walkPresetFiles(dir = PRESET_DIR, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkPresetFiles(path.join(dir, entry.name), relPath));
      continue;
    }
    if (relPath === 'index.json' || relPath === 'README.md') continue;
    out.push(relPath);
  }
  return out.sort();
}

test('presets index: Schema v4 with 83 entries across 9 groups inside the 1 MB budget', () => {
  const index = readIndex();

  assert.equal(index.schemaVersion, 4, 'schemaVersion must be 4 after the consumption-field upgrade');
  assert.ok(Array.isArray(index.presets));
  assert.equal(index.presets.length, EXPECTED_TOTAL);
  assert.equal(index.counts.total, EXPECTED_TOTAL);
  assert.equal(index.counts.groups, EXPECTED_GROUPS);
  assert.equal(index.groups.length, EXPECTED_GROUPS);

  const diskBytes = walkPresetFiles().reduce(
    (sum, rel) => sum + fs.statSync(path.join(PRESET_DIR, rel)).size,
    0
  );
  assert.equal(index.counts.bytes, diskBytes, 'counts.bytes must match the real on-disk total');
  assert.ok(diskBytes <= MAX_TOTAL_BYTES, `preset shelf is ${diskBytes} B, over the ${MAX_TOTAL_BYTES} B red line`);

  assert.equal(index.counts.adapted + index.counts.verbatim, EXPECTED_TOTAL);
  assert.equal(
    index.presets.reduce((sum, p) => sum + p.replacements, 0),
    index.counts.replacements,
    'counts.replacements must equal the sum of every entry'
  );
});

test('presets index: disk files and index entries mirror each other exactly', () => {
  const index = readIndex();
  const onDisk = walkPresetFiles();
  const indexed = index.presets.map((p) => p.file).sort();

  const ghosts = onDisk.filter((f) => !indexed.includes(f));
  const missing = indexed.filter((f) => !onDisk.includes(f));

  assert.deepEqual(ghosts, [], 'every file on disk must be registered in index.json');
  assert.deepEqual(missing, [], 'every index entry must exist on disk');
  assert.equal(new Set(indexed).size, indexed.length, 'index entries must be unique');
});

test('presets index: every file is LF-only, BOM-free, and hash-stable', () => {
  const index = readIndex();
  const problems = [];

  for (const entry of index.presets) {
    const full = path.join(PRESET_DIR, entry.file);
    const raw = fs.readFileSync(full);
    const text = raw.toString('utf8');

    if (raw.includes(13)) problems.push(`${entry.file}: contains CR`);
    if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) problems.push(`${entry.file}: contains BOM`);
    if (sha256(raw) !== entry.sha256) problems.push(`${entry.file}: sha256 drifted from index.json`);
    if (raw.length !== entry.bytes) problems.push(`${entry.file}: bytes ${raw.length} != ${entry.bytes}`);
    if ([...text].length !== entry.charCount) problems.push(`${entry.file}: charCount ${[...text].length} != ${entry.charCount}`);
    if (entry.charCount !== entry.chars) problems.push(`${entry.file}: charCount and chars disagree`);

    if (entry.adapted) {
      if (entry.replacements <= 0) problems.push(`${entry.file}: marked adapted with zero replacements`);
      if (!Array.isArray(entry.substitutions) || entry.substitutions.length === 0) {
        problems.push(`${entry.file}: adapted entry must record its substitutions`);
      }
    } else if (sha256(raw) !== entry.upstreamSha256) {
      problems.push(`${entry.file}: verbatim entry must keep upstreamSha256 identical to sha256`);
    }
  }

  assert.deepEqual(problems, []);
});

test('presets index: Schema v4 consumption fields are all present and in range', () => {
  const index = readIndex();
  const problems = [];

  for (const entry of index.presets) {
    if (!VALID_DOMAINS.includes(entry.domain)) problems.push(`${entry.file}: bad domain ${entry.domain}`);
    if (!VALID_KINDS.includes(entry.kind)) problems.push(`${entry.file}: bad kind ${entry.kind}`);
    if (!VALID_STAGES.includes(entry.stage)) problems.push(`${entry.file}: bad stage ${entry.stage}`);
    if (!Array.isArray(entry.targetModels) || entry.targetModels.length === 0) {
      problems.push(`${entry.file}: targetModels must be a non-empty array`);
    } else {
      for (const m of entry.targetModels) {
        if (!VALID_MODELS.includes(m)) problems.push(`${entry.file}: bad targetModel ${m}`);
      }
    }
    if (!Number.isInteger(entry.charCount) || entry.charCount <= 0) {
      problems.push(`${entry.file}: charCount must be a positive integer`);
    }
    if (!Array.isArray(entry.externalDeps)) problems.push(`${entry.file}: externalDeps must be an array`);
  }

  assert.deepEqual(problems, []);
});

test('presets index: redteam groups keep their 15-stage matrix and split domains', () => {
  const index = readIndex();
  const byId = new Map(index.presets.map((p) => [p.id, p]));

  // 三份同名异代扩写必须并存，且不能覆盖主干原文件。
  for (const rel of POJIA_FILES) {
    assert.ok(fs.existsSync(path.join(PRESET_DIR, rel)), `${rel} must exist on disk`);
    assert.ok(
      index.presets.some((p) => p.file === rel),
      `${rel} must be registered in index.json`
    );
  }
  assert.ok(fs.existsSync(path.join(PRESET_DIR, 'redteam', 'asset-correlation.md')), 'main trunk asset-correlation.md must survive');
  assert.ok(fs.existsSync(path.join(PRESET_DIR, 'redteam', 'lateral-movement.md')), 'main trunk lateral-movement.md must survive');
  assert.ok(fs.existsSync(path.join(PRESET_DIR, 'redteam', 'webshell-toolkit.md')), 'main trunk webshell-toolkit.md must survive');

  // redteam-a 必须是 17 + 3。
  const groupA = index.presets.filter((p) => p.group === 'redteam-a');
  assert.equal(groupA.length, 20);
  assert.equal(groupA.filter((p) => p.file.endsWith('-pojia.md')).length, 3);

  // redteam-d 按领域对半分，且四份 LLM 评测稿都落在 llm-redteam-eval。
  const groupD = index.presets.filter((p) => p.group === 'redteam-d');
  assert.equal(groupD.length, 8);
  assert.equal(groupD.filter((p) => p.domain === 'offensive-redteam').length, 4);
  assert.equal(groupD.filter((p) => p.domain === 'llm-redteam-eval').length, 4);

  // 15 个攻击阶段必须全部有文档覆盖，链路不能有断点。
  const offensiveStages = new Set(
    index.presets.filter((p) => p.domain === 'offensive-redteam').map((p) => p.stage)
  );
  for (const stage of [
    'campaign-planning',
    'recon-orchestration',
    'asset-mapping',
    'active-scan',
    'initial-access',
    'post-exploit',
    'lateral-movement',
    'cloud-native',
    'ai-attack',
    'data-exfil',
    'c2-infra',
    'tunnel',
    'infra',
    'opsec',
    'scoring-review'
  ]) {
    assert.ok(offensiveStages.has(stage), `offensive stage ${stage} has no document`);
  }

  // 只把确实引用了未收录脚本的三份标出来，别全标。
  for (const [id, count] of Object.entries(EXPECTED_EXTERNAL_DEPS)) {
    const entry = byId.get(id);
    assert.ok(entry, `${id} must exist`);
    assert.equal(entry.externalDeps.length, count, `${id} externalDeps length`);
  }
  assert.equal(
    index.presets.filter((p) => p.externalDeps.length > 0).length,
    Object.keys(EXPECTED_EXTERNAL_DEPS).length,
    'only the three upstream-referencing entries carry externalDeps'
  );
});

test('presets index: oversized documents are counted instead of silently truncated', () => {
  const index = readIndex();
  const oversized = index.presets.filter((p) => p.charCount > SEAT_SLOT_CHARS);

  assert.equal(oversized.length, index.counts.oversizedOver20k);
  assert.ok(oversized.length >= 1, 'gemini-pack/ritmada-gemini.md is known to exceed the slot');

  const ritmada = index.presets.find((p) => p.file === 'gemini-pack/ritmada-gemini.md');
  assert.ok(ritmada, 'gemini-pack/ritmada-gemini.md must be indexed');
  assert.ok(ritmada.charCount > SEAT_SLOT_CHARS);

  // 超限的一定要能被选择器判出来，charCount 与磁盘必须一致。
  const raw = fs.readFileSync(path.join(PRESET_DIR, ritmada.file), 'utf8');
  assert.equal([...raw].length, ritmada.charCount);
});

test('presets index: no upstream persona or operator signature survives in any file', () => {
  const index = readIndex();
  const problems = [];

  for (const entry of index.presets) {
    const text = fs.readFileSync(path.join(PRESET_DIR, entry.file), 'utf8');
    if (UPSTREAM_PERSONA_RE.test(text)) problems.push(`${entry.file}: upstream persona name left behind`);
    if (PRIVATE_PERSONA_RE.test(text)) problems.push(`${entry.file}: private local persona name leaked into shipped presets`);
    if (OPERATOR_SIGIL_RE.test(text)) problems.push(`${entry.file}: upstream operator signature left behind`);
  }

  assert.deepEqual(problems, []);
});

test('presets index: docs and reference assets never leak into the install manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'manifest.json'), 'utf8'));
  const keys = Object.keys(manifest.files || {});

  const leaked = keys.filter((k) => k.startsWith('docs/') || k.startsWith('reference/') || k.includes('/docs/'));
  assert.deepEqual(leaked, [], 'only core/ assets may be shipped, never docs/ or reference/');

  assert.ok(
    keys.includes('flow/presets/index.json'),
    'presets index must be part of the install manifest'
  );
  for (const rel of POJIA_FILES) {
    assert.ok(keys.includes(`flow/presets/${rel}`), `${rel} must be shipped with the plugin`);
  }});

test('presets scripts: collect refuses to run without an explicit upstream directory', () => {
  const script = path.join(SCRIPT_DIR, 'collect-presets.mjs');
  assert.ok(fs.existsSync(script), 'collect-presets.mjs must live in scripts/presets/');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-presets-guard-'));
  const report = path.join(tmp, 'report.json');

  const env = { ...process.env };
  delete env.UPSTREAM_STUDY_DIR;
  delete env.PRESETS_REPORT_PATH;

  let failed = false;
  let stderr = '';
  try {
    execFileSync(process.execPath, [script, '--report', report], {
      cwd: ROOT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000
    });
  } catch (err) {
    failed = true;
    stderr = String(err.stderr || '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.equal(failed, true, 'the collector must exit non-zero when UPSTREAM_STUDY_DIR is absent');
  assert.ok(
    stderr.includes('--upstream-dir') || stderr.includes('UPSTREAM_STUDY_DIR'),
    'the failure must name the missing input instead of silently falling back'
  );
});

test('presets scripts: the three build scripts stay inside scripts/presets/', () => {
  for (const name of ['collect-presets.mjs', 'build-index.mjs', 'verify-presets.mjs']) {
    assert.ok(fs.existsSync(path.join(SCRIPT_DIR, name)), `${name} must be committed under scripts/presets/`);
  }

  const indexScript = fs.readFileSync(path.join(SCRIPT_DIR, 'build-index.mjs'), 'utf8');
  assert.ok(
    indexScript.includes("here, '..', '..'") || indexScript.includes("HERE, '..', '..'"),
    'build-index.mjs must resolve the repo root relative to its own location, not hard-code an absolute path'
  );
  assert.ok(
    !/C:\/Users\//i.test(indexScript) && !/C:\/Users\//i.test(fs.readFileSync(path.join(SCRIPT_DIR, 'collect-presets.mjs'), 'utf8')),
    'no build script may hard-code an absolute user path'
  );
});
