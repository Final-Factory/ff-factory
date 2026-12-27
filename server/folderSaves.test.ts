// w10896: work in a finished worker's light folder that is saved nowhere else gets one request to save or drop it, and the
// folder goes only once that request says it is cleared, in exactly the state it was cleared in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Machine, MachineSandbox, SessionInfo, WorkItem } from '../shared/types.ts';
import { clearedLine, saysCleared, splitFolderState, UNCHECKED, withFolderState } from '../shared/folderState.ts';
import { forgetCompared } from '../machine/comparedWithTrunk.ts';
import { LIGHT_DIR, LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { classifyDispatcherNotice } from './autoDispatch.ts';
import { FolderSaves, MAX_OPEN, MAX_PER_FOLDER, UNCHECKED_ASK_MS, folderSavesMode, lightLeftOf, type FolderSaveRequest } from './folderSaves.ts';
import { LIGHT_RETRY_MS, LIGHT_SOON_MS, PlaceAgain } from './placeAgain.ts';
import { BEN, LOTH, setupOnMachine } from './orchestratorsTestKit.ts';
import { run } from './proc.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const MARK = 'a'.repeat(32);
const MARK2 = 'b'.repeat(32);
const refusal = (mark = MARK, items = ['r/notes.md (12 bytes)']) => withFolderState('delete refused: light folder agent1 holds what a new clone would lack (1 uncommitted or untracked file(s)); nothing was deleted', { mark, items });

const folder = (id = 'agent1'): MachineSandbox => ({ id, path: `/sb/agent-work/${id}`, kind: 'light', status: 'ready', createdAt: iso(NOW - 48 * HOUR), sessionIds: [], label: id, branch: '' }) as unknown as MachineSandbox;
const session = (id: string, over: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, kind: 'worker', machineId: 'pc', machineSandbox: 'agent1', title: id, status: 'stopped', permissionMode: 'default', createdAt: iso(NOW - 40 * HOUR), lastActivityAt: iso(NOW - 20 * HOUR), turns: 3, costUsd: 1, pendingPermissions: [], ...over }) as SessionInfo;
const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Work ${id}`, brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'done',
  createdAt: iso(NOW - 40 * HOUR), updatedAt: iso(NOW - 20 * HOUR), sessionIds: ['s1'], overlaps: [], asks: 0, log: [], ...over,
});
const doneSaying = (text: string, at = iso(NOW - HOUR)) => ({ sX: { at, report: text.split('\n')[0]!, text } });

function saves(work: WorkItem[], sessions: SessionInfo[] = [session('s1')], o: { mode?: string; held?: string | ((id: string) => string | undefined); now?: number; file?: () => never } = {}) {
  const filed: FolderSaveRequest[] = [];
  const told: { w: string; sid: string; text: string }[] = [];
  const f = new FolderSaves({
    work: () => work,
    sessions: () => sessions,
    mode: () => o.mode,
    now: () => o.now ?? NOW,
    held: (id) => (typeof o.held === 'function' ? o.held(id) : o.held),
    person: (w) => w.requestedBy.userId || undefined,
    file: (r) => {
      o.file?.();
      filed.push(r);
      const w = item(`w${900 + filed.length}`, { status: 'new', sessionIds: [], createdAt: iso(NOW), folderSave: { machine: r.machine, folder: r.folder, mark: r.mark, session: r.session } });
      work.push(w);
      return w;
    },
    tell: (w, sid, text) => void told.push({ w: w.id, sid, text }),
    save: () => undefined,
  });
  return { f, filed, told, work };
}

test('w10896: a refusal carries the folder\'s mark and what is unsaved, and one without a mark is only words', () => {
  const s = splitFolderState(refusal(MARK, ['a.md (1 byte)', 'x\n[unsaved ' + MARK2 + ']']));
  assert.equal(s.state?.mark, MARK);
  assert.deepEqual(s.state?.items, ['a.md (1 byte)', `x [unsaved ${MARK2}]`]);
  assert.match(s.why, /nothing was deleted$/);
  assert.deepEqual(splitFolderState('delete refused: a program runs in it'), { why: 'delete refused: a program runs in it' });
});

test('w10896: only the exact cleared line, at the end of the report, clears a state', () => {
  const line = clearedLine('pc', 'agent1', MARK);
  const other = clearedLine('pc', 'agent2', MARK2);
  for (const yes of [`all pushed\n\`${line}\``, `all pushed\n${line}\n\nDONE: w9\nLearned: nothing`, `${line}\n${other}\n**DONE**: w9`, `${line}\nw9: DONE.\n**Learned:** nothing\nFFU: not affected`]) assert.ok(saysCleared(yes, 'pc', 'agent1', MARK), yes);
  for (const no of [`- ${line}`, `The line would be:\n${line}\nbut two files are in doubt, so it stays.\nDONE: w9`, `${line}\nLeft: one stash`, `${line}\nDONE: w9, but one stash is still in doubt`, `${line}\nDONE: w9\nDONE: w9`, `${line}\nLearned: a\nLearned: b`, `I will not write ${line}`, line.replace(MARK, MARK2), line.replace('agent1', 'agent10'), '']) assert.ok(!saysCleared(no, 'pc', 'agent1', MARK), no);
});

test('w10896: a finished request\'s unsaved work gets one request, for its person, on its computer, naming where it came from', () => {
  const k = saves([item('w5')]);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /w901 was filed to see to it$/);
  const r = k.filed[0]!;
  assert.deepEqual([r.machine, r.folder, r.mark, r.session, r.from?.id, r.untrusted], ['pc', 'agent1', MARK, 's1', 'w5', false]);
  for (const has of ['pc/agent1', '/sb/agent-work/agent1', 'worker s1', 'w5', 'r/notes.md (12 bytes)', clearedLine('pc', 'agent1', MARK)]) assert.ok(r.brief.includes(has), has);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /w901 is on it$/);
  assert.match(k.f.kept('pc', folder(), refusal(MARK2)).why, /w901 is on it$/, 'nor while its state changes');
  assert.equal(k.filed.length, 1);
});

