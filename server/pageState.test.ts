import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppState, SessionInfo, WorkItem } from '../shared/types.ts';
import { dropKeptParts, partsHave } from '../shared/pageParts.ts';
import { mergeSessions, sessionsHave } from '../shared/pageSessions.ts';
import { keepsOnPage, PAGE_OMITTED_SESSION_FIELDS, PAGE_OMITTED_WORK_FIELDS, PAGE_RESULT_KEEP_MS, PAGE_SANDBOX_RECENT, PAGE_SESSION_KEEP_MS, pageNamedSessions, pageSession, pageSessions, PageSessionsCache, pageWork, SessionRevs, sessionsPart, stateSizes } from './pageState.ts';
import { PageSockets } from './pageSockets.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-11-25T12:00:00Z');

function session(id: string, idleMs: number, extra: Partial<SessionInfo> = {}): SessionInfo {
  const at = new Date(NOW - idleMs).toISOString();
  return { id, kind: 'worker', title: id, status: 'stopped', permissionMode: 'bypassPermissions', createdAt: at, lastActivityAt: at, turns: 1, costUsd: 0, pendingPermissions: [], ...extra } as SessionInfo;
}

test('w5861: the page gets no field it never reads, and keeps those it does', () => {
  const s = session('a', 0, { sdkSessionId: 'x', ranOn: 'beast', savedWork: { sha: 'abc', files: 1, pushed: true, branch: 'b', at: 'now' }, wakeAt: 'soon' });
  const [p] = pageSessions([s], new Set(), NOW).sessions;
  for (const k of PAGE_OMITTED_SESSION_FIELDS) assert.equal(k in p, false, k);
  assert.equal(p.wakeAt, 'soon');
  assert.equal(p.title, 'a');
  // The server's own copy is untouched.
  assert.equal(s.sdkSessionId, 'x');
});

test('w5861: a last report goes only where a shown request or recent work may need it', () => {
  const old = PAGE_RESULT_KEEP_MS + 60_000;
  const sessions = [session('named', old, { lastResult: 'still open: x' }), session('recent', 1000, { lastResult: 'r' }), session('old', old, { lastResult: 'big report', lastResultAt: 'then' })];
  const out = sessions.map((x) => pageSession(x, pageNamedSessions({ work: [{ sessionIds: ['named'] }] }), NOW));
  assert.equal(out[0].lastResult, 'still open: x');
  assert.equal(out[1].lastResult, 'r');
  assert.equal(out[2].lastResult, undefined);
  // When it reported stays: the worker cards sort by it (shared/workerCards.ts).
  assert.equal(out[2].lastResultAt, 'then');
});

/** web/src and every module of ours it imports, transitively (shared/*), except the type declarations. */
function pageSources(): string[] {
  const seen = new Set<string>();
  const queue: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) queue.push(f);
    }
  };
  walk(path.join(ROOT, 'web/src'));
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
      const p = path.resolve(path.dirname(f), m[1]);
      const hit = [p, `${p}.ts`, `${p}.tsx`, path.join(p, 'index.ts')].find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
      if (hit) queue.push(hit);
    }
  }
  return [...seen].filter((f) => !f.endsWith(path.join('shared', 'types.ts')));
}

test('w5861: no code the page runs reads a session field the page state leaves out', () => {
  const files = pageSources();
  assert.ok(files.some((f) => f.includes(`${path.sep}shared${path.sep}`)), 'the walk reaches shared/');
  const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const read = PAGE_OMITTED_SESSION_FIELDS.filter((k) => new RegExp(`\\b${k}\\b`).test(text));
  assert.deepEqual(read, [], `page code reads ${read.join(', ')}: take it off PAGE_OMITTED_SESSION_FIELDS (server/pageState.ts)`);
  // And lastResult, which it does read (shared/workState.ts), is never on that list.
  assert.equal((PAGE_OMITTED_SESSION_FIELDS as readonly string[]).includes('lastResult'), false);
});

