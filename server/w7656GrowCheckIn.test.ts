// w7656 (lothsahn: "Nothing should be using the V: on LothLaptop. Why didn't it upsize?"): on 2026-12-02 LothLaptop's Dev
// Drive grow from 98 to 137 GB waited ~8 min (08:01:13Z to the tray pause at 08:08Z) because its only agent, agent1, had
// ended its turn and was waiting for CI: "agent1: a check-in at 2026-12-02T08:02:18.992Z". A pending check-in (wake_me, or a
// blocked_on/CI wait's resume) no longer holds a grow: the guard stops that idle host and grows, and the check-in, which is
// the portal's, resumes the worker afterwards, waiting in the portal's queue while its daemon refuses starts for the grow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager, CAP_REFUSED_HOLD_MS } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import { Waker } from './wake.ts';
import { FakeAgent, PROBES, until } from './machineSandboxesTestKit.ts';
import { Daemon } from '../machine/daemon.ts';
import type { LaunchSpec } from './launch.ts';
import type { Config } from './config.ts';
import type { MachineSandbox } from '../shared/types.ts';
import { startCheck } from './startChecks.ts';
import { tmpDir } from './testTmp.ts';

const GROWING = 'the Dev Drive is being grown to 137 GB (detached for a minute or two, w1918); try again in a few minutes';

test('w7656: a check-in that fires while its daemon refuses starts for the grow waits in the queue, Blocked on the machine, and resumes the worker once the drive is back', async (t) => {
  const tmp = tmpDir('ffsb-w7656-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const agentDir = path.join(tmp, 'agents', 'agent1');
  mm.hooks = {
    specFor: (info) => ({ cwd: agentDir, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: agentDir, protectedPaths: [], gameRepos: [] }, model: info.model }),
    handlersFor: () => ({}),
  };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sb: MachineSandbox = { id: 'agent1', branch: 'sandbox/agent1', base: 'origin/develop', path: agentDir, purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
  const { token } = mm.register({ id: 'lothlaptop', host: 'lothlaptop', purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl: url, sandboxes: [sb] });
  const d = new Daemon({ portalUrl: url, id: 'lothlaptop', token, repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: path.join(tmp, 'max-events.jsonl') }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES);
  d.start();
  const waker = new Waker(sessions, store);
  waker.clock = () => 0; // a slow runner must not put a wake off (WAKE_SLICE)
  t.after(async () => {
    for (const id of [...sessions.sessions.keys()]) waker.cancel(id);
    d.shutdown();
    await until('disconnect', () => !mm.isOnline('lothlaptop')).catch(() => undefined);
    server.close();
    store.flush();
    await store.saved();
    // The daemon's GitHub token save runs on this lane (w11127), and one lane's asks run in order: wait for it (ENOTEMPTY on Linux CI).
    await startCheck('notes', 'exists', tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await until('online', () => mm.isOnline('lothlaptop') && !!store.machines.get('lothlaptop')?.info);
  // This test daemon has no sandbox pool, so its spec names no sandbox and its guard is never asked: its refusal while the
  // drive grows is put in front of the real startRefusal (the guard's own words are checked in machineGuard.test.ts, w7656).
  let growing = true;
  const inner = d as unknown as { startRefusal(spec: LaunchSpec, id: string): string | undefined };
  const real = inner.startRefusal.bind(d);
  inner.startRefusal = (spec, id) => (growing ? GROWING : real(spec, id));

  // agent1 ended its turn waiting for CI with a check-in, and was stopped for the grow (the guard's stopIdle).
  const w = mm.createSession('lothlaptop', { kind: 'worker', sandbox: 'agent1', title: 'w7643', permissionMode: 'default' });
  growing = false;
  sessions.send(w.info.id, 'w7643: add two FFU CI runners');
  await until('its turn ended', () => w.info.status === 'idle' && w.live);
  waker.schedule(w.info.id, 1, 'CI on ffu#1485');
  sessions.get(w.info.id).stop();
  await until('stopped', () => !w.live);
  assert.ok(waker.pending(w.info.id), 'the stop leaves its check-in pending');

  // The drive grows; its check-in fires meanwhile: the daemon refuses the start.
  growing = true;
  assert.equal(waker.fireEarly(w.info.id, 'CI finished'), true);
  await until('queued again', () => sessions.queued().some((q) => q.id === w.info.id));
  const q = sessions.queued().find((x) => x.id === w.info.id)!;
  assert.equal(q.on, 'machine', 'Blocked on its machine for a minute or two, not Queued for a slot');
  assert.match(q.why, /^lothlaptop is growing its Dev Drive \(it refused the start: the Dev Drive is being grown to 137 GB/);
  assert.doesNotMatch(q.why, ROOM_WAIT, 'not a room wait: it does not move to another computer');
  assert.notEqual(w.info.status, 'error', 'a grow refusal is no failure');
  assert.equal(sessions.drain(), 0, 'held while its hold lasts, not sent again into the same refusal');

  // Still growing at the next try: refused and queued again, never lost.
  sessions.drain(Date.now() + CAP_REFUSED_HOLD_MS + 1000);
  await until('refused again and queued again', () => sessions.queued().some((x) => x.id === w.info.id && x.capRefusedAt !== q.capRefusedAt));
  assert.notEqual(w.info.status, 'error');

  // The drive is back: the next try delivers the check-in, and the worker resumes on it.
  growing = false;
  sessions.drain(Date.now() + 2 * (CAP_REFUSED_HOLD_MS + 1000));
  await until('resumed by its check-in', () => store.readTranscript(w.info.id).some((e) => e.kind === 'user' && /^\[wake_me\] Woken early: CI finished/.test(e.text)));
  assert.equal(sessions.queued().some((x) => x.id === w.info.id), false);
  assert.ok(w.live, 'its host runs again');
});
