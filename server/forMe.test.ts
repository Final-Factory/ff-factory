import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardsOf, chatLines, LINE_MAX, recentTitles, slimWork, wholeLine } from '../shared/forMe.ts';
import type { TranscriptEvent, WorkItem } from '../shared/types.ts';
import type { OnYouItem } from '../shared/waiting.ts';

// w8925 (docs/master-view.md §4): what one project gives the master view for the signed-in person.
const T = '2026-12-09T22:00:00.000Z';
let n = 0;
const user = (text: string, from: 'human' | 'orchestrator' | 'system' = 'system'): TranscriptEvent => ({ seq: ++n, t: T, kind: 'user', text, from });
const say = (text: string): TranscriptEvent => ({ seq: ++n, t: T, kind: 'assistant', text });
const tool = (name: string): TranscriptEvent => ({ seq: ++n, t: T, kind: 'tool_use', toolUseId: `t${n}`, name, input: {} });
const done = (): TranscriptEvent => ({ seq: ++n, t: T, kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 });

const work = (over: Partial<WorkItem> = {}): WorkItem =>
  ({ id: 'w1', title: 'A request', brief: 'Do the thing', priority: 'normal', status: 'open', requestedBy: { userId: 'ben', displayName: 'Ben' }, requesters: [], humanAsked: true, createdAt: T, updatedAt: T, sessionIds: [], keys: [], overlaps: [], notes: [{ at: T, by: 'x', text: 'a long log nobody needs here' }], ...over }) as WorkItem;

test('chatLines: the person, the orchestrator and notices that need them; tools, results and routine turns are left out', () => {
  n = 0;
  const evs = [user('build the thing', 'human'), tool('Bash'), say('Filed w12 for it.'), done(), user('[worker update] w12: progress'), say('-'), done()];
  const lines = chatLines(evs, 0);
  assert.deepEqual(
    lines.map((l) => [l.from, l.text]),
    [
      ['person', 'build the thing'],
      ['orchestrator', 'Filed w12 for it.'],
    ],
  );
});

test('chatLines: only after the seq asked, at most max, and a [for you] mark is kept', () => {
  n = 0;
  const evs = [user('one', 'human'), say('first'), done(), user('two', 'human'), say('[for you] second'), done()];
  const lines = chatLines(evs, 2);
  assert.deepEqual(
    lines.map((l) => [l.from, l.text, !!l.forYou]),
    [
      ['person', 'two', false],
      ['orchestrator', 'second', true],
    ],
  );
  assert.equal(chatLines(evs, 0, 1).length, 1);
  assert.equal(chatLines(evs, 0, 1)[0].text, 'second');
});

test('chatLines: a line carries its pictures, the ones the person sent and the kept copies of what the orchestrator showed (w8938)', () => {
  n = 0;
  const shot = { id: 'img-1', mediaType: 'image/png' };
  const kept = { id: 'img-2', mediaType: 'image/png', path: '/srv/fff/review/w12/after.png' };
  const evs = [{ ...user('see this', 'human'), images: [shot] }, { ...say('After: ![after](</srv/fff/review/w12/after.png>)'), images: [kept] }, done(), user('plain', 'human'), say('No pictures here.'), done()] as TranscriptEvent[];
  const lines = chatLines(evs, 0);
  assert.deepEqual(lines[0].images, [shot]);
  assert.deepEqual(lines[1].images, [kept]);
  assert.ok(!('images' in lines[2]) && !('images' in lines[3]), 'a line without pictures carries no field');
});

test('slimWork keeps what a card needs and drops the log', () => {
  const s = slimWork(work({ brief: 'x'.repeat(5000) }));
  assert.equal(s.id, 'w1');
  assert.ok(s.brief.length <= 1200);
  assert.equal((s as unknown as { notes?: unknown }).notes, undefined);
});

test('cardsOf keeps each kind and its key, and slims the request', () => {
  const w = work();
  const items: OnYouItem[] = [
    { kind: 'permission', key: 'p:r1', at: T, holds: true, sessionId: 's1', requestId: 'r1' },
    { kind: 'wait', key: 'w:w1', at: T, holds: false, item: { w, live: {} as never, ask: 'answer', mine: true, on: ['Ben'], since: T, text: 'Pick one' } },
    { kind: 'ask', key: 'a:s2:5', at: T, holds: false, item: { sessionId: 's2', a: { seq: 5, at: T, ask: { question: 'Which?', options: [{ label: 'This one', description: '' }] } } } },
  ];
  const cards = cardsOf(items);
  assert.deepEqual(
    cards.map((c) => [c.kind, c.key]),
    [
      ['permission', 'p:r1'],
      ['wait', 'w:w1'],
      ['ask', 'a:s2:5'],
    ],
  );
  const wait = cards[1];
  assert.ok(wait.kind === 'wait' && wait.text === 'Pick one' && !('notes' in wait.w) && !('live' in wait));
});

test("recentTitles: the person's own open requests, newest first", () => {
  const list = [
    work({ id: 'w1', title: 'old', updatedAt: '2026-12-01T00:00:00Z' }),
    work({ id: 'w2', title: 'new', updatedAt: '2026-12-09T00:00:00Z' }),
    work({ id: 'w3', title: 'someone else', requestedBy: { userId: 'scott', displayName: 'Scott' } }),
  ];
  assert.deepEqual(recentTitles(list, 'Ben'), ['new', 'old']);
  assert.deepEqual(recentTitles(list, 'cassidy'), []);
});

// w8983 (ben: "a long line is cut at 8,000 characters with nothing said"): a cut line carries its whole length, and the
// whole text is read back by its seq, as the chat draws it (its [for you] mark off), but not cut.
test('chatLines: a line over LINE_MAX is cut and says how long it was; wholeLine gives it back whole', () => {
  n = 0;
  const long = 'a'.repeat(LINE_MAX + 500);
  const evs = [user(long, 'human'), say(`[for you] ${long}`), done(), user('short', 'human'), tool('Bash')];
  const lines = chatLines(evs, 0);
  assert.deepEqual(
    lines.map((l) => [l.from, l.text.length, l.full]),
    [
      ['person', LINE_MAX, LINE_MAX + 500],
      ['orchestrator', LINE_MAX, LINE_MAX + 500],
      ['person', 5, undefined],
    ],
  );
  assert.equal(lines[0].text.at(-1), '…');
  assert.equal(wholeLine(evs, 1), long);
  assert.equal(wholeLine(evs, 2), long);
  assert.equal(wholeLine(evs, 4), 'short');
  // A tool call, a result and a seq that is not there are no chat line.
  assert.equal(wholeLine(evs, 5), undefined);
  assert.equal(wholeLine(evs, 3), undefined);
  assert.equal(wholeLine(evs, 99), undefined);
});
