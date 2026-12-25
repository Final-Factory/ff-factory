import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { daemonSccacheLayout } from '../server/agentSccache.ts';
import { checkoutPinFile } from '../server/checkoutPin.ts';
import { appendCleanupLogOffLoop, passMarkerOffLoop, staleAtOffLoop, unpushedWorkWhy } from '../server/cleanup.ts';
import { planUsageOffLoop } from '../server/planUsage.ts';
import { startSlotHomes, sweepSlotStagesAsync } from '../server/claudeHome.ts';
import { pinnedOps } from '../server/fsLink.ts';
import { copyTree } from '../server/proc.ts';
import { startCheck } from '../server/startChecks.ts';
import { useSpawnThread } from '../server/spawnThread.ts';
import { rescueRefusalsFile } from './rescueRefusal.ts';
import { HOST_PROTOCOL, HostedSession, hostFiles, LineTail } from './agentHost.ts';
import { probeBaseline } from './baseline.ts';
import { sweepClosedClones } from './closedCloneRescue.ts';
import { daemonOwnSccache } from './compileCacheBreaker.ts';
import { Daemon } from './daemon.ts';
import { healRecordFile, readHelperBaseline } from './helperBaseline.ts';
import { ghAppPaths, readGhAppTokens, writeSessionTokens } from './ghApp.ts';
import { useDaemonGh } from './evidenceGate.ts';
import { listRealFolder, renameInRealFolder, unlinkLfsObjects } from './lfsUnlink.ts';
import { labelLow, LowCopies, type ExecSync } from './lowIntegrity.ts';
import { realGhRun } from './ownerSecrets.ts';
import { probeMaxEvents } from './maxEventsFence.ts';
import { sweepPausedClones } from './pausedClones.ts';
import { playersBroker } from './playersBroker.ts';
import { pinnedToolLookup } from './sharedCaches.ts';
import { TestHistorySpool } from './testHistorySpool.ts';
import { SlotCaches, slotCachesRoot } from './slotCaches.ts';
import { liveFfuSlotMaxLater, writeFfuSlotCount } from './ffuSlots.ts';
import { ancestorsKept, forgetAncestors, keepAncestorsIn, onGithub } from './onGithub.ts';
import { reqFile, slotRpcHandlers } from './unitySlots.ts';
import { SlotLeavings, type LeavingsOptions } from './slotLeavings.ts';

/**
 * w11127: on BEAST one realpath of the daemon's first minutes took up to 109 s, and each start-up step that made one held the
 * daemon for as long. None of these steps asks where a path really is on the event loop.
 */

function tmp(t: TestContext): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11127-')));
  // A daemon a test started may still have a file write under way here: one more try instead of ENOTEMPTY.
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return d;
}

/** The realpaths this thread makes while `fn` runs (a worker thread has an fs of its own). */
async function realpathsOnLoop<T>(t: TestContext, fn: () => Promise<T>): Promise<{ value: T; asked: string[] }> {
  const spies = [t.mock.method(fs.realpathSync, 'native'), t.mock.method(fs, 'realpathSync')];
  try {
    const value = await fn();
    return { value, asked: spies.flatMap((s) => s.mock.calls.map((c) => String(c.arguments[0]))) };
  } finally {
    for (const s of spies) s.mock.restore();
  }
}

test('w11127: the slot homes are made without a realpath on the event loop', async (t) => {
  const worker = path.join(tmp(t), 'claude');
  fs.mkdirSync(worker);
  const env = { CLAUDE_CONFIG_DIR: worker, FF_CLAUDE_WORKER_DIR: worker } as NodeJS.ProcessEnv;
  const { value, asked } = await realpathsOnLoop(t, () => startSlotHomes(env, 'on', ['slot1', 'agent1']));
  assert.match(value ?? '', /slot1 .*made/);
  assert.ok(fs.existsSync(path.join(worker, 'ff-slots', 'agent1', 'projects')));
  assert.deepEqual(asked, []);
});

test('w11127: the player lease sweep makes no realpath on the event loop', async (t) => {
  const root = tmp(t);
  const lease = path.join(root, 'players', 'slot2-0', 'leases', 'h-40792-17c16724.json');
  fs.mkdirSync(path.dirname(lease), { recursive: true });
  fs.writeFileSync(lease, JSON.stringify({ pid: 40792, host: 'h', session: 's', time: 1 }));
  const broker = playersBroker({ root, host: 'h', sandboxPath: () => undefined, copy: async () => undefined, removeTree: async () => {}, launch: async () => ({ refused: 'not here' }), alive: () => false, startedAt: async () => new Map(), log: () => {} });
  const { value, asked } = await realpathsOnLoop(t, () => broker.sweepLeases());
  assert.equal(value, 1);
  assert.deepEqual(asked, []);
});

function leavings(root: string, more: Partial<LeavingsOptions> = {}) {
  return new SlotLeavings({ root, slotsDir: path.join(root, 'unity-slots'), appDir: path.join(root, 'daemon'), folderThere: () => false, inUse: () => false, sessionKept: () => false, remove: async (d) => fs.rmSync(d, { recursive: true, force: true }), ...more });
}

