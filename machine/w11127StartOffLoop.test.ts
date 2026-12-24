import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startSlotHomes } from '../server/claudeHome.ts';
import { LineTail } from './agentHost.ts';
import { probeBaseline } from './baseline.ts';
import { sweepClosedClones } from './closedCloneRescue.ts';
import { labelLow, LowCopies, type ExecSync } from './lowIntegrity.ts';
import { sweepPausedClones } from './pausedClones.ts';
import { playersBroker } from './playersBroker.ts';
import { pinnedToolLookup } from './sharedCaches.ts';
import { SlotLeavings, type LeavingsOptions } from './slotLeavings.ts';

/**
 * w11127: on BEAST one realpath of the daemon's first minutes took up to 109 s, and each start-up step that made one held the
 * daemon for as long. None of these steps asks where a path really is on the event loop.
 */

function tmp(t: TestContext): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11127-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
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
