// w8091: the du-style disk breakdown: the walker on a real temporary tree, the roll-up and the text an orchestrator reads,
// the roots (never C: on Windows), each OS's command, and when the daemon scans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walkTree, walkUnits, parseWalkArgs } from './diskUsageWalk.ts';
import { csHelperAsync } from './csHelper.ts';
import { DiskUsage, DISK_USAGE_SKIP, REFRESH_FLOOR_MS, SHAPE_FAILED, diskRoots, diskRootsAsync, resumeWalks, diskUsageFile, runWalk, stopWalks, walkArgs, walkCommand, type WalkSpec } from './diskUsage.ts';
import { describeDiskUsage, focusPath, gbText, renderDiskUsage, rollUp, type DiskUsageReport, type WalkResult } from '../shared/diskUsage.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffdu-'));
const put = (root: string, rel: string, bytes: number) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), Buffer.alloc(bytes, 1));
};
const opts = (root: string) => ({ root, maxDepth: 2, budgetMs: 60_000, workMs: 1000, restMs: 0, skip: DISK_USAGE_SKIP });

test('walkTree: counts per folder to maxDepth, deeper content rolled into its ancestor there, totals add up', () => {
  const root = tmp();
  try {
    put(root, 'top.bin', 100);
    put(root, 'cache/a/one.bin', 1000);
    put(root, 'cache/a/deep/two.bin', 2000);
    put(root, 'cache/a/deep/deeper/three.bin', 3000);
    put(root, 'cache/b/four.bin', 400);
    const r = walkTree(opts(root));
    assert.equal(r.complete, true);
    assert.deepEqual(r.nodes.map((n) => n.p).sort(), ['', 'cache', 'cache/a', 'cache/b']);
    const a = r.nodes.find((n) => n.p === 'cache/a')!;
    assert.equal(a.f, 3, 'cache/a holds its own file and the two below maxDepth');
    assert.equal(a.d, 2, 'and the two folders below maxDepth');
    const t = rollUp(r);
    assert.equal(t.files, 5);
    assert.equal(t.children[0]!.name, 'cache');
    assert.equal(t.children[0]!.children[0]!.name, 'a', 'largest first');
    assert.equal(t.dirs, 5, 'cache, a, b, deep, deeper');
    if (process.platform === 'win32') assert.equal(t.bytes, 6500);
    else assert.ok(t.bytes >= 6500, 'allocated blocks are at least the lengths');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('walkTree: secret folders are left out by name, in any case and at any depth, and links are never followed', () => {
  const root = tmp();
  const outside = tmp();
  try {
    put(root, 'secrets/token.txt', 50);
    put(root, 'app/GH-App/key.pem', 50);
    put(root, 'app/ok.txt', 10);
    put(outside, 'big.bin', 5000);
    fs.symlinkSync(outside, path.join(root, 'app', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const r = walkTree(opts(root));
    assert.equal(r.secret, 2, 'secrets and app/GH-App');
    assert.doesNotMatch(JSON.stringify(r), /secrets|gh-app/i, 'counted, never named');
    assert.ok(!r.nodes.some((n) => /secrets|gh-app/i.test(n.p)), 'no line for a secret folder');
    const t = rollUp(r);
    assert.equal(t.files, 1, 'only app/ok.txt: nothing behind the link, nothing in the secret folders');
    assert.equal(t.links, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('walkTree: a hard-linked file is counted once', { skip: process.platform === 'win32' && 'Windows lists lengths per name' }, () => {
  const root = tmp();
  try {
    put(root, 'a/f.bin', 8192);
    fs.mkdirSync(path.join(root, 'b'));
    fs.linkSync(path.join(root, 'a/f.bin'), path.join(root, 'b/f.bin'));
    const t = rollUp(walkTree(opts(root)));
    assert.equal(t.files, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('walkTree: the time budget stops the walk and marks what was left incomplete; the duty cycle rests', () => {
  const root = tmp();
  try {
    for (let k = 0; k < 600; k++) put(root, `d${k % 3}/f${k}.bin`, 1);
    let clock = 0;
    const sleeps: number[] = [];
    const r = walkTree({ ...opts(root), budgetMs: 1000, workMs: 100, restMs: 50, now: () => (clock += 1000), sleep: (ms) => sleeps.push(ms) });
    assert.equal(r.complete, false);
    assert.ok(r.nodes.some((n) => n.i), 'a node is marked incomplete');
    assert.ok(rollUp(r).incomplete);
    const r2 = walkTree({ ...opts(root), budgetMs: 1e9, workMs: 1, restMs: 50, now: () => (clock += 1), sleep: (ms) => sleeps.push(ms) });
    assert.equal(r2.complete, true);
    assert.ok(sleeps.length > 0 && sleeps.every((s) => s === 50));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('walkTree: a missing root or a file is an error, not a throw', () => {
  const root = tmp();
  try {
    put(root, 'f.txt', 1);
    assert.match(walkTree(opts(path.join(root, 'nope'))).error ?? '', /./);
    assert.equal(walkTree(opts(path.join(root, 'f.txt'))).error, 'not a folder');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('walkArgs and parseWalkArgs agree', () => {
  const spec: WalkSpec = { root: '/x/ffw', depth: 3, budgetMs: 1234.4, workMs: 100, restMs: 100, skip: ['secrets', 'vault'] };
  const o = parseWalkArgs(walkArgs(spec));
  assert.deepEqual(o, { root: '/x/ffw', maxDepth: 3, budgetMs: 1234, workMs: 100, restMs: 100, skip: ['secrets', 'vault'] });
  assert.throws(() => parseWalkArgs(['--max-depth', '2']));
  const units = parseWalkArgs(walkArgs({ ...spec, root: undefined, units: ['/a', '/b'], depth: 0 }));
  assert.equal(units.stdin, true);
  assert.equal(units.root, '', 'the units go on stdin, never on the command line');
  assert.equal(parseWalkArgs(walkArgs({ ...spec, shallow: true })).shallow, true);
});

test('walkTree shallow: folders at maxDepth get a unit line and are not entered', () => {
  const root = tmp();
  try {
    put(root, 'cache/slots/a/x/one.bin', 1000);
    put(root, 'cache/slots/b/two.bin', 2000);
    put(root, 'cache/three.bin', 3);
    const r = walkTree({ ...opts(root), maxDepth: 3, shallow: true });
    assert.equal(r.complete, true);
    const units = r.nodes.filter((n) => n.u).map((n) => [n.p, n.f, n.b]);
    assert.deepEqual(units.sort(), [['cache/slots/a', 0, 0], ['cache/slots/b', 0, 0]]);
    assert.equal(rollUp(r).files, 1, 'only the file above the units is counted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('walkUnits: each folder walked whole, one line each, in order, until the budget runs out', () => {
  const root = tmp();
  try {
    put(root, 'a/x/y/one.bin', 10);
    put(root, 'b/two.bin', 20);
    put(root, 'b/three.bin', 30);
    const lines: string[] = [];
    walkUnits({ budgetMs: 60_000, workMs: 1000, restMs: 0, skip: [] }, `${path.join(root, 'a')}\n${path.join(root, 'b')}\n`, (l) => lines.push(l));
    const rs = lines.map((l) => JSON.parse(l) as WalkResult);
    assert.deepEqual(rs.map((r) => [path.basename(r.root), r.nodes.length, r.nodes[0]!.f, r.complete]), [['a', 1, 1, true], ['b', 1, 2, true]]);
    let clock = 0;
    const cut: string[] = [];
    walkUnits({ budgetMs: 5, workMs: 1000, restMs: 0, skip: [], now: () => (clock += 10) }, `${path.join(root, 'a')}\n${path.join(root, 'b')}`, (l) => cut.push(l));
    assert.equal(cut.length, 0, 'no budget left: no folder started');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DiskUsage: units walked never-walked first then oldest; a unit not reached keeps its last counts and their age', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    let reach = 2;
    const asked: string[][] = [];
    const shape: WalkResult = {
      root: '/ffw', sizeKind: 'apparent', maxDepth: 2, complete: true, entries: 5, ms: 1,
      nodes: [{ p: '', b: 1, f: 1, d: 0, m: 0 }, { p: 'cache', b: 0, f: 0, d: 0, m: 0 }, ...['a', 'b', 'c'].map((n) => ({ p: `cache/${n}`, b: 0, f: 0, d: 0, m: 0, u: 1 as const }))],
    };
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 2 }],
      walk: async (s) => {
        if (!s.units) return { results: [structuredClone(shape)] };
        asked.push(s.units.map((u) => path.basename(u)));
        const results = s.units.slice(0, reach).map((u) => ({ root: u, sizeKind: 'apparent' as const, maxDepth: 0, complete: true, entries: 3, ms: 1, nodes: [{ p: '', b: 1024 ** 3, f: 3, d: 1, m: now }] }));
        return { results, ...(results.length < s.units.length ? { error: 'the walker ended with 0' } : {}) };
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    const first = await d.run('asked');
    assert.deepEqual(asked[0], ['a', 'b', 'c']);
    assert.equal(first.roots[0]!.complete, false);
    assert.deepEqual(first.roots[0]!.units, { n: 3, now: 2, earlier: 0, never: 1 });
    const t1 = renderDiskUsage(first, { now });
    assert.match(t1, /c {2}0 GB, 0 files, 0 folders, newest -, NOT WALKED YET/);
    assert.match(t1, /3 folders at depth 2: 2 walked in this scan, 1 NOT WALKED YET/);
    const t0 = now;
    now += 3600_000;
    reach = 1;
    const second = await d.run('asked');
    assert.deepEqual(asked[1], ['c', 'a', 'b'], 'never walked first, then the oldest');
    const nodes = Object.fromEntries(second.roots[0]!.nodes.filter((n) => n.u).map((n) => [n.p, n]));
    assert.equal(nodes['cache/c']!.at, now);
    assert.equal(nodes['cache/a']!.at, t0, 'kept from the first scan');
    assert.equal(nodes['cache/a']!.f, 3);
    assert.deepEqual(second.roots[0]!.units, { n: 3, now: 1, earlier: 2, never: 0, oldest: t0 });
    const t2 = renderDiskUsage(second, { now });
    assert.match(t2, /a {2}1\.00 GB, 3 files, 1 folders, newest .*, counts from 60 min ago/);
    assert.match(t2, /1 walked in this scan, 2 from earlier scans \(the oldest 60 min ago\)/);
    assert.equal(rollUp(second.roots[0]!).files, 10, 'all three units counted: root 1 + 3 + 3 + 3');
    reach = 3;
    now += 3600_000;
    const third = await d.run('asked');
    assert.deepEqual(asked[2], ['a', 'b', 'c']);
    assert.equal(third.roots[0]!.complete, true);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('DiskUsage: a unit cut short goes to the back (no starvation), results match by root, the larger floor is kept', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    // How each scan's walker answers: per unit name, its bytes and whether it finished; units it leaves out are not reached.
    let answer: Record<string, { b: number; complete: boolean }> = {};
    const asked: string[][] = [];
    const shape: WalkResult = {
      root: '/ffw', sizeKind: 'apparent', maxDepth: 2, complete: true, entries: 5, ms: 1,
      nodes: [{ p: '', b: 0, f: 0, d: 0, m: 0 }, { p: 'cache', b: 0, f: 0, d: 0, m: 0 }, ...['a', 'b', 'c'].map((n) => ({ p: `cache/${n}`, b: 0, f: 0, d: 0, m: 0, u: 1 as const }))],
    };
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 2 }],
      walk: async (s) => {
        if (!s.units) return { results: [structuredClone(shape)] };
        asked.push(s.units.map((u) => path.basename(u)));
        const results = s.units
          .filter((u) => answer[path.basename(u)])
          .map((u) => {
            const a = answer[path.basename(u)]!;
            return { root: u, sizeKind: 'apparent' as const, maxDepth: 0, complete: a.complete, entries: 1, ms: 1, nodes: [{ p: '', b: a.b, f: 1, d: 0, m: now }] };
          })
          .reverse(); // out of order: results must be matched by their root
        return { results };
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    const units = (r: Awaited<ReturnType<typeof d.run>>) => Object.fromEntries(r.roots[0]!.nodes.filter((n) => n.u).map((n) => [path.basename(n.p), n]));
    answer = { a: { b: 100, complete: true }, b: { b: 2, complete: true }, c: { b: 3, complete: true } };
    const first = units(await d.run('asked'));
    assert.deepEqual([first.a!.b, first.b!.b, first.c!.b], [100, 2, 3], 'each count on its own folder though the results came reversed');
    const t0 = now;
    // The big unit is tried first and cut short; the others are not reached.
    now += 3600_000;
    answer = { a: { b: 40, complete: false } };
    const second = units(await d.run('asked'));
    assert.deepEqual(asked[1], ['a', 'b', 'c']);
    assert.equal(second.a!.b, 100, 'the earlier whole count is kept over a floor');
    assert.equal(second.a!.at, t0);
    assert.equal(second.a!.t, now, 'but the try is remembered');
    now += 3600_000;
    answer = { b: { b: 2, complete: true }, c: { b: 3, complete: true } };
    await d.run('asked');
    assert.deepEqual(asked[2], ['b', 'c', 'a'], 'the unit just cut short goes to the back');
    // A unit that has only floors keeps the larger one: a cut-short walk that got less far does not lower it.
    now += 3600_000;
    answer = { a: { b: 30, complete: false } };
    const fourth = units(await d.run('asked'));
    assert.equal(fourth.a!.b, 100, 'still the whole count of the first scan');
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('DiskUsage: of two floors for a unit, the larger is kept', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    let b = 50;
    const shape: WalkResult = {
      root: '/ffw', sizeKind: 'apparent', maxDepth: 1, complete: true, entries: 2, ms: 1,
      nodes: [{ p: '', b: 0, f: 0, d: 0, m: 0 }, { p: 'x', b: 0, f: 0, d: 0, m: 0, u: 1 }],
    };
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 1 }],
      walk: async (s) => (s.units ? { results: s.units.map((u) => ({ root: u, sizeKind: 'apparent' as const, maxDepth: 0, complete: false, entries: 1, ms: 1, nodes: [{ p: '', b, f: 1, d: 0, m: now }] })) } : { results: [structuredClone(shape)] }),
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    const x = async () => (await d.run('asked')).roots[0]!.nodes.find((n) => n.p === 'x')!;
    const first = await x();
    assert.deepEqual([first.b, first.i], [50, 1]);
    now += 3600_000;
    b = 20;
    const kept = await x();
    assert.equal(kept.b, 50, 'the smaller new floor does not replace the larger one');
    assert.equal(kept.t, now);
    now += 3600_000;
    b = 80;
    assert.equal((await x()).b, 80);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('diskRoots: the install folder 3 deep, outside roots 2 deep, nested roots once, never the Windows system drive', () => {
  const id = (p: string) => p;
  assert.deepEqual(diskRoots({ root: 'V:\\ffw', sandboxRoot: 'V:\\ffw\\sandboxes', appDir: 'D:\\work\\ffw\\daemon\\app', platform: 'win32', systemDrive: 'C:' }, id), [
    { path: 'V:\\ffw', depth: 3 },
    { path: 'D:\\work\\ffw\\daemon\\app', depth: 2 },
  ]);
  assert.deepEqual(diskRoots({ root: 'C:\\ffw', sandboxRoot: 'c:\\ffw\\sb', appDir: 'V:\\d', platform: 'win32', systemDrive: 'C:' }, id), [{ path: 'V:\\d', depth: 2 }]);
  assert.deepEqual(diskRoots({ root: '/home/u/ffw', sandboxRoot: '/home/u/ffw/sandboxes', appDir: '/home/u/ffw-daemon/app', platform: 'linux' }, id), [
    { path: '/home/u/ffw', depth: 3 },
    { path: '/home/u/ffw-daemon/app', depth: 2 },
  ]);
  assert.deepEqual(diskRoots({ root: '/a/ffw', sandboxRoot: '/a/ffw2', platform: 'darwin' }, id), [
    { path: '/a/ffw', depth: 3 },
    { path: '/a/ffw2', depth: 2 },
  ], 'a sibling with a shared prefix is its own root');
  assert.deepEqual(diskRoots({ platform: 'linux' }, id), []);
  // w8179: the long-path and device prefixes do not hide the system drive
  for (const pre of ['\\\\?\\', '\\\\.\\', '\\??\\', '//?/']) {
    assert.deepEqual(diskRoots({ root: `${pre}C:\\ffw`, appDir: 'V:\\d', platform: 'win32', systemDrive: 'C:' }, id), [{ path: 'V:\\d', depth: 2 }], pre);
  }
  assert.deepEqual(diskRoots({ root: '\\\\?\\V:\\ffw', platform: 'win32', systemDrive: 'C:' }, id), [{ path: '\\\\?\\V:\\ffw', depth: 3 }]);
});

test('walkCommand: the C# helper on Windows, taskpolicy -b on macOS, nice and ionice idle on Linux', () => {
  const spec: WalkSpec = { root: '/r', depth: 2, budgetMs: 5000, workMs: 100, restMs: 100, skip: [] };
  const prio: [number, number][] = [];
  const runs: string[][] = [];
  const base = { node: '/n', script: '/s.ts', setPriority: (pid: number, p: number) => prio.push([pid, p]), run: (c: string, a: string[]) => runs.push([c, ...a]) };
  const win = walkCommand({ ...base, platform: 'win32', helper: 'C:\\app\\bin\\ffdiskusage.exe' }, spec);
  assert.equal(win.cmd, 'C:\\app\\bin\\ffdiskusage.exe');
  assert.deepEqual(win.args, walkArgs(spec));
  const winNode = walkCommand({ ...base, platform: 'win32' }, spec);
  assert.equal(winNode.cmd, '/n');
  assert.match(winNode.how, /could not be built/);
  const mac = walkCommand({ ...base, platform: 'darwin', taskpolicy: '/usr/sbin/taskpolicy' }, spec);
  assert.deepEqual([mac.cmd, ...mac.args.slice(0, 3)], ['/usr/sbin/taskpolicy', '-b', '/n', '/s.ts']);
  const linux = walkCommand({ ...base, platform: 'linux', ionice: '/usr/bin/ionice' }, spec);
  linux.lower!(42);
  assert.deepEqual(prio, [[42, os.constants.priority.PRIORITY_LOW]]);
  assert.deepEqual(runs, [['/usr/bin/ionice', '-c', '3', '-p', '42']]);
  assert.match(linux.how, /ionice idle/);
});

const walkOf = (root: string, entries = 10): WalkResult => ({
  root,
  sizeKind: 'apparent',
  maxDepth: 2,
  complete: true,
  entries,
  ms: 2000,
  nodes: [
    { p: '', b: 0, f: 0, d: 0, m: 0 },
    { p: 'cache', b: 0, f: 0, d: 0, m: 0 },
    { p: 'cache/slots', b: 50 * 1024 ** 3, f: 2_000_000, d: 30_000, m: Date.UTC(2026, 11, 3, 10) },
    { p: 'cache/uv', b: 5 * 1024 ** 3, f: 50_000, d: 900, m: Date.UTC(2026, 11, 1) },
    { p: 'sandboxes', b: 20 * 1024 ** 3, f: 300_000, d: 4000, m: Date.UTC(2026, 11, 4) },
  ],
  secret: 1,
});

test('DiskUsage: first scan at the first tick, then daily, every 3 h while short; kept on disk and read back', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    let low = false;
    const walks: WalkSpec[] = [];
    const mk = () =>
      new DiskUsage({
        machine: 'm1',
        appDir,
        roots: () => [{ path: '/ffw', depth: 3 }, { path: '/app', depth: 2 }],
        walk: async (s) => {
          walks.push(s);
          return { results: [walkOf(s.root!)], how: 'test walker' };
        },
        statfs: async (p) => ({ free: 10 * 1024 ** 3, total: 100 * 1024 ** 3, dev: p === '/ffw' ? 1 : 2 }),
        low: () => low,
        log: () => undefined,
        now: () => now,
      });
    const d = mk();
    const r = await d.tick()!;
    assert.equal(r.why, 'start');
    assert.equal(r.how, 'test walker');
    assert.equal(r.roots.length, 2);
    assert.equal(r.volumes.length, 2);
    assert.ok(!('how' in r.roots[0]!), 'the walker\'s how is said once, on the report');
    assert.deepEqual(walks.map((w) => [w.root, w.depth]), [['/ffw', 3], ['/app', 2]]);
    assert.ok(walks.every((w) => w.skip.includes('secrets')));
    assert.ok(fs.existsSync(diskUsageFile(appDir)));
    now += 2 * 3600_000;
    assert.equal(d.tick(), undefined, 'fresh enough');
    low = true;
    assert.equal(d.tick(), undefined, 'short of space, but only 2 h old');
    now += 1.5 * 3600_000;
    assert.equal((await d.tick()!).why, 'low-space');
    low = false;
    now += 23 * 3600_000;
    assert.equal(d.tick(), undefined);
    now += 2 * 3600_000;
    assert.equal((await d.tick()!).why, 'schedule');
    const again = mk();
    assert.equal(again.lastReport?.why, 'schedule', 'a restarted daemon reads the kept result');
    assert.equal(again.tick(), undefined);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('DiskUsage.ask: the last report; a refresh starts one scan at most, not within the floor of the last', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    let release!: () => void;
    let walks = 0;
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 3 }],
      walk: async (s) => {
        walks++;
        await new Promise<void>((r) => (release = r));
        return { results: [walkOf(s.root!)] };
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    assert.deepEqual(d.ask(false), {});
    const first = d.ask(true);
    assert.equal(first.running?.why, 'asked');
    assert.equal(d.ask(true).running?.why, 'asked');
    await new Promise((r) => setImmediate(r));
    assert.equal(walks, 1, 'one scan for two asks');
    release();
    await d.running;
    now += REFRESH_FLOOR_MS - 60_000;
    const near = d.ask(true);
    assert.ok(near.report && !near.running);
    assert.match(near.note ?? '', /not rescanned/);
    now += 120_000;
    assert.ok(d.ask(true).running);
    release();
    await d.running;
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

const report = (): DiskUsageReport => ({
  v: 1,
  machine: 'lothdesktop',
  startedAt: '2026-12-04T11:50:00.000Z',
  finishedAt: '2026-12-04T12:00:00.000Z',
  why: 'asked',
  how: 'test walker',
  volumes: [{ paths: ['V:\\ffw'], totalBytes: 1000 * 1024 ** 3, freeBytes: 100 * 1024 ** 3 }],
  roots: [walkOf('V:\\ffw', 2_400_000)],
});

test('renderDiskUsage: df, the tree largest first with sizes, counts and times, secret folders counted, never named', () => {
  const text = renderDiskUsage(report(), { now: Date.parse('2026-12-04T13:00:00Z') });
  assert.match(text, /^lothdesktop: disk breakdown scanned 2026-12-04 12:00Z \(60 min ago, asked\), took 10 min, complete; test walker\./);
  assert.match(text, /V:\\ffw: 100 GB free of 1000 GB \(90% used\)/);
  assert.match(text, /^V:\\ffw {2}75\.0 GB, 2\.4M files/m);
  assert.match(text, /\(1 secret folder left out: not listed, not counted\)/);
  assert.doesNotMatch(text, /daemon\/secrets/);
  const lines = text.split('\n');
  const cache = lines.findIndex((l) => l.startsWith('  cache  55.0 GB'));
  const sandboxes = lines.findIndex((l) => l.startsWith('  sandboxes  20.0 GB'));
  assert.ok(cache > 0 && sandboxes > cache, 'largest first');
  assert.match(lines[cache + 1]!, /^ {4}slots {2}50\.0 GB, 2\.0M files, 30k folders, newest 2026-12-03 10:00Z$/);
  assert.ok(text.length < 8000);
});

test('renderDiskUsage: a focus shows one subtree; an incomplete walk says its numbers are floors', () => {
  const r = report();
  const focused = renderDiskUsage(r, { focus: 'cache', now: Date.parse('2026-12-04T13:00:00Z') });
  assert.match(focused, /^V:\\ffw\\cache {2}55\.0 GB/m);
  assert.doesNotMatch(focused, /sandboxes/);
  assert.match(renderDiskUsage(r, { focus: 'nope' }), /no folder nope/);
  r.roots[0]!.complete = false;
  r.roots[0]!.nodes[2]!.i = 1;
  const text = renderDiskUsage(r);
  assert.match(text, /NOT complete/);
  assert.match(text, /INCOMPLETE/);
});

test('renderDiskUsage: many children roll into one "+N more" line and the line cap holds', () => {
  const nodes = [{ p: '', b: 0, f: 0, d: 0, m: 0 }, ...Array.from({ length: 30 }, (_, k) => ({ p: `s${k}`, b: (k + 1) * 1024 ** 3, f: 1, d: 0, m: 0 }))];
  const r = { ...report(), roots: [{ ...walkOf('/ffw'), nodes }] };
  const text = renderDiskUsage(r);
  assert.match(text, /^ {2}\+22 more: /m);
  assert.match(text, /^ {2}s29 {2}30\.0 GB/m);
  assert.ok(renderDiskUsage(r, { focus: '/ffw', maxLines: 5 }).includes('more folders left out'));
});

test('focusPath, gbText, describeDiskUsage', () => {
  assert.equal(focusPath('V:\\ffw', 'cache/slots'), 'cache/slots');
  assert.equal(focusPath('V:\\ffw', 'V:\\ffw\\cache\\slots'), 'cache/slots');
  assert.equal(focusPath('V:\\ffw', 'v:/FFW'), '');
  assert.equal(focusPath('V:\\ffw', 'D:\\work'), undefined);
  assert.equal(focusPath('/home/u/ffw', '/home/u/ffw/cache'), 'cache');
  assert.equal(gbText(0), '0 GB');
  assert.equal(gbText(1), '<0.01 GB');
  assert.equal(gbText(1.5 * 1024 ** 3), '1.50 GB');
  assert.equal(gbText(250 * 1024 ** 3), '250 GB');
  assert.match(describeDiskUsage({}), /No disk breakdown kept yet.*refresh/);
  const running = describeDiskUsage({ running: { since: '2026-12-04T12:00:00Z', why: 'asked' } });
  assert.match(running, /A new scan is running since 2026-12-04 12:00Z \(asked\)/);
  assert.doesNotMatch(running, /refresh to start/);
  assert.match(describeDiskUsage({ report: report(), note: 'not rescanned: x' }), /\(not rescanned: x\)$/);
});

test('DiskUsage: equally stale units take turns across the top folders', async () => {
  const appDir = tmp();
  try {
    const asked: string[][] = [];
    const unit = (p: string) => ({ p, b: 0, f: 0, d: 0, m: 0, u: 1 as const });
    const shape: WalkResult = {
      root: '/ffw', sizeKind: 'apparent', maxDepth: 2, complete: true, entries: 5, ms: 1,
      nodes: [{ p: '', b: 0, f: 0, d: 0, m: 0 }, unit('tools/a'), unit('tools/b'), unit('tools/c'), unit('cache/s1'), unit('cache/s2'), unit('tmp/x')],
    };
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 2 }],
      walk: async (s) => {
        if (!s.units) return { results: [structuredClone(shape)] };
        asked.push(s.units.map((u) => u.split(/[\\/]/).slice(-2).join('/')));
        return { results: [] };
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => Date.UTC(2026, 11, 4, 12),
    });
    await d.run('asked');
    assert.deepEqual(asked[0], ['tools/a', 'cache/s1', 'tmp/x', 'tools/b', 'cache/s2', 'tools/c']);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('DiskUsage.stop: the scan spawns no walker after it, keeps nothing, and none starts again (review w8131)', async () => {
  const appDir = tmp();
  try {
    const now = Date.UTC(2026, 11, 4, 12);
    const spawned: string[] = [];
    let hang = false;
    let killWalk: (() => void) | undefined;
    const shape = (root: string): WalkResult => ({ root, sizeKind: 'apparent', maxDepth: 1, complete: true, entries: 1, ms: 1, nodes: [{ p: '', b: 5, f: 1, d: 0, m: 0 }] });
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/r1', depth: 1 }, { path: '/r2', depth: 1 }],
      walk: (s) => {
        spawned.push(s.units ? 'units' : `shape ${s.root}`);
        // A hanging walk stands for a real walker: it ends only when it is killed, with no result.
        if (hang) return new Promise((resolve) => (killWalk = () => resolve({ results: [], error: 'the walker was killed' })));
        return Promise.resolve({ results: [shape(s.root!)] });
      },
      stopWalks: () => {
        killWalk?.();
        return killWalk ? 1 : 0;
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    const whole = await d.run('start');
    const kept = fs.readFileSync(diskUsageFile(appDir), 'utf8');
    assert.equal(JSON.parse(kept).finishedAt, whole.finishedAt);
    // Stopped during the first root's shape pass.
    spawned.length = 0;
    hang = true;
    const scan = d.run('asked');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(spawned, ['shape /r1']);
    assert.equal(d.stop(), 1);
    await assert.rejects(scan, /shutting down/);
    assert.deepEqual(spawned, ['shape /r1'], "the next root's walker is not spawned");
    assert.equal(fs.readFileSync(diskUsageFile(appDir), 'utf8'), kept, 'the kept file is not overwritten with an empty report');
    assert.equal(d.tick(), undefined);
    assert.equal(d.ask(true).running, undefined);
    assert.equal(d.ask(true).report?.finishedAt, whole.finishedAt);
    await assert.rejects(d.run('asked'), /stopped/);
    assert.deepEqual(spawned, ['shape /r1']);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

// Last in the file: stopWalks refuses every walker after it in this process.
test('DiskUsage: a root whose shape pass fails keeps its earlier folders with their ages, and is tried again within the hour (w8179)', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    let fail = false;
    const walks: string[] = [];
    const shape: WalkResult = {
      root: '/ffw', sizeKind: 'apparent', maxDepth: 2, complete: true, entries: 5, ms: 1,
      nodes: [{ p: '', b: 1, f: 1, d: 0, m: 0 }, { p: 'cache', b: 0, f: 0, d: 0, m: 0 }, ...['a', 'b'].map((n) => ({ p: `cache/${n}`, b: 0, f: 0, d: 0, m: 0, u: 1 as const }))],
    };
    const d = new DiskUsage({
      appDir,
      roots: () => [{ path: '/ffw', depth: 2 }],
      walk: async (s) => {
        walks.push(s.units ? 'units' : 'shape');
        if (fail) return { results: [], error: 'spawn ENOENT' };
        if (!s.units) return { results: [structuredClone(shape)] };
        return { results: s.units.map((u) => ({ root: u, sizeKind: 'apparent' as const, maxDepth: 0, complete: true, entries: 3, ms: 1, nodes: [{ p: '', b: 1024 ** 3, f: 3, d: 1, m: now }] })) };
      },
      statfs: async () => undefined,
      low: () => false,
      log: () => undefined,
      now: () => now,
    });
    const first = await d.run('start');
    assert.equal(first.roots[0]!.complete, true);
    const t0 = now;
    now += 2 * 3600_000;
    fail = true;
    walks.length = 0;
    const second = await d.run('asked');
    assert.deepEqual(walks, ['shape'], 'the units of a failed root are not walked');
    const r = second.roots[0]!;
    assert.equal(r.complete, false);
    assert.ok(r.error?.startsWith(SHAPE_FAILED) && r.error.includes('spawn ENOENT'), String(r.error));
    const nodes = Object.fromEntries(r.nodes.filter((n) => n.u).map((n) => [n.p, n]));
    assert.equal(nodes['cache/a']!.f, 3, 'the earlier count is kept');
    assert.equal(nodes['cache/a']!.at, t0, 'with its age');
    assert.deepEqual(r.units, { n: 2, now: 0, earlier: 2, never: 0, oldest: t0 });
    assert.equal(rollUp(r).files, 7, 'root 1 + 3 + 3');
    assert.match(renderDiskUsage(second, { now }), /counts from 2 h ago|counts from 120 min ago/);
    // the kept file holds it, and the schedule tries again within the hour, not a day later
    assert.ok(JSON.parse(fs.readFileSync(diskUsageFile(appDir), 'utf8')).roots[0].error.startsWith(SHAPE_FAILED));
    now += 30 * 60_000;
    assert.equal(d.tick(), undefined, 'not within the hour');
    now += 31 * 60_000;
    fail = false;
    const again = d.tick();
    assert.ok(again, 'a retry within the hour');
    const third = await again!;
    assert.equal(third.why, 'retry 1');
    assert.equal(third.roots[0]!.complete, true);
    assert.equal(third.roots[0]!.error, undefined);
    // a root with no earlier report still says why it is empty
    const fresh = tmp();
    try {
      const e = new DiskUsage({ appDir: fresh, roots: () => [{ path: '/x', depth: 2 }], walk: async () => ({ results: [], error: 'boom' }), statfs: async () => undefined, low: () => false, log: () => undefined, now: () => now });
      const rep = await e.run('start');
      assert.equal(rep.roots[0]!.nodes.length, 0);
      assert.equal(rep.roots[0]!.error, `${SHAPE_FAILED}boom`);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('DiskUsage: a root that fails on every scan is retried backed off, 1 h doubling to daily, and the count survives a restart (review w8206)', async () => {
  const appDir = tmp();
  try {
    let now = Date.UTC(2026, 11, 4, 12);
    const deps = {
      appDir,
      roots: () => [{ path: '/ffw', depth: 2 }],
      walk: async () => ({ results: [], error: 'spawn ENOENT' }),
      statfs: async () => undefined,
      low: () => true, // short of space too: the 3-hourly low-space scan must not start the count again
      log: () => undefined,
      now: () => now,
    };
    let d = new DiskUsage(deps);
    await d.run('start');
    const runs: { h: number; why: string }[] = [];
    let last = now;
    for (let step = 0; step < 6 * 24 * 6; step++) {
      now += 10 * 60_000;
      if (step === 300) d = new DiskUsage(deps); // a daemon restart reads the count back from the kept file
      const p = d.tick();
      if (!p) continue;
      const rep = await p;
      runs.push({ h: Math.round((now - last) / 3600_000), why: rep.why });
      last = now;
    }
    assert.deepEqual(runs.slice(0, 7), [
      { h: 1, why: 'retry 1' },
      { h: 2, why: 'retry 2' },
      { h: 4, why: 'retry 3' },
      { h: 8, why: 'retry 4' },
      { h: 16, why: 'retry 5' },
      { h: 24, why: 'retry 6' },
      { h: 24, why: 'retry 7' },
    ]);
    assert.ok(runs.slice(5).every((r) => r.h === 24), JSON.stringify(runs));
    assert.equal(runs.length, 9, `six days: five backed-off retries (31 h), then one a day (${JSON.stringify(runs)})`);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('runWalk: after stopWalks no walker is spawned; a new DiskUsage lets walkers start again (w8179)', async () => {
  let calls = 0;
  stopWalks();
  const r = await runWalk({ cmd: 'x', args: [], how: 'test' }, { root: '/r', depth: 1, budgetMs: 1000, workMs: 100, restMs: 100, skip: [] }, ((() => {
    calls++;
    throw new Error('spawned');
  }) as unknown) as typeof import('../server/spawnThread.ts').execFileOffThread);
  assert.equal(calls, 0);
  assert.match(r.error ?? '', /shutting down/);
  const appDir = tmp();
  try {
    new DiskUsage({ appDir, roots: () => [], walk: async () => ({ results: [] }), statfs: async () => undefined, low: () => false, log: () => undefined });
    const r2 = await runWalk({ cmd: 'x', args: [], how: 'test' }, { root: '/r', depth: 1, budgetMs: 1000, workMs: 100, restMs: 100, skip: [] }, ((() => {
      calls++;
      throw new Error('spawned');
    }) as unknown) as typeof import('../server/spawnThread.ts').execFileOffThread);
    assert.equal(calls, 1, 'spawned once a new DiskUsage exists');
    assert.match(r2.error ?? '', /spawned/);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
    resumeWalks();
  }
});

test('w11567: diskRootsAsync and csHelperAsync perform no synchronous fs calls on the main event loop', async () => {
  const dir = tmp();
  const src = path.join(dir, 'sample.cs');
  fs.writeFileSync(src, 'class C {}');
  const orig = {
    realpathSync: fs.realpathSync,
    realpathNative: fs.realpathSync.native,
    readFileSync: fs.readFileSync,
    existsSync: fs.existsSync,
    mkdirSync: fs.mkdirSync,
    writeFileSync: fs.writeFileSync,
    rmSync: fs.rmSync,
    renameSync: fs.renameSync,
  };
  const boom = (name: string) => () => {
    throw new Error(`unexpected sync fs call: ${name}`);
  };
  try {
    (fs as unknown as Record<string, unknown>).realpathSync = Object.assign(boom('realpathSync'), { native: boom('realpathSync.native') });
    (fs as unknown as Record<string, unknown>).readFileSync = boom('readFileSync');
    (fs as unknown as Record<string, unknown>).existsSync = boom('existsSync');
    (fs as unknown as Record<string, unknown>).mkdirSync = boom('mkdirSync');
    (fs as unknown as Record<string, unknown>).writeFileSync = boom('writeFileSync');
    (fs as unknown as Record<string, unknown>).rmSync = boom('rmSync');
    (fs as unknown as Record<string, unknown>).renameSync = boom('renameSync');

    const systemDrive = dir.toUpperCase().startsWith('Z:') ? 'Y:' : 'Z:';
    const roots = await diskRootsAsync({ root: dir, sandboxRoot: path.join(dir, 'sb'), appDir: path.join(dir, 'daemon'), systemDrive });
    assert.equal(roots.length, 1);
    assert.equal(roots[0]!.depth, 3);

    let builds = 0;
    const fakeCsc = async (_csc: string, args: string[]) => {
      builds++;
      const out = args.find((a) => a.startsWith('/out:'))!.slice(5);
      await fs.promises.writeFile(out, 'exe');
      return { status: 0, out: '' };
    };
    const exe1 = await csHelperAsync(dir, src, 'fft', 'test', () => undefined, 'csc.exe', undefined, fakeCsc);
    const exe2 = await csHelperAsync(dir, src, 'fft', 'test', () => undefined, 'csc.exe', undefined, fakeCsc);
    assert.ok(exe1 && exe1 === exe2);
    assert.equal(builds, 1);
  } finally {
    (fs as unknown as Record<string, unknown>).realpathSync = orig.realpathSync;
    (fs.realpathSync as unknown as Record<string, unknown>).native = orig.realpathNative;
    (fs as unknown as Record<string, unknown>).readFileSync = orig.readFileSync;
    (fs as unknown as Record<string, unknown>).existsSync = orig.existsSync;
    (fs as unknown as Record<string, unknown>).mkdirSync = orig.mkdirSync;
    (fs as unknown as Record<string, unknown>).writeFileSync = orig.writeFileSync;
    (fs as unknown as Record<string, unknown>).rmSync = orig.rmSync;
    (fs as unknown as Record<string, unknown>).renameSync = orig.renameSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
