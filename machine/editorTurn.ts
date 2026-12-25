// w11487: a Unity start that waits for memory gets its turn. Nothing held the memory it waited for: every CI job and every
// worker's build that ended was followed by the next one, which took the memory first (BEAST, 2026-12-25: an editor queued at
// 15:01Z had not started by 18:34Z). So after a while new builds wait behind it, and if that is not enough this computer's
// CI runners take no next job until it has started. A CI job that runs is never touched, and a build already compiling when
// the turn begins goes on.
//
// The lengths: of 14 editor starts that queued for memory on 2026-12-24 and 25 half had their turn within about 13 minutes,
// so most never reach the CI part.

import { MEM_RESERVE_GB } from '../shared/unityMemory.ts';
import type { QuietBuild, QuietHolder } from './benchQuiet.ts';
import { COMPILE_TOOL_RE, PLACE_KEPT_MS } from './ciMemory.ts';
import { SLOT_BUILD_GB } from './memClaims.ts';
import type { MemHead } from './unitySlots.ts';

const MIN = 60_000;
/** After this long a wait new worker builds wait behind it. */
export const HOLD_BUILDS_AFTER_MS = 10 * MIN;
/** After this long the CI runners here take no next job, when CI is what holds it. */
export const HOLD_CI_AFTER_MS = 20 * MIN;
/** They wait at most this long at a time (the longest CI job seen ran about an hour), then take jobs for CI_REST_MS. */
export const HOLD_CI_MAX_MS = 60 * MIN;
export const CI_REST_MS = 20 * MIN;
/** CI goes on again only once it has not been what holds the start for this long: one look's answer can waver. */
const CI_UNSURE_MS = MIN;
/** After the start the waiting builds go on one by one as memory allows, all of them after this long. */
export const SETTLE_MS = 10 * MIN;

export interface EditorTurnDeps {
  /** Who waits at the head of the Unity queue for memory, and what Unity here still grows into (machine/unitySlots.ts memTurn). */
  turn(): { head?: MemHead; unityGrowGB: number } | undefined;
  availGB(): number | undefined;
  now(): number;
  log(line: string): void;
  /** Told once CI took no job for a while, with how long. */
  onEvent?(text: string): void;
}

const mins = (ms: number) => `${Math.round(ms / MIN)} min`;

export class EditorTurn {
  private readonly d: EditorTurnDeps;
  private head?: MemHead;
  /** The builds that go on: compiling as the turn began, or let go since it ended; the room each was let go with. */
  private runs = new Map<string, { seenAt: number; upTo?: number }>();
  private looked = false;
  private holding = false;
  private settleUntil = 0;
  private ticket = '';
  private ci?: { since: number; label: string; sureAt: number };
  private restUntil = 0;

  constructor(d: EditorTurnDeps) {
    this.d = d;
  }

  /** What new CI jobs wait for here now, or undefined. */
  ciHold(): { why: string } | undefined {
    const now = this.d.now();
    const h = this.d.turn()?.head;
    const waits = !!h && now - h.since >= HOLD_CI_AFTER_MS && now >= this.restUntil;
    if (this.ci && h?.ciHoldsIt) this.ci.sureAt = now;
    const due = waits && (h.ciHoldsIt || (!!this.ci && now - this.ci.sureAt < CI_UNSURE_MS));
    if (this.ci && (!due || now - this.ci.since >= HOLD_CI_MAX_MS)) {
      const took = mins(now - this.ci.since);
      const capped = due;
      if (capped) this.restUntil = now + CI_REST_MS;
      const text = `this computer's CI runners took no new job for ${took} so that ${this.ci.label} could start${capped ? `; it has not yet, and they take jobs again for ${mins(CI_REST_MS)}` : ''} (w11487)`;
      this.d.log(`editor turn: ${text}`);
      this.d.onEvent?.(text);
      this.ci = undefined;
      if (capped) return undefined;
    }
    if (!due) return undefined;
    this.ci ??= { since: now, label: h.label, sureAt: now };
    return { why: `${h.label} has waited ${mins(now - h.since)} for memory` };
  }

