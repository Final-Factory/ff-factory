// w10805 (Track B, step 6 of w10796): integration & unit tests for the hub-authoritative account broker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  ACCOUNT_LEASE_TTL_MS,
  ACCOUNT_POOL_MAX_STALE_MS,
  ACCOUNT_STATE_FILE,
  CellAccountBroker,
  CellAccountEvents,
  HubOccupancyTracker,
  OCCUPANCY_MAX_AGE_MS,
  checkCellAccountEventsAnswer,
  checkHubAccountState,
  checkUserPrefsBody,
  mergeHubPrefs,
  type HubAccountStatePayload,
  type HubUserPrefsPayload,
} from './accountBroker.ts';
import { AgyAccounts } from './agyAccounts.ts';
import type { Auth } from './auth.ts';
import { CellIdentity, cellInternal } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { ClaudeLending, checkLentBody, lentFor, type LendingPeople } from './claudeLending.ts';
import { Projects, type ProjectPoolPolicy } from './projects.ts';
import { Store } from './store.ts';
import { UsageTracker, tokenKey } from './usage.ts';
import { Vault, eligible, newKeyText } from './vault.ts';
import type { Config } from './config.ts';

const tok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const [TOK_POOL, TOK_PERSONAL, TOK_LOCAL] = ['p', 'o', 'l'].map(tok);
const AGY_BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/oauth_token.json': Buffer.from('{"refresh_token":"1//test-refresh-secret-value"}').toString('base64') } });
const AGY_BUNDLE_2 = JSON.stringify({ v: 1, files: { '.gemini/oauth_token.json': Buffer.from('{"refresh_token":"1//test-refresh-secret-personal"}').toString('base64') } });

function makeTmp(t: { after: (fn: () => void) => void }, prefix = 'w10805-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeVault(dir: string, name = 'vault.json') {
  const keyFile = path.join(dir, 'vault.key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  return new Vault({ file: path.join(dir, name), key: () => ({ file: keyFile }) });
}

function makeCfg(dataDir: string): Config {
  return { dataDir, usagePollMinutes: 15 } as unknown as Config;
}

function startCellServer(
  t: { after: (fn: () => void) => void },
  project: string,
  secretHex: string,
  handlers: Parameters<typeof cellInternal>[0],
): Promise<{ port: number }> {
  const dir = makeTmp(t, `cell-srv-${project}-`);
  const secretFile = path.join(dir, 'hub-secret');
  fs.writeFileSync(secretFile, secretHex, { mode: 0o600 });
  const id = new CellIdentity({ project, hubPeer: 'loopback', secretFile }, () => true);
  const srv = http.createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const v = id.verify(req, pathname);
    if (!v.ok) {
      res.writeHead(v.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: v.why }));
      return;
    }
    await cellInternal(handlers, req, res, pathname);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      t.after(() => srv.close());
      resolve({ port: addr.port });
    });
  });
}

