// w11643 (lothsahn: "Why do I have a 1 next to all projects on the tab if nothing is waiting on me?", "Still says 1"): the
// tabs' numbers, the Waiting on input list and the other-chats lookup come from one list, on every kind of hub, and each
// way a card opens or closes moves the mark a page left open checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Auth } from './auth.ts';
import { CellProxy } from './cellProxy.ts';
import { checkNoticesAnswer } from './cellNotices.ts';
import { WaitingRead } from './forMePoll.ts';
import type { Projects } from './projects.ts';
import { withCounts, type TabCountDeps } from './tabCounts.ts';
import { tmpDir } from './testTmp.ts';
import { BEN, firstTurn, setupOnMachine } from './orchestratorsTestKit.ts';
import { allWaiting, onYou, waitMark } from '../shared/waiting.ts';
import { formatOtherChatsLookup, remoteSnapshot, workerCardsOf } from '../shared/crossChatAsk.ts';
import { replyText } from '../shared/replies.ts';
import type { WorkItem } from '../shared/types.ts';

const TABS = [{ id: 'final-factory', name: 'Final Factory' }, { id: 'ffu', name: 'FFU' }];
const deps = (o: Partial<TabCountDeps> = {}): TabCountDeps => ({ cellMode: false, portalOnly: true, own: () => 1, badgeOf: (id) => (id === 'ffu' ? 2 : 3), hasCell: () => true, downOf: () => false, ...o });

test("on a portal-only hub Final Factory's tab shows its own cell's count, never the portal's", () => {
  assert.deepEqual(withCounts(TABS, 'loth', deps()).map((t) => t.waiting), [3, 2]);
  assert.deepEqual(withCounts(TABS, 'loth', deps({ portalOnly: false })).map((t) => t.waiting), [1, 2], 'a legacy hub is Final Factory');
  const [ff] = withCounts(TABS, 'loth', deps({ badgeOf: () => undefined, downOf: () => true }));
  assert.deepEqual([ff.waiting, ff.down], [undefined, true], 'a silent cell: no number, and marked down');
});

test('All projects counts every project and the portal, and says where', () => {
  const tabs = withCounts(TABS, 'loth', deps());
  assert.deepEqual(allWaiting(tabs, 1), { n: 6, title: '6 waiting on you: All projects chat 1, Final Factory 3, FFU 2' });
  assert.deepEqual(allWaiting([{ name: 'FFU' }, { name: 'Wingman', waiting: 1 }]), { n: 1, title: '1 waiting on you: Wingman 1 (not counted, no answer lately: FFU)' });
  assert.equal(allWaiting(undefined).n, 0);
});

async function room(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const { store, chat, call, agents } = env;
  const ben = chat(BEN).info;
  store.onEvent = (sid, e) => env.o.observeAsk(sid, e);
  await call(ben, 'request_work', { title: 'Steam Deck controls', brief: 'Do it.' });
  let n = 0;
  const ask = () => {
    const toolUseId = `ask${++n}`;
    store.append(ben.id, { kind: 'tool_use', toolUseId, name: 'mcp__sandboxes__ask_person', input: { question: 'May I update the portal now?', options: [{ label: 'Yes, update it', description: '', recommended: true }, { label: 'No, wait', description: '' }] } });
    store.append(ben.id, { kind: 'tool_result', toolUseId, isError: false, text: 'Shown' });
    return ben.openAsks!.at(-1)!;
  };
  const me = { userId: 'ben', displayName: 'Ben', reviewer: false, role: 'owner' };
  const list = () => onYou({ sessions: [...store.sessions.values()], work: [...store.work.values()], live: agents.workLive(), me, orchestratorId: ben.id }).items;
  const mark = () => waitMark({ sessions: [...store.sessions.values()], work: store.work.values() });
  return { ...env, ben, ask, list, mark };
}

for (const [how, words] of [['a click on an option', 'Yes, update it'], ['a direct reply in other words', 'Go ahead, but only after the tests pass']] as const) {
  test(`a card answered by ${how} leaves the count at once, and the mark moves`, async (t) => {
    const { store, ben, ask, list, mark } = await room(t);
    const before = mark();
    const card = ask();
    assert.equal(list().length, 1);
    const open = mark();
    assert.notEqual(open, before);
    assert.equal(mark(), open, 'nothing happened: the same mark');
    store.append(ben.id, { kind: 'user', from: 'human', text: replyText(words, { from: 'your orchestrator', seq: card.seq, at: card.at, excerpt: card.ask.question }) } as never);
    assert.equal(ben.openAsks, undefined);
    assert.equal(list().length, 0);
    assert.equal(mark(), before);
  });
}

test('a card its orchestrator closes leaves the count at once, and the mark moves', async (t) => {
  const { ben, ask, list, mark, call } = await room(t);
  const before = mark();
  const card = ask();
  const c = await call(ben, 'close_question', { seq: card.seq, why: 'It was answered in another chat' });
  assert.equal(c.isError, false, c.text);
  assert.equal(list().length, 0);
  assert.equal(mark(), before);
});

