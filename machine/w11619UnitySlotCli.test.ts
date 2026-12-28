// w11619: `unity-slot run --detach` and `acquire` outlive the call that started them on every OS, and help takes no slot.
// Real processes: on Windows node ends the children of a node that exits, which a test that calls main() in its own,
// living process cannot see (the w11317 test did, and passed while every detached run died).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { leftoversMain } from './leftovers.ts';
import { isSlotWrapper } from './unityReaper.ts';
import { asksHelp, isAlive, jobFile, JOB_ID, KEEPER_SPAWN, KEPT_SPAWN, ramUsedPct } from './unitySlots.ts';
import { fencedPs } from '../server/testProcs.ts';

const SCRIPT = path.join(import.meta.dirname, 'unitySlots.ts');
type T = { after: (fn: () => void) => void };

function world(t: T): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11619-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const tmp = path.join(dir, 'ffa-11619000');
  fs.mkdirSync(tmp);
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FF_') && !/^(TMPDIR|TEMP|TMP)$/i.test(k)));
  return { dir, env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FF_BENCH_TICKETS: 'off' } };
}

/** One `unity-slot` call in a process of its own, over when this returns. */
function cli(args: string[], env: NodeJS.ProcessEnv): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', timeout: 45_000, windowsHide: true });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function until(what: string, ok: () => boolean, ms = 20_000, seen = () => ''): Promise<void> {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what} ${seen()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A real arbiter in a process of its own; a high limit, since it counts this machine's own Unity editors too. */
async function serve(t: T, dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const c = spawn(process.execPath, [SCRIPT, 'serve', '--limit', '64', '--dir', dir, '--for', '2'], { env, stdio: 'ignore', windowsHide: true });
  t.after(() => void c.kill('SIGKILL'));
  await until('the arbiter', () => fs.existsSync(path.join(dir, 'arbiter.json')));
}

test('w11619: a detached run outlives the call that started it, holds its slot, and keeps its log and exit code', { timeout: 90_000 }, async (t) => {
  fencedPs(t);
  const { dir, env } = world(t);
  await serve(t, dir, env);
  const go = path.join(dir, 'go');
  const log = path.join(dir, 'run.log');
  // The command works until the file `go` appears, which this test writes after the starting call is long over.
  const body = `const fs=require('fs');console.log('w11619 started');const e=Date.now()+60000;setInterval(()=>{if(fs.existsSync(process.argv[1])||Date.now()>e){console.log('w11619 finished');process.exit(7)}},100)`;
  const start = cli(['run', '--detach', '--log', log, '--label', 'w11619-job', '--dir', dir, '--', process.execPath, '-e', body, go], env);
  assert.equal(start.code, 0, start.err);
  const id = start.out.trim();
  assert.match(id, JOB_ID);
  const { pid } = JSON.parse(fs.readFileSync(jobFile(dir, id, env), 'utf8')) as { pid: number };
  t.after(() => {
    if (isAlive(pid)) process.kill(pid, 'SIGTERM');
  });
  await until('the command to start', () => fs.existsSync(log) && /w11619 started/.test(fs.readFileSync(log, 'utf8')), 20_000, () => cli(['status', '--dir', dir], env).out);
  await until('its slot in the status', () => /holds 1: "w11619-job"/.test(cli(['status', '--dir', dir], env).out));
  assert.ok(isAlive(pid), 'the job is alive with its starting call gone');
  fs.writeFileSync(go, '');
  const wait = cli(['wait', id, '--dir', dir], env);
  assert.equal(wait.code, 7, wait.err);
  assert.match(wait.out, /w11619 finished/);
  await until('the keeper to end with its job', () => !isAlive(pid));
  await until('the slot to be free', () => !/w11619-job/.test(cli(['status', '--dir', dir], env).out));
});

test('w11619: an acquired slot is still held once the acquire call is over, until its release', { timeout: 90_000 }, async (t) => {
  fencedPs(t);
  const { dir, env } = world(t);
  await serve(t, dir, env);
  const a = cli(['acquire', '--label', 'w11619-hold', '--ttl', '2', '--dir', dir], env);
  assert.equal(a.code, 0, `${a.err}\n${cli(['status', '--dir', dir], env).out}`);
  // Longer than the arbiter's 3 s look: a holder that died with its call would be gone from the status by then.
  await new Promise((r) => setTimeout(r, 7_000));
  assert.match(cli(['status', '--dir', dir], env).out, /holds 1: "w11619-hold"/);
  assert.equal(cli(['release', a.out.trim(), '--dir', dir], env).code, 0);
  await until('the slot to be free', () => !/w11619-hold/.test(cli(['status', '--dir', dir], env).out));
});