function readJsonReq(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('default-ON cross-project pool: new project gets portal pool accounts with zero lending clicks, and respects admin restrictions & personal privacy', (t) => {
  const dir = makeTmp(t);
  const hubVault = makeVault(dir);
  hubVault.add({ name: 'pool-claude', kind: 'claude', value: TOK_POOL, owner: 'ben', share: 'anyone', machines: ['*'] });
  hubVault.add({ name: 'ben-personal', kind: 'claude', value: TOK_PERSONAL, owner: 'ben', share: 'owner', machines: ['*'] });
  hubVault.add({ name: 'pool-agy', kind: 'antigravity', value: AGY_BUNDLE, owner: 'ben', share: 'anyone', machines: ['*'] });

  const lending = new ClaudeLending(dir);
  const people: LendingPeople = {
    accounts: () => [{ userId: 'ben' }, { userId: 'alice' }],
    // Ben is NOT an owner or member of 'new-proj'; only Alice is!
    roleIn: (u, p) => (p === 'new-proj' && u === 'alice' ? 'owner' : p === 'ben-proj' && u === 'ben' ? 'owner' : undefined),
  };

  // 1. Default-ON: 'new-proj' gets shared portal-pool accounts (Claude + Agy) with ZERO claude-lending.json entries,
  // even though Ben is not in 'new-proj'. Ben's personal ('owner') account does NOT go to 'new-proj'.
  const forNew = lentFor({ id: 'new-proj', remote: false }, people, lending, (o) => hubVault.lendable(o)) ?? [];
  assert.deepEqual(forNew.map((e) => e.name).sort(), ['pool-agy', 'pool-claude']);

  // 2. Ben's own project gets both pool accounts AND Ben's personal account.
  const forBen = lentFor({ id: 'ben-proj', remote: false }, people, lending, (o) => hubVault.lendable(o)) ?? [];
  assert.deepEqual(forBen.map((e) => e.name).sort(), ['ben-personal', 'pool-agy', 'pool-claude']);

  // 3. Admin restricts project with pool.mode = 'off' -> ZERO hub accounts sent.
  const offPolicy: ProjectPoolPolicy = { mode: 'off' };
  const forRestricted = lentFor({ id: 'new-proj', remote: false, pool: offPolicy }, people, lending, (o) => hubVault.lendable(o)) ?? [];
  assert.deepEqual(forRestricted, []);

  // 4. Admin restricts project with pool.mode = 'allowlist' -> ONLY allowlisted entry sent.
  const allowPolicy: ProjectPoolPolicy = { mode: 'allowlist', allow: ['pool-claude'] };
  const forAllow = lentFor({ id: 'new-proj', remote: false, pool: allowPolicy }, people, lending, (o) => hubVault.lendable(o)) ?? [];
  assert.deepEqual(forAllow.map((e) => e.name), ['pool-claude']);

  // 5. Explicit owner opt-out in claude-lending.json is still respected.
  lending.set('ben', 'new-proj', false);
  const forOptOut = lentFor({ id: 'new-proj', remote: false }, people, lending, (o) => hubVault.lendable(o)) ?? [];
  assert.deepEqual(forOptOut, []);

  // 6. On the cell: Vault.syncFromHub accepts share: 'anyone' from non-owners, still rejects share: 'owner' from non-members.
  const cellDir = makeTmp(t, 'cell-vault-');
  const cellVault = makeVault(cellDir);
  const r = cellVault.syncFromHub(
    [
      ...forNew,
      { id: 'h-pers', name: 'ben-personal', owner: 'ben', share: 'owner', roles: ['workers'], machines: ['*'], value: TOK_PERSONAL },
    ],
    (p) => p === 'alice',
  );
  assert.deepEqual(r.added.sort(), ['pool-agy', 'pool-claude']);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /ben-personal: its owner ben is not a member of this project/);

  // 7. Personal (share: 'owner') accounts serve their owner and whoever's pool setting names that owner (w1717), never a
  // person with no such setting or one who only pins the entry by name.
  const personalMeta = hubVault.list().find((e) => e.name === 'ben-personal')!;
  assert.equal(eligible(personalMeta, { machineId: 'm3', role: 'workers', userId: 'alice', claudeOwner: 'ben' }), true);
  assert.equal(eligible(personalMeta, { machineId: 'm3', role: 'workers', userId: 'alice' }), false);
  assert.equal(eligible(personalMeta, { machineId: 'm3', role: 'workers', userId: 'alice', claudeOwner: 'vault:ben-personal' }), false);
  assert.equal(eligible(personalMeta, { machineId: 'm3', role: 'workers', userId: 'ben' }), true);
  // Same for Antigravity personal sign-in:
  hubVault.add({ name: 'ben-agy-personal', kind: 'antigravity', value: AGY_BUNDLE_2, owner: 'ben', share: 'owner', machines: ['*'] });
  const aliceAgy = hubVault.agyCandidatesFor('alice', { poolPref: 'ben' }).map((x) => x.entry.name);
  assert.deepEqual(aliceAgy.sort(), ['ben-agy-personal', 'pool-agy']);
  assert.deepEqual(hubVault.agyCandidatesFor('alice').map((x) => x.entry.name), ['pool-agy']);
});

