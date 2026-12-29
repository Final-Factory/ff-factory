import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { projectRulesReadBack } from '../shared/projectRules.ts';
import { MachineRollout, UPDATING_MS, ROLLOUT_FILE, ROLLOUT_LIMITS, VERIFIED_FILE, changedSettings, installerSummary, timedRunText, toolsLine, toolsResult, type RolloutHost, type RolloutMachine } from './machineRollout.ts';
import { formatCellMachineUpdateReport } from './cellMachineUpdate.ts';
import { slotHomeToolsMessage } from './opsWorker.ts';
import { TOOLS_JOB_MS } from '../scripts/worker/linkJob.ts';
import { workerToolsRemote, workerUpdateRemote } from './opsWorker.ts';
import type { BenchState, Requester } from '../shared/types.ts';
import type { LinkUpdateReport } from './machineProtocol.ts';
import { fileStamps } from './fileStamps.ts';
import { UpdateNotReached, UpdateScanTimedOut, UpdateUnanswered } from './machineLink.ts';
import { tmpDir } from './testTmp.ts';

/** The rollout after a verified portal deploy (w887, docs/ops-worker.md "After a verified deploy"). */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const NEW = 'c5a93e060aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

interface FakeMachine extends RolloutMachine {
  online: boolean;
  daemon: string;
  /** Whether its daemon has said hello on this connection (default: yes once online). */
  hello?: boolean;
  agents: { id: string; title: string }[];
  /** w1861: the timed run its daemon says holds its bench queue now, if any. */
  timed?: string;
  /** w4421: its disk as the portal last read it (machines.diskRoom). */
  disk?: { freeBytes: number; warnGB: number };
  /** What a run of the installer does: its exit code and output, and what the machine looks like afterwards. */
  run: (remote: string) => { code: number; out?: string; after?: { online: boolean; daemon?: string }; adopt?: string[] };
  /** What a run of the installer's tools form does (w1476); default: published, ff-agents 1.29.19 -> 1.29.20. */
  tools?: (remote: string) => { code: number; out?: string; throws?: string };
  /** w1596: its daemon updates over its own link: what its update job reports (or throws), and the machine afterwards. */
  /** w1918: why its connected daemon does not update over its link (server/machines.ts linkProblem). */
  linkProblem?: string;
  /** w4674: its install joined with -NoSsh (server/machines.ts noSshProblem). */
  noSsh?: boolean;
  /** w10137: post-update Claude smoke session result for this machine. */
  smoke?: () => { ok: boolean; cliVersion?: string; modelId?: string; error?: string; skipped?: boolean; durationMs: number };
  linkRun?: (form: 'update' | 'tools', commit: string) => { report?: Partial<LinkUpdateReport>; throws?: string; notReached?: boolean; scanTimedOut?: boolean; unanswered?: { dropped: boolean; unsure: boolean }; after?: { online: boolean; daemon?: string }; hang?: boolean };
}

/** What `worker.ts tools` prints (server/agentTools.ts), shortened to the lines the rollout reads. */
const toolsOut = (before = 'ff-agents 1.29.19, ff-speckit 1.0.2, ff-discord not installed', after = 'ff-agents 1.29.20, ff-speckit 1.0.2, ff-discord not installed', extra = '') =>
  `Agent tools before: ${before}\nAgent tools latest: final-factory-agents a8449abd8457: ff-agents 1.29.20, ff-speckit 1.0.2, ff-discord 1.17.7\n` +
  `  == Claude Code ==\n${extra}Agent tools after: ${after}\nAgent tools published: every installed plugin is on master.`;
const isTools = (remote: string) => / -Tools -Ref \S+ -Root | -- --tools --ref \S+ --root /.test(remote);

const mac = (id: string, over: Partial<FakeMachine> = {}): FakeMachine => ({
  id,
  root: `/Users/Shared/ffw-${id}`,
  platform: 'darwin',
  target: `ben@${id}`,
  online: true,
  daemon: OLD.slice(0, 7),
  agents: [],
  run: () => ({ code: 0, out: `Before: daemon ${OLD.slice(0, 7)}\nAfter: daemon ${NEW.slice(0, 7)} (was ${OLD.slice(0, 7)}).\nSettings: none changed (every setting carried).\nThe portal sees ${id} online running ${NEW.slice(0, 7)}.`, after: { online: true, daemon: NEW.slice(0, 7) } }),
  ...over,
});

function world(machines: FakeMachine[], o: { requester?: Requester; enabled?: boolean; tools?: boolean; limits?: Record<string, number>; canary?: string; portal?: () => string } = {}) {
  const dir = tmpDir('rollout-');
  let clock = Date.parse('2026-10-10T18:00:00Z');
  const calls: { target: string; remote: string }[] = [];
  /** The agent tools runs (w1476), apart from the daemon updates in calls. */
  const toolCalls: { target: string; remote: string; at: number }[] = [];
  const told: { to: Requester | undefined; text: string }[] = [];
  /** The updates over the daemons' links (w1596). */
  const linkCalls: { id: string; form: string; commit: string; timeoutMs?: number }[] = [];
  let helloAt = 0;
  /** w11146: the agents the portal itself stopped, and when. */
  const stops = new Map<string, number>();
  let adopted: Set<string> | undefined;
  const find = (id: string) => machines.find((m) => m.id === id)!;
  const host: RolloutHost = {
    machines: () => machines,
    online: (id) => find(id).online,
    hello: (id) => find(id).online && find(id).hello !== false,
    daemon: (id) => (find(id).online && find(id).hello !== false ? find(id).daemon || undefined : undefined),
    outdated: () => undefined,
    agents: (id) => find(id).agents,
    liveAtHello: (_id, since) => (helloAt >= since ? adopted : undefined),
    stoppedByPortal: (id, since) => (stops.get(id) ?? 0) >= since,
    ssh: async (target, remote) => {
      const m = machines.find((x) => x.target === target)!;
      if (isTools(remote)) {
        toolCalls.push({ target, remote, at: calls.length });
        const t = m.tools ? m.tools(remote) : { code: 0, out: toolsOut() };
        if (t.throws) throw new Error(t.throws);
        return { code: t.code, stdout: t.out ?? '', stderr: '' };
      }
      calls.push({ target, remote });
      const r = m.run(remote);
      if (r.after) Object.assign(m, r.after);
      if (r.adopt) {
        adopted = new Set(r.adopt);
        helloAt = clock;
      }
      return { code: r.code, stdout: r.out ?? '', stderr: '' };
    },
    link: (id) => find(id).online && !!find(id).linkRun,
    linkProblem: (id) => (find(id).online && !find(id).linkRun ? find(id).linkProblem : undefined),
    noSsh: (id) => !!find(id).noSsh,
    linkUpdate: async (id, form, commit, timeoutMs) => {
      linkCalls.push({ id, form, commit, ...(timeoutMs ? { timeoutMs } : {}) });
      const r = find(id).linkRun!(form, commit);
      // w5967: a job that never reports (beast's tools job 442c5638).
      if (r.hang) return new Promise<LinkUpdateReport>(() => undefined);
      if (r.after) Object.assign(find(id), r.after);
      if (r.throws) throw r.unanswered ? new UpdateUnanswered(r.throws, r.unanswered) : r.notReached ? new UpdateNotReached(r.throws) : r.scanTimedOut ? new UpdateScanTimedOut(r.throws) : new Error(r.throws);
      return { id: 'j', form, commit, ok: true, exit: 0, log: '', at: '', ...r.report };
    },
    linkRollback: async (id, commit) => {
      linkCalls.push({ id, form: 'rollback', commit });
      const r = find(id).linkRun!('update', commit);
      if (r.after) Object.assign(find(id), r.after);
      if (r.throws) throw new Error(r.throws);
      return { id: 'j', form: 'update', commit, ok: true, exit: 0, log: '', at: '', ...r.report };
    },
    ...(o.portal ? { portalCommit: async () => o.portal!() } : {}),
    tell: (to, text) => told.push({ to, text }),
    requesterOf: () => o.requester,
    timedRun: (id) => find(id).timed,
    diskRoom: (id) => find(id).disk,
    ...(machines.some((m) => m.smoke)
      ? {
          smokeClaude: async (id) => {
            const fn = find(id).smoke;
            return fn ? fn() : { ok: true, skipped: true, durationMs: 0 };
          },
        }
      : {}),
  };
  const make = () =>
    new MachineRollout({ host, dataDir: dir, ...(o.canary ? { canary: () => o.canary } : {}), enabled: () => o.enabled !== false, tools: () => o.tools !== false, now: () => clock, sleep: async (ms) => void (clock += ms), limits: { settleMs: 10_000, graceMs: 10 * 60_000, ...o.limits } });
  const verify = (sha = NEW, at = clock) => fs.writeFileSync(path.join(dir, VERIFIED_FILE), JSON.stringify({ sha, previous: OLD, at: new Date(at).toISOString() }));
  /** An earlier rollout, of `sha`, that every machine passed: the portal's own record of what each ran last (w11146). */
  const passed = (sha = OLD) => fs.writeFileSync(path.join(dir, ROLLOUT_FILE), JSON.stringify({ sha, reported: true, machines: Object.fromEntries(machines.map((m) => [m.id, { status: 'ok', smoke: { ok: true }, told: true }])) }));
  return { dir, host, stops, passed, calls, toolCalls, told, linkCalls, make, verify, advance: (ms: number) => void (clock += ms), setHello: (ids: string[]) => ((adopted = new Set(ids)), (helloAt = clock + 1)), find };
}

test('a verified deploy updates every online machine with the installer, naming no setting, and reports once to whoever asked', async () => {
  const w = world([mac('beast', { platform: 'win32', root: 'C:\\ffw', target: 'rydin@beast' }), mac('m5')], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(w.calls.length, 2);
  const beast = w.calls.find((c) => c.target === 'rydin@beast')!;
  assert.equal(beast.remote, workerUpdateRemote({ root: 'C:\\ffw', platform: 'win32' }, NEW));
  assert.match(beast.remote, /-Update -Ref [0-9a-f]{40} -Root C:\\ffw -MachineConfig warn"$/);
  const m5 = w.calls.find((c) => c.target === 'ben@m5')!;
  assert.match(m5.remote, /-- --update --ref [0-9a-f]{40} --root \/Users\/Shared\/ffw-m5 --machine-config warn$/);
  for (const c of w.calls) assert.doesNotMatch(c.remote, /max-sandboxes|max-agents|max-unity|MaxSandboxes|MaxAgents|MaxUnity/i, 'the limits are not touched');
  assert.equal(w.told.length, 1, 'one message');
  assert.equal(w.told[0].to?.userId, 'lothsahn');
  assert.match(w.told[0].text, /Portal c5a93e060 \(was 1111111aa\) deployed and verified/);
  assert.match(w.told[0].text, /- beast: updated\. 1111111 → c5a93e0\. Limits unchanged\./);
  assert.match(w.told[0].text, /- m5: updated\./);
  assert.match(w.told[0].text, /After: daemon c5a93e0 \(was 1111111\)/, 'the installer output summary');
  await r.tick();
  assert.equal(w.calls.length, 2, 'not again');
  assert.equal(w.told.length, 1);
});

test('a deploy by hand (nobody asked through the ops worker) reports to the dispatcher', async () => {
  const w = world([mac('m5')]);
  w.verify();
  await w.make().tick();
  assert.equal(w.told.length, 1);
  assert.equal(w.told[0].to, undefined);
});

test('w1918: a connected daemon that offered no update over its link is not sent to ssh: it fails with the reason', async () => {
  const laptop = mac('lothlaptop', { platform: 'win32', root: 'V:/ffw', target: 'lothsahn@lothlaptop', linkProblem: "lothlaptop's daemon is connected but did not offer updates over its link" });
  const w = world([laptop], { requester: LOTH });
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.calls, [], 'no ssh run');
  assert.deepEqual(w.toolCalls, [], 'no tools run over ssh either');
  assert.match(w.told[0].text, /- lothlaptop: FAILED.*did not offer updates over its link/);
});

test('no marker, no update: a rolled-back deploy writes none', async () => {
  const w = world([mac('m5'), mac('beast')], { requester: LOTH });
  const r = w.make();
  await r.tick();
  await r.tick();
  assert.equal(w.calls.length, 0);
  assert.equal(w.told.length, 0);
  assert.equal(r.state.sha, undefined);
});

test('the kill switch and a dry run: nothing runs, and the marker waits', async () => {
  const w = world([mac('m5')], { enabled: false });
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.length, 0);
  assert.ok(fs.existsSync(path.join(w.dir, VERIFIED_FILE)), 'taken when it is on again');
});

test('w11167: a tick asks for the marker from the last look, not of the disk, and takes one the next look finds', async (t) => {
  const w = world([mac('m5')]);
  const r = w.make();
  fileStamps.watch(3_600_000); // the looks are the test's own
  t.after(() => fileStamps.stopForTests());
  await r.tick();
  w.verify();
  await r.tick();
  assert.equal(r.state.sha, undefined, 'the tick made no file call of its own');
  await fileStamps.look();
  await r.tick();
  assert.equal(r.state.sha, NEW);
  assert.ok(!fs.existsSync(path.join(w.dir, VERIFIED_FILE)));
});

