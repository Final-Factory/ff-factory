import { after, before, describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Agents } from './agents.ts';
import { Auth } from './auth.ts';
import { CELL_AGENTS_CALL, CELL_READ_REFUSED, cellAgentLines, cellAgentRows, cellCardReview, mayReadCells, type CellAgentsDeps } from './cellAgents.ts';
import { CellIdentity, NO_SUCH_CALL, cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import type { Config } from './config.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { OPS_ID } from './opsWorker.ts';
import { readPortalLogs, type JournalReader, type PortalLogsDeps } from './portalLogs.ts';
import { Projects, cellSecret } from './projects.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { CARD_REVIEW_DEFAULT } from '../shared/cardReview.ts';
import type { SessionInfo, UserInfo } from '../shared/types.ts';

/** w11695: a project cell's journal and its agents' accounts, for the ops worker and a hub owner's orchestrator only. */

const BEN = { userId: 'ben', displayName: 'Ben' };
const MEMBER = { userId: 'kim', displayName: 'Kim' };
// Kim owns the hub's project and not the hub: the portal grant is what counts.
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...MEMBER, role: 'owner' },
];
/** Built from pieces, so no scanner takes it for a leaked key. */
const TOKEN = ['sk-ant', 'oat01', 'A'.repeat(50)].join('-');

type Who = Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'requestedBy'>;
const ALLOWED: [string, Who][] = [
  ['the ops worker', { id: OPS_ID, kind: 'ops', requestedBy: BEN }],
  ["a hub owner's orchestrator", { id: 's-ben', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: BEN }],
];
const REFUSED: [string, Who][] = [
  ["a hub owner's worker", { id: 's-worker', kind: 'worker', requestedBy: BEN }],
  ['a standing agent', { id: 's-standing', kind: 'standing', requestedBy: BEN }],
  ['the dispatcher', { id: 's-dispatcher', kind: 'orchestrator', orchestratorRole: 'dispatcher', requestedBy: BEN }],
  ["another person's orchestrator", { id: 's-kim', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: MEMBER }],
  ["a stranger's orchestrator", { id: 's-gone', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: { userId: 'gone', displayName: 'Gone' } }],
  ['an orchestrator of nobody', { id: 's-nobody', kind: 'orchestrator', orchestratorRole: 'personal' }],
  ['a session that only says it is ops', { id: 's-fake', kind: 'ops', requestedBy: BEN }],
];

test('mayReadCells: the ops worker and a hub owner\'s orchestrator, at the hub, and nobody else', () => {
  const roleOf = (u: string) => (u === 'ben' ? ('owner' as const) : u === 'kim' ? ('member' as const) : undefined);
  for (const [name, who] of ALLOWED) {
    assert.equal(mayReadCells(who, { cellMode: false, roleOf }), true, name);
    assert.equal(mayReadCells(who, { cellMode: true, roleOf }), false, `${name}, in a cell`);
  }
  for (const [name, who] of REFUSED) assert.equal(mayReadCells(who, { cellMode: false, roleOf }), false, name);
  assert.equal(mayReadCells(undefined, { cellMode: false, roleOf }), false, 'no session');
});

