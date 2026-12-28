import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRules, DEFAULT_CLEANUP, planCleanup, runCleanup, sceneArchiveBusyNow, type CleanupGuard } from './cleanup.ts';
import { cleanupPass, hostSceneArchives, STALE_OUTPUT_DEFAULTS, staleOutputSettings, workerSceneArchives } from './staleOutput.ts';

/**
 * w10378: every player build that changes the scenes leaves one more hash-named archive in
 * Library/EntitySceneBundles/ContentArchives, and nothing removed the old ones (biscuit's slot1: 19.1 GB). The build's own
 * archive_dependencies.txt names the archives its player loads.
 */
const DAY = 86_400_000;
const HEX = (c: string) => c.repeat(32);
/** The shape Entities writes: each archive with its file and that file's dependencies, the all-zero archive last. */
const RECORD = (...refs: string[]) => [...refs.map((r) => `Archive: ${r}\n\tFile: ${r}\n\t\tObject: ${HEX('9')}:0\n\t\tDependency: ${HEX('0')}\n`), `Archive: ${HEX('0')}\n\tFile: ${HEX('0')}\n`].join('');

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w10378-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const sandboxes = path.join(root, 'sandboxes');
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();
  const age = (p: string, days: number) => fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
  /** A sandbox whose archives have the given ages in days; `record` is the last build's archive_dependencies.txt. */
  const sandbox = (name: string, archives: Record<string, number>, record?: string) => {
    const lib = path.join(sandboxes, name, 'Library');
    const dir = path.join(lib, 'EntitySceneBundles', 'ContentArchives');
    fs.mkdirSync(dir, { recursive: true });
    const put = (n: string, days: number, text: string) => (fs.writeFileSync(path.join(dir, n), text), age(path.join(dir, n), days));
    for (const [n, days] of Object.entries(archives)) put(n, days, 'x'.repeat(1000));
    if (record !== undefined) put('archive_dependencies.txt', 2, record);
    put('archive_dependencies.bin', 2, 'bin');
    put('buildlogtep.json', 2, '{}');
    for (const d of [dir, path.dirname(dir), lib]) age(d, 2);
    return { project: path.join(sandboxes, name), lib, dir, left: () => fs.readdirSync(dir).filter((n) => /^[0-9a-f]{32}/.test(n)).sort(), at: (n: string) => path.join(dir, n) };
  };
  const guard: CleanupGuard = { home, keep: [sandboxes], inUse: [], testRoot: root };
  // Only the sandbox Library rules: the others look at this computer's real temp folders.
  const plan = (sceneArchives?: 'off' | 'warn' | 'on', low = true, cmds?: string[]) => {
    const rules = cleanupRules({ platform: 'linux', home, tmp: path.join(root, 'tmp'), cacheRoots: [sandboxes], ...(sceneArchives ? { sceneArchives } : {}) }, DEFAULT_CLEANUP).filter((r) => r.id.startsWith('sandbox-lib-'));
    return planCleanup({ rules, guard, low, now, ...(cmds ? { staleLock: { mode: 'warn' as const, cmds: async () => cmds, log: () => undefined } } : {}) });
  };
  const pass = async (mode?: 'off' | 'warn' | 'on') =>
    cleanupPass({ opts: { stale: false, dryRun: false }, guard, mode: 'on', regular: () => plan(mode), stale: async () => ({ items: [], listed: [] }), root });
  return { root, sandbox, guard, plan, pass, age };
}

const names = (items: { path: string }[]) => items.map((i) => path.basename(i.path));

test('w10378: a low pass plans the archives the last build does not name, oldest first over all sandboxes; the named one stays however old it is', async (t) => {
  const w = world(t);
  w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 10, [HEX('c')]: 40 }, RECORD(HEX('a')));
  w.sandbox('slot2', { [HEX('d')]: 20, [HEX('e')]: 3 }, RECORD(HEX('e')));
  assert.deepEqual(names(await w.plan('on')), [HEX('c'), HEX('d'), HEX('b')]);
  assert.deepEqual(await w.plan('on', false), [], 'not while space is fine');
  assert.deepEqual(await w.plan('off'), []);
});

