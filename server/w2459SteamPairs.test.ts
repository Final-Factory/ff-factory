// w2459 (lothsahn, 2026-10-28): pair runs that need Steam lobbies go only to machines with a logged-in Steam client, a
// different account on each leg. w2458 (the pair run for the lobby-browser PR #2757) put its client leg on biscuit, which
// has no Steam client, and died at its Steam check; w2452 died with Steam signed out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairRoom, pairText, steamFleetOf, steamPairShort, unfitWhy, type RoomFit } from '../shared/capacity.ts';
import { roomForWork } from './placement.ts';
import { blockerVerdict, type BlockerFacts } from '../shared/blockers.ts';
import { loginUserOf, mentionsSteam, parseVdf, sanitizeSteamClient, steamConnection, steamLabel, steamLacks, steamSignedIn, type SteamClient } from '../shared/steam.ts';
import { desktopLacks, mentionsMenus, sanitizeDesktop } from '../shared/desktop.ts';
import { readDesktopSession, readSteamClient, type SteamClientDeps } from '../machine/steamClient.ts';
import type { WorkBlocker, WorkItem, WorkPair } from '../shared/types.ts';

const AT = '2026-10-28T08:00:00.000Z';
const on = (accountId: number, persona: string): SteamClient => ({ checkedAt: AT, installed: true, running: true, accountId, persona });
const LOTH = on(7155839, 'Lothsahn');
const SLIMS = on(1234567, 'slims');
const NONE: SteamClient = { checkedAt: AT, installed: false, running: false };
const OUT: SteamClient = { checkedAt: AT, installed: true, running: true };
const STEAM: WorkPair = { legs: 2, steam: 'a Steam lobby join (PR #2757)' };
const work = (pair: WorkPair = STEAM) => ({ title: 'Pair run for w2448: lobby browser', brief: 'Host a lobby.', pair });

// The fleet as it stood on 2026-10-28: BEAST and LothDesktop signed in, biscuit with no Steam client, m3 not reported.
const FIT: Record<string, RoomFit> = {
  beast: { platform: 'win32', steam: SLIMS },
  lothdesktop: { platform: 'win32', steam: LOTH },
  biscuit: { platform: 'linux', steam: NONE },
  lothlaptop: { platform: 'win32', steam: OUT },
  m3: { platform: 'darwin' },
};

