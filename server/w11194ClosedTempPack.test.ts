/** w11194: what is left of a closed worker's temp folder is saved as one archive, checked, and only then goes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PACK_IDLE_LOW_MS, PACK_IDLE_MS, badArchive, closedTempPackMode, listAll, packClosedTemp, packStore, type PackDeps } from '../machine/closedTempPack.ts';
import { Borrowers } from './borrowers.ts';
import { FailedLeftoverCache, RESCUE_BEGUN, runCleanup, type CleanupGuard } from './cleanup.ts';
import { mountOps } from './deadMounts.ts';
import { PACK_MARK, goesAway } from './renameAway.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=Ann', '-c', 'user.email=ann@users.noreply.github.com', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
const put = (p: string, s: string | Buffer = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

/** Everything under `dir`: a file's bytes, a link's target, a folder. */
function all(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    out[n.replace(/\\/g, '/')] = st.isSymbolicLink() ? `-> ${fs.readlinkSync(p)}` : st.isDirectory() ? 'dir' : fs.readFileSync(p, 'latin1');
  }
  return out;
}

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-pack-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  fs.mkdirSync(session, { recursive: true });
  const log: string[] = [];
  const s = { now: Date.now() + PACK_IDLE_MS + 60_000, closed: true, user: undefined as string | undefined, guard: undefined as string | undefined };
  const pass = (over: Partial<PackDeps> = {}) =>
    packClosedTemp({
      root,
      tempRoots: [path.join(root, 'tmp')],
      closed: [session],
      low: false,
      still: () => s.closed,
      user: async () => s.user,
      guard: () => s.guard,
      borrowers: new Borrowers({ roots: () => [root] }),
      log: (l) => log.push(l),
      act: true,
      now: () => s.now,
      free: async () => 1e12,
      ...over,
    });
  const archives = () => (fs.existsSync(packStore(root)) ? fs.readdirSync(packStore(root)) : []);
  /** The pass leaves the folder byte for byte, under its name, and no archive. */
  const stays = async (why: RegExp, over: Partial<PackDeps> = {}) => {
    const was = all(session);
    log.length = 0;
    assert.deepEqual(await pass(over), []);
    assert.deepEqual(all(session), was);
    assert.deepEqual(fs.readdirSync(path.dirname(session)), [path.basename(session)]);
    assert.deepEqual(archives(), []);
    assert.match(log.join('\n'), why);
  };
  const repo = (name: string) => {
    const dir = path.join(session, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    put(path.join(dir, 'a.txt'), 'only here\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'one');
    return dir;
  };
  return { root, session, log, s, pass, stays, archives, repo };
}

test('the folder goes, and tar gives every byte back: a commit on no remote, a stash, an ignored file, long and foreign names, a link', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  put(path.join(dir, '.git', 'info', 'exclude'), 'secret.env\n');
  put(path.join(dir, 'secret.env'), 'KEY=1');
  put(path.join(dir, 'a.txt'), 'edited');
  git(dir, 'stash');
  put(path.join(w.session, 'long', 'n'.repeat(120), 'häß 日本.txt'), 'long');
  put(path.join(w.session, 'empty'), '');
  put(path.join(w.session, 'block'), Buffer.alloc(1024, 7));
  put(path.join(w.session, 'big'), Buffer.from(Array.from({ length: 2_500_000 }, (_, i) => (i * 7919) % 251)));
  fs.mkdirSync(path.join(w.session, 'nothing in it'));
  const outside = path.join(w.root, 'outside');
  put(path.join(outside, 'theirs'), 'theirs');
  fs.symlinkSync(outside, path.join(w.session, 'link'), 'junction');
  const was = all(w.session);
  const done = await w.pass();
  assert.equal(done.length, 1, w.log.join('\n'));
  assert.equal(done[0]!.dir, w.session);
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'tmp')), []);
  assert.equal(fs.readFileSync(path.join(outside, 'theirs'), 'utf8'), 'theirs');
  assert.deepEqual(w.archives(), [path.basename(done[0]!.archive!)]);
  assert.match(w.log.join('\n'), /removing the closed worker's temp folder .* all of it is in .*closed-temp/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(done[0]!.archive!).mode & 0o777, 0o600);

  const back = path.join(w.root, 'back');
  fs.mkdirSync(back);
  const rel = path.relative(w.root, done[0]!.archive!).replace(/\\/g, '/');
  // On Windows the tar of git's own shell: tar.exe skips a name its code page cannot write.
  if (process.platform === 'win32') git(w.root, '-c', 'alias.untar=!tar', 'untar', '-xzf', rel, '-C', 'back');
  else execFileSync('tar', ['-xzf', rel, '-C', 'back'], { cwd: w.root });
  const now = all(path.join(back, 'ffa-0a1b2c3d'));
  if (process.platform === 'win32') delete was.link, delete now.link; // that tar writes a junction's target its own way
  delete now['link/theirs']; // Windows lists a folder through a link
  delete was['link/theirs'];
  assert.deepEqual(now, was);
  assert.match(git(path.join(back, 'ffa-0a1b2c3d', 'r'), 'stash', 'show', '-p'), /\+edited/);
});

