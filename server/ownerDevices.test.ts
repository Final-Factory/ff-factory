import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { Auth } from './auth.ts';
import { DEVICE_COOKIE, DEVICE_DECISION_PATH, ownerDeviceApprovalAnswer, DeviceLog, OWNER_DEVICE_APPROVAL_DEFAULT, type DeviceView, type OwnerDeviceApproval } from './devices.ts';
import { OWNER_ONLY_KEYS, SETTABLE_KEYS, normalizeSetting, setAppConfig } from './appConfig.ts';
import { tailnetOnly } from './remoteChat.ts';
import type { Config } from './config.ts';

/** New-device approval for owner logins (w5524 advisory, w7465 enforce; docs/identity.md "Owner device approval"). Off and
 * advisory never refuse or hold an owner's login; enforce holds a new browser outside the tailnet until another approved
 * device approves it, never holds a tailnet login, and can be switched back without a browser (the recovery tests). */

function dataDir(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-owner-devices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
/** A request as Tailscale Serve hands it on: from this machine, with the client's address in X-Forwarded-For; Funnel adds its header. */
const viaFunnel = (cookie?: string) => ({ ip: '127.0.0.1', cookie, headers: { 'x-forwarded-for': '203.0.113.9', 'tailscale-funnel-request': '?1' } });
const viaTailnet = (cookie?: string) => ({ ip: '127.0.0.1', cookie, headers: { 'x-forwarded-for': '100.101.102.103' } });
const req = (o: { ip?: string; cookie?: string; headers?: Record<string, string> } = {}) =>
  ({ socket: { remoteAddress: o.ip ?? '203.0.113.7' }, headers: { 'user-agent': FIREFOX, ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } }) as unknown as http.IncomingMessage;
const cookieOf = (setCookie: string) => setCookie.split(';')[0];
const both = (session: string, device?: string) => [cookieOf(session), device && cookieOf(device)].filter(Boolean).join('; ');

async function setup(t: { after: (fn: () => void) => void }, mode: OwnerDeviceApproval) {
  const dir = dataDir(t);
  const cfg = { mode };
  // The real tailnet test index.ts uses: Funnel's header, or an address outside 100.64.0.0/10, is not the tailnet.
  const a = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => cfg.mode, onTailnet: (r) => tailnetOnly(r) === undefined });
  await a.setUser('ben', 'the owners password', { role: 'owner' });
  await a.setUser('loth', 'the other owners pw', { role: 'owner' });
  a.setGrants('loth', { portal: true }); // w8944: what the migration gave every Final Factory owner
  await a.setUser('cassidy', 'cassidys own password', { role: 'member' });
  const told: DeviceView[] = [];
  a.onDevicePending = (d) => told.push(d);
  return { a, dir, cfg, told };
}

test('the default is advisory, and the CLIs’ Auth (no option) is off', async (t) => {
  assert.equal(OWNER_DEVICE_APPROVAL_DEFAULT, 'advisory');
  const plain = new Auth(dataDir(t), { trustProxy: false });
  await plain.setUser('ben', 'the owners password');
  const r = await plain.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok);
  assert.deepEqual(plain.deviceList(), []);
});

test('off: an owner signs in from anywhere with the password alone; nothing is recorded', async (t) => {
  const { a, told } = await setup(t, 'off');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok);
  assert.ok(r.deviceCookie, 'it is known at its next sign-in (w10947), and nothing is recorded for approval');
  assert.equal(a.user(req({ cookie: cookieOf(r.cookie) })), 'ben');
  assert.deepEqual(a.deviceList(), []);
  assert.deepEqual(a.deviceLogList(), []);
  assert.equal(told.length, 0);
});

test('advisory: a new browser through Funnel is let in, its request waits for the owners, and the log says it would need approval', async (t) => {
  const { a, dir, told } = await setup(t, 'advisory');
  // A wrong password is just that: no request, no log line.
  const wrong = await a.login(req(viaFunnel()), 'ben', 'not the password!!');
  assert.equal(wrong.ok, false);
  assert.deepEqual(a.deviceList(), []);
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok, 'advisory never holds a login');
  assert.ok(r.deviceCookie?.startsWith(`${DEVICE_COOKIE}=`), 'the browser gets its device cookie');
  assert.match(r.deviceCookie!, /HttpOnly/);
  assert.equal(a.user(req({ cookie: cookieOf(r.cookie) })), 'ben');
  const [d] = a.deviceList();
  assert.equal(d.status, 'pending');
  assert.equal(d.advisory, true);
  assert.equal(d.username, 'ben');
  assert.equal(d.ip, '203.0.113.9', 'the client address through the proxy');
  assert.equal(d.label, 'Firefox on Windows');
  assert.equal(told.length, 0, 'no push in advisory: the bar and the log show it');
  const [line] = a.deviceLogList();
  assert.equal(line.outcome, 'would-need-approval');
  assert.equal(line.mode, 'advisory');
  assert.equal(line.device, d.id);
  assert.equal(line.userAgent, FIREFOX);
  // Neither file holds the cookie's value.
  const id = cookieOf(r.deviceCookie!).split('=')[1];
  for (const f of ['devices.json', 'device-log.json']) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(id), f);
  // The same browser again within 30 minutes: let in, one log line still.
  const again = await a.login(req(viaFunnel(cookieOf(r.deviceCookie!))), 'ben', 'the owners password');
  assert.ok(again.ok);
  assert.equal(again.deviceCookie, undefined, 'it already has one');
  assert.equal(a.deviceLogList().length, 1);
  assert.equal(a.deviceList().length, 1);
  // Another owner approves it: from then on it is not logged.
  a.decideDevice(d.id, 'approve', 'loth');
  assert.equal(a.deviceList()[0].advisory, undefined);
  assert.ok((await a.login(req(viaFunnel(cookieOf(r.deviceCookie!))), 'ben', 'the owners password')).ok);
  assert.equal(a.deviceLogList().length, 1);
  // A member is not touched by the owners' setting (deviceApproval stays off here).
  const m = await a.login(req(viaFunnel()), 'cassidy', 'cassidys own password');
  assert.ok(m.ok);
  assert.equal(a.deviceList().length, 1);
});

