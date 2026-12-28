// w11545: the list of game sandboxes across a hand-over between two daemons: a save that failed, a file that cannot be read
// for a moment and a list that is lost never bring an older list back unsaid, nor leave a sandbox out. Real pools and files; the locks are made up.
import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHILDREN, ChildDaemons, childFiles, type ChildProc } from './childDaemons.ts';
import { liveHosts } from './daemon.ts';
import { SandboxPool } from './sandboxes.ts';

function fakeProc(): ChildProc {
  const ee = new EventEmitter();
  let ended = false;
  const end = () => {
    if (!ended) setTimeout(() => ee.emit('exit', 0, null), 5);
    ended = true;
    return true;
  };
  return { pid: 42001, stdin: { end }, kill: end, once: (e: string, f: () => void) => ee.once(e, f) } as unknown as ChildProc;
}

function rig(t: TestContext) {
  const look = CHILDREN.HANDOVER_LOOK_MS;
  CHILDREN.HANDOVER_LOOK_MS = 10;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-listkept-'));
  const root = path.join(base, 'ffw');
  const appDir = path.join(root, 'daemon');
  const sb = path.join(root, 'sandboxes');
  const repo = path.join(root, 'repo');
  for (const d of [appDir, sb, repo]) fs.mkdirSync(d, { recursive: true });
  const main = path.join(appDir, 'sandboxes.json');
  const its = path.join(childFiles(path.join(base, 'ff-final-factory')).appDir, 'sandboxes.json');
  const git = async (args: string[]) =>
    args.includes('--git-common-dir') ? { code: 0, stdout: path.join(repo, '.git'), stderr: '' } : args.includes('symbolic-ref') ? { code: 0, stdout: 'main', stderr: '' } : { code: 1, stdout: '', stderr: '' };
  const settings = { root: sb, maxSandboxes: 9, maxAgentsPerSandbox: 1, maxAgents: 9, maxUnity: 1 };
  const poolOn = (file: string) =>
    new SandboxPool(
      { repoPath: repo, stateFile: file, settings, activity: () => ({ busy: false, lastActivityMs: Date.now() }), onChange() {}, onEvent() {} } as unknown as ConstructorParameters<typeof SandboxPool>[0],
      { git, gitStatus: async () => ({ branch: 'main', dirty: 0, ahead: 0, behind: 0 }), findEditor: async () => undefined, now: () => Date.now(), unityProcesses: async () => [], procs: async () => [], platform: 'linux' } as unknown as ConstructorParameters<typeof SandboxPool>[1],
    );
  const adopt = async (p: SandboxPool, id: string) => {
    fs.mkdirSync(path.join(sb, id), { recursive: true });
    await p.adopt({ id, path: path.join(sb, id), branch: 'main', base: 'origin/x', createdAt: new Date().toISOString() });
  };
  const pool = poolOn(main);
  const seen: string[] = [];
  const sent: { type: string; ok?: boolean; why?: string }[] = [];
  const children = new ChildDaemons({
    cfg: { portalUrl: 'http://127.0.0.1:1', id: 'm', token: 'p', root, repoPath: repo, sandboxes: settings },
    appDir,
    script: '/none.ts',
    nodeArgs: [],
    version: 'v',
    holds: () => ({ total: 6, parentUsed: 0 }),
    handoverBlock: () => pool.inFlight(),
    hostsRun: () => false,
    onFullProfileChange: (on: boolean) => {
      seen.push(on ? 'yield' : 'back');
      if (on) pool.yieldAll('x');
      else pool.takeBack();
    },
    send: (m: (typeof sent)[number]) => void sent.push(m),
    log() {},
    lockSecrets: async (d: string) => void fs.mkdirSync(d, { recursive: true }),
    spawn: () => {
      seen.push('child');
      return fakeProc();
    },
  } as unknown as ConstructorParameters<typeof ChildDaemons>[0]);
  t.after(async () => {
    await children.stopAll();
    CHILDREN.HANDOVER_LOOK_MS = look;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const until = async (f: () => boolean, what: string) => {
    for (let i = 0; i < 1000 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(f(), what);
  };
  return {
    base, main, its, pool, poolOn, adopt, seen, sent, until,
    assign: () => children.assign('final-factory', 4, 2, 'ffm_m_' + 'a'.repeat(48), 'full'),
    leave: async () => {
      await children.unassign('final-factory');
      children.reported('final-factory', { linked: true, version: 'v', drained: true } as Parameters<typeof children.reported>[1]);
    },
  };
}
const ids = (p: SandboxPool) => p.list().map((x) => x.id).sort();
const inFile = (f: string) => (JSON.parse(fs.readFileSync(f, 'utf8')) as { id: string }[]).map((x) => x.id).sort();

/** While `held.on`, `fn` on `file` fails as a lock on Windows makes it fail. */
function lock(t: TestContext, fn: 'readFileSync' | 'openSync', file: string, on: boolean) {
  const held = { on };
  const real = fs[fn] as (...a: unknown[]) => unknown;
  t.mock.method(fs, fn as 'readFileSync', ((p: unknown, ...a: unknown[]) => {
    if (held.on && p === file) throw Object.assign(new Error('EBUSY: made up'), { code: 'EBUSY' });
    return real(p, ...a);
  }) as typeof fs.readFileSync);
  return held;
}

it('a save that failed is made again before the sandboxes change hands, and they wait while it cannot be', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  const held = lock(t, 'openSync', r.main, true);
  await r.adopt(r.pool, 'new2');
  assert.deepEqual(inFile(r.main), ['old1'], 'the disk refused it');
  assert.match(r.pool.inFlight() ?? '', /could not be saved/);
  await r.assign();
  assert.ok(!r.seen.includes('child'), 'nothing changes hands');
  held.on = false;
  await r.until(() => r.seen.includes('child'), 'it goes on once saved');
  assert.deepEqual(inFile(r.its), ['new2', 'old1']);
});

it('the same with the second daemon: it is not done while its list is not saved', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.assign();
  await r.until(() => r.seen.includes('child'), 'started');
  const child = r.poolOn(r.its);
  const held = lock(t, 'openSync', r.its, true);
  await r.adopt(child, 'made-by-it');
  assert.match(child.inFlight() ?? '', /could not be saved/);
  held.on = false;
  await r.until(() => child.inFlight() === undefined, 'saved');
  await r.leave();
  await r.until(() => r.seen.includes('back'), 'given back');
  assert.deepEqual(ids(r.pool), ['made-by-it', 'old1']);
});

it('given back while the file cannot be read: the pool waits for it, writes nothing, and never takes an older list', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.adopt(r.pool, 'old2');
  await r.assign();
  await r.until(() => r.seen.includes('child'), 'started');
  const child = r.poolOn(r.its);
  child.release('old1');
  await r.adopt(child, 'made-by-it');
  const held = lock(t, 'readFileSync', r.main, true);
  await r.leave();
  await r.until(() => r.seen.includes('back'), 'given back');
  assert.match(r.pool.listUnread ?? '', /cannot be read yet/);
  assert.match(r.pool.inFlight() ?? '', /cannot be read yet/);
  assert.throws(() => r.pool.release('old2'), /cannot be read yet/);
  await assert.rejects(async () => r.adopt(r.pool, 'too-soon'), /cannot be read yet/);
  held.on = false;
  assert.deepEqual(inFile(r.main), ['made-by-it', 'old2']);
  await r.pool.tick();
  assert.equal(r.pool.listUnread, undefined);
  assert.deepEqual(ids(r.pool), ['made-by-it', 'old2']);
});

