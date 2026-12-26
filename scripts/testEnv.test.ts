import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECRET_ENV, secretEnvNames } from '../shared/secretShapes.ts';
import { KEPT_FF_ENV, TEST_GIT_ENV, sessionEnvNames } from './testEnv.ts';

// w1584: a failing assertion printed a worker's vault GitHub token (GH_TOKEN) into its stored transcript. scripts/testEnv.ts,
// loaded first by `npm test` and `npm run test:coverage`, takes every credential out of the tests' environment.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Fake, real-looking values, built at run time so no secret scanner takes them for real ones.
const FAKE_PAT = `github_pat_11FAKEFAKE0${'Fake'.repeat(15)}yVC9`;
const FAKE_GHP = `ghp_${'FAKE'.repeat(9)}`;
const FAKE_OAUTH = `sk-ant-oat01-${'fAkE_'.repeat(10)}Zz99`;
const PLANTED: Record<string, string> = {
  GH_TOKEN: FAKE_PAT,
  GITHUB_TOKEN: FAKE_GHP,
  CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH,
  ANTHROPIC_API_KEY: 'fake-anthropic-api-key-value',
  FFDISCORD_APP_TOKEN: 'fake-discord-token-value',
  STEAM_BUILD_PASSWORD: 'fake-password-value',
  // An odd name the vault would never use, holding a token-shaped value: caught by its shape.
  SOME_OTHER_SETTING: `ghs_${'Fake0'.repeat(8)}`,
};

test('testEnv: every variable a run gets from the vault or a person\'s shell is a credential by name, or by its value', () => {
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'FFDISCORD_APP_TOKEN', 'X_SECRET', 'X_PASSWORD'])
    assert.match(name, SECRET_ENV, name);
  const env = { ...PLANTED, PATH: '/usr/bin', HOME: '/home/x', NODE_OPTIONS: '', SHORT: 'ghp_x', CI: 'true' };
  assert.deepEqual(secretEnvNames(env).sort(), Object.keys(PLANTED).sort());
});

// w5915: what a worker's agent is launched with (server/agents.ts, machine/sandboxes.ts), which the code under test read on BEAST.
const SESSION: Record<string, string> = {
  FF_GAME_DATA_DIR: '/planted/gamedata/sandboxes/slot3',
  FF_SANDBOX_PATH: '/planted/sandboxes/slot3',
  FF_WORKER_ROOT: '/planted/ffw',
  FF_SOME_FUTURE_SETTING: 'planted-future-setting',
  GIT_CONFIG_COUNT: '9',
  GIT_CONFIG_KEY_0: 'user.email',
  GIT_CONFIG_VALUE_0: 'planted-worker@example.invalid',
  GIT_CONFIG_KEY_12: 'credential.helper',
  GIT_CONFIG_VALUE_12: '!planted-helper credential',
  CLAUDECODE: 'planted-claudecode',
  CLAUDE_CODE_SESSION_ID: 'planted-session-id',
};

test('testEnv: a worker session\'s settings are taken out; the switches a person sets to opt into tests or name a tool stay', () => {
  const kept = { PATH: '/usr/bin', HOME: '/home/x', CLAUDE_CONFIG_DIR: '/home/x/.claude', CLAUDE_CODE_GIT_BASH_PATH: 'C:/Git/bin/bash.exe', GIT_TERMINAL_PROMPT: '0', ...Object.fromEntries([...KEPT_FF_ENV].map((k) => [k, '1'])) };
  assert.deepEqual(sessionEnvNames({ ...SESSION, ...kept }).sort(), Object.keys(SESSION).sort());
});

test('testEnv: npm test and npm run test:coverage load the guard before any test', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts as Record<string, string>;
  for (const s of ['test', 'test:coverage']) assert.match(scripts[s], /^node --import \.\/scripts\/testEnv\.ts --test /, s);
});

