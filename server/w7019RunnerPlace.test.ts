import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerOwnership } from '../machine/runnerOwner.ts';
import { RunnerPlace, isFfuRunner, placeTarget, placedInside, readRegistration, runnersHome, type PlacedRunner, type RunnerPlaceDeps, type RunnerRegistration } from '../machine/runnerPlace.ts';

/**
 * w7019: BEAST on 2026-11-29 (the ops worker's listing, 16:19Z): the scheduled task \ffu-runner runs a runner from
 * C:\Users\rydin\ffu-runner, outside F:\ffw, beside ffu-beast-2 in F:\ffw\ffu-runners. Stage 1 says it and changes nothing.
 */

const FFU: RunnerRegistration = { agentName: 'ffu-beast', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory' };
const FFU2: RunnerRegistration = { agentName: 'ffu-beast-2', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory' };
const GAME: RunnerRegistration = { agentName: 'finalfactory-mode2-windows', poolName: 'Default', gitHubUrl: 'https://github.com/Final-Factory/FinalFactory' };

function make(runners: PlacedRunner[], regs: Record<string, RunnerRegistration | undefined>, over: Partial<RunnerPlaceDeps> = {}) {
  const lines: string[] = [];
  const place = new RunnerPlace({
    platform: 'win32',
    workerRoot: 'F:\\ffw',
    runners: async () => runners,
    owns: () => true,
    registration: (root) => regs[root],
    exists: () => false,
    log: (l) => lines.push(l),
    ...over,
  });
  return { place, lines };
}

test('an ffu runner is the org group ffu-machines or the ffu repository; the game repo is not', () => {
  assert.equal(isFfuRunner(FFU), true);
  assert.equal(isFfuRunner({ gitHubUrl: 'https://github.com/Final-Factory/ffu' }), true);
  assert.equal(isFfuRunner(GAME), false);
  assert.equal(isFfuRunner(undefined), false);
});

test('inside is exactly <root>/ffu-runners/<one folder>, case blind on Windows only', () => {
  assert.equal(placedInside('F:\\ffw\\ffu-runners\\ffu-beast-2', 'F:\\ffw', 'win32'), true);
  assert.equal(placedInside('f:\\FFW\\ffu-runners\\ffu-beast-2\\', 'F:\\ffw', 'win32'), true);
  assert.equal(placedInside('C:\\Users\\rydin\\ffu-runner', 'F:\\ffw', 'win32'), false);
  assert.equal(placedInside('F:\\ffw\\ffu-runner', 'F:\\ffw', 'win32'), false, 'inside ffw but not in ffu-runners');
  assert.equal(placedInside('F:\\ffw\\ffu-runners', 'F:\\ffw', 'win32'), false);
  assert.equal(placedInside('F:\\ffw\\ffu-runners\\a\\b', 'F:\\ffw', 'win32'), false);
  assert.equal(placedInside('/home/ben-ryding/ffw/ffu-runners/ffu-biscuit-2', '/home/ben-ryding/ffw', 'linux'), true);
  assert.equal(placedInside('/home/ben-ryding/ffu-runner', '/home/ben-ryding/ffw', 'linux'), false);
  assert.equal(placedInside('/Users/m3/FFW/ffu-runners/x', '/Users/m3/ffw', 'darwin'), false);
  assert.equal(runnersHome('F:\\ffw\\', 'win32'), 'F:\\ffw\\ffu-runners');
});

test('the target is named for the registration, else the folder; a shared folder name gives none', () => {
  assert.equal(placeTarget({ name: 'ffu-runner', root: 'C:\\Users\\rydin\\ffu-runner' }, FFU, 'F:\\ffw', 'win32'), 'F:\\ffw\\ffu-runners\\ffu-beast');
  assert.equal(placeTarget({ name: 'ffu-runner', root: '/home/b/ffu-runner' }, undefined, '/home/b/ffw', 'linux'), '/home/b/ffw/ffu-runners/ffu-runner');
  assert.equal(placeTarget({ name: 'x', root: '/home/b/cargo' }, { agentName: 'cargo' }, '/home/b/ffw', 'linux'), undefined);
  assert.equal(placeTarget({ name: 'x', root: '/home/b/r' }, { agentName: '../evil' }, '/home/b/ffw', 'linux'), undefined);
});

test("BEAST: the C: runner is said once as a runner units line, ffu-beast-2 and the game's runner are not", async () => {
  const c = 'C:\\Users\\rydin\\ffu-runner';
  const f = 'F:\\ffw\\ffu-runners\\ffu-beast-2';
  const g = 'C:\\actions-runner';
  const { place, lines } = make(
    [
      { name: 'ffu-runner', root: c },
      { name: 'ffu-beast-2', root: f },
      { name: 'actions-runner', root: g },
    ],
    { [c]: FFU, [f]: FFU2, [g]: GAME },
  );
  await place.tick();
  await place.tick();
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^runner units: ffu-runner \(C:\\Users\\rydin\\ffu-runner, registered as ffu-beast\) is installed outside F:\\ffw\\ffu-runners: left where it is and running \(warn only\); a re-place would re-make it in F:\\ffw\\ffu-runners\\ffu-beast while it is idle \(w7019\)$/);
  assert.deepEqual(place.outside(), [{ name: 'ffu-runner', root: c, agentName: 'ffu-beast', target: 'F:\\ffw\\ffu-runners\\ffu-beast' }]);
});

test('another instance\'s runner, an unreadable registration and no worker root are left out', async () => {
  const c = 'C:\\Users\\rydin\\ffu-runner';
  const a = make([{ name: 'ffu-runner', root: c }], { [c]: FFU }, { owns: () => false });
  await a.place.tick();
  assert.deepEqual(a.lines, []);
  const b = make([{ name: 'ffu-runner', root: c }], {});
  await b.place.tick();
  assert.deepEqual(b.lines, []);
  const n = make([{ name: 'ffu-runner', root: c }], { [c]: FFU }, { workerRoot: undefined });
  await n.place.tick();
  assert.deepEqual(n.lines, []);
});

test('a taken target is said, the runner count is not, and each different failing look is said once', async () => {
  const roots = ['C:\\a', 'F:\\ffw\\ffu-runners\\b', 'F:\\ffw\\ffu-runners\\c'];
  const regs = Object.fromEntries(roots.map((r, i) => [r, { ...FFU, agentName: ['ffu-beast-2', 'b', 'c'][i] }]));
  const { place, lines } = make(roots.map((root) => ({ name: path.basename(root), root })), regs, { exists: (p) => p === 'F:\\ffw\\ffu-runners\\ffu-beast-2' });
  await place.tick();
  assert.match(lines[0], /already exists: a re-place would need another name/);
  assert.equal(lines.length, 1, lines.join('\n'));
  let why = 'census failed';
  const bad = make([], {}, { runners: async () => Promise.reject(new Error(why)) });
  await bad.place.tick();
  await bad.place.tick();
  why = 'listing timed out';
  await bad.place.tick();
  assert.deepEqual(bad.lines, ['runner units: runner placement could not look: census failed (w7019)', 'runner units: runner placement could not look: listing timed out (w7019)']);
});

test('the registration is read from .runner with its byte order mark', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7019-'));
  try {
    fs.writeFileSync(path.join(dir, '.runner'), `\uFEFF${JSON.stringify({ agentId: 1, agentName: 'ffu-lothdesktop-1', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory', workFolder: '_work' }, null, 2)}`);
    assert.deepEqual(readRegistration(dir), { agentName: 'ffu-lothdesktop-1', poolName: 'ffu-machines', gitHubUrl: 'https://github.com/Final-Factory' });
    assert.equal(readRegistration(path.join(dir, 'none')), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('owns answers by the rule alone, under runnerOwnership warn too, and asks nothing of a game runner', async () => {
  for (const enforce of [true, false]) {
    const o = new RunnerOwnership({ workerRoot: 'F:\\ffw', platform: 'win32', hookRoot: () => 'F:\\ffw\\light-tree' }, () => {}, { enforce });
    assert.equal(o.owns('C:\\Users\\rydin\\ffu-runner', 'runner env'), false, `enforce ${enforce}`);
    assert.equal(o.owns('F:\\ffw\\ffu-runners\\ffu-beast-2', 'runner env'), true);
    assert.equal(o.mine('C:\\Users\\rydin\\ffu-runner', 'runner env'), !enforce);
  }
  const asked: string[] = [];
  const { place, lines } = make([{ name: 'game', root: 'C:\\game-runner' }], { 'C:\\game-runner': { poolName: 'Default', gitHubUrl: 'https://github.com/Final-Factory/FinalFactory' } }, { owns: (r) => (asked.push(r), true) });
  await place.tick();
  assert.deepEqual([asked, lines], [[], []]);
});