test('end-to-end hub <-> two cells: unified refusal/clear state, zero cell polling, cross-cell occupancy, user prefs sync, zero secrets logged', async (t) => {
  const hubDir = makeTmp(t, 'hub-');
  const secretsDir = path.join(hubDir, 'secrets');
  fs.mkdirSync(path.join(secretsDir, 'cells'), { recursive: true });
  const secA = randomBytes(32).toString('hex');
  const secB = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(secretsDir, 'cells', 'cell-a'), secA, { mode: 0o600 });
  fs.writeFileSync(path.join(secretsDir, 'cells', 'cell-b'), secB, { mode: 0o600 });

  const hubVault = makeVault(hubDir);
  hubVault.add({ name: 'pool-1', kind: 'claude', value: TOK_POOL, owner: 'ben', share: 'anyone', machines: ['*'] });
  hubVault.add({ name: 'agy-1', kind: 'antigravity', value: AGY_BUNDLE, owner: 'ben', share: 'anyone', machines: ['*'] });
  const poolKey = tokenKey(TOK_POOL);

  const hubUsage = new UsageTracker(makeCfg(hubDir), () => undefined, {
    fetchToken: async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(Date.now() + 86400_000).toISOString() },
      },
    }),
  });
  hubUsage.personTokens = () => hubVault.claudeTokens();
  await hubUsage.refresh();

  // Build two real cells with their own Vault, UsageTracker (with poll counters), AgyAccounts (with check counters), CellAccountBroker, CellAccountEvents
  const makeCell = async (id: string, secret: string) => {
    const cDir = makeTmp(t, `${id}-`);
    const cVault = makeVault(cDir);
    cVault.add({ name: 'local-only', kind: 'claude', value: TOK_LOCAL, owner: 'alice', share: 'owner', machines: ['*'] });
    const broker = new CellAccountBroker(cDir);
    const events = new CellAccountEvents();
    const polledKeys: string[] = [];
    const cUsage = new UsageTracker(makeCfg(cDir), () => undefined, {
      fetchToken: async (token) => {
        polledKeys.push(tokenKey(token));
        return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 5, resets_at: new Date(Date.now() + 3600_000).toISOString() } } };
      },
    });
    cUsage.personTokens = () => cVault.claudeTokens();
    cUsage.skipPollKey = (k) => broker.isLeaseActive() && cVault.list().some((e) => e.kind === 'claude' && !!e.fromHub && `token:${e.fingerprint}` === k);
    let agyChecks = 0;
    const cAgy = new AgyAccounts({
      dataDir: cDir,
      vault: () => cVault,
      skipCheck: (entry) => broker.isLeaseActive() && !!entry.fromHub,
      agyPath: '/nonexistent-agy',
    });
    const origCheck = cAgy.check.bind(cAgy);
    cAgy.check = async (...args) => {
      agyChecks++;
      return origCheck(...args);
    };
    let appliedPrefs: HubUserPrefsPayload | undefined;
    let liveClaude: Record<string, number> = {};

    const srv = await startCellServer(t, id, secret, {
      project: id,
      writePeople: () => ({ removed: [], changed: false }),
      closeUser: () => undefined,
      applySettings: () => undefined,
      readJson: readJsonReq,
      send: sendJson,
      claude: (body) => {
        const items = checkLentBody(body);
        if (items === 'probe') return { status: 200, body: { probe: 'ok', machines: [] } };
        if (typeof items === 'string') return { status: 400, body: { error: items } };
        return { status: 200, body: cVault.syncFromHub(items, (p) => p === 'alice') };
      },
      accountState: (body) => {
        const p = checkHubAccountState(body);
        if (typeof p === 'string') return { status: 400, body: { error: p } };
        broker.apply(p);
        const entries = cVault.list();
        const hubKeys = new Set(entries.filter((e) => e.kind === 'claude' && !!e.fromHub).map((e) => `token:${e.fingerprint}`));
        const hubAgy = new Set(entries.filter((e) => e.kind === 'antigravity' && !!e.fromHub).map((e) => e.name));
        cUsage.applyHubState(p.claude, hubKeys, { asOf: p.asOf, pendingMarkAt: (k, kind) => events.pendingMarkAt(k, kind) });
        cAgy.applyHubState(p.agy, hubAgy);
        return { status: 200, body: { ok: true } };
      },
      accountEvents: (body) => ({
        ...events.answer(body, liveClaude, {}),
        // w11810: cell-b is on an older release, which answers without what it used.
        ...((body as { usage?: unknown }).usage && id === 'cell-a' ? { usage: { at: 2, since: 1, use: { 'id:x': [[0, 5]] } } } : {}),
      }),
      userPrefs: (body) => {
        const p = checkUserPrefsBody(body);
        if (typeof p === 'string') return { status: 400, body: { error: p } };
        appliedPrefs = p;
        return { status: 200, body: { ok: true } };
      },
    });
    return {
      id,
      cDir,
      cVault,
      broker,
      events,
      cUsage,
      cAgy,
      polledKeys,
      getAgyChecks: () => agyChecks,
      getPrefs: () => appliedPrefs,
      setLiveClaude: (m: Record<string, number>) => {
        liveClaude = m;
      },
      port: srv.port,
    };
  };

  const cellA = await makeCell('cell-a', secA);
  const cellB = await makeCell('cell-b', secB);

  const occupancy = new HubOccupancyTracker();
  const lending = new ClaudeLending(hubDir);
  const logs: string[] = [];
  const useReports: [string, unknown][] = [];
  let userModelList = { primary: ['sonnet'], fallback: ['gemini-4-neon'] };

  const fakeAuth = {
    accounts: () => [{ userId: 'ben', displayName: 'Ben' }, { userId: 'alice', displayName: 'Alice' }],
    roleIn: (u: string, p: string) => (u === 'alice' && (p === 'cell-a' || p === 'cell-b') ? 'owner' : undefined),
  } as unknown as Auth;
  const fakeProjects = {
    list: () => [
      { id: 'cell-a', name: 'Cell A', cell: { port: cellA.port } },
      { id: 'cell-b', name: 'Cell B', cell: { port: cellB.port } },
    ],
    cells: () => [
      { id: 'cell-a', protocol: 'http:' as const, host: '127.0.0.1', port: cellA.port, remote: false },
      { id: 'cell-b', protocol: 'http:' as const, host: '127.0.0.1', port: cellB.port, remote: false },
    ],
    cellOf: (id: string) => fakeProjects.cells().find((c) => c.id === id),
  } as unknown as Projects;

  const agyFp = hubVault.list().find((e) => e.name === 'agy-1')!.fingerprint;
  const proxy = new CellProxy({
    auth: fakeAuth,
    projects: fakeProjects,
    secretsDir,
    machineLinkMode: () => 'off',
    publicUrl: () => 'https://hub.example',
    send: sendJson,
    log: (line) => logs.push(line),
    claude: (cell) => lentFor({ id: cell.id, remote: cell.remote }, fakeAuth, lending, (o) => hubVault.lendable(o)),
    accountState: (cell): HubAccountStatePayload => {
      const now = Date.now();
      return {
        version: 1,
        asOf: now,
        leaseExpiresAt: now + ACCOUNT_LEASE_TTL_MS,
        claude: hubUsage.hubSnapshot(now).map((s) => ({ ...s, otherLive: occupancy.otherClaudeLive(cell.id, s.key, 0, now) })),
        agy: [
          {
            name: 'agy-1',
            fingerprint: agyFp,
            owner: 'ben',
            checkedAt: now,
            ok: true,
            cap: { held: false, capped: true, capPercent: 80, line: 'agy-1: 20% of 80%' },
            otherLive: occupancy.otherAgyLive(cell.id, 'agy-1', 0, now),
          },
        ],
      };
    },
    userPrefs: (_cell, people): HubUserPrefsPayload => ({
      version: 1,
      pool: people.includes('alice') ? { alice: 'own-first' } : {},
      modelLists: people.includes('alice') ? { alice: { worker: userModelList } } : {},
    }),
    onUseReport: (cellId, report) => useReports.push([cellId, report?.use]),
    onAccountEvents: (cellId, answer) => {
      occupancy.update(cellId, answer.liveClaude, answer.liveAgy);
      for (const ev of answer.events) {
        if (ev.kind === 'markRefused') hubUsage.markRefused(ev.key, ev.refusal, ev.label);
        if (ev.kind === 'markOut') hubUsage.markOut(ev.key, ev.mark, ev.label);
      }
    },
  });

  // 1. Initial push: both cells receive pool-1 + agy-1 + hub usage + user prefs
  await proxy.pushAll(true);
  assert.equal(cellA.cVault.list().some((e) => e.name === 'pool-1' && !!e.fromHub), true);
  assert.equal(cellB.cVault.list().some((e) => e.name === 'pool-1' && !!e.fromHub), true);
  assert.equal(cellA.cUsage.usageOf(poolKey)?.session?.percent, 25);
  assert.equal(cellB.cUsage.usageOf(poolKey)?.session?.percent, 25);
  assert.equal(cellA.cAgy.list().find((h) => h.name === 'agy-1')?.ok, true);
  assert.equal(cellA.broker.agyCapOf('agy-1')?.capPercent, 80);
  assert.deepEqual(cellA.getPrefs()?.modelLists.alice?.worker, userModelList);
  assert.equal(cellA.getPrefs()?.pool.alice, 'own-first');

  // 2. Cells skip independent Anthropic & Google polling for hub-managed (`fromHub`) entries, while still polling local-only entries!
  await cellA.cUsage.refresh();
  assert.ok(!cellA.polledKeys.includes(poolKey), 'cell must not poll hub-managed Claude token');
  assert.ok(cellA.polledKeys.includes(tokenKey(TOK_LOCAL)), 'cell still polls its own local non-hub token');
  await cellA.cAgy.tick(true);
  assert.equal(cellA.getAgyChecks(), 0, 'cell must not run agy usage / OAuth refresh on hub-managed Google sign-in');

  // 3. Cell A observes a refusal + 1 live session -> hub polls -> hub pushes -> Cell B sees refusal AND otherLive=1 (Cell A sees otherLive=0)
  const refAt = Date.now();
  cellA.cUsage.markRefused(poolKey, { at: refAt, why: 'org disabled' }, 'pool-1');
  cellA.events.record({ kind: 'markRefused', key: poolKey, label: 'pool-1', refusal: { at: refAt, why: 'org disabled' } });
  cellA.setLiveClaude({ [poolKey]: 1 });
  await proxy.pollAccountEvents();
  assert.ok(hubUsage.refusedOf(poolKey), 'hub received refusal from Cell A');
  await proxy.pushAll();
  assert.ok(cellB.cUsage.refusedOf(poolKey), 'Cell B received refusal propagated via hub');
  assert.equal(cellB.broker.otherClaudeLive(poolKey.replace('token:', '')), 1, 'Cell B sees Cell A occupancy');
  assert.equal(cellA.broker.otherClaudeLive(poolKey.replace('token:', '')), 0, 'Cell A does not double-count itself');

  // 4. Clearing the refused mark & changing model preference on the hub propagates to both cells
  await proxy.pollAccountEvents(); // second poll acknowledges seq=1 on Cell A
  hubUsage.clearOuts('all', 'ben');
  userModelList = { primary: ['opus'], fallback: [] };
  await proxy.pushAll();
  assert.equal(cellA.cUsage.refusedOf(poolKey), undefined, 'refusal cleared on Cell A');
  assert.equal(cellB.cUsage.refusedOf(poolKey), undefined, 'refusal cleared on Cell B');
  assert.deepEqual(cellB.getPrefs()?.modelLists.alice?.worker, userModelList, 'updated model list synced to Cell B');

  // w11810: each cell was asked once for what it used, not at every poll; an older one is known by its silence.
  assert.deepEqual([...useReports].sort(), [['cell-a', { 'id:x': [[0, 5]] }], ['cell-b', undefined]]);

  // 5. Security: ZERO raw secrets in persisted hub-account-state.json or CellProxy logs
  const stateFileText = fs.readFileSync(path.join(cellA.cDir, ACCOUNT_STATE_FILE), 'utf8');
  assert.ok(!stateFileText.includes(TOK_POOL.slice(13, 30)), 'no Claude token in hub-account-state.json');
  assert.ok(!stateFileText.includes('test-refresh-secret'), 'no Google refresh token in hub-account-state.json');
  const allLogs = logs.join('\n');
  assert.ok(!allLogs.includes(TOK_POOL.slice(13, 30)), 'no Claude token in CellProxy logs');
  assert.ok(!allLogs.includes('test-refresh-secret'), 'no Google refresh token in CellProxy logs');
});

