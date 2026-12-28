/** w11194: the closed workers' clones step reaches every clone, across daemon restarts, and an unreadable folder holds it back only while it may matter. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { passLine, whyInShort } from '../machine/closedCloneRescue.ts';
import { CloneLedger, VERDICT_MS } from '../machine/cloneLedger.ts';
import { LATER, git, world } from '../scripts/cleanupTurnsTestKit.ts';

test('w11194: a daemon that starts again before every pass, and stops within one, still gives every clone its turn', async (t) => {
  const w = world(t, ['a', 'b', 'c']);
  const judged: string[] = [];
  // Always out of time, so a pass judges one clone. `a` changes all the while and takes nobody's turn.
  const one = () => {
    fs.writeFileSync(path.join(w.clones[0]!, 'edit.txt'), String(judged.length));
    return w.pass({
      until: 0,
      size: async (dir) => {
        judged.push(path.basename(dir));
        assert.ok(new CloneLedger(w.file).turn(dir, w.d.now!()), 'its turn is on disk before it is over');
        if (judged.length === 1) throw new Error('the daemon stops here');
        return 1;
      },
    });
  };
  assert.match(passLine(await one()), /why they stay: 3: not judged yet/, 'the first was cut off, the others wait');
  for (let i = 1; i < 3; i++) assert.equal((await one()).judged, 1);
  assert.deepEqual([...judged].sort(), ['a', 'b', 'c'], 'three clones, three passes');
  const p = await w.pass();
  assert.equal(p.judged + p.unchanged, 3);
  assert.ok(p.unchanged >= 1 && p.judged >= 1, passLine(p));
  const q = await w.pass({ user: async () => assert.fail('an unchanged clone is not judged') });
  assert.deepEqual([q.clones, q.judged, q.unchanged, q.waiting, q.removed], [3, 0, 3, 0, 0]);
  assert.deepEqual([q.why, q.unknown], [[['its origin is not known to be a private GitHub repository, so its work cannot be pushed there', 3]], undefined], 'the line counts why, for the unchanged ones too');
  w.s.later += VERDICT_MS;
  assert.equal((await w.pass()).judged, 3, 'a verdict counts for six hours');
  for (const c of w.clones) assert.ok(fs.existsSync(path.join(c, '.git')));
});

test('w11194: the reasons in the line of a pass leave out names, sizes and numbers', () => {
  const c = "a closed worker's clone F:\\tmp\\ffa-1\\x (0.10 GB, 2 commits on no remote)";
  for (const [said, short] of [
    [`${c} stays: another clone lives off it (F:\\a b)`, 'another clone lives off it'],
    [`${c} stays: 7 uncommitted changes`, 'N uncommitted changes'],
    [`${c} stays: its work could not be saved: no network; and more`, 'its work could not be saved'],
    [`${c} stays: F:\\a b\\y has work too, and could not be marked to stay`, 'another one with work could not be marked to stay'],
    [`a closed worker's clone x stays for this pass, and is asked again on the next: git did not run`, 'git could not be asked'],
    ['would save to a rescue branch and remove x', 'it would be saved and removed'],
    ['', "nothing in it is on no remote, so the closed workers' own rule decides"],
  ] as const)
    assert.equal(whyInShort(said), short);
});

test('w11194: a verdict no longer counts once the clone, or what proved its work saved, changes', async (t) => {
  const w = world(t, ['a', 'b'], false);
  const [a, b] = w.clones as [string, string];
  const now = Date.now();
  const { cloneStamp } = await import('../machine/cloneLedger.ts');
  const fresh = (at = now, how = 'on', rules?: string) => new CloneLedger(w.file, undefined, rules).fresh(a, at, how);
  const kept = async (by?: string) => {
    const l = new CloneLedger(w.file);
    await l.begin(a, now);
    await l.keep(a, 'said', await cloneStamp(a), now, 'on', { by });
    await l.save();
    assert.equal(await fresh(), true);
  };
  await kept();
  assert.equal(await fresh(now, 'warn'), false, 'made in another mode');
  assert.equal(await fresh(now, 'on', 'others'), false, 'made by other rules');
  assert.equal(new CloneLedger(w.file, undefined, 'others').turn(a, now), now, 'whose turn it was still counts');
  assert.equal(await fresh(now + VERDICT_MS), false);
  assert.equal(await fresh(now - 1), false, 'the clock was put back');
  const head = git(a, 'rev-parse', 'HEAD');
  const put = (p: string, s: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
  const changes: [string, () => void][] = [
    ['a file', () => put(path.join(a, 'new.txt'), 'x')],
    ['a branch', () => put(path.join(a, '.git', 'refs', 'heads', 'side'), `${head}\n`)],
    ['a note deep in its refs', () => put(path.join(a, '.git', 'refs', 'x', 'y', 'z'), `${head}\n`)],
    ['its excludes', () => put(path.join(a, '.git', 'info', 'exclude'), 'secret\n')],
    ['its config', () => git(a, 'config', 'x.y', 'z')],
    ['a stash record', () => put(path.join(a, '.git', 'logs', 'refs', 'stash'), 'x\n')],
    ['a branch of the remote', () => put(path.join(w.remote, 'refs', 'heads', 'other'), `${head}\n`)],
    ['the remote drops its branch', () => fs.rmSync(path.join(w.remote, 'refs', 'heads', 'main'))],
    ['the remote is gone', () => fs.renameSync(w.remote, `${w.remote}-gone`)],
  ];
  for (const [what, change] of changes) {
    await kept();
    change();
    assert.equal(await fresh(), false, what);
  }
  await kept(b);
  fs.renameSync(b, `${b}-gone`);
  assert.equal(await fresh(), false, 'the clone that needed it went');
  const tree = path.join(w.session, 'tree');
  git(a, 'worktree', 'add', '-q', '--detach', tree);
  const seen = [await cloneStamp(tree)];
  put(path.join(a, '.git', 'refs', 'heads', 'more'), `${head}\n`);
  seen.push(await cloneStamp(tree));
  git(tree, 'commit', '-q', '--allow-empty', '-m', 'detached');
  seen.push(await cloneStamp(tree));
  assert.ok(!seen.includes(undefined) && new Set(seen).size === 3, 'a worktree: its own commits, and the branches of the repository it belongs to');
  // What changed while it was judged is not in the verdict.
  const l = new CloneLedger();
  const was = await cloneStamp(a);
  put(path.join(a, 'meanwhile.txt'), 'x');
  await l.keep(a, 'said', was, now, 'on');
  assert.equal(await l.fresh(a, now, 'on'), false);
});

test('w11194: the step asks again about a pushed clone once its remote lost the commit', async (t) => {
  const w = world(t, ['a'], false);
  assert.equal((await w.pass()).judged, 1);
  assert.deepEqual(w.log, [], 'all of it is pushed: another rule takes it');
  assert.equal((await w.pass()).unchanged, 1);
  fs.rmSync(path.join(w.remote, 'refs', 'heads', 'main'));
  assert.equal((await w.pass()).judged, 1);
  assert.match(w.log.join('\n'), /stays/);
  assert.ok(fs.existsSync(path.join(w.clones[0]!, '.git')));
});

test('w11194: a file of verdicts that is damaged, half written or of another version counts as empty', async (t) => {
  const w = world(t, ['a'], false);
  const a = w.clones[0]!;
  const now = Date.now() + LATER;
  await w.pass();
  const good = fs.readFileSync(w.file, 'utf8');
  const entry = JSON.parse(good).clones[a];
  const asks = async (text: string) => {
    fs.writeFileSync(w.file, text);
    const l = new CloneLedger(w.file);
    return [l.turn(a, now + LATER) !== undefined, await l.fresh(a, now + 60_000, 'on')];
  };
  assert.deepEqual(await asks(good), [true, true]);
  const as = (e: unknown, version = 1) => JSON.stringify({ version, clones: { [a]: e } });
  for (const bad of ['', '{', 'null', '[]', '"x"', good.slice(0, good.length / 2), good.replace('"version":1', '"version":2'), '{"version":1}', '{"version":1,"clones":null}', as(null), as('x'), as({ ...entry, turn: 'x' }), as({ ...entry, at: null }), as({ ...entry, stamp: 1 }), as({ ...entry, by: {} }), '\0'.repeat(good.length)])
    assert.deepEqual(await asks(bad), [false, false], bad.slice(0, 60));
  assert.equal((await w.pass()).judged, 1, 'and it is written anew');
  assert.deepEqual(await asks(fs.readFileSync(w.file, 'utf8')), [true, true]);
});
