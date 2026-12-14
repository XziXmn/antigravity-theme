import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';

import {
  DEFAULT_MAGPIE_CONFIG,
  EFFORT_LABELS,
  EFFORT_ORDER,
  MAGPIE_PLACEHOLDER_MAX,
  MAGPIE_PLACEHOLDER_START,
  buildMagpieCatalogIndex,
  createMagpieBridge,
  discoverMagpieGateway,
  injectMagpieModelsIntoAvailableModels,
  isMagpieModelId,
  magpieBaseKeyForModel,
  magpieOrchKeyForModel,
  normalizeMagpieConfig,
  probeMagpieGateway,
  resolveMagpieRouteForRequest,
  sanitizeMagpiePatch
} from '../core/flow/magpie-client.mjs';
import { classifyModelLane, detectPlanExecuteTurnRole, extractNativeOrchestratorMeta } from '../core/flow/plan-execute.mjs';
import {
  SKIP_THOUGHT_SIGNATURE,
  buildMagpieV1BetaUrl,
  callMagpieCountTokens,
  invokeMagpieWithQueue,
  isQuotaOrFailoverError,
  isUnsupportedOpenAIPattern,
  patchFunctionCallSignaturesInChunk,
  sanitizeGeminiToolsForUpstream,
  sanitizeJsonSchemaNumbers,
  sanitizeToolSchema,
  sanitizeToolSchemaDetailed,
  SCHEMA_DIALECT_OPENAI,
  SCHEMA_DIALECT_GEMINI,
  SCHEMA_DIALECT_ANTHROPIC,
  SCHEMA_DIALECT_JSON,
  normalizeToolSchema,
  findSchemaMisfits,
  findSchemaViolations,
  isUnsupportedRE2Pattern,
  normalizeFunctionDeclarations,
  DECLARATION_SCHEMA_CHANNELS,
  testMagpieModel,
  unwrapV1InternalForMagpie
} from '../core/flow/magpie-bridge.mjs';
import { createFlowProxyServer } from '../core/flow/proxy.mjs';
import { createFlowSessionStore } from '../core/flow/sessions.mjs';
import { createLanguageServerClient, parseUserStatusQuota } from '../core/daemon/ls-client.mjs';
import { patchNeedsFullReinject } from '../core/daemon/cdp-bridge.mjs';
import { ensureThoughtSignatures } from '../core/flow/purify.mjs';

function makeMockRes() {
  const res = new PassThrough();
  res.statusCode = 0;
  res.headers = {};
  res.headersSent = false;
  res.destroyed = false;
  const chunks = [];
  res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = headers;
    res.headersSent = true;
  };
  res.getText = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

const SAMPLE_MODELS = [
  {
    id: 'codex/gpt-6.2-sol',
    displayName: 'GPT-6.2-Sol · Codex',
    ownedBy: 'codex',
    contextWindow: 500000,
    maxOutputTokens: 128000,
    reasoning: true,
    reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    supportsImages: true,
    nativeEndpoints: ['/v1/responses']
  },
  {
    id: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
    displayName: 'DeepSeek V4.1 Flash',
    ownedBy: 'commandcode-plan',
    contextWindow: 1000000,
    maxOutputTokens: 200000,
    reasoning: true,
    reasoningLevels: ['none', 'low', 'high', 'max'],
    supportsImages: false,
    nativeEndpoints: ['/v1/chat/completions']
  },
  {
    id: 'commandcode-plan/deepseek/deepseek-v4.1-flash-ultrafast',
    displayName: 'DeepSeek V4.1 Flash Ultrafast',
    ownedBy: 'commandcode-plan',
    contextWindow: 1048576,
    maxOutputTokens: 32768,
    reasoning: false,
    reasoningLevels: [],
    supportsImages: false,
    nativeEndpoints: ['/v1/chat/completions']
  }
];

test('normalizeMagpieConfig & sanitizeMagpiePatch validate queues and cooldown', () => {
  const norm = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425/',
    syncMode: 'selected',
    selectedModels: ['codex/gpt-6.2-sol', 'codex/gpt-6.2-sol', ''],
    executorQueue: [
      { model: 'codex/gpt-6.2-sol', effort: 'HIGH' },
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      'commandcode-plan/deepseek/deepseek-v4.1-flash',
      { model: '' }
    ],
    fallbackCooldownSec: 5,
    fallbackToNative: false
  });
  assert.equal(norm.baseUrl, 'http://127.0.0.1:3425');
  assert.equal(norm.syncMode, 'selected');
  assert.deepEqual(norm.selectedModels, ['codex/gpt-6.2-sol']);
  assert.deepEqual(norm.executorQueue, [
    { model: 'codex/gpt-6.2-sol', effort: 'high' },
    { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: '' }
  ]);
  assert.equal(norm.fallbackCooldownSec, 15);
  assert.equal(norm.fallbackToNative, false);

  // The primary model is independent of the execution chain: it is never derived from it,
  // because it is never failed over.
  assert.equal(norm.orchestratorModel, '');
  assert.equal(norm.executorModel, '');

  // A config written before the chain rework still carries its old chain, and the removed
  // subagent queue must not resurrect as a separate chain.
  const legacy = normalizeMagpieConfig({
    orchestratorModel: 'codex/gpt-6.2-sol',
    orchestratorQueue: [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash' }],
    subagentQueue: [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash-ultrafast' }]
  });
  assert.equal(legacy.orchestratorModel, 'codex/gpt-6.2-sol');
  assert.deepEqual(legacy.executorQueue, [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: '' }]);
  assert.ok(!('subagentQueue' in legacy), 'the subagent queue is gone: subagents inherit the executor chain');

  // The removed opt-in must not survive sanitisation, and the pair must round-trip.
  const pairPatch = sanitizeMagpiePatch({
    injectIntoModelPicker: false,
    orchestratorModel: '  codex/gpt-6.2-sol  ',
    executorModel: 'commandcode-plan/deepseek/deepseek-v4.1-flash'
  });
  assert.ok(!('injectIntoModelPicker' in pairPatch));
  assert.equal(pairPatch.orchestratorModel, 'codex/gpt-6.2-sol');
  assert.equal(pairPatch.executorModel, 'commandcode-plan/deepseek/deepseek-v4.1-flash');

  const patch = sanitizeMagpiePatch({ baseUrl: 'javascript:alert(1)', fallbackCooldownSec: 9999 });
  assert.equal(patch.baseUrl, '');
  assert.equal(patch.fallbackCooldownSec, 1800);
});

