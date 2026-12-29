import crypto from 'node:crypto';
import { ciRunnersReportOf, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import { runnerHoldReportOf, type RunnerHoldReport } from '../shared/runnerHold.ts';
import fs from 'node:fs';
import http from 'node:http';
import { growthOrderOf, type GrowthOrder } from './slotGrowthHand.ts';

/**
 * w8913 S3 (docs/multi-project.md §5, review F12 and F13): the machine's admission. A machine assigned to other projects runs
 * one child daemon per project beside its own (machine/childDaemons.ts); every agent start on it, the parent's and each
 * child's, is decided here, in the parent, against the machine's total, each project's cap and reserve, and the machine's
 * holds (its pause, an exclusive bench ticket). A child asks over loopback with a token of its own before it starts a worker.
 *
 * A reserve is a floor only while its project has work waiting (a refused start in the last WAITING_MS): the last free
 * slots go to a project under its reserve with a start waiting. Nothing running is stopped.
 *
 * w11648: on a computer with `steadyFfu` the reserve of each running child is a floor at all times. A project's portal reads the
 * computer as full and sends no start, so no refusal ever said that it had work waiting, and the last place went to others.
 */
export const ADMISSION = {
  /** A start admitted but not yet in its child's census holds its slot this long. */
  PENDING_MS: 60_000,
  /** A project whose start was refused this recently has work waiting (its reserve holds slots for it). */
  WAITING_MS: 5 * 60_000,
  /** w11648: how long a place stays free for an ffu slot's holder after its last turn, its take or its last refused start. */
  SLOT_SEAT_MS: 10 * 60_000,
  /** A child's ask that takes longer is refused (fail closed). */
  ASK_TIMEOUT_MS: 15_000,
};

/**
 * Every refusal of the machine's admission ends with this, so the portal's queue takes the start back (server/machines.ts
 * AGENT_CAP_REFUSAL) instead of failing the request.
 */
export const ADMISSION_TAG = "(the machine's admission)";

/** w11648: the words of a start refused so that an ffu slot's holder can go on. */
const SEAT_HELD = 'the last free place is kept for the worker that holds the ffu build slot (w11648)';

/** One project's share of this machine (docs/multi-project.md §7: defaults cap 2, reserve 1). */
export interface ProjectShare {
  cap: number;
  reserve: number;
}

/** w11648: the holders of the slots in slots.json, whose project is the label of the take that gave it (a label of another session says nothing). */
export function slotHoldersOf(slots: readonly { holder?: string; takenAt?: string; label?: { session: string; scope: string } }[], midTurn: ReadonlySet<string>): SlotHolder[] {
  return slots.flatMap((s) => {
    if (!s.holder) return [];
    const scope = s.label?.session === s.holder && s.label.scope !== 'hub' ? s.label.scope : undefined;
    return [{ session: s.holder, takenAt: Date.parse(s.takenAt ?? '') || 0, ...(scope ? { project: scope } : {}), ...(midTurn.has(s.holder) ? { midTurn: true } : {}) }];
  });
}

/** What the machine holds now, and its own agents (the parent's census). */
export interface MachineHolds {
  /** Why the machine is paused, or undefined. */
  paused?: string;
  /** An exclusive bench ticket granted on this machine, or undefined. */
  bench?: string;
  /** w8946: Dev Drive grow hold active on parent HostGuard; blocks new child starts until grow completes. */
  devDriveHold?: string;
  /** w11545: why the computer's own guard starts no agent now (low disk space, its drive gone, a grow), or undefined. */
  guard?: string;
  /** w11545: a person's hold on new agents here (a drain), as its words, or undefined: it holds every portal's. */
  agentsHold?: string;
  /** The machine's agent total (its agent limit). */
  total: number;
  /** The parent's own agents mid-turn (Final Factory's). */
  parentUsed: number;
  /** w11648: the computer's memory pressure when it is not normal: no project whose places are kept at all times starts anything then. */
  pressure?: 'warn' | 'critical';
}

/** w11648: a session that holds an ffu build slot of this computer. */
export interface SlotHolder {
  session: string;
  /** Its project; absent: the main daemon's own worker. */
  project?: string;
  /** When it took the slot. */
  takenAt: number;
  /** Mid-turn in the main daemon now (a child's are in its census). */
  midTurn?: boolean;
}

interface ProjectState extends ProjectShare {
  /** The sessions its child counted mid-turn at its last report or ask. */
  counted: Set<string>;
  /** Starts admitted and not yet counted: session id to when the hold lapses. */
  pending: Map<string, number>;
  /** When a start of it was last refused (it has work waiting). */
  refusedAt?: number;
}

/** The parent's admission over its children (pure: no clock or I/O of its own). Exported for tests. */
export class Admission {
  private readonly projects = new Map<string, ProjectState>();
  /** w11648: whether this project's reserve is kept at all times (steadyFfu, and its child runs). */
  private readonly steady: (project: string) => boolean;

  /** w11648: who holds the computer's ffu build slots, where a place is kept for them (steadyFfu, memory pressure normal); else none. */
  private readonly holders: () => SlotHolder[];
  /** w11648: when each holder was last seen mid-turn, or refused a start. */
  private readonly holderAt = new Map<string, number>();

  constructor(steady: (project: string) => boolean = () => false, holders: () => SlotHolder[] = () => []) {
    this.steady = steady;
    this.holders = holders;
  }

  /**
   * w11648: the slot holders between two turns that a place is kept for. The project's reserve did not do it: any one worker of the
   * project mid-turn met it, so on m3 a slot's holder was refused 30 starts in 14 minutes ("already 3 agents mid-turn") and lost
   * the slot. Bounded: a holder that waits long keeps no place idle.
   */
  private waitingHolders(now: number): SlotHolder[] {
    const all = this.holders();
    for (const id of this.holderAt.keys()) if (!all.some((h) => h.session === id)) this.holderAt.delete(id);
    return all.filter((h) => {
      if (h.midTurn || [...this.projects.values()].some((p) => this.usedOf(p, now).has(h.session))) {
        this.holderAt.set(h.session, now);
        return false;
      }
      return now - Math.max(h.takenAt, this.holderAt.get(h.session) ?? 0) <= ADMISSION.SLOT_SEAT_MS;
    });
  }

  /** w11648: the places kept now for slot holders, never the computer's last; `project`: only that one's holders. */
  slotSeats(now: number, total: number, project?: string): number {
    return Math.min(Math.max(0, total - 1), this.waitingHolders(now).filter((h) => project === undefined || h.project === project).length);
  }

  /** w11648: a slot holder refused a start keeps its place a while longer. True when `sessionId` is one a place is kept for. */
  private holderAsks(sessionId: string, now: number, refused: boolean): boolean {
    const is = this.holders().some((h) => h.session === sessionId);
    if (is && refused) this.holderAt.set(sessionId, now);
    return is;
  }

  /**
   * w11648: the places kept now for a project whose reserve holds at all times, over what it uses. One place of the computer is never
   * kept: with a total of 1 the parent could start nothing, ever.
   */
  kept(project: string, now: number, total: number): number {
    let left = total - 1;
    for (const [id, p] of this.projects) {
      if (!this.steady(id)) continue;
      const n = Math.max(0, Math.min(left, p.reserve) - this.usedOf(p, now).size);
      if (id === project) return n;
      left -= Math.min(left, p.reserve);
    }
    return 0;
  }

  /** Take on a project's share, or change it (its census kept). */
  set(project: string, share: ProjectShare): void {
    const p = this.projects.get(project);
    if (p) Object.assign(p, share);
    else this.projects.set(project, { ...share, counted: new Set(), pending: new Map() });
  }

  drop(project: string): void {
    this.projects.delete(project);
  }

  ids(): string[] {
    return [...this.projects.keys()];
  }

  /** A child's census: the sessions mid-turn there now. An admitted start it counts holds no pending slot any more. */
  report(project: string, counted: readonly string[], now = Date.now()): void {
    const p = this.projects.get(project);
    if (!p) return;
    this.waitingHolders(now); // w11648: one whose turn just ended was mid-turn until now
    p.counted = new Set(counted);
    for (const id of counted) p.pending.delete(id);
  }

  /** A project's slots in use: counted, and admitted starts not yet counted. */
  used(project: string, now: number): number {
    const p = this.projects.get(project);
    return p ? this.usedOf(p, now).size : 0;
  }

  /** Every child's slots in use together. */
  childrenUsed(now: number): number {
    let n = 0;
    for (const p of this.projects.values()) n += this.usedOf(p, now).size;
    return n;
  }

  private usedOf(p: ProjectState, now: number): Set<string> {
    for (const [id, until] of p.pending) if (until <= now) p.pending.delete(id);
    return new Set([...p.counted, ...p.pending.keys()]);
  }

  /** The slots the reserves of projects with work waiting (w11648: or kept at all times) still claim, leaving out `except`. */
  private owed(now: number, total: number, except?: string): number {
    let n = 0;
    for (const [id, p] of this.projects) {
      if (id === except) continue;
      const waiting = p.refusedAt !== undefined && now - p.refusedAt <= ADMISSION.WAITING_MS;
      n += waiting ? Math.max(0, p.reserve - this.usedOf(p, now).size) : this.kept(id, now, total);
    }
    return n;
  }

  /** Whether `project`'s child may start `sessionId` now: undefined (admitted, its slot held) or why not. */
  admit(project: string, sessionId: string, holds: MachineHolds, now: number): string | undefined {
    const p = this.projects.get(project);
    if (!p) return `this machine is not assigned to project ${project} ${ADMISSION_TAG}`;
    const why = this.refusal(project, p, sessionId, holds, now);
    if (why) {
      this.holderAsks(sessionId, now, true);
      // w11648: one refused for memory pressure alone waits for the pressure, so it claims no place from the others
      p.refusedAt = holds.pressure && this.steady(project) ? undefined : now;
      return why;
    }
    p.refusedAt = undefined;
    p.pending.set(sessionId, now + ADMISSION.PENDING_MS);
    return undefined;
  }

  private refusal(project: string, p: ProjectState, sessionId: string, holds: MachineHolds, now: number): string | undefined {
    const mine = this.usedOf(p, now);
    // Its own start asked again (a retry after a lost answer) holds the slot it has.
    if (mine.has(sessionId)) return undefined;
    if (holds.paused) return `this machine is paused: ${holds.paused}; send again when it runs ${ADMISSION_TAG}`;
    if (holds.devDriveHold) return `this machine is growing its Dev Drive (${holds.devDriveHold}); send again when it finishes ${ADMISSION_TAG}`;
    if (holds.agentsHold) return `this machine is held for agents: ${holds.agentsHold}; send again when the hold is lifted ${ADMISSION_TAG}`;
    if (holds.guard) return `this machine starts no agent now: ${holds.guard}; send again when that is over ${ADMISSION_TAG}`;
    if (holds.bench) return `this machine is held by an exclusive bench ticket (${holds.bench}); send again when it ends ${ADMISSION_TAG}`;
    if (holds.pressure && this.steady(project)) return `this machine's memory pressure is ${holds.pressure}: it starts no more of project ${project}'s agents until that eases (w11648) ${ADMISSION_TAG}`;
    if (mine.size >= p.cap) return `already ${mine.size} agents mid-turn for project ${project} on this machine (its cap ${p.cap}) ${ADMISSION_TAG}`;
    const all = holds.parentUsed + this.childrenUsed(now);
    const free = holds.total - all;
    if (free <= 0) return `already ${all} agents mid-turn on this machine, every project's together (its total ${holds.total}) ${ADMISSION_TAG}`;
    // w11648: the place kept for an ffu slot's holder is the holder's alone, and it stands behind nobody's reserve
    if (this.holderAsks(sessionId, now, false)) return undefined;
    const seats = this.slotSeats(now, holds.total);
    if (free <= seats) return `already ${all} agents mid-turn on this machine; ${SEAT_HELD} ${ADMISSION_TAG}`;
    if (mine.size >= p.cap - this.slotSeats(now, p.cap, project)) return `already ${mine.size} agents mid-turn for project ${project} on this machine (its cap ${p.cap}); ${SEAT_HELD} ${ADMISSION_TAG}`;
    // Under its own reserve it takes a free slot; at or over it, only one no waiting project's reserve still claims.
    if (mine.size >= p.reserve) {
      const owed = this.owed(now, holds.total, project);
      if (free <= owed) return `already ${all} agents mid-turn on this machine; its last ${free} free slot(s) are held for other projects under their reserve ${ADMISSION_TAG}`;
    }
    return undefined;
  }

  /**
   * The parent's own start (Final Factory's), only while it has children: refused at the machine's total counting theirs,
   * or when the free slots are owed to a child under its reserve with a start waiting.
   */
  parentRefusal(parentUsed: number, total: number, now: number, sessionId = ''): string | undefined {
    const why = this.parentRefused(parentUsed, total, now, sessionId);
    if (why) this.holderAsks(sessionId, now, true);
    return why;
  }

  private parentRefused(parentUsed: number, total: number, now: number, sessionId: string): string | undefined {
    if (!this.projects.size) return undefined;
    const all = parentUsed + this.childrenUsed(now);
    const free = total - all;
    if (free <= 0) return `already ${all} agents mid-turn on this machine, every project's together (its total ${total}) ${ADMISSION_TAG}`;
    if (this.holderAsks(sessionId, now, false)) return undefined;
    if (free <= this.slotSeats(now, total)) return `already ${all} agents mid-turn on this machine; ${SEAT_HELD} ${ADMISSION_TAG}`;
    const owed = this.owed(now, total);
    if (free <= owed) return `already ${all} agents mid-turn on this machine; its last ${free} free slot(s) are held for other projects under their reserve ${ADMISSION_TAG}`;
    return undefined;
  }
}

/** Where a child finds its parent's admission: the loopback URL and its own token (a file in the child's secrets folder). */
export interface AdmissionChannel {
  url: string;
  token: string;
}

/** What a child reports: its census, link status, and (w8946) full-profile grow/editor coordination. */
export interface ChildReport {
  /** w11819: its portal has told it which workers it has. Stays so while the link is down, unlike `linked`. */
  knowsWorkers?: boolean;
  counted: string[];
  linked?: boolean;
  version?: string;
  /** w8946: true when a full-profile child has 0 live Unity editors and 0 live sandbox workers (safe for Dev Drive grow). */
  idleForGrow?: boolean;
  /** w8946: number of live Unity editors owned by this child. */
  unityEditors?: number;
  /** w11545: it starts nothing in a sandbox now, as the parent's devDriveHold asked. */
  holding?: boolean;
  /** w11545: asked to leave (ChildReportReply.leaving), and nothing of it runs here any more: no worker, no agent host, no sandbox work. */
  drained?: boolean;
  /** w11573: asked to leave and not yet drained: what still runs of it here. */
  running?: LeavingRun[];
}

/** w11573: one worker (or one other thing) that holds up a project's disconnect. Never what it works on. */
export interface LeavingRun {
  /** Its session id. */
  id: string;
  sandbox?: string;
  /** "its turn runs", in a few words. */
  what: string;
}

/** At most this many are named. */
export const LEAVING_RUNS_MAX = 40;

/** From another process: only what has the right shape, cut to length. */
export function leavingRuns(v: unknown): LeavingRun[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.slice(0, LEAVING_RUNS_MAX).flatMap((x) => {
    const r = x as Partial<LeavingRun> | null;
    if (!r || typeof r.id !== 'string' || !r.id || typeof r.what !== 'string') return [];
    return [{ id: r.id.slice(0, 80), ...(typeof r.sandbox === 'string' && r.sandbox ? { sandbox: r.sandbox.slice(0, 80) } : {}), what: r.what.slice(0, 120) }];
  });
}

/** w8946: parent state returned in POST /report answers so a shared-root child stays in sync with parent pause/grow/sessions. */
export interface ChildReportReply {
  ok: boolean;
  paused?: { paused: boolean; reason?: string; detail?: string };
  devDriveHold?: boolean;
  hubSessions?: string[];
  /** w11545: the project is being unassigned: start nothing, let each turn end, end the workers, then report `drained`. */
  leaving?: boolean;
  /** Since when (ISO), across restarts of either daemon. */
  leavingSince?: string;
  /** w11634: the computer's CI runners as the main daemon last looked, for a full-profile child's portal to show. */
  ciRunners?: CiRunnersReport;
  /** w11634: what a hold or a pause does to them; null: none. */
  runnerHold?: RunnerHoldReport | null;
  /** w11819: a build of one of this project's workers that fills the disk (machine/slotGrowthHand.ts): the main daemon never ends it itself. */
  growth?: GrowthOrder;
}

export interface AdmissionServerDeps {
  admission: Admission;
  /** The project a token is the child token of, or undefined. */
  projectOf(token: string): string | undefined;
  holds(): MachineHolds;
  /** A child's report (after its census is taken). */
  reported?(project: string, r: ChildReport): void;
  /** w8946: optional parent state piggybacked onto POST /report responses. */
  reportReply?(project: string, knowsWorkers?: boolean): Omit<ChildReportReply, 'ok'>;
  log(line: string): void;
  now?(): number;
}

const tokenSha = (t: string) => crypto.createHash('sha256').update(t).digest();

/** Whether two tokens are the same, in constant time. Exported for the daemon's token table. */
export function sameToken(a: string, b: string): boolean {
  return crypto.timingSafeEqual(tokenSha(a), tokenSha(b));
}

/** A new child token (written only into the child's secrets folder). */
export const newChildToken = () => crypto.randomBytes(32).toString('base64url');

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string' && x.length <= 200) ? (v as string[]) : undefined);

/**
 * The parent's loopback channel: POST /admit {sessionId, counted} answers {ok} or {ok: false, why}; POST /report
 * {counted, linked?, version?}. Only 127.0.0.1, only with a child's token. Resolves with its URL once it listens.
 */
export function startAdmissionServer(d: AdmissionServerDeps, port = 0): Promise<{ url: string; close(): Promise<void> }> {
  const now = d.now ?? Date.now;
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const project = auth ? d.projectOf(auth[1]) : undefined;
    if (!project) return reply(401, { ok: false, why: 'no child token' });
    if (req.method !== 'POST' || (req.url !== '/admit' && req.url !== '/report')) return reply(404, { ok: false, why: 'no such call' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 64 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        return reply(400, { ok: false, why: 'not JSON' });
      }
      const counted = strings(body.counted);
      if (!counted) return reply(400, { ok: false, why: 'counted is a list of session ids' });
      d.admission.report(project, counted, now());
      if (req.url === '/report') {
        d.reported?.(project, {
          counted,
          ...(body.linked === true ? { linked: true } : {}),
          ...(typeof body.version === 'string' ? { version: body.version.slice(0, 80) } : {}),
          ...(typeof body.idleForGrow === 'boolean' ? { idleForGrow: body.idleForGrow } : {}),
          ...(typeof body.unityEditors === 'number' && Number.isInteger(body.unityEditors) && body.unityEditors >= 0 ? { unityEditors: body.unityEditors } : {}),
          ...(body.holding === true ? { holding: true } : {}),
          ...(body.drained === true ? { drained: true } : {}),
          ...(Array.isArray(body.running) ? { running: leavingRuns(body.running) } : {}),
        });
        const extra = d.reportReply?.(project, body.knowsWorkers === true) ?? {};
        return reply(200, { ok: true, ...extra });
      }
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.length <= 200 ? body.sessionId : undefined;
      if (!sessionId) return reply(400, { ok: false, why: 'no sessionId' });
      const why = d.admission.admit(project, sessionId, d.holds(), now());
      d.log(why ? `admission: ${project}'s start of ${sessionId} refused: ${why}` : `admission: ${project}'s start of ${sessionId} admitted`);
      reply(200, why ? { ok: false, why } : { ok: true });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const a = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${a.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

/** The channel file a parent wrote into its child's secrets folder, or undefined. */
export function readChannel(file: string): AdmissionChannel | undefined {
  try {
    return channelOf(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function channelOf(text: string): AdmissionChannel | undefined {
  const c = JSON.parse(text) as AdmissionChannel;
  return typeof c.url === 'string' && typeof c.token === 'string' ? c : undefined;
}

/** One call to the parent's channel; its JSON answer. */
async function call(file: string, what: '/admit' | '/report', body: unknown, timeoutMs: number): Promise<ChildReportReply & { why?: string }> {
  // Off the event loop (w11807): a child reports every 15 s. No channel refuses, as readChannel's undefined does.
  const c = await fs.promises.readFile(file, 'utf8').then(channelOf).catch(() => undefined);
  if (!c) throw new Error(`no admission channel in ${file}`);
  const r = await fetch(`${c.url}${what}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.status !== 200) throw new Error(`the parent answered ${r.status}${typeof j.why === 'string' ? `: ${j.why}` : ''}`);
  const ciRunners = ciRunnersReportOf(j.ciRunners);
  const runnerHold = runnerHoldReportOf(j.runnerHold);
  const growth = growthOrderOf(j.growth);
  return {
    ok: j.ok === true,
    ...(ciRunners ? { ciRunners } : {}),
    ...(runnerHold !== undefined ? { runnerHold } : {}),
    ...(growth ? { growth } : {}),
    ...(typeof j.why === 'string' ? { why: j.why } : {}),
    ...(j.paused && typeof j.paused === 'object' ? { paused: j.paused as ChildReportReply['paused'] } : {}),
    ...(typeof j.devDriveHold === 'boolean' ? { devDriveHold: j.devDriveHold } : {}),
    ...(j.leaving === true ? { leaving: true } : {}),
    ...(typeof j.leavingSince === 'string' ? { leavingSince: j.leavingSince } : {}),
    ...(Array.isArray(j.hubSessions) ? { hubSessions: j.hubSessions.filter((s): s is string => typeof s === 'string') } : {}),
  };
}

/**
 * A child's ask before it starts `sessionId`: undefined when the parent admits it, else why not. A parent that does not
 * answer refuses it (fail closed: the start goes back to its queue).
 */
export async function askAdmission(file: string, sessionId: string, counted: string[], timeoutMs = ADMISSION.ASK_TIMEOUT_MS): Promise<string | undefined> {
  try {
    const r = await call(file, '/admit', { sessionId, counted }, timeoutMs);
    return r.ok ? undefined : (r.why ?? `refused ${ADMISSION_TAG}`);
  } catch (e) {
    return `the machine's parent daemon did not answer its admission (${(e as Error).message}); send again in a minute ${ADMISSION_TAG}`;
  }
}

/** A child's report to its parent; false when the parent did not take it. */
export async function reportToParent(file: string, r: ChildReport, timeoutMs = ADMISSION.ASK_TIMEOUT_MS): Promise<boolean> {
  try {
    return (await call(file, '/report', r, timeoutMs)).ok;
  } catch {
    return false;
  }
}

/** w8946: report to parent and return its full control reply (paused, devDriveHold, hubSessions), or undefined on error. */
export async function reportToParentFull(file: string, r: ChildReport, timeoutMs = ADMISSION.ASK_TIMEOUT_MS): Promise<ChildReportReply | undefined> {
  try {
    const ans = await call(file, '/report', r, timeoutMs);
    return ans.ok ? ans : undefined;
  } catch {
    return undefined;
  }
}
