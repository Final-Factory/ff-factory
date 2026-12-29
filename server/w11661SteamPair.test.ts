// w11661: the nightly Steam lobby test FF Factory runs itself: the rules, one night at a time over a stand-in, then the real
// Agents and ledger over two fake computers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { tmpDir } from './testTmp.ts';
import { AttachmentStore } from './attachments.ts';
import { twoComputers, until } from './orchestratorsTestKit.ts';
import { IntakeManager } from './intake.ts';
import { parseNightlyReport } from './nightlyRules.ts';
import {
  compareChecksums,
  parseChecksums,
  STEAM_PAIR_HEARTBEATS,
  STEAM_PAIR_OUTCOMES,
  STEAM_PAIR_PASSWORD_ENV,
  steamPairBrief,
  steamPairLine,
  SteamPairs,
  steamPairVerdict,
  type SteamPairHost,
  type SteamPairMode,
  type SteamPairRoom,
} from './steamPair.ts';
import type { Machine, NightlyNight, PairPlayer, SessionInfo } from '../shared/types.ts';

const SHA = 'ab12'.repeat(10);
const PLAYER: PairPlayer = { id: 'att_player1', key: `${SHA}-win`, os: 'win', size: 10 };
const MIN = 60_000;
const START = Date.parse('2026-12-29T10:00:00Z');
const sums = (n = STEAM_PAIR_HEARTBEATS, change?: number) => Array.from({ length: n }, (_, i) => `0 ${i + 1} ${i + 1 === change ? 'deadbeef' : (i + 0x10000000).toString(16)}`).join('\n') + '\n';

const night = (date = '2026-12-29', x: Partial<NightlyNight> = {}) => ({ date, status: 'clean', sha: SHA, workId: 'w1', ...x }) as unknown as NightlyNight;

function kit(mode: SteamPairMode = 'on') {
  const clock = { now: START };
  const nights: NightlyNight[] = [night()];
  const st = {
    mode,
    room: { refs: ['lothdesktop/a', 'beast/b'] } as SteamPairRoom,
    down: undefined as string | undefined,
    startFails: undefined as string | undefined,
    briefs: [] as string[],
    sent: [] as [string, string][],
    stopped: [] as string[],
    gone: new Set<string>(),
    closed: undefined as { outcome: string; ran: boolean } | undefined,
    files: { 'host:att_h': sums(), 'client:att_c': sums() } as Record<string, string>,
    notes: [] as string[],
    told: [] as string[],
    failed: [] as string[],
    secrets: [] as string[],
    filed: 0,
  };
  const host: SteamPairHost = {
    steamDown: () => st.down,
    room: () => st.room,
    player: (id) => {
      if (id !== PLAYER.id) throw new Error('no such player');
      return PLAYER;
    },
    file: () => `w${100 + ++st.filed}`,
    start: async (_w, _r, briefs) => {
      st.briefs = briefs;
      if (st.startFails) throw new Error(st.startFails);
      return ['host', 'client'];
    },
    send: (s, text) => void st.sent.push([s, text]),
    stop: (s) => void st.stopped.push(s),
    gone: (s) => st.gone.has(s),
    open: () => !st.closed,
    close: (_w, outcome, ran) => void (st.closed = { outcome, ran }),
    owns: (s, id) => `${s}:${id}` in st.files,
    published: (s, id) => st.files[`${s}:${id}`],
  };
  const make = () =>
    new SteamPairs({
      now: () => clock.now,
      mode: () => st.mode,
      nights: () => nights,
      changed: () => {},
      host: () => host,
      note: (_n, text) => void st.notes.push(text),
      tell: (text) => void st.told.push(text),
      failed: (_n, p) => void st.failed.push(steamPairLine(p)),
      secret: (v) => void st.secrets.push(v),
    });
  const k = { clock, nights, st, pairs: make(), restart: () => void (k.pairs = make()), p: () => nights[0].steamPair!, line: () => steamPairLine(nights[0].steamPair!) };
  return k;
}
const settle = () => new Promise((r) => setImmediate(r));

