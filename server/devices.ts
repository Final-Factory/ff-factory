import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { randomBytes } from 'node:crypto';
import { checkArray, generationPath, readJsonCached, readJsonDurable, writeJsonDurable } from './durable.ts';
import { fileKey, forgetKey } from './fileStamps.ts';

/**
 * Device approval (docs/identity.md, "Device approval"; owners: "Owner device approval", w5524): with config `deviceApproval` "members", a member's right password
 * on a browser an owner has not approved for them opens no session; the login waits as a request an owner approves or
 * denies in the portal. A browser is known by a random 256-bit id in its own cookie (ffsb_device; __Host-ffsb_device over HTTPS); only the id's SHA-256 is
 * kept (data/devices.json), per login, so one browser shared by two people is approved for each of them separately. A
 * one-time set-password link approves the browser that redeems it: the owner minted the link for that person.
 */
export type DeviceApproval = 'off' | 'members';
/**
 * New-device approval for owner logins (w5524, docs/identity.md "Owner device approval"), config `ownerDeviceApproval`:
 * "off", nothing asked; "advisory" (the default), an owner's login from a browser no owner approved for them outside the
 * tailnet is let in, but a request is made for the owners and the login is written to the device log as one enforce would
 * have held; "enforce", that login waits for another owner's approval as a member's does. Over the tailnet an owner's login
 * is never held and approves its browser, so there is always a way in.
 */
export type OwnerDeviceApproval = 'off' | 'advisory' | 'enforce';
/** The route an owner approves, denies or revokes a device by (index.ts; w7474: the test matches its path against it). */
export const DEVICE_DECISION_PATH = '/api/devices/(d[A-Za-z0-9_-]{8})/(approve|deny|revoke)';
/**
 * set_app_config's answer when ownerDeviceApproval is set to "enforce" (server/agents.ts, w7474): it ends the owner
 * sessions enforce would not have let in (endSessions: index.ts's agents.ownerDeviceEnforced, Auth's sweep) and says how
 * many. Undefined for any other value: the usual answer.
 */
export function ownerDeviceApprovalAnswer(before: unknown, after: unknown, endSessions: () => number): string | undefined {
  if (after !== 'enforce') return undefined;
  const ended = endSessions();
  return `ownerDeviceApproval: ${JSON.stringify(before ?? null)} → "enforce". Written to config.json and applied to the running server (read back: it is in effect). Ended ${ended} owner session(s) that were not opened over the tailnet on a browser no owner approved (w7474); those owners sign in again, over the tailnet or from an approved browser. To undo: set it to "advisory" (docs/identity.md, "Owner device approval").`;
}

export const OWNER_DEVICE_APPROVAL_DEFAULT: OwnerDeviceApproval = 'advisory';
export const DEVICE_COOKIE = 'ffsb_device';
/**
 * The name a cookie goes by over HTTPS (w10947): with the __Host- prefix a browser takes it only from this exact host, over
 * HTTPS, for "/" and with no Domain, so another name under the same tailnet domain cannot plant one here. The prefix needs
 * Secure, so over plain HTTP (a portal on this computer, the probe) the plain name stays.
 */
export const hostCookie = (name: string) => `__Host-${name}`;

/**
 * A 64-hex cookie's value. Over HTTPS only the __Host- name counts: the plain one may have been planted. That name is also
 * read when the request does not say it came over HTTPS (a proxy that left the header out): only HTTPS could have set it.
 */
export function readCookie(req: http.IncomingMessage, name: string, https: boolean): string | undefined {
  return plainCookie(req, hostCookie(name)) ?? (https ? undefined : plainCookie(req, name));
}

