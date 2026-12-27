// w11617: a computer's no-players hold (Machine.noPlayers; m3's by default, NO_PLAYERS) also refuses a worker that starts a
// player by hand. Until then it only kept placement away: w11545's worker 04aee803 found a launch on m3 went through, and that
// noGpuWork, which refuses one, let `open -a FinalFactory.app` through and kept the Unity editor off the computer.
// The two daemons of one computer: machine/sharedLimits.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxGuard } from './guard.ts';
import { checkWorkBarsLaunch } from './workBarsGuard.ts';
import { readWorkBars, writeBenchPriorities } from '../machine/benchLock.ts';
import type { ShellBars } from '../shared/workSettings.ts';
import { ALLOWED_UNDER_NO_PLAYERS, OPENED_PLAYERS, STARTED_PLAYERS, readScript } from './noPlayersTestKit.ts';
import { setupOnMachine } from './orchestratorsTestKit.ts';
import { tmpDir } from './testTmp.ts';

const judged = (cmd: string, bars: ShellBars) => checkWorkBarsLaunch(cmd, { cwd: '/w', platform: 'darwin', readFile: readScript, workBars: () => bars });

for (const cmd of [...STARTED_PLAYERS, ...OPENED_PLAYERS]) {
  test(`w11617: noPlayers and noGpuWork each refuse: ${cmd}`, () => {
    const no = judged(cmd, { noPlayers: "Ben's hold" }) ?? 'allowed';
    assert.match(no, /^Refused \(w11617\): this machine has the noPlayers hold ON \(Ben's hold\)/);
    assert.match(no, /What still works here: the Unity editor .*`cargo build` and `cargo test`, headless FFU .*stopping a player/);
    assert.match(judged(cmd, { noGpuWork: 'its GPU' }) ?? 'allowed', /^Refused \(w9771\): this machine has noGpuWork ON \(its GPU\)/);
    assert.equal(judged(cmd, {}), undefined, 'no hold, no refusal');
  });
}

for (const cmd of ALLOWED_UNDER_NO_PLAYERS) test(`w11617: noPlayers allows: ${cmd}`, () => assert.equal(judged(cmd, { noPlayers: "Ben's hold" }), undefined));

test('w11617: what noGpuWork refused beside players, it still refuses', () => {
  for (const cmd of ['ffmpeg -f avfoundation -i 1 out.mp4', 'bash scripts/launch-editor.sh /w/FinalFactory']) assert.match(judged(cmd, { noGpuWork: 'its GPU' }) ?? 'allowed', /noGpuWork ON/);
});

test('w11617: a command too long to read is refused under noPlayers, as under noGpuWork', () => {
  const long = 'true;'.repeat(21_000);
  assert.match(judged(long, { noPlayers: "Ben's hold" }) ?? 'allowed', /the noPlayers hold ON, and this command is too long to check/);
});

test("w11617: the hold reaches a worker's guard through priorities.json", async (t) => {
  const root = tmpDir('w11617-', t);
  writeBenchPriorities(root, {}, new Date(), true, undefined, undefined, undefined, undefined, { noPlayers: "Ben's hold" });
  assert.deepEqual(readWorkBars(root), { noPlayers: "Ben's hold" });
  const guard = sandboxGuard({ sandboxId: 'agent1', sandboxPath: root, protectedPaths: [], workerRoot: root, session: 's1', workBars: () => readWorkBars(root) } as unknown as Parameters<typeof sandboxGuard>[0]);
  const run = async (command: string) =>
    ((await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root } as never, 'tu-1', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecisionReason?: string } })
      .hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(await run('open -a FinalFactory'), /noPlayers hold ON/);
  assert.doesNotMatch(await run('cargo test'), /noPlayers/);
});

test('w11617: the portal sends the hold: m3 by default, another computer once it is set, and none once it is cleared', async (t) => {
  const { machines, store } = await setupOnMachine(t);
  assert.match(machines.benchPrioritiesMsg('m3', {}).workBars?.noPlayers ?? '', /Ben's hold \(w3740/);
  assert.equal(machines.benchPrioritiesMsg('pc', {}).workBars, undefined);
  const pc = store.machines.get('pc')!;
  pc.noPlayers = 'it crashed';
  assert.deepEqual(machines.benchPrioritiesMsg('pc', {}).workBars, { noPlayers: 'it crashed' });
  pc.noPlayers = '';
  assert.equal(machines.benchPrioritiesMsg('pc', {}).workBars, undefined);
});
