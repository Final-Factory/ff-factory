import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNNER_PRIORITY_ENFORCE } from './runnerPriority.ts';
import { runnerStageCheck, type Exec } from './lowIntegrity.ts';
import { csHelper, csHelperAsync } from './csHelper.ts';
import { cscOffThread } from './cscOffThread.ts';
import {
  ADOPT_PROFILES,
  ADOPT_ENV_KEYS,
  ADOPT_SCRIPT,
  RunnerAdopt,
  installerTail,
  plainRoot,
  adoptBaseEnv,
  adoptModulePath,
  onceHelper,
  adoptRefusedLine,
  droppedPathLines,
  pathEntryProblem,
  adoptListenerRoots,
  adoptPath,
  adoptedEnv,
  deleteFinal,
  keepPathEntry,
  parseDeleteAnswer,
  parseKillAnswer,
  winDeleteFiles,
  winKillTree,
  envOutsideRoot,
  findSources,
  lastEnvValue,
  logSafe,
  plainChain,
  readPlainFile,
  readRegistrationFiles,
  registrationProblem,
  runnerAdoptMsgProblem,
  namesFolder,
  runKillingTree,
  runsAs,
  schtasksText,
  scriptPid,
  taskListed,
  type RunnerAdoptDeps,
} from './runnerAdopt.ts';

const NAME = 'ffu-lothlaptop-1';
const runnerJson = (o: Record<string, unknown> = {}) =>
  Buffer.from(
    '\uFEFF' +
      JSON.stringify({
        agentId: 41,
        agentName: NAME,
        poolId: 3,
        poolName: 'ffu-machines',
        serverUrl: 'https://pipelinesghubeus22.actions.githubusercontent.com/AbC123/',
        gitHubUrl: 'https://github.com/Final-Factory',
        workFolder: '_work',
        useV2Flow: true,
        serverUrlV2: 'https://broker.actions.githubusercontent.com/',
        ...o,
      }),
  );
const credJson = (data: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({
      scheme: 'OAuth',
      data: { clientId: 'c0ffee', authorizationUrl: 'https://pipelinesghubeus22.actions.githubusercontent.com/AbC123/_apis/oauth2/token', requireFipsCryptography: 'False', ...data },
    }),
  );
const DPAPI = Buffer.concat([Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex'), Buffer.from('rest of the blob')]);
const rsaJson = () => Buffer.from(JSON.stringify(Object.fromEntries(['d', 'dp', 'dq', 'exponent', 'inverseQ', 'modulus', 'p', 'q'].map((k) => [k, 'QUJD+/==']))));

test('ADOPT_SCRIPT pins the installer that has FFU_RUNNER_NO_REPLACE_TASK, commit and SHA-256 changed together (w7772)', () => {
  assert.match(ADOPT_SCRIPT.commit, /^[0-9a-f]{40}$/);
  assert.match(ADOPT_SCRIPT.sha256, /^[0-9a-f]{64}$/);
  // ffu#1548's merge commit on main; the SHA-256 of install-ffu-runner.ps1 there, as fetchScript reads it (gh api raw,
  // hashed as UTF-8). The pin before it (97e5e210, 029964c0) created the task with /f. A new pin changes both lines.
  assert.deepEqual(
    { commit: ADOPT_SCRIPT.commit, sha256: ADOPT_SCRIPT.sha256 },
    { commit: '525cda6c8a0322f3491038ebc927e11c0b1ac022', sha256: '4f60ebacd755dd74d215e136b18191dd8acdb661a1988c88d84c4551203e31e9' },
  );
});

test('installerTail keeps the message of a Windows PowerShell 5.1 throw and drops its position record, at any width (w7772)', () => {
  // As PowerShell 5.1 printed it on GitHub's Windows runner at width 120 (Windows tests run 47033630596, shard 2: the
  // message's last two lines and the error id's continuation lines are copied from its log; its first line as run
  // 47035263896 printed it, where runnerAdoptWin.test.ts logs the whole stderr).
  const n = 'ff-adopt-noreplace-6888';
  const ps = [
    `schtasks /create ${n} failed (1), so nothing of the task was changed (FFU_RUNNER_NO_REPLACE_TASK=1; `,
    `a task of that name may be there already): WARNING: The task name "${n}" already exists. Do you `,
    'want to replace it (Y/N)? N  ERROR: Invalid input. Valid values are (Y|N).',
    'At C:\\Users\\runneradmin\\AppData\\Local\\Temp\\ff-tests-tmp\\adopt-noreplace-xVH48f\\block.ps1:10 char:16',
    '+ ... f ($code) { throw "schtasks /create $task failed ($code), so nothing ...',
    '+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
    '    + CategoryInfo          : OperationStopped: (schtasks /creat...es are (Y|N).:String) [], RuntimeException',
    `    + FullyQualifiedErrorId : schtasks /create ${n} failed (1), so nothing of the task was changed `,
    '   (FFU_RUNNER_NO_REPLACE_TASK=1; a task of that name may be there already): WARNING: The task name "ff-adopt-norepla  ',
    '  ce-6888" already exists. Do you want to replace it (Y/N)? N  ERROR: Invalid input. Valid values are (Y|N).',
    ' ',
    '',
  ];
  const flat = (s: string) => s.replace(/ \| /g, ' ').replace(/\s+/g, ' ');
  const msg = `schtasks /create ${n} failed (1), so nothing of the task was changed (FFU_RUNNER_NO_REPLACE_TASK=1; a task of that name may be there already): WARNING: The task name "${n}" already exists. Do you want to replace it (Y/N)? N ERROR: Invalid input. Valid values are (Y|N).`;
  // runScript's out: stdout, a newline, stderr
  const t = installerTail(`Installing into V:\\ffw\\ffu-runners\\${n}\n${ps.join('\r\n')}`);
  assert.equal(flat(t), `Installing into V:\\ffw\\ffu-runners\\${n} ${msg}`);
  assert.doesNotMatch(t, /CategoryInfo|char:|~~~|norepla {2}/);
  // the same message wrapped at 80: only the record's lines go, whatever their number
  const at80 = msg.match(/.{1,80}(\s|$)/g)!;
  assert.equal(flat(installerTail(`\n${[...at80, ps[3], ps[4], '    + FullyQualifiedErrorId : x', '   y', '', 'after'].join('\n')}`)), `${msg} after`);
  // at 60 the "At" line wraps too, mid-word: the record still goes whole
  const at60 = msg.match(/.{1,60}(\s|$)/g)!;
  const atLine = ps[3].match(/.{1,60}/g)!;
  assert.ok(atLine.length > 1);
  const w60 = installerTail(`\n${[...at60, ...atLine, '+ ... f ($code) { throw "schtasks /create $task failed ($co', 'de), so nothing ...', '+                 ~~~~', '    + CategoryInfo : x', '', 'after'].join('\n')}`);
  assert.equal(flat(w60), `${msg} after`);
  // a message line that starts with "At " but is no record is kept
  assert.equal(installerTail('At the end\nmore'), 'At the end | more');
  assert.equal(installerTail('At x:1\nchar:2\nnext'), 'At x:1 | char:2 | next');
  // output with no record is kept as it is, its last 600 characters
  assert.equal(installerTail('a\nb\n\nc'), 'a | b | c');
  const long = installerTail(Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n'));
  assert.equal(long.length, 600);
  assert.match(long, /^\.\.\..*line 199$/);
});

test('runnerAdoptMsgProblem takes a runner name, who asked and a token, nothing else', () => {
  assert.equal(runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: NAME, why: 'w', githubToken: 't' }), undefined);
  assert.match(runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: NAME, dir: 'C:\\x' })!, /takes no dir/);
  assert.match(runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: NAME, env: { A: 'b' } })!, /takes no env/);
  for (const bad of ['ffu-x & calc', 'ffu-../x', 'FFU-X', 'beast-1', 'ffu-', `ffu-${'a'.repeat(41)}`, 7]) {
    assert.ok(runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: bad }), String(bad));
  }
  assert.ok(runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: NAME, why: 'x'.repeat(301) }));
});

test('registrationProblem passes a real-shaped registration and refuses anything else', () => {
  assert.equal(registrationProblem('.runner', runnerJson(), NAME), undefined);
  assert.equal(registrationProblem('.runner_migrated', runnerJson(), NAME), undefined);
  assert.equal(registrationProblem('.credentials', credJson(), NAME), undefined);
  assert.equal(registrationProblem('.credentials_migrated', credJson(), NAME), undefined);
  assert.equal(registrationProblem('.credentials_rsaparams', DPAPI, NAME), undefined);
  assert.equal(registrationProblem('.credentials_rsaparams', rsaJson(), NAME), undefined);

  assert.match(registrationProblem('.runner', runnerJson({ agentName: 'ffu-other' }), NAME)!, /registered as "ffu-other"/);
  assert.match(registrationProblem('.runner', runnerJson({ poolName: 'Default', gitHubUrl: 'https://github.com/Final-Factory/FinalFactory' }), NAME)!, /not an ffu runner/);
  assert.match(registrationProblem('.runner', runnerJson({ gitHubUrl: 'https://github.com/evil-org/ffu' }), NAME)!, /another GitHub organisation|not an ffu runner/);
  assert.match(registrationProblem('.runner', runnerJson({ monitorSocketAddress: '127.0.0.1:1' }), NAME)!, /monitorSocketAddress/);
  assert.match(registrationProblem('.runner', runnerJson({ poolName: { x: 1 } }), NAME)!, /poolName/);
  for (const url of ['https://actions.githubusercontent.com.evil.com/x', 'http://pipelines.actions.githubusercontent.com/', 'https://u:p@pipelines.actions.githubusercontent.com/', 'https://pipelines.actions.githubusercontent.com:8443/']) {
    assert.match(registrationProblem('.runner', runnerJson({ serverUrl: url }), NAME)!, /server/, url);
  }
  assert.match(registrationProblem('.runner', runnerJson({ serverUrlV2: 'https://evil.example/' }), NAME)!, /broker/);
  assert.match(registrationProblem('.runner', runnerJson({ workFolder: 'C:\\Windows' }), NAME)!, /work folder/);
  assert.match(registrationProblem('.runner', Buffer.from('not json'), NAME)!, /not JSON/);

  assert.match(registrationProblem('.credentials', credJson({ authorizationUrl: 'https://evil.example/token' }), NAME)!, /token service/);
  assert.match(registrationProblem('.credentials', credJson({ extra: 'x' }), NAME)!, /fields/);
  assert.match(registrationProblem('.credentials', Buffer.from(JSON.stringify({ scheme: 'Basic', data: {} })), NAME)!, /OAuth/);
  assert.match(registrationProblem('.credentials_rsaparams', Buffer.from('MZ\x90\x00junk'), NAME)!, /neither/);
  assert.match(registrationProblem('.credentials_rsaparams', Buffer.from(JSON.stringify({ d: 'x' })), NAME)!, /not an RSA key/);
});

