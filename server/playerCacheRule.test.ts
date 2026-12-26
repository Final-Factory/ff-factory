import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planFolders, SLOT_CACHES_WHY, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers, playerCacheModeLine, playerCacheModeSaid, runnerFirstSettings, runnerTargetLinksNow, type InstallLeftoverSettings } from './installLeftovers.ts';
import { runCleanup } from './cleanup.ts';
import type { ProcPlace } from './procPlaces.ts';
import { judgePlayerCache, PLAYER_CACHE_RULE_NAME, playerCacheBusyNow, type PlayerCacheAsk } from './playerCacheRule.ts';
import { cachedCommits, censusLine, slotFenceWhy, slotMoveWhy } from '../machine/leftovers.ts';

/** w11176: one rule for cached players, asked by `ff-leftovers` and by the daemon's hourly pass. */
const HOUR = 3_600_000;
const NOW = Date.now();
const sha = (c: string) => c.repeat(40);

function put(root: string, rel: string, ageH: number, body = 'x') {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  const at = (NOW - ageH * HOUR) / 1000;
  for (let p = f; p.length > root.length; p = path.dirname(p)) fs.utimesSync(p, at, at);
}

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11176-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const player = (key: string, usedH: number, builtH = usedH) => {
    const e = `player-cache/${key}`;
    put(root, `${e}/player/game.bin`, builtH);
    put(root, `${e}/build-manifest.json`, builtH, JSON.stringify({ key, status: 'ok', finished: new Date(NOW - builtH * HOUR).toISOString() }));
    put(root, `${e}/last-used`, usedH, '');
    return path.join(root, 'player-cache', key);
  };
  const ask = (o: Partial<PlayerCacheAsk> = {}): PlayerCacheAsk => ({ root, now: NOW, low: false, naming: async () => undefined, places: async () => [], alive: () => false, sessions: [], slotUse: () => undefined, ...o });
  const gone = async (o: Partial<PlayerCacheAsk> = {}) => (await judgePlayerCache(ask(o))).filter((v) => v.verdict === 'delete').map((v) => v.key.slice(0, 1)).sort().join('');
  const why = async (key: string, o: Partial<PlayerCacheAsk> = {}) => (await judgePlayerCache(ask(o), key))[0]!.why;
  return { root, player, ask, gone, why };
}

test('w11176: the 3 used last stay 72 h, the rest 24 h, 60 min on a low disk; keys of all three systems', async (t) => {
  const w = world(t);
  w.player(`${sha('a')}-win`, 2);
  w.player(`${sha('b')}-mac-burst2`, 3, 200); // built long ago, used lately: last use counts, not the build
  w.player(`${sha('c')}-linux`, 5);
  w.player(`${sha('d')}-win-burst16`, 20);
  w.player(`${sha('e')}-mac`, 30);
  assert.equal(await w.gone(), 'e');
  assert.equal(await w.gone({ low: true }), 'de');
  // Nothing used for 80 h: the limit on the kept ones ends too (m3 held a 1.4 GB build for ever).
  assert.equal(await w.gone({ now: NOW + 80 * HOUR }), 'abcde');
  assert.match(await w.why(`${sha('a')}-win`), /one of the 3 players used last \(2 h ago\): it stays until unused for 72 h/);
});

test('w11176: what is in use stays however old: a process, a pin, an open worker, a slot filled from it (a light folder\'s too), an unread log', async (t) => {
  const w = world(t);
  const key = `${sha('e')}-win`;
  const e = w.player(key, 100);
  assert.equal(await w.gone(), 'e');
  assert.match(await w.why(key, { naming: async (p) => (p === e ? 'game.exe' : undefined) }), /a running process names it/);
  put(w.root, `player-cache/${key}.pins/4242`, 1);
  assert.match(await w.why(key, { alive: (p) => p === 4242 }), /pinned by live pid 4242/);
  assert.equal(await w.gone(), 'e', 'a dead pin holds nothing');
  put(w.root, 'players/agent3-0/slot.json', 1, JSON.stringify({ state: 'ready', source: path.join(e, 'player') }));
  assert.match(await w.why(key, { slotUse: (s) => (path.basename(s) === 'agent3-0' ? 'leased' : undefined) }), /player slot agent3-0 was filled from it and is in use/);
  put(w.root, 'player-cache/cache.log', 1, `t hit ${key} ff_session_id=b2b2b2b2\n`);
  assert.match(await w.why(key, { sessions: ['B2B2B2B2'] }), /worker b2b2b2b2 built or used it/);
  fs.rmSync(path.join(w.root, 'player-cache', 'cache.log'));
  fs.mkdirSync(path.join(w.root, 'player-cache', 'cache.log')); // a folder: cannot be read as a file
  assert.match(await w.why(key), /cache\.log, which names who built and used it, could not be read/);
});

