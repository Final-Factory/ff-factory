import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { ROLLOUT_LIMITS, linkReportSummary, linkSlotsNotFilled } from './machineRollout.ts';
import type { LinkUpdateFlags, LinkUpdateReport } from './machineProtocol.ts';
import { MACHINE_ID } from './machineTokens.ts';
import { trimLog } from './updateLog.ts';
import type { Requester } from '../shared/types.ts';

/**
 * w10760: Daemon-link update + tools + post-tools daemon restart for worker-root machines in a project cell (cellMode).
 *
 * Project cells have no ops_worker of their own and do not run automatic machine rollouts. A standalone noSsh worker-root
 * machine enrolled directly in a cell (such as Lens Scout's cassidy-pc) updates over its daemon link via the hub's
 * ops_worker machine_update (with project + optional install_tools) over the signed hub<->cell internal channel:
 *   - POST /internal/machine-update        -> validates & starts the async update (-> tools -> restart) job, returns jobId
 *   - POST /internal/machine-update-status -> returns bounded job state/reports for hub polling (fits under CALL_BODY_MAX)
 */

/** Cap each report's log tail sent over /internal/machine-update-status so the JSON stays well under CellProxy's 64 KB limit. */
export const CELL_UPDATE_LOG_MAX = 16 * 1024;
export const CELL_MACHINE_UPDATES_FILE = 'cell-machine-updates.json';
const MAX_JOBS = 50;
const JOB_TTL_MS = 60 * 60_000;
const DEFAULT_WAIT_ONLINE_MS = 45_000;
const DEFAULT_POLL_MS = 5_000;
/** w10802: matches ROLLOUT_LIMITS.toolsLinkMs so hub polling does not time out during long tools runs. */
export const DEFAULT_MAX_WAIT_MS = ROLLOUT_LIMITS.toolsLinkMs;
const MAX_CONSECUTIVE_POLL_ERRORS = 12;

/** Allowed LinkUpdateFlags keys accepted over /internal/machine-update (rejects arbitrary keys). */
const ALLOWED_FLAG_KEYS: ReadonlySet<string> = new Set([
  'maxSandboxes',
  'maxAgentsPerSandbox',
  'maxUnity',
  'devDrive',
  'moveToDevDrive',
  'devDriveMaxGB',
  'workerFence',
  'workerCaps',
  'transcriptLock',
  'storeLock',
  'updateLock',
  'editorTmpdir',
  'editorFence',
  'workerPrefFence',
  'pathFence',
  'mediumAgentFolders',
  'daemonTmpdir',
  'toolsDiskLock',
  'winCiFirst',
  'sharedLock',
  'runnerPriority',
  'hostRestage',
  'longRuns',
  'runnerEnvHeal',
  'runnerListenerHeal',
  'workerSsh',
  'runnerPlace',
  'integrityLockGameData',
  'transcriptLabels',
  'liveRunGuard',
  'workerIsolation',
  'readLog',
  'editorGitPackages',
  'slotFence',
  'ownTemp',
  'sandboxRootLock',
  'ffuSlotsLock',
  'slotClaudeHome',
  'ffuSlotLease',
  'ffuCacheShare',
  'ffuTakeSweep',
  'ffuFirstSweep',
  'deadSlotCache',
  'ffuTakeAdmission',
  'runnerTargetCap',
  'smallLeavings',
  'playerCache',
  'helperHeal',
  'machineConfig',
  'machineConfigWriters',
  'machineStandard',
  'rustBuildJobs',
]);

export interface CellMachineUpdateStartRequest {
  machine: string;
  flags?: LinkUpdateFlags;
  tools: boolean;
  restartAfterTools: boolean;
}

export interface CellMachineUpdateRestart {
  ok: boolean;
  online?: boolean;
  error?: string;
}

export interface CellMachineUpdateSnapshot {
  jobId: string;
  machine: string;
  tools: boolean;
  restartAfterTools: boolean;
  done: boolean;
  status: 'updating' | 'tools' | 'restarting' | 'ok' | 'failed';
  startedAt: string;
  finishedAt?: string;
  update?: LinkUpdateReport;
  toolsReport?: LinkUpdateReport;
  restart?: CellMachineUpdateRestart;
  error?: string;
}

