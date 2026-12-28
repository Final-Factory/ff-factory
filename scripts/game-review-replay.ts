/**
 * w11793: what the game review would have held or refused, over past pull requests and requests. Reads files only.
 *
 *   gh pr list -R Final-Factory/FinalFactory --state all --search 'created:>=2026-12-21' --limit 300 \
 *     --json number,title,state,body,files,headRefName > prs.json
 *   node scripts/game-review-replay.ts --prs prs.json [--work work.json --days 7] [--all]
 *
 * `--work` is a ledger file (data/work.json) and needs the portal's own computer. Without it a pull request's title stands
 * for its request's: often the finding in place of the ask, so read those kinds as an estimate.
 */
import { readFileSync } from 'node:fs';
import { changeOf, gameFiles, reviewOf, reviewOfWork } from '../server/gameReview.ts';
import type { WorkItem } from '../shared/types.ts';

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const REPO = opt('--repo') ?? 'Final-Factory/FinalFactory';
const FIXES = ['crash', 'hang', 'stall', 'desync', 'trunk'];
const rule = reviewOf(REPO, { [REPO]: { mode: 'on' } })!;
const count = (xs: string[]) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');

const prs = opt('--prs');
if (prs) {
  const rows = (JSON.parse(readFileSync(prs, 'utf8')) as { number: number; title: string; files: { path: string }[] }[]).map((p) => {
    const c = changeOf({ title: p.title });
    const game = gameFiles(p.files.map((f) => f.path), rule);
    const held = !rule.exempt(c.kind);
    return { p, c, game, held, refused: !held && game.length > 0 && !FIXES.includes(c.kind) };
  });
  console.log(`${rows.length} pull requests of ${REPO}; kinds: ${count(rows.map((r) => r.c.kind))}`);
  console.log(`change the game: ${rows.filter((r) => r.game.length).length}; held at filing: ${rows.filter((r) => r.held).length}; started, then refused at the merge: ${rows.filter((r) => r.refused).length}`);
  console.log(`held at filing though they change no game file (a wrong hold): ${rows.filter((r) => r.held && !r.game.length).length}; change the game with no person asked (an exempt fix): ${rows.filter((r) => r.game.length && !r.held && !r.refused).length}`);
  for (const r of rows.sort((a, b) => a.p.number - b.p.number)) {
    const what = r.held ? (r.game.length ? 'HELD' : 'HELD?') : r.refused ? 'REFUSED' : r.game.length ? 'EXEMPT-FIX' : 'free';
    if (args.includes('--all') || what !== 'free') console.log(`${what.padEnd(10)} #${r.p.number} ${r.c.kind.padEnd(9)} game=${r.game.length} ${r.p.title.slice(0, 110)}`);
  }
}

const work = opt('--work');
if (work) {
  const since = Date.now() - Number(opt('--days') ?? 7) * 86_400_000;
  const data = JSON.parse(readFileSync(work, 'utf8')) as WorkItem[] | { work: WorkItem[] };
  const items = (Array.isArray(data) ? data : data.work).filter((w) => Date.parse(w.createdAt) >= since && reviewOfWork(w, REPO, { [REPO]: { mode: 'on' } }));
  const rows = items.map((w) => ({ w, c: changeOf(w) }));
  console.log(`${rows.length} requests for ${REPO}; held: ${rows.filter((r) => !rule.exempt(r.c.kind)).length} (before a person's own words are looked for)`);
  console.log(`by source and kind: ${count(rows.map((r) => `${r.w.source?.kind ?? 'request'}/${r.c.kind}`))}`);
  for (const r of rows) if (args.includes('--all') || !rule.exempt(r.c.kind)) console.log(`${rule.exempt(r.c.kind) ? 'free' : 'HELD'} ${r.w.id} ${r.w.source?.kind ?? 'request'} ${r.c.kind} ${r.w.humanAsked ? 'asked ' : ''}${r.w.title.slice(0, 110)}`);
}
