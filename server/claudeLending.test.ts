// w8926 (docs/vault.md §17): an owner's Claude entries lent from the hub's vault to the project cells they allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ClaudeLending, LENDING_FILE, checkCellMachines, checkLentBody, lentFor, type LendingPeople } from './claudeLending.ts';
import { CellProxy } from './cellProxy.ts';
import { Vault, fingerprintOf, newKeyText, type LentClaude } from './vault.ts';
import type { Auth } from './auth.ts';
import { Projects } from './projects.ts';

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
  cell.add({ name: 'vault-ben-2', kind: 'claude', value: B, owner: 'ben', share: 'owner', email: 'ben@example.com' });
  cell.add({ name: 'vault-ben-4', kind: 'claude', value: G, owner: 'ben', share: 'owner' });
  cell.add({ name: 'cassidy-1', kind: 'claude', value: C, owner: 'cassidy', share: 'owner' });
  cell.add({ name: 'vault-ben-github', kind: 'github', value: ['ghp', '_', 'g'.repeat(36)].join(''), owner: 'ben', share: 'owner' });
  const owners = (p: string) => p === 'ben';
  const first = [lent('h1', 'vault-ben-1', A), lent('h2', 'vault-ben-2', D, { email: 'ben@example.com' }), lent('h3', 'vault-ben-3', E, { email: 'ben@example.com' }), lent('h4', 'vault-ben-4', F)];
  const r1 = cell.syncFromHub(first, owners);
  assert.deepEqual(r1, { added: ['vault-ben-3', 'vault-ben-4-hub'], adopted: ['vault-ben-1', 'vault-ben-2'], rotated: [], updated: [], removed: [], problems: [] });
  const by = (n: string) => cell.list().find((e) => e.name === n);
  assert.deepEqual(by('vault-ben-1')?.fromHub, { id: 'h1', adopted: true });
  assert.equal(by('vault-ben-2')?.last4, D.slice(-4), 'the older copy of the same account (same email) now holds the hub value');
  assert.equal(cell.reveal('vault-ben-4'), G, 'a same-name copy with no email to prove its account is kept as it was');
  assert.equal(by('vault-ben-4')?.fromHub, undefined);
  assert.equal(cell.reveal('vault-ben-4-hub'), F);
  assert.deepEqual(by('vault-ben-3')?.fromHub, { id: 'h3' });
  assert.equal(by('vault-ben-3')?.email, 'ben@example.com');
  assert.equal(cell.reveal('vault-ben-3'), E);
  assert.equal(by('cassidy-1')?.fromHub, undefined);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(E.slice(13, 40)), 'sealed on disk');
  // The same push again writes nothing (the hub sends it every ten minutes).
  const before = fs.statSync(file).mtimeMs;
  const r2 = cell.syncFromHub(first, owners);
  assert.deepEqual([...r2.added, ...r2.adopted, ...r2.rotated, ...r2.updated, ...r2.removed], []);
  assert.equal(fs.statSync(file).mtimeMs, before);
  // A rotation and a new grant on the hub; vault-ben-1 withdrawn.
  const r3 = cell.syncFromHub([lent('h2', 'vault-ben-2', D, { machines: ['beast'], email: 'ben@example.com' }), lent('h3', 'vault-ben-3', B, { email: 'ben@example.com' })], owners);
  assert.deepEqual(r3, { added: [], adopted: [], rotated: ['vault-ben-3'], updated: ['vault-ben-2'], removed: ['vault-ben-1', 'vault-ben-4-hub'], problems: [] });
  assert.equal(cell.reveal('vault-ben-3'), B);
  assert.deepEqual(by('vault-ben-2')?.machines, ['beast']);
  assert.equal(by('vault-ben-1'), undefined, 'an adopted copy goes too: the owner took it back');
  // Nothing allowed: every hub entry goes, the cell's own entries stay.
  const r4 = cell.syncFromHub([], owners);
  assert.deepEqual(r4.removed.sort(), ['vault-ben-2', 'vault-ben-3']);
  assert.deepEqual(cell.list().map((e) => e.name).sort(), ['cassidy-1', 'vault-ben-4', 'vault-ben-github']);
});

