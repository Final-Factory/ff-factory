/**
 * w6998: the move rescue, on the machine a request is moved off (lothsahn, 2026-11-29: "When FF Factory moves a request to
 * another machine ... the old worker's unpushed work is stranded"). On BEAST that day w6985's work sat uncommitted in ffu
 * slot4 with its exports and critic reports in F:\ffw\tmp\ffa-ccacdf98, and w6986's branch at 530929d0 was never pushed: the
 * new workers on lothdesktop could reach none of it and stopped for a hand rescue.
 *
 * For one session (the old worker) it finds every checkout of its own: the ffu slots it holds (or was freed from), its game
 * sandbox or light folder, and the git clones in its temp folder. For each it reads what is not on origin (uncommitted files,
 * commits on no remote branch). With `save` it then keeps that work where the new worker can fetch it, WITHOUT touching the
 * checkout: the uncommitted files go into a commit made through a separate index (the working tree, the index and HEAD stay
 * as they were), and the tip is pushed to `rescue/ffu-slot/<slot>-<session8>-<sha8>` (a slot) or
 * `rescue/move/<request>-<session8>-<sha8>` (anything else); a push that fails, or an origin not known to be private,
 * publishes a git bundle of it instead. Nothing is written in the checkout's git folder (the sixth review of PR #1673, S-2):
 * the snapshot's objects, the rescue ref and the bundle are in a bare repository in the daemon's scratch folder, which
 * borrows the checkout's objects, and every git call is pinned to the checkout's own git folder and work tree (S-1). The temp folder's own files (stills, clips, reports, exports, scripts; not the clones,
 * caches or Claude Code's own folder) are packed into one .tar.gz and published as an attachment. Without `save` (the "warn"
 * stage, MoveRescueMode) it only reads: nothing is committed, pushed or published.
 *
 * It never resets, deletes or switches anything, so the old worker, if it ever runs again, finds its checkout as it left it.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type OwnPush, ownRepo } from './ownPush.ts';
import { permanentRefusal } from './rescueRefusal.ts';
import type { MoveRescueCheckout, MoveRescueReport, MoveRescueTemp } from '../server/moveRescue.ts';
import { RESCUE_GIT_IDENTITY } from './ffuSlots.ts';
// The strict pin is w7089's shared helper (PR #1708), one copy for the move rescue, saveWork and the ffu slot rescue.
import { isLink, leadsElsewhere, pinCheckout, type Pinned } from '../server/checkoutPin.ts';
import { NO_GIT_REWRITES } from '../server/safeGit.ts';

export { leadsElsewhere };

export interface GitRan {
  code: number;
  out: string;
  err: string;
}

/** A checkout to read (and with `save`, keep): where it is and what the handover calls it. */
export interface RescueTarget {
  dir: string;
  /** "ffu slot4", "sandbox slot2", "light folder agent4", "temp clone ff-factory". */
  label: string;
  /** Set for an ffu slot: the rescue branch is then rescue/ffu-slot/<slot>-... as the slot's own rescue (w5885) names it. */
  slot?: string;
  /**
   * An ffu slot's: the shared bare clone its worktree belongs to (the sixth review of PR #1673, S-1). A checkout whose `.git`
   * is a file is read only when it is that clone's own worktrees/<id>, naming this checkout back.
   */
  commonDir?: string;
  /**
   * w5616 (lease stage 2): the object folders this checkout may borrow from (objects/info/alternates), when they are not the
   * game repo's (MoveRescueDeps objectStores): an ffu slot's clone borrows the shared ffu clone's (ffuSlots.ts slotStores).
   */
  stores?: string[];
  /**
   * w7160: a game sandbox's own checkout, whose repository earlier workers used too: when this worker was first placed in it
   * (unix seconds, the daemon's placement record). Its other branches and stashes then count only when they moved since
   * (surveyCheckout placedAt). Unset: every one counts.
   */
  placedAt?: number;
}

export interface MoveRescueDeps {
  session: string;
  /** The request the work belongs to, for the branch name and the commit message ("w6985"). */
  request: string;
  /** Commit, push and publish (the "on" stage); false only reads (the "warn" stage). */
  save: boolean;
  targets: RescueTarget[];
  /** The session's temp folder (ffa-<session>), when there is one. */
  tempDir?: string;
  /** A folder of the daemon's own where the bundle and the archive are written before they are published. */
  scratch: string;
  /** w11561: `scratch` is where runs can write, so the push is made from a repository in this folder, or not at all: no bundle. */
  own?: OwnPush;
  /** git in `cwd`, `env` added to the run's own (the alternate index, the push's token). */
  git: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitRan>;
  /** Publish a file as an attachment; answers its id (att_...). */
  publish: (file: string, name: string) => Promise<string>;
  /** Who a rescue commit is made as; default RESCUE_GIT_IDENTITY (a GitHub noreply address, w6803). */
  identity?: { name: string; email: string };
  /** The push's environment (its GitHub token). */
  pushEnv?: NodeJS.ProcessEnv;
  /**
   * The largest attachment the portal takes (config attachments.maxMB, sent with move_rescue; the w7016 review, H2): the temp
   * folder's archive is packed under it, and a bundle over it is not published. Unset: no cap but TEMP_LIMITS.
   */
  maxBytes?: number;
  now?: () => number;
  /**
   * The second review, L4: asked just before a checkout is saved, answers why it is not this worker's any more (another
   * worker took its sandbox or slot during the rescue), or undefined.
   */
  stillOurs?: (t: RescueTarget) => string | undefined;
  /** The second review, L3: past this time (epoch ms) nothing more is saved or published, so it ends inside the portal's wait. */
  deadline?: number;
  /**
   * Tests only: push to and list `origin` wherever it points, over any transport (their origins are folders). Unset, the
   * rescue talks only to an https GitHub URL, with git's local and ssh transports shut (the third review, H1; remoteFor).
   */
  localOrigin?: boolean;
  /**
   * The fifth review of PR #1673, L-D: whether `origin` (its https GitHub URL) is a private repository: true, false, or undefined
   * when GitHub did not say. Only a private one is pushed to; for any other the work goes only in the published bundle, since a
   * snapshot carries untracked files no secret scan has read and a push to a public repository cannot be taken back. Unset:
   * private only with `localOrigin` (tests).
   */
  originPrivate?: (url: string, timeoutMs: number) => Promise<boolean | undefined>;
  /**
   * The object folders a checkout may borrow from through objects/info/alternates: the machine's main clone's (a game
   * sandbox is a slot repo, machine/slotRepo.ts). Any other alternate is refused (the sixth review of PR #1673, S-1): through
   * it HEAD could name another repository's commits, and the bundle would carry them.
   */
  objectStores?: string[];
  /** w10337: the checkout is deleted after this, so its own rescue/* branches are saved like any other that origin lacks. */
  rescueBranches?: boolean;
  /**
   * A folder of the daemon's own where a bundle that could not be published is kept (over the portal's limit, or its publish
   * failed), since nothing is left in the checkout (S-2). Unset: it goes with the scratch folder.
   */
  keep?: string;
}

/** owner/repo of an https GitHub URL (remoteFor's form), or undefined. */
export function githubRepoOf(url: string): { owner: string; repo: string } | undefined {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?\/?$/.exec(url);
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

/** What the archive of a temp folder may hold (an attachment's size cap is the portal's; this keeps it well under). */
export const TEMP_LIMITS = { files: 2000, fileBytes: 200 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024 };

/**
 * Folders of a temp folder that are never packed: caches that rebuild, Claude Code's own task folders (claude-<uid>: its
 * transcripts and tool output, not the worker's work) and git clones, which are rescued as checkouts.
 */
const SKIP_DIRS = new Set(['node_modules', 'target', 'library', '.cache', '__pycache__', '.venv', 'venv', '.git', '.gradle', '.npm', 'obj', 'temp', 'logs-cache']);
/**
 * The name of the folder the rescue writes its index copies, bundles and archive in, and never packs. It is a folder of the
 * daemon's own (machine/daemon.ts), never the worker's temp folder (the third review, H2: a symlink planted there at the
 * archive's name made the daemon overwrite the file it pointed at).
 */
export const RESCUE_SCRATCH = '.ff-move-rescue';
/** Beside it, the bundles that could not be published (the sixth review of PR #1673, S-2), named in the handover. */
export const RESCUE_KEPT = '.ff-move-rescue-kept';

/**
 * How long a rescue saves and publishes for (the second review, L3): the portal waits five minutes for it at "on", and a
 * publish after that would find its call closed. A publish may run up to a minute past it.
 */
export const RESCUE_BUDGET_MS = 3.5 * 60_000;
/**
 * What this daemon's hello offers (machine/daemon.ts): `moveRescue`, it reads a worker's work before a move; `moveRescueSave`,
 * its "on" stage has the reviews' fixes (the second review, M2: the portal reads "on" as "warn" without it). Bump to a new
 * key when a later fix must again keep an older daemon from saving.
 */
export const MOVE_RESCUE_HELLO = { moveRescue: true, moveRescueSave: true } as const;

/**
 * The time limits of a rescue's git calls and publishes, from its deadline (the second review, L3): a read gets a minute, a
 * snapshot or a push up to five, and a publish up to two, each no longer than what is left (at least a second), a publish
 * a minute past it.
 */
export function rescueTimeouts(deadline: number, now: () => number = Date.now) {
  const left = () => Math.max(1000, deadline - now());
  return { git: (readOnly: boolean) => Math.min(readOnly ? 60_000 : 5 * 60_000, left()), publish: () => Math.min(120_000, left() + 60_000) };
}
const skipDir = (name: string) => SKIP_DIRS.has(name.toLowerCase()) || /^claude-/i.test(name) || name === RESCUE_SCRATCH;

/** A push with no token that works fails at once instead of waiting on a prompt nobody answers (the w7016 review, M3). */
export const NO_PROMPT: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };

