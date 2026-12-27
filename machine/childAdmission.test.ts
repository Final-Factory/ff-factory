// w8913 S3 (docs/multi-project.md §5, review F13): the machine's admission in the parent daemon. Every agent start on a machine
// that runs child daemons, the parent's and each child's, is decided against the machine's total, each project's cap and
// reserve, and the machine's holds (its pause, an exclusive bench ticket). A refusal goes back to the portal's queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADMISSION, ADMISSION_TAG, Admission, askAdmission, newChildToken, readChannel, reportToParent, sameToken, startAdmissionServer, type MachineHolds } from './childAdmission.ts';
import { AGENT_CAP_REFUSAL } from '../server/machines.ts';
import { tmpDir } from '../server/testTmp.ts';

const T0 = 1_800_000_000_000;
const free = (total: number, parentUsed = 0): MachineHolds => ({ total, parentUsed });

test('admission: a project at its cap, the machine at its total, a paused machine and an exclusive bench ticket refuse; every refusal goes back to the queue', () => {
  const a = new Admission();
  a.set('wingman', { cap: 2, reserve: 1 });
  assert.equal(a.admit('wingman', 's1', free(6), T0), undefined);
  assert.equal(a.admit('wingman', 's2', free(6), T0), undefined);
  const capped = a.admit('wingman', 's3', free(6), T0);
  assert.match(capped ?? '', /already 2 agents mid-turn for project wingman on this machine \(its cap 2\)/);
  // The same start asked again (an answer lost) keeps the slot it has, and takes no second one.
  assert.equal(a.admit('wingman', 's1', free(6), T0), undefined);
  assert.equal(a.used('wingman', T0), 2);

  const b = new Admission();
  b.set('gizmo', { cap: 4, reserve: 0 });
  // The parent's own 3 agents and the machine's total of 4: one slot is left.
  assert.equal(b.admit('gizmo', 'g1', free(4, 3), T0), undefined);
  assert.match(b.admit('gizmo', 'g2', free(4, 3), T0) ?? '', /already 4 agents mid-turn on this machine, every project's together \(its total 4\)/);

  const c = new Admission();
  c.set('gizmo', { cap: 4, reserve: 4 });
  const paused = c.admit('gizmo', 'g1', { ...free(8), paused: 'the person paused it' }, T0);
  assert.match(paused ?? '', /this machine is paused: the person paused it/);
  const bench = c.admit('gizmo', 'g1', { ...free(8), bench: 'timed run, a1b2c3d4' }, T0);
  assert.match(bench ?? '', /exclusive bench ticket \(timed run, a1b2c3d4\)/);
  const held = c.admit('gizmo', 'g1', { ...free(8), agentsHold: 'drained: a person: "agents only"' }, T0); // w11545
  assert.match(held ?? '', /held for agents: drained: a person/);
  const low = c.admit('gizmo', 'g1', { ...free(8), guard: 'disk space low: 5 GB free' }, T0);
  assert.match(low ?? '', /starts no agent now: disk space low/);
  assert.equal(c.used('gizmo', T0), 0, 'a refused start holds no slot');
  assert.match(c.admit('nope', 'x', free(8), T0) ?? '', /not assigned to project nope/);

  for (const why of [capped, paused, bench, held, low]) {
    assert.ok(why?.endsWith(ADMISSION_TAG), String(why));
    assert.match(why!, AGENT_CAP_REFUSAL, 'the portal requeues it (server/machines.ts), never fails the request');
  }
});

test('admission: an admitted start holds its slot until its child counts it or the hold lapses; a report replaces the census', () => {
  const a = new Admission();
  a.set('wingman', { cap: 3, reserve: 0 });
  assert.equal(a.admit('wingman', 's1', free(6), T0), undefined);
  assert.equal(a.used('wingman', T0), 1);
  a.report('wingman', ['s1', 's9']);
  assert.equal(a.used('wingman', T0), 2, 'counted now, with one the child had already');
  assert.equal(a.admit('wingman', 's2', free(6), T0), undefined);
  a.report('wingman', []);
  assert.equal(a.childrenUsed(T0), 1, 'a report without s2: it is still held, admitted and not yet counted');
  assert.equal(a.used('wingman', T0 + ADMISSION.PENDING_MS + 1), 0, 'a start its child never counted lets its slot go');
  a.drop('wingman');
  assert.equal(a.childrenUsed(T0), 0);
  assert.deepEqual(a.ids(), []);
});

test("admission: a reserve keeps the last free slots for a project with work waiting under it, from another project and from the parent's own starts", () => {
  const a = new Admission();
  a.set('wingman', { cap: 3, reserve: 1 });
  a.set('gizmo', { cap: 2, reserve: 2 });
  // gizmo's start is refused while the machine is paused: it has work waiting.
  assert.ok(a.admit('gizmo', 'g1', { ...free(4), paused: 'night' }, T0));
  // wingman under its reserve takes a free slot; at it (one running), the machine's 4 - 1 (parent) - 1 = 2 free are both owed to gizmo.
  assert.equal(a.admit('wingman', 'w1', free(4, 1), T0), undefined, 'under its reserve it takes a free slot');
  assert.match(a.admit('wingman', 'w2', free(4, 1), T0) ?? '', /free slot\(s\) are held for other projects under their reserve/);
  assert.match(a.parentRefusal(1, 4, T0) ?? '', /held for other projects under their reserve/, "the parent's own start leaves them too");
  assert.equal(a.admit('gizmo', 'g1', free(4, 1), T0), undefined);
  assert.equal(a.admit('gizmo', 'g2', free(4, 1), T0), undefined);
  assert.match(a.parentRefusal(1, 4, T0) ?? '', /already 4 agents mid-turn on this machine, every project's together \(its total 4\)/);
  // Its work no longer waiting (no refusal for WAITING_MS), a reserve holds nothing back.
  const later = T0 + ADMISSION.WAITING_MS + 1;
  a.report('gizmo', []);
  a.report('wingman', []);
  assert.equal(a.parentRefusal(1, 4, later + ADMISSION.PENDING_MS), undefined);
  assert.equal(new Admission().parentRefusal(99, 1, T0), undefined, 'no children: the parent decides as before');
});

test('admission over loopback: three children asking at once never pass the machine total; a paused parent refuses; a bad token gets 401; no parent fails closed', async (t) => {
  const dir = tmpDir('w8913-admit-', t);
  const admission = new Admission();
  const tokens = new Map<string, string>();
  for (const p of ['alpha', 'bravo', 'charlie']) {
    admission.set(p, { cap: 3, reserve: 0 });
    tokens.set(newChildToken(), p);
  }
  const holds: MachineHolds = { total: 5, parentUsed: 1 };
  const logs: string[] = [];
  const reports: string[] = [];
  const server = await startAdmissionServer({
    admission,
    projectOf: (tok) => [...tokens].find(([k]) => sameToken(k, tok))?.[1],
    holds: () => holds,
    reported: (p, r) => reports.push(`${p} ${r.linked ? 'linked' : 'census'} ${r.version ?? ''}`.trim()),
    log: (l) => logs.push(l),
  });
  t.after(() => server.close());
  const files = new Map<string, string>();
  for (const [tok, p] of tokens) {
    const f = path.join(dir, `${p}.json`);
    fs.writeFileSync(f, JSON.stringify({ url: server.url, token: tok }));
    files.set(p, f);
  }
  assert.deepEqual(readChannel(files.get('alpha')!), { url: server.url, token: [...tokens].find(([, p]) => p === 'alpha')![0] });

  // Three children, three starts each, all at once: the machine's total of 5 with 1 of the parent's leaves 4.
  const asks = [...files].flatMap(([p, f]) => [1, 2, 3].map((n) => askAdmission(f, `${p}-${n}`, []).then((why) => ({ p, why }))));
  const answers = await Promise.all(asks);
  const admitted = answers.filter((x) => x.why === undefined);
  assert.equal(admitted.length, 4, answers.map((x) => `${x.p}: ${x.why ?? 'ok'}`).join('\n'));
  assert.equal(admission.childrenUsed(Date.now()) + holds.parentUsed, 5, 'exactly the total, never more');
  for (const x of answers.filter((y) => y.why)) assert.match(x.why!, AGENT_CAP_REFUSAL);

  // The parent paused: every child's start is refused, and goes back to its queue.
  for (const p of ['alpha', 'bravo', 'charlie']) {
    admission.drop(p);
    admission.set(p, { cap: 3, reserve: 0 });
  }
  holds.parentUsed = 0;
  holds.paused = 'Ben paused it from the tray';
  const why = await askAdmission(files.get('alpha')!, 'alpha-9', []);
  assert.match(why ?? '', /this machine is paused: Ben paused it from the tray/);
  assert.match(why!, AGENT_CAP_REFUSAL);
  delete holds.paused;
  assert.equal(await askAdmission(files.get('alpha')!, 'alpha-9', []), undefined, 'running again: admitted');

  // A child's report: its census, and that it is linked on a version.
  assert.equal(await reportToParent(files.get('bravo')!, { counted: ['b-1'], linked: true, version: 'abc123' }), true);
  assert.deepEqual(reports, ['bravo linked abc123']);
  assert.equal(admission.used('bravo', Date.now()), 1);

  // Not a child's token: 401, and nothing is decided. Not a call it knows: 404.
  const bad = await fetch(`${server.url}/admit`, { method: 'POST', headers: { authorization: `Bearer ${newChildToken()}` }, body: JSON.stringify({ sessionId: 'x', counted: [] }) });
  assert.equal(bad.status, 401);
  const none = await fetch(`${server.url}/admit`, { method: 'POST', body: '{}' });
  assert.equal(none.status, 401);
  const tok = [...tokens].find(([, p]) => p === 'charlie')![0];
  assert.equal((await fetch(`${server.url}/other`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: '{}' })).status, 404);
  assert.equal((await fetch(`${server.url}/admit`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: 'not json' })).status, 400);
  assert.ok(!logs.some((l) => l.includes(tok)), 'no token is logged');

  // No parent answering (gone, or no channel file): the start is refused, never started unasked.
  await server.close();
  assert.match((await askAdmission(files.get('alpha')!, 'alpha-10', [], 2_000)) ?? '', /did not answer its admission.*\(the machine's admission\)$/);
  assert.match((await askAdmission(path.join(dir, 'missing.json'), 'x', [], 2_000)) ?? '', /no admission channel/);
  assert.equal(await reportToParent(path.join(dir, 'missing.json'), { counted: [] }), false);
});

test('admission: the server listens on loopback only', async (t) => {
  const s = await startAdmissionServer({ admission: new Admission(), projectOf: () => undefined, holds: () => free(1), log: () => undefined });
  t.after(() => s.close());
  assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+$/);
});
