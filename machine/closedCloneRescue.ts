import fs from 'node:fs';
import path from 'node:path';
import { norm, unpushedWorkWhy, within } from '../server/cleanup.ts';
import { hasCleanSuffix, removeTree, renameAway } from '../server/renameAway.ts';
import type { MoveRescueCheckout } from '../server/moveRescue.ts';
import { clonesIn } from './moveRescue.ts';
import { type CloneMemo, allClones, lastUsed, structureWhy } from './pausedClones.ts';

/**
 * w10337: the git clones of workers whose requests all closed, kept with no age limit because a commit or stash in them is on no
 * remote (server/cleanup.ts unpushedWorkWhy). On m3 (2026-12-24) one such FFU checkout held 3.95 GB for twelve edited files and
 * one commit of a pull request long merged. This rule saves that work first, edits, untracked files, every local branch and
 * stash, to `rescue/move/closed-<session>-...` branches on the clone's own private GitHub repository, by the rescue a moved
 * worker gets (moveRescue.ts rescueCheckout), and removes the clone only once the push landed whole. A public repository's clone
 * stays: a push there cannot be taken back. Every OS.
 */
export type ClosedCloneMode = 'off' | 'warn' | 'on';
export const CLOSED_CLONE_DEFAULT: ClosedCloneMode = 'warn';
/** Unused this long, or this long while the disk is low, before it goes. */
export const CLOSED_CLONE_MS = 24 * 3600_000;
export const CLOSED_CLONE_LOW_MS = 6 * 3600_000;
const MIN_BYTES = 50e6;
/** A clone unchanged since it was judged is judged again after this long. */
const MEMO_MS = 6 * 3600_000;