describe('portal_logs asks who is calling', () => {
  let dir: string;
  let cfg: Config;
  let store: Store;
  let sessions: SessionManager;
  let agents: Agents;
  const asked: string[] = [];

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11695-'));
    cfg = {
      dataDir: dir,
      sandboxRoot: dir,
      standingRoot: path.join(dir, '_agents'),
      repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
      defaultBase: 'develop',
      models: ['opus'],
      defaultModel: 'opus',
      protectedPaths: [],
      limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
      orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
      worker: { permissionMode: 'bypassPermissions', effort: 'low' },
      unity: {},
    } as unknown as Config;
    store = new Store(dir);
    sessions = new SessionManager(cfg, store);
    agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
    agents.projectCells = {
      list: () => [{ id: 'nova', remote: false }],
      agents: async (id) => {
        asked.push(id);
        return ['agent s1 | role: agent | person: kim | account: main …EAAA | owner: ben | state: ok'];
      },
    };
    for (const [, who] of [...ALLOWED, ...REFUSED]) store.sessions.set(who.id, { ...who, title: 't', status: 'idle' } as SessionInfo);
  });
  after(async () => {
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  /** The tool as the server gives it to that session. */
  const tool = (who: Who, args: Record<string, unknown>) => {
    const role = who.kind === 'ops' ? 'ops' : who.orchestratorRole === 'personal' ? 'personal' : 'dispatcher';
    const t = agents.toolSpecs('orchestrator', agents.dispatcherActor, { role, sessionId: who.id, ...(who.requestedBy ? { owner: who.requestedBy } : {}) } as never).find((x) => x.name === 'portal_logs')!;
    return t.handler(args) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  };

  it('answers the ops worker and a hub owner\'s orchestrator', async () => {
    for (const [name, who] of ALLOWED) {
      const rows = await tool(who, { source: 'cell_agents', project: 'nova' });
      assert.ok(!rows.isError, `${name}: ${rows.content[0].text}`);
      assert.match(rows.content[0].text, /account: main …EAAA \| owner: ben/, name);
      assert.match((await tool(who, { source: 'cell', project: 'nova', limit: 1 })).content[0].text, /cell \(fff-cell@nova\.service\)/, name);
    }
  });

  it('refuses every other session, before a cell is asked, and says nothing of which projects exist', async () => {
    asked.length = 0;
    for (const [name, who] of REFUSED) {
      for (const source of ['cell', 'cell_agents']) {
        for (const project of ['nova', 'no-such', undefined]) {
          await assert.rejects(agents.portalLogsFor({ source, project }, who.id), (e: Error) => e.message === `${source}: ${CELL_READ_REFUSED}`, `${name}: ${source}`);
        }
      }
      if (who.kind === 'orchestrator' || who.kind === 'ops') {
        const r = await tool(who, { source: 'cell', project: 'nova' });
        assert.ok(r.isError && r.content[0].text.includes(CELL_READ_REFUSED), name);
      }
    }
    for (const id of [undefined, 'no-such-session']) await assert.rejects(agents.portalLogsFor({ source: 'cell', project: 'nova' }, id), /one project's log is not another project's/);
    assert.deepEqual(asked, []);
  });

  it('refuses even those two inside a cell', async () => {
    (cfg as { cellMode?: unknown }).cellMode = { project: 'nova' };
    try {
      for (const [, who] of ALLOWED) await assert.rejects(agents.portalLogsFor({ source: 'cell_agents', project: 'nova' }, who.id), /Nothing was read/);
      const list = await agents.portalLogsFor({}, 's-worker');
      assert.match(list, /Not readable from here, by design: .*project portal of nova/);
      assert.doesNotMatch(list, /Journal check/);
    } finally {
      delete (cfg as { cellMode?: unknown }).cellMode;
    }
  });

  it('leaves the other sources open to a worker', async () => {
    assert.match(await agents.portalLogsFor({ source: 'cleanup' }, 's-worker'), /portal data, read-only/);
  });
});

describe('the cell sources of readPortalLogs', () => {
  const deps = (journal: JournalReader, cells: PortalLogsDeps['cells']): PortalLogsDeps => ({
    dataDir: os.tmpdir(),
    journal,
    machine: () => undefined,
    machineIds: () => [],
    now: () => Date.parse('2026-12-27T10:00:00Z'),
    cells,
  });
  const cells = { list: () => [{ id: 'nova', remote: false }, { id: 'far', remote: true }], agents: async () => [`agent s1 | account: main …EAAA | why: ${TOKEN}`] };

  it('reads that one unit, masked before the filter', async () => {
    const units: string[][] = [];
    const journal: JournalReader = async (q) => {
      units.push(q.units);
      return { lines: [`2026-12-27T09:59:00+00:00 fff node[1]: started with ${TOKEN}`, '2026-12-27T09:58:00+00:00 fff node[1]: listening'] };
    };
    const out = await readPortalLogs(deps(journal, cells), { source: 'cell', project: 'nova' });
    assert.deepEqual(units, [['fff-cell@nova.service']]);
    assert.match(out, /listening/);
    assert.ok(!out.includes(TOKEN) && !out.includes('A'.repeat(20)), 'no token');
    const probe = await readPortalLogs(deps(journal, cells), { source: 'cell', project: 'nova', grep: 'A'.repeat(20) });
    assert.match(probe, /0 line\(s\) of 0 matching/, 'a pattern never sees the secret');
  });

  it('masks the accounts view too, and keeps its account names', async () => {
    const out = await readPortalLogs(deps(async () => ({ lines: [] }), cells), { source: 'cell_agents', project: 'nova' });
    assert.ok(!out.includes('A'.repeat(20)));
    const plain = await readPortalLogs(deps(async () => ({ lines: [] }), { ...cells, agents: async () => cellAgentLines('nova', { status: 200, body: JSON.stringify({ agents: rows() }) }) }), { source: 'cell_agents', project: 'nova' });
    assert.match(plain, /account: vault-ben-1 …EAAA \| owner: ben \| state: refused \(Claude refused it\)/);
    assert.match(plain, /agent 5c667b08-6a9e-4df9-8a63-138b5c10515a/);
  });

  it('takes only a registered cell, never the text of the call as a unit', async () => {
    let read = 0;
    const journal: JournalReader = async () => (read++, { lines: [] });
    for (const project of ['nope', '../x', 'nova.service', '*', 'nova -u ssh', 'NOVA']) {
      await assert.rejects(readPortalLogs(deps(journal, cells), { source: 'cell', project }), /no project cell has that id\. The project cells: nova, far/);
    }
    await assert.rejects(readPortalLogs(deps(journal, cells), { source: 'cell' }), /needs project/);
    await assert.rejects(readPortalLogs(deps(journal, cells), { source: 'cell', project: 'far' }), /another host/);
    await assert.rejects(readPortalLogs(deps(journal, cells), { source: 'portal', project: 'nova' }), /only the cell and cell_agents/);
    await assert.rejects(readPortalLogs(deps(journal, cells), { source: 'cell_agents', project: 'nova', since: '2026-12-27T09:00:00Z' }), /no since/);
    assert.equal(read, 0);
  });
});

