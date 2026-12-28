// The portal's half of updates over a daemon's link (w1596, docs/worker-install.md "Updates over the daemon's link";
// machine/selfUpdate.ts is the daemon's). The code a machine updates to is the portal's own: a git bundle of the checkout
// it runs from (deploy/vm/guest/fff-update makes each release a worktree of one clone), at its HEAD. The bundle's SHA-256
// and size go in the `self_update` message on the machine's own authenticated link; the machine downloads it with its own
// credential (GET /machine/update/<sha256>, only a machine it was offered to) and checks both, and git checks the commit.
import { gitExecFile, scanTimedOutText } from './safeGit.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface UpdateBundle {
  commit: string;
  file: string;
  sha256: string;
  size: number;
  /** An incremental bundle (w5593): the commits it leaves out, which the machine's checkout must already hold. */
  from?: string[];
}

/**
 * What a daemon answers when an incremental bundle's base is not in its checkout (machine/selfUpdate.ts checkoutFromBundle:
 * `git bundle verify` names the missing prerequisite, or `git fetch` fails), so the full bundle is sent instead (w5593).
 */
export const THIN_REFUSED = /refused it: (the bundle is not one git can read|git fetch failed)/;

/**
 * w10867: gitExecFile, not gitSpawn: gitSpawn runs the fence's scan and starts git on the event loop, several forks of the
 * whole portal for each call here (3.0 and 3.5 s of the loop in two minutes of a rollout to five machines, 2026-12-24).
 */
const git = (cwd: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    gitExecFile(['-C', cwd, ...args], {}, (e, out, err) => {
      if (!e) return resolve(out);
      const code = (e as { code?: number | string }).code;
      reject(new Error(`git ${args[0]} failed (${code ?? 'no exit code'}): ${(err.trim() || e.message).slice(-300)}`));
    });
  });

