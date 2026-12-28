/** w11567 step 4: a project moves into the shared daemon only after its own work went through its door (machine/doorRecord.ts). */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostsDir } from '../machine/agentHost.ts';
import { appDirOfConfig, Daemon, withRootDefaults, type DaemonConfig, type Probes } from '../machine/daemon.ts';
import type { DoorRefusal } from '../machine/door.ts';
import { DoorRecord, doorRecordFile, notReady, readDoorRecord } from '../machine/doorRecord.ts';
import type { ToDaemon } from './machineProtocol.ts';
import type { SessionHandle } from './sessions.ts';
import { tmpDir } from './testTmp.ts';

const tmp = (t: TestContext) => fs.realpathSync.native(tmpDir('w11567-door-record-', t));
const msg = (o: Record<string, unknown>) => o as unknown as ToDaemon;
const WORK = [msg({ type: 'send', info: { id: 'a' } }), msg({ type: 'stop', sessionId: 'a' }), msg({ type: 'sandbox', op: 'delete', sandbox: 'agent1' })];
const no = (cls: DoorRefusal['class']): DoorRefusal => ({ class: cls, why: 'nothing says whose agent x is', foreign: false });

test('ready only after a message, a stop and a clean-up, over restarts', async (t) => {
  const dir = tmp(t);
  assert.match(notReady(readDoorRecord(dir), 'demo')!, /nothing says/);
  const a = new DoorRecord(dir, 'demo', () => undefined);
  assert.match(notReady(a.seen, 'demo')!, /no send, no stop, no clean-up/);
  a.own(WORK[0]);
  a.own(msg({ type: 'sandbox', op: 'create', sandbox: 'agent1' }));
  a.refused(msg({ type: 'relocate' }), no('computer'));
  await a.saved();
  const said: string[] = [];
  const b = new DoorRecord(dir, 'demo', (l) => said.push(l));
  assert.equal(b.wants(WORK[0]), false);
  for (const m of WORK) b.own(m);
  await b.saved();
  assert.equal(notReady(readDoorRecord(dir), 'demo'), undefined);
  assert.equal(said.length, 2);
  assert.match(said[1], /may move/);
  assert.match(notReady(readDoorRecord(dir), 'other')!, /nothing says/);
});

test('one unclear message holds the move, and the next start begins again', async (t) => {
  const dir = tmp(t);
  const a = new DoorRecord(dir, 'demo', () => undefined);
  for (const m of WORK) a.own(m);
  a.refused(WORK[1], no('owned'));
  await a.saved();
  assert.match(notReady(readDoorRecord(dir), 'demo')!, /stop: nothing says whose agent x is/);
  const b = new DoorRecord(dir, 'demo', () => undefined);
  await b.saved();
  assert.match(notReady(readDoorRecord(dir), 'demo')!, /no send, no stop, no clean-up/);
});

test('a record that cannot be read does not let a project move', (t) => {
  const dir = tmp(t);
  for (const text of ['{', '[]', 'null', '{"version":1,"scope":"demo","since":"x"}', '{"version":2,"scope":"demo","since":"x","done":{},"unclear":{}}']) {
    fs.writeFileSync(doorRecordFile(dir), text);
    assert.ok(notReady(readDoorRecord(dir), 'demo'), text);
  }
});

function daemon(t: TestContext, child: boolean) {
  const root = path.join(tmp(t), 'ff');
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true });
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), ...(child ? { project: 'demo', parentAdmission: 'x' } : {}) } as unknown as DaemonConfig);
  fs.mkdirSync(appDirOfConfig(cfg), { recursive: true });
  const d = new Daemon(cfg, (info) => ({ info, live: false, send() {}, stop() {}, interrupt: async () => {} }) as unknown as SessionHandle, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as unknown as Probes);
  const x = d as unknown as { send(m: unknown): void; throughDoor(m: ToDaemon): boolean; doorRecord?: DoorRecord; entries: Map<string, unknown> };
  x.send = () => undefined;
  const mine = path.join(hostsDir(appDirOfConfig(cfg)), 'mine');
  fs.mkdirSync(mine, { recursive: true });
  fs.writeFileSync(path.join(mine, 'place.json'), JSON.stringify({ cwd: root, scope: 'demo' }));
  return { x, appDir: appDirOfConfig(cfg) };
}

test("a project's daemon writes it down from its messages; the main daemon keeps none", async (t) => {
  const { x, appDir } = daemon(t, true);
  assert.equal(x.throughDoor(msg({ type: 'send', info: { id: 'new' }, spec: {} })), true);
  assert.deepEqual(x.doorRecord!.seen.done, {}, 'a new agent says nothing about the labels');
  for (const m of [{ type: 'send', info: { id: 'mine' }, spec: {} }, { type: 'stop', sessionId: 'mine' }, { type: 'remove', sessionId: 'never-here' }]) x.throughDoor(msg(m));
  assert.deepEqual(Object.keys(x.doorRecord!.seen.done), ['send', 'stop'], 'a removal with nothing here to remove proves nothing');
  x.throughDoor(msg({ type: 'remove', sessionId: 'mine' }));
  await x.doorRecord!.saved();
  assert.equal(notReady(readDoorRecord(appDir), 'demo'), undefined);
  x.entries.set('stranger', {});
  assert.equal(x.throughDoor(msg({ type: 'stop', sessionId: 'stranger' })), true, 'it is still done');
  await x.doorRecord!.saved();
  assert.match(notReady(readDoorRecord(appDir), 'demo')!, /stranger/);

  const main = daemon(t, false);
  main.x.throughDoor(msg({ type: 'stop', sessionId: 'mine' }));
  assert.equal(main.x.doorRecord, undefined);
  assert.equal(fs.existsSync(doorRecordFile(main.appDir)), false);
});
