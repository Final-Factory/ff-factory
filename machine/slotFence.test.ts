import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sharedEventHandler } from './slotCaches.ts';
import { SLOT_CLOSED_CHILDREN, slotAnchor, slotAnchorBase, slotDirsToMake, slotFenceCapLine, slotFenceLine, slotFenceMode, slotFenceSetting, slotFenceWarnLine, slotFenceWatched, slotLinkOnTheWay, slotOwnedTop, slotScope, slotShut, slotWriteSet, TOP_NAMES_PER_HOUR, watchSlotFence } from './slotFence.ts';
import { slotClaudeArgs, writeLockArgs } from './writeLock.ts';
import { seatbeltProfile } from '../server/workerFence.ts';

const tmp = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'slotfence-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 2_000) => {
  for (let t = 0; t < ms && !ok(); t += 25) await wait(25);
  return ok();
};

test('slotFenceSetting: only warn and on are kept; anything else is off', () => {
  assert.equal(slotFenceSetting('warn'), 'warn');
  assert.equal(slotFenceSetting('on'), 'on');
  for (const v of [undefined, 'off', 'enforce', true, 1, 'WARN']) assert.equal(slotFenceSetting(v), 'off');
});

test('slotFenceMode: on enforces on macOS and Linux (w5616); Windows runs nothing', () => {
  assert.equal(slotFenceMode('off', 'linux'), 'off');
  assert.equal(slotFenceMode('warn', 'linux'), 'warn');
  assert.equal(slotFenceMode('on', 'darwin'), 'on');
  assert.equal(slotFenceMode('on', 'linux'), 'on');
  assert.equal(slotFenceMode('on', 'win32'), 'off');
  assert.equal(slotFenceMode('warn', 'win32'), 'off');
  assert.equal(slotFenceLine('off', 'linux'), undefined);
  assert.match(slotFenceLine('warn', 'linux')!, /^slot fence: warn only \(w5616\): nothing is refused; .*Undo: slot_fence off and a daemon restart$/);
  assert.match(slotFenceLine('on', 'darwin')!, /^slot fence: on \(w5616\): each sandbox agent .* writes only its own slot's folders in claude, gamedata, .*sandboxes, .*tmp, and in cache \(but slots, .*\) and home \(but workers, editors, .*Undo: slot_fence off and a daemon restart$/);
  assert.match(slotFenceLine('warn', 'win32')!, /macOS and Linux only .*nothing is watched$/);
});

test("slotWriteSet: the slot's sandbox, editor temp, cache clones, game data, editor home and its sessions' temps, nothing shared", () => {
  const root = '/w';
  // The set is resolved paths: D:\w\sandboxes\slot2 on Windows (w6835).
  assert.deepEqual(slotWriteSet({ root, sandbox: 'slot2', sessions: ['2e0b7acb', 'abc'] }), [
    '/w/sandboxes/slot2',
    '/w/tmp/editor-slot2',
    '/w/cache/slots/slot2',
    '/w/gamedata/sandboxes/slot2',
    '/w/tmp/ffa-2e0b7acb',
    '/w/tmp/ffa-abc',
    '/w/test-history/slot2',
    '/w/home/workers/slot2',
    '/w/home/editors/slot2',
    '/w/ffu-sandboxes/build-gate/claims/slot2',
  ].map((p) => path.resolve(p)));
  // Folders elsewhere than the root's defaults follow the config.
  assert.deepEqual(
    slotWriteSet({ root, sandbox: 's1', sandboxRoot: '/d/sb', tempDir: '/d/t', gameDataBase: '/g' }),
    ['/d/sb/s1', '/w/tmp/editor-s1', '/w/cache/slots/s1', '/g/sandboxes/s1', '/w/test-history/s1', '/w/home/workers/s1', '/w/home/editors/s1', '/w/ffu-sandboxes/build-gate/claims/s1'].map((p) => path.resolve(p)),
  );
  for (const p of slotWriteSet({ root, sandbox: 'slot2', sessions: ['x'] })) assert.ok(p.includes('slot2') || p.endsWith('ffa-x'), p);
});

test("slotWriteSet: with slotsDir, the slot's own procs and shell-groups subfolders of the Unity slots mailbox (w5616 route 6), never the shared top folders", () => {
  const root = '/w';
  const own = ['/w/unity-slots/procs/slot2', '/w/unity-slots/shell-groups/slot2'].map((p) => path.resolve(p));
  const withSlots = slotWriteSet({ root, sandbox: 'slot2', slotsDir: '/w/unity-slots' });
  assert.deepEqual(withSlots.slice(-2), own);
  assert.ok(!slotWriteSet({ root, sandbox: 'slot2' }).some((p) => p.includes('unity-slots')), 'without slotsDir the set is as before');
  assert.equal(withSlots.length, slotWriteSet({ root, sandbox: 'slot2' }).length + 2);
  // A name that is no sandbox id would give the shared top folders: those are never one slot's.
  const bad = slotWriteSet({ root, sandbox: '../x', slotsDir: '/w/unity-slots' });
  assert.ok(!bad.some((p) => p === path.resolve('/w/unity-slots/procs') || p === path.resolve('/w/unity-slots/shell-groups')));
});

test("slotWriteSet: the slot's own test-history spool folder (w5616), never the shared top folder", () => {
  const root = '/w';
  assert.ok(slotWriteSet({ root, sandbox: 'slot2' }).includes(path.resolve('/w/test-history/slot2')));
  assert.ok(slotWriteSet({ root, sandbox: 'slot2', slotsDir: '/w/unity-slots' }).includes(path.resolve('/w/test-history/slot2')));
  // A name that is no sandbox id would give the shared top folder (or a path outside it): never one slot's.
  for (const bad of ['../x', '', 'a/b', '.hidden']) assert.ok(!slotWriteSet({ root, sandbox: bad }).some((p) => p.includes('test-history')), bad);
});

test("slotWriteSet: a name that is no sandbox id, or `agent-work` itself, gets nothing (w5616, review w7708 of #1844)", () => {
  const root = '/w';
  for (const bad of ['', '..', '../x', 'a/b', '.hidden', 'Slot1', 'SLOT1', 'agent-work', 'Agent-Work', 'AGENT-WORK', '-x', 'x'.repeat(41)]) {
    assert.deepEqual(slotWriteSet({ root, sandbox: bad, sessions: ['abc'], slotsDir: '/w/unity-slots' }), [], JSON.stringify(bad));
  }
  // A light agent folder's own folder, and a 40-character id, still get theirs.
  assert.equal(slotWriteSet({ root, sandbox: 'agent3' })[0], path.resolve('/w/sandboxes/agent-work/agent3'));
  assert.equal(slotWriteSet({ root, sandbox: 'a'.repeat(40) })[0], path.resolve(`/w/sandboxes/${'a'.repeat(40)}`));
});

test("slotWriteSet: nightly-history only for a slot whose session works a nightly-run request (w5616)", () => {
  const root = '/w';
  const hist = path.resolve('/w/nightly-history');
  assert.ok(!slotWriteSet({ root, sandbox: 'slot2' }).includes(hist), 'no night: not in the set');
  assert.ok(slotWriteSet({ root, sandbox: 'slot2', nightly: true }).includes(hist), 'the night\'s slot writes its history and lab lock');
  assert.deepEqual(slotWriteSet({ root, sandbox: '../x', nightly: true }), [], 'a bad id still gets nothing');
});

test("slotWriteSet: the ffu slots its sessions hold, each its own folder, and nothing for a name that is no slot (w5616 lease stage 3)", () => {
  const root = '/w';
  const slot = (s: string) => path.join(path.resolve(root), 'ffu-sandboxes', s);
  const set = slotWriteSet({ root, sandbox: 'slot2', ffuSlots: ['slot1', 'slot12'] });
  assert.ok(set.includes(slot('slot1')) && set.includes(slot('slot12')), 'each held slot');
  const top = path.join(path.resolve(root), 'ffu-sandboxes');
  // the build gate's claims folder (ffu-sandboxes/build-gate/claims/<slot>) is in every set; nothing else of ffu-sandboxes is, unless held
  const inTop = (l: string[]) => l.filter((d) => d === top || path.dirname(d) === top);
  assert.deepEqual(inTop(set), [slot('slot1'), slot('slot12')], 'never the folder of every slot');
  assert.deepEqual(inTop(slotWriteSet({ root, sandbox: 'slot2' })), [], 'none held: none');
  for (const bad of ['', '..', 'repo', 'slot1/../repo', 'slots.json', 'slot1234']) assert.deepEqual(inTop(slotWriteSet({ root, sandbox: 'slot2', ffuSlots: [bad] })), [], bad);
  assert.deepEqual(slotWriteSet({ root, sandbox: '../x', ffuSlots: ['slot1'] }), [], 'a bad sandbox id still gets nothing');
});

test('slotFenceWatched (w9186): watches only folders the enforcing fence actually closes on that OS, never open folders like cache/sccache or Linux unity-slots/ffu-sandboxes', () => {
  const root = '/w';
  const slotsDir = '/w/unity-slots';
  const linux = slotFenceWatched({ root, appDir: '/w/daemon', slotsDir, platform: 'linux' });
  const linuxNames = linux.map((d) => path.basename(d)).sort();
  assert.deepEqual(linuxNames, ['claude', 'gamedata', 'nightly-history', 'test-history', 'tmp']);
  // Folders that stay open to every worker under slot_fence on (Linux) must NOT be watched:
  for (const open of ['sandboxes', 'cache', 'home', 'unity-slots', 'ffu-sandboxes', 'player-cache', 'players', 'seed', 'tools', 'repo', 'gamedata-home']) {
    assert.ok(!linux.includes(path.resolve(root, open)), `Linux open folder ${open} must not be watched`);
  }
  for (const shut of ['daemon', 'secrets', 'transcripts']) assert.ok(!linuxNames.includes(shut), shut);

  // macOS Seatbelt additionally closes slotShut (unity-slots/{procs,shell-groups,zsh}, ffu-sandboxes/build-gate).
  const mac = slotFenceWatched({ root, appDir: '/w/daemon', slotsDir, platform: 'darwin' });
  assert.deepEqual(
    mac.slice().sort(),
    [
      path.resolve(root, 'claude'),
      path.resolve(root, 'ffu-sandboxes', 'build-gate'),
      path.resolve(root, 'gamedata'),
      path.resolve(root, 'nightly-history'),
      path.resolve(root, 'test-history'),
      path.resolve(root, 'tmp'),
      path.resolve(slotsDir, 'procs'),
      path.resolve(slotsDir, 'shell-groups'),
      path.resolve(slotsDir, 'zsh'),
    ].sort(),
  );
  // cache (including cache/sccache) and home (including home/.unity-mcp) stay open outside their slot subfolders on macOS too.
  assert.ok(!mac.includes(path.resolve(root, 'cache')) && !mac.includes(path.resolve(root, 'home')));

  // Pin watched list directly against the enforcing fences:
  // 1) Linux writeLockArgs: every watched folder is excluded from whole --rw grants; cache/sccache, unity-slots, ffu-sandboxes stay open.
  const scope = slotScope({ root, sandbox: 'slot2', sessions: ['abc'], slotsDir })!;
  const args = writeLockArgs({ root, appDir: '/w/daemon', unitySlots: slotsDir, slot: scope });
  const wholeRw = new Set(args.flatMap((x, i) => (args[i - 1] === '--rw' ? [path.resolve(x)] : [])));
  for (const w of linux) assert.ok(!wholeRw.has(path.resolve(w)), `Linux watched folder ${w} must be closed in writeLockArgs`);
  assert.ok(wholeRw.has(path.resolve(slotsDir)), 'Linux unity-slots stays open whole');
  assert.ok(wholeRw.has(path.resolve(root, 'ffu-sandboxes')), 'Linux ffu-sandboxes stays open whole');

  // 2) macOS seatbeltProfile: every watched folder is either excluded from open children or explicitly denied in slotRules.
  const profile = seatbeltProfile({ kind: 'seatbelt', root, home: '/Users/u', darwinTemp: '/private/var/folders/x/T', darwinCache: '/private/var/folders/x/C', extraWritable: [], slot: scope });
  for (const w of mac) {
    const rel = path.relative(path.resolve(root), path.resolve(w));
    if (!rel.includes(path.sep)) {
      assert.ok(!profile.includes(`(subpath "${path.posix.join(root, rel)}")`), `macOS watched root child ${rel} must not be open whole`);
    } else {
      assert.ok(profile.includes(`(subpath "${w.replace(/\\/g, '/')}")`), `macOS watched slotShut ${w} must be denied in profile`);
    }
  }
});

test('slotOwnedTop (w9186): skips per-slot subfolders inside macOS slotShut folders (procs, shell-groups, build-gate/claims)', () => {
  const own = slotOwnedTop({ root: '/w', slotsDir: '/w/unity-slots' });
  assert.ok(own('/w/unity-slots/procs', 'agent3'));
  assert.ok(own('/w/unity-slots/procs', 'slot1'));
  assert.ok(!own('/w/unity-slots/procs', 'ask-1.json'));
  assert.ok(!own('/w/unity-slots/procs', 'agent-work'));
  assert.ok(own('/w/unity-slots/shell-groups', 'agent3'));
  assert.ok(!own('/w/unity-slots/shell-groups', 'stray.tsv'));
  assert.ok(own('/w/ffu-sandboxes/build-gate', 'claims'));
  assert.ok(!own('/w/ffu-sandboxes/build-gate', 'claim-123.new'));
  assert.ok(!own('/w/ffu-sandboxes/build-gate', 'admit.lock'));
});

test("slotOwnedTop: a slot's or a session's own entry in a shared folder is skipped, a shared one is not", () => {
  const own = slotOwnedTop({ root: '/w', sharedLock: true });
  assert.ok(own('/w/tmp', 'ffa-2e0b7acb'));
  assert.ok(own('/w/tmp', 'editor-slot1'));
  assert.ok(!own('/w/tmp', 'bench.queue'));
  assert.ok(!own('/w/tmp', 'claude-code'));
  assert.ok(own('/w/cache', 'slots'));
  assert.ok(own('/w/cache', 'uv'), 'locked by the shared lock: its watch, not this one');
  assert.ok(!own('/w/cache', 'xdg'));
  assert.ok(own('/w/gamedata', 'sandboxes'));
  assert.ok(!own('/w/gamedata', 'UserData'));
  assert.ok(own('/w/claude', 'projects'));
  assert.ok(own('/w/claude', 'ff-slots'), "each slot's own Claude home (w5616), like the transcripts");
  assert.ok(!own('/w/claude', 'plugins') && !own('/w/claude', 'ff-slot') && !own('/w/claude-medium', 'ff-slots'));
  assert.ok(!own('/w/gamedata', 'ff-slots') && !own('/w/cache', 'ff-slots'));
  assert.ok(!own('/w/claude', '.claude.json'));
  assert.ok(!own('/w/home', 'ffa-x'), 'only in the temp root');
  assert.ok(!slotOwnedTop({ root: '/w' })('/w/cache', 'uv'), 'shared lock off: the caches close with the per-slot fence');
});

test("slotOwnedTop: home/workers (each slot's own agent home, w7343) is skipped; the editors' entries in home are not (w5616)", () => {
  const own = slotOwnedTop({ root: '/w' });
  assert.ok(own('/w/home', 'workers'));
  assert.ok(!own('/w/home', '.config') && !own('/w/home', '.unity-mcp') && !own('/w/home', 'slot2'));
  assert.ok(!own('/w/tmp', 'workers'), 'only in home');
});

test("slotOwnedTop: each slot's folder in the test-history spool is skipped; a spool file or another name written at its top is not (w5616)", () => {
  const own = slotOwnedTop({ root: '/w' });
  assert.ok(own('/w/test-history', 'slot2'));
  assert.ok(!own('/w/test-history', '20261120T120000000-0000000a.json'), 'a record at the top (an older recorder) stays logged');
  assert.ok(!own('/w/test-history', '..x') && !own('/w/test-history', '.hidden'));
  assert.ok(!own('/w/other', 'slot2'));
});

test("slotOwnedTop: with tempDir moved, editor temps in <root>/tmp are still a slot's own (w6851)", () => {
  const own = slotOwnedTop({ root: '/w', tempDir: '/t' });
  assert.ok(own('/w/tmp', 'editor-slot1'));
  assert.ok(!own('/w/tmp', 'bench.queue'));
  assert.ok(own('/t', 'ffa-abc'));
  assert.ok(!own('/t', 'editor-slot1'), 'editor temps are never in a moved temp root');
});

test('the warn watch logs at most TOP_NAMES_PER_HOUR new names at a folder top an hour, then one line, and starts again after the hour (w6851)', () => {
  let now = 1_000_000_000_000;
  const lines: string[] = [];
  const top = path.join(os.tmpdir(), `slotfence-cap-${process.pid}`); // never made: every name reads as a delete
  const on = sharedEventHandler((l) => lines.push(l), { now: () => now, perFolder: true, line: slotFenceWarnLine, topCap: { names: TOP_NAMES_PER_HOUR, line: slotFenceCapLine } });
  for (let k = 0; k < TOP_NAMES_PER_HOUR + 5; k++) on(top, top, `name-${k}`);
  assert.equal(lines.length, TOP_NAMES_PER_HOUR + 1);
  assert.equal(lines.at(-1), slotFenceCapLine(top));
  on(path.join(top, 'sub'), top, 'x'); // below the top: its own folder's line, not capped
  assert.equal(lines.length, TOP_NAMES_PER_HOUR + 2);
  now += 3600_001;
  on(top, top, 'later');
  assert.match(lines.at(-1)!, /later changed/);
});

test("a folder at a watched folder's top and a file in it make one line, in either order, as Windows reports both (w6835)", () => {
  const lines: string[] = [];
  const top = path.join(os.tmpdir(), `slotfence-pair-${process.pid}`); // never made: every name reads as a delete
  const on = sharedEventHandler((l) => lines.push(l), { now: () => 1_000_000_000_000, perFolder: true, line: slotFenceWarnLine });
  on(top, top, 'sessions');
  on(path.join(top, 'sessions'), top, 'a.json');
  on(path.join(top, 'logs'), top, 'b.log');
  on(top, top, 'logs');
  assert.equal(lines.length, 2, lines.join('\n'));
  on(top, top, 'other.json');
  assert.equal(lines.length, 3, 'a file at the top is its own line');
});

test('repeats of one name do not count toward the cap at a folder top (w6854)', () => {
  const lines: string[] = [];
  const top = path.join(os.tmpdir(), `slotfence-rep-${process.pid}`);
  const on = sharedEventHandler((l) => lines.push(l), { now: () => 1_000_000_000_000, perFolder: true, line: slotFenceWarnLine, topCap: { names: 3, line: slotFenceCapLine } });
  for (let k = 0; k < 50; k++) on(top, top, 'same');
  on(top, top, 'b');
  on(top, top, 'c');
  assert.equal(lines.length, 3, lines.join('\n'));
  on(top, top, 'd');
  assert.equal(lines.at(-1), slotFenceCapLine(top));
});

test("an atomic write's temps log as the file they become and take no name under the cap (w5616, biscuit's warn day)", () => {
  const lines: string[] = [];
  const top = path.join(os.tmpdir(), `slotfence-atomic-${process.pid}`);
  const on = sharedEventHandler((l) => lines.push(l), { now: () => 1_000_000_000_000, perFolder: true, line: slotFenceWarnLine, topCap: { names: 2, line: slotFenceCapLine } });
  on(top, top, '.claude.json.tmp.2715575.90345f9b9dec');
  for (let k = 0; k < 30; k++) on(top, top, `policy-limits.json.stamp.json.tmp.${(0xfd129fbb + k).toString(16)}`);
  on(top, top, '.claude.json');
  on(top, top, 'policy-limits.json.stamp.json');
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], new RegExp(`${path.join(top, '.claude.json').replace(/[\\.]/g, '\\$&')} changed`));
  assert.match(lines[1], /policy-limits\.json\.stamp\.json changed/);
  on(top, top, 'third.json');
  assert.equal(lines.at(-1), slotFenceCapLine(top), 'the cap still counts real names');
});