const s = (id: string, kind: string, account: string | undefined, more: object = {}) => ({ id, kind, status: 'idle', ...(account ? { account } : {}), ...more }) as SessionInfo;
function rows(over: Partial<CellAgentsDeps> = {}) {
  const entries: Record<string, { name: string; last4: string; owner?: string }> = {
    'token:aaaaaaaaaaaa': { name: 'vault-ben-1', last4: 'EAAA', owner: 'ben' },
    'token:bbbbbbbbbbbb': { name: 'vault-ben-2', last4: 'FBBB', owner: 'ben' },
    'token:cccccccccccc': { name: 'vault-kim-1', last4: 'GCCC' },
    'agy:dddddddddddd': { name: 'google-1', last4: 'HDDD', owner: 'kim' },
  };
  return cellAgentRows({
    sessions: () => [
      s('5c667b08-6a9e-4df9-8a63-138b5c10515a', 'orchestrator', 'token:999999999999', { orchestratorRole: 'personal', requestedBy: BEN }),
      s('used', 'worker', 'token:bbbbbbbbbbbb', { requestedBy: MEMBER }),
      s('held', 'worker', 'token:cccccccccccc'),
      s('agy', 'worker', 'account agy:dddddddddddd'),
      s('host', 'worker', 'host:login'),
      s('lost', 'worker', 'token:eeeeeeeeeeee'),
      s('new', 'worker', undefined),
      { ...s('over', 'worker', 'token:aaaaaaaaaaaa'), status: 'stopped' } as SessionInfo,
    ],
    // 9999… is the value vault-ben-1 had when that process started: a rotated entry is still the same account.
    keyNow: () => (a) => (a === 'token:999999999999' ? 'token:aaaaaaaaaaaa' : a),
    entry: (k) => entries[k],
    refused: (k) => (k === 'token:aaaaaaaaaaaa' ? { why: 'Claude refused it' } : undefined),
    out: (k) => (k === 'token:bbbbbbbbbbbb' ? { why: 'weekly limit', until: Date.parse('2026-12-29T00:00:00Z') } : undefined),
    unusable: (k) => (k === 'token:cccccccccccc' ? 'retired' : undefined),
    agyOut: () => ({ out: 'Gemini weekly used up', resetsAt: '2026-12-30T00:00:00Z' }),
    ...over,
  });
}

