// w11878: what agents start carries FFU_NO_STEAM=1 and FF_NO_STEAM=1, nothing turns them off, and a person's program has neither.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { buildOptions } from '../server/launch.ts';
import { NO_STEAM_ENV, withNoSteam, withoutNoSteam, noSteamLine } from '../shared/noSteam.ts';
import { putDaemonEnv } from './daemon.ts';
import { FENCED_EDITOR_ENV_ALLOW } from './editorEnv.ts';
import { hostGets } from './hostEnvList.ts';
import { personEnv } from './leftovers.ts';
import { runEnv } from './longRuns.ts';
import { brokerPlayerEnv } from './playersLaunch.ts';
import { sandboxEditorEnv } from './sandboxes.ts';
import { steamEnv } from './steamStart.ts';
import { timedPlayerEnv, timedRunEnv } from './timedRunner.ts';

const PLATFORMS = ['win32', 'darwin', 'linux'] as const;
const OFF = { FF_NO_STEAM: '0', FFU_NO_STEAM: '', ff_no_steam: '0', Ffu_No_Steam: '0' };
const names = (env: Record<string, string | undefined>) => Object.keys(env).filter((k) => /no_steam/i.test(k)).sort();
const carries = (env: Record<string, string | undefined>, what: string) => {
  assert.equal(env.FFU_NO_STEAM, '1', what);
  assert.equal(env.FF_NO_STEAM, '1', what);
  // Another spelling would be the same variable on Windows, where node keeps only one of them.
  assert.deepEqual(names(env), ['FFU_NO_STEAM', 'FF_NO_STEAM'], what);
};

test('withNoSteam replaces any value in any spelling; withoutNoSteam leaves everything else', () => {
  carries(withNoSteam({ PATH: 'p', ...OFF }), 'withNoSteam');
  assert.deepEqual(withoutNoSteam({ PATH: 'p', FF_MUTE: '1', ...OFF }), { PATH: 'p', FF_MUTE: '1' });
});

test("every agent's shell has both, whatever its spec or the daemon's environment says, and a program it starts inherits them", () => {
  const spec = (env: Record<string, string>) => ({ cwd: process.cwd(), guard: { id: 'agent', ownPath: process.cwd(), protectedPaths: [] }, env }) as unknown as Parameters<typeof buildOptions>[0];
  carries(buildOptions(spec({}), {}).env!, 'nothing said');
  const env = buildOptions(spec(OFF), {}, { ...process.env, ...OFF }).env!;
  carries(env, 'told off');
  const said = execFileSync(process.execPath, ['-p', 'process.env.FFU_NO_STEAM + process.env.FF_NO_STEAM'], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(said.trim(), '11');
});

test("the daemon's own environment has both after daemon.json's env", () => {
  const into: NodeJS.ProcessEnv = {};
  putDaemonEnv({ KEEP: 'k', FF_NO_STEAM: '0', FFU_NO_STEAM: '0' }, into);
  assert.deepEqual(into, { KEEP: 'k', ...NO_STEAM_ENV });
});

test('timed runs, long runs, broker players and sandbox editors have both on every system', () => {
  carries(timedRunEnv(OFF, 's1', 'tr_1'), 'a timed run');
  carries(runEnv({ ...OFF, PATH: 'p' }, 'lr-1'), "a nightly's env file");
  const launch = { session: 's1', sandbox: 'slot1', exe: '/w/p', args: [], cwd: '/w' } as unknown as Parameters<typeof brokerPlayerEnv>[1];
  for (const p of PLATFORMS) {
    carries(timedPlayerEnv({ PATH: 'p', ...OFF }, 's1', 'tr_1', {}, p), `a timed player, ${p}`);
    carries(brokerPlayerEnv({ PATH: 'p', FF_NO_STEAM: '0', FFU_NO_STEAM: '0' }, launch, undefined, p), `a broker player, ${p}`);
    carries(sandboxEditorEnv({ FF_NO_STEAM: '0' }, 'slot1', path.resolve('/w'), false, p), `a sandbox editor, ${p}`);
  }
});

test('the allow-lists let both names through', () => {
  for (const k of Object.keys(NO_STEAM_ENV)) {
    assert.ok(FENCED_EDITOR_ENV_ALLOW.has(k), `fenced editor: ${k}`);
    assert.ok(hostGets(k), `agent host: ${k}`);
  }
});

test('a program started for a person, and the Steam client, get neither', () => {
  const agents = withNoSteam({ PATH: 'p', HOME: '/h' });
  for (const p of PLATFORMS) assert.deepEqual(names(personEnv({ ...agents, ffu_no_steam: '1' }, 's1', p)), [], p);
  assert.deepEqual(steamEnv(agents), { PATH: 'p', HOME: '/h' });
});

test('w11878: a log line names the two variables as they are, and no other', () => {
  assert.equal(noSteamLine({ GH_TOKEN: 'secret', FFU_NO_STEAM: '1', FF_NO_STEAM: '0' }), 'FFU_NO_STEAM=1 FF_NO_STEAM=0');
  assert.equal(noSteamLine({ GH_TOKEN: 'secret' }), 'FFU_NO_STEAM=(not set) FF_NO_STEAM=(not set)');
});