/** A worker root with a registered runner at sandboxes/agent-work/agent1/ffu-runners/<name>. */
function makeRoot(o: { files?: Record<string, Buffer> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-'));
  const source = path.join(root, 'sandboxes', 'agent-work', 'agent1', 'ffu-runners', NAME);
  fs.mkdirSync(source, { recursive: true });
  const files = o.files ?? { '.runner': runnerJson(), '.credentials': credJson(), '.credentials_rsaparams': DPAPI };
  for (const [f, b] of Object.entries(files)) fs.writeFileSync(path.join(source, f), b);
  fs.writeFileSync(path.join(source, 'run.cmd'), 'not copied');
  return { root, source, target: path.join(root, 'ffu-runners', NAME) };
}

test('findSources finds the one registered folder, follows no link and stops at its depth', () => {
  const { root, source } = makeRoot();
  try {
    const sb = path.join(root, 'sandboxes');
    assert.deepEqual(findSources(sb, NAME), [source]);
    assert.ok(plainChain(sb, source));
    assert.equal(plainChain(sb, path.join(root, 'elsewhere')), false);
    // A link to the folder is not followed; a folder too deep or inside a project's Library is not looked in.
    const other = path.join(root, 'outside', 'ffu-runners', NAME);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, '.runner'), runnerJson());
    fs.symlinkSync(path.join(root, 'outside'), path.join(sb, 'linked'), 'dir');
    const deep = path.join(sb, 'a', 'b', 'c', 'd', 'ffu-runners', NAME);
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, '.runner'), runnerJson());
    const lib = path.join(sb, 'slot1', 'Library', 'ffu-runners', NAME);
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, '.runner'), runnerJson());
    assert.deepEqual(findSources(sb, NAME), [source]);
    // A second real one is found, so the adoption refuses to pick.
    const two = path.join(sb, 'agent-work', 'agent2', 'ffu-runners', NAME);
    fs.mkdirSync(two, { recursive: true });
    fs.writeFileSync(path.join(two, '.runner'), runnerJson());
    assert.equal(findSources(sb, NAME).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRegistrationFiles needs a complete registration and refuses a hard-linked file', () => {
  const { root, source } = makeRoot({ files: { '.runner': runnerJson(), '.credentials': credJson() } });
  try {
    assert.match(readRegistrationFiles(source, NAME).why!, /no \.credentials_rsaparams/);
    fs.writeFileSync(path.join(root, 'elsewhere'), DPAPI);
    fs.linkSync(path.join(root, 'elsewhere'), path.join(source, '.credentials_rsaparams'));
    assert.match(readRegistrationFiles(source, NAME).why!, /hard link/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adoptedEnv puts the profile lines and python first on PATH; envOutsideRoot holds the folders inside the root', () => {
  const p = ADOPT_PROFILES.lothlaptop;
  const env = adoptedEnv('CARGO_HOME=V:\\ffw\\ffu-runners\\cargo\r\nPATH=old\r\n', 'V:\\ffw\\ffu-runners\\cargo\\bin;C:\\Windows\r\n', p, 'V:\\ffw\\tools\\python');
  assert.match(env, /^CARGO_HOME=V:\\ffw\\ffu-runners\\cargo\r\n/);
  assert.match(env, /\r\nPATH=V:\\ffw\\tools\\python;V:\\ffw\\ffu-runners\\cargo\\bin;C:\\Windows\r\n/);
  assert.match(env, /\r\nWGPU_ADAPTER_NAME=NVIDIA\r\n/);
  assert.match(env, /\r\nVK_LOADER_DRIVERS_DISABLE=amd-vulkan64.json\r\n/);
  assert.doesNotMatch(env, /PATH=old/);
  assert.doesNotMatch(adoptedEnv(undefined, 'a;b', p, undefined), /python/);

  const ok = ['TEMP', 'TMP', 'TMPDIR'].map((k) => `${k}=V:\\ffw\\ffu-runners\\${NAME}\\_tmp`).concat(['CARGO_HOME=V:\\ffw\\ffu-runners\\cargo', 'RUSTUP_HOME=v:/ffw/ffu-runners/rustup']).join('\r\n');
  assert.equal(envOutsideRoot(ok, 'V:\\ffw'), undefined);
  assert.match(envOutsideRoot(ok.replace('CARGO_HOME=V:\\ffw', 'CARGO_HOME=C:\\Users\\x'), 'V:\\ffw')!, /CARGO_HOME/);
  assert.match(envOutsideRoot(ok.replace('CARGO_HOME=V:\\ffw\\', 'CARGO_HOME=V:\\ffw\\..\\'), 'V:\\ffw')!, /CARGO_HOME/);
  assert.match(envOutsideRoot(ok.replace('CARGO_HOME=V:\\ffw', 'CARGO_HOME=V:\\ffwx'), 'V:\\ffw')!, /CARGO_HOME/);
  assert.match(envOutsideRoot(ok.replace(/RUSTUP_HOME=.*$/, ''), 'V:\\ffw')!, /no RUSTUP_HOME/);
});

const SCRIPT = '# the installer\r\n';
const sha = (t: string) => createHash('sha256').update(Buffer.from(t, 'utf8')).digest('hex');

/** Fake hands: the "script" writes .path and .env into the target as the real one does; calls are recorded. */
type FakeOpts = Omit<Partial<RunnerAdoptDeps>, 'listenerRoots' | 'stageCheck' | 'deleteFiles'> & {
  /** The worker-copy delete; deleteFinal by path by default. */
  deleteFiles?: RunnerAdoptDeps['deleteFiles'];
  /** icacls reads this folder Low (or cannot read it): <root>\ffu-runners ('home') or the installer's stage ('stage'). */
  stageRefuses?: 'home' | 'stage';
  /** Each run's staged script path and what its stage held then. */
  staged?: { script: string; held: string[] }[];
  listenAfter?: number;
  scriptCode?: number;
  listeningIn?: string[];
  taskThere?: boolean;
  /** schtasks' listing: its exit code and output, instead of the usual list. */
  taskList?: { code: number; out: string };
  /** schtasks /delete answers this exit code instead of 0 (w7876). */
  deleteCode?: number;
  /** After a failed /delete, the next listing: 'none' (no rows, which is no answer), 'gone', or the task still there (default). */
  listAfterDelete?: 'none' | 'gone' | 'partial';
  /** After the installer ran, listings exit 1 with rows that miss the task, as a listing cut off part way would (w7876). */
  listAfterScript?: 'partial';
  /** More listener folders for the census (listeningIn's are in it too); 'throw' when the processes cannot be read. */
  roots?: string[] | 'throw';
  /** listening() throws from this look on (0-based), as a census error after the task started. */
  listeningThrowsAt?: number;
  /** schtasks /run's answer, instead of exit 0. */
  runAnswer?: { code: number; out: string };
  /** After the installer: make <root>/ffu-runners read-only, so removing the new folder fails. */
  lockHome?: boolean;
  /** false: the installer failed before it made the task, so the listing never shows it. */
  taskMadeByScript?: boolean;
  /** schtasks /query /xml's exit code (default 0). */
  xmlCode?: number;
  /** The installer's output when scriptCode is not 0 (default: boom). */
  scriptOut?: string;
  /** The folder the task's action names (default: the target). */
  taskFolder?: string;
  /** The task's action without quotes round the folder, as Windows PowerShell 5.1's installer stores it (w7772). */
  taskBare?: boolean;
  /** From this listing on (0-based) a task of the name is listed: one made by hand while the adopt runs. */
  taskAppearsAt?: number;
  /** The installer timed out: runScript answers so (its tree ended), after making its task when taskMadeByScript allows. */
  runTimedOut?: string;
  /** With runTimedOut: whether the tree's end was confirmed (default true). */
  runEnded?: boolean;
  /** The helper (winRunnerAdopt.cs) could not be built. */
  helperFails?: boolean;
};

/** schtasks /query /fo csv /nh as Windows prints it: a blank line, then one row per task and trigger. */
const TASKS = ['', '"\\FF Factory daemon","N/A","Running"', '"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"', ''].join('\r\n');

function fakeDeps(root: string, o: FakeOpts = {}) {
  const calls: string[] = [];
  let looks = 0;
  let made = false;
  let lists = 0;
  let deleteFailed = false;
  let deletedWhileTarget: boolean | undefined;
  // a clock that moves only by the fake sleep: a wait that loops (the listener poll) ends at once, never a busy spin
  let clock = 0;
  const d: RunnerAdoptDeps = {
    machine: 'lothlaptop',
    root,
    // the adoption's own steps, tested as they were before w8413 banned CI runners there (the ban: its own test below)
    noCi: () => undefined,
    expectSha: sha(SCRIPT),
    fetchScript: async (tok) => {
      calls.push(`fetch ${tok ?? '-'}`);
      return { text: SCRIPT };
    },
    runScript: async (script, labels, name, env) => {
      o.staged?.push({ script, held: fs.readdirSync(path.dirname(script)).sort() });
      calls.push(`run ${path.basename(script)} ${labels} ${name} prio=${env.FFU_RUNNER_TASK_PRIORITY} skip=${env.FFU_RUNNER_SKIP_CONFIG} nostart=${env.FFU_RUNNER_NO_START} logon=${env.FFU_RUNNER_LOGON_TASK} noreplace=${env.FFU_RUNNER_NO_REPLACE_TASK}`);
      const dir = path.join(env.FF_WORKER_ROOT, 'ffu-runners', name);
      fs.writeFileSync(path.join(dir, '.path'), `${env.CARGO_HOME}\\bin;C:\\Program Files\\Git\\bin;C:\\Windows`);
      fs.writeFileSync(path.join(dir, '.env'), [`CARGO_HOME=${env.CARGO_HOME}`, `RUSTUP_HOME=${env.RUSTUP_HOME}`, ...['TEMP', 'TMP', 'TMPDIR'].map((k) => `${k}=${dir}\\_tmp`), 'DOTNET_EnableDiagnostics=0', ''].join('\r\n'));
      made = true;
      const code = o.scriptCode ?? 0;
      if (o.lockHome) fs.chmodSync(path.dirname(dir), 0o555);
      if (o.runTimedOut) return { code: -1, out: 'rustup: downloading', timedOut: o.runTimedOut, ended: o.runEnded ?? true };
      return { code, out: code === 0 ? `zip ok\nOK: ${name} (registered before) installed` : (o.scriptOut ?? 'boom') };
    },
    task: async (verb, name) => {
      calls.push(`task ${verb} ${name}`);
      if (verb === 'run' && o.runAnswer) return o.runAnswer;
      if (verb === 'list') {
        if (o.taskList) return o.taskList;
        if (deleteFailed && o.listAfterDelete === 'none') return { code: 0, out: '' };
        if (deleteFailed && o.listAfterDelete === 'gone') return { code: 0, out: TASKS };
        if (deleteFailed && o.listAfterDelete === 'partial') return { code: 1, out: TASKS };
        if (made && o.listAfterScript === 'partial') return { code: 1, out: TASKS };
        // the installer makes the task: from its run on it is listed, unless it failed before (taskMadeByScript false)
        const there = o.taskThere || (o.taskAppearsAt !== undefined && lists >= o.taskAppearsAt) || (made && o.taskMadeByScript !== false);
        lists++;
        return { code: 0, out: there ? `${TASKS}"\\${name.toUpperCase()}","N/A","Ready"\r\n` : TASKS };
      }
      if (verb === 'xml' && o.xmlCode) return { code: o.xmlCode, out: 'ERROR: Access is denied.' };
      if (verb === 'xml') return { code: 0, out: `<Exec><Command>conhost.exe</Command><Arguments>--headless cmd.exe /c cd /d ${o.taskBare ? '' : '&quot;'}${o.taskFolder ?? path.join(root, 'ffu-runners', name)}${o.taskBare ? '' : '&quot;'} &amp;&amp; run.cmd</Arguments></Exec>` };
      if (verb === 'delete') deletedWhileTarget = fs.existsSync(path.join(root, 'ffu-runners', name));
      if (verb === 'delete' && o.deleteCode) {
        deleteFailed = true;
        return { code: o.deleteCode, out: 'ERROR: Access is denied.' };
      }
      return { code: 0, out: '' };
    },
    listening: async (dir) => {
      if ((o.listeningIn ?? []).includes(dir)) return true;
      if (!dir.startsWith(path.join(root, 'ffu-runners'))) return false;
      if (o.listeningThrowsAt !== undefined && looks >= o.listeningThrowsAt) throw new Error('process census failed');
      return o.listenAfter !== undefined && looks++ >= o.listenAfter;
    },
    stageCheck: async (dir) => {
      const n = path.basename(dir).startsWith('runner-adopt-') ? 'runner-adopt-*' : path.basename(dir);
      calls.push(`stage ${n}`);
      if (o.stageRefuses && n.startsWith(o.stageRefuses === 'home' ? 'ffu-runners' : 'runner-adopt-')) throw new Error(`the staging folder ${dir} is labelled Low, so a worker could write the copy before it starts`);
    },
    listenerRoots: async () => {
      if (o.roots === 'throw') throw new Error('Get-CimInstance failed');
      return [...(o.listeningIn ?? []), ...(o.roots ?? [])].map((r) => r.replaceAll('\\', '/'));
    },
    python: () => ({ dir: path.join(root, 'tools', 'python'), why: 'stamped' }),
    log: (l) => calls.push(`log ${l}`),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    helperReady: async () => !o.helperFails,
    deleteFiles: async (dir, want, files) => deleteFinal(dir, want, files),
    ...o,
  };
  return { d, calls, deletedWhileTarget: () => deletedWhileTarget };
}

test('adopt copies only the registration, runs the pinned installer, writes the profile .env, starts it, then drops the source registration', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { listenAfter: 2 });
    const r = await new RunnerAdopt(d).adopt(NAME, "Lothsahn's orchestrator for w7650", 'vault-token');
    assert.equal(r.state, 'adopted', r.text);
    assert.ok(r.ok);
    assert.deepEqual(
      calls.filter((c) => !c.startsWith('log')),
      [`task list ${NAME}`, 'fetch vault-token', 'stage ffu-runners', 'stage runner-adopt-*', `task list ${NAME}`, `run install-ffu-runner.ps1 ffu,ffu-gpu ${NAME} prio=7 skip=1 nostart=1 logon=1 noreplace=1`, `task run ${NAME}`],
    );
    // w7725: the installer's fresh stage is gone after the run
    assert.deepEqual(fs.readdirSync(path.join(root, 'tmp-daemon')), []);
    assert.deepEqual(fs.readdirSync(target).sort(), ['.credentials', '.credentials_rsaparams', '.env', '.path', '.runner']);
    assert.deepEqual(fs.readFileSync(path.join(target, '.credentials_rsaparams')), DPAPI);
    const env = fs.readFileSync(path.join(target, '.env'), 'utf8');
    for (const [k, v] of ADOPT_PROFILES.lothlaptop.env) assert.ok(env.includes(`\r\n${k}=${v}\r\n`), k);
    assert.ok(env.includes(`\r\nPATH=${path.join(root, 'tools', 'python')};${path.join(root, 'ffu-runners', 'cargo')}\\bin;`));
    assert.ok(env.includes('DOTNET_EnableDiagnostics=0'));
    // The worker's copy of the key is gone; its other files stay.
    assert.deepEqual(fs.readdirSync(source), ['run.cmd']);
    assert.match(r.text, /registration files in .* were deleted/);
    // Asked again: it runs there already, so it is refused and nothing is done.
    const second = fakeDeps(root, { listenAfter: 0 });
    const again = await new RunnerAdopt(second.d).adopt(NAME, 'again');
    assert.equal(again.state, 'already', again.text);
    assert.equal(again.ok, false);
    assert.match(again.text, /a runner listens there: refused, nothing was changed/);
    assert.deepEqual(second.calls.filter((c) => !c.startsWith('log')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fetched installer whose SHA-256 is not the pinned one is never run and nothing is made', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { expectSha: undefined });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed');
    assert.match(r.text, new RegExp(`not the pinned ${ADOPT_SCRIPT.sha256}`));
    assert.ok(!calls.some((c) => c.startsWith('run ') || c.startsWith('task run') || c.startsWith('task delete')));
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed installer removes the new folder and its task and keeps the source registration', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { scriptCode: 1 });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed');
    assert.match(r.text, /exit 1.*was removed and its task deleted/);
    assert.ok(calls.includes(`task delete ${NAME}`));
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no listener after the wait keeps the new folder and the source registration', async () => {
  const { root, source, target } = makeRoot();
  try {
    let t = 0;
    const { d } = fakeDeps(root, { now: () => (t += 60_000) });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed');
    assert.match(r.text, /no listener ran there/);
    assert.ok(fs.existsSync(path.join(target, '.runner')));
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refusals: no profile, a listener in the source, a target nobody runs, no registration, a bad registration', async () => {
  const { root, source, target } = makeRoot();
  try {
    const run = async (o: FakeOpts) => {
      const { d, calls } = fakeDeps(root, o);
      const r = await new RunnerAdopt(d).adopt(NAME, 'w');
      assert.ok(!calls.some((c) => c.startsWith('fetch') || c.startsWith('run ')), r.text);
      return r;
    };
    assert.match((await run({ machine: 'beast' })).text, /beast has no runner profile/);
    assert.equal(RunnerAdopt.offered('beast'), false);
    // w8413: lothlaptop has a profile but runs no CI runner, so it offers no adoption
    assert.equal(RunnerAdopt.offered('lothlaptop'), false);
    assert.equal(RunnerAdopt.offered('constructor'), false);
    // w8413: the daemon's own ban (no noCi override) refuses lothlaptop before anything is fetched, run or copied
    {
      const { d, calls } = fakeDeps(root);
      const r = await new RunnerAdopt({ ...d, noCi: undefined }).adopt(NAME, 'w');
      assert.equal(r.state, 'refused');
      assert.match(r.text, /lothlaptop runs no CI runner .*LothLaptop takes no build or test work.*: ffu-lothlaptop-1 is not adopted/);
      assert.ok(!calls.some((c) => !c.startsWith('log ')), calls.join('; '));
    }
    const inSource = await run({ listeningIn: [source] });
    assert.equal(inSource.state, 'refused');
    assert.match(inSource.text, /listens in .*end it first/);
    const bad = await new RunnerAdopt(fakeDeps(root).d).adopt('ffu-x;calc', 'w');
    assert.equal(bad.state, 'refused');

    fs.writeFileSync(path.join(source, '.runner'), runnerJson({ serverUrl: 'https://evil.example/' }));
    assert.match((await run({})).text, /server/);
    fs.writeFileSync(path.join(source, '.runner'), runnerJson());

    fs.mkdirSync(target, { recursive: true });
    const there = await run({});
    assert.equal(there.state, 'already');
    assert.equal(there.ok, false);
    assert.match(there.text, /exists already and no runner listens there: refused, nothing was changed/);
    fs.rmSync(target, { recursive: true });

    fs.rmSync(source, { recursive: true });
    assert.match((await run({})).text, /no registered/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Every file under dir with its bytes and mtime, to show a call changed nothing. */
function snapshot(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const p = path.join(e.parentPath, e.name);
      return `${path.relative(dir, p)} ${fs.statSync(p).mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    })
    .sort();
}

test('a runner installed by hand and running (LothLaptop, 2026-12-02) is refused, and neither its folder nor the worker copy is touched', async () => {
  const { root, source, target } = makeRoot();
  try {
    // As lothsahn's finish-lothlaptop.ps1 left it: the registration and the install in <root>/ffu-runners/<name>, the worker's
    // copy still in its sandbox, the listener up.
    fs.mkdirSync(target, { recursive: true });
    for (const f of fs.readdirSync(source)) fs.copyFileSync(path.join(source, f), path.join(target, f));
    fs.writeFileSync(path.join(target, '.env'), 'WGPU_ADAPTER_NAME=NVIDIA\r\n');
    fs.mkdirSync(path.join(target, '_work'));
    fs.writeFileSync(path.join(target, '_work', 'job.log'), 'running');
    const before = { target: snapshot(target), source: snapshot(source) };
    const { d, calls } = fakeDeps(root, { listeningIn: [target] });
    const r = await new RunnerAdopt(d).adopt(NAME, "Lothsahn's orchestrator for w7650", 'vault-token');
    assert.equal(r.ok, false);
    assert.equal(r.state, 'already');
    assert.equal(r.text, `${NAME} is installed in ${target} already and a runner listens there: refused, nothing was changed`);
    assert.deepEqual(calls.filter((c) => !c.startsWith('log')), [], 'no fetch, no installer, no task call');
    assert.deepEqual(snapshot(target), before.target);
    assert.deepEqual(snapshot(source), before.source);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a scheduled task of the runner's name that exists already (a runner from another folder) is refused before anything is made", async () => {
  const { root, source, target } = makeRoot();
  try {
    const before = snapshot(source);
    const { d, calls } = fakeDeps(root, { taskThere: true });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w', 'vault-token');
    assert.equal(r.ok, false);
    assert.equal(r.state, 'already');
    assert.match(r.text, /scheduled task ffu-lothlaptop-1 exists already .*: refused, nothing was changed/);
    assert.deepEqual(calls.filter((c) => !c.startsWith('log')), [`task list ${NAME}`], 'no fetch, no installer, no delete');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(snapshot(source), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a runner of that name listening from a third folder (by folder name or by its .runner) is refused before anything is made', async () => {
  const { root, source, target } = makeRoot();
  try {
    const before = snapshot(source);
    const byName = path.join(root, 'elsewhere', NAME);
    const byRunner = path.join(root, 'elsewhere', 'actions-runner');
    fs.mkdirSync(byRunner, { recursive: true });
    fs.writeFileSync(path.join(byRunner, '.runner'), runnerJson()); // with the BOM the runner writes
    const other = path.join(root, 'elsewhere', 'ffu-other');
    for (const r of [byName, byRunner]) {
      const { d, calls } = fakeDeps(root, { roots: [other, r] });
      const res = await new RunnerAdopt(d).adopt(NAME, 'w', 'vault-token');
      assert.equal(res.ok, false);
      assert.equal(res.state, 'already', res.text);
      assert.match(res.text, /listens from .*elsewhere.* already: refused, nothing was changed/);
      assert.deepEqual(calls.filter((c) => !c.startsWith('log')), [], 'no task call, no fetch, no installer');
    }
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(snapshot(source), before);
    assert.equal(runsAs(other, NAME), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a census or a task listing that cannot be read refuses (fails closed), nothing made', async () => {
  const { root, source, target } = makeRoot();
  try {
    const cases: FakeOpts[] = [
      { roots: 'throw' },
      { taskList: { code: 1, out: 'ERROR: Access is denied.' } },
      { taskList: { code: -1, out: 'timed out' } },
      { taskList: { code: 0, out: '' } },
      { taskList: { code: 0, out: 'INFO: There are no scheduled tasks presently available at your access level.' } },
    ];
    for (const o of cases) {
      const { d, calls } = fakeDeps(root, o);
      const r = await new RunnerAdopt(d).adopt(NAME, 'w', 'vault-token');
      assert.equal(r.state, 'refused', JSON.stringify(o));
      assert.match(r.text, /could not be listed.*refused, nothing was changed/);
      assert.ok(!calls.some((c) => c.startsWith('fetch') || c.startsWith('run ') || c.startsWith('task run') || c.startsWith('task delete')), r.text);
      assert.equal(fs.existsSync(target), false);
    }
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an error after the task started keeps the folder and the task (no undo once a runner may run)', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { listeningThrowsAt: 0 });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w', 'vault-token');
    assert.equal(r.state, 'failed');
    assert.match(r.text, /started .*process census failed; the folder and the task are kept/);
    assert.ok(calls.includes(`task run ${NAME}`));
    assert.ok(!calls.includes(`task delete ${NAME}`));
    assert.ok(fs.existsSync(path.join(target, '.runner')));
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskListed reads schtasks CSV rows, any case, and calls an empty listing no answer', () => {
  assert.deepEqual(taskListed(`${TASKS}"\\Ffu-Lothlaptop-1","N/A","Ready"`, NAME), { listed: true, there: true });
  assert.deepEqual(taskListed(TASKS, NAME), { listed: true, there: false });
  assert.deepEqual(taskListed(`${TASKS}"\\${NAME}-old","N/A","Ready"`, NAME), { listed: true, there: false });
  assert.deepEqual(taskListed(`${TASKS}"\\sub\\${NAME}","N/A","Ready"`, NAME), { listed: true, there: false });
  assert.deepEqual(taskListed('', NAME), { listed: false, there: false });
});

test('a /run that answers an error or times out keeps the folder and the task (the runner may have started)', async () => {
  for (const answer of [{ code: -1, out: 'timed out' }, { code: 1, out: 'ERROR: late' }]) {
    const { root, source, target } = makeRoot();
    try {
      // no listener ever shows: the process list may be stale and a listener takes seconds, so this is still kept
      const { d, calls } = fakeDeps(root, { runAnswer: answer });
      const r = await new RunnerAdopt(d).adopt(NAME, 'w', 'vault-token');
      assert.equal(r.state, 'failed', r.text);
      assert.ok(fs.existsSync(path.join(target, '.runner')), r.text);
      assert.ok(!calls.includes(`task delete ${NAME}`), r.text);
      assert.match(r.text, /may have started anyway, so .* kept/);
      assert.equal(fs.readdirSync(source).length, 4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('the undo deletes only a task that is there and names the target, before the folder, and says so honestly', async () => {
  const cases: { o: FakeOpts; del: boolean; text: RegExp }[] = [
    { o: { scriptCode: 1 }, del: true, text: /was removed and its task deleted/ },
    // the action as Windows PowerShell 5.1's installer stores it, quotes dropped: still this install's (review of #1890)
    { o: { scriptCode: 1, taskBare: true }, del: true, text: /was removed and its task deleted/ },
    { o: { scriptCode: 1, taskBare: true, taskFolder: 'X' }, del: false, text: /not this install's/ },
    { o: { scriptCode: 2, taskMadeByScript: false }, del: false, text: /was removed, and the registration stays/ },
    { o: { scriptCode: 1, taskFolder: 'V:\\elsewhere\\ffu-lothlaptop-1' }, del: false, text: /a task .* does not name .*was kept \(not this install's, so not deleted: leave it to whoever made it.*; \S+ was removed, and the registration stays in \S+$/ },
    // its action could not be read: kept, and the answer says to delete it only if it names the target
    { o: { scriptCode: 1, xmlCode: 1 }, del: false, text: /the clean-up left a task \S+ whose action could not be read \(schtasks exit 1\), so it was not deleted: remove it by hand before asking again \(a task only if its action names \S+, since it may be a person's; a new ask is refused while a task \S+ is there\); the registration stays in \S+$/ },
    // w7876: a /delete that failed counts as done only when a listing that answered shows the task gone
    {
      o: { scriptCode: 1, deleteCode: 1, listAfterDelete: 'none' },
      del: true,
      text: /the clean-up left its task \S+ \(schtasks \/delete exit 1, and the tasks could not be listed again\): remove it by hand before asking again \(a task only if its action names \S+, since it may be a person's; a new ask is refused while a task \S+ is there\); the registration stays in \S+$/,
    },
    { o: { scriptCode: 1, deleteCode: 1 }, del: true, text: /the clean-up left its task \S+ \(schtasks \/delete exit 1\): remove it by hand before asking again \(a task only if/ },
    // a listing with rows that exits non-zero is no answer either: neither after the delete nor before it (w7876)
    { o: { scriptCode: 1, deleteCode: 1, listAfterDelete: 'partial' }, del: true, text: /the clean-up left its task \S+ \(schtasks \/delete exit 1, and the tasks could not be listed again\): remove it by hand/ },
    { o: { scriptCode: 1, listAfterScript: 'partial' }, del: false, text: /the clean-up left perhaps a task \S+ \(the tasks could not be listed, schtasks exit 1\): remove it by hand before asking again \(a task only if its action names \S+, since it may be a person's; a new ask is refused while a task \S+ is there\); the registration stays in \S+$/ },
    { o: { scriptCode: 1, deleteCode: 1, listAfterDelete: 'gone' }, del: true, text: /was removed and its task deleted, and the registration stays in \S+, so it can be asked again$/ },
    { o: { scriptCode: 1, taskFolder: 'X' }, del: false, text: /not this install's/ },
    // w7772: a person made the task after the last listing; the installer (FFU_RUNNER_NO_REPLACE_TASK) kept it and stopped
    {
      o: { scriptCode: 1, taskFolder: 'D:\\by-hand\\ffu-lothlaptop-1', scriptOut: `schtasks /create ${NAME} failed (1), so nothing of the task was changed (FFU_RUNNER_NO_REPLACE_TASK=1; a task of that name may be there already): WARNING: ...` },
      del: false,
      text: /the installer failed \(exit 1\): schtasks \/create \S+ failed \(1\), so nothing of the task was changed.*; a task .* does not name .* was kept \(not this install's/,
    },
  ];
  for (const c of cases) {
    const { root, source, target } = makeRoot();
    try {
      const o: FakeOpts = c.o.taskFolder === 'X' ? { ...c.o, taskFolder: `${path.join(root, 'ffu-runners', NAME)}-old` } : c.o;
      const { d, calls, deletedWhileTarget } = fakeDeps(root, o);
      const r = await new RunnerAdopt(d).adopt(NAME, 'w');
      assert.equal(r.state, 'failed');
      assert.equal(calls.includes(`task delete ${NAME}`), c.del, r.text);
      if (c.del) assert.equal(deletedWhileTarget(), true, 'the task goes before the folder');
      assert.match(r.text, c.text);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.readdirSync(source).length, 4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('namesFolder finds the installer action for the folder, any case and slash, quoted or not, and no other folder', () => {
  const dir = 'V:\\ffw\\ffu-runners\\ffu-x';
  const xml = '<Arguments>--headless cmd.exe /c cd /d &quot;V:\\ffw\\ffu-runners\\ffu-x&quot; &amp;&amp; run.cmd</Arguments>';
  assert.equal(namesFolder(xml, 'v:/ffw/ffu-runners/ffu-x'), true);
  assert.equal(namesFolder(xml, 'V:\\ffw\\ffu-runners\\ffu'), false);
  assert.equal(namesFolder(xml.replace('ffu-x&quot;', 'ffu-x-old&quot;'), dir), false);
  assert.equal(namesFolder('', 'V:\\'), false);
  // as Windows PowerShell 5.1's installer stores it (quotes dropped), and with plain quotes or a trailing slash
  const bare = `<Arguments>--headless cmd.exe /c cd /d ${dir} &amp;&amp; run.cmd</Arguments>`;
  assert.equal(namesFolder(bare, dir), true);
  assert.equal(namesFolder(`<Arguments>cd /d "${dir}\\" && run.cmd</Arguments>`, dir), true);
  // only at the end of an <Arguments> element (review of #1890)
  assert.equal(namesFolder(`<Description>cd /d ${dir} &amp;&amp; run.cmd</Description><Arguments>/c other.cmd</Arguments>`, dir), false);
  assert.equal(namesFolder(bare.replace('run.cmd', 'run.cmd.bak'), dir), false);
  assert.equal(namesFolder(bare.replace('run.cmd', 'run.cmd &amp;&amp; del x'), dir), false);
  assert.equal(namesFolder(`cd /d ${dir} && run.cmd`, dir), false, 'no <Arguments> element');
  // a person's copy whose name starts with the folder's (review of #1890), quoted or not
  for (const other of [`${dir} - Copy`, `${dir} old`, `${dir}-old`, `${dir}\\sub`]) {
    assert.equal(namesFolder(xml.replace(`${dir}&quot;`, `${other}&quot;`), dir), false, other);
    assert.equal(namesFolder(bare.replace(`${dir} `, `${other} `), dir), false, other);
  }
  // the folder anywhere but in the installer's action
  assert.equal(namesFolder(`<Arguments>cmd /c echo ${dir} &amp;&amp; run.cmd</Arguments>`, dir), false);
});

// lockHome locks the folder with chmod, which Windows ignores, so the clean-up removes it there (w8914: the nightly
// whole-suite run).
test('a clean-up that cannot remove the folder still deletes the task first and names what it left', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { scriptCode: 1, lockHome: true });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed');
    assert.ok(calls.includes(`task delete ${NAME}`));
    assert.match(r.text, /the clean-up left .*ffu-lothlaptop-1 \(.*\): remove it by hand/);
    assert.ok(fs.existsSync(target));
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.chmodSync(path.join(root, 'ffu-runners'), 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7772: a kept task is never among what the clean-up left, when the folder is left too', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const { root, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { scriptCode: 1, lockHome: true, taskFolder: 'D:\\by-hand\\ffu-lothlaptop-1' });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed');
    assert.equal(calls.includes(`task delete ${NAME}`), false);
    assert.match(r.text, /; a task \S+ that does not name .* was kept \(not this install's.*; the clean-up left .*ffu-lothlaptop-1 \(.*\): remove it by hand/);
    assert.doesNotMatch(r.text.slice(r.text.indexOf('the clean-up left')), /a task/);
    assert.ok(fs.existsSync(target));
  } finally {
    fs.chmodSync(path.join(root, 'ffu-runners'), 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7705 F3: a task that appears before the installer runs stops it, and the undo leaves that task alone', async () => {
  const { root, source, target } = makeRoot();
  try {
    // the first listing is clean, the second (just before the installer) lists a task made by hand meanwhile
    const { d, calls } = fakeDeps(root, { taskAppearsAt: 1, taskFolder: 'V:\\hand\\ffu-lothlaptop-1' });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed', r.text);
    assert.match(r.text, /appeared while the registration was copied.*; a new ask is refused while the task \S+ is there$/);
    assert.doesNotMatch(r.text, /asked again/);
    const acts = calls.filter((c) => !c.startsWith('log'));
    assert.deepEqual(acts, [`task list ${NAME}`, 'fetch -', 'stage ffu-runners', 'stage runner-adopt-*', `task list ${NAME}`], 'no installer, no xml look, no delete');
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7876: a relative worker root, or one with a "." or ".." part or a doubled separator, is refused before anything is written', async () => {
  const { root, source, target } = makeRoot();
  try {
    for (const odd of [`${root}${path.sep}x${path.sep}..`, `${root}${path.sep}.`, root.replace(path.sep, `${path.sep}${path.sep}`), 'ffw']) {
      const { d, calls } = fakeDeps(root);
      const r = await new RunnerAdopt({ ...d, root: odd }).adopt(NAME, 'w');
      assert.equal(r.state, 'refused', odd);
      // the whole reason, word for word (w7876)
      const why = String.raw`is not a plain path on a drive letter, so it is refused: a relative root names another folder for the scheduled task than for the daemon; \ffw may name another drive's folder; a share or a \\?\ device path is one the task's cd /d may not enter, and a runner there is one the listener check cannot place, which stops every later adopt; and a "." or ".." part or a doubled separator stays in the task's action, so this install's own task would read as another's. Set the root as a plain path on a drive letter (V:\ffw) first`;
      assert.equal(r.text, `the worker root ${odd} ${why}`);
      assert.doesNotMatch(r.text, /[\x00-\x1f]/, 'no control characters (an unescaped "\\f" in the template)');
      assert.deepEqual(calls.filter((c) => !c.startsWith('log ')), []);
    }
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
    // a trailing separator is plain
    const { d } = fakeDeps(root);
    assert.notEqual((await new RunnerAdopt({ ...d, root: `${root}${path.sep}` }).adopt(NAME, 'w')).state, 'refused');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7876: plainRoot on Windows paths: drive roots, trailing separators; not relative, drive-less, a share or device path, ".", ".." or a doubled separator inside', () => {
  for (const ok of ['V:\\ffw', 'F:\\ffw', 'v:\\FFW', 'V:\\ffw\\', 'V:\\ffw\\\\', 'V:/ffw/', 'V:\\', 'D:\\work\\ffw', 'D:/work/ffw'])
    assert.equal(plainRoot(ok, path.win32), true, ok);
  for (const odd of ['V:\\a\\..\\ffw', 'V:\\.\\ffw', 'V:\\ffw\\.', 'V:\\ffw\\x\\..', 'V:\\\\ffw', 'V:\\a\\\\ffw', '\\\\srv\\share\\\\ffw', 'V:', '.', '.\\', '..', '..\\ffw', 'ffw', 'V:ffw', 'V:..\\ffw', '\\ffw', '/ffw', '\\\\srv\\share', '\\\\srv\\share\\ffw', '//srv/share/ffw', '\\\\?\\V:\\ffw', '\\\\.\\V:\\ffw', '\\\\?\\UNC\\srv\\share\\ffw'])
    assert.equal(plainRoot(odd, path.win32), false, odd);
});

test('w7705 F3: a second listing that is no answer stops the installer too (fails closed)', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root);
    let n = 0;
    const task = d.task;
    d.task = async (verb, name) => (verb === 'list' && n++ === 1 ? { code: 1, out: 'ERROR: busy' } : task(verb, name));
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed', r.text);
    assert.match(r.text, /could not be listed again before the installer \(schtasks exit 1\)/);
    // whether a task is there is not known, so the answer promises no new ask (w7876)
    assert.match(r.text, /; whether a task \S+ is there is not known, and a new ask is refused while one is$/);
    assert.doesNotMatch(r.text, /asked again/);
    assert.ok(!calls.some((c) => c.startsWith('run ')), 'the installer never ran');
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7705 F4: a Runner.Listener whose command line was not readable makes the census unknown, and the adopt refuses', async () => {
  const known = { pid: 10, ppid: 1, cmd: '"V:\\ffw\\ffu-runners\\ffu-a\\bin\\Runner.Listener.exe" run --startuptype service', name: 'Runner.Listener.exe' };
  assert.deepEqual(adoptListenerRoots([known, { pid: 11, ppid: 1, cmd: 'cmd.exe /c x', name: 'cmd.exe' }]), ['V:/ffw/ffu-runners/ffu-a']);
  // parseWinProcs gives the name as the command line when CIM could not read it (elevated, another user's, a service's)
  for (const blind of [
    { pid: 12, ppid: 1, cmd: 'Runner.Listener.exe', name: 'Runner.Listener.exe' },
    { pid: 13, ppid: 1, cmd: '', name: 'Runner.Listener.exe' },
    { pid: 14, ppid: 1, cmd: 'Runner.Listener' },
  ]) {
    assert.throws(() => adoptListenerRoots([known, blind]), new RegExp(`pid ${blind.pid}.*unknown`));
  }
  // a worker or another program naming a listener in its arguments is not a blind listener
  assert.deepEqual(adoptListenerRoots([known, { pid: 15, ppid: 1, cmd: 'powershell -c Get-Process Runner.Listener', name: 'powershell.exe' }]).length, 1);
  // review S3: a listener started by a relative or \\?\ path gives a root that cannot be placed, so it is blind too
  for (const cmd of ['.\\bin\\Runner.Listener.exe run', '..\\ffu-x\\bin\\Runner.Listener.exe run', '"\\\\?\\V:\\ffw\\ffu-runners\\ffu-x\\bin\\Runner.Listener.exe" run'])
    assert.throws(() => adoptListenerRoots([known, { pid: 21, ppid: 1, cmd, name: 'Runner.Listener.exe' }]), /pid 21.*unknown/, cmd);
  // a UNC root (the census reads it as /host/share/r) cannot be placed either
  assert.throws(() => adoptListenerRoots([{ pid: 22, ppid: 1, cmd: '\\\\host\\share\\r\\bin\\Runner.Listener.exe run', name: 'Runner.Listener.exe' }]), /pid 22/);

  const { root, source } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root);
    d.listenerRoots = async () => adoptListenerRoots([{ pid: 12, ppid: 1, cmd: 'Runner.Listener.exe', name: 'Runner.Listener.exe' }]);
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'refused', r.text);
    assert.match(r.text, /could not be listed .*could not be read.*refused, nothing was changed/);
    assert.deepEqual(calls.filter((c) => !c.startsWith('log')), [], 'no task call, no fetch, no installer');
    assert.equal(fs.existsSync(path.join(root, 'ffu-runners', NAME)), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7705 F5: at the timeout the whole tree is ended before the run is aborted, and the answer says so', { timeout: 30_000 }, async () => {
  const order: string[] = [];
  const r = await runKillingTree({
    timeoutMs: 20,
    start: (signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          order.push('abort');
          resolve({ code: 1, out: 'killed' });
        });
      }),
    findPid: async () => {
      order.push('find');
      return 4242;
    },
    killTree: async (pid) => {
      order.push(`kill ${pid}`);
      return { code: 0 };
    },
  });
  assert.deepEqual(order, ['find', 'kill 4242', 'abort']);
  assert.equal(r.code, -1);
  assert.match(r.timedOut ?? '', /process tree \(powershell pid 4242\) was ended/);
  assert.equal(r.ended, true);

  // no pid found, or a kill that fails: still aborted and said, and the end is not confirmed
  const onAbort = (s: AbortSignal) => new Promise<{ code: number; out: string }>((res) => s.addEventListener('abort', () => res({ code: 1, out: '' })));
  const r2 = await runKillingTree({ timeoutMs: 5, start: onAbort, findPid: async () => undefined, killTree: async () => ({ code: 0 }) });
  assert.match(r2.timedOut ?? '', /could not be found/);
  assert.equal(r2.ended, false);
  const r3 = await runKillingTree({ timeoutMs: 5, start: onAbort, findPid: async () => 7, killTree: async () => ({ code: 128 }) });
  assert.match(r3.timedOut ?? '', /taskkill \/T \/F \/PID 7 answered 128/);
  assert.equal(r3.ended, false);
  // a run that ends in time is answered as it is, and nothing is killed
  let killed = false;
  const r4 = await runKillingTree({ timeoutMs: 10_000, start: async () => ({ code: 0, out: 'OK: x' }), findPid: async () => 1, killTree: async () => ((killed = true), { code: 0 }) });
  assert.deepEqual(r4, { code: 0, out: 'OK: x' });
  assert.equal(killed, false);
});