test('a stale marker is retired without a rollout', async () => {
  const w = world([mac('m5')]);
  w.verify(NEW, Date.parse('2026-10-01T00:00:00Z'));
  await w.make().tick();
  assert.equal(w.calls.length, 0);
  assert.ok(!fs.existsSync(path.join(w.dir, VERIFIED_FILE)));
});

test('an offline machine is deferred, named in the report, and updated when it comes online, with a follow-up', async () => {
  const w = world([mac('m5'), mac('biscuit', { online: false })], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@m5']);
  assert.equal(w.told.length, 0, 'it waits for the machines that are only reconnecting to the new portal');
  w.advance(11 * 60_000);
  await r.tick();
  assert.equal(w.told.length, 1);
  assert.match(w.told[0].text, /- biscuit: waiting: offline\. It is updated when it next comes online\./);
  assert.match(w.told[0].text, /- m5: updated\./);
  assert.equal(w.calls.length, 1, 'nothing was run on the offline machine');
  w.find('biscuit').online = true;
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@m5', 'ben@biscuit']);
  assert.equal(w.told.length, 2);
  assert.match(w.told[1].text, /Follow-up for portal c5a93e060/);
  assert.match(w.told[1].text, /- biscuit: updated\./);
  assert.doesNotMatch(w.told[1].text, /- m5/);
  // A portal restart keeps what was done (its stop writes what the background save had not yet).
  r.close();
  const again = w.make();
  await again.tick();
  assert.equal(w.calls.length, 2);
  assert.equal(w.told.length, 2);
});

test('a machine whose daemon already runs the deployed commit is not touched', async () => {
  const w = world([mac('m5', { daemon: NEW.slice(0, 9) }), mac('beast')]);
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@beast']);
  assert.match(w.told[0].text, /- m5: already on the deployed commit/);
});

test("w970: a machine connected but with no hello yet is waited for, not read as an unknown commit and skipped", async () => {
  const w = world([mac('beast', { hello: false }), mac('m5')], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@m5'], 'beast is not touched yet');
  assert.equal(r.state.machines.beast.status, 'pending');
  assert.match(r.state.machines.beast.note ?? '', /has not said hello yet/);
  assert.equal(w.told.length, 0, 'the report waits for it');
  // Its hello arrives (it runs the old commit): the next pass updates it.
  w.find('beast').hello = true;
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@m5', 'ben@beast']);
  assert.equal(r.state.machines.beast.status, 'ok');
  assert.equal(w.told.length, 1);
  assert.match(w.told[0].text, /- beast: updated\./);
  assert.doesNotMatch(w.told[0].text, /nothing to do/);
});

test('w970: a machine that never says hello is listed as waiting after the grace period, never as current', async () => {
  const w = world([mac('beast', { hello: false })]);
  const r = w.make();
  w.verify();
  await r.tick();
  w.advance(11 * 60_000);
  await r.tick();
  assert.equal(w.calls.length, 0);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0].text, /- beast: waiting: connected, but its daemon has not said hello yet/);
  assert.doesNotMatch(w.told[0].text, /nothing to do/);
});

test('w970: a daemon whose hello carries no commit counts as outdated and is updated', async () => {
  const w = world([mac('beast', { daemon: '' })]);
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@beast']);
  assert.match(w.told[0].text, /- beast: updated\./);
  assert.doesNotMatch(w.told[0].text, /nothing to do/);
});

test("a machine that is not a worker root install, or the portal's own host, is skipped with the reason", async () => {
  const w = world([mac('old', { root: undefined }), mac('portal', { local: true }), mac('m5')]);
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@m5']);
  assert.match(w.told[0].text, /- old: skipped: not a worker root install/);
  assert.match(w.told[0].text, /- portal: skipped: the portal's own host/);
});

test('one machine failing is reported and the rest carry on; its old daemon keeps working', async () => {
  const w = world(
    [
      mac('beast', { run: () => ({ code: 2, out: 'Not updating: 1 problem(s); the daemon was not touched and still runs 1111111:\n- git-lfs is missing' }) }),
      mac('m5'),
      mac('m3'),
    ],
    { requester: LOTH },
  );
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.calls.map((c) => c.target).sort(), ['ben@beast', 'ben@m3', 'ben@m5'], 'a failure did not stop the rest');
  assert.equal(w.told.length, 1);
  const t = w.told[0].text;
  assert.match(t, /- beast: FAILED: the installer exited 2; the daemon is online \(1111111\) and keeps working/);
  assert.match(t, /- git-lfs is missing/);
  assert.match(t, /- m5: updated\./);
  assert.match(t, /- m3: updated\./);
  assert.equal(w.calls.filter((c) => c.target === 'ben@beast').length, 1, 'an online daemon is not touched again');
});

test('a failed run that leaves the machine offline is put back on the commit it ran before', async () => {
  let n = 0;
  const w = world([
    mac('m5', {
      run: (remote) => {
        n++;
        return n === 1
          ? { code: 1, out: 'FAILED: the install did not put ff-factory in place', after: { online: false } }
          : { code: 0, out: 'After: daemon 1111111', after: { online: true, daemon: OLD.slice(0, 7) } };
      },
    }),
  ]);
  w.passed();
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.length, 2);
  assert.match(w.calls[1].remote, new RegExp(`--daemon-ref ${OLD} --machine-config warn$`), 'the installer at the last commit it passed on (w11146)');
  assert.match(w.told[0].text, /- m5: FAILED: .*the daemon was offline, so the installer put it back on 1111111aa\./);
  assert.match(w.told[0].text, /Rollback: ok/);
});

test('a machine that stays offline after the failure and the rollback is called out as needing a person', async () => {
  const w = world([mac('m5', { run: () => ({ code: 1, out: 'FAILED', after: { online: false } }) })]);
  w.passed();
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.length, 2);
  assert.match(w.told[0].text, /m5: FAILED: .*OFFLINE and could not be put back: it needs a person/);
  assert.match(w.told[0].text, /Rollback: failed/);
});

test('the machine was not cut off mid-turn work: agents adopted across the update are counted, those that ended are named', async () => {
  const agents = [
    { id: 'a1', title: 'w1: mid-turn build' },
    { id: 'a2', title: 'w2: idle' },
    { id: 'a3', title: 'w3: lost with the daemon' },
  ];
  const w = world([mac('beast', { agents, run: () => ({ code: 0, out: 'After: ok', after: { online: true, daemon: NEW.slice(0, 7) }, adopt: ['a1', 'a2'] }) }), mac('m5', { agents: [{ id: 'b1', title: 'w9' }], run: () => ({ code: 0, out: 'After: ok', after: { online: true, daemon: NEW.slice(0, 7) }, adopt: ['b1'] }) })]);
  w.verify();
  await w.make().tick();
  const t = w.told[0].text;
  assert.match(t, /beast: updated\..*AGENTS THAT ENDED \(1 of 3\): a3 "w3: lost with the daemon"/);
  assert.match(t, /m5: updated\..*Agents: 1 of 1 adopted by the new daemon, none ended by the update\./);
  // Nothing was drained or waited for: both ran at once, with agents alive.
  assert.equal(w.calls.length, 2);
});

test('w11146: an agent the portal itself stopped during the update is not one the update ended; one stopped before it is', async () => {
  const agents = ['a1', 'a2', 'a3'].map((id) => ({ id, title: `${id} title` }));
  const run = (adopt: string[]) => () => ({ code: 0, out: 'Before: x', after: { online: true, daemon: NEW.slice(0, 7) }, adopt });
  // All gone were the portal's own stops.
  const all = world([mac('m5', { agents, run: run(['a1']) })]);
  all.stops.set('a2', Date.parse('2026-10-10T18:00:01Z')).set('a3', Date.parse('2026-10-10T18:00:01Z'));
  all.verify();
  await all.make().tick();
  assert.match(all.told[0].text, /Agents: 1 of 3 adopted by the new daemon, 2 stopped by FF Factory itself meanwhile \(idle, or their work was over\), none ended by the update\./);
  assert.doesNotMatch(all.told[0].text, /AGENTS THAT ENDED/);
  // One was, one was lost although the portal had once stopped it earlier.
  const one = world([mac('m5', { agents, run: run(['a1']) })]);
  one.stops.set('a2', Date.parse('2026-10-10T18:00:01Z')).set('a3', Date.parse('2026-10-10T17:59:59Z'));
  one.verify();
  await one.make().tick();
  assert.match(one.told[0].text, /AGENTS THAT ENDED \(1 of 3\): a3 "a3 title";.*Apart from these, 1 stopped by FF Factory itself meanwhile/);
});

test("w11146: a machine that was put back is reported on the commit it runs, not on the undone update's too (BEAST 2026-12-24 22:03Z)", async () => {
  const log = (c: string) => `Before: daemon x\nAfter: daemon ${c.slice(0, 9)}\nThe portal sees beast online running ${c.slice(0, 9)}. not outdated`;
  const smoke = () => ({ ok: false, error: 'smoke session timed out', durationMs: 1 });
  const link = mac('beast', { linkRun: (_f, commit) => ({ report: { log: `FF Factory update job j:\n${log(commit)}` }, after: { online: true, daemon: commit.slice(0, 9) } }), smoke });
  const ssh = mac('beast', { run: (remote) => { const c = remote.includes(OLD) ? OLD : NEW; return { code: 0, out: log(c), after: { online: true, daemon: c.slice(0, 9) } }; }, smoke });
  for (const m of [link, ssh]) {
    const w = world([m], { tools: false });
    w.passed();
    w.verify();
    const r = w.make();
    await r.tick();
    const o = r.state.machines.beast;
    assert.equal(o.rollback, 'ok');
    assert.equal(o.after, OLD.slice(0, 9));
    const sums = o.summary!.join('\n');
    assert.match(sums, /Before: daemon x/);
    assert.match(sums, new RegExp(`rollback: After: daemon ${OLD.slice(0, 9)}`));
    assert.match(sums, new RegExp(`rollback: The portal sees beast online running ${OLD.slice(0, 9)}`));
    assert.doesNotMatch(w.told[0].text, new RegExp(`(After: daemon|running) ${NEW.slice(0, 9)}`));
  }
});

test("an update whose daemon says no hello afterwards says the adoption is unchecked, and does not claim they ended", async () => {
  const w = world([mac('m5', { agents: [{ id: 'b1', title: 'w9' }] })]);
  w.verify();
  await w.make().tick();
  assert.match(w.told[0].text, /1 agent\(s\) were alive before; the daemon has not said hello since, so whether they were adopted is unchecked/);
  assert.doesNotMatch(w.told[0].text, /AGENTS THAT ENDED/);
});

test('settings the installer changed although none was asked for are flagged', async () => {
  const w = world([mac('m5', { run: () => ({ code: 0, out: 'Settings changed (daemon.json; everything else carried):\n  ~ maxSandboxes: 3 -> 2\nThe portal sees m5 online', after: { online: true, daemon: NEW.slice(0, 7) } }) })]);
  w.verify();
  await w.make().tick();
  assert.match(w.told[0].text, /SETTINGS CHANGED although none was asked for: ~ maxSandboxes: 3 -> 2/);
});

test('a second verified deploy starts a fresh rollout; the same one is not run twice', async () => {
  const w = world([mac('m5')]);
  const r = w.make();
  w.verify();
  await r.tick();
  w.verify(); // the same commit again
  await r.tick();
  assert.equal(w.calls.length, 1);
  w.find('m5').daemon = NEW.slice(0, 7);
  w.verify('d'.repeat(40));
  await r.tick();
  assert.equal(w.calls.length, 2);
  assert.equal(w.told.length, 2);
});

test('the installer summary keeps the lines that matter, and the settings it changed are found', () => {
  const out = 'FF Factory worker update of /x\nBefore: daemon a; the portal sees it online.\nChecking prerequisites...\nAfter: daemon b (was a).\nSettings: none changed (every setting carried).\nCredential: the machine\'s own, reused.\nThe portal sees m5 online running b, the commit installed, not outdated.\n';
  assert.deepEqual(installerSummary(out), ['Before: daemon a; the portal sees it online.', 'After: daemon b (was a).', 'Settings: none changed (every setting carried).', "Credential: the machine's own, reused.", 'The portal sees m5 online running b, the commit installed, not outdated.']);
  assert.deepEqual(installerSummary('a\nb\nc'), ['a', 'b', 'c']);
  // w11556: the read-back of one project's rules is kept, whole; the line that only repeats the flag is not.
  const rules = projectRulesReadBack({ childRuleModes: { [`d${'x'.repeat(31)}`]: { childFenceMode: 'warn', childGithubMode: 'warn' } } }, `d${'x'.repeat(31)}:fence=warn`, []);
  assert.deepEqual(installerSummary(['project rules: demo:fence=warn', 'After: daemon b (was a).', ...rules].join('\n')), ['After: daemon b (was a).', ...rules]);
  // A grow asked of the Dev Drive goes to devdrive.json, which "Settings" never diffs: the summary says it (w1947).
  const grow = 'Before: daemon a.\nDev Drive: 80 GB now, 98 GB asked: the daemon grows it in place once no agent or editor is in a sandbox.\nDev Drive: reused V: (ReFS, Dev Drive, up to 80 GB).\nAfter: daemon b (was a).\nSettings: none changed (every setting carried).\n';
  assert.deepEqual(installerSummary(grow), ['Before: daemon a.', 'Dev Drive: 80 GB now, 98 GB asked: the daemon grows it in place once no agent or editor is in a sandbox.', 'Dev Drive: reused V: (ReFS, Dev Drive, up to 80 GB).', 'After: daemon b (was a).', 'Settings: none changed (every setting carried).']);
  assert.deepEqual(changedSettings('Settings changed:\n  ~ maxUnity: 2 -> 3\n'), ['~ maxUnity: 2 -> 3']);
  assert.deepEqual(changedSettings(out), []);
});

