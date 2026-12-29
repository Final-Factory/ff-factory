import fs from 'node:fs';
import path from 'node:path';
import { dataFile, realGit, type GitRun } from './lightFolders.ts';
import { within as pathIn } from '../server/cleanup.ts';
import { offLoop } from '../server/fsChecks.ts';
import { startCheck } from '../server/startChecks.ts';
import { unknownWorkerWhy } from '../server/knownWorker.ts';

/**
 * w11563: whose work a sandbox may hold. Two portals can use one computer, each knowing only its own workers, so a stopped worker of the
 * other one left a sandbox that read as free: the next worker was put on top of its untracked and ignored files, and a delete took them.
 * Beside the sandboxes is a folder of notes per sandbox, one file per worker that ran there, which every daemon on the computer reads and
 * writes. While one of them is unknown to this portal (or nobody can say who was there), the sandbox is kept unless nothing of theirs runs
 * and git shows nothing there that is unsaved. A file per worker, so two daemons that write at once never lose each other's.
 */
const NOTES = '.ff-workers';
/** Noted for the worker of a sandbox nobody had a record of. It is unknown to every portal. */
export const UNRECORDED = 'unrecorded';
/** Beside the notes of a folder that was new or empty when they began: they name everyone whose files can be there (w11147). */
const WHOLE = 'whole';
/** How long one look at the files is believed, for what the portal is told; a start, a switch, a save and a delete always look again. */
const LOOK_MS = 10 * 60_000;
/** Each daemon notes its running workers again every 30 s; one noted this lately may still run, or be about to start. */
const LIVE_MS = 5 * 60_000;
/** A held claim's file is touched every CLAIM_TOUCH_MS; one this old was left by a crash, and its pid is another program's now. */
const CLAIM_STALE_MS = 30 * 60_000;
const CLAIM_TOUCH_MS = 30_000;

export interface Place {
  id: string;
  path: string;
  /** A light agent folder: its own checks say what is unsaved there (machine/lightFolders.ts); only who was there is noted. */
  light?: boolean;
}

export interface SandboxWorkersDeps {
  /** w11567: this daemon's own scope, noted with each worker it runs. */
  scope?(): string;
  places(): Place[];
  /** Why this portal does not know worker `id`, or undefined when it does. */
  stranger(id: string): string | undefined;
  /** Where the sandbox has no note: the workers this daemon remembers there, and when each was last known to be (ms). */
  remembered(sandbox: string): Map<string, number>;
  /** w11820: the same, with what it needs from the disk read off the event loop. */
  rememberedSoon?(): Promise<(sandbox: string) => Map<string, number>>;
  /** A process of an unknown worker other than `but` that runs in the sandbox, in words. */
  running(sandbox: string, but?: string): string | undefined;
  /** A process that names a path in the sandbox, in words, asked while an unknown worker is noted there. Throws when they cannot be read. */
  processIn(sandbox: string, dir: string): Promise<string | undefined>;
  /** The folder worker `id`'s agent host has or will have: its host.json says whether it runs. */
  hostDir(id: string): string | undefined;
  alive(pid: number): boolean;
  /** What a sandbox is kept for has changed: tell the portal. */
  changed(): void;
  log(line: string): void;
  git?: GitRun;
  /** Tests: renewNote in place of the file-check thread's. */
  renew?(dir: string, worker: string, note: Note): Promise<boolean>;
  now?(): number;
}

const notesDir = (dir: string) => path.join(path.dirname(path.resolve(dir)), NOTES, path.basename(path.resolve(dir)));
const noteFile = (dir: string, worker: string) => path.join(notesDir(dir), `${encodeURIComponent(worker)}.json`);
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** The workers noted at `dir`, or undefined when there is no note. Notes that cannot be read name a worker nobody has a record of. */
export function workersNoted(dir: string): string[] | undefined {
  try {
    return fs.readdirSync(notesDir(dir)).flatMap((n) => (n.endsWith('.json') ? [decodeURIComponent(n.slice(0, -5))] : []));
  } catch (e) {
    return codeOf(e) === 'ENOENT' ? undefined : [UNRECORDED];
  }
}

