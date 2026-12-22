// w8945 (docs/multi-project.md §8.1 H3): the portal's own ledger at the hub, its orchestrator for each portal owner, and
// the one-off migration of FF Factory's requests out of Final Factory's ledger with nothing lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';
import { ledgerCounts, planPortalLedger, runOnFolder, runPortalLedgerMigration, moveOne, countsProblem, W8945_REPORT } from './w8945PortalLedger.ts';
import { portalWorkProblem } from '../shared/portalWork.ts';
import { memoryDirFor } from './orchestratorMemory.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const T = '2026-12-10T10:00:00.000Z';
const GAME = 'https://github.com/Final-Factory/FinalFactory.git';
const item = (id: string, o: Partial<WorkItem> = {}): WorkItem => ({ id, title: `Request ${id}`, brief: '', priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: T, updatedAt: T, sessionIds: [], overlaps: [], asks: 0, log: [], ...o });

const LEDGER = () => [
  item('w8013', { title: 'Vault: sign a Google account in', repo: 'Final-Factory/ff-factory', sessionIds: ['s1'], notes: [{ at: T, by: BEN, text: 'keep the sign-in' }] as never, log: ['10:00 filed'] }),
  item('w8936', { title: 'FF Factory: ask a project from the hub', sessionIds: ['s2', 's3'], status: 'done' }),
  item('w8937', { title: 'The dashboard', repo: 'https://github.com/Final-Factory/ff-factory', status: 'blocked' }),
  item('w9000', { title: 'Belt splitter piles up', repo: 'Final-Factory/FinalFactory', brief: 'Seen in FF Factory\'s live view.', sessionIds: ['s4'] }),
  item('w9001', { title: 'Mod loader crash', brief: 'Reported on FF Factory\'s dashboard' }),
  item('w9002', { title: 'Already moved', repo: 'Final-Factory/ff-factory', ledger: 'portal' }),
];

test("w8945: the plan moves FF Factory's repo and title, lists a brief's mention without moving it, and leaves the game's", () => {
  const { moves, mentions } = planPortalLedger(LEDGER(), GAME);
  assert.deepEqual(moves.map((m) => [m.id, m.why]), [['w8013', 'repo'], ['w8936', 'title'], ['w8937', 'repo']]);
  assert.deepEqual(mentions.map((m) => m.id), ['w9001'], 'a brief that names FF Factory stays, for a person to read');
});

function folder(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8945-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'work.json'), JSON.stringify({ seq: 9002, items: LEDGER() }));
  fs.writeFileSync(path.join(dir, 'timers.json'), JSON.stringify({ timers: [{ id: 't1', workIds: ['w8013'] }, { id: 't2', workIds: ['w9000'] }, { id: 't3' }], deliveries: {} }));
  fs.writeFileSync(path.join(dir, 'wakes.json'), JSON.stringify({ s1: { at: T }, s4: { at: T } }));
  fs.writeFileSync(path.join(dir, 'state.json'), '{}');
  fs.mkdirSync(path.join(dir, 'transcripts'));
  for (const s of ['s1', 's2', 's4']) fs.writeFileSync(path.join(dir, 'transcripts', `${s}.jsonl`), '{}\n');
  return dir;
}

