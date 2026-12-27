// w11590: the main portal and each project's own portal never hand out the same request number.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { blockerProblem } from '../shared/blockers.ts';
import type { Auth } from './auth.ts';
import { cellInternal, checkCellSettings, type CellInternalDeps, type CellSettings } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { putRequests, setup } from './orchestratorsTestKit.ts';
import { missingWork } from './peerLedger.ts';
import { HubNumbers, takeCellNumbers } from './portalNumbers.ts';
import { Projects } from './projects.ts';
import { freeBlock, numberAfter, numbersProblem, seqInBlock, whoseNumber } from './requestNumbers.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';
import { readWork } from './workRead.ts';

const MOVED = '2026-12-25T18:00:00.000Z';
const item = (n: number, o: Partial<WorkItem> = {}) =>
  ({ id: `w${n}`, title: `Request ${n}`, status: 'active', sessionIds: [], requesters: [], notes: [], log: [], createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z', ...o }) as unknown as WorkItem;
const ledger = (dir: string, seq: number, items: WorkItem[]) => fs.writeFileSync(path.join(dir, 'work.json'), JSON.stringify({ seq, items }));
const registry = (dir: string, projects: unknown[]) => fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects }));
const saved = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8')).projects as { id: string; requestNumbers?: unknown }[];
const FF = { id: 'final-factory', name: 'Final Factory', cell: { port: 7412 }, createdBy: 'h4-migration', createdAt: MOVED };

/** The main portal's store and registry on `dir`, as index.ts makes them. */
function openHub(dir: string) {
  const store = new Store(dir, { portalOnly: true });
  const projects = new Projects(dir, () => 'Final Factory', { finalFactoryCell: true, hubSeq: () => store.workSeq });
  return { store, projects, numbers: new HubNumbers(store, projects) };
}
const take = (s: Store, n: number) => Array.from({ length: n }, () => s.takeWorkId());

/** The two portals as they are today: split at w11500, and each has handed out w11501 onwards since. */
function movedPortals(t: TestContext) {
  const [hubDir, cellDir] = [tmpDir('w11590-hub-', t), tmpDir('w11590-cell-', t)];
  registry(hubDir, [FF, { id: 'legal', name: 'Legal', cell: { port: 7411 } }]);
  ledger(hubDir, 11560, [item(11499, { createdAt: '2026-12-25T10:00:00.000Z' }), item(11501), item(11543), item(11560)]);
  ledger(cellDir, 11590, [item(11500, { createdAt: '2026-12-25T10:00:00.000Z' }), item(11543), item(11590)]);
  return { hubDir, cellDir };
}

test('blocks: the first free one over every number used, clear of the other projects, the unreadable ones included', () => {
  assert.deepEqual(freeBlock([], 11600), { from: 100_000, to: 199_999 });
  assert.deepEqual(freeBlock([{ id: 'a', requestNumbers: { from: 100_000, to: 199_999 } }, { requestNumbers: { from: 300_000, to: 399_999 } }], 5), { from: 200_000, to: 299_999 });
  assert.deepEqual(freeBlock([], 100_050), { from: 200_000, to: 299_999 }, 'a number the main portal used is in no new block');
  for (const bad of [null, {}, { from: 5, to: 5 }, { from: 1.5, to: 9 }, { from: 1, to: 9, usedBefore: -1 }, { from: 1, to: 9, both: { above: 1 } }]) assert.ok(numbersProblem(bad), JSON.stringify(bad));
  assert.equal(numbersProblem({ from: 1, to: 9, usedBefore: 0, both: { above: 1, upTo: 2 } }), undefined);
});

test('allocation: the main portal steps over every block; a project stays in its own and stops at its end', () => {
  const taken = { taken: () => [{ from: 200, to: 299 }, { from: 100, to: 199 }] };
  assert.equal(numberAfter(98, taken), 99);
  assert.equal(numberAfter(99, taken), 300, 'both blocks, one after the other');
  assert.equal(numberAfter(150, taken), 300, 'a counter that landed inside one (the +100 after a restored ledger)');
  assert.equal(numberAfter(150, { own: { from: 100, to: 199 } }), 151);
  assert.throws(() => numberAfter(199, { own: { from: 100, to: 199 } }), /used up its request numbers/);
  assert.equal(numberAfter(7, undefined), 8, 'a portal with no projects and no hub: as before');
  assert.equal(seqInBlock(11590, { from: 100, to: 199 }, ['w11590', 'w120']), 120);
});

