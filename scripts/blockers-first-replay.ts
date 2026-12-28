// Blockers first on a recorded queue (w11770, docs/orchestrators.md "Blockers first"): replays the requests of one repo
// through a fixed number of worker places with the raise off, on, and on with frantic passed down as urgent, and prints what
// starts earlier, what later, and by how much. A diagnostic run by hand, read-only, not a test.
//
//   node scripts/blockers-first-replay.ts --ledger <data/work.json> [--repo Final-Factory/ffu] [--days 14] [--until <ISO>]
//        [--places <n>] [--rows 15]
//   node scripts/blockers-first-replay.ts --pulls <file, a JSON line per pull request: n, c(reated), m(erged)> --stress 20
//
// --ledger reads what the ledger keeps of each request: when it was filed, first worked on and closed, its priority with the
// changes its log still shows, and what it waited on (waitedOn, its gates, the gates at its close, its pair runs and legs).
// --pulls has no priorities and no waits: arrivals and durations are the pull requests', the priorities are a made-up mix
// (seeded), and one frantic request waits on --stress others. It shows how frantic behaves, not what the real queue did.
//
// The model: a request needs what it waited on closed first, then one place for as long as it took, first start to close.
// Places: --places, else the median number at work at once. Computers, holds and pauses are not modelled.
import fs from 'node:fs';
import { effectivePriority } from '../shared/effectivePriority.ts';
import { blockerRaises } from '../server/blockerRaises.ts';
import { priorityRank, WORK_OPEN, type WorkBlocker, type WorkItem, type WorkPriority } from '../shared/types.ts';
import { datedLog } from '../server/workTiming.ts';

export interface Job {
  id: string;
  ready: number;
  took: number;
  /** Its priority from each time on, earliest first. */
  priority: { t: number; p: WorkPriority }[];
  waitsOn: string[];
}
type Mode = 'off' | 'on' | 'capped';

const HOUR = 3_600_000;
const priorityAt = (j: Job, t: number) => j.priority.reduce((p, c) => (c.t <= t ? c.p : p), j.priority[0]!.p);
const quantile = (xs: number[], q: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]! : 0);
const hours = (ms: number) => `${(ms / HOUR).toFixed(2)} h`;

/** When each job starts with `places` places. Jobs in a loop of waits, or behind one, never start and are left out. */
export function replay(jobs: readonly Job[], places: number, mode: Mode): Map<string, number> {
  const known = new Set(jobs.map((j) => j.id));
  const starts = new Map<string, number>();
  const ended = new Set<string>();
  const waiting = new Set<Job>();
  let running: { job: Job; end: number }[] = [];
  const arrivals = [...jobs].sort((a, b) => a.ready - b.ready || a.id.localeCompare(b.id));
  let next = 0;
  let now = arrivals[0]?.ready ?? 0;
  for (;;) {
    while (next < arrivals.length && arrivals[next]!.ready <= now) waiting.add(arrivals[next++]!);
    for (const r of running) if (r.end <= now) ended.add(r.job.id);
    running = running.filter((r) => r.end > now);
    if (running.length < places && waiting.size) {
      const items = new Map<string, WorkItem>();
      for (const j of [...waiting, ...running.map((r) => r.job)]) {
        const own = priorityAt(j, now);
        const gates = j.waitsOn.filter((b) => known.has(b) && !ended.has(b)).map((ref) => ({ kind: 'request', ref }) as WorkBlocker);
        const item = { id: j.id, priority: mode === 'capped' && own === 'frantic' ? 'urgent' : own, status: 'queued', createdAt: new Date(j.ready).toISOString(), blocked: gates[0], alsoBlocked: gates.slice(1) };
        items.set(j.id, item as WorkItem);
      }
      const raises = mode === 'off' ? undefined : blockerRaises(items.values(), (id) => items.get(id));
      const rank = (j: Job) => Math.max(priorityRank(priorityAt(j, now)), priorityRank(effectivePriority({ priority: items.get(j.id)!.priority, raised: raises?.get(j.id) })));
      const free = [...waiting].filter((j) => !items.get(j.id)!.blocked).map((job) => ({ job, rank: rank(job) }));
      free.sort((a, b) => b.rank - a.rank || a.job.ready - b.job.ready || a.job.id.localeCompare(b.job.id));
      for (const { job } of free.slice(0, places - running.length)) {
        waiting.delete(job);
        starts.set(job.id, now);
        running.push({ job, end: now + Math.max(1, job.took) });
      }
    }
    const then = Math.min(arrivals[next]?.ready ?? Infinity, ...running.map((r) => r.end));
    if (then === Infinity) return starts;
    now = then;
  }
}

