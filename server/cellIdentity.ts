// The signed identity between the hub and a cell (w8913, docs/multi-project.md §4.2, §4.5, §4.6; review F7).
//
// The hub signs every request it passes to a cell: who it is for, when, a one-time nonce, how the hub judged its reach,
// and the method and path the cell sees, under the cell's own secret (§3.3). The cell believes only that: the socket's
// peer must be the hub (loopback for a local cell, exactly the hub's tailnet address for a remote one), the signature
// must hold, be under 30 seconds old and its nonce unseen, and the user must be in the people list the hub wrote.
//
// The signing half is used by the hub (server/cellProxy.ts); the checking half only by a portal started with config
// cellMode. Nothing here runs on the hub unless it has a cell.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { fileKey } from './fileStamps.ts';
import type http from 'node:http';
import { NOT_FROM_HUB } from './machineProtocol.ts';
import { MACHINE_ID } from './machineTokens.ts';
import { numbersProblem, type RequestNumbers } from './requestNumbers.ts';
import type { ProjectLink } from '../shared/projectLink.ts';

/** The hub-cell channel's version (§4.5): both sides accept this one and the one before. */
export const CELL_CHANNEL = 1;
/** The header that carries it. */
export const CHANNEL_HEADER = 'x-ff-channel';
/** The user the hub signs its own /internal calls as. */
export const HUB_USER = 'hub';
/** How old a signature may be. */
export const SIG_MAX_AGE_MS = 30_000;
/** How long a nonce is remembered (twice the age a signature may have, so a replay is always caught). */
export const NONCE_KEEP_MS = 60_000;

/** How the hub judged where a request came from (its own tailnetOnly): the cell's tailnet-only routes read this. */
export type Reach = 'tailnet' | 'funnel' | 'outside';
const REACHES: readonly string[] = ['tailnet', 'funnel', 'outside'];

/** The client's address as the hub saw it (x-ff-peer, S2a review L3): an IPv4 or IPv6 address, nothing else. */
const PEER = /^[0-9A-Fa-f.:]{2,45}$/;

/** A user the hub may sign: a login name, the hub itself, or nobody (a machine link: the cell checks its credential). */
const SIGNABLE_USER = /^[A-Za-z0-9._-]{0,32}$/;

/**
 * The string the HMAC covers (§4.2): one field per line, the path and query exactly as the cell's request line has them,
 * then the client's address when the hub sent one (x-ff-peer, S2a review L3).
 */
export function signedString(cell: string, user: string, ts: number, nonce: string, reach: Reach, method: string, pathAndQuery: string, peer?: string): string {
  return ['v1', cell, user, String(ts), nonce, reach, method.toUpperCase(), pathAndQuery, ...(peer !== undefined ? [peer] : [])].join('\n');
}

function hmac(secretHex: string, s: string): Buffer {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(s, 'utf8').digest();
}

/**
 * The headers the hub adds to a request for the cell `cell` (§4.2 "Added"). `peer`: the client's address as the hub
 * judged it (clientAddress), signed, so a cell's machine join throttles and asks whois about the machine, not the hub
 * (S2a review L3); left out when it is not an address.
 */
export function signHeaders(secretHex: string, cell: string, user: string, reach: Reach, method: string, pathAndQuery: string, now = Date.now(), peer?: string): Record<string, string> {
  if (!SIGNABLE_USER.test(user)) throw new Error('not a signable user');
  const nonce = randomBytes(16).toString('hex');
  const p = peer !== undefined && PEER.test(peer) ? peer : undefined;
  const sig = hmac(secretHex, signedString(cell, user, now, nonce, reach, method, pathAndQuery, p)).toString('hex');
  return { 'x-ff-user': user, 'x-ff-ts': String(now), 'x-ff-nonce': nonce, 'x-ff-reach': reach, 'x-ff-sig': sig, ...(p ? { 'x-ff-peer': p } : {}), [CHANNEL_HEADER]: String(CELL_CHANNEL) };
}

/** Whether a channel version header is one this side speaks (the current or the previous one). */
export function channelAccepted(v: string | string[] | undefined): boolean {
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  return n === CELL_CHANNEL || n === CELL_CHANNEL - 1;
}

/** A socket address without the IPv4-mapped prefix. */
export function plainAddress(a: string | undefined): string {
  return String(a ?? '')
    .replace(/^::ffff:/i, '')
    .toLowerCase();
}

export const isLoopback = (a: string) => a === '::1' || /^127\./.test(a);