test('w11176: a link in the cache, a lock, a staging folder and an unknown name are never judged', async (t) => {
  const w = world(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11176-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  put(w.root, 'player-cache/.building-x/a', 100);
  put(w.root, `player-cache/${sha('a')}-win.lock`, 100);
  put(w.root, 'player-cache/notes/a', 100);
  fs.symlinkSync(outside, path.join(w.root, 'player-cache', `${sha('f')}-win`), 'junction');
  assert.deepEqual(await judgePlayerCache(w.ask()), []);
});

const plan = (root: string, mode: InstallLeftoverSettings['playerCacheMode'], o: { procs?: { pid: number; ppid: number; cmd: string }[]; sessions?: () => string[] | undefined; places?: ProcPlace[] | (() => Promise<undefined>) } = {}) =>
  planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: { home: root, keep: [], inUse: [] },
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, playerCacheMode: mode },
    now: NOW,
    procs: 'procs' in o ? o.procs : [{ pid: 1, ppid: 0, cmd: 'init' }],
    sessions: o.sessions ?? (() => []),
    places: o.places ?? [],
  });

test('w11176: warn lists what on would take and takes nothing; off is silent; on takes it; unread processes or sessions take nothing', async (t) => {
  const w = world(t);
  for (const [c, h] of [['a', 2], ['b', 3], ['c', 4]] as const) w.player(`${sha(c)}-win`, h);
  const old = w.player(`${sha('d')}-win`, 40);
  const warn = await plan(w.root, 'warn');
  assert.equal(warn.items.length, 0);
  assert.match(warn.listed.find((l) => l.path === old)?.why ?? '', /^warn-only \(playerCacheMode warn, w11176\): would take cached player d/);
  const off = await plan(w.root, 'off');
  assert.equal(off.items.length + off.listed.filter((l) => l.path === old).length, 0);
  assert.deepEqual((await plan(w.root, 'on')).items.map((i) => [i.path, i.rule]), [[old, PLAYER_CACHE_RULE_NAME]]);
  assert.equal((await plan(w.root, 'on', { sessions: () => undefined })).items.length, 0);
  assert.equal((await plan(w.root, 'on', { procs: undefined })).items.length, 0);
  assert.equal((await plan(w.root, 'on', { procs: [] })).items.length, 0);
});

test('w11176: warn does not list a player the older rule takes in the same pass', async (t) => {
  const w = world(t);
  for (let i = 0; i < 9; i++) w.player(`${sha(String(i))}-win`, 30 + i);
  const p = await plan(w.root, 'warn');
  const taken = p.items.map((i) => i.path);
  assert.equal(taken.length, 1, 'the 9th, as before (playerCacheKeep 8)');
  assert.ok(!p.listed.some((l) => taken.includes(l.path)));
});

