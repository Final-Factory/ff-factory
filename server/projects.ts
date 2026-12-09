// The project registry (w8913, docs/multi-project.md §3.1): the hub's own project (Final Factory, this process) and, from
// stage S2, each project that runs as a cell. Kept in <dataDir>/projects.json; absent means the hub's project only.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HUB_PROJECT, PROJECT_ID, type Auth } from './auth.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import type { UserRole } from '../shared/types.ts';

/** Where a project's cell runs (§3.1): a local cell on a loopback port, or a remote one at a URL (§4.6). */
export interface CellPlace {
  /** The cell's folder on the VM (§4.7); not read by the proxy. */
  dir?: string;
  /** A local cell: its port on 127.0.0.1. */
  port?: number;
  /** A remote cell: http(s)://<tailnet address>:<port>. */
  url?: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  /** The hub's own project: this process, its config.project. */
  builtIn?: true;
  /** Archived: no tab, no cell, its folder kept (S2). */
  archived?: boolean;
  cell?: CellPlace;
  /** The GitHub login its workers push as, and the name of a vault entry in the project's own vault (§3.4); never a token. */
  github?: { login: string; token?: string };
  /** The computers that take its work, each with a cap and a reserve (§5, §7). */
  machines?: Record<string, { cap?: number; reserve?: number }>;
  createdBy?: string;
  createdAt?: string;
}

/** A project as one person's tab bar shows it. */
export interface ProjectTab {
  id: string;
  name: string;
  role: UserRole;
  /** Where its page is: "/" for the hub's project, "/p/<id>/" for a cell. */
  path: string;
}

/** Where the hub reaches a routable cell. */
export interface CellTarget {
  id: string;
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
  /** A remote cell (cell.url), not one on this machine's loopback. */
  remote: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1000);

/** Why a cell.url is refused, or undefined: http or https, a host and a port, nothing else. */
export function checkCellUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return 'cell.url is a string';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'cell.url is not a URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'cell.url is http or https only';
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return 'cell.url is a scheme, a host and a port, nothing more';
  if (!u.hostname) return 'cell.url has no host';
  return undefined;
}

/** Why a registry record is refused (it is then left out, fail closed), or undefined when it is good (§3.1). */
export function checkProject(p: unknown): string | undefined {
  if (!isObj(p)) return 'not an object';
  if (typeof p.id !== 'string' || !PROJECT_ID.test(p.id)) return 'id is a slug: 2-32 lowercase letters, digits and -';
  if (p.id === HUB_PROJECT) return `${HUB_PROJECT} is reserved for the hub`;
  if (typeof p.name !== 'string' || !p.name.trim()) return 'name is a non-empty string';
  if (p.archived !== undefined && typeof p.archived !== 'boolean') return 'archived is true or false';
  if (p.builtIn !== undefined) return 'only the hub is builtIn';
  if (p.cell !== undefined && p.cell !== null) {
    if (!isObj(p.cell)) return 'cell is an object';
    const c = p.cell;
    if (c.dir !== undefined && c.dir !== null && (typeof c.dir !== 'string' || !path.isAbsolute(c.dir))) return 'cell.dir is an absolute path';
    if (c.port !== undefined && c.port !== null && (!Number.isInteger(c.port) || (c.port as number) < 1024 || (c.port as number) > 65535)) return 'cell.port is a loopback port, 1024-65535';
    if (c.url !== undefined && c.url !== null) {
      const why = checkCellUrl(c.url);
      if (why) return why;
    }
    if (c.port != null && c.url != null) return 'cell has a port (a local cell) or a url (a remote one), not both';
  }
  if (p.github !== undefined && p.github !== null) {
    if (!isObj(p.github) || typeof p.github.login !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(p.github.login)) return 'github.login is a GitHub login';
    if (p.github.token !== undefined && (typeof p.github.token !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(p.github.token))) return 'github.token is the name of a vault entry';
  }
  if (p.machines !== undefined && p.machines !== null) {
    if (!isObj(p.machines)) return 'machines is an object of machine id to { cap, reserve }';
    for (const [id, m] of Object.entries(p.machines)) {
      if (!/^[\w-]{1,64}$/.test(id) || !isObj(m) || !count(m.cap) || !count(m.reserve)) return `machines.${id.slice(0, 40)}: { cap, reserve }, each a whole number`;
    }
  }
  if (p.createdBy !== undefined && typeof p.createdBy !== 'string') return 'createdBy is a login name';
  if (p.createdAt !== undefined && (typeof p.createdAt !== 'string' || Number.isNaN(Date.parse(p.createdAt)))) return 'createdAt is a date';
  return undefined;
}