test('advisory: a denied browser is still let in, logged as one that would be refused', async (t) => {
  const { a } = await setup(t, 'advisory');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok);
  const [d] = a.deviceList();
  a.decideDevice(d.id, 'deny', 'loth');
  assert.equal(a.user(req({ cookie: both(r.cookie, r.deviceCookie) })), undefined, 'deny ends that browser’s session');
  const back = await a.login(req(viaFunnel(cookieOf(r.deviceCookie!))), 'ben', 'the owners password');
  assert.ok(back.ok);
  assert.deepEqual(
    a.deviceLogList().map((e) => e.outcome),
    ['would-be-refused', 'would-need-approval'],
  );
});

test('a brand-new device with no approvals and no device store signs in, and is logged as needing approval', async (t) => {
  const { a, dir, told } = await setup(t, 'advisory');
  assert.ok(!fs.existsSync(path.join(dir, 'devices.json')), 'no approval store yet');
  assert.ok(!fs.existsSync(path.join(dir, 'device-log.json')));
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok, 'a brand-new device is let in');
  assert.equal(a.user(req({ cookie: both(r.cookie, r.deviceCookie) })), 'ben');
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['would-need-approval']);
  assert.equal(told.length, 0, 'no notification is sent for an owner, so none can fail the login');
  // A second owner on a second new browser, at once: let in too.
  assert.ok((await a.login(req(viaFunnel()), 'loth', 'the other owners pw')).ok);
});

test('an owner is let in when the device check itself fails: the store, the log, the setting or a notification', async (t) => {
  const boom = () => { throw new Error('injected'); };
  const warn = console.warn;
  t.after(() => { console.warn = warn; });
  const warned: string[] = [];
  console.warn = (m: string) => { warned.push(String(m)); };
  for (const [what, breakIt] of [
    ['find', (a: Auth) => { a.devices.find = boom; }],
    ['upsert', (a: Auth) => { a.devices.upsert = boom; }],
    ['the log', (a: Auth) => { a.deviceLog.add = boom; }],
    ['a notification', (a: Auth) => { a.onDevicePending = boom; }],
  ] as const) {
    const { a } = await setup(t, 'advisory');
    breakIt(a);
    const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
    assert.ok(r.ok, `let in with ${what} failing`);
    assert.equal(a.user(req({ cookie: cookieOf(r.cookie) })), 'ben', what);
  }
  // The store's file cannot be written (a directory where devices.json should be).
  const { a, dir } = await setup(t, 'advisory');
  fs.mkdirSync(path.join(dir, 'devices.json'));
  assert.ok((await a.login(req(viaFunnel()), 'ben', 'the owners password')).ok, 'let in with the store unwritable');
  // The store's file is garbage.
  const g = await setup(t, 'advisory');
  fs.writeFileSync(path.join(g.dir, 'devices.json'), '{not json');
  fs.writeFileSync(path.join(g.dir, 'device-log.json'), '][');
  assert.ok((await g.a.login(req(viaFunnel()), 'ben', 'the owners password')).ok, 'let in with a corrupt store');
  // The setting's getter throws.
  const s = new Auth(dataDir(t), { trustProxy: true, ownerDeviceApproval: boom, onTailnet: boom });
  await s.setUser('ben', 'the owners password', { role: 'owner' });
  assert.ok((await s.login(req(viaFunnel()), 'ben', 'the owners password')).ok, 'let in with the setting failing');
  assert.ok(warned.some((m) => /owner device check for "ben" .* failed; let in/.test(m)), 'the failure is logged');
});

test('a value the portal does not know (a "strict" written into config.json by hand) is read as advisory and holds nobody', async (t) => {
  const { a } = await setup(t, 'strict' as OwnerDeviceApproval);
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok);
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['would-need-approval']);
});

