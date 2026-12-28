import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HELD_RULES, holdOf, keptByHold, rebuildableCachesMode, type HoldFacts } from './rebuildableCaches.ts';
import { cleanupPass } from './staleOutput.ts';
import { describeCleanup, type CleanupItem } from './cleanup.ts';
import { machineCleanupSettings, type Config } from './config.ts';
import { normalizeSetting } from './appConfig.ts';
import { checkCensus, CellCensusStore, mainDaemonFacts, mainDaemonLines, Occupancy } from './machineCensus.ts';
import { FEATURE_KEYS, PARENT_RUN_KEYS, withoutParentRun } from '../shared/machineBaseline.ts';
import { MACHINE_WIDE_OFF } from '../machine/childDaemons.ts';
import type { CleanupSummary } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/** w11762: a low disk clears rebuildable caches while staleOutput is held; whatever may hold work stays. */

const free = (id: string) => (id === 'slot1' ? undefined : 'a worker holds it');
const low: HoldFacts = { stale: 'dry-run', mode: 'on', low: true, playerCacheMode: 'on', sceneArchives: 'on', slotKept: free };
const it = (rule: string, p: string, more: Partial<CleanupItem> = {}): CleanupItem => ({ path: p, rule, why: 'old', ...more });

const ROOTS = { windows: 'F:\\ffw', mac: '/Users/ben/ffw', linux: '/home/ben/ffw' };
const join = (root: string, ...p: string[]) => [root, ...p].join(root.includes('\\') ? '\\' : '/');

test('class a goes and class b stays on a low disk under dry-run, with Windows, Mac and Linux paths', () => {
  for (const [os, root] of Object.entries(ROOTS)) {
    const at = (...p: string[]) => join(root, ...p);
    const slot = (id: string, ...p: string[]) => at('ffu-sandboxes', id, ...p);
    const goes = [
      it('sandbox-lib-scene-archives', at('sandboxes', 'slot1', 'Library', 'EntitySceneBundles', 'ContentArchives', 'a')),
      it('ffu-runner-target', at('runners', 'r1', '_work', 'ffu', 'ffu', 'target'), { members: [at('runners', 'r1', '_work', 'ffu', 'ffu', 'target', 'debug', 'deps', 'a.o')] }),
      it('ffu-slot-target', slot('slot1', 'target'), { members: [slot('slot1', 'target', 'debug', 'deps', 'a.o')] }),
      it('ffu-slot-nested-target', slot('slot1', 'target', 'wasm', 'target')),
      it('ffu-slot-gone-target', at('ffu-sandboxes', 'target.gone-1')),
      it('cargo-home-cap', at('cache', 'cargo', 'registry', 'src', 'x')),
      it('cargo-home-cap', slot('slot1', 'cargo-home', 'registry')),
      it('old-tool-copy', at('tools', 'x-1.0')),
      it('timing-cache', at('cache', 'timing', 'x')),
      it('player-cache-old', at('cache', 'players', 'abc')),
    ];
    for (const g of goes) assert.equal(holdOf(g, low), undefined, `${os} ${g.rule} ${g.path}`);
    const stays = [
      it('closed-session-temp', at('tmp', 'ffa-dead0001')),
      it('stopped-session-temp', at('tmp', 'ffa-dead0002')),
      it('finished-session-bulk', at('tmp', 'ffa-dead0003', 'big')),
      it('live-session-cargo-target', at('tmp', 'ffa-dead0004', 'target')),
      it('session-idle-cache', at('tmp', 'ffa-dead0005', 'node_modules')),
      it('ffu-slot-stray-target', slot('slot1', 'ffu', 'target')),
      it('ffu-slot-target', slot('slot1', 'target')),
      it('ffu-slot-target', slot('slot2', 'target'), { members: [slot('slot2', 'target', 'debug', 'a.o')] }),
      it('ffu-slot-target', slot('slot1', 'target'), { members: [slot('slot1', 'target', 'debug', 'a.o'), slot('slot1', 'ffu', 'src')] }),
      it('ffu-slot-target', slot('slot1', 'target'), { members: [] }),
      it('ffu-slot-nested-target', slot('slot1', 'ffu', 'crates', 'x', 'target')),
      it('cargo-home-cap', slot('slot2', 'cargo-home', 'registry')),
      it('ffu-runner-work', at('runners', 'r1', '_work', 'ffu')),
      it('library-copy-cap', at('cache', 'libraries', 'x')),
      it('build-cache', at('cache', 'builds', 'x')),
      it('a-rule-of-tomorrow', at('cache', 'x')),
      it('constructor', at('cache', 'x')),
    ];
    for (const b of stays) assert.equal(holdOf(b, low), 'staleOutput dry-run', `${os} ${b.rule} ${b.path}`);
  }
});