export class Projects {
  private readonly file: string;
  private readonly hubName: () => string;
  /** The refusals already logged, so a bad record warns once, not on every read. */
  private readonly warned = new Set<string>();
  constructor(dataDir: string, hubName: () => string) {
    this.file = path.join(dataDir, 'projects.json');
    this.hubName = hubName;
  }

  /** Every project, the hub's first; the hub's name is always its config.project's. A record that fails checkProject is left out. */
  list(): ProjectRecord[] {
    const raw = readJsonDurable<{ projects?: unknown[] }>(this.file, { check: checkObject });
    const rest: ProjectRecord[] = [];
    const seen = new Set<string>();
    for (const p of Array.isArray(raw?.projects) ? raw.projects : []) {
      // S1 (before §3.1's fields) left a reserved or malformed id out quietly; it still does.
      if (!isObj(p) || typeof p.id !== 'string' || !PROJECT_ID.test(p.id) || p.id === HUB_PROJECT || typeof p.name !== 'string') continue;
      const why = checkProject(p);
      if (why || seen.has(p.id)) {
        const line = `projects.json: project "${p.id}" left out: ${why ?? 'its id is listed twice'}`;
        if (!this.warned.has(line)) {
          this.warned.add(line);
          console.warn(line);
        }
        continue;
      }
      seen.add(p.id);
      rest.push(p as unknown as ProjectRecord);
    }
    return [{ id: HUB_PROJECT, name: this.hubName(), builtIn: true }, ...rest];
  }

  /** The projects a login may enter, in the registry's order, without archived ones. */
  tabsFor(auth: Auth, username: string): ProjectTab[] {
    const out: ProjectTab[] = [];
    for (const p of this.list()) {
      if (p.archived) continue;
      const role = auth.roleIn(username, p.id);
      if (role) out.push({ id: p.id, name: p.name, role, path: p.builtIn ? '/' : `/p/${p.id}/` });
    }
    return out;
  }

  /** Whether a project id names a project (archived ones included: a grant to it is kept). */
  has(id: string): boolean {
    return this.list().some((p) => p.id === id);
  }

  /** Every project that has a cell the hub can reach now: not the hub, not archived, with a port or a url. */
  cells(): CellTarget[] {
    const out: CellTarget[] = [];
    for (const p of this.list()) {
      const t = cellTargetOf(p);
      if (t) out.push(t);
    }
    return out;
  }

  /** Where the cell of `id` is, or undefined when there is no such routable cell (§4.2's "no such project"). */
  cellOf(id: string): CellTarget | undefined {
    return this.cells().find((c) => c.id === id);
  }
}

function cellTargetOf(p: ProjectRecord): CellTarget | undefined {
  if (p.builtIn || p.archived || !p.cell) return undefined;
  if (typeof p.cell.port === 'number') return { id: p.id, protocol: 'http:', host: '127.0.0.1', port: p.cell.port, remote: false };
  if (typeof p.cell.url === 'string') {
    const u = new URL(p.cell.url);
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    // A bracketed IPv6 host is given to http.request without its brackets.
    const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
    return { id: p.id, protocol: u.protocol as 'http:' | 'https:', host, port, remote: !(net.isIP(host) && /^(127\.|::1$)/.test(host)) };
  }
  return undefined;
}

/** A cell secret: 32 random bytes as 64 hex digits (§3.3). */
export const CELL_SECRET = /^[0-9a-f]{64}$/;

/**
 * The hub's copy of a cell's secret (§3.3): `<secrets dir>/cells/<id>`, created on first use with 32 random bytes as hex,
 * mode 0600, in a folder of mode 0700. A file that holds anything else is refused, not replaced.
 */
export function cellSecret(secretsDir: string, id: string): string {
  if (!PROJECT_ID.test(id) || id === HUB_PROJECT) throw new Error(`no cell "${id.slice(0, 40)}"`);
  const dir = path.join(secretsDir, 'cells');
  const file = path.join(dir, id);
  const read = () => {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (!CELL_SECRET.test(s)) throw new Error(`${file} is not a cell secret (64 hex digits)`);
    return s;
  };
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`w8913: made the hub's secret for the cell "${id}" (${file}, mode 0600)`);
  } catch (e) {
    // Another call made it first: read that one.
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  return read();
}