test('tailnet bypass: over the tailnet the browser is approved by the login and nothing is logged', async (t) => {
  const { a, told } = await setup(t, 'advisory');
  const r = await a.login(req(viaTailnet()), 'ben', 'the owners password');
  assert.ok(r.ok);
  const [d] = a.deviceList();
  assert.equal(d.status, 'approved');
  assert.equal(d.decidedBy, 'tailnet login');
  assert.equal(told.length, 0);
  assert.deepEqual(a.deviceLogList(), []);
  // That browser later comes through Funnel: it is known, so it is not logged.
  assert.ok((await a.login(req(viaFunnel(cookieOf(r.deviceCookie!))), 'ben', 'the owners password')).ok);
  assert.deepEqual(a.deviceLogList(), []);
  // A direct connection from a tailnet address, and one on this machine, are the tailnet too.
  assert.ok((await a.login(req({ ip: '100.90.1.2' }), 'loth', 'the other owners pw')).ok);
  assert.ok((await a.login(req({ ip: '127.0.0.1' }), 'loth', 'the other owners pw')).ok);
  assert.deepEqual(a.deviceLogList(), []);
  // A tailnet-looking forwarded address with Funnel's header is not the tailnet: let in, but logged.
  const spoof = await a.login(req({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '100.101.102.103', 'tailscale-funnel-request': '?1' } }), 'loth', 'the other owners pw');
  assert.ok(spoof.ok);
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['would-need-approval']);
  // A denied browser signs in over the tailnet and is approved by it.
  const [s] = a.deviceList().filter((x) => x.status === 'pending');
  a.decideDevice(s.id, 'deny', 'ben');
  const sc = cookieOf(spoof.deviceCookie!);
  assert.ok((await a.login(req(viaTailnet(sc)), 'loth', 'the other owners pw')).ok);
  assert.equal(a.deviceList().find((x) => x.id === s.id)?.status, 'approved');
});

test('revoke: an approved browser is forgotten and its sessions end; its next login is let in and logged again', async (t) => {
  const { a } = await setup(t, 'advisory');
  const first = await a.login(req(viaTailnet()), 'ben', 'the owners password');
  assert.ok(first.ok);
  const dc = first.deviceCookie!;
  const away = await a.login(req(viaFunnel(cookieOf(dc))), 'ben', 'the owners password');
  assert.ok(away.ok);
  const browser = req({ cookie: both(away.cookie, dc) });
  assert.equal(a.user(browser), 'ben');
  const [d] = a.deviceList();
  assert.equal(a.currentDevice(browser), d.id, 'the Devices list can mark this browser');
  a.decideDevice(d.id, 'revoke', 'loth');
  assert.deepEqual(a.deviceList(), []);
  assert.equal(a.user(browser), undefined, 'its session ended');
  assert.equal(a.user(req({ cookie: both(first.cookie, dc) })), undefined, 'every session of that browser');
  const next = await a.login(req(viaFunnel(cookieOf(dc))), 'ben', 'the owners password');
  assert.ok(next.ok, 'a revoked browser is still let in');
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['would-need-approval']);
});

test('the setting is read live: advisory to off without a restart', async (t) => {
  const { a, cfg } = await setup(t, 'advisory');
  assert.ok((await a.login(req(viaFunnel()), 'ben', 'the owners password')).ok);
  assert.equal(a.deviceLogList().length, 1);
  cfg.mode = 'off';
  assert.ok((await a.login(req(viaFunnel()), 'loth', 'the other owners pw')).ok);
  assert.equal(a.deviceLogList().length, 1, 'off records nothing');
});

test('deleting a login forgets its log lines too', async (t) => {
  const { a } = await setup(t, 'advisory');
  await a.login(req(viaFunnel()), 'loth', 'the other owners pw');
  assert.equal(a.deviceLogList().length, 1);
  a.deleteUser('loth');
  assert.deepEqual(a.deviceLogList(), []);
});

test('the device log keeps 180 days and drops repeats within 30 minutes', (t) => {
  const log = new DeviceLog(dataDir(t));
  const line = { username: 'ben', device: 'dAAAAAAAA', label: 'x', ip: '203.0.113.9', userAgent: 'x', mode: 'advisory' as const, outcome: 'would-need-approval' as const };
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  log.add(line, t0);
  log.add(line, t0 + 10 * 60_000);
  assert.equal(log.list(t0 + 20 * 60_000).length, 1);
  log.add(line, t0 + 31 * 60_000);
  assert.equal(log.list(t0 + 40 * 60_000).length, 2);
  assert.equal(log.list(t0 + 181 * 24 * 3600_000).length, 0);
});

test('ownerDeviceApproval is an owner-only setting with checked values, applied live', (t) => {
  assert.ok(SETTABLE_KEYS.includes('ownerDeviceApproval'));
  assert.ok(OWNER_ONLY_KEYS.has('ownerDeviceApproval'));
  for (const v of ['off', 'advisory', 'enforce']) assert.equal(normalizeSetting('ownerDeviceApproval', v), v);
  assert.equal(normalizeSetting('ownerDeviceApproval', null), undefined);
  assert.throws(() => normalizeSetting('ownerDeviceApproval', 'on'), /ownerDeviceApproval is "advisory"/);
  assert.throws(() => normalizeSetting('ownerDeviceApproval', 'strict'), /"enforce"/);
  const file = path.join(dataDir(t), 'config.json');
  fs.writeFileSync(file, '{}\n');
  const cfg = {} as Config;
  setAppConfig(file, cfg, 'ownerDeviceApproval', 'off');
  assert.equal(cfg.ownerDeviceApproval, 'off');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerDeviceApproval, 'off');
  setAppConfig(file, cfg, 'ownerDeviceApproval', 'enforce');
  assert.equal(cfg.ownerDeviceApproval, 'enforce');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerDeviceApproval, 'enforce');
  setAppConfig(file, cfg, 'ownerDeviceApproval', null);
  assert.equal(cfg.ownerDeviceApproval, undefined, 'null puts back the default (advisory)');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerDeviceApproval, undefined);
});

// ---- enforce (w7465) ----

