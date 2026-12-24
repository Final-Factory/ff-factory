import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProviderManager } from './providers.ts';
import { AttachmentStore } from './attachments.ts';
import { describeThreadFiles, fetchThreadFiles, listThreadFiles, parseDiscordThread, THREAD_FETCH_MAX_FILES } from './ffboxThreadFiles.ts';
import { FROM_CONNECTOR_TYPES, PROVIDER_QUERIES, REPORT_LIMITS, mintProviderToken, tokenSha256 } from './providerProtocol.ts';
import { CATALOG } from './launch.ts';
import { MockConnector } from '../e2e/mockConnector.ts';
import type { Config } from './config.ts';
import { tmpDir } from './testTmp.ts';

const THREAD = '1558176042089447425';
const GUILD = '530867164866150410';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function setup(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dataDir = tmpDir('ffbox-threadfiles-');
  // w6835: the links close before anything can fail (a hello that timed out under load skipped this). The folder goes when
  // this file's process exits (tmpDir, as in providers.test.ts): a link's close event arms a save after pm.close().
  let c: MockConnector | undefined;
  let pm: ProviderManager | undefined;
  let server: http.Server | undefined;
  t.after(() => {
    c?.close();
    pm?.close();
    server?.close();
  });
  const token = mintProviderToken();
  const cfg = { dataDir, providers: { ffbox: { enabled: true, tokenSha256: tokenSha256(token) } } } as unknown as Config;
  pm = new ProviderManager(cfg);
  pm.statusPollMs = 0;
  const store = new AttachmentStore(dataDir);
  server = http.createServer();
  server.on('upgrade', (req, socket, head) => pm!.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  c = new MockConnector(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, token);
  await c.hello({ protocol: 2 });
  return { pm, store, c, dataDir };
}

type Q = { id: string; what: string; args?: Record<string, unknown> };
function onQuery(c: MockConnector, answer: (q: Q) => void) {
  const timer = setInterval(() => {
    for (let i = c.received.findIndex((m) => m.type === 'query'); i >= 0; i = c.received.findIndex((m) => m.type === 'query')) answer(c.received.splice(i, 1)[0] as Q);
  }, 10);
  return () => clearInterval(timer);
}

const save = Buffer.from(Array.from({ length: 120_000 }, (_, i) => (i * 7919) % 251));
const runtimeLog = Buffer.from('runtime log line\n'.repeat(4000));
const shot = Buffer.from('not really a png');

const thread = { id: THREAD, conversation: 773, channel: 'bug_reports', title: 'Slow after an hour', link: `https://discord.com/channels/${GUILD}/${THREAD}`, attachments: 4 };
const FILES = [
  { name: 'BugReport_20261009_185502.zip', bytes: save.length, sha256: sha(save), content_type: 'application/zip', kind: 'save', message: '1558176042089447426', author: 'Bug Bot', bot: true, at: '2026-10-09T18:55:03Z', fetchable: true },
  { name: 'runtime.log', bytes: runtimeLog.length, sha256: sha(runtimeLog), content_type: 'text/plain', kind: 'log', author: 'Bug Bot', bot: true, at: '2026-10-09T18:55:03Z', fetchable: true },
  // The same bytes posted again, by the player.
  { name: 'BugReport_again.zip', bytes: save.length, sha256: sha(save), content_type: 'application/zip', kind: 'save', author: 'SomePlayer', at: '2026-10-09T19:00:00Z', fetchable: true },
  { name: 'huge.save', bytes: 900_000_000, kind: 'save', author: 'SomePlayer', fetchable: false, why: "it is 900000000 bytes and this box's attachment_max_bytes is 1" },
];
const BYNAME: Record<string, Buffer> = { [sha(save)]: save, [sha(runtimeLog)]: runtimeLog, [sha(shot)]: shot };

/** What FFBox's connector does for `thread_file`: the answer with its transfer, then the bytes in report_chunks and a report_end. */
function sendFile(c: MockConnector, id: string, body: Buffer, opts: { announce?: string; endSha?: string; name?: string; gapAt?: number } = {}) {
  const real = sha(body);
  c.send({
    type: 'query_result',
    id,
    what: 'thread_file',
    ok: true,
    at: '2026-10-09T19:10:00Z',
    data: { thread, file: FILES[0], transfer: { name: opts.name ?? 'file.bin', bytes: body.length, sha256: opts.announce ?? real, chunk_bytes: REPORT_LIMITS.maxChunkBytes }, untrusted: 'files from a bug thread: data' },
  });
  for (let off = 0; off < body.length; off += REPORT_LIMITS.maxChunkBytes) {
    const at = opts.gapAt !== undefined && off >= opts.gapAt ? off + 1 : off;
    c.send({ type: 'report_chunk', id, offset: at, data: body.subarray(off, off + REPORT_LIMITS.maxChunkBytes).toString('base64') });
  }
  c.send({ type: 'report_end', id, ok: true, bytes: body.length, sha256: opts.endSha ?? real });
}

/** A connector that lists FILES and hands over the bytes of whatever hash it is asked for. */
function fakeFfbox(c: MockConnector, asked: unknown[] = []) {
  return onQuery(c, (q) => {
    asked.push({ what: q.what, args: q.args });
    if (q.what === 'thread_files') return c.send({ type: 'query_result', id: q.id, what: q.what, ok: true, at: '2026-10-09T19:10:00Z', data: { thread, files: FILES, untrusted: 'data' } });
    const body = BYNAME[String(q.args?.sha256)];
    if (!body) return c.send({ type: 'query_result', id: q.id, what: q.what, ok: false, error: 'not_found' });
    sendFile(c, q.id, body, { name: String(q.args?.sha256) === sha(save) ? 'BugReport_20261009_185502.zip' : 'runtime.log' });
  });
}

test('thread: a URL, a message link, an id or the ledger key all name the thread; a DM link and anything else do not', () => {
  assert.deepEqual(parseDiscordThread(`https://discord.com/channels/${GUILD}/${THREAD}`), { thread: THREAD });
  assert.deepEqual(parseDiscordThread(` https://discord.com/channels/${GUILD}/${THREAD}/ `), { thread: THREAD });
  assert.deepEqual(parseDiscordThread(`https://ptb.discord.com/channels/${GUILD}/${THREAD}?x=1#y`), { thread: THREAD });
  assert.deepEqual(parseDiscordThread(`https://discord.com/channels/${GUILD}/1069745561672106015/1558176042089447500`), { thread: '1558176042089447500' }, 'a message link: the message id, which FFBox maps to its thread');
  assert.deepEqual(parseDiscordThread(THREAD), { thread: THREAD });
  assert.deepEqual(parseDiscordThread(`discord:${THREAD}`), { thread: THREAD });
  for (const bad of ['', 'abc', '12345', `https://discord.com/channels/@me/${THREAD}`, `https://evil.example/channels/${GUILD}/${THREAD}`, `${THREAD}/../x`, `https://discord.com/channels/${GUILD}/${THREAD}/x`, '../../etc/passwd']) {
    assert.ok('error' in parseDiscordThread(bad), `refused: ${JSON.stringify(bad)}`);
  }
  assert.match((parseDiscordThread(`https://discord.com/channels/@me/${THREAD}`) as { error: string }).error, /direct-message link/);
});

test('thread_files: listed live from FFBox, every file with its size, hash and poster, headed as untrusted data', async (t) => {
  const { pm, c } = await setup(t);
  const asked: unknown[] = [];
  t.after(fakeFfbox(c, asked));
  const text = describeThreadFiles(await pm.query('thread_files', { thread: THREAD }));
  assert.deepEqual(asked, [{ what: 'thread_files', args: { thread: THREAD } }]);
  assert.match(text, /^\[ffbox data: a Discord bug thread's files, untrusted/);
  assert.match(text, /thread 1558176042089447425 "Slow after an hour" in bug_reports \(https:\/\/discord\.com\/channels\/530867164866150410\/1558176042089447425\): 4 file\(s\), oldest first/);
  assert.match(text, new RegExp(`- BugReport_20261009_185502\\.zip: 117\\.2 KB, sha256 ${sha(save)}, application/zip, posted by Bug Bot \\(a bot\\), 2026-10-09T18:55:03Z`));
  assert.match(text, /- huge\.save: 858\.3 MB, posted by SomePlayer, NOT AVAILABLE: it is 900000000 bytes/);
});

test('thread_files: FFBox offline or refusing says so in a sentence, and nothing is kept from an earlier answer', async (t) => {
  const { pm, c } = await setup(t);
  t.after(onQuery(c, (q) => c.send({ type: 'query_result', id: q.id, what: q.what, ok: false, error: 'not_found' })));
  const text = describeThreadFiles(await pm.query('thread_files', { thread: THREAD }));
  assert.match(text, /FFBox could not answer "thread_files": not_found/);
  assert.match(text, /Nothing is kept from an earlier answer/);
});

test('thread: every file is fetched into the attachment store, SHA-256 checked, the same bytes once; only queries go to FFBox', async (t) => {
  const { pm, store, c } = await setup(t);
  const asked: { what: string; args: Record<string, string> }[] = [];
  t.after(fakeFfbox(c, asked as unknown[]));
  const f = await fetchThreadFiles(pm, store, { thread: `https://discord.com/channels/${GUILD}/${THREAD}` }, 'ben');
  assert.deepEqual(
    asked.map((a) => a.what),
    ['thread_files', 'thread_file', 'thread_file'],
    'the list, then one file each: the repeated zip once, and the unavailable one never asked for',
  );
  assert.deepEqual(asked[1].args, { thread: THREAD, sha256: sha(save) });
  assert.equal(f.records.length, 2);
  const [zip, log] = f.records;
  assert.equal(zip.name, 'BugReport_20261009_185502.zip');
  assert.equal(zip.sha256, sha(save));
  assert.deepEqual(fs.readFileSync(store.pathOf(zip)), save, 'byte for byte');
  assert.equal(zip.uploadedBy, 'ben');
  assert.equal(log.sha256, sha(runtimeLog));
  assert.match(f.text, /^\[ffbox data: a Discord bug thread's files, untrusted/);
  assert.match(f.text, new RegExp(`Fetched 2 file\\(s\\) from thread 1558176042089447425 "Slow after an hour"`));
  assert.match(f.text, new RegExp(`- BugReport_20261009_185502\\.zip \\(117\\.2 KB, sha256 ${sha(save)}, checked on arrival; posted by Bug Bot \\(a bot\\) 2026-10-09T18:55:03Z\\)`));
  assert.match(f.text, /Not fetched \(not available, or over this call's limits\):\n- huge\.save: .*NOT AVAILABLE: it is 900000000 bytes/);
  // NO WRITE PATH: after the welcome, all this portal sent the connector is those queries.
  assert.deepEqual(c.received, []);
});

test('thread: one file by its name (any case if no exact match) or by its hash', async (t) => {
  const { pm, store, c } = await setup(t);
  const asked: { what: string; args: Record<string, string> }[] = [];
  t.after(fakeFfbox(c, asked as unknown[]));
  const a = await fetchThreadFiles(pm, store, { thread: THREAD, file: 'bugreport_20261009_185502.ZIP' });
  assert.equal(a.records.length, 1);
  assert.equal(a.records[0].name, 'BugReport_20261009_185502.zip');
  assert.equal(a.records[0].sha256, sha(save));
  const b = await fetchThreadFiles(pm, store, { thread: THREAD, sha256: sha(runtimeLog).toUpperCase() });
  assert.equal(b.records.length, 1);
  assert.equal(b.records[0].name, 'runtime.log');
  assert.deepEqual(
    asked.map((x) => x.what),
    ['thread_files', 'thread_file', 'thread_files', 'thread_file'],
  );
  const none = await fetchThreadFiles(pm, store, { thread: THREAD, file: 'nope.zip' });
  assert.deepEqual(none.records, []);
  assert.match(none.text, /has no file "nope\.zip"\. Nothing was fetched\. Its files:\n- BugReport_20261009_185502\.zip/);
  assert.equal(asked.filter((x) => x.what === 'thread_file').length, 2, 'a name that matches nothing fetches nothing');
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD, file: 'huge.save' }), /no file of 1558176042089447425 arrived: .*NOT AVAILABLE: it is 900000000 bytes/);
});

test('thread: at most ten files a call; the rest are listed with how to ask for them', async (t) => {
  const { pm, store, c } = await setup(t);
  const many = Array.from({ length: 12 }, (_, i) => {
    const body = Buffer.from(`file number ${i} `.repeat(50));
    return { name: `f${i}.txt`, bytes: body.length, sha256: sha(body), fetchable: true, body };
  });
  t.after(
    onQuery(c, (q) => {
      if (q.what === 'thread_files') return c.send({ type: 'query_result', id: q.id, what: q.what, ok: true, data: { thread, files: many.map(({ body: _b, ...f }) => f), untrusted: 'data' } });
      const m = many.find((x) => x.sha256 === q.args?.sha256)!;
      sendFile(c, q.id, m.body, { name: m.name });
    }),
  );
  const f = await fetchThreadFiles(pm, store, { thread: THREAD });
  assert.equal(f.records.length, THREAD_FETCH_MAX_FILES);
  assert.match(f.text, /- f10\.txt: .*\(not fetched in this call: at most 10 files and 256\.0 MB at a time; ask for it with file or sha256\)/);
});

test('thread: a SHA-256 that differs from the list, a gap or a cut link is refused and nothing is handed out', async (t) => {
  const { pm, store, c } = await setup(t);
  const modes: Parameters<typeof sendFile>[3][] = [{ announce: 'b'.repeat(64), endSha: 'b'.repeat(64) }, { endSha: 'c'.repeat(64) }, { gapAt: REPORT_LIMITS.maxChunkBytes }];
  let n = 0;
  t.after(
    onQuery(c, (q) => {
      if (q.what === 'thread_files') return c.send({ type: 'query_result', id: q.id, what: q.what, ok: true, data: { thread, files: [FILES[0]], untrusted: 'data' } });
      sendFile(c, q.id, save, modes[n++]);
    }),
  );
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /did not arrive intact \(sha_mismatch: what was stored has sha256 [0-9a-f]{12}…, FFBox sent bbbbbbbbbbbb…\)/);
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /did not arrive intact \(sha_mismatch: report_end's SHA-256 is not the answer's\)/);
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /did not arrive intact \(bad_chunk: expected offset 45000, got 45001\)/);
});

test('thread: bytes that are not the file the list named are dropped, never handed out as it', async (t) => {
  const { pm, store, c } = await setup(t);
  t.after(
    onQuery(c, (q) => {
      if (q.what === 'thread_files') return c.send({ type: 'query_result', id: q.id, what: q.what, ok: true, data: { thread, files: [FILES[0]], untrusted: 'data' } });
      sendFile(c, q.id, shot); // consistent in itself, but not the hash asked for
    }),
  );
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /FFBox sent bytes with sha256 [0-9a-f]{12}…, the list said [0-9a-f]{12}…; dropped/);
});

