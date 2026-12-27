// The project registry (w8913, docs/multi-project.md §3.1): the hub's own project (Final Factory, this process) and, from
// stage S2, each project that runs as a cell. Kept in <dataDir>/projects.json; absent means the hub's project only.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HUB_PROJECT, PROJECT_ID, type Auth } from './auth.ts';
import { PORTAL_ENTRY } from '../shared/masterRoute.ts';
import { checkObject, readJsonCached, readJsonDurable, writeJsonDurable } from './durable.ts';
import { fileKey } from './fileStamps.ts';
import { readOwnerMachines, type OwnerMachinesSetting } from './ownerMachines.ts';
import { blocksOf, freeBlock, numbersProblem, type ProjectNumbers } from './requestNumbers.ts';
import type { UserRole } from '../shared/types.ts';

/** Where a project's cell runs (§3.1): a local cell on a loopback port, or a remote one at a URL (§4.6). */
export interface CellPlace {
  /** The cell's folder on the VM (§4.7); not read by the proxy. */
  dir?: string;
  /** A local cell: its port on 127.0.0.1. */
  port?: number;
  /** A remote cell: http(s)://<tailnet address>:<port>. */
  url?: string;
  /**
   * w8913 S5a: the enrolled machine a remote cell runs on (an instance put under the hub in place). Its daemon is sent the
   * hub's secret of the cell (`cell_secret`, machine/cellSecrets.ts).
   */
  machine?: string;
}

export interface ProjectPoolPolicy {
  /** 'off': no hub pool accounts sent to this cell; 'allowlist': only listed vault entry names sent. Omitted = default-ON portal pool (w10805). */
  mode: 'off' | 'allowlist';
  /** Vault entry names allowed when mode === 'allowlist'. */
  allow?: string[];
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
  /**
   * The computers that take its work, each with a cap, reserve, and optional full-profile / pending-assign flags (§5, §7, w8946).
   * w11546: `lapsed` marks a share from before the project was archived (or the computer removed): an owner gets no claim from
   * it. `renew` marks one whose credential ended without the computer getting a new one: it gets one at its next hello.
   * w11545: `leaving` marks a full-profile share being ended: its workers there finish and save first, with the credential
   * they have; the record goes when the computer says nothing of the project runs there (project_unassigned).
   * An assignment made anew has none of these.
   */
  machines?: Record<string, { cap?: number; reserve?: number; profile?: 'light' | 'full'; pendingAssign?: boolean; lapsed?: boolean; renew?: boolean; leaving?: boolean }>;
  /**
   * w10946: directly-enrolled worker machines approved by the hub for Claude sign-in lending (in addition to
   * `cell.machine` and `machines`). Omitted on projects created before w10946: the first `{ probe: true }` from that
   * cell auto-approves its reported machines once so today's computers keep working, then locks the list. New remote
   * projects start with `[]`. Any other reported name is ignored and logged until an owner approves or assigns it.
   */
  approvedMachines?: string[];
  /** w10805: optional admin pool restriction (default omitted = portal pool ON for this project). */
  pool?: ProjectPoolPolicy;
  /** w11590: the numbers its requests get (server/requestNumbers.ts); kept while it is archived. */
  requestNumbers?: ProjectNumbers;
  createdBy?: string;
  createdAt?: string;
  /**
   * w8913 S5a (§9.1 step 3): the hub still has to bring in the logins the instance had before it became this cell (their
   * password hashes, GET /internal/logins). Cleared once they are in.
   */
  importLogins?: boolean;
}

/** S3 (§7): a machine's share for a project when the admin names none. */
export const PROJECT_CAP = 2;
export const PROJECT_RESERVE = 1;

