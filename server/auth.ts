import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { UserInfo, UserRole } from '../shared/types.ts';
import { checkArray, checkObject, isObject, readJsonDurable, writeJsonDurable, type Check } from './durable.ts';
import { clientAddress } from './clientAddress.ts';
import { FailureTable, LoginTimer, SWEEP_MS, addressKey, addressRefused, quoteForLog, userWaitMs } from './loginThrottle.ts';
import { DeviceLog, Devices, deviceCookie, deviceId, newDeviceId, type DeviceApproval, type DeviceLogEntry, type DeviceRecord, type DeviceView, type OwnerDeviceApproval } from './devices.ts';

/**
 * Username/password login. This page can drive agents that run shell commands on the host, so it
 * is treated as a shell login:
 *   - passwords are stored as scrypt hashes (data/users.json), never in config;
 *   - sessions are random 256-bit ids; only their SHA-256 is kept server-side
 *     (data/auth-sessions.json), so reading that file does not yield a usable cookie; 30-day expiry,
 *     revocable by deleting the file or logging out;
 *   - cookies are HttpOnly + SameSite=Strict (+ Secure behind HTTPS);
 *   - failed logins are rate limited per attempted username (a backoff that doubles, at most a minute) and per
 *     client address (IPv4 per address, IPv6 per /64), never globally (w5521): server/loginThrottle.ts. An attempt is
 *     counted BEFORE the slow hash (so a burst of parallel guesses cannot all slip in), at most two password hashes
 *     run at once, the failure tables are capped and swept, and every login answer is held to one measured time.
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
  /** Absent in files written before roles: those logins were all the owner's, so they read as owner. */
  role?: UserRole;
}

export interface UserProfile {
  displayName?: string;
  role?: UserRole;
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

/** users.json: a list of logins, each with a name and a password hash. */
const checkUsers: Check = (v) => (Array.isArray(v) && v.every((u) => isObject(u) && typeof u.username === 'string' && typeof u.hash === 'string') ? undefined : 'not a list of logins');

type LinkRecord = { sha256: string; username: string; expires: number };

type ApiKeyRecord = { name: string; sha256: string; createdAt: string; user?: string; scope?: ApiKeyScope };

/** The one answer to a throttled login, whichever limit (the address's or the name's) it hit. */
const THROTTLED = { ok: false, status: 429, error: 'Too many failed attempts. Try again later.' } as const;

export class Auth {
  private readonly usersFile: string;
  private readonly sessionsFile: string;
  private readonly linksFile: string;
  private sessions = new Map<string, SessionRecord>();
  /** Failed logins per client address key (addressKey) and per attempted username (w5521). */
  private readonly addressFailures: FailureTable;
  private readonly userFailures: FailureTable;
  /** The fixed login time. */
  readonly loginTimer = new LoginTimer();
  private readonly now: () => number;
  private readonly keyFailures = new Map<string, number[]>();
  private hashing = 0;
  /** A hash to verify against when the username does not exist, so timing does not reveal valid names. */
  private readonly dummyHash: Promise<string>;
  private readonly trustProxyOpt: boolean | (() => boolean);
  private readonly deviceApproval: () => DeviceApproval;
  readonly devices: Devices;
  readonly deviceLog: DeviceLog;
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
  constructor(dataDir: string, opts: { trustProxy: boolean | (() => boolean); deviceApproval?: () => DeviceApproval; ownerDeviceApproval?: () => OwnerDeviceApproval; onTailnet?: (req: http.IncomingMessage) => boolean; now?: () => number }) {
    this.usersFile = path.join(dataDir, 'users.json');
    this.sessionsFile = path.join(dataDir, 'auth-sessions.json');
    this.linksFile = path.join(dataDir, 'password-links.json');
    this.trustProxyOpt = opts.trustProxy;
    this.deviceApproval = opts.deviceApproval ?? (() => 'off');
    this.devices = new Devices(dataDir);
    this.deviceLog = new DeviceLog(dataDir);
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
    this.userFailures = new FailureTable({ now: this.now });
    // Expired failures go, so the tables stay small; unref so the timer never holds the process (or a test) open.
    setInterval(() => this.sweepFailures(), SWEEP_MS).unref();
  }

