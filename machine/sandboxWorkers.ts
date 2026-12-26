import fs from 'node:fs';
import path from 'node:path';
import { dataFile, realGit, type GitRun } from './lightFolders.ts';
import { projectOpen } from '../server/cacheTrim.ts';

/**
 * w11563: whose work a sandbox may hold. Two portals can use one computer, each knowing only its own workers, so a stopped worker of the
 * other one left a sandbox that read as free: the next worker was put on top of its untracked and ignored files, and a delete took them.
 * Each sandbox has a note beside it of the workers that ran there, which every daemon on the computer reads and writes. While one of them
 * is unknown to this portal (or nobody can say who was there), the sandbox is kept unless git shows nothing there that is unsaved.
 */
const NOTES = '.ff-workers';
/** Noted for the worker of a sandbox nobody had a record of. It is unknown to every portal. */
const UNRECORDED = 'unrecorded';
/** As many as a note names; one more than this and the oldest is forgotten. */
const NOTED = 200;
/** How long one look at the files is believed, for what the portal is told; a switch, a save and a delete always look again. */
const LOOK_MS = 10 * 60_000;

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
  /** Where the sandbox has no note: the workers this daemon and its portal remember there. */
  remembered(sandbox: string): string[];
  /** A process of an unknown worker that runs in the sandbox, in words. */
  running(sandbox: string): string | undefined;
  /** What a sandbox is kept for has changed: tell the portal. */
  changed(): void;
  log(line: string): void;
  git?: GitRun;
  now?(): number;
}

const noteFile = (dir: string) => path.join(path.dirname(path.resolve(dir)), NOTES, `${path.basename(path.resolve(dir))}.json`);

/** The workers noted at `dir`, or undefined when there is no note, or none that can be read. */
export function workersNoted(dir: string): string[] | undefined {
  try {
    const { workers } = JSON.parse(fs.readFileSync(noteFile(dir), 'utf8')) as { workers?: unknown };
    return Array.isArray(workers) && workers.every((w) => typeof w === 'string') ? (workers as string[]) : undefined;
  } catch {
    return undefined;
  }
}

export function writeWorkers(dir: string, workers: string[]): void {
  const file = noteFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ workers: workers.slice(-NOTED) }));
  fs.renameSync(tmp, file);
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
  return inside ? inside.filter((n) => !n.isDirectory() && own(n.name)).map((n) => `${file}${n.name}`) : [`${file} (unreadable)`];
}

/**
 * What of the checkout at `dir` would be lost or mixed with another worker's work, in words: uncommitted changes, untracked files, ignored
 * files nothing makes again, and commits no branch holds. `gone`: the folder itself would go, so commits on no remote and stashes too.
 * What cannot be read counts as unsaved.
 */
export async function unsavedIn(dir: string, git: GitRun = realGit, gone = false): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const status = await git(dir, ['status', '--porcelain', '--no-renames', '--ignored', '--untracked-files=normal', '-z']);
  if (status.code !== 0) return ['git could not say what is unsaved there'];
  const lines = status.stdout.split('\0').filter(Boolean);
  const found = lines.filter((l) => !l.startsWith('!! ')).map((l) => l.slice(3));
  for (const l of lines) if (l.startsWith('!! ')) found.push(...(await ignoredUnsaved(dir, l.slice(3))));
  const flags = await git(dir, ['ls-files', '-v', '-z']);
  if (flags.code !== 0) found.push('files git could not list');
  else found.push(...flags.stdout.split('\0').filter((l) => /^[a-zS] /.test(l) && fs.existsSync(path.join(dir, l.slice(2)))).map((l) => `${l.slice(2)} (git ignores changes to it)`));
  const count = async (what: string, args: string[]) => {
    const r = await git(dir, args);
    const n = r.code === 0 ? r.stdout.split('\n').filter(Boolean).length : undefined;
    if (n === undefined || n) found.push(n === undefined ? `${what} git could not list` : `${n} ${what}`);
  };
  await count('commit(s) on no branch', ['rev-list', '--max-count=50', 'HEAD', '--not', '--branches', '--remotes']);
  if (gone) {
    await count('commit(s) on no remote', ['rev-list', '--max-count=50', 'HEAD', '--branches', '--not', '--remotes']);
    await count('stash(es)', ['stash', 'list', '--format=%H']);
  }
  return found;
}