test('pruning the dedup record keeps the keys still inside their hour (w6854)', () => {
  let now = 1_000_000_000_000;
  const lines: string[] = [];
  const top = path.join(os.tmpdir(), `slotfence-prune-${process.pid}`);
  const on = sharedEventHandler((l) => lines.push(l), { now: () => now, perFolder: true, line: slotFenceWarnLine });
  for (let k = 0; k < 1500; k++) on(top, top, `old-${k}`);
  now += 1800_000;
  for (let k = 0; k < 600; k++) on(top, top, `new-${k}`);
  now += 1800_001; // the old keys' hour is over, the new keys' is not
  on(top, top, 'trigger'); // past 2000 keys: this insert prunes
  const before = lines.length;
  for (let k = 0; k < 600; k++) on(top, top, `new-${k}`);
  assert.equal(lines.length, before, 'a key inside its hour still holds its repeats back');
  on(top, top, 'old-0');
  assert.equal(lines.length, before + 1, 'an expired key logs again');
});

test("watchSlotFence: logs a change in a shared folder once an hour per folder, never a slot's own or the daemon's", async (t) => {
  const root = tmp(t);
  for (const d of ['tmp/ffa-s1', 'claude/sessions', 'cache/slots/slot1', 'gamedata/sandboxes/slot1', 'sandboxes/slot1', 'home']) fs.mkdirSync(path.join(root, d), { recursive: true });
  await wait(300); // macOS reports the folders' own creation to a watch started right after it
  const lines: string[] = [];
  const daemon = path.join(root, 'home', 'daemon-wrote');
  const stop = watchSlotFence({ root, appDir: path.join(root, 'daemon') }, (l) => lines.push(l), { daemonOwns: (f) => f === daemon });
  t.after(stop);
  fs.writeFileSync(path.join(root, 'tmp', 'ffa-s1', 'own.txt'), 'x');
  fs.writeFileSync(path.join(root, 'cache', 'slots', 'slot1', 'own.txt'), 'x');
  fs.writeFileSync(path.join(root, 'sandboxes', 'slot1', 'own.txt'), 'x');
  fs.writeFileSync(daemon, 'x');
  await wait(400);
  assert.equal(lines.length, 0, lines.join('\n'));
  fs.writeFileSync(path.join(root, 'claude', 'sessions', 'a.json'), 'x');
  assert.ok(await until(() => lines.length > 0), 'a line within 2 s');
  fs.writeFileSync(path.join(root, 'claude', 'sessions', 'b.json'), 'x');
  fs.writeFileSync(path.join(root, 'tmp', 'bench.queue'), 'x');
  assert.ok(await until(() => lines.some((l) => l.includes('bench.queue'))));
  await wait(200);
  assert.equal(lines.filter((l) => l.includes(path.join('claude', 'sessions'))).length, 1, lines.join('\n'));
  // Windows reports the folder as well as the file (w6835): either may come first, and they make one line.
  assert.match(lines[0], /^slot fence \(warn\): .*sessions(.a\.json)? changed; it is in no sandbox's own folders, so with slot_fence on a sandbox worker's write there is refused\. The watch cannot tell who wrote it: .*\(w5616\)$/);
});