test('w7705 F5 (review M1): a run that never answers its abort is let go after the grace, unconfirmed', { timeout: 30_000 }, async () => {
  // an abort after powershell exited does nothing, and execFile waits for every holder of its pipes
  const t0 = Date.now();
  const r = await runKillingTree({ timeoutMs: 5, graceMs: 30, start: () => new Promise(() => undefined), findPid: async () => 9, killTree: async () => ({ code: 0 }) });
  assert.ok(Date.now() - t0 < 2000, 'answered by timeout + grace');
  assert.equal(r.ended, false);
  assert.match(r.timedOut ?? '', /was ended, and the run did not answer within 0\.03 s of its abort/);
});

test('w7705 F5 (review S1): a run that ends while its pid is looked up is answered as it is, and nothing is killed', { timeout: 30_000 }, async () => {
  let finish: (v: { code: number; out: string }) => void = () => undefined;
  let killed = false;
  const r = await runKillingTree({
    timeoutMs: 5,
    start: () => new Promise((res) => (finish = res)),
    findPid: async () => {
      finish({ code: 0, out: 'OK: late' });
      await new Promise((res) => setTimeout(res, 5));
      return 9;
    },
    killTree: async () => ((killed = true), { code: 0 }),
  });
  assert.deepEqual(r, { code: 0, out: 'OK: late' });
  assert.equal(killed, false);
});

