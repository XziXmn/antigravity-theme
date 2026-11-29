/**
 * tests/tool-schema.test.mjs
 *
 * The schema normalizer is the contract between Antigravity's Gemini dialect and whatever
 * validates the forwarded request. Each test below pins one rule taken from the two reference
 * gateways (sub2api / new-api) so a future edit cannot quietly regress it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCHEMA_DIALECT_ANTHROPIC,
  SCHEMA_DIALECT_GEMINI,
  SCHEMA_DIALECT_JSON,
  SCHEMA_DIALECT_OPENAI,
  SCHEMA_MAX_DEPTH,
  DECLARATION_SCHEMA_CHANNELS,
  coerceNodeNumericKeywords,
  findSchemaMisfits,
  findSchemaViolations,
  flattenRootUnion,
  isUnsupportedOpenAIPattern,
  isUnsupportedRE2Pattern,
  mergeSchemaAllOf,
  normalizeFunctionDeclarations,
  normalizeToolSchema,
  parseSchemaNumber,
  walkSchema
} from '../core/flow/tool-schema.mjs';

// ---------------------------------------------------------------------------
// Keywords
// ---------------------------------------------------------------------------

test('parseSchemaNumber accepts numeric strings and rejects everything else', () => {
  assert.equal(parseSchemaNumber('12'), 12);
  assert.equal(parseSchemaNumber(' 12 '), 12);
  assert.equal(parseSchemaNumber('-3'), -3);
  assert.equal(parseSchemaNumber('0.5'), 0.5);
  assert.equal(parseSchemaNumber('+2e3'), 2000);
  assert.equal(parseSchemaNumber(7), 7);

  assert.equal(parseSchemaNumber('twelve'), undefined);
  assert.equal(parseSchemaNumber('12px'), undefined);
  assert.equal(parseSchemaNumber(''), undefined);
  assert.equal(parseSchemaNumber(NaN), undefined);
  assert.equal(parseSchemaNumber(Infinity), undefined);
  assert.equal(parseSchemaNumber(null), undefined);
  assert.equal(parseSchemaNumber(true), undefined);
  assert.equal(parseSchemaNumber({}), undefined);
});

test('integer keywords round while number keywords stay fractional', () => {
  const node = { maxItems: '12', minLength: '2.6', minimum: '0.5', maximum: '10', multipleOf: '0.25' };
  const stats = { numbers: 0, notes: [] };
  coerceNodeNumericKeywords(node, stats);
  assert.equal(node.maxItems, 12);
  assert.equal(node.minLength, 3);
  assert.equal(node.minimum, 0.5);
  assert.equal(node.maximum, 10);
  assert.equal(node.multipleOf, 0.25);
});

test('unparseable numeric keywords are dropped, never forwarded as strings', () => {
  const schema = { type: 'array', items: { type: 'string' }, maxItems: 'twelve', minimum: 'lots' };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('maxItems' in schema, false);
  assert.equal('minimum' in schema, false);
});

// ---------------------------------------------------------------------------
// The reported production failure
// ---------------------------------------------------------------------------

test('reproduces and fixes the update_steps failure: "12" is not of type "integer"', () => {
  const parameters = {
    type: 'object',
    properties: {
      steps: {
        type: 'array',
        maxItems: '12',
        minItems: '1',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: '120' },
            status: { enum: ['pending', 'in_progress', 'done'] }
          },
          required: ['title']
        }
      }
    },
    required: ['steps']
  };

  for (const dialect of [SCHEMA_DIALECT_OPENAI, SCHEMA_DIALECT_GEMINI, SCHEMA_DIALECT_ANTHROPIC, SCHEMA_DIALECT_JSON]) {
    const copy = structuredClone(parameters);
    normalizeToolSchema(copy, { dialect });
    // The exact upstream error is caused by a string reaching an integer-typed slot.
    assert.equal(typeof copy.properties.steps.maxItems, 'number', dialect);
    assert.equal(copy.properties.steps.maxItems, 12, dialect);
    assert.equal(typeof copy.properties.steps.minItems, 'number', dialect);
    assert.deepEqual(findSchemaViolations(copy, { dialect }), [], dialect);
  }
});

// ---------------------------------------------------------------------------
// Walker correctness
// ---------------------------------------------------------------------------

test('a parameter named like a schema keyword is never treated as one', () => {
  const schema = {
    type: 'object',
    properties: {
      maxItems: { type: 'integer', description: 'a field literally called maxItems' },
      minLength: { type: 'string' },
      enum: { type: 'string' }
    },
    required: ['maxItems', 'minLength', 'enum']
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(Object.keys(schema.properties).sort(), ['enum', 'maxItems', 'minLength']);
  assert.equal(schema.properties.maxItems.description, 'a field literally called maxItems');
  assert.deepEqual(schema.required.sort(), ['enum', 'maxItems', 'minLength']);
});

test('instance data is never rewritten', () => {
  const schema = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['maxItems', '$ref', '12'], default: 'maxItems' },
      example: { type: 'object', examples: [{ maxItems: '99' }] }
    }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.properties.mode.enum, ['maxItems', '$ref', '12']);
  assert.equal(schema.properties.mode.default, 'maxItems');
  assert.equal(schema.properties.example.examples[0].maxItems, '99');
});

test('walkSchema reports depth and skips instance subtrees', () => {
  const depths = [];
  const schema = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } };
  walkSchema(schema, (node, depth) => depths.push(depth));
  assert.deepEqual(depths, [0, 1, 2]);
});

test('deepCleanUndefined strips the "[undefined]" sentinel Antigravity emits', () => {
  const schema = { type: 'object', properties: { a: { type: 'string', description: '[undefined]' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('description' in schema.properties.a, false);
});

// ---------------------------------------------------------------------------
// $ref
// ---------------------------------------------------------------------------

test('$ref is inlined and the definition bag is consumed', () => {
  const schema = {
    type: 'object',
    $defs: { Step: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
    properties: { step: { $ref: '#/$defs/Step' } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('$defs' in schema, false);
  assert.equal(schema.properties.step.type, 'object');
  assert.deepEqual(schema.properties.step.required, ['title']);
});

test('legacy `definitions` and escaped pointer segments resolve', () => {
  const schema = {
    type: 'object',
    definitions: { 'a/b': { type: 'string' }, 'til~de': { type: 'number' } },
    properties: {
      slash: { $ref: '#/definitions/a~1b' },
      tilde: { $ref: '#/definitions/til~0de' }
    }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.properties.slash.type, 'string');
  assert.equal(schema.properties.tilde.type, 'number');
});

test('sibling keywords win over the referenced definition', () => {
  const schema = {
    type: 'object',
    $defs: { Named: { type: 'string', description: 'from def' } },
    properties: { field: { $ref: '#/$defs/Named', description: 'local wins' } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.properties.field.description, 'local wins');
  assert.equal(schema.properties.field.type, 'string');
});

test('a recursive definition terminates and keeps the scalar identity', () => {
  const schema = {
    type: 'object',
    $defs: {
      Node: { type: 'object', properties: { label: { type: 'string' }, next: { $ref: '#/$defs/Node' } } }
    },
    properties: { root: { $ref: '#/$defs/Node' } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.properties.root.type, 'object');
  // The cycle is broken at the outermost repeat: the nested `next` keeps the referenced node's
  // scalar identity so the argument is still self-describing, but carries no structure.
  const next = schema.properties.root.properties.next;
  assert.equal(next.type, 'object');
  assert.equal(next.properties, undefined);
  assert.deepEqual(findSchemaViolations(schema, { dialect: SCHEMA_DIALECT_OPENAI }), []);
});

test('a dangling $ref is removed instead of being forwarded', () => {
  const schema = { type: 'object', properties: { bad: { $ref: '#/$defs/Missing' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('$ref' in schema.properties.bad, false);
});

test('$ref survives the Gemini pipeline, which otherwise deletes unknown keywords', () => {
  const schema = {
    type: 'object',
    $defs: { S: { type: 'string', maxLength: '10' } },
    properties: { name: { $ref: '#/$defs/S' } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.name.type, 'string');
  assert.equal(schema.properties.name.maxLength, 10);
});

// ---------------------------------------------------------------------------
// allOf
// ---------------------------------------------------------------------------

test('allOf merges properties, unions required, and keeps first-wins scalars', () => {
  const node = {
    allOf: [
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], description: 'first' },
      { type: 'object', properties: { b: { type: 'number' } }, required: ['b'], description: 'second' }
    ]
  };
  const stats = { allOf: 0, notes: [] };
  mergeSchemaAllOf(node, stats);
  assert.equal(node.allOf, undefined);
  assert.deepEqual(Object.keys(node.properties).sort(), ['a', 'b']);
  assert.deepEqual(node.required.sort(), ['a', 'b']);
  assert.equal(node.description, 'first');
  assert.equal(stats.allOf, 1);
});

test('nested allOf is merged before the root type is inferred', () => {
  const schema = { properties: { x: { allOf: [{ type: 'object', properties: { y: { type: 'string' } } }] } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.type, 'object');
  assert.equal(schema.properties.x.type, 'object');
});

// ---------------------------------------------------------------------------
// Unions
// ---------------------------------------------------------------------------

test('root oneOf flattens to an object and intersects required', () => {
  const schema = {
    oneOf: [
      { type: 'object', properties: { a: { type: 'string' }, shared: { type: 'string' } }, required: ['a', 'shared'] },
      { type: 'object', properties: { b: { type: 'number' }, shared: { type: 'string' } }, required: ['b', 'shared'] }
    ]
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_ANTHROPIC });
  assert.equal(schema.oneOf, undefined);
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties).sort(), ['a', 'b', 'shared']);
  // Only `shared` is required by every branch of an exclusive union.
  assert.deepEqual(schema.required, ['shared']);
});

test('differing constraints on the same property become a nested anyOf', () => {
  const schema = {
    anyOf: [
      { type: 'object', properties: { value: { type: 'string', maxLength: 10 } } },
      { type: 'object', properties: { value: { type: 'string', maxLength: 40 } } }
    ]
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_ANTHROPIC });
  assert.equal(Array.isArray(schema.properties.value.anyOf), true);
  assert.deepEqual(schema.properties.value.anyOf.map((b) => b.maxLength), [10, 40]);
});

test('identical constraints are not duplicated into an anyOf', () => {
  const schema = {
    anyOf: [
      { type: 'object', properties: { value: { type: 'string', maxLength: 10 } } },
      { type: 'object', properties: { value: { type: 'string', maxLength: 10 } } }
    ]
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_ANTHROPIC });
  assert.equal(schema.properties.value.maxLength, 10);
  assert.equal(schema.properties.value.anyOf, undefined);
});

test('allOf required is the union, oneOf required is the intersection', () => {
  const allOf = { allOf: [{ properties: { a: {} }, required: ['a'] }, { properties: { b: {} }, required: ['b'] }] };
  flattenRootUnion(allOf, { unions: 0, notes: [] });
  assert.deepEqual(allOf.required.sort(), ['a', 'b']);
});

test('non-object union branches contribute nothing but do not break the flatten', () => {
  const schema = {
    anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'string' }, { type: 'null' }]
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_ANTHROPIC });
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties), ['a']);
});

test('a bare object union implies an object root for OpenAI', () => {
  const schema = { anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object' }] };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.type, 'object');
});

// ---------------------------------------------------------------------------
// Tuples
// ---------------------------------------------------------------------------

test('tuple items degrade to the most structured branch', () => {
  const schema = { type: 'array', items: [{ type: 'string' }, { type: 'object', properties: { a: { type: 'string' } } }] };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(Array.isArray(schema.items), false);
  assert.equal(schema.items.type, 'object');
});

test('an all-scalar tuple falls back to a string branch', () => {
  const schema = { type: 'array', items: [] };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.items.type, 'string');
});

test('prefixItems becomes items and is removed', () => {
  const schema = { type: 'array', prefixItems: [{ type: 'number' }, { type: 'string' }] };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.prefixItems, undefined);
  // The representative branch is the first non-null typed branch, order preserved.
  assert.equal(schema.items.type, 'number');
});

// ---------------------------------------------------------------------------
// enum / const
// ---------------------------------------------------------------------------

test('Gemini drops a non-string enum but keeps the declared type', () => {
  const schema = { type: 'object', properties: { n: { type: 'integer', enum: [1, 2, 3] } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.n.enum, undefined);
  assert.equal(schema.properties.n.type, 'integer');
});

test('Gemini keeps a string enum intact', () => {
  const schema = { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b'] } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.deepEqual(schema.properties.s.enum, ['a', 'b']);
});

test('OpenAI and JSON dialects keep mixed enums', () => {
  for (const dialect of [SCHEMA_DIALECT_OPENAI, SCHEMA_DIALECT_JSON]) {
    const schema = { type: 'object', properties: { n: { enum: [1, 'two', null] } } };
    normalizeToolSchema(schema, { dialect });
    assert.deepEqual(schema.properties.n.enum, [1, 'two', null], dialect);
  }
});

test('const becomes a single-member enum and infers a missing type', () => {
  const schema = {
    type: 'object',
    properties: {
      s: { const: 'fixed' },
      n: { const: 3 },
      f: { const: 1.5 },
      b: { const: true }
    }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.properties.s.enum, ['fixed']);
  assert.equal(schema.properties.s.type, 'string');
  assert.equal(schema.properties.n.type, 'integer');
  assert.equal(schema.properties.f.type, 'number');
  assert.equal(schema.properties.b.type, 'boolean');
  assert.equal('const' in schema.properties.s, false);
});

test('const narrows an existing enum to their intersection', () => {
  const schema = { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b', 'c'], const: 'b' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.properties.s.enum, ['b']);
});

// ---------------------------------------------------------------------------
// type / nullable
// ---------------------------------------------------------------------------

test('Gemini lowers a type array and records nullability', () => {
  const schema = { type: 'object', properties: { s: { type: ['String', 'null'] }, t: { type: 'null' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.s.type, 'string');
  assert.equal(schema.properties.s.nullable, true);
  assert.equal(schema.properties.t.type, 'string');
  assert.equal(schema.properties.t.nullable, true);
});

test('Gemini normalizes type casing', () => {
  const schema = { type: 'object', properties: { s: { type: 'STRING' }, o: { type: 'Object' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.s.type, 'string');
  assert.equal(schema.properties.o.type, 'object');
});

test('an invalid type name is removed rather than forwarded', () => {
  const schema = { type: 'object', properties: { s: { type: 'wat' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal('type' in schema.properties.s, false);
});

test('OpenAPI nullable expands into a type array plus a null enum member', () => {
  const schema = {
    type: 'object',
    properties: {
      s: { type: 'string', nullable: true },
      e: { type: 'string', enum: ['a', 'b'], nullable: true }
    }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.properties.s.type, ['string', 'null']);
  assert.equal('nullable' in schema.properties.s, false);
  assert.deepEqual(schema.properties.e.enum, ['a', 'b', null]);
});

// ---------------------------------------------------------------------------
// required
// ---------------------------------------------------------------------------

test('required is aligned to declared properties and dropped when empty', () => {
  const schema = {
    type: 'object',
    properties: { a: { type: 'string' } },
    required: ['a', 'ghost']
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.required, ['a']);

  const allGhost = { type: 'object', properties: { a: { type: 'string' } }, required: ['ghost'] };
  normalizeToolSchema(allGhost, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('required' in allGhost, false);
});

test('null required and null properties are removed', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: null };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal('required' in schema, false);

  const broken = { type: 'object', properties: null };
  normalizeToolSchema(broken, { dialect: SCHEMA_DIALECT_JSON });
  assert.equal('properties' in broken, false);
});

test('non-string required members are filtered out', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 7, null] };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(schema.required, ['a']);
});

// ---------------------------------------------------------------------------
// Gemini whitelist and typed/raw channels
// ---------------------------------------------------------------------------

test('Gemini whitelist keeps the typed subset and records every drop', () => {
  const schema = {
    type: 'object',
    title: 'Args',
    description: 'inputs',
    properties: { a: { type: 'string', format: 'date' } },
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:x',
    exclusiveMaximum: 10,
    dependentRequired: { a: ['b'] }
  };
  const result = normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.title, 'Args');
  assert.equal(schema.properties.a.format, 'date');
  assert.equal('$id' in schema, false);
  assert.equal('dependentRequired' in schema, false);
  assert.equal(result.stats.whitelist >= 2, true);
  assert.equal(result.stats.notes.some((n) => n.includes('$id')), true);
});

test('a Gemini array always carries a non-empty items schema', () => {
  const schema = { type: 'object', properties: { a: { type: 'array', items: {} } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.a.items.type, 'string');
});

test('items is stripped from a non-array Gemini schema', () => {
  const schema = { type: 'object', properties: { a: { type: 'string', items: { type: 'string' } } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal('items' in schema.properties.a, false);
});

test('Gemini rewrites oneOf as anyOf', () => {
  const schema = {
    type: 'object',
    properties: { v: { oneOf: [{ type: 'string' }, { type: 'number' }] } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.properties.v.oneOf, undefined);
  assert.equal(Array.isArray(schema.properties.v.anyOf), true);
});

test('Gemini keeps a missing root type as object', () => {
  const schema = { properties: { a: { type: 'string' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(schema.type, 'object');
});

test('typed parameters and raw JSON Schema channels are treated differently', () => {
  const tools = [
    {
      functionDeclarations: [
        {
          name: 'search',
          parameters: {
            type: 'object',
            properties: { q: { type: 'string', pattern: '^[a-z]+$' } },
            additionalProperties: false
          },
          parametersJsonSchema: {
            type: 'object',
            properties: { q: { type: 'string', pattern: '^[a-z]+$' } },
            additionalProperties: false
          }
        }
      ]
    }
  ];

  normalizeFunctionDeclarations(tools, { dialect: SCHEMA_DIALECT_GEMINI });
  const decl = tools[0].functionDeclarations[0];
  // Typed channel: `additionalProperties` cannot be serialized by Gemini's Schema message.
  assert.equal('additionalProperties' in decl.parameters, false);
  // Raw channel: passed through as real JSON Schema, so the constraint stays.
  assert.equal(decl.parametersJsonSchema.additionalProperties, false);
  assert.equal(decl.parametersJsonSchema.properties.q.pattern, '^[a-z]+$');
});

test('every declaration channel is declared as typed or raw', () => {
  for (const key of ['parameters', 'parametersJsonSchema', 'responseSchema', 'response_json_schema']) {
    assert.equal(key in DECLARATION_SCHEMA_CHANNELS, true, key);
  }
  assert.equal(DECLARATION_SCHEMA_CHANNELS.parameters, 'typed');
  assert.equal(DECLARATION_SCHEMA_CHANNELS.parametersJsonSchema, 'raw');
});

test('empty-object parameters are omitted entirely for Gemini', () => {
  const tools = [{ functionDeclarations: [{ name: 'ping', parameters: { type: 'object', properties: {} } }] }];
  const result = normalizeFunctionDeclarations(tools, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal('parameters' in tools[0].functionDeclarations[0], false);
  assert.deepEqual(result.dropped, ['parameters']);
});

test('snake_case functionDeclarations are recognized', () => {
  const tools = [{ function_declarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { maxItems: '4' } } } }] }];
  normalizeFunctionDeclarations(tools, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(tools[0].function_declarations[0].parameters.properties.n.maxItems, 4);
});

// ---------------------------------------------------------------------------
// Depth
// ---------------------------------------------------------------------------

test('Gemini degrades past the depth cap instead of failing the request', () => {
  let deep = { type: 'string', maxLength: 5 };
  for (let i = 0; i < SCHEMA_MAX_DEPTH + 5; i += 1) {
    deep = { type: 'object', properties: { child: deep }, description: `level ${i}` };
  }
  const result = normalizeToolSchema(deep, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(result.stats.depth > 0, true);
  assert.equal(result.stats.notes.some((n) => n.includes('truncated')), true);

  // Walk to the cap: that node keeps its scalar identity but its structure is gone, so the
  // wire size stops growing instead of the request failing.
  let cursor = deep;
  let depth = 0;
  while (cursor && cursor.properties && cursor.properties.child && depth < SCHEMA_MAX_DEPTH) {
    cursor = cursor.properties.child;
    depth += 1;
  }
  assert.equal(depth, SCHEMA_MAX_DEPTH);
  assert.equal(cursor.type, 'object');
  assert.equal(cursor.properties, undefined);
  assert.equal(typeof cursor.description, 'string');
});

test('the depth cap is configurable', () => {
  const schema = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string', maxLength: 3 } } } } };
  const result = normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI, maxDepth: 1 });
  assert.equal(result.stats.depth > 0, true);
});

// ---------------------------------------------------------------------------
// Patterns per dialect
// ---------------------------------------------------------------------------

test('OpenAI rejects lookaround, .NET named groups and reserved escapes only', () => {
  assert.equal(isUnsupportedOpenAIPattern('(?<=x)y'), true);
  assert.equal(isUnsupportedOpenAIPattern('(?<!x)y'), true);
  assert.equal(isUnsupportedOpenAIPattern('(?=x)'), true);
  assert.equal(isUnsupportedOpenAIPattern('(?!x)'), true);
  assert.equal(isUnsupportedOpenAIPattern("(?'n'x)"), true);
  assert.equal(isUnsupportedOpenAIPattern('\\p{L}'), true);
  assert.equal(isUnsupportedOpenAIPattern('\\R'), true);

  // Python's `(?P<name>...)` named groups and backreferences are legal there.
  assert.equal(isUnsupportedOpenAIPattern('(?P<year>\\d{4})'), false);
  assert.equal(isUnsupportedOpenAIPattern('(a)\\1'), false);
  assert.equal(isUnsupportedOpenAIPattern('^[a-z0-9_-]+$'), false);
});

test('Anthropic RE2 rejects lookaround and backreferences but keeps named groups', () => {
  assert.equal(isUnsupportedRE2Pattern('(?=x)'), true);
  assert.equal(isUnsupportedRE2Pattern('(a)\\1'), true);
  assert.equal(isUnsupportedRE2Pattern('(?P<year>\\d{4})'), false);
  assert.equal(isUnsupportedRE2Pattern('\\p{L}'), false);
});

test('dropping a pattern property reopens a closed object', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    patternProperties: { '^(?=x)': { type: 'string' }, '^[a-z]+$': { type: 'number' } }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.deepEqual(Object.keys(schema.patternProperties), ['^[a-z]+$']);
  assert.equal(schema.additionalProperties, true);
});

test('Gemini drops a pattern its RE2 engine cannot compile', () => {
  const schema = {
    type: 'object',
    properties: {
      ok: { type: 'string', pattern: '^[a-z]+$' },
      lookahead: { type: 'string', pattern: '^(?=.*[A-Z]).+$' },
      backref: { type: 'string', pattern: '(a)\\1' }
    }
  };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  // `pattern` is an allowed keyword, but only when the engine can actually compile it.
  assert.equal(schema.properties.ok.pattern, '^[a-z]+$');
  assert.equal(schema.properties.lookahead.pattern, undefined);
  assert.equal(schema.properties.backref.pattern, undefined);
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

test('findSchemaMisfits reports what the target cannot express', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      n: { type: 'integer', enum: [1, 2], exclusiveMinimum: 0 },
      tuple: { type: 'array', items: [{ type: 'string' }] },
      multi: { type: ['string', 'null'] }
    }
  };
  const misfits = findSchemaMisfits(schema, { dialect: SCHEMA_DIALECT_GEMINI });
  assert.equal(misfits.includes('additionalProperties'), false);
  assert.equal(misfits.includes('exclusiveMinimum'), true);
  assert.equal(misfits.includes('non-string enum values'), true);
  assert.equal(misfits.includes('tuple items'), true);
  assert.equal(misfits.includes('type arrays'), true);
});

test('findSchemaViolations is empty for every dialect on a normalized schema', () => {
  const raw = {
    type: 'object',
    $defs: { S: { type: 'string', maxLength: '8' } },
    properties: {
      a: { $ref: '#/$defs/S' },
      b: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] },
      c: { type: ['string', 'null'] },
      d: { allOf: [{ type: 'object', properties: { e: { type: 'string' } } }] }
    },
    required: ['a', 'missing']
  };
  for (const dialect of [SCHEMA_DIALECT_OPENAI, SCHEMA_DIALECT_GEMINI, SCHEMA_DIALECT_ANTHROPIC, SCHEMA_DIALECT_JSON]) {
    const copy = structuredClone(raw);
    normalizeToolSchema(copy, { dialect });
    assert.deepEqual(findSchemaViolations(copy, { dialect }), [], dialect);
  }
});

test('findSchemaViolations flags a schema that was never normalized', () => {
  const dirty = { type: 'object', properties: { a: { maxItems: '12', $ref: '#/x' } } };
  const violations = findSchemaViolations(dirty, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(violations.includes('maxItems is not a number'), true);
  assert.equal(violations.includes('unresolved $ref'), true);
});

// ---------------------------------------------------------------------------
// Idempotence and immutability
// ---------------------------------------------------------------------------

test('normalization is idempotent for every dialect', () => {
  const raw = {
    type: 'object',
    $defs: { S: { type: 'string', maxLength: '8', enum: ['a', 'b'] } },
    properties: {
      a: { $ref: '#/$defs/S' },
      b: { type: 'array', items: [{ type: 'string' }], maxItems: '4' },
      c: { type: ['string', 'null'] },
      d: { const: 3 },
      e: { allOf: [{ type: 'object', properties: { f: { type: 'string', pattern: '(?=x)' } } }] }
    },
    required: ['a', 'ghost']
  };
  for (const dialect of [SCHEMA_DIALECT_OPENAI, SCHEMA_DIALECT_GEMINI, SCHEMA_DIALECT_ANTHROPIC, SCHEMA_DIALECT_JSON]) {
    const once = structuredClone(raw);
    normalizeToolSchema(once, { dialect });
    const snapshot = JSON.stringify(once);
    const second = normalizeToolSchema(once, { dialect });
    assert.equal(JSON.stringify(once), snapshot, `${dialect} not idempotent`);
    assert.equal(second.stats.numbers, 0, `${dialect} re-coerced numbers`);
    assert.equal(second.stats.refs, 0, `${dialect} re-inlined refs`);
  }
});

test('a non-object schema is returned untouched instead of throwing', () => {
  for (const value of [null, undefined, 'x', 12, [], true]) {
    const result = normalizeToolSchema(value, { dialect: SCHEMA_DIALECT_OPENAI });
    assert.equal(result.changed, false);
  }
});

test('normalization runs on the caller-supplied object, not a copy', () => {
  const schema = { type: 'object', properties: { n: { maxItems: '3' } } };
  normalizeToolSchema(schema, { dialect: SCHEMA_DIALECT_OPENAI });
  assert.equal(schema.properties.n.maxItems, 3);
});

// ---------------------------------------------------------------------------
// Scale
// ---------------------------------------------------------------------------

test('a large tool set normalizes without blowing up', () => {
  const tools = [];
  for (let i = 0; i < 40; i += 1) {
    const properties = {};
    for (let j = 0; j < 12; j += 1) {
      properties[`field_${j}`] = { type: 'string', maxLength: String(10 + j), pattern: '(?=x)' };
    }
    tools.push({
      functionDeclarations: [
        { name: `fn_${i}`, parameters: { type: 'object', properties: structuredClone(properties), required: ['field_0', 'ghost'] } }
      ]
    });
  }
  const started = process.hrtime.bigint();
  const result = normalizeFunctionDeclarations(tools, { dialect: SCHEMA_DIALECT_GEMINI });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(result.repaired, 40);
  assert.equal(result.stats.numbers, 480);
  assert.equal(elapsedMs < 500, true, `took ${elapsedMs.toFixed(1)}ms`);
  for (const tool of tools) {
    const params = tool.functionDeclarations[0].parameters;
    assert.deepEqual(params.required, ['field_0']);
    assert.equal(typeof params.properties.field_0.maxLength, 'number');
  }
});
