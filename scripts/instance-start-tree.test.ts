// w11104: a cell's whole start is found and ended before its files are swapped (scripts/instance/startTree.ts), with real
// processes: a portal that still loads its modules and listens on no port, under the shell that runs start-portal.sh, as
// the cell's task runs it (Git Bash on Windows).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { agentGitBash } from '../server/agentGit.ts';
import { fencedPs } from '../server/testProcs.ts';
import { parseWhoamiGroups } from '../server/elevation.ts';
import { testChildEnv } from '../server/testChildEnv.ts';
import { type Cell, endProcs, endStart, listProcs, lookOf, type Proc, raiseStart, samePathForm, startOf, type TreeDeps, words } from './instance/startTree.ts';

// Which Git Bash runs here: instance-priority.test.ts (w6475).
const win = process.platform === 'win32';
const low = win && parseWhoamiGroups(spawnSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv'], { encoding: 'utf8' }).stdout ?? '').integrity === 'low';
const tools = path.dirname(path.dirname(process.execPath));
const root = path.basename(tools).toLowerCase() === 'tools' ? path.dirname(tools) : undefined;
const bash = !win ? 'bash' : !low ? 'C:\\Program Files\\Git\\bin\\bash.exe' : root ? agentGitBash(root) : '';
const skip = win && (!bash || !fs.existsSync(bash)) ? `no Git Bash to run here (${bash || 'Low integrity'})` : false;

const fwd = (p: string) => p.replace(/\\/g, '/');
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = win ? 60_000 : 15_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}`);
    await pause(100);
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fftree-')));
const started: ChildProcess[] = [];
const pids: { pid: number; from: number; to: number }[] = [];

/**
 * Filter a process listing to only the tracked stand-in processes of this test file, never a reused pid (w11353).
 * Calling process.kill(pid, 'SIGKILL') on already-exited pids in after() killed concurrent shard-4/4 tests on Windows
 * when the kernel reused a freed pid (same mechanism as w7071 in hostWatch.test.ts and w7382 in machineDeployWin.test.ts).
 */
function ownTracked(procs: Proc[], tracked: { pid: number; from: number; to: number }[], baseDir: string, isWin = win): Proc[] {
  const rootForm = samePathForm(baseDir, isWin);
  return procs.filter((p) => {
    if (!tracked.some((t) => t.pid === p.pid && p.born >= t.from - 2_000 && p.born <= t.to + 2_000)) return false;
    const cmd = samePathForm(p.cmd, isWin);
    const cwd = p.cwd ? samePathForm(p.cwd, isWin) : '';
    return cmd.includes(rootForm) || cwd.includes(rootForm);
  });
}

after(async () => {
  for (const c of started) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    try {
      c.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
  if (pids.some((t) => alive(t.pid))) {
    const ours = ownTracked(listProcs(), pids, base);
    if (ours.length) endProcs(ours);
  }
  await pause(500);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});
// For the whole file, and after the hook above, which lists the processes too. A portal outlives the shell that started it.
fencedPs({ after }, base);

const NEW = 'export const sleepsInLine = 1;\n';
const OLD = 'export const other = 1;\n';

/** A cell whose portal, on the new commit, has one module in memory and reads the next one only once `go` is there. */
function cell(name: string): Cell & { port: number; log(): string; pid(file: string): number } {
  const dir = path.join(base, `${name} cell`); // a space, as a person's folder may have
  const app = path.join(dir, 'app');
  fs.mkdirSync(path.join(app, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'daemon', 'machine'), { recursive: true });
  fs.writeFileSync(path.join(app, 'server', 'places.ts'), NEW);
  fs.writeFileSync(path.join(dir, 'daemon', 'machine', 'agentHost.ts'), 'setInterval(() => {}, 1000);\n');
  fs.writeFileSync(path.join(app, 'server', 'index.ts'), `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const dir = ${JSON.stringify(fwd(dir))};