test("a cell refuses what it must not take: a non-owner's entry, someone else's value or name, a bad value", (t) => {
  const { make } = vaultAt(t);
  const cell = make();
  cell.add({ name: 'cassidy-1', kind: 'claude', value: C, owner: 'cassidy', share: 'owner' });
  cell.add({ name: 'shared', kind: 'claude', value: G, owner: 'cassidy', share: 'owner' });
  cell.add({ name: 'ben-off', kind: 'claude', value: F, owner: 'ben', share: 'owner' });
  cell.update('ben-off', { disabled: true });
  const r = cell.syncFromHub(
    [
      lent('h1', 'lothsahn-1', A, { owner: 'lothsahn' }),
      lent('h2', 'ben-x', C),
      lent('h3', 'shared', D),
      lent('h4', 'ben-bad', 'not a token'),
      lent('h5', 'ben-twice', E),
      lent('h5', 'ben-twice-2', A),
      lent('h7', 'ben-again', F),
      lent('h6', 'ben-m', B, { machines: ['NOT A MACHINE!'] }),
    ],
    (p) => p === 'ben',
  );
  assert.deepEqual(r.added, ['shared-hub', 'ben-twice']);
  assert.equal(r.problems.length, 6, r.problems.join(' | '));
  assert.match(r.problems.join(' | '), /ben-again: its value is already here as ben-off, switched off here/);
  assert.equal(cell.list().find((e) => e.name === 'ben-off')?.disabled, true, 'a copy switched off here stays off');
  assert.match(r.problems.join(' | '), /lothsahn-1: its owner lothsahn is not a member of this project/);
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
  const got = hub.lendable('ben') ?? [];
  assert.deepEqual(got.map((e) => [e.name, e.email, e.value === A]), [['vault-ben-1', 'ben@example.com', true]]);
  assert.deepEqual(hub.lendable('lothsahn')?.map((e) => e.name), ['loth-1']);
});

