/**
 * w11567: agent hosts a starting daemon finds but cannot take back at once. A start of the same session would empty the host's
 * folder and run a second agent beside the first, so none begins until the host is taken back or gone.
 *
 * - `starting`: launched moments before the daemon before this one went; it has not said who it is. Looked at again until it has.
 * - `left`: it runs, but speaks another host protocol. Its turn is never cut: it is ended once idle, when a message needs the session.
 */
import { endHostTree, type HostFolder, type HostProcs } from './hostWatch.ts';

export const LEFT_HOSTS = {
  /** A host with no record whose folder was written this recently may still be starting (Daemon.sessionLive's rule too). */
  STARTING_MS: 5 * 60_000,
  LOOK_EVERY_MS: 1_000,
  /** How long a message waits for a starting host before its start is refused, for the queue to send again. */
  WAIT_MS: 30_000,
};

export interface LeftHostsDeps {
  procs(): HostProcs;
  lastWrite(dir: string): number | undefined;
  /** A starting host has said who it is, or never will: take it back or clear it away. */
  settled(sessionId: string): void;
  /** Whether the host's agent has no turn open; undefined when its state cannot be read. */
  idle(dir: string): boolean | undefined;
  /** What a refusal ends with, so that the portal queues the start again. */
  tag: string;
  log(line: string): void;
}

export class LeftHosts {
  private readonly d: LeftHostsDeps;
  private readonly starting = new Map<string, string>();
  private readonly left = new Map<string, { dir: string; pid: number; startedAt: string }>();
  private timer?: NodeJS.Timeout;

  constructor(d: LeftHostsDeps) {
    this.d = d;
  }

  /** Whether a host folder without a usable state is young enough to be a host still starting. */
  young(dir: string): boolean {
    const at = this.d.lastWrite(dir);
    return at !== undefined && Date.now() - at < LEFT_HOSTS.STARTING_MS;
  }

  addStarting(h: HostFolder): void {
    this.starting.set(h.sessionId, h.dir);
    this.timer ??= setInterval(() => this.look(), LEFT_HOSTS.LOOK_EVERY_MS).unref();
  }

  addLeft(h: HostFolder): void {
    if (h.record) this.left.set(h.sessionId, { dir: h.dir, pid: h.record.pid, startedAt: h.record.startedAt });
  }

  isStarting(id: string): boolean {
    return this.starting.has(id);
  }

  holds(id: string): boolean {
    return this.starting.has(id) || this.left.has(id);
  }

  /** Every starting host is offered again; settled() adds back one that is still starting. */
  look(): void {
    for (const id of [...this.starting.keys()]) {
      this.starting.delete(id);
      try {
        this.d.settled(id);
      } catch (e) {
        this.d.log(`agent host ${id}: could not take it back: ${(e as Error).message}`);
      }
    }
    if (!this.starting.size) this.stop();
  }

  /** Before a message starts `id`: wait for a starting host, end an idle one of another protocol. */
  async settle(id: string): Promise<void> {
    const until = Date.now() + LEFT_HOSTS.WAIT_MS;
    while (this.starting.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(LEFT_HOSTS.LOOK_EVERY_MS, 250)));
    const h = this.left.get(id);
    if (!h) return;
    if (this.d.procs().alive(h.pid) && !this.d.idle(h.dir)) return;
    const r = await endHostTree(this.d.procs(), h.pid, h.startedAt);
    this.d.log(`agent host ${id} (another host protocol, no turn open): ${r.what}${r.stopped ? '; its session starts again with the message that came' : ''}`);
    if (r.stopped) this.left.delete(id);
  }

  /** Why no agent of `id` may start now, or undefined. */
  refusal(id: string): string | undefined {
    if (this.starting.has(id)) return `its agent host was started just before this machine's daemon restarted and has not reported yet ${this.d.tag}`;
    const h = this.left.get(id);
    return h && `its agent host (pid ${h.pid}), from another version of FF Factory, still runs; it is ended once its turn is over ${this.d.tag}`;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