// ---------------------------------------------------------------- the agent tools (w1476)

test('w1476: after its daemon step every worker root machine gets the latest agent tools, a current one too, and the report gives each plugin before and after', async () => {
  const w = world([mac('beast', { platform: 'win32', root: 'C:\\ffw', target: 'rydin@beast' }), mac('m5', { daemon: NEW.slice(0, 9) })], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['rydin@beast'], 'm5 is current: no daemon update');
  assert.deepEqual(w.toolCalls.map((c) => c.target), ['rydin@beast', 'ben@m5'], 'both get the tools');
  assert.equal(w.toolCalls[0].at, 1, "beast's tools ran after its daemon update");
  assert.equal(w.toolCalls[0].remote, workerToolsRemote({ root: 'C:\\ffw', platform: 'win32' }, NEW));
  assert.match(w.toolCalls[0].remote, / -Tools -Ref [0-9a-f]{40} -Root C:\\ffw"$/);
  assert.match(w.toolCalls[1].remote, /-- --tools --ref [0-9a-f]{40} --root \/Users\/Shared\/ffw-m5$/);
  assert.equal(w.told.length, 1, 'still one report');
  const t = w.told[0].text;
  assert.match(t, /updated the machines' daemons and published the latest agent tools \(final-factory-agents\) on them by itself/);
  assert.match(t, /- beast: updated\. .*Agent tools: ff-agents 1\.29\.19 → 1\.29\.20, ff-speckit 1\.0\.2, ff-discord not installed \(final-factory-agents a8449abd8\); every installed plugin on master\./);
  assert.match(t, /- m5: already on the deployed commit \(c5a93e060\); its daemon was left alone\. Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
  assert.equal(r.state.machines.beast.tools?.status, 'ok');
  assert.equal(r.state.machines.beast.tools?.after?.['ff-agents'], '1.29.20');
  await r.tick();
  assert.equal(w.toolCalls.length, 2, 'once per rollout');
});

test('w1476: a tools failure on one machine is reported, the others carry on, and nothing is rolled back', async () => {
  const w = world(
    [
      mac('beast', { tools: () => ({ code: 1, out: toolsOut(undefined, 'ff-agents 1.29.19, ff-speckit 1.0.2, ff-discord not installed', 'FAILED: registerAgents.sh exited 1: claude CLI not on PATH\n') }) }),
      mac('m3', { tools: () => ({ code: 3, out: 'Agent tools before: ff-agents 1.29.19, ff-speckit 1.0.2, ff-discord 1.17.7\nNOT PUBLISHED: /ffw/tools/final-factory-agents has uncommitted changes (2 paths); nothing in it was overwritten.\nAgent tools after: ff-agents 1.29.19, ff-speckit 1.0.2, ff-discord 1.17.7 (unchanged)' }) }),
      mac('biscuit', { tools: () => ({ code: 0, out: '', throws: 'ssh: connect to host biscuit port 22: Connection timed out' }) }),
      mac('m5'),
    ],
    { requester: LOTH },
  );
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(w.toolCalls.length, 4, 'every machine was tried');
  assert.equal(w.calls.length, 4, 'one daemon update each: no rollback, no second run');
  for (const id of ['beast', 'm3', 'biscuit', 'm5']) assert.equal(r.state.machines[id].status, 'ok', `${id}'s daemon outcome is its own`);
  const t = w.told[0].text;
  assert.match(t, /- beast: updated\..* Agent tools FAILED: registerAgents\.sh exited 1: claude CLI not on PATH\. ff-agents 1\.29\.19, ff-speckit/);
  assert.match(t, /\n {4}tools: FAILED: registerAgents\.sh exited 1/);
  assert.match(t, /- m3: updated\..* Agent tools NOT PUBLISHED: \/ffw\/tools\/final-factory-agents has uncommitted changes \(2 paths\); nothing in it was overwritten\. ff-agents 1\.29\.19, ff-speckit 1\.0\.2, ff-discord 1\.17\.7\./);
  assert.match(t, /- biscuit: updated\..* Agent tools FAILED: ssh: connect to host biscuit port 22: Connection timed out\. plugin versions unknown\./);
  assert.match(t, /- m5: updated\..* Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
  assert.match(t, /unless a line above says FAILED, NOT PUBLISHED, NOT FILLED or OFFLINE/);
});

test('w1476: machines that are skipped get no tools; an offline one gets them when it comes back, in its follow-up; one left offline by a failed update is skipped', async () => {
  const w = world([mac('old', { root: undefined }), mac('portal', { local: true }), mac('biscuit', { online: false }), mac('m3', { run: () => ({ code: 1, out: 'FAILED', after: { online: false } }) }), mac('m5')], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.deepEqual(w.toolCalls.map((c) => c.target), ['ben@m5']);
  assert.equal(r.state.machines.m3.tools?.status, 'skipped');
  w.advance(11 * 60_000);
  await r.tick();
  assert.match(w.told[0].text, /- m3: FAILED: .*OFFLINE.* Agent tools skipped: the machine is offline after its failed daemon update\./);
  assert.doesNotMatch(w.told[0].text, /- old: .*Agent tools/);
  w.find('biscuit').online = true;
  await r.tick();
  assert.deepEqual(w.toolCalls.map((c) => c.target), ['ben@m5', 'ben@biscuit']);
  assert.match(w.told[1].text, /- biscuit: updated\..* Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
});

test('w1476: the switch: publishAgentToolsAfterDeploy false updates the daemons only', async () => {
  const w = world([mac('m5')], { tools: false });
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.length, 1);
  assert.equal(w.toolCalls.length, 0);
  assert.doesNotMatch(w.told[0].text, /agent tools|Agent tools/);
});

test('w1476: a rollout from before never publishes; a publish cut off by a portal restart runs again', async () => {
  const w = world([mac('m5', { daemon: NEW.slice(0, 7) })]);
  fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, verifiedAt: '2026-10-10T18:00:00.000Z', reported: true, machines: { m5: { status: 'ok', told: true } } }));
  await w.make().tick();
  assert.equal(w.toolCalls.length, 0, 'its state has no tools flag');
  fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, tools: true, verifiedAt: '2026-10-10T18:00:00.000Z', reported: true, machines: { m5: { status: 'ok', told: true, tools: { status: 'publishing' } } } }));
  const r = w.make();
  assert.equal(r.state.machines.m5.tools, undefined);
  await r.tick();
  assert.equal(w.toolCalls.length, 1);
  assert.equal((r.state.machines.m5 as { tools?: { status: string } }).tools?.status, 'ok', 'published again');
});

test('w1476: the tools output is read into before, after and master versions; the line names each plugin', () => {
  const ok = toolsResult(0, `noise\r\n${toolsOut()}\r\n`);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.before, { 'ff-agents': '1.29.19', 'ff-speckit': '1.0.2', 'ff-discord': undefined });
  assert.deepEqual(ok.after, { 'ff-agents': '1.29.20', 'ff-speckit': '1.0.2', 'ff-discord': undefined });
  assert.deepEqual(ok.latest, { 'ff-agents': '1.29.20', 'ff-speckit': '1.0.2', 'ff-discord': '1.17.7' });
  assert.equal(ok.latestSha, 'a8449abd8457');
  assert.equal(ok.note, undefined);
  const no = toolsResult(2, '$ROOT holds no worker install (no root.json)');
  assert.equal(no.status, 'failed');
  assert.equal(no.note, "the installer's tools run exited 2");
  assert.deepEqual(no.summary, ['$ROOT holds no worker install (no root.json)']);
  assert.equal(toolsLine({ status: 'ok', before: { 'ff-discord': '1.17.6' }, after: { 'ff-agents': '1.29.20', 'ff-discord': '1.17.7' } }), ' Agent tools: ff-agents not installed → 1.29.20, ff-speckit not installed, ff-discord 1.17.6 → 1.17.7; every installed plugin on master.');
  assert.equal(toolsLine(undefined), '');
});

test('w1742: a tools run that published but warned (a firewall rule it could not make) says so in the report', () => {
  const warn = 'WARNING: Windows Firewall: no allow rule for V:\\ffw\\tools\\node\\node.exe. This session is not elevated';
  const ok = toolsResult(0, `${toolsOut()}\n${warn}\n`);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.warnings, [warn]);
  assert.ok(toolsLine({ status: 'ok', warnings: ok.warnings }).endsWith(` ${warn}`));
  assert.equal(toolsResult(0, toolsOut()).warnings, undefined);
});

test("w11818: a run that filled half of the slots' homes or fewer is not reported as ok, on the rollout line and after a machine update", () => {
  const why = "slot agent1: the background-check thread failed: Cannot find package '@anthropic-ai/claude-agent-sdk'";
  const slotWarn = (n: number) => `WARNING: slot agent${n}'s Claude Code home: the background-check thread failed (w7408).`;
  const other = 'WARNING: machine standard: off it';
  const log = `${toolsOut()}\n${other}\n${[1, 2, 3, 4, 5].map(slotWarn).join('\n')}\nAgent tools slots: 0 of 100 filled; first failure: ${why}\n`;
  const none = toolsResult(0, log);
  assert.equal(none.status, 'slots-not-filled');
  assert.deepEqual(none.slots, { filled: 0, total: 100, why });
  assert.equal(none.after?.['ff-agents'], '1.29.20');
  const line = toolsLine(none);
  assert.ok(line.startsWith(` Agent tools: SLOTS NOT FILLED: 0 of 100 filled; first failure: ${why}.`), line);
  assert.ok(line.includes(other) && !line.includes(slotWarn(5)), 'the count stands for the slots; the other warnings stay');
  assert.equal(toolsResult(0, `${toolsOut()}\nAgent tools slots: 50 of 100 filled; first failure: x\n`).status, 'slots-not-filled');
  const few = toolsResult(0, `${toolsOut()}\nAgent tools slots: 98 of 100 filled; first failure: slot agent7: EBUSY\n`);
  assert.equal(few.status, 'ok');
  assert.match(toolsLine(few), /Slots' own Claude Code homes: 98 of 100 filled; first failure: slot agent7: EBUSY\./);
  const all = toolsResult(0, `${toolsOut()}\nAgent tools slots: 100 of 100 filled\n`);
  assert.equal(all.status, 'ok');
  assert.equal(all.slots, undefined);
  assert.equal(toolsResult(1, log).status, 'failed');
  const r = { id: 'j1', form: 'tools' as const, commit: 'c', ok: true, exit: 0, at: '', log };
  assert.match(slotHomeToolsMessage('beast', 'w1', r), /WARNING: beast's agent tools publish .* SLOTS NOT FILLED: 0 of 100 filled/);
  assert.match(formatCellMachineUpdateReport('p', 'w1', { machine: 'beast', toolsReport: r } as unknown as Parameters<typeof formatCellMachineUpdateReport>[2]), /but SLOTS NOT FILLED: 0 of 100 filled/);
});

test("w5597: a run that names where FF Factory's checkout lives is read with it; an older daemon's output without that line still reads", () => {
  const old = toolsResult(0, toolsOut());
  assert.equal(old.checkout, undefined);
  assert.equal(old.latestSha, 'a8449abd8457');
  const co = '/home/x/ffw/tools-medium/final-factory-agents';
  const now = toolsResult(0, `${toolsOut()}\nAgent tools checkout: ${co} at a8449abd8457\n`);
  assert.equal(now.status, 'ok');
  assert.deepEqual(now.before, old.before);
  assert.deepEqual(now.after, old.after);
  assert.equal(now.checkout, `${co} at a8449abd8457`);
  assert.match(toolsLine(now), new RegExp(`\\(final-factory-agents a8449abd8; checkout ${co} at a8449abd8457\\)`));
});

test('the state survives a restart: a run cut off by it is looked at again', async () => {
  const w = world([mac('m5')]);
  fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, verifiedAt: '2026-10-10T18:00:00.000Z', machines: { m5: { status: 'updating' } } }));
  const r = w.make();
  assert.equal(r.state.machines.m5.status, 'pending');
  await r.tick();
  assert.equal(w.calls.length, 1);
});