test('w10378: without a record that names an archive here, nothing goes', async (t) => {
  const w = world(t);
  w.sandbox('none', { [HEX('a')]: 90 });
  w.sandbox('zero', { [HEX('b')]: 90 }, RECORD());
  w.sandbox('empty', { [HEX('c')]: 90 }, '');
  w.sandbox('elsewhere', { [HEX('d')]: 90 }, RECORD(HEX('f')));
  assert.deepEqual(await w.plan('on'), []);
});

test('w10378: an open project, one built within the hour and one an agent uses are left alone', async (t) => {
  const w = world(t);
  const open = w.sandbox('open', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  fs.mkdirSync(path.join(open.project, 'Temp'));
  fs.writeFileSync(path.join(open.project, 'Temp', 'UnityLockfile'), '');
  const built = w.sandbox('built', { [HEX('c')]: 90, [HEX('d')]: 2 }, RECORD(HEX('d')));
  w.age(built.at('archive_dependencies.txt'), 0);
  const used = w.sandbox('used', { [HEX('e')]: 90, [HEX('f')]: 2 }, RECORD(HEX('f')));
  w.guard.inUse.push(used.project);
  assert.deepEqual(await w.plan('on'), []);
});

test('w10378: warn says what it would remove and removes nothing; on removes it and keeps the records', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const warned = await w.pass();
  assert.deepEqual(names(warned.planned ?? []), [HEX('a')]);
  assert.equal(warned.planned![0].bytes, 1000);
  assert.deepEqual([warned.removed.length, s.left()], [0, [HEX('a'), HEX('b')]]);
  const on = await w.pass('on');
  assert.deepEqual([names(on.removed), on.planned, s.left()], [[HEX('a')], undefined, [HEX('b')]]);
  for (const kept of ['archive_dependencies.txt', 'archive_dependencies.bin', 'buildlogtep.json']) assert.ok(fs.existsSync(s.at(kept)), kept);
});

test('w10378: each archive is checked again right before it goes: space back, an editor opened, a build that names it again', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 80, [HEX('c')]: 2 }, RECORD(HEX('c')));
  const items = await w.plan('on');
  assert.equal(items.length, 2);
  let looks = 0;
  const back = await runCleanup(items, w.guard, sceneArchiveBusyNow(async () => ++looks === 1));
  assert.deepEqual([names(back.removed), back.failed, s.left()], [[HEX('a')], [], [HEX('b'), HEX('c')]], 'the oldest went, then space was back: no failure');
  const short = sceneArchiveBusyNow(async () => true);
  assert.match((await sceneArchiveBusyNow(async () => undefined)(items[1])) ?? '', /could not be read/);
  assert.equal(await short(items[1]), undefined);
  fs.writeFileSync(s.at('archive_dependencies.txt'), RECORD(HEX('b'), HEX('c')));
  assert.match((await short(items[1])) ?? '', /names it/);
  fs.mkdirSync(path.join(s.project, 'Temp'));
  fs.writeFileSync(path.join(s.project, 'Temp', 'UnityLockfile'), '');
  assert.match((await short(items[1])) ?? '', /open/);
  assert.equal(await short({ path: s.at(HEX('b')), rule: 'other', why: '' }), undefined, 'other rules are not its business');
});

