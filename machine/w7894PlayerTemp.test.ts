/**
 * w7894: a player the daemon starts on Windows (players broker, timed runs) runs at Low integrity and cannot write the
 * user's own temp folder: its TEMP and TMP name `<FF_PLAYER_HOME>/temp`, made before launch. Linux and macOS keep theirs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PLAYER_TEMP_FOLDER, playerTempEnv, preparePlayerTemp } from './gameData.ts';
import { brokerLauncher, brokerPlayerEnv } from './playersLaunch.ts';
import type { BrokerLaunch } from './playersBroker.ts';
import { timedPlayerEnv } from './timedRunner.ts';

const WIN_HOME = 'F:\\ffw\\gamedata-home';
const WIN_TEMP = 'F:\\ffw\\gamedata-home\\temp';
const SYS = 'C:\\Users\\u\\AppData\\Local\\Temp';
const winBase = { PATH: 'p', FF_PLAYER_HOME: WIN_HOME, FF_GAME_DATA_DIR: 'F:\\ffw\\gamedata', FF_SYSTEM_TMPDIR: SYS, TEMP: SYS, TMP: SYS };
const posixBase = (sys: string) => ({ PATH: '/bin', FF_PLAYER_HOME: '/ffw/gamedata-home', FF_GAME_DATA_DIR: '/ffw/gamedata', FF_SYSTEM_TMPDIR: sys });
const launch = (root: string): BrokerLaunch => ({ exe: path.join(root, 'players', 'slot3-0', 'player', 'FinalFactory.exe'), cwd: path.join(root, 'players', 'slot3-0', 'player'), args: [], slotDir: path.join(root, 'players', 'slot3-0'), sandbox: 'slot3', session: 's1' }) as BrokerLaunch;

test('w7894: playerTempEnv names <FF_PLAYER_HOME>/temp on Windows only, and nothing without an absolute player home', () => {
  assert.equal(PLAYER_TEMP_FOLDER, 'temp');
  assert.deepEqual(playerTempEnv(winBase, 'win32'), { TEMP: WIN_TEMP, TMP: WIN_TEMP });
  assert.deepEqual(playerTempEnv({ ...winBase, FF_PLAYER_HOME: ' ' + WIN_HOME + ' ' }, 'win32'), { TEMP: WIN_TEMP, TMP: WIN_TEMP });
  assert.deepEqual(playerTempEnv(posixBase('/tmp'), 'linux'), {});
  assert.deepEqual(playerTempEnv(posixBase('/var/folders/x/T'), 'darwin'), {});
  assert.deepEqual(playerTempEnv({ ...winBase, FF_PLAYER_HOME: undefined }, 'win32'), {});
  assert.deepEqual(playerTempEnv({ ...winBase, FF_PLAYER_HOME: 'gamedata-home' }, 'win32'), {}, 'a relative home names no temp');
});

test('w7894: the broker player on Windows gets TEMP and TMP under the player home, never the user\'s own temp', () => {
  const env = brokerPlayerEnv(winBase, launch('F:\\ffw'), true, 'win32');
  assert.equal(env.TEMP, WIN_TEMP);
  assert.equal(env.TMP, WIN_TEMP);
  assert.ok(!Object.values(env).some((v) => v.includes('AppData\\Local\\Temp') && v !== env.TMPDIR), `no TEMP/TMP in the user's temp: ${JSON.stringify(env)}`);
});

test('w7894: the broker player on Linux and macOS keeps the system temp it had (no temp in the player home)', () => {
  for (const [platform, sys] of [['linux', '/tmp'], ['darwin', '/var/folders/x/T']] as const) {
    const env = brokerPlayerEnv(posixBase(sys), launch('/ffw'), true, platform);
    assert.equal(env.TEMP, sys, platform);
    assert.equal(env.TMP, sys, platform);
    assert.equal(env.TMPDIR, sys, platform);
    assert.ok(!Object.values(env).some((v) => v.endsWith(`gamedata-home/${PLAYER_TEMP_FOLDER}`)), platform);
  }
});

test('w7894: the timed-run player on Windows gets TEMP and TMP under the player home; Linux and macOS keep the system temp', () => {
  const win = timedPlayerEnv(winBase, 's1', 'tr_1', {}, 'win32');
  assert.equal(win.TEMP, WIN_TEMP);
  assert.equal(win.TMP, WIN_TEMP);
  assert.equal(win.FF_TIMED_RUN, 'tr_1');
  assert.equal(win.FF_SESSION_ID, 's1');
  for (const [platform, sys] of [['linux', '/tmp'], ['darwin', '/var/folders/x/T']] as const) {
    const home: Record<string, string> = platform === 'darwin' ? { CFFIXED_USER_HOME: '/ffw/gamedata-home' } : { XDG_CONFIG_HOME: '/ffw/gamedata-home/config' };
    const env = timedPlayerEnv(posixBase(sys), 's1', 'tr_1', home, platform);
    assert.equal(env.TEMP, sys, platform);
    assert.equal(env.TMP, sys, platform);
    assert.equal(env.TMPDIR, sys, platform);
    for (const [k, v] of Object.entries(home)) assert.equal(env[k], v, platform);
  }
});

test('w7894: preparePlayerTemp makes the folder, skips a path of another OS, and never throws', (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || os.tmpdir(), 'w7894-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const want = path.join(dir, 'gamedata-home', 'temp');
  preparePlayerTemp({ TEMP: want, TMP: want });
  assert.ok(fs.statSync(want).isDirectory());
  const made: string[] = [];
  preparePlayerTemp({}, (p) => void made.push(p));
  if (process.platform !== 'win32') preparePlayerTemp({ TEMP: WIN_TEMP, TMP: WIN_TEMP }, (p) => void made.push(p));
  assert.deepEqual(made, []);
  preparePlayerTemp({ TEMP: want, TMP: want }, () => {
    throw new Error('EACCES');
  });
});

test('w7894: the broker launcher on Windows hands the Low player that env', async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || os.tmpdir(), 'w7894-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'gamedata-home');
  let env: Record<string, string> = {};
  const go = brokerLauncher({ root, platform: 'win32', playerFence: () => ({ kind: 'none' }), lowNode: () => 'C:\\low\\node.exe', base: { PATH: 'p', FF_PLAYER_HOME: home }, start: async (_c, _a, _w, e) => ((env = e), 7) });
  assert.deepEqual(await go(launch(root)), { pid: 7 });
  assert.equal(env.TEMP, path.win32.join(home, 'temp'));
  assert.equal(env.TMP, env.TEMP);
  if (process.platform === 'win32') assert.ok(fs.statSync(env.TEMP).isDirectory(), 'made before launch');
});