export interface CellModeConfig {
  /** The project this cell is (its id in the hub's registry). */
  project: string;
  /** "loopback" for a cell on the hub's machine; else the hub's tailnet address, and loopback is refused (§4.6). */
  hubPeer: string;
  /** The cell's copy of its secret (§3.3), 64 hex digits. */
  secretFile: string;
}

export type Verdict = { ok: true; user: string; reach: Reach } | { ok: false; status: number; why: string };

/** What kind of path a signed request is for: who may be signed for it. */
function kindOf(pathname: string): 'internal' | 'machine' | 'person' {
  if (pathname === '/internal' || pathname.startsWith('/internal/')) return 'internal';
  if (
    pathname === '/machine' ||
    pathname.startsWith('/machine/') ||
    pathname === '/join' ||
    pathname.startsWith('/join/') ||
    pathname === '/provider' ||
    pathname === '/api/intake/nightly' ||
    pathname === '/api/intake/ffbox'
  ) {
    return 'machine';
  }
  return 'person';
}

/**
 * The cell's half (§4.2 "Checked by the cell"). verify() runs the checks in order and remembers the answer for the
 * request, so the rest of the portal asks signed(req) who it is and reach(req) where it came from.
 */
export class CellIdentity {
  readonly project: string;
  private readonly hubPeer: string;
  private readonly secretFile: string;
  private readonly isPerson: (user: string) => boolean;
  private readonly now: () => number;
  private readonly nonces = new Map<string, number>();
  private lastSweep = 0;
  private secret?: { key: string; of: string };
  private readonly verified = new WeakMap<http.IncomingMessage, { user: string; reach: Reach; kind: 'internal' | 'machine' | 'person'; peer?: string }>();

  /** isPerson: whether a login is in the people list the hub wrote for this cell. */
  constructor(cfg: CellModeConfig, isPerson: (user: string) => boolean, now: () => number = Date.now) {
    this.project = cfg.project;
    this.hubPeer = cfg.hubPeer === 'loopback' ? 'loopback' : plainAddress(cfg.hubPeer);
    this.secretFile = cfg.secretFile;
    this.isPerson = isPerson;
    this.now = now;
    this.key(); // read at the start, not in the first request: on a slow disk that held every request for 8 s (w11167)
  }

  /** The secret, read again only when the file changes; undefined when it is missing or malformed. */
  private key(): string | undefined {
    try {
      const of = fileKey(this.secretFile);
      if (this.secret && this.secret.of === of) return this.secret.key;
      const key = fs.readFileSync(this.secretFile, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/.test(key)) {
        console.warn(`cell mode: ${this.secretFile} is not a cell secret (64 hex digits); every request is refused`);
        this.secret = undefined;
        return undefined;
      }
      this.secret = { key, of };
      return key;
    } catch {
      this.secret = undefined;
      return undefined;
    }
  }

  /** Whether the socket's own peer is the hub (§4.6): never a forwarded header, never clientAddress(). */
  peerIsHub(req: Pick<http.IncomingMessage, 'socket'>): boolean {
    const peer = plainAddress(req.socket.remoteAddress);
    if (this.hubPeer === 'loopback') return isLoopback(peer);
    return !isLoopback(peer) && peer === this.hubPeer;
  }

  private seen(nonce: string, now: number): boolean {
    if (now - this.lastSweep > 5_000) {
      this.lastSweep = now;
      for (const [n, at] of this.nonces) if (now - at > NONCE_KEEP_MS) this.nonces.delete(n);
    }
    const at = this.nonces.get(nonce);
    return at !== undefined && now - at <= NONCE_KEEP_MS;
  }

