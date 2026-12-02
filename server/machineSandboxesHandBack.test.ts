import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './proc.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { pairRoom, warmText } from '../shared/capacity.ts';
import { until, twoSandboxes } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: a sandbox handed back by a release build or handed to new work, the version file_ffbox_symbols takes, and the sandboxes a repeat pair run carries.
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesTrim.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

test('w1856: a release build hands its sandbox back: switch_branch onto urgent/<v> remembers the branch, build_plan done puts it back, and new work never starts on a release branch', async (t) => {
  const { r, mm, sessions, agents, sbOf, path1, gitNow } = await twoSandboxes(t);
  // The builder (here the worker that was in sb1 on feature/w1, as c28c5061's branch was in BEAST's slot1) puts the sandbox
  // on the bump commit, as the urgent-release skill says (step 3.1).
  const w = mm.createSession('pc', { kind: 'worker', title: 'w1836: the 1.0.0.12 urgent release', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  const said = await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'urgent/1.0.0.12', createFrom: 'origin/master', callerSessionId: w.info.id });
  assert.match(said, /pc\/sb1 is on a release branch now: build_plan done puts it back on feature\/w1 \(w1856\); commit nothing on it\./);
  assert.equal(r.git(path1, 'branch', '--show-current'), 'urgent/1.0.0.12');
  assert.deepEqual({ from: w.info.releaseSwitch?.from, to: w.info.releaseSwitch?.to, sandbox: w.info.releaseSwitch?.sandbox }, { from: 'feature/w1', to: 'urgent/1.0.0.12', sandbox: 'sb1' });

  // build_plan done: back on the branch it left, the record gone.
  const plan = { machine: 'pc', what: 'the 1.0.0.12 urgent release', builder: w.info.id, requests: [], by: `worker ${w.info.id}`, declaredAt: Date.now(), dueAt: Date.now(), told: {}, paused: [], moved: [], kept: [] };
  const notes = await agents.handBackRelease(plan, w.info.id);
  assert.deepEqual(notes.map((n) => n.replace(/ \(.*\)$/, '')), ['pc/sb1 is back on feature/w1, off the release branch urgent/1.0.0.12']);
  assert.equal(r.git(path1, 'branch', '--show-current'), 'feature/w1');
  assert.equal(w.info.releaseSwitch, undefined);
  assert.deepEqual(await agents.handBackRelease(plan, w.info.id), [], 'nothing left to put back');

  // Left on a release branch with nobody there (the builder's request closed and it stopped): new work starts on a fresh
  // branch, never on urgent/<v>.
  await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'urgent/1.0.0.12', callerSessionId: w.info.id });
  w.stop();
  await until('w stopped', () => !w.live);
  // Its request closed, so the release pass released the sandbox (placeReleased), as after w1836.
  delete w.info.releaseSwitch;
  w.info.placeReleased = { at: new Date().toISOString(), sandbox: 'sb1', branch: 'urgent/1.0.0.12', why: 'its work is over: its request is closed (w1836 done)' };
  await gitNow('sb1');
  const prep = await agents.prepareForNewWork('pc/sb1', undefined, 'W1767');
  assert.equal(prep.branch, 'sandbox/sb1-w1767', prep.note);
  assert.match(prep.note, /^ Handed over first: pc\/sb1 was on the release branch urgent\/1\.0\.0\.12, which a release build left it on \(w1856\)/);
  assert.equal(r.git(path1, 'branch', '--show-current'), 'sandbox/sb1-w1767');
  assert.equal(sbOf('sb1')!.branch, 'sandbox/sb1-w1767');
});