/** The commit the portal's checkout is at (its HEAD, the full id), or undefined when it is not a git checkout. */
export async function portalCommit(root: string): Promise<string | undefined> {
  const sha = (await git(root, ['rev-parse', 'HEAD']).catch(() => '')).trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

/** The bundles a machine may fetch: made once per commit in the data folder, the newest few kept. */
export class UpdateBundles {
  private readonly dir: string;
  private readonly root: string;
  private made = new Map<string, Promise<UpdateBundle>>();
  /** machine id -> the bundle's SHA-256 it was offered, until when (ms). */
  private offers = new Map<string, { sha256: string; until: number }>();
  /** machine id -> the SHA-256 of the offered bundle it asked for since (w2005): a machine that never did changed nothing. */
  private asked = new Map<string, string>();
  /** The file name starts of the rollback bundles made (w11146): a later bundle's clean-up leaves them. */
  private readonly rollbacks = new Set<string>();

  constructor(o: { dataDir: string; root: string }) {
    this.dir = path.join(o.dataDir, 'update-bundles');
    this.root = o.root;
  }

  /** The bundle of the portal's checkout at its HEAD, which must be `commit` (the code a rollout or update asked for). */
  async prepare(commit?: string): Promise<UpdateBundle> {
    const head = await portalCommit(this.root);
    if (!head) throw new Error(`the portal's code at ${this.root} is not a git checkout, so it has no bundle to send`);
    if (commit && !head.startsWith(commit.toLowerCase())) throw new Error(`the portal's checkout is at ${head.slice(0, 12)}, not ${commit.slice(0, 12)}`);
    await this.refuseShallow();
    return this.full(head);
  }

  /** A shallow clone's bundle lacks the parents it names, and a machine's git refuses it ("did not send all necessary objects"). */
  private async refuseShallow() {
    if ((await git(this.root, ['rev-parse', '--is-shallow-repository']).catch(() => '')).trim() === 'true') throw new Error(`the portal's checkout at ${this.root} is a shallow clone, whose bundle no machine can fetch`);
  }

  /** The commit the portal's checkout is at. */
  head(): Promise<string | undefined> {
    return portalCommit(this.root);
  }

  private full(commit: string): Promise<UpdateBundle> {
    let p = this.made.get(commit);
    if (!p) {
      p = this.make(commit);
      this.made.set(commit, p);
      p.catch(() => this.made.delete(commit));
    }
    return p;
  }

  /**
   * w11146: the bundle a machine goes back with after a failed check, beside prepare's the only other commit a machine may be
   * given. `recorded` is that machine's one previous verified commit in the portal's own record (machineRollout.ts
   * verifiedOf), never what its daemon says it ran. The commit asked for must be exactly it, in full, and an earlier commit of
   * the code the portal runs; anything else is refused. The daemon still checks the commit is on GitHub's main.
   */
  async prepareRollback(machineId: string, commit: string | undefined, recorded: string | undefined): Promise<UpdateBundle> {
    if (!recorded || !/^[0-9a-f]{40}$/.test(recorded)) throw new Error(`the portal has no record of an earlier verified commit for ${machineId}, so there is none to go back to`);
    const head = await portalCommit(this.root);
    if (!head) throw new Error(`the portal's code at ${this.root} is not a git checkout, so it has no bundle to send`);
    if (commit !== recorded) throw new Error(`${commit?.slice(0, 12) ?? 'no commit'} is not the commit recorded for ${machineId} (${recorded.slice(0, 12)}): refused`);
    if (recorded === head || !(await git(this.root, ['merge-base', '--is-ancestor', recorded, head]).then(() => true, () => false))) throw new Error(`${recorded.slice(0, 12)}, recorded for ${machineId}, is not an earlier commit of the portal's own code (${head.slice(0, 12)}): refused`);
    await this.refuseShallow();
    this.rollbacks.add(`${recorded.slice(0, 16)}.`);
    return this.full(recorded);
  }

  /**
   * w5593: the bundle of `full`'s commit without what the machine's checkout already holds: everything from `from` (the commit
   * its daemon runs, which its update put in its checkout) on, or from the commit's parents when it runs that commit already
   * (the tools publish after its update). beast took 35-50 KB/s from the portal on 2026-11-25 and never finished the 29 MB full
   * bundle in the daemon's 480 s; from its 0a239f1c to a1701f9 the incremental one is 790 KB. Undefined when there is none to
   * make (an unknown or ambiguous commit, one not behind this one, a first commit): the full bundle goes then. A daemon whose
   * checkout lacks the base refuses it (THIN_REFUSED) and machines.ts linkUpdate sends the full one. A daemon that runs a later
   * commit (a rollback, w11146) holds this one's history too: from the parents then as well.
   */
  async thin(full: UpdateBundle, from: string | undefined): Promise<UpdateBundle | undefined> {
    if (!from || !/^[0-9a-f]{7,40}$/i.test(from)) return undefined;
    const base = (await git(this.root, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]).catch(() => '')).trim();
    if (!/^[0-9a-f]{40}$/.test(base)) return undefined;
    let not: string[];
    const ancestor = (a: string, b: string) => git(this.root, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
    if (base === full.commit || (await ancestor(full.commit, base))) {
      not = (await git(this.root, ['rev-parse', `${full.commit}^@`]).catch(() => '')).split(/\s+/).filter((x) => /^[0-9a-f]{40}$/.test(x));
      if (!not.length) return undefined;
    } else {
      if (!(await ancestor(base, full.commit))) return undefined;
      not = [base];
    }
    const key = `${full.commit}^${not.join(',')}`;
    let p = this.made.get(key);
    if (!p) {
      p = this.make(full.commit, not);
      this.made.set(key, p);
      p.catch(() => this.made.delete(key));
    }
    return p.catch(() => undefined);
  }

  /**
   * Run `fn` in a scratch repository whose HEAD is `commit` (w11146): a bundle's HEAD is its repository's, and the portal's own
   * checkout, the code it runs, never moves. It borrows the portal's objects (alternates) and holds none itself.
   */
  private async withHeadAt(commit: string, fn: (cwd: string) => Promise<unknown>): Promise<void> {
    const common = path.resolve(this.root, (await git(this.root, ['rev-parse', '--git-common-dir'])).trim());
    // One left by a portal that stopped in the middle; making a bundle takes minutes at most.
    for (const n of (await fs.promises.readdir(this.dir)).filter((x) => x.startsWith('rollback-'))) {
      const old = path.join(this.dir, n);
      try {
        if (Date.now() - (await fs.promises.stat(old)).mtimeMs > 60 * 60_000) await fs.promises.rm(old, { recursive: true, force: true });
      } catch {
        // Held by another program: a leftover never stops a rollback.
      }
    }
    const dir = await fs.promises.mkdtemp(path.join(this.dir, 'rollback-'));
    try {
      await git(dir, ['init', '--quiet', '--bare']);
      await fs.promises.mkdir(path.join(dir, 'objects', 'info'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'objects', 'info', 'alternates'), `${path.join(common, 'objects').replaceAll('\\', '/')}\n`);
      await fs.promises.writeFile(path.join(dir, 'HEAD'), `${commit}\n`);
      await fn(dir);
    } finally {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // The bundle is made all the same; the next one removes it.
      }
    }
  }

  private async make(commit: string, not: string[] = []): Promise<UpdateBundle> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    const head = `${commit.slice(0, 16)}.`;
    const file = path.join(this.dir, not.length ? `${head}from-${not[0].slice(0, 12)}.bundle` : `${head}bundle`);
    if (!(await fs.promises.access(file).then(() => true, () => false))) {
      const tmp = `${file}.${process.pid}.tmp`;
      // Its HEAD as the bundle's HEAD: the machine fetches HEAD and checks the commit (machine/selfUpdate.ts checkoutFromBundle).
      // An incremental one leaves out what `not` reaches.
      const bundle = (cwd: string) => git(cwd, ['bundle', 'create', '--quiet', tmp, 'HEAD', ...not.map((c) => `^${c}`)]);
      if (this.rollbacks.has(head) && (await portalCommit(this.root)) !== commit) await this.withHeadAt(commit, bundle);
      else await bundle(this.root);
      await fs.promises.rename(tmp, file);
    }
    const sha256 = await new Promise<string>((resolve, reject) => {
      const h = createHash('sha256');
      fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
    });
    // This commit's bundles stay (its full one and each machine's incremental one, which a rollout may still hand out), and
    // the newest one before it; a rollback's too (w11146), and making one deletes nothing: the rollout's others may be in use.
    const names = this.rollbacks.has(head) ? [] : (await fs.promises.readdir(this.dir)).filter((n) => n.endsWith('.bundle') && !n.startsWith(head) && ![...this.rollbacks].some((r) => n.startsWith(r)));
    const old = await Promise.all(
      names.map(async (n) => {
        const f = path.join(this.dir, n);
        // Gone meanwhile: another make deleted it.
        return { f, at: (await fs.promises.stat(f).catch(() => undefined))?.mtimeMs };
      }),
    );
    for (const { f } of old.filter((o): o is { f: string; at: number } => o.at !== undefined).sort((a, b) => b.at - a.at).slice(1)) {
      // A rollback asked for while the disk was slow keeps its own.
      if ([...this.rollbacks].some((r) => path.basename(f).startsWith(r))) continue;
      try {
        await fs.promises.rm(f, { force: true });
      } catch {
        // Best effort: a bundle still being sent (EBUSY on Windows) goes at the next one.
      }
    }
    return { commit, file, sha256, size: (await fs.promises.stat(file)).size, ...(not.length ? { from: not } : {}) };
  }

  /** This machine may fetch this bundle for the next hour. */
  offer(machineId: string, b: UpdateBundle, now = Date.now()) {
    this.offers.set(machineId, { sha256: b.sha256, until: now + 3_600_000 });
    this.asked.delete(machineId);
  }

  /** Whether the machine asked for this offered bundle since it was offered (w2005). */
  fetched(machineId: string, sha256: string): boolean {
    return this.asked.get(machineId) === sha256;
  }

  /** The bundle file a machine asks for, when it was offered that one and the offer stands; else undefined. */
  async fileFor(machineId: string, sha256: string, now = Date.now()): Promise<string | undefined> {
    const o = this.offers.get(machineId);
    if (!o || o.sha256 !== sha256 || o.until < now) return undefined;
    this.asked.set(machineId, sha256);
    for (const p of this.made.values()) {
      const b = await p.catch(() => undefined);
      if (b?.sha256 === sha256) return b.file;
    }
    return undefined;
  }
}

