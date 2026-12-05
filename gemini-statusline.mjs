// Antigravity CLI status line. Keep the model, reasoning effort and Gemini quota reported through stdin.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './lib/store.mjs';

process.stdin.setEncoding('utf8');
let input = '';
for await (const chunk of process.stdin) input += chunk;
let data;
try { data = JSON.parse(input); } catch {}

function metadata(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value.trim() || null;
}

function resetTime(window, now) {
  const timestamp = typeof window.reset_time === 'string' ? Date.parse(window.reset_time) : NaN;
  if (Number.isFinite(timestamp)) return new Date(timestamp).toISOString();
  if (!Number.isFinite(window.reset_in_seconds) || window.reset_in_seconds < 0) return null;
  const reset = new Date(now + window.reset_in_seconds * 1000);
  return Number.isFinite(reset.getTime()) ? reset.toISOString() : null;
}

const now = Date.now();
const label = metadata(data?.model?.display_name);
const variant = metadata(data?.model?.id) ?? label;
const effort = metadata(data?.model?.effort);
const windows = [];
for (const [id, window] of Object.entries(data?.quota ?? {})) {
  if (!/^gemini(?:[-_][a-z0-9]+)*$/i.test(id) || /credits?/i.test(id) || window?.disabled) continue;
  const remaining = window?.remaining_fraction;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
  windows.push({ id, usedPercent: (1 - remaining) * 100, resetsAt: resetTime(window, now) });
}

if (variant || windows.length) {
  const file = join(dataDir, 'gemini-usage.json');
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(temporary, `${JSON.stringify({ at: new Date(now).toISOString(), variant, effort, windows }, null, 2)}\n`);
    renameSync(temporary, file);
  } catch {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}

process.stdout.write(label ?? variant ?? 'Gemini');
