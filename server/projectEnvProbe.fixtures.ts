/** Run by w11567ProjectEnv.test.ts in a process of its own, for it changes what process.env is: what each project's programs get. */
import { execFile, execFileSync, execSync, fork, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { hostEnv } from '../machine/agentHost.ts';
import { daemonRawGit } from '../machine/sandboxes.ts';
import { ownProcessEnv, splitProcessEnv } from './projectProcessEnv.ts';
import { claudeDirNow, inProject, projectNow } from './projectRun.ts';
import { execFileOffThreadP, endSpawnThreadForTest, useSpawnThread } from './spawnThread.ts';

const ASK = 'JSON.stringify([process.env.GH_TOKEN,process.env.FF_APP_DIR,process.env.FF_MAIN_ONLY??null])';
const PRINT = ['-e', `process.stdout.write(${ASK})`];
const set = (name: string) => {
  process.env.GH_TOKEN = `token-${name}`;
  process.env.FF_APP_DIR = `/${name}`;
  process.env.CLAUDE_CONFIG_DIR = `/${name}/claude`;
  process.env.GIT_AUTHOR_NAME = name;
};
const own = (e: NodeJS.ProcessEnv) => [e.GH_TOKEN, e.FF_APP_DIR, e.FF_MAIN_ONLY ?? null];
const worker = (env?: NodeJS.ProcessEnv) =>
  new Promise((resolve, reject) => {
    const w = new Worker(`require('node:worker_threads').parentPort.postMessage(${ASK})`, { eval: true, ...(env ? { env } : {}) });
    w.on('message', (m: string) => resolve(JSON.parse(m)));
    w.on('error', reject);
  });

const execFileKept = promisify(execFile);
const said = (p: ChildProcess) => new Promise((resolve, reject) => {
  let out = '';
  p.stdout!.on('data', (d) => (out += d));
  p.on('error', reject).on('close', () => resolve(JSON.parse(out)));
});

async function look() {
  await new Promise((r) => setTimeout(r, 1));
  return {
    read: own(process.env),
    copy: own({ ...process.env }),
    program: JSON.parse((await promisify(execFile)(process.execPath, PRINT)).stdout) as unknown,
    others: await Promise.all([
      execFileKept(process.execPath, PRINT).then((r) => JSON.parse(r.stdout) as unknown),
      said(spawn(process.execPath, PRINT)),
      said(fork('-e', [PRINT[1]], { execArgv: [], stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })),
      JSON.parse(execFileSync(process.execPath, PRINT, { encoding: 'utf8' })) as unknown,
      JSON.parse(execSync(`"${process.execPath}" -p "${ASK}"`, { encoding: 'utf8' })) as unknown,
    ]),
    given: JSON.parse(spawnSync(process.execPath, PRINT, { encoding: 'utf8', env: { ...process.env, GH_TOKEN: 'given' } }).stdout) as unknown,
    programSync: JSON.parse(spawnSync(process.execPath, PRINT, { encoding: 'utf8' }).stdout) as unknown,
    onThread: JSON.parse((await execFileOffThreadP(process.execPath, PRINT)).stdout) as unknown,
    worker: await worker(process.env),
    host: own(hostEnv({ env: {} }) as NodeJS.ProcessEnv),
    git: (await daemonRawGit(['-c', 'user.email=t@example.com', 'var', 'GIT_AUTHOR_IDENT'])).stdout.split(' <')[0],
    claude: claudeDirNow(),
    path: [process.env.PATH !== undefined, process.env.Path === process.env.PATH],
  };
}

const started = { ...process.env };
splitProcessEnv();
splitProcessEnv();
process.env.FF_MAIN_ONLY = 'main';
useSpawnThread(true);
const light = (name: string) =>
  inProject({ name }, async () => {
    projectNow().env = ownProcessEnv(started);
    set(name);
    return look();
  });
set('main');
const [a, b, main] = await Promise.all([light('a'), light('b'), look()]);
useSpawnThread(false);
await endSpawnThreadForTest();
console.log(JSON.stringify({ a, b, main, after: own(process.env) }));