/**
 * GET /machine/update/<sha256> (server/index.ts): which file a machine gets, or the refusal. Only with its own credential,
 * and only the bundle it was offered on its link.
 */
export async function updateBundleFor(pathname: string, machineOf: () => string | undefined, bundles: UpdateBundles): Promise<{ status: 200; file: string; size: number; machineId: string } | { status: 401 | 404; error: string } | undefined> {
  const m = /^\/machine\/update\/([0-9a-f]{64})$/.exec(pathname);
  if (!m) return undefined;
  const machineId = machineOf();
  if (!machineId) return { status: 401, error: 'a valid machine token is required' };
  const file = await bundles.fileFor(machineId, m[1]);
  if (!file || !fs.existsSync(file)) return { status: 404, error: 'no update bundle with that SHA-256 was offered to this machine' };
  return { status: 200, file, size: fs.statSync(file).size, machineId };
}

/**
 * An update over the link that never reached the machine (w2005): no answer came, the machine is offline, and its daemon
 * never asked for the bundle, which it does before it changes anything (machine/selfUpdate.ts onSelfUpdate). On 2026-10-24
 * m3 went dark 17 s before its update was sent; the rollout called it FAILED, tried an ssh rollback of a machine nothing had
 * touched, and never updated it when it came back. Such an update stays due instead.
 */
