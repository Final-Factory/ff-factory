// The tests never see a real credential (w1584). A worker's environment holds its person's vault GitHub token as GH_TOKEN
// (and may hold a Claude token, an API key, a GitHub App token or an env-kind vault entry); a failing assertion on code that
// read process.env printed one into a stored transcript (w1519, ff-factory PR #445). `npm test` and `npm run test:coverage`
// load this file first (`node --import ./scripts/testEnv.ts --test ...`): it deletes every credential variable from the
// test runner's environment, which the runner copies into each test file's process, and again in each of those processes.
// A test that needs a token sets a fake one itself. scripts/testEnv.test.ts proves a planted token does not get through.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretEnvNames } from '../shared/secretShapes.ts';
import { testOwner } from '../shared/testOwner.ts';

for (const name of secretEnvNames(process.env)) delete process.env[name];
// w6759: the tests' temp folder is its real, long path on Windows. A GitHub Windows runner's TEMP is the 8.3 short name
// C:\Users\RUNNER~1\AppData\Local\Temp, and the code under test rightly refuses or re-names a path its realpath rewrites:
// longRuns' readEnvFile wants the sandbox to be itself (realpath equal to the path), git names a submodule's folder by
// the long path. So the daily all-tests run failed there and nowhere else (runs 46129930043, 45973023428 ...). A worker's
// folders are never short names (FF_WORKER_ROOT is D:\work\ffw, F:\ffw or V:\ffw), so the tests now see the same kind of
// path the fences see in use; the fences themselves are unchanged. Every program a test starts inherits it.
if (process.platform === 'win32') {
  try {
    const real = fs.realpathSync.native(os.tmpdir());
    if (real !== os.tmpdir()) process.env.TEMP = process.env.TMP = real;
  } catch {
    // A temp folder that cannot be resolved stays as it is; the tests that need it fail and say where.
  }
}
// w6864: no Windows PowerShell a test starts writes its module analysis cache. PowerShell 5.1 keeps it in the known folder
// LocalApplicationData, which Windows works out as %USERPROFILE%\AppData\Local; a test that points USERPROFILE at a
// temp home without that folder (machineDeployWin's probe) left it empty, and PowerShell then wrote
// Microsoft\Windows\PowerShell\ModuleAnalysisCache under its working directory, the repo (measured: ab9e9042 committed one).
// So the cache is pinned to the file PowerShell uses anyway, %LOCALAPPDATA%\Microsoft\Windows\PowerShell\
// ModuleAnalysisCache (PSModuleAnalysisCachePath, Microsoft's about_Environment_Variables), read from the environment and
// not from USERPROFILE: outside the repo and outside the tests' temp folder (windows.yml's "Nothing left" step), written
// once and reused. A path already set is kept: a GitHub Windows runner sets its own pre-warmed
// C:\PSModuleAnalysisCachePath\ModuleAnalysisCache, which is why the bootstrap test took 3.5 s there before #1610 overrode
// it. Every program a test starts inherits it. Not 'nul' (w6895): with the cache off, PowerShell 5.1
// analyses every module again on each lookup, and on a GitHub runner's large PSModulePath machineDeployWin's bootstrap
// test went from 3.5 s to 146-260 s and the Windows job hit its watchdog. windows.yml's "The repo is as checked out"
// step fails a run that writes into the repo again.
if (process.platform === 'win32') {
  const local = process.env.LOCALAPPDATA;
  if (local) {
    const dir = path.join(local, 'Microsoft', 'Windows', 'PowerShell');
    try {
      fs.mkdirSync(dir, { recursive: true });
      process.env.PSModuleAnalysisCachePath ||= path.join(dir, 'ModuleAnalysisCache');
    } catch {
      process.env.PSModuleAnalysisCachePath ||= 'nul';
    }
  } else process.env.PSModuleAnalysisCachePath ||= 'nul';
}
// Tests never scrub the real Claude Code transcripts (server/cliScrub.ts, w1688); a test that checks it turns it on.
process.env.FF_CLI_SCRUB ??= 'off';
// w6003: an in-process test daemon on Windows never runs whoami.exe to measure its agents' level (it would read the test
// runner's own token, which differs by machine); machine/agentIntegrity.test.ts covers the measurement.
process.env.FF_MEASURE_INTEGRITY ??= 'off';
// w6206: request_pair and start_agent never ask the real GitHub whether a pair run's commit exists; the tests of that
// check replace Agents.gameCommitAt (server/gameCommit.test.ts, orchestratorsPairs.test.ts).
process.env.FF_COMMIT_CHECK ??= 'off';
// w6476: no test daemon starts a keep-awake holder (machine/daemon.ts awake); server/machines.test.ts's w3337 test turns it on.
process.env.FF_KEEP_AWAKE ??= 'off';
// w7000: no test daemon is a real one (machine/daemon.ts real): one built with no session factory and no pool listed the
// machine's processes, took BEAST's live workers for its own stopped sessions and ended them all; a test hands it deps.
process.env.FF_REAL_PROCS ??= 'off';
// w6476: npm, which some tests run for real, turns on node's compile cache, kept in <temp>/node-compile-cache: not in a test.
process.env.NODE_DISABLE_COMPILE_CACHE ??= '1';
// w5545: a test's unity-slot or bench ticket never asks the worker's real daemon (its token would file a real request).
delete process.env.FF_DAEMON_RPC;
delete process.env.FF_DAEMON_TOKEN;

