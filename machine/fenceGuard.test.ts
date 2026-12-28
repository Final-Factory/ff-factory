/** w11555: every fs call of a light child that changes a run's folder is made inside the fence, on the real fence of each OS. */
import assert from 'node:assert/strict';
import fs, { writeFileSync as named } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { fenceCold, guardFiles, warmFence } from '../server/fenceGuard.ts';
import { offLoop, quickLook } from '../server/fsChecks.ts';
import { pinnedOps } from '../server/fsLink.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { inPlaceMask, scrubInPlace } from '../server/scrubInPlace.ts';
import type { SessionHandle } from '../server/sessions.ts';
import { trimTranscript } from '../server/transcriptTrim.ts';
import { tmpDir } from '../server/testTmp.ts';
import { Daemon, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { base, fenced, launchOf } from './fencedTestKit.ts';
import { leftFiles, removeLeft } from './gitLeftFiles.ts';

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

test('w11567: the helper is started off the loop, and the *Sync calls after it find it running', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const cwd = path.join(f.inside, 'agent1'); // the folder they stand in is itself open on a Mac alone
  assert.equal(fenceCold(cwd), false, 'an unguarded process has no helper to wait for');
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  assert.equal(fenceCold(cwd), true);
  assert.equal(fenceCold(f.outside), false, 'its own folder needs none');
  let turns = 0;
  const loop = setInterval(() => turns++, 1);
  await warmFence(cwd);
  clearInterval(loop);
  assert.ok(turns > 0, 'the loop went on meanwhile');
  assert.equal(fenceCold(cwd), false);
  const at = path.join(f.inside, 'note');
  fs.writeFileSync(at, 'x');
  assert.equal(fs.readFileSync(at, 'utf8'), 'x');

  // A fence that cannot start is said by the call itself.
  setGitLauncher(undefined);
  undo();
  guardFiles();
  setGitLauncher(() => ({ ...f.launch, cmd: path.join(f.outside, 'no-such-program') }) as typeof f.launch);
  await warmFence(cwd);
  assert.equal(fenceCold(cwd), true);
  assert.notEqual(code(() => fs.writeFileSync(at, 'y')), 'done');
});

test('w11567: a daemon delivers a message once the fence runs, in the order they came, and at once when it runs already', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const root = path.dirname(f.inside);
  const started: string[] = [];
  const cwd = path.join(f.inside, 'agent1');
  const d = new Daemon(
    withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), claude: 'definitely-not-a-claude-binary', maxEventsFile: null } as DaemonConfig),
    (info) => ({ info, live: false, send: (text: string) => void started.push(`${text} ${fenceCold(cwd) ? 'cold' : 'warm'}`), stop() {}, interrupt: async () => {} }) as unknown as SessionHandle,
    { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as unknown as Probes,
  );
  const x = d as unknown as { send(m: unknown): void; out(m: unknown): void; onMessage(m: unknown): void; sending: Map<string, Promise<void>>; runPlace(): undefined };
  const sent: { type: string }[] = [];
  x.send = x.out = (m) => void sent.push(m as never);
  // Which folder a run may have is portalValues.test.ts's to say.
  x.runPlace = () => undefined;
  t.after(() => d.shutdown());
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  const say = (text: string) => x.onMessage({ type: 'send', info: { id: '90169263', kind: 'standing', title: 'a', status: 'idle', pendingPermissions: [] }, lastSeq: 0, spec: { cwd, append: '', mcp: {} }, text, from: 'human' });
  say('one');
  say('two');
  assert.deepEqual(started, [], 'the fence starts first');
  while (x.sending.size) await Promise.all(x.sending.values());
  assert.deepEqual(started, ['one warm', 'two warm'], JSON.stringify(sent));
  say('three');
  assert.equal(started.at(-1), 'three warm', 'no wait while it runs');
});

