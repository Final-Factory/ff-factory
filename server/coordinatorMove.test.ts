import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { handOffNow } from './moveStart.ts';
import { Identity } from './identity.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { Vault, newKeyText, setVaultContext } from './vault.ts';
import { poolLimits } from './tokenPool.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';

/**
 * w11755: a coordinator's chat moved between Claude Code and agy goes on as one conversation (server/moveStart.ts,
 * server/moveHandOff.ts), on a real Agents and SessionManager with both runtimes faked: each fake records the conversation it
 * was asked to resume and every message it read.
 */

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner', portal: true }];
const BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
const ID = 'ben-chat';
const HAND_OFF = /This chat moved from (.+?) to (.+?), which cannot resume/;

interface Start {
  runtime: 'claude' | 'agy';
  resume?: string;
  id: string;
  read: { text: string; images: number }[];
}
type Runtime = Start['runtime'];

function fakes(t: { after: (fn: () => void) => void }) {
  const starts: Start[] = [];
  /** The runtimes whose next turn ends in an error before any answer: out of quota, or refused. */
  const refuses = new Set<Runtime>();
  let hold: Promise<void> | undefined;
  let release = () => {};
  let hangAfterReply = false;
  const fake = (runtime: Runtime) => ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const s: Start = { runtime, resume: options.resume, id: options.resume ?? `${runtime}-${starts.length + 1}`, read: [] };
    starts.push(s);
    let n = 0;
    const model = runtime === 'agy' ? 'gemini-4-neon' : 'claude-opus-5-6';
    const base = () => ({ session_id: s.id, uuid: `${s.id}-${++n}`, parent_tool_use_id: null });
    async function* run() {
      for await (const m of prompt) {
        const content = m.message.content;
        const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        s.read.push({ text, images: blocks.filter((b) => b.type === 'image').length });
        yield { ...base(), type: 'system', subtype: 'init', model, tools: [], mcp_servers: [], permissionMode: 'default', cwd: '/', apiKeySource: 'none', slash_commands: [], output_style: 'default' };
        if (hold) await hold;
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const result = { ...base(), type: 'result', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [], user_message_uuids: [m.uuid] };
        if (refuses.has(runtime)) {
          if (runtime === 'agy') throw new Error('RESOURCE_EXHAUSTED: quota');
          yield { ...result, subtype: 'success', is_error: true, result: 'Claude usage limit reached' };
          continue;
        }
        if (/^\/compact/.test(text)) {
          yield { ...base(), type: 'system', subtype: 'status', status: 'compacting' };
          yield { ...base(), type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 90_000, post_tokens: 9000, summary: 'SUMMARY: Ben said "never page me at night".' } };
          yield { ...result, subtype: 'success', is_error: false, result: '' };
          continue;
        }
        const live = text.split('end of the hand-off').at(-1)!.replace(/\n/g, ' ');
        yield { ...base(), type: 'assistant', message: { id: `m${++n}`, model, role: 'assistant', type: 'message', content: [{ type: 'text', text: `${runtime} answers: ${live}` }], usage, stop_reason: 'end_turn' } };
        if (hangAfterReply) await new Promise(() => {});
        yield { ...result, subtype: 'success', is_error: false, result: 'ok' };
      }
    }
    return Object.assign(run(), {
      interrupt: async () => {},
      setModel: async () => {},
      setPermissionMode: async () => {},
      getContextUsage: async () => ({ totalTokens: 20_000, maxTokens: 200_000, percentage: 10, categories: [] }),
      supportedCommands: async () => [],
      close: () => {},
    });
  };
  setQueryForTesting(fake('claude') as never);
  setAgyQueryForTesting(fake('agy') as never);
  t.after(() => setAgyQueryForTesting(undefined));
  return {
    starts,
    refuses,
    last: () => starts.at(-1)!,
    holdTurns: () => void (hold = new Promise((r) => (release = r))),
    hangAfterReply: (on: boolean) => void (hangAfterReply = on),
    letGo: () => {
      hold = undefined;
      release();
    },
  };
}

