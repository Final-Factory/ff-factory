import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { SessionInfo } from '../shared/types.ts';
import { projectSlug } from './claudeHome.ts';
import { AgentSession, setQueryForTesting, trimFrom } from './sessions.ts';
import { Store } from './store.ts';
import { rebuildMeterAsync } from './cliTranscript.ts';
import { tmpDir } from './testTmp.ts';
import { checkSeal, sealStore, type TranscriptSeal } from './transcriptSeal.ts';
import { WHOLE_DAYS, lastCompactions, trimTranscript } from './transcriptTrim.ts';

// w11540: Claude Code reads a conversation's whole transcript into memory to resume it; a very large one ended its project's
// cell again and again. It is cut to its last two compactions first, and nothing may lose the conversation.

const say = (n: number, text = `message ${n}`) => `${JSON.stringify({ type: 'user', uuid: `u${n}`, message: { role: 'user', content: text } })}\n`;
const compaction = (n: number, more: object = {}) => `${JSON.stringify({ parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid: `c${n}`, content: 'Conversation compacted', ...more })}\n`;
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
/** What looks like a compaction and is none: a subagent's, and one quoted in a message or in a tool's structured result. */
const decoys = compaction(90, { isSidechain: true }) + say(91, compaction(92)) + `${JSON.stringify({ type: 'user', toolUseResult: { type: 'system', subtype: 'compact_boundary' } })}\n`;

test('w11540: lastCompactions finds the conversation\'s own compactions from the end back, whatever the window', async () => {
  const file = path.join(tmpDir('ffsb-trim-find-'), 's.jsonl');
  const parts = [say(1), compaction(1), say(2), say(3, 'é'.repeat(300)), compaction(2), decoys, compaction(3), say(4), decoys];
  fs.writeFileSync(file, parts.join(''));
  const at = (i: number) => Buffer.byteLength(parts.slice(0, i).join(''));
  const size = fs.statSync(file).size;
  for (const window of [40, 41, 97, 500, 1 << 20]) {
    assert.deepEqual(await lastCompactions(file, size, 2, window), [at(6), at(4)], `window ${window}`);
    assert.deepEqual(await lastCompactions(file, size, 9, window), [at(6), at(4), at(1)], `window ${window}`);
  }
  // only the bytes that were checked count
  assert.deepEqual(await lastCompactions(file, at(6), 2), [at(4), at(1)]);
});

test('w11540: trimTranscript keeps what follows the second-last compaction, and the whole file beside it', async () => {
  const dir = tmpDir('ffsb-trim-cut-');
  const file = path.join(dir, 's.jsonl');
  const kept = compaction(2) + say(3) + compaction(3) + say(4);
  const all = say(1) + compaction(1) + say(2) + kept;
  fs.writeFileSync(file, all);
  const old = `${file}.${Date.now() - (WHOLE_DAYS + 1) * 86_400_000}.whole.log`;
  const recent = `${file}.${Date.now() - 86_400_000}.whole.log`;
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(recent, 'recent');
  let sealed: [number, string] | undefined;
  const r = await trimTranscript(file, Buffer.byteLength(all), async (size, sum) => {
    assert.equal(fs.readFileSync(file, 'utf8'), all, 'sealed before the cut file takes the name');
    sealed = [size, sum];
  });
  assert.ok(typeof r !== 'string', String(r));
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  assert.deepEqual(sealed, [Buffer.byteLength(kept), sha(kept)]);
  assert.equal(fs.readFileSync(r.whole, 'utf8'), all);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['s.jsonl', path.basename(r.whole), path.basename(recent)].sort(), 'the old whole transcript is gone, nothing else is left');
});

test('w11540: a transcript that cannot be cut safely stays as it is, with nothing left beside it', async () => {
  const cases: [string, string, (file: string) => Promise<void>, { gone?: () => boolean }, RegExp][] = [
    ['one compaction', say(1) + compaction(1) + say(2), async () => {}, {}, /fewer than two/],
    ['nothing before', compaction(1) + say(1) + compaction(2), async () => {}, {}, /nothing lies before/],
    ['given up', say(1) + compaction(1) + compaction(2), async () => {}, { gone: () => true }, /given up/],
    ['no seal', say(1) + compaction(1) + compaction(2), async () => Promise.reject(new Error('disk full')), {}, /disk full/],
    ['grew', say(1) + compaction(1) + compaction(2), async (f) => fs.appendFileSync(f, say(9)), {}, /grew/],
  ];
  for (const [name, body, seal, o, why] of cases) {
    const dir = tmpDir('ffsb-trim-not-');
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, body);
    const r = await trimTranscript(file, Buffer.byteLength(body), () => seal(file), o).catch((e: Error) => e.message);
    assert.match(String(r), why, name);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(body), name);
    assert.deepEqual(fs.readdirSync(dir), ['s.jsonl'], name);
  }
});

