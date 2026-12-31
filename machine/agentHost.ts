// Agent hosts (w605, docs/machines.md "Agents outlive their daemon"). Each agent process a machine daemon runs lives in
// a host process of its own, started detached, so a daemon restart, an update or a reinstall leaves it running and the
// next daemon takes it back. The host runs the AgentSession (the Agent SDK's query, its permission prompts, the guard
// hooks); the daemon reaches it only through files in <appDir>/hosts/<session id>/, one writer each:
//
//   in.jsonl     the daemon's commands, numbered (send, interrupt, stop, mode, decide, tool answers, the editor's state)
//   out.jsonl    everything the session records, in order (its record, transcript events with their seq set here,
//                images, deltas, signals, tool calls); the daemon forwards each line to the portal and keeps how far
//                it got in daemon.offset, so a new daemon forwards exactly what the last one had not (with
//                daemon.offset.stop, which a daemon going away writes when its poll's write may still land: the larger).
//                A killed daemon may have forwarded past that save; a new one reads those lines again, which is harmless
//                but for signals (a turn end acts twice), so daemon.signalled keeps how far the forwarded signals go (w6548)
//                and each signal carries daemon.key (this start's key) and its line's end, which the portal dedupes on (w7104)
//   host.json    the host's protocol, pid and start time; beat: its heartbeat, written every few seconds
//   state.json   the session's latest record, for a daemon that adopts the host
//   place.json   (the daemon's) the agent's folder and sandbox, without secrets
//   host.log     the host's own output
//
// The launch spec holds the run's secrets (docs/vault.md), so it reaches the host on its stdin and is never written
// down. A host therefore lives exactly as long as its agent process: idle between turns it stays up, and once the
// process ends the host closes, and the next message starts a new host that resumes the conversation.
//
//   node machine/agentHost.ts <host folder>      (started by the daemon; the start record comes on stdin)
import { guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import fs from 'node:fs';
import path from 'node:path';
import { applyDetachedSetup, launchDetached, type DetachedSetup } from '../server/spawnThread.ts';
import { ownGitEnvNow, setOwnGitEnv } from '../server/safeGit.ts';
import { childStarts, type StartStreak } from './startStreak.ts';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { AgentSession, isMidTurn, setQueryForTesting, type AutoCompaction, type SessionHandle, type SessionSink, type TurnEndMeta } from '../server/sessions.ts';
import { bus, type DistributiveOmit } from '../server/store.ts';
import { CATALOG, buildOptions, type CatalogTool, type LaunchSpec, type ToolHandler } from '../server/launch.ts';
import { TRANSCRIPTS } from './transcriptLock.ts';
import { addSecretEnv, redactSecrets, redactValue } from '../server/secrets.ts';
import type { FromDaemon, SignalName, SignalPos } from '../server/machineProtocol.ts';
import type { DeliveredAttachment, ImageInput, PermissionMode, Requester, SessionInfo, TranscriptEvent } from '../shared/types.ts';
import { NO_GITHUB_TOKEN } from '../shared/ghLogin.ts';
import { meterStates } from '../server/meterStates.ts';
import { sealStore } from '../server/transcriptSeal.ts';
import { scopeEndCause, scoped } from './linuxScope.ts';
import { HOST_WATCH, endHostTree, hostIdentity, pidAlive, realHostProcs, removeHostDir, type HostProcs } from './hostWatch.ts';
import { capNote, capsFor, capsModeOf, keepCapsLines, startWorkerCaps, type CapHit, type CapsMode } from './workerCaps.ts';
import { pushCapNote } from '../server/workerCapNotes.ts';
import { isMainModule } from './isMain.ts';
import type { Delivered } from './delivery.ts';
import { BEAT_STALE_MS, hostFiles, hostLook, readJson, readJsonAsync, type HostLook, type HostRecord } from './hostLook.ts';
import { startCheck } from '../server/startChecks.ts';
import { setOwnGhEnv } from '../server/ownGh.ts';
import { projectEnv } from '../server/projectRun.ts';
import { listedHostEnv } from './hostEnvList.ts';

export { pidAlive };
export { BEAT_STALE_MS, hostFiles, hostLook, type HostLook, type HostRecord } from './hostLook.ts';

/** Bumped when the files' messages change so that a daemon and a host of different versions would misread each other. */
export const HOST_PROTOCOL = 1;
/** How often a host writes its heartbeat (hostLook.ts BEAT_STALE_MS: how old one may be). */
export const BEAT_MS = 3000;
/** How often each side reads the other's file. */
const POLL_MS = 100;
/** w10826: daemon-side poll interval for idle hosts (not mid-turn, no recent output/commands); snaps back to POLL_MS immediately on activity. */
const IDLE_POLL_MS = 500;
const IDLE_AFTER_MS = 2000;
/** w6595: how long the daemon keeps a host's out.jsonl open between polls (it opens it again after that). */
const TAIL_KEEP_OPEN_MS = 2000;
/** A host given no message to deliver this long after it started closes (a daemon died between start and send). */
const IDLE_START_MS = 2 * 60_000;
/** After its agent process ended, how long a host waits for a message that would start it again before it closes. */
const CLOSE_GRACE_MS = 1500;
/** How long a host may take to write host.json after it was started. */
const START_MS = 60_000;
/**
 * How long a host waits for its daemon to answer a tool call before the call fails (w799): a daemon that dropped the
 * session never answers, and the agent hung on it. The longest a daemon's own handler may take is 15 min (a release's
 * symbol file: fetch_ffbox_symbols, w1542; a lab fixture, 15 plus a minute to look: fetch_lab_fixture, w3939; a Discord thread's files take 10: fetch_discord_thread_files; FFBox's history stops at 8: fetch_ffbox_history) plus the
 * downloads; 20 min is a guess with margin over that. A call that can take longer answers before it and goes on in the
 * background (timed_run's sending, w2928: machine/timedRunPack.ts ANSWER_WITHIN_MS).
 */
export const RPC_ANSWER_MS = 20 * 60_000;

/**
 * The hang watch (w3673): an agent mid-turn whose host still beats but whose agent shows no progress at all. 316ded29
 * (w3510 on lothdesktop) made its last tool call at 02:42 UTC 2026-11-08 and nothing after it for 12 h, while its host's
 * heartbeat (a timer, whatever its agent does) had ten daemon restarts adopt it "running, live".
 * - SILENT_MS: no transcript line, streamed text or tool call to the daemon this long mid-turn. No single step of a
 *   working agent is that silent: a foreground Bash call ends by 10 min (Claude Code's own limit), a call to this daemon
 *   by RPC_ANSWER_MS (20), a subagent's steps reach the transcript, and waiting on a person is waiting_permission.
 * - LOOK_MS: then its tools' CPU (the processes under its claude) is read twice, this far apart.
 * - BUSY_CPU_MS: that much CPU in LOOK_MS keeps it (a build, a timed run: flagged, looked at again every LOOK_MS) up to
 *   MAX_BUSY_MS. Measured on beast (Git bash): one turn of an `until grep …; do sleep 30; done` wait loop costs 0.115 s of
 *   CPU, 1.2 s per 5 min; a build or a test run uses minutes of CPU per 5 min.
 * - MAX_BUSY_MS (w11871): hard wall-time cap on a silent mid-turn agent kept alive by busy tools (default 90 min; 0 disables
 *   the cap). Worker 5d24bde9 (w100448 on beast/agent2) spun in a single Bash call burning 298.9 s of CPU per 5 min for
 *   287 min while holding beast/ffu slot3 stale because busy tools kept it indefinitely. 90 min clears measured healthy Unity
 *   batch builds (longest 36.9 min, machine/unityReaper.ts ORPHAN_MAX_AGE_MS = 90 min), contended Cargo builds (up to 56 min,
 *   docs/self-recovery.md) and 60-min foreground soaks, while catching infinite-loop child processes.
 * Otherwise its host's whole tree is ended ("its agent host made no progress ..."), and the portal resumes it (w2884's
 * hostDied, server/machines.ts HOST_DIED).
 */
export const HANG_WATCH = { SILENT_MS: 30 * 60_000, LOOK_MS: 5 * 60_000, BUSY_CPU_MS: 30_000, MAX_BUSY_MS: 90 * 60_000 };

/** Per-machine overrides for HANG_WATCH in daemon.json (w11871): minutes/seconds; unset or invalid fields keep the defaults. */
export interface HangWatchConfig {
  silentMin?: number;
  lookMin?: number;
  busyCpuSec?: number;
  maxBusyMin?: number;
}

/** Convert daemon.json `hangWatch` into partial HANG_WATCH ms overrides, ignoring invalid values (w11871). */
export function hangWatchLimits(cfg: HangWatchConfig | undefined): Partial<typeof HANG_WATCH> | undefined {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const out: Partial<typeof HANG_WATCH> = {};
  const pos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const nonNeg = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (pos(cfg.silentMin)) out.SILENT_MS = Math.round(cfg.silentMin * 60_000);
  if (pos(cfg.lookMin)) out.LOOK_MS = Math.round(cfg.lookMin * 60_000);
  if (nonNeg(cfg.busyCpuSec)) out.BUSY_CPU_MS = Math.round(cfg.busyCpuSec * 1000);
  if (nonNeg(cfg.maxBusyMin)) out.MAX_BUSY_MS = Math.round(cfg.maxBusyMin * 60_000);
  return Object.keys(out).length ? out : undefined;
}
/** What an agent's host writes only when its agent did something (w3673): `state` and `closed` come from the host too. */
const PROGRESS_OPS = new Set<HostMessage['op']>(['event', 'delta', 'amend', 'image', 'rpc', 'signal']);

/** CPU used between two reads of the same processes (`pid@start` → ms); a process new in `after` counts in full. */
export function cpuSince(before: Map<string, number>, after: Map<string, number>): number {
  let ms = 0;
  for (const [k, v] of after) ms += Math.max(0, v - (before.get(k) ?? 0));
  return ms;
}

const SIGNALS: SignalName[] = ['turnEnd', 'permission', 'result', 'ended', 'rateLimit', 'tempSize', 'workerCap', 'junctionRm'];

/** How long the end of a session waits for the portal to confirm its last lines before it leaves the folder for later (w11647). */
const DELIVER_WAIT_MS = 5000;

export const hostsDir = (appDir: string) => path.join(appDir, 'hosts');

/**
 * Follow a file one other process appends whole lines to: complete lines only, from a byte offset that can be kept
 * across restarts. Never rotated or capped (an image is one long line); the folder goes when its host is done.
 */
export class LineTail {
  private offset: number;
  private partial = Buffer.alloc(0);
  readonly file: string;
  private readonly onLine: (line: string) => void;
  /** w6595: an open read handle kept between polls, and the timer that closes it (keepOpenMs after it was opened). */
  private fd: number | undefined;
  private closer: NodeJS.Timeout | undefined;
  private readonly keepOpenMs: number;
  /**
   * `keepOpenMs` (w6595): keep the file open between polls for that long, then close it; the next poll opens it again.
   * The daemon's tail of each host's out.jsonl polls every POLL_MS, and opening the file each time held its loop 7 to 11 s
   * a minute with ~26 hosts on a busy disk (LothDesktop, 2026-11-27 22:57Z). 0 (the default): open and close every poll.
   */
  constructor(file: string, onLine: (line: string) => void, offset = 0, keepOpenMs = 0) {
    this.file = file;
    this.onLine = onLine;
    this.offset = offset;
    this.keepOpenMs = keepOpenMs;
  }

  /** Polls under way (a line's handler may close the tail, or poll it again, while a poll reads). */
  private depth = 0;
  /** Handles let go of while a poll read them: closed once the outermost poll is done. */
  private deferred: number[] = [];

  /**
   * Let go of the kept handle now (before its folder is removed); a later poll opens the file again. `later` (the keep-open
   * timer, w6639): closed off the loop, where one close held BEAST's daemon 56.6 s (2026-11-28 00:54Z); nothing waits on it.
   */
  close(later = false) {
    this.openGen++;
    clearTimeout(this.closer);
    this.closer = undefined;
    const fd = this.fd;
    this.fd = undefined;
    if (fd === undefined) return;
    if (this.depth > 0) this.deferred.push(fd);
    else if (later) this.closeLater(fd);
    else closeQuietly(fd);
  }

  /** How far whole lines have been read. */
  get position() {
    return this.offset - this.partial.length;
  }

  /** Where the line onLine is handling now ends (its newline included), as a byte offset (w6548). */
  lineEnd = 0;

  /**
   * Read what was appended since the last call. `openOffLoop` (w6695, the daemon's poll timer): when the kept handle has
   * to be opened again, open it off the loop and read on the next poll, as reopening it held BEAST's daemon 6.9 s and 7.9 s
   * (2026-11-28 04:28Z). An open handle's size is asked off the loop too (w11127: one fstat held it for 5.9 s), and only a
   * file that grew is read; `after` then runs. Calls that must read now (adopting a host, one that has gone) do it all here.
   */
  poll(openOffLoop = false, after?: () => void) {
    if (openOffLoop && this.keepOpenMs > 0) {
      if (this.fd === undefined) this.openLater();
      else this.lookLater(this.fd, after);
      return;
    }
    this.read();
  }

  /** w11127: a size being asked off the loop. */
  private looking = false;

  private lookLater(fd: number, after?: () => void) {
    if (this.looking) return;
    this.looking = true;
    // As a poll under way: a close() meanwhile leaves the handle open until the answer is here, so its number is not reused.
    this.depth++;
    this.closing++;
    const gen = this.openGen;
    fs.fstat(fd, (err, st) => {
      this.looking = false;
      this.endRead();
      this.closing--;
      if (gen !== this.openGen || this.fd !== fd) return;
      if (err) {
        console.log(new Date().toISOString(), `reading ${this.file}: ${err.message}`);
        this.close(true);
        return;
      }
      if (st.size <= this.offset) return;
      this.read(st.size);
      after?.();
    });
  }

  private endRead() {
    if (--this.depth === 0) for (const d of this.deferred.splice(0)) this.closeLater(d);
  }

  /** Reads and handles what is there; `known` is the size, when it was just asked. */
  private read(known?: number) {
    let fd = this.fd;
    let own = false;
    this.depth++;
    try {
      if (fd === undefined) {
        fd = fs.openSync(this.file, 'r');
        if (this.keepOpenMs > 0) {
          this.fd = fd;
          this.closer = setTimeout(() => this.close(true), this.keepOpenMs);
          this.closer.unref?.();
        } else own = true;
      }
      const size = known ?? fs.fstatSync(fd).size;
      while (this.offset < size) {
        const buf = Buffer.alloc(Math.min(size - this.offset, 8 * 1024 * 1024));
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        if (n <= 0) break;
        let at = this.offset - this.partial.length;
        this.offset += n;
        let data = Buffer.concat([this.partial, buf.subarray(0, n)]);
        for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10)) {
          const line = data.subarray(0, i).toString('utf8').replace(/\r$/, '');
          data = data.subarray(i + 1);
          at += i + 1;
          this.lineEnd = at;
          if (line.trim()) this.onLine(line);
        }
        this.partial = Buffer.from(data);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.log(new Date().toISOString(), `reading ${this.file}: ${(e as Error).message}`);
      // A kept handle that failed is not kept: the next poll opens the file again.
      if (fd !== undefined && fd === this.fd) this.close();
    } finally {
      // w6639: off the loop (a close here held BEAST's daemon 6.7 s, 2026-11-28 01:00Z): nothing waits on these.
      if (own && fd !== undefined) this.closeLater(fd);
      this.endRead();
    }
  }

  /** w6639: handles closed off the loop that have not closed yet (a folder removal on Windows fails while one is open). */
  closing = 0;

  /** w6695: an open under way off the loop; close() since it began (openGen moved on) closes what it opens. */
  private opening = false;
  private openGen = 0;

  private openLater() {
    if (this.opening) return;
    this.opening = true;
    // Counted as a handle still closing: a folder removal meanwhile retries (start()) instead of failing on it.
    this.closing++;
    const gen = this.openGen;
    fs.open(this.file, 'r', (err, fd) => {
      this.opening = false;
      this.closing--;
      if (err) {
        if (err.code !== 'ENOENT') console.log(new Date().toISOString(), `reading ${this.file}: ${err.message}`);
        return;
      }
      // Let go of meanwhile, or a poll that had to read at once opened it itself.
      if (gen !== this.openGen || this.fd !== undefined) {
        this.closeLater(fd);
        return;
      }
      this.fd = fd;
      this.closer = setTimeout(() => this.close(true), this.keepOpenMs);
      this.closer.unref?.();
    });
  }

  /** w6639: close a handle with no one waiting on it, off the loop (libuv's thread pool). */
  private closeLater(fd: number) {
    this.closing++;
    fs.close(fd, () => {
      this.closing--;
    });
  }
}