// w5915: the tests run the same in a worker's session as in CI. A worker's agent is launched with its session's settings
// (server/agents.ts, machine/sandboxes.ts): FF_GAME_DATA_DIR, FF_SANDBOX_*, FF_WORKER_ROOT, its Claude folder, and git
// settings as GIT_CONFIG_COUNT/KEY_n/VALUE_n (the commit identity and a GitHub credential helper). On BEAST they reached the
// code under test: gameData and liveMachine read the sandbox's game data folder, githubTokens saw the daemon's helper,
// memoryGit committed as the worker, not as the repository's own identity. Every FF_ variable goes, except the switches a
// person sets to opt into a test group or to point at a tool; so do the session's git and Claude Code settings. CLAUDE_CONFIG_DIR
// stays: scripts/ownerAckEval.ts runs on this shell's Claude login.
export const KEPT_FF_ENV = new Set([
  // Started for a person (`ff-leftovers launch`, w11174): dropped, a test run of theirs would look like the worker's leftover.
  'FF_FOR_PERSON',
  'FF_CLI_SCRUB',
  // w7025: CI's root job runs the Linux read log's root tests (sudo -n); unset, they skip
  'FF_READLOG_ROOT_TEST',
  // w8274: CI's root job runs the game ports' step for real on a hosted runner (sudo -n); unset, it skips
  'FF_GAMEPORTS_ROOT_TEST',
  'FF_MEASURE_INTEGRITY',
  'FF_COMMIT_CHECK',
  'FF_KEEP_AWAKE',
  'FF_REAL_PROCS',
  'FF_TIMING_TESTS',
  // w11552: CI's two-portals job runs server/twoPortals.test.ts; unset in CI, it skips
  'FF_TWO_PORTALS_TEST',
  // w7864: the real sccache the compile cache's real-binary tests run (server/w7864CompileCache.test.ts); unset, they skip
  'FF_TEST_SCCACHE',
  'FF_NETWORK_TESTS',
  'FF_TEST_FILE_TIMES',
  // w11543: where CI keeps the stripped TypeScript files (scripts/stripCache.ts); no code under test reads it
  'FF_STRIP_CACHE',
  'FF_TEST_INFLIGHT',
  'FF_PWSH',
  'FF_PYTHON',
  'FF_FFMPEG',
  'FF_AGENT_HOST_FAKE',
  'FF_AGENT_HOST_CODE',
  'FF_LANDLOCK_ABI',
  'FF_LINK_JOB_LOG',
  'FF_LEFTOVERS_CALLERS',
  'FF_GAME_REPO',
  'FF_TEST_ENV_CLEAN',
  // w11174: whose test run this is, set below; the leftovers sweep reads it, no code under test does
  'FF_TEST_OWNER',
]);
/** What the guard sets for git in every test (w6273, below): no credential helper of the machine's, no prompt, no background maintenance (w11575). */
export const TEST_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: '',
  // w11575: a commit or a fetch starts `git maintenance run --auto --detach`. In git 2.56.1 its detached child holds
  // .git/objects/maintenance.lock and deletes it after the commit has returned (git 2.53.0 deletes it before), so a repository
  // a test had just aged with utimes read as "changed recently" on a busy machine (14 of 56 runs of w11194LockedTemp).
  GIT_CONFIG_KEY_1: 'maintenance.auto',
  GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'gc.auto',
  GIT_CONFIG_VALUE_2: '0',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
};
const SESSION_ENV = /^(GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|GIT_SSH(_COMMAND|_VARIANT)?|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_(?!GIT_BASH_PATH$)[A-Z_]+)$/;
export function sessionEnvNames(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((k) => (k.startsWith('FF_') && !KEPT_FF_ENV.has(k)) || SESSION_ENV.test(k));
}
// Once, in the test runner: its test files inherit the clean environment, and so does every program a test starts with
// process.execArgv (this file again). Such a program gets the FF_ settings its test hands it on purpose (FF_CLEANUP_FACTS
// to the real ff-leftovers CLI in w5300RemoveMany), so it must not lose them here (w5915: they were scrubbed there too).
if (!process.env.FF_TEST_ENV_CLEAN) {
  // w11174: with FF_SESSION_ID gone, a program a killed run left behind named no worker, so the daemon could never end it
  // (biscuit, 2026-12-21: two for days). One variable the code under test does not read says whose run it is.
  const owner = testOwner(process.env);
  if (owner) process.env.FF_TEST_OWNER = owner;
  for (const name of sessionEnvNames(process.env)) delete process.env[name];
  // w6273: no git a test starts asks this machine for a credential or waits on a prompt. With the session's helper gone,
  // a test's git that reaches github.com (git-lfs's pre-push hook runs `ls-remote` on the fetch URL, remoteGuard.test.ts)
  // asked the system's own helper: Git for Windows' `helper-selector`, a picker window nobody sees, waited forever on
  // LothDesktop; a `manager` with a stored login would hand that person's credentials to the call. An empty
  // `credential.helper` in command scope (read last) clears every helper the system and user files name (git's
  // credential.c), and with no terminal prompt a call that needs a login fails at once. A test that wants a helper sets one
  // in its own GIT_CONFIG_* entries or `-c`, which come after this one.
  Object.assign(process.env, TEST_GIT_ENV);
  for (const name of ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_AUTH_SOCK']) delete process.env[name];
  // w7344: no git a test starts runs the machine's ssh, which reads the person's ~/.ssh (keys and config: LothDesktop's
  // read log counted 72 ssh.exe reads there from one safeGit.test.ts run, 2026-12-01). The session's own GIT_SSH_COMMAND
  // (a worker's refusing one, server/workerSsh.ts) went above with the other session git settings, since it outranks a
  // test's planted core.sshCommand; GIT_SSH ranks below core.sshCommand, so a plant still runs, and any other ssh URL
  // gets testNoSsh.sh, which fails at once. Variant `ssh`: git passes it OpenSSH's options and never probes it.
  process.env.GIT_SSH = path.join(import.meta.dirname, 'testNoSsh.sh').replace(/\\/g, '/');
  process.env.GIT_SSH_VARIANT = 'ssh';
  process.env.FF_TEST_ENV_CLEAN = '1';
}
