// w11736: the Account pool is one setting, the main portal's, for every project. A real main portal (Agents and CellProxy) and
// real projects (Agents and PoolAsks) in one process, joined by every check of the wire; only the HTTP call itself is replaced.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Config } from './config.ts';
import type { AppSettings } from '../shared/types.ts';
import { Agents } from './agents.ts';
import type { Auth } from './auth.ts';
import { checkUserPrefsBody, mergeHubPrefs, type HubUserPrefsPayload } from './accountBroker.ts';
import { CellProxy } from './cellProxy.ts';
import type { CellTarget } from './projects.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { checkPoolAsks, PoolAsks, type PoolAsk } from './poolAsks.ts';
import { byTool, onPage } from './prefSource.ts';
import type { Projects } from './projects.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { Vault, newKeyText, setVaultContext } from './vault.ts';
import { MAIN_PORTAL, poolValueOf } from '../shared/poolChoices.ts';
import { tmpDir } from './testTmp.ts';

type T = { after: (fn: () => void) => void };
const PEOPLE = [
  { userId: 'ben', displayName: 'Ben', role: 'owner' as const },
  { userId: 'lothsahn', displayName: 'Lothsahn', role: 'owner' as const },
  { userId: 'cassidy', displayName: 'Cassidy', role: 'member' as const },
];
const LOTH = PEOPLE[1];
const CASSIDY = PEOPLE[2];
const token = (c: string) => `sk-ant-oat01-${c.repeat(80)}`;

