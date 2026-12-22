import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers, runnerFirstModeLine, runnerFirstSettings, type ProcLite } from './installLeftovers.ts';

/**
 * w6547: the low first step takes an idle FFU runner's settled job folders by default ('on'), after #1506's warn period listed
 * only idle runners' folders on LothDesktop (2026-11-29). daemon.json `runnerFirstMode` switches it back to warn or off with no
 * code change: machine/daemon.ts plans the first step with runnerFirstSettings(cfg).
 */

const HOUR = 3_600_000;
const NOW = Date.now();

function install(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6547-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

const listener = (root: string, pid: number): ProcLite => ({ pid, ppid: 1, cmd: `"${path.join(root, 'ffu-runners', 'r1', 'bin', 'Runner.Listener.exe')}" run` });
const idleLog = (at: number) => `[${new Date(at).toISOString().slice(0, 19).replace('T', ' ')}Z INFO JobDispatcher] WRITE LINE: x: Listening for Jobs\n`;
const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');

function ageAll(dir: string, ageH: number) {
  const at = (NOW - ageH * HOUR) / 1000;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) ageAll(path.join(dir, e.name), ageH);
    else fs.utimesSync(path.join(dir, e.name), at, at);
  }
  fs.utimesSync(dir, at, at);
}

/** Idle runner r1 with a job folder `_work/ffu` last written two hours ago. */
function world(root: string) {
  const job = path.join(root, 'ffu-runners', 'r1', '_work', 'ffu', 'target');
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(path.join(job, 'big.rlib'), 'x'.repeat(4096));
  fs.mkdirSync(path.join(root, 'ffu-runners', 'r1', 'bin'), { recursive: true });
  ageAll(path.join(root, 'ffu-runners', 'r1', '_work', 'ffu'), 2);
}

/** The low first step as the daemon plans it, with this daemon.json. */
async function firstStep(root: string, daemonJson: { runnerFirstMode?: unknown }) {
  const p = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: { keep: [path.join(root, 'sandboxes'), path.join(root, 'repo')], inUse: [], home: path.join(root, 'home') },
    procs: [listener(root, 100)],
    settings: runnerFirstSettings(daemonJson),
    now: NOW,
    localWork: async () => false,
    low: true,
    // w8507: the whole job folder goes in a low pass only below the critical line.
    critical: true,
    heldMinBytes: 0,
    alive: () => true,
    runnerLog: () => idleLog(NOW - HOUR),
    scope: 'ffu-slots',
  });
  return {
    taken: p.items.filter((i) => i.rule === 'ffu-runner-work').map((i) => rel(root, i.path)),
    listed: (p.listed ?? []).filter((l) => l.why.startsWith('warn-only (runnerFirstMode warn, w6524)')).map((l) => rel(root, l.path)),
  };
}

test('w6547: the default is on: with no daemon.json key the low first step takes an idle runner\'s settled job folder', async (t) => {
  const root = install(t);
  world(root);
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.runnerFirstMode, 'on');
  assert.deepEqual(await firstStep(root, {}), { taken: ['ffu-runners/r1/_work/ffu'], listed: [] });
});

test('w6547: daemon.json runnerFirstMode "warn" switches back to listing, "off" to nothing, with no code change', async (t) => {
  const root = install(t);
  world(root);
  assert.deepEqual(await firstStep(root, { runnerFirstMode: 'warn' }), { taken: [], listed: ['ffu-runners/r1/_work/ffu'] });
  assert.deepEqual(await firstStep(root, { runnerFirstMode: 'off' }), { taken: [], listed: [] });
  assert.deepEqual(await firstStep(root, { runnerFirstMode: 'on' }), { taken: ['ffu-runners/r1/_work/ffu'], listed: [] });
});

test('w6547: a daemon.json value that is not on, warn or off is ignored (the default runs) and the start line says so', () => {
  assert.equal(runnerFirstSettings({ runnerFirstMode: 'enforce' }).runnerFirstMode, 'on');
  assert.equal(runnerFirstSettings({ runnerFirstMode: 3 }).runnerFirstMode, 'on');
  assert.equal(runnerFirstModeLine({}), 'runner job folders in the low first step: on (the default) (w6547)');
  assert.equal(runnerFirstModeLine({ runnerFirstMode: 'warn' }), 'runner job folders in the low first step: warn (daemon.json runnerFirstMode) (w6547)');
  assert.match(runnerFirstModeLine({ runnerFirstMode: 'enforce' }), /: on \(daemon\.json runnerFirstMode "enforce" is not "on", "warn" or "off"\)/);
});