test("w5550: file_ffbox_symbols takes a version only from the request whose switch_branch onto urgent/<v> built it", async (t) => {
  const { store, mm, sessions, agents } = await twoSandboxes(t);
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const work = (id: string, sid: string): WorkItem => ({ id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionIds: [sid], overlaps: [], asks: 0, log: [] });
  // The builder of the urgent release (w5600) and another worker (w5601) in the other sandbox.
  const b = mm.createSession('pc', { kind: 'worker', title: 'w5600: the 1.0.0.20 urgent release', permissionMode: 'default', sandbox: 'sb1' });
  const o = mm.createSession('pc', { kind: 'worker', title: 'w5601: other work', permissionMode: 'default', sandbox: 'sb2' });
  store.putWork(work('w5600', b.info.id));
  store.putWork(work('w5601', o.info.id));
  store.workSeq = Math.max(store.workSeq, 5601);
  sessions.send(b.info.id, 'go');
  sessions.send(o.info.id, 'go');
  await until('both live and idle', () => b.live && b.info.status === 'idle' && o.live && o.info.status === 'idle');
  const file = (s: SessionInfo, version: string) => (agents as unknown as { fileFfboxSymbols: (i: SessionInfo, a: Record<string, unknown>) => Promise<string> }).fileFfboxSymbols(s, { version, entries: [{ app: 'main', platform: 'WindowsPlayer', attachment: 'att_aaaaaaaaaaaa' }] });

  // Nobody built 1.0.0.20 yet: refused for both.
  assert.match(await file(b.info, '1.0.0.20'), /^Refused \(w5550\): no urgent build of 1\.0\.0\.20 is recorded/);
  // The builder's switch onto urgent/1.0.0.20 (urgent-release.md 3.1) records w5600's build.
  await agents.switchBranch({ sandbox: 'pc/sb1', branch: 'urgent/1.0.0.20', createFrom: 'origin/master', callerSessionId: b.info.id });
  assert.deepEqual(agents.symbolOwners.get('1.0.0.20')?.builds.map((x) => [x.workIds, x.session, x.machine, x.sandbox]), [[['w5600'], b.info.id, 'pc', 'sb1']]);
  // Another request's build: refused. An unknown version: refused.
  assert.match(await file(o.info, '1.0.0.20'), /^Refused \(w5550\): 1\.0\.0\.20 was built for w5600, not for your request \(w5601\)/);
  assert.match(await file(b.info, '1.0.0.21'), /^Refused \(w5550\): no urgent build of 1\.0\.0\.21/);
  // Its own build passes the gate (this harness has no FFBox link, so the next step says so).
  await assert.rejects(file(b.info, '1.0.0.20'), /FFBox is not wired into this server/);
  // w5601 building 1.0.0.20 too (its own switch onto urgent/1.0.0.20; git keeps one branch in one worktree, so recorded
  // here as the switch records it) makes it a builder, but symbols w5600 filed are never overwritten by it.
  agents.symbolOwners.recordFiling('1.0.0.20', b.info.id, ['w5600']);
  agents.symbolOwners.recordSwitch('urgent/1.0.0.20', o.info.id, ['w5601'], 'pc', 'sb2');
  assert.match(await file(o.info, '1.0.0.20'), /^Refused \(w5550\): 1\.0\.0\.20's symbols were filed by w5600/);
});

test('w1944: a sandbox being handed to new work (its editor stopped, its branch switched, before the worker exists) is not free: no room for it, and a second start into it is refused', async (t) => {
  const { mm, sessions, agents, gitNow } = await twoSandboxes(t);
  const w = mm.createSession('pc', { kind: 'worker', title: 'w1935 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  w.stop();
  await until('w stopped', () => !w.live);
  // It released sb1 on its own branch while it waits on CI, as 604a6cdc released biscuit/slot1 at 01:12:48Z.
  w.info.placeReleased = { at: new Date().toISOString(), sandbox: 'sb1', branch: 'feature/w1', why: 'it waits on CI (w1935)' };
  await gitNow('sb1');
  const free = () => agents.places().find((p) => p.id === 'pc')!.freeSandboxes;
  assert.equal(free(), 2);
  let open!: () => void;
  const gate = new Promise<void>((res) => (open = res));
  const hands = mm as unknown as { switchBranch: (...a: unknown[]) => Promise<unknown> };
  const real = hands.switchBranch.bind(mm);
  hands.switchBranch = async (...a: unknown[]) => {
    await gate;
    return real(...a);
  };
  const prep = agents.prepareForNewWork('pc/sb1', undefined, 'W1911');
  await until('sb1 handed', () => free() === 1);
  await assert.rejects(agents.prepareForNewWork('pc/sb1', undefined, 'W1917'), /sandbox pc\/sb1 is being handed to new work W1911 now/);
  open();
  const done = await prep;
  assert.equal(done.branch, 'sandbox/sb1-w1911', done.note);
  // Handed over and no worker started in it (a failed start): free again.
  assert.equal(free(), 2);
});

test('w4925: a repeat pair run for the same request carries the sandboxes its last run used, says so to the dispatcher, and prefers their computers', async (t) => {
  const { store, sessions, mm, agents } = await twoSandboxes(t);
  const w = mm.createSession('pc', { kind: 'worker', title: 'w4880 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const now = new Date().toISOString();
  const item: WorkItem = { id: 'w4880', title: 'Black hole station fix', brief: 'Do it.', priority: 'urgent', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: now, updatedAt: now, sessionIds: [w.info.id], overlaps: [], asks: 0, log: [] };
  store.putWork(item);
  store.workSeq = Math.max(store.workSeq, 4880);
  const o = agents.orchestrators;
  const first = /^Filed (w\d+)/.exec(o.filePair(w.info.id, { what: 'MP pair on PR #3990', brief: 'Run the MP pair on the branch.', commit: '9cc67303f5c7' }))![1];
  assert.equal(store.work.get(first)!.pair?.warm, undefined, 'a first run has no earlier one');
  o.pairStarted(first, [{ session: 's-leg1', sandbox: 'biscuit/slot2' }]);
  // It ran and reported (here: closed by hand); the fix is pushed and its worker asks again.
  store.putWork({ ...store.work.get(first)!, status: 'done', outcome: 'FAIL: did not compile' });
  store.putWork({ ...store.work.get('w4880')!, status: 'active', blocked: undefined });
  const again = /^Filed (w\d+)/.exec(o.filePair(w.info.id, { what: 'MP pair on PR #3990', brief: 'Run the MP pair on the fixed branch.', commit: 'd56c9f7ec6' }))![1];
  const p = store.work.get(again)!;
  assert.deepEqual(p.pair?.warm, { from: first, legs: ['biscuit/slot2'] });
  assert.ok(p.brief.includes(warmText(p.pair!.warm!)), p.brief);
  assert.match(warmText(p.pair!.warm!), new RegExp(`^Its request's last pair run, ${first}, ran in biscuit/slot2: start its leg there when it is FREE .*never wait for it\.$`));
  // pairRoom: the warm computer first among those with room; a cached player of the commit still wins.
  const fit = { m5: { platform: 'darwin' }, pc: { platform: 'win32' }, biscuit: { platform: 'win32' } };
  assert.deepEqual(pairRoom(p, ['pc', 'biscuit'], fit).pick, ['biscuit']);
  assert.deepEqual(pairRoom({ pair: { ...p.pair!, warm: undefined } }, ['pc', 'biscuit'], fit).pick, ['pc'], 'without it, placement\'s own order');
  w.stop();
  await until('w stopped', () => !w.live);
});
