import { isCargoShortWhy } from '../shared/capacity.ts';

/**
 * w10337: requests a computer was refused only for disk space. Each asks that computer for a clean-up pass at once, instead of
 * waiting for its next one, and is said once in the portal's log, "disk refusal (w10337): ...", which is what the count per
 * computer reads. The same refusal comes at every look at the queue, so both are limited.
 */
export const REFUSAL_LOG_MINUTES = 60;
export const ROOM_ASK_MINUTES = 10;
/** How often a computer's hold for started builds is said while it lasts. */
export const HOLD_LOG_MINUTES = 10;

export class DiskRefusals {
  private said = new Map<string, number>();
  private asked = new Map<string, number>();
  private heldSaid = new Map<string, number>();
  private readonly d: { ask(machineId: string, why: string): boolean; log?(line: string): void; now?(): number };

  constructor(d: { ask(machineId: string, why: string): boolean; log?(line: string): void; now?(): number }) {
    this.d = d;
  }

  /** A computer takes no new FFU work because of the builds already started there: "disk hold (w10337): ...", every HOLD_LOG_MINUTES while it lasts. */
  held(machineId: string, why: string): void {
    const now = this.d.now?.() ?? Date.now();
    const id = machineId.toLowerCase();
    const last = this.heldSaid.get(id);
    if (last !== undefined && now - last < HOLD_LOG_MINUTES * 60_000) return;
    this.heldSaid.set(id, now);
    this.d.log?.(`disk hold (w10337): ${id}: ${why}`);
  }

  /** `why` as unfitWhy or cargoShortOf gives it; any other reason is not a disk refusal and does nothing. */
  note(workId: string, machineId: string, why: string): void {
    if (!isCargoShortWhy(why)) return;
    const now = this.d.now?.() ?? Date.now();
    const id = machineId.toLowerCase();
    const old = (at: number | undefined, minutes: number) => at === undefined || now - at >= minutes * 60_000;
    const key = `${workId}@${id}`;
    const say = old(this.said.get(key), REFUSAL_LOG_MINUTES);
    let asked = false;
    if (old(this.asked.get(id), ROOM_ASK_MINUTES)) {
      asked = this.d.ask(id, `${workId} was refused there for disk space`);
      if (asked) this.asked.set(id, now);
    }
    if (!say) return;
    for (const [k, at] of this.said) if (old(at, REFUSAL_LOG_MINUTES)) this.said.delete(k);
    this.said.set(key, now);
    this.d.log?.(`disk refusal (w10337): ${workId} on ${id}: ${why}${asked ? '; asked it for a clean-up pass now' : ''}`);
  }
}