export interface CellMachineUpdateDeps {
  project: string;
  /** w10802: cell data directory for persisting job snapshots across cell restarts. */
  dataDir?: string;
  machine(id: string): { id: string; root?: string; local?: boolean; platform?: string } | undefined;
  canLink(id: string): boolean;
  linkProblem?(id: string): string | undefined;
  isOnline(id: string): boolean;
  linkUpdate(id: string, flags?: LinkUpdateFlags): Promise<LinkUpdateReport>;
  linkTools(id: string): Promise<LinkUpdateReport>;
  linkRestart(id: string): Promise<void>;
  log(line: string): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitOnlineMs?: number;
}

/** Validate POST /internal/machine-update body. Returns error string or parsed request. */
export function checkCellMachineUpdateStart(body: unknown): CellMachineUpdateStartRequest | string {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : undefined) as Record<string, unknown> | undefined;
  if (!b) return 'body must be a JSON object';
  const machine = typeof b.machine === 'string' ? b.machine.trim().toLowerCase() : '';
  if (!MACHINE_ID.test(machine)) return 'machine is a machine id: lower-case letters, digits and dashes, at most 24';
  if (b.tools !== undefined && typeof b.tools !== 'boolean') return 'tools must be a boolean';
  const tools = b.tools === true;
  if (b.restartAfterTools !== undefined && typeof b.restartAfterTools !== 'boolean') return 'restartAfterTools must be a boolean';
  const restartAfterTools = b.restartAfterTools ?? tools;
  let flags: LinkUpdateFlags | undefined;
  if (b.flags !== undefined) {
    if (!b.flags || typeof b.flags !== 'object' || Array.isArray(b.flags)) return 'flags must be an object';
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b.flags as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (!ALLOWED_FLAG_KEYS.has(k)) return `flags: unknown key "${k}"`;
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return `flags.${k}: must be a string, number or boolean`;
      clean[k] = v;
    }
    if (Object.keys(clean).length) flags = clean as LinkUpdateFlags;
  }
  return { machine, flags, tools, restartAfterTools };
}

/** Validate POST /internal/machine-update-status body. Returns error string or jobId. */
export function checkCellMachineUpdateStatus(body: unknown): string | { jobId: string } {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : undefined) as Record<string, unknown> | undefined;
  const jobId = typeof b?.jobId === 'string' ? b.jobId.trim() : '';
  if (!jobId || jobId.length > 64) return 'jobId is required (up to 64 characters)';
  return { jobId };
}

function trimReport(r: LinkUpdateReport): LinkUpdateReport {
  if (!r.log || r.log.length <= CELL_UPDATE_LOG_MAX) return { ...r };
  return { ...r, log: trimLog(r.log, CELL_UPDATE_LOG_MAX) };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
});

/** Cell-side runner for daemon-link updates (+ optional tools + daemon restart) triggered by the hub over /internal. */
export class CellMachineUpdates {
  private readonly d: CellMachineUpdateDeps;
  private readonly jobs = new Map<string, CellMachineUpdateSnapshot>();
  private readonly file?: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly waitOnlineMs: number;

  constructor(d: CellMachineUpdateDeps) {
    this.d = d;
    this.file = d.dataDir ? path.join(d.dataDir, CELL_MACHINE_UPDATES_FILE) : undefined;
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? defaultSleep;
    this.waitOnlineMs = d.waitOnlineMs ?? DEFAULT_WAIT_ONLINE_MS;
    this.load();
  }

  private load() {
    if (!this.file) return;
    const saved = readJsonDurable<CellMachineUpdateSnapshot[]>(this.file, { generations: 0 });
    if (!Array.isArray(saved)) return;
    let changed = false;
    for (const j of saved) {
      if (!j || typeof j.jobId !== 'string' || typeof j.machine !== 'string') continue;
      if (!j.done) {
        j.done = true;
        j.status = 'failed';
        j.finishedAt = new Date(this.now()).toISOString();
        j.error = 'cell restarted while this update job was in flight; check the machine status to see whether the update landed';
        changed = true;
      }
      this.jobs.set(j.jobId, j);
    }
    this.prune();
    if (changed) this.save();
  }

  private save() {
    if (!this.file) return;
    saveJsonSoon(this.file, [...this.jobs.values()], { generations: 0 }, (e) => {
      this.d.log(`cell ${this.d.project}: could not save machine update jobs: ${e.message}`);
    });
  }

