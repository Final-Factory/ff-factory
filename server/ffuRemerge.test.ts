import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prMain, type PrDeps, type Ran } from '../machine/prFlow.ts';
import { conflictWakeLine, ffuConflictRpc, remergeHint } from './ffuConflicts.ts';
import { mergeCheckRpc, type MergeCheckRpcDeps } from './staleFiles.ts';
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
