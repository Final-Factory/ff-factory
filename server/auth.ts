import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { UserInfo, UserRole } from '../shared/types.ts';
import { checkArray, checkObject, isObject, readJsonCached, readJsonDurable, writeJsonDurable, type Check } from './durable.ts';
import { fileKey, fileStamps, forgetKey } from './fileStamps.ts';
import { clientAddress } from './clientAddress.ts';
import { isProbeLogin } from './probeChat.ts';
import { CheckQueue, FailureTable, LoginTimer, SWEEP_MS, addressKey, addressRefused, browserKey, pairKey, pairRefused, quoteForLog, userWaitMs } from './loginThrottle.ts';
import { DeviceLog, Devices, SignedInBrowsers, cookieLine, deviceCookie, deviceId, newDeviceId, plainCookie, readCookie, DEVICE_COOKIE, type DeviceApproval, type DeviceLogEntry, type DeviceRecord, type DeviceView, type OwnerDeviceApproval } from './devices.ts';

/**
 * Username/password login. This page can drive agents that run shell commands on the host, so it
 * is treated as a shell login:
 *   - passwords are stored as scrypt hashes (data/users.json), never in config;
 *   - sessions are random 256-bit ids; only their SHA-256 is kept server-side
 *     (data/auth-sessions.json), so reading that file does not yield a usable cookie; 30-day expiry,
 *     revocable by deleting the file or logging out;
 *   - cookies are HttpOnly + SameSite=Strict (+ Secure and the __Host- prefix behind HTTPS, w10947: devices.ts hostCookie);
 *   - failed logins are rate limited per username at one client address, per client address (IPv4 per address, IPv6 per
 *     /64) and, as a wider backstop, per attempted username (a backoff that doubles, at most a minute), never globally
 *     (w5521, w10947): server/loginThrottle.ts. A browser that signed in as that name before is not held by the name's
 *     backoff, only by its own. An attempt is counted at its turn, BEFORE the slow hash (so a burst of parallel guesses
 *     cannot all slip in), at most two password hashes run at once and the rest queue, the failure tables are capped and swept, and every
 *     login answer is held to one measured time, plus its wait in the queue.
 *     Bad API keys are throttled per IP separately, so they cannot lock out a login; a good key is never throttled;
 *   - a one-time set-password link (w3714, `node server/user.ts <name> --link`) is a random 256-bit token whose
 *     SHA-256 alone is kept (data/password-links.json); it sets that login's password once, within its hours, and its
 *     wrong guesses count as failed logins;
 *   - device approval (config deviceApproval, server/devices.ts): with "members", a member's right password on a browser no
 *     owner approved for them opens no session but a request an owner answers in the portal; the browser that redeems a
 *     set-password link is approved by it;
 *   - owner device approval (w5524, config ownerDeviceApproval, default "advisory"): an owner's login from outside the
 *     tailnet on a browser no owner approved for them is let in but logged as one that would need approval ("advisory"),
 *     or held for an owner's approval ("enforce", w7465); over the tailnet it is never held and approves its browser.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const SCRYPT: ScryptOptions = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 64;
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const LINK_TTL_MS = 24 * 3600 * 1000;
export const COOKIE = 'ffsb_session';

interface UserRecord {
  username: string;
  /** scrypt$N$r$p$saltB64$hashB64 */
  hash: string;
  /** Shown in transcripts and on agents ("Lothsahn"); default the username. */
  displayName?: string;
  /**
   * Absent in files written before roles: those logins were all the owner's, so they read as owner. w8913: the login's
   * own security (device approval) follows it; for a login of Final Factory it is also its role there, kept equal to
   * projects["final-factory"] so code from before projects reads the same role (a rollback changes nobody's access).
   */
  role?: UserRole;
  /**
   * w8913 (docs/multi-project.md): the portal's admin (Ben) creates projects and logins, sets grants and assigns machines,
   * and holds every project as its owner.
   */
  admin?: boolean;
  /**
   * w8913: the projects this login may enter, each with its role there. A record in users.json without it was written
   * before projects: Final Factory with `role`, as it always was (users() fills it in; the portal writes it out at start).
   * A record in people.json without it may enter nothing.
   */
  projects?: Record<string, UserRole>;
  /**
   * w8944 (docs/multi-project.md §8.1 H2): whether the login manages the portal itself (the hub's vault, its devices,
   * Portal settings), apart from its role in any project. Absent in records written before H2: an owner of Final Factory
   * then, as every portal right was a Final Factory grant (portalRole reads it so; the portal writes it out at start).
   * Only users.json holds it: a login of people.json manages nothing of the portal.
   */
  portal?: PortalRole;
}

/** w8944: a login's grant on the portal itself (§8.1 H2). */
export type PortalRole = 'owner' | 'none';

export interface UserProfile {
  displayName?: string;
  role?: UserRole;
  /** w8927: `fffctl user probe` making its throwaway login; any other caller is refused a probe-shaped name. Not stored. */
  probe?: true;
}

/** w8913: the hub's own project, which every login held before projects existed. */
export const HUB_PROJECT = 'final-factory';
/** A project id: a lowercase slug that never changes (docs/multi-project.md §3.1). */
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;

/** w8913: a login's role in a project, or undefined when it may not enter it (docs/multi-project.md §3.2). */
export function projectRole(u: Pick<UserRecord, 'role' | 'admin' | 'projects'>, project: string): UserRole | undefined {
  if (u.admin === true) return 'owner';
  const r = u.projects?.[project];
  return r === 'owner' || r === 'member' ? r : undefined;
}

/**
 * w8944 (§8.1 H2): whether a login manages the portal: the admin always; else its own grant; a record from before H2
 * (no grant written yet) as it was then, an owner of Final Factory.
 */
export function portalRole(u: Pick<UserRecord, 'admin' | 'portal' | 'projects'>): PortalRole {
  if (u.admin === true) return 'owner';
  if (u.portal === 'owner' || u.portal === 'none') return u.portal;
  return u.projects?.[HUB_PROJECT] === 'owner' ? 'owner' : 'none';
}

/** A login as the admin's People page sees it: every project it holds, never its hash. */
export interface AccountInfo {
  userId: string;
  displayName: string;
  admin: boolean;
  /** Project id -> role, as projectRole reads it (a login from before projects shows final-factory). */
  projects: Record<string, UserRole>;
  /** w8944: whether it manages the portal (portalRole); the admin always does. */
  portal: boolean;
}

/** The grants an admin sets on a login (w8913). */
export interface Grants {
  admin?: boolean;
  /** w8944: the portal grant (§8.1 H2). */
  portal?: boolean;
  projects?: Record<string, UserRole>;
}

function checkGrants(g: Grants): Grants {
  const out: Grants = {};
  if (g.admin !== undefined) {
    if (typeof g.admin !== 'boolean') throw new Error('admin is true or false');
    out.admin = g.admin;
  }
  if (g.portal !== undefined) {
    if (typeof g.portal !== 'boolean') throw new Error('portal is true or false');
    out.portal = g.portal;
  }
  if (g.projects !== undefined) {
    if (!isObject(g.projects)) throw new Error('projects: an object of project id to role');
    const p: Record<string, UserRole> = {};
    for (const [id, r] of Object.entries(g.projects)) {
      if (!PROJECT_ID.test(id)) throw new Error(`project id "${id.slice(0, 40)}": 2-32 lowercase letters, digits and -`);
      if (r !== 'owner' && r !== 'member') throw new Error(`project ${id}: role is owner or member`);
      p[id] = r;
    }
    out.projects = p;
  }
  return out;
}

/**
 * w8913: a login's top-level role follows its grants: the admin is an owner, a Final Factory login's role is its role
 * there (what code from before projects reads), and a login of other projects only is a member account (device approval).
 */
function syncRole(u: UserRecord) {
  if (u.admin === true) u.role = 'owner';
  else if (u.projects?.[HUB_PROJECT]) u.role = u.projects[HUB_PROJECT];
  else u.role = 'member';
}

const cleanName = (s: string) => s.replace(/\s+/g, ' ').trim();

interface SessionRecord {
  username: string;
  expires: number;
  /** SHA-256 of the browser's device cookie, when it sent one: revoking that device ends the session. */
  device?: string;
  /** Opened over the tailnet (w7474): turning ownerDeviceApproval to "enforce" never ends it. */
  tailnet?: true;
}

/** The browser an owner's login is bound to by owner device approval (w5524), and its new device cookie if it had none. */
interface OwnerDeviceSeen {
  device: string;
  deviceCookie?: string;
}

export type LoginResult =
  | { ok: true; cookie: string; deviceCookie?: string }
  | { ok: false; status: number; error: string; pending?: boolean; deviceCookie?: string };