  /** Handle POST /internal/machine-update. Validates synchronously and starts the async job. */
  start(body: unknown): { status: number; body: Record<string, unknown> } {
    this.prune();
    const parsed = checkCellMachineUpdateStart(body);
    if (typeof parsed === 'string') return { status: 400, body: { error: parsed } };
    const { machine: id, flags, tools, restartAfterTools } = parsed;
    const m = this.d.machine(id);
    if (!m) return { status: 404, body: { error: `no machine "${id}" in project "${this.d.project}"` } };
    if (m.local) return { status: 400, body: { error: `${m.id} is the cell's own host, not a worker-root daemon-link machine` } };
    if (!m.root) return { status: 400, body: { error: `${m.id} is not a worker root install (no root folder known)` } };
    if (!this.d.canLink(m.id)) {
      const why = this.d.linkProblem?.(m.id) ?? `${m.id}'s daemon does not update over its link (offline, not a worker root install, or a daemon from before w1596)`;
      return { status: 409, body: { error: why } };
    }
    const active = [...this.jobs.values()].find((j) => j.machine === m.id && !j.done);
    if (active) {
      return { status: 409, body: { error: `a daemon-link update for ${m.id} is already running (job ${active.jobId}, status ${active.status})` } };
    }
    const jobId = randomUUID();
    const job: CellMachineUpdateSnapshot = {
      jobId,
      machine: m.id,
      tools,
      restartAfterTools,
      done: false,
      status: 'updating',
      startedAt: new Date(this.now()).toISOString(),
    };
    this.jobs.set(jobId, job);
    this.save();
    this.d.log(`cell ${this.d.project}: starting daemon-link update for ${m.id} (job ${jobId.slice(0, 8)}, tools=${tools}, restartAfterTools=${restartAfterTools})`);
    void this.run(job, flags);
    return { status: 200, body: { ok: true, jobId, machine: m.id, tools, restartAfterTools } };
  }

  /** Handle POST /internal/machine-update-status. */
  status(body: unknown): { status: number; body: Record<string, unknown> } {
    const parsed = checkCellMachineUpdateStatus(body);
    if (typeof parsed === 'string') return { status: 400, body: { error: parsed } };
    const job = this.jobs.get(parsed.jobId);
    if (!job) return { status: 404, body: { error: `no machine update job "${parsed.jobId}"` } };
    return { status: 200, body: { ...job } };
  }

  private async run(job: CellMachineUpdateSnapshot, flags?: LinkUpdateFlags): Promise<void> {
    const finish = (status: 'ok' | 'failed', error?: string) => {
      job.status = status;
      if (error) job.error = error;
      job.done = true;
      job.finishedAt = new Date(this.now()).toISOString();
      this.save();
    };
    try {
      const updateReport = await this.d.linkUpdate(job.machine, flags);
      job.update = trimReport(updateReport);
      this.save();
      if (!updateReport.ok) {
        this.d.log(`cell ${this.d.project}: daemon-link update for ${job.machine} did not succeed (ok=false, deferred=${updateReport.deferred ?? 'none'})`);
        return finish('failed');
      }
      if (!job.tools) {
        this.d.log(`cell ${this.d.project}: daemon-link update for ${job.machine} succeeded`);
        return finish('ok');
      }
      job.status = 'tools';
      this.save();
      const ready = await this.waitFor(() => this.d.canLink(job.machine), this.waitOnlineMs);
      if (!ready) {
        this.d.log(`cell ${this.d.project}: ${job.machine} did not reconnect with link support before tools step`);
        return finish('failed', `${job.machine}'s daemon did not reconnect with link update support after the update, so the tools step could not run`);
      }
      this.d.log(`cell ${this.d.project}: starting daemon-link tools step for ${job.machine} (job ${job.jobId.slice(0, 8)})`);
      const toolsReport = await this.d.linkTools(job.machine);
      job.toolsReport = trimReport(toolsReport);
      this.save();
      if (!toolsReport.ok) {
        this.d.log(`cell ${this.d.project}: daemon-link tools step for ${job.machine} failed (exit ${toolsReport.exit})`);
        return finish('failed');
      }
      if (job.restartAfterTools) {
        job.status = 'restarting';
        this.save();
        this.d.log(`cell ${this.d.project}: restarting ${job.machine}'s daemon after tools step so it picks up newly installed pinned binaries`);
        try {
          await this.d.linkRestart(job.machine);
        } catch (e) {
          const msg = (e as Error).message;
          job.restart = { ok: false, error: msg };
          this.d.log(`cell ${this.d.project}: post-tools daemon restart for ${job.machine} failed: ${msg}`);
          return finish('failed', `tools succeeded, but daemon restart failed: ${msg}`);
        }
        // Wait briefly for the daemon to drop (if it has not already) and come back online.
        await this.waitFor(() => !this.d.isOnline(job.machine), Math.min(10_000, this.waitOnlineMs));
        const online = await this.waitFor(() => this.d.isOnline(job.machine), this.waitOnlineMs);
        job.restart = { ok: true, online };
        this.d.log(`cell ${this.d.project}: post-tools daemon restart for ${job.machine} completed (online=${online})`);
      }
      finish('ok');
    } catch (e) {
      const msg = (e as Error).message;
      this.d.log(`cell ${this.d.project}: daemon-link update job ${job.jobId.slice(0, 8)} for ${job.machine} threw: ${msg}`);
      finish('failed', msg);
    }
  }

