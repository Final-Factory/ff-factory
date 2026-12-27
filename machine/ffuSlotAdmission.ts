/**
 * w8726 (part of w8623, lothsahn: "figure out a plan to not run out of space"): `ffu-slot take` admits a hand-over by the disk
 * its build will need, not only by the 40 GB a NEW slot needs (FFU_NEW_SLOT_MIN_FREE_GB). A take of an existing slot whose
 * cargo target is empty, or was removed by the clean-up, costs the same cold build as a new slot and had no check: on m3 on
 * 2026-12-06 two or three cold builds started together and took the disk under its 10 GB critical line (17:18Z) before any
 * clean-up pass could act.
 *
 * Before a take hands a slot over (machine/ffuSlots.ts takeLocked), it works out what the hand-over is likely to write
 * (admissionNeedGB) and compares it with free disk, less what the other live holders' cold builds still have to write
 * (pendingGB), less the machine's warning line. When it does not fit, under mode "on" the daemon's ffu first clean-up step
 * (the released slots' targets, w6044/w8603) is asked first, and if it still does not fit the take answers as "no free slot"
 * does (exit 4, with the GB numbers), so `ffu-slot take --wait` queues it. A warm slot on the worker's own branch is never
 * refused, and a slot the worker already holds is never checked. Mode "on" is the default (w10363, lothsahn: "make it wait on every computer").
 * Mode "warn" refuses nothing: it writes one
 * line per hand-over in `ffu-sandboxes/take-sweep.log` ("would wait: needs N GB, M GB free"), and says the would-wait ones to
 * the taker. daemon.json `ffuTakeAdmissionMode`, `ops_worker machine_update ffu_take_admission`; docs/ffu-sandboxes.md.
 *
 * Nothing here deletes anything, and nothing here imports machine/ffuSlots.ts (which imports this).
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFresh } from '../server/fsLink.ts';
import { FFU_BUILD_MAX_GB, FFU_COLD_BUILD_GB } from '../shared/capacity.ts';
import { DISK_WARN_GB_DEFAULT } from '../shared/types.ts';

/**
 * What a cold ffu build writes into a fresh target, in GB. MEASURED ON M3 on 2026-12-06 (lothsahn's orchestrator's figures on
 * w8623: 11-14 GB into a fresh target; 28-32 GB into m3's three slot targets in 22-40 min): the top of that range. A GUESS on
 * every other machine (Windows and Linux targets differ in debug info and binary sizes); the warn lines are there to check it.
 */
export { FFU_COLD_BUILD_GB } from '../shared/capacity.ts';
/**
 * w10356: what a hand-over to another branch writes at least, in GB, however full the target is: cargo keeps the last branch's
 * units beside the new ones. MEASURED ON M5 on 2026-12-23, target sizes at the take and one to four hours later: slot1 9.7 to
 * 19.3 GB, slot4 11.2 to 20.7, slot2 9.6 to 17.3 (7.7 to 9.6 GB each). Until then a target of 14 GB or more needed nothing, and
 * a take at 19.5 GB free was logged "warm, nothing to check". A guess on every other machine, but no lower on Linux: a whole test
 * build in a slot there is 9.3 GB once ffu #3166 drops split-debuginfo (w10522; w6298's figure of 2026-11-27, not measured again). With the 15 GB warning line and
 * the cold build above, a machine at the 30 GB placement floor with no other build writing still admits any take.
 */
export const FFU_HANDOVER_GB = 10;
/**
 * What a target grows to over a long session, in GB: 20-24 measured on m3 the same day, a guess elsewhere. The most a take is
 * ever asked to have room for (measuredBuildGB); each line says it, so the switch can be judged.
 */
export const FFU_LONG_SESSION_GB = FFU_BUILD_MAX_GB;
/**
 * w10337: how much one hand-over's builds added to its slot's target, written when the slot is given back (ffuSlots.ts
 * releaseSlot). On m3 on 2026-12-24 one normal pull request (a commit build, the test sets, the window test, clippy) added 17.7
 * to 19 GB to a slot the take had let in for 10, and the disk went from 31.7 to 14 GB free in 12 minutes. On biscuit the
 * same work adds 0.2 to 9.2 GB. So each computer goes by its own slots instead of one number for all.
 */
export interface SlotGrowth {
  slot: string;
  gb: number;
  at: string;
}
/** The newest growths kept, for how long, and how many it takes before they count: from four on, the upper quartile is never the largest one, so one odd session does not set it. */
export const GROWTH_KEEP = 12;
export const GROWTH_KEEP_MS = 14 * 24 * 3_600_000;
export const GROWTH_MIN = 4;
/** Under this a holder built nothing to speak of, which says nothing about a build. */
export const GROWTH_BUILD_GB = 1;
/** The longest a release measures one target, outside the slots' lock; one cut off by it is not recorded. */
export const GROWTH_WALK_MS = 5_000;

