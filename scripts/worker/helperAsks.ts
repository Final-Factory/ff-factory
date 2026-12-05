// w6906: a Dev Drive helper task's administrator prompt, asked once over the daemon's link.
//
// An update the portal asks for over the daemon's link runs in the person's desktop session, so a missing helper task
// (ffsb-helper-dedup, -deduprepair, -grow) raised a UAC prompt for "Node.js JavaScript Runtime" on every update until one
// was accepted: LothLaptop's update-job.log shows eight prompts for ffsb-helper-dedup in eight updates, 2026-11-19 to -22.
// A declined or failed ask is written down beside devdrive.json; a later unattended update skips that task and says so, and
// only an update a person runs (at the PC, or elevated) or the installer asks again. Code without this file
// ignores it, so reverting the change needs nobody at the machine.
import fs from 'node:fs';
import path from 'node:path';
import { healRecordFile, type HealRecord, type HelperHealSetting } from '../../machine/helperBaseline.ts';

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
 * console, or already elevated). An unattended update over the link asks
 * only when no earlier ask of `task` was declined or failed.
 */
export function helperAskDecision(asks: HelperAsks, task: string, personRan: boolean): { ask: true } | { ask: false; declined: HelperAsk } {
  const declined = asks[task];
  if (!declined || personRan) return { ask: true };
  return { ask: false, declined };
}

// ---------------------------------------------------------------- the helper heal (w6913)
//
// lothsahn (w6913): "One admin prompt that fixes everything; if declined, don't ask again until something new is missing".
// An update finds where the machine is off the helper baseline (machine/helperBaseline.ts helperDrift) and makes the
// helpers again in its one administrator step. Unattended (the daemon's link), it asks on the PC's desktop, once: a declined
// or failed prompt is written to <root>/helper-heal.json with the drift it asked about, and later updates ask again only
// when the drift names something that record does not. Code without this ignores the file, so a revert needs nobody at
// the machine, and machine_update helper_heal warn or off stops the asking from afar.

/** Writes down that the heal's prompt for `items` was declined or failed. Never throws: the note is a courtesy. */
export function noteHealDeclined(root: string, items: string[], why: string, now = new Date()) {
  try {
    const rec: HealRecord = { at: now.toISOString(), why: why.slice(0, 300), items: [...new Set(items)].sort() };
    fs.writeFileSync(healRecordFile(root), JSON.stringify(rec, null, 2));
  } catch {
    /* an unwritable root asks again next time */
  }
}

/** Forgets a declined heal (the helpers are made now, or nothing is off). */
export function clearHealRecord(root: string) {
  try {
    fs.rmSync(healRecordFile(root), { force: true });
  } catch {
    /* nothing to do */
  }
}

/**
 * w7327 (review w7348): which optional helpers a drift read covers, the same for the install's heal and the report at an
 * update's end. A report that read fewer than the heal noted would find nothing off and clear a declined prompt's record,
 * so the next update asked again for the same thing. `sid`: the account's SID was read (the read log's task needs it).
 */
export function helperReadFlags(win: boolean, suffix: string | undefined, machineOk: boolean, sid = true): { readLog: boolean; baseline: boolean } {
  const main = win && !suffix;
  return { readLog: main && sid, baseline: main && machineOk };
}

/** Whether the update's closing report clears a declined heal's record: only a sure read, with helperReadFlags, that finds nothing off. */
export function reportClearsHealRecord(drift: string[] | undefined, declined: HealRecord | undefined): boolean {
  return !!declined && !!drift && !drift.length;
}

export interface HealInput {
  /** An update (not an install or a join, which always take their one step). */
  update: boolean;
  /** This process is elevated already: the step runs with no prompt. */
  elevated: boolean;
  /** A person runs this at the PC (a console): its prompt is theirs to answer. */
  console: boolean;
  /** This session has a desktop to show a prompt on (an ssh session has none). */
  desktop: boolean;
  heal: HelperHealSetting;
  /** helperDrift of the machine before this update; undefined when it could not be read. */
  drift: string[] | undefined;
  /** The heal's earlier declined prompt, if any. */
  declined: HealRecord | undefined;
}

export type HealDecision = { run: true; onDesktop: boolean; why: string } | { run: false; why: string };

/**
 * Whether a drift entry ("slotRules missing 2 of 6", "nodeRule any address") is new since a declined prompt's entries: its
 * helper was not off then, or more of it is missing now. The same entry, or fewer missing, is not new (lothsahn, w6913:
 * "if declined, don't ask again until something new is missing").
 */