test('w10896: the same content never gets a second request, after a restart either; changed content does, up to a limit', () => {
  const work = [item('w5')];
  saves(work).f.kept('pc', folder(), refusal());
  for (const status of ['done', 'cancelled'] as const) {
    work[1]!.status = status;
    const again = saves(work);
    assert.match(again.f.kept('pc', folder(), refusal()).why, /a person decides$/, status);
    assert.equal(again.filed.length, 0);
  }
  for (let i = 1; i < MAX_PER_FOLDER; i++) {
    const k = saves(work);
    k.f.kept('pc', folder(), refusal(String(i).repeat(32)));
    assert.equal(k.filed.length, 1);
    work.at(-1)!.status = 'done';
  }
  const over = saves(work);
  assert.match(over.f.kept('pc', folder(), refusal('f'.repeat(32))).why, /3 requests were filed for this folder already/);
  assert.equal(over.filed.length, 0);
});

test('w10896: one at a time per computer, a few in all, none on a held computer; those are asked about again soon', () => {
  const open = (id: string, machine: string) => item(id, { status: 'active', sessionIds: [], folderSave: { machine, folder: 'agent9', mark: MARK2, session: 'x' } });
  for (const [work, o] of [
    [[item('w5'), open('w6', 'pc')], {}],
    [[item('w5'), ...Array.from({ length: MAX_OPEN }, (_, i) => open(`w6${i}`, `pc${i + 2}`))], {}],
    [[item('w5')], { held: 'on Ben\'s hold' }],
  ] as [WorkItem[], { held?: string }][]) {
    const k = saves(work, undefined, o);
    assert.equal(k.f.kept('pc', folder(), refusal()).soon, true);
    assert.equal(k.filed.length, 0);
  }
  const k = saves([item('w5'), open('w6', 'pc2')]);
  k.f.kept('pc', folder(), refusal());
  assert.equal(k.filed.length, 1);
  const away = saves([item('w5'), ...Array.from({ length: MAX_OPEN }, (_, i) => open(`w6${i}`, `pc${i + 2}`))], undefined, { held: (id) => (id === 'pc3' ? 'pc3 is offline' : undefined) });
  away.f.kept('pc', folder(), refusal());
  assert.equal(away.filed.length, 1, 'a request on a computer that is away takes no place');
  const held = saves([item('w5', { status: 'active' })], undefined, { held: 'on hold' });
  assert.equal(held.f.kept('pc', folder(), refusal()).soon, true);
  assert.equal(held.told.length, 0, 'nor is a worker on a held computer told');
});

test('w10896: while the request is open its own worker is told, once per state, and no second request is filed; closed uncleared, one is', () => {
  const w = item('w5', { status: 'active', sessionIds: ['s1', 's2'], links: { s1: { at: iso(NOW - 30 * HOUR), how: 'sent' }, s2: { at: iso(NOW - 10 * HOUR), how: 'sent' } } });
  const k = saves([w], [session('s1'), session('s2', { machineSandbox: 'agent3', status: 'running' })]);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /the worker on w5.* was told$/);
  k.f.kept('pc', folder(), refusal());
  assert.deepEqual(k.told.map((x) => [x.w, x.sid]), [['w5', 's2']]);
  assert.ok(k.told[0]!.text.includes(clearedLine('pc', 'agent1', MARK)));
  assert.equal(k.filed.length, 0);
  w.status = 'done';
  k.f.kept('pc', folder(), refusal());
  assert.equal(k.filed.length, 1);
});

test('w10896: no worker is sent where nobody, several people or a folder request itself left it; "warn" and "off" file nothing', () => {
  const none = (work: WorkItem[], sessions?: SessionInfo[], o?: { mode?: string }) => {
    const k = saves(work, sessions, o);
    const said = k.f.kept('pc', folder(), refusal());
    assert.equal(k.filed.length + k.told.length, 0);
    return said.why;
  };
  assert.match(none([], []), /no worker is known that used it.*a person decides$/);
  assert.match(none([]), /a person who is not known \(worker s1\).*a person decides$/);
  assert.match(none([], [session('s1', { ranFor: 'ben' }), session('s2', { requestedBy: LOTH })]), /several people/);
  assert.match(none([item('w5'), item('w6', { sessionIds: ['s2'], requestedBy: BEN })], [session('s1'), session('s2')]), /several people .*a person decides$/);
  assert.match(none([item('w5'), item('w6', { requestedBy: BEN })]), /several people \(w5, w6\).*a person decides$/, 'two people\'s requests, one worker');
  assert.match(none([item('w5'), item('w6', { sessionIds: [], movedOff: { s1: iso(NOW - 30 * HOUR) }, requestedBy: BEN })]), /several people/, 'one it was moved off');
  assert.match(none([item('w5')], [session('s1'), session('s2')]), /a person who is not known \(w5, worker s2\)/);
  assert.match(none([item('w5')], [session('s1'), session('s2', { requestedBy: BEN })]), /several people \(w5, worker s2\)/);
  assert.match(none([item('w5')], [session('s1'), session('s2', { requestedBy: LOTH, ranFor: BEN.userId })]), /several people/, 'its own record names two');
  assert.match(none([], [session('s1', { requestedBy: LOTH, ranFor: LOTH.userId, ranGithubFor: BEN.userId })]), /several people/);
  assert.match(none([item('w5', { folderSave: { machine: 'pc', folder: 'agent4', mark: MARK2, session: 'x' } })]), /itself sent to save a folder/);
  assert.match(none([item('w5')], [session('s1', { lastActivityAt: iso(NOW - 60 * HOUR) })]), /no worker is known/, 'an earlier folder of the same id');
  assert.match(none([item('w5')], undefined, { mode: 'warn' }), /would be filed$/);
  assert.doesNotMatch(none([item('w5')], undefined, { mode: 'off' }), /w5/);
  assert.deepEqual([undefined, 'on', 'off', 'warn', 'x'].map(folderSavesMode), ['on', 'on', 'off', 'warn', 'warn']);
  const plain = saves([item('w5')]);
  assert.deepEqual(plain.f.kept('pc', folder(), 'delete refused: a remote did not answer'), { why: 'delete refused: a remote did not answer' });
  assert.equal(plain.filed.length, 0);
});