test('w11176: ff-leftovers and the daemon pass give the same DELETE set under on, and the tool no DELETE under warn or off', async (t) => {
  const w = world(t);
  for (const [c, h] of [['a', 2], ['b', 3], ['c', 4], ['d', 30], ['e', 90], ['f', 23]] as const) w.player(`${sha(c)}-win`, h);
  put(w.root, 'player-cache/cache.log', 1, `t built-ok ${sha('e')}-win ff_session_id=b2b2b2b2\n`);
  const facts = (playerCacheMode?: 'off' | 'warn' | 'on'): CleanupFacts => ({
    at: new Date(NOW + 1000).toISOString(), connected: true, root: w.root, tempRoot: path.join(w.root, 'tmp'), sandboxes: [], live: ['b2b2b2b2'], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date().toISOString(),
    ...(playerCacheMode ? { playerCacheMode } : {}),
  });
  const ctx: SlotContext = { host: 'test', alive: () => false, procs: ['init'] };
  const tool = async (m?: 'off' | 'warn' | 'on') => (await planFolders(facts(m), { now: NOW, slots: ctx, sizes: 'none', localWork: async () => undefined })).filter((r) => r.kind === 'player-cache' && r.verdict === 'delete').map((r) => r.path);
  const pass = (await plan(w.root, 'on', { sessions: () => ['b2b2b2b2'] })).items.map((i) => i.path);
  assert.deepEqual(pass, [path.join(w.root, 'player-cache', `${sha('d')}-win`)]);
  assert.deepEqual(await tool('on'), pass);
  for (const m of ['warn', 'off', undefined] as const) assert.deepEqual(await tool(m), [], String(m));
  ctx.procs = [];
  assert.deepEqual(await tool('on'), [], 'an empty process list is an unread one, as in the pass');
});

test('w11176: the look right before a removal keeps a player taken since the plan, before and after its rename; other rules pass by', async (t) => {
  const w = world(t);
  const at = w.player(`${sha('d')}-win`, 100);
  const it = { path: at, rule: PLAYER_CACHE_RULE_NAME };
  assert.equal(await playerCacheBusyNow(async () => w.ask({ low: true }))(it), undefined);
  assert.match((await playerCacheBusyNow(async () => undefined)(it)) ?? '', /could not be read/);
  assert.equal(await playerCacheBusyNow(async () => undefined)({ ...it, rule: 'player-slot' }), undefined);
  put(w.root, `player-cache/${sha('d')}-win/last-used`, 0);
  assert.match((await playerCacheBusyNow(async () => w.ask({ low: true }))(it)) ?? '', /used 0 min ago/);
  const movedTo = `${at}.ffclean-1`;
  put(w.root, `player-cache/${sha('d')}-win/last-used`, 100);
  fs.renameSync(at, movedTo);
  assert.equal(await playerCacheBusyNow(async () => w.ask({ low: true }))({ ...it, movedTo }), undefined);
  put(w.root, `player-cache/${sha('d')}-win.pins/4242`, 0);
  assert.match((await playerCacheBusyNow(async () => w.ask({ low: true, alive: () => true }))({ ...it, movedTo })) ?? '', /pinned/);
});

/** A player renamed by the clean-up, with what the look after the rename says of it. */
function renamed(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  const at = w.player(`${sha('d')}-win`, 100);
  const movedTo = `${at}.ffclean-1`;
  fs.renameSync(at, movedTo);
  return { w, at, movedTo, look: (o: Partial<PlayerCacheAsk> = {}) => playerCacheBusyNow(async () => w.ask({ low: true, ...o }))({ path: at, rule: PLAYER_CACHE_RULE_NAME, movedTo }) };
}

test('w11176: a use or a slot fill between the look and the rename is seen after it, and the player stays', async (t) => {
  const { w, at, movedTo, look } = renamed(t);
  assert.equal(await look(), undefined);
  put(w.root, 'players/slot1-0/slot.json', 0, JSON.stringify({ state: 'filling', source: path.join(at, 'player') }));
  assert.match((await look({ slotUse: () => 'being filled' })) ?? '', /player slot slot1-0 was filled from it and is in use \(being filled\)/);
  assert.equal(await look(), undefined, 'an idle slot holds nothing');
  put(w.root, `player-cache/${path.basename(movedTo)}/last-used`, 0);
  assert.match((await look()) ?? '', /used 0 min ago/);
});