test('w1596: a daemon that updates over its own link is updated there, ssh never used (a PC the portal cannot reach on port 22); its tools too', async () => {
  const log = `Before: daemon ${OLD.slice(0, 7)}\nAfter: daemon ${NEW.slice(0, 7)} (was ${OLD.slice(0, 7)}).\nSettings: none changed (every setting carried).\nThe portal sees coosego online running ${NEW.slice(0, 7)}.`;
  const coosego = mac('coosego', {
    platform: 'win32',
    root: 'D:\\ffw',
    // No ssh to it: its target would be refused as a shell argument, and nothing listens on its port 22.
    target: 'not an ssh target',
    linkRun: (form) => (form === 'tools' ? { report: { log: toolsOut() } } : { report: { log, before: OLD.slice(0, 7), after: NEW.slice(0, 7) }, after: { online: true, daemon: NEW.slice(0, 7) } }),
  });
  const w = world([coosego], { requester: LOTH });
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.length + w.toolCalls.length, 0, 'no ssh');
  assert.deepEqual(w.linkCalls.map((c) => [c.id, c.form, c.commit]), [['coosego', 'update', NEW], ['coosego', 'tools', NEW]]);
  assert.match(w.told[0].text, /- coosego: updated\. 1111111 → c5a93e0\. Limits unchanged\./);
  assert.match(w.told[0].text, /After: daemon c5a93e0/, "the job's installer lines");
  assert.match(w.told[0].text, /Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
});

test('w1742: a tools run over the link that finds a firewall rule missing runs again over ssh (elevated there), which makes it', async () => {
  const missing = 'WARNING: Windows Firewall: no allow rule for D:\\ffw\\tools\\node\\node.exe. This session is not elevated; an elevated tools run or update (the portal\'s ssh, ops_worker machine_update) makes them.';
  const linkTools = (form: 'update' | 'tools') =>
    form === 'tools' ? { report: { log: `${toolsOut()}\n${missing}` } } : { report: { log: 'After: daemon c5a93e0', before: OLD.slice(0, 7), after: NEW.slice(0, 7) }, after: { online: true, daemon: NEW.slice(0, 7) } };
  const made = 'Windows Firewall: no allow rule for D:\\ffw\\tools\\node\\node.exe; making the install\'s rules again.\nOK: 13 allow rule(s)';
  const lothdesktop = mac('lothdesktop', { platform: 'win32', root: 'D:\\ffw', target: 'Lothsahn@loth2800', linkRun: linkTools, tools: () => ({ code: 0, out: `${toolsOut()}\n${made}` }) });
  const w = world([lothdesktop], { requester: LOTH });
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.toolCalls.map((c) => [c.target, c.remote]), [['Lothsahn@loth2800', workerToolsRemote({ root: 'D:\\ffw', platform: 'win32' }, NEW)]]);
  assert.match(w.told[0].text, /Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
  assert.doesNotMatch(w.told[0].text, /WARNING/, 'made over ssh: nothing left to warn of');

  // Not an administrator's account (the ssh run warns too), and a Mac or a PC with no ssh target: the warning stays.
  const plain = mac('pc', { platform: 'win32', root: 'D:\\ffw', target: 'ben@pc', linkRun: linkTools, tools: () => ({ code: 0, out: `${toolsOut()}\n${missing}` }) });
  const noSsh = mac('coosego', { platform: 'win32', root: 'D:\\ffw', target: 'not an ssh target', linkRun: linkTools });
  // w4674: a PC that joined with -NoSsh has a target that looks fine, and no sshd behind it.
  const joined = mac('lothlaptop', { platform: 'win32', root: 'V:\\ffw', target: 'lothsahn@lothlaptop', noSsh: true, linkRun: linkTools });
  const w2 = world([plain, noSsh, joined], { requester: LOTH });
  w2.verify();
  await w2.make().tick();
  assert.deepEqual(w2.toolCalls.map((c) => c.target), ['ben@pc'], 'no ssh where there is no target, nor to a -NoSsh install');
  assert.equal(w2.told[0].text.split('Windows Firewall: no allow rule').length - 1, 3, 'all still warn');
});

