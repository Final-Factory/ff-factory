// w11856: own-words gate regression tests:
// 1. Interleaved [master reply] / [routed reply] / mid-turn compaction (stopToCompact) + [from lothsahn] turns must not
//    stick classified as harness turns.
// 2. A <4-word ask_person card click ("Turn on auto-release") with allows: "set_app_config <key>" authorizes that exact
//    set_app_config call once in a harness/later turn, while preserving all security invariants.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ASK_TOOL } from '../shared/ask.ts';
import { allowsRefusal, cardCovers, parseAllows } from '../shared/cardGrant.ts';
import { grantCovers } from '../shared/reactionGrant.ts';
import { replyText } from '../shared/replies.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { AgentSession, launchesSettled, setQueryForTesting, setUnreadWaitForTesting } from './sessions.ts';
import { Store } from './store.ts';
import { LOTH, setupOnMachine } from './orchestratorsTestKit.ts';

const tick = () => new Promise((r) => setTimeout(r, 30));

/** A fake one-message-per-turn runtime (like agyQuery) whose queue is consumed explicitly one message at a time. */
function agyScene(t: { after: (f: () => void) => void }) {
  const launches: {
    got: { uuid?: string; text: string }[];
    next: () => Promise<{ uuid?: string; text: string }>;
    out: (m: unknown) => void;
  }[] = [];
  setQueryForTesting((({ prompt, options }: { prompt: AsyncIterable<{ uuid?: string; message: { content: unknown } }>; options: Options }) => {
    const waiting: unknown[] = [];
    let wake: (() => void) | undefined;
    const it = prompt[Symbol.asyncIterator]();
    const l = {
      got: [] as { uuid?: string; text: string }[],
      next: async () => {
        const r = await it.next();
        if (r.done) throw new Error('prompt closed');
        const item = { uuid: r.value.uuid, text: typeof r.value.message.content === 'string' ? r.value.message.content : JSON.stringify(r.value.message.content) };
        l.got.push(item);
        return item;
      },
      out: (m: unknown) => {
        waiting.push(m);
        wake?.();
      },
    };
    launches.push(l);
    const g = (async function* () {
      const aborted = new Promise<void>((r) => options.abortController!.signal.addEventListener('abort', () => r()));
      for (;;) {
        while (waiting.length) {
          const m = waiting.shift();
          if (m instanceof Error) throw m;
          if (m === 'end') return;
          yield m as SDKMessage;
        }
        const more = new Promise<void>((r) => (wake = r));
        if ((await Promise.race([more.then(() => 'more'), aborted.then(() => 'gone')])) === 'gone') return;
      }
    })();
    return Object.assign(g, { interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, getContextUsage: async () => undefined });
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11856-'));
  const store = new Store(dir);
  t.after(() => {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const info: SessionInfo = { id: 'orch-ff', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH, title: 'lothsahn · Final Factory', status: 'idle', permissionMode: 'bypassPermissions', createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0, pendingPermissions: [], sdkSessionId: 'conv-ff' };
  store.putSession(info);
  const s = new AgentSession(info, store, () => ({ model: 'gemini-4-neon', env: { ...process.env, CLAUDE_CONFIG_DIR: dir } }), new EventEmitter());
  const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' };
  const running = (user_message_uuid?: string) => ({ type: 'system', subtype: 'session_state_changed', state: 'running', ...(user_message_uuid ? { user_message_uuid } : {}) });
  const result = (uuids: string[]) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, user_message_uuids: uuids, session_id: 'x', uuid: `r-${Math.random()}` });
  return { launches, s, store, idle, running, result };
}

test('w11856: queued [from lothsahn] turns stay human across mid-turn stopToCompact and interleaved [master reply] / [routed reply]', async (t) => {
  const { launches, s, idle, running, result } = agyScene(t);
  // 1. [master reply m98a00423d6] opens a harness turn and is popped by agy.
  const masterReply = s.send('[master reply m98a00423d6] hub replied', 'system');
  await launchesSettled();
  await tick();
  const popped1 = await launches[0]!.next();
  assert.equal(popped1.uuid, masterReply);
  launches[0]!.out(running(masterReply));
  await tick();
  assert.equal(s.turnFrom, 'system');

  // 2. While [master reply] runs, lothsahn clicks card #312584 ("Turn on auto-release"). It sits queued in InputQueue.
  const click = s.send('Turn on auto-release', 'human', undefined, [], LOTH);
  assert.equal(s.turnFrom, 'system', 'still inside [master reply] turn until it stops');

  // 3. Mid-turn stopToCompact interrupts [master reply], pushes /compact first, and appends a system continuation note.
  let continuation!: string;
  const stopped = s.stopToCompact('at a tool boundary at 153,000 tokens', () => {
    s.compact('', undefined, { trigger: 'limit' } as never);
    continuation = s.send('[FF Factory] Your last turn was stopped at a tool boundary to compact.', 'system');
  });
  assert.equal(stopped, true);
  assert.equal(s.turnFrom, 'human', 'queued human click ahead of continuation is seated first, not the continuation');
  assert.equal(s.turnId, click);

  // 4. agy runs /compact first, then pops lothsahn's queued card click, then the system continuation.
  const poppedCompact = await launches[0]!.next();
  assert.match(poppedCompact.text, /^\/compact/);
  launches[0]!.out(running());
  launches[0]!.out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 153000, post_tokens: 12000 }, session_id: 'x', uuid: 'cb1' });
  launches[0]!.out(result([poppedCompact.uuid!]));
  launches[0]!.out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human', 'after /compact idle, lothsahn click is still seated as human');
  assert.equal(s.turnId, click);

  // 5. agy pops and runs lothsahn's card click (even without user_message_uuid on running, turnFrom is already human!).
  const poppedClick = await launches[0]!.next();
  assert.equal(poppedClick.uuid, click);
  launches[0]!.out(running(click));
  await tick();
  assert.equal(s.turnFrom, 'human');
  assert.equal(s.turnId, click);
  assert.equal(s.turnRelayed, false);

  // [routed reply] arriving during lothsahn's turn is held until lothsahn's turn finishes.
  const routedReply = s.send('[routed reply r737b123668] hub routed answer', 'system');
  await tick();
  assert.equal(s.turnFrom, 'human');

  launches[0]!.out(result([click]));
  launches[0]!.out(idle);
  await tick();
  assert.equal(s.turnFrom, 'system', 'system continuation runs next as harness turn');
  assert.equal(s.turnId, continuation);

  // 6. agy pops and runs the system continuation, then the held [routed reply], while lothsahn sends a next plain turn.
  const poppedCont = await launches[0]!.next();
  assert.equal(poppedCont.uuid, continuation);
  launches[0]!.out(running(continuation));
  launches[0]!.out(result([continuation]));
  launches[0]!.out(idle);
  await tick();

  const poppedRouted = await launches[0]!.next();
  assert.equal(poppedRouted.uuid, routedReply);
  launches[0]!.out(running(routedReply));
  await tick();
  assert.equal(s.turnFrom, 'system', '[routed reply] turn is the harness');

  const nextHuman = s.send('Also, how do I load a FF1 save into FFU?', 'human', undefined, [], LOTH);
  assert.equal(s.turnFrom, 'system', 'still inside [routed reply] turn');
  launches[0]!.out(result([routedReply]));
  launches[0]!.out(idle);
  await tick();

  const poppedNext = await launches[0]!.next();
  assert.equal(poppedNext.uuid, nextHuman);
  launches[0]!.out(running(nextHuman));
  await tick();
  assert.equal(s.turnFrom, 'human', 'next plain [from lothsahn] turn is human, never stuck as harness');
  assert.equal(s.turnId, nextHuman);
  assert.equal(s.turnRelayed, false);

  s.stop();
});