test('w11127: what deleted light folders left is looked at and removed without a realpath on the event loop', async (t) => {
  const root = tmp(t);
  for (const d of ['cache/slots/agent9/uv', 'cache/slots/agent8/uv', 'test-history/agent9', 'claude/ff-slots/agent9']) fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true });
  const l = leavings(root);
  const { value, asked } = await realpathsOnLoop(t, async () => [(await l.dropCache('agent8')).removed.length, (await l.sweep(2)).removed.length]);
  assert.deepEqual(value, [1, 3]);
  assert.deepEqual(asked, []);
});

test('w11127: a number used again while its folder was being looked at keeps what it has', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'cache', 'slots', 'agent9', 'uv'), { recursive: true });
  let asked = 0;
  const l = leavings(root, { inUse: () => ++asked > 1 });
  let moved = false;
  assert.deepEqual(await l.dropCache('agent9', () => (moved = true)), { removed: [], kept: [] });
  assert.ok(moved, 'the new folder is not held back');
  assert.ok(fs.existsSync(path.join(root, 'cache', 'slots', 'agent9', 'uv')));
});

test('w11127: a folder set aside that is a link is never removed', async (t) => {
  const root = tmp(t);
  const away = tmp(t);
  fs.writeFileSync(path.join(away, 'kept.txt'), 'x');
  fs.mkdirSync(path.join(root, 'cache', 'slots'), { recursive: true });
  fs.symlinkSync(away, path.join(root, 'cache', 'slots', '.ff-left-agent9-1'), 'junction');
  const removed: string[] = [];
  const pass = await leavings(root, { remove: async (d) => removed.push(d) }).sweep(2);
  assert.deepEqual(removed, []);
  assert.match(pass.kept[0]?.why ?? '', /a link/);
  assert.ok(fs.existsSync(path.join(away, 'kept.txt')));
});

test('w11127: the hello\'s tool probes check the pinned tools without a realpath on the event loop', async (t) => {
  const root = tmp(t);
  const ran: string[] = [];
  const { value, asked } = await realpathsOnLoop(t, () =>
    probeBaseline({ run: async (cmd) => (ran.push(cmd), { code: 0, stdout: 'x 1.2.3', stderr: '' }), cfg: {}, root, appDir: path.join(root, 'daemon'), home: root, helpers: {} }),
  );
  assert.equal(value.tools.gh, '1.2.3');
  assert.ok(ran.includes('git'));
  assert.deepEqual(asked, []);
});

test('w11127: the sweeps of stopped and closed workers\' clones make no realpath on the event loop', async (t) => {
  const root = tmp(t);
  const session = path.join(root, 'tmp', 'ffa-1234abcd');
  const clone = path.join(session, 'ffu');
  const borrower = path.join(session, 'borrower');
  fs.mkdirSync(clone, { recursive: true });
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=dev', '-c', 'user.email=1+dev@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  git(clone, 'init', '-q');
  git(clone, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'only here');
  const lines: string[] = [];
  const base = { root, tempRoots: [path.join(root, 'tmp')], low: false, still: () => true, user: async () => undefined, size: async (d: string) => (d.endsWith('.git') ? 1 : 1e9), log: (l: string) => void lines.push(l), now: () => Date.now() + 30 * 24 * 60 * 60_000 };

  const paused = await realpathsOnLoop(t, () => sweepPausedClones({ ...base, paused: [session], remove: false }));
  assert.deepEqual(paused.value.map((d) => d.dir), [clone], lines.join('\n'));
  assert.deepEqual(paused.asked, []);

  git(session, 'clone', '-q', '--shared', clone, borrower);
  git(borrower, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
  const closed = await realpathsOnLoop(t, () => sweepClosedClones({ ...base, closed: [session], act: false, guard: () => undefined, isPrivate: async () => true, rescue: async () => assert.fail('nothing is saved') }));
  assert.ok(lines.some((l) => l.includes(`another clone lives off it (${borrower})`)), lines.join('\n'));
  assert.deepEqual(closed.asked, []);
});

/** The calls of `names` this thread makes while `fn` runs, on a path (or handle) `mine` picks. */
async function callsOnLoop<T>(t: TestContext, names: readonly ('copyFileSync' | 'openSync' | 'readFileSync' | 'unlinkSync' | 'rmSync' | 'fstatSync')[], mine: (p: string) => boolean, fn: () => Promise<T>): Promise<{ value: T; calls: string[] }> {
  const spies = names.map((n) => ({ n, spy: t.mock.method(fs, n) }));
  try {
    const value = await fn();
    return { value, calls: spies.flatMap(({ n, spy }) => spy.mock.calls.map((c) => String((c.arguments as unknown[])[0])).filter(mine).map((p) => `${n} ${path.basename(p)}`)) };
  } finally {
    for (const { spy } of spies) spy.mock.restore();
  }
}

test('w11127: the fence labelling asks for links on its thread, and still refuses a planted one', async (t) => {
  const root = tmp(t);
  const real = path.join(root, 'sandboxes');
  const outside = path.join(tmp(t), 'outside');
  const planted = path.join(root, 'planted');
  for (const d of [real, path.join(outside, 'below')]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(outside, planted, 'junction');
  const asked: string[] = [];
  const exec = async (_cmd: string, args: string[]) => {
    asked.push(args.join(' '));
    return { code: 0, stdout: '', stderr: '' };
  };
  const said: string[] = [];
  const r = await realpathsOnLoop(t, () => labelLow({ dirs: [real, planted, path.join(planted, 'below')], files: [], guard: [root] }, exec, (l) => void said.push(l), 'BEAST\\rydin'));
  assert.ok(asked.some((a) => a.includes(real)), 'the real folder is labelled');
  assert.ok(!asked.some((a) => a.includes(planted) || a.includes(outside)), asked.join('\n'));
  assert.ok(said.some((l) => l.includes(planted)), said.join('\n'));
  assert.deepEqual(r.asked, []);
});

test('w11127: a folder whose link check could not be made is not labelled, and the labelling says it failed', async (t) => {
  const root = tmp(t);
  const asked: string[] = [];
  const said: string[] = [];
  const exec = async (_cmd: string, args: string[]) => (asked.push(args.join(' ')), { code: 0, stdout: '', stderr: '' });
  const isLink = () => {
    throw new Error('the fence-check thread ended');
  };
  assert.equal(await labelLow({ dirs: [path.join(root, 'sandboxes')], files: [], guard: [root] }, exec, (l) => void said.push(l), 'BEAST\\rydin', isLink), false);
  assert.deepEqual(asked.filter((a) => a.includes('/setintegritylevel')), []);
  assert.ok(said.some((l) => l.includes(root) && l.includes('the fence-check thread ended')), said.join('\n'));
});

const labelled: ExecSync = (cmd, args) =>
  cmd === 'powershell.exe'
    ? { code: 0, stdout: 'ok\r\n', stderr: '' }
    : { code: 0, stdout: args.length === 1 ? `${args[0]} OWNER RIGHTS:(RX)\r\nNT AUTHORITY\\SYSTEM:(F)\r\nBUILTIN\\Administrators:(F)\r\nMandatory Label\\Low Mandatory Level:(NW)\r\n` : '', stderr: '' };

test('w11127: a Low copy is hashed, copied and an old one removed off the event loop', async (t) => {
  const root = tmp(t);
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'node v24');
  const dir = path.join(root, 'tools', 'low');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'node-10-20.exe');
  fs.writeFileSync(old, 'node v22');
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), labelled, 'BEAST\\rydin', undefined, undefined, async (c, a) => labelled(c, a));
  const r = await callsOnLoop(t, ['copyFileSync', 'openSync', 'readFileSync', 'unlinkSync', 'rmSync'], (p) => p === exe || p.startsWith(dir), () => copies.makeAsync(exe));
  assert.ok(r.value, said.join('\n'));
  assert.equal(fs.readFileSync(r.value, 'utf8'), 'node v24');
  assert.ok(!fs.existsSync(old));
  assert.deepEqual(r.calls.filter((c) => !c.endsWith('.part') || c.startsWith('copyFileSync')), []);
  assert.equal(copies.check(r.value), r.value);
});