function closeQuietly(fd: number) {
  try {
    fs.closeSync(fd);
  } catch {
    // already closed
  }
}

/** Digits of every offset written (w6519): the largest safe integer has 16. */
export const OFFSET_WIDTH = 16;
/** An offset as it is written in daemon.offset and daemon.offset.stop: zero-padded, which Number() and every older daemon read as it. */
export const offsetText = (at: number) => String(at).padStart(OFFSET_WIDTH, '0');

/**
 * The position of the signal an agent host is forwarding now (w7104), for the daemon's forwarder: taken by its name and
 * once, so a signal a listener sets off inside that one's emit (an 'ended') goes without it, never as its repeat.
 */
export function takeSignalPos(s: unknown, name: SignalName): SignalPos | undefined {
  const h = s as { signalPos?: SignalPos & { name: SignalName } };
  const sp = h.signalPos;
  if (!sp || sp.name !== name) return undefined;
  h.signalPos = undefined;
  return { host: sp.host, at: sp.at };
}


const CREDENTIAL_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN'] as const;

/**
 * The credentials a run's environment gives, as a hash (w1745): never the values, so the host folder holds no secret. `gitEnv`
 * (w11548): its host's git is kept from the computer's logins; none leaves the hash as it was.
 */
export function credsOf(env: Record<string, string | undefined> | undefined, gitEnv?: Record<string, string | undefined>): string {
  const h = createHash('sha256');
  for (const k of CREDENTIAL_ENV) h.update(`${k}=${env?.[k] ?? ''};`);
  if (gitEnv) h.update(`git=${JSON.stringify(gitEnv)};`);
  return h.digest('hex').slice(0, 32);
}

/**
 * The shared-lock environment a run's host started with (w6287), as a hash: the variables daemon.json `sharedLock` decides
 * for a sandbox agent (HostDeps.lockEnv: its slot's cache clones, audit folder and FF_PLAYER_BROKER; none when off).
 */
export function lockEnvOf(env: Record<string, string> | undefined): string {
  const h = createHash('sha256');
  for (const k of Object.keys(env ?? {}).sort()) h.update(`${k}=${env![k]};`);
  return h.digest('hex').slice(0, 32);
}

/** w6287: what a stale shared-lock environment does to an idle adopted agent: warn logs it, on ends it between turns. */
export type RestageMode = 'warn' | 'on';
export const restageModeOf = (v: unknown): RestageMode => (v === 'on' ? 'on' : 'warn');

/**
 * The FF Factory code this process loaded (w2625): the commit its install's machine/VERSION names, read once at load, so a
 * daemon and each host it starts know what they run. A checkout without the file reads '' (alike everywhere). Fake hosts
 * only (tests): FF_AGENT_HOST_CODE stands in for it.
 */
export const LOADED_CODE = ((): string => {
  if (process.env.FF_AGENT_HOST_FAKE === '1' && process.env.FF_AGENT_HOST_CODE) return process.env.FF_AGENT_HOST_CODE;
  try {
    return fs.readFileSync(path.join(import.meta.dirname, 'VERSION'), 'utf8').trim();
  } catch {
    return '';
  }
})();

/**
 * The worker tools a host started from `spec` serves, as a hash (w2625): the spec's tools this code's CATALOG knows (as
 * buildOptions leaves out the rest), each with its description and loading hints, in name order.
 */
export function toolsOf(spec: Pick<LaunchSpec, 'mcp'>): string {
  const tools = (spec.mcp?.tools ?? []).filter((t) => t.name in CATALOG).sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(JSON.stringify([spec.mcp?.server ?? '', tools.map((t) => [t.name, t.description, t.alwaysLoad ?? false, t.searchHint ?? ''])])).digest('hex').slice(0, 32);
}

/** What a daemon sends a host. `n` numbers them, so a host that closed says how many it carried out. */
export type HostCommand = { n: number } & (
  | { op: 'send'; info: Pick<SessionInfo, 'title' | 'model' | 'permissionMode' | 'sdkSessionId'>; text: string; from: 'human' | 'orchestrator' | 'system'; uuid: string; images?: ImageInput[]; requestedBy?: Requester; attachments?: DeliveredAttachment[] }
  | { op: 'interrupt' }
  /** w1469: FF Factory's automatic compaction of an idle agent (AgentSession.compact). */
  | { op: 'compact'; focus: string; auto: AutoCompaction }
  | { op: 'stop'; onPurpose: boolean }
  | { op: 'mode'; mode: PermissionMode }
  | { op: 'decide'; requestId: string; allow: boolean; message?: string }
  | { op: 'rpc_result'; id: string; ok: boolean; text: string }
  | { op: 'editor'; up: boolean }
  /** w9269: a machine-level notice for the worker's next tool result (ci first lowered or bench quiet suspended its processes). */
  | { op: 'note'; text: string }
  | { op: 'clear_marks' }
  /** A daemon took the host back: the host says its state again and asks its unanswered tool calls again. */
  | { op: 'attach' }
  /**
   * w6287: its agent ends if it is idle when the host reads this (never mid-turn: a send read before it has started a
   * turn, and then the host skips it), so its next message starts a new host on the daemon's current environment.
   */
  | { op: 'restage'; why: string }
);

/** What a host records, in order. */
export type HostMessage =
  | { op: 'state'; info: SessionInfo; live: boolean; lastFrom: 'human' | 'orchestrator' | 'system'; turnFrom?: 'human' | 'orchestrator' | 'system' }
  | { op: 'event'; event: TranscriptEvent }
  | { op: 'amend'; seq: number; patch: Partial<TranscriptEvent> }
  | { op: 'image'; id: string; mediaType: string; data: string }
  | { op: 'delta'; text: string }
  | { op: 'signal'; name: SignalName; arg?: unknown; meta?: TurnEndMeta }
  | { op: 'rpc'; id: string; method: CatalogTool; args: Record<string, unknown> }
  | { op: 'failed'; error: string }
  /** The host is closing: its agent process ended. `consumed`: the last command it carried out. */
  | { op: 'closed'; consumed: number };

/** The start record a host reads on its stdin: the only place the launch spec (with its secrets) ever goes. */
export interface HostStart {
  hostProtocol: number;
  info: SessionInfo;
  /** The transcript's last seq so far: the host numbers on from it. */
  seq: number;
  /** w11548: what the host's own git starts with (server/safeGit.ts setOwnGitEnv), in a child daemon that lends no login. */
  gitEnv?: Record<string, string | undefined>;
  spec: LaunchSpec;
  editorUp?: boolean;
  /**
   * How the worker caps act in this host (w5554, daemon.json `workerCaps`): the daemon's own setting, read by it, and handed
   * here and not through `spec.env` (a worker's tools cannot change it). Unset (a daemon that predates it): warn.
   */
  capsMode?: CapsMode;
}




/** Whether the host in `dir` runs with a fresh heartbeat. */
export const hostAlive = (dir: string, now = Date.now()): boolean => hostLook(dir, now) === 'alive';

/** The node flags a host needs (type stripping, quiet warnings), from the daemon's own: never a test runner's. */
export const hostNodeArgs = (execArgv = process.execArgv) => execArgv.filter((a) => /^--(experimental-strip-types|experimental-transform-types|disable-warning|no-warnings)/.test(a));

// ------------------------------------------------------------------------------------------------ the daemon's side

/** What a HostedSession needs from its daemon. */
export interface HostDeps {
  /** <appDir>/hosts */
  root: string;
  /** Forward to the portal (Daemon.out: queued while the link is down). */
  out: (msg: FromDaemon) => void;
  /** Which transcript lines given to `out` the portal has on its disk (w11647); without it, all of them as soon as given. */
  delivery?: Delivered;
  /** The daemon's signal listeners (they forward the signal and keep the machine awake). */
  events: EventEmitter;
  /** The tools the portal answers for this session (Daemon.handlers). */
  handlers: () => Partial<Record<CatalogTool, ToolHandler>>;
  /** The spec for a new host, resolved as the daemon would run it (stdio MCP, temp folders, the slots env). `look` (w10397): only to compare its credentials and tools; no folder is made for it. */
  spec: (look?: boolean) => LaunchSpec;
  /**
   * w10397: does the slow file work of the next start (its folders, its Git, its ports) off the event loop, before `spec` is asked
   * for it. Without it, or when it fails, `spec` does that work itself, as before.
   */
  prepare?: () => Promise<void>;
  /** Its sandbox's editor is up (the guard's view), undefined outside sandboxes. */
  editorUp: () => boolean | undefined;
  /** The record or liveness changed (the daemon keeps the machine awake while agents run). */
  changed: () => void;
  log: (line: string) => void;
  /** Starts a host process; tests may replace it. Returns its pid. */
  launch?: (dir: string, start: HostStart) => number | Promise<number>;
  /** w6784: the counter of failed starts in a row (tests); the daemon's shared one by default. */
  starts?: StartStreak;
  /** The machine's hands on host processes (start time, ending a tree); tests replace them. */
  procs?: HostProcs;
  /** Its host's tree is being stopped (true) or is gone (false): its sandbox is not free meanwhile (w799). */
  stopping?: (s: HostedSession, on: boolean) => void;
  /**
   * w6287: the environment daemon.json `sharedLock` gives this run now (Daemon.lockEnvFor); unset: none is checked. A host
   * records its hash at start (lockenv.sha); an idle agent whose host started on another one is restaged (restageMode).
   */
  lockEnv?: () => Record<string, string>;
  /** w11567: whose host it is ('hub' or the project), written in its place file (machine/scopeLabel.ts). */
  scope?: string;
  /** w6287: daemon.json `hostRestage`; unset: warn (lothsahn's lockout rule: only a log line until a reviewed switch). */
  restageMode?: () => RestageMode;
  /** w8417: the night running in its checkout, in words, or undefined: a restage would end it with the agent, so none comes. */
  longRun?: () => string | undefined;
  /** How long a stale host may stay silent before it is stopped (HOST_WATCH.HUNG_MS); tests shorten it. */
  hungMs?: number;
  /** w11576: why this session is not this portal's to clean up after (Daemon.hostStranger): its host folder, with its logs, then stays. */
  stranger?: () => string | undefined;
  /** Another session object has this session, and its folder, by now (w11647). */
  replaced?: () => boolean;
  /** The worker caps' mode for a host about to start (daemon.json `workerCaps`, w5554); unset: warn. */
  capsMode?: () => CapsMode;
  /** Why a host's systemd scope ended (machine/linuxScope.ts scopeEndCause, w2884); tests stand in for journalctl. */
  scopeEndCause?: (unit: string) => string | undefined | Promise<string | undefined>;
  /**
   * CPU used so far by the tools its agent runs (w3673): the processes under its host's children (its claude), by
   * `pid@start`, in ms; undefined when the machine cannot tell. Without it the hang watch counts its tools as idle.
   */
  toolsCpu?: (hostPid: number) => Promise<Map<string, number> | undefined>;
  /**
   * Some of its tools run lowered below a CI job (w6110, machine/ciFirstWin.ts): their CPU then says little, and the hang
   * watch keeps the host and looks again rather than end it.
   */
  toolsLowered?: (hostPid: number) => boolean;
  /** The hang watch's limits (HANG_WATCH); tests shorten them. */
  hang?: Partial<typeof HANG_WATCH>;
}

/**
 * The command that runs a host for `dir` (w5766: exported for tests). A worker's scope holds its caps (w5554,
 * machine/workerCaps.ts) where the user manager delegates memory and pids, and only in enforce mode: warn and off leave the
 * scope without limits. `scope` passes linuxScope's probes through (tests force a Linux scope that takes limits).
 */
