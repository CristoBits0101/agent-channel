import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const timestamp = value => Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : null;
const iso = value => value === null ? null : new Date(value).toISOString();
const string = value => typeof value === 'string' && value.trim() ? value : null;

async function entries(directory, predicate) {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter(predicate).map(entry => entry.name);
  } catch {
    return [];
  }
}

async function json(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function desktopSessions(root, liveSessions) {
  const sessions = join(root, 'claude-code-sessions');
  const directories = await entries(sessions, entry => entry.isDirectory());
  const organizations = await Promise.all(directories.map(account => entries(join(sessions, account), entry => entry.isDirectory())));
  const records = await Promise.all(directories.flatMap((account, index) => organizations[index].map(async org => {
    const directory = join(sessions, account, org);
    const files = await entries(directory, entry => entry.isFile() && /^local_.*\.json$/i.test(entry.name));
    const matches = await Promise.all(files.map(async file => {
      const record = await json(join(directory, file));
      const model = string(record?.model);
      if (!model || record.isArchived || !liveSessions.has(record.cliSessionId)) return null;
      return {
        root,
        org,
        sharedOrg: organizations.filter(list => list.includes(org)).length > 1,
        model,
        effort: string(record.effort),
        permissionMode: string(record.permissionMode),
        focusedAt: timestamp(record.lastFocusedAt),
        activityAt: timestamp(record.lastActivityAt),
      };
    }));
    return matches.filter(Boolean);
  })));
  return records.flat();
}

const quotaWindow = value => Number.isFinite(value) && value >= 0 && value <= 100
  ? { usedPercent: value, resetsAt: null }
  : null;

async function desktopQuota({ root, org, sharedOrg }) {
  const empty = { fiveHour: null, sevenDay: null, usageAt: null };
  if (sharedOrg) return empty;

  const history = await json(join(root, 'plan-usage-history.json'));
  if (history?.version !== 2 || !Array.isArray(history.samples)) return empty;
  let latest = null;
  for (const sample of history.samples) {
    if (timestamp(sample?.t) && (!latest || sample.t >= latest.t)) latest = sample;
  }
  if (!latest || latest.org !== org) return empty;

  const fiveHour = quotaWindow(latest.u?.fh);
  const sevenDay = quotaWindow(latest.u?.sd);
  if (!fiveHour && !sevenDay) return empty;
  return { fiveHour, sevenDay, usageAt: iso(latest.t) };
}

export async function readClaudeDesktop(liveSessions, { localAppData = process.env.LOCALAPPDATA, appData = process.env.APPDATA } = {}) {
  if (!liveSessions.size) return null;

  const roots = [];
  if (localAppData) {
    roots.push(join(localAppData, 'Claude-Data', 'claude_pzs8sxrjxfjjc'));
    roots.push(join(localAppData, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude'));
  }
  if (appData) roots.push(join(appData, 'Claude'));

  const records = (await Promise.all(roots.map(root => desktopSessions(root, liveSessions)))).flat();
  const focus = record => record.focusedAt ?? record.activityAt ?? 0;
  const [selected] = records.sort((a, b) => focus(b) - focus(a) || (b.activityAt ?? 0) - (a.activityAt ?? 0));
  if (!selected) return null;

  return {
    model: selected.model,
    effort: selected.effort,
    permissionMode: selected.permissionMode,
    modelAt: iso(selected.focusedAt ?? selected.activityAt),
    lastActivity: iso(selected.activityAt ?? selected.focusedAt),
    ...await desktopQuota(selected),
  };
}
