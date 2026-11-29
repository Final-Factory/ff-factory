import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEARTBEAT_MS, LicenseHeal, MIN_AGE_MS, SAY_AGAIN_MS, isHub, isLicensingClient, judge, licenseHealMode, namedPipe, parseEtime, parsePs, parseSs, type HealProc, type LicenseHealDeps, type LicenseHealMode, type UnixSock } from '../machine/licenseHeal.ts';

/**
 * w6902: biscuit's systemd-tmpfiles clean-up removed /tmp/Unity-LicenseClient-ben-ryding.sock 15 days after Unity Hub
 * started the licensing client, which kept listening on the unlinked socket, and every Unity build failed until the ops
 * worker ended the client by hand (w6892). These tests give the check a made-up machine; no real process is touched.
 */

const SOCK = '/tmp/Unity-LicenseClient-ben-ryding.sock';
const NOTE = '/tmp/Unity-LicenseClient-ben-ryding-notifications.sock';
const HUB: HealProc = { pid: 3073994, ppid: 1, ageSec: 15 * 86400, cmd: '/opt/unityhub/unityhub-bin --no-sandbox' };
const CLIENT: HealProc = { pid: 3074474, ppid: 3073994, ageSec: 15 * 86400, cmd: '/usr/lib/unityhub/UnityLicensingClient_V1/Unity.Licensing.Client --namedPipe Unity-LicenseClient-ben-ryding --cloudEnvironment production' };
const EDITOR: HealProc = { pid: 4000, ppid: 1, ageSec: 3600, cmd: '/home/ben-ryding/Unity/Hub/Editor/6000.3.19f1/Editor/Unity -batchmode -projectPath /x' };
/** The client listening on both sockets, as `ss -xapn` showed it on biscuit after the files were gone. */
const LISTEN: UnixSock[] = [
  { state: 'LISTEN', local: SOCK, inode: 100, peerInode: 0, pids: [CLIENT.pid] },
  { state: 'LISTEN', local: NOTE, inode: 101, peerInode: 0, pids: [CLIENT.pid] },
];
/** A connection to the client from `pid` (the client's accepted end carries the path; the other end is unnamed). */
const conn = (pid: number, n: number): UnixSock[] => [
  { state: 'ESTAB', local: SOCK, inode: 200 + n, peerInode: 300 + n, pids: [CLIENT.pid] },
  { state: 'ESTAB', local: '*', inode: 300 + n, peerInode: 200 + n, pids: [pid] },
];

type World = { procs: HealProc[]; socks: UnixSock[] | string; files: Map<string, 'socket' | 'other'>; termed: number[]; dead: Set<number>; lines: string[]; t: number; psCalls: number; respawn?: boolean };
function deps(w: World, mode: LicenseHealMode, platform: NodeJS.Platform = 'linux'): LicenseHealDeps {
  return {
    platform,
    mode: () => mode,
    procs: async () => {
      w.psCalls++;
      return w.procs.filter((p) => !w.dead.has(p.pid));
    },
    sockets: async () => w.socks,
    stat: (p) => w.files.get(p) ?? 'missing',
    term: async (pid) => {
      w.termed.push(pid);
      w.dead.add(pid);
      if (w.respawn) {
        // Hub starts a fresh client, which binds both sockets again (measured on biscuit at 01:07Z)
        w.procs.push({ ...CLIENT, pid: 3152450, ageSec: 1 });
        w.files.set(SOCK, 'socket');
        w.files.set(NOTE, 'socket');
      }
      return undefined;
    },
    alive: (pid) => !w.dead.has(pid),
    sleep: async (ms) => void (w.t += ms),
    now: () => w.t,
    log: (line) => w.lines.push(line),
  };
}
const world = (over: Partial<World> = {}): World => ({ procs: [HUB, CLIENT, EDITOR], socks: [...LISTEN], files: new Map(), termed: [], dead: new Set(), lines: [], t: 1_000_000, psCalls: 0, ...over });

