import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { normalizeSetting, setAppConfig } from './appConfig.ts';
import { DATA_GUARD_DEFAULTS, dataGuardSettings, DELETED_FILE, guardLine, runDataGuard, type DeletedChat } from './dataGuard.ts';
import { COPIED_FILE } from './h4Files.ts';
import { H4_REPORT } from './h4FinalFactoryCell.ts';
import { takeMediaLock } from './mediaLock.ts';
import { GUARD_STATE, MoveHolds } from './moveHold.ts';
import { PeerSplit } from './splitWorkers.ts';
import { SpendStore } from './spend.ts';
import { zeroTok } from '../shared/spend.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import type { Config } from './config.ts';
import { tmpDir } from './testTmp.ts';

/** The data guard's live settings, the pause of a project's move, its deletion record and the pictures it keeps (w11603). */

const DAY = 86_400_000;
/** A portal a person set to delete chats (w11647: none does by default). */
const DELETES = { ...DATA_GUARD_DEFAULTS, deleteChats: true };
const T0 = Date.parse('2026-12-26T18:00:00Z');
const PNG = Buffer.from('89504e47', 'hex');
const GB = 1024 ** 3;
const iso = (ms: number) => new Date(ms).toISOString();

/** What the hub tells a project's portal of the split, as it keeps it. */
const cellWord = (dir: string, word: unknown) => fs.writeFileSync(path.join(dir, 'h4-shared-workers.json'), JSON.stringify(word));

