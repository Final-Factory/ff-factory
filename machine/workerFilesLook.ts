import fs from 'node:fs';
import path from 'node:path';
import { closedWorkWhy, reposUnder, touchedWhy, within as pathIn, type CleanupItem } from '../server/cleanup.ts';
import { procNaming } from '../server/ownLeftovers.ts';
import type { ProcPlace } from '../server/procPlaces.ts';
import { savedInBuildWhy } from '../server/savedInBuild.ts';
import { absent, lookBegins, unsavedFiles } from './closedTempUnsaved.ts';

/** Entries a last look walks at most: a whole Library copy has several 100,000, and the plan judged it by its own clock. */
const LOOK_ENTRIES = 5_000_000;
/** In the answer of `inUse`: the folder could not be read, which time alone does not change (w11705). */
export const UNTOLD = 'cannot be told';

export type Procs = () => Promise<{ cmd: string }[]>;

/** The first process, listed now, that names a folder or runs in it (its working folder or program); throws when they cannot be read. */
export async function folderUserOf(dir: string, procs: Procs, readPlaces: () => Promise<ProcPlace[] | undefined>): Promise<string | undefined> {
  const named = await procNaming((await procs()).map((pr) => pr.cmd), dir);
  if (named) return named;
  const places = await readPlaces();
  if (!places) throw new Error('where the running processes run from could not be read');
  // The pack asks of a folder's own name after its rename too (w11687): a throw there put every folder back, so none was ever packed.
  const real = await fs.promises.realpath(dir).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return path.join(await fs.promises.realpath(path.dirname(dir)), path.basename(dir));
  });
  const p = places.find((x) => [x.cwd, x.exe].some((at) => at && (pathIn(at, dir) || pathIn(at, real))));
  return p && `process ${p.pid}, ${p.cwd && (pathIn(p.cwd, dir) || pathIn(p.cwd, real)) ? `working in ${p.cwd}` : `running ${p.exe}`}`;
}

export interface WorkerFilesDeps {
  procs: Procs;
  /** folderUserOf, with the caller's own reading of the processes. */
  user(dir: string): Promise<string | undefined>;
  /** How long a closed worker's folder waits. */
  closedMinutes(): number;
}

/**
 * w11679: the looks at a closed worker's temp folder right before its delete: whether a program uses it, whether something was written
 * lately, and whether it holds work or files that are nowhere else. The daemon's (machine/daemon.ts workerBusyNow) and, since
 * w11686, the portal host's own clean-up's (server/hostWorkerTemps.ts).
 */
export class WorkerFilesLook {
  private readonly d: WorkerFilesDeps;
  /** When the last look through each item's files began that found nothing to keep, by its path: the later asks only seek what changed since. */
  private readonly lookedAt = new Map<string, { it: CleanupItem; since: number }>();

  constructor(d: WorkerFilesDeps) {
    this.d = d;
  }

  /** The process that uses the folder at `at` (`gone`: its path before its rename), or undefined. */
  async programIn(at: string, gone?: string): Promise<string | undefined> {
    const named = gone && (await procNaming((await this.d.procs()).map((p) => p.cmd), gone));
    const user = named || (await this.d.user(at));
    return user ? `a program works in it: ${user}` : undefined;
  }

  /** programIn, or that something in it was written since `since` (default: within the wait of a closed worker's folder). */
  async inUse(at: string, gone?: string, since?: number): Promise<string | undefined> {
    const user = await this.programIn(at, gone);
    if (user) return user;
    const touched = await touchedWhy(at, since ?? Date.now() - this.d.closedMinutes() * 60_000, LOOK_ENTRIES, since !== undefined);
    return touched && (touched === 'changed' ? 'something in it was written lately' : `when it was last written ${UNTOLD} (${touched})`);
  }

  /**
   * Why `it`, at `rest` in a worker's folder, must stay for what uses it or what is in it, or undefined. The first ask looks at all
   * of it, git included; the later ones, after its rename too, only at the processes and at what changed since that look began. Git is
   * not asked under the new name: a clone's worktree or borrowed objects are found by their old path, so it would read as damaged.
   * `unsaved`: whether files in no repository, and files git ignores, keep it. `saidDone`: its worker said DONE itself, so nothing
   * asks for unsaved work (w11194).
   */
  async busyNow(it: CleanupItem, rest: string, o: { unsaved?: (repos: number) => boolean; saidDone?: boolean } = {}): Promise<string | undefined> {
    const at = it.movedTo ?? it.path;
    const gone = it.movedTo && it.path;
    if (await absent(at)) return undefined;
    if (it.rule === 'leftover') return this.programIn(at, gone);
    const before = this.lookedAt.get(it.path);
    if (before && (gone || before.it === it)) {
      if (gone) this.lookedAt.delete(it.path);
      return this.inUse(at, gone, before.since);
    }
    const since = await lookBegins();
    const why = (await this.inUse(at, gone)) ?? (o.saidDone ? undefined : await this.unsavedIn(at, rest, gone, o.unsaved));
    if (why) return why;
    this.lookedAt.set(it.path, { it, since });
    return undefined;
  }

  private async unsavedIn(at: string, rest: string, gone?: string, unsaved?: (repos: number) => boolean): Promise<string | undefined> {
    const { repos, unread } = await reposUnder(at);
    if (unread) return `not every folder in it could be searched for git repos (${unread})`;
    for (const { repo } of repos) {
      const work = await closedWorkWhy(repo, 60_000, 0, gone && path.join(gone, path.relative(at, repo)));
      if (work) return `it holds a git repo with work that may be nowhere else (${work})`;
    }
    const saved = await savedInBuildWhy(at, path.basename(gone ?? at));
    if (saved) return saved;
    if (unsaved && !unsaved(repos.length)) return undefined;
    const files = await unsavedFiles(at, rest, gone);
    return files.why ?? files.unread;
  }
}