test('w6902: parsers read ps etime, ss -xapn lines and the client command line', () => {
  assert.equal(parseEtime('15-19:13:31'), ((15 * 24 + 19) * 60 + 13) * 60 + 31);
  assert.equal(parseEtime('00:41'), 41);
  assert.equal(parseEtime('1:02:03'), 3723);
  assert.equal(parseEtime('junk'), undefined);
  const ps = parsePs(`3074474 3073994 15-19:13:31 ${CLIENT.cmd}\n   12     1    00:05 /bin/bash -l\n`);
  assert.deepEqual(ps[0], { pid: 3074474, ppid: 3073994, ageSec: parseEtime('15-19:13:31'), cmd: CLIENT.cmd });
  assert.equal(ps[1].pid, 12);
  const ss = parseSs(
    [
      'Netid State  Recv-Q Send-Q Local Address:Port                        Peer Address:Port Process',
      `u_str LISTEN 0      4096   ${SOCK} 81234 * 0 users:(("Unity.Licensin",pid=3074474,fd=30))`,
      `u_str ESTAB  0      0      ${SOCK} 81240 * 81239 users:(("Unity.Licensin",pid=3074474,fd=31))`,
      'u_str ESTAB  0      0      * 81239 * 81240 users:(("Unity",pid=4000,fd=40),("Unity",pid=4001,fd=41))',
      'u_dgr UNCONN 0      0      /run/user/1000/a path with spaces 77 * 0',
    ].join('\n'),
  );
  assert.deepEqual(ss[0], { state: 'LISTEN', local: SOCK, inode: 81234, peerInode: 0, pids: [3074474] });
  assert.deepEqual(ss[2], { state: 'ESTAB', local: '*', inode: 81239, peerInode: 81240, pids: [4000, 4001] });
  assert.equal(ss[3].local, '/run/user/1000/a path with spaces');
  assert.equal(namedPipe(CLIENT.cmd), 'Unity-LicenseClient-ben-ryding');
  assert.equal(namedPipe('Unity.Licensing.Client --namedPipe=Unity-LicenseClient-u'), 'Unity-LicenseClient-u');
  assert.equal(namedPipe('Unity.Licensing.Client --namedPipe ../../etc/x'), undefined, 'only a plain name maps to a socket path');
  assert.ok(isLicensingClient(CLIENT.cmd));
  assert.ok(isLicensingClient('"C:\\Unity\\Data\\Resources\\Licensing\\Client\\Unity.Licensing.Client.exe" --namedPipe x'));
  assert.ok(!isLicensingClient('/bin/grep Unity.Licensing.Client'));
  assert.ok(isHub(HUB.cmd));
  assert.ok(!isHub(EDITOR.cmd));
});

test('w6902: licenseHealMode is enforce by default on a real daemon, off in tests, warn and off as set, an unknown value warn', () => {
  assert.equal(licenseHealMode(false, 'enforce'), 'off');
  assert.equal(licenseHealMode(false), 'off');
  assert.equal(licenseHealMode(true), 'enforce');
  assert.equal(licenseHealMode(true, null), 'enforce');
  assert.equal(licenseHealMode(true, 'warn'), 'warn');
  assert.equal(licenseHealMode(true, 'enforce'), 'enforce');
  assert.equal(licenseHealMode(true, 'off'), 'off');
  assert.equal(licenseHealMode(true, 'nonsense'), 'warn');
});

test('w6902: judge: the orphan of biscuit is found, a client with its socket is healthy', () => {
  const missing = () => 'missing' as const;
  assert.deepEqual(
    judge('linux', [HUB, CLIENT], LISTEN, missing).map((v) => [v.pid, v.kind, v.sock]),
    [[CLIENT.pid, 'orphan', SOCK]],
  );
  assert.equal(judge('linux', [HUB, CLIENT], LISTEN, (p) => (p === SOCK ? 'socket' : 'missing'))[0].kind, 'healthy');
  assert.deepEqual(judge('linux', [HUB, EDITOR], LISTEN, missing), [], 'no client: nothing to judge');
});

