import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';
import { removeTree } from '../server/proc.ts';
import { lightNumber } from '../server/lightCap.ts';
import { workerHomeDir } from '../server/workerIsolation.ts';
import { editorHomeDir } from './editorHome.ts';
import { sandboxGameDataDir, workerGameDataDir } from './gameData.ts';
import { isLightId } from './lightFolders.ts';

/**
 * What a deleted light agent folder leaves elsewhere under the worker root (w10895, lothsahn: "make sure when a slot above the
 * limit's agent finished and it gets freed its workspace and folder also get cleaned up on disk too"): its tool caches, its
 * worker home, its Claude home and its mailboxes are named after its number, not inside it.
 *
 * - Its tool caches (`cache/slots/agentN`) go with every deleted folder: a number used again starts with fresh ones.
 *   Renamed under a name of our own: slotCaches.ts's `.ff-gone-` folders may still be merging into the shared caches.
 * - All the rest goes for a number above the computer's limit, which is not meant to be used again. At or below it the homes
 *   stay for the next worker of that number.
 *
 * The disk is the state: each pass looks for folders of numbers that have none any more, so one a restart, an offline
 * computer or a locked file cut short is found again. A folder is renamed aside before it is removed, so no worker ever
 * starts on half of one. What may exist only there (a transcript, a plan, unsent test runs, a file someone put in the home)
 * is kept and told.
 */
export interface LeavingsOptions {
  root: string;
  /** The mailboxes' folder (daemon.json unitySlotsDir). */
  slotsDir: string;
  appDir: string;
  /** The folder light folder `id` has on disk; undefined: its parent cannot be read, so nothing is judged gone. */
  folderThere: (id: string) => boolean | undefined;
  /** Whether anything still runs, starts or closes under `id`. */
  inUse: (id: string) => boolean;
  /** Why no number can be judged unused now (an agent runs whose folder is not known). */
  blocked?: () => string | undefined;
  /** Whether what session `short` (its id's start) left running is still to be found through its mailbox. */
  sessionKept: (short: string) => boolean;
  remove?: (dir: string) => Promise<unknown>;
  now?: () => number;
}

/** One place that stays, and why. */
export interface Leaving {
  path: string;
  why: string;
}

export interface LeavingsPass {
  removed: string[];
  kept: Leaving[];
}

const LEFT = /^\.ff-left-agent\d{1,3}-\d+$/;
/** What a worker home holds that its next start makes again (workerIsolation.ts), or a tool's own state. */
const HOME_MADE = new Set(['.claude', '.config', '.gitconfig', '.local', '.npmrc', '.npm', '.cache', '.codex', '.gemini', '.ff-factory', '.unity-mcp', '.DS_Store', 'Library', 'AppData']);
/** Folders of a home that hold a worker's own words: sessions and plans. */
const HOME_WORDS = ['.codex/sessions', '.codex/archived_sessions', '.gemini/antigravity-cli/conversations', '.gemini/antigravity-cli/brain'];
/** A Claude home's own words, also set aside under a longer name (claudeHome.ts: `projects.replaced-<time>`, never deleted). */
const CLAUDE_WORDS = /^(projects|plans|agent-memory)/;
/** A mailbox names processes a stopped worker left running, which the leftover sweep still looks for. */
const MAILBOX_QUIET_MS = 2 * 60 * 60_000;

const lstat = (p: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
};
const isPlainDir = (p: string): boolean => lstat(p)?.isDirectory() === true && !isLink(p);

