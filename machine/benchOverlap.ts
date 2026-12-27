// w11514: what ran beside a timed turn, in its own ticket. On biscuit on 2026-12-24 a 62-minute turn (t00000787) had other
// workers' builds beside it from its 15th minute and a CI job from its 45th, and its result said neither. BenchQuiet hands
// each look at a timed turn here (every 5 s, once the turn's clock runs), and this keeps in <root>/daemon/bench.queue/<ticket>/
// overlap.json the builds that ran, the CI jobs that ran, each with its times, and the times nobody looked. The game repo's
// bench_queue.py (overlap_result) prints it in the turn's result, and machine/timedRunner.ts in a timed run's.
//
// It also tells the queue what the turn holds back near its end (bench_queue.py limits --held): the 30-minute limit was only
// enforced while another ticket waited, so a turn that held only paused builds and parked CI jobs had no end.
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';
import { runnerCensus } from './benchRunners.ts';
import type { QuietLook } from './benchQuiet.ts';

/** bench_queue.py OVERLAP_FILE and QUIET_WATCH_FILE: every time in them is in epoch seconds. */
export const OVERLAP_FILE = 'overlap.json';
export const QUIET_WATCH_FILE = 'quiet-watch.json';
export const OVERLAP_WRITE_MS = 30_000;
/** bench_queue.py OVERLAP_GAP_S: longer than this between two looks was not watched. */
export const OVERLAP_GAP_MS = 60_000;
/** Work seen again within this of its last look is the same stretch: a cargo between two compilers shows none. */
const SAME_STRETCH_MS = 30_000;
const HELD_EVERY_MS = 15_000;
const MAX_ITEMS = 200;

export interface OverlapItem {
  kind: 'build' | 'ci';
  who: string;
  what: string;
  from: number;
  to?: number;
  why?: string;
}

export interface OverlapRecord {
  v: 1;
  first: number;
  last: number;
  items: OverlapItem[];
  gaps: { from: number; to: number }[];
  /** Deployed servers that ran beside it (benchQuiet.ts standingServer): named in the result, and no reason to call it not quiet. */
  standing?: string[];
}

export interface BenchOverlapDeps {
  read(ticket: string): OverlapRecord | undefined;
  /** Answers why it was not written. */
  write(ticket: string, r: OverlapRecord): string | void;
  /** Tell the queue what ticket holds back ('' for nothing any more); the script's exit code. */
  held?(ticket: string, text: string): Promise<number>;
  /** The turn is so near its end that the queue must hear what it holds back. */
  nearEnd?(ticket: string): boolean;
  log(line: string): void;
  now(): number;
}

const secs = (ms: number) => Math.round(ms / 1000);
const itemKey = (i: Pick<OverlapItem, 'kind' | 'who' | 'why' | 'what'>) => [i.kind, i.who, i.why ?? '', i.kind === 'ci' ? i.what : ''].join('|');
const runnerName = (root: string) => root.split('/').pop() ?? root;

export class BenchOverlap {
  private readonly d: BenchOverlapDeps;
  private ticket = '';
  private rec: OverlapRecord | undefined;
  private open = new Map<string, OverlapItem>();
  /** Builds seen at one look only: listed from then once the next look sees them too (what is paused within it is not). */
  private once = new Map<string, OverlapItem>();
  private parked = new Set<string>();
  private wroteAt = 0;
  private wroteErr = '';
  private heldAt = 0;
  private heldText = '';
  private heldOff = false;
  private telling: Promise<void> | undefined;

  constructor(d: BenchOverlapDeps) {
    this.d = d;
  }

