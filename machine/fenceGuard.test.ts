/** w11555: every fs call of a light child that changes a run's folder is made inside the fence, on the real fence of each OS. */
import assert from 'node:assert/strict';
import fs, { writeFileSync as named } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { base, fenced, launchOf } from './fencedTestKit.ts';

const code = (fn: () => unknown): string => {
  try {
    fn();
    return 'done';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const later = async (p: Promise<unknown>): Promise<string> => p.then(() => 'done', (e: { code?: string }) => e.code ?? String(e));
const lies = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

test('the plain fs calls work on in a folder the runs write, each with its own answer', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  const at = (...p: string[]) => path.join(f.inside, ...p);

  assert.equal(fs.mkdirSync(at('a', 'b'), { recursive: true }), at('a'), 'the first folder it made');
  assert.equal(fs.mkdirSync(at('a', 'b'), { recursive: true }), undefined);
  assert.equal(code(() => fs.mkdirSync(at('a'))), 'EEXIST');
  fs.writeFileSync(at('a', 't'), 'text é\n');
  fs.appendFileSync(at('a', 't'), 'more');
  assert.equal(fs.readFileSync(at('a', 't'), 'utf8'), 'text é\nmore');
  named(at('a', 'n'), Buffer.from([0, 255, 10]));
  assert.deepEqual([...fs.readFileSync(at('a', 'n'))], [0, 255, 10], 'an import by name goes the same way');
  assert.equal(code(() => fs.writeFileSync(at('a', 'n'), 'x', { flag: 'wx' })), 'EEXIST');
  const big = 'x'.repeat(3_000_000);
  fs.writeFileSync(at('big'), big);
  assert.equal(fs.statSync(at('big')).size, big.length);
  fs.renameSync(at('big'), at('large'));
  fs.truncateSync(at('large'), 5);
  assert.equal(fs.readFileSync(at('large'), 'utf8'), 'xxxxx');
  const when = new Date(1_600_000_000_000);
  fs.utimesSync(at('large'), when, when);
  assert.equal(fs.statSync(at('large')).mtimeMs, when.getTime());
  const made = fs.mkdtempSync(at('t-'));
  assert.ok(made.startsWith(at('t-')) && fs.statSync(made).isDirectory());
  assert.equal(code(() => fs.rmdirSync(at('a'))), 'ENOTEMPTY');
  assert.equal(code(() => fs.unlinkSync(at('none'))), 'ENOENT');
  fs.rmSync(at('none'), { force: true });
  fs.rmSync(at('a'), { recursive: true });
  assert.equal(lies(at('a')), false);

  await fs.promises.mkdir(at('p'));
  await Promise.all(Array.from({ length: 50 }, (_, i) => fs.promises.writeFile(at('p', String(i)), String(i))));
  assert.equal(fs.readdirSync(at('p')).length, 50);
  assert.equal(await later(fs.promises.unlink(at('p', 'no'))), 'ENOENT');
  assert.equal(await new Promise((r) => fs.unlink(at('p', 'no'), (e) => r(e?.code))), 'ENOENT');
  assert.equal(await new Promise((r) => fs.unlink(at('p', '1'), (e) => r(e))), null);
  assert.equal(lies(at('p', '1')), false);

  // A source only this process may read is opened here.
  const own = path.join(f.outside, 'own');
  fs.writeFileSync(own, 'own');
  fs.copyFileSync(own, at('copy'));
  await fs.promises.copyFile(own, at('copy2'));
  assert.deepEqual([fs.readFileSync(at('copy'), 'utf8'), fs.readFileSync(at('copy2'), 'utf8')], ['own', 'own']);
  assert.equal(code(() => fs.copyFileSync(own, at('copy'), fs.constants.COPYFILE_EXCL)), 'EEXIST');
});

test("a link a run put in the way leads no fs call out of the fence, and no file is opened for writing there", async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const kept = path.join(f.outside, 'kept');
  fs.writeFileSync(kept, 'kept');
  const link = path.join(f.inside, 'link');
  fs.symlinkSync(f.outside, link, 'junction');
  const mine = path.join(f.inside, 'mine');
  fs.writeFileSync(mine, 'mine');
  const said: string[] = [];
  const undo = guardFiles((l) => said.push(l));
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  const to = path.join(link, 'kept');
  const now = new Date();
  const calls: [string, unknown[]][] = [
    ['writeFile', [to, 'x']], ['appendFile', [to, 'x']], ['truncate', [to, 0]], ['mkdir', [path.join(link, 'new', 'er'), { recursive: true }]],
    ['mkdtemp', [path.join(link, 't-')]], ['rm', [to, { force: true }]], ['unlink', [to]],
    // Landlock has no rule for these two: a run can do them to the account's files itself.
    ...(process.platform === 'linux' ? [] : ([['chmod', [to, 0o400]], ['utimes', [to, now, now]]] as [string, unknown[]][])),
    ['rename', [to, path.join(f.inside, 'got')]], ['rename', [mine, path.join(link, 'mine')]], ['copyFile', [mine, to]], ['copyFile', [kept, path.join(link, 'c')]],
    ['cp', [mine, path.join(link, 'c')]], ['symlink', [mine, path.join(link, 's')]],
  ];
  const plain = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const promised = fs.promises as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const before = fs.statSync(kept);
  for (const [fn, args] of calls) {
    assert.notEqual(code(() => plain[`${fn}Sync`](...args)), 'done', `${fn}Sync`);
    assert.notEqual(await later(promised[fn](...args)), 'done', fn);
  }
  for (const flags of ['w', 'a', 'r+', 'wx', fs.constants.O_WRONLY | fs.constants.O_CREAT]) {
    assert.equal(code(() => fs.openSync(mine, flags)), 'EPERM', String(flags));
    assert.equal(await later(fs.promises.open(mine, flags)), 'EPERM', String(flags));
  }
  assert.equal(await new Promise((r) => fs.open(mine, 'w', (e) => r(e?.code))), 'EPERM');
  assert.equal(code(() => fs.createWriteStream(mine)), 'EPERM');
  assert.equal(said.length > 0, true);
  fs.closeSync(fs.openSync(mine, 'r'));
  assert.deepEqual(fs.readdirSync(f.outside), ['kept']);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'kept');
  assert.deepEqual([fs.statSync(kept).mode, fs.statSync(kept).mtimeMs], [before.mode, before.mtimeMs]);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
  // The daemon's own places are its own.
  fs.writeFileSync(path.join(f.outside, 'own'), 'x');
  fs.closeSync(fs.openSync(path.join(f.outside, 'own'), 'a'));
});

