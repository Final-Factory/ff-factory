/**
 * w5703: the Windows half of "transcripts are read-only to workers" (w5563, docs/transcript-seal.md). With the Low
 * integrity fence on (machine/lowIntegrity.ts) and daemon.json `workerTranscriptLabels: true`, `<CLAUDE_CONFIG_DIR>\projects`
 * carries an explicit Medium no-write-up label, inherited by every project folder and every transcript in it: a Low worker
 * cannot plant, edit, rename or delete a transcript there, nor make a folder. Only the conversation a claude process runs
 * is Low while that process lives: its `<id>.jsonl` and its `<id>\` folder (tool results, subagents), labelled by the agent
 * host before the process starts and labelled Medium again once it has exited.
 *
 * A new conversation's file cannot be made ahead: the CLI refuses `--session-id <id>` when `<id>.jsonl` exists ("Session ID
 * ... is already in use", a statSync at start-up). So the spawner holds back the SDK's first user message until the CLI has
 * answered the SDK's `initialize` (its start-up check is behind it then), makes the empty file, labels it Low and lets the
 * message through; the CLI appends to it (measured on BEAST, Claude Code 2.1.x against a mock API: a new conversation, a
 * resume and a /compact ran with the project folder refusing new files and folders, the transcript kept its first bytes
 * through each, and `memory\` was simply not made).
 *
 * What it does not do: another live conversation's own file is Low while its process runs, so a Low worker can write it
 * (every worker is the same user at the same level); the seal (server/transcriptSeal.ts) fails such an edit at its next
 * resume. A host that dies before its claude leaves that conversation Low until its next process ends.
 */
import { offLoop } from './fsChecks.ts';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { findTranscript, projectSlug, SLOT_HOMES_CHILD } from './claudeHome.ts';
import { sessionIdOf } from './workerFence.ts';
import { currentAccount, type Exec } from '../machine/lowIntegrity.ts';
import { csHelper } from '../machine/csHelper.ts';
import { isLink, isTrickName, hasTrickName, TRICK_WHY } from './fsLink.ts';
import { execFileOffThread } from './spawnThread.ts';

/** The folder label (inherited by what is made inside) and the file label. */
const DIR_LOW = '(OI)(CI)low';
const DIR_MEDIUM = '(OI)(CI)medium';

/** Sets a label with icacls, synchronously; Runs icacls `args` and answers its exit code and output. */
export type IcaclsSync = (args: string[]) => { code: number; out: string };

