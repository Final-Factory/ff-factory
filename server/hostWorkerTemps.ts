/**
 * w11652: the temp folders (ffa-<session>) of workers in the portal host's system temp folder, where a daemon on this host with no
 * `tempDir` puts them. Its clean-up pass and the removal of a session ask what a daemon asks (w11194, machine/daemon.ts
 * workerBusyNow): is the worker closed, and has it been for 30 minutes, right before each rename and again after it.
 * A removed session's folder is left to that pass, whose rules keep one with unpushed work, a program in it or a recent write.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ServerEvent } from '../shared/types.ts';
import { ClosedSince } from '../machine/closedSince.ts';
import { workerFolderOf } from '../machine/closedKeptLog.ts';
import { CLOSED_LATELY, sessionTempDir, type CleanupItem } from './cleanup.ts';
import { readJsonDurable, writeJsonDurable } from './durable.ts';
import { INSTALL_LEFTOVER_DEFAULTS } from './installLeftovers.ts';

const CLOSED_MINUTES = INSTALL_LEFTOVER_DEFAULTS.closedSessionMinutes;

/** A session the portal removed whose folder is still here, with the check-in it had and when it was made (which tells a worker split between two portals). */
export interface RemovedTemp {
  createdAt?: string;
  wakeAt?: string;
}

export interface HostWorkerTempsDeps {
  /** The folders that hold ffa-<session> folders; the same one twice is fine. */
  roots: string[];
  /** Where the removed sessions whose folders wait are kept: after a restart nothing else says that they were this portal's. */
  file: string;
  /** Which of these workers do not count as closed, each with why (server/machines.ts notClosed). */
  notClosed(ids: string[], removed: ReadonlyMap<string, RemovedTemp>): Map<string, string>;
  log(line: string): void;
  now?: () => number;
}

export class HostWorkerTemps {
  private readonly d: HostWorkerTempsDeps;
  private readonly roots: string[];
  private readonly now: () => number;
  private readonly closedSince: ClosedSince;
  private readonly gone: Map<string, RemovedTemp>;
  /** The workers with a folder here, as the last look read them. */
  private ids: string[] = [];

  constructor(d: HostWorkerTempsDeps) {
    this.d = d;
    this.roots = [...new Set(d.roots)];
    this.now = d.now ?? Date.now;
    this.closedSince = new ClosedSince(this.now);
    this.gone = new Map(Object.entries(this.read()));
  }

  /**
   * Who has a folder here, and which of them count as closed now: their 30 minutes run from the first look that says so. Every half
   * minute, and before a pass. A removed session with no folder left is forgotten; a cut-off delete's ffa-<id>.ffclean-<n> is one.
   */
  async look(): Promise<void> {
    const ids = new Set<string>();
    let whole = true;
    for (const root of this.roots) {
      const names = await fs.promises.readdir(root).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') whole = false;
        return [] as string[];
      });
      for (const name of names) {
        const id = workerFolderOf(path.join(root, name), [root])?.id;
        if (id) ids.add(id.toLowerCase());
      }
    }
    // A folder that could not be listed says nothing of who left it.
    if (!whole) for (const id of this.ids) ids.add(id);
    this.ids = [...ids];
    const waits = this.d.notClosed(this.ids, this.gone);
    this.closedSince.note(this.ids.filter((id) => !waits.has(id)));
    const left = whole ? [...this.gone.keys()].filter((id) => !ids.has(id) && !this.here(id)) : [];
    for (const id of left) this.gone.delete(id);
    if (left.length) this.save();
  }

  /** The folders no pass may plan: of workers that are not closed, or not for long enough. */
  waitingDirs(): string[] {
    const waits = this.d.notClosed(this.ids, this.gone);
    return this.ids.filter((id) => waits.has(id) || this.closedLately(id)).flatMap((id) => this.dirs(id));
  }

  /** Why the worker whose temp folder `it` is or lies in keeps it now, or undefined (runCleanup's busyNow). */
  busyNow = async (it: CleanupItem): Promise<string | undefined> => {
    const id = workerFolderOf(it.path, this.roots)?.id.toLowerCase();
    if (!id || it.inSession) return undefined;
    return this.d.notClosed([id], this.gone).get(id) ?? this.closedLately(id);
  };

  /** A session that runs starts its wait again, also when it ends before the next look; a removed one with a folder here is kept in mind. */
  heard = (e: ServerEvent): void => {
    if (e.type === 'session' && ['starting', 'running', 'waiting_permission'].includes(e.session.status)) this.closedSince.drop(e.session.id);
    if (e.type !== 'session_removed') return;
    const id = e.id.toLowerCase();
    if (!this.ids.includes(id) && !this.here(id)) return;
    this.gone.set(id, { ...(e.createdAt ? { createdAt: e.createdAt } : {}), ...(e.wakeAt ? { wakeAt: e.wakeAt } : {}) });
    this.save();
  };

  private here(id: string): boolean {
    return this.dirs(id).some((d) => fs.existsSync(d));
  }

  private dirs(id: string): string[] {
    return this.roots.map((r) => sessionTempDir(r, id));
  }

  private closedLately(id: string): string | undefined {
    return this.closedSince.closedMs(id) >= CLOSED_MINUTES * 60_000 ? undefined : `${CLOSED_LATELY} ${CLOSED_MINUTES} min`;
  }

  private read(): Record<string, RemovedTemp> {
    try {
      return readJsonDurable<Record<string, RemovedTemp>>(this.d.file) ?? {};
    } catch (e) {
      this.d.log(`${this.d.file}: ${(e as Error).message}`);
      return {};
    }
  }

  private save(): void {
    try {
      writeJsonDurable(this.d.file, Object.fromEntries(this.gone));
    } catch (e) {
      this.d.log(`${this.d.file}: ${(e as Error).message}`);
    }
  }
}
