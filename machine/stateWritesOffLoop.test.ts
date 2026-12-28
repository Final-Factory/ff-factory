/**
 * w11748: the daemon's own state files are written with no look at the disk on the event loop, and each write still refuses a
 * link or a junction in the way. No time is measured here: the synchronous calls are counted.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts from its import on
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopFsChecksForTests } from '../server/fsChecks.ts';
import { tmpDir } from '../server/testTmp.ts';
import { lookCount } from './abandonedGit.ts';
import { CI_RUNNER_PLAN_STATE, CiRunnerScale, writePlanFile } from './ciRunnerScale.ts';
import { Daemon } from './daemon.ts';
import { daemonStateFile, stateWritesDone, writeDaemonStateLater } from './daemonState.ts';
import { loadGateFile, writeLoadGateFileLater, type LoadGateState } from './loadRunners.ts';
import { runnerEnvOps } from './runnerEnv.ts';
import { readListenerHealState, writeListenerHealState } from './runnerListenerHeal.ts';
import { writeUnitHealsLater } from './runnerUnits.ts';

const rootOf = (t: TestContext) => {
  const dir = fs.realpathSync.native(tmpDir('w11748-', t));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  return { dir, root };
};

/** Every state a running daemon writes again and again; the load gate's logs a failed write in place of rejecting. */
const writers: Record<string, (root: string, said: string[]) => unknown> = {
  'the CI runner plan': (root) => writePlanFile(root, '{}'),
  'the load gate': (root, said) => writeLoadGateFileLater(root, { closed: false, suspended: [] }, (l) => said.push(l)),
  "the units' restarts": (root) => writeUnitHealsLater(root, {}),
  "the listeners' restarts": (root) => writeListenerHealState(root, { restarts: {} }),
  "the runners' environment": (root) => runnerEnvOps({ platform: 'win32', workerRoot: root, home: root, uid: 0, exec: async () => '' }).writeState({ restarting: [], done: {} }),
  'the count of looks for abandoned git': (root) => lookCount({ root }).write(1),
};

for (const [what, write] of Object.entries(writers))
  test(`${what}: written with no look on the loop, and a link in the way is refused at each write`, async (t) => {
    const { dir, root } = rootOf(t);
    const far = path.join(dir, 'far');
    const own = path.join(root, 'tmp-daemon');
    fs.mkdirSync(far);
    const seen = syncLooks(t);
    const said: string[] = [];
    /** One write, and no look on the loop from its call to its end (the test's own looks around it are not counted). */
    const once = async () => {
      const from = seen.length;
      try {
        await write(root, said);
      } finally {
        assert.deepEqual(seen.slice(from), [], 'nothing was looked at on the loop');
      }
    };
    const refused = async () => {
      const before = said.length;
      const threw = await once().then(() => '', (e: Error) => e.message);
      assert.match(threw || said.slice(before).join(), /is a link or a junction/);
      assert.deepEqual(fs.readdirSync(far), [], 'nothing written where it leads');
    };
    await once();
    assert.deepEqual(said, []);
    assert.ok(fs.readdirSync(own).some((n) => n.endsWith('.json')));
    // The folder was a real one a write ago: nothing of that answer is kept.
    fs.renameSync(own, path.join(dir, 'was'));
    fs.symlinkSync(far, own, 'junction');
    await refused();
    await refused();
    fs.renameSync(own, path.join(dir, 'link'));
    fs.renameSync(path.join(dir, 'was'), own);
    said.length = 0;
    await once();
    assert.deepEqual(said, []);
  });

test("the listeners' restarts are read with no look on the loop, and a lost thread is not taken for none kept", async (t) => {
  const { root } = rootOf(t);
  await writeListenerHealState(root, { restarts: { r: [1, 2] } });
  const seen = syncLooks(t);
  assert.deepEqual(await readListenerHealState(root, () => {}), { restarts: { r: [1, 2] } });
  assert.deepEqual(seen, []);
  // Stopped first, asked at once after it: a quick thread could answer an ask made before the stop (as in w10397's test).
  const stopped = stopFsChecksForTests();
  const read = assert.rejects(readListenerHealState(root, () => {}), /the file-check thread stopped/);
  await stopped;
  await read;
});

test('writes land in the order they are asked for, and a process about to exit can wait for them', async (t) => {
  const { root } = rootOf(t);
  for (let i = 0; i < 50; i++) void writeDaemonStateLater(root, 'x.json', String(i));
  await stateWritesDone();
  assert.equal(fs.readFileSync(daemonStateFile(root, 'x.json'), 'utf8'), '49');
});

test("a new plan from the portal is kept with no look on the loop, and one that cannot be is said", async (t) => {
  const { dir, root } = rootOf(t);
  const lines: string[] = [];
  const scale = new CiRunnerScale({ read: () => undefined, write: (s: string) => writePlanFile(root, s), log: (l: string) => lines.push(l), now: () => 0, runners: async () => [] } as never);
  const seen = syncLooks(t);
  scale.setPlan({ on: ['a'], off: ['b'], why: 'x' });
  await stateWritesDone();
  assert.deepEqual(seen, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(daemonStateFile(root, CI_RUNNER_PLAN_STATE), 'utf8')).plan.off, ['b']);
  fs.renameSync(path.join(root, 'tmp-daemon'), path.join(dir, 'was'));
  fs.symlinkSync(path.join(dir, 'was'), path.join(root, 'tmp-daemon'), 'junction');
  scale.setPlan({ on: ['a', 'b'], off: [], why: 'x' });
  await stateWritesDone();
  await new Promise((r) => setImmediate(r));
  assert.match(lines.at(-1)!, /could not keep the plan: .*is a link or a junction/);
});

test("the daemon's own load gate writes with no look on the loop, and its exit waits for the write", async (t) => {
  const { root } = rootOf(t);
  const cfg = { portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 } };
  const d = new Daemon(cfg as never, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never);
  t.after(() => (d as unknown as { timers: NodeJS.Timeout[] }).timers.forEach((x) => clearInterval(x)));
  const seen = syncLooks(t);
  assert.equal(d.loadGate.takeOver(4242, path.join(root, 'runner')), true);
  assert.deepEqual(seen, []);
  await d.exitWhenWritten();
  assert.equal((JSON.parse(fs.readFileSync(loadGateFile(root), 'utf8')) as LoadGateState).suspended[0]?.pid, 4242);
});
