import os from 'node:os';
import { descendsFrom } from './benchTurn.ts';
import { isGamePlayer } from './ciFirstWin.ts';
import type { QuietHolder } from './benchQuiet.ts';
import type { Proc } from './unity.ts';

/**
 * w11662: the nightly play tests' own game players run at AboveNormal while the battery holds its ticket, so Windows gives
 * them a core before the machine's other work. On LothDesktop the CPU was 88% busy through the night of 2026-12-26 though
 * bench quiet held builds back, because the load is spread over what it never pauses (Defender, editors, a CI job) and
 * what its cap lets go. The players need about 1.5 of 16 threads, so everything else keeps nearly all of its CPU, and
 * builds stay at Normal (lothsahn, w10397). Nothing here pauses, lowers or ends anything.
 */

const { PRIORITY_NORMAL, PRIORITY_ABOVE_NORMAL } = os.constants.priority;

export interface NightlyPlayersDeps {
  /** Windows only: elsewhere raising a priority needs root. */
  enabled: boolean;
  holder(): QuietHolder | undefined;
  procs(): Promise<Proc[]>;
  priorityOf(pid: number): number | undefined;
  setPriority(pid: number, priority: number): boolean;
  /** The sessions with a build tool bench quiet holds paused now. */
  pausedSessions(): Iterable<string>;
  now(): number;
  log(line: string): void;
}

interface Night {
  ticket: string;
  at: number;
  lastLook: number;
  raised: number;
  refused: number;
  /** How long each session had at least one build tool paused, in ms, summed over the looks. */
  paused: Map<string, number>;
  anyPaused: number;
}

export class NightlyPlayers {
  private readonly d: NightlyPlayersDeps;
  private busy = false;
  private night?: Night;
  /** The players raised, pid to command line: a pid Windows gave to another process is not one of them. */
  private readonly raised = new Map<number, string>();
  private readonly refusedSaid = new Set<string>();

  constructor(d: NightlyPlayersDeps) {
    this.d = d;
  }

  async tick(): Promise<void> {
    if (!this.d.enabled || this.busy) return;
    this.busy = true;
    try {
      await this.look();
    } catch (e) {
      this.d.log(`nightly players: the look failed: ${(e as Error).message.slice(0, 200)}`);
    } finally {
      this.busy = false;
    }
  }

  private async look(): Promise<void> {
    const h = this.d.holder();
    if (this.night && this.night.ticket !== h?.ticket) this.finish(this.night);
    if (!h?.ownerPid) {
      if (this.raised.size) this.restore(await this.d.procs());
      return;
    }
    const now = this.d.now();
    const night = (this.night ??= { ticket: h.ticket, at: now, lastLook: now, raised: 0, refused: 0, paused: new Map(), anyPaused: 0 });
    const since = now - night.lastLook;
    night.lastLook = now;
    const sessions = new Set(this.d.pausedSessions());
    for (const s of sessions) night.paused.set(s, (night.paused.get(s) ?? 0) + since);
    if (sessions.size) night.anyPaused += since;

    const procs = await this.d.procs();
    const mine = procs.filter((p) => isGamePlayer(p) && descendsFrom(p.pid, h.ownerPid, procs));
    this.restore(procs, new Set(mine.map((p) => p.pid)));
    for (const p of mine) {
      if (this.raised.has(p.pid)) continue;
      const prev = this.d.priorityOf(p.pid);
      if (prev === undefined) continue; // it ended since the listing
      // one already there was raised before this daemon restarted; any other priority was somebody's choice
      if (prev === PRIORITY_ABOVE_NORMAL) this.raised.set(p.pid, p.cmd);
      if (prev !== PRIORITY_NORMAL) continue;
      if (this.d.setPriority(p.pid, PRIORITY_ABOVE_NORMAL)) {
        this.raised.set(p.pid, p.cmd);
        night.raised++;
        if (night.raised === 1) this.d.log(`nightly players: ${h.ticket}: play-test player ${p.pid} raised to AboveNormal, and each one after it (w11662)`);
        continue;
      }
      const key = `${p.pid} ${p.cmd}`;
      if (this.refusedSaid.has(key)) continue;
      this.refusedSaid.add(key);
      night.refused++;
      this.d.log(`nightly players: ${h.ticket}: could not raise play-test player ${p.pid}; it stays at Normal`);
    }
  }

  /** Forget the raised players that ended; one that still runs and is no longer the night's goes back to Normal. */
  private restore(procs: Proc[], keep: Set<number> = new Set()): void {
    const live = new Map(procs.map((p) => [p.pid, p.cmd]));
    for (const [pid, cmd] of this.raised) {
      const same = live.get(pid) === cmd;
      if (same && keep.has(pid)) continue;
      this.raised.delete(pid);
      if (same && this.d.priorityOf(pid) === PRIORITY_ABOVE_NORMAL) this.d.setPriority(pid, PRIORITY_NORMAL);
    }
  }

  /** The night's summary, one line in daemon.log: what the next check of the play tests reads. */
  private finish(n: Night): void {
    this.night = undefined;
    this.refusedSaid.clear();
    const min = (ms: number) => (ms / 60_000).toFixed(1);
    const each = [...n.paused].sort((a, b) => b[1] - a[1]).map(([s, ms]) => `session ${s.slice(0, 8)} ${min(ms)} min`);
    this.d.log(
      `nightly players: ${n.ticket}: over after ${min(this.d.now() - n.at)} min: ${n.raised} play-test player(s) raised to AboveNormal` +
        `${n.refused ? `, ${n.refused} could not be` : ''}; other sessions had a build tool paused for ${min(n.anyPaused)} min` +
        `${each.length ? ` (${each.join(', ')})` : ''}`,
    );
  }
}