test('a folder written to within two days stays, one day while the disk is low; the clean-up\'s own marks do not count', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'));
  w.s.now = Date.now() + PACK_IDLE_MS - 60_000;
  assert.deepEqual(await w.pass(), []);
  assert.ok(fs.existsSync(path.join(w.session, 'f')));
  w.s.now = Date.now() + PACK_IDLE_LOW_MS - 60_000;
  assert.deepEqual(await w.pass({ low: true }), []);
  assert.match(w.log.join('\n'), /something in it was written at .*; it is packed once that is 48 hours ago/);
  // A file dated years ahead is no write that happened.
  fs.utimesSync(path.join(w.session, 'f'), new Date('2099-01-01'), new Date('2099-01-01'));
  // A mark of ours, new on the clean-up's clock.
  const mark = path.join(w.session, RESCUE_BEGUN);
  put(mark);
  w.s.now = Date.now() + PACK_IDLE_LOW_MS + 60_000;
  fs.utimesSync(mark, new Date(w.s.now), new Date(w.s.now));
  assert.equal((await w.pass({ low: true })).length, 1, w.log.join('\n'));
});

test('a resumed worker, a process, a guard and a clone outside that borrows from it keep the folder', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  w.s.user = 'node x';
  await w.stays(/a running process names it/);
  w.s.user = undefined;
  w.s.guard = 'in use by a running agent';
  await w.stays(/in use by a running agent/);
  w.s.guard = undefined;
  w.s.closed = false;
  await w.stays(/^$/);
  w.s.closed = true;
  let asked = 0;
  await w.stays(/its worker was resumed/, { still: () => ++asked < 2 });
  const other = path.join(w.root, 'other');
  git(w.root, 'clone', '-q', '--shared', dir, other);
  await w.stays(/another clone borrows its git objects/);
});

test('a clone in it that borrows from one outside keeps the folder: the archive would lack what it borrows', async (t) => {
  const w = world(t);
  const lender = path.join(w.root, 'lender');
  fs.renameSync(w.repo('r'), lender);
  git(w.root, 'clone', '-q', '--shared', lender, path.join(w.session, 'deep', 'c'));
  await w.stays(/borrows git objects from .*lender.*outside it/);
  fs.rmSync(path.join(w.session, 'deep'), { recursive: true });
  git(w.root, 'clone', '-q', '--bare', '--shared', lender, path.join(w.session, 'bare'));
  await w.stays(/borrows git objects from .*lender/);
  fs.rmSync(path.join(w.session, 'bare'), { recursive: true });
  git(w.root, 'clone', '-q', '--shared', w.repo('a'), path.join(w.session, 'b'));
  assert.equal((await w.pass()).length, 1, w.log.join('\n'));
});

test('a write while it is packed or after its rename keeps the folder with the new bytes, and no archive', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'a', 'f'), 'one');
  for (const step of ['packed', 'renamed'] as const)
    for (const how of ['same size', 'new file', 'gone'] as const) {
      put(path.join(w.session, 'a', 'f'), 'one');
      w.log.length = 0;
      const done = await w.pass({
        during: (s, dir) => {
          if (s !== step) return;
          if (how === 'same size') fs.writeFileSync(path.join(dir, 'a', 'f'), 'two');
          else if (how === 'new file') put(path.join(dir, 'b', 'g'), 'new');
          else fs.rmSync(path.join(dir, 'a', 'f'));
        },
      });
      assert.deepEqual(done, [], `${step}, ${how}`);
      assert.match(w.log.join('\n'), /it was written to while it was packed/);
      assert.deepEqual(fs.readdirSync(path.join(w.root, 'tmp')), ['ffa-0a1b2c3d']);
      if (how === 'same size') assert.equal(fs.readFileSync(path.join(w.session, 'a', 'f'), 'utf8'), 'two');
      if (how === 'new file') assert.equal(fs.readFileSync(path.join(w.session, 'b', 'g'), 'utf8'), 'new');
      assert.deepEqual(w.archives(), []);
      fs.rmSync(path.join(w.session, 'b'), { recursive: true, force: true });
    }
});