const short = (s: string) => s.trim().replace(/\s+/g, ' ').slice(0, 300);

/**
 * How much of a folder one walk may visit (the w7016 review, M2): a temp folder holding player builds or recordings has
 * hundreds of thousands of entries, and the daemon answers nothing else while it lists them. Past either cap the walk stops
 * and says so (`stopped`).
 */
export const WALK_BUDGET = { entries: 50_000, ms: 20_000 };

/** A walk's budget, shared by its folders: `spend` answers false once it is used up. */
function budget(b: { entries: number; ms: number }) {
  const until = Date.now() + b.ms;
  let left = b.entries;
  const self = {
    stopped: false,
    spend(n: number): boolean {
      left -= n;
      if (left < 0 || Date.now() > until) self.stopped = true;
      return !self.stopped;
    },
  };
  return self;
}

async function listDir(dir: string): Promise<fs.Dirent[] | undefined> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/** The git clones in a folder (it, or a folder in it holding .git, at most `depth` levels down); none inside another clone. */
export async function clonesIn(tempDir: string, depth = 3, b = WALK_BUDGET): Promise<string[]> {
  const out: string[] = [];
  const left = budget(b);
  const walk = async (dir: string, d: number) => {
    const names = await listDir(dir);
    if (!names || !left.spend(names.length)) return;
    if (names.some((n) => n.name === '.git')) {
      out.push(dir);
      return;
    }
    if (d >= depth) return;
    for (const n of names) if (n.isDirectory() && !n.isSymbolicLink() && !skipDir(n.name)) await walk(path.join(dir, n.name), d + 1);
  };
  await walk(tempDir, 0);
  return out.sort();
}

/**
 * The files of a temp folder worth handing on: everything outside its clones and SKIP_DIRS, newest first, within TEMP_LIMITS.
 * `stopped`: the walk ran out of its WALK_BUDGET, so some files were never looked at.
 */
export async function tempFiles(tempDir: string, limits = TEMP_LIMITS, b = WALK_BUDGET): Promise<{ files: TempFile[]; skipped: number; stopped: boolean }> {
  const all: TempFile[] = [];
  let skipped = 0;
  const left = budget(b);
  const walk = async (dir: string, rel: string) => {
    const names = await listDir(dir);
    if (!names || !left.spend(names.length)) return;
    if (rel && names.some((n) => n.name === '.git')) return;
    for (const n of names) {
      if (left.stopped) return;
      const p = path.join(dir, n.name);
      const r = rel ? `${rel}/${n.name}` : n.name;
      if (n.isSymbolicLink()) continue;
      if (n.isDirectory()) {
        if (!skipDir(n.name)) await walk(p, r);
        continue;
      }
      if (!n.isFile()) continue;
      try {
        // bigint: an NTFS file id is past 2^53, and a number loses its last digits (the fourth review, L-A). A file with a
        // second hard link may be one from outside the folder, linked in (server/agentNode.ts treats those as a threat).
        const st = await fs.promises.lstat(p, { bigint: true });
        if (!st.isFile() || st.nlink > 1n || st.size > BigInt(limits.fileBytes)) skipped++;
        else all.push({ rel: r, bytes: Number(st.size), mtime: Number(st.mtimeMs), dev: st.dev, ino: st.ino });
      } catch {
        skipped++;
      }
    }
  };
  await walk(tempDir, '');
  all.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
  const files: typeof all = [];
  let total = 0;
  for (const f of all) {
    if (files.length >= limits.files || total + f.bytes > limits.totalBytes) {
      skipped++;
      continue;
    }
    files.push(f);
    total += f.bytes;
  }
  return { files, skipped, stopped: left.stopped };
}

/** A file of a temp folder to pack: `dev` and `ino` are the file the walk saw (the third review, M1; packTar). */
export interface TempFile {
  rel: string;
  bytes: number;
  mtime: number;
  dev?: bigint;
  ino?: bigint;
}

/**
 * Open `rel` under `root` for reading only if it is still the file the walk saw (the third review, M1: a folder swapped for a
 * symlink between the walk and the pack pulled the daemon's own files into the archive). The last part is opened without
 * following a link (O_NOFOLLOW; Windows has none, and a worker there seldom may make a symlink, but a junction it may), its
 * real path must still be under the root's, and the open file must be the one the walk recorded (device and inode).
 */
async function openWalked(root: string, f: Pick<TempFile, 'rel' | 'dev' | 'ino'>): Promise<fs.promises.FileHandle | undefined> {
  const p = path.join(root, ...f.rel.split('/'));
  const realRoot = await fs.promises.realpath(root);
  const real = await fs.promises.realpath(p);
  if (!real.startsWith(realRoot + path.sep)) return undefined;
  const fh = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat({ bigint: true });
    const same = st.isFile() && st.nlink === 1n && (f.ino === undefined || !f.ino || (st.ino === f.ino && st.dev === f.dev));
    // Again after the open: a folder swapped back in between the realpath and the open leaves this path elsewhere.
    if (same && (await fs.promises.realpath(p)) === real) return fh;
  } catch {
    // Not the file the walk saw.
  }
  await fh.close();
  return undefined;
}

/** A ustar header for `name` (split into prefix and name past 100 bytes; a longer path throws). */
function tarHeader(name: string, size: number, mtime: number, mode = 0o644): Buffer {
  const h = Buffer.alloc(512, 0);
  let base = name;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', name.length - 1);
    for (let i = cut; i > 0; i = name.lastIndexOf('/', i - 1)) {
      if (Buffer.byteLength(name.slice(0, i)) <= 155 && Buffer.byteLength(name.slice(i + 1)) <= 100) {
        prefix = name.slice(0, i);
        base = name.slice(i + 1);
        break;
      }
    }
    if (!prefix) throw new Error(`path too long for the archive: ${name}`);
  }
  const put = (s: string, off: number, len: number) => h.write(s, off, len, 'utf8');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(base, 0, 100);
  put(oct(mode & 0o777, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  put('        ', 148, 8);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

/**
 * Pack `files` (relative to `dir`) into a gzipped ustar archive at `out`, which tar reads on Windows, macOS and Linux. Answers
 * what went in: a file it could not read, or whose path is too long for ustar, is left out (the w7016 review, L1).
 */
export async function packTar(dir: string, files: Pick<TempFile, 'rel' | 'dev' | 'ino'>[], out: string): Promise<{ packed: number; bytes: number }> {
  let packed = 0;
  let bytes = 0;
  async function* entries() {
    for (const f of files) {
      let data: Buffer;
      let st: fs.Stats;
      try {
        const fh = await openWalked(dir, f);
        if (!fh) continue;
        try {
          st = await fh.stat();
          data = await fh.readFile();
        } finally {
          await fh.close();
        }
      } catch {
        continue;
      }
      let head: Buffer;
      try {
        head = tarHeader(f.rel, data.length, st.mtimeMs, process.platform === 'win32' ? 0o644 : st.mode);
      } catch {
        continue;
      }
      packed++;
      bytes += data.length;
      yield head;
      yield data;
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) yield Buffer.alloc(pad, 0);
    }
    yield Buffer.alloc(1024, 0);
  }
  // A new file, never one already there (the third review, H2): `wx` fails on a symlink or a file at `out`.
  fs.rmSync(out, { force: true });
  await pipeline(Readable.from(entries()), zlib.createGzip(), fs.createWriteStream(out, { flags: 'wx' }));
  return { packed, bytes };
}

/**
 * The environment of every git call that only reads (the w7016 review, M1): GIT_OPTIONAL_LOCKS=0 keeps `git status` from
 * refreshing and rewriting the checkout's .git/index (and taking index.lock in a worker's live checkout).
 */
export const READ_ONLY_GIT: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: '0', ...NO_GIT_REWRITES };

