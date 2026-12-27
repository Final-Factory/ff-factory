import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';
import { removeTree } from '../server/proc.ts';
import { lightNumber } from '../server/lightCap.ts';
import { startCheck, type StartLane } from '../server/startChecks.ts';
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
    const p = path.join(dir, ...a.split('/'));
    const f = lstat(p)?.isFile() ? p : firstFile(p);
    if (f) return `it holds ${path.relative(dir, f)}, which may exist only there`;
  }
  return undefined;
};

const claudeWords = (dir: string): string | undefined =>
  isPlainDir(dir) ? wordsIn(dir, fs.readdirSync(dir).filter((n) => CLAUDE_WORDS.test(n))) : undefined;

/** What Windows and macOS write into a folder they show: nobody's work. */
const SHELL_FILE = /^(?:desktop\.ini|\.DS_Store|Thumbs\.db)$/i;
/** Whether an entry of a home holds nothing of a worker's: a shell folder (Desktop, Documents) with no file in it. */
function emptyShellFolder(p: string): boolean {
  if (!isPlainDir(p)) return false;
  for (const f of filesIn(p)) if (!SHELL_FILE.test(path.basename(f))) return false;
  return !hasLink(p);
}
const hasLink = (dir: string): boolean =>
  fs.readdirSync(dir, { withFileTypes: true }).some((e) => {
    const p = path.join(dir, e.name);
    return e.isSymbolicLink() || isLink(p) || (e.isDirectory() && hasLink(p));
  });

/** Why a gone sandbox's home may not go (w11175, server/smallLeavings.ts): the rule of a light folder's. Throws when it cannot be read. */
export const homeHeld = (d: { home: string } | { claude: string }): string | undefined =>
  'home' in d
    ? (workerHomeHeld(d.home, true) ?? wordsIn(d.home, ['.config']) ?? madeWork(d.home))
    : (claudeWords(d.claude) ?? wordsIn(d.claude, CLAUDE_OWN));

/** What a person or a worker writes into a Claude home itself; everything else there is Claude Code's or the daemon's. */
const CLAUDE_OWN = ['CLAUDE.md', 'CLAUDE.local.md', 'skills', 'commands', 'agents', 'hooks', 'rules', 'output-styles', 'todos', 'tasks'];
/** Files that are somebody's work wherever they lie: a change not in a repository, a saved game. */
const WORK_FILE = /\.(?:patch|diff|ffs|ffsave|sav)$/i;
/** w11175: the first such file under `dir`, as the reason to keep it. Throws when it cannot be read. */
export function madeWork(dir: string): string | undefined {
  for (const f of filesIn(dir)) if (WORK_FILE.test(f)) return `it holds ${path.relative(dir, f)}, which may exist only there`;
  return undefined;
}

/** `emptyOk`: a folder with no file of a worker's in it counts as nothing (the small leavings' rule, behind its own mode). */
function workerHomeHeld(dir: string, emptyOk = false): string | undefined {
  const own = fs.readdirSync(dir).filter((n) => !HOME_MADE.has(n) && !(emptyOk && emptyShellFolder(path.join(dir, n))));
  if (own.length) return `a worker put ${own.slice(0, 5).join(', ')} there, which may exist only there`;
  return claudeWords(path.join(dir, '.claude')) ?? wordsIn(dir, HOME_WORDS);
}

/** Why a folder may not go, by what kind of place it is in. */
const KEEP = {
  home: (d: string) => workerHomeHeld(d),
  claude: claudeWords,
  tests: (d: string) => (firstFile(d) ? 'its test runs are not all sent to the portal yet' : undefined),
  gameData: (d: string) => (firstFile(d) ? 'it holds game data (saves, logs)' : undefined),
};
type Keep = keyof typeof KEEP | 'mailbox';

interface Place {
  /** The folder that has one entry per number. */
  parent: string;
  /** Its entries go at every number, not only above the limit. */
  anyNumber?: boolean;
  /** What may hold an entry of it; unset: nothing. */
  keep?: Keep;
}

/** Only inside the worker install folder, by its real place: a parent that is a link elsewhere is left alone. */
function inside(root: string, dir: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(dir));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

// The looks below run on startChecks.ts's thread (w11127): on BEAST one realpath of them held the daemon for up to 43 s.

