/** w11567 step 2: a portal acts on its own project's work only, and the computer is the main portal's. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostsDir } from '../machine/agentHost.ts';
import { appDirOfConfig, Daemon, withRootDefaults, type DaemonConfig, type Probes } from '../machine/daemon.ts';
import { DOOR, doorHolds, doorMode, doorRefusal, type DoorLink, type Owners } from '../machine/door.ts';
import type { ToDaemon } from './machineProtocol.ts';
import type { SessionHandle } from './sessions.ts';
import { tmpDir } from './testTmp.ts';

const labels: Record<string, string> = { mine: 'demo', hubs: 'hub', others: 'other', alpha: 'demo', beta: 'hub' };
const owners: Owners = {
  session: (id) => labels[id],
  sandbox: (id) => labels[id],
  file: (p) => labels[p.split('/')[1]],
  call: (id) => labels[id.replace('call-', '')],
};
const project: DoorLink = { scope: 'demo', main: false };
const main: DoorLink = { scope: 'hub', main: true, game: true };
const ask = (o: Record<string, unknown>, link = project) => doorRefusal(o as unknown as ToDaemon, link, owners);

test("a project's portal gets nothing that acts on the computer, and no type nobody classed", () => {
  for (const [type, cls] of Object.entries(DOOR)) {
    if (cls === 'computer') assert.equal(ask({ type, id: 'q' })?.class, 'computer', type);
    if (cls === 'project' || cls === 'harmless') assert.equal(ask({ type, id: 'q' }), undefined, type);
    if (cls !== 'owned') assert.equal(ask({ type, id: 'q' }, main), undefined, type);
  }
  for (const type of ['a_type_of_tomorrow', 'constructor', '__proto__']) assert.equal(ask({ type })?.class, 'unknown', type);
  assert.equal(ask({ type: 'a_type_of_tomorrow' }, main), undefined);
  assert.ok(ask({ type: 'timed_run', order: { id: 'o' } }));
  assert.equal(ask({ type: 'timed_run', order: { id: 'o' } }, { ...project, game: true }), undefined);
});

test("no portal acts on another project's worker, sandbox, file or call, the main one's neither", () => {
  for (const type of ['stop', 'interrupt', 'compact', 'mode', 'decide', 'remove']) {
    assert.equal(ask({ type, sessionId: 'mine' }), undefined, type);
    assert.equal(ask({ type, sessionId: 'hubs' })?.foreign, true, type);
    assert.equal(ask({ type, sessionId: 'mine' }, main)?.foreign, true, type);
    assert.equal(ask({ type, sessionId: 'unlabelled' })?.foreign, false, type);
    assert.equal(ask({ type, sessionId: 'unlabelled' }, main), undefined, type);
  }
  assert.equal(ask({ type: 'send', info: { id: 'new' }, spec: { sandbox: 'alpha' } }), undefined);
  assert.equal(ask({ type: 'send', info: { id: 'new' }, spec: { sandbox: 'beta' } })?.foreign, true);
  assert.equal(ask({ type: 'send', info: { id: 'others' }, spec: {} })?.foreign, true);
  assert.equal(ask({ type: 'fs', op: 'read', sessionId: 'mine', path: '/tmp-of-it/a.png' }), undefined);
  assert.equal(ask({ type: 'fs', op: 'read', sessionId: 'mine', path: '/beta/a.png' })?.foreign, true);
  assert.ok(ask({ type: 'fs', op: 'read', path: '/nobody/a.png' }));
  assert.equal(ask({ type: 'rpc_result', id: 'call-mine' }), undefined);
  assert.equal(ask({ type: 'rpc_result', id: 'call-gone' }), undefined);
  assert.equal(ask({ type: 'rpc_result', id: 'call-hubs' })?.foreign, true);
  assert.equal(ask({ type: 'switch', id: 'q', branch: 'b', sandbox: 'alpha', seatSessionIds: ['mine', 'hubs'] })?.foreign, true);
  assert.equal(ask({ type: 'sandbox', op: 'create', sandbox: 'fresh' }), undefined);
  assert.ok(ask({ type: 'sandbox', op: 'delete', sandbox: 'fresh' }));
});

test('a light or own-root full project sets its own clean-up, pause, usage and slots; one that shares the main folder does not', () => {
  for (const type of ['activity_config', 'ci_memory', 'cleanup_config', 'ffu_slot_count', 'usage_config']) {
    assert.equal(ask({ type }), undefined, type);
    assert.equal(ask({ type }, main), undefined, type);
    assert.equal(ask({ type }, { ...project, game: true, shared: false }), undefined, type);
    assert.equal(ask({ type }, { ...project, game: true, shared: true })?.class, 'settings', type);
    assert.equal(ask({ type }, { ...project, game: true })?.class, 'settings', type);
  }
});

test('a late word about an agent that has ended is no refusal, unless files of it are left to remove', () => {
  const late = (type: string, files: boolean, running = false) => doorRefusal({ type, sessionId: 'unlabelled' } as unknown as ToDaemon, project, owners, (_id, asked) => !running && !(asked && files));
  for (const type of ['stop', 'interrupt', 'compact', 'mode', 'decide']) {
    assert.equal(late(type, true), undefined, type);
    assert.ok(late(type, true, true), type);
  }
  assert.equal(late('remove', false), undefined);
  assert.ok(late('remove', true));
  assert.ok(doorRefusal({ type: 'stop', sessionId: 'hubs' } as unknown as ToDaemon, project, owners, () => true)?.foreign, 'a label still says whose it was');
  assert.ok(doorRefusal({ type: 'stop', sessionId: '../x' } as unknown as ToDaemon, project, owners, () => true));
  assert.ok(doorRefusal({ type: 'unity', session: 'unlabelled', sandbox: 'alpha' } as unknown as ToDaemon, project, owners, () => true));
});

test('refused class by class, and never what a daemon with one portal does to itself', () => {
  const alone = { ...project, alone: true };
  const computer = ask({ type: 'relocate' })!;
  const foreign = ask({ type: 'stop', sessionId: 'hubs' })!;
  const holds = (link: DoorLink) => (['off', 'warn', 'computer', 'on'] as const).map((m) => [doorHolds(m, computer, link), doorHolds(m, foreign, link)]);
  assert.deepEqual(holds(project), [[false, false], [false, false], [true, false], [true, true]]);
  assert.deepEqual(holds(alone), [[false, false], [false, false], [false, false], [false, true]]);
  assert.deepEqual([undefined, '', 'On ', 'yes', 'off', 'computer'].map(doorMode), ['warn', 'warn', 'on', 'warn', 'off', 'computer']);
});

test('a real daemon: log only leaves everything as it was, "on" spares a worker labelled as another project\'s', (t) => {
  const was = process.env.FF_LINK_DOOR;
  t.after(() => void (was === undefined ? delete process.env.FF_LINK_DOOR : (process.env.FF_LINK_DOOR = was)));
  const root = path.join(fs.realpathSync(tmpDir('w11567-door-', t)), 'ff');
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true });
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo') } as DaemonConfig);
  const d = new Daemon(cfg, (info) => ({ info, live: false, send() {}, stop() {}, interrupt: async () => {} }) as unknown as SessionHandle, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as unknown as Probes);
  const x = d as unknown as { send(m: unknown): void; onMessage(m: unknown): void; entries: Map<string, unknown> };
  const sent: Record<string, unknown>[] = [];
  x.send = (m) => void sent.push(m as Record<string, unknown>);
  const stopped: string[] = [];
  for (const [id, scope] of [['ours', 'hub'], ['theirs', 'demo'], ['old', undefined]] as const) {
    const dir = path.join(hostsDir(appDirOfConfig(cfg)), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'place.json'), JSON.stringify({ cwd: root, ...(scope ? { scope } : {}) }));
    x.entries.set(id, { s: { info: { id }, live: true, stop: () => stopped.push(id) } });
  }
  const stopAll = () => {
    stopped.length = 0;
    for (const sessionId of ['ours', 'theirs', 'old']) x.onMessage({ type: 'stop', sessionId });
    return [...stopped];
  };
  delete process.env.FF_LINK_DOOR;
  assert.deepEqual(stopAll(), ['ours', 'theirs', 'old']);
  process.env.FF_LINK_DOOR = 'computer';
  assert.deepEqual(stopAll(), ['ours', 'theirs', 'old']);
  process.env.FF_LINK_DOOR = 'on';
  assert.deepEqual(stopAll(), ['ours', 'old']);
  x.onMessage({ type: 'interrupt', sessionId: 'theirs', id: 'i1' });
  const gone = (d as unknown as { gone(id: string, files: boolean): boolean }).gone;
  assert.deepEqual([gone('old', false), gone('never', false), gone('never', true)], [false, true, true]);
  x.entries.delete('old');
  assert.deepEqual([gone('old', false), gone('old', true)], [true, false], 'its host folder is still there');
  const said = sent.find((m) => m.type === 'interrupt_result');
  assert.equal(said?.id, 'i1');
  assert.match(String(said?.text), /project demo's/);
});
