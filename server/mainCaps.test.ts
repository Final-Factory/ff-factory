// w11814 (docs/vault.md section 17): the main portal's weekly cap on a Claude account holds in every project it is lent to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ACCOUNT_LEASE_TTL_MS, CellAccountBroker, checkHubAccountState, lentWeeklyCaps, mainCapsByName, type HubAccountStatePayload } from './accountBroker.ts';
import { setAppConfig } from './appConfig.ts';
import type { Auth } from './auth.ts';
import { CellIdentity, cellInternal } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { ClaudeLending, lentFor, type LendingPeople } from './claudeLending.ts';
import type { Config } from './config.ts';
import type { Projects } from './projects.ts';
import { capOf, judge, mainCapLines, poolLimits, withMainCaps, type PoolConfig, type PoolToken } from './tokenPool.ts';
import { Vault, newKeyText } from './vault.ts';

type T = { after: (fn: () => void) => void };
const tok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;

function tmp(t: T): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11814-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function vaultIn(dir: string): Vault {
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  return new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
}

const payload = (weeklyCaps?: unknown, asOf = Date.now()) => ({ version: 1, asOf, leaseExpiresAt: asOf + ACCOUNT_LEASE_TTL_MS, claude: [], agy: [], ...(weeklyCaps === undefined ? {} : { weeklyCaps }) });
const checked = (body: unknown) => {
  const p = checkHubAccountState(body);
  if (typeof p === 'string') assert.fail(p);
  return p;
};
const limitsWith = (weeklyCapPercent?: Record<string, number>) => poolLimits({ vault: { pool: { ...(weeklyCapPercent ? { weeklyCapPercent } : {}) } as PoolConfig } });
const at = (name: string, weekly: number): PoolToken => ({ name, usage: { available: true, asOf: new Date().toISOString(), models: [], weekly: { percent: weekly }, session: { percent: 1 } } }) as unknown as PoolToken;

test('a cap set, changed and cleared on the main portal reaches a running project, and only for the accounts lent to it', async (t) => {
  const dir = tmp(t);
  const cellDir = tmp(t);
  const secret = randomBytes(32).toString('hex');
  const secretsDir = path.join(dir, 'secrets');
  fs.mkdirSync(path.join(secretsDir, 'cells'), { recursive: true });
  fs.writeFileSync(path.join(secretsDir, 'cells', 'gizmo'), secret, { mode: 0o600 });
  const hubVault = vaultIn(dir);
  hubVault.add({ name: 'vault-loth-1', kind: 'claude', value: tok('a'), owner: 'loth', share: 'anyone', machines: ['*'] });
  hubVault.add({ name: 'vault-ben-own', kind: 'claude', value: tok('b'), owner: 'ben', share: 'owner', machines: ['*'] });
  const idOf = (name: string) => hubVault.list().find((e) => e.name === name)!.id;

  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const cfg = { dataDir: dir } as unknown as Config;
  const setCap = (value: unknown) => setAppConfig(configFile, cfg, 'vault.pool.weeklyCapPercent', value);

  const broker = new CellAccountBroker(cellDir);
  let pushes = 0;
  const cellSecret = path.join(cellDir, 'hub-secret');
  fs.writeFileSync(cellSecret, secret, { mode: 0o600 });
  const identity = new CellIdentity({ project: 'gizmo', hubPeer: 'loopback', secretFile: cellSecret }, () => true);
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const srv = http.createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const v = identity.verify(req, pathname);
    if (!v.ok) return send(res, v.status, { error: v.why });
    await cellInternal(
      {
        project: 'gizmo',
        writePeople: () => ({ removed: [], changed: false }),
        closeUser: () => undefined,
        applySettings: () => undefined,
        readJson: async (r: http.IncomingMessage) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(c as Buffer);
          return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        },
        send,
        accountState: (body: unknown) => {
          pushes++;
          broker.apply(checked(body));
          return { status: 200, body: { ok: true } };
        },
      } as unknown as Parameters<typeof cellInternal>[0],
      req,
      res,
      pathname,
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address() as { port: number };

  const people: LendingPeople = { accounts: () => [{ userId: 'loth' }, { userId: 'ben' }], roleIn: (u) => (u === 'loth' ? 'owner' : undefined) };
  const lending = new ClaudeLending(dir);
  const cell = { id: 'gizmo', protocol: 'http:' as const, host: '127.0.0.1', port, remote: false };
  const proxy = new CellProxy({
    auth: people as unknown as Auth,
    projects: { list: () => [{ id: 'gizmo', name: 'Gizmo', cell: { port } }], cells: () => [cell], cellOf: () => cell } as unknown as Projects,
    secretsDir,
    machineLinkMode: () => 'off',
    publicUrl: () => 'https://hub.example',
    send,
    log: () => undefined,
    accountState: () => ({ ...(payload() as HubAccountStatePayload), weeklyCaps: lentWeeklyCaps(lentFor({ id: 'gizmo', remote: false }, people, lending, (o) => hubVault.lendable(o))!, poolLimits(cfg).weeklyCaps) }),
  });
  const caps = () => broker.state()?.weeklyCaps;

  setCap({ 'vault-loth-1': 95, 'vault-ben-own': 80 });
  await proxy.pushAll();
  assert.deepEqual(caps(), { [idOf('vault-loth-1')]: 95 }, "ben's own account is not lent to this project, so nothing about it is sent");

  await proxy.pushAll();
  assert.equal(pushes, 1, 'nothing changed: nothing sent');

  setCap('vault-loth-1=90');
  await proxy.pushAll();
  assert.deepEqual(caps(), { [idOf('vault-loth-1')]: 90 }, 'a change is sent at the next round, not at the lease refresh');

  setCap('vault-loth-1=off');
  await proxy.pushAll();
  assert.deepEqual(caps(), {}, 'a clear is sent as one');

  setCap('vault-loth-1=95');
  lending.set('loth', 'gizmo', false);
  await proxy.pushAll();
  assert.deepEqual(caps(), {}, 'lending switched off');
});

