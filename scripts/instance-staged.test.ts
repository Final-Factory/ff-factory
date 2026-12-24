// w10862: the cell updater puts the staged install in place by renames, with real folders. A "death" is a dependency that
// never answers again; the next pass then starts from the state on disk, as after a kill or a reboot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { asideDir, pathsInto, putTree, sealTree, spellings, stagingDir, stampOf, TREE, treeCommit } from './instance/staged.ts';
import { type Deps, type InstanceList, type State, isFailedFor, tick } from './instance/update-all.ts';
import { tmpDir } from '../server/testTmp.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const NEVER = new Promise<never>(() => {});
const busy = (code = 'EPERM') => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

/** What npm ci and the web build leave for `commit` in a checkout (npm empties node_modules first, vite its dist). */
function install(root: string, commit: string) {
  for (const t of TREE) {
    const dir = path.join(root, t.dir);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'code.txt'), commit);
    fs.writeFileSync(path.join(dir, t.whole), '{}');
  }
}
const contents = (root: string) =>
  TREE.map((t) => {
    try {
      return fs.readFileSync(path.join(root, t.dir, 'code.txt'), 'utf8')[0];
    } catch {
      return '-';
    }
  }).join('');

/** One cell on A, a lead on B. pass(die) names the point at which the updater dies ("stop", "rename 3", ...). */
function cell(o: { bad?: string; rename?: (n: number, from: string) => void } = {}) {
  const dir = path.join(tmpDir('w10862-'), 'demo');
  const app = path.join(dir, 'app');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  install(app, A);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 9000, dataDir: data }));
  const list: InstanceList = { version: 1, leader: { url: 'https://lead.test', stableMinutes: 0 }, drainMinutes: 1, healthMinutes: 1, instances: [{ name: 'demo', dir, portalTask: 'ffdemo-portal' }] };
  const w = { dir, app, now: Date.parse('2026-12-24T10:00:00Z'), head: A, up: true, renames: 0, die: '', dead: false, boot: 0, log: [] as string[], calls: [] as string[], disk: '{"failed":{},"last":{}}' };
  let died = () => {};
  /** True (and nothing answers any more) when this is where the updater dies. */
  const dies = (at: string) => {
    if (w.die === at) {
      w.dead = true;
      died();
    }
    return w.dead;
  };
  const d: Deps = {
    now: () => w.now,
    async health(url) {
      if (w.dead) return NEVER;
      if (url === 'https://lead.test') return B.slice(0, 7);
      if (w.calls.at(-1) === 'start' && dies(`health on ${w.head[0]}`)) return NEVER;
      // A portal on a mix of two installs does not come up, nor does a bad commit.
      return w.up && contents(app) === w.head[0].repeat(3) && w.head !== o.bad ? w.head.slice(0, 7) : undefined;
    },
    git(_cwd, args) {
      if (args[0] === 'rev-parse') return { code: 0, out: `${args[1] === 'HEAD' ? w.head : args.at(-1)!.startsWith('b') ? B : A}\n` };
      if (args.includes('checkout')) w.head = args.at(-1)!;
      return { code: 0, out: '' };
    },
    async build(root) {
      assert.equal(root, app);
      w.calls.push(`npm ci ${w.head[0]}`);
      if (dies('npm ci')) {
        fs.rmSync(path.join(app, 'node_modules'), { recursive: true, force: true }); // npm was in the middle of it
        fs.mkdirSync(path.join(app, 'node_modules'));
        return NEVER;
      }
      install(app, w.head);
    },
    async prepare(i, target) {
      assert.ok(w.up, 'installed beside a running portal');
      await d.clear(i);
      install(stagingDir(i), target);
      if (dies('prepare')) return NEVER;
    },
    rename(from, to) {
      if (dies(`rename ${++w.renames}`)) throw busy(); // retried through a sleep that never ends
      assert.ok(!w.up, 'folders move only while the portal is stopped');
      o.rename?.(w.renames, from);
      fs.renameSync(from, to);
    },
    async clear(i) {
      if (w.calls.includes('start') && dies('clean-up')) return NEVER;
      for (const x of [stagingDir(i), asideDir(i)]) fs.rmSync(x, { recursive: true, force: true });
    },
    bootAt: () => w.boot,
    async stop() {
      if (dies('stop')) return NEVER;
      w.calls.push('stop');
      w.up = false;
    },
    start() {
      w.calls.push('start');
      w.up = true;
    },
    enable() {},
    disabled: () => [],
    save: (st) => {
      if (!w.dead) w.disk = JSON.stringify(st);
    },
    control: () => undefined,
    async sleep(ms) {
      if (w.dead || dies('drain')) return NEVER;
      w.now += ms;
      const req = path.join(data, 'restart.request');
      if (fs.existsSync(req) && fs.readFileSync(req, 'utf8').includes('"drain"')) fs.writeFileSync(path.join(data, 'drain.done'), '');
    },
    log: (l) => w.log.push(l),
  };
  return {
    w,
    d,
    /** One pass, from the state on disk; resolves too when the updater dies. Returns the state it left on disk. */
    async pass(die = '') {
      Object.assign(w, { die, dead: false, renames: 0 });
      const death = new Promise<void>((r) => (died = r));
      await Promise.race([tick(list, JSON.parse(w.disk) as State, d), death]);
      if (die) assert.ok(w.dead, `it reached "${die}"`);
      return JSON.parse(w.disk) as State;
    },
    npm: () => w.calls.filter((c) => c.startsWith('npm ci')),
    /** The end of every story: one commit's whole install, its portal up, and nothing left beside the app. */
    settled(commit: string) {
      assert.equal(contents(app), commit[0].repeat(3), `one commit's install\n${w.log.join('\n')}`);
      assert.deepEqual([w.head, w.up, fs.readdirSync(dir).sort()], [commit, true, ['app', 'config.json', 'data']], w.log.join('\n'));
      assert.equal((JSON.parse(w.disk) as State).rolling?.demo, undefined, 'no roll open');
    },
  };
}