test("w1596: over the link, a new daemon that did not come back is put back by its job; a refusal changes nothing; a job that never reports is handled as an ssh run that failed", async () => {
  const back = mac('m5', { linkRun: () => ({ report: { ok: false, exit: 1, rollback: 'ok', note: 'the new daemon did not come back healthy, so the job put 1111111aa back', log: 'FAILED: the portal does not see m5 online' } }) });
  const w = world([back], { tools: false });
  w.verify();
  await w.make().tick();
  assert.match(w.told[0].text, /- m5: FAILED: its update job \(over the daemon's link\) the new daemon did not come back healthy, so the job put 1111111aa back\..* Rollback: ok\./);
  assert.equal(w.calls.length, 0, 'the job put it back; nothing is rerun over ssh');

  const refused = mac('m3', { linkRun: () => ({ throws: 'm3 refused it: the bundle does not match what the portal said on the link' }) });
  const w2 = world([refused], { tools: false });
  w2.verify();
  await w2.make().tick();
  assert.match(w2.told[0].text, /- m3: FAILED: over its daemon's link: m3 refused it: the bundle does not match .*; nothing was changed, and the daemon keeps working\./);

  const quiet = mac('biscuit', { linkRun: () => ({ throws: 'biscuit did not answer its update job in 25 minute(s)', after: { online: false } }), run: () => ({ code: 0, after: { online: true, daemon: OLD.slice(0, 7) } }) });
  const w3 = world([quiet], { tools: false });
  w3.passed();
  w3.verify();
  await w3.make().tick();
  assert.equal(w3.calls.length, 1, 'offline after the job went quiet: the installer put it back over ssh, where the portal can reach it');
  assert.match(w3.calls[0].remote, new RegExp(`--daemon-ref ${OLD} --machine-config warn$`));
  assert.match(w3.told[0].text, /Rollback: ok\./);
});

test('w4421: an update a full disk refused is sent again by itself once the disk is back over its warning line, at most 3 times; another refusal never', async () => {
  const GiB = 1024 ** 3;
  // biscuit 2026-11-16 04:08:20Z: the daemon could not write the bundle (machine/selfUpdate.ts downloadBundle).
  const full = "biscuit refused it: could not write /Users/Shared/ffw/daemon/update/bundle.part: ENOSPC: no space left on device, write";
  let tries = 0;
  const m = mac('biscuit', {
    disk: { freeBytes: 3 * GiB, warnGB: 30 },
    linkRun: () => (++tries <= 4 ? { throws: full } : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }),
  });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(w.linkCalls.length, 1);
  assert.match(w.told[0].text, /- biscuit: FAILED: .*ENOSPC.*its disk was full: sent again by itself once the disk is back over its warning line/);

  // Under the line (34 < 30 + 5 GB): not sent again, however many ticks.
  m.disk = { freeBytes: 34 * GiB, warnGB: 30 };
  for (let i = 0; i < 3; i++) await r.tick();
  assert.equal(w.linkCalls.length, 1, 'the disk is still under its warning line + 5 GB');
  // Offline with room: not sent either.
  m.disk = { freeBytes: 40 * GiB, warnGB: 30 };
  m.online = false;
  await r.tick();
  assert.equal(w.linkCalls.length, 1, 'offline');
  m.online = true;

  // Back over the line: sent again, once per refusal, up to the cap of 3 retries.
  await r.tick();
  assert.equal(w.linkCalls.length, 2);
  assert.match(w.told.at(-1)!.text, /biscuit: FAILED: .*ENOSPC/);
  await r.tick();
  await r.tick();
  assert.equal(w.linkCalls.length, 4, 'retries 2 and 3');
  assert.doesNotMatch(w.told.at(-1)!.text, /sent again by itself/, 'the last try says no more retry is coming');
  await r.tick();
  await r.tick();
  assert.equal(w.linkCalls.length, 4, 'no retry past the cap in one rollout');

  // A fresh rollout whose retry succeeds comes back ok and is reported so.
  tries = 3;
  const w2 = world([mac('biscuit', { disk: { freeBytes: 3 * GiB, warnGB: 30 }, linkRun: m.linkRun })], { tools: false });
  w2.verify();
  const r2 = w2.make();
  await r2.tick();
  w2.find('biscuit').disk = { freeBytes: 60 * GiB, warnGB: 30 };
  await r2.tick();
  assert.equal(w2.linkCalls.length, 2);
  assert.match(w2.told.at(-1)!.text, /biscuit: .*(ok|updated)/i);
  assert.equal(w2.find('biscuit').daemon, NEW.slice(0, 7));

  // A refusal that is not a full disk is never sent again, whatever the disk.
  const other = mac('m3', { disk: { freeBytes: 500 * GiB, warnGB: 30 }, linkRun: () => ({ throws: 'm3 refused it: the bundle does not match what the portal said on the link' }) });
  const w3 = world([other], { tools: false });
  w3.verify();
  const r3 = w3.make();
  for (let i = 0; i < 4; i++) await r3.tick();
  assert.equal(w3.linkCalls.length, 1);
  assert.doesNotMatch(w3.told[0].text, /disk was full/);
});

test('w5593: an update or tools run whose bundle download was cut is sent again by itself 5 minutes later, at most 3 times', async () => {
  // BEAST 2026-11-25 08:20:52Z (machine/selfUpdate.ts downloadBundle), over a link relayed at 35 KB/s.
  const cut = "beast refused it: the bundle's download did not finish in 480 s at 13754368 of 29217059 bytes, after 1 attempt(s)";
  let tries = 0;
  const m = mac('beast', { linkRun: (form) => (form === 'tools' ? { throws: cut } : ++tries <= 2 ? { throws: cut } : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }) });
  const w = world([m]);
  w.verify();
  const r = w.make();
  await r.tick();
  assert.deepEqual(w.linkCalls.map((c) => c.form), ['update', 'tools']);
  assert.match(w.told[0].text, /- beast: FAILED: .*did not finish in 480 s.*sent again by itself in 5 min/);

  // Not before 5 minutes, and not while offline.
  w.advance(4 * 60_000);
  await r.tick();
  assert.equal(w.linkCalls.length, 2, 'too soon');
  w.advance(2 * 60_000);
  m.online = false;
  await r.tick();
  assert.equal(w.linkCalls.length, 2, 'offline');
  m.online = true;
  await r.tick();
  assert.deepEqual(w.linkCalls.slice(2).map((c) => c.form), ['update', 'tools'], 'the update, then its tools, again');

  // The third update goes through; its tools are cut once more and sent again on their own, then the cap holds.
  w.advance(6 * 60_000);
  await r.tick();
  assert.deepEqual(w.linkCalls.slice(4).map((c) => c.form), ['update', 'tools']);
  assert.equal(m.daemon, NEW.slice(0, 7));
  w.advance(6 * 60_000);
  await r.tick();
  assert.deepEqual(w.linkCalls.slice(6).map((c) => c.form), ['tools'], 'retry 3: the tools alone');
  for (let i = 0; i < 3; i++) {
    w.advance(6 * 60_000);
    await r.tick();
  }
  assert.equal(w.linkCalls.length, 7, 'three retries used: the tools wait for the next deploy');

  // A refusal that is not a cut download is never sent again.
  const other = mac('m3', { linkRun: () => ({ throws: 'm3 refused it: the bundle does not match what the portal said on the link' }) });
  const w2 = world([other], { tools: false });
  w2.verify();
  const r2 = w2.make();
  for (let i = 0; i < 4; i++) {
    w2.advance(6 * 60_000);
    await r2.tick();
  }
  assert.equal(w2.linkCalls.length, 1);
});

// w5641 (the w5622 review's M3): the cut-download resend across a restart, a deploy, an adoption and a second machine.
const cutMsg = (id: string) => `${id} refused it: the bundle's download did not finish in 480 s at 13754368 of 29217059 bytes, after 1 attempt(s)`;

test('w5641: a portal restart while a cut download waits to be sent again keeps its count: 1 + 3 link calls across the restart', async () => {
  const m = mac('beast', { linkRun: () => ({ throws: cutMsg('beast') }) });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  w.advance(6 * 60_000);
  await r.tick();
  assert.equal(w.linkCalls.length, 2, 'the first try and resend 1');
  assert.equal(r.state.machines.beast.cutDownload?.retries, 1);
  await r.idle();
  r.close();

  const r2 = w.make();
  assert.equal(r2.state.machines.beast.cutDownload?.retries, 1, 'saved with the state');
  for (let i = 0; i < 5; i++) {
    w.advance(6 * 60_000);
    await r2.tick();
  }
  assert.equal(w.linkCalls.length, 4, 'resends 2 and 3 after the restart, then the cap holds');
  r2.close();
});

test('w5641: a deploy while a cut download waits to be sent again starts afresh: the new commit goes at once, the old one never again', async () => {
  const NEW2 = 'e'.repeat(40);
  const m = mac('beast', { linkRun: (_form, commit) => (commit === NEW ? { throws: cutMsg('beast') } : { report: { ok: true }, after: { online: true, daemon: commit.slice(0, 7) } }) });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  w.advance(2 * 60_000); // the resend is not due yet
  w.verify(NEW2);
  await r.tick();
  assert.deepEqual(w.linkCalls.map((c) => c.commit), [NEW, NEW2], 'the new deploy is sent at once');
  assert.equal(r.state.machines.beast.cutDownload, undefined, "the old rollout's resend went with it");
  for (let i = 0; i < 4; i++) {
    w.advance(6 * 60_000);
    await r.tick();
  }
  assert.deepEqual(w.linkCalls.map((c) => c.commit), [NEW, NEW2], 'nothing goes out for the old commit');
  assert.equal(m.daemon, NEW2.slice(0, 7));
  r.close();
});

test('w5641: a machine that already runs the commit when its resend comes due is not sent it again and ends current', async () => {
  const m = mac('beast', { linkRun: () => ({ throws: cutMsg('beast') }) });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  m.daemon = NEW.slice(0, 7); // updated meanwhile, another way
  w.advance(6 * 60_000);
  await r.tick();
  assert.equal(w.linkCalls.length, 1);
  assert.equal(r.state.machines.beast.status, 'current');
  r.close();
});

test('w5641: two machines: m3 updates in the tick beast is cut; each outcome stays on its own machine', async () => {
  const beast = mac('beast', { linkRun: () => ({ throws: cutMsg('beast') }) });
  const m3 = mac('m3', { linkRun: () => ({ report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }) });
  const w = world([beast, m3], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.deepEqual(w.linkCalls.map((c) => c.id), ['beast', 'm3'], 'the cut does not hold m3 back');
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.cutDownload?.retries, 0, "m3's update does not clear beast's resend");
  assert.equal(r.state.machines.m3.status, 'ok');
  assert.equal(r.state.machines.m3.cutDownload, undefined);
  assert.match(w.told[0].text, /- beast: FAILED: .*did not finish in 480 s.*sent again by itself in 5 min/);
  assert.doesNotMatch(w.told[0].text, /- m3: [^\n]*(FAILED|sent again)/);
  for (let i = 0; i < 5; i++) {
    w.advance(6 * 60_000);
    await r.tick();
  }
  assert.deepEqual(w.linkCalls.map((c) => c.id), ['beast', 'm3', 'beast', 'beast', 'beast'], 'only beast is sent again, 3 times');
  assert.equal(r.state.machines.m3.status, 'ok');
  r.close();
});

test('w5628: once its 3 resends were cut too, the report says its link is slow, stalls or drops and it waits for the next deploy', async () => {
  const cut = "beast refused it: the bundle's download did not finish in 480 s at 13754368 of 29217059 bytes, after 1 attempt(s)";
  const m = mac('beast', { linkRun: () => ({ throws: cut }) });
  const w = world([m]);
  w.verify();
  const r = w.make();
  await r.tick();
  for (let i = 0; i < 5; i++) {
    w.advance(6 * 60_000);
    await r.tick();
  }
  assert.equal(w.linkCalls.length, 8, 'the first send and 3 resends, each an update and its tools');
  const ranOut = /its 3 resends were cut too: its link to the portal is slow, stalls or drops, so it waits for the next deploy \(needs a look\)/;
  const o = r.state.machines.beast;
  assert.match(o.note!, ranOut);
  assert.match(o.tools!.note!, ranOut);
  assert.doesNotMatch(`${o.note} ${o.tools!.note}`, /sent again by itself/);
  // The follow-up report lifts both notes.
  const last = w.told.at(-1)!.text;
  assert.match(last, new RegExp(`- beast: FAILED: .*did not finish in 480 s.*${ranOut.source}`));
  assert.match(last, new RegExp(`Agent tools FAILED: .*${ranOut.source}`));
});

test('w2005: a machine that went offline before its update reached it is not called failed, nothing is put back over ssh, and it is updated when it comes back', async () => {
  let tries = 0;
  const asleep = mac('m3', {
    agents: [{ id: 'a1', title: 'w1987: repro' }],
    linkRun: () => (++tries === 1 ? { throws: 'm3 did not answer the update over its link in 12 minute(s); it went offline without fetching the update bundle, so nothing on it changed', notReached: true, after: { online: false } } : { after: { online: true, daemon: NEW.slice(0, 7) } }),
    run: () => assert.fail('no ssh: nothing on it changed'),
  });
  const w = world([asleep], { tools: false });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(w.calls.length, 0, 'no rollback over ssh');
  w.advance(11 * 60_000);
  await r.tick();
  assert.equal(w.told.length, 1);
  assert.match(w.told[0].text, /- m3: waiting: offline before the update reached it \(over its daemon's link: .*nothing on it changed\)\. It is updated when it next comes online\./);
  assert.doesNotMatch(w.told[0].text, /- m3: FAILED|needs a person/);
  w.find('m3').online = true;
  await r.tick();
  assert.equal(w.linkCalls.length, 2, 'updated over its link once it is back');
  assert.match(w.told[1].text, /- m3: updated\./);
});

test("w1861: a timed run on a machine holds its update and tools back until its bench has been free a while; the report says what it waits for", async () => {
  const w = world([mac('m5', { timed: 'a timed run on m5/slot2 (w1780)' }), mac('biscuit')], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@biscuit'], 'only the machine with no timed run is updated');
  assert.deepEqual(w.toolCalls.map((c) => c.target), ['ben@biscuit']);
  assert.equal(r.state.machines.m5.status, 'pending');
  assert.match(r.state.machines.m5.note!, /held back for a timed run on m5\/slot2 \(w1780\)/);
  // The leg ends: probe_ab.sh takes its next leg's ticket seconds later, so a look in that gap does not update it.
  w.find('m5').timed = undefined;
  w.advance(30_000);
  await r.tick();
  assert.equal(w.calls.length, 1, 'not in the gap between two legs');
  assert.match(r.state.machines.m5.note!, /which let go moments ago/);
  w.find('m5').timed = 'a timed run on m5/slot2 (w1780)';
  w.advance(30_000);
  await r.tick();
  assert.equal(w.calls.length, 1);
  // Past the grace period the report goes out, naming the run m5 waits for; m5 comes in a follow-up.
  w.advance(10 * 60_000);
  await r.tick();
  assert.equal(w.told.length, 1);
  assert.match(w.told[0].text, /- m5: waiting: held back for a timed run on m5\/slot2 \(w1780\): an update beside a timed run spoils its numbers \(w1861\)/);
  assert.doesNotMatch(w.told[0].text, /- m5: .*next comes online/);
  // The run is over: after 90 s of a free bench the update and the tools go ahead.
  w.find('m5').timed = undefined;
  w.advance(30_000);
  await r.tick();
  assert.equal(w.calls.length, 1);
  w.advance(61_000);
  await r.tick();
  assert.deepEqual(w.calls.map((c) => c.target), ['ben@biscuit', 'ben@m5']);
  assert.deepEqual(w.toolCalls.map((c) => c.target), ['ben@biscuit', 'ben@m5']);
  assert.equal(r.state.machines.m5.held, undefined);
  assert.equal(w.told.length, 2);
  assert.match(w.told[1].text, /Follow-up for portal c5a93e060: a machine that was offline or held back now settled\.\n- m5: updated\./);
});

test('w1861: a timed run that never lets go holds the update back 45 minutes at the most', async () => {
  const w = world([mac('m5', { timed: 'a timed run on m5/slot2 (w1780)' })]);
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(w.calls.length, 0);
  assert.match(r.state.machines.m5.note!, /by 18:45Z at the latest/);
  w.advance(44 * 60_000);
  await r.tick();
  assert.equal(w.calls.length, 0);
  w.advance(60_000);
  await r.tick();
  assert.equal(w.calls.length, 1, 'past 45 minutes it goes ahead');
  assert.equal(w.toolCalls.length, 1, 'its tools too, in the same pass');
});

test('w1861: a machine already on the commit gets its tools only once a timed run there is over', async () => {
  const w = world([mac('m5', { daemon: NEW.slice(0, 9), timed: 'a timed run on m5/slot2 (w1780)' })]);
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(r.state.machines.m5.status, 'current');
  assert.equal(w.toolCalls.length, 0, 'no tools run beside the timed run');
  assert.equal(r.state.machines.m5.held, true);
  w.advance(11 * 60_000);
  await r.tick();
  assert.match(w.told[0].text, /- m5: already on the deployed commit \(c5a93e060\); its daemon was left alone\. Its agent tools wait: held back for a timed run on m5\/slot2/);
  w.find('m5').timed = undefined;
  w.advance(91_000);
  await r.tick();
  assert.equal(w.toolCalls.length, 1);
  assert.equal(r.state.machines.m5.held, undefined);
  assert.equal(r.state.machines.m5.note, undefined);
  assert.match(w.told[1].text, /- m5: already on the deployed commit .*Agent tools: ff-agents 1\.29\.19 → 1\.29\.20/);
});

test("w1861: the timed run is read from the daemon's bench state: exclusive only, fresh stats only", () => {
  const now = Date.parse('2026-10-23T13:20:00Z');
  const glance = { ticket: 't00000042', mode: 'exclusive' as const, what: 'probe on round 6', host: 'm5', sandbox: 'slot2', requests: ['w1780'], session: '0669c6ea' };
  const exclusive: BenchState = { mode: 'exclusive', running: [glance], runningCount: 1, waiting: 0 };
  assert.equal(timedRunText(exclusive, now - 10_000, now), 'a timed run on m5/slot2 (w1780)');
  assert.equal(timedRunText(exclusive, now - 4 * 60_000, now), undefined, 'stale stats say nothing');
  assert.equal(timedRunText({ mode: 'shared', running: [{ ...glance, mode: 'shared' }], runningCount: 1, waiting: 0 }, now, now), undefined, 'shared work never holds an update');
  assert.equal(timedRunText({ mode: 'free', running: [], runningCount: 0, waiting: 0 }, now, now), undefined);
  assert.equal(timedRunText(undefined, now, now), undefined);
  assert.match(timedRunText({ mode: 'exclusive', running: [], runningCount: 0, waiting: 0, legacy: { owner: 'm5 pid 4242 ben probe', since: '' } }, now, now)!, /an old-style timed run \(m5 pid 4242/);
});

test('w2044: a tick saves in the background: no synchronous write per machine, and the file holds the state once idle', async () => {
  const w = world([mac('m5'), mac('beast'), mac('biscuit', { online: false })], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  const file = path.join(w.dir, ROLLOUT_FILE);
  const taken = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(taken.machines, {}, 'the taken deploy is on disk before its marker is retired, written at once');
  await r.idle();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.machines.m5.status, r.state.machines.m5.status);
  assert.equal(saved.machines.biscuit.status, 'pending');
  r.close();
});

test('w5516: every installer the rollout runs is fetched at the verified commit and told to install exactly it, the rollback too', async () => {
  let n = 0;
  const w = world([
    mac('m5', { run: () => (++n === 1 ? { code: 1, out: 'FAILED', after: { online: false } } : { code: 0, out: 'After: daemon 1111111', after: { online: true, daemon: OLD.slice(0, 7) } }) }),
    mac('beast', { platform: 'win32', root: 'C:\\ffw', target: 'rydin@beast' }),
  ]);
  w.passed();
  w.verify();
  await w.make().tick();
  const remotes = [...w.calls, ...w.toolCalls].map((c) => c.remote);
  assert.equal(remotes.length, 5, "m5's update and its rollback, beast's update, and the tools on both");
  for (const r of remotes) {
    assert.ok(r.includes(`https://raw.githubusercontent.com/Final-Factory/ff-factory/${NEW}/scripts/worker/install.`), r);
    assert.match(r, new RegExp(`(--ref|-Ref) ${NEW} `), r);
    assert.doesNotMatch(r, /ff-factory\/main\//, r);
  }
  assert.match(w.calls.find((c) => c.target === 'ben@m5' && /--daemon-ref/.test(c.remote))!.remote, new RegExp(`--ref ${NEW} --root .* --daemon-ref ${OLD} --machine-config warn$`), "the rollback names the commit it goes back to, with the verified commit's installer");
});

test('w5516: a daemon that comes back on another commit than the verified one is a failure, named, with nothing put back', async () => {
  const w = world([mac('m5', { run: () => ({ code: 0, out: 'After: ok', after: { online: true, daemon: 'deadbeef1234' } }) }), mac('m3')]);
  w.verify();
  await w.make().tick();
  assert.equal(w.calls.filter((c) => c.target === 'ben@m5').length, 1, 'it is online: nothing is run again');
  assert.match(w.told[0].text, /- m5: FAILED: its daemon came back on deadbeef1234, not on the verified commit c5a93e060aaa/);
  assert.match(w.told[0].text, /- m3: updated\./);
});

test('w11250: a computer counts as updating from before its update is sent until it is over, and not while it waits its turn', async () => {
  const during: boolean[][] = [];
  const w = world([mac('pc', { linkRun: (form) => (form === 'tools' ? { report: { log: toolsOut() } } : (during.push([r.updating('pc'), r.updating('nobody')]), w.advance(UPDATING_MS), during.push([r.updating('pc')]), { report: { log: 'After: ok' }, after: { online: true, daemon: NEW.slice(0, 12) } })) })]);
  const r = w.make();
  assert.equal(r.updating('pc'), false);
  w.verify();
  await r.tick();
  assert.deepEqual(during, [[true, false], [false]], 'one that hangs does not hold the sweep for good');
  assert.equal(r.updating('pc'), false);
});

test('w5516: over the link too, a daemon on another commit after the update is a failure', async () => {
  const w = world([mac('pc', { linkRun: (form) => (form === 'tools' ? { report: { log: toolsOut() } } : { report: { log: 'After: ok' }, after: { online: true, daemon: 'deadbeef1234' } }) })]);
  w.verify();
  await w.make().tick();
  assert.deepEqual(w.linkCalls.map((c) => [c.form, c.commit]).slice(0, 1), [['update', NEW]], 'the link is sent the verified commit');
  assert.match(w.told[0].text, /- pc: FAILED: its daemon came back on deadbeef1234, not on the verified commit/);
});

test('w5516: a verified commit that is not a full sha updates nothing: no installer can be pinned to it', async () => {
  const w = world([mac('m5')]);
  w.verify(NEW.slice(0, 12));
  await w.make().tick();
  assert.equal(w.calls.length, 0, 'no installer ran');
  assert.match(w.told[0].text, /- m5: FAILED: the verified commit "c5a93e060aaa" is not a full 40-character sha/);
});

test('w5967: a tools run that hangs on one machine fails with the reason at its deadline; the other machines are updated and published meanwhile', async () => {
  const done = (id: string) => ({ report: { log: `After: daemon ${NEW.slice(0, 7)} (was ${OLD.slice(0, 7)}).
The portal sees ${id} online running ${NEW.slice(0, 7)}.`, before: OLD.slice(0, 7), after: NEW.slice(0, 7) }, after: { online: true, daemon: NEW.slice(0, 7) } });
  // beast first, as on 2026-11-26: its update ends, its tools job never reports.
  const beast = mac('beast', { platform: 'win32', root: 'F:\ffw', target: 'not an ssh target', linkRun: (form) => (form === 'tools' ? { hang: true } : done('beast')) });
  const others = ['biscuit', 'lothdesktop', 'm5'].map((id) => mac(id, { linkRun: (form) => (form === 'tools' ? { report: { log: toolsOut() } } : done(id)) }));
  const w = world([beast, ...others], { requester: LOTH, limits: { toolsDeadlineMs: 200 } });
  const r = w.make();
  w.verify();
  const tick = r.tick();
  // While beast's tools wait, every other machine already has its update and its tools.
  for (let i = 0; i < 50 && !others.every((m) => r.state.machines[m.id]?.tools?.status === 'ok'); i++) await new Promise((res) => setTimeout(res, 5));
  for (const m of others) {
    assert.equal(r.state.machines[m.id].status, 'ok', `${m.id} was updated while beast's tools hung`);
    assert.equal(r.state.machines[m.id].tools?.status, 'ok', `${m.id} got its tools while beast's hung`);
  }
  assert.equal(r.state.machines.beast.tools?.status, 'publishing');
  assert.equal(w.told.length, 0, 'the report waits for beast');
  // The next tick is not held behind it (the old tick kept busy while it waited).
  w.advance(60_000);
  await r.tick();
  assert.equal(w.linkCalls.filter((c) => c.id === 'beast' && c.form === 'tools').length, 1, 'not started twice');
  await tick;
  const t = r.state.machines.beast.tools!;
  assert.equal(t.status, 'failed');
  assert.match(t.note!, /the agent tools run on beast did not end within 0 min, so the rollout stopped waiting for it \(w5967\); its other machines were not held up/);
  assert.equal(r.state.machines.beast.status, 'ok', 'its daemon update stays done');
  assert.equal(w.told.length, 1, 'one report, once beast settled');
  assert.match(w.told[0].text, /- beast: updated\..* Agent tools FAILED: the agent tools run on beast did not end/);
  // The wait over the link is longer than the job's own limit (90 minutes since w7646), so the job's failed report comes first.
  for (const c of w.linkCalls.filter((x) => x.form === 'tools')) assert.equal(c.timeoutMs, 95 * 60_000);
  assert.ok(ROLLOUT_LIMITS.toolsLinkMs > TOOLS_JOB_MS && ROLLOUT_LIMITS.toolsDeadlineMs > ROLLOUT_LIMITS.toolsLinkMs);
});

test('w9199: a link job deferred because the Mac slept on battery is pending, not failed, and sent again after asleepRetryMs', async () => {
  let tries = 0;
  const m = mac('m5', {
    linkRun: () => (++tries === 1 ? { report: { ok: false, exit: 0, deferred: 'asleep', note: 'machine asleep on battery, update deferred: it slept 2614 s', log: '' } } : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }),
  });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(w.linkCalls.length, 1);
  assert.equal(r.state.machines.m5.status, 'pending');
  assert.equal(r.state.machines.m5.rollback, undefined);
  assert.match(r.state.machines.m5.note ?? '', /^asleep: its update job deferred \(machine asleep on battery/);
  assert.ok(!w.told.some((t) => /m5: FAILED/.test(t.text)), 'not reported as a failed update');
  await r.tick();
  assert.equal(w.linkCalls.length, 1, 'not sent again before asleepRetryMs');
  w.advance(ROLLOUT_LIMITS.asleepRetryMs);
  await r.tick();
  assert.equal(w.linkCalls.length, 2);
  assert.equal(r.state.machines.m5.status, 'ok');
});

test('w9562: an update refused because a prior tools job is still running waits boundedly and succeeds once it ends without blocking other machines', async () => {
  let beastTries = 0;
  const beast = mac('beast', {
    platform: 'win32',
    root: 'F:\\ffw',
    linkRun: (form) => {
      if (form === 'tools') return { report: { log: toolsOut() } };
      beastTries++;
      if (beastTries <= 2) return { throws: 'beast refused it: an update job of this machine is still running (job fc863d0a, tools, 19 min since it was made)' };
      return { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } };
    },
  });
  const m5 = mac('m5', { linkRun: (form) => (form === 'tools' ? { report: { log: toolsOut() } } : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }) });
  const w = world([beast, m5]);
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.m5.status, 'ok', 'other machines update immediately');
  assert.equal(r.state.machines.beast.status, 'pending', 'beast stays pending, not permanently failed');
  assert.match(r.state.machines.beast.note ?? '', /waiting for its running update job to finish/);
  // Before inFlightRetryMs elapses, beast is not spammed again.
  w.advance(ROLLOUT_LIMITS.inFlightRetryMs - 1_000);
  await r.tick();
  assert.equal(beastTries, 1);
  // After inFlightRetryMs, retries again (still running -> still pending).
  w.advance(1_000);
  await r.tick();
  assert.equal(beastTries, 2);
  assert.equal(r.state.machines.beast.status, 'pending');
  // Next retry succeeds, updates beast, and runs its tools.
  w.advance(ROLLOUT_LIMITS.inFlightRetryMs);
  await r.tick();
  assert.equal(beastTries, 3);
  assert.equal(r.state.machines.beast.status, 'ok');
  assert.equal(r.state.machines.beast.inFlight, undefined);
  assert.equal(r.state.machines.beast.tools?.status, 'ok');
});

test('w9562: an update refused for an in-flight job fails cleanly once inFlightWaitMs elapses', async () => {
  const beast = mac('beast', {
    platform: 'win32',
    root: 'F:\\ffw',
    linkRun: () => ({ throws: 'beast refused it: an update job of this machine is still running (job fc863d0a, tools, 19 min since it was made)' }),
  });
  const w = world([beast], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'pending');
  w.advance(ROLLOUT_LIMITS.inFlightWaitMs);
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.inFlight, undefined);
  assert.match(r.state.machines.beast.note ?? '', /still running after waiting 20 min/);
});

test('w10137: canary (lothdesktop) updates and smoke-checks first, then remaining machines roll out', async () => {
  const order: string[] = [];
  const makeLink = (id: string) =>
    mac(id, {
      platform: id === 'm5' ? 'darwin' : 'win32',
      root: id === 'm5' ? '/Users/Shared/ffw-m5' : `D:\\ffw-${id}`,
      linkRun: (_form, commit) => {
        order.push(`${id}:${commit.slice(0, 7)}`);
        return { after: { online: true, daemon: commit.slice(0, 7) } };
      },
      smoke: () => ({ ok: true, cliVersion: '2.1.355', modelId: 'claude-sonnet-5-6', durationMs: 80 }),
    });
  // Intentionally pass lothdesktop last in the list to prove canary ordering puts it first.
  const w = world([makeLink('beast'), makeLink('m5'), makeLink('lothdesktop')], { tools: false, requester: LOTH });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.deepEqual(order, [`lothdesktop:${NEW.slice(0, 7)}`, `beast:${NEW.slice(0, 7)}`, `m5:${NEW.slice(0, 7)}`]);
  assert.equal(r.state.halted, undefined);
  assert.equal(r.state.machines.lothdesktop.status, 'ok');
  assert.equal(r.state.machines.lothdesktop.smoke?.cliVersion, '2.1.355');
  assert.equal(r.state.machines.lothdesktop.smoke?.modelId, 'claude-sonnet-5-6');
  assert.equal(w.told.length, 1);
  assert.match(w.told[0]!.text, /Claude smoke: CLI 2\.1\.355 \(claude-sonnet-5-6\)/);
});

test('w10137: when canary (lothdesktop) fails Claude smoke check, it rolls back automatically and halts the rest of the fleet', async () => {
  const linkOps: string[] = [];
  const loth = mac('lothdesktop', {
    platform: 'win32',
    root: 'D:\\ffw',
    linkRun: (_form, commit) => {
      linkOps.push(`lothdesktop:${commit.slice(0, 7)}`);
      return { after: { online: true, daemon: commit.slice(0, 7) } };
    },
    smoke: () => ({ ok: false, cliVersion: '2.1.999', error: 'broken CLI init', durationMs: 40 }),
  });
  const beast = mac('beast', {
    platform: 'win32',
    root: 'F:\\ffw',
    linkRun: (_form, commit) => {
      linkOps.push(`beast:${commit.slice(0, 7)}`);
      return { after: { online: true, daemon: commit.slice(0, 7) } };
    },
    smoke: () => ({ ok: true, cliVersion: '2.1.999', modelId: 'claude-sonnet-5-6', durationMs: 40 }),
  });
  const w = world([beast, loth], { tools: false, requester: LOTH });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  // lothdesktop updated to NEW, failed smoke, automatically rolled back to OLD; beast was NEVER touched!
  assert.deepEqual(linkOps, [`lothdesktop:${NEW.slice(0, 7)}`, `lothdesktop:${OLD.slice(0, 7)}`]);
  assert.equal(r.state.machines.lothdesktop.status, 'failed');
  assert.equal(r.state.machines.lothdesktop.rollback, 'ok');
  assert.equal(r.state.machines.lothdesktop.after, OLD.slice(0, 7));
  assert.match(r.state.machines.lothdesktop.note ?? '', /Claude smoke check failed.*rolled back/);
  assert.ok(r.state.halted);
  assert.equal(r.state.halted.by, 'lothdesktop');
  assert.equal(r.state.machines.beast.status, 'skipped');
  assert.match(r.state.machines.beast.note ?? '', /halted: canary lothdesktop failed/);
});

test('w10137: when a non-canary machine fails Claude smoke check, it rolls back automatically without reverting earlier healthy machines', async () => {
  const loth = mac('lothdesktop', {
    platform: 'win32',
    root: 'D:\\ffw',
    linkRun: (_form, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }),
    smoke: () => ({ ok: true, cliVersion: '2.1.355', modelId: 'claude-sonnet-5-6', durationMs: 40 }),
  });
  const m5 = mac('m5', {
    linkRun: (_form, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }),
    smoke: () => ({ ok: false, error: 'macOS binary failed', durationMs: 30 }),
  });
  const w = world([loth, m5], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.lothdesktop.status, 'ok');
  assert.equal(r.state.machines.m5.status, 'failed');
  assert.equal(r.state.machines.m5.rollback, 'ok');
  assert.equal(r.state.machines.m5.after, OLD.slice(0, 7));
  assert.equal(r.state.halted, undefined);
});