/** daemon.json `closedCloneRescueMode`: "on" saves and removes, "warn" only logs, "off" does neither (the way back). A value it does not know is "warn". */
export function closedCloneMode(v: unknown): ClosedCloneMode {
  if (v === undefined) return CLOSED_CLONE_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function closedCloneModeLine(v: unknown): string {
  return `clean-up: closed workers' unpushed clones rule ${closedCloneMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json closedCloneRescueMode ${JSON.stringify(v)})`} (w10337)`;
}

/** Why a rescue does not prove that all of the checkout's work is on GitHub; undefined when it does. */
export function notSaved(r: MoveRescueCheckout): string | undefined {
  if (r.error) return r.error;
  if (r.othersError) return `its other branches could not be read (${r.othersError})`;
  if (r.othersLeftOut) return `${r.othersLeftOut} of its branches and stashes were too many to save`;
  if (r.othersEarlier) return 'some of its branches or stashes were left out';
  if (!r.head) return 'it has no commit';
  if (r.rescue) return r.rescue.pushed ? undefined : `the push failed (${r.rescue.error ?? 'no reason given'})`;
  return r.dirty || r.unpushed || r.others?.length ? 'nothing was saved' : undefined;
}

export interface ClosedClonesDeps {
  root: string;
  tempRoots: string[];
  /** The temp folders of workers whose requests all closed. */
  closed: string[];
  low: boolean;
  /** Whether that folder's worker is still closed: asked again right before the push and the delete. */
  still: (session: string) => boolean;
  /** The first running process that names a folder; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Bytes the folder's delete frees. */
  size: (dir: string) => Promise<number>;
  /** Whether its origin is a private GitHub repository; undefined when it cannot be told. */
  isPrivate: (dir: string) => Promise<boolean | undefined>;
  /** Saves the checkout to rescue branches (moveRescue.ts rescueCheckout with `save`). */
  rescue: (dir: string, session: string) => Promise<MoveRescueCheckout>;
  log: (line: string) => void;
  /** Save and remove; false only says what would go. */
  act: boolean;
  seen?: CloneMemo;
  now?: () => number;
  /** No clone is begun past this time: the next pass goes on. */
  until?: number;
  minBytes?: number;
}

/** One pass. Answers the clones removed (or, without `act`, that would be tried). Never throws. */
export async function sweepClosedClones(d: ClosedClonesDeps): Promise<{ dir: string; bytes: number }[]> {
  const done: { dir: string; bytes: number }[] = [];
  const now = d.now ?? Date.now;
  const late = () => d.until !== undefined && now() > d.until;
  const seen: CloneMemo = d.seen ?? new Map();
  for (const dir of seen.keys()) if (!fs.existsSync(path.join(dir, '.git'))) seen.delete(dir);
  const say = (dir: string, line: string) => {
    if (line && seen.get(dir)?.said !== line) d.log(line);
    seen.set(dir, { used: lastUsed(dir), at: now(), said: line });
  };
  let every: string[] | undefined;
  for (const session of d.closed) {
    if (late()) break;
    if (!/^ffa-[\w-]+$/i.test(path.basename(session)) || !d.tempRoots.some((t) => norm(path.dirname(session)) === norm(t)) || !within(session, d.root)) continue;
    if (!fs.lstatSync(session, { throwIfNoEntry: false })?.isDirectory() || !d.still(session)) continue;
    try {
      const clones = await clonesIn(session);
      for (const dir of clones) {
        if (late()) break;
        const used = lastUsed(dir);
        const memo = seen.get(dir);
        if (norm(dir) === norm(session) || hasCleanSuffix(dir) || now() - used < (d.low ? CLOSED_CLONE_LOW_MS : CLOSED_CLONE_MS)) continue;
        if (memo && memo.used === used && now() - memo.at < MEMO_MS) continue;
        // Without such work the closed worker's own rule takes it (installLeftovers.ts closedSession).
        const work = await unpushedWorkWhy(dir, 60_000);
        const bytes = work ? await d.size(dir) : 0;
        if (!work || bytes < (d.minBytes ?? MIN_BYTES)) {
          say(dir, '');
          continue;
        }
        const what = `a closed worker's clone ${dir} (${(bytes / 1e9).toFixed(2)} GB, ${work})`;
        const stays = (why: string) => say(dir, `${what} stays: ${why}`);
        if (!every) {
          every = [];
          for (const t of d.tempRoots) every.push(...(await allClones(t)));
        }
        const odd = structureWhy(dir, every) ?? (clones.some((c) => norm(c) !== norm(dir) && within(c, dir)) ? 'another clone is inside it' : undefined);
        if (odd) {
          stays(odd);
          continue;
        }
        if ((await d.isPrivate(dir)) !== true) {
          stays('its origin is not known to be a private GitHub repository, so its work cannot be pushed there');
          continue;
        }
        const busy = await d.user(session);
        if (busy) {
          stays(`a running process names its folder (${busy.slice(0, 160)})`);
          continue;
        }
        if (!d.act) {
          say(dir, `would save to a rescue branch and remove ${what}`);
          done.push({ dir, bytes });
          continue;
        }
        if (!d.still(session)) break;
        const r = await d.rescue(dir, session);
        const unsaved = notSaved(r);
        if (unsaved) {
          stays(`its work could not be saved: ${unsaved}`);
          continue;
        }
        // The push took a while: whatever was written since is not in it.
        const user = await d.user(session);
        const why = user ? `a running process names its folder (${user.slice(0, 160)})` : lastUsed(dir) !== used ? 'it was used while its work was saved' : d.still(session) ? undefined : 'its worker was resumed';
        if (why) {
          stays(why);
          continue;
        }
        const doomed = await renameAway(dir);
        if (doomed === dir) {
          stays('it could not be renamed');
          continue;
        }
        const refs = r.rescue ? [r.rescue.ref, ...(r.rescue.extra ?? []).map((x) => x.ref)].join(', ') : 'its remote, which has all of it';
        d.log(`removing ${what}; its work is on ${refs}`);
        await removeTree(doomed);
        done.push({ dir, bytes });
      }
    } catch (e) {
      d.log(`the closed worker's clones in ${session} could not be judged: ${(e as Error).message}`);
    }
  }
  return done;
}
