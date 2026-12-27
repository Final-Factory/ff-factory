// w11487: a Unity start that waits for memory gets its turn. Nothing held the memory it waited for: every CI job and every
// worker's build that ended was followed by the next one, which took the memory first (BEAST, 2026-12-25: an editor queued at
// 15:01Z had not started by 18:34Z). So after a while new builds wait behind it. A build already compiling when the turn begins
// goes on. CI runners are never held for memory (lothsahn, w7010: "They should only be paused when the exclusive lock is
// held"); how long CI alone keeps an editor waiting is only logged (server/editorWait.ts ciHoldsPass).

import { MEM_RESERVE_GB } from '../shared/unityMemory.ts';
import type { QuietBuild, QuietHolder } from './benchQuiet.ts';
import { COMPILE_TOOL_RE, PLACE_KEPT_MS } from './ciMemory.ts';
import { SLOT_BUILD_GB } from './memClaims.ts';
import type { MemHead } from './unitySlots.ts';

const MIN = 60_000;
/** After this long a wait new worker builds wait behind it. */
export const HOLD_BUILDS_AFTER_MS = 10 * MIN;
/** After the start the waiting builds go on one by one as memory allows, all of them after this long. */
export const SETTLE_MS = 10 * MIN;

export interface EditorTurnDeps {
  /** Who waits at the head of the Unity queue for memory, and what Unity here still grows into (machine/unitySlots.ts memTurn). */
  turn(): { head?: MemHead; unityGrowGB: number } | undefined;
  availGB(): number | undefined;
  now(): number;
  log(line: string): void;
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

  constructor(d: EditorTurnDeps) {
    this.d = d;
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
