/**
 * tests/usage-quota-pool.test.mjs — Quota pool attribution for native vs gateway models
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyModelQuotaPool } from '../core/daemon/usage-analytics.mjs';

test('classifyModelQuotaPool keeps gateway models out of the official Gemini / Claude-GPT pools', () => {
  // An external id mentioning "flash" is still an external id: billing belongs to the gateway.
  assert.equal(classifyModelQuotaPool('wb2api/deepseek-v4.1-flash:max'), 'other');
  assert.equal(classifyModelQuotaPool('provider/claude-sonnet-4'), 'other');
  assert.equal(classifyModelQuotaPool('openrouter/gpt-oss-120b'), 'other');
  assert.equal(classifyModelQuotaPool('ag-mp-4f6b490ff8-ultra'), 'other');
  assert.equal(classifyModelQuotaPool('ag-ext-deepseek-v4'), 'other');

  // A prettified gateway label keeps the vendor word ("Flash"), so attribution must also consult
  // the raw answered id; without it the turn silently consumed the official Gemini pool.
  assert.equal(
    classifyModelQuotaPool(
      'DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)',
      'commandcode-plan/deepseek/deepseek-v4.1-flash:max'
    ),
    'other'
  );
  // Even with no raw id, the external vendor name alone must not be mistaken for an official model.
  assert.equal(classifyModelQuotaPool('DeepSeek V4.1 Flash (latest) · Command Code Plan (Max)'), 'other');

  // Native Antigravity models keep their existing attribution.
  assert.equal(classifyModelQuotaPool('Gemini 4 Neon (High)'), 'gemini');
  assert.equal(classifyModelQuotaPool('gemini-3.8-flash-medium'), 'gemini');
  assert.equal(classifyModelQuotaPool('Gemini 4 Hydrogen (Extra High)'), 'gemini');
  assert.equal(classifyModelQuotaPool('Claude Sonnet 5.5 (Medium)'), 'claude-gpt');
  assert.equal(classifyModelQuotaPool('GPT-OSS 120B (Medium)'), 'claude-gpt');

  assert.equal(classifyModelQuotaPool(''), 'other');
  assert.equal(classifyModelQuotaPool('some-unknown-model'), 'other');
});