test('lendable answers nothing, not a short list, when the hub key cannot open the entries', (t) => {
  const { dir, file, make } = vaultAt(t);
  const hub = make();
  hub.add({ name: 'vault-ben-1', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  const other = path.join(dir, 'other.key');
  fs.writeFileSync(other, newKeyText(), { mode: 0o600 });
  fs.chmodSync(other, 0o600);
  assert.equal(new Vault({ file, key: () => ({ file: other }) }).lendable('ben'), undefined, 'a wrong key: the cells keep what they hold');
  assert.equal(new Vault({ file, key: () => ({ file: path.join(dir, 'gone.key') }) }).lendable('ben'), undefined, 'no key');
});

/** The hub's logins as lending sees them: the admin owns every project (auth.ts projectRole), as on the live hub. */
function people(admin: string, roles: Record<string, Record<string, 'owner' | 'member'>>): LendingPeople {
  return { accounts: () => [admin, ...Object.keys(roles)].map((userId) => ({ userId })), roleIn: (u, p) => (u === admin ? 'owner' : u ? roles[u]?.[p] : undefined) };
}

test("lending (w10805): default-ON across projects with explicit opt-out, admin restrictions, personal privacy, and remote machine filtering", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8926-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const l = new ClaudeLending(dir);
  const p = people('ben', { lothsahn: { wingman: 'owner', 'lens-scout': 'owner' }, scott: { wingman: 'member' } });
  const pools: Record<string, LentClaude[]> = {
    ben: [
      lent('b1', 'vault-ben-1', A, { share: 'anyone' }),
      lent('b2', 'vault-ben-m5', B, { share: 'anyone', machines: ['m5'] }),
      lent('b3', 'vault-ben-beast', C, { share: 'anyone', machines: ['beast'] }),
    ],
    lothsahn: [lent('l1', 'loth-1', D, { owner: 'lothsahn', share: 'owner' })],
    scott: [lent('s1', 'scott-1', E, { owner: 'scott', share: 'owner' })],
  };
  const names = (cell: { id: string; remote: boolean; machine?: string; pool?: { mode: 'off' | 'allowlist'; allow?: string[] } }) =>
    (lentFor(cell, p, l, (o) => pools[o] ?? []) ?? []).map((e) => e.name);
  const wingman = { id: 'wingman', remote: true, machine: 'beast' };
  // Default-ON: wingman gets Ben's matching entries + Lothsahn's and Scott's personal entries (they belong to wingman), NOT vault-ben-m5.
  assert.deepEqual(names(wingman), ['vault-ben-1', 'vault-ben-beast', 'loth-1', 'scott-1']);
  assert.deepEqual(names({ id: 'wingman', remote: true }), ['vault-ben-1', 'loth-1', 'scott-1'], 'a remote cell with no machine named gets only "*" entries');
  assert.deepEqual(names({ id: 'lens-scout', remote: false }), ['vault-ben-1', 'vault-ben-m5', 'vault-ben-beast', 'loth-1'], 'lens-scout gets Ben pool + Lothsahn personal (not Scott personal)');
  assert.deepEqual(names({ id: 'legal', remote: false }), ['vault-ben-1', 'vault-ben-m5', 'vault-ben-beast'], 'legal gets shared pool entries only (neither Lothsahn nor Scott is in legal)');
  assert.deepEqual(names({ id: 'legal', remote: false, pool: { mode: 'off' } }), [], 'admin-restricted project gets nothing');
  assert.equal(lentFor(wingman, p, l, (o) => (o === 'ben' ? undefined : [])), undefined, "an owner's entries unreadable: nothing is sent, not a short list");
  // Explicit opt-out still works and persists on disk
  l.set('ben', 'wingman', false);
  assert.deepEqual(names(wingman), ['loth-1', 'scott-1']);
  assert.equal(new ClaudeLending(dir).choice('ben', 'wingman'), false, 'kept on disk');
  assert.equal(l.lends('ben', 'wingman'), false, 'explicitly opted out');
  // w10948: an owner leaves out a project they hold no role in: their shared entry stops going there, nobody else's.
  pools.lothsahn!.push(lent('l2', 'loth-shared', F, { owner: 'lothsahn', share: 'anyone' }));
  const legal = { id: 'legal', remote: true };
  assert.deepEqual(names(legal), ['vault-ben-1', 'loth-shared']);
  l.set('lothsahn', 'legal', false);
  assert.equal(l.lends('lothsahn', 'legal'), false);
  assert.deepEqual(names(legal), ['vault-ben-1']);
  l.set('ben', 'wingman', undefined);
  assert.equal(l.choice('ben', 'wingman'), undefined, 'back to the default');
  assert.equal(l.lends('ben', 'wingman'), true, 'the default is on (w10805)');
});

test('the cell checks the body: entries, their fields and their count', () => {
  assert.equal(typeof checkLentBody({ entries: [lent('h1', 'n', A)] }), 'object');
  assert.equal(checkLentBody({ probe: true }), 'probe');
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
  const got: Record<string, string[]> = { new: [], old: [], keyless: [] };
  const servers: http.Server[] = [];
  const cells: { id: string; protocol: 'http:'; host: string; port: number; remote: boolean }[] = [];
  for (const id of ['new', 'old', 'keyless']) {
    fs.writeFileSync(path.join(secrets, 'cells', id), `${randomBytes(32).toString('hex')}\n`);
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c));
      req.on('end', () => {
        if (req.url !== '/internal/claude') return void res.end('{}');
        got[id].push(body);
        if (id === 'old') {
          res.statusCode = 404;
          return void res.end('{"error":"no such internal call"}');
        }
        if ((JSON.parse(body) as { probe?: boolean }).probe) {
          res.statusCode = id === 'keyless' ? 503 : 200;
          return void res.end(id === 'keyless' ? '{"error":"this project has no vault key loaded"}' : '{"probe":"ok"}');
        }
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
  let entries: LentClaude[] | undefined = [lent('h1', 'vault-ben-1', A)];
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => cells, list: () => [] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: (line) => logs.push(line),
    claude: () => entries,
  });
  const tokenIn = (bodies: string[], v: string) => bodies.some((b) => b.includes(v.slice(13, 40)));
  await proxy.pushAll();
  assert.deepEqual(got.new.map((b) => Object.keys(JSON.parse(b) as object)), [['probe'], ['entries']], 'asked first, then sent');
  assert.equal((JSON.parse(got.new[1]) as { entries: LentClaude[] }).entries[0].value, A, 'the cell gets the token');
  await proxy.pushAll();
  assert.equal(got.new.length, 2, 'the same list is not sent again');
  entries = [lent('h1', 'vault-ben-1', B)];
  await proxy.pushAll();
  assert.equal(got.new.length, 3, 'a rotation goes out at once, with no second probe');
  await proxy.pushAll(true);
  assert.equal(logs.filter((l) => l.includes('cell old: takes no lent Claude entries yet')).length, 1, 'an old cell is said once');
  assert.ok(!tokenIn(got.old, A) && !tokenIn(got.old, B) && got.old.length >= 1, 'an old cell is asked, never sent a token');
  assert.ok(!tokenIn(got.keyless, A) && !tokenIn(got.keyless, B) && got.keyless.length >= 1, 'a cell with no vault key is asked, never sent a token');
  // The hub's own key cannot open them: nothing goes, so the cell keeps what it holds; said once.
  entries = undefined;
  const before = got.new.length;
  await proxy.pushAll(true);
  await proxy.pushAll(true);
  assert.equal(got.new.length, before, 'no list sent while held');
  assert.equal(logs.filter((l) => l.includes('cell new: lent Claude entries held back')).length, 1);
  // Archiving takes them back first.
  entries = [lent('h1', 'vault-ben-1', B)];
  assert.equal(await proxy.takeBackClaude('new'), undefined);
  assert.deepEqual(JSON.parse(got.new[got.new.length - 1]), { entries: [] });
  assert.equal(await proxy.takeBackClaude('old'), undefined, 'an old cell never held any');
  assert.equal(await proxy.takeBackClaude('keyless'), undefined, 'a cell with no vault key still drops what it was lent (a removal needs no key)');
  assert.ok(logs.some((l) => /cell new: lent Claude entries: 1 added/.test(l)), logs.join(' | '));
  const all = logs.join('\n');
  assert.ok(!all.includes(A.slice(13, 40)) && !all.includes(B.slice(13, 40)), 'no token in the log');
  assert.ok(!JSON.stringify([...(proxy as unknown as { sent: Map<string, unknown> }).sent.values()]).includes(B.slice(13, 40)), 'only a hash of what was sent is kept');
});

