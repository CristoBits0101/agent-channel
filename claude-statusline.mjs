// Claude Code status line. Keep the model, reasoning effort and rate-limit usage reported through stdin.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './lib/store.mjs';

const file = join(dataDir, 'claude-usage.json');
process.stdin.setEncoding('utf8');
let input = '';
for await (const chunk of process.stdin) input += chunk;
let data;
try { data = JSON.parse(input); } catch {}

function metadata(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value.trim() || null;
}

function quotaWindow(value) {
  const usedPercent = value?.used_percentage;
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
  const reset = new Date(Number.isFinite(value.resets_at) ? value.resets_at * 1000 : NaN);
  return { usedPercent, resetsAt: Number.isFinite(reset.getTime()) ? reset.toISOString() : null };
}

const model = metadata(data?.model?.id);
const label = metadata(data?.model?.display_name);
const effort = metadata(data?.effort?.level);
const fiveHour = quotaWindow(data?.rate_limits?.five_hour);
const sevenDay = quotaWindow(data?.rate_limits?.seven_day);

if (model || label || fiveHour || sevenDay) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(temporary, `${JSON.stringify({ at: new Date().toISOString(), model, label, effort, fiveHour, sevenDay }, null, 2)}\n`);
    renameSync(temporary, file);
  } catch {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}

const parts = [label ?? model ?? 'Claude'];
if (fiveHour) parts.push(`5 h ${Math.round(fiveHour.usedPercent)} %`);
if (sevenDay) parts.push(`7 d ${Math.round(sevenDay.usedPercent)} %`);
process.stdout.write(parts.join(' · '));