  /**
   * Check a request in §4.2's order: the peer, the signature, its age, its nonce, its user. `pathname` is the request's
   * parsed path (which user may be signed for it); the signature covers req.url as it arrived.
   */
  verify(req: http.IncomingMessage, pathname: string): Verdict {
    if (!this.peerIsHub(req)) return { ok: false, status: 403, why: NOT_FROM_HUB };
    const h = req.headers;
    const one = (k: string) => (typeof h[k] === 'string' ? (h[k] as string) : undefined);
    const user = one('x-ff-user');
    const tsRaw = one('x-ff-ts');
    const nonce = one('x-ff-nonce');
    const reach = one('x-ff-reach');
    const sig = one('x-ff-sig');
    const peer = one('x-ff-peer');
    if (user === undefined || !tsRaw || !nonce || !reach || !sig) return { ok: false, status: 401, why: 'not signed by the hub' };
    if (!SIGNABLE_USER.test(user) || !/^\d{1,16}$/.test(tsRaw) || !/^[0-9a-f]{32}$/.test(nonce) || !REACHES.includes(reach) || !/^[0-9a-f]{64}$/.test(sig) || (peer !== undefined && !PEER.test(peer))) {
      return { ok: false, status: 401, why: 'a malformed signature' };
    }
    const key = this.key();
    if (!key) return { ok: false, status: 503, why: 'this cell has no hub secret' };
    const ts = Number(tsRaw);
    const want = hmac(key, signedString(this.project, user, ts, nonce, reach as Reach, req.method ?? 'GET', req.url ?? '/', peer));
    const got = Buffer.from(sig, 'hex');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, status: 401, why: 'a bad signature' };
    const now = this.now();
    if (Math.abs(now - ts) >= SIG_MAX_AGE_MS) return { ok: false, status: 401, why: 'a stale signature' };
    if (this.seen(nonce, now)) return { ok: false, status: 401, why: 'a replayed nonce' };
    this.nonces.set(nonce, now);
    const kind = kindOf(pathname);
    if (kind === 'internal') {
      if (user !== HUB_USER) return { ok: false, status: 403, why: '/internal is the hub\'s' };
      if (!channelAccepted(h[CHANNEL_HEADER])) return { ok: false, status: 400, why: `channel version ${String(h[CHANNEL_HEADER] ?? 'none').slice(0, 12)} is not ${CELL_CHANNEL} or ${CELL_CHANNEL - 1}` };
    } else if (kind === 'machine') {
      // A machine link: the hub vouches for no person; the cell checks the machine's credential itself.
      if (user !== '') return { ok: false, status: 401, why: 'a machine link carries no user' };
    } else if (!user || !this.isPerson(user)) {
      return { ok: false, status: 401, why: 'not one of this project\'s people' };
    }
    this.verified.set(req, { user, reach: reach as Reach, kind, ...(peer !== undefined ? { peer } : {}) });
    return { ok: true, user, reach: reach as Reach };
  }

  /**
   * Whether the hub signed a request for /api/health, for a person or as its own call (w10947). verify() takes the hub's own
   * name only on /internal, so its call is checked as one; the signature covers the path that was really asked for.
   */
  fromHub(req: http.IncomingMessage): boolean {
    return this.verify(req, req.headers['x-ff-user'] === HUB_USER ? '/internal/health' : '/api/health').ok;
  }

  /** The person a verified request is for (undefined: not verified, or a machine link or the hub's own call). */
  signed(req: http.IncomingMessage): string | undefined {
    const v = this.verified.get(req);
    return v?.kind === 'person' ? v.user : undefined;
  }

  /**
   * The client's address the hub signed for a verified request (S2a review L3): the cell's clientAddress, since the
   * socket's own peer is the hub. Undefined for an unverified request or one the hub sent no address for.
   */
  peer(req: Pick<http.IncomingMessage, 'headers' | 'socket'>): string | undefined {
    return this.verified.get(req as http.IncomingMessage)?.peer;
  }

  /** Where the hub judged a verified request came from; undefined for an unverified one. */
  reach(req: Pick<http.IncomingMessage, 'headers' | 'socket'>): Reach | undefined {
    return this.verified.get(req as http.IncomingMessage)?.reach;
  }
}

// ---------------------------------------------------------------- the cell's /internal routes (§4.5)

/** The settings the hub owns for a cell (§3.3), kept in <dataDir>/cell-project.json. */
export interface CellSettings {
  basePath: string;
  publicUrl?: string;
  github: { login: string; token?: string } | null;
  /** w11545: the computers with a share for this project; absent from a hub that does not say. */
  machines?: Record<string, Exclude<ProjectLink, 'none'>>;
  /** w11590: the numbers its requests get; absent from a hub that does not say. */
  requestNumbers?: RequestNumbers;
}

export const CELL_SETTINGS_FILE = 'cell-project.json';

