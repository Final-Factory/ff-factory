// w11616: the daemon starts the agents' own Git (`<root>\tools\git`, theirs to write) through the Low node only, or not at all.
// The levels this gives on a real Windows are measured in agentGitProbeWin.test.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from './daemon.ts';
import { windowsShimsDir } from './lowIntegrity.ts';
import { agentGitDir, agentGitStamp, gitBashPath, gitExePath } from '../server/agentGit.ts';
import { lowStart } from '../server/lowStart.ts';
import { tmpDir } from '../server/testTmp.ts';

type Start = (argv: string[]) => string[] | undefined;
interface Side {
  cfg: { workerIntegrity?: string; root?: string };
  low?: { git?: string };
  fence: { state: { state: string }; measured(m: { level?: string; why?: string }): void };
  slotMailbox: string;
  lowMakeAsync(exe: string): Promise<string | undefined>;
  agentGitStart(): Promise<Start>;
  checkMaxEventsFence(fence: string, argv: (file: string) => string[], env?: NodeJS.ProcessEnv): void;
  checkMaxEventsAtLow(git: string | undefined): Promise<void>;
  measureIntegrity(): Promise<void>;
}

const win = process.platform === 'win32';

/** A daemon with workers at Low, whose Low node is `node`, on what it takes for Windows. */
function daemon(t: TestContext, root: string, node: string | undefined): Side {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const d = Object.create(Daemon.prototype) as Side;
  const own = { cfg: { workerIntegrity: 'low', root }, slotMailbox: path.join(root, 'mail'), lowMakeAsync: async () => node };
  for (const [k, value] of Object.entries(own)) Object.defineProperty(d, k, { value, writable: true, configurable: true });
  return d;
}

/** The agents' Git as installed (any files do, with their stamp), and the unity-slot shim. */
function agentGit(root: string): string {
  const git = agentGitDir(root);
  const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const p of [gitExePath(git), gitBashPath(git), path.join(windowsShimsDir(root), 'unity-slot')]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, path.basename(p));
  }
  fs.writeFileSync(agentGitStamp(root), JSON.stringify({ version: '1', git: sha(gitExePath(git)), bash: sha(gitBashPath(git)) }));
  return git;
}

test('lowStart runs the program on its own stdio and ends as it did', () => {
  const at = (argv: string[]) => {
    const [cmd, ...args] = lowStart(process.execPath, argv);
    return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  };
  const r = at([process.execPath, '-e', 'console.log(process.argv[1]); process.exit(7)', 'a "b" c']);
  assert.deepEqual([r.stdout.trim(), r.status], ['a "b" c', 7]);
  const none = at([path.join(import.meta.dirname, 'no-such-program')]);
  assert.equal(none.status, 127);
  assert.match(none.stderr, /could not be started/);
});

test('the start: through the Low node; nothing without one; as it is where workers have the daemon\'s own level', async (t) => {
  const d = daemon(t, 'F:/ffw', 'LOW');
  assert.deepEqual((await d.agentGitStart())(['git', '--version']), lowStart('LOW', ['git', '--version']));
  d.lowMakeAsync = async () => undefined;
  assert.equal((await d.agentGitStart())(['git', '--version']), undefined);
  d.cfg.workerIntegrity = 'medium';
  assert.deepEqual((await d.agentGitStart())(['git', '--version']), ['git', '--version']);
});

test('the Max events check starts the bash through the Low node, and is not made without one', async (t) => {
  const root = tmpDir('w11616-max-', t);
  const git = agentGit(root);
  const d = daemon(t, root, 'LOW');
  const made: string[][] = [];
  d.checkMaxEventsFence = (_f, argv) => void made.push(argv('FILE'));
  await d.checkMaxEventsAtLow(git);
  assert.equal(made.length, 1);
  assert.deepEqual([made[0][0], made[0][4]], ['LOW', gitBashPath(git)]);
  d.lowMakeAsync = async () => undefined;
  await d.checkMaxEventsAtLow(git);
  assert.equal(made.length, 1);
});

test("the agents' level and unity-slot status start through the Low node, and are not read without one", { skip: win && 'its stand-in node is a shell script' }, async (t) => {
  const root = tmpDir('w11616-level-', t);
  const git = agentGit(root);
  const log = path.join(root, 'ran');
  const node = path.join(root, 'low-node');
  fs.writeFileSync(node, `#!/bin/sh\necho "$4 \${GH_TOKEN:-bare}" >> '${log}'\necho 'Mandatory Label\\Low Mandatory Level'\n`, { mode: 0o755 });
  // FF_MEASURE_INTEGRITY: scripts/testEnv.ts turns this check off for every other test.
  for (const [k, v] of [['GH_TOKEN', 'secret'], ['FF_MEASURE_INTEGRITY', undefined]] as const) {
    const kept = process.env[k];
    t.after(() => void (kept === undefined ? delete process.env[k] : (process.env[k] = kept)));
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const d = daemon(t, root, node);
  const got: Record<string, string>[] = [];
  Object.defineProperty(d, 'fence', { value: { state: { state: 'on' }, measured: (m: Record<string, string>) => void got.push(m) } });
  Object.defineProperty(d, 'low', { value: { git } });
  await d.measureIntegrity();
  assert.deepEqual(got, [{ level: 'low' }]);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), Array(2).fill(`${gitBashPath(git)} bare`));
  d.lowMakeAsync = async () => undefined;
  await d.measureIntegrity();
  assert.match((got.at(-1) as { why?: string }).why ?? '', /no Low node/);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2, 'nothing ran');
});

test('every daemon probe of the tools says how to start them', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  assert.equal(src.split('probeBaseline({').length, src.split('probeBaseline({ run, agentGitStart: await this.agentGitStart(), ').length);
});