export class UpdateNotReached extends Error {}

/**
 * w11776: an update sent over the link that the daemon never answered. `dropped`: its link went down while the portal waited
 * (a laptop that sleeps), so the send or its answer was lost with it; false: the daemon stayed connected and silent.
 * `unsure`: the daemon had asked for the bundle, so an update job may have started; its own refusal of a second job
 * (machine/selfUpdate.ts jobInFlight) makes another send safe. m5 on 2026-12-28 02:29Z: failed after 12 silent minutes with
 * nothing changed, and not sent again in any of its next seven wake windows.
 */
export class UpdateUnanswered extends Error {
  readonly dropped: boolean;
  readonly unsure: boolean;
  constructor(message: string, o: { dropped: boolean; unsure: boolean }) {
    super(message);
    this.dropped = o.dropped;
    this.unsure = o.unsure;
  }
}

/** A call whose wait ran out (PendingCalls), told apart from an answer that is a refusal. */
export class NoAnswer extends Error {}

/** w5593: the daemon gave up on the bundle's download and changed nothing (machineRollout.ts CUT_DOWNLOAD says more). */
export const CUT_DOWNLOAD = /the bundle's download (did not finish in|stalled|broke)/i;

/**
 * w11776: how long an update's send is still waited for after its link dropped, when the daemon has not asked for the bundle:
 * goneMs while the link stays down, backMs once the daemon has said hello again. It asks for the bundle as soon as it has the
 * send, and sends an answer it still holds right after its hello, so more silence means the send was lost. m5 was awake for
 * about 5 to 35 s at a time (portal journal, 2026-12-28), so backMs is short. A send given up too early costs nothing: the
 * daemon refuses the next one while it works on the first.
 */
export const LINK_LOST_MS = { goneMs: 60_000, backMs: 3_000 };

/** The updates sent over the links and not answered yet (w11776): notices a link that drops under one, and ends its wait early. */
export class UnansweredSends {
  private readonly sends = new Map<string, { machineId: string; dropped: boolean; fetched: () => boolean; giveUp: (e: Error) => void; timer?: NodeJS.Timeout }>();

