import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon, LEAVE_JOBS_MS, LEAVE_OUTBOX_MS } from './daemon.ts';
import { peerView, readSharedRootFacts, SHARED_ROOT, sharedRootFactsFile, type SharedRootFacts, type SharedRootPeer } from './sharedRoot.ts';
import { AGENT_CAP_REFUSAL } from '../server/machines.ts';
import { tmpDir } from '../server/testTmp.ts';

/** The parts of the daemon these tests ask. */
interface Inner {
  sessionClosed(id: string): boolean;
  portalKnows(id: string): boolean;
  ownPortalKnows(id: string): boolean;
  cleansRoot(): boolean;
  closedSessionDirs(): string[];
  sharedRootPeers(): SharedRootPeer[];
  writeSharedRootFacts(): void;
  rootSandboxes(): { id: string }[];
  portalSessions: Set<string>;
  partKnown: Set<string>;
  resumableOwn: Set<string>;
  owners?: Record<string, unknown>;
  mayReturn?: Set<string>;
  staleCtx?: unknown;
  welcomed: boolean;
  ws?: unknown;
  cleanupSettings: { staleOutput?: Record<string, unknown> };
  children?: { hasFullProfile(): boolean };
}

/** Two real daemons on one root, as a computer that serves the main portal and Final Factory's runs them. */
function pair(t: TestContext) {
  const root = tmpDir('w11545-shared-', t);
  for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) fs.mkdirSync(path.join(root, 'tmp', `ffa-${id}`), { recursive: true });
  const make = (app: string, extra: object, known: string[]): Inner => {
    fs.mkdirSync(app, { recursive: true });
    const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'shared-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as never);
    t.after(() => d.shutdown());
    const i = d as unknown as Inner;
    i.portalSessions = new Set(known);
    i.owners = {};
    i.mayReturn = new Set();
    i.staleCtx = { at: new Date().toISOString(), open: [], closed: known };
    i.welcomed = true;
    i.ws = { readyState: 1, close() {}, send() {} };
    i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { ...i.cleanupSettings.staleOutput, mode: 'on' } };
    return i;
  };
  const [pa, ca] = [path.join(root, 'daemon'), path.join(root, 'child-daemon')];
  const parent = make(pa, {}, ['aaaaaaaa']);
  const child = make(ca, { parentAdmission: path.join(ca, 'channel.json'), sharedRoot: true, project: 'final-factory' }, ['bbbbbbbb']);
  parent.sharedRootPeers = () => [{ file: sharedRootFactsFile(ca) }];
  child.sharedRootPeers = () => [{ file: sharedRootFactsFile(pa) }];
  if (parent.children) parent.children.hasFullProfile = () => true;
  return { root, parent, child, childFacts: sharedRootFactsFile(ca), ids: (dirs: string[]) => dirs.map((d) => path.basename(d).slice(4)).sort() };
}

const edit = (file: string, f: (x: SharedRootFacts) => void) => {
  const x = readSharedRootFacts(file)!;
  f(x);
  fs.writeFileSync(file, JSON.stringify(x));
};
/** The view is read again at most once a second. */
const later = () => new Promise((r) => setTimeout(r, SHARED_ROOT.READ_MS + 20));

test('w11545: two daemons on one root: only the main one frees the disk, and it judges by both portals', async (t) => {
  const { parent, child, childFacts, ids } = pair(t);
  assert.equal(parent.cleansRoot(), true);
  assert.equal(child.cleansRoot(), false);
  assert.deepEqual(parent.closedSessionDirs(), [], 'the other daemon has said nothing yet: nothing is finished');
  child.writeSharedRootFacts();
  parent.writeSharedRootFacts();
  await later();
  assert.deepEqual(ids(parent.closedSessionDirs()), ['aaaaaaaa', 'bbbbbbbb'], 'each finished by its own portal; cccccccc is known to neither');
  assert.equal(parent.ownPortalKnows('bbbbbbbb'), false, "the other's running programs are not this one's to end");

  for (const [what, hold] of [
    ['a request owns it', (f: SharedRootFacts) => (f.owners = { bbbbbbbb: { requests: [] } as never })],
    ['it runs', (f: SharedRootFacts) => (f.live = ['bbbbbbbb'])],
    ['it may come back', (f: SharedRootFacts) => (f.resumable = ['bbbbbbbb'])],
    ['its requests are partly elsewhere', (f: SharedRootFacts) => (f.partKnown = ['bbbbbbbb'])],
  ] as const) {
    child.writeSharedRootFacts();
    edit(childFacts, hold);
    await later();
    assert.deepEqual(ids(parent.closedSessionDirs()), ['aaaaaaaa'], what);
  }
});