/** Every worker `dir` ever had, or undefined: notes that were begun from a daemon's memory may lack a worker it has forgotten. */
export function everyWorkerNoted(dir: string): string[] | undefined {
  const noted = workersNoted(dir);
  return noted && !noted.includes(UNRECORDED) && fs.existsSync(path.join(notesDir(dir), WHOLE)) ? noted : undefined;
}

/**
 * w11147: why nothing git left in `clone` may be deleted, or undefined when every worker noted in its light folder is one this portal
 * knows (`knows`). Stricter than a sandbox's reuse: a folder nobody is noted in, and a worker that left only commits, count too.
 * `lights`: the light folders this daemon lists. `held`: another project's daemon has a worker in this one, or may have.
 */
export function cloneStranger(clone: string, lights: { id: string; path: string }[], knows: (id: string) => boolean, held: (id: string) => boolean): string | undefined {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const at = real(clone);
  const home = at && lights.find((l) => ((r) => r !== undefined && pathIn(at, r))(real(l.path)));
  if (!home) return 'it is in no agent folder this computer lists';
  if (held(home.id)) return `agent folder ${home.id} is, or may be, in use by another project's worker on this computer`;
  const noted = everyWorkerNoted(home.path);
  if (!noted?.length) return 'nobody recorded which worker it belongs to';
  const strange = noted.filter((id) => !knows(id));
  return strange.length ? unknownWorkerWhy(strange.sort().join(', ')) : undefined;
}

export interface Note {
  /** Its agent host's folder. */
  host?: string;
  /** When its daemon last saw it running (ms). */
  at: number;
  /** w11567: whose daemon saw it run ('hub' or the project); missing: noted by older code, or from memory (machine/scopeLabel.ts). */
  scope?: string;
  /** A look since found none of its files there, only what a delete would lose (onlyIn): whoever works there may go on. */
  clean?: boolean;
}

function readNote(dir: string, worker: string): Note | undefined {
  try {
    return JSON.parse(fs.readFileSync(noteFile(dir, worker), 'utf8')) as Note;
  } catch {
    return undefined;
  }
}

/** What `unknown` reads of a sandbox: the workers noted there, and those of them that left nothing but what a delete would lose. */
export interface WorkerNotes {
  noted?: string[];
  clean: string[];
}
export function workerNotes(dir: string): WorkerNotes {
  const noted = workersNoted(dir);
  return { noted, clean: (noted ?? []).filter((w) => !!readNote(dir, w)?.clean) };
}

/** A JSON file as read: what it says, or that it is there and could not be read; neither when it is gone. */
export interface Seen<T> {
  is?: T;
  bad?: true;
}
function seen<T extends object>(file: string): Seen<T> {
  try {
    const is = JSON.parse(fs.readFileSync(file, 'utf8')) as T | null;
    return is && typeof is === 'object' ? { is } : { bad: true };
  } catch (e) {
    return codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR' ? {} : { bad: true };
  }
}
type HostPid = { pid?: number };
const hostSeen = (note: Note) => seen<HostPid>(path.join(note.host!, 'host.json'));

/** w11820: all that `unknown`, `running` and `kept` read of a sandbox, read at once off the event loop (SandboxWorkers.over). */
export interface NotesLook extends WorkerNotes {
  notes: Record<string, Seen<Note>>;
  /** The host.json each note names, by worker. */
  hosts: Record<string, Seen<HostPid>>;
}
export function notesLook(dir: string): NotesLook {
  const noted = workersNoted(dir);
  const notes = Object.fromEntries((noted ?? []).map((w) => [w, seen<Note>(noteFile(dir, w))]));
  return {
    noted,
    clean: (noted ?? []).filter((w) => !!notes[w].is?.clean),
    notes,
    hosts: Object.fromEntries(Object.entries(notes).flatMap(([w, n]) => (n.is?.host ? [[w, hostSeen(n.is)]] : []))),
  };
}

const isEmpty = (dir: string) => {
  try {
    return !fs.readdirSync(dir).length;
  } catch (e) {
    return codeOf(e) === 'ENOENT';
  }
};

function writeNote(file: string, note: Note): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(note));
  fs.renameSync(tmp, file);
}

