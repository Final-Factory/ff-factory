import { at, atOrHub, BASE, hub, isHubPath, onBaseChange, socketUrl } from './base';
import { SOCKET_PING_MS } from '../../shared/types';
import type { ProjectPool } from '../../shared/poolChoices';
import type { CellStartView, ModelListView, ModelTiers } from '../../shared/types';
import type { AnyModelList, CatalogModel } from '../../shared/modelPriority';
import { SOCKET_CLOSE_RESTART, SOCKET_CONNECT_TIMEOUT_MS, SOCKET_SPARE_MAX_MS, socketBackoffMs, socketConnectTimeoutMs, socketRetryAfterSpareClosedMs, socketSlowAfterFailure, socketSpareExpired, socketVerdict, socketWakeAction } from '../../shared/socketPolicy';
import type {
  Report,
  ReportHit,
  AppSettings,
  TimersAnswer,
  AppState,
  CreateSandboxRequest,
  DelegationRequest,
  ImageFile,
  ImageInput,
  Machine,
  NotifyPrefs,
  IntakeGroups,
  LiveKnob,
  LiveKnobRequest,
  LiveMaterialKnobs,
  MaxEvent,
  MaxInboundChannel,
  MaxInboundItem,
  ProviderConversation,
  ProviderConversationView,
  ProviderIntakeEvent,
  PermissionMode,
  SearchHit,
  ServerEvent,
  SessionInfo,
  StandingAgent,
  StandingAgentInput,
  StartSessionRequest,
  TranscriptEvent,
  VaultEntryMeta,
  VaultLending, ProjectLimitAccount,
  VaultShare,
  VaultView,
  AgySignInView,
  AgyAccountHealth,
  WorkPriority,
  UserRole,
} from '../../shared/types';
import type { ForMe } from '../../shared/forMe';
import type { TranscribeRequest, TranscribeResult, VoiceStatus } from '../../shared/voice';
import type { SpendReportReply, SpendRequestReply, SpendSummaryReply } from '../../shared/spend';
import type { CiScoreboardReply, MainBreakSummary, MainRunState } from '../../shared/ciMetrics';

