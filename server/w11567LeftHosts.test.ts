/**
 * w11567 step 1a: a daemon's start never empties the folder of an agent host that runs or is still starting, and no second agent
 * of its session starts beside it.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { HOST_PROTOCOL, hostFiles, pidAlive } from '../machine/agentHost.ts';
import { LEFT_HOSTS, LeftHosts } from '../machine/leftHosts.ts';
import { HostWatch, realHostProcs, type HostProcs } from '../machine/hostWatch.ts';
import { removeTree } from './renameAway.ts';

const ID = '11567aaa';
const until = async (what: string, cond: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const info = (status = 'running') => ({ id: ID, kind: 'worker', title: 't', status, permissionMode: 'default', createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), pendingPermissions: [], turns: 1 });

interface Sent { type: string; sessionId?: string; error?: string; info?: { id: string }; live?: boolean }
interface Inner {
  adoptHosts(): void;
  onMessage(m: unknown): void;
  send(m: Sent): void;
  out(m: Sent): void;
  entries: Map<string, { s: { detach?(): void; settled?(): Promise<void> } }>;
  hostsRoot: string;
  leftHosts: LeftHosts;
}

function daemon(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'w11567-'));
  const app = path.join(root, 'daemon');
  const cwd = path.join(root, 'work');
  for (const d of [app, cwd]) fs.mkdirSync(d);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11567-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude' } as never);
  const i = d as unknown as Inner;
  const sent: Sent[] = [];
  i.send = i.out = (m) => void sent.push(m);
  t.after(async () => {
    d.shutdown();
    for (const e of i.entries.values()) {
      e.s.detach?.();
      await e.s.settled?.();
    }
    await removeTree(root);
  });
  const dir = path.join(i.hostsRoot, ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(hostFiles(dir).in, '{"op":"send","n":1,"text":"the first message"}\n');
  fs.writeFileSync(hostFiles(dir).place, JSON.stringify({ cwd }));
  const send = () => i.onMessage({ type: 'send', info: info('idle'), lastSeq: 0, text: 'next', from: 'human', uuid: 'u1', spec: { cwd } });
  return { i, sent, dir, send };
}

/** A process that stands in for the host, ended with the test. */
async function standIn(t: TestContext) {
  const p = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => p.kill('SIGKILL'));
  await until('the stand-in host', () => !!p.pid && pidAlive(p.pid));
  return p.pid!;
}
function record(dir: string, pid: number, hostProtocol = HOST_PROTOCOL) {
  fs.writeFileSync(hostFiles(dir).beat, String(Date.now()));
  fs.writeFileSync(hostFiles(dir).host, JSON.stringify({ hostProtocol, sessionId: ID, pid, startedAt: new Date().toISOString() }));
}
const state = (dir: string, status?: string) => fs.writeFileSync(hostFiles(dir).state, JSON.stringify({ op: 'state', info: info(status), live: true, lastFrom: 'human' }));

test('a host still starting when the daemon does keeps its folder and first message, and is taken back once it reports', { timeout: 60_000 }, async (t) => {
  const { i, sent, dir } = daemon(t);
  i.adoptHosts();
  assert.match(fs.readFileSync(hostFiles(dir).in, 'utf8'), /the first message/);
  assert.match(i.leftHosts.refusal(ID) ?? '', /has not reported yet \(the machine's admission\)$/);

  record(dir, await standIn(t));
  i.leftHosts.look();
  assert.equal(i.leftHosts.isStarting(ID), true, 'a record without a state is still starting');
  state(dir);
  await until('the host to be taken back', () => i.entries.has(ID));
  assert.equal(i.leftHosts.holds(ID), false);
  assert.ok(sent.some((m) => m.type === 'session' && m.info?.id === ID && m.live), 'the portal is told it is live');
  assert.match(fs.readFileSync(hostFiles(dir).in, 'utf8'), /the first message/);
});

test('a host folder that never got a record is removed once it is old', (t) => {
  const { i, dir } = daemon(t);
  const old = new Date(Date.now() - LEFT_HOSTS.STARTING_MS - 60_000);
  for (const f of [...fs.readdirSync(dir).map((n) => path.join(dir, n)), dir]) fs.utimesSync(f, old, old);
  i.adoptHosts();
  assert.equal(fs.existsSync(dir), false);
  assert.equal(i.leftHosts.holds(ID), false);
});

test('a host of another protocol mid-turn: a message starts no second agent and leaves its folder; once idle it is ended first', { timeout: 60_000 }, async (t) => {
  const { i, sent, dir, send } = daemon(t);
  const pid = await standIn(t);
  // Who a pid is needs ps, which a fenced worker's test run may not start; hostWatch.test.ts ends a real tree.
  const startedAt = Date.now();
  (i.leftHosts as unknown as { d: { procs(): HostProcs } }).d.procs = () => ({ alive: pidAlive, startedAt: async () => startedAt, killTree: async (p) => void process.kill(p, 'SIGKILL'), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  record(dir, pid, HOST_PROTOCOL + 1);
  state(dir, 'running');
  i.adoptHosts();
  send();
  await until('the refusal', () => sent.some((m) => m.type === 'failed'));
  assert.match(sent.find((m) => m.type === 'failed')!.error!, /from another version of FF Factory, still runs.*\(the machine's admission\)$/);
  assert.equal(pidAlive(pid), true);
  assert.match(fs.readFileSync(hostFiles(dir).in, 'utf8'), /the first message/);

  fs.writeFileSync(hostFiles(dir).state, 'not json');
  await i.leftHosts.settle(ID);
  assert.equal(pidAlive(pid), true, 'a state that cannot be read is not idle');

  state(dir, 'idle');
  await i.leftHosts.settle(ID);
  await until('the old host to end', () => !pidAlive(pid));
  assert.equal(i.leftHosts.refusal(ID), undefined);
});

test('the host watch leaves a starting host alone', async () => {
  const ended: string[] = [];
  const left = new LeftHosts({ procs: () => realHostProcs(), lastWrite: () => Date.now(), settled: () => undefined, idle: () => undefined, tag: '', log: () => undefined });
  const h = { sessionId: ID, dir: 'none', record: { hostProtocol: HOST_PROTOCOL, pid: process.pid, startedAt: new Date().toISOString() } };
  left.addStarting(h);
  const watch = new HostWatch({
    procs: realHostProcs(), folders: () => [h], protocol: HOST_PROTOCOL, followed: (id) => left.isStarting(id), sandboxOf: () => undefined, lastWrite: () => 0,
    removeDir: async (dir) => (ended.push(dir), undefined), lingering: () => ended.push('stopping'), log: () => undefined, event: () => undefined, now: () => Date.now(),
  });
  for (let n = 0; n < 4; n++) await watch.tick();
  left.stop();
  assert.deepEqual(ended, []);
});