// An agent of this cell in its host, which outlives the portal, and a helper of the portal's own.
const host = spawn(process.execPath, [dir + '/daemon/machine/agentHost.ts'], { detached: true, stdio: 'ignore', windowsHide: true });
host.unref();
fs.writeFileSync(dir + '/host.pid', String(host.pid));
fs.writeFileSync(dir + '/portal.pid', String(process.pid));
console.log('loading');
const t = setInterval(async () => {
  if (!fs.existsSync(dir + '/go')) return;
  clearInterval(t);
  await import('data:text/javascript,' + encodeURIComponent('import { sleepsInLine } from ' + JSON.stringify(new URL('./places.ts', import.meta.url).href) + '; console.log("up", sleepsInLine);'));
  setInterval(() => {}, 1000);
}, 100);
`);
  fs.writeFileSync(path.join(dir, 'start-portal.sh'), `#!/bin/bash\ncd "${fwd(app)}" || exit 1\n"${fwd(process.execPath)}" server/index.ts >> "${fwd(dir)}/portal.log" 2>&1 &\nwait $!\n`);
  return {
    name, dir, app, port: 0,
    log: () => (fs.existsSync(path.join(dir, 'portal.log')) ? fs.readFileSync(path.join(dir, 'portal.log'), 'utf8') : ''),
    pid: (f) => Number(fs.readFileSync(path.join(dir, f), 'utf8')),
  };
}

async function startCell(c: ReturnType<typeof cell>) {
  const from = Date.now();
  const p = spawn(bash, [fwd(path.join(c.dir, 'start-portal.sh'))], { env: testChildEnv(), stdio: 'ignore', windowsHide: true });
  started.push(p);
  await until(`${c.name} to load`, () => c.log().includes('loading'));
  const to = Date.now();
  pids.push({ pid: c.pid('host.pid'), from, to }, { pid: c.pid('portal.pid'), from, to });
  return p;
}

const real = (log: string[] = []): TreeDeps => ({ list: listProcs, end: endProcs, sleep: pause, now: () => Date.now(), log: (l) => log.push(l), pid: process.pid });

test('the bug: a portal that still loads listens on no port, survives a stop by port, and mixes two commits after the swap', { skip }, async () => {
  const c = cell('mixed');
  await startCell(c);
  // What the updater looked for before w11104: a listener on the cell's port. There is none yet.
  const free = await new Promise<boolean>((r) => { const s = net.connect(18997, '127.0.0.1', () => { s.destroy(); r(false); }).on('error', () => r(true)); });
  assert.ok(free, 'nothing listens for the cell');
  fs.writeFileSync(path.join(c.app, 'server', 'places.ts'), OLD); // the rollback's swap
  fs.writeFileSync(path.join(c.dir, 'go'), '');
  await until('the mixed start to fail', () => /SyntaxError/.test(c.log()));
  assert.match(c.log(), /does not provide an export named 'sleepsInLine'/);
});

test('the whole start of one cell is ended while it loads; another cell and the agents go on', { skip }, async () => {
  const [one, two] = [cell('one'), cell('two')];
  const [shell, other] = [await startCell(one), await startCell(two)];
  const mine = startOf(listProcs(), one, [one, two]);
  assert.deepEqual(mine.unknown, []);
  assert.ok(mine.own.some((p) => p.pid === one.pid('portal.pid')), JSON.stringify(mine.own));
  assert.ok(mine.own.some((p) => p.pid === shell.pid), JSON.stringify(mine.own));
  assert.equal(lookOf(mine.own).portal?.split(':')[0], String(one.pid('portal.pid')));

  const log: string[] = [];
  const n = await endStart(one, [one, two], real(log));
  assert.ok(n >= 2, log.join('\n'));
  await until('the portal to finish exiting', () => !alive(one.pid('portal.pid')));
  assert.ok(!alive(one.pid('portal.pid')));
  await until('the shell to be gone', () => shell.exitCode !== null || shell.signalCode !== null);
  fs.writeFileSync(path.join(one.app, 'server', 'places.ts'), OLD);
  fs.writeFileSync(path.join(one.dir, 'go'), '');
  await pause(1000);
  assert.doesNotMatch(one.log(), /SyntaxError|up/);

  for (const f of ['portal.pid']) assert.ok(alive(two.pid(f)), 'the other cell runs on');
  assert.equal(other.exitCode, null);
  for (const c of [one, two]) assert.ok(alive(c.pid('host.pid')), `the agent of ${c.name} runs on`);
  fs.writeFileSync(path.join(two.dir, 'go'), '');
  await until('the other cell to come up', () => two.log().includes('up 1'));
  assert.equal(await endStart(one, [one, two], real()), 0, 'nothing left, nothing to do');
});

