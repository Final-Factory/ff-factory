/**
 * The All projects view's poll (w8938), measured on a synthetic portal of a real one's size: what one GET /api/for-me costs
 * when nothing is new, as the route ran it before (server/index.ts at 6d212765: the tail of the person's orchestrator's
 * transcript read and parsed, onYou, and the page's work list sorted once more) and as it runs now (server/forMePoll.ts),
 * and what it costs when one line is new or the orchestrator is at work. Each pair of answers is compared: a difference
 * ends the run.
 * Local only: CI runs no timing tests (CONTRIBUTING.md "Performance").
 *
 *   node --import ./scripts/testEnv.ts scripts/bench-for-me.ts [--sessions 977] [--work 6400] [--machines 6] [--sandboxes 8]
 *     [--released 900] [--openWork 3000] [--people 4] [--lines 3000] [--big 10] [--rounds 40]
 *
 * The transcript: --lines events in turns as an orchestrator writes them (a message in, its thinking, two to four tool calls
 * with their results, its reply, the turn's result line), a tool result of 1.5 to 4.5 kB and every --big-th one of 20 to 60 kB.
 * The ledger: --work requests, the last --openWork of them open, shared between --people people; the one who asks has six
 * questions waiting. The sizes are a guess at a busy portal's, not read from one.
 *
 * At the calm pace the page asks every 4 s and the waiting inputs are kept 5 s, so one open page reads them again on every
 * other poll: the "inputs kept" and "inputs read again" rows are those two polls, and "one page every 4 s" is their mean.
 * At the quick pace (about every second while the orchestrator works, docs/master-view.md §4) the transcript grows between
 * polls with lines the chat leaves out: the last rows time that poll, which reads the tail as every poll did before.
 *
 * The portal VM's two shared vCPUs are slower than a workstation: read the numbers as a ratio.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../server/store.ts';
import { SessionManager } from '../server/sessions.ts';
import { MachineManager } from '../server/machines.ts';
import { Agents } from '../server/agents.ts';
import { Identity } from '../server/identity.ts';
import { isOpen } from '../server/work.ts';
import { ChatRead, WaitingRead, forMe, type WaitingInputs } from '../server/forMePoll.ts';
import { CHAT_TAIL, cardsOf, chatLines, recentTitles, type ForMe } from '../shared/forMe.ts';
import { onYou } from '../shared/waiting.ts';
import type { Config } from '../server/config.ts';
import type { SessionHandle } from '../server/sessions.ts';
import type { Machine, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const arg = (k: string, d: number) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const N = arg('sessions', 977);
const W = arg('work', 6400);
const M = arg('machines', 6);
const SB = arg('sandboxes', 8);
const RELEASED = arg('released', 900);
const OPEN = arg('openWork', 3000);
const PEOPLE = Math.max(1, arg('people', 4));
const LINES = arg('lines', 3000);
const BIG = Math.max(1, arg('big', 10));
const ROUNDS = Math.max(3, arg('rounds', 40));
const T = new Date(Date.now() - 86_400_000).toISOString();
const PRIORITIES = ['low', 'normal', 'normal', 'normal', 'high', 'urgent'] as const;

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'for-me-'));
const cfg = {
  dataDir: dir,
  sandboxRoot: dir,
  standingRoot: path.join(dir, '_agents'),
  repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
  defaultBase: 'origin/main',
  models: ['opus'],
  defaultModel: 'opus',
  protectedPaths: [],
  limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
  orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
  worker: { permissionMode: 'bypassPermissions', effort: 'low' },
  unity: {},
} as unknown as Config;
const store = new Store(dir);
const words = 'belt splitter desync join catch-up portal reconnect state build sandbox placement bench ticket unity editor crash save load ship cargo drone mining turret research tree'.split(' ');
const text = (i: number, n: number) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 13) % words.length]).join(' ');
/** About `chars` characters as a tool prints them: a line each, every third with quoted words, so the file's JSON has escapes to read. */
const para = (i: number, chars: number) => {
  const parts: string[] = [];
  for (let got = 0, k = 0; got < chars; k++) {
    const s = k % 3 === 2 ? `  "${text(i + k, 2)}": "${text(i + k + 1, 8)}",\n` : `${text(i + k, 12)}.\n`;
    parts.push(s);
    got += s.length;
  }
  return parts.join('').slice(0, chars);
};