/** Every file under `dir`; a link is not followed and counts only when it is a file's. */
function* filesIn(dir: string): Generator<string> {
  if (!isPlainDir(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* filesIn(p);
    else if (!e.isSymbolicLink() && !isLink(p)) yield p;
  }
}
const firstFile = (dir: string): string | undefined => filesIn(dir).next().value as string | undefined;

const wordsIn = (dir: string, at: string[]): string | undefined => {
  for (const a of at) {
    const f = firstFile(path.join(dir, ...a.split('/')));
    if (f) return `it holds ${path.relative(dir, f)}, which may exist only there`;
  }
  return undefined;
};

const claudeWords = (dir: string): string | undefined =>
  isPlainDir(dir) ? wordsIn(dir, fs.readdirSync(dir).filter((n) => CLAUDE_WORDS.test(n))) : undefined;

interface Place {
  /** The folder that has one entry per number. */
  parent: string;
  /** Its entries go at every number, not only above the limit. */
  anyNumber?: boolean;
  /** Why `dir` may not go now. */
  keep?: (dir: string) => string | undefined;
}

export class SlotLeavings {
  private readonly o: LeavingsOptions;
  private running?: Promise<LeavingsPass>;

  constructor(o: LeavingsOptions) {
    this.o = o;
  }

  private get cache(): Place {
    return { parent: path.join(this.o.root, 'cache', 'slots'), anyNumber: true };
  }

  private places(): Place[] {
    const { root, slotsDir, appDir } = this.o;
    const any = 'agent1';
    const homes = workerHomeDir(root, any);
    const editors = editorHomeDir(root, any);
    const mailbox = (dir: string) => this.mailboxHeld(dir);
    return [
      this.cache,
      ...(homes ? [{ parent: path.dirname(homes), keep: homeHeld }] : []),
      ...(editors ? [{ parent: path.dirname(editors) }] : []),
      { parent: path.join(root, 'claude', 'ff-slots'), keep: claudeWords },
      { parent: path.join(root, 'test-history'), keep: (d: string) => (firstFile(d) ? 'its test runs are not all sent to the portal yet' : undefined) },
      { parent: path.dirname(sandboxGameDataDir(workerGameDataDir(root), any)), keep: (d: string) => (firstFile(d) ? 'it holds game data (saves, logs)' : undefined) },
      { parent: path.join(root, 'ffu-sandboxes', 'build-gate', 'claims'), keep: mailbox },
      { parent: path.join(slotsDir, 'procs'), keep: mailbox },
      { parent: path.join(slotsDir, 'shell-groups'), keep: mailbox },
      { parent: path.join(appDir, 'unity-mcp') },
    ].filter((p) => this.inside(p.parent));
  }

  /** Only inside the worker install folder, by its real place: a parent that is a link elsewhere is left alone. */
  private inside(dir: string): boolean {
    try {
      const rel = path.relative(fs.realpathSync.native(this.o.root), fs.realpathSync.native(dir));
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  private mailboxHeld(dir: string): string | undefined {
    const now = (this.o.now ?? Date.now)();
    for (const f of filesIn(dir)) {
      const short = /^[0-9a-f]{8}/.exec(path.basename(f))?.[0];
      if (short && this.o.sessionKept(short)) return `session ${short} may still have programs running from there`;
      if (now - fs.lstatSync(f).mtimeMs < MAILBOX_QUIET_MS) return 'it was written in the last 2 hours';
    }
    return undefined;
  }

  /** Whether number `id` has no folder and nobody uses it. */
  private left(id: string): boolean {
    return this.o.folderThere(id) === false && !this.o.inUse(id);
  }

  /** The tool caches of a number whose folder is gone, before it is used again. */
  async dropCache(id: string): Promise<LeavingsPass> {
    const pass: LeavingsPass = { removed: [], kept: [] };
    if (isLightId(id) && this.left(id) && this.inside(this.cache.parent)) await this.drop(this.cache, id, pass);
    return pass;
  }

  /**
   * One pass at a time. `limit`: the computer's limit on light folders; undefined: only what an earlier pass began goes. Tool
   * caches go at any number, so one dropCache could not move is tried again.
   */
  sweep(limit: number | undefined): Promise<LeavingsPass> {
    this.running ??= this.pass(limit).finally(() => (this.running = undefined));
    return this.running;
  }

  private async pass(limit: number | undefined): Promise<LeavingsPass> {
    const pass: LeavingsPass = { removed: [], kept: [] };
    const blocked = limit === undefined ? undefined : this.o.blocked?.();
    if (blocked) pass.kept.push({ path: this.o.root, why: blocked });
    for (const place of this.places()) {
      let names: string[];
      try {
        names = fs.readdirSync(place.parent);
      } catch (e) {
        pass.kept.push({ path: place.parent, why: `it could not be read (${(e as Error).message})` });
        continue;
      }
      for (const n of names.filter((x) => LEFT.test(x))) await this.removeAside(path.join(place.parent, n), pass);
      if (limit === undefined || blocked) continue;
      const from = place.anyNumber ? 0 : limit;
      for (const id of names.filter((x) => isLightId(x) && lightNumber(x) > from)) if (this.left(id)) await this.drop(place, id, pass);
    }
    return pass;
  }

  private async drop(place: Place, id: string, pass: LeavingsPass): Promise<void> {
    const dir = path.join(place.parent, id);
    const aside = path.join(place.parent, `.ff-left-${id}-${(this.o.now ?? Date.now)()}`);
    try {
      if (!isPlainDir(dir) || !this.inside(place.parent)) return;
      const why = place.keep?.(dir);
      if (why) return void pass.kept.push({ path: dir, why });
      fs.renameSync(dir, aside);
    } catch (e) {
      return void pass.kept.push({ path: dir, why: `it could not be moved aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); a program may have it open` });
    }
    await this.removeAside(aside, pass);
  }

  private async removeAside(dir: string, pass: LeavingsPass): Promise<void> {
    const err = await Promise.resolve((this.o.remove ?? removeTree)(dir)).then(() => undefined, (e: Error) => e.message);
    let still = true;
    try {
      still = lstat(dir) !== undefined;
    } catch {
      // Not readable is not gone.
    }
    if (still) pass.kept.push({ path: dir, why: `it could not be removed${err ? ` (${err})` : ''}; tried again at the next pass` });
    else pass.removed.push(dir);
  }
}

function homeHeld(dir: string): string | undefined {
  const own = fs.readdirSync(dir).filter((n) => !HOME_MADE.has(n));
  if (own.length) return `a worker put ${own.slice(0, 5).join(', ')} there, which may exist only there`;
  return claudeWords(path.join(dir, '.claude')) ?? wordsIn(dir, HOME_WORDS);
}