test('thread: bad input is refused before anything is asked; FFBox not finding the thread says what it answers for', async (t) => {
  const { pm, store, c } = await setup(t);
  const asked: unknown[] = [];
  t.after(
    onQuery(c, (q) => {
      if (q.what === 'thread_files') asked.push(q.args);
      c.send({ type: 'query_result', id: q.id, what: q.what, ok: false, error: 'not_found' });
    }),
  );
  for (const thread of ['', '../../x', `https://discord.com/channels/@me/${THREAD}`]) await assert.rejects(fetchThreadFiles(pm, store, { thread }), /thread: /);
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD, file: 'a\u0000b' }), /file: /);
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD, sha256: '../../etc/passwd' }), /sha256: /);
  assert.deepEqual(asked, [], 'none of those reached FFBox');
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /FFBox could not list the files of 1558176042089447425: not_found.*only for threads of the bug channels it watches/);
  assert.deepEqual(asked, [{ thread: THREAD }]);
  c.close();
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD }), /: offline/);
});

test('no write path: the thread surface is read-only queries and a worker tool that only fetches', () => {
  assert.ok(PROVIDER_QUERIES.includes('thread_files') && PROVIDER_QUERIES.includes('thread_file'));
  assert.ok(PROVIDER_QUERIES.includes('archived_thread_files') && PROVIDER_QUERIES.includes('archived_thread_file'));
  // post_message (w901, server/ffboxPost.test.ts) and close_thread (w2670, server/ffboxClose.test.ts) write a message or archive a thread
  // as Max; set_config (w2672, server/ffboxConfig.test.ts) changes one live FFBox setting, never a secret. open_thread_posts (w4776)
  // reads threads' opening posts ("posts", a plural noun at the end, is a read; a query that posts still matches).
  assert.deepEqual(PROVIDER_QUERIES.filter((q) => /delete|purge|remove|move|write|rerun|re_run|upload|post(?!s$)|react|close|lock|set_/.test(q)), ['post_message', 'close_thread', 'set_config'], 'no query names a change but posting as Max, closing a thread and setting a live FFBox setting');
  assert.ok(FROM_CONNECTOR_TYPES.includes('report_chunk') && FROM_CONNECTOR_TYPES.includes('report_end'));
  assert.deepEqual(Object.keys(CATALOG.fetch_discord_thread_files).sort(), ['file', 'sha256', 'thread'], 'the worker tool takes a thread, a file name and a hash, nothing else');
  const src = fs.readFileSync(new URL('./ffboxThreadFiles.ts', import.meta.url), 'utf8');
  assert.ok(!/\.send\(/.test(src), 'it sends no frame of its own');
  assert.ok(!/discord\.com\/api|DISCORD_TOKEN|Bot \$\{/.test(src), 'it talks to no Discord API and holds no token');
  assert.match(src, /transferWhenFree\(providers, 'thread_file'/, 'it asks FFBox for bytes by the thread_file query');
  assert.equal(src.match(/transferWhenFree\(/g)?.length, 2, 'and archived_thread_file, for a file still on Discord: nothing else');
});

// ---- a closed thread FFBox never stored (w11223): listed and downloaded from Discord by FFBox

const MSG = '1558176042089447999';
const closed = { id: THREAD, channel: 'bug_reports', title: 'Old crash', link: `https://discord.com/channels/${GUILD}/${THREAD}`, archived: true };
const ZIP = { name: 'save.zip', bytes: save.length, kind: 'save', message: MSG, attachment: '1558176042089448001', role: 'opener', at: '2024-02-09T18:55:03Z', fetchable: true };
const LOG = { name: 'Player.log', bytes: runtimeLog.length, kind: 'log', message: MSG, attachment: '1558176042089448002', role: 'bot', bot: true, fetchable: true };
const BYATT: Record<string, Buffer> = { [ZIP.attachment]: save, [LOG.attachment]: runtimeLog };

type Asked = { what: string; args: Record<string, string> }[];
type Fail = { error: string; reason?: string };
/** An FFBox that stored nothing of the thread. `list` and `file` answer the two Discord queries in place of the defaults. */
function closedFfbox(c: MockConnector, asked: Asked, over: { files?: object[]; list?: (args: Record<string, string>) => object; file?: (q: Q) => Fail | { refused: string } | undefined; sha?: string } = {}) {
  return onQuery(c, (q) => {
    const args = (q.args ?? {}) as Record<string, string>;
    asked.push({ what: q.what, args });
    const say = (m: object) => c.send({ type: 'query_result', id: q.id, what: q.what, at: '2026-12-24T10:00:00Z', ...m });
    if (q.what === 'thread_files') return say({ ok: false, error: 'not_found' });
    if (q.what === 'archived_thread_files') return say(over.list?.(args) ?? { ok: true, data: { thread: closed, files: over.files ?? [ZIP, LOG], source: 'discord', untrusted: 'data' } });
    const special = over.file?.(q);
    if (special && 'error' in special) return say({ ok: false, ...special });
    if (special) return say({ ok: true, data: { thread: closed, file: ZIP, refused: special.refused, untrusted: 'data' } });
    const body = BYATT[args.attachment];
    const real = sha(body);
    say({ ok: true, data: { thread: closed, file: { ...ZIP, sha256: over.sha ?? real }, transfer: { name: 'file.bin', bytes: body.length, sha256: real, chunk_bytes: REPORT_LIMITS.maxChunkBytes }, untrusted: 'data' } });
    for (let off = 0; off < body.length; off += REPORT_LIMITS.maxChunkBytes) c.send({ type: 'report_chunk', id: q.id, offset: off, data: body.subarray(off, off + REPORT_LIMITS.maxChunkBytes).toString('base64') });
    c.send({ type: 'report_end', id: q.id, ok: true, bytes: body.length, sha256: real });
  });
}

test('closed thread: files FFBox never stored come from Discord through FFBox, by ids only, checked against the hash FFBox took', async (t) => {
  const { pm, store, c } = await setup(t);
  const asked: Asked = [];
  t.after(closedFfbox(c, asked));
  const f = await fetchThreadFiles(pm, store, { thread: `https://discord.com/channels/${GUILD}/${THREAD}` }, 'ben');
  assert.deepEqual(asked, [
    { what: 'thread_files', args: { thread: THREAD } },
    { what: 'archived_thread_files', args: { thread: THREAD } },
    { what: 'archived_thread_file', args: { thread: THREAD, message: MSG, attachment: ZIP.attachment } },
    { what: 'archived_thread_file', args: { thread: THREAD, message: MSG, attachment: LOG.attachment } },
  ], 'no address and no file name goes to FFBox');
  assert.deepEqual(f.records.map((r) => r.sha256), [sha(save), sha(runtimeLog)]);
  assert.deepEqual(fs.readFileSync(store.pathOf(f.records[0])), save, 'byte for byte');
  assert.match(f.text, /^\[ffbox data: a Discord bug thread's files, untrusted/);
  assert.match(f.text, new RegExp(`- save\\.zip \\(117\\.2 KB, sha256 ${sha(save)}, checked on arrival; posted by the thread's opener 2024-02-09T18:55:03Z\\)`));
  assert.match(f.text, /it downloaded these from Discord just now/);

  const one = await fetchThreadFiles(pm, store, { thread: THREAD, file: 'player.LOG' });
  assert.deepEqual(one.records.map((r) => r.sha256), [sha(runtimeLog)], 'one by its name');
  const n = asked.length;
  const none = await fetchThreadFiles(pm, store, { thread: THREAD, sha256: sha(save) });
  assert.match(none.text, /cannot be picked by sha256\. Nothing was fetched; ask for it with file/);
  assert.ok(asked.slice(n).every((a) => a.what !== 'archived_thread_file'));
  const both = await fetchThreadFiles(pm, store, { thread: THREAD, file: 'save.zip', sha256: sha(save) });
  assert.equal(both.records.length, 1);
  await assert.rejects(fetchThreadFiles(pm, store, { thread: THREAD, file: 'save.zip', sha256: 'd'.repeat(64) }), /not the one asked for; dropped/);
});

test('closed thread: the list says it is from Discord, follows its pages, and a message link gives Discord the thread', async (t) => {
  const { pm, c } = await setup(t);
  const asked: Asked = [];
  let rest: object = { ok: true, data: { thread: closed, files: [LOG], source: 'discord', untrusted: 'data' } };
  t.after(closedFfbox(c, asked, { list: (a) => (a.after ? rest : { ok: true, data: { thread: closed, files: [ZIP], source: 'discord', next_after: MSG, untrusted: 'data' } }) }));
  const text = describeThreadFiles(await listThreadFiles(pm, MSG, `https://discord.com/channels/${GUILD}/${THREAD}/${MSG}`));
  assert.deepEqual(asked.map((a) => a.args), [{ thread: MSG }, { thread: THREAD }, { thread: THREAD, after: MSG }]);
  assert.match(text, /2 file\(s\), oldest first/);
  assert.match(text, /Read from Discord just now: FFBox stored no files of this thread/);
  assert.match(text, /- Player\.log: 66\.4 KB, posted by a bot/);
  assert.doesNotMatch(text, /not complete|sha256 by hash/);
  rest = { ok: false, error: 'rate_limited', reason: 'rate limited by Discord, try again in 9 s' };
  assert.match(describeThreadFiles(await listThreadFiles(pm, THREAD)), /This list is not complete: the rest could not be read \(rate_limited: rate limited by Discord, try again in 9 s\)/);
});

test('closed thread: a refused channel, a deleted thread, a rate limit and an older FFBox each say so in their own words', async (t) => {
  const { pm, store, c } = await setup(t);
  let answer: Fail = { error: 'not_found', reason: 'not a thread of a bug channel this box watches' };
  const asked: Asked = [];
  t.after(closedFfbox(c, asked, { list: () => ({ ok: false, ...answer }) }));
  const fetch = () => fetchThreadFiles(pm, store, { thread: THREAD });
  await assert.rejects(fetch(), /not_found \(FFBox did not store this thread, so it asked Discord: not a thread of a bug channel this box watches\)/);
  answer = { error: 'not_found', reason: 'Discord has no thread with this id: it was deleted' };
  await assert.rejects(fetch(), /it asked Discord: Discord has no thread with this id: it was deleted/);
  answer = { error: 'rate_limited', reason: 'rate limited by Discord, try again in 40 s' };
  await assert.rejects(fetch(), (e: Error) => /: rate_limited \(.*rate limited by Discord, try again in 40 s\)$/.test(e.message) && !/not_found/.test(e.message));
  answer = { error: 'unsupported' };
  await assert.rejects(fetch(), /not_found \(FFBox did not store this thread, and its version cannot read a closed one from Discord yet/);
  assert.ok(asked.every((a) => a.what !== 'archived_thread_file'), 'no file was asked for');
});

test('closed thread: an oversize file, a foreign host, a deleted file, a rate limit and wrong bytes hand nothing out', async (t) => {
  const { pm, store, c } = await setup(t);
  let file: Fail | { refused: string } | undefined;
  const over: Parameters<typeof closedFfbox>[2] = { files: [ZIP], file: () => file };
  t.after(closedFfbox(c, [], over));
  const fetch = (leftMs = 0) => fetchThreadFiles(pm, store, { thread: THREAD }, undefined, { leftMs, sleep: async () => { file = undefined; } });
  file = { refused: "its address is not one of Discord's file hosts" };
  await assert.rejects(fetch(), /save\.zip: FFBox refused it \(its address is not one of Discord's file hosts\)/);
  file = { error: 'refused', reason: 'more bytes came than Discord listed' };
  await assert.rejects(fetch(), /could not hand it over \(refused: more bytes came than Discord listed\)/);
  file = { error: 'not_found', reason: 'Discord says this file is gone' };
  await assert.rejects(fetch(), /not_found: Discord says this file is gone/);
  file = { error: 'rate_limited', reason: 'rate limited by Discord, try again in 9 s' };
  await assert.rejects(fetch(), /rate_limited: rate limited by Discord, try again in 9 s/);
  assert.equal((await fetch(5000)).records.length, 1, 'waited out within the call when there is time');
  over.sha = 'e'.repeat(64);
  await assert.rejects(fetch(), /FFBox sent bytes with sha256 [0-9a-f]{12}…, its answer said eeeeeeeeeeee…; dropped/);
  delete over.sha;
  over.files = [{ ...ZIP, bytes: 5 }];
  await assert.rejects(fetch(), /Discord lists 5; dropped/);
  over.files = [{ ...ZIP, fetchable: false, why: 'it is over 128 MB' }];
  await assert.rejects(fetch(), /NOT AVAILABLE: it is over 128 MB/);
  over.files = [{ ...ZIP, attachment: '../x' }];
  await assert.rejects(fetch(), /no file of .* arrived/);
  over.files = [];
  assert.match((await fetch()).text, /has no files\. Nothing was fetched/);
});
