/**
 * core/flow/tool-schema.mjs
 *
 * Complete tool-schema normalization for the three dialects an Antigravity turn can be
 * forwarded to. Antigravity emits Gemini-dialect `functionDeclarations`; every downstream
 * that is not Gemini natively has to be handed a schema it can actually validate.
 *
 * The processing sets below are a faithful port of the two reference gateways:
 *
 *   Wei-Shaw/sub2api
 *     - pkg/antigravity/schema_cleaner.go            (Gemini target: whitelist, $ref, allOf,
 *                                                     prefixItems, union merge, const, nullable,
 *                                                     empty-object, required align, constraint hint)
 *     - service/openai_responses_tool_schema.go      (OpenAI target: null root type, null
 *                                                     required, Python-re patterns,
 *                                                     patternProperties + additionalProperties)
 *     - apicompat/responses_to_anthropic_tool_schema.go (Anthropic root unions)
 *
 *   Calcium-Ion/new-api
 *     - relayconvert/internal/shared/gemini/schema.go   (whitelist, depth cap + shallow
 *                                                       fallback, enum policy, parameters vs
 *                                                       parametersJsonSchema dual channel,
 *                                                       int64 bounds sent as strings)
 *     - relayconvert/internal/shared/claude/schema.go   (root union with per-keyword required
 *                                                       semantics, order-preserving)
 *
 * Nothing is silently discarded: every transform either re-expresses the constraint in a form
 * the target accepts, or records what was lost in `stats.notes` for the diagnostics panel.
 */

// ---------------------------------------------------------------------------
// Dialects
// ---------------------------------------------------------------------------

/** Targets a tool declaration can be normalized for. */
export const SCHEMA_DIALECT_OPENAI = 'openai';
export const SCHEMA_DIALECT_GEMINI = 'gemini';
export const SCHEMA_DIALECT_ANTHROPIC = 'anthropic';

/**
 * Plain JSON Schema: repairs that are correct under any consumer, with no dialect-specific
 * loss. Used for Gemini's `parametersJsonSchema` channel, which is passed through as raw JSON
 * Schema rather than serialized into the typed `Schema` message.
 */
export const SCHEMA_DIALECT_JSON = 'json';

export const SCHEMA_DIALECTS = Object.freeze([
  SCHEMA_DIALECT_OPENAI,
  SCHEMA_DIALECT_GEMINI,
  SCHEMA_DIALECT_ANTHROPIC,
  SCHEMA_DIALECT_JSON
]);

/** new-api caps recursion at 64 and degrades to a shallow schema past it. */
export const SCHEMA_MAX_DEPTH = 64;

// ---------------------------------------------------------------------------
// JSON Schema keyword taxonomy
// ---------------------------------------------------------------------------

/**
 * Keywords whose value is *data*, never a nested schema. Descending into them would let the
 * walker rewrite user payload — `enum: ["$ref"]` must stay a string literal.
 */
const INSTANCE_KEYS = new Set(['enum', 'default', 'examples', 'example', 'const']);

/** Keywords whose value is a `name -> schema` map. The map's keys are not keywords. */
const MAP_SCHEMA_KEYS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions'
]);

/** Keywords whose value is an array of schemas. */
const LIST_SCHEMA_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);

/** Keywords whose value is a single schema. */
const SINGLE_SCHEMA_KEYS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'contentSchema'
]);

/** Integer-valued keywords. Gemini's proto JSON encoding emits these as strings. */
export const INTEGER_SCHEMA_KEYS = Object.freeze([
  'maxItems',
  'minItems',
  'maxLength',
  'minLength',
  'maxProperties',
  'minProperties',
  'maxContains',
  'minContains'
]);

/** Number-valued keywords. */
export const NUMBER_SCHEMA_KEYS = Object.freeze([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf'
]);

/**
 * Gemini's typed `Schema` message, ported from new-api's `geminiOpenAPISchemaAllowedFields`.
 * Anything outside this set cannot be serialized into the proto and must be dropped or
 * rewritten before the call.
 */
export const GEMINI_ALLOWED_SCHEMA_KEYS = Object.freeze(
  new Set([
    'anyOf',
    'default',
    'description',
    'enum',
    'example',
    'format',
    'items',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'nullable',
    'pattern',
    'properties',
    'propertyOrdering',
    'required',
    'title',
    'type'
  ])
);

/**
 * Keywords that Gemini cannot carry but that are so common on agent tools that treating them
 * as losses would flood the diagnostics panel (sub2api's `schemaMisfits` makes the same
 * exception for `additionalProperties` and `$schema`).
 */
const GEMINI_TOLERATED_DROPS = new Set(['additionalProperties', '$schema']);

/** Gemini-only keywords with no JSON Schema equivalent. */
const GEMINI_ONLY_KEYWORDS = ['propertyOrdering'];

/** Constraint keywords that Gemini drops but that can be preserved as prose. */
const GEMINI_CONSTRAINT_HINTS = Object.freeze([
  ['minLength', 'minLen'],
  ['maxLength', 'maxLen'],
  ['pattern', 'pattern'],
  ['minimum', 'min'],
  ['maximum', 'max'],
  ['multipleOf', 'multipleOf'],
  ['exclusiveMinimum', 'exclMin'],
  ['exclusiveMaximum', 'exclMax'],
  ['minItems', 'minItems'],
  ['maxItems', 'maxItems'],
  ['propertyNames', 'propertyNames'],
  ['format', 'format']
]);

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

/** True for a JSON object (not null, not an array). */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string');
}

function appendMissing(target, names) {
  for (const name of names) {
    if (!target.includes(name)) target.push(name);
  }
}

/** Deep-copies, then drops every string value equal to `"[undefined]"`. */
export function deepCleanUndefined(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepCleanUndefined(item);
    return value;
  }
  for (const [key, item] of Object.entries(value)) {
    if (item === '[undefined]') {
      delete value[key];
      continue;
    }
    deepCleanUndefined(item);
  }
  return value;
}

