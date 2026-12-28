/**
 * w11741: a file somebody saved in, or beside, a game player build in a sandbox's Builds/, .nightly-builds/ or cicd/builds/ stays
 * under every rule that takes such a folder, and a build with only its own files goes. Until this, only builds in a worker's temp folder were asked.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanup, type CleanupGuard } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { notesWhy, PLAYER_BUILD_RULES, savedWithPlayers } from './savedInBuild.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from './staleOutput.ts';

const DAY = 86_400_000;
const sha = (c: string) => c.repeat(40);
const put = (f: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); };
const age = (p: string, days: number) => {
  if (fs.statSync(p).isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n), days);
  const t = (Date.now() - days * DAY) / 1000;
  fs.utimesSync(p, t, t);
};

/** The player's own files, and where a file saved in the player lies. */
const PLAYERS: Record<string, { own: string[]; at: string }> = {
  windows: { own: ['UnityPlayer.dll', 'finalfactory.exe', 'finalfactory_Data/ScriptingAssemblies.json', 'AgentKit/CLAUDE.md', 'MonoBleedingEdge/etc/mono/config'], at: '' },
  'windows release': { own: ['UnityPlayer.dll', 'finalfactory.exe', 'steam_appid.txt', 'Localization/en.csv', 'finalfactory_BackUpThisFolder_ButDontShipItWithYourGame/a.json'], at: '' },
  linux: { own: ['UnityPlayer.so', 'finalfactory.x86_64', 'finalfactory_Data/boot.config', 'finalfactory_BurstDebugInformation_DoNotShip/a.txt'], at: '' },
  mac: { own: ['ff.app/Contents/Info.plist', 'ff.app/Contents/Frameworks/UnityPlayer.dylib', 'ff.app/Contents/Resources/AgentKit/CLAUDE.md'], at: 'ff.app/' },
  'mac release': { own: ['ff.app/Contents/Info.plist', 'ff.app/Contents/Frameworks/UnityPlayer.dylib', 'Localization/en.csv'], at: 'ff.app/' },
};
/** What build_player.sh leaves beside a player, and a run's own output. */
const RECORDS = ['build-manifest.json', 'build.log', 'build-1.log', 'prepare.log', 'restored.patch', 'last-used', 'runs/leg1/probe.csv'];

/** Every folder a rule takes, with the rule. */
const PLACES: [string, string][] = [
  ['Builds/w95-perf', 'stale-build'],
  [`Builds/${sha('a')}-win`, 'commit-build'],
  ['Builds/renamed', 'old-unattributed-build'],
  [`.nightly-builds/${sha('b')}`, 'commit-build'],
  ['.nightly-builds/w95', 'stale-build'],
  [`Builds/cache/${sha('c')}-win`, 'build-cache'],
  [`.nightly-builds/cache/${sha('d')}-mac`, 'build-cache'],
  ['Builds/bench-w95', 'bench-build'],
];

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11741-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const sb = path.join(root, 'sandboxes', 'slot1');
  // The two newest of each cache stay whatever they hold.
  for (const c of ['Builds/cache', '.nightly-builds/cache']) for (const k of ['e', 'f']) put(path.join(sb, c, sha(k), 'player', 'x'));
  const guard: CleanupGuard = { keep: [path.join(root, 'sandboxes')], inUse: [], home: path.join(root, 'home') };
  const plan = async () => {
    const stale = await planStaleOutput({
      places: [{ id: 'slot1', path: sb, kind: 'sandbox', editorRunning: false }], nightlyRoots: [path.join(root, 'nightly')], guard,
      ctx: { at: new Date().toISOString(), open: [], closed: ['w95'] }, settings: { ...STALE_OUTPUT_DEFAULTS, nightlyKeep: 0 },
    });
    const left = await planInstallLeftovers({ root, sandboxes: [sb], tempRoots: [], guard, procs: [], self: [process.pid] });
    return { items: [...stale.items, ...left.items], listed: [...stale.listed, ...left.listed] };
  };
  return { root, sb, guard, plan };
}
const build = (dir: string, kind: string, sub: string) => { for (const f of PLAYERS[kind].own) put(path.join(dir, sub, f)); };
/** Old everywhere but in the two newest builds of each cache. */
const settle = (sb: string) => {
  age(sb, 60);
  for (const c of ['Builds/cache', '.nightly-builds/cache']) for (const k of ['e', 'f']) age(path.join(sb, c, sha(k)), 0);
};