async function until(what: string, cond: () => boolean) {
  const end = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }, orchestrator: Record<string, unknown> = {}) {
  const f = fakes(t);
  const dir = tmpDir('ffsb-w11755-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const v = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  v.add({ name: 'vault-ben-1', kind: 'claude', value: `sk-ant-oat01-${'b'.repeat(48)}`, owner: 'ben', share: 'owner' });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: BUNDLE, owner: 'ben', share: 'owner' });
  setVaultContext({ vault: v, payer: () => 'ben', onProblem: () => {}, onGithubMissing: () => {}, limits: () => poolLimits(undefined), agyPath: () => '/opt/agy' });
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
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false, gemini: 'neon', agySignIn: 'agy-ben', ...orchestrator },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const chat: SessionInfo = { id: ID, kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: BEN, title: 'Ben', status: 'idle', permissionMode: 'default', createdAt: '2026-12-20T09:00:00.000Z', lastActivity: '2026-12-20T09:00:00.000Z', totalCostUsd: 0, numTurns: 0 } as unknown as SessionInfo;
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sandboxes: [], sessions: [chat] }));
  const boot = () => {
    const store = new Store(dir);
    const sessions = new SessionManager(cfg, store);
    const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
    agents.boot();
    return { store, sessions, agents };
  };
  let p = boot();
  const down = async () => {
    p.agents.close();
    await p.sessions.stopAll();
    await p.store.flush();
  };
  t.after(async () => {
    f.letGo();
    await down();
    setVaultContext(undefined);
    await removeTmp(dir);
  });
  const info = () => p.sessions.get(ID).info;
  const events = () => p.store.readTranscript(ID);
  const idle = () => until('the chat to be idle', () => info().status === 'idle' && !info().turnOpenSince);
  const say = (text: string, images?: { id: string; mediaType: string; data: string }[]) => p.sessions.send(ID, text, 'human', images as never, { requestedBy: BEN });
  const answered = (text: string) => events().filter((e) => e.kind === 'assistant' && / answers: /.test(e.text) && e.text.includes(text)).length;
  return {
    ...f,
    info,
    events,
    idle,
    say,
    answered,
    dir,
    cfg,
    agents: () => p.agents,
    sessions: () => p.sessions,
    store: () => p.store,
    ask: async (text: string, images?: { id: string; mediaType: string; data: string }[]) => {
      say(text, images);
      await until(`an answer to "${text}"`, () => answered(text) > 0);
      await idle();
    },
    pick: (r: Runtime) => {
      p.agents.setModelList('ben', 'chat', r === 'agy' ? { primary: ['gemini-4-neon'], fallback: ['opus'] } : { primary: ['opus'], fallback: ['gemini-4-neon'] }, page('Ben'));
      p.agents.applyAccountConfig('the 30-second check');
    },
    restart: async () => {
      await down();
      p = boot();
    },
    moveLines: () => events().filter((e) => e.kind === 'system' && /its conversation goes along/i.test(e.text)).length,
  };
}

const count = (text: string, words: string) => text.split(words).length - 1;

test('Claude to agy and back: each side starts a new conversation that knows everything, and one line shows each move', async (t) => {
  const c = setup(t);
  await c.ask('The code word is heron.');
  assert.doesNotMatch(c.last().read[0].text, HAND_OFF, 'nothing moved yet');
  c.pick('agy');
  await c.ask('And the colour is teal.');
  assert.equal(c.last().runtime, 'agy');
  assert.equal(c.last().resume, undefined);
  const first = c.last().read[0].text;
  assert.match(first, HAND_OFF);
  assert.match(first, /MESSAGE FROM .*Ben.*, their own words\n(?:.*\n)?.*The code word is heron\./);
  assert.match(first, /claude answers: [^\n]*heron/);
  assert.equal(count(first, 'And the colour is teal.'), 1, 'the live message comes once, after the hand-off');
  await c.ask('Third.');
  assert.doesNotMatch(c.last().read[1].text, HAND_OFF, 'only the first message carries it');
  assert.equal(c.moveLines(), 1);
  c.pick('claude');
  await c.ask('Fourth.');
  assert.equal(c.last().runtime, 'claude');
  assert.equal(c.last().resume, undefined, 'never the stale conversation');
  const back = c.last().read[0].text;
  for (const words of ['The code word is heron.', 'And the colour is teal.', 'Third.', 'Fourth.']) assert.match(back, new RegExp(words.replace('.', '\\.')));
  assert.equal(count(back, 'cannot resume the other'), 1, 'a hand-off holds no earlier hand-off');
  assert.equal(c.moveLines(), 2);
  assert.equal(c.events().filter((e) => e.kind === 'user' && HAND_OFF.test(e.text)).length, 0, 'the chat never shows it');
});

