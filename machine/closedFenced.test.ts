/** w11561: the clean-ups of closed workers' folders on a computer whose runs are fenced, on the real fence of each OS. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { Borrowers } from '../server/borrowers.ts';
import { DEFAULT_CLEANUP, cleanupRules, planCleanup } from '../server/cleanup.ts';
import { DAEMON_TMP_CHILD } from '../server/claudeHome.ts';
import { readFenced, readPlain, readsPlain } from '../server/fenceGuard.ts';
import { tmpDir } from '../server/testTmp.ts';
import { READ_DENIED_IN_ROOT } from '../server/workerFence.ts';
import { PACK_IDLE_MS, closedPackStore, packClosedTemp, type PackDeps } from './closedTempPack.ts';
import { SECRET, put, world } from './test/closedFenced.fixtures.ts';
import { copyChecked } from './moveRescue.ts';
import { lfsOid } from './moveRescueTestKit.ts';
import { readLockArgs } from './writeLock.ts';

const HARMLESS = 'x'.repeat(SECRET.length);
const codeOf = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return 'done';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
/** The daemon's own, taken before guardFiles(): Windows lets no Low process make a junction. */
const { symlinkSync: linkPlain, renameSync: renamePlain, rmSync: rmPlain } = fs;
const REFUSED = /^(?:EPERM|EACCES)$/;

test('w11561: in readFenced() every way to read a path goes with the rights of a run, or not at all', async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const at = (...p: string[]) => path.join(w.inside, ...p);
  put(at('dir', 'a.txt'), 'héllo');
  put(at('dir', 'sub', 'b.bin'), Buffer.alloc(3_000_000, 7));
  linkPlain(w.secrets, at('lead'), 'junction');
  const key = at('lead', 'key.txt');
  const own = path.join(w.root, DAEMON_TMP_CHILD, 'own');
  put(path.join(own, 'mine.txt'), 'mine');
  assert.equal(fs.readFileSync(key, 'utf8'), SECRET, 'the daemon itself follows the link');
  assert.match(w.asRun(key), REFUSED, 'a run does not');

  await readFenced([own], async () => {
    const ways: Record<string, () => unknown> = {
      readFileSync: () => fs.readFileSync(key),
      readFile: () => fs.promises.readFile(key),
      callback: () => new Promise((ok, no) => fs.readFile(key, (e, b) => (e ? no(e) : ok(b)))),
      createReadStream: async () => {
        for await (const b of fs.createReadStream(key)) assert.fail(`read ${String(b)}`);
      },
      open: async () => {
        const h = await fs.promises.open(key, 'r');
        await h.close();
      },
      openSync: () => fs.closeSync(fs.openSync(key, 'r')),
      opendirSync: () => fs.opendirSync(at('dir')).closeSync(),
      copyFile: () => fs.promises.copyFile(key, path.join(own, 'copy.txt')),
      copyFileSync: () => fs.copyFileSync(key, path.join(own, 'copy.txt')),
      cp: () => fs.promises.cp(at('lead'), path.join(own, 'copied'), { recursive: true, dereference: true }),
    };
    for (const [name, way] of Object.entries(ways)) assert.match(await codeOf(way), REFUSED, name);
    assert.deepEqual(fs.readdirSync(own), ['mine.txt']);

    assert.equal(fs.readFileSync(at('dir', 'a.txt'), 'utf8'), 'héllo');
    assert.equal((await fs.promises.readFile(at('dir', 'sub', 'b.bin'))).length, 3_000_000);
    let n = 0;
    for await (const b of fs.createReadStream(at('dir', 'sub', 'b.bin')) as AsyncIterable<Buffer>) n += b.length;
    assert.equal(n, 3_000_000);
    const h = await fs.promises.open(at('dir', 'a.txt'), 'r');
    assert.equal(String((await h.read(Buffer.alloc(6), 0, 6, 0)).buffer), 'héllo');
    await h.close();
    assert.deepEqual(fs.readdirSync(at('dir')).sort(), ['a.txt', 'sub']);
    const kinds = await fs.promises.readdir(w.inside, { withFileTypes: true });
    assert.deepEqual(kinds.map((e) => [e.name, e.isDirectory(), e.isSymbolicLink(), e.parentPath]).sort(), [['dir', true, false, w.inside], ['lead', false, true, w.inside]]);
    assert.equal(fs.existsSync(at('dir')), true);
    assert.equal(fs.existsSync(at('none')), false);
    assert.equal(fs.lstatSync(at('none'), { throwIfNoEntry: false }), undefined);
    assert.equal(await codeOf(() => fs.promises.stat(at('none'))), 'ENOENT');
    assert.equal(fs.realpathSync.native(at('dir')), at('dir'));
    assert.equal(fs.readFileSync(path.join(own, 'mine.txt'), 'utf8'), 'mine', "the daemon's own folder is read as ever");
    assert.equal(readPlain(() => fs.readFileSync(key, 'utf8')), SECRET);
    assert.equal(await readsPlain({ look: async () => fs.promises.readFile(key, 'utf8') }).look(), SECRET);
  });
  for (const p of [at('dir', 'a.txt'), at('dir'), at('lead')]) {
    for (const bigint of [false, true]) {
      const { atimeMs: _a, atimeNs: _n, atime: _d, ...plain } = fs.lstatSync(p, { bigint }) as fs.BigIntStats;
      const { atimeMs: _b, atimeNs: _o, atime: _e, ...far } = readFenced([own], () => fs.lstatSync(p, { bigint })) as fs.BigIntStats;
      assert.deepEqual({ ...far }, { ...plain }, `${p} ${bigint}`);
      assert.equal(readFenced([own], () => fs.lstatSync(p)).isSymbolicLink(), p === at('lead'));
    }
  }
  assert.throws(() => readFenced([w.inside], () => 0), /runs can write in/);
  assert.equal(fs.readFileSync(key, 'utf8'), SECRET, 'and outside it nothing changed');
});

