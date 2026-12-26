import fs from 'node:fs';
import path from 'node:path';
import { dataFile, realGit, type GitRun } from './lightFolders.ts';
import { projectOpen } from '../server/cacheTrim.ts';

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
/** How long one look at the files is believed, for what the portal is told; a start, a switch, a save and a delete always look again. */
const LOOK_MS = 10 * 60_000;
/** Each daemon notes its running workers again every 30 s; one noted this lately may still run, or be about to start. */
const LIVE_MS = 5 * 60_000;

export interface Place {
  id: string;
  path: string;
  /** A light agent folder: its own checks say what is unsaved there (machine/lightFolders.ts); only who was there is noted. */
  light?: boolean;
}

export interface SandboxWorkersDeps {
  places(): Place[];
  /** Why this portal does not know worker `id`, or undefined when it does. */
  stranger(id: string): string | undefined;
  /** Where the sandbox has no note: the workers this daemon remembers there. */
  remembered(sandbox: string): string[];
  /** A process of an unknown worker that runs in the sandbox, in words. */
  running(sandbox: string): string | undefined;
  /** A process that names a path in the sandbox, in words, asked while an unknown worker is noted there. Throws when they cannot be read. */
  processIn(sandbox: string, dir: string): Promise<string | undefined>;
  /** The folder worker `id`'s agent host has or will have: its host.json says whether it runs. */
  hostDir(id: string): string | undefined;
  alive(pid: number): boolean;
  /** What a sandbox is kept for has changed: tell the portal. */
  changed(): void;
  log(line: string): void;
  git?: GitRun;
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

interface Note {
  /** Its agent host's folder. */
  host?: string;
  /** When its daemon last saw it running (ms). */
  at: number;
}

function writeNote(file: string, note: Note): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(note));
  fs.renameSync(tmp, file);
}

