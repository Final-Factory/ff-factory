// w6847: keep each CI runner's ci-park hook copy fresh. The game repo's job-started hook
// (scripts/bench/install_ci_runner_hook.sh) runs copies of scripts/bench/bench_queue.py and ci_runner_hook.sh in
// <runner>/bench-hook/, taken when it was installed, and nothing refreshed them. A copy from before w5545 (game repo
// f64dd40a91, 2026-11-25) looks for tickets in <root>/tmp/bench.lock while the daemon keeps them in
// <root>/daemon/bench.queue, so it parked no job during an exclusive timing: measured on biscuit (w6839, ffu-biscuit-2's copy
// from 11-06 returned at once under ticket t00000241 while master's copy waited) and BEAST (w6841, w6849: both copies from
// 11-08 read F:\ffw\tmp\bench.lock). w6837's warn stage logs such a copy once a ticket (machine/benchRunners.ts staleHook);
// this is the refresh stage, a separate change by lothsahn's lockout rule.
//
// Every REFRESH_EVERY_MS the daemon reads both files at the game repo's origin/master in its main clone (git show: nothing
// in the clone changes), and for each running listener's runner folder that this instance owns, that is not an operations
// runner and already has a hook installed (bench-hook/bench_queue.py), it rewrites each file that differs (written beside
// it, then renamed over it, so a job starting meanwhile reads the old or the new file whole). A hook is read whenever a job
// starts, so a refreshed copy takes effect with the next job: no runner restarts. A runner with no hook is left alone: a
// first install also sets ACTIONS_RUNNER_HOOK_JOB_STARTED in .env, which the listener reads only at its start, so it is the
// installer's step (benchRunners.ts warns about it once a ticket). worker-root and python-path stay as the installer wrote
// them. Every failure is said once per runner, file and reason, and changes nothing else.
//
// Setting ciHookRefresh (daemon.json): unset or "enforce" refreshes, "warn" only logs what it would refresh, "off" stops it.
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';

export type HookRefreshMode = 'off' | 'warn' | 'enforce';

/** The files install_ci_runner_hook.sh copies into <runner>/bench-hook/, and where they are in the game repo. */
export const HOOK_FILES = [
  { name: 'bench_queue.py', repo: 'scripts/bench/bench_queue.py' },
  { name: 'ci_runner_hook.sh', repo: 'scripts/bench/ci_runner_hook.sh' },
] as const;
export const HOOK_DIR = 'bench-hook';
/** How often the copies are compared (a hook change lands on master a few times a month at most). */
export const REFRESH_EVERY_MS = 10 * 60_000;

export function hookRefreshMode(real: boolean, configured?: unknown): HookRefreshMode {
  if (!real) return 'off';
  return configured === 'off' || configured === 'warn' ? configured : 'enforce';
}

/** What a hook file should hold: a shell script without CRs (bash -e fails on CRLF; the installer strips them on Windows). */
export function wantText(name: string, text: string): string {
  return name.endsWith('.sh') ? text.replace(/\r/g, '') : text;
}

export interface HookRefreshDeps {
  mode: HookRefreshMode;
  /** The game repo's files at origin/master, by HOOK_FILES name; throws when they cannot be read. */
  source(): Promise<Record<string, string>>;
  census(): Promise<RunnerCensus>;
  opsRunner(root: string): boolean;
  /** w6853: whether this daemon instance owns the runner folder (BEAST runs several instances). */
  owns(root: string): boolean;
  /** A file's text, undefined when it does not exist; throws on any other failure. */
  read(file: string): string | undefined;
  /** Replace a file's text whole (write beside it, rename over it), keeping it executable when exec. */
  write(file: string, text: string, exec: boolean): void;
  log(line: string): void;
  now(): number;
}

export class HookRefresh {
  private readonly d: HookRefreshDeps;
  private last = -Infinity;
  private busy = false;
  /** Failures said, by runner/file -> reason: each said once until it changes or clears. */
  private said = new Map<string, string>();

  constructor(d: HookRefreshDeps) {
    this.d = d;
  }

  private sayOnce(key: string, why: string, line: string) {
    if (this.said.get(key) === why) return;
    this.said.set(key, why);
    this.d.log(line);
  }

  /** Called every minute; compares the copies every REFRESH_EVERY_MS. Answers the files it rewrote (or would, in warn). */
  async tick(force = false): Promise<string[]> {
    if (this.d.mode === 'off' || this.busy) return [];
    if (!force && this.d.now() - this.last < REFRESH_EVERY_MS) return [];
    this.busy = true;
    this.last = this.d.now();
    try {
      return await this.step();
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<string[]> {
    let src: Record<string, string>;
    try {
      src = await this.d.source();
    } catch (e) {
      this.sayOnce('source', (e as Error).message, `ci hook refresh: the game repo's hook files at origin/master could not be read: ${(e as Error).message} (w6847): no copy changed`);
      return [];
    }
    this.said.delete('source');
    let census: RunnerCensus;
    try {
      census = await this.d.census();
    } catch (e) {
      this.sayOnce('census', (e as Error).message, `ci hook refresh: the process listing failed: ${(e as Error).message} (w6847)`);
      return [];
    }
    this.said.delete('census');
    const done: string[] = [];
    const roots = [...new Set(census.listeners.map((l) => l.root))].sort();
    for (const root of roots) {
      if (this.d.opsRunner(root) || !this.d.owns(root)) continue;
      const dir = path.join(root, HOOK_DIR);
      let installed: boolean;
      try {
        installed = this.d.read(path.join(dir, HOOK_FILES[0].name)) !== undefined;
      } catch (e) {
        this.sayOnce(`${root} read`, (e as Error).message, `ci hook refresh: runner ${root}'s hook could not be read: ${(e as Error).message} (w6847)`);
        continue;
      }
      if (!installed) continue;
      for (const f of HOOK_FILES) {
        const file = path.join(dir, f.name);
        const key = `${root} ${f.name}`;
        const text = src[f.name];
        if (text === undefined) continue;
        const want = wantText(f.name, text);
        try {
          const have = this.d.read(file);
          if (have === want) {
            this.said.delete(key);
            continue;
          }
          const was = have === undefined ? 'missing' : `${Buffer.byteLength(have)} bytes`;
          if (this.d.mode === 'warn') {
            this.sayOnce(key, `warn ${was}`, `ci hook refresh: would refresh runner ${root}'s ${HOOK_DIR}/${f.name} (${was}) from the game repo's origin/master (${Buffer.byteLength(want)} bytes) (w6847, warn-only)`);
          } else {
            this.d.write(file, want, f.name.endsWith('.sh'));
            this.said.delete(key);
            this.d.log(`ci hook refresh: runner ${root}'s ${HOOK_DIR}/${f.name} refreshed from the game repo's origin/master (${was} -> ${Buffer.byteLength(want)} bytes); its next job's hook runs it (w6847)`);
          }
          done.push(file);
        } catch (e) {
          this.sayOnce(key, (e as Error).message, `ci hook refresh: runner ${root}'s ${HOOK_DIR}/${f.name} could not be refreshed: ${(e as Error).message} (w6847): left as it was`);
        }
      }
    }
    return done;
  }
}

/** A file's text, undefined when it does not exist. */
export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Write beside the file, then rename over it: a reader sees the old text or the new one whole. */
export function writeTextAtomic(file: string, text: string, exec: boolean) {
  const tmp = `${file}.ff-refresh-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode: exec ? 0o775 : 0o664 });
    if (exec && process.platform !== 'win32') fs.chmodSync(tmp, 0o775);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the write's own error is the one to say */
    }
    throw e;
  }
}
