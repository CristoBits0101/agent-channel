// Detects each agent's model, effort and quota.
// It only reads local logs each client already writes; it calls no service.
import { execFile } from 'node:child_process';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { readClaudeDesktop } from './claude-desktop.mjs';
import { detectGeminiDesktop } from './gemini-desktop.mjs';
import { dataDir, readDeclared } from './store.mjs';

const home = homedir();
const activeWindowMs = 15 * 60 * 1000;
const declaredValidMs = 6 * 60 * 60 * 1000;

async function tail(file, bytes = 384 * 1024) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await handle.close();
  }
}

async function newest(files) {
  const withTimes = await Promise.all(files.map(async file => {
    try { return { file, mtime: (await stat(file)).mtimeMs }; } catch { return null; }
  }));
  return withTimes.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
}

async function listFiles(directory, test) {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && test(entry.name)).map(entry => join(directory, entry.name));
  } catch {
    return [];
  }
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

const jsonLines = text => text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

const isRecent = time => time <= Date.now() && Date.now() - time < activeWindowMs;

export function prettyModel(model) {
  if (!model) return null;
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i.exec(model);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}.${claude[3]}`;
  return model;
}

// Each agent's permissions: only two states on the card, "Unlimited" when it acts without asking
// for approval or a sandbox, and "Controlled" otherwise; the exact mode goes in the tooltip.
const unlimited = 'Unlimited';
const controlled = 'Controlled';
const claudeModes = { default: 'asks for permission', acceptEdits: 'edits without asking', plan: 'plan only', auto: 'auto', bypassPermissions: 'no guardrails', dontAsk: 'never asks' };
function claudePermission(mode) {
  if (!mode) return null;
  const open = mode === 'bypassPermissions' || mode === 'dontAsk';
  return { label: open ? unlimited : controlled, unlimited: open, detail: `Claude Code, mode "${claudeModes[mode] ?? mode}"` };
}

const codexSandboxes = { 'read-only': 'read only', 'workspace-write': 'writes in the project', 'danger-full-access': 'full access' };
function codexPermission(turn) {
  const sandbox = turn?.sandbox_policy?.type;
  if (!sandbox) return null;
  const approval = turn.approval_policy ?? 'not set';
  const open = sandbox === 'danger-full-access' && approval === 'never';
  return { label: open ? unlimited : controlled, unlimited: open, detail: `Codex, sandbox "${codexSandboxes[sandbox] ?? sandbox}", approval "${approval}"` };
}

async function geminiPermission() {
  try {
    const config = JSON.parse(await readFile(join(home, '.gemini', 'config', 'config.json'), 'utf8'));
    const allow = config.userSettings?.globalPermissionGrants?.allow ?? [];
    const open = allow.some(rule => rule === '*' || rule === '**');
    return { label: open ? unlimited : controlled, unlimited: open, detail: `Antigravity: ${allow.length} actions always approved; the rest ask for confirmation` };
  } catch {
    return null;
  }
}

function claudeTurn(raw) {
  let model = null;
  let effort = null;
  let limitText = null;
  let modelAt = null;
  for (const line of jsonLines(raw)) {
    const message = line.message;
    const request = line.type === 'api-request' && ['sdk', 'repl_main_thread'].includes(line.querySource);
    const reported = request ? line.params?.model : line.type === 'assistant' && message?.model;
    if (line.isSidechain) continue;
    if (typeof reported === 'string' && reported !== '<synthetic>') {
      const currentEffort = request ? line.params?.output_config?.effort : line.effort;
      effort = currentEffort ?? (model === reported ? effort : null);
      model = reported;
      modelAt = line.timestamp ?? modelAt;
      limitText = null;
    } else if (reported === '<synthetic>') {
      const text = (message.content ?? []).map(part => part?.text ?? '').join(' ');
      if (/limit|quota|cuota/i.test(text)) limitText = text.slice(0, 160);
    }
  }
  return { model, effort, modelAt, limitText };
}

async function liveClaudeSessions() {
  const files = await listFiles(join(home, '.claude', 'sessions'), name => /^\d+\.json$/.test(name));
  const sessions = await Promise.all(files.map(readJson));
  return new Set(sessions.filter(session => {
    if (!session?.sessionId || !Number.isInteger(session.pid) || session.pid <= 0 || session.kind !== 'interactive') return false;
    try { return process.kill(session.pid, 0); } catch { return false; }
  }).map(session => session.sessionId));
}

async function readClaudeTranscript({ file, mtime }) {
  let raw = await tail(file);
  let turn = claudeTurn(raw);
  if (!turn.model) {
    raw = await tail(file, 8 * 1024 * 1024);
    turn = claudeTurn(raw);
  }
  return { ...turn, file, raw, mtime, lastActivity: new Date(mtime).toISOString() };
}

function currentQuota(value, at) {
  if (!Number.isFinite(value?.usedPercent) || value.usedPercent < 0) return null;
  return (value.resetsAt ? Date.parse(value.resetsAt) > Date.now() : isRecent(Date.parse(at))) ? value : null;
}

async function detectClaude() {
  const root = join(home, '.claude', 'projects');
  let projects = [];
  try { projects = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)); } catch {}
  const files = (await Promise.all(projects.map(project => listFiles(project, name => name.endsWith('.jsonl'))))).flat();
  const [sorted, sessions, usage] = await Promise.all([
    newest(files), liveClaudeSessions(), readJson(join(dataDir, 'claude-usage.json')),
  ]);
  const desktopStatus = readClaudeDesktop(sessions);
  const openFiles = sorted.filter(({ file }) => sessions.has(basename(file, '.jsonl')));
  const recentFiles = (openFiles.length ? openFiles : sorted).filter(({ mtime }) => isRecent(mtime));
  const candidates = recentFiles.length ? recentFiles : (openFiles.length ? openFiles : sorted).slice(0, 1);
  const [results, desktop] = await Promise.all([Promise.allSettled(candidates.map(readClaudeTranscript)), desktopStatus]);
  const turns = results
    .filter(result => result.status === 'fulfilled').map(result => result.value);
  const recentModels = turns.filter(turn => turn.model).sort((a, b) => Date.parse(b.modelAt) - Date.parse(a.modelAt));
  const transcript = recentModels[0] ?? turns[0];
  const statusModel = usage?.model ?? usage?.label;
  const modelFromStatus = !desktop && typeof statusModel === 'string' && isRecent(Date.parse(usage.at))
    && (!transcript?.modelAt || Date.parse(usage.at) > Date.parse(transcript.modelAt));
  const status = desktop ?? (modelFromStatus ? usage : null);
  const model = desktop?.model ?? (modelFromStatus ? statusModel : transcript?.model);
  const effort = status?.effort ?? (model === transcript?.model ? transcript?.effort : null);
  const activeModels = [...new Set(recentModels.filter(turn => isRecent(turn.mtime))
    .map(turn => [prettyModel(turn.model), turn.effort].filter(Boolean).join(' · ')))];
  // Permission mode is recorded on user lines and can sit far from the end of the transcript.
  const lastMode = text => [...text.matchAll(/"permissionMode":"([A-Za-z]+)"/g)].at(-1)?.[1] ?? null;
  const permissionMode = desktop?.permissionMode ?? (transcript && (lastMode(transcript.raw) ?? lastMode(await tail(transcript.file, 8 * 1024 * 1024).catch(() => ''))));
  const quota = desktop ?? usage;
  const quotaAt = quota?.usageAt ?? quota?.at;
  const fiveHour = currentQuota(quota?.fiveHour, quotaAt);
  const sevenDay = currentQuota(quota?.sevenDay, quotaAt);
  const binding = [fiveHour, sevenDay].filter(Boolean).sort((a, b) => b.usedPercent - a.usedPercent)[0] ?? null;
  const limitText = !desktop && model === transcript?.model ? transcript?.limitText : null;
  return {
    model,
    effort,
    activeModels,
    usedPercent: binding ? binding.usedPercent : null,
    permission: claudePermission(permissionMode),
    resetsAt: binding?.resetsAt ?? null,
    quotaAt: binding ? quotaAt : null,
    usageDetail: fiveHour || sevenDay ? [fiveHour ? `5 h ${Math.round(fiveHour.usedPercent)} %` : null, sevenDay ? `7 d ${Math.round(sevenDay.usedPercent)} %` : null].filter(Boolean).join(' · ') : null,
    quotaNote: 'See Claude Settings → Usage for current plan usage',
    outOfTokens: Boolean(limitText) || (binding ? binding.usedPercent >= 100 : false),
    limitText,
    modelAt: status?.modelAt ?? status?.at ?? transcript?.modelAt,
    lastActivity: status?.lastActivity ?? status?.at ?? transcript?.lastActivity,
    source: desktop ? 'focused Claude Desktop session' : modelFromStatus ? 'Claude Code status line' : transcript ? 'Claude Code sessions' : 'no Claude Code logs',
  };
}

async function detectCodex() {
  const root = join(home, '.codex', 'sessions');
  const files = [];
  for (let back = 0; back < 4; back++) {
    const day = new Date(Date.now() - back * 86_400_000);
    const directory = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    files.push(...await listFiles(directory, name => name.startsWith('rollout-') && name.endsWith('.jsonl')));
  }
  const sorted = await newest(files);
  if (!sorted.length) return { source: 'no recent Codex sessions' };
  let model = null;
  let effort = null;
  let limits = null;
  let turn = null;
  let modelAt = null;
  for (const { file } of sorted.slice(0, 5)) {
    // The last main turn of the newest file that has one; automatic review turns do not count.
    // In long sessions the turn sits far from the end, so read a larger tail when the last one lacks it.
    const mainTurns = lines => lines.filter(line => line.type === 'turn_context' && line.payload?.model && !/auto-review/i.test(line.payload.model));
    let lines = jsonLines(await tail(file));
    let contexts = mainTurns(lines);
    if (!model && !contexts.length) {
      lines = jsonLines(await tail(file, 8 * 1024 * 1024));
      contexts = mainTurns(lines);
    }
    if (!model && contexts.length) {
      const last = contexts.at(-1).payload;
      model = last.model;
      effort = last.effort ?? last.reasoning_effort ?? null;
      modelAt = contexts.at(-1).timestamp ?? null;
      turn = last;
    }
    if (!limits) {
      const withLimits = lines.filter(line => line.payload?.rate_limits?.primary);
      if (withLimits.length) limits = withLimits.at(-1).payload.rate_limits;
    }
    if (model && limits) break;
  }
  // If the model changes in the Codex config after the last turn, the config wins.
  let source = 'Codex sessions';
  try {
    const configFile = join(home, '.codex', 'config.toml');
    const changed = (await stat(configFile)).mtimeMs;
    if (!modelAt || changed > Date.parse(modelAt) + 2000) {
      const config = await readFile(configFile, 'utf8');
      const configModel = /^model\s*=\s*"([^"]+)"/m.exec(config)?.[1];
      const configEffort = /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(config)?.[1];
      if (configModel) {
        model = configModel;
        effort = configEffort ?? effort;
        modelAt = new Date(changed).toISOString();
        source = 'Codex config';
      }
    }
  } catch {}
  const used = limits?.primary?.used_percent ?? null;
  return {
    model,
    effort,
    modelAt,
    permission: codexPermission(turn),
    usedPercent: typeof used === 'number' ? used : null,
    resetsAt: limits?.primary?.resets_at ? new Date(limits.primary.resets_at * 1000).toISOString() : null,
    outOfTokens: Boolean(limits?.rate_limit_reached_type) || (typeof used === 'number' && used >= 100),
    lastActivity: new Date(sorted[0].mtime).toISOString(),
    source,
  };
}

// Gemini takes part through the agy CLI or the Antigravity desktop app.
// Windows uses tasklist; macOS and Linux use ps.
const runningGemini = () => new Promise(resolve => {
  const windows = process.platform === 'win32';
  const [command, args] = windows ? ['tasklist', ['/FO', 'CSV', '/NH']] : ['ps', ['-A', '-o', 'comm=']];
  execFile(command, args, { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (error) return resolve({ cli: false, desktop: false });
    const names = stdout.split(/\r?\n/).map(line => (windows ? line.split(',')[0].replaceAll('"', '') : line.split('/').pop()).trim().toLowerCase());
    resolve({
      cli: names.some(name => name === 'agy' || name === 'agy.exe'),
      desktop: names.some(name => name.startsWith('antigravity')),
    });
  });
});

async function detectGemini() {
  const [running, permission] = await Promise.all([runningGemini(), geminiPermission()]);
  const [desktop, cli] = await Promise.all([
    running.desktop ? detectGeminiDesktop({ home, newest, tail }) : null,
    running.cli || !running.desktop ? detectGeminiCli(running.cli) : null,
  ]);
  if (cli && (!running.desktop || (cli.model && isRecent(Date.parse(cli.modelAt))
    && (!desktop || Date.parse(cli.modelAt) > Date.parse(desktop.modelAt))))) return { ...cli, running: running.cli, permission };
  return {
    ...geminiModel(desktop?.variant), running: running.desktop, permission,
    modelAt: desktop?.modelAt,
    lastActivity: desktop?.lastActivity,
    source: desktop ? 'Antigravity sessions' : 'no Antigravity model logs',
    quotaNote: 'See Antigravity Settings → Models for current quota',
  };
}

async function detectGeminiCli(running) {
  const [logs, usage] = await Promise.all([
    listFiles(dataDir, name => /^gemini.*\.log$/i.test(name)).then(newest),
    readJson(join(dataDir, 'gemini-usage.json')),
  ]);
  const log = logs[0];
  const text = log ? await tail(log.file, 1024 * 1024).catch(() => '') : '';
  const resolved = [...text.matchAll(/Resolving model (\S+)/g)];
  const afterModel = resolved.length ? text.slice(resolved.at(-1).index) : text;
  const lastActivity = log ? new Date(log.mtime).toISOString() : null;
  const fromStatus = Boolean(usage?.variant && (!log || Date.parse(usage.at) >= log.mtime || (running && isRecent(Date.parse(usage.at)))));
  const variant = fromStatus ? usage.variant : resolved.at(-1)?.[1];
  const windows = running && fromStatus && isRecent(Date.parse(usage.at)) && Array.isArray(usage.windows) ? usage.windows
    .map(window => currentQuota(window, usage.at)).filter(Boolean) : [];
  const binding = windows.sort((a, b) => b.usedPercent - a.usedPercent)[0];
  return {
    ...geminiModel(variant, fromStatus ? usage.effort : null),
    outOfTokens: binding ? binding.usedPercent >= 100 : Boolean(log && isRecent(log.mtime) && /RESOURCE_EXHAUSTED|\b429\b/.test(afterModel)),
    modelAt: fromStatus ? usage.at : lastActivity,
    lastActivity: fromStatus ? usage.at : lastActivity,
    usedPercent: binding?.usedPercent ?? null,
    resetsAt: binding?.resetsAt ?? null,
    quotaAt: binding ? usage.at : null,
    quotaNote: 'See /usage in Antigravity CLI for current quota',
    source: fromStatus ? 'Antigravity CLI status line' : log ? 'agy log' : 'no Gemini logs',
  };
}

function geminiModel(variant, effort) {
  if (!variant) return { model: null, effort: null };
  const parts = /^(.*?)(?:-(low|medium|high|max)| \((low|medium|high|max)\))$/i.exec(variant);
  return { model: parts?.[1] ?? variant, effort: effort ?? (parts?.[2] ?? parts?.[3])?.toLowerCase() ?? null };
}

function merge(name, detected, declared) {
  const result = { name, ...detected, declared: null };
  const fresh = declared && Date.now() - Date.parse(declared.at) < declaredValidMs;
  if (fresh) {
    // What was declared wins until the agent's log shows a model with newer evidence.
    const newerThanDetection = !detected.modelAt || Date.parse(declared.at) > Date.parse(detected.modelAt);
    if (declared.model && newerThanDetection) result.model = declared.model;
    if (declared.effort && newerThanDetection) result.effort = declared.effort;
    if (declared.outOfTokens) result.outOfTokens = true;
    result.declared = declared;
  }
  const active = name === 'gemini' ? Boolean(detected.running) : Boolean(detected.lastActivity && Date.now() - Date.parse(detected.lastActivity) < activeWindowMs);
  result.state = result.outOfTokens ? 'out_of_tokens' : active ? 'active' : result.model ? 'idle' : 'unknown';
  result.label = prettyModel(result.model);
  return result;
}

export async function detectAgents() {
  const declared = readDeclared();
  const safe = promise => promise.catch(error => ({ source: `error: ${error.message}` }));
  const [claude, codex, gemini] = await Promise.all([safe(detectClaude()), safe(detectCodex()), safe(detectGemini())]);
  return {
    claude: merge('claude', claude, declared.claude),
    codex: merge('codex', codex, declared.codex),
    gemini: merge('gemini', gemini, declared.gemini),
  };
}

export const modelTag = agent => agent?.label ? `${agent.label}${agent.effort ? ` (${agent.effort})` : ''}` : undefined;