/** A project as one person's tab bar shows it. */
export interface ProjectTab {
  id: string;
  name: string;
  role: UserRole;
  /** Where its page is: "/" for the hub's project, "/p/<id>/" for a cell. */
  path: string;
  /** The project this hub serves itself. Absent for every project with a cell of its own, Final Factory's too (w11553). */
  builtIn?: true;
  /** w8913 S2c: how many things wait on this login there (its "Waiting on you"); absent when its cell has not said lately. */
  waiting?: number;
  /**
   * Not running: the hub has no way to its cell now (no route in projects.json, w8987), or its cell did not answer lately
   * (w8984). Its tab says so, and the All projects view reads no such project: each read would be the hub's 503 or 502, an
   * error in the browser's console.
   */
  down?: true;
}

/** Where the hub reaches a routable cell. */
export interface CellTarget {
  id: string;
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
  /** A remote cell (cell.url), not one on this machine's loopback. */
  remote: boolean;
  /**
   * w11189: set for a cell placed by a port (made by fff-cell on the hub's own server): it runs the hub's release, and
   * fff-update restarts it onto the new one after each verified deploy (docs/multi-project.md 4.7). A cell placed by a url,
   * loopback included, has its own checkout and updater.
   */
  hubRelease?: true;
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
export function checkProject(p: unknown, opts?: { allowFinalFactory?: boolean }): string | undefined {
  if (!isObj(p)) return 'not an object';
  if (typeof p.id !== 'string' || !PROJECT_ID.test(p.id)) return 'id is a slug: 2-32 lowercase letters, digits and -';
  if (p.id === HUB_PROJECT && !opts?.allowFinalFactory) return `${HUB_PROJECT} is reserved for the hub`;
  if (p.id === PORTAL_ENTRY) return `${PORTAL_ENTRY} is reserved for the portal's own entry (w8945)`;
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
    if (c.machine !== undefined && c.machine !== null && (typeof c.machine !== 'string' || !/^[\w-]{1,64}$/.test(c.machine))) return 'cell.machine is a machine id';
    if (c.machine != null && c.url == null) return 'cell.machine is the machine of a remote cell (one with a url)';
  }
  if (p.importLogins !== undefined && typeof p.importLogins !== 'boolean') return 'importLogins is true or false';
  if (p.github !== undefined && p.github !== null) {
    if (!isObj(p.github) || typeof p.github.login !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(p.github.login)) return 'github.login is a GitHub login';
    if (p.github.token !== undefined && (typeof p.github.token !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(p.github.token))) return 'github.token is the name of a vault entry';
  }
  if (p.machines !== undefined && p.machines !== null) {
    if (!isObj(p.machines)) return 'machines is an object of machine id to { cap, reserve }';
    for (const [id, m] of Object.entries(p.machines)) {
      if (!/^[\w-]{1,64}$/.test(id) || !isObj(m) || !count(m.cap) || !count(m.reserve)) return `machines.${id.slice(0, 40)}: { cap, reserve }, each a whole number`;
      if (m.profile !== undefined && m.profile !== 'light' && m.profile !== 'full') return `machines.${id.slice(0, 40)}.profile must be "light" or "full"`;
      if (m.pendingAssign !== undefined && typeof m.pendingAssign !== 'boolean') return `machines.${id.slice(0, 40)}.pendingAssign must be true or false`;
      for (const k of ['lapsed', 'renew', 'leaving'] as const) if (m[k] !== undefined && typeof m[k] !== 'boolean') return `machines.${id.slice(0, 40)}.${k} must be true or false`;
    }
  }
  if (p.approvedMachines !== undefined && p.approvedMachines !== null) {
    if (!Array.isArray(p.approvedMachines) || p.approvedMachines.length > 64 || !p.approvedMachines.every((s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s))) {
      return 'approvedMachines must be a list of up to 64 machine ids';
    }
  }
  if (p.pool !== undefined && p.pool !== null) {
    if (!isObj(p.pool) || (p.pool.mode !== 'off' && p.pool.mode !== 'allowlist')) return 'pool.mode must be "off" or "allowlist"';
    if (p.pool.allow !== undefined) {
      if (!Array.isArray(p.pool.allow) || p.pool.allow.length > 64 || !p.pool.allow.every((s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s))) {
        return 'pool.allow must be a list of up to 64 vault entry names';
      }
    }
  }
  if (p.requestNumbers !== undefined) {
    const why = numbersProblem(p.requestNumbers);
    if (why) return why;
  }
  if (p.createdBy !== undefined && typeof p.createdBy !== 'string') return 'createdBy is a login name';
  if (p.createdAt !== undefined && (typeof p.createdAt !== 'string' || Number.isNaN(Date.parse(p.createdAt)))) return 'createdAt is a date';
  return undefined;
}