test('with no fence to be had nothing is changed where the runs write; without a launcher all is as ever', async (t) => {
  const root = tmpDir('w11555-guard-', t);
  const dir = path.join(root, 'sandboxes', 'a');
  fs.mkdirSync(dir, { recursive: true });
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  fs.writeFileSync(path.join(dir, 'x'), '1');
  const l = launchOf(base({ root, linux: [] }));
  setGitLauncher(() => ({ open: l.open, shut: l.shut, refuse: 'none yet' }));
  assert.notEqual(code(() => fs.writeFileSync(path.join(dir, 'x'), '2')), 'done');
  assert.notEqual(await later(fs.promises.rm(path.join(dir, 'x'))), 'done');
  fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon', 'x'), 'own');
  for (const cmd of ['no-such-program', process.execPath]) {
    // One that does not start, and one that ends at once.
    setGitLauncher(() => ({ ...l, cmd, pre: cmd === process.execPath ? ['-e', 'process.exit(3)', '--'] : [] }));
    for (let i = 0; i < 3; i++) assert.equal(code(() => fs.writeFileSync(path.join(dir, 'x'), '2')), 'EIO', cmd);
    assert.equal(await later(fs.promises.writeFile(path.join(dir, 'x'), '2')), 'EIO', cmd);
  }
  setGitLauncher(undefined);
  assert.equal(fs.readFileSync(path.join(dir, 'x'), 'utf8'), '1');
  fs.rmSync(dir, { recursive: true });
});