export function hostCommand(dir: string, start: HostStart, scope: { platform?: NodeJS.Platform; usable?: () => boolean; oom?: () => boolean; limitsOk?: () => boolean } = {}): { bin: string; args: string[]; unit?: string; limited?: boolean; capped: boolean } {
  const caps = start.info.kind === 'worker' && capsModeOf(start.capsMode) === 'enforce' ? capsFor() : undefined;
  const cmd = scoped('agent', path.basename(dir), process.execPath, [...hostNodeArgs(), path.join(import.meta.dirname, 'agentHost.ts'), dir], { ...scope, ...(caps ? { limits: { memoryBytes: caps.memoryBytes, tasks: caps.tasks } } : {}) });
  return { ...cmd, capped: !!caps };
}

/**
 * The environment a host starts with: the daemon's. In a project whose runs are fenced it takes the run's own GitHub token or none,
 * not the last one the daemon was given: the host's `gh` runs in the clone of a run that was sent without one (w11555).
 */
export const hostEnv = (spec: Pick<LaunchSpec, 'childFenced' | 'env'>, env: NodeJS.ProcessEnv = projectEnv()): NodeJS.ProcessEnv =>
  spec.childFenced ? { ...env, GH_TOKEN: spec.env?.GH_TOKEN || NO_GITHUB_TOKEN, GITHUB_TOKEN: '' } : env;

/**
 * Start a host: detached (outside node's own kill-on-exit job on Windows, its own session on a Mac, its own systemd scope
 * on Linux: machine/linuxScope.ts, w2474), output to host.log. `setup` (w11342): the folder removal, creation and initial
 * files, handed to the spawn thread with the launch so none of them run synchronously on the daemon's event loop.
 */
export function launchHost(dir: string, start: HostStart, env: NodeJS.ProcessEnv = projectEnv(), setup?: DetachedSetup): number | Promise<number> {
  const f = hostFiles(dir);
  // Not in its own folder (w799): Windows refuses to delete a folder a live process works in, and the daemon removes it.
  const cmd = hostCommand(dir, start);
  const files = [...(setup?.files ?? [])];
  const append = [...(setup?.append ?? [])];
  if (cmd.capped && cmd.unit && !cmd.limited) append.push({ path: f.log, data: `${new Date().toISOString()} worker caps: its scope has no MemoryMax or TasksMax (this user manager does not delegate them or takes no OOMPolicy=continue): the limits are not applied\n` });
  // Its systemd scope's name (w2884): read when the host dies, for why (an OOM kill names itself in that scope's journal).
  if (cmd.unit) files.push({ path: f.scope, data: cmd.unit });
  const merged: DetachedSetup | undefined = setup
    ? { ...setup, files, ...(append.length ? { append } : {}) }
    : files.length || append.length
      ? { ...(files.length ? { files } : {}), ...(append.length ? { append } : {}) }
      : undefined;
  // w6639: started from the spawn thread when it is on (the daemon): the start held BEAST's loop 24.7 s on 2026-11-27.
  return launchDetached({ cmd: cmd.bin, args: cmd.args, cwd: path.dirname(dir), env, log: f.log, input: JSON.stringify(start), noPid: 'the agent host did not start', ...(merged ? { setup: merged } : {}) });
}

/**
 * An agent whose process runs in a host (the daemon's SessionHandle for it). Its record and liveness come from the
 * host's out.jsonl; what it is asked goes to in.jsonl.
 */
export class HostedSession implements SessionHandle {
  readonly info: SessionInfo;
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  turnFrom?: 'human' | 'orchestrator' | 'system';
  /** The transcript's last seq this daemon forwarded. */
  seq: number;
  private liveNow = false;
  /** A host process runs (or is starting) for it. */
  private running = false;
  private n = 0;
  private sends: Extract<HostCommand, { op: 'send' }>[] = [];
  private tail?: LineTail;
  private lastHostLookAt = 0;
  private lookingAt: LineTail | undefined;
  private hostRec?: HostRecord;
  private pollIntervalMs = POLL_MS;
  private lastActivityAt = Date.now();
  private launchedAt = 0;
  /** w6784: this start is not yet told to the streak counter (it is once the host is alive, or failed). */
  private startUntold = false;
  /** w6639: which start of the host a launch's late answer is for: an answer for an earlier start is dropped. */
  private launchGen = 0;
  private timer?: NodeJS.Timeout;
  private savedOffset = -1;
  /**
   * The poll's write of daemon.offset still in flight (w6486: BEAST's daemon held its loop 6-10 s in this write on
   * 2026-11-27), and which start of the host it is for: a write for an earlier start never counts as saved.
   */
  private offsetWrite?: Promise<void>;
  /**
   * w6695: commands for the host not yet appended to in.jsonl, and the append under way, off the loop and in order. One
   * appendFileSync of a stop held BEAST's daemon 59.2 s (2026-11-28 04:38Z, "link stop").
   */
  private cmdQueue: string[] = [];
  private cmdWrite?: Promise<void>;
  /**
   * w11342: the off-loop folder setup and launch of start() still in flight; commands queued meanwhile wait in cmdQueue
   * until it finishes so they land once, in order after the first command, and teardown() waits for it before removing dir.
   */
  private startWrite?: Promise<void>;
  /** The daemon is going (detach): an append that finishes later starts no new host. */
  private detached = false;
  private offsetGen = 0;
  /**
   * How far into out.jsonl the signals forwarded to the portal go (w6548), kept in daemon.signalled at each one. Signals
   * are the one kind of line that acts twice when read twice (transcript events go by seq, a state replaces the last):
   * a daemon killed between forwarding a turn end and its poll's offset save (off the loop, w6486) left daemon.offset
   * short of it, and the next daemon forwarded that turn end again, as a second turn end of a turn that ran once (the
   * w2625 test's "its next turn" passed on it at once on Linux CI, run 46073307022). A signal the daemon before never
   * forwarded (the turn ended while no daemon ran, w605) lies past it and goes.
   */
  private signalledAt = 0;
  /**
   * This host start's key (w7104), made by start() and kept in daemon.key for the daemon that adopts it: with a line's end
   * it names a signal, so the portal takes a signal read again by the next daemon once. Undefined for a host folder an older
   * daemon started, whose signals go without it.
   */
  private hostKey?: string;
  /**
   * The signal being forwarded now (w7104), taken by the daemon's forwarder as it sends that signal: by its name, and once,
   * so a signal a listener sets off inside this one's emit (an 'ended') never goes with this one's position and is never
   * dropped as its repeat (PR #1713's review).
   */
  signalPos?: SignalPos & { name: SignalName };
  private disposed = false;
  /** The host process's pid as launched (host.json says it too once written). */
  private pid?: number;
  /** Since when its heartbeat is late while its process runs (w799). */
  private staleSince?: number;
  private checking = false;
  /** A gone host's journal is being read (endGone, w5973). */
  private goneLooking = false;
  /** w10397: `prepare` running for the next start; its messages wait in `waiting`, and what came for its host in `early`. */
  private preparing = false;
  private early: (() => void)[] = [];
  /** Whether the turn was open before the message that is being prepared for, so a failed start leaves the mark as it was. */
  private openBefore: { at?: string } | undefined;
  /** Its host's tree being stopped and its folder removed (w799); messages sent meanwhile wait in `waiting`. */
  private stoppingNow?: Promise<void>;
  private waiting: Omit<Extract<HostCommand, { op: 'send' }>, 'n'>[] = [];
  /** w6287: a restage was sent or logged for its host's environment; cleared when a turn starts or a new host does. */
  private restaged?: string;
  /** w8417: the night its restage last waited for (said once in the log). */
  private longRunSaid?: string;
  /** The credentials its running host started with (credsOf), so a message for other ones starts a new host (w1745). */
  private creds?: string;
  /** When its agent last did something (PROGRESS_OPS) or was given a turn: the hang watch's clock (w3673). */
  private progressAt = Date.now();
  private progressSaved = 0;
  /** A daemon.progress write is on its way (w6554): the next waits for it rather than racing it. */
  private progressWriting = false;
  /** The hang watch's look at it (w3673): since when, its tools' CPU then, and the status detail it set. */
  private hang?: { since: number; cpu?: Map<string, number>; flag?: string };
  private hangLooking = false;
  /** adopt() is reading what its host wrote before this daemon: no progress now, only whether there was any (w3673). */
  private adopting = false;
  private adoptedProgress = false;
  private readonly files: ReturnType<typeof hostFiles>;
  private readonly deps: HostDeps;
  private readonly procs: HostProcs;

  constructor(info: SessionInfo, seq: number, deps: HostDeps) {
    this.info = info;
    this.seq = seq;
    this.deps = deps;
    this.files = hostFiles(path.join(deps.root, info.id));
    this.procs = deps.procs ?? realHostProcs();
  }

  /** A host process runs or starts for it, or its tree is being stopped: the host watch leaves its folder alone. */
  get followed() {
    return this.running || this.preparing || !!this.stoppingNow;
  }

  /** A host process runs (or is starting) for it: what it is told reaches its agent (w3673's interrupt answer). */
  get hostRunning() {
    return this.running || this.preparing;
  }

  /** Its host's tree is being stopped (w799). */
  get stopping() {
    return !!this.stoppingNow;
  }

  /** The host's pid, as launched or as host.json says. */
  get hostPid(): number | undefined {
    return this.pid ?? readJson<HostRecord>(this.files.host)?.pid;
  }

  /** hostPid and when its host said it started (hostStartedAt), read off the event loop (w11816). */
  async hostSeen(): Promise<{ pid?: number; startedAt?: number }> {
    const r = await readJsonAsync<HostRecord>(this.files.host);
    return { pid: this.pid ?? r?.pid, startedAt: Date.parse(r?.startedAt ?? '') || undefined };
  }

  /** Resolves once its host's tree is gone and its folder removed (tests). */
  settled(): Promise<void> {
    return this.stoppingNow ?? Promise.resolve();
  }

  get live() {
    return this.liveNow;
  }

  /** The host folder. */
  get dir() {
    return this.files.dir;
  }