test('w11176: a player started by a relative path is in use by its program or its working folder, in the plan and after the rename; unread places keep it', async (t) => {
  const w = world(t);
  const at = w.player(`${sha('d')}-win`, 100);
  const exe: ProcPlace[] = [{ pid: 7, exe: path.join(at, 'player', 'game.bin') }];
  const cwd: ProcPlace[] = [{ pid: 8, cwd: path.join(at, 'player') }];
  for (const p of [exe, cwd]) assert.equal((await plan(w.root, 'on', { places: p })).items.length, 0);
  assert.equal((await plan(w.root, 'on', { places: async () => undefined })).items.length, 0);
  assert.equal((await plan(w.root, 'on')).items.length, 1);
  const r = renamed(t);
  assert.match((await r.look({ places: async () => [{ pid: 7, exe: path.join(r.at, 'player', 'game.bin') }] })) ?? '', /a program runs from it/);
  assert.match((await r.look({ places: async () => [{ pid: 8, cwd: path.join(r.movedTo, 'player') }] })) ?? '', /a process works in it/);
  assert.match((await r.look({ places: async () => undefined })) ?? '', /could not be read/);
});

test('w11176: under on, what an interrupted removal left of a player goes as a leftover; other renamed names stay', async (t) => {
  const w = world(t);
  const key = `${sha('d')}-mac-burst2`;
  put(w.root, `player-cache/${key}.ffclean-3/player/game.bin`, 5);
  put(w.root, 'player-cache/notes.ffclean-3/a', 5);
  const items = (await plan(w.root, 'on')).items;
  assert.deepEqual(items.map((i) => [path.basename(i.path), i.rule]), [[`${key}.ffclean-3`, 'leftover']]);
});

test('w11176: end to end under on: the pass removes the old player and keeps one used while it ran', async (t) => {
  const w = world(t);
  const [d, e] = [w.player(`${sha('d')}-win`, 100), w.player(`${sha('e')}-win`, 100)];
  const { items } = await plan(w.root, 'on');
  assert.equal(items.length, 2);
  put(w.root, `player-cache/${sha('e')}-win/last-used`, 0);
  const r = await runCleanup(items, { home: w.root, keep: [], inUse: [] }, playerCacheBusyNow(async () => w.ask({ low: true })));
  assert.deepEqual(r.removed.map((x) => x.path), [d]);
  assert.equal(fs.existsSync(d), false);
  assert.ok(fs.existsSync(path.join(e, 'player', 'game.bin')));
  assert.match(r.failed[0]?.why ?? '', /used 0 min ago/);
});

test('w11176: a cached player with a link on its path is kept right before its removal, on Windows one inside it too, and only under on', async (t) => {
  const w = world(t);
  const at = w.player(`${sha('d')}-win`, 100);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11176-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const it = { path: at, rule: PLAYER_CACHE_RULE_NAME };
  const look = (platform: NodeJS.Platform, playerCache = true) => runnerTargetLinksNow(w.root, { playerCache, platform })(it);
  assert.equal(await look('win32'), undefined);
  fs.symlinkSync(outside, path.join(at, 'player', 'link'), 'junction');
  assert.match((await look('win32')) ?? '', /a link or junction/);
  for (const p of ['darwin', 'linux'] as const) assert.equal(await look(p), undefined, p);
  assert.equal(await look('win32', false), undefined);
  fs.renameSync(path.join(w.root, 'player-cache'), path.join(outside, 'pc'));
  fs.symlinkSync(path.join(outside, 'pc'), path.join(w.root, 'player-cache'), 'junction');
  for (const p of ['win32', 'darwin', 'linux'] as const) assert.match((await look(p)) ?? '', /a link or junction/, p);
});

test('w11176: the tool is told on only while the stale step is on, and a fenced census shows a build that names only a cached commit', async (t) => {
  assert.equal(playerCacheModeSaid('on', 'on'), 'on');
  for (const stale of ['off', 'dry-run'] as const) assert.equal(playerCacheModeSaid('on', stale), 'warn');
  assert.equal(playerCacheModeSaid('off', 'on'), 'off');
  const w = world(t);
  w.player(`${sha('d')}-mac`, 1);
  const commits = cachedCommits(w.root);
  assert.deepEqual(commits, [sha('d')]);
  assert.ok(censusLine(`bash build_player.sh ${sha('D')}`, w.root, commits));
  assert.equal(censusLine(`curl -H ${sha('e')}`, w.root, commits), false, 'another 40 characters may be a secret');
  assert.deepEqual(cachedCommits(undefined), []);
});