test('hub restart resilience, lease expiry, unacknowledged local mark protection, and version skew / rollback', async (t) => {
  const dir = makeTmp(t, 'resilience-');
  let clock = 1_000_000;
  const broker = new CellAccountBroker(dir, () => clock);
  const poolKey = tokenKey(TOK_POOL);

  // 1. Old hub + new cell: before any hub push, broker is inactive -> cell falls back to local polling
  assert.equal(broker.hasHubState(), false);
  assert.equal(broker.isLeaseActive(), false);

  // 2. Hub pushes lease; persists to disk; cell restarts during a 5-minute hub restart -> lease STILL active!
  const payload: HubAccountStatePayload = {
    version: 1,
    asOf: clock,
    leaseExpiresAt: clock + ACCOUNT_LEASE_TTL_MS,
    claude: [{ key: poolKey, label: 'pool-1', fresh: true, out: null, refused: null, otherLive: 2, usage: { available: true, asOf: new Date(clock).toISOString(), models: [] } }],
    agy: [{ name: 'agy-1', fingerprint: 'abcdef123456', checkedAt: clock, ok: true, cap: { held: false, capped: true, capPercent: 80, line: 'ok' }, otherLive: 1 }],
  };
  broker.apply(payload);
  clock += 5 * 60_000; // 5 minutes into a hub restart
  const restarted = new CellAccountBroker(dir, () => clock);
  assert.equal(restarted.hasHubState(), true);
  assert.equal(restarted.isLeaseActive(), true);
  assert.equal(restarted.otherClaudeLive(poolKey.replace('token:', '')), 2);
  assert.equal(restarted.agyCapOf('agy-1')?.capPercent, 80);

  // 3. Unacknowledged local refusal is NOT clobbered by a hub push (even when hub's asOf > localRefAt, e.g. 0-5s window before pollAccountEvents)
  const events = new CellAccountEvents();
  const cUsage = new UsageTracker(makeCfg(dir), () => undefined);
  const localRefAt = clock + 1_000;
  cUsage.markRefused(poolKey, { at: localRefAt, why: 'local refusal' }, 'pool-1');
  events.record({ kind: 'markRefused', key: poolKey, refusal: { at: localRefAt, why: 'local refusal' } });
  cUsage.applyHubState(payload.claude, new Set([poolKey]), {
    asOf: localRefAt + 2_000, // hub push built AFTER localRefAt, before pollAccountEvents ran!
    pendingMarkAt: (k, kind) => events.pendingMarkAt(k, kind),
    now: localRefAt + 2_500,
  });
  assert.ok(cUsage.refusedOf(poolKey), 'hub push before pollAccountEvents must not wipe unacknowledged local refusal');
  // Once hub polls and acks seq=1, a hub clear (refused: null) DOES clear it:
  events.answer({ boot: events.boot, after: 1 }, {}, {});
  cUsage.applyHubState(payload.claude, new Set([poolKey]), {
    asOf: localRefAt + 6_000,
    pendingMarkAt: (k, kind) => events.pendingMarkAt(k, kind),
    now: localRefAt + 6_500,
  });
  assert.equal(cUsage.refusedOf(poolKey), undefined, 'after hub acks the event, hub clear clears the refusal');

  // 4. Lease expires after ACCOUNT_LEASE_TTL_MS (10 min): stale occupancy clears to 0, agyCap falls back
  clock = payload.leaseExpiresAt + 1;
  assert.equal(restarted.isLeaseActive(), false);
  assert.equal(restarted.otherClaudeLive(poolKey.replace('token:', '')), 0);
  assert.equal(restarted.agyCapOf('agy-1'), undefined);
  assert.equal(restarted.isPoolTooStale(), false);

  // 5. After 24h without hub contact, pool is flagged too stale
  clock = payload.asOf + ACCOUNT_POOL_MAX_STALE_MS + 1;
  assert.equal(restarted.isPoolTooStale(), true);

  // 6. HubOccupancyTracker expires silent cell after OCCUPANCY_MAX_AGE_MS
  const occ = new HubOccupancyTracker(() => clock);
  occ.update('cell-a', { [poolKey]: 3 }, { 'agy-1': 1 }, clock);
  assert.equal(occ.otherClaudeLive('cell-b', poolKey, 1, clock), 4);
  assert.equal(occ.otherClaudeLive('cell-b', poolKey, 1, clock + OCCUPANCY_MAX_AGE_MS + 1), 1);

  // 7. New hub + old cell (returns 404 on new routes): hub handles gracefully without failing or spamming
  const secretsDir = path.join(dir, 'secrets');
  fs.mkdirSync(path.join(secretsDir, 'cells'), { recursive: true });
  const secOld = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(secretsDir, 'cells', 'old-cell'), secOld, { mode: 0o600 });
  const oldSrv = await startCellServer(t, 'old-cell', secOld, {
    project: 'old-cell',
    writePeople: () => ({ removed: [], changed: false }),
    closeUser: () => undefined,
    applySettings: () => undefined,
    readJson: readJsonReq,
    send: sendJson,
    // Note: NO accountState, NO accountEvents, NO userPrefs -> cellInternal answers 404!
  });
  const logs: string[] = [];
  const oldProxy = new CellProxy({
    auth: { accounts: () => [{ userId: 'ben', displayName: 'Ben' }], roleIn: () => 'owner' } as unknown as Auth,
    projects: {
      list: () => [{ id: 'old-cell', name: 'Old Cell', cell: { port: oldSrv.port } }],
      cells: () => [{ id: 'old-cell', protocol: 'http:' as const, host: '127.0.0.1', port: oldSrv.port, remote: false }],
      cellOf: () => ({ id: 'old-cell', protocol: 'http:' as const, host: '127.0.0.1', port: oldSrv.port, remote: false }),
    } as unknown as Projects,
    secretsDir,
    machineLinkMode: () => 'off',
    publicUrl: () => 'https://hub.example',
    send: sendJson,
    log: (line) => logs.push(line),
    accountState: () => payload,
    userPrefs: () => ({ version: 1, pool: {}, modelLists: {} }),
    onAccountEvents: () => undefined,
  });
  await oldProxy.pushAll();
  await oldProxy.pushAll(); // second push must not re-log 404
  await oldProxy.pollAccountEvents(); // 404 skipped quietly
  const state404Logs = logs.filter((l) => l.includes('/internal/account-state') && l.includes('404'));
  const prefs404Logs = logs.filter((l) => l.includes('/internal/user-prefs') && l.includes('404'));
  assert.equal(state404Logs.length, 1);
  assert.equal(prefs404Logs.length, 1);
});