/**
 * The eighth review of PR #1673, M-2: at most this many other branch tips and stashes of a checkout are rescued; the rest are
 * counted (othersLeftOut) and named in the handover as left behind.
 */
export const MAX_OTHER_TIPS = 40;

/** A branch tip other than HEAD's, or a stash, that origin lacks (the eighth review of PR #1673, M-2). */
export interface OtherTip {
  /** "branch side", "stash@{0}". */
  name: string;
  sha: string;
}

/**
 * The tips of a checkout besides HEAD that hold work origin lacks: each local branch whose tip is on no branch of origin's
 * (refs/remotes/origin/*), and each stash (refs/stash and its reflog). The eighth review of PR #1673, M-2: a commit on a
 * branch the worker had switched away from, or a stash, was not rescued, and the handover said "nothing unpushed".
 */
/** A reflog entry's own time from its `%gd` under --date=unix ("HEAD@{1764400000}"), not its commit's. */
const entryTime = (gd: string | undefined): number | undefined => {
  const m = /@\{(\d+)\}$/.exec(gd?.trim() ?? '');
  return m ? Number(m[1]) : undefined;
};

/** The newest reflog entry's time of `ref` (seconds), or undefined when it has no reflog. */
async function refTouched(git: MoveRescueDeps['git'], dir: string, ref: string): Promise<number | undefined> {
  const r = await git(['log', '-g', '-1', '--date=unix', '--format=%gd', ref, '--'], dir, READ_ONLY_GIT);
  return r.code === 0 ? entryTime(r.out) : undefined;
}

async function otherTips(git: MoveRescueDeps['git'], dir: string, head: string, branch: string | undefined, since?: number, rescueBranches = false): Promise<{ tips: OtherTip[]; leftOut: number; earlier: number; partial?: string } | { error: string }> {
  const fe = await git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'], dir, READ_ONLY_GIT);
  if (fe.code !== 0) return { error: `not read: git for-each-ref: ${short(fe.err) || `exit ${fe.code}`}` };
  const heads = fe.out
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p): p is [string, string] => p.length === 2 && /^[0-9a-f]{40,64}$/.test(p[0]!) && p[1]!.startsWith('refs/heads/'))
    // A rescue/* branch is a rescue already (w5885's, or this one's): it is named by its own report, not rescued again.
    .filter(([sha, ref]) => sha !== head && ref !== `refs/heads/${branch ?? ''}` && (rescueBranches || !ref.startsWith('refs/heads/rescue/')));
  const all: OtherTip[] = [];
  let earlier = 0;
  if (heads.length) {
    // One call for every branch: a tip origin has is not listed, and a tip it lacks always is (it is reachable from itself).
    const rl = await git(['rev-list', '--branches', '--not', '--remotes=origin'], dir, READ_ONLY_GIT);
    if (rl.code !== 0) return { error: `not read: git rev-list --branches: ${short(rl.err) || `exit ${rl.code}`}` };
    const lacking = new Set(rl.out.split('\n').map((l) => l.trim()));
    for (const [sha, ref] of heads) {
      if (!lacking.has(sha)) continue;
      // w7160: in a game sandbox, a branch nobody moved since this worker was placed is an earlier worker's (a slot repo
      // keeps every branch it was switched through), so it is counted, not saved under this worker's request. The w7163
      // review, P3: one with no reflog to say when counts as this worker's (the rule errs toward saving).
      if (since !== undefined && ((await refTouched(git, dir, ref)) ?? Infinity) < since) {
        earlier++;
        continue;
      }
      all.push({ name: `branch ${ref.slice('refs/heads/'.length)}`, sha });
    }
  }
  // w10337: for-each-ref ends well with nothing when there is no stash; rev-parse's exit 1 also stood for a call that timed out.
  const has = await git(['for-each-ref', '--format=%(objectname)', 'refs/stash'], dir, READ_ONLY_GIT);
  let partial = has.code === 0 ? undefined : `not read: git for-each-ref refs/stash: ${short(has.err) || `exit ${has.code}`}`;
  if (has.code === 0 && has.out.trim()) {
    const st = await git(['log', '-g', '--date=unix', '--format=%H %gd', 'refs/stash', '--'], dir, READ_ONLY_GIT);
    const entries = st.code === 0 ? st.out.split('\n').map((l) => l.trim().split(' ')).filter((p) => /^[0-9a-f]{40,64}$/.test(p[0] ?? '')) : [];
    if (st.code !== 0) partial = `its older stashes were not read: git log -g refs/stash: ${short(st.err) || `exit ${st.code}`}`;
    // The newest one is known without its reflog.
    if (!entries.length) entries.push([has.out.trim()]);
    entries.forEach(([sha, gd], i) => {
      // w7160: a stash made before this worker was placed is an earlier worker's (one with no entry time counts).
      if (since !== undefined && (entryTime(gd) ?? Infinity) < since) earlier++;
      else all.push({ name: `stash@{${i}}`, sha: sha! });
    });
  }
  return { tips: all.slice(0, MAX_OTHER_TIPS), leftOut: Math.max(0, all.length - MAX_OTHER_TIPS), earlier, ...(partial ? { partial } : {}) };
}

/**
 * What is not on origin in one checkout: its branch and tip, uncommitted files, commits on no branch of origin's (the eighth
 * review of PR #1673, L-2: of origin's, where the new worker fetches, not of any remote's), and its other branches and
 * stashes that origin lacks (M-2).
 */
export async function surveyCheckout(git: MoveRescueDeps['git'], dir: string, opts: { others?: boolean; placedAt?: number; rescueBranches?: boolean } = {}): Promise<{ branch?: string; head?: string; dirty: number; unpushed: number; others?: OtherTip[]; othersLeftOut?: number; othersEarlier?: number; othersError?: string; error?: string }> {
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], dir, READ_ONLY_GIT);
  if (head.code !== 0) return { dirty: 0, unpushed: 0, error: short(head.err) || 'no commit checked out' };
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir, READ_ONLY_GIT)).out.trim() || undefined;
  const at = { ...(branch ? { branch } : {}), head: head.out.trim() };
  // The seventh review of PR #1673, L-3: a status or rev-list the fence refused (or that failed) is the checkout's error,
  // not "nothing to rescue", so the handover says it was not read.
  const st = await git(['status', '--porcelain', '--untracked-files=normal'], dir, READ_ONLY_GIT);
  if (st.code !== 0) return { ...at, dirty: 0, unpushed: 0, error: `not read: git status: ${short(st.err) || `exit ${st.code}`}` };
  const dirty = st.out.split('\n').filter((l) => l.trim()).length;
  const rl = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], dir, READ_ONLY_GIT);
  if (rl.code !== 0) return { ...at, dirty, unpushed: 0, error: `not read: git rev-list: ${short(rl.err) || `exit ${rl.code}`}` };
  const unpushed = Number(rl.out.trim()) || 0;
  // The ninth review of PR #1673, H-1: only a checkout with a repository of its own has other branches and stashes that are
  // its worker's. An ffu slot's refs/heads and refs/stash are every worker's who held it (w5616: a clone of its own that
  // slot after slot reuses; a worktree of the shared bare clone before, whose refs were every slot's): its work is its HEAD
  // and its files.
  if (opts.others === false) return { ...at, dirty, unpushed };
  // w7160 (Low 1): a game sandbox's repository is reused worker after worker, so there only what moved since this worker
  // was placed counts as its own. The anchor is the daemon's placement record alone. The w7163 review (P2): not the switch
  // onto the branch HEAD is on now, which left a worker's own stash from before its second switch_branch out. The w7172
  // review (P2): no reflog switch at all, since an earlier worker's switch onto the branch HEAD still stands on reached
  // back weeks and claimed that worker's stashes. With no placement record, nothing tells them apart and all count.
  const since = opts.placedAt;
  const o = await otherTips(git, dir, at.head, branch, since, opts.rescueBranches);
  // w7160 (Low 3): a failed read of the other branches is noted for them only; HEAD's own work is still saved.
  if ('error' in o) return { ...at, dirty, unpushed, othersError: o.error };
  return { ...at, dirty, unpushed, ...(o.tips.length ? { others: o.tips } : {}), ...(o.leftOut ? { othersLeftOut: o.leftOut } : {}), ...(o.earlier ? { othersEarlier: o.earlier } : {}), ...(o.partial ? { othersError: o.partial } : {}) };
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