/** The requests of a saved ledger that were worked on in the window. */
export function jobsOf(work: readonly WorkItem[], repo: string, from: number, to: number): { jobs: Job[]; noStart: number } {
  const jobs: Job[] = [];
  let noStart = 0;
  const children = new Map<string, string[]>();
  for (const w of work) for (const p of [w.pair?.for, w.timedLeg?.for]) if (p) children.set(p.toLowerCase(), [...(children.get(p.toLowerCase()) ?? []), w.id]);
  for (const w of work) {
    if (w.repo?.toLowerCase() !== repo.toLowerCase() || w.mergedInto) continue;
    const filed = Date.parse(w.createdAt);
    const over = WORK_OPEN.includes(w.status) || w.status === 'stalled' ? to : Date.parse(w.finalOutcome?.at ?? w.updatedAt);
    if (over < from || filed > to) continue;
    const links = Object.values(w.links ?? {}).map((l) => Date.parse(l.at)).filter(Number.isFinite);
    const log = datedLog(w.log ?? [], w.createdAt, links);
    const started = Math.min(...links, ...log.filter((l) => /started worker|sent to worker|resumed worker/i.test(l.text)).map((l) => l.t));
    if (!Number.isFinite(started) || over < started) {
      noStart++;
      continue;
    }
    const changes = log.flatMap((l) => {
      const m = /priority (low|normal|high|urgent|frantic) → (low|normal|high|urgent|frantic)/.exec(l.text);
      return m ? [{ t: l.t, was: m[1] as WorkPriority, p: m[2] as WorkPriority }] : [];
    });
    const gates = [w.blocked, ...(w.alsoBlocked ?? []), ...(w.gatesAtClose ?? [])].flatMap((g) => (g?.kind === 'request' && g.ref ? [g.ref] : []));
    const waitsOn = [...new Set([...(w.waitedOn ?? []), ...gates, ...(children.get(w.id.toLowerCase()) ?? [])].map((x) => x.toLowerCase()))];
    jobs.push({
      id: w.id.toLowerCase(),
      ready: filed,
      took: Math.min(over, to) - started,
      priority: [{ t: filed, p: changes[0]?.was ?? w.priority }, ...changes.map(({ t, p }) => ({ t, p }))],
      waitsOn: waitsOn.filter((x) => x !== w.id.toLowerCase()),
    });
  }
  return { jobs, noStart };
}

/** Pull requests as jobs with made-up priorities; the one in the middle is frantic and waits on the `n` after it. */
function stressJobs(pulls: readonly { n: number; c: string; m: string }[], from: number, to: number, n: number): Job[] {
  let seed = 11770;
  const mix = (): WorkPriority => {
    seed = (seed * 48271) % 2147483647;
    const x = seed / 2147483647;
    return x < 0.15 ? 'low' : x < 0.65 ? 'normal' : x < 0.9 ? 'high' : 'urgent';
  };
  const jobs = pulls
    .map((p) => ({ id: `pr${p.n}`, ready: Date.parse(p.c), took: Math.min(Date.parse(p.m) - Date.parse(p.c), 12 * HOUR) }))
    .filter((j) => j.ready >= from && j.ready < to)
    .sort((a, b) => a.ready - b.ready)
    .map((j): Job => ({ ...j, priority: [{ t: j.ready, p: mix() }], waitsOn: [] }));
  const mid = Math.floor(jobs.length / 2);
  const frantic = jobs[mid];
  if (frantic) {
    frantic.priority = [{ t: frantic.ready, p: 'frantic' }];
    frantic.waitsOn = jobs.slice(mid + 1, mid + 1 + n).map((j) => j.id);
  }
  return jobs;
}

