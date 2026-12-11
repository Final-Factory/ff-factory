import { test } from 'node:test';
import assert from 'node:assert/strict';
import { andList, atWork, failedRead, hotWait, legFor, masterPlaceholder, noticeLink, masterStarters, mergeRead, noneAnswers, opensAtLoad, readPace, settle, unreadNote, unreadSentence, waitingNone, linePhase, stillReading, stillWaiting, type HeldProject, type PendingSend, type ReadProject } from '../shared/masterChat.ts';
import { quickRoute, type RouteProject } from '../shared/masterRoute.ts';
import type { ForMe, ForMeCard, ForMeLine } from '../shared/forMe.ts';

// w8938: how a project's read joins what the All projects view holds. A read that changes nothing must answer the object
// it was given (the page then draws nothing), and a part that did not change must keep its own array.
const T = '2026-12-09T22:00:00.000Z';
const line = (seq: number, text = `line ${seq}`, from: ForMeLine['from'] = 'orchestrator'): ForMeLine => ({ seq, at: T, from, text });
const card = (key: string): ForMeCard => ({ kind: 'delegation', key, at: T, holds: true, delegationId: key });
const read = (over: Partial<ForMe> = {}): ForMe => ({ project: 'final-factory', orchestrator: { id: 'o1', status: 'idle' }, chat: [], cards: [], recent: [], ...over });
const held = (over: Partial<HeldProject> = {}): HeldProject => ({ orchestrator: { id: 'o1', status: 'idle' }, chat: [line(1), line(2)], cards: [card('d1')], recent: ['A request'], loaded: true, ...over });

test('mergeRead: a read that brings nothing new answers the same object', () => {
  const q = held();
  // The server sends equal cards and titles as new arrays on every read.
  const next = mergeRead(q, read({ cards: [card('d1')], recent: ['A request'], orchestrator: { id: 'o1', status: 'idle' } }), 200);
  assert.equal(next, q);
});

test('mergeRead: new lines join after the held ones, and the held line objects are kept', () => {
  const q = held();
  const next = mergeRead(q, read({ chat: [line(2, 'again'), line(3)], cards: [card('d1')], recent: ['A request'] }), 200);
  assert.notEqual(next, q);
  assert.deepEqual(
    next.chat.map((l) => l.seq),
    [1, 2, 3],
  );
  assert.equal(next.chat[0], q.chat[0]);
  assert.equal(next.chat[1], q.chat[1], 'a line held already is not replaced by its repeat');
  assert.equal(next.cards, q.cards, 'equal cards keep their array');
  assert.equal(next.recent, q.recent);
  assert.equal(next.orchestrator, q.orchestrator);
});

test('mergeRead: a change of status, cards or titles alone makes a new object and keeps the chat array', () => {
  const q = held();
  const busy = mergeRead(q, read({ orchestrator: { id: 'o1', status: 'running' }, cards: [card('d1')], recent: ['A request'] }), 200);
  assert.notEqual(busy, q);
  assert.equal(busy.orchestrator?.status, 'running');
  assert.equal(busy.chat, q.chat);
  const cards = mergeRead(q, read({ cards: [card('d1'), card('d2')], recent: ['A request'] }), 200);
  assert.deepEqual(
    cards.cards.map((c) => c.key),
    ['d1', 'd2'],
  );
  assert.equal(cards.chat, q.chat);
  const titles = mergeRead(q, read({ cards: [card('d1')], recent: ['Another'] }), 200);
  assert.deepEqual(titles.recent, ['Another']);
});

test('mergeRead: a new orchestrator replaces the chat; the first read of a project with nothing loads it once', () => {
  const q = held();
  const next = mergeRead(q, read({ orchestrator: { id: 'o2', status: 'idle' }, chat: [line(1, 'fresh')], cards: [card('d1')], recent: ['A request'] }), 200);
  assert.deepEqual(
    next.chat.map((l) => l.text),
    ['fresh'],
  );
  const empty = held({ orchestrator: null, chat: [], cards: [], recent: [], loaded: false });
  const first = mergeRead(empty, read({ orchestrator: null }), 200);
  assert.notEqual(first, empty);
  assert.equal(first.loaded, true);
  assert.equal(mergeRead(first, read({ orchestrator: null }), 200), first, 'the next read of the same nothing changes nothing');
});