test("w11545: the other daemon's word is missing, old, unlinked or from before its portal's: nothing on the root is finished", async (t) => {
  const { parent, child, childFacts } = pair(t);
  for (const [what, spoil] of [
    ['old', (f: SharedRootFacts) => (f.at = new Date(Date.now() - SHARED_ROOT.MAX_AGE_MS - 5000).toISOString())],
    ['unlinked', (f: SharedRootFacts) => (f.connected = false)],
    ['no owners', (f: SharedRootFacts) => delete f.owners],
  ] as const) {
    child.writeSharedRootFacts();
    edit(childFacts, spoil);
    await later();
    assert.deepEqual(parent.closedSessionDirs(), [], what);
  }
  child.writeSharedRootFacts();
  edit(childFacts, (f) => delete f.known);
  await later();
  assert.equal(parent.sessionClosed('bbbbbbbb'), false, 'a daemon that does not say whom its portal knows: its workers stay');
});

test("w11545: a disconnected project's last word keeps its workers' folders for good; the sandboxes it manages are in the main daemon's view", async (t) => {
  const { parent, child, childFacts } = pair(t);
  child.writeSharedRootFacts();
  edit(childFacts, (f) => {
    f.pool = [{ id: 'slot1', path: '/x/slot1', ready: true, editorRunning: true }];
    f.sessions = ['bbbbbbbb'];
  });
  await later();
  assert.deepEqual(parent.rootSandboxes().map((s) => s.id), ['slot1']);
  const v = peerView([{ file: childFacts, retired: true }], Date.now() + 30 * 86_400_000);
  assert.equal(v.unknown, undefined);
  assert.ok(v.resumable.has('bbbbbbbb'));
  assert.equal(v.known.has('bbbbbbbb'), false);
});

test("w11545: a project's daemon that started again, its portal away: where its workers work is still told, nothing is judged finished", async (t) => {
  const { parent, child, childFacts } = pair(t);
  // A first start: its portal has never answered, and no worker ran there.
  (child as unknown as { welcomed: boolean }).welcomed = false;
  child.owners = undefined;
  child.mayReturn = undefined;
  child.writeSharedRootFacts();
  await later();
  let v = peerView([{ file: childFacts }]);
  assert.equal(v.silent, undefined, 'it holds nothing but what it lists: the main portal goes on starting its own workers');
  assert.ok(v.unknown);
  assert.deepEqual(parent.closedSessionDirs(), []);

  // Later: linked once, then started again without its portal.
  edit(childFacts, (f) => {
    f.owners = { bbbbbbbb: { requests: [], sandbox: 'agent7' } as never };
    f.mayReturn = ['bbbbbbbb'];
    delete f.neverLinked;
  });
  delete (child as unknown as { lastWordMemo?: unknown }).lastWordMemo;
  child.writeSharedRootFacts();
  await later();
  v = peerView([{ file: childFacts }]);
  assert.equal(v.silent, undefined);
  assert.ok(v.unknown, 'not linked: nothing is finished');
  assert.equal(v.owners.bbbbbbbb?.sandbox, 'agent7');
  assert.ok(v.mayReturn.has('bbbbbbbb'));
  assert.deepEqual(parent.closedSessionDirs(), []);

  // Its facts damaged: where its workers work cannot be told, so no folder is taken for free.
  fs.writeFileSync(childFacts, '{');
  delete (child as unknown as { lastWordMemo?: unknown }).lastWordMemo;
  child.writeSharedRootFacts();
  assert.ok(peerView([{ file: childFacts }]).silent);
});

test('w11545: the facts of an unassigned project that cannot be read keep every folder, and hold up no start', (t) => {
  const file = path.join(tmpDir('w11545-retired-', t), 'x.json');
  fs.writeFileSync(file, '{');
  const v = peerView([{ file, retired: true }]);
  assert.ok(v.unknown);
  assert.equal(v.silent, undefined);
});

