// w11697: one more gate run when the trunk took 3 or more merges since the green gate and changed 2 or more of the pull request's
// own source files (server/staleFiles.ts), on both routes: merge on green at its recheck cap (server/blockerWatch.ts) and
// `ff-pr merge` (machine/clashGate.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prMain, type PrDeps, type Ran } from '../machine/prFlow.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import type { Runner } from './githubTokens.ts';
import { mergeOnGreenArm, putRequests, setup } from './orchestratorsTestKit.ts';
import { repoCi } from './repoCi.ts';
import { checkStaleAtCap, mergeCheckRpc, staleFilesOf, staleFilesOn, staleHeldLine } from './staleFiles.ts';
import { tmpDir } from './testTmp.ts';

const A = 'crates/ffu-sim/src/ff1power.rs';
const B = 'crates/ffu-sim/src/sector/assemblers.rs';
const FFU = 'Final-Factory/ffu';
/** Each file with `lines` changed lines. */
const by = (lines: number, ...files: string[]) => new Map(files.map((f) => [f, lines]));

test('w11697: the three real breaks of 2026-12-26/27 are stale, by the files both sides changed', () => {
  // The shared files and first-parent merges of ffu#3673, #3644 and #3748, read from their merge commits 61bc9484a, 9d20e58b8, c50090568.
  // The lines are the pull request's and main's in the shared files.
  const real: [number, number, number, string[]][] = [
    [14, 278, 1614, ['crates/ffu-client/src/route.rs', 'crates/ffu-client/src/view.rs', 'crates/ffu-client/src/world_orders/tests.rs', 'crates/ffu-sim/src/world.rs']],
    [5, 225, 89, ['crates/ffu-client/src/fog.rs', 'crates/ffu-client/src/minimap.rs', 'crates/ffu-client/src/packs.rs', 'crates/ffu-client/src/scene.rs']],
    [3, 139, 282, [A, B]],
  ];
  for (const [merges, pr, main, files] of real) {
    const side = (n: number, extra: string) => new Map([[files[0], n], ...files.slice(1).map((f) => [f, 0] as const), [extra, 9]]);
    assert.deepEqual(staleFilesOf(side(pr, 'docs/a.md'), side(main, 'crates/ffu-sim/src/other.rs'), merges), { merges, files, lines: Math.min(pr, main) });
  }
});

test('w11697: fewer than 3 merges, fewer than 2 shared files, few changed lines, or only files every pull request edits is not stale', () => {
  assert.equal(staleFilesOf(by(50, A, B), by(50, A, B), 2), undefined);
  assert.equal(staleFilesOf(by(50, A, B), by(50, A), 9), undefined);
  assert.equal(staleFilesOf(by(37, A, B), by(500, A, B), 9), undefined, '74 lines on one side');
  assert.equal(staleFilesOf(by(500, A, B), by(37, A, B), 9), undefined, '74 lines on the other');
  assert.throws(() => staleFilesOf(by(NaN, A, B), by(50, A, B), 9), /not read/);
  for (const f of [
    'crates/ffu-ui/src/locale/de.rs',
    'crates/ffu-ui/src/locales.rs',
    'crates/ffu-server/src/main.rs',
    'crates/ffu-sim/src/lib.rs',
    'crates/ffu-sim/src/sector/mod.rs',
    'crates/ffu-sim/tests/power.rs',
    'crates/ffu-sim/src/table.json',
    'crates/ffu-sim/Cargo.toml',
    'tools/x/src/a.rs',
  ])
    assert.equal(staleFilesOf(by(50, A, f), by(50, A, f), 9), undefined, f);
  assert.ok(staleFilesOf(by(50, A, 'crates/ffu-sim/src/domain.rs'), by(50, A, 'crates/ffu-sim/src/domain.rs'), 3), 'a name that only ends in main.rs counts');
});