  look(l: QuietLook): void {
    const now = this.d.now();
    let changed = false;
    if (this.ticket !== l.holder.ticket) {
      this.ticket = l.holder.ticket;
      this.rec = this.d.read(this.ticket);
      this.open = new Map((this.rec?.items ?? []).filter((i) => i.to === undefined).map((i) => [itemKey(i), i]));
      this.once.clear();
      this.parked.clear();
      this.heldAt = 0;
      this.heldText = '';
      this.heldOff = false;
      this.wroteErr = '';
      changed = true;
    }
    const rec = (this.rec ??= { v: 1, first: secs(now), last: secs(now), items: [], gaps: [] });
    if (now - rec.last * 1000 > OVERLAP_GAP_MS) {
      rec.gaps.push({ from: rec.last, to: secs(now) });
      for (const i of this.open.values()) i.to = rec.last;
      this.open.clear();
      this.once.clear();
      changed = true;
    }

    for (const s of l.standing ?? []) {
      if (rec.standing?.includes(s)) continue;
      (rec.standing ??= []).push(s);
      changed = true;
    }

    const workers = runnerCensus(l.procs, l.holder.ownerPid).workers;
    const seen = new Map<string, OverlapItem>();
    for (const r of l.running) {
      const i: OverlapItem = { kind: 'build', who: r.who, what: r.image, from: secs(now), ...(r.why ? { why: r.why } : {}) };
      const same = seen.get(itemKey(i));
      if (same) same.what = join(same.what, i.what);
      else seen.set(itemKey(i), i);
    }
    for (const w of workers) {
      const name = runnerName(w.root);
      if (w.parked) {
        this.parked.add(name);
        continue;
      }
      const i: OverlapItem = { kind: 'ci', who: '', what: `on ${name}`, from: secs(now), ...(this.parked.has(name) ? { why: 'let go by the ci-park hook' } : {}) };
      seen.set(itemKey(i), i);
    }

    for (const [k, i] of this.open) {
      if (seen.has(k)) continue;
      i.to = secs(now);
      this.open.delete(k);
      changed = true;
    }
    for (const [k, i] of seen) {
      const on = this.open.get(k);
      if (on) {
        const what = join(on.what, i.what);
        changed ||= what !== on.what;
        on.what = what;
        continue;
      }
      const last = rec.items.findLast((x) => itemKey(x) === k);
      if (last?.to !== undefined && now - last.to * 1000 <= SAME_STRETCH_MS) {
        delete last.to;
        last.what = join(last.what, i.what);
        this.open.set(k, last);
        changed = true;
        continue;
      }
      const before = this.once.get(k);
      if (i.kind === 'build' && !before) continue;
      if (before) {
        i.from = before.from;
        i.what = join(before.what, i.what);
      }
      if (rec.items.length >= MAX_ITEMS) continue;
      rec.items.push(i);
      this.open.set(k, i);
      changed = true;
      this.d.log(`bench quiet: ${this.ticket}: beside the turn, not held back: ${i.kind === 'ci' ? 'a CI job' : i.what} ${i.kind === 'ci' ? i.what : `of ${i.who}`}${i.why ? ` (${i.why})` : ''} (w11514)`);
    }
    this.once = new Map([...seen].filter(([k, i]) => i.kind === 'build' && !this.open.has(k)));

    rec.last = secs(now);
    if (changed || now - this.wroteAt >= OVERLAP_WRITE_MS) {
      const err = this.d.write(this.ticket, rec);
      if (!err) this.wroteAt = now;
      else if (err !== this.wroteErr) this.d.log(`bench quiet: ${this.ticket}: ${OVERLAP_FILE} not written: ${err}`);
      this.wroteErr = err ?? '';
    }
    this.tell(l.paused, workers.filter((w) => w.parked).map((w) => runnerName(w.root)), now);
  }

  /** The last `held` call, for the tests. */
  told(): Promise<void> {
    return this.telling ?? Promise.resolve();
  }

  private tell(sessions: string[], runners: string[], now: number): void {
    if (!this.d.held || this.heldOff || this.telling || !(this.d.nearEnd?.(this.ticket) ?? true)) return;
    const text = [
      ...(sessions.length ? [`the paused builds of ${sessions.map((s) => `session ${s.slice(0, 8)}`).join(', ')}`] : []),
      ...(runners.length ? [`the CI job${runners.length > 1 ? 's' : ''} parked on ${runners.join(', ')}`] : []),
    ].join(' and ');
    if (text ? text === this.heldText && now - this.heldAt < HELD_EVERY_MS : !this.heldText) return;
    this.heldAt = now;
    this.heldText = text;
    const ticket = this.ticket;
    this.telling = this.d
      .held(ticket, text)
      .then(
        (code) => {
          if (code === 0 || code === 1 || this.ticket !== ticket) return;
          this.heldOff = true;
          this.d.log(`bench quiet: ${ticket}: the queue script did not take what the turn holds back (exit ${code}; one from before w11514 has no "limits"): only another ticket's wait ends this turn`);
        },
        (e) => this.d.log(`bench quiet: ${ticket}: the queue was not told what the turn holds back: ${(e as Error).message}`),
      )
      .finally(() => {
        this.telling = undefined;
      });
  }
}