// w10940: BEAST 2026-12-24 09:04Z: the git config scan before its update ran into its 60 s limit, and nothing sent it again.
const scanMsg = (id: string) => `${id} refused it: git fetch failed: fatal: refused by FF Factory (w6632): the fence's scan of this repository's config timed out after 60 s`;
const MIN = 60_000;

test('w10940: an update whose config scan timed out is sent again by itself after 10 min, not before and not while offline, and goes through', async () => {
  let tries = 0;
  const m = mac('beast', { linkRun: () => (++tries === 1 ? { throws: scanMsg('beast'), scanTimedOut: true } : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }) });
  const w = world([m], { tools: false });
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.match(w.told[0].text, /- beast: FAILED: .*timed out after 60 s; nothing was changed.*; sent again by itself in 10 min/);
  w.advance(9 * MIN);
  await r.tick();
  assert.equal(w.linkCalls.length, 1, 'too soon');
  w.advance(2 * MIN);
  m.online = false;
  await r.tick();
  assert.equal(w.linkCalls.length, 1, 'offline');
  m.online = true;
  await r.tick();
  assert.equal(w.linkCalls.length, 2);
  assert.equal(r.state.machines.beast.status, 'ok');
  assert.match(w.told.at(-1)!.text, /- beast: updated/);
  r.close();
});