export function isNewlyMissing(entry: string, before: string[]): boolean {
  const key = entry.split(' ')[0];
  const old = before.find((b) => b.split(' ')[0] === key);
  if (old === undefined) return true;
  if (old === entry) return false;
  // w8276: "slotRules home network on public networks" alone is the same rules as "missing N of M (home network on public
  // networks)" with nothing missing, so it counts as 0 missing (fewer, not new). "half a pair N of M" is counted against
  // an earlier half a pair, so a sandbox or editor removed since (a smaller M) is not new (review of #1989); "blocked by a
  // Windows rule N of M" (w8386) against an earlier blocked, so fewer blocked after a decline is not new (review of #2002).
  const count = (s: string): [string, number] | undefined => {
    if (/^\S+ home network on public networks$/.test(s)) return ['missing', 0];
    // The node has no count: blocked and missing are its one program without a working allow (review of #2002).
    if (/^\S+ (missing|blocked by a Windows rule)$/.test(s)) return ['missing', 1];
    const m = /^\S+ (missing|half a pair|blocked by a Windows rule) (\d+) of \d+(?: \(home network on public networks\))?$/.exec(s);
    // blocked counts as missing (review of #2002): the same programs without a working allow, so a decline recorded
    // as missing before w8386 is not asked again for the same count under the new word.
    return m ? [m[1] === 'half a pair' ? m[1] : 'missing', Number(m[2])] : undefined;
  };
  const n = count(entry), o = count(old);
  if (n && o && n[0] === o[0]) return n[1] > o[1];
  return true;
}

/**
 * The heal's note after an administrator step (w6913 fourth review): the read after it, where it read for sure, and the
 * read before it wherever the later one says unread, so a failed read never turns a known entry into "unread" (which
 * would make that entry count as new at the next update and ask again). No read after: the read before.
 */
export function healNote(before: string[] | undefined, after: string[] | undefined): string[] {
  if (!after) return before ?? [];
  const keyOf = (d: string) => d.split(' ')[0];
  return after.map((d) => (/ unread/.test(d) ? (before?.find((b) => keyOf(b) === keyOf(d) && !/ unread/.test(b)) ?? d) : d));
}

/**
 * Why an update under helper_heal warn or off makes no firewall rules this time, or undefined when it may (w6913 fourth
 * review). firewall.ps1 always makes the agent node's and ffu-server's rules tailnet only, and the slots' and editors'
 * inbound rules from the tailnet and the home network (w6948), and removes other inbound allow rules for those programs,
 * so with any of them read as open to any address, or not read, it would narrow a rule warn is to leave alone: the update
 * and the tools run's repair then rebuild nothing, even elevated. On (the default), an install, and an update whose rules
 * read narrowed or missing make the rules as before. w8248: a slot or editor rule that takes the home network on a Public
 * network too ("slotRules home network on public networks", drift since w8276, or that note after another value) holds it
 * as well, since the rebuild narrows it (review of #1972).
 */
export function warnHoldsFirewall(update: boolean, heal: HelperHealSetting, drift: string[] | undefined): string | undefined {
  if (!update || heal === 'on') return undefined;
  if (!drift) return `helper_heal is ${heal} and the rules could not be read, so none is rebuilt (a rebuild would narrow an open one)`;
  // Every address-checked rule (w5581's node and ffu-server, w6948's slots and editors): a rebuild narrows each.
  const open = drift.filter((d) => /^(nodeRule|ffuRules|slotRules|unityRules) (any address|unread|home network on public networks)/.test(d) || /\(home network on public networks\)$/.test(d));
  return open.length ? `helper_heal is ${heal} and ${open.join(', ')}, so none is rebuilt (a rebuild would narrow it)` : undefined;
}

/** Whether this run takes the elevated helper step (one prompt), and why. Exported for tests. */
export function helperHealDecision(i: HealInput): HealDecision {
  if (!i.update) return { run: true, onDesktop: false, why: 'an install or join makes the helpers' };
  if (i.elevated) return { run: true, onDesktop: false, why: 'this update is elevated, so no prompt' };
  if (i.console) return { run: true, onDesktop: false, why: 'a person runs this update at the PC' };
  if (i.heal !== 'on') return { run: false, why: `helper_heal is ${i.heal}, so an unattended update makes nothing` };
  if (!i.drift) return { run: false, why: 'the helpers could not be read, so no prompt is raised blind' };
  // Only what was positively read as off is healed; an unread entry alone never raises a prompt.
  const sure = i.drift.filter((d) => !/ unread/.test(d));
  if (!sure.length) return { run: false, why: i.drift.length ? `only unread entries (${i.drift.join(', ')}), so no prompt` : 'nothing is off the baseline, so no prompt' };
  if (!i.desktop) return { run: false, why: 'this session has no desktop for the administrator prompt (an elevated update, or one run at the PC, makes them)' };
  const fresh = sure.filter((d) => isNewlyMissing(d, i.declined?.items ?? []));
  if (i.declined && !fresh.length) return { run: false, why: `its prompt was declined or failed on ${i.declined.at.slice(0, 10)} for the same (${sure.join(', ')}); it asks again when something new is missing` };
  return { run: true, onDesktop: true, why: `off the baseline: ${sure.join(', ')}${i.declined ? ` (new since the prompt declined on ${i.declined.at.slice(0, 10)}: ${fresh.join(', ')})` : ''}` };
}