const LATER = PACK_IDLE_MS + 60_000;
function packing(w: { root: string }) {
  const session = path.join(w.root, 'tmp', 'ffa-0a1b2c3d');
  const store = closedPackStore(w.root);
  const log: string[] = [];
  const pass = (over: Partial<PackDeps> = {}, read = readFenced) =>
    read([store], () =>
      packClosedTemp({
        root: w.root,
        store,
        tempRoots: [path.join(w.root, 'tmp')],
        closed: [session],
        low: false,
        still: () => true,
        user: async () => undefined,
        guard: () => undefined,
        borrowers: readsPlain(new Borrowers({ roots: () => [w.root] })),
        log: (l) => log.push(l),
        act: true,
        now: () => Date.now() + LATER,
        free: async () => 1e12,
        ...over,
      }),
    );
  return { session, store, log, pass };
}

test('w11561: a folder swapped for a link while it is packed brings nothing of the computer into the archive', async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const p = packing(w);
  const sub = path.join(p.session, 'sub');
  put(path.join(sub, 'key.txt'), HARMLESS);
  // Asked once the folder is listed, right before its files are read: what is swapped in now is what gets packed.
  let swaps = 0;
  const swap = async () => {
    if (swaps++) return undefined;
    renamePlain(sub, `${p.session}-sub`);
    linkPlain(w.secrets, sub, 'junction');
    return undefined;
  };
  const back = () => {
    rmPlain(sub, { force: true });
    renamePlain(`${p.session}-sub`, sub);
    swaps = 0;
  };

  let seen = '';
  const during = (step: string) => {
    if (step === 'packed') for (const n of fs.readdirSync(p.store)) seen += zlib.gunzipSync(fs.readFileSync(path.join(p.store, n))).toString('latin1');
  };
  await p.pass({ user: swap, during }, (_own, work) => work());
  assert.ok(seen.includes(SECRET), 'read by the daemon itself, the secret is in the archive: the swap is a real one');
  back();

  seen = '';
  p.log.length = 0;
  assert.deepEqual(await p.pass({ user: swap, during }), []);
  assert.equal(swaps > 0, true);
  assert.equal(seen, '', 'no archive was made');
  assert.match(p.log.join('\n'), /ffa-0a1b2c3d stays: .*(?:EPERM|EACCES|not permitted|denied)/);
  assert.deepEqual(fs.readdirSync(p.store), []);
  back();
  assert.equal(fs.readFileSync(path.join(sub, 'key.txt'), 'utf8'), HARMLESS);
});

test("w11561: the archive of a closed worker's folder is whole, and no run reads it", async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const p = packing(w);
  put(path.join(p.session, 'notes', 'a.txt'), HARMLESS);
  put(path.join(p.session, 'big.bin'), Buffer.alloc(2_500_000, 'b'));
  linkPlain(w.secrets, path.join(p.session, 'lead'), 'junction');
  const done = await p.pass();
  assert.equal(done.length, 1, p.log.join('\n'));
  assert.equal(fs.existsSync(p.session), false);
  const archive = done[0]!.archive!;
  assert.equal(path.dirname(archive), p.store);
  const tar = zlib.gunzipSync(fs.readFileSync(archive)).toString('latin1');
  assert.ok(tar.includes(HARMLESS) && tar.includes('b'.repeat(2_500_000)) && !tar.includes(SECRET));
  assert.match(w.asRun(archive), REFUSED);
});

test('w11561: the place of the archives is closed to runs by the read rules of every OS', () => {
  const root = path.resolve('/r');
  assert.equal(closedPackStore(root), path.join(root, DAEMON_TMP_CHILD, 'closed-temp'));
  assert.ok(READ_DENIED_IN_ROOT.subpaths.includes(DAEMON_TMP_CHILD), 'macOS');
  const linux = readLockArgs({ root });
  assert.equal(linux[linux.indexOf(path.join(root, DAEMON_TMP_CHILD)) - 1], '--no-read', 'Linux');
});

test('w11561: all LFS files of one rescue share the room there is', async (t) => {
  const dir = tmpDir('w11561-', t);
  put(path.join(dir, 'a'), 'four');
  const room = { left: 7 };
  const copy = (to: string) => copyChecked(path.join(dir, 'a'), path.join(dir, to), lfsOid('four'), room);
  assert.deepEqual([await copy('one'), await copy('two')], [true, false]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'one']);
});

test("w11561: the archives never age out of the daemon's folder", async (t) => {
  const root = tmpDir('w11561-', t);
  const store = closedPackStore(root);
  const old = new Date(Date.now() - 90 * 86_400_000);
  const daemonTemp = path.join(root, DAEMON_TMP_CHILD);
  const files = [path.join(store, 'ffa-1.tar.gz'), path.join(daemonTemp, 'stray', 'x')];
  files.forEach((p) => put(p));
  for (const p of files) for (const q of [p, path.dirname(p)]) fs.utimesSync(q, old, old);
  const rules = cleanupRules({ platform: 'linux', home: root, tmp: path.join(root, 'none'), daemonTemp }, DEFAULT_CLEANUP).filter((r) => r.dir === daemonTemp);
  const plan = JSON.stringify(await planCleanup({ rules, guard: { keep: [], inUse: [], home: path.join(root, 'home') } }));
  assert.ok(plan.includes('stray') && !plan.includes('closed-temp'), plan);
});