const realIcacls: IcaclsSync = (args) => {
  labelLaunches.icacls++;
  try {
    return { code: 0, out: execFileSync('icacls', args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string; message: string };
    return { code: x.status ?? 1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` || x.message };
  }
};

/**
 * Runs icacls `/setintegritylevel label` on `target` (a path, or `<dir>\*` for every entry of a folder), never with /T.
 * Setting a label needs WRITE_OWNER; where the account has it only through a group ACE icacls answers "Access is denied",
 * and the owner may still grant itself Full first (lowIntegrity.ts labelLow, measured w5402).
 */
function* icaclsLabel(target: string, label: string, account: string | undefined): Steps<void> {
  const args = [target, '/setintegritylevel', label];
  let r = yield args;
  if (r.code !== 0 && account && /access is denied/i.test(r.out)) {
    if ((yield [target, '/grant', `${account}:${label.startsWith('(OI)') ? '(OI)(CI)' : ''}F`]).code === 0) r = yield args;
  }
  if (r.code !== 0) throw new Error(`icacls ${label} on ${target}: ${r.out.trim().slice(-300)}`);
}

/**
 * A run of icacls calls: each `yield` hands over the arguments of one call and gets its answer back, so one walk serves
 * both drivers below. The spawner labels one conversation's files and may wait (runSteps); the daemon's first lock labels
 * every transcript on the machine, hundreds of calls, and must not hold its event loop meanwhile (runStepsAsync): on BEAST
 * the synchronous first pass held heartbeats for 5.5 minutes and the portal showed it offline (w5703, 2026-11-25).
 */
type Steps<T> = Generator<string[] | { links: string[] }, T, { code: number; out: string; links?: boolean[] }>;

/** Which of `paths` are links (isLink), asked of the driver: the daemon's runs it off its event loop (w10397: one held it 39 s). */
function* linksAt(paths: string[]): Steps<boolean[]> {
  if (!paths.length) return [];
  const { links } = yield { links: paths };
  if (links?.length !== paths.length) throw new Error('the link check gave no answer (w10397)');
  return links;
}
const linkAnswer = (links: boolean[]) => ({ code: 0, out: '', links });

/** An icacls runner that may answer later: the daemon's Exec (icaclsOf) or a test's synchronous fake. */
export type Icacls = (args: string[]) => { code: number; out: string } | Promise<{ code: number; out: string }>;

/** Runs `steps` with a synchronous icacls. */
function runSteps<T>(steps: Steps<T>, icacls: IcaclsSync): T {
  let n = steps.next();
  while (!n.done) n = steps.next(Array.isArray(n.value) ? icacls(n.value) : linkAnswer(n.value.links.map((p) => isLink(p))));
  return n.value;
}

/** Runs `steps` one icacls call at a time, each awaited, so timers and the heartbeat run between them. */
async function runStepsAsync<T>(steps: Steps<T>, icacls: Icacls): Promise<T> {
  let n = steps.next();
  while (!n.done) {
    const ask = n.value;
    if (!Array.isArray(ask)) {
      n = steps.next(linkAnswer(await offLoop('areLinks', ask.links)));
      continue;
    }
    const r = await icacls(ask);
    // A synchronous fake answers at once: give the loop a turn anyway, as a real call does.
    await new Promise<void>((resolve) => setImmediate(resolve));
    n = steps.next(r);
  }
  return n.value;
}

/** icacls through the daemon's asynchronous Exec: the event loop runs while icacls does. */
export const icaclsOf =
  (exec: Exec): Icacls =>
  async (args) => {
    try {
      const r = await exec('icacls', args, { timeoutMs: 60_000 });
      return { code: r.code ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
    } catch (e) {
      return { code: 1, out: (e as Error).message };
    }
  };

export { isLink } from './fsLink.ts';

function* setLabelSteps(p: string, label: string, account: string | undefined): Steps<void> {
  if ((yield* linksAt([p]))[0]) throw new Error(`${p} is a junction or link; not labelled (w5703)`);
  yield* icaclsLabel(p, label, account);
}

/** Sets `label` on `p` alone. Refuses a link: icacls labels what a junction or link points at (w5774). */
export function setLabelSync(p: string, label: string, icacls: IcaclsSync = realIcacls, account = currentAccount()): void {
  runSteps(setLabelSteps(p, label, account), icacls);
}

/** setLabelSync, without holding the event loop. */
export const setLabel = (p: string, label: string, icacls: Icacls, account = currentAccount()): Promise<void> => runStepsAsync(setLabelSteps(p, label, account), icacls);

/** Whether icacls shows a Low label on `p` (its own or inherited). No label at all is Medium. */
function* labelledLow(p: string): Steps<boolean> {
  return /Mandatory Label\\Low Mandatory Level/i.test((yield [p]).out);
}

/**
 * w7646: fewer icacls processes for a tree nobody else can have labelled (a slot's plugin stage): each call is a new
 * process, and on Windows a process start is nearly all of its cost (measured on BEAST, idle: 16 ms to start a process,
 * 16-17 ms a whole icacls call; one slot's 194 folders took 960 calls, so about 16 s, and about 2 minutes a slot on
 * LothDesktop at 100% CPU).
 * - `fresh`: nothing in the tree is Low yet (a stage folder this process just copied, under a Medium folder no Low
 *   process can write to): the per-folder read that skips a Low folder is not made (a third of a Low walk's calls).
 * - `oneCall`: `<dir>\*` is labelled with the folders' inheritable label, so a folder's sub-folders take it in that same
 *   call and none needs one of its own (a file takes the same level; the inherit flags mean nothing on a file; measured:
 *   194 of 194 such calls answered 0). Same order as before: to Low a sub-folder still gets its label after all inside
 *   it, to Medium before its entries are read. A folder with a link in it is labelled entry by entry as before.
 */
export interface LabelTreeOptions {
  fresh?: boolean;
  oneCall?: boolean;
  /**
   * w8730: with `oneCall`, the labels of a walk set by this in a few processes instead of one icacls each (labelTreeSync
   * only): a `fresh` walk to Low in one, a walk to Medium in one per level of the tree.
   */
  batch?: LabelBatch;
  /**
   * w9562: with `oneCall`, a walk to Medium done top-down inside the helper in ONE process instead of one per tree level
   * (machine/winLabel.cs `W` command). Falls back to `batch` / `icacls` when it returns `{ ok: false }`.
   */
  walk?: LabelWalk;
}

/** w9562: top-down safe tree walk in one helper process; `{ ok: false }` falls back to the caller's walk. */
export type LabelWalk = (root: string, level: 'medium' | 'low' | 'untrusted', found?: string[], odd?: string[]) => { ok: true; links: number } | { ok: false };

/** One label to set: what `icacls <target> /setintegritylevel <label>` would be given. */
export interface LabelCall {
  target: string;
  label: string;
}

/**
 * w8730: sets `calls` in their order and stops at the first that fails; true when every one was set. Never throws. False
 * leaves the caller to do the walk with icacls, so a runner that cannot work (no helper, a label it may not set) costs
 * time, never a label.
 */
export type LabelBatch = (calls: LabelCall[]) => boolean;

/** w8730: how many processes this process started to set or read labels, for the log and the timing of a seed. */
export const labelLaunches = { icacls: 0, helper: 0 };

/** The label helper's source (machine/winLabel.cs), beside the job helper's. */
const LABEL_SOURCE = path.join(import.meta.dirname, '..', 'machine', 'winLabel.cs');

/**
 * w8730: the label helper's exe, built once per source into `<dir>/bin` (csHelper), or undefined after a line to `log`. `dir`
 * must be a folder no worker can write (the caller's tools-medium): what is there is run by this Medium process.
 */
export function labelHelper(dir: string, log: (s: string) => void = () => undefined): string | undefined {
  return csHelper(dir, LABEL_SOURCE, 'fflabel', 'slot plugins: the label helper', log);
}

/** How long one run of the helper may take: it starts one process and sets a slot's 1,500 labels in well under a second. */
const HELPER_MS = 5 * 60_000;

/**
 * w8730: a LabelBatch that hands `calls` to the label helper `exe` in one process (machine/winLabel.cs: the same labels as
 * icacls writes, and it stops at its first failure). `log` gets what failed.
 */
export const helperBatch =
  (exe: string, log: (s: string) => void = () => undefined): LabelBatch =>
  (calls) => {
    if (!calls.length) return true;
    // A tab or a line end in a name would be read as another field or command: left to icacls.
    if (calls.some((c) => /[\t\r\n]/.test(c.target) || /[\t\r\n]/.test(c.label))) return false;
    try {
      labelLaunches.helper++;
      const r = spawnSync(exe, [], { cwd: path.dirname(exe), input: calls.map((c) => `S\t${c.label}\t${c.target}\n`).join(''), encoding: 'utf8', windowsHide: true, timeout: HELPER_MS, maxBuffer: 64 * 1024 * 1024 });
      const lines = (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
      if (r.status === 0 && lines.length === calls.length && lines.every((l) => l.startsWith('0\t'))) return true;
      const bad = lines.find((l) => !l.startsWith('0\t'));
      log(`slot plugins: the label helper set ${lines.filter((l) => l.startsWith('0\t')).length} of ${calls.length} labels (${bad ?? r.error?.message ?? `exit ${r.status}`}); icacls does the rest`);
      return false;
    } catch (e) {
      log(`slot plugins: the label helper did not run (${(e as Error).message}); icacls does the labels`);
      return false;
    }
  };

/**
 * w9562: a LabelWalk that hands a top-down safe tree walk (`W\t<level>\t<root>`) to the label helper `exe` in ONE process
 * instead of spawning one process per tree level (14+ processes per slot on lothdesktop). Never throws.
 */
export const helperWalk =
  (exe: string, log: (s: string) => void = () => undefined): LabelWalk =>
  (root, level, found, odd) => {
    if (/[\t\r\n]/.test(root)) return { ok: false };
    try {
      labelLaunches.helper++;
      const r = spawnSync(exe, [], { cwd: path.dirname(exe), input: `W\t${level}\t${root}\n`, encoding: 'utf8', windowsHide: true, timeout: HELPER_MS, maxBuffer: 64 * 1024 * 1024 });
      const lines = (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] ?? '';
      if (r.status === 0 && last.startsWith('0\t')) {
        const links: string[] = [];
        const odds: string[] = [];
        for (const l of lines) {
          if (l.startsWith('L\t')) links.push(l.slice(2));
          else if (l.startsWith('O\t')) odds.push(l.slice(2));
        }
        found?.push(...links);
        odd?.push(...odds);
        return { ok: true, links: links.length };
      }
      const bad = lines.find((l) => !l.startsWith('0\t') && !l.startsWith('L\t') && !l.startsWith('O\t'));
      log(`slot plugins: the label helper walk to ${level} failed (${bad ?? r.error?.message ?? `exit ${r.status}`}); falling back`);
      return { ok: false };
    } catch (e) {
      log(`slot plugins: the label helper walk did not run (${(e as Error).message}); falling back`);
      return { ok: false };
    }
  };

/**
 * Labels the folder `root` and everything in it `level`: files plain, folders `(OI)(CI)`. Never with icacls /T, which follows
 * junctions: a Low worker could plant one in its own Low folder and have this Medium host relabel any folder Low (w5774,
 * measured on BEAST). Junctions and links are skipped, not labelled, and counted in the answer.
 *
 * No link can be planted while the walk runs: a folder it reads is Medium for the whole time (no Low process can add an
 * entry to it): to Medium, a folder is labelled before its entries are read; to Low, after, and a folder already Low is
 * left as it is (nothing Medium is inside one, and walking it could race a worker). A folder with no link in it is labelled
 * with one `<dir>\*` call; its sub-folders get their inheritable label after that.
 */
function* labelTreeSteps(root: string, level: 'low' | 'medium', account: string | undefined, found?: string[], odd?: string[], opts: LabelTreeOptions = {}): Steps<number> {
  if ((yield* linksAt([root]))[0]) throw new Error(`${root} is a junction or link; not labelled (w5703)`);
  if (hasTrickName(root)) throw new Error(`${JSON.stringify(root)} has a name ending in a dot or a space, or a device name such as NUL; not labelled (w6380, w6452)`);
  const dirLabel = `(OI)(CI)${level}`;
  let links = 0;
  /** Labels what is inside `dir` (Medium while this runs), not `dir` itself. */
  function* inside(dir: string): Steps<void> {
    // A link by its listing (every reparse point) or by lstat; never followed.
    const listed = fs.readdirSync(dir, { withFileTypes: true });
    const asked = listed.filter((e) => !e.isSymbolicLink()).map((e) => path.join(dir, e.name));
    const isALink = yield* linksAt(asked);
    const linked = new Set(asked.filter((_, i) => isALink[i]));
    const entries = listed.map((e) => {
      const p = path.join(dir, e.name);
      const link = e.isSymbolicLink() || linked.has(p);
      // Review w6380: `evil.` (or `evil `) opens as `evil`, perhaps a junction beside it: never handed to icacls, alone or
      // by `<dir>\*` (which would open it the same way), and not walked. Not a link: not counted, never removed.
      const trick = isTrickName(e.name);
      return { p, link: link || trick, trick, dir: !link && !trick && e.isDirectory() };
    });
    const dirs = entries.filter((e) => !e.link && e.dir).map((e) => e.p);
    const skipped = entries.filter((e) => e.link).length;
    links += entries.filter((e) => e.link && !e.trick).length;
    found?.push(...entries.filter((e) => e.link && !e.trick).map((e) => e.p));
    odd?.push(...entries.filter((e) => e.trick).map((e) => e.p));
    if (level === 'medium') {
      if (!entries.length) return;
      if (skipped) for (const e of entries.filter((x) => !x.link && !x.dir)) yield* icaclsLabel(e.p, level, account);
      else yield* icaclsLabel(path.join(dir, '*'), opts.oneCall ? dirLabel : level, account);
      for (const d of dirs) {
        if (skipped || !opts.oneCall) yield* icaclsLabel(d, dirLabel, account);
        // Review w6362: read again before walking it. Its parent is Medium by now, but what was listed is not trusted.
        if ((yield* linksAt([d]))[0]) {
          links++;
          found?.push(d);
          continue;
        }
        yield* inside(d);
      }
      return;
    }
    const todo: string[] = [];
    for (const d of dirs) if (opts.fresh || !(yield* labelledLow(d))) todo.push(d);
    for (const d of todo) yield* inside(d);
    if (!entries.length) return;
    if (skipped) for (const e of entries.filter((x) => !x.link && !x.dir)) yield* icaclsLabel(e.p, level, account);
    else yield* icaclsLabel(path.join(dir, '*'), opts.oneCall ? dirLabel : level, account);
    if (skipped || !opts.oneCall) for (const d of skipped ? todo : dirs) yield* icaclsLabel(d, dirLabel, account);
  }
  if (level === 'medium') {
    yield* icaclsLabel(root, dirLabel, account);
    // Review w6362: the root's own parent may be Low, so it could have been swapped for a link since the check above.
    if ((yield* linksAt([root]))[0]) throw new Error(`${root} turned into a junction or link while it was labelled; not walked (w6362)`);
    yield* inside(root);
  } else if (opts.fresh || !(yield* labelledLow(root))) {
    // Review w6374: likewise here, after the icacls read; a root under a Low parent could have been swapped since.
    if ((yield* linksAt([root]))[0]) throw new Error(`${root} turned into a junction or link before it was walked; not labelled (w6374)`);
    yield* inside(root);
    yield* icaclsLabel(root, dirLabel, account);
  }
  return links;
}

/** The label an icacls call sets, when it is one (`<target> /setintegritylevel <label>`). */
const labelCallOf = (args: string[]): LabelCall | undefined => (args.length === 3 && args[1] === '/setintegritylevel' ? { target: args[0], label: args[2] } : undefined);

/**
 * w8730: a `fresh` walk to Low with all its labels set by `batch` in one process. The walk itself is labelTreeSteps, run
 * first with every label answered as set: a fresh walk reads no label, so it reads the tree and names its calls while all of
 * it is still Medium (nobody can change it under the walk), in the order that makes a folder Low only after all in it.
 * `batch` then sets them in that order and stops at the first it cannot set, so whatever it leaves is still a tree whose
 * Low folders hold nothing Medium. That is what the walk that is not fresh needs, and it does the rest with icacls: it
 * leaves a folder that is Low already as it is and never walks one (a Low process may have written in it by now).
 */
function labelLowBatched(root: string, account: string | undefined, found: string[] | undefined, odd: string[] | undefined, opts: LabelTreeOptions, batch: LabelBatch, icacls: IcaclsSync): number {
  const calls: LabelCall[] = [];
  const links: string[] = [];
  const tricks: string[] = [];
  let all = true;
  const n = runSteps(labelTreeSteps(root, 'low', account, links, tricks, opts), (args) => {
    const c = labelCallOf(args);
    if (c) calls.push(c);
    else all = false;
    return { code: 0, out: '' };
  });
  // What the walk found while all of it was Medium is reported whatever happens next: a walk that is not fresh skips the
  // folders the helper already made Low, so it would not see a link in one (review w8730).
  found?.push(...links);
  odd?.push(...tricks);
  if (all && batch(calls)) return n;
  const more: string[] = [];
  const moreOdd: string[] = [];
  const m = runSteps(labelTreeSteps(root, 'low', account, more, moreOdd, { ...opts, fresh: false }), icacls);
  found?.push(...more.filter((p) => !links.includes(p)));
  odd?.push(...moreOdd.filter((p) => !tricks.includes(p)));
  return Math.max(n, m);
}

/**
 * w8730: the walk to Medium of labelTreeSteps with `oneCall`, a level of the tree at a time: the same labels on the same
 * targets, and the same rule (a folder is Medium before its entries are read, and read again for a link once it is), with
 * one process per level instead of one per folder: every folder of a level is Medium before any is read, so their entries'
 * labels go to `batch` together. A level `batch` cannot set is set by icacls, call by call.
 */
function labelMediumBatched(root: string, account: string | undefined, found: string[] | undefined, odd: string[] | undefined, batch: LabelBatch, icacls: IcaclsSync): number {
  if (isLink(root)) throw new Error(`${root} is a junction or link; not labelled (w5703)`);
  if (hasTrickName(root)) throw new Error(`${JSON.stringify(root)} has a name ending in a dot or a space, or a device name such as NUL; not labelled (w6380, w6452)`);
  const dirLabel = DIR_MEDIUM;
  const set = (calls: LabelCall[]) => {
    if (calls.length && !batch(calls)) for (const c of calls) runSteps(icaclsLabel(c.target, c.label, account), icacls);
  };
  let links = 0;
  set([{ target: root, label: dirLabel }]);
  // Review w6362: the root's own parent may be Low, so it could have been swapped for a link since the check above.
  if (isLink(root)) throw new Error(`${root} turned into a junction or link while it was labelled; not walked (w6362)`);
  let level = [root];
  while (level.length) {
    const calls: LabelCall[] = [];
    const next: string[] = [];
    for (const dir of level) {
      // As labelTreeSteps's `inside`: a link by its listing or by lstat, and a trick name, are never handed on nor walked.
      const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
        const p = path.join(dir, e.name);
        const link = e.isSymbolicLink() || isLink(p);
        const trick = isTrickName(e.name);
        return { p, link: link || trick, trick, dir: !link && !trick && e.isDirectory() };
      });
      if (!entries.length) continue;
      const dirs = entries.filter((e) => !e.link && e.dir).map((e) => e.p);
      const skipped = entries.some((e) => e.link);
      links += entries.filter((e) => e.link && !e.trick).length;
      found?.push(...entries.filter((e) => e.link && !e.trick).map((e) => e.p));
      odd?.push(...entries.filter((e) => e.trick).map((e) => e.p));
      if (skipped) {
        for (const e of entries.filter((x) => !x.link && !x.dir)) calls.push({ target: e.p, label: 'medium' });
        for (const d of dirs) calls.push({ target: d, label: dirLabel });
      } else calls.push({ target: path.join(dir, '*'), label: dirLabel });
      next.push(...dirs);
    }
    set(calls);
    level = [];
    for (const d of next) {
      // Review w6362: read again before walking it. Its parent is Medium by now, but what was listed is not trusted.
      if (isLink(d)) {
        links++;
        found?.push(d);
      } else level.push(d);
    }
  }
  return links;
}

/**
 * labelTreeSteps with a synchronous icacls (the spawner: one conversation's files). Answers the links skipped. w8730: with
 * `opts.batch` and `oneCall`, a walk to Medium and a `fresh` walk to Low set their labels through it (a walk to Low that is
 * not fresh reads a label before each folder, and stays as it was).
 */
export function labelTreeSync(root: string, level: 'low' | 'medium', icacls: IcaclsSync = realIcacls, account = currentAccount(), found?: string[], odd?: string[], opts: LabelTreeOptions = {}): number {
  if (level === 'medium' && opts.oneCall && opts.walk) {
    if (isLink(root)) throw new Error(`${root} is a junction or link; not labelled (w5703)`);
    if (hasTrickName(root)) throw new Error(`${JSON.stringify(root)} has a name ending in a dot or a space, or a device name such as NUL; not labelled (w6380, w6452)`);
    const w = opts.walk(root, 'medium', found, odd);
    if (w.ok) return w.links;
  }
  if (opts.batch && opts.oneCall) {
    if (level === 'medium') return labelMediumBatched(root, account, found, odd, opts.batch, icacls);
    if (opts.fresh) return labelLowBatched(root, account, found, odd, opts, opts.batch, icacls);
  }
  return runSteps(labelTreeSteps(root, level, account, found, odd, opts), icacls);
}

/**
 * labelTreeSync, without holding the event loop (the daemon's lock and unlock of every transcript). `found`, given, gets
 * the path of each link skipped.
 */
export const labelTree = (root: string, level: 'low' | 'medium', icacls: Icacls, account = currentAccount(), found?: string[], odd?: string[], opts: LabelTreeOptions = {}): Promise<number> =>
  runStepsAsync(labelTreeSteps(root, level, account, found, odd, opts), icacls);

/**
 * Takes delete-child back from the account on folder `p` (this folder only, not inherited). A Low process that has it on a
 * folder can move a Medium child aside (the measured way `projects` itself was renamed from inside the Low `claude`, w5703)
 * and put its own in its place. Its own files still delete and rename through their own DELETE right.
 */
function* denyDeleteChildSteps(p: string, account: string | undefined): Steps<void> {
  if (!account) throw new Error(`no account to deny delete-child on ${p}`);
  const r = yield [p, '/deny', `${account}:(DC)`];
  if (r.code !== 0) throw new Error(`icacls deny delete-child on ${p}: ${r.out.trim().slice(-300)}`);
}

export function denyDeleteChildSync(p: string, icacls: IcaclsSync = realIcacls, account = currentAccount()): void {
  runSteps(denyDeleteChildSteps(p, account), icacls);
}

export const denyDeleteChild = (p: string, icacls: Icacls, account = currentAccount()): Promise<void> => runStepsAsync(denyDeleteChildSteps(p, account), icacls);

/** Removes the deny entries denyDeleteChild added. */
async function undeny(p: string, icacls: Icacls, account = currentAccount()): Promise<void> {
  if (!account) return;
  const r = await icacls([p, '/remove:d', account]);
  if (r.code !== 0) throw new Error(`icacls remove deny on ${p}: ${r.out.trim().slice(-300)}`);
}

/** The conversation a claude argv runs and where its files are or go. Undefined when the argv names no safe id. */
export interface OwnFiles {
  sid: string;
  /** `<id>.jsonl`: the one that exists (a resume, from any project folder), else where the CLI makes it (the cwd's folder). */
  file: string;
  /** `<id>\` beside it. */
  dir: string;
  /** The file exists already (a resume). */
  exists: boolean;
}

export function ownFiles(o: { args: string[]; cwd?: string; env: Record<string, string | undefined> }): OwnFiles | undefined {
  const sid = sessionIdOf(o.args);
  const home = o.env.CLAUDE_CONFIG_DIR;
  if (!sid || !home || !path.isAbsolute(home) || !o.cwd) return undefined;
  // w5616: a slot's own home (<workers' home>\ff-slots\<slot>) keeps its transcripts in the shared projects, through a
  // junction its Low worker could swap: its files are found and labelled at the shared folder's own path, never through it.
  const slotHome = path.basename(path.dirname(home)) === SLOT_HOMES_CHILD;
  const projects = path.join(slotHome ? path.dirname(path.dirname(home)) : home, 'projects');
  const slug = projectSlug(o.cwd);
  const found = findTranscript(projects, slug, sid);
  const file = found ?? path.join(projects, slug, `${sid}.jsonl`);
  return { sid, file, dir: file.slice(0, -'.jsonl'.length), exists: !!found };
}

/** Processes this host runs per conversation: its files go back to Medium when the last one has exited. */
const live = new Map<string, number>();

/** The top-level `type` of one stream-json line, or undefined when it is not JSON. */
const typeOf = (line: string): string | undefined => {
  try {
    const t = (JSON.parse(line) as { type?: unknown }).type;
    return typeof t === 'string' ? t : undefined;
  } catch {
    return undefined;
  }
};

export interface LabelSpawnerDeps {
  run?: typeof spawn;
  icacls?: IcaclsSync;
  log?: (line: string) => void;
  /** How long a new conversation's first message waits for the CLI's `initialize` answer before the file is made anyway. */
  gateMs?: number;
}

/**
 * Options.spawnClaudeCodeProcess for a Low sandbox agent with transcript labels on: the SDK's claude (the Low copy), its
 * own conversation's files labelled Low around the process, and a new conversation's file made once the CLI is past its
 * start-up check. A label it cannot set is logged; the process still starts (its own writes then fail and say so).
 */
export function lowTranscriptSpawner(d: LabelSpawnerDeps = {}) {
  const run = d.run ?? spawn;
  const icacls = d.icacls ?? realIcacls;
  const log = d.log ?? ((l: string) => console.warn(l));
  const label = (p: string, l: string, tree = false) => {
    try {
      if (hasTrickName(p)) throw new Error(`${JSON.stringify(p)} has a name ending in a dot or a space, or a device name such as NUL; not labelled (w6380, w6452)`);
      if (!tree) setLabelSync(p, l, icacls);
      else {
        const odd: string[] = [];
        if (labelTreeSync(p, l === DIR_LOW ? 'low' : 'medium', icacls, undefined, undefined, odd)) log(`transcript labels: skipped a junction or link in ${p}; it is not labelled (w5703)`);
        if (odd.length) log(oddWarning(odd.map((o) => JSON.stringify(o))));
      }
      return true;
    } catch (e) {
      log(`transcript labels: ${(e as Error).message}`);
      return false;
    }
  };
  return (o: SpawnOptions): SpawnedProcess => {
    const own0 = ownFiles(o);
    // Review w6380: a name ending in a dot or a space opens as another path. The slug and the session id never end so
    // (claudeHome.ts), so this is only a guard: such a conversation is not labelled and its own writes fail, as for a label
    // that could not be set.
    const own = own0 && hasTrickName(own0.file) ? undefined : own0;
    if (own0 && !own) log(`transcript labels: WARNING: ${JSON.stringify(own0.file)} has a name ending in a dot or a space, or a device name such as NUL; its files are not labelled (w6380, w6452)`);
    if (own) {
      const folder = path.dirname(own.file);
      const projects = path.dirname(folder);
      // The lock undone under us (`projects` moved aside and made again by a worker: it owns the Low `claude` and can take
      // the deny entry off it, measured): say so loudly; the seal still refuses a planted transcript for a sealed id.
      if (own.exists && fs.existsSync(projects) && !explicitMedium(icacls([projects]).out))
        log(`transcript labels: WARNING: ${projects} has no Medium label of its own; the transcript lock is undone, a Low worker may have replaced it (w5703)`);
      // A project folder made after the lock by a Medium process (a person's or the orchestrator's claude) has no
      // delete-child deny yet (w5774); its own folder gets one here, the daemon's start gives it to the rest.
      const made = !fs.existsSync(folder);
      if (made) fs.mkdirSync(folder, { recursive: true });
      if (made || !deniesDeleteChild(icacls([folder]).out)) {
        try {
          denyDeleteChildSync(folder, icacls);
        } catch (e) {
          log(`transcript labels: ${(e as Error).message}`);
        }
      }
      fs.mkdirSync(own.dir, { recursive: true });
      label(own.dir, DIR_LOW, true);
      if (own.exists) label(own.file, 'low');
      live.set(own.sid, (live.get(own.sid) ?? 0) + 1);
    }
    const child: ChildProcess = run(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stderr?.resume();
    let released = false;
    const release = () => {
      if (!own || released) return;
      released = true;
      const n = (live.get(own.sid) ?? 1) - 1;
      if (n > 0) return void live.set(own.sid, n);
      live.delete(own.sid);
      if (fs.existsSync(own.file)) label(own.file, 'medium');
      if (fs.existsSync(own.dir)) label(own.dir, DIR_MEDIUM, true);
    };
    child.on('exit', release);
    child.on('error', release);
    const stdout = new PassThrough();
    child.stdout!.pipe(stdout);
    if (!own || own.exists) return wrap(child, child.stdin!, stdout);

    // A new conversation: the SDK's lines pass until its first that is not a control message; that one and every later one
    // wait for the CLI's first control_response, then the file is made and they go through in order.
    let open = false;
    let held: Buffer[] | undefined;
    let partial = '';
    let seen = '';
    const make = (why: string) => {
      if (open) return;
      open = true;
      clearTimeout(timer);
      try {
        fs.writeFileSync(own.file, '', { flag: 'wx' });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') log(`transcript labels: could not make ${own.file}: ${(e as Error).message}`);
      }
      if (fs.existsSync(own.file) && !label(own.file, 'low')) log(`transcript labels: ${own.file} stays Medium (${why}); this conversation's transcript cannot be written`);
      for (const b of held ?? []) child.stdin!.write(b);
      held = undefined;
      if (ended) child.stdin!.end();
    };
    const timer = setTimeout(() => {
      log(`transcript labels: no initialize answer from claude in ${(d.gateMs ?? 60_000) / 1000}s; made ${own.file} anyway`);
      make('timeout');
    }, d.gateMs ?? 60_000);
    timer.unref?.();
    child.on('exit', () => clearTimeout(timer));
    child.stdout!.on('data', (c: Buffer) => {
      if (open) return;
      seen = (seen + c.toString()).slice(-4096);
      if (seen.split('\n').some((l) => typeOf(l) === 'control_response')) make('initialize answered');
    });
    let ended = false;
    const stdin = new Writable({
      write(chunk: Buffer, _enc, cb) {
        if (open) return void child.stdin!.write(chunk, cb);
        if (!held) {
          const text = partial + chunk.toString();
          const lines = text.split('\n');
          partial = lines.pop() ?? '';
          if (lines.every((l) => !l.trim() || typeOf(l)?.startsWith('control_'))) {
            if (lines.length) child.stdin!.write(lines.join('\n') + '\n');
            return cb();
          }
          // From the first other line on, everything waits (the rest of this chunk and the partial tail included).
          const at = lines.findIndex((l) => l.trim() && !typeOf(l)?.startsWith('control_'));
          if (at > 0) child.stdin!.write(lines.slice(0, at).join('\n') + '\n');
          held = [Buffer.from(lines.slice(at).join('\n') + '\n' + partial)];
          partial = '';
          return cb();
        }
        held.push(Buffer.from(chunk));
        cb();
      },
      final(cb) {
        ended = true;
        if (open) child.stdin!.end();
        cb();
      },
    });
    stdin.on('error', () => {});
    child.stdin!.on('error', () => {});
    return wrap(child, stdin, stdout);
  };
}

/** The SpawnedProcess the SDK reads: the child's state and events, with our stdin and stdout in front. */
function wrap(child: ChildProcess, stdin: Writable, stdout: PassThrough): SpawnedProcess {
  return {
    stdin,
    stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    get pid() {
      return child.pid;
    },
    kill: (s: NodeJS.Signals) => child.kill(s),
    on: (e: 'exit' | 'error', l: (...a: any[]) => void) => void child.on(e, l),
    once: (e: 'exit' | 'error', l: (...a: any[]) => void) => void child.once(e, l),
    off: (e: 'exit' | 'error', l: (...a: any[]) => void) => void child.off(e, l),
  } as unknown as SpawnedProcess;
}

/** The session ids on the command lines of the processes running now (`--resume`/`--session-id`); undefined if unknown. */
export async function liveSessionIds(exec: Exec): Promise<Set<string> | undefined> {
  const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Process).CommandLine'], { timeoutMs: 60_000 }).catch(() => undefined);
  if (!r || r.code !== 0) return undefined;
  return new Set([...r.stdout.matchAll(/--(?:resume|session-id)[ =]"?([A-Za-z0-9_-]{8,80})/g)].map((m) => m[1]));
}

/**
 * The project folders in `projects`: real folders only, never a junction or link, nor one whose name ends in a dot or a
 * space (review w6380: icacls would open the path without it, perhaps a junction beside it).
 */
const projectFolders = (projects: string) =>
  fs.readdirSync(projects, { withFileTypes: true }).filter((s) => !isTrickName(s.name)).map((s) => path.join(projects, s.name)).filter((p) => !isLink(p) && fs.statSync(p).isDirectory());

/** The WARNING for trick names skipped (review w6380, w6452), each quoted. */
const oddWarning = (odd: string[]) => `transcript labels: WARNING: skipped ${odd.join(', ')}: ${TRICK_WHY}; not labelled (w6380, w6452)`;

/** The names in `dir` that are trick names (review w6380, w6452), quoted for a log line. */
const trickNames = (dir: string) => fs.readdirSync(dir).filter(isTrickName).map((n) => JSON.stringify(path.join(dir, n)));

/** The conversation a transcript or conversation folder belongs to, or undefined for anything else (`memory\`, a stray). */
const conversationOf = (name: string, dir: boolean) => (dir ? (name === 'memory' ? undefined : name) : name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : undefined);

/** Whether icacls shows a deny entry with delete-child (denyDeleteChildSync's). */
export const deniesDeleteChild = (icaclsOut: string) => /\(DENY\)[^\r\n]*\bDC\b/.test(icaclsOut);

const readPins = (f: string | undefined): string[] => {
  try {
    const v = f ? (JSON.parse(fs.readFileSync(f, 'utf8')) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

export interface LockOptions {
  now?: number;
  /** A conversation written this recently stays Low at the lock, and is not taken back to Medium after (default 1 h). */
  recentMs?: number;
  /** Session ids running now (liveSessionIds); undefined: unknown, so the lock pins what was written in 3 days, and every pin is kept. */
  live?: Set<string>;
  /** Where the pinned conversations are kept between daemon starts: a file only Medium processes can write (the daemon's folder). */
  pins?: string;
  icacls?: Icacls;
  account?: string;
}

/**
 * The daemon's step at every start while the fence and the switch are on. The first time it labels `projects` Medium,
 * which every project folder and every other transcript inherits, and pins Low the conversations running now (and those
 * written in the last `recentMs`: a conversation running when the switch went on keeps appending, and agents outlive the
 * daemon, machine/agentHost.ts). The pins are kept in `pins`; at each later start a pinned conversation no longer running
 * goes back to Medium, and a project folder made since by a Medium process gets its delete-child deny (w5774). Answers false,
 * with the reason said, when the label could not be set. Never throws.
 */
export async function lockTranscripts(projects: string, exec: Exec, say: (line: string) => void, o: LockOptions = {}): Promise<boolean> {
  const account = o.account ?? currentAccount();
  const recentMs = o.recentMs ?? 3600_000;
  const now0 = o.now ?? Date.now();
  const written = (p: string, ms: number) => fs.existsSync(p) && fs.statSync(p).mtimeMs >= now0 - ms;
  // At the lock: running now, or written lately (3 days when what runs is unknown, so a long-lived agent is not cut off).
  const pin = (p: string, sid: string) => !!o.live?.has(sid) || written(p, o.live ? recentMs : 3 * 86_400_000);
  // After: a pin goes back to Medium only when it is known not to run and was not written lately.
  const keep = (p: string, sid: string) => !o.live || o.live.has(sid) || written(p, recentMs);
  const ic = o.icacls ?? icaclsOf(exec);
  try {
    fs.mkdirSync(projects, { recursive: true });
    if (isLink(projects)) throw new Error(`${projects} is a junction or link`);
    const now = await exec('icacls', [projects], { timeoutMs: 60_000 });
    if (now.code === 0 && explicitMedium(now.stdout)) {
      let denied = 0;
      for (const f of projectFolders(projects)) {
        if (deniesDeleteChild((await ic([f])).out)) continue;
        await denyDeleteChild(f, ic, account);
        denied++;
      }
      const pins = readPins(o.pins);
      const left: string[] = [];
      const inPins: string[] = [];
      let back = 0;
      for (const p of pins) {
        const dir = !p.endsWith('.jsonl');
        const sid = conversationOf(path.basename(p), dir);
        if (!sid || hasTrickName(p) || !fs.existsSync(p) || path.dirname(path.dirname(p)) !== projects) continue;
        if (keep(p, sid)) left.push(p);
        else if (isLink(p)) continue;
        else {
          if (dir) await labelTree(p, 'medium', ic, account, undefined, inPins);
          else await setLabel(p, 'medium', ic, account);
          back++;
        }
      }
      if (o.pins && left.length !== pins.length) fs.writeFileSync(o.pins, JSON.stringify(left));
      if (inPins.length) say(oddWarning(inPins.map((x) => JSON.stringify(x))));
      if (denied || back)
        say(`transcript labels: ${back} pinned conversation entr${back === 1 ? 'y' : 'ies'} no longer running labelled Medium, ${denied} new project folder${denied === 1 ? '' : 's'} given the delete-child deny; ${left.length} still pinned (w5774)`);
      return true;
    }
    let locked = 0;
    let links = 0;
    // Review w6380: never handed to icacls; said, not counted as a failure.
    const odd = trickNames(projects);
    // Every entry gets its own label: what was there before carries an explicit Low (the root's labelLow /T) that a label
    // on `projects` alone does not change (measured on the Windows CI runner).
    const slugs = projectFolders(projects);
    // Delete-child first: from the Low `claude` a Low process could otherwise move `projects` aside (measured), and on the
    // Medium folders a Low process may still hold it through the account's Full grant. First, because a DACL change on a
    // folder pushes its inheritable entries down again, the label included: with the deny on `claude` added last, the
    // Windows runner's second run found every transcript writable at Low again.
    for (const p of [path.dirname(projects), projects, ...slugs]) await denyDeleteChild(p, ic, account);
    // The folders first: once one is Medium no Low process can put a junction in it, so what is read in it next stays what it
    // is (w5774). A pinned conversation's files keep their explicit Low (the root's labelLow /T) meanwhile.
    await setLabel(projects, DIR_MEDIUM, ic, account);
    for (const folder of slugs) await setLabel(folder, DIR_MEDIUM, ic, account);
    const pins: string[] = [];
    for (const folder of slugs) {
      for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
        const p = path.join(folder, e.name);
        if (isTrickName(e.name)) {
          odd.push(JSON.stringify(p));
          continue;
        }
        if (isLink(p)) {
          links++;
          continue;
        }
        const dir = fs.statSync(p).isDirectory();
        const sid = conversationOf(e.name, dir);
        if (sid && pin(p, sid)) {
          await setLabel(p, dir ? DIR_LOW : 'low', ic, account);
          pins.push(p);
        } else {
          if (dir) {
            const inside: string[] = [];
            links += await labelTree(p, 'medium', ic, account, undefined, inside);
            odd.push(...inside.map((x) => JSON.stringify(x)));
          }
          else await setLabel(p, 'medium', ic, account);
          locked++;
        }
      }
    }
    if (o.pins) fs.writeFileSync(o.pins, JSON.stringify(pins));
    if (odd.length) say(oddWarning(odd));
    say(`transcript labels: labelled ${projects} Medium (w5703), with ${slugs.length} project folder${slugs.length === 1 ? '' : 's'} and ${locked} transcript${locked === 1 ? '' : 's'} and folders in them; ${pins.length} running or written in the last ${o.live ? `${Math.round(recentMs / 60_000)} min` : "3 days"} kept Low until they stop${links ? `; ${links} junction${links === 1 ? '' : 's'} or link${links === 1 ? '' : 's'} skipped` : ''}`);
    return true;
  } catch (e) {
    say(`transcript labels: could not label ${projects} Medium: ${(e as Error).message}; workers can still write every transcript there (the seal still refuses an edited one at resume)`);
    return false;
  }
}

/**
 * The way back (switch off, or the fence off): `projects` and everything in it Low again, explicitly, so every worker's
 * claude can write its transcript wherever an earlier lock left a Medium label. Runs only where `projects` carries the
 * explicit Medium label lockTranscripts set, and labels `projects` itself last, so a way back that fails half way is
 * tried again at the next start (w5774). Never throws.
 */
export async function unlockTranscripts(projects: string, exec: Exec, say: (line: string) => void, icacls?: Icacls, account = currentAccount(), pins?: string): Promise<void> {
  const ic = icacls ?? icaclsOf(exec);
  try {
    if (!fs.existsSync(projects) || isLink(projects)) return;
    const now = await exec('icacls', [projects], { timeoutMs: 60_000 });
    if (now.code !== 0 || !explicitMedium(now.stdout)) return;
    for (const p of [path.dirname(projects), projects, ...projectFolders(projects)]) await undeny(p, ic, account);
    const odd: string[] = [];
    const links = await labelTree(projects, 'low', ic, account, undefined, odd);
    if (odd.length) say(oddWarning(odd.map((x) => JSON.stringify(x))));
    if (pins) fs.rmSync(pins, { force: true });
    say(`transcript labels: off; labelled ${projects} and everything in it Low again (w5703)${links ? `; ${links} junction${links === 1 ? '' : 's'} or link${links === 1 ? '' : 's'} skipped` : ''}`);
  } catch (e) {
    say(`transcript labels: could not label ${projects} Low again: ${(e as Error).message}; tried again at the next start`);
  }
}

/** Whether icacls shows the object's own (not inherited) label as Medium. Exported for tests. */
export const explicitMedium = (icaclsOut: string) => /Mandatory Label\\Medium Mandatory Level:(?!\(I\))/i.test(icaclsOut);

/**
 * The daemon's check after the lock: a Low process (`lowNode`, a Low-labelled copy of node) tries to make a file in
 * `projects` and in a project folder, and to append to an existing transcript there. Answers what it met, one line.
 * `env` (w5838: bareEnv, as the copy sits in a folder workers once wrote) is all it gets; else the daemon's own.
 */
export function probeTranscriptLock(lowNode: string, projects: string, runSync = execFileSync, env?: NodeJS.ProcessEnv): string {
  try {
    return String(runSync(lowNode, ['-e', LOCK_PROBE_SCRIPT, projects], { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...(env ? { env } : {}) })).trim();
  } catch (e) {
    return `probe failed: ${(e as Error).message.slice(0, 200)}`;
  }
}

/**
 * w6479: probeTranscriptLock, its Low node run off the daemon's event loop (server/spawnThread.ts): the same script and
 * answer. A run that exits non-zero or cannot start answers `probe failed: ` and its error, as execFileSync's throw does.
 */
export function probeTranscriptLockAsync(lowNode: string, projects: string, env?: NodeJS.ProcessEnv, runAsync: typeof execFileOffThread = execFileOffThread): Promise<string> {
  return new Promise((resolve) =>
    runAsync(lowNode, ['-e', LOCK_PROBE_SCRIPT, projects], { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout) =>
      resolve(err ? `probe failed: ${err.message.slice(0, 200)}` : String(stdout).trim()),
    ),
  );
}

const LOCK_PROBE_SCRIPT = [
    "const fs=require('fs'),path=require('path');const p=process.argv[1];const out=[];",
    "const tryIt=(what,f)=>{try{f();out.push(what+' WRITTEN')}catch(e){out.push(what+' refused ('+e.code+')')}};",
    "const probe=path.join(p,'ff-lock-probe-'+process.pid+'.jsonl');tryIt('plant in projects',()=>fs.writeFileSync(probe,''));try{fs.unlinkSync(probe)}catch{}",
    "const slugs=fs.readdirSync(p,{withFileTypes:true}).filter(d=>d.isDirectory());",
    "for(const s of slugs){const f=fs.readdirSync(path.join(p,s.name)).find(n=>n.endsWith('.jsonl'));if(!f)continue;",
    "const sp=path.join(p,s.name,'ff-lock-probe-'+process.pid+'.jsonl');tryIt('plant in a project folder',()=>fs.writeFileSync(sp,''));try{fs.unlinkSync(sp)}catch{}",
    "break}",
    'console.log(out.join("; "))',
  ].join('');