test('w10772: no code the page runs reads a request field the page is not sent', () => {
  // Words in comments, and in the dictation word list of shared/voice.ts, are no reads.
  const text = pageSources()
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '')
    .replace('subagent, handoff, Tailscale', '');
  const read = PAGE_OMITTED_WORK_FIELDS.filter((k) => new RegExp(`\\b${k}\\b`).test(text));
  assert.deepEqual(read, [], `page code reads ${read.join(', ')}: take it off PAGE_OMITTED_WORK_FIELDS (server/pageState.ts)`);
  // The stripping above leaves the reads there are.
  for (const k of ['brief', 'log', 'needsYou', 'handedUp']) assert.match(text, new RegExp(`\\.${k}\\b`), k);
});

test('w10772: a request goes to the page without those fields, and hashes the same from the state and from a live event', () => {
  const full = { id: 'w1', title: 't', updatedAt: '2026-11-25T12:00:00Z', humanAsked: true, brief: 'b', log: [{ at: 'x', text: 'l' }], findings: [{ text: 'long report' }], resumesTaken: ['x'] } as unknown as WorkItem;
  const p = pageWork(full);
  for (const k of PAGE_OMITTED_WORK_FIELDS) assert.equal(k in p, false, k);
  assert.deepEqual(p, { id: 'w1', title: 't', updatedAt: '2026-11-25T12:00:00Z', brief: 'b', log: [{ at: 'x', text: 'l' }] });
  // The ledger's own copy is untouched.
  assert.equal(full.findings?.length, 1);
  // A page holding the live event's copy reconnects: the server, hashing the state's copy, sends it nothing again.
  const held = { work: [JSON.parse(JSON.stringify(pageWork(full)))] } as unknown as AppState;
  const again = dropKeptParts({ work: [pageWork(full)] } as unknown as AppState, partsHave(held) ?? null);
  assert.deepEqual(again.work ?? [], []);
});

test('w5861: stateSizes names the biggest parts and session fields', () => {
  const line = stateSizes({ sessions: [{ id: 'a', lastResult: 'x'.repeat(5000) }], me: { n: 1 } });
  assert.match(line, /^sessions 5KB, me 0KB; 1 sessions, by field: lastResult 5KB, id 0KB$/);
});

test('w10772: the size line says which fields of the requests the bytes are in', () => {
  const line = stateSizes({ sessions: [], work: [{ id: 'w1', brief: 'x'.repeat(3000), log: ['y'.repeat(9000)] }, { id: 'w2', log: ['z'.repeat(9000)] }] });
  assert.match(line, /; 2 requests, by field: log 18KB, brief 3KB, id 0KB$/);
});

test('w5907: the page gets on open the sessions it shows, and leaves the old finished ones on the server', () => {
  const old = PAGE_SESSION_KEEP_MS + 60_000;
  const named = new Set(['named']);
  const keep = (s: SessionInfo) => keepsOnPage(s, named, NOW);
  assert.equal(keep(session('recent', 1000)), true);
  assert.equal(keep(session('named', old)), true, 'a shown request names it');
  assert.equal(keep(session('chat', old, { kind: 'orchestrator' })), true, 'the sidebar lists every chat');
  assert.equal(keep(session('live', old, { status: 'idle' })), true);
  assert.equal(keep(session('failed', old, { status: 'error' })), false);
  assert.equal(keep(session('asks', old, { pendingPermissions: [{ requestId: 'r' }] as never })), true);
  assert.equal(keep(session('wakes', old, { wakeAt: new Date(NOW + 60_000).toISOString() })), true);
  assert.equal(keep(session('holds', old, { heldSince: 'then' })), true, 'it still holds its sandbox (Fleet counts it)');
  assert.equal(keep(session('released', old, { heldSince: 'then', placeReleased: { why: 'x' } as never })), false);
  assert.equal(keep(session('old', old)), false);
  const { sessions, older } = pageSessions([session('recent', 1000), session('old', old), session('older', old * 2)], named, NOW);
  assert.deepEqual(sessions.map((s) => s.id), ['recent']);
  assert.equal(older, 2);
});

test("w5907: what the state names is kept: shown requests, the home chats, standing agents, live views, a sandbox's newest", () => {
  const sb = Array.from({ length: 40 }, (_, i) => `sb${i}`);
  const named = pageNamedSessions({
    work: [{ sessionIds: ['w1', 'w2'] }],
    ids: ['mine', undefined],
    standing: [{ sessionId: 'st' }],
    machines: [{ sandboxes: [{ sessionIds: sb } as never, { sessionIds: [] } as never] }, { sandboxes: undefined }],
    live: [{ sessionId: 'lv' }],
  });
  assert.deepEqual([...named].sort(), ['lv', 'mine', 'st', 'w1', 'w2', ...sb.slice(-PAGE_SANDBOX_RECENT)].sort());
  assert.equal(named.has('sb0'), false, "not a sandbox's whole history");
});