test('w11856: session_state_changed(running) with user_message_uuid self-heals turnFrom after keepUnread timeout without letting harness turns become human', async (t) => {
  setUnreadWaitForTesting(50);
  t.after(() => setUnreadWaitForTesting());
  const { launches, s, idle, running, result } = agyScene(t);

  const sys1 = s.send('[master reply m1] first', 'system');
  await launchesSettled();
  await tick();
  await launches[0]!.next();
  launches[0]!.out(running(sys1));
  const hum = s.send('Turn on auto-release', 'human', undefined, [], LOTH);
  launches[0]!.out(result([sys1]));
  launches[0]!.out(idle);
  await tick();
  assert.equal(s.turnFrom, 'human');

  // Simulate keepUnread 30s timeout firing while hum is still sitting in InputQueue, followed by a system message.
  await new Promise((r) => setTimeout(r, 90));
  const sys2 = s.send('[routed reply r2] second', 'system');
  assert.equal(s.turnFrom, 'system');

  // When agy pops hum and announces user_message_uuid: hum, sessions.ts seats hum as human.
  const poppedHum = await launches[0]!.next();
  assert.equal(poppedHum.uuid, hum);
  launches[0]!.out(running(hum));
  await tick();
  assert.equal(s.turnFrom, 'human');
  assert.equal(s.turnId, hum);
  launches[0]!.out(result([hum]));
  launches[0]!.out(idle);
  await tick();

  // Security check: when agy pops sys2 and announces user_message_uuid: sys2, turnFrom is strictly system.
  const poppedSys2 = await launches[0]!.next();
  assert.equal(poppedSys2.uuid, sys2);
  launches[0]!.out(running(sys2));
  await tick();
  assert.equal(s.turnFrom, 'system');
  assert.equal(s.turnId, sys2);

  s.stop();
});

