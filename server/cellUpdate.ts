import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Minimal subset of instances.json fields needed by the cell updater (kept self-contained so server/ never imports scripts/). */
export interface CellInstanceEntry {
  name: string;
  dir: string;
  app?: string;
  config?: string;
}

export interface CellInstanceList {
  version?: number;
  nodeDir?: string;
  self?: string;
  instances: CellInstanceEntry[];
}

// w11167: every look below leaves the event loop free. The hub asks all cells of a computer at once, and on 2026-12-25 a slow disk
// held this lookup's realpath, and with it five portals, for 19 s.
const exists = (file: string) => fs.promises.access(file).then(() => true, () => false);

const stripBom = (s: string) => s.replace(/^\uFEFF/, '');

async function readInstanceList(file: string): Promise<CellInstanceList> {
  const parsed = JSON.parse(stripBom(await fs.promises.readFile(file, 'utf8'))) as CellInstanceList;
  if (parsed?.version !== 1 || !Array.isArray(parsed.instances)) {
    throw new Error(`${file}: expected version 1 instances list`);
  }
  return parsed;
}

async function readInstancePort(inst: CellInstanceEntry): Promise<number> {
  const cfgPath = inst.config ?? path.join(inst.dir, 'config.json');
  const cfg = JSON.parse(stripBom(await fs.promises.readFile(cfgPath, 'utf8'))) as { port?: number };
  return cfg.port ?? 8787;
}

/**
 * w10801: On-demand project-cell updater trigger (`POST /internal/cell-update`).
 *
 * When the hub verifies a new deploy (or an admin / ops_worker asks for an immediate roll),
 * the hub calls `POST /internal/cell-update` over the signed hub<->cell internal channel.
 * The cell locates its host's `ff-instances-update` updater checkout and `instances.json`,
 * identifies its own entry in the list, and spawns `update-all.ts --list <list> --only <name> --immediate`
 * detached so it outlives the cell's own drain/restart.
 */

const SHA = /^[0-9a-f]{7,40}$/i;
const DEFAULT_COOLDOWN_MS = 15_000;

export interface CellUpdateRequest {
  sha?: string;
  immediate: boolean;
}

export interface DiscoveredUpdater {
  node: string;
  script: string;
  listFile: string;
  instance: string;
}

export interface CellUpdaterDeps {
  project: string;
  /** The cell's own ff-factory app folder (e.g. F:\ffw\lens-factory\app). */
  appDir: string;
  port?: number;
  platform?: NodeJS.Platform;
  log: (line: string) => void;
  now?: () => number;
  cooldownMs?: number;
  /** Override updater discovery for unit tests. */
  discover?: () => DiscoveredUpdater | LookupFailure | Promise<DiscoveredUpdater | LookupFailure>;
  /** Override detached spawn for unit tests. */
  spawnDetached?: (node: string, args: string[], cwd: string) => { pid?: number };
}

/** Validate POST /internal/cell-update body. */
export function checkCellUpdateBody(body: unknown): CellUpdateRequest | string {
  if (body === undefined || body === null) return { immediate: true };
  if (typeof body !== 'object' || Array.isArray(body)) return 'body must be a JSON object';
  const b = body as Record<string, unknown>;
  let sha: string | undefined;
  if (b.sha !== undefined) {
    if (typeof b.sha !== 'string' || !SHA.test(b.sha.trim())) return 'sha must be a 7-40 character hex commit hash';
    sha = b.sha.trim().toLowerCase();
  }
  if (b.immediate !== undefined && typeof b.immediate !== 'boolean') return 'immediate must be a boolean';
  return { ...(sha ? { sha } : {}), immediate: b.immediate ?? true };
}

/** Parse ff-instances-update scheduled task arguments to extract node, update-all.ts script, and --list path. */
export function parseTaskUpdaterArgs(args: string): { node?: string; script?: string; listFile?: string } {
  const listFile = /--list\s+(?:"([^"]+)"|(\S+))/i.exec(args)?.slice(1).find(Boolean);
  const script = /(?:"([^"]*update-all\.ts)"|(\S*update-all\.ts))/i.exec(args)?.slice(1).find(Boolean);
  const node = /(?:"([^"]*node(?:\.exe)?)"|(\S*node(?:\.exe)?))/i.exec(args)?.slice(1).find(Boolean);
  return { node, script, listFile };
}

const normPath = (p: string, win: boolean) => {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return win ? resolved.toLowerCase() : resolved;
};