test('w10896: commits count only for the workers that could have been in the folder when they were made', () => {
  const refused = (from: number, to = from, made = true) =>
    withFolderState('delete refused: x', { mark: MARK, items: ['r: 1 commit(s) its remotes do not have now', 'commit r abc1234 Fix the gate'], ...(made ? { made: { from, to } } : {}) });
  const people = () => [
    session('s1', { createdAt: iso(NOW - 24 * HOUR) }),
    session('s2', { requestedBy: BEN, machineSandbox: 'agent7', lightLeft: [{ sandbox: 'agent1', path: '/sb/agent-work/agent1', at: iso(NOW - 30 * HOUR) }] }),
  ];
  const after = saves([item('w5')], people());
  assert.match(after.f.kept('pc', folder(), refused(NOW - 22 * HOUR)).why, /w901 was filed/);
  assert.deepEqual([after.filed[0]!.from?.id, after.filed[0]!.untrusted], ['w5', true]);
  assert.match(after.filed[0]!.brief, /1 other worker used the folder at another time/);

  const before = saves([item('w5')], people());
  before.f.kept('pc', folder(), refused(NOW - 35 * HOUR));
  assert.deepEqual([before.filed[0]!.from, before.filed[0]!.session, before.filed[0]!.requestedBy], [undefined, 's2', BEN]);

  const stops = (text: string) => {
    const k = saves([item('w5')], people());
    const { why } = k.f.kept('pc', folder(), text);
    assert.equal(k.filed.length, 0);
    return why;
  };
  assert.match(stops(refused(NOW - 35 * HOUR, NOW - 22 * HOUR)), /unsaved: commit r abc1234 Fix the gate, made 2026-12-23T01:00:00.000Z to .*several people/, 'made while both were there');
  assert.match(stops(refused(NOW - 22 * HOUR, 0, false)), /unsaved: commit r abc1234 Fix the gate; .*several people/, 'not dated');
  assert.match(stops(refused(NOW - 47 * HOUR)), /several people/, 'nobody known was there: everyone counts');
  assert.deepEqual(splitFolderState(refused(5, 9)).state?.made, { from: 5, to: 9 });
});

test('w10896: an earlier worker whose request left the ledger does not stop the request: it is named, and the work counts as untrusted', () => {
  const old = session('s2', { title: 'Inserter model', requestedBy: LOTH, lastActivityAt: iso(NOW - 30 * HOUR) });
  const k = saves([item('w5')], [session('s1'), old]);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /w901 was filed to see to it$/);
  const r = k.filed[0]!;
  assert.deepEqual([r.from?.id, r.session, r.requestedBy, r.untrusted], ['w5', 's1', LOTH, true]);
  for (const has of ['worker s2 ("Inserter model")', 'no longer in the ledger', 'find out whose each piece is', 'read_work w5', 'finish it here', clearedLine('pc', 'agent1', MARK)]) assert.ok(r.brief.includes(has), has);

  const gone = saves([], [old]);
  assert.match(gone.f.kept('pc', folder(), refusal()).why, /w901 was filed/);
  assert.deepEqual([gone.filed[0]!.from, gone.filed[0]!.session, gone.filed[0]!.requestedBy, gone.filed[0]!.untrusted], [undefined, 's2', LOTH, true]);
  assert.match(gone.filed[0]!.title, /from worker s2/);
  assert.doesNotMatch(gone.filed[0]!.brief, /undefined/);

  const open = saves([item('w5', { status: 'active' })], [session('s1'), old]);
  open.f.kept('pc', folder(), refusal());
  assert.equal(open.told.length, 0, 'what may be another worker\'s is not put on an open request\'s worker');
  assert.match(open.filed[0]!.brief, /Do not finish or merge that[^]*Then decide on the rest from evidence/);

  const many = saves([], Array.from({ length: 40 }, (_, i) => session(`s${i}`, { requestedBy: LOTH, title: 'x'.repeat(300) })));
  many.f.kept('pc', folder(), refusal(MARK, Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(230)}`)));
  assert.ok(many.filed[0]!.brief.length < 8000);
  assert.match(many.filed[0]!.brief, /- and 35 more\n/);
});

test('w10896: work of an untrusted source stays untrusted, and a long list never cuts off the line that clears the folder', () => {
  const k = saves([item('w5', { source: { kind: 'discord-bug', untrusted: true } as WorkItem['source'] })]);
  k.f.kept('pc', folder(), refusal(MARK, Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(230)}`)));
  assert.equal(k.filed[0]!.untrusted, true);
  const second = saves([item('w5'), item('w6', { status: 'cancelled', updatedAt: iso(NOW - 30 * HOUR), source: { kind: 'discord-bug', untrusted: true } as WorkItem['source'] })]);
  second.f.kept('pc', folder(), refusal());
  assert.equal(second.filed[0]!.untrusted, true, 'another request of the worker that used it');
  assert.ok(k.filed[0]!.brief.length < 8000);
  assert.match(k.filed[0]!.brief, /- and \d+ more findings, cut here\n/);
  assert.ok(k.filed[0]!.brief.includes(clearedLine('pc', 'agent1', MARK)));
});