test('mergeRead: keeps the newest lines only, and a read after a failure clears the error', () => {
  const q = held({ chat: [line(1), line(2), line(3)] });
  const next = mergeRead(q, read({ chat: [line(4), line(5)], cards: [card('d1')], recent: ['A request'] }), 4);
  assert.deepEqual(
    next.chat.map((l) => l.seq),
    [2, 3, 4, 5],
  );
  const down = failedRead(q, 'not running');
  assert.equal(down.error, 'not running');
  assert.equal(failedRead(down, 'not running'), down, 'the same failure again changes nothing');
  assert.notEqual(failedRead(down, 'no answer'), down);
  const back = mergeRead(down, read({ cards: [card('d1')], recent: ['A request'] }), 200);
  assert.equal(back.error, undefined);
  assert.equal(back.chat, q.chat);
});

// ---- a message on its way: shown at once, until its project's chat shows it.
const sending = (id: string, legs: PendingSend['legs']): PendingSend => ({ id, at: T, text: `message ${id}`, images: 0, voice: false, legs });
const lookup = (projects: Record<string, HeldProject>) => (id: string) => projects[id];

test('legFor: the floor is the last line held, and a project not read yet starts at nothing', () => {
  assert.deepEqual(legFor('ff', held()), { project: 'ff', orchestrator: 'o1', floor: 2, posted: false });
  assert.deepEqual(legFor('ff', held({ orchestrator: null, chat: [] })), { project: 'ff', orchestrator: null, floor: 0, posted: false });
  assert.deepEqual(legFor('gone', undefined), { project: 'gone', orchestrator: null, floor: 0, posted: false });
});

test('settle: a message stays until a new line of the person shows in its project, and nothing to drop answers the same list', () => {
  const q = held();
  const pending = [sending('a', [legFor('ff', q)])];
  assert.equal(settle(pending, lookup({ ff: q })), pending, 'no new line: the same list');
  // The orchestrator speaking is not the person's line.
  const spoke = held({ chat: [...q.chat, line(3)] });
  assert.equal(settle(pending, lookup({ ff: spoke })), pending);
  const shown = held({ chat: [...q.chat, line(3), line(4, 'message a', 'person')] });
  assert.deepEqual(settle(pending, lookup({ ff: shown })), []);
  // While its project is worked out it has no leg, and waits.
  const routing = [sending('r', [])];
  assert.equal(settle(routing, lookup({ ff: shown })), routing);
});

test('settle: each new line shows one message, oldest first; a line held before the send shows none', () => {
  const q = held({ chat: [line(1, 'earlier', 'person'), line(2)] });
  const pending = [sending('a', [legFor('ff', q)]), sending('b', [legFor('ff', q)])];
  assert.equal(settle(pending, lookup({ ff: q })), pending, "the person's earlier line is under the floor");
  const one = held({ chat: [...q.chat, line(3, 'message a', 'person')] });
  assert.deepEqual(
    settle(pending, lookup({ ff: one })).map((m) => m.id),
    ['b'],
  );
  const both = held({ chat: [...one.chat, line(4, 'message b', 'person')] });
  assert.deepEqual(settle(pending, lookup({ ff: both })), []);
});

test('settle: a message to two projects waits for each, and a new orchestrator counts every line as new', () => {
  const ff = held();
  const wm = held({ orchestrator: { id: 'w1', status: 'idle' }, chat: [line(7)] });
  const pending = [sending('a', [legFor('ff', ff), legFor('wm', wm)])];
  const ffShown = held({ chat: [...ff.chat, line(3, 'message a', 'person')] });
  const half = settle(pending, lookup({ ff: ffShown, wm }));
  assert.deepEqual(
    half.map((m) => m.legs.map((l) => l.project)),
    [['wm']],
  );
  // Wingman's orchestrator was made again: its numbers start at 1, under the floor of 7.
  const again = held({ orchestrator: { id: 'w2', status: 'running' }, chat: [line(1, 'message a', 'person')] });
  assert.deepEqual(settle(half, lookup({ ff: ffShown, wm: again })), []);
  // A project that left the tab bar keeps its message in the list (the send's own failure drops it).
  assert.equal(settle(pending, lookup({})), pending);
});