/** Find the instance entry in `list` corresponding to this cell (by appDir, port, or project name). */
export async function findMatchingInstance(
  list: CellInstanceList,
  hint: { project: string; appDir: string; port?: number; platform?: NodeJS.Platform },
): Promise<string | undefined> {
  const win = (hint.platform ?? process.platform) === 'win32';
  const wantApp = normPath(hint.appDir, win);
  for (const inst of list.instances) {
    const app = normPath(inst.app ?? path.join(inst.dir, 'app'), win);
    if (app === wantApp) return inst.name;
  }
  if (hint.port !== undefined) {
    for (const inst of list.instances) {
      try {
        if ((await readInstancePort(inst)) === hint.port) return inst.name;
      } catch {
        /* config unreadable */
      }
    }
  }
  const slug = hint.project.toLowerCase();
  const byName = list.instances.find((inst) => inst.name.toLowerCase() === slug);
  return byName?.name;
}

type LookupHint = { project: string; appDir: string; port?: number; platform?: NodeJS.Platform };
export type LookupFailure = { error: string; status: number };

/** What the ff-instances-update scheduled task runs (its arguments), or why it is not known. */
export type TaskLookup = () => Promise<{ args: string } | { why: string }>;

const TASK_LOOKUP_MS = 10_000;

/** Windows: ask Task Scheduler. Never spawnSync: on a busy computer this takes seconds, and the cell's portal runs on (w10938). */
const askScheduledTask: TaskLookup = () =>
  new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "$t = Get-ScheduledTask -TaskName 'ff-instances-update' -ErrorAction SilentlyContinue; if ($t) { $t.Actions[0].Arguments }"],
      { encoding: 'utf8', windowsHide: true, timeout: TASK_LOOKUP_MS },
      (e, stdout) => {
        if (e) resolve({ why: e.killed ? `the scheduled task lookup timed out after ${TASK_LOOKUP_MS / 1000} s` : `the scheduled task lookup failed (${e.code ?? 'no exit code'})` });
        else if (!stdout.trim()) resolve({ why: 'no scheduled task ff-instances-update is visible to this portal' });
        else resolve({ args: stdout.trim() });
      },
    );
  });

const realPath = (p: string) => fs.promises.realpath(p).catch(() => p);

/**
 * The updater's list, looked for in every folder above the cell's: `<folder>/instances/instances.json`, then
 * `<folder>/instances.json`. Cells sit at different depths (F:/ffw/ben-factory, F:/ffw/demos/audiology-demo; w10938).
 * Only a list with an instance whose app folder is this cell's counts: a port or a name alone could be another
 * computer's or a test's list, and would update another folder. `passed` says why each list found was not taken.
 */
export async function findListAbove(hint: LookupHint): Promise<{ listFile: string; list: CellInstanceList; instance: string } | { passed: string[] }> {
  const win = (hint.platform ?? process.platform) === 'win32';
  const wantApp = normPath(await realPath(hint.appDir), win);
  const passed: string[] = [];
  for (let dir = path.dirname(path.dirname(path.resolve(hint.appDir))); ; dir = path.dirname(dir)) {
    for (const listFile of [path.join(dir, 'instances', 'instances.json'), path.join(dir, 'instances.json')]) {
      if (!(await exists(listFile))) continue;
      try {
        const list = await readInstanceList(listFile);
        for (const i of list.instances) {
          if (normPath(await realPath(i.app ?? path.join(i.dir, 'app')), win) === wantApp) return { listFile, list, instance: i.name };
        }
        passed.push(`${listFile} does not list this cell`);
      } catch (e) {
        passed.push(`could not read ${listFile}: ${(e as Error).message}`);
      }
    }
    if (path.dirname(dir) === dir) return { passed };
  }
}

/**
 * Find the updater for this cell: the list in a folder above it, and only when there is none, the scheduled task
 * (Windows). A failure is 503 with every reason, never 404: the lead reads 404 as "this cell has no such call" (w10938).
 */