test("w8912: an owner's Antigravity CLI sign-in is lent like a Claude token, and the cell's agy runs take it", (t) => {
  const hubAt = vaultAt(t);
  const hub = hubAt.make();
  // A sign-in bundle bigger than a Claude token's 4096 limit, as agy writes it (built at run time: no real credential).
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/oauth_creds.json': Buffer.from('x'.repeat(6000)).toString('base64') } });
  hub.add({ name: 'vault-ben-1', kind: 'claude', value: A, owner: 'ben', share: 'owner' });
  hub.add({ name: 'agy-ben', kind: 'antigravity', value: bundle, owner: 'ben', share: 'owner' });
  hub.add({ name: 'agy-scott', kind: 'antigravity', value: bundle.replace('eHh4', 'eXl5'), owner: 'scott', share: 'owner' });
  const theirs = hub.lendable('ben')!;
  assert.deepEqual(theirs.map((e) => [e.name, e.kind ?? 'claude']), [['vault-ben-1', 'claude'], ['agy-ben', 'antigravity']]);
  // Through the wire and the cell's check, as CellProxy sends it.
  const body = checkLentBody(JSON.parse(JSON.stringify({ entries: theirs })));
  assert.ok(Array.isArray(body), String(body));
  assert.equal((body as LentClaude[])[1].kind, 'antigravity');
  assert.equal((body as LentClaude[])[0].kind, undefined, 'a Claude entry goes as before, so an older cell still takes it');
  assert.match(String(checkLentBody({ entries: [{ ...theirs[1], kind: 'github' }] })), /kind/);
  assert.match(String(checkLentBody({ entries: [{ ...theirs[0], value: 'x'.repeat(5000) }] })), /lacks/, 'a Claude value keeps its 4096 limit');
  const cell = vaultAt(t).make();
  assert.equal(cell.agyFor('ben'), undefined);
  const r = cell.syncFromHub(body as LentClaude[], (p) => p === 'ben');
  assert.deepEqual(r.added, ['vault-ben-1', 'agy-ben']);
  assert.deepEqual(r.problems, []);
  const e = cell.list().find((x) => x.name === 'agy-ben');
  assert.equal(e?.kind, 'antigravity');
  assert.deepEqual(e?.fromHub, { id: theirs[1].id });
  assert.equal(cell.agyFor('ben')?.token, bundle, "Ben's agy sessions on the cell run on the lent sign-in");
  assert.equal(cell.agyFor('scott')?.token, bundle, 'lent here, it serves every member of the project (w10805)');
  // The same push writes nothing; renaming on the hub (w9697: agy-ben -> vault-ben-4) propagates to the cell.
  assert.deepEqual(cell.syncFromHub(body as LentClaude[], (p) => p === 'ben').added, []);
  hub.rename('agy-ben', 'vault-ben-4');
  const renamed = hub.lendable('ben')!;
  const rRen = cell.syncFromHub(renamed, (p) => p === 'ben');
  assert.deepEqual(rRen.updated, ['vault-ben-4']);
  assert.deepEqual(rRen.problems, []);
  assert.equal(cell.list().find((x) => x.name === 'agy-ben'), undefined);
  assert.equal(cell.list().find((x) => x.name === 'vault-ben-4')?.fromHub?.id, theirs[1].id);
  assert.equal(cell.agyFor('ben')?.token, bundle);
  // Withdrawing it takes it back.
  assert.deepEqual(cell.syncFromHub([renamed[0]], (p) => p === 'ben').removed, ['vault-ben-4']);
  assert.equal(cell.agyFor('ben'), undefined);
});