test('w10378: a record cut short, or missing one of the archives it names, is not trusted, in the plan and right before a removal', async (t) => {
  const w = world(t);
  const whole = RECORD(HEX('b'), HEX('c'));
  const cuts = [whole.slice(0, whole.indexOf(`Archive: ${HEX('c')}`)), whole.slice(0, whole.indexOf(`Archive: ${HEX('0')}`)), whole.trimEnd(), whole.replace(`\tFile: ${HEX('0')}\n`, '')];
  cuts.forEach((r, i) => w.sandbox(`cut${i}`, { [HEX('a')]: 90, [HEX('b')]: 3, [HEX('c')]: 2 }, r));
  w.sandbox('partial', { [HEX('a')]: 90, [HEX('b')]: 3 }, whole);
  assert.deepEqual(await w.plan('on'), []);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 3, [HEX('c')]: 2 }, whole.replaceAll('\n', '\r\n'));
  const items = await w.plan('on');
  assert.deepEqual(names(items), [HEX('a')], 'a whole one with Windows line ends is');
  fs.rmSync(s.at(HEX('c')));
  assert.match((await sceneArchiveBusyNow(async () => true)(items[0])) ?? '', /not whole/);
});

test('w10378: a link on the way to the archives, in the plan or made after it, keeps the files it leads to', async (t) => {
  const w = world(t);
  const outside = w.sandbox('../outside', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const link = (from: string, to: string) => (fs.mkdirSync(path.dirname(from), { recursive: true }), fs.symlinkSync(to, from, 'junction'));
  const box = (n: string) => path.join(w.root, 'sandboxes', n);
  link(path.join(box('lib'), 'Library'), outside.lib);
  link(path.join(box('bundles'), 'Library', 'EntitySceneBundles'), path.dirname(outside.dir));
  link(path.join(box('archives'), 'Library', 'EntitySceneBundles', 'ContentArchives'), outside.dir);
  link(box('project'), outside.project);
  assert.deepEqual(await w.plan('on'), []);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const items = await w.plan('on');
  assert.deepEqual(names(items), [HEX('a')]);
  fs.rmSync(s.lib, { recursive: true });
  link(s.lib, outside.lib);
  const r = await runCleanup(items, w.guard, sceneArchiveBusyNow(async () => true));
  assert.deepEqual([r.removed, outside.left()], [[], [HEX('a'), HEX('b')]]);
  assert.match(r.failed[0].why, /link/);
});

test('w10378: a removal the system refuses leaves the archive whole under its own name', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const items = await w.plan('on');
  fs.chmodSync(s.dir, 0o555);
  t.after(() => fs.existsSync(s.dir) && fs.chmodSync(s.dir, 0o755));
  const r = await runCleanup(items, w.guard, sceneArchiveBusyNow(async () => true));
  fs.chmodSync(s.dir, 0o755);
  assert.deepEqual([r.removed.length, r.failed.length, s.left()], [0, 1, [HEX('a'), HEX('b')]]);
});

test('w10337: old scene archives are removed by default; warn and off are the way back', () => {
  assert.equal(STALE_OUTPUT_DEFAULTS.sceneArchives, 'on');
  assert.equal(staleOutputSettings({}).sceneArchives, 'on');
  for (const bad of ['yes', 'Warn', false, null]) assert.equal(staleOutputSettings({ sceneArchives: bad }).sceneArchives, 'warn', 'a value that is none of the three never removes');
  assert.equal(staleOutputSettings({ sceneArchives: 'warn' }).sceneArchives, 'warn');
  assert.equal(staleOutputSettings({ sceneArchives: 'off' }).sceneArchives, 'off');
});

test('w10337: a worker removes only with the whole block on; the portal host never does', () => {
  assert.equal(workerSceneArchives(staleOutputSettings({})), 'on');
  assert.equal(workerSceneArchives(staleOutputSettings({ mode: 'dry-run' })), 'warn');
  assert.equal(workerSceneArchives(staleOutputSettings({ mode: 'dry-run' }), 'on'), 'on', 'w11762: rebuildable');
  assert.equal(workerSceneArchives(staleOutputSettings({ mode: 'dry-run', sceneArchives: 'warn' }), 'on'), 'warn');
  assert.equal(workerSceneArchives(staleOutputSettings({ mode: 'off', sceneArchives: 'off' })), 'off');
  for (const v of [undefined, 'on', 'warn', 'yes']) assert.equal(hostSceneArchives(staleOutputSettings({ sceneArchives: v })), 'warn');
  assert.equal(hostSceneArchives(staleOutputSettings({ sceneArchives: 'off' })), 'off');
});