test('atWork: running and starting, not a held permission, a stopped one or a project that does not answer', () => {
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'running' } })), 'working');
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'starting' } })), 'starting');
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'waiting_permission' } })), undefined);
  assert.equal(atWork(held()), undefined);
  assert.equal(atWork(held({ orchestrator: null })), undefined);
  assert.equal(atWork(held({ orchestrator: { id: 'o1', status: 'running' }, error: 'not running' })), undefined);
});

test('hotWait: a second, four times a slow read, and never slower than the calm pace', () => {
  assert.equal(hotWait(0, 4000), 1000);
  assert.equal(hotWait(40, 4000), 1000);
  assert.equal(hotWait(600, 4000), 2400);
  assert.equal(hotWait(5000, 4000), 4000);
});

test('readPace: quick only for a person who is there and a project that is busy; a minute while the page is not seen', () => {
  const q = { seen: true, there: true, busy: true, lastReadMs: 40 };
  assert.equal(readPace(q, 4000, 60_000), 1000);
  assert.equal(readPace({ ...q, lastReadMs: 600 }, 4000, 60_000), 2400);
  assert.equal(readPace({ ...q, busy: false }, 4000, 60_000), 4000);
  // A view left open with nobody at it: the calm pace, however long its orchestrators work.
  assert.equal(readPace({ ...q, there: false }, 4000, 60_000), 4000);
  assert.equal(readPace({ ...q, seen: false }, 4000, 60_000), 60_000);
});

test('opensAtLoad: a reload and Back or Forward come back to the view; a link, a typed address or a bookmark shows its target', () => {
  assert.equal(opensAtLoad(true, 'reload'), true);
  assert.equal(opensAtLoad(true, 'back_forward'), true);
  assert.equal(opensAtLoad(true, 'navigate'), false);
  // A page the browser loaded ahead of a typed address is a load that goes somewhere too.
  assert.equal(opensAtLoad(true, 'prerender'), false);
  // A browser that does not say how the page was loaded keeps the view, as every load did before.
  assert.equal(opensAtLoad(true, undefined), true);
  // The view was not open: no load opens it.
  for (const kind of ['reload', 'back_forward', 'navigate', undefined]) assert.equal(opensAtLoad(false, kind), false);
});

// ---- w8938: the view with nothing in it.
const up = (name: string): ReadProject => ({ name, loaded: true });
const stopped = (name: string): ReadProject => ({ name, loaded: true, error: 'not running' });
const silent = (name: string, error = 'Failed to fetch'): ReadProject => ({ name, loaded: true, error });

test('andList: one name, two with "and", more with commas', () => {
  assert.equal(andList([]), '');
  assert.equal(andList(['A']), 'A');
  assert.equal(andList(['A', 'B']), 'A and B');
  assert.equal(andList(['A', 'B', 'C']), 'A, B and C');
});

test('masterStarters: each message names the projects that answer, so it is sent without a question back', () => {
  const projects: RouteProject[] = [
    { id: 'final-factory', name: 'Final Factory', recent: [], portal: true },
    { id: 'wingman', name: 'Wingman', recent: [] },
    { id: 'lens-scout', name: 'Lens Scout', recent: [] },
  ];
  const starters = masterStarters(projects.map((p) => p.name));
  assert.equal(starters.length, 3);
  assert.equal(starters[0].label, "What's running, and what needs me?");
  assert.equal(starters[0].text, "What's running in Final Factory, Wingman and Lens Scout, and what needs me?");
  for (const s of starters) {
    // The hub's own rule, with no model call: every project named, and sure. Also for an owner of the hub, whose
    // questions about logins or the portal's setup go to the hub alone: a starter must not read as one of those.
    const r = quickRoute(s.text, projects);
    assert.deepEqual(r && { projects: r.projects, sure: r.sure, by: r.by }, { projects: ['final-factory', 'wingman', 'lens-scout'], sure: true, by: 'named' }, s.text);
    // The chip is short enough for a phone whatever the projects are called.
    assert.ok(s.label.length <= 36, s.label);
  }
  // Two of three answer: only those are named, and only those are sent to.
  for (const s of masterStarters(['Final Factory', 'Lens Scout'])) assert.deepEqual(quickRoute(s.text, projects)?.projects, ['final-factory', 'lens-scout'], s.text);
  assert.equal(masterStarters(['Wingman'])[1].text, 'What changed in Wingman since yesterday?');
  // No project answers: nothing to send to, so nothing is offered.
  assert.deepEqual(masterStarters([]), []);
});