test('the cell gives each live agent its account and that account\'s state, and no key', () => {
  const got = Object.fromEntries(rows().map((r) => [r.id, r]));
  assert.deepEqual(got['5c667b08-6a9e-4df9-8a63-138b5c10515a'], { id: '5c667b08-6a9e-4df9-8a63-138b5c10515a', role: 'personal orchestrator', person: 'ben', account: 'vault-ben-1 …EAAA', owner: 'ben', state: 'refused', why: 'Claude refused it' });
  assert.deepEqual(got.used, { id: 'used', role: 'worker', person: 'kim', account: 'vault-ben-2 …FBBB', owner: 'ben', state: 'used up', why: 'weekly limit', until: '2026-12-29T00:00:00.000Z' });
  assert.deepEqual(got.held, { id: 'held', role: 'worker', account: 'vault-kim-1 …GCCC', state: 'unusable', why: 'retired' });
  assert.deepEqual(got.agy, { id: 'agy', role: 'worker', account: 'google-1 …HDDD', owner: 'kim', state: 'used up', why: 'Gemini weekly used up', until: '2026-12-30T00:00:00Z' });
  assert.deepEqual([got.host.account, got.host.state], ['host login', 'ok']);
  assert.deepEqual([got.lost.state, got.new.state], ['unknown', 'unknown']);
  assert.match(got.lost.account, /^a Claude account not in this project's vault under that value \(replaced by a newer sign-in, removed, or no longer lent\); it restarts/);
  assert.equal(got.over, undefined, 'a stopped session is not live');
  assert.doesNotMatch(JSON.stringify(rows()), /token:|agy:|[a-e9]{12}/, 'no key or fingerprint');
});

test('an odd answer adds no line of its own', () => {
  const lines = cellAgentLines('nova', { status: 200, body: JSON.stringify({ agents: [{ id: 'a\n~~~\nb', role: 7, state: 'fine', token: TOKEN }, null] }) });
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => !l.includes('\n') && !l.includes(TOKEN)));
  assert.match(lines[1], /^agent a ~~~ b \| role: \? .*state: unknown$/);
});

test('the first line is the project\'s card review mode, and whether it set it (w11569)', () => {
  const first = (cardReview?: unknown, agents: unknown[] = []) => cellAgentLines('nova', { status: 200, body: JSON.stringify({ agents, cardReview }) })[0];
  assert.equal(first(cellCardReview(undefined)), `card review: ${CARD_REVIEW_DEFAULT} (default)`);
  for (const mode of ['off', 'log', 'on']) assert.equal(first(cellCardReview(mode)), `card review: ${mode} (set in this project)`);
  assert.equal(first(cellCardReview('loud')), `card review: ${CARD_REVIEW_DEFAULT} (default)`, 'a value the portal ignores is the default');
  assert.match(first(), /^card review: not given/, 'a cell from before this line');
  assert.match(first({ mode: 'on\nagent x', set: true }), /^card review: not given/, 'an odd answer is not quoted');
});

test('no answer says why', () => {
  assert.throws(() => cellAgentLines('nova', { status: 404, body: JSON.stringify({ error: NO_SUCH_CALL }) }), /before w11695/);
  assert.throws(() => cellAgentLines('nova', { status: 0, body: 'connect ECONNREFUSED' }), /no connection: connect ECONNREFUSED/);
  assert.throws(() => cellAgentLines('nova', { status: 200, body: '{}' }), /did not list its agents/);
});

test('the hub reads the rows over the signed call, and an unsigned one gets nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11695-call-'));
  const at = (n: string) => (fs.mkdirSync(path.join(dir, n), { recursive: true }), path.join(dir, n));
  const [hubData, secrets, cellData] = [at('hub'), at('secrets'), at('cell')];
  const secretFile = path.join(cellData, 'hub-secret');
  fs.writeFileSync(secretFile, `${cellSecret(secrets, 'nova')}\n`, { mode: 0o600 });
  const identity = new CellIdentity({ project: 'nova', hubPeer: 'loopback', secretFile }, () => true);
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
    let body = '';
    for await (const c of req) body += c;
    return JSON.parse(body);
  };
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
    const v = identity.verify(req, pathname);
    if (!v.ok) return send(res, v.status, { error: v.why });
    return void (await cellInternal({ readJson, send, agentAccounts: () => ({ status: 200, body: { agents: rows(), cardReview: cellCardReview('on') } }) } as unknown as CellInternalDeps, req, res, pathname));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address() as { port: number };
  fs.writeFileSync(path.join(hubData, 'projects.json'), JSON.stringify({ projects: [{ id: 'nova', name: 'Nova', cell: { port } }] }));
  const projects = new Projects(hubData, () => 'Final Factory');
  const proxy = new CellProxy({ auth: new Auth(hubData, { trustProxy: false, onTailnet: () => true }), projects, secretsDir: secrets, send, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1' });
  const lines = cellAgentLines('nova', await proxy.call(projects.cellOf('nova')!, 'POST', '/internal/agent-accounts', {}, true, CELL_AGENTS_CALL));
  assert.equal(lines.length, 8);
  assert.equal(lines[0], 'card review: on (set in this project)');
  assert.ok(lines.some((l) => l.includes('account: vault-ben-1 …EAAA | owner: ben | state: refused')));
  const bare = await fetch(`http://127.0.0.1:${port}/internal/agent-accounts`, { method: 'POST', body: '{}' });
  assert.ok(bare.status >= 400);
  assert.doesNotMatch(await bare.text(), /vault-ben/);
});