test('w6902: judge: anything it cannot settle is left alone (doubt or defer), never an orphan', () => {
  const missing = () => 'missing' as const;
  const kind = (procs: HealProc[], socks: UnixSock[] | string, stat: (p: string) => 'socket' | 'missing' | 'other' = missing, platform: NodeJS.Platform = 'linux') => judge(platform, procs, socks, stat)[0];
  assert.equal(kind([HUB, CLIENT], 'ss failed (127): not found').kind, 'doubt', 'the socket table could not be read');
  assert.equal(kind([HUB, CLIENT], []).kind, 'doubt', 'not seen listening on the path');
  assert.equal(kind([HUB, CLIENT], [{ ...LISTEN[0], pids: [999] }]).kind, 'doubt', 'another process listens there');
  assert.equal(kind([HUB, { ...CLIENT, cmd: '/usr/lib/unityhub/UnityLicensingClient_V1/Unity.Licensing.Client' }], LISTEN).kind, 'doubt', 'no --namedPipe');
  assert.equal(kind([HUB, CLIENT], LISTEN, () => 'other').kind, 'doubt', 'a file that is no socket at the path');
  assert.equal(kind([HUB, { ...CLIENT, ageSec: MIN_AGE_MS / 1000 - 1 }], LISTEN).kind, 'defer', 'just started');
  assert.equal(kind([HUB, { ...CLIENT, ageSec: undefined }], LISTEN).kind, 'defer', 'age unknown');
  const ed = kind([HUB, CLIENT, EDITOR], [...LISTEN, ...conn(EDITOR.pid, 1)]);
  assert.equal(ed.kind, 'defer', 'an editor still connected to it');
  assert.match(ed.why, /pid 4000 \(Unity\) is still connected/);
  assert.equal(kind([HUB, CLIENT], [...LISTEN, ...conn(HUB.pid, 1), ...conn(CLIENT.pid, 2)]).kind, 'orphan', "Hub's and its own connections do not hold it");
  assert.equal(kind([HUB, CLIENT], LISTEN, missing, 'darwin').kind, 'doubt', 'macOS: only said');
  // w6908 review: an editor that started its own client and still uses it holds it, though it is the client's parent
  const own = { ...CLIENT, ppid: EDITOR.pid, cmd: CLIENT.cmd.replace('/usr/lib/unityhub/UnityLicensingClient_V1', '/home/ben-ryding/Unity/Hub/Editor/6000.3.19f1/Editor/Data/Resources/Licensing/Client') };
  assert.equal(kind([HUB, own, EDITOR], [...LISTEN, ...conn(EDITOR.pid, 1)]).kind, 'defer', 'its parent editor is still connected');
  assert.equal(kind([HUB, own, EDITOR], LISTEN).kind, 'orphan', 'its parent editor no longer connected');
  // w6908 review: a connection whose peer ss cannot tie to a pid (another user's, or not listed) holds it
  const [mine, theirs] = conn(EDITOR.pid, 1);
  const unknown = kind([HUB, CLIENT], [...LISTEN, mine, { ...theirs, pids: [] }]);
  assert.equal(unknown.kind, 'defer', 'the peer end shows no pid');
  assert.match(unknown.why, /1 connection to it has a peer ss cannot tie to a process/);
  assert.equal(kind([HUB, CLIENT], [...LISTEN, mine]).kind, 'defer', 'the peer end is not in the table');
});

test('w6902: enforce ends the orphan with SIGTERM, Hub starts a fresh client, and the log says so', async () => {
  const w = world({ respawn: true });
  const out = await new LicenseHeal(deps(w, 'enforce')).tick();
  assert.deepEqual(out.map((v) => v.kind), ['orphan']);
  assert.deepEqual(w.termed, [CLIENT.pid]);
  assert.match(w.lines.join('\n'), /looked \(periodic\): pid 3074474 orphan \(\/tmp\/Unity-LicenseClient-ben-ryding\.sock\) \(w6902, enforce\)/);
  assert.match(w.lines.join('\n'), /restarting Unity licensing client pid 3074474 \(periodic\): it listens on \/tmp\/Unity-LicenseClient-ben-ryding\.sock, which is gone .*Unity Hub \(pid 3073994, its parent\) starts a fresh one/);
  assert.match(w.lines.at(-1)!, /pid 3074474 ended; \/tmp\/Unity-LicenseClient-ben-ryding\.sock is back \(client pid 3152450\)/);
});

test('w6902: a healthy client is left alone in enforce mode', async () => {
  const w = world({ files: new Map([[SOCK, 'socket'], [NOTE, 'socket']]) });
  const out = await new LicenseHeal(deps(w, 'enforce')).tick();
  assert.deepEqual(out.map((v) => v.kind), ['healthy']);
  assert.deepEqual(w.termed, []);
  assert.deepEqual(w.lines, ['license heal: looked (periodic): pid 3074474 healthy (/tmp/Unity-LicenseClient-ben-ryding.sock) (w6902, enforce)']);
});

test('w6902: warn mode only says "would restart", once an hour per client; off does nothing', async () => {
  const w = world();
  const heal = new LicenseHeal(deps(w, 'warn'));
  await heal.tick();
  assert.deepEqual(w.termed, []);
  assert.equal(w.lines.length, 2);
  assert.match(w.lines[1], /^license heal: would restart Unity licensing client pid 3074474 \(periodic\): it listens on .*enforce would end it with SIGTERM and Unity Hub \(pid 3073994, its parent\) would start a fresh one \(w6902, warn: licenseClientHeal "enforce" in daemon.json ends it\)$/);
  await heal.preflight('an editor start in sandbox slot2');
  assert.equal(w.lines.length, 2, 'the same finding is not said again within the hour, nor the same summary');
  w.t += SAY_AGAIN_MS;
  await heal.preflight('an editor start in sandbox slot2');
  assert.match(w.lines.at(-1)!, /would restart .*\(before an editor start in sandbox slot2\)/);
  const off = world();
  assert.deepEqual(await new LicenseHeal(deps(off, 'off')).tick(), []);
  assert.deepEqual([off.lines, off.termed, off.psCalls], [[], [], 0]);
});