test('a folder made under its name after the rename: what was in it is put back there, and nothing is lost', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'), 'one');
  const done = await w.pass({
    during: (s, dir) => {
      if (s !== 'renamed') return;
      fs.writeFileSync(path.join(dir, 'f'), 'two');
      put(path.join(w.session, 'new'));
    },
  });
  assert.deepEqual(done, []);
  assert.deepEqual(all(w.session), { f: 'two', new: 'x' });
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'tmp')), ['ffa-0a1b2c3d']);
  assert.deepEqual(w.archives(), []);
  assert.match(w.log.join('\n'), /its folder was made again/);
});

test('a pass cut off after the rename: the next clean-up puts the folder back instead of deleting it on its name', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'), 'one');
  let cut = '';
  // The daemon stops here: nothing after this runs. A copy of the folder as it is then stands for that.
  await w.pass({
    during: (s, dir) => {
      if (s !== 'renamed') return;
      fs.writeFileSync(path.join(dir, 'f'), 'two, in no archive');
      cut = path.join(w.root, 'tmp', path.basename(dir));
      fs.cpSync(dir, path.join(w.root, 'cut'), { recursive: true });
    },
  });
  fs.rmSync(w.session, { recursive: true });
  fs.renameSync(path.join(w.root, 'cut'), cut);
  assert.ok(fs.existsSync(path.join(cut, PACK_MARK)));
  assert.equal(goesAway(cut), false);
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(w.root, 'home') };
  const run = await runCleanup([{ path: cut, why: 'left over', rule: 'leftover' }], guard, undefined, new FailedLeftoverCache());
  assert.deepEqual(run.removed, []);
  assert.match(run.failed[0]!.why, /its last look before the delete never came \(put back/);
  assert.deepEqual(all(w.session), { f: 'two, in no archive' });
  // Looked at to the end, such a name carries no mark, and what is left of a failed delete goes as ever.
  fs.renameSync(w.session, cut);
  assert.equal(goesAway(cut), true);
  assert.equal((await runCleanup([{ path: cut, why: 'left over', rule: 'leftover' }], guard)).removed.length, 1);
});

test('a put back that is cut short leaves the mark with what is not back yet, so nothing of it is deleted later', async (t) => {
  const w = world(t);
  const doomed = `${w.session}.ffclean-1`;
  put(path.join(doomed, PACK_MARK), 'x');
  put(path.join(doomed, 'zz', 'work'), 'in no archive');
  put(path.join(w.session, 'new'));
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(w.root, 'home') };
  const run = () => runCleanup([{ path: doomed, why: 'left over', rule: 'leftover' }], guard);
  // As with a file in it held open: neither the entry nor the folder can be moved.
  const rename = fs.promises.rename;
  t.after(() => void (fs.promises.rename = rename));
  fs.promises.rename = async (a, b) => {
    if (String(a).startsWith(doomed)) throw Object.assign(new Error('held'), { code: 'EPERM' });
    return rename(a, b);
  };
  for (let i = 0; i < 2; i++) {
    const r = await run();
    assert.deepEqual(r.removed, []);
    assert.match(r.failed[0]!.why, /could not be put back yet/);
    assert.ok(fs.existsSync(path.join(doomed, PACK_MARK)) && fs.existsSync(path.join(doomed, 'zz', 'work')));
  }
  fs.promises.rename = rename;
  await run();
  assert.deepEqual(all(w.session), { new: 'x', zz: 'dir', 'zz/work': 'in no archive' });
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'tmp')), ['ffa-0a1b2c3d']);
});