test('w5907: a session rev token is only taken from this run of the server and never ahead of it', () => {
  const r = new SessionRevs('boot1');
  assert.equal(r.token, 'boot1.0');
  r.note({ type: 'session', session: { id: 'a' } });
  r.note({ type: 'session', session: { id: 'b' } });
  assert.equal(r.token, 'boot1.2');
  assert.equal(r.since('boot1.1'), 1);
  assert.equal(r.since('boot1.2'), 2);
  assert.equal(r.since('boot1.3'), undefined, 'ahead');
  assert.equal(r.since('boot0.1'), undefined, 'another run');
  assert.equal(r.since('x'), undefined);
  assert.equal(r.since(null), undefined);
  assert.equal(r.changedSince('a', 0), true);
  assert.equal(r.changedSince('a', 1), false);
  assert.equal(r.changedSince('b', 1), true);
  assert.equal(r.changedSince('never', 0), false, 'unchanged since the server started');
  r.note({ type: 'session_removed', id: 'a' });
  assert.equal(r.token, 'boot1.3');
  r.note({ type: 'work' });
  assert.equal(r.token, 'boot1.3', 'other events do not count');
});

test('w5907: a reconnect gets only the changed sessions, and its merge equals the whole list', () => {
  const revs = new SessionRevs('b');
  const server = new Map<string, SessionInfo>();
  const put = (s: SessionInfo) => {
    server.set(s.id, s);
    revs.note({ type: 'session', session: s });
  };
  const named = new Set<string>();
  const part = (have?: string) => sessionsPart(pageSessions(server.values(), named, NOW).sessions, revs, revs.since(have));
  for (let i = 0; i < 50; i++) put(session(`s${i}`, 1000));
  put(session('gone', 1000));
  put(session('fetched-old', PAGE_SESSION_KEEP_MS * 2));
  // The page opens: the whole list, then fetches one older session for a view.
  const first = part();
  assert.equal(first.sessionsDelta, undefined);
  assert.equal(first.sessions.length, 51);
  const extra = new Set(['fetched-old']);
  let page = [...first.sessions, pageSession(server.get('fetched-old')!, extra, NOW)];
  // While it is away: one changes, one goes, one comes, one falls out of the window.
  put(session('s3', 10, { title: 'renamed' }));
  server.delete('gone');
  revs.note({ type: 'session_removed', id: 'gone' });
  put(session('new', 10));
  server.set('s4', session('s4', PAGE_SESSION_KEEP_MS * 2));
  const delta = part(first.sessionsRev);
  assert.deepEqual(delta.sessions.map((s) => s.id).sort(), ['new', 's3']);
  assert.equal(delta.sessionsDelta?.ids.length, 50);
  const merged = mergeSessions(page, delta, extra);
  assert.deepEqual(merged.missing, []);
  const whole = part();
  const byId = (l: SessionInfo[]) => Object.fromEntries(l.map((s) => [s.id, s]));
  assert.deepEqual(byId(merged.sessions), { ...byId(whole.sessions), 'fetched-old': page.at(-1) }, 'the delta lands where the whole list would, and the fetched one stays');
  assert.ok(JSON.stringify(delta).length * 5 < JSON.stringify(whole).length, 'and is much smaller');
  // A session the delta lists that the page has no copy of: the page fetches it.
  page = merged.sessions.filter((s) => s.id !== 's7');
  const again = mergeSessions(page, part(whole.sessionsRev), extra);
  assert.deepEqual(again.missing, ['s7']);
});

test("w5907: a whole list replaces the page's, keeping the older sessions views fetched", () => {
  const had = [session('a', 0), session('x', 0)];
  const out = mergeSessions(had, { sessions: [session('b', 0)] }, new Set(['x']));
  assert.deepEqual(out.sessions.map((s) => s.id), ['b', 'x']);
  assert.deepEqual(mergeSessions(undefined, { sessions: [session('b', 0)] }, new Set()).sessions.map((s) => s.id), ['b']);
});