test('w10862: a roll renames the staged install into place: no npm ci with the portal stopped', async () => {
  const c = cell();
  await c.pass();
  c.settled(B);
  assert.deepEqual(c.w.calls, ['stop', 'start']);
  assert.equal(c.w.renames, 6);
  assert.equal(treeCommit(c.w.app), B);
  assert.match(c.w.log.join('\n'), /demo: the install of bbbbbbbbb: put in place by 6 renames in [\d.]+ s, no npm ci/);
  assert.match(c.w.log.join('\n'), /removed its staging and set-aside folders/);
});

test('w10862: a commit that does not come up is rolled back by renames, with no npm ci either', async () => {
  const c = cell({ bad: B });
  const s = await c.pass();
  c.settled(A);
  assert.deepEqual(c.npm(), []);
  assert.ok(isFailedFor(s, 'demo', B));
  assert.match(c.w.log.join('\n'), /the install of aaaaaaaaa: put in place by 6 renames/);
});

test('w10862: a rename Windows refuses for a few seconds is retried', async () => {
  let left = 4;
  const c = cell({ rename: (_n, from) => { if (from.includes('staging') && left-- > 0) throw busy('EBUSY'); } });
  await c.pass();
  c.settled(B);
  assert.deepEqual(c.npm(), []);
});

test('w10862: a rename that keeps failing falls back to one whole npm ci, whichever folder it is', async () => {
  for (const part of TREE.map((t) => t.dir)) {
    for (const [side, code] of [['app', 'EPERM'], ['staging', 'EXDEV']]) {
      const c = cell({ rename: (_n, from) => { if (from === path.join(side === 'app' ? c.w.app : `${c.w.app}-staging`, part)) throw busy(code); } });
      await c.pass();
      c.settled(B);
      assert.deepEqual(c.npm(), ['npm ci b'], `${side} ${part}`);
      assert.match(c.w.log.join('\n'), code === 'EPERM' ? /FALLBACK .*EPERM\), retried for 30 s; running npm ci/ : /FALLBACK .*\(EXDEV\); running npm ci/);
    }
  }
});