test('a file of the worker with the name of the mark keeps the folder, and no second name of a file outside is written through', async (t) => {
  const w = world(t);
  const mark = path.join(w.session, PACK_MARK);
  put(mark, 'mine');
  await w.stays(/a file of its own has the name of the clean-up's mark/);
  fs.rmSync(mark);
  const far = path.join(w.root, 'far');
  put(far, 'FF Factory clean-up (w11194): theirs');
  fs.linkSync(far, mark);
  await w.stays(/a file of its own has the name of the clean-up's mark/);
  assert.equal(fs.readFileSync(far, 'utf8'), 'FF Factory clean-up (w11194): theirs');
  fs.rmSync(mark);
  put(mark, 'FF Factory clean-up (w11194): from a pass cut off before its rename');
  assert.equal((await w.pass()).length, 1, w.log.join('\n'));
});

test('a live mount in it keeps the folder', { skip: process.platform === 'win32' }, async (t) => {
  const w = world(t);
  put(path.join(w.session, 'm', 'f'));
  const was = mountOps.mountinfo;
  t.after(() => void (mountOps.mountinfo = was));
  mountOps.mountinfo = async () => `36 35 98:0 / ${path.join(w.session, 'm')} rw - ext4 /dev/x rw\n`;
  await w.stays(/a live mount is in it/);
});

test('too large, no room, a full store: the folder stays, with the reason', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'), 'x'.repeat(5000));
  await w.stays(/is over 0 MB/, { max: { bytes: 4000, entries: 100 } });
  await w.stays(/over 1 files and folders/, { max: { bytes: 1e9, entries: 1 } });
  await w.stays(/too little free space/, { free: async () => 1e9 });
  await w.stays(/reached their limit/, { storeMax: 5000 });
});

test('a folder that stays is not walked again for hours, nor one that is not due before it is; a short disk asks at once', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'), 'x'.repeat(5000));
  const seen: PackDeps['seen'] = new Map();
  let walks = 0;
  const pass = (over: Partial<PackDeps> = {}) => w.pass({ seen, guard: () => void walks++, max: { bytes: 4000, entries: 100 }, ...over });
  await pass();
  await pass();
  assert.equal(walks, 1);
  await pass({ low: true });
  assert.equal(walks, 2);
  assert.equal(w.log.length, 1, 'said once');
  // One that was packed and then stayed is not packed again on every pass of a short disk.
  let packs = 0;
  const again: Partial<PackDeps> = { seen: new Map(), max: undefined, low: true, during: (s) => (s === 'packed' ? (packs++, put(path.join(w.session, 'f'), `${packs}`)) : undefined) };
  await pass(again);
  await pass(again);
  assert.equal(packs, 1);
  w.s.now += 7 * 3600_000;
  assert.equal((await pass({ max: undefined })).length, 1);
});

test('a worktree of a clone outside keeps the folder; a clone and its worktree both inside go', async (t) => {
  const w = world(t);
  const main = path.join(w.root, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  put(path.join(main, 'f'));
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'one');
  const tree = path.join(w.session, 'tree');
  git(main, 'worktree', 'add', '-q', '--detach', tree);
  await w.stays(/holds a worktree of a clone outside it/);
  git(main, 'worktree', 'remove', '--force', tree);
  git(w.repo('r'), 'worktree', 'add', '-q', '--detach', path.join(w.session, 'wt'));
  assert.equal((await w.pass()).length, 1, w.log.join('\n'));
});