test("w11577: Linux CI's unit-test step runs npm run test:coverage's command, the guard included", () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts as Record<string, string>;
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const files = /files=\$\(node scripts\/test-shards\.ts --shard .*\}\} (.+)\)/.exec(yml)?.[1];
  const step = / -- (node .*--experimental-test-coverage .*\$files) 2>&1/.exec(yml)?.[1];
  assert.ok(files && step, 'the unit-test step of ci.yml reads differently: update this check with it');
  // What CI adds on purpose: the types stripped once a shard (w11543), its reporters and the timeout (TEST_FLAGS), and
  // the coverage as lcov for the coverage job.
  const command = step
    .replace(' --import ./scripts/stripCache.ts', '')
    .replace(' $TEST_FLAGS', '')
    .replace(' --test-reporter=lcov --test-reporter-destination="$RUNNER_TEMP/unit.lcov"', '')
    .replace('$files', files)
    .replaceAll("'", '');
  assert.equal(command, scripts['test:coverage']);
});

test('testEnv: a token planted in the parent environment is not visible inside the tests', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testenv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A test file that fails, printing what it saw, if any planted variable or value reached it, or a process it starts.
  const probe = path.join(dir, 'probe.test.ts');
  fs.writeFileSync(
    probe,
    `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const planted = ${JSON.stringify({ ...PLANTED, ...SESSION })};
const own = ${JSON.stringify(TEST_GIT_ENV)};
test('probe', () => {
  const child = JSON.parse(execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { encoding: 'utf8' }));
  for (const env of [process.env, child]) {
    // w6273: the guard's own git entries (no credential helper, no prompt) take the place of the session's.
    for (const name of Object.keys(planted)) assert.equal(env[name], own[name], 'visible: ' + name + '=' + env[name]);
    const seen = Object.entries(env).filter(([k, v]) => own[k] !== v).map(([, v]) => v);
    for (const value of Object.values(planted)) assert.ok(!seen.includes(value), 'a planted value is visible: ' + value);
  }
  // w5915: a program a test starts with process.execArgv (this guard again) keeps an FF_ setting the test hands it.
  const handed = execFileSync(process.execPath, [...process.execArgv, '-e', 'process.stdout.write(String(process.env.FF_HANDED_W5915))'], { encoding: 'utf8', env: { ...process.env, FF_HANDED_W5915: 'kept' } });
  assert.equal(handed, 'kept', 'the guard took a setting the test handed its program');
});
`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env, ...PLANTED, ...SESSION };
  // The run below is a test run of its own, not part of this one's (or its coverage).
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  // and starts clean, as from a worker's shell: this run's own guard has marked its environment done.
  delete env.FF_TEST_ENV_CLEAN;
  const run = (args: string[]) => spawnSync(process.execPath, [...args, '--test', '--test-reporter=tap', probe], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });

  // Without the guard the plant is visible (the probe fails): the check below is a real one.
  const bare = run([]);
  assert.notEqual(bare.status, 0, 'the probe passed with no guard: it checks nothing');
  assert.match(bare.stdout, /visible: GH_TOKEN=/);

  const guarded = run(['--import', './scripts/testEnv.ts']);
  assert.equal(guarded.status, 0, `the probe saw a planted credential:\n${guarded.stdout.slice(-2000)}\n${guarded.stderr.slice(-1000)}`);
  for (const value of Object.values(PLANTED)) assert.ok(!guarded.stdout.includes(value) && !guarded.stderr.includes(value), 'a planted value was printed');
});

