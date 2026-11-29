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
 * `rescue/move/<request>-<session8>-<sha8>` (anything else) and kept as a local branch of that name; a push that fails
 * publishes a git bundle of it instead. The temp folder's own files (stills, clips, reports, exports, scripts; not the clones,
 * caches or Claude Code's own folder) are packed into one .tar.gz and published as an attachment. Without `save` (the "warn"
 * stage, MoveRescueMode) it only reads: nothing is committed, pushed or published.
 *
 * It never resets, deletes or switches anything, so the old worker, if it ever runs again, finds its checkout as it left it.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { MoveRescueCheckout, MoveRescueReport, MoveRescueTemp } from '../server/moveRescue.ts';
import { RESCUE_GIT_IDENTITY } from './ffuSlots.ts';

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
  /** git in `cwd`, `env` added to the run's own (the alternate index, the push's token). */
  git: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitRan>;
  /** Publish a file as an attachment; answers its id (att_...). */
  publish: (file: string, name: string) => Promise<string>;
  /** Who a rescue commit is made as; default RESCUE_GIT_IDENTITY (a GitHub noreply address, w6803). */
  identity?: { name: string; email: string };
  /** The push's environment (its GitHub token). */
  pushEnv?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** What the archive of a temp folder may hold (an attachment's size cap is the portal's; this keeps it well under). */
export const TEMP_LIMITS = { files: 2000, fileBytes: 200 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024 };

/**
 * Folders of a temp folder that are never packed: caches that rebuild, Claude Code's own task folders (claude-<uid>: its
 * transcripts and tool output, not the worker's work) and git clones, which are rescued as checkouts.
 */
const SKIP_DIRS = new Set(['node_modules', 'target', 'library', '.cache', '__pycache__', '.venv', 'venv', '.git', '.gradle', '.npm', 'obj', 'temp', 'logs-cache']);
/** Where the rescue writes its bundles and archive inside the temp folder: never packed itself. */
export const RESCUE_SCRATCH = '.ff-move-rescue';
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
export async function tempFiles(tempDir: string, limits = TEMP_LIMITS, b = WALK_BUDGET): Promise<{ files: { rel: string; bytes: number; mtime: number }[]; skipped: number; stopped: boolean }> {
  const all: { rel: string; bytes: number; mtime: number }[] = [];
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
        const st = await fs.promises.stat(p);
        if (st.size > limits.fileBytes) skipped++;
        else all.push({ rel: r, bytes: st.size, mtime: st.mtimeMs });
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

/** A ustar header for `name` (split into prefix and name past 100 bytes; a longer path throws). */
function tarHeader(name: string, size: number, mtime: number): Buffer {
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
  put(oct(0o644, 8), 100, 8);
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

/** Pack `files` (relative to `dir`) into a gzipped ustar archive at `out`, which tar reads on Windows, macOS and Linux. */
export async function packTar(dir: string, files: { rel: string }[], out: string): Promise<number> {
  let packed = 0;
  async function* entries() {
    for (const f of files) {
      let data: Buffer;
      let mtime: number;
      try {
        data = fs.readFileSync(path.join(dir, ...f.rel.split('/')));
        mtime = fs.statSync(path.join(dir, ...f.rel.split('/'))).mtimeMs;
      } catch {
        continue;
      }
      let head: Buffer;
      try {
        head = tarHeader(f.rel, data.length, mtime);
      } catch {
        continue;
      }
      packed++;
      yield head;
      yield data;
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) yield Buffer.alloc(pad, 0);
    }
    yield Buffer.alloc(1024, 0);
  }
  await pipeline(Readable.from(entries()), zlib.createGzip(), fs.createWriteStream(out));
  return packed;
}

/**
 * The environment of every git call that only reads (the w7016 review, M1): GIT_OPTIONAL_LOCKS=0 keeps `git status` from
 * refreshing and rewriting the checkout's .git/index (and taking index.lock in a worker's live checkout).
 */
export const READ_ONLY_GIT: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: '0' };

/** What is not on origin in one checkout: its branch and tip, uncommitted files, and commits on no remote branch. */
export async function surveyCheckout(git: MoveRescueDeps['git'], dir: string): Promise<{ branch?: string; head?: string; dirty: number; unpushed: number; error?: string }> {
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], dir, READ_ONLY_GIT);
  if (head.code !== 0) return { dirty: 0, unpushed: 0, error: short(head.err) || 'no commit checked out' };
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir, READ_ONLY_GIT)).out.trim() || undefined;
  const st = await git(['status', '--porcelain', '--untracked-files=normal'], dir, READ_ONLY_GIT);
  const dirty = st.code === 0 ? st.out.split('\n').filter((l) => l.trim()).length : 0;
  const rl = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], dir, READ_ONLY_GIT);
  const unpushed = rl.code === 0 ? Number(rl.out.trim()) || 0 : 0;
  return { ...(branch ? { branch } : {}), head: head.out.trim(), dirty, unpushed };
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

/**
 * Commit the checkout's uncommitted files through a separate index (GIT_INDEX_FILE in `scratch`), so its working tree, index
 * and HEAD stay as they were: read-tree HEAD, add -A (which keeps .gitignore), write-tree, commit-tree on HEAD.
 */