export class Projects {
  private readonly file: string;
  private readonly hubName: () => string;
  private readonly finalFactoryCell: boolean;
  private readonly hubSeq?: () => number;
  /** The refusals already logged, so a bad record warns once, not on every read. */
  private readonly warned = new Set<string>();
  constructor(dataDir: string, hubName: () => string, opts?: { finalFactoryCell?: boolean; /** w11590: the last request number the main portal used. */ hubSeq?: () => number }) {
    this.file = path.join(dataDir, 'projects.json');
    this.hubName = hubName;
    this.finalFactoryCell = !!opts?.finalFactoryCell;
    this.hubSeq = opts?.hubSeq;
  }

  /** w8946: true when final-factory is treated as an ordinary project cell (either by config flag or by a record in projects.json). */
  private ffIsCell(records?: unknown[]): boolean {
    if (this.finalFactoryCell) return true;
    const list = records ?? this.raw();
    return list.some((r) => isObj(r) && r.id === HUB_PROJECT && typeof r.name === 'string');
  }

  /** Every project, the hub's first (unless final-factory is a cell); a record that fails checkProject is left out. */
  list(): ProjectRecord[] {
    // Read for every request the hub proxies: parsed again only when the file changed (S2a review L7).
    const raw = readJsonCached<{ projects?: unknown[] }>(this.file, { check: checkObject });
    const rawList = Array.isArray(raw?.projects) ? raw.projects : [];
    const allowFF = this.finalFactoryCell || rawList.some((p) => isObj(p) && p.id === HUB_PROJECT && typeof p.name === 'string' && isObj(p.cell));
    const rest: ProjectRecord[] = [];
    const seen = new Set<string>();
    for (const p of rawList) {
      // S1 (before §3.1's fields) left a reserved or malformed id out quietly; it still does.
      if (!isObj(p) || typeof p.id !== 'string' || !PROJECT_ID.test(p.id) || (p.id === HUB_PROJECT && !allowFF) || typeof p.name !== 'string') continue;
      const why = checkProject(p, { allowFinalFactory: allowFF });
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
    return allowFF ? rest : [{ id: HUB_PROJECT, name: this.hubName(), builtIn: true }, ...rest];
  }

  /** The projects a login may enter, in the registry's order, without archived ones. */
  tabsFor(auth: Auth, username: string): ProjectTab[] {
    const out: ProjectTab[] = [];
    for (const p of this.list()) {
      if (p.archived) continue;
      const role = auth.roleIn(username, p.id);
      if (role) out.push({ id: p.id, name: p.name, role, path: p.builtIn ? '/' : `/p/${p.id}/`, ...(p.builtIn ? { builtIn: true as const } : {}) });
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

  /**
   * S2c: add a project the admin made (§3.1, §4.7): a local cell on the VM, in /srv/fff/projects/<id>, on the lowest free
   * port of CELL_PORTS. Refuses an id that exists (an archived one too: unarchive it instead) and a full port range.
   * S5a (§4.6, §9.1): with `url` and `machine`, a portal already running on that machine becomes the project's remote cell,
   * and the hub brings in its logins once it answers as one.
   */
  add(p: { id: string; name: string; by: string; now?: Date; url?: string; machine?: string }): ProjectRecord {
    const name = p.name.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
    const records = this.raw();
    const allowFF = this.finalFactoryCell;
    if ((p.id === HUB_PROJECT && !allowFF) || records.some((r) => isObj(r) && r.id === p.id)) throw new Error(`the project "${p.id}" exists already`);
    const idWhy = cellIdProblem(p.id, { allowFinalFactory: allowFF });
    if (idWhy) throw new Error(idWhy);
    if (p.url !== undefined || p.machine !== undefined) {
      if (!p.url || !p.machine) throw new Error('a portal on another computer needs both its address and the machine it runs on');
      const url = p.url.trim().replace(/\/+$/, '');
      const taken = records.find((r) => isObj(r) && isObj(r.cell) && typeof r.cell.url === 'string' && r.cell.url.replace(/\/+$/, '') === url);
      if (taken) throw new Error(`that address is the cell of "${String((taken as Record<string, unknown>).id)}" already`);
      const rec: ProjectRecord = { id: p.id, name, cell: { url, machine: p.machine }, approvedMachines: [], importLogins: true, ...this.newNumbers(records), createdBy: p.by, createdAt: (p.now ?? new Date()).toISOString() };
      const why = checkProject(rec, { allowFinalFactory: allowFF });
      if (why) throw new Error(why);
      this.write([...records, rec]);
      return rec;
    }
    const used = new Set(records.map((r) => (isObj(r) && isObj(r.cell) ? r.cell.port : undefined)).filter((x) => typeof x === 'number'));
    let port = CELL_PORTS.first;
    while (used.has(port) && port <= CELL_PORTS.last) port++;
    if (port > CELL_PORTS.last) throw new Error(`no free cell port in ${CELL_PORTS.first}-${CELL_PORTS.last}`);
    const rec: ProjectRecord = { id: p.id, name, cell: { dir: `${CELL_ROOT}/${p.id}`, port }, ...this.newNumbers(records), createdBy: p.by, createdAt: (p.now ?? new Date()).toISOString() };
    const why = checkProject(rec, { allowFinalFactory: allowFF });
    if (why) throw new Error(why);
    this.write([...records, rec]);
    return rec;
  }

  /** w11590: the numbers a new project's requests get. */
  private newNumbers(records: readonly unknown[]): Pick<ProjectRecord, 'requestNumbers'> {
    return this.hubSeq ? { requestNumbers: freeBlock(records, this.hubSeq()) } : {};
  }

  /** w11590: give each project from before it had its own request numbers a block. The ids given one; none: nothing is written. */
  giveNumbers(): string[] {
    if (!this.hubSeq) return [];
    const records = this.raw();
    const given: string[] = [];
    for (const [i, r] of records.entries()) {
      if (!isObj(r) || typeof r.id !== 'string' || !isObj(r.cell) || r.requestNumbers !== undefined) continue;
      records[i] = { ...r, ...this.newNumbers(records) };
      given.push(r.id);
    }
    if (given.length) this.write(records);
    return given;
  }

  /** w11590: every block given out: the main portal hands out no number in one. */
  numberBlocks(): ProjectNumbers[] {
    const raw = readJsonCached<{ projects?: unknown[] }>(this.file, { check: checkObject });
    return blocksOf(Array.isArray(raw?.projects) ? raw.projects : []);
  }

  /**
   * w11590: the project took its block, and says the highest number it had used before (`usedBefore`). Taken once: from then
   * on it hands out only its own. `both`: the numbers two portals had handed out by then. False when nothing changed.
   */
  tookNumbers(id: string, from: number, usedBefore: number, both?: { above: number; upTo: number }): boolean {
    const records = this.raw();
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    const n = (records[i] as ProjectRecord | undefined)?.requestNumbers;
    if (!n || n.from !== from || n.usedBefore !== undefined) return false;
    if (!Number.isSafeInteger(usedBefore) || usedBefore < 0 || usedBefore >= from) return false;
    records[i] = { ...(records[i] as object), requestNumbers: { ...n, usedBefore, ...(both && both.upTo > both.above ? { both } : {}) } };
    this.write(records);
    return true;
  }

  /** S2c: archive a project (no tab, its cell stopped, its folder and grants kept) or bring it back; w10805: optionally set pool restriction; w10946: optionally set approvedMachines. */
  update(id: string, patch: { name?: string; archived?: boolean; importLogins?: boolean; pool?: ProjectPoolPolicy | null; approvedMachines?: string[] }): ProjectRecord {
    const records = this.raw();
    const allowFF = this.ffIsCell(records);
    if (id === HUB_PROJECT && !allowFF) throw new Error(`${HUB_PROJECT} is the hub's own project`);
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    if (i < 0) throw new Error(`no project "${id.slice(0, 40)}"`);
    const rec = { ...(records[i] as Record<string, unknown>) };
    if (patch.name !== undefined) rec.name = patch.name.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
    // Both ways: a project archived before the mark existed gets it when it comes back.
    if (patch.archived !== undefined && (patch.archived || rec.archived)) {
      if (isObj(rec.machines)) rec.machines = Object.fromEntries(Object.entries(rec.machines).map(([m, share]) => [m, isObj(share) ? { ...share, lapsed: true } : share]));
    }
    if (patch.archived === true) rec.archived = true;
    else if (patch.archived === false) delete rec.archived;
    if (patch.importLogins === true) rec.importLogins = true;
    else if (patch.importLogins === false) delete rec.importLogins;
    if (patch.pool === null) delete rec.pool;
    else if (patch.pool !== undefined) rec.pool = patch.pool;
    if (patch.approvedMachines !== undefined) {
      const seen = new Set<string>();
      const clean: string[] = [];
      for (const m of patch.approvedMachines) {
        if (typeof m !== 'string') throw new Error('approvedMachines must be a list of up to 64 machine ids');
        const low = m.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        clean.push(m);
      }
      rec.approvedMachines = clean;
    }
    const why = checkProject(rec, { allowFinalFactory: allowFF });
    if (why) throw new Error(why);
    records[i] = rec;
    this.write(records);
    return rec as unknown as ProjectRecord;
  }

  /**
   * w10946: one-time bootstrap for projects created before w10946 (whose `approvedMachines` is omitted).
   * Records any directly-enrolled machines reported on the first probe (excluding `cell.machine` and hub-assigned
   * `machines`) into `approvedMachines` and persists it so future probes cannot add unapproved names.
   * Returns the newly approved list (possibly `[]`) when bootstrapped, or `undefined` if already locked or not found.
   */
  approveReportedMachinesOnce(id: string, reported: readonly string[]): string[] | undefined {
    const records = this.raw();
    const allowFF = this.ffIsCell(records);
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    if (i < 0) return undefined;
    const rec = { ...(records[i] as Record<string, unknown>) };
    if (rec.approvedMachines !== undefined) return undefined;
    const known = new Set<string>();
    if (isObj(rec.cell) && typeof rec.cell.machine === 'string') known.add(rec.cell.machine.toLowerCase());
    if (isObj(rec.machines)) {
      for (const [mid, share] of Object.entries(rec.machines)) {
        if (!isObj(share) || !share.lapsed) known.add(mid.toLowerCase());
      }
    }
    const approved: string[] = [];
    for (const m of reported) {
      if (typeof m !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(m)) continue;
      const low = m.toLowerCase();
      if (known.has(low)) continue;
      known.add(low);
      approved.push(m);
      if (approved.length >= 64) break;
    }
    rec.approvedMachines = approved;
    const why = checkProject(rec, { allowFinalFactory: allowFF });
    if (why) return undefined;
    records[i] = rec;
    this.write(records);
    return approved;
  }

  /**
   * S3 (§5, §7): assign a machine to a project with its cap, reserve, and optional profile ('light' | 'full'), or
   * unassign it (`null`). At most one project per machine may hold `profile: 'full'` (w8946).
   */
  setMachine(id: string, machine: string, share: { cap: number; reserve: number; profile?: 'light' | 'full'; pendingAssign?: boolean } | null): ProjectRecord {
    const records = this.raw();
    const allowFF = this.ffIsCell(records);
    if (id === HUB_PROJECT && !allowFF) throw new Error(`${HUB_PROJECT}'s machines are every enrolled machine; none is assigned to it`);
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    if (i < 0) throw new Error(`no project "${id.slice(0, 40)}"`);
    if (share?.profile === 'full') {
      const other = records.find((r) => isObj(r) && r.id !== id && r.archived !== true && isObj(r.machines) && isObj((r.machines as Record<string, unknown>)[machine]) && ((r.machines as Record<string, Record<string, unknown>>)[machine].profile === 'full'));
      if (other) throw new Error(`machine ${machine} already holds a full-profile assignment for "${String((other as Record<string, unknown>).id)}" (at most one full-profile project per machine)`);
    }
    const rec = { ...(records[i] as Record<string, unknown>) };
    const machines = { ...(isObj(rec.machines) ? (rec.machines as Record<string, unknown>) : {}) };
    if (share) {
      machines[machine] = {
        cap: share.cap,
        reserve: share.reserve,
        ...(share.profile ? { profile: share.profile } : {}),
        ...(share.pendingAssign ? { pendingAssign: true } : {}),
      };
    } else delete machines[machine];
    if (Object.keys(machines).length) rec.machines = machines;
    else delete rec.machines;
    const why = checkProject(rec, { allowFinalFactory: allowFF });
    if (why) throw new Error(why);
    records[i] = rec;
    this.write(records);
    return rec as unknown as ProjectRecord;
  }

  /** w8946: the active project holding profile: 'full' on `machine`, if any. */
  fullProfileProject(machine: string): string | undefined {
    for (const p of this.list()) {
      if (p.builtIn || p.archived) continue;
      if (p.machines?.[machine]?.profile === 'full') return p.id;
    }
    return undefined;
  }

  /** S3/w8946: the projects a machine is assigned to (excluding pendingAssign, which attaches via onFullProfileHello). */
  assignedTo(machine: string): { project: string; cap: number; reserve: number; profile?: 'light' | 'full' }[] {
    const out: { project: string; cap: number; reserve: number; profile?: 'light' | 'full' }[] = [];
    for (const p of this.list()) {
      const m = p.machines?.[machine];
      if (p.builtIn || p.archived || !m || m.pendingAssign || m.leaving) continue; // w11545: one leaving is asked again at each hello (leavingOn)
      out.push({ project: p.id, cap: m.cap ?? PROJECT_CAP, reserve: m.reserve ?? PROJECT_RESERVE, ...(m.profile ? { profile: m.profile } : {}) });
    }
    return out;
  }

  /**
   * w11567: the projects whose record, read whole, does not give them `machine`: its daemon stops what it still runs of them. A
   * record that cannot be read is in neither this list nor assignedTo(), and what runs of it goes on.
   */
  notOn(machine: string): string[] {
    return this.list().filter((p) => !p.builtIn && (p.archived || !p.machines || !Object.hasOwn(p.machines, machine))).map((p) => p.id);
  }

  /** w8946: assignments queued for `machine` while it was offline, to issue & send on its next welcome. */
  pendingFor(machine: string): { project: string; cap: number; reserve: number; profile: 'light' | 'full' }[] {
    const out: { project: string; cap: number; reserve: number; profile: 'light' | 'full' }[] = [];
    for (const p of this.list()) {
      const m = p.machines?.[machine];
      if (p.builtIn || p.archived || !m?.pendingAssign || m.lapsed) continue; // w11546: a lapsed one is assigned again by a person
      out.push({ project: p.id, cap: m.cap ?? PROJECT_CAP, reserve: m.reserve ?? PROJECT_RESERVE, profile: m.profile === 'full' ? 'full' : 'light' });
    }
    return out;
  }

  /** w11545: `id`'s share of `machine` is being ended; it goes with setMachine(null) once nothing of it runs there. */
  markLeaving(id: string, machine: string): ProjectRecord {
    const records = this.raw();
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    const rec = records[i] as Record<string, unknown> | undefined;
    if (!rec || !isObj(rec.machines) || !Object.hasOwn(rec.machines, machine)) throw new Error(`${machine} is not assigned to "${id.slice(0, 40)}"`);
    records[i] = { ...rec, machines: { ...rec.machines, [machine]: { ...(rec.machines[machine] as Record<string, unknown>), leaving: true } } };
    this.write(records);
    return records[i] as unknown as ProjectRecord;
  }

  /** w11545: the projects whose share of `machine` is being ended: asked again at each hello, as its answer may have been lost. */
  leavingOn(machine: string): string[] {
    return this.list().filter((p) => p.machines && Object.hasOwn(p.machines, machine) && p.machines[machine].leaving === true).map((p) => p.id);
  }

  /** w11545: whether `id`'s share of `machine` is being ended. */
  isLeaving(id: string, machine: string): boolean {
    const p = this.list().find((x) => x.id === id);
    return !!p?.machines && Object.hasOwn(p.machines, machine) && p.machines[machine].leaving === true;
  }

  /** w11546: the projects whose share of `machine` needs a new credential (`renew`), as they stand now. */
  renewalsFor(machine: string): string[] {
    return this.list().filter((p) => !p.builtIn && !p.archived && p.machines && Object.hasOwn(p.machines, machine) && p.machines[machine].renew && !p.machines[machine].leaving && !p.machines[machine].lapsed && !p.machines[machine].pendingAssign).map((p) => p.id);
  }

  /** w11546: `id`'s share of `machine` lost its credential: a new one is issued at the computer's next hello. `on` false takes the mark back. */
  markRenew(id: string, machine: string, on = true): void {
    const records = this.raw();
    const i = records.findIndex((r) => isObj(r) && r.id === id);
    const rec = records[i] as Record<string, unknown> | undefined;
    if (!rec || !isObj(rec.machines) || !Object.hasOwn(rec.machines, machine)) return;
    const { renew: _, ...share } = rec.machines[machine] as Record<string, unknown>;
    records[i] = { ...rec, machines: { ...rec.machines, [machine]: on ? { ...share, renew: true } : share } };
    this.write(records);
  }

  /**
   * w11546: a login or a computer is gone. Whose computer it was is forgotten, so a later one of the same name starts with
   * nothing, and a gone computer's shares lapse. Returns the computers let go; writes nothing when there is nothing to do.
   */
  forget(gone: { login?: string; machine?: string }): string[] {
    const s = this.ownerMachines();
    const freed = Object.keys(s.owners).filter((m) => m === gone.machine || (gone.login !== undefined && s.owners[m] === gone.login));
    if (freed.length) this.setOwnerMachines({ mode: s.mode, owners: Object.fromEntries(Object.entries(s.owners).filter(([m]) => !freed.includes(m))) });
    const m = gone.machine;
    if (m !== undefined) {
      const records = this.raw();
      let changed = false;
      const next = records.map((r) => {
        if (!isObj(r) || !isObj(r.machines) || !Object.hasOwn(r.machines, m) || !isObj(r.machines[m]) || r.machines[m].lapsed) return r;
        changed = true;
        return { ...r, machines: { ...r.machines, [m]: { ...r.machines[m], lapsed: true } } };
      });
      if (changed) this.write(next);
    }
    return freed;
  }

  /** w11546: whether project owners may connect computers, and whose each computer is (server/ownerMachines.ts). */
  ownerMachines(): OwnerMachinesSetting {
    return readOwnerMachines(readJsonCached<{ ownerMachines?: unknown }>(this.file, { check: checkObject })?.ownerMachines);
  }

  /** w11546: write that setting. Only the admin's route calls it. */
  setOwnerMachines(s: OwnerMachinesSetting): OwnerMachinesSetting {
    const raw = readJsonDurable<Record<string, unknown>>(this.file, { check: checkObject }) ?? {};
    writeJsonDurable(this.file, { ...raw, ownerMachines: { mode: s.mode, owners: { ...s.owners } } }, { indent: 2, mode: 0o600 });
    return this.ownerMachines();
  }

  /** S5a: the remote cells a machine runs (cell.machine), archived ones left out. */
  remoteOn(machine: string): ProjectRecord[] {
    return this.list().filter((p) => !p.builtIn && !p.archived && p.cell?.url && p.cell.machine === machine);
  }

  /** The file's records as they are, the ones list() leaves out included: a write never drops what it cannot read. */
  private raw(): unknown[] {
    const raw = readJsonDurable<{ projects?: unknown[] }>(this.file, { check: checkObject });
    return Array.isArray(raw?.projects) ? [...raw.projects] : [];
  }

  private write(projects: unknown[]) {
    const raw = readJsonDurable<Record<string, unknown>>(this.file, { check: checkObject }) ?? {};
    writeJsonDurable(this.file, { ...raw, projects }, { indent: 2, mode: 0o600 });
  }

  /** Where the cell of `id` is, or undefined when there is no such routable cell (§4.2's "no such project"). */
  cellOf(id: string): CellTarget | undefined {
    return this.cells().find((c) => c.id === id);
  }
}

function cellTargetOf(p: ProjectRecord): CellTarget | undefined {
  if (p.builtIn || p.archived || !p.cell) return undefined;
  if (typeof p.cell.port === 'number') return { id: p.id, protocol: 'http:', host: '127.0.0.1', port: p.cell.port, remote: false, hubRelease: true };
  if (typeof p.cell.url === 'string') {
    const u = new URL(p.cell.url);
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    // A bracketed IPv6 host is given to http.request without its brackets.
    const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
    return { id: p.id, protocol: u.protocol as 'http:' | 'https:', host, port, remote: !(net.isIP(host) && /^(127\.|::1$)/.test(host)) };
  }
  return undefined;
}

/** S2c: where a local cell's folder is on the VM (§4.7), and the loopback ports the hub gives new cells. */
export const CELL_ROOT = '/srv/fff/projects';
export const CELL_PORTS = { first: 7411, last: 7499 } as const;
/** The longest id a new cell takes: its VM account fff-<id>, and a later fff-<id>-agent, must fit useradd's 32. */
export const CELL_ID_MAX = 22;
/** Names the VM keeps for its own accounts and units (deploy/vm/guest/fff-cell id_problem): fff-<id> must not be one. */
const VM_RESERVED = new Set(['agent', 'ops', 'build', 'portal', 'cell', 'cells', 'vault', 'backup', 'health', 'update']);

/** Why a new project cannot have this id as a cell, or undefined: the same rules as fff-cell's id_problem. */
export function cellIdProblem(id: string, opts?: { allowFinalFactory?: boolean }): string | undefined {
  if (!PROJECT_ID.test(id)) return 'the id is a slug: 2-22 lowercase letters, digits and -';
  if (id === HUB_PROJECT && !opts?.allowFinalFactory) return `${HUB_PROJECT} is reserved for the hub`;
  if (id.length > CELL_ID_MAX) return `the id is at most ${CELL_ID_MAX} characters`;
  if (VM_RESERVED.has(id) || id.endsWith('-agent')) return `"${id}" is a name the server keeps for itself`;
  return undefined;
}

/** The cell secrets read, by file, with the file's fileKey when read. */
const secretReads = new Map<string, { key: string; value: string }>();

/** A cell secret: 32 random bytes as 64 hex digits (§3.3). */
export const CELL_SECRET = /^[0-9a-f]{64}$/;

/**
 * The hub's copy of a cell's secret (§3.3): `<secrets dir>/cells/<id>`, created on first use with 32 random bytes as hex,
 * mode 0600, in a folder of mode 0700. A file that holds anything else is refused, not replaced.
 */
export function cellSecret(secretsDir: string, id: string): string {
  if (!PROJECT_ID.test(id)) throw new Error(`no cell "${id.slice(0, 40)}"`);
  const dir = path.join(secretsDir, 'cells');
  const file = path.join(dir, id);
  const read = () => {
    // Read for every request the hub proxies: read again only when the file changed (S2a review L7).
    const key = fileKey(file);
    const hit = secretReads.get(file);
    if (hit && hit.key === key) return hit.value;
    const s = fs.readFileSync(file, 'utf8').trim();
    if (!CELL_SECRET.test(s)) throw new Error(`${file} is not a cell secret (64 hex digits)`);
    if (fileKey(file) === key) secretReads.set(file, { key, value: s });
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