export const growthNow = (list: SlotGrowth[] | undefined, now: number): SlotGrowth[] =>
  (list ?? []).filter((g) => g.gb >= GROWTH_BUILD_GB && now - (Date.parse(g.at) || 0) < GROWTH_KEEP_MS).slice(-GROWTH_KEEP);

/** What to give one more hand-over here by what this computer's builds added: their upper quartile, at most FFU_BUILD_MAX_GB. Undefined with too few. */
export function measuredBuildGB(list: SlotGrowth[] | undefined, now: number): number | undefined {
  const gbs = growthNow(list, now).map((g) => g.gb).sort((a, b) => a - b);
  return gbs.length < GROWTH_MIN ? undefined : Math.min(FFU_BUILD_MAX_GB, Math.ceil(gbs[Math.ceil(gbs.length * 0.75) - 1]));
}
/** The most a size walk counts to, in GB: over any target seen (33 GB on m3), so a large slot's builds are still measured. */
export const TARGET_WALK_STOP_GB = 80;
/**
 * A target under this many GB is cold ("far under a warm size"): its next build writes most of a cold build. A GUESS: a
 * quarter of the measured cold build, well under the 6.8 GB a workspace test build left (docs/ffu-sandboxes.md), and above
 * the 1 GB m3's slot1 held after the clean-up took its units (2026-12-06 21:09Z).
 */
export const FFU_WARM_TARGET_MIN_GB = 3.5;
/**
 * How long after its take a holder's cold build is counted as still writing. A GUESS from the same m3 measurement (three cold
 * builds wrote their 28-32 GB in 22-40 min), rounded up to an hour; past it a target still small is a holder that does not
 * build, and counts for nothing.
 */
export const FFU_COLD_PENDING_MS = 60 * 60_000;
/** A measured size is used again this long (takers in line look every 30 s; a build moves a target by GBs in minutes). */
export const ADMISSION_SIZE_FRESH_MS = 2 * 60_000;
/** The longest one target's size walk runs, under the slots' lock; a walk cut off answers what it counted ("at least"). */
export const ADMISSION_WALK_MS = 2_000;
/** The daemon runs the first clean-up step for takes at most this often (it is a walk of every slot). */
export const ADMISSION_CLEANUP_EVERY_MS = 5 * 60_000;
/** In every refusal and warn line: the daemon's `ffu/slot` handler and the CLI know a disk refusal by it. */
export const ADMISSION_TAG = 'w8726 admission';

export type AdmissionMode = 'off' | 'warn' | 'on';
export const ADMISSION_VAR = 'FF_FFU_TAKE_ADMISSION';
/** A mode as written (daemon.json, the env var, the file): on or off without regard to case, anything else warn. */
export const admissionModeText = (v: unknown): AdmissionMode => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
};
/** daemon.json `ffuTakeAdmissionMode`: on, warn or off; unset is on (w10363), and a value it does not know is warn, which refuses nothing. */
export const admissionModeOf = (cfg: { ffuTakeAdmissionMode?: unknown }): AdmissionMode => cfg.ffuTakeAdmissionMode === undefined ? 'on' : admissionModeText(cfg.ffuTakeAdmissionMode);
/**
 * The file the daemon writes at start with the mode daemon.json gives. An agent's environment is fixed when its host starts
 * and hosts outlive a daemon restart, so every take reads this first (as ffu-take-sweep.json, w8544): a flip back to warn or
 * off reaches a running agent.
 */
export const admissionFile = (root: string) => path.join(root, 'ffu-take-admission.json');
export function writeAdmissionFile(root: string, mode: AdmissionMode): void {
  writeFresh(admissionFile(root), `${JSON.stringify({ mode })}\n`, true);
}
export function liveAdmissionMode(root: string, env: NodeJS.ProcessEnv = process.env): AdmissionMode {
  try {
    return admissionModeText((JSON.parse(fs.readFileSync(admissionFile(root), 'utf8')) as { mode?: unknown }).mode);
  } catch {
    return admissionModeText(env[ADMISSION_VAR]);
  }
}
/** The daemon's start line, so a person sees the switch took. */
export function admissionModeLine(cfg: { ffuTakeAdmissionMode?: unknown }): string {
  const v = cfg.ffuTakeAdmissionMode;
  const mode = admissionModeOf(cfg);
  const said = v === undefined ? ' (the default)' : typeof v === 'string' && v.trim().toLowerCase() === mode ? ' (daemon.json ffuTakeAdmissionMode)' : ` (daemon.json ffuTakeAdmissionMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  const what = mode === 'on' ? 'a take waits when the disk cannot hold its cold build' : mode === 'warn' ? 'a take that would wait is only logged' : 'not checked';
  return `ffu slots' takes admitted by the disk their cold build needs: ${mode}${said}: ${what} (w8726)`;
}