test('enforce: a new browser through Funnel is held (202), no session, one notice; another owner approves it and it signs in', async (t) => {
  const { a, told } = await setup(t, 'enforce');
  const wrong = await a.login(req(viaFunnel()), 'ben', 'not the password!!');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.ok === false && wrong.status, 401, 'a wrong password is refused as before, not held');
  assert.deepEqual(a.deviceList(), []);
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.status, 202);
  assert.equal(r.pending, true);
  assert.ok(r.deviceCookie?.startsWith(`${DEVICE_COOKIE}=`), 'the browser gets its device cookie to wait with');
  assert.equal((r as { cookie?: string }).cookie, undefined, 'no session while held');
  const dc = cookieOf(r.deviceCookie!);
  const [d] = a.deviceList();
  assert.equal(d.status, 'pending');
  assert.equal(d.advisory, undefined, 'a real request, not an advisory one');
  assert.equal(told.length, 1, 'the owners are told once');
  assert.equal(told[0].id, d.id);
  assert.deepEqual(a.deviceLogList().map((e) => [e.outcome, e.mode]), [['held', 'enforce']]);
  // The page re-posts while it waits: still held, no second notice, one log line (repeats within 30 minutes are dropped).
  const again = await a.login(req(viaFunnel(dc)), 'ben', 'the owners password');
  assert.equal(again.ok === false && again.status, 202);
  assert.equal(again.ok === false && again.deviceCookie, undefined, 'it already has one');
  assert.equal(told.length, 1);
  assert.equal(a.deviceLogList().length, 1);
  // Loth, signed in over the tailnet, approves it; Ben's next try signs in.
  const loth = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(loth.ok);
  assert.equal(a.deviceDecisionRefusal(req(viaTailnet(both(loth.cookie, loth.deviceCookie)))), undefined, 'the tailnet may decide');
  a.decideDevice(d.id, 'approve', 'loth');
  const ok = await a.login(req(viaFunnel(dc)), 'ben', 'the owners password');
  assert.ok(ok.ok, 'approved: let in');
  assert.equal(a.user(req({ cookie: both(ok.cookie, dc) })), 'ben');
  assert.equal(a.deviceLogList().length, 1, 'an approved browser is not logged');
  // A member is not touched by the owners' setting (deviceApproval stays off here).
  assert.ok((await a.login(req(viaFunnel()), 'cassidy', 'cassidys own password')).ok);
});

test('enforce: a denied browser is refused (403) and logged as refused', async (t) => {
  const { a } = await setup(t, 'enforce');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(r.ok === false && r.status, 202);
  const dc = cookieOf((r as { deviceCookie: string }).deviceCookie);
  const [d] = a.deviceList();
  a.decideDevice(d.id, 'deny', 'loth');
  const back = await a.login(req(viaFunnel(dc)), 'ben', 'the owners password');
  assert.equal(back.ok, false);
  assert.equal(back.ok === false && back.status, 403);
  assert.match(back.ok === false ? back.error : '', /refused this device/);
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['refused', 'held']);
});

test('enforce: tailnet bypass: never held, a denied browser over the tailnet is approved, Funnel’s header is not the tailnet', async (t) => {
  const { a, told } = await setup(t, 'enforce');
  const r = await a.login(req(viaTailnet()), 'ben', 'the owners password');
  assert.ok(r.ok, 'a tailnet login is never held');
  assert.equal(a.deviceList()[0].status, 'approved');
  assert.ok((await a.login(req({ ip: '100.90.1.2' }), 'loth', 'the other owners pw')).ok, 'a direct tailnet address');
  assert.ok((await a.login(req({ ip: '127.0.0.1' }), 'loth', 'the other owners pw')).ok, 'this machine');
  // The browser approved over the tailnet then comes through Funnel: let in.
  assert.ok((await a.login(req(viaFunnel(cookieOf(r.deviceCookie!))), 'ben', 'the owners password')).ok);
  assert.deepEqual(a.deviceLogList(), []);
  assert.equal(told.length, 0);
  // A tailnet-looking forwarded address with Funnel's header is not the tailnet: held.
  const spoof = await a.login(req({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '100.101.102.103', 'tailscale-funnel-request': '?1' } }), 'loth', 'the other owners pw');
  assert.equal(spoof.ok === false && spoof.status, 202);
  // That browser denied, then signed in over the tailnet: let in, and approved by it.
  const sc = cookieOf((spoof as { deviceCookie: string }).deviceCookie);
  const [s] = a.deviceList().filter((x) => x.status === 'pending');
  a.decideDevice(s.id, 'deny', 'ben');
  assert.equal((await a.login(req(viaFunnel(sc)), 'loth', 'the other owners pw')).ok === false, true, 'denied through Funnel');
  assert.ok((await a.login(req(viaTailnet(sc)), 'loth', 'the other owners pw')).ok, 'let in over the tailnet');
  assert.equal(a.deviceList().find((x) => x.id === s.id)?.status, 'approved');
  assert.ok((await a.login(req(viaFunnel(sc)), 'loth', 'the other owners pw')).ok, 'and through Funnel after');
});

test('enforce: revoking an approved browser ends its sessions and its next login through Funnel is held', async (t) => {
  const { a, told } = await setup(t, 'enforce');
  const first = await a.login(req(viaTailnet()), 'ben', 'the owners password');
  assert.ok(first.ok);
  const dc = cookieOf(first.deviceCookie!);
  const away = await a.login(req(viaFunnel(dc)), 'ben', 'the owners password');
  assert.ok(away.ok);
  const browser = req({ cookie: both(away.cookie, dc) });
  const [d] = a.deviceList();
  a.decideDevice(d.id, 'revoke', 'loth');
  assert.equal(a.user(browser), undefined, 'its session ended');
  const next = await a.login(req(viaFunnel(dc)), 'ben', 'the owners password');
  assert.equal(next.ok === false && next.status, 202, 'held again');
  assert.equal(told.length, 1, 'the owners are told about it again');
  assert.deepEqual(a.deviceLogList().map((e) => e.outcome), ['held']);
});