  private async waitFor(cond: () => boolean, limitMs: number): Promise<boolean> {
    if (cond()) return true;
    const deadline = this.now() + limitMs;
    const stepMs = Math.min(1_000, Math.max(10, Math.floor(limitMs / 10)));
    while (this.now() < deadline) {
      await this.sleep(stepMs);
      if (cond()) return true;
    }
    return cond();
  }

  private prune() {
    const cutoff = this.now() - JOB_TTL_MS;
    for (const [id, j] of this.jobs) {
      if (j.done && j.finishedAt && Date.parse(j.finishedAt) < cutoff) this.jobs.delete(id);
    }
    while (this.jobs.size > MAX_JOBS) {
      const oldest = [...this.jobs.entries()].find(([, j]) => j.done);
      if (!oldest) break;
      this.jobs.delete(oldest[0]);
    }
  }
}

/** Format the hub orchestrator's [machine update for wNNN] report from a finished cell job snapshot. */
export function formatCellMachineUpdateReport(project: string, workId: string, snap: CellMachineUpdateSnapshot): string {
  const sections: string[] = [];
  if (snap.update) {
    const r = snap.update;
    const commits = r.before || r.after ? ` ${r.before?.slice(0, 9) ?? '?'} → ${r.after?.slice(0, 9) ?? '?'}.` : '';
    const head = r.ok
      ? `${snap.machine} (project ${project}) updated over its daemon's link.${commits}`
      : r.deferred === 'asleep'
        ? `${snap.machine} (project ${project}) update over its daemon's link was DEFERRED, not failed: ${r.note ?? 'the machine slept'}.${commits}`
        : `${snap.machine} (project ${project}) update over its daemon's link FAILED: ${r.note ?? `its job exited ${r.exit}`}.${commits}${r.rollback ? ` Put back: ${r.rollback}.` : ''}`;
    const lines = linkReportSummary(r).summary.map((l) => `    ${l}`);
    sections.push(lines.length ? `${head}\n${lines.join('\n')}` : head);
  } else if (snap.error) {
    sections.push(`${snap.machine} (project ${project}) update over its daemon's link did not run: ${snap.error}.`);
  }
  if (snap.toolsReport) {
    const t = snap.toolsReport;
    const unfilled = t.ok ? linkSlotsNotFilled(t) : undefined;
    const head = unfilled
      ? `Agent tools step on ${snap.machine} put the plugins on master, but ${unfilled}.`
      : t.ok
      ? `Agent tools step succeeded on ${snap.machine}.`
      : `Agent tools step FAILED on ${snap.machine}: ${t.note ?? `its job exited ${t.exit}`}.`;
    const lines = linkReportSummary(t).summary.map((l) => `    ${l}`);
    sections.push(lines.length ? `${head}\n${lines.join('\n')}` : head);
  }
  if (snap.restart) {
    if (snap.restart.ok) {
      sections.push(`Post-tools daemon restart sent to ${snap.machine}${snap.restart.online === true ? ' (daemon is back online).' : snap.restart.online === false ? ' (daemon has not reconnected yet; check its status shortly).' : '.'}`);
    } else {
      sections.push(`Post-tools daemon restart FAILED on ${snap.machine}: ${snap.restart.error ?? 'unknown error'}.`);
    }
  }
  if (snap.error && snap.update) {
    sections.push(`Error: ${snap.error}`);
  }
  const tail = `Check ${snap.machine}'s status in project "${project}", tell the person, and close ${workId} with update_work once it is done.${snap.update?.rollback === 'failed' ? ' Its daemon needs a person (its daemon log): say so first.' : ''}`;
  return `[machine update for ${workId}] ${sections.join('\n')}\n${tail}`;
}

