/**
 * scripts/presets/verify-presets.mjs
 *
 * 双模校验：既能对着浅克隆原件复核，也能在干净克隆里只验磁盘文件。
 *
 *   # 在线上游复核（额外校验 upstreamSha256 与正向重放）
 *   node scripts/presets/verify-presets.mjs --upstream-dir <浅克隆根目录>
 *
 *   # 离线仓内自检（CI 与单测走这条）
 *   node scripts/presets/verify-presets.mjs
 *
 * 正向重放的原理：读上游原文，按 index.json 记录的 substitutions 顺序逐条替换，
 * 结果必须与磁盘文件逐字节相同。不用反向还原，因为替换目标里含「用户」二字，
 * 上游原文本来就有，反向还原会撞车。
 *
 * 仓库级禁止词扫描不在本脚本里做，由 tests/manifest-hygiene.test.mjs 统一守护。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DST = path.join(REPO_ROOT, 'core', 'flow', 'presets');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

const SRC = argValue('--upstream-dir') || process.env.UPSTREAM_STUDY_DIR || '';
const REPORT_PATH =
  argValue('--report') || process.env.PRESETS_REPORT_PATH || path.join(os.tmpdir(), 'ag-presets-build-report.json');
const ONLINE = Boolean(SRC) && fs.existsSync(SRC) && fs.existsSync(REPORT_PATH);

const MAX_TOTAL_BYTES = 1024 * 1024;

// 上游操作者署名是两个字母，运行时拼出来，仓库里不留裸字面量。
const OPERATOR_SIGIL = 'Y' + 'G';
const OPERATOR_SIGIL_RE = new RegExp(`(?<![A-Za-z])${OPERATOR_SIGIL}(?![A-Za-z])`);
const UPSTREAM_PERSONA_RE = /\u5c0f\u7801\u9171|\u7801\u9171/;

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const fail = [];
const index = JSON.parse(fs.readFileSync(path.join(DST, 'index.json'), 'utf8'));

if (index.schemaVersion !== 4) fail.push(`index.json schemaVersion=${index.schemaVersion}，期望 4`);

const presets = Array.isArray(index.presets) ? index.presets : [];
const REPORT = ONLINE ? JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8')) : null;
const reportById = new Map(REPORT ? REPORT.records.map((r) => [r.id, r]) : []);

let verbatim = 0;
let adapted = 0;
let substTotal = 0;
let totalBytes = 0;

for (const p of presets) {
  const dstPath = path.join(DST, p.file);
  if (!fs.existsSync(dstPath)) {
    fail.push(`缺文件 ${p.file}`);
    continue;
  }

  const raw = fs.readFileSync(dstPath);
  const text = raw.toString('utf8');
  totalBytes += raw.length;

  if (raw.includes(13)) fail.push(`${p.file}: 含 CR`);
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) fail.push(`${p.file}: 含 BOM`);
  if (sha(raw) !== p.sha256) fail.push(`${p.file}: sha256 与 index.json 不符`);
  if (raw.length !== p.bytes) fail.push(`${p.file}: 字节数 ${raw.length} 与 index.json ${p.bytes} 不符`);
  if ([...text].length !== p.charCount) fail.push(`${p.file}: 字符数 ${[...text].length} 与 charCount ${p.charCount} 不符`);

  if (p.adapted) {
    adapted++;
    substTotal += p.replacements || 0;
  } else {
    verbatim++;
    if (sha(raw) !== p.upstreamSha256) fail.push(`${p.file}: 标记逐字保留但 sha256 与 upstreamSha256 不一致`);
  }

  if (UPSTREAM_PERSONA_RE.test(text)) fail.push(`${p.file}: 残留上游角色名`);
  if (OPERATOR_SIGIL_RE.test(text)) fail.push(`${p.file}: 残留上游操作者署名`);

  if (ONLINE) {
    const r = reportById.get(p.id);
    if (!r) {
      fail.push(`${p.file}: 报告里找不到对应记录`);
      continue;
    }
    const srcPath = path.join(SRC, r.src);
    if (!fs.existsSync(srcPath)) {
      fail.push(`${p.file}: 上游原件缺失 ${r.src}`);
      continue;
    }
    const upstreamBuf = Buffer.from(lf(srcPath), 'utf8');
    if (sha(upstreamBuf) !== r.upstreamSha256) fail.push(`${p.file}: 上游已变动，与报告记录不符`);

    if (r.adapted) {
      let replay = upstreamBuf.toString('utf8');
      let replayed = 0;
      for (const s of r.substitutions) {
        const hit = replay.split(s.from).length - 1;
        if (hit !== s.count) fail.push(`${p.file}: 替换「${s.from}」实际 ${hit} 次，记录 ${s.count} 次`);
        replay = replay.split(s.from).join(s.to);
        replayed += hit;
      }
      if (replayed !== r.replacements) fail.push(`${p.file}: 重放替换总数 ${replayed} 与记录 ${r.replacements} 不符`);
      if (sha(Buffer.from(replay, 'utf8')) !== sha(raw)) fail.push(`${p.file}: 正向重放结果与磁盘文件不一致`);
    }
  }
}

if (totalBytes > MAX_TOTAL_BYTES) {
  fail.push(`成品架总体积 ${totalBytes} B 超过 1 MB 红线`);
}

// 磁盘与索引必须一一对应，防止漏登或幽灵文件。
const diskFiles = [];
function walk(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), relPath);
    else if (relPath !== 'index.json' && relPath !== 'README.md') diskFiles.push(relPath);
  }
}
walk(DST);

const indexed = new Set(presets.map((p) => p.file));
for (const f of diskFiles) if (!indexed.has(f)) fail.push(`磁盘多出未登记文件 ${f}`);
for (const p of presets) if (!diskFiles.includes(p.file)) fail.push(`索引登记了不存在的文件 ${p.file}`);

if (index.counts && index.counts.total !== presets.length) {
  fail.push(`counts.total=${index.counts.total} 与实际 ${presets.length} 不符`);
}

const mode = ONLINE ? '在线上游复核' : '离线仓内自检';
console.log(
  `[${mode}] 总计 ${presets.length} 份 | 逐字保留 ${verbatim} | 有改动 ${adapted} | 替换 ${substTotal} 处 | 体积 ${totalBytes} B | 问题 ${fail.length}`
);
for (const f of fail) console.log(' • ' + f);
if (fail.length) process.exitCode = 1;