/** Note `workers` at `dir`, whose notes are made in one step: a folder half written would say that nobody else was there. */
export function writeWorkers(dir: string, workers: string[], note: Note = { at: 0 }): void {
  const to = notesDir(dir);
  if (!fs.existsSync(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const made = fs.mkdtempSync(path.join(path.dirname(to), '.new-'));
    for (const w of workers) fs.writeFileSync(path.join(made, `${encodeURIComponent(w)}.json`), JSON.stringify(note));
    try {
      return fs.renameSync(made, to);
    } catch (e) {
      fs.rmSync(made, { recursive: true, force: true });
      if (!fs.existsSync(to)) throw e;
    }
  }
  for (const w of workers) writeNote(noteFile(dir, w), note);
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
 * What of the checkout at `dir` would be lost or mixed with another worker's work, in words: uncommitted changes, untracked files, ignored
 * files nothing makes again, and commits no branch holds. What cannot be read counts as unsaved, and so does a submodule with anything in
 * it: git would read that repository's own config, which may name a program to run.
 */
export async function unsavedIn(dir: string, git: GitRun = realGit): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const status = await git(dir, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--no-renames', '--ignored', '--untracked-files=normal', '--ignore-submodules=dirty', '-z']);
  if (status.code !== 0) return ['git could not say what is unsaved there'];
  const lines = status.stdout.split('\0').filter(Boolean);
  const found = lines.filter((l) => !l.startsWith('!! ')).map((l) => l.slice(3));
  for (const l of lines) if (l.startsWith('!! ')) found.push(...(await ignoredUnsaved(dir, l.slice(3))));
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

/** What only this checkout holds, which its deletion would lose and a switch would not: commits on no remote, and stashes. */
export async function onlyIn(dir: string, git: GitRun = realGit): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  return [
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
  private looking?: Promise<void>;

  constructor(d: SandboxWorkersDeps) {
    this.d = d;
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

  /** The unknown workers whose work may be in the sandbox, in words, or undefined when this portal knows everyone who was there. */
  unknown(id: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const noted = workersNoted(p.path);
    const who = noted ?? this.d.remembered(id);
    const strange = who.filter((w) => w !== UNRECORDED && this.strange(w)).sort();
    if (strange.length) return `worker ${strange.join(', ')}, which this computer's portal does not know`;
    return who.includes(UNRECORDED) || (!noted && !who.length) ? 'a worker nobody has a record of' : undefined;
  }

  /** An unknown worker that runs in the sandbox now, in words: one this daemon sees, or one another daemon here noted. */
  running(id: string): string | undefined {
    const seen = this.d.running(id);
    if (seen) return seen;
    const p = this.place(id);
    const runs = p && workersNoted(p.path)?.find((w) => w !== UNRECORDED && this.strange(w) && this.notedRunning(p.path, w));
    return runs && `agent ${runs}, which this computer's portal does not know, runs there, or did minutes ago; it is left running (w11563)`;
  }

  private notedRunning(dir: string, worker: string): boolean {
    try {
      const note = JSON.parse(fs.readFileSync(noteFile(dir, worker), 'utf8')) as Note;
      if (this.now() - note.at < LIVE_MS) return true;
      if (!note.host) return false;
      const { pid } = JSON.parse(fs.readFileSync(path.join(note.host, 'host.json'), 'utf8')) as { pid?: number };
      return typeof pid !== 'number' || this.d.alive(pid);
    } catch (e) {
      return codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR';
    }
  }

  /** Why the sandbox is not free, by the last look at it. A sandbox not looked at yet is kept. */
  kept(id: string): string | undefined {
    const who = this.unknown(id);
    if (!who || this.place(id)?.light) return undefined;
    const running = this.running(id);
    if (running) return running;
    const last = this.looks.get(id);
    return last?.who === who ? last.why : `it may hold work of ${who}, and has not been looked at yet`;
  }

  /** kept(), from a look at the processes and the files now. `gone`: the sandbox's folder is to be deleted. */
  async check(id: string, gone = false): Promise<string | undefined> {
    const p = this.place(id);
    const running = this.running(id);
    if (running) return running;
    const who = this.unknown(id);
    if (!p || !who || p.light) return undefined;
    const since = this.now();
    const found = await this.found(id, p.path).catch((e: Error) => [`it could not be read (${e.message})`]);
    const only = found.length ? [] : await onlyIn(p.path, this.d.git).catch((e: Error) => [`it could not be read (${e.message})`]);
    const why = this.say(who, found);
    this.told(id, { at: this.now(), who, ...(why ? { why } : {}) });
    const began = this.running(id);
    if (began) return began;
    if (!found.length && !only.length) this.settle(p.path, since);
    return why ?? (gone ? this.say(who, only) : undefined);
  }

  private async found(id: string, dir: string): Promise<string[]> {
    if (projectOpen(dir)) return ['its Unity project is open in an editor or a build'];
    const process = await this.d.processIn(id, dir);
    return process ? [process] : unsavedIn(dir, this.d.git);
  }

  private say(who: string, files: string[]) {
    return files.length
      ? `it may hold unsaved work of ${who}: ${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}. Nothing was changed. Commit and push it, or move it out of the sandbox, then ask again (w11563)`
      : undefined;
  }

  /** Nothing of the unknown workers runs or is left at `dir`: forget them, but none that was noted again since the look began. */
  private settle(dir: string, since: number): void {
    try {
      writeWorkers(dir, []);
      for (const w of workersNoted(dir) ?? []) {
        const file = noteFile(dir, w);
        if (this.strange(w) && fs.statSync(file).mtimeMs < since - 2000) fs.rmSync(file, { force: true });
      }
    } catch (e) {
      this.d.log(`${dir}: could not note that nothing of an unknown worker is left there: ${(e as Error).message}`);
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
        const who = this.unknown(p.id);
        const last = this.looks.get(p.id);
        if (who && !(last?.who === who && this.now() - last.at < LOOK_MS)) await this.check(p.id);
      }
    })()
      .catch((e: Error) => this.d.log(`sandboxes of unknown workers: the look failed: ${e.message}`))
      .finally(() => (this.looking = undefined));
    return this.looking;
  }

  /** Why worker `session` may not start in the sandbox, by the last look at it. One that was there before may come back, unless an unknown worker runs there. */
  startRefusal(id: string, session: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const before = (workersNoted(p.path) ?? this.d.remembered(id)).includes(session);
    const why = this.claimedBy(p.path) ?? (before ? this.running(id) : this.kept(id));
    return why && `sandbox ${id} is not free: ${why}`;
  }

  /**
   * Worker `session` runs in the sandbox now, or is about to start there. Called before anything else records it, so that a sandbox
   * nobody has a record of is noted as that. Returns why it may not start after all: another daemon took the sandbox meanwhile.
   */
  ran(id: string, session: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const host = this.d.hostDir(session);
    try {
      if (!workersNoted(p.path)) {
        const who = this.d.remembered(id);
        writeWorkers(p.path, who.length ? who : [UNRECORDED]);
      }
      writeWorkers(p.path, [session], { at: this.now(), ...(host ? { host } : {}) });
    } catch (e) {
      this.d.log(`sandbox ${id}: could not note that worker ${session} runs there: ${(e as Error).message}`);
    }
    return this.claimedBy(p.path);
  }

  private claimedBy(dir: string): string | undefined {
    const file = `${notesDir(dir)}.claim`;
    try {
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid === process.pid || (pid && !this.d.alive(pid))) return undefined;
      if (!pid && this.now() - fs.statSync(file).mtimeMs > LIVE_MS) return undefined;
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
    try {
      return await op();
    } finally {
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
        return fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      } catch (e) {
        if (codeOf(e) === 'ENOSPC') return;
        if (codeOf(e) !== 'EEXIST') throw e;
        const by = this.claimedBy(dir);
        if (by || n) throw new Error(`sandbox ${id}: ${by ?? 'its claim file could not be replaced'}`);
        fs.rmSync(file, { force: true });
      }
    }
  }

  /** The sandbox at `dir` is new: nobody was there. */
  made(dir: string): void {
    try {
      fs.rmSync(notesDir(dir), { recursive: true, force: true });
      writeWorkers(dir, []);
    } catch (e) {
      this.d.log(`${dir}: could not note that it is new: ${(e as Error).message}`);
    }
  }

  /** The sandbox was renamed: its notes go with it. */
  moved(from: string, to: string): void {
    try {
      fs.rmSync(notesDir(to), { recursive: true, force: true });
      if (workersNoted(from)) fs.renameSync(notesDir(from), notesDir(to));
    } catch (e) {
      this.d.log(`${to}: could not take its note of workers along: ${(e as Error).message}`);
    }
  }
}
