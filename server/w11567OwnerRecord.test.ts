/** w11567 step 4: whose the agents and light folders without a label are (machine/ownerRecord.ts). */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostsDir } from '../machine/agentHost.ts';
import { appDirOfConfig, Daemon, withRootDefaults, type DaemonConfig, type Probes } from '../machine/daemon.ts';
import { doorRefusal, type DoorLink, type Owners } from '../machine/door.ts';
import { AGENT_KEPT_MS, OwnerRecord } from '../machine/ownerRecord.ts';
import type { ToDaemon } from './machineProtocol.ts';
import type { SessionHandle } from './sessions.ts';
import { tmpDir } from './testTmp.ts';

const tmp = (t: TestContext) => fs.realpathSync.native(tmpDir('w11567-owners-', t));

test('an agent stays its project\'s over a restart, and one two projects claim is nobody\'s for good', async (t) => {
  const file = path.join(tmp(t), 'owners.json');
  const said: string[] = [];
  const a = new OwnerRecord(file, (l) => said.push(l));
  assert.equal(a.agentOf('a1'), undefined);
  a.agents(['A1', 'b2'], 'demo');
  a.agents(['b2'], 'hub');
  await a.saved();
  const b = new OwnerRecord(file, (l) => said.push(l));
  assert.equal(b.agentOf('a1'), 'demo');
  assert.equal(b.agentOf('b2'), undefined);
  b.agents(['b2'], 'hub');
  b.agents(['b2'], 'demo', Date.now() + AGENT_KEPT_MS / 2);
  assert.equal(b.agentOf('b2'), undefined);
  await b.saved();
  assert.equal(said.length, 1);
  assert.match(said[0], /b2 is claimed by demo and hub/);
});

test('light folders go by path, and each daemon\'s list replaces only its own', async (t) => {
  const dir = tmp(t);
  const r = new OwnerRecord(path.join(dir, 'owners.json'), assert.fail);
  const [one, two] = ['ff', 'ff-demo'].map((root) => path.join(dir, root, 'agent-work', 'agent1'));
  r.lights([one], 'hub');
  r.lights([two], 'demo');
  assert.deepEqual([r.lightOf(one), r.lightOf(two)], ['hub', 'demo']);
  r.lights([], 'hub');
  assert.deepEqual([r.lightOf(one), r.lightOf(two)], [undefined, 'demo']);
  await r.saved();
});

test('an agent gone from here is forgotten after its time, one still here never', async (t) => {
  const r = new OwnerRecord(path.join(tmp(t), 'owners.json'), assert.fail);
  const now = Date.now();
  r.agents(['gone', 'here', 'back'], 'hub', now - AGENT_KEPT_MS - 1);
  r.agents(['back'], 'hub', now);
  r.prune(new Set(['here']), now);
  assert.deepEqual(['gone', 'here', 'back'].map((id) => r.agentOf(id)), [undefined, 'hub', 'hub']);
  await r.saved();
});

test('a record that cannot be read is said and made again', async (t) => {
  const file = path.join(tmp(t), 'owners.json');
  fs.writeFileSync(file, '{"agents":');
  const said: string[] = [];
  const r = new OwnerRecord(file, (l) => said.push(l));
  r.agents(['a1'], 'hub');
  await r.saved();
  assert.equal(said.length, 1);
  assert.equal(new OwnerRecord(file, assert.fail).agentOf('a1'), 'hub');
});

interface Inside {
  onMessage(m: unknown): void;
  entries: Map<string, unknown>;
  ownerRecord: OwnerRecord;
  recordAgentsHere(): void;
  recordLightHere(): void;
  rootShared(): boolean;
  ownLight(): string[];
}

function daemon(t: TestContext, project?: string, root = path.join(tmp(t), 'ff')) {
  const work = path.join(root, 'sandboxes', 'agent-work');
  fs.mkdirSync(work, { recursive: true });
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', ...(project ? { project } : {}), root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes'), max: 1 } } as unknown as DaemonConfig);
  fs.mkdirSync(appDirOfConfig(cfg), { recursive: true });
  const d = new Daemon(cfg, (info) => ({ info, live: false, send() {}, stop() {}, interrupt: async () => {} }) as unknown as SessionHandle, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as unknown as Probes);
  const host = (id: string, scope?: string) => {
    const dir = path.join(hostsDir(appDirOfConfig(cfg)), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'place.json'), JSON.stringify({ cwd: root, ...(scope ? { scope } : {}) }));
    return dir;
  };
  return { x: d as unknown as Inside, root, work, host };
}

test('a daemon\'s agents from before the labels are its own, and stay so once their host folder is gone', async (t) => {
  const { x, host } = daemon(t);
  const old = host('old');
  host('theirs', 'demo');
  x.recordAgentsHere();
  assert.deepEqual(['old', 'theirs', 'never'].map((id) => x.ownerRecord.agentOf(id)), ['hub', 'demo', undefined]);
  fs.rmSync(old, { recursive: true });
  assert.equal((x as unknown as { labels: { session(id: string): string | undefined } }).labels.session('old'), 'hub');
  await x.ownerRecord.saved();
});

