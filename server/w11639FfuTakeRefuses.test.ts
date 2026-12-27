import { at, git } from './ffuSlotsTestKit.ts';
import { commit, commit0, put, read, released, rescue, take, untaken } from './w11639TestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/** w11639: a look or a step of the save that fails refuses the take, with the files as they were. */

// Each look and each step of the save, failing as a timeout or a git that did not start does (127).
const breaks: [string, (args: string[]) => boolean][] = [
  ['the look at the files', (a) => a.includes('status')],
  ['the look at marked files', (a) => a[0] === 'ls-files' && a.includes('-v')],
  ['the look at the stashes', (a) => a.includes('refs/stash')],
  ['the rescue commit', (a) => a.includes('commit')],
  ['the copy to the shared clone', (a) => a[0] === 'fetch' && a.at(-1)!.includes('rescue/')],
  ['the read-back', (a) => a.at(-1)!.endsWith('^{commit}') && a.at(-1)!.includes('rescue/')],
];
for (const [what, hit] of breaks)
  test(`w11639: when ${what} fails, the take is refused, says so, and every file is still there`, (t) => {
    const w = released(t);
    const looks = what === 'the look at the stashes';
    if (!looks) put(w, 'feat.rs', '// edited\n');
    git(['checkout', '-q', '--detach'], w.wt);
    const sha = looks ? commit0(w) : git(['rev-parse', 'HEAD'], w.wt);
    const { error, line } = take(w, undefined, (d) => {
      const real = d.git;
      d.git = (args, ...rest) => (hit(args) ? { code: 127, out: '', err: 'spawnSync git ETIMEDOUT' } : real(args, ...rest));
    });
    assert.ok(error, 'refused');
    assert.match(line, /slot1: not taken, its files left as they were: /);
    untaken(w);
    // a commit made before the failing step holds the edit instead of the files alone: nothing moved off it
    assert.equal(read(w, looks ? 'c.rs' : 'feat.rs'), looks ? 'c' : '// edited\n');
    if (!looks && !/shared clone|read-back/.test(what)) assert.equal(git(['rev-parse', 'HEAD'], w.wt), sha);
  });

test('w11639: when the look for unpushed commits fails, the commit is saved all the same', (t) => {
  const w = released(t);
  git(['checkout', '-q', '--detach'], w.wt);
  const sha = commit0(w);
  const { error, line } = take(w, undefined, (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args[0] === 'log' && args.includes('--remotes') ? { code: 127, out: '', err: 'spawnSync git ETIMEDOUT' } : real(args, ...rest));
  });
  assert.equal(error, undefined);
  assert.equal(rescue(w).sha, sha);
  assert.match(line, /its commits cannot be read .*; saved on rescue\//);
});

test('w11639: a rescue that reads back as another commit refuses the take', (t) => {
  const w = released(t);
  put(w, 'feat.rs', '// edited\n');
  const { error } = take(w, undefined, (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args.at(-1)!.includes('rescue/') && args.at(-1)!.endsWith('^{commit}') ? { code: 0, out: `${'0'.repeat(40)}\n`, err: '' } : real(args, ...rest));
  });
  assert.match(error!.message, /reads back as 00000000.*was not saved/);
  assert.equal(read(w, 'feat.rs'), '// edited\n');
});

test('w11639: a look for the branch that fails is not "no such branch": the local branch keeps its unpushed commits', (t) => {
  const w = released(t);
  put(w, 'more.rs', '1');
  const sha = commit(w, 'not pushed');
  git(['checkout', '-q', '--detach', 'origin/main'], w.wt);
  const { error } = take(w, 'feat', (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args.at(-1) === 'refs/heads/feat' && args[0] === 'rev-parse' ? { code: 127, out: '', err: 'ETIMEDOUT' } : real(args, ...rest));
  });
  assert.match(error!.message, /whether refs\/heads\/feat exists cannot be read/);
  assert.equal(git(['rev-parse', 'feat'], w.wt), sha);
});