test('w10803: remote cell receives lent entries granted to assigned or enrolled worker machines, not cell.machine alone', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10803-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const l = new ClaudeLending(dir);
  const p = people('ben', {});
  l.set('ben', 'lens-scout', true);
  const pools: Record<string, LentClaude[]> = {
    ben: [
      lent('b1', 'vault-ben-all', A, { machines: ['*'] }),
      lent('b2', 'vault-ben-host', B, { machines: ['beast'] }),
      lent('b3', 'vault-ben-cassidy', C, { machines: ['cassidy-pc'] }),
      lent('b4', 'vault-ben-m5', D, { machines: ['M5'] }),
      lent('b5', 'vault-ben-other', E, { machines: ['unrelated-box'] }),
    ],
  };
  const got = lentFor({ id: 'lens-scout', remote: true, machine: 'beast', machines: ['cassidy-pc', 'm5'] }, p, l, (o) => pools[o] ?? []) ?? [];
  assert.deepEqual(got.map((e) => e.name), ['vault-ben-all', 'vault-ben-host', 'vault-ben-cassidy', 'vault-ben-m5']);
});

test('w10803: transient probe failure (status 0 / 5xx) uses bounded short backoff (15s -> 30s -> 60s) instead of 10m suppression and discovers cell machines on recovery', { timeout: 30_000 }, async (t) => {
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'w10803-probe-'));
  t.after(() => fs.rmSync(secrets, { recursive: true, force: true }));
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'lens'), `${randomBytes(32).toString('hex')}\n`);

  let mode: 'drop' | '503' | 'ok' = 'drop';
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      if (req.url !== '/internal/claude') return void res.end('{}');
      received.push(body);
      const parsed = JSON.parse(body) as { probe?: boolean };
      if (parsed.probe) {
        if (mode === 'drop') {
          req.socket.destroy();
          return;
        }
        if (mode === '503') {
          res.statusCode = 503;
          return void res.end('{"error":"vault temporarily locked"}');
        }
        res.statusCode = 200;
        return void res.end(JSON.stringify({ probe: 'ok', machines: ['cassidy-pc'] }));
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ added: ['vault-ben-cassidy'], adopted: [], rotated: [], updated: [], removed: [], problems: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  const cells = [{ id: 'lens', protocol: 'http:' as const, host: '127.0.0.1', port, remote: true }];

  let clockMs = 1_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10803-lending-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lending = new ClaudeLending(dir);
  const p = people('ben', {});
  lending.set('ben', 'lens', true);
  const entries = [lent('b1', 'vault-ben-cassidy', A, { machines: ['cassidy-pc'] })];

  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => cells, list: () => [{ id: 'lens', name: 'Lens', cell: { url: `http://127.0.0.1:${port}`, machine: 'beast' }, approvedMachines: ['cassidy-pc'] }] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
    now: () => clockMs,
    claude: (cell) => lentFor({ id: cell.id, remote: cell.remote, machine: 'beast', machines: proxy.enrolledMachinesOf(cell.id) }, p, lending, () => entries),
  });

  // 1st failure (status 0 / connection cut): 15s backoff, NOT 10m sent suppression.
  await proxy.pushAll();
  assert.equal(received.length, 1, 'initial probe sent');
  assert.equal((proxy as unknown as { sent: Map<string, unknown> }).sent.has('lens /internal/claude'), false, 'transient probe failure does not write sent map');

  // Within 15s backoff: skipped.
  clockMs += 10_000;
  await proxy.pushAll();
  assert.equal(received.length, 1, 'suppressed during 15s backoff');

  // At 15s: retries (2nd failure, 503 -> 30s backoff).
  mode = '503';
  clockMs += 5_000;
  await proxy.pushAll();
  assert.equal(received.length, 2, 'retried promptly at 15s');

  // At +20s (< 30s): skipped.
  clockMs += 20_000;
  await proxy.pushAll();
  assert.equal(received.length, 2, 'suppressed during 30s backoff');

  // At +30s: retries (3rd failure, 503 -> 60s backoff).
  clockMs += 10_000;
  await proxy.pushAll();
  assert.equal(received.length, 3, 'retried at 30s');

  // At +59s (< 60s): skipped.
  clockMs += 59_000;
  await proxy.pushAll();
  assert.equal(received.length, 3, 'suppressed during 60s backoff');

  // At +60s: retries (4th failure -> still capped at 60s, never 120s or 10m).
  clockMs += 1_000;
  await proxy.pushAll();
  assert.equal(received.length, 4, 'retried at 60s');

  // At +60s again: cell recovers and reports enrolled worker machine cassidy-pc -> immediately receives lent entry!
  mode = 'ok';
  clockMs += 60_000;
  await proxy.pushAll();
  assert.equal(received.length, 6, 'probe succeeded at bounded 60s cap and immediately pushed entries');
  const pushed = JSON.parse(received[5]) as { entries: LentClaude[] };
  assert.deepEqual(pushed.entries.map((e) => e.name), ['vault-ben-cassidy'], 'entry granted to discovered enrolled worker machine was delivered');
});

