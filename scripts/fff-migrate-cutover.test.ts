// fffctl migrate --cut-over (scripts/fff-migrate.ts, w499): BEAST's portal drains and its daemon follows to the VM.
// Linux only, with pwsh; the synthetic BEAST and VM are in fff-migrate.world.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon, type DaemonConfig } from '../machine/daemon.ts';
import { claudeProjectFolder } from '../server/vmMigration.ts';
import { BEAST_TOKEN, FAKE_TOKEN, PROBES, lanIp, migration, skip, treeHash, until, world } from './fff-migrate.world.ts';

test('fffctl migrate --cut-over: BEAST\'s portal drains, sends its daemon here and stops; the copy starts here for real and the daemon says hello', { skip: skip ?? (lanIp() ? undefined : 'no network address for the daemon to dial'), timeout: 300_000 }, async (t) => {
  const w = await world(t);
  await w.beastPortal.start();
  await w.beastPortal.healthy();
  await w.vmPortal.start();
  await w.vmPortal.healthy();
  // BEAST's own daemon, as on BEAST: dialling BEAST's portal at loopback.
  const daemonDir = path.join(w.base, 'daemon');
  fs.mkdirSync(daemonDir);
  const configFile = path.join(daemonDir, 'daemon.json');
  const dc: DaemonConfig = { portalUrl: `http://127.0.0.1:${w.beastPortal.port}`, id: 'beast', token: w.machineToken, repoPath: w.beastBase, appDir: daemonDir, claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 2, maxEventsFile: null,
    // w5715 enforce mode: a daemon follows a relocate only to a pinned host; the test VM's address is this runner's own,
    // so it is pinned here as a person pins a new portal host before a cut-over (docs/portal-pin.md).
    pinnedPortalHosts: [new URL(w.publicUrl).hostname] };
  fs.writeFileSync(configFile, JSON.stringify(dc, null, 2));
  const daemon = new Daemon({ ...dc, configFile, agentHosts: false }, undefined, PROBES);
  t.after(() => daemon.shutdown());
  daemon.start();
  await until("the daemon at BEAST's portal", () => /machine beast connected/.test(w.beastPortal.log()));

  // w5715 (w5726 finding 1): a target that is not a pinned portal host is refused before anything is copied or drained.
  const beastBefore = treeHash(w.beastRoot + '/scripts');
  const pinned = { pinnedHosts: [new URL(w.publicUrl).hostname] };
  const un = migration(w, 'cut-over');
  assert.equal(await un.cutOver(), 4);
  assert.match(un.report.join('\n'), /refused, nothing on BEAST or here was touched: [\d.]+ is not a pinned portal host .*pass --pinned-host/);
  assert.ok(!fs.existsSync(path.join(w.base, 'schtasks.log')));
  assert.ok(w.beastPortal.child, "BEAST's portal still runs");
  assert.doesNotMatch(w.beastPortal.log(), /drain/);

  // A typed "no" next: nothing on BEAST changes.
  w.sys.answers = ['no'];
  const no = migration(w, 'cut-over', pinned);
  assert.equal(await no.cutOver(), 3);
  assert.match(no.report.join('\n'), /stopped: nothing on BEAST was touched/);
  assert.ok(!fs.existsSync(path.join(w.base, 'schtasks.log')));
  assert.ok(w.beastPortal.child, "BEAST's portal still runs");
  assert.deepEqual(treeHash(w.beastRoot + '/scripts'), beastBefore);

  w.sys.answers = ['CUT OVER'];
  const m = migration(w, 'cut-over', pinned);
  const code = await m.cutOver();
  const report = m.report.join('\n');
  t.diagnostic(report);
  assert.equal(code, 0, `${report}\n--- BEAST:\n${w.beastPortal.log().slice(-2000)}\n--- VM:\n${w.vmPortal.log().slice(-2000)}`);
  assert.match(report, /relocated: beast/);
  assert.match(report, /BEAST portal: stopped/);
  assert.match(report, /connected here: beast/);
  // FFBox's link (w537): the exact commands, from BEAST's URL (its config.json's publicUrl) to this portal's.
  assert.ok(report.includes(`its connector still dials http://127.0.0.1:`), report);
  assert.ok(report.includes(`|"url": "${w.publicUrl}"|' ~/.config/ffbox/config.json`), report);
  assert.match(report, /sh scripts\/06-services\.sh --check +# units differ \.\.\.: fffconnector\.service, and no other/);
  assert.match(report, /sudo sh scripts\/06-services\.sh --install/);
  assert.match(report, /sign in, add the phone app again/);
  assert.deepEqual(fs.readFileSync(path.join(w.base, 'schtasks.log'), 'utf8').trim().split('\n'), ['/Change /TN ffsb-server /DISABLE']);
  assert.ok(!w.beastPortal.child, "BEAST's portal stopped");
  assert.deepEqual(w.beastPortal.exits, [0], 'cleanly');
  assert.match(w.beastPortal.log(), /relocate to http:\/\/[\d.]+:\d+: 1 of 1 connected daemon\(s\) took it/);
  // The daemon follows: daemon.json says so, and it is connected here.
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).portalUrl, w.publicUrl);
  assert.match(w.vmPortal.log(), /machine beast connected/);
  const h = await w.vmPortal.healthy();
  assert.equal(h.dryRun, undefined, 'for real');
  const state = JSON.parse(fs.readFileSync(path.join(w.vm, 'data', 'state.json'), 'utf8'));
  const beast = state.machines.find((x: { id: string }) => x.id === 'beast');
  assert.equal(beast.host, 'rydin@beast');
  // What BEAST's portal wrote at its stop came over (its resume file); its data is otherwise as it was.
  assert.ok(fs.existsSync(path.join(w.vm, 'migrate')));
  assert.ok(fs.existsSync(path.join(w.vm, 'home', '.claude', 'projects', claudeProjectFolder(w.vmBase), 'sdk-disp-1.jsonl')));
  assert.doesNotMatch(report, new RegExp(`${FAKE_TOKEN}|${BEAST_TOKEN}`));
});