  begin(callId: string, machineId: string, o: { fetched: () => boolean; giveUp: (e: Error) => void }) {
    this.sends.set(callId, { machineId, dropped: false, ...o });
  }

  /** The send was answered or given up; whether its link dropped meanwhile. */
  end(callId: string): boolean {
    const s = this.sends.get(callId);
    clearTimeout(s?.timer);
    this.sends.delete(callId);
    return !!s?.dropped;
  }

  linkDropped(machineId: string) {
    this.arm(machineId, LINK_LOST_MS.goneMs, `${machineId}'s link dropped before it asked for the update bundle, and stayed down`, true);
  }

  helloAgain(machineId: string) {
    this.arm(machineId, LINK_LOST_MS.backMs, `${machineId}'s link dropped and came back, and its daemon neither asked for the update bundle nor answered`);
  }

  private arm(machineId: string, ms: number, why: string, dropped = false) {
    for (const s of this.sends.values()) {
      if (s.machineId !== machineId) continue;
      if (dropped) s.dropped = true;
      if (!s.dropped) continue;
      clearTimeout(s.timer);
      s.timer = setTimeout(() => {
        if (!s.fetched()) s.giveUp(new NoAnswer(why));
      }, ms);
      s.timer.unref?.();
    }
  }
}

/**
 * w10940: the daemon refused the update because the git fence's scan of its checkout's config ran into its time limit. Nothing
 * on it changed, and the same update can pass once the computer is less busy (BEAST 2026-12-24 09:04Z: the scan passed
 * before and after in the same checkout), so the rollout sends it again.
 */
export class UpdateScanTimedOut extends Error {}

/**
 * How a daemon from before w10940 says it, with no `reason`: the scan's timeout ended git with SIGTERM (or ETIMEDOUT). Its
 * output limit reads ERR_CHILD_PROCESS_STDIO_MAXBUFFER or ENOBUFS there and stays a refusal like any other. A daemon from
 * w10940 on never writes this text for a timeout.
 */
const OLD_SCAN_TIMEOUT = /the fence's scan of this repository's config was cut short \((?:SIGTERM|ETIMEDOUT|timed out)\)(?:.*? and remove it)?/s;

/** The error of an update or tools run the daemon refused (self_update_ack with ok: false). */
export function updateRefused(id: string, a: { error?: string; reason?: string }): Error {
  const text = `${id} refused it: ${a.error ?? 'no reason given'}`;
  if (a.reason === 'scan-timeout') return new UpdateScanTimedOut(text);
  // The old text blames a config entry: said as it is now.
  if (a.reason === undefined && OLD_SCAN_TIMEOUT.test(text)) return new UpdateScanTimedOut(text.replace(OLD_SCAN_TIMEOUT, () => scanTimedOutText()));
  return new Error(text);
}

/** How long the portal waits for a daemon to take an update or tools publish over its link (self_update_ack, w1641). */
export const LINK_ACK_MS = 12 * 60_000;

/**
 * How long the portal waits for a daemon's answer to a daemon_control over its link (w6089). A restart or an unload answers
 * at once. A read fence switch answers only after the daemon has set or taken off the Windows No-Read-Up labels
 * (machine/daemon.ts setReadFence), and on BEAST that took 1 min 18 s to 3 min 13 s on 2026-11-26 (measured, portal
 * journal): three read-fence-on calls were reported as timeouts after 60 s, though each was applied.
 */
export function linkControlWaitMs(action: string): number {
  return action.startsWith('read-fence') ? 10 * 60_000 : 60_000;
}

/** How long a call that timed out is remembered, so its late answer is still logged with what it was (w1641). */
const LATE_KEEP_MS = 6 * 3_600_000;
const LATE_KEEP_MAX = 200;

/** A call that timed out before its answer came (w1641): what it waited for and since when. */
export interface LateCall {
  machineId: string;
  what: string;
  /** When the call was made and when it gave up (ms). */
  since: number;
  gaveUp: number;
}