test('enforce: only a browser already approved, or the tailnet, may approve; a browser let in during advisory cannot approve itself', async (t) => {
  const { a, cfg } = await setup(t, 'advisory');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok, 'let in under advisory');
  const browser = req(viaFunnel(both(r.cookie, r.deviceCookie)));
  assert.equal(a.user(browser), 'ben', 'its session survives the switch');
  assert.equal(a.deviceDecisionRefusal(browser), undefined, 'advisory: any owner session decides, as before');
  cfg.mode = 'enforce';
  assert.match(a.deviceDecisionRefusal(browser) ?? '', /already approved, or over the tailnet/);
  const t2 = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(t2.ok);
  const lothAway = req(viaFunnel(both(t2.cookie, t2.deviceCookie)));
  assert.equal(a.deviceDecisionRefusal(lothAway), undefined, 'an approved browser through Funnel decides');
  // A broken store refuses the decision rather than allowing it.
  const warn = console.warn;
  t.after(() => { console.warn = warn; });
  console.warn = () => {};
  a.devices.find = () => { throw new Error('injected'); };
  assert.ok(a.deviceDecisionRefusal(lothAway));
});

test('enforce fails closed off the tailnet and open over it: a broken check refuses (503) through Funnel, lets in over the tailnet', async (t) => {
  const boom = () => { throw new Error('injected'); };
  const warn = console.warn;
  t.after(() => { console.warn = warn; });
  const warned: string[] = [];
  console.warn = (m: string) => { warned.push(String(m)); };
  for (const [what, breakIt] of [
    ['find', (a: Auth) => { a.devices.find = boom; }],
    ['upsert', (a: Auth) => { a.devices.upsert = boom; }],
    ['the log', (a: Auth) => { a.deviceLog.add = boom; }],
  ] as const) {
    const { a } = await setup(t, 'enforce');
    breakIt(a);
    const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
    assert.equal(r.ok === false && r.status, 503, `refused with ${what} failing`);
    assert.match(r.ok === false ? r.error : '', /over the tailnet/);
    if (what !== 'the log') assert.ok((await a.login(req(viaTailnet()), 'ben', 'the owners password')).ok, `tailnet let in with ${what} failing`);
  }
  assert.ok(warned.some((m) => /failed; refused \(ownerDeviceApproval enforce\)/.test(m)));
  // A notice that fails still leaves the login held, never an error.
  const n = await setup(t, 'enforce');
  n.a.onDevicePending = boom;
  const held = await n.a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(held.ok === false && held.status, 202);
  // A tailnet test that throws is read as not the tailnet: held, not let in.
  const s = new Auth(dataDir(t), { trustProxy: true, ownerDeviceApproval: () => 'enforce', onTailnet: boom });
  await s.setUser('ben', 'the owners password', { role: 'owner' });
  const h = await s.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(h.ok === false && h.status, 202);
});

test('recovery without a browser: set_app_config back to advisory, or config.json and a restart, lets a held owner in', async (t) => {
  const dir = dataDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}\n');
  const cfg = {} as Config;
  setAppConfig(file, cfg, 'ownerDeviceApproval', 'enforce');
  // The portal reads cfg.ownerDeviceApproval live (index.ts), so set_app_config takes effect at once.
  const auth = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => cfg.ownerDeviceApproval ?? OWNER_DEVICE_APPROVAL_DEFAULT, onTailnet: (r) => tailnetOnly(r) === undefined });
  await auth.setUser('ben', 'the owners password', { role: 'owner' });
  const key = auth.createApiKey('recovery-test', 'ben');
  const held = await auth.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(held.ok === false && held.status, 202, 'held under enforce');
  // An owner's API key (/mcp set_app_config, the ops worker) does not pass through the device gate.
  const viaKey = auth.bearer(req({ headers: { authorization: `Bearer ${key}` } }));
  assert.ok(viaKey.ok && viaKey.user === 'ben', 'the key works while the browser is held');
  setAppConfig(file, cfg, 'ownerDeviceApproval', 'advisory');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ownerDeviceApproval, 'advisory');
  const dc = cookieOf((held as { deviceCookie: string }).deviceCookie);
  assert.ok((await auth.login(req(viaFunnel(dc)), 'ben', 'the owners password')).ok, 'advisory again: let in at once');
  // The other route: config.json edited by hand on the VM, then `sudo fffctl restart` (a new process reads the file).
  fs.writeFileSync(file, JSON.stringify({ ownerDeviceApproval: 'enforce' }));
  const restart = () => {
    const read = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Config>;
    return new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => read.ownerDeviceApproval ?? OWNER_DEVICE_APPROVAL_DEFAULT, onTailnet: (r) => tailnetOnly(r) === undefined });
  };
  const fresh = await restart().login(req(viaFunnel()), 'ben', 'the owners password');
  assert.equal(fresh.ok === false && fresh.status, 202, 'enforce after the restart');
  fs.writeFileSync(file, JSON.stringify({ ownerDeviceApproval: 'advisory' }));
  assert.ok((await restart().login(req(viaFunnel(dc)), 'ben', 'the owners password')).ok, 'advisory after the next restart');
  // Deleting the key from config.json puts back the default, advisory.
  fs.writeFileSync(file, '{}');
  assert.ok((await restart().login(req(viaFunnel()), 'ben', 'the owners password')).ok, 'the default after a restart');
});


