// The hub's proxy to its project cells (w8913, docs/multi-project.md §4.2, §4.5; review F2, F7, F15, F16).
//
// `/p/<id>/{api,ws,live,mcp,machine}` reach the cell of project <id>: the hub decides who may (its session cookie and a
// grant, its API key, or the machine-link rule), strips every header a client could forge an identity with, signs who the
// request is for (server/cellIdentity.ts), and owns every header of the answer. `/internal` and `/provider` are never
// passed on. With no cells in projects.json nothing here ever answers a request: every route the hub had answers as before.
import { checkCellProvider, type CellProviderReport } from './cellProvider.ts';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import type stream from 'node:stream';
import type { Auth } from './auth.ts';
import { HUB_USER, NO_SUCH_CALL, signHeaders, type CellSettings, type Reach } from './cellIdentity.ts';
import { linkOf } from '../shared/projectLink.ts';
import { clientAddress } from './clientAddress.ts';
import type { OwnLedger, PeerLedger } from './peerLedger.ts';
import type { SplitWord } from './splitWorkers.ts';
import { BADGE_MAX_AGE_MS, checkBadgeAnswer, checkNoticesAnswer, NOTICE_MAX_AGE_MS, relayedNotice } from './cellNotices.ts';
import { checkMasterOutboxAnswer, type OutboxMasterMessage } from '../shared/masterMessage.ts';
import type { Notice } from './notify.ts';
import { checkMachineLink, type MachineLinkMode } from './machineLinkGate.ts';
import { cellSecret, type CellTarget, type Projects } from './projects.ts';
import { tailnetOnly } from './remoteChat.ts';
import { fingerprintOf, type LentClaude } from './vault.ts';
import { checkCellMachines } from './claudeLending.ts';
import type { UserRole } from '../shared/types.ts';
import type { KeptPool, ProjectPool } from '../shared/poolChoices.ts';
import { ACCOUNT_LEASE_REFRESH_MS, checkCellAccountEventsAnswer, type CellAccountEventsAnswer, type HubAccountStatePayload, type HubUserPrefsPayload } from './accountBroker.ts';
import type { PoolAnswer, PoolAsk } from './poolAsks.ts';

/** The CSP every file the portal hands out gets (index.ts's FileReply; §4.2 forces it on a cell's non-JSON answers). */
export const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/** The paths the hub passes on (§4.2, w8946, w9516); anything else under /p/<id>/ is the hub's own (the page, S2b). */
const CELL_PATH = /^\/p\/([^/]+)\/(api|ws|live|mcp|machine|join|provider)(\/.*)?$/;
export type CellKind = 'api' | 'ws' | 'live' | 'mcp' | 'machine' | 'join' | 'provider';

/** Bearer token pass-through modes: machine tokens (`ffm_`), scoped intake keys (`ffsb_`), or FFBox provider token. */
export type PassBearer = 'machine' | 'intake' | 'provider' | false;

/** A /p/<id>/<kind>... path split up, with the path the cell sees; undefined for every other path. */
export function matchCellPath(pathname: string): { id: string; kind: CellKind; cellPath: string } | undefined {
  const m = CELL_PATH.exec(pathname);
  if (!m) return undefined;
  const kind = m[2] as CellKind;
  if (kind === 'provider' && m[1] !== 'final-factory') return undefined;
  return { id: m[1], kind, cellPath: `/${m[2]}${m[3] ?? ''}` };
}

/** Request headers never passed to a cell (§4.2 "Stripped", plus hop-by-hop): identity a client could forge, or the hub's own. */
function strippedRequestHeader(name: string, upgrade: boolean, passBearer: PassBearer, value?: string | string[]): boolean {
  if (name === 'cookie' || name === 'forwarded' || name === 'x-real-ip' || name === 'proxy-authorization' || name === 'proxy-connection' || name === 'keep-alive' || name === 'te' || name === 'trailer') return true;
  // A machine's / intake's / provider's credential is the cell's to check; never pass Basic auth (S2a review, H2).
  if (name === 'authorization') {
    const raw = String(value ?? '');
    if (passBearer === 'machine') return !MACHINE_AUTH.test(raw);
    if (passBearer === 'intake') return !INTAKE_AUTH.test(raw);
    if (passBearer === 'provider') return !PROVIDER_AUTH.test(raw);
    return true;
  }
  if (name.startsWith('x-ff-') || name.startsWith('x-forwarded-') || name.startsWith('tailscale-')) return true;
  if (name === 'connection' || name === 'upgrade') return !upgrade;
  return false;
}

/**
 * The only response headers a cell's answer keeps (§4.2 "Responses", F2; the S2a review, H2 and M2): the body's own
 * description and caching. Everything else is the hub's: a cookie, a policy, a redirect (`location`, `refresh`), a
 * sign-in prompt (`www-authenticate`), reporting (`nel`, `report-to`), `strict-transport-security`, `alt-svc`,
 * `permissions-policy`, `cross-origin-*`, `link`, `service-worker-allowed`, `clear-site-data`, and any header of its own.
 * The web page reads no response header (web/src has no `headers.get`), so nothing it needs is lost.
 */
const KEPT_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-disposition',
  'content-range',
  'content-language',
  'accept-ranges',
  'cache-control',
  'etag',
  'last-modified',
  'expires',
  'vary',
  'date',
  'retry-after',
]);

/**
 * The content types a cell's answer may carry (the S2a review, M1): JSON and event streams for the app, plain text, and
 * the media and documents its files are. Any other type, every script type among them (`text/livescript`, `text/jscript`,
 * `application/wasm` ...), goes out as `application/octet-stream`, which no browser runs.
 */
const KEPT_TYPE = /^(?:application\/(?:json|pdf|zip|gzip|x-gzip|x-tar|octet-stream)|text\/(?:event-stream|plain|csv|markdown|html)|(?:image|audio|video|font)\/[a-z0-9][a-z0-9.+-]*)$/;

/** The content type a cell's answer goes out with: its own when it is one the hub lets through, else octet-stream. */
export function keptType(type: string): string {
  const base = type.split(';')[0].trim().toLowerCase();
  if (!base) return '';
  if (!KEPT_TYPE.test(base) || /script|wasm/.test(base)) return 'application/octet-stream';
  return type;
}

/** A cell's response headers as the browser gets them (§4.2): kept by name, retyped, and the hub's policy forced. */
export function responseHeaders(h: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && KEPT_RESPONSE_HEADERS.has(k)) out[k] = v;
  const type = keptType(typeof out['content-type'] === 'string' ? (out['content-type'] as string) : '');
  if (type) out['content-type'] = type;
  else delete out['content-type'];
  const base = type.split(';')[0].trim().toLowerCase();
  if (base !== 'application/json' && base !== 'text/event-stream') out['content-security-policy'] = FILE_CSP;
  out['x-content-type-options'] = 'nosniff';
  return out;
}

/**
 * The status a cell's answer goes out with (the S2a review, H1 and L1): a redirect would send the browser, its method and
 * body included, anywhere on the hub (the portal never redirects; webStatic's 304 is the one 3xx it sends), and a status
 * outside 200..599 makes writeHead throw. Both become 502.
 */
export function keptStatus(status: number | undefined): number {
  if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) return 502;
  if (status >= 300 && status < 400 && status !== 304) return 502;
  return status;
}

/** A machine's credential on /machine (§4.2 "machine"): only the machine-token form goes on (machines.ts), never a password. */
const MACHINE_AUTH = /^Bearer\s+ffm_[a-z0-9-]+_[A-Za-z0-9_-]{40,}$/;
/** A scoped intake key on /api/intake/{nightly,ffbox} (w8946): only the ffsb_ form goes on, never Basic auth. */
const INTAKE_AUTH = /^Bearer\s+ffsb_[A-Za-z0-9_-]{20,}$/;
/** FFBox connector token on /provider (w8946): Bearer token only, never Basic auth. */
const PROVIDER_AUTH = /^Bearer\s+\S+$/;

/** How long the hub waits for a cell to connect and answer (its status and headers), and for a 101 (S2a review, M3). */
const CELL_HEADERS_MS = 60_000;
/** The most an /internal answer may hold, and the longest an /internal call may take (S2a review, H3), unless the call names its own. */
const CALL_BODY_MAX = 64 * 1024;
const CALL_DEADLINE_MS = 15_000;
/**
 * How long a person's request waits for the hub to tell the cell about them first (w8913, CellProxy.peopleFirst): a
 * login made seconds ago from the command line (fffctl user add, user probe) is in no list the cell has had yet.
 */
const PEOPLE_FIRST_MS = 5_000;

/** The headers of a 101 a cell sent, as the browser gets them: the WebSocket ones, never a cookie or a policy. */
function upgradeHeadHeaders(raw: string[]): string {
  let out = '';
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = raw[i].toLowerCase();
    if (k === 'upgrade' || k === 'connection' || k.startsWith('sec-websocket-')) out += `${raw[i]}: ${raw[i + 1]}\r\n`;
  }
  return out;
}