/** A target's size as a walk found it: `whole` false when the walk was cut off (its time, or `stopGB` reached), so `gb` is "at least". */
export interface TargetSize {
  gb: number;
  whole: boolean;
}

/**
 * The size of a cargo target, by a walk that stops at `budgetMs` or once it has counted `stopGB` (far
 * past any target seen: until w10337 it stopped at 24 GB, and what builds still had to write to a larger one counted as nothing). Links and junctions are never followed. A folder that is not there is 0 GB, whole.
 * Never throws: what cannot be read counts for nothing.
 */
export function targetSizeGB(dir: string, o: { budgetMs?: number; stopGB?: number; now?: () => number } = {}): TargetSize {
  const now = o.now ?? Date.now;
  const until = now() + (o.budgetMs ?? ADMISSION_WALK_MS);
  const stop = (o.stopGB ?? TARGET_WALK_STOP_GB) * 1024 ** 3;
  let bytes = 0;
  let n = 0;
  // cargo hard-links its outputs (deps/ and the profile folder): each file is counted once, by its device and inode.
  const seen = new Set<string>();
  const todo = [dir];
  while (todo.length) {
    const d = todo.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) todo.push(p);
      else if (e.isFile()) {
        try {
          const st = fs.statSync(p, { bigint: true });
          const id = st.ino ? `${st.dev}:${st.ino}` : '';
          if (st.nlink > 1n && id) {
            if (seen.has(id)) continue;
            seen.add(id);
          }
          bytes += Number(st.size);
        } catch {
          // gone since the listing
        }
        if (bytes >= stop || (++n % 256 === 0 && now() > until)) return { gb: bytes / 1024 ** 3, whole: false };
      }
    }
    if (now() > until && todo.length) return { gb: bytes / 1024 ** 3, whole: false };
  }
  return { gb: bytes / 1024 ** 3, whole: true };
}

/**
 * What handing a slot over is likely to write, in GB: nothing for a warm target on the taker's own branch (never refused),
 * else what a cold build's target still lacks, and on another branch never under FFU_HANDOVER_GB (w10356), nor under what builds
 * on this computer measured (`measuredGB`, w10337). `steady` (w11648, the pool's steadyFfu): a warm target with a measured figure is
 * charged that figure in place of FFU_HANDOVER_GB, also when it is less (growths are measured on warm targets alone).
 */
export function admissionNeedGB(o: { targetGB: number; ownBranch: boolean; measuredGB?: number; steady?: boolean }): number {
  if (o.ownBranch && o.targetGB >= FFU_WARM_TARGET_MIN_GB) return 0;
  const measuredWarm = !!o.steady && o.measuredGB !== undefined && o.targetGB >= FFU_WARM_TARGET_MIN_GB;
  return Math.max(o.ownBranch || measuredWarm ? 0 : FFU_HANDOVER_GB, FFU_COLD_BUILD_GB - o.targetGB, o.measuredGB ?? 0);
}

/**
 * What another holder's build still has to write: only within FFU_COLD_PENDING_MS of its take, and only while it runs. With the
 * need its take was judged to have and the size its target had then (`fromGB`, both sizes whole walks), the need less what the
 * target grew since (w10356); else what a cold build's target still lacks, at most the need.
 */
export function pendingGB(o: { targetGB: number; takenMsAgo: number; live: boolean; needGB?: number; fromGB?: number }): number {
  if (!o.live || !(o.takenMsAgo >= 0) || o.takenMsAgo > FFU_COLD_PENDING_MS) return 0;
  if (o.needGB !== undefined && o.fromGB !== undefined) return Math.max(0, Math.min(o.needGB, o.needGB - (o.targetGB - o.fromGB)));
  // A take judged to need less (a warm slot of its own branch: 0) writes no more than that.
  return Math.max(0, Math.min(FFU_COLD_BUILD_GB - o.targetGB, o.needGB ?? Infinity));
}