export class UnauthorizedError extends Error {
  constructor() {
    super('Not logged in');
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Called whenever any request comes back 401, so the app can flip to the login screen. */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}
/** For requests made outside request() (the attachment uploader's XMLHttpRequest). */
export const notifyUnauthorized = () => onUnauthorized();

/** w8913: the portal's answer to a login with no grant to this page's project (server/index.ts, the /api gate). */
export const NO_ACCESS = 'no access to this project';
/** Called when a request comes back 403 NO_ACCESS: the login is good, but not for this project. */
let onNoAccess: () => void = () => {};
export function setNoAccessHandler(fn: () => void) {
  onNoAccess = fn;
}

/** w8913: the hub's answer for a project that does not exist or that this login holds no grant to (§4.2, F15). */
export const NO_PROJECT = 'no such project';
/**
 * w8913: called when this page's project does not answer: its cell is not running (the hub's 502, 503 or 504), or the
 * hub holds no proxy for it yet. Only on a cell's page; Final Factory's page is the hub itself.
 */
let onProjectDown: (opening: boolean) => void = () => {};
/** w8913: the hub's answer while a project's cell has not heard of this login yet: the page waits, it never signs in again. */
export const GETTING_READY = 'project getting ready';
export function setProjectDownHandler(fn: (opening: boolean) => void) {
  onProjectDown = fn;
}

/** A promise that never settles: the answer to a read the page no longer wants (it moved to another project). */
const never = <T>(): Promise<T> => new Promise<T>(() => {});

/** w8913: aborted when the page moves to another project, so a megabyte state of the last one stops downloading. */
let switchCtl = new AbortController();
const switchSignal = () => switchCtl.signal;
onBaseChange(() => {
  switchCtl.abort();
  switchCtl = new AbortController();
});

/** Either signal aborts; the timeout alone on a browser without AbortSignal.any (Safari before 17.4). */
function oneSignal(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (!a || !b) return a ?? b;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([a, b]) : a;
}

/** `path`: built with at() (this page's project) or hub() (the hub's own routes), web/src/base.ts. */
async function request<T>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean; timeoutMs?: number } = {}): Promise<T> {
  // A call to the hub's own routes from a cell's page says nothing about the cell: a refusal there does not close the page.
  const mine = !BASE || path.startsWith(`${BASE}/`);
  // w8913: a read of this project's that is still on its way when the page switches to another project is dropped: it
  // never settles, so no caller lays one project's answer on the next one's page (a write still goes: it was sent).
  const from = BASE;
  const scoped = BASE ? mine : !isHubPath(path);
  const switched = () => scoped && BASE !== from;
  const signal = oneSignal(opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined, scoped && method === 'GET' ? switchSignal() : undefined);
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      keepalive: opts.keepalive,
      signal,
      credentials: 'same-origin',
      // Every write is JSON, even an empty one: the server refuses other content types (CSRF).
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch (e) {
    if (switched()) return never();
    throw e;
  }
  if (switched()) return never();
  if (res.status === 401) {
    if (path !== hub('/api/login')) onUnauthorized();
    throw new UnauthorizedError();
  }
  const text = await res.text().catch((e: unknown) => {
    if (switched()) return '';
    throw e;
  });
  if (switched()) return never();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    if (data && typeof data === 'object' && 'error' in data) msg = String((data as { error: unknown }).error);
    if (res.status === 403 && msg === NO_ACCESS) {
      if (mine) onNoAccess();
    } else if (BASE && mine && res.status === 404 && msg === NO_PROJECT) onNoAccess();
    else if (BASE && mine && res.status >= 502 && res.status <= 504) onProjectDown(msg === GETTING_READY);
    else if (typeof data === 'string' && data) msg = data.slice(0, 300);
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

const enc = encodeURIComponent;

/** w8913: a project as one person's tab bar shows it (server/projects.ts ProjectTab). */
export type ProjectTab = { id: string; name: string; role: UserRole; path: string; waiting?: number; down?: boolean };
/** Who this login is: role absent when it holds no grant to this page's project; projects, the ones it may enter. */
export type Me = { username?: string; displayName?: string; role?: UserRole; admin?: boolean; projects?: ProjectTab[] };
/** A login with every grant (server/auth.ts AccountInfo). */
export type Account = { userId: string; displayName: string; admin: boolean; portal: boolean; projects: Record<string, UserRole> };
export type AdminProject = { id: string; name: string; builtIn?: true; archived?: true; cell?: { port?: number; url?: string; machine?: string }; importLogins?: boolean; machines?: Record<string, { cap?: number; reserve?: number; profile?: 'light' | 'full'; lapsed?: boolean; pendingAssign?: boolean; leaving?: boolean }> };
/** w8913 S2c: a cell's request root has not taken yet, and root's last answer. */
export type CellState = { pending?: 'create' | 'archive' | 'start'; last?: { action: 'create' | 'archive' | 'start'; ok: boolean; error?: string; at: string } };
/** w8986: an enrolled computer, and why it cannot take a project now (offline, no child daemons). */
export type EnrolledMachine = { id: string; refusal?: string };
/** w11573: what a project being disconnected from a computer still runs there; `force`: the computer can end it now. */
export type ProjectLeaving = { since?: string; running?: { id: string; sandbox?: string; what: string }[]; force?: true };
/** links: until when a one-time link made off the page (a CLI, an orchestrator) waits here for the admin to send on (w10947). */
export type PeopleView = { people: Account[]; links?: Record<string, number>; projects: AdminProject[]; leaving?: Record<string, Record<string, ProjectLeaving>>; cells?: Record<string, CellState>; machines?: EnrolledMachine[]; ownerMachines?: OwnerMachinesSetting };
/** w11546: whether project owners connect computers to their own project, and whose each computer is (server/ownerMachines.ts). */
export type OwnerMachinesMode = 'off' | 'own' | 'all';
export type OwnerMachinesSetting = { mode: OwnerMachinesMode; owners: Record<string, string> };
/** w11546: a computer as a project's owner sees it: theirs to use, what the project has there, and the room others leave. */
export type ProjectComputer = { id: string; name?: string; online: boolean; usable: boolean; share?: { cap: number; reserve: number; profile?: 'light' | 'full'; lapsed?: true; pendingAssign?: true; leaving?: true }; running?: ProjectLeaving['running']; room?: { slots: number; maxCap: number; maxReserve: number }; refusal?: string };
export type ProjectComputers = { on: boolean; profile?: 'light' | 'full'; machines: ProjectComputer[] };

/** One of a machine's sandboxes (the portal holds none itself, w510; a machine alone, its main clone, is refused, w536). */
export type BranchTarget = { machine: string; sandbox?: string };
/** A join code for a new PC (w1592, server/index.ts POST /api/machines/join): shown once, with the installer that carries it. */
export interface JoinAnswer {
  machine: Machine;
  code: string;
  last4: string;
  expiresAt: string;
  tailnetName: string;
  limits: { maxSandboxes?: number; maxAgentsPerSandbox?: number; maxUnity?: number };
  portalUrl: string;
  page: string;
  windowsCommand: string;
  unixCommand: string;
  installer?: { name: string; text: string };
}

/** A browser that asked to sign in, or was approved for a login (device approval, docs/identity.md; owners too since w5524). */
export interface DeviceInfo {
  id: string;
  username: string;
  displayName: string;
  status: 'pending' | 'approved' | 'denied';
  label: string;
  userAgent: string;
  ip: string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  lastSeenAt?: string;
  /** An owner's login let in by ownerDeviceApproval "advisory" that enforce would have held. */
  advisory?: boolean;
}

/** A login owner device approval held, refused or (advisory) would have (w5524). */
export interface DeviceLogInfo {
  at: string;
  username: string;
  displayName: string;
  device: string;
  label: string;
  ip: string;
  userAgent: string;
  mode: 'off' | 'advisory' | 'enforce';
  outcome: 'would-need-approval' | 'would-be-refused' | 'held' | 'refused';
}

export interface DevicesView {
  deviceApproval: 'off' | 'members';
  ownerDeviceApproval: 'off' | 'advisory' | 'enforce';
  devices: DeviceInfo[];
  /** This browser's own device record, if it has one. */
  current?: string;
  log: DeviceLogInfo[];
}

export const api = {
  /** pending: the password was right, but this browser waits for an owner's approval (HTTP 202, no session). */
  login: (username: string, password: string) => request<{ username?: string; pending?: boolean; error?: string }>('POST', hub('/api/login'), { username, password }),
  devices: () => request<DevicesView>('GET', hub('/api/devices')),
  decideDevice: (id: string, action: 'approve' | 'deny' | 'revoke') => request<{ devices: DeviceInfo[] }>('POST', hub(`/api/devices/${encodeURIComponent(id)}/${action}`)),
  logout: () => request<unknown>('POST', hub('/api/logout')),
  /** `timeoutMs`: give up after it (the socket's failure check, w5318); absent, wait as long as the browser does. */
  state: (timeoutMs?: number) => request<AppState>('GET', at('/api/state'), undefined, { timeoutMs }),
  /** Who this login is (w6336: the socket's failure check once the page has a state; 401 when signed out). */
  me: (timeoutMs?: number) => request<Me>('GET', at('/api/me'), undefined, { timeoutMs }),
  /** The hub's own view of this login (w8913): the same from every tab, for a cell's page its cell cannot answer. */
  hubMe: () => request<Me>('GET', hub('/api/me')),
  /** The projects this login can open, for the tab bar (w8913, server/projects.ts tabsFor). */
  /** `user`: the login the hub answered, which the page keeps the bar's copy under (shared/tabsCopy.ts, w8938). */
  projects: () => request<{ projects: ProjectTab[]; current: string; admin?: boolean; portal?: boolean; portalWaiting?: number; mark?: string; user?: string }>('GET', hub('/api/projects')),
  /** w11643: a mark that moves when a count on the tab bar may have (cheap: asked every few seconds). */
  projectsMark: () => request<{ mark: string }>('GET', hub('/api/projects/waiting')),
  /** w8913 (docs/multi-project.md): the people of every project and their grants; admins only (403 otherwise). */
  people: () => request<PeopleView>('GET', hub('/api/admin/people')),
  /** A new login with its grants; the answer carries a one-time link to set its password. */
  addPerson: (p: { username: string; displayName?: string; admin?: boolean; projects: Record<string, UserRole> }) =>
    request<{ person: Account; link: string; expires: number }>('POST', hub('/api/admin/people'), p),
  updatePerson: (username: string, p: { displayName?: string; admin?: boolean; portal?: boolean; projects?: Record<string, UserRole> }) =>
    request<{ person: Account }>('PUT', hub(`/api/admin/people/${enc(username)}`), p),
  /** w8913 S2c: the admin adds a project (its cell is made on the VM), renames, archives or brings one back. */
  addProject: (p: { id: string; name: string; url?: string; machine?: string }) => request<{ project: AdminProject; warning?: string }>('POST', hub('/api/admin/projects'), p),
  /** w8913 S5a: bring in the logins a portal from another computer had (with their passwords), now. */
  importLogins: (id: string) => request<{ import: { added: string[]; kept: { username: string; why: string }[]; refused: { username: string; why: string }[] } }>('POST', hub(`/api/admin/projects/${enc(id)}/import-logins`)),
  /** w11544: whether an owner can start this project's stopped portal, and the start itself. */
  projectStart: (id: string) => request<CellStartView>('GET', hub(`/api/projects/${enc(id)}/start`)),
  startProject: (id: string) => request<CellStartView>('POST', hub(`/api/projects/${enc(id)}/start`)),
  updateProject: (id: string, p: { name?: string; archived?: boolean }) => request<{ project: AdminProject }>('PUT', hub(`/api/admin/projects/${enc(id)}`), p),
  // w8913 S3: a machine assigned to a project (its child daemon starts there) with its cap and reserve, or unassigned.
  assignMachine: (id: string, machine: string, share: { cap?: number; reserve?: number; profile?: 'light' | 'full' }) => request<{ project: AdminProject; warning?: string; pendingAssign?: boolean }>('PUT', hub(`/api/admin/projects/${enc(id)}/machines/${enc(machine)}`), share),
  unassignMachine: (id: string, machine: string, force = false) => request<{ project: AdminProject; warning?: string; leaving?: boolean }>('DELETE', hub(`/api/admin/projects/${enc(id)}/machines/${enc(machine)}${force ? '?force=1' : ''}`)),
  projectComputers: (id: string) => request<ProjectComputers>('GET', hub(`/api/admin/projects/${enc(id)}/machines`)),
  setOwnerMachines: (body: { mode?: OwnerMachinesMode; owners?: Record<string, string | null> }) => request<{ ownerMachines: OwnerMachinesSetting }>('PUT', hub('/api/admin/owner-machines'), body),
  personLink: (username: string) => request<{ link: string; expires: number }>('POST', hub(`/api/admin/people/${enc(username)}/link`)),
  waitingLink: (username: string) => request<{ link: string; expires: number }>('GET', hub(`/api/admin/people/${enc(username)}/link`)),
  /** w5907: sessions the page's state left out (older finished ones), by id; unknown ids are left out of the answer. */
  sessions: (ids: string[]) => request<SessionInfo[]>('GET', at(`/api/sessions?ids=${ids.map(enc).join(',')}`)),
  // What work costs (w859, docs/spend.md): each request's cost, one request in full, and the analysis.
  spendSummary: () => request<SpendSummaryReply>('GET', at('/api/spend/summary')),
  /** Reports (w2541, docs/reports.md): search them with every filter, and read one at a revision (the latest by default). */
  searchReports: (f: { q?: string; kind?: string; request?: string; person?: string; since?: string; until?: string; all?: string }) =>
    request<ReportHit[]>('GET', at(`/api/reports/search?${new URLSearchParams(Object.entries(f).filter((e): e is [string, string] => !!e[1]))}`)),
  report: (id: string, rev?: number) => request<Report>('GET', at(`/api/reports/${encodeURIComponent(id)}${rev ? `?rev=${rev}` : ''}`)),
  spendRequest: (id: string) => request<SpendRequestReply>('GET', at(`/api/spend/request/${encodeURIComponent(id)}`)),
  spendReport: (days = 7, top = 10) => request<SpendReportReply>('GET', at(`/api/spend/report?days=${days}&top=${top}`)),
  ciScoreboard: (o: { repo?: string; days?: number; compareDate?: string; comparePr?: number; compareDays?: number; includeRetired?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (o.repo) q.set('repo', o.repo);
    if (o.days) q.set('days', String(o.days));
    if (o.compareDate) q.set('compareDate', o.compareDate);
    if (o.comparePr) q.set('comparePr', String(o.comparePr));
    if (o.compareDays) q.set('compareDays', String(o.compareDays));
    if (o.includeRetired) q.set('includeRetired', '1');
    return request<CiScoreboardReply>('GET', at(`/api/ci-metrics/scoreboard?${q.toString()}`));
  },
  ciBreaks: (repo = 'ffu', days = 7) =>
    request<{ repo: string; days: number; breaks: MainBreakSummary[]; mainRun?: MainRunState }>('GET', at(`/api/ci-metrics/breaks?repo=${encodeURIComponent(repo)}&days=${days}`)),
  ciAddMarker: (body: { repo: string; at?: string; pr?: number; request?: string; label: string }) =>
    request<{ id: number; repo: string; at: string; pr: number | null; request: string | null; label: string }>('POST', at('/api/ci-metrics/markers'), body),
  // FFBox, as its connector reported it (docs/ffbox-integration.md): newest first.
  providerConversations: (limit = 100) => request<ProviderConversation[]>('GET', at(`/api/providers/ffbox/conversations?limit=${limit}`)),
  providerIntake: (limit = 200) => request<ProviderIntakeEvent[]>('GET', at(`/api/providers/ffbox/intake?limit=${limit}`)),
  providerConversation: (id: string, offset = 0) => request<ProviderConversationView>('GET', at(`/api/providers/ffbox/conversation/${encodeURIComponent(id)}?offset=${offset}&limit=10`)),
  providerSignatures: () => request<IntakeGroups>('GET', at('/api/providers/ffbox/signatures')),
  // Max, the Discord bot (docs/max.md): what agents did as Max, and a read-only look at a few channels.
  maxActivity: (limit = 200) => request<MaxEvent[]>('GET', at(`/api/max/activity?limit=${limit}`)),
  maxInbound: () => request<(MaxInboundChannel & { items: MaxInboundItem[] })[]>('GET', at('/api/max/inbound')),
  maxSeen: (alias: string) => request<{ ok: boolean }>('POST', at(`/api/max/inbound/${encodeURIComponent(alias)}/seen`)),
  refreshUsage: () => request<{ started: boolean; machines: number; cleared?: string[] }>('POST', at('/api/usage/refresh')),
  ...vaultApi('page'),
  maxRefresh: () => request<{ ok: boolean; note?: string }>('POST', at('/api/max/refresh')),
  events: (sessionId: string, limit = 500) =>
    request<TranscriptEvent[]>('GET', at(`/api/sessions/${enc(sessionId)}/events?limit=${limit}`)),
  /** `note` is set for a standing agent: what the message did (started a run, joined one, waited). */
  /**
   * `clientId` names this send: the same id again (a retry after no answer) is the same message, which the server takes once (w893).
   * A text-only message goes with keepalive, so a page that reloads or closes right after sending does not cancel it.
   */
  sendMessage: (sessionId: string, text: string, images?: ImageInput[], attachments?: string[], replyTo?: number, clientId?: string, voice?: boolean) =>
    request<{ note?: string }>(
      'POST',
      at(`/api/sessions/${enc(sessionId)}/message`),
      { text, ...(images?.length ? { images } : {}), ...(attachments?.length ? { attachments } : {}), ...(replyTo !== undefined ? { replyTo } : {}), ...(clientId ? { clientId } : {}), ...(voice ? { voice: true } : {}) },
      { keepalive: !images?.length && text.length < 20_000 },
    ),
  /** Click option `choice` of a question with buttons (ask_person, w1397): sent as your own reply to it. Refused once it is answered. */
  answer: (sessionId: string, seq: number, choice: number, attachments?: string[]) =>
    request<{ duplicate?: boolean }>('POST', at(`/api/sessions/${enc(sessionId)}/answer`), { seq, choice, ...(attachments?.length ? { attachments } : {}), clientId: crypto.randomUUID() }),
  /** React to a message of your orchestrator chat with an emoji (w866), or take the reaction back (on: false). */
  react: (sessionId: string, seq: number, emoji: string, on = true) => request<{ changed: boolean }>('POST', at(`/api/sessions/${enc(sessionId)}/react`), { seq, emoji, on }),
  /** Compact an orchestrator's conversation now (w518): what `/compact [focus]` typed in its chat does. */
  compact: (sessionId: string, instructions?: string) => request<{ note?: string }>('POST', at(`/api/sessions/${enc(sessionId)}/compact`), instructions ? { instructions } : {}),
  // Attachments (docs/attachments.md): an upload starts here; web/src/upload.ts sends the chunks.
  beginAttachment: (name: string, size: number) => request<{ uploadId: string; name: string; size: number; received: number; chunkBytes: number }>('POST', at('/api/attachments'), { name, size }),
  attachmentUpload: (uploadId: string) => request<{ received: number; size: number }>('GET', at(`/api/attachments/uploads/${enc(uploadId)}`)),
  cancelAttachment: (uploadId: string) => request<unknown>('DELETE', at(`/api/attachments/uploads/${enc(uploadId)}`)),
  push: () => request<{ publicKey: string; subscriptions: { endpoint: string; device: string; prefs: NotifyPrefs }[] }>('GET', hub('/api/push')),
  pushSubscribe: (subscription: PushSubscriptionJSON, prefs: NotifyPrefs) => request<{ prefs: NotifyPrefs }>('POST', hub('/api/push/subscribe'), { subscription, prefs }),
  pushPrefs: (endpoint: string, prefs: Partial<NotifyPrefs>) => request<{ prefs: NotifyPrefs }>('POST', hub('/api/push/prefs'), { endpoint, prefs }),
  pushUnsubscribe: (endpoint: string) => request<unknown>('POST', hub('/api/push/unsubscribe'), { endpoint }),
  pushTest: (endpoint?: string) => request<{ delivered: number }>('POST', hub('/api/push/test'), { endpoint }),
  switchBranch: (target: BranchTarget, branch: string, createFrom?: string) =>
    request<{ note: string }>(
      'POST',
      at(`/api/machines/${enc(target.machine)}${target.sandbox ? `/sandboxes/${enc(target.sandbox)}` : ''}/switch-branch`),
      { branch, createFrom },
    ),
  /** Close a banner about these events for the signed-in person (shared/dismissals.ts). */
  dismissEvents: (keys: string[]) => request<AppSettings>('POST', at('/api/dismiss'), { keys }),
  setSettings: (patch: Partial<AppSettings>) => request<AppSettings>('POST', at('/api/settings'), patch),
  /** w11685: where a project keeps another Account pool setting (main portal), and the click that makes it follow. */
  poolProjects: () => request<{ projects: ProjectPool[] }>('GET', at('/api/pool-projects')),
  followPool: (ask: { project?: string; here: string; main: string }) => request<AppSettings>('POST', at('/api/pool-follow'), ask),
  /** Whose Claude pool the signed-in person's work runs on (w1717): a user id, or "self". */
  setPool: (from: string) => request<AppSettings>('POST', at('/api/settings'), { pool: from }),
  /** The signed-in person's default Claude model and Antigravity model (w8628): "auto" or a choice of server/modelPrefs.ts. */
  setDefaultModel: (b: { model?: string; geminiModel?: string }) => request<AppSettings>('POST', at('/api/settings'), b),
  /** w9100: the model catalog and the signed-in person's model lists, with what each picks now (shared/modelPriority.ts). */
  getModels: () => request<{ catalog: CatalogModel[]; lists: Partial<Record<AnyModelList, ModelListView>> }>('GET', at('/api/models')),
  /** w9100: set one model list: its tiers, or null for Auto. The dispatcher's is an owner's. */
  setModelList: (kind: AnyModelList, tiers: ModelTiers | null) => request<AppSettings>('POST', at('/api/settings'), { modelList: { kind, tiers } }),
  search: (q: { q: string; sandbox?: string; machine?: string; agent?: string; since?: string; until?: string }) =>
    request<{ hits: SearchHit[]; scanned: number; ms: number }>('GET', at(`/api/search?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][])}`)),
  eventsFrom: (sessionId: string, seq: number) => request<TranscriptEvent[]>('GET', at(`/api/sessions/${enc(sessionId)}/events?from=${seq}`)),
  screenshots: (place: { sandbox: string } | { machine: string }) => request<ImageFile[]>('GET', at(`/api/screenshots?${new URLSearchParams(place)}`)),
  renameSession: (sessionId: string, title: string) => request<{ title: string }>('POST', at(`/api/sessions/${enc(sessionId)}/title`), { title }),
  /** Mark messages from other people read in your own chat (w1546): these ids (never "all", which could take one that just came). */
  readPersonMessages: (sessionId: string, ids: string[]) => request<{ cleared: number }>('POST', at(`/api/sessions/${enc(sessionId)}/person-messages/read`), { ids }),
  /** Answer one of them straight to its sender (w1831): sent as message_person sends, and shown in your chat as your message. */
  replyToPerson: (sessionId: string, id: string, text: string, clientId: string) =>
    request<{ to?: string; duplicate?: true }>('POST', at(`/api/sessions/${enc(sessionId)}/person-messages/reply`), { id, text, clientId }),
  interrupt: (sessionId: string) => request<unknown>('POST', at(`/api/sessions/${enc(sessionId)}/interrupt`)),
  permission: (sessionId: string, requestId: string, allow: boolean, message?: string) =>
    request<unknown>('POST', at(`/api/sessions/${enc(sessionId)}/permission`), { requestId, allow, message }),
  setMode: (sessionId: string, mode: PermissionMode) =>
    request<unknown>('POST', at(`/api/sessions/${enc(sessionId)}/mode`), { mode }),
  startSession: (req: StartSessionRequest) => request<SessionInfo>('POST', at('/api/sessions'), req),
  deleteSession: (sessionId: string) => request<unknown>('DELETE', at(`/api/sessions/${enc(sessionId)}`)),
  /** A fresh conversation: your own orchestrator's (the default), your portal orchestrator's, or the dispatcher's (owner only). */
  resetOrchestrator: (which: 'mine' | 'dispatcher' | 'portal' = 'mine') => request<{ id: string }>('POST', at('/api/orchestrator/reset'), { which }),
  // An orchestrator's timers (docs/orchestrators.md "Timers"): your own orchestrator's, and the dispatcher's for owners.
  timers: (sessionId: string) => request<TimersAnswer>('GET', at(`/api/timers/${encodeURIComponent(sessionId)}`)),
  timerAction: (sessionId: string, timerId: string, action: 'pause' | 'resume' | 'cancel') =>
    request<TimersAnswer>('POST', at(`/api/timers/${encodeURIComponent(sessionId)}/${encodeURIComponent(timerId)}`), { action }),
  /** The intake (docs/intake.md): a person approves or declines a Discord or FFBox request. */
  approveWork: (id: string) => request<{ id: string; status: string }>('POST', at(`/api/work/${encodeURIComponent(id)}/approve`), {}),
  ledgerCleanup: () => request<{ summary: string }>('POST', at('/api/ledger/cleanup'), {}),
  intakePoll: () => request<{ ok: boolean; note?: string }>('POST', at('/api/intake/poll'), {}),
  /** The Intake tab's nightly chips (w903): flip intake.nightly.enabled ("enabled") or the nightly run's enabled flag ("run"). */
  toggleNightly: (which: 'enabled' | 'run' | 'review', on: boolean) => request<{ key: string; before: boolean; after: boolean }>('POST', at('/api/intake/nightly/toggle'), { which, on }),
  /** A request's priority (w2049): frantic (w4620, named release until w4710), urgent, high, normal or low. */
  setWorkPriority: (id: string, priority: WorkPriority) => request<{ id: string; priority: WorkPriority }>('POST', at(`/api/work/${encodeURIComponent(id)}/priority`), { priority }),
  /** w5577: a hand-up's card: file its follow-ups (through the viewer's own orchestrator) or drop them. */
  fileHandUps: (id: string) => request<{ id: string; text: string; left: number }>('POST', at(`/api/work/${encodeURIComponent(id)}/handups/file`), {}),
  undoCardReview: (id: string, doneAt: string) => request<{ id: string; text: string }>('POST', at(`/api/work/${encodeURIComponent(id)}/card-review/undo`), { at: doneAt }),
  dropHandUps: (id: string, note?: string) => request<{ id: string; status: string }>('POST', at(`/api/work/${encodeURIComponent(id)}/handups/drop`), { note }),
  declineWork: (id: string, note?: string) => request<{ id: string; status: string }>('POST', at(`/api/work/${encodeURIComponent(id)}/decline`), { note }),
  /** A sandbox on this host's own daemon (docs/beast-machine.md), which is making it; the portal holds none itself (w510). */
  createSandbox: (req: CreateSandboxRequest) => request<{ machine: string; id: string; note: string }>('POST', at('/api/sandboxes'), req),
  addMachine: (req: { id: string; host?: string; portalUrl?: string; repoPath?: string; appDir?: string; unityEditorRoot?: string; unityPath?: string; tempDir?: string }) =>
    request<Machine>('POST', at('/api/machines'), req),
  /** The tailnet device this browser is on (w1592), to name a PC added from its own browser. */
  joinDevice: () => request<{ name?: string; machine?: string }>('GET', at('/api/machines/join/device')),
  createJoin: (req: { id: string; tailnetName?: string; maxSandboxes?: number; maxAgentsPerSandbox?: number; maxUnity?: number; playOnly?: boolean }) => request<JoinAnswer>('POST', at('/api/machines/join'), req),
  redeployMachine: (id: string, force = false) => request<Machine>('POST', at(`/api/machines/${enc(id)}/redeploy`), { force }),
  machineDaemon: (id: string, action: 'start' | 'stop' | 'restart', force = false) => request<{ note: string }>('POST', at(`/api/machines/${enc(id)}/daemon`), { action, force }),
  /** w3730: stop a worker's bench ticket there (the daemon's bench_revoke, in this person's name). */
  stopBenchTicket: (id: string, ticket: string) => request<{ note: string }>('POST', at(`/api/machines/${enc(id)}/bench/${enc(ticket)}/stop`), {}),
  /** The machine's activity pause (w1574, config machines.activityPause): on or off, and its idle minutes. */
  setActivityPause: (id: string, body: { enabled?: boolean; idleMinutes?: number }) =>
    request<{ enabled: boolean; idleMinutes: number }>('POST', at(`/api/machines/${enc(id)}/activity-pause`), body),
  labelMachine: (id: string, purpose: string) => request<Machine>('POST', at(`/api/machines/${enc(id)}/label`), { purpose }),
  /** w10946: an owner's decision on a computer's changed ssh host key; `change` is the one the page showed. */
  decideSshKey: (id: string, change: string, verdict: 'confirm' | 'reject') => request<Machine>('POST', at(`/api/machines/${enc(id)}/ssh-key/${verdict}`), { change }),
  removeMachine: (id: string) => request<{ note: string }>('DELETE', at(`/api/machines/${enc(id)}`)),
  /** w11573: free a light folder a disconnected project left. */
  freeLeftFolder: (machine: string, folder: string) => request<{ note: string }>('DELETE', at(`/api/machines/${enc(machine)}/left-folders/${enc(folder)}`)),
  machineSandboxUnity: (machine: string, sandbox: string, action: 'start' | 'stop') =>
    request<{ note: string }>('POST', at(`/api/machines/${enc(machine)}/sandboxes/${enc(sandbox)}/unity`), { action }),
  // w6993: a sandbox's every agent (the page's state names only those at work).
  machineSandboxSessions: (machine: string, sandbox: string) => request<{ sessionIds: string[] }>('GET', at(`/api/machines/${enc(machine)}/sandboxes/${enc(sandbox)}/sessions`)),
  machineSandboxLog: (machine: string, sandbox: string, lines = 200) =>
    request<{ lines: string[] }>('GET', at(`/api/machines/${enc(machine)}/sandboxes/${enc(sandbox)}/unity-log?lines=${lines}`)),
  createStanding: (req: StandingAgentInput) => request<StandingAgent>('POST', at('/api/standing'), req),
  updateStanding: (id: string, patch: Partial<StandingAgentInput>) => request<StandingAgent>('POST', at(`/api/standing/${enc(id)}`), patch),
  deleteStanding: (id: string) => request<unknown>('DELETE', at(`/api/standing/${enc(id)}`)),
  runStanding: (id: string) => request<{ note: string }>('POST', at(`/api/standing/${enc(id)}/run`)),
  stopStanding: (id: string) => request<{ note: string }>('POST', at(`/api/standing/${enc(id)}/stop`)),
  pauseStanding: (id: string, pause: boolean) => request<StandingAgent>('POST', at(`/api/standing/${enc(id)}/${pause ? 'pause' : 'resume'}`)),
  voiceStatus: () => request<VoiceStatus>('GET', hub('/api/voice')),
  /** `tts`: voice mode is starting; load text-to-speech as well. */
  voiceWarm: (tts = false) => request<VoiceStatus>('POST', hub('/api/voice/warm'), { tts }),
  /** Text -> WAV bytes from local Kokoro. */
  voiceSpeak: async (text: string, voice?: string, speed?: number, signal?: AbortSignal): Promise<ArrayBuffer> => {
    const res = await fetch(hub('/api/voice/tts'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ...(voice ? { voice } : {}), ...(speed && speed !== 1 ? { speed } : {}) }),
      signal,
    });
    if (res.status === 401) {
      onUnauthorized();
      throw new UnauthorizedError();
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(res.status, body.error ?? `${res.status} ${res.statusText}`);
    }
    return res.arrayBuffer();
  },
  voiceInstall: () => request<VoiceStatus>('POST', hub('/api/voice/install')),
  /** `audio`: base64 of a 16 kHz mono 16-bit WAV. */
  voiceTranscribe: (audio: string, opts: Omit<TranscribeRequest, 'audio'> = {}) => request<TranscribeResult>('POST', hub('/api/voice/transcribe'), { audio, ...opts }),
  /** w9956: the portal's own entry of GET /api/for-me (at the hub, for its owners): its cards and lately answered prompts. */
  forMePortal: (after: number) => request<ForMe>('GET', at(`/api/for-me?ledger=portal&after=${after}`)),
  decideDelegation: (id: string, approve: boolean, note?: string) =>
    request<DelegationRequest>('POST', at(`/api/delegations/${enc(id)}/${approve ? 'approve' : 'reject'}`), { note }),
  /** "Start now" (w527): approves a pending one, and asks the dispatcher to start its ledger request ahead of the queue. */
  bumpDelegation: (id: string) => request<DelegationRequest>('POST', at(`/api/delegations/${enc(id)}/bump`), {}),
  // The live view of a session's asset (docs/live-view.md): its materials' knobs, one knob move, a material's knobs put back.
  liveKnobs: (sessionId: string) => request<LiveMaterialKnobs[]>('GET', at(`/api/live/${enc(sessionId)}/knobs`)),
  /** `knob`: the knob as the game now holds it, when the answer carries it. */
  liveKnob: (sessionId: string, req: LiveKnobRequest) => request<{ ok?: boolean; knob?: LiveKnob }>('POST', at(`/api/live/${enc(sessionId)}/knob`), req),
  liveKeep: (sessionId: string, material: string) => request<{ ok?: boolean; kept: { name: string; path: string; change: string }[] }>('POST', at(`/api/live/${enc(sessionId)}/keep`), { material }),
  liveReset: (sessionId: string, material?: string) => request<{ ok?: boolean }>('POST', at(`/api/live/${enc(sessionId)}/reset`), material ? { material } : {}),
};

