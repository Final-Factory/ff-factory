/**
 * w11567 step 4: a light project's daemon in the main daemon's own process, in place of a child process of its own. ChildDaemons
 * starts, asks and ends it as it does a child: to it this is one more process, which ends when its stdin ends.
 *
 * What a process gives and this cannot:
 * - An end that takes everything along. A daemon that ended may leave a sweep or a timer behind, and a second one of the project
 *   beside those would be two on the same folders. So it runs once in a process: its next start is the main daemon's own.
 * - A crash that is only its own. One that takes the process down takes the main daemon down too, so each start is counted on the disk
 *   before it is made, and after MAX_STARTS that did not last, the project has its own process again until the next release.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonDurable } from '../server/durable.ts';
import type { ChildProc } from './childDaemons.ts';

/** `stop` resolves once it is shut down and what it had to write is written. */
export interface InsideDaemon {
  stop(): Promise<void>;
}
/** Starts the daemon of the project's config file. `end`: it ended by itself, with that exit code. `gone`: it is not wanted any more; undefined then. */
export type StartInside = (config: string, env: NodeJS.ProcessEnv, end: (code: number) => void, gone: AbortSignal) => Promise<InsideDaemon | undefined>;

/** `stuck`: it did not end when asked, and nothing but the process's end can end it. */
export function insideProc(start: StartInside, config: string, env: NodeJS.ProcessEnv, o: { failed(e: Error): void; stuck(): void }): ChildProc {
  const events = new EventEmitter();
  // Its end is told from the project's work, and what follows is the main daemon's.
  const asMain = AsyncLocalStorage.snapshot();
  const gone = new AbortController();
  let over = false;
  const end = (code: number) => {
    if (over) return;
    over = true;
    asMain(() => events.emit('exit', code, null));
  };
  const started = start(config, env, end, gone.signal);
  started.catch((e: Error) => {
    asMain(() => o.failed(e));
    end(1);
  });
  const stop = () => {
    if (gone.signal.aborted) return;
    gone.abort();
    started.then((d) => d?.stop()).then(
      () => end(0),
      () => end(1),
    );
  };
  return {
    pid: undefined,
    stdin: { end: stop } as unknown as ChildProc['stdin'],
    kill: () => {
      if (over) return false;
      o.stuck();
      end(1);
      return true;
    },
    once: events.once.bind(events) as unknown as ChildProc['once'],
  };
}

type Counted = Record<string, { version: string; starts: number }>;

/** The starts inside of each project that have not lasted yet, by release, in the main daemon's folder. */
export class InsideStarts {
  static readonly MAX_STARTS = 2;
  private readonly file: string;
  private readonly version: string;
  constructor(appDir: string, version: string) {
    this.file = path.join(appDir, 'inside-starts.json');
    this.version = version;
  }

  private read(): Counted {
    try {
      // sync-ok: before a project's start only, of which nothing may be begun until it is counted
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Counted;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }

  /** Counts one more start. False: too many did not last, or it could not be written down. */
  begin(project: string): boolean {
    try {
      const all = this.read();
      const starts = all[project]?.version === this.version ? all[project].starts : 0;
      if (starts >= InsideStarts.MAX_STARTS) return false;
      writeJsonDurable(this.file, { ...all, [project]: { version: this.version, starts: starts + 1 } });
      return true;
    } catch {
      return false;
    }
  }

  /** The start it runs on lasted, or ended because it was told to. */
  lasted(project: string): void {
    try {
      const { [project]: was, ...rest } = this.read();
      if (was) writeJsonDurable(this.file, rest);
    } catch {
      // counted once too often: its own process at worst
    }
  }
}