export interface AdmissionInput {
  slot: string;
  /** The slot is new: no target yet. */
  fresh?: boolean;
  target: TargetSize;
  ownBranch: boolean;
  freeGB: number;
  /** Each other holder's cold build still writing: the slot and what it has left. */
  others: { slot: string; gb: number }[];
  /** The machine's warning line (cleanup-facts.json warnFreeGB, the pool's diskWarnGB); absent: DISK_WARN_GB_DEFAULT. */
  warnGB?: number;
  /** w10337: what builds on this computer measured (measuredBuildGB); absent: too few yet. */
  measuredGB?: number;
  /** w11648: the pool's steadyFfu (admissionNeedGB). */
  steady?: boolean;
}

export interface AdmissionVerdict {
  fits: boolean;
  needGB: number;
  /** Free disk less the others' pending builds and the warning line: what a hand-over may use. */
  roomGB: number;
  pendingGB: number;
  warnGB: number;
  /** w10337: it fits only because no other build is writing: what is free is under what builds here measured. */
  alone?: boolean;
  /** The numbers, for the log, the taker and the refusal. */
  text: string;
}

/** GB with one decimal (w8948): m3 logged "needs 14 GB ... 14 GB left for it" beside "would wait" when whole numbers hid a room of 13.5-14. */
const n1 = (v: number) => (Object.is(v, -0) ? 0 : v).toFixed(1);
/** Down (`up` false) or up to the tenth, so the need and the room printed always agree with the verdict: a refusal shows the room
 * rounded down and the need rounded up (room < need on the line too), a fit the other way round. The 1e-9 keeps 14 as 14.0. */
const tenth = (v: number, up: boolean) => n1((up ? Math.ceil(v * 10 - 1e-9) : Math.floor(v * 10 + 1e-9)) / 10);

export function judgeAdmission(i: AdmissionInput): AdmissionVerdict {
  const need = (measuredGB?: number) => (i.fresh ? Math.max(FFU_COLD_BUILD_GB, measuredGB ?? 0) : admissionNeedGB({ targetGB: i.target.gb, ownBranch: i.ownBranch, measuredGB, steady: i.steady }));
  const needGB = need(i.measuredGB);
  const pending = i.others.reduce((a, o) => a + o.gb, 0);
  const warnGB = i.warnGB !== undefined && i.warnGB >= 0 ? i.warnGB : DISK_WARN_GB_DEFAULT;
  const roomGB = i.freeGB - pending - warnGB;
  // w10337: with no other build writing, the rule for every computer lets a build in: a computer that cannot be cleaned up to its
  // measured figure would else refuse FFU work until that figure is a fortnight old, since a refused take measures nothing.
  const alone = pending <= 0 && needGB > roomGB + 1e-9 && need() <= roomGB + 1e-9;
  const fits = needGB <= 0 || needGB <= roomGB + 1e-9 || alone; // w8948: a tie exact in GB but not in floats fits
  const target = i.fresh ? 'a new slot, no target' : `target ${i.target.whole ? '' : 'at least '}${i.target.gb.toFixed(1)} GB${i.ownBranch ? ', its own branch' : ''}`;
  const others = i.others.length ? `${n1(pending)} GB the other holders' builds still have to write (${i.others.map((o) => `${o.slot} ${n1(o.gb)}`).join(', ')})` : 'no other build writing';
  const text = `needs ${tenth(needGB, !fits)} GB, ${tenth(i.freeGB, fits)} GB free (${i.fresh ? '' : `${i.slot}: `}${target}; ${others}; warning line ${n1(warnGB)} GB; ${tenth(roomGB, fits)} GB left for it; ${i.measuredGB ? `builds here added ${i.measuredGB} GB (measured${alone ? ', more than is left, but no other build is writing' : ''}); ` : ''}a cold build is ${FFU_COLD_BUILD_GB} GB, a hand-over to another branch ${FFU_HANDOVER_GB} GB or more and a long session ${FFU_LONG_SESSION_GB} GB, measured on m3 and, for the other branch, m5; a guess elsewhere)`;
  return { fits, needGB, roomGB, pendingGB: pending, warnGB, ...(alone ? { alone } : {}), text };
}

/** The line take-sweep.log gets for every hand-over judged (and the taker, when it would wait). */
export function admissionLine(mode: AdmissionMode, session: string, v: AdmissionVerdict, asked?: boolean): string {
  const verdict = v.needGB <= 0 ? 'warm, nothing to check' : v.fits ? 'fits' : mode === 'on' ? `waits${asked ? ' (after the first clean-up step)' : ''}` : 'would wait';
  return `ffu-slot ${ADMISSION_TAG} (${mode}): ${verdict}: ${v.text}${session ? ` for ${session}` : ''}`;
}
