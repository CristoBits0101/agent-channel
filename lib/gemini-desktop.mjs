import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const transcriptCount = 8;
const transcriptTailBytes = 512 * 1024;

function latestPlannerResponse(raw) {
  let latest = null;
  for (const line of raw.split('\n')) {
    let response;
    try { response = JSON.parse(line); } catch { continue; }
    if (response?.source !== 'MODEL' || response.type !== 'PLANNER_RESPONSE') continue;
    if (typeof response.model !== 'string' || !/^[\w][\w./:+-]{0,127}$/.test(response.model)) continue;
    if (typeof response.created_at !== 'string') continue;
    const time = Date.parse(response.created_at);
    if (Number.isFinite(time) && (!latest || time >= latest.time)) {
      latest = { variant: response.model, time };
    }
  }
  return latest;
}

export async function detectGeminiDesktop({ home, newest, tail }) {
  const brain = join(home, '.gemini', 'antigravity', 'brain');
  let entries;
  try { entries = await readdir(brain, { withFileTypes: true }); } catch { return null; }
  const files = entries.filter(entry => entry.isDirectory())
    .map(entry => join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl'));
  const candidates = (await newest(files)).slice(0, transcriptCount);
  let latest = null;
  for (const { file, mtime } of candidates) {
    let response;
    try { response = latestPlannerResponse(await tail(file, transcriptTailBytes)); } catch { continue; }
    if (response && (!latest || response.time > latest.time)) latest = { ...response, mtime };
  }
  return latest && {
    variant: latest.variant,
    modelAt: new Date(latest.time).toISOString(),
    lastActivity: new Date(latest.mtime).toISOString(),
  };
}