test('w10946: checkCellMachines allows hub-known machines (active assigned, cell.machine, approvedMachines) and ignores unapproved reported names', () => {
  const res = checkCellMachines(
    {
      cell: { machine: 'beast' },
      machines: { m3: { lapsed: false }, oldbox: { lapsed: true } },
      approvedMachines: ['cassidy-pc'],
    },
    ['BEAST', 'm3', 'cassidy-pc', 'm5', 'oldbox', 'M5'],
  );
  assert.deepEqual(res.allowed, ['m3', 'cassidy-pc']);
  assert.deepEqual(res.ignored, ['m5', 'oldbox']);
});

test('w10946: pre-existing remote project auto-approves today machines once on first probe, then ignores and logs new unapproved names', { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10946-legacy-'));
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'w10946-sec-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(secrets, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'lens'), `${randomBytes(32).toString('hex')}\n`);

  let reportedMachines = ['cassidy-pc'];
  const pushedEntries: string[][] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      if (req.url !== '/internal/claude') return void res.end('{}');
      const parsed = JSON.parse(body) as { probe?: boolean; entries?: LentClaude[] };
      if (parsed.probe) {
        res.statusCode = 200;
        return void res.end(JSON.stringify({ probe: 'ok', machines: reportedMachines }));
      }
      pushedEntries.push((parsed.entries ?? []).map((e) => e.name));
      res.statusCode = 200;
      res.end(JSON.stringify({ added: [], adopted: [], rotated: [], updated: [], removed: [], problems: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;

  // Write a pre-w10946 projects.json record (approvedMachines omitted).
  fs.writeFileSync(
    path.join(dir, 'projects.json'),
    JSON.stringify({ projects: [{ id: 'lens', name: 'Lens', cell: { url: `http://127.0.0.1:${port}`, machine: 'beast' } }] }, null, 2),
  );
  const projects = new Projects(dir, () => 'Final Factory');
  const lending = new ClaudeLending(dir);
  const p = people('ben', {});
  lending.set('ben', 'lens', true);
  const entries = [
    lent('b1', 'vault-ben-cassidy', A, { machines: ['cassidy-pc'] }),
    lent('b2', 'vault-ben-m5', B, { machines: ['m5'] }),
  ];

  const logs: string[] = [];
  let clockMs = 1_000_000;
  const makeProxy = () =>
    new CellProxy({
      auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
      projects,
      secretsDir: secrets,
      machineLinkMode: () => 'tailnet' as never,
      publicUrl: () => undefined,
      send: () => undefined,
      log: (line) => logs.push(line),
      now: () => clockMs,
      claude: (cell) => {
        const proj = projects.list().find((pr) => pr.id === cell.id);
        return lentFor({ id: cell.id, remote: true, machine: proj?.cell?.machine, machines: checkCellMachines(proj, []).allowed, pool: proj?.pool }, p, lending, () => entries);
      },
    });

  // First probe: auto-approves cassidy-pc and delivers its entry.
  const proxy1 = makeProxy();
  await proxy1.pushAll();
  assert.deepEqual(projects.list().find((pr) => pr.id === 'lens')?.approvedMachines, ['cassidy-pc']);
  assert.deepEqual(pushedEntries.at(-1), ['vault-ben-cassidy']);
  assert.ok(logs.some((l) => l.includes("approved today's directly-enrolled machine(s)") && l.includes('cassidy-pc')));

  // Simulate compromised cell later claiming m5 too (fresh proxy forces re-probe).
  reportedMachines = ['cassidy-pc', 'm5'];
  clockMs += 1_000;
  const proxy2 = makeProxy();
  await proxy2.pushAll();
  assert.deepEqual(projects.list().find((pr) => pr.id === 'lens')?.approvedMachines, ['cassidy-pc'], 'approvedMachines stays locked after bootstrap');
  assert.deepEqual(proxy2.unapprovedMachinesOf('lens'), ['m5']);
  assert.deepEqual(pushedEntries.at(-1), ['vault-ben-cassidy'], 'unapproved m5 entry is NOT lent');
  assert.ok(logs.some((l) => l.includes('ignored unapproved reported machine(s)') && l.includes('m5')));

  // Owner explicitly approves m5 -> now m5 entry is lent.
  projects.update('lens', { approvedMachines: ['cassidy-pc', 'm5'] });
  clockMs += 1_000;
  const proxy3 = makeProxy();
  await proxy3.pushAll();
  assert.deepEqual(proxy3.unapprovedMachinesOf('lens'), []);
  assert.deepEqual(pushedEntries.at(-1), ['vault-ben-cassidy', 'vault-ben-m5']);
});

test('w10946: newly added remote project starts locked (approvedMachines: []) and ignores unapproved reported machines', { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10946-new-'));
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'w10946-new-sec-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(secrets, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'wingman'), `${randomBytes(32).toString('hex')}\n`);

  const pushedEntries: string[][] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      if (req.url !== '/internal/claude') return void res.end('{}');
      const parsed = JSON.parse(body) as { probe?: boolean; entries?: LentClaude[] };
      if (parsed.probe) {
        res.statusCode = 200;
        return void res.end(JSON.stringify({ probe: 'ok', machines: ['m5'] }));
      }
      pushedEntries.push((parsed.entries ?? []).map((e) => e.name));
      res.statusCode = 200;
      res.end(JSON.stringify({ added: [], adopted: [], rotated: [], updated: [], removed: [], problems: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;

  const projects = new Projects(dir, () => 'Final Factory');
  const added = projects.add({ id: 'wingman', name: 'Wingman', by: 'ben', url: `http://127.0.0.1:${port}`, machine: 'beast' });
  assert.deepEqual(added.approvedMachines, []);

  const lending = new ClaudeLending(dir);
  const p = people('ben', {});
  lending.set('ben', 'wingman', true);
  const entries = [lent('b1', 'vault-ben-m5', B, { machines: ['m5'] })];
  const logs: string[] = [];

  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: (line) => logs.push(line),
    claude: (cell) => {
      const proj = projects.list().find((pr) => pr.id === cell.id);
      return lentFor({ id: cell.id, remote: true, machine: proj?.cell?.machine, machines: checkCellMachines(proj, []).allowed, pool: proj?.pool }, p, lending, () => entries);
    },
  });
  await proxy.pushAll();
  assert.deepEqual(pushedEntries.at(-1), [], 'newly added project gets NO machine-restricted entries for unapproved reported machine');
  assert.deepEqual(proxy.unapprovedMachinesOf('wingman'), ['m5']);
  assert.ok(logs.some((l) => l.includes('ignored unapproved reported machine(s)') && l.includes('m5')));
});

test('w11813: who changed a choice and when, over an old file, and with the release before (569692648) in between', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11813-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, LENDING_FILE);
  // A file as the release before wrote it.
  fs.writeFileSync(file, JSON.stringify({ version: 1, choices: { ben: { factory: false, lens: true } } }));
  const lending = new ClaudeLending(dir);
  assert.equal(lending.choice('ben', 'factory'), false);
  assert.equal(lending.choice('ben', 'lens'), true);
  assert.equal(lending.changed('ben', 'factory'), undefined, 'an old choice has no record');

  const at = Date.parse('2026-12-29T03:00:00Z');
  assert.equal(lending.set('ben', 'factory', true, 'loth', at), true);
  assert.deepEqual(lending.changed('ben', 'factory'), { by: 'loth', at: '2026-12-29T03:00:00.000Z' });
  assert.equal(lending.set('ben', 'factory', true, 'loth', at + 1), false, 'the same again is no change');
  assert.equal(lending.changed('ben', 'lens'), undefined, 'the others stay as they were');

  // The release before: its check of the file and its set(), copied from 569692648 server/claudeLending.ts.
  const ID = /^[A-Za-z0-9._-]{1,64}$/;
  const oldRead = () => {
    const f = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; choices: Record<string, Record<string, boolean>> };
    assert.ok(f.version === 1 && f.choices && typeof f.choices === 'object');
    for (const [person, m] of Object.entries(f.choices)) {
      assert.ok(ID.test(person) && m && typeof m === 'object');
      for (const [project, on] of Object.entries(m)) assert.ok(ID.test(project) && typeof on === 'boolean');
    }
    return f;
  };
  assert.deepEqual(oldRead().choices, { ben: { factory: true, lens: true } });
  const f = oldRead();
  f.choices.ben = { ...f.choices.ben, factory: false };
  fs.writeFileSync(file, `${JSON.stringify(f, null, 2)}\n`);

  const after = new ClaudeLending(dir);
  assert.equal(after.choice('ben', 'factory'), false);
  assert.equal(after.changed('ben', 'factory'), undefined, 'the record is about the choice before: not shown for this one');
  after.set('ben', 'factory', undefined, 'ben', at);
  assert.deepEqual(after.changed('ben', 'factory'), { by: 'ben', at: '2026-12-29T03:00:00.000Z' }, 'back to the default is recorded too');

  // A damaged record costs the record, never the choices.
  fs.writeFileSync(file, JSON.stringify({ version: 1, choices: { ben: { lens: false } }, changes: { ben: { lens: 7 } } }));
  const damaged = new ClaudeLending(dir);
  assert.equal(damaged.choice('ben', 'lens'), false);
  assert.equal(damaged.changed('ben', 'lens'), undefined);
});

test("w11813: a project's limit is sent before the account it is on, and a new account waits while the limit does not arrive; with no limit the order is as before", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11813-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'cells'));
  fs.writeFileSync(path.join(dir, 'cells', 'factory'), `${randomBytes(32).toString('hex')}\n`);
  const order: string[] = [];
  const took: string[] = [];
  let refuse = false;
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      if (!body.includes('"probe"')) {
        order.push(req.url ?? '');
        if (req.url === '/internal/claude') took.push((JSON.parse(body) as { entries: LentClaude[] }).entries.map((e) => e.name).join());
      }
      if (req.url === '/internal/account-state' && refuse) res.statusCode = 400;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  const port = (s.address() as { port: number }).port;
  const auth = { accounts: () => [], roleIn: () => undefined } as unknown as Auth;
  const agy = (limited: boolean) => [{ name: 'g', fingerprint: 'f', ok: true, cap: { held: false, capped: false, capPercent: 100, line: '' }, otherLive: 0, ...(limited ? { limit: { percent: 70, used: 0, held: false, line: '' } } : {}) }];
  for (const limited of [true, false]) {
    order.length = 0;
    let entries: LentClaude[] = [];
    const cell = { id: 'factory', protocol: 'http:', host: '127.0.0.1', port, remote: false };
    const proxy = new CellProxy({
      auth,
      projects: { cells: () => [cell], list: () => [], get: () => undefined } as unknown as Projects,
      secretsDir: dir,
      machineLinkMode: () => 'tailnet' as never,
      send: () => undefined,
      log: () => {},
      claude: () => entries,
      publicUrl: () => undefined,
      accountState: () => ({ version: 1, asOf: 1, leaseExpiresAt: 2, claude: limited ? [{ key: `token:${fingerprintOf(B)}`, limit: {} }] : [], agy: agy(limited) }),
    } as unknown as ConstructorParameters<typeof CellProxy>[0]);
    await proxy.pushAll();
    const sent = order.filter((u) => u === '/internal/claude' || u === '/internal/account-state');
    assert.deepEqual(sent, limited ? ['/internal/account-state', '/internal/claude', '/internal/account-state'] : ['/internal/claude', '/internal/account-state']);
    if (!limited) continue;
    // The limits do not arrive: the new account with one waits, one without goes, and the next push sends both.
    entries = [lent('h1', 'free', A), lent('h2', 'capped', B)];
    took.length = 0;
    refuse = true;
    await proxy.pushAll(true);
    assert.deepEqual(took, ['free']);
    refuse = false;
    await proxy.pushAll();
    assert.deepEqual(took, ['free', 'free,capped']);
    // An account the cell already has is not taken back by it, and one that is taken back still goes.
    refuse = true;
    entries = [lent('h2', 'capped', B)];
    await proxy.pushAll(true);
    assert.deepEqual(took.at(-1), 'capped');
  }
});
