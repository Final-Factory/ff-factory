// Two computers against a local portal's /machine/ssh (w10946, server/machineSshOwn.ts): each registers only its own ssh host,
// and a changed host key waits for an owner. The requests go over HTTP with their tailnet address in the X-Forwarded-For
// of a proxy on this computer, as `tailscale serve` sends it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { machineSshHttp } from './machineSshHttp.ts';
import { decideSshRegistration, keyFingerprint, parseSshDevice, sshUnchanged, type SshEvidence } from './machineSshOwn.ts';
import { MachineManager } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';

const key = (c: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${c.repeat(43)}`;
const [A, A2, B, NEW] = ['a', 'b', 'c', 'd'].map(key);
const ALPHA = '100.64.0.1';
const BETA = '100.64.0.2';
const DEVICES: Record<string, string> = { [ALPHA]: 'alpha', [BETA]: 'beta' };

async function portal(t: TestContext) {
  const tmp = tmpDir('ffsb-ssh-own-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(tmp);
  const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
  mm.sshHome = tmp;
  mm.sshCheck = async () => ({ reachable: true, detail: 'ok' });
  const whois = { on: true };
  mm.sshDeviceOf = async (a) => (whois.on && DEVICES[a] ? { names: [`${DEVICES[a]}.tail1.ts.net`, DEVICES[a]], addresses: [a] } : undefined);
  const dns: Record<string, string[]> = { alpha: [ALPHA], beta: [BETA] };
  mm.sshResolve = async (h) => dns[h] ?? [];
  const alerts: string[] = [];
  mm.sshPendingAlert = (id) => alerts.push(id);
  const tokens = Object.fromEntries(['alpha', 'beta'].map((id) => [id, mm.register({ id, host: id, purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl: 'http://x' }).token]));
  const server = http.createServer(
    (req, res) =>
      void machineSshHttp({ machineOf: (h) => mm.authenticate(h), publicKey: () => undefined, tailnetAddress: async () => undefined, register: (id, ssh, from) => mm.registerSsh(id, ssh, from) }, req, res),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    store.flush();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const post = async (id: string, from: string, host: string, hostKeys: string[], user = 'me') => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/machine/ssh`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens[id]}`, 'x-forwarded-for': from, 'content-type': 'application/json' },
      body: JSON.stringify({ user, host, hostKeys }),
    });
    return { status: r.status, error: ((await r.json()) as { error?: string }).error ?? '' };
  };
  const pins = () => fs.readFileSync(path.join(tmp, '.ssh', 'known_hosts2'), 'utf8');
  const both = async () => {
    assert.equal((await post('alpha', ALPHA, 'alpha', [A, A2])).status, 200);
    assert.equal((await post('beta', BETA, 'beta', [B])).status, 200);
  };
  return { mm, post, pins, both, alerts, dns, whois, rec: (id: string) => mm.require(id) };
}

test('ssh registration: a computer cannot take the host another record holds', async (t) => {
  const p = await portal(t);
  await p.both();
  for (const host of ['alpha', ALPHA]) {
    const r = await p.post('beta', BETA, host, [NEW]);
    assert.equal(r.status, 409, host);
  }
  assert.match((await p.post('beta', BETA, 'alpha', [NEW])).error, /ssh host of machine alpha/);
  assert.equal(p.rec('beta').host, 'me@beta');
  assert.ok(!p.pins().includes(NEW));
  assert.ok(p.pins().includes(`alpha ${A}`));
});

test('ssh registration: a computer cannot name a host that is not itself, first time or later', async (t) => {
  const p = await portal(t);
  p.dns['elsewhere'] = ['100.64.0.9'];
  for (const host of ['elsewhere', 'unknown', 'alpha.example.com', '100.64.0.9']) assert.equal((await p.post('alpha', ALPHA, host, [A])).status, 409, host);
  assert.equal(p.rec('alpha').ssh, undefined);
  await p.both();
  assert.equal((await p.post('alpha', ALPHA, 'elsewhere', [A])).status, 409);
  // Beta's address with alpha's record: one device never has two records.
  assert.equal((await p.post('alpha', BETA, 'beta.tail1.ts.net', [B])).status, 409);
  assert.equal(p.rec('alpha').host, 'me@alpha');
});

test('ssh registration: a changed key waits for an owner, and the old pin stays until then', async (t) => {
  const p = await portal(t);
  await p.both();
  const r = await p.post('alpha', ALPHA, 'alpha', [NEW]);
  assert.equal(r.status, 409);
  assert.match(r.error, /an owner confirms it/);
  assert.ok(p.pins().includes(A) && !p.pins().includes(NEW));
  assert.equal(p.rec('alpha').host, 'me@alpha');
  const pending = p.rec('alpha').sshPending!;
  assert.deepEqual(pending.fingerprints, [keyFingerprint(NEW)]);
  assert.deepEqual(pending.pinned, [A, A2].map(keyFingerprint));
  await p.post('alpha', ALPHA, 'alpha', [NEW]);
  assert.deepEqual(p.alerts, ['alpha'], 'told once');

  // A key that comes after the page was read is not the one confirmed.
  await p.post('alpha', ALPHA, 'alpha', [key('e')]);
  await assert.rejects(p.mm.decideSsh('alpha', pending.id, true, 'Owner'), /another key since/);
  await p.post('alpha', ALPHA, 'alpha', [NEW]);
  await p.mm.decideSsh('alpha', pending.id, true, 'Owner');
  assert.ok(p.pins().includes(`alpha ${NEW}`) && !p.pins().includes(A));
  assert.equal(p.rec('alpha').sshPending, undefined);
  assert.equal((await p.post('alpha', ALPHA, 'alpha', [NEW])).status, 200, 'and then it is its key');

  await p.post('alpha', ALPHA, 'alpha', [A]);
  await p.mm.decideSsh('alpha', p.rec('alpha').sshPending!.id, false, 'Owner');
  assert.equal(p.rec('alpha').sshPending, undefined);
  assert.ok(p.pins().includes(NEW) && !p.pins().includes(A), 'a rejected key is not pinned');
  await assert.rejects(p.mm.decideSsh('alpha', pending.id, true, 'Owner'), /no ssh host key/);
});

test('ssh registration: the same host and key again needs nobody, whatever the portal can look up', async (t) => {
  const p = await portal(t);
  await p.both();
  p.whois.on = false;
  delete p.dns['alpha'];
  assert.equal((await p.post('alpha', ALPHA, 'alpha', [A2, A])).status, 200);
  assert.equal((await p.post('alpha', ALPHA, 'alpha', [A])).status, 200, 'a scan that missed a key type');
  assert.ok(p.pins().includes(A2), 'keeps the pin it missed');
  // Its own key back settles a change that waited.
  p.whois.on = true;
  await p.post('alpha', ALPHA, 'alpha', [NEW]);
  assert.ok(p.rec('alpha').sshPending);
  assert.equal((await p.post('alpha', ALPHA, 'alpha', [A])).status, 200);
  assert.equal(p.rec('alpha').sshPending, undefined);
  // Renamed in the tailnet, the same key.
  p.dns['alpha-2'] = [ALPHA];
  assert.equal((await p.post('alpha', ALPHA, 'alpha-2', [A, A2])).status, 200);
  assert.equal(p.rec('alpha').host, 'me@alpha-2');
});

test('ssh registration: a new computer by its short name, full name or address, with or without DNS or whois', () => {
  const ssh = (host: string) => ({ user: 'me', host, hostKeys: [A], at: '' });
  const device = { names: ['alpha.tail1.ts.net', 'alpha'], addresses: [ALPHA, 'fd7a::1'] };
  const kind = (host: string, e: Partial<SshEvidence>) => decideSshRegistration([], { id: 'x', host: 'x' }, ssh(host), { from: ALPHA, resolved: [], ...e }).kind;
  for (const host of ['alpha', 'alpha.tail1.ts.net', ALPHA]) assert.equal(kind(host, { device }), 'accept', host);
  assert.equal(kind('alpha', { device, resolved: ['fd7a::1'] }), 'accept');
  assert.equal(kind('my-pc', { resolved: [ALPHA] }), 'accept', 'whois did not answer, DNS leads to it');
  assert.equal(kind('alpha', {}), 'refused', 'neither can tell');
  assert.equal(kind('alpha', { device, resolved: [BETA] }), 'refused', 'the name leads elsewhere');
  assert.equal(kind('localhost', { from: '127.0.0.1', resolved: ['127.0.0.1'] }), 'refused');
});

// How every computer registered on 2026-12-23 and 12-24 (the portal's journal): the short tailnet name, m5's not resolvable by the portal.
test('ssh registration: every computer of today registers as it did', () => {
  for (const [id, host] of [['lothdesktop', 'loth2800'], ['beast', 'beast'], ['m3', 'm3'], ['m5', 'bens-macbook-pro-2'], ['biscuit', 'biscuit']]) {
    const s = { user: 'me', host, hostKeys: [A, A2], at: '' };
    assert.ok(sshUnchanged({ id, host: `me@${host}`, ssh: s }, s), id);
    const d = decideSshRegistration([{ id: 'other', host: 'me@other' }], { id, host: id }, s, { from: ALPHA, resolved: [], device: { names: [host], addresses: [ALPHA] } });
    assert.equal(d.kind, 'accept', `${id}, installed again on a record without ssh`);
  }
});

test('whois: a device shared in from another tailnet has no short name here', () => {
  const node = (Name: string, ComputedName: string) => JSON.stringify({ Node: { Name, ComputedName, Addresses: [`${ALPHA}/32`, 'fd7a::1/128'] } });
  assert.deepEqual(parseSshDevice(node('Alpha.tail1.ts.net.', 'Alpha')), { names: ['alpha.tail1.ts.net', 'alpha'], addresses: [ALPHA, 'fd7a::1'] });
  assert.deepEqual(parseSshDevice(node('alpha.tail9.ts.net.', 'alpha.tail9.ts.net'))!.names, ['alpha.tail9.ts.net']);
  assert.equal(parseSshDevice('not json'), undefined);
  assert.equal(parseSshDevice('null'), undefined);
});