/** The entries of `parent`, or why they cannot be read; undefined when it is missing or not inside `root`. */
export function leavingNames(root: string, parent: string): { names: string[] } | { error: string } | undefined {
  if (!inside(root, parent)) return undefined;
  try {
    return { names: fs.readdirSync(parent) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export interface LeavingLook {
  /** A folder of its own, inside the root. */
  plain: boolean;
  /** Why it may not go. */
  why?: string;
  /** A mailbox's files, for the daemon to judge: the session each names, and when it was written. */
  mail?: { short?: string; mtimeMs: number }[];
}

export function leavingLook(root: string, parent: string, id: string, keep?: Keep): LeavingLook {
  const dir = path.join(parent, id);
  if (!isPlainDir(dir) || !inside(root, parent)) return { plain: false };
  if (keep === 'mailbox') return { plain: true, mail: [...filesIn(dir)].map((f) => ({ short: /^[0-9a-f]{8}/.exec(path.basename(f))?.[0], mtimeMs: fs.lstatSync(f).mtimeMs })) };
  return { plain: true, why: keep && KEEP[keep](dir) };
}

/** A folder renamed aside: gone, a folder of its own inside the root, or neither (a link put in its way), which is never removed. */
export function asideStands(root: string, dir: string): 'gone' | 'ours' | 'not ours' {
  if (!lstat(dir)) return 'gone';
  return isPlainDir(dir) && inside(root, path.dirname(dir)) ? 'ours' : 'not ours';
}

export class SlotLeavings {
  private readonly o: LeavingsOptions;
  private running?: Promise<LeavingsPass>;
  /** w10397: the entries being renamed aside, by number: the number is not made or used until they are done (settled). */
  private readonly moving = new Map<string, Set<Promise<unknown>>>();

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
    return [
      this.cache,
      ...(homes ? [{ parent: path.dirname(homes), keep: 'home' as const }] : []),
      ...(editors ? [{ parent: path.dirname(editors) }] : []),
      { parent: path.join(root, 'claude', 'ff-slots'), keep: 'claude' },
      { parent: path.join(root, 'test-history'), keep: 'tests' },
      { parent: path.dirname(sandboxGameDataDir(workerGameDataDir(root), any)), keep: 'gameData' },
      { parent: path.join(root, 'ffu-sandboxes', 'build-gate', 'claims'), keep: 'mailbox' },
      { parent: path.join(slotsDir, 'procs'), keep: 'mailbox' },
      { parent: path.join(slotsDir, 'shell-groups'), keep: 'mailbox' },
      { parent: path.join(appDir, 'unity-mcp') },
    ];
  }

  private mailboxHeld(mail: NonNullable<LeavingLook['mail']>): string | undefined {
    const now = (this.o.now ?? Date.now)();
    for (const { short, mtimeMs } of mail) {
      if (short && this.o.sessionKept(short)) return `session ${short} may still have programs running from there`;
      if (now - mtimeMs < MAILBOX_QUIET_MS) return 'it was written in the last 2 hours';
    }
    return undefined;
  }

  /** Whether number `id` has no folder and nobody uses it. */
  private left(id: string): boolean {
    return this.o.folderThere(id) === false && !this.o.inUse(id);
  }

  /**
   * The tool caches of a number whose folder is gone, before it is used again. `moved` is called once they are out of the way
   * (or stay), before they are removed: the number may be used again from then on.
   */
  async dropCache(id: string, moved: () => void = () => {}): Promise<LeavingsPass> {
    const pass: LeavingsPass = { removed: [], kept: [] };
    let aside: string | undefined;
    try {
      if (isLightId(id) && this.left(id)) aside = await this.moveAside(this.cache, id, pass, 'soon');
    } finally {
      moved();
    }
    if (aside) await this.removeAside(aside, pass, 'soon');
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
      const found = await startCheck('sweep', 'leavingNames', this.o.root, place.parent);
      if (!found) continue;
      if ('error' in found) {
        pass.kept.push({ path: place.parent, why: `it could not be read (${found.error})` });
        continue;
      }
      const { names } = found;
      for (const n of names.filter((x) => LEFT.test(x))) await this.removeAside(path.join(place.parent, n), pass, 'sweep');
      if (limit === undefined || blocked) continue;
      const from = place.anyNumber ? 0 : limit;
      for (const id of names.filter((x) => isLightId(x) && lightNumber(x) > from)) {
        const aside = this.left(id) ? await this.moveAside(place, id, pass, 'sweep') : undefined;
        if (aside) await this.removeAside(aside, pass, 'sweep');
      }
    }
    return pass;
  }

  /** Resolves once no entry of number `id` is being renamed aside: wait for it before the number is made or used. */
  async settled(id: string): Promise<void> {
    while (this.moving.has(id)) await Promise.allSettled([...this.moving.get(id)!]);
  }

  /** Renames `id`'s entry aside and answers its new path; undefined when it stays. */
  private async moveAside(place: Place, id: string, pass: LeavingsPass, lane: StartLane): Promise<string | undefined> {
    const dir = path.join(place.parent, id);
    const aside = path.join(place.parent, `.ff-left-${id}-${(this.o.now ?? Date.now)()}`);
    try {
      const look = await startCheck(lane, 'leavingLook', this.o.root, place.parent, id, place.keep);
      // The look may take a minute, and the number may be used again meanwhile.
      if (!look.plain || !this.left(id)) return undefined;
      const why = look.why ?? (look.mail && this.mailboxHeld(look.mail));
      if (why) return void pass.kept.push({ path: dir, why });
      // w10397: off the loop, which one rename held for 5.4 s (LothDesktop, 2026-12-27).
      const move = fs.promises.rename(dir, aside);
      const under = this.moving.get(id) ?? new Set();
      this.moving.set(id, under.add(move));
      try {
        await move;
      } finally {
        under.delete(move);
        if (!under.size) this.moving.delete(id);
      }
      return aside;
    } catch (e) {
      // Another look at the same number moved it first.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return void pass.kept.push({ path: dir, why: `it could not be moved aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); a program may have it open` });
    }
  }

  private async removeAside(dir: string, pass: LeavingsPass, lane: StartLane): Promise<void> {
    const stands = await startCheck(lane, 'asideStands', this.o.root, dir).catch((e: Error) => e.message);
    if (stands === 'gone') return void pass.removed.push(dir);
    if (stands !== 'ours') return void pass.kept.push({ path: dir, why: stands === 'not ours' ? 'it is a link or not a folder of its own' : `it could not be looked at (${stands})` });
    const err = await Promise.resolve((this.o.remove ?? removeTree)(dir)).then(() => undefined, (e: Error) => e.message);
    let still = true;
    try {
      await fs.promises.lstat(dir);
    } catch (e) {
      // Not readable is not gone.
      still = (e as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    if (still) pass.kept.push({ path: dir, why: `it could not be removed${err ? ` (${err})` : ''}; tried again at the next pass` });
    else pass.removed.push(dir);
  }
}
