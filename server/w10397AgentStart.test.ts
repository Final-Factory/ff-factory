// w10397: an agent's start prepares its slow file work off the event loop, and nothing asked of it meanwhile is lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostedSession, hostFiles } from '../machine/agentHost.ts';
import { Daemon } from '../machine/daemon.ts';
import { shellGroupsSlotDir } from '../machine/shellGroups.ts';

type T = { after: (f: () => void | Promise<void>) => void };
const turns = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function session(t: T, prepare: boolean, launch: () => number = () => process.pid) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-start-'));
  const out: Record<string, unknown>[] = [];
  const preps: { done: () => void; fail: (e: Error) => void }[] = [];
  let launched = 0;
  let specError: Error | undefined;
  const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root, out: (m: never) => void out.push(m), events: new EventEmitter(), handlers: () => ({}), editorUp: () => undefined, changed: () => {}, log: () => {},
    spec: () => {
      if (specError) throw specError;
      return { cwd: root };
    },
    ...(prepare ? { prepare: () => new Promise<void>((done, fail) => void preps.push({ done, fail })) } : {}),
    launch: () => (launched++, launch()),
    procs: { alive: () => false, startedAt: async () => undefined, killTree: async () => {}, sleep: async () => {} },
  } as never);
  t.after(async () => {
    s.detach();
    await s.settled();
    await s.flushed();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const ops = async () => {
    await s.flushed();
    const lines = fs.readFileSync(hostFiles(path.join(root, 'sess')).in, 'utf8').trim().split('\n');
    return lines.map((l) => JSON.parse(l) as { op: string; text?: string }).map((c) => c.text ?? c.op);
  };
  return { s, out, preps, ops, launched: () => launched, breakSpec: (e: Error) => void (specError = e) };
}

test('w10397: a start waits for its prepare, counts as running meanwhile, and carries every message in order', async (t) => {
  const x = session(t, true);
  x.s.send('one');
  x.s.send('two');
  assert.equal(x.launched(), 0);
  assert.equal(x.s.live, true);
  assert.equal(x.s.info.status, 'running');
  assert.equal(x.s.hostRunning, true);
  assert.equal(x.preps.length, 1, 'one prepare for both');
  x.preps[0].done();
  await turns();
  assert.equal(x.launched(), 1);
  assert.deepEqual(await x.ops(), ['one', 'two']);
  assert.ok(x.s.info.turnOpenSince);
});

test('w10397: without a prepare a start is done at once, as before; a prepare that fails starts it all the same', async (t) => {
  const a = session(t, false);
  a.s.send('one');
  assert.equal(a.launched(), 1);
  const b = session(t, true);
  b.s.send('one');
  b.preps[0].fail(new Error('the thread is gone'));
  await turns();
  assert.equal(b.launched(), 1);
  assert.deepEqual(await b.ops(), ['one']);
});

test('w10397: an interrupt, a mode, a stop and a later message reach the host after the start, in their order', async (t) => {
  const x = session(t, true);
  x.s.send('one');
  await x.s.setMode('plan');
  await x.s.interrupt();
  x.s.send('two');
  x.s.stop();
  x.preps[0].done();
  await turns();
  assert.deepEqual(await x.ops(), ['one', 'mode', 'interrupt', 'two', 'stop']);
});

test('w10397: ended while it is prepared, nothing starts, and a stop asked before it does not reach the next start', async (t) => {
  const x = session(t, true);
  x.s.send('one');
  x.s.stop();
  await x.s.endNow('paused');
  assert.equal(x.s.live, false);
  x.preps[0].done();
  await turns();
  assert.equal(x.launched(), 0);
  x.s.send('two');
  x.preps.at(-1)!.done();
  await turns();
  assert.equal(x.launched(), 1);
  assert.deepEqual(await x.ops(), ['two']);
});

test('w10397: a daemon that goes while a start is prepared starts it at once, so its message is not lost', async (t) => {
  const x = session(t, true);
  x.s.send('one');
  x.s.detach();
  assert.equal(x.launched(), 1);
  assert.deepEqual(await x.ops(), ['one']);
  x.preps[0].done();
  await turns();
  assert.equal(x.launched(), 1, 'not started twice');
});

test('w10397: a start refused after its prepare tells the portal in the refusal\'s own words, and is not mid-turn', async (t) => {
  const x = session(t, true);
  x.breakSpec(new Error('the fence is still being set up'));
  x.s.send('one');
  x.preps[0].done();
  await turns();
  assert.deepEqual(x.out.filter((m) => m.type === 'failed').map((m) => m.error), ['the fence is still being set up']);
  assert.equal(x.s.live, false);
  assert.equal(x.s.info.status, 'error');
  assert.equal(x.s.info.turnOpenSince, undefined);
});

test('w10397: a host that cannot be launched after its prepare is not left live or mid-turn', async (t) => {
  const x = session(t, true, () => {
    throw new Error('no process');
  });
  x.s.send('one');
  x.preps[0].done();
  await turns();
  assert.equal(x.s.live, false);
  assert.equal(x.s.info.turnOpenSince, undefined);
  assert.equal(x.out.filter((m) => m.type === 'failed').length, 1);
});

test('w10397: runSpec does not look again at the folders prepared for it, once; the next start and a comparison are told apart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-spec-'));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'mx', token: 't', repoPath: root, appDir: root, root, tempDir: path.join(root, 'tmp'), maxEventsFile: null }, () => {
    throw new Error('no sessions here');
  }) as unknown as {
    fence: { allowsSandboxRun(): boolean };
    shellGroupsOn: boolean;
    slotMailbox: string;
    prepareRun(id: string, spec: object): Promise<void>;
    runSpec(info: { id: string }, spec: object, look?: boolean): unknown;
    shutdown(): void;
  };
  t.after(() => {
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  d.fence.allowsSandboxRun = () => true;
  d.shellGroupsOn = true;
  const spec = { sandbox: 'slot1', env: {}, prompt: 'p' };
  const dir = shellGroupsSlotDir(d.slotMailbox, 'slot1');
  const gone = () => fs.rmSync(dir, { recursive: true, force: true });
  gone();
  d.runSpec({ id: 's1' }, spec, true);
  assert.equal(fs.existsSync(dir), false, 'a comparison makes no folder');
  await d.prepareRun('s1', spec);
  assert.equal(fs.existsSync(dir), true, 'made by the prepare');
  gone(); // whether runSpec looks again shows as the folder made again
  d.runSpec({ id: 's1' }, spec, true);
  d.runSpec({ id: 's1' }, spec);
  assert.equal(fs.existsSync(dir), false, 'the start used what was prepared');
  d.runSpec({ id: 's1' }, spec);
  assert.equal(fs.existsSync(dir), true, 'the next start checks for itself');
});