const join = (a: string, b: string) => [...new Set([...a.split(', '), ...b.split(', ')])].sort().join(', ');

const queueDir = (root: string) => path.join(root, 'daemon', 'bench.queue');

function writeWhole(file: string, v: unknown): string | void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(v));
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    return (e as Error).message;
  }
}

export function readOverlap(root: string, ticket: string): OverlapRecord | undefined {
  if (!/^t\d{8}$/.test(ticket)) return undefined;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(queueDir(root), ticket, OVERLAP_FILE), 'utf8')) as Partial<OverlapRecord>;
    if (typeof r.first !== 'number' || typeof r.last !== 'number') return undefined;
    const items = (Array.isArray(r.items) ? r.items : []).filter((i) => i && typeof i.from === 'number' && typeof i.what === 'string');
    const standing = (Array.isArray(r.standing) ? r.standing : []).filter((s) => typeof s === 'string');
    return { v: 1, first: r.first, last: r.last, items, gaps: Array.isArray(r.gaps) ? r.gaps : [], ...(standing.length ? { standing } : {}) };
  } catch {
    return undefined;
  }
}

/** Only into a ticket folder that exists and is no link: a ticket let go in the meantime is not made again. */
export function writeOverlap(root: string, ticket: string, r: OverlapRecord): string | void {
  if (!/^t\d{8}$/.test(ticket)) return `not a ticket name: ${ticket}`;
  const dir = path.join(queueDir(root), ticket);
  try {
    if (isLink(dir) || !fs.statSync(dir).isDirectory()) return `${dir} is not a ticket folder`;
  } catch (e) {
    return (e as Error).message;
  }
  return writeWhole(path.join(dir, OVERLAP_FILE), r);
}

/** "A daemon looks at this queue's turns": a new turn waits for its first look before it says "time now". */
export async function writeQuietWatch(root: string, now: number): Promise<string | void> {
  const dir = queueDir(root);
  const file = path.join(dir, QUIET_WATCH_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // off the loop (w10397): every OVERLAP_WRITE_MS on every machine. isLink's two questions, asked async.
    if (!(await fs.promises.lstat(dir).catch(() => undefined))?.isDirectory()) return;
    const [real, parent] = await Promise.all([fs.promises.realpath(dir), fs.promises.realpath(path.dirname(dir))]);
    if (real.toLowerCase() !== path.join(parent, path.basename(dir)).toLowerCase()) return;
    await fs.promises.writeFile(tmp, JSON.stringify({ ts: secs(now) }));
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    return (e as Error).message;
  }
}

const hms = (s: number) => `${new Date(s * 1000).toISOString().slice(11, 19)}Z`;

/** The turn's result in a timed run's own record, worded as bench_queue.py overlap_result does. */
export function overlapLines(r: OverlapRecord | undefined, now: number): string[] {
  if (!r) return ['NOT RECORDED whether other work ran beside this turn: do not call its numbers quiet (w11514)'];
  const gaps = [...r.gaps, ...(now - r.last * 1000 > OVERLAP_GAP_MS ? [{ from: r.last, to: secs(now) }] : [])];
  const unseen = gaps.length ? [`NOT WATCHED ${gaps.map((g) => `${hms(g.from)} to ${hms(g.to)}`).join(', ')}, so work there is not listed (w11514)`] : [];
  const standing = r.standing?.length ? [`standing server beside it, as beside every turn here: ${r.standing.join(', ')} (w11514)`] : [];
  if (!r.items.length) return [...(unseen.length ? unseen : [`quiet to its end: no other worker's build and no CI job ran beside this turn (watched ${hms(r.first)} to ${hms(r.last)}, w11514)`]), ...standing];
  return [
    ...r.items.map(
      (i) => `NOT QUIET: ${i.kind === 'ci' ? 'CI job' : 'build'} ${i.what}${i.who ? ` of ${i.who}` : ''} ${hms(i.from)} to ${i.to === undefined ? 'the end' : hms(i.to)}${i.why ? ` (${i.why})` : ''} (w11514)`,
    ),
    ...unseen,
    ...standing,
  ];
}