/** The CSRF rule of the hub's own /api (index.ts), for a non-GET /p/<id>/api/* (§4.2 "Kept"): an answer, or undefined to go on. */
export function csrfRefusal(method: string | undefined, cellPath: string, headers: http.IncomingHttpHeaders): { status: number; error: string } | undefined {
  if (!cellPath.startsWith('/api/') || method === 'GET') return undefined;
  const chunk = method === 'PUT' && cellPath.startsWith('/api/attachments/uploads/');
  if (chunk) {
    if (headers['x-ff-upload'] !== '1' || !String(headers['content-type'] ?? '').startsWith('application/octet-stream')) {
      return { status: 415, error: 'an attachment chunk is application/octet-stream with x-ff-upload: 1' };
    }
  } else if (method !== 'DELETE' && !String(headers['content-type'] ?? '').startsWith('application/json')) {
    return { status: 415, error: 'JSON only' };
  }
  return undefined;
}

/** How the hub judged where a request came from, signed to the cell as x-ff-reach. */
export function reachOf(req: Pick<http.IncomingMessage, 'headers' | 'socket'>): Reach {
  if (req.headers['tailscale-funnel-request'] !== undefined) return 'funnel';
  return tailnetOnly(req) === undefined ? 'tailnet' : 'outside';
}

/** The answers §4.2 fixes, so a refusal says nothing about whether a project exists (F15). */
export const NO_LOGIN = { status: 401, body: { error: 'login required' } } as const;
export const NO_KEY = { status: 401, body: { error: 'API key required' } } as const;
export const NO_PROJECT = { status: 404, body: { error: 'no such project' } } as const;
/** A cell that does not answer, or answers what the hub will not pass on; it names no project (S2a review, L2). */
const NOT_REACHABLE = { error: 'the project is not reachable' } as const;
/**
 * A project this login holds whose cell the hub cannot reach (none in projects.json yet, or not started): the page says
 * "<name> is not running" (S2b). Only a login with the grant gets it; everyone else gets NO_PROJECT (F15).
 */
export const NOT_RUNNING = { status: 503, body: { error: 'project not running' } } as const;
/**
 * A project this login holds whose cell refused it (401) although the hub let it in: the cell has not heard of the login
 * yet (CellProxy.notReady). The page waits as for NOT_RUNNING and says it is opening, never a login form (w8913).
 */
export const GETTING_READY = { status: 503, body: { error: 'project getting ready' } } as const;

export interface CellProxyDeps {
  auth: Auth;
  projects: Projects;
  /** The hub's secrets folder (configMigration.ts secretsDirOf); the cell secrets are in its cells/ folder. */
  secretsDir: string;
  machineLinkMode: () => MachineLinkMode;
  /** The hub's publicUrl, for the cell's (§3.3: <hub URL>/p/<id>). */
  publicUrl: () => string | undefined;
  /** w11590: a cell took its request numbers (from `from`), and used numbers up to `usedBefore` before. */
  tookNumbers?(id: string, from: number, usedBefore: number): void;
  send(res: http.ServerResponse, status: number, body: unknown): void;
  log?: (line: string) => void;
  now?: () => number;
  /** S2c: send a cell's notice to the phones of the people who hold a grant to project `id` (Notifier.relay). */
  relay?: (id: string, n: Notice, users: string[] | undefined) => void;
  /** w10694: deliver a project-orchestrator message polled from cell `id` to the same person's master orchestrator. */
  relayMaster?: (id: string, name: string, msg: OutboxMasterMessage) => Promise<void> | void;
  /**
   * w8926 (docs/vault.md §17): the Claude entries the hub lends the cell (server/claudeLending.ts lentFor), sent as PUT
   * /internal/claude with the people and settings; an empty list takes back what was lent. Absent: nothing is sent.
   */
  claude?: (cell: CellTarget) => LentClaude[] | undefined;
  /** w10805: hub-authoritative account state (usage, marks, refusals, agy health/cap, other-cell live counts; zero secrets). */
  accountState?: (cell: CellTarget) => HubAccountStatePayload | undefined;
  /** w10805: per-user model lists & pool preferences for this cell's people (PUT /internal/user-prefs). */
  userPrefs?: (cell: CellTarget, people: string[]) => HubUserPrefsPayload | undefined;
  /** w10805: handle account events (markOut, markRefused, rateLimit) and live occupancy polled from a cell. */
  onAccountEvents?: (cellId: string, answer: CellAccountEventsAnswer) => void;
  /** w11810: what a cell used of each account, asked for once a minute; undefined: it answered without it (an older release). */
  onUseReport?: (cellId: string, report: CellAccountEventsAnswer['usage']) => void;
  /** w11736: settle an Account pool change asked for in a project (Agents.takePoolAsk). */
  settlePool?: (cellId: string, ask: PoolAsk) => PoolAnswer;
}

interface Piped {
  user: string;
  project: string;
  /** The hub session it opened with (Auth.sessionKey); never logged. */
  session?: string;
  client: stream.Duplex;
  cell?: net.Socket;
}

/** How often the hub sends each cell its people and settings again even when nothing changed (a restarted cell). */
const RESEND_MS = 10 * 60_000;
/** w11810: how often a cell is asked what it used of each account, and the largest answer (8 days by hour and account). */
const USE_REPORT_EVERY_MS = 60_000;
const USE_REPORT_MAX = 2 * 1024 * 1024;
/** w11590: until a project has said that it took its request numbers: the release before took the settings without them. */
const NUMBERS_RESEND_MS = 5_000;
/** Bounded backoff for transient `{ probe: true }` failures (status 0 / 5xx): 15 s -> 30 s -> 60 s (w10803). */
const CLAUDE_PROBE_BACKOFF_MIN_MS = 15_000;
const CLAUDE_PROBE_BACKOFF_MAX_MS = 60_000;
/** w11189: how often, and how long, the hub reads a hub-release cell's commit after a deploy. fff-cell restarts them one at a time, each with a 2 min health wait. */
const RELEASE_CHECK_MS = 15_000;
const RELEASE_WAIT_MS = 10 * 60_000;

export class CellProxy {
  private readonly d: CellProxyDeps;
  private readonly piped = new Set<Piped>();
  /** The MCP calls proxied now, so the sweep can end one whose login or grant went (S2a review L4). */
  private readonly calls = new Set<{ user: string; project: string; stop: () => void }>();
  /** Per cell, what the hub last sent it over /internal (a SHA-256 of the body: a lent token is never kept here), and when. */
  private readonly sent = new Map<string, { at: number; body: string }>();
  /** The cells that answered PUT /internal/claude with a 404 (a cell older than w8926), logged once each. */
  private readonly noClaudeRoute = new Set<string>();
  /** w10805: cells that answered PUT /internal/account-state or PUT /internal/user-prefs with 404 (older than w10805), logged once each. */
  private readonly noAccountStateRoute = new Set<string>();
  private readonly noUserPrefsRoute = new Set<string>();
  /** The pool settings a cell last said it holds another value of (w11685), by cell id. */
  private readonly prefsKept = new Map<string, string>();
  /** w11736: the answers given to projects' Account pool asks, by "<cell> <ask>", so a repeated ask is settled once. */
  private readonly poolAnswers = new Map<string, { at: number; answer: PoolAnswer }>();
  /**
   * The cells that answered the hub's `{probe: true}` with a 200 since it last saw them fail: only they are sent a token.
   * A cell older than w8926 (404) or one whose vault key is missing (503) never is.
   */
  private readonly claudeReady = new Set<string>();
  /** w10803: per-cell bounded backoff after a transient `{ probe: true }` failure (status 0 or 5xx). */
  private readonly claudeProbeBackoff = new Map<string, { fails: number; retryAt: number }>();
  /** w10803, w10946: hub-verified worker machines for each cell after checking `{ probe: true }` against the hub's record. */
  private readonly claudeCellMachines = new Map<string, string[]>();
  /** w10946: unapproved machine names a cell reported on `{ probe: true }` (ignored for lending). */
  private readonly claudeUnapprovedMachines = new Map<string, string[]>();
  /** w10946: last logged ignored-machine key per cell so repeated probes do not spam the log. */
  private readonly ignoredMachinesLogged = new Map<string, string>();
  /** The cells the hub sent no list because its own vault key could not open the entries, logged once each. */
  private readonly claudeHeld = new Set<string>();
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** Per cell, the people named by the last /internal/people it took (peopleFirst). */
  private readonly delivered = new Map<string, Set<string>>();
  /** Per cell, when it last refused a login the hub let in (notReady). */
  private readonly refusedAt = new Map<string, number>();

  constructor(d: CellProxyDeps) {
    this.d = d;
    this.log = d.log ?? ((line) => console.log(line));
    this.now = d.now ?? Date.now;
  }

  /**
   * One sign-in for every tab (w8913, Ben: "if i click a tab i should already be signed in in virtue of even seeing the
   * tab"). The hub signed this request for a login it let in, and the cell answered 401: its people list is behind (a
   * grant or a login newer than the hub's last send), or the portal there is not a cell yet. A 401 makes the page show
   * the login form, which a project tab never needs: the hub answers GETTING_READY instead (the page waits and opens by
   * itself) and sends that cell its people again now, at most every 5 s per cell.
   */
  private notReady(cell: CellTarget, what: string): void {
    const now = this.now();
    if (now - (this.refusedAt.get(cell.id) ?? -Infinity) < 5_000) return;
    this.refusedAt.set(cell.id, now);
    this.log(`cell ${cell.id}: refused a login the hub let in (${what}): the page waits, no login form; the hub sends the cell its people again`);
    void this.pushOne(cell, true);
  }