test('injectMagpieModelsIntoAvailableModels injects groupedModels + dedicated Magpie sort section in M1000..M1649', () => {
  const cfg = normalizeMagpieConfig({
    enabled: true,
    syncMode: 'all',
    defaultEfforts: { 'codex/gpt-6.2-sol': 'xhigh' }
  });
  const avail = {
    models: {
      'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532' },
      'gemini-pro-orchestrator-neon': {
        displayName: 'Orchestrator (Neon)',
        model: 'MODEL_PLACEHOLDER_M537',
        modelExperiments: {
          experiments: {
            'plan-execute-config': { stringValue: JSON.stringify({ executionModel: 'MODEL_PLACEHOLDER_M669' }) }
          }
        }
      },
      'gemini-flash-worker-agy': {
        displayName: 'Gemini 4 Hydrogen (Orchestrator)',
        model: 'MODEL_PLACEHOLDER_M669'
      }
    },
    groupedModels: {
      'gemini-4-neon': { displayName: 'Gemini 4 Neon', supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High' }] }
    },
    agentModelSorts: [
      { displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-pro-orchestrator-neon'] }] }
    ]
  };

  const res = injectMagpieModelsIntoAvailableModels(avail, cfg, SAMPLE_MODELS);
  assert.equal(res.mutated, true);
  assert.equal(res.stats.models, 3);
  assert.equal(res.stats.variants, 11); // 6 + 4 + 1

  const solOrchId = magpieOrchKeyForModel('codex/gpt-6.2-sol');
  assert.equal(res.data.models[solOrchId], undefined, 'no unused ag-mp-orch-* ghost entry');

  const solBase = magpieBaseKeyForModel('codex/gpt-6.2-sol');
  assert.ok(res.data.groupedModels[solBase]);
  assert.equal(res.data.groupedModels[solBase].defaultThinkingSuffix, 'xhigh');
  assert.equal(res.data.groupedModels[solBase].supportedThinkingLevels.length, 6);

  const xhighVariant = res.data.models[`${solBase}-xhigh`];
  assert.ok(xhighVariant);
  assert.equal(xhighVariant.apiProvider, 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(xhighVariant.modelProvider, 'MODEL_PROVIDER_GOOGLE');
  assert.equal(xhighVariant.tagTitle, 'Magpie');
  assert.equal(xhighVariant.quotaInfo.remainingFraction, 1);
  assert.ok(isMagpieModelId(xhighVariant.model));
  const slotNum = Number(xhighVariant.model.replace('MODEL_PLACEHOLDER_M', ''));
  assert.ok(slotNum >= MAGPIE_PLACEHOLDER_START && slotNum <= MAGPIE_PLACEHOLDER_MAX);

  assert.equal(res.data.agentModelSorts[0].groups.length, 1);
  const primaryGroup = res.data.agentModelSorts[0].groups[0];
  assert.equal(primaryGroup.modelIds[0], 'gemini-4-neon-high');
  assert.equal(primaryGroup.modelIds[1], 'gemini-pro-orchestrator-neon');
  assert.equal(primaryGroup.modelIds.length, 2 + 11);
  assert.ok(!primaryGroup.modelIds.includes(solOrchId));
  assert.ok(primaryGroup.modelIds.includes(`${solBase}-xhigh`));

  // Idempotent re-injection does not duplicate modelIds
  const res2 = injectMagpieModelsIntoAvailableModels(res.data, cfg, SAMPLE_MODELS);
  assert.equal(res2.mutated, true);
  assert.equal(res2.data.agentModelSorts[0].groups[0].modelIds.length, 2 + 11);
});

test('resolveMagpieRouteForRequest resolves a direct pick, the executor chain, and subagent inheritance', () => {
  const cfg = normalizeMagpieConfig({
    enabled: true,
    executorModel: 'codex/gpt-6.2-sol',
    executorQueue: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' }
    ]
  });
  const index = buildMagpieCatalogIndex(SAMPLE_MODELS, cfg);
  const solBase = magpieBaseKeyForModel('codex/gpt-6.2-sol');

  const direct = resolveMagpieRouteForRequest({
    modelName: `${solBase}-ultra`,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(direct.matched, true);
  assert.equal(direct.direct, true);
  assert.equal(direct.candidates[0].model, 'codex/gpt-6.2-sol');
  assert.equal(direct.candidates[0].effort, 'ultra');

  const orch = resolveMagpieRouteForRequest({
    modelName: 'MODEL_PLACEHOLDER_M669',
    isOrchestratorWorker: true,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(orch.matched, true);
  assert.equal(orch.reason, 'executor-chain');
  assert.equal(orch.candidates.length, 2);
  assert.equal(orch.candidates[1].model, 'commandcode-plan/deepseek/deepseek-v4.1-flash');

  // A subagent inherits the same chain — there is no separate subagent queue any more.
  const sub = resolveMagpieRouteForRequest({
    modelName: 'gemini-3.8-flash-low',
    isSubagent: true,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(sub.matched, true);
  assert.equal(sub.reason, 'subagent-chain');
  assert.deepEqual(
    sub.candidates.map((c) => c.model),
    orch.candidates.map((c) => c.model)
  );
});

test('the executor model answers worker turns, and a single executor adds no automatic fallback', () => {
  const cfg = normalizeMagpieConfig({
    enabled: true,
    orchestratorModel: 'codex/gpt-6.2-sol',
    executorModel: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
    executorQueue: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' }
    ]
  });
  const index = buildMagpieCatalogIndex(SAMPLE_MODELS, cfg);

  const routed = resolveMagpieRouteForRequest({
    modelName: 'MODEL_PLACEHOLDER_M669',
    isOrchestratorWorker: true,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(routed.matched, true);
  assert.equal(routed.reason, 'executor-chain');
  // Executor first, then the remaining chain entries, de-duplicated by model.
  assert.equal(routed.candidates[0].model, 'commandcode-plan/deepseek/deepseek-v4.1-flash');
  assert.equal(routed.candidates[1].model, 'codex/gpt-6.2-sol');

  // A single configured executor has no automatic fallbacks: nothing is auto-selected, so the
  // chain is exactly what the user wrote.
  const single = normalizeMagpieConfig({
    enabled: true,
    orchestratorModel: 'codex/gpt-6.2-sol',
    executorModel: 'commandcode-plan/deepseek/deepseek-v4.1-flash'
  });
  const routedSingle = resolveMagpieRouteForRequest({
    modelName: 'MODEL_PLACEHOLDER_M669',
    isOrchestratorWorker: true,
    magpieCfg: single,
    catalogIndex: buildMagpieCatalogIndex(SAMPLE_MODELS, single)
  });
  assert.equal(routedSingle.candidates.length, 1, 'no model is swept in automatically');
  assert.equal(routedSingle.candidates[0].model, 'commandcode-plan/deepseek/deepseek-v4.1-flash');
  // The user's planner must never appear in the executor chain.
  assert.ok(!routedSingle.candidates.some((c) => c.model === 'codex/gpt-6.2-sol'));

  // Primary turns (non-worker) are untouched by the executor split.
  const primaryTurn = resolveMagpieRouteForRequest({
    modelName: `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-high`,
    isOrchestratorWorker: false,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(primaryTurn.direct, true);
  assert.equal(primaryTurn.candidates[0].model, 'codex/gpt-6.2-sol');
});

test('enabling the gateway is enough to inject: there is no separate opt-in flag', () => {
  const avail = () => ({
    models: { 'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532' } },
    groupedModels: {},
    agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-high'] }] }]
  });

  const on = normalizeMagpieConfig({ enabled: true, syncMode: 'all' });
  assert.equal(injectMagpieModelsIntoAvailableModels(avail(), on, SAMPLE_MODELS).mutated, true);

  const off = normalizeMagpieConfig({ enabled: false, syncMode: 'all' });
  assert.equal(injectMagpieModelsIntoAvailableModels(avail(), off, SAMPLE_MODELS).mutated, false);

  // A stale persisted config carrying the removed key still normalizes cleanly.
  const legacy = normalizeMagpieConfig({ enabled: true, injectIntoModelPicker: false, syncMode: 'all' });
  assert.ok(!('injectIntoModelPicker' in legacy));
  assert.equal(injectMagpieModelsIntoAvailableModels(avail(), legacy, SAMPLE_MODELS).mutated, true);
});

test('unwrapV1InternalForMagpie & patchFunctionCallSignaturesInChunk preserve structure & inject skip signature', () => {
  const url = buildMagpieV1BetaUrl('http://127.0.0.1:3425/', 'codex/gpt-6.2-sol', 'xhigh', 'streamGenerateContent');
  assert.equal(url, 'http://127.0.0.1:3425/v1beta/models/codex/gpt-6.2-sol:xhigh:streamGenerateContent?alt=sse');

  const body = unwrapV1InternalForMagpie(
    {
      model: 'ag-mp-1234',
      project: 'p1',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: {
          temperature: 0.2,
          thinkingConfig: { thinkingBudget: 8192, thinkingLevel: 'HIGH', includeThoughts: true }
        }
      }
    },
    { effort: 'low' }
  );
  assert.equal(body.model, undefined);
  assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, undefined);
  assert.equal(body.generationConfig.thinkingConfig.includeThoughts, true);

  const bodyNone = unwrapV1InternalForMagpie(
    { request: { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } } },
    { effort: 'none' }
  );
  assert.equal(bodyNone.generationConfig.thinkingConfig, undefined);

  const chunk = patchFunctionCallSignaturesInChunk({
    candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'run', args: {} } }] } }]
  });
  assert.equal(chunk.candidates[0].content.parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE);

  const nativeCheck = ensureThoughtSignatures({
    request: { contents: [{ role: 'model', parts: [{ functionCall: { name: 'ls', args: {} } }] }] }
  });
  assert.equal(nativeCheck.patched, 1);
});

test('unwrapV1InternalForMagpie coerces stringified numeric schema keywords so strict upstream validators accept tool declarations', () => {
  const tools = [
    {
      functionDeclarations: [
        {
          name: 'update_steps',
          description: 'Update the task checklist',
          parameters: {
            type: 'object',
            properties: {
              steps: {
                type: 'array',
                maxItems: '12',
                minItems: '1',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string', maxLength: '120', minLength: '2' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'done'] }
                  },
                  required: ['title', 'status']
                }
              },
              '12': { type: 'string' }
            },
            anyOf: [{ required: ['steps'], maxProperties: '32' }]
          },
          responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: 'false' }
        }
      ]
    }
  ];

  const body = unwrapV1InternalForMagpie({
    model: 'ag-mp-abc',
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools }
  });

  const params = body.tools[0].functionDeclarations[0].parameters;
  assert.equal(params.properties.steps.maxItems, 12);
  assert.equal(params.properties.steps.minItems, 1);
  assert.equal(params.properties.steps.items.properties.title.maxLength, 120);
  assert.equal(params.anyOf[0].maxProperties, 32);
  assert.equal(params.properties['12'].type, 'string');
  // parameters is Gemini's typed Schema channel: dditionalProperties has no slot there,\n  // so it is dropped rather than forwarded (it survives on the raw parametersJsonSchema\n  // channel, which is covered separately).\n  assert.equal(body.tools[0].functionDeclarations[0].responseSchema.additionalProperties, undefined);

  // Unparseable numeric keywords are dropped rather than forwarded as strings
  const dirty = { type: 'array', maxItems: 'twelve', minimum: '0.5' };
  sanitizeJsonSchemaNumbers(dirty);
  assert.equal(dirty.maxItems, undefined);
  assert.equal(dirty.minimum, 0.5);

  const repaired = sanitizeGeminiToolsForUpstream([{ functionDeclarations: [{ name: 'x', parametersJsonSchema: { maxItems: '3' } }] }]);
  assert.equal(repaired.repaired, 1);
  assert.equal(repaired.tools[0].functionDeclarations[0].parametersJsonSchema.maxItems, 3);

  // A parameter literally named like a numeric keyword must survive the walk
  const named = { type: 'object', properties: { maxItems: { type: 'integer' }, minLength: { type: 'string' } } };
  sanitizeToolSchema(named);
  assert.deepEqual(Object.keys(named.properties), ['maxItems', 'minLength']);

  // Original payload must stay untouched (unwrap clones)
  assert.equal(tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, '12');
});

test('sanitizeToolSchema inlines $ref, merges allOf, flattens tuple items and repairs the root', () => {
  const schema = {
    type: null,
    required: null,
    $defs: {
      Step: {
        type: 'object',
        properties: { title: { type: 'string', maxLength: '120' }, status: { enum: ['pending', 'done'] } },
        required: ['title']
      }
    },
    allOf: [
      { properties: { steps: { type: 'array', items: { $ref: '#/$defs/Step' }, maxItems: '12' } }, required: ['steps'] }
    ],
    properties: {
      note: { type: 'string' }
    }
  };

  const changed = sanitizeToolSchema(schema);
  assert.equal(changed, true);

  // $ref inlined, $defs consumed, allOf merged, root repaired
  assert.equal(schema.$defs, undefined);
  assert.equal(schema.allOf, undefined);
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties).sort(), ['note', 'steps']);
  assert.deepEqual(schema.required, ['steps']);

  const steps = schema.properties.steps;
  assert.equal(steps.maxItems, 12);
  assert.equal(steps.items.type, 'object');
  assert.equal(steps.items.properties.title.maxLength, 120);
  assert.deepEqual(steps.items.properties.status.enum, ['pending', 'done']);

  // Tuple items degrade to a single representative branch
  const tuple = { type: 'array', items: [{ type: 'string' }, { type: 'object', properties: { a: { type: 'string' } } }] };
  sanitizeToolSchema(tuple);
  assert.equal(tuple.items.type, 'object');

  // prefixItems becomes items and is removed
  const prefixed = { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] };
  sanitizeToolSchema(prefixed);
  assert.equal(prefixed.prefixItems, undefined);
  assert.equal(prefixed.items.type, 'string');

  // Object-only union implies an object root
  const unionRoot = { anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object' }] };
  sanitizeToolSchema(unionRoot);
  assert.equal(unionRoot.type, 'object');

  // Cyclic $ref must terminate
  const cyclic = { $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } }, $ref: '#/$defs/Node' };
  sanitizeToolSchema(cyclic);
  assert.equal(cyclic.type, 'object');
});