export type WsStatus = 'connecting' | 'open' | 'closed';

export interface SocketHandlers {
  onEvent: (ev: ServerEvent) => void;
  onStatus: (status: WsStatus) => void;
  /** Fired on every successful (re)connect after the first. */
  onReconnect: () => void;
  /** Fired after a failed attempt; return false to stop reconnecting (e.g. logged out). */
  onFailure: () => Promise<boolean>;
  /** w5907: the sessionsRev to send on a reconnect after a gap this long (ms), so the server sends only what changed. */
  have?: (gapMs: number) => string | undefined;
  /** w6336: the hashes of the parts the page holds (shared/pageParts.ts partsHave), so a reconnect resends only what changed. */
  parts?: () => string | undefined;
  /**
   * w6763: what a page's first socket sends from its saved copy (shared/pageCache.ts bootQuery): the copy's rev, its
   * parts' hashes and whose it is, so a fresh load gets only what changed since the copy was saved.
   */
  boot?: () => { have?: string; parts?: string; u: string } | undefined;
  /** w6763: for the ready report, when the saved copy was on screen and when the page's script began (ms since load). */
  timing?: () => { shell?: number; script?: number };
}

/** Heard nothing (not even the server's ping) for this long: the socket is dead, even if it still reads open. */
export const SOCKET_STALE_MS = SOCKET_PING_MS * 3;