test('w11540: a host that ended between the cut\'s seal and the cut itself: the whole transcript still passes, an edited one does not', async () => {
  const dir = tmpDir('ffsb-trim-was-');
  const file = path.join(dir, 's.jsonl');
  const kept = compaction(1) + compaction(2) + say(2);
  const all = say(1) + kept;
  const sum = (s: string) => ({ size: Buffer.byteLength(s), sha256: sha(s) });
  const store = sealStore(path.join(dir, 'seals'));
  assert.equal(await store.save('c', { v: 1, ...sum(kept), at: 'x', final: false, was: sum(all) }), true, 'on disk once it says so');
  const seal = (await sealStore(path.join(dir, 'seals')).load('c')) as TranscriptSeal;
  assert.deepEqual(seal.was, sum(all));
  for (const body of [all, kept]) {
    fs.writeFileSync(file, body);
    const c = await checkSeal(file, seal);
    assert.ok(c.ok);
    assert.equal(c.hasher.size, Buffer.byteLength(body));
    fs.writeFileSync(file, body.replace('message 2', 'message Z'));
    assert.equal((await checkSeal(file, seal)).ok, false, 'edited');
  }
});

test('w11540: AgentSession cuts a very large transcript before Claude Code reads it, and resumes the same conversation again and again', async (t) => {
  const dir = tmpDir('ffsb-trim-session-');
  const home = path.join(dir, 'claude');
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const sid = crypto.randomUUID();
  const file = path.join(home, 'projects', projectSlug(cwd), `${sid}.jsonl`);
  const read: { resume?: string; text: string }[] = [];
  setQueryForTesting((({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    read.push({ resume: options.resume as string | undefined, text: fs.readFileSync(file, 'utf8') });
    (options.onProcessSpawned as ((pid: number) => void) | undefined)?.(dead);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: 'm', uuid: 'init' };
      for await (const _ of prompt) {
        fs.appendFileSync(file, say(100 + read.length));
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, session_id: sid, uuid: crypto.randomUUID() };
        return;
      }
    })();
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const was = trimFrom.bytes;
  t.after(() => void (trimFrom.bytes = was));
  const store = new Store(path.join(dir, 'data'));
  t.after(() => store.flush());
  const kept = compaction(1) + say(2) + compaction(2) + say(3);
  const all = say(1, 'x'.repeat(5000)) + kept;
  trimFrom.bytes = 4000;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, all);
  const info: SessionInfo = { id: 'sess-11540', kind: 'worker', title: 't', status: 'idle', permissionMode: 'bypassPermissions', createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0, pendingPermissions: [], sdkSessionId: sid };
  store.putSession(info);
  for (const n of [1, 2]) {
    const s = new AgentSession({ ...info }, store, () => ({ cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: home } }), new EventEmitter());
    s.send(`ask ${n}`);
    for (let i = 0; i < 500 && (s.live || read.length < n || (await store.seals.load(sid))?.size !== fs.statSync(file).size); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(read[n - 1]?.resume, sid, `run ${n} resumed`);
    assert.equal(s.info.sdkSessionId, sid);
  }
  assert.equal(read[0].text, kept, 'Claude Code read the cut transcript');
  assert.equal(read[1].text, kept + say(101), 'and went on from it');
  assert.equal((await store.seals.load(sid))?.was, undefined, 'the next seal is the cut file\'s own');
  const wholes = fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.whole.log'));
  assert.equal(wholes.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), wholes[0]), 'utf8'), all);
  assert.ok(store.readTranscript('sess-11540').some((e) => e.kind === 'system' && /is cut to its last two compactions/.test(e.text)), 'the chat says so');
});

test('w11540: a very large transcript\'s tally is rebuilt from its last compactions, never from more than the bound', async () => {
  const dir = tmpDir('ffsb-trim-meter-');
  const file = path.join(dir, 's.jsonl');
  const call = (n: number) => JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { id: `m${n}`, model: 'claude-opus-5-6', usage: { input_tokens: 30_000, output_tokens: 5 }, content: [] } }) + '\n';
  const kept = compaction(1) + say(2) + call(2) + compaction(2) + say(3) + call(3);
  fs.writeFileSync(file, kept);
  const want = await rebuildMeterAsync(file);
  assert.ok(want, 'a tally');
  fs.writeFileSync(file, say(1, 'x'.repeat(50_000)) + call(1) + kept);
  assert.deepEqual(await rebuildMeterAsync(file, 20_000), want, 'only what follows the second-last compaction was read');
  assert.equal(await rebuildMeterAsync(file, 100), undefined, 'still over the bound: no tally');
  fs.writeFileSync(file, say(1, 'x'.repeat(50_000)) + call(1));
  assert.equal(await rebuildMeterAsync(file, 20_000), undefined, 'no compaction to start from: no tally');
});
