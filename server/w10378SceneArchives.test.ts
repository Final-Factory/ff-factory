import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRules, DEFAULT_CLEANUP, planCleanup, runCleanup, sceneArchiveBusyNow, type CleanupGuard } from './cleanup.ts';
import { cleanupPass, STALE_OUTPUT_DEFAULTS, staleOutputSettings } from './staleOutput.ts';

/**
 * w10378: every player build that changes the scenes leaves one more hash-named archive in
 * Library/EntitySceneBundles/ContentArchives, and nothing removed the old ones (biscuit's slot1: 19.1 GB). The build's own
 * archive_dependencies.txt names the archives its player loads.
 */
const DAY = 86_400_000;
const HEX = (c: string) => c.repeat(32);
const RECORD = (...refs: string[]) => [HEX('0'), ...refs].map((r) => `Archive: ${r}\n  Dependencies: \n`).join('');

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
  const guard: CleanupGuard = { home, keep: [sandboxes], inUse: [] };
  // Only the sandbox Library rules: the others look at this computer's real temp folders.
  const plan = (sceneArchives?: 'off' | 'warn' | 'on', low = true) => {
    const rules = cleanupRules({ platform: 'linux', home, tmp: path.join(root, 'tmp'), cacheRoots: [sandboxes], ...(sceneArchives ? { sceneArchives } : {}) }, DEFAULT_CLEANUP).filter((r) => r.id.startsWith('sandbox-lib-'));
    return planCleanup({ rules, guard, low, now });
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

test('w10378: warn, the default, says what it would remove and removes nothing; on removes it and keeps the records', async (t) => {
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
  assert.deepEqual([names(back.removed), s.left()], [[HEX('a')], [HEX('b'), HEX('c')]], 'the oldest went, then space was back');
  const short = sceneArchiveBusyNow(async () => true);
  assert.match((await sceneArchiveBusyNow(async () => undefined)(items[1])) ?? '', /could not be read/);
  assert.equal(await short(items[1]), undefined);
  fs.writeFileSync(s.at('archive_dependencies.txt'), RECORD(HEX('b')));
  assert.match((await short(items[1])) ?? '', /names it/);
  fs.mkdirSync(path.join(s.project, 'Temp'));
  fs.writeFileSync(path.join(s.project, 'Temp', 'UnityLockfile'), '');
  assert.match((await short(items[1])) ?? '', /open/);
  assert.equal(await short({ path: s.at(HEX('b')), rule: 'other', why: '' }), undefined, 'other rules are not its business');
});

test('w10378: what a removal cut off by a restart left behind goes in the next low pass', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1', { [HEX('b')]: 2, [`${HEX('a')}.ffclean-1`]: 30 }, RECORD(HEX('b')));
  assert.deepEqual((await w.plan('on')).map((i) => i.rule), ['leftover']);
  await w.pass('on');
  assert.deepEqual(s.left(), [HEX('b')]);
});

test('w10378: the setting is warn unless the portal says otherwise', () => {
  assert.equal(STALE_OUTPUT_DEFAULTS.sceneArchives, 'warn');
  assert.equal(staleOutputSettings({ sceneArchives: 'yes' }).sceneArchives, 'warn');
  assert.equal(staleOutputSettings({ sceneArchives: 'on' }).sceneArchives, 'on');
  assert.equal(staleOutputSettings({ sceneArchives: 'off' }).sceneArchives, 'off');
});