test('w11127: Low copies made at the same time keep each other', async (t) => {
  const root = tmp(t);
  const exes = ['node.exe', 'claude.exe', 'agy.exe'].map((n) => path.join(root, n));
  for (const e of exes) fs.writeFileSync(e, e);
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), labelled, 'BEAST\\rydin', undefined, undefined, async (c, a) => labelled(c, a));
  const made = await Promise.all([...exes, ...exes].map((e) => copies.makeAsync(e)));
  for (const [i, c] of made.entries()) {
    assert.ok(c, said.join('\n'));
    assert.equal(fs.readFileSync(c, 'utf8'), exes[i % exes.length]);
    assert.equal(copies.check(c), c);
  }
});

test('w11127: a pinned tool looked for on a thread is kept as the lookup\'s own answer', () => {
  let now = 0;
  let looks = 0;
  const said: string[] = [];
  const lookup = pinnedToolLookup<string>((why) => (looks++, why('no file'), undefined), { now: () => now, recheckMs: 60_000, onHit: (f, wasMiss) => void said.push(`${f} ${wasMiss}`), onFirstMiss: (why) => void said.push(why) });
  assert.ok(lookup.due());
  lookup.keep(undefined, 'no file');
  assert.equal(lookup(), undefined);
  assert.equal(looks, 0, 'a fresh miss is not looked up again');
  assert.ok(!lookup.due());
  now = 60_000;
  assert.ok(lookup.due());
  lookup.keep('/tools/uv', '');
  lookup.keep(undefined, 'late');
  assert.equal(lookup(), '/tools/uv');
  assert.deepEqual(said, ['no file', '/tools/uv true']);
  assert.equal(looks, 0);
});

test("w11127: the poll timer's tail asks its file's size off the event loop", async (t) => {
  const file = path.join(tmp(t), 'out.jsonl');
  fs.writeFileSync(file, 'one\n');
  const lines: string[] = [];
  const tail = new LineTail(file, (l) => lines.push(l), 0, 60_000);
  t.after(() => tail.close());
  tail.poll();
  fs.appendFileSync(file, 'two\n');
  let after = 0;
  const { calls } = await callsOnLoop(t, ['fstatSync'], () => true, async () => {
    tail.poll(true, () => after++);
    while (tail.closing > 0) await new Promise((r) => setTimeout(r, 5));
    tail.poll(true, () => after++);
    while (tail.closing > 0) await new Promise((r) => setTimeout(r, 5));
  });
  assert.deepEqual(lines, ['one', 'two']);
  assert.equal(after, 1, 'only a read is followed by a save of the offset');
  assert.deepEqual(calls, []);
});