test('w7705 F5: scriptPid finds only the daemon\'s own powershell running the staged script', () => {
  const script = 'V:\\ffw\\tmp-daemon\\runner-adopt\\install-ffu-runner.ps1';
  const ps = (pid: number, ppid: number, file: string) => ({ pid, ppid, cmd: `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -File ${file} ffu-windows -Name ffu-x`, name: 'powershell.exe' });
  assert.equal(scriptPid([ps(5, 99, script), ps(6, 100, script)], script, 100), 6);
  assert.equal(scriptPid([ps(5, 100, 'V:\\ffw\\sandboxes\\x\\install-ffu-runner.ps1')], script, 100), undefined);
  assert.equal(scriptPid([ps(6, 100, script.toUpperCase().replace(/\\/g, '/'))], script, 100), 6);
  assert.equal(scriptPid([{ pid: 7, ppid: 100, cmd: `notepad.exe ${script}`, name: 'notepad.exe' }], script, 100), undefined);
});

test('w7705 F5: an installer that timed out is undone, and the answer names the timeout and how its tree ended', { timeout: 30_000 }, async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { runTimedOut: 'its process tree (powershell pid 9) was ended', taskMadeByScript: false });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed', r.text);
    assert.match(r.text, /the installer timed out after \d+ min \(its process tree \(powershell pid 9\) was ended\)/);
    assert.match(r.text, /was removed, and the registration stays/);
    assert.ok(!calls.includes(`task delete ${NAME}`));
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7705 F5 (review S2): an installer whose end is not confirmed keeps its folder and any task, and says so', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { runTimedOut: 'taskkill /T /F /PID 9 answered 128', runEnded: false, taskMadeByScript: false });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed', r.text);
    assert.match(r.text, /timed out after \d+ min \(taskkill \/T \/F \/PID 9 answered 128\).*may still be running, so .* were kept/);
    assert.equal(calls.filter((c) => c.startsWith('task ')).length, 2, 'no listing or delete after the run');
    assert.ok(fs.existsSync(target));
    assert.equal(fs.readdirSync(source).length, 4);
    // its stage is its TEMP: kept with the rest, and named
    assert.equal(fs.readdirSync(path.join(root, 'tmp-daemon')).length, 1);
    assert.match(r.text, /its stage .*runner-adopt-/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7725 item 1: deleteFinal checks each file\'s final path just before its delete, and stops at a junction or link swapped in', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-del-'));
  try {
    const mk = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ['.runner', '.credentials', '.credentials_rsaparams']) fs.writeFileSync(path.join(dir, f), f);
    };
    const src = path.join(root, 'sb', 'w', 'ffu-runners', 'r');
    const files = ['.runner', '.credentials', '.credentials_rsaparams'];
    // plain: all deleted
    mk(src);
    assert.deepEqual(deleteFinal(src, fs.realpathSync.native(src), files), { gone: files });
    // the folder above swapped for a link to another folder holding the same files after the first delete
    mk(src);
    const want = fs.realpathSync.native(src);
    const other = path.join(root, 'other', 'ffu-runners', 'r');
    mk(other);
    const r = deleteFinal(src, want, files, (file) => {
      if (file !== '.credentials') return;
      fs.renameSync(path.join(root, 'sb', 'w'), path.join(root, 'sb', 'w-moved'));
      fs.symlinkSync(path.join(root, 'other'), path.join(root, 'sb', 'w'), 'dir');
    });
    assert.deepEqual(r.gone, ['.runner']);
    assert.match(r.stopped ?? '', /is .*other.* now, not /);
    assert.deepEqual(fs.readdirSync(other).sort(), files.slice().sort(), 'nothing deleted in the other folder');
    // a file swapped for a link to a file elsewhere: stopped, the elsewhere file kept
    const src2 = path.join(root, 'sb2', 'r');
    mk(src2);
    const outside = path.join(root, 'outside.key');
    fs.writeFileSync(outside, 'keep');
    const r2 = deleteFinal(src2, fs.realpathSync.native(src2), files, (file) => {
      if (file === '.credentials_rsaparams') {
        fs.unlinkSync(path.join(src2, file));
        fs.symlinkSync(outside, path.join(src2, file));
      }
    });
    assert.deepEqual(r2.gone, ['.runner', '.credentials']);
    assert.match(r2.stopped ?? '', /outside\.key now/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
    // a second hard link is not deleted
    const src3 = path.join(root, 'sb3', 'r');
    mk(src3);
    fs.linkSync(path.join(src3, '.runner'), path.join(root, 'hard'));
    const r3 = deleteFinal(src3, fs.realpathSync.native(src3), files);
    assert.deepEqual(r3.gone, []);
    assert.match(r3.stopped ?? '', /one link/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7725 item 2: readPlainFile reads only the file it looked at: a link or another file swapped in before the open is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-read-'));
  try {
    const p = path.join(root, '.credentials');
    const elsewhere = path.join(root, 'elsewhere');
    fs.writeFileSync(p, 'mine');
    fs.writeFileSync(elsewhere, 'not mine');
    assert.equal(readPlainFile(p).bytes?.toString(), 'mine');
    // swapped for a link after the look: the open follows it, and the handle is another file
    const r = readPlainFile(p, () => {
      fs.unlinkSync(p);
      fs.symlinkSync(elsewhere, p);
    });
    assert.equal(r.bytes, undefined);
    assert.match(r.why ?? '', /replaced while it was read/);
    // swapped for another plain file (a rename over it)
    fs.unlinkSync(p);
    fs.writeFileSync(p, 'mine');
    const other = path.join(root, 'other');
    fs.writeFileSync(other, 'other');
    const r2 = readPlainFile(p, () => fs.renameSync(other, p));
    assert.equal(r2.bytes, undefined);
    assert.match(r2.why ?? '', /replaced/);
    // a link at the look is refused as before, and nothing is opened
    fs.symlinkSync(elsewhere, path.join(root, 'link'));
    let opened = false;
    assert.match(readPlainFile(path.join(root, 'link'), () => (opened = true)).why ?? '', /not a plain file/);
    assert.equal(opened, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7725 items 3 and 4: <root>\\ffu-runners labelled Low, or a link, is refused before anything is installed', async () => {
  const { root, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { stageRefuses: 'home' });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'refused', r.text);
    assert.match(r.text, /ffu-runners is labelled Low.*refused, nothing was installed/);
    assert.ok(!calls.some((c) => c.startsWith('run ') || c === 'stage runner-adopt-*'));
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(root, 'tmp-daemon')), false, 'no stage made');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const m = makeRoot();
  try {
    const away = path.join(m.root, 'away');
    fs.mkdirSync(away);
    fs.symlinkSync(away, path.join(m.root, 'ffu-runners'), 'dir');
    const { d, calls } = fakeDeps(m.root);
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'refused', r.text);
    assert.match(r.text, /ffu-runners is not a plain folder/);
    assert.ok(!calls.some((c) => c.startsWith('stage ') || c.startsWith('run ')));
    assert.deepEqual(fs.readdirSync(away), []);
  } finally {
    fs.rmSync(m.root, { recursive: true, force: true });
  }
});