/** Parses a value that should be a JSON number but may have arrived as a string. */
export function parseSchemaNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

/** Creates the mutable counter bag threaded through a normalization pass. */
export function createSchemaStats() {
  return {
    refs: 0,
    allOf: 0,
    unions: 0,
    tuples: 0,
    patterns: 0,
    numbers: 0,
    enums: 0,
    types: 0,
    nullables: 0,
    required: 0,
    whitelist: 0,
    emptyObjects: 0,
    consts: 0,
    additionalProperties: 0,
    depth: 0,
    notes: [],
    misfits: []
  };
}

function note(stats, message) {
  if (!stats.notes.includes(message)) stats.notes.push(message);
}

// ---------------------------------------------------------------------------
// Numeric keyword coercion
// ---------------------------------------------------------------------------

/**
 * Coerces every numeric keyword in a node to a real JSON number. Unparseable values are
 * dropped rather than forwarded as strings, so one malformed declaration can never fail a
 * whole request.
 */
export function coerceNodeNumericKeywords(node, stats) {
  for (const key of INTEGER_SCHEMA_KEYS) {
    if (!(key in node)) continue;
    const value = node[key];
    const n = parseSchemaNumber(value);
    if (n === undefined) {
      delete node[key];
      note(stats, `numeric keyword dropped: ${key}`);
      stats.numbers += 1;
      continue;
    }
    const next = Math.round(n);
    if (next !== value) stats.numbers += 1;
    node[key] = next;
  }
  for (const key of NUMBER_SCHEMA_KEYS) {
    if (!(key in node)) continue;
    const value = node[key];
    const n = parseSchemaNumber(value);
    if (n === undefined) {
      delete node[key];
      note(stats, `numeric keyword dropped: ${key}`);
      stats.numbers += 1;
      continue;
    }
    if (n !== value) stats.numbers += 1;
    node[key] = n;
  }
}

// ---------------------------------------------------------------------------
// Pattern validation
// ---------------------------------------------------------------------------

/**
 * OpenAI validates `pattern` with CPython's `re`, which rejects lookaround, .NET/Java named
 * groups and reserved ASCII escapes such as `\p` and `\R`. Ported from sub2api's
 * `hasUnsupportedOpenAIRegexPattern`.
 */
