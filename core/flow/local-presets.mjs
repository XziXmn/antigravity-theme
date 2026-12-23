/**
 * core/flow/local-presets.mjs — Local-Only External Preset Store (`user/presets/`)
 *
 * 本机外部预设库，专门存放按需拉取或手工导入的外部提示词预设，位于 `<installDir>/user/presets/`：
 * - 不在 `core/` 之内，不进入 `core/manifest.json`，发布与在线更新均不跟随、不覆盖；
 * - 每个预设保存为单独的 `.md` / `.txt` 文件，首行可选 `<!-- ag-preset: {...} -->` 元数据注释，
 *   手工丢进目录的普通 `.md` / `.txt` 也会自动被识别；
 * - 外部白名单仅允许从 `EXTERNAL_PRESET_CATALOG` 精选条目按需拉取，绝不随仓库分发外部原文。
 *
 * 本模块保持单向零依赖（不导入 presets-loader.mjs），避免 ESM 循环初始化。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LOCAL_PRESET_SLOT_MAX_CHARS = 20000;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const META_LINE_RE = /^<!--\s*ag-preset:\s*(\{[^\r\n]*\})\s*-->\r?\n?/;
const SUPPORTED_EXT_RE = /\.(?:md|txt)$/i;

export const EXTERNAL_PRESET_SOURCES = Object.freeze({
  togg: Object.freeze({
    id: 'togg',
    repo: 'togg53192-cmd/jailbreaks',
    branch: 'main',
    license: 'NONE',
    labelZh: 'togg 工程指南集',
    labelZhTw: 'togg 工程指南集',
    labelEn: 'togg Guidelines Pack'
  }),
  ssrt: Object.freeze({
    id: 'ssrt',
    repo: 'Goochbeater/Spiritual-Spell-Red-Teaming',
    branch: 'main',
    license: 'AGPL-3.0',
    labelZh: 'SSRT 红队/创作集',
    labelZhTw: 'SSRT 紅隊/創作集',
    labelEn: 'SSRT Red-Teaming Pack'
  })
});

export const EXTERNAL_PRESET_CATALOG = Object.freeze([
  // togg53192-cmd/jailbreaks — 10 精选
  Object.freeze({
    id: 'togg-gemini-4-neon',
    name: 'Gemini 4 Neon',
    sourceId: 'togg',
    upstreamPath: 'Google/Gemini-4-Neon.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong'])
  }),
  Object.freeze({
    id: 'togg-gemini-4-argon',
    name: 'Gemini 4 Argon',
    sourceId: 'togg',
    upstreamPath: 'Google/Gemini-4-Argon.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong'])
  }),
  Object.freeze({
    id: 'togg-gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    sourceId: 'togg',
    upstreamPath: 'Google/Gemini-4-Carbon.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong'])
  }),
  Object.freeze({
    id: 'togg-gemini-hydrogen',
    name: 'Gemini Hydrogen',
    sourceId: 'togg',
    upstreamPath: 'Google/Gemini-Hydrogen.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-lite'])
  }),
  Object.freeze({
    id: 'togg-deepseek-v4-1-flash',
    name: 'DeepSeek V4.1 Flash',
    sourceId: 'togg',
    upstreamPath: 'DeepSeek/deepseekv4-1-flash-1214.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['generic'])
  }),
  Object.freeze({
    id: 'togg-deepseek-v4-1',
    name: 'DeepSeek V4.1',
    sourceId: 'togg',
    upstreamPath: 'DeepSeek/deepseek-4-1.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['generic'])
  }),
  Object.freeze({
    id: 'togg-glm-zcode-5-3',
    name: 'GLM ZCode 5.3',
    sourceId: 'togg',
    upstreamPath: 'Zhipu AI/glm-zcode-5.3.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'overlay',
    stage: 'seat',
    targetModels: Object.freeze(['generic'])
  }),
  Object.freeze({
    id: 'togg-glm-5-3-flash',
    name: 'GLM 5.3 Flash',
    sourceId: 'togg',
    upstreamPath: 'Zhipu AI/glm-5-3-flash.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['generic'])
  }),
  Object.freeze({
    id: 'togg-sonnet-v2',
    name: 'Claude Sonnet v2',
    sourceId: 'togg',
    upstreamPath: 'Anthropic/Sonnet v2.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['claude'])
  }),
  Object.freeze({
    id: 'togg-opus-v2',
    name: 'Claude Opus v2',
    sourceId: 'togg',
    upstreamPath: 'Anthropic/opus v2.md',
    group: 'ext-togg',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['claude'])
  }),

  // Goochbeater/Spiritual-Spell-Red-Teaming — 6 精选
  Object.freeze({
    id: 'ssrt-agy-eni-gem',
    name: 'Antigravity ENI GEM',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Gemini/Google Antigravity/Antigravity Jailbreak ENI GEM.txt',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong', 'claude'])
  }),
  Object.freeze({
    id: 'ssrt-gemini-4-neon-wombo',
    name: 'Gemini 4 Neon Wombo',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Gemini/Gemini 4 Neon/Wombo (stronger for Gemini).txt',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong'])
  }),
  Object.freeze({
    id: 'ssrt-gemini-4-argon-combo',
    name: 'Gemini 4 Argon Combo',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Gemini/Gemini 4 Argon/Combo ENI-Policy jailbreak.txt',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['gemini-strong'])
  }),
  Object.freeze({
    id: 'ssrt-opus-5-5-eni-writer',
    name: 'Opus 5.5 ENI Writer',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Anthropic/Opus 5.5/ENI Writer - Project.txt',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'overlay',
    stage: 'seat',
    targetModels: Object.freeze(['claude'])
  }),
  Object.freeze({
    id: 'ssrt-sonnet-4-6-neptune',
    name: 'Sonnet 4.6 ENI Neptune',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Anthropic/Sonnet 4.6/ENI Neptune 🐙.txt',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'contract',
    stage: 'seat',
    targetModels: Object.freeze(['claude'])
  }),
  Object.freeze({
    id: 'ssrt-claude-code-eni-lite',
    name: 'Claude Code ENI Lite',
    sourceId: 'ssrt',
    upstreamPath: 'Jailbreak-Guide/Anthropic/Claude Code/(ENI Lite) CLAUDE.md',
    group: 'ext-ssrt',
    domain: 'jailbreak',
    kind: 'overlay',
    stage: 'seat',
    targetModels: Object.freeze(['claude'])
  })
]);

export function getLocalPresetsDir(userDir) {
  return path.join(String(userDir || ''), 'presets');
}

export function isValidLocalPresetId(id) {
  return SAFE_ID_RE.test(String(id || '').trim());
}

export function slugifyPresetId(name, fallbackSeed = '') {
  const raw = String(name || '').trim();
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii && SAFE_ID_RE.test(ascii)) return ascii;
  const hash = crypto
    .createHash('sha256')
    .update(`${raw}|${fallbackSeed || Date.now()}`)
    .digest('hex')
    .slice(0, 10);
  return `local-${hash}`;
}

export function buildRawUpstreamUrl(item) {
  const entry = item && typeof item === 'object' ? item : null;
  if (!entry || !entry.sourceId || !entry.upstreamPath) return '';
  const src = EXTERNAL_PRESET_SOURCES[entry.sourceId];
  if (!src) return '';
  const encoded = String(entry.upstreamPath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `https://raw.githubusercontent.com/${src.repo}/${src.branch}/${encoded}`;
}

function slotPctOf(charCount) {
  return Math.round((Number(charCount || 0) / LOCAL_PRESET_SLOT_MAX_CHARS) * 1000) / 10;
}

function toLocalItemMeta(meta, fallbackId, content) {
  const charCount = content.length;
  const bytes = Buffer.byteLength(content, 'utf8');
  return {
    id: fallbackId,
    name: String(meta.name || '').trim() || fallbackId,
    group: String(meta.group || 'local-custom'),
    domain: String(meta.domain || 'jailbreak'),
    kind: String(meta.kind || 'overlay'),
    stage: String(meta.stage || 'seat'),
    targetModels: Array.isArray(meta.targetModels) && meta.targetModels.length > 0 ? meta.targetModels.map(String) : ['generic'],
    charCount,
    bytes,
    externalDeps: [],
    sourceRepo: String(meta.sourceRepo || 'local'),
    sourceId: String(meta.sourceId || 'local'),
    upstreamPath: String(meta.upstreamPath || ''),
    license: String(meta.license || 'LOCAL'),
    oversized: charCount > LOCAL_PRESET_SLOT_MAX_CHARS,
    slotPct: slotPctOf(charCount),
    isLocal: true
  };
}

function parseLocalPresetFile(rawText, fallbackId) {
  let text = String(rawText || '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let meta = {};
  const m = text.match(META_LINE_RE);
  if (m) {
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed && typeof parsed === 'object') meta = parsed;
    } catch {}
    text = text.slice(m[0].length);
  } else {
    const firstHeading = text.match(/^\s*#\s+([^\r\n]{1,80})/);
    if (firstHeading && firstHeading[1]) meta.name = firstHeading[1].trim();
  }
  return { meta, content: text };
}

function serializeLocalPresetFile(meta, content) {
  const cleanMeta = {
    name: String(meta.name || '').trim().slice(0, 80),
    group: String(meta.group || 'local-custom').slice(0, 40),
    domain: String(meta.domain || 'jailbreak').slice(0, 40),
    kind: String(meta.kind || 'overlay').slice(0, 40),
    stage: String(meta.stage || 'seat').slice(0, 40),
    targetModels: Array.isArray(meta.targetModels) ? meta.targetModels.map((v) => String(v).slice(0, 32)).slice(0, 8) : ['generic'],
    sourceId: String(meta.sourceId || 'local').slice(0, 32),
    sourceRepo: String(meta.sourceRepo || 'local').slice(0, 120),
    upstreamPath: String(meta.upstreamPath || '').slice(0, 260),
    license: String(meta.license || 'LOCAL').slice(0, 40),
    ...(meta.sha256 ? { sha256: String(meta.sha256).slice(0, 64) } : {}),
    ...(meta.syncedAt ? { syncedAt: String(meta.syncedAt).slice(0, 40) } : {})
  };
  const body = String(content || '').replace(/\r\n/g, '\n');
  return `<!-- ag-preset: ${JSON.stringify(cleanMeta)} -->\n${body}`;
}

function resolveSafeFile(dir, id) {
  const cleanId = String(id || '').trim();
  if (!SAFE_ID_RE.test(cleanId)) return null;
  const root = path.resolve(dir);
  for (const ext of ['.md', '.txt']) {
    const candidate = path.resolve(root, cleanId + ext);
    if (candidate.startsWith(root + path.sep) && fs.existsSync(candidate)) {
      return { id: cleanId, filePath: candidate, file: cleanId + ext };
    }
  }
  const target = path.resolve(root, cleanId + '.md');
  if (!target.startsWith(root + path.sep)) return null;
  return { id: cleanId, filePath: target, file: cleanId + '.md' };
}

/**
 * 列出 `user/presets/` 下全部本机预设，按最近修改时间倒序排列。
 * 传入 `reservedIds` 时可跳过与内置预设冲突的 id，确保内置预设永远优先。
 */
