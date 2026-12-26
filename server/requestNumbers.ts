/**
 * w11590: request numbers that no two portals share. Each project with a portal of its own (a cell) has a block of numbers,
 * kept in its record in the hub's projects.json and sent to it with its settings (PUT /internal/project); the main portal
 * takes every other number. Requests filed before a project had its block keep their numbers, so an old number can still be
 * in two ledgers: `both` says which of Final Factory's those are.
 */
import { HUB_PROJECT } from './auth.ts';

/** How many numbers a project gets. The first block starts here too, so its ids have six digits: w100000. */
export const BLOCK = 100_000;

/** Numbers handed out by two portals: over `above`, up to `upTo`. */
export interface SharedNumbers {
  above: number;
  upTo: number;
}
/** A project's own numbers, `from` to `to`, both included. */
export interface RequestNumbers {
  from: number;
  to: number;
  both?: SharedNumbers;
}
/** As the hub's registry keeps it. */
export interface ProjectNumbers extends RequestNumbers {
  /** The highest number the project had used outside its block when it took it. Absent: it has not said that it took it. */
  usedBefore?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export const numberOfId = (id: string): number | undefined => {
  const m = /^w(\d{1,9})$/i.exec(id.trim());
  return m ? Number(m[1]) : undefined;
};
export const inNumbers = (r: Pick<RequestNumbers, 'from' | 'to'>, n: number) => n >= r.from && n <= r.to;
export const numbersText = (r: Pick<RequestNumbers, 'from' | 'to'>) => `w${r.from} to w${r.to}`;

/** Why a block is refused, or undefined when it is good. */
export function numbersProblem(v: unknown): string | undefined {
  if (!isObj(v) || !whole(v.from) || !whole(v.to) || v.from < 1 || v.to <= v.from) return 'requestNumbers is { from, to }, whole numbers, from below to';
  if (v.usedBefore !== undefined && !whole(v.usedBefore)) return 'requestNumbers.usedBefore is a whole number';
  if (v.both !== undefined && (!isObj(v.both) || !whole(v.both.above) || !whole(v.both.upTo))) return 'requestNumbers.both is { above, upTo }, whole numbers';
  return undefined;
}

/** The blocks of the registry's records, the archived and the unreadable projects' included: none is given out twice. */
export function blocksOf(records: readonly unknown[]): ProjectNumbers[] {
  return records.flatMap((r) => (isObj(r) && !numbersProblem(r.requestNumbers) ? [r.requestNumbers as ProjectNumbers] : []));
}

/** A free block: over every number the main portal has used (`hubSeq`), and clear of the other projects' blocks. */
export function freeBlock(records: readonly unknown[], hubSeq: number): RequestNumbers {
  const taken = blocksOf(records);
  let from = (Math.floor(hubSeq / BLOCK) + 1) * BLOCK;
  while (taken.some((t) => t.from < from + BLOCK && t.to >= from)) from += BLOCK;
  return { from, to: from + BLOCK - 1 };
}

/** What a portal hands numbers out by: a project's own block, or (the main portal) the blocks it must leave alone. */
export type NumberRule = { own: RequestNumbers } | { taken: () => readonly RequestNumbers[] };

/** The number after `seq`. A project whose block is used up gets no more: another number could be another portal's. */
export function numberAfter(seq: number, rule: NumberRule | undefined): number {
  let n = seq + 1;
  if (!rule) return n;
  if ('own' in rule) {
    if (inNumbers(rule.own, n)) return n;
    throw new Error(`this portal has used up its request numbers (${numbersText(rule.own)}); the main portal's admin gives it a new block (requestNumbers in projects.json, docs/multi-project.md section 3.5)`);
  }
  const taken = rule.taken();
  for (let hit = taken.find((r) => inNumbers(r, n)); hit; hit = taken.find((r) => inNumbers(r, n))) n = hit.to + 1;
  return n;
}

/** Where a project's counter goes on when `own` is its block: where it is when that is inside, else after the last number it used there. */
export function seqInBlock(seq: number, own: RequestNumbers, ids: Iterable<string>): number {
  let last = seq >= own.from - 1 && seq <= own.to ? seq : own.from - 1;
  for (const id of ids) {
    const n = numberOfId(id);
    if (n !== undefined && n > last && n <= own.to) last = n;
  }
  return last;
}

/** The highest number used below a block. */
export function usedBelow(own: RequestNumbers, ids: Iterable<string>): number {
  let top = 0;
  for (const id of ids) {
    const n = numberOfId(id);
    if (n !== undefined && n < own.from && n > top) top = n;
  }
  return top;
}

const MAIN = 'the main portal';
const FINAL_FACTORY = "Final Factory's own portal";

/**
 * Whose number `id` is when it is not this portal's to hand out, as a sentence; undefined when it is this portal's, or not
 * known. A project other than Final Factory is told by its numbers only: who may not enter it is not told its name (docs §3.2).
 */
export function whoseNumber(id: string, here: { own?: RequestNumbers; projects?: readonly { id: string; numbers: RequestNumbers }[] }): string | undefined {
  const n = numberOfId(id);
  if (n === undefined) return undefined;
  const wid = `w${n}`;
  if (here.own) {
    if (inNumbers(here.own, n)) return undefined;
    return `${wid} is not one of this portal's own numbers (${numbersText(here.own)}): ${n < BLOCK ? `${MAIN} hands out that number now, so look there (or it is an old request of this portal, from before it had numbers of its own)` : `it belongs to ${MAIN} or to another project's portal`}`;
  }
  const p = here.projects?.find((x) => inNumbers(x.numbers, n));
  return p && `${wid} belongs to ${p.id === HUB_PROJECT ? FINAL_FACTORY : "another project's own portal"} (its numbers are ${numbersText(p.numbers)}), not to ${MAIN}`;
}

/** For a request this ledger has: a warning when the other portal may have used its number too. */
export function usedTwice(id: string, both: SharedNumbers | undefined, cell: boolean): string | undefined {
  const n = numberOfId(id);
  if (n === undefined || !both || n <= both.above || n > both.upTo) return undefined;
  return `This is w${n} of ${cell ? FINAL_FACTORY : MAIN}. ${cell ? 'The main portal' : "Final Factory's own portal"} may have a different request with the same number (both used w${both.above + 1} to w${both.upTo}, w11590): check the title before you act on it.`;
}