test('fffctl migrate --cut-over (w5715, w5726 finding 1): a daemon that refuses the relocate for its pin keeps BEAST\'s portal running', { skip: skip ?? (lanIp() ? undefined : 'no network address for the daemon to dial'), timeout: 300_000 }, async (t) => {
  const w = await world(t);
  await w.beastPortal.start();
  await w.beastPortal.healthy();
  await w.vmPortal.start();
  await w.vmPortal.healthy();
  // BEAST's own daemon, pinning only the built-in hosts: it refuses a relocate to the test VM's address.
  const daemonDir = path.join(w.base, 'daemon');
  fs.mkdirSync(daemonDir);
  const configFile = path.join(daemonDir, 'daemon.json');
  const dc: DaemonConfig = { portalUrl: `http://127.0.0.1:${w.beastPortal.port}`, id: 'beast', token: w.machineToken, repoPath: w.beastBase, appDir: daemonDir, claude: 'no-such-claude', maxSessions: 2, maxEventsFile: null };
  fs.writeFileSync(configFile, JSON.stringify(dc, null, 2));
  const daemon = new Daemon({ ...dc, configFile, agentHosts: false }, undefined, PROBES);
  t.after(() => daemon.shutdown());
  daemon.start();
  await until("the daemon at BEAST's portal", () => /machine beast connected/.test(w.beastPortal.log()));

  // The script is told the host is pinned (as if by hand on every machine), but this daemon does not pin it.
  w.sys.answers = ['CUT OVER'];
  const m = migration(w, 'cut-over', { pinnedHosts: [new URL(w.publicUrl).hostname] });
  const code = await m.cutOver();
  const report = m.report.join('\n');
  t.diagnostic(report);
  assert.equal(code, 1, report);
  assert.match(report, /NOT relocated: beast \([\d.]+ is not a portal host this machine follows/);
  assert.match(report, /beast refused the relocate: [\d.]+ is not a portal host it follows \(w5715\).*Stopping here: BEAST keeps running/);
  assert.doesNotMatch(report, /BEAST portal: stopped|Cut over\./);
  assert.ok(!fs.existsSync(path.join(w.base, 'schtasks.log')), "BEAST's task is not disabled");
  assert.ok(w.beastPortal.child, "BEAST's portal still runs");
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).portalUrl, dc.portalUrl, 'the daemon stays on BEAST');
});