test('a daemon writes down its light folders: all on its own root, only those it made on a shared one', async (t) => {
  const { x, work } = daemon(t);
  const at = (id: string) => path.join(work, id);
  fs.mkdirSync(at('agent1'));
  fs.mkdirSync(at('agent2'));
  const refresh = () => (x as unknown as { light: { refresh(): Promise<void> } }).light.refresh();
  await refresh();
  x.recordLightHere();
  assert.deepEqual([at('agent1'), at('agent2')].map((p) => x.ownerRecord.lightOf(p)), ['hub', 'hub']);

  x.rootShared = () => true;
  x.ownLight = () => ['agent1'];
  x.recordLightHere();
  assert.deepEqual([at('agent1'), at('agent2')].map((p) => x.ownerRecord.lightOf(p)), ['hub', undefined], 'the other project made agent2');

  fs.rmSync(at('agent1'), { recursive: true });
  await refresh();
  x.recordLightHere();
  assert.equal(x.ownerRecord.lightOf(at('agent1')), undefined, 'a folder that is gone is nobody\'s');
  await x.ownerRecord.saved();
});

test('a light folder on a disk that is away stays on record', async (t) => {
  const { x, work } = daemon(t);
  const one = path.join(work, 'agent1');
  fs.mkdirSync(one);
  const light = (x as unknown as { light: { refresh(): Promise<void>; list(): unknown[]; onDisk(id: string): boolean | undefined } }).light;
  await light.refresh();
  x.recordLightHere();
  light.list = () => [];
  light.onDisk = () => undefined;
  x.recordLightHere();
  assert.equal(x.ownerRecord.lightOf(one), 'hub');
  await x.ownerRecord.saved();
});

test('the door knows a light folder and the files in it by their owner, from the moment it is made', async (t) => {
  const { x, work } = daemon(t);
  const d = x as unknown as { light: { refresh(): Promise<void>; create(id: string): string | Promise<string> }; createLight(id: string): Promise<string>; labels: { sandbox(id: string): string | undefined; file(p: string): string | undefined } };
  const at = path.join(work, 'agent3');
  x.ownerRecord.lights([at], 'demo');
  assert.equal(d.labels.sandbox('agent3'), 'demo');
  assert.match(await d.createLight('agent3'), /^Made /);
  assert.deepEqual([d.labels.sandbox('agent3'), d.labels.sandbox('agent4'), d.labels.sandbox('alpha')], ['hub', undefined, undefined]);
  assert.equal(d.labels.file(path.join(at, 'repo', 'a.png')), 'hub');
  assert.equal(d.labels.file(path.join(at, '..odd', 'a.png')), 'hub');
  for (const out of [`${at}0`, path.join(at, '..', 'agent4', 'a.png'), work]) assert.equal(d.labels.file(out), undefined, out);
  await x.ownerRecord.saved();
});

test('work from before the labels can be stopped and cleaned up by its own project after a fresh start, by no other', async (t) => {
  const before = daemon(t, 'demo');
  for (const id of ['old', 'ended']) before.host(id);
  const folder = path.join(before.work, 'agent1');
  fs.mkdirSync(folder);
  const refresh = (x: Inside) => (x as unknown as { light: { refresh(): Promise<void> } }).light.refresh();
  await refresh(before.x);
  before.x.recordAgentsHere();
  before.x.recordLightHere();
  await before.x.ownerRecord.saved();
  fs.rmSync(path.join(hostsDir(appDirOfConfig((before.x as unknown as { cfg: DaemonConfig }).cfg)), 'ended'), { recursive: true });

  const { x } = daemon(t, 'demo', before.root);
  const { labels } = x as unknown as { labels: Owners };
  const own: DoorLink = { scope: 'demo', main: false };
  const ask = (link: DoorLink, m: Record<string, unknown>) => doorRefusal(m as unknown as ToDaemon, link, labels);
  const asked: Record<string, unknown>[] = [
    ...['stop', 'interrupt', 'compact', 'mode', 'decide', 'remove'].flatMap((type) => ['old', 'ended'].map((sessionId) => ({ type, sessionId }))),
    { type: 'sandbox', id: 'q', op: 'delete', sandbox: 'agent1' },
    { type: 'fs', id: 'q', op: 'read', path: path.join(folder, 'a.png') },
    { type: 'send', info: { id: 'new' }, spec: { sandbox: 'agent1' } },
  ];
  for (const m of asked) {
    const what = JSON.stringify(m);
    assert.equal(ask(own, m), undefined, what);
    assert.equal(ask({ scope: 'other', main: false }, m)?.foreign, true, what);
    assert.equal(ask({ scope: 'hub', main: true, game: true }, m)?.foreign, true, what);
  }
  assert.match(ask(own, { type: 'stop', sessionId: 'stranger' })!.why, /nothing says whose/, 'one nobody wrote down is kept');
  await x.ownerRecord.saved();
});
