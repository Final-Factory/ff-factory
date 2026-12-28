/**
 * Git programs this daemon started and nothing waits on any more (w11147, server/gitTree.ts): the helpers of a git that ran out
 * of time, or that a daemon restart or a crash cut off. On BEAST six such helpers held 23.5 GB for up to three hours.
 *
 * What proves one abandoned, all of it, at two looks at least GRACE_MS apart and once more right before it is ended:
 * - it is a git that only reads from a remote (READS; never a push, gc, maintenance or fsmonitor, some of which outlive their
 *   starter on purpose);
 * - this daemon started it: its own environment holds FF_DAEMON_GIT with this daemon's mark (gitMark), which run() sets on the
 *   git it starts and nothing else has, and it holds no worker's session (a worker's git is machine/leftovers.ts's, once that
 *   worker is gone: its shell may still wait for one whose parent ended);
 * - its starter is gone: no process has its parent's pid, or the one that has it started later than it did (a pid used
 *   again); a parent that is itself such a git counts as gone with it. The daemon reads only the output of the git it started
 *   itself, whose parent it is, so nothing waits on one without it. Had something else ended that git first, a call may still wait
 *   for the helpers to let go of its output: that call has failed already, and ending them only lets it answer.
 * Anything that could not be read (command line, start time, environment, the parent's start time) keeps the process.
 * The end checks the start time on the open handle on Windows, so a pid used again is never hit; elsewhere it reads the
 * command line and the start time again right before the signal.
 *
 * By default a daemon only logs for its first day of looks (FIRST_DAY_LOOKS), so that every computer shows what would be ended there
 * before anything is. Looks are counted, not hours: a laptop that slept has shown nothing. The count outlives restarts.
 */
import os from 'node:os';
import { run } from '../server/proc.ts';
import { gitMark, LIST_ARGS, type AbandonedGitMode } from '../server/gitTree.ts';
import { tooNew } from '../server/gitRetention.ts';
import { deletable, leftFiles, removeLeft, isDownload, NO_DOWNLOAD } from './gitLeftFiles.ts';
import type { Proc, UnityPlatform } from './unity.ts';
import { sameRoot, type ProcEnv } from './leftovers.ts';
import { inspectProcs, type ProcFacts } from './unityReaper.ts';
import { readDaemonState, writeDaemonStateLater } from './daemonState.ts';
import { splitArgs } from './unitySlots.ts';

/** A guess with a margin: the longest a helper of an ended git was seen to take to exit by itself is a few seconds. */
export const GRACE_MS = 10 * 60_000;
export const LOOK_EVERY_MS = 5 * 60_000;
/** Said this often even when there are none, so "none" can be told from "not looking". */
export const SUMMARY_EVERY_MS = 6 * 60 * 60_000;
/** The first one, this long after the first look: daemons start again every 1 to 3 hours on a busy day, and a line only every 6 hours never came. */
export const FIRST_SUMMARY_MS = 15 * 60_000;

/** A day of looks, LOOK_EVERY_MS apart. */
export const FIRST_DAY_LOOKS = (24 * 60 * 60_000) / LOOK_EVERY_MS;

const READS = new Set(['fetch', 'fetch-pack', 'remote-http', 'remote-https', 'index-pack', 'unpack-objects', 'ls-remote', 'rev-list']);
/** Git's own options that take the next argument as their value. */
const TAKES_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--attr-source']);

/** The git subcommand a process runs when it is one of READS, else undefined. */
export function readingGit(p: Pick<Proc, 'cmd' | 'name'>): string | undefined {
  const args = splitArgs(p.cmd);
  const base = (args[0] ?? '').split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();
  const name = p.name?.replace(/\.exe$/i, '').toLowerCase();
  if (name && name !== base) return undefined;
  if (base.startsWith('git-')) return READS.has(base.slice(4)) ? base.slice(4) : undefined;
  if (base !== 'git') return undefined;
  let i = 1;
  while (i < args.length && args[i]!.startsWith('-')) i += TAKES_VALUE.has(args[i]!) ? 2 : 1;
  const sub = args[i];
  return sub && READS.has(sub) ? sub : undefined;
}