  /**
   * Take back a host the daemon before this one started (at the daemon's start): forward what that daemon had not, from
   * its offset, and go on reading. Returns false when the host is gone; what it recorded is forwarded either way.
   */
  adopt(): boolean {
    const f = this.files;
    const state = readJson<Extract<HostMessage, { op: 'state' }>>(f.state);
    if (state) this.applyState(state, false);
    this.creds = readFileOr(f.creds, '').trim() || undefined;
    // The larger: a poll's write that landed after a going daemon's own is older (w6486), and offsets only grow.
    const offset = Math.max(Number(readFileOr(f.offset, '0')) || 0, Number(readFileOr(f.offsetStop, '0')) || 0);
    this.signalledAt = Number(readFileOr(f.signalled, '0')) || 0;
    this.hostKey = readFileOr(f.key, '').trim() || undefined;
    this.n = countLines(f.in);
    // Its process runs: taken back even with a late heartbeat (w799); the poll looks at it again.
    const look = hostLook(f.dir);
    const alive = look === 'alive' || look === 'stale';
    this.running = alive;
    // w11647: transcript lines the daemon before had sent, but not known to have arrived, go again first (the portal ignores those it
    // has); nothing else of that stretch does: a tool call must not be answered twice.
    const delivered = readFileOr(f.delivered, '');
    const from = delivered && this.deps.delivery ? Math.min(offset, Number(delivered) || 0) : offset;
    this.againTo = offset;
    this.confirmedEnd = from;
    this.follow(from);
    // The hang watch's clock goes on across daemons (w3673): 316ded29 was adopted "running, live" ten times in its 12 h
    // without a word. What the daemon before last saw, else when out.jsonl was last written; lines read now are older.
    this.adopting = true;
    this.adoptedProgress = false;
    try {
      this.tail?.poll();
    } finally {
      this.adopting = false;
    }
    const saved = Number(readFileOr(f.progress, '')) || undefined;
    this.progressAt = saved ?? fileTime(f.out) ?? Date.now();
    if (saved !== undefined && this.adoptedProgress) this.progressAt = Math.max(saved, fileTime(f.out) ?? saved);
    if (!alive) {
      // Gone with nothing more to say: whatever it recorded is forwarded; the session is not live, so the portal resumes
      // it when it was mid-turn (resumeCutOff, with its sdkSessionId) and the next message starts a new host.
      this.poll();
      // Said by a daemon before this one, whose folder stays for a last line cut short: not again at every start (w11647).
      // sync-ok: once per folder of a gone host at the daemon's start, as the reads above
      if (fs.existsSync(f.endTold)) this.ended(undefined);
      else this.ended('its agent host is gone');
      return false;
    }
    this.command({ op: 'attach' });
    // w6445: its saved state was applied without the restage check (forward false), and an idle host writes no new state
    // line until its next message: a sharedLock switch's restart would leave it a whole turn on the old environment.
    this.restageIfOther();
    return true;
  }

  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid: string = randomUUID(), images?: ImageInput[], requestedBy?: Requester, attachments?: DeliveredAttachment[]): string {
    const cmd = {
      op: 'send',
      info: { title: this.info.title, model: this.info.model, permissionMode: this.info.permissionMode, sdkSessionId: this.info.sdkSessionId },
      text,
      from,
      uuid,
      ...(images?.length ? { images } : {}),
      ...(requestedBy ? { requestedBy } : {}),
      ...(attachments?.length ? { attachments } : {}),
    } as const;
    let other: string | undefined;
    if (this.early.length) {
      // w10397: after a stop or an interrupt that waits for the start being prepared, so it goes to the host after them.
      this.early.push(() => this.sends.push(this.command(cmd) as Extract<HostCommand, { op: 'send' }>));
    } else if (this.stoppingNow || this.waiting.length || (!this.running && this.commandsPending)) {
      // Its old host's tree is still being stopped (w799): the new host starts once it is gone, with this message. Or the
      // old host's last commands are still being appended (w6695): the new host's folder is made once they are.
      this.waiting.push(cmd);
    } else if (this.running && !this.liveNow && (other = this.otherThanHost())) {
      // Its agent ended (a usage limit, a stop to move it) and its host is closing, while this message's run differs from
      // what the host started with. A host keeps its environment, its code and its launch spec, so given this message it
      // would start the agent again on those: the old host is told to stop, and a new host, started from this run, carries
      // the message once the old one has closed.
      this.waiting.push(cmd);
      this.command({ op: 'stop', onPurpose: false });
      this.deps.log(`agent host ${this.info.id}: a message for ${other}: a new host carries it once this one has closed`);
    } else if (!this.running && this.deps.prepare && !this.detached) {
      // w10397: starting one held the daemon's loop for up to 42.4 s; its folders are checked off the loop first.
      this.openBefore = { ...(this.info.turnOpenSince ? { at: this.info.turnOpenSince } : {}) };
      this.waiting.push(cmd);
      this.startWaiting();
    } else if (!this.running) {
      // No host started (w665, w691): nothing runs, so it is not mid-turn. Marking it so reported a worker running for
      // hours that had nothing running, and the portal showed its request Working.
      if (!this.start(cmd)) {
        this.lastFrom = from;
        return uuid;
      }
    } else this.sends.push(this.command(cmd) as Extract<HostCommand, { op: 'send' }>);
    this.lastFrom = from;
    // A new turn starts the hang watch's clock; a message to an agent mid-turn waits in its host and does not (w3673:
    // 316ded29's 12:30 follow-up and its disk notices said nothing of its agent).
    if (this.info.status !== 'running') this.progressAt = Date.now();
    // As AgentSession does, at once: what the agent limits count until the host's own record comes.
    this.liveNow = true;
    this.info.status = 'running';
    this.info.turnOpenSince ??= new Date().toISOString();
    return uuid;
  }

  /**
   * How this message's run differs from what its host started with, or undefined (it may start the agent again).
   * - w1745: other credentials (the portal moved it to another token). A host an older daemon started recorded none (no
   *   creds.sha): unknown counts as other, since its agent has ended anyway (9888f324 on Biscuit, 2026-10-22 19:10:37Z,
   *   went back onto its used-up token in a host adopted across the daemon update).
   * - w2625: other FF Factory code, or other worker tools. A host adopted across a daemon update runs the code it loaded
   *   (w605), so the portal's restart on the new code (w1166) went into it and the tools the update added stayed missing:
   *   w2618's worker bcd8d4e5 on beast, whose host started at 19:51:45 MDT 2026-10-30 during the update (done 19:52:09),
   *   was started again inside it at 19:54:19 and waited two hours. A host from before this recorded neither: other, too.
   *   A host this daemon started that has not written host.json yet runs this daemon's code from this daemon's spec.
   */
  private otherThanHost(): string | undefined {
    const spec = this.deps.spec(true);
    if (this.creds !== credsOf(spec.env, ownGitEnvNow())) return 'other credentials than its host started with (w1745)';
    const rec = readJson<HostRecord>(this.files.host);
    if (!rec) return undefined;
    if (rec.code !== LOADED_CODE) return `FF Factory code ${LOADED_CODE.slice(0, 7) || 'from a checkout'}, while its host runs ${rec.code === undefined ? 'code from before w2625' : rec.code.slice(0, 7) || 'a checkout'} (w2625)`;
    if (rec.tools !== toolsOf(spec)) return 'another worker tool list than its host serves (w2625)';
    return undefined;
  }

  async interrupt() {
    if (this.running) this.command({ op: 'interrupt' });
    else if (this.preparing) this.early.push(() => void this.interrupt());
  }

  /** Compact the agent's conversation (w1469): FF Factory's automatic compaction only, and only while its host runs. */
  compact(instructions = '', _by?: Requester, auto?: AutoCompaction): string {
    if (!auto) throw new Error('a hosted agent is compacted only by FF Factory itself');
    if (!this.running) throw new Error('its host is not running');
    this.command({ op: 'compact', focus: instructions, auto });
    return 'Compacting the conversation.';
  }

  async setMode(mode: PermissionMode) {
    this.info.permissionMode = mode;
    if (this.running) this.command({ op: 'mode', mode });
    else if (this.preparing) this.early.push(() => void this.setMode(mode));
  }

  stop(onPurpose = true) {
    if (this.running) this.command({ op: 'stop', onPurpose });
    else if (this.preparing) this.early.push(() => this.stop(onPurpose));
  }

  /**
   * w2443: end it now, whatever it is doing (a paused machine's deadline): not live from here, and its host's whole process
   * tree (claude, its shells, builds and players under it) ended at once, without the host's own close. Resolves when it is gone.
   */
  endNow(why: string): Promise<void> {
    // w10397: a start still being prepared ends with it, message included, as the host it would have had by now.
    if (this.preparing) {
      this.waiting = [];
      this.early = [];
      this.openBefore = undefined;
    }
    if (this.running || this.liveNow) this.ended(why);
    return this.stoppingNow ?? this.teardown(0);
  }

  decide(requestId: string, allow: boolean, message?: string) {
    if (!this.running) return false;
    this.command({ op: 'decide', requestId, allow, ...(message ? { message } : {}) });
    return true;
  }

  clearRestartMarks() {
    if (this.running) this.command({ op: 'clear_marks' });
  }

  /** Its sandbox's editor came up or went down: the guard in the host asks. */
  editor(up: boolean) {
    if (this.running) this.command({ op: 'editor', up });
  }

  /** Deliver a machine-level notice to the worker's next tool result (w9269). */
  note(text: string) {
    if (this.running) this.command({ op: 'note', text });
    else if (this.preparing) this.early.push(() => this.note(text));
  }

  /** The daemon is going (a restart, an update): stop reading, leave the host running for the next daemon. */
  detach() {
    // w10397: a start still being prepared happens now, as it did before there was a prepare, so its message is not lost.
    if (this.preparing && !this.stoppingNow && !this.commandsPending) this.startNow();
    this.detached = true;
    clearInterval(this.timer);
    this.tail?.close();
    this.timer = undefined;
    this.saveOffsetNow();
    // w6695: with no append under way, the queued commands are appended now, as before. With one under way they wait
    // behind it (in order); the daemon waits for flushed() before it exits (Daemon.hostCommandsWritten, w6703's review).
    if (this.cmdQueue.length && !this.cmdWrite && !this.startWrite) {
      const text = this.cmdQueue.join('');
      this.cmdQueue = [];
      try {
        fs.appendFileSync(this.files.in, text);
      } catch (e) {
        this.deps.log(`agent host ${this.info.id}: could not write a command to ${this.files.in}: ${(e as Error).message}`);
      }
    }
  }

  /** Removed for good: once its host has closed, its folder goes. */
  dispose() {
    this.disposed = true;
    this.waiting = [];
    if (!this.running && !this.stoppingNow) void this.teardown(0);
  }

  /** Starts its host with `first`; false when no host process could be started (the portal is told, and the record says so). */
  private start(first: Omit<Extract<HostCommand, { op: 'send' }>, 'n'>): boolean {
    const f = this.files;
    this.offsetGen++;
    // w11342: close off the loop so start() makes no synchronous closeSync here; closing counts it for retryRemove below.
    this.tail?.close(true);
    // w6639 (7c34d8f7's review): the old tail's handles close off the loop, and one may still be closing; on Windows the
    // folder cannot go until it has, so then the removal retries for up to ~0.6 s (rare: a close is normally instant).
    const closing = (this.tail?.closing ?? 0) > 0;
    this.tail = undefined; // the old folder's: an end before the new one is followed must not use its position (w11647)
    const spec = this.deps.spec();
    const lockEnv = this.deps.lockEnv ? lockEnvOf(this.deps.lockEnv()) : undefined;
    const place = placeText(spec, this.deps.scope);
    this.creds = credsOf(spec.env, ownGitEnvNow());
    this.restaged = undefined;
    this.n = 0;
    this.savedOffset = 0;
    this.savedDelivered = 0;
    const keep = this.keepUnsent();
    this.marks = [];
    this.confirmedEnd = 0;
    this.againTo = 0;
    this.signalledAt = 0;
    this.hostKey = randomUUID();
    this.noteActivity();
    const firstCmd = { ...first, n: ++this.n } as Extract<HostCommand, { op: 'send' }>;
    this.sends = [firstCmd];
    const setup: DetachedSetup = {
      ...(keep ? { keep } : {}),
      cleanDir: f.dir,
      retryRemove: closing,
      rmBusy: `its agent host folder ${f.dir} is still in use ({err}); an old agent host may still run there and is stopped within minutes`,
      files: [
        { path: f.place, data: place },
        { path: f.creds, data: this.creds },
        ...(lockEnv !== undefined ? [{ path: f.lockEnv, data: lockEnv }] : []),
        { path: f.offset, data: offsetText(0) },
        ...(this.deps.delivery ? [{ path: f.delivered, data: offsetText(0) }] : []),
        { path: f.key, data: this.hostKey },
        { path: f.in, data: JSON.stringify(firstCmd) + '\n' },
      ],
    };
    const start: HostStart = { hostProtocol: HOST_PROTOCOL, info: { ...this.info, pendingPermissions: [] }, seq: this.seq, ...(ownGitEnvNow() ? { gitEnv: ownGitEnvNow() } : {}), spec, editorUp: this.deps.editorUp(), ...(this.deps.capsMode ? { capsMode: this.deps.capsMode() } : {}) };
    // Tests that pass a custom launch expect the files on disk before launch runs; the daemon uses launchHost, which hands
    // `setup` to the spawn thread with the launch so no synchronous file call runs on the event loop (w11342).
    if (this.deps.launch) applyDetachedSetup(setup);
    this.running = true;
    this.launchedAt = Date.now();
    this.progressAt = this.launchedAt;
    this.startUntold = true;
    this.hang = undefined;
    this.staleSince = undefined;
    this.checking = false;
    this.goneLooking = false;
    this.pid = undefined;
    const gen = ++this.launchGen;
    // The mid-turn mark as it was before this start: send() marks the turn open once start() answers true.
    const mark = this.info.turnOpenSince;
    const started = (pid: number) => {
      this.pid = pid;
      this.deps.log(`agent host for ${this.info.id} started, pid ${pid}`);
    };
    const failed = (e: unknown) => {
      const error = `could not start its agent host: ${(e as Error).message}`;
      this.running = false;
      this.liveNow = false;
      clearInterval(this.timer);
      this.tail?.close();
      this.timer = undefined;
      Object.assign(this.info, { status: 'error', statusDetail: error });
      this.deps.log(`agent ${this.info.id}: ${error}`);
      this.tellStart(false, error);
      this.deps.out({ type: 'failed', sessionId: this.info.id, error, reason: 'host_start' });
    };
    let pid: number | Promise<number>;
    try {
      pid = this.deps.launch ? this.deps.launch(f.dir, start) : launchHost(f.dir, start, listedHostEnv(hostEnv(start.spec), this.deps.log), setup);
    } catch (e) {
      failed(e);
      return false;
    }
    if (typeof pid === 'number') {
      this.follow(0);
      started(pid);
      return true;
    }
    const asyncSetup = !this.deps.launch;
    // When setup ran synchronously (a test's custom launch), follow immediately as before; when setup runs on the spawn
    // thread (w11342), wait until the folder is made and the host is launched so the poll never reads an old folder.
    if (!asyncSetup) this.follow(0);
    // w6639 / w11342: the spawn thread answers later. Until then the host counts as starting (START_MS, as a host that has
    // not written host.json yet), commands wait in cmdQueue, and a failure (in setup or spawn) is told as a failed start.
    const done = pid.then(
      (n) => {
        if (this.startWrite === done) this.startWrite = undefined;
        if (gen !== this.launchGen) return;
        started(n);
        if (this.running) {
          if (asyncSetup && !this.detached) this.follow(0);
          if (this.cmdQueue.length) this.writeCommands();
        } else {
          this.cmdQueue = [];
        }
      },
      (e) => {
        if (this.startWrite === done) this.startWrite = undefined;
        if (gen !== this.launchGen) return;
        this.cmdQueue = [];
        if (!this.running) return;
        failed(e);
        // As a start that failed at once (send() then never marks the turn open): no host runs, so it is not mid-turn
        // (7c34d8f7's review of w6639).
        if (mark === undefined) delete this.info.turnOpenSince;
        else this.info.turnOpenSince = mark;
        this.deps.changed();
      },
    );
    if (asyncSetup) this.startWrite = done;
    return true;
  }

  /** w6695: a command for the host, appended to in.jsonl off the loop, after every one before it. */
  private command(c: DistributiveOmit<HostCommand, 'n'>): HostCommand {
    this.noteActivity();
    const cmd = { ...c, n: ++this.n } as HostCommand;
    this.cmdQueue.push(JSON.stringify(cmd) + '\n');
    this.writeCommands();
    return cmd;
  }

  /** Commands queued or being appended (a new host waits for them, and its folder is not removed under them). */
  private get commandsPending() {
    return !!this.cmdWrite || !!this.startWrite || this.cmdQueue.length > 0;
  }

  private writeCommands() {
    if (this.cmdWrite || this.startWrite || !this.cmdQueue.length) return;
    const text = this.cmdQueue.join('');
    this.cmdQueue = [];
    this.cmdWrite = fs.promises
      .appendFile(this.files.in, text)
      .catch((e: Error) => this.deps.log(`agent host ${this.info.id}: could not write a command to ${this.files.in}: ${e.message}`))
      .finally(() => {
        this.cmdWrite = undefined;
        if (this.cmdQueue.length) this.writeCommands();
        // A message that waited for these (send() while they were pending) starts its new host now.
        else if (this.waiting.length && !this.stoppingNow && !this.running && !this.detached) this.startWaiting();
      });
  }

  /** w6695 / w11342: wait until any in-flight start setup and every queued command is appended. */
  private async commandsWritten() {
    while (this.startWrite || this.cmdWrite) {
      if (this.startWrite) await this.startWrite;
      if (this.cmdWrite) await this.cmdWrite;
    }
  }

  /** w6695: resolves once every command given so far is in in.jsonl (tests read it then), and the last signal's place is saved. */
  async flushed(): Promise<void> {
    await this.commandsWritten();
    while (this.signalWrite) await this.signalWrite;
  }

  private noteActivity() {
    this.lastActivityAt = Date.now();
    if (this.timer && this.pollIntervalMs !== POLL_MS) this.setPollInterval(POLL_MS);
  }

  private setPollInterval(ms: number) {
    if (this.pollIntervalMs === ms && this.timer) return;
    clearInterval(this.timer);
    this.pollIntervalMs = ms;
    this.timer = setInterval(() => this.poll(true), ms);
    this.timer.unref?.();
  }

  private follow(offset: number) {
    clearInterval(this.timer);
    this.timer = undefined;
    this.tail?.close();
    this.hostRec = undefined;
    this.lastHostLookAt = Date.now();
    this.lastActivityAt = Date.now();
    this.tail = new LineTail(this.files.out, (line) => this.onLine(line), offset, TAIL_KEEP_OPEN_MS);
    this.setPollInterval(POLL_MS);
  }

  /** `timer` (w6695): the poll timer's, whose tail may open its file off the loop; adopt's reads at once. */
  private poll(timer = false) {
    if (!this.tail) return;
    const tail = this.tail;
    tail.poll(timer, () => {
      if (this.tail === tail) this.saveOffset();
    });
    this.saveOffset();
    const now = Date.now();
    if (timer) {
      const idle = this.running && this.liveNow && !isMidTurn(this.info) && !this.commandsPending && now - this.lastActivityAt >= IDLE_AFTER_MS;
      const want = idle ? IDLE_POLL_MS : POLL_MS;
      if (this.pollIntervalMs !== want) this.setPollInterval(want);
    }
    // A host that died without closing (a crash, the machine's power): what it recorded is forwarded above. Looked at
    // every 2 s. One that has not written host.json yet is still starting, for up to START_MS.
    if (!this.running || now - this.lastHostLookAt < 2000) return;
    this.lastHostLookAt = now;
    if (timer) {
      this.lookLaterAtHost(tail);
      return;
    }
    this.hostRec ??= readJson<HostRecord>(this.files.host);
    this.onHostLook(hostLook(this.files.dir, now, this.hostRec));
  }

  /**
   * w11127: the timer's look at the host's files, off the main loop: on BEAST one `stat` of a heartbeat held every agent
   * for 5.4-5.6 s after a restart. One look at a time; its answer counts only for the host it was asked about.
   */
  private lookLaterAtHost(tail: LineTail) {
    if (this.lookingAt === tail) return;
    this.lookingAt = tail;
    const gen = this.launchGen;
    void startCheck('notes', 'hostLookNow', this.files.dir, this.hostRec)
      .then(
        ({ look, rec }) => {
          if (gen !== this.launchGen || this.tail !== tail || !this.running || this.stoppingNow) return;
          this.hostRec ??= rec;
          this.onHostLook(look);
        },
        (e: Error) => this.deps.log(`agent host ${this.info.id}: its files could not be looked at, looked at again in 2 s: ${e.message}`),
      )
      .finally(() => {
        if (this.lookingAt === tail) this.lookingAt = undefined;
      });
  }

  private onHostLook(look: HostLook) {
    switch (look) {
      case 'alive':
        this.tellStart(true);
        if (this.staleSince !== undefined) this.deps.log(`agent host ${this.info.id}: its heartbeat is back after ${Math.round((Date.now() - this.staleSince) / 1000)} s`);
        this.staleSince = undefined;
        this.watchProgress();
        return;
      case 'gone':
        this.tail?.poll();
        if (this.running) this.endGone();
        return;
      case 'starting':
        if (Date.now() - this.launchedAt > START_MS) {
          this.tellStart(false, `its agent host wrote no heartbeat in ${START_MS / 1000} s`);
          this.ended(`its agent host did not start (see ${this.files.log})`);
        }
        return;
      case 'stale':
        this.onStale();
        return;
    }
  }

  /**
   * Its process runs but its heartbeat is late (w799). It is kept, read and answered on: once such a host was dropped,
   * and it ran on for half an hour that nobody read. A pid now another program's means the host is gone; a host silent
   * for hungMs is stopped (its tree ended, then its folder removed).
   */
  private onStale() {
    const now = Date.now();
    const hungMs = this.deps.hungMs ?? HOST_WATCH.HUNG_MS;
    const first = this.staleSince === undefined;
    if (first) {
      this.staleSince = now;
      this.deps.log(`agent host ${this.info.id}: no heartbeat for ${BEAT_STALE_MS / 1000} s, but its process (pid ${this.hostPid}) still runs: kept; stopped if it stays silent ${Math.round(hungMs / 60_000)} min`);
    }
    const hung = now - this.staleSince! >= hungMs;
    if (this.checking || !(first || hung)) return;
    const pid = this.hostPid;
    const rec = readJson<HostRecord>(this.files.host);
    if (!pid || !rec) return;
    this.checking = true;
    // w10691: this look can take many seconds on a busy machine, and its host may close and a new one start meanwhile.
    // Its answer is about this host only: on 2026-12-23 it ended beast's new host 1.7 s after its start, message and all.
    const gen = this.launchGen;
    void hostIdentity(this.procs, pid, rec.startedAt)
      .then((who) => {
        if (gen !== this.launchGen || !this.running || this.stoppingNow) return;
        if (who === 'gone' || who === 'other') {
          this.tail?.poll();
          if (who === 'gone') this.endGone();
          else this.ended(`its agent host is gone (pid ${pid} is another program now)`);
        } else if (hung) {
          this.tail?.poll();
          this.ended(`its agent host gave no heartbeat for ${Math.round((Date.now() - this.staleSince!) / 60_000)} min while its process ran: stopped`);
        }
      })
      .finally(() => {
        if (gen === this.launchGen) this.checking = false;
      });
  }

  /**
   * The hang watch (w3673, HANG_WATCH): mid-turn, its host beating, and nothing from its agent for SILENT_MS. Its tools'
   * CPU is read then and LOOK_MS later: busy tools keep it (flagged in its status detail and the log, looked at again every
   * LOOK_MS); otherwise its host's whole tree is ended and the portal resumes it. CPU this machine cannot read counts as idle.
   */
  private watchProgress() {
    const lim = { ...HANG_WATCH, ...this.deps.hang };
    if (this.info.status !== 'running' || this.stoppingNow) {
      this.hang = undefined;
      return;
    }
    const now = Date.now();
    if (this.hangLooking || now - this.progressAt < lim.SILENT_MS || (this.hang && now - this.hang.since < lim.LOOK_MS)) return;
    const pid = this.hostPid;
    const id = this.info.id;
    const look = `${Math.round(lim.LOOK_MS / 60_000)} min`;
    this.hangLooking = true;
    void (pid && this.deps.toolsCpu ? this.deps.toolsCpu(pid).catch(() => undefined) : Promise.resolve(undefined))
      .then((cpu) => {
        if (!this.running || this.stoppingNow || this.info.status !== 'running' || Date.now() - this.progressAt < lim.SILENT_MS) return;
        const silentMs = Date.now() - this.progressAt;
        const silent = `${Math.round(silentMs / 60_000)} min`;
        const last = new Date(this.progressAt).toISOString().slice(11, 16) + ' UTC';
        if (!this.hang) {
          this.hang = { since: Date.now(), cpu };
          this.flag(`no progress from its agent for ${silent} mid-turn (since ${last}); FF Factory's hang watch reads its tools' CPU for ${look}, then ends and resumes it unless they are busy (w3673)`);
          return;
        }
        const used = cpu && this.hang.cpu ? cpuSince(this.hang.cpu, cpu) : undefined;
        const usedText = used === undefined ? 'CPU this machine could not read' : `${(used / 1000).toFixed(1)} s of CPU in ${look}`;
        if (used !== undefined && used >= lim.BUSY_CPU_MS) {
          const maxBusy = `${Math.round(lim.MAX_BUSY_MS / 60_000)} min`;
          if (lim.MAX_BUSY_MS > 0 && silentMs >= lim.MAX_BUSY_MS) {
            this.deps.log(`agent host ${id}: its agent looks stuck in a CPU loop: ${silent} without progress mid-turn (cap ${maxBusy}), while its tools kept burning CPU (${usedText})`);
            void this.endNow(`its agent host made no progress for ${silent} mid-turn (its last transcript line or tool call at ${last}), exceeding the ${maxBusy} busy-tool cap while its tools kept burning CPU (${usedText}): its process tree was ended so that it is resumed (w3673, w11871)`);
            return;
          }
          this.hang = { since: Date.now(), cpu };
          const capNote = lim.MAX_BUSY_MS > 0 ? ` (capped at ${maxBusy})` : '';
          this.flag(`no progress from its agent for ${silent} mid-turn (since ${last}), but its tools are at work (${usedText}): kept${capNote}, looked at again in ${look} (w3673${lim.MAX_BUSY_MS > 0 ? ', w11871' : ''})`);
          return;
        }
        if (pid && this.deps.toolsLowered?.(pid)) {
          this.hang = { since: Date.now(), cpu };
          this.flag(`no progress from its agent for ${silent} mid-turn (since ${last}), and its tools used ${usedText}, but they run lowered below a CI job (w6110), so that says little: kept, looked at again in ${look} (w3673)`);
          return;
        }
        this.deps.log(`agent host ${id}: its agent looks hung: ${silent} without progress mid-turn, its tools used ${usedText}`);
        void this.endNow(`its agent host made no progress for ${silent} mid-turn (its last transcript line or tool call at ${last}), and its tools used ${usedText}: its process tree was ended so that it is resumed (w3673)`);
      })
      .finally(() => (this.hangLooking = false));
  }

  /** The hang watch's word, in its status detail (what the portal and the ledger show) and the daemon's log (w3673). */
  private flag(text: string) {
    this.hang!.flag = text;
    this.info.statusDetail = text;
    this.deps.log(`agent host ${this.info.id}: ${text}`);
    this.deps.out({ type: 'session', info: this.info, live: this.liveNow });
  }

  /** Its agent did something (w3673): the hang watch's clock starts again, and a look it had begun ends. */
  private progressed() {
    if (this.adopting) {
      this.adoptedProgress = true;
      return;
    }
    const now = Date.now();
    if (this.hang) {
      this.deps.log(`agent host ${this.info.id}: its agent made progress again after ${Math.round((now - this.progressAt) / 60_000)} min`);
      if (this.hang.flag && this.info.statusDetail === this.hang.flag) {
        delete this.info.statusDetail;
        this.deps.out({ type: 'session', info: this.info, live: this.liveNow });
      }
      this.hang = undefined;
    }
    this.progressAt = now;
    // Kept for the next daemon (adopt), at most once a minute.
    if (now - this.progressSaved < 60_000 || this.progressWriting) return;
    // w6554: written without holding the loop (BEAST, 2026-11-27: this write once held it 6.6 s). A folder that is gone fails
    // the write (ENOENT, nothing is made); a failed write lets the next progress try again, as the synchronous one did.
    this.progressWriting = true;
    const before = this.progressSaved;
    this.progressSaved = now;
    fs.promises
      .writeFile(this.files.progress, String(now))
      .catch(() => {
        if (this.progressSaved === now) this.progressSaved = before;
      })
      .finally(() => (this.progressWriting = false));
  }

  /**
   * Why its host died, as far as this machine says (w2884): on Linux its systemd scope's journal names an OOM kill
   * ("A process of this unit has been killed by the OOM killer."), which ended the whole scope under OOMPolicy=stop.
   */
  private async goneWhy(why: string): Promise<string> {
    const unit = readFileOr(this.files.scope, '').trim();
    const cause = unit ? await Promise.resolve((this.deps.scopeEndCause ?? scopeEndCause)(unit)).catch(() => undefined) : undefined;
    return cause ? `${why} (its scope ${unit}: ${cause})` : why;
  }

  /**
   * Ends a host found gone, once its journal is read (w5973: off the daemon's loop, so the poll may come round meanwhile:
   * one look at a time, and nothing if it ended another way in between).
   */
  private endGone() {
    if (this.goneLooking) return;
    this.goneLooking = true;
    const gen = this.launchGen;
    void this.goneWhy('its agent host stopped unexpectedly').then((why) => {
      if (gen !== this.launchGen) return; // a new host runs by now (w10691)
      this.goneLooking = false;
      if (this.running && !this.stoppingNow) this.ended(why);
    });
  }

  /** Where out.jsonl was read and handled to: never back into what adopt() sends again. */
  private get readTo(): number {
    const at = this.tail?.position ?? 0;
    return Number.isFinite(this.againTo) ? Math.max(at, this.againTo) : at;
  }

  /** w11647: transcript lines given to the portal and not confirmed: each one's number and its end in out.jsonl, oldest first. */
  private marks: { n: number; end: number }[] = [];
  /** The end of the last confirmed one. */
  private confirmedEnd = 0;
  private savedDelivered = -1;
  private deliveredWrite?: Promise<void>;

  private outText(msg: Extract<FromDaemon, { type: 'event' | 'amend' }>) {
    this.deps.out(msg);
    const d = this.deps.delivery;
    if (!d) return;
    d.note(this.info.id, d.taken);
    this.marks.push({ n: d.taken, end: this.tail?.lineEnd ?? 0 });
  }

  private textAgain(line: string) {
    try {
      const m = JSON.parse(line) as HostMessage;
      if (m.op === 'event') {
        this.seq = Math.max(this.seq, m.event.seq); // a new host numbers on from here
        this.outText({ type: 'event', sessionId: this.info.id, event: m.event });
      } else if (m.op === 'amend') this.outText({ type: 'amend', sessionId: this.info.id, seq: m.seq, patch: m.patch });
    } catch {
      // said when it was first read
    }
  }

  /** How far the portal has all of out.jsonl's text on its disk: past everything read once nothing waits. */
  private deliveredTo(): number {
    const done = this.deps.delivery?.confirmed ?? Infinity;
    if (this.deps.delivery?.refused(this.info.id)) return this.confirmedEnd; // the portal lacks some of it: sent again by the next daemon
    let i = 0;
    while (i < this.marks.length && this.marks[i].n <= done) this.confirmedEnd = this.marks[i++].end;
    if (i) this.marks.splice(0, i);
    return this.marks.length ? this.confirmedEnd : (this.tail?.position ?? this.confirmedEnd);
  }

  /** daemon.delivered, off the loop and only when it moved; the host watch and the next daemon read it (w11647). */
  private saveDelivered() {
    if (!this.deps.delivery || this.deliveredWrite) return;
    const at = this.deliveredTo();
    if (at === this.savedDelivered) return;
    const gen = this.offsetGen;
    this.deliveredWrite = this.writeOffset(this.files.delivered, at, gen)
      .then(
        (wrote) => {
          if (wrote && gen === this.offsetGen) this.savedDelivered = at;
        },
        () => undefined,
      )
      .finally(() => (this.deliveredWrite = undefined));
  }

  /**
   * The poll's save of how far it read, off the event loop (w6486), one write at a time: the next poll writes what it
   * read meanwhile. A folder that is gone is never made again (the open fails); kept in memory, the next poll tries
   * again. w6508: a write for an earlier start of the host writes nothing once a new start has come, so it can never put
   * the old, larger offset over the new start's '0'. The generation is looked at after the open: a file opened before
   * start() removed the folder is the old one (on Windows the open file may make start() refuse), and one opened after
   * it finds the generation changed, as start() runs whole before any open's answer comes back. Every write is
   * OFFSET_WIDTH digits from byte 0 (offsetText) over the file, never cut short: it never reads empty mid-write, and a
   * shorter, older offset landing on a longer one can never leave its digits followed by the longer one's (999 over 1000
   * read 9990 until the truncate, w6519), whenever the daemon exits.
   */
  private saveOffset() {
    this.saveDelivered();
    const at = this.readTo;
    if (at === this.savedOffset || this.offsetWrite) return;
    const gen = this.offsetGen;
    this.offsetWrite = this.writeOffset(this.files.offset, at, gen)
      .then(
        (wrote) => {
          this.savedOffset = wrote && gen === this.offsetGen ? at : -1;
        },
        () => {
          if (gen !== this.offsetGen) this.savedOffset = -1;
        },
      )
      .finally(() => (this.offsetWrite = undefined));
  }

  /** One offset over `to`, off the event loop; false, with nothing written, once a new start of the host has come. */
  private async writeOffset(to: string, at: number, gen: number): Promise<boolean> {
    const file = await fs.promises.open(to, fs.constants.O_RDWR | fs.constants.O_CREAT);
    try {
      // `replaced`: a newer object of this session started the folder afresh; this one's generation does not know it (w11647).
      if (gen !== this.offsetGen || this.deps.replaced?.()) return false;
      await file.write(offsetText(at), 0);
      return true;
    } finally {
      await file.close();
    }
  }

  private signalWrite?: Promise<void>;

  /**
   * How far the forwarded signals go, saved off the event loop (w11127: this write held BEAST's daemon for 23.3 s), one write
   * at a time and the newest last. A daemon killed before it lands leaves the next one to read the signal again, which the
   * portal drops by its key and end (w7104); one that goes in order waits for it (flushed). As in saveOffset, a write for an
   * earlier start of the host writes nothing.
   */
  private saveSignalled() {
    if (this.signalWrite) return;
    const gen = this.offsetGen;
    const write = async () => {
      let saved = -1;
      try {
        while (gen === this.offsetGen && saved !== this.signalledAt) {
          const at = this.signalledAt;
          if (!(await this.writeOffset(this.files.signalled, at, gen))) break; // a newer start has the folder
          saved = at;
        }
      } catch (e) {
        await this.signalNotSaved(e as Error);
      }
      this.signalWrite = undefined;
      if (gen !== this.offsetGen && this.signalledAt) this.saveSignalled();
    };
    this.signalWrite = write();
  }

  /**
   * Its folder is gone (the host is done): no daemon reads it again. Anything else is logged (w7104's review): the next daemon
   * would read this signal again, and the portal drops it as a repeat.
   */
  private async signalNotSaved(e: Error) {
    const there = await fs.promises.access(this.files.dir).then(() => true, () => false);
    if (there) this.deps.log(`agent host ${this.info.id}: could not save ${this.files.signalled}: ${e.message}`);
  }

  /**
   * The save when the daemon goes (detach): synchronous, as the process exits right after. A poll's write still in flight
   * may land after it with an older offset, so then it goes to daemon.offset.stop as well, which adopt() reads too.
   */
  private saveOffsetNow() {
    const got = this.deliveredTo();
    // sync-ok: the process exits right after, as the offset below
    if (this.deps.delivery && got !== this.savedDelivered && fs.existsSync(this.files.dir)) {
      try {
        fs.writeFileSync(this.files.delivered, offsetText(got)); // sync-ok: as above
        this.savedDelivered = got;
      } catch {
        // the older one stands: more goes again than needed
      }
    }
    const at = this.readTo;
    if (at === this.savedOffset || !fs.existsSync(this.files.dir)) return;
    try {
      fs.writeFileSync(this.files.offset, offsetText(at));
      if (this.offsetWrite) fs.writeFileSync(this.files.offsetStop, offsetText(at));
      this.savedOffset = at;
    } catch {
      // kept in memory; the next poll tries again
    }
  }

  /** adopt(): up to here in out.jsonl only the transcript lines go again (w11647); Infinity once its host is gone (rest()). */
  private againTo = 0;

  private onLine(line: string) {
    if ((this.tail?.lineEnd ?? 0) <= this.againTo) {
      this.textAgain(line);
      return;
    }
    this.noteActivity();
    let m: HostMessage;
    try {
      m = JSON.parse(line) as HostMessage;
    } catch {
      this.deps.log(`agent host ${this.info.id}: a line that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    const id = this.info.id;
    if (PROGRESS_OPS.has(m.op)) this.progressed();
    switch (m.op) {
      case 'state':
        this.applyState(m, true);
        return;
      case 'event':
        this.seq = Math.max(this.seq, m.event.seq);
        this.outText({ type: 'event', sessionId: id, event: m.event });
        return;
      case 'amend':
        this.outText({ type: 'amend', sessionId: id, seq: m.seq, patch: m.patch });
        return;
      case 'image':
        this.deps.out({ type: 'image', sessionId: id, id: m.id, mediaType: m.mediaType, data: m.data });
        return;
      case 'delta':
        this.deps.out({ type: 'delta', sessionId: id, text: m.text });
        return;
      case 'signal': {
        const at = this.tail?.lineEnd ?? 0;
        if (at && at <= this.signalledAt) return;
        // w7104: a kill can land between this send and the save below (Linux CI run 46308319233), so the next daemon reads
        // this line again; its key and end let the portal take it once.
        this.signalPos = at && this.hostKey ? { name: m.name, host: this.hostKey, at } : undefined;
        try {
          this.deps.events.emit(m.name, this, m.arg, ...(m.meta ? [m.meta] : []));
        } finally {
          this.signalPos = undefined;
        }
        if (at) {
          this.signalledAt = at;
          if (this.hostKey) this.saveSignalled();
          else {
            // A host an older daemon started has no key for the portal to drop a repeat by: the next daemon must never read
            // this short of a signal sent, so it is written before anything else happens.
            try {
              fs.writeFileSync(this.files.signalled, offsetText(at));
            } catch (e) {
              void this.signalNotSaved(e as Error);
            }
          }
        }
        return;
      }
      case 'failed':
        this.deps.out({ type: 'failed', sessionId: id, error: m.error });
        return;
      case 'rpc': {
        const h = this.deps.handlers()[m.method];
        // Every call is answered, a failure too (w799): a handler that throws at once, or an answer that cannot be
        // written, is logged here and never leaves the agent waiting without a word.
        const answer = (ok: boolean, text: string) => {
          if (!this.running) return this.deps.log(`agent host ${id}: the answer to ${m.method} was not delivered: its host is gone`);
          try {
            this.command({ op: 'rpc_result', id: m.id, ok, text });
          } catch (e) {
            this.deps.log(`agent host ${id}: could not answer ${m.method}: ${(e as Error).message}`);
          }
        };
        if (!h) answer(false, `this machine's daemon has no tool ${m.method}`);
        else
          void Promise.resolve()
            .then(() => h(m.args))
            .then(
              (text) => answer(true, text),
              (e) => answer(false, (e as Error)?.message ?? String(e)),
            );
        return;
      }
      case 'closed': {
        this.running = false;
        // Messages it was given after it decided to close: a new host carries them (sent again, in order), once the old
        // one has exited and its folder is gone (w799: removing it at once met the exiting host's handles).
        const left = this.sends.filter((c) => c.n > m.consumed);
        this.sends = [];
        if (left.length && !this.disposed) {
          this.deps.log(`agent host ${id} closed with ${left.length} message(s) not delivered; starting a new one for them`);
          // Ahead of any sent after it decided to close (w1745: those wait for a new host too), so they keep their order.
          this.waiting.unshift(...left.map(withoutN));
          void this.teardown(HOST_WATCH.EXIT_WAIT_MS);
          return;
        }
        this.ended(undefined);
        return;
      }
    }
  }

  private applyState(m: Extract<HostMessage, { op: 'state' }>, forward: boolean) {
    // The host's record replaces the copy here, cleared fields included (the portal clears what is absent).
    for (const k of Object.keys(this.info)) if (!(k in m.info)) delete (this.info as unknown as Record<string, unknown>)[k];
    Object.assign(this.info, m.info);
    // The hang watch's word stays until its agent makes progress (w3673): its host knows nothing of it.
    if (this.hang?.flag && m.info.status === 'running' && !m.info.statusDetail) this.info.statusDetail = this.hang.flag;
    this.liveNow = m.live;
    this.lastFrom = m.lastFrom;
    this.turnFrom = m.turnFrom;
    if (forward) {
      this.deps.out({ type: 'session', info: this.info, live: this.liveNow });
      this.deps.changed();
      this.restageIfOther();
    }
  }

  /**
   * w6287: an idle agent whose host started on another shared-lock environment than the daemon gives now (a sharedLock
   * switch restarts the daemon, which adopts the running hosts, w605, and a host keeps its environment) is ended between
   * turns, so its next message starts a new host on the new mode's cache clones and FF_PLAYER_BROKER, in the same
   * conversation (as the idle reap and the w1166 code move do). Mid-turn it waits for the turn's end; the host skips a
   * restage it reads after a send (that turn has started), and the next idle state asks again. A host that recorded no
   * lockenv.sha (started before w6287) is left alone. In warn (the default) it is only logged, once per host.
   */
  private restageIfOther() {
    if (!this.deps.lockEnv || !this.running || !this.liveNow || this.stoppingNow || this.waiting.length) return;
    // w6439: a background task (a build, a measurement, a player it launched) waits like a turn does: a restage ends the
    // host's whole tree, which would end it and lose its completion notice (codeMove, accountMove and liveIdle skip it too).
    if (isMidTurn(this.info) || (this.info.backgroundTasks ?? 0) > 0) {
      // A restage the host skipped (a turn had started) is asked again at this turn's end; a warning is said once per host.
      if (this.restaged !== 'warned') this.restaged = undefined;
      return;
    }
    if (this.restaged) return;
    const had = readFileOr(this.files.lockEnv, '').trim();
    if (!had) return;
    let now: string;
    try {
      now = lockEnvOf(this.deps.lockEnv());
    } catch {
      return;
    }
    if (had === now) return;
    // w8417: a night it started runs in its checkout, inside its process tree (on Windows its job): a restage would end it.
    // Asked again at each idle state, so the restage comes once the night is over.
    const night = this.deps.longRun?.();
    if (night) {
      if (this.longRunSaid !== night) this.deps.log(`agent host ${this.info.id}: its restage waits while ${night} runs in its checkout (w8417)`);
      this.longRunSaid = night;
      return;
    }
    const mode = this.deps.restageMode?.() ?? 'warn';
    const why = "its agent host started on another shared-lock environment (a sharedLock switch, or a slot cache clone made since) than this daemon's (w6287)";
    this.restaged = mode === 'on' ? now : 'warned';
    if (mode !== 'on') {
      this.deps.log(`agent host ${this.info.id}: ${why}; hostRestage warn: it keeps the old cache paths and FF_PLAYER_BROKER until its next host start`);
      return;
    }
    this.deps.log(`agent host ${this.info.id}: ${why}; idle, so its agent ends now and its next message starts a new host on the new one`);
    this.command({ op: 'restage', why });
  }

  /** Its host is gone: the session is not live. `why` (a host that did not close by itself) goes in its record. */
  /** w6784: one start's outcome, once, to the daemon's counter of failed starts in a row (warn-only). */
  private tellStart(ok: boolean, why = '') {
    if (!this.startUntold) return;
    this.startUntold = false;
    const starts = this.deps.starts ?? childStarts;
    const what = `agent host ${this.info.id}`;
    const line = ok ? starts.started(what) : starts.failed(what, why);
    if (line) this.deps.log(line);
  }

  private ended(why: string | undefined) {
    const was = this.liveNow;
    this.running = false;
    this.liveNow = false;
    clearInterval(this.timer);
    this.tail?.close();
    this.timer = undefined;
    if (why) {
      this.deps.log(`agent ${this.info.id}: ${why}`);
      // Mid-turn marks stay (turnOpenSince): the portal decides whether to resume it.
      if (this.info.status === 'running' || this.info.status === 'starting' || this.info.status === 'waiting_permission') Object.assign(this.info, { status: 'stopped', statusDetail: why, pendingPermissions: [] });
      this.deps.out({ type: 'session', info: this.info, live: false });
      if (was) this.deps.events.emit('ended', this);
    }
    this.deps.changed();
    // A host that closed by itself exits within moments; any other is ended (its whole tree) before its folder goes.
    void this.teardown(why ? 0 : HOST_WATCH.EXIT_WAIT_MS);
  }

  /**
   * w11647: what of this ended host's text the portal is not known to have, or undefined when it has all of it. What the host wrote
   * as it closed is read and sent first; the portal then has DELIVER_WAIT_MS to say it is on its disk.
   */
  private async undelivered(): Promise<{ why: string; later?: boolean } | undefined> {
    const size = await fs.promises.stat(this.files.out).then(
      (s) => s.size,
      (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? 0 : undefined),
    );
    if (size === undefined) return { why: 'its output cannot be read' };
    // Never followed (a start that failed at once): what it wrote is read now.
    if (!this.tail) {
      if (!size) return undefined;
      this.tail = new LineTail(this.files.out, (line) => this.onLine(line), 0, TAIL_KEEP_OPEN_MS);
    }
    if (size > this.tail.position) {
      this.againTo = Infinity;
      this.tail.poll();
      this.tail.close();
      // Read, so the next daemon only sends its text again: a tool call in it must not run then.
      this.saveOffset();
      await this.offsetWrite;
    }
    const d = this.deps.delivery;
    const got = !d || (await d.wait(d.open(this.info.id) ?? 0, this.info.id, DELIVER_WAIT_MS));
    this.saveDelivered();
    await this.deliveredWrite;
    if (!got) return { why: this.deps.delivery?.refused(this.info.id) ? 'the portal could not store all of its text' : 'the portal has not confirmed the last of its text; it goes once it has', later: true };
    // A last line cut short by a crash is not whole text, but it is all there is of it.
    return size > this.tail.position ? { why: `its last ${size - this.tail.position} bytes are not a whole line` } : undefined;
  }

  /**
   * w11647: a new start clears the folder. Text in it that the portal is not known to have is put aside first, in `unsent-text` beside
   * the hosts folder, and goes once the portal has it; when it never says so, the file stays.
   */
  private keepUnsent(): { from: string; to: string } | undefined {
    const d = this.deps.delivery;
    const id = this.info.id;
    const last = d?.open(id);
    if (!d || (last === undefined && !d.refused(id))) return undefined;
    const to = path.join(path.dirname(path.dirname(this.files.dir)), 'unsent-text', `${id}-${Date.now()}.jsonl`);
    this.deps.log(`agent host ${id}: the portal has not confirmed all of its last text: kept in ${to}`);
    const lost = d.isLost(id);
    void (async () => {
      if (!lost && !(await d.wait(last ?? 0, id))) return; // lost since: the file stays
      await new Promise<void>((r) => setImmediate(r)); // start() sets startWrite after this call
      await this.startWrite?.catch(() => undefined); // moved there by then
      if (!lost) await fs.promises.rm(to, { force: true });
      else if (await fs.promises.stat(to).catch(() => undefined)) d.setAside(id);
    })().catch(() => undefined);
    return { from: this.files.out, to };
  }

  /** The folder of an ended host goes when the portal has its text, unless a new host uses it by then. */
  private removeOnceDelivered() {
    if (!this.deps.delivery) return;
    const last = this.deps.delivery.open(this.info.id) ?? 0;
    const gen = this.launchGen;
    void this.deps.delivery.wait(last, this.info.id).then((ok) => {
      if (!ok || gen !== this.launchGen || this.running || this.stoppingNow || this.preparing || this.deps.replaced?.()) return;
      this.deps.log(`agent host ${this.info.id}: the portal has all of its text now`);
      // the whole of it again: messages wait for it, and whose worker it is, is asked now
      void this.teardown(0);
    });
  }

  /**
   * Its host is done (w799): its process tree ended (once it is known to be the host: pid and start time) and gone,
   * then its folder removed, retrying while Windows still holds it. A host that cannot be stopped keeps its folder, and
   * the host watch tries again. Messages sent meanwhile start a new host afterwards.
   */
  private teardown(waitExitMs: number): Promise<void> {
    if (this.stoppingNow) return this.stoppingNow;
    clearInterval(this.timer);
    this.tail?.close();
    this.timer = undefined;
    const id = this.info.id;
    this.deps.stopping?.(this, true);
    const work = async () => {
      // w11342: an off-loop start still in flight finishes first so its pid is known and its files are not written after rm.
      if (this.startWrite) await this.startWrite;
      const pid = this.hostPid;
      const recordStart = readJson<HostRecord>(this.files.host)?.startedAt ?? this.launchedAt;
      if (pid && this.procs.alive(pid)) {
        const r = await endHostTree(this.procs, pid, recordStart, waitExitMs);
        if (r.what !== 'it exited') this.deps.log(`agent host ${id} (pid ${pid}): ${r.what}`);
        if (!r.stopped) {
          this.deps.log(`agent host ${id}: its folder stays while pid ${pid} runs; the host watch tries again`);
          return;
        }
      }
      // The poll's offset write ends first (w6486): its open file would keep the folder on Windows.
      await this.offsetWrite;
      await this.deliveredWrite;
      // So are its last commands (w6695): an append still under way would keep the folder on Windows.
      await this.flushed();
      // Its caps' mode, peaks and hits outlast the folder, in daemon.log (w5768).
      keepCapsLines(this.files.dir, (line) => this.deps.log(line));
      // w11576: an unknown worker's logs may be all its own portal has left of it. The host watch removes them once it is known.
      // Its text goes first all the same: at a daemon's start the portal has not said yet which workers are its own (w11647).
      const left = this.deps.replaced?.() ? undefined : await this.undelivered();
      const other = () => (this.deps.replaced?.() ? 'a newer start of this session uses it' : undefined);
      const stranger = other() ?? this.deps.stranger?.();
      if (left?.later) this.removeOnceDelivered();
      else if (left && !this.deps.replaced?.()) await fs.promises.writeFile(this.files.endTold, '').catch(() => undefined);
      if (left || stranger) {
        this.deps.log(`agent host ${id}: its folder ${this.files.dir} stays: ${left?.why ?? stranger}`);
        return;
      }
      const err = await removeHostDir(this.files.dir, { stop: other });
      if (err) this.deps.log(`agent host ${id}: could not remove ${this.files.dir}: ${err}`);
    };
    this.stoppingNow = work()
      .catch((e) => this.deps.log(`agent host ${id}: stopping it failed: ${(e as Error).message}`))
      .finally(() => {
        this.stoppingNow = undefined;
        this.deps.stopping?.(this, false);
        this.startWaiting();
      });
    return this.stoppingNow;
  }

  /** Messages that came while its old host was being stopped: a new host carries them, in order. */
  private startWaiting() {
    // w6695: once the old host's last commands are appended (writeCommands calls this again).
    if (this.commandsPending || this.preparing) return;
    if (!this.deps.prepare || !this.waiting.length || this.disposed || this.running) return this.startNow();
    this.preparing = true;
    void this.deps
      .prepare()
      .catch((e: Error) => this.deps.log(`agent host ${this.info.id}: its start was not prepared off the loop (${e.message}); it is done as it starts (w10397)`))
      .then(() => {
        if (!this.preparing) return; // started by detach()
        // Its old host is being stopped again, or its last commands are being written: both start it when they are done.
        if (this.detached || this.stoppingNow || this.commandsPending) this.preparing = false;
        else this.startNow();
      });
  }

  /** The start itself, with every waiting message, and what was asked of its host while the start was prepared. */
  private startNow() {
    this.preparing = false;
    const [first, ...rest] = this.waiting;
    const early = this.early;
    const before = this.openBefore;
    this.waiting = [];
    this.early = [];
    this.openBefore = undefined;
    if (!first || this.disposed || this.running) return;
    const open = this.info.turnOpenSince;
    // As before w10397: the turn counts as open once its host has started, so a failed start leaves the mark as it was.
    const mark = () => {
      if (before?.at) this.info.turnOpenSince = before.at;
      else if (before) delete this.info.turnOpenSince;
    };
    mark();
    try {
      if (!this.start(first)) return;
      if (open) this.info.turnOpenSince = open;
      for (const c of rest) this.sends.push(this.command(c) as Extract<HostCommand, { op: 'send' }>);
      for (const f of early) f();
    } catch (e) {
      this.running = false;
      this.liveNow = false;
      // A new start's refusal reaches the portal in its own words, as when send() threw it.
      const error = before ? (e as Error).message : `could not deliver a message: ${(e as Error).message}`;
      Object.assign(this.info, { status: 'error', statusDetail: error });
      this.deps.out({ type: 'failed', sessionId: this.info.id, error });
      this.deps.changed();
    }
  }
}