test('unreadSentence: names the projects that are not running and the ones that did not answer', () => {
  assert.equal(unreadSentence([up('Final Factory')]), '');
  assert.equal(unreadSentence([up('Final Factory'), stopped('Wingman')]), 'Wingman is not running.');
  assert.equal(unreadSentence([stopped('Wingman'), stopped('Lens Scout')]), 'Wingman and Lens Scout are not running.');
  assert.equal(unreadSentence([silent('Wingman')]), 'Wingman did not answer.');
  assert.equal(unreadSentence([stopped('Wingman'), up('Final Factory'), silent('Lens Scout', 'no answer')]), 'Wingman is not running, and Lens Scout did not answer.');
  // Under the cards of the projects that answered: the same, with what happens next.
  assert.equal(unreadNote([up('Final Factory')]), '');
  assert.equal(unreadNote([up('Final Factory'), stopped('Wingman')]), 'Wingman is not running. What waits on you there shows once it answers.');
});

test('masterPlaceholder: the box names whom a message reaches, and says so when nobody answers', () => {
  assert.equal(masterPlaceholder([up('Final Factory'), up('Wingman')]), 'Message any of your projects');
  // One that answers is enough for a message to go somewhere.
  assert.equal(masterPlaceholder([up('Final Factory'), stopped('Wingman')]), 'Message any of your projects');
  assert.equal(masterPlaceholder([up('Wingman')]), 'Message Wingman');
  assert.equal(masterPlaceholder([stopped('Final Factory'), silent('Wingman')]), 'No project is answering yet');
  assert.equal(masterPlaceholder([stopped('Wingman')]), 'Wingman is not answering yet');
  // Before the projects are known the box reads as usual.
  assert.equal(masterPlaceholder([]), 'Message any of your projects');
  // w8982: aimed at one project, or a reply to one of its lines, the box names that project.
  assert.equal(masterPlaceholder([up('Final Factory'), up('Wingman')], { name: 'Wingman' }), 'Message Wingman');
  assert.equal(masterPlaceholder([up('Final Factory'), up('Wingman')], { name: 'Wingman', reply: true }), 'Reply to Wingman');
  assert.equal(masterPlaceholder([stopped('Final Factory'), stopped('Wingman')], { name: 'Wingman', reply: true }), 'No project is answering yet');
});

test('noneAnswers: the empty chat asks for no message while no project can take one', () => {
  // One answers, or a read is still out, or the person holds none: the chat's own first screen.
  assert.equal(noneAnswers([up('Final Factory'), stopped('Wingman')]), null);
  assert.equal(noneAnswers([{ name: 'Wingman', loaded: false }]), null);
  assert.equal(noneAnswers([]), null);
  assert.deepEqual(noneAnswers([stopped('Final Factory'), stopped('Wingman')]), { title: 'None of your projects is answering', note: "Final Factory and Wingman are not running. This page keeps trying. A message sent now can't be delivered: it comes back to the box, to send again once one of them answers." });
  assert.deepEqual(noneAnswers([silent('Wingman')]), { title: 'Wingman is not answering', note: "Wingman did not answer. This page keeps trying. A message sent now can't be delivered: it comes back to the box, to send again once it answers." });
});

test('waitingNone: "nothing waits on you" is said only of projects that answered', () => {
  // A first read still out, or the list of projects not landed yet: nothing is claimed.
  assert.equal(waitingNone([up('Final Factory'), { name: 'Wingman', loaded: false }]).tone, 'reading');
  assert.equal(waitingNone([], false).tone, 'reading');
  // Every project answered.
  const clear = waitingNone([up('Final Factory'), up('Wingman')]);
  assert.equal(clear.tone, 'clear');
  assert.equal(clear.title, 'Nothing waits on you');
  // A person who holds no project has nothing waiting either.
  // w8983 item 8: word for word the project panel's and the dispatcher tab's sentence.
  assert.equal(clear.note, 'Questions, approvals and permission prompts land here the moment an agent asks.');
  assert.equal(waitingNone([up('Wingman')]).note, clear.note);
  // No project: nothing waits, and no project is said to be watched (the plain check, not the green one).
  assert.deepEqual(waitingNone([]), { tone: 'empty', title: 'Nothing waits on you', note: 'Questions, approvals and permission prompts land here once you have a project.' });
  // One answered, one did not: the claim names the one that answered, and the other is named with what happens next.
  const partial = waitingNone([up('Final Factory'), stopped('Wingman')]);
  assert.deepEqual(partial, { tone: 'partial', title: 'Nothing waits on you in Final Factory', note: 'Wingman is not running. What waits on you there shows once it answers.' });
  assert.equal(waitingNone([up('A'), up('B'), up('C'), up('D'), stopped('E'), silent('F')]).title, 'Nothing waits on you in your other 4 projects');
  assert.equal(waitingNone([up('A'), stopped('E'), silent('F')]).note, 'E is not running, and F did not answer. What waits on you there shows once they answer.');
  // None answered: nothing is known, and the page says it keeps trying.
  const unread = waitingNone([stopped('Wingman')]);
  assert.deepEqual(unread, { tone: 'unread', title: "Can't tell what waits on you", note: 'Wingman is not running. This page keeps trying, and what waits on you shows once it answers.' });
});

