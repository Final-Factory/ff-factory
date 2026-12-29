import fs from 'node:fs';
import path from 'node:path';

// w11595: apart from childDaemons.ts, whose imports reach npm packages: evidenceGate.ts is loaded by scripts that run before `npm ci`.

/**
 * What a child's runs are fenced from besides its own secrets (review of S3, item 1), written by the parent into
 * `<child appDir>/fence.json` at every start and every change of its children: the parent's secrets folders and every
 * other child's, and the parent's daemon folder, whose code the child runs (Linux holds the read rules until its `app`
 * is the code link, readFenceOnHeld). The child's `read-fence` mode file is the parent's, copied beside it.
 */
export interface ChildFence {
  secrets: string[];
  codeAppDir: string;
}

export const childFenceFile = (appDir: string) => path.join(appDir, 'fence.json');

function fenceOf(text: string): ChildFence | undefined {
  const v = JSON.parse(text) as Partial<ChildFence>;
  if (typeof v.codeAppDir !== 'string' || !path.isAbsolute(v.codeAppDir) || !Array.isArray(v.secrets)) return undefined;
  const secrets = v.secrets.filter((s): s is string => typeof s === 'string' && path.isAbsolute(s) && path.basename(s).toLowerCase() === 'secrets');
  return { secrets, codeAppDir: v.codeAppDir };
}

/** A child's fence.json, checked: absolute paths only, and only folders named `secrets` (as secretsDirs); undefined when none. */
export function readChildFence(appDir: string): ChildFence | undefined {
  try {
    return fenceOf(fs.readFileSync(childFenceFile(appDir), 'utf8'));
  } catch {
    return undefined;
  }
}

/** How old a kept fence.json may be before a call reads it again beside its answer, and before it reads it first. */
const FENCE_AGAIN_MS = 3000;
const FENCE_KEEP_MS = 60_000;
/** How long a read off the loop that found no fence file answers for the calls right after it (a timer that waits for fresh() first). */
const FENCE_NONE_MS = 1000;

/**
 * w10397: readChildFence for the child daemon's loop, which asks at every look at the shared root: one read held LothDesktop's
 * Final Factory daemon for 12.5 s and one for 6.0 s (2026-12-27). A call answers with the last read and has the file read again
 * off the loop; only the first call, and one whose last read is FENCE_KEEP_MS old, reads here. A read that fails or meets a file
 * half written keeps what is known, so no secrets folder opens over it. A run's start waits for `fresh`.
 */
export class ChildFenceFile {
  private had?: { at: number; fence?: ChildFence };
  private reading?: Promise<void>;
  /** When a read off the loop last began that found no fence. */
  private none = -Infinity;
  private readonly appDir: () => string;
  private readonly now: () => number;

  constructor(appDir: () => string, now: () => number = () => performance.now()) {
    this.appDir = appDir;
    this.now = now;
  }

  get(): ChildFence | undefined {
    const age = this.had ? this.now() - this.had.at : Infinity;
    if ((age >= FENCE_KEEP_MS || !this.had?.fence) && this.now() - this.none < FENCE_NONE_MS) return undefined;
    if (age >= FENCE_KEEP_MS) this.had = { at: this.now(), fence: readChildFence(this.appDir()) };
    // Nothing known is never kept: the parent may write the file at any moment.
    else if (!this.had!.fence) this.had = { at: this.had!.at, fence: readChildFence(this.appDir()) };
    else if (age >= FENCE_AGAIN_MS) void this.refresh();
    return this.had!.fence;
  }

  /** The file read again by a read that began after this call. Never throws. */
  async fresh(): Promise<void> {
    await this.reading;
    await this.refresh();
  }

  private refresh(): Promise<void> {
    return (this.reading ??= this.read().finally(() => (this.reading = undefined)));
  }

  private async read(): Promise<void> {
    const at = this.now();
    try {
      const fence = fenceOf(await fs.promises.readFile(childFenceFile(this.appDir()), 'utf8'));
      if (fence && at >= (this.had?.at ?? -Infinity)) this.had = { at, fence };
    } catch (e) {
      // Only a file that is not there says there is no fence: after any other error the next call reads it itself.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.none = at;
      // Kept as it was: a call reads it itself once that is FENCE_KEEP_MS old.
    }
  }
}