test('the lower of the two caps holds, the line says whose it is, and other settings stay', () => {
  const name = 'vault-ben-1';
  const cases: [Record<string, number> | undefined, number, number, RegExp][] = [
    [undefined, 95, 95, /\(cap 95%, set on the main portal\)/],
    [{ [name]: 90 }, 95, 90, /\(cap 90%, set in this project; the main portal's is 95%\)/],
    [{ [name]: 98 }, 95, 95, /\(cap 95%, set on the main portal\)/],
    [{ [name]: 95 }, 95, 95, /\(cap 95%, set on the main portal\)/],
  ];
  for (const [own, main, holds, line] of cases) {
    const limits = withMainCaps(limitsWith(own), { [name]: main });
    assert.equal(capOf(name, limits), holds);
    assert.match(judge(at(name, holds - 1), limits).shown, line);
    assert.notEqual(judge(at(name, holds - 1), limits).capped, true);
    const held = judge(at(name, holds), limits);
    assert.equal(held.capped, true);
    assert.match(held.why, line);
  }
  const mixed = withMainCaps(limitsWith({ local: 70 }), { [name]: 95 });
  assert.equal(capOf('local', mixed), 70, "the project's cap on an account the main portal has none for");
  assert.match(judge(at('local', 10), mixed).shown, /\(cap 70%\)/);
  assert.deepEqual(mainCapLines(mixed), ['Claude weekly cap: vault-ben-1 95%, set on the main portal']);
  assert.deepEqual(withMainCaps(limitsWith({ local: 70 }), {}), limitsWith({ local: 70 }), 'none sent: as before');
});

test("a project's own limit on an account (w11810) holds beside the cap", () => {
  const limits = { ...withMainCaps(limitsWith(), { a: 95 }), holds: { a: { why: 'gizmo used 40% of its 40%' } } };
  assert.match(judge(at('a', 50), limits).why, /gizmo used 40%/, 'the limit, under the cap');
  assert.match(judge(at('a', 96), limits).why, /cap 95%/, 'the cap, with the limit there too');
});

test('caps follow the entry, whatever its name in the project; an entry of its own there has none', () => {
  const entries = [
    { name: 'vault-loth-1-hub', kind: 'claude', fromHub: { id: 'h1' } },
    { name: 'vault-loth-1', kind: 'claude' },
    { name: 'google', kind: 'antigravity', fromHub: { id: 'h2' } },
  ];
  assert.deepEqual(mainCapsByName({ weeklyCaps: { h1: 95, h2: 50, gone: 10 } }, entries), { 'vault-loth-1-hub': 95 });
  assert.deepEqual(mainCapsByName(undefined, entries), {});
  assert.deepEqual(lentWeeklyCaps([{ id: 'h1', name: 'x' }, { id: 'h2', name: 'x', kind: 'antigravity' }], { x: 95 }), { h1: 95 });
});

test('a push without caps, or with unreadable ones, keeps the last known; so do a restart and a lease run out', (t) => {
  const dir = tmp(t);
  let now = 1_000_000;
  const broker = new CellAccountBroker(dir, () => now);
  broker.apply(checked(payload({ h1: 95 }, now)));
  for (const bad of [undefined, null, 'x', [], { h1: 'ninety' }, { h1: 101 }, { h1: -1 }, { 'bad id!': 90 }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`h${i}`, 90]))]) {
    now += 1000;
    broker.apply(checked(payload(bad, now)));
    assert.deepEqual(broker.state()?.weeklyCaps, { h1: 95 }, JSON.stringify(bad)?.slice(0, 60));
    assert.equal(broker.state()?.asOf, now, 'the rest of the push is taken');
  }
  now += 30 * ACCOUNT_LEASE_TTL_MS;
  const again = new CellAccountBroker(dir, () => now);
  assert.equal(again.isLeaseActive(), false);
  assert.deepEqual(again.state()?.weeklyCaps, { h1: 95 });
  again.apply(checked(payload({}, now)));
  assert.deepEqual(again.state()?.weeklyCaps, {}, 'an empty map is a clear');
});

test('a project takes a push with a field of a later release and leaves that field out', () => {
  const p = checkHubAccountState({ ...payload({ h1: 95 }), aFieldOfALaterRelease: { x: 1 } });
  assert.ok(typeof p !== 'string');
  assert.equal('aFieldOfALaterRelease' in p, false);
});