// The portal's workers, computers and ledger, as scripts/bench-loop-blocks.ts makes them.
const people: UserInfo[] = Array.from({ length: PEOPLE }, (_, k) => ({ userId: k ? `person${k}` : 'tester', displayName: k ? `Person ${k}` : 'Tester', role: k ? 'member' : 'owner' }) as UserInfo);
const me = people[0];
const sessions: SessionInfo[] = [];
const spread = (count: number, of: number) => new Set(Array.from({ length: Math.min(count, of) }, (_, k) => Math.floor((k * of) / count)));
const releasedAt = spread(RELEASED, N);
for (let i = 0; i < N; i++) {
  const sb = `slot${(i >> 3) % SB}`;
  const released = releasedAt.has(i);
  sessions.push({
    id: `s${i.toString(16).padStart(7, '0')}`,
    kind: 'worker',
    title: `w${6000 + (i % 400)}: ${text(i, 8)}`,
    status: !released && i % 70 === 1 ? 'running' : i % 25 === 0 ? 'idle' : 'stopped',
    permissionMode: 'bypassPermissions',
    createdAt: T,
    lastActivityAt: T,
    turns: 12,
    costUsd: 3.21,
    pendingPermissions: [],
    sdkSessionId: `0f8c${i}-aaaa-bbbb-cccc-1234567890ab`,
    lastResult: `${text(i, 60)}\n`.repeat(4),
    machineId: `m${i % M}`,
    machineSandbox: sb,
    ...(released ? { placeReleased: { sandbox: sb, branch: `sandbox/${sb}-w${i}`, at: T, why: 'its check-in is far' } } : {}),
  } as unknown as SessionInfo);
}
// Each person's own orchestrator; the first one's is the transcript the poll reads.
const orchestrators = people.map(
  (p, k) =>
    ({
      id: `o${k.toString(16).padStart(7, '0')}`,
      kind: 'orchestrator',
      orchestratorRole: 'personal',
      title: p.displayName,
      status: 'idle',
      permissionMode: 'bypassPermissions',
      createdAt: T,
      lastActivityAt: T,
      turns: 300,
      costUsd: 120,
      pendingPermissions: [],
      requestedBy: { userId: p.userId, displayName: p.displayName },
    }) as unknown as SessionInfo,
);
const mine = orchestrators[0];
for (const s of [...sessions, ...orchestrators]) store.sessions.set(s.id, s);
for (let k = 0; k < M; k++) {
  const sbs = Array.from({ length: SB }, (_, j) => ({
    id: `slot${j}`,
    branch: `sandbox/slot${j}`,
    path: `/sb/m${k}/slot${j}`,
    status: 'ready',
    createdAt: T,
    unity: { state: j % 3 === 0 ? 'running' : 'stopped' },
    sessionIds: sessions.filter((s) => s.machineId === `m${k}` && s.machineSandbox === `slot${j}`).map((s) => s.id),
    git: { branch: `sandbox/slot${j}`, dirty: 0, untracked: 0, ahead: 0, behind: 0, at: new Date().toISOString() },
  }));
  store.machines.set(`m${k}`, { id: `m${k}`, host: `m${k}`, purpose: 'work', status: 'ready', online: true, repoPath: '/r', home: '/h', portalUrl: 'http://x', sandboxRoot: '/sb', maxSandboxes: SB, sessionIds: [], createdAt: T, sandboxes: sbs } as unknown as Machine);
}
const releasedIds = sessions.filter((s) => s.placeReleased).map((s) => s.id);
const byId = new Map(sessions.map((s) => [s.id, s]));
let asked = 0;
for (let i = 0; i < W; i++) {
  // The last OPEN requests are open, held by released workers first (they wait to resume); every other is closed.
  const open = W - 1 - i < OPEN;
  const s = open && releasedIds.length ? byId.get(releasedIds[i % releasedIds.length])! : sessions[i % N];
  const by = people[i % PEOPLE];
  const created = new Date(Date.now() - 86_400_000 + i * 1000).toISOString();
  // Six of the asking person's open requests ask them something: their cards.
  const question = open && by === me && asked < 6 && i % 97 === 0 ? { text: `${text(i, 30)}?`, at: created } : undefined;
  if (question) asked += 1;
  store.work.set(`w${i}`, {
    id: `w${i}`,
    title: text(i, 10),
    brief: `${text(i, 200)}\n`.repeat(3),
    status: open ? (i % 5 === 0 ? 'blocked' : 'active') : 'done',
    priority: PRIORITIES[(i * 7) % PRIORITIES.length],
    createdAt: created,
    updatedAt: created,
    keys: [`ref:${i}`],
    sessionIds: [s.id],
    links: { [s.id]: { at: created, how: 'sent' } },
    requesters: [{ userId: by.userId, displayName: by.displayName }],
    humanAsked: true,
    prs: [],
    log: Array.from({ length: 40 }, (_, k) => `10:${String(k).padStart(2, '0')} worker ${s.id}: ${text(i + k, 14)}`),
    findings: `${text(i, 120)}\n`.repeat(2),
    requestedBy: { userId: by.userId, displayName: by.displayName },
    ...(question ? { question } : {}),
  } as unknown as WorkItem);
}
const sm = new SessionManager(cfg, store);
const machines = new MachineManager(cfg, store, sm);
for (const s of [...sessions, ...orchestrators]) sm.sessions.set(s.id, { info: s, live: s.status === 'running', lastFrom: 'system', stop: () => {} } as unknown as SessionHandle);
{
  const m = machines as unknown as { links: Map<string, unknown>; stats: Map<string, unknown> };
  for (const k of store.machines.keys()) {
    m.links.set(k, { ws: {}, lastPong: Date.now(), since: Date.now() });
    m.stats.set(k, { at: T, hostname: k, platform: 'win32', cpuModel: 'x', cpuCount: 16, loadPct: 20, memTotalBytes: 64e9, memFreeBytes: 32e9, unity: { limit: 2, used: 1, interactive: 1, batch: 0, outside: 0, players: 0, overLimit: false, ramLimitPct: 90, waiting: [], granted: [], at: T } });
  }
}
const agents = new Agents(cfg, store, sm, machines, new Identity(cfg, () => people));

