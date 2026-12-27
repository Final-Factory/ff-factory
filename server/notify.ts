import path from 'node:path';
import webpush from 'web-push';
import { bus, emit, type Store } from './store.ts';
import type { SessionHandle, SessionManager, TurnEndMeta } from './sessions.ts';
import type { DelegationRequest, NotifyKind, NotifyPrefs, Requester, ServerEvent, SessionInfo, StandingAgent, StandingRun, WorkItem } from '../shared/types.ts';
import { checkArray, isObject, readJsonDurable, writeJsonDurable, type Check } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { dryRun } from './dryRun.ts';
import { addSecretValues, redactValue } from './secrets.ts';

/** A browser's push subscription, as PushSubscription.toJSON() gives it, plus that device's choices. */
export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  user: string;
  prefs: NotifyPrefs;
  createdAt: string;
  /** A label for the settings list ("iPhone", "Chrome on the desktop"), from the user agent. */
  device: string;
}

export const DEFAULT_PREFS: NotifyPrefs = { permission: true, person: true, turnEnd: true, error: true, standing: true, delegation: true, unity: true, host: true };

export interface Notice {
  kind: NotifyKind;
  title: string;
  body: string;
  /** Where a click goes, as an app hash route ("#/sandbox/sb1/abc"). */
  url: string;
  /** Same tag = replaces the previous one (per session). */
  tag: string;
  /** w8913: the project page it opens, `/p/<id>/` for a cell's notice the hub relays (web/public/sw.js); absent: `/`. */
  path?: string;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const firstLine = (s: string) => s.split('\n').map((l) => l.replace(/^[\s#>*_`-]+/, '').trim()).find(Boolean) ?? '';

/**
 * The app route for a session: where a notification click lands. A person's own orchestrator is their home page (its
 * notices go to them only); the dispatcher has its own page.
 */
export function sessionRoute(s: SessionInfo, orchestratorId?: string): string {
  if (s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher') return '#/dispatcher/conversation';
  if (s.id === orchestratorId || s.kind === 'orchestrator') return '#/';
  if (s.sandboxId) return `#/sandbox/${encodeURIComponent(s.sandboxId)}/${encodeURIComponent(s.id)}`;
  if (s.standingId) return `#/agent/${encodeURIComponent(s.standingId)}/conversation`;
  if (s.machineId) return `#/machine/${encodeURIComponent(s.machineId)}/${encodeURIComponent(s.id)}`;
  return `#/session/${encodeURIComponent(s.id)}`;
}

/**
 * Notifications (Web Push to every subscribed device, and a `notify` event on the WebSocket for open
 * pages that have no push subscription): a session waiting on a permission, a turn finished, a session
 * erroring, a standing-agent run failing or hitting its budget, a delegation request.
 */
const checkVapid: Check = (v) => (isObject(v) && typeof v.publicKey === 'string' && typeof v.privateKey === 'string' ? undefined : 'not a VAPID key pair');

export class Notifier {
  private readonly store: Store;
  private readonly file: string;
  private readonly vapid: { publicKey: string; privateKey: string };
  private subs: PushSub[];
  private readonly lastStatus = new Map<string, SessionInfo['status']>();
  orchestratorId?: () => string | undefined;
  /**
   * Who a session's notices are for (docs/orchestrators.md), by user id: undefined means everyone, [] nobody. Wired by
   * index.ts: a person's own orchestrator's go to that person only, a worker's finished turns to the people it works for.
   */
  audience?: (s: SessionInfo, kind: 'permission' | 'turnEnd' | 'error') => string[] | undefined;

  constructor(dataDir: string, store: Store, sessions: SessionManager) {
    this.store = store;
    this.file = path.join(dataDir, 'push-subscriptions.json');
    const keyFile = path.join(dataDir, 'vapid.json');
    let vapid = readJsonDurable<typeof this.vapid>(keyFile, { check: checkVapid, mode: 0o600 });
    if (!vapid) {
      vapid = webpush.generateVAPIDKeys();
      writeJsonDurable(keyFile, vapid, { indent: 2, mode: 0o600 });
    }
    this.vapid = vapid;
    // its private key is a secret of the portal's (w1688): never in a transcript or a log
    addSecretValues([vapid.privateKey]);
    // A kind added after a device subscribed starts at its default.
    this.subs = (readJsonDurable<PushSub[]>(this.file, { check: checkArray, mode: 0o600 }) ?? []).map((s) => ({ ...s, prefs: { ...DEFAULT_PREFS, ...s.prefs } }));
    for (const s of store.sessions.values()) this.lastStatus.set(s.id, s.status);

    // A machine's daemon sends the signal without the request (machine/daemon.ts): it is the session's newest pending one.
    // Before w891 this read p.toolName of undefined for every worker on a machine, so no push ever went out for them.
    sessions.events.on('permission', (s: SessionHandle, arg?: { toolName: string; input: unknown }) => {
      const p = arg ?? s.info.pendingPermissions.at(-1);
      this.fire({ kind: 'permission', title: `${this.name(s.info)} needs you`, body: p ? `Wants to use ${p.toolName}` : 'Wants to use a tool', url: this.route(s.info), tag: `perm-${s.info.id}` }, this.audience?.(s.info, 'permission'));
    });
    sessions.events.on('turnEnd', (s: SessionHandle, text: string, meta?: TurnEndMeta) => {
      if (s.info.kind === 'standing') return; // runs are reported below, and only when they go wrong
      // An automatic compaction (w535) is nobody's reply: no notification; a person's /compact still says it is done.
      if (meta?.again || (meta?.compaction && meta.compaction !== 'person')) return;
      if (s.info.status === 'error') return;
      this.fire({ kind: 'turnEnd', title: `${this.name(s.info)} finished`, body: clip(firstLine(text || s.info.lastResult || 'Turn finished.'), 180), url: this.route(s.info), tag: `turn-${s.info.id}` }, this.audience?.(s.info, 'turnEnd'));
    });
    // Errors: a session record that turns to 'error'.
    bus.on('event', (e: ServerEvent) => {
      if (e.type !== 'session') return;
      const was = this.lastStatus.get(e.session.id);
      this.lastStatus.set(e.session.id, e.session.status);
      if (e.session.status === 'error' && was !== 'error') {
        this.fire({ kind: 'error', title: `${this.name(e.session)} hit an error`, body: clip(e.session.statusDetail ?? 'The session stopped with an error.', 180), url: this.route(e.session), tag: `err-${e.session.id}` }, this.audience?.(e.session, 'error'));
      }
    });
  }

  get publicKey() {
    return this.vapid.publicKey;
  }

  /** A standing-agent run ended (StandingAgents emits this). Only failures and budget/time stops notify. */
  standingRun(a: StandingAgent, run: StandingRun) {
    if (!['error', 'budget', 'timeout'].includes(run.outcome)) return;
    const what = run.outcome === 'budget' ? 'hit its budget' : run.outcome === 'timeout' ? 'ran out of time' : 'failed';
    this.fire({ kind: 'standing', title: `${a.name} ${what}`, body: clip(firstLine(run.summary ?? ''), 180), url: `#/agent/${encodeURIComponent(a.id)}`, tag: `standing-${a.id}` });
  }

  /** Someone's orchestrator sent this person a message (message_person): it waits in their own chat. */
  personMessage(from: Requester, to: Requester, text: string) {
    this.fire({ kind: 'person', title: `Message from ${from.displayName}`, body: clip(firstLine(text), 180), url: '#/', tag: `person-${from.userId}` }, [to.userId]);
  }

  /** A coordinator's turn was stopped for passing its per-turn budget (w2007): an error to its people, on its own page. */
  turnBudget(s: SessionInfo, users: string[], body: string) {
    this.fire({ kind: 'error', title: `${this.name(s)} was stopped: over the per-turn budget`, body: clip(body, 240), url: this.route(s), tag: `budget-${s.id}` }, users);
  }

  /** A member's login from a new browser waits for an owner's approval (device approval, docs/identity.md). */
  device(who: string, label: string, owners: string[]) {
    this.fire({ kind: 'permission', title: `${who} asks to sign in from a new device`, body: `${label}: approve or deny it in Ryding Factory.`, url: '#/', tag: `device-${who}` }, owners);
  }

  /** A host-health step (disk guard, sandbox drive recovery): server/hostHealth.ts. */
  host(title: string, body: string, users?: string[]) {
    this.fire({ kind: 'host', title, body: clip(body, 240), url: '#/', tag: `host-${title.slice(0, 40)}` }, users);
  }

  delegation(d: DelegationRequest) {
    // Auto-approved requests say so when they start (delegationUpdate); only the user's to-do list pings here.
    if (d.auto) return;
    this.fire({ kind: 'delegation', title: `${d.agentName} asks for a worker`, body: clip(d.title, 180), url: `#/agent/${encodeURIComponent(d.agentId)}/delegations`, tag: `deleg-${d.id}` });
  }

  /**
   * The intake (docs/intake.md): a Discord or FFBox request waits for someone to approve it (everyone), or a worker on
   * one stopped at a design question (its reviewers). Shown under "Delegation requests": both ask a person for a go.
   */
  intake(w: WorkItem, what: 'pending' | 'design', users?: string[]) {
    const title = what === 'pending' ? 'Intake: approve or decline' : 'Intake: a design question';
    const body = what === 'pending' ? `${w.id} ${w.title}` : `${w.id}: ${w.flag?.text ?? w.title}`;
    this.fire({ kind: 'delegation', title, body: clip(body, 180), url: `#/dispatcher/${encodeURIComponent(w.id)}`, tag: `intake-${w.id}` }, users);
  }

  /** An auto-approved delegation started, finished its first turn, or expired unstarted. */
  delegationUpdate(d: DelegationRequest, what: 'started' | 'finished' | 'expired') {
    if (!d.autoApproved && what !== 'expired' && d.auto !== 'queued') return;
    const where = d.sandboxId ? `slot ${d.sandboxId}` : d.machineId ? `machine ${d.machineId}` : '';
    const title = what === 'started' ? `Auto-approved worker started (${where})` : what === 'finished' ? `Auto-approved worker finished (${where})` : 'Auto-approved request expired';
    this.fire({ kind: 'delegation', title, body: clip(`${d.agentName}: ${d.title}`, 180), url: `#/agent/${encodeURIComponent(d.agentId)}/delegations`, tag: `deleg-${d.id}` });
  }

  private name(s: SessionInfo) {
    if (s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher') return 'The dispatcher';
    if (s.kind === 'orchestrator' && s.orchestratorRole === 'personal') return 'Your orchestrator';
    return s.kind === 'orchestrator' || s.id === this.orchestratorId?.() ? 'The orchestrator' : s.title;
  }

  private route(s: SessionInfo) {
    return sessionRoute(s, this.orchestratorId?.());
  }

  // ---------------------------------------------------------------- subscriptions

  list(user: string) {
    return this.subs.filter((s) => s.user === user).map(({ endpoint, prefs, device, createdAt }) => ({ endpoint, prefs, device, createdAt }));
  }

  subscribe(user: string, sub: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }, prefs: Partial<NotifyPrefs> | undefined, device: string) {
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('not a push subscription');
    const prev = this.subs.find((s) => s.endpoint === sub.endpoint);
    if (prev && prev.user !== user) throw new Error('no such subscription'); // another person's device (w5534)
    const rec: PushSub = {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      user,
      prefs: { ...DEFAULT_PREFS, ...prev?.prefs, ...prefs },
      createdAt: prev?.createdAt ?? new Date().toISOString(),
      device: device.slice(0, 80),
    };
    this.subs = [...this.subs.filter((s) => s.endpoint !== sub.endpoint), rec];
    this.save();
    return rec.prefs;
  }

  /** A subscription is looked up under its owner only: another person's endpoint is "not found" (w5534). */
  setPrefs(user: string, endpoint: string, prefs: Partial<NotifyPrefs>) {
    const s = this.subs.find((x) => x.endpoint === endpoint && x.user === user);
    if (!s) throw new Error('no such subscription');
    s.prefs = { ...s.prefs, ...prefs };
    this.save();
    return s.prefs;
  }

  /** Remove the caller's own subscription; another person's endpoint is "not found" and nothing changes (w5534). */
  unsubscribe(user: string, endpoint: string) {
    if (!this.subs.some((s) => s.endpoint === endpoint && s.user === user)) throw new Error('no such subscription');
    this.drop(endpoint);
  }

  /** Remove an endpoint whoever it belongs to: the push service dropped it, or its owner was deleted. */
  drop(endpoint: string) {
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    this.save();
  }

  /** A test notification to one device (or all of this user's). Resolves to how many were delivered. */
  async test(user: string, endpoint?: string) {
    const targets = this.subs.filter((s) => s.user === user && (!endpoint || s.endpoint === endpoint));
    const results = await Promise.all(targets.map((s) => this.push(s, { kind: 'turnEnd', title: 'Ryding Factory', body: 'Test notification: this device will hear from the factory.', url: '#/', tag: 'test' })));
    return results.filter(Boolean).length;
  }

  private save() {
    saveJsonSoon(this.file, this.subs, { indent: 2, mode: 0o600 }, (e) => {
      console.warn('notify: could not save subscriptions:', e.message);
    });
  }

  // ---------------------------------------------------------------- delivery

  /** w8913: whether a login may hear this portal's notices (index.ts: it holds a grant to this project). Default: all. */
  mayHear: (user: string) => boolean = () => true;

  /** w8913 S2c: a cell keeps every notice it fires for the hub to collect (server/cellNotices.ts); unset on the hub. */
  fired?: (n: Notice, users?: string[]) => void;

  /**
   * w8913 S2c (§4.9, F8): a cell's notice, which the hub sends to the phones of the people `may` lets hear that project
   * (a grant to it, checked now). `users`: who it is for; undefined: everyone `may` lets. The hub's own pages get no
   * in-page copy: the project's own page shows its own.
   */
  relay(n: Notice, users: string[] | undefined, may: (user: string) => boolean) {
    if (users && !users.length) return;
    n = redactValue(n);
    const only = users ? new Set(users.map((u) => u.toLowerCase())) : undefined;
    for (const s of this.subs) if (s.prefs[n.kind] && (!only || only.has(s.user.toLowerCase())) && may(s.user)) void this.push(s, n);
  }

  /** `users`: who it is for, by user id (the login a subscription belongs to); undefined: everyone; []: nobody. */
  private fire(n: Notice, users?: string[]) {
    if (users && !users.length) return;
    // A result's first line can quote a token: never in a push to a phone (w1584).
    n = redactValue(n);
    const only = users ? new Set(users.map((u) => u.toLowerCase())) : undefined;
    // Open pages without push show it themselves (in-page Notification) if their own settings say so.
    emit({ type: 'notify', notice: n, ...(users ? { users } : {}) });
    this.fired?.(n, users);
    // w8913: a phone hears only from a project its login may still enter (a grant taken away stops its pushes at once).
    for (const s of this.subs) if (s.prefs[n.kind] && (!only || only.has(s.user.toLowerCase())) && this.mayHear(s.user)) void this.push(s, n);
  }

  private async push(s: PushSub, n: Notice): Promise<boolean> {
    // A dry run (server/dryRun.ts) pushes to no phone: the copied subscriptions are the real portal's people's.
    if (dryRun()) return false;
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(n), {
        TTL: 6 * 3600,
        urgency: n.kind === 'permission' || n.kind === 'error' ? 'high' : 'normal',
        vapidDetails: { subject: 'https://github.com/Final-Factory/ff-factory', publicKey: this.vapid.publicKey, privateKey: this.vapid.privateKey },
      });
      return true;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) this.drop(s.endpoint); // the browser dropped it
      else console.warn(`push to ${s.device}: ${code ?? ''} ${(e as Error).message}`);
      return false;
    }
  }
}
