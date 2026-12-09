// w8926 (docs/vault.md §15): an owner's Claude entries lent from the hub's vault to the project cells they allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ClaudeLending, checkLentBody, lentFor, type LendingPeople } from './claudeLending.ts';
import { CellProxy } from './cellProxy.ts';
import { Vault, newKeyText, type LentClaude } from './vault.ts';
import type { Auth } from './auth.ts';
import type { Projects } from './projects.ts';

/** Fake tokens built at run time, so no scanner mistakes them for real ones. */
const tok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const [A, B, C, D, E, F, G] = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(tok);

function vaultAt(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8926-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const file = path.join(dir, 'vault.json');
  return { dir, file, make: () => new Vault({ file, key: () => ({ file: keyFile }) }) };
}

const lent = (id: string, name: string, value: string, over: Partial<LentClaude> = {}): LentClaude => ({ id, name, owner: 'ben', share: 'owner', roles: ['workers', 'standing'], machines: ['*'], value, ...over });

test('a cell takes the hub entries: adopts its own copies, adds, rotates, regrants and takes back, and touches nothing else', (t) => {
  const { file, make } = vaultAt(t);
  const cell = make();
  // The copies pasted into the cell before (vault-ben-1 the same value as the hub's; vault-ben-2 an older one), and someone else's.
  cell.add({ name: 'vault-ben-1', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  cell.add({ name: 'vault-ben-2', kind: 'claude', value: B, owner: 'ben', share: 'owner' });
  cell.add({ name: 'cassidy-1', kind: 'claude', value: C, owner: 'cassidy', share: 'owner' });
  cell.add({ name: 'vault-ben-github', kind: 'github', value: ['ghp', '_', 'g'.repeat(36)].join(''), owner: 'ben', share: 'owner' });
  const owners = (p: string) => p === 'ben';
  const r1 = cell.syncFromHub([lent('h1', 'vault-ben-1', A), lent('h2', 'vault-ben-2', D), lent('h3', 'vault-ben-3', E, { email: 'ben@example.com' })], owners);
  assert.deepEqual(r1, { added: ['vault-ben-3'], adopted: ['vault-ben-1', 'vault-ben-2'], rotated: [], updated: [], removed: [], problems: [] });
  const by = (n: string) => cell.list().find((e) => e.name === n);
  assert.deepEqual(by('vault-ben-1')?.fromHub, { id: 'h1', adopted: true });
  assert.equal(by('vault-ben-2')?.last4, D.slice(-4), 'the older copy now holds the hub value');
  assert.deepEqual(by('vault-ben-3')?.fromHub, { id: 'h3' });
  assert.equal(by('vault-ben-3')?.email, 'ben@example.com');
  assert.equal(cell.reveal('vault-ben-3'), E);
  assert.equal(by('cassidy-1')?.fromHub, undefined);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(E.slice(13, 40)), 'sealed on disk');
  // The same push again writes nothing (the hub sends it every ten minutes).
  const before = fs.statSync(file).mtimeMs;
  const r2 = cell.syncFromHub([lent('h1', 'vault-ben-1', A), lent('h2', 'vault-ben-2', D), lent('h3', 'vault-ben-3', E, { email: 'ben@example.com' })], owners);
  assert.deepEqual([...r2.added, ...r2.adopted, ...r2.rotated, ...r2.updated, ...r2.removed], []);
  assert.equal(fs.statSync(file).mtimeMs, before);
  // A rotation and a new grant on the hub; vault-ben-1 withdrawn.
  const r3 = cell.syncFromHub([lent('h2', 'vault-ben-2', D, { machines: ['beast'] }), lent('h3', 'vault-ben-3', F, { email: 'ben@example.com' })], owners);
  assert.deepEqual(r3, { added: [], adopted: [], rotated: ['vault-ben-3'], updated: ['vault-ben-2'], removed: ['vault-ben-1'], problems: [] });
  assert.equal(cell.reveal('vault-ben-3'), F);
  assert.deepEqual(by('vault-ben-2')?.machines, ['beast']);
  assert.equal(by('vault-ben-1'), undefined, 'an adopted copy goes too: the owner took it back');
  // Nothing allowed: every hub entry goes, the cell's own entries stay.
  const r4 = cell.syncFromHub([], owners);
  assert.deepEqual(r4.removed.sort(), ['vault-ben-2', 'vault-ben-3']);
  assert.deepEqual(cell.list().map((e) => e.name).sort(), ['cassidy-1', 'vault-ben-github']);
});

test("a cell refuses what it must not take: a non-owner's entry, someone else's value or name, a bad value", (t) => {
  const { make } = vaultAt(t);
  const cell = make();
  cell.add({ name: 'cassidy-1', kind: 'claude', value: C, owner: 'cassidy', share: 'owner' });
  cell.add({ name: 'shared', kind: 'claude', value: G, owner: 'cassidy', share: 'owner' });
  const r = cell.syncFromHub(
    [
      lent('h1', 'lothsahn-1', A, { owner: 'lothsahn' }),
      lent('h2', 'ben-x', C),
      lent('h3', 'shared', D),
      lent('h4', 'ben-bad', 'not a token'),
      lent('h5', 'ben-twice', E),
      lent('h5', 'ben-twice-2', F),
      lent('h6', 'ben-m', B, { machines: ['NOT A MACHINE!'] }),
    ],
    (p) => p === 'ben',
  );
  assert.deepEqual(r.added, ['shared-hub', 'ben-twice']);
  assert.equal(r.problems.length, 5, r.problems.join(' | '));
  assert.match(r.problems.join(' | '), /lothsahn-1: its owner lothsahn is not an owner/);
  assert.match(r.problems.join(' | '), /ben-x: its value is already here as cassidy-1/);
  assert.equal(cell.list().find((e) => e.name === 'shared')?.owner, 'cassidy', "someone else's entry of that name is left alone");
  assert.ok(!JSON.stringify(r).includes(C.slice(13, 40)) && !JSON.stringify(r).includes(D.slice(13, 40)), 'the answer names entries, never a value');
});

test('lendable: only the owner\'s own enabled Claude entries, never one the vault was lent', (t) => {
  const { make } = vaultAt(t);
  const hub = make();
  hub.add({ name: 'vault-ben-1', kind: 'claude', value: A, owner: 'ben', share: 'owner', email: 'ben@example.com' });
  hub.add({ name: 'vault-ben-2', kind: 'claude', value: B, owner: 'ben', share: 'owner' });
  hub.update('vault-ben-2', { disabled: true });
  hub.add({ name: 'loth-1', kind: 'claude', value: C, owner: 'lothsahn', share: 'owner' });
  hub.add({ name: 'ben-github', kind: 'github', value: ['ghp', '_', 'h'.repeat(36)].join(''), owner: 'ben', share: 'owner' });
  hub.syncFromHub([lent('far', 'from-elsewhere', D)], () => true);
  const got = hub.lendable('ben');
  assert.deepEqual(got.map((e) => [e.name, e.email, e.value === A]), [['vault-ben-1', 'ben@example.com', true]]);
  assert.deepEqual(hub.lendable('lothsahn').map((e) => e.name), ['loth-1']);
});

function people(admin: string, roles: Record<string, Record<string, 'owner' | 'member'>>): LendingPeople {
  return { accounts: () => Object.keys(roles).map((userId) => ({ userId })), isAdmin: (u) => u === admin, roleIn: (u, p) => (u ? roles[u]?.[p] : undefined) };
}

test("lending: on by default for the admin's own projects only, each person's own choice, and a remote cell gets only entries granted to its machine", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8926-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const l = new ClaudeLending(dir);
  const p = people('ben', { ben: { wingman: 'owner', 'lens-scout': 'owner' }, lothsahn: { wingman: 'owner', 'lens-scout': 'owner' }, scott: { wingman: 'member' } });
  const pools: Record<string, LentClaude[]> = {
    ben: [lent('b1', 'vault-ben-1', A), lent('b2', 'vault-ben-m5', B, { machines: ['m5'] }), lent('b3', 'vault-ben-beast', C, { machines: ['beast'] })],
    lothsahn: [lent('l1', 'loth-1', D, { owner: 'lothsahn' })],
    scott: [lent('s1', 'scott-1', E, { owner: 'scott' })],
  };
  const names = (cell: { id: string; remote: boolean; machine?: string }) => lentFor(cell, p, l, (o) => pools[o] ?? []).map((e) => e.name);
  const wingman = { id: 'wingman', remote: true, machine: 'beast' };
  assert.deepEqual(names(wingman), ['vault-ben-1', 'vault-ben-beast'], "Ben's by default; not the m5-only entry on BEAST; not Lothsahn's pool; never a member's");
  assert.deepEqual(names({ id: 'wingman', remote: true }), ['vault-ben-1'], 'a remote cell with no machine named gets only "*" entries');
  assert.deepEqual(names({ id: 'lens-scout', remote: false }), ['vault-ben-1', 'vault-ben-m5', 'vault-ben-beast'], 'a cell on the hub VM holds them where the hub does');
  assert.deepEqual(names({ id: 'legal', remote: false }), [], 'nobody owns it: nothing');
  l.set('lothsahn', 'wingman', true);
  l.set('scott', 'wingman', true);
  assert.deepEqual(names(wingman), ['vault-ben-1', 'vault-ben-beast', 'loth-1'], "Lothsahn's by his own choice; a member's choice lends nothing");
  l.set('ben', 'wingman', false);
  assert.deepEqual(names(wingman), ['loth-1']);
  assert.equal(new ClaudeLending(dir).choice('ben', 'wingman'), false, 'kept on disk');
  l.set('ben', 'wingman', undefined);
  assert.equal(l.choice('ben', 'wingman'), undefined, 'back to the default');
  assert.ok(l.lends(p, 'ben', 'wingman'));
});