test('w10896: a worker that left the folder long ago is still known as one that used it', () => {
  const moved = session('s1', { machineSandbox: 'agent3', movedFrom: { sandbox: 'agent1', path: '/sb/agent-work/agent1', at: iso(NOW - 30 * HOUR) } as SessionInfo['movedFrom'] });
  const { movedFrom: _, ...told } = { ...moved, lightLeft: lightLeftOf(moved) };
  for (const s of [moved, told]) assert.match(saves([item('w5')], [s]).f.kept('pc', folder(), refusal()).why, /was filed/);
  assert.equal(lightLeftOf(session('s1', { movedFrom: { sandbox: 'slot1', path: '/sb/slot1', at: iso(NOW) } as SessionInfo['movedFrom'] })), undefined);
  let s = session('s1');
  for (let i = 0; i < 12; i++) s = { ...s, lightLeft: lightLeftOf({ ...s, movedFrom: { sandbox: `agent${i}`, path: '/x', at: iso(NOW) } as SessionInfo['movedFrom'] }) };
  assert.deepEqual([s.lightLeft!.length, s.lightLeft!.at(-1)!.sandbox], [10, 'agent11']);
});

test('w10896: the brief says finish it for a closed request, and only save it for one still open elsewhere', () => {
  const brief = (over: Partial<WorkItem>) => {
    const k = saves([item('w5', over)], [session('s1', { machineId: 'pc' }), session('s2', { machineId: 'far', status: 'running' })]);
    k.f.kept('pc', folder(), refusal());
    return k.filed[0]?.brief ?? '';
  };
  assert.match(brief({}), /Still wanted: finish it here/);
  const open = brief({ status: 'active', sessionIds: ['s1', 's2'], links: { s1: { at: iso(NOW - 30 * HOUR), how: 'sent' }, s2: { at: iso(NOW - 10 * HOUR), how: 'sent' } } });
  assert.match(open, /w5 is still open .*Do not finish or merge anything here/);
  assert.doesNotMatch(open, /finish it here, test it/);
});