test('w10862: a death at any step of a roll or a rollback heals to one commit, with no npm ci', async () => {
  const forward = ['prepare', 'drain', 'stop', ...[1, 2, 3, 4, 5, 6].map((n) => `rename ${n}`), 'health on b', 'clean-up'];
  // Renames 7 to 12 put the old commit back.
  const back = [...[7, 8, 9, 10, 11, 12].map((n) => `rename ${n}`), 'health on a'];
  for (const [bad, points] of [['', forward], [B, back]] as const) {
    for (const at of points) {
      const c = cell({ bad });
      const s = await c.pass(at);
      assert.equal(!!s.rolling?.demo, at !== 'clean-up', `${at}: the marker is on disk until the roll is verified`);
      await c.pass();
      c.settled(bad ? A : B);
      assert.deepEqual(c.npm(), [], `died at ${at}`);
    }
  }
});

test('w10862: a heal that dies as well goes back to the old commit, from any mix', async () => {
  for (const [first, second] of [['rename 2', 'rename 1'], ['rename 4', 'rename 2'], ['rename 5', 'rename 1']]) {
    const c = cell();
    await c.pass(first);
    await c.pass(second);
    await c.pass(); // the second heal reverts; the same pass may then roll again as usual
    assert.match(contents(c.w.app), /^(aaa|bbb)$/, c.w.log.join('\n'));
    c.settled(contents(c.w.app)[0] === 'a' ? A : B);
    assert.deepEqual(c.npm(), []);
  }
});

test('w10862: a death in the fallback npm ci is not taken for an install', async () => {
  const c = cell({ rename: () => { throw busy('EXDEV'); } });
  await c.pass('npm ci');
  assert.equal(stampOf(path.join(c.w.app, 'node_modules')), undefined);
  await c.pass();
  c.settled(B);
  assert.deepEqual(c.npm(), ['npm ci b', 'npm ci b']);
});

test('w10862: a portal someone started by hand on a mix is healed; one on its own install is left running', async () => {
  const c = cell();
  await c.pass('rename 3');
  assert.equal(treeCommit(c.w.app), 'mixed');
  c.d.health = ((real) => async (url: string) => (url.includes('127') && c.w.up && contents(c.w.app) !== 'bbb' ? B.slice(0, 7) : real(url)))(c.d.health);
  c.w.up = true;
  await c.pass();
  c.settled(B);
  assert.match(c.w.log.join('\n'), /its installed folders are of more than one commit; healing it anyway/);
});

test('w10862: after the computer restarted, an install finished just before is not trusted; an older one is', async () => {
  for (const [minutes, npm] of [[0, ['npm ci b']], [10, []]] as const) {
    const c = cell();
    const stop = c.d.stop;
    c.d.stop = async (i) => { await stop(i); c.w.now += minutes * 60_000; };
    await c.pass('rename 3');
    c.w.now += 60_000;
    c.w.boot = c.w.now;
    await c.pass();
    c.settled(B);
    assert.deepEqual(c.npm(), npm, `${minutes} min after the install`);
  }
});

test('w10862: the leftovers stay while the app holds a mix, and a clean-up that fails is tried on the next pass', async () => {
  const c = cell();
  const clear = c.d.clear;
  let fail = false;
  c.d.clear = async (i) => { if (fail) throw new Error('EBUSY'); await clear(i); };
  const start = c.d.start;
  c.d.start = (i) => { fail = true; start(i); };
  await c.pass();
  assert.ok(fs.existsSync(asideDir({ app: c.w.app })));
  assert.match(c.w.log.join('\n'), /removing its staging and set-aside folders failed \(EBUSY\); the next pass tries again/);
  sealTree(c.w.app, B, 0);
  fs.writeFileSync(path.join(c.w.app, 'web', 'dist', '.ff-tree.json'), JSON.stringify({ commit: A, at: '' }));
  fail = false;
  await c.pass();
  assert.ok(fs.existsSync(asideDir({ app: c.w.app })), 'kept beside a mix');
  sealTree(c.w.app, B, 0);
  await c.pass();
  c.settled(B);
});

