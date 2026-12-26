/**
 * w11543: deals the unit-test files out to CI's shards by how long each takes. `node --test-shard` deals them out in turn,
 * whatever they cost: on 2026-12-26 (run 51883625217, six shards) one shard got 708 s of files and another 1097 s, and a
 * shard on a slow runner crossed its 10-minute watchdog with no test failing.
 *
 *   node scripts/test-shards.ts --shard 2/6 <files>          prints shard 2's files, one a line
 *   node scripts/test-shards.ts --ran <n> <dir> <files>      after the n shards: every file ran in one of them, or exit 1
 *   node scripts/test-shards.ts --record <dir>... -- <files> writes .github/unit-test-times.json from runs' file times
 *
 * <dir> holds a run's `unit-times-<shard>` artifacts (scripts/test-file-times.ts writes them; docs/ci.md says how to get
 * them). Each shard works out the whole deal by itself from the same commit, so the shards agree without talking to each
 * other. A file with no recorded time (a new one) counts as an ordinary short file: it always runs, in exactly one shard.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RunTimes } from './test-file-times.ts';

export interface Recorded {
  /** Seconds a file not listed here takes. */
  other: number;
  /** Seconds, for each file of SLOW_S or more. */
  files: Record<string, number>;
}

export const TIMES_FILE = path.join(import.meta.dirname, '..', '.github', 'unit-test-times.json');
/** Files from this many seconds up are recorded by name; the hundreds of shorter ones by their average. */
export const SLOW_S = 5;
/** `node --test` runs one file fewer at once than the machine has CPUs: 3 on GitHub's 4-CPU runners. */
export const AT_ONCE = 3;
/** The heaviest shard over the average past which the recorded times are called out of date. A slow runner alone adds about 20%. */
export const UNEVEN = 1.35;

/** When a shard's last file ends: node starts the files in path order, each as soon as one of its places is free. */
export function endsAt(files: string[], cost: (f: string) => number, atOnce = AT_ONCE): number {
  const busy = Array<number>(atOnce).fill(0);
  for (const f of [...files].sort()) busy[busy.indexOf(Math.min(...busy))] += cost(f);
  return Math.max(...busy);
}

/** Every file in exactly one of `n` shards: the longest first, each to the shard that would then end soonest. */
export function deal(files: string[], n: number, times: Recorded): string[][] {
  const cost = (f: string) => times.files[f] ?? times.other;
  const shards = Array.from({ length: n }, () => ({ files: [] as string[], sum: 0 }));
  const order = [...new Set(files)].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1));
  for (const f of order) {
    let best = shards[0];
    let bestEnd = Infinity;
    for (const s of shards) {
      // Not before the shard's files would end if they packed perfectly: early on a long file alone hides the others.
      const end = Math.max(endsAt([...s.files, f], cost), (s.sum + cost(f)) / AT_ONCE);
      if (end < bestEnd || (end === bestEnd && s.sum < best.sum)) [best, bestEnd] = [s, end];
    }
    best.files.push(f);
    best.sum += cost(f);
  }
  return shards.map((s) => s.files.sort());
}

/** A run's shards, by number: what each wrote. A shard that was ended before its reporter wrote is absent. */
export function readRun(dir: string): Map<number, RunTimes> {
  const out = new Map<number, RunTimes>();
  for (const d of fs.readdirSync(dir)) {
    const shard = /^unit-times-(\d+)$/.exec(d);
    const file = path.join(dir, d, 'file-times.json');
    if (shard && fs.existsSync(file)) out.set(Number(shard[1]), JSON.parse(fs.readFileSync(file, 'utf8')) as RunTimes);
  }
  return out;
}

/** The files a shard ran. One imported by another test file has a row for its tests but no process, so no end. */
const ranIn = (r: RunTimes) => r.files.filter((f) => f.endMs !== undefined);