test('w7725 item 3: each run stages the installer in a fresh folder, checked, holding only it, and removed after', async () => {
  const { root, target } = makeRoot();
  try {
    // a planted grant-runner-task.ps1 in the old fixed stage is never beside the installer
    const old = path.join(root, 'tmp-daemon', 'runner-adopt');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'grant-runner-task.ps1'), 'planted');
    const staged: { script: string; held: string[] }[] = [];
    const first = fakeDeps(root, { scriptCode: 1, staged });
    assert.equal((await new RunnerAdopt(first.d).adopt(NAME, 'w')).state, 'failed');
    const second = fakeDeps(root, { scriptCode: 1, staged });
    assert.equal((await new RunnerAdopt(second.d).adopt(NAME, 'w')).state, 'failed');
    assert.equal(staged.length, 2);
    assert.notEqual(path.dirname(staged[0].script), path.dirname(staged[1].script));
    for (const s of staged) {
      assert.match(path.basename(path.dirname(s.script)), /^runner-adopt-/);
      assert.deepEqual(s.held, ['install-ffu-runner.ps1', 'tmp']);
      assert.equal(fs.existsSync(path.dirname(s.script)), false, 'removed after the run');
    }
    assert.deepEqual(fs.readdirSync(path.join(root, 'tmp-daemon')), ['runner-adopt'], 'only the old folder, untouched');
    // a stage icacls reads Low: refused, the stage removed, nothing installed
    const low = fakeDeps(root, { stageRefuses: 'stage' });
    const r = await new RunnerAdopt(low.d).adopt(NAME, 'w');
    assert.equal(r.state, 'refused', r.text);
    assert.match(r.text, /runner-adopt-.* is labelled Low.*nothing was installed/);
    assert.ok(!low.calls.some((c) => c.startsWith('run ')));
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tmp-daemon')), ['runner-adopt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7725 item 5: the installer\'s PATH is Windows\' own folders and Git first, then only the daemon\'s checked folders', async () => {
  const kept = new Set(['D:\\tools\\node', 'C:\\Program Files\\GitHub CLI', 'V:\\ffw\\tools\\python']);
  const asked: string[] = [];
  const r = await adoptPath({
    sys: 'C:\\Windows',
    programFiles: 'C:\\Program Files',
    daemonPath: [
      'C:\\Windows\\system32',
      'D:\\tools\\node',
      'd:\\TOOLS\\node\\',
      '.\\bin',
      'bin',
      '\\\\host\\share',
      'V:\\ffw\\tools\\..\\sandboxes',
      'V:\\ffw\\tmp\\low',
      '"C:\\quoted"',
      '%USERPROFILE%\\bin',
      'C:\\Program Files\\GitHub CLI',
      'E:\\throws',
      '',
      'V:\\ffw\\tools\\python',
    ].join(';'),
    problem: async (d) => {
      asked.push(d);
      if (d === 'E:\\throws') throw new Error('icacls');
      return kept.has(d) ? undefined : `${d} is labelled Low`;
    },
  });
  assert.deepEqual(r.value.split(';'), [
    'C:\\Windows\\System32',
    'C:\\Windows',
    'C:\\Windows\\System32\\Wbem',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
    'C:\\Program Files\\Git\\cmd',
    'D:\\tools\\node',
    'C:\\Program Files\\GitHub CLI',
    'V:\\ffw\\tools\\python',
  ]);
  assert.deepEqual(r.dropped.map((x) => x.dir), ['.\\bin', 'bin', '\\\\host\\share', 'V:\\ffw\\tools\\..\\sandboxes', 'V:\\ffw\\tmp\\low', '"C:\\quoted"', '%USERPROFILE%\\bin', 'E:\\throws']);
  // w7768 item 4: each with why
  assert.deepEqual(
    r.dropped.map((x) => x.why),
    [
      'not a folder on a drive (C:\\...)',
      'not a folder on a drive (C:\\...)',
      'not a folder on a drive (C:\\...)',
      'it has a .. in it',
      'V:\\ffw\\tmp\\low is labelled Low',
      'not a folder on a drive (C:\\...)',
      'not a folder on a drive (C:\\...)',
      'it could not be checked (icacls)',
    ],
  );
  const q = await adoptPath({ sys: 'C:\\Windows', programFiles: 'C:\\Program Files', daemonPath: 'C:\\a"b;C:\\100%', problem: async () => undefined });
  assert.deepEqual(q.dropped, [
    { dir: 'C:\\a"b', why: 'it has a quote or a % in it' },
    { dir: 'C:\\100%', why: 'it has a quote or a % in it' },
  ]);
  // only drive-rooted folders are asked about, each once
  assert.deepEqual(asked, ['D:\\tools\\node', 'V:\\ffw\\tmp\\low', 'C:\\Program Files\\GitHub CLI', 'E:\\throws', 'V:\\ffw\\tools\\python']);
});

