import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { benchLockDir, readBenchLock, readBenchQueue } from './benchLock.ts';
import { benchQueueDir, queueTickets } from './benchQueue.ts';
import { readBenchState, readUntimedAll } from './benchState.ts';
import { readBenchWarnings } from './benchWarnings.ts';
import { hostFiles, hostLook, type HostRecord } from './agentHost.ts';
import { machineConfigStamp, readMachineConfigReport } from './machineConfig.ts';
import { ProcsBroker } from './procsBroker.ts';

test('w10826: readUntimedAll caches unchanged timing.jsonl and invalidates on append', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w10826-untimed-'));
  try {
    const file = path.join(tmp, 'timing.jsonl');
    const t1 = 1_700_000_000;
    fs.writeFileSync(file, JSON.stringify({ ts: t1, outcome: 'refused', via: 'test1', why: 'busy' }) + '\n');
    const a = readUntimedAll([tmp], (t1 + 60) * 1000);
    assert.equal(a.length, 1);
    assert.equal(a[0].via, 'test1');

    // Window filter still applies on cached entries when `now` advances past 1 hour
    const expired = readUntimedAll([tmp], (t1 + 3700) * 1000);
    assert.equal(expired.length, 0);

    // Appending a new line invalidates cache immediately
    const t2 = t1 + 120;
    fs.appendFileSync(file, JSON.stringify({ ts: t2, outcome: 'not-timing', via: 'test2' }) + '\n');
    const b = readUntimedAll([tmp], (t2 + 10) * 1000);
    assert.equal(b.length, 2);
    assert.equal(b[0].via, 'test2');
    assert.equal(b[1].via, 'test1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w10826: bench readers produce identical results when sharing a single queueTickets snapshot', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w10826-bench-'));
  try {
    const lock = benchLockDir(tmp);
    const qdir = benchQueueDir(lock);
    fs.mkdirSync(lock, { recursive: true });
    fs.mkdirSync(qdir, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner'), 'worker [t00000001] bench\n');
    const td = path.join(qdir, 't00000001');
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, 'info.json'), JSON.stringify({ ticket: 't00000001', pid: process.pid, mode: 'exclusive', what: 'perf leg', session: 's1', ts: 1_700_000_000 }));
    fs.writeFileSync(path.join(td, 'granted'), JSON.stringify({ ts: 1_700_000_010 }));

    const now = 1_700_000_020_000;
    const alive = () => true;
    const tickets = queueTickets(lock, alive);

    assert.deepEqual(readBenchLock(tmp, now, alive, tickets), readBenchLock(tmp, now, alive));
    assert.deepEqual(readBenchQueue(tmp, alive, tickets), readBenchQueue(tmp, alive));
    assert.deepEqual(readBenchWarnings(tmp, alive, async () => undefined, tickets), readBenchWarnings(tmp, alive, async () => undefined));
    assert.deepEqual(readBenchState(tmp, now, alive, 0, tickets), readBenchState(tmp, now, alive, 0));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w10826: readMachineConfigReport single-fd stamp matches machineConfigStamp', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w10826-mc-'));
  try {
    const mc = path.join(tmp, 'machine.json');
    const dj = path.join(tmp, 'daemon.json');
    fs.writeFileSync(mc, JSON.stringify({ id: 'testbox', machineConfig: 'enforce' }));
    fs.writeFileSync(dj, JSON.stringify({ id: 'testbox', machineConfig: 'enforce' }));
    const fileStamp = machineConfigStamp(mc);
    const trustStamp = `${fileStamp}|fence null|mode enforce|writers warn`;
    const r = readMachineConfigReport({ configFile: dj, file: mc, root: tmp, home: tmp, platform: 'linux', trust: { stamp: trustStamp } });
    assert.equal(r.trusted, true);
    assert.equal(r.unchecked, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w10826: hostLook with cached HostRecord matches uncached hostLook', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w10826-host-'));
  try {
    const f = hostFiles(tmp);
    const rec: HostRecord = { hostProtocol: 1, sessionId: 's1', pid: process.pid, startedAt: new Date().toISOString() };
    fs.writeFileSync(f.host, JSON.stringify(rec));
    fs.writeFileSync(f.beat, String(Date.now()));
    const now = Date.now();
    assert.equal(hostLook(tmp, now, rec), 'alive');
    assert.equal(hostLook(tmp, now, rec), hostLook(tmp, now));
    assert.equal(hostLook(tmp, now + 60_000, rec), 'stale');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w10826: async ProcsBroker.tick answers asks in top dir and sandbox subdirs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w10826-broker-'));
  try {
    const sub = path.join(tmp, 'agent1');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'ask-top.json'), JSON.stringify({ op: 'procs', who: { session: 's1', pid: process.pid } }));
    fs.writeFileSync(path.join(sub, 'ask-sub.json'), JSON.stringify({ op: 'census', who: { session: 's2', pid: process.pid } }));
    const broker = new ProcsBroker({ dir: tmp, answer: async (ask) => ({ op: ask.op }) });
    const n = await broker.tick();
    assert.equal(n, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'ans-top.json'), 'utf8')).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sub, 'ans-sub.json'), 'utf8')).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