test("a link a run put in the way leads no fs call out of the fence, and no plain open for writing there", async (t) => {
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

test('the fence itself does the work on a path judged by its whole way', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const kept = path.join(f.outside, 'kept');
  fs.writeFileSync(kept, 'kept');
  const link = path.join(f.outside, 'way');
  fs.symlinkSync(f.inside, link, 'junction');
  fs.symlinkSync(f.outside, path.join(f.inside, 'on'), 'junction');
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  fs.writeFileSync(path.join(link, 'a'), '1');
  await fs.promises.appendFile(path.join(link, 'a'), '2');
  await fs.promises.rename(path.join(link, 'a'), path.join(link, 'b'));
  assert.equal(fs.readFileSync(path.join(f.inside, 'b'), 'utf8'), '12');
  const to = path.join(link, 'on', 'kept');
  assert.notEqual(code(() => fs.writeFileSync(to, 'x')), 'done');
  assert.notEqual(await later(fs.promises.writeFile(to, 'x')), 'done');
  assert.notEqual(await later(fs.promises.rm(to)), 'done');
  assert.equal(fs.readFileSync(kept, 'utf8'), 'kept');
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
  // A copy whose program ended is over, though one it started still holds its pipe (Windows' Low node leaves such).
  const stay = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }).unref()";
  setGitLauncher(() => ({ ...l, cmd: process.execPath, pre: ['-e', stay, '--'] }));
  const t0 = Date.now();
  await fs.promises.copyFile(path.join(root, 'daemon', 'x'), path.join(dir, 'y'));
  assert.ok(Date.now() - t0 < 12_000, `${Date.now() - t0} ms`);
  setGitLauncher(undefined);
  assert.equal(fs.readFileSync(path.join(dir, 'x'), 'utf8'), '1');
  fs.rmSync(dir, { recursive: true });
});

test('a file opened for writing in a run folder is held open inside the fence', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  fs.symlinkSync(f.outside, path.join(f.inside, 'way'), 'junction'); // Windows lets no Low process make one
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  const p = path.join(f.inside, 'open');
  const h = await fs.promises.open(p, 'wx+', 0o600);
  const big = Buffer.alloc(9_000_000, 'ab');
  await h.writeFile(big);
  assert.deepEqual(await h.write(Buffer.from('xXYx'), 1, 2, 4), { bytesWritten: 2, buffer: Buffer.from('xXYx') });
  await h.sync();
  const st = await h.stat();
  assert.ok(st.isFile() && st.size === big.length && st.ino === fs.statSync(p).ino);
  const b = Buffer.alloc(6);
  assert.equal((await h.read(b, 1, 4, 3)).bytesRead, 4);
  assert.equal(b.toString('latin1'), '\0bXYa\0');
  assert.throws(() => h.fd, { code: 'EPERM' });
  await h.truncate(5);
  await h.close();
  await h.close();
  assert.equal(await later(h.write('x')), 'EBADF');
  assert.equal(fs.readFileSync(p, 'utf8'), 'ababX');
  assert.equal(await later(fs.promises.open(p, 'wx')), 'EEXIST');
  assert.equal(await later(fs.promises.open(path.join(f.inside, 'none', 'x'), 'w')), 'ENOENT');

  // Through a link a run put there: nothing outside is opened or made.
  const mine = path.join(f.outside, 'mine');
  fs.writeFileSync(mine, 'mine');
  for (const [name, flags] of [['mine', 'r+'], ['mine', 'w'], ['new', 'w'], ['new', 'a']] as const) assert.match(await later(fs.promises.open(path.join(f.inside, 'way', name), flags)), /^E(PERM|ACCES)$/);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
  assert.ok(!lies(path.join(f.outside, 'new')));
});