test('a portal whose shell is gone is found by its folder', { skip }, async () => {
  const c = cell('orphan');
  const shell = await startCell(c);
  const all = startOf(listProcs(), c, [c]).own.filter((p) => p.pid !== c.pid('portal.pid'));
  endProcs(all.filter((p) => /bash|^sh/.test(p.name)));
  await until('the shell to be gone', () => shell.exitCode !== null || shell.signalCode !== null);
  assert.ok(alive(c.pid('portal.pid')));
  assert.ok(await endStart(c, [c], real()) >= 1);
  await until('the portal to finish exiting', () => !alive(c.pid('portal.pid'))); // Windows drops it from the list a moment earlier
  assert.ok(!alive(c.pid('portal.pid')));
});

test('ending a list with processes that already exited is no error, first, last or alone, and ends the live one', async () => {
  const idle = () => {
    const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: testChildEnv(), stdio: 'ignore', windowsHide: true });
    started.push(p);
    return p;
  };
  const [goneA, live, goneB] = [idle(), idle(), idle()];
  const listed = (c: ChildProcess) => listProcs().find((p) => p.pid === c.pid)!;
  const [a, b, c] = [listed(goneA), listed(live), listed(goneB)];
  assert.ok(a && b && c, 'all three are listed');
  for (const p of [goneA, goneB]) p.kill('SIGKILL');
  await until('two to exit', () => [goneA, goneB].every((p) => p.exitCode !== null || p.signalCode !== null));
  endProcs([a, b, c]);
  await until('the live one to end', () => live.exitCode !== null || live.signalCode !== null);
  endProcs([a]);
});

test('an error from ending a process does not fail the stop: the next listing decides', async () => {
  const c: Cell = { name: 'x', dir: '/c/x', app: '/c/x/app' };
  let all = [P(10, 1, 'bash', 'bash /c/x/start-portal.sh')];
  let now = 0;
  const log: string[] = [];
  const d: TreeDeps = { list: () => all, end: () => { all = []; throw new Error('PowerShell exit 1: '); }, sleep: async (ms) => void (now += ms), now: () => now, log: (l) => log.push(l), pid: 1 };
  assert.equal(await endStart(c, [c], d), 1);
  assert.match(log.join('\n'), /gave an error \(PowerShell exit 1: \); looking again/);
});

test('Windows: a start below Normal priority is raised to Normal, one at Normal is left alone', { skip: win ? skip : 'Windows only' }, async () => {
  const c = cell('slow');
  await startCell(c);
  const pid = c.pid('portal.pid');
  os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  const own = () => startOf(listProcs(), c, [c]).own.filter((p) => p.pid === pid);
  assert.match(raiseStart(own()) ?? '', new RegExp(`pid ${pid} from class 0x4000, .* to class 0x20, I/O 2, memory 5`));
  assert.equal(raiseStart(own()), undefined);
  await endStart(c, [c], real());
});

// ---------------------------------------------------------------- the rules, on listings

const W: Cell[] = ['a', 'b'].map((n) => ({ name: n, dir: `F:/ffw/instances/${n}`, app: `F:/ffw/instances/${n}/app` }));
let born = 0;
const P = (pid: number, ppid: number, name: string, cmd: string, o: Partial<Proc> = {}): Proc => ({ pid, ppid, name, cmd, born: ++born, work: 0, ...o });
const task = (n: string, pid: number, cwd?: string) => [
  P(pid, 4, 'conhost.exe', `"conhost.exe" --headless "C:\\Program Files\\Git\\bin\\bash.exe" "F:\\ffw\\instances\\${n}\\start-portal.sh"`),
  P(pid + 1, pid, 'bash.exe', `"C:\\Program Files\\Git\\bin\\bash.exe" "F:\\ffw\\instances\\${n}\\start-portal.sh"`),
  P(pid + 2, pid + 1, 'bash.exe', `"C:\\Program Files\\Git\\usr\\bin\\bash.exe" /f/ffw/instances/${n}/start-portal.sh`),
  P(pid + 3, pid + 2, 'node.exe', 'node server/index.ts', { cwd }),
];
const own = (procs: Proc[], n = 0) => startOf(procs, W[n], W, true).own.map((p) => p.pid);

test('listings: each cell gets its own task\'s processes, the folder unreadable or not', () => {
  const all = [...task('a', 100), ...task('b', 200, 'F:\\ffw\\instances\\b\\app\\')];
  assert.deepEqual(own(all), [100, 101, 102, 103]);
  assert.deepEqual(own(all, 1), [200, 201, 202, 203]);
  assert.deepEqual(startOf(all, W[0], W, true).unknown, []);
});