function portal(t: T, name: string, people: typeof PEOPLE) {
  const dir = tmpDir(`ffsb-w11736-${name}-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', gemini: 'off' }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => people));
  agents.hasPool = () => true;
  const use = () => setVaultContext({ vault, payer: () => 'ben', poolOf: (u) => agents.poolOf(u), usageOf: () => undefined, agyPath: () => undefined, agyHeld: () => undefined } as Parameters<typeof setVaultContext>[0]);
  const pool = (u: string) => poolValueOf(store.settings.pool, u);
  return { vault, store, agents, use, pool };
}

/** A main portal with projects `game` and `lens`. `old`: projects of a release before this one. */
function world(t: T, o: { waitMs?: number; old?: string[]; grants?: Record<string, string[]>; before?: Record<string, Record<string, string>>; mainBefore?: Record<string, string> } = {}) {
  const hub = portal(t, 'main', PEOPLE);
  const grants = o.grants ?? { game: ['ben', 'lothsahn', 'cassidy'], lens: ['ben', 'lothsahn', 'cassidy'] };
  const names: Record<string, string> = { game: 'The Game', lens: 'Lens' };
  const down = new Set<string>();
  const down2 = { answers: false };
  const cells = Object.fromEntries(Object.keys(names).map((id) => {
    const p = portal(t, id, PEOPLE.map((x) => ({ ...x, role: 'owner' as never })));
    const asks = new PoolAsks(o.waitMs ?? 2_000);
    p.agents.askMainPool = (a) => asks.ask(a);
    if (o.before?.[id]) p.store.putSettings({ pool: o.before[id] });
    return [id, { ...p, asks }];
  }));
  for (const p of [hub, ...Object.values(cells)]) {
    p.vault.add({ name: 'loth-1', kind: 'claude', owner: 'lothsahn', value: token('a'), share: 'owner' });
    p.vault.add({ name: 'shared-1', kind: 'claude', owner: 'ben', value: token('b'), share: 'anyone' });
  }
  if (o.mainBefore) hub.store.putSettings({ pool: o.mainBefore });
  hub.agents.poolWhere = MAIN_PORTAL;
  const log: string[] = [];
  const roleIn = (u: string, id: string) => (grants[id]?.includes(u.toLowerCase()) ? 'member' : undefined);
  const proxy = new CellProxy({
    auth: { accounts: () => PEOPLE, roleIn } as unknown as Auth,
    projects: { cells: () => Object.keys(names).map((id) => ({ id })), list: () => Object.entries(names).map(([id, name]) => ({ id, name })) } as unknown as Projects,
    log: (l: string) => log.push(l),
    userPrefs: (_c: CellTarget, people: string[]): HubUserPrefsPayload => ({ version: 1, pool: Object.fromEntries(Object.entries(hub.store.settings.pool ?? {}).filter(([u]) => people.includes(u))), modelLists: {}, dispatcherModels: null, poolSet: hub.agents.poolSetFor(people) }),
    onAccountEvents: () => undefined,
    settlePool: (id: string, ask: PoolAsk) => hub.agents.takePoolAsk(ask, names[id], (u) => !!roleIn(u, id)),
  } as unknown as ConstructorParameters<typeof CellProxy>[0]);
  const wire = proxy as unknown as { call: unknown; peopleOf: (id: string) => object[]; settingsOf: () => object };
  wire.peopleOf = (id) => PEOPLE.filter((p) => roleIn(p.userId, id));
  wire.settingsOf = () => ({});
  wire.call = async (cell: CellTarget, _m: string, p: string, body: object) => {
    const c = cells[cell.id];
    if (down.has(cell.id)) return { status: 0, body: '' };
    const said = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    if (p === '/internal/account-events') {
      const poolAsks = o.old?.includes(cell.id) ? undefined : c.asks.take();
      return { status: 200, body: JSON.stringify({ boot: 'abcdef0123456789', seq: 0, events: [], liveClaude: {}, liveAgy: {}, poolAsks }) };
    }
    if (p !== '/internal/user-prefs') return { status: 200, body: '{}' };
    if (down2.answers && said.poolAnswers) return { status: 0, body: '' };
    if (o.old?.includes(cell.id)) delete said.poolSet;
    const prefs = checkUserPrefsBody(said);
    assert.ok(typeof prefs !== 'string', String(prefs));
    c.use();
    const r = c.agents.takeHubPrefs(prefs);
    c.asks.settle(prefs.poolAnswers ?? []);
    hub.use();
    return { status: 200, body: JSON.stringify({ ok: true, ...r }) };
  };
  hub.agents.onPrefsChanged = () => void proxy.pushAll();
  hub.use();
  /** A change made in a project while the main portal polls it, as its page and set_pool make it. */
  const change = async (id: string, person: string, to: string, src = onPage(PEOPLE.find((p) => p.userId === person)!)) => {
    cells[id].use();
    const made = cells[id].agents.changePool(person, to, src);
    made.catch(() => undefined);
    hub.use();
    await proxy.pollAccountEvents();
    await made;
    await proxy.pushAll();
  };
  const everywhere = (person: string) => [hub, cells.game, cells.lens].map((p) => p.pool(person));
  const sources = (person: string) => [hub, cells.game, cells.lens].map((p) => p.agents.prefNow('pool', person).change);
  return { hub, cells, proxy, down, down2, log, change, everywhere, sources };
}

test('w11736: a change on the main portal is the setting of every project, with who set it, when and where', async (t) => {
  const w = world(t);
  await w.proxy.pushAll();
  await w.hub.agents.changePool('lothsahn', 'own-first', onPage(LOTH));
  await w.proxy.pushAll();
  assert.deepEqual(w.everywhere('lothsahn'), ['own-first', 'own-first', 'own-first']);
  const [main, ...rest] = w.sources('lothsahn');
  assert.equal(main?.where, MAIN_PORTAL);
  assert.equal(main?.via, 'page');
  for (const r of rest) assert.deepEqual(r, main);
});

test('w11736: a change in a project, on its page or with set_pool, is the setting of the main portal and of every other project', async (t) => {
  const w = world(t);
  await w.proxy.pushAll();
  await w.change('game', 'lothsahn', 'vault:loth-1');
  assert.deepEqual(w.everywhere('lothsahn'), ['vault:loth-1', 'vault:loth-1', 'vault:loth-1']);
  for (const s of w.sources('lothsahn')) assert.deepEqual([s?.by, s?.via, s?.where], ['lothsahn', 'page', 'The Game']);
  await w.change('lens', 'lothsahn', 'pool', byTool(LOTH, 'set_pool'));
  assert.deepEqual(w.everywhere('lothsahn'), ['pool', 'pool', 'pool']);
  for (const s of w.sources('lothsahn')) assert.deepEqual([s?.via, s?.where], ['set_pool', 'Lens']);
  assert.throws(() => w.cells.game.agents.setPool('lothsahn', 'own-first', onPage(LOTH)), /main portal keeps/, 'no path stores it in a project alone');
});

test('w11736: with the main portal unreachable a change fails, says so, changes nothing, and is not applied later', async (t) => {
  const w = world(t, { waitMs: 60 });
  await w.proxy.pushAll();
  w.down.add('game');
  await assert.rejects(w.change('game', 'lothsahn', 'own-first'), /cannot be reached now .*Nothing was changed, here or there/);
  assert.deepEqual(w.everywhere('lothsahn'), ['pool', 'pool', 'pool']);
  w.down.clear();
  await w.proxy.pollAccountEvents();
  await w.proxy.pushAll();
  assert.deepEqual(w.everywhere('lothsahn'), ['pool', 'pool', 'pool'], 'the withdrawn change is gone');
});

test('w11736: a change the main portal took whose answer was lost is reported as not confirmed, and shows with the next push', async (t) => {
  const w = world(t, { waitMs: 60 });
  await w.proxy.pushAll();
  w.down2.answers = true;
  const push = w.proxy.pushAll.bind(w.proxy);
  w.hub.agents.onPrefsChanged = undefined;
  await assert.rejects(w.change('game', 'lothsahn', 'own-first'), /did not confirm within .*Look at the setting before you try again/);
  await push();
  assert.deepEqual(w.everywhere('lothsahn'), ['own-first', 'own-first', 'own-first']);
});

test('w11736: an answer that was lost goes again with the next poll, and the change is settled once', async (t) => {
  const w = world(t);
  await w.proxy.pushAll();
  w.down2.answers = true;
  const made = w.cells.game.agents.changePool('lothsahn', 'own-first', onPage(LOTH));
  await w.proxy.pollAccountEvents();
  const at = w.hub.agents.prefNow('pool', 'lothsahn').change?.at;
  w.down2.answers = false;
  await w.proxy.pollAccountEvents();
  await made;
  assert.equal(w.hub.agents.prefNow('pool', 'lothsahn').change?.at, at);
});

test('w11736: a project that was offline takes the setting made meanwhile, and a change based on the old one is refused', async (t) => {
  const w = world(t);
  await w.proxy.pushAll();
  w.down.add('lens');
  await w.change('game', 'lothsahn', 'own-first');
  assert.deepEqual(w.everywhere('lothsahn'), ['own-first', 'own-first', 'pool']);
  // Back, and asked before the first push reached it: the newer choice stands, and its maker is told what is set and by whom.
  w.down.clear();
  await assert.rejects(w.change('lens', 'lothsahn', 'vault:loth-1'), /changed meanwhile: it is "Use my own accounts first" \(own-first\), set by Lothsahn on the Settings page, in The Game at .*choose again/);
  assert.deepEqual(w.everywhere('lothsahn'), ['own-first', 'own-first', 'own-first'], 'and it caught up');
  await w.change('lens', 'lothsahn', 'vault:loth-1');
  assert.deepEqual(w.everywhere('lothsahn'), ['vault:loth-1', 'vault:loth-1', 'vault:loth-1']);
});

test('w11736: of two changes at nearly the same time in two projects the first stands, and the other is told', async (t) => {
  const w = world(t);
  await w.proxy.pushAll();
  const made = await (async () => {
    const all = [w.cells.game.agents.changePool('lothsahn', 'own-first', onPage(LOTH)), w.cells.lens.agents.changePool('lothsahn', 'vault:loth-1', onPage(LOTH))];
    const done = Promise.allSettled(all);
    await w.proxy.pollAccountEvents();
    return done;
  })();
  await w.proxy.pushAll();
  assert.deepEqual(made.map((m) => m.status).sort(), ['fulfilled', 'rejected']);
  const [a, b, c] = w.everywhere('lothsahn');
  assert.equal(a, made[0].status === 'fulfilled' ? 'own-first' : 'vault:loth-1');
  assert.deepEqual([b, c], [a, a]);
  const second = w.cells.game.agents.changePool('lothsahn', 'pool', onPage(LOTH));
  await assert.rejects(w.cells.game.agents.changePool('lothsahn', 'own-first', onPage(LOTH)), /still being saved/);
  await w.proxy.pollAccountEvents();
  await second;
});

test("w11736: the main portal refuses an account the person may not use, another person's setting and a person with no grant, whatever the project says", async (t) => {
  const w = world(t, { grants: { game: ['lothsahn', 'cassidy'], lens: ['ben', 'lothsahn', 'cassidy'] } });
  await w.proxy.pushAll();
  const set = () => JSON.stringify(w.hub.store.settings.pool ?? {});
  const before = set();
  const ask = (a: Partial<PoolAsk>) => w.hub.agents.takePoolAsk({ id: '0123456789abcdef', person: 'cassidy', pool: 'pool', by: 'cassidy', via: 'page', seen: null, ...a }, 'The Game', (u) => ['lothsahn', 'cassidy'].includes(u)).error;
  assert.match(ask({ pool: 'vault:loth-1' })!, /loth-1/);
  assert.match(ask({ pool: 'vault:nothing' })!, /nothing/);
  assert.match(ask({ pool: 'nobody' })!, /nobody/);
  assert.match(ask({ person: 'lothsahn', pool: 'own-first', via: 'set_pool' })!, /only an owner of the main portal/, 'an owner of the project alone');
  assert.match(ask({ by: 'lothsahn', pool: 'own-first' })!, /only an owner/, 'a page sets its own person only');
  assert.match(ask({ person: 'ben', by: 'ben', pool: 'own-first' })!, /no grant/);
  assert.match(ask({ person: 'stranger', by: 'stranger' })!, /no grant/);
  assert.equal(set(), before);
  assert.equal(ask({ by: 'lothsahn', pool: 'vault:shared-1', via: 'set_pool' }), undefined, 'an owner of the main portal may');
  // The project's own check comes first: no ask leaves it.
  await assert.rejects(w.change('game', 'cassidy', 'vault:loth-1'), /loth-1/);
  assert.equal(w.cells.game.asks.take().length, 0);
});

test("w11736: at the switch the main record wins for lothsahn, and anyone else's project keeps its value until they choose", async (t) => {
  const before = { lens: { cassidy: 'ben', lothsahn: 'vault:loth-1' } };
  const mainBefore = { lothsahn: 'own-first' };
  const w = world(t, { before, mainBefore });
  await w.proxy.pushAll();
  assert.deepEqual(w.everywhere('lothsahn'), ['own-first', 'own-first', 'own-first']);
  assert.deepEqual(w.everywhere('cassidy'), ['pool', 'pool', 'ben']);
  assert.deepEqual(w.cells.lens.agents.poolHeldOf('cassidy'), { person: 'cassidy', here: 'ben', main: 'pool' });
  await w.proxy.pushAll();
  await w.hub.agents.changePool('lothsahn', 'pool', onPage(LOTH));
  await w.proxy.pushAll();
  assert.equal(w.cells.lens.pool('cassidy'), 'ben', "resends and other people's changes leave it");
  // Any choice of theirs, in any portal, ends it: here the value the main record has already, in another project.
  await w.change('game', 'cassidy', 'pool', byTool(CASSIDY, 'set_pool'));
  assert.deepEqual(w.everywhere('cassidy'), ['pool', 'pool', 'pool']);
  assert.equal(w.cells.lens.agents.poolHeldOf('cassidy'), undefined);

  const keep = world(t, { before, mainBefore });
  await keep.proxy.pushAll();
  await keep.change('lens', 'cassidy', 'ben');
  assert.deepEqual(keep.everywhere('cassidy'), ['ben', 'ben', 'ben'], 'or they take the project value for all projects');

  const follow = world(t, { before, mainBefore });
  await follow.proxy.pushAll();
  follow.cells.lens.use();
  assert.equal(follow.cells.lens.agents.followMainPool({ person: 'cassidy', here: 'ben', main: 'pool' }, onPage(CASSIDY)), true);
  await follow.proxy.pushAll();
  assert.deepEqual(follow.everywhere('cassidy'), ['pool', 'pool', 'pool'], 'or the main one, by one click, with the main portal unreachable too');
});

test('w11736: during a deploy a project of the release before keeps its own setting, and joins when it updates', async (t) => {
  const old = ['lens'];
  const w = world(t, { old });
  await w.proxy.pushAll();
  await w.cells.lens.agents.changePool('cassidy', 'ben', onPage(CASSIDY));
  assert.deepEqual(w.everywhere('cassidy'), ['pool', 'pool', 'ben']);
  assert.deepEqual((await w.proxy.poolsKept('cassidy')).map((p) => p.id), ['lens'], "the main portal's page names it");
  old.length = 0;
  await w.proxy.poolsKept('cassidy');
  assert.equal(w.cells.lens.pool('cassidy'), 'ben', 'held, not silently replaced');
  await w.change('lens', 'cassidy', 'ben');
  assert.deepEqual(w.everywhere('cassidy'), ['ben', 'ben', 'ben']);
});

test('w11736: a main portal put back to the release before gives the project its own setting back, with nothing changed', () => {
  const at = '2026-12-27T10:00:00.000Z';
  const change = { at, by: 'cassidy', name: 'Cassidy', via: 'page', was: 'x', where: 'Lens' };
  const settings: Pick<AppSettings, 'pool' | 'hubPrefs' | 'poolHeld'> = { pool: { cassidy: 'ben' }, poolHeld: { cassidy: { value: 'ben', seen: at } }, hubPrefs: { pool: {}, modelLists: {}, dispatcherModels: null, poolSet: { cassidy: change } } };
  const { patch } = mergeHubPrefs(settings, { version: 1, pool: {}, modelLists: {}, dispatcherModels: null });
  assert.equal(patch.pool, undefined);
  assert.deepEqual(patch.poolHeld, {});
  assert.equal(patch.hubPrefs?.poolSet, undefined);
});

test('w11736: a malformed ask is left out of the answer, and a malformed record is refused', () => {
  const good = { id: '0123456789abcdef', person: 'loth', pool: 'pool', by: 'loth', via: 'page', seen: null };
  assert.deepEqual(checkPoolAsks([good, { ...good, id: '../x' }, { ...good, via: 'hub' }, { ...good, person: 'a b' }, null]), [good]);
  assert.deepEqual(checkPoolAsks('no'), []);
  assert.match(String(checkUserPrefsBody({ version: 1, pool: {}, modelLists: {}, poolSet: { loth: { at: 1 } } })), /malformed poolSet/);
  assert.match(String(checkUserPrefsBody({ version: 1, pool: {}, modelLists: {}, poolAnswers: [{}] })), /malformed poolAnswers/);
});
