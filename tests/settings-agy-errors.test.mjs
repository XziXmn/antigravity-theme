/**
 * tests/settings-agy-errors.test.mjs — Prompt-suggestion model recommendation,
 * AGY worker error banner i18n coverage, and settings UI structural guards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROMPT_SUGGESTION_MODEL,
  parseAgyModelsOutput,
  pickLightweightModelFromFamilies
} from '../core/daemon/prompt-suggest.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS_PATH = path.join(ROOT_DIR, 'core', 'runtime', '75-settings-ui.js');
const settingsSrc = fs.readFileSync(SETTINGS_PATH, 'utf8');

function extractFunctionBody(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `must define ${name}()`);
  let depth = 0;
  let seenBrace = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      depth += 1;
      seenBrace = true;
    } else if (ch === '}') {
      depth -= 1;
      if (seenBrace && depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unterminated body for ${name}()`);
}

const CATALOG_WITH_HYDROGEN = [
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)'
].join('\n');

test('parseAgyModelsOutput marks exactly one recommended family and prefers Gemini 4 Hydrogen', () => {
  const families = parseAgyModelsOutput(CATALOG_WITH_HYDROGEN);
  assert.ok(families.length >= 3, 'must parse all families');

  const recommended = families.filter((f) => f.recommended);
  assert.equal(recommended.length, 1, 'exactly one family may carry the recommended badge');
  assert.equal(families[0].name, 'Gemini 4 Hydrogen', 'recommended family must sort first');
  assert.equal(recommended[0].name, 'Gemini 4 Hydrogen');

  const hydrogen = families.find((f) => f.name === 'Gemini 4 Hydrogen');
  assert.equal(hydrogen.defaultEffort, 'Low', 'recommended family defaults to Low effort');
  assert.deepEqual(
    hydrogen.efforts.map((e) => e.label),
    ['Low', 'Medium', 'High'],
    'efforts must be ordered by rank'
  );

  const flash = families.find((f) => f.name === 'Gemini 3.8 Flash');
  assert.equal(flash.recommended, false, 'Flash must not compete for the recommended badge');
});

test('parseAgyModelsOutput falls back to another lightweight family when Hydrogen is absent', () => {
  const families = parseAgyModelsOutput(
    ['gemini-3.8-flash-low\tGemini 3.8 Flash (Low)', 'gemini-4-neon-medium\tGemini 4 Neon (Medium)'].join('\n')
  );
  const recommended = families.filter((f) => f.recommended);
  assert.equal(recommended.length, 1);
  // A single-variant family keeps its full display name (including the effort suffix)
  // because parseAgyModelsOutput only strips the suffix when several efforts collapse.
  assert.match(recommended[0].name, /^Gemini 3\.8 Flash/, 'Flash is the next preferred lightweight family');
  assert.equal(families[0], recommended[0], 'recommended family must sort first');

  const carbonOnly = parseAgyModelsOutput('gemini-4-carbon-medium\tGemini 4 Carbon (Medium)');
  assert.equal(
    carbonOnly.filter((f) => f.recommended).length,
    0,
    'a catalogue without a known lightweight family must not fake a recommendation'
  );

  const legacyFlash = parseAgyModelsOutput('gemini-2.5-flash-medium\tGemini 2.5 Flash (Medium)');
  assert.equal(legacyFlash.filter((f) => f.recommended).length, 1, 'older Flash families still get badged');
});

test('pickLightweightModelFromFamilies never returns a non-existent model id', () => {
  const families = parseAgyModelsOutput(CATALOG_WITH_HYDROGEN);
  const picked = pickLightweightModelFromFamilies(families);
  assert.equal(picked, DEFAULT_PROMPT_SUGGESTION_MODEL, 'Hydrogen Low wins when present');

  const fallbackPick = pickLightweightModelFromFamilies([]);
  assert.equal(fallbackPick, DEFAULT_PROMPT_SUGGESTION_MODEL, 'empty catalogue still yields the default id');
});

test('every AGY error-state locale exposes the full set of new banner keys', () => {
  const sandbox = {
    PATCH_VERSION: 'v1.5.8',
    uiState: { config: { modules: { i18n: true }, i18nLocale: 'zh-CN' } }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      'const PATCH_LOCALE_KEY = "i18nLocale";',
      extractFunctionBody(settingsSrc, 'getActiveLocale'),
      extractFunctionBody(settingsSrc, 'getStrings'),
      'this.stringsFor = (loc) => { uiState.config.modules.i18n = true; uiState.config.i18nLocale = loc; return getStrings(); };'
    ].join('\n'),
    sandbox
  );

  const required = [
    'agyModelInvalid',
    'agyAuthNeeded',
    'agyWorkerErr',
    'agyModelInvalidPre',
    'agyModelInvalidPost',
    'agyAuthNeededDesc',
    'agyWorkerErrDesc',
    'agyRefreshModelsBtn',
    'agyRetryBtn',
    'agyRechecking'
  ];

  for (const loc of ['zh-TW', 'zh-CN', 'en']) {
    const dict = sandbox.stringsFor(loc);
    for (const key of required) {
      assert.equal(typeof dict[key], 'string', `${loc} must define ${key}`);
      assert.ok(dict[key].trim().length > 0, `${loc}.${key} must not be empty`);
    }
    assert.match(dict.suggestModelDescPost, /Gemini 4 Hydrogen Low/, `${loc} must recommend Hydrogen Low`);
  }

  assert.notEqual(sandbox.stringsFor('zh-CN').agyRetryBtn, sandbox.stringsFor('en').agyRetryBtn);
});

test('escHtml neutralises markup coming from model ids and worker stderr', () => {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext([extractFunctionBody(settingsSrc, 'escHtml'), 'this.esc = escHtml;'].join('\n'), sandbox);

  const payload = '<img src=x onerror=alert(1)>';
  const escaped = sandbox.esc(payload);
  assert.equal(escaped, '&lt;img src=x onerror=alert(1)&gt;');
  assert.doesNotMatch(escaped, /<img/i);
  assert.equal(sandbox.esc(`"quoted" & <tag>`), '&quot;quoted&quot; &amp; &lt;tag&gt;');
  assert.equal(sandbox.esc(null), '');
});

test('settings UI renders the AGY error banner on both the full and the fast in-place path', () => {
  const bannerCount = (settingsSrc.match(/ag-s-agy-error-banner/g) || []).length;
  assert.ok(bannerCount >= 2, 'banner container must exist in the template and the fast-sync branch');

  assert.match(settingsSrc, /function renderPane\(/);
  assert.match(settingsSrc, /agyMissing/);
  assert.match(settingsSrc, /agyHasErr/);
  assert.match(settingsSrc, /const agyErrCode\s*=/);
  assert.match(settingsSrc, /__ag_html/, 'fast in-place sync must diff banner HTML before writing');
  assert.match(settingsSrc, /role="status"/, 'banner must be announced politely');

  // workerStatus precedence: missing agy beats a disabled toggle, errors beat the warming label.
  assert.match(settingsSrc, /if\s*\(agyMissing\)\s*\{[\s\S]{0,80}workerStatus\s*=\s*'missing'/);
  assert.match(settingsSrc, /else\s+if\s*\(agyHasErr\)\s*\{[\s\S]{0,80}workerStatus\s*=\s*'error'/);
});

test('status poller stops hammering a halted AGY worker but keeps polling transient errors', () => {
  const body = extractFunctionBody(settingsSrc, 'syncStatusPoller');
  assert.match(body, /agyHaltedWithErr/);
  assert.match(body, /invalid_model/);
  assert.match(body, /!agyHaltedWithErr/, 'needPoll must exclude the halted state');
  assert.match(body, /errorCode === 'auth'/);
  assert.match(body, /starting/);
  assert.match(body, /warmed/);
});

test('retry button asks for a model refresh only when the model itself is invalid', () => {
  assert.match(settingsSrc, /ag-s-retry-agy/);
  const idx = settingsSrc.indexOf("'#ag-s-retry-agy'");
  assert.ok(idx > 0, 'retry button must have a click handler');
  const handler = settingsSrc.slice(idx, idx + 900);
  assert.match(handler, /invalid_model/);
  assert.match(handler, /includeModels/);
  assert.match(handler, /refreshModels:\s*true/);
});

test('updateRefreshSpin keeps the retry button label and disabled state in sync', () => {
  const body = extractFunctionBody(settingsSrc, 'updateRefreshSpin');
  assert.match(body, /ag-s-retry-agy/);
  assert.match(body, /agyRechecking/);
  assert.match(body, /agyRefreshModelsBtn/);
  assert.match(body, /agyRetryBtn/);
  assert.match(body, /getStrings\(\)/, 'locale lookup must call the real getStrings() helper');
  assert.doesNotMatch(body, /\bcopy\s*\(/, 'copy() is not defined in this bundle and would throw at runtime');
});
