/**
 * w8242: a paused machine runs no sccache server. lothsahn, 2026-12-04: "Can we shutdown sscache when the daemon is paused and
 * resume it when the daemon is restarted?" Any local process can reach a server's port (w8219 put the runner cache back on for
 * Low-fenced Windows machines), and a paused machine does no work, so nothing of the compile cache should listen there.
 *
 * The servers (w7864, w8066, w8117):
 * - an ffu slot's: started by `ffu-slot take` (or by its build's own sccache client, from the shell `take` set up), inside the
 *   holder's fence; READ_WRITE on the disk level since w8290; idle timeout 600 s; stopped by `release` and the slot sweep. On Windows on the slot's registry
 *   port, on macOS and Linux on its holder's UNIX socket (compileCache.ts slotServerAddr);
 * - a CI runner's: started by the job's ci-actions `rust-cache` start step on the runner's registry port (FF_SCCACHE_PORT of the
 *   runner's .ff-compile-cache.env), stopped by its `stop` step (`if: always()`); a job killed before it leaves its server to
 *   its 1800 s idle timeout.
 * Neither runs while the machine is idle, and nothing here starts one: after an unpause, or a daemon restart, the next `take` or
 * build starts the slot's server and the next job its own, from the cache folder, which is never touched here (warm caches).
 *
 * What PauseStop runs here, at its deadline (90 s, after every worker's process tree is ended) and at every resweep (15 s):
 * - every slot server and every runner server the daemon knows the address of is asked to stop (`sccache --stop-server`, the
 *   daemon's own program, fenced as the breaker runs it), except a runner's while a CI job runs on that runner (asked again
 *   just before each stop): its compiles are never cut. That job's own stop step ends it; a resweep after the job ends stops
 *   one it left. Only addresses the port registry already holds are tried (peek): a pause never gives a slot or a runner a
 *   port, with the cache on or off (review w8250);
 * - then, only while no CI job runs on the machine at all (asked after the stops and again before each kill), any process still running one of the two sccache programs FF
 *   Factory places (the daemon's own copy and the worker root's tools/ copy) is ended: a server on an address the daemon does
 *   not know (a runner on rust-cache's fallback port, a slot whose holder stamp moved). A person's own sccache, from any other
 *   path, is never touched.
 */
import type { SlotServerAddr } from './compileCache.ts';
import { addrText } from './compileCache.ts';

export interface SccacheServer {
  /** In a line a person reads: "slot2", "runner ffu-lothdesktop-1". */
  what: string;
  at: SlotServerAddr;
  /** A runner's root: its server is left alone while a job runs on that runner. */
  runnerRoot?: string;
}

export interface PauseSccacheDeps {
  /** Every slot's and runner's server address the daemon knows (whether or not one runs there). */
  servers(): Promise<SccacheServer[]>;
  /** The CI jobs running now (a parked one too: it may start its server any moment): their runner roots. */
  jobs(): Promise<string[]>;
  /** Whether something answers at `at`. */
  listening(at: SlotServerAddr): Promise<boolean>;
  /** `sccache --stop-server` for `at` with the daemon's own program; false when it could not run (no program, no fence). */
  stop(at: SlotServerAddr): Promise<boolean>;
  /** Processes whose program is one of the sccache copies FF Factory places. */
  procs(): Promise<{ pid: number; cmd: string }[]>;
  kill(pid: number): Promise<boolean>;
  /** w11563: ffu slot `slot`, or any slot, is held by a worker this portal does not know: that worker's servers are left running. */
  theirs?(slot?: string): boolean;
  sameRoot(a: string, b: string): boolean;
  wait(ms: number): Promise<void>;
  log(line: string): void;
}

export class PauseSccache {
  private readonly d: PauseSccacheDeps;
  /**
   * Lines that would say the same each resweep (a runner left to its job, a stop that cannot run or does not take, a process
   * that will not end): said once per pause, so a long pause's log and events stay quiet (review w8250).
   */
  private said = new Set<string>();

  constructor(d: PauseSccacheDeps) {
    this.d = d;
  }