test('w11697: the portal answers by the live switch, a hold, a revert and a red-trunk fix, and logs each hold as one line', () => {
  const lines: string[] = [];
  let [stale, clash]: unknown[] = [];
  let paused = false;
  const d = { on: () => clash !== 'off', staleOn: () => staleFilesOn(stale), paused: () => paused, redFix: (_r: string, pr: number) => pr === 8, request: 'w1', log: (l: string) => void lines.push(l) };
  const ask = (pr: number, headRef = 'w2-fix') => JSON.parse(mergeCheckRpc({ op: 'ask', repo: FFU, pr, headRef }, d));
  assert.deepEqual(ask(7), { on: true, stale: { on: true } });
  assert.deepEqual(ask(8), { on: true, stale: { on: false, why: 'it fixes a red trunk' } });
  assert.deepEqual(ask(9, 'revert-7-abc').stale, { on: false, why: 'it reverts a merge' });
  paused = true;
  assert.equal(ask(7).stale.on, false);
  paused = false;
  stale = 'off';
  assert.deepEqual(ask(7), { on: true, stale: { on: false, why: 'ciStaleFilesCheck is off' } });
  stale = undefined;
  clash = 'off';
  assert.deepEqual([ask(7).on, ask(7).stale.on], [false, true], 'each check has its own switch');
  mergeCheckRpc({ op: 'stale', repo: FFU, pr: 7, head: 'a'.repeat(40), merges: 3, lines: 80, files: [A, `${B}\nstale files: held`, 5] }, d);
  mergeCheckRpc({ op: 'stale-open', repo: FFU, pr: 7, why: 'no\ngit' }, d);
  mergeCheckRpc({ op: 'open', repo: FFU, pr: 7, why: 'x' }, d);
  assert.deepEqual(lines, [
    `stale files: held route=ff-pr-merge pr=${FFU}#7 merges=3 files=2 lines=80 head=aaaaaaaaaa request=w1: ${A}, ${B} stale files: held`,
    `stale files: not checked route=ff-pr-merge pr=${FFU}#7 (fail open): no git`,
    `clash check: not checked route=ff-pr-merge pr=${FFU}#7 (fail open): x`,
  ]);
  assert.throws(() => mergeCheckRpc({ op: 'stale', repo: 'bad repo', pr: 7 }, d), /repo and pr/);
});

test('w11697: a request marked as a red-trunk fix is one; a request only linked to it is not', (t) => {
  const { store, o } = setup(t);
  putRequests(store, [
    { id: 'w9001', title: '[fixes-trunk] ffu main does not compile', priority: 'frantic' },
    { id: 'w9002', title: 'ffu: a test is red', keys: ['trunk-break:x'] },
    { id: 'w9003', title: 'ordinary', relatedIds: ['w9001', 'w9002'] },
  ]);
  const own = (id: string, headRef?: string) => o.isOwnTrunkFix([store.work.get(id)!], FFU, 7, headRef);
  assert.deepEqual(['w9001', 'w9002', 'w9003'].map((id) => own(id)), [true, true, false]);
  assert.equal(own('w9003', 'revert-7-abc'), true);
  assert.equal(o.isOwnTrunkFix([], FFU, 7), false);
});

// ---------------------------------------------------------------- merge on green, at its recheck cap

const sha = (c: string) => c.repeat(40);
const [HEAD, NEXT, BASE] = ['1', '2', 'b'].map(sha);
const silent = (t: { after: (f: () => void) => void }) => {
  const lines: string[] = [];
  const { log, warn } = console;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  t.after(() => Object.assign(console, { log, warn }));
  return lines;
};

