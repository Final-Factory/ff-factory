// w11175: two daemons on one worker root (a full-profile project child and its parent): the parent alone judges the old results in
// timing/runs, and only while the child says that it plays no timed run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Daemon } from '../machine/daemon.ts';
import { TimedRunner } from '../machine/timedRunner.ts';
import { SHARED_ROOT, SharedRootPeers, peerView, sharedRootFactsFile, sharedRootFactsSettled, writeSharedRootFacts, type SharedRootFacts } from '../machine/sharedRoot.ts';
import { SMALL_LEAVING_RULE } from './smallLeavings.ts';

const NOW = Date.now();
const facts = (o: Partial<SharedRootFacts> = {}): SharedRootFacts => ({ at: new Date(NOW).toISOString(), project: 'made-up', pid: 1, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], ...o });

test('w11175: a peer holds the timed runs while it plays one, is silent, too old to say, or unread; one that says no, or is gone for good, does not', () => {
  const hold = (f: SharedRootFacts | undefined, retired = false) => peerView([{ file: 'x', ...(retired ? { retired: true } : {}) }], NOW, () => f).timedHold;
  assert.equal(hold(facts({ timedRun: false })), undefined);
  // Not linked to its portal: it still knows whether it plays one.
  assert.equal(hold(facts({ timedRun: false, connected: false })), undefined);
  assert.match(hold(facts({ timedRun: true })) ?? '', /made-up's daemon plays a timed run/);
  assert.match(hold(facts()) ?? '', /has not said lately/);
  assert.match(hold(facts({ timedRun: false, at: new Date(NOW - SHARED_ROOT.MAX_AGE_MS - 1000).toISOString() })) ?? '', /has not said lately/);
  assert.match(hold(undefined) ?? '', /has not said what it holds/);
  assert.equal(hold(facts({ timedRun: true }), true), undefined);
  // One of two is enough.
  const two = peerView([{ file: 'a' }, { file: 'b' }], NOW, (f) => facts({ timedRun: f === 'b' }));
  assert.match(two.timedHold ?? '', /plays a timed run/);
});

test('w11175: before a delete the word must be as young as any delete needs, and a link to its portal is not asked for', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11175-word-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'f.json');
  const hold = async (o: Partial<SharedRootFacts>) => {
    writeSharedRootFacts(file, facts(o));
    return new SharedRootPeers(() => [{ file }], () => NOW).timedHoldForDelete();
  };
  assert.equal(await hold({ timedRun: false, connected: false }), undefined);
  assert.match((await hold({ timedRun: true })) ?? '', /plays a timed run/);
  assert.match((await hold({ timedRun: false, at: new Date(NOW - SHARED_ROOT.DELETE_AGE_MS - 5000).toISOString() })) ?? '', /last said whether it plays a timed run 35 s ago/);
  assert.equal(await new SharedRootPeers(() => []).timedHoldForDelete(), undefined);
});

test('w11175: a runner that cannot tell the other daemon still plays its runs, one after the other', async () => {
  const played: string[] = [];
  const said: string[] = [];
  const runner = new TimedRunner({ log: (l: string) => said.push(l), send: () => {}, busyChanged: () => { throw new Error('disk full'); } } as unknown as ConstructorParameters<typeof TimedRunner>[0]);
  const r = runner as unknown as { run(o: { id: string }): Promise<void>; enqueue(o: unknown): void };
  r.run = async (o) => void played.push(o.id);
  for (const id of ['tr_a', 'tr_b']) r.enqueue({ id, requests: ['w1'] });
  for (let i = 0; i < 100 && (played.length < 2 || runner.busy()); i++) await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(played, ['tr_a', 'tr_b']);
  assert.equal(runner.busy(), false);
  assert.ok(said.some((l) => l.includes('disk full')));
});

test("w11175: the daemon's plan asks for the other's timed runs, and its runner tells the other when one begins and ends", () => {
  const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
  for (const x of ['peerTimed: () => this.peerTimed(),', 'busyChanged: () => this.writeSharedRootFacts(true),']) assert.ok(src.includes(x), x);
});

interface Inner {
  timed?: { busy(): boolean; active(): string[]; daemonStops(): void };
  timedSent?: ReadonlySet<string>;
  welcomed: boolean;
  procs(): Promise<unknown[]>;
  freshProcs: unknown;
  sharedRootPeers: () => { file: string }[];
  children?: { hasFullProfile: () => boolean };
  writeSharedRootFacts(): void;
  peerTimed(): string | undefined;
  cleanupBusyNow(): (it: { path: string; rule: string; why: string; base: string }) => Promise<string | undefined>;
}

const timed = (busy: () => boolean) => ({ busy, active: () => [] as string[], daemonStops() {} });

function daemons(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11175-timed-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (app: string, extra: object) => {
    fs.mkdirSync(app, { recursive: true });
    const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11175-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as ConstructorParameters<typeof Daemon>[0]);
    t.after(() => d.shutdown());
    const i = d as unknown as Inner;
    Object.assign(i, { welcomed: true, freshProcs: undefined });
    i.procs = async () => [];
    return i;
  };
  const [pa, ca] = [path.join(root, 'daemon'), path.join(root, 'child-daemon')];
  const parent = make(pa, {});
  const child = make(ca, { parentAdmission: path.join(ca, 'channel.json'), sharedRoot: true, project: 'made-up' });
  const share = () => {
    parent.sharedRootPeers = () => [{ file: sharedRootFactsFile(ca) }];
    child.sharedRootPeers = () => [{ file: sharedRootFactsFile(pa) }];
    if (parent.children) parent.children.hasFullProfile = () => true;
  };
  return { root, parent, child, share };
}

test('w11175: right before the delete the parent asks for the child\'s word anew, and the child never judges the folder', async (t) => {
  const { root, parent, child, share } = daemons(t);
  const childFacts = sharedRootFactsFile(path.join(root, 'child-daemon'));
  const run = path.join(root, 'timing', 'runs', 'tr_0a1b2c');
  fs.mkdirSync(run, { recursive: true });
  const old = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(run, old, old);
  parent.timedSent = new Set(['tr_0a1b2c']);
  const it = { path: run, rule: SMALL_LEAVING_RULE, why: 'x', base: path.dirname(run) };
  const why = () => parent.cleanupBusyNow()(it);
  assert.equal(await why(), undefined, 'alone on its root');
  share();
  assert.match((await why()) ?? '', /has not said/);
  // The child's own runner, its run held open: it says so by itself when the run begins and ends.
  let end = () => {};
  const runner = child.timed as unknown as { run(o: unknown): Promise<void>; enqueue(o: unknown): void };
  assert.ok(child.timed instanceof TimedRunner);
  runner.run = () => new Promise<void>((r) => (end = r));
  child.writeSharedRootFacts();
  assert.equal(await why(), undefined, 'the child plays none');
  runner.enqueue({ id: 'tr_child', requests: ['w1'] });
  await sharedRootFactsSettled(childFacts);
  assert.match((await why()) ?? '', /made-up's daemon plays a timed run/);
  end();
  await new Promise((r) => setTimeout(r, 50));
  await sharedRootFactsSettled(childFacts);
  parent.timed = timed(() => true);
  assert.match((await why()) ?? '', /in flight here/);
  parent.timed = timed(() => false);
  assert.equal(await why(), undefined);
  parent.timedSent = undefined;
  assert.match((await why()) ?? '', /may exist only here/);
  assert.match(child.peerTimed() ?? '', /main daemon judges them/);
});
