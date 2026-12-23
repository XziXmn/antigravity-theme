#!/usr/bin/env node
/**
 * scripts/sync-external-presets.mjs — CLI for syncing curated external presets into user/presets/
 *
 * Default target is the installed theme's user dir (~/.gemini/antigravity/codex-theme/user),
 * never the repository's own user/ directory, keeping local-only external prompts out of git.
 */
import os from 'node:os';
import path from 'node:path';
import {
  EXTERNAL_PRESET_SOURCES,
  EXTERNAL_PRESET_CATALOG,
  getExternalCatalogSummary,
  syncExternalPresets,
  buildRawUpstreamUrl
} from '../core/flow/local-presets.mjs';

function getArg(name, fallback = '') {
  const argv = process.argv.slice(2);
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = argv.indexOf(name);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('-')) return argv[idx + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.slice(2).includes(name);
}

const source = String(getArg('--source', 'all')).trim().toLowerCase();
if (!['all', 'togg', 'ssrt'].includes(source)) {
  console.error(`[sync-presets] invalid --source "${source}" (expected all|togg|ssrt)`);
  process.exit(1);
}

const idsArg = String(getArg('--ids', '')).trim();
const ids = idsArg
  ? idsArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : null;
const targetUserDir = path.resolve(
  getArg('--target-dir', path.join(os.homedir(), '.gemini', 'antigravity', 'codex-theme', 'user'))
);
const listOnly = hasFlag('--list');
const dryRun = hasFlag('--dry-run');

const targets = EXTERNAL_PRESET_CATALOG.filter((item) => {
  if (ids && ids.length > 0) return ids.includes(item.id);
  if (source === 'all') return true;
  return item.sourceId === source;
});

if (listOnly) {
  const summary = getExternalCatalogSummary(targetUserDir);
  console.log(JSON.stringify({ ...summary, targetUserDir }, null, 2));
  process.exit(0);
}

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        targetUserDir,
        source,
        ids,
        total: targets.length,
        targets: targets.map((item) => ({
          id: item.id,
          sourceId: item.sourceId,
          name: item.name,
          url: buildRawUpstreamUrl(item),
          repo: EXTERNAL_PRESET_SOURCES[item.sourceId]?.repo || '',
          license: EXTERNAL_PRESET_SOURCES[item.sourceId]?.license || ''
        }))
      },
      null,
      2
    )
  );
  process.exit(0);
}

const res = await syncExternalPresets(targetUserDir, { source, ids });
console.log(JSON.stringify({ targetUserDir, ...res }, null, 2));
if (
  !res.ok &&
  Array.isArray(res.failed) &&
  res.failed.length > 0 &&
  (!Array.isArray(res.synced) || res.synced.length === 0)
) {
  process.exitCode = 1;
}