/** A portal's data folder with the real spend record: chats whose request closed 30 days ago, on a disk 84% used. */
function hub() {
  const dir = tmpDir('data-guard-');
  const transcripts = path.join(dir, 'transcripts');
  const uploads = path.join(dir, 'uploads');
  fs.mkdirSync(transcripts);
  const items: WorkItem[] = [];
  const known = new Map<string, SessionInfo>();
  const spend = new SpendStore(dir, { work: () => items, session: (id) => known.get(id), priorResults: () => 1, now: () => T0 });
  const store = { sessions: new Map<string, SessionInfo>(), work: new Map<string, WorkItem>() };
  const old = T0 - 30 * DAY;

  const request = (id: string, patch: Partial<WorkItem> = {}) => {
    const w = { id, title: id, brief: 'Do it.', status: 'done', keys: [], requesters: [], sessionIds: [], createdAt: iso(old - DAY), updatedAt: iso(old), log: [], ...patch } as unknown as WorkItem;
    items.push(w);
    store.work.set(id, w);
  };
  const session = (id: string, patch: Record<string, unknown> = {}) => {
    const s = { id, kind: 'worker', title: id, status: 'stopped', createdAt: iso(old), lastActivityAt: iso(old), ...patch } as unknown as SessionInfo;
    known.set(id, s);
    store.sessions.set(id, s);
  };
  const write = (id: string, events: object[]) => {
    const f = path.join(transcripts, `${id}.jsonl`);
    fs.writeFileSync(f, events.map((e, i) => JSON.stringify({ seq: i + 1, ...e }) + '\n').join(''));
    fs.utimesSync(f, old / 1000, old / 1000);
  };
  const spent = (id: string) => {
    spend.observe(id, { seq: 1, t: iso(old), kind: 'result', ok: true, text: 'done', costUsd: 1, turns: 1, durationMs: 1, usage: { cum: { m: { ...zeroTok(), usd: 1 } } } });
    spend.syncWork();
  };
  return {
    dir,
    transcripts,
    uploads,
    store,
    request,
    session,
    /** A finished worker's chat; `removed`: its session is gone from the portal. */
    chat(id: string, o: { pictures?: string[]; removed?: boolean } = {}) {
      session(id);
      request(`w-${id}`, { sessionIds: [id], links: { [id]: { at: iso(old - DAY), how: 'sent' } } });
      write(id, [{ kind: 'assistant', text: 'z'.repeat(2000) }]);
      spent(id);
      if (o.removed) store.sessions.delete(id);
      for (const p of o.pictures ?? []) {
        fs.mkdirSync(path.join(uploads, id), { recursive: true });
        fs.writeFileSync(path.join(uploads, id, `${p}.png`), PNG);
      }
    },
    orchestrator(id: string, events: object[]) {
      session(id, { kind: 'orchestrator', status: 'idle' });
      write(id, events);
    },
    has: (id: string) => fs.existsSync(path.join(transcripts, `${id}.jsonl`)) || fs.existsSync(path.join(transcripts, `${id}.jsonl.gz`)),
    pictures: (id: string) => (fs.existsSync(path.join(uploads, id)) ? fs.readdirSync(path.join(uploads, id)).sort() : []),
    pass: (o: { config?: typeof DATA_GUARD_DEFAULTS; move?: { until: number }; used?: number } = {}) =>
      runDataGuard({ dir: transcripts, spend, store, config: o.config ?? DELETES, move: o.move, now: T0, disk: () => ({ usedBytes: (o.used ?? 84) * GB, totalBytes: 100 * GB }) }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// item 1: the settings, live
// ---------------------------------------------------------------------------------------------------------------------

for (const cellMode of [undefined, { project: 'final-factory' }]) {
  test(`set_app_config changes the guard's next pass without a restart (${cellMode ? "a project's portal" : 'the main portal'})`, async () => {
    const w = hub();
    w.chat('old', { pictures: [randomUUID()] });
    w.chat('gone', { removed: true, pictures: [randomUUID()] });
    const file = path.join(w.dir, 'config.json');
    fs.writeFileSync(file, '{}');
    const cfg = { dataDir: w.dir, ...(cellMode ? { cellMode } : {}) } as unknown as Config;

    setAppConfig(file, cfg, 'dataGuard.deleteChats', false);
    for (let i = 0; i < 2; i++) {
      const run = await w.pass({ config: dataGuardSettings(cfg) });
      assert.deepEqual([run.pruned, run.pictures, run.held?.chats], [0, 0, 2], 'neither path deletes, at any pass');
    }
    assert.ok(w.has('old') && w.has('gone') && w.pictures('old').length === 1 && w.pictures('gone').length === 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).dataGuard.deleteChats, false, 'kept across a restart');

    setAppConfig(file, cfg, 'dataGuard.deleteChats', null);
    assert.equal((await w.pass({ config: dataGuardSettings(cfg), used: 97 })).pruned, 0, 'the default keeps every chat (w11647)');

    setAppConfig(file, cfg, 'dataGuard.deleteChats', true);
    setAppConfig(file, cfg, 'dataGuard.retainDays', 3650);
    assert.equal((await w.pass({ config: dataGuardSettings(cfg) })).pruned, 0, 'a longer retention covers both paths too');

    setAppConfig(file, cfg, 'dataGuard.retainDays', null);
    setAppConfig(file, cfg, 'dataGuard.pruneAtUsedPercent', 95);
    assert.equal((await w.pass({ config: dataGuardSettings(cfg) })).pruned, 1, 'only the removed session, which goes at any disk level');
    assert.ok(w.has('old') && !w.has('gone'));

    setAppConfig(file, cfg, 'dataGuard.pruneAtUsedPercent', null);
    assert.equal((await w.pass({ config: dataGuardSettings(cfg) })).pruned, 1, 'the defaults again');
    assert.ok(!w.has('old'));
  });
}

test('the guard settings: what set_app_config refuses, and a hand-written "false"', () => {
  const cfg = { dataGuard: { gzipAtUsedPercent: 60 } } as unknown as Config;
  assert.equal(normalizeSetting('dataGuard.deleteChats', 'false', cfg), false);
  assert.throws(() => normalizeSetting('dataGuard.deleteChats', 'off', cfg), /true .* or false/);
  assert.throws(() => normalizeSetting('dataGuard.retainDays', 0, cfg), /1 to 3650/);
  assert.throws(() => normalizeSetting('dataGuard.pruneAtUsedPercent', 55, cfg), /from 60 to 98/);
  assert.throws(() => normalizeSetting('dataGuard.movePauseDays', 61, cfg), /1 to 60/);
  assert.equal(normalizeSetting('dataGuard.movePauseDays', 0, cfg), 0);
  assert.equal(dataGuardSettings({ dataGuard: { deleteChats: 'false' as unknown as boolean } }).deleteChats, false);
  assert.deepEqual([dataGuardSettings({}).retainDays, dataGuardSettings({}).pruneAtUsedPercent, dataGuardSettings({}).deleteChats], [7, 75, false]);
  assert.equal(dataGuardSettings({ dataGuard: { deleteChats: 'true' as unknown as boolean } }).deleteChats, false, 'only a real true deletes');
});

test('w11647: with the defaults a chat older than any limit keeps every byte of its text, compressed or not, however full the disk', async () => {
  const w = hub();
  w.chat('ancient');
  w.chat('removed', { removed: true });
  const ages = 1500 * DAY;
  const text = (id: string) => {
    const f = path.join(w.transcripts, `${id}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : zlib.gunzipSync(fs.readFileSync(`${f}.gz`)).toString('utf8');
  };
  for (const id of ['ancient', 'removed']) fs.utimesSync(path.join(w.transcripts, `${id}.jsonl`), (T0 - ages) / 1000, (T0 - ages) / 1000);
  const before = ['ancient', 'removed'].map(text);
  for (const used of [50, 84, 99]) {
    const run = await w.pass({ config: dataGuardSettings(undefined), used });
    assert.equal(run.pruned, 0, `${used}%`);
  }
  assert.deepEqual(['ancient', 'removed'].map(text), before);
});

// ---------------------------------------------------------------------------------------------------------------------
// item 2: a move that is not finished
// ---------------------------------------------------------------------------------------------------------------------

test('a move pauses the first pass after a start in both portals, compresses, and ends by itself', async () => {
  const splitAt = T0 - DAY;
  const main = tmpDir('hold-hub-');
  fs.writeFileSync(path.join(main, H4_REPORT), '# split\n');
  fs.utimesSync(path.join(main, H4_REPORT), splitAt / 1000, splitAt / 1000);
  const cell = tmpDir('hold-cell-');
  cellWord(cell, { at: splitAt, ids: [] });
  for (const [who, dir] of [['main', main], ['cell', cell]] as const) {
    // As at a start: everything read from disk, no setting.
    const peer = who === 'cell' ? new PeerSplit(dir, () => {}) : undefined;
    const holds = new MoveHolds(dir, peer?.at);
    const move = holds.now(dataGuardSettings(undefined).movePauseDays, T0)!;
    assert.ok(Math.abs(move.until - (splitAt + 14 * DAY)) < 1000, who);
    const w = hub();
    // Restored from a backup: its request closed 30 days ago, one with its session and one without.
    w.chat('restored', { pictures: [randomUUID()] });
    w.chat('restoredGone', { removed: true, pictures: [randomUUID()] });
    const run = await w.pass({ move });
    assert.equal(run.pruned + run.pictures, 0, who);
    assert.equal(run.gzipped, 2, 'it still compresses');
    assert.ok(w.has('restored') && w.has('restoredGone') && w.pictures('restored').length && w.pictures('restoredGone').length);
    assert.match(guardLine(run), /^data guard: prune at 84% used; deleted 0 chat\(s\) and 0 picture\(s\) \(0 MB\); compressed 2 transcript\(s\) \(.*\); deleting is paused until 2027-01-08T18:00:00\.\d{3}Z because a project's move is not finished \(dataGuard\.movePauseDays\); without that 2 chat\(s\) \(.*\) would go now$/);
    assert.ok(!fs.existsSync(path.join(w.dir, DELETED_FILE)));
    // The owners are told once, also across a restart.
    assert.deepEqual([holds.tell(move), holds.tell(move), new MoveHolds(dir, peer?.at).tell(move)], [true, false, false]);
    // 0 ends it now; time ends it too.
    assert.equal(holds.now(0, T0), undefined);
    assert.equal(holds.now(14, splitAt + 14 * DAY + 1000), undefined);
    assert.equal((await w.pass({ move: holds.now(0, T0) })).pruned, 2);
  }
});

test('a move whose time is not known pauses too, and still ends', () => {
  const dir = tmpDir('hold-unknown-');
  const peer = () => new PeerSplit(dir, () => {}).at;
  assert.equal(new MoveHolds(dir, peer()).now(14, T0)!.until, T0 + 14 * DAY);
  assert.equal(new MoveHolds(dir, peer()).now(14, T0 + 5 * DAY)!.until, T0 + 14 * DAY, 'counted from the first sight, across restarts');
  assert.equal(new MoveHolds(dir, peer()).now(14, T0 + 15 * DAY), undefined);
  // The hub says it was never split: no pause, and the first sight is forgotten.
  cellWord(dir, null);
  assert.equal(new MoveHolds(dir, peer()).now(14, T0), undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, GUARD_STATE), 'utf8')), {});
});

test('no move, no pause; files copied later start it again; a split under way counts, a dry run does not', () => {
  const dir = tmpDir('hold-steps-');
  const now = () => new MoveHolds(dir).now(14, Date.now() + 1000);
  assert.equal(now(), undefined);
  const result = path.join(dir, 'migrate-h4.result.json');
  for (const [r, open] of [[{ action: 'dry-run', state: 'running' }, false], [{ action: 'apply', state: 'failed', ok: false }, false], [{ action: 'apply', state: 'running', ok: false }, true]] as const) {
    fs.writeFileSync(result, JSON.stringify(r));
    assert.equal(!!now(), open, JSON.stringify(r));
  }
  fs.rmSync(result);
  fs.writeFileSync(path.join(dir, COPIED_FILE), '{"runs":[]}');
  assert.ok(now());
});

test('a nearly full disk is still told while nothing is deleted', async () => {
  const w = hub();
  w.chat('old');
  const run = await w.pass({ move: { until: T0 + DAY }, used: 93 });
  assert.equal(run.level, 'alert');
  assert.match(run.alert!, /93% used .* deletes nothing: deleting is paused until 2026-12-27/);
  assert.ok(w.has('old'));
});

// ---------------------------------------------------------------------------------------------------------------------
// item 3: what was deleted
// ---------------------------------------------------------------------------------------------------------------------

test('a pass counts chats and pictures, and records each with its ids', async () => {
  const w = hub();
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  w.chat('old', { pictures: [a, b] });
  w.chat('gone', { removed: true, pictures: [c] });
  w.chat('plain');
  const run = await w.pass();
  assert.deepEqual([run.pruned, run.pictures, run.pictureBytes, run.error], [3, 3, 3 * PNG.length, undefined]);
  assert.match(guardLine(run), /^data guard: prune at 84% used; deleted 3 chat\(s\) and 3 picture\(s\) \(0\.0 MB\); compressed \d transcript\(s\) \([^;]*\)$/);
  const lines = fs.readFileSync(path.join(w.dir, DELETED_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as DeletedChat);
  assert.deepEqual(lines.map((l) => l.id).sort(), ['gone', 'old', 'plain']);
  const old = lines.find((l) => l.id === 'old')!;
  assert.deepEqual([old.pictures.sort(), old.pictureBytes, old.at], [[`${a}.png`, `${b}.png`].sort(), 2 * PNG.length, run.at]);
  assert.ok(old.bytes > 0);
  assert.ok(!fs.existsSync(path.join(w.uploads, 'old')));
});

// ---------------------------------------------------------------------------------------------------------------------
// item 4: pictures something still names
// ---------------------------------------------------------------------------------------------------------------------

test('beside another that deletes these files a pass deletes nothing; the next one does (w11651)', async () => {
  const w = hub();
  w.chat('old', { pictures: [randomUUID()] });
  const release = takeMediaLock(w.dir, 'free-originals')!;
  const run = await w.pass();
  assert.deepEqual([run.pruned, run.pictures, run.held?.chats], [0, 0, 1]);
  assert.match(run.held!.why, /free-originals .* is deleting files/);
  assert.ok(w.has('old') && w.pictures('old').length === 1);
  release();
  assert.equal((await w.pass()).pruned, 1);
  assert.ok(!w.has('old') && !fs.existsSync(path.join(w.dir, 'media-deletion.lock')));
});

test('a picture named by an open request, a waiting card or an orchestrator chat stays when its chat goes', async () => {
  const w = hub();
  const [byRequest, byCard, byChat, byZipped, free] = Array.from({ length: 5 }, () => randomUUID());
  w.chat('old', { pictures: [byRequest, byCard, byChat, byZipped, free] });
  w.request('wOpen', { status: 'active', brief: `As shown:\n${byRequest}` });
  w.session('asker', { status: 'idle', waitingOn: { what: `Is this right? /api/uploads/old/${byCard}` } });
  // Its id straight after an escaped line end, and past the first megabyte.
  w.orchestrator('orch', [{ kind: 'assistant', text: 'x'.repeat(1_200_000) }, { kind: 'assistant', text: `Look:\n${byChat}.png` }]);
  w.orchestrator('zipped', [{ kind: 'assistant', text: `![shot](/api/uploads/old/${byZipped})` }]);
  const z = path.join(w.transcripts, 'zipped.jsonl');
  fs.writeFileSync(`${z}.gz`, zlib.gzipSync(fs.readFileSync(z)));
  fs.rmSync(z);
  const run = await w.pass();
  assert.deepEqual([run.pruned, run.pictures, run.picturesKept, run.error], [1, 1, 4, undefined]);
  assert.deepEqual(w.pictures('old'), [byRequest, byCard, byChat, byZipped].map((p) => `${p}.png`).sort());
  assert.match(guardLine(run), /kept 4 picture\(s\) of theirs/);
  assert.ok(w.has('orch') && w.has('zipped'));
});

test('an orchestrator chat that cannot be read keeps the old chats with pictures, not the others', async () => {
  const w = hub();
  w.chat('old', { pictures: [randomUUID()] });
  w.chat('plain');
  w.orchestrator('orch', []);
  fs.rmSync(path.join(w.transcripts, 'orch.jsonl'));
  fs.writeFileSync(path.join(w.transcripts, 'orch.jsonl.gz'), 'not gzip');
  const run = await w.pass();
  assert.match(run.error!, /orch could not be read/);
  assert.ok(w.has('old') && w.pictures('old').length === 1 && !w.has('plain'));
});

test('the chat of a worker whose card waits stays, also when its request closed', async () => {
  const w = hub();
  w.chat('old');
  w.store.sessions.get('old')!.waitingOn = { what: 'Approve?' } as never;
  assert.equal((await w.pass()).pruned, 0);
  assert.ok(w.has('old'));
});