it('a daemon that starts while its list cannot be read holds it as unread, not as empty', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.assign();
  await r.until(() => r.seen.includes('child'), 'started');
  const held = lock(t, 'readFileSync', r.its, true);
  const child = r.poolOn(r.its);
  assert.ok(child.listUnread);
  held.on = false;
  await child.tick();
  assert.deepEqual(ids(child), ['old1']);
  assert.deepEqual(fs.readdirSync(path.dirname(r.its)).filter((f) => f.includes('damaged')), [], 'the file was not moved');
});

it('a disk that cannot give the file back (a bad sector) is damage: the older version serves, as before', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.adopt(r.pool, 'old2');
  const real = fs.readFileSync as (...a: unknown[]) => unknown;
  t.mock.method(fs, 'readFileSync', ((p: unknown, ...a: unknown[]) => {
    if (p === r.main) throw Object.assign(new Error('EIO: made up'), { code: 'EIO' });
    return real(p, ...a);
  }) as typeof fs.readFileSync);
  const again = r.poolOn(r.main);
  assert.equal(again.listUnread, undefined);
  assert.deepEqual(ids(again), ['old1']);
});

it('a file torn while the pool ran is written again from what the pool knows before it changes hands', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.adopt(r.pool, 'new2');
  // A look over the sandboxes holds a handover back until it is done, and the daemon asks again (w11807: it runs off the loop).
  await r.until(() => r.pool.inFlight() === undefined, 'looked over');
  fs.writeFileSync(r.main, '[{"id":');
  assert.equal(r.pool.saveForHandover(), undefined);
  assert.deepEqual(inFile(r.main), ['new2', 'old1']);
});

it('a list that is lost, every version of it: the hub is told that the older one serves', async (t) => {
  const r = rig(t);
  await r.adopt(r.pool, 'old1');
  await r.assign();
  await r.until(() => r.seen.includes('child'), 'started');
  await r.adopt(r.poolOn(r.its), 'made-by-it');
  for (const f of [r.its, 1, 2, 3].map((k) => (typeof k === 'string' ? k : `${r.its}.${k}`))) if (fs.existsSync(f)) fs.writeFileSync(f, '\0\0\0');
  await r.leave();
  await r.until(() => r.seen.includes('back'), 'given back');
  assert.deepEqual(ids(r.pool), ['old1']);
  assert.ok(r.sent.some((m) => m.type === 'project_rollout' && m.ok === false && /list of game sandboxes is lost/.test(m.why ?? '')));
});

it('agent hosts that cannot be read count as running; none, a gone one and an old garbled one do not', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-hosts-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'hosts');
  assert.equal((await liveHosts(root)).length > 0, false, 'no folder');
  const file = path.join(root, 's1', 'host.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assert.equal((await liveHosts(root)).length > 0, false, 'no record');
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345 }));
  assert.equal((await liveHosts(root)).length > 0, false, 'gone');
  const held = lock(t, 'readFileSync', file, true);
  assert.equal((await liveHosts(root)).length > 0, true, 'locked');
  held.on = false;
  fs.writeFileSync(file, '\0\0');
  assert.equal((await liveHosts(root)).length > 0, true, 'garbled, written just now');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(file, old, old);
  assert.equal((await liveHosts(root)).length > 0, false, 'garbled, long ago');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid }));
  assert.equal((await liveHosts(root)).length > 0, true, 'running');
});