test('w11619, w11317: the keeper leaves the caller, the job under it gets a hidden console, and the reaper sees an owner', () => {
  assert.deepEqual(KEEPER_SPAWN, { detached: true, windowsHide: true });
  // `detached` here would be DETACHED_PROCESS: no console, and an OpenConsole.exe leaked per console program (w11317).
  assert.deepEqual(KEPT_SPAWN, { windowsHide: true });
  assert.equal(isSlotWrapper('node /x/machine/unitySlots.ts run -- make'), true);
  assert.equal(isSlotWrapper('node /x/machine/unitySlots.ts __keep run -- make'), false, 'the keeper is the owner, not a wrapper');
});

test('w11619: a Mac gives no RAM %, since its free memory leaves out the file cache; Windows and Linux do', () => {
  assert.equal(ramUsedPct('darwin', 100, 2), undefined);
  assert.equal(ramUsedPct('linux', 100, 40), 60);
  assert.equal(ramUsedPct('win32', 100, 40), 60);
});

test('w11619: --help and -h ask for help anywhere before the --, and are the command\'s own after it', () => {
  for (const h of ['--help', '-h']) {
    assert.equal(asksHelp([h]), true);
    for (const cmd of ['run', 'wait', 'acquire', 'release', 'status', 'serve']) {
      assert.equal(asksHelp([cmd, h]), true, `${cmd} ${h}`);
      assert.equal(asksHelp([cmd, '--label', 'x', h]), true);
      assert.equal(asksHelp([cmd, '--label', h]), true, 'even as a value: it takes no slot');
    }
    assert.equal(asksHelp(['run', h, '--', 'make']), true);
    assert.equal(asksHelp(['run', '--detach', '--', 'make', h]), false);
    assert.equal(asksHelp(['__hold', 'id', '1', h]), false, 'a label handed to the holder');
  }
  assert.equal(asksHelp(['help']), true);
  assert.equal(asksHelp(['run', '--', 'help']), false);
  assert.equal(asksHelp([]), false);
});

test('w11619: help on every subcommand exits 0, prints the usage and writes nothing (real processes)', { timeout: 90_000 }, async (t) => {
  const { dir, env } = world(t);
  const slots = path.join(dir, 'slots'); // never made: a request would make it
  const ran = path.join(dir, 'ran');
  const cmd = ['--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ran)},'')`];
  const calls = [['--help'], ['-h'], ['help'], ['run', '--help', ...cmd], ['run', '--count', '1', '-h', ...cmd], ['run', '--detach', '--help', ...cmd], ['acquire', '--help'], ['acquire', '-h'], ['wait', '--help'], ['release', '-h'], ['status', '--help'], ['serve', '--limit', '1', '--help']];
  for (const args of calls) {
    const at = args.indexOf('--');
    const argv = at < 0 ? args : [...args.slice(0, at), '--dir', slots, ...args.slice(at)];
    const r = cli(argv, { ...env, FF_UNITY_SLOTS: slots });
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    assert.match(r.out, /^unity-slot: take Unity slots/, args.join(' '));
  }
  assert.ok(!fs.existsSync(slots), 'no slot was asked for');
  assert.ok(!fs.existsSync(ran), 'no command ran');
  assert.deepEqual(fs.readdirSync(env.TMPDIR!), [], 'no job was made');
});

test('w11619: ff-leftovers end --help prints the usage and ends nothing', async (t) => {
  const said: string[] = [];
  t.mock.method(process.stdout, 'write', (s: string) => (said.push(String(s)), true));
  const ended: number[] = [];
  const hands = { signal: (pid: number) => ended.push(pid), read: { procs: () => assert.fail('nothing is read') } as never };
  const codes: number[] = [];
  for (const args of [['end', '--help'], ['end', '-h'], ['--help'], ['remove', 'x', '--help'], ['launch', '--help']]) codes.push(await leftoversMain(args, { FF_SESSION_ID: 'w11619' }, hands));
  t.mock.restoreAll();
  assert.deepEqual(codes, [0, 0, 0, 0, 0]);
  assert.equal(said.filter((s) => s.startsWith('usage: ff-leftovers')).length, 5);
  assert.deepEqual(ended, []);
});
