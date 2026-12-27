/** w11640: `machine_cleanup` with `ffu_slots`: what the portal and a daemon say to each other about it, and its texts. */

export interface FfuSlotClearRow {
  slot: string;
  path: string;
  /** `empty`: the slot has no target folder. */
  outcome: 'removed' | 'would-remove' | 'kept' | 'empty';
  bytes?: number;
  why?: string;
}

export interface FfuSlotClearResult {
  at: string;
  dryRun?: boolean;
  by: string;
  rows: FfuSlotClearRow[];
}

/** The parameter as both machine_cleanup tools describe it. */
export const FFU_SLOTS_PARAM =
  'Released FFU slots, e.g. ["slot1"]: remove only their whole target folders, no pass; works on a list-only computer too. A slot held or in use stays, with why; an unknown name refuses the call.';

/**
 * The `ffu_slots` a caller gave, each once, or undefined when it gave none (a whole pass). Names only: anything that is not
 * `slot<N>`, a path above all, refuses the call, and so does an empty list, which must never become a whole pass.
 */
export function ffuSlotsAsked(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.length) throw new Error('ffu_slots must name at least one ffu slot, e.g. ["slot1","slot2"]; leave it out for a whole clean-up pass. Nothing was removed.');
  const bad = v.filter((x) => typeof x !== 'string' || !/^slot[1-9]\d{0,3}$/.test(x));
  if (bad.length) throw new Error(`ffu_slots takes slot names only ("slot1"), never a path: ${bad.map((x) => JSON.stringify(x)).join(', ')} refused. Nothing was removed.`);
  return [...new Set(v as string[])];
}

const gb = (n: number) => `${(n / 2 ** 30).toFixed(n < 2 ** 30 ? 2 : 1)} GB`;

export function describeFfuSlotClear(r: FfuSlotClearResult): string {
  const did = r.rows.filter((x) => x.outcome === (r.dryRun ? 'would-remove' : 'removed'));
  const line = (x: FfuSlotClearRow) => {
    if (x.outcome === 'removed') return `- ${x.slot}: removed ${x.path}  ${gb(x.bytes ?? 0)}`;
    if (x.outcome === 'would-remove') return `- ${x.slot}: would remove ${x.path}  ${gb(x.bytes ?? 0)}`;
    return `- ${x.slot}: ${x.outcome === 'empty' ? 'nothing to remove' : 'kept'}${x.why ? `: ${x.why}` : ''}`;
  };
  return [
    `ffu slots' build output only${r.dryRun ? ' (dry run, nothing removed)' : ''}: ${r.dryRun ? 'would remove' : 'removed'} ${did.length} of ${r.rows.length} target folder(s), ${gb(did.reduce((n, x) => n + (x.bytes ?? 0), 0))}.`,
    ...r.rows.map(line),
  ].join('\n');
}
