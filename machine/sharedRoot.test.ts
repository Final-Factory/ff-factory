import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from './daemon.ts';
import { peerView, readSharedRootFacts, SHARED_ROOT, sharedRootFactsFile, type SharedRootFacts, type SharedRootPeer } from './sharedRoot.ts';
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