  /** Drop expired login and API-key failures; returns how many entries went (w5521). */
  sweepFailures(): number {
    const now = this.now();
    let n = this.addressFailures.sweep() + this.userFailures.sweep();
    for (const [ip, ts] of this.keyFailures) {
      const live = ts.filter((t) => now - t < 15 * 60_000);
      if (live.length) this.keyFailures.set(ip, live);
      else if (this.keyFailures.delete(ip)) n++;
    }
    return n;
  }

  /** How many entries the failure tables hold now, for tests and the sweep. */
  failureCounts() {
    return { addresses: this.addressFailures.size, users: this.userFailures.size, keys: this.keyFailures.size };
  }

  users(): UserRecord[] {
    return readJsonDurable<UserRecord[]>(this.usersFile, { check: checkUsers }) ?? [];
  }

  hasUsers() {
    return this.users().length > 0;
  }

  /** Every login as the rest of the app sees it (no hashes): user id = username, display name, role. */
  userInfos(): UserInfo[] {
    return this.users().map((u) => ({ userId: u.username, displayName: u.displayName || u.username, role: u.role ?? 'owner' }));
  }

  userInfo(username: string | undefined): UserInfo | undefined {
    return username ? this.userInfos().find((u) => u.userId === username) : undefined;
  }

  /**
   * Create a login or change its password. `profile` sets its display name and role; without it an existing
   * login keeps its own, and a new one is the owner when it is the first login, a member otherwise.
   */
  async setUser(username: string, password: string, profile: UserProfile = {}) {
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username)) throw new Error('username: 2-32 letters, digits, . _ -');
    if (password.length < 12) throw new Error('password must be at least 12 characters');
    const all = this.users();
    const old = all.find((u) => u.username === username);
    const rec: UserRecord = { ...old, username, hash: await hashPassword(password), ...checkProfile(profile) };
    rec.role ??= old ? 'owner' : all.length ? 'member' : 'owner';
    this.writeUsers([...all.filter((u) => u.username !== username), rec]);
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
    const all = this.users();
    const old = all.find((u) => u.username === username);
    if (!old) throw new Error(`no login "${username}"`);
    const p = checkProfile(profile);
    this.writeUsers(all.map((u) => (u === old ? { ...u, ...p } : u)));
  }

  /**
   * Remove a login with its API keys and its sessions (w1864; the rest of what a login leaves, its pool entry and its
   * orchestrator, is server/userDelete.ts's). Refused for a missing login and for the last owner. Returns the names of the
   * keys it removed (never a key: only their hashes are kept) and how many sessions it ended.
   */
  deleteUser(username: string): { keys: string[]; sessions: number; devices: number } {
    const all = this.users();
    const old = all.find((u) => u.username === username);
    if (!old) throw new Error(`no login "${username}"`);
    if ((old.role ?? 'owner') === 'owner' && all.filter((u) => (u.role ?? 'owner') === 'owner').length < 2) throw new Error(`"${username}" is the last owner login: make another login an owner first`);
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
    return { keys: theirs, sessions, devices };
  }

  private writeUsers(users: UserRecord[]) {
    writeJsonDurable(this.usersFile, users, { indent: 2 });
  }

  // ---- API keys, for machine clients such as a remote Claude Code's MCP connection ----

  private get keysFile() {
    return path.join(path.dirname(this.usersFile), 'api-keys.json');
  }

  private keys(): ApiKeyRecord[] {
    return readJsonDurable<ApiKeyRecord[]>(this.keysFile, { check: checkArray }) ?? [];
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
    const keys = this.keys().filter((k) => k.name !== name);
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
    const keys = this.keys();
    writeJsonDurable(this.keysFile, keys.filter((k) => k.name !== name), { indent: 2 });
    return keys.some((k) => k.name === name);
  }

  /**
   * The key's name (and the login it acts for) for a valid "Authorization: Bearer ffsb_…" header. After 10 bad
   * keys from an address in 15 minutes it is answered 429, and refusals then are not counted. A good key always
   * gets in and clears the address (one bad client must not lock out every key behind the same address): keys
   * are 256 random bits checked with one SHA-256, so the throttle is not what stops guessing.
   */
  bearer(req: http.IncomingMessage): { ok: true; name: string; user?: string; scope?: ApiKeyScope } | { ok: false; status: number } {
    const ip = this.clientIp(req);
    const now = Date.now();
    const recent = (this.keyFailures.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    const m = /^Bearer\s+(ffsb_[A-Za-z0-9_-]{20,})$/.exec(String(req.headers.authorization ?? ''));
    const digest = m ? createHash('sha256').update(m[1]).digest() : undefined;
    const hit = digest && this.keys().find((k) => timingSafeEqual(Buffer.from(k.sha256, 'hex'), digest));
    if (hit) {
      this.keyFailures.delete(ip);
      // w5533: a key bound to a login that no longer exists (users.json edited or restored) is refused, never read as
      // the owner's. It is not counted as a bad key: it is a real one, and its holder learns why from the log.
      if (hit.user !== undefined && !this.userInfo(hit.user)) {
        console.warn(`API key "${hit.name}" from ${ip} refused: its login "${hit.user}" no longer exists`);
        return { ok: false, status: 401 };
      }
      return { ok: true, name: hit.name, ...(hit.user ? { user: hit.user } : {}), ...(hit.scope ? { scope: hit.scope } : {}) };
    }
    const locked = recent.length >= 10;
    if (!locked) recent.push(now);
    this.keyFailures.set(ip, recent);
    if (locked) return { ok: false, status: 429 };
    console.warn(`bad API key from ${ip}`);
    return { ok: false, status: 401 };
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
    const started = performance.now();
    try {
      const { result, hashed } = await this.loginUnpadded(req, username, password);
      if (hashed) this.loginTimer.observe(performance.now() - started, result.ok || result.status === 202);
      return result;
    } finally {
      await this.loginTimer.pad(started);
    }
  }

  private async loginUnpadded(req: http.IncomingMessage, username: string, password: string): Promise<{ result: LoginResult; hashed: boolean }> {
    const ip = this.clientIp(req);
    const addr = addressKey(ip);
    // The address first: one address or /64 trying many names is stopped here, before any name's record is touched.
    if (this.addressThrottled(ip) || userWaitMs(this.userFailures.state(username), this.now()) > 0) return { result: THROTTLED, hashed: false };
    if (this.hashing >= 2) return { result: { ok: false, status: 429, error: 'Busy, try again in a moment.' }, hashed: false };
    // Count the attempt as a failure up front, for the address and the name; a success takes it back.
    this.addressFailures.fail(addr);
    this.userFailures.fail(username);
    const user = this.users().find((u) => u.username === username);
    this.hashing++;
    let valid = false;
    try {
      // Before the dummy hash is ready, wait for it: a made-up hash would answer faster (or throw).
      valid = await verifyPassword(password, user?.hash ?? (await this.dummyHash));
    } finally {
      this.hashing--;
    }
    if (!user || !valid) {
      console.warn(`login failed for ${quoteForLog(username)} from ${quoteForLog(ip)}`);
      return { result: { ok: false, status: 401, error: 'Wrong username or password.' }, hashed: true };
    }
    this.addressFailures.clear(addr);
    this.userFailures.clear(username);
    return { result: this.loginOk(req, user, ip), hashed: true };
  }

  private loginOk(req: http.IncomingMessage, user: UserRecord, ip: string): LoginResult {
    const username = user.username;
    if (this.needsApproval(user)) {
      const given = deviceId(req);
      const dev = given ?? newDeviceId();
      const setDevice = given ? undefined : deviceCookie(dev, this.isHttps(req));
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
      return { ok: true, cookie: this.newSession(req, username, sha(dev)) };
    }
    if ((user.role ?? 'owner') === 'owner') {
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
    const dev = deviceId(req);
    return { ok: true, cookie: this.newSession(req, username, dev && sha(dev)) };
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
    const given = deviceId(req);
    const device = given ?? newDeviceId();
    const setDevice = given ? undefined : deviceCookie(device, this.isHttps(req));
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
    const username = this.user(req);
    const dev = deviceId(req);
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
    const me = this.userInfo(this.user(req));
    if (me?.role !== 'owner') return { status: 403, error: 'only an owner approves devices' };
    const refused = this.deviceDecisionRefusal(req);
    if (refused) return { status: 403, error: refused };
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
    const dev = deviceId(req);
    return username && dev ? this.devices.find(username, sha(dev))?.id : undefined;
  }

  /** Whether `user`'s logins need an owner's approval for each new browser: config deviceApproval "members", and a member. */
  private needsApproval(user: UserRecord) {
    return this.deviceApproval() === 'members' && (user.role ?? 'owner') === 'member';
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
      const role = this.userInfo(s.username)?.role;
      if (role !== 'owner') continue;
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
    const secure = this.isHttps(req) ? '; Secure' : '';
    return `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`;
  }

  private links(now = Date.now()): LinkRecord[] {
    return (readJsonDurable<LinkRecord[]>(this.linksFile, { check: checkArray }) ?? []).filter((l) => l.expires > now);
  }

  /**
   * A one-time link token that lets whoever holds it set `username`'s password (w3714: a person who never had the
   * password picks their own, and no password passes through a chat). Replaces any earlier link of that login.
   */
  mintPasswordLink(username: string, ttlMs = LINK_TTL_MS): { token: string; expires: number } {
    if (!this.users().some((u) => u.username === username)) throw new Error(`no login "${username}"`);
    const token = randomBytes(32).toString('base64url');
    const expires = Date.now() + ttlMs;
    writeJsonDurable(this.linksFile, [...this.links().filter((l) => l.username !== username), { sha256: sha(token), username, expires }]);
    return { token, expires };
  }

  /** Set the password a link names, once, and log that browser in (every other session of the login ends). */
  async usePasswordLink(req: http.IncomingMessage, token: string, password: string): Promise<{ ok: true; username: string; cookie: string; deviceCookie?: string } | { ok: false; status: number; error: string }> {
    const ip = this.clientIp(req);
    if (this.addressThrottled(ip)) return THROTTLED;
    const all = this.links();
    const hit = all.find((l) => l.sha256 === sha(token));
    if (!hit) {
      this.addressFailures.fail(addressKey(ip));
      console.warn(`set-password link refused from ${quoteForLog(ip)}`);
      return { ok: false, status: 401, error: 'This link is used, expired or mistyped. Ask for a new one.' };
    }
    if (password.length < 12) return { ok: false, status: 400, error: 'The password must be at least 12 characters.' };
    writeJsonDurable(this.linksFile, all.filter((l) => l !== hit));
    await this.setUser(hit.username, password);
    // The owner minted the link for this person: the browser that redeems it is approved for them (device approval).
    const given = deviceId(req);
    const dev = given ?? newDeviceId();
    const d = this.devices.upsert(hit.username, sha(dev), req, ip, 'approved', 'set-password link');
    console.log(`password set by link for "${hit.username}" from ${ip}; device ${d.id} (${d.label}) approved by the link`);
    return { ok: true, username: hit.username, cookie: this.newSession(req, hit.username, sha(dev)), ...(given ? {} : { deviceCookie: deviceCookie(dev, this.isHttps(req)) }) };
  }

  logout(req: http.IncomingMessage) {
    const id = this.sessionId(req);
    if (id && this.dropSession(sha(id))) this.persistSessions();
    return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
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
    return new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`).exec(req.headers.cookie ?? '')?.[1];
  }

  /** The logged-in username, or undefined; a session whose login no longer exists ends here (w5533). */
  user(req: http.IncomingMessage): string | undefined {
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
    const info = this.userInfo(s.username);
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
    if (info.role === 'owner' && !s.tailnet && this.ownerMode() === 'enforce') {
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