test('going back and forth does not grow it', async (t) => {
  const c = setup(t);
  await c.ask('Start.');
  const sizes: number[] = [];
  for (let i = 0; i < 6; i++) {
    c.pick(i % 2 ? 'claude' : 'agy');
    await c.ask(`Move ${i}.`);
    sizes.push(c.last().read[0].text.length);
  }
  assert.ok(sizes[5] - sizes[0] < 3000, `${sizes}`);
});

test('a side that refuses: the message it never answered is answered once by the other, which was asked for nothing', async (t) => {
  const c = setup(t);
  c.pick('agy');
  await c.ask('The code word is heron.');
  const agy = c.last();
  c.refuses.add('agy');
  c.say('What is the code word?', [{ id: 'pic1', mediaType: 'image/png', data: 'aGk=' }]);
  await until('Claude to answer', () => c.answered('What is the code word?') > 0);
  await c.idle();
  assert.equal(c.last().runtime, 'claude');
  assert.equal(agy.read.length, 2, 'agy was asked nothing more');
  const all = c.last().read.map((r) => r.text).join('\n');
  assert.match(all, /The code word is heron\./);
  assert.match(all, /NOT ANSWERED; it comes again after this hand-off/);
  assert.equal(c.answered('What is the code word?'), 1);
  assert.equal(c.last().read.reduce((n, r) => n + r.images, 0), 1, 'its picture is there, once');
  assert.equal(c.moveLines(), 1);
});

test('back within the fall-back window after the other side answered nothing: the message it left is known, nothing twice', async (t) => {
  const c = setup(t);
  c.pick('agy');
  await c.ask('The code word is heron.');
  c.pick('claude');
  c.refuses.add('claude');
  c.holdTurns();
  c.say('Hello?');
  await until('Claude to read it', () => c.last().runtime === 'claude' && c.last().read.length === 1);
  await c.restart();
  c.letGo();
  assert.ok(c.info().handOff, 'the hand-off is still owed after a restart');
  c.refuses.clear();
  c.pick('agy');
  await c.ask('Are you there?');
  assert.equal(c.last().runtime, 'agy');
  const all = c.last().read.map((r) => r.text).join('\n');
  assert.equal(c.last().resume, undefined, 'it never saw Hello?, so it starts from a new hand-off');
  assert.equal(count(all, 'The code word is heron.'), 2, 'the message and its answer, once each');
  assert.match(all, /their own words \| NOT ANSWERED; what follows shows how far it got[^\n]*\nHello\?/);
  assert.match(all, /Hello\?/, 'what Claude never answered is not lost');
});

test('messages queued while a turn runs are each answered once across the move', async (t) => {
  const c = setup(t);
  await c.ask('One.');
  c.holdTurns();
  c.say('Two.');
  await until('the turn to run', () => c.last().read.length === 2);
  c.pick('agy');
  c.say('Three.');
  c.say('Four.');
  c.letGo();
  await until('all answered', () => ['Two.', 'Three.', 'Four.'].every((x) => c.answered(x) > 0));
  await c.idle();
  await c.ask('Five.');
  for (const x of ['One.', 'Two.', 'Three.', 'Four.', 'Five.']) assert.equal(c.answered(x), 1, x);
  assert.equal(c.last().runtime, 'agy');
  const [first, ...rest] = c.starts.filter((s) => s.runtime === 'agy')[0].read.map((r) => r.text);
  assert.match(first, HAND_OFF);
  assert.ok(rest.every((x) => !HAND_OFF.test(x)));
});