test('noticeLink (w8979): a notice leads to the card it stands for, and says when nothing of it waits', () => {
  const work = (id: string) => ({ id, title: id, status: 'open', priority: 'normal', brief: '', requestedBy: { userId: 'ben', displayName: 'Ben' } }) as never;
  const cards: ForMeCard[] = [
    { kind: 'permission', key: 'p:r2', at: '2026-12-10T04:10:00Z', holds: true, sessionId: 's1', requestId: 'r2' },
    { kind: 'delegation', key: 'd:dl1', at: '2026-12-10T04:00:00Z', holds: true, delegationId: 'dl1' },
    { kind: 'wait', key: 'w:w12:q2', at: '2026-12-10T04:00:00Z', holds: true, ask: 'answer', mine: true, on: ['Ben'], text: '', w: work('w12') },
  ];
  // Before a read: nothing is known.
  assert.equal(noticeLink({ kind: 'needs-you', workId: 'w12' }, undefined, '2026-12-10T04:00:00Z'), undefined);
  // A question: its request's card (here its second part), or done once it has none.
  assert.deepEqual(noticeLink({ kind: 'needs-you', workId: 'w12' }, cards, '2026-12-10T04:00:00Z'), { state: 'waiting', key: 'w:w12:q2' });
  assert.deepEqual(noticeLink({ kind: 'needs-you', workId: 'w13' }, cards, '2026-12-10T04:00:00Z'), { state: 'done' });
  // The digest names no one request: the project's first question.
  assert.deepEqual(noticeLink({ kind: 'needs-you' }, cards, '2026-12-10T04:00:00Z'), { state: 'waiting', key: 'w:w12:q2' });
  // A permission: the prompt of its worker made by the notice's time, with what Allow and Deny answer.
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, cards, '2026-12-10T04:10:01Z', '2026-12-10T04:01:00Z'), { state: 'waiting', key: 'p:r2', permission: { sessionId: 's1', requestId: 'r2' } });
  // The worker's earlier notice (answered; the worker asked again since) does not offer to answer the new prompt.
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, cards, '2026-12-10T04:01:00Z'), { state: 'done' });
  // Another worker's notice, and a worker with no prompt left.
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's2' }, cards, '2026-12-10T04:10:01Z'), { state: 'done' });
  assert.deepEqual(noticeLink({ kind: 'delegation-request', requestId: 'dl1' }, cards, '2026-12-10T04:00:00Z'), { state: 'waiting', key: 'd:dl1', delegation: 'dl1' });
  assert.deepEqual(noticeLink({ kind: 'delegation-request', requestId: 'dl9' }, cards, '2026-12-10T04:00:00Z'), { state: 'done' });
  // Another person's message has no card.
  assert.equal(noticeLink({ kind: 'person-message' }, cards, '2026-12-10T04:00:00Z'), undefined);
});