test('w11545: while the game sandboxes wait to change hands, no new worker is placed in one or counted, and its refusal goes back to the queue', (t) => {
  const { parent } = pair(t);
  let holders: string[] | undefined;
  const sent: { type: string; list?: { id: string; lingering?: unknown[] }[] }[] = [];
  const d = parent as unknown as Omit<Inner, 'children'> & {
    pool: Record<string, unknown>;
    children: unknown;
    handoverHolders(): string[] | undefined;
    handoverBlock(): string | undefined;
    sharedStartRefusal(sandbox: string, id: string): string | undefined;
    reportSandboxes(): void;
    send(m: unknown): void;
    leavingRoot: boolean;
    localStartRefusal(spec: object, id: string): string | undefined;
    fence: { startGate(x: boolean): unknown };
  };
  d.pool.list = () => ['alpha', 'beta'].map((id) => ({ id, path: `/x/${id}`, status: 'ready', createdAt: '2026-12-26T00:00:00Z' }));
  d.pool.inFlight = () => undefined;
  d.send = (m) => void sent.push(m as never);
  d.sharedRootPeers = () => [];
  const kids = d.children as { active?(): boolean } | undefined;
  d.children = { ...kids, waitingForSandboxes: () => 'final-factory', handoverHolders: () => holders, hasFullProfile: () => true, active: () => false, stopAll: async () => {} };
  d.owners = { aaaaaaaa: { requests: [{ id: 'w1' }], sandbox: 'alpha' } };
  holders = d.handoverHolders();
  assert.deepEqual(holders, ['aaaaaaaa alpha']);
  assert.match(d.handoverBlock()!, /alpha \(w1\)/);
  d.reportSandboxes();
  const list = sent.findLast((m) => m.type === 'sandboxes')!.list!;
  assert.equal(list.find((s) => s.id === 'alpha')!.lingering, undefined, 'its own worker goes on there');
  assert.equal(list.find((s) => s.id === 'beta')!.lingering?.length, 1, 'nobody else is placed');

  // The portal placed one there all the same, and says so.
  d.owners = { aaaaaaaa: { requests: [{ id: 'w1' }], sandbox: 'alpha' }, dddddddd: { requests: [{ id: 'w2' }], sandbox: 'beta' } };
  assert.equal(d.sharedStartRefusal('alpha', 'aaaaaaaa'), undefined);
  const no = d.sharedStartRefusal('beta', 'dddddddd');
  assert.match(no!, AGENT_CAP_REFUSAL);
  assert.doesNotMatch(d.handoverBlock()!, /beta/);
  d.owners = { dddddddd: { requests: [{ id: 'w2' }], sandbox: 'beta' } };
  assert.doesNotMatch(d.handoverBlock() ?? '', /still hold/, 'the wait ends with the workers that were there');

  d.sharedRootPeers = () => [{ file: '/nowhere/facts.json' }];
  assert.match(d.sharedStartRefusal('agent3', 'dddddddd')!, AGENT_CAP_REFUSAL);
  d.leavingRoot = true;
  d.fence.startGate = () => ({});
  assert.match(d.localStartRefusal({}, 'dddddddd')!, AGENT_CAP_REFUSAL);
});

test('w11545: a stalled request whose worker left nothing holds no hand-over; one with unsaved files, a live worker, a check-in or open work does', async (t) => {
  const { parent } = pair(t);
  const d = parent as unknown as Omit<Inner, 'children'> & {
    pool: Record<string, unknown>;
    workersOf: { left(id: string): Promise<string[]> };
    handoverHeld(): Map<string, string>;
    sessionLiveOwn(id: string): boolean;
    wakesOwn: Map<string, number>;
    stalledLooks: Map<string, { at: number }>;
  };
  d.pool.list = () => [{ id: 'slot2', path: '/x/slot2', status: 'ready', createdAt: '2026-12-26T00:00:00Z' }];
  let left: string[] | Error = [];
  let looks = 0;
  d.workersOf.left = async () => {
    looks++;
    if (left instanceof Error) throw left;
    return left;
  };
  const owner = (...status: string[]) => (d.owners = { dddddddd: { requests: status.map((s, i) => ({ id: `w${i + 1}`, status: s })), sandbox: 'slot2' } });
  const held = () => d.handoverHeld().get('slot2');
  const looked = async () => (held(), await new Promise((r) => setImmediate(r)), held());
  const again = () => d.stalledLooks.clear();

  owner('stalled', 'done');
  assert.match(held()!, /slot2 \(w1, w2, stalled: its files are being looked at\)/, 'held until it was looked at');
  assert.equal(await looked(), undefined);
  assert.equal(looks, 1, 'one look serves the next asks');

  d.stalledLooks.get('slot2')!.at -= 10 * 60_000;
  left = ['notes.md'];
  assert.match(held()!, /being looked at/, 'an old look frees nothing');
  assert.match((await looked())!, /stalled: unsaved there: notes\.md/);
  again();
  left = new Error('EACCES');
  assert.match((await looked())!, /could not be read \(EACCES\)/);

  again();
  left = [];
  assert.equal(await looked(), undefined);
  for (const s of ['active', 'queued', 'blocked', 'question', 'a status of a newer portal']) {
    owner('stalled', s);
    assert.equal(await looked(), 'slot2 (w1, w2)', s);
  }
  owner('done');
  assert.equal(await looked(), 'slot2 (w1)', 'only a stalled one is passed over');

  owner('stalled');
  d.wakesOwn = new Map([['dddddddd', Date.now() + 60_000]]);
  assert.equal(await looked(), 'slot2 (w1)', 'its check-in brings it back');
  d.wakesOwn = new Map();
  assert.equal(await looked(), undefined);
  // It ran again and stopped: the look from before does not count, nor does one that was under way.
  const live = d.sessionLiveOwn;
  d.sessionLiveOwn = () => true;
  assert.equal(held(), 'slot2 (w1)');
  d.sessionLiveOwn = live;
  left = ['new.txt'];
  assert.match(held()!, /being looked at/);
  assert.match((await looked())!, /new\.txt/);
});