/** A self-healing WebSocket to /ws with exponential backoff. */
export function connectSocket(h: SocketHandlers): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let everOpened = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the wait in `timer` (retryLater) ends; 0 while no wait is pending (w7668, review note 1). */
  let retryAt = 0;
  /** When the open socket last delivered anything. */
  let heard = 0;
  /** When the attempt in `ws` started, and whether it has opened. */
  let startedAt = 0;
  let opened = false;
  // w7545: an attempt past SOCKET_CONNECT_TIMEOUT_MS is kept here, still connecting, while a new one tries beside it;
  // whichever opens first is the page's socket and the other is closed. On 2026-12-01 lothsahn's attempts took 7-9.5 s
  // to reach the portal, and closing each at 10 s threw away ones the server had already taken: one reconnect became
  // two or three of them, 15-30 s. A hung one (w5318) still never holds the page: the new attempt goes on without it.
  let spare: WebSocket | null = null;
  let spareAt = 0;
  // Why the next socket opens, told to the server in its URL so its log can explain a drop (w4723, server/pageSockets.ts):
  // first, closed (the socket closed; code is the close code this page saw), error (an attempt never opened), stale (the
  // watchdog heard nothing for SOCKET_STALE_MS), visible (a tab coming back found its socket silent), online (the network
  // came back), timeout (an attempt hung, still connecting after SOCKET_CONNECT_TIMEOUT_MS, w5318).
  let why = 'first';
  let lastCode: number | undefined;
  let lostAt = 0;
  /** Attempts that failed since the page last had an open socket (w5318: the log then says how hard it tried). */
  let tries = 0;
  /**
   * w7668: attempts in a row that timed out (still connecting past their timeout): the portal is up but slow. Each one
   * gives the next attempt longer to open (socketConnectTimeoutMs) and waits longer before it (socketBackoffMs), so a
   * stalled portal is not handed a new socket, and a new whole-state build, every 10 s by every page.
   */
  let slow = 0;
  /** This attempt's own timeout, and the spare's (w7668). */
  let connectMs = SOCKET_CONNECT_TIMEOUT_MS;
  let spareMaxMs = SOCKET_SPARE_MAX_MS;

  const base = socketUrl('/ws');
  const url = () => {
    const q = new URLSearchParams({ why });
    if (lastCode !== undefined) q.set('code', String(lastCode));
    if (lostAt) q.set('gap', String(Date.now() - lostAt));
    if (tries) q.set('tries', String(tries));
    // w6762: this page's clock as the attempt begins; the server sets its own beside it (when the upgrade arrived).
    q.set('at', String(Date.now()));
    const boot = everOpened ? undefined : h.boot?.();
    const have = everOpened && lostAt ? h.have?.(Date.now() - lostAt) : boot?.have;
    if (have) q.set('have', have);
    const parts = everOpened ? h.parts?.() : boot?.parts;
    if (parts) q.set('parts', parts);
    if (boot && (have || parts)) q.set('u', boot.u);
    return `${base}?${q}`;
  };

  const retryLater = () => {
    clearTimeout(timer);
    const delay = socketBackoffMs(attempt, Math.random(), slow);
    attempt++;
    retryAt = Date.now() + delay;
    timer = setTimeout(open, delay);
  };

  const open = () => {
    if (stopped) return;
    clearTimeout(timer);
    retryAt = 0;
    h.onStatus('connecting');
    opened = false;
    startedAt = Date.now();
    connectMs = socketConnectTimeoutMs(slow, Math.random());
    const sock = new WebSocket(url());
    ws = sock;
    // w6336: this attempt's phases (performance.now()), told to the server once its first state is on screen.
    const began = performance.now();
    const firstConnect = !everOpened;
    let openAt = 0;
    let openEpoch = 0;
    let told = false;
    // A hung attempt (w5318: a failing Funnel takes the connection and never answers) fires no close for minutes.
    const hung = setTimeout(() => {
      if (ws === sock && sock.readyState === WebSocket.CONNECTING) abandon('timeout', false);
    }, connectMs);
    sock.onopen = () => {
      clearTimeout(hung);
      if (sock === spare) {
        // The slow attempt won: it is the page's socket now, and the one tried beside it (or the wait for it) goes.
        spare = null;
        if (ws) drop(ws);
        clearTimeout(timer);
        ws = sock;
      } else if (ws !== sock) return;
      else if (spare) {
        drop(spare);
        spare = null;
      }
      opened = true;
      openAt = performance.now();
      openEpoch = Date.now();
      attempt = 0;
      tries = 0;
      slow = 0;
      heard = Date.now();
      h.onStatus('open');
      if (everOpened) h.onReconnect();
      everOpened = true;
    };
    sock.onmessage = (m) => {
      if (ws !== sock) return;
      heard = Date.now();
      const inAt = performance.now();
      const stateEpoch = heard;
      let ev: ServerEvent;
      try {
        ev = JSON.parse(typeof m.data === 'string' ? m.data : '');
      } catch {
        return;
      }
      if (ev.type === 'ping') return;
      h.onEvent(ev);
      if (ev.type === 'state' && !told) {
        told = true;
        tellReady(sock, { open: openAt - began, state: inAt - openAt, parse: performance.now() - inAt, openEpoch, stateEpoch }, inAt, firstConnect);
      }
    };
    sock.onclose = async (e) => {
      clearTimeout(hung);
      if (sock === spare) {
        // The kept slow attempt failed after all: the attempt beside it carries on. If none is in flight and the page is
        // waiting out a backoff, the far end closed it (a portal restart drops every connection): try once soon rather
        // than sitting out a wait of up to 45 s (w7668, review note 1).
        spare = null;
        const left = retryAt - Date.now();
        if (!ws && !stopped && left > 0) {
          clearTimeout(timer);
          timer = setTimeout(open, socketRetryAfterSpareClosedMs(left, Math.random()));
        }
        return;
      }
      if (ws !== sock) return;
      ws = null;
      if (stopped) return;
      const wasOpen = opened;
      why = wasOpen ? 'closed' : 'error';
      lastCode = e.code;
      if (wasOpen) {
        lostAt = Date.now();
        // w9264: planned portal restart (1012): reconnect on the fast schedule immediately.
        if (e.code === SOCKET_CLOSE_RESTART) {
          attempt = 0;
          slow = 0;
        }
      } else {
        tries++;
        // Refused at once (a portal down or restarting), or 1012 Service Restart: the slow waits start again (w7668, w9264).
        slow = socketSlowAfterFailure(slow, Date.now() - startedAt, e.code);
        if (e.code === SOCKET_CLOSE_RESTART) attempt = 0;
      }
      h.onStatus('closed');
      if (!wasOpen) {
        const keepGoing = await h.onFailure().catch(() => true);
        if (!keepGoing || stopped || ws) return;
      }
      retryLater();
    };
  };

  // w6336: once the first state is applied and drawn (the event batch flushes on the next frame; a task after it runs
  // after that frame's paint), the server logs every phase of this connect (server/pageSockets.ts ready). A hidden tab
  // draws no frames: it says nothing rather than a render time that is only how long it stayed hidden.
  const tellReady = (sock: WebSocket, t: { open: number; state: number; parse: number; openEpoch: number; stateEpoch: number }, inAt: number, firstConnect: boolean) => {
    if (document.visibilityState === 'hidden') return;
    requestAnimationFrame(() =>
      setTimeout(() => {
        if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
        const now = performance.now();
        const render = now - inAt - t.parse;
        try {
          sock.send(JSON.stringify({ type: 'ready', ...t, render, ...(firstConnect ? { load: now, ...h.timing?.() } : {}) }));
        } catch {
          // Closing as it was sent: the next open says it.
        }
      }, 0),
    );
  };

  /** Close an attempt or socket the page no longer wants, without its close counting as a failure. */
  const drop = (sock: WebSocket) => {
    sock.onopen = null;
    sock.onclose = null;
    sock.onmessage = null;
    try {
      sock.close();
    } catch {
      // Already closing.
    }
  };

  // Replace the socket in `ws` now: an open one gone silent, or an attempt that is slow or hung. An open one is closed
  // (its onclose, if it ever comes, is then ignored: ws no longer points at it); an attempt still connecting is kept as
  // the spare (w7545) and the oldest spare closed. `now`: try again at once (a tab coming back), else after the backoff.
  const abandon = (reason: 'stale' | 'visible' | 'timeout', now: boolean) => {
    const dead = ws;
    if (!dead || stopped) return;
    ws = null;
    lastCode = undefined;
    if (opened) {
      // 4000: if this reaches the server, the path was up and only the server had gone quiet (its log says "code 4000").
      dead.close(4000, reason === 'visible' ? 'tab came back to a silent socket' : 'page heard nothing for 45 s');
      why = reason === 'visible' ? 'visible' : 'stale';
      lostAt = heard;
      now = true;
    } else {
      if (spare) drop(spare);
      spare = dead;
      spareAt = startedAt;
      spareMaxMs = connectMs * 3;
      why = 'timeout';
      tries++;
      slow++;
      h.onStatus('closed');
    }
    if (now) {
      attempt = 0;
      open();
    } else retryLater();
  };

  const verdict = () =>
    socketVerdict({
      state: !ws ? 'none' : ws.readyState === WebSocket.OPEN ? 'open' : ws.readyState === WebSocket.CONNECTING ? 'connecting' : 'none',
      startedAt,
      heard,
      now: Date.now(),
      staleMs: SOCKET_STALE_MS,
      connectMs,
    });

  // A socket that died without a close (a laptop asleep, a phone that suspended the tab, a dropped
  // connection) still reads open and just goes quiet: everything sent meanwhile, such as a message
  // typed on another device, would never show here. Replace it; the reconnect refetches the gap.
  // Reconnect promptly when a phone wakes up / the tab comes back: no socket, a silent one, or an attempt that hung.
  const wake = (e: Event) => {
    if (document.visibilityState !== 'visible' || stopped) return;
    const state = !ws ? 'none' : ws.readyState === WebSocket.OPEN ? 'open' : ws.readyState === WebSocket.CONNECTING ? 'connecting' : 'none';
    const action = socketWakeAction(state, e.type, verdict());
    if (action === 'keep') return;
    // w9264: waking a tab or regaining network never inherits a stale 40-60 s timeout or 15-45 s slow backoff.
    slow = 0;
    attempt = 0;
    if (action === 'open') {
      if (e.type === 'online') why = 'online';
      open();
    } else if (action === 'abandon-stale') {
      abandon(e.type === 'online' ? 'stale' : 'visible', true);
    } else if (action === 'abandon-timeout') {
      abandon('timeout', true);
      // abandon('timeout') increments slow for background timeouts; keep fresh 10 s timeout for the wake attempt.
      slow = 0;
    }
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  const watchdog = setInterval(() => {
    // A spare that has had two timeouts' time and still not opened has hung (w5318): it goes.
    if (spare && socketSpareExpired(spareAt, Date.now(), spareMaxMs)) {
      drop(spare);
      spare = null;
    }
    const v = verdict();
    if (v !== 'keep') abandon(v, false);
  }, SOCKET_PING_MS);

  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(watchdog);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    ws?.close();
    if (spare) drop(spare);
    spare = null;
  };
}