async function preparing(mode: SteamPairMode = 'on') {
  const k = kit(mode);
  k.pairs.onReport(k.nights[0], PLAYER.id);
  k.pairs.check();
  await settle();
  assert.equal(k.p().state, 'preparing');
  return k;
}
async function running() {
  const k = await preparing();
  k.pairs.report('host', { state: 'ready' });
  assert.deepEqual(k.st.sent, [], 'no go until both are ready');
  k.pairs.report('client', { state: 'ready' });
  assert.equal(k.p().state, 'running');
  return k;
}
const clean = (id: string) => ({ state: 'result', outcome: 'clean', checksums: id });

test('w11661: both sides ready, one go to each, both clean and equal: the night passes', async () => {
  const k = await running();
  assert.deepEqual(k.st.sent.map((x) => x[0]), ['host', 'client']);
  k.pairs.report('host', clean('att_h'));
  assert.equal(k.p().state, 'running');
  k.pairs.report('client', clean('att_c'));
  assert.equal(k.line(), 'Passed: 960 heartbeats compared, all the same');
  assert.deepEqual(k.st.closed, { outcome: k.line(), ran: true });
  assert.deepEqual([k.st.stopped, k.st.failed, k.st.told], [[], [], []]);
  assert.throws(() => k.pairs.report('host', clean('att_h')), /the test is over/);
});

test('w11661: a difference, a desync and a client that cannot join are the game\'s failure, and are filed', async () => {
  const diff = await running();
  diff.st.files['client:att_c'] = sums(STEAM_PAIR_HEARTBEATS, 412);
  diff.pairs.report('host', clean('att_h'));
  diff.pairs.report('client', clean('att_c'));
  assert.deepEqual(diff.st.failed, ['Failed: first difference at heartbeat 412']);

  const desync = await running();
  desync.pairs.report('host', { state: 'result', outcome: 'desync' });
  desync.clock.now += 5 * MIN;
  desync.pairs.check();
  assert.match(desync.st.failed[0], /LothDesktop saw a desync/);
  assert.deepEqual(desync.st.stopped, ['client'], 'the side that never answered is stopped');

  const join = await running();
  join.pairs.report('client', { state: 'result', outcome: 'lobby-not-joined' });
  join.pairs.report('host', { state: 'result', outcome: 'no-client' });
  assert.match(join.st.failed[0], /could not join the lobby/);

  const steam = await running();
  steam.st.down = 'Steam on beast is not connected: signed out';
  steam.pairs.report('client', { state: 'result', outcome: 'lobby-not-found' });
  steam.pairs.report('host', { state: 'result', outcome: 'no-client' });
  assert.equal(steam.p().state, 'did-not-run', 'Steam being out is no failure of the game');
  assert.deepEqual(steam.st.failed, []);
});

test('w11661: what a run did not reach is "did not finish", never a pass and never filed', async () => {
  const short = await running();
  short.st.files['client:att_c'] = sums(500);
  short.pairs.report('host', clean('att_h'));
  short.pairs.report('client', clean('att_c'));
  assert.equal(short.line(), 'Did not finish: only 500 of 960 heartbeats could be compared');

  const junk = await running();
  junk.st.files['client:att_c'] = 'not a checksum file';
  junk.pairs.report('host', clean('att_h'));
  junk.pairs.report('client', clean('att_c'));
  assert.equal(junk.line(), 'Did not finish: no readable checksum file from BEAST');

  const silent = await running();
  silent.clock.now += 34 * MIN;
  silent.pairs.check();
  assert.equal(silent.p().state, 'running');
  silent.clock.now += MIN;
  silent.pairs.check();
  assert.match(silent.line(), /^Did not finish: LothDesktop and BEAST gave no result/);
  assert.deepEqual(silent.st.stopped, ['host', 'client']);

  const gone = await running();
  gone.st.gone.add('client');
  gone.pairs.check();
  assert.match(gone.line(), /^Did not finish: BEAST stopped after the go/);

  const off = await running();
  off.st.mode = 'off';
  off.pairs.check();
  assert.equal(off.line(), 'Did not finish: switched off while it ran');
  assert.deepEqual(off.st.stopped, ['host', 'client']);

  const closed = await running();
  closed.st.closed = { outcome: 'by hand', ran: false };
  closed.pairs.check();
  assert.equal(closed.line(), 'Did not finish: its request was closed');
  for (const k of [short, junk, silent, gone, off, closed]) assert.deepEqual(k.st.failed, []);
});