test('w11545: a project being unassigned lets an idle worker\'s job end, and goes once its portal has its last words; neither holds it for ever', (t) => {
  const { child } = pair(t);
  const stops: [string, unknown[]][] = [];
  const worker = (id: string, info: object) => {
    const s = { live: true, info: { id, status: 'idle', ...info }, stop: (...a: unknown[]) => (stops.push([id, a]), (s.live = false)) };
    return s;
  };
  const d = child as unknown as {
    entries: Map<string, unknown>;
    leaveRoot(on: boolean, since?: string): void;
    pool: { inFlight(): string | undefined };
    drained(): boolean;
    nothingRuns(): boolean;
    leavingSince: number;
    quietSince?: number;
    welcomed: boolean;
    ws?: unknown;
    outbox: string[];
  };
  const job = worker('job', { backgroundTasks: 1 });
  d.entries = new Map(Object.entries({ idle: { s: worker('idle', {}) }, job: { s: job }, turn: { s: worker('turn', { status: 'running' }) } }));
  d.leaveRoot(true);
  d.leaveRoot(true);
  assert.deepEqual(stops, [['idle', []]]);
  d.leavingSince -= LEAVE_JOBS_MS;
  d.leaveRoot(true);
  assert.deepEqual(stops, [['idle', []], ['job', [false]]], 'not on purpose: it is told that its job ended');
  assert.equal(d.drained(), false, 'a turn is under way');

  // The hour goes on across a restart of its daemon.
  d.leaveRoot(false);
  job.live = true;
  d.leaveRoot(true, new Date(Date.now() - LEAVE_JOBS_MS).toISOString());
  assert.equal(stops.length, 3);

  d.nothingRuns = () => true;
  d.outbox.push('its last report');
  d.welcomed = false;
  assert.equal(d.drained(), false, 'its portal has not got that');
  d.quietSince! -= LEAVE_OUTBOX_MS;
  const { inFlight } = d.pool;
  d.pool.inFlight = () => 'the sandboxes are being looked over';
  assert.equal(d.drained(), false);
  d.pool.inFlight = inFlight;
  assert.equal(d.drained(), true, 'a portal that stays away does not hold it');
  d.quietSince = undefined;
  d.welcomed = true;
  d.ws = { readyState: 1, bufferedAmount: 0, close() {}, terminate() {}, removeAllListeners() {} };
  assert.equal(d.drained(), false);
  d.outbox.length = 0;
  assert.equal(d.drained(), true);
  d.ws = undefined;
});

