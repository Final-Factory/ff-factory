// w10691: a look at an old agent host that ends late never ends the new host (beast, 2026-12-23 15:00:38Z: the check-in the
// new host had just been given was lost with it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostedSession, hostFiles, HOST_PROTOCOL } from '../machine/agentHost.ts';

const until = async (what: string, cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

for (const late of ['its process query', "its scope's journal"] as const) {
  test(`w10691: ${late} on the old host, answered after the new host started, leaves the new host running`, { timeout: 60_000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w10691-look-'));
    const logs: string[] = [];
    const killed: number[] = [];
    let launched = 0;
    let oldAlive = true;
    let answer: (() => void) | undefined;
    // The first look is slow (the test answers it); any later one, a stop's among them, is answered at once.
    const slow = () => (answer ? Promise.resolve(undefined) : new Promise<undefined>((done) => (answer = () => done(undefined))));
    // While the old host counts as running its pid is this test's own, so hostLook reads its folder as a live one's.
    const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
      root, out: () => {}, events: new EventEmitter(), handlers: () => ({}), editorUp: () => undefined, changed: () => {}, log: (l: string) => void logs.push(l),
      spec: () => ({ cwd: root }),
      launch: () => (++launched === 1 ? process.pid : process.pid + 1_000_000),
      scopeEndCause: () => slow(),
      procs: {
        alive: (pid: number) => (pid === process.pid ? oldAlive : !killed.includes(pid)),
        startedAt: () => slow(),
        killTree: async (pid: number) => void killed.push(pid),
        sleep: async () => {},
      },
    } as never);
    t.after(async () => {
      s.detach();
      await s.settled();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const f = hostFiles(path.join(root, 'sess'));
    s.send('first');
    assert.equal(launched, 1);
    const journal = late === "its scope's journal";
    // A pid no process has: the poll finds it gone and reads its scope's journal. Else: alive, its heartbeat 60 s late.
    if (journal) fs.writeFileSync(f.scope, 'ffw-agent-x.scope');
    fs.writeFileSync(f.beat, '0');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(f.beat, old, old);
    fs.writeFileSync(f.host, JSON.stringify({ hostProtocol: HOST_PROTOCOL, sessionId: 'sess', pid: journal ? 2 ** 30 : process.pid, startedAt: new Date().toISOString() }));
    await until('the look at the old host', () => !!answer);

    // The old host closes by itself; the check-in starts a new one.
    oldAlive = false;
    fs.appendFileSync(f.out, JSON.stringify({ op: 'closed', consumed: 99 }) + '\n');
    await until('the old host closed', () => !s.hostRunning);
    s.send('[wake_me] Time is up.');
    await until('the new host', () => launched === 2);

    answer!();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.hostRunning, true, logs.join('\n'));
    assert.equal(s.info.status, 'running', `${s.info.statusDetail}`);
    assert.deepEqual(killed, []);
    assert.match(fs.readFileSync(f.in, 'utf8'), /\[wake_me\] Time is up/);
  });
}