/** How often the clones are looked through for what a cut-off fetch left in them (machine/gitLeftFiles.ts). */
export const FILES_EVERY_MS = 6 * 60 * 60_000;
/** When a git ran at the delete, the next try. */
export const FILES_AGAIN_MS = 30 * 60_000;

/**
 * Whether a process is a git program, whatever it does: none may run while an unfinished pack file is deleted. Which repository one works in
 * cannot be read on every system, so any counts. Windows gives the program's name; elsewhere it is read off the start of the command line.
 */
export const isGit = (p: Pick<Proc, 'cmd' | 'name'>): boolean => (p.name ? /^git(-[\w-]+)?(\.exe)?$/i.test(p.name) : /(^|[\\/])git(-[\w-]+)?(\.exe)?(?=["\s]|$)/i.test(p.cmd.slice(0, 300)));

/** The daemon's own manager as a user service (server/machineDeployLinux.ts). */
const USER_SYSTEMD = /^(\/usr)?\/lib\/systemd\/systemd\s(.*\s)?--user(\s|$)/;

export interface AbandonedGit {
  pid: number;
  startedAt: number;
  sub: string;
  cmd: string;
}

/** The abandoned git programs among `procs`. `unread`: pids whose environment could not be read. */
export function pickAbandoned(procs: Proc[], facts: Map<number, ProcFacts>, env: Map<number, ProcEnv>, unread: Set<number>, o: { root: string; platform: UnityPlatform; self: number }): AbandonedGit[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const own = (p: Proc): boolean => {
    const e = env.get(p.pid);
    return p.pid !== o.self && !unread.has(p.pid) && !!e?.git && !e.session && !e.person && !e.ci && sameRoot(e.git, o.root, o.platform) && !!readingGit(p) && typeof facts.get(p.pid)?.startedAt === 'number';
  };
  const starterGone = (p: Proc, seen: Set<number>): boolean => {
    if (seen.has(p.pid)) return false;
    seen.add(p.pid);
    const parent = byPid.get(p.ppid);
    if (p.ppid === o.self) return false;
    // Off Windows an orphan is handed to init, or on Linux to its user's systemd, which starts no marked git itself. One handed to another process reads as having a starter, and stays.
    if (!parent || (o.platform !== 'win32' && (p.ppid === 1 || USER_SYSTEMD.test(parent.cmd)))) return true;
    const born = facts.get(parent.pid)?.startedAt;
    if (typeof born !== 'number') return false;
    // ps counts whole seconds, so only Windows' times can tell a parent's pid used again. A clock set back makes a living git younger
    // than its helper as well: one that carries a daemon's mark, or whose environment could not be read, may still be the parent.
    if (o.platform === 'win32' && born > facts.get(p.pid)!.startedAt!) return !unread.has(parent.pid) && !env.get(parent.pid)?.git;
    return own(parent) && starterGone(parent, seen);
  };
  return procs.filter((p) => own(p) && starterGone(p, new Set())).map((p) => ({ pid: p.pid, startedAt: facts.get(p.pid)!.startedAt!, sub: readingGit(p)!, cmd: p.cmd }));
}

/**
 * Why a daemon does not look at all, or undefined when it does. `leftovers: false` is no reason: the daemons of other projects run
 * with it (machine/childDaemons.ts, worker.ts --no-cleanup) because the leftover reaper acts on the whole computer. This finder takes only git
 * that carries its own daemon's mark. Daemons that share one install folder have a mark each (gitMark).
 */
export function abandonedGitNotLooked(cfg: Parameters<typeof gitMark>[0]): string | undefined {
  return gitMark(cfg) ? undefined : 'this daemon has no install folder, so its git carries no mark';
}

/** How many looks this daemon has made, kept across its restarts. */
export interface LookCount {
  read(): number;
  write(looks: number): void | Promise<void>;
}

/** The count in the daemon's own state folder, which no worker writes; one of its own for a daemon that shares its root. Not readable: none made. */
export function lookCount(cfg: { root: string; sharedRoot?: boolean; project?: string }, what: '' | '.files' = ''): LookCount {
  const name = `abandoned-git-looks${what}${cfg.sharedRoot ? `-${(cfg.project ?? 'shared').replace(/[^\w-]/g, '_')}` : ''}.json`;
  return {
    read: () => {
      try {
        const { text, old } = readDaemonState(cfg.root, name);
        const looks: unknown = old || !text ? 0 : (JSON.parse(text) as { looks?: unknown } | null)?.looks;
        return typeof looks === 'number' && Number.isInteger(looks) && looks > 0 ? looks : 0;
      } catch {
        return 0;
      }
    },
    write: (looks) => writeDaemonStateLater(cfg.root, name, `${JSON.stringify({ looks })}\n`),
  };
}

/** What a daemon counts its first day with; 'set' only when its own environment says `end`. Without a root nothing is kept: every start is a first day. */
export function firstDayCount(cfg: { root?: string; sharedRoot?: boolean; project?: string }, env: NodeJS.ProcessEnv = process.env): LookCount | 'set' {
  if (env.FF_ABANDONED_GIT === 'end') return 'set';
  return cfg.root ? lookCount({ ...cfg, root: cfg.root }) : { read: () => 0, write: () => {} };
}

export interface AbandonedGitDeps {
  platform: UnityPlatform;
  /** This daemon's mark (gitMark). */
  root: string;
  self: number;
  mode(): AbandonedGitMode;
  filesMode(): 'log' | 'delete';
  /** `end` only logs until these looks are FIRST_DAY_LOOKS. 'set': somebody set the mode, so it holds from the first look. */
  count: LookCount | 'set';
  procs(): Promise<Proc[]>;
  /** The same, read now and not from a cache; empty when it may not be whole. */
  freshProcs(): Promise<Proc[]>;
  /** Why this process cannot see every process (machine/procView.ts): a parent it cannot see would read as gone. `read`: false when it could not be told now. */
  partial(): Promise<{ why?: string; read: boolean }>;
  inspect(pids: number[]): Promise<ProcFacts[]>;
  envs(pids: number[], unread: Set<number>): Promise<Map<number, ProcEnv>>;
  /** Memory of each, in words. */
  memory(pids: number[]): Promise<Map<number, string>>;
  /** Ends each that is still the process that started then; what became of each. */
  end(gits: AbandonedGit[]): Promise<Map<number, string>>;
  /** The clones whose left-over files are this daemon's to look for. */
  clones(): Promise<string[]>;
  /** Files are only logged until these looks are FIRST_DAY_LOOKS, whatever the setting says. */
  filesCount: LookCount;
  /** The worker install folder, real or not yet; '' when there is none: then no file is deleted. */
  installRoot: string;
  /** Why a clone's files stay whatever their age: its worker is not known to this daemon's portal. Undefined: it is known. */
  stranger(clone: string): string | undefined;
  now(): number;
  log(line: string): void;
}

/** A command line for the log: no user or token of an address, and not longer than a line reads. */
const shown = (cmd: string): string => cmd.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s"']*@/gi, '$1').replace(/(authorization|extraheader)[=:\s].*/gi, '$1=...').slice(0, 200);

const GIT_RUNS = 'a git runs on this computer';

/** A daemon's first day of looks, those of earlier runs included. */
class FirstDay {
  made?: number;
  private failed = false;
  private readonly count: LookCount | 'set';
  private readonly said: (line: string) => void;
  private readonly after: () => string;
  constructor(count: LookCount | 'set', said: (line: string) => void, after: () => string) {
    this.count = count;
    this.said = said;
    this.after = after;
  }

  on(): boolean {
    if (this.count === 'set') return false;
    this.made ??= this.count.read();
    return this.made < FIRST_DAY_LOOKS;
  }

  async look(): Promise<void> {
    if (this.count === 'set' || !this.on()) return;
    this.made!++;
    try {
      await this.count.write(this.made!);
    } catch (e) {
      if (!this.failed) this.said(`abandoned git: could not keep the count of looks, so a restart starts the first day again: ${(e as Error).message.slice(0, 200)} (w11147)`);
      this.failed = true;
    }
    if (!this.on()) this.said(`abandoned git: ${this.made} looks made, a day of them: from the next one on the setting holds: ${this.after()} (w11147)`);
  }

  words(): string {
    return this.on() ? `, first day: ${this.made} of ${FIRST_DAY_LOOKS} looks` : '';
  }
}

export class AbandonedGitFinder {
  private readonly d: AbandonedGitDeps;
  private readonly first = new Map<string, number>();
  /** What was last logged of each. */
  private readonly said = new Map<string, string>();
  /** Those that ended. One that did not is tried again at the next look, and logged again only when the answer changes. */
  private readonly ended = new Set<string>();
  private busy = false;
  /** Asked until it is told, then kept: a process's integrity does not change while it runs. */
  private view?: { why?: string; read: boolean };
  private looks = 0;
  private found = 0;
  private readonly day: FirstDay;
  private readonly filesDay: FirstDay;
  /** What was last said of each left-over file. */
  private filesTold = new Map<string, string>();
  private summaryAt?: number;
  private filesAt?: number;
  private filesSaid = 'left-over files not looked for yet';

  constructor(d: AbandonedGitDeps) {
    this.d = d;
    this.day = new FirstDay(d.count, d.log, d.mode);
    this.filesDay = new FirstDay(d.filesCount, d.log, () => `files ${d.filesMode()}`);
  }

  private async pick(): Promise<AbandonedGit[]> {
    const { platform, root, self } = this.d;
    const procs = await this.d.procs();
    const gits = procs.filter((p) => readingGit(p));
    if (!gits.length) return [];
    const unread = new Set<number>();
    const pids = [...new Set(gits.flatMap((p) => [p.pid, p.ppid]))].filter((p) => p > 0);
    // The parents' too: pickAbandoned tells by it a pid used again from a parent the clock made look younger.
    const env = await this.d.envs(pids, unread);
    const facts = new Map((await this.d.inspect(pids)).map((f) => [f.pid, f]));
    return pickAbandoned(procs, facts, env, unread, { root, platform, self });
  }

  /** One look. A failed listing ends nothing and says so. */
  async tick(): Promise<void> {
    const set = this.d.mode();
    if (set === 'off' || this.busy) return;
    this.busy = true;
    try {
      if (!this.view?.read) {
        const was = this.view?.why;
        this.view = await this.d.partial();
        if (was && !this.view.why) this.d.log('abandoned git: the process list can be read now, so it looks from here on (w11147)');
        if (this.view.why && this.view.why !== was) this.d.log(`abandoned git: not looked for: ${this.view.why}${this.view.read ? '' : '; asked again at each look'} (w11147)`);
      }
      if (this.view.why) return;
      const now = this.d.now();
      const first = this.day.on();
      const mode = first ? 'log' : set;
      const all = await this.pick();
      this.looks++;
      const dayWords = this.day.words();
      await this.day.look();
      const key = (g: AbandonedGit): string => this.keyOf(g);
      const here = new Set(all.map(key));
      for (const k of this.first.keys()) if (!here.has(k)) this.first.delete(k);
      for (const known of [this.said, this.ended]) for (const k of known.keys()) if (!here.has(k)) known.delete(k);
      for (const g of all) if (!this.first.has(key(g))) this.first.set(key(g), now);
      const due = all.filter((g) => now - this.first.get(key(g))! >= GRACE_MS && !(mode === 'end' ? this.ended : this.said).has(key(g)));
      if (due.length) await this.act(due, mode, now);
      if (this.filesAt === undefined || now - this.filesAt >= FILES_EVERY_MS) await this.files(now);
      // Counted only while the files' last look is not overdue: a computer where a git always runs shows nothing new.
      if (this.filesAt !== undefined && now - this.filesAt < FILES_EVERY_MS) await this.filesDay.look();
      this.summaryAt ??= now - SUMMARY_EVERY_MS + FIRST_SUMMARY_MS;
      if (now - this.summaryAt >= SUMMARY_EVERY_MS) {
        this.d.log(`abandoned git: ${this.looks} look(s), ${this.found} found since the last such line; ${this.filesSaid} (${mode}${dayWords}, files ${this.d.filesMode()}${this.filesDay.words()}, w11147)`);
        this.looks = this.found = 0;
        this.summaryAt = now;
      }
    } catch (e) {
      this.d.log(`abandoned git: could not look, so nothing was ended: ${(e as Error).message.slice(0, 200)} (w11147)`);
    } finally {
      this.busy = false;
    }
  }

  /** Why no file may be deleted now. */
  private async hold(clone: string): Promise<string | undefined> {
    const why = this.d.stranger(clone);
    if (why) return why;
    const procs = await this.d.freshProcs();
    if (!procs.length) return 'the processes could not be read';
    return procs.some(isGit) ? GIT_RUNS : undefined;
  }

  /** What cut-off fetches left in the clones. Not while any git reads from a remote: the look is tried again at the next tick. */
  private async files(now: number): Promise<void> {
    const procs = await this.d.procs();
    if (!procs.length || procs.some((p) => readingGit(p) || (/^git/i.test(p.name ?? '') && (!p.cmd || p.cmd === p.name)))) return;
    this.filesAt = now;
    const remove = this.d.filesMode() === 'delete' && !this.filesDay.on();
    const pids = new Set(procs.map((p) => p.pid));
    const o = { now, host: os.hostname(), alive: (pid: number) => pids.has(pid) };
    const clones = await this.d.clones();
    const told = new Map<string, string>();
    let files = 0;
    let gone = 0;
    let unread = 0;
    let again = false;
    for (const clone of clones) {
      try {
        const left = await leftFiles(clone, o);
        files += left.length;
        const why = left.length ? this.d.stranger(clone) : undefined;
        const did = left.length && remove ? await removeLeft(clone, left, { now, host: o.host, root: this.d.installRoot, hold: () => this.hold(clone) }) : undefined;
        for (const f of left) {
          const what = did?.get(f.path) ?? (!deletable(clone, f) ? 'kept: only unfinished pack files are deleted' : why ? `kept: ${why}` : (tooNew(f.made, now) ?? ((await isDownload(f.path).catch(() => false)) ? 'would be deleted' : NO_DOWNLOAD)));
          if (what === 'deleted') gone++;
          if (what === `kept: ${GIT_RUNS}`) again = true;
          told.set(f.path, what);
          if (this.filesTold.get(f.path) !== what) this.d.log(`abandoned git: ${what}: ${f.path}, ${Math.round(f.bytes / 1024 ** 2)} MB, ${deletable(clone, f) ? `made ${f.made === undefined ? 'at a time not known' : new Date(f.made).toISOString()}, ` : ''}untouched since ${new Date(f.at).toISOString()} (w11147)`);
        }
      } catch (e) {
        unread++;
        this.d.log(`abandoned git: could not look through ${clone}: ${(e as Error).message.slice(0, 200)} (w11147)`);
      }
    }
    this.filesTold = told;
    if (again) this.filesAt = now - FILES_EVERY_MS + FILES_AGAIN_MS;
    this.filesSaid = `${files} left-over file(s) in ${clones.length} clone(s) at ${new Date(now).toISOString()}${gone ? `, ${gone} of them deleted then` : ''}${again ? `, some kept as ${GIT_RUNS}` : ''}${unread ? `, ${unread} not readable` : ''}`;
  }

  /** ps rounds a start to a second, one way or the other: off Windows a process is told by its pid and command line. */
  private keyOf(g: AbandonedGit): string {
    return this.d.platform === 'win32' ? `${g.pid}:${g.startedAt}` : `${g.pid}:${g.cmd}`;
  }

  private async act(due: AbandonedGit[], mode: AbandonedGitMode, now: number): Promise<void> {
    const mb = await this.d.memory(due.map((g) => g.pid)).catch(() => new Map<number, string>());
    let did: Map<number, string> | undefined;
    if (mode === 'end') {
      // Once more, right before: what is no longer proved abandoned stays. The process list may be a few seconds old; starts and environments are read anew.
      const still = new Set((await this.pick()).map((g) => this.keyOf(g)));
      const sure = due.filter((g) => still.has(this.keyOf(g)));
      did = sure.length ? await this.d.end(sure) : new Map();
    }
    for (const g of due) {
      const k = this.keyOf(g);
      const size = mb.get(g.pid) ?? 'memory not read';
      const what = did ? (did.get(g.pid) ?? 'kept: not proved abandoned at the last look') : 'would be ended';
      if (/^(ended|gone already)$/.test(what)) this.ended.add(k);
      const was = this.said.get(k);
      if (was === undefined) this.found++;
      this.said.set(k, what);
      if (was === what) continue;
      this.d.log(`abandoned git: ${what}: ${g.sub} pid ${g.pid}, started ${new Date(g.startedAt).toISOString()} (${Math.round((now - g.startedAt) / 60_000)} min ago), ${size}: ${shown(g.cmd)} (w11147)`);
    }
  }
}

/** The real computer's hands for memory and ending. A git reading a large pack holds most of it mapped: in RAM, but not private. */
export async function memoryOf(platform: UnityPlatform, pids: number[]): Promise<Map<number, string>> {
  const ids = pids.map((p) => Math.trunc(p));
  const r =
    platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $([long]($_.WorkingSet64 / 1KB)) $([long]($_.PrivateMemorySize64 / 1KB))" }`], { timeoutMs: 60_000 })
      : await run('ps', ['-o', 'pid=,rss=', '-p', ids.join(',')], { timeoutMs: 15_000 });
  const mb = (kb: string): number => Math.round(Number(kb) / 1024);
  return new Map([...r.stdout.matchAll(/^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/gm)].map((m) => [Number(m[1]), `${mb(m[2]!)} MB in RAM${m[3] ? ` (${mb(m[3])} MB private)` : ''}`]));
}

/** What endGits reads of a process right before it signals it, off Windows. */
export interface EndReads {
  /** Its command line; empty when it is gone or not readable. */
  command: (pid: number) => Promise<string>;
  inspect: (pids: number[]) => Promise<ProcFacts[]>;
}
export const endReads = (platform: UnityPlatform): EndReads => ({
  command: async (pid) => (await run('ps', ['-ww', '-o', 'command=', '-p', String(Math.trunc(pid))], { timeoutMs: 15_000 })).stdout,
  inspect: (pids) => inspectProcs(platform, pids),
});

export async function endGits(platform: UnityPlatform, gits: AbandonedGit[], read: EndReads = endReads(platform)): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (platform === 'win32') {
    const r = await run('powershell.exe', LIST_ARGS, { timeoutMs: 60_000, env: { ...process.env, FF_END_LIST: gits.map((g) => `${Math.trunc(g.pid)}:${Math.trunc(g.startedAt)}`).join(',') } });
    for (const m of r.stdout.matchAll(/^(\d+) (.+?)\r?$/gm)) out.set(Number(m[1]), m[2]!);
    for (const g of gits) if (!out.has(g.pid)) out.set(g.pid, `not ended (${r.code}): ${r.stderr.trim().slice(0, 100)}`);
    return out;
  }
  const words = (s: string): string => s.replace(/\s+/g, ' ').trim();
  for (const g of gits) {
    const now = words(await read.command(g.pid));
    if (now !== words(g.cmd)) {
      out.set(g.pid, now ? 'kept: another process has its pid now' : 'gone already, or not readable');
      continue;
    }
    // ps counts whole seconds, one way or the other at each of the two reads.
    const born = (await read.inspect([g.pid]))[0]?.startedAt;
    if (typeof born !== 'number' || Math.abs(born - g.startedAt) > 3_000) {
      out.set(g.pid, 'kept: another process has its pid now, or its start could not be read');
      continue;
    }
    try {
      process.kill(g.pid, 'SIGTERM');
      out.set(g.pid, 'asked to end');
    } catch (e) {
      out.set(g.pid, (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone already' : `not ended: ${(e as Error).message}`);
    }
  }
  return out;
}