/**
 * The token vault's routes (docs/vault.md) at `where`: 'page' is this page's project's own vault (a cell's, or the hub's on
 * Final Factory's page), 'hub' the portal's, for the master settings in the All projects view (w8937).
 */
const ofPerson = (person?: string) => (person ? `?person=${encodeURIComponent(person)}` : '');
export function vaultApi(where: 'hub' | 'page') {
  return {
    // The token vault (docs/vault.md): the owner's only. A value goes in and never comes back; answers carry metadata only.
    vault: () => request<VaultView>('GET', atOrHub(where, '/api/vault')),
    // w8013: sign a Google account in to the Antigravity CLI on the portal (server/agyAccounts.ts).
    agySignInStart: (name: string, owner?: string, share?: VaultShare) => request<{ signIn: AgySignInView }>('POST', atOrHub(where, '/api/vault-agy/start'), { name, owner, ...(share ? { share } : {}) }),
    agySignInCode: (id: string, code: string) => request<{ signIn: AgySignInView; health?: AgyAccountHealth; vault: VaultView }>('POST', atOrHub(where, `/api/vault-agy/${id}/code`), { code }),
    agySignInCancel: () => request<VaultView>('POST', atOrHub(where, '/api/vault-agy/cancel'), {}),
    agyRecheck: () => request<VaultView>('POST', atOrHub(where, '/api/vault-agy/check'), {}),
    /** Probe every GitHub token and the portal's login again now (w904); ran false when the last one was under 30 s ago. */
    githubRecheck: () => request<{ ran: boolean }>('POST', atOrHub(where, '/api/github/recheck')),
    vaultAdd: (e: Pick<VaultEntryMeta, 'name' | 'kind' | 'share' | 'roles' | 'machines'> & { env?: string; owner?: string; email?: string; value: string; appId?: string; appOwners?: string[]; uninstallOthers?: boolean }) => request<VaultView>('POST', atOrHub(where, '/api/vault'), e),
    vaultRotate: (name: string, value: string) => request<VaultView>('POST', atOrHub(where, `/api/vault/${encodeURIComponent(name)}/rotate`), { value }),
    vaultUpdate: (name: string, patch: Partial<Pick<VaultEntryMeta, 'owner' | 'share' | 'roles' | 'machines' | 'disabled' | 'email' | 'appId' | 'appOwners' | 'uninstallOthers'>>) => request<VaultView>('PATCH', atOrHub(where, `/api/vault/${encodeURIComponent(name)}`), patch),
    vaultRemove: (name: string) => request<VaultView>('DELETE', atOrHub(where, `/api/vault/${encodeURIComponent(name)}`)),
    // w8926: lend the signed-in owner's Claude entries to their projects' cells (main portal only).
    // `person` (w11813): another login's, for the admin only.
    vaultLending: (person?: string) => request<{ projects: VaultLending[] }>('GET', atOrHub(where, `/api/vault/lending${ofPerson(person)}`)),
    vaultLend: (project: string, on: boolean | null, person?: string) => request<{ projects: VaultLending[] }>('PUT', atOrHub(where, '/api/vault/lending'), { project, on, ...(person ? { person } : {}) }),
    // w11810: what each project may use of the signed-in person's own accounts (main portal only).
    projectLimits: (person?: string) => request<{ accounts: ProjectLimitAccount[] }>('GET', atOrHub(where, `/api/vault/project-limits${ofPerson(person)}`)),
    setProjectLimit: (account: string, project: string, percent: number | null, person?: string) => request<{ accounts: ProjectLimitAccount[] }>('PUT', atOrHub(where, '/api/vault/project-limits'), { account, project, percent, ...(person ? { person } : {}) }),
    revokeMachineCredential: (id: string) => request<VaultView>('POST', atOrHub(where, `/api/machines/${encodeURIComponent(id)}/revoke-credential`)),
  };
}