test('w11661: off, only watching, no build, no room and Steam out are "skipped", and start nothing', async () => {
  const off = kit('off');
  off.pairs.onReport(off.nights[0], PLAYER.id);
  assert.equal(off.line(), 'Skipped: switched off');
  assert.deepEqual(off.st.notes, [], 'off adds no line to the night');

  const warn = kit('warn');
  warn.pairs.onReport(warn.nights[0], PLAYER.id);
  warn.pairs.check();
  assert.match(warn.line(), /^Skipped: only watching: it would have started at 10:00 UTC in lothdesktop\/a and beast\/b/);

  for (const id of [undefined, 'att_other']) {
    const none = kit();
    none.pairs.onReport(none.nights[0], id);
    assert.equal(none.line(), 'Skipped: the night has no finished build');
  }
  const otherCommit = kit();
  otherCommit.nights[0].sha = 'cd34'.repeat(10);
  otherCommit.pairs.onReport(otherCommit.nights[0], PLAYER.id);
  assert.equal(otherCommit.p().state, 'skipped', 'a player of another commit is not the night\'s');

  const busy = kit();
  busy.st.room = { why: 'beast had no room' };
  busy.pairs.onReport(busy.nights[0], PLAYER.id);
  busy.pairs.check();
  assert.equal(busy.line(), 'waiting for both computers (beast had no room)');
  busy.clock.now += 180 * MIN;
  busy.pairs.check();
  assert.equal(busy.line(), 'Skipped: beast had no room (waited until 13:00 UTC)');
  for (const k of [off, warn, otherCommit, busy]) assert.equal(k.st.filed, 0);
});

test('w11661: a side that does not get ready, a failed start and a restart before the go are "did not run"', async () => {
  const late = await preparing();
  late.pairs.report('host', { state: 'ready' });
  late.clock.now += 20 * MIN;
  late.pairs.check();
  assert.equal(late.line(), 'Did not run: BEAST was not ready within 20 minutes');
  assert.deepEqual(late.st.stopped, ['host', 'client'], 'the ready side is let go too');

  const bad = await preparing();
  bad.pairs.report('client', { state: 'result', outcome: 'steam-not-connected' });
  assert.equal(bad.line(), 'Did not run: Steam on BEAST is not connected');
  assert.deepEqual(bad.st.stopped, ['host']);

  const start = kit();
  start.st.startFails = 'leg 2 on beast/b did not start: no Claude there.';
  start.pairs.onReport(start.nights[0], PLAYER.id);
  start.pairs.check();
  await settle();
  assert.match(start.line(), /^Did not run: the client worker on BEAST did not start/);
  assert.equal(start.st.closed?.ran, false);

  const restarted = await preparing();
  restarted.restart();
  restarted.pairs.check();
  assert.equal(restarted.line(), 'Did not run: FF Factory restarted while it was getting ready');

  const on = await running();
  on.restart();
  on.pairs.check();
  on.pairs.report('host', clean('att_h'));
  on.pairs.report('client', clean('att_c'));
  assert.equal(on.p().state, 'passed', 'a restart after the go loses nothing: both players already have the password');
});