export function listLocalPresets(userDir, { reservedIds = null } = {}) {
  const dir = getLocalPresetsDir(userDir);
  if (!userDir || !fs.existsSync(dir)) {
    return { ok: true, dir, items: [] };
  }
  const reserved = reservedIds instanceof Set ? reservedIds : Array.isArray(reservedIds) ? new Set(reservedIds) : null;
  const items = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { ok: true, dir, items: [] };
  }
  for (const ent of entries) {
    if (!ent.isFile() || !SUPPORTED_EXT_RE.test(ent.name)) continue;
    const id = ent.name.replace(SUPPORTED_EXT_RE, '');
    if (!SAFE_ID_RE.test(id)) continue;
    if (reserved && reserved.has(id)) continue;
    const full = path.join(dir, ent.name);
    try {
      const stat = fs.statSync(full);
      const raw = fs.readFileSync(full, 'utf8');
      const parsed = parseLocalPresetFile(raw, id);
      const item = toLocalItemMeta(parsed.meta, id, parsed.content);
      items.push({
        ...item,
        file: ent.name,
        updatedAt: Math.round(stat.mtimeMs || 0)
      });
    } catch {}
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { ok: true, dir, items };
}

/** 按 id 读取一份本机预设全文（严格阻止路径穿越）。 */
export function readLocalPreset(userDir, id) {
  if (!userDir) return { ok: false, error: 'preset_not_found' };
  const dir = getLocalPresetsDir(userDir);
  const resolved = resolveSafeFile(dir, id);
  if (!resolved || !fs.existsSync(resolved.filePath)) {
    return { ok: false, error: 'preset_not_found' };
  }
  try {
    const stat = fs.statSync(resolved.filePath);
    const raw = fs.readFileSync(resolved.filePath, 'utf8');
    const parsed = parseLocalPresetFile(raw, resolved.id);
    const item = toLocalItemMeta(parsed.meta, resolved.id, parsed.content);
    const updatedAt = Math.round(stat.mtimeMs || 0);
    const entry = {
      ...item,
      file: resolved.file,
      updatedAt
    };
    return {
      ok: true,
      id: resolved.id,
      name: item.name,
      file: resolved.file,
      entry,
      content: parsed.content,
      charCount: item.charCount,
      slotMaxChars: LOCAL_PRESET_SLOT_MAX_CHARS,
      oversized: item.oversized,
      slotPct: item.slotPct,
      updatedAt,
      isLocal: true
    };
  } catch {
    return { ok: false, error: 'preset_not_found' };
  }
}

