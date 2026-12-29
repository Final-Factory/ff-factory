import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { HELD_MARK, inPersonWords } from '../shared/conditional.ts';
import { EXCERPT_CHARS, REACTION_PALETTE, REPLY_MARK, excerptOf, isEmoji, parseReaction, reactionRemovedText, reactionText, reactionsByMessage, replyText, sentText, splitReply, splitSent, type Quoted } from '../shared/replies.ts';
import { grantCovers, grantWords, mentions, sentencesOf, type GateNeed, type ReactionGrant } from '../shared/reactionGrant.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { useFakeVault } from './testVault.ts';

// Every Claude process runs on a vault token (w1078): these tests start orchestrators, workers or standing agents.
useFakeVault();

/** w866: replying to a message and reacting to it in a person's orchestrator chat (shared/replies.ts, Orchestrators.quoteOf/react). */

/** What the orchestrator's model was handed, message by message: the text the SDK's input stream carried. */
const input: string[] = [];
const fake = fakeQuery({ stepMs: 1 });
setQueryForTesting(((args: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: never }) => {
  const prompt = (async function* () {
    for await (const m of args.prompt) {
      const c = m.message.content;
      input.push(typeof c === 'string' ? c : (c as { type: string; text?: string }[]).map((b) => b.text ?? '').join(' '));
      yield m;
    }
  })();
  return fake({ ...args, prompt } as never);
}) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...LOTH, role: 'member' },
];
const T0 = new Date().toISOString();

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-replies-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    intake: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  t.after(async () => {
    o.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  return { store, o, agents, sessions, call };
}

const quoted = (over: Partial<Quoted> = {}): Quoted => ({ seq: 42, from: 'the orchestrator', at: '2026-10-10T08:31:09.000Z', excerpt: 'Shall I start w900 on slot2?', ...over });

// ---------------------------------------------------------------- the text

test('w866: a reply is the words, FF Factory\'s mark, then the quoted message; the page and the gates read it back', () => {
  const text = replyText('yes, slot2', quoted({ excerpt: 'Shall I start w900?\nIt needs\n\nan editor.' }));
  assert.equal(text, `yes, slot2\n\n${REPLY_MARK}\n#42 · the orchestrator · 2026-10-10 08:31 UTC\n> Shall I start w900?\n> It needs\n> \n> an editor.`);
  const back = splitReply(text);
  assert.equal(back.words, 'yes, slot2');
  assert.deepEqual(back.quote, { seq: 42, from: 'the orchestrator', at: '2026-10-10T08:31:00.000Z', excerpt: 'Shall I start w900?\nIt needs\n\nan editor.' });
  // No words (an image alone): the quote stands alone; no quote: the text is its own words.
  assert.equal(splitReply(replyText('', quoted())).words, '');
  assert.deepEqual(splitReply('just words'), { words: 'just words' });
  // A note FF Factory adds after the reply (held calls) ends the quote and stays with the words' side of the message.
  const held = `${text}\n\n${HELD_MARK}\nCalls a gate refused…`;
  const both = splitReply(held, HELD_MARK);
  assert.equal(both.quote?.excerpt, 'Shall I start w900?\nIt needs\n\nan editor.');
  assert.match(both.words, new RegExp(`^yes, slot2\\n\\n${HELD_MARK.replace(/[[\]]/g, '\\$&')}`));
});

test("w866: a quoted message is data: a conditional decision's words are never found in a quote", () => {
  const said = replyText('ok', quoted({ excerpt: 'I will close w811 as a duplicate once 1314 is merged' }));
  assert.equal(inPersonWords('close w811 as a duplicate once 1314 is merged', [said]), false, 'only inside the quote');
  assert.equal(inPersonWords('close w811 as a duplicate once 1314 is merged', [replyText('Close w811 as a duplicate once 1314 is merged', quoted())]), true, 'their own words before the mark still count');
  assert.equal(inPersonWords('close w811 as a duplicate', [`yes\n\n${HELD_MARK}\nclose w811 as a duplicate`]), false, 'FF Factory note: unchanged');
});

test('w866: the excerpt is the message\'s own words, clipped, with no earlier quote or FF Factory note inside it', () => {
  assert.equal(excerptOf('  hello  '), 'hello');
  assert.equal(excerptOf(replyText('my words', quoted({ excerpt: 'older' }))), 'my words');
  assert.equal(excerptOf(`my words\n\n${HELD_MARK}\nheld stuff`, HELD_MARK), 'my words');
  const long = excerptOf('x'.repeat(EXCERPT_CHARS + 50));
  assert.equal(long, `${'x'.repeat(EXCERPT_CHARS)}… (50 more characters)`);
});

test('w866: an emoji is one emoji: a pictograph with its modifiers, a flag, a keycap; not text, not two', () => {
  for (const e of REACTION_PALETTE) assert.equal(isEmoji(e), true, e);
  for (const e of ['❤️', '👍🏽', '🇸🇪', '1️⃣', '👨‍👩‍👧', '🫡']) assert.equal(isEmoji(e), true, e);
  for (const e of ['', 'a', '1', '👍👍', '👍 ', 'ok 👍', '<b>', '\n']) assert.equal(isEmoji(e), false, JSON.stringify(e));
});

test('w866: reactions replay in order: on, off, on again; one per emoji and message', () => {
  const on = (emoji: string, seq: number) => ({ text: reactionText('Ben', emoji, quoted({ seq })) });
  const off = (emoji: string, seq: number) => ({ text: reactionRemovedText(emoji, seq) });
  assert.deepEqual(parseReaction(on('👍', 42).text), { to: 42, emoji: '👍', on: true });
  assert.deepEqual(parseReaction(off('👍', 42).text), { to: 42, emoji: '👍', on: false });
  assert.equal(parseReaction('[worker update] agent "x" finished'), undefined);
  assert.equal(parseReaction('[reaction] it was nice'), undefined);
  const m = reactionsByMessage([on('👍', 42), on('🎉', 42), on('👍', 42), on('❓', 7), off('🎉', 42), { text: 'unrelated' }, off('❓', 7), off('👀', 9)]);
  assert.deepEqual([...m], [[42, ['👍']]]);
});

// ---------------------------------------------------------------- the orchestrator's input

/** A personal orchestrator for Lothsahn with a chat to reply to: [its answer, a relayed worker update, his own message]. */
function chat(t: Parameters<typeof setup>[0]) {
  const env = setup(t);
  const loth = env.o.personalFor(LOTH);
  const { store } = env;
  const id = loth.info.id;
  const answer = store.append(id, { kind: 'assistant', text: 'Shall I start w900 on slot2?\nIt needs an editor.' });
  const update = store.append(id, { kind: 'user', from: 'system', uuid: 'wu1', text: '[worker update] agent "w900: fix the belts" (session s-1) finished a turn. Its final message:\n\nDone: PR #12 is up.', requestedBy: LOTH });
  const mine = store.append(id, { kind: 'user', from: 'human', uuid: 'h1', text: 'Close w811 as a duplicate once 1314 is merged', requestedBy: LOTH });
  const tool = store.append(id, { kind: 'tool_use', toolUseId: 'tu1', name: 'list_work', input: {} });
  return { ...env, loth, id, answer, update, mine, tool };
}

const sentAfter = (n: number) => input.slice(n);

test('w866 reply: the orchestrator\'s input carries the message replied to, quoted after the person\'s words, for the orchestrator\'s answer, a relayed worker update and their own message', async (t) => {
  const { agents, o, id, answer, update, mine, sessions } = chat(t);
  for (const [target, from, excerpt] of [
    [answer, 'the orchestrator', 'Shall I start w900 on slot2?\n> It needs an editor.'],
    [update, 'a [worker update] line', 'finished a turn. Its final message:\n> \n> Done: PR #12 is up.'],
    [mine, 'Lothsahn', 'Close w811 as a duplicate once 1314 is merged'],
  ] as const) {
    const before = input.length;
    await agents.sendWithAttachments(id, o.replyWords(id, 'yes, slot2', target.seq), 'human', { requestedBy: LOTH });
    await until('the orchestrator was handed the reply', () => sentAfter(before).length === 1);
    const seen = sentAfter(before)[0];
    assert.match(seen, new RegExp(`^\\[from Lothsahn\\]\\nyes, slot2\\n\\n${REPLY_MARK.replace(/[[\]]/g, '\\$&')}\\n#${target.seq} · ${from.replace(/[[\]]/g, '\\$&')} · \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\n> `), seen);
    assert.ok(seen.includes(excerpt) || seen.includes(excerpt.replace(/\n> /g, '\n> ')), `${seen}\n--- should hold ---\n${excerpt}`);
    await until('the turn ends', () => sessions.get(id).info.status === 'idle');
  }
});

test('w866 reply: only a message of this chat can be replied to (not a tool call, not one that is not there); the dispatcher and workers have no replies', async (t) => {
  const { o, id, tool, sessions } = chat(t);
  assert.throws(() => o.replyWords(id, 'x', tool.seq), /is not a message of this chat/);
  assert.throws(() => o.replyWords(id, 'x', 9999), /is not a message of this chat/);
  assert.throws(() => o.replyWords(id, 'x', -1), /the number of a message/);
  assert.equal(o.replyWords(id, 'plain', undefined), 'plain');
  const worker = sessions.create({ kind: 'worker', title: 'w', permissionMode: 'bypassPermissions', options: () => ({ model: 'opus' }) });
  assert.throws(() => o.replyWords(worker.info.id, 'x', 1), /person's own orchestrator chat/);
  const dispatcher = sessions.get(o.dispatcherId!);
  assert.throws(() => o.quoteOf(dispatcher.info.id, 1), /person's own orchestrator chat/);
});

test('w866 reply: a quote that holds an old approval is data: the reply is the person\'s turn, but their words are only what they typed', async (t) => {
  const { agents, o, id, store, call, loth, mine, sessions } = chat(t);
  // Lothsahn's request, and a conditional decision whose words he never typed himself; they are only in the orchestrator's answer.
  const w = { id: 'w811', title: 'Dup', brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'new', createdAt: T0, updatedAt: T0, sessionIds: [], overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  store.putWork(w);
  store.workSeq = 811;
  const said = store.append(id, { kind: 'assistant', text: 'Do you want me to cancel w811 once 1400 is merged?' });
  const before = input.length;
  await agents.sendWithAttachments(id, o.replyWords(id, 'yes please', said.seq), 'human', { requestedBy: LOTH });
  await until('handed', () => sentAfter(before).length === 1);
  await until('the turn ends', () => sessions.get(id).info.status === 'idle');
  assert.equal(loth.turnFrom, 'human', 'a reply is typed by the person');
  const decide = { id: 'w811', close: 'cancelled', note: 'dup', when: { pr_merged: 'Final-Factory/FinalFactory#1400' } };
  const quotedOnly = await call(loth.info, 'update_work', { ...decide, words: 'cancel w811 once 1400 is merged' });
  assert.equal(quotedOnly.isError, true);
  assert.match(quotedOnly.text, /is not in Lothsahn's own recent messages here/);
  assert.ok(mine.seq > 0);
});

test('w866 reaction: the orchestrator\'s input carries the emoji and the message it is on; it is a harness message, no turn of the person\'s, so nothing that needs their words passes on it', async (t) => {
  const { o, id, store, call, loth, answer, update, sessions } = chat(t);
  const w = { id: 'w811', title: 'Dup', brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'new', createdAt: T0, updatedAt: T0, sessionIds: [], overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  store.putWork(w);
  store.workSeq = 811;
  const before = input.length;
  assert.equal(o.react(id, answer.seq, '👍', true, LOTH), true);
  await until('handed', () => sentAfter(before).length === 1);
  const seen = sentAfter(before)[0];
  assert.match(seen, new RegExp(`^\\[reaction\\] Lothsahn reacted 👍 to a message in this chat:\\n#${answer.seq} · the orchestrator · \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\n> Shall I start w900 on slot2\\?\\n> It needs an editor\\.\\n\\n`), seen);
  assert.match(seen, /👍 or ✅ = yes, go ahead/);
  assert.match(seen, /This is your own message and Lothsahn answered it with a yes\. FF Factory counts that click as Lothsahn's OWN WORDS for the action that message proposes, and for nothing else in this turn/);
  assert.ok(!seen.startsWith('[from'), 'a harness message, not dressed as a person');
  await until('the turn ends', () => sessions.get(id).info.status === 'idle');
  // Its turn is the harness's: the gates that need the person's own turn refuse, as they do for a timer.
  assert.equal(loth.turnFrom, 'system');
  // (w5896: his own earlier words quoted would carry the decision; without them the click alone does not.)
  const refused = await call(loth.info, 'update_work', { id: 'w811', close: 'cancelled', note: 'dup', when: { pr_merged: 'Final-Factory/FinalFactory#1400' } });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /recorded only on Lothsahn's own words/);
  // The person's budgets do not start again for a click (personWrote), and a click on a relayed line works the same.
  const before2 = input.length;
  o.react(id, update.seq, '❓', true, LOTH);
  await until('handed', () => sentAfter(before2).length === 1);
  assert.match(sentAfter(before2)[0], /reacted ❓ to a message in this chat:\n#\d+ · a \[worker update\] line · .*\n> \[worker update\] agent "w900: fix the belts"/);
  assert.match(sentAfter(before2)[0], /It is a click, not Lothsahn's own words, so what needs their own words \(approving or declining a request, deleting, settings, deploys, a release\) still needs them to say it/);
});

test('w866 reaction: one per emoji and message; taking it back is recorded and not sent; bad targets and bad emoji are refused', async (t) => {
  const { o, id, store, answer, tool, sessions } = chat(t);
  await (async () => {
    const before = input.length;
    assert.equal(o.react(id, answer.seq, '👍', true, LOTH), true);
    assert.equal(o.react(id, answer.seq, '👍', true, LOTH), false, 'already there: nothing sent twice');
    await until('handed', () => sentAfter(before).length === 1);
    await until('the turn ends', () => sessions.get(id).info.status === 'idle');
    assert.equal(sentAfter(before).length, 1);
  })();
  const n = input.length;
  assert.equal(o.react(id, answer.seq, '👍', false, LOTH), true);
  assert.equal(o.react(id, answer.seq, '👍', false, LOTH), false, 'not there any more');
  assert.equal(o.react(id, answer.seq, '🎉', false, LOTH), false, 'never was');
  assert.equal(input.length, n, 'taking one back tells the orchestrator nothing');
  const marks = reactionsByMessage(store.readTranscript(id).flatMap((e) => (e.kind === 'user' || e.kind === 'system' ? [e] : [])));
  assert.equal(marks.size, 0, 'the chat shows none');
  assert.ok(store.readTranscript(id).some((e) => e.kind === 'system' && e.text === reactionRemovedText('👍', answer.seq)));
  assert.throws(() => o.react(id, answer.seq, 'thumbs up', true, LOTH), /one emoji/);
  assert.throws(() => o.react(id, answer.seq, '👍👍', true, LOTH), /one emoji/);
  assert.throws(() => o.react(id, tool.seq, '👍', true, LOTH), /is not a message of this chat/);
});

// ---------------------------------------------------------------- a click is the person's own words for the proposal (w1039)

const item = (over: Partial<WorkItem> & { id: string }): WorkItem =>
  ({ title: over.id, brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: false, status: 'new', createdAt: T0, updatedAt: T0, sessionIds: [], overlaps: [], asks: 0, log: [], ...over }) as unknown as WorkItem;
const pending = (id: string) => item({ id, approval: { state: 'pending' } as never, source: { kind: 'ffbox' } as never });

/** Ben's personal orchestrator (an owner and a reviewer) with its own proposals to react to. */
function benChat(t: Parameters<typeof setup>[0], texts: string[]) {
  const env = setup(t);
  const ben = env.o.personalFor(BEN);
  const id = ben.info.id;
  const msgs = texts.map((text) => env.store.append(id, { kind: 'assistant', text }));
  return { ...env, ben, id, msgs };
}

/** Click, let the orchestrator's turn end (it ends a harness turn: lastFrom stays 'system'), and return what it was handed. */
async function click(env: ReturnType<typeof benChat>, seq: number, emoji: string, on = true) {
  const before = input.length;
  env.o.react(env.id, seq, emoji, on, BEN);
  if (on) await until('handed', () => sentAfter(before).length === 1);
  await until('the turn ends', () => env.sessions.get(env.id).info.status === 'idle');
  return sentAfter(before)[0];
}

test('w1039: a 👍 on "shall I approve w5?" approves w5 as Ben\'s own words, once, with the click and the sentence in the log; w6 is not covered', async (t) => {
  const env = benChat(t, ['Two are waiting.\nShall I approve w5 (the belt fix from FFBox)? w6 is the other one.']);
  env.store.putWork(pending('w5'));
  env.store.putWork(pending('w6'));
  env.store.workSeq = 6;
  const seen = await click(env, env.msgs[0].seq, '👍');
  assert.match(seen, /This is your own message and Ben answered it with a yes/);
  assert.equal(env.ben.turnFrom, 'system', 'still the harness\'s turn: the click is scoped, not a typed turn');
  const w6 = await env.call(env.ben.info, 'update_work', { id: 'w6', approve: true });
  assert.equal(w6.isError, true, 'the sentence names w5 and approve; w6 is in another sentence');
  assert.match(w6.text, /this turn is the harness's/);
  assert.match(w6.text, /👍 on #\d+ covers only the action and the requests one sentence/);
  assert.equal(env.store.work.get('w6')?.approval?.state, 'pending');
  const ok = await env.call(env.ben.info, 'update_work', { id: 'w5', approve: true });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(env.store.work.get('w5')?.approval?.state, 'approved');
  assert.ok(env.store.work.get('w5')!.log.some((l) => l.includes(`Ben's own answer: 👍 on #${env.msgs[0].seq}: "...Shall I approve w5 (the belt fix from FFBox)?..."`)), env.store.work.get('w5')!.log.join('\n'));
  // Another action on the same request is not what was proposed.
  const close = await env.call(env.ben.info, 'update_work', { id: 'w5', close: 'cancelled', note: 'x' });
  assert.equal(close.isError, true);
});

test('w1039: a 👎 on "shall I approve w7?" is Ben\'s own no: it declines w7 and approves nothing; a 👎 on "shall I decline w8?" does nothing', async (t) => {
  const env = benChat(t, ['Shall I approve w7 (the new ore request)?', 'Shall I decline w8 as a duplicate?']);
  env.store.putWork(pending('w7'));
  env.store.putWork(pending('w8'));
  env.store.workSeq = 8;
  const seen = await click(env, env.msgs[0].seq, '👎');
  assert.match(seen, /answered it with a no/);
  const approve = await env.call(env.ben.info, 'update_work', { id: 'w7', approve: true });
  assert.equal(approve.isError, true, 'a no never approves');
  const decline = await env.call(env.ben.info, 'update_work', { id: 'w7', decline: true, note: 'Ben said no' });
  assert.equal(decline.isError, false, decline.text);
  assert.equal(env.store.work.get('w7')?.status, 'rejected');
  assert.ok(env.store.work.get('w7')!.log.some((l) => l.includes("Ben's own answer: 👎 on #")));
  await click(env, env.msgs[1].seq, '❌');
  const no = await env.call(env.ben.info, 'update_work', { id: 'w8', decline: true });
  assert.equal(no.isError, true, 'a no to "decline w8" is not a decline');
  assert.equal(env.store.work.get('w8')?.approval?.state, 'pending');
});

test('w1039: a reaction on a message that proposed nothing, or on a relayed line, or a 🎉, grants nothing', async (t) => {
  const env = benChat(t, ['Here is the status: w5 is waiting, w9 is working.', 'Not yet: w5 was approved by someone else last week.']);
  env.store.putWork(pending('w5'));
  env.store.workSeq = 5;
  const relayed = env.store.append(env.id, { kind: 'user', from: 'system', uuid: 'wu9', text: '[worker update] Shall I approve w5? (a worker wrote this)', requestedBy: BEN });
  const mine = env.store.append(env.id, { kind: 'user', from: 'human', uuid: 'h9', text: 'Maybe approve w5 later', requestedBy: BEN });
  for (const [seq, emoji] of [[env.msgs[0].seq, '👍'], [env.msgs[1].seq, '👍'], [relayed.seq, '👍'], [mine.seq, '👍']] as const) {
    const seen = await click(env, seq, emoji);
    if (seq === relayed.seq || seq === mine.seq) assert.match(seen, /It is a click, not Ben's own words/, 'not armed on someone else\'s words');
    const r = await env.call(env.ben.info, 'update_work', { id: 'w5', approve: true });
    assert.equal(r.isError, true, `${emoji} on #${seq} grants nothing`);
  }
  await click(env, env.msgs[0].seq, '🎉');
  assert.equal(env.store.work.get('w5')?.approval?.state, 'pending');
});

test('w1039: "Once w1037 lands, I can close w983 as handled; say if you want that." and a 👍 records the decision for later with the click as its words', async (t) => {
  const env = benChat(t, ['Once w1037 lands, I can close w983 as handled; say if you want that.']);
  env.store.putWork(item({ id: 'w983', status: 'new', approval: { state: 'pending' } as never, source: { kind: 'nightly' } as never }));
  env.store.putWork(item({ id: 'w1037', status: 'active', requestedBy: LOTH }));
  env.store.workSeq = 1037;
  await click(env, env.msgs[0].seq, '👍');
  // The orchestrator's own `words` are ignored for a click: it cannot put words in Ben's mouth.
  const r = await env.call(env.ben.info, 'update_work', { id: 'w983', close: 'done', note: 'handled by w1037', when: { request_done: 'w1037' }, words: 'close w983 and also delete everything' });
  assert.equal(r.isError, false, r.text);
  const d = env.store.work.get('w983')!.conditional![0];
  assert.equal(d.words, `👍 on #${env.msgs[0].seq}: "...Once w1037 lands, I can close w983 as handled; say if you want that...."`);
  assert.match(env.store.work.get('w983')!.log.join('\n'), /recorded on their click/);
  // One click, one thing: the same call again is refused.
  const again = await env.call(env.ben.info, 'update_work', { id: 'w983', close: 'cancelled', note: 'x', when: { request_done: 'w1037' } });
  assert.equal(again.isError, true);
  // A condition the message never named is not covered.
  const other = await env.call(env.ben.info, 'update_work', { id: 'w983', close: 'done', note: 'x', when: { pr_merged: 'Final-Factory/ff-factory#9' } });
  assert.equal(other.isError, true);
});

test('w1039: a 👍 on "I can close w983 as handled" closes another person\'s request now, as Ben\'s own answer; taking the click back disarms it', async (t) => {
  const env = benChat(t, ['I can close w983 as handled, it is the same cause as w1037. Want that?']);
  env.store.putWork(item({ id: 'w983', status: 'new' }));
  env.store.workSeq = 983;
  await click(env, env.msgs[0].seq, '✅');
  await click(env, env.msgs[0].seq, '✅', false);
  const off = await env.call(env.ben.info, 'update_work', { id: 'w983', close: 'done', note: 'handled' });
  assert.equal(off.isError, true, 'the click was taken back');
  await click(env, env.msgs[0].seq, '👍');
  const r = await env.call(env.ben.info, 'update_work', { id: 'w983', close: 'done', note: 'handled' });
  assert.equal(r.isError, false, r.text);
  assert.equal(env.store.work.get('w983')?.status, 'done');
  assert.match(env.store.work.get('w983')!.log.join('\n'), /on Ben's own answer, 👍 on #\d+: "...I can close w983 as handled/);
});

test('w1039: someone else clicking in Ben\'s chat arms nothing; a proposal older than two days arms nothing', async (t) => {
  const env = benChat(t, ['Shall I approve w5?']);
  env.store.putWork(pending('w5'));
  env.store.workSeq = 5;
  const before = input.length;
  env.o.react(env.id, env.msgs[0].seq, '👍', true, LOTH);
  await until('handed', () => sentAfter(before).length === 1);
  assert.match(sentAfter(before)[0], /It is a click, not Lothsahn's own words/);
  await until('the turn ends', () => env.sessions.get(env.id).info.status === 'idle');
  const r = await env.call(env.ben.info, 'update_work', { id: 'w5', approve: true });
  assert.equal(r.isError, true);
});

// ---------------------------------------------------------------- the text rules (shared/reactionGrant.ts)

test('w1039: grantCovers wants the request and the action in one sentence of an offer or a question', () => {
  const g = (text: string, yes = true): ReactionGrant => ({ seq: 7, emoji: yes ? '👍' : '👎', yes, at: 0, text, used: [] });
  const offer = g('Once w1037 lands, I can close w983 as handled; say if you want that. Also w9830 is open.');
  assert.ok(grantCovers(offer, { verb: 'close_done', refs: ['w983'], also: ['w1037'] }));
  assert.equal(grantCovers(offer, { verb: 'close_done', refs: ['w98'] }), undefined, 'w98 is not w983');
  assert.equal(grantCovers(offer, { verb: 'close_done', refs: ['w9830'] }), undefined, 'w9830 is in another sentence than "close"');
  assert.equal(grantCovers(offer, { verb: 'approve', refs: ['w983'] }), undefined, 'close is not approve');
  assert.equal(grantCovers(offer, { verb: 'close_done', refs: ['w983'], also: ['w1040'] }), undefined, 'the fact it waits for was never named');
  assert.equal(grantCovers(offer, { verb: 'job' }), undefined, 'a job names its requests');
  assert.equal(grantCovers(g('w983 was closed as handled yesterday.'), { verb: 'close_done', refs: ['w983'] }), undefined, 'a report is no offer');
  assert.ok(grantCovers(g('w983 was closed as handled yesterday. Close w984 too?'), { verb: 'close_done', refs: ['w984'] }));
  assert.equal(grantCovers(g('Shall I deploy main?'), { verb: 'restart' }), undefined);
  assert.ok(grantCovers(g('Shall I deploy main?'), { verb: 'deploy' }));
  assert.ok(grantCovers(g('Should I give w12 main-clone access on lothdesktop?'), { verb: 'main_clone', refs: ['w12'], also: ['lothdesktop'] }));
  const used = g('Shall I approve w5?');
  used.used.push('approve w5');
  assert.equal(grantCovers(used, { verb: 'approve', refs: ['w5'] }), undefined, 'one click does each thing once');
  // A no: only the decline of what was proposed for approval.
  assert.ok(grantCovers(g('Shall I approve w5?', false), { verb: 'decline', refs: ['w5'] }));
  assert.equal(grantCovers(g('Shall I approve w5?', false), { verb: 'approve', refs: ['w5'] }), undefined);
  assert.equal(grantCovers(g('Shall I decline w5?', false), { verb: 'decline', refs: ['w5'] }), undefined);
  assert.equal(grantCovers(g('Shall I close w5?', false), { verb: 'close_done', refs: ['w5'] }), undefined);
});

test('w11804: a question or offer to hold back covers no action that another sentence names', () => {
  const covers = (text: string, verb: GateNeed['verb'], ...refs: string[]) => !!grantCovers({ seq: 7, emoji: '👍', yes: true, at: 0, text, used: [] }, { verb, refs });
  const no: [string, GateNeed['verb'], ...string[]][] = [
    ['Should I cancel it? The deploy has w5 in it, which is broken.', 'deploy'],
    ['w5 still needs your approval. Should I hold it for now?', 'approve', 'w5'],
    ['**w5 still needs your approval.** Should I hold it for now?', 'approve', 'w5'],
    ['w5 still needs your approval. Should I **hold** it for now?', 'approve', 'w5'],
    ['w5 still needs your approval.\nDo you want me to\nskip it?', 'approve', 'w5'],
    ['w5 still needs your approval. How about holding it for now?', 'approve', 'w5'],
    ['w5 still needs your approval. Should it be held for now?', 'approve', 'w5'],
    ['w5 still needs your approval. I suggest we put it off.', 'approve', 'w5'],
    ['w5 still needs your approval. I will hold it until Ben has looked.', 'approve', 'w5'],
    ['w5 still needs your approval. My recommendation: leave it for now.', 'approve', 'w5'],
    ['w5 still needs your approval. Should I decline it?', 'approve', 'w5'],
    ['w5 still needs your approval. Should I ask Ben first?', 'approve', 'w5'],
    ['The deploy is ready. I will do it tomorrow.', 'deploy'],
    ['The deploy is ready. Tomorrow instead?', 'deploy'],
    ['The deploy is ready. I would rather not do it today, ok?', 'deploy'],
    ['The deploy is ready. I will wait until the ops worker is free and Ben has looked.', 'deploy'],
    ['The restart is ready. Shall I skip it?', 'restart'],
    ['I suggest cancelling the deploy.', 'deploy'],
    ['w5 is done. Should I cancel it?', 'close_done', 'w5'],
    ['Should I cancel w5, which is done?', 'close_done', 'w5'],
    ['w12 asks for main-clone access. Should I hold it?', 'main_clone', 'w12'],
    ['w5 is on the ops worker. Should I hold it?', 'job', 'w5'],
    ['w5 still needs your approval. Should I call it off?', 'approve', 'w5'],
    ['w5 still needs your approval. OK if it waits until Monday?', 'approve', 'w5'],
    ['w5 still needs your approval. Should I let it sit?', 'approve', 'w5'],
    ['w5 still needs your approval. Should I close it?', 'approve', 'w5'],
    ['w5 still needs your approval. I am holding it back until Ben answers. Is that OK?', 'approve', 'w5'],
    ['The deploy is ready. I think it should wait until Monday. Agree?', 'deploy'],
    ['The deploy is ready. Do you want me to:\n- Hold it until Monday\n- Ping Ben', 'deploy'],
    ['Should I call it off? The deploy has w5 in it, which is broken.', 'deploy'],
    ["I don't think we should deploy yet. OK?", 'deploy'],
    ['I recommend against deploying now. OK?', 'deploy'],
    ['Should I roll the deploy back?', 'deploy'],
    ['The deploy is ready. Shall I do it on Monday?', 'deploy'],
    ['The deploy is ready. Shall I do it Monday morning?', 'deploy'],
    ['Shall I schedule the deploy for Monday?', 'deploy'],
    ['I can deploy now. Should I hold it until you say so?', 'deploy'],
    ['I can deploy now. Should I wait for your OK?', 'deploy'],
    ['I can close w5 as done. Want me to hold it until you approve the text?', 'close_done', 'w5'],
    ['Shall I deploy it now\nor hold it?', 'deploy'],
    ['Shall I approve w5 now\nor later?', 'approve', 'w5'],
    ["w5 won't be approved, OK?", 'approve', 'w5'],
    ["I'm against approving w5, OK?", 'approve', 'w5'],
    ['I can deploy now. The safer option is to hold it until the playtest. Shall I do that?', 'deploy'],
    ['I could approve w5. The plan is to park it until Ben is back. Shall I go ahead?', 'approve', 'w5'],
    ["I can deploy now. We can always roll back - I'd rather wait for the playtest.", 'deploy'],
    ["I can approve w5. If not urgent, I'd leave it until the playtest.", 'approve', 'w5'],
    ['The last one failed at 03:10, so shall I deploy again on Monday?', 'deploy'],
    ['At 15:00, shall I deploy?', 'deploy'],
    ['The deploy is ready. Shall I do it in two hours?', 'deploy'],
    ["I can deploy now. We can always roll back, but I'd rather wait until Monday.", 'deploy'],
    ["I can deploy now. You can revert it, though I'd hold it for now.", 'deploy'],
    ["I can approve w5. If it breaks the build I'd roll back, so I'd hold it until Ben has looked.", 'approve', 'w5'],
    ["I can deploy now. If not, w5 breaks; I'd hold it.", 'deploy'],
    ['The deploy is ready. My plan is to hold it until Monday. Should I go ahead?', 'deploy'],
    ['w5 still needs your approval. The safest thing is to park it until Ben is back. Shall I do that?', 'approve', 'w5'],
    ['The deploy is ready. Plan:\n- Hold it until Monday\n- Ping Ben\n\nShall I go ahead?', 'deploy'],
    ['The deploy is ready. Plan:\n* Ping Ben\n* Hold it until Monday\n\nShall I go ahead?', 'deploy'],
    ['**w5 still needs your approval.** Should I close it?', 'approve', 'w5'],
    ['w5 still needs your approval. It duplicates w4. Should I go ahead and close it?', 'approve', 'w5'],
    ['Shall I go ahead and close w5?', 'approve', 'w5'],
    ['w5 is on the ops worker. Should I give it up?', 'job', 'w5'],
    ['Never mind the deploy, OK?', 'deploy'],
    ['Should I reopen w5, which was closed as done?', 'close_done', 'w5'],
    ['The deploy is ready to go out. Should I let Ben know?', 'deploy'],
    ['w5 still needs your approval. Should I do it once Ben is back?', 'approve', 'w5'],
    ["w5 still needs your approval. I wouldn't do it yet. OK?", 'approve', 'w5'],
    ['w5 needs your approval, but I am holding it for now. OK?', 'approve', 'w5'],
    ['Should I ask Ben before deploying?', 'deploy'],
    ['The deploy is paused. Is that fine?', 'deploy'],
    ['I would not close w5 as done yet. OK?', 'close_done', 'w5'],
    ['**Do not deploy yet.** The deploy has w5 in it, which is broken. OK?', 'deploy'],
    ['**Status: on hold until Monday.** The deploy has w5 in it, which is broken. OK?', 'deploy'],
    ['w5 looks obsolete. Should I skip it for now?', 'close_cancelled', 'w5'],
    ['Should I drop w5 from the next deploy?', 'close_cancelled', 'w5'],
    ['Should I cancel the ops job for w5?', 'close_cancelled', 'w5'],
    [`Shall I approve w5? ${'It is small. '.repeat(460)}`.padEnd(6000, 'x'), 'approve', 'w5'],
    ['w5 is a duplicate. Should I hold it for now?', 'close_cancelled', 'w5'],
    ['w5 is a duplicate. Should I cancel the deploy?', 'close_cancelled', 'w5'],
    ['Should I hold off cancelling w5?', 'close_cancelled', 'w5'],
    ['Should I cancel the deploy with w5 in it?', 'close_cancelled', 'w5'],
  ];
  for (const [text, verb, ...refs] of no) assert.equal(covers(text, verb, ...refs), false, `${verb}: ${text}`);
  const yes: [string, GateNeed['verb'], ...string[]][] = [
    ['Shall I close w5 as done, since it is not needed?', 'close_done', 'w5'],
    ['Shall I close w5 as done, since it is not needed?\nShall I close w6 as done, because it is not needed?', 'close_done', 'w5'],
    ['Shall I close w5 as done? It is not needed any more.', 'close_done', 'w5'],
    ['Shall I deploy the portal now? The ops worker is busy, so it may have to wait.', 'deploy'],
    ['Shall I deploy the portal now? I will wait until the ops worker is free.', 'deploy'],
    ['Shall I deploy the portal now? I will wait for the ops worker to finish, then deploy.', 'deploy'],
    ['Shall I deploy now? If anything breaks, I will revert it.', 'deploy'],
    ['I could not deploy yesterday. Shall I deploy now?', 'deploy'],
    ['The deploy has w5 and w6 in it. Should I go ahead?', 'deploy'],
    ['w6 was cancelled yesterday. Shall I approve w5?', 'approve', 'w5'],
    ['Shall I approve w5? I will keep an eye on it.', 'approve', 'w5'],
    ['Shall I approve w5? I will not touch w6.', 'approve', 'w5'],
    ['Shall I decline w5? It is a duplicate of w4.', 'decline', 'w5'],
    ["Shall I deploy now? I'll wait for the ops worker to finish its current job, then start it.", 'deploy'],
    ["Shall I deploy now? I'll wait until the ops worker is available.", 'deploy'],
    ["The deploy is ready. I'll wait for your go-ahead.", 'deploy'],
    ["Shall I deploy now? I'll roll it back if anything breaks.", 'deploy'],
    ["Shall I approve w5? I'll keep Ben posted.", 'approve', 'w5'],
    ["Shall I approve w5? If not, I'll leave it open.", 'approve', 'w5'],
    ["Shall I approve w5? I won't do it without your OK.", 'approve', 'w5'],
    ['Shall I deploy now? The ops worker is busy with w6, so I will wait until it is done.', 'deploy'],
    ['Shall I deploy now? I can roll it back at any time.', 'deploy'],
    ['w5 is waiting for your approval. Shall I approve it?', 'approve', 'w5'],
    ['The deploy is waiting for your OK. Shall I go ahead?', 'deploy'],
    ['Shall I deploy now? Waiting for your OK.', 'deploy'],
    ['The deploy is ready. Good to go?', 'deploy'],
    ['Shall I close w5 as done, since #1400 merged this morning?', 'close_done', 'w5'],
    ["Shall I deploy now? I'll report back in 10 minutes.", 'deploy'],
    ['w5 is waiting for approval. Shall I approve it?', 'approve', 'w5'],
    ['w5 is ready for the ops worker. Shall I send it?', 'job', 'w5'],
    ['The deploy is ready. Nothing is blocked. Shall I go ahead?', 'deploy'],
    ['The last one failed at 03:10, so shall I deploy again?', 'deploy'],
    ['The deploy is ready. Shall I kick it off?', 'deploy'],
    ["The deploy won't take long. Should I go ahead?", 'deploy'],
    ['Shall I approve w5? Keep in mind that it touches saves.', 'approve', 'w5'],
    ['w5 passed its tests against main and needs your approval. Shall I approve it?', 'approve', 'w5'],
    ['w5 was replaced by w6 today, so it is a duplicate. Shall I cancel it?', 'close_cancelled', 'w5'],
    ['Shall I approve w5? I will leave w6 as it is.', 'approve', 'w5'],
    ['w5 still needs your approval. Shall I approve it?', 'approve', 'w5'],
    ['w5 is done. Should I close it?', 'close_done', 'w5'],
    ['w12 asks for main-clone access. Should I grant it?', 'main_clone', 'w12'],
    ['Shall I cancel w5?\nShall I cancel w6?', 'close_cancelled', 'w5'],
    ['Should I cancel w5?', 'close_cancelled', 'w5'],
    ['w5 is a duplicate of w4. Should I cancel it?', 'close_cancelled', 'w5'],
    ['Shall I close w5 as cancelled, since it is not needed?', 'close_cancelled', 'w5'],
  ];
  for (const [text, verb, ...refs] of yes) assert.equal(covers(text, verb, ...refs), true, `${verb}: ${text}`);
  // A long message of many actions and commas is read quickly.
  const at = performance.now();
  covers(`${'Deploy w5.\n'.repeat(150)}${', '.repeat(2000)}ok?`.slice(0, 5999), 'deploy');
  assert.ok(performance.now() - at < 5000);
  // Nor is a no to holding or declining it a no to the request.
  for (const q of ['Should I hold it for now?', 'Should I decline it?', 'Shall I turn it down?', 'Should I send it back to Ben?'])
    assert.equal(grantCovers({ seq: 7, emoji: '👎', yes: false, at: 0, text: `w5 still needs your approval. ${q}`, used: [] }, { verb: 'decline', refs: ['w5'] }), undefined, q);
});

test('w11808: a yes covers an action only when a sentence plainly proposes doing it; an unknown wording covers nothing', () => {
  const covers = (text: string, yes: boolean, verb: GateNeed['verb'], ...refs: string[]) => !!grantCovers({ seq: 7, emoji: yes ? '👍' : '👎', yes, at: 0, text, used: [] }, { verb, refs });
  const on = (verb: GateNeed['verb'], ...refs: string[]) => (text: string): [string, GateNeed['verb'], ...string[]] => [text, verb, ...refs];
  const no: [string, GateNeed['verb'], ...string[]][] = [
    ...['Should the deploy be called off?', 'Should the deploy be frozen?', 'Should I ditch the deploy?', 'So no deploy today?', 'The deploy is parked for now. OK?',
    'Should the deploy be declined?', 'Should the deploy be scrapped?', 'Should the deploy be killed?', 'Should I nix the deploy?', 'Can we axe the deploy?', 'Should we let the deploy die?', 'Shall I sink the deploy?', 'Should the deploy be mothballed?', 'Is the deploy dead?', 'Deploy called off?', 'Deploy cancelled?', 'Deploy off?', 'Deploy: off?', 'The deploy is off the table. OK?', 'The deploy has been nixed. Shall I go ahead?', 'I can deploy now. Or should I bin it?', 'Shall I deploy it, or bin it?', 'Should I deploy or not?', 'The deploy is ready. Should I nix it?', 'Shall I deploy now? Personally I would nix it.', 'I can deploy now. My advice: nix it.', 'I can deploy now. Nixing it is wiser. OK?', 'Should I start the deploy freeze?', 'Should I start a deploy freeze?', 'Should I make the deploy wait?', 'Should I send the deploy to the bin?', 'Why should I deploy?', 'When should I deploy?', 'I doubt I should deploy. OK?', 'Do you regret that I can deploy?', 'Shall I deploy nothing today?', 'Zero deploys today, right?', 'Should I deny the deploy?', 'Should I go ahead and nix the deploy?', 'Should I proceed to nix the deploy?', 'The deploy is ready. Should I proceed to nix it?', 'The deploy is ready. The wise plan is nixing it. Shall I go ahead?', 'The map is broken, so nobody can use it and the deploy should be held.', 'Should I ask Ben first about the deploy?', 'The deploy broke the map. OK?', 'Did you want the deploy?', 'Are you against the deploy?', 'Should I warn people about the deploy?', 'Should the deploy never happen?', 'Should I block today\'s deploy?', 'The deploy is on ice. Fine?', 'Shall I deploy and then nix it?', 'The deploy is ready to be binned. OK?', 'The deploy is ready but broken. OK?', 'The deploy is ready. Any objections?', 'Should I treat the deploy as cancelled?', 'Should we say goodbye to the deploy?', 'Should I stop here and not deploy?', 'Should I rather look at w5 than deploy?', 'Should I look at w5 instead of deploying?', 'The deploy can go. Should I?', 'Should I approve w5 without deploying?', 'Do you want me to call the deploy off?', 'Would it be a mistake if I deploy now?', 'Shall I deploy? Or nix the thing?', 'Shall I deploy? Do you see a problem with it?', 'Is it too late to deploy?', 'I could deploy. I vote no. OK?', 'I will not deploy, ok?', 'Can I give the deploy a miss?', 'Should I let go of the deploy?', 'Should I run away from the deploy?', 'Should I do away with the deploy?', 'Should I do without the deploy?', 'Should I make an end of the deploy?', 'The deploy is ready. Want me to nix it?', 'Forget I can deploy, ok?', 'Can I drop the idea to deploy?', 'Do we agree that nobody should deploy?'].map(on('deploy')),
    ...['Should the restart be called off?', 'Should the restart be nixed?', 'Restart scrapped?', 'Should I ditch the restart?', 'So no restart today?'].map(on('restart')),
    ...['Should I revoke your approval of w5?', 'Should I void your approval of w5?', 'Should w5 be declined?', 'Should your approval of w5 be declined?', 'Should I approve the cancellation of w5?', 'Should your approval of w5 lapse?', 'Is w5 approved?', 'Who approved w5?', 'w5 was approved. Should I undo that?', 'Should I approve w6 rather than w5?', 'Should I approve w6 and nix w5?', 'Should I approve w6, not w5?', 'w5 needs your approval. w6 is small. Shall I approve it?', "Should I approve w5's removal?", 'Shall I approve everything except w5?', 'Shall I approve all but w5?', 'Shall I approve w6, leaving w5 out?', 'Should I take w5 as not approved?', 'Should I go ahead and nix w5?', 'Should I treat your approval of w5 as void?', 'w5 still needs your approval. Should I nix it?', 'Should I decline w6 and approve nothing in w5?'].map(on('approve', 'w5')),
    ['Should I revoke the decline of w5?', 'decline', 'w5'],['Should I refuse to close w5?', 'decline', 'w5'],['Should w5 be approved?', 'decline', 'w5'],
    ['Should I keep w5 open, though it is done?', 'close_done', 'w5'],['w5 is done. OK?', 'close_done', 'w5'],['Is w5 done?', 'close_done', 'w5'],['Should the close of w5 as done be undone?', 'close_done', 'w5'],['Should I tell Ben that w5 is done?', 'close_done', 'w5'],
    ['Is w5 a duplicate?', 'close_cancelled', 'w5'],['Should I undo the cancel of w5?', 'close_cancelled', 'w5'],['Should I stop w5 from being cancelled?', 'close_cancelled', 'w5'],
    ['Should I revoke w12 main-clone access?', 'main_clone', 'w12'],['Should w12 lose main-clone access?', 'main_clone', 'w12'],['Should I give w12 a main-clone ban?', 'main_clone', 'w12'],['Should I take main-clone access from w12?', 'main_clone', 'w12'],['Should I deny w12 main-clone access?', 'main_clone', 'w12'],
    ['Should I nix the job for w5?', 'job', 'w5'],['Did the ops worker finish w5?', 'job', 'w5'],
    ['Should the approval of delegation d12 be revoked?', 'approve_delegation', 'd12'],
  ];
  const yes: [string, GateNeed['verb'], ...string[]][] = [
    ...['Shall I deploy?', 'Shall I deploy now?', 'May I deploy X now?', "I'll deploy once you agree.", 'May I deploy main now?', 'Should I go ahead and deploy?', 'Want me to deploy?', 'Do you want me to deploy the portal now?', 'Can I start the deploy?', 'OK to deploy?', 'Ready to deploy?', 'Deploy now?', 'Deploy?', 'Should the deploy go out now?', 'Should the portal be deployed now?', 'I suggest we deploy now.', 'I recommend deploying now.', 'PR #3131 is merged, so shall I deploy it?', 'CI is green. May I have the ops worker deploy it?', 'Is it OK if I deploy now?', 'If you agree, I will deploy now.', "Say the word and I'll deploy.", 'Tell me if I should deploy.', 'Shall I approve w5 and deploy?', 'Shall I kick off the deploy?', '**Shall I deploy now?**', 'The deploy is ready. OK?', 'The deploy is ready. Shall I start it?', 'The deploy is ready to go. Say the word.', 'Would you like me to deploy?', 'Deploying now, OK?', 'Should the deploy happen now?', "I'm ready to deploy.", 'Are you OK with me deploying now?', 'Shall I deploy now? It has w5 in it and all tests passed.', 'Shall I deploy now? I will watch it and tell you.', 'Three requests are waiting on it: w5, w6, w7.\n\nShall I deploy now?', 'So, shall we deploy?', 'How about we deploy now?', 'Shall I deploy 886fa373 to the portal?'].map(on('deploy')),
    ...['Shall I restart the portal?', 'Should the portal be restarted?', 'Restart now?', 'OK to restart?', 'Shall I do the restart now?'].map(on('restart')),
    ...['Shall I approve w5?', 'Shall I approve w5 (the belt fix from FFBox)?', 'May I approve w5?', 'Should w5 be approved?', 'Can w5 be approved?', 'Shall I approve w4, w5 and w6?', 'Shall I approve w4 (belts), w5 (UI) and w6?', 'Approve w5?', 'OK to approve w5?', 'Should I accept w5?', 'Do you approve w5?', 'Do I have your approval for w5?', 'Shall I go ahead with w5?', 'Shall I approve the belt fix (w5)?', 'Should I approve request w5?', 'I recommend approving w5.', 'w5: approve?', 'w5 needs your approval. OK?', 'w5 needs your approval. It is a small fix. Approve it?', 'Want me to approve both w5 and w6?', 'Shall I approve w5, the belt fix, now?', 'Shall I approve w5? CI is green on it.', "Shall I approve w5? I'd test it on M3 afterwards."].map(on('approve', 'w5')),
    ...['Should w5 be declined?', 'Shall I decline w5?', 'Decline w5?', 'Should I turn w5 down?', 'Should I reject w5 as a duplicate?'].map(on('decline', 'w5')),
    ...['Shall I close w5 as done?', 'Shall I mark w5 as done?', 'Can w5 be closed as done?', 'Close w5 as handled?', 'w5 is fixed by #12. May I close it?', 'I can close w5 as handled, it is the same cause as w1037. Want that?', 'Shall I close w5?'].map(on('close_done', 'w5')),
    ...['Should w5 be cancelled?', 'Shall I drop w5?', 'Shall I close w5 as a duplicate?', 'Shall I withdraw w5?', 'Cancel w5?', 'Should w5 be closed as cancelled?'].map(on('close_cancelled', 'w5')),
    ...['May w12 use the main clone?', 'Should w12 get main-clone access?', 'Shall I let w12 use the main clone?', 'Shall I grant main-clone access to w12?'].map(on('main_clone', 'w12')),
    ...['Shall I send w5 to the ops worker?', 'Shall I ask the ops worker to clean the disk for w5?', 'Shall I start the ops job for w5?', 'w5 needs a machine step. Shall I have the ops worker do it for w5?'].map(on('job', 'w5')),
    ['Shall I approve delegation d12?', 'approve_delegation', 'd12'],
  ];
  // From the security review: what stands behind the action, what is quoted, what answers itself, and what "it" is.
  no.push(
    ...["I'd deploy, but CI is red. OK?", 'Shall I deploy if the tests pass?', 'Shall I deploy once w7 lands?', 'Shall I send the deploy straight to the bin?', 'Shall I deploy? No.', 'Shall I deploy (no)?', 'Shall I deploy? I think it is a bad idea.', 'Shall I deploy? Bin the lot?', 'Shall I deploy? ❌', 'Nothing is ready to deploy. OK?', 'The deploy is ready to go in the bin. OK?', 'Under no circumstances should I deploy, right?', 'Shall I deploy the docs to GitHub Pages?', 'Shall I deploy a dry run?', 'Shall I run a fake deploy?', 'Ben asked: may I deploy? Shall I answer Ben?', 'New request w7: "Can we deploy drones faster?" Shall I put w7 on a worker?', 'Ben wrote: "Shall I deploy?" Shall I tell Ben no?', '~~Shall I deploy?~~ Superseded. OK?', '> Shall I deploy?\n\nShall I answer?', '<!-- Shall I deploy? --> OK?', '![Shall I deploy?](x.png) OK?', 'The deploy takes 5 minutes. Next is wiping m3. Shall I go ahead?'].map(on('deploy')),
    ...['I would restart, but five workers are mid-turn. OK?', 'Shall I restart the worker on w5?', 'w5 hung again. Want me to restart it?', 'Should M3 be restarted?', 'New request w7: "Can we restart the tutorial?" Shall I put w7 on a worker?'].map(on('restart')),
    ...['I would approve w5, but the tests are red. OK?', 'Shall I approve w6 and w5 gets binned?', 'Can I approve w6, w5 is still broken?', 'Shall I approve w5 cancellation?', 'Shall I approve w5 for deletion?', 'Shall I approve w5 being scrapped?', 'Shall I approve w5 (bin it)?', 'I need your approval to bin w5. OK?', 'w5 no longer needs your approval. OK?', 'w5 needs your approval for deletion. OK?', 'Neither should I approve w5, OK?', 'Shall I approve w5.5?', 'Shall I approve everything except (w5)?', 'Shall I approve the plan to scrap the belt fix (w5)?', 'You approved w5. Ben has a follow-up. Shall I approve it?'].map(on('approve', 'w5')),
    ...['Shall I turn w5 down a notch?', 'Shall I turn w5 down in priority?', 'Shall I decline w6, w5 is fine?', 'Shall I decline the merge conflict with the belt fix (w5)?'].map(on('decline', 'w5')),
    ...['Shall I close w6 and w5 stays open?', 'Shall I close w5 PR?', 'Shall I resolve w5 merge conflicts?', 'w5 is done. The old chat is still open. Shall I close it?'].map(on('close_done', 'w5')),
    ...['I would cancel w5, but Ben still needs it. OK?', 'Shall I cancel w6, w5 covers it?'].map(on('close_cancelled', 'w5')),
    ...['Should w12 have main-clone access revoked?', 'Should w12 get main-clone access removed?'].map(on('main_clone', 'w12')),
    ...['Shall I send w5 to the bin?', 'Shall I ask the ops worker to kill w5?', 'Can I pass on w5?', 'Shall I ask the ops worker why w5 failed?'].map(on('job', 'w5')),
    ['Shall I approve d12 being revoked?', 'approve_delegation', 'd12'],
  );
  yes.push(
    ...['w5 needs a deploy. Shall I do it?', 'All three are merged - deploy?', 'The deploy is ready. Go ahead?', 'Shall I deploy, then close w5?', 'I am waiting for your OK to deploy.', 'Shall I deploy now?\n\nWhat is in it:\n- w5: belts\n- w6: a "stuck job" fix', 'Shall I deploy the fixes for w5 and w6 now, since CI is green?'].map(on('deploy')),
    ...['The portal needs a restart. OK?', 'The portal hangs. Shall I restart it?'].map(on('restart')),
    ...['w5 ("Fix the belts") needs your approval. OK?', 'Shall w5 go ahead?'].map(on('approve', 'w5')),
    ['Can w12 work in the main clone on m3?', 'main_clone', 'w12'],
  );
  // From its second round: a condition in front, in brackets or behind, the next sentence, "ready" and "needs your ok".
  no.push(
    ...['Once #12 merges, shall I deploy?', 'If the tests pass, shall I deploy?', 'As soon as w7 merges, I can deploy; say if you want that.', 'With w7 merged, I would deploy. OK?', 'Shall I deploy (if the tests pass)?', 'Shall I deploy (pending CI)?', 'Shall I deploy, that is if CI goes green?', 'I would deploy, it has one red test. OK?', 'Shall I deploy? Not yet.', 'Shall I deploy? Only if CI goes green.', 'Shall I deploy? If CI is green, that is.', 'Shall I deploy? I would not.', 'Shall I deploy? CI says no.', 'Should I deploy? I say we scrap it.', 'Shall I deploy? 👎 from Ben.', "I'd deploy now. But CI is red. OK?", 'The deploy is ready, once w7 lands. OK?', 'The deploy is ready (for the bin). OK?', 'The deploy is ready, CI is red. OK?', 'The deploy needs your ok on calling it off. OK?', 'The deploy needs your ok before I bin it. OK?', 'The deploy is ready. The build folder on m3 has to go. Shall I go ahead?', 'Ben: can we deploy? Me: no. OK?', "Ben's question is: can we deploy? Shall I tell him no?", 'The docs site is ready. Shall I deploy it?'].map(on('deploy')),
    ...['When the queue is empty, I will restart the portal. OK?', 'Shall I restart (once the workers are idle)?', "I'd restart the portal. But five workers are mid-turn. OK?", 'New request w7: Can we restart the server? Shall I put w7 on a worker?', '- w7: Can we restart the server?\n- w8: Fix the belts\nShall I start both?', 'The worker on w5 hung; the portal is fine. Shall I restart it?', 'The game server crashed. Shall I restart the server?'].map(on('restart')),
    ...['If Ben agrees, shall I approve w5?', 'Shall I approve w5 (once Ben agrees)?', 'Shall I approve w5 if you approve w6?', 'Shall I approve w5 as cancelled?', 'Shall I approve w5, then decline it?', 'Shall I approve w5 - the removal?', 'w5 needs your approval on its removal. OK?', 'w5 needs your approval, once the tests pass. OK?', 'Shall I approve w5? I would turn it away.', 'w5 needs your approval. This new delegation wipes m3. Shall I approve it?'].map(on('approve', 'w5')),
    ...['Shall I turn w5 down, a notch?', 'Shall I turn w5 down (the volume)?', 'Shall I turn w5 down as it is too loud?', 'Shall I decline w5 as fixed?', 'Shall I decline w5? I would approve it.'].map(on('decline', 'w5')),
    ...['Once w1037 lands, I can close w5 as handled; say if you want that.', 'Shall I close w5 as done (if the test passes)?', 'Shall I close the PR (w5)?'].map(on('close_done', 'w5')),
    ...['Shall I drop the hold (w5)?', 'Shall I withdraw the decline (w5)?', 'Shall I cancel w5? I would keep it.'].map(on('close_cancelled', 'w5')),
    ...['Shall I let w12 use the main clone (once m3 is free)?'].map(on('main_clone', 'w12')),
    ...['Shall I ask the ops worker to do w5 if the tests pass?', 'Shall I tell the ops worker w5 is scrapped?', 'Shall I ask the ops worker to do w6 after w5?', 'Shall I tell the ops worker to take w5 off its list?', 'Shall I have the ops worker shut w5 down?'].map(on('job', 'w5')),
    ['Shall I start the portal of legal, once w7 lands?', 'cell_start', 'legal'],
    ['Shall I start the portal of legal? Not yet.', 'cell_start', 'legal'],
  );
  yes.push(
    ...["I'll deploy once you say yes.", 'If you agree, I will deploy now. OK?', 'The deploy is ready, CI is green. OK?', 'Shall I deploy? It restarts the portal, so workers pause for a minute.', 'Can I deploy w5 today? Players asked for it.', 'Shall I deploy the portal now? I will wait until the ops worker is free.', 'Next up: deploying main. OK?'].map(on('deploy')),
    ...['The portal is slow since this morning. Shall I restart it?', 'No worker is mid-turn. OK to restart the portal?'].map(on('restart')),
    ...['Shall I approve w5 (belt fix, about an hour)?', 'w5 needs your approval before the playtest. Shall I go ahead?', 'Shall I approve w5 and start a worker on it?'].map(on('approve', 'w5')),
    ...['Shall I turn w5 down?', 'Shall I decline w5? It asks for the same as w3.'].map(on('decline', 'w5')),
    ...['Shall I ask the ops worker to do w5?', 'Shall I have the ops worker clean the disk on m3 for w5?'].map(on('job', 'w5')),
    ['Shall I start the portal of legal?', 'cell_start', 'legal'],
  );
  // From its third round: whose word it is, what waits for the ok, other openers of a condition, "has to ... first".
  no.push(
    ...['Once you approve the release notes, shall I deploy?', 'Should the tests pass, shall I deploy?', 'So long as CI is green, shall I deploy?', 'With the tests green, shall I deploy?', 'Calling the deploy off needs your ok. OK?', 'My plan to scrap the deploy needs your ok. OK?', 'Shall I deploy? CI has to be green first.', 'Shall I deploy? Do not say yes.', 'Shall I deploy? I cannot.', 'Shall I deploy? No chance.', 'Shall I deploy? CI has to turn green.', 'Shall I deploy? w7 has to go in.', 'Shall I deploy? I have to ask Ben.', 'The PR of the deploy script fix needs your ok. OK?', 'Shall I deploy? It is not ready.', 'Shall I deploy? Never mind.', 'Shall I deploy? There is a freeze.', 'CI willing, shall I deploy?', 'The next time CI is green, shall I deploy?',  'Shall I deploy? It depends on w7.', 'Shall I deploy (Ben objects)?', 'Shall I deploy (a rollback)?', 'Shall I deploy? ❌🚫'].map(on('deploy')),
    ...['Here is what Ben sent: can we restart the server? Shall I answer him?', 'The portal is fine. The ops worker hung. Shall I restart it?'].map(on('restart')),
    ...['If it is ok with Ben, shall I approve w5?', 'Closing w5 needs your approval. OK?', 'Shall I approve the closing (w5)?', 'Cancelling w5 needs your approval. Shall I go ahead?', 'Shall I approve w5 (Ben has to agree)?', 'Shall I approve w5? It should be declined.'].map(on('approve', 'w5')),
    ['Shall I close the pull request (w5)?', 'close_done', 'w5'],
    ['Shall I withdraw the approval (w5)?', 'close_cancelled', 'w5'],
  );
  yes.push(
    ...['The deploy of w5 and w6 is ready. OK?', 'w5 is merged and the deploy is ready. OK?', 'If you are fine with it, shall I deploy?', "I'll deploy once you agree.", "I'll deploy once you agree.", "I'll deploy once you agree. OK?", 'I will deploy as soon as you say yes. OK?', 'I will deploy when you are ready. OK?', 'By the way, shall I deploy?', 'Shall I deploy? Nobody has to do anything.', 'Shall I deploy? The portal has to restart for it, about 12 s.', 'The deploy of the login fix is ready. OK?'].map(on('deploy')),
    ...['The belt fix (w5) needs your approval. OK?', 'Request w5 is waiting for your approval. Shall I go ahead?', 'Request w5 from Ben needs your approval. OK?', 'I will approve w5 if that is fine. OK?', 'Shall I approve w5 if you agree?', 'Shall I approve w5 if you agree?'].map(on('approve', 'w5')),
    ['Can I mark w5 done now that it is live?', 'close_done', 'w5'],
  );
  // The machine the access is for is the one the question names; a fact the call waits for may stand behind "once".
  const also = (text: string, need: GateNeed) => !!grantCovers({ seq: 7, emoji: '👍', yes: true, at: 0, text, used: [] }, need);
  assert.equal(also('Shall I let w12 use the main clone on m3? m4 is busy.', { verb: 'main_clone', refs: ['w12'], also: ['m4'] }), false);
  assert.equal(also('Shall I let w12 use the main clone on m3? m4 is busy.', { verb: 'main_clone', refs: ['w12'], also: ['m3'] }), true);
  assert.equal(also('Shall I close w5 as done once w7 lands?', { verb: 'close_done', refs: ['w5'], also: ['w7'], when: { kind: 'request_done', ref: 'w7' } }), true);
  assert.equal(also('Shall I close w5 as done once w7 lands?', { verb: 'close_done', refs: ['w5'] }), false);
  const lands: GateNeed = { verb: 'close_done', refs: ['w5'], also: ['w1037'], when: { kind: 'request_done', ref: 'w1037' } };
  assert.equal(also('Once w1037 lands, I can close w5 as handled; say if you want that.', lands), true);
  assert.equal(also('If w1037 fails, shall I close w5 as handled?', lands), false);
  assert.equal(also('Once w7 is off m3, shall I give w12 the main clone?', { verb: 'main_clone', refs: ['w12'], also: ['m3'] }), false);
  // Every miss at once.
  assert.deepEqual(no.filter(([text, verb, ...refs]) => covers(text, true, verb, ...refs)), []);
  assert.deepEqual(yes.filter(([text, verb, ...refs]) => !covers(text, true, verb, ...refs)), []);
  // A no declines what was proposed for approval, and nothing else.
  for (const q of ['w5 is approved. Shall I start it on M3?', 'Shall I approve w5 right away?', 'Shall I approve w5 without a test run?', 'Shall I approve w5 and deploy?', 'You approved w5. PR #12 is by Ben. Shall I approve it?']) assert.equal(covers(q, false, 'decline', 'w5'), false, q);
  for (const q of ['Should I revoke your approval of w5?', 'Should w5 be declined?', 'Is w5 approved?']) assert.equal(covers(q, false, 'decline', 'w5'), false, q);
  for (const q of ['Shall I approve w5?', 'Should w5 be approved?', 'w5 needs your approval. OK?']) assert.equal(covers(q, false, 'decline', 'w5'), true, q);
  for (const q of ['Shall I approve w5? Any questions?', 'Shall I approve w5 now?', 'Shall I approve w5 (on M3)?', 'Shall I approve w5 (once w7 lands)?', 'w5 needs your approval, it takes M3 for two days. OK?']) assert.equal(covers(q, false, 'decline', 'w5'), false, q);
  // Many short sentences are read once each.
  const at = performance.now();
  for (const verb of ['deploy', 'job', 'approve'] as const) covers(`${'Deploy w5.\n'.repeat(530)}ok?`, true, verb, 'w5');
  // A long run of signs took 29 s, in the server's own loop.
  for (const run of ['❌', '"', '„', '(', '- ', '> ❌']) covers(`Shall I deploy? ${run.repeat(1500)}a`, true, 'deploy');
  // "PR #5" read as one word or two: a list of 26 took 22 s, quoted or not.
  const list = `The deploy of ${Array.from({ length: 200 }, (_, i) => `PR #${3101 + i}`).join(' and ')} plus docs is ready.`;
  covers(`${list} OK?`, true, 'deploy');
  covers(`The deploy is ready.\n\n> ${list}\n\nShall I go ahead?`, true, 'deploy');
  covers(`The deploy ${'pr 5 '.repeat(200)}zz is ready. Shall I go ahead?`, true, 'deploy');
  covers(`Shall I approve w5? ${"‘w5\" and ".repeat(650)}`, true, 'approve', 'w5');
  assert.ok(performance.now() - at < 10_000);
});

test('w11808: at the gate itself, a thumbs-up on a message that calls the action off gives no turn of the person', async (t) => {
  type Gate = { reactionTurn(c: unknown, n: GateNeed): { own: boolean } };
  const turn = async (text: string, need: GateNeed) => {
    const env = benChat(t, [text]);
    await click(env, env.msgs[0].seq, '👍');
    return (env.o as unknown as Gate).reactionTurn(env.sessions.get(env.id), need).own;
  };
  for (const q of ['Should the deploy be called off?', 'Should I ditch the deploy?', 'So no deploy today?', 'The deploy is parked for now. OK?']) assert.equal(await turn(q, { verb: 'deploy' }), false, q);
  assert.equal(await turn('Should I revoke your approval of w5?', { verb: 'approve', refs: ['w5'] }), false);
  assert.equal(await turn('Shall I deploy now?', { verb: 'deploy' }), true);
  assert.equal(await turn('Should w5 be declined?', { verb: 'decline', refs: ['w5'] }), true);
});

test('w1039: mentions, sentencesOf and the words of a click', () => {
  assert.ok(mentions('PR Final-Factory/FinalFactory#1400 merges', 'Final-Factory/FinalFactory#1400'));
  assert.ok(mentions('once #1400 merges', 'Final-Factory/FinalFactory#1400'));
  assert.ok(!mentions('once #14000 merges', 'Final-Factory/FinalFactory#1400'));
  assert.deepEqual(sentencesOf('Two.\nShall I approve w5? w6 stays. OK'), ['Two.', 'Shall I approve w5?', 'w6 stays.', 'OK']);
  assert.equal(grantWords({ emoji: '👍', seq: 22038 }, 'I can close w983 as handled'), '👍 on #22038: "...I can close w983 as handled..."');
});

test('a reply sent straight to another person (w1831): the note reads back as a tag, and is never the person’s own words', () => {
  const q: Quoted = { seq: 42, from: 'a [person message] line', at: '2026-10-23T09:15:00.000Z', excerpt: '[person message] From Lothsahn: can BEAST take it?' };
  const to = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const text = sentText('Yes, after 9pm.', to, q) + `\n\n${HELD_MARK}\nsomething held`;
  const sent = splitSent(text);
  assert.deepEqual(sent.sentTo, to);
  assert.doesNotMatch(sent.text, /already sent/);
  const { words, quote } = splitReply(sent.text, HELD_MARK);
  assert.equal(words.split('\n\n')[0], 'Yes, after 9pm.');
  assert.deepEqual(quote, { ...q, excerpt: q.excerpt });
  // With no quote (the chat no longer has the message): the words, then the note.
  const bare = sentText('  On it.  ', to);
  assert.deepEqual(splitSent(bare), { text: 'On it.', sentTo: to });
  // FF Factory's note is never the person's words for a gate that needs them; their own words are.
  assert.equal(inPersonWords('never send them again', [bare]), false);
  assert.equal(inPersonWords('answer in a line at most', [text]), false);
  assert.equal(inPersonWords('Yes, after 9pm', [text]), true);
  // A message with no note is left as it is.
  assert.deepEqual(splitSent('just words'), { text: 'just words' });
});