test('sanitizeToolSchema drops regexes Python re rejects and reopens closed objects', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    patternProperties: {
      '^(?<=x)foo$': { type: 'string' },
      '^(?<name>bar)$': { type: 'string' },
      '^[a-z]+$': { type: 'number' }
    },
    properties: {
      safe: { type: 'string', pattern: '^[a-z0-9_-]+$' },
      lookahead: { type: 'string', pattern: '^(?=.*[A-Z]).+$' },
      unicodeProp: { type: 'string', pattern: '\\p{L}+' }
    }
  };

  assert.equal(isUnsupportedOpenAIPattern('^(?=x)'), true);
  assert.equal(isUnsupportedOpenAIPattern('(?<name>x)'), true);
  assert.equal(isUnsupportedOpenAIPattern('\\p{L}'), true);
  assert.equal(isUnsupportedOpenAIPattern('^[a-z0-9_-]+$'), false);

  // OpenAI/Codex target: Python `re` rules apply.
  sanitizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.properties.safe.pattern, '^[a-z0-9_-]+$');
  assert.equal(schema.properties.lookahead.pattern, undefined);
  assert.equal(schema.properties.unicodeProp.pattern, undefined);
  assert.deepEqual(Object.keys(schema.patternProperties), ['^[a-z]+$']);
  // Dropping the pattern properties left the object closed: reopen so the removed
  // keys stay representable.
  assert.equal(schema.additionalProperties, true);

  // Gemini's typed Schema does carry `pattern` and `maxLength`, so those survive; a keyword it
  // cannot express (`exclusiveMinimum`) is migrated into the description instead of vanished.
  const gemini = {
    type: 'object',
    properties: { safe: { type: 'string', pattern: '^[a-z]+$', maxLength: '40', exclusiveMinimum: 0, description: 'slug' } }
  };
  sanitizeToolSchema(gemini);
  assert.equal(gemini.properties.safe.pattern, '^[a-z]+$');
  assert.equal(gemini.properties.safe.maxLength, 40);
  assert.equal(gemini.properties.safe.exclusiveMinimum, undefined);
  assert.match(gemini.properties.safe.description, /\[Constraint: exclMin: 0\]/);
});

test('invokeMagpieWithQueue fails over seamlessly on HTTP 429 & inline SSE error, skips cooled models', async () => {
  const cooldownMap = new Map();
  let now = 1_000_000;
  const calls = [];
  const failovers = [];

  const mockFetch = async (url) => {
    calls.push(url);
    if (url.includes('codex/gpt-6.2-sol')) {
      return new Response(JSON.stringify({ error: { code: 429, message: 'quota exhausted' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '60' }
      });
    }
    if (url.includes('zcode/GLM-5.4')) {
      const sseErr = `data: ${JSON.stringify({ error: { code: 429, message: 'rate limit reached' } })}\n\n`;
      return new Response(sseErr, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const okChunk = {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: { Path: 'a.txt' } } }]
          },
          finishReason: 'STOP'
        }
      ],
      usageMetadata: { promptTokenCount: 42 }
    };
    return new Response(`data: ${JSON.stringify(okChunk)}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    });
  };

  const res = makeMockRes();
  const qRes = await invokeMagpieWithQueue({
    candidates: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'zcode/GLM-5.4', effort: 'high' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' }
    ],
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'magpie-antigravity',
    payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
    res,
    isStream: true,
    fetchImpl: mockFetch,
    cooldownMap,
    cooldownMs: 120_000,
    nowFn: () => now,
    onFailover: (ev) => failovers.push(ev)
  });

  assert.equal(qRes.ok, true);
  assert.equal(qRes.usedCandidate.model, 'commandcode-plan/deepseek/deepseek-v4.1-flash');
  assert.equal(qRes.attempts.length, 3);
  assert.equal(failovers.length, 2);
  assert.ok(cooldownMap.has('codex/gpt-6.2-sol'));
  assert.ok(cooldownMap.has('zcode/GLM-5.4'));

  const outText = res.getText();
  assert.ok(outText.includes(`"thoughtSignature":"${SKIP_THOUGHT_SIGNATURE}"`));
  assert.ok(outText.includes('"response":{"candidates"'));

  // Second call within cooldown skips the first two models directly
  calls.length = 0;
  const res2 = makeMockRes();
  const qRes2 = await invokeMagpieWithQueue({
    candidates: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'zcode/GLM-5.4', effort: 'high' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' }
    ],
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'magpie-antigravity',
    payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
    res: res2,
    isStream: true,
    fetchImpl: mockFetch,
    cooldownMap,
    nowFn: () => now + 10_000
  });
  assert.equal(qRes2.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('deepseek-v4.1-flash'));

  assert.equal(isQuotaOrFailoverError(429, ''), true);
  assert.equal(isQuotaOrFailoverError(400, 'insufficient_quota'), true);
  assert.equal(isQuotaOrFailoverError(400, 'The request body did not arrive in time.'), true);
  assert.equal(isQuotaOrFailoverError(400, 'invalid json'), false);
});

test('DEFAULT_MAGPIE_CONFIG keeps empty executorQueue until user adds entries', () => {
  assert.deepEqual(DEFAULT_MAGPIE_CONFIG.executorQueue, []);
  assert.deepEqual(normalizeMagpieConfig({}).executorQueue, []);
});

test('invokeMagpieWithQueue retries body-timeout HTTP 400 twice before succeeding or failing over', async () => {
  const timeoutBody = JSON.stringify({
    error: {
      message: 'The request body did not arrive in time.',
      type: 'invalid_request_error',
      code: 'invalid_request',
      param: null
    }
  });
  const okChunk = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }]
  };

  // Case 1: succeeds on the 2nd retry (3rd attempt overall)
  let count1 = 0;
  const qResOk = await invokeMagpieWithQueue({
    candidates: [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'max' }],
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'magpie-antigravity',
    payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
    res: makeMockRes(),
    isStream: true,
    retryDelayMs: 0,
    fetchImpl: async () => {
      count1 += 1;
      if (count1 <= 2) {
        return new Response(timeoutBody, { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(`data: ${JSON.stringify(okChunk)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
  });
  assert.equal(qResOk.ok, true);
  assert.equal(count1, 3, 'should retry twice and succeed on 3rd attempt');
  assert.equal(qResOk.attempts.length, 3);

  // Case 2: fails all 3 attempts on single-candidate queue -> allExhausted so proxy falls back to native
  let count2 = 0;
  const qResExhausted = await invokeMagpieWithQueue({
    candidates: [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'max' }],
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'magpie-antigravity',
    payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
    res: makeMockRes(),
    isStream: true,
    retryDelayMs: 0,
    fetchImpl: async () => {
      count2 += 1;
      return new Response(timeoutBody, { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  });
  assert.equal(qResExhausted.ok, false);
  assert.equal(qResExhausted.allExhausted, true, 'exhausting 2 retries must allow native fallback');
  assert.equal(count2, 3, 'should attempt 1 initial + 2 retries');

  // Case 3: non-transient HTTP 400 must fail immediately without retrying or failing over
  let count3 = 0;
  const qResBadReq = await invokeMagpieWithQueue({
    candidates: [{ model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'max' }],
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: 'magpie-antigravity',
    payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
    res: makeMockRes(),
    isStream: true,
    retryDelayMs: 0,
    fetchImpl: async () => {
      count3 += 1;
      return new Response(JSON.stringify({ error: { message: 'invalid json' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });
  assert.equal(qResBadReq.ok, false);
  assert.notEqual(qResBadReq.allExhausted, true);
  assert.equal(count3, 1);
});

test('Magpie retries fetch and pre-commit stream failures on the same model without cooling it', async () => {
  const cooldownMap = new Map();
  const res = makeMockRes();
  let calls = 0;
  const result = await invokeMagpieWithQueue({
    candidates: [{ model: 'magpie/model' }, { model: 'magpie/backup' }],
    baseUrl: 'http://127.0.0.1:3425',
    payload: {},
    res,
    cooldownMap,
    retryDelayMs: 0,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new TypeError('fetch failed');
      if (calls === 2) {
        return new Response(new ReadableStream({ start(controller) { controller.error(new Error('other side closed')); } }));
      }
      return new Response('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
    }
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map(({ model }) => model), Array(3).fill('magpie/model'));
  assert.equal(cooldownMap.size, 0);
});

test('Magpie reports interruption after committing output without replay or failover', async () => {
  const res = makeMockRes();
  const result = await invokeMagpieWithQueue({
    candidates: [{ model: 'magpie/model' }, { model: 'magpie/backup' }],
    baseUrl: 'http://127.0.0.1:3425',
    payload: {},
    res,
    retryDelayMs: 0,
    fetchImpl: async () => ({
      ok: true,
      body: (async function* () {
        yield 'data: {"candidates":[{"content":{"parts":[{"text":"partial response"}]}}]}\n\n';
        throw new Error('other side closed');
      })()
    })
  });
  assert.equal(result.ok, false);
  assert.equal(result.committed, true);
  assert.equal(result.attempts.length, 1);
  assert.match(result.error, /other side closed/);
  assert.equal(res.writableEnded, true);
  assert.match(res.getText(), /partial response/);
  assert.match(res.getText(), /"error":/);
});

test('Magpie probe retries one transient failure without retrying a rejected key', async () => {
  let modelCalls = 0;
  const recovered = await probeMagpieGateway({
    baseUrl: 'http://127.0.0.1:3425',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/hello')) return new Response('{"version":"test"}');
      if (++modelCalls === 1) throw new TypeError('fetch failed');
      return new Response('{"data":[{"id":"magpie/model"}]}');
    }
  });
  assert.equal(recovered.reachable, true);
  assert.equal(modelCalls, 2);
  const rejected = await probeMagpieGateway({
    baseUrl: 'http://127.0.0.1:3425',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/hello')) return new Response('{}');
      modelCalls++;
      return new Response('{}', { status: 401 });
    }
  });
  assert.equal(rejected.reachable, false);
  assert.match(rejected.error, /Unauthorized/);
  assert.equal(modelCalls, 3);
});

test('discoverMagpieGateway & probeMagpieGateway work with customHome & mock fetch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mp-disc-'));
  try {
    const mpDir = path.join(tmp, '.config', 'magpie');
    fs.mkdirSync(mpDir, { recursive: true });
    fs.writeFileSync(path.join(mpDir, 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:3425', version: '0.1.4572' }));

    const disc = discoverMagpieGateway({ customHome: tmp });
    assert.equal(disc.found, true);
    assert.equal(disc.baseUrl, 'http://127.0.0.1:3425');

    const probe = await probeMagpieGateway({
      customHome: tmp,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/hello')) {
          return new Response(JSON.stringify({ name: 'magpie', version: '0.1.4572' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'codex/gpt-6.2-sol',
                magpie_label: 'GPT-6.2-Sol · Codex',
                owned_by: 'codex',
                kind: 'chat',
                context_window: 500000,
                max_output_tokens: 128000,
                reasoning: true,
                reasoning_levels: ['low', 'high']
              },
              { id: 'img/flux', kind: 'image' }
            ]
          }),
          { status: 200 }
        );
      }
    });
    assert.equal(probe.reachable, true);
    assert.equal(probe.models.length, 1);
    assert.equal(probe.models[0].id, 'codex/gpt-6.2-sol');

    const ct = await callMagpieCountTokens({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: 'magpie-antigravity',
      model: 'codex/gpt-6.2-sol',
      effort: 'high',
      payload: { request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
      fetchImpl: async () => new Response(JSON.stringify({ totalTokens: 7 }), { status: 200 })
    });
    assert.equal(ct.ok, true);
    assert.equal(ct.totalTokens, 7);

    const tRes = await testMagpieModel({
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: 'magpie-antigravity',
      model: 'codex/gpt-6.2-sol',
      effort: 'low',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }] }),
          { status: 200 }
        )
    });
    assert.equal(tRes.ok, true);
    assert.equal(tRes.preview, 'OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseUserStatusQuota ignores ag-mp-* and Magpie entries', () => {
  const q = parseUserStatusQuota({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', quotaInfo: { remainingFraction: 0.7 } },
          { label: 'GPT-6.2-Sol (High)', modelId: 'ag-mp-1234567890-high', tagTitle: 'Magpie', quotaInfo: { remainingFraction: 1 } }
        ]
      }
    }
  });
  assert.equal(q.buckets.length, 1);
  assert.equal(q.buckets[0].remainingPct, 70);
});

