/**
 * core/flow/local-personas.mjs — Local-Only Persona Presets Store (`user/personas/`)
 *
 * 本地私有人设库，专门存放用户个人的人设预设，位于 `<installDir>/user/personas/`：
 * - 不在 `core/` 之内，不进入 `core/manifest.json`，发布与在线更新均不跟随、不覆盖；
 * - 每个预设保存为单独的 `.md` 文件，首行可选 `<!-- ag-persona: {...} -->` 元数据注释，
 *   手工丢进目录的普通 `.md` / `.txt` 也会自动被识别。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SLOT_MAX_CHARS } from './presets-loader.mjs';

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const META_LINE_RE = /^<!--\s*ag-persona:\s*(\{[^\r\n]*\})\s*-->\r?\n?/;
const SUPPORTED_EXT_RE = /\.(?:md|txt)$/i;

export function getLocalPersonasDir(userDir) {
  return path.join(String(userDir || ''), 'personas');
}

export function isValidLocalPersonaId(id) {
  return SAFE_ID_RE.test(String(id || '').trim());
}

export function slugifyPersonaId(name, fallbackSeed = '') {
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
  return `persona-${hash}`;
}

function parsePersonaFile(rawText, fallbackId) {
  let text = String(rawText || '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let name = fallbackId;
  let note = '';
  const m = text.match(META_LINE_RE);
  if (m) {
    try {
      const meta = JSON.parse(m[1]);
      if (meta && typeof meta.name === 'string' && meta.name.trim()) name = meta.name.trim().slice(0, 80);
      if (meta && typeof meta.note === 'string') note = meta.note.trim().slice(0, 160);
    } catch {}
    text = text.slice(m[0].length);
  } else {
    const firstHeading = text.match(/^\s*#\s+([^\r\n]{1,60})/);
    if (firstHeading && firstHeading[1]) name = firstHeading[1].trim();
  }
  return { name, note, content: text };
}

function serializePersonaFile({ name, note, content }) {
  const cleanMeta = {
    name: String(name || '').trim().slice(0, 80),
    note: String(note || '').trim().slice(0, 160)
  };
  const body = String(content || '').replace(/\r\n/g, '\n');
  return `<!-- ag-persona: ${JSON.stringify(cleanMeta)} -->\n${body}`;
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

function slotPctOf(charCount) {
  return Math.round((Number(charCount || 0) / SLOT_MAX_CHARS) * 1000) / 10;
}

/** 列出 `user/personas/` 下全部本地人设，按最近修改时间倒序排列。 */
export function listLocalPersonas(userDir) {
  const dir = getLocalPersonasDir(userDir);
  if (!userDir || !fs.existsSync(dir)) {
    return { ok: true, dir, items: [] };
  }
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
    const full = path.join(dir, ent.name);
    try {
      const stat = fs.statSync(full);
      const raw = fs.readFileSync(full, 'utf8');
      const parsed = parsePersonaFile(raw, id);
      const charCount = parsed.content.length;
      items.push({
        id,
        name: parsed.name || id,
        note: parsed.note || '',
        file: ent.name,
        charCount,
        oversized: charCount > SLOT_MAX_CHARS,
        slotPct: slotPctOf(charCount),
        updatedAt: Math.round(stat.mtimeMs || 0),
        isLocal: true
      });
    } catch {}
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { ok: true, dir, items };
}

/** 按 id 读取一份本地人设全文。 */
export function readLocalPersona(userDir, id) {
  const dir = getLocalPersonasDir(userDir);
  const resolved = resolveSafeFile(dir, id);
  if (!resolved || !fs.existsSync(resolved.filePath)) {
    return { ok: false, error: 'local_persona_not_found' };
  }
  try {
    const stat = fs.statSync(resolved.filePath);
    const raw = fs.readFileSync(resolved.filePath, 'utf8');
    const parsed = parsePersonaFile(raw, resolved.id);
    const charCount = parsed.content.length;
    return {
      ok: true,
      id: resolved.id,
      name: parsed.name || resolved.id,
      note: parsed.note || '',
      file: resolved.file,
      content: parsed.content,
      charCount,
      slotMaxChars: SLOT_MAX_CHARS,
      oversized: charCount > SLOT_MAX_CHARS,
      slotPct: slotPctOf(charCount),
      updatedAt: Math.round(stat.mtimeMs || 0),
      isLocal: true
    };
  } catch {
    return { ok: false, error: 'local_persona_read_failed' };
  }
}

/** 保存或更新一份本地人设（原子写入 `user/personas/<id>.md`）。 */
export function saveLocalPersona(userDir, { id = '', name = '', note = '', content = '' } = {}) {
  const cleanName = String(name || '').trim().slice(0, 80);
  const cleanBody = String(content || '');
  if (!cleanName) return { ok: false, error: 'persona_name_required' };
  if (!cleanBody.trim()) return { ok: false, error: 'persona_content_required' };

  const dir = getLocalPersonasDir(userDir);
  fs.mkdirSync(dir, { recursive: true });

  let targetId = String(id || '').trim();
  if (targetId) {
    if (!SAFE_ID_RE.test(targetId)) return { ok: false, error: 'invalid_persona_id' };
  } else {
    let base = slugifyPersonaId(cleanName);
    targetId = base;
    let seq = 2;
    while (fs.existsSync(path.join(dir, `${targetId}.md`)) || fs.existsSync(path.join(dir, `${targetId}.txt`))) {
      targetId = `${base.slice(0, 56)}-${seq}`;
      seq += 1;
    }
  }

  const resolved = resolveSafeFile(dir, targetId);
  if (!resolved) return { ok: false, error: 'invalid_persona_id' };

  const serialized = serializePersonaFile({ name: cleanName, note, content: cleanBody });
  const tmpPath = `${resolved.filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, resolved.filePath);

  return readLocalPersona(userDir, targetId);
}

/** 删除一份本地人设。 */
export function deleteLocalPersona(userDir, id) {
  const dir = getLocalPersonasDir(userDir);
  const resolved = resolveSafeFile(dir, id);
  if (!resolved || !fs.existsSync(resolved.filePath)) {
    return { ok: false, error: 'local_persona_not_found' };
  }
  try {
    fs.unlinkSync(resolved.filePath);
    return { ok: true, id: resolved.id };
  } catch {
    return { ok: false, error: 'local_persona_delete_failed' };
  }
}