async function snapshotCommit(d: MoveRescueDeps, dir: string, label: string, branch: string | undefined): Promise<string> {
  const idx = path.join(d.scratch, `index-${safeName(d.session.slice(0, 8))}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const env = { GIT_INDEX_FILE: idx };
  const must = async (args: string[], what: string, e: NodeJS.ProcessEnv = env) => {
    const r = await d.git(args, dir, e);
    if (r.code !== 0) throw new Error(`${what}: ${short(r.err) || `exit ${r.code}`}`);
    return r.out.trim();
  };
  try {
    await must(['read-tree', 'HEAD'], 'git read-tree');
    await must(['add', '-A'], 'git add');
    const tree = await must(['write-tree'], 'git write-tree');
    const id = d.identity ?? RESCUE_GIT_IDENTITY;
    const msg = `WIP: what ${d.session} left uncommitted in ${label}${branch ? ` on ${branch}` : ''}, saved by FF Factory before ${d.request} moved (w6998)\n\nIts checkout was not changed: this commit was made beside it. Check it out, or cherry-pick it, to go on.`;
    return await must(['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`, 'commit-tree', tree, '-p', 'HEAD', '-m', msg], 'git commit-tree', { ...env, GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email });
  } finally {
    fs.rmSync(idx, { force: true });
    fs.rmSync(`${idx}.lock`, { force: true });
  }
}

/** Read one checkout and, with `save`, keep its work on a rescue branch (pushed, else as a published bundle). */
export async function rescueCheckout(d: MoveRescueDeps, t: RescueTarget): Promise<MoveRescueCheckout> {
  const s = await surveyCheckout(d.git, t.dir);
  const base: MoveRescueCheckout = { label: t.label, ...(s.branch ? { branch: s.branch } : {}), ...(s.head ? { head: s.head } : {}), dirty: s.dirty, unpushed: s.unpushed, ...(s.error ? { error: s.error } : {}) };
  if (s.error || !s.head || (!s.dirty && !s.unpushed) || !d.save) return base;
  try {
    const sha = s.dirty ? await snapshotCommit(d, t.dir, t.label, s.branch) : s.head;
    const who = safeName(d.session.slice(0, 8));
    const ref = t.slot ? `rescue/ffu-slot/${t.slot}-${who}-${sha.slice(0, 8)}` : `rescue/move/${safeName(d.request)}-${who}-${sha.slice(0, 8)}`;
    const br = await d.git(['branch', '-f', ref, sha], t.dir);
    if (br.code !== 0) throw new Error(`git branch: ${short(br.err)}`);
    const out: MoveRescueCheckout = { ...base, rescue: { ref, sha, pushed: false } };
    const push = await d.git(['push', '--quiet', 'origin', `refs/heads/${ref}:refs/heads/${ref}`], t.dir, { ...NO_PROMPT, ...d.pushEnv });
    if (push.code === 0) {
      out.rescue!.pushed = true;
      return out;
    }
    out.rescue!.error = short(push.err) || `git push exit ${push.code}`;
    // Not on origin: a bundle of what origin lacks (all of it when the clone has no remote branches) goes as an attachment.
    const file = path.join(d.scratch, `${safeName(ref)}.bundle`);
    const hasRemotes = (await d.git(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes'], t.dir, READ_ONLY_GIT)).out.trim() !== '';
    const bundle = await d.git(['bundle', 'create', file, ref, ...(hasRemotes ? ['--not', '--remotes'] : [])], t.dir);
    if (bundle.code !== 0) {
      out.rescue!.error += `; the bundle failed too: ${short(bundle.err)}`;
      return out;
    }
    try {
      out.rescue!.bundle = await d.publish(file, `${safeName(ref)}.bundle`);
    } catch (e) {
      out.rescue!.error += `; publishing its bundle failed: ${short((e as Error).message)}`;
    }
    return out;
  } catch (e) {
    return { ...base, error: short((e as Error).message) };
  }
}

/** Read (and with `save`, pack and publish) the temp folder's own files. */
export async function rescueTemp(d: MoveRescueDeps): Promise<MoveRescueTemp | undefined> {
  if (!d.tempDir || !fs.existsSync(d.tempDir)) return undefined;
  const { files, skipped, stopped } = await tempFiles(d.tempDir);
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  const t: MoveRescueTemp = { dir: d.tempDir, files: files.length, bytes, skipped, sample: files.slice(0, 8).map((f) => f.rel), ...(stopped ? { stopped: true } : {}) };
  if (!d.save || !files.length) return t;
  const name = `move-rescue-${safeName(d.request)}-${safeName(d.session.slice(0, 8))}.tar.gz`;
  const out = path.join(d.scratch, name);
  try {
    await packTar(d.tempDir, files, out);
    t.attachment = await d.publish(out, name);
  } catch (e) {
    t.error = short((e as Error).message);
  }
  return t;
}

/** The whole rescue for one session: every checkout, then the temp folder. Never throws: each failure is in the report. */
export async function runMoveRescue(d: MoveRescueDeps): Promise<MoveRescueReport> {
  // At "warn" nothing is written, not even its scratch folder (the w7016 review, M1).
  if (d.save) fs.mkdirSync(d.scratch, { recursive: true });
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
  return { session: d.session, request: d.request, saved: d.save, at: new Date((d.now ?? Date.now)()).toISOString(), checkouts, ...(temp ? { temp } : {}) };
}