/** GitHub with `merges` merges on main since the gate. */
function github(merges: number, prFiles: string[], mainFiles: string[], fail?: string, mainLines: number | undefined = 30) {
  const calls: string[] = [];
  const chain = Array.from({ length: merges }, (_, i) => sha('cdef'[i]));
  const gh: Runner = async (_cmd, args) => {
    const line = args.join(' ');
    calls.push(line);
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
    if (fail && line.includes(fail)) return { code: 1, stdout: '', stderr: 'HTTP 502' };
    if (line.includes('/actions/workflows/ci.yml/runs')) return ok({ workflow_runs: [{ id: 1, head_sha: HEAD, created_at: '2026-12-27T10:04:15Z', conclusion: 'success' }] });
    if (line.includes('/commits?sha=main')) return ok(chain.map((s, i) => ({ sha: s, parents: [{ sha: chain[i + 1] ?? BASE }, { sha: sha('9') }] })));
    if (line.includes(`compare/${BASE}...`)) return ok({ files: mainFiles.map((p) => ({ path: p, additions: mainLines, deletions: 20 })) });
    if (line.startsWith('pr view')) return ok({ files: prFiles.map((p) => ({ path: p, additions: 25, deletions: 20 })), labels: [], title: 'x' });
    if (line.includes('update-branch')) return ok({});
    return ok({ state: 'open', head: calls.some((l) => l.includes('update-branch')) ? NEXT : HEAD });
  };
  return { gh, calls };
}

test('w11697: at the cap a stale pull request gets the trunk merged in; not stale, or an error, merges', async (t) => {
  const lines = silent(t);
  const run = async (g: ReturnType<typeof github>) => {
    const res = await checkStaleAtCap(g.gh, repoCi(FFU)!, 7, HEAD, async () => {});
    return { action: res.action, stale: res.stale, updates: g.calls.filter((l) => l.includes('update-branch')).length };
  };
  const merge = { action: 'merge', stale: undefined, updates: 0 };
  assert.deepEqual(await run(github(3, [A, B], [B, A])), { action: 'recheck', stale: { merges: 3, files: [A, B], lines: 90 }, updates: 1 });
  assert.deepEqual(await run(github(2, [A, B], [B, A])), merge);
  assert.deepEqual(await run(github(3, [A, B], [B])), merge);
  assert.deepEqual(await run(github(3, [A, B], [B, A], undefined, 1)), merge, 'main changed 42 lines');
  assert.equal(lines.length, 0);
  for (const at of ['/runs', '/commits?', 'compare/', 'pr view']) assert.deepEqual(await run(github(3, [A, B], [B, A], at)), merge, at);
  assert.deepEqual(await run(github(3, [A, B], Array.from({ length: 300 }, (_, i) => `docs/${i}.md`))), merge);
  assert.deepEqual(await run(github(3, [A, B], [B, A], undefined, NaN)), merge, 'no line counts');
  assert.deepEqual(lines.map((l) => l.startsWith(`stale files: not checked route=merge-on-green pr=${FFU}#7 (fail open): `)), Array(6).fill(true));
});

function watchAt(t: Parameters<typeof setup>[0], rechecks: number, over: Partial<BlockerWatchDeps> = {}, request: Record<string, unknown> = {}) {
  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  let clock = Date.parse('2026-12-27T11:00:00Z');
  const ref = `${FFU}#7`;
  putRequests(store, [{ id: 'w9001', title: 'ffu pr', status: 'blocked', ...request, blocked: { kind: 'ci', ref, head: HEAD, what: 'CI', by: 's1', at: new Date(clock).toISOString(), mergeOnGreen: { head: HEAD, headRef: 'x', session: 's1', report: 'DONE: w9001\nLearned: nothing new', rechecks } } }]);
  let head = HEAD;
  let checks = 0;
  const merges: string[] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    prHealth: async () => ({ state: 'open', head, headRef: 'x', headRepo: FFU }),
    ci: async (_r, _p, h) => ({ done: true, green: true, head: h, text: 'all green' }),
    merge: async (_r, h) => void merges.push(h),
    freshCheck: async () => ({ action: 'merge', why: 'fresh' }),
    staleCheck: async () => {
      checks++;
      head = head === HEAD ? NEXT : sha('3');
      return { action: 'recheck', newHead: head, crates: [], why: 'main moved', stale: { merges: 3, files: [A, B], lines: 90 } };
    },
    ...over,
  });
  const look = async () => {
    await watch.tick();
    clock += 3 * 60_000;
  };
  return { look, merges, checks: () => checks };
}