const landlock = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ff-landlock.py');

// The client connects to the abstract socket argv[1] and prints ok or the errno; the server holds argv[1] open while it
// runs the client under ff-landlock with and without the option.
const CLIENT = `import socket, sys
s = socket.socket(socket.AF_UNIX)
try:
    s.connect('\\0' + sys.argv[1]); print('ok')
except OSError as e:
    print('errno', e.errno)
`;
const SERVER = `import socket, subprocess, sys
landlock, client, name = sys.argv[1:4]
s = socket.socket(socket.AF_UNIX); s.bind('\\0' + name); s.listen(1)  # an abstract UNIX socket path, no port (w1742)
for flag in ([], ['--scope-abstract-unix']):
    r = subprocess.run(['python3', landlock, '--rw', '/dev', *flag, '--', 'python3', client, name], capture_output=True, text=True)
    print(' '.join(flag) or '-', r.stdout.strip())
`;
const INNER = `import socket, subprocess, sys
client, name = sys.argv[1:3]
s = socket.socket(socket.AF_UNIX); s.bind('\\0' + name); s.listen(1)  # an abstract UNIX socket path, no port (w1742)
print(subprocess.run(['python3', client, name], capture_output=True, text=True).stdout.strip())
`;

test('ff-landlock --scope-abstract-unix: a socket made outside the domain is refused, one made inside it is not (Linux, ABI 6+)', (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const abi = spawnSync('python3', [landlock, '--rw', '/dev', '--', 'sh', '-c', 'echo $FF_LANDLOCK_ABI'], { encoding: 'utf8' });
  if (abi.status !== 0 || !(Number(abi.stdout.trim()) >= 6)) return t.skip(`no Landlock ABI 6 here (${abi.stdout.trim() || abi.stderr.trim()})`);
  const d = tmp(t);
  const file = (n: string, body: string) => (fs.writeFileSync(path.join(d, n), body), path.join(d, n));
  const client = file('client.py', CLIENT);
  const name = `ff-w5616-${process.pid}`;
  const out = spawnSync('python3', [file('server.py', SERVER), landlock, client, name], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^- ok$/m, 'without the option the socket made outside is reachable');
  assert.match(out.stdout, /^--scope-abstract-unix errno 1$/m, 'with it, EPERM');
  const inner = spawnSync('python3', [landlock, '--rw', '/dev', '--scope-abstract-unix', '--', 'python3', file('inner.py', INNER), client, `${name}-in`], { encoding: 'utf8' });
  assert.equal(inner.stdout.trim(), 'ok', inner.stderr);
});