function report(jobs: Job[], places: number, rows: number) {
  const off = replay(jobs, places, 'off');
  const by = new Map(jobs.map((j) => [j.id, j]));
  const blockers = new Set(jobs.flatMap((j) => j.waitsOn).filter((id) => by.has(id)));
  console.log(`${jobs.length} requests, ${blockers.size} of them waited on by another, ${places} places; ${jobs.length - off.size} in or behind a loop of waits, left out`);
  for (const mode of ['on', 'capped'] as const) {
    const run = replay(jobs, places, mode);
    const moved = [...off].map(([id, t]) => ({ id, by: run.get(id)! - t }));
    const early = moved.filter((x) => x.by < 0).sort((a, b) => a.by - b.by);
    const late = moved.filter((x) => x.by > 0).sort((a, b) => b.by - a.by);
    console.log(`\nraise ${mode === 'on' ? 'on' : 'on, frantic passed down as urgent'}: ${early.length} start earlier, ${late.length} later`);
    for (const [name, blocker] of [['waited on', true], ['all others', false]] as const) {
      const waits = (m: Map<string, number>) => [...m].filter(([id]) => blockers.has(id) === blocker).map(([id, t]) => t - by.get(id)!.ready);
      const [a, b] = [waits(off), waits(run)];
      console.log(`  ${name}, filed to start: ${[['median', 0.5], ['p90', 0.9], ['worst', 1]].map(([k, q]) => `${k} ${hours(quantile(a, q as number))} -> ${hours(quantile(b, q as number))}`).join(', ')}`);
    }
    const lateBy = late.map((x) => x.by);
    console.log(`  the later ones, later by: median ${hours(quantile(lateBy, 0.5))}, p90 ${hours(quantile(lateBy, 0.9))}, worst ${hours(quantile(lateBy, 1))}`);
    for (const [name, xs] of [['earlier', early], ['later', late]] as const) {
      for (const x of xs.slice(0, rows)) console.log(`    ${x.id} (${priorityAt(by.get(x.id)!, off.get(x.id)!)}) ${hours(Math.abs(x.by))} ${name}`);
    }
  }
}

if (import.meta.main) {
  const arg = (k: string) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const to = arg('--until') ? Date.parse(arg('--until')!) : Date.now();
  const from = to - Number(arg('--days') ?? 14) * 24 * HOUR;
  const [ledger, pulls] = [arg('--ledger'), arg('--pulls')];
  let jobs: Job[];
  if (ledger) {
    const raw = JSON.parse(fs.readFileSync(ledger, 'utf8')) as WorkItem[] | { items: WorkItem[] };
    const got = jobsOf(Array.isArray(raw) ? raw : raw.items, arg('--repo') ?? 'Final-Factory/ffu', from, to);
    jobs = got.jobs;
    console.log(`${got.noStart} requests left out: the ledger shows no start`);
  } else if (pulls) {
    jobs = stressJobs(fs.readFileSync(pulls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), from, to, Number(arg('--stress') ?? 20));
  } else {
    console.error('usage: --ledger <work.json> or --pulls <file> [--stress n]; see the head of this file');
    process.exit(2);
  }
  const atWork = jobs.map((j) => jobs.filter((k) => k.ready <= j.ready && k.ready + k.took > j.ready).length);
  report(jobs, Number(arg('--places') ?? Math.max(1, quantile(atWork, 0.5))), Number(arg('--rows') ?? 15));
}