test('the main portal gives each project a block when it starts, once, and a new project gets the next one', (t) => {
  const { hubDir } = movedPortals(t);
  registry(hubDir, [FF, { id: 'legal', name: 'Legal', archived: true, cell: { port: 7411 } }, { id: 'builtin', name: 'No portal' }]);
  const { projects } = openHub(hubDir);
  const first = saved(hubDir);
  assert.deepEqual(first.map((p) => p.requestNumbers), [{ from: 100_000, to: 199_999 }, { from: 200_000, to: 299_999 }, undefined]);
  openHub(hubDir);
  assert.deepEqual(saved(hubDir), first, 'a restart changes nothing');
  assert.deepEqual(projects.add({ id: 'wingman', name: 'Wingman', by: 'ben' }).requestNumbers, { from: 300_000, to: 399_999 });
});

test('an already moved Final Factory portal: new numbers never meet, old requests stay, and both remember what was used twice', (t) => {
  const { hubDir, cellDir } = movedPortals(t);
  const hub = openHub(hubDir);
  const cell = new Store(cellDir);
  const own = hub.projects.list().find((p) => p.id === 'final-factory')!.requestNumbers!;
  const before = [...cell.work.keys()];
  hub.numbers.took('final-factory', own.from, takeCellNumbers(cell, own, true));

  assert.equal(cell.nextWorkId(), 'w100000');
  assert.equal(cell.nextWorkId(), 'w100000', 'looking takes nothing');
  assert.deepEqual(take(cell, 2), ['w100000', 'w100001']);
  assert.deepEqual(take(hub.store, 2), ['w11591', 'w11592'], "over what Final Factory's portal had used");
  assert.deepEqual([...cell.work.keys()], before);
  const { both } = hub.projects.list().find((p) => p.id === 'final-factory')!.requestNumbers!;
  assert.deepEqual(both, { above: 11499, upTo: 11560 });
  assert.match(hub.store.usedTwice!('w11543')!, /^This is w11543 of the main portal\. Final Factory's own portal may have a different request/);
  takeCellNumbers(cell, { ...own, both }, true);
  assert.match(cell.usedTwice!('w11543')!, /^This is w11543 of Final Factory's own portal\. The main portal may have/);
  assert.equal(cell.usedTwice!('w11590'), undefined, 'used by one portal only');
  assert.equal(cell.nextWorkId(), 'w100002', 'the settings sent again change nothing');

  // Said once: a later answer, a wrong block or a senseless number changes nothing.
  hub.numbers.took('final-factory', own.from, 50_000);
  hub.numbers.took('legal', 1, 5);
  hub.numbers.took('legal', 200_000, 200_000);
  assert.equal(hub.store.workSeq, 11592);
});

test('a restart of either side before its counter was saved hands out no number again', (t) => {
  const { hubDir, cellDir } = movedPortals(t);
  const hub = openHub(hubDir);
  const own = hub.projects.list()[0].requestNumbers!;
  hub.numbers.took('final-factory', own.from, takeCellNumbers(new Store(cellDir), own, true));
  // work.json of both is still the old one.
  assert.equal(openHub(hubDir).store.nextWorkId(), 'w11591');
  const cell = new Store(cellDir);
  assert.equal(takeCellNumbers(cell, own, true), 11590);
  assert.equal(cell.nextWorkId(), 'w100000');
  ledger(cellDir, 100_004, [item(11590), item(100_004)]);
  const later = new Store(cellDir);
  assert.equal(takeCellNumbers(later, own, true), 11590);
  assert.equal(later.nextWorkId(), 'w100005');
});

test('over the wire: the hub sends the block, the portal takes it and answers what it had used', async (t) => {
  const { hubDir, cellDir } = movedPortals(t);
  registry(hubDir, [FF]);
  const cell = new Store(cellDir);
  const got: CellSettings[] = [];
  let old = true;
  let now = Date.now();
  const deps = {
    project: 'final-factory',
    readJson: async (req: http.IncomingMessage) => {
      let b = '';
      for await (const c of req) b += String(c);
      return JSON.parse(b) as unknown;
    },
    send: (res: http.ServerResponse, status: number, body: unknown) => (res.writeHead(status), res.end(JSON.stringify(body))),
    applySettings: (s: CellSettings) => (got.push(s), old || !s.requestNumbers ? undefined : takeCellNumbers(cell, s.requestNumbers, true)),
  } as unknown as CellInternalDeps;
  const server = http.createServer((req, res) => (req.url === '/internal/project' ? void cellInternal(deps, req, res, req.url) : void (res.writeHead(200), res.end('{}'))));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  registry(hubDir, [{ ...FF, cell: { port: (server.address() as { port: number }).port } }]);
  const hub = openHub(hubDir);
  const proxy = new CellProxy({ auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth, projects: hub.projects, secretsDir: hubDir, machineLinkMode: () => 'tailnet' as never, publicUrl: () => undefined, send: () => undefined, now: () => now, tookNumbers: (id, from, used) => hub.numbers.took(id, from, used) });
  // The main portal restarts first: the cell still on the release before takes the settings, and not the numbers.
  await proxy.pushAll(true);
  assert.equal(hub.store.nextWorkId(), 'w11561');
  old = false;
  now += 6_000;
  await proxy.pushAll();
  assert.deepEqual(got[0]?.requestNumbers, { from: 100_000, to: 199_999 });
  assert.equal(hub.store.nextWorkId(), 'w11591');
  assert.equal(cell.nextWorkId(), 'w100000');
  await proxy.pushAll();
  assert.deepEqual(got.at(-1)?.requestNumbers?.both, { above: 11499, upTo: 11560 }, 'and then which numbers both had used');
  const n = got.length;
  now += 6_000;
  await proxy.pushAll();
  assert.equal(got.length, n, 'taken: no more often than the other settings');
});

test('settings: the numbers are checked, and only what a project is told is kept', () => {
  const s = { basePath: '/p/legal', requestNumbers: { from: 200_000, to: 299_999, usedBefore: 3 } };
  assert.deepEqual((checkCellSettings('legal', s) as CellSettings).requestNumbers, { from: 200_000, to: 299_999 });
  assert.match(String(checkCellSettings('legal', { ...s, requestNumbers: { from: 9, to: 1 } })), /requestNumbers/);
  assert.equal((checkCellSettings('legal', { basePath: '/p/legal' }) as CellSettings).requestNumbers, undefined, 'an older hub says nothing');
});

test("an id of another portal is told as such; a project other than Final Factory by its numbers only", () => {
  const projects = [{ id: 'final-factory', numbers: { from: 100_000, to: 199_999 } }, { id: 'legal', numbers: { from: 200_000, to: 299_999 } }];
  assert.match(whoseNumber('W100007', { projects })!, /^w100007 belongs to Final Factory's own portal \(its numbers are w100000 to w199999\), not to the main portal$/);
  assert.match(whoseNumber('w200001', { projects })!, /another project's own portal/);
  assert.doesNotMatch(whoseNumber('w200001', { projects })!, /legal/i);
  assert.equal(whoseNumber('w12', { projects }), undefined);
  const own = projects[0].numbers;
  assert.equal(whoseNumber('w100007', { own }), undefined);
  assert.match(whoseNumber('w11700', { own })!, /the main portal hands out that number now/);
  assert.match(whoseNumber('w200001', { own })!, /the main portal or to another project's portal/);
  assert.equal(whoseNumber('not an id', { own }), undefined);
});

test('the tools that take an id say whose it is: read_work, a wait, a condition, the orchestrator tools', (t) => {
  const { hubDir } = movedPortals(t);
  const hub = openHub(hubDir);
  const whose = (id: string) => hub.store.whose!(id);
  const mine = item(11543, { sessionIds: ['s1'], text: 'Read w100007' } as Partial<WorkItem>);
  const read = (id: string, twice?: string) => readWork([mine], 's1', { id }, new Map(), undefined, undefined, undefined, (i, none) => missingWork(hub.store, i, none), { whose, usedTwice: () => twice });
  assert.throws(() => read('w100007'), /w100007 belongs to Final Factory's own portal/);
  assert.throws(() => read('w200007'), /outside what you may read.*another project's own portal/s);
  assert.match(read('w11543', 'This is w11543 of the main portal.'), /This is w11543 of the main portal\./);
  assert.doesNotMatch(read('w11543'), /This is w11543 of/);

  const wait = { kind: 'request' as const, ref: 'w100007', what: 'w100007 finishing' };
  assert.match(blockerProblem(wait, 'w1', { now: Date.now(), work: () => undefined, whose })!, /^no request "w100007"\. w100007 belongs to Final Factory's own portal/);
  assert.equal(blockerProblem(wait, 'w1', { now: Date.now(), work: () => undefined }), 'no request "w100007"');

  const env = setup(t);
  putRequests(env.store, [{ id: 'w1' }]);
  env.store.whose = whose;
  assert.throws(() => env.o.requireWork('w100007'), /belongs to Final Factory's own portal/);
  assert.match(env.o.noSuchRequest('w100007'), /belongs to Final Factory's own portal/);
  assert.doesNotMatch(env.o.noSuchRequest('w77'), /portal/);
});

test('every new id is taken by the store: no code counts requests by itself', () => {
  const dir = import.meta.dirname;
  const by = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/TestKit/.test(f) && /\+\+\s*(?:this\.)?(?:\w+\.)*workSeq|workSeq\s*(?:\+\+|\+ 1)/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(by, []);
});