test('w10940: the resends are bounded (3, after 10, 20 and 40 min) across a portal restart, and then the failure says they ran out', async () => {
  const m = mac('beast', { linkRun: () => ({ throws: scanMsg('beast'), scanTimedOut: true }) });
  const w = world([m], { tools: false });
  w.verify();
  let r = w.make();
  await r.tick();
  const sentAfter: number[] = [];
  let since = 0;
  for (let min = 0; min < 300; min += 5) {
    const n = w.linkCalls.length;
    w.advance(5 * MIN);
    since += 5;
    await r.tick();
    if (w.linkCalls.length > n) {
      sentAfter.push(since);
      since = 0;
    }
    if (min === 15) {
      await r.idle();
      r.close();
      r = w.make();
    }
  }
  assert.deepEqual(sentAfter, [10, 20, 40]);
  const o = r.state.machines.beast;
  assert.equal(o.status, 'failed');
  assert.match(o.note ?? '', /its 3 resends are used up and the scan still timed out: the computer has been too slow all this time, so it waits for the next deploy/);
  assert.doesNotMatch(o.note ?? '', /sent again by itself/);
  assert.match(w.told.at(-1)!.text, /- beast: FAILED: .*resends are used up/);
  r.close();
});

test('w10940: a scan cut by its output limit is a real refusal: never sent again', async () => {
  const m = mac('beast', { linkRun: () => ({ throws: "beast refused it: git fetch failed: fatal: refused by FF Factory (w6632): the fence's scan of this repository's config was cut short (ERR_CHILD_PROCESS_STDIO_MAXBUFFER), so a key after the cut would run unchecked" }) });
  const w = world([m]);
  w.verify();
  const r = w.make();
  await r.tick();
  for (let i = 0; i < 20; i++) {
    w.advance(10 * MIN);
    await r.tick();
  }
  assert.deepEqual(w.linkCalls.map((c) => c.form), ['update', 'tools']);
  assert.equal(r.state.machines.beast.scanTimeout, undefined);
  r.close();
});

test('w10940: a tools run whose scan timed out is sent again on its own; an update whose resend fails another way is not sent a third time', async () => {
  let tools = 0;
  const m = mac('beast', {
    linkRun: (form) => (form === 'tools' ? (++tools === 1 ? { throws: scanMsg('beast'), scanTimedOut: true } : { report: { log: toolsOut() } }) : { report: { ok: true }, after: { online: true, daemon: NEW.slice(0, 7) } }),
  });
  let updates = 0;
  const m3 = mac('m3', { linkRun: (form) => (form === 'update' && ++updates === 1 ? { throws: scanMsg('m3'), scanTimedOut: true } : form === 'update' ? { throws: 'm3 refused it: some other reason' } : { report: { log: toolsOut() } }) });
  const w = world([m, m3]);
  w.verify();
  const r = w.make();
  await r.tick();
  assert.match(r.state.machines.beast.tools?.note ?? '', /sent again by itself in 10 min/);
  for (let i = 0; i < 20; i++) {
    w.advance(11 * MIN);
    await r.tick();
  }
  assert.deepEqual(w.linkCalls.filter((c) => c.id === 'beast').map((c) => c.form), ['update', 'tools', 'tools']);
  assert.equal(r.state.machines.beast.tools?.status, 'ok');
  assert.equal(updates, 2);
  assert.match(r.state.machines.m3.note ?? '', /some other reason/);
  r.close();
});

// w11146: BEAST 2026-12-24 18:23Z: its first `claude --version` was slow, the rollback was refused by the portal itself, and
// a healthy computer stayed recorded as failed with no reason for the rollback.
const slowSmoke = (over: Partial<FakeMachine> = {}, passFrom = 2, id = 'beast') => {
  let n = 0;
  return mac(id, {
    platform: 'win32',
    root: 'F:\\ffw',
    linkRun: (_f, commit) => (commit === OLD ? { throws: 'the bundle could not be made' } : { after: { online: true, daemon: commit.slice(0, 7) } }),
    smoke: () => (++n >= passFrom ? { ok: true, cliVersion: '2.1.358', modelId: 'claude-sonnet-5-6', durationMs: 9 } : { ok: false, error: 'claude --version timed out after 30 s, then after 60 s (it printed nothing)', durationMs: 90_000 }),
    ...over,
  });
};

test('w11146: a rollback that cannot run says why in the report', async () => {
  const w = world([slowSmoke()], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.rollback, 'failed');
  assert.match(w.told[0].text, /- beast: FAILED: Claude smoke check failed \(claude --version timed out.*Rollback: failed \(the bundle could not be made\)/);
  assert.match(w.told[0].text, /looked at again in 5 min/i);
});

test('w11146: after a failed check and a failed rollback the computer is looked at again, and a healthy one is recorded as updated', async () => {
  const w = world([slowSmoke()], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  w.advance(4 * MIN);
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed', 'too soon');
  w.advance(2 * MIN);
  await r.tick();
  const o = r.state.machines.beast;
  assert.equal(o.status, 'ok');
  assert.equal(o.smoke?.ok, true);
  assert.equal(o.rollback, undefined);
  assert.equal(o.note, undefined);
  assert.equal(w.linkCalls.filter((c) => c.form === 'update').length, 1, 'nothing was installed again');
  assert.equal(w.told.length, 2);
  assert.match(w.told[1].text, /- beast: updated\..*first check failed.*timed out.*passed/s);
  await r.tick();
  assert.equal(w.told.length, 2, 'told once');
});

test('w11146: a computer still broken is looked at three times (5, 10 and 20 min apart) and stays failed; an offline one waits', async () => {
  let checks = 0;
  const m = slowSmoke({ smoke: () => (checks++, { ok: false, error: 'broken', durationMs: 1 }) });
  const w = world([m], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(checks, 1);
  m.online = false;
  w.advance(6 * MIN);
  await r.tick();
  assert.equal(checks, 1, 'offline: not asked, and no try is used up');
  m.online = true;
  for (const [min, want] of [[0, 2], [6, 2], [5, 3], [15, 3], [6, 4], [60, 4], [600, 4]]) {
    w.advance(min * MIN);
    await r.tick();
    assert.equal(checks, want, `after ${min} more min`);
  }
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(w.told.length, 1, 'nothing new to tell');
});

test('w11146: a skipped check proves nothing, and a computer no longer on the deployed commit is not called updated', async () => {
  let n = 0;
  const m = slowSmoke({ smoke: () => (++n === 1 ? { ok: false, error: 'x', durationMs: 1 } : { ok: true, skipped: true, durationMs: 0 }) });
  const w = world([m], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  w.advance(6 * MIN);
  await r.tick();
  assert.equal(n, 2);
  assert.equal(r.state.machines.beast.status, 'failed');
  m.daemon = OLD.slice(0, 7);
  w.advance(11 * MIN);
  await r.tick();
  assert.equal(n, 2, 'another commit runs: no check');
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.rollback, 'ok', 'it did go back, later than the portal waited');
  assert.equal(r.state.machines.beast.after, OLD.slice(0, 7));
});

test('w11146: a canary that passes when looked at again lifts its halt, and the others are updated', async () => {
  const beast = mac('beast', { linkRun: (_f, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }), smoke: () => ({ ok: true, durationMs: 1 }) });
  const w = world([beast, slowSmoke({}, 2, 'lothdesktop')], { tools: false });
  w.passed();
  w.verify();
  let r = w.make();
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'skipped');
  // The state survives a portal restart.
  await r.idle();
  r.close();
  r = w.make();
  w.advance(6 * MIN);
  await r.tick();
  assert.equal(r.state.halted, undefined);
  assert.equal(r.state.machines.lothdesktop.status, 'ok');
  assert.equal(r.state.machines.beast.status, 'ok');
  assert.match(w.told.at(-1)!.text, /- beast: updated/);
});

test("w11146: the commit a computer goes back to is the portal's own record, never the daemon's word", async () => {
  const LIE = 'e'.repeat(40);
  const back: string[] = [];
  const m = mac('beast', { daemon: LIE, linkRun: (_f, commit) => (back.push(commit), { after: { online: true, daemon: commit.slice(0, 7) } }), smoke: () => ({ ok: false, error: 'broken', durationMs: 1 }) });
  const w = world([m], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.deepEqual(back, [NEW, OLD]);
  assert.equal(r.verifiedOf('beast'), OLD, 'a failed computer keeps its record');
  // With no record nothing is sent, and the report says so.
  const w2 = world([mac('beast', { daemon: LIE, linkRun: (_f, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }), smoke: () => ({ ok: false, error: 'broken', durationMs: 1 }) })], { tools: false });
  w2.verify();
  const r2 = w2.make();
  await r2.tick();
  assert.equal(w2.linkCalls.length, 1);
  assert.match(w2.told[0].text, /Rollback: failed \(the portal has no record of an earlier verified commit/);
});

test('w11146: the record moves on only when a computer passed a rollout: not when it failed, was offline or its check failed', async () => {
  const third = 'd'.repeat(40);
  const ok = mac('a', { linkRun: (_f, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }), smoke: () => ({ ok: true, durationMs: 1 }) });
  const bad = mac('b', { linkRun: (_f, commit) => ({ after: { online: true, daemon: commit.slice(0, 7) } }), smoke: () => ({ ok: false, error: 'x', durationMs: 1 }) });
  const off = mac('c', { online: false });
  const w = world([ok, bad, off], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  assert.equal(r.verifiedOf('a'), OLD, 'during the rollout: the one before it');
  w.verify(third);
  await r.tick();
  assert.deepEqual(['a', 'b', 'c'].map((id) => r.verifiedOf(id)), [NEW, OLD, OLD]);
  assert.equal(r.verifiedOf('nobody'), undefined);
});

test('w11146: only a check that ran and passed is recorded: not one skipped, never made or cut short, nor a computer that only says it is on the commit', async () => {
  const third = 'd'.repeat(40);
  const outcomes: Record<string, object> = {
    passed: { status: 'ok', smoke: { ok: true } },
    skipped: { status: 'ok', smoke: { ok: true, skipped: true } },
    none: { status: 'ok' },
    cut: { status: 'ok', smoke: { ok: true }, checkDue: true },
    current: { status: 'current' },
    failed: { status: 'failed', smoke: { ok: false } },
  };
  const ids = Object.keys(outcomes);
  for (const verified of [undefined, Object.fromEntries(ids.map((id) => [id, OLD]))]) {
    const w = world(ids.map((id) => mac(id, { online: false })), { tools: false });
    fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, reported: true, machines: outcomes, ...(verified ? { verified } : {}) }));
    w.verify(third);
    const r = w.make();
    await r.tick();
    assert.equal(r.state.sha, third);
    assert.deepEqual(ids.map((id) => r.verifiedOf(id)), ids.map((id) => (id === 'passed' ? NEW : verified && OLD)));
  }
});

test("w11146: a rollback over ssh names the portal's own record too, never the daemon's word, and without one none is sent", async () => {
  const LIE = 'e'.repeat(40);
  for (const seeded of [true, false]) {
    let n = 0;
    const offline = mac('m5', { daemon: LIE, run: () => (++n === 1 ? { code: 1, after: { online: false } } : { code: 0, after: { online: true, daemon: OLD.slice(0, 7) } }) });
    const broken = mac('m3', { daemon: LIE, run: (remote) => ({ code: 0, after: { online: true, daemon: /--daemon-ref/.test(remote) ? OLD.slice(0, 7) : NEW.slice(0, 7) } }), smoke: () => ({ ok: false, error: 'broken', durationMs: 1 }) });
    const w = world([offline, broken], { tools: false });
    if (seeded) w.passed();
    w.verify();
    await w.make().tick();
    const refs = w.calls.map((c) => / --daemon-ref (\S+)/.exec(c.remote)?.[1]).filter(Boolean);
    assert.deepEqual(refs, seeded ? [OLD, OLD] : []);
    if (!seeded) assert.equal(w.told[0]?.text.match(/no record of an earlier verified commit/g)?.length ?? 0, 2);
  }
});

test('w11146: a check the restart of the portal cut short is made again, and a canary that then fails it halts the rollout', async () => {
  for (const passes of [true, false]) {
    let checks = 0;
    const link = { linkRun: (_f: string, commit: string) => ({ after: { online: true, daemon: commit.slice(0, 7) } }) };
    const canary = mac('lothdesktop', { ...link, daemon: NEW.slice(0, 7), smoke: () => (checks++, passes ? { ok: true, durationMs: 1 } : { ok: false, error: 'broken', durationMs: 1 }) });
    const w = world([canary, mac('m3', link)], { tools: false });
    fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, machines: { lothdesktop: { status: 'ok', before: OLD.slice(0, 7), checkDue: true }, m3: { status: 'pending' } } }));
    const r = w.make();
    await r.tick();
    assert.equal(checks, 1);
    assert.equal(r.state.machines.lothdesktop.status, passes ? 'ok' : 'failed');
    assert.equal(r.state.machines.lothdesktop.checkDue, undefined);
    assert.equal(r.state.halted?.by, passes ? undefined : 'lothdesktop');
    assert.equal(r.state.machines.m3.status, passes ? 'ok' : 'skipped');
  }
});