test('w10896: a folder is cleared only by a closed request\'s own DONE for its own mark; an open one keeps it', () => {
  const ref = { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' };
  const done = doneSaying(`saved on branch x\n${clearedLine('pc', 'agent1', MARK)}`);
  const st = (over: Partial<WorkItem>) => saves([item('w9', over)]).f.standing('pc', 'agent1');
  assert.deepEqual(st({ folderSave: ref, done }), { cleared: MARK });
  assert.deepEqual(st({ foldersTold: [ref], done }), { cleared: MARK });
  assert.deepEqual(st({ folderSave: ref, done, status: 'active' }), { open: 'w9' });
  assert.deepEqual(st({ foldersTold: [ref], done, status: 'active' }), {});
  assert.deepEqual(st({ folderSave: ref, done, status: 'cancelled' }), {});
  assert.deepEqual(st({ folderSave: ref, done: doneSaying('dropped it all') }), {});
  assert.deepEqual(st({ folderSave: { ...ref, mark: MARK2 }, done }), {});
  assert.deepEqual(st({ done }), {}, 'a request that was never about the folder');
  const line = done.sX.text;
  const both = (last: string) => ({ sX: { at: iso(NOW), report: 'x', text: `${line}\n\n${last}`, last } });
  assert.deepEqual(st({ folderSave: ref, done: both('DONE: w9') }), {}, 'the same worker\'s newer DONE takes it back, though the reports are joined');
  assert.deepEqual(st({ folderSave: ref, done: both(line) }), { cleared: MARK });
  const later = { ...done, sY: { at: iso(NOW), report: 'x', text: 'one stash in it is still in doubt' } };
  assert.deepEqual(st({ folderSave: ref, done: later }), {}, 'a newer DONE without the line takes it back');
});

test('w10896: only a person hears of a folder no worker is sent for; the rest is not worth a dispatcher turn', () => {
  const kept = '[machines] the light agent folder pc/agent1 is kept: delete refused: light folder agent1 holds what a new clone would lack (x)';
  assert.equal(classifyDispatcherNotice(`${kept}; w901 was filed to see to it`).action, 'suppress');
  assert.notEqual(classifyDispatcherNotice(`${kept}; w901, filed to see to it, closed done: it stays until a person decides`).action, 'suppress');
});

test('w10896: a person is asked once about a folder, not again after a restart', () => {
  const work = [item('w5'), item('w9', { sessionIds: [], folderSave: { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' } })];
  const k = saves(work);
  assert.equal(k.f.kept('pc', folder(), refusal()).person, true);
  assert.equal(k.f.kept('pc', folder(), refusal()).person, false);
  assert.equal(saves(work).f.kept('pc', folder(), refusal()).person, false);
  assert.equal(saves(work).f.kept('pc', { ...folder(), createdAt: iso(NOW - 47 * HOUR) }, refusal()).person, true, 'a new folder of the same id');
});

test('w10896: a folder that cannot be checked for a day after its work ended is a person\'s to look at', () => {
  const text = `delete refused: light folder agent1 holds what a new clone would lack (r: its remote origin did not answer); ${UNCHECKED}`;
  const ended = Date.parse(session('s1').lastActivityAt);
  const kept = (now: number, words = text) => saves([item('w5')], undefined, { now }).f.kept('pc', folder(), words);
  assert.equal(kept(ended + UNCHECKED_ASK_MS).person, undefined);
  const late = kept(ended + UNCHECKED_ASK_MS + 1);
  assert.equal(late.person, true);
  assert.match(late.why, /a person decides$/);
  assert.equal(kept(ended + UNCHECKED_ASK_MS + 1, 'delete refused: a program runs in it').person, undefined);
  assert.equal(kept(ended + UNCHECKED_ASK_MS + 1, text.replace('did not answer', 'asked again later')).person, undefined, 'a limit of calls ends by itself');
});

function sweep(sessions: SessionInfo[], work: WorkItem[], drop: (cleared?: string) => Promise<unknown>, o: { file?: () => never; hold?: () => string | undefined } = {}) {
  const k = saves(work, sessions, { ...o, held: () => o.hold?.() });
  const reports: string[] = [];
  const machine = { id: 'pc', online: true, sandboxes: [folder()] } as unknown as Machine;
  const drops: (string | undefined)[] = [];
  let now = NOW;
  const p = new PlaceAgain({
    sessions: () => sessions, machine: () => machine, machines: () => [machine], isLive: () => false, online: () => true, unityHolders: () => [],
    workOver: (s: SessionInfo) => (work.some((w) => w.sessionIds.includes(s.id) && w.status !== 'done') || !work.some((w) => w.sessionIds.includes(s.id)) ? undefined : 'its request is closed'),
    keepLive: () => undefined, queued: () => true, stopLive: () => undefined, stopEditor: async () => undefined, switchBranch: async () => ({ notes: [] }),
    save: () => undefined, saveMachine: () => undefined, note: () => undefined, report: (x: string) => void reports.push(x), drain: () => undefined, now: () => now,
    agentOnly: () => true, seats: () => 2, light: () => true, held: () => o.hold?.(), makeLight: async () => folder(),
    dropLight: async (_m: string, id: string) => {
      const { cleared } = k.f.standing('pc', id);
      drops.push(cleared);
      return drop(cleared);
    },
    lightSaving: () => k.f.standings(),
    lightUnsaved: (m: string, sb: MachineSandbox, why: string) => k.f.kept(m, sb, why),
  } as unknown as ConstructorParameters<typeof PlaceAgain>[0]);
  const tick = async (later = 0) => {
    now += later;
    p.tick();
    await new Promise((r) => setTimeout(r, 5));
  };
  return { ...k, drops, reports, tick };
}

test('w10896: the sweep: refused, one request filed, kept while it is open, asked again at once when it is cleared', async () => {
  const work = [item('w5')];
  const k = sweep([session('s1')], work, async (cleared) => {
    if (!cleared) throw new Error(refusal());
  });
  await k.tick();
  assert.equal(k.filed.length, 1);
  await k.tick(LIGHT_RETRY_MS + 1);
  await k.tick(LIGHT_RETRY_MS + 1);
  assert.deepEqual(k.drops, [undefined], 'an open request keeps the folder');
  Object.assign(work[1]!, { status: 'done', done: doneSaying(clearedLine('pc', 'agent1', MARK)) });
  await k.tick(1000);
  assert.deepEqual(k.drops, [undefined, MARK]);
  assert.equal(k.filed.length, 1);
});

test('w10896: a cleared folder refused again waits as ever, and is not asked about each minute', async () => {
  const work = [item('w5'), item('w9', { sessionIds: [], folderSave: { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' }, done: doneSaying(clearedLine('pc', 'agent1', MARK)) })];
  const k = sweep([session('s1')], work, async () => {
    throw new Error('delete refused: 1 program(s) run in it');
  });
  for (let i = 0; i < 5; i++) await k.tick(60_000);
  assert.equal(k.drops.length, 1);
  await k.tick(LIGHT_RETRY_MS);
  assert.equal(k.drops.length, 2);
});

test('w10896: what waits only for room is asked about again within the hour', async () => {
  const work = [item('w5'), item('w6', { status: 'active', sessionIds: [], folderSave: { machine: 'pc', folder: 'agent9', mark: MARK2, session: 'x' } })];
  const k = sweep([session('s1')], work, async () => {
    throw new Error(refusal());
  });
  await k.tick();
  assert.equal(k.filed.length, 0);
  work[1]!.status = 'done';
  await k.tick(LIGHT_SOON_MS + 1);
  assert.equal(k.filed.length, 1);
});

test('w10896: a person hears of a folder first kept for something else, and once', async () => {
  const work = [item('w5')];
  const k = sweep([session('s1')], work, async () => {
    throw new Error(refusal());
  });
  await k.tick();
  work[1]!.status = 'done';
  await k.tick(LIGHT_RETRY_MS + 1);
  await k.tick(LIGHT_RETRY_MS + 1);
  assert.equal(k.reports.length, 2);
  assert.match(k.reports[0]!, /w901 was filed/);
  assert.match(k.reports[1]!, /a person decides$/);
});

test('w10897: a held computer is swept as any other; what is unsaved stays, and its worker is sent once the hold is lifted', async () => {
  let hold: string | undefined = 'pc is on hold (low battery)';
  const clean = sweep([session('s1')], [item('w5')], async () => undefined, { hold: () => hold });
  await clean.tick();
  assert.deepEqual([clean.drops.length, clean.filed.length], [1, 0]);

  const k = sweep([session('s1')], [item('w5')], async () => { throw new Error(refusal()); }, { hold: () => hold });
  await k.tick();
  assert.deepEqual([k.drops.length, k.filed.length, k.told.length], [1, 0, 0], 'asked, refused, and no work starts there');
  await k.tick(LIGHT_SOON_MS + 1);
  assert.deepEqual([k.drops.length, k.filed.length], [2, 0]);
  hold = undefined;
  await k.tick(LIGHT_SOON_MS + 1);
  assert.deepEqual([k.drops.length, k.filed.length], [3, 1]);
});

test('w10896: a request that cannot be filed leaves the folder, reported, and is not tried each minute', async () => {
  const k = sweep([session('s1')], [item('w5')], async () => {
    throw new Error(refusal());
  }, { file: () => { throw new Error('disk full'); } });
  for (let i = 0; i < 3; i++) await k.tick(60_000);
  assert.equal(k.drops.length, 1);
  assert.equal(k.reports.length, 1);
});

test('w10896: a folder whose worker runs, asks, or waits on open work is never asked about', async () => {
  for (const [s, status] of [[session('s1', { status: 'running' }), 'done'], [session('s1', { pendingPermissions: [{ id: 'p' } as never] }), 'done'], [session('s1', { wakeAt: iso(NOW + 9 * HOUR) }), 'active']] as [SessionInfo, WorkItem['status']][]) {
    const k = sweep([s], [item('w5', { status })], async () => undefined);
    await k.tick();
    assert.equal(k.drops.length + k.filed.length + k.told.length, 0);
  }
});

test('w10896: the request filed runs on that computer, for the person and on the account of the work, and its DONE clears the folder', async (t) => {
  const { store, agents } = await setupOnMachine(t);
  store.putWork(item('w5', { requestedBy: BEN, requesters: [BEN], payer: BEN, repo: 'Final-Factory/ff-factory' } as Partial<WorkItem>));
  store.putSession(session('s1'));
  const fs1 = (agents as unknown as { folderSaves: FolderSaves }).folderSaves;
  assert.match(fs1.kept('pc', folder(), refusal()).why, /was filed to see to it$/);
  const w = [...store.work.values()].find((x) => x.folderSave)!;
  assert.deepEqual([w.requestedBy.userId, w.priority, w.needs, w.repo, w.humanAsked, w.source], ['ben', 'low', 'agent', 'Final-Factory/ff-factory', false, undefined]);
  assert.deepEqual([w.machinePin?.ids, w.relatedIds, w.approval?.state], [['pc'], ['w5'], 'approved']);
  assert.ok(w.brief.includes(clearedLine('pc', 'agent1', MARK)));
  assert.match(store.work.get('w5')!.log.at(-1) ?? '', new RegExp(`${w.id} was filed`));
  store.putSession(session('s9', { machineSandbox: 'agent2', status: 'idle' }));
  store.putWork({ ...store.work.get(w.id)!, status: 'active', sessionIds: ['s9'] });
  const says = (text: string) => agents.orchestrators!.workerTurnEnded(store.sessions.get('s9')!, text);
  says(`all saved\n${clearedLine('pc', 'agent1', MARK)}\n\nDONE: ${w.id}\nLearned: nothing`);
  assert.equal(store.work.get(w.id)!.done?.s9?.last, store.work.get(w.id)!.done?.s9?.text);
  store.putWork({ ...store.work.get(w.id)!, status: 'done' });
  assert.deepEqual(fs1.standing('pc', 'agent1'), { cleared: MARK });
  store.putWork({ ...store.work.get(w.id)!, status: 'active' });
  says(`DONE: ${w.id}\nLearned: nothing`);
  assert.match(store.work.get(w.id)!.done!.s9!.text!, /Folder cleared[^]*DONE/);
  store.putWork({ ...store.work.get(w.id)!, status: 'done' });
  assert.deepEqual(fs1.standing('pc', 'agent1'), {}, 'its newer DONE does not say so again');
});

test('w10896: with its request gone from the ledger, one is filed for the person its worker ran for', async (t) => {
  const { store, agents } = await setupOnMachine(t);
  store.putSession(session('s1', { requestedBy: BEN }));
  assert.match((agents as unknown as { folderSaves: FolderSaves }).folderSaves.kept('pc', folder(), refusal()).why, /was filed to see to it$/);
  const w = [...store.work.values()].find((x) => x.folderSave)!;
  store.putMachine({ ...store.machines.get('pc')!, drain: { at: iso(NOW), by: LOTH, why: 'moving house' } as unknown as Machine['drain'] });
  store.putWork({ ...w, status: 'cancelled', folderSave: undefined });
  const drained = (agents as unknown as { folderSaves: FolderSaves }).folderSaves.kept('pc', folder(), refusal());
  assert.match(drained.why, /no worker is sent while pc is held \(pc is drained/);
  assert.deepEqual([w.requestedBy, w.relatedIds, w.source?.untrusted, w.approval?.state], [BEN, [], true, 'approved']);
});

/** Light folder agent1 of a real store, a clone `r` in it, whose remote is a bare repository read as a network one. */
function real(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-saves-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'one');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  const git: GitRun = async (cwd, a, env) => (a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' } : run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } }));
  const write = (rel: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const store = (g: GitRun = git) => new LightFolders({ root: () => root, git: g });
  const refused = (o: { saved?: string; over?: 'warn' } = {}, g?: GitRun) =>
    store(g).remove('agent1', { over: true, ...o }).then(() => assert.fail('it was deleted'), (e: Error) => splitFolderState(e.message));
  return { root, bare, dir, repo, sh, git, write, store, refused };
}

test('w10896: with real git: unsaved work refuses with its state\'s mark, and only that state, cleared, is deleted', async (t) => {
  const c = real(t);
  c.write('r/a.txt', 'mine\n');
  c.write('notes.md', 'findings');
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'an own commit');
  fs.writeFileSync(path.join(c.repo, 'b.txt'), 'b');
  c.sh(c.repo, 'add', 'b.txt');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  const first = await c.refused();
  assert.match(first.why, /^delete refused: light folder agent1 holds what a new clone would lack/);
  const items = first.state!.items.join('\n');
  for (const has of [/a\.txt \(/, /notes\.md \(/, /adds b/]) assert.match(items, has);
  assert.equal((await c.refused()).state!.mark, first.state!.mark, 'the same state, the same mark');
  c.write('late.md', 'written after the save');
  const later = await c.refused({ saved: first.state!.mark });
  assert.notEqual(later.state!.mark, first.state!.mark);
  assert.ok(fs.existsSync(path.join(c.dir, 'late.md')));
  await c.store().remove('agent1', { over: true, saved: later.state!.mark });
  assert.ok(!fs.existsSync(c.dir));
});

test('w10896: with real git: a commit, a stash, a branch or an index change alone each change the mark', async (t) => {
  const c = real(t);
  c.write('notes.md');
  const seen = new Set([(await c.refused()).state!.mark]);
  const step = async (what: string, f: () => unknown) => {
    f();
    const { mark } = (await c.refused()).state!;
    assert.ok(!seen.has(mark), what);
    seen.add(mark);
  };
  await step('a commit', () => c.sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'x'));
  await step('a branch', () => c.sh(c.repo, 'branch', 'keep'));
  await step('a stash', () => (c.write('r/a.txt', 'two!\n'), c.sh(c.repo, 'stash')));
  await step('an index flag', () => c.sh(c.repo, 'update-index', '--assume-unchanged', 'a.txt'));
});

test('w10896: with real git: leftovers open nothing: logs, build output, a squash-merged branch the remote dropped, an emptied checkout', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  for (const n of ['b', 'c']) {
    c.write(`r/${n}.txt`, n);
    c.sh(c.repo, 'add', '.');
    c.sh(c.repo, 'commit', '-q', '-m', n);
  }
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  for (const n of ['b', 'c']) fs.writeFileSync(path.join(other, `${n}.txt`), n);
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'squashed (#1)');
  fs.writeFileSync(path.join(other, 'd.txt'), 'later work');
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'later');
  c.sh(other, 'push', '-q', 'origin', 'main');
  c.write('r/run.log');
  c.write('r/build/x.o');
  c.write('out.log');
  const emptied = path.join(c.dir, 'e');
  execFileSync('git', ['clone', '-q', c.bare, emptied], { stdio: 'ignore' });
  for (const n of fs.readdirSync(emptied)) if (n !== '.git') fs.rmSync(path.join(emptied, n), { recursive: true });
  await c.store().remove('agent1', { over: true });
  assert.ok(!fs.existsSync(c.dir));
});

test('w10896: with real git: a refusal says when the commits were made only where nothing else is unsaved and all were made in the clone', async (t) => {
  const c = real(t);
  const from = Math.floor(Date.now() / 1000) * 1000;
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/b.txt', 'b');
  c.sh(c.repo, 'add', '.');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  const made = (await c.refused()).state!.made!;
  assert.ok(made.from >= from && made.to >= made.from && made.to <= Date.now(), JSON.stringify(made));
  c.write('notes.md');
  assert.equal((await c.refused()).state!.made, undefined, 'a file beside them');
  fs.rmSync(path.join(c.dir, 'notes.md'));
  c.write('r/a.txt', 'mine\n');
  c.sh(c.repo, 'stash');
  assert.equal((await c.refused()).state!.made, undefined, 'a stash beside them');
  c.sh(c.repo, 'stash', 'drop');
  assert.ok((await c.refused()).state!.made);
  execFileSync('git', ['-C', c.repo, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-q', '--amend', '--no-edit', '--date=2026-01-02T00:00:00Z']);
  assert.equal((await c.refused()).state!.made, undefined, 'written before the clone was, whenever it was last amended');
});

test('w10896: with real git: a branch only partly in the trunk, or one the trunk took back, still counts', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/b.txt', 'b');
  c.sh(c.repo, 'add', '.');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  assert.match((await c.refused()).state!.items.join('\n'), /adds b/);
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  fs.writeFileSync(path.join(other, 'b.txt'), 'b');
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'squash');
  c.sh(other, 'revert', '--no-edit', 'HEAD');
  c.sh(other, 'push', '-q', 'origin', 'main');
  assert.match((await c.refused()).state!.items.join('\n'), /adds b/);
});

test('w10896: a remote that does not answer refuses without a mark, so nothing is filed on a guess', async (t) => {
  const c = real(t);
  const deaf: GitRun = async (cwd, a) => (a[0] === 'ls-remote' ? { code: 128, stdout: '', stderr: 'could not resolve host' } : c.git(cwd, a));
  const r = await c.refused({}, deaf);
  assert.match(r.why, /did not answer/);
  assert.equal(r.state, undefined);
});

test('w10896: a cleared mark never gets past a program that runs in the folder', async (t) => {
  const c = real(t);
  c.write('notes.md');
  const { mark } = (await c.refused()).state!;
  await assert.rejects(c.store().remove('agent1', { over: true, saved: mark, busy: () => 1 }));
  assert.ok(fs.existsSync(path.join(c.dir, 'notes.md')));
});

test('w10896: with real git: everything found is named or counted: loose files past the list, a clone behind them, stashes', async (t) => {
  const c = real(t);
  for (let i = 0; i < 60; i++) c.write(`a${String(i).padStart(2, '0')}.md`);
  const inner = path.join(c.dir, 'z', 'deep', 'inner');
  fs.mkdirSync(path.dirname(inner), { recursive: true });
  execFileSync('git', ['clone', '-q', c.bare, inner], { stdio: 'ignore' });
  for (let i = 0; i < 25; i++) {
    fs.writeFileSync(path.join(inner, 'a.txt'), `${i}\n`);
    c.sh(inner, 'commit', '-q', '-am', `own ${i}`);
  }
  c.write('r/a.txt', 'stashed\n');
  c.sh(c.repo, 'stash');
  const items = (await c.refused()).state!.items;
  const all = items.join('\n');
  assert.match(items[0]!, /stash/);
  assert.match(all, /z[\\/]deep[\\/]inner: .*25 commit/);
  assert.match(all, /^40 more files, not listed here$/m);
  assert.match(all, /^5 more commits, not listed here$/m);
});

test('w10896: with real git: a branch whose later commit took its change out again, and an own .cargo/config.toml, still count', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/b.txt', 'b');
  c.sh(c.repo, 'add', '.');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  c.sh(c.repo, 'revert', '--no-edit', 'HEAD');
  assert.match((await c.refused()).state!.items.join('\n'), /adds b/);
  c.sh(c.repo, 'checkout', '-q', 'main');
  c.sh(c.repo, 'branch', '-D', 'w5-x');
  c.write('r/.cargo/config.toml', '[build]');
  assert.match((await c.refused()).state!.items.join('\n'), /\.cargo/);
});

test('w10896: with real git: a file written while the check runs is not in the mark it gives', async (t) => {
  const c = real(t);
  c.write('notes.md');
  let wrote = false;
  const racing: GitRun = async (cwd, a) => {
    if (a[0] === 'ls-remote' && !wrote) {
      wrote = true;
      c.write('late.md', 'written meanwhile');
    }
    return c.git(cwd, a);
  };
  const { mark } = (await c.refused({}, racing)).state!;
  assert.ok(wrote);
  await c.refused({ saved: mark });
  assert.ok(fs.existsSync(path.join(c.dir, 'late.md')));
});

test('w10896: with real git: a status that fails gives no mark, a file named like a failure does', async (t) => {
  const c = real(t);
  c.write('its remote did not answer');
  assert.ok((await c.refused()).state);
  const r = await c.refused({}, async (cwd, a) => (a.includes('status') ? { code: 124, stdout: '', stderr: 'timed out' } : c.git(cwd, a)));
  assert.equal(r.state, undefined);
  assert.ok(r.why.endsWith(UNCHECKED));
});

test('w10896: with real git: what git could not answer gives no mark', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/b.txt', 'b');
  c.sh(c.repo, 'add', '.');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  assert.ok((await c.refused()).state);
  const ends = (code: number, ...has: string[]): GitRun => async (cwd, a, env) => (has.every((h) => a.includes(h)) ? { code, stdout: '', stderr: '' } : c.git(cwd, a, env));
  for (const g of [ends(2, 'get-url', 'origin'), ends(128, 'merge-tree'), ends(124, 'for-each-ref', '--format=%(objectname) %(refname)'), ends(124, 'symbolic-ref')]) {
    // What the check before compared needs no comparison (w11527).
    forgetCompared();
    const r = await c.refused({}, g);
    assert.equal(r.state, undefined);
    assert.ok(r.why.endsWith(UNCHECKED), r.why);
  }
  forgetCompared();
  assert.ok((await c.refused({}, ends(129, 'merge-tree'))).state, 'a git too old for it: the commit counts');
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  c.sh(other, 'commit', '-q', '--allow-empty', '-m', 'newer');
  c.sh(other, 'push', '-q', 'origin', 'main');
  assert.equal((await c.refused({}, ends(1, 'fetch'))).state, undefined, 'the trunk as it is now could not be fetched');
  assert.ok((await c.refused()).state);
  c.sh(c.repo, 'checkout', '-q', '--orphan', 'alone');
  c.sh(c.repo, 'commit', '-q', '-m', 'no common history');
  assert.match((await c.refused()).state!.items.join('\n'), /no common history/);
});

test('w10896: with real git: a file beside tracked ones in node_modules counts, and no merge driver hides a change', async (t) => {
  const c = real(t);
  c.write('r/node_modules/own/index.js', 'tracked');
  c.write('r/.gitattributes', 'a.txt merge=ours\n');
  c.sh(c.repo, 'add', '-A');
  c.sh(c.repo, 'commit', '-q', '-m', 'vendored');
  c.sh(c.repo, 'push', '-q', 'origin', 'main');
  c.write('r/sub/node_modules/x/y.js');
  c.write('r/node_modules/own/new.js', 'mine');
  const items = (await c.refused()).state!.items.join('\n');
  assert.match(items, /own[\\/]new\.js/);
  assert.doesNotMatch(items, /y\.js/);
  fs.rmSync(path.join(c.repo, 'node_modules/own/new.js'));
  c.sh(c.repo, 'config', 'merge.ours.driver', 'true');
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/a.txt', 'my line\n');
  c.sh(c.repo, 'commit', '-q', '-am', 'my change');
  c.sh(c.repo, 'checkout', '-q', 'main');
  c.write('r/a.txt', 'their line\n');
  c.sh(c.repo, 'commit', '-q', '-am', 'theirs');
  c.sh(c.repo, 'push', '-q', 'origin', 'main');
  assert.match((await c.refused()).state!.items.join('\n'), /my change/);
});

test('w10896: with real git: a linked worktree inside the folder is no finding of its own, one outside is, and each is in the mark', async (t) => {
  const c = real(t);
  c.write('notes.md');
  const { mark } = (await c.refused()).state!;
  c.sh(c.repo, 'worktree', 'add', '-q', '--detach', path.join(c.dir, 'wt'));
  const inside = (await c.refused()).state!;
  assert.doesNotMatch(inside.items.join('\n'), /worktree/);
  c.sh(c.repo, 'worktree', 'add', '-q', '--detach', path.join(c.root, 'far'));
  const outside = (await c.refused()).state!;
  assert.match(outside.items.join('\n'), /1 linked worktree/);
  assert.equal(new Set([mark, inside.mark, outside.mark]).size, 3);
});

test('w10896: "warn" deletes nothing the plain check would keep', async (t) => {
  const c = real(t);
  c.write('r/run.log');
  const r = await c.refused({ over: 'warn' });
  assert.match(r.why, /uncommitted or untracked/);
  assert.equal(r.state, undefined);
  await c.store().remove('agent1', { over: true });
});

test('w10896: many folders are asked about with one read of the ledger, and only the requests about folders are looked into', () => {
  const ref = { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' };
  const other = item('w1');
  Object.defineProperty(other, 'done', { get: () => assert.fail('a request about no folder was looked into') });
  const k = saves([other, item('w9', { folderSave: ref, done: doneSaying(clearedLine('pc', 'agent1', MARK)) }), item('w8', { folderSave: { ...ref, folder: 'agent2' }, status: 'active' })]);
  let reads = 0;
  const deps = (k.f as unknown as { d: { work: () => WorkItem[] } }).d;
  const work = deps.work;
  deps.work = () => (reads++, work());
  const of = k.f.standings();
  assert.deepEqual([of('pc', 'agent1'), of('pc', 'agent2'), of('pc', 'agent3')], [{ cleared: MARK }, { open: 'w8' }, {}]);
  assert.equal(reads, 1);
});