/** The device route as index.ts mounts it: the path matched against DEVICE_DECISION_PATH, then Auth's route checks. */
function postDecision(a: Auth, r: http.IncomingMessage, url: string) {
  const m = new RegExp(`^${DEVICE_DECISION_PATH}$`).exec(url);
  assert.ok(m, `${url} is the device route`);
  return a.deviceDecisionRoute(r, m[1], m[2] as 'approve' | 'deny' | 'revoke');
}

test('enforce: POST /api/devices/:id/approve answers 403 from an unapproved browser, 200 from an approved one', async (t) => {
  const { a, cfg } = await setup(t, 'advisory');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok, 'let in under advisory');
  const browser = req(viaFunnel(both(r.cookie, r.deviceCookie)));
  const mine = a.deviceList().find((d) => d.username === 'ben');
  assert.ok(mine && mine.status !== 'approved');
  cfg.mode = 'enforce';
  const self = postDecision(a, browser, `/api/devices/${mine.id}/approve`);
  assert.equal(self.status, 403, 'an unapproved browser cannot approve itself');
  // w7486: under enforce its session ends at this use (no tailnet mark, browser not approved), so the route sees no owner.
  assert.match(self.status === 403 ? self.error : '', /only an owner approves devices/);
  assert.equal(a.user(browser), undefined, 'its session ended');
  assert.notEqual(a.deviceList().find((d) => d.id === mine.id)?.status, 'approved', 'and nothing changed');
  const m = await a.login(req(viaFunnel()), 'cassidy', 'cassidys own password');
  assert.ok(m.ok);
  assert.equal(postDecision(a, req(viaFunnel(cookieOf(m.cookie))), `/api/devices/${mine.id}/approve`).status, 403, 'a member is no owner');
  assert.equal(postDecision(a, req(viaFunnel()), `/api/devices/${mine.id}/approve`).status, 403, 'nor is nobody');
  const t2 = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(t2.ok);
  const lothAway = req(viaFunnel(both(t2.cookie, t2.deviceCookie)));
  const ok = postDecision(a, lothAway, `/api/devices/${mine.id}/approve`);
  assert.equal(ok.status, 200, 'an approved browser through Funnel approves');
  assert.equal(ok.status === 200 && ok.device.status, 'approved');
  assert.equal(postDecision(a, lothAway, '/api/devices/dnosuchdv/approve').status, 404);
});

test('turning enforce on ends owner sessions not opened over the tailnet on a browser not approved; it logs a count only', async (t) => {
  const { a, cfg } = await setup(t, 'off');
  const sess = async (r: http.IncomingMessage, u: string, pw: string) => {
    const x = await a.login(r, u, pw);
    assert.ok(x.ok);
    return both(x.cookie, x.deviceCookie);
  };
  // Opened while off: no device binding.
  const offFunnel = await sess(req(viaFunnel()), 'ben', 'the owners password');
  const offTailnet = await sess(req(viaTailnet()), 'ben', 'the owners password');
  cfg.mode = 'advisory';
  // Advisory: a new browser through Funnel is let in on a browser nobody approved.
  const advFunnel = await sess(req(viaFunnel()), 'loth', 'the other owners pw');
  // A tailnet login approves its browser; the same browser later through Funnel is approved.
  const lothTail = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(lothTail.ok);
  const dc = cookieOf(lothTail.deviceCookie!);
  const approvedFunnel = await sess(req(viaFunnel(dc)), 'loth', 'the other owners pw');
  const member = await sess(req(viaFunnel()), 'cassidy', 'cassidys own password');
  const live = () => [offFunnel, offTailnet, advFunnel, both(lothTail.cookie, lothTail.deviceCookie), approvedFunnel, member].map((c) => a.user(req(viaFunnel(c))));
  assert.deepEqual(live(), ['ben', 'ben', 'loth', 'loth', 'loth', 'cassidy']);
  assert.equal(a.endUnapprovedOwnerSessions('test'), 0, 'advisory ends nothing');
  cfg.mode = 'off';
  assert.equal(a.endUnapprovedOwnerSessions('test'), 0, 'off ends nothing');
  cfg.mode = 'enforce';
  const logged: string[] = [];
  const log = console.log;
  t.after(() => { console.log = log; });
  console.log = (...x: unknown[]) => { logged.push(x.join(' ')); };
  const n = a.endUnapprovedOwnerSessions('set_app_config');
  console.log = log;
  assert.equal(n, 2, 'the off-era Funnel session (no binding) and the advisory one on an unapproved browser');
  assert.deepEqual(live(), [undefined, 'ben', undefined, 'loth', 'loth', 'cassidy'], 'tailnet, approved and member sessions stay');
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ended 2 owner session/);
  for (const c of [offFunnel, advFunnel]) for (const part of c.split('; ')) assert.ok(!logged[0].includes(part.split('=')[1]), 'no cookie in the log');
  assert.equal(a.endUnapprovedOwnerSessions('again'), 0, 'a second sweep finds nothing');
});

