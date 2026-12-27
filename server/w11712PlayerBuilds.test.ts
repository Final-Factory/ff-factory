/**
 * w11712: a file somebody saved in a game player build stays, whatever the build's folder is called, under every rule that takes such a
 * build; a build with only what Unity and the game's build steps write in it goes. The loss cases are from w11710's review of w11706.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCleanup } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { savedInBuildFolder } from './savedInBuild.ts';
import { A, MIN, age, g, place, repo, there, type P } from './test/closedTemp.fixtures.ts';

const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const BURST = 'finalfactory_BurstDebugInformation_DoNotShip/Data/Plugins/lib_burst_generated.txt';
/** What real builds of the game hold, less most of their data (w11712). */
const BUILDS: Record<string, string[]> = {
  linux: ['UnityPlayer.so', 'UnityPlayer_s.debug', 'finalfactory.x86_64', 'finalfactory_s.debug', 'libdecor-0.so.0', 'libdecor-cairo.so', 'finalfactory_Data/ScriptingAssemblies.json', 'finalfactory_Data/boot.config', BURST],
  windows: ['UnityPlayer.dll', 'UnityCrashHandler64.exe', 'WinPixEventRuntime.dll', 'finalfactory.exe', 'D3D12/D3D12Core.dll', 'MonoBleedingEdge/etc/mono/config', 'finalfactory_Data/ScriptingAssemblies.json', 'AgentKit/CLAUDE.md', 'AgentKit/commands.md', 'AgentKit/.mcp.json', 'AgentKit/.claude/skills/play-the-game/SKILL.md', BURST],
  release: ['UnityPlayer.dll', 'UnityCrashHandler64.exe', 'finalfactory.exe', 'steam_appid.txt', 'finalfactory_Data/level0', 'finalfactory_BackUpThisFolder_ButDontShipItWithYourGame/il2cppOutput/a.json', 'AgentKit/HowToPlay.md', 'Localization/fr.csv', 'Localization/README.md'],
  'mac.app': ['Contents/Info.plist', 'Contents/MacOS/finalfactory', 'Contents/Frameworks/UnityPlayer.dylib', 'Contents/Resources/AgentKit/CLAUDE.md', 'Contents/Resources/Data/ScriptingAssemblies.json'],
};
const build = (b: string, kind = 'linux') => { for (const f of BUILDS[kind]) put(path.join(b, f)); };
const plan = (p: P, h: number, closed = true) => planInstallLeftovers({
  root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: p.i.cleanupGuard(), procs: [], self: [process.pid],
  closed: closed ? p.i.closedSessionDirs() : [], closedLately: closed ? p.i.closedLatelyDirs() : [], finished: p.i.finishedSessionDirs(), now: Date.now() + h * 60 * MIN,
});
const run = async (p: P, pl: Awaited<ReturnType<typeof plan>>) => JSON.stringify((await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow())).removed.map((x) => [x.path, x.rule]));
/** A worker that waits: its request is open. */
const waiting = (p: P) => { p.i.resumable.add(A); p.i.owners = { [A]: 'w1' }; };

