import { doneIdsIn, legDoneIdsIn, stillOpenIn } from './ledgerRules.ts';
import { doneOf } from './work.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

/**
 * w11194 (lothsahn, 2026-12-25: "can we just give the workers clear instructions that when they are done that the temp
 * folder is going to be erased and everything they need saved must be pushed to the branch?"): which workers said DONE
 * themselves, so that their machine erases their temp folder (`ffa-<session>`) without first proving that every clone in it
 * is saved.
 *
 * All of this must hold, else the folder keeps the check:
 *  - its process was started with the instruction that says so (SessionInfo.eraseTold, set where the process starts);
 *  - its LAST turn is the one that said DONE (SessionInfo.saidDone, set as a turn ends and cleared by the next one);
 *  - that was ERASE_AFTER_MS ago or longer, and no turn of it is open;
 *  - every request it is or was on closed as done, with a DONE of its own on it since the last reopen that was not refused
 *    and that its own words leave no doubt about (doubtDones). A cancelled or
 *    rejected request, one the ledger clean-up or a person closed without its DONE, one it was moved off, and one the
 *    ledger no longer holds all leave the check on.
 *
 * What still holds the folder on the machine whatever is said here: another live clone that borrows from it, a process that
 * uses it, a change in the last 30 minutes, a request or check-in that waits for the session (machine/daemon.ts).
 */

/** The sentence of a worker's instructions (server/agents.ts DISK_HYGIENE) that tells it: a process whose prompt has it was told. */
export const TEMP_ERASED_RULE = 'Your temp folder is ERASED about 30 minutes after your DONE, unpushed work in it too';

/** How long a said DONE is passed on: a computer off for longer keeps the check for that folder, and the list stays short. */
export const SAID_DONE_MS = 7 * 24 * 60 * 60_000;

/** The time its instructions name: a worker that waited an hour for CI before its DONE has a folder untouched for as long already. */
export const ERASE_AFTER_MS = 30 * 60_000;

/** Whether `sid` is or ever was a worker of `w`. */
const everOn = (w: WorkItem, sid: string): boolean => w.sessionIds.includes(sid) || !!w.movedOff?.[sid];

/**
 * What a worker's ended turn leaves in SessionInfo.saidDone: its requests, when this turn (its markers were read from `began`
 * on) gave a DONE on one of them; undefined when it gave none, whatever an earlier turn said.
 */
export function saidDoneNow(sid: string, work: Iterable<WorkItem>, began: number): SessionInfo['saidDone'] {
  const on: string[] = [];
  let at: string | undefined;
  for (const w of work) {
    if (!everOn(w, sid)) continue;
    on.push(w.id);
    const d = doneOf(w)[sid];
    if (d && Date.parse(d.at) >= began && !(at && at > d.at)) at = d.at;
  }
  return at ? { at, on } : undefined;
}

/**
 * Marks the DONEs of `sid` that its report leaves in doubt, and returns the requests it changed: one the report calls still
 * open, however long ago its DONE was; one it gave only in a quote; and one from a report kept for a merge on green (`merged`),
 * written turns ago. The request may close on it all the same, but its temp folder keeps the check for unsaved work.
 */
export function doubtDones(sid: string, work: Iterable<WorkItem>, text: string, began: number, merged = false): WorkItem[] {
  const open = stillOpenIn(text);
  // A quote, in a list too, and a line that is only code, as when it repeats what it was asked to write.
  const own = text.split(/\r?\n/).filter((l) => !/^[\s*_`-]*>/.test(l) && !/^[\s*_-]*`[^`]*`[\s.*_]*$/.test(l)).join('\n');
  const plain = new Set([...doneIdsIn(own), ...legDoneIdsIn(own)].map((x) => x.toLowerCase()));
  const out: WorkItem[] = [];
  for (const w of work) {
    const d = everOn(w, sid) ? doneOf(w)[sid] : undefined;
    if (!d || d.doubt) continue;
    const now = Date.parse(d.at) >= began;
    if (!open.has(w.id.toLowerCase()) && !(now && (merged || !plain.has(w.id.toLowerCase())))) continue;
    d.doubt = true;
    out.push(w);
  }
  return out;
}

/** Whether the worker's temp folder goes with no check for unsaved work: told so, said DONE itself, and all its requests closed on that. */
export function mayErase(s: Pick<SessionInfo, 'id' | 'kind' | 'eraseTold' | 'saidDone' | 'turnOpenSince'> | undefined, work: { get(id: string): WorkItem | undefined }, now = Date.now()): boolean {
  if (!s || s.kind !== 'worker' || !s.eraseTold || !s.saidDone?.on.length || s.turnOpenSince) return false;
  const ago = now - Date.parse(s.saidDone.at);
  if (!(ago >= ERASE_AFTER_MS && ago < SAID_DONE_MS)) return false;
  return s.saidDone.on.every((id) => {
    const w = work.get(id);
    const d = w && doneOf(w)[s.id];
    return !!d && w.status === 'done' && !w.movedOff?.[s.id] && !d.refused && !d.doubt;
  });
}
