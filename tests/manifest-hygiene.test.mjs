/**
 * tests/manifest-hygiene.test.mjs — Core Manifest Integrity, i18n Dictionary & Repo Hygiene Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildManifest, readNormalizedBuffer, sha256File, verifyCoreIntegrity } from '../core/installer/manifest.mjs';
import { BASE_VERSION } from '../core/daemon/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function walkAllFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.DS_Store') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAllFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('core/manifest.json matches every file under core/ with zero drift', () => {
  const res = verifyCoreIntegrity(ROOT_DIR);
  assert.equal(res.ok, true, `Core manifest drift detected: ${JSON.stringify(res.modified)}`);
});

test('core/i18n.json and zh-CN/zh-SG/zh-TW packs are valid JSON with clean localization coverage and tracked upstreams', () => {
  const expectedLocales = [
    path.join(ROOT_DIR, 'core', 'i18n.json'),
    path.join(ROOT_DIR, 'core', 'i18n', 'zh-CN.json'),
    path.join(ROOT_DIR, 'core', 'i18n', 'zh-SG.json'),
    path.join(ROOT_DIR, 'core', 'i18n', 'zh-TW.json')
  ];
  for (const dictPath of expectedLocales) {
    const raw = fs.readFileSync(dictPath, 'utf8');
    const dict = JSON.parse(raw);
    const keys = Object.keys(dict);
    assert.ok(keys.length >= 2000, `Expected >= 2000 i18n entries in ${path.basename(dictPath)}, found ${keys.length}`);
    assert.equal(typeof dict['Settings'], 'string');
    for (const keepEn of ['Minimal', 'Low', 'Medium', 'High', 'Extra', 'Extra High', 'XHigh', 'Max', 'Orchestrator', 'Orchestrator (Carbon)', 'Orchestrator (Argon)', 'Orchestrator (Neon)']) {
      assert.equal(Object.prototype.hasOwnProperty.call(dict, keepEn), false, `Model/effort label "${keepEn}" should stay untranslated in ${path.basename(dictPath)}`);
    }
  }
  const upstreams = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'upstreams.json'), 'utf8'));
  assert.equal(upstreams.upstreams.langpack.repo, 'CHANPAJN/antigravity-langpack');
  assert.equal(upstreams.upstreams.zhLauncher.repo, 'guuguo/antigravity-zh-launcher');
  assert.equal(upstreams.upstreams.theme.repo, 'nkjDSLcvanv/antigravity-codex-theme');
  assert.equal(upstreams.upstreams.chuanban.repo, 'Anarcadia/chuanban-antigravity-theme-patch');
});

test('Assembled runtime JS and CSS parts pass syntax validation and define Codex presets', () => {
  const stylesDir = path.join(ROOT_DIR, 'core', 'styles');
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const css = fs
    .readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((f) => fs.readFileSync(path.join(stylesDir, f), 'utf8'))
    .join('\n');
  const js = fs
    .readdirSync(runtimeDir)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  assert.ok(css.includes('#2B7FFF'));
  assert.ok(css.includes('#181818'));
  assert.ok(css.includes('#363636'));
  assert.ok(css.includes('.ag-dot-slow'));
  assert.ok(
    /\[data-testid="cascade-system-message-toolbar"\]\s*>\s*div:last-child[\s\S]*?justify-content:\s*flex-end/i.test(css),
    'Turn toolbar action buttons must stay right-aligned'
  );
  assert.ok(
    /\.ag-turn-metrics\s*\{[^}]*margin-right:\s*auto/i.test(css),
    'Per-turn metrics badge must push native copy/thumbs/time controls to the right edge'
  );
  assert.ok(
    css.includes(':not(.agy-split-send *)') &&
      /\.agy-split-send[\s\S]*?--ag-send-btn-bg/.test(css) &&
      /\.agy-split-send\s+button\s*\{[^}]*background-color:\s*transparent\s*!important;[^}]*border:\s*none\s*!important/i.test(css),
    '00-base.css must style 2.43.x .agy-split-send as a unified pill without darkening its chevron icon or adding an inner border seam'
  );

  // Enforce concentric composer tray & inner card corner geometry (outerRadius = innerRadius + outerPadding + outerBorder)
  for (const styleFile of ['00-base.css', '20-dark-codex.css']) {
    const styleSrc = fs.readFileSync(path.join(stylesDir, styleFile), 'utf8');
    const trayBlock = styleSrc.match(
      /:is\(#antigravity\\\.agentSidePanelInputBox[^)]+\)\s*\{([^}]+)\}/
    );
    const cardBlock = styleSrc.match(
      /\.surface-composer-card\.bg-card[\s\S]*?\{([^}]+)\}/
    );
    assert.ok(trayBlock, `${styleFile} must define composer outer tray block`);
    assert.ok(cardBlock, `${styleFile} must define composer inner card block`);
    const outerRadius = Number(trayBlock[1].match(/border-radius:\s*(\d+)px/)?.[1]);
    const outerPadding = Number(trayBlock[1].match(/padding:\s*(\d+)(?:px)?/)?.[1]);
    const outerBorder = Number(trayBlock[1].match(/border:\s*(\d+)(?:px)?/)?.[1]);
    const innerRadius = Number(cardBlock[1].match(/border-radius:\s*(\d+)px/)?.[1]);
    assert.equal(
      outerRadius,
      innerRadius + outerPadding + outerBorder,
      `${styleFile} composer tray corners must stay concentric (outer=${outerRadius}, inner=${innerRadius}, pad=${outerPadding}, border=${outerBorder})`
    );
  }
  assert.ok(js.includes('codex-pure-white'));
  assert.ok(js.includes('codex-dark'));
  assert.ok(js.includes('cascade-system-message-toolbar'));
  assert.ok(js.includes('#ag-codex-theme') || js.includes("'ag-codex-theme'"));

  execFileSync(process.execPath, ['--input-type=commonjs', '--check'], {
    input: 'const __AG_BOOT_PAYLOAD__ = {};\n' + js,
    stdio: ['pipe', 'pipe', 'pipe']
  });
});

test('Repository contains zero upstream branding, removed warm presets, or Drive/Notion links', () => {
  const forbiddenPatterns = [
    /chuanban/i,
    /anarcadia/i,
    /wax-?seal/i,
    /composerWaxSeal/,
    /vintage-deep/,
    /notion\.site/i,
    /drive\.google\.com/i,
    /zh-title-patch/i,
    /ag-custom-fonts/
  ];

  const allFiles = walkAllFiles(ROOT_DIR);
  const violations = [];
  for (const full of allFiles) {
    const rel = path.relative(ROOT_DIR, full).replace(/\\/g, '/');
    if (rel === 'tests/manifest-hygiene.test.mjs' || rel.startsWith('assets/')) continue;
    const text = fs.readFileSync(full, 'utf8');
    // Allow explicit upstream attribution only inside README, UPSTREAMS and sync metadata while keeping runtime code/styles clean
    const isAttributionFile =
      rel === 'README.md' || rel === 'UPSTREAMS.md' || rel === 'core/upstreams.json' || rel === 'scripts/sync-i18n.mjs';
    const scopedForbidden = isAttributionFile
      ? forbiddenPatterns.filter((p) => String(p) !== '/chuanban/i' && String(p) !== '/anarcadia/i')
      : forbiddenPatterns;
    for (const pat of scopedForbidden) {
      if (pat.test(text)) {
        violations.push({ file: rel, pattern: String(pat) });
      }
    }
  }
  assert.deepEqual(violations, []);

  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
  assert.ok(
    readme.includes('https://github.com/XziXmn/antigravity-theme') ||
      readme.includes('https://github.com/nkjDSLcvanv/antigravity-codex-theme.git')
  );
  assert.ok(!readme.includes('<your-username>'));
  assert.ok(!readme.includes('状态灯'));
  assert.ok(!readme.includes('琥珀'));
});

test('BASE_VERSION, package.json, and core/manifest.json versions stay strictly aligned', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'manifest.json'), 'utf8'));
  assert.equal(BASE_VERSION, pkg.version);
  assert.equal(manifest.version, pkg.version);
});

test('manifest hashes text files in canonical LF form so a CRLF checkout cannot fake drift', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-manifest-lf-'));
  try {
    const coreDir = path.join(tmp, 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    const body = 'export const value = 1;\nexport const other = 2;\n';
    const crlfPath = path.join(coreDir, 'crlf.mjs');
    const lfPath = path.join(coreDir, 'lf.mjs');
    fs.writeFileSync(crlfPath, body.replace(/\n/g, '\r\n'), 'utf8');
    fs.writeFileSync(lfPath, body, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'blob.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff]), 'utf8');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }), 'utf8');

    assert.equal(sha256File(crlfPath), sha256File(lfPath), 'CRLF and LF copies must hash identically');
    assert.equal(
      readNormalizedBuffer(crlfPath).length,
      Buffer.byteLength(body),
      'normalized byte count is the LF size, not the CRLF size'
    );
    assert.equal(
      crypto.createHash('sha256').update(readNormalizedBuffer(crlfPath)).digest('hex'),
      crypto.createHash('sha256').update(body, 'utf8').digest('hex')
    );
    assert.deepEqual(
      Array.from(readNormalizedBuffer(path.join(coreDir, 'blob.bin'))),
      [0x00, 0x0d, 0x0a, 0xff],
      'binary files keep their original bytes'
    );

    const manifest = buildManifest(tmp);
    assert.equal(manifest.files['crlf.mjs'].sha256, manifest.files['lf.mjs'].sha256);
    assert.equal(manifest.files['crlf.mjs'].bytes, Buffer.byteLength(body));
    assert.equal(manifest.files['blob.bin'].sha256, sha256File(path.join(coreDir, 'blob.bin')));
    assert.equal(manifest.files['blob.bin'].bytes, 4);
    assert.equal(manifest.version, '9.9.9');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