export async function discoverUpdater(hint: LookupHint, askTask: TaskLookup = askScheduledTask): Promise<DiscoveredUpdater | LookupFailure> {
  const platform = hint.platform ?? process.platform;
  let script: string | undefined;
  let node: string | undefined;
  let found: { listFile: string; list: CellInstanceList; instance: string };

  const above = await findListAbove(hint);
  if ('listFile' in above) {
    found = above;
  } else {
    const why = above.passed.length ? above.passed : [`no instances.json in any folder above ${path.dirname(hint.appDir)}`];
    const fail = (reason: string): LookupFailure => ({ status: 503, error: `updater not found: ${[...why, reason].join('; ')}` });
    if (platform !== 'win32') return { status: 503, error: `updater not found: ${why.join('; ')}` };
    const task = await askTask();
    if ('why' in task) return fail(task.why);
    const parsed = parseTaskUpdaterArgs(task.args);
    if (!parsed.listFile || !(await exists(parsed.listFile))) return fail(`the scheduled task's list ${parsed.listFile ?? '(none given)'} does not exist`);
    if (parsed.script && (await exists(parsed.script))) script = parsed.script;
    if (parsed.node && (await exists(parsed.node))) node = parsed.node;
    let list: CellInstanceList;
    try {
      list = await readInstanceList(parsed.listFile);
    } catch (e) {
      return fail(`could not read ${parsed.listFile}: ${(e as Error).message}`);
    }
    const instance = await findMatchingInstance(list, hint);
    if (!instance) return fail(`cell "${hint.project}" (${hint.appDir}) is not listed in ${parsed.listFile}`);
    found = { listFile: parsed.listFile, list, instance };
  }

  const { listFile, list, instance } = found;
  if (!script) {
    const candidates = [
      list.self ? path.join(list.self, 'scripts', 'instance', 'update-all.ts') : undefined,
      path.join(path.dirname(listFile), 'app', 'scripts', 'instance', 'update-all.ts'),
      path.join(hint.appDir, 'scripts', 'instance', 'update-all.ts'),
    ].filter((c): c is string => !!c);
    for (const c of candidates) {
      if (await exists(c)) {
        script = c;
        break;
      }
    }
  }
  if (!script) return { status: 503, error: `updater not found: update-all.ts not found for ${listFile}` };

  const resolvedNode = node ?? (list.nodeDir ? path.join(list.nodeDir, platform === 'win32' ? 'node.exe' : 'node') : process.execPath);
  return { node: (await exists(resolvedNode)) ? resolvedNode : process.execPath, script, listFile, instance };
}

function defaultSpawnDetached(node: string, args: string[], cwd: string): { pid?: number } {
  const child = spawn(node, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return { pid: child.pid };
}

type CellUpdateAnswer = { status: number; body: Record<string, unknown> };

/** Cell-side handler for `POST /internal/cell-update`. */
export class CellUpdater {
  private readonly d: CellUpdaterDeps;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private lastTriggeredAt = -Infinity;
  private lastInstance: string | undefined;
  private running: Promise<CellUpdateAnswer> | undefined;

  constructor(d: CellUpdaterDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.cooldownMs = d.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  async trigger(body: unknown): Promise<CellUpdateAnswer> {
    const parsed = checkCellUpdateBody(body);
    if (typeof parsed === 'string') return { status: 400, body: { error: parsed } };

    // The lookup may take seconds: a call that comes meanwhile gets the same answer, never a second updater.
    if (this.running) {
      const r = await this.running;
      return r.status === 200 ? { status: 200, body: { ...r.body, triggered: false, alreadyRunning: true } } : r;
    }
    this.running = this.start(parsed);
    try {
      return await this.running;
    } finally {
      this.running = undefined;
    }
  }

  private async start(parsed: CellUpdateRequest): Promise<CellUpdateAnswer> {
    const now = this.now();
    if (now - this.lastTriggeredAt < this.cooldownMs && this.lastInstance) {
      return {
        status: 200,
        body: { ok: true, triggered: false, alreadyRunning: true, instance: this.lastInstance },
      };
    }

    const found = this.d.discover
      ? await this.d.discover()
      : await discoverUpdater({ project: this.d.project, appDir: this.d.appDir, port: this.d.port, platform: this.d.platform });
    if ('error' in found) {
      this.d.log(`cell ${this.d.project}: on-demand update not started: ${found.error}`);
      return { status: found.status, body: { error: found.error } };
    }

    const args = [
      found.script,
      '--list',
      found.listFile,
      '--only',
      found.instance,
      ...(parsed.immediate ? ['--immediate'] : []),
    ];
    const cwd = path.resolve(path.dirname(found.script), '..', '..');
    const spawnFn = this.d.spawnDetached ?? defaultSpawnDetached;
    let pid: number | undefined;
    try {
      pid = spawnFn(found.node, args, cwd).pid;
    } catch (e) {
      const error = `failed to spawn update-all: ${(e as Error).message}`;
      this.d.log(`cell ${this.d.project}: on-demand update not started: ${error}`);
      return { status: 500, body: { error } };
    }

    this.lastTriggeredAt = now;
    this.lastInstance = found.instance;
    this.d.log(
      `cell ${this.d.project}: triggered on-demand update-all --only ${found.instance}${parsed.immediate ? ' --immediate' : ''} (pid ${pid ?? '?'}${parsed.sha ? `, target ${parsed.sha.slice(0, 9)}` : ''})`,
    );
    return {
      status: 200,
      body: {
        ok: true,
        triggered: true,
        instance: found.instance,
        pid,
        immediate: parsed.immediate,
        ...(parsed.sha ? { sha: parsed.sha } : {}),
      },
    };
  }
}