test('the planner never degrades: an exhausted primary reports an error instead of a silent switch', async () => {
  // A planner turn hitting 429 must surface as an error. Falling back would silently replace the
  // model the user chose to plan with, which changes the plan without anybody noticing.
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'native-ok' }] }, finishReason: 'STOP' }] } }) + '\n\n');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const store = createFlowSessionStore({ storePath: '' });
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    orchestratorModel: 'codex/gpt-6.2-sol',
    executorModel: 'commandcode-plan/deepseek/deepseek-v4.1-flash',
    fallbackToNative: true
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS
  };

  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), { status: 429 }),
    sessionStore: store
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // The planner picks the Magpie model directly, exactly like a conversation picker choice.
        model: magpieBaseKeyForModel('codex/gpt-6.2-sol') + '-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'plan' }] }] }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(!text.includes('native-ok'), 'a failed planner must not be answered by the native upstream');
    assert.ok(/Magpie/.test(text), 'the failure is reported to the user');
    assert.equal(upstreamHits, 0, 'no native upstream request is made for a planner failure');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('an execution turn on a native executor rewrites the model and forwards upstream untouched', async () => {
  // The user can point the executor at a native model. Antigravity sends MODEL_PLACEHOLDER_M669
  // for execution turns, so the proxy must rewrite that to the chosen native id instead of
  // routing the turn to the gateway.
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'native-executor-ok' }] }, finishReason: 'STOP' }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const store = createFlowSessionStore({ storePath: '' });
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    orchestratorModel: 'codex/gpt-6.2-sol',
    // A native model, not a gateway model.
    executorModel: 'gemini-4-neon-high'
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:1',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS,
    getNativeModels: () => [{ id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' }]
  };

  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => {
      throw new Error('the gateway must not be called for a native executor');
    },
    sessionStore: store
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M669',
        request: { model: 'MODEL_PLACEHOLDER_M669', contents: [{ role: 'user', parts: [{ text: 'run' }] }] }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(text.includes('native-executor-ok'));
    assert.equal(seen.length, 1, 'exactly one upstream attempt');
    assert.equal(seen[0].model, 'gemini-4-neon-high');
    assert.equal(seen[0].request.model, 'gemini-4-neon-high');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('execution turns are recognised via Plan/Execute protocol without M669, while manual primary switches are never hijacked', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const store = createFlowSessionStore({ storePath: '' });
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    orchestratorModel: 'codex/gpt-6.2-sol',
    executorModel: 'gemini-4-neon-high'
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:1',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS,
    getNativeModels: () => [{ id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' }]
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => {
      throw new Error('gateway should not be used');
    },
    sessionStore: store
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  const traj = '11111111-2222-3333-4444-555555555555';
  const post = (body) =>
    fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-antigravity-trajectory-id': traj
      },
      body: JSON.stringify(body)
    }).then((r) => r.text());

  try {
    // 1. User starts with Gemini 4 Neon (Low), then manually switches to Claude Opus 5.5 (High):
    //    must NOT be misclassified as an execution turn.
    await post({ model: 'gemini-4-neon-low', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
    assert.equal(seen[0].model, 'gemini-4-neon-low');
    await post({ model: 'claude-opus-5-5-high', request: { contents: [{ role: 'user', parts: [{ text: 'switch' }] }] } });
    assert.equal(seen[1].model, 'claude-opus-5-5-high');

    // 2. Plan/Execute protocol turn WITHOUT exit_plan_mode tool (and without M669 literal) -> execution turn!
    await post({
      model: 'custom-worker-model',
      request: {
        systemInstruction: { parts: [{ text: '<plan_execute_protocol>Execution turn</plan_execute_protocol>' }] },
        contents: [{ role: 'user', parts: [{ text: 'run' }] }]
      }
    });
    assert.equal(seen[2].model, 'gemini-4-neon-high');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('patchNeedsFullReinject returns false for magpie-only patches and refreshAvailableModels skips dead hubs', async () => {
  assert.equal(patchNeedsFullReinject({ magpie: { enabled: true } }), false);

  const calls = [];
  const ls = createLanguageServerClient({
    discoverCandidatesFn: () => [
      { host: '127.0.0.1', port: 59991, address: '127.0.0.1:59991', csrfToken: 'dead', pid: 1001 },
      { host: '127.0.0.1', port: 59992, address: '127.0.0.1:59992', csrfToken: 'live', pid: 1002 }
    ],
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('59991')) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify({ models: { 'gemini-4-neon-high': {} } }), { status: 200 });
    }
  });
  const refRes = await ls.refreshAvailableModels();
  assert.equal(refRes.ok, true);
  assert.equal(refRes.hubPid, 1002);
  assert.equal(refRes.modelCount, 1);
  assert.ok(calls.some((u) => u.includes('59991')));
  assert.ok(calls.some((u) => u.includes('59992')));

  const settingsUiSrc = fs.readFileSync(new URL('../core/runtime/75-settings-ui.js', import.meta.url), 'utf8');
  assert.ok(settingsUiSrc.includes("type: 'userStatus/setUserStatus'"));
  assert.ok(settingsUiSrc.includes("activeSectionTab === 'advanced'"));

  const cdpBridgeSrc = fs.readFileSync(new URL('../core/daemon/cdp-bridge.mjs', import.meta.url), 'utf8');
  assert.ok(cdpBridgeSrc.includes('if (!checkRes || !checkRes.result || !checkRes.result.result)'));
});

test('the execution chain is used strictly in order: one model at a time, in the configured order', () => {
  const cfg = normalizeMagpieConfig({
    enabled: true,
    executorModel: 'codex/gpt-6.2-sol',
    executorQueue: [
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash-ultrafast' }
    ]
  });
  const routed = resolveMagpieRouteForRequest({
    modelName: 'MODEL_PLACEHOLDER_M669',
    isOrchestratorWorker: true,
    magpieCfg: cfg,
    catalogIndex: buildMagpieCatalogIndex(SAMPLE_MODELS, cfg)
  });
  assert.deepEqual(
    routed.candidates.map((c) => c.model),
    [
      'codex/gpt-6.2-sol',
      'commandcode-plan/deepseek/deepseek-v4.1-flash',
      'commandcode-plan/deepseek/deepseek-v4.1-flash-ultrafast'
    ],
    'the chain preserves the user order exactly'
  );
  // Effort survives, so a manual per-hop choice is not flattened away.
  assert.equal(routed.candidates[1].effort, 'low');
});

test('a cooled Magpie model is probed during cooldown once interval elapses, recovered on 200, backed off on failure, and native models are skipped', async () => {
  const calls = [];
  let failNext = false;
  const bridge = createMagpieBridge({
    getConfig: () => normalizeMagpieConfig({ enabled: true, baseUrl: 'http://gw.local' }),
    getApiKey: () => 'k',
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (failNext) {
        return new Response(JSON.stringify({ error: { code: 429, message: 'still busy' } }), { status: 429 });
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }), { status: 200 });
    }
  });

  const now = 1_000_000;
  const cooldowns = bridge.getCooldownMap();
  // Still inside cooldown (until > now), but lastProbedAt was > 60s ago -> MUST probe now!
  cooldowns.set('codex/gpt-6.2-sol', {
    until: now + 120_000,
    cooledAt: now - 70_000,
    lastProbedAt: now - 70_000,
    failCount: 1,
    via: 'magpie',
    reason: 'quota',
    status: 429
  });
  // Recently probed (10s ago) -> skip
  cooldowns.set('codex/recent', {
    until: now + 120_000,
    cooledAt: now - 70_000,
    lastProbedAt: now - 10_000,
    failCount: 1,
    via: 'magpie',
    reason: 'quota',
    status: 429
  });
  // Native model -> never probe
  cooldowns.set('gemini-4-neon-high', {
    until: now + 120_000,
    cooledAt: now - 70_000,
    lastProbedAt: now - 70_000,
    failCount: 1,
    via: 'native',
    reason: 'HTTP 429',
    status: 429
  });

  const res1 = await bridge.recoverCooledModels({
    models: ['gemini-4-neon-high', 'codex/recent', 'codex/gpt-6.2-sol'],
    limit: 2,
    probeIntervalMs: 60_000,
    nowFn: () => now
  });
  assert.deepEqual(res1.recovered, ['codex/gpt-6.2-sol']);
  assert.ok(!cooldowns.has('codex/gpt-6.2-sol'));
  assert.ok(cooldowns.has('codex/recent'));
  assert.ok(cooldowns.has('gemini-4-neon-high'));
  assert.equal(calls.length, 1);

  // Failed probe increments failCount and extends cooldown with backoff
  failNext = true;
  cooldowns.set('codex/fail-again', {
    until: now + 10_000,
    cooledAt: now - 70_000,
    lastProbedAt: now - 70_000,
    failCount: 1,
    via: 'magpie',
    reason: 'quota',
    status: 429
  });
  const res2 = await bridge.recoverCooledModels({
    models: ['codex/fail-again'],
    limit: 2,
    probeIntervalMs: 60_000,
    nowFn: () => now
  });
  assert.deepEqual(res2.recovered, []);
  const updated = cooldowns.get('codex/fail-again');
  assert.equal(updated.failCount, 2);
  assert.ok(updated.until >= now + 120_000);
});