test('w6273: a git a test starts asks no credential helper the machine names and waits on no prompt', { skip: spawnSync('git', ['--version']).status !== 0 }, (t) => {
  // On LothDesktop the system's helper was Git for Windows' helper-selector, a picker window nobody sees: remoteGuard.test.ts
  // hung on it for good. Here a helper in a planted user config stands for the machine's (system or user, both are cleared);
  // the system file is left out, or the control below would wait on that very picker.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testenv-cred-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'helper-ran.txt').replace(/\\/g, '/');
  const global = path.join(dir, 'gitconfig');
  fs.writeFileSync(global, `[credential]\n\thelper = "!f() { echo ran >> '${marker}'; echo username=planted; echo password=planted; }; f"\n`);
  for (const [k, v] of Object.entries(TEST_GIT_ENV)) assert.equal(process.env[k], v, `the guard set ${k}`);
  const fill = (env: NodeJS.ProcessEnv) =>
    spawnSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\npath=Final-Factory/example.git\n\n', env: { ...env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', timeout: 30_000 });
  // Control: with the guard's entries taken out, the planted helper answers (the check below is a real one).
  const bare: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(TEST_GIT_ENV)) delete bare[k];
  assert.match(fill({ ...bare, GIT_TERMINAL_PROMPT: '0' }).stdout, /password=planted/);
  assert.ok(fs.existsSync(marker), 'the planted helper ran with no guard');
  fs.rmSync(marker);
  const guarded = fill(process.env);
  assert.equal(guarded.error, undefined, 'git credential fill returned (no prompt held it)');
  assert.notEqual(guarded.status, 0, 'with no helper and no prompt there is no credential');
  assert.doesNotMatch(guarded.stdout, /password=/);
  assert.equal(fs.existsSync(marker), false, 'the planted helper never ran');
});

test('w11575: a commit or a fetch in a test starts no background git that writes in the repository after it returned', { skip: spawnSync('git', ['--version']).status !== 0 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testenv-maint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const started = (name: string, env: NodeJS.ProcessEnv) => {
    const repo = path.join(dir, name);
    const git = (...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { env: { ...env, GIT_TRACE: '1' }, encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      return r.stderr;
    };
    git('init', '-q', repo);
    const said = git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x') + git('-C', repo, 'fetch', '-q', repo);
    return /(?:maintenance run|gc) .*--auto|gc --auto/.test(said);
  };
  // Control: with the guard's entries taken out git starts it (the check below is a real one).
  const none = path.join(dir, 'no-config'); // git for Windows cannot open os.devNull
  fs.writeFileSync(none, '');
  const bare: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: none, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of Object.keys(TEST_GIT_ENV)) if (k.startsWith('GIT_CONFIG_')) delete bare[k];
  assert.equal(started('bare', bare), true);
  assert.equal(started('guarded', process.env), false);
});

test("w6895: on Windows a test's PowerShell keeps its module cache in a real cache file, not in the repo and not off", { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  // 'nul' (w6864) made PowerShell 5.1 analyse every module again on each lookup: minutes per test on a GitHub runner.
  // A cache path already set is kept (a GitHub Windows runner sets its pre-warmed C:\PSModuleAnalysisCachePath\...);
  // with none set, the guard names the file PowerShell uses anyway, from LOCALAPPDATA and not from USERPROFILE.
  const repo = ROOT.toLowerCase() + path.sep;
  const temp = fs.realpathSync.native(os.tmpdir()).toLowerCase() + path.sep;
  const check = (p: string) => {
    assert.ok(p && p.toLowerCase() !== 'nul', `the cache is on: ${p}`);
    assert.ok(!path.resolve(ROOT, p).toLowerCase().startsWith(repo), `the cache is outside the repo: ${p}`);
    assert.ok(!path.resolve(p).toLowerCase().startsWith(temp), `the cache is outside the tests' temp folder: ${p}`);
  };
  check(process.env.PSModuleAnalysisCachePath ?? '');
  if (!process.env.LOCALAPPDATA) return;
  const env: Record<string, string | undefined> = { ...process.env, USERPROFILE: os.tmpdir() };
  delete env.PSModuleAnalysisCachePath;
  delete env.FF_TEST_ENV_CLEAN;
  const r = spawnSync(process.execPath, ['--import', './scripts/testEnv.ts', '-e', 'process.stdout.write(process.env.PSModuleAnalysisCachePath ?? "")'], { env, cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.toLowerCase(), path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache').toLowerCase());
  check(r.stdout);
});