export interface HubCellMachineUpdateDeps {
  hasCell(project: string): boolean;
  call(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  tell(person: Requester, text: string, callerSessionId?: string): void;
  log(line: string): void;
  pollMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Hub-side starter and poller for cell daemon-link updates over the signed hub<->cell internal channel. */
export class HubCellMachineUpdates {
  private readonly d: HubCellMachineUpdateDeps;
  private readonly pollMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(d: HubCellMachineUpdateDeps) {
    this.d = d;
    this.pollMs = d.pollMs ?? DEFAULT_POLL_MS;
    this.maxWaitMs = d.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? defaultSleep;
  }

  async start(o: {
    project: string;
    machine: string;
    workId: string;
    person: Requester;
    flags?: LinkUpdateFlags;
    tools: boolean;
    restartAfterTools: boolean;
    callerSessionId?: string;
  }): Promise<string> {
    if (!this.d.hasCell(o.project)) {
      throw new Error(`project "${o.project}" has no configured cell on this hub`);
    }
    const r = await this.d.call(o.project, '/internal/machine-update', {
      machine: o.machine,
      ...(o.flags && Object.keys(o.flags).length ? { flags: o.flags } : {}),
      tools: o.tools,
      restartAfterTools: o.restartAfterTools,
    });
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(r.body) as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }
    if (r.status !== 200 || typeof parsed?.jobId !== 'string') {
      const detail = typeof parsed?.error === 'string' ? parsed.error : r.status === 404 ? 'this cell does not support /internal/machine-update yet (pull/restart the cell to pick up w10760)' : (r.body || `HTTP ${r.status || 'unreachable'}`);
      throw new Error(`cell "${o.project}" refused machine update for ${o.machine}: ${detail}`);
    }
    const jobId = parsed.jobId;
    const named = o.flags ? Object.entries(o.flags).map(([k, v]) => `${k} ${v}`).join(', ') : '';
    this.d.log(`ops-worker: ${o.person.userId} started daemon-link update of ${o.machine} in cell "${o.project}" for ${o.workId} (job ${jobId.slice(0, 8)}, tools=${o.tools}, restartAfterTools=${o.restartAfterTools})`);
    void this.poll(o.project, o.machine, o.workId, o.person, jobId, o.callerSessionId);
    const toolsNote = o.tools
      ? ` Once the update succeeds, the cell will run the agent tools step (form: 'tools')${o.restartAfterTools ? ' and restart the daemon so it picks up the newly installed pinned binaries' : ''}.`
      : '';
    return `Updating ${o.machine} in project "${o.project}" over its daemon's link (w10760; job ${jobId.slice(0, 8)}, no ssh, no worker job)${named ? ` with ${named}` : ' with no setting changed'}.${toolsNote} The hub will send its outcome to you as a [machine update] message when it ends. It does not close ${o.workId}: tell ${o.person.displayName} what it says, and close the request with update_work once it is done.`;
  }

  private async poll(project: string, machine: string, workId: string, person: Requester, jobId: string, callerSessionId?: string): Promise<void> {
    const deadline = this.now() + this.maxWaitMs;
    let consecutiveErrors = 0;
    while (this.now() < deadline) {
      await this.sleep(this.pollMs);
      const r = await this.d.call(project, '/internal/machine-update-status', { jobId });
      if (r.status === 200) {
        consecutiveErrors = 0;
        let snap: CellMachineUpdateSnapshot | undefined;
        try {
          snap = JSON.parse(r.body) as CellMachineUpdateSnapshot;
        } catch {
          snap = undefined;
        }
        if (snap?.done) {
          this.d.tell(person, formatCellMachineUpdateReport(project, workId, snap), callerSessionId);
          return;
        }
        continue;
      }
      if (r.status === 404) {
        this.d.tell(person, `[machine update for ${workId}] ${machine} (project ${project}) update job ${jobId.slice(0, 8)} is no longer known to the cell (the cell may have restarted while the job ran). Check ${machine}'s status in project "${project}" to see whether the update landed.`, callerSessionId);
        return;
      }
      consecutiveErrors++;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        this.d.tell(person, `[machine update for ${workId}] lost contact with cell "${project}" while polling ${machine}'s update job ${jobId.slice(0, 8)} (last status ${r.status || 'unreachable'}). Check ${machine}'s status in project "${project}".`, callerSessionId);
        return;
      }
    }
    this.d.tell(person, `[machine update for ${workId}] timed out waiting for ${machine}'s daemon-link update job ${jobId.slice(0, 8)} in project "${project}" after ${Math.round(this.maxWaitMs / 60_000)} min. Check ${machine}'s status in project "${project}".`, callerSessionId);
  }
}