// The orchestrator's transcript, a turn at a time.
let tools = 0;
let turns = 0;
const turn = () => {
  const i = turns++;
  const human = i % 3 !== 0;
  const uuid = `u${i}`;
  store.append(mine.id, { kind: 'user', from: human ? 'human' : 'system', text: human ? para(i, 240) : `[worker report] w${6000 + i}: ${para(i, 900)}`, uuid });
  store.append(mine.id, { kind: 'thinking', text: para(i + 1, 1200) });
  for (let k = 0; k < 2 + (i % 3); k++) {
    const toolUseId = `t${i}-${k}`;
    tools += 1;
    store.append(mine.id, { kind: 'tool_use', toolUseId, name: k % 2 ? 'mcp__portal__read_work' : 'mcp__portal__list_work', input: { id: `w${6000 + i}`, note: para(i + k, 300) } });
    store.append(mine.id, { kind: 'tool_result', toolUseId, isError: false, text: para(i + k + 2, tools % BIG === 0 ? 20_000 + ((tools * 7919) % 40_000) : 1500 + ((tools * 131) % 3000)) });
  }
  store.append(mine.id, { kind: 'assistant', text: para(i + 5, 700) });
  store.append(mine.id, { kind: 'result', ok: true, text: para(i + 6, 200), costUsd: 0.21, turns: 4, durationMs: 41_000, answers: [uuid] });
};
while (store.lastSeq(mine.id) < LINES) turn();