test('w11661: a worker can only say what its own side can, about files it published itself', async () => {
  const k = await preparing();
  assert.throws(() => k.pairs.report('stranger', { state: 'ready' }), /only for the two workers/);
  assert.throws(() => k.pairs.report('host', clean('att_h')), /has not said go/);
  k.pairs.report('host', { state: 'ready' });
  k.pairs.report('client', { state: 'ready' });
  assert.throws(() => k.pairs.report('host', { state: 'result', outcome: 'great' }), /outcome is one of/);
  assert.throws(() => k.pairs.report('host', { state: 'result', outcome: 'lobby-not-found' }), /outcome of the client's side/);
  assert.throws(() => k.pairs.report('host', { state: 'result', outcome: 'clean' }), /needs checksums/);
  assert.throws(() => k.pairs.report('host', clean('att_c')), /published no such attachment/, "the other side's file");
  k.pairs.report('host', clean('att_h'));
  assert.throws(() => k.pairs.report('host', { state: 'result', outcome: 'desync' }), /it stands/);
});

test('w11661: the lobby password is only in the two workers\' environment, and only while the test runs', async () => {
  const k = kit();
  assert.deepEqual(k.pairs.env(['w101']), {});
  k.pairs.onReport(k.nights[0], PLAYER.id);
  k.pairs.check();
  await settle();
  const value = k.pairs.env(['w101'])[STEAM_PAIR_PASSWORD_ENV];
  assert.match(value, /^ffsp_[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(k.st.secrets, [value], 'masked before anything could write it');
  assert.deepEqual(k.pairs.env(['w1']), {}, 'no other request gets it');
  k.pairs.report('host', { state: 'ready' });
  k.pairs.report('client', { state: 'ready' });
  k.pairs.report('host', clean('att_h'));
  k.pairs.report('client', clean('att_c'));
  assert.deepEqual(k.pairs.env(['w101']), {}, 'gone at the end');
  const written = JSON.stringify([k.nights, k.st.briefs, k.st.sent, k.st.notes, k.st.closed, k.st.told]);
  assert.ok(!written.includes(value));
  assert.equal(new Set(k.st.briefs).size, 2);
});

test('w11661: three nights in a row with no answer are told once', () => {
  const k = kit();
  k.nights.length = 0;
  for (const [i, d] of ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01'].entries()) {
    const n = night(d);
    k.nights.unshift(n);
    k.pairs.onReport(n, undefined);
    assert.equal(k.st.told.length, i >= 2 ? 1 : 0, d);
  }
  assert.match(k.st.told[0], /no pass and no fail for 3 nights in a row\. Last night: Skipped: the night has no finished build/);
});

test('w11661: checksum files are read strictly, and every outcome has a verdict', () => {
  assert.equal(parseChecksums(''), undefined);
  assert.equal(parseChecksums('0 1 deadbeef\nrm -rf\n'), undefined);
  assert.equal(parseChecksums('0 1 deadbeef\n0 1 deadbeee\n'), undefined, 'two values for one heartbeat');
  assert.equal(parseChecksums('0 1 deadbeef\r\n0 2 deadbeef\r\n')!.size, 2);
  assert.equal(compareChecksums(parseChecksums(sums(5))!, parseChecksums(sums(3))!).shared, 3);
  const at = new Date(START).toISOString();
  for (const h of STEAM_PAIR_OUTCOMES) for (const c of STEAM_PAIR_OUTCOMES) {
    const v = steamPairVerdict({ host: { outcome: h, at }, client: { outcome: c, at } }, {});
    assert.ok(v.reason && !/undefined/.test(v.reason), `${h}/${c}: ${v.reason}`);
    assert.notEqual(v.state, 'passed', 'nothing passes without both checksum files');
  }
});

test('w11661: a night\'s report names its player strictly', () => {
  const read = (steamPair: unknown) => {
    const r = parseNightlyReport({ v: 1, date: '2026-12-29', lab: 'lab', sha: SHA, results: [], steamPair });
    assert.ok('report' in r, JSON.stringify(r));
    return r.report.steamPair;
  };
  assert.deepEqual(read({ player: 'att_abc123' }), { player: 'att_abc123' });
  assert.equal(read({ player: '../../etc' }), undefined);
});

test('w11661: over two real computers, FF Factory alone starts, feeds and closes the test', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, machines, dispatcher, call, cfg } = env;
  const steam = (id: string, s: Machine['steam']) => store.putMachine({ ...store.machines.get(id)!, steam: s });
  const signedIn = (accountId: number, persona: string) => ({ checkedAt: new Date().toISOString(), installed: true, running: true, accountId, persona });
  const files = new AttachmentStore(path.join(tmpDir('ffsb-steampair-', t), 'data'));
  agents.attachments = files;
  const put = async (name: string, text: string, o: Record<string, unknown>) => {
    const u = files.begin({ name, size: Buffer.byteLength(text), ...o });
    return (await files.append(u.uploadId, 0, Readable.from([Buffer.from(text)]))).attachment!;
  };
  const player = await put(`player-${SHA}-win.tar.gz`, 'player', { machineId: 'pc', publishedPlayer: `${SHA}-win` });
  const host = agents.steamPairHost({ host: 'pc', client: 'beast' });

  steam('pc', signedIn(1, 'one'));
  assert.match((host.room(host.player(player.id)) as { why: string }).why, /^Steam on beast is not connected/);
  steam('beast', signedIn(1, 'one'));
  assert.match((host.room(host.player(player.id)) as { why: string }).why, /different Steam account/);
  steam('beast', signedIn(2, 'two'));

  const n = night(undefined, { workId: undefined });
  const pairs = new SteamPairs({ now: () => Date.now(), mode: () => 'on', nights: () => [n], changed: () => {}, host: () => host, note: () => {}, tell: () => {}, failed: () => assert.fail('filed') });
  agents.steamPairs = pairs;
  // Each worker's environment as its process gets it.
  const envs = new Map<string, Record<string, string> | undefined>();
  const hooks = machines.hooks!;
  const specFor = hooks.specFor.bind(hooks);
  hooks.specFor = (info, m) => {
    const spec = specFor(info, m);
    if (!envs.has(info.id)) envs.set(info.id, spec.env);
    return spec;
  };
  pairs.onReport(n, player.id);
  pairs.check();
  for (let i = 0; i < 200 && n.steamPair!.state !== 'preparing' && n.steamPair!.state !== 'did-not-run'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(n.steamPair!.state, 'preparing', steamPairLine(n.steamPair!));
  const { workId, sessions } = n.steamPair!;
  const w = store.work.get(workId!)!;
  assert.deepEqual([w.pair!.portalRun, w.sessionIds], [true, [sessions!.host, sessions!.client]]);
  assert.deepEqual([store.sessions.get(sessions!.host)!.machineId, store.sessions.get(sessions!.client)!.machineId], ['pc', 'beast']);

  const value = pairs.env([workId!])[STEAM_PAIR_PASSWORD_ENV];
  const m = store.machines.get('pc')!;
  assert.equal(specFor(store.sessions.get(sessions!.host)!, m).env?.[STEAM_PAIR_PASSWORD_ENV], value);
  for (const s of Object.values(sessions!)) if (envs.has(s)) assert.equal(envs.get(s)?.[STEAM_PAIR_PASSWORD_ENV], value, 'in its first process already');

  const toolsFor = (info: SessionInfo) => (specFor(info, m).mcp?.tools ?? []).map((x) => x.name as string);
  assert.ok(toolsFor(store.sessions.get(sessions!.host)!).includes('steam_test'));
  const plain = toolsFor({ ...store.sessions.get(sessions!.host)!, id: 'other', title: 'other work' });
  assert.ok(plain.includes('message_pair') && !plain.includes('steam_test'), 'no other worker carries the tool');

  const said = (id: string) => JSON.stringify(store.readTranscript(id));
  for (const [side, other] of [['host', 'client'], ['client', 'host']] as const) {
    await until('its brief is said', () => said(sessions![side]) !== '[]');
    const text = said(sessions![side]);
    assert.ok(text.includes(steamPairBrief(side, { work: workId!, commit: SHA, tag: n.steamPair!.tag! }).split('\n')[0]));
    assert.ok(!text.includes(sessions![other]), 'a side is not told who the other is');
    assert.ok(!text.includes(value));
  }
  assert.ok(!JSON.stringify([...store.work.values()]).includes(value));

  // The side-to-side channel and a hand start are closed.
  const h = hooks.handlersFor(store.sessions.get(sessions!.host)!, m) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
  await assert.rejects(async () => h.message_pair({ text: 'hello' }), /FF Factory/);
  const again = await call(dispatcher().info, 'start_agent', { work_id: workId, prompt: 'Run it.', title: 'steam pair', sandbox: 'pc/alpha', pair_sandboxes: ['beast/slot1'] });
  assert.equal(again.isError, true);

  const c = hooks.handlersFor(store.sessions.get(sessions!.client)!, store.machines.get('beast')!) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
  await h.steam_test({ state: 'ready' });
  await c.steam_test({ state: 'ready' });
  assert.equal(n.steamPair!.state, 'running');
  const fh = await put('sums-host.txt', sums(), { session: sessions!.host });
  const fc = await put('sums-client.txt', sums(), { session: sessions!.client });
  await assert.rejects(async () => h.steam_test(clean(fc.id)), /published no such attachment/);
  await h.steam_test(clean(fh.id));
  await c.steam_test(clean(fc.id));
  assert.equal(steamPairLine(n.steamPair!), 'Passed: 960 heartbeats compared, all the same');
  assert.deepEqual([store.work.get(workId!)!.status, store.work.get(workId!)!.outcome], ['done', steamPairLine(n.steamPair!)]);
  const dir = path.join(cfg.dataDir ?? '', '.');
  if (cfg.dataDir) for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, 'utf8').includes(value), `${f} holds the password`);
  }
});