/** Why a PUT /internal/project body is refused, or the settings in it. */
export function checkCellSettings(project: string, b: unknown): CellSettings | string {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'an object';
  const o = b as Record<string, unknown>;
  if (o.basePath !== `/p/${project}`) return `basePath is /p/${project}`;
  if (o.publicUrl !== undefined) {
    if (typeof o.publicUrl !== 'string') return 'publicUrl is a URL';
    try {
      const u = new URL(o.publicUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'publicUrl is http(s)';
    } catch {
      return 'publicUrl is a URL';
    }
  }
  let github: CellSettings['github'] = null;
  if (o.github !== undefined && o.github !== null) {
    const g = o.github as Record<string, unknown>;
    if (typeof g !== 'object' || typeof g.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(g.login)) return 'github.login is a GitHub login';
    if (g.token !== undefined && (typeof g.token !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(g.token))) return 'github.token names a vault entry';
    github = { login: g.login, ...(g.token ? { token: g.token as string } : {}) };
  }
  let machines: CellSettings['machines'];
  if (o.machines !== undefined) {
    if (!o.machines || typeof o.machines !== 'object' || Array.isArray(o.machines)) return 'machines is an object';
    machines = {};
    for (const [id, link] of Object.entries(o.machines)) {
      if (!MACHINE_ID.test(id) || (link !== 'connected' && link !== 'queued' && link !== 'leaving')) return 'machines names machine ids, each connected, queued or leaving';
      machines[id] = link;
    }
  }
  let requestNumbers: CellSettings['requestNumbers'];
  if (o.requestNumbers !== undefined) {
    const why = numbersProblem(o.requestNumbers);
    if (why) return why;
    const { from, to, both } = o.requestNumbers as RequestNumbers;
    requestNumbers = { from, to, ...(both ? { both: { above: both.above, upTo: both.upTo } } : {}) };
  }
  return { basePath: o.basePath, ...(o.publicUrl ? { publicUrl: o.publicUrl as string } : {}), github, ...(machines ? { machines } : {}), ...(requestNumbers ? { requestNumbers } : {}) };
}

/** Why a PUT /internal/people body is refused, or the people in it. */
export function checkCellPeople(b: unknown): { userId: string; displayName: string; role: 'owner' | 'member' }[] | string {
  const list = b && typeof b === 'object' ? (b as { people?: unknown }).people : undefined;
  if (!Array.isArray(list) || list.length > 10_000) return 'people is a list';
  const out: { userId: string; displayName: string; role: 'owner' | 'member' }[] = [];
  const seen = new Set<string>();
  for (const p of list) {
    const o = p as Record<string, unknown>;
    if (!o || typeof o !== 'object' || typeof o.userId !== 'string' || !/^[a-zA-Z0-9._-]{2,32}$/.test(o.userId)) return 'each person has a userId (a login name)';
    if (o.role !== 'owner' && o.role !== 'member') return `${o.userId}: role is owner or member`;
    if (seen.has(o.userId)) return `${o.userId} is listed twice`;
    seen.add(o.userId);
    const name = typeof o.displayName === 'string' && o.displayName.trim() ? o.displayName.replace(/\s+/g, ' ').trim().slice(0, 80) : o.userId;
    out.push({ userId: o.userId, displayName: name, role: o.role });
  }
  return out;
}

export interface CellInternalDeps {
  project: string;
  /** Write the people as this cell's logins (Auth.writeHubPeople); the names that are people no more. */
  writePeople(people: { userId: string; displayName: string; role: 'owner' | 'member' }[]): { removed: string[]; changed: boolean };
  /** Close every page and live-view socket of a person the hub took away. */
  closeUser(user: string): void;
  /**
   * Keep and apply the hub's settings (publicUrl at once; basePath and github are read by S2b and S3). w11590: returns the
   * highest request number this portal used below its own, when the hub sent it its numbers.
   */
  applySettings(s: CellSettings): number | undefined;
  /** maxBytes: for the one route whose body is a whole test run; the rest are small. */
  readJson(req: http.IncomingMessage, maxBytes?: number): Promise<unknown>;
  send(res: http.ServerResponse, status: number, body: unknown): void;
  log?: (line: string) => void;
  /** w8913 S3: POST /internal/machine-credential, issue or revoke a machine's credential (server/cellMachines.ts). */
  machineCredential?: (body: unknown) => { status: number; body: unknown };
  /** w10760: POST /internal/machine-update & /internal/machine-update-status, daemon-link update (+ optional tools + restart) for a cell's worker-root machine (server/cellMachineUpdate.ts). */
  machineUpdate?: (body: unknown) => { status: number; body: unknown };
  machineUpdateStatus?: (body: unknown) => { status: number; body: unknown };
  /** w10801: POST /internal/cell-update, trigger an immediate --only <cell> update-all roll on this cell's host (server/cellUpdate.ts). */
  cellUpdate?: (body: unknown) => Promise<{ status: number; body: unknown }>;
  /** S2c: the answer to the hub's `{ boot, after }`, from the cell's notice log (server/cellNotices.ts NoticeLog.answer). */
  notices?: (body: unknown) => unknown;
  /** S2c: per login with a grant here, how many things wait on them (the tab bar's count; no titles). */
  badge?: () => Record<string, number>;
  /** w11558: this cell's FFBox as the main portal shows it, in the badge answer (server/cellProvider.ts). */
  provider?: () => unknown;
  /** S4: PUT /internal/census, the hub's machine census (server/machineCensus.ts checkCensus, CellCensusStore). */
  census?: (body: unknown) => { status: number; body: unknown };
  /**
   * S5a (§9.1 step 3): POST /internal/logins, the logins this portal had before it became a cell, with their password
   * hashes (Auth.preCellLogins), for the hub to bring in. Only the hub's signed call reaches it.
   */
  logins?: () => unknown[];
  /**
   * w8926 (docs/vault.md §17): PUT /internal/claude, the Claude entries the hub lends this cell (server/claudeLending.ts
   * checkLentBody, Vault.syncFromHub). The answer names entries, never a value.
   */
  claude?: (body: unknown) => { status: number; body: unknown };
  /**
   * w8936 (shared/projectAsk.ts): POST /internal/ask, a question from a person's orchestrator at the hub for the same
   * person's own orchestrator here; POST /internal/ask-answer, that orchestrator's reply so far.
   */
  ask?: (body: unknown) => { status: number; body: unknown };
  askAnswer?: (body: unknown) => { status: number; body: unknown };
  /**
   * w9008 (shared/projectRoute.ts): POST /internal/route, a routed part of a person's message from their master
   * orchestrator at the hub for the same person's own orchestrator here; POST /internal/route-reply, its reply so far.
   */
  route?: (body: unknown) => { status: number; body: unknown };
  routeReply?: (body: unknown) => { status: number; body: unknown };
  /** w9232: POST /internal/person-asks, read-only open/recent ask_person cards and timers for a person in this cell. */
  personAsks?: (body: unknown) => { status: number; body: unknown };
  /**
   * w10694 (shared/masterMessage.ts): POST /internal/master-outbox, outbound messages from a person's project
   * orchestrator here to their All projects (master) orchestrator at the hub; POST /internal/master-reply, its reply back.
   */
  masterOutbox?: (body: unknown) => unknown;
  masterReply?: (body: unknown) => Promise<{ status: number; body: unknown }>;
  /** w10805: hub-authoritative account broker: PUT /internal/account-state, POST /internal/account-events, PUT /internal/user-prefs. */
  accountState?: (body: unknown) => { status: number; body: unknown };
  accountEvents?: (body: unknown) => unknown;
  userPrefs?: (body: unknown) => { status: number; body: unknown };
  /** w11534 (server/peerLedger.ts): POST /internal/ledger, what each half of the split ledger asks of the other, and its answers. */
  ledger?: (body: unknown) => { status: number; body: unknown };
  /** w11630 (server/testHistoryCell.ts): POST /internal/test-history, a test_history query of the hub's, answered from this cell's history. */
  testHistory?: (body: unknown) => Promise<{ status: number; body: unknown }>;
  /** w11695 (server/cellAgents.ts): POST /internal/agent-accounts, this cell's live agents and the account each runs on, for portal_logs at the hub. */
  agentAccounts?: () => { status: number; body: unknown };
  /** w11632 (server/testHistoryLocal.ts): POST /internal/test-history-run, a worker's local test run that reached the hub, recorded here. */
  testHistoryRun?: { maxBytes: number; answer: (body: unknown) => Promise<{ status: number; body: unknown }> };
  /** w11647 (server/largeFiles.ts): POST /internal/large-files, the large files each half of a split portal uses. */
  largeFiles?: { maxBytes: number; answer: (body: unknown) => Promise<{ status: number; body: unknown }> };
}

/** The answer to an /internal call this cell's code does not have; the hub tells an older cell by it (CellProxy.triggerCellUpdate, w10938). */
export const NO_SUCH_CALL = 'no such internal call';

/**
 * The /internal routes a cell answers (§4.5), after CellIdentity.verify passed them (the hub's peer, signed by user
 * "hub", a channel version this side speaks). PUT /internal/people and PUT /internal/project are S2a's, POST
 * /internal/notices and POST /internal/badge S2c's, POST /internal/machine-credential S3's, PUT /internal/census S4's,
 * POST /internal/logins S5a's.
 */
export async function cellInternal(d: CellInternalDeps, req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
  const log = d.log ?? ((line: string) => console.log(line));
  if (pathname === '/internal/people' && req.method === 'PUT') {
    const people = checkCellPeople(await d.readJson(req));
    if (typeof people === 'string') return d.send(res, 400, { error: people });
    const r = d.writePeople(people);
    for (const u of r.removed) d.closeUser(u);
    if (r.changed) log(`cell mode: the hub set ${people.length} people for ${d.project}${r.removed.length ? `; ${r.removed.length} removed, their sockets closed` : ''}`);
    return d.send(res, 200, { ok: true, people: people.length, removed: r.removed.length });
  }
  if (pathname === '/internal/project' && req.method === 'PUT') {
    const s = checkCellSettings(d.project, await d.readJson(req));
    if (typeof s === 'string') return d.send(res, 400, { error: s });
    const usedBefore = d.applySettings(s);
    return d.send(res, 200, { ok: true, ...(s.requestNumbers && usedBefore !== undefined ? { requestNumbers: { from: s.requestNumbers.from, usedBefore } } : {}) });
  }
  if (pathname === '/internal/machine-credential' && req.method === 'POST' && d.machineCredential) {
    const r = d.machineCredential(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/machine-update' && req.method === 'POST' && d.machineUpdate) {
    const r = d.machineUpdate(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/machine-update-status' && req.method === 'POST' && d.machineUpdateStatus) {
    const r = d.machineUpdateStatus(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/cell-update' && req.method === 'POST' && d.cellUpdate) {
    const r = await d.cellUpdate(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  // S2c: POST, not the plan's GET: the hub's call is signed over the path alone, so its position goes in the body.
  if (pathname === '/internal/notices' && req.method === 'POST' && d.notices) return d.send(res, 200, d.notices(await d.readJson(req)));
  if (pathname === '/internal/census' && req.method === 'PUT' && d.census) {
    const r = d.census(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/logins' && req.method === 'POST' && d.logins) {
    await d.readJson(req);
    const logins = d.logins();
    log(`cell mode: gave the hub the ${logins.length} logins ${d.project} had before it became a cell`);
    return d.send(res, 200, { logins });
  }
  if (pathname === '/internal/claude' && req.method === 'PUT' && d.claude) {
    const r = d.claude(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/ask' && req.method === 'POST' && d.ask) {
    const r = d.ask(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/ask-answer' && req.method === 'POST' && d.askAnswer) {
    const r = d.askAnswer(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/route' && req.method === 'POST' && d.route) {
    const r = d.route(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/route-reply' && req.method === 'POST' && d.routeReply) {
    const r = d.routeReply(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/person-asks' && req.method === 'POST' && d.personAsks) {
    const r = d.personAsks(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/master-outbox' && req.method === 'POST' && d.masterOutbox) {
    return d.send(res, 200, d.masterOutbox(await d.readJson(req)));
  }
  if (pathname === '/internal/master-reply' && req.method === 'POST' && d.masterReply) {
    const r = await d.masterReply(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/account-state' && req.method === 'PUT' && d.accountState) {
    const r = d.accountState(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/account-events' && req.method === 'POST' && d.accountEvents) {
    return d.send(res, 200, d.accountEvents(await d.readJson(req)));
  }
  if (pathname === '/internal/user-prefs' && req.method === 'PUT' && d.userPrefs) {
    const r = d.userPrefs(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/ledger' && req.method === 'POST' && d.ledger) {
    const r = d.ledger(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/test-history' && req.method === 'POST' && d.testHistory) {
    const r = await d.testHistory(await d.readJson(req));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/agent-accounts' && req.method === 'POST' && d.agentAccounts) {
    await d.readJson(req);
    const r = d.agentAccounts();
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/test-history-run' && req.method === 'POST' && d.testHistoryRun) {
    const r = await d.testHistoryRun.answer(await d.readJson(req, d.testHistoryRun.maxBytes));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/large-files' && req.method === 'POST' && d.largeFiles) {
    const r = await d.largeFiles.answer(await d.readJson(req, d.largeFiles.maxBytes));
    return d.send(res, r.status, r.body);
  }
  if (pathname === '/internal/badge' && req.method === 'POST' && d.badge) {
    await d.readJson(req);
    return d.send(res, 200, { counts: d.badge(), ...(d.provider ? { provider: d.provider() } : {}) });
  }
  return d.send(res, 404, { error: NO_SUCH_CALL });
}
