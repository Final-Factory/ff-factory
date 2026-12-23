import { spawn, spawnSync } from 'node:child_process';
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

const stripBom = (s: string) => s.replace(/^\uFEFF/, '');

function readInstanceList(file: string): CellInstanceList {
  const parsed = JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))) as CellInstanceList;
  if (parsed?.version !== 1 || !Array.isArray(parsed.instances)) {
    throw new Error(`${file}: expected version 1 instances list`);
  }
  return parsed;
}

function readInstancePort(inst: CellInstanceEntry): number {
  const cfgPath = inst.config ?? path.join(inst.dir, 'config.json');
  const cfg = JSON.parse(stripBom(fs.readFileSync(cfgPath, 'utf8'))) as { port?: number };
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
  discover?: () => DiscoveredUpdater | { error: string; status: number };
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
export function findMatchingInstance(
  list: CellInstanceList,
  hint: { project: string; appDir: string; port?: number; platform?: NodeJS.Platform },
): string | undefined {
  const win = (hint.platform ?? process.platform) === 'win32';
  const wantApp = normPath(hint.appDir, win);
  for (const inst of list.instances) {
    const app = normPath(inst.app ?? path.join(inst.dir, 'app'), win);
    if (app === wantApp) return inst.name;
  }
  if (hint.port !== undefined) {
    for (const inst of list.instances) {
      try {
        if (readInstancePort(inst) === hint.port) return inst.name;
      } catch {
        /* config unreadable */
      }
    }
  }
  const slug = hint.project.toLowerCase();
  const byName = list.instances.find((inst) => inst.name.toLowerCase() === slug);
  return byName?.name;
}

function defaultDiscover(hint: { project: string; appDir: string; port?: number; platform?: NodeJS.Platform }): DiscoveredUpdater | { error: string; status: number } {
  const platform = hint.platform ?? process.platform;
  let listFile: string | undefined;
  let script: string | undefined;
  let node: string | undefined;

  if (platform === 'win32') {
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "$t = Get-ScheduledTask -TaskName 'ff-instances-update' -ErrorAction SilentlyContinue; if ($t) { $t.Actions[0].Arguments }"],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    );
    if (r.status === 0 && r.stdout?.trim()) {
      const parsed = parseTaskUpdaterArgs(r.stdout.trim());
      if (parsed.listFile && fs.existsSync(parsed.listFile)) listFile = parsed.listFile;
      if (parsed.script && fs.existsSync(parsed.script)) script = parsed.script;
      if (parsed.node && fs.existsSync(parsed.node)) node = parsed.node;
    }
  }

  if (!listFile) {
    // Fallback: check instances.json beside the cell's parent or sibling `instances` folder.
    const cellRoot = path.dirname(hint.appDir);
    const parent = path.dirname(cellRoot);
    const candidates = [
      path.join(parent, 'instances', 'instances.json'),
      path.join(parent, 'instances.json'),
    ];
    listFile = candidates.find((f) => fs.existsSync(f));
  }

  if (!listFile) {
    return { status: 404, error: 'no ff-instances-update task or instances.json found on this host' };
  }

  let list: CellInstanceList;
  try {
    list = readInstanceList(listFile);
  } catch (e) {
    return { status: 500, error: `could not read ${listFile}: ${(e as Error).message}` };
  }

  const instance = findMatchingInstance(list, hint);
  if (!instance) {
    return { status: 404, error: `cell "${hint.project}" (${hint.appDir}) is not listed in ${listFile}` };
  }

  if (!script) {
    const listDir = path.dirname(listFile);
    const fromSelf = list.self ? path.join(list.self, 'scripts', 'instance', 'update-all.ts') : undefined;
    const candidates = [
      fromSelf,
      path.join(listDir, 'app', 'scripts', 'instance', 'update-all.ts'),
      path.join(hint.appDir, 'scripts', 'instance', 'update-all.ts'),
    ].filter((c): c is string => !!c);
    script = candidates.find((f) => fs.existsSync(f));
  }

  if (!script) {
    return { status: 404, error: `update-all.ts not found for ${listFile}` };
  }

  const resolvedNode = node ?? (list.nodeDir ? path.join(list.nodeDir, platform === 'win32' ? 'node.exe' : 'node') : process.execPath);
  return { node: fs.existsSync(resolvedNode) ? resolvedNode : process.execPath, script, listFile, instance };
}

function defaultSpawnDetached(node: string, args: string[], cwd: string): { pid?: number } {
  const child = spawn(node, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return { pid: child.pid };
}

/** Cell-side handler for `POST /internal/cell-update`. */
export class CellUpdater {
  private readonly d: CellUpdaterDeps;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private lastTriggeredAt = -Infinity;
  private lastInstance: string | undefined;

  constructor(d: CellUpdaterDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.cooldownMs = d.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  trigger(body: unknown): { status: number; body: Record<string, unknown> } {
    const parsed = checkCellUpdateBody(body);
    if (typeof parsed === 'string') return { status: 400, body: { error: parsed } };

    const now = this.now();
    if (now - this.lastTriggeredAt < this.cooldownMs && this.lastInstance) {
      return {
        status: 200,
        body: { ok: true, triggered: false, alreadyRunning: true, instance: this.lastInstance },
      };
    }

    const found = this.d.discover
      ? this.d.discover()
      : defaultDiscover({ project: this.d.project, appDir: this.d.appDir, port: this.d.port, platform: this.d.platform });
    if ('error' in found) {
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
      return { status: 500, body: { error: `failed to spawn update-all: ${(e as Error).message}` } };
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