test('w11661: the intake hands a night\'s report to the test, off by default, and files its failure without touching the lab\'s last report', async (t) => {
  const { cfg, store, agents, o } = await twoComputers(t);
  cfg.intake = { nightly: { enabled: true, steamPair: 'on' } };
  const now = Date.now();
  const sum = { host: sums(), client: sums(STEAM_PAIR_HEARTBEATS, 7) };
  const real = agents.steamPairHost({ host: 'pc', client: 'beast' });
  const host: SteamPairHost = { ...real, player: () => PLAYER, room: () => ({ refs: ['pc/alpha', 'beast/slot1'] }), start: async () => ['s1', 's2'], send: () => {}, gone: () => false, steamDown: () => undefined, owns: () => true, published: (s) => (s === 's1' ? sum.host : sum.client) };
  const intake = new IntakeManager({ cfg, store, identity: agents.identity, orchestrators: o, now: () => now, steamPairHost: host });
  t.after(() => intake.close());
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
  const report = (steamPair?: unknown) => {
    const r = parseNightlyReport({ v: 1, date, lab: 'lab', sha: SHA, status: 'passed', results: [], steamPair });
    assert.ok('report' in r);
    return r.report;
  };
  intake.onNightly(report({ player: PLAYER.id }));
  const state = () => intake.summary().nightly!.nights!.find((x) => x.date === date)!.steamPair;
  assert.equal(state()?.state, 'waiting');
  const last = JSON.stringify(intake.summary().nightly!.last);
  intake.steamPairs.check();
  await settle();
  intake.steamPairs.report('s1', { state: 'ready' });
  intake.steamPairs.report('s2', { state: 'ready' });
  intake.steamPairs.report('s1', clean('att_h'));
  intake.steamPairs.report('s2', clean('att_c'));
  assert.equal(state()?.state, 'failed');
  const filed = [...store.work.values()].filter((w) => w.source?.kind === 'nightly');
  assert.equal(filed.length, 1);
  assert.match(filed[0].brief, /first difference at heartbeat 7/);
  assert.equal(JSON.stringify(intake.summary().nightly!.last), last);
});