test('w10337: the setting turned to warn or off stops a pass that is already removing', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 80, [HEX('c')]: 2 }, RECORD(HEX('c')));
  const items = await w.plan('on');
  let on = true;
  const busy = sceneArchiveBusyNow(async () => true, async () => ['/bin/sh'], () => on);
  const r = await runCleanup(items, w.guard, async (it) => {
    const why = await busy(it);
    on = false;
    return why;
  });
  assert.deepEqual([names(r.removed), r.failed, s.left()], [[HEX('a')], [], [HEX('b'), HEX('c')]]);
  on = true;
  const slow = sceneArchiveBusyNow(async () => true, async () => ((on = false), ['/bin/sh']), () => on);
  assert.deepEqual((await runCleanup(items.slice(1), w.guard, slow)).removed, [], 'turned off while the processes were read');
});

test('w10337: a Unity that names the project keeps its archives right before a removal, with no lock file too', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const [item] = await w.plan('on');
  const now = (cmds: string[] | undefined) => sceneArchiveBusyNow(async () => true, async () => cmds)(item);
  assert.match((await now([`/opt/unity/Editor/Unity -batchmode -projectPath ${s.project}`])) ?? '', /names the project/);
  assert.match((await now(undefined)) ?? '', /could not be read/);
  assert.equal(await now(['/opt/unity/Editor/Unity -projectPath /srv/other', `du ${s.project}`]), undefined);
});

test('w10378: a lock a dead editor left keeps no archive; a live editor, a fresh Temp or unread processes do, in the plan and right before a removal', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('a')]: 90, [HEX('b')]: 2 }, RECORD(HEX('b')));
  const temp = path.join(s.project, 'Temp');
  const lock = path.join(temp, 'UnityLockfile');
  fs.mkdirSync(temp);
  fs.writeFileSync(lock, '');
  const quiet = (days: number) => [lock, temp].forEach((p) => w.age(p, days));
  quiet(2);
  const none = ['/bin/zsh -l', '/opt/unity/Editor/Unity -projectPath /srv/other'];
  const live = [...none, `/opt/unity/Editor/Unity -batchmode -projectPath ${s.project}`];
  const now = (cmds?: () => Promise<string[] | undefined>) => sceneArchiveBusyNow(async () => true, cmds);
  assert.deepEqual(await w.plan('on'), [], 'without the processes the file alone counts');
  assert.deepEqual(await w.plan('on', true, live), []);
  const items = await w.plan('on', true, none);
  assert.deepEqual(names(items), [HEX('a')]);
  assert.deepEqual((await w.plan('warn', true, none)).map((i) => i.warnOnly), [true], 'warn still only lists it');
  assert.match((await now()(items[0])) ?? '', /open/);
  assert.match((await now(async () => live)(items[0])) ?? '', /open .*names the project/);
  assert.match((await now(async () => undefined)(items[0])) ?? '', /could not be read/);
  assert.match((await now(async () => Promise.reject(new Error('no ps')))(items[0])) ?? '', /could not be read/);
  quiet(0.5);
  assert.deepEqual(await w.plan('on', true, none), []);
  assert.match((await now(async () => none)(items[0])) ?? '', /written/);
  quiet(2);
  let listings = 0;
  const one = now(async () => (listings++, none));
  assert.deepEqual([await one(items[0]), await one(items[0]), listings], [undefined, undefined, 1], 'one listing for archives looked at together');
  const r = await runCleanup(items, w.guard, now(async () => none));
  assert.deepEqual([names(r.removed), s.left()], [[HEX('a')], [HEX('b')]]);
});