test('ff-landlock --rw-at (review w9113 B2): a folder reached through a link is not granted; the same folder at its real path is (Linux)', (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const abi = spawnSync('python3', [landlock, '--abi'], { encoding: 'utf8' });
  if (abi.status !== 0 || !(Number(abi.stdout.trim()) >= 1)) return t.skip(`no Landlock here (${abi.stdout.trim() || abi.stderr.trim()})`);
  const d = fs.realpathSync(tmp(t));
  fs.mkdirSync(path.join(d, 'real', 'a'), { recursive: true });
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'));
  const touch = (dir: string, want: string) => spawnSync('python3', [landlock, '--rw', '/dev', '--rw-at', dir, want, '--', 'sh', '-c', `touch "${dir}/x"`], { encoding: 'utf8' });
  const via = touch(path.join(d, 'link', 'a'), path.join(d, 'link', 'a'));
  assert.notEqual(via.status, 0, 'a write through the link is refused');
  assert.match(via.stderr, /is not at .*not writable/);
  const real = touch(path.join(d, 'real', 'a'), path.join(d, 'real', 'a'));
  assert.equal(real.status, 0, real.stderr);
  assert.ok(fs.existsSync(path.join(d, 'real', 'a', 'x')));
});

test("slotWriteSet: the slot's own editor home (w5616), and none for an id that cannot name one; slotOwnedTop skips only `editors` in home", () => {
  const root = '/w';
  assert.ok(slotWriteSet({ root, sandbox: 'slot2' }).includes(path.resolve('/w/home/editors/slot2')));
  assert.ok(!slotWriteSet({ root, sandbox: 'slot2' }).includes(path.resolve('/w/home')), 'never the shared home');
  for (const bad of ['../x', '', 'a/b', '.hidden']) assert.ok(!slotWriteSet({ root, sandbox: bad }).some((p) => p.includes(path.join('home', 'editors'))), bad);
  const own = slotOwnedTop({ root });
  assert.ok(own('/w/home', 'editors'));
  assert.ok(!own('/w/home', '.unity-mcp') && !own('/w/home', '.config') && !own('/w/home', 'AppData'), 'the shared home\'s own entries stay logged');
  assert.ok(!own('/w/tmp', 'editors'), 'only in home');
});