test('each setting keeps what it names: off, warn, a disk that is not low, playerCacheMode, sceneArchives, slots that cannot be read', () => {
  const a = it('ffu-runner-target', '/r/t');
  const player = it('player-cache-old', '/r/p');
  const scene = it('sandbox-lib-scene-archives', '/r/s');
  assert.equal(holdOf(a, { ...low, mode: 'off' }), 'staleOutput dry-run');
  assert.equal(holdOf(a, { ...low, mode: 'warn' }), 'rebuildableCaches warn');
  assert.equal(holdOf(a, { ...low, low: false }), 'staleOutput dry-run until the disk is low');
  assert.equal(holdOf(a, { ...low, stale: 'off' }), undefined, 'its own setting, not staleOutput');
  for (const stale of ['on', 'dry-run', 'off'] as const) {
    assert.equal(holdOf(player, { ...low, stale, playerCacheMode: 'warn' }), 'playerCacheMode warn');
    assert.equal(holdOf(scene, { ...low, stale, sceneArchives: 'warn' }), 'staleOutput.sceneArchives warn');
  }
  assert.equal(holdOf(it('closed-session-temp', '/r/t'), { ...low, stale: 'on' }), undefined, 'staleOutput on holds nothing');
  const inSlot = it('ffu-slot-target', '/r/ffu-sandboxes/slot1/target', { members: ['/r/ffu-sandboxes/slot1/target/debug/a.o'] });
  assert.equal(holdOf(inSlot, low), undefined);
  assert.equal(holdOf(inSlot, { ...low, slotKept: () => 'which slots are held could not be read' }), 'staleOutput dry-run');
  assert.equal(holdOf(inSlot, { ...low, slotKept: undefined }), 'staleOutput dry-run');
});

test('every stale rule in the source has a class, and the docs have the same table', () => {
  const found = new Set<string>();
  for (const f of ['staleOutput.ts', 'installLeftovers.ts', 'smallLeavings.ts']) {
    for (const l of fs.readFileSync(path.join(import.meta.dirname, f), 'utf8').split('\n')) {
      if (/^\s*(\*|\/\/)/.test(l)) continue;
      for (const m of l.matchAll(/\brule: '([a-z]+(?:-[a-z0-9]+)*)'/g)) found.add(m[1]!);
    }
  }
  assert.ok(found.size > 10, `the scan finds the rules: ${found.size}`);
  assert.deepEqual([...found].filter((r) => !Object.hasOwn(HELD_RULES, r)), [], 'add it to HELD_RULES, class b when in doubt');
  const doc = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'self-recovery.md'), 'utf8');
  for (const [r, { cls }] of Object.entries(HELD_RULES)) assert.match(doc, new RegExp(`^\\| \`${r}\` \\| ${cls} \\|`, 'm'), r);
});

/** A pass over real folders: `a*` rebuildable, `b*` a closed worker's temp folder. */
async function pass(t: TestContext, o: { mode?: 'on' | 'dry-run' | 'off'; facts?: Partial<HoldFacts>; dryRun?: boolean; items?: (root: string) => CleanupItem[]; busy?: (i: CleanupItem) => string | undefined } = {}) {
  const root = fs.realpathSync.native(tmpDir('w11762-', t));
  for (const n of ['a1', 'a2', 'b1']) {
    fs.mkdirSync(path.join(root, n));
    fs.writeFileSync(path.join(root, n, 'f'), 'x'.repeat(100));
  }
  const items = o.items?.(root) ?? [it('ffu-runner-target', path.join(root, 'a1')), it('old-tool-copy', path.join(root, 'a2')), it('closed-session-temp', path.join(root, 'b1'))];
  const facts = { ...low, stale: o.mode ?? 'dry-run', ...o.facts } as HoldFacts;
  let strays = 0;
  const run = await cleanupPass({
    opts: { stale: true, dryRun: !!o.dryRun } as never,
    mode: o.mode ?? 'dry-run',
    guard: { keep: [], inUse: [], home: path.join(root, 'nobody') },
    regular: async () => [],
    stale: async () => ({ items, listed: [] }),
    strays: async () => void strays++,
    rebuildable: { holdOf: (i) => holdOf(i, facts), busyNow: async (i) => o.busy?.(i) },
  } as Parameters<typeof cleanupPass>[0]);
  return { run, left: fs.readdirSync(root).sort(), strays, root };
}

test('the pass: dry-run and low removes class a, keeps class b and says which setting kept how much', async (t) => {
  const r = await pass(t);
  assert.deepEqual(r.left, ['b1']);
  assert.equal(r.run.removed.length, 2);
  assert.equal(r.strays, 0, 'no stray process is ended under the hold');
  assert.deepEqual(r.run.planned?.map((p) => [path.basename(p.path), p.hold]), [['b1', 'staleOutput dry-run']]);
  assert.deepEqual(keptByHold(r.run.planned!).map((k) => [k.hold, k.items]), [['staleOutput dry-run', 1]]);
});

test('the pass keeps everything when the setting, the disk or a last look says so', async (t) => {
  const all = ['a1', 'a2', 'b1'];
  assert.deepEqual((await pass(t, { facts: { mode: 'off' } })).left, all);
  assert.deepEqual((await pass(t, { facts: { mode: 'warn' } })).left, all);
  assert.deepEqual((await pass(t, { facts: { low: false } })).left, all);
  assert.deepEqual((await pass(t, { dryRun: true })).left, all);
  const busy = await pass(t, { busy: (i) => (i.rule === 'old-tool-copy' ? 'taken since' : undefined) });
  assert.deepEqual(busy.left, ['a2', 'b1']);
  assert.match(busy.run.failed[0]!.why, /taken since/);
  assert.deepEqual((await pass(t, { mode: 'off' })).left, ['b1'], 'staleOutput off: the same');
});