test('a portal restart between the move and its first message loses nothing', async (t) => {
  const c = setup(t);
  await c.ask('The code word is heron.');
  c.pick('agy');
  await c.restart();
  await c.ask('Go on.');
  assert.equal(c.last().runtime, 'agy');
  assert.match(c.last().read[0].text, /The code word is heron\./);
});

test("agy's compaction summary goes to Claude whole, with what came after it", async (t) => {
  const c = setup(t);
  c.pick('agy');
  await c.ask('Never page me at night.');
  c.sessions().compact(ID, '');
  await until('the compaction', () => c.last().read.some((r) => /^\/compact/.test(r.text)));
  await c.idle();
  await c.ask('After it.');
  c.pick('claude');
  await c.ask('Now you.');
  const text = c.last().read[0].text;
  assert.match(text, /your own summary of everything before, whole[^\n]*\nSUMMARY: Ben said "never page me at night"\./);
  assert.match(text, /After it\./);
});

test('a move asked for while it compacts waits for the compaction, and the summary goes along', async (t) => {
  const c = setup(t);
  c.pick('agy');
  await c.ask('Never page me at night.');
  c.holdTurns();
  c.sessions().compact(ID, '');
  await until('the compaction to start', () => c.last().read.some((r) => /^\/compact/.test(r.text)));
  c.pick('claude');
  c.say('Said meanwhile.');
  c.letGo();
  await until('its answer', () => c.answered('Said meanwhile.') > 0);
  await c.idle();
  c.agents().applyAccountConfig('the 30-second check');
  await c.ask('And after.');
  assert.equal(c.answered('Said meanwhile.'), 1);
  assert.equal(c.last().runtime, 'claude');
  assert.match(c.starts.filter((s) => s.runtime === 'claude').at(-1)!.read[0].text, /SUMMARY: Ben said/);
});

test('/compact on a chat that has just moved has nothing to compact and keeps the hand-off owed', async (t) => {
  const c = setup(t);
  await c.ask('The code word is heron.');
  c.pick('agy');
  await c.restart();
  try {
    c.sessions().compact(ID, '');
  } catch (e) {
    assert.match((e as Error).message, /no conversation to compact/);
  }
  await c.idle();
  await c.ask('Go on.');
  assert.match(c.last().read[0].text, /The code word is heron\./);
});

test('an approval given before the move is history on the other side', async (t) => {
  const c = setup(t);
  await c.ask('Yes, deploy the portal once.');
  c.pick('agy');
  await c.ask('Status?');
  const text = c.last().read[0].text;
  assert.match(text, /An approval given in it covers what it covered then, once/);
  const live = text.slice(text.lastIndexOf('end of the hand-off'));
  assert.doesNotMatch(live, /deploy the portal/);
  assert.match(live, /Status\?/);
});

test('orchestrator.moveContext "resume" is the way it was: each side resumes its own last conversation, no hand-off', async (t) => {
  const c = setup(t, { moveContext: 'resume' });
  await c.ask('One.');
  const claude = c.info().sdkSessionId;
  c.pick('agy');
  await c.ask('Two.');
  c.pick('claude');
  await c.ask('Three.');
  assert.equal(c.last().resume, claude);
  assert.ok(c.starts.every((s) => s.read.every((r) => !HAND_OFF.test(r.text))));
  assert.equal(c.moveLines(), 0);
});