test("w5616: a light agent folder's set holds <sandboxRoot>/agent-work/agentN, never <sandboxRoot>/agentN or the folder of every light folder", () => {
  const root = '/w';
  const light = slotWriteSet({ root, sandbox: 'agent7', sandboxRoot: '/w/sandboxes' });
  assert.ok(light.includes(path.resolve('/w/sandboxes/agent-work/agent7')), 'its own light folder');
  assert.ok(!light.includes(path.resolve('/w/sandboxes/agent7')), 'not a game sandbox path that is not its folder');
  assert.ok(!light.includes(path.resolve('/w/sandboxes/agent-work')), 'never every light folder');
  assert.ok(slotWriteSet({ root, sandbox: 'slot2' }).includes(path.resolve('/w/sandboxes/slot2')), 'a game sandbox as before');
  const named = slotWriteSet({ root, sandbox: 'agent-work' });
  assert.ok(!named.some((p) => p === path.resolve('/w/sandboxes/agent-work')), 'the light folders\' parent is no slot');
});


test("w5616 slotScope: the closed and partly open children, the slot's own Claude home, and a temp or sandboxes folder that is wider than its child", () => {
  const root = '/w';
  const s = slotScope({ root, sandbox: 'slot2', sessions: ['abc'] })!;
  assert.deepEqual(s.closed, SLOT_CLOSED_CHILDREN);
  assert.deepEqual(s.partly, { cache: ['slots'], home: ['workers', 'editors'] });
  assert.equal(s.claudeHome, path.resolve('/w/claude/ff-slots/slot2'));
  assert.equal(s.claudeDir, path.resolve('/w/claude'));
  assert.equal(s.projects, path.resolve('/w/claude/projects'));
  assert.deepEqual(s.own, slotWriteSet({ root, sandbox: 'slot2', sessions: ['abc'] }));
  assert.deepEqual(s.wide, []);
  assert.deepEqual(s.shut, slotShut({ root }));
  // A temp folder in another root child: that child is not closed by the fence, which the daemon logs once.
  const w = slotScope({ root, sandbox: 'slot2', tempDir: '/w/scratch/t', sandboxRoot: '/elsewhere/sb' })!;
  assert.equal(w.wide.length, 1);
  assert.match(w.wide[0], /the temp folder .*t is in the root child scratch, which stays open whole/);
  assert.equal(slotScope({ root, sandbox: 'agent-work' }), undefined);
});