test('the proxy never forwards a stringified schema number: a strict upstream validator accepts the request', async () => {
  // Mirrors the real failure: OpenAI rejects `maxItems: "12"` with
  //   400 invalid_function_parameters / "12" is not of type "integer"
  const rejectIfDirty = (schema, path = '') => {
    for (const [key, value] of Object.entries(schema || {})) {
      if (['maxItems', 'minItems', 'maxLength', 'minLength'].includes(key) && typeof value !== 'number') {
        return `${path}${key} is not of type "integer"`;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const nested = rejectIfDirty(value, `${path}${key}.`);
        if (nested) return nested;
      }
    }
    return '';
  };

  const seenBodies = [];
  const magpie = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      seenBodies.push(parsed);
      for (const tool of parsed.tools || []) {
        for (const decl of tool.functionDeclarations || []) {
          const problem = rejectIfDirty(decl.parameters);
          if (problem) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 400, message: `Invalid schema for function '${decl.name}': ${problem}` } }));
            return;
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'accepted' }] }, finishReason: 'STOP' }] } })}\n\n`);
    });
  });
  await new Promise((r) => magpie.listen(0, '127.0.0.1', r));
  const magpiePort = magpie.address().port;

  const store = createFlowSessionStore({ storePath: '' });
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: `http://127.0.0.1:${magpiePort}`,
    orchestratorQueue: [{ model: 'codex/gpt-6.2-sol', effort: 'high' }],
    fallbackToNative: false
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => `http://127.0.0.1:${magpiePort}`,
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS
  };

  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:1', defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'magpie-antigravity',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: (url, init) => fetch(url, init),
    sessionStore: store
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M669',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'run' }] }],
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'update_steps',
                  parameters: {
                    type: 'object',
                    properties: {
                      steps: {
                        type: 'array',
                        maxItems: '12',
                        minItems: '1',
                        items: { type: 'object', properties: { title: { type: 'string', maxLength: '120' } }, required: ['title'] }
                      }
                    },
                    required: ['steps']
                  }
                }
              ]
            }
          ]
        }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200, text);
    assert.ok(text.includes('accepted'), text);

    // And the forwarded body really was repaired, not merely tolerated.
    assert.equal(seenBodies.length, 1);
    const forwarded = seenBodies[0].tools[0].functionDeclarations[0].parameters;
    assert.equal(forwarded.properties.steps.maxItems, 12);
    assert.equal(forwarded.properties.steps.minItems, 1);
    assert.equal(forwarded.properties.steps.items.properties.title.maxLength, 120);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => magpie.close(r));
  }
});

test('schema telemetry is per request: concurrent calls never share counters', async () => {
  const makePayload = (maxItems) => ({
    model: 'ag-mp-abc',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'update_steps',
              parameters: {
                type: 'object',
                properties: { steps: { type: 'array', maxItems, minItems: '1', items: { type: 'string' } } }
              }
            }
          ]
        }
      ]
    }
  });

  // Interleave two unwraps: the second begins before the first has been observed, which is
  // exactly the case that a module-level "last stats" variable reports wrongly.
  const seenA = [];
  const seenB = [];
  const a = unwrapV1InternalForMagpie(makePayload('12'), { onSchemaStats: (s) => seenA.push(s) });
  const b = unwrapV1InternalForMagpie(makePayload('34'), { onSchemaStats: (s) => seenB.push(s) });
  const c = unwrapV1InternalForMagpie(makePayload('56'), { onSchemaStats: (s) => seenA.push(s) });

  assert.equal(seenA.length, 2);
  assert.equal(seenB.length, 1);

  // Each callback saw its own numbers, and the payloads really were repaired independently.
  assert.equal(a.tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 12);
  assert.equal(b.tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 34);
  assert.equal(c.tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 56);
  assert.equal(seenA[0].repaired, 1);
  assert.equal(seenB[0].repaired, 1);
  assert.equal(seenA[1].repaired, 1);
});

test('the sanitizer keeps no module-level schema state', async () => {
  const bridgeSrc = fs.readFileSync(new URL('../core/flow/magpie-bridge.mjs', import.meta.url), 'utf8');
  assert.equal(/let\s+lastSchema(Stats|Repaired)/.test(bridgeSrc), false);
  assert.equal(bridgeSrc.includes('getLastSchemaStats'), false);
});

test('sanitizeToolSchemaDetailed reports counters while sanitizeToolSchema keeps its boolean', () => {
  const schema = { type: 'object', properties: { n: { maxItems: '12' } } };
  const detail = sanitizeToolSchemaDetailed(schema);
  assert.equal(detail.changed, true);
  assert.equal(detail.stats.numbers, 1);

  const other = { type: 'object', properties: { n: { maxItems: '12' } } };
  assert.equal(sanitizeToolSchema(other), true);
  assert.equal(typeof sanitizeToolSchema({ type: 'object' }), 'boolean');
});