const withoutN = ({ n: _n, ...c }: Extract<HostCommand, { op: 'send' }>) => c;

/** When a file was last written (ms), undefined when it is missing. */
function fileTime(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

function readFileOr(file: string, or: string) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return or;
  }
}

function countLines(file: string) {
  const t = readFileOr(file, '');
  let n = 0;
  for (const l of t.split('\n')) if (l.trim()) n = Math.max(n, Number((JSON.parse(l) as { n?: number }).n) || 0);
  return n;
}

/** The host folders a daemon finds at its start: each a session whose agent may still run. */
export type HostFolderEntry = { sessionId: string; dir: string; record?: HostRecord };
/** Places read beside a HostFolderList.refresh(), kept off the entry so it matches hostFolders() (null: no file). */
const entryPlace = new WeakMap<HostFolderEntry, HostPlace | null>();

export function hostFolders(root: string): HostFolderEntry[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names.map((n) => ({ sessionId: n, dir: path.join(root, n), record: readJson<HostRecord>(path.join(root, n, 'host.json')) }));
}

/** The place file of a host in a list: as the list read it, else read here. */
export const placeIn = (h: HostFolderEntry): HostPlace | undefined => (entryPlace.has(h) ? (entryPlace.get(h) ?? undefined) : hostPlace(h.dir));