/**
 * Worker `worker`, whose note is at `dir`, still runs there: its note anew. False when there is no such note, and none is made: the
 * sandbox was deleted or renamed since it was asked. Called on the file-check thread (w11778), beside this process's own writeNote.
 */
export function renewNote(dir: string, worker: string, note: Note): boolean {
  const file = noteFile(dir, worker);
  const tmp = `${file}.${process.pid}.again.tmp`;
  const is = readNote(dir, worker);
  if (!is && !fs.existsSync(file)) return false;
  if (is && is.at > note.at && is.at <= Date.now()) return true; // noted since this was asked
  fs.writeFileSync(tmp, JSON.stringify(note));
  fs.renameSync(tmp, file);
  return true;
}

/** Note `workers` at `dir`, whose notes are made in one step: a folder half written would say that nobody else was there. */
export function writeWorkers(dir: string, workers: string[], note: Note | ((worker: string) => Note) = { at: 0 }): void {
  const of = (w: string) => (typeof note === 'function' ? note(w) : note);
  const to = notesDir(dir);
  if (!fs.existsSync(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const made = fs.mkdtempSync(path.join(path.dirname(to), '.new-'));
    for (const w of workers) fs.writeFileSync(path.join(made, `${encodeURIComponent(w)}.json`), JSON.stringify(of(w)));
    try {
      return fs.renameSync(made, to);
    } catch (e) {
      fs.rmSync(made, { recursive: true, force: true });
      if (!fs.existsSync(to)) throw e;
    }
  }
  for (const w of workers) writeNote(noteFile(dir, w), of(w));
}

/** Unity's own folders at a project's top. What a worker saved into one goes at its top, so a data file there still counts. */
const UNITY = new Set(['library', 'temp', 'obj', 'logs', 'usersettings']);
const UNITY_FILES = new Set(['lastscenemanagersetup.txt', 'editorinstance.json']);
const REMADE_DIR = new Set(['__pycache__', '.vs', '.idea']);
const REMADE_FILE = /\.(csproj|sln|slnx|pyc|user)$|^(\.ds_store|thumbs\.db|desktop\.ini|fmod_editor\.log|\.unity-mcp-session-status\.json|\.ff-local-automation-status\.json)$/i;

async function ignoredUnsaved(dir: string, file: string): Promise<string[]> {
  const parts = file.split('/').filter(Boolean);
  if (parts.some((p) => REMADE_DIR.has(p.toLowerCase())) || REMADE_FILE.test(parts.at(-1)!)) return [];
  if (!UNITY.has(parts[0].toLowerCase())) return [file];
  const own = (name: string) => dataFile(name) && !/\.log$/i.test(name) && !UNITY_FILES.has(name.toLowerCase());
  if (parts.length > 1) return parts.length === 2 && !file.endsWith('/') && own(parts[1]) ? [file] : [];
  const inside = await fs.promises.readdir(path.join(dir, file), { withFileTypes: true }).catch(() => undefined);
  if (!inside) return [`${file} (unreadable)`];
  const clone = (at: string) => fs.existsSync(path.join(dir, at, '.git'));
  return [
    ...inside.filter((n) => !n.isDirectory() && own(n.name)).map((n) => `${file}${n.name}`),
    ...[file, ...inside.filter((n) => n.isDirectory()).map((n) => `${file}${n.name}/`)].filter(clone).map((at) => `${at} (a git checkout)`),
  ];
}

/**
 * What of the checkout at `dir` would be lost or mixed with another worker's work, in words: uncommitted changes, untracked files,
 * and commits no branch holds. Ignored files stay where they are when the next worker starts, so only a delete counts them (onlyIn).
 * What cannot be read counts as unsaved, and so does a submodule with anything in it: git would read that repository's own config,
 * which may name a program to run.
 */
export async function unsavedIn(dir: string, git: GitRun = realGit): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const status = await git(dir, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--no-renames', '--untracked-files=normal', '--ignore-submodules=dirty', '-z']);
  if (status.code !== 0) return ['git could not say what is unsaved there'];
  const found = status.stdout.split('\0').filter(Boolean).map((l) => l.slice(3));
  const flags = await git(dir, ['ls-files', '-v', '-s', '-z']);
  if (flags.code !== 0) found.push('files git could not list');
  else
    for (const l of flags.stdout.split('\0')) {
      const [, flag, mode, file] = /^(\S) (\d+) \S+ \d\t(.*)$/s.exec(l) ?? [];
      if (!file) continue;
      const at = path.join(dir, file);
      if (mode === '160000') {
        if (await holdsAnything(at)) found.push(`${file} (a submodule)`);
      } else if (/[a-zS]/.test(flag) && fs.existsSync(at)) found.push(`${file} (git ignores changes to it)`);
    }
  return [...found, ...(await listed(dir, git, 'commit(s) on no branch', ['rev-list', '--max-count=50', 'HEAD', '--not', '--branches', '--remotes']))];
}

const holdsAnything = (at: string) =>
  fs.promises.readdir(at).then(
    (n) => n.length > 0,
    (e: NodeJS.ErrnoException) => e.code !== 'ENOENT',
  );

async function listed(dir: string, git: GitRun, what: string, args: string[]): Promise<string[]> {
  const r = await git(dir, args);
  if (r.code !== 0) return [`${what} git could not list`];
  const n = r.stdout.split('\n').filter(Boolean).length;
  return n ? [`${n} ${what}`] : [];
}

/** The ignored files at `dir` that nothing makes again, by name (onlyIn). */
export async function ignoredIn(dir: string, git: GitRun = realGit): Promise<string[]> {
  const status = await git(dir, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--no-renames', '--ignored', '--untracked-files=normal', '--ignore-submodules=dirty', '-z']);
  if (status.code !== 0) return ['ignored files git could not list'];
  const found: string[] = [];
  for (const l of status.stdout.split('\0')) if (l.startsWith('!! ')) found.push(...(await ignoredUnsaved(dir, l.slice(3))));
  return found;
}

/**
 * What only this checkout holds, which its deletion would lose and a switch would not: ignored files nothing makes again (every used
 * sandbox of the game has some: sound banks, screenshots, editor settings; w11545), commits on no remote, and stashes.
 */
export async function onlyIn(dir: string, git: GitRun = realGit): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  return [
    ...(await ignoredIn(dir, git)),
    ...(await listed(dir, git, 'commit(s) on no remote', ['rev-list', '--max-count=50', 'HEAD', '--branches', '--not', '--remotes'])),
    ...(await listed(dir, git, 'stash(es)', ['stash', 'list', '--format=%H'])),
  ];
}

export class SandboxWorkers {
  private readonly d: SandboxWorkersDeps;
  /** The last look at each sandbox's files; `why` is unset when nothing there was unsaved. */
  private readonly looks = new Map<string, { at: number; who: string; why?: string }>();
  /** The sandboxes an operation of this daemon holds now, by their claim file, and how many hold each. */
  private readonly held = new Map<string, number>();
  /** The sandboxes whose note could not be written, said once each. */
  private readonly unwritten = new Set<string>();
  /** The running workers whose note is being written again now (stillRuns). */
  private readonly renewing = new Set<string>();
  private looking?: Promise<void>;
  /** w11820: the notes read off the event loop for the judgement that runs now (over), by folder. */
  private read?: ReadonlyMap<string, NotesLook>;
  private readRemembered?: (sandbox: string) => Map<string, number>;
  /** Counts the times this daemon changed who is noted anywhere: notes read before the last one are read again. */
  private changes = 0;

  constructor(d: SandboxWorkersDeps) {
    this.d = d;
  }

  /**
   * w11820: run `f`, one synchronous step, over the notes at `dirs` as read off the event loop just now: `unknown`, `running`, `kept` and
   * `notedIn` in it read nothing. Notes this daemon changed during the read are read again, twice at most; then `f` reads them itself.
   * `also` is what else `f` needs read, each time anew.
   */
  async over<T>(dirs: () => string[], f: () => T, also?: () => Promise<unknown>): Promise<T> {
    let read: Map<string, NotesLook> | undefined;
    let remembered: ((sandbox: string) => Map<string, number>) | undefined;
    try {
      for (let tries = 0; tries < 3 && !read; tries++) {
        await also?.();
        const at = this.changes;
        const got = await Promise.all([...new Set(dirs())].map(async (dir) => [dir, await startCheck('notes', 'notesLook', dir)] as const));
        if (got.some(([, l]) => !l.noted)) remembered = await this.d.rememberedSoon?.();
        if (at === this.changes) read = new Map(got);
      }
    } catch (e) {
      this.d.log(`notes of workers: could not be read off the event loop, so they are read on it: ${(e as Error).message}`);
    }
    const was = [this.read, this.readRemembered] as const;
    this.read = read;
    this.readRemembered = remembered;
    try {
      return f();
    } finally {
      [this.read, this.readRemembered] = was;
    }
  }

  /** workersNoted, of the read of `over` in one. */
  notedIn(dir: string): string[] | undefined {
    const r = this.read?.get(dir);
    return r ? r.noted : workersNoted(dir);
  }

  private noteAt(dir: string, worker: string): Seen<Note> {
    const r = this.read?.get(dir);
    return r ? (r.notes[worker] ?? {}) : seen<Note>(noteFile(dir, worker));
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private place(id: string) {
    return this.d.places().find((p) => p.id === id);
  }

  private strange(w: string) {
    return w === UNRECORDED || !!this.d.stranger(w);
  }

  /**
   * The unknown workers whose files may be in the sandbox, in words, or undefined when this portal knows everyone who was there.
   * `gone`: those too who left nothing but what a delete would lose (onlyIn). `but`: a worker not to count, the one that asks.
   */
  unknown(id: string, gone = false, but?: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    return this.unknownOf(id, this.read?.get(p.path) ?? workerNotes(p.path), gone, but);
  }

  private unknownOf(id: string, { noted, clean }: WorkerNotes, gone = false, but?: string): string | undefined {
    const all = noted ?? [...(this.readRemembered ?? this.d.remembered)(id).keys()];
    const who = all.filter((w) => w !== but && (gone || !noted || !this.strange(w) || !clean.includes(w)));
    const strange = who.filter((w) => w !== UNRECORDED && this.strange(w)).sort();
    if (strange.length) return `worker ${strange.join(', ')}, which this computer's portal does not know`;
    return who.includes(UNRECORDED) || (!noted && !all.length) ? 'a worker nobody has a record of' : undefined;
  }

  /** An unknown worker that runs in the sandbox now, in words: one this daemon sees, or one another daemon here noted. */
  running(id: string, but?: string): string | undefined {
    const seen = this.d.running(id, but);
    if (seen) return seen;
    const p = this.place(id);
    const runs = p && this.notedIn(p.path)?.find((w) => w !== UNRECORDED && w !== but && this.strange(w) && this.notedRunning(p.path, w));
    return runs && `agent ${runs}, which this computer's portal does not know, runs there, or did minutes ago; it is left running (w11563)`;
  }

  private notedRunning(dir: string, worker: string): boolean {
    const { is: note, bad } = this.noteAt(dir, worker);
    if (!note) return !!bad;
    if (this.now() - note.at < LIVE_MS) return true;
    if (!note.host) return false;
    const host = this.read?.get(dir)?.hosts[worker] ?? hostSeen(note);
    return host.is ? typeof host.is.pid !== 'number' || this.d.alive(host.is.pid) : !!host.bad;
  }

  /** Why the sandbox is not free, by the last look at it. A sandbox not looked at yet is kept. */
  kept(id: string): string | undefined {
    const who = this.unknown(id);
    if (!who || this.place(id)?.light) return undefined;
    const running = this.running(id);
    if (running) return running;
    const last = this.looks.get(id);
    const dir = this.place(id)!.path;
    const back = last && this.notedIn(dir)?.some((w) => this.strange(w) && (this.noteAt(dir, w).is?.at ?? 0) > last.at);
    return last?.who === who && !back ? last.why : `it may hold work of ${who}, and has not been looked at yet`;
  }

  /** kept(), from a look at the processes and the files now. `gone`: the sandbox's folder is to be deleted. */
  async check(id: string, gone = false): Promise<string | undefined> {
    const p = this.place(id);
    const running = this.running(id);
    if (running) return running;
    const who = this.unknown(id, gone);
    if (!p || !who || p.light) return undefined;
    const since = this.now();
    const found = await this.found(id, p.path).catch((e: Error) => [`it could not be read (${e.message})`]);
    const only = found.length ? [] : await onlyIn(p.path, this.d.git).catch((e: Error) => [`it could not be read (${e.message})`]);
    const why = this.say(who, found);
    const files = this.unknown(id);
    if (files) this.told(id, { at: this.now(), who: files, ...(why ? { why } : {}) });
    const began = this.running(id);
    if (began) return began;
    if (!found.length) await this.alone(id, async () => this.settle(id, p.path, since, only.length > 0)).catch((e: Error) => this.d.log(`${p.path}: could not note that nothing of an unknown worker is left there: ${e.message}`));
    return why ?? (gone ? this.say(who, only) : undefined);
  }

  /** What a look now finds in the sandbox that the next worker would lose or mix with its own: a program at work there, or unsaved files. */
  async left(id: string): Promise<string[]> {
    const p = this.place(id);
    return p ? this.found(id, p.path) : ['this computer does not list it'];
  }

  private async found(id: string, dir: string): Promise<string[]> {
    const process = await this.d.processIn(id, dir);
    return process ? [process] : unsavedIn(dir, this.d.git);
  }

  private say(who: string, files: string[]) {
    return files.length
      ? `it may hold unsaved work of ${who}: ${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}. Nothing was changed. Commit and push it, or move it out of the sandbox, then ask again (w11563)`
      : undefined;
  }

  /**
   * Nothing of the unknown workers runs or is left at `dir`: forget them, but none that was noted again since the look began. `only`: they
   * left what a delete would lose, so they are kept in mind for one.
   */
  private settle(id: string, dir: string, since: number, only: boolean): void {
    this.changes++;
    if (!workersNoted(dir)) {
      return only ? this.note({ id, path: dir }, true) : writeWorkers(dir, []);
    }
    for (const w of workersNoted(dir)!) {
      const file = noteFile(dir, w);
      if (!this.strange(w) || fs.statSync(file).mtimeMs >= since - 2000) continue;
      if (only) writeNote(file, { at: 0, ...readNote(dir, w), clean: true });
      else fs.rmSync(file, { force: true });
    }
  }

  private told(id: string, look: { at: number; who: string; why?: string }) {
    const before = this.looks.get(id);
    this.looks.set(id, look);
    if (before && before.who === look.who && before.why === look.why) return;
    this.d.log(look.why ? `sandbox ${id} is kept, and is not free: ${look.why}` : `sandbox ${id}: ${look.who} may have worked there, and left nothing unsaved: it is free`);
    this.d.changed();
  }

  /** Look at each sandbox whose last look is old. One round at a time. */
  look(): Promise<void> {
    this.looking ??= (async () => {
      for (const p of this.d.places()) {
        if (p.light) continue;
        // w11807: asked every 30 s for every sandbox, so its notes are read off the event loop.
        const who = this.unknownOf(p.id, await startCheck('notes', 'workerNotes', p.path));
        const last = this.looks.get(p.id);
        if (who && !(last?.who === who && this.now() - last.at < LOOK_MS)) await this.check(p.id);
      }
    })()
      .catch((e: Error) => this.d.log(`sandboxes of unknown workers: the look failed: ${e.message}`))
      .finally(() => (this.looking = undefined));
    return this.looking;
  }

  /**
   * Why worker `session` may not start in the sandbox, by the last look at it: an unknown worker runs there or may have left files there,
   * though `session` was there before. Not where `session` was there last: what is there it had already. A light folder is looked at by no
   * one, so there only an empty one passes.
   */
  startRefusal(id: string, session: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const who = this.lastThere(p.path, session) ? undefined : this.unknown(id, false, session);
    const left = who && (p.light ? (isEmpty(p.path) ? undefined : `it may hold work of ${who}`) : this.kept(id));
    const why = this.claimedBy(p.path) ?? this.running(id, session) ?? left;
    return why && `sandbox ${id} is not free: ${why}`;
  }

  private lastThere(dir: string, session: string): boolean {
    const mine = readNote(dir, session)?.at;
    return mine !== undefined && workersNoted(dir)!.every((w) => w === session || !this.strange(w) || (readNote(dir, w)?.at ?? Infinity) < mine);
  }

  /**
   * Worker `session` runs in the sandbox now, or is about to start there. Called before anything else records it, so that a sandbox
   * nobody has a record of is noted as that. Returns why it may not start after all: another daemon took the sandbox meanwhile, or would
   * not learn of the worker.
   */
  ran(id: string, session: string, starting = false): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const before = readNote(p.path, session);
    const had = fs.existsSync(noteFile(p.path, session));
    this.changes++;
    try {
      this.note(p);
      if (p.light && isEmpty(p.path)) for (const w of workersNoted(p.path)!) if (w === UNRECORDED || (this.strange(w) && w !== session && !this.notedRunning(p.path, w))) fs.rmSync(noteFile(p.path, w), { force: true });
      const empty = p.light && isEmpty(p.path);
      writeWorkers(p.path, [session], this.noteOf(session));
      if (empty) this.whole(p.path);
      this.unwritten.delete(id);
    } catch (e) {
      const why = `it could not be noted that worker ${session} runs there (${(e as Error).message}), so another daemon on this computer could take it (w11563)`;
      if (!this.unwritten.has(id)) this.d.log(`sandbox ${id}: ${why}`);
      this.unwritten.add(id);
      return why;
    }
    const why = this.claimedBy(p.path) ?? this.running(id, session);
    if (why && starting) {
      // It did not start: its fresh note would refuse the other daemon's worker, and pass for the last one there.
      if (before) writeNote(noteFile(p.path, session), before);
      else if (!had) fs.rmSync(noteFile(p.path, session), { force: true });
    }
    return why;
  }

  private noteOf(session: string): Note {
    const host = this.d.hostDir(session);
    return { at: this.now(), ...(host ? { host } : {}), ...(this.d.scope ? { scope: this.d.scope() } : {}) };
  }

  /**
   * w11778: `ran` for a worker that goes on running, every 30 s: its note is written on the file-check thread, so a slow disk holds
   * nothing here. What `ran` does besides (a first note, an empty agent folder's notes of others, its log line) it still does itself,
   * and only then.
   */
  async stillRuns(id: string, session: string, live: () => boolean): Promise<void> {
    const key = `${id}/${session}`;
    const p = this.place(id);
    if (!p || this.renewing.has(key)) return;
    this.renewing.add(key);
    try {
      const note = this.noteOf(session);
      const others = p.light && !(await fs.promises.readdir(p.path).catch(() => ['?'])).length ? await fs.promises.readdir(notesDir(p.path)).catch(() => []) : [];
      const own = path.basename(noteFile(p.path, session));
      const goes = (w: string) => w === UNRECORDED || this.strange(w); // the notes `ran` may remove
      const left = others.length > 0 && (!others.includes(WHOLE) || others.some((n) => n.endsWith('.json') && n !== own && goes(decodeURIComponent(n.slice(0, -5)))));
      if (!left && (await this.renew(p.path, session, note).catch(() => false))) this.unwritten.delete(id);
      else if (live()) this.ran(id, session);
    } finally {
      this.renewing.delete(key);
    }
  }

  private renew(dir: string, session: string, note: Note): Promise<boolean> {
    return (this.d.renew ?? ((...a) => offLoop('renewNote', ...a)))(dir, session, note);
  }

  /** Without the mark the folder's files are only kept. */
  private whole(dir: string): void {
    try {
      fs.writeFileSync(path.join(notesDir(dir), WHOLE), '');
    } catch (e) {
      this.d.log(`${dir}: could not mark its notes as whole: ${(e as Error).message}`);
    }
  }

  private note(p: Place, clean?: boolean): void {
    if (workersNoted(p.path)) return;
    this.changes++;
    const who = this.d.remembered(p.id);
    writeWorkers(p.path, who.size ? [...who.keys()] : [UNRECORDED], (w) => ({ at: who.get(w) ?? this.now(), ...(clean ? { clean } : {}) }));
  }

  /** Every sandbox without a note gets one, while this daemon's memory of who was there is still everyone: before another portal's workers come. */
  noteAll(): void {
    for (const p of this.d.places()) this.noteOne(p);
  }

  /** w11778: `noteAll`, every 30 s: whether a sandbox has its note is asked off the event loop. */
  async noteAllLater(): Promise<void> {
    for (const p of this.d.places()) {
      const gone = (at: string) => fs.promises.stat(at).then(() => false, (e) => codeOf(e) === 'ENOENT');
      if ((await gone(notesDir(p.path))) && !(await gone(p.path))) this.noteOne(p);
    }
  }

  private noteOne(p: Place): void {
    try {
      if (fs.existsSync(p.path)) this.note(p);
    } catch (e) {
      if (!this.unwritten.has(p.id)) this.d.log(`sandbox ${p.id}: could not note who was there: ${(e as Error).message}`);
      this.unwritten.add(p.id);
    }
  }

  private claimedBy(dir: string): string | undefined {
    const file = `${notesDir(dir)}.claim`;
    try {
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid === process.pid || (pid && !this.d.alive(pid))) return undefined;
      if (this.now() - fs.statSync(file).mtimeMs > (pid ? CLAIM_STALE_MS : LIVE_MS)) return undefined;
      return `another FF Factory daemon on this computer (pid ${pid || 'not written yet'}) is changing it; ask again in a minute (w11563)`;
    } catch (e) {
      return codeOf(e) === 'ENOENT' ? undefined : `whether another daemon is changing it could not be read (${(e as Error).message})`;
    }
  }

  /**
   * Run `op` on the sandbox with its claim file held: a worker's start notes the worker, then reads the claim; this takes the claim, then
   * reads the notes. So of a start and a delete by two daemons at the same moment, at least one sees the other.
   */
  async alone<T>(id: string, op: () => Promise<T>): Promise<T> {
    const p = this.place(id);
    if (!p) return op();
    const file = `${notesDir(p.path)}.claim`;
    const n = this.held.get(file) ?? 0;
    if (!n) this.claim(id, p.path, file);
    this.held.set(file, n + 1);
    const touch = setInterval(() => fs.utimes(file, new Date(), new Date(), () => {}), CLAIM_TOUCH_MS);
    touch.unref();
    try {
      return await op();
    } finally {
      clearInterval(touch);
      const left = this.held.get(file)! - 1;
      if (left) this.held.set(file, left);
      else {
        this.held.delete(file);
        fs.rmSync(file, { force: true });
      }
    }
  }

  private claim(id: string, dir: string, file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let n = 0; ; n++) {
      try {
        // One whole call: a project's fenced daemon passes it into its fence, and refuses a plain open for writing there (w11555).
        fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
        return;
      } catch (e) {
        // On a full disk the empty file may be there, and holds the sandbox for LIVE_MS: a delete that frees space may go on.
        if (codeOf(e) === 'ENOSPC' && fs.existsSync(file)) return;
        if (codeOf(e) !== 'EEXIST') throw e;
        const by = this.claimedBy(dir);
        if (by || n) throw new Error(`sandbox ${id}: ${by ?? 'its claim file could not be replaced'}`);
        this.dropStale(file);
      }
    }
  }

  /** A dead daemon's claim goes. Another daemon may have replaced it since it was read: a live one's is put back. */
  private dropStale(file: string): void {
    const aside = `${file}.${process.pid}.stale`;
    try {
      fs.renameSync(file, aside);
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return;
      throw e;
    }
    const pid = Number(fs.readFileSync(aside, 'utf8'));
    if (pid && pid !== process.pid && this.d.alive(pid) && this.now() - fs.statSync(aside).mtimeMs <= CLAIM_STALE_MS) fs.renameSync(aside, file);
    else fs.rmSync(aside, { force: true });
  }

  /** The sandbox at `dir` is new: nobody was there. */
  made(dir: string): void {
    this.changes++;
    try {
      fs.rmSync(notesDir(dir), { recursive: true, force: true });
      writeWorkers(dir, []);
      this.whole(dir);
    } catch (e) {
      this.d.log(`${dir}: could not note that it is new: ${(e as Error).message}`);
    }
  }

  /** The sandbox was renamed: its notes go with it. */
  moved(from: string, to: string): void {
    this.changes++;
    try {
      fs.rmSync(notesDir(to), { recursive: true, force: true });
      if (workersNoted(from)) fs.renameSync(notesDir(from), notesDir(to));
    } catch (e) {
      this.d.log(`${to}: could not take its note of workers along: ${(e as Error).message}`);
    }
  }
}