// Before (server/index.ts at 6d212765): the route's handler and its onYouOf, with the clock that ages the inputs.
let clock = 0;
const readInputs = (): WaitingInputs => {
  const all = agents.orchestrators.forPage();
  return {
    sessions: [...store.sessions.values()],
    delegations: [...store.delegations.values()],
    work: all.filter(isOpen),
    allWork: all,
    live: agents.workLive(),
    reviewers: agents.orchestrators.reviewers().map((r) => r.userId.toLowerCase()),
  };
};
let waitingInputs: { at: number; v: WaitingInputs } | undefined;
const onYouOfBefore = (who: UserInfo) => {
  const now = clock;
  if (!waitingInputs || now - waitingInputs.at > 5000) waitingInputs = { at: now, v: readInputs() };
  const { reviewers, ...input } = waitingInputs.v;
  const orchestratorId = agents.orchestrators.personalOf(who.userId)?.info.id;
  const viewer = { userId: who.userId, displayName: who.displayName, reviewer: reviewers.includes(who.userId.toLowerCase()), role: who.role };
  return onYou({ ...input, me: viewer, ...(orchestratorId ? { orchestratorId } : {}) });
};
const before = (after: number): ForMe => {
  const own = agents.orchestrators.personalOf(me.userId);
  const chat = own ? chatLines(store.readTranscript(own.info.id, CHAT_TAIL), Number.isFinite(after) ? after : 0) : [];
  return {
    project: 'bench',
    orchestrator: own ? { id: own.info.id, status: own.info.status } : null,
    chat,
    cards: cardsOf(onYouOfBefore(me).items),
    recent: recentTitles(agents.orchestrators.forPage().filter(isOpen), me.userId),
  };
};
// After: what the route calls now, wired as server/index.ts wires it.
const sources = { project: 'bench', chat: new ChatRead(store), waiting: new WaitingRead(readInputs, () => clock), orchestratorOf: (userId: string) => agents.orchestrators.personalOf(userId)?.info };
const now = (after: number): ForMe => forMe(sources, me, after);

