/** w11567 step 4: a project's daemon inside the main one's process leaves alone what is the process's own, and never ends it. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Daemon, type DaemonConfig } from '../machine/daemon.ts';
import { ownProcessEnv, splitProcessEnv } from './projectProcessEnv.ts';
import { inProject, type ProjectRun } from './projectRun.ts';
import type { SessionHandle } from './sessions.ts';
import { FAKE_PROBES, until } from './testMachine.ts';
import { tmpDir } from './testTmp.ts';

const WATCHERS = ['loopWatch', 'stallProfiler', 'freezeWatch'] as const;

/** Starts a daemon with a root and no portal; the lines it logs while it starts and stops. */
function start(t: TestContext, dir: string, id: string) {
  const root = path.join(dir, id);
  fs.mkdirSync(root);
  const cfg: DaemonConfig = { portalUrl: 'http://127.0.0.1:1', id, token: 't', repoPath: root, root, appDir: path.join(root, 'daemon'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, cleanup: { everyMinutes: 0 }, project: id } as DaemonConfig;
  const d = new Daemon(cfg, () => ({}) as SessionHandle, FAKE_PROBES);
  d.start();
  t.after(async () => {
    d.shutdown();
    await d.written();
  });
  return d;
}
const watchersOf = (d: Daemon) => WATCHERS.filter((w) => (d as unknown as Record<string, unknown>)[w]);

test('its start sets no watcher, exit hook or variable of the process, its lines name it, and its end is its own', async (t) => {
  const dir = tmpDir('w11567-inside-'); // not with t: that would remove it before the daemons in it are shut down
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.join(' ')));
  splitProcessEnv();
  const before = { ...process.env };
  const hooks = () => ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'].map((e) => process.listenerCount(e));
  // Only on Windows; the other exit hook of a start removes the project's own list of open messages (handling.ts).
  const marksEnd = () => process.listeners('exit').some((f) => String(f).includes('endingMarker'));
  const hooked = hooks();
  const exit = t.mock.method(process, 'exit', () => undefined as never);

  const ended: number[] = [];
  const p: ProjectRun = { name: 'light-one', env: ownProcessEnv(before), inside: { end: (code) => void ended.push(code) } };
  const d = inProject(p, () => start(t, dir, 'light-one'));
  assert.deepEqual(watchersOf(d), []);
  assert.deepEqual([hooks(), marksEnd()], [hooked, false]);
  assert.deepEqual({ ...process.env }, before);
  assert.ok(lines.length > 5);
  assert.deepEqual(lines.filter((l) => !/^\S+ \[light-one\] /.test(l)), []);

  const main = start(t, dir, 'hub');
  assert.deepEqual(watchersOf(main), [...WATCHERS], 'the main one has them');
  assert.equal(marksEnd(), process.platform === 'win32');
  assert.ok(lines.some((l) => /^\S+ worker isolation|^\S+ (?!\[)/.test(l)), 'and its lines name no project');

  d.exitForRestart(); // called from outside its work, as a timer of the main one could
  await until('its end', () => ended.length > 0);
  assert.deepEqual([ended, exit.mock.callCount()], [[0], 0]);
  main.exitForRestart();
  await until("the main one's end", () => exit.mock.callCount() > 0);
  assert.deepEqual([ended, exit.mock.calls[0].arguments], [[0], [0]]);
});
