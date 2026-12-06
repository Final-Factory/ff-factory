import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST_LOAD, hostLoadCommand, startHostLoadSampler } from '../machine/hostLoad.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MacUnity, type Proc, type UnityDeps } from '../machine/unity.ts';

// w8716: the daemon starts the game repo's host-load sampler beside every sandbox editor it launches, so a start's
// record holds the machine's load from the editor's first seconds (the game's own editor hook loads only after the
// script compile whenever the editor assembly is rebuilt).

const REPO = '/Users/u/games/MyGame';
const BIN = '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/MacOS/Unity';

function fake(over: Partial<UnityDeps> = {}) {
  const world = { now: Date.parse('2026-12-06T16:00:00Z'), procs: [] as Proc[], logs: [] as string[], sampled: [] as Array<[string, number, number]> };
  const deps: UnityDeps = {
    procs: async () => [...world.procs],
    kill: () => undefined,
    launch: (bin, args) => {
      world.procs.push({ pid: 5010, ppid: 1, cmd: `${bin} ${args.join(' ')}` });
      return 5010;
    },
    exists: () => false,
    remove: () => undefined,
    sleep: async (ms) => void (world.now += ms),
    now: () => world.now,
    log: (l) => void world.logs.push(l),
    sampleLoad: (project, pid, t) => {
      world.sampled.push([project, pid, t]);
      return 'host load sampled';
    },
    ...over,
  };
  return { world, u: new MacUnity(REPO, deps, () => BIN) };
}

test('w8716: the sampler\'s command is the game repo\'s, named by the editor\'s pid, on each platform', () => {
  const win = hostLoadCommand('V:\\ffw\\sandboxes\\slot3', 4242, 1.04, 'win32', () => true)!;
  assert.equal(win.bin, 'python');
  assert.deepEqual(win.args, [
    'V:\\ffw\\sandboxes\\slot3\\scripts\\host_load.py', '--watch', '--interval', '5', '--max-seconds', '1800',
    '--out', 'V:\\ffw\\sandboxes\\slot3\\Logs\\host-load-4242.jsonl', '--parent-pid', '4242', '--editor-t', '1.0',
  ]);
  for (const platform of ['darwin', 'linux'] as const) {
    const c = hostLoadCommand(REPO, 77, 0, platform, () => true)!;
    assert.equal(c.bin, 'python3');
    assert.equal(c.args[0], `${REPO}/scripts/host_load.py`);
    assert.equal(c.out, `${REPO}/Logs/host-load-77.jsonl`);
    assert.equal(c.args.at(-1), '0.0');
  }
  assert.deepEqual([HOST_LOAD.INTERVAL_S, HOST_LOAD.MAX_S], [5, 1800]);
});

test('w8716: a project without the script, or no real pid, gets no sampler', async () => {
  const seen: string[] = [];
  assert.equal(hostLoadCommand(REPO, 77, 0, 'linux', (p) => (seen.push(p), false)), undefined);
  assert.deepEqual(seen, [`${REPO}/scripts/host_load.py`]);
  assert.equal(hostLoadCommand(REPO, 0, 0, 'linux', () => true), undefined);
  assert.equal(hostLoadCommand(REPO, Number.NaN, 0, 'linux', () => true), undefined);
  assert.equal(hostLoadCommand(REPO, 77, Number.NaN, 'linux', () => true)!.args.at(-1), '0.0');
  assert.equal(await startHostLoadSampler('/no/such/project/w8716', 77, 0, 'linux'), undefined, 'nothing is spawned, nothing thrown');
});

test('w8716: beside a fenced editor the sampler starts through that fence, never as the daemon', async () => {
  const fence = { kind: 'seatbelt', profile: '(version 1)', env: {} } as never;
  const fenced: Array<[unknown, string, string[]]> = [];
  const handed: boolean[] = [];
  const world = { now: 0, procs: [] as Proc[] };
  const deps: UnityDeps = {
    procs: async () => [...world.procs],
    kill: () => undefined,
    launch: () => assert.fail('a fenced editor is not started unfenced'),
    launchFenced: async (f, bin, args) => {
      fenced.push([f, bin, args]);
      if (bin === BIN) world.procs.push({ pid: 5010, ppid: 1, cmd: `${bin} ${args.join(' ')}` });
      return 5010;
    },
    exists: () => false,
    remove: () => undefined,
    sleep: async (ms) => void (world.now += ms),
    now: () => world.now,
    log: () => undefined,
    sampleLoad: async (_project, _pid, _t, viaFence) => {
      handed.push(!!viaFence);
      await viaFence?.('python3', ['host_load.py']);
      return 'host load sampled';
    },
  };
  await new MacUnity(REPO, deps, () => BIN, 'darwin', {}, { fence: () => fence }).start();
  assert.deepEqual(handed, [true], 'a fenced editor hands its fence to the sampler');
  assert.deepEqual(fenced.at(-1), [fence, 'python3', ['host_load.py']], 'the same fence the editor started in');

  const plain = fake({ sampleLoad: (_p, _i, _t, viaFence) => (handed.push(!!viaFence), undefined) });
  await plain.u.start();
  assert.equal(handed.at(-1), false, 'an editor that started unfenced hands no fence');

  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'w8716-'));
  fs.mkdirSync(path.join(project, 'scripts'));
  fs.writeFileSync(path.join(project, 'scripts', 'host_load.py'), '');
  const through: Array<[string, string[]]> = [];
  const note = await startHostLoadSampler(project, 77, 0, process.platform === 'win32' ? 'win32' : 'linux', async (bin, args) => through.push([bin, args]));
  assert.equal(through.length, 1, 'the real starter spawns nothing itself when a fence is handed in');
  assert.match(note!, /inside the editor's fence/);
  const failed = await startHostLoadSampler(project, 77, 0, process.platform === 'win32' ? 'win32' : 'linux', async () => Promise.reject(new Error('no launcher')));
  assert.match(failed!, /host load not sampled: no launcher/, 'a fence that refuses is a log line, and nothing runs outside it');
});

test('w8716: start samples the load beside the editor it launched, once the editor is seen', async () => {
  const { world, u } = fake();
  assert.match(await u.start(), /Started .*\(pid 5010\)/);
  assert.deepEqual(world.sampled, [[REPO, 5010, 1]], 'the editor\'s own pid, a second after its launch');
  assert.deepEqual(world.logs.filter((l) => /host load/.test(l)), [`${REPO}: host load sampled`]);
});

test('w8716: an editor that never shows, or one already running, starts no sampler', async () => {
  const gone = fake({ launch: () => 5010 });
  await gone.u.start();
  assert.deepEqual(gone.world.sampled, []);
  const { world, u } = fake();
  await u.start();
  await u.start();
  assert.equal(world.sampled.length, 1, 'the second start found the editor running and launched nothing');
});

test('w8716: a sampler that cannot start never fails the editor\'s start', async () => {
  const { u } = fake({
    sampleLoad: () => {
      throw new Error('no python');
    },
  });
  assert.match(await u.start(), /Started .*\(pid 5010\)/);
  const none = fake({ sampleLoad: undefined });
  assert.match(await none.u.start(), /Started .*\(pid 5010\)/);
});