test('w7725 item 8: schtasks output that came as UTF-16 or with a BOM reads as its text', () => {
  const dir = 'V:\\ffw\\ffu-runners\\ffu-x';
  const csv = `\r\n"\\FF Factory daemon","N/A","Running"\r\n"\\ffu-x","N/A","Ready"\r\n`;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>\r\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\r\n  <Actions Context="Author">\r\n    <Exec>\r\n      <Command>conhost.exe</Command>\r\n      <Arguments>--headless cmd.exe /c cd /d "${dir}" &amp;&amp; run.cmd</Arguments>\r\n    </Exec>\r\n  </Actions>\r\n</Task>\r\n`;
  // what execFile's UTF-8 decoding makes of UTF-16LE with its BOM, of UTF-8 with a BOM, and of plain text
  const asUtf8 = (t: string, enc: 'utf16le' | 'utf8') => Buffer.concat([enc === 'utf16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(t, enc)]).toString('utf8');
  for (const [what, c, x] of [
    ['UTF-16LE', asUtf8(csv, 'utf16le'), asUtf8(xml, 'utf16le')],
    ['UTF-8 BOM', asUtf8(csv, 'utf8'), asUtf8(xml, 'utf8')],
    ['plain', csv, xml],
  ]) {
    if (what === 'UTF-16LE') assert.equal(namesFolder(x, dir), false, 'undecoded UTF-16 does not match');
    assert.deepEqual(taskListed(schtasksText(c), 'ffu-x'), { listed: true, there: true }, what);
    assert.ok(namesFolder(schtasksText(x), dir), what);
    assert.equal(namesFolder(schtasksText(x), 'V:\\ffw\\ffu-runners\\ffu'), false, what);
  }
});

test('w7705 nit: envOutsideRoot reads the last value of a key, any case, as the runner does', () => {
  const ok = ['TEMP', 'TMP', 'TMPDIR'].map((k) => `${k}=V:\\ffw\\ffu-runners\\${NAME}\\_tmp`).concat(['CARGO_HOME=V:\\ffw\\ffu-runners\\cargo', 'RUSTUP_HOME=V:\\ffw\\ffu-runners\\rustup']).join('\r\n');
  assert.equal(lastEnvValue('TEMP=a\r\ntemp=b\r\nTEMP=c\r\nTemp=d\r\n', 'TEMP'), 'd');
  assert.equal(lastEnvValue('X=1', 'TEMP'), undefined);
  // a lone CR ends a line for the runner too, so a value hidden after one is still seen
  assert.equal(lastEnvValue('TEMP=V:\\ffw\\t\rTEMP=C:\\x', 'TEMP'), 'C:\\x');
  // a later line (another spelling) that points outside wins, so it is caught
  assert.match(envOutsideRoot(`${ok}\r\ncargo_home=C:\\Users\\x\\.cargo`, 'V:\\ffw')!, /CARGO_HOME \(C:\\Users/);
  // an earlier outside value overridden by a later inside one is what the runner uses: fine
  assert.equal(envOutsideRoot(`Temp=C:\\Temp\r\n${ok}`, 'V:\\ffw'), undefined);
});

test('w7705 nit: the caller\'s why reaches the daemon log on one line, its control characters as spaces', async () => {
  assert.equal(logSafe('a\nb\r\x1b[31mc\u2028d\x7f'), 'a b  [31mc d ');
  const { root } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { taskThere: true });
    await new RunnerAdopt(d).adopt(NAME, 'w7650\nrunner adopt: ffu-x: adopted: forged');
    const logs = calls.filter((c) => c.startsWith('log '));
    assert.equal(logs.length, 1);
    assert.ok(!/[\r\n]/.test(logs[0]), logs[0]);
    assert.match(logs[0], /\(w7650 runner adopt: ffu-x: adopted: forged\): already:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  // review S5: the answer's own text (a refusal quoting a file, an installer's lone-CR progress) is on the one line too
  const r2 = makeRoot();
  try {
    const { d, calls } = fakeDeps(r2.root);
    d.listenerRoots = async () => {
      throw new Error('quoted\rrunner adopt: ffu-y: adopted: forged');
    };
    await new RunnerAdopt(d).adopt(NAME, 'w');
    const logs = calls.filter((c) => c.startsWith('log '));
    assert.equal(logs.length, 1);
    assert.ok(!/[\r\n]/.test(logs[0]), logs[0]);
  } finally {
    fs.rmSync(r2.root, { recursive: true, force: true });
  }
});

test('w7705 nit: no adopt profile with a priority other than 4 is on a machine runnerPriority enforces Normal on', () => {
  for (const [machine, p] of Object.entries(ADOPT_PROFILES)) {
    if (p.priority !== 4) assert.ok(!RUNNER_PRIORITY_ENFORCE.has(machine), `${machine}'s task runs at ${p.priority}, but runnerPriority.ts would raise it to Normal`);
  }
});

