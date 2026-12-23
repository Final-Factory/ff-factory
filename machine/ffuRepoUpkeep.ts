import fs from 'node:fs';
import path from 'node:path';
import { repoDir } from './ffuSlots.ts';

/**
 * w10397: git's own maintenance (gc --auto) of the ffu slots' shared clone, run by the daemon outside the slots' lock. A fetch
 * used to start it, and Git for Windows runs it in the foreground, so a take repacked the clone while every other slot
 * request on the computer waited. git takes its own lock for it, and fetches and checkouts go on beside it; the clone's
 * gc.pruneExpire is `never` (ensureRepo), so no slot loses an object it borrows.
 */
export const UPKEEP_GIT = ['maintenance', 'run', '--auto', '--quiet'];
export const UPKEEP_EVERY_MS = 24 * 3_600_000;
/** On a computer at 100% CPU a repack was seen to take over ten minutes; one cut off here is started again the next day. */
export const UPKEEP_LIMIT_MS = 60 * 60_000;

export class FfuRepoUpkeep {
  private running = false;
  private readonly d: { root: () => string | undefined; run: (repo: string) => Promise<void>; log: (s: string) => void; now?: () => number };

  constructor(d: FfuRepoUpkeep['d']) {
    this.d = d;
  }

  /** Run it when a day has passed since it last started (a stamp in the clone, so daemon restarts do not repeat it). Never throws. */
  async look(): Promise<boolean> {
    const root = this.d.root();
    if (!root || this.running) return false;
    this.running = true;
    const now = this.d.now ?? Date.now;
    try {
      const repo = repoDir(root);
      const stamp = path.join(repo, 'ff-upkeep');
      const last = (await fs.promises.stat(stamp).catch(() => undefined))?.mtimeMs;
      if (last !== undefined && now() - last < UPKEEP_EVERY_MS) return false;
      if (!(await fs.promises.stat(path.join(repo, 'HEAD')).catch(() => undefined))) return false; // no clone yet
      await fs.promises.writeFile(stamp, '');
      const from = now();
      await this.d.run(repo);
      this.d.log(`ffu slots: git maintenance of the shared clone took ${Math.round((now() - from) / 1000)} s (w10397)`);
      return true;
    } catch (e) {
      this.d.log(`ffu slots: git maintenance of the shared clone failed, tried again in a day: ${(e as Error).message}`);
      return false;
    } finally {
      this.running = false;
    }
  }
}
