// w11567 step 3d: what an agent host gets of the daemon's environment (machine/hostEnvList.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { rootEnv } from '../machine/daemon.ts';
import { HOST_ENV_NAMES, hostEnvMode, hostGets, listedHostEnv } from '../machine/hostEnvList.ts';
import { childOwnEnv } from '../machine/childRuns.ts';
import { inProject, type ProjectRun } from './projectRun.ts';

const env = { Path: '/bin', GH_TOKEN: 'project', FF_WORKER_ROOT: '/r', OTHER_PASSWORD: 'hunter2-value' };
const daemons = { ...env, FF_DAEMON_TOKEN: 'v1.daemon', Ff_Daemon_Rpc: 'http://127.0.0.1:1' };

test('the list holds all the daemon sets for its hosts, and no login of the computer or the daemon', () => {
  for (const p of ['darwin', 'linux', 'win32'] as const) for (const k of Object.keys(rootEnv(path.resolve('/r'), p))) assert.ok(hostGets(k), `${k} (${p})`);
  for (const k of Object.keys(childOwnEnv({}, '/gh'))) assert.ok(hostGets(k), k);
  for (const k of ['Path', 'SystemRoot', 'windir', 'ProgramFiles(x86)', 'FF_APP_DIR', 'FF_UNITY_SLOTS', 'FF_FFU_TAKE_SWEEP', 'FF_WORKER_ISOLATION', 'GIT_CONFIG_KEY_7', 'npm_config_cache']) assert.ok(hostGets(k), k);
  for (const k of ['SSH_AUTH_SOCK', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'FF_DAEMON_TOKEN', 'FF_SESSION_ID', 'FF_SANDBOX_ID', 'npm_config__authToken', 'NODE_OPTIONS', 'UNITY_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'GH_ENTERPRISE_TOKEN', 'PATHX']) assert.ok(!hostGets(k), k);
  for (const n of HOST_ENV_NAMES) assert.equal(n, n.toUpperCase(), `${n}: names are compared in upper case`);
});

test('unset it only logs: the host gets all it got, and the log has each name once and no value', () => {
  const p: ProjectRun = {};
  const lines: string[] = [];
  inProject(p, () => {
    assert.equal(listedHostEnv(env, (l) => lines.push(l), 'warn'), env);
    listedHostEnv(env, (l) => lines.push(l), 'warn');
    assert.equal(lines.length, 1);
    listedHostEnv({ ...env, LATER: '1' }, (l) => lines.push(l), 'warn');
  });
  assert.match(lines[0], /would leave out, OTHER_PASSWORD \(/);
  assert.match(lines[1], /would leave out, LATER \(/);
  assert.doesNotMatch(lines.join(), /hunter2/);
  assert.deepEqual([undefined, 'yes', ' ON ', 'off'].map(hostEnvMode), ['warn', 'warn', 'on', 'off']);
});

test('no host gets the daemon\'s own call token, whatever the setting says', () => {
  for (const mode of ['off', 'warn', 'on'] as const) {
    const got = inProject({ envNames: ['FF_DAEMON_TOKEN'] }, () => listedHostEnv(daemons, () => {}, mode));
    assert.deepEqual(Object.keys(got).filter((k) => /^ff_daemon_(token|rpc)$/i.test(k)), [], mode);
    assert.equal(got.GH_TOKEN, 'project');
  }
  assert.equal(daemons.FF_DAEMON_TOKEN, 'v1.daemon', 'the daemon keeps its own');
});

test('on, a host gets the list and what its own project named, never what another project named', () => {
  const a: ProjectRun = { envNames: ['other_password'] };
  const lines: string[] = [];
  const got = (p: ProjectRun) => Object.keys(inProject(p, () => listedHostEnv({ ...env, STRAY: '1' }, (l) => lines.push(l), 'on'))).sort();
  assert.deepEqual(got(a), ['FF_WORKER_ROOT', 'GH_TOKEN', 'OTHER_PASSWORD', 'Path']);
  assert.deepEqual(got({}), ['FF_WORKER_ROOT', 'GH_TOKEN', 'Path']);
  assert.equal(lines.length, 2, 'each project is told its own');
  assert.equal(listedHostEnv(env, assert.fail, 'off'), env);
});

test('node starts with the listed environment alone and finds the same home and temp folder', () => {
  const only = inProject({}, () => listedHostEnv({ ...process.env, W11567_STRAY: '1' }, () => {}, 'on'));
  const said = execFileSync(process.execPath, ['-p', 'JSON.stringify([os.homedir(), os.tmpdir(), process.env.W11567_STRAY ?? null])'], { env: only as NodeJS.ProcessEnv, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.deepEqual(JSON.parse(said), [os.homedir(), os.tmpdir(), null]);
});