/**
 * Commit the checkout's uncommitted files through a separate index (GIT_INDEX_FILE in `scratch`), so its working tree, index
 * and HEAD stay as they were: a copy of its index (else read-tree HEAD), add -A (which keeps .gitignore), write-tree,
 * commit-tree on HEAD. The copy keeps the index's stat cache (the w7016 review, M4): from read-tree alone `add -A` hashes
 * every tracked file again and runs the LFS filter on each, minutes in a game sandbox. A staged
 * version that was edited again is not kept, only the file as it is.
 */
async function snapshotCommit(d: MoveRescueDeps, dir: string, pin: Pinned, objects: NodeJS.ProcessEnv, label: string, branch: string | undefined): Promise<string> {
  const idx = path.join(d.scratch, `index-${safeName(d.session.slice(0, 8))}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  // The new blobs and the commit go in the scratch repository's objects (S-2), the checkout's read through its alternates.
  const env = { ...NO_GIT_REWRITES, ...objects, GIT_INDEX_FILE: idx };
  const must = async (args: string[], what: string, e: NodeJS.ProcessEnv = env) => {
    const r = await d.git(args, dir, { ...e, ...pin.env });
    if (r.code !== 0) throw new Error(`${what}: ${short(r.err) || `exit ${r.code}`}`);
    return r.out.trim();
  };
  try {
    // The index is the pinned git folder's own, never one it links to (S-1): a linked one is not copied, and read-tree
    // starts the index from HEAD instead.
    const real = path.join(pin.gitDir, 'index');
    let seeded = false;
    try {
      const st = fs.lstatSync(real);
      if (!isLink(real) && st.isFile()) {
        fs.copyFileSync(real, idx, fs.constants.COPYFILE_EXCL);
        // git hashes again a file whose mtime is not older than the index's (racily clean). The copy is new, so a file written
        // at the same size in the same tick as the last index write looked unchanged and the snapshot dropped it (measured:
        // the oversized-bundle test, 1 in 4). The copy gets a second before the original's mtime: only more is hashed.
        fs.utimesSync(idx, st.atime, new Date(st.mtimeMs - 1000));
        seeded = true;
      }
    } catch {
      seeded = false;
    }
    if (!seeded) await must(['read-tree', 'HEAD'], 'git read-tree');
    // --sparse: without it git refuses a new file in a clone whose files the clean-up took out (pausedClones.ts, w10337).
    await must(['add', '-A', '--sparse'], 'git add');
    const tree = await must(['write-tree'], 'git write-tree');
    // A file whose stat changed but whose content did not counts as dirty in the survey, which runs no LFS filter.
    if (tree === (await must(['rev-parse', 'HEAD^{tree}'], 'git rev-parse'))) return await must(['rev-parse', 'HEAD'], 'git rev-parse');
    const id = d.identity ?? RESCUE_GIT_IDENTITY;
    const msg = `WIP: what ${d.session} left uncommitted in ${label}${branch ? ` on ${branch}` : ''}, saved by FF Factory before ${d.request} moved (w6998)\n\nIts checkout was not changed: this commit was made beside it. Check it out, or cherry-pick it, to go on.`;
    return await must(['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`, 'commit-tree', tree, '-p', 'HEAD', '-m', msg], 'git commit-tree', { ...env, GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email });
  } finally {
    fs.rmSync(idx, { force: true });
    fs.rmSync(`${idx}.lock`, { force: true });
  }
}

/**
 * At most this many stale remote-tracking refs, and this many characters of them, are named one by one in a bundle's base
 * (the second review, M1; the third review, L2: 200 long branch names alone could pass Windows' 32,767 again).
 */
export const BUNDLE_MAX_EXCLUDES = 200;
export const BUNDLE_MAX_EXCLUDE_CHARS = 8000;

/**
 * The third review, H1: options on every git call that talks to a remote. The fence allows git's file and ssh transports, and
 * a local one runs git-receive-pack in the repository named, with that repository's own hooks (git strips the fence's config
 * from its environment): a worker that pointed `origin` or its pushurl at a bare repository of its own ran a pre-receive
 * hook with the token. Only https stays open.
 */
export const REMOTE_GUARD = ['-c', 'protocol.file.allow=never', '-c', 'protocol.ssh.allow=never', '-c', 'protocol.http.allow=never', '-c', 'protocol.git.allow=never', '-c', 'protocol.ext.allow=never'];

/**
 * Where the rescue pushes and lists: `origin`'s push URL, which must be https on github.com, given as the URL itself, so no
 * `remote.origin.*` setting (pushurl, receivepack, vcs) of the worker's applies to the push (the third review, H1). With
 * `localOrigin` (tests), `origin` as it is. Answers `{ error }` for any other origin, and the work then goes in a bundle.
 *
 * The fourth review, M-A: git reads `remote.<name>.*` for a remote whose name is the URL itself, so a checkout that sets
 * `remote.https://github.com/....pushurl` sent the push elsewhere while `get-url` still named github.com. A checkout whose own
 * config names any remote by a URL is not pushed to. (Its proxy and TLS keys are the fence's: server/safeGit.ts isNetRedirect.)
 */
export async function remoteFor(d: MoveRescueDeps, dir: string): Promise<{ url: string; args: string[] } | { error: string }> {
  const r = await d.git(['remote', 'get-url', '--push', 'origin'], dir, READ_ONLY_GIT);
  const url = r.out.trim();
  if (r.code !== 0 || !url) return { error: `not pushed: the checkout has no origin (${short(r.err) || `exit ${r.code}`})` };
  // Tests push by the URL too, as production does (the seventh review), as a file:// URL: from the scratch repository, which
  // has no remotes, git-lfs finds no LFS endpoint for a bare path ("missing protocol", measured).
  if (d.localOrigin) return { url: /^[a-z][a-z0-9+.-]+:\/\//i.test(url) ? url : pathToFileURL(path.resolve(dir, url)).href, args: [] };
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?\/?$/.test(url)) return { error: `not pushed: its origin is ${short(url).slice(0, 120)}, not GitHub over https` };
  const named = await d.git(['config', '--show-scope', '-z', '--get-regexp', '^remote\\.'], dir, READ_ONLY_GIT);
  if (named.code !== 0 && named.code !== 1) return { error: `not pushed: its remotes could not be read (${short(named.err) || `exit ${named.code}`})` };
  const parts = named.out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i + 1]!.split('\n')[0]!;
    const name = key.slice('remote.'.length, key.lastIndexOf('.'));
    if (!['system', 'global', 'command'].includes(parts[i]!) && /[:/\\]/.test(name)) return { error: `not pushed: its config sets ${short(key).slice(0, 160)}, a remote named by a URL, which a push by URL would use` };
  }
  return { url, args: REMOTE_GUARD };
}

/**
 * What a bundle of `ref` leaves out (the w7016 review, L3): the commits origin still has, so the heir's clone of origin has
 * every prerequisite. That is this clone's refs/remotes/origin/*, less each one whose tip `git ls-remote origin` no longer
 * lists (a branch deleted or moved on origin) or that is `ref`'s own tip (an empty bundle, which git refuses). The base is
 * `--not --exclude=<stale>... --remotes=origin`, so its command line grows with the stale refs only, never with origin's
 * branches (the second review, M1: 1639 shas came to about 67,000 characters, past Windows' 32,767), and it costs two git
 * calls. With origin out of reach, or too many stale refs: its default branch (origin/HEAD), else a whole bundle.
 */
export async function bundleBase(d: MoveRescueDeps, dir: string, ref: string | string[], env: NodeJS.ProcessEnv, ls?: (remote: { url: string; args: string[] }) => Promise<GitRan>): Promise<string[]> {
  // The ninth review of PR #1673, M-2: every tip of the bundle, not only HEAD's.
  const tips = new Set<string>();
  for (const r of Array.isArray(ref) ? ref : [ref]) tips.add((await d.git(['rev-parse', r], dir, READ_ONLY_GIT)).out.trim());
  const remote = await remoteFor(d, dir);
  // The eighth review of PR #1673, L-3: with `ls` (the rescue's), the token-bearing listing runs in the scratch repository,
  // as the push does, so no config of the checkout's (written between remoteFor's scan and the call) applies to it.
  const listed = 'url' in remote ? await (ls ? ls(remote) : d.git([...remote.args, 'ls-remote', '--heads', remote.url], dir, env)) : { code: 1, out: '', err: '' };
  if (listed.code === 0) {
    const live = new Set(listed.out.split('\n').map((l) => l.split('\t')[0]!.trim()).filter((s) => /^[0-9a-f]{40,64}$/.test(s)));
    const fe = await d.git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/remotes/origin'], dir, READ_ONLY_GIT);
    const mine = fe.code === 0 ? fe.out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => ({ sha: l.slice(0, l.indexOf(' ')), name: l.slice(l.indexOf(' ') + 1) })) : [];
    const out = mine.filter((r) => !live.has(r.sha) || tips.has(r.sha));
    const chars = out.reduce((n, r) => n + r.name.length + 11, 0);
    if (out.length < mine.length && out.length <= BUNDLE_MAX_EXCLUDES && chars <= BUNDLE_MAX_EXCLUDE_CHARS) return ['--not', ...out.map((r) => `--exclude=${r.name}`), '--remotes=origin'];
  }
  const head = await d.git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD'], dir, READ_ONLY_GIT);
  const h = head.code === 0 ? head.out.trim() : '';
  return h && !tips.has(h) ? ['--not', h] : [];
}