/** BEAST's config.json with machineLinkTailnet unset (enforce, the default since w5575), as a real BEAST's is now. */
function enforceOnBeast(w: Awaited<ReturnType<typeof world>>) {
  const f = path.join(w.beastRoot, 'config.json');
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  delete c.machineLinkTailnet;
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
}

test('fffctl migrate --cut-over (w5716): with machineLinkTailnet on enforce and the daemons sent to a LAN address, it refuses before touching anything', { skip, timeout: 300_000 }, async (t) => {
  const w = await world(t);
  enforceOnBeast(w);
  const beastBefore = treeHash(w.beastRoot + '/scripts');
  const vmCfgBefore = fs.readFileSync(w.vmCfgFile, 'utf8');
  w.sys.answers = ['CUT OVER'];
  // A LAN address as the daemons' new URL, named here so a runner whose own address is a tailnet one changes nothing.
  const lan = 'http://192.168.77.20:8790';
  const m = migration(w, 'cut-over', { publicUrl: lan, pinnedHosts: ['192.168.77.20'] });
  const code = await m.cutOver();
  const report = m.report.join('\n');
  assert.equal(code, 4, report);
  assert.match(report, /refused, nothing on BEAST or here was touched: machineLinkTailnet is unset \(enforce\)/);
  assert.ok(report.includes(lan), report);
  assert.match(report, /set machineLinkTailnet to "warn"/);
  assert.deepEqual(w.sys.answers, ['CUT OVER'], 'it never asked to go on');
  assert.ok(!fs.existsSync(path.join(w.base, 'schtasks.log')), "BEAST's task untouched");
  assert.equal(w.sys.stops, 0, "this VM's portal was never stopped");
  assert.deepEqual(treeHash(w.beastRoot + '/scripts'), beastBefore);
  assert.equal(fs.readFileSync(w.vmCfgFile, 'utf8'), vmCfgBefore, "this portal's config untouched");
});

test('fffctl migrate --cut-over (w5716): with enforce on and the portal behind Tailscale Serve, the preflight lets it go on to the confirmation', { skip, timeout: 300_000 }, async (t) => {
  const w = await world(t);
  enforceOnBeast(w);
  w.sys.funnelState = async () => 'funnel';
  w.sys.answers = ['no'];
  // The daemons are sent through Serve's own name (w5771: the world's default publicUrl is a LAN address).
  const m = migration(w, 'cut-over', { tailscale: true, publicUrl: 'https://fff.tail1234.ts.net', pinnedHosts: ['fff.tail1234.ts.net'] });
  const code = await m.cutOver();
  const report = m.report.join('\n');
  assert.equal(code, 3, report);
  assert.doesNotMatch(report, /refused/);
  assert.match(report, /stopped: nothing on BEAST was touched/);
  assert.deepEqual(w.sys.answers, [], 'it asked to go on');
});

test('fffctl migrate --cut-over (w5771): with enforce on, Serve on is not enough: daemons sent to a LAN address are still refused', { skip, timeout: 300_000 }, async (t) => {
  const w = await world(t);
  enforceOnBeast(w);
  w.sys.funnelState = async () => 'funnel';
  w.sys.answers = ['CUT OVER'];
  const lan = 'http://192.168.77.20:8790';
  const m = migration(w, 'cut-over', { tailscale: true, publicUrl: lan, pinnedHosts: ['192.168.77.20'] });
  const code = await m.cutOver();
  const report = m.report.join('\n');
  assert.equal(code, 4, report);
  assert.match(report, /refused, nothing on BEAST or here was touched/);
  assert.ok(report.includes(lan), report);
  assert.deepEqual(w.sys.answers, ['CUT OVER'], 'it never asked to go on');
  assert.ok(!fs.existsSync(path.join(w.base, 'schtasks.log')), "BEAST's task untouched");
  assert.equal(w.sys.stops, 0, "this VM's portal was never stopped");
});