test('a portal that starts with enforce ends the unapproved owner sessions advisory left, and they stay ended', async (t) => {
  const { a, dir } = await setup(t, 'advisory');
  const r = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(r.ok);
  const away = both(r.cookie, r.deviceCookie);
  const tl = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(tl.ok);
  const home = both(tl.cookie, tl.deviceCookie);
  // A new process over the same data folder, as after `fffctl restart` with config.json reading enforce.
  const quiet = console.log;
  t.after(() => { console.log = quiet; });
  console.log = () => {};
  const b = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => 'enforce', onTailnet: (x) => tailnetOnly(x) === undefined });
  assert.equal(b.endUnapprovedOwnerSessions('portal start'), 1);
  const c = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => 'enforce', onTailnet: (x) => tailnetOnly(x) === undefined });
  console.log = quiet;
  assert.equal(c.user(req(viaFunnel(away))), undefined, 'ended on disk too');
  assert.equal(c.user(req(viaFunnel(home))), 'loth');
});

test('set_app_config to enforce answers how many owner sessions it ended (the ownerDeviceEnforced hook); other values end none', async (t) => {
  const dir = dataDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}\n');
  const cfg = {} as Config;
  // As index.ts wires it: the setting read live from cfg, and the hook is Auth's sweep.
  const a = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => cfg.ownerDeviceApproval ?? OWNER_DEVICE_APPROVAL_DEFAULT, onTailnet: (r) => tailnetOnly(r) === undefined });
  await a.setUser('ben', 'the owners password', { role: 'owner' });
  await a.setUser('loth', 'the other owners pw', { role: 'owner' });
  a.setGrants('loth', { portal: true }); // w8944: what the migration gave every Final Factory owner
  const away = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  const home = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(away.ok && home.ok);
  const quiet = console.log;
  t.after(() => { console.log = quiet; });
  console.log = () => {};
  let hooked = 0;
  const hook = () => { hooked++; return a.endUnapprovedOwnerSessions('set_app_config'); };
  // What agents.ts does after setAppConfig wrote and read back the value.
  const set = (v: unknown) => {
    const { before, after } = setAppConfig(file, cfg, 'ownerDeviceApproval', v);
    return ownerDeviceApprovalAnswer(before, after, hook);
  };
  assert.equal(set('off'), undefined, 'off: the usual answer, no sweep');
  assert.equal(set('advisory'), undefined, 'advisory: the usual answer, no sweep');
  assert.equal(hooked, 0);
  const answer = set('enforce');
  console.log = quiet;
  assert.equal(hooked, 1);
  assert.match(answer ?? '', /"advisory" → "enforce"/);
  assert.match(answer ?? '', /Ended 1 owner session\(s\)/);
  assert.equal(a.user(req(viaFunnel(both(away.cookie, away.deviceCookie)))), undefined, 'the Funnel session on an unapproved browser ended');
  assert.equal(a.user(req(viaFunnel(both(home.cookie, home.deviceCookie)))), 'loth', 'the tailnet one stays');
  for (const c of [away.cookie, away.deviceCookie, home.cookie, home.deviceCookie]) if (c) assert.ok(!(answer ?? '').includes(cookieOf(c).split('=')[1]), 'no cookie in the answer');
});

test('under enforce, a member made an owner by the user CLI loses their unapproved sessions in the running portal at their next use', async (t) => {
  const { a, dir, cfg } = await setup(t, 'advisory');
  const sess = async (r: http.IncomingMessage, u: string, pw: string) => {
    const x = await a.login(r, u, pw);
    assert.ok(x.ok);
    return both(x.cookie, x.deviceCookie);
  };
  const memberAway = await sess(req(viaFunnel()), 'cassidy', 'cassidys own password');
  const memberHome = await sess(req(viaTailnet()), 'cassidy', 'cassidys own password');
  const ownerHome = await sess(req(viaTailnet()), 'ben', 'the owners password');
  const live = () => [memberAway, memberHome, ownerHome].map((c) => a.user(req(viaFunnel(c))));
  // The user CLI (server/user.ts): an Auth of its own on the same data folder, no options, so its mode is off.
  const cli = new Auth(dir, { trustProxy: false });
  const logged: string[] = [];
  const log = console.log;
  t.after(() => { console.log = log; });
  console.log = (...x: unknown[]) => { logged.push(x.join(' ')); };
  // Advisory and off: a promotion ends nothing.
  cli.setProfile('cassidy', { role: 'owner' });
  assert.deepEqual(live(), ['cassidy', 'cassidy', 'ben'], 'advisory');
  cfg.mode = 'off';
  assert.deepEqual(live(), ['cassidy', 'cassidy', 'ben'], 'off');
  cli.setProfile('cassidy', { role: 'member' });
  cfg.mode = 'enforce';
  assert.equal(a.endUnapprovedOwnerSessions('enforce turned on'), 0, 'the owners of that moment keep their tailnet sessions');
  assert.deepEqual(live(), ['cassidy', 'cassidy', 'ben'], 'a member keeps every session under enforce');
  logged.length = 0;
  cli.setProfile('cassidy', { role: 'owner' });
  assert.deepEqual(live(), [undefined, 'cassidy', 'ben'], 'her Funnel session on an unapproved browser ends at its use; her tailnet one and another owner’s stay');
  assert.equal(a.user(req(viaFunnel(memberAway))), undefined, 'and stays ended');
  console.log = log;
  const lines = logged.filter((l) => l.includes('w7486'));
  assert.equal(lines.length, 1, 'one line for the one session');
  assert.ok(!lines[0].includes('cassidy'), 'the log has no name');
  for (const part of memberAway.split('; ')) assert.ok(!lines[0].includes(part.split('=')[1] ?? '\u0000'), 'no cookie in the log');
  // The ended session is gone from the file too: a restart does not bring it back.
  const again = new Auth(dir, { trustProxy: true, ownerDeviceApproval: () => 'advisory', onTailnet: (r) => tailnetOnly(r) === undefined });
  assert.equal(again.user(req(viaFunnel(memberAway))), undefined);
  assert.equal(again.user(req(viaFunnel(memberHome))), 'cassidy');
});

