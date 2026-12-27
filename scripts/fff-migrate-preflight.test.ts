// fffctl migrate --cut-over's preflight (scripts/fff-migrate.ts, w5716, w5771): which daemon links it refuses under
// machineLinkTailnet enforce. Linux only, with pwsh; the synthetic BEAST and VM are in fff-migrate.world.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { migration, skip, treeHash, world } from './fff-migrate.world.ts';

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