test('w11661: onReport falls back to the night request worker\'s published Windows player when steamPair.player is omitted', async (t) => {
  const { store, agents } = await twoComputers(t);
  const files = new AttachmentStore(path.join(tmpDir('ffsb-steampair-fb-', t), 'data'));
  agents.attachments = files;
  const put = async (name: string, text: string, o: Record<string, unknown>) => {
    const u = files.begin({ name, size: Buffer.byteLength(text), ...o });
    return (await files.append(u.uploadId, 0, Readable.from([Buffer.from(text)]))).attachment!;
  };
  const nightWorkId = 'w9901';
  const workerSession = 'sess_nightly_1';
  const otherSession = 'sess_other_2';
  const nowIso = new Date().toISOString();
  store.putWork({
    id: nightWorkId,
    title: 'Nightly 2026-12-29',
    brief: '',
    priority: 'normal',
    relatedIds: [],
    keys: [],
    requestedBy: agents.identity.systemPayer(),
    requesters: [],
    humanAsked: false,
    status: 'active',
    createdAt: nowIso,
    updatedAt: nowIso,
    sessionIds: [workerSession],
    overlaps: [],
    asks: 0,
    log: [],
  });

  const otherSha = 'b'.repeat(40);
  // Attachments that must NOT be picked by the fallback:
  await put(`player-${SHA}-win.tar.gz`, 'other-session', { machineId: 'pc', session: otherSession, publishedPlayer: `${SHA}-win` });
  await put(`player-${SHA}-win.tar.gz`, 'not-published-player', { session: workerSession });
  await put(`player-${SHA}-mac.tar.gz`, 'wrong-os', { machineId: 'pc', session: workerSession, publishedPlayer: `${SHA}-mac` });
  await put(`player-${otherSha}-win.tar.gz`, 'wrong-sha', { machineId: 'pc', session: workerSession, publishedPlayer: `${otherSha}-win` });

  const host = agents.steamPairHost({ host: 'pc', client: 'beast' });
  const n1 = night(undefined, { workId: nightWorkId });
  const p1 = new SteamPairs({ now: () => Date.now(), mode: () => 'on', nights: () => [n1], changed: () => {}, host: () => host, note: () => {}, tell: () => {}, failed: () => {} });
  p1.onReport(n1, undefined);
  assert.equal(n1.steamPair?.state, 'skipped');
  assert.equal(n1.steamPair?.reason, 'the night has no finished build');

  // Now the night's own worker publishes a matching Windows player (e.g. finished after MCP client timed out).
  const first = await put(`player-${SHA}-win.tar.gz`, 'first-win-player', { machineId: 'pc', session: workerSession, publishedPlayer: `${SHA}-win` });
  await new Promise((r) => setTimeout(r, 10));
  const latest = await put(`player-${SHA}-win.tar.gz`, 'latest-win-player', { machineId: 'pc', session: workerSession, publishedPlayer: `${SHA}-win` });
  assert.notEqual(first.id, latest.id);

  const n2 = night(undefined, { workId: nightWorkId });
  const p2 = new SteamPairs({ now: () => Date.now(), mode: () => 'on', nights: () => [n2], changed: () => {}, host: () => host, note: () => {}, tell: () => {}, failed: () => {} });
  p2.onReport(n2, undefined);
  assert.equal(n2.steamPair?.state, 'waiting');
  assert.equal(n2.steamPair?.player, latest.id);
});