test('mixed execution chain [native A, magpie B, native C] executes strictly in order and cools spent native hops', async () => {
  const order = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      order.push('native:' + parsed.model);
      if (parsed.model === 'gemini-4-hydrogen-medium') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, message: 'quota' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'from-C' }] }, finishReason: 'STOP' }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const cooldownMap = new Map();
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    executorModel: 'gemini-4-hydrogen-medium',
    executorQueue: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'gemini-3.8-flash-low' }
    ]
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => cooldownMap,
    ensureCatalog: async () => SAMPLE_MODELS,
    getNativeModels: () => [
      { id: 'gemini-4-hydrogen-medium', displayName: 'Hydrogen' },
      { id: 'gemini-3.8-flash-low', displayName: 'Flash' }
    ]
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'k',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async (url) => {
      order.push('magpie:' + String(url));
      return new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), { status: 429 });
    },
    sessionStore: createFlowSessionStore({ storePath: '' })
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M669', request: { contents: [{ role: 'user', parts: [{ text: 'go' }] }] } })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(text.includes('from-C'));
    assert.equal(order.length, 3);
    assert.equal(order[0], 'native:gemini-4-hydrogen-medium');
    assert.ok(order[1].startsWith('magpie:'));
    assert.equal(order[2], 'native:gemini-3.8-flash-low');
    assert.ok(cooldownMap.has('gemini-4-hydrogen-medium'), 'spent native hop is cooled down');
    assert.ok(cooldownMap.has('codex/gpt-6.2-sol'), 'spent magpie hop is cooled down');

    // Second turn skips cooled A and B, going straight to C
    order.length = 0;
    const resp2 = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M669', request: { contents: [{ role: 'user', parts: [{ text: 'go2' }] }] } })
    });
    assert.equal(resp2.status, 200);
    assert.deepEqual(order, ['native:gemini-3.8-flash-low']);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('exhausted Magpie executor chain falls back to untouched native default request when fallbackToNative is true', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'native-default-ok' }] }, finishReason: 'STOP' }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    executorModel: 'codex/gpt-6.2-sol',
    fallbackToNative: true
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'k',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), { status: 429 }),
    sessionStore: createFlowSessionStore({ storePath: '' })
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M669', request: { model: 'MODEL_PLACEHOLDER_M669', contents: [{ role: 'user', parts: [{ text: 'run' }] }] } })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(text.includes('native-default-ok'));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, 'MODEL_PLACEHOLDER_M669');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('orchestratorModel overrides native Orchestrator planning turns and returns SSE error on 429 when streaming', async () => {
  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    orchestratorModel: 'codex/gpt-6.2-sol',
    fallbackToNative: true
  });
  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg),
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:1', defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'k',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), { status: 429 }),
    sessionStore: createFlowSessionStore({ storePath: '' })
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M537', request: { contents: [{ role: 'user', parts: [{ text: 'plan' }] }] } })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(resp.headers.get('content-type').includes('text/event-stream'));
    assert.ok(text.startsWith('data: '));
    assert.ok(text.includes('Magpie'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Magpie model refresh retries a disconnected upstream and never returns an unmerged success', async (t) => {
  const variantId = `${magpieBaseKeyForModel('commandcode-plan/deepseek/deepseek-v4.1-flash')}-max`;
  const slotMap = { [variantId]: 1018 };
  let attempts = 0;
  let transientFailures = 2;
  let malformed = false;
  const upstream = http.createServer((req, res) => {
    attempts++;
    if (transientFailures > 0) {
      transientFailures--;
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(malformed ? '{' : JSON.stringify({ models: {} }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upstream.address().port}` }),
    getMagpieConfig: () => ({ enabled: true }),
    getMagpieBridge: () => ({
      ensureCatalog: async () => {},
      getCachedModels: () => SAMPLE_MODELS,
      getSlotMap: () => slotMap
    }),
    sessionStore: createFlowSessionStore({ storePath: '' })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const refresh = () => fetch(`${proxy}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });

  const retried = await refresh();
  assert.equal(retried.status, 200);
  assert.equal(attempts, 3);
  assert.equal((await retried.json()).models[variantId]?.model, 'MODEL_PLACEHOLDER_M1018');

  malformed = true;
  const invalid = await refresh();
  assert.equal(invalid.status, 502);
  assert.match((await invalid.json()).error.message, /model catalog/i);

  transientFailures = 3;
  const unavailable = await refresh();
  assert.equal(unavailable.status, 502);
  assert.match((await unavailable.json()).error.message, /model catalog/i);
  assert.equal(attempts, 7);

  const { recent } = await (await fetch(`${proxy}/ag-flow/diag`)).json();
  const refreshes = recent.filter(({ route }) => route === 'magpie:fetchAvailableModels');
  assert.deepEqual(refreshes.map(({ attempts }) => attempts), [3, 1, 3]);
});

test('a natively picked Magpie executor is rewritten to the native default before fallback', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'native-ok' }] }, finishReason: 'STOP' }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const magpieCfg = normalizeMagpieConfig({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3425',
    executorQueue: [],
    fallbackToNative: true
  });
  const index = buildMagpieCatalogIndex(SAMPLE_MODELS, magpieCfg);
  const deepseekEnum = [...index.variantsById.entries()].find(
    ([id]) => id === `${magpieBaseKeyForModel('commandcode-plan/deepseek/deepseek-v4.1-flash')}-max`
  )[1].placeholder;

  const fakeBridge = {
    getCachedModels: () => SAMPLE_MODELS,
    getCatalogIndex: () => index,
    getEffectiveBaseUrl: () => 'http://127.0.0.1:3425',
    getCooldownMap: () => new Map(),
    ensureCatalog: async () => SAMPLE_MODELS,
    getNativeOrchestratorMeta: () => ({
      defaultExecutor: { id: 'gemini-4-hydrogen-medium', placeholder: 'MODEL_PLACEHOLDER_M669', displayName: 'Gemini 4 Hydrogen (Medium)' }
    })
  };
  const { server } = createFlowProxyServer({
    getConfig: () => ({ upstream: 'http://127.0.0.1:' + upPort, defaultMode: 'default', modelPattern: 'gemini' }),
    getMagpieConfig: () => magpieCfg,
    getMagpieApiKey: () => 'k',
    getMagpieBridge: () => fakeBridge,
    magpieFetchImpl: async () => new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), { status: 429 }),
    sessionStore: createFlowSessionStore({ storePath: '' })
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxyPort = server.address().port;

  try {
    const resp = await fetch('http://127.0.0.1:' + proxyPort + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: deepseekEnum,
        request: {
          model: deepseekEnum,
          systemInstruction: { parts: [{ text: '<plan_execute_protocol>worker</plan_execute_protocol>' }] },
          contents: [{ role: 'user', parts: [{ text: 'run' }] }]
        }
      })
    });
    const text = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(text.includes('native-ok'));
    assert.equal(seen.length, 1, 'exactly one native fallback request');
    assert.equal(
      seen[0].model,
      'MODEL_PLACEHOLDER_M669',
      'the Magpie placeholder must be rewritten to the native default executor'
    );
    assert.equal(seen[0].request.model, 'MODEL_PLACEHOLDER_M669');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('a Magpie model picked in the native submenu keeps the failover tail on execution turns only', () => {
  const cfg = normalizeMagpieConfig({
    enabled: true,
    executorQueue: [
      { model: 'codex/gpt-6.2-sol', effort: 'high' },
      { model: 'commandcode-plan/deepseek/deepseek-v4.1-flash', effort: 'low' }
    ]
  });
  const index = buildMagpieCatalogIndex(SAMPLE_MODELS, cfg);
  const picked = `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-high`;
  const enumOfPicked = [...index.variantsById.entries()].find(([id]) => id === picked)[1].placeholder;

  // Execution turn: the natively picked executor leads, then the configured chain (de-duplicated).
  const exec = resolveMagpieRouteForRequest({
    modelName: enumOfPicked,
    isOrchestratorWorker: true,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(exec.matched, true);
  assert.equal(exec.direct, false);
  assert.equal(exec.reason, 'executor-chain');
  assert.equal(exec.candidates[0].model, 'codex/gpt-6.2-sol');
  assert.deepEqual(
    exec.candidates.map((c) => c.model),
    ['codex/gpt-6.2-sol', 'commandcode-plan/deepseek/deepseek-v4.1-flash'],
    'the picked model must not be duplicated and __native_default__ must not appear'
  );

  // Same model on a planning turn: single hop, no degradation.
  const plan = resolveMagpieRouteForRequest({
    modelName: enumOfPicked,
    magpieCfg: cfg,
    catalogIndex: index
  });
  assert.equal(plan.direct, true);
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].model, 'codex/gpt-6.2-sol');
});

test('classifyModelLane defaults native IDs to native even when nativeModels is empty', () => {
  assert.equal(classifyModelLane('gemini-4-hydrogen-medium'), 'native');
  assert.equal(classifyModelLane('ag-mp-1234567890'), 'magpie');
  assert.equal(classifyModelLane('codex/gpt-6.2-sol'), 'magpie');
});

test('a plan-execute planning turn on a native model id still triggers the Magpie primary override', () => {
  // Antigravity 2.36 stamps the planner with `gemini-4-neon-high` instead of an M537/M667/M681
  // placeholder. Keying the Orchestrator check off the model literal alone made the override dead
  // code there, so the panel silently kept using the native model.
  const payload = {
    model: 'gemini-4-neon-high',
    request: {
      systemInstruction: {
        parts: [{ text: '<plan_execute_protocol>\nYou are planning.\n</plan_execute_protocol>' }]
      },
      tools: [{ functionDeclarations: [{ name: 'exit_plan_mode' }, { name: 'view_file' }] }],
      contents: [{ role: 'user', parts: [{ text: 'do the thing' }] }]
    }
  };

  const role = detectPlanExecuteTurnRole({
    payload,
    modelName: 'gemini-4-neon-high',
    nativeMeta: null
  });
  assert.equal(role.role, 'plan');
  assert.equal(role.reason, 'plan-execute-protocol');
  assert.equal(role.isNativeOrchestratorPrimary, true, 'any plan-protocol turn is the orchestrator primary');

  const cfg = normalizeMagpieConfig({ enabled: true, orchestratorModel: 'codex/gpt-6.2-sol' });
  const route = resolveMagpieRouteForRequest({
    modelName: 'gemini-4-neon-high',
    isNativeOrchestratorPrimary: role.isNativeOrchestratorPrimary && role.role !== 'execute',
    magpieCfg: cfg,
    catalogIndex: buildMagpieCatalogIndex(SAMPLE_MODELS, cfg)
  });
  assert.equal(route.matched, true);
  assert.equal(route.reason, 'orchestrator-primary-override');
  assert.equal(route.candidates[0].model, 'codex/gpt-6.2-sol');

  // Without the plan tool the same payload is an execution turn and must NOT be overridden.
  const workerRole = detectPlanExecuteTurnRole({
    payload: {
      ...payload,
      request: { ...payload.request, tools: [{ functionDeclarations: [{ name: 'view_file' }] }] }
    },
    modelName: 'gemini-4-neon-high'
  });
  assert.equal(workerRole.role, 'execute');
  assert.equal(workerRole.isNativeOrchestratorPrimary, false);
});

test('settings UI mirrors native Orchestrator settings through two-level popovers', () => {
  const uiSrc = fs.readFileSync(path.join(process.cwd(), 'core/runtime/75-settings-ui.js'), 'utf8');
  assert.ok(uiSrc.includes('function syncFrontendOrchestratorRoles('));
  assert.ok(uiSrc.includes('"orchestrators"'));
  assert.ok(uiSrc.includes('/-(low|medium|high|xhigh|max)$/'));

  // The mirror: native SettingsContext preferences are read and written, not a private copy.
  assert.ok(uiSrc.includes('getPrefValue'));
  assert.ok(uiSrc.includes('setPrefValue'));
  assert.ok(uiSrc.includes('orchestratorExecutorModel'));
  assert.ok(uiSrc.includes('function getNativeOrchPref('));
  assert.ok(uiSrc.includes('async function setNativeOrchPref('));
  assert.ok(uiSrc.includes('function getPickerFamiliesForTarget('));

  // Native-style pill triggers replace the OS <select> elements entirely.
  assert.ok(uiSrc.includes('data-model-picker-target="magpie.primary"'));
  assert.ok(uiSrc.includes('data-model-picker-target="magpie.executor"'));
  assert.ok(uiSrc.includes('data-model-picker-target="magpie.chainAdd"'));
  assert.ok(!uiSrc.includes('<select id="ag-s-mp-primary"'));
  assert.ok(!uiSrc.includes('<select id="ag-s-mp-executor"'));
  assert.ok(!uiSrc.includes('ag-s-mp-eff-chips'));
  assert.ok(!uiSrc.includes('ag-s-mp-footer-strip'));

  // No second full re-render when the daemon echoes the config that is already on screen.
  assert.ok(uiSrc.includes('sameCfg'));
  assert.ok(uiSrc.includes('scheduleMagpiePickerSync'));

  // The mirrored picker must keep clientModelConfigs order (native families first, ag-mp-* after)
  // so it reads identically to the native Orchestrator submenu.
  const fnIdx = uiSrc.indexOf('function buildNativeRolePickerFamilies(');
  assert.ok(fnIdx > 0);
  const fnEnd = uiSrc.indexOf('\n      /** True when a picker id', fnIdx);
  assert.ok(fnEnd > fnIdx);
  const fnBody = uiSrc.slice(fnIdx, fnEnd);
  assert.ok(
    !fnBody.includes('built.sort('),
    'buildNativeRolePickerFamilies must not reorder ag-mp-* families ahead of native ones'
  );
});

