// w11479: the text check for a changed Rust type the other side's new code uses (server/clashCheck.ts), and both its routes:
// merge on green at its recheck cap (server/blockerWatch.ts) and `ff-pr merge` (machine/clashGate.ts).
// The Rust below is cut from Final-Factory/ffu's real clashes of 2026-12-22 and 2026-12-25 to the lines the rules read; the
// type and member names are real, the rest is not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { greenSince } from '../machine/clashGate.ts';
import { prMain, type PrDeps, type Ran } from '../machine/prFlow.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { checkClashAtCap, clashCheckOn, clashFlagLine, clashRpc, clashTypes, clashesOf, parseRustDiff, sideOf } from './clashCheck.ts';
import type { Runner } from './githubTokens.ts';
import { mergeOnGreenArm, putRequests, setup } from './orchestratorsTestKit.ts';
import { repoCi } from './repoCi.ts';
import { tmpDir } from './testTmp.ts';

/** path -> [text before, text after] */
type Change = Record<string, [string, string]>;

/** `git diff -U0` of one changed block per file. */
function diffOf(change: Change): string {
  return Object.entries(change)
    .map(([p, [before, after]]) => {
      const a = before.split('\n');
      const b = after.split('\n');
      let s = 0;
      while (s < Math.min(a.length, b.length) && a[s] === b[s]) s++;
      let e = 0;
      while (e < Math.min(a.length, b.length) - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
      const rem = a.slice(s, a.length - e);
      const add = b.slice(s, b.length - e);
      const item = a.slice(0, s).findLast((l) => /^[A-Za-z_]/.test(l)) ?? '';
      const at = (n: number) => `${n ? s + 1 : s},${n}`;
      return [`diff --git a/${p} b/${p}`, 'index 1111111..2222222 100644', `--- a/${p}`, `+++ b/${p}`, `@@ -${at(rem.length)} +${at(add.length)} @@ ${item}`, ...rem.map((l) => `-${l}`), ...add.map((l) => `+${l}`), ''].join('\n');
    })
    .join('');
}
const sideFrom = (change: Change) => sideOf(parseRustDiff(diffOf(change)), (s, p) => change[p][s === 'new' ? 1 : 0]);
const check = (pr: Change, main: Change) => clashesOf(sideFrom(pr), sideFrom(main));

const SHOWN = 'enum Shown {\n    Title(Title),\n    Pause(Pause),\n}\n';
const SHOWN_JOINING = 'enum Shown {\n    Title(Title),\n    Pause(Pause),\n    /// A join.\n    Joining(Joining),\n}\n';
const KEYS = 'impl Menus {\n    fn keys(&mut self) {\n        a();\n    }\n}\n';
const KEYS_MATCH = 'impl Menus {\n    fn keys(&mut self) {\n        a();\n        match shown {\n            Shown::Title(t) => t.up(),\n            Shown::Pause(p) => p.up(),\n        }\n    }\n}\n';
const TIP = 'pub struct Tip {\n    pub at: At,\n}\n';
const TIP_NOTE = 'pub struct Tip {\n    pub at: At,\n    pub note: Option<String>,\n}\n';
const BUTTON = 'pub fn a() {}\n';
const button = (literal: string) => `pub fn a() {}\n\npub fn quick_button(at: At) -> Tip {\n${literal}\n}\n`;
const VIEW = 'pub struct View {\n    pub(crate) at: At,\n}\n';
const VIEW_MINIMAP = 'pub struct View {\n    pub(crate) at: At,\n    pub(crate) minimap: Option<crate::minimap::Area>,\n}\n';

const VARIANT: Change = { 'crates/c/src/menus.rs': [SHOWN, SHOWN_JOINING] };
const MATCH: Change = { 'crates/c/src/keys.rs': [KEYS, KEYS_MATCH] };

test('w11479: the real clashes are flagged, whichever side changed the type', () => {
  // ffu#3218 (Shown::Joining) against ffu#3319's match over Shown: main did not compile for 51 minutes.
  const a = check(VARIANT, MATCH);
  assert.deepEqual(clashTypes(a), ['Shown']);
  assert.match(a[0].text, /^this pull request adds the variant Shown::Joining \(crates\/c\/src\/menus\.rs\); main adds 2 match arms on Shown \(crates\/c\/src\/keys\.rs\)$/);
  assert.deepEqual(clashTypes(check(MATCH, VARIANT)), ['Shown']);

  // ffu#2970's new Tip literal against the fields ffu#2990 added.
  const b = check({ 'crates/u/src/item.rs': [BUTTON, button('    Tip {\n        at,\n    }')] }, { 'crates/u/src/tooltip.rs': [TIP, TIP_NOTE] });
  assert.deepEqual(b.map((c) => c.text), ['main adds the field Tip.note (crates/u/src/tooltip.rs); this pull request builds a Tip without it (crates/u/src/item.rs)']);

  // ffu#3508's new View literal against the minimap field of ffu#3392.
  const c = check({ 'crates/u/tests/it/cards.rs': ['fn a() {\n}\n', 'fn a() {\n    let view = View {\n        at,\n    };\n}\n'] }, { 'crates/u/src/map.rs': [VIEW, VIEW_MINIMAP] });
  assert.deepEqual(clashTypes(c), ['View']);
});

test('w11479: a removed variant the other side starts to use is flagged', () => {
  const use: Change = { 'crates/c/src/x.rs': ['fn a() {\n}\n', 'fn a() {\n    open(Shown::Joining(j));\n}\n'] };
  assert.match(check({ 'crates/c/src/menus.rs': [SHOWN_JOINING, SHOWN] }, use)[0].text, /removes the variant Shown::Joining .* uses it in new code/);
  assert.deepEqual(check({ 'crates/c/src/menus.rs': [SHOWN, SHOWN] }, use), []);
});

test('w11479: what only looks like a clash is not flagged', () => {
  const field: Change = { 'crates/u/src/tooltip.rs': [TIP, TIP_NOTE] };
  const uses = (after: string): Change => ({ 'crates/u/src/item.rs': [BUTTON, after] });
  assert.deepEqual(check(field, uses(button('    tip_at(at)'))), [], 'a return type `-> Tip {`');
  assert.deepEqual(check(field, uses('pub fn a() {}\n\npub fn wrapped(\n    at: At,\n) -> Tip {\n    tip_at(at)\n}\n')), [], 'a wrapped return type');
  assert.deepEqual(check(field, uses(button('    Tip {\n        at,\n        ..Tip::blank(at)\n    }'))), [], 'a literal with ..');
  assert.deepEqual(check(field, uses(button('    Tip {\n        at,\n        note: None,\n    }'))), [], 'a literal with the field');
  assert.deepEqual(check(field, uses('pub fn a() {}\n\nimpl Tip {\n}\nimpl Show for Tip {\n}\n')), [], 'impl headers');
  assert.deepEqual(check(field, uses('pub fn a() {}\n// Tip {\n')), [], 'a comment');
  assert.deepEqual(check({ 'crates/u/src/tooltip.rs': ['pub fn b() {}\n', `pub fn b() {}\n${TIP_NOTE}`] }, uses(button('    Tip {\n        at,\n    }'))), [], 'a type the same diff makes, only the same name');
  assert.deepEqual(check(VARIANT, { 'crates/c/src/keys.rs': [KEYS, KEYS.replace('a();', 'if let Shown::Title(t) = s => {}')] }), [], 'one arm');
  assert.deepEqual(check(VARIANT, { 'crates/c/src/keys.rs': [KEYS_MATCH, KEYS], 'crates/c/src/moved.rs': [KEYS, KEYS_MATCH] }), [], 'a match only moved');
  assert.deepEqual(check(VARIANT, { 'tools/keys.rs': [KEYS, KEYS_MATCH], 'crates/c/keys.md': [KEYS, KEYS_MATCH] }), [], 'not Rust under crates/');
  assert.deepEqual(check(VARIANT, { 'crates/c/src/keys.rs': [KEYS, KEYS_MATCH.replaceAll('Shown::', 'Other::')] }), [], 'another enum');
});

test('w11479: the diff parser reads context lines, new and deleted files, and lines that look like headers', () => {
  const [f, g, ...rest] = parseRustDiff(
    ['diff --git a/crates/a.rs b/crates/a.rs', '--- a/crates/a.rs', '+++ b/crates/a.rs', '@@ -10,3 +10,4 @@ enum E {', '     A,', '--- old', '+++ new', '+    B,', '     C,', '\\ No newline at end of file', 'diff --git a/crates/b.rs b/crates/b.rs', 'deleted file mode 100644', '--- a/crates/b.rs', '+++ /dev/null', '@@ -1 +0,0 @@', '-fn b() {}', 'diff --git a/x.rs b/x.rs', '--- a/x.rs', '+++ b/x.rs', '@@ -1 +1 @@', '-a', '+b', ''].join('\n'),
  );
  assert.deepEqual(f.rem.map((l) => [l.line, l.text]), [[11, '-- old']]);
  assert.deepEqual(f.add.map((l) => [l.line, l.text]), [[11, '++ new'], [12, '    B,']]);
  assert.equal(g.oldPath, 'crates/b.rs');
  assert.deepEqual(rest, []);
});

test('w11479: the portal answers ff-pr by the live switch, and logs a flag as one clean line', () => {
  const lines: string[] = [];
  let on: unknown;
  let paused = false;
  const d = { on: () => clashCheckOn(on), paused: () => paused, request: 'w1', log: (l: string) => void lines.push(l) };
  const ask = (pr: number, headRef = 'w2-fix') => JSON.parse(clashRpc({ op: 'ask', repo: 'Final-Factory/ffu', pr, headRef }, d));
  assert.deepEqual(ask(7), { on: true });
  assert.deepEqual(ask(9, 'revert-7-abc'), { on: false, why: 'it reverts a merge' });
  paused = true;
  assert.deepEqual(ask(7), { on: false, why: 'the CI queue is paused (a CI hold is on)' });
  paused = false;
  on = 'off';
  assert.equal(ask(7).on, false);
  clashRpc({ op: 'flag', repo: 'Final-Factory/ffu', pr: 7, head: 'a'.repeat(40), types: ['Shown', 'x y', 3], detail: 'one\nclash check: flagged route=forged' }, d);
  assert.deepEqual(lines, ['clash check: flagged route=ff-pr-merge pr=Final-Factory/ffu#7 types=Shown head=aaaaaaaaaa request=w1: one clash check: flagged route=forged']);
  assert.throws(() => clashRpc({ op: 'flag', repo: 'bad repo', pr: 7 }, d), /repo and pr/);
  assert.throws(() => clashRpc({ op: 'x', repo: 'a/b', pr: 7 }, d), /op is/);
});

// ---------------------------------------------------------------- merge on green, at its recheck cap

const sha = (c: string) => c.repeat(40);
const [HEAD, NEXT, BASE, MAIN, FORK] = ['1', '2', 'b', 'c', 'f'].map(sha);
const silent = (t: { after: (f: () => void) => void }) => {
  const lines: string[] = [];
  const { log, warn } = console;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  t.after(() => Object.assign(console, { log, warn }));
  return lines;
};

function github(pr: Change, main: Change, fail?: string, isTruncated = false) {
  const calls: string[] = [];
  let updated = false;
  const textAt = (ref: string, p: string) => (ref === HEAD || ref === FORK ? pr : main)[p][ref === HEAD || ref === MAIN ? 1 : 0];
  const gh: Runner = async (_cmd, args) => {
    const line = args.join(' ');
    calls.push(line);
    const ok = (v: unknown) => ({ code: 0, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
    if (fail && line.includes(fail)) return { code: 1, stdout: '', stderr: 'HTTP 502' };
    if (line.includes('/actions/workflows/ci.yml/runs')) return ok({ workflow_runs: [{ id: 1, head_sha: HEAD, created_at: '2026-12-25T15:12:01Z', conclusion: 'success' }] });
    if (line.includes('/commits?sha=main')) return ok([{ sha: MAIN, parents: [{ sha: BASE }] }]);
    if (line.includes('.merge_base_commit.sha')) return ok(`${FORK}\n`);
    if (line.includes(`compare/${BASE}...${MAIN}`)) return ok(diffOf(main));
    if (line.includes(`compare/${FORK}...${HEAD}`)) return ok(diffOf(pr));
    if (line.includes('graphql')) {
      const blobs = [...line.matchAll(/(f\d+): object\(expression: "(\w+):([^"]+)"\)/g)].map(([, f, ref, p]) => [f, { text: isTruncated ? '' : textAt(ref, p), isTruncated }]);
      return ok({ data: { repository: Object.fromEntries(blobs) } });
    }
    const raw = /contents\/(\S+)\?ref=(\w+)/.exec(line);
    if (raw) return ok(textAt(raw[2], raw[1]));
    if (line.includes('update-branch')) {
      updated = true;
      return ok({});
    }
    return ok({ state: 'open', head: updated ? NEXT : HEAD });
  };
  return { gh, calls };
}

test('w11479: at the cap a clash read from GitHub updates the branch; none, or an error, merges', async (t) => {
  const lines = silent(t);
  const c = repoCi('Final-Factory/ffu')!;
  const run = async (g: ReturnType<typeof github>) => ({ res: await checkClashAtCap(g.gh, c, 7, HEAD, async () => {}), updates: g.calls.filter((l) => l.includes('update-branch')).length });
  const hit = await run(github(VARIANT, MATCH));
  assert.equal(hit.res.action, 'recheck');
  assert.equal(hit.res.action === 'recheck' && hit.res.newHead, NEXT);
  assert.deepEqual(clashTypes(hit.res.clashes!), ['Shown']);
  assert.equal(hit.updates, 1);
  assert.equal((await run(github(VARIANT, MATCH, undefined, true))).res.action, 'recheck', 'a file GraphQL cuts short is read raw');
  assert.deepEqual(await run(github(MATCH, MATCH)), { res: { action: 'merge' }, updates: 0 });
  assert.equal(lines.length, 0);
  for (const at of ['/runs', '/commits?', 'compare/', 'graphql']) assert.deepEqual(await run(github(VARIANT, MATCH, at)), { res: { action: 'merge' }, updates: 0 }, at);
  assert.equal(lines.filter((l) => l.startsWith('clash check: not checked route=merge-on-green pr=Final-Factory/ffu#7 (fail open)')).length, 4);
});

function watchAt(t: Parameters<typeof setup>[0], rechecks: number, over: Partial<BlockerWatchDeps> = {}) {
  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  let clock = Date.parse('2026-12-25T16:00:00Z');
  const ref = 'Final-Factory/ffu#7';
  putRequests(store, [{ id: 'w9001', title: 'ffu pr', status: 'blocked', blocked: { kind: 'ci', ref, head: HEAD, what: 'CI', by: 's1', at: new Date(clock).toISOString(), mergeOnGreen: { head: HEAD, headRef: 'x', session: 's1', report: 'DONE: w9001\nLearned: nothing new', rechecks } } }]);
  let head = HEAD;
  let checks = 0;
  const merges: string[] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    prHealth: async () => ({ state: 'open', head, headRef: 'x', headRepo: 'Final-Factory/ffu' }),
    ci: async (_r, _p, h) => ({ done: true, green: true, head: h, text: 'all green' }),
    merge: async (_r, h) => void merges.push(h),
    freshCheck: async () => ({ action: 'merge', why: 'fresh' }),
    clashCheck: async () => {
      checks++;
      head = head === HEAD ? NEXT : sha('3');
      return { action: 'recheck', newHead: head, crates: [], why: 'Shown', clashes: [{ type: 'Shown', text: 'Shown changed' }] };
    },
    ...over,
  });
  const look = async () => {
    await watch.tick();
    clock += 3 * 60_000;
  };
  return { look, merges, checks: () => checks };
}

test('w11479: merge on green takes one recheck above its cap for a clash, then merges though it is still flagged', async (t) => {
  const lines = silent(t);
  const s = watchAt(t, 2);
  await s.look();
  assert.deepEqual(s.merges, []);
  await s.look();
  await s.look();
  assert.deepEqual(s.merges, [NEXT]);
  assert.equal(s.checks(), 1);
  assert.deepEqual(lines.filter((l) => l.startsWith('clash check:')), [clashFlagLine({ route: 'merge-on-green', pr: 'Final-Factory/ffu#7', head: HEAD, types: ['Shown'], request: 'w9001', detail: 'Shown changed' })]);
});

test('w11479: no clash check below the cap, with ciClashCheck off, or with rechecks off', async (t) => {
  silent(t);
  for (const [n, over] of [[1, {}], [2, { clashCheckOn: () => false }], [0, { freshRecheckMax: () => 0 }]] as const) {
    const s = watchAt(t, n, over);
    await s.look();
    assert.deepEqual([s.merges, s.checks()], [[HEAD], 0]);
  }
});

// ---------------------------------------------------------------- ff-pr merge, on a real clone

test('w11479: greenSince is the earliest of the newest green run of each workflow', () => {
  const r = (workflowName: string, createdAt: string, conclusion = 'success') => ({ databaseId: 1, workflowName, status: 'completed', conclusion, createdAt });
  assert.equal(greenSince([r('ci', '2026-12-25T10:00:00Z'), r('ci', '2026-12-25T12:00:00Z'), r('lint', '2026-12-25T12:00:05Z'), r('ci', '2026-12-25T09:00:00Z', 'failure')]), '2026-12-25T12:00:00Z');
  assert.equal(greenSince([]), undefined);
});

/** A clone whose origin's main moved after the pull request's gate, with gh and the portal faked. */
function clone(t: { after: (f: () => void) => void }, main: Change, portal: PrDeps['clashPortal'] = () => ({ on: true }), repo = 'Final-Factory/ffu', shallow = false) {
  const dir = tmpDir('clash-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  const git = (at: string, args: string[], when = '2026-12-25T15:00:00Z'): Ran => {
    const r = spawnSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } });
    return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
  };
  const must = (args: string[], when?: string) => {
    const r = git(work, args, when);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    return r.out.trim();
  };
  const put = (change: Change, side: 0 | 1) => {
    for (const [p, texts] of Object.entries(change)) {
      fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true });
      fs.writeFileSync(path.join(work, p), texts[side]);
    }
    must(['add', '-A']);
  };
  fs.mkdirSync(work);
  spawnSync('git', ['init', '-q', '--bare', origin]);
  must(['init', '-q', '-b', 'main']);
  must(['remote', 'add', 'origin', origin]);
  put(VARIANT, 0);
  put(main, 0);
  must(['commit', '-q', '-m', 'base']);
  must(['checkout', '-q', '-b', 'pr']);
  put(VARIANT, 1);
  must(['commit', '-q', '-m', 'pr']);
  must(['push', '-q', 'origin', 'pr:refs/pull/7/head', 'pr', 'main']);
  must(['checkout', '-q', 'main']);
  put(main, 1);
  must(['commit', '-q', '-m', 'main moved'], '2026-12-25T15:35:00Z');
  must(['push', '-q', 'origin', 'main']);
  must(['checkout', '-q', 'pr']);
  if (shallow) {
    spawnSync('git', ['-C', origin, 'config', 'uploadpack.allowFilter', 'true']);
    must(['remote', 'set-url', 'origin', pathToFileURL(origin).href]);
    must(['fetch', '-q', '--depth', '1', 'origin', 'main']);
  }

  const asked: Record<string, unknown>[] = [];
  let said = '';
  let merged = 0;
  let since: string | undefined = '2026-12-25T15:12:01Z';
  const d: PrDeps = {
    run: (cmd, args) => {
      if (cmd === 'py') return { code: 0, out: 'PASS', err: '' };
      if (cmd !== 'gh') return git(work, args);
      const line = args.join(' ');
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
    clashPortal: portal && ((b) => (asked.push(b), portal(b))),
  };
  const merge = () => {
    said = '';
    return { code: prMain(['merge'], d), said, merged };
  };
  return { merge, asked, must, noRunTime: () => void (since = undefined) };
}