test("w11545: a game sandbox that another project's worker has, or may have, is not deleted, released or renamed; none is renamed while they wait to change hands", async (t) => {
  const { parent, child } = pair(t);
  const rig = (d: Inner) => {
    const did: string[] = [];
    const said: { type: string; id?: string; ok?: boolean; text?: string; handedOver?: string }[] = [];
    const x = d as unknown as { pool: Record<string, unknown>; send(m: unknown): void; onMessage(m: unknown): void };
    x.pool.remove = async () => (did.push('delete'), '');
    x.pool.release = () => (did.push('release'), '');
    x.pool.rename = async () => (did.push('rename'), Promise.reject(new Error('made up')));
    x.send = (m) => void said.push(m as never);
    let n = 0;
    return {
      did,
      said,
      ask: async (op: string, sandbox: string) => {
        const id = `q${++n}`;
        x.onMessage({ type: 'sandbox', id, op, sandbox, ...(op === 'rename' ? { to: 'gamma' } : {}) });
        await new Promise((r) => setTimeout(r, 5));
        return said.find((m) => m.type === 'sandbox_result' && m.id === id)!;
      },
    };
  };
  parent.owners = { aaaaaaaa: { requests: [{ id: 'w1' }], sandbox: 'alpha' } };
  parent.writeSharedRootFacts();
  await later();
  const c = rig(child);
  for (const op of ['delete', 'release', 'rename']) assert.match((await c.ask(op, 'alpha')).text!, /another project's worker/, op);
  assert.deepEqual(c.did, []);
  await c.ask('delete', 'beta');
  assert.deepEqual(c.did, ['delete']);

  const p = rig(parent);
  parent.sharedRootPeers = () => [];
  await later();
  const d = parent as unknown as { children: object; reportSandboxes(): void; localStartRefusal(spec: object, id: string): string | undefined; fence: { startGate(x: boolean): unknown } };
  d.children = { ...d.children, waitingForSandboxes: () => 'final-factory', sandboxOwner: () => undefined, handoverHolders: () => undefined, hasFullProfile: () => true, active: () => false, stopAll: async () => {} };
  assert.match((await p.ask('rename', 'alpha')).text!, /wait to change hands to project final-factory/);
  assert.deepEqual(p.did, []);

  // Handed over: the portal is told whose they are, and a start already on its way goes back to the queue.
  d.children = { ...d.children, waitingForSandboxes: () => undefined, sandboxOwner: () => 'final-factory' };
  d.reportSandboxes();
  assert.equal(p.said.findLast((m) => m.type === 'sandboxes')!.handedOver, 'final-factory');
  d.fence.startGate = () => ({});
  assert.match(d.localStartRefusal({ sandbox: 'alpha', cwd: '/x/alpha' }, 'aaaaaaaa')!, AGENT_CAP_REFUSAL);
});

test("w11545: a light folder where a disconnected project's worker was is taken by nobody", (t) => {
  const file = path.join(tmpDir('w11545-light-', t), 'x.json');
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), project: 'final-factory', pid: 1, connected: true, live: [], sessions: ['bbbbbbbb'], folders: [], resumable: [], wakes: [], owners: { bbbbbbbb: { requests: [], sandbox: 'agent7' }, cccccccc: { requests: [], sandbox: 'slot1' } } }));
  assert.deepEqual([...peerView([{ file, retired: true }]).folders], ['agent7'], 'a game sandbox is the main daemon\'s again');
});

test('w11545: neither daemon deletes a light folder the other made, with its worker stopped and no request open, forced or not', async (t) => {
  const { root, parent, child } = pair(t);
  const at = (id: string) => path.join(root, 'agent-work', id);
  for (const id of ['agent1', 'agent2']) {
    fs.mkdirSync(at(id), { recursive: true });
    fs.writeFileSync(path.join(at(id), 'work.txt'), 'x');
  }
  type Wire = { onMessage(m: unknown): void; send(m: unknown): void; out(m: unknown): void; light: Record<string, unknown>; lightMade(): Set<string> };
  const removed: string[] = [];
  const ask = async (i: unknown, m: object) => {
    const w = i as Wire;
    const got: { id?: string; ok?: boolean; text?: string; error?: string }[] = [];
    w.send = w.out = (x) => void got.push(x as (typeof got)[0]);
    w.light.list = () => ['agent1', 'agent2'].map((id) => ({ id, path: at(id), status: 'ready' }));
    w.light.has = () => true;
    w.light.pathOf = at;
    w.light.remove = async (id: string) => (removed.push(id), 'removed');
    w.onMessage({ type: 'sandbox', id: 'q', ...m });
    for (let n = 0; n < 500 && !got.some((x) => x.id === 'q'); n++) await new Promise((r) => setTimeout(r, 10));
    const a = got.find((x) => x.id === 'q');
    return `${a?.ok} ${a?.error ?? a?.text}`;
  };
  (child as unknown as Wire).lightMade().add('agent2');
  child.writeSharedRootFacts();
  parent.writeSharedRootFacts();
  await later();
  for (const op of ['delete', 'release']) for (const force of [false, true]) {
    assert.match(await ask(child, { sandbox: 'agent1', op, force }), /^false .*was not made by this project/, `${op} ${force}`);
    assert.match(await ask(parent, { sandbox: 'agent2', op, force }), /^false .*in use by another project's worker/, `${op} ${force}`);
  }
  assert.deepEqual(removed, []);
  assert.ok(fs.existsSync(path.join(at('agent1'), 'work.txt')) && fs.existsSync(path.join(at('agent2'), 'work.txt')));
  await ask(child, { sandbox: 'agent2', op: 'delete' });
  assert.deepEqual(removed, ['agent2'], 'the control: its own folder it may delete');
});