/** How old a kept list may be before a call reads the folders itself. */
const HOST_LIST_KEEP_MS = 60_000;

/**
 * w10397: hostFolders for the daemon's regular looks, read off its loop (one held LothDesktop's for 5.6 s, 2026-12-27). A list may
 * be seconds old: a host started since is in the daemon's own sessions, and one gone since is judged by its process, as before.
 */
export class HostFolderList {
  private had?: { at: number; list: HostFolderEntry[] };
  private reading?: Promise<HostFolderEntry[]>;
  private readonly root: () => string;

  constructor(root: () => string) {
    this.root = root;
  }

  list(): HostFolderEntry[] {
    return this.had && performance.now() - this.had.at < HOST_LIST_KEEP_MS ? this.had.list : hostFolders(this.root());
  }

  /** The list read again, kept for list() meanwhile. Never throws. */
  refresh(): Promise<HostFolderEntry[]> {
    return (this.reading ??= this.read().finally(() => (this.reading = undefined)));
  }

  private async read(): Promise<HostFolderEntry[]> {
    const at = performance.now();
    const root = this.root();
    let names: string[];
    try {
      names = await fs.promises.readdir(root);
    } catch (e) {
      // Not made yet is none; a folder that cannot be read keeps what is known while that is young, and then is none (as hostFolders says).
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && this.had && at - this.had.at < HOST_LIST_KEEP_MS) return this.had.list;
      names = [];
    }
    const list = await Promise.all(
      names.map(async (n) => {
        const dir = path.join(root, n);
        const record = await fs.promises.readFile(hostFiles(dir).host, 'utf8').then((t) => JSON.parse(t) as HostRecord).catch(() => undefined);
        const entry: HostFolderEntry = { sessionId: n, dir, record };
        // w11820: its place too, where it may run. The daemon writes that file before it starts the host, so one missing now is none.
        if (record && pidAlive(record.pid)) entryPlace.set(entry, (await hostPlaceAsync(dir)) ?? null);
        return entry;
      }),
    );
    this.had = { at, list };
    return list;
  }
}

