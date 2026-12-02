import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNNER_PRIORITY_ENFORCE } from './runnerPriority.ts';
import {
  ADOPT_PROFILES,
  ADOPT_SCRIPT,
  RunnerAdopt,
  adoptListenerRoots,
  adoptedEnv,
  envOutsideRoot,
  findSources,
  lastEnvValue,
  logSafe,
  plainChain,
  readRegistrationFiles,
  registrationProblem,
  runnerAdoptMsgProblem,
  namesFolder,
  runKillingTree,
  runsAs,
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
type FakeOpts = Omit<Partial<RunnerAdoptDeps>, 'listenerRoots'> & {
  listenAfter?: number;
  scriptCode?: number;
  listeningIn?: string[];
  taskThere?: boolean;
  /** schtasks' listing: its exit code and output, instead of the usual list. */
  taskList?: { code: number; out: string };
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
  /** The folder the task's action names (default: the target). */
  taskFolder?: string;
  /** From this listing on (0-based) a task of the name is listed: one made by hand while the adopt runs. */
  taskAppearsAt?: number;
  /** The installer timed out: runScript answers so (its tree ended), after making its task when taskMadeByScript allows. */
  runTimedOut?: string;
  /** With runTimedOut: whether the tree's end was confirmed (default true). */
  runEnded?: boolean;
};

/** schtasks /query /fo csv /nh as Windows prints it: a blank line, then one row per task and trigger. */
const TASKS = ['', '"\\FF Factory daemon","N/A","Running"', '"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"', ''].join('\r\n');

function fakeDeps(root: string, o: FakeOpts = {}) {
  const calls: string[] = [];
  let looks = 0;
  let made = false;
  let lists = 0;
  let deletedWhileTarget: boolean | undefined;
  const d: RunnerAdoptDeps = {
    machine: 'lothlaptop',
    root,
    expectSha: sha(SCRIPT),
    fetchScript: async (tok) => {
      calls.push(`fetch ${tok ?? '-'}`);
      return { text: SCRIPT };
    },
    runScript: async (script, labels, name, env) => {
      calls.push(`run ${path.basename(script)} ${labels} ${name} prio=${env.FFU_RUNNER_TASK_PRIORITY} skip=${env.FFU_RUNNER_SKIP_CONFIG} nostart=${env.FFU_RUNNER_NO_START} logon=${env.FFU_RUNNER_LOGON_TASK}`);
      const dir = path.join(env.FF_WORKER_ROOT, 'ffu-runners', name);
      fs.writeFileSync(path.join(dir, '.path'), `${env.CARGO_HOME}\\bin;C:\\Program Files\\Git\\bin;C:\\Windows`);
      fs.writeFileSync(path.join(dir, '.env'), [`CARGO_HOME=${env.CARGO_HOME}`, `RUSTUP_HOME=${env.RUSTUP_HOME}`, ...['TEMP', 'TMP', 'TMPDIR'].map((k) => `${k}=${dir}\\_tmp`), 'DOTNET_EnableDiagnostics=0', ''].join('\r\n'));
      made = true;
      const code = o.scriptCode ?? 0;
      if (o.lockHome) fs.chmodSync(path.dirname(dir), 0o555);
      if (o.runTimedOut) return { code: -1, out: 'rustup: downloading', timedOut: o.runTimedOut, ended: o.runEnded ?? true };
      return { code, out: code === 0 ? `zip ok\nOK: ${name} (registered before) installed` : 'boom' };
    },
    task: async (verb, name) => {
      calls.push(`task ${verb} ${name}`);
      if (verb === 'run' && o.runAnswer) return o.runAnswer;
      if (verb === 'list') {
        if (o.taskList) return o.taskList;
        // the installer makes the task: from its run on it is listed, unless it failed before (taskMadeByScript false)
        const there = o.taskThere || (o.taskAppearsAt !== undefined && lists >= o.taskAppearsAt) || (made && o.taskMadeByScript !== false);
        lists++;
        return { code: 0, out: there ? `${TASKS}"\\${name.toUpperCase()}","N/A","Ready"\r\n` : TASKS };
      }
      if (verb === 'xml') return { code: 0, out: `<Exec><Command>conhost.exe</Command><Arguments>--headless cmd.exe /c cd /d &quot;${o.taskFolder ?? path.join(root, 'ffu-runners', name)}&quot; &amp;&amp; run.cmd</Arguments></Exec>` };
      if (verb === 'delete') deletedWhileTarget = fs.existsSync(path.join(root, 'ffu-runners', name));
      return { code: 0, out: '' };
    },
    listening: async (dir) => {
      if ((o.listeningIn ?? []).includes(dir)) return true;
      if (!dir.startsWith(path.join(root, 'ffu-runners'))) return false;
      if (o.listeningThrowsAt !== undefined && looks >= o.listeningThrowsAt) throw new Error('process census failed');
      return o.listenAfter !== undefined && looks++ >= o.listenAfter;
    },
    listenerRoots: async () => {
      if (o.roots === 'throw') throw new Error('Get-CimInstance failed');
      return [...(o.listeningIn ?? []), ...(o.roots ?? [])].map((r) => r.replaceAll('\\', '/'));
    },
    python: () => ({ dir: path.join(root, 'tools', 'python'), why: 'stamped' }),
    log: (l) => calls.push(`log ${l}`),
    sleep: async () => {},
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
      [`task list ${NAME}`, 'fetch vault-token', `task list ${NAME}`, `run install-ffu-runner.ps1 ffu-windows,ffu-gpu ${NAME} prio=7 skip=1 nostart=1 logon=1`, `task run ${NAME}`],
    );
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
    assert.equal(RunnerAdopt.offered('lothlaptop'), true);
    assert.equal(RunnerAdopt.offered('constructor'), false);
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
    { o: { scriptCode: 2, taskMadeByScript: false }, del: false, text: /was removed, and the registration stays/ },
    { o: { scriptCode: 1, taskFolder: 'V:\\elsewhere\\ffu-lothlaptop-1' }, del: false, text: /clean-up left a task .* does not name .*not this install's/ },
    { o: { scriptCode: 1, taskFolder: 'X' }, del: false, text: /not this install's/ },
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

test('namesFolder finds the folder in a task action, any case and slash, and not a longer folder', () => {
  const xml = '<Arguments>--headless cmd.exe /c cd /d &quot;V:\\ffw\\ffu-runners\\ffu-x&quot; &amp;&amp; run.cmd</Arguments>';
  assert.equal(namesFolder(xml, 'v:/ffw/ffu-runners/ffu-x'), true);
  assert.equal(namesFolder(xml, 'V:\\ffw\\ffu-runners\\ffu'), false);
  assert.equal(namesFolder(xml.replace('ffu-x&quot;', 'ffu-x-old&quot;'), 'V:\\ffw\\ffu-runners\\ffu-x'), false);
  assert.equal(namesFolder('', 'V:\\'), false);
});

test('a clean-up that cannot remove the folder still deletes the task first and names what it left', { skip: process.getuid?.() === 0 }, async () => {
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

test('w7705 F3: a task that appears before the installer runs stops it, and the undo leaves that task alone', async () => {
  const { root, source, target } = makeRoot();
  try {
    // the first listing is clean, the second (just before the installer) lists a task made by hand meanwhile
    const { d, calls } = fakeDeps(root, { taskAppearsAt: 1, taskFolder: 'V:\\hand\\ffu-lothlaptop-1' });
    const r = await new RunnerAdopt(d).adopt(NAME, 'w');
    assert.equal(r.state, 'failed', r.text);
    assert.match(r.text, /appeared while the registration was copied/);
    const acts = calls.filter((c) => !c.startsWith('log'));
    assert.deepEqual(acts, [`task list ${NAME}`, 'fetch -', `task list ${NAME}`], 'no installer, no xml look, no delete');
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readdirSync(source).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test('w7705 F5: at the timeout the whole tree is ended before the run is aborted, and the answer says so', async () => {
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

test('w7705 F5 (review M1): a run that never answers its abort is let go after the grace, unconfirmed', async () => {
  // an abort after powershell exited does nothing, and execFile waits for every holder of its pipes
  const t0 = Date.now();
  const r = await runKillingTree({ timeoutMs: 5, graceMs: 30, start: () => new Promise(() => undefined), findPid: async () => 9, killTree: async () => ({ code: 0 }) });
  assert.ok(Date.now() - t0 < 2000, 'answered by timeout + grace');
  assert.equal(r.ended, false);
  assert.match(r.timedOut ?? '', /was ended, and the run did not answer within 0\.03 s of its abort/);
});

test('w7705 F5 (review S1): a run that ends while its pid is looked up is answered as it is, and nothing is killed', async () => {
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

test('w7705 F5: an installer that timed out is undone, and the answer names the timeout and how its tree ended', async () => {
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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
