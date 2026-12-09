/**
 * core/flow/prompt-writer-lock.mjs — 自定义系统提示单写者租约
 *
 * 背景：flow-proxy 与 hooks（hook-runner）都可能向同一轮会话注入自定义系统提示。
 * 二者同时生效时，提示被重复拼接，既浪费 token，也会打乱座位顺序。
 *
 * 本模块提供一把基于文件时间戳的轻量租约：
 *   - flow-proxy 生效时在自己进程内 claim，把 `__lease` 写进 hook 的共享状态文件；
 *   - hook-runner 读取同一文件，发现租约属于别人且未过期，就让位不再注入；
 *   - 租约到期（默认 90 秒）自动失效，进程异常退出不会永久锁死提示通道。
 *
 * 纯 node:fs / node:path 实现，不引第三方依赖，单测可直接喂临时目录。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 租约默认存活时长（毫秒）。flow-proxy 会按需续期。 */
export const WRITER_LEASE_TTL_MS = 90_000;

/** 状态文件里给租约预留的键，与各会话 hash 条目共存。 */
export const WRITER_LEASE_KEY = '__lease';

function toText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

function stripBom(text) {
  const s = toText(text);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * 安全读状态文件：不存在、权限不足、坏 JSON 一律返回空对象。
 * @param {string} statePath
 * @returns {Record<string, any>}
 */
export function readHookStateFileSafe(statePath) {
  const file = toText(statePath).trim();
  if (!file) return {};
  try {
    if (!fs.existsSync(file)) return {};
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(stripBom(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 取出租约记录。传对象直接读 `__lease`，传路径先读文件。
 * @param {string|Record<string, any>} stateOrPath
 * @returns {{ owner: string, pid: number, ttlMs: number, updatedAt: number } | null}
 */
export function readWriterLease(stateOrPath) {
  const state =
    typeof stateOrPath === 'string' ? readHookStateFileSafe(stateOrPath) : stateOrPath && typeof stateOrPath === 'object' ? stateOrPath : null;
  if (!state) return null;
  const lease = state[WRITER_LEASE_KEY];
  if (!lease || typeof lease !== 'object') return null;
  const owner = toText(lease.owner).trim();
  if (!owner) return null;
  const ttlMs = Number(lease.ttlMs);
  const updatedAt = Number(lease.updatedAt);
  return {
    owner,
    pid: Number(lease.pid) || 0,
    ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : WRITER_LEASE_TTL_MS,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
  };
}

/**
 * 判断是否已有「别人」持有未过期租约。
 * @param {string|Record<string, any>} stateOrPath
 * @param {string} selfWriter 自己的写者标识
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isOtherWriterActive(stateOrPath, selfWriter, nowMs = Date.now()) {
  const lease = readWriterLease(stateOrPath);
  if (!lease) return false;
  const self = toText(selfWriter).trim();
  if (self && lease.owner === self) return false;
  const age = Number(nowMs) - lease.updatedAt;
  if (!Number.isFinite(age)) return false;
  if (age < 0) return true; // 时钟回拨，按仍有效处理
  return age < lease.ttlMs;
}

function writeStateAtomic(statePath, stateObj) {
  const file = toText(statePath).trim();
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = JSON.stringify(stateObj, null, 2) + '\n';
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, body, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch {
      // Windows 上目标被短暂占用时 rename 会失败，退回直写。
      fs.writeFileSync(file, body, 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 认领租约：保留文件里所有既有的会话 hash 条目，只覆盖 `__lease`。
 * @param {string} statePath
 * @param {{ owner: string, pid?: number, ttlMs?: number, nowMs?: number }} opts
 * @returns {{ owner: string, pid: number, ttlMs: number, updatedAt: number } | null}
 */
export function claimWriterLease(statePath, opts = {}) {
  const owner = toText(opts.owner).trim();
  if (!owner) return null;
  const ttlRaw = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : WRITER_LEASE_TTL_MS;
  const nowRaw = Number(opts.nowMs);
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
  const pidRaw = Number(opts.pid);
  const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? pidRaw : process.pid;

  const state = readHookStateFileSafe(statePath);
  state[WRITER_LEASE_KEY] = { owner, pid, ttlMs, updatedAt: nowMs };
  if (!writeStateAtomic(statePath, state)) return null;
  return state[WRITER_LEASE_KEY];
}

/**
 * 释放租约：仅当当前持有者就是自己时才清掉，避免误删别人的锁。
 * @returns {boolean} 是否真的删掉了
 */
export function releaseWriterLease(statePath, owner) {
  const self = toText(owner).trim();
  if (!self) return false;
  const state = readHookStateFileSafe(statePath);
  const lease = state[WRITER_LEASE_KEY];
  if (!lease || typeof lease !== 'object') return false;
  if (toText(lease.owner).trim() !== self) return false;
  delete state[WRITER_LEASE_KEY];
  return writeStateAtomic(statePath, state);
}

/**
 * 仅当自己持有（或无人持有）时续期；被别人抢走则返回 false，调用方应让位。
 */
export function renewWriterLease(statePath, opts = {}) {
  const owner = toText(opts.owner).trim();
  if (!owner) return false;
  if (isOtherWriterActive(statePath, owner, Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now())) return false;
  return Boolean(claimWriterLease(statePath, opts));
}

/**
 * 诊断快照：给 `/ag-flow/diag` 用，附带剩余毫秒。
 */
export function describeWriterLease(stateOrPath, nowMs = Date.now()) {
  const lease = readWriterLease(stateOrPath);
  if (!lease) return null;
  const left = lease.updatedAt + lease.ttlMs - Number(nowMs);
  return { ...lease, msLeft: Number.isFinite(left) ? Math.max(0, left) : 0 };
}
