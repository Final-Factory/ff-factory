// Replays the grouping of small requests (w11771, server/requestGroups.ts) over a repository's past work, and prints what it
// would have grouped: node scripts/replayRequestGroups.ts <items.json> [--from ISO] [--to ISO] [--wait hours] [--strong] [--sample n]
//
// items.json is a list of { id, title, brief, at, files?, ...any WorkItem field }: a ledger's own requests (with `priority`,
// `requesters`, `blocked`, ... as filed), or its merged pull requests standing in for them. `at` is when it was filed. With
// `files` (what each one's pull request changed) it also says how many groups were about the same files.
import fs from 'node:fs';
import type { WorkItem } from '../shared/types.ts';
import { AreaIndex, GROUP_CORPUS_MS, groupExcluded, planGroups } from '../server/requestGroups.ts';

type Item = Partial<WorkItem> & { id: string; title: string; brief: string; at: string; files?: string[] };
const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const items = (JSON.parse(fs.readFileSync(args[0], 'utf8')) as Item[]).sort((a, b) => a.at.localeCompare(b.at));
const wait = Number(opt('--wait') ?? 12) * 3_600_000;
const strong = args.includes('--strong');
const from = Date.parse(opt('--from') ?? items[0].at);
const to = Date.parse(opt('--to') ?? items.at(-1)!.at);
const who = { userId: 'replay', displayName: 'replay' };
const files = new Map(items.map((i) => [i.id, i.files]));
const work = items.map(({ at, files: _files, ...i }) => ({
  status: 'queued', priority: 'normal', keys: [], requestedBy: who, requesters: [who], createdAt: at, updatedAt: at, sessionIds: [], overlaps: [], asks: 0, log: [], ...i,
}) as unknown as WorkItem);

const why = new Map<string, number>();
let seen = 0;
let grouped = 0;
const groups: { members: WorkItem[]; why: string }[] = [];
for (let t = from; t < to; t += wait) {
  const now = work.filter((w) => Date.parse(w.createdAt) >= t && Date.parse(w.createdAt) < Math.min(t + wait, to));
  seen += now.length;
  const free = now.filter((w) => {
    const no = groupExcluded(w)?.replace(/".*?"|\d+/g, '…');
    if (no) why.set(no, (why.get(no) ?? 0) + 1);
    return !no;
  });
  const corpus = work.filter((w) => Date.parse(w.createdAt) >= t - GROUP_CORPUS_MS && Date.parse(w.createdAt) < t + wait);
  for (const g of planGroups(free, new AreaIndex(corpus), strong)) {
    groups.push(g);
    grouped += g.members.length;
  }
}
const saved = grouped - groups.length;
console.log(`${seen} requests, each waiting up to ${wait / 3_600_000} h${strong ? ', a shared file and word only (auto)' : ''}: ${groups.length} groups of ${grouped} requests, ${saved} pull requests fewer (${((saved / Math.max(1, seen)) * 100).toFixed(1)}%)`);
console.log(`not grouped by rule: ${[...why].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${n} ${k}`).join('; ')}`);

const HUB = 0.03;
const uses = new Map<string, number>();
for (const f of files.values()) for (const x of new Set(f ?? [])) uses.set(x, (uses.get(x) ?? 0) + 1);
const own = (id: string) => (files.get(id) ?? []).filter((f) => uses.get(f)! <= Math.max(2, HUB * items.length));
const dir = (f: string) => f.split('/').slice(0, 2).join('/');
const near = (a: string, b: string, of: (f: string) => string) => own(a).some((x) => own(b).some((y) => of(x) === of(y)));
const all = (g: { members: WorkItem[] }, of: (f: string) => string) => g.members.every((m) => g.members.some((o) => o !== m && near(m.id, o.id, of)));
if (items.some((i) => i.files)) console.log(`same files (every member shares one with another): ${groups.filter((g) => all(g, (f) => f)).length} of ${groups.length}; same crate or folder: ${groups.filter((g) => all(g, dir)).length} of ${groups.length}`);

const n = Number(opt('--sample') ?? 0);
for (let i = 0; i < Math.min(n, groups.length); i++) {
  const g = groups[Math.floor((i * groups.length) / Math.min(n, groups.length))];
  console.log(`\n[${i + 1}] ${g.why.slice(0, 160)}`);
  for (const m of g.members) console.log(`  ${m.id} ${m.title.slice(0, 120)} | ${own(m.id).slice(0, 4).join(', ').slice(0, 200)}`);
}