test('review of #1850: the worker copy is deleted through the deps\' deleteFiles (by handle on Windows), and its stop is answered', async () => {
  const { root, source } = makeRoot();
  try {
    const asked: string[][] = [];
    const { d } = fakeDeps(root, {
      listenAfter: 2,
      deleteFiles: async (dir, want, files) => {
        asked.push([dir, want, ...files]);
        return { gone: ['.runner'], stopped: '.credentials is not a plain file with one link now' };
      },
    });
    const r = await new RunnerAdopt(d).adopt('ffu-lothlaptop-1', 'w7725 test');
    assert.equal(r.state, 'adopted', r.text);
    assert.equal(asked.length, 1);
    assert.equal(asked[0][0], source);
    assert.equal(asked[0][1], path.join(fs.realpathSync.native(path.join(root, 'sandboxes')), path.relative(path.join(root, 'sandboxes'), source)));
    assert.deepEqual(asked[0].slice(2).sort(), ['.credentials', '.credentials_rsaparams', '.runner']);
    assert.match(r.text, /deleting .* registration stopped after \.runner: \.credentials is not a plain file/);
    // nothing was deleted by path behind the deps' back
    assert.deepEqual(fs.readdirSync(source).filter((f) => f.startsWith('.')).sort(), ['.credentials', '.credentials_rsaparams', '.runner']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review of #1850: the Windows helper\'s delete and kill answers are read strictly, and an unbuilt helper deletes and kills nothing', async () => {
  const files = ['.runner', '.credentials'];
  assert.deepEqual(parseDeleteAnswer({ code: 0, stdout: 'gone .runner\r\ngone .credentials\r\n', stderr: '' }, files), { gone: files });
  assert.deepEqual(parseDeleteAnswer({ code: 0, stdout: 'gone .runner\r\nstopped .credentials: is C:\\x\\.credentials now, not V:\\w\\.credentials\r\n', stderr: '' }, files), {
    gone: ['.runner'],
    stopped: '.credentials is C:\\x\\.credentials now, not V:\\w\\.credentials',
  });
  // out of order, unnamed, or a failed exit: stopped at the first file not named gone
  assert.match(parseDeleteAnswer({ code: 0, stdout: 'gone .credentials\n', stderr: '' }, files).stopped ?? '', /answered "gone \.credentials"/);
  assert.deepEqual(parseDeleteAnswer({ code: 0, stdout: 'gone .runner\n', stderr: '' }, files), { gone: ['.runner'], stopped: 'the delete helper did not name .credentials' });
  assert.match(parseDeleteAnswer({ code: 2, stdout: '', stderr: 'usage' }, files).stopped ?? '', /ended with 2 \(usage\)/);
  assert.deepEqual(parseKillAnswer({ code: 0, stdout: 'killed 0\r\n', stderr: '' }), { code: 0 });
  assert.deepEqual(parseKillAnswer({ code: 0, stdout: 'killed 128\r\n', stderr: '' }), { code: 128 });
  assert.deepEqual(parseKillAnswer({ code: 0, stdout: 'notours pid 9 is another program now: notepad.exe\r\n', stderr: '' }), { code: -2, why: 'nothing was ended: pid 9 is another program now: notepad.exe' });
  assert.equal(parseKillAnswer({ code: 1, stdout: 'killed 0', stderr: '' }).code, -3);
  assert.deepEqual(await winDeleteFiles(() => undefined)('d', 'w', files), { gone: [], stopped: 'the delete helper could not be built (the daemon log says why), so nothing was deleted' });
  assert.deepEqual(await winDeleteFiles(() => { throw new Error('never built for no files'); })('d', 'w', []), { gone: [] });
  const k = await winKillTree(() => undefined, 'x.ps1', 1)(9);
  assert.equal(k.code, -3);
  // runKillingTree names the helper's why, and a kill that was not proved is never "ended"
  const onAbort = (signal: AbortSignal) => new Promise<{ code: number; out: string }>((res) => signal.addEventListener('abort', () => res({ code: 1, out: '' })));
  const r = await runKillingTree({ timeoutMs: 5, start: onAbort, findPid: async () => 9, killTree: async () => ({ code: -2, why: 'nothing was ended: pid 9 is another program now' }) });
  assert.match(r.timedOut ?? '', /^nothing was ended: pid 9 is another program now$/);
  assert.equal(r.ended, false);
});

test('review of #1850: a PATH folder below Medium, under one, or a link in or to such a place, is left out', async () => {
  const med = 'BUILTIN\\Administrators:(F)';
  const low = 'X Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)';
  const labels = new Map<string, string>([
    ['D:\\', med],
    ['D:\\tools', med],
    ['D:\\tools\\bin', med],
    ['D:\\low', low],
    ['D:\\low\\kept-medium', med],
    ['D:\\untrusted', 'X Mandatory Label\\Untrusted Mandatory Level:(OI)(CI)(NW)'],
    ['D:\\low\\link', med],
    ['D:\\safe', med],
    ['D:\\safe\\link', med],
    ['D:\\safe\\tolow', med],
    ['D:\\lowgp', low],
    ['D:\\lowgp\\p', med],
    ['D:\\lowgp\\p\\link', med],
    ['D:\\linked', med],
    ['D:\\linked\\inner', med],
  ]);
  const real = new Map<string, string>([
    ['D:\\low\\link', 'D:\\tools\\bin'],
    ['D:\\safe\\link', 'D:\\tools\\bin'],
    ['D:\\safe\\tolow', 'D:\\low\\kept-medium'],
    ['D:\\lowgp\\p\\link', 'D:\\tools\\bin'],
    ['D:\\linked\\inner', 'D:\\tools\\bin'],
    ['D:\\linked', 'D:\\tools'],
  ]);
  const asked: string[] = [];
  const exec: Exec = async (c, a) => {
    asked.push(`${c} ${a.join(' ')}`);
    const out = labels.get(a[0]);
    return out === undefined ? { code: 5, stdout: '', stderr: 'Access is denied.' } : { code: 0, stdout: out, stderr: '' };
  };
  const fsx = {
    stat: (p: string) => ({ isDirectory: () => p !== 'D:\\tools\\file' }),
    lstat: (p: string) => ({ isSymbolicLink: () => real.has(p) }),
    realpath: (p: string) => real.get(p) ?? p,
  };
  const keep = (d: string) => keepPathEntry(d, exec, fsx);
  assert.equal(await keep('D:\\tools\\bin'), true);
  assert.equal(await keep('D:\\'), true, 'a drive root');
  assert.equal(await keep('D:\\low'), false, 'Low');
  assert.equal(await keep('D:\\untrusted'), false, 'Untrusted');
  assert.equal(await keep('D:\\low\\kept-medium'), false, 'a Medium folder in a Low one can be renamed away (w6101)');
  assert.equal(await keep('D:\\tools\\unreadable'), false, 'icacls cannot read it');
  assert.equal(await keep('D:\\tools\\file'), false, 'not a folder');
  assert.equal(await keep('D:\\low\\link'), false, 'a link in a Low folder can be retargeted');
  assert.equal(await keep('D:\\low\\link\\'), false, 'a trailing slash is the same link');
  assert.equal(await keep('D:\\lowgp\\p\\link'), false, 'a link whose grandparent is Low');
  assert.equal(await keep('D:\\linked\\inner'), false, 'a link in a linked folder');
  assert.equal(await keep('D:\\safe\\tolow'), false, 'a link to a Medium folder inside a Low one');
  assert.equal(await keep('D:\\safe\\link'), true, 'a link in a Medium chain, to a Medium chain');
  assert.ok(asked.every((x) => x.startsWith('icacls ')));
  // one PATH's entries share icacls' answers
  const cache = new Map<string, Promise<string | undefined>>();
  asked.length = 0;
  await keepPathEntry('D:\\tools\\bin', exec, fsx, cache);
  await keepPathEntry('D:\\tools', exec, fsx, cache);
  assert.deepEqual(asked, ['icacls D:\\tools\\bin', 'icacls D:\\tools', 'icacls D:\\']);
  // w7768 item 4: why each is left out, for the daemon log
  const why = (d: string) => pathEntryProblem(d, exec, fsx);
  assert.equal(await why('D:\\tools\\bin'), undefined);
  assert.equal(await why('D:\\low\\kept-medium'), 'D:\\low is labelled Low');
  assert.equal(await why('D:\\untrusted'), 'D:\\untrusted is labelled Untrusted');
  assert.match((await why('D:\\tools\\unreadable'))!, /^icacls could not read D:\\tools\\unreadable \(exit 5: Access is denied\.\)$/);
  assert.equal(await why('D:\\tools\\file'), 'D:\\tools\\file is not a folder');
  assert.equal(await why('D:\\linked\\inner'), 'D:\\linked is a link or junction');
  assert.equal(await why('D:\\safe\\tolow'), 'it links to D:\\low\\kept-medium, and D:\\low is labelled Low');
  const gone = { ...fsx, stat: () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); } };
  assert.equal(await pathEntryProblem('D:\\gone', exec, gone), 'D:\\gone could not be read (ENOENT)');
});

test('w7768 item 4: each PATH entry left out is its own log line with why, safe for the log, at most 40', () => {
  const lines = droppedPathLines(NAME, [
    { dir: 'D:\\low', why: 'D:\\low is labelled Low' },
    { dir: 'D:\\x\nfake line', why: 'it could not be checked (a\u2028b)' },
  ]);
  assert.deepEqual(lines, [
    `runner adopt: ${NAME}: the installer's PATH leaves out D:\\low: D:\\low is labelled Low`,
    `runner adopt: ${NAME}: the installer's PATH leaves out D:\\x fake line: it could not be checked (a b)`,
  ]);
  const many = droppedPathLines(NAME, Array.from({ length: 45 }, (_, i) => ({ dir: `D:\\${i}`, why: 'gone' })));
  assert.equal(many.length, 41);
  assert.equal(many[40], `runner adopt: ${NAME}: and 5 more PATH entries left out`);
});

test('w7768 item 2: the daemon logs a refused message through logSafe, so a key with a line break in it stays on one line', () => {
  const problem = runnerAdoptMsgProblem({ type: 'ffu_runner_adopt', id: 'x', name: NAME, 'a\nrunner adopt: adopted ffu-x': 1 })!;
  assert.match(problem, /\n/, 'the problem names the key as sent');
  const line = adoptRefusedLine(problem);
  assert.doesNotMatch(line, /[\r\n\u2028\u2029]/);
  assert.match(line, /^runner adopt: refused: ffu_runner_adopt takes no a runner adopt: adopted ffu-x/);
  // the daemon's ffu_runner_adopt case logs that line, not the raw text
  const daemon = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  assert.ok(daemon.includes('log(adoptRefusedLine(text));'));
  assert.ok(!daemon.includes('log(`runner adopt: refused: ${text}`)'));
});