test('w10862: an install that names its own path, or is not complete, is never stamped', () => {
  const root = path.join(tmpDir('w10862-abs-'), 'app');
  install(root, A);
  fs.mkdirSync(path.join(root, 'node_modules', '@x'));
  fs.symlinkSync(path.join(root, 'web'), path.join(root, 'node_modules', '@x', 'y'), 'junction');
  fs.mkdirSync(path.join(root, 'web', 'node_modules', '.bin'));
  fs.writeFileSync(path.join(root, 'web', 'node_modules', '.bin', 'z.cmd'), `@node "${path.resolve(root)}/z.js"`);
  assert.deepEqual(pathsInto(root).sort(), [path.join('node_modules', '@x', 'y'), path.join('web', 'node_modules', '.bin', 'z.cmd')]);
  assert.match(sealTree(root, A, 0, { movable: true })!, /2 file\(s\) or link\(s\) name its own path/);
  assert.equal(treeCommit(root), 'none');
  assert.equal(sealTree(root, A, 0), undefined, 'the running app is not moved to another path for good: stamped');
  fs.rmSync(path.join(root, 'web', 'node_modules', '.package-lock.json'));
  assert.match(sealTree(root, A, 0)!, /no complete web.node_modules/);
  assert.equal(treeCommit(root), 'none');
});

test('w10862: a real rename blocked by an open file is retried until it is closed (Windows)', { skip: process.platform !== 'win32' }, async () => {
  const app = path.join(tmpDir('w10862-open-'), 'app');
  install(app, A);
  install(stagingDir({ app }), B);
  sealTree(app, A, 0);
  sealTree(stagingDir({ app }), B, 0);
  const fd = fs.openSync(path.join(app, 'node_modules', 'code.txt'), 'r');
  let waits = 0;
  const how = await putTree({ app }, B, {
    now: () => Date.now(),
    sleep: async () => { if (++waits === 2) fs.closeSync(fd); },
    log: () => {},
    rename: fs.renameSync,
    build: () => { throw new Error('no npm ci'); },
  });
  assert.equal(contents(app), 'bbb');
  assert.equal(waits, 2, how);
});

test('w10862: no file of a real npm install names the folder it was installed in', async (t) => {
  const root = path.resolve(import.meta.dirname, '..');
  const mods = TREE.filter((x) => x.whole === '.package-lock.json').map((x) => path.join(root, x.dir)).filter((x) => fs.existsSync(path.join(x, '.package-lock.json')));
  if (!mods.length) return t.skip('nothing installed here');
  assert.deepEqual(pathsInto(root), []);
  const names = [...new Set([path.resolve(root), path.resolve(root).replace(/\\/g, '/'), path.resolve(root).replace(/\\/g, '\\\\'), ...spellings(root)])].map((s) => Buffer.from(s));
  // Skipped: caches the tools of a running checkout write; a staged install has only npm ci and the web build behind it.
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (/^\.(vite|vite-temp|cache|tmp)$/.test(e.name) ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
  const files = mods.flatMap((x) => walk(x));
  const bad: string[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (let f = files[next++]; f; f = files[next++]) {
      const b = await fs.promises.readFile(f);
      if (names.some((n) => b.includes(n))) bad.push(f);
    }
  }));
  t.diagnostic(`read ${files.length} files in ${mods.length} folder(s)`);
  assert.ok(files.length > 1000);
  assert.deepEqual(bad, []);
});
