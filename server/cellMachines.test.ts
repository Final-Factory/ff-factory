// w8913 S3 (docs/multi-project.md §4.5, §5): a cell issues and revokes the credential of a machine the hub assigns to its
// project, on the hub's signed channel only (POST /internal/machine-credential).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CellIdentity, cellInternal, signHeaders, type CellInternalDeps } from './cellIdentity.ts';
import { machineCredential, type CellMachineDeps } from './cellMachines.ts';
import { tmpDir } from './testTmp.ts';

function deps(known: string[] = []) {
  const calls: string[] = [];
  const logs: string[] = [];
  let n = 0;
  const d: CellMachineDeps = {
    has: (id) => known.includes(id),
    register: (id, cap) => (calls.push(`register ${id} ${cap}`), known.push(id), `tok-${++n}`),
    issue: (id) => (calls.push(`issue ${id}`), `tok-${++n}`),
    revoke: (id) => (calls.push(`revoke ${id}`), known.includes(id)),
    log: (l) => logs.push(l),
  };
  return { d, calls, logs };
}

test('machineCredential: issue makes the record with its cap or replaces the credential; revoke says whether it had one; a bad ask is 400; no token is logged', () => {
  const { d, calls, logs } = deps();
  assert.deepEqual(machineCredential(d, 'wingman', { machine: 'beast', action: 'issue', cap: 3 }), { status: 200, body: { ok: true, token: 'tok-1' } });
  assert.deepEqual(machineCredential(d, 'wingman', { machine: 'beast', action: 'issue' }), { status: 200, body: { ok: true, token: 'tok-2' } });
  assert.deepEqual(machineCredential(d, 'wingman', { machine: 'm5', action: 'issue' }).body, { ok: true, token: 'tok-3' });
  assert.deepEqual(calls, ['register beast 3', 'issue beast', 'register m5 2'], 'the default cap is 2');
  assert.deepEqual(machineCredential(d, 'wingman', { machine: 'beast', action: 'revoke' }), { status: 200, body: { ok: true, revoked: true } });
  assert.deepEqual(machineCredential(d, 'wingman', { machine: 'other', action: 'revoke' }).body, { ok: true, revoked: false });
  for (const bad of [undefined, 'x', {}, { machine: 'Beast', action: 'issue' }, { machine: '../x', action: 'issue' }, { machine: 'beast', action: 'delete' }, { machine: 'beast', action: 'issue', cap: 0 }, { machine: 'beast', action: 'issue', cap: 65 }, { machine: 'beast', action: 'issue', cap: 1.5 }, { machine: 'beast', action: 'issue', cap: '2' }]) {
    assert.equal(machineCredential(d, 'wingman', bad).status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.length, 5, 'a bad ask changes nothing');
  assert.ok(logs.length > 0 && !logs.some((l) => /tok-/.test(l)));
});

/** A request and a response as cellInternal sees them. */
function call(method: string, body: unknown) {
  const req = { method, url: '/internal/machine-credential', headers: {} } as unknown as http.IncomingMessage;
  const out: { status?: number; body?: unknown } = {};
  return { req, res: {} as http.ServerResponse, out, body };
}

test("cellInternal answers POST /internal/machine-credential with the cell's credential calls; a cell without them answers 404", async () => {
  const { d } = deps();
  const made = (withCred: boolean) => {
    const c = call('POST', { machine: 'beast', action: 'issue' });
    const internal: CellInternalDeps = {
      project: 'wingman',
      writePeople: () => assert.fail('not people'),
      closeUser: () => undefined,
      applySettings: () => assert.fail('not settings'),
      readJson: async () => c.body,
      send: (_res, status, body) => Object.assign(c.out, { status, body }),
      log: () => undefined,
      ...(withCred ? { machineCredential: (b: unknown) => machineCredential(d, 'wingman', b) } : {}),
    };
    return { c, internal };
  };
  const a = made(true);
  await cellInternal(a.internal, a.c.req, a.c.res, '/internal/machine-credential');
  assert.deepEqual(a.c.out, { status: 200, body: { ok: true, token: 'tok-1' } });
  const b = made(false);
  await cellInternal(b.internal, b.c.req, b.c.res, '/internal/machine-credential');
  assert.equal(b.c.out.status, 404);
  const g = made(true);
  g.c.req.method = 'GET';
  await cellInternal(g.internal, g.c.req, g.c.res, '/internal/machine-credential');
  assert.equal(g.c.out.status, 404, 'POST only');
});

test("only the hub's signed channel reaches /internal/machine-credential: a person's signature, none, or another peer is refused", (t) => {
  const dir = tmpDir('w8913-cred-', t);
  const secretFile = path.join(dir, 'secret');
  const key = randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, `${key}\n`);
  const now = 1_800_000_000_000;
  const cell = new CellIdentity({ project: 'wingman', hubPeer: 'loopback', secretFile }, (u) => u === 'scott', () => now);
  const p = '/internal/machine-credential';
  const req = (headers: Record<string, string>, peer = '127.0.0.1') => ({ method: 'POST', url: p, headers, socket: { remoteAddress: peer } }) as unknown as http.IncomingMessage;
  const why = (r: http.IncomingMessage) => {
    const v = cell.verify(r, p);
    return v.ok ? 'ok' : `${v.status} ${v.why}`;
  };
  assert.equal(why(req(signHeaders(key, 'wingman', 'hub', 'tailnet', 'POST', p, now))), 'ok');
  assert.equal(why(req(signHeaders(key, 'wingman', 'scott', 'tailnet', 'POST', p, now))), "403 /internal is the hub's");
  assert.equal(why(req({})), '401 not signed by the hub');
  assert.equal(why(req(signHeaders(key, 'wingman', 'hub', 'tailnet', 'POST', p, now), '100.64.0.9')), '403 not from the hub');
  assert.equal(why(req(signHeaders(randomBytes(32).toString('hex'), 'wingman', 'hub', 'tailnet', 'POST', p, now))), '401 a bad signature');
});