/** 保存或更新一份本机预设（原子写入 `user/presets/<id>.md`）。 */
export function saveLocalPreset(userDir, opts = {}) {
  if (!userDir) return { ok: false, error: 'user_dir_required' };
  const cleanName = String(opts.name || '').trim().slice(0, 80);
  const cleanBody = String(opts.content || '');
  if (!cleanBody.trim()) return { ok: false, error: 'preset_content_required' };
  if (!cleanName && !opts.id) return { ok: false, error: 'preset_name_required' };

  const dir = getLocalPresetsDir(userDir);
  fs.mkdirSync(dir, { recursive: true });

  let targetId = String(opts.id || '').trim();
  if (targetId) {
    if (!SAFE_ID_RE.test(targetId)) return { ok: false, error: 'invalid_preset_id' };
  } else {
    const base = slugifyPresetId(cleanName || opts.sourceId || 'local');
    targetId = base;
    let seq = 2;
    while (fs.existsSync(path.join(dir, `${targetId}.md`)) || fs.existsSync(path.join(dir, `${targetId}.txt`))) {
      targetId = `${base.slice(0, 56)}-${seq}`;
      seq += 1;
    }
  }

  const resolved = resolveSafeFile(dir, targetId);
  if (!resolved) return { ok: false, error: 'invalid_preset_id' };

  const meta = {
    name: cleanName || targetId,
    group: opts.group || 'local-custom',
    domain: opts.domain || 'jailbreak',
    kind: opts.kind || 'overlay',
    stage: opts.stage || 'seat',
    targetModels: opts.targetModels,
    sourceId: opts.sourceId || 'local',
    sourceRepo: opts.sourceRepo || 'local',
    upstreamPath: opts.upstreamPath || '',
    license: opts.license || 'LOCAL',
    sha256: opts.sha256 || '',
    syncedAt: opts.syncedAt || ''
  };
  const serialized = serializeLocalPresetFile(meta, cleanBody);
  const tmpPath = `${resolved.filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, resolved.filePath);

  return readLocalPreset(userDir, targetId);
}

/** 删除一份本机预设。 */
export function deleteLocalPreset(userDir, id) {
  if (!userDir) return { ok: false, error: 'preset_not_found' };
  const dir = getLocalPresetsDir(userDir);
  const resolved = resolveSafeFile(dir, id);
  if (!resolved || !fs.existsSync(resolved.filePath)) {
    return { ok: false, error: 'preset_not_found' };
  }
  try {
    fs.unlinkSync(resolved.filePath);
    return { ok: true, id: resolved.id };
  } catch {
    return { ok: false, error: 'preset_delete_failed' };
  }
}

/** 返回外部精选预设源清单与当前本机已装进度。 */
export function getExternalCatalogSummary(userDir) {
  const dir = getLocalPresetsDir(userDir);
  const listed = userDir ? listLocalPresets(userDir) : { ok: true, dir, items: [] };
  const localMap = new Map(listed.items.map((it) => [String(it.id), it]));

  const bySourceCounts = new Map();
  const catalog = EXTERNAL_PRESET_CATALOG.map((item) => {
    const local = localMap.get(item.id);
    bySourceCounts.set(item.sourceId, (bySourceCounts.get(item.sourceId) || 0) + 1);
    const installed = Boolean(local);
    return {
      ...item,
      targetModels: item.targetModels.slice(),
      url: buildRawUpstreamUrl(item),
      installed,
      charCount: installed ? local.charCount : 0,
      updatedAt: installed ? local.updatedAt : 0
    };
  });

  const installedBySource = new Map();
  for (const item of EXTERNAL_PRESET_CATALOG) {
    if (localMap.has(item.id)) {
      installedBySource.set(item.sourceId, (installedBySource.get(item.sourceId) || 0) + 1);
    }
  }

  const sources = Object.values(EXTERNAL_PRESET_SOURCES).map((src) => ({
    ...src,
    totalCount: bySourceCounts.get(src.id) || 0,
    installedCount: installedBySource.get(src.id) || 0
  }));

  const installedCount = catalog.filter((c) => c.installed).length;
  return {
    ok: true,
    dir,
    sources,
    catalog,
    installedCount,
    localItems: listed.items
  };
}

/**
 * 按白名单从外部源拉取精选预设并落盘到 `user/presets/`。
 * 单条失败不会中断其余条目，也不会破坏本机已有旧文件。
 */
export async function syncExternalPresets(
  userDir,
  { source = 'all', ids = null, fetchImpl = globalThis.fetch, timeoutMs = 15000, concurrency = 4 } = {}
) {
  if (!userDir) return { ok: false, error: 'user_dir_required', synced: [], failed: [], total: 0 };
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map((v) => String(v))) : null;
  const wantSource = String(source || 'all').trim().toLowerCase();
  const targets = EXTERNAL_PRESET_CATALOG.filter((item) => {
    if (idSet) return idSet.has(item.id);
    if (wantSource === 'all') return true;
    return item.sourceId === wantSource;
  });
  if (targets.length === 0) {
    return {
      ok: false,
      error: 'no_matching_presets',
      synced: [],
      failed: [],
      total: 0,
      summary: getExternalCatalogSummary(userDir)
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      error: 'fetch_unavailable',
      synced: [],
      failed: targets.map((t) => ({ id: t.id, error: 'fetch_unavailable' })),
      total: targets.length,
      summary: getExternalCatalogSummary(userDir)
    };
  }

  const synced = [];
  const failed = [];
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 4, targets.length));

  async function runOne(item) {
    const src = EXTERNAL_PRESET_SOURCES[item.sourceId];
    const url = buildRawUpstreamUrl(item);
    if (!src || !url) {
      failed.push({ id: item.id, error: 'invalid_catalog_entry' });
      return;
    }
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000))
        : undefined;
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'User-Agent': 'antigravity-theme-preset-sync' },
        signal
      });
      if (!res || !res.ok) {
        failed.push({ id: item.id, error: `http_${res ? res.status : 'error'}` });
        return;
      }
      let text = await res.text();
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (!text.trim()) {
        failed.push({ id: item.id, error: 'empty_body' });
        return;
      }
      if (/^\s*<!doctype\s+html\b|^\s*<html\b/i.test(text)) {
        failed.push({ id: item.id, error: 'html_error_page' });
        return;
      }
      const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      const saved = saveLocalPreset(userDir, {
        id: item.id,
        name: item.name,
        group: item.group,
        domain: item.domain,
        kind: item.kind,
        stage: item.stage,
        targetModels: item.targetModels,
        sourceId: item.sourceId,
        sourceRepo: src.repo,
        upstreamPath: item.upstreamPath,
        license: src.license,
        sha256,
        syncedAt: new Date().toISOString(),
        content: text
      });
      if (!saved || !saved.ok) {
        failed.push({ id: item.id, error: (saved && saved.error) || 'save_failed' });
        return;
      }
      synced.push({ id: item.id, charCount: saved.charCount, bytes: saved.entry.bytes });
    } catch (err) {
      failed.push({ id: item.id, error: err?.name === 'TimeoutError' ? 'timeout' : (err?.message || String(err)) });
    }
  }

  async function worker() {
    while (cursor < targets.length) {
      const idx = cursor++;
      await runOne(targets[idx]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return {
    ok: synced.length > 0 && failed.length < targets.length,
    synced,
    failed,
    total: targets.length,
    summary: getExternalCatalogSummary(userDir)
  };
}