/** A 64-hex cookie's value under exactly this name. */
export function plainCookie(req: http.IncomingMessage, name: string): string | undefined {
  return new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]{64})(?=;|\\s|$)`).exec(req.headers.cookie ?? '')?.[1];
}

export function cookieLine(name: string, value: string, https: boolean, maxAgeS: number): string {
  return `${https ? hostCookie(name) : name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${https ? '; Secure' : ''}`;
}

/** Browsers cap a cookie's life at 400 days. */
const DEVICE_COOKIE_MAX_AGE_S = 400 * 24 * 3600;
/** A request nobody answered is dropped after a week; a refusal is remembered for 30 days, then the browser may ask again. */
const PENDING_TTL_MS = 7 * 24 * 3600 * 1000;
const DENIED_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_RECORDS = 500;

export type DeviceStatus = 'pending' | 'approved' | 'denied';

export interface DeviceRecord {
  /** A short public id the owner's page and the routes name it by; never the cookie's value. */
  id: string;
  username: string;
  /** SHA-256 of the browser's device cookie. */
  sha256: string;
  status: DeviceStatus;
  /** "Safari on iPhone", from its User-Agent. */
  label: string;
  userAgent: string;
  ip: string;
  createdAt: string;
  decidedAt?: string;
  /** The owner who decided, "set-password link", or "tailnet login" (an owner's login over the tailnet approves its browser). */
  decidedBy?: string;
  lastSeenAt?: string;
  /** A pending request whose login was let in anyway (ownerDeviceApproval "advisory"): enforce would have held it. */
  advisory?: boolean;
}

export type DeviceView = Omit<DeviceRecord, 'sha256'>;

/** A short readable name for a User-Agent: the browser and the system, enough for an owner to recognise it. */
export function deviceLabel(ua: string): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'an unknown system';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /OPR\//.test(ua) ? 'Opera' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'a browser';
  return `${browser} on ${os}`;
}

export class Devices {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'devices.json');
  }

  /**
   * w7497: the store is lost when it existed (the file or a saved copy was there before the read, or this process read it
   * before) but no good copy could be read: readJsonDurable then answers undefined, as for a store never made, and moves
   * the damaged files aside, so the next read looks like a fresh start. The mark stays until a read finds the file again
   * (a write after a tailnet login or a set-password link makes a new one). Only findForSession acts on it.
   */
  private lost = false;
  private hadData = false;

  /** What the file held when it last read well, and its look then: the owner check asks on every request (w11167). */
  private good?: { of: string; raw: DeviceRecord[] };

  private read(): DeviceRecord[] {
    const of = fileKey(this.file);
    if (this.good && this.good.of === of && of !== 'missing' && !this.lost) return structuredClone(this.good.raw);
    this.good = undefined;
    const existed = [this.file, ...[1, 2, 3, 4, 5].map((k) => generationPath(this.file, k))].some((f) => fs.existsSync(f));
    const raw = readJsonDurable<DeviceRecord[]>(this.file, { check: checkArray });
    if (raw === undefined) {
      if (existed || this.hadData) this.lost = true;
      return [];
    }
    this.lost = false;
    this.hadData = true;
    if (fileKey(this.file) === of) this.good = { of, raw: structuredClone(raw) };
    return raw;
  }

  /** all(), as the file is now: a change made from the last look could write over what fffctl just approved. */
  private latest(): DeviceRecord[] {
    forgetKey(this.file);
    return this.all();
  }

  /** Every record still kept: unanswered requests for a week, refusals for 30 days, approvals until revoked. */
  all(now = Date.now()): DeviceRecord[] {
    const raw = this.read();
    return raw.filter((d) => d.status === 'approved' || now - Date.parse(d.decidedAt ?? d.createdAt) < (d.status === 'pending' ? PENDING_TTL_MS : DENIED_TTL_MS));
  }

  list(): DeviceView[] {
    return this.all().map(({ sha256: _, ...v }) => v);
  }

  find(username: string, sha256: string | undefined): DeviceRecord | undefined {
    return sha256 ? this.all().find((d) => d.username === username && d.sha256 === sha256) : undefined;
  }

  /**
   * find for the owner session check under enforce (Auth.user, w7486/w7497): throws when the store is lost (above), so the
   * caller refuses that request and keeps the session instead of reading a damaged store as "no browser approved".
   */
  findForSession(username: string, sha256: string | undefined): DeviceRecord | undefined {
    const hit = this.find(username, sha256);
    if (this.lost) throw new Error('devices.json could not be read and no good saved copy was left');
    return hit;
  }

  byId(id: string): DeviceRecord | undefined {
    return this.all().find((d) => d.id === id);
  }

  private write(list: DeviceRecord[]) {
    // Oldest first out when a flood of requests would grow it without end; approvals are kept before anything else.
    const keep = list.length > MAX_RECORDS ? [...list.filter((d) => d.status === 'approved'), ...list.filter((d) => d.status !== 'approved').slice(-MAX_RECORDS)] : list;
    writeJsonDurable(this.file, keep, { indent: 2 });
  }

  /**
   * The record for this browser and login, made `status` when there is none (a new request, or an approval by link).
   * An existing record keeps its status unless `status` is "approved" by link; its last-seen time is updated.
   */
  upsert(username: string, sha256: string, req: http.IncomingMessage, ip: string, status: DeviceStatus, decidedBy?: string, advisory = false): DeviceRecord {
    const list = this.latest();
    const now = new Date().toISOString();
    const old = list.find((d) => d.username === username && d.sha256 === sha256);
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 300);
    if (old) {
      old.lastSeenAt = now;
      old.ip = ip;
      if (status === 'approved' && old.status !== 'approved') Object.assign(old, { status, decidedAt: now, decidedBy });
      if (old.status === 'pending' && advisory) old.advisory = true;
      else delete old.advisory;
      this.write(list);
      return old;
    }
    const rec: DeviceRecord = { id: `d${randomBytes(6).toString('base64url')}`, username, sha256, status, label: deviceLabel(ua), userAgent: ua, ip, createdAt: now, lastSeenAt: now, ...(status !== 'pending' ? { decidedAt: now, decidedBy } : {}), ...(status === 'pending' && advisory ? { advisory: true } : {}) };
    this.write([...list, rec]);
    return rec;
  }

  /** Forget every device of a login, pending, approved or denied (a deleted login, w10): how many there were. */
  removeUser(username: string): number {
    const list = this.latest();
    const keep = list.filter((d) => d.username !== username);
    if (keep.length !== list.length) this.write(keep);
    return list.length - keep.length;
  }

  /** Approve or deny a request (either way round, so a refusal can be undone), or forget a device altogether (revoke). */
  decide(id: string, action: 'approve' | 'deny' | 'revoke', by: string): DeviceRecord {
    const list = this.latest();
    const d = list.find((x) => x.id === id);
    if (!d) throw new Error(`no device "${id}"`);
    if (action === 'revoke') this.write(list.filter((x) => x !== d));
    else {
      Object.assign(d, { status: action === 'approve' ? 'approved' : 'denied', decidedAt: new Date().toISOString(), decidedBy: by });
      delete d.advisory;
      this.write(list);
    }
    return d;
  }
}

/**
 * What owner device approval held, refused, or (in advisory mode) would have (w5524): one line per such login, kept 180
 * days and at most 2000 lines in data/device-log.json, so the owners can see over time who enforce would lock out before
 * they turn it on (the dashboard's This device > Devices list, GET /api/devices `log`). Never a cookie or its hash.
 */
export type DeviceLogOutcome = 'would-need-approval' | 'would-be-refused' | 'held' | 'refused';

export interface DeviceLogEntry {
  at: string;
  username: string;
  /** The device record's public id. */
  device: string;
  label: string;
  ip: string;
  userAgent: string;
  mode: OwnerDeviceApproval;
  outcome: DeviceLogOutcome;
}

const LOG_TTL_MS = 180 * 24 * 3600 * 1000;
const LOG_MAX = 2000;
const LOG_REPEAT_MS = 30 * 60_000;

export class DeviceLog {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'device-log.json');
  }

  /** The lines still kept, oldest first. */
  list(now = Date.now()): DeviceLogEntry[] {
    return (readJsonDurable<DeviceLogEntry[]>(this.file, { check: checkArray }) ?? []).filter((e) => now - Date.parse(e.at) < LOG_TTL_MS);
  }

  /**
   * Write a line, unless the same device had the same outcome in the last 30 minutes (a held login page asks again every
   * 10 seconds): the line kept is returned either way.
   */
  add(e: Omit<DeviceLogEntry, 'at'>, now = Date.now()): DeviceLogEntry {
    const all = this.list(now);
    const recent = all.findLast((x) => x.device === e.device && x.username === e.username);
    if (recent && recent.outcome === e.outcome && now - Date.parse(recent.at) < LOG_REPEAT_MS) return recent;
    const entry: DeviceLogEntry = { at: new Date(now).toISOString(), ...e };
    writeJsonDurable(this.file, [...all, entry].slice(-LOG_MAX), { indent: 1 });
    return entry;
  }

  removeUser(username: string) {
    const all = this.list();
    const keep = all.filter((e) => e.username !== username);
    if (keep.length !== all.length) writeJsonDurable(this.file, keep, { indent: 1 });
  }
}

/**
 * The browsers each login signed in from (w10947, data/signed-in-browsers.json): the sign-in's per-username backoff does not
 * hold them. It is no approval (devices.json is), and holds only SHA-256s. A new password, or an owner's refusal, forgets.
 */
type SignedInBrowser = { username: string; sha256: string; at: string };
const BROWSERS_PER_LOGIN = 50;

export class SignedInBrowsers {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'signed-in-browsers.json');
  }

  private all(now = Date.now()): SignedInBrowser[] {
    return (readJsonCached<SignedInBrowser[]>(this.file, { check: checkArray }) ?? []).filter((b) => now - Date.parse(b.at) < DEVICE_COOKIE_MAX_AGE_S * 1000);
  }

  private latest() {
    forgetKey(this.file);
    return this.all();
  }

  has(username: string, sha256: string): boolean {
    return this.all().some((b) => b.username === username && b.sha256 === sha256);
  }

  add(username: string, sha256: string) {
    const all = this.latest();
    const theirs = all.filter((b) => b.username === username && b.sha256 !== sha256).slice(1 - BROWSERS_PER_LOGIN);
    writeJsonDurable(this.file, [...all.filter((b) => b.username !== username), ...theirs, { username, sha256, at: new Date().toISOString() }]);
  }

  /** Forget one browser of a login, or all of them. */
  forget(username: string, sha256?: string) {
    const all = this.latest();
    const keep = all.filter((b) => b.username !== username || (sha256 !== undefined && b.sha256 !== sha256));
    if (keep.length !== all.length) writeJsonDurable(this.file, keep);
  }
}

/** A browser's device id from its cookie, if it sent a well-formed one. */
export function deviceId(req: http.IncomingMessage, https: boolean): string | undefined {
  return readCookie(req, DEVICE_COOKIE, https);
}

export const newDeviceId = () => randomBytes(32).toString('hex');

export function deviceCookie(id: string, secure: boolean) {
  return cookieLine(DEVICE_COOKIE, id, secure, DEVICE_COOKIE_MAX_AGE_S);
}
