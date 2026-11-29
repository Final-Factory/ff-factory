// The one list and order of what waits on the viewer (w6825, shared/waiting.ts onYou): the orchestrator page's right panel,
// the Dispatcher's Waiting on input tab, the sidebar's Needs you block, the phone's bell and the browser title all read it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkItem } from '../shared/types.ts';
import { onYou, receiptFor, type OnYouInput } from '../shared/waiting.ts';
import type { WorkLive } from '../shared/workState.ts';

const BEN = { userId: 'ben', displayName: 'Ben' };
const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
const NOW = Date.parse('2026-11-28T12:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const ME = { ...BEN, reviewer: true, role: 'owner' };

function item(id: string, o: Partial<WorkItem> = {}): WorkItem {
  return { id, title: id, brief: 'b', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: ago(10), updatedAt: ago(1), sessionIds: [], overlaps: [], asks: 0, log: [], ...o };
}
const waiting = (waitsOn?: string[]): WorkLive => ({ state: 'waiting', why: 'x', ...(waitsOn ? { waitsOn } : {}) });
type S = OnYouInput['sessions'][number];
const session = (id: string, o: Partial<S> = {}): S => ({ id, kind: 'worker', status: 'idle', pendingPermissions: [], ...o }) as S;
const perm = (requestId: string, h: number) => ({ requestId, toolName: 'Bash', input: { command: 'ls' }, createdAt: ago(h) }) as never;
const ask = (seq: number, h: number, question: string, request?: string) => ({ seq, at: ago(h), ask: { question }, ...(request ? { request } : {}) }) as never;
const orch = (asks: unknown[]) => session('orch', { kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: BEN as never, openAsks: asks as never });

test('the order: permission prompts, then an agent\'s request, then what holds a worker, then the rest, oldest first in each', () => {
  const work = [
    item('w1', { status: 'question', question: { text: 'Which?', at: ago(9) } }),
    item('w2', { sessionIds: ['wk2'], needsYou: { key: 'k', kind: 'declared', question: 'Log in?', who: ['Ben'], to: ['ben'], at: ago(2), worker: 'wk2', previews: [] } as never }),
    item('w3', { status: 'question', question: { text: 'Old one?', at: ago(20) } }),
  ];
  const live = new Map(work.map((w) => [w.id, waiting(w.id === 'w2' ? ['Ben'] : undefined)]));
  const sessions = [session('wk2', { waitingOn: 'Ben' as never }), session('wk9', { pendingPermissions: [perm('p2', 1), perm('p1', 3)] }), orch([ask(7, 5, 'Ship it?')])];
  const r = onYou({ sessions, delegations: [{ id: 'd1', status: 'pending', createdAt: ago(1) }, { id: 'd0', status: 'approved', createdAt: ago(30) }], work, live, me: ME, orchestratorId: 'orch' });
  assert.deepEqual(r.items.map((i) => i.key), ['p:p1', 'p:p2', 'd:d1', 'w:w2', 'w:w3', 'w:w1', 'a:orch:7']);
  assert.equal(r.others.length, 0);
});

test('whose prompts are listed: never another person\'s orchestrator, the dispatcher only for an owner', () => {
  const sessions = [
    session('theirs', { kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH as never, pendingPermissions: [perm('pt', 1)] }),
    session('disp', { kind: 'orchestrator', orchestratorRole: 'dispatcher', pendingPermissions: [perm('pd', 2)] }),
    session('mine', { kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: BEN as never, pendingPermissions: [perm('pm', 3)] }),
  ];
  const keys = (role: string) => onYou({ sessions, work: [], live: new Map(), me: { ...ME, role }, orchestratorId: 'mine' }).items.map((i) => i.key);
  assert.deepEqual(keys('owner'), ['p:pm', 'p:pd']);
  assert.deepEqual(keys('member'), ['p:pm']);
});

test('one question, one row: an ask its request\'s card asks is that request, on the viewer; another ask is a row of its own (w6813)', () => {
  const work = [
    item('w4', { requestedBy: LOTH, requesters: [LOTH], needsYou: { key: 'k', kind: 'question', question: 'Keep it?', who: ['Lothsahn'], to: ['lothsahn'], at: ago(3), previews: [] } as never }),
    item('w5', { requestedBy: LOTH, requesters: [LOTH] }),
  ];
  const live = new Map<string, WorkLive>([['w4', waiting(['Lothsahn'])], ['w5', waiting(['Lothsahn'])]]);
  const r = onYou({ sessions: [orch([ask(1, 2, 'Keep it?', 'w4'), ask(2, 1, 'Something else?', 'w5')])], work, live, me: ME, orchestratorId: 'orch' });
  // w4's card asks what ask 1 asks: listed once, as w4, and on Ben; ask 2 about w5 is its own row, and w5 still waits on Lothsahn.
  assert.deepEqual(r.items.map((i) => i.key), ['w:w4', 'a:orch:2']);
  assert.deepEqual(r.others.map((i) => i.w.id), ['w5']);
  // Listed on Ben, but its card answers as the tab always did: as an answer for Lothsahn (w4238), so `mine` stays false.
  const w4 = r.items[0];
  assert.ok(w4.kind === 'wait' && !w4.item.mine);
});

test('a question about a request closed since still names it, when the page passes every request (allWork)', () => {
  const closed = item('w7', { status: 'done' as never });
  const r = onYou({ sessions: [orch([ask(1, 2, 'Anything else on w7?', 'w7')])], work: [], allWork: [closed], live: new Map(), me: ME, orchestratorId: 'orch' });
  const a = r.items[0];
  assert.ok(a.kind === 'ask' && a.item.w?.id === 'w7');
});

test('a receipt counts only for the wait it answered: a later question on the same request is not "Sent" (receiptFor)', () => {
  const answered = { 'wait.w8': { question: 'Keep it?', text: 'Yes', at: Date.parse(ago(1)) } };
  assert.equal(receiptFor(answered, 'wait.w8', ago(2))?.text, 'Yes');
  assert.equal(receiptFor(answered, 'wait.w8', ago(0.5)), undefined);
  assert.equal(receiptFor(answered, 'wait.w9', ago(2)), undefined);
});

test('a request whose only wait is its worker\'s permission prompt is the prompt\'s row, not a second one', () => {
  const work = [item('w6', { sessionIds: ['wk6'] })];
  const r = onYou({ sessions: [session('wk6', { pendingPermissions: [perm('p6', 1)] })], work, live: new Map([['w6', waiting(['Ben'])]]), me: ME });
  assert.deepEqual(r.items.map((i) => i.key), ['p:p6']);
});

test('the counts agree everywhere: the list is what is on you, the rest of the queue on someone else, never below zero', () => {
  const work = [item('w7', { requestedBy: LOTH, requesters: [LOTH] }), item('w8')];
  const live = new Map<string, WorkLive>([['w7', waiting(['Lothsahn'])], ['w8', waiting(['Ben'])]]);
  const r = onYou({ sessions: [orch([ask(3, 1, 'Q?'), ask(4, 2, 'R?')])], work, live, me: ME, orchestratorId: 'orch' });
  assert.equal(r.items.length, 3);
  assert.equal(r.others.length, 1);
  assert.equal(r.queue.length, 2);
  // Nothing on the viewer: an empty list, the queue all on someone else.
  const none = onYou({ sessions: [], work: [work[0]], live, me: ME });
  assert.deepEqual([none.items.length, none.others.length], [0, 1]);
});

test('w6925: a wait of several questions is a card per open question, each counted, the answered one gone; one question stays one card', () => {
  const asks = [
    { question: 'Frame look?', options: [{ label: 'Yes' }, { label: 'No' }] },
    { question: 'Strip on top?', options: [{ label: 'Yes' }, { label: 'No' }] },
    { question: 'Ship today?', options: [{ label: 'Yes' }, { label: 'No' }] },
  ];
  const r = (o = {}) => ({ key: 'k', kind: 'declared', question: 'Pick three', who: ['Ben'], to: ['ben'], at: ago(2), worker: 'wk', previews: [], asks, ...o }) as never;
  const work = [item('w7', { sessionIds: ['wk'], needsYou: r() }), item('w8', { sessionIds: ['wk8'], needsYou: r({ answeredAsks: [0], worker: 'wk8' }) }), item('w9', { status: 'question', question: { text: 'Which?', at: ago(1), asks: [asks[0]] as never } })];
  const live = new Map(work.map((w) => [w.id, waiting(['Ben'])]));
  const out = onYou({ sessions: [], work, live, me: ME, orchestratorId: 'orch' });
  assert.deepEqual(out.items.map((i) => i.key), ['w:w7:q1', 'w:w7:q2', 'w:w7:q3', 'w:w8:q2', 'w:w8:q3', 'w:w9']);
  const parts = out.items.map((i) => (i.kind === 'wait' ? i.part : undefined));
  assert.deepEqual(parts, [{ index: 0, of: 3 }, { index: 1, of: 3 }, { index: 2, of: 3 }, { index: 1, of: 3 }, { index: 2, of: 3 }, undefined]);
  // The last open question is still "question 3 of 3", so its answer names its number.
  const last = onYou({ sessions: [], work: [item('w8', { needsYou: r({ answeredAsks: [0, 1] }) })], live, me: ME, orchestratorId: 'orch' });
  assert.deepEqual(last.items.map((i) => i.key), ['w:w8:q3']);
});