test('w8945: the dry run on a folder writes nothing; the run on a copy backs up first, moves, and loses nothing; it runs once', (t) => {
  const dir = folder(t);
  const work = fs.readFileSync(path.join(dir, 'work.json'), 'utf8');
  const dry = runOnFolder(dir, false, GAME);
  assert.match(dry, /\| w8013 \| active \| repo is FF Factory \|/);
  assert.match(dry, /\| w8936 \| done \| title names FF Factory \|/);
  assert.match(dry, /- w9001 \(active\): Mod loader crash/);
  assert.match(dry, /\| Timers \| 3 \|/);
  assert.equal(fs.readFileSync(path.join(dir, 'work.json'), 'utf8'), work, 'the dry run changes nothing');
  assert.ok(!fs.existsSync(path.join(dir, W8945_REPORT)) && !fs.existsSync(path.join(dir, 'backups')));

  const before = ledgerCounts(LEDGER(), dir);
  assert.deepEqual(before, { requests: 6, portal: 1, project: 5, notes: 1, logLines: 1, sessions: 4, transcripts: 3, timers: 3, timersOnRequests: 2, wakes: 2 });
  const report = runOnFolder(dir, true, GAME);
  assert.match(report, /Nothing lost: every count is the same, but the 3 moved/);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'work.json'), 'utf8')) as { seq: number; items: WorkItem[] };
  assert.equal(saved.seq, 9002, 'the id sequence is kept');
  const by = new Map(saved.items.map((w) => [w.id, w]));
  for (const id of ['w8013', 'w8936', 'w8937', 'w9002']) assert.equal(by.get(id)!.ledger, 'portal', id);
  for (const id of ['w9000', 'w9001']) assert.equal(by.get(id)!.ledger, undefined, id);
  assert.deepEqual(by.get('w8013')!.sessionIds, ['s1']);
  assert.equal(by.get('w8013')!.notes!.length, 1);
  assert.equal(by.get('w8013')!.updatedAt, T, 'a move is no activity');
  assert.match(by.get('w8013')!.log.at(-1)!, /w8945: moved to the portal's ledger \(its repo is FF Factory\)/);
  const after = ledgerCounts(saved.items, dir);
  assert.equal(countsProblem(before, after, 3), undefined);
  const backups = fs.readdirSync(path.join(dir, 'backups'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^w8945-\d{8}T\d{6}Z$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0], 'work.json'), 'utf8')).items.length, 6);
  assert.equal(JSON.parse(work).items.find((w: WorkItem) => w.id === 'w8013').ledger, undefined, 'the backup is of before');
  assert.ok(fs.existsSync(path.join(dir, `${W8945_REPORT}.dry-run`)), 'the plan is on disk before anything moved');
  assert.match(runOnFolder(dir, true, GAME), /Already ran/);
});

test('w8945: a count that differs after the move is named in the report and the log line', (t) => {
  const dir = folder(t);
  const items = LEDGER();
  const lines: string[] = [];
  const report = runPortalLedgerMigration({
    dataDir: dir,
    gameRepo: GAME,
    items: () => items,
    move: (id, line) => {
      moveOne(items.find((w) => w.id === id)!, line, new Date(T));
      items.find((w) => w.id === id)!.notes = []; // a lost note
    },
    log: (l) => lines.push(l),
  })!;
  assert.match(report, /COUNTS DIFFER: Notes 0 \(expected 1\)/);
  assert.match(lines[0], /3 requests moved .*COUNTS DIFFER/);
});

test('w8945: only the portal owner files FF Factory work; the portal chat files only the portal\'s', () => {
  const owner = { displayName: 'Ben', role: 'owner' as const, cell: false };
  const what = { title: 'FF Factory: a dashboard fix', brief: 'x' };
  assert.equal(portalWorkProblem(what, owner, GAME), undefined);
  assert.match(portalWorkProblem(what, { ...owner, role: 'member' }, GAME)!, /only a portal owner/);
  assert.match(portalWorkProblem(what, { ...owner, cell: true }, GAME)!, /hub/);
  assert.match(portalWorkProblem({ title: 'Belt fix', brief: 'x', repo: 'Final-Factory/FinalFactory' }, owner, GAME, true)!, /portal's/);
  assert.equal(portalWorkProblem({ title: 'Belt fix', brief: 'x', repo: 'Final-Factory/FinalFactory' }, owner, GAME, false), undefined);
});

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8945-o-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    intake: {},
  } as unknown as Config;
  const people: UserInfo[] = [
    { ...BEN, role: 'owner', portal: true },
    { ...LOTH, role: 'member' },
  ];
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => people));
  agents.boot();
  const o = agents.orchestrators;
  const sent: { to: string; text: string }[] = [];
  const send = sessions.send.bind(sessions);
  sessions.send = ((id: string, text: string, ...rest: unknown[]) => {
    sent.push({ to: id, text });
    return (send as (...a: unknown[]) => unknown)(id, text, ...rest);
  }) as typeof sessions.send;
  t.after(async () => {
    o.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return r.content.map((c) => c.text).join('\n');
  };
  return { store, o, sent, call };
}