  /** `inner`, the CI job's own holder (machine/ciMemory.ts), with the builds that wait behind an editor added. */
  holder(inner: QuietHolder | undefined): QuietHolder | undefined {
    if (!this.step()) return inner;
    const why = this.head ? `${this.head.label} has waited over ${mins(HOLD_BUILDS_AFTER_MS)} for memory and starts first` : 'a Unity editor has just started and still grows';
    if (!inner) return { ticket: this.ticket, only: COMPILE_TOOL_RE, why, over: 'the editor has its memory', hold: (b) => this.hold(b) };
    return {
      ...inner,
      hold: (b) => {
        const mine = this.hold(b);
        return new Map([...mine, ...(inner.hold?.(b) ?? new Map(b.map((x) => [x.session, inner.why ?? ''])))]);
      },
    };
  }

  /** Whether builds wait now: a turn is on, or its builds still go on one by one. */
  private step(): boolean {
    const now = this.d.now();
    const h = this.d.turn()?.head;
    const was = this.head;
    this.head = h && now - h.since >= HOLD_BUILDS_AFTER_MS ? h : undefined;
    if (this.head) {
      if (was?.id !== this.head.id || was.since !== this.head.since) {
        this.d.log(`editor turn: ${this.head.label} has waited ${mins(now - this.head.since)} for memory: new builds wait behind it (${this.head.why}; w11487)`);
        if (!this.ticket) {
          this.ticket = `editor-turn-${new Date(now).toISOString().slice(11, 19)}Z`;
          this.runs.clear();
          this.looked = false;
        }
      }
      return true;
    }
    if (was) {
      this.settleUntil = this.holding ? now + SETTLE_MS : 0;
      this.d.log(`editor turn: ${was.label} waits for memory no more (${mins(now - was.since)} after it queued)`);
    }
    if (this.ticket && this.holding && now < this.settleUntil) return true;
    this.ticket = '';
    this.holding = false;
    return false;
  }

  private hold(builds: QuietBuild[]): Map<string, string> {
    const now = this.d.now();
    const live = new Map(builds.map((b) => [b.session, b]));
    for (const [id, r] of this.runs) {
      if (live.get(id)?.compiling) r.seenAt = now;
      else if (now - r.seenAt >= PLACE_KEPT_MS) this.runs.delete(id);
    }
    const compiling = builds.filter((b) => b.compiling);
    if (!this.looked) for (const b of compiling) this.runs.set(b.session, { seenAt: now });
    this.looked = true;
    const waits = compiling.filter((b) => !this.runs.has(b.session));
    if (!this.head) this.letGo(waits, live, now);
    const why = this.head ? `waits for ${this.head.label}, which has waited ${mins(now - this.head.since)} for memory` : 'waits until the Unity editor that has just started has its memory';
    const out = new Map(waits.filter((b) => !this.runs.has(b.session)).map((b) => [b.session, why]));
    this.holding = out.size > 0;
    return out;
  }

  /** The editor has started: each waiting build goes on once there is room for it beside what the editor still grows into. */
  private letGo(waits: QuietBuild[], live: Map<string, QuietBuild>, now: number) {
    let room = (this.d.availGB() ?? Infinity) - MEM_RESERVE_GB - (this.d.turn()?.unityGrowGB ?? 0);
    for (const [id, r] of this.runs) room -= Math.max(0, (r.upTo ?? SLOT_BUILD_GB) - (live.get(id)?.heldGB ?? 0));
    for (const b of waits) {
      const need = Math.max(1, SLOT_BUILD_GB - b.heldGB);
      if (room < need) return;
      room -= need;
      this.runs.set(b.session, { seenAt: now, upTo: b.heldGB + need });
    }
  }
}