  /** The pause ended: what was said once is said again at the next pause. */
  reset(): void {
    this.said.clear();
  }

  /** Stop what runs (see the file's comment): what was done, in words. Never throws. */
  async stopAll(): Promise<string[]> {
    const done: string[] = [];
    const once = (line: string) => {
      if (this.said.has(line)) return;
      this.said.add(line);
      done.push(line);
    };
    // asked again just before each act (review w8250): a stop or a kill can take seconds each, and a CI job may start meanwhile
    const busy = async (root: string) => (await this.d.jobs()).some((r) => this.d.sameRoot(r, root));
    try {
      for (const s of await this.d.servers()) {
        if (!(await this.d.listening(s.at))) continue;
        if (!s.runnerRoot && this.d.theirs?.(s.what)) {
          once(`sccache of ${s.what} (${addrText(s.at)}) left running: a worker this computer's portal does not know holds the slot (w11563)`);
          continue;
        }
        if (s.runnerRoot && (await busy(s.runnerRoot))) {
          once(`sccache of ${s.what} (${addrText(s.at)}) left to its running CI job, whose own stop step ends it (stopped here once the job is over)`);
          continue;
        }
        if (!(await this.d.stop(s.at))) {
          once(`sccache of ${s.what} (${addrText(s.at)}): could not ask it to stop`);
          continue;
        }
        // the stop answers before the listener is gone
        for (let n = 0; n < 20 && (await this.d.listening(s.at)); n++) await this.d.wait(100);
        if (await this.d.listening(s.at)) once(`sccache of ${s.what} (${addrText(s.at)}) still listens after its stop`);
        else done.push(`sccache of ${s.what} (${addrText(s.at)}) stopped`);
      }
      // Stragglers on addresses the daemon does not know: only while no CI job runs here, asked now, after the stops above, and
      // again before each kill, so no job's server is cut (a runner's server runs the daemon's own copy, w8117).
      if (!this.d.theirs?.() && !(await this.d.jobs()).length) {
        for (const p of await this.d.procs()) {
          if ((await this.d.jobs()).length) break;
          if (await this.d.kill(p.pid)) done.push(`sccache process ${p.pid} ended (${p.cmd.slice(0, 120)})`);
          else once(`sccache process ${p.pid}: could not end it`);
        }
      }
    } catch (e) {
      once(`sccache: ${(e as Error).message}`);
    }
    return done;
  }
}

/** A path as compared here: forward slashes, no trailing one, and on Windows any case. */
const norm = (p: string, platform: NodeJS.Platform) => {
  const k = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? k.toLowerCase() : k;
};

/** Whether two paths name one folder (by spelling: the runner roots come from the same census). */
export const samePathOn = (a: string, b: string, platform: NodeJS.Platform) => norm(a, platform) === norm(b, platform);

/**
 * The processes in `procs` whose program is one of `exes` (the sccache copies FF Factory places): the command line starts with
 * that path, quoted or not, followed by its end or a space. Any other sccache (a person's own, another install's) is not one.
 */
export function sccacheProcs<P extends { pid: number; cmd: string }>(procs: readonly P[], exes: readonly string[], platform: NodeJS.Platform): P[] {
  const want = exes.map((e) => norm(e, platform));
  return procs.filter((p) => {
    const c = norm(p.cmd.trim(), platform);
    return want.some((w) => {
      for (const head of [w, `"${w}"`]) if (c === head || c.startsWith(`${head} `)) return true;
      return false;
    });
  });
}

/**
 * Ends `pid`: asked (SIGTERM; on Windows the same TerminateProcess), then forced after 2 s. Whether it is gone.
 * `same` is asked right before each signal: false (another program has the pid by now) sends none.
 */
export async function endPid(pid: number, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), same: () => Promise<boolean> = async () => true): Promise<boolean> {
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  if (!(await same())) return !alive();
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return !alive();
  }
  for (let n = 0; n < 20 && alive(); n++) await wait(100);
  if (!alive()) return true;
  if (!(await same())) return !alive();
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* gone meanwhile, or not ours */
  }
  await wait(200);
  return !alive();
}