test('masking a transcript, cutting one and the pinned writes change the run file and nothing through its link', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  fs.symlinkSync(f.outside, path.join(f.inside, 'way'), 'junction'); // Windows lets no Low process make one
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  const secret = 'sk-secret-value-123';
  const m = { re: new RegExp(secret, 'g'), maxLen: secret.length };
  const line = `{"a":"${secret}"}\n`;
  const said = path.join(f.inside, 'said.jsonl');
  const theirs = path.join(f.outside, 'theirs.jsonl');
  for (const p of [said, theirs]) fs.writeFileSync(p, line + line);
  assert.equal((await scrubInPlace(said, m)).count, 2);
  assert.equal(fs.readFileSync(said, 'utf8'), (line + line).replaceAll(secret, inPlaceMask(secret.length).toString()));
  assert.match(await later(scrubInPlace(path.join(f.inside, 'way', 'theirs.jsonl'), m)), /^E(PERM|ACCES)$/);
  assert.equal(fs.readFileSync(theirs, 'utf8'), line + line);

  const boundary = '{"type":"system","subtype":"compact_boundary"}\n';
  const talk = path.join(f.inside, 'talk.jsonl');
  fs.writeFileSync(talk, `{"old":1}\n${boundary}{"mid":1}\n${boundary}{"new":1}\n`);
  const cut = await trimTranscript(talk, fs.statSync(talk).size, async () => undefined);
  assert.ok(typeof cut === 'object', String(cut));
  assert.ok(!fs.readFileSync(talk, 'utf8').includes('"old"'));

  await pinnedOps(f.inside, path.join(f.inside, 'notes'), { make: true, timeoutMs: 60_000 }, [{ op: 'write', name: 'n', text: 'kept' }]);
  assert.equal(fs.readFileSync(path.join(f.inside, 'notes', 'n'), 'utf8'), 'kept');
});

test("a check thread's file calls go into the fence as well (w10397, w11127)", async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const out = path.join(f.outside, 'out');
  fs.mkdirSync(out);
  fs.mkdirSync(path.join(f.inside, 'evil', 'ffu-sandboxes'), { recursive: true });
  fs.mkdirSync(path.join(f.inside, 'good', 'ffu-sandboxes', 'build-gate'), { recursive: true });
  // What a run could plant between the thread's look and its write.
  fs.symlinkSync(out, path.join(f.inside, 'evil', 'ffu-sandboxes', 'build-gate'), 'junction');
  fs.symlinkSync(out, path.join(f.inside, 'way'), 'junction');
  const undo = guardFiles();
  // The threads' helpers would run on for a minute, and Windows removes no folder whose node still runs.
  t.after(async () => {
    setGitLauncher(undefined);
    undo();
    await stopLanesForTests();
  });
  setGitLauncher(() => f.launch);
  assert.equal(await quickLook('writeClaim', path.join(f.inside, 'good'), 7, 12, Date.now()), true);
  assert.deepEqual(fs.readdirSync(path.join(f.inside, 'good', 'ffu-sandboxes', 'build-gate')), ['claim-7']);
  assert.equal(await quickLook('writeClaim', path.join(f.inside, 'evil'), 7, 12, Date.now()), false);
  await offLoop('ensureOwnDir', path.join(f.inside, 'own'));
  assert.ok(fs.statSync(path.join(f.inside, 'own')).isDirectory());
  assert.notEqual(await later(offLoop('ensureOwnDir', path.join(f.inside, 'way', 'made'))), 'done');
  assert.deepEqual(fs.readdirSync(out), [], 'nothing came out of the fence');
  // Each ask is made with the fence as it is then.
  setGitLauncher(() => ({ refuse: 'no fence now' }));
  assert.notEqual(await later(offLoop('ensureOwnDir', path.join(f.inside, 'own2'))), 'done');
  assert.equal(lies(path.join(f.inside, 'own2')), false);
  setGitLauncher(() => f.launch); // the folder's own clean-up comes first
});

test('a leftover of git is deleted inside the fence, though its module was loaded before the guard', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const pack = path.join(f.inside, 'repo', '.git', 'objects', 'pack');
  fs.mkdirSync(pack, { recursive: true });
  fs.writeFileSync(path.join(pack, 'tmp_pack_abcdef'), Buffer.from('PACK\0\0\0\x02\0\0\x01\0\x90', 'latin1'));
  const o = { now: Date.now() + 8 * 86_400_000, host: 'h', alive: () => false, root: f.inside, hold: async () => undefined };
  const left = await leftFiles(path.join(f.inside, 'repo'), o);
  assert.equal(left.length, 1);
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => ({ refuse: 'no fence now' }));
  assert.match([...(await removeLeft(path.join(f.inside, 'repo'), left, o)).values()].join(), /^not deleted: no fence now/);
  setGitLauncher(() => f.launch);
  assert.deepEqual([...(await removeLeft(path.join(f.inside, 'repo'), left, o)).values()], ['deleted']);
  assert.deepEqual(fs.readdirSync(pack), []);
});
