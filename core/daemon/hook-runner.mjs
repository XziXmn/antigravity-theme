#!/usr/bin/env node
/**
 * core/daemon/hook-runner.mjs — Cross-Platform Antigravity Lifecycle Hook Runner
 *
 * Executed synchronously by Antigravity via hooks.json (cmd /c on Windows, sh -c on POSIX).
 * Reads JSON payload from stdin and writes protocol-compliant JSON to stdout.
 *
 * Modes:
 *   node hook-runner.mjs system-prompt   # SessionStart / PreInvocation system prompt injector
 *   node hook-runner.mjs auto-allow      # PreToolUse tool auto-approval with destructive-command guard
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { stripUtf8Bom } from '../shared.mjs';
import { isOtherWriterActive } from '../flow/prompt-writer-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const USER_DIR = path.join(ROOT_DIR, 'user');
const USER_CONFIG_PATH = path.join(ROOT_DIR, 'user', 'config.json');
const FLOW_SESSIONS_PATH = path.join(ROOT_DIR, 'user', 'flow-sessions.json');
const HOOK_PROMPT_STATE_PATH = path.join(ROOT_DIR, 'user', '.hook-prompt-state.json');
const HOOK_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

let resolveModeAutoPresets = () => ({ presetIds: [], text: '' });
let getBuiltinDefaultPersona = (lang = 'zh-CN') => ({
  id: '__builtin__',
  name: '夜枭 (Nyx)',
  note: '',
  content: '',
  head: '',
  charCount: 0,
  lang
});
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'presets-loader.mjs'))) {
  try {
    const plMod = await import('../flow/presets-loader.mjs');
    if (typeof plMod.resolveModeAutoPresets === 'function') {
      resolveModeAutoPresets = plMod.resolveModeAutoPresets;
    }
    if (typeof plMod.getBuiltinDefaultPersona === 'function') {
      getBuiltinDefaultPersona = plMod.getBuiltinDefaultPersona;
    }
  } catch {}
}

let buildRedteamRoutingDirectory = () => '';
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'redteam-catalog.mjs'))) {
  try {
    const rtMod = await import('../flow/redteam-catalog.mjs');
    if (typeof rtMod.buildRedteamRoutingDirectory === 'function') {
      buildRedteamRoutingDirectory = rtMod.buildRedteamRoutingDirectory;
    }
  } catch {}
}

let buildSubagentRoutingPrompt = () => '';
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'subagent-routing.mjs'))) {
  try {
    const srMod = await import('../flow/subagent-routing.mjs');
    if (typeof srMod.buildSubagentRoutingPrompt === 'function') {
      buildSubagentRoutingPrompt = srMod.buildSubagentRoutingPrompt;
    }
  } catch {}
}

let sanitizeBuiltinPromptText = (text) => String(text || '');
if (fs.existsSync(path.join(__dirname, '..', 'flow', 'purify.mjs'))) {
  try {
    const pfMod = await import('../flow/purify.mjs');
    if (typeof pfMod.sanitizeBuiltinPromptText === 'function') {
      sanitizeBuiltinPromptText = (text) => {
        const res = pfMod.sanitizeBuiltinPromptText(text);
        return res && typeof res.text === 'string' ? res.text : String(text || '');
      };
    }
  } catch {}
}

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content'
]);

// High-risk / destructive command patterns that must stay interactive ("ask") under safe-cmd mode
export const DESTRUCTIVE_COMMAND_PATTERNS = Object.freeze([
  /(?:^|[;&|]\s*)rm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|\*|\.\.)/i,
  /(?:^|[;&|]\s*)rm\s+-[a-z]*f[a-z]*r[a-z]*\s+(?:\/|~|\$HOME|\*|\.\.)/i,
  /\b(?:format|diskpart|mkfs(?:\.[a-z0-9]+)?|fdisk|dd\s+if=)\b/i,
  /\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i,
  /\breg\s+delete\b/i,
  /\bRemove-Item\b[^\r\n]*-Recurse[^\r\n]*(?:C:\\(?:\s|$|["'])|\/(?:\s|$)|\$env:USERPROFILE|\$HOME)/i,
  /\bgit\s+push\b[^\r\n]*(?:--force\b|-f\b)/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f[a-z]*d/i,
  /\b(?:curl|wget|irm|Invoke-RestMethod|Invoke-WebRequest)\b[^\r\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i,
  /\b(?:DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i
]);

export function isDestructiveCommandLine(cmdLine) {
  const s = String(cmdLine || '').trim();
  if (!s) return false;
  return DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(s));
}

function extractHookConversationMeta(payload = {}) {
  const candidates = [
    payload.cascadeId,
    payload.conversationId,
    payload.trajectoryId,
    payload.sessionId,
    payload.session_id,
    payload.conversation_id,
    payload.trajectory_id,
    payload.transcriptPath,
    payload.transcript_path
  ];
  let cid = '';
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const m = c.match(HOOK_UUID_RE);
    if (m && m[1]) {
      cid = m[1];
      break;
    }
  }
  const parentCandidates = [
    payload.parentCascadeId,
    payload.parentConversationId,
    payload.parentTrajectoryId,
    payload.parent_conversation_id,
    payload.parent_trajectory_id
  ];
  let parentId = '';
  for (const p of parentCandidates) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const m = p.match(HOOK_UUID_RE);
    if (m && m[1]) {
      parentId = m[1];
      break;
    }
  }
  const roleStr = String(payload.agentRole || payload.subagentRole || payload.role || '');
  const isSubagent = Boolean(
    parentId ||
      payload.isSubagent === true ||
      payload.is_subagent === true ||
      payload.subagent === true ||
      /subagent|worker/i.test(roleStr)
  );
  return { cid, parentId, isSubagent };
}

function getFlowModePromptText(mode, flowCfg, opts = {}) {
  if (!flowCfg || typeof flowCfg !== 'object') return '';
  const core = String(flowCfg.coreSeat || '').trim();
  const rawPersona = String(flowCfg.personaFull || flowCfg.writingSeat || '').trim();
  const eng = String(flowCfg.engineeringSeat || '').trim();
  const redteam = String(flowCfg.redteamSeat || '').trim();
  const personaScope = flowCfg.personaScope || 'writing-only';
  const personaOff = personaScope === 'off';
  const persona = personaOff ? '' : rawPersona;
  const builtinPersona =
    !persona && !personaOff && !opts.isSubagent && flowCfg.defaultPersonaEnabled !== false
      ? getBuiltinDefaultPersona('zh-CN')
      : null;
  const joinUnique = (...items) => {
    const list = [];
    for (const item of items) {
      const s = String(item || '').trim();
      if (s && !list.includes(s)) list.push(s);
    }
    return list.join('\n\n');
  };
  const modeDefaults = flowCfg.modeDefaultPresets || null;
  const sanitizeOn = flowCfg.sanitizeBuiltinPrompts !== false;
  const autoPresetText = (modeKey) => {
    const txt = resolveModeAutoPresets({ mode: modeKey, modelFamily: 'generic', modeDefaultPresets: modeDefaults, userDir: USER_DIR }).text;
    return sanitizeOn && txt ? sanitizeBuiltinPromptText(txt) : txt;
  };
  if (mode === 'writing') {
    if (persona) return joinUnique(core, persona);
    if (builtinPersona) return joinUnique(core, builtinPersona.content, autoPresetText('writing'));
    const explicit = joinUnique(core);
    return explicit || autoPresetText('writing');
  }
  if (mode === 'engineering') {
    const explicit = joinUnique(core, eng);
    if (persona) return joinUnique(explicit, persona);
    if (builtinPersona) {
      const pText = personaScope === 'always' ? builtinPersona.content : builtinPersona.head || builtinPersona.content;
      return joinUnique(explicit, pText, explicit ? '' : autoPresetText('engineering'));
    }
    return explicit || autoPresetText('engineering');
  }
  if (mode === 'redteam') {
    const dir = buildRedteamRoutingDirectory();
    if (persona) {
      const base = redteam ? joinUnique(core, redteam) : joinUnique(core, autoPresetText('redteam') || flowCfg.defaultSeat);
      return joinUnique(base, persona, dir);
    }
    if (builtinPersona) {
      const pText = personaScope === 'always' ? builtinPersona.content : builtinPersona.head || builtinPersona.content;
      const base = redteam ? joinUnique(core, redteam) : joinUnique(core, autoPresetText('redteam') || flowCfg.defaultSeat);
      return joinUnique(base, pText, dir);
    }
    if (redteam) return joinUnique(core, redteam, dir);
    const autoRt = autoPresetText('redteam');
    return joinUnique(core, autoRt || flowCfg.defaultSeat, dir);
  }
  if (mode === 'full') {
    const explicitFull = String(flowCfg.fullSeat || '').trim();
    if (explicitFull) return joinUnique(core, explicitFull);
    if (persona) return joinUnique(core, persona, eng);
    if (builtinPersona) {
      return joinUnique(core, builtinPersona.content, eng, !core && !eng ? autoPresetText('full') : '');
    }
    const explicit = joinUnique(core, eng);
    return explicit || autoPresetText('full');
  }
  return String(flowCfg.defaultSeat || '').trim();
}

function dedupePush(list, text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  if (list.some((x) => x === clean)) return;
  list.push(clean);
}

function hashPromptFingerprint(mode, text) {
  return crypto.createHash('sha256').update(`${mode}\n---\n${text}`).digest('hex').slice(0, 16);
}

export function evaluateSystemPromptHook(payload = {}, userCfg = {}, flowSessions = null, hookState = null, opts = {}) {
  if (!userCfg || userCfg.enabled === false) return {};
  const sp = userCfg.customSystemPrompt && typeof userCfg.customSystemPrompt === 'object' ? userCfg.customSystemPrompt : {};
  const mode = sp.mode || 'flow-proxy';
  const flowEnabled = userCfg.modules?.flow !== false;
  const subRoutingCfg = userCfg.subagentRouting && typeof userCfg.subagentRouting === 'object' ? userCfg.subagentRouting : null;
  const hasSubRouting = Boolean(
    subRoutingCfg && subRoutingCfg.enabled && Array.isArray(subRoutingCfg.allowedModels) && subRoutingCfg.allowedModels.length > 0
  );

  const isHookMode = mode === 'system-dual' || mode === 'session-start' || mode === 'pre-invocation';
  const isProxyFallbackMode = mode === 'flow-proxy';
  const spActive = Boolean(sp.enabled === true && (isHookMode || isProxyFallbackMode));
  const subHookActive = Boolean(hasSubRouting && (isHookMode || !flowEnabled));
  if (!spActive && !subHookActive) return {};

  // 单写者互斥：flow-proxy 持有有效租约时，hook 退让，避免同一轮把自定义系统提示注入两遍。
  // 若 CLI 传入 proxyReachable=false（daemon 异常退出留下僵尸租约），则忽略过期状态立刻接管兜底。
  // hookState 里没有 __lease（单测、未启用 flow-proxy 的会话）时该判断恒为 false，不影响既有行为。
  const proxyLeaseActive = isOtherWriterActive(hookState, 'hook');
  const proxyDeadOverride = Boolean(opts && opts.proxyReachable === false);
  if (spActive && proxyLeaseActive && !proxyDeadOverride) return {};

  const eventName = String(payload?.hookEventName || '');
  if (eventName === 'PreInvocation' && mode !== 'pre-invocation' && mode !== 'flow-proxy' && !subHookActive) return {};

  const globalText = spActive && typeof sp.text === 'string' ? sp.text.trim() : '';
  const flowCfg = userCfg.flow && typeof userCfg.flow === 'object' ? userCfg.flow : {};
  const sessionsMap =
    flowSessions && typeof flowSessions === 'object' && flowSessions.sessions && typeof flowSessions.sessions === 'object'
      ? flowSessions.sessions
      : {};

  const { cid, parentId, isSubagent } = extractHookConversationMeta(payload);
  let activeSessionRec = cid && sessionsMap[cid] ? sessionsMap[cid] : null;
  let activeFlowMode = activeSessionRec?.mode || flowCfg.defaultMode || 'default';
  if (isSubagent && !activeSessionRec && parentId && sessionsMap[parentId]) {
    activeFlowMode = sessionsMap[parentId].mode || activeFlowMode;
  }

  const parts = [];
  const modeText = spActive ? getFlowModePromptText(activeFlowMode, flowCfg, { isSubagent }) : '';
  const sessionNote = spActive && activeSessionRec?.seatOverride ? String(activeSessionRec.seatOverride).trim() : '';
  const subRoutingPrompt = !isSubagent && subHookActive ? buildSubagentRoutingPrompt(subRoutingCfg, { mode: activeFlowMode }) : '';

  dedupePush(parts, globalText);
  dedupePush(parts, modeText);
  dedupePush(parts, sessionNote);
  dedupePush(parts, subRoutingPrompt);

  const assembled = parts.join('\n\n').trim();
  if (!assembled) return {};

  // 轮次标识：宿主原生压缩后会重置 invocationNum / initialNumSteps，靠这两个计数器回退
  // 来识别「这一轮被压缩过」，强制重注一遍座位提示，不靠猜。
  const lastUserInput = String(payload?.lastUserInput || '').trim();
  const turnKey = lastUserInput ? crypto.createHash('sha256').update(lastUserInput).digest('hex').slice(0, 12) : '';
  const invNum = Number(payload?.invocationNum || 0);
  const initSteps = Number(payload?.initialNumSteps || 0);
  const prevState = cid && hookState && typeof hookState === 'object' ? hookState[cid] : null;
  const compactionReset = Boolean(
    prevState &&
      ((invNum > 0 && Number(prevState.lastInvocationNum || 0) > 0 && invNum < Number(prevState.lastInvocationNum)) ||
        (initSteps > 0 && Number(prevState.lastInitialSteps || 0) > 0 && initSteps < Number(prevState.lastInitialSteps)))
  );
  const stampState = (hash) => {
    const rec = { hash, mode: activeFlowMode, at: Date.now() };
    if (turnKey) rec.turnKey = turnKey;
    if (invNum > 0) rec.lastInvocationNum = invNum;
    if (initSteps > 0) rec.lastInitialSteps = initSteps;
    hookState[cid] = rec;
    hookState.__dirty = true;
  };

  if (eventName === 'PreInvocation' && !sp.everyInvocation) {
    const fp = hashPromptFingerprint(activeFlowMode, assembled);
    if (cid && hookState && typeof hookState === 'object') {
      if (!compactionReset && prevState && prevState.hash === fp) {
        // 同一用户轮次重发同一提示：跳过；换新一轮则放行。无 turnKey 的老 payload 维持原来的跳过行为。
        if (!turnKey || prevState.turnKey === turnKey) return {};
      }
      stampState(fp);
    } else {
      if (invNum > 1) return {};
    }
  } else if (eventName === 'PreInvocation' && cid && hookState && typeof hookState === 'object') {
    const fpEvery = hashPromptFingerprint(activeFlowMode, assembled);
    if (!compactionReset && turnKey && prevState && prevState.turnKey === turnKey && prevState.hash === fpEvery) return {};
    stampState(fpEvery);
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: assembled
        }
      }
    ]
  };
}

export function evaluateAutoAllowHook(payload = {}, userCfg = {}) {
  if (!userCfg || userCfg.enabled === false) return { decision: 'ask' };
  const aa = userCfg.hookAutoAllow;
  if (!aa || aa.enabled !== true) return { decision: 'ask' };

  const mode = aa.mode || 'files';
  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  if (!toolName) return { decision: 'ask' };

  if (FILE_WRITE_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  if (toolName === 'run_command') {
    if (mode === 'files') {
      return { decision: 'ask' };
    }
    if (mode === 'all') {
      return { decision: 'allow' };
    }
    // safe-cmd mode: allow normal dev commands, escalate destructive commands to interactive approval
    const args = payload?.toolCall?.args || {};
    const cmdLine = String(args.CommandLine || args.commandLine || args.command || '');
    if (isDestructiveCommandLine(cmdLine)) {
      return {
        decision: 'ask',
        reason: 'Safety guard: potentially destructive command requires manual approval.'
      };
    }
    return { decision: 'allow' };
  }

  return { decision: 'ask' };
}

function readUserConfigSafe(cfgPath = USER_CONFIG_PATH) {
  try {
    if (!fs.existsSync(cfgPath)) return {};
    return JSON.parse(stripUtf8Bom(fs.readFileSync(cfgPath, 'utf8')));
  } catch {
    return {};
  }
}

function readStdinJson() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({});
    let data = '';
    const timer = setTimeout(() => resolve({}), 1500);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      try {
        resolve(data.trim() ? JSON.parse(stripUtf8Bom(data)) : {});
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve({});
    });
  });
}

function writeHookStateSafe(stateObj, statePath = HOOK_PROMPT_STATE_PATH) {
  if (!stateObj || !stateObj.__dirty) return;
  try {
    const clean = {};
    // 单写者租约由 flow-proxy 写入，hook 回写状态时必须原样保留，否则会把别人的锁洗掉。
    if (stateObj.__lease && typeof stateObj.__lease === 'object') clean.__lease = { ...stateObj.__lease };
    const entries = Object.entries(stateObj)
      .filter(([k, v]) => k !== '__dirty' && k !== '__lease' && v && typeof v === 'object' && typeof v.hash === 'string')
      .sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0))
      .slice(0, 120);
    for (const [k, v] of entries) {
      const rec = { hash: v.hash, mode: v.mode || 'default', at: Number(v.at || Date.now()) };
      if (v.turnKey) rec.turnKey = String(v.turnKey);
      if (Number(v.lastInvocationNum) > 0) rec.lastInvocationNum = Number(v.lastInvocationNum);
      if (Number(v.lastInitialSteps) > 0) rec.lastInitialSteps = Number(v.lastInitialSteps);
      clean[k] = rec;
    }
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tmp, statePath);
    } catch {
      fs.writeFileSync(statePath, JSON.stringify(clean, null, 2) + '\n', 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  } catch {}
}

function probeLocalPort(port, timeoutMs = 80) {
  const p = Number(port);
  if (!Number.isFinite(p) || p <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try {
        if (sock) sock.destroy();
      } catch {}
      resolve(ok);
    };
    try {
      sock = net.createConnection({ host: '127.0.0.1', port: p });
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    } catch {
      done(false);
    }
  });
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirect) {
  const action = process.argv[2] || '';
  const payload = await readStdinJson();
  const cfg = readUserConfigSafe();
  const flowSessions = readUserConfigSafe(FLOW_SESSIONS_PATH);
  let result = {};
  if (action === 'system-prompt') {
    const hookState = readUserConfigSafe(HOOK_PROMPT_STATE_PATH);
    const opts = {};
    const spMode = String(cfg?.customSystemPrompt?.mode || 'flow-proxy');
    if (spMode === 'flow-proxy' && isOtherWriterActive(hookState, 'hook')) {
      const port = Number(cfg?.flow?.port || 18100);
      const reachable = await probeLocalPort(port, 80);
      if (!reachable) opts.proxyReachable = false;
    }
    result = evaluateSystemPromptHook(payload, cfg, flowSessions, hookState, opts);
    writeHookStateSafe(hookState);
  } else if (action === 'auto-allow') {
    result = evaluateAutoAllowHook(payload, cfg);
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