test('w2459: a Steam pair is never placed on a computer without signed-in Steam (unfitWhy says what it lacks)', () => {
  assert.equal(unfitWhy(work(), 'beast', FIT), undefined);
  assert.equal(unfitWhy(work(), 'lothdesktop', FIT), undefined);
  assert.match(unfitWhy(work(), 'biscuit', FIT) ?? '', /^biscuit has no Steam client installed, and its pair run needs Steam/);
  assert.match(unfitWhy(work(), 'lothlaptop', FIT) ?? '', /^lothlaptop's Steam client is signed out/);
  assert.match(unfitWhy(work(), 'm3', FIT) ?? '', /^m3's daemon has not reported its Steam client yet/);
  // A pair that needs no Steam still goes anywhere.
  assert.equal(unfitWhy(work({ legs: 2 }), 'biscuit', FIT), undefined);
});

test('w2459: pairRoom picks only computers signed in to Steam, never two on the same account', () => {
  assert.deepEqual(pairRoom(work(), ['beast', 'biscuit', 'lothdesktop'], FIT).pick?.sort(), ['beast', 'lothdesktop']);
  // w2458 as it happened: biscuit and one Steam computer free is no room.
  assert.ok(pairRoom(work(), ['biscuit', 'beast'], FIT).short, 'one signed-in computer is short');
  const twin: Record<string, RoomFit> = { ...FIT, lothlaptop: { platform: 'win32', steam: LOTH } };
  const r = pairRoom(work(), ['lothdesktop', 'lothlaptop'], twin);
  assert.ok(r.short, 'two computers on one account are short');
  assert.match(r.short!, /Lothsahn/);
  for (const ids of [['beast', 'lothdesktop', 'lothlaptop'], ['lothlaptop', 'lothdesktop', 'beast'], ['lothdesktop', 'lothlaptop', 'biscuit', 'beast']]) {
    const pick = pairRoom(work(), ids, twin).pick!;
    assert.equal(pick.length, 2, ids.join());
    assert.equal(new Set(pick.map((id) => twin[id].steam!.accountId)).size, 2, `one account per leg from ${ids.join()}`);
    for (const id of pick) assert.equal(steamLacks(id, twin[id].steam), undefined);
  }
  assert.match(pairText(STEAM), /only on computers signed in to Steam, a different Steam account on each leg, each screen unlocked \(a Steam lobby join/);
});

test('w2459: steamPairShort names every computer and what it lacks; fleet-wide (offline and busy ones count) it is ok with two accounts', () => {
  const fleet = Object.entries(FIT).map(([id, f]) => ({ id, platform: f.platform, steam: f.steam }));
  assert.equal(steamPairShort(STEAM, fleet), undefined);
  assert.equal(steamPairShort({ legs: 2 }, []), undefined, 'no Steam mark: never short');
  const short = steamPairShort(STEAM, fleet.filter((m) => m.id !== 'beast'))!;
  assert.match(short, /needs 2 computers signed in to different Steam accounts, and only lothdesktop \("Lothsahn"\) is: /);
  for (const lack of ['biscuit has no Steam client installed', "lothlaptop's Steam client is signed out", "m3's daemon has not reported its Steam client yet"]) assert.ok(short.includes(lack), lack);
  const same = steamPairShort(STEAM, [{ id: 'lothdesktop', steam: LOTH }, { id: 'lothlaptop', steam: LOTH }])!;
  assert.match(same, /lothlaptop is signed in to "Lothsahn", the account lothdesktop takes/);
  assert.match(steamPairShort({ ...STEAM, avoid: ['beast'] }, fleet)!, /beast is where an earlier leg failed/);
  // Only pool computers count: a play-only computer or one with no sandbox root runs no leg.
  assert.deepEqual(
    steamFleetOf([{ id: 'beast', sandboxRoot: 'F:/ffw', steam: SLIMS }, { id: 'tv', sandboxRoot: 'D:/ffw', playOnly: 'the living-room PC', steam: LOTH }, { id: 'x' }]).map((m) => m.id),
    ['beast'],
  );
});

test('w2459: the steam gate clears once the fleet has enough Steam computers, or the request is no Steam pair; stays open (late) meanwhile', () => {
  const gate: WorkBlocker = { kind: 'steam', what: 'too few', at: AT, by: 'dispatcher' };
  const pairItem = { id: 'w9', pair: STEAM } as unknown as WorkItem;
  const facts = (short: string | undefined): BlockerFacts => ({ now: Date.parse(AT) + 60_000, work: (id) => (id === 'w9' ? pairItem : undefined), steamShort: () => short });
  assert.equal(blockerVerdict(gate, facts(undefined), 'w9').state, 'clear');
  const open = blockerVerdict(gate, facts('only beast is'), 'w9');
  assert.notEqual(open.state, 'clear');
  assert.match(open.why, /only beast is/);
  assert.equal(blockerVerdict(gate, facts('only beast is'), 'w10').state, 'clear', 'no pair run that needs Steam');
});

test('w2459: the portal keeps an account id and a display name only; loginusers.vdf gives the persona, never the login name', () => {
  assert.deepEqual(sanitizeSteamClient({ checkedAt: AT, installed: true, running: true, accountId: 7155839, persona: 'Lothsahn', AccountName: 'secret-login', token: 'x' }), LOTH);
  assert.equal(sanitizeSteamClient({ installed: true }), undefined, 'no checkedAt: not a report');
  assert.equal(sanitizeSteamClient({ checkedAt: AT, installed: true, running: true, accountId: -4 })!.accountId, undefined);
  const vdf = `"users"\n{\n\t"76561197967421567"\n\t{\n\t\t"AccountName"\t\t"secret-login"\n\t\t"PersonaName"\t\t"Lothsahn"\n\t\t"WantsOfflineMode"\t\t"0"\n\t}\n\t"76561197961500295"\n\t{\n\t\t"AccountName"\t\t"other"\n\t\t"PersonaName"\t\t"slims"\n\t\t"WantsOfflineMode"\t\t"1"\n\t}\n}\n`;
  assert.equal((parseVdf(vdf).users as Record<string, Record<string, string>>)['76561197967421567'].PersonaName, 'Lothsahn');
  assert.deepEqual(loginUserOf(vdf, 7155839), { persona: 'Lothsahn' });
  assert.deepEqual(loginUserOf(vdf, 1234567), { persona: 'slims', offline: true });
  assert.ok(!JSON.stringify(loginUserOf(vdf, 7155839)).includes('secret-login'));
  assert.match(steamLacks('beast', { ...SLIMS, offline: true }) ?? '', /offline mode/);
  assert.equal(steamLabel(LOTH), 'Lothsahn (signed in)');
  assert.equal(steamLabel(undefined), 'not reported yet (an older daemon)');
});

const fake = (o: { platform: NodeJS.Platform; files?: Record<string, string>; reg?: Record<string, string>; procs?: string }): SteamClientDeps & { ran: string[] } => {
  const ran: string[] = [];
  const norm = (f: string) => f.replace(/\\/g, '/');
  return {
    ran,
    platform: o.platform,
    home: '/home/ben',
    now: () => new Date(AT),
    exists: async (f) => Object.keys(o.files ?? {}).some((k) => k === norm(f) || k.startsWith(`${norm(f)}/`)),
    read: async (f) => o.files?.[norm(f)],
    run: async (cmd, args) => {
      ran.push([cmd, ...args].join(' '));
      if (cmd === 'reg') {
        const key = args[1];
        const v = o.reg?.[key];
        if (v === undefined) return { code: 1, stdout: '', stderr: 'not found' };
        return { code: 0, stdout: args[3] ? `\r\n${key}\r\n    ${args[3]}    ${v}\r\n` : `\r\n${key}\r\n${v}\r\n`, stderr: '' };
      }
      return { code: o.procs ? 0 : 1, stdout: o.procs ?? '', stderr: '' };
    },
  } as SteamClientDeps & { ran: string[] };
};
const USERS = `"users" { "76561197967421567" { "AccountName" "secret-login" "PersonaName" "Lothsahn" "WantsOfflineMode" "0" } }`;

test('w2459: readSteamClient on Windows reads only the Steam keys and its own folder: signed in, signed out, not installed', async () => {
  const signed = fake({
    platform: 'win32',
    reg: {
      'HKCU\\Software\\Valve\\Steam': 'REG_SZ    c:/games/steam',
      'HKCU\\Software\\Valve\\Steam\\ActiveProcess': '    ActiveUser    REG_DWORD    0x6d307f\r\n    pid    REG_DWORD    0x25b4',
    },
    files: { 'c:/games/steam/steam.exe': '', 'c:/games/steam/config/loginusers.vdf': USERS },
    procs: '"steam.exe","9652","Console","1","120,000 K"\r\n',
  });
  assert.deepEqual(await readSteamClient(signed), LOTH);
  assert.deepEqual(signed.ran, [
    'reg query HKCU\\Software\\Valve\\Steam /v SteamPath',
    'reg query HKCU\\Software\\Valve\\Steam\\ActiveProcess',
    'tasklist /FI PID eq 9652 /NH /FO CSV',
  ], 'no drive is scanned: three Steam-only commands');
  const out = fake({
    platform: 'win32',
    reg: {
      'HKCU\\Software\\Valve\\Steam': 'REG_SZ    c:/games/steam',
      'HKCU\\Software\\Valve\\Steam\\ActiveProcess': '    ActiveUser    REG_DWORD    0x0\r\n    pid    REG_DWORD    0x25b4',
    },
    files: { 'c:/games/steam/steam.exe': '' },
    procs: '"steam.exe","9652","Console","1","120,000 K"\r\n',
  });
  assert.deepEqual(await readSteamClient(out), OUT);
  assert.deepEqual(await readSteamClient(fake({ platform: 'win32' })), NONE, 'biscuit-like: no Steam key');
  const stopped = fake({ platform: 'win32', reg: { 'HKCU\\Software\\Valve\\Steam': 'REG_SZ    c:/games/steam' }, files: { 'c:/games/steam/steam.exe': '' }, procs: 'INFO: No tasks are running which match the specified criteria.' });
  assert.deepEqual(await readSteamClient(stopped), { checkedAt: AT, installed: true, running: false });
});

test('w10717: readSteamClient on Windows treats stale ActiveProcess (dead, missing, or reused pid) as not running and placement excludes it', async () => {
  const baseReg = { 'HKCU\\Software\\Valve\\Steam': 'REG_SZ    c:/games/steam' };
  const files = { 'c:/games/steam/steam.exe': '', 'c:/games/steam/config/loginusers.vdf': USERS };
  const NOT_RUNNING: SteamClient = { checkedAt: AT, installed: true, running: false };

  // Dead PID (BEAST on 2026-12-23: ActiveUser set, pid 58996 no longer running).
  const dead = fake({
    platform: 'win32',
    reg: { ...baseReg, 'HKCU\\Software\\Valve\\Steam\\ActiveProcess': '    ActiveUser    REG_DWORD    0x6d307f\r\n    pid    REG_DWORD    0xe674' },
    files,
    procs: 'INFO: No tasks are running which match the specified criteria.\r\n',
  });
  const deadRes = await readSteamClient(dead);
  assert.deepEqual(deadRes, NOT_RUNNING);
  assert.equal(steamLabel(deadRes), 'installed, not running');
  assert.equal(steamSignedIn(deadRes), false);

  // PID reused by another program (notepad.exe or orphaned steamwebhelper.exe).
  for (const reusedProc of [
    '"notepad.exe","58996","Console","1","12,000 K"\r\n',
    '"steamwebhelper.exe","58996","Console","1","80,000 K"\r\n',
  ]) {
    const reused = fake({
      platform: 'win32',
      reg: { ...baseReg, 'HKCU\\Software\\Valve\\Steam\\ActiveProcess': '    ActiveUser    REG_DWORD    0x6d307f\r\n    pid    REG_DWORD    0xe674' },
      files,
      procs: reusedProc,
    });
    const res = await readSteamClient(reused);
    assert.deepEqual(res, NOT_RUNNING, reusedProc);
    assert.equal(steamSignedIn(res), false);
  }

  // Missing pid or pid=0 in ActiveProcess with stale ActiveUser.
  for (const actVal of ['    ActiveUser    REG_DWORD    0x6d307f', '    ActiveUser    REG_DWORD    0x6d307f\r\n    pid    REG_DWORD    0x0']) {
    const missing = fake({ platform: 'win32', reg: { ...baseReg, 'HKCU\\Software\\Valve\\Steam\\ActiveProcess': actVal }, files, procs: '"steam.exe","9652","Console","1","120,000 K"\r\n' });
    assert.deepEqual(await readSteamClient(missing), NOT_RUNNING);
    assert.equal(missing.ran.length, 2, 'no tasklist needed when ActiveProcess has no live pid');
  }

  // Placement and queue reason: beast with stale ActiveProcess is not counted and says Steam is not running there.
  const oneLeg = work({ legs: 1, steam: 'live Steam hosting check' });
  const fit: Record<string, RoomFit> = { beast: { platform: 'win32', steam: deadRes } };
  assert.match(unfitWhy(oneLeg, 'beast', fit) ?? '', /^beast's Steam client is not running, and its pair run needs Steam/);
  assert.ok(pairRoom(oneLeg, ['beast'], fit).short);
  assert.match(steamPairShort(oneLeg.pair, [{ id: 'beast', platform: 'win32', steam: deadRes }]) ?? '', /beast's Steam client is not running/);
  const r = roomForWork({ game: ['beast'], agent: ['beast'], held: [], detail: {}, fit }, { ...oneLeg, priority: 'normal' });
  assert.deepEqual(r.ids, []);
  assert.ok(r.unfit.some((u) => u.id === 'beast' && /beast's Steam client is not running/.test(u.why)));
});

test('w10717: readSteamClient on macOS and Linux verifies ActiveProcess pid against live steam process', async () => {
  const NOT_RUNNING: SteamClient = { checkedAt: AT, installed: true, running: false };
  for (const [platform, regPath, usersPath] of [
    ['darwin', '/home/ben/Library/Application Support/Steam/registry.vdf', '/home/ben/Library/Application Support/Steam/config/loginusers.vdf'],
    ['linux', '/home/ben/.steam/registry.vdf', '/home/ben/.steam/steam/config/loginusers.vdf'],
  ] as const) {
    const regWithPid = (uid: number, pid: number) => `"Registry" { "HKCU" { "Software" { "Valve" { "Steam" { "ActiveProcess" { "ActiveUser" "${uid}" "pid" "${pid}" } } } } } }`;
    // Live signed in.
    assert.deepEqual(
      await readSteamClient(fake({ platform, files: { [regPath]: regWithPid(7155839, 4242), [usersPath]: USERS }, procs: '4242\n' })),
      LOTH,
      `${platform} live signed in`,
    );
    // Live signed out (ActiveUser 0).
    assert.deepEqual(
      await readSteamClient(fake({ platform, files: { [regPath]: regWithPid(0, 4242), [usersPath]: USERS }, procs: '4242\n' })),
      OUT,
      `${platform} live signed out`,
    );
    // Dead PID (no steam process running).
    assert.deepEqual(
      await readSteamClient(fake({ platform, files: { [regPath]: regWithPid(7155839, 58996), [usersPath]: USERS }, procs: '' })),
      NOT_RUNNING,
      `${platform} dead pid`,
    );
    // PID reused by another non-Steam program: pgrep -x steam/steam_osx returns nothing -> not running.
    assert.deepEqual(
      await readSteamClient(fake({ platform, files: { [regPath]: regWithPid(7155839, 58996), [usersPath]: USERS } })),
      NOT_RUNNING,
      `${platform} pid reused by non-steam program`,
    );
    // Stale ActiveProcess pid while a fresh Steam runs under a different PID -> running, signed out (never trusts stale ActiveUser).
    assert.deepEqual(
      await readSteamClient(fake({ platform, files: { [regPath]: regWithPid(7155839, 58996), [usersPath]: USERS }, procs: '4242\n' })),
      OUT,
      `${platform} stale pid with different live steam pid`,
    );
  }
});

test('w2459: readSteamClient on Linux reads registry.vdf and pgrep', async () => {
  const reg = `"Registry" { "HKCU" { "Software" { "Valve" { "Steam" { "ActiveProcess" { "ActiveUser" "7155839" } } } } } }`;
  const linux = fake({ platform: 'linux', files: { '/home/ben/.steam/registry.vdf': reg, '/home/ben/.steam/steam/config/loginusers.vdf': USERS }, procs: '4242\n' });
  assert.deepEqual(await readSteamClient(linux), LOTH);
  assert.deepEqual(await readSteamClient(fake({ platform: 'linux' })), NONE);
});

test('w2459: request_pair reads a Steam need from a lobby or a Steam join, not from a bare "Steam" branch name', () => {
  assert.ok(mentionsSteam('lobby browser on PR #2757'));
  assert.ok(mentionsSteam('', 'leg 2 joins the host through a Steam invite'));
  assert.ok(mentionsSteam('SteamMatchmaking callbacks fire on both legs'));
  assert.ok(!mentionsSteam('MP-lowore-pin-pair on PR #2340', 'Run it on the build the Steam development branch carries; join over the direct address.'));
});

// w2459 (lothsahn, 2026-10-28): w2460's rerun 2 put its host leg on m5, signed in to Steam but with its screen locked, where
// the game's menus take no clicks.
test("w2459: a pair that clicks the game's menus (every Steam pair) never goes behind a locked screen; one that clicks none still does", () => {
  const SLIMS2 = on(7654321, 'slims2');
  const fit: Record<string, RoomFit> = {
    beast: { platform: 'win32', steam: SLIMS, desktop: { checkedAt: AT } },
    lothdesktop: { platform: 'win32', steam: LOTH, desktop: { checkedAt: AT, locked: true } },
    m5: { platform: 'darwin', steam: SLIMS2, desktop: { checkedAt: AT, locked: true } },
    lothlaptop: { platform: 'win32', steam: SLIMS2, desktop: { checkedAt: AT, away: true } },
    m3: { platform: 'darwin', steam: LOTH },
  };
  assert.match(unfitWhy(work(), 'm5', fit) ?? '', /^m5's screen is locked, and its pair run clicks the game's menus \(its Steam lobby\), which take no clicks there/);
  assert.match(unfitWhy(work(), 'lothlaptop', fit) ?? '', /^lothlaptop's console is another user's session/);
  assert.equal(unfitWhy(work(), 'm3', fit), undefined, 'a daemon that reports no session (an older one, Linux) locks nothing out');
  const menus: WorkPair = { legs: 2, menus: 'the title menu' };
  assert.match(unfitWhy(work(menus), 'm5', fit) ?? '', /^m5's screen is locked, and its pair run clicks the game's menus \(the title menu\)/);
  assert.equal(unfitWhy(work({ legs: 2 }), 'm5', fit), undefined, 'a headless pair still goes on a locked Mac');
  assert.deepEqual(pairRoom(work(), ['lothdesktop', 'm5', 'beast', 'm3'], fit).pick?.sort(), ['beast', 'm3']);
  assert.ok(pairRoom(work(), ['lothdesktop', 'm5', 'beast'], fit).short, 'one unlocked Steam computer is short');
  assert.match(pairText(STEAM), /each screen unlocked/);
  assert.ok(mentionsMenus('Click Load in the title menu') && mentionsMenus('host a lobby') && !mentionsMenus('headless soak, -ffSoloQuitAfterSeconds 600'));
});

test('w2459: readDesktopSession asks macOS for its session and Windows whether its lock screen runs; nothing else', async () => {
  const mac = (out: string) => fake({ platform: 'darwin', procs: out });
  assert.deepEqual(await readDesktopSession(mac('{"locked":true,"onConsole":true}')), { checkedAt: AT, locked: true });
  assert.deepEqual(await readDesktopSession(mac('{"locked":false,"onConsole":false}')), { checkedAt: AT, away: true });
  assert.deepEqual(await readDesktopSession(mac('{"locked":false,"onConsole":true,"displayAsleep":false}')), { checkedAt: AT });
  assert.equal(await readDesktopSession(mac('{}')), undefined, 'unreadable: unknown');
  const m = mac('{"locked":true}');
  await readDesktopSession(m);
  assert.match(m.ran[0], /^osascript -l JavaScript -e .*CGSessionCopyCurrentDictionary/s);
  const win = fake({ platform: 'win32', procs: '"LogonUI.exe","1234","Console","1","40,000 K"\r\n' });
  assert.deepEqual(await readDesktopSession(win), { checkedAt: AT, locked: true });
  assert.deepEqual(win.ran, ['tasklist /FI IMAGENAME eq LogonUI.exe /NH /FO CSV']);
  assert.deepEqual(await readDesktopSession(fake({ platform: 'win32', procs: 'INFO: No tasks are running which match the specified criteria.' })), { checkedAt: AT });
  assert.deepEqual(await readDesktopSession(fake({ platform: 'linux', procs: '1' }), { uid: 1000, env: {} }), { checkedAt: AT, via: 'none' }, 'w6311: Linux reads its lock; unreadable is via none');
  assert.deepEqual(sanitizeDesktop({ checkedAt: AT, locked: true, name: 'x' }), { checkedAt: AT, locked: true });
  assert.equal(desktopLacks('m5', undefined), undefined);
});

// BEAST's connection_log.txt as w2461 read it (2026-10-28), and LothDesktop's own as measured that morning.
const BEAST_LOG = [
  "[2026-10-25 09:10:02] [Logged On, 4, 7] [U:1:1234567] RecvMsgClientLogOnResponse() : processing complete",
  "[2026-10-25 14:03:15] [Logged On, 4, 7] [U:1:1234567] RecvMsgClientLoggedOff('Logged In Elsewhere')",
  "[2026-10-25 14:03:15] [Logged Off, 4, 7] [U:1:1234567] not auto reconnecting",
  "[2026-10-28 02:58:40] [Logging On, 4, 7] [U:1:1234567] RecvMsgClientLogOnResponse() : [U:1:1234567] 'Try another CM'",
  "[2026-10-28 02:59:11] [Logging On, 4, 7] [U:1:1234567] RecvMsgClientLogOnResponse() : [U:1:1234567] 'Try another CM'",
].join('\r\n');
const LOTH_LOG = [
  "[2026-10-28 04:02:59] [Connected, 4, 7] [U:1:7155839] Logging on [U:1:7155839]",
  "[2026-10-28 04:02:59] [Logging On, 4, 7] [U:1:7155839] RecvMsgClientLogOnResponse() : [U:1:7155839] 'OK'",
  "[2026-10-28 04:02:59] [Logged On, 4, 7] [U:1:7155839] RecvMsgClientLogOnResponse() : processing complete",
  "[2026-10-28 05:02:59] CClientJobGetClientUpdateHosts: cached copy new expiration: Fri Oct 30 15:05:31 2026",
].join('\r\n');

test("w2459: a running Steam whose connection log says it is not connected (w2461: BEAST, 'Logged In Elsewhere') counts as not signed in", async () => {
  assert.equal(steamConnection(LOTH_LOG), undefined);
  // w4638: a kick by another sign-in says so, in UTC (BEAST's stamps here read as UTC), not a count of 'Try another CM'.
  assert.equal(steamConnection(BEAST_LOG, { utc: (t) => `${t}Z` }), 'kicked by another sign-in at 2026-10-25 14:03:15Z; needs a person to reconnect');
  assert.equal(steamConnection(''), undefined, 'no log: unknown, the registry decides');
  assert.equal(steamConnection(`${BEAST_LOG}\n${LOTH_LOG}`), undefined, 'a later OK clears it');
  const beast = fake({
    platform: 'win32',
    reg: {
      'HKCU\\Software\\Valve\\Steam': 'REG_SZ    c:/games/steam',
      'HKCU\\Software\\Valve\\Steam\\ActiveProcess': '    ActiveUser    REG_DWORD    0x12d687\r\n    pid    REG_DWORD    0x2644',
    },
    files: { 'c:/games/steam/steam.exe': '', 'c:/games/steam/logs/connection_log.txt': BEAST_LOG },
    procs: '"steam.exe","9796","Console","1","120,000 K"\r\n',
  });
  const s = await readSteamClient(beast);  assert.match(s.notConnected ?? '', /^kicked by another sign-in at /);
  assert.equal(steamSignedIn(s), false);
  assert.match(steamLacks('beast', s) ?? '', /^beast's Steam client is not connected to Steam: kicked by another sign-in at /);
  assert.match(unfitWhy(work(), 'beast', { beast: { platform: 'win32', steam: s } }) ?? '', /not connected to Steam/);
  assert.deepEqual(sanitizeSteamClient(s), s);
});
