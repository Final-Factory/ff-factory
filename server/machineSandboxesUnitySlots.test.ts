import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { UnitySlots } from '../machine/unitySlots.ts';
import type { BenchTicket } from '../machine/benchQueue.ts';
import { run } from './proc.ts';
import { tmpDir } from './testTmp.ts';
import { until, repos, pool, ready, fakeTicket } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: editor starts taking Unity slots, at the same moment (w4775) and queued (w1962).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesLife.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

test('machine sandboxes: an editor start takes a Unity slot: batch builds started outside the gate count, a restart keeps its slot (w469)', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const dir = tmpDir('ff-msb-slots-', t);
  const HUB = 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor\\Unity.exe';
  const build = (pid: number, project: string) => ({ pid, ppid: 77, name: 'Unity.exe', cmd: `"${HUB}" -batchmode -quit -projectPath ${project} -executeMethod BuildScript.Build` });
  let procs = [build(501, 'D:\\work\\ffsb\\pr-fix'), build(502, 'D:\\work\\ffsb\\ui-fix')];
  let slots: UnitySlots | undefined;
  const { p } = pool(r, { settings: { maxUnity: 2 }, slots: () => slots! });
  slots = new UnitySlots({ dir, platform: 'win32', procs: async () => procs, alive: () => true, now: () => Date.now(), limit: () => 2, places: () => p.list().map((s) => ({ holder: `sandbox:${s.id}`, path: s.path, editorUp: p.editorUp(s.id) })), ramPct: () => undefined });
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await ready(p, 'b');
  // Two command-line builds hold both slots (LothDesktop on 2026-10-05: its limit counted only the interactive editor).
  await assert.rejects(p.unity('a', 'start'), /^Error: not started: needs 1, 0 free \(2 of 2 in use\); held by batch pid 501 outside the gate, batch pid 502 outside the gate; editors 2 of 2: 0 interactive, 2 batch\. Try again once one ends/);
  procs = [build(501, 'D:\\work\\ffsb\\pr-fix')];
  assert.match(await p.unity('a', 'start'), /Started \(fake\)/);
  await assert.rejects(p.unity('b', 'start'), /not started: needs 1, 0 free \(2 of 2 in use\)/, "a's editor holds its slot while it starts");
  // The second build comes back meanwhile: a restart of a's editor is not queued behind it.
  procs = [build(501, 'D:\\work\\ffsb\\pr-fix'), build(502, 'D:\\work\\ffsb\\ui-fix')];
  assert.match(await p.unity('a', 'restart'), /Stopped \(fake\)\. Started \(fake\)/);
  assert.match(await p.unity('a', 'status'), /\nUnity on this machine: editors 3 of 2: 0 interactive, 2 batch, 1 editor start queued or booting; OVER LIMIT: nothing more starts until it drops/);
});

test('w4775: editor starts at the same moment take the free Unity slots one at a time: with one free, one starts and the rest are refused (lothdesktop, 2026-11-19 11:50Z: three starts with two free, "Unity editors 4 of 3")', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const dir = tmpDir('ff-msb-slots-', t);
  const HUB = 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor\\Unity.exe';
  const procs = [{ pid: 501, ppid: 77, name: 'Unity.exe', cmd: `"${HUB}" -batchmode -quit -projectPath D:\\work\\ffsb\\pr-fix -executeMethod BuildScript.Build` }];
  let slots: UnitySlots | undefined;
  const { p } = pool(r, { settings: { maxUnity: 2, maxSandboxes: 3 }, slots: () => slots! });
  slots = new UnitySlots({ dir, platform: 'win32', procs: async () => procs, alive: () => true, now: () => Date.now(), limit: () => 2, places: () => p.list().map((s) => ({ holder: `sandbox:${s.id}`, path: s.path, editorUp: p.editorUp(s.id) })), ramPct: () => undefined });
  for (const id of ['a', 'b', 'c']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  for (const id of ['a', 'b', 'c']) await ready(p, id);
  const out = await Promise.allSettled(['a', 'b', 'c'].map((id) => p.unity(id, 'start')));
  assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1, JSON.stringify(out.map((x) => (x.status === 'fulfilled' ? x.value : String(x.reason)))));
  for (const x of out.filter((y) => y.status === 'rejected')) assert.match(String((x as PromiseRejectedResult).reason), /not started: needs 1, 0 free \(2 of 2 in use\)/);
  assert.equal(['a', 'b', 'c'].filter((id) => p.editorUp(id)).length, 1, 'only the one that started holds a slot');
  // A refused start leaves no slot behind: the next one, after the build ends, starts.
  procs.length = 0;
  const next = ['a', 'b', 'c'].find((id) => !p.editorUp(id))!;
  assert.match(await p.unity(next, 'start'), /Started \(fake\)/);
});

test('w1962: queued editor starts that fill the Unity slots each start at their turn, never refused for the slot they hold (LothDesktop, 2026-10-23: "needs 1, 0 free (3 of 3 in use) ... 3 granted not started yet")', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const dir = tmpDir('ff-msb-slots-', t);
  const tickets: ReturnType<typeof fakeTicket>[] = [];
  let slots: UnitySlots | undefined;
  const { p, events, running } = pool(r, { settings: { maxUnity: 2, maxSandboxes: 3 }, slots: () => slots!, bootTicket: () => {
    const k = fakeTicket();
    tickets.push(k);
    return { ticket: k as unknown as BenchTicket };
  } });
  t.after(() => tickets.forEach((k) => k.release()));
  slots = new UnitySlots({ dir, platform: 'win32', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => 2, places: () => p.list().map((s) => ({ holder: `sandbox:${s.id}`, path: s.path, editorUp: p.editorUp(s.id) })), ramPct: () => undefined });
  for (const id of ['a', 'b', 'c']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  for (const id of ['a', 'b', 'c']) await ready(p, id);
  // A timed run holds the bench lock: both starts queue, each holding the slot it took first (w1615's order).
  assert.match(await p.unity('a', 'start'), /^Queued/);
  assert.match(await p.unity('b', 'start'), /^Queued/);
  await assert.rejects(p.unity('c', 'start'), /not started: needs 1, 0 free \(2 of 2 in use\); held by sandbox:a \(no request, low\), sandbox:b \(no request, low\); editors 2 of 2: 0 interactive, 0 batch, 2 editor starts queued or booting\./, 'the slots read as queued starts, not grants');
  // The timed run ends: the shared turn grants both tickets, and both editors start.
  tickets[0].kind = 'granted';
  tickets[1].kind = 'granted';
  await until('both started at their turn', () => ['a', 'b'].every((id) => events.some((e) => new RegExp(`sandbox ${id}: its queued editor start ran at its turn`).test(e.text))));
  assert.equal(running.size, 2);
  assert.ok(!events.some((e) => /was not made at its turn/.test(e.text)), events.map((e) => e.text).join('\n'));
  assert.deepEqual(tickets.slice(0, 2).map((k) => k.released), [0, 0]);
});