for (const kind of Object.keys(PLAYERS)) {
  test(`${kind}: a build with its own files, the build script's and a run's output goes, under each rule`, async (t) => {
    const { root, sb, guard, plan } = sandbox(t);
    const dirs = [...PLACES.map(([p]) => path.join(sb, p)), path.join(root, 'nightly', 'builds', `${sha('9')}-win`)];
    for (const d of dirs) { build(d, kind, 'player'); for (const r of RECORDS) put(path.join(d, r)); }
    settle(sb); age(path.join(root, 'nightly'), 60);
    const pl = await plan();
    for (const [p, rule] of PLACES) assert.equal(pl.items.find((i) => i.path === path.join(sb, p))?.rule, rule, `${p} ${JSON.stringify(pl.listed)}`);
    const run = await runCleanup(pl.items, guard);
    assert.deepEqual(run.failed, []);
    for (const d of dirs) assert.ok(!fs.existsSync(d), d);
  });

  for (const where of ['in the player', 'in a folder in the player', 'beside the player', 'in a folder beside the player']) {
    test(`${kind}: a file saved ${where} stays and is listed, under each rule`, async (t) => {
      const { root, sb, guard, plan } = sandbox(t);
      const saved = { 'in the player': `before/player/${PLAYERS[kind].at}notes.md`, 'in a folder in the player': `before/player/${PLAYERS[kind].at}results/run1.csv`, 'beside the player': 'findings.md', 'in a folder beside the player': 'results/run1.csv' }[where]!;
      const dirs = [...PLACES.map(([p]) => path.join(sb, p)), path.join(root, 'nightly', 'builds', `${sha('9')}-win`)];
      for (const d of dirs) { build(d, kind, 'before/player'); put(path.join(d, saved)); }
      settle(sb); age(path.join(root, 'nightly'), 60);
      const pl = await plan();
      const run = await runCleanup(pl.items, guard);
      for (const d of dirs) {
        assert.ok(fs.existsSync(path.join(d, saved)), `LOST ${d}: ${JSON.stringify(run.removed)}`);
        assert.match(pl.listed.find((l) => l.path === d)?.why ?? '', /files somebody saved in it/, d);
      }
    });
  }
}

test('a build that is the entry itself, renamed or not, and a bundle by its own name', async (t) => {
  const { sb, guard, plan } = sandbox(t);
  const saved = ['Builds/my-build/bench.csv', 'Builds/w95.app/notes.md'];
  build(path.join(sb, 'Builds/my-build'), 'windows', ''); put(path.join(sb, 'Builds/w95.app/Contents/Info.plist'));
  for (const f of saved) put(path.join(sb, f));
  settle(sb);
  const pl = await plan();
  await runCleanup(pl.items, guard);
  for (const f of saved) assert.ok(fs.existsSync(path.join(sb, f)), f);
});

test('a file saved after the plan, and one saved during the delete, keep the build under its name', async (t) => {
  const { sb, guard, plan } = sandbox(t);
  for (const [p] of PLACES) build(path.join(sb, p), 'windows', 'player');
  settle(sb);
  const { items } = await plan();
  assert.equal(items.length, PLACES.length);
  const late = items.map((i) => path.join(i.path, 'player', 'notes.md'));
  put(late[0]);
  const asked = new Map<string, number>();
  const run = await runCleanup(items, guard, async (it) => {
    asked.set(it.path, (asked.get(it.path) ?? 0) + 1);
    // The question before the rename is answered: the file comes just after it.
    if (!it.movedTo && asked.get(it.path) === 2) put(path.join(it.path, 'player', 'notes.md'));
    return undefined;
  });
  assert.deepEqual(run.removed, []);
  for (const f of late) assert.ok(fs.existsSync(f), `LOST ${f}`);
  assert.equal(run.failed.length, items.length, JSON.stringify(run.failed));
});

for (const rule of PLAYER_BUILD_RULES) test(`${rule}: the last look before the delete finds a saved file by itself`, async (t) => {
  const { sb, guard } = sandbox(t);
  const [held, plain] = ['held', 'plain'].map((n) => path.join(sb, 'cicd', 'builds', n));
  for (const d of [held, plain]) build(d, 'linux', 'player');
  put(path.join(held, 'player', 'notes.md'));
  const run = await runCleanup([held, plain].map((p) => ({ path: p, rule, why: 'x', base: sb })), guard);
  assert.deepEqual(run.removed.map((r) => r.path), [plain]);
  assert.ok(fs.existsSync(path.join(held, 'player', 'notes.md')));
});

test('a folder with no player build in it is not held by a run\'s files, and an unreadable one is kept', async (t) => {
  const { sb } = sandbox(t);
  const d = path.join(sb, 'Builds/w95-runs');
  put(path.join(d, 'leg1/probe-client.csv'));
  assert.deepEqual(await savedWithPlayers(d), []);
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const { guard } = sandbox(t);
  fs.chmodSync(path.join(d, 'leg1'), 0);
  const run = await runCleanup([{ path: d, rule: 'stale-build', why: 'x', base: sb }], { ...guard, keep: [] });
  fs.chmodSync(path.join(d, 'leg1'), 0o755);
  assert.match(run.failed[0]?.why ?? '', /could not be told/);
});

test('a leftover temp folder is held by a note, a table or an archive at any depth, and by nothing a tool put there', async (t) => {
  const { sb } = sandbox(t);
  for (const f of ['findings.md', 'runs/leg1/bench.csv', 'win/results.zip', '.env']) {
    const d = path.join(sb, 'tmp', f.replaceAll('/', '-'));
    put(path.join(d, 'run.log'));
    put(path.join(d, f));
    assert.ok((await notesWhy(d))?.includes(f), f);
  }
  const d = path.join(sb, 'tmp', 'tools');
  for (const f of ['node_modules/x/guide.md', 'pkg/README.md', 'win/UnityPlayer.dll', 'win/Localization/de.csv', 'run.log', 'step.sh', 'repo/.git/HEAD', 'repo/notes.md']) put(path.join(d, f));
  assert.equal(await notesWhy(d), undefined);
});