test('w11176, w11366: playerCacheMode defaults to on everywhere except m5 (warn); daemon.json overrides, mistyped warns, and the start line says so', () => {
  assert.equal(runnerFirstSettings({}).playerCacheMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'lothdesktop' }).playerCacheMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'biscuit' }).playerCacheMode, 'on');
  assert.equal(runnerFirstSettings({ id: 'm5' }).playerCacheMode, 'warn');
  assert.equal(runnerFirstSettings({ id: 'M5' }).playerCacheMode, 'warn');
  assert.equal(runnerFirstSettings({ id: 'm5', playerCacheMode: 'on' }).playerCacheMode, 'on');
  assert.equal(runnerFirstSettings({ playerCacheMode: 'warn' }).playerCacheMode, 'warn');
  assert.equal(runnerFirstSettings({ playerCacheMode: 'on' }).playerCacheMode, 'on');
  assert.equal(runnerFirstSettings({ playerCacheMode: 'off' }).playerCacheMode, 'off');
  assert.equal(runnerFirstSettings({ playerCacheMode: 'yes' }).playerCacheMode, 'warn');
  assert.match(playerCacheModeLine({}), /: on \(the default\)/);
  assert.match(playerCacheModeLine({ id: 'm5' }), /: warn \(the default on m5: Ben's hold\)/);
  assert.match(playerCacheModeLine({ playerCacheMode: 'yes' }), /: warn \(daemon\.json playerCacheMode "yes" is not/);
});

test('w11176: the slot caches\' row speaks of APFS on macOS only', () => {
  assert.match(SLOT_CACHES_WHY(3, false, 'darwin'), /APFS/);
  for (const p of ['linux', 'win32'] as const) assert.doesNotMatch(SLOT_CACHES_WHY(3, false, p), /APFS/, p);
});

test('w11176: a slot that cannot be moved names the program that holds it, else the rights that refuse it, never a guess', () => {
  const slot = path.join(os.tmpdir(), 'ffw-none', 'players', 'slot1-0');
  const exe = path.join(slot, 'player', 'FinalFactory.exe');
  assert.match(slotMoveWhy('EBUSY', slot, { places: [{ pid: 7, exe }] }), /\(EBUSY\): process 7 runs from it/);
  assert.match(slotMoveWhy('EPERM', slot, { fence: 'EPERM', places: [{ pid: 8, cwd: path.join(slot, 'player') }] }), /process 8 works in it/);
  assert.match(slotMoveWhy('EPERM', slot, { places: [{ pid: 9, exe: path.join(os.tmpdir(), 'x') }] }), /no running program was found/);
  assert.match(slotFenceWhy('EPERM', 'win32'), /runs at Low integrity, neither rename nor delete a folder labelled Medium.*24 h/);
  for (const p of ['linux', 'darwin'] as const) assert.doesNotMatch(slotFenceWhy('EACCES', p), /Windows|integrity/, p);
  for (const s of [slotMoveWhy('EPERM', slot, { fence: 'EPERM' }), slotMoveWhy('EPERM', slot, {})]) assert.doesNotMatch(s, /may hold its files/);
});

test('w11366: playerCacheMode deletes nothing while a full-profile child daemon shares this root (childSlots)', async (t) => {
  const w = world(t);
  const key = `${sha('f')}-win`;
  w.player(key, 80);
  put(w.root, 'player-cache/cache.log', 1, `2026-12-25T00:00:00Z hit ${key} ff_session_id=child-session-1\n`);
  const base = {
    root: w.root,
    sandboxes: [] as string[],
    tempRoots: [] as string[],
    guard: { home: w.root, keep: [], inUse: [] },
    procs: [{ pid: 1, ppid: 0, cmd: 'node other.js' }],
    places: [],
    now: NOW,
    low: true,
    sessions: () => [] as string[],
    alive: () => false,
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, playerCacheMode: 'on' as const },
  };
  const withChild = await planInstallLeftovers({ ...base, childSlots: true });
  assert.deepEqual(withChild.items.filter((i) => i.rule === PLAYER_CACHE_RULE_NAME), []);
  const withoutChild = await planInstallLeftovers(base);
  assert.deepEqual(withoutChild.items.filter((i) => i.rule === PLAYER_CACHE_RULE_NAME).map((i) => path.basename(i.path)), [key]);
});