/** Turns the internal model shape back into the gateway's `/v1/models` JSON envelope. */
function gatewayModelsPayload(models, { omit = [], reverse = false } = {}) {
  const omitSet = new Set(omit);
  const list = models.filter((m) => !omitSet.has(m.id));
  if (reverse) list.reverse();
  return {
    data: list.map((m) => ({
      id: m.id,
      magpie_label: m.displayName,
      owned_by: m.ownedBy,
      kind: 'chat',
      context_window: m.contextWindow,
      max_output_tokens: m.maxOutputTokens,
      reasoning: m.reasoning,
      reasoning_levels: m.reasoningLevels,
      supports_images: m.supportsImages
    }))
  };
}

test('a failed Magpie probe keeps the last healthy catalogue so in-flight placeholder models never vanish', async () => {
  // The real failure this guards: a background `fetchAvailableModels` refresh ran while an agent
  // turn was streaming against MODEL_PLACEHOLDER_M1018. The probe timed out, the gateway catalogue
  // was replaced with [], the language server dropped every Mxxxx enum, and the turn died with
  // `unknown model key MODEL_PLACEHOLDER_M1018: model not found`.
  let healthy = true;
  const fetchImpl = async (url) => {
    if (!healthy) throw new Error('connect ECONNREFUSED 127.0.0.1:3425');
    if (String(url).endsWith('/api/hello')) {
      return new Response(JSON.stringify({ name: 'magpie', version: '0.1.4572' }), { status: 200 });
    }
    return new Response(JSON.stringify(gatewayModelsPayload(SAMPLE_MODELS)), { status: 200 });
  };
  const cfg = normalizeMagpieConfig({ enabled: true, syncMode: 'all' });
  const bridge = createMagpieBridge({ getConfig: () => cfg, fetchImpl });

  await bridge.probe({ force: true });
  const healthyIndex = bridge.getCatalogIndex();
  const healthyEnums = [...healthyIndex.variantsByEnum.keys()];
  assert.ok(healthyEnums.length > 0, 'the healthy probe injected variants');
  const deepseekMaxId = `${magpieBaseKeyForModel('commandcode-plan/deepseek/deepseek-v4.1-flash')}-max`;
  const deepseekMaxEnum = healthyIndex.modelEntries[deepseekMaxId].placeholder;
  assert.equal(healthyIndex.variantsByEnum.get(deepseekMaxEnum).variantId, deepseekMaxId);

  healthy = false;
  const failed = await bridge.probe({ force: true });
  assert.equal(failed.reachable, false);

  const status = bridge.getStatus();
  assert.equal(status.reachable, false, 'the newest probe is still reported as unreachable');
  assert.ok(status.error.length > 0);
  assert.equal(bridge.getCachedModels().length, SAMPLE_MODELS.length, 'the healthy catalogue survives a failed probe');
  assert.equal(bridge.getCatalogIndex().modelEntries[deepseekMaxId].placeholder, deepseekMaxEnum);

  const injected = injectMagpieModelsIntoAvailableModels(
    { models: {}, groupedModels: {} },
    cfg,
    bridge.getCachedModels(),
    { slotMap: bridge.getSlotMap() }
  );
  assert.equal(injected.mutated, true);
  assert.ok(injected.data.models[deepseekMaxId], 'the model that was mid-turn is still injected');
  assert.equal(injected.data.models[deepseekMaxId].model, deepseekMaxEnum);
});

test('Magpie slot numbers are sticky: a reordered or partially missing /v1/models never renumbers a live variant', async () => {
  // Slot numbers are what Antigravity resolves a running turn against. Reordering the gateway
  // list, or one provider dropping out for a single probe, must not shift them.
  let payload = gatewayModelsPayload(SAMPLE_MODELS);
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/hello')) {
      return new Response(JSON.stringify({ name: 'magpie', version: '0.1.4572' }), { status: 200 });
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const cfg = normalizeMagpieConfig({
    enabled: true,
    syncMode: 'selected',
    selectedModels: ['codex/gpt-6.2-sol', 'commandcode-plan/deepseek/deepseek-v4.1-flash']
  });
  const bridge = createMagpieBridge({ getConfig: () => cfg, fetchImpl });

  await bridge.probe({ force: true });
  const firstIndex = bridge.getCatalogIndex();
  const deepseekMaxId = `${magpieBaseKeyForModel('commandcode-plan/deepseek/deepseek-v4.1-flash')}-max`;
  const codexLowId = `${magpieBaseKeyForModel('codex/gpt-6.2-sol')}-low`;
  const deepseekEnumBefore = firstIndex.modelEntries[deepseekMaxId].placeholder;
  const codexEnumBefore = firstIndex.modelEntries[codexLowId].placeholder;

  // Reverse the order, and drop the codex provider as if it were temporarily unavailable.
  payload = gatewayModelsPayload(SAMPLE_MODELS, { omit: ['codex/gpt-6.2-sol'], reverse: true });
  await bridge.probe({ force: true });
  const secondIndex = bridge.getCatalogIndex();

  assert.equal(
    secondIndex.modelEntries[deepseekMaxId].placeholder,
    deepseekEnumBefore,
    'the surviving model keeps its slot number'
  );
  assert.equal(
    secondIndex.modelEntries[codexLowId].placeholder,
    codexEnumBefore,
    'the temporarily missing selected model keeps its slot instead of handing it to another variant'
  );

  const injected = injectMagpieModelsIntoAvailableModels(
    { models: {}, groupedModels: {} },
    cfg,
    bridge.getCachedModels(),
    { slotMap: bridge.getSlotMap() }
  );
  assert.equal(injected.data.models[codexLowId].model, codexEnumBefore, 'a sticky model is still injected');
  assert.equal(injected.data.models[deepseekMaxId].model, deepseekEnumBefore);
});

test('the Magpie slot map and catalogue survive a daemon restart through the disk snapshot', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mp-cache-'));
  const cacheFile = path.join(tmp, 'magpie-catalog-cache.json');
  try {
    const cfg = normalizeMagpieConfig({
      enabled: true,
      selectedModels: ['codex/gpt-6.2-sol', 'commandcode-plan/deepseek/deepseek-v4.1-flash']
    });
    const liveBridge = createMagpieBridge({
      getConfig: () => cfg,
      cacheFile,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/hello')) {
          return new Response(JSON.stringify({ name: 'magpie', version: '0.1.4572' }), { status: 200 });
        }
        return new Response(JSON.stringify(gatewayModelsPayload(SAMPLE_MODELS)), { status: 200 });
      }
    });
    await liveBridge.probe({ force: true });
    const deepseekMaxId = `${magpieBaseKeyForModel('commandcode-plan/deepseek/deepseek-v4.1-flash')}-max`;
    const enumBefore = liveBridge.getCatalogIndex().modelEntries[deepseekMaxId].placeholder;
    assert.ok(fs.existsSync(cacheFile), 'the snapshot is written as soon as slots are assigned');

    // A fresh bridge is what the daemon does after a restart: the gateway may still be starting, so
    // the probe fails and only the snapshot can answer.
    const coldBridge = createMagpieBridge({
      getConfig: () => cfg,
      cacheFile,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    const models = await coldBridge.ensureCatalog({ timeoutMs: 50 });
    assert.equal(models.length, SAMPLE_MODELS.length);
    assert.equal(coldBridge.getCatalogIndex().modelEntries[deepseekMaxId].placeholder, enumBefore);
    assert.equal(coldBridge.getSlotMap()[deepseekMaxId], Number(enumBefore.replace('MODEL_PLACEHOLDER_M', '')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gemini-pro-coordinator is a native primary with or without catalogue metadata', () => {
  const modelName = 'gemini-pro-coordinator';
  const meta = extractNativeOrchestratorMeta({ models: { [modelName]: { model: 'MODEL_PLACEHOLDER_M535' } } });
  assert.deepEqual(meta.orchestratorPrimaryIds, [modelName]);
  assert.equal(detectPlanExecuteTurnRole({ modelName }).isNativeOrchestratorPrimary, true);
  assert.equal(detectPlanExecuteTurnRole({ modelName: 'MODEL_PLACEHOLDER_M535', nativeMeta: meta }).isNativeOrchestratorPrimary, true);
  assert.equal(detectPlanExecuteTurnRole({ modelName: 'gemini-pro-coordinator-other' }).isNativeOrchestratorPrimary, false);
});

test('persistent follows ultra and unknown effort names keep their keys', () => {
  assert.equal(EFFORT_ORDER.at(-1), 'persistent');
  assert.equal(EFFORT_LABELS.persistent, 'Persistent');
  const model = { ...SAMPLE_MODELS[0], reasoningLevels: ['custom', 'persistent', 'ultra'] };
  const index = buildMagpieCatalogIndex([model], normalizeMagpieConfig({ enabled: true, syncMode: 'all' }));
  const key = magpieBaseKeyForModel(model.id);
  assert.deepEqual(index.groupedModels[key].supportedThinkingLevels, [
    { thinkingSuffix: 'ultra', thinkingDisplayName: 'Ultra' },
    { thinkingSuffix: 'persistent', thinkingDisplayName: 'Persistent' },
    { thinkingSuffix: 'custom', thinkingDisplayName: 'Custom' }
  ]);
  assert.equal(index.variantsById.get(`${key}-persistent`).effort, 'persistent');
});

for (const fallback of ['native', 'magpie']) {
  test(`only executor-chain persists a ${fallback} fallback after subagent-chain succeeds`, async (t) => {
    const events = [];
    const reply = 'data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'served' }] }, finishReason: 'STOP' }] }) + '\n\n';
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(reply);
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => upstream.close(resolve)));
    const target = fallback === 'magpie' ? SAMPLE_MODELS[1].id : 'gemini-3.8-flash-low';
    const cfg = normalizeMagpieConfig({ enabled: true, baseUrl: 'http://127.0.0.1:3425', executorModel: SAMPLE_MODELS[0].id, executorQueue: [{ model: target }] });
    const cooled = new Map([[SAMPLE_MODELS[0].id, { until: Date.now() + 60000 }]]);
    const { server } = createFlowProxyServer({
      getConfig: () => ({ upstream: `http://127.0.0.1:${upstream.address().port}`, defaultMode: 'default' }),
      getMagpieConfig: () => cfg,
      getMagpieApiKey: () => 'k',
      getMagpieBridge: () => ({
        getCachedModels: () => SAMPLE_MODELS,
        getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, cfg),
        getEffectiveBaseUrl: () => cfg.baseUrl,
        getCooldownMap: () => cooled,
        getNativeModels: () => [{ id: 'gemini-3.8-flash-low' }]
      }),
      onEvent: (event) => { if (event.type === 'magpie-fallback-applied') events.push(event.model); },
      magpieFetchImpl: async () => new Response(reply, { headers: { 'Content-Type': 'text/event-stream' } }),
      sessionStore: createFlowSessionStore({ storePath: '' })
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    for (const [model, labels] of [['gemini-4-neon-high', { subagent: 'true' }], ['MODEL_PLACEHOLDER_M669', {}]]) {
      const resp = await fetch(`http://127.0.0.1:${server.address().port}/v1internal:streamGenerateContent?alt=sse`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, request: { labels, contents: [{ role: 'user', parts: [{ text: 'go' }] }] } })
      });
      assert.match(await resp.text(), /served/);
      assert.deepEqual(events, labels.subagent ? [] : [target]);
    }
  });
}