function scryptAsync(password: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, KEYLEN, opts, (e, k) => (e ? reject(e) : resolve(k))));
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string) {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password, Buffer.from(salt, 'base64'), { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/**
 * w8913 S5a: why a password hash another portal kept is not taken here, or undefined: this portal's own scrypt parameters
 * and lengths exactly (an instance runs the same code), so a hash from a remote cell (untrusted, §4.6) cannot ask this
 * portal for more memory or time at a sign-in than its own do.
 */
export function importedHashProblem(hash: unknown): string | undefined {
  if (typeof hash !== 'string') return 'no hash';
  const [kind, n, r, p, salt, key, ...rest] = hash.split('$');
  if (kind !== 'scrypt' || rest.length || Number(n) !== SCRYPT.N || Number(r) !== SCRYPT.r || Number(p) !== SCRYPT.p) return 'not a hash of this portal\'s kind (scrypt, its parameters)';
  const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
  if (!salt || !key || !b64.test(salt) || !b64.test(key) || Buffer.from(salt, 'base64').length !== 16 || Buffer.from(key, 'base64').length !== KEYLEN) return 'not a hash of this portal\'s kind (its salt and key lengths)';
  return undefined;
}

/** w8913 S5a: a login an instance had before it became a cell, as the cell gives it to the hub (GET /internal/logins). */
export interface PreCellLogin {
  username: string;
  hash: string;
  displayName: string;
  role: UserRole;
}

/** The profile fields to store, checked. */
function checkProfile(p: UserProfile): Partial<UserRecord> {
  const out: Partial<UserRecord> = {};
  if (p.displayName !== undefined) {
    const n = cleanName(p.displayName);
    // It is shown in prompts ("[from Lothsahn]") and transcripts: one plain line.
    if (!n || n.length > 40 || /[<>`{}$\\[\]]/.test(n)) throw new Error('display name: 1-40 characters, one line, none of <>`{}$\\[]');
    out.displayName = n;
  }
  if (p.role !== undefined) {
    if (p.role !== 'owner' && p.role !== 'member') throw new Error('role is owner or member');
    out.role = p.role;
  }
  return out;
}

/**
 * What a scoped API key may reach, and nothing else (docs/intake.md): "nightly" the nightly e2e lab's report endpoint,
 * "ffbox" FFBox's escalations from Max (POST /api/intake/ffbox).
 */
export type ApiKeyScope = 'nightly' | 'ffbox';
export const API_KEY_SCOPES: readonly ApiKeyScope[] = ['nightly', 'ffbox'];

/** users.json (and people.json, w8913): a list of logins, each with a name and a password hash. */
const checkUsers: Check = (v) => (Array.isArray(v) && v.every((u) => isObject(u) && typeof u.username === 'string' && typeof u.hash === 'string') ? undefined : 'not a list of logins');

type LinkRecord = { sha256: string; username: string; expires: number };

type ApiKeyRecord = { name: string; sha256: string; createdAt: string; user?: string; scope?: ApiKeyScope };

const BUSY = { ok: false, status: 429, error: 'Busy, try again in a moment.' } as const;
/** Sign-ins that wait for a password check, per line of the queue: some seconds' worth at two at a time. */
const LOGIN_QUEUE_MAX = 32;
/** ...and how many of them one address may have waiting, so it cannot fill the queue for everyone else. */
const LOGIN_QUEUE_PER_ADDRESS = 8;
/** The one answer to a throttled login, whichever limit (the address's, the pair's or the name's) it hit. */
const THROTTLED = { ok: false, status: 429, error: 'Too many failed attempts. Try again later.' } as const;

export class Auth {
  /** w8913: the project this portal serves; userInfos() holds only the logins with a grant to it. */
  readonly project: string;
  /** w8946: true when running as a project cell behind the hub (signedUser is set). */
  readonly isCell: boolean;
  /** w8946: true on a portal-only hub (Final Factory moved into its own cell); userInfos() lists portal owners only. */
  readonly portalOnly: boolean;
  /**
   * w8913 cell mode (docs/multi-project.md §4.2): who the hub signed a request for (server/cellIdentity.ts). Set, the
   * portal is a cell: user() reads only this, never a cookie, and API keys and logins are the hub's, so none open here.
   * Unset (the hub, the CLIs), nothing changes.
   */
  private readonly signedUser?: (req: http.IncomingMessage) => string | undefined;
  /**
   * w8928: requests the portal_action tool builds in this process (server/portalAct.ts), each with the login whose own
   * orchestrator runs it. No cookie, no socket: only a request object this process made reaches this map.
   */
  private readonly acting = new WeakMap<http.IncomingMessage, string>();
  private readonly dataDir: string;
  private readonly usersFile: string;
  /**
   * w8913 (docs/multi-project.md §3.2, review F5): the logins with no grant to Final Factory. Code from before projects
   * reads users.json only, so a rollback past S1 locks these logins out instead of reading them as Final Factory people.
   */
  private readonly peopleFile: string;
  private readonly sessionsFile: string;
  private readonly linksFile: string;
  private sessions = new Map<string, SessionRecord>();
  /** Failed logins per client address key (addressKey), per username at one address, and per attempted username (w5521, w10947). */
  private readonly addressFailures: FailureTable;
  private readonly pairFailures: FailureTable;
  private readonly userFailures: FailureTable;
  /** The fixed login time. */
  readonly loginTimer = new LoginTimer();
  private readonly now: () => number;
  private readonly keyFailures = new Map<string, number[]>();
  private readonly loginQueue = new CheckQueue(2, LOGIN_QUEUE_MAX, LOGIN_QUEUE_PER_ADDRESS);
  /** Requests whose unowned key is already logged: one /mcp request is checked by server/h4Forward.ts, then by routeMcp. */
  private readonly unownedKeyLogged = new WeakSet<http.IncomingMessage>();
  /** Set-password links waiting for a new look at the files. */
  private readonly linkQueue = new CheckQueue(2, LOGIN_QUEUE_MAX);
  /** A hash to verify against when the username does not exist, so timing does not reveal valid names. */
  private readonly dummyHash: Promise<string>;
  private readonly trustProxyOpt: boolean | (() => boolean);
  private readonly deviceApproval: () => DeviceApproval;
  readonly devices: Devices;
  readonly deviceLog: DeviceLog;
  private readonly browsers: SignedInBrowsers;
  private readonly ownerDeviceApproval: () => OwnerDeviceApproval;
  private readonly onTailnet: (req: http.IncomingMessage) => boolean;
  /** Told when a member's login from a new browser starts waiting for an owner (index.ts: a push to the owners). */
  onDevicePending?: (d: DeviceView) => void;
  /**
   * Told the key of each session that ends (w7497: logout, a password change, a removed login, a revoked browser, expiry,
   * the enforce sweep or the enforce check at use), so index.ts closes the page and live-view sockets opened with it. The
   * key is the SHA-256 kept in auth-sessions.json, not the cookie; never log it.
   */
  onSessionEnded?: (key: string) => void;

  /**
   * opts: trustProxy, deviceApproval and ownerDeviceApproval as config has them now (a function reads it live); onTailnet,
   * whether a request came over the tailnet rather than through Funnel (index.ts: remoteChat.ts tailnetOnly). Without them
   * (the CLIs) both approvals are off and no request is on the tailnet.
   */
  constructor(dataDir: string, opts: { trustProxy: boolean | (() => boolean); deviceApproval?: () => DeviceApproval; ownerDeviceApproval?: () => OwnerDeviceApproval; onTailnet?: (req: http.IncomingMessage) => boolean; now?: () => number; project?: string; signedUser?: (req: http.IncomingMessage) => string | undefined; portalOnly?: boolean }) {
    this.project = opts.project ?? HUB_PROJECT;
    this.signedUser = opts.signedUser;
    this.isCell = !!opts.signedUser || (opts.project !== undefined && opts.project !== HUB_PROJECT);
    this.portalOnly = !this.isCell && !!opts.portalOnly;
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, 'users.json');
    this.peopleFile = path.join(dataDir, 'people.json');
    this.sessionsFile = path.join(dataDir, 'auth-sessions.json');
    this.linksFile = path.join(dataDir, 'password-links.json');
    this.trustProxyOpt = opts.trustProxy;
    this.deviceApproval = opts.deviceApproval ?? (() => 'off');
    this.devices = new Devices(dataDir);
    this.deviceLog = new DeviceLog(dataDir);
    this.browsers = new SignedInBrowsers(dataDir);
    this.ownerDeviceApproval = opts.ownerDeviceApproval ?? (() => 'off');
    this.onTailnet = opts.onTailnet ?? (() => false);
    const raw = readJsonDurable<Record<string, SessionRecord>>(this.sessionsFile, { check: checkObject });
    const now = Date.now();
    for (const [id, s] of Object.entries(raw ?? {})) if (s.expires > now) this.sessions.set(id, s);
    const t0 = performance.now();
    this.dummyHash = hashPassword(randomBytes(16).toString('hex'));
    // The first floor of the fixed login time: what one hash at this cost took here.
    this.dummyHash.then(() => this.loginTimer.observe(performance.now() - t0, false), () => {});
    this.now = opts.now ?? Date.now;
    this.addressFailures = new FailureTable({ now: this.now });
    this.pairFailures = new FailureTable({ now: this.now });
    this.userFailures = new FailureTable({ now: this.now });
    // Expired failures go, so the tables stay small; unref so the timer never holds the process (or a test) open.
    setInterval(() => this.sweepFailures(), SWEEP_MS).unref();
  }

  /** Drop expired login and API-key failures; returns how many entries went (w5521). */
  sweepFailures(): number {
    const now = this.now();
    let n = this.addressFailures.sweep() + this.pairFailures.sweep() + this.userFailures.sweep();
    for (const [ip, ts] of this.keyFailures) {
      const live = ts.filter((t) => now - t < 15 * 60_000);
      if (live.length) this.keyFailures.set(ip, live);
      else if (this.keyFailures.delete(ip)) n++;
    }
    return n;
  }

  /** How many entries the failure tables hold now, for tests and the sweep. */
  failureCounts() {
    return { addresses: this.addressFailures.size, pairs: this.pairFailures.size, users: this.userFailures.size, keys: this.keyFailures.size };
  }

  /**
   * Every login, each with its grants written out (w8913): a users.json record without projects holds Final Factory with
   * its role; a people.json record holds no Final Factory grant and is never the admin, whatever it says; a name in both
   * files is users.json's.
   */
  users(): UserRecord[] {
    // Read for every request the hub proxies, and by a cell for every request: parsed again only when a file changed (L7).
    const hub = (readJsonCached<UserRecord[]>(this.usersFile, { check: checkUsers }) ?? []).map((u) =>
      u.projects && isObject(u.projects) ? u : { ...u, projects: u.admin === true ? {} : { [HUB_PROJECT]: u.role ?? 'owner' } },
    );
    const names = new Set(hub.map((u) => u.username));
    const rest = (readJsonCached<UserRecord[]>(this.peopleFile, { check: checkUsers }) ?? [])
      .filter((u) => !names.has(u.username))
      .map(({ admin: _admin, portal: _portal, ...u }) => {
        const projects = Object.fromEntries(Object.entries(isObject(u.projects) ? u.projects : {}).filter(([k]) => k !== HUB_PROJECT));
        return { ...u, projects };
      });
    return [...hub, ...rest];
  }

  /** w8913 (review F5): write every users.json record's grants out once, so a missing projects is never read again. */
  writeExplicitGrants(): boolean {
    const raw = readJsonDurable<UserRecord[]>(this.usersFile, { check: checkUsers }) ?? [];
    if (raw.every((u) => u.projects && isObject(u.projects))) return false;
    this.writeUsers(
      this.users().map((u) => {
        const r = { ...u };
        syncRole(r);
        return r;
      }),
    );
    return true;
  }

  /**
   * w8944 (docs/multi-project.md §8.1 H2): write every users.json login's portal grant out once, as it read before H2: the
   * admin and each owner of Final Factory own the portal, nobody else does, so nobody's access changes on the day. Run
   * after writeExplicitGrants. Returns whether it wrote.
   */
  writeExplicitPortal(): boolean {
    const raw = readJsonDurable<UserRecord[]>(this.usersFile, { check: checkUsers }) ?? [];
    if (raw.every((u) => u.portal === 'owner' || u.portal === 'none')) return false;
    const hub = new Set(raw.map((u) => u.username));
    this.writeUsers(this.users().map((u) => (hub.has(u.username) ? { ...u, portal: portalRole(u) } : u)));
    return true;
  }

  /**
   * w8944 (§8.1 H2): whether a login manages the portal: the hub's vault, devices and Portal settings. Only the hub has a
   * portal; a cell answers false.
   */
  ownsPortal(username: string | undefined): boolean {
    if (!username || this.isCell) return false;
    const u = this.users().find((x) => x.username === username);
    return !!u && portalRole(u) === 'owner';
  }

  /**
   * w8944: whether a login manages the settings this portal process holds for everyone (its vault, its devices): on the
   * hub its portal owners; on a cell, that project's owners, as before H2.
   */
  managesHere(username: string | undefined): boolean {
    return !this.isCell ? this.ownsPortal(username) : this.userInfo(username)?.role === 'owner';
  }

  /** w8913: the admins' login names (who decides a browser of a login with no Final Factory grant). */
  admins(): string[] {
    return this.users()
      .filter((u) => u.admin === true)
      .map((u) => u.username);
  }

  /**
   * w8913 (review F4): whether `decider` may see and decide the browsers of `username`: the admin every login's, an owner
   * of this project its own people's only.
   */
  decidesDevicesOf(decider: string | undefined, username: string): boolean {
    return this.isAdmin(decider) || (this.managesHere(decider) && !!this.userInfo(username));
  }

  hasUsers() {
    return this.users().length > 0;
  }

  /** Every login as the rest of the app sees it (no hashes): user id = username, display name, role. */
  /**
   * Every login that may enter this portal's project, as the rest of the app sees it (no hashes): user id = username,
   * display name, and its role in this project (w8913: a login without a grant to it is not one of this project's people,
   * so no state, list, notice or orchestrator of this project ever names or reaches it).
   */
  userInfos(): UserInfo[] {
    const out: UserInfo[] = [];
    for (const u of this.users()) {
      if (!this.isCell && this.portalOnly) {
        if (portalRole(u) === 'owner') out.push({ userId: u.username, displayName: u.displayName || u.username, role: 'owner', portal: true });
        continue;
      }
      const role = projectRole(u, this.project);
      // w8945: who holds the portal grant has a portal orchestrator at the hub (a cell has no portal).
      if (role) out.push({ userId: u.username, displayName: u.displayName || u.username, role, ...(!this.isCell && portalRole(u) === 'owner' ? { portal: true as const } : {}) });
    }
    return out;
  }

  /** w8913: every login of the portal with its grants, for the admin's People page and the CLIs. */
  accounts(): AccountInfo[] {
    return this.users().map((u) => ({
      userId: u.username,
      displayName: u.displayName || u.username,
      admin: u.admin === true,
      // The admin holds every project as owner; its map names at least the hub's project.
      projects: u.admin === true ? { ...(u.projects ?? {}), [HUB_PROJECT]: 'owner' } : { ...(u.projects ?? {}) },
      portal: portalRole(u) === 'owner',
    }));
  }

  /** accounts(), as the files are now and not at the last look (fileStamps.ts): for a check that decides a change. */
  accountsNow(): AccountInfo[] {
    return this.latest().accounts();
  }

  account(username: string | undefined): AccountInfo | undefined {
    return username ? this.accounts().find((a) => a.userId === username) : undefined;
  }

  /** w8913: whether a login is the portal's admin. */
  isAdmin(username: string | undefined): boolean {
    return !!username && this.users().some((u) => u.username === username && u.admin === true);
  }

  /** w8913: a login's role in a project, or undefined when it may not enter it. */
  roleIn(username: string | undefined, project: string): UserRole | undefined {
    const u = username ? this.users().find((x) => x.username === username) : undefined;
    return u ? projectRole(u, project) : undefined;
  }

  /**
   * w8913: set a login's admin flag and its projects (docs/multi-project.md §3.2). Refused when it would leave no admin
   * (once there is one) or this project without an owner. Its sessions stay: what it may enter is read on every request.
   */
  setGrants(username: string, grants: Grants) {
    const g = checkGrants(grants);
    const all = this.latest().users();
    const old = all.find((u) => u.username === username);
    if (!old) throw new Error(`no login "${username}"`);
    const rec: UserRecord = { ...old };
    if (g.admin !== undefined) {
      if (g.admin) rec.admin = true;
      else delete rec.admin;
    }
    if (g.projects !== undefined) rec.projects = g.projects;
    if (g.portal !== undefined) rec.portal = g.portal ? 'owner' : 'none';
    syncRole(rec);
    const next = all.map((u) => (u === old ? rec : u));
    if (all.some((u) => u.admin === true) && !next.some((u) => u.admin === true)) throw new Error(`"${username}" is the last admin: make another login admin first`);
    if (!this.isCell && this.portalOnly) {
      if (!next.some((u) => portalRole(u) === 'owner')) throw new Error('that would leave the portal without an owner');
    } else if (!next.some((u) => projectRole(u, this.project) === 'owner')) {
      throw new Error(`that would leave ${this.project} without an owner`);
    }
    this.writeUsers(next);
  }

  /**
   * The role a login's own security follows (device approval, owner device approval): admin is an owner, and (w8944) so
   * is an owner of the portal on the hub, who holds its vault.
   */
  private accountRole(u: Pick<UserRecord, 'role' | 'admin' | 'portal' | 'projects'>): UserRole {
    if (u.admin === true || (!this.isCell && portalRole(u) === 'owner')) return 'owner';
    return u.role ?? 'owner';
  }

  userInfo(username: string | undefined): UserInfo | undefined {
    return username ? this.userInfos().find((u) => u.userId === username) : undefined;
  }

  /**
   * Create a login or change its password. `profile` sets its display name and role; without it an existing
   * login keeps its own, and a new one is the owner when it is the first login, a member otherwise.
   */
  async setUser(username: string, password: string, profile: UserProfile = {}, grants?: Grants) {
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username)) throw new Error('username: 2-32 letters, digits, . _ -');
    if (password.length < 12) throw new Error('password must be at least 12 characters');
    // Hashed before the read: a login fffctl writes while the hash runs is in the list this one is added to.
    const hash = await hashPassword(password);
    const all = this.latest().users();
    // w8913: "hub" is the name the hub signs its own calls to a cell with (cellIdentity.ts HUB_USER); no new login takes it.
    const old = all.find((u) => u.username === username);
    if (old && grants) throw new Error(`the login "${username}" exists already`);
    if (username.toLowerCase() === 'hub' && !old) throw new Error('username: "hub" is reserved');
    // w8927: a probe-shaped name gets the probe's canned chat (server/probeChat.ts), so only the probe makes one.
    if (isProbeLogin(username) && !old && !profile.probe) throw new Error('username: probe-<8 hex digits> is reserved for fffctl user probe');
    const { probe: _probe, ...asked } = profile;
    const p = checkProfile(asked);
    const rec: UserRecord = { ...old, username, hash, ...p };
    rec.role ??= old ? 'owner' : all.length ? 'member' : 'owner';
    if (!old) {
      // w8913: a new login holds what `grants` gives it (the admin's People page), else Final Factory with its role (the
      // user CLI and member keys, as before projects), written in the same write: never a moment with more.
      const g = grants ? checkGrants(grants) : {};
      if (g.admin) rec.admin = true;
      rec.projects = g.projects ?? (g.admin ? {} : { [HUB_PROJECT]: rec.role });
      // w8944: the portal grant is given, never implied by a project role; the first login (no admin yet) has it.
      if (!this.isCell) rec.portal = g.portal || !all.length ? 'owner' : 'none';
    } else if (p.role && rec.projects?.[HUB_PROJECT]) rec.projects = { ...rec.projects, [HUB_PROJECT]: p.role };
    syncRole(rec);
    this.writeUsers([...all.filter((u) => u.username !== username), rec]);
    this.browsers.forget(username);
    // A password change logs that user out everywhere.
    for (const [id, s] of this.sessions) if (s.username === username) this.dropSession(id);
    this.persistSessions();
  }

  /**
   * Change a login's display name or role, keeping its password and sessions. Its caller is the user CLI, a process of
   * its own; a member made an owner under ownerDeviceApproval "enforce" loses their unapproved sessions in the running
   * portal at their next use (user(), w7486), not here.
   */
  setProfile(username: string, profile: UserProfile) {
    const all = this.latest().users();
    const old = all.find((u) => u.username === username);
    if (!old) throw new Error(`no login "${username}"`);
    const p = checkProfile(profile);
    // w8913: a role given here is the login's Final Factory role, when it holds Final Factory.
    const rec: UserRecord = { ...old, ...p };
    if (p.role && rec.projects?.[HUB_PROJECT]) rec.projects = { ...rec.projects, [HUB_PROJECT]: p.role };
    syncRole(rec);
    this.writeUsers(all.map((u) => (u === old ? rec : u)));
  }

  /**
   * Remove a login with its API keys and its sessions (w1864; the rest of what a login leaves, its pool entry and its
   * orchestrator, is server/userDelete.ts's). Refused for a missing login and for the last owner. Returns the names of the
   * keys it removed (never a key: only their hashes are kept) and how many sessions it ended.
   */
  deleteUser(username: string): { keys: string[]; sessions: number; devices: number } {
    const all = this.latest().users();
    const old = all.find((u) => u.username === username);
    if (!old) throw new Error(`no login "${username}"`);
    const owns = (u: UserRecord) => (!this.isCell && this.portalOnly ? portalRole(u) === 'owner' : projectRole(u, this.project) === 'owner');
    if (owns(old) && all.filter(owns).length < 2) throw new Error(`"${username}" is the last owner login: make another login an owner first`);
    if (old.admin === true && all.filter((u) => u.admin === true).length < 2) throw new Error(`"${username}" is the last admin: make another login admin first`);
    const keys = this.keys();
    const theirs = keys.filter((k) => k.user === username).map((k) => k.name);
    if (theirs.length) writeJsonDurable(this.keysFile, keys.filter((k) => k.user !== username), { indent: 2 });
    this.writeUsers(all.filter((u) => u !== old));
    let sessions = 0;
    for (const [id, s] of this.sessions) if (s.username === username && this.dropSession(id)) sessions++;
    if (sessions) this.persistSessions();
    // Its device records too, or a deleted member's pending request would stay in the owners' bar (w10).
    const devices = this.devices.removeUser(username);
    this.deviceLog.removeUser(username);
    this.browsers.forget(username);
    fs.rmSync(this.linkFile(username), { force: true }); // sync-ok: one step with the link's record, or a link made meanwhile would lose its file
    return { keys: theirs, sessions, devices };
  }

  /**
   * w8913 cell mode (docs/multi-project.md §3.3, §4.5 PUT /internal/people): this cell's people become the list the hub
   * sent, each with its role here and no password (the hash "!" never verifies). users.json is the copy the hub writes, so
   * people.json is emptied. Returns the logins that were people here and are no longer; writes nothing when unchanged.
   */
  writeHubPeople(people: { userId: string; displayName: string; role: UserRole }[]): { removed: string[]; changed: boolean } {
    if (!this.signedUser) throw new Error('only a cell takes its people from the hub');
    this.keepPreCellLogins();
    const before = this.latest().users();
    const recs: UserRecord[] = people.map((p) => ({ username: p.userId, hash: '!', displayName: p.displayName, role: p.role, projects: { [this.project]: p.role } }));
    const removed = before.filter((u) => projectRole(u, this.project) && !people.some((p) => p.userId === u.username)).map((u) => u.username);
    const raw = readJsonCached<UserRecord[]>(this.usersFile, { check: checkUsers }) ?? [];
    const peopleLeft = (readJsonCached<UserRecord[]>(this.peopleFile, { check: checkUsers }) ?? []).length > 0;
    const changed = JSON.stringify(raw) !== JSON.stringify(recs) || peopleLeft;
    if (changed) {
      writeJsonDurable(this.usersFile, recs, { indent: 2 });
      if (peopleLeft) writeJsonDurable(this.peopleFile, [], { indent: 2 });
    }
    return { removed, changed };
  }

  private get preCellFile() {
    return path.join(path.dirname(this.usersFile), 'users.pre-cell.json');
  }

  /**
   * w8913 S5a (§9.1): an instance put under the hub keeps its own logins, password hashes included, in users.pre-cell.json
   * before the hub's people replace them, once: the hub brings them in from there (preCellLogins), and the undo
   * (scripts/instance/to-cell.ts --undo) puts them back. Nothing is written when no login there has a password.
   */
  private keepPreCellLogins() {
    // The hub sends its people again and again: from the last look, not a file call each time (w11167: about 10 s on BEAST, three times).
    if (fileKey(this.preCellFile) !== 'missing') return;
    const read = (file: string) => readJsonCached<UserRecord[]>(file, { check: checkUsers }) ?? [];
    const users = read(this.usersFile);
    const people = read(this.peopleFile);
    if (![...users, ...people].some((u) => u.hash !== '!')) return;
    const dir = path.dirname(this.usersFile);
    const tmp = path.join(dir, `users.pre-cell.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify({ users, people, at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.preCellFile);
    forgetKey(this.preCellFile);
    console.log(`w8913: kept this portal's ${users.length + people.length} logins from before it became a cell in ${this.preCellFile}`);
  }

  /**
   * w8913 S5a: the logins this portal had before it became a cell (users.pre-cell.json), each with its password hash and its
   * role in its own project then (Final Factory's, an instance's own project; the admin an owner). A login with no grant
   * there, no password or a name the hub keeps is left out.
   */
  preCellLogins(): PreCellLogin[] {
    // Asked before the hub sent any people: the logins are still in users.json, so they are kept first.
    if (this.isCell) this.keepPreCellLogins();
    const raw = readJsonDurable<{ users?: unknown; people?: unknown }>(this.preCellFile, { check: checkObject });
    const out: PreCellLogin[] = [];
    for (const u of checkUsers(raw?.users) === undefined ? (raw!.users as UserRecord[]) : []) {
      if (u.hash === '!' || !/^[a-zA-Z0-9._-]{2,32}$/.test(u.username) || u.username.toLowerCase() === 'hub') continue;
      const own = isObject(u.projects) ? (u.projects as Record<string, unknown>)[HUB_PROJECT] : u.role ?? 'owner';
      const role: UserRole | undefined = u.admin === true ? 'owner' : own === 'owner' || own === 'member' ? own : undefined;
      if (role) out.push({ username: u.username, hash: u.hash, displayName: u.displayName || u.username, role });
    }
    return out;
  }

  /**
   * w8913 S5a (§9.1 step 3): bring in a login of an instance that became the cell of `project`, with its password hash and
   * that one project's role. A name the hub has already (in any case) is never changed by a cell: the hub treats a remote
   * cell as untrusted (§4.6), so the admin grants such a login by hand on the People page. Returns what it did.
   */
  importLogin(login: PreCellLogin, project: string): { done: 'added' } | { done: 'kept' | 'refused'; why: string } {
    if (!PROJECT_ID.test(project) || (!this.portalOnly && project === HUB_PROJECT)) return { done: 'refused', why: 'not a cell\'s project' };
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(login.username) || login.username.toLowerCase() === 'hub') return { done: 'refused', why: 'not a login name this portal takes' };
    if (login.role !== 'owner' && login.role !== 'member') return { done: 'refused', why: 'its role is owner or member' };
    const bad = importedHashProblem(login.hash);
    if (bad) return { done: 'refused', why: bad };
    let profile: Partial<UserRecord>;
    try {
      profile = checkProfile({ displayName: login.displayName });
    } catch {
      profile = {};
    }
    const all = this.latest().users();
    const same = all.find((u) => u.username.toLowerCase() === login.username.toLowerCase());
    if (same) return { done: 'kept', why: `the hub has the login "${same.username}" already: grant it ${project} on the People page if it is the same person` };
    const rec: UserRecord = { username: login.username, hash: login.hash, ...profile, projects: { [project]: login.role } };
    syncRole(rec);
    this.writeUsers([...all, rec]);
    return { done: 'added' };
  }

  /**
   * w8913 (review F5): the logins of Final Factory (and the admins) to users.json, the rest to people.json. A login that
   * moves is written to its new file first, so no read between the two writes misses it (a name in both is users.json's).
   */
  private writeUsers(users: UserRecord[]) {
    // w8944: a portal owner with no Final Factory grant is a users.json login too (people.json never manages the portal).
    const inHub = (u: UserRecord) => !!projectRole(u, HUB_PROJECT) || u.portal === 'owner';
    const hub = users.filter(inHub);
    const rest = users.filter((u) => !inHub(u)).map(({ admin: _admin, portal: _portal, ...u }) => u);
    const before = new Set((readJsonDurable<UserRecord[]>(this.peopleFile, { check: checkUsers }) ?? []).map((u) => u.username));
    const peopleFirst = rest.some((u) => !before.has(u.username));
    const writePeople = () => {
      if (rest.length || fs.existsSync(this.peopleFile)) writeJsonDurable(this.peopleFile, rest, { indent: 2 });
    };
    if (peopleFirst) writePeople();
    writeJsonDurable(this.usersFile, hub, { indent: 2 });
    if (!peopleFirst) writePeople();
  }

  // ---- API keys, for machine clients such as a remote Claude Code's MCP connection ----

  private get keysFile() {
    return path.join(path.dirname(this.usersFile), 'api-keys.json');
  }

  /**
   * Before a change to these files: looks at them now, since the last look (fileStamps.ts) may be older than what fffctl
   * just wrote, and a change made from an older copy would write over it.
   */
  private latest(): this {
    for (const f of [this.usersFile, this.peopleFile, this.keysFile, this.linksFile]) forgetKey(f);
    return this;
  }

  private keys(): ApiKeyRecord[] {
    return readJsonCached<ApiKeyRecord[]>(this.keysFile, { check: checkArray }) ?? [];
  }

  /**
   * Mint a key (shown once; only its SHA-256 is stored). Re-minting a name replaces its old key. `user`: the login
   * it acts for (work it starts is requested by them; refused once that login is gone, w5533); a key without one is an
   * unbound key, which /mcp takes as the owner's on purpose (server/mcp.ts). `scope`: a key for one
   * endpoint only ("nightly": POST /api/intake/nightly), refused on /mcp; a key without one is an MCP key.
   */
  createApiKey(name: string, user?: string, scope?: ApiKeyScope) {
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(name)) throw new Error('key name: 2-40 letters, digits, . _ -');
    if (scope !== undefined && !API_KEY_SCOPES.includes(scope)) throw new Error(`key scope: one of ${API_KEY_SCOPES.join(', ')}`);
    if (user !== undefined && !this.users().some((u) => u.username === user)) throw new Error(`no login "${user}" to bind the key to`);
    const key = `ffsb_${randomBytes(32).toString('base64url')}`;
    const sha256 = createHash('sha256').update(key).digest('hex');
    const keys = this.latest().keys().filter((k) => k.name !== name);
    keys.push({ name, sha256, createdAt: new Date().toISOString(), ...(user ? { user } : {}), ...(scope ? { scope } : {}) });
    writeJsonDurable(this.keysFile, keys, { indent: 2 });
    return key;
  }

  /** Every key without its hash: name, the login it acts for, its scope and when it was made (fffctl apikey list, w1415). */
  apiKeyInfos(): { name: string; createdAt: string; user?: string; scope?: ApiKeyScope }[] {
    return this.keys().map(({ name, createdAt, user, scope }) => ({ name, createdAt, ...(user ? { user } : {}), ...(scope ? { scope } : {}) }));
  }

  /**
   * How many bound keys and live sessions name a login that no longer exists, so are refused (w5533): counts only, for
   * the boot log, so the portal's own log says what a deploy of the check cut off without anyone reading the files.
   */
  goneLogins(now = Date.now()): { keys: number; sessions: number; unboundKeys: number } {
    const known = new Set(this.users().map((u) => u.username));
    const mcp = this.keys().filter((k) => !k.scope);
    return {
      keys: this.keys().filter((k) => k.user !== undefined && !known.has(k.user)).length,
      sessions: [...this.sessions.values()].filter((x) => x.expires > now && !known.has(x.username)).length,
      unboundKeys: mcp.filter((k) => k.user === undefined).length,
    };
  }

  revokeApiKey(name: string) {
    const keys = this.latest().keys();
    writeJsonDurable(this.keysFile, keys.filter((k) => k.name !== name), { indent: 2 });
    return keys.some((k) => k.name === name);
  }

  /**
   * The key's name (and the login it acts for) for a valid "Authorization: Bearer ffsb_…" header. After 10 bad
   * keys from an address in 15 minutes it is answered 429, and refusals then are not counted. A good key always
   * gets in and clears the address (one bad client must not lock out every key behind the same address): keys
   * are 256 random bits checked with one SHA-256, so the throttle is not what stops guessing.
   */
  bearer(req: http.IncomingMessage, opts?: { scopedOnly?: boolean }): { ok: true; name: string; user?: string; scope?: ApiKeyScope } | { ok: false; status: number } {
    // A cell holds no user/MCP API keys (§4.2): the hub checks its own and signs the request.
    // w8946: scoped intake keys (nightly, ffbox) may be validated locally in a project cell when explicitly requested.
    if (this.signedUser && !opts?.scopedOnly) return { ok: false, status: 401 };
    const ip = this.clientIp(req);
    const now = Date.now();
    const recent = (this.keyFailures.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    const m = /^Bearer\s+(ffsb_[A-Za-z0-9_-]{20,})$/.exec(String(req.headers.authorization ?? ''));
    const digest = m ? createHash('sha256').update(m[1]).digest() : undefined;
    const hit = digest && this.keys().find((k) => timingSafeEqual(Buffer.from(k.sha256, 'hex'), digest));
    if (hit) {
      this.keyFailures.delete(ip);
      if (this.signedUser && opts?.scopedOnly && hit.scope !== 'nightly' && hit.scope !== 'ffbox') {
        console.warn(`API key "${hit.name}" from ${ip} refused in cell mode: only scoped intake keys (nightly/ffbox) are accepted`);
        return { ok: false, status: 403 };
      }
      // w5533: a key bound to a login that no longer exists (users.json edited or restored) is refused, never read as
      // the owner's. It is not counted as a bad key: it is a real one, and its holder learns why from the log.
      if (hit.user !== undefined && !this.users().some((u) => u.username === hit.user)) {
        console.warn(`API key "${hit.name}" from ${ip} refused: its login "${hit.user}" no longer exists`);
        return { ok: false, status: 401 };
      }
      if (hit.user === undefined && !hit.scope) this.logUnownedKey(req, hit.name, ip);
      return { ok: true, name: hit.name, ...(hit.user ? { user: hit.user } : {}), ...(hit.scope ? { scope: hit.scope } : {}) };
    }
    const locked = recent.length >= 10;
    if (!locked) recent.push(now);
    this.keyFailures.set(ip, recent);
    if (locked) return { ok: false, status: 429 };
    console.warn(`bad API key from ${ip}`);
    return { ok: false, status: 401 };
  }

  /**
   * w11601 (audit F3): each use of a key that names no person, so an owner can find the tool that holds it before such
   * keys are refused. By the key's name, never its value; the path goes without its query. Scoped keys (nightly, ffbox)
   * name no person by design and are not logged.
   */
  private logUnownedKey(req: http.IncomingMessage, name: string, ip: string) {
    if (this.unownedKeyLogged.has(req)) return;
    this.unownedKeyLogged.add(req);
    const route = quoteForLog((req.url ?? '').split('?')[0]);
    const client = quoteForLog(String(req.headers['user-agent'] ?? ''));
    console.warn(`API key "${name}" has no person (w11601): used from ${ip}, ${req.method ?? '?'} ${route}, client ${client}`);
  }

  private get trustProxy() {
    return typeof this.trustProxyOpt === 'function' ? this.trustProxyOpt() : this.trustProxyOpt;
  }

  /** The client address, by the portal's one rule (server/clientAddress.ts, w5535) with this Auth's trustProxy. */
  clientIp(req: http.IncomingMessage) {
    return clientAddress(req, { trustProxy: this.trustProxy }) || '?';
  }

  /** Whether the browser reached us over HTTPS (directly or via a local TLS-terminating proxy). */
  isHttps(req: http.IncomingMessage) {
    return String(req.headers['x-forwarded-proto'] ?? '').includes('https') || !!(req.socket as { encrypted?: boolean }).encrypted;
  }

  /** Whether this address (its /64 for IPv6) has had ADDRESS_MAX_FAILURES failures within the last 15 minutes. */
  private addressThrottled(ip: string) {
    return addressRefused(this.addressFailures.state(addressKey(ip)));
  }

  /**
   * Every answer is held to the same time, the fixed login time (LoginTimer), whether the name is unknown, the password
   * wrong or right, or the attempt throttled: an outsider cannot tell a valid name or password by how long it took.
   */
  async login(req: http.IncomingMessage, username: string, password: string): Promise<LoginResult> {
    // A cell's logins are the hub's (§3.3); index.ts refuses the route too.
    if (this.signedUser) return { ok: false, status: 404, error: 'sign in on the hub' };
    let started = performance.now();
    try {
      // The wait for a new look at the files is left out of the fixed time (it is over before the name is looked up): counted
      // in, one hang of the disk would hold the next 32 sign-ins as long.
      const { result, hashed } = await this.loginUnpadded(req, username, password, (ms) => (started += ms));
      if (hashed) this.loginTimer.observe(performance.now() - started, result.ok || result.status === 202);
      return result;
    } finally {
      await this.loginTimer.pad(started);
    }
  }

  private async loginUnpadded(req: http.IncomingMessage, username: string, password: string, waited: (ms: number) => void): Promise<{ result: LoginResult; hashed: boolean }> {
    const ip = this.clientIp(req);
    const addr = addressKey(ip);
    const pair = pairKey(addr, username);
    const browser = this.knownBrowser(req, username);
    const backstop = browser ? browserKey(browser) : username;
    // The address first: one address or /64 trying many names is stopped here, before any name's record is touched.
    const throttled = () => this.addressThrottled(ip) || pairRefused(this.pairFailures.state(pair)) || userWaitMs(this.userFailures.state(backstop), this.now()) > 0;
    if (throttled()) return { result: THROTTLED, hashed: false };
    if (this.loginQueue.full(!!browser, addr)) return { result: BUSY, hashed: false };
    const t0 = performance.now();
    const checked = await this.loginQueue.run(async () => {
      // A login, password or device fffctl changed a moment ago counts at once.
      await fileStamps.fresh();
      waited(performance.now() - t0);
      // Asked again at its turn, then counted as a failure before the hash; a success takes it back. So a burst of guesses
      // is stopped at the limit, and right passwords that wait together do not count against each other.
      if (throttled()) return undefined;
      this.addressFailures.fail(addr);
      this.pairFailures.fail(pair);
      this.userFailures.fail(backstop);
      const user = this.users().find((u) => u.username === username);
      // Before the dummy hash is ready, wait for it: a made-up hash would answer faster (or throw).
      return { user, valid: await verifyPassword(password, user?.hash ?? (await this.dummyHash)) };
    }, !!browser, addr);
    if (!checked) return { result: THROTTLED, hashed: false };
    const { user, valid } = checked;
    if (!user || !valid) {
      console.warn(`login failed for ${quoteForLog(username)} from ${quoteForLog(ip)}`);
      return { result: { ok: false, status: 401, error: 'Wrong username or password.' }, hashed: true };
    }
    this.addressFailures.clear(addr);
    this.pairFailures.clear(pair);
    this.userFailures.clear(backstop);
    return { result: this.loginOk(req, user, ip), hashed: true };
  }

  /** The SHA-256 of `req`'s browser when it signed in as `username` before, or an owner approved it for them (w10947). */
  private knownBrowser(req: http.IncomingMessage, username: string): string | undefined {
    try {
      const { device, isNew } = this.browser(req, username);
      const key = sha(device);
      return !isNew && (this.browsers.has(username, key) || this.devices.find(username, key)?.status === 'approved') ? key : undefined;
    } catch (e) {
      console.warn(`signed-in browsers could not be read; none is known: ${(e as Error)?.message ?? String(e)}`);
      return undefined;
    }
  }

  /**
   * The browser making `req`, for a login as `username`: its id, a new one when it has none, and the cookie to send when it
   * lacks today's. Over HTTPS an id under the name from before w10947 may be planted, so it is taken over only when an owner
   * decided on it for this very login: an approved browser stays approved, and a refused one refused.
   */
  private browser(req: http.IncomingMessage, username: string): { device: string; isNew: boolean; setDevice?: string } {
    const https = this.isHttps(req);
    const given = deviceId(req, https);
    if (given) return { device: given, isNew: false };
    const old = https ? plainCookie(req, DEVICE_COOKIE) : undefined;
    const status = old && this.devices.find(username, sha(old))?.status;
    const device = old && (status === 'approved' || status === 'denied') ? old : newDeviceId();
    return { device, isNew: device !== old, setDevice: deviceCookie(device, https) };
  }

  private loginOk(req: http.IncomingMessage, user: UserRecord, ip: string): LoginResult {
    const username = user.username;
    if (this.needsApproval(user)) {
      const { device: dev, setDevice } = this.browser(req, username);
      const known = this.devices.find(username, sha(dev));
      if (known?.status !== 'approved') {
        if (known?.status === 'denied') {
          console.warn(`login for "${username}" from ${quoteForLog(ip)}: device ${known.id} was refused`);
          return { ok: false, status: 403, error: 'An owner refused this device. Ask them to approve it in FF Factory.' };
        }
        const d = this.devices.upsert(username, sha(dev), req, ip, 'pending');
        console.log(`login for "${username}" from ${quoteForLog(ip)} waits for an owner to approve device ${d.id} (${d.label})`);
        if (!known) this.onDevicePending?.(this.view(d));
        return { ok: false, status: 202, pending: true, error: 'This device is new: an owner must approve it in FF Factory. This page signs you in once they do.', ...(setDevice ? { deviceCookie: setDevice } : {}) };
      }
      this.devices.upsert(username, sha(dev), req, ip, 'approved');
      console.log(`login ok for "${username}" from ${quoteForLog(ip)} on approved device ${known.id}`);
      return { ok: true, cookie: this.newSession(req, username, sha(dev)), ...(setDevice ? { deviceCookie: setDevice } : {}) };
    }
    if (this.accountRole(user) === 'owner') {
      // w5524/w7465: owner device approval. A setting that cannot be read is the default ("advisory"), and a tailnet test
      // that throws is "not the tailnet". An error in the check itself: in "advisory" (and over the tailnet in any mode)
      // the login goes on as with the setting off; in "enforce" from outside the tailnet it is refused, since letting in
      // on an error would let a password alone through (docs/identity.md "Owner device approval", the way back in).
      const mode = this.ownerMode();
      const tailnet = this.isTailnet(req);
      let seen: OwnerDeviceSeen | LoginResult | undefined;
      try {
        seen = this.ownerDevice(req, username, ip, mode, tailnet);
      } catch (e) {
        const why = (e as Error)?.message ?? String(e);
        if (mode === 'enforce' && !tailnet) {
          console.warn(`owner device check for "${username}" from ${quoteForLog(ip)} failed; refused (ownerDeviceApproval enforce): ${why}`);
          return { ok: false, status: 503, error: 'The new-device check failed. Sign in over the tailnet, or have the operator set ownerDeviceApproval to "advisory".' };
        }
        console.warn(`owner device check for "${username}" from ${quoteForLog(ip)} failed; let in: ${why}`);
      }
      if (seen && 'ok' in seen) return seen;
      if (seen) return { ok: true, cookie: this.newSession(req, username, sha(seen.device)), ...(seen.deviceCookie ? { deviceCookie: seen.deviceCookie } : {}) };
    }
    console.log(`login ok for "${username}" from ${quoteForLog(ip)}`);
    const { device, setDevice } = this.browser(req, username);
    return { ok: true, cookie: this.newSession(req, username, sha(device)), ...(setDevice ? { deviceCookie: setDevice } : {}) };
  }

  /** ownerDeviceApproval now: "off" and "enforce" as set; anything else, or a setting that throws, is the default "advisory". */
  private ownerMode(): OwnerDeviceApproval {
    try {
      const m = this.ownerDeviceApproval();
      return m === 'off' || m === 'enforce' ? m : 'advisory';
    } catch (e) {
      console.warn(`ownerDeviceApproval could not be read; advisory: ${(e as Error)?.message ?? String(e)}`);
      return 'advisory';
    }
  }

  private isTailnet(req: http.IncomingMessage): boolean {
    try {
      return this.onTailnet(req);
    } catch (e) {
      console.warn(`tailnet test failed; not the tailnet: ${(e as Error)?.message ?? String(e)}`);
      return false;
    }
  }

  /**
   * Owner device approval (w5524, w7465) for an owner's right password: the browser to bind the session to, a held (202)
   * or refused (403) answer under "enforce", or undefined when ownerDeviceApproval is off. An approved browser is seen
   * again; over the tailnet the browser is approved by the login ("tailnet login") and never held, in any mode, so there is
   * always a way in. Any other browser gets a pending request for the owners and a device log line: under "advisory" it
   * is let in (would need approval, or would be refused for a browser an owner denied); under "enforce" it waits for an
   * owner to approve it from a browser already approved, or is refused when an owner denied it.
   */
  private ownerDevice(req: http.IncomingMessage, username: string, ip: string, mode: OwnerDeviceApproval, tailnet: boolean): OwnerDeviceSeen | LoginResult | undefined {
    if (mode === 'off') return undefined;
    const { device, setDevice } = this.browser(req, username);
    const seen: OwnerDeviceSeen = { device, ...(setDevice ? { deviceCookie: setDevice } : {}) };
    const known = this.devices.find(username, sha(device));
    if (known?.status === 'approved' || tailnet) {
      const d = this.devices.upsert(username, sha(device), req, ip, 'approved', 'tailnet login');
      console.log(`login ok for owner "${username}" from ${quoteForLog(ip)} on ${known?.status === 'approved' ? 'approved' : 'tailnet-approved'} device ${d.id}`);
      return seen;
    }
    const refused = known?.status === 'denied';
    const d = this.devices.upsert(username, sha(device), req, ip, 'pending', undefined, mode === 'advisory');
    const line = { username, device: d.id, label: d.label, ip, userAgent: d.userAgent, mode };
    if (mode === 'advisory') {
      this.deviceLog.add({ ...line, outcome: refused ? 'would-be-refused' : 'would-need-approval' });
      console.warn(`owner login for "${username}" from ${quoteForLog(ip)} would need approval: device ${d.id} (${d.label}) ${refused ? 'was refused' : 'is not approved'}; let in (ownerDeviceApproval advisory)`);
      return seen;
    }
    if (refused) {
      this.deviceLog.add({ ...line, outcome: 'refused' });
      console.warn(`owner login for "${username}" from ${quoteForLog(ip)}: device ${d.id} was refused (ownerDeviceApproval enforce)`);
      return { ok: false, status: 403, error: 'An owner refused this device. Ask an owner to approve it in FF Factory, or sign in over the tailnet.' };
    }
    this.deviceLog.add({ ...line, outcome: 'held' });
    console.warn(`owner login for "${username}" from ${quoteForLog(ip)} waits for an owner to approve device ${d.id} (${d.label}) (ownerDeviceApproval enforce)`);
    if (!known) {
      // A notification that fails leaves the login held, never an error: the request shows in the owners' bar anyway.
      try {
        this.onDevicePending?.(this.view(d));
      } catch (e) {
        console.warn(`new-device notice for "${username}" failed: ${(e as Error)?.message ?? String(e)}`);
      }
    }
    return { ok: false, status: 202, pending: true, error: 'This device is new: an owner must approve it in FF Factory from a device already approved, or sign in once over the tailnet. This page signs you in once they do.', ...(setDevice ? { deviceCookie: setDevice } : {}) };
  }

  /**
   * Under ownerDeviceApproval "enforce" (w7465), whether this request may approve, deny or revoke a device: only from a
   * browser already approved for its login, or over the tailnet, so a browser signed in with the password alone (in
   * advisory, before enforce was turned on) cannot approve itself. Undefined when it may, else why not. Off and advisory:
   * any owner session, as before.
   */
  deviceDecisionRefusal(req: http.IncomingMessage): string | undefined {
    if (this.ownerMode() !== 'enforce' || this.isTailnet(req)) return undefined;
    // w8928: the owner's own orchestrator, in a turn the owner started (portal_action holds device decisions to that).
    // Under enforce the owner reaches their orchestrator only from an approved browser or the tailnet, so their message is
    // the approved channel.
    if (this.acting.has(req)) return undefined;
    const username = this.user(req);
    const dev = deviceId(req, this.isHttps(req));
    try {
      if (username && dev && this.devices.find(username, sha(dev))?.status === 'approved') return undefined;
    } catch (e) {
      console.warn(`device decision check for "${username}" failed; refused: ${(e as Error)?.message ?? String(e)}`);
    }
    return 'With ownerDeviceApproval "enforce", devices are approved, denied or revoked from a browser already approved, or over the tailnet.';
  }

  /**
   * The whole of POST /api/devices/:id/(approve|deny|revoke) (index.ts, DEVICE_DECISION_PATH) but its HTTP framing, here
   * so a test runs the route itself (w7474): an owner's session only; under enforce only a browser already approved, or
   * the tailnet (deviceDecisionRefusal); an unknown device is 404.
   */
  deviceDecisionRoute(req: http.IncomingMessage, id: string, action: 'approve' | 'deny' | 'revoke'): { status: 200; device: DeviceView } | { status: 403 | 404; error: string } {
    // w8944: the hub's portal owners (a cell's own owners) decide devices.
    const by = this.user(req);
    if (!by || !this.managesHere(by)) return { status: 403, error: 'only an owner approves devices' };
    const me = { userId: by };
    const refused = this.deviceDecisionRefusal(req);
    if (refused) return { status: 403, error: refused };
    // w8913 (review F4): an owner decides only their own project's people's browsers; the admin decides every login's.
    const target = this.devices.byId(id);
    if (target && !this.decidesDevicesOf(me.userId, target.username)) return { status: 404, error: `no device ${id}` };
    try {
      return { status: 200, device: this.decideDevice(id, action, me.userId) };
    } catch (e) {
      return { status: 404, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** The logins owner device approval held, refused, or (advisory) would have, newest first (the owners' Devices list). */
  deviceLogList(): DeviceLogEntry[] {
    return this.deviceLog.list().reverse();
  }

  /** The device record id of the browser making `req` for its login, if it has one (the Devices list marks "this device"). */
  currentDevice(req: http.IncomingMessage): string | undefined {
    const username = this.user(req);
    const dev = deviceId(req, this.isHttps(req));
    return username && dev ? this.devices.find(username, sha(dev))?.id : undefined;
  }

  /** Whether `user`'s logins need an owner's approval for each new browser: config deviceApproval "members", and a member. */
  private needsApproval(user: UserRecord) {
    return this.deviceApproval() === 'members' && this.accountRole(user) === 'member';
  }

  private view({ sha256: _, ...v }: DeviceRecord): DeviceView {
    return v;
  }

  /** Every device request and approval, for the owners' page (no cookie hashes). */
  deviceList(): DeviceView[] {
    return this.devices.list();
  }

  /** An owner approves, denies or revokes a device; denying or revoking ends that browser's sessions of that login. */
  decideDevice(id: string, action: 'approve' | 'deny' | 'revoke', by: string): DeviceView {
    const d = this.devices.decide(id, action, by);
    if (action !== 'approve') {
      this.browsers.forget(d.username, d.sha256);
      let n = 0;
      for (const [k, s] of this.sessions) if (s.username === d.username && s.device === d.sha256 && this.dropSession(k)) n++;
      if (n) this.persistSessions();
    }
    console.log(`device ${d.id} of "${d.username}" (${d.label}): ${action} by ${by}`);
    return this.view(d);
  }

  /**
   * Under ownerDeviceApproval "enforce" (w7474): end every owner session that was not opened over the tailnet and whose
   * browser is not approved for its login (sessions opened under advisory or off from an unknown browser, and those with
   * no device binding), so turning enforce on leaves no session enforce would not have let in. Off and advisory: nothing.
   * Called when the setting changes to "enforce" (set_app_config) and at the portal's start. Logs and answers the count
   * only, never an id or a cookie. A session opened before w7474 carries no tailnet mark: it stays only if its browser
   * is approved (a tailnet login approves its browser in advisory and enforce). A member made an owner later (the user
   * CLI) is held to the same rule at each session's next use (user(), w7486).
   */
  endUnapprovedOwnerSessions(why: string): number {
    if (this.ownerMode() !== 'enforce') return 0;
    const now = Date.now();
    let n = 0;
    for (const [k, s] of this.sessions) {
      if (s.expires <= now || s.tailnet) continue;
      const acct = this.users().find((u) => u.username === s.username);
      if (!acct || this.accountRole(acct) !== 'owner') continue;
      let approved = false;
      try {
        approved = this.ownerSessionApproved(s);
      } catch (e) {
        console.warn(`owner session check failed; ended (ownerDeviceApproval enforce): ${(e as Error)?.message ?? String(e)}`);
      }
      if (!approved && this.dropSession(k)) n++;
    }
    if (n) this.persistSessions();
    console.log(`ownerDeviceApproval enforce (${why}): ended ${n} owner session(s) not opened over the tailnet on a browser not approved (w7474)`);
    return n;
  }

  private newSession(req: http.IncomingMessage, username: string, device?: string): string {
    const id = randomBytes(32).toString('hex');
    this.sessions.set(sha(id), { username, expires: Date.now() + SESSION_TTL_MS, ...(device ? { device } : {}), ...(this.isTailnet(req) ? { tailnet: true as const } : {}) });
    this.persistSessions();
    if (device) {
      try {
        this.browsers.add(username, device);
      } catch (e) {
        console.warn(`the browser "${username}" signed in from was not kept: ${(e as Error)?.message ?? String(e)}`);
      }
    }
    return cookieLine(COOKIE, id, this.isHttps(req), SESSION_TTL_MS / 1000);
  }

  private links(now = Date.now()): LinkRecord[] {
    return (readJsonCached<LinkRecord[]>(this.linksFile, { check: checkArray }) ?? []).filter((l) => l.expires > now);
  }

  /**
   * A one-time link token that lets whoever holds it set `username`'s password (w3714: a person who never had the
   * password picks their own, and no password passes through a chat). Replaces any earlier link of that login.
   */
  mintPasswordLink(username: string, ttlMs = LINK_TTL_MS): { token: string; expires: number } {
    if (!this.latest().users().some((u) => u.username === username)) throw new Error(`no login "${username}"`);
    const token = randomBytes(32).toString('base64url');
    const expires = Date.now() + ttlMs;
    writeJsonDurable(this.linksFile, [...this.links().filter((l) => l.username !== username), { sha256: sha(token), username, expires }]);
    fs.rmSync(this.linkFile(username), { force: true }); // sync-ok: one step with the link's record, or a link made meanwhile would lose its file
    return { token, expires };
  }

  private linkFile(username: string) {
    return path.join(this.dataDir, `password-link-${username}.txt`);
  }

  /**
   * A one-time link for `username` kept only in a file on the portal, which Settings > Projects & People shows the admin
   * (w10947): for whoever makes a link where its output is kept (a CLI, an orchestrator), so the link is in no transcript.
   */
  keepPasswordLink(username: string, publicUrl: string, ttlMs?: number): { file: string; expires: number; last4: string } {
    const { token, expires } = this.mintPasswordLink(username, ttlMs);
    const file = this.linkFile(username);
    fs.writeFileSync(file, `${this.linkUrl(publicUrl, token)}\n`, { mode: 0o600, flag: 'wx' }); // sync-ok: one step with minting the link; one short line, when a person asks for a link
    return { file, expires, last4: token.slice(-4) };
  }

  /**
   * A new link for who asked: the admin's own page gets it. An orchestrator acting for them does not (w10947): its answer
   * stays in a transcript, so the link waits on the portal for the admin to open on that page.
   */
  passwordLinkAnswer(req: http.IncomingMessage, username: string, publicUrl: string): { link: string; expires: number } | { kept: true; expires: number; note: string } {
    if (this.isActing(req)) {
      const { expires } = this.keepPasswordLink(username, publicUrl);
      return { kept: true, expires, note: `the link is not shown here: the admin opens Settings > Projects & People, ${username}, "Show the waiting link", and sends it on` };
    }
    const { token, expires } = this.mintPasswordLink(username);
    return { link: this.linkUrl(publicUrl, token), expires };
  }

  private linkUrl(publicUrl: string, token: string) {
    return `${publicUrl.replace(/\/+$/, '')}/set-password#t=${token}`;
  }

  /** The kept link of a login that still opens. A file whose link was used, replaced or has run out is removed. */
  keptPasswordLink(username: string): { link: string; expires: number } | undefined {
    if (!this.users().some((u) => u.username === username)) return undefined;
    const file = this.linkFile(username);
    let link: string;
    try {
      link = fs.readFileSync(file, 'utf8').trim(); // sync-ok: read, checked and removed as one step; one short line, on the admin's people page only
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    const token = /#t=([\w-]+)$/.exec(link)?.[1];
    const live = token && this.latest().links().find((l) => l.username === username && l.sha256 === sha(token));
    if (live) return { link, expires: live.expires };
    fs.rmSync(file, { force: true }); // sync-ok: one step with the link's record, or a link made meanwhile would lose its file
    return undefined;
  }

  /** Which logins have a kept link that still opens, and until when: never the link. */
  keptPasswordLinks(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const { username } of this.links()) {
      const kept = this.keptPasswordLink(username);
      if (kept) out[username] = kept.expires;
    }
    return out;
  }

  /** Set the password a link names, once, and log that browser in (every other session of the login ends). */
  async usePasswordLink(req: http.IncomingMessage, token: string, password: string): Promise<{ ok: true; username: string; cookie: string; deviceCookie?: string } | { ok: false; status: number; error: string }> {
    const ip = this.clientIp(req);
    if (this.addressThrottled(ip)) return THROTTLED;
    // As at a sign-in: they queue, and each counts as a failure up front, which a link that is right takes back.
    if (this.linkQueue.full()) return BUSY;
    this.addressFailures.fail(addressKey(ip));
    await this.linkQueue.run(() => fileStamps.fresh()); // the link may be a moment old
    const right = (l: LinkRecord) => l.sha256 === sha(token);
    // Only a right link is looked at once more here, before the write below.
    const all = this.links().some(right) ? this.latest().links() : [];
    const hit = all.find(right);
    if (!hit) {
      console.warn(`set-password link refused from ${quoteForLog(ip)}`);
      return { ok: false, status: 401, error: 'This link is used, expired or mistyped. Ask for a new one.' };
    }
    if (password.length < 12) return { ok: false, status: 400, error: 'The password must be at least 12 characters.' };
    this.addressFailures.clear(addressKey(ip));
    writeJsonDurable(this.linksFile, all.filter((l) => l !== hit));
    fs.rmSync(this.linkFile(hit.username), { force: true }); // sync-ok: one step with the link's record, or a link made meanwhile would lose its file
    await this.setUser(hit.username, password);
    // The owner minted the link for this person: the browser that redeems it is approved for them (device approval).
    const { device: dev, setDevice } = this.browser(req, hit.username);
    const d = this.devices.upsert(hit.username, sha(dev), req, ip, 'approved', 'set-password link');
    console.log(`password set by link for "${hit.username}" from ${ip}; device ${d.id} (${d.label}) approved by the link`);
    return { ok: true, username: hit.username, cookie: this.newSession(req, hit.username, sha(dev)), ...(setDevice ? { deviceCookie: setDevice } : {}) };
  }

  /** End the browser's session, and the one from before w10947 it may still hold under the plain name; the cookies to send. */
  logout(req: http.IncomingMessage): string[] {
    const https = this.isHttps(req);
    const ids = [this.sessionId(req), plainCookie(req, COOKIE)];
    if (ids.filter((id) => id && this.dropSession(sha(id))).length) this.persistSessions();
    return [cookieLine(COOKIE, '', https, 0), ...(https ? [cookieLine(COOKIE, '', false, 0)] : [])];
  }

  /**
   * w8913 (S2a review L4): whether the session kept by `key` (sessionKey) still lets its login in: it is there, it has
   * not expired, and its login still exists. The hub's sweep closes a cell socket whose session fails this.
   */
  sessionLive(key: string): boolean {
    const s = this.sessions.get(key);
    return !!s && s.expires >= Date.now() && this.users().some((u) => u.username === s.username);
  }

  /** The key a request's session is kept by (sessions' SHA-256 of the cookie), for onSessionEnded; never log it. */
  sessionKey(req: http.IncomingMessage): string | undefined {
    const id = this.sessionId(req);
    return id ? sha(id) : undefined;
  }

  /** End one session and tell onSessionEnded; the caller persists. A hook that throws is logged and ignored. */
  private dropSession(key: string): boolean {
    if (!this.sessions.delete(key)) return false;
    try {
      this.onSessionEnded?.(key);
    } catch (e) {
      console.warn(`onSessionEnded failed: ${(e as Error)?.message ?? String(e)}`);
    }
    return true;
  }

  private sessionId(req: http.IncomingMessage) {
    return readCookie(req, COOKIE, this.isHttps(req));
  }

  /** w8928: `req` (built in this process by portal_action) is signed in as `username`, their own orchestrator acting. */
  actAs(req: http.IncomingMessage, username: string): void {
    this.acting.set(req, username);
  }

  /** Whether `req` is portal_action's, a person's orchestrator acting for them, not their own page (w11462). */
  isActing(req: http.IncomingMessage): boolean {
    return this.acting.has(req);
  }

  /** w10946: why this request may not take a decision only an owner's own click takes: not an owner, or an orchestrator acting for one. */
  ownClickRefusal(req: http.IncomingMessage): string | undefined {
    if (this.acting.has(req)) return 'an owner decides this with their own click in FF Factory, never an agent for them';
    return this.managesHere(this.user(req)) ? undefined : 'only an owner decides this';
  }

  /** The logged-in username, or undefined; a session whose login no longer exists ends here (w5533). */
  user(req: http.IncomingMessage): string | undefined {
    const acting = this.acting.get(req);
    if (acting !== undefined) return this.users().some((u) => u.username === acting) ? acting : undefined;
    // w8913 cell mode: the person the hub signed for, while they are in the people list the hub wrote; no cookie counts.
    if (this.signedUser) {
      const signed = this.signedUser(req);
      return signed && this.users().some((u) => u.username === signed) ? signed : undefined;
    }
    const id = this.sessionId(req);
    if (!id) return undefined;
    const key = sha(id);
    const s = this.sessions.get(key);
    if (!s) return undefined;
    if (s.expires < Date.now()) {
      this.dropSession(key);
      this.persistSessions();
      return undefined;
    }
    // w8913: the login itself, not its access to this project: a login without a grant here keeps its session (the
    // routes it may still use, /api/me and /api/projects, and the projects it holds); the hub's gate refuses the rest.
    const info = this.users().find((u) => u.username === s.username);
    if (!info) {
      console.warn(`session of "${s.username}" ended: that login no longer exists`);
      this.dropSession(key);
      this.persistSessions();
      return undefined;
    }
    // w7486: under enforce, an owner's session must be one enforce would have let in: opened over the tailnet, or on a
    // browser approved for the login. The start and set_app_config sweeps catch the owners of that moment; this catches a
    // member made an owner since (the user CLI writes users.json from a process of its own, read here live). Off and
    // advisory: nothing. A failed check refuses this request and keeps the session; the log has no name, id or cookie.
    if (this.accountRole(info) === 'owner' && !s.tailnet && this.ownerMode() === 'enforce') {
      let approved: boolean;
      try {
        approved = this.ownerSessionApproved(s);
      } catch (e) {
        console.warn(`owner session check failed; request refused, session kept (ownerDeviceApproval enforce): ${(e as Error)?.message ?? String(e)}`);
        return undefined;
      }
      if (!approved) {
        this.dropSession(key);
        this.persistSessions();
        console.log('ownerDeviceApproval enforce: ended an owner session at its use: not opened over the tailnet, on a browser not approved (w7486)');
        return undefined;
      }
    }
    return s.username;
  }

  /** Whether a session's browser is approved for its login (owner device approval); throws when the store can't be read. */
  private ownerSessionApproved(s: SessionRecord): boolean {
    return !!s.device && this.devices.findForSession(s.username, s.device)?.status === 'approved';
  }

  private persistSessions() {
    writeJsonDurable(this.sessionsFile, Object.fromEntries(this.sessions));
  }
}