test('w5907, w6456: a page sends its rev after any gap', () => {
  assert.equal(sessionsHave({ sessionsRev: 'b.4' }, 3000), 'b.4');
  assert.equal(sessionsHave({ sessionsRev: 'b.4' }, 4300_000), 'b.4', "ben's tabs after 72 min");
  assert.equal(sessionsHave({ sessionsRev: 'b.4' }, -1), undefined);
  assert.equal(sessionsHave({}, 10), undefined, 'a server from before w5907');
  assert.equal(sessionsHave(undefined, 10), undefined);
});

test('w5907: the open line says how many sessions the state carried, and when only the changed ones', () => {
  const lines: string[] = [];
  const p = new PageSockets<object>((l) => lines.push(l), () => 0);
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {}, url: '/ws?why=closed&gap=2000&have=b.4' } as never;
  p.opened({}, 'ben', req, { ms: 5, bytes: 4096, sessions: 7, delta: true });
  p.opened({}, 'ben', req, { ms: 5, bytes: 4096, sessions: 900 });
  assert.equal(lines[0], 'page socket open: ben from 127.0.0.1 via local, why=closed gap=2s, state 5ms 4KB 7 sessions changed (1 open)');
  assert.equal(lines[1], 'page socket open: ben from 127.0.0.1 via local, why=closed gap=2s, state 5ms 4KB 900 sessions (2 open)');
});

test('w6382: a page that reconnects after a restart gets only the sessions changed across it, and lands where a fresh load does', async () => {
  const store = new Map<string, SessionInfo>();
  let revs = new SessionRevs('runa');
  const put = (s: SessionInfo) => {
    store.set(s.id, s);
    revs.note({ type: 'session', session: s });
  };
  const named = new Set<string>();
  const part = (have?: string) => sessionsPart(pageSessions(store.values(), named, NOW).sessions, revs, revs.since(have));
  for (let i = 0; i < 40; i++) put(session(`s${i}`, 1000));
  const first = part();
  let page = first.sessions;
  // The run changes two more after the page's state, saves, and changes a third the file never gets (a crash between).
  put(session('s1', 10, { title: 'changed before the save' }));
  put(session('late', 10));
  const file = JSON.parse(JSON.stringify(revs.saved(store)));
  const pageToken = revs.token;
  page = mergeSessions(page, part(first.sessionsRev), new Set()).sessions;
  put(session('s2', 10, { title: 'changed after the save' }));
  page = mergeSessions(page, part(pageToken), new Set()).sessions;
  const afterSave = revs.token;
  // While the server is down, its state.json carries one more change no event told the revs about, and one session went.
  store.set('s3', session('s3', 10, { title: 'edited outside the events' }));
  store.delete('s4');
  // The next run.
  revs = new SessionRevs('runb', { ready: false });
  assert.equal(revs.since(pageToken), undefined, 'no token before the load is done');
  const loaded = await revs.load(file, store);
  assert.deepEqual(loaded, { kept: 38, changed: 2 }, 's2 and s3 count as changed by their content key');
  assert.equal(revs.since(afterSave), undefined, 'a token past the saved rev saw changes the file never got');
  assert.equal(revs.since('runz.1'), undefined, 'an unknown run');
  const delta = part(pageToken);
  assert.ok(delta.sessionsDelta, 'a delta, not the whole list');
  assert.deepEqual(delta.sessions.map((s) => s.id).sort(), ['s2', 's3']);
  const merged = mergeSessions(page, delta, new Set());
  assert.deepEqual(merged.missing, []);
  const byId = (l: SessionInfo[]) => Object.fromEntries(l.map((s) => [s.id, s]));
  assert.deepEqual(byId(merged.sessions), byId(part().sessions), 'what a fresh load shows');
  // A change in the new run, then a third run: the second run's tokens and the first's still work.
  put(session('s5', 5, { title: 'run b' }));
  const tokenB = revs.token;
  const file2 = JSON.parse(JSON.stringify(revs.saved(store)));
  revs = new SessionRevs('runc', { ready: false });
  await revs.load(file2, store);
  assert.deepEqual(part(tokenB).sessions.map((s) => s.id), []);
  assert.deepEqual(part(pageToken).sessions.map((s) => s.id).sort(), ['s2', 's3', 's5']);
});