test('w5616 slotDirsToMake: the folders the daemon makes before the agent starts, not the sandbox (its worktree) or the nightly spool', () => {
  const s = slotScope({ root: '/w', sandbox: 'slot2', sessions: ['abc'], nightly: true })!;
  const make = slotDirsToMake(s, { root: '/w' });
  assert.ok(!make.includes(path.resolve('/w/sandboxes/slot2')));
  assert.ok(make.includes(path.resolve('/w/tmp/ffa-abc')));
  assert.ok(make.includes(path.resolve('/w/home/workers/slot2')));
  assert.ok(make.every((d) => path.basename(d) !== 'nightly-history'));
});

test("w5616 writeLockArgs with a slot: the closed children shut, the partly open ones child by child, the slot's own folders and Claude home granted", (t) => {
  const root = tmp(t);
  for (const c of ['cache', 'home', 'tmp', 'sandboxes', 'claude', 'gamedata']) fs.mkdirSync(path.join(root, c), { recursive: true });
  const s = slotScope({ root, sandbox: 'slot2', sessions: ['abc'] })!;
  const plain = writeLockArgs({ root });
  const args = writeLockArgs({ root, slot: s });
  const rw = (a: string[]) => a.flatMap((x, i) => (a[i - 1] === '--rw' ? [x] : []));
  for (const c of SLOT_CLOSED_CHILDREN) assert.ok(!rw(args).includes(path.join(root, c)), `${c} is not open whole`);
  assert.ok(rw(plain).includes(path.join(root, 'tmp')), 'without a slot, tmp is open whole (the control)');
  for (const c of ['cache', 'home']) assert.ok(!rw(args).includes(path.join(root, c)), `${c} is not open whole`);
  for (const d of [...s.own, s.claudeHome, s.projects]) assert.ok(rw(args).includes(d), `${d} is granted`);
  const kids = (dir: string) => {
    const i = args.indexOf(path.join(root, dir), args.indexOf('--rw-children') - 1);
    assert.equal(args[i - 1], '--rw-children', dir);
    const ex: string[] = [];
    for (let j = i + 1; args[j] === '--except'; j += 2) ex.push(args[j + 1]);
    return ex;
  };
  assert.deepEqual(kids('cache'), ['slots']);
  assert.deepEqual(kids('home'), ['editors', 'workers']);
  // Under the transcript lock its own conversation's rules come from the spawner, not the shared projects folder.
  assert.ok(!rw(writeLockArgs({ root, slot: s, transcriptLock: true })).includes(s.projects));
  // The shared lock's cache excepts and the slot's merge into one --rw-children rule.
  const shared = writeLockArgs({ root, slot: s, sharedLock: true });
  const at = shared.indexOf(path.join(root, 'cache'));
  assert.equal(shared[at - 1], '--rw-children');
  assert.equal(shared.filter((x, i) => shared[i - 1] === '--rw-children' && x === path.join(root, 'cache')).length, 1);
  const ex: string[] = [];
  for (let j = at + 1; shared[j] === '--except'; j += 2) ex.push(shared[j + 1]);
  assert.ok(ex.includes('slots') && ex.length > 1, ex.join(','));
});