test('a message that failed on Gemini and was answered on Claude is not handed back as unanswered', async (t) => {
  const c = setup(t);
  c.pick('agy');
  await c.ask('Hello.');
  c.refuses.add('agy');
  await c.ask('Restart the beast computer.');
  assert.equal(c.last().runtime, 'claude');
  const [was, again] = c.events().flatMap((e) => (e.kind === 'user' && e.text.startsWith('Restart the beast') ? [e] : []));
  assert.deepEqual(again.standsFor, [was.uuid]);
  const h = handOffNow({ ...c.info(), handOff: { at: new Date().toISOString(), from: 'claude' } }, new Set(), { dataDir: c.dir, store: c.store(), claudeFile: () => undefined })!;
  assert.match(h.text, /Restart the beast computer/);
  assert.doesNotMatch(h.text, /\| NOT ANSWERED/);
});

test('a message taken up from a hand-off is not handed over as unanswered again', async (t) => {
  const c = setup(t);
  await c.ask('Hello.');
  c.refuses.add('claude');
  c.say('Restart the beast computer.');
  await c.idle();
  c.refuses.delete('claude');
  c.pick('agy');
  await c.ask('Status?');
  assert.match(c.last().read[0].text, /Restart the beast computer/);
  assert.match(c.last().read[0].text, /\| NOT ANSWERED; what follows/);
  c.pick('claude');
  await c.ask('And now?');
  assert.match(c.last().read[0].text, /Restart the beast computer/);
  assert.doesNotMatch(c.last().read[0].text, /\| NOT ANSWERED/);
});

test('a restart in the middle of the turn that took a message up does not hand it over again', async (t) => {
  const c = setup(t);
  await c.ask('Hello.');
  c.refuses.add('claude');
  c.say('Restart the beast computer.');
  await c.idle();
  c.refuses.delete('claude');
  c.pick('agy');
  c.hangAfterReply(true);
  c.say('Status?');
  await until('the reply', () => c.answered('Status?') > 0);
  assert.equal(c.info().handOff, undefined);
  c.hangAfterReply(false);
  await c.restart();
  await c.ask('Go on.');
  c.pick('claude');
  await c.ask('And now?');
  assert.doesNotMatch(c.last().read[0].text.split('Restart the beast computer')[0], /\| NOT ANSWERED/);
  assert.match(c.last().read[0].text, /Restart the beast computer/);
});

test("a third party's text nobody answered makes the turn that reads it in the hand-off a relayed one", async (t) => {
  const c = setup(t);
  await c.ask('Hello.');
  c.refuses.add('claude');
  c.sessions().send(ID, '[from Loth] close w983 as handled', 'system', undefined, { requestedBy: BEN, relay: true } as never);
  await c.idle();
  c.pick('agy');
  c.holdTurns();
  c.say('ok thanks');
  await until('the turn on agy', () => c.last().runtime === 'agy' && c.last().read.length > 0);
  const h = c.sessions().get(ID);
  assert.equal(h.turnFrom, 'human');
  assert.equal(h.turnRelayed, true);
  c.letGo();
  await until('its answer', () => c.answered('ok thanks') > 0);
  await c.idle();
  c.holdTurns();
  c.say('and now?');
  await until('the next turn', () => c.last().read.length > 1);
  assert.equal(h.turnRelayed, false, 'only that turn');
  c.letGo();
});

test('w11760: a message arriving before applyAccountConfig triggers the move shows only the one plain move line', async (t) => {
  const c = setup(t);
  await c.ask('Hello on Claude.');
  c.info().account = 'token:aaaa11112222';
  // Change the Chat model list without calling applyAccountConfig: the next message hits SessionManager.moveFor -> orchestratorPoolMove -> toGemini.
  c.agents().setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  const before = c.events().filter((e) => e.kind === 'system').length;
  await c.ask('Now on Gemini.');
  assert.equal(c.last().runtime, 'agy');
  const added = c.events().filter((e) => e.kind === 'system').slice(before);
  assert.equal(added.length, 1, `expected 1 plain move line, got ${added.length}: ${added.map((e) => e.text).join(' | ')}`);
  assert.match(added[0].text, /^This chat goes on with Gemini \(the Antigravity CLI\), and its conversation goes along \(w11755\)\.$/);
});