test('the first-read cap: after it, what answered shows, and the rest is "still reading" (w8980)', () => {
  const out = (name: string) => ({ name, loaded: false });
  // Before the cap a read still out holds the view on "Reading your projects…"; so does an unknown list, cap or not.
  assert.equal(stillWaiting([up('Final Factory'), out('Wingman')], true, false), true);
  assert.equal(stillWaiting([], false, true), true);
  // After it, one answer is enough, but none is not.
  assert.equal(stillWaiting([up('Final Factory'), out('Wingman')], true, true), false);
  assert.equal(stillWaiting([out('Final Factory'), out('Wingman')], true, true), true);
  assert.equal(stillWaiting([up('Final Factory'), up('Wingman')], true, false), false);
  assert.equal(stillReading([up('A'), out('Wingman'), out('Legal')]), 'Still reading Wingman and Legal…');
  assert.equal(stillReading([up('A')]), '');
  // The Waiting list claims nothing of the project still out, and names it on the quiet row.
  assert.deepEqual(waitingNone([up('Final Factory'), out('Wingman')], true, true), { tone: 'partial', title: 'Nothing waits on you in Final Factory', note: '', still: 'Still reading Wingman…' });
  assert.equal(waitingNone([up('Final Factory'), out('Wingman')], true, false).tone, 'reading');
  assert.deepEqual(waitingNone([up('Final Factory'), stopped('Lens'), out('Wingman')], true, true), { tone: 'partial', title: 'Nothing waits on you in Final Factory', note: 'Lens is not running. What waits on you there shows once it answers.', still: 'Still reading Wingman…' });
  assert.equal(waitingNone([up('A'), up('B'), up('C'), up('D'), out('E')], true, true).title, 'Nothing waits on you in the 4 projects read');
  // Lines: before the cap, time order; after it, the late project's earlier lines after the others', and new ones last.
  const cap = '2026-12-10T10:00:02.000Z';
  assert.equal(linePhase('2026-12-10T09:00:00.000Z', true, undefined), 0);
  assert.equal(linePhase('2026-12-10T09:00:00.000Z', false, cap), 0);
  assert.equal(linePhase('2026-12-10T08:00:00.000Z', true, cap), 1);
  assert.equal(linePhase('2026-12-10T10:00:03.000Z', false, cap), 2);
  assert.equal(linePhase('2026-12-10T10:00:03.000Z', true, cap), 2);
});

test('noticeLink (w9012): an answered permission says how it was answered and by whom, matched the way its card is', () => {
  const answered = [
    { sessionId: 's1', requestId: 'r1', at: '2026-12-10T04:00:30Z', allow: false, by: 'Sam' },
    { sessionId: 's1', requestId: 'r2', at: '2026-12-10T04:10:00Z', allow: true },
  ];
  // The newer notice is the second prompt's (allowed by the person); the older one the first's (denied by Sam).
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, [], '2026-12-10T04:10:01Z', '2026-12-10T04:01:00Z', { answered }), { state: 'done', answer: 'allow' });
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, [], '2026-12-10T04:01:00Z', undefined, { answered }), { state: 'done', answer: 'deny', by: 'Sam' });
  // A prompt still waiting is still offered, whatever was answered before it.
  const cards: ForMeCard[] = [{ kind: 'permission', key: 'p:r3', at: '2026-12-10T04:20:00Z', holds: true, sessionId: 's1', requestId: 'r3' }];
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, cards, '2026-12-10T04:20:01Z', '2026-12-10T04:10:01Z', { answered }), { state: 'waiting', key: 'p:r3', permission: { sessionId: 's1', requestId: 'r3' } });
  // Another worker's answer, or none remembered (a restart): it says only that it no longer waits.
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's2' }, [], '2026-12-10T04:10:01Z', undefined, { answered }), { state: 'done' });

  // A delegation decided lately says how, and by whom; one decided long ago or elsewhere says only that it no longer waits.
  const decided = [
    { delegationId: 'dl1', approved: true },
    { delegationId: 'dl2', approved: true, by: 'Sam' },
    { delegationId: 'dl3', approved: true, auto: true as const },
    { delegationId: 'dl4', approved: false },
  ];
  const deleg = (id: string) => noticeLink({ kind: 'delegation-request', requestId: id }, [], '2026-12-10T04:00:00Z', undefined, { decided });
  assert.deepEqual(deleg('dl1'), { state: 'done', answer: 'approve' });
  assert.deepEqual(deleg('dl2'), { state: 'done', answer: 'approve', by: 'Sam' });
  assert.deepEqual(deleg('dl3'), { state: 'done', answer: 'approve', auto: true });
  assert.deepEqual(deleg('dl4'), { state: 'done', answer: 'reject' });
  assert.deepEqual(deleg('dl5'), { state: 'done' });
  assert.deepEqual(noticeLink({ kind: 'worker-permission', sessionId: 's1' }, [], '2026-12-10T04:10:01Z', '2026-12-10T04:01:00Z'), { state: 'done' });
});
