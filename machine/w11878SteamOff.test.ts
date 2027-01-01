import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from '../server/testTmp.ts';
import { NO_STEAM_ARG, commandWithSteamOff, steamAskIn, withSteamOff } from './steamOff.ts';
import { MacUnity, type UnityDeps } from './unity.ts';
import type { Proc } from './unity.ts';
import { workerRuleText } from '../server/workerRules.ts';

test('w11878: the argument goes on once and first, whatever the caller gave', () => {
  assert.deepEqual(withSteamOff([]), ['-ffNoSteam']);
  assert.deepEqual(withSteamOff(['-batchmode', '-FFNOSTEAM', '-logFile']), ['-ffNoSteam', '-batchmode', '-logFile'], 'a -logFile with no value cannot swallow it');
});

const EDITORS = {
  win32: 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.1f1\\Editor\\Unity.exe',
  darwin: '/Applications/Unity/Hub/Editor/6000.3.1f1/Unity.app/Contents/MacOS/Unity',
  linux: '/home/u/Unity/Hub/Editor/6000.3.1f1/Editor/Unity',
} as const;

for (const [platform, bin] of Object.entries(EDITORS) as [keyof typeof EDITORS, string][]) {
  test(`w11878: a sandbox editor starts with it on ${platform}, with and without a log file`, async () => {
    for (const logFile of [undefined, '/w/editor.log']) {
      const procs: Proc[] = [];
      const started: string[][] = [];
      let now = 0;
      const deps: UnityDeps = {
        procs: async () => [...procs],
        kill: () => undefined,
        launch: (b, args) => {
          started.push([b, ...args]);
          procs.push({ pid: 7000, ppid: 1, name: platform === 'win32' ? 'Unity.exe' : undefined, cmd: [platform === 'win32' ? `"${b}"` : b, ...args].join(' ') } as Proc);
          return 7000;
        },
        exists: () => false,
        remove: () => undefined,
        sleep: async (ms) => void (now += ms),
        now: () => now,
      };
      const u = new MacUnity('/w/slot1', deps, () => bin, platform, {}, { logFile });
      await u.start();
      assert.deepEqual(started, [[bin, '-ffNoSteam', '-projectPath', '/w/slot1', ...(logFile ? ['-logFile', logFile] : [])]]);
    }
  });

  test(`w11878: unity-slot run puts it after the ${platform} editor's binary, also behind a wrapper`, () => {
    assert.deepEqual(commandWithSteamOff([bin, '-batchmode', '-quit']), [bin, '-ffNoSteam', '-batchmode', '-quit']);
    assert.deepEqual(commandWithSteamOff(['timeout', '-s', 'TERM', '600', bin, '-batchmode']), ['timeout', '-s', 'TERM', '600', bin, '-ffNoSteam', '-batchmode']);
  });
}

test('w11878: unity-slot run covers the FF1 player too, and leaves every other command alone', () => {
  for (const exe of ['V:\\p\\finalfactory.exe', '/p/finalfactory.app/Contents/MacOS/finalfactory', '/p/finalfactory.x86_64']) assert.equal(commandWithSteamOff([exe, '-x'])[1], NO_STEAM_ARG);
  for (const rest of [[], ['cargo', 'test'], ['bash', 'build_player.sh', EDITORS.linux], ['node', '-e', '1'], ['env', 'A=1', 'cargo', 'build']]) assert.deepEqual(commandWithSteamOff(rest), rest);
});

test('w11878: unity-slot run really starts the binary with it (a real process)', { timeout: 60_000 }, (t) => {
  // Node under the editor's name: it refuses the argument by name before anything else, which shows it was passed first.
  const dir = tmpDir('w11878-', t);
  const bin = path.join(dir, process.platform === 'win32' ? 'Unity.exe' : 'Unity');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, bin);
  else fs.symlinkSync(process.execPath, bin);
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FF_'))), FF_BENCH_TICKETS: 'off', TMPDIR: dir };
  const cli = [path.join(import.meta.dirname, 'unitySlots.ts'), 'run', '--count', '0', '--dir', dir, '--label', 'w11878', '--', bin, '-e', '1'];
  const r = spawnSync(process.execPath, cli, { env, encoding: 'utf8', timeout: 50_000 });
  assert.match(r.stdout + r.stderr, /bad option: -ffNoSteam/);
});

test('w11878: what asks for Steam is named; what does not is let through', () => {
  for (const args of [
    ['-x', '-ffAutomationSteam', 'true'],
    ['-FFautomationsteam', ' On '],
    ['-ffAutomationSteamLobby', '109775'],
    ['-ffAutomationSteamLobbyTag', 'ffn-0123456789abcdef'],
    ['+connect_lobby', '109775'],
    ['steam://rungameid/1383150'],
    ['-applaunch', '1383150'],
  ])
    assert.ok(steamAskIn(args), args.join(' '));
  for (const args of [[], ['-ffNoSteam'], ['-ffAutomationSteam', 'false'], ['-ffAutomationSteam'], ['-ffAutomationRelay', 'true'], ['-ffAutomationSave', 'steam']])
    assert.equal(steamAskIn(args), undefined, args.join(' '));
});

test('w11878: no player launch starts the Steam client, a timed player gets the argument, and read_rules saves says why', () => {
  const src = (f: string) => fs.readFileSync(path.join(import.meta.dirname, f), 'utf8');
  assert.doesNotMatch(src('daemon.ts'), /\.beforePlayer\(/);
  assert.match(src('daemon.ts'), /\.manual\(/, "a person's steam_start stays");
  assert.match(src('timedRunner.ts'), /const args = withSteamOff\(legArgs\(/);
  assert.match(workerRuleText('saves'), /does not keep a game outside Steam Auto-Cloud/);
  assert.match(workerRuleText('saves'), /-ffNoSteam/);
});