test('w6902: enforce leaves alone a client an editor is still connected to, and one whose socket came back', async () => {
  const w = world({ socks: [...LISTEN, ...conn(EDITOR.pid, 1)] });
  await new LicenseHeal(deps(w, 'enforce')).tick();
  assert.deepEqual(w.termed, []);
  assert.match(w.lines.join('\n'), /pid 3074474 left alone \(periodic\): its socket is gone, but pid 4000 \(Unity\) is still connected/);
  // the file reappears between the look and the end (another client took the name): it is not ended
  const back = world();
  const d = deps(back, 'enforce');
  let looks = 0;
  d.stat = (p) => (p === SOCK && looks++ > 0 ? 'socket' : 'missing');
  await new LicenseHeal(d).tick();
  assert.deepEqual(back.termed, []);
  assert.match(back.lines.at(-1)!, /left alone \(periodic\): its socket .* is back/);
});

test('w6902: enforce re-reads the pid right before SIGTERM and leaves it alone if it is no longer that client', async () => {
  for (const later of [[HUB, { ...CLIENT, cmd: '/usr/bin/sleep 600' }], [HUB]] as HealProc[][]) {
    const w = world();
    const d = deps(w, 'enforce');
    d.procs = async () => (w.psCalls++ === 0 ? [HUB, CLIENT, EDITOR] : later);
    await new LicenseHeal(d).tick();
    assert.deepEqual(w.termed, [], 'no SIGTERM');
    assert.match(w.lines.join('\n'), /pid 3074474 left alone \(periodic\): (that pid is no longer the client serving \/tmp\/Unity-LicenseClient-ben-ryding\.sock|it has ended)/);
  }
});

test('w6902: enforce never sends SIGKILL; a client that outlives SIGTERM is said', async () => {
  const w = world();
  const d = deps(w, 'enforce');
  d.term = async (pid) => void w.termed.push(pid);
  await new LicenseHeal(d).tick();
  assert.deepEqual(w.termed, [CLIENT.pid]);
  assert.match(w.lines.at(-1)!, /WARNING: Unity licensing client pid 3074474 still runs 10 s after SIGTERM; left to end by itself \(no SIGKILL\)/);
});

test('w6902: macOS only says a missing socket even in enforce; Windows is a no-op said once', async () => {
  const mac = world();
  await new LicenseHeal(deps(mac, 'enforce', 'darwin')).tick();
  assert.deepEqual(mac.termed, []);
  assert.match(mac.lines.join('\n'), /left alone \(periodic\): its socket is gone, but on darwin nothing here confirms/);
  const win = world();
  const heal = new LicenseHeal(deps(win, 'enforce', 'win32'));
  await heal.tick();
  await heal.preflight('an editor start in sandbox slot1');
  assert.deepEqual([win.termed, win.psCalls, win.lines.length], [[], 0, 1]);
  assert.match(win.lines[0], /Windows: .* named pipe lives in the kernel/);
});

test('w6902: overlapping looks share one; the summary is said again after the heartbeat interval', async () => {
  const w = world({ files: new Map([[SOCK, 'socket']]) });
  const heal = new LicenseHeal(deps(w, 'warn'));
  const [a, b] = [heal.tick(), heal.preflight('a unity-slot grant to "build" (sandbox:slot1)')];
  assert.equal(a, b);
  await a;
  assert.equal(w.psCalls, 1);
  await heal.tick();
  assert.equal(w.lines.length, 1);
  w.t += HEARTBEAT_MS;
  await heal.tick();
  assert.equal(w.lines.length, 2);
  // a failing ps is said and never throws to the caller
  const bad = world();
  const d = deps(bad, 'enforce');
  d.procs = async () => {
    throw new Error('ps failed (1): boom');
  };
  assert.deepEqual(await new LicenseHeal(d).preflight('an editor start in sandbox slot3'), []);
  assert.match(bad.lines[0], /the look \(before an editor start in sandbox slot3\) failed: ps failed \(1\): boom/);
});