  /** The role `user` holds in the cell `id` now, with the cell; undefined when either is missing (one answer, F15). */
  private granted(user: string, id: string): { cell: CellTarget; role: UserRole } | undefined {
    const cell = this.d.projects.cellOf(id);
    const role = cell ? this.d.auth.roleIn(user, id) : undefined;
    return cell && role ? { cell, role } : undefined;
  }

  /** The refusal for a login with no way into `id` now: not running when it holds the project, else none (F15). */
  private refusal(user: string, id: string): { status: number; body: unknown } {
    const held = this.d.auth.roleIn(user, id) && this.d.projects.list().some((p) => p.id === id && !p.archived);
    return held ? NOT_RUNNING : NO_PROJECT;
  }

  private secret(id: string): string {
    return cellSecret(this.d.secretsDir, id);
  }

  /** The headers for the cell: the client's, stripped, then the signed ones. */
  private headersFor(req: http.IncomingMessage, cell: CellTarget, user: string, cellPath: string, upgrade: boolean, passBearer: PassBearer, extra: Record<string, string> = {}): http.OutgoingHttpHeaders {
    const out: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !strippedRequestHeader(k, upgrade, passBearer, v)) out[k] = v;
    // The client's address as the hub judges it goes along, signed (S2a review L3): the cell's own peer is the hub.
    Object.assign(out, extra, signHeaders(this.secret(cell.id), cell.id, user, reachOf(req), req.method ?? 'GET', cellPath, this.now(), clientAddress(req)));
    return out;
  }

  private isProviderCell(id: string): boolean {
    return id === 'final-factory';
  }

  private request(cell: CellTarget, method: string, pathAndQuery: string, headers: http.OutgoingHttpHeaders): http.ClientRequest {
    const mod = cell.protocol === 'https:' ? https : http;
    return mod.request({ host: cell.host, port: cell.port, method, path: pathAndQuery, headers, agent: false });
  }

  /**
   * An HTTP request: true when the path is a cell's (it is answered here), false to let the hub's own routes have it.
   * `url` is the parsed request URL (its normalised path, never the raw request line).
   */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const m = matchCellPath(url.pathname);
    if (!m) return false;
    const cellPath = m.cellPath + url.search;
    const answer = (status: number, body: unknown) => {
      this.d.send(res, status, body);
      return true;
    };
    const say = (a: { status: number; body: unknown }) => answer(a.status, a.body);
    if (m.kind === 'ws' || m.kind === 'live') {
      // Only sockets: an HTTP request to them is what the hub's own /ws gives one, a 404 after the login check.
      const who = this.d.auth.user(req);
      if (!who) return say(NO_LOGIN);
      return say(this.granted(who, m.id) ? NO_PROJECT : this.refusal(who, m.id));
    }
    if (m.kind === 'provider') {
      return say(NO_PROJECT);
    }
    let user: string;
    let extra: Record<string, string> = {};
    let passBearer: PassBearer = false;
    if (m.kind === 'api' && req.method === 'POST' && (m.cellPath === '/api/intake/nightly' || m.cellPath === '/api/intake/ffbox')) {
      if (!this.isProviderCell(m.id)) return say(NO_PROJECT);
      if (!this.d.projects.cellOf(m.id)) return answer(502, NOT_REACHABLE);
      user = '';
      passBearer = 'intake';
    } else if (m.kind === 'api') {
      const csrf = csrfRefusal(req.method, m.cellPath, req.headers);
      if (csrf) return answer(csrf.status, { error: csrf.error });
      const who = this.d.auth.user(req);
      if (!who) return say(NO_LOGIN);
      if (!this.granted(who, m.id)) return say(this.refusal(who, m.id));
      user = who;
      // The cell runs the CSRF rule again (§4.2): the chunk's own header goes on, after the hub checked it.
      if (req.headers['x-ff-upload'] === '1') extra = { 'x-ff-upload': '1' };
    } else if (m.kind === 'mcp') {
      const outside = tailnetOnly(req, '/mcp');
      if (outside) return answer(403, { error: `refused: ${outside}` });
      const who = this.d.auth.bearer(req);
      if (!who.ok) return answer(who.status, { error: who.status === 429 ? 'too many failures' : NO_KEY.body.error });
      if (who.scope) return answer(403, { error: `this key is for ${who.scope} reports only` });
      if (who.user === undefined) return answer(403, { error: 'this key is bound to no login; a project takes a key bound to its person' });
      if (!this.d.auth.account(who.user)) return answer(401, { error: 'API key refused: its login no longer exists' });
      if (!this.granted(who.user, m.id)) return say(this.refusal(who.user, m.id));
      user = who.user;
    } else if (m.kind === 'join') {
      // w9516: tailnet-only bootstrap scripts (/p/<id>/join, /p/<id>/join/unix.sh, ...); no login required, never leaks unknown projects.
      const off = tailnetOnly(req, 'joining a machine');
      if (off) return answer(403, { error: off });
      if (!this.d.projects.cellOf(m.id)) return answer(502, NOT_REACHABLE);
      user = '';
    } else {
      const v = checkMachineLink(req, this.d.machineLinkMode(), `HTTP /p/${m.id.slice(0, 40)}/machine`);
      if (v.refuse) return answer(403, { error: 'the daemon link is tailnet-only' });
      // No login guards /machine, so an unknown project answers as a cell that is down does (S2a review, L2): one answer.
      if (!this.d.projects.cellOf(m.id)) return answer(502, NOT_REACHABLE);
      user = '';
      passBearer = 'machine';
    }
    return this.proxyAs(req, res, m.id, cellPath, m.kind, { user, extra, passBearer });
  }

  /**
   * w8946: forward an already-authorized HTTP request to a cell using the exact same header-stripping, HMAC-signing,
   * peopleFirst, notReady, response-sanitizing, and sweep() code paths as `/p/<id>/*`.
   * With `onlyIfFound` (w11647) a cell without the file (404, 410), or no answer, sends nothing and is false: the hub answers itself.
   */
  async proxyAs(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    cellId: string,
    cellPath: string,
    kind: CellKind,
    opts: { user?: string; extra?: Record<string, string>; passBearer?: PassBearer; onlyIfFound?: boolean } = {},
  ): Promise<boolean> {
    const answer = (status: number, body: unknown) => {
      if (opts.onlyIfFound) return false;
      this.d.send(res, status, body);
      return true;
    };
    const say = (a: { status: number; body: unknown }) => answer(a.status, a.body);
    const cell = this.d.projects.cellOf(cellId);
    if (!cell) return answer(502, NOT_REACHABLE);
    const user = opts.user ?? '';
    const extra = opts.extra ?? {};
    const passBearer = opts.passBearer ?? (kind === 'machine' ? 'machine' : false);
    if (user) await this.peopleFirst(cell, user);
    let headers: http.OutgoingHttpHeaders;
    try {
      headers = this.headersFor(req, cell, user, cellPath, false, passBearer, extra);
    } catch (e) {
      this.log(`cell ${cell.id}: no hub secret: ${(e as Error).message}`);
      return answer(502, NOT_REACHABLE);
    }
    const noNotReady = kind === 'machine' || kind === 'join' || passBearer === 'intake';
    let answered = true;
    await new Promise<void>((resolve0) => {
      const out = this.request(cell, req.method ?? 'GET', cellPath, headers);
      // An MCP call can run for minutes: the sweep ends it when its login or its grant goes (S2a review L4).
      const call = kind === 'mcp' && user ? { user, project: cellId, stop: () => (out.destroy(), res.destroy()) } : undefined;
      if (call) this.calls.add(call);
      const resolve = () => {
        if (call) this.calls.delete(call);
        resolve0();
      };
      // A cell that connects slowly or never answers holds no hub socket for ever (S2a review, M3); a body may stream on.
      const slow = setTimeout(() => out.destroy(new Error('no answer in time')), CELL_HEADERS_MS);
      slow.unref?.();
      out.on('response', (cr) => {
        clearTimeout(slow);
        if (opts.onlyIfFound && (cr.statusCode === 404 || cr.statusCode === 410)) {
          answered = false;
          out.destroy();
          resolve();
          return;
        }
        if (cr.statusCode === 401 && !noNotReady) {
          cr.resume();
          this.notReady(cell, `${req.method} ${cellPath.slice(0, 80)}`);
          this.d.send(res, GETTING_READY.status, GETTING_READY.body);
          resolve();
          return;
        }
        const status = keptStatus(cr.statusCode);
        if (status !== cr.statusCode) {
          this.log(`cell ${cell.id}: ${req.method} ${cellPath.slice(0, 80)} answered ${cr.statusCode}; the hub sent 502`);
          cr.resume();
          this.d.send(res, 502, NOT_REACHABLE);
          resolve();
          return;
        }
        res.writeHead(status, responseHeaders(cr.headers));
        cr.pipe(res);
        cr.on('end', resolve);
        cr.on('error', () => {
          res.destroy();
          resolve();
        });
        res.on('close', () => {
          cr.destroy();
          resolve();
        });
      });
      out.on('error', (e) => {
        clearTimeout(slow);
        if (!answered) return; // the hub answers this one itself by now
        if (res.headersSent) res.destroy();
        else if (opts.onlyIfFound) answered = false;
        else this.d.send(res, 502, NOT_REACHABLE);
        this.log(`cell ${cell.id}: ${req.method} ${cellPath.slice(0, 80)} failed: ${e.message}`);
        resolve();
      });
      res.on('close', () => {
        if (!res.writableFinished) out.destroy();
      });
      req.pipe(out);
    });
    return answered;
  }

  /** An upgrade: true when the path is a cell's (answered or piped here), false to let the hub's own upgrade routes have it. */
  upgrade(req: http.IncomingMessage, socket: stream.Duplex, head: Buffer, url: URL | undefined): boolean {
    const m = url ? matchCellPath(url.pathname) : undefined;
    if (!m || !url) return false;
    const refuse = (line: string) => {
      socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return true;
    };
    const cellPath = m.cellPath + url.search;
    let user = '';
    let session: string | undefined;
    let passBearer: PassBearer = false;
    if (m.kind === 'ws' || m.kind === 'live') {
      // Cross-site WebSocket hijacking (F16): the page's own origin, and an upgrade with no Origin is refused here.
      const origin = req.headers.origin;
      const host = req.headers.host ?? '';
      if (!origin || (origin !== `https://${host}` && origin !== `http://${host}`)) return refuse('401 Unauthorized');
      const who = this.d.auth.user(req);
      if (!who) return refuse('401 Unauthorized');
      if (!this.granted(who, m.id)) return refuse(this.refusal(who, m.id) === NOT_RUNNING ? '503 Service Unavailable' : '404 Not Found');
      user = who;
      session = this.d.auth.sessionKey(req);
    } else if (m.kind === 'machine') {
      const v = checkMachineLink(req, this.d.machineLinkMode(), `link /p/${m.id.slice(0, 40)}/machine`);
      if (v.refuse) return refuse('403 Forbidden');
      if (!this.d.projects.cellOf(m.id)) return refuse('502 Bad Gateway');
      passBearer = 'machine';
    } else if (m.kind === 'provider') {
      if (m.cellPath !== '/provider' || !this.isProviderCell(m.id)) return refuse('404 Not Found');
      if (!this.d.projects.cellOf(m.id)) return refuse('502 Bad Gateway');
      passBearer = 'provider';
    } else return refuse('404 Not Found');
    return this.upgradeAs(req, socket, head, m.id, cellPath, m.kind, { user, session, passBearer });
  }

  /**
   * w8946: forward an already-authorized WS upgrade to a cell using the exact same signing, piping, and sweep() tracking
   * as `/p/<id>/*`.
   */
  upgradeAs(
    req: http.IncomingMessage,
    socket: stream.Duplex,
    head: Buffer,
    cellId: string,
    cellPath: string,
    kind: CellKind,
    opts: { user?: string; session?: string; passBearer?: PassBearer } = {},
  ): boolean {
    const refuse = (line: string) => {
      socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return true;
    };
    const cell = this.d.projects.cellOf(cellId);
    if (!cell) return refuse('502 Bad Gateway');
    const user = opts.user ?? '';
    const session = opts.session;
    const passBearer = opts.passBearer ?? (kind === 'machine' ? 'machine' : kind === 'provider' ? 'provider' : false);
    let headers: http.OutgoingHttpHeaders;
    try {
      headers = this.headersFor(req, cell, user, cellPath, true, passBearer);
    } catch (e) {
      this.log(`cell ${cell.id}: no hub secret: ${(e as Error).message}`);
      return refuse('502 Bad Gateway');
    }
    const entry: Piped = { user, project: cell.id, session, client: socket };
    if (user) this.piped.add(entry);
    const drop = () => this.piped.delete(entry);
    socket.on('error', () => undefined);
    socket.on('close', drop);
    const out = this.request(cell, req.method ?? 'GET', cellPath, headers);
    // No 101 in time, or the client gone before it: the request toward the cell ends too (S2a review, M3).
    const slow = setTimeout(() => out.destroy(new Error('no answer in time')), CELL_HEADERS_MS);
    slow.unref?.();
    const early = () => {
      if (!entry.cell) out.destroy();
    };
    socket.once('close', early);
    out.on('upgrade', (cr, cellSocket, cellHead) => {
      clearTimeout(slow);
      if (socket.destroyed || (user && !this.piped.has(entry))) {
        cellSocket.destroy();
        return;
      }
      entry.cell = cellSocket;
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${upgradeHeadHeaders(cr.rawHeaders)}\r\n`);
      if (cellHead?.length) socket.write(cellHead);
      if (head?.length) cellSocket.write(head);
      cellSocket.on('error', () => socket.destroy());
      socket.on('error', () => cellSocket.destroy());
      cellSocket.on('close', () => socket.destroy());
      socket.on('close', () => cellSocket.destroy());
      cellSocket.pipe(socket);
      socket.pipe(cellSocket);
    });
    out.on('response', (cr) => {
      // The cell refused the upgrade: its status and body, under the hub's header rules, then the socket closes.
      clearTimeout(slow);
      drop();
      if (cr.statusCode === 401 && kind !== 'machine' && kind !== 'provider') {
        cr.resume();
        this.notReady(cell, `upgrade ${cellPath.slice(0, 80)}`);
        refuse('503 Service Unavailable');
        return;
      }
      const status = keptStatus(cr.statusCode);
      if (status !== cr.statusCode) {
        cr.resume();
        refuse('502 Bad Gateway');
        return;
      }
      const h = responseHeaders(cr.headers);
      let text = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\n`;
      for (const [k, v] of Object.entries(h)) for (const one of Array.isArray(v) ? v : [v]) text += `${k}: ${one}\r\n`;
      socket.write(`${text}connection: close\r\n\r\n`);
      cr.pipe(socket);
      cr.on('error', () => socket.destroy());
    });
    out.on('error', (e) => {
      clearTimeout(slow);
      drop();
      this.log(`cell ${cell.id}: upgrade ${cellPath.slice(0, 80)} failed: ${e.message}`);
      if (!socket.destroyed) refuse('502 Bad Gateway');
    });
    out.end();
    return true;
  }

  /** The proxied sockets open now (tests, status). */
  openSockets(): { user: string; project: string }[] {
    return [...this.piped].map((p) => ({ user: p.user, project: p.project }));
  }

  private close(p: Piped, why: string) {
    this.piped.delete(p);
    p.client.destroy();
    p.cell?.destroy();
    this.log(`cell ${p.project}: closed a proxied socket of ${p.user}: ${why}`);
  }

  /**
   * Close every proxied socket whose person no longer holds a grant to its cell, whose cell is gone, or whose hub session
   * expired (§4.2 item 6; S2a review L4), and end every MCP call in flight whose login or grant went.
   */
  sweep() {
    for (const p of [...this.piped]) {
      if (!this.d.auth.account(p.user)) this.close(p, 'the login is gone');
      else if (!this.granted(p.user, p.project)) this.close(p, 'no grant to the project');
      else if (p.session && this.d.auth.sessionLive && !this.d.auth.sessionLive(p.session)) this.close(p, 'its session expired');
    }
    for (const c of [...this.calls]) {
      const why = !this.d.auth.account(c.user) ? 'the login is gone' : !this.granted(c.user, c.project) ? 'no grant to the project' : undefined;
      if (!why) continue;
      this.calls.delete(c);
      c.stop();
      this.log(`cell ${c.project}: ended an MCP call of ${c.user}: ${why}`);
    }
  }

  /** A hub session ended (logout, a password change, a revoked browser): the sockets it opened close, as the hub's own do. */
  sessionEnded(key: string) {
    for (const p of [...this.piped]) if (p.session === key) this.close(p, 'session ended');
  }

  /** Grants changed (the admin's People page): close what lost its grant, and tell each cell its people now. */
  peopleChanged() {
    this.sweep();
    void this.pushAll(true);
  }

  /** w10803, w10946: hub-verified worker machines for a cell (never unapproved self-reported names). */
  enrolledMachinesOf(id: string): string[] {
    return this.claudeCellMachines.get(id) ?? [];
  }

  /** w10946: unapproved machine names a cell reported on `{ probe: true }` (ignored for lending). */
  unapprovedMachinesOf(id: string): string[] {
    return this.claudeUnapprovedMachines.get(id) ?? [];
  }

  /**
   * w8926: send `id`'s cell an empty list of lent Claude entries now, taking back what it holds (before the project is
   * archived, after which it gets no pushes). Undefined when it took them back or never took any (404), else why not.
   */
  async takeBackClaude(id: string): Promise<string | undefined> {
    const cell = this.d.projects.cells().find((c) => c.id === id);
    if (!cell || !this.d.claude) return undefined;
    const r = await this.call(cell, 'PUT', '/internal/claude', { entries: [] });
    this.sent.delete(`${id} /internal/claude`);
    this.claudeProbeBackoff.delete(id);
    return (r.status >= 200 && r.status < 300) || r.status === 404 ? undefined : String(r.status || 'unreachable');
  }

  /**
   * Before a person's request goes to a cell: when the last people list the cell took does not name them, send it the
   * people now and wait for that, up to PEOPLE_FIRST_MS (w8913). A login made seconds ago outside the portal (fffctl user
   * add or user probe, which cannot call peopleChanged) otherwise reached the cell only on the next 15-second push, and
   * its first request was refused as "not one of this project's people". A cell that is down costs each request the wait
   * at most; the push itself runs once per cell (pushOne). A push that fails never fails the request: the cell then
   * answers as it would have, and the 15-second push tries again.
   */
  async peopleFirst(cell: CellTarget, user: string): Promise<void> {
    if (this.delivered.get(cell.id)?.has(user)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.pushOne(cell, false).catch(() => undefined),
      new Promise<void>((r) => {
        timer = setTimeout(r, PEOPLE_FIRST_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  /** The people with a grant to the cell `id`, with their role there and their display name (§3.3). */
  peopleOf(id: string): { userId: string; displayName: string; role: UserRole }[] {
    const out: { userId: string; displayName: string; role: UserRole }[] = [];
    for (const a of this.d.auth.accounts()) {
      const role = this.d.auth.roleIn(a.userId, id);
      if (role) out.push({ userId: a.userId, displayName: a.displayName, role });
    }
    return out;
  }

  /** The settings the hub owns for the cell `id` (§3.3, §4.5 PUT /internal/project). */
  settingsOf(id: string): CellSettings {
    const p = this.d.projects.list().find((x) => x.id === id);
    const base = this.d.publicUrl()?.replace(/\/+$/, '');
    const machines = Object.fromEntries(Object.entries(p?.machines ?? {}).flatMap(([mid, m]) => {
      const link = linkOf(m);
      return link === 'none' ? [] : [[mid, link] as const];
    }));
    const n = p?.requestNumbers;
    return { basePath: `/p/${id}`, ...(base ? { publicUrl: `${base}/p/${id}` } : {}), github: p?.github ?? null, machines, ...(n ? { requestNumbers: { from: n.from, to: n.to, ...(n.both ? { both: n.both } : {}) } } : {}) };
  }

  /**
   * One /internal call to a cell, signed as the hub. Resolves to the status (0: unreachable) and the answer's first 500
   * characters, or all of it (at most CALL_BODY_MAX bytes) when `whole`.
   */
  call(
    cell: CellTarget,
    method: string,
    p: string,
    body: unknown,
    whole = false,
    { maxBytes = CALL_BODY_MAX, deadlineMs = CALL_DEADLINE_MS }: { maxBytes?: number; deadlineMs?: number } = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve) => {
      const json = JSON.stringify(body);
      let headers: http.OutgoingHttpHeaders;
      try {
        headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json), ...signHeaders(this.secret(cell.id), cell.id, HUB_USER, 'tailnet', method, p, this.now()) };
      } catch (e) {
        resolve({ status: 0, body: (e as Error).message });
        return;
      }
      const out = this.request(cell, method, p, headers);
      // A cell answers in time and in little, or the call fails (S2a review, H3): an endless or trickled answer must
      // neither fill the hub's memory nor hold its pushes.
      let done = false;
      const finish = (r: { status: number; body: string }) => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        resolve(r);
      };
      const deadline = setTimeout(() => {
        out.destroy(new Error('timed out'));
        finish({ status: 0, body: 'timed out' });
      }, deadlineMs);
      deadline.unref?.();
      out.on('response', (r) => {
        const chunks: Buffer[] = [];
        let size = 0;
        r.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            r.destroy();
            out.destroy();
            finish({ status: 0, body: `an answer over ${maxBytes} bytes` });
            return;
          }
          chunks.push(c);
        });
        r.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish({ status: r.statusCode ?? 0, body: whole ? text : text.slice(0, 500) });
        });
        r.on('error', () => finish({ status: 0, body: 'cut off' }));
      });
      out.on('error', (e) => finish({ status: 0, body: e.message }));
      out.end(json);
    });
  }

  /**
   * Send every cell its people and its settings (§4.5): when they changed, when the last send failed, and every ten
   * minutes regardless. `force` sends now whatever was sent before.
   */
  async pushAll(force = false): Promise<void> {
    // Every cell at once, so a slow one holds up none of the others; one push per cell in flight, and a push asked for
    // while one runs runs again after it, so a cell never keeps the older list (S2a review, H3 and L8).
    await Promise.all(this.d.projects.cells().map((cell) => this.pushOne(cell, force)));
  }

  private readonly pushing = new Map<string, { again: boolean; force: boolean; done: Promise<void> }>();

  private pushOne(cell: CellTarget, force: boolean): Promise<void> {
    const running = this.pushing.get(cell.id);
    if (running) {
      running.again = true;
      running.force ||= force;
      return running.done;
    }
    const entry = { again: false, force: false, done: Promise.resolve() };
    entry.done = (async () => {
      try {
        let f = force;
        for (;;) {
          await this.pushCell(cell, f);
          if (!entry.again) break;
          f = entry.force;
          entry.again = false;
          entry.force = false;
        }
      } finally {
        this.pushing.delete(cell.id);
      }
    })();
    this.pushing.set(cell.id, entry);
    return entry.done;
  }

  /**
   * Run `send` in `cell`'s push lane (w11685), so an older body never lands after a newer one. A push asked for meanwhile
   * runs after it, and who asked for that push waits for it.
   */
  private async inTurn<T>(cell: CellTarget, send: () => Promise<T>): Promise<T> {
    for (let running = this.pushing.get(cell.id); running; running = this.pushing.get(cell.id)) await running.done.catch(() => undefined);
    const entry = { again: false, force: false, done: Promise.resolve() };
    const mine = Promise.resolve().then(send);
    entry.done = mine.then(() => undefined, () => undefined).then(() => {
      this.pushing.delete(cell.id);
      return entry.again ? this.pushOne(cell, entry.force) : undefined;
    });
    this.pushing.set(cell.id, entry);
    return mine;
  }

  /** Send `cell` its people's preferences now and return its answer, or why there is none (w11685, the Settings page's two calls). */
  private async askPrefs(cell: CellTarget, extra: Pick<HubUserPrefsPayload, 'followPool' | 'poolAnswers'> = {}): Promise<{ keptPools?: KeptPool[]; followError?: string; error?: string }> {
    const r = await this.inTurn(cell, async () => {
      const prefs = this.d.userPrefs?.(cell, this.peopleOf(cell.id).map((p) => p.userId));
      return prefs && this.call(cell, 'PUT', '/internal/user-prefs', { ...prefs, ...extra }, true);
    });
    if (!r) return { error: 'this portal sends projects no settings' };
    const a = parsed(r.body) as { keptPools?: unknown; followError?: unknown } | undefined;
    if (r.status < 200 || r.status >= 300) return { error: r.status ? `it answered ${r.status}` : 'it did not answer' };
    if (!Array.isArray(a?.keptPools)) return { error: 'it runs an older release that cannot say' };
    const kept = a.keptPools.filter((k): k is KeptPool => !!k && ['person', 'here', 'main'].every((f) => typeof (k as Record<string, unknown>)[f] === 'string'));
    return { keptPools: kept, ...(typeof a.followError === 'string' ? { followError: a.followError.slice(0, 300) } : {}) };
  }

  /** w11685: each project `person` is in whose Account pool setting for them is another than here, or that could not say. */
  async poolsKept(person: string): Promise<ProjectPool[]> {
    const mine = this.d.projects.cells().filter((c) => this.d.auth.roleIn(person, c.id));
    const all = await Promise.all(mine.map(async (cell): Promise<ProjectPool | undefined> => {
      const id = cell.id;
      const name = this.d.projects.list().find((p) => p.id === id)?.name ?? id;
      const { keptPools: kept, error } = await this.askPrefs(cell);
      if (error) return { id, name, error };
      const k = kept?.find((x) => x.person.toLowerCase() === person.toLowerCase());
      return k && { id, name, here: k.here, main: k.main };
    }));
    return all.filter((x) => x !== undefined);
  }

  /** w11685: make project `id` take this portal's pool setting for a person; throws the reason when it did not. */
  async followPool(id: string, ask: KeptPool & { name: string }): Promise<void> {
    const cell = this.d.projects.cells().find((c) => c.id === id);
    if (!cell || !this.d.auth.roleIn(ask.person, id)) throw new Error('you are in no such project');
    const { error, followError } = await this.askPrefs(cell, { followPool: ask });
    if (error || followError) throw new Error(followError ?? `the project did not confirm the change: ${error}`);
  }

  private numbersOpen(id: string): boolean {
    const n = this.d.projects.list().find((p) => p.id === id)?.requestNumbers;
    return !!n && n.usedBefore === undefined;
  }

  /** w11813: the hub ids of the lent entries each cell last took, to tell a newly lent one; absent until its first push. */
  private readonly lentIds = new Map<string, Set<string>>();

  private async pushCell(cell: CellTarget, force: boolean): Promise<void> {
    const now = this.now();
    const people = this.peopleOf(cell.id);
    const bodies: [string, object, { hashBody?: object; resendMs?: number }?][] = [
      ['/internal/people', { people }],
      ['/internal/project', this.settingsOf(cell.id)],
    ];
    // w11813: the accounts this cell has a limit on, and whether the limits did not reach it in this push.
    let limited: Set<string> | undefined;
    let limitsLost = false;
    // w8926, w10805: the lent Claude/Antigravity entries carry their secrets; only their hash is kept, and the body is never logged.
    if (this.d.claude) {
      const entries = this.d.claude(cell);
      if (entries) {
        this.claudeHeld.delete(cell.id);
        bodies.push(['/internal/claude', { entries }]);
      } else if (!this.claudeHeld.has(cell.id)) {
        this.claudeHeld.add(cell.id);
        this.log(`cell ${cell.id}: lent Claude entries held back: the hub's vault cannot open them now (its key); the cell keeps what it has`);
      }
    }
    // w10805: hub-authoritative account state (usage, marks, refusals, agy health/cap, occupancy; zero secrets).
    // Hash excludes asOf/leaseExpiresAt so unchanged state only re-sends every ACCOUNT_LEASE_REFRESH_MS (2 min) to keep the 10-min lease fresh.
    if (this.d.accountState) {
      const st = this.d.accountState(cell);
      // w11813: a project's limit goes before the account it is on, so the account never serves there without it.
      const at = st && [...st.claude, ...st.agy].some((a) => a.limit) ? bodies.findIndex(([p]) => p === '/internal/claude') : -1;
      if (at >= 0) limited = new Set([...st!.claude.filter((a) => a.limit).map((a) => a.key), ...st!.agy.filter((a) => a.limit).map((a) => `agy:${a.name}`)]);
      if (st) bodies.splice(at < 0 ? bodies.length : at, 0, ['/internal/account-state', st, { hashBody: { claude: st.claude, agy: st.agy, weeklyCaps: st.weeklyCaps }, resendMs: ACCOUNT_LEASE_REFRESH_MS }]);
    }
    // w10805: per-user model lists & pool preferences for this cell's people.
    if (this.d.userPrefs) {
      const prefs = this.d.userPrefs(cell, people.map((p) => p.userId));
      if (prefs) bodies.push(['/internal/user-prefs', prefs]);
    }
    for (const [p, initialBody, opts] of bodies) {
      let body = initialBody;
      const key = `${cell.id} ${p}`;
      const resendMs = opts?.resendMs ?? (p === '/internal/project' && this.numbersOpen(cell.id) ? NUMBERS_RESEND_MS : RESEND_MS);
      let text = createHash('sha256').update(JSON.stringify(opts?.hashBody ?? body)).digest('hex');
      const last = this.sent.get(key);
      if (!force && last && last.body === text && now - last.at < resendMs) continue;
      if (p === '/internal/claude' && !this.claudeReady.has(cell.id)) {
        const back = this.claudeProbeBackoff.get(cell.id);
        if (!force && back && now < back.retryAt) continue;
        // No token goes to a cell before it says it takes them: an older cell (404) or one with no vault key (503).
        const q = await this.call(cell, 'PUT', p, { probe: true });
        if (q.status === 404) {
          this.claudeProbeBackoff.delete(cell.id);
          this.sent.set(key, { at: now, body: text });
          if (!this.noClaudeRoute.has(cell.id)) this.log(`cell ${cell.id}: takes no lent Claude entries yet (PUT /internal/claude answered 404; it runs code older than w8926)`);
          this.noClaudeRoute.add(cell.id);
          continue;
        }
        if (q.status === 0 || q.status >= 500) {
          // w10803: transient failure (timeout / unreachable / 5xx) must NOT write this.sent (10 min suppression); use short bounded backoff.
          const fails = (back?.fails ?? 0) + 1;
          const delayMs = Math.min(CLAUDE_PROBE_BACKOFF_MAX_MS, CLAUDE_PROBE_BACKOFF_MIN_MS * 2 ** (fails - 1));
          this.claudeProbeBackoff.set(cell.id, { fails, retryAt: this.now() + delayMs });
          this.log(`cell ${cell.id}: takes no lent Claude entries now (${q.status || 'unreachable'}, retry in ${Math.round(delayMs / 1000)}s): ${q.body.replace(/\s+/g, ' ').slice(0, 200)}`);
          continue;
        }
        if (q.status < 200 || q.status >= 300) {
          this.claudeProbeBackoff.delete(cell.id);
          this.sent.set(key, { at: now, body: text });
          this.log(`cell ${cell.id}: takes no lent Claude entries now (${q.status}): ${q.body.replace(/\s+/g, ' ').slice(0, 200)}`);
          continue;
        }
        this.claudeProbeBackoff.delete(cell.id);
        this.noClaudeRoute.delete(cell.id);
        this.claudeReady.add(cell.id);
        // w10803, w10946: check any worker machines a cell reports in its probe answer against the hub's own record.
        // Pre-w10946 projects (approvedMachines omitted) auto-approve today's reported machines once, then lock.
        let reported: string[] = [];
        try {
          const parsed = JSON.parse(q.body) as { machines?: unknown };
          if (Array.isArray(parsed.machines)) {
            reported = parsed.machines.filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 64);
          }
        } catch {
          // older cell or non-JSON probe answer
        }
        const bootstrapped = typeof this.d.projects.approveReportedMachinesOnce === 'function' ? this.d.projects.approveReportedMachinesOnce(cell.id, reported) : undefined;
        if (bootstrapped && bootstrapped.length) {
          this.log(`cell ${cell.id}: approved today's directly-enrolled machine(s) for Claude lending: ${bootstrapped.join(', ')} (w10946; future new names need an owner's approval)`);
        }
        const proj = this.d.projects.list().find((pr) => pr.id === cell.id);
        const { allowed, ignored } = checkCellMachines(proj, reported);
        this.claudeCellMachines.set(cell.id, allowed);
        if (ignored.length) {
          this.claudeUnapprovedMachines.set(cell.id, ignored);
          const key = [...ignored].map((s) => s.toLowerCase()).sort().join(',');
          if (this.ignoredMachinesLogged.get(cell.id) !== key) {
            this.ignoredMachinesLogged.set(cell.id, key);
            this.log(`cell ${cell.id}: ignored unapproved reported machine(s) for Claude lending: ${ignored.join(', ')} (w10946; assign or approve on the project's page to allow)`);
          }
        } else {
          this.claudeUnapprovedMachines.delete(cell.id);
          this.ignoredMachinesLogged.delete(cell.id);
        }
        if ((allowed.length || bootstrapped?.length) && this.d.claude) {
          const refreshed = this.d.claude(cell);
          if (refreshed) {
            body = { entries: refreshed };
            text = createHash('sha256').update(JSON.stringify(body)).digest('hex');
          }
        }
      }
      if (p === '/internal/claude' && limitsLost) {
        // w11813: the limits did not reach the cell, so an account with one is not newly lent in this push. What the cell has
        // stays, and what is taken back still goes; the list differs from the whole one, so the next push sends that again.
        const had = this.lentIds.get(cell.id);
        const entries = (body as { entries: LentClaude[] }).entries;
        const go = entries.filter((e) => !had || had.has(e.id) || !limited!.has(e.kind === 'antigravity' ? `agy:${e.name}` : `token:${fingerprintOf(e.value)}`));
        if (go.length < entries.length) {
          this.log(`cell ${cell.id}: ${entries.length - go.length} newly lent account(s) held back until their limit reaches it`);
          body = { entries: go };
          text = createHash('sha256').update(JSON.stringify(body)).digest('hex');
        }
      }
      // Whole for the preferences: its answer lists every person's differing setting (w11685).
      const r = await this.call(cell, 'PUT', p, body, p === '/internal/user-prefs');
      if (r.status >= 200 && r.status < 300) {
        this.sent.set(key, { at: now, body: text });
        if (p === '/internal/account-state') this.noAccountStateRoute.delete(cell.id);
        if (p === '/internal/user-prefs') {
          this.noUserPrefsRoute.delete(cell.id);
          // w11685: whether the project took a changed setting, and which it holds another value of, so a setting that does
          // not reach a project shows in this portal's log (on 2026-12-27 nothing said why one had not).
          const a = parsed(r.body) as { changed?: unknown; kept?: unknown } | undefined;
          const kept = Array.isArray(a?.kept) ? a.kept.filter((x): x is string => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, 200)).join('; ') : '';
          if (a?.changed === true) this.log(`cell ${cell.id}: took the people's changed preferences`);
          if (kept !== (this.prefsKept.get(cell.id) ?? '')) {
            this.prefsKept.set(cell.id, kept);
            this.log(`cell ${cell.id}: ${kept ? `its own pool setting stays for ${kept} (set there; it follows the next change made on the main portal)` : "every pool setting is the main portal's again"}`);
          }
        }
        if (p === '/internal/project') {
          const n = (parsed(r.body) as { requestNumbers?: { from?: unknown; usedBefore?: unknown } } | undefined)?.requestNumbers;
          if (typeof n?.from === 'number' && typeof n.usedBefore === 'number') this.d.tookNumbers?.(cell.id, n.from, n.usedBefore);
        }
        if ('people' in body) this.delivered.set(cell.id, new Set((body as { people: { userId: string }[] }).people.map((x) => x.userId)));
        if (p === '/internal/claude') {
          this.noClaudeRoute.delete(cell.id);
          this.lentIds.set(cell.id, new Set((body as { entries: LentClaude[] }).entries.map((e) => e.id)));
          // w11813: sent before the accounts, the state gave a newly lent one its limit only: a cell drops the usage and marks of
          // an account it does not have yet. So it goes once more, now that the cell has them.
          const st = limited && this.d.accountState?.(cell);
          if (st) {
            this.sent.delete(`${cell.id} /internal/account-state`);
            bodies.push(['/internal/account-state', st, { hashBody: { claude: st.claude, agy: st.agy, weeklyCaps: st.weeklyCaps }, resendMs: ACCOUNT_LEASE_REFRESH_MS }]);
          }
          const s = (() => {
            try {
              return JSON.parse(r.body) as { added?: unknown[]; adopted?: unknown[]; rotated?: unknown[]; updated?: unknown[]; removed?: unknown[]; problems?: unknown[] };
            } catch {
              return {};
            }
          })();
          const n = (a: unknown) => (Array.isArray(a) ? a.length : 0);
          if (n(s.added) + n(s.adopted) + n(s.rotated) + n(s.updated) + n(s.removed) + n(s.problems))
            this.log(`cell ${cell.id}: lent Claude entries: ${n(s.added)} added, ${n(s.adopted)} taken over, ${n(s.rotated)} rotated, ${n(s.updated)} regranted, ${n(s.removed)} taken back, ${n(s.problems)} refused`);
        }
      } else if (r.status === 404 && (p === '/internal/account-state' || p === '/internal/user-prefs')) {
        // w10805: older cell does not support this additive broker route yet; log once and suppress until RESEND_MS or upgrade.
        this.sent.set(key, { at: now, body: text });
        const set = p === '/internal/account-state' ? this.noAccountStateRoute : this.noUserPrefsRoute;
        if (!set.has(cell.id)) {
          set.add(cell.id);
          this.log(`cell ${cell.id}: PUT ${p} answered 404 (cell runs code older than w10805; falling back gracefully)`);
        }
      } else {
        this.sent.delete(key);
        if (p === '/internal/account-state') limitsLost = !!limited;
        // Asked again with a probe before the next token goes (a cell that lost its key, or went back to older code).
        if (p === '/internal/claude') this.claudeReady.delete(cell.id);
        // The cell's answer only (names, never a value): the body sent is never logged.
        this.log(`cell ${cell.id}: PUT ${p} failed (${r.status || 'unreachable'}): ${r.body.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    }
  }
  // ---------------------------------------------------------------- S2c: a cell's notices and badge counts (§4.5, §4.9)

  /** Per cell, where the hub stands in its notice log. */
  private readonly noticeAt = new Map<string, { boot: string; seq: number }>();
  /** w10694: per cell, where the hub stands in its master-message outbox. */
  private readonly masterOutboxAt = new Map<string, { boot: string; seq: number }>();
  /** w10805: per cell, where the hub stands in its account-events outbox. */
  private readonly accountEventsAt = new Map<string, { boot: string; seq: number }>();
  /** w11810: when each cell last answered with what it used of each account. */
  private readonly useAskedAt = new Map<string, number>();
  /** w10694: settable handler for polled master-outbox messages (wired once MasterInbox exists). */
  onMasterMessage?: (id: string, name: string, msg: OutboxMasterMessage) => Promise<void> | void;
  /** w11643: each cell's mark of what waits there, as of its last counts. */
  private readonly waitsAt = new Map<string, string>();
  /** Per cell, its people's "waiting on you" counts, and when the hub got them. */
  private readonly badges = new Map<string, { at: number; counts: Record<string, number>; provider?: CellProviderReport }>();
  /** w8984: when each cell last did not answer its badge poll at all (unreachable, or a 502 to 504 in front of it). */
  private readonly downs = new Map<string, number>();
  /** w11540: whether each cell answered its last badge poll (any answer but a 502 to 504 in front of it). */
  private readonly answers = new Map<string, boolean>();
  /** The polls in flight, one per cell and kind: a slow cell never has two. */
  private readonly polling = new Set<string>();
  /** The last failure logged per cell and kind: a cell that is down is logged once, not every few seconds. */
  private readonly failing = new Map<string, string>();

  private pollFailed(key: string, why: string | undefined) {
    const was = this.failing.get(key);
    if (why === was) return;
    if (why === undefined) {
      this.failing.delete(key);
      this.log(`cell ${key}: answers again`);
    } else {
      this.failing.set(key, why);
      this.log(`cell ${key}: ${why.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }

  private async poll(kind: 'notices' | 'badge' | 'census' | 'master' | 'accounts' | 'ledger', only: string | undefined, each: (cell: CellTarget) => Promise<string | undefined>): Promise<void> {
    await Promise.all(
      this.d.projects.cells().filter((c) => only === undefined || c.id === only).map(async (cell) => {
        const key = `${cell.id} ${kind}`;
        if (this.polling.has(key)) return;
        this.polling.add(key);
        try {
          this.pollFailed(key, await each(cell));
        } finally {
          this.polling.delete(key);
        }
      }),
    );
  }

  /**
   * Ask every cell for the notices it fired since the last ask, and send them on (Notifier.relay through `relay`): with
   * the project's name, its page, and only to people with a grant to it, checked as they are sent. A hub that just
   * started learns where each log stands and sends none of what came before; a notice older than NOTICE_MAX_AGE_MS is
   * not sent.
   */
  pollNotices(): Promise<void> {
    return this.poll('notices', undefined, async (cell) => {
      const at = this.noticeAt.get(cell.id);
      const r = await this.call(cell, 'POST', '/internal/notices', at ? { boot: at.boot, after: at.seq } : {}, true);
      if (r.status !== 200) return `POST /internal/notices failed (${r.status || 'unreachable'})`;
      const a = checkNoticesAnswer(parsed(r.body));
      if (typeof a === 'string') return `POST /internal/notices: a bad answer: ${a}`;
      const name = this.d.projects.list().find((p) => p.id === cell.id)?.name ?? cell.id;
      const now = this.now();
      for (const n of a.notices) if (now - n.at < NOTICE_MAX_AGE_MS) this.d.relay?.(cell.id, relayedNotice(cell.id, name, n.notice), n.users);
      this.noticeAt.set(cell.id, { boot: a.boot, seq: a.seq });
      // w11643: a card opened or closed there: its counts are asked for now, not at the next 15 s poll.
      if (a.waits !== undefined && a.waits !== this.waitsAt.get(cell.id)) {
        const before = this.badges.get(cell.id);
        await this.pollBadges(cell.id);
        // Not when it failed, or a badge poll was under way already (it may have been answered before the change): the next
        // ask tries again.
        const now = this.badges.get(cell.id);
        if (now && now !== before) this.waitsAt.set(cell.id, a.waits);
      }
      return undefined;
    });
  }

  /**
   * w10694: Ask every cell for outbound project-orchestrator -> master-orchestrator messages queued since the last poll,
   * validate them, and pass each to `onMasterMessage` / `relayMaster`. Cells running an older release (404) are skipped
   * quietly until they update.
   */
  pollMasterOutbox(): Promise<void> {
    const handler = this.onMasterMessage ?? this.d.relayMaster;
    if (!handler) return Promise.resolve();
    return this.poll('master', undefined, async (cell) => {
      const at = this.masterOutboxAt.get(cell.id);
      const r = await this.call(cell, 'POST', '/internal/master-outbox', at ? { boot: at.boot, after: at.seq } : {}, true);
      if (r.status === 404) return undefined;
      if (r.status !== 200) return `POST /internal/master-outbox failed (${r.status || 'unreachable'})`;
      const a = checkMasterOutboxAnswer(parsed(r.body));
      if (typeof a === 'string') return `POST /internal/master-outbox: a bad answer: ${a}`;
      const name = this.d.projects.list().find((p) => p.id === cell.id)?.name ?? cell.id;
      this.masterOutboxAt.set(cell.id, { boot: a.boot, seq: a.seq });
      for (const m of a.messages) {
        try {
          await handler(cell.id, name, m);
        } catch (e) {
          this.log(`w10694: master-outbox relay from ${cell.id} (${m.id}) failed: ${(e as Error).message}`);
        }
      }
      return undefined;
    });
  }

  /**
   * w10805: Poll every cell for account events (markOut, markRefused, rateLimit) and live account occupancy
   * (POST /internal/account-events). Older cells returning 404 are skipped quietly.
   */
  pollAccountEvents(): Promise<void> {
    if (!this.d.onAccountEvents) return Promise.resolve();
    return this.poll('accounts', undefined, async (cell) => {
      const at = this.accountEventsAt.get(cell.id);
      const askUse = !!this.d.onUseReport && Date.now() - (this.useAskedAt.get(cell.id) ?? 0) >= USE_REPORT_EVERY_MS;
      const r = await this.call(cell, 'POST', '/internal/account-events', { ...(at ? { boot: at.boot, after: at.seq } : {}), ...(askUse ? { usage: true } : {}) }, true, askUse ? { maxBytes: USE_REPORT_MAX } : {});
      if (r.status === 404) {
        if (askUse) {
          this.useAskedAt.set(cell.id, Date.now());
          this.d.onUseReport?.(cell.id, undefined);
        }
        return undefined;
      }
      if (r.status !== 200) return `POST /internal/account-events failed (${r.status || 'unreachable'})`;
      const a = checkCellAccountEventsAnswer(parsed(r.body));
      if (typeof a === 'string') return `POST /internal/account-events: a bad answer: ${a}`;
      this.accountEventsAt.set(cell.id, { boot: a.boot, seq: a.seq });
      this.d.onAccountEvents?.(cell.id, a);
      if (askUse) {
        this.useAskedAt.set(cell.id, Date.now());
        this.d.onUseReport?.(cell.id, a.usage);
      }
      return a.poolAsks?.length ? this.settlePools(cell, a.poolAsks) : undefined;
    });
  }

  /**
   * w11736: the Account pool changes asked for in a project, each settled once (a repeated ask gets its first answer) and
   * answered with the preferences they led to. An answer that did not arrive goes again with the next poll, while it is asked.
   */
  private async settlePools(cell: CellTarget, asks: readonly PoolAsk[]): Promise<string | undefined> {
    if (!this.d.settlePool) return undefined;
    const now = this.now();
    for (const [k, v] of this.poolAnswers) if (now - v.at > RESEND_MS) this.poolAnswers.delete(k);
    const poolAnswers = asks.map((ask) => {
      const key = `${cell.id} ${ask.id}`;
      const answer = this.poolAnswers.get(key)?.answer ?? this.d.settlePool!(cell.id, ask);
      this.poolAnswers.set(key, { at: now, answer });
      return answer;
    });
    const { error } = await this.askPrefs(cell, { poolAnswers });
    return error && `PUT /internal/user-prefs with an Account pool answer: ${error}`;
  }

  /**
   * w11534: one exchange between the hub's ledger and the Final Factory cell's (server/peerLedger.ts), with no other cell:
   * their ids are their own. A cell that is down, or of a release without the call, leaves its requests not read here.
   */
  exchangeLedger(peer: PeerLedger, own: () => OwnLedger, /** w11545: the workers in both portals (server/splitWorkers.ts). */ split?: () => SplitWord): Promise<void> {
    return this.poll('ledger', undefined, async (cell) => {
      if (cell.id !== 'final-factory') return undefined;
      const r = await this.call(cell, 'POST', '/internal/ledger', { ...peer.message(own()), ...(split ? { split: split() } : {}) }, true);
      if (r.status !== 200) {
        peer.failed(r.status === 404 ? 'its release has no such call yet' : r.status ? `it answered ${r.status}` : 'it is unreachable');
        return `POST /internal/ledger failed (${r.status || 'unreachable'})`;
      }
      const bad = peer.take(parsed(r.body));
      return bad ? `POST /internal/ledger: a bad answer: ${bad}` : undefined;
    });
  }

  /** Ask every cell for its people's "waiting on you" counts (the tab bar's badges); `only`: one cell. */
  pollBadges(only?: string): Promise<void> {
    return this.poll('badge', only, async (cell) => {
      const r = await this.call(cell, 'POST', '/internal/badge', {}, true);
      const silent = r.status === 0 || (r.status >= 502 && r.status <= 504);
      this.answers.set(cell.id, !silent);
      if (silent) this.downs.set(cell.id, this.now());
      else this.downs.delete(cell.id);
      if (r.status !== 200) {
        this.badges.delete(cell.id);
        return `POST /internal/badge failed (${r.status || 'unreachable'})`;
      }
      const answer = parsed(r.body);
      const counts = checkBadgeAnswer(answer);
      if (typeof counts === 'string') return `POST /internal/badge: a bad answer: ${counts}`;
      this.badges.set(cell.id, { at: this.now(), counts, provider: checkCellProvider((answer as { provider?: unknown }).provider) });
      return undefined;
    });
  }

  // ---------------------------------------------------------------- S4: the machine census (§6)

  /**
   * Send every cell the machine census (PUT /internal/census), built per cell by `bodyFor` from the logins of its own
   * people: machine facts and every project's agent counts, with only those people's grants and project names. A cell
   * that does not answer is logged once, as the polls are.
   */
  pushCensus(bodyFor: (cell: string, people: string[]) => unknown): Promise<void> {
    return this.poll('census', undefined, async (cell) => {
      const r = await this.call(cell, 'PUT', '/internal/census', bodyFor(cell.id, this.peopleOf(cell.id).map((p) => p.userId)));
      return r.status >= 200 && r.status < 300 ? undefined : `PUT /internal/census failed (${r.status || 'unreachable'})`;
    });
  }

  /** w8984: whether the cell `id` did not answer its last badge poll, lately: its project is not running (its tab says so). */
  downOf(id: string): boolean {
    const at = this.downs.get(id);
    return at !== undefined && this.now() - at <= BADGE_MAX_AGE_MS;
  }

  /** w11540: whether the cell `id` answered its last badge poll; undefined while it has not been asked. */
  answering(id: string): boolean | undefined {
    return this.answers.get(id);
  }

  /** How many things wait on `user` in the cell `id`, as it last said; undefined when it has not said lately. */
  badgeOf(id: string, user: string): number | undefined {
    const b = this.badges.get(id);
    if (!b || this.now() - b.at > BADGE_MAX_AGE_MS) return undefined;
    return b.counts[user.toLowerCase()] ?? 0;
  }

  /** w11558: FFBox as the cell `id` last said it; undefined when it has not said lately, or cannot (an older release). */
  providerOf(id: string): CellProviderReport | undefined {
    const b = this.badges.get(id);
    return b && this.now() - b.at <= BADGE_MAX_AGE_MS ? b.provider : undefined;
  }

  /**
   * w10801: Ask a cell to trigger an immediate `--only <cell>` update-all roll (POST /internal/cell-update).
   * A cell older than w10801 has no such call and says so (`oldCell`; its scheduled updater still rolls it). Any other
   * refusal, a 404 for another reason included, is logged with its status and the cell's own reason (w10938).
   */
  async triggerCellUpdate(cellId: string, opts: { sha?: string; immediate?: boolean } = {}): Promise<{ ok: boolean; status: number; body: string; oldCell?: boolean }> {
    const cell = this.d.projects.cellOf(cellId);
    if (!cell) return { ok: false, status: 404, body: 'no cell' };
    // It has no updater to start (w11189): asked, it can only answer "updater not found".
    if (cell.hubRelease) return { ok: false, status: 409, body: `${cell.id} runs the hub's own release: each verified deploy restarts it onto the new one` };
    const body = { ...(opts.sha ? { sha: opts.sha } : {}), immediate: opts.immediate ?? true };
    const r = await this.call(cell, 'POST', '/internal/cell-update', body, true);
    if (r.status >= 200 && r.status < 300) {
      this.log(`cell ${cell.id}: triggered on-demand cell update${opts.sha ? ` for ${opts.sha.slice(0, 9)}` : ''}`);
      return { ok: true, status: r.status, body: r.body };
    }
    const error = (parsed(r.body) as { error?: unknown } | undefined)?.error;
    if (r.status === 404 && error === NO_SUCH_CALL) {
      this.log(`cell ${cell.id}: POST /internal/cell-update answered 404 (cell runs code older than w10801; scheduled updater will roll it)`);
      return { ok: false, status: 404, body: r.body, oldCell: true };
    }
    this.log(`cell ${cell.id}: POST /internal/cell-update failed (${r.status || 'unreachable'}): ${(typeof error === 'string' ? error : r.body).replace(/\s+/g, ' ').slice(0, 400)}`);
    return { ok: false, status: r.status, body: r.body };
  }

  /** w10801: Trigger an immediate update on every project cell with its own updater (called right after a hub deploy verifies). */
  async triggerAllCellUpdates(opts: { sha?: string; immediate?: boolean } = {}): Promise<Array<{ id: string; ok: boolean; status: number; body: string }>> {
    return Promise.all(
      this.d.projects
        .cells()
        .filter((cell) => !cell.hubRelease)
        .map(async (cell) => ({
          id: cell.id,
          ...(await this.triggerCellUpdate(cell.id, opts)),
        })),
    );
  }

  /**
   * w11189: after a verified deploy, read (never ask for) that each hub-release cell came back on the hub's commit, and log
   * one line per cell: on it, or still not on it when the wait ends, with what it last answered.
   */
  async confirmHubReleaseCells(sha: string, opts: { everyMs?: number; waitMs?: number } = {}): Promise<Array<{ id: string; ok: boolean }>> {
    const until = Date.now() + (opts.waitMs ?? RELEASE_WAIT_MS);
    const want = sha.toLowerCase();
    return Promise.all(
      this.d.projects
        .cells()
        .filter((cell) => cell.hubRelease)
        .map(async (cell) => {
          for (;;) {
            const r = await this.call(cell, 'GET', '/api/health', {}, true);
            const commit = r.status === 200 ? (parsed(r.body) as { commit?: unknown } | undefined)?.commit : undefined;
            if (typeof commit === 'string' && commit.startsWith(want)) {
              this.log(`cell ${cell.id}: runs the hub's release, now on ${commit.slice(0, 9)} like the hub`);
              return { id: cell.id, ok: true };
            }
            if (Date.now() >= until) {
              const last = typeof commit === 'string' ? `it is on ${commit.slice(0, 9)}` : r.status === 200 ? 'it names no commit' : `it does not answer (${r.status || r.body.slice(0, 200)})`;
              this.log(`cell ${cell.id}: runs the hub's release but did not come to ${want.slice(0, 9)} after the deploy: ${last} (fffctl cell status ${cell.id})`);
              return { id: cell.id, ok: false };
            }
            await new Promise<void>((resolve) => void setTimeout(resolve, opts.everyMs ?? RELEASE_CHECK_MS).unref());
          }
        }),
    );
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
