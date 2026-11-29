// w7019 (lothsahn, on BEAST's ffu runner in C:\Users\rydin\ffu-runner: "Yes move it and cleanup the c:"): every ffu CI
// runner, on every machine and OS, is installed and run from <worker root>/ffu-runners/<name>. This is stage 1 of the
// lockout rule (lothsahn): it only looks and says. Each daemon finds the ffu runners it owns (machine/runnerOwner.ts) as
// the other runner modules do (Linux: its systemd user units, machine/runnerUnits.ts; macOS: its LaunchAgents; Windows:
// the running listeners and <root>/ffu-runners, machine/runnerEnv.ts), and says once in its log, as a "runner units:" line,
// each one whose folder is not <root>/ffu-runners/<folder>, with the folder a re-place would make it in. It changes
// nothing: the runner keeps running where it is. A later stage (its own pull request, switched on only with lothsahn's go)
// re-makes such a runner inside the root while it is idle, never mid-job.
//
// An ffu runner is one whose .runner (the runner's own registration file, written by config.cmd / config.sh) names the
// organisation runner group ffu-machines or the Final-Factory/ffu repository (w6824); the game repo's runners and any
// other repository's are left out.
import fs from 'node:fs';
import path from 'node:path';

export type PlacePlatform = 'linux' | 'darwin' | 'win32';

export interface PlacedRunner {
  /** The unit, launchd label or folder name it is known by on this machine. */
  name: string;
  /** Its folder (Windows: with backslashes). */
  root: string;
}

export interface RunnerRegistration {
  agentName?: string;
  poolName?: string;
  gitHubUrl?: string;
}

/** The registration in <root>/.runner (UTF-8, often with a byte order mark), undefined when it cannot be read. */
export function readRegistration(root: string, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): RunnerRegistration | undefined {
  try {
    const j = JSON.parse(read(path.join(root, '.runner')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string) : undefined);
    return { agentName: s('agentName'), poolName: s('poolName'), gitHubUrl: s('gitHubUrl') };
  } catch {
    return undefined;
  }
}

/** Whether a registration is an ffu runner's: the org group ffu-machines, or the Final-Factory/ffu repository. */
export function isFfuRunner(r: RunnerRegistration | undefined): boolean {
  if (!r) return false;
  if ((r.poolName ?? '').toLowerCase() === 'ffu-machines') return true;
  return /^https:\/\/github\.com\/final-factory\/ffu\/?$/i.test(r.gitHubUrl ?? '');
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');

/** The ffu-runners folder of a worker root. */
export function runnersHome(workerRoot: string, platform: PlacePlatform): string {
  const out = `${norm(workerRoot)}/ffu-runners`;
  return platform === 'win32' ? out.replace(/\//g, '\\') : out;
}

/** Whether a runner folder is <worker root>/ffu-runners/<one folder> (Windows: not case sensitive). */
export function placedInside(root: string, workerRoot: string, platform: PlacePlatform): boolean {
  const home = norm(runnersHome(workerRoot, platform));
  const x = norm(root);
  const [h, r] = platform === 'win32' ? [home.toLowerCase(), x.toLowerCase()] : [home, x];
  if (!r.startsWith(`${h}/`)) return false;
  const rest = r.slice(h.length + 1);
  return rest.length > 0 && !rest.includes('/');
}

/**
 * Where a runner outside the root would be re-made: <root>/ffu-runners/<its registered name>, else its folder's name. A
 * name that is not a plain folder name (or ffu-runners' shared cargo, rustup and cmake folders) gives none.
 */
export function placeTarget(r: PlacedRunner, reg: RunnerRegistration | undefined, workerRoot: string, platform: PlacePlatform): string | undefined {
  const name = reg?.agentName || path.posix.basename(norm(r.root));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || /^(cargo|rustup|cmake.*|tmp|_.*)$/i.test(name)) return undefined;
  const home = runnersHome(workerRoot, platform);
  return platform === 'win32' ? `${home}\\${name}` : `${home}/${name}`;
}

export interface RunnerPlaceDeps {
  platform: PlacePlatform;
  /** The worker root; without one nothing is looked at. */
  workerRoot: string | undefined;
  /** The runners on this machine (every OS's own way of finding them). */
  runners(): Promise<PlacedRunner[]>;
  /** Whether this instance owns the runner (machine/runnerOwner.ts); another instance's is not its to judge. */
  owns(root: string): boolean;
  registration(root: string): RunnerRegistration | undefined;
  /** Whether a path exists (a re-place target already taken). */
  exists?(p: string): boolean;
  log(text: string): void;
}

export interface PlaceFinding {
  name: string;
  root: string;
  agentName?: string;
  target?: string;
}

/** Stage 1 (w7019): finds the owned ffu runners outside <root>/ffu-runners and says each once. Changes nothing. */
export class RunnerPlace {
  private readonly d: RunnerPlaceDeps;
  private ticking = false;
  private said = new Set<string>();
  private last: PlaceFinding[] = [];

  constructor(d: RunnerPlaceDeps) {
    this.d = d;
  }

  /** The runners found outside the root at the last look. */
  outside(): PlaceFinding[] {
    return this.last;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.sayOnce('error', `runner units: runner placement could not look: ${(e as Error).message} (w7019)`);
    } finally {
      this.ticking = false;
    }
  }

  private sayOnce(key: string, text: string) {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.d.log(text);
  }

  private async step() {
    const wr = this.d.workerRoot;
    if (!wr) return;
    const p = this.d.platform;
    const found: PlaceFinding[] = [];
    let ffu = 0;
    for (const r of await this.d.runners()) {
      const reg = this.d.registration(r.root);
      if (!isFfuRunner(reg) || !this.d.owns(r.root)) continue;
      ffu++;
      if (placedInside(r.root, wr, p)) continue;
      const target = placeTarget(r, reg, wr, p);
      found.push({ name: r.name, root: r.root, ...(reg?.agentName ? { agentName: reg.agentName } : {}), ...(target ? { target } : {}) });
      const taken = target && (this.d.exists ?? fs.existsSync)(target) ? ` (${target} already exists: a re-place would need another name)` : '';
      this.sayOnce(
        `out/${norm(r.root).toLowerCase()}`,
        `runner units: ${r.name} (${r.root}${reg?.agentName && reg.agentName !== r.name ? `, registered as ${reg.agentName}` : ''}) is installed outside ${runnersHome(wr, p)}: left where it is and running (warn only); ${target ? `a re-place would re-make it in ${target}${taken}` : 'its name is not a folder name a re-place could use'} while it is idle (w7019)`,
      );
    }
    // lothsahn: at most 2 ffu runners per machine; said, never acted on here
    if (ffu > 2) this.sayOnce(`count/${ffu}`, `runner units: this install owns ${ffu} ffu runners, more than the 2 a machine keeps (w7019)`);
    this.last = found;
  }
}