test('w11697: merge on green takes one recheck above its cap, then merges though main moved again', async (t) => {
  const lines = silent(t);
  const s = watchAt(t, 2);
  await s.look();
  assert.deepEqual(s.merges, []);
  await s.look();
  await s.look();
  assert.deepEqual([s.merges, s.checks()], [[NEXT], 1]);
  assert.deepEqual(lines.filter((l) => l.startsWith('stale files:')), [staleHeldLine({ route: 'merge-on-green', pr: `${FFU}#7`, head: HEAD, request: 'w9001', merges: 3, files: [A, B], lines: 90 })]);
});

test('w11697: no stale-files check below the cap, switched off, with rechecks off, for a red-trunk fix, or after a clash took the recheck', async (t) => {
  silent(t);
  const redFix = { title: '[fixes-trunk] ffu main', priority: 'frantic' };
  for (const [n, over, request] of [[1, {}, {}], [2, { staleFilesOn: () => false }, {}], [0, { freshRecheckMax: () => 0 }, {}], [2, {}, redFix]] as const) {
    const s = watchAt(t, n, over, request);
    await s.look();
    assert.deepEqual([s.merges, s.checks()], [[HEAD], 0]);
  }
  let clashes = 0;
  const clash = watchAt(t, 2, { clashCheck: async () => (clashes++, { action: 'recheck', newHead: NEXT, crates: [], why: 'Shown', clashes: [{ type: 'Shown', text: 'x' }] }) });
  await clash.look();
  assert.deepEqual([clash.merges, clash.checks(), clashes], [[], 0, 1]);
  const off = watchAt(t, 2, { clashCheckOn: () => false });
  await off.look();
  assert.deepEqual([off.merges, off.checks()], [[], 1], 'the clash switch does not turn this check off');
});

// ---------------------------------------------------------------- ff-pr merge, on a real clone

