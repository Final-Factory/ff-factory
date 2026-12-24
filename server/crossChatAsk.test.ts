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
import { ASK_TOOL } from '../shared/ask.ts';
import {
  findCrossChatDuplicate,
  formatCrossChatRefusal,
  formatOtherChatsLookup,
  RECENT_ASK_WINDOW_MS,
  type CrossChatSnapshot,
} from '../shared/crossChatAsk.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { useFakeVault } from './testVault.ts';

useFakeVault();

const fake = fakeQuery({ stepMs: 1 });
setQueryForTesting(((args: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: never }) => fake(args as never)) as never);

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner', portal: true }];

const opts2 = (a = 'Yes, do this now', b = 'No, leave it as is') => [
  { label: a, description: 'Applies the change immediately for new runs.', recommended: true },
  { label: b, description: 'Keeps current behavior unchanged for now.' },
];

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-xchat-'));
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
  store.onEvent = (sid, e) => o.observeAsk(sid, e);
  t.after(async () => {
    o.close();
    agents.close();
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
  return { dir, store, o, agents, sessions, call };
}

test('w9232 replay: real card 1588 (biscuit kernel-gated fence) is refused against prior Final Factory card and against monthly timer', () => {
  const nowMs = Date.parse('2026-12-14T12:55:14Z');
  const card1588 = {
    request: 'w9186',
    ask: {
      question: "On biscuit, a fenced worker can still start an unfenced program or use your desktop logins and keys, because Linux can't block that until a newer kernel.",
      about: 'The fence clean-up on biscuit is merged. Linux only enforces the socket block from kernel 7.1 on.',
      options: opts2('Wait for a newer Linux kernel', 'Block desktop services now'),
    },
  };

  // 1) Against real answered Final Factory card #142238 from 2026-11-27 (16.9 days earlier)
  const ffWithPriorCard: CrossChatSnapshot = {
    chat: 'Final Factory',
    open: [],
    recent: [
      {
        seq: 142238,
        at: '2026-11-27T15:42:00Z',
        closedAt: '2026-11-27T20:24:00Z',
        request: 'w6434',
        outcome: 'answered',
        answer: 'Keep Linux warn-only until kernel 7.1; do not ask again.',
        ask: {
          question: "Should biscuit's Linux read fence 'on' block workers from the secret files now, even though its kernel lacks socket blocking?",
          about: 'Biscuit is on an older Linux kernel that cannot enforce socket blocking yet.',
          options: opts2(),
        },
      },
    ],
    timers: [],
  };
  const mCard = findCrossChatDuplicate(card1588, [ffWithPriorCard], nowMs);
  assert.ok(mCard, 'card 1588 must match prior Final Factory card #142238');
  assert.equal(mCard.kind, 'recent');
  assert.equal(mCard.chat, 'Final Factory');
  assert.equal(mCard.card.seq, 142238);
  const refusal1 = formatCrossChatRefusal('Lothsahn', mCard);
  assert.match(refusal1, /Final Factory/);
  assert.match(refusal1, /#142238/);
  assert.match(refusal1, /Keep Linux warn-only until kernel 7\.1/);

  // 2) Against real standing timer t-72003c45 in Final Factory chat
  const ffWithTimer: CrossChatSnapshot = {
    chat: 'Final Factory',
    open: [],
    recent: [],
    timers: [
      {
        id: 't-72003c45',
        title: "Monthly: Linux kernel update for the fence's socket block (w9186)",
        note: 'Check the Linux machines (biscuit first) for their kernel version and Landlock ABI; never bug lothsahn.',
        scheduleText: 'every 168 h',
        state: 'active',
        nextFireAt: '2026-12-21T17:09:14Z',
      },
    ],
  };
  const mTimer = findCrossChatDuplicate(card1588, [ffWithTimer], nowMs);
  assert.ok(mTimer, 'card 1588 must match standing timer t-72003c45');
  assert.equal(mTimer.kind, 'timer');
  assert.equal(mTimer.timer.id, 't-72003c45');
  const refusal2 = formatCrossChatRefusal('Lothsahn', mTimer);
  assert.match(refusal2, /t-72003c45/);
  assert.match(refusal2, /Final Factory/);
});

test('w9232 replay: real card 1765 (2 GB GPU Low quality, w9171) is refused against open Final Factory card 229677, and vice versa for 230557', () => {
  const nowMs = Date.parse('2026-12-14T17:00:10Z');
  const card1765 = {
    request: 'w9171',
    ask: {
      question: 'Should the game start players with weak graphics cards (2 GB or less) on Low quality the first time it runs?',
      about: 'Half of the graphics-driver crashes happen on 2 GB cards running out of memory.',
      options: opts2('Yes, start small cards on Low', 'No, leave quality as is'),
    },
  };
  const ffOpen229677: CrossChatSnapshot = {
    chat: 'Final Factory',
    open: [
      {
        seq: 229677,
        at: '2026-12-14T08:09:10Z',
        request: 'w9171',
        ask: {
          question: 'Should we add the two small graphics safety steps for weak cards?',
          about: 'Half of the graphics-card crashes come on 2 GB cards running out of memory.',
          options: opts2(),
        },
      },
    ],
    recent: [],
    timers: [],
  };

  const m = findCrossChatDuplicate(card1765, [ffOpen229677], nowMs);
  assert.ok(m, 'card 1765 must be refused against open Final Factory card #229677');
  assert.equal(m.kind, 'open');
  assert.equal(m.by, 'request');
  assert.equal(m.card.seq, 229677);
  const refusal = formatCrossChatRefusal('Lothsahn', m);
  assert.match(refusal, /Final Factory/);
  assert.match(refusal, /#229677/);

  // And even WITHOUT request id overlap, card 230557 (w9195) in FF chat is caught against open card 1765 (w9171) in Master chat
  const card230557 = {
    request: 'w9195',
    ask: {
      question: "Should FF1 pick its default graphics quality from how much memory the player's graphics card has?",
      about: 'The FF1 video memory study is finished.',
      options: opts2(),
    },
  };
  const masterOpen1765: CrossChatSnapshot = {
    chat: 'All projects (master)',
    open: [{ seq: 1765, at: '2026-12-14T17:00:10Z', request: 'w9171', ask: card1765.ask }],
    recent: [],
    timers: [],
  };
  const mReverse = findCrossChatDuplicate(card230557, [masterOpen1765], Date.parse('2026-12-14T21:01:23Z'));
  assert.ok(mReverse, 'card 230557 must match open Master card #1765 by text similarity');
  assert.equal(mReverse.kind, 'open');
  assert.equal(mReverse.by, 'text');
  assert.equal(mReverse.card.seq, 1765);
});

test('w9232: unrelated cards and cards older than 30 days are not falsely refused', () => {
  const nowMs = Date.parse('2026-12-14T17:00:00Z');
  const other: CrossChatSnapshot = {
    chat: 'Final Factory',
    open: [
      {
        seq: 219804,
        at: '2026-12-08T08:03:00Z',
        request: 'w8516',
        ask: {
          question: 'Remove unused firewall allow rules on LothLaptop?',
          about: 'The ledger cleanup stalled this firewall cleanup request on LothLaptop.',
          options: opts2(),
        },
      },
    ],
    recent: [
      {
        seq: 100001,
        at: '2026-11-01T10:00:00Z',
        closedAt: '2026-11-01T11:00:00Z',
        request: 'w5000',
        outcome: 'answered',
        answer: 'Yes',
        ask: {
          question: 'Should we start weak graphics cards on Low quality?',
          about: 'Graphics crashes happen on 2 GB cards.',
          options: opts2(),
        },
      },
    ],
    timers: [],
  };

  // Real pair that used to false-positive before boilerplate stop words: different request & machine
  const diffFirewall = findCrossChatDuplicate(
    {
      request: 'w8482',
      ask: {
        question: 'Reopen the BEAST firewall cleanup request?',
        about: 'The ledger cleanup stalled removing Windows-prompt firewall allow rules on BEAST.',
        options: opts2(),
      },
    },
    [other],
    nowMs,
  );
  assert.equal(diffFirewall, undefined, 'different machine/request firewall card should not be refused');

  // Card older than 30 days should not match
  const expired = findCrossChatDuplicate(
    {
      request: 'w9999',
      ask: {
        question: 'Should we start weak graphics cards on Low quality?',
        about: 'Graphics crashes happen on 2 GB cards.',
        options: opts2(),
      },
    },
    [other],
    nowMs,
    RECENT_ASK_WINDOW_MS,
  );
  assert.equal(expired, undefined, 'answered card older than 30 days should not refuse');
});

test('w9232 integration: ask_person refuses cross-chat duplicate across master & project chats, allows deliberate retry, records recentAsks, and other_chat_asks inspects both + remote cells', async (t) => {
  const { o, store, agents, call } = setup(t);
  const ffChat = o.personalFor(LOTH, false);
  const masterChat = o.personalFor(LOTH, true);

  // 1) Open a card in Final Factory chat (via tool_use + tool_result in transcript, as live ask_person does)
  const ffAskInput = {
    request: 'w9171',
    question: 'Should we add the two small graphics safety steps for weak cards?',
    about: 'Half of the graphics-card crashes happen on small two gigabyte cards running out of memory.',
    options: opts2('Yes, add both safety steps', 'No, measure memory first'),
  };
  const first = await call(ffChat.info, ASK_TOOL, ffAskInput);
  assert.equal(first.isError, false, first.text);
  const ev = store.append(ffChat.info.id, { kind: 'tool_use', toolUseId: 'tu-ff-1', name: 'mcp__sandboxes__ask_person', input: ffAskInput });
  store.append(ffChat.info.id, { kind: 'tool_result', toolUseId: 'tu-ff-1', text: first.text, isError: false });
  assert.equal(ffChat.info.openAsks?.length, 1);

  // 2) Master chat calls other_chat_asks before asking -> sees Final Factory's open card
  const lookup = await call(masterChat.info, 'other_chat_asks', { query: 'graphics' });
  assert.equal(lookup.isError, false, lookup.text);
  assert.match(lookup.text, /Final Factory/);
  assert.match(lookup.text, new RegExp(`#${ev.seq}`));
  assert.match(lookup.text, /weak cards/);

  // 3) Master chat calls ask_person for the same topic/request -> refused once with chat & seq
  const masterAskInput = {
    request: 'w9171',
    question: 'Should the game start players with weak graphics cards on Low quality the first time it runs?',
    about: 'Half of the graphics-driver crashes happen on small two gigabyte cards running out of memory.',
    options: opts2('Yes, start small cards on Low', 'No, leave quality as is'),
  };
  const dup = await call(masterChat.info, ASK_TOOL, masterAskInput);
  assert.equal(dup.isError, true, 'master chat duplicate must be refused');
  assert.match(dup.text, /Final Factory/);
  assert.match(dup.text, new RegExp(`#${ev.seq}`));

  // 4) Deliberate second call with the same question goes through (same escape hatch as w6813/w1812)
  const retry = await call(masterChat.info, ASK_TOOL, masterAskInput);
  assert.equal(retry.isError, false, retry.text);

  // 5) Close the card in Final Factory chat -> recorded in recentAsks; a new cross-chat ask is refused with the recorded reason
  const closed = await call(ffChat.info, 'close_question', { seq: ev.seq, why: 'Lothsahn said measure memory first before changing defaults.' });
  assert.equal(closed.isError, false, closed.text);
  assert.equal(ffChat.info.openAsks, undefined);
  assert.equal(ffChat.info.recentAsks?.length, 1);
  assert.equal(ffChat.info.recentAsks![0].outcome, 'closed');
  assert.match(ffChat.info.recentAsks![0].answer ?? '', /measure memory first/);

  const afterClose = await call(masterChat.info, ASK_TOOL, {
    request: 'w9171',
    question: 'Should weak graphics cards start on Low quality on first launch?',
    about: 'Half of the graphics-card crashes happen on small two gigabyte cards running out of memory.',
    options: opts2('Yes, start on Low', 'No, keep Medium'),
  });
  assert.equal(afterClose.isError, true, 'must still refuse against recently closed card');
  assert.match(afterClose.text, /measure memory first/);

  // 6) Remote cell snapshots via remotePersonAsks are included in both lookup and refusal
  o.remotePersonAsks = async () => [
    {
      chat: 'Wingman',
      open: [],
      recent: [],
      timers: [
        {
          id: 't-wing-1',
          title: 'Monthly: Wingman telemetry quota check',
          note: 'Checks Wingman telemetry quota every month automatically without asking.',
          scheduleText: 'monthly',
          state: 'active',
        },
      ],
    },
  ];
  const remoteLookup = await call(masterChat.info, 'other_chat_asks', {});
  assert.equal(remoteLookup.isError, false);
  assert.match(remoteLookup.text, /## Wingman/);
  assert.match(remoteLookup.text, /t-wing-1/);

  // 7) Orchestrator brief carries the one-line rule
  const brief = (agents.orchestratorOptions(masterChat.info) as { systemPrompt: { append: string } }).systemPrompt.append;
  assert.match(brief, /other_chat_asks/);
  assert.match(brief, /w9232/);

  // formatOtherChatsLookup handles empty list cleanly
  assert.match(formatOtherChatsLookup('Lothsahn', [], Date.now()), /no other orchestrator chats/);
});