const NOW = Date.now();
const standing = (worker: string, extra = {}) => ({ key: 'k1', kind: 'declared', question: 'Which Steam Deck layout ships?', who: ['Ben'], to: ['ben'], at: new Date().toISOString(), worker, previews: [], prs: [], ...extra }) as unknown as WorkItem['needsYou'];

test("a worker's card is counted, moves the mark, and the other-chats lookup names it (w11184 was in neither)", async (t) => {
  const { store, list, mark, call, dispatcher } = await room(t);
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: controls', work_id: 'w1' });
  const worker = store.sessions.get(/Started agent (\w+)/.exec(started.text)![1])!;
  await firstTurn(worker);
  const w = store.work.get('w1')!;
  const at = new Date().toISOString();
  Object.assign(worker, { status: 'idle', lastResult: 'Two layouts are ready.\n\nw1: still open: waiting on Ben to pick a layout', lastResultAt: at, lastActivityAt: at });
  w.status = 'active';
  const before = mark();
  w.needsYou = standing(worker.id);
  assert.notEqual(mark(), before);
  const items = list();
  assert.deepEqual(items.map((i) => i.key), ['w:w1']);

  const snap = remoteSnapshot('Final Factory', { status: 200, body: JSON.stringify({ snapshot: null, cards: workerCardsOf(items) }) });
  assert.equal(snap.unread, undefined);
  const text = formatOtherChatsLookup('Ben', [snap], NOW);
  assert.match(text, /Requests waiting on them \(1\)/);
  assert.match(text, /\[w1\] Steam Deck controls.*Which Steam Deck layout ships\?/);

  w.needsYou = standing(worker.id, { answered: { at: new Date().toISOString(), by: 'Ben' } });
  assert.equal(mark(), before);
});

test('a project that cannot be read is said to be unread, never shown as nothing open', () => {
  for (const r of [undefined, { status: 503, body: '{}' }, { status: 200, body: 'oops' }, { status: 200, body: 'null' }, { status: 200, body: '{"snapshot":{"open":1}}' }]) {
    const s = remoteSnapshot('FFU', r);
    assert.equal(s.unread, true, JSON.stringify(r));
    assert.match(formatOtherChatsLookup('Ben', [s], NOW), /FFU\n\(could not be read just now/);
  }
});

test('a dropped read is not kept, so the count after a change is of now', async () => {
  let reads = 0;
  let release: (() => void)[] = [];
  const inputs = (n: number) => ({ n }) as never;
  const w = new WaitingRead(() => inputs(++reads), () => 1000, () => new Promise((r) => release.push(() => r(inputs(100)))));
  assert.equal(w.inputs(), w.inputs(), 'kept');
  assert.equal(reads, 1);
  w.drop();
  w.inputs();
  assert.equal(reads, 2);
  // A read in steps begun before the change answers after it: thrown away.
  w.drop();
  const old = w.ready();
  w.drop();
  release.splice(0).forEach((f) => f());
  await old;
  assert.deepEqual(w.inputs(), { n: 3 });
});

test("a card closed in another project: the hub has its new count with its next notices ask, not its next badge poll", { timeout: 30_000 }, async (t) => {
  assert.deepEqual(checkNoticesAnswer({ boot: 'b', seq: 0, notices: [], waits: 'a1' }), { boot: 'b', seq: 0, notices: [], waits: 'a1' });
  assert.deepEqual(checkNoticesAnswer({ boot: 'b', seq: 0, notices: [], waits: '<x>' }), { boot: 'b', seq: 0, notices: [] });

  const secrets = tmpDir('w11643-');
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'ffu'), `${randomBytes(32).toString('hex')}\n`);
  const cellState = { waits: 'm1' as string | undefined, n: 1, badges: 0, badgeDown: false };
  const server = http.createServer((req, res) => {
    req.resume().on('end', () => {
      const badge = req.url === '/internal/badge';
      if (badge) cellState.badges++;
      const answer = badge ? { counts: { loth: cellState.n } } : { boot: 'b', seq: 0, notices: [], waits: cellState.waits };
      res.writeHead(badge && cellState.badgeDown ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const cell = { id: 'ffu', protocol: 'http:' as const, host: '127.0.0.1', port: (server.address() as { port: number }).port, remote: false };
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => [cell], list: () => [{ id: 'ffu', name: 'FFU' }] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
  });
  await proxy.pollNotices();
  assert.equal(proxy.badgeOf('ffu', 'loth'), 1);
  await proxy.pollNotices();
  assert.equal(cellState.badges, 1, 'the same mark: not asked again');

  Object.assign(cellState, { waits: 'm2', n: 0, badgeDown: true });
  await proxy.pollNotices();
  cellState.badgeDown = false;
  await proxy.pollNotices();
  assert.equal(proxy.badgeOf('ffu', 'loth'), 0, 'a failed count is asked again at the next notices ask');
  const asked = cellState.badges;
  cellState.waits = undefined;
  await proxy.pollNotices();
  assert.equal(cellState.badges, asked, 'an older cell says no mark: the badge poll alone, as before');
});