test('w11479: ff-pr merge holds a clash until the head moves, once, and tells the portal', (t) => {
  const c = clone(t, MATCH);
  const first = c.merge();
  assert.deepEqual([first.code, first.merged], [3, 0], first.said);
  assert.match(first.said, /not merged: Final-Factory\/ffu#7 .*\n {2}- Shown: this pull request adds the variant Shown::Joining .*; main adds 2 match arms on Shown .*\n.*ff-pr push --merge-base/);
  assert.deepEqual(c.merge().merged, 0, 'the same head stays held');
  assert.deepEqual(c.asked.map((a) => a.op), ['ask', 'flag', 'ask'], 'one flag, logged once');
  assert.deepEqual(c.asked[1].types, ['Shown']);
  c.must(['commit', '-q', '--allow-empty', '-m', 'merged main']);
  const last = c.merge();
  assert.deepEqual([last.code, last.merged], [0, 1], last.said);
  assert.match(last.said, /its one extra gate run is used/);
});

test('w11697: ff-pr merge finds the clash from a shallow clone', (t) => {
  const c = clone(t, MATCH, undefined, undefined, true);
  assert.equal(c.must(['rev-parse', '--is-shallow-repository']), 'true');
  const r = c.merge();
  assert.deepEqual([r.code, r.merged], [3, 0], r.said);
  assert.deepEqual(c.asked.map((a) => a.op), ['ask', 'flag']);
  assert.deepEqual(c.asked[1].types, ['Shown']);
});

test('w11479: ff-pr merge merges without a clash, off, outside ffu, and on any error', (t) => {
  const quiet: Change = { 'crates/c/src/keys.rs': [KEYS, KEYS.replace('a();', 'b();')] };
  const none = clone(t, quiet).merge();
  assert.deepEqual([none.code, none.merged], [0, 1], none.said);
  assert.doesNotMatch(none.said, /clash check/);
  assert.match(clone(t, MATCH, () => ({ on: false, why: 'ciClashCheck is off' })).merge().said, /not checked \(ciClashCheck is off\)[^]*merged/);

  const down = clone(t, MATCH, () => {
    throw new Error('unknown operation pr/clash');
  }).merge();
  assert.deepEqual([down.code, down.merged], [0, 1]);
  assert.match(down.said, /not checked \(unknown operation pr\/clash\); merging/);

  const other = clone(t, MATCH, () => ({ on: true }), 'Final-Factory/ff-factory');
  assert.deepEqual([other.merge().merged, other.asked.length], [1, 0]);

  const noTime = clone(t, MATCH);
  noTime.noRunTime();
  assert.equal(noTime.merge().merged, 1);
  assert.deepEqual(noTime.asked.map((a) => a.op), ['ask', 'open']);
});