/** A clone whose origin's main took `merges` merges after the pull request's gate, with gh and the portal faked. */
function clone(t: { after: (f: () => void) => void }, o: { merges?: number; mainFiles?: string[]; block?: number; portal?: PrDeps['clashPortal']; repo?: string; depth?: number; gate?: string } = {}) {
  const { merges = 3, mainFiles = [A, B], block = 40, portal = () => ({ on: true, stale: { on: true } }), repo = FFU } = o;
  const dir = tmpDir('stale-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  const git = (args: string[]): Ran => {
    const r = spawnSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
  };
  const must = (args: string[]) => {
    const r = git(args);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    return r.out.trim();
  };
  // The whole history in one `git fast-import`: a git process per commit made this file minutes long on a busy computer.
  // `block` lines at the top, which main changes, and as many at the end, which the pull request changes.
  const text = (first: string, last: string) => `${`// ${first}\n`.repeat(block)}\n\n\n\n\n\n\n${`// ${last}\n`.repeat(block)}`;
  const commit = (ref: string, mark: number, min: number, from: string, put: string[], body: string) =>
    `commit ${ref}\nmark :${mark}\ncommitter t <t@example.com> ${Date.parse('2026-12-27T10:00:00Z') / 1000 + min * 60} +0000\ndata 1\nx\n${from}` + put.map((f) => `M 100644 inline ${f}\ndata ${body.length}\n${body}\n`).join('') + '\n';
  let history = commit('refs/heads/main', 1, 0, '', [...new Set([A, B, ...mainFiles])], text('a', 'z')) + commit('refs/heads/pr', 2, 1, 'from :1\n', [A, B], text('a', 'pr'));
  for (let i = 0; i < merges; i++) {
    const [tip, side] = [i ? 10 * i + 1 : 1, 10 * i + 10];
    const f = [mainFiles[i % mainFiles.length]];
    history += commit(`refs/heads/other${i}`, side, 10 + i, `from :${tip}\n`, f, text(`main ${i}`, 'z'));
    history += commit('refs/heads/main', side + 1, 10 + i, `from :${tip}\nmerge :${side}\n`, f, text(`main ${i}`, 'z'));
  }
  history += 'reset refs/pull/7/head\nfrom :2\n\n';
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const made = spawnSync('git', ['-C', origin, 'fast-import', '--quiet'], { input: history, encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  // As GitHub does: a clone may leave file contents out and ask for them by id later.
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) spawnSync('git', ['-C', origin, 'config', k, 'true']);
  const from = o.depth ? ['--depth', String(o.depth), '-b', 'main', pathToFileURL(origin).href] : ['-b', 'pr', origin];
  const cloned = spawnSync('git', ['clone', '-q', ...from, work], { encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  if (o.depth) {
    must(['fetch', '-q', '--depth', String(o.depth), 'origin', 'pr:pr']);
    must(['checkout', '-q', 'pr']);
  }

  const asked: Record<string, unknown>[] = [];
  const ghCalls: string[] = [];
  let said = '';
  let merged = 0;
  let broken = '';
  let since: string | undefined = o.gate ?? '2026-12-27T10:04:15Z';
  const copies: string[] = [];
  const d: PrDeps = {
    run: (cmd, args) => {
      if (cmd === 'py') return { code: 0, out: 'PASS', err: '' };
      if (args[0] === 'clone') copies.push(args.at(-1)!);
      if (cmd !== 'gh') return broken && args.includes(broken) ? { code: 128, out: '', err: 'fatal: broken' } : git(args);
      const line = args.join(' ');
      ghCalls.push(line);
      const ok = (v: unknown) => ({ code: 0, out: JSON.stringify(v), err: '' });
      if (line.startsWith('pr view')) return ok({ number: 7, url: `https://github.com/${repo}/pull/7`, headRefOid: must(['rev-parse', 'pr']), headRefName: 'pr', mergeable: 'MERGEABLE', state: merged ? 'MERGED' : 'OPEN', baseRefName: 'main' });
      if (line.startsWith('run list')) return ok([{ databaseId: 1, workflowName: 'ci', status: 'completed', conclusion: 'success', createdAt: since }]);
      if (line.startsWith('pr merge')) merged++;
      return { code: 0, out: '', err: '' };
    },
    write: (s) => void (said += s),
    sleep: () => {},
    evidenceScript: () => 'pr_evidence.py',
    python: 'py',
    clashPortal: (b) => (asked.push(b), portal(b)),
  };
  const merge = () => {
    said = '';
    return { code: prMain(['merge'], d), said, merged };
  };
  return { merge, asked, ghCalls, copies, must, break: (at: string) => void (broken = at), noRunTime: () => void (since = undefined) };
}

test('w11697: ff-pr merge holds a stale pull request until its head moves, once, from local git, and tells the portal', (t) => {
  const c = clone(t);
  const first = c.merge();
  assert.deepEqual([first.code, first.merged], [3, 0], first.said);
  assert.match(first.said, /not merged: main took 3 merges since the green gate of Final-Factory\/ffu#7 and changed 2 of the same source files[^]*ff1power\.rs[^]*ff-pr push --merge-base.*block on CI again/);
  const calls = c.ghCalls.length;
  assert.equal(c.merge().merged, 0, 'the same head stays held');
  assert.equal(c.ghCalls.length, 2 * calls);
  const off = clone(t, { portal: () => ({ on: true, stale: { on: false } }) });
  assert.equal(off.merge().merged, 1);
  const shape = (l: string) => l.replace(/[0-9a-f]{40}/g, 'SHA');
  assert.deepEqual(c.ghCalls.slice(0, calls).map(shape), off.ghCalls.slice(0, calls).map(shape), 'no GitHub call of its own');
  assert.deepEqual(c.asked.map((a) => a.op), ['ask', 'stale', 'ask'], 'one hold, logged once');
  assert.deepEqual([c.asked[1].merges, c.asked[1].files, c.asked[1].lines], [3, [A, B], 160]);
  c.must(['commit', '-q', '--allow-empty', '-m', 'merged main']);
  const last = c.merge();
  assert.deepEqual([last.code, last.merged], [0, 1], last.said);
  assert.match(last.said, /stale files check: its one extra gate run is used/);
});

test('w11697: ff-pr merge checks a shallow clone from a history copy without file contents, and removes it', (t) => {
  // What a shallow clone of ffu said on 2026-12-27 and 28, six merges unchecked: no commit at the green gate, or no common commit.
  for (const o of [{ depth: 1 }, { depth: 4, merges: 5, gate: '2026-12-27T10:11:30Z' }]) {
    const c = clone(t, o);
    assert.equal(c.must(['rev-parse', '--is-shallow-repository']), 'true');
    const r = c.merge();
    assert.deepEqual([r.code, r.merged], [3, 0], r.said);
    assert.deepEqual(c.asked.map((a) => a.op), ['ask', 'stale']);
    assert.deepEqual([c.asked[1].merges, c.asked[1].files, c.asked[1].lines], [3, [A, B], 160], 'the same answer as a full clone');
    assert.deepEqual([c.copies.length, fs.existsSync(path.dirname(c.copies[0]))], [1, false]);
    assert.equal(c.must(['rev-parse', '--is-shallow-repository']), 'true', 'the clone keeps its own history and settings');
    assert.doesNotMatch(c.must(['config', '--local', '--list']), /promisor|partialclone/i);
  }
  const quiet = clone(t, { depth: 1, merges: 2 }).merge();
  assert.deepEqual([quiet.code, quiet.merged], [0, 1], quiet.said);
  assert.doesNotMatch(quiet.said, /not checked/);
  assert.equal(clone(t).copies.length, 0);

  const failed = clone(t, { depth: 1 });
  failed.break('clone');
  assert.equal(failed.merge().merged, 1);
  assert.deepEqual(failed.asked.map((a) => a.op), ['ask', 'open', 'stale-open']);
  assert.match(String(failed.asked[2].why), /^shallow clone \(no commit of main before .*\), and its history copy failed: git clone: fatal: broken/);
  assert.deepEqual([failed.copies.length, fs.existsSync(path.dirname(failed.copies[0]))], [1, false], 'tried once for both checks');
});

test('w11697: ff-pr merge merges when not stale, switched off, on an older portal, outside ffu, and on any error', (t) => {
  for (const o of [{ merges: 2 }, { block: 10 }, { mainFiles: [A] }, { mainFiles: [A, 'crates/ffu-sim/src/lib.rs'] }]) {
    const r = clone(t, o).merge();
    assert.deepEqual([r.code, r.merged], [0, 1], r.said);
    assert.doesNotMatch(r.said, /stale files check/);
  }
  const off = clone(t, { portal: () => ({ on: true, stale: { on: false, why: 'ciStaleFilesCheck is off' } }) }).merge();
  assert.equal(off.merged, 1);
  assert.match(off.said, /stale files check: not checked \(ciStaleFilesCheck is off\); merging/);
  const old = clone(t, { portal: () => ({ on: true }) }).merge();
  assert.equal(old.merged, 1);
  assert.match(old.said, /does not know this check yet/);
  const other = clone(t, { repo: 'Final-Factory/ff-factory' });
  assert.deepEqual([other.merge().merged, other.asked.length], [1, 0]);

  const broken = clone(t);
  broken.break('rev-list');
  assert.equal(broken.merge().merged, 1);
  assert.deepEqual(broken.asked.map((a) => a.op), ['ask', 'open', 'stale-open']);
  const noTime = clone(t);
  noTime.noRunTime();
  assert.equal(noTime.merge().merged, 1);

  const clashOff = clone(t, { portal: () => ({ on: false, why: 'ciClashCheck is off', stale: { on: true } }) }).merge();
  assert.deepEqual([clashOff.code, clashOff.merged], [3, 0], 'the clash switch does not turn this check off');
});