const show = (ms: number) => (ms < 10 ? ms.toFixed(3) : ms.toFixed(1)).padStart(9);
const median = (fn: () => unknown, rounds: number, each?: () => void) => {
  const ms: number[] = [];
  for (let r = 0; r <= rounds; r++) {
    each?.();
    const t0 = performance.now();
    fn();
    // The first run warms the code up and is not counted.
    if (r > 0) ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  return { median: ms[ms.length >> 1], max: ms.at(-1)! };
};
const row = (label: string, fn: () => unknown, rounds = ROUNDS, each?: () => void) => {
  const r = median(fn, rounds, each);
  console.log(`${label.padEnd(64)} median ${show(r.median)} ms  max ${show(r.max)} ms`);
  return r.median;
};
const same = (what: string, a: ForMe, b: ForMe) => {
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  console.error(`${what}: the two answers differ`);
  process.exit(1);
};

const first = before(0);
same('a first load', first, now(0));
let cursor = first.chat.at(-1)?.seq ?? 0;
const tail = store.tailText(mine.id, CHAT_TAIL) ?? '';
console.log(`synthetic portal: ${store.sessions.size} sessions, ${W} requests (${[...store.work.values()].filter(isOpen).length} open), ${PEOPLE} people`);
console.log(`the transcript: ${store.lastSeq(mine.id)} lines, its last ${CHAT_TAIL} are ${(Buffer.byteLength(tail) / 1e6).toFixed(2)} MB; a first load answers ${first.chat.length} chat lines, ${first.cards.length} cards, ${first.recent.length} titles`);

console.log('\nthe parts of one call, as it ran before:');
const events = store.readTranscript(mine.id, CHAT_TAIL);
row('  the transcript tail, read and parsed', () => store.readTranscript(mine.id, CHAT_TAIL));
row('  its chat lines (chatLines)', () => chatLines(events, cursor));
row('  the page work list (forPage: the ledger sorted)', () => agents.orchestrators.forPage());
row('  the titles from it (filter, recentTitles)', () => recentTitles(agents.orchestrators.forPage().filter(isOpen), me.userId));
row('  the waiting inputs, read again (forPage, workLive)', readInputs, Math.min(ROUNDS, 20));
row('    of that, workLive alone (every request\'s state)', () => agents.workLive(), Math.min(ROUNDS, 20));
row('  onYou for one person, inputs kept', () => onYouOfBefore(me));
row('  the person\'s own orchestrator, found (personalOf)', () => agents.orchestrators.personalOf(me.userId));

console.log('\none call when nothing is new:');
const nothing = (what: string, fn: (after: number) => ForMe, each?: () => void) => row(what, () => fn(cursor), ROUNDS, each);
same('nothing new', before(cursor), now(cursor));
const keptBefore = nothing('  before, inputs kept', before);
const keptNow = nothing('  now, inputs kept', now);
const againBefore = nothing('  before, inputs read again', before, () => (clock += 6000));
const againNow = nothing('  now, inputs read again', now, () => (clock += 6000));
same('nothing new, later', before(cursor), now(cursor));
console.log(`${'  one page every 4 s, on average (every other reads the inputs)'.padEnd(64)} before ${show((keptBefore + againBefore) / 2)} ms  now ${show((keptNow + againNow) / 2)} ms  (${((keptBefore + againBefore) / (keptNow + againNow)).toFixed(1)}x)`);

// One poll as it ran before and one as it runs now, right after `write` put lines on file. Both must answer `expected`
// new chat lines, which the page then holds.
const withNewLines = (what: string, expected: number, write: (r: number) => void) => {
  const ms = { before: [] as number[], now: [] as number[] };
  for (let r = 0; r < ROUNDS; r++) {
    write(r);
    let t0 = performance.now();
    const a = before(cursor);
    ms.before.push(performance.now() - t0);
    t0 = performance.now();
    const b = now(cursor);
    ms.now.push(performance.now() - t0);
    same(what, a, b);
    if (a.chat.length !== expected) {
      console.error(`${what}: ${a.chat.length} lines answered`);
      process.exit(1);
    }
    cursor = a.chat.at(-1)?.seq ?? cursor;
    // The next poll, with what was new held: nothing new again, and no read.
    same(`after ${what}`, before(cursor), now(cursor));
  }
  for (const k of ['before', 'now'] as const) {
    ms[k].sort((x, y) => x - y);
    console.log(`${`  ${k}, inputs kept`.padEnd(64)} median ${show(ms[k][ms[k].length >> 1])} ms  max ${show(ms[k].at(-1)!)} ms`);
  }
};

console.log('\none call when one line is new (a reply and its turn\'s result line):');
withNewLines('one new line', 1, (r) => {
  store.append(mine.id, { kind: 'assistant', text: para(r, 700) });
  store.append(mine.id, { kind: 'result', ok: true, text: para(r + 1, 200), costUsd: 0.21, turns: 4, durationMs: 41_000 });
});

console.log('\none call while the orchestrator works (a tool call and its result are new, no chat line):');
withNewLines('a tool call', 0, (r) => {
  const toolUseId = `toolu_work_${r}`;
  store.append(mine.id, { kind: 'tool_use', toolUseId, name: 'mcp__portal__read_work', input: { id: `w${7000 + r}`, note: para(r, 300) } });
  store.append(mine.id, { kind: 'tool_result', toolUseId, isError: false, text: para(r + 2, 1500 + ((r * 131) % 3000)) });
});

agents.orchestrators.close();
agents.close();
sm.stopAll();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