/** The session's last record a host wrote (state.json), or undefined before its first. */
export const readHostState = (dir: string) => readJson<Extract<HostMessage, { op: 'state' }>>(hostFiles(dir).state);
/** When the agent host in `dir` started (ms, its host.json), or undefined (w3673: what an earlier host left is older). */
export const hostStartedAt = (dir: string) => Date.parse(readJson<HostRecord>(hostFiles(dir).host)?.startedAt ?? '') || undefined;
/** The process its host.json names, running or not (w10985). */
export const hostPidOf = (dir: string) => readJson<HostRecord>(hostFiles(dir).host)?.pid;
/** hostStartedAt off the loop (w6595). */
export async function hostStartedAtAsync(dir: string): Promise<number | undefined> {
  try {
    return Date.parse((JSON.parse(await fs.promises.readFile(hostFiles(dir).host, 'utf8')) as HostRecord).startedAt ?? '') || undefined;
  } catch {
    return undefined;
  }
}

/** The worker's temp folder (<root>/tmp/ffa-<session>) from its env, or undefined. */
export function workerTempDir(env: Record<string, string | undefined> | undefined): string | undefined {
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
    const t = env?.[k];
    if (t && path.isAbsolute(t) && /^ffa-/i.test(path.basename(t)) && fs.existsSync(t)) return t;
  }
  return undefined;
}

/** A worker host's caps (w5554), started; never fails the host: without them it runs as before, and says so in host.log. */
async function workerCapsFor(dir: string, env: Record<string, string | undefined> | undefined, mode: CapsMode | undefined, onCap: (h: CapHit) => void): Promise<(() => Promise<void>) | undefined> {
  const log = (m: string) => console.log(new Date().toISOString(), m);
  try {
    // <appDir>/hosts/<id>
    const appDir = path.dirname(path.dirname(path.resolve(dir)));
    return await startWorkerCaps({ caps: capsFor(), mode, tempDir: workerTempDir(env), appDir, onCap, log });
  } catch (e) {
    log(`worker caps: not started: ${(e as Error).message}`);
    return undefined;
  }
}

/** What the daemon writes into a host folder's place file (hostPlace) as it starts the host. */
export function placeText(spec: LaunchSpec, scope?: string): string {
  const pathKey = Object.keys(spec.env ?? {}).find((k) => k.toUpperCase() === 'PATH');
  return JSON.stringify({ cwd: spec.cwd, ...(scope ? { scope } : {}), ...(spec.sandbox ? { sandbox: spec.sandbox } : {}), ...(spec.childFenced ? { childFenced: true } : {}), ...(spec.gitLaunch ? { gitFenced: true } : {}), ...(spec.rootFence ? { rootFence: spec.rootFence } : {}), ...(spec.writeLock ? { transcriptsHeld: holdsTranscripts(spec.writeLock, spec.writeLockTranscripts) } : {}), path: (pathKey && spec.env?.[pathKey]) || '' });
}

/**
 * A host folder's place (its folder and sandbox), for the agent limits and the attachments' Inbox. `transcriptsHeld`
 * (w5702), set for a locked run: whether its lock lets it write in `<root>/transcripts` (the whole folder, or its own
 * conversation's rules), so moving the transcripts there leaves it its own. Missing on a host older than w5702. `path`
 * (w5899): the PATH its agent started with ('' for none), so moving the shims waits for those that still name the old
 * folder. Missing on a host older than w5899. `childFenced` (w11548): a project's light child started it inside the fence; `gitFenced` (w11555): and gave it a launcher for its own git.
 */
type HostPlace = { cwd: string; scope?: string; sandbox?: string; childFenced?: boolean; gitFenced?: boolean; rootFence?: string; transcriptsHeld?: boolean; path?: string };
export const hostPlace = (dir: string) => readJson<HostPlace>(hostFiles(dir).place);
/** hostPlace off the event loop (w11816). */
export const hostPlaceAsync = (dir: string) => readJsonAsync<HostPlace>(hostFiles(dir).place);