test("w11127: the owner's gh login is asked for off the event loop, with its answer, exit code and input kept", async (t) => {
  useDaemonGh(process.execPath);
  useSpawnThread(true, () => {});
  const spy = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => {
    useDaemonGh(undefined);
    useSpawnThread(false);
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  const echo = "process.stdin.on('data', (d) => process.stdout.write(d)).on('end', () => { process.stderr.write('said'); process.exitCode = 3; })";
  assert.deepEqual(await realGhRun(['-e', echo], { input: 'typed' }), { code: 3, stdout: 'typed', stderr: 'said' });
  assert.deepEqual(await realGhRun(['-e', "process.stdin.resume().on('end', () => console.log('done'))"]), { code: 0, stdout: 'done\n', stderr: '' });
  useDaemonGh(path.join(tmp(t), 'no-gh.exe'));
  const none = await realGhRun(['auth', 'status']);
  assert.equal(none.code, null);
  assert.match(none.stderr, /ENOENT/);
  assert.equal(spy.mock.callCount(), 0);
});

test("w11127: a sandbox's LFS objects are walked and replaced without a folder check on the event loop", async (t) => {
  const root = tmp(t);
  const slot = path.join(root, 'slot1');
  const oid = crypto.createHash('sha256').update('asset').digest('hex');
  const at = (base: string) => path.join(base, oid.slice(0, 2), oid.slice(2, 4), oid);
  const mine = at(path.join(slot, '.git', 'lfs', 'objects'));
  const store = at(path.join(root, 'store'));
  for (const f of [mine, store]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(store, 'asset');
  fs.linkSync(store, mine);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(slot, '.git', 'lfs', 'objects', 'ff'), 'junction');
  const spies = (['lstatSync', 'readdirSync', 'renameSync'] as const).map((n) => t.mock.method(fs, n));
  const res = await unlinkLfsObjects(slot, undefined, tmp(t));
  const calls = spies.flatMap((s) => s.mock.calls.map((c) => String((c.arguments as unknown[])[0]))).filter((p) => p.startsWith(slot));
  for (const s of spies) s.mock.restore();
  assert.equal(res.replaced, 1, res.skipped.join('\n'));
  assert.equal(fs.statSync(store).nlink, 1);
  assert.deepEqual(calls, []);
});

test('w11127: the LFS folder listing and rename refuse a folder that is a link', (t) => {
  const root = tmp(t);
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'f'), 'kept');
  const base = path.join(root, 'base');
  fs.mkdirSync(base);
  fs.symlinkSync(real, path.join(base, 'in'), 'junction');
  fs.writeFileSync(path.join(base, 'tmp'), 'new');
  assert.equal(listRealFolder(base, path.join(base, 'in')), 'linked');
  assert.equal(renameInRealFolder(base, path.join(base, 'tmp'), path.join(base, 'in', 'f')), false);
  assert.equal(fs.readFileSync(path.join(real, 'f'), 'utf8'), 'kept');
  assert.deepEqual(listRealFolder(root, real), [{ name: 'f', dir: false, file: true }]);
});

test('w11127: the programs of a daemon start are started off the event loop', async (t) => {
  const root = tmp(t);
  const src = path.join(root, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'f'), 'copied');
  const workers = path.join(root, 'claude');
  fs.mkdirSync(path.join(workers, 'ff-slots'), { recursive: true });
  useSpawnThread(true, () => {});
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const;
  const spies = names.map((n) => t.mock.method(childProcess, n));
  syncBuiltinESMExports();
  t.after(() => {
    useSpawnThread(false);
    for (const s of spies) s.mock.restore();
    syncBuiltinESMExports();
  });
  const probe = await probeMaxEvents('a test fence', [process.execPath, '-e', "console.log('REFUSED')"], 'f');
  assert.equal(probe.refused, true, probe.line);
  await copyTree(src, path.join(root, 'dst'));
  assert.equal(fs.readFileSync(path.join(root, 'dst', 'f'), 'utf8'), 'copied');
  await pinnedOps(root, path.join(root, 'made'), { make: true }, []);
  assert.ok(fs.existsSync(path.join(root, 'made')));
  assert.deepEqual(await sweepSlotStagesAsync(workers, ['slot1']), []);
  assert.deepEqual(spies.map((s, i) => `${names[i]} ${s.mock.callCount()}`), names.map((n) => `${n} 0`));
});

/** The files under `root` this thread reads, looks at or renames while `fn` runs. */
async function filesOnLoop<T>(t: TestContext, touches: (file: string) => boolean, fn: () => Promise<T>): Promise<{ value: T; asked: string[] }> {
  const names = ['statSync', 'lstatSync', 'readFileSync', 'readdirSync', 'existsSync', 'openSync', 'writeFileSync', 'renameSync'] as const;
  const spies = names.map((name) => ({ name, spy: t.mock.method(fs, name) }));
  try {
    const value = await fn();
    const asked = spies.flatMap(({ name, spy }) => spy.mock.calls.flatMap((c) => c.arguments.slice(0, name === 'renameSync' ? 2 : 1).map(String)).filter(touches).map((f) => `${name} ${f}`));
    return { value, asked };
  } finally {
    for (const { spy } of spies) spy.mock.restore();
  }
}