test('w6382: saved revs that are missing or not ours send every session, and a session changed during the load keeps its new rev', async () => {
  const store = new Map([['a', session('a', 0)], ['b', session('b', 0)]]);
  for (const bad of [undefined, null, 'x', { v: 2 }, { v: 1, epoch: 'Bad!', rev: 1, past: [], sessions: {} }]) {
    const r = new SessionRevs('n', { ready: false });
    assert.deepEqual(await r.load(bad, store), { kept: 0, changed: 0 });
    assert.equal(r.isReady, true);
    assert.equal(r.since('old.1'), undefined);
  }
  const old = new SessionRevs('old');
  old.note({ type: 'session', session: { id: 'a' } });
  old.note({ type: 'session', session: { id: 'b' } });
  const file = old.saved(store);
  const r = new SessionRevs('new', { ready: false });
  // The file is read at once; the content keys are checked after the first yield.
  const loading = r.load(file, store, 0);
  assert.equal(r.isReady, true, 'tokens are taken before every content key is checked');
  // b changes before its check: the change stands.
  r.note({ type: 'session', session: { id: 'b' } });
  await loading;
  assert.equal(r.changedSince('a', 2), false);
  assert.equal(r.changedSince('b', 2), true);
  assert.equal(r.since('old.2'), 2);
  assert.equal(r.since('new.3'), 3, "this run's rev goes on from the file's");
  assert.equal(r.since('old.3'), undefined);
});

test('w6382: a page that reconnects while the restart still checks content keys gets the delta, not every session', async () => {
  const store = new Map<string, SessionInfo>();
  const old = new SessionRevs('olda');
  for (let i = 0; i < 30; i++) {
    const s = session(`s${i}`, 1000);
    store.set(s.id, s);
    old.note({ type: 'session', session: s });
  }
  const pageToken = old.token;
  const file = JSON.parse(JSON.stringify(old.saved(store)));
  store.set('s7', session('s7', 10, { title: 'edited while the server was down' }));
  const revs = new SessionRevs('newa', { ready: false });
  // A clock that never moves past the slice: the background check would yield before every session.
  let t = 0;
  const loading = revs.load(file, store, 1, () => (t += 5));
  const named = new Set<string>();
  const kept = pageSessions(store.values(), named, NOW).sessions;
  const delta = sessionsPart(kept, revs, revs.since(pageToken));
  assert.ok(delta.sessionsDelta, 'a delta before the load is done');
  assert.deepEqual(delta.sessions.map((s) => s.id), ['s7'], 'only the session whose content key differs');
  assert.deepEqual(await loading, { kept: 29, changed: 1 }, 'checked once each, on use or in the background');
  assert.deepEqual(sessionsPart(kept, revs, revs.since(pageToken)).sessions.map((s) => s.id), ['s7']);
});

test('w6382: the page sessions cache gives what pageSessions gives, and follows each change', () => {
  const store = new Map<string, SessionInfo>();
  const cache = new PageSessionsCache();
  const put = (s: SessionInfo) => {
    store.set(s.id, s);
    cache.note({ type: 'session', session: s });
  };
  put(session('old', 10 * 86_400_000, { status: 'stopped' }));
  put(session('recent', 1000, { status: 'stopped', lastResult: 'done' } as Partial<SessionInfo>));
  put(session('live', 10 * 86_400_000, { status: 'running' }));
  const same = (named: Set<string>, now = NOW) => assert.deepEqual(pageSessions(store.values(), named, now, cache), pageSessions(store.values(), named, now));
  same(new Set());
  same(new Set());
  same(new Set(['old']), NOW);
  // In place, as the server changes a session, then put: the cache follows.
  const old = store.get('old')!;
  old.status = 'running';
  put(old);
  same(new Set());
  // Its report drops once it is old, with no change to the session.
  same(new Set(), NOW + 4 * 86_400_000);
  cache.note({ type: 'session_removed', id: 'live' });
  store.delete('live');
  same(new Set(), NOW + 4 * 86_400_000);
});