test('listings: agent hosts, daemons, the updater, editors and stray shells are nobody\'s start', () => {
  const all = [
    ...task('a', 100),
    P(110, 103, 'node.exe', 'node F:/ffw/daemon/app/machine/agentHost.ts'),
    P(111, 110, 'claude.exe', 'claude'),
    P(112, 111, 'bash.exe', 'bash -c "cat F:/ffw/instances/a/start-portal.sh"'),
    P(113, 103, 'node.exe', 'node "F:/ffw/instances/app/scripts/instance/update-all.ts" --list x'),
    P(114, 113, 'git.exe', 'git fetch'),
    P(115, 4, 'node.exe', 'node F:\\ffw\\daemon\\app\\machine\\daemon.ts'),
    P(116, 4, 'notepad.exe', 'notepad F:\\ffw\\instances\\a\\start-portal.sh'),
    P(117, 4, 'node.exe', 'node server/index.ts', { cwd: 'F:\\somewhere\\else' }),
    P(118, 103, 'git.exe', 'git status'),
  ];
  assert.deepEqual(own(all).sort(), [100, 101, 102, 103, 118]);
  assert.deepEqual(startOf(all, W[0], W, true).unknown, []);
});

test('listings: a parent younger than its child is a reused pid', () => {
  const orphan = P(300, 101, 'git.exe', 'git gc');
  assert.deepEqual(own([orphan, ...task('a', 100)]), [100, 101, 102, 103]);
});

test('a portal nobody can be named for: nothing is ended, and the stop says why', async () => {
  const all = [...task('a', 100), P(400, 4, 'node.exe', 'node server/index.ts')];
  const ended: number[] = [];
  const d: TreeDeps = { list: () => all, end: (p) => ended.push(...p.map((x) => x.pid)), sleep: async () => {}, now: () => 0, log: () => {}, pid: 1 };
  // startOf reads this computer's path form: the unknown one is told without any path.
  await assert.rejects(endStart(W[0], W, d), /cannot tell whose portal node\.exe 400 is/);
  assert.deepEqual(ended, []);
});

test('a start that does not end, and one the updater runs in, refuse the swap', async () => {
  const c: Cell = { name: 'x', dir: '/c/x', app: '/c/x/app' };
  const all = [P(10, 1, 'bash', 'bash /c/x/start-portal.sh')];
  let now = 0;
  const d: TreeDeps = { list: () => all, end: () => {}, sleep: async (ms) => void (now += ms), now: () => now, log: () => {}, pid: 1 };
  await assert.rejects(endStart(c, [c], d), /bash 10 of its start did not end within 2 min/);
  await assert.rejects(endStart(c, [c], { ...d, pid: 10 }), /runs inside x's own start/);
});

test('paths and command lines', () => {
  assert.equal(samePathForm('/f/FFW//x/', true), 'f:/ffw/x');
  assert.equal(samePathForm('F:\\ffw\\X', true), 'f:/ffw/x');
  assert.deepEqual(words('"C:\\Program Files\\bash.exe" "F:\\a b\\s.sh" -x'), ['C:\\Program Files\\bash.exe', 'F:\\a b\\s.sh', '-x']);
});

test('w11353: after() cleanup selects only tracked stand-ins of this test file, never a reused pid of another test', () => {
  const baseDir = 'D:\\tmp\\fftree-abc123';
  const tracked = [
    { pid: 4000, from: 10_000, to: 10_500 },
    { pid: 4004, from: 10_000, to: 10_500 },
    { pid: 4008, from: 10_000, to: 10_500 },
  ];
  const procs: Proc[] = [
    // Still our stand-in agentHost (cmd under baseDir, born in window)
    P(4000, 1, 'node.exe', `node "${baseDir}\\one cell\\daemon\\machine\\agentHost.ts"`, { born: 10_200 }),
    // Reused pid: another test's stand-in host (e.g. hostWatch.test.ts fakeHost) started later, outside baseDir
    P(4004, 1, 'node.exe', 'node -e "setInterval(()=>{},1000)"', { born: 15_000 }),
    // Reused pid started within the 2 s window, but outside baseDir
    P(4008, 1, 'node.exe', 'node -e "setInterval(()=>{},1000)"', { born: 11_000 }),
  ];
  assert.deepEqual(ownTracked(procs, tracked, baseDir, true).map((p) => p.pid), [4000]);
});