async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('w11127: an agent host is looked at without a file call on the event loop, late or fresh', async (t) => {
  const root = tmp(t);
  const logs: string[] = [];
  const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root, out: () => {}, events: new EventEmitter(), handlers: () => ({}), editorUp: () => undefined, changed: () => {}, log: (l: string) => void logs.push(l),
    spec: () => ({ cwd: root }), launch: () => process.pid, scopeEndCause: async () => undefined,
    procs: { alive: () => true, startedAt: async () => undefined, killTree: async () => {}, sleep: async () => {} },
  } as never);
  t.after(async () => {
    s.detach();
    await s.settled();
  });
  const f = hostFiles(path.join(root, 'sess'));
  s.send('first');
  const record = (pid: number) => JSON.stringify({ hostProtocol: HOST_PROTOCOL, sessionId: 'sess', pid, startedAt: new Date().toISOString() });
  fs.writeFileSync(f.beat, '0');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(f.beat, old, old);
  const stale = await filesOnLoop(t, (file) => file === f.beat, async () => {
    fs.writeFileSync(f.host, record(process.pid));
    await until('the late heartbeat', () => logs.some((l) => /no heartbeat for 30 s/.test(l)));
    fs.utimesSync(f.beat, new Date(), new Date());
    await until('the fresh heartbeat', () => logs.some((l) => /its heartbeat is back/.test(l)));
  });
  assert.deepEqual(stale.asked, []);
  assert.equal(s.hostRunning, true);
});

test('w11127: the daemon\'s own sccache is checked without a file call on the event loop', async (t) => {
  const appDir = tmp(t);
  const lines: string[] = [];
  const { dir, exe } = daemonSccacheLayout(appDir);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'not the pinned one');
  const { value, asked } = await filesOnLoop(t, (f) => f.startsWith(dir), async () => daemonOwnSccache(appDir, (l) => void lines.push(l))());
  assert.equal(value, undefined, 'a copy without its stamp is not used');
  assert.equal(lines.length, 1);
  assert.deepEqual(asked, []);
});

test('w11127: the daemon writes the checkout pin and the bench priorities without a file call on the event loop, the last ones sent', async (t) => {
  const root = tmp(t);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11127-box', token: 't', repoPath: root, appDir: root, root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  const dd = d as unknown as { onMessage(m: unknown): void };
  const pin = checkoutPinFile(root);
  const priorities = path.join(root, 'daemon', 'bench.queue', 'priorities.json');
  const text = (f: string) => fs.promises.readFile(f, 'utf8').catch(() => '');
  const { asked } = await filesOnLoop(t, (f) => f.startsWith(pin) || f.startsWith(path.dirname(priorities)), async () => {
    for (const checkoutPin of ['enforce', 'warn']) dd.onMessage({ type: 'cleanup_config', config: { checkoutPin } });
    for (const singleWorker of [false, true]) dd.onMessage({ type: 'bench_priorities', sessions: {}, singleWorker });
    // Read only once nothing writes: Windows refuses a rename over a file that is being read.
    await until('the priorities', () => !(d as unknown as { benchBusy: boolean }).benchBusy);
    await startCheck('notes', 'benchTickets', root);
    const got = [await text(pin), await text(priorities)];
    assert.match(got[0]!, /"warn"/);
    assert.match(got[1]!, /"single_worker": ?true/);
  });
  assert.deepEqual(asked, []);
});