test("w8945: a portal owner has a second chat for the portal's ledger; its news goes there, and each chat lists only its ledger", async (t) => {
  const env = setup(t);
  const ben = env.o.personalFor(BEN);
  const portal = env.o.personalFor(BEN, true);
  assert.notEqual(ben.info.id, portal.info.id);
  assert.equal(portal.info.portal, true);
  assert.equal(portal.info.orchestratorRole, 'personal');
  assert.equal(portal.info.title, 'Ben · FF Factory');
  assert.equal(env.o.personalOf('ben')!.info.id, ben.info.id, "the project's chat is found as before");
  assert.equal(env.o.personalFor(LOTH, true).info.id, env.o.personalFor(LOTH).info.id, 'without the portal grant, there is no portal chat');
  assert.deepEqual(env.o.chatsOf('ben').map((h) => h.info.id), [ben.info.id, portal.info.id]);

  env.store.putWork(item('w8013', { title: 'Vault: sign a Google account in', ledger: 'portal' }));
  env.store.putWork(item('w9000', { title: 'Belt splitter piles up', repo: 'Final-Factory/FinalFactory' }));
  env.sent.length = 0;
  env.o.toPeople([BEN, LOTH], '[dispatch] w8013 needs your go');
  env.o.toPeople([BEN], '[dispatch] w9000 is done');
  const to = (needle: string) => env.sent.filter((s) => s.text.includes(needle)).map((s) => s.to);
  assert.deepEqual(to('w8013'), [portal.info.id, env.o.personalOf('lothsahn')!.info.id], "the portal owner hears in the portal chat; the rest in their own");
  assert.deepEqual(to('w9000'), [ben.info.id]);

  const inPortal = await env.call(portal.info, 'list_work', {});
  const inProject = await env.call(ben.info, 'list_work', {});
  assert.match(inPortal, /w8013/);
  assert.doesNotMatch(inPortal, /w9000/);
  assert.match(inProject, /w9000/);
  assert.doesNotMatch(inProject, /w8013/);
  assert.match(await env.call(portal.info, 'list_work', { id: 'w8013' }), /In the portal's ledger/);
});

test("w8945: the portal chat's memory is its own folder, seeded once from the person's", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8945-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { dataDir: dir, orchestrator: {} } as unknown as Config;
  const own = memoryDirFor(cfg, { orchestratorRole: 'personal', requestedBy: BEN });
  fs.writeFileSync(path.join(own, 'MEMORY.md'), 'Ben likes short answers.');
  const portal = memoryDirFor(cfg, { orchestratorRole: 'personal', requestedBy: BEN, portal: true });
  assert.equal(path.basename(portal), 'portal-person-ben');
  assert.equal(fs.readFileSync(path.join(portal, 'MEMORY.md'), 'utf8'), 'Ben likes short answers.');
  fs.writeFileSync(path.join(portal, 'MEMORY.md'), 'The portal: vault first.');
  memoryDirFor(cfg, { orchestratorRole: 'personal', requestedBy: BEN, portal: true });
  assert.equal(fs.readFileSync(path.join(portal, 'MEMORY.md'), 'utf8'), 'The portal: vault first.', 'seeded once, then its own');
  assert.equal(fs.readFileSync(path.join(own, 'MEMORY.md'), 'utf8'), 'Ben likes short answers.');
});