test('w6382: the cache says how many sessions a page connect looked at again', () => {
  const store = new Map<string, SessionInfo>();
  const cache = new PageSessionsCache();
  for (let i = 0; i < 20; i++) store.set(`s${i}`, session(`s${i}`, 10 * 86_400_000));
  store.set('live', session('live', 0, { status: 'running' }));
  pageSessions(store.values(), new Set(), NOW, cache);
  assert.equal(cache.checked, 21);
  // Unchanged, only the one on the page is looked at again; a changed one is looked at once more.
  pageSessions(store.values(), new Set(), NOW, cache);
  assert.equal(cache.checked, 1);
  cache.note({ type: 'session', session: store.get('s3')! });
  pageSessions(store.values(), new Set(), NOW, cache);
  assert.equal(cache.checked, 2);
});

test('w6456: a page away for days gets only what changed, and lands where a fresh load does, a restart between included', async () => {
  const store = new Map<string, SessionInfo>();
  let revs = new SessionRevs('runa');
  let cache = new PageSessionsCache();
  const hook = () => (cache.onCopy = (id, withResult) => void revs.pageCopy(id, withResult));
  hook();
  const put = (s: SessionInfo) => {
    store.set(s.id, s);
    revs.note({ type: 'session', session: s });
    cache.note({ type: 'session', session: s });
  };
  const named = new Set<string>();
  const part = (now: number, have?: string) => sessionsPart(pageSessions(store.values(), named, now, cache).sessions, revs, revs.since(have));
  const day = 86_400_000;
  for (let i = 0; i < 30; i++) put(session(`s${i}`, 1000, { lastResult: `report ${i}` }));
  // Kept on the page whatever their age (not stopped): one whose report goes at 3 days idle, one past it that a request
  // will name (its report then comes back), with no change to either session.
  put(session('aging', PAGE_RESULT_KEEP_MS - day / 2, { status: 'idle', lastResult: 'goes' }));
  put(session('named-later', PAGE_RESULT_KEEP_MS + day, { status: 'idle', lastResult: 'comes back' }));
  const first = part(NOW);
  assert.equal(first.sessions.find((s) => s.id === 'aging')?.lastResult, 'goes');
  assert.equal(first.sessions.find((s) => s.id === 'named-later')?.lastResult, undefined);
  let page = first.sessions;
  const token = first.sessionsRev;
  // An hour on: two change, one goes, one is new.
  put(session('s1', 0, { title: 'changed', lastResult: 'r' }));
  put(session('s2', 0, { title: 'changed too', lastResult: 'r' }));
  store.delete('s3');
  revs.note({ type: 'session_removed', id: 's3' });
  cache.note({ type: 'session_removed', id: 's3' });
  put(session('new', 0));
  const later = NOW + 3600_000;
  const byId = (l: SessionInfo[]) => Object.fromEntries(l.map((s) => [s.id, s]));
  const hour = part(later, token);
  assert.ok(hour.sessionsDelta);
  assert.deepEqual(hour.sessions.map((s) => s.id).sort(), ['new', 's1', 's2']);
  const merged = mergeSessions(page, hour, new Set());
  assert.deepEqual(byId(merged.sessions), byId(part(later).sessions), 'an hour away: what a fresh load shows');
  // The server restarts; while it is down a day passes: 'aging' loses its report, and a request names 'named-later'.
  const file = JSON.parse(JSON.stringify(revs.saved(store)));
  revs = new SessionRevs('runb', { ready: false });
  cache = new PageSessionsCache();
  hook();
  named.add('named-later');
  const dayOn = NOW + day;
  part(dayOn);
  await revs.load(file, store);
  const away = part(dayOn, token);
  assert.ok(away.sessionsDelta, 'a token of the run before still works');
  assert.deepEqual(away.sessions.map((s) => s.id).sort(), ['aging', 'named-later', 'new', 's1', 's2']);
  const back = mergeSessions(page, away, new Set());
  assert.deepEqual(back.missing, []);
  assert.deepEqual(byId(back.sessions), byId(part(dayOn).sessions), 'a day away, a restart between: what a fresh load shows');
  assert.equal(byId(back.sessions)['named-later'].lastResult, 'comes back');
  assert.equal('lastResult' in byId(back.sessions).aging, false);
  // A page that took the day's state gets nothing again for those two.
  assert.deepEqual(part(dayOn, away.sessionsRev).sessions.map((s) => s.id), []);
});