export class SandboxWorkers {
  private readonly d: SandboxWorkersDeps;
  /** The last look at each sandbox's files; `why` is unset when nothing there was unsaved. */
  private readonly looks = new Map<string, { at: number; who: string; why?: string }>();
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

  /** The unknown workers whose work may be in the sandbox, in words, or undefined when this portal knows everyone who was there. */
  unknown(id: string): string | undefined {
    const p = this.place(id);
    if (!p) return undefined;
    const noted = workersNoted(p.path);
    const who = noted ?? this.d.remembered(id);
    const strange = who.filter((w) => w !== UNRECORDED && this.d.stranger(w));
    if (strange.length) return `worker ${strange.join(', ')}, which this computer's portal does not know`;
    return who.includes(UNRECORDED) || (!noted && !who.length) ? 'a worker nobody has a record of' : undefined;
  }

  /** Why the sandbox is not free, by the last look at it. A sandbox not looked at yet is kept. */
  kept(id: string): string | undefined {
    const who = this.unknown(id);
    if (!who || this.place(id)?.light) return undefined;
    const running = this.d.running(id);
    if (running) return running;
    const last = this.looks.get(id);
    return last?.who === who ? last.why : `it may hold work of ${who}, and has not been looked at yet`;
  }

  /** kept(), from a look at the files now. `gone`: the sandbox's folder is to be deleted. */
  async check(id: string, gone = false): Promise<string | undefined> {
    const p = this.place(id);
    const running = this.d.running(id);
    if (running) return running;
    const who = this.unknown(id);
    if (!p || !who) return undefined;
    const files = projectOpen(p.path) ? ['its Unity project is open in an editor or a build'] : await unsavedIn(p.path, this.d.git, gone).catch((e: Error) => [`it could not be read (${e.message})`]);
    const why = files.length
      ? `it may hold unsaved work of ${who}: ${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}. Nothing was changed. Commit and push it, or move it out of the sandbox, then ask again (w11563)`
      : undefined;
    if (!gone) this.told(id, { at: this.now(), who, ...(why ? { why } : {}) });
    return this.d.running(id) ?? why;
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

  /** An unknown worker is noted there by name, so its work is not only possible but known of. */
  private named(dir: string, id: string) {
    return (workersNoted(dir) ?? this.d.remembered(id)).some((w) => w !== UNRECORDED && this.d.stranger(w));
  }

  /**
   * Why worker `session` may not start in the sandbox. One that was there before may always come back. A sandbox nobody has a record of,
   * and not looked at yet, is let in: ran() keeps the note of the unrecorded worker until a look finds nothing unsaved.
   */
  startRefusal(id: string, session: string): string | undefined {
    const p = this.place(id);
    if (!p || (workersNoted(p.path) ?? this.d.remembered(id)).includes(session)) return undefined;
    const why = this.kept(id);
    if (why && !this.looks.has(id) && !this.d.running(id) && !this.named(p.path, id)) return undefined;
    return why && `sandbox ${id} is not free: ${why}`;
  }

  /** Worker `session` runs in the sandbox now. Unknown workers stay noted until a look found nothing unsaved of theirs. */
  ran(id: string, session: string): void {
    const p = this.place(id);
    if (!p) return;
    const noted = workersNoted(p.path);
    if (noted?.at(-1) === session) return;
    const who = noted ?? this.d.remembered(id);
    const kept = p.light || this.kept(id);
    const next = [...(!noted && !who.length ? [UNRECORDED] : who).filter((w) => w !== session && (kept || (w !== UNRECORDED && !this.d.stranger(w)))), session];
    try {
      writeWorkers(p.path, next);
    } catch (e) {
      this.d.log(`sandbox ${id}: could not note that worker ${session} runs there: ${(e as Error).message}`);
    }
  }

  /** The sandbox at `dir` is new: nobody was there. */
  made(dir: string): void {
    try {
      writeWorkers(dir, []);
    } catch (e) {
      this.d.log(`${dir}: could not note that it is new: ${(e as Error).message}`);
    }
  }

  /** The sandbox was renamed: its note goes with it. */
  moved(from: string, to: string): void {
    const who = workersNoted(from);
    try {
      if (who) writeWorkers(to, who);
      fs.rmSync(noteFile(from), { force: true });
    } catch (e) {
      this.d.log(`${to}: could not take its note of workers along: ${(e as Error).message}`);
    }
  }
}