test('a clone whose lender is gone goes too: git cannot judge it, the archive holds all there is', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  put(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(w.root, 'gone', 'objects').replace(/\\/g, '/')}\n`);
  assert.equal((await w.pass()).length, 1, w.log.join('\n'));
});

test('an unreadable folder in it is opened once, else it stays', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = world(t);
  const shut = path.join(w.session, 'shut');
  put(path.join(shut, 'f'));
  fs.chmodSync(shut, 0);
  w.log.length = 0;
  assert.deepEqual(await w.pass(), []);
  fs.chmodSync(shut, 0o700);
  assert.match(w.log.join('\n'), /could not be read/);
  fs.chmodSync(shut, 0);
  assert.equal((await w.pass({ open: async () => (fs.chmodSync(shut, 0o700), true) })).length, 1, w.log.join('\n'));
});

test('only a worker\'s own temp folder in the install folder; a dry run changes nothing; a cut-off archive goes', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'f'));
  const agent = path.join(w.root, 'agent-work', 'agent1');
  put(path.join(agent, 'f'));
  const far = path.join(w.root, 'elsewhere', 'ffa-11111111');
  put(path.join(far, 'f'));
  assert.deepEqual(await w.pass({ closed: [agent, far] }), []);
  assert.ok(fs.existsSync(path.join(agent, 'f')) && fs.existsSync(path.join(far, 'f')));
  assert.equal((await w.pass({ act: false })).length, 1);
  assert.match(w.log.join('\n'), /would pack and remove/);
  assert.ok(fs.existsSync(path.join(w.session, 'f')));
  assert.deepEqual(w.archives(), []);
  put(path.join(packStore(w.root), 'ffa-9.tar.gz.part'));
  put(path.join(packStore(w.root), 'ffa-8.tar.gz'));
  put(path.join(packStore(w.root), 'mine.part'));
  await w.pass({ closed: [] });
  assert.deepEqual(w.archives(), ['ffa-8.tar.gz', 'mine.part']);
});

test('an archive with one byte changed, cut short or with a file missing is found', async (t) => {
  const w = world(t);
  put(path.join(w.session, 'a'), 'aaaa');
  put(path.join(w.session, 'b'), 'bbbb');
  const l = await listAll(w.session);
  const [done] = await w.pass();
  const { createHash } = await import('node:crypto');
  const sums = new Map(l.entries.flatMap((e, i) => (e.kind === 'file' ? [[i, createHash('sha256').update(e.rel.repeat(4)).digest('hex')] as const] : [])));
  const top = 'ffa-0a1b2c3d';
  const raw = zlib.gunzipSync(fs.readFileSync(done!.archive!));
  const f = path.join(w.root, 'x.tar.gz');
  const check = async (b: Buffer) => (fs.writeFileSync(f, zlib.gzipSync(b)), badArchive(f, top, l, sums));
  assert.equal(await check(raw), undefined);
  const one = Buffer.from(raw);
  one[one.indexOf('aaaa')] = 0x62;
  assert.match((await check(one)) ?? '', /a differs/);
  assert.match((await check(raw.subarray(0, raw.length - 1024))) ?? '', /cut short/);
  assert.match((await check(Buffer.concat([raw.subarray(0, 512 + 1024), Buffer.alloc(1024)]))) ?? '', /cut short/);
  fs.writeFileSync(f, fs.readFileSync(done!.archive!).subarray(0, -9));
  assert.match((await badArchive(f, top, l, sums)) ?? '', /could not be read back/);
});

test('closedTempPackMode: on unless set; what it does not know only logs', () => {
  assert.deepEqual([undefined, 'on', ' OFF', 'warn', true, 'x'].map(closedTempPackMode), ['on', 'on', 'off', 'warn', 'warn', 'warn']);
});

test('w11567: listAll uses async link checks and performs no synchronous fs calls on the main event loop', async (t) => {
  const w = world(t);
  const sub = path.join(w.session, 'sub');
  const outside = path.join(w.root, 'outside-target');
  put(path.join(sub, 'hello.txt'), 'hello');
  put(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(w.session, 'link-dir'), process.platform === 'win32' ? 'junction' : 'dir');

  const orig = {
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync,
    realpathNative: fs.realpathSync.native,
    readdirSync: fs.readdirSync,
    readlinkSync: fs.readlinkSync,
    existsSync: fs.existsSync,
  };
  const boom = (name: string) => () => {
    throw new Error(`unexpected sync fs call: ${name}`);
  };
  try {
    (fs as unknown as Record<string, unknown>).lstatSync = boom('lstatSync');
    (fs as unknown as Record<string, unknown>).realpathSync = Object.assign(boom('realpathSync'), { native: boom('realpathSync.native') });
    (fs as unknown as Record<string, unknown>).readdirSync = boom('readdirSync');
    (fs as unknown as Record<string, unknown>).readlinkSync = boom('readlinkSync');
    (fs as unknown as Record<string, unknown>).existsSync = boom('existsSync');

    const listing = await listAll(w.session);
    assert.ok(listing.entries.some((e) => e.rel === 'sub/hello.txt' && e.kind === 'file'));
    assert.ok(listing.entries.some((e) => e.rel === 'link-dir' && e.kind === 'link'));
  } finally {
    (fs as unknown as Record<string, unknown>).lstatSync = orig.lstatSync;
    (fs as unknown as Record<string, unknown>).realpathSync = orig.realpathSync;
    (fs.realpathSync as unknown as Record<string, unknown>).native = orig.realpathNative;
    (fs as unknown as Record<string, unknown>).readdirSync = orig.readdirSync;
    (fs as unknown as Record<string, unknown>).readlinkSync = orig.readlinkSync;
    (fs as unknown as Record<string, unknown>).existsSync = orig.existsSync;
  }
});