test("w5616 slotClaudeArgs: nothing more for an agent in its slot's own Claude home, and nothing more, logged, for one that is not", () => {
  const c = { sandbox: 'slot2', claudeHome: path.resolve('/w/claude/ff-slots/slot2'), claudeDir: path.resolve('/w/claude') };
  const lines: string[] = [];
  assert.deepEqual(slotClaudeArgs(c, path.resolve('/w/claude/ff-slots/slot2'), (l) => lines.push(l)), []);
  assert.equal(lines.length, 0);
  // Review w9115 R1: the shared home's settings, hooks and plugins (and w9113 B3: a peer's slot home) run in its peers, so
  // claude stays closed to it but the transcripts writeLockArgs granted.
  assert.deepEqual(slotClaudeArgs(c, path.resolve('/w/claude'), (l) => lines.push(l)), []);
  assert.deepEqual(slotClaudeArgs(c, undefined, (l) => lines.push(l)), []);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /slot slot2's agent runs in the Claude home .* stays closed to it but its transcripts/);
});

test("w5616 slotShut (review w9113 B1): the Unity slots mailbox's shared procs, shell-groups and zsh folders and the build gate, closed whole; the slot's own procs and shell-groups folders stay in its set", () => {
  const root = path.resolve('/w');
  const slots = path.join(root, 'cache', 'unity-slots');
  assert.deepEqual(slotShut({ root }), [path.join(root, 'ffu-sandboxes', 'build-gate')]);
  const shut = slotShut({ root, slotsDir: slots });
  for (const c of ['procs', 'shell-groups', 'zsh']) assert.ok(shut.includes(path.join(slots, c)), c);
  const own = slotWriteSet({ root, sandbox: 'slot2', slotsDir: slots });
  assert.ok(own.includes(path.join(slots, 'procs', 'slot2')));
  assert.ok(own.includes(path.join(slots, 'shell-groups', 'slot2')));
  assert.ok(!own.some((d) => d.startsWith(path.join(slots, 'zsh'))), "no slot writes the zsh folder every agent's shell sources");
});