test('w11146: a rollback that goes through after a look that passed is recorded, and no look is made once the portal runs newer code', async () => {
  const m = slowSmoke();
  const w = world([m], { tools: false });
  w.passed();
  w.verify();
  const r = w.make();
  await r.tick();
  w.host.portalCommit = async () => 'd'.repeat(40);
  w.advance(6 * 60_000);
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.recheck?.tries, 0, 'not looked at');
  w.host.portalCommit = async () => NEW;
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'ok');
  m.daemon = OLD.slice(0, 7);
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.rollback, 'ok');
  assert.match(w.told.at(-1)!.text, /- beast: FAILED: .*its rollback to 1111111aa went through/);
});

test('w11146: a portal that restarts during a rollback does not send the failed code again: the second look settles it', async () => {
  for (const wentBack of [true, false]) {
    let checks = 0;
    const m = mac('beast', { daemon: (wentBack ? OLD : NEW).slice(0, 7), linkRun: () => ({ throws: 'nothing may be sent' }), smoke: () => (checks++, { ok: true, durationMs: 1 }) });
    const w = world([m], { tools: false });
    fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, verified: { beast: OLD }, machines: { beast: { status: 'ok', checkDue: true, smoke: { ok: false, error: 'broken' } } } }));
    const r = w.make();
    await r.tick();
    assert.equal(r.state.machines.beast.status, 'failed');
    w.advance(6 * 60_000);
    await r.tick();
    assert.equal(r.state.machines.beast.status, wentBack ? 'failed' : 'ok');
    assert.equal(r.state.machines.beast.rollback, wentBack ? 'ok' : undefined);
    assert.equal(checks, wentBack ? 0 : 1);
    assert.equal(w.linkCalls.length, 0);
  }
});

test('w11146: a check made again after a restart waits for a timed run and for newer portal code, forgets an old full disk, and a machine found back on its old commit later is not called updated', async () => {
  let checks = 0;
  const m = mac('beast', { daemon: NEW.slice(0, 7), timed: 'a timed run', linkRun: () => ({ throws: 'nothing may be sent' }), smoke: () => (checks++, { ok: true, durationMs: 1 }) });
  const w = world([m], { tools: false });
  fs.writeFileSync(path.join(w.dir, ROLLOUT_FILE), JSON.stringify({ sha: NEW, verified: { beast: OLD }, machines: { beast: { status: 'ok', checkDue: true, diskFull: { at: '2026-10-10T17:00:00Z', retries: 0 } } } }));
  const r = w.make();
  await r.tick();
  assert.equal(checks, 0, 'a timed run holds it');
  m.timed = undefined;
  w.advance(5 * 60_000);
  w.host.portalCommit = async () => 'd'.repeat(40);
  await r.tick();
  assert.equal(checks, 0, 'the portal runs newer code');
  w.host.portalCommit = async () => NEW;
  await r.tick();
  assert.equal(checks, 1);
  assert.equal(r.state.machines.beast.status, 'ok');
  assert.equal(r.state.machines.beast.diskFull, undefined);
  m.daemon = OLD.slice(0, 7);
  await r.tick();
  assert.equal(r.state.machines.beast.status, 'failed');
  assert.equal(r.state.machines.beast.rollback, 'ok');
});

/** The rollout's snapshot, whose savedNow a test holds or fails. */
const snapOf = (r: MachineRollout) => (r as unknown as { snap: { savedNow(): Promise<boolean> } }).snap;

test('w11167: a verified deploy whose rollout could not be saved keeps its marker for the next tick', async () => {
  const w = world([mac('m5')]);
  const r = w.make();
  const marker = path.join(w.dir, VERIFIED_FILE);
  const snap = snapOf(r);
  const orig = snap.savedNow.bind(snap);
  w.verify();
  snap.savedNow = async () => false;
  await r.tick();
  assert.ok(fs.existsSync(marker), 'a crash now still finds it');
  snap.savedNow = orig;
  await r.tick();
  assert.ok(!fs.existsSync(marker));
  assert.equal(w.calls.length, 1, 'and the machine is updated once');
});

test('w11167: the marker is retired after the rollout is on disk, off the main thread, and a newer one is not lost', async () => {
  const w = world([mac('m5')]);
  const r = w.make();
  const marker = path.join(w.dir, VERIFIED_FILE);
  const NEWER = 'c'.repeat(40);
  const snap = snapOf(r);
  const orig = snap.savedNow.bind(snap);
  let saved: string | undefined;
  w.verify();
  snap.savedNow = async () => {
    const ok = await orig();
    assert.equal(JSON.parse(await fs.promises.readFile(marker, 'utf8')).sha, NEW, 'not retired before the save');
    saved = JSON.parse(await fs.promises.readFile(path.join(w.dir, ROLLOUT_FILE), 'utf8')).sha;
    // a newer deploy's comes while the disk is slow
    await fs.promises.writeFile(marker, JSON.stringify({ sha: NEWER, previous: NEW, at: '2026-10-10T18:00:00Z' }));
    return ok;
  };
  const onLoop: string[] = [];
  const f = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const names = ['readFileSync', 'writeFileSync', 'renameSync', 'rmSync', 'openSync'];
  const was = names.map((k) => f[k]);
  names.forEach((k, i) => {
    f[k] = (...a) => {
      if (String(a[0]).startsWith(marker)) onLoop.push(k);
      return was[i](...a);
    };
  });
  try {
    await r.tick();
  } finally {
    names.forEach((k, i) => (f[k] = was[i]));
  }
  assert.equal(saved, NEW);
  assert.deepEqual(onLoop, []);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).sha, NEWER);
  snap.savedNow = orig;
  await r.tick();
  assert.equal(r.state.sha, NEWER, 'the next tick takes it');
  assert.ok(!fs.existsSync(marker));
});

/** w11776: what each try of a machine's update over its link does, in order; after the last one it succeeds. */
const tries = (...t: ('drop' | 'asleep' | 'silent' | 'running')[]) => {
  let n = 0;
  return (form: string) => {
    if (form === 'tools') return { report: { log: toolsOut() } };
    const step = t[n++];
    if (step === 'drop') return { throws: 'its link dropped and came back', unanswered: { dropped: true, unsure: false } };
    if (step === 'asleep') return { throws: 'its link dropped and stayed down', unanswered: { dropped: true, unsure: true }, after: { online: false } };
    if (step === 'silent') return { throws: 'm5 did not answer the update over its link in 12 minute(s)', unanswered: { dropped: false, unsure: false } };
    if (step === 'running') return { throws: 'm5 refused it: an update job of this machine is still running (job 983489a2, update, 1 min since it was made)' };
    return { after: { online: true, daemon: NEW.slice(0, 7) } };
  };
};
/** Until the ticks a hello started are over. */
const settled = async (r: MachineRollout) => {
  const t = r as unknown as { busy: boolean; again: boolean };
  do await new Promise((next) => setImmediate(next));
  while (t.busy || t.again);
};
const sends = (w: ReturnType<typeof world>) => w.linkCalls.filter((c) => c.form === 'update').length;

test('w11776: an update whose link was lost is sent again the moment the daemon says hello, with no tick waited for', async () => {
  const w = world([mac('m5', { linkRun: tries('asleep'), run: () => assert.fail('no ssh') }), mac('biscuit')], { requester: LOTH });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.equal(r.state.machines.m5.status, 'pending');
  assert.equal(r.state.machines.biscuit.status, 'ok', 'the others carry on');
  assert.match(r.due('m5') ?? '', /^update to c5a93e060 still due: offline before the update reached it .*updated when it next comes online\.$/);
  w.advance(3_600_000);
  await r.tick();
  assert.equal(sends(w), 1, 'nothing is sent to an offline machine');
  w.find('m5').online = true;
  r.linked('m5');
  await settled(r);
  assert.equal(sends(w), 2);
  assert.equal(r.state.machines.m5.status, 'ok');
  assert.equal(r.state.machines.m5.linkLost, undefined);
  assert.equal(r.due('m5'), undefined);
  assert.match(w.told.at(-1)!.text, /- m5: updated\./);
});

test('w11776: a link that dropped and is back while the rollout still ran is used at once after it', async () => {
  const w = world([mac('m5', { linkRun: tries('drop') })], { tools: false });
  const r = w.make();
  const send = w.host.linkUpdate!;
  w.host.linkUpdate = async (...a) => (r.linked('m5'), send(...a));
  w.verify();
  await r.tick();
  await settled(r);
  assert.equal(sends(w), 2);
  assert.equal(r.state.machines.m5.status, 'ok');
});

test('w11776: a daemon that stays online and never answers is sent a bounded number of tries, then failed; the canary holds the others and then halts them', async () => {
  const w = world([mac('m5', { linkRun: tries(...Array(20).fill('silent')) }), mac('biscuit')], { canary: 'm5', tools: false });
  const r = w.make();
  w.verify();
  await r.tick();
  assert.match(r.due('m5') ?? '', /sent again by itself from 18:05Z \(resend 1 of 3 to a silent daemon\)/);
  assert.deepEqual(Object.keys(r.state.machines), ['m5'], 'the others wait for the canary');
  await r.tick();
  assert.equal(sends(w), 1, 'not before its wait is over');
  for (let i = 0; i < 300; i++) {
    w.advance(60_000);
    await r.tick();
  }
  assert.equal(sends(w), 1 + ROLLOUT_LIMITS.linkSilentResends);
  assert.equal(r.state.machines.m5.status, 'failed');
  assert.match(r.state.machines.m5.note!, /silent through 4 sends, so it waits for the next deploy/);
  assert.equal(r.due('m5'), undefined);
  assert.equal(r.state.halted?.by, 'm5');
  assert.equal(r.state.machines.biscuit.status, 'skipped');
  assert.equal(w.calls.length, 0, 'nothing over ssh');
});

test('w11776: a laptop that sleeps through many tries keeps being tried at each return, over a portal restart too; later ones are spaced', async () => {
  const w = world([mac('m5', { linkRun: tries(...Array(8).fill('asleep')), run: () => assert.fail('no ssh') })], { tools: false });
  let r = w.make();
  w.verify();
  await r.tick();
  for (let n = 2; n <= 9; n++) {
    w.advance(30 * 60_000);
    await r.tick();
    if (n === 5) {
      r.close();
      r = w.make();
      assert.equal(r.state.machines.m5.linkLost?.drops, 4, 'kept over a restart');
    }
    w.find('m5').online = true;
    r.linked('m5');
    await settled(r);
    assert.equal(sends(w), n, `sent at return ${n - 1}`);
  }
  assert.equal(r.state.machines.m5.status, 'ok');

  // A daemon the send itself brings down is back each time within seconds: from the fourth resend on, one per linkResendMs.
  const loop = world([mac('m5', { linkRun: tries(...Array(50).fill('drop')) })], { tools: false });
  const l = loop.make();
  loop.verify();
  await l.tick();
  for (let i = 0; i < 60; i++) {
    loop.advance(30_000);
    l.linked('m5');
    await settled(l);
  }
  assert.ok(sends(loop) <= 7, `${sends(loop)} sends in 30 min`);
  assert.equal(l.state.machines.m5.status, 'pending');
});

test('w11776: an update job still running from the first try is not doubled: the resend is refused and waits, and the machine it updated gets its Claude check', async () => {
  let checks = 0;
  const w = world([mac('m5', { linkRun: tries('asleep', 'running', 'running'), smoke: () => (checks++, { ok: true, durationMs: 1 }) })], { tools: false });
  const r = w.make();
  w.verify();
  await r.tick();
  // Asleep for longer than a running job is waited for: that time does not count.
  w.find('m5').online = true;
  await r.tick();
  assert.match(r.state.machines.m5.note!, /waiting for its running update job to finish/);
  w.find('m5').online = false;
  w.advance(ROLLOUT_LIMITS.inFlightWaitMs * 2);
  await r.tick();
  w.find('m5').online = true;
  await r.tick();
  assert.equal(r.state.machines.m5.status, 'pending', 'not failed for the time it slept');
  assert.equal(sends(w), 3);
  await r.tick();
  assert.equal(sends(w), 3, 'the wait between two looks holds');
  // The first try's job ends: its daemon says hello on the new commit.
  w.find('m5').daemon = NEW.slice(0, 7);
  await r.tick();
  assert.equal(sends(w), 3, 'nothing more is sent');
  assert.equal(r.state.machines.m5.status, 'ok');
  assert.equal(checks, 1);
});

test('w11776: a newer deploy in between: the old commit is not sent any more, and the new rollout sends its own', async () => {
  const NEWER = 'd'.repeat(40);
  let head = NEW;
  const m5 = mac('m5', { linkRun: tries('asleep') });
  const w = world([m5], { tools: false, portal: () => head });
  const r = w.make();
  w.verify();
  await r.tick();
  head = NEWER;
  m5.online = true;
  r.linked('m5');
  await settled(r);
  assert.equal(sends(w), 1, 'the portal runs newer code, not verified yet');
  assert.match(r.due('m5') ?? '', /already runs a newer deploy, which is not verified yet/);
  w.verify(NEWER);
  await r.tick();
  assert.deepEqual(w.linkCalls.map((c) => c.commit), [NEW, NEWER]);
});