test('w11856: set_app_config allows form parsing, card coverage, and emoji-reaction refusal', () => {
  const parsed = parseAllows('set_app_config machines.cleanup.staleOutput');
  assert.ok('need' in parsed && parsed.need);
  assert.deepEqual(parsed.need, { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'] });
  assert.equal(parsed.does, 'change setting machines.cleanup.staleOutput');

  const withMachine = parseAllows('set_app_config machines.cleanup.staleOutput m5');
  assert.ok('need' in withMachine && withMachine.need);
  assert.deepEqual(withMachine.need, { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'], also: ['m5'] });
  assert.equal(withMachine.does, 'change setting machines.cleanup.staleOutput on m5');

  assert.ok('problem' in parseAllows('set_app_config'));
  assert.ok('problem' in parseAllows('set_app_config a b c'));

  const card = {
    question: 'Turn on automatic release of stale FFU build slots?',
    about: 'Updates machines.cleanup.staleOutput so stale FFU slots auto-release.',
    options: [
      { label: 'Turn on auto-release', description: 'Enables stale FFU slot release.', allows: 'set_app_config machines.cleanup.staleOutput', recommended: true },
      { label: 'Keep manual release', description: 'Leaves the setting off.' },
    ],
  };
  assert.equal(allowsRefusal(card), undefined);
  assert.equal(cardCovers(card, 'Turn on auto-release', { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'] }), true);
  assert.equal(cardCovers(card, 'Turn on auto-release', { verb: 'set_app_config', refs: ['autoDeploy.enabled'] }), false);
  assert.equal(cardCovers(card, 'Turn on auto-release', { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'], also: ['m5'] }), false);
  assert.equal(cardCovers(card, 'Keep manual release', { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'] }), false);

  // Emoji reactions on plain prose never grant set_app_config.
  const grant = { seq: 1, emoji: '👍', yes: true, at: Date.now(), text: 'Should I set machines.cleanup.staleOutput to on?', used: [] };
  assert.equal(grantCovers(grant, { verb: 'set_app_config', refs: ['machines.cleanup.staleOutput'] }), undefined);
});

test('w11856: <4-word ask_person card click authorizes set_app_config once in a harness turn, preserving all security invariants', async (t) => {
  const { store, agents, call } = await setupOnMachine(t, { people: [{ ...LOTH, role: 'owner' }] });
  const prevCfg = process.env.FFSB_CONFIG;
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11856-cfg-'));
  const cfgFile = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({}));
  process.env.FFSB_CONFIG = cfgFile;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = prevCfg;
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  const o = agents.orchestrators;
  const loth = o.personalFor(LOTH);
  const id = loth.info.id;
  let seqN = 0;
  const postCard = (input: Record<string, unknown>) => store.append(id, { kind: 'tool_use', toolUseId: `tu-w11856-${++seqN}`, name: `mcp__sandboxes__${ASK_TOOL}`, input }).seq;
  const quote = (seq: number) => (o as unknown as { quoteOf(id: string, seq: number, card: boolean): Parameters<typeof replyText>[1] }).quoteOf(id, seq, true);
  const says = (text: string, by: Requester | null = LOTH, from: 'human' | 'system' = 'human', relay = false) => {
    store.append(id, { kind: 'user', text, from, ...(by ? { requestedBy: by } : {}), ...(relay ? { relay: true } : {}) } as Parameters<typeof store.append>[1]);
    loth.lastFrom = 'system';
  };
  const clickCard = (seq: number, label: string, by: Requester = LOTH) => says(replyText(label, quote(seq)), by, 'human');

  // Harness turn ([master reply]).
  says('[master reply m98a00423d6] hub replied', null, 'system');

  // 1. Card with allows: "set_app_config machines.cleanup.staleOutput", clicked with 3-word label "Turn on auto-release".
  const cardSeq = postCard({
    question: 'Turn on automatic release of stale FFU build slots?',
    about: 'Changes machines.cleanup.staleOutput so stale FFU slots auto-release.',
    options: [
      { label: 'Turn on auto-release', description: 'Enables stale FFU slot release.', allows: 'set_app_config machines.cleanup.staleOutput', recommended: true },
      { label: 'Keep manual release', description: 'Leaves it off.' },
    ],
  });
  clickCard(cardSeq, 'Turn on auto-release');

  // Non-card quote rule (>=4 words) is strictly preserved.
  assert.equal(o.turnOwnWords(loth, 'Turn on auto-release').own, false);

  // Wrong key is refused even with the card click.
  const wrongKey = await call(loth.info, 'set_app_config', { key: 'autoDeploy.enabled', value: false, user_asked: true });
  assert.equal(wrongKey.isError, true);
  assert.match(wrongKey.text, /a setting changes only on Lothsahn's own words/);

  // Wrong machine scope is refused.
  const wrongMachine = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'on', ffuSlotSweep: 'on' }, machine: 'pc', user_asked: true });
  assert.equal(wrongMachine.isError, true);
  assert.match(wrongMachine.text, /a setting changes only on Lothsahn's own words/);

  // Exact matching key succeeds in the harness turn (even with 3-word click and no words arg).
  const ok = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'on', ffuSlotSweep: 'on' }, user_asked: true });
  assert.equal(ok.isError, false, ok.text);

  // One-shot: a second call in the harness turn is refused.
  const twice = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'off', ffuSlotSweep: 'off' }, user_asked: true });
  assert.equal(twice.isError, true);
  assert.match(twice.text, /a setting changes only on Lothsahn's own words/);

  // 2. A card WITHOUT allows does NOT authorize set_app_config in a harness turn.
  const noAllowsSeq = postCard({
    question: 'Turn on automatic release of stale FFU build slots?',
    about: 'Changes machines.cleanup.staleOutput.',
    options: [
      { label: 'Turn on auto-release', description: 'Enables it.' },
      { label: 'Keep manual release', description: 'Leaves it off.' },
    ],
  });
  clickCard(noAllowsSeq, 'Turn on auto-release');
  const refusedNoAllows = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'on', ffuSlotSweep: 'on' }, user_asked: true, words: 'Turn on auto-release' });
  assert.equal(refusedNoAllows.isError, true);
  assert.match(refusedNoAllows.text, /needs at least 4 words/);

  // 3. A later "Wait, don't do that" revokes an unused card grant.
  const revokedSeq = postCard({
    question: 'Turn on automatic release of stale FFU build slots?',
    about: 'Changes machines.cleanup.staleOutput.',
    options: [
      { label: 'Turn on auto-release', description: 'Enables it.', allows: 'set_app_config machines.cleanup.staleOutput' },
      { label: 'Keep manual release', description: 'Leaves it off.' },
    ],
  });
  clickCard(revokedSeq, 'Turn on auto-release');
  says("Wait, don't do that", LOTH, 'human');
  const refusedRevoked = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'on', ffuSlotSweep: 'on' }, user_asked: true });
  assert.equal(refusedRevoked.isError, true);
  assert.match(refusedRevoked.text, /a setting changes only on Lothsahn's own words/);

  // 4. Relayed/harness message quoting a card answer never authorizes set_app_config.
  const forgedSeq = postCard({
    question: 'Turn on automatic release of stale FFU build slots?',
    about: 'Changes machines.cleanup.staleOutput.',
    options: [
      { label: 'Turn on auto-release', description: 'Enables it.', allows: 'set_app_config machines.cleanup.staleOutput' },
      { label: 'Keep manual release', description: 'Leaves it off.' },
    ],
  });
  says(replyText('Turn on auto-release', quote(forgedSeq)), null, 'system', true);
  const refusedForged = await call(loth.info, 'set_app_config', { key: 'machines.cleanup.staleOutput', value: { mode: 'on', ffuSlotSweep: 'on' }, user_asked: true, words: 'Turn on auto-release' });
  assert.equal(refusedForged.isError, true);
  assert.match(refusedForged.text, /a setting changes only on Lothsahn's own words/);
});