/** A call to a daemon answered later by a message with its id (self_update_ack, self_update_report, daemon_control_result). */
export class PendingCalls<T> {
  private calls = new Map<string, { resolve: (v: T) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; machineId: string }>();
  /** Calls that timed out, oldest first: an answer that comes after is logged with its reason, never dropped (w1641). */
  private expired = new Map<string, LateCall>();
  /** Calls answered lately: a daemon sends an answer again after a link drop (machine/selfUpdate.ts ANSWERS), and a repeat is no news. */
  private answered = new Map<string, number>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  wait(id: string, machineId: string, ms: number, what: string): Promise<T> {
    const since = this.now();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        this.remember(id, { machineId, what, since, gaveUp: this.now() });
        reject(new NoAnswer(`${machineId} did not answer ${what} in ${Math.round(ms / 60_000) || 1} minute(s)`));
      }, ms);
      timer.unref?.();
      this.calls.set(id, { resolve, reject, timer, machineId });
    });
  }

  private remember(id: string, c: LateCall) {
    for (const [k, v] of this.expired) if (this.expired.size >= LATE_KEEP_MAX || c.gaveUp - v.gaveUp > LATE_KEEP_MS) this.expired.delete(k);
    this.expired.set(id, c);
  }

  /** w6806: whether a call to this machine still waits for its answer (an update job under way, say). */
  pendingFor(machineId: string): boolean {
    for (const c of this.calls.values()) if (c.machineId === machineId) return true;
    return false;
  }

  /** The answer came: true when a call waited for it. */
  settle(id: string, v: T | Error): boolean {
    const c = this.calls.get(id);
    if (!c) return false;
    this.calls.delete(id);
    clearTimeout(c.timer);
    const now = this.now();
    for (const [k, at] of this.answered) if (this.answered.size >= LATE_KEEP_MAX || now - at > LATE_KEEP_MS) this.answered.delete(k);
    this.answered.set(id, now);
    if (v instanceof Error) c.reject(v);
    else c.resolve(v);
    return true;
  }

  /** An answer no call waits for any more: the call it answers when that one timed out (once), else undefined. */
  late(id: string): LateCall | undefined {
    const c = this.expired.get(id);
    this.expired.delete(id);
    return c;
  }

  /** An answer to a call that was already answered: the daemon sent it again after a link drop, nothing to tell. */
  repeat(id: string): boolean {
    return this.answered.has(id);
  }

  has(id: string): boolean {
    return this.calls.has(id);
  }
}

/**
 * The journal line for an update bundle the portal served (w1641): until then the portal said nothing about a download,
 * so a daemon's "terminated" had no other side to compare with. `sent`: the bytes handed to the socket; `finished`: the
 * whole answer was written before the connection closed.
 */
export function bundleServedLine(machineId: string, d: { start: number; sent: number; size: number; ms: number; finished: boolean }): string {
  const from = d.start ? ` from byte ${d.start}` : '';
  const what = d.finished ? `went out${from}` : `was cut${from} after ${d.start + d.sent} of ${d.size} bytes`;
  return `machine ${machineId}: the update bundle ${what} in ${(d.ms / 1000).toFixed(1)} s (${Math.round(d.sent / Math.max(d.ms / 1000, 0.001) / 1024)} KB/s)`;
}

const mins = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/**
 * The journal line for an answer from a daemon that no call waits for (w1641: beast refused a tools publish after the
 * portal's 5 minutes, and the reason was dropped, so the rollout said only "did not answer"). `late`: the call it answers,
 * when that one timed out; `said`: what the daemon answered ("took it", "refused it: <why>").
 */
export function unwaitedAnswer(machineId: string, callId: string, late: LateCall | undefined, said: string, now = Date.now()): string {
  const job = callId.slice(0, 8);
  if (!late) return `machine ${machineId}: an answer to call ${job} that nothing waits for (it ${said})`;
  return `machine ${machineId}: a late answer to ${late.what} (call ${job}): it ${said}, ${mins(now - late.since)} after it was sent; the portal had given up after ${mins(late.gaveUp - late.since)}`;
}