/**
 * w5899, w5872's review: the running agents, fenced or not, whose PATH names `dir` (the old shims folder), by session id.
 * No mark: a host older than w5899, which may, so it counts.
 */
export const hostsWithPathDir = (hostsRoot: string, dir: string) =>
  hostFolders(hostsRoot)
    .filter((h) => h.record && pidAlive(h.record.pid))
    .filter((h) => pathHasDir(hostPlace(h.dir)?.path, dir))
    .map((h) => h.sessionId);
const pathHasDir = (p: string | undefined, dir: string) => p === undefined || p.split(path.delimiter).some((d) => d && path.resolve(d) === path.resolve(dir));
/** hostsWithPathDir off the event loop, over the daemon's own list of hosts just read (w11816). */
export async function hostsWithPathDirAsync(hosts: HostFolderEntry[], dir: string): Promise<string[]> {
  const live = hosts.filter((h) => h.record && pidAlive(h.record.pid));
  const has = await Promise.all(live.map(async (h) => pathHasDir((await hostPlaceAsync(h.dir))?.path, dir)));
  return live.filter((_, i) => has[i]).map((h) => h.sessionId);
}

/**
 * w5702, w5718's review: the running sandbox agents a transcripts move would cut off from their own transcript, by
 * session id. No mark: a host older than w5702, or an unlocked run; either may be locked without the folder, so it counts.
 */
export const hostsWithoutTranscripts = (hostsRoot: string) =>
  hostFolders(hostsRoot)
    .filter((h) => h.record && pidAlive(h.record.pid))
    .filter((h) => {
      const p = hostPlace(h.dir);
      return !!p?.sandbox && p.transcriptsHeld !== true;
    })
    .map((h) => h.sessionId);

/** w5702: whether a run with these ff-landlock.py arguments keeps its transcript after the transcripts move (hostPlace). */
export const holdsTranscripts = (lock: string[], transcripts?: string) => !!transcripts || lock.some((a, i) => lock[i - 1] === '--rw' && path.basename(a) === TRANSCRIPTS);

// ------------------------------------------------------------------------------------------------ the host process

/** w11555: a host stands outside its run's fence, and the guard asks git about the run's clones at every shell command: that git starts inside it. */
export function hostGit(spec: Pick<LaunchSpec, 'childFenced' | 'gitLaunch'>): void {
  if (!spec.childFenced) return;
  const launch = spec.gitLaunch ?? { refuse: "this project's agent host was given no way to start git inside the worker fence (w11555)" };
  setGitLauncher(() => launch);
  guardFiles((line) => console.error(line));
}

/** The host: run the session from the start record, carry out the daemon's commands, record everything to out.jsonl. */
export async function runHost(dir: string, start: HostStart): Promise<void> {
  if (start.gitEnv) setOwnGitEnv(start.gitEnv); // before anything here runs git
  hostGit(start.spec);
  // The guard's own gh asks with the run's GitHub token (w11633); a run without one was said, or refused, by its daemon.
  const gh = start.spec.env?.GH_TOKEN;
  if (gh) setOwnGhEnv(() => ({ GH_TOKEN: gh }));
  const f = hostFiles(dir);
  const id = start.info.id;
  // The run's secrets, whatever they are called (w1688): the spec's secretEnv names what the vault gave, SECRET_ENV the rest.
  addSecretEnv(start.spec.env, Array.isArray(start.spec.secretEnv) ? start.spec.secretEnv : []);
  fs.writeFileSync(f.host, JSON.stringify({ hostProtocol: HOST_PROTOCOL, sessionId: id, pid: process.pid, startedAt: new Date().toISOString(), code: LOADED_CODE, tools: toolsOf(start.spec) } satisfies HostRecord));
  // w11778: off the event loop, one at a time, so a slow disk holds up no session. One that fails is not said: the folder is gone, so
  // the daemon removed it and nobody reads this host any more.
  let beating = false;
  const beat = async () => {
    if (beating) return;
    beating = true;
    await fs.promises.writeFile(f.beat, String(Date.now())).catch(() => {});
    beating = false;
  };
  try {
    fs.writeFileSync(f.beat, String(Date.now())); // the first at once: the daemon looks for it
  } catch {
    // as above
  }
  const beatTimer = setInterval(() => void beat(), BEAT_MS);
  // Never a secret on disk (the vault's tokens, a Claude OAuth token), as the portal never keeps one either.
  const out = (m: HostMessage) => fs.appendFileSync(f.out, JSON.stringify(redactValue(m)) + '\n');
  let seq = start.seq;
  let editorUp = !!start.editorUp;
  const spec = start.spec;
  const asked = new Map<string, { resolve: (t: string) => void; reject: (e: Error) => void; msg: Extract<HostMessage, { op: 'rpc' }> }>();
  const handlers = Object.fromEntries(
    (Object.keys(CATALOG) as CatalogTool[]).map((method) => [
      method,
      (args: Record<string, unknown>) =>
        new Promise<string>((resolve, reject) => {
          const msg = { op: 'rpc', id: randomUUID(), method, args } as const;
          // Never waits forever (w799): a daemon that lost this host never answers.
          const timer = setTimeout(() => {
            if (!asked.delete(msg.id)) return;
            reject(new Error(`this machine's daemon did not answer ${method} in ${RPC_ANSWER_MS / 60_000} min (it may have lost this agent's host); try again, and say so in your report if it fails again`));
          }, RPC_ANSWER_MS);
          timer.unref();
          asked.set(msg.id, {
            resolve: (t) => (clearTimeout(timer), resolve(t)),
            reject: (e) => (clearTimeout(timer), reject(e)),
            msg,
          });
          out(msg);
        }),
    ]),
  ) as Partial<Record<CatalogTool, ToolHandler>>;
  const events = new EventEmitter();
  let s: AgentSession | undefined;
  const state = () => {
    if (!s) return;
    const m: HostMessage = { op: 'state', info: s.info, live: s.live, lastFrom: s.lastFrom, turnFrom: s.turnFrom };
    // w10826: redact & serialize once for both out.jsonl and state.json.
    const json = JSON.stringify(redactValue(m));
    fs.appendFileSync(f.out, json + '\n');
    try {
      fs.writeFileSync(`${f.state}.tmp`, json);
      fs.renameSync(`${f.state}.tmp`, f.state);
    } catch {
      // state.json is only the adopting daemon's start; out.jsonl has every record
    }
  };
  const sink: SessionSink = {
    putSession: () => state(),
    append: (_sid: string, e: DistributiveOmit<TranscriptEvent, 'seq' | 't'>) => {
      const full = { ...e, seq: ++seq, t: new Date().toISOString() } as TranscriptEvent;
      out({ op: 'event', event: full });
      return full;
    },
    amend: (_sid: string, at: number, patch: Partial<TranscriptEvent>) => out({ op: 'amend', seq: at, patch }),
    saveImage: (_sid: string, mediaType: string, data: string) => {
      const imageId = randomUUID();
      out({ op: 'image', id: imageId, mediaType, data });
      return imageId;
    },
    // beside the hosts (<appDir>/meters), kept after this host's folder goes: the next host of the conversation reads it (w1484)
    meters: meterStates(path.join(path.dirname(path.dirname(path.resolve(dir))), 'meters')),
    // w5563: beside them, in the daemon's folder, which every fence keeps read-only to workers
    seals: sealStore(path.join(path.dirname(path.dirname(path.resolve(dir))), 'transcript-seals')),
  } as SessionSink;
  // w5554: a worker's caps (machine/workerCaps.ts) hold before its claude starts: on Windows the job is made around this host
  // first, so every process the session starts is in it.
  const stopCaps = start.info.kind === 'worker' ? await workerCapsFor(dir, spec.env, start.capsMode, (h) => {
    pushCapNote(capNote(h));
    events.emit('workerCap', s, h);
  }) : undefined;
  s = new AgentSession(start.info, sink, () => buildOptions(spec, handlers, process.env, spec.sandbox ? () => editorUp : undefined, (line) => events.emit('junctionRm', s, { line })), events);
  const session = s;
  bus.on('event', (e) => {
    if (e.type === 'delta' && e.sessionId === id) out({ op: 'delta', text: e.text });
  });

  let consumed = 0;
  let started = false;
  let closing: NodeJS.Timeout | undefined;
  const close = () => {
    if (closing) return;
    // A message may still come (the daemon had not read the end yet): wait a moment, read once more, then close.
    closing = setTimeout(() => {
      tail.poll();
      if (session.live) {
        closing = undefined;
        return;
      }
      out({ op: 'closed', consumed });
      clearInterval(beatTimer);
      clearInterval(pollTimer);
      tail.close();
      // The caps log their peaks as they stop (a few seconds at most); then the host goes.
      void Promise.race([stopCaps?.().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]).finally(() => setTimeout(() => process.exit(0), 200));
    }, CLOSE_GRACE_MS);
  };
  for (const name of SIGNALS) {
    events.on(name, (_h: SessionHandle, arg?: unknown, meta?: TurnEndMeta) => {
      out({ op: 'signal', name, ...(name === 'permission' || arg === undefined ? {} : { arg }), ...(meta?.compaction ? { meta: { compaction: meta.compaction } } : {}) });
      if (name === 'ended') {
        state();
        close();
      }
    });
  }

  const apply = (c: HostCommand) => {
    consumed = Math.max(consumed, c.n);
    switch (c.op) {
      case 'send':
        started = true;
        if (closing) {
          clearTimeout(closing);
          closing = undefined;
        }
        // The portal owns naming, model and mode; a resume id only if this host has none, as the daemon did.
        if (!session.live) Object.assign(session.info, { title: c.info.title, model: c.info.model, permissionMode: c.info.permissionMode, sdkSessionId: session.info.sdkSessionId ?? c.info.sdkSessionId });
        try {
          session.send(c.text, c.from, c.uuid, c.images, c.requestedBy, c.attachments);
        } catch (e) {
          out({ op: 'failed', error: (e as Error).message });
          state();
          if (!session.live) close();
        }
        return;
      case 'interrupt':
        void session.interrupt();
        return;
      case 'compact':
        try {
          session.compact(c.focus, undefined, c.auto);
        } catch (e) {
          // mid-turn, compacting already, nothing to compact: the portal tries again after a later turn
          console.log(new Date().toISOString(), `compact: not now: ${(e as Error).message}`);
        }
        return;
      case 'stop':
        session.stop(c.onPurpose);
        if (!session.live) close();
        return;
      case 'restage':
        // w6287: never mid-turn. A send read before this one has started a turn: skip it, and the daemon asks again.
        if (!session.live || isMidTurn(session.info)) {
          console.log(new Date().toISOString(), `restage skipped: its agent is ${session.live ? session.info.status : 'not live'}`);
          return;
        }
        // w6439: nor while a background task runs (ending the agent would end it); the daemon asks again once it is done.
        if ((session.info.backgroundTasks ?? 0) > 0) {
          console.log(new Date().toISOString(), 'restage skipped: a background task runs');
          return;
        }
        console.log(new Date().toISOString(), `restage: ${c.why}; its agent ends between turns`);
        session.stop(false);
        if (!session.live) close();
        return;
      case 'mode':
        void session.setMode(c.mode);
        return;
      case 'decide':
        session.decide(c.requestId, c.allow, c.message);
        return;
      case 'rpc_result': {
        const p = asked.get(c.id);
        if (!p) return;
        asked.delete(c.id);
        if (c.ok) p.resolve(c.text);
        else p.reject(new Error(c.text));
        return;
      }
      case 'editor':
        editorUp = c.up;
        return;
      case 'note':
        pushCapNote(c.text);
        return;
      case 'clear_marks':
        session.clearRestartMarks();
        return;
      case 'attach':
        // A new daemon: its state, and the tool calls the last one took but never answered (it stopped meanwhile).
        state();
        for (const p of asked.values()) out(p.msg);
        return;
    }
  };
  // w10826: keep in.jsonl handle open across polls (off-loop reopen) just like the daemon side, avoiding 10 Hz openSync/close per host.
  const tail = new LineTail(
    f.in,
    (line) => {
      try {
        apply(JSON.parse(line) as HostCommand);
      } catch (e) {
        console.log(new Date().toISOString(), `bad command: ${(e as Error).message}`);
      }
    },
    0,
    TAIL_KEEP_OPEN_MS,
  );
  const pollTimer = setInterval(() => tail.poll(true), POLL_MS);
  tail.poll();
  // Started and never given a message (its daemon died in between): nothing to keep running.
  setTimeout(() => {
    if (!started && !session.live) close();
  }, IDLE_START_MS).unref();
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

// Run when started directly (by the daemon), not when imported.
if (isMainModule(import.meta.filename)) {
  const dir = process.argv[2];
  // host.log never holds a secret either (w1688): every line, an error's message included, redacted as it is written
  for (const k of ['log', 'warn', 'error'] as const) {
    const raw = console[k].bind(console);
    console[k] = (...a: unknown[]) => raw(...a.map((x) => redactSecrets(typeof x === 'string' ? x : inspect(x))));
  }
  const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
  process.on('uncaughtException', (e) => log('UNCAUGHT (kept running):', e));
  process.on('unhandledRejection', (e) => log('UNHANDLED REJECTION (kept running):', e));
  void (async () => {
    const start = JSON.parse(await readStdin()) as HostStart;
    if (start.hostProtocol !== HOST_PROTOCOL) {
      log(`host protocol ${start.hostProtocol} from the daemon; this host speaks ${HOST_PROTOCOL}`);
      process.exit(2);
    }
    // Tests only (server/agentHost.test.ts): the scripted fake agent instead of Claude Code. Its module is not shipped.
    if (process.env.FF_AGENT_HOST_FAKE === '1') {
      const fake = path.join(import.meta.dirname, '..', 'e2e', 'fakeAgent.ts');
      setQueryForTesting((await import(pathToFileURL(fake).href)).fakeQuery({ stepMs: 5 }) as never);
    }
    log(`agent host for ${start.info.id}, pid ${process.pid}`);
    await runHost(dir, start);
  })().catch((e) => {
    log('agent host failed to start:', e);
    process.exit(1);
  });
}

/** Whether a host's place file says its run and its own git are inside the worker fence, as a project's light child always starts them (w11548, w11555). */
export const hostFenced = (p: { childFenced?: boolean; gitFenced?: boolean } | undefined): boolean => !!p?.childFenced && !!p.gitFenced;