test('validators reject malformed payloads and Projects.update supports admin pool restrictions', (t) => {
  assert.equal(typeof checkHubAccountState({ version: 2 }), 'string');
  assert.equal(typeof checkHubAccountState({ version: 1, asOf: 100, leaseExpiresAt: 50, claude: [], agy: [] }), 'string');
  assert.equal(typeof checkCellAccountEventsAnswer({ boot: 'bad', seq: 0, events: [] }), 'string');
  assert.equal(typeof checkUserPrefsBody({ version: 1, pool: { 'bad user!': 'pool' }, modelLists: {} }), 'string');

  const dir = makeTmp(t, 'proj-pool-');
  const projects = new Projects(dir, () => 'Final Factory');
  projects.add({ id: 'secret-proj', name: 'Secret Project', by: 'ben' });
  const restricted = projects.update('secret-proj', { pool: { mode: 'off' } });
  assert.deepEqual(restricted.pool, { mode: 'off' });
  const allowlisted = projects.update('secret-proj', { pool: { mode: 'allowlist', allow: ['vault-ben-1'] } });
  assert.deepEqual(allowlisted.pool, { mode: 'allowlist', allow: ['vault-ben-1'] });
  const restored = projects.update('secret-proj', { pool: null });
  assert.equal(restored.pool, undefined);
});

