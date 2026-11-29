// w6906: a Dev Drive helper task's administrator prompt, asked once over the daemon's link.
//
// An update the portal asks for over the daemon's link runs in the person's desktop session, so a missing helper task
// (ffsb-helper-dedup, -deduprepair, -grow) raised a UAC prompt for "Node.js JavaScript Runtime" on every update until one
// was accepted: LothLaptop's update-job.log shows eight prompts for ffsb-helper-dedup in eight updates, 2026-11-19 to -22.
// A declined or failed ask is written down beside devdrive.json; a later unattended update skips that task and says so, and
// only an update a person runs (at the PC, elevated, or an install_helpers update) asks again. Code without this file
// ignores it, so reverting the change needs nobody at the machine.
import fs from 'node:fs';
import path from 'node:path';

export type HelperAsk = { at: string; why: string };
export type HelperAsks = Record<string, HelperAsk>;

export const helperAsksFile = (host: string) => path.join(host, 'devdrive-asks.json');

export function readHelperAsks(host: string): HelperAsks {
  try {
    const j = JSON.parse(fs.readFileSync(helperAsksFile(host), 'utf8').replace(/^﻿/, '')) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
    const out: HelperAsks = {};
    for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
      const a = v as Partial<HelperAsk> | null;
      if (a && typeof a.at === 'string') out[k] = { at: a.at, why: typeof a.why === 'string' ? a.why : '' };
    }
    return out;
  } catch {
    return {};
  }
}

function writeHelperAsks(host: string, asks: HelperAsks) {
  const file = helperAsksFile(host);
  if (!Object.keys(asks).length) return void fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify(asks, null, 2));
}

/** Writes down that `task`'s administrator step was declined or failed. Never throws: the note is a courtesy. */
export function noteHelperDeclined(host: string, task: string, why: string, now = new Date()) {
  try {
    writeHelperAsks(host, { ...readHelperAsks(host), [task]: { at: now.toISOString(), why: why.slice(0, 300) } });
  } catch {
    /* an unwritable host folder asks again next time, as before w6906 */
  }
}

/** Forgets `task`'s declined ask (it is installed now). */
export function clearHelperAsk(host: string, task: string) {
  try {
    const asks = readHelperAsks(host);
    if (!(task in asks)) return;
    delete asks[task];
    writeHelperAsks(host, asks);
  } catch {
    /* nothing to do */
  }
}

/**
 * Whether this update may raise `task`'s administrator prompt. `personRan`: a person started this update (at the PC with a
 * console, already elevated, or an install_helpers update asked for its one prompt). An unattended update over the link asks
 * only when no earlier ask of `task` was declined or failed.
 */
export function helperAskDecision(asks: HelperAsks, task: string, personRan: boolean): { ask: true } | { ask: false; declined: HelperAsk } {
  const declined = asks[task];
  if (!declined || personRan) return { ask: true };
  return { ask: false, declined };
}