/**
 * The fifth review of PR #1673, L-D: `remote` only when origin is a private repository, else why not. A rescue commit holds
 * what the worker never committed (untracked scratch, a pasted log, perhaps a token) and skipped the prepush secret scan, and
 * ff-factory's origin is public: a push there is published for good. The bundle that goes instead is a portal attachment, which
 * only the portal's people and agents read, so the work still reaches the next worker. Safer than leaving only the untracked
 * files out: a token pasted into a tracked file is the same leak, and a public origin gets nothing it was not given by a person.
 */
async function privateOnly(d: MoveRescueDeps, remote: { url: string; args: string[] }): Promise<{ url: string; args: string[] } | { error: string }> {
  let priv: boolean | undefined;
  // The sixth review, S-3: the lookup ends with the rescue's time, at most 15 seconds.
  const ms = Math.min(15_000, d.deadline ? d.deadline - Date.now() : 15_000);
  try {
    priv = !d.originPrivate ? d.localOrigin === true : ms >= 1000 ? await d.originPrivate(remote.url, ms) : undefined;
  } catch {
    priv = undefined;
  }
  if (priv === true) return remote;
  return { error: `not pushed: its origin ${short(remote.url).slice(0, 120)} is ${priv === false ? 'a public repository' : 'not known to be private (GitHub did not say)'}, and a rescue commit holds files no secret scan has read, so the work goes only in a private bundle` };
}

/**
 * A bare repository of the daemon's own in the scratch folder (the sixth review of PR #1673, S-2) that borrows the checkout's
 * objects: the snapshot's objects are written there, and the rescue ref and the bundle are made there, so nothing is written
 * in the checkout's git folder, where a worker's planted link (a junction at .git/logs/refs/heads/rescue) had git write a
 * reflog in a folder of the worker's choosing.
 */
async function scratchRepo(d: MoveRescueDeps, pin: Pinned): Promise<string> {
  const repo = path.join(d.scratch, `repo-${safeName(d.session.slice(0, 8))}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.git`);
  const r = await d.git(['init', '--bare', '-q', repo], d.scratch);
  if (r.code !== 0) throw new Error(`git init: ${short(r.err) || `exit ${r.code}`}`);
  if (fs.existsSync(path.join(repo, 'reftable')) || !fs.existsSync(path.join(repo, 'refs'))) throw new Error('git init made a repository without loose refs, which the rescue writes');
  fs.mkdirSync(path.join(repo, 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'objects', 'info', 'alternates'), `${path.join(pin.commonDir, 'objects').replace(/\\/g, '/')}\n`, { flag: 'wx' });
  return repo;
}

/**
 * Config on every rescue call in a checkout (the seventh review of PR #1673, M-1 and L-1). git-lfs's clean filter stores each
 * file it reads in the repository's LFS folder (.git/lfs, or a repo-set lfs.storage anywhere), following any link there, and
 * `git status` runs it on every file whose stat changed (measured); core.splitIndex has `add` write sharedindex.* in the git
 * folder. The reads (no `lfs`) run no LFS filter at all, so nothing is written at "warn" either; the snapshot and the push
 * keep git-lfs's objects in `lfs`, the scratch repository's own folder (command scope outranks the repository's config).
 */