test('under enforce, a devices store garbled with every saved copy refuses the request and keeps the session; the ways back in still work', async (t) => {
  const { a, dir, cfg } = await setup(t, 'advisory');
  const x = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(x.ok);
  const c = both(x.cookie, x.deviceCookie);
  const [d] = a.deviceList().filter((v) => v.username === 'ben');
  a.decideDevice(d.id, 'approve', 'loth');
  // A second write, so devices.json has a saved copy as well (durable.ts keeps generations).
  assert.ok((await a.login(req(viaFunnel(c)), 'ben', 'the owners password')).ok);
  cfg.mode = 'enforce';
  assert.equal(a.user(req(viaFunnel(c))), 'ben', 'an approved browser keeps its session under enforce');
  const store = path.join(dir, 'devices.json');
  const copies = [store, ...[1, 2, 3, 4, 5].map((k) => `${store}.${k}`)].filter((f) => fs.existsSync(f));
  assert.ok(copies.length >= 2, 'the file and at least one saved copy');
  for (const f of copies) fs.writeFileSync(f, '{garbled');
  const quiet = { warn: console.warn, error: console.error, log: console.log };
  const warned: string[] = [];
  t.after(() => Object.assign(console, quiet));
  console.warn = (...m: unknown[]) => { warned.push(m.join(' ')); };
  console.error = () => {};
  assert.equal(a.user(req(viaFunnel(c))), undefined, 'refused while the store is lost');
  assert.equal(a.user(req(viaFunnel(c))), undefined, 'and again: the damaged files were moved aside, but the store is still lost');
  assert.ok(warned.some((l) => l.includes('request refused, session kept')));
  for (const part of c.split('; ')) assert.ok(!warned.join('\n').includes(part.split('=')[1]), 'no cookie in the log');
  cfg.mode = 'advisory';
  assert.equal(a.user(req(viaFunnel(c))), 'ben', 'the session was kept');
  cfg.mode = 'enforce';
  // The ways back in: a tailnet sign-in, and a set-password link (each writes a new store).
  assert.ok((await a.login(req(viaTailnet()), 'loth', 'the other owners pw')).ok, 'the tailnet sign-in works with the store lost');
  const { token } = a.mintPasswordLink('ben');
  const link = await a.usePasswordLink(req(viaFunnel()), token, 'a brand new owners password');
  assert.ok(link.ok, 'the set-password link works');
  assert.equal(a.user(req(viaFunnel(both(link.ok ? link.cookie : '', link.ok ? link.deviceCookie : undefined)))), 'ben', 'its browser is approved by the link');
  Object.assign(console, quiet);
});

test('a devices store that never existed is no lost store: under enforce an unapproved owner session still ends', async (t) => {
  const { a, dir, cfg } = await setup(t, 'off');
  const x = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  assert.ok(x.ok);
  assert.ok(!fs.existsSync(path.join(dir, 'devices.json')), 'off records no browser');
  cfg.mode = 'enforce';
  const log = console.log;
  t.after(() => { console.log = log; });
  console.log = () => {};
  assert.equal(a.user(req(viaFunnel(cookieOf(x.cookie)))), undefined, 'ended, not kept');
  console.log = log;
  cfg.mode = 'advisory';
  assert.equal(a.user(req(viaFunnel(cookieOf(x.cookie)))), undefined, 'and gone');
});

test('onSessionEnded is told the stored key of each session that ends (logout, the enforce check), never the cookie', async (t) => {
  const { a, cfg } = await setup(t, 'advisory');
  const ended: string[] = [];
  a.onSessionEnded = (k) => ended.push(k);
  const away = await a.login(req(viaFunnel()), 'ben', 'the owners password');
  const home = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(away.ok && home.ok);
  const awayReq = req(viaFunnel(both(away.cookie, away.deviceCookie)));
  const homeReq = req(viaFunnel(both(home.cookie, home.deviceCookie)));
  const awayKey = a.sessionKey(awayReq);
  const homeKey = a.sessionKey(homeReq);
  assert.ok(awayKey && homeKey);
  assert.ok(!away.cookie.includes(awayKey), 'the key is not the cookie');
  cfg.mode = 'enforce';
  const log = console.log;
  t.after(() => { console.log = log; });
  console.log = () => {};
  assert.equal(a.user(awayReq), undefined);
  console.log = log;
  assert.deepEqual(ended, [awayKey], 'the enforce check');
  a.logout(homeReq);
  assert.deepEqual(ended, [awayKey, homeKey], 'logout');
  a.onSessionEnded = () => { throw new Error('a hook that throws'); };
  const again = await a.login(req(viaTailnet()), 'loth', 'the other owners pw');
  assert.ok(again.ok);
  const warn = console.warn;
  console.warn = () => {};
  a.logout(req(viaFunnel(cookieOf(again.cookie))));
  console.warn = warn;
  assert.equal(a.user(req(viaFunnel(cookieOf(again.cookie)))), undefined, 'a hook that throws still ends the session');
});