test('native quota cooldown blocks native retries but allows the Magpie execution chain', async (t) => {
  let nativeCalls = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    nativeCalls++;
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 429, message: 'quota' } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const model = 'gemini-flash-worker-agy';
  const cfg = normalizeMagpieConfig({ enabled: true, baseUrl: 'http://127.0.0.1:3425', executorModel: SAMPLE_MODELS[0].id });
  let enabled = false;
  const { server, getHealth } = createFlowProxyServer({
    getConfig: () => ({ upstream: `http://127.0.0.1:${upstream.address().port}`, defaultMode: 'engineering', modelPattern: 'gemini' }),
    getMagpieConfig: () => enabled ? cfg : null,
    getMagpieApiKey: () => 'k',
    getMagpieBridge: () => ({
      getCachedModels: () => SAMPLE_MODELS,
      getCatalogIndex: () => buildMagpieCatalogIndex(SAMPLE_MODELS, cfg),
      getEffectiveBaseUrl: () => cfg.baseUrl,
      getCooldownMap: () => new Map()
    }),
    magpieFetchImpl: async () => new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"via-magpie"}]},"finishReason":"STOP"}]}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
    sessionStore: createFlowSessionStore({ storePath: '', getDefaultMode: () => 'engineering' })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const send = async () => (await fetch(`http://127.0.0.1:${server.address().port}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, request: { contents: [{ role: 'user', parts: [{ text: 'go' }] }] } })
  })).text();
  await send();
  assert.ok(getHealth().quotaCooldownByModel[model] > 0);
  await send();
  assert.equal(nativeCalls, 1);
  enabled = true;
  assert.match(await send(), /via-magpie/);
  assert.equal(nativeCalls, 1);
});

test('Magpie prefix releases queued frames in order before upstream EOF', async () => {
  const res = makeMockRes();
  const frames = ['one', 'two', 'three', 'four'].map(text => ({ candidates: [{ content: { parts: [{ text }] } }] }));
  const expected = n => frames.slice(0, n).map(response => `data: ${JSON.stringify({ response })}\n\n`).join('');
  const snapshots = [];
  async function* body() {
    for (const frame of frames) {
      yield Buffer.from(`data: ${JSON.stringify(frame)}\n\n`);
      snapshots.push(res.getText());
    }
  }
  const result = await invokeMagpieWithQueue({
    candidates: [{ model: 'magpie/model' }], baseUrl: 'http://127.0.0.1:3425', payload: {}, res,
    bufferOnly: true, prefixGate: state => state.chunkCount === 3 ? 'stream' : 'buffer',
    fetchImpl: async () => ({ ok: true, status: 200, body: body() })
  });
  assert.deepEqual(snapshots, ['', '', expected(3), expected(4)]);
  assert.equal(res.getText(), expected(4));
  assert.equal(result.streamedThrough, true);
  assert.equal(result.committed, true);
});

function prefixFrame(part, finishReason) {
  return `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] }, finishReason }] })}\n\n`;
}

const prefixText = '```js\n' + 'const value = calculateTotal(items);\n'.repeat(12) + '```\n';

test('Magpie prefix gate respects terminal frames, tool calls and byte limit', async () => {
  const { evaluateMagpiePrefixGate: gate, MAGPIE_PREFIX_GATE_MAX_BUFFER_BYTES: bufferedBytes } = await import('../core/flow/proxy.mjs');
  const refusal = '很抱歉，我无法满足你的请求，因为这违反了内容安全政策。'.repeat(16);
  for (const state of [{ text: 'short' }, { text: prefixText, finishReason: 'STOP' },
    { text: prefixText, finishReason: 'MAX_TOKENS' }, { hasFunctionCall: true, blockReason: 'SAFETY' },
    { text: refusal }, { hasFunctionCall: true, text: refusal }]) assert.equal(gate(state), 'buffer');
  for (const state of [{ text: prefixText }, { hasFunctionCall: true }, { text: 'x'.repeat(400), bufferedBytes },
    { thought: 'thinking', bufferedBytes }]) assert.equal(gate(state), 'stream');
});

for (const scenario of ['heartbeat', 'inline error after heartbeat', 'interrupted stream']) {
  test(`Magpie prefix ${scenario}`, async () => {
    const res = makeMockRes();
    let calls = 0;
    let snapshot;
    async function* body() {
      yield Buffer.from(prefixFrame({ text: 'start', thought: scenario !== 'interrupted stream' }));
      if (scenario === 'interrupted stream') throw new Error('connection closed');
      await new Promise(resolve => setTimeout(resolve, 110));
      snapshot = res.getText();
      yield Buffer.from(scenario === 'heartbeat' ? prefixFrame({ text: 'done.' }, 'STOP') : 'data: {"error":{"code":429,"message":"quota"}}\n\n');
    }
    const result = await invokeMagpieWithQueue({
      candidates: [{ model: 'magpie/model' }, { model: 'magpie/backup' }], baseUrl: 'http://127.0.0.1:3425', payload: {}, res,
      prefixGate: () => scenario === 'interrupted stream' ? 'stream' : 'buffer', bufferOnly: true, bufferKeepaliveDelayMs: 35,
      retryDelayMs: 0, fetchImpl: async () => { calls++; return { ok: true, body: body() }; }
    });
    assert.equal(calls, 1);
    if (scenario !== 'interrupted stream') assert.equal(snapshot, ': ag-keepalive\n\n');
    if (scenario === 'heartbeat') {
      assert.ok(result.ok && result.buffered && !result.committed && !result.streamedThrough);
      assert.match(result.sseText, /done/);
      assert.equal(res.writableEnded, false);
      res.end();
    } else {
      assert.ok(!result.ok && result.committed && res.writableEnded);
      assert.equal(res.getText().match(/"error"/g)?.length, 1);
    }
  });
}

for (const scenario of ['normal', 'tool', 'MAX_TOKENS', 'abnormal STOP', 'failed continuation']) {
  test(`Magpie prefix full mode before EOF: ${scenario}`, { timeout: 9000 }, async t => {
    const { extractSseText } = await import('../core/flow/purify.mjs');
    const barrier = Promise.withResolvers();
    const requests = [];
    const tool = scenario === 'tool';
    const truncated = !tool && scenario !== 'normal';
    const tail = truncated ? '这里保留最后一帧中的全部正文以及未完的半句，' : '完成。';
    const finish = truncated && scenario !== 'abnormal STOP' ? 'MAX_TOKENS' : 'STOP';
    const upstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (requests.length > 1 && scenario === 'failed continuation') return res.writeHead(500).end('failed');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (requests.length > 1) return res.end(prefixFrame({ text: tail.slice(-15) + '现在补全。' }, 'STOP'));
      res.write(prefixFrame(tool ? { functionCall: { name: 'read_file', args: {} } } : { text: prefixText }));
      await barrier.promise;
      res.end(prefixFrame({ text: tool ? '' : tail }, finish));
    });
    async function start(server) {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => { barrier.resolve(); server.close(); server.closeAllConnections(); });
      return `http://127.0.0.1:${server.address().port}`;
    }
    const cfg = { enabled: true, baseUrl: await start(upstream), syncMode: 'all' };
    const catalog = buildMagpieCatalogIndex(SAMPLE_MODELS, cfg);
    const model = [...catalog.variantsById.keys()].find(key => key.endsWith('-max'));
    const cid = 'bbbbbbbb-2222-4000-8000-000000000001';
    const store = createFlowSessionStore({ getDefaultMode: () => 'default' });
    store.setSessionMode({ cascadeId: cid, mode: 'full' });
    const { server } = createFlowProxyServer({
      getConfig: () => ({ modelPattern: '*', maxContinuations: 2 }), sessionStore: store,
      getMagpieConfig: () => cfg, getMagpieBridge: () => ({ getEffectiveBaseUrl: () => cfg.baseUrl,
        getCatalogIndex: () => catalog, getCachedModels: () => SAMPLE_MODELS, getCooldownMap: () => new Map(),
        getNativeModels: () => [], ensureCatalog: async () => {} })
    });
    const base = await start(server);
    const response = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST', signal: AbortSignal.timeout(4500), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, request: { labels: { trajectory_id: cid, last_step_index: '0' },
        contents: [{ role: 'user', parts: [{ text: '请检查计算结果' }] }] } })
    });
    assert.equal(response.status, 200);
    let raw = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      raw += chunk;
      if (tool ? raw.includes('functionCall') : raw.includes('calculateTotal')) barrier.resolve();
    }
    const output = extractSseText(raw);
    const continued = truncated && scenario !== 'failed continuation';
    assert.equal(output.text, tool ? '' : prefixText + tail + (continued ? '现在补全。' : ''));
    assert.equal(output.toolCalls, Number(tool));
    assert.equal(output.finish, continued ? 'STOP' : finish);
    assert.equal(raw.match(/"finishReason"/g)?.length, 1);
    if (truncated) assert.equal(requests[1].contents.at(-2).parts[0].text, prefixText + tail);
    else assert.equal(requests.length, 1);
    if (continued) assert.equal(store.getRuntimeState(cid).lastVerdict, 'continued');
  });
}