for (const kind of Object.keys(BUILDS)) {
  const name = kind.endsWith('.app') ? 'ff.app' : 'player-abc';
  test(`${kind} build: only its own files count as nothing saved, in any folder`, async (t) => {
    const dir = place(t).folder(A);
    for (const at of [name, `build/${name}`, ...(name === 'ff.app' ? [] : ['build', 'target'])]) {
      const d = path.join(dir, at.replace(/\W/g, '_'), at); build(d, kind);
      assert.deepEqual(await savedInBuildFolder(at.startsWith('build/') ? path.dirname(d) : d), [], at);
    }
  });
  test(`${kind} build: idle 30 h, closed worker: it goes`, async (t) => {
    const p = place(t); const dir = p.folder(A); put(path.join(dir, 'why-kept.txt')); build(path.join(dir, name), kind); age(dir); p.pass(60);
    const gone = await run(p, await plan(p, 30)); assert.ok(!there(path.join(dir, name)), gone);
  });
  for (const f of ['notes.md', 'bench.csv', 'results/run1.csv', 'results/localization/fr.csv']) test(`${kind} build with ${f}: idle 30 h, closed worker: it stays`, async (t) => {
    const p = place(t); const dir = p.folder(A); put(path.join(dir, 'why-kept.txt')); const b = path.join(dir, name); build(b, kind); put(path.join(b, f)); age(dir); p.pass(60);
    const pl = await plan(p, 30); assert.ok(!pl.items.some((x) => x.path === b), 'listed'); const gone = await run(p, pl); assert.ok(there(path.join(b, f)), `LOST ${gone}`);
  });
  test(`${kind} build in build/: a note beside it and one in it are both named`, async (t) => {
    const b = path.join(place(t).folder(A), 'build'); build(path.join(b, name), kind); put(path.join(b, 'a.md')); put(path.join(b, name, 'b.md'));
    assert.deepEqual((await savedInBuildFolder(b)).sort(), ['a.md', `${name}/b.md`]);
  });
}
test("a Mac release's own Localization/ beside its .app counts for nothing in builds/, a table elsewhere does", async (t) => {
  const b = path.join(place(t).folder(A), 'builds'); const out = path.join(b, 'mac', 'FinalFactory_1_StandaloneOSX');
  build(path.join(out, 'finalfactory.app'), 'mac.app'); for (const f of ['fr.csv', 'README.md']) put(path.join(out, 'Localization', f));
  assert.deepEqual(await savedInBuildFolder(b), []);
  put(path.join(out, 'bench.csv')); put(path.join(out, 'Localization', 'notes.md')); put(path.join(b, 'Localization', 'de.csv'));
  assert.deepEqual((await savedInBuildFolder(b)).sort(), ['Localization/de.csv', 'mac/FinalFactory_1_StandaloneOSX/Localization/notes.md', 'mac/FinalFactory_1_StandaloneOSX/bench.csv']);
});
for (const name of ['player', 'build']) for (const note of [true, false]) test(`the oldest of 3 builds called ${name}, waiting worker, 7 h, note=${note}`, async (t) => {
  const p = place(t); const dir = p.folder(A); waiting(p); const all = ['1', '2', '3'].map((n) => path.join(dir, n, name));
  for (const b of all) { build(b); if (note) put(path.join(b, 'notes.md')); }
  age(dir); const pl = await plan(p, 7); assert.equal(pl.items.filter((x) => x.rule === 'session-old-build').length, note ? 0 : 1, 'the plan asks too');
  const gone = await run(p, pl); assert.equal(all.filter(there).length, note ? 3 : 2, gone);
});
for (const state of ['finished', 'waiting']) for (const what of ['nothing', 'note', 'note after plan', 'clone, commit after plan']) test(`${state} worker, 30 h, build with ${what}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const b = path.join(dir, 'pl'); build(b); put(path.join(dir, 'why.txt'));
  p.i.resumable.add(A); (p.i as unknown as { resumableOwn: Set<string> }).resumableOwn = new Set([A]); if (state === 'waiting') p.i.owners = { [A]: 'w1' };
  let keep = ''; let w = '';
  if (what === 'note') put(keep = path.join(b, 'notes.md'));
  if (what.startsWith('clone')) { fs.mkdirSync(path.join(b, 'x')); w = repo(p, path.join(b, 'x')); }
  age(dir); if (state === 'finished') p.pass(60);
  const pl = await plan(p, 30, false);
  if (what === 'note after plan') { assert.ok(pl.items.some((x) => x.path === b), 'setup: not planned'); put(keep = path.join(b, 'notes.md')); age(dir); }
  if (w) { fs.writeFileSync(path.join(w, 'f'), 'mine'); g(w, 'commit', '-qam', 'mine'); keep = path.join(w, 'f'); age(dir); }
  const gone = await run(p, pl);
  if (keep) assert.ok(there(keep), `LOST ${gone}`); else assert.ok(!there(b), 'a plain build must go');
});