/** After the shards: the report, the files none of them ran, and whether the recorded times no longer give an even deal. */
export function ran(run: Map<number, RunTimes>, n: number, files: string[]): { text: string; missed: string[]; uneven: boolean } {
  const lines: string[] = [];
  const work: number[] = [];
  const seen = new Set<string>();
  for (let i = 1; i <= n; i++) {
    const r = run.get(i);
    if (!r) {
      lines.push(`shard ${i}: no file times (its test run did not finish; its own job says why)`);
      continue;
    }
    const rows = ranIn(r);
    for (const f of rows) seen.add(f.file);
    work.push(rows.reduce((s, f) => s + f.wallMs, 0) / 1000);
    lines.push(`shard ${i}: ${rows.length} files, ${work.at(-1)!.toFixed(0)} s of them, run ${(r.endMs / 1000).toFixed(0)} s`);
  }
  // A shard that did not finish is red already, and what it ran is unknown.
  const whole = work.length === n;
  const missed = whole ? files.filter((f) => !seen.has(f)) : [];
  const uneven = whole && Math.max(...work) > (UNEVEN * work.reduce((a, b) => a + b, 0)) / n;
  return { text: lines.join('\n'), missed, uneven };
}

/** The times to record: each file's median over the runs, for the files still there. */
export function record(runs: Map<number, RunTimes>[], files: string[]): Recorded {
  const all = new Map<string, number[]>();
  for (const run of runs) for (const r of run.values()) for (const f of ranIn(r)) all.set(f.file, [...(all.get(f.file) ?? []), f.wallMs / 1000]);
  const out: Recorded = { other: 1, files: {} };
  const short: number[] = [];
  for (const f of [...files].sort()) {
    const s = all.get(f)?.sort((a, b) => a - b);
    if (!s) continue;
    const mid = (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2;
    if (mid >= SLOW_S) out.files[f] = Math.round(mid);
    else short.push(mid);
  }
  if (short.length) out.other = Number((short.reduce((a, b) => a + b, 0) / short.length).toFixed(1));
  return out;
}

const USAGE = 'usage: node scripts/test-shards.ts --shard <i>/<n> <files> | --ran <n> <dir> <files> | --record <dir>... -- <files>';

function main([mode, ...args]: string[]): number {
  const usage = () => (console.error(USAGE), 2);
  if (mode === '--shard') {
    const m = /^(\d+)\/(\d+)$/.exec(args[0] ?? '');
    const files = args.slice(1);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2]) || !files.length) return usage();
    const mine = deal(files, Number(m[2]), JSON.parse(fs.readFileSync(TIMES_FILE, 'utf8')) as Recorded)[Number(m[1]) - 1];
    // `node --test` with no file named would go looking for tests by itself.
    if (!mine.length) return console.error(`shard ${args[0]} has no file`), 1;
    console.log(mine.join('\n'));
    return 0;
  }
  if (mode === '--ran') {
    const [n, dir, ...files] = args;
    if (!Number(n) || !dir || !files.length) return usage();
    const { text, missed, uneven } = ran(readRun(dir), Number(n), files);
    console.log(text);
    for (const f of missed) console.log(`::error file=${f}::no unit-test shard ran this file (w11543)`);
    if (uneven) console.log('::warning file=.github/unit-test-times.json::the unit-test shards are uneven: record the file times again (docs/ci.md, "The unit-test shards")');
    return missed.length ? 1 : 0;
  }
  if (mode === '--record') {
    const at = args.indexOf('--');
    if (at < 1 || !args[at + 1]) return usage();
    const rec = record(args.slice(0, at).map(readRun), args.slice(at + 1));
    if (!Object.keys(rec.files).length) return console.error('no file times found'), 1;
    fs.writeFileSync(TIMES_FILE, `${JSON.stringify(rec, null, 1)}\n`);
    console.log(`${path.relative(process.cwd(), TIMES_FILE)}: ${Object.keys(rec.files).length} files of ${SLOW_S} s or more; the others ${rec.other} s each`);
    return 0;
  }
  return usage();
}

if (path.resolve(process.argv[1] ?? '') === import.meta.filename) process.exitCode = main(process.argv.slice(2));