test('the cell checks the body: entries, their fields and their count', () => {
  assert.equal(typeof checkLentBody({ entries: [lent('h1', 'n', A)] }), 'object');
  assert.match(String(checkLentBody([])), /not a JSON object/);
  assert.match(String(checkLentBody({ entries: 'x' })), /not a list/);
  assert.match(String(checkLentBody({ entries: Array.from({ length: 33 }, (_, i) => lent(`h${i}`, 'n', A)) })), /more than 32/);
  assert.match(String(checkLentBody({ entries: [{ ...lent('h1', 'n', A), share: 'everyone' }] })), /share/);
  assert.match(String(checkLentBody({ entries: [{ ...lent('h1', 'n', A), roles: ['root'] }] })), /roles/);
  assert.match(String(checkLentBody({ entries: [{ ...lent('h1', 'n', A), machines: [] }] })), /machines/);
  assert.match(String(checkLentBody({ entries: [{ id: 'h1', name: 'n', owner: 'ben' }] })), /lacks/);
});

test('the hub sends each cell what it is lent: a change goes out, the same list is not sent again, an old cell is said once, and no token is logged', { timeout: 30_000 }, async (t) => {
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'w8926-'));
  t.after(() => fs.rmSync(secrets, { recursive: true, force: true }));
  fs.mkdirSync(path.join(secrets, 'cells'));
  const got: Record<string, string[]> = { new: [], old: [] };
  const servers: http.Server[] = [];
  const cells: { id: string; protocol: 'http:'; host: string; port: number; remote: boolean }[] = [];
  for (const id of ['new', 'old']) {
    fs.writeFileSync(path.join(secrets, 'cells', id), `${randomBytes(32).toString('hex')}\n`);
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c));
      req.on('end', () => {
        if (req.url !== '/internal/claude') return void res.end('{}');
        if (id === 'old') {
          res.statusCode = 404;
          return void res.end('{"error":"no such internal call"}');
        }
        got[id].push(body);
        res.end(JSON.stringify({ added: ['vault-ben-1'], adopted: [], rotated: [], updated: [], removed: [], problems: [] }));
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    cells.push({ id, protocol: 'http:', host: '127.0.0.1', port: (s.address() as { port: number }).port, remote: false });
  }
  t.after(() => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  const logs: string[] = [];
  let entries = [lent('h1', 'vault-ben-1', A)];
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => cells, list: () => [] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: (line) => logs.push(line),
    claude: (cell) => (cell.id === 'new' ? entries : entries),
  });
  await proxy.pushAll();
  assert.equal(got.new.length, 1);
  assert.equal((JSON.parse(got.new[0]) as { entries: LentClaude[] }).entries[0].value, A, 'the cell gets the token');
  await proxy.pushAll();
  assert.equal(got.new.length, 1, 'the same list is not sent again');
  entries = [lent('h1', 'vault-ben-1', B)];
  await proxy.pushAll();
  assert.equal(got.new.length, 2, 'a rotation goes out at once');
  await proxy.pushAll(true);
  assert.equal(logs.filter((l) => l.includes('cell old: takes no lent Claude entries yet')).length, 1, 'an old cell is said once');
  assert.ok(logs.some((l) => /cell new: lent Claude entries: 1 added/.test(l)), logs.join(' | '));
  const all = logs.join('\n');
  assert.ok(!all.includes(A.slice(13, 40)) && !all.includes(B.slice(13, 40)), 'no token in the log');
  assert.ok(!JSON.stringify([...(proxy as unknown as { sent: Map<string, unknown> }).sent.values()]).includes(B.slice(13, 40)), 'only a hash of what was sent is kept');
});