test('w7768 item 6: the installer run gets Windows\' own variables only, never the daemon\'s switches, tokens or PSModulePath', () => {
  const env = {
    SYSTEMROOT: 'C:\\Windows',
    windir: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERPROFILE: 'C:\\Users\\loth',
    LOCALAPPDATA: 'C:\\Users\\loth\\AppData\\Local',
    FFU_RUNNER_OUTSIDE_ROOT: '1',
    FFU_RUNNER_GROUP: 'other',
    FFU_RUNNER_TOKEN: 'secret',
    RUSTUP_DIST_SERVER: 'https://example.invalid',
    CARGO_HOME: 'C:\\cargo',
    PSModulePath: 'D:\\low\\modules',
    GH_TOKEN: 'secret',
    HTTPS_PROXY: 'http://proxy.invalid',
    Path: 'C:\\Windows',
    TEMP: 'C:\\tmp',
    NODE_OPTIONS: '--require x',
  };
  assert.deepEqual(adoptBaseEnv(env), {
    SYSTEMROOT: 'C:\\Windows',
    windir: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERPROFILE: 'C:\\Users\\loth',
    LOCALAPPDATA: 'C:\\Users\\loth\\AppData\\Local',
  });
  // review of #1874: the machine's own module analysis cache goes on; the run sets PSModulePath itself
  assert.deepEqual(adoptBaseEnv({ PSModuleAnalysisCachePath: 'C:\\cache\\ModuleAnalysisCache', PSModulePath: 'D:\\low' }), { PSModuleAnalysisCachePath: 'C:\\cache\\ModuleAnalysisCache' });
  assert.equal(adoptModulePath('C:\\Windows'), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  // nothing the installer reads as a switch is on the list
  for (const k of ADOPT_ENV_KEYS) assert.doesNotMatch(k, /^(FFU_|FF_|CARGO|RUSTUP|PATH$|TEMP$|TMP$|PSModulePath$)/i, k);
});

test('w7768 item 5: the daemon always asks the helper for its POSIX delete, never the test-only delete-old', async () => {
  const asked: string[][] = [];
  const del = winDeleteFiles(
    () => 'C:\\ffw\\app\\bin\\ffrunneradopt-0123456789ab.exe',
    async (cmd, args) => {
      asked.push([cmd, ...args]);
      return { code: 0, stdout: args.slice(3).map((f) => `gone ${f}\r\n`).join(''), stderr: '' };
    },
  );
  assert.deepEqual(await del('V:\\ffw\\r', 'V:\\ffw\\r', ['.runner', '.credentials']), { gone: ['.runner', '.credentials'] });
  assert.deepEqual(asked, [['C:\\ffw\\app\\bin\\ffrunneradopt-0123456789ab.exe', 'delete', 'V:\\ffw\\r', 'V:\\ffw\\r', '.runner', '.credentials']]);
  const src = fs.readFileSync(path.join(import.meta.dirname, 'runnerAdopt.ts'), 'utf8');
  assert.ok(!/'delete-old'/.test(src), 'no daemon path names the fallback verb');
  // and no file is asked of a helper that is not there
  assert.deepEqual(await winDeleteFiles(() => undefined, async () => assert.fail('ran'))('V:\\r', 'V:\\r', ['.runner']), {
    gone: [],
    stopped: 'the delete helper could not be built (the daemon log says why), so nothing was deleted',
  });
});

test('w7768 item 1 (review of #1874): a csc that fails with its errors on stdout has them in the answer', { skip: process.platform === 'win32' }, async () => {
  const r = await cscOffThread('/bin/sh', ['-c', 'echo "x.cs(1,10): error CS1002: ; expected"; exit 1'], { cwd: os.tmpdir(), timeoutMs: 30_000 });
  assert.equal(r.status, 1);
  assert.match(r.out, /error CS1002/, r.out);
  const both = await cscOffThread('/bin/sh', ['-c', 'echo out-line; echo err-line >&2; exit 2'], { cwd: os.tmpdir(), timeoutMs: 30_000 });
  assert.equal(both.status, 2);
  assert.match(both.out, /out-line[\s\S]*err-line/, both.out);
});

test('w7768 item 1 (review of #1874): a helper build that throws is not kept, and the next call builds again', async () => {
  const lines: string[] = [];
  let calls = 0;
  const answers: Array<() => Promise<string | undefined>> = [
    async () => {
      throw new Error('rm failed\nforged line');
    },
    async () => undefined,
    async () => 'C:\\ffw\\app\\bin\\ffrunneradopt-1.exe',
  ];
  const helper = onceHelper(() => answers[calls++](), (l) => lines.push(l));
  assert.equal(await helper(), undefined);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'), lines[0]);
  assert.match(lines[0], /the helper build threw: rm failed/);
  assert.equal(await helper(), undefined);
  assert.equal(await helper(), 'C:\\ffw\\app\\bin\\ffrunneradopt-1.exe');
  assert.equal(await helper(), 'C:\\ffw\\app\\bin\\ffrunneradopt-1.exe');
  assert.equal(calls, 3, 'a built exe is reused');
});

test('w7768 item 1 (review of #1874): a failed build whose .part.exe cannot be removed answers undefined, never throws', { skip: process.platform === 'win32' }, async () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'cshelper-fail-'));
  try {
    const src = path.join(app, 'h.cs');
    fs.writeFileSync(src, 'class P { static void Main() {} }');
    const hash = createHash('sha256').update(fs.readFileSync(src, 'utf8')).digest('hex').slice(0, 12);
    const part = path.join(app, 'bin', `h-${hash}.${process.pid}.part.exe`);
    // a folder in the .part.exe's place: rmSync without recursive throws on it, as on a file a scanner holds
    fs.mkdirSync(path.join(part, 'held'), { recursive: true });
    const lines: string[] = [];
    assert.equal(csHelper(app, src, 'h', 'test helper', (l) => lines.push(l), '/bin/false'), undefined);
    assert.ok(lines.some((l) => l.startsWith('test helper: could not remove')), lines.join('\n'));
    const fails = async () => ({ status: 1, out: 'x.cs(1,1): error CS0000' });
    assert.equal(await csHelperAsync(app, src, 'h', 'test helper', (l) => lines.push(l), 'csc', undefined, fails), undefined);
  } finally {
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test('w7768 item 3: the folders adopt checks are refused for a Low folder or a junction anywhere above them, up to the drive root', async () => {
  const labels = new Map<string, string>([
    ['V:\\', 'Medium'],
    ['V:\\ffw', 'Medium'],
    ['V:\\ffw\\ffu-runners', 'Medium'],
    ['V:\\ffw\\tmp-daemon', 'Medium'],
    ['V:\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', 'Medium'],
    ['V:\\low', 'Low'],
    ['V:\\low\\ffw', 'Medium'],
    ['V:\\low\\ffw\\ffu-runners', 'Medium'],
    ['V:\\low\\ffw\\tmp-daemon', 'Medium'],
    ['V:\\low\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', 'Medium'],
    ['V:\\j', 'Medium'],
    ['V:\\j\\ffw', 'Medium'],
    ['V:\\j\\ffw\\tmp-daemon', 'Medium'],
    ['V:\\j\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', 'Medium'],
  ]);
  const exec: Exec = async (_c, args) => {
    const l = labels.get(args[0]);
    return l ? { code: 0, stdout: `${args[0]} BUILTIN\\Administrators:(F)\r\nMandatory Label\\${l} Mandatory Level:(OI)(CI)(NW)`, stderr: '' } : { code: 5, stdout: '', stderr: 'Access is denied.' };
  };
  const fsx = { stat: () => ({ isDirectory: () => true }), lstat: (p: string) => ({ isSymbolicLink: () => p === 'V:\\j' }), realpath: (p: string) => p };
  // the two folders adoptOnce checks (<root>\ffu-runners and its mkdtemp stage), under a clean root
  await runnerStageCheck('V:\\ffw\\ffu-runners', exec, fsx);
  await runnerStageCheck('V:\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', exec, fsx);
  // a root under a Low folder: both refused, naming the Low folder, though every folder below it reads Medium
  await assert.rejects(runnerStageCheck('V:\\low\\ffw\\ffu-runners', exec, fsx), /V:\\low is labelled Low/);
  await assert.rejects(runnerStageCheck('V:\\low\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', exec, fsx), /V:\\low is labelled Low/);
  // a root under a junction: refused, naming it
  await assert.rejects(runnerStageCheck('V:\\j\\ffw\\tmp-daemon\\runner-adopt-a1b2c3', exec, fsx), /V:\\j/);
});

test('w7768 item 1: a helper that cannot be built refuses before anything is fetched, staged or written', async () => {
  const { root, source, target } = makeRoot();
  try {
    const { d, calls } = fakeDeps(root, { helperFails: true });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w7768', 'vault-token');
    assert.equal(r.state, 'refused', r.text);
    assert.match(r.text, /helper .* could not be built .*nothing was installed/);
    assert.deepEqual(calls.filter((c) => !c.startsWith('log')), [`task list ${NAME}`]);
    assert.equal(fs.existsSync(path.join(root, 'ffu-runners')), false);
    assert.equal(fs.existsSync(path.join(root, 'tmp-daemon')), false);
    assert.equal(fs.existsSync(target), false);
    assert.ok(fs.existsSync(path.join(source, '.credentials')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7768 item 1: csHelperAsync builds once, by a child the event loop runs beside, and leaves nothing half-built', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cshelper-'));
  try {
    const src = path.join(dir, 'x.cs');
    fs.writeFileSync(src, 'class X {}');
    const logs: string[] = [];
    let runs = 0;
    const ok = async (_csc: string, args: string[]) => {
      runs++;
      const out = args.find((a) => a.startsWith('/out:'))!.slice(5);
      fs.writeFileSync(out, 'MZ');
      return { status: 0, out: '' };
    };
    const exe = await csHelperAsync(dir, src, 'fft', 'test', (l) => logs.push(l), 'csc.exe', undefined, ok);
    assert.match(path.basename(exe ?? ''), /^fft-[0-9a-f]{12}\.exe$/);
    assert.equal(await csHelperAsync(dir, src, 'fft', 'test', (l) => logs.push(l), 'csc.exe', undefined, ok), exe);
    assert.equal(runs, 1, 'an exe there already is not built again');
    fs.writeFileSync(src, 'class Y {}');
    const bad = async () => ({ status: 1, out: 'error CS1002: ; expected' });
    assert.equal(await csHelperAsync(dir, src, 'fft', 'test', (l) => logs.push(l), 'csc.exe', undefined, bad), undefined);
    assert.match(logs.join('\n'), /test: could not build: error CS1002/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'bin')), [path.basename(exe!)], 'no .part.exe or .cs left');
    // the default runner is a child process: timers fire while it runs (spawnSync would hold them until it ended)
    fs.writeFileSync(src, 'class Z {}');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      assert.equal(await csHelperAsync(dir, src, 'fft', 'test', (l) => logs.push(l), process.execPath), undefined);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks > 0, 'the event loop ran while csc did');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'bin')), [path.basename(exe!)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7959: an adopted runner registers ffu (and ffu-gpu where wanted), never the old OS labels, and leaves its OS to GitHub', () => {
  assert.equal(ADOPT_PROFILES.lothlaptop.labels, 'ffu,ffu-gpu');
  for (const [machine, p] of Object.entries(ADOPT_PROFILES)) {
    const labels = p.labels.split(',');
    assert.ok(labels.includes('ffu') || labels.includes('ffu-gpu'), `${machine} registers neither ffu nor ffu-gpu`);
    for (const old of ['ffu-windows', 'ffu-linux', 'ffu-macos', 'ffu-linux-biscuit']) assert.ok(!labels.includes(old), `${machine} registers ${old}`);
    // config.cmd adds self-hosted and the OS and architecture labels itself; naming them here would only duplicate them.
    for (const builtin of ['self-hosted', 'Windows', 'Linux', 'macOS', 'X64', 'ARM64']) assert.ok(!labels.includes(builtin), `${machine} names ${builtin}`);
  }
});