test('w5616 slotAnchorBase and slotAnchor (review w9113 B2): the deepest configured folder holding a path, resolved; the rest as written', () => {
  const root = path.resolve('/w');
  const i = { root, sandbox: 'slot2', tempDir: path.resolve('/t/agents'), slotsDir: path.join(root, 'cache', 'unity-slots') };
  assert.equal(slotAnchorBase(path.join(root, 'sandboxes', 'slot2'), i), path.join(root, 'sandboxes'));
  assert.equal(slotAnchorBase(path.resolve('/t/agents/ffa-abc'), i), path.resolve('/t/agents'));
  assert.equal(slotAnchorBase(path.join(root, 'cache', 'unity-slots', 'procs', 'slot2'), i), path.join(root, 'cache', 'unity-slots'));
  assert.equal(slotAnchorBase(path.join(root, 'home', 'workers', 'slot2'), i), path.join(root, 'home'));
  assert.equal(slotAnchorBase(path.resolve('/elsewhere/x'), i), undefined);
  // The base is taken as it resolves (a moved root), the rest is not resolved: a link there leads the grant nowhere.
  const real = (p: string) => p.replace(path.resolve('/t'), path.resolve('/real/t'));
  assert.equal(slotAnchor(path.resolve('/t/agents/ffa-abc'), i, real), path.resolve('/real/t/agents/ffa-abc'));
  assert.equal(slotAnchor(path.resolve('/elsewhere/x'), i, real), undefined);
  assert.equal(slotAnchor(path.resolve('/t/agents/ffa-abc'), i, () => { throw new Error('ENOENT'); }), undefined, 'a missing base: no grant');
});

test('w5616 slotLinkOnTheWay (review w9113 B2): a link planted at a parent of a slot folder is found, a real path is not', (t) => {
  const root = tmp(t);
  const slots = path.join(root, 'cache', 'unity-slots');
  fs.mkdirSync(path.join(slots, 'procs'), { recursive: true });
  const i = { root, sandbox: 'slot2', slotsDir: slots };
  const mine = path.join(slots, 'procs', 'slot2');
  assert.equal(slotLinkOnTheWay(mine, i), undefined, 'real folders, and a missing last part');
  const peer = path.join(root, 'sandboxes', 'slot3');
  fs.mkdirSync(peer, { recursive: true });
  fs.rmSync(path.join(slots, 'procs'), { recursive: true });
  try {
    fs.symlinkSync(peer, path.join(slots, 'procs'), 'dir');
  } catch (e) {
    t.skip(`no link here (${(e as Error).message})`);
    return;
  }
  // The fence runs on macOS and Linux; a Windows link may not show as one to lstat (a junction on a Dev Drive did not).
  if (!fs.lstatSync(path.join(slots, 'procs')).isSymbolicLink()) return t.skip('lstat does not see the link here');
  assert.equal(slotLinkOnTheWay(mine, i), path.join(slots, 'procs'));
  assert.notEqual(slotAnchor(mine, i), path.join(fs.realpathSync(peer), 'slot2'), 'the grant does not follow it');
});

test('w5616 writeLockArgs with anchors (review w9113 B2): each slot grant is --rw-at its anchored path; one with no anchor is not given', (t) => {
  const root = tmp(t);
  const s = slotScope({ root, sandbox: 'slot2', sessions: ['abc'] })!;
  const at: Record<string, string> = Object.fromEntries([...s.own, s.claudeHome, s.projects].map((d) => [d, `/real${d}`]));
  delete at[s.own[0]];
  const args = writeLockArgs({ root, slot: { ...s, at } });
  for (const d of [...s.own.slice(1), s.claudeHome, s.projects]) {
    const k = args.findIndex((x, j) => args[j - 1] === '--rw-at' && x === d);
    assert.ok(k > 0, `${d} is --rw-at`);
    assert.equal(args[k + 1], at[d]);
  }
  assert.ok(!args.includes(s.own[0]), 'no anchor, no grant');
  assert.ok(!args.some((x, j) => args[j - 1] === '--rw' && s.own.includes(x)), 'no plain --rw for a slot folder');
});