test('w11127: a checkout pin or rescue refusals file that could not be written is written again', async (t) => {
  const root = tmp(t);
  const pin = checkoutPinFile(root);
  const refusals = rescueRefusalsFile(root);
  for (const f of [pin, refusals]) fs.mkdirSync(path.join(f, 'in the way'), { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11127-pin', token: 't', repoPath: root, appDir: root, root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  (d as unknown as { onMessage(m: unknown): void }).onMessage({ type: 'cleanup_config', config: { checkoutPin: 'enforce' } });
  await startCheck('notes', 'benchTickets', root);
  for (const f of [pin, refusals]) {
    assert.ok(fs.statSync(f).isDirectory());
    fs.rmSync(f, { recursive: true });
  }
  await until('both files', () => fs.existsSync(pin) && fs.existsSync(refusals));
  assert.match(fs.readFileSync(pin, 'utf8'), /"enforce"/);
  assert.match(fs.readFileSync(refusals, 'utf8'), /"on"/);
});

test('w11127: the clean-up looks at a clone\'s submodules and their git folders without a file call on the event loop, and still finds their work', async (t) => {
  const root = tmp(t);
  const repo = path.join(root, 'repo');
  const sub = path.join(repo, 'sub');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  for (const dir of [repo, sub]) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'c');
  }
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(sub, 'rev-parse', 'HEAD')},sub`);
  const left = path.join(repo, '.git', 'modules', 'left');
  fs.mkdirSync(path.dirname(left), { recursive: true });
  git(root, 'clone', '-q', '--bare', sub, left);
  git(left, 'remote', 'remove', 'origin');
  const looked = new Set([path.join(sub, '.git'), path.dirname(left), path.join(left, 'HEAD'), path.join(left, 'objects')]);
  const { value, asked } = await filesOnLoop(t, (f) => looked.has(f), () => unpushedWorkWhy(repo));
  assert.match(value ?? '', /submodule sub: /);
  assert.match(value ?? '', /submodule git folder \.git\/modules\/left/);
  // isBareRepo's own existsSync stays: it is asked for every clone, submodule or not.
  assert.deepEqual(asked.filter((a) => a !== `existsSync ${path.join(sub, '.git')}`), []);
});

/** The synchronous file calls this thread makes on a path under `dir` while `fn` runs. */
async function fileCallsOnLoop<T>(t: TestContext, dir: string, fn: () => Promise<T>): Promise<{ value: T; made: string[] }> {
  const names = ['openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'rmSync', 'renameSync', 'mkdirSync', 'realpathSync'] as const;
  const spies = names.map((n) => ({ n: n as string, s: t.mock.method(fs, n) }));
  const native = { n: 'realpathSync.native', s: t.mock.method(fs.realpathSync, 'native') };
  try {
    const value = await fn();
    return { value, made: [...spies, native].flatMap(({ n, s }) => s.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dir)).map((c) => `${n} ${String(c.arguments[0])}`)) };
  } finally {
    for (const { s } of [...spies, native]) s.mock.restore();
  }
}

test("w11127: the test-history look, the clean-up's own files and a loose copy's look make no file call on the event loop", async (t) => {
  const root = tmp(t);
  const spoolDir = path.join(root, 'test-history');
  fs.mkdirSync(spoolDir);
  const running = path.join(spoolDir, '20261203T082000000Z-0123abcd.running.json');
  fs.writeFileSync(running, `{"owner":{"pid":777},"project":"x"}`);
  fs.utimesSync(running, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  const sent: string[] = [];
  const spool = new TestHistorySpool({ root, places: () => [], send: (m) => (sent.push(m.type), true), log: () => {}, alive: () => false });
  const said: string[] = [];
  const say = (l: string) => void said.push(l);
  const marker = passMarkerOffLoop(root, say);
  const loose = path.join(root, 'notes.md');
  fs.writeFileSync(loose, 'x');
  const { value, made } = await fileCallsOnLoop(t, root, async () => {
    const n = await spool.tick();
    marker.save({ startedAt: 1, trigger: 'hourly' });
    marker.save({ startedAt: 1, trigger: 'hourly', step: 'cap', stepAt: 2 });
    staleAtOffLoop(root, say).save(3);
    appendCleanupLogOffLoop(root, { a: 1 }, say);
    appendCleanupLogOffLoop(root, { b: 2 }, say);
    const state = await startCheck('sweep', 'looseState', root, ['notes.md']);
    // The lane answers in order: this one is after every write above.
    await startCheck('notes', 'isLink', root);
    return { n, state };
  });
  assert.deepEqual(made, []);
  assert.deepEqual(said, []);
  assert.equal(value.n, 1);
  assert.deepEqual(sent, ['test_history']);
  assert.ok(typeof value.state !== 'string' && value.state.bytes === 1);
  assert.equal(marker.load()?.step, 'cap', 'the last write wins');
  assert.equal(fs.readFileSync(path.join(root, 'cleanup-log.jsonl'), 'utf8'), '{"a":1}\n{"b":2}\n');
  marker.clear();
  await startCheck('notes', 'isLink', root);
  assert.equal(marker.load(), undefined);
  const gone = path.join(root, 'daemon');
  const stale = staleAtOffLoop(gone, say);
  assert.equal(stale.load(), undefined);
  stale.save(3);
  assert.equal(staleAtOffLoop(gone, say).load(), 3, "a new install's first turn is there at once, as the label pass needs it");
  fs.rmSync(gone, { recursive: true });
  passMarkerOffLoop(gone, say).save({ startedAt: 1, trigger: 'hourly' });
  stale.save(4);
  appendCleanupLogOffLoop(gone, { a: 1 }, say);
  await startCheck('notes', 'isLink', root);
  assert.equal(fs.existsSync(gone), false, 'a late write does not bring back a removed folder');
});

test("w11127: a clone's config is not read on the event loop when its unpushed work is asked for", async (t) => {
  const root = tmp(t);
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', clone]);
  const git = (...a: string[]) => execFileSync('git', ['-C', clone, '-c', 'user.name=a', '-c', 'user.email=a@example.org', ...a]);
  git('commit', '-q', '--allow-empty', '-m', 'one');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'HEAD:main');
  git('fetch', '-q', 'origin');
  const { made } = await fileCallsOnLoop(t, clone, () => unpushedWorkWhy(clone));
  assert.deepEqual(made.filter((m) => /^(readFileSync|openSync) .*[\\/]config$/.test(m)), []);
});

test('w11127: the plan usage request runs on a thread, and its answer or its failure comes back', async (t) => {
  const dir = tmp(t);
  const file = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, name), body);
    return pathToFileURL(path.join(dir, name));
  };
  const slow = file('slow.mjs', `import { parentPort, workerData } from 'node:worker_threads'; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); parentPort.postMessage({ value: { reply: workerData.env.A, account: {} } });`);
  let turns = 0;
  const timer = setInterval(() => turns++, 20);
  const got = await planUsageOffLoop({ A: 'x' }, { cwd: dir }, slow).finally(() => clearInterval(timer));
  assert.deepEqual(got, { reply: 'x', account: {} });
  assert.ok(turns >= 5, `the event loop ran on meanwhile (${turns} turns)`);
  await assert.rejects(planUsageOffLoop({}, { cwd: dir }, file('ends.mjs', '')), /ended without an answer/);
  await assert.rejects(planUsageOffLoop({}, { cwd: dir, claudeExecutable: path.join(dir, 'no-claude') }), (e: Error) => !/without an answer/.test(e.message));
});

test("w11127: new GitHub App tokens reach every live run's file without a file call on the event loop, and a run that starts meanwhile gets them too", async (t) => {
  const root = tmp(t);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11127-tokens', token: 't', repoPath: root, appDir: root, root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  const env = { FF_GH_APP_NAMES: 'an-app', GH_TOKEN: 'the-run-s-own' };
  const dd = d as unknown as { onMessage(m: unknown): void; ghApp: unknown; entries: Map<string, unknown>; ghAppOwnFile(id: string, env: unknown): string | undefined };
  const p = ghAppPaths(root);
  dd.ghApp = { bin: p.bin, file: p.file, helper: 'x' };
  const entry = { s: { info: { id: 'x' }, stop: () => {}, dispose: () => {} }, spec: { env } };
  const token = (v: string) => ({ app: 'an-app', token: v, repos: [], owners: ['o'], expiresAt: '2099-01-01T00:00:00Z' });
  const file = (id: string) => path.join(p.sessions, id, 'tokens.json');
  for (const id of ['live', 'back', 'dead']) writeSessionTokens(file(id), ['an-app'], [token('old')] as never);
  const old = Date.now() / 1000 - 2 * 24 * 3600;
  for (const id of ['back', 'dead']) fs.utimesSync(path.dirname(file(id)), old, old);
  dd.entries.set('live', entry);
  t.after(() => dd.entries.clear());
  const { made } = await fileCallsOnLoop(t, p.dir, async () => {
    dd.onMessage({ type: 'gh_app_tokens', tokens: [token('one')] });
    dd.onMessage({ type: 'gh_app_tokens', tokens: [token('two')] });
    await startCheck('notes', 'benchTickets', root);
  });
  assert.deepEqual(made, []);
  assert.deepEqual([p.file, file('live')].map((f) => readGhAppTokens(f).map((x) => x.token)), [['two'], ['two']], 'the last ones sent');
  assert.equal(fs.existsSync(path.dirname(file('dead'))), false);

  writeSessionTokens(file('back'), ['an-app'], [token('old')] as never);
  fs.utimesSync(path.dirname(file('back')), old, old);
  dd.onMessage({ type: 'gh_app_tokens', tokens: [token('three')] });
  dd.entries.set('back', entry);
  dd.ghAppOwnFile('new', env);
  assert.deepEqual(readGhAppTokens(file('new')).map((x) => x.token), ['three'], 'not the ones still in the file');
  await startCheck('notes', 'benchTickets', root);
  await until("the file of a run that came back while its old folder went", () => readGhAppTokens(file('back')).some((x) => x.token === 'three'));
});

test("w11127: the Windows helper baseline reads its files on the thread, and still sees them", async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'root.json'), '{}');
  fs.writeFileSync(healRecordFile(root), JSON.stringify({ at: '2026-12-24T01:02:03Z', why: 'declined', items: [] }));
  const { value, made } = await fileCallsOnLoop(t, root, () => readHelperBaseline({ root, pairs: 1, key: false, platform: 'win32', ps: async () => '' }));
  assert.deepEqual(made, []);
  assert.equal(value['install.healDeclined'], '2026-12-24');
});

test('w11127: a sandbox\'s cache folder is made and looked at without a file check on the event loop, and a link is still refused', async (t) => {
  const root = tmp(t);
  const logs: string[] = [];
  const caches = new SlotCaches({ root, setting: 'on', sandboxes: async () => [], copy: copyTree, removeTree: async () => {}, log: (l: string) => void logs.push(l), seeds: [] } as never);
  const outside = tmp(t);
  const top = slotCachesRoot(root);
  assert.deepEqual(await caches.eachUvClone(async () => 'filled'), [], 'no cache/slots yet');
  const { asked } = await realpathsOnLoop(t, async () => {
    await caches.make('slot1', false);
    fs.mkdirSync(path.join(top, 'slot1', 'uv'), { recursive: true });
    assert.deepEqual(await caches.eachUvClone(async (_d, id) => `${id} filled`), ['slot1 filled']);
  });
  assert.deepEqual(asked, []);
  fs.symlinkSync(outside, path.join(top, 'slot2'), 'junction');
  await assert.rejects(caches.make('slot2', false), /is a link or junction, or lies below one/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is written through the link');
  fs.rmSync(path.join(top, 'slot1', 'uv'), { recursive: true });
  fs.symlinkSync(outside, path.join(top, 'slot1', 'uv'), 'junction');
  assert.match((await caches.eachUvClone(async () => 'filled')).join(), /is a link or not a plain folder/);
});

test('w11127: the Unity slot calls touch no file on the event loop, and an id filed by two sessions at once is the first one\'s', async (t) => {
  const dir = path.join(tmp(t), 'queue');
  const h = slotRpcHandlers(dir);
  const call = async (name: string, session: string, b: object = {}) => h[name]!({ session } as never, b as Record<string, unknown>);
  const id = 'r-1234-abcd';
  const { made } = await fileCallsOnLoop(t, dir, async () => {
    const both = await Promise.allSettled(['a', 'b'].map((s) => call('slots/request', s, { id, pid: 7, count: 1 })));
    assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
    assert.match(String((both[1] as PromiseRejectedResult).reason), /another session's/);
    assert.deepEqual(await call('slots/status', 'a'), { arbiter: undefined });
    assert.deepEqual(await call('slots/look', 'a', { id }), { look: { state: 'waiting' } });
    await assert.rejects(call('slots/release', 'b', { id }), /another session's/);
    assert.deepEqual(await call('slots/touch', 'a', { id }), { held: true });
    assert.deepEqual(await call('slots/release', 'a', { id }), { had: true });
    assert.deepEqual(await call('slots/look', 'a', { id }), { look: { state: 'gone' } });
  });
  assert.deepEqual(made, []);
  assert.equal(fs.existsSync(reqFile(dir, id)), false);
});

test('w11127: the place of a forwarded signal is saved without a file call on the event loop, the newest last, never into a later start', async (t) => {
  const root = tmp(t);
  const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root, out: () => {}, events: new EventEmitter(), handlers: () => ({}), editorUp: () => undefined, changed: () => {}, log: () => {},
    spec: () => ({ cwd: root }), launch: () => process.pid, scopeEndCause: async () => undefined,
    procs: { alive: () => true, startedAt: async () => undefined, killTree: async () => {}, sleep: async () => {} },
  } as never);
  t.after(async () => {
    s.detach();
    await s.settled();
  });
  s.send('first');
  await s.flushed();
  const own = s as unknown as { tail: { lineEnd: number }; onLine(l: string): void; offsetGen: number; signalledAt: number };
  const { signalled } = hostFiles(path.join(root, 'sess'));
  const signalAt = (at: number) => {
    own.tail = { lineEnd: at, close: () => {}, poll: () => {}, position: 0 } as never;
    own.onLine(JSON.stringify({ op: 'signal', name: 'turn_end', arg: 1 }));
  };
  const saved = () => Number(fs.readFileSync(signalled, 'utf8'));
  const { asked } = await filesOnLoop(t, (f) => f === signalled, async () => {
    for (const at of [100, 250, 900]) signalAt(at);
    await s.flushed();
  });
  assert.deepEqual(asked, []);
  assert.equal(saved(), 900);
  // The host starts anew while a write is under way: its place is the new start's.
  signalAt(1200);
  own.offsetGen++;
  own.signalledAt = 0;
  signalAt(40);
  await s.flushed();
  assert.equal(saved(), 40);
});

test('w11127: what GitHub proved, the ffu slot count and the machine config are read and kept without a file call on the event loop', async (t) => {
  const root = tmp(t);
  const file = path.join(root, 'saved.txt');
  t.after(forgetAncestors);
  keepAncestorsIn(file);
  writeFfuSlotCount(root, 3);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11127-small', token: 't', repoPath: root, appDir: root, root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  const [sha, tip] = ['a'.repeat(40), 'b'.repeat(40)];
  const { made } = await fileCallsOnLoop(t, root, async () => {
    const ask = async (p: string) => ({ status: 200, body: p.includes('/pulls') ? [] : { status: 'behind', ahead_by: 0, merge_base_commit: { sha } } });
    assert.equal((await onGithub(ask, 'o/r', sha, new Map([['refs/heads/b', tip]]), ['refs/heads/b'])).saved, true);
    await ancestorsKept();
    assert.equal(await liveFfuSlotMaxLater(root), 3);
    assert.equal(await (d as unknown as { diskPath(): Promise<string> }).diskPath(), root);
  });
  assert.deepEqual(made, []);
  assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`${sha} ${tip}`));
  const { asked } = await filesOnLoop(t, (f) => /machine\.json$/.test(f), async () => {
    const r = await d.mcIo.look({ home: root, file: path.join(root, 'machine.json') });
    assert.equal(r.state, 'missing');
  });
  assert.deepEqual(asked, []);
});

test('w11127: the stats probe is asked in the same step as the report, so no file call holds back the room the portal places work by', async (t) => {
  const root = tmp(t);
  let asked = 0;
  const stats = async () => (asked++, { hostname: 'pc', platform: 'linux', cpuModel: 'x', cpuCount: 1, loadPct: 0, memTotalBytes: 1, memFreeBytes: 1 });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11127-stats', token: 't', repoPath: root, appDir: root, root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null }, undefined, { stats, usage: async () => ({ account: {}, reply: {} }) } as unknown as ConstructorParameters<typeof Daemon>[2]);
  t.after(() => d.shutdown());
  const own = d as unknown as { voice?: { onStats(): void }; reportStats(): Promise<void> };
  const voice = own.voice;
  own.voice = { onStats: () => undefined };
  const report = own.reportStats();
  assert.equal(asked, 1, 'asked before anything is awaited');
  await report;
  own.voice = voice;
});
