import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prMain, type PrDeps, type Ran } from '../machine/prFlow.ts';
import { conflictWakeLine, ffuConflictRpc, remergeHint } from './ffuConflicts.ts';
import { clashRequestId, mergeCheckRpc, type MergeCheckRpcDeps } from './staleFiles.ts';
import { workByWorker } from './agents.ts';
import { isWith } from '../shared/blockers.ts';
import type { WorkItem } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w11720: `ff-pr push` in an ffu clone whose merge of main conflicts runs main's tools/keep_sorted.py --remerge first. Real
 * git throughout; gh is faked, and the script is a stand-in run by node (ffu's own is private): it keeps both sides in a
 * file named *list*, empties *binary*, dies on *dead*, and leaves every other conflict.
 */
const TOOL = `// --remerge
const fs = require('fs');
const f = process.argv[3];
if (f.includes('dead')) { console.error(f + ': not a file in conflict'); process.exit(1); }
if (f.includes('binary')) { fs.writeFileSync(f, ''); process.exit(0); }
if (!f.includes('list')) { console.error('1 conflict(s) outside a sorted list are left for you'); process.exit(1); }
fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\\n').filter((l) => !/^(<{7}|={7}|>{7})/.test(l)).join('\\n'));
`;

interface World extends PrDeps {
  said: string;
  told: Record<string, unknown>[];
  dir: string;
  g: (...a: string[]) => string;
}

function world(t: { after: (fn: () => void) => void }, files: string[], o: { repo?: string; tool?: string } = {}): World {
  const root = tmpDir('ffu-remerge-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'clone');
  const repo = o.repo ?? 'Final-Factory/ffu';
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_EDITOR: 'false' };
  const run = (cmd: string, args: string[], cwd = dir): Ran => {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env });
    return { code: r.status ?? 127, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  const g = (...a: string[]) => {
    const r = run('git', a);
    assert.equal(r.code, 0, `git ${a.join(' ')}: ${r.err}`);
    return r.out.trim();
  };
  const write = (f: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  };
  const all = (mid: string) => files.forEach((f) => write(f, `a\n${mid}z\n`));
  fs.mkdirSync(dir);
  run('git', ['init', '-q', '--bare', '-b', 'main', path.join(root, 'origin.git')], root);
  g('init', '-q', '-b', 'main');
  g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', path.join(root, 'origin.git'));
  all('');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w1-x');
  all('mine\n');
  g('commit', '-q', '-am', 'mine');
  g('checkout', '-q', 'main');
  all('theirs\n');
  if (o.tool !== '') write('tools/keep_sorted.py', o.tool ?? TOOL);
  g('add', '-A');
  g('commit', '-q', '-m', 'theirs');
  g('push', '-q', 'origin', 'main', 'w1-x');
  g('checkout', '-q', 'w1-x');
  const d: World = {
    said: '',
    told: [],
    dir,
    g,
    python: process.execPath,
    write: (s) => void (d.said += s),
    sleep: () => {},
    clashPortal: (b) => (d.told.push(b), {}),
    run: (cmd, args, at) => {
      if (cmd !== 'gh') return run(cmd, args, at?.cwd);
      if (args[0] === 'pr' && args[1] === 'view') return { code: 0, out: JSON.stringify({ number: 7, url: `https://github.com/${repo}/pull/7`, headRefOid: g('rev-parse', 'HEAD'), mergeable: 'MERGEABLE', state: 'OPEN', baseRefName: 'main' }), err: '' };
      if (args[0] === 'auth') return { code: 0, out: '', err: '' };
      return { code: 1, out: '', err: 'no' };
    },
  };
  return d;
}
const remote = (d: World) => d.g('ls-remote', 'origin', 'refs/heads/w1-x').split('\t')[0];

test('w11720 push: a conflict the script settles whole is committed, not pushed; the next push carries it and is logged', (t) => {
  const d = world(t, ['src/list.rs']);
  const before = remote(d);
  assert.equal(prMain(['push'], d), 1);
  const merge = d.g('rev-parse', 'HEAD');
  assert.equal(d.g('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3, 'a merge commit');
  assert.equal(fs.readFileSync(path.join(d.dir, 'src/list.rs'), 'utf8'), 'a\nmine\ntheirs\nz\n');
  assert.equal(d.g('status', '--porcelain'), '');
  assert.equal(remote(d), before, 'nothing pushed before a compile');
  assert.match(d.said, /settled all of them; the merge is committed as \w{10} and NOT pushed/);
  assert.match(d.said, /compile and run the tests/);
  assert.deepEqual(d.told, [{ op: 'conflict', repo: 'Final-Factory/ffu', pr: 7, branch: 'w1-x', settled: 'all', files: ['src/list.rs'], left: [], places: 1, placesLeft: 0, merge }]);

  assert.equal(prMain(['push'], d), 0, d.said);
  assert.equal(remote(d), merge);
  assert.deepEqual(d.told[1], { op: 'conflict', repo: 'Final-Factory/ffu', pr: 7, branch: 'w1-x', settled: 'pushed', merge, head: merge });
  assert.equal(prMain(['push'], d), 0);
  assert.equal(d.told.length, 2, 'told once');
});

test('w11720 push: only the files still in conflict are named; a file the script empties or dies on keeps its conflict', (t) => {
  const d = world(t, ['a-dead.rs', 'b-binary.bin', 'c-list.rs', 'd-code.rs']);
  assert.equal(prMain(['push'], d), 1);
  assert.match(d.said, /settled and staged 1 of 4 file\(s\)/);
  assert.match(d.said, /Still in conflict in:\na-dead\.rs\nb-binary\.bin\nd-code\.rs\nResolve/);
  assert.equal(d.g('diff', '--name-only', '--diff-filter=U'), 'a-dead.rs\nb-binary.bin\nd-code.rs');
  assert.match(fs.readFileSync(path.join(d.dir, 'b-binary.bin'), 'utf8'), /<{7}[^]*mine[^]*theirs/);
  const { settled, places, placesLeft, why } = d.told[0];
  assert.deepEqual({ settled, places, placesLeft }, { settled: 'some', places: 4, placesLeft: 3 });
  assert.match(String(why), /not a file in conflict/);

  // A second run finds the merge underway: the script would redo files the worker has begun to resolve.
  fs.writeFileSync(path.join(d.dir, 'd-code.rs'), 'half <<<<<<< resolved\n');
  d.said = '';
  assert.equal(prMain(['push'], d), 1);
  assert.equal(fs.readFileSync(path.join(d.dir, 'd-code.rs'), 'utf8'), 'half <<<<<<< resolved\n');
  assert.equal(d.told.length, 1);
});

test('w11720 push: none settled, no script on main, a portal that cannot log, and another repository', (t) => {
  const none = world(t, ['code.rs']);
  none.clashPortal = () => {
    throw new Error('pr_clash: op is ask, flag or open');
  };
  assert.equal(prMain(['push'], none), 1);
  assert.match(none.said, /did not log this conflict/);
  assert.match(none.said, /settled none whole\. Still in conflict in:\ncode\.rs/);

  const old = world(t, ['list.rs'], { tool: '# --resolve only\n' });
  assert.equal(prMain(['push'], old), 1);
  assert.match(old.said, /not run: origin\/main has no tools\/keep_sorted\.py with --remerge\)\. Still in conflict in:\nlist\.rs/);
  assert.equal(old.told[0].settled, 'not-run');

  const other = world(t, ['list.rs'], { repo: 'Final-Factory/ff-factory' });
  assert.equal(prMain(['push'], other), 1);
  assert.match(other.said, /stopped on conflicts in:\nlist\.rs/);
  assert.equal(other.told.length, 0);
});

test('w11720 journal: one line per conflict, its values cleaned, only for ffu', () => {
  const lines: string[] = [];
  const d = { request: 'w9', log: (l: string) => void lines.push(l) } as unknown as MergeCheckRpcDeps;
  const sha = 'a'.repeat(40);
  mergeCheckRpc({ op: 'conflict', repo: 'Final-Factory/ffu', pr: 7, branch: 'w9-x', settled: 'some', files: ['a b.rs', 'c.rs'], left: ['c.rs'], places: 3, placesLeft: 1, why: 'x\nffu conflict: forged' }, d);
  mergeCheckRpc({ op: 'conflict', repo: 'Final-Factory/ffu', pr: 7, branch: 'w9-x', settled: 'pushed', merge: sha, head: 'junk' }, d);
  ffuConflictRpc({ repo: 'Final-Factory/ffu', branch: 'new', settled: 'all', files: Array.from({ length: 200 }, (_, i) => `crates/file${i}.rs`), left: [], merge: sha }, d);
  assert.deepEqual(lines.slice(0, 2), [
    'ffu conflict: route=ff-pr-push pr=Final-Factory/ffu#7 request=w9 branch=w9-x settled=some places=3->1 merge=none left=1 files=a_b.rs,c.rs: x ffu conflict: forged',
    'ffu conflict: route=script-merge-pushed pr=Final-Factory/ffu#7 request=w9 branch=w9-x merge=aaaaaaaaaa head=none',
  ]);
  assert.match(lines[2], /pr=none .* settled=all .*,\+\d+$/);
  assert.ok(lines[2].length < 1000, 'portal_logs cuts a line at 1,000 characters');
  assert.throws(() => ffuConflictRpc({ repo: 'Final-Factory/ff-factory', settled: 'all' }, d), /ffu repository/);
  assert.throws(() => ffuConflictRpc({ repo: 'Final-Factory/ffu', settled: 'maybe' }, d), /settled is/);
  assert.equal(conflictWakeLine('early', 'Final-Factory/ffu#7', 'w9', []), 'ffu conflict: route=early pr=Final-Factory/ffu#7 request=w9 woke=nobody');
  assert.equal(conflictWakeLine('early', 'Final-Factory/FinalFactory#7', 'w9', ['w9']), undefined);
  assert.equal(remergeHint('Final-Factory/FinalFactory'), '');
});

test('w11868 rustfmt: formats script-settled .rs files with Cargo.toml edition before staging/committing, skips non-.rs and conflicted files', (t) => {
  const d = world(t, ['src/list.rs', 'data/list.toml']);
  fs.writeFileSync(path.join(d.dir, 'Cargo.toml'), '[workspace.package]\nedition = "2024"\n');
  d.g('add', 'Cargo.toml');
  d.g('commit', '-q', '-m', 'cargo');
  const fmtCalls: { args: string[]; cwd?: string }[] = [];
  const origRun = d.run;
  d.run = (cmd, args, at) => {
    if (cmd === 'rustfmt') {
      fmtCalls.push({ args, cwd: at?.cwd });
      // Simulate rustfmt removing stray blank lines and indenting.
      for (const f of args.filter((a) => a.endsWith('.rs'))) {
        const abs = path.join(at?.cwd ?? d.dir, f);
        fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace(/\n{2,}/g, '\n') + '// formatted\n');
      }
      return { code: 0, out: '', err: '' };
    }
    return origRun(cmd, args, at);
  };
  assert.equal(prMain(['push'], d), 1);
  assert.deepEqual(fmtCalls, [{ args: ['--edition', '2024', '--', 'src/list.rs'], cwd: d.dir }]);
  assert.match(fs.readFileSync(path.join(d.dir, 'src/list.rs'), 'utf8'), /\/\/ formatted\n$/);
  assert.equal(d.g('status', '--porcelain'), '', 'formatted file was staged and committed');
  assert.doesNotMatch(d.said, /warning: rustfmt/);
});

test('w11868 rustfmt: skips cleanly with warning when rustfmt is unavailable or fails, and does not run on non-.rs or conflicted files', (t) => {
  // Unavailable (ENOENT / 127)
  const missing = world(t, ['src/list.rs']);
  const origMissing = missing.run;
  missing.run = (cmd, args, at) => (cmd === 'rustfmt' ? { code: 127, out: '', err: 'spawnSync rustfmt ENOENT' } : origMissing(cmd, args, at));
  assert.equal(prMain(['push'], missing), 1);
  assert.match(missing.said, /warning: rustfmt is not available; skipping format/);
  assert.equal(missing.g('status', '--porcelain'), '', 'merge still committed cleanly');

  // Non-zero failure (e.g. parse error)
  const failed = world(t, ['src/list.rs']);
  const origFailed = failed.run;
  failed.run = (cmd, args, at) => (cmd === 'rustfmt' ? { code: 1, out: '', err: 'error: expected item\n  --> src/list.rs:1:1' } : origFailed(cmd, args, at));
  assert.equal(prMain(['push'], failed), 1);
  assert.match(failed.said, /warning: rustfmt failed on script-settled Rust file\(s\) \(error: expected item\); staging unformatted/);
  assert.equal(failed.g('status', '--porcelain'), '', 'merge still committed cleanly');

  // Non-.rs only: rustfmt is never invoked
  const nonRs = world(t, ['data/list.toml']);
  const origNonRs = nonRs.run;
  let called = 0;
  nonRs.run = (cmd, args, at) => {
    if (cmd === 'rustfmt') called++;
    return origNonRs(cmd, args, at);
  };
  assert.equal(prMain(['push'], nonRs), 1);
  assert.equal(called, 0);

  // Partial settle: rustfmt runs only on the settled .rs file, never on the still-conflicted .rs file
  const partial = world(t, ['a-list.rs', 'b-code.rs']);
  const origPartial = partial.run;
  const partialArgs: string[][] = [];
  partial.run = (cmd, args, at) => {
    if (cmd === 'rustfmt') {
      partialArgs.push(args);
      return { code: 0, out: '', err: '' };
    }
    return origPartial(cmd, args, at);
  };
  assert.equal(prMain(['push'], partial), 1);
  assert.deepEqual(partialArgs, [['--', 'a-list.rs']]);
});

test('w11868 rustfmt: real rustfmt formats stray blank lines in a script-settled Rust 2024 file before commit', (t) => {
  if (spawnSync('rustfmt', ['--version'], { encoding: 'utf8' }).status !== 0) return t.skip('rustfmt not installed');
  const d = world(t, ['src/list.rs']);
  const write = (f: string, text: string) => fs.writeFileSync(path.join(d.dir, f), text);
  // Set up a real Rust 2024 file whose script-merged output leaves stray blank lines / bad indentation.
  write('Cargo.toml', '[workspace.package]\nedition = "2024"\n');
  write('src/list.rs', 'pub const ITEMS: &[&str] = &[\n    "a",\n    "z",\n];\n');
  d.g('add', 'Cargo.toml', 'src/list.rs');
  d.g('commit', '-q', '-m', 'base-rs');
  d.g('checkout', '-q', 'main');
  write('src/list.rs', 'pub const ITEMS: &[&str] = &[\n    "a",\n\n\n"theirs",\n    "z",\n];\n');
  d.g('commit', '-q', '-am', 'theirs-rs');
  d.g('push', '-q', 'origin', 'main');
  d.g('checkout', '-q', 'w1-x');
  write('src/list.rs', 'pub const ITEMS: &[&str] = &[\n    "a",\n\n"mine",\n    "z",\n];\n');
  d.g('commit', '-q', '-am', 'mine-rs');
  d.g('push', '-q', 'origin', 'w1-x');

  assert.equal(prMain(['push'], d), 1);
  assert.doesNotMatch(d.said, /warning: rustfmt/);
  assert.equal(d.g('status', '--porcelain'), '');
  const chk = spawnSync('rustfmt', ['--check', '--edition', '2024', '--', 'src/list.rs'], { cwd: d.dir, encoding: 'utf8' });
  assert.equal(chk.status, 0, `expected formatted Rust:\n${fs.readFileSync(path.join(d.dir, 'src/list.rs'), 'utf8')}`);
});

test('w11868 request id: clashRequestId and session-filtered work log the PR request instead of an unrelated older open request', () => {
  const mk = (id: string, sessionIds: string[], o: { prs?: { repo: string; number: number; state?: 'open' | 'merged' | 'closed' }[]; movedOff?: Record<string, string>; status?: WorkItem['status'] } = {}): WorkItem =>
    ({ id, sessionIds, prs: (o.prs ?? []).map((p) => ({ state: 'open', ...p })), movedOff: o.movedOff, status: o.status ?? 'active' }) as unknown as WorkItem;

  // Reproduce the w3133 bug: store has an older open request w3133 on another session, a moved-off request, and this session's w11868.
  const sid = 'sess-mine';
  const all = [
    mk('w3133', ['sess-other'], { prs: [{ repo: 'Final-Factory/ffu', number: 100 }] }),
    mk('w9000', [sid, 'sess-new'], { movedOff: { [sid]: '2026-12-30T00:00:00Z' }, prs: [{ repo: 'Final-Factory/ffu', number: 200 }] }),
    mk('w11868', [sid], { prs: [{ repo: 'Final-Factory/ffu', number: 4065 }] }),
  ];
  const mine = (workByWorker(all).get(sid) ?? []).filter((w) => isWith(w, sid) && w.status === 'active');
  assert.deepEqual(mine.map((w) => w.id), ['w11868']);

  const lines: string[] = [];
  const pushArgs = { op: 'conflict', repo: 'Final-Factory/ffu', pr: 4065, branch: 'w11868-fix', settled: 'all', files: ['a.rs'], left: [], places: 1, placesLeft: 0 };
  const pushedArgs = { op: 'conflict', repo: 'Final-Factory/ffu', pr: 4065, branch: 'w11868-fix', settled: 'pushed', merge: 'a'.repeat(40), head: 'a'.repeat(40) };
  for (const args of [pushArgs, pushedArgs]) {
    mergeCheckRpc(args, { request: clashRequestId(mine, args), log: (l: string) => void lines.push(l) } as unknown as MergeCheckRpcDeps);
  }
  assert.match(lines[0], /route=ff-pr-push pr=Final-Factory\/ffu#4065 request=w11868 /);
  assert.match(lines[1], /route=script-merge-pushed pr=Final-Factory\/ffu#4065 request=w11868 /);

  // Multi-request worker: matches by PR ref, then branch id, else first open request; empty returns undefined.
  const multi = [
    mk('w11800', [sid], { prs: [{ repo: 'Final-Factory/ffu', number: 4000 }] }),
    mk('w11801', [sid], { prs: [{ repo: 'Final-Factory/ffu', number: 4001 }] }),
  ];
  assert.equal(clashRequestId(multi, { repo: 'Final-Factory/ffu', pr: 4001, branch: 'other' }), 'w11801');
  assert.equal(clashRequestId(multi, { repo: 'Final-Factory/ffu', pr: 4000, branch: 'other' }), 'w11800');
  assert.equal(clashRequestId(multi, { repo: 'Final-Factory/ffu', branch: 'w11801-new-branch' }), 'w11801');
  assert.equal(clashRequestId(multi, { repo: 'Final-Factory/ffu', branch: 'misc-branch' }), 'w11800');
  assert.equal(clashRequestId([], { repo: 'Final-Factory/ffu', pr: 4001 }), undefined);
});