test("a cell's own preferences survive the hub's pushes, resends and restarts; the hub's changes and clears reach it", async (t) => {
  const dir = makeTmp(t, 'prefs-hub-');
  const secretsDir = path.join(dir, 'secrets');
  fs.mkdirSync(path.join(secretsDir, 'cells'), { recursive: true });
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(secretsDir, 'cells', 'lens'), secret, { mode: 0o600 });

  const cellDir = makeTmp(t, 'prefs-cell-');
  let store = new Store(cellDir);
  let pushes = 0;
  const srv = await startCellServer(t, 'lens', secret, {
    project: 'lens',
    writePeople: () => ({ removed: [], changed: false }),
    closeUser: () => undefined,
    applySettings: () => undefined,
    readJson: readJsonReq,
    send: sendJson,
    userPrefs: (body) => {
      const p = checkUserPrefsBody(body);
      if (typeof p === 'string') return { status: 400, body: { error: p } };
      pushes++;
      const { patch } = mergeHubPrefs(store.settings, p);
      if (Object.keys(patch).length) store.putSettings(patch);
      return { status: 200, body: { ok: true } };
    },
  });
  const tiers = (m: string) => ({ primary: [m], fallback: [] });
  let hub: HubUserPrefsPayload = { version: 1, pool: {}, modelLists: {}, dispatcherModels: null };
  const cell = { id: 'lens', protocol: 'http:' as const, host: '127.0.0.1', port: srv.port, remote: false };
  const startHub = () =>
    new CellProxy({
      auth: { accounts: () => [{ userId: 'cassidy', displayName: 'Cassidy' }], roleIn: () => 'member' } as unknown as Auth,
      projects: { list: () => [{ id: 'lens', name: 'Lens', cell: { port: srv.port } }], cells: () => [cell], cellOf: () => cell } as unknown as Projects,
      secretsDir,
      machineLinkMode: () => 'off',
      publicUrl: () => 'https://hub.example',
      send: sendJson,
      log: () => undefined,
      userPrefs: () => hub,
    });
  let proxy = startHub();
  const push = async () => {
    const before = pushes;
    await proxy.pushAll(true);
    assert.equal(pushes, before + 1, 'the push reached the cell');
  };

  store.putSettings({ pool: { cassidy: 'ben' }, modelLists: { cassidy: { worker: tiers('opus') } }, dispatcherModels: tiers('sonnet') });
  const cellOnly = () => {
    assert.deepEqual(store.settings.pool, { cassidy: 'ben' });
    assert.deepEqual(store.settings.modelLists, { cassidy: { worker: tiers('opus') } });
    assert.deepEqual(store.settings.dispatcherModels, tiers('sonnet'));
  };
  await push();
  cellOnly();
  await push();
  cellOnly();
  proxy = startHub();
  await push();
  cellOnly();
  store.flush();
  store = new Store(cellDir);
  await push();
  cellOnly();

  hub = { version: 1, pool: { cassidy: 'scott' }, modelLists: { cassidy: { chat: tiers('fable') } }, dispatcherModels: tiers('opus') };
  await push();
  assert.deepEqual(store.settings.pool, { cassidy: 'scott' });
  assert.deepEqual(store.settings.modelLists, { cassidy: { chat: tiers('fable'), worker: tiers('opus') } }, 'only the kind the hub set moves');
  assert.deepEqual(store.settings.dispatcherModels, tiers('opus'));

  store.putSettings({ pool: { cassidy: 'ben' } });
  store.flush();
  store = new Store(cellDir);
  await push();
  assert.deepEqual(store.settings.pool, { cassidy: 'ben' }, "a set made on the cell holds while the hub's value stands still");

  hub = { version: 1, pool: {}, modelLists: {}, dispatcherModels: null };
  await push();
  assert.deepEqual(store.settings.pool, {}, 'a clear on the hub reaches the cell');
  assert.deepEqual(store.settings.modelLists, { cassidy: { worker: tiers('opus') } });
  assert.equal(store.settings.dispatcherModels, undefined);
});

test("mergeHubPrefs: the hub's value wins on the first push, logins match in any case, and each change names the old value", () => {
  const hub = (pool: Record<string, string>): HubUserPrefsPayload => ({ version: 1, pool, modelLists: {}, dispatcherModels: null });
  const first = mergeHubPrefs({ pool: { Cassidy: 'ben', kyled: 'ben' } }, hub({ cassidy: 'scott' }));
  assert.deepEqual(first.patch.pool, { kyled: 'ben', cassidy: 'scott' });
  assert.deepEqual(first.changes, ["cassidy's pool: ben -> scott"]);
  assert.deepEqual(first.poolPeople, ['cassidy']);

  const again = mergeHubPrefs({ pool: { kyled: 'ben', cassidy: 'scott' }, hubPrefs: first.patch.hubPrefs }, hub({ cassidy: 'scott' }));
  assert.deepEqual(again, { patch: {}, changes: [], poolPeople: [], kept: ['kyled: ben here, pool on the main portal'] });
});
