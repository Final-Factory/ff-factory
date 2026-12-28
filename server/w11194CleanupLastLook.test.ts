/** w11194: what the closed workers' clones step asks again just before a delete, and what a delete cut short leaves. See w11194CleanupTurns.test.ts. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { borrowedBySaid, Borrowers } from './borrowers.ts';
import { putBackClones } from '../machine/closedCloneRescue.ts';
import { SAVED_MARK, hasCleanSuffix } from './renameAway.ts';
import { CloneLedger } from '../machine/cloneLedger.ts';
import { git, pushed, world } from '../scripts/cleanupTurnsTestKit.ts';

test('w11194: a clone that another was made from just before its rename comes back, and a delete cut short asks too', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.install, 'borrower');
  const head = git(a, 'rev-parse', 'HEAD');
  let asks = 0;
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  const p = await w.pass({ ...push, user: async () => (++asks === 2 && git(w.install, 'clone', '-q', '--shared', a, b), undefined) });
  assert.deepEqual([asks, p.removed], [2, 0], w.log.join('\n'));
  assert.equal(git(b, 'rev-parse', 'HEAD'), head);
  git(b, 'cat-file', '-e', head);
  assert.ok(!fs.existsSync(path.join(a, '.git', SAVED_MARK)));
  assert.match(w.log.join('\n'), /another clone borrows its git objects/);
  // The daemon stopped within the delete, and somebody made a clone from it under the name it had then.
  const doomed = `${a}.ffclean-1`;
  const alternates = path.join(b, '.git', 'objects', 'info', 'alternates');
  const from = (dir: string) => fs.writeFileSync(alternates, `${path.join(dir, '.git', 'objects').replace(/\\/g, '/')}\n`);
  fs.writeFileSync(path.join(a, '.git', SAVED_MARK), '');
  fs.renameSync(a, doomed);
  from(doomed);
  await w.pass(push);
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), (l) => w.log.push(l));
  assert.ok(fs.existsSync(doomed) && !fs.existsSync(a), w.log.join('\n'));
  git(b, 'cat-file', '-e', head);
  // One made from it before, by a link on the way to it, has it again once it has its own name.
  const link = path.join(w.root, 'link');
  fs.symlinkSync(w.session, link, 'junction');
  from(path.join(link, 'a'));
  assert.ok((await new Borrowers({ roots: () => [w.install] }).of(doomed, a))?.by.length, 'it is seen while its lender has another name');
  await w.pass(push);
  assert.ok(!fs.existsSync(doomed), w.log.join('\n'));
  git(b, 'cat-file', '-e', head);
  await w.pass(push);
  assert.ok(fs.existsSync(a), w.log.join('\n'));
  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  await w.pass(push);
  assert.ok(!fs.existsSync(doomed) && !fs.existsSync(a), `with nobody borrowing it goes: ${w.log.join('\n')}`);
});

test('w11194: a clone whose daemon stopped after the rename, or edited just before it, is never deleted on its mark', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const doomed = `${a}.ffclean-1`;
  const cut = () => (fs.writeFileSync(path.join(a, '.git', SAVED_MARK), ''), fs.renameSync(a, doomed));
  cut();
  fs.writeFileSync(path.join(doomed, 'new.txt'), 'written since');
  fs.mkdirSync(a);
  await w.pass();
  assert.ok(fs.existsSync(path.join(doomed, 'new.txt')), 'its name is taken');
  fs.rmdirSync(a);
  await w.pass();
  assert.equal(fs.readFileSync(path.join(a, 'new.txt'), 'utf8'), 'written since');
  assert.ok(!fs.existsSync(doomed) && !fs.existsSync(path.join(a, '.git', SAVED_MARK)));
  // Its worker starts before the next pass.
  cut();
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), () => {});
  assert.ok(fs.existsSync(path.join(a, 'new.txt')) && !fs.existsSync(doomed));
  // An edit below the top level while the processes are listed.
  const deep = path.join(a, 'src', 'deep.txt');
  fs.mkdirSync(path.dirname(deep));
  fs.writeFileSync(deep, 'old');
  let asks = 0;
  const p = await w.pass({ isPrivate: async () => true, lfs: async () => true, rescue: async (dir) => pushed(dir), user: async () => (++asks === 2 && fs.writeFileSync(deep, 'an hour of work'), undefined) });
  assert.deepEqual([asks, p.removed], [2, 0], w.log.join('\n'));
  assert.equal(fs.readFileSync(deep, 'utf8'), 'an hour of work');
});

test('w11194: a lender stays for a borrower that waits under the name of a cut-short delete, and a worker never gets half a clone', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.session, 'b');
  const doomed = `${b}.ffclean-1`;
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  git(w.session, 'clone', '-q', '--shared', a, b);
  fs.writeFileSync(path.join(b, '.git', SAVED_MARK), '');
  fs.renameSync(b, doomed);
  fs.mkdirSync(b); // its name is taken
  await w.pass(push);
  assert.ok(fs.existsSync(a), w.log.join('\n'));
  git(doomed, 'cat-file', '-e', 'HEAD');
  fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 5 });
  // Its worker starts while the pass takes its last look: it waits for the pass, which goes on to the delete.
  const borrowers = new Borrowers({ roots: () => [w.install] });
  const of = borrowers.of.bind(borrowers);
  const order: string[] = [];
  let back: Promise<void> | undefined;
  borrowers.of = async (p, was) => {
    if (was) {
      back = putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), (l) => order.push(l)).then(() => void order.push('started'));
      await new Promise((r) => setTimeout(r, 1500));
      order.push('looked');
    }
    return of(p, was);
  };
  const p = await w.pass({ ...push, borrowers });
  await back;
  assert.equal(p.removed, 1, w.log.join('\n'));
  assert.deepEqual(order, ['looked', 'started']);
  assert.ok(!fs.existsSync(a));
});

test('w11194: what ff-leftovers is told of a borrower follows it through its rename and back', async (t) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  const b = path.join(w.install, 'tmp', 'ffa-1b2c3d4e', 'b');
  git(w.install, 'clone', '-q', '--shared', a, b);
  const borrowers = new Borrowers({ roots: () => [w.install] });
  const kept = async () => assert.match((await borrowedBySaid(w.session, borrowers.said)) ?? 'DELETE', /another clone borrows/);
  await borrowers.repos();
  await kept();
  const doomed = `${b}.ffclean-1`;
  fs.writeFileSync(path.join(b, '.git', SAVED_MARK), '');
  fs.renameSync(b, doomed);
  borrowers.moved(b, doomed);
  await kept();
  await putBackClones(path.dirname(b), borrowers, () => {});
  assert.ok(fs.existsSync(b));
  await kept();
});

test('w11194: what is left of a delete that stopped halfway never gets its name back', async (t: TestContext) => {
  const w = world(t, ['a']);
  const a = w.clones[0]!;
  fs.writeFileSync(path.join(a, 'one.txt'), '1');
  const push = { isPrivate: async () => true, lfs: async () => true, rescue: async (dir: string) => pushed(dir) };
  const rm = fs.promises.rm;
  const m = t.mock.method(fs.promises, 'rm', (async (p: string, o: object) => {
    if (!hasCleanSuffix(p)) return rm(p, o);
    fs.rmSync(path.join(p, 'one.txt'));
    throw Object.assign(new Error('EIO: stopped'), { code: 'EIO' });
  }) as typeof fs.promises.rm);
  await w.pass(push);
  m.mock.restore();
  const left = fs.readdirSync(w.session).filter(hasCleanSuffix);
  assert.equal(left.length, 1, w.log.join('\n'));
  await putBackClones(w.session, new Borrowers({ roots: () => [w.install] }), () => {});
  await w.pass(push);
  assert.ok(!fs.existsSync(a), 'its worker is not given half a clone');
  assert.match(w.log.join('\n'), /what is left of a delete/);
});

test('w11194: a refused push is not tried again on every pass, and a lender goes once its borrower went', async (t) => {
  const w = world(t, ['a', 'o', 'x']);
  const [a, o, x] = w.clones as [string, string, string];
  let pushes = 0;
  const on = { isPrivate: async () => true, lfs: async () => true };
  const refuse = { ...on, rescue: async (dir: string) => (pushes++, { ...pushed(dir), rescue: { ...pushed(dir).rescue, pushed: false, why: 'refused' } }) };
  for (let i = 0; i < 2; i++) await w.pass(refuse);
  assert.equal(pushes, 3, 'once for each clone');
  fs.writeFileSync(path.join(x, 'new.txt'), 'x');
  await w.pass(refuse);
  assert.equal(pushes, 4, 'a changed one is tried again');
  // x first, so that what o needs is read before o goes; then o, which borrows from a; then a.
  fs.writeFileSync(path.join(o, '.git', 'objects', 'info', 'alternates'), `${path.join(a, '.git', 'objects').replace(/\\/g, '/')}\n`);
  const l = new CloneLedger(w.file);
  for (const [i, c] of [x, o, a].entries()) await l.begin(c, w.d.now!() - 5000 + i * 1000);
  const p = await w.pass({ ...on, rescue: async (dir) => pushed(dir) });
  assert.equal(p.removed, 3, w.log.join('\n'));
});