export function pinnedConfig(lfs?: string): string[] {
  return ['-c', 'core.splitIndex=false', ...(lfs ? ['-c', `lfs.storage=${lfs}`] : ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.required=false'])];
}

/**
 * M-1: with lfs.storage in the scratch repository, git-lfs's pre-push finds only the objects the snapshot made there and
 * refuses the push for the rest ("missing", measured). So the LFS objects of the commits origin lacks are copied there from
 * the checkout's own LFS folder and the main clone's, read only, each kept only when its content hashes to its name.
 */
async function seedLfs(d: MoveRescueDeps, git: MoveRescueDeps['git'], dir: string, shas: string[], lfs: string, sources: string[], env: NodeJS.ProcessEnv): Promise<void> {
  // Of origin's branches (the eighth review, L-2), for every tip the rescue saves (M-2).
  const room = { left: Infinity };
  if (d.own) {
    const disk = await fs.promises.statfs(d.own.dir);
    room.left = Math.min(LFS_TOTAL_MAX, (disk.bavail * disk.bsize) / 2);
  }
  const log = await git(['log', '--format=', '--raw', '--no-abbrev', '--no-renames', '-m', ...shas, '--not', '--remotes=origin', '--', ':(attr:filter=lfs)'], dir, { ...READ_ONLY_GIT, ...env });
  if (log.code !== 0) return;
  const blobs = [...new Set([...log.out.matchAll(/^:\d+ \d+ [0-9a-f]+ ([0-9a-f]{40,64}) [AMT]/gm)].map((m) => m[1]!).filter((b) => !/^0+$/.test(b)))];
  for (let i = 0; i < blobs.length; i += 100) {
    if (d.deadline && Date.now() > d.deadline) return;
    const show = await git(['show', '--no-textconv', ...blobs.slice(i, i + 100)], dir, { ...READ_ONLY_GIT, ...env });
    if (show.code !== 0) continue;
    for (const [, oid] of show.out.matchAll(/^oid sha256:([0-9a-f]{64})$/gm)) {
      const rel = path.join(oid!.slice(0, 2), oid!.slice(2, 4), oid!);
      const to = path.join(lfs, 'objects', rel);
      if (fs.existsSync(to)) continue;
      for (const src of sources) {
        const from = path.join(src, rel);
        if (!fs.existsSync(from)) continue;
        if (d.deadline && Date.now() > d.deadline) return;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        if (await copyChecked(from, to, oid!, room, d.own && d.deadline)) break;
      }
    }
  }
}

/** The largest LFS file GitHub takes on any plan. */
const LFS_FILE_MAX = 5 * 1024 * 1024 * 1024;
/** All of one rescue's, where the clone is not trusted. What is left out makes the push fail, and the clone stays. */
const LFS_TOTAL_MAX = 10 * 1024 * 1024 * 1024;

/** Copy `from` to `to` (a new file) only if its content's SHA-256 is `oid`; answer whether it was. `room`: the bytes all copies may take. `until`: ends then, or at a size no origin takes. */
export async function copyChecked(from: string, to: string, oid: string, room: { left: number }, until?: number): Promise<boolean> {
  const part = `${to}.part-${Math.random().toString(36).slice(2, 8)}`;
  const h = createHash('sha256');
  let n = 0;
  const over = (c: Buffer) => (room.left -= c.length) < 0 || (until !== undefined && ((n += c.length) > LFS_FILE_MAX || Date.now() > until));
  try {
    await pipeline(fs.createReadStream(from), new Transform({ transform: (c: Buffer, _e, cb) => (over(c) ? cb(new Error('too large or too late')) : (h.update(c), cb(null, c))) }), fs.createWriteStream(part, { flags: 'wx' }));
    if (h.digest('hex') !== oid) return false;
    fs.renameSync(part, to);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/**
 * The target for checkout `dir` in sandbox `sb` (its own folder, or a clone inside it). w7160 (the tenth review of PR #1673,
 * Low 1): a game sandbox's own repository keeps earlier workers' branches and stashes (switch_branch never deletes a branch,
 * keepInStore copies it), so there only what moved since this worker was placed (`placedAt`, unix seconds) counts; a light
 * folder, and a clone inside a sandbox, are this worker's alone.
 */
export function sandboxTarget(sb: { id: string; path: string; kind?: string }, dir: string, placedAt?: number): RescueTarget {
  const own = dir === sb.path;
  return { dir, label: own ? `sandbox ${sb.id}` : `${sb.id}/${path.relative(sb.path, dir).split(path.sep).join('/')}`, ...(own && sb.kind !== 'light' && placedAt !== undefined ? { placedAt } : {}) };
}

/** w7160 (the w7163 review, P2): the daemon's record of when each session was first placed in each sandbox. */
export const PLACEMENTS_FILE = 'move-rescue-placements.json';
/** A placement record older than this is dropped at the next write (a worker placed that long ago has long moved). */
export const PLACEMENT_KEEP_MS = 30 * 24 * 3600_000;
/** session -> sandbox -> unix seconds of the first time it was seen there. */
type Placements = Record<string, Record<string, number>>;

export function readPlacements(file: string): Placements {
  try {
    return placementsOf(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}
/** readPlacements off the event loop. */
export const readPlacementsAsync = (file: string): Promise<Placements> => fs.promises.readFile(file, 'utf8').then(placementsOf).catch(() => ({}));

function placementsOf(text: string): Placements {
  const v = JSON.parse(text) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const all: Placements = {};
  for (const [session, rec] of Object.entries(v as Record<string, unknown>)) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const r = rec as Record<string, unknown>;
    // The first form of this file (one record per session, { sandbox, at }) reads as that one sandbox.
    if (typeof r.sandbox === 'string' && typeof r.at === 'number') {
      all[session] = { [r.sandbox]: r.at };
      continue;
    }
    const by: Record<string, number> = {};
    for (const [sb, at] of Object.entries(r)) if (typeof at === 'number' && Number.isFinite(at)) by[sb] = at;
    all[session] = by;
  }
  return all;
}

/** Placements whose write failed, by "session\nsandbox": their first time, for the next try (this daemon's life only). */
const unsaved = new Map<string, number>();

/** A short wait without a timer (the daemon's send path is synchronous here). */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Note that `session` runs in `sandbox` now (every turn's start): the first time it is seen in each sandbox is kept, so a
 * resume in another sandbox and back keeps the first (the w7165 review, P2). Answers whether the file changed. A write
 * that fails is only a late anchor later, so it never stops a turn; on Windows a rename over a file another process holds
 * open (a virus scanner) is retried a few times, and the temp file is removed when it still fails (the w7165 review, P3).
 */
export function notePlacement(appDir: string, session: string, sandbox: string | undefined, now = Date.now()): boolean {
  if (!sandbox) return false;
  const file = path.join(appDir, PLACEMENTS_FILE);
  const all = readPlacements(file);
  if (typeof all[session]?.[sandbox] === 'number') {
    unsaved.delete(`${session}\n${sandbox}`);
    return false;
  }
  // A write that failed keeps its first time here, so the next turn's write is not a late record (the w7172 review, P3).
  const key = `${session}\n${sandbox}`;
  const first = unsaved.get(key) ?? Math.floor(now / 1000);
  all[session] = { ...all[session], [sandbox]: first };
  for (const [s, by] of Object.entries(all)) {
    for (const [sb, at] of Object.entries(by)) if (now - at * 1000 > PLACEMENT_KEEP_MS) delete by[sb];
    if (!Object.keys(by).length) delete all[s];
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(all));
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, file);
        unsaved.delete(key);
        return true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (i >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
        pause(50);
      }
    }
  } catch {
    unsaved.set(key, first);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
    return false;
  }
}

/** When `session` was first placed in `sandbox` (unix seconds), or undefined when the daemon has no record of it. */
export function placedAt(appDir: string, session: string, sandbox: string): number | undefined {
  return readPlacements(path.join(appDir, PLACEMENTS_FILE))[session]?.[sandbox];
}

/** Read one checkout and, with `save`, keep its work on a rescue branch (pushed, else as a published bundle). */
export async function rescueCheckout(d: MoveRescueDeps, t: RescueTarget): Promise<MoveRescueCheckout> {
  const pin = pinCheckout(t, t.stores ?? d.objectStores);
  // The handover says what the rescue did not read, in its own words ("not read: ...").
  if ('error' in pin) return { label: t.label, dirty: 0, unpushed: 0, error: pin.error.replace(/^not pinned: /, 'not read: ') };
  // Every call in the checkout is pinned to its own git folder and work tree (S-1).
  const dp: MoveRescueDeps = { ...d, git: (args, cwd, env) => d.git([...pinnedConfig(), ...args], cwd, { ...NO_GIT_REWRITES, ...env, ...pin.env }) };
  const s = await surveyCheckout(dp.git, t.dir, { others: !t.commonDir, ...(t.placedAt !== undefined ? { placedAt: t.placedAt } : {}), ...(d.rescueBranches ? { rescueBranches: true } : {}) });
  const base: MoveRescueCheckout = { label: t.label, ...(s.branch ? { branch: s.branch } : {}), ...(s.head ? { head: s.head } : {}), dirty: s.dirty, unpushed: s.unpushed, ...(s.others ? { others: s.others } : {}), ...(s.othersLeftOut ? { othersLeftOut: s.othersLeftOut } : {}), ...(s.othersEarlier ? { othersEarlier: s.othersEarlier } : {}), ...(s.othersError ? { othersError: s.othersError } : {}), ...(s.error ? { error: s.error } : {}) };
  if (s.error || !s.head || (!s.dirty && !s.unpushed && !s.others?.length) || !d.save) return base;
  // The second review, L4: a checkout another worker took during the rescue is left to it.
  const taken = d.stillOurs?.(t);
  if (taken) return { ...base, error: taken };
  if (d.deadline && Date.now() > d.deadline) return { ...base, error: 'not saved: the rescue ran out of its time first' };
  try {
    const repo = await scratchRepo(d, pin);
    const objects = { GIT_OBJECT_DIRECTORY: path.join(repo, 'objects') };
    // git-lfs writes only in the scratch repository's lfs folder (M-1).
    const lfs = path.join(repo, 'lfs');
    fs.mkdirSync(lfs);
    const dl: MoveRescueDeps = { ...d, git: (args, cwd, env) => d.git([...pinnedConfig(lfs), ...args], cwd, { ...NO_GIT_REWRITES, ...env, ...pin.env }) };
    const sha = s.dirty ? await snapshotCommit(dl, t.dir, pin, objects, t.label, s.branch) : s.head;
    if (sha === s.head && !s.unpushed && !s.others?.length) return { ...base, dirty: 0 };
    // The third review, L4: asked again once the snapshot is made, just before anything is written or pushed.
    const takenNow = d.stillOurs?.(t);
    if (takenNow) return { ...base, error: takenNow };
    const who = safeName(d.session.slice(0, 8));
    const stem = t.slot ? `rescue/ffu-slot/${t.slot}-${who}` : `rescue/move/${safeName(d.request)}-${who}`;
    const ref = `${stem}-${sha.slice(0, 8)}`;
    // The eighth review, M-2: each other branch and stash origin lacks gets a ref of its own beside HEAD's. No dots (a ref
    // may not hold "..", nor end in ".lock"), and a branch's name cut short: the sha keeps each one apart.
    // The ninth review, L-1: two names that come out the same at one tip ("side.x" and "side-x") share one ref, or the
    // --atomic push fails on a ref given twice.
    const extra: { ref: string; sha: string; of: string }[] = [];
    for (const o of s.others ?? []) {
      const tag = o.name.startsWith('stash@{') ? `stash${o.name.slice(7, -1)}` : `branch-${safeName(o.name.slice('branch '.length)).replace(/\.+/g, '-').slice(0, 60)}`;
      const x = { ref: `${stem}-${tag}-${o.sha.slice(0, 8)}`, sha: o.sha, of: o.name };
      const same = extra.find((e) => e.ref === x.ref);
      if (same) same.of += `, ${x.of}`;
      else extra.push(x);
    }
    const out: MoveRescueCheckout = { ...base, rescue: { ref, sha, pushed: false, ...(extra.length ? { extra } : {}) } };
    const tips = [{ ref, sha }, ...extra];
    // No hooks folder of its own (the second review, H1: one in the scratch folder, which the moved worker can write, ran a
    // planted hook with the token). Every git call here goes through the fence (server/safeGit.ts), whose core.hooksPath is
    // FF Factory's server/gitHooks: no hook of the clone's own runs (the w7016 review, M5), and git-lfs's pre-push there
    // pushes the LFS files the branch needs, wherever its .gitattributes say so (the second review, L2). The commit is
    // pushed by its id from the scratch repository, which reads the checkout's objects through its alternates and has no
    // remotes. From the checkout, git 2.56 writes a remote-tracking ref there for a push to a URL that is a remote's (measured:
    // refs/remotes/origin/rescue/..., naming a commit only the scratch repository holds, which breaks the worker's next
    // `rev-list --remotes`; git 2.53 writes none, and `-c remote.origin.fetch=` does not stop it).
    const env = { ...NO_PROMPT, ...d.pushEnv, ...objects };
    // The scratch repository gets the checkout's refs/remotes/origin/* (read, never written there), so what origin has is
    // left out of the push's LFS scan and of the bundle. Measured on Windows CI: pushed from a repository with no remote
    // refs, git-lfs's pre-push (`rev-list --not --remotes=<its remote>`) took every LFS object in the branch's history and
    // refused the push for one origin already had ("(missing) a.bin"); on the game repository that is its whole history.
    const fe = await dp.git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/remotes/origin'], t.dir, READ_ONLY_GIT);
    const copied = (fe.code === 0 ? fe.out.split('\n') : [])
      .map((l) => l.trim().split(' '))
      .filter((p): p is [string, string] => p.length === 2 && /^[0-9a-f]{40,64}$/.test(p[0]!) && /^origin\/[^\s\0]+$/.test(p[1]!))
      .map(([h, n]) => `${h} refs/remotes/${n}`);
    fs.writeFileSync(path.join(repo, 'packed-refs'), copied.length ? copied.sort((a, b) => (a.slice(a.indexOf(' ')) < b.slice(b.indexOf(' ')) ? -1 : 1)).join('\n') + '\n' : '', { flag: 'wx' });
    const found = await remoteFor(dp, t.dir);
    const remote =
      !('url' in found) ? found
      : d.own && !d.own.mayPush(found.url) ? { error: `not pushed: its origin ${short(found.url).slice(0, 120)} is not in closedCloneRepos of this computer's daemon.json, the repositories a rescue may push to where runs are fenced` }
      : await privateOnly(d, found);
    if (d.own && 'error' in remote) {
      out.rescue!.error = remote.error;
      return out;
    }
    // The LFS objects of every tip origin lacks, for the push's pre-push and, if it goes to a bundle, for its archive (M-1).
    const lfsSources = [path.join(pin.commonDir, 'lfs', 'objects'), ...(t.stores ?? d.objectStores ?? []).map((o) => path.join(path.dirname(o), 'lfs', 'objects'))];
    const ownGit = d.own && 'url' in remote ? await ownRepo(d.own, d.git, repo, pin.commonDir, [...new Set(tips.map((x) => x.sha))], pinnedConfig(), d.deadline ?? Date.now() + RESCUE_BUDGET_MS) : undefined;
    const from = ownGit ?? repo;
    const fromLfs = ownGit ? path.join(ownGit, 'lfs') : lfs;
    await seedLfs(d, dp.git, t.dir, tips.map((x) => x.sha), fromLfs, ownGit ? [path.join(lfs, 'objects'), ...lfsSources] : lfsSources, objects);
    // By the name `origin`, which git-lfs scans against (its refs/remotes/origin/*): the scratch repository's own remote, set on
    // the command line to the URL just checked, with no config of the checkout's. --atomic: every tip lands, or none does.
    const inScratch = (r: { url: string; args: string[] }, args: string[], cfg: string[] = []) => d.git([...cfg, ...r.args, '-c', `remote.origin.url=${r.url}`, ...args], repo, { ...env, GIT_DIR: repo });
    const pushArgs = ['push', '--quiet', ...(extra.length ? ['--atomic'] : []), 'origin', ...tips.map((x) => `${x.sha}:refs/heads/${x.ref}`)];
    // All at once, or each by itself (ownPush.ts: git cannot always settle with origin what it has for several branches). One that
    // lands before another fails is pushed again by the next pass, under the same name.
    const pushOwn = async (r: { url: string; args: string[] }): Promise<GitRan> => {
      const run = (args: string[]) => d.own!.git([...pinnedConfig(fromLfs), '-c', 'push.negotiate=true', '-c', 'push.recurseSubmodules=no', '-c', 'pack.threads=1', '-c', 'pack.windowMemory=256m', ...r.args, '-c', `remote.origin.url=${r.url}`, ...args], from, { ...NO_GIT_REWRITES, ...NO_PROMPT, ...d.pushEnv, GIT_DIR: from });
      let ran = await run(pushArgs);
      if (ran.code === 0 || tips.length === 1 || permanentRefusal(ran.err)) return ran;
      for (const x of tips) {
        ran = await run(['push', '--quiet', 'origin', `${x.sha}:refs/heads/${x.ref}`]);
        if (ran.code !== 0) break;
      }
      return ran;
    };
    const push = !('url' in remote)
      ? undefined
      : d.own
        ? await pushOwn(remote)
        : await inScratch(remote, pushArgs, pinnedConfig(lfs));
    if (push?.code === 0) {
      out.rescue!.pushed = true;
      return out;
    }
    out.rescue!.error = push ? short(push.err) || `git push exit ${push.code}` : (remote as { error: string }).error;
    if (push && permanentRefusal(push.err)) out.rescue!.refused = true;
    if (d.own) return out;
    // Not on origin: a bundle of what origin lacks goes as an attachment, made in the scratch repository from the refs and
    // the checkout's refs/remotes/origin/* copied there above.
    // The ninth review, M-2: HEAD's ref goes in the bundle only when it holds something origin lacks. At an origin tip (only a
    // stash or another branch to save), it would make that tip a ref of the bundle, and so origin's whole history its content.
    const headOnOrigin = sha === s.head && !s.unpushed;
    const inBundle = headOnOrigin ? extra : tips;
    if (headOnOrigin) out.rescue!.headOnOrigin = true;
    const baseArgs = await bundleBase(dp, t.dir, inBundle.map((x) => x.sha), env, (r) => inScratch(r, ['ls-remote', '--heads', 'origin']));
    for (const x of inBundle) {
      const made = await d.git(['update-ref', `refs/heads/${x.ref}`, x.sha], repo, { GIT_DIR: repo });
      if (made.code !== 0) throw new Error(`git update-ref: ${short(made.err) || `exit ${made.code}`}`);
    }
    const file = path.join(d.scratch, `${safeName(ref)}.bundle`);
    const bundle = await d.git(['bundle', 'create', file, ...inBundle.map((x) => `refs/heads/${x.ref}`), ...baseArgs], repo, { GIT_DIR: repo });
    if (bundle.code !== 0) {
      out.rescue!.error += `; the bundle failed too: ${short(bundle.err)}`;
      return out;
    }
    // The eighth review, M-1: a bundle carries an LFS file's pointer only, and its content is in the scratch repository's
    // lfs folder (the snapshot's) or the checkout's (an unpushed commit's), neither of which the new worker reaches; the
    // scratch folder is removed when the rescue ends. So those objects go in an archive of their own beside the bundle.
    // The ninth review, L-2: the bundle's size is checked first. A bundle kept on this computer keeps its LFS objects beside
    // it rather than publishing them, where nobody could use them without the bundle.
    const size = fs.statSync(file).size;
    let kept = !!d.maxBytes && size > d.maxBytes;
    if (kept) out.rescue!.error += `; its bundle (${Math.round(size / 1024 / 1024)} MB) is over the portal's attachment limit${keepBundle(d, file)}`;
    else {
      // w7160 (Low 2): the bundle is published first, and its LFS archive only once the bundle is an attachment: a bundle whose
      // publish failed is kept on this computer, and its LFS objects stay beside it.
      try {
        out.rescue!.bundle = await d.publish(file, `${safeName(ref)}.bundle`);
      } catch (e) {
        out.rescue!.error += `; publishing its bundle failed: ${short((e as Error).message)}${keepBundle(d, file)}`;
        kept = true;
      }
    }
    const lfsFiles = await lfsArchive(d, path.join(lfs, 'objects'), path.join(d.scratch, `${safeName(ref)}.lfs.tar.gz`), kept);
    if (lfsFiles) out.rescue!.lfs = lfsFiles;
    return out;
  } catch (e) {
    return { ...base, error: short((e as Error).message) };
  }
}

/**
 * The eighth review of PR #1673, M-1: pack the LFS objects in `objects` (the scratch repository's lfs/objects: what the
 * snapshot stored and seedLfs copied, every one checked against its name) into `file`, a .tar.gz of <xx>/<yy>/<oid> to
 * unpack into .git/lfs/objects, and publish it; one over the portal's limit, or whose publish failed, is kept as a bundle is.
 * Answers undefined when there are none.
 */
export async function lfsArchive(d: MoveRescueDeps, objects: string, file: string, keepOnly = false): Promise<{ files: number; bytes: number; attachment?: string; error?: string } | undefined> {
  if (!fs.existsSync(objects)) return undefined;
  const { files, skipped, stopped } = await tempFiles(objects, { files: 100_000, fileBytes: Number.MAX_SAFE_INTEGER, totalBytes: Number.MAX_SAFE_INTEGER });
  const objs = files.filter((f) => /^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(f.rel));
  if (!objs.length) return undefined;
  const bytes = objs.reduce((n, f) => n + f.bytes, 0);
  const r: { files: number; bytes: number; attachment?: string; error?: string } = { files: objs.length, bytes };
  try {
    const packed = await packTar(objects, objs, file);
    // w7160 (the tenth review's Info): a partial pack's note is kept beside a later one, not overwritten by it.
    const note = (m: string) => (r.error = r.error ? `${r.error}; ${m}` : m);
    if (packed.packed < objs.length || skipped || stopped) note(`only ${packed.packed} of its LFS objects could be packed`);
    const size = fs.statSync(file).size;
    if (keepOnly) {
      note(`its LFS objects stay with the bundle${keepBundle(d, file)}`);
      return r;
    }
    if (d.maxBytes && size > d.maxBytes) {
      note(`its LFS objects (${Math.round(size / 1024 / 1024)} MB) are over the portal's attachment limit${keepBundle(d, file)}`);
      return r;
    }
    try {
      r.attachment = await d.publish(file, path.basename(file));
    } catch (e) {
      note(`publishing its LFS objects failed: ${short((e as Error).message)}${keepBundle(d, file)}`);
    }
  } catch (e) {
    r.error = `its LFS objects could not be packed: ${short((e as Error).message)}`;
  }
  return r;
}

/** Move a bundle that could not be published to `d.keep`, and say where it is (S-2: nothing is left in the checkout). */
function keepBundle(d: MoveRescueDeps, file: string): string {
  if (!d.keep) return ', and it was not kept';
  try {
    const bad = scratchProblem(d.keep);
    if (bad) return `, and it was not kept: ${bad}`;
    const to = path.join(d.keep, path.basename(file));
    if (fs.existsSync(to) || isLink(to)) return `, and it was not kept: ${to} is there already`;
    fs.renameSync(file, to);
    return `, so it is kept on this computer only, at ${to}`;
  } catch (e) {
    return `, and it was not kept: ${short((e as Error).message)}`;
  }
}

/** Read (and with `save`, pack and publish) the temp folder's own files. */
export async function rescueTemp(d: MoveRescueDeps): Promise<MoveRescueTemp | undefined> {
  if (!d.tempDir || !fs.existsSync(d.tempDir)) return undefined;
  const { files, skipped, stopped } = await tempFiles(d.tempDir);
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  const t: MoveRescueTemp = { dir: d.tempDir, files: files.length, bytes, skipped, sample: files.slice(0, 8).map((f) => f.rel), ...(stopped ? { stopped: true } : {}) };
  if (!d.save || !files.length) return t;
  if (d.deadline && Date.now() > d.deadline) return { ...t, error: 'not published: the rescue ran out of its time first' };
  const name = `move-rescue-${safeName(d.request)}-${safeName(d.session.slice(0, 8))}.tar.gz`;
  const out = path.join(d.scratch, name);
  try {
    // Under the portal's attachment cap (the w7016 review, H2), with room for the archive's own headers: files are picked to
    // 90% of it, and an archive still over it is packed again without its oldest quarter, until it fits.
    const cap = d.maxBytes ? Math.floor(d.maxBytes * 0.9) : Infinity;
    let pick: typeof files = [];
    let sum = 0;
    for (const f of files) if (sum + f.bytes <= cap) (pick.push(f), (sum += f.bytes));
    for (;;) {
      const r = pick.length ? await packTar(d.tempDir, pick, out) : { packed: 0, bytes: 0 };
      if (!r.packed) {
        t.files = 0;
        t.bytes = 0;
        t.skipped = skipped + files.length;
        t.error = `none of its ${files.length} file(s) fit in one attachment of the portal's limit`;
        return t;
      }
      if (!d.maxBytes || fs.statSync(out).size <= d.maxBytes) {
        t.files = r.packed;
        t.bytes = r.bytes;
        t.skipped = skipped + (files.length - r.packed);
        t.sample = pick.slice(0, 8).map((f) => f.rel);
        break;
      }
      pick = pick.slice(0, Math.floor((pick.length * 3) / 4));
    }
    t.attachment = await d.publish(out, name);
  } catch (e) {
    t.error = short((e as Error).message);
  }
  return t;
}

/** The whole rescue for one session: every checkout, then the temp folder. Never throws: each failure is in the report. */
export async function runMoveRescue(d: MoveRescueDeps): Promise<MoveRescueReport> {
  // At "warn" nothing is written, not even its scratch folder (the w7016 review, M1).
  const notes: string[] = [];
  if (d.save) {
    const bad = scratchProblem(d.scratch);
    if (bad) {
      // Read only, as at "warn": nothing is written through a folder that is not where it should be.
      notes.push(`nothing was saved: ${bad}`);
      d = { ...d, save: false };
    }
  }
  const checkouts: MoveRescueCheckout[] = [];
  const seen = new Set<string>();
  const inTemp = d.tempDir && fs.existsSync(d.tempDir) ? await clonesIn(d.tempDir) : [];
  const targets = [...d.targets, ...inTemp.map((dir) => ({ dir, label: `temp clone ${path.relative(d.tempDir!, dir).split(path.sep).join('/') || '.'}` }))];
  for (const t of targets) {
    const key = path.resolve(t.dir).toLowerCase();
    if (seen.has(key) || !fs.existsSync(t.dir)) continue;
    seen.add(key);
    checkouts.push(await rescueCheckout(d, t));
  }
  let temp: MoveRescueTemp | undefined;
  try {
    temp = await rescueTemp(d);
  } catch (e) {
    temp = { dir: d.tempDir ?? '', files: 0, bytes: 0, skipped: 0, sample: [], error: short((e as Error).message) };
  }
  return { session: d.session, request: d.request, saved: d.save, at: new Date((d.now ?? Date.now)()).toISOString(), checkouts, ...(temp ? { temp } : {}), ...(notes.length ? { notes } : {}) };
}

/**
 * Make the scratch folder, and answer why it is unsafe to write in, or undefined (the third review, H2): neither it nor its
 * parent may be a symlink or a junction, and its real path must be where it is. Node's lstat does not call a junction a
 * symlink, and the JS realpath does not resolve one (the fourth review, M-B, measured on Node 24.22.1), so each is also
 * compared by realpathSync.native against its parent's (leadsElsewhere).
 */
export function scratchProblem(scratch: string): string | undefined {
  try {
    const parent = path.dirname(path.resolve(scratch));
    fs.mkdirSync(parent, { recursive: true });
    if (isLink(parent)) return `its scratch folder's parent ${parent} is a link`;
    if (!fs.existsSync(scratch) && !isLink(scratch)) fs.mkdirSync(scratch);
    const st = fs.lstatSync(scratch);
    if (st.isSymbolicLink() || !st.isDirectory()) return `its scratch folder ${scratch} is a link or not a folder`;
    if (leadsElsewhere(scratch)) return `its scratch folder ${scratch} leads elsewhere`;
    return undefined;
  } catch (e) {
    return `its scratch folder ${scratch} could not be made: ${short((e as Error).message)}`;
  }
}


/**
 * Remove a rescue's scratch folder, answering why it could not be, never throwing (the eighth review of PR #1673, M-3): a
 * remove that threw after branches were pushed and attachments published lost the whole report, refs and ids. On Windows a
 * folder a live process runs in (git-remote-https or git-lfs past a git call's timeout) or that an antivirus holds cannot go
 * at once; sweepScratch takes it later.
 */
export function removeScratch(dir: string): string | undefined {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return undefined;
  } catch (e) {
    return short((e as Error).message);
  }
}

/** A session's scratch folder is swept once nothing has run in it for this long (RESCUE_BUDGET_MS and its publishes are far shorter). */
export const SCRATCH_SWEEP_AGE_MS = 60 * 60_000;

/**
 * The eighth review of PR #1673, L-5: remove the session folders under `root` (<app>/.ff-move-rescue) that a crash, a restart or
 * a failed remove left, once SCRATCH_SWEEP_AGE_MS old and not a running rescue's (`running`, by folder name). Only the
 * daemon's own folder, never a link out of it: answers the names removed and any that would not go.
 */
export function sweepScratch(root: string, running: Set<string>, now = Date.now()): { removed: string[]; failed: string[] } {
  const out = { removed: [] as string[], failed: [] as string[] };
  if (!fs.existsSync(root) || isLink(root) || leadsElsewhere(root)) return out;
  for (const n of fs.readdirSync(root, { withFileTypes: true })) {
    if (running.has(n.name)) continue;
    const p = path.join(root, n.name);
    try {
      const st = fs.lstatSync(p);
      if (now - st.mtimeMs < SCRATCH_SWEEP_AGE_MS) continue;
      // A link is removed as itself (rmSync never follows it), which is all of it the daemon made.
      (removeScratch(p) ? out.failed : out.removed).push(n.name);
    } catch {
      out.failed.push(n.name);
    }
  }
  return out;
}