export function isUnsupportedOpenAIPattern(pattern) {
  const text = String(pattern ?? '');
  if (!text) return false;
  // Lookahead `(?=` `(?!` and lookbehind `(?<=` `(?<!`.
  if (/\(\?<?[=!]/.test(text)) return true;
  // .NET/Java named group `(?<name>`) and `(?'name'`; Python's `(?P<name>` is legal.
  if (/\(\?(?:<[A-Za-z]|'[A-Za-z])/.test(text)) return true;
  // Reserved ASCII escapes.
  if (/\\[pPRX]/.test(text)) return true;
  return false;
}

/**
 * Anthropic validates with RE2, which supports neither lookaround nor backreferences (but
 * does accept `(?P<name>...)`). A different filter from OpenAI's on purpose.
 */
export function isUnsupportedRE2Pattern(pattern) {
  const text = String(pattern ?? '');
  if (!text) return false;
  if (/\(\?<?[=!]/.test(text)) return true;
  if (/\\[1-9]/.test(text)) return true;
  return false;
}

function patternPredicateFor(dialect) {
  if (dialect === SCHEMA_DIALECT_OPENAI) return isUnsupportedOpenAIPattern;
  if (dialect === SCHEMA_DIALECT_ANTHROPIC) return isUnsupportedRE2Pattern;
  // Gemini's typed Schema compiles `pattern` with RE2 as well.
  if (dialect === SCHEMA_DIALECT_GEMINI) return isUnsupportedRE2Pattern;
  return null;
}

/**
 * Removes `pattern` / `patternProperties` entries the target's regex engine rejects. When an
 * entry is removed from `patternProperties` while the object is closed
 * (`additionalProperties: false|schema`), the object is reopened so the arguments that used
 * to match the removed pattern stay representable. Ported from sub2api.
 */
export function dropUnsupportedPatterns(node, predicate, stats) {
  if (!predicate) return;
  if (typeof node.pattern === 'string' && predicate(node.pattern)) {
    delete node.pattern;
    stats.patterns += 1;
    note(stats, 'pattern dropped: regex unsupported by target engine');
  }
  const patternProps = node.patternProperties;
  if (!isPlainObject(patternProps)) return;
  for (const pattern of Object.keys(patternProps)) {
    if (!predicate(pattern)) continue;
    delete patternProps[pattern];
    stats.patterns += 1;
    note(stats, 'patternProperties key dropped: regex unsupported by target engine');
    if (node.additionalProperties !== undefined && node.additionalProperties !== true) {
      node.additionalProperties = true;
      stats.additionalProperties += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// $ref inlining
// ---------------------------------------------------------------------------

/** Pulls `$defs` / `definitions` off the root so `$ref` targets are reachable. */
export function collectSchemaDefinitions(root, defs) {
  let removed = false;
  for (const key of ['$defs', 'definitions']) {
    const bag = root[key];
    if (!isPlainObject(bag)) continue;
    for (const [name, value] of Object.entries(bag)) {
      if (!defs.has(name)) defs.set(name, value);
    }
    delete root[key];
    removed = true;
  }
  return removed;
}

/** Resolves the definition name at the tail of a local `$ref`. */
export function schemaRefName(ref) {
  const text = String(ref ?? '').trim();
  if (!text.startsWith('#')) return '';
  const parts = text.split('/').filter(Boolean);
  if (parts.length === 0) return '';
  return parts[parts.length - 1].replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * Inlines a `$ref` in place and reports the definition name that is now open on the path, so
 * the walker can keep that name on its stack while descending. That stack — not a global
 * visited set — is what stops a cyclic definition from expanding forever, while still letting
 * the inlined subtree be normalized like any other.
 *
 * Sibling keywords win over the referenced ones: JSON Schema ignores siblings of `$ref`, but
 * clients emit them and dropping them would lose intent.
 */
export function inlineSchemaRef(node, defs, stats, stack) {
  const ref = typeof node.$ref === 'string' ? node.$ref : '';
  if (!ref) return '';
  delete node.$ref;
  stats.refs += 1;
  const name = schemaRefName(ref);
  const target = name ? defs.get(name) : null;
  if (!isPlainObject(target)) {
    note(stats, `unresolvable $ref dropped: ${ref}`);
    return '';
  }
  if (stack.has(name)) {
    // Recursion cannot be expressed in a tool parameter. Keep the referenced node's scalar
    // identity (`type`, `description`) so the argument still says what it is, and drop its
    // structure — that structure is the recursion that would never terminate.
    note(stats, `cyclic $ref truncated: ${ref}`);
    for (const key of ['type', 'description', 'title', 'format', 'nullable']) {
      if (key in target && !(key in node)) node[key] = target[key];
    }
    return '';
  }
  const inlined = clone(target);
  for (const [key, value] of Object.entries(inlined)) {
    if (!(key in node)) node[key] = value;
  }
  return name;
}

// ---------------------------------------------------------------------------
// allOf merging
// ---------------------------------------------------------------------------

/**
 * Merges `allOf` branches into the node: properties union, required union, other keywords
 * first-wins. `allOf` is conjunction, so this is exact — nothing is lost. Ported from
 * sub2api's `mergeAllOf`.
 */
export function mergeSchemaAllOf(node, stats) {
  const branches = node.allOf;
  if (!Array.isArray(branches)) return false;
  delete node.allOf;
  stats.allOf += 1;
  const properties = {};
  const required = asStringArray(node.required);
  let sawProperties = false;
  for (const branch of branches) {
    if (!isPlainObject(branch)) continue;
    if (isPlainObject(branch.properties)) {
      sawProperties = true;
      for (const [key, value] of Object.entries(branch.properties)) {
        if (!(key in properties)) properties[key] = value;
      }
    }
    appendMissing(required, asStringArray(branch.required));
    for (const [key, value] of Object.entries(branch)) {
      if (key === 'properties' || key === 'required' || key === 'allOf') continue;
      if (!(key in node)) node[key] = value;
    }
  }
  if (sawProperties) {
    const existing = isPlainObject(node.properties) ? node.properties : {};
    for (const [key, value] of Object.entries(properties)) {
      if (!(key in existing)) existing[key] = value;
    }
    node.properties = existing;
  }
  if (required.length > 0) node.required = required;
  return true;
}

// ---------------------------------------------------------------------------
// Union flattening (root-level, Anthropic / Gemini)
// ---------------------------------------------------------------------------

/** Chooses the branch of a union that carries the most structure. */
export function pickRepresentativeBranch(branches) {
  let best = null;
  let bestScore = -1;
  for (const branch of branches) {
    if (!isPlainObject(branch)) continue;
    let score = 0;
    if (branch.properties || branch.type === 'object') score = 3;
    else if (branch.items || branch.type === 'array') score = 2;
    else if (branch.enum || branch.const) score = 1;
    else if (typeof branch.type === 'string' && branch.type !== 'null') score = 1;
    if (score > bestScore) {
      bestScore = score;
      best = branch;
    }
  }
  return best;
}

function branchIsObject(branch) {
  if (!isPlainObject(branch)) return false;
  if ('type' in branch) return branch.type === 'object';
  // A missing `type` does not constrain the branch, so `properties` is the only signal left.
  return 'properties' in branch;
}

function intersectRequiredLists(lists) {
  if (lists.length === 0) return [];
  let result = lists[0].slice();
  for (const list of lists.slice(1)) {
    if (result.length === 0) return [];
    result = result.filter((name) => list.includes(name));
  }
  return result;
}

/**
 * Rewrites a root-level `oneOf` / `anyOf` / `allOf` into a single object schema.
 *
 * Property names already differing between branches become a nested `anyOf` so both sides'
 * constraints survive. `required` follows the keyword's semantics: intersection for
 * oneOf/anyOf (a field cannot be mandatory in only one exclusive branch), union for allOf
 * (conjunction). Non-object branches contribute nothing, since an object schema cannot
 * express them.
 *
 * Ported from new-api's `flattenTopLevelUnion` and sub2api's `flattenAnthropicRootUnions`.
 */
export function flattenRootUnion(node, stats) {
  const keywords = ['oneOf', 'anyOf', 'allOf'].filter((key) => Array.isArray(node[key]));
  if (keywords.length === 0) return false;

  const variants = new Map();
  const names = [];
  const addProperties = (branch) => {
    if (!isPlainObject(branch) || !branchIsObject(branch) || !isPlainObject(branch.properties)) return;
    for (const [name, schema] of Object.entries(branch.properties)) {
      const existing = variants.get(name);
      if (!existing) {
        names.push(name);
        variants.set(name, [schema]);
        continue;
      }
      const encoded = JSON.stringify(schema);
      if (!existing.some((other) => JSON.stringify(other) === encoded)) existing.push(schema);
    }
  };

  addProperties(node);
  const required = asStringArray(node.required);
  const intersections = [];

  for (const keyword of keywords) {
    const branches = node[keyword];
    delete node[keyword];
    stats.unions += 1;
    for (const branch of branches) addProperties(branch);
    const branchRequired = branches.map((branch) =>
      isPlainObject(branch) ? asStringArray(branch.required) : []
    );
    if (keyword === 'allOf') {
      for (const list of branchRequired) appendMissing(required, list);
    } else {
      intersections.push(intersectRequiredLists(branchRequired));
    }
  }

  if (names.length > 0) {
    const properties = isPlainObject(node.properties) ? node.properties : {};
    for (const name of names) {
      if (name in properties) continue;
      const schemas = variants.get(name);
      properties[name] = schemas.length === 1 ? schemas[0] : { anyOf: schemas };
    }
    node.properties = properties;
  }

  appendMissing(required, intersectRequiredLists(intersections));
  if (required.length > 0) node.required = required;
  note(stats, `root union flattened: ${keywords.join(', ')}`);
  return true;
}

// ---------------------------------------------------------------------------
// Tuple items
// ---------------------------------------------------------------------------

/**
 * Replaces tuple validation (`items: [A, B]`) with a single representative schema. Neither
 * Gemini's typed Schema nor a strict OpenAI validator accepts an array of schemas there.
 */
export function flattenTupleItems(node, stats) {
  let changed = false;
  if (Array.isArray(node.items)) {
    node.items = pickRepresentativeBranch(node.items) || { type: 'string' };
    stats.tuples += 1;
    note(stats, 'tuple items degraded to one representative branch');
    changed = true;
  }
  if (Array.isArray(node.prefixItems)) {
    if (!isPlainObject(node.items)) {
      node.items = pickRepresentativeBranch(node.prefixItems) || { type: 'string' };
      note(stats, 'prefixItems degraded to one representative branch');
    } else {
      note(stats, 'prefixItems dropped in favour of existing items');
    }
    delete node.prefixItems;
    stats.tuples += 1;
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// enum / const
// ---------------------------------------------------------------------------

/**
 * Gemini's legacy `Schema` only accepts string enum members. Anything else is dropped, which
 * widens the value domain but keeps the declared `type` (new-api's deliberate lossy
 * relaxation). Returns true when the enum was removed.
 */
export function sanitizeEnumForGemini(node, stats) {
  const raw = node.enum;
  if (raw === undefined) return false;
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== 'string')) {
    delete node.enum;
    stats.enums += 1;
    note(stats, 'non-string enum dropped (Gemini accepts string enums only)');
    return true;
  }
  return false;
}

/** Rewrites `const: v` as `enum: [v]`, which every target understands. */
export function normalizeConst(node, stats) {
  if (!('const' in node)) return false;
  const value = node.const;
  delete node.const;
  stats.consts += 1;
  if (!Array.isArray(node.enum)) {
    node.enum = [value];
  } else if (typeof value === 'string') {
    // Both constraints apply: keep the intersection before dropping `const`.
    node.enum = node.enum.filter((member) => member === value);
  }
  if (node.type === undefined) {
    if (typeof value === 'string') node.type = 'string';
    else if (typeof value === 'number') node.type = Number.isInteger(value) ? 'integer' : 'number';
    else if (typeof value === 'boolean') node.type = 'boolean';
    else node.type = 'string';
  }
  return true;
}

// ---------------------------------------------------------------------------
// type / nullable
// ---------------------------------------------------------------------------

const LOWERED_TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

/** Lower-cases and validates a JSON Schema type name. */
export function normalizeTypeName(type) {
  if (typeof type !== 'string') return '';
  const lower = type.trim().toLowerCase();
  return LOWERED_TYPES.has(lower) ? lower : '';
}

/**
 * Gemini dialect: `type` (which may be an array or the string `null`) becomes a single
 * lower-case name plus `nullable: true`. Ported from sub2api's
 * `cleanJSONSchemaRecursive` steps 6 and new-api's `normalizeGeminiSchemaTypeAndNullable`.
 */
export function normalizeGeminiTypeAndNullable(node, stats) {
  let changed = false;
  if ('nullable' in node && typeof node.nullable !== 'boolean') {
    delete node.nullable;
    stats.nullables += 1;
    changed = true;
  }
  if (Array.isArray(node.type)) {
    let chosen = '';
    let nullable = Boolean(node.nullable);
    for (const entry of node.type) {
      const name = normalizeTypeName(entry);
      if (name === 'null') {
        nullable = true;
        continue;
      }
      if (name && !chosen) chosen = name;
    }
    if (nullable) node.nullable = true;
    if (chosen) node.type = chosen;
    else delete node.type;
    stats.types += 1;
    changed = true;
  } else if (typeof node.type === 'string') {
    if (node.type === 'null') {
      node.type = 'string';
      node.nullable = true;
      stats.types += 1;
      changed = true;
    } else {
      const name = normalizeTypeName(node.type);
      if (name && name !== node.type) {
        node.type = name;
        stats.types += 1;
        changed = true;
      } else if (!name) {
        delete node.type;
        stats.types += 1;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * OpenAI / Anthropic dialect: OpenAPI's `nullable: true` is not JSON Schema, so expand it into
 * a `type` array plus a `null` enum member. Ported from new-api's
 * `OpenAPISchemaToJSONSchema`.
 */
export function expandNullableToTypeArray(node, stats) {
  if (node.nullable !== true) return false;
  delete node.nullable;
  stats.nullables += 1;
  if (typeof node.type === 'string') {
    node.type = [node.type, 'null'];
  } else if (Array.isArray(node.anyOf)) {
    if (!node.anyOf.some((branch) => isPlainObject(branch) && branch.type === 'null')) {
      node.anyOf = [...node.anyOf, { type: 'null' }];
    }
  }
  if (Array.isArray(node.enum) && !node.enum.includes(null)) node.enum = [...node.enum, null];
  return true;
}

// ---------------------------------------------------------------------------
// required alignment
// ---------------------------------------------------------------------------

/**
 * Drops `required` entries that have no matching property, and removes `required` when it
 * ends up empty. Every target rejects a required name it cannot resolve. Ported from
 * sub2api's step 9 and new-api's `dropNullRequired`.
 */
export function alignRequired(node, stats) {
  if (node.required === null) {
    delete node.required;
    stats.required += 1;
    return true;
  }
  if (!Array.isArray(node.required)) return false;
  const names = asStringArray(node.required);
  if (names.length !== node.required.length) {
    stats.required += 1;
    if (names.length === 0) {
      delete node.required;
      return true;
    }
    node.required = names;
  }
  if (!isPlainObject(node.properties)) return false;
  const filtered = node.required.filter((name) => name in node.properties);
  if (filtered.length !== node.required.length) {
    stats.required += 1;
    note(stats, 'required aligned to declared properties');
    if (filtered.length === 0) delete node.required;
    else node.required = filtered;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Constraint migration (Gemini only)
// ---------------------------------------------------------------------------

/**
 * Gemini cannot carry constraint keywords, so their values are appended to `description` as
 * `[Constraint: maxLen: 120, maxItems: 12]`. The validator no longer sees the key, but the
 * model still reads the intent. Ported from sub2api's `migrateConstraints`.
 */
export function migrateConstraintsToDescription(node, stats) {
  const hints = [];
  for (const [key, label] of GEMINI_CONSTRAINT_HINTS) {
    const value = node[key];
    if (value === undefined || value === null) continue;
    // Only render a hint for a keyword the whitelist is about to remove; a keyword Gemini keeps
    // natively must not be duplicated into the description.
    if (GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) continue;
    hints.push(`${label}: ${Array.isArray(value) ? value.join('|') : String(value)}`);
  }
  if (hints.length === 0) return false;
  const suffix = ` [Constraint: ${hints.join(', ')}]`;
  const description = typeof node.description === 'string' ? node.description : '';
  if (!description.includes(suffix)) {
    node.description = description + suffix;
    note(stats, 'constraints preserved as description hint');
  }
  return true;
}

// ---------------------------------------------------------------------------
// Gemini whitelist
// ---------------------------------------------------------------------------

/**
 * Deletes every keyword Gemini's typed `Schema` cannot serialize. Constraints are migrated to
 * the description first, so nothing is lost silently.
 */
export function applyGeminiWhitelist(node, stats) {
  migrateConstraintsToDescription(node, stats);
  let changed = false;
  for (const key of Object.keys(node)) {
    if (GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) continue;
    if (GEMINI_TOLERATED_DROPS.has(key)) {
      delete node[key];
      changed = true;
      continue;
    }
    delete node[key];
    stats.whitelist += 1;
    changed = true;
    note(stats, `keyword dropped for Gemini: ${key}`);
  }
  return changed;
}

/** True when the schema declares an object but carries no properties. */
export function isEmptyObjectSchema(node) {
  return node.type === 'object' && isPlainObject(node.properties) && Object.keys(node.properties).length === 0;
}

/** Keywords that make an empty object schema more than "takes no arguments". */
function emptyObjectCarriesConstraints(node) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'properties') continue;
    if (key === 'required' && Array.isArray(value) && value.length === 0) continue;
    if (GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Schema walker
// ---------------------------------------------------------------------------

/**
 * Depth-first walk over every schema node. `visit(node, depth)` runs before descent, so a
 * transform that flattens a union or a tuple is visible to the rest of the walk.
 *
 * `resolveRef(node, stack, depth)` runs before `visit` and may mutate the node; the name it
 * returns is pushed onto the path stack for the descent, which is how recursive definitions
 * terminate while the inlined subtree is still normalized normally.
 *
 * Instance-valued keywords are never entered, and a map keyword's keys are never treated as
 * keywords — a tool parameter literally named `maxItems` survives untouched.
 */
export function walkSchema(root, visit, { maxDepth = SCHEMA_MAX_DEPTH, resolveRef = null } = {}) {
  const seen = new Set();

  const descend = (value, depth, stack) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const child of value) walk(child, depth, stack);
      return;
    }
    walk(value, depth, stack);
  };

  const walk = (node, depth, stack) => {
    if (!isPlainObject(node) || depth > maxDepth) return false;
    if (seen.has(node)) return false;
    seen.add(node);
    // Reference resolution runs first: a dialect pipeline may legitimately delete every keyword
    // it does not recognize (Gemini's whitelist does exactly that), and `$ref` is one of them.
    // Visiting first would erase the reference before it could be inlined.
    let path = stack;
    if (resolveRef) {
      const opened = resolveRef(node, stack, depth);
      if (opened) {
        path = new Set(stack);
        path.add(opened);
      }
    }
    visit(node, depth);
    for (const [key, value] of Object.entries(node)) {
      if (INSTANCE_KEYS.has(key) || !value || typeof value !== 'object') continue;
      if (MAP_SCHEMA_KEYS.has(key)) {
        if (Array.isArray(value)) continue;
        for (const child of Object.values(value)) walk(child, depth + 1, path);
        continue;
      }
      if (LIST_SCHEMA_KEYS.has(key) || SINGLE_SCHEMA_KEYS.has(key)) {
        descend(value, depth + 1, path);
      }
    }
    return true;
  };

  walk(root, 0, new Set());
  return root;
}

/**
 * Gemini's shallow fallback past the depth cap: keep the scalar keywords so the node still
 * declares what it is, drop the structure so the wire size stays bounded. Ported from
 * new-api's `cleanGeminiFunctionParametersShallow`.
 */
export function geminiShallowSchema(node, stats) {
  if (!isPlainObject(node)) return node;
  const shallow = {};
  const structural = new Set(['properties', 'items', 'anyOf', 'patternProperties', 'allOf', 'oneOf', '$defs', 'definitions']);
  for (const key of Object.keys(node)) {
    if (structural.has(key)) continue;
    if (!GEMINI_ALLOWED_SCHEMA_KEYS.has(key) && !GEMINI_TOLERATED_DROPS.has(key)) {
      stats.whitelist += 1;
      continue;
    }
    shallow[key] = node[key];
  }
  stats.depth += 1;
  note(stats, `schema truncated past ${SCHEMA_MAX_DEPTH} levels`);
  return shallow;
}

// ---------------------------------------------------------------------------
// Dialect pipelines
// ---------------------------------------------------------------------------

/** Replaces a node's contents in place, keeping the walker's reference valid. */
function replaceNodeContents(node, replacement) {
  for (const key of Object.keys(node)) delete node[key];
  Object.assign(node, replacement);
}

function normalizeOpenAiPipeline(schema, stats) {
  const defs = new Map();
  collectSchemaDefinitions(schema, defs);
  const predicate = patternPredicateFor(SCHEMA_DIALECT_OPENAI);

  const resolveRef = (node, stack, depth) => (depth === 0 ? '' : inlineSchemaRef(node, defs, stats, stack));

  const visit = (node) => {
    mergeSchemaAllOf(node, stats);
    coerceNodeNumericKeywords(node, stats);
    dropUnsupportedPatterns(node, predicate, stats);
    flattenTupleItems(node, stats);
    normalizeConst(node, stats);
    expandNullableToTypeArray(node, stats);
    // Gemini-only keyword with no JSON Schema meaning.
    for (const key of GEMINI_ONLY_KEYWORDS) {
      if (!(key in node)) continue;
      delete node[key];
      stats.whitelist += 1;
      note(stats, `Gemini-only keyword dropped: ${key}`);
    }
    alignRequired(node, stats);
  };

  walkSchema(schema, visit, { resolveRef });

  // `required: null` and root-type repair must run after the walk: a root union may have
  // become an object only during descent (a finished `allOf` merge), and OpenAI rejects a
  // root schema without `type`.
  if (schema.required === null) {
    delete schema.required;
    stats.required += 1;
  }
  if (schema.type === null || schema.type === undefined) {
    const branches = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null;
    const objectOnly =
      Array.isArray(branches) &&
      branches.length > 0 &&
      branches.every(
        (branch) => isPlainObject(branch) && (branch.type === 'object' || (branch.type === undefined && branch.properties))
      );
    if (isPlainObject(schema.properties) || objectOnly) {
      schema.type = 'object';
      stats.types += 1;
    }
  }
}

function normalizeGeminiPipeline(schema, stats, maxDepth = SCHEMA_MAX_DEPTH) {
  const defs = new Map();
  collectSchemaDefinitions(schema, defs);
  const resolveRef = (node, stack, depth) => (depth === 0 ? '' : inlineSchemaRef(node, defs, stats, stack));
  // Gemini's typed `Schema.pattern` is compiled by RE2, which supports neither lookaround nor
  // backreferences. A pattern it cannot compile fails the whole call, so it has to go even
  // though `pattern` itself is an allowed keyword.
  const patternPredicate = patternPredicateFor(SCHEMA_DIALECT_GEMINI);

  const visit = (node, depth) => {
    if (depth >= maxDepth) {
      // Past the cap the subtree is replaced wholesale: keep scalar keywords, drop structure.
      replaceNodeContents(node, geminiShallowSchema(node, stats));
      return;
    }
    mergeSchemaAllOf(node, stats);
    // Gemini's typed Schema has no oneOf; it does have anyOf.
    if (Array.isArray(node.oneOf)) {
      node.anyOf = [...(Array.isArray(node.anyOf) ? node.anyOf : []), ...node.oneOf];
      delete node.oneOf;
      stats.unions += 1;
      note(stats, 'oneOf rewritten as anyOf for Gemini');
    }
    coerceNodeNumericKeywords(node, stats);
    dropUnsupportedPatterns(node, patternPredicate, stats);
    flattenTupleItems(node, stats);
    normalizeConst(node, stats);
    normalizeGeminiTypeAndNullable(node, stats);
    sanitizeEnumForGemini(node, stats);
    // `items` only belongs on an array, and Gemini rejects an empty item schema.
    if (node.type === 'array') {
      if (!isPlainObject(node.items) || Object.keys(node.items).length === 0) {
        node.items = { type: 'string' };
        note(stats, 'array items defaulted to string');
      }
    } else if ('items' in node) {
      delete node.items;
      stats.whitelist += 1;
    }
    alignRequired(node, stats);
    applyGeminiWhitelist(node, stats);
  };

  walkSchema(schema, visit, { resolveRef });

  if (schemaMissingType(schema)) {
    if (isPlainObject(schema.properties)) schema.type = 'object';
    else if (schema.items) schema.type = 'array';
    else if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const first = schema.enum[0];
      schema.type =
        typeof first === 'number'
          ? Number.isInteger(first)
            ? 'integer'
            : 'number'
          : typeof first === 'boolean'
            ? 'boolean'
            : 'string';
    } else if (schema.enum) schema.type = 'string';
    else schema.type = 'object';
    stats.types += 1;
  }
  // Gemini requires a non-empty schema for array items, and no `items` on anything else.
  if (schema.type === 'array') {
    if (!isPlainObject(schema.items) || Object.keys(schema.items).length === 0) {
      schema.items = { type: 'string' };
      note(stats, 'array items defaulted to string');
    }
  } else if ('items' in schema) {
    delete schema.items;
  }
  alignRequired(schema, stats);
  if (isEmptyObjectSchema(schema) && emptyObjectCarriesConstraints(schema)) {
    note(stats, 'constraints on an empty object cannot be carried by Gemini');
    stats.misfits.push('empty object with constraints');
  }
}

function schemaMissingType(node) {
  return node.type === undefined || node.type === null || node.type === '';
}

function normalizeAnthropicPipeline(schema, stats) {
  const defs = new Map();
  collectSchemaDefinitions(schema, defs);
  const predicate = patternPredicateFor(SCHEMA_DIALECT_ANTHROPIC);
  const resolveRef = (node, stack, depth) => (depth === 0 ? '' : inlineSchemaRef(node, defs, stats, stack));

  const visit = (node, depth) => {
    // Anthropic rejects a union at the top level of `input_schema`, so the root is flattened
    // into one object; a nested `allOf` is a plain conjunction and merges cleanly.
    if (depth === 0) flattenRootUnion(node, stats);
    else mergeSchemaAllOf(node, stats);
    coerceNodeNumericKeywords(node, stats);
    dropUnsupportedPatterns(node, predicate, stats);
    flattenTupleItems(node, stats);
    normalizeConst(node, stats);
    expandNullableToTypeArray(node, stats);
    alignRequired(node, stats);
  };

  walkSchema(schema, visit, { resolveRef });

  // Anthropic's input_schema must be a concrete object.
  if (schema.type === null || schema.type === undefined) schema.type = 'object';
  if (!isPlainObject(schema.properties)) schema.properties = {};
  for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
    if (!(keyword in schema)) continue;
    delete schema[keyword];
    note(stats, `root ${keyword} removed: Anthropic rejects it at the top level`);
  }
}

/**
 * Plain JSON Schema. Only repairs that are correct for every consumer: inline references,
 * merge conjunctions, coerce stringified numbers, replace tuple validation, express `const`
 * as `enum`, and align `required`. Nothing is dropped, so a raw pass-through channel keeps the
 * full expressiveness of the schema it was given.
 */
function normalizeJsonPipeline(schema, stats) {
  const defs = new Map();
  collectSchemaDefinitions(schema, defs);
  const resolveRef = (node, stack, depth) => (depth === 0 ? '' : inlineSchemaRef(node, defs, stats, stack));

  const visit = (node, depth) => {
    if (depth === 0 && Array.isArray(node.allOf)) flattenRootUnion(node, stats);
    mergeSchemaAllOf(node, stats);
    coerceNodeNumericKeywords(node, stats);
    flattenTupleItems(node, stats);
    normalizeConst(node, stats);
    alignRequired(node, stats);
  };

  walkSchema(schema, visit, { resolveRef });
  if (schema.required === null) {
    delete schema.required;
    stats.required += 1;
  }
  if (schema.properties === null) {
    delete schema.properties;
    stats.required += 1;
  }
}

const PIPELINES = Object.freeze({
  [SCHEMA_DIALECT_OPENAI]: normalizeOpenAiPipeline,
  [SCHEMA_DIALECT_GEMINI]: normalizeGeminiPipeline,
  [SCHEMA_DIALECT_ANTHROPIC]: normalizeAnthropicPipeline,
  [SCHEMA_DIALECT_JSON]: normalizeJsonPipeline
});

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Normalizes one tool parameter schema for a target dialect, in place.
 *
 * Returns `{ changed, stats, dropParameters }`. `dropParameters` is Gemini-specific: an object
 * schema with no properties is expressed by omitting `parameters` altogether rather than by
 * inventing a `reason` argument the client's executor would never supply.
 */
export function normalizeToolSchema(schema, { dialect = SCHEMA_DIALECT_OPENAI, maxDepth = SCHEMA_MAX_DEPTH } = {}) {
  const stats = createSchemaStats();
  if (!isPlainObject(schema)) return { changed: false, stats, dropParameters: false };
  const pipeline = PIPELINES[dialect] || PIPELINES[SCHEMA_DIALECT_OPENAI];
  deepCleanUndefined(schema);
  pipeline(schema, stats, maxDepth);  const changed =
    stats.refs > 0 ||
    stats.allOf > 0 ||
    stats.unions > 0 ||
    stats.tuples > 0 ||
    stats.patterns > 0 ||
    stats.numbers > 0 ||
    stats.enums > 0 ||
    stats.types > 0 ||
    stats.nullables > 0 ||
    stats.required > 0 ||
    stats.whitelist > 0 ||
    stats.consts > 0 ||
    stats.additionalProperties > 0 ||
    stats.notes.length > 0;
  const dropParameters =
    dialect === SCHEMA_DIALECT_GEMINI && isPlainObject(schema.properties) && Object.keys(schema.properties).length === 0;
  return { changed, stats, dropParameters };
}

/**
 * Schema-bearing keys on a `functionDeclaration`, and which channel each one is.
 *
 * `typed` keys are Gemini's protobuf `Schema` message: every keyword outside
 * `GEMINI_ALLOWED_SCHEMA_KEYS` fails to serialize, so a Gemini destination has to whitelist
 * them. `raw` keys (`parametersJsonSchema` and friends) carry an ordinary JSON Schema straight
 * through, so they only need the destination's own repairs — applying the Gemini whitelist to
 * them would silently delete `pattern`, `$defs` and `additionalProperties`.
 */
export const DECLARATION_SCHEMA_CHANNELS = Object.freeze({
  parameters: 'typed',
  responseSchema: 'typed',
  response_schema: 'typed',
  parametersJsonSchema: 'raw',
  parameters_json_schema: 'raw',
  responseJsonSchema: 'raw',
  response_json_schema: 'raw'
});

/** Gemini requires a typed parameter schema to describe an object with properties. */
function isTypedParametersKey(key) {
  return key === 'parameters';
}

/**
 * Normalizes every function declaration in a Gemini-style tool list, in place.
 *
 * `dialect` is the *destination* of the request. Typed (`parameters`) channels always get the
 * Gemini treatment first, because they have to survive Gemini's protobuf encoding on the way
 * out; raw channels get the destination treatment only.
 */
export function normalizeFunctionDeclarations(tools, { dialect = SCHEMA_DIALECT_GEMINI } = {}) {
  const merged = createSchemaStats();
  let repaired = 0;
  const dropped = [];
  if (!Array.isArray(tools)) return { tools, repaired, stats: merged, dropped };

  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    const declarations = Array.isArray(tool.functionDeclarations)
      ? tool.functionDeclarations
      : Array.isArray(tool.function_declarations)
        ? tool.function_declarations
        : [];
    for (const declaration of declarations) {
      if (!isPlainObject(declaration)) continue;
      for (const [key, channel] of Object.entries(DECLARATION_SCHEMA_CHANNELS)) {
        if (!isPlainObject(declaration[key])) continue;
        // The typed `parameters` message and a raw JSON Schema channel do not accept the same
        // vocabulary: Google's own `parametersJsonSchema` exists precisely to bypass the typed
        // message, so a raw channel keeps full JSON Schema expressiveness under a Gemini
        // destination instead of being whitelisted down to the typed subset.
        const effective = channel === 'raw' && dialect === SCHEMA_DIALECT_GEMINI ? SCHEMA_DIALECT_JSON : dialect;
        const result = normalizeToolSchema(declaration[key], { dialect: effective });
        if (result.changed) {
          repaired += 1;
          mergeSchemaStats(merged, result.stats);
        }
        if (result.dropParameters && effective === SCHEMA_DIALECT_GEMINI && isTypedParametersKey(key)) {
          // Gemini reads an omitted `parameters` as "no arguments". Synthesizing a placeholder
          // property would make the client's executor receive an argument it never declared.
          delete declaration[key];
          dropped.push(key);
          merged.notes.push('empty object parameters omitted for Gemini');
        }
      }
    }
  }
  return { tools, repaired, stats: merged, dropped };
}

export function mergeSchemaStats(target, source) {
  for (const key of Object.keys(target)) {
    if (key === 'notes' || key === 'misfits') continue;
    if (typeof source[key] === 'number') target[key] += source[key];
  }
  for (const message of source.notes) {
    if (!target.notes.includes(message)) target.notes.push(message);
  }
  for (const message of source.misfits) {
    if (!target.misfits.includes(message)) target.misfits.push(message);
  }
  return target;
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/**
 * Lists what a target dialect cannot express about a schema *as written*. Computed before
 * normalization so the caller can report the loss even when the rewrite succeeds.
 * Ported from new-api's `schemaMisfits`.
 */
export function findSchemaMisfits(schema, { dialect = SCHEMA_DIALECT_GEMINI } = {}) {
  const found = new Set();
  const scan = (node, depth) => {
    if (depth > SCHEMA_MAX_DEPTH) {
      found.add(`nesting deeper than ${SCHEMA_MAX_DEPTH} levels`);
      return;
    }
    if (!isPlainObject(node)) {
      if (typeof node === 'boolean') found.add('boolean schemas');
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (dialect === SCHEMA_DIALECT_GEMINI && !GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) {
        if (!GEMINI_TOLERATED_DROPS.has(key)) found.add(key);
        continue;
      }
      if (key === 'type') {
        if (Array.isArray(value)) found.add('type arrays');
        continue;
      }
      if (key === 'enum') {
        if (Array.isArray(value) && value.some((member) => typeof member !== 'string')) {
          found.add('non-string enum values');
        }
        continue;
      }
      if (key === 'items') {
        if (Array.isArray(value)) {
          found.add('tuple items');
          for (const entry of value) scan(entry, depth + 1);
        } else {
          scan(value, depth + 1);
        }
        continue;
      }
      if (INSTANCE_KEYS.has(key) || !value || typeof value !== 'object') continue;
      if (MAP_SCHEMA_KEYS.has(key)) {
        for (const child of Object.values(value)) scan(child, depth + 1);
        continue;
      }
      if (LIST_SCHEMA_KEYS.has(key) || SINGLE_SCHEMA_KEYS.has(key)) {
        if (Array.isArray(value)) for (const child of value) scan(child, depth + 1);
        else scan(value, depth + 1);
      }
    }
  };
  scan(schema, 0);
  return Array.from(found).sort();
}

/**
 * Reports what a normalized schema still violates for a dialect. Used by tests and by the
 * diagnostics panel to prove a rewrite actually produced something the target accepts.
 */
export function findSchemaViolations(schema, { dialect = SCHEMA_DIALECT_OPENAI } = {}) {
  const violations = new Set();
  const scan = (node, depth) => {
    if (depth > SCHEMA_MAX_DEPTH) return;
    if (!isPlainObject(node)) return;
    for (const key of INTEGER_SCHEMA_KEYS) {
      if (key in node && typeof node[key] !== 'number') violations.add(`${key} is not a number`);
    }
    for (const key of NUMBER_SCHEMA_KEYS) {
      if (key in node && typeof node[key] !== 'number') violations.add(`${key} is not a number`);
    }
    if ('$ref' in node) violations.add('unresolved $ref');
    if (Array.isArray(node.items)) violations.add('tuple items');
    if ('prefixItems' in node) violations.add('prefixItems');
    if ('$defs' in node || 'definitions' in node) violations.add('schema definitions left behind');
    if (Array.isArray(node.allOf)) violations.add('unmerged allOf');
    if (node.required === null) violations.add('null required');
    if (node.properties === null) violations.add('null properties');
    if (dialect === SCHEMA_DIALECT_GEMINI) {
      for (const key of Object.keys(node)) {
        if (!GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) violations.add(`Gemini cannot carry ${key}`);
      }
      if (Array.isArray(node.type)) violations.add('type array for Gemini');
      if (node.type === 'null') violations.add('bare null type for Gemini');
      if (Array.isArray(node.enum) && node.enum.some((member) => typeof member !== 'string')) {
        violations.add('non-string enum for Gemini');
      }
      if (node.type === 'array' && !isPlainObject(node.items)) violations.add('array without items');
    }
    if (dialect === SCHEMA_DIALECT_OPENAI && typeof node.pattern === 'string' && isUnsupportedOpenAIPattern(node.pattern)) {
      violations.add('pattern rejected by Python re');
    }
    for (const [key, value] of Object.entries(node)) {
      if (INSTANCE_KEYS.has(key) || !value || typeof value !== 'object') continue;
      if (MAP_SCHEMA_KEYS.has(key)) {
        for (const child of Object.values(value)) scan(child, depth + 1);
        continue;
      }
      if (LIST_SCHEMA_KEYS.has(key) || SINGLE_SCHEMA_KEYS.has(key)) {
        if (Array.isArray(value)) for (const child of value) scan(child, depth + 1);
        else scan(value, depth + 1);
      }
    }
  };
  scan(schema, 0);
  return Array.from(violations).sort();
}