test('a rebuildable folder with a held item inside stays whole', async (t) => {
  const r = await pass(t, { items: (root) => [it('ffu-runner-target', path.join(root, 'a1')), it('closed-session-temp', path.join(root, 'a1', 'f'))] });
  assert.deepEqual(r.left, ['a1', 'a2', 'b1']);
  assert.deepEqual(r.run.removed, []);
});

test('the setting: on when unset, warn for a mistyped value, per machine', () => {
  assert.deepEqual([undefined, 'on', 'off', 'warn', 'dry-run', 1].map(rebuildableCachesMode), ['on', 'on', 'off', 'warn', 'warn', 'warn']);
  const of = (v: unknown, id = 'm3') => machineCleanupSettings({ machines: { cleanup: { rebuildableCaches: v } } } as unknown as Config, id).rebuildableCaches;
  assert.deepEqual([of(undefined), of('off'), of({ m3: 'off' }), of({ m3: 'off' }, 'beast'), of({ '*': 'warn', m3: 'on' })], ['on', 'off', 'off', 'on', 'on']);
  assert.throws(() => normalizeSetting('machines.cleanup.rebuildableCaches', 'maybe'), /"on"/);
});

const SUMMARY: CleanupSummary = {
  at: '2026-12-28T02:09:00.000Z', trigger: 'low-space', removed: 3, freedBytes: 10.1 * 1024 ** 3, freeBytes: 26 * 1024 ** 3, softFreeGB: 40, belowSoft: true,
  planned: [{ path: '/home/x/secret-project', bytes: 5, rule: 'r', why: 'w' }], plannedBytes: 5,
  keptBy: [{ hold: 'staleOutput dry-run', items: 4, bytes: 12 * 1024 ** 3 }, { hold: 'playerCacheMode warn', items: 2, bytes: 3 * 1024 ** 3 }],
};

test('the clean-up line names each hold and its GB, with or without the list of paths', () => {
  const want = /Kept by a setting: staleOutput dry-run, 12\.0 GB in 4 item\(s\); playerCacheMode warn, 3\.0 GB in 2 item\(s\)\./;
  assert.match(describeCleanup(SUMMARY), want);
  const { planned: _p, plannedBytes: _b, ...rest } = SUMMARY;
  assert.match(describeCleanup(rest), want);
});

test("a project's page gets the main daemon's last pass and switches from the census, without a path", () => {
  const facts = mainDaemonFacts({ id: 'lothdesktop', platform: 'win32', lastCleanup: SUMMARY, info: { baseline: { flags: { deadSlotCacheMode: '"on"', playerCacheMode: '"warn"', repoPath: '"x"' } } } });
  assert.equal(facts.cleanup?.by, 'main-daemon');
  assert.ok(!JSON.stringify(facts).includes('secret-project'));
  assert.deepEqual(Object.keys(facts.modes).sort(), ['deadSlotCacheMode', 'playerCacheMode']);
  const body = { machines: [{ id: 'lothdesktop', name: 'LothDesktop', online: true, main: facts, projects: [] }], names: {}, grants: {} };
  const c = checkCensus(JSON.parse(JSON.stringify(body)));
  assert.ok(typeof c !== 'string');
  assert.deepEqual(c.machines[0]!.main, facts, 'what the hub sends passes the check as it is');
  const cell = new CellCensusStore('final-factory', new Occupancy());
  cell.put(c, 10_000);
  assert.deepEqual(cell.mainOf('lothdesktop', 10_000), facts);
  assert.equal(cell.mainOf('beast', 10_000), undefined);
  assert.equal(cell.mainOf('lothdesktop', 10_000 + 3_600_000), undefined, 'old news is not shown as now');
  const lines = mainDaemonLines(facts, describeCleanup);
  assert.match(lines.cleanup, /by the computer's main daemon.*2026-12-28.*staleOutput dry-run, 12\.0 GB/);
  assert.match(lines.modes, /in force here: .*deadSlotCacheMode on.*playerCacheMode warn.*off by design/);
  assert.match(mainDaemonLines(undefined, describeCleanup).cleanup, /not known now/);
  const bad = checkCensus({ machines: [{ id: 'm3', main: { cleanup: { at: 'x', trigger: 'y' }, modes: { deadSlotCacheMode: 1, evil: 'z' } }, projects: [] }] });
  assert.ok(typeof bad !== 'string');
  assert.deepEqual(bad.machines[0]!.main, { modes: {} });
});

test("the main daemon's switches are the ones a project daemon has off, and leave its baseline", () => {
  assert.deepEqual([...PARENT_RUN_KEYS].sort(), FEATURE_KEYS.filter((k) => k in MACHINE_WIDE_OFF).sort());
  assert.deepEqual(withoutParentRun({ flags: { deadSlotCacheMode: '"off"', other: '1' } }).flags, { other: '1' });
});
