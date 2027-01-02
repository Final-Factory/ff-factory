// w11546 (docs/multi-project.md §3.2): a project's owner connects computers to their own project, off unless the admin
// turned it on. The rules on their own, then a real hub with a fake cell and no real daemon: each person, with the setting
// off, on for their own computers, and on for all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SETTABLE_KEYS } from './appConfig.ts';
import { Auth } from './auth.ts';
import { changeOwnerMachines, inScope, profileProblem, readOwnerMachines, roomFor, takingProblem } from './ownerMachines.ts';
import { matchAction } from './portalAct.ts';
import { Projects, type ProjectRecord } from './projects.ts';
import { Store } from './store.ts';
import { removeTmp } from './testTmp.ts';
import type { Machine } from '../shared/types.ts';

const PW = 'correct horse battery staple';
const D = { cap: 2, reserve: 1 };

test('w11546: the setting is off unless the file says otherwise in full, and an odd owner entry is nobody', () => {
  for (const raw of [undefined, null, 'all', [], { mode: 'ON' }, { mode: true }, { owners: { pc: 'sam' } }]) assert.equal(readOwnerMachines(raw).mode, 'off', JSON.stringify(raw));
  const s = readOwnerMachines(JSON.parse('{"mode":"own","owners":{"pc":"sam","Bad Id":"sam","__proto__":"sam","mac":7,"box":"a b"}}'));
  assert.deepEqual({ ...s.owners }, { pc: 'sam' });
  assert.equal(inScope(s, 'sam', 'pc'), true);
  assert.equal(inScope(s, 'kim', 'pc'), false);
  assert.equal(inScope(s, 'sam', 'mac'), false);
  assert.equal(inScope(s, 'sam', 'constructor'), false);
  assert.equal(inScope(s, '', 'mac'), false);
  assert.equal(inScope({ ...s, mode: 'off' }, 'sam', 'pc'), false);
  assert.equal(inScope({ ...s, mode: 'all' }, 'kim', 'mac'), true);
});

test('w11546: a change merges owners and names what is wrong with it', () => {
  const known = { machine: (m: string) => m === 'pc' || m === 'mac', login: (u: string) => u === 'sam' || u === 'kim' };
  const now = readOwnerMachines({ mode: 'own', owners: { pc: 'sam', gone: 'sam' } });
  const next = changeOwnerMachines(now, { owners: { mac: 'kim', gone: null } }, known);
  assert.ok(typeof next !== 'string');
  assert.equal(next.mode, 'own');
  assert.deepEqual({ ...next.owners }, { pc: 'sam', mac: 'kim' });
  for (const [body, why] of [
    [undefined, /a body/],
    [{}, /needed/],
    [{ mode: 'on' }, /mode is/],
    [{ mode: 'all', admin: true }, /no such field/],
    [{ owners: ['pc'] }, /owners is an object/],
    [{ owners: { nope: 'sam' } }, /no computer/],
    [{ owners: { pc: 'stranger' } }, /no such login/],
    [{ owners: { pc: '' } }, /no such login/],
  ] as const) assert.match(changeOwnerMachines(now, body, known) as string, why);
});

test("w11546: an owner's share never takes another project's slots, reserve or whole computer", () => {
  const p = (id: string, m?: { cap?: number; reserve?: number; profile?: 'light' | 'full' }, more: Partial<ProjectRecord> = {}): ProjectRecord => ({ id, name: id, ...(m ? { machines: { pc: m } } : {}), ...more }) as ProjectRecord;
  const room = (all: ProjectRecord[], slots = 10) => roomFor(all, 'mine', 'pc', slots, D);
  assert.deepEqual(room([p('mine')]), { slots: 10, maxCap: 10, maxReserve: 10, held: false });
  const a = room([p('mine'), p('other', { cap: 6, reserve: 4 })]);
  assert.deepEqual(a, { slots: 10, maxCap: 6, maxReserve: 4, held: false });
  assert.equal(takingProblem(a, 'pc', { cap: 6, reserve: 4 }), undefined);
  assert.match(takingProblem(a, 'pc', { cap: 7, reserve: 0 })!, /at most 6/);
  assert.match(takingProblem(a, 'pc', { cap: 6, reserve: 5 })!, /at most 4/);
  assert.doesNotMatch(takingProblem(a, 'pc', { cap: 7, reserve: 0 })!, /other"|"other/, 'no project is named');
  // Defaults count as the hub's own; an archived project and this one do not; the built-in one reaches every slot.
  assert.deepEqual(room([p('mine', { cap: 9, reserve: 9 }), p('other', {}), p('old', { cap: 9, reserve: 9 }, { archived: true })]), { slots: 10, maxCap: 9, maxReserve: 8, held: false });
  assert.equal(room([p('final-factory', undefined, { builtIn: true })]).maxReserve, 0);
  // What the admin gave may be kept or lowered on an overcommitted computer, never raised.
  const over = room([p('mine'), p('other', { cap: 10, reserve: 8 })]);
  assert.equal(takingProblem(over, 'pc', { cap: 5, reserve: 2 }, { cap: 5, reserve: 2 }), undefined);
  assert.ok(takingProblem(over, 'pc', { cap: 6, reserve: 2 }, { cap: 5, reserve: 2 }));
  assert.ok(takingProblem(over, 'pc', { cap: 5, reserve: 3 }, { cap: 5, reserve: 2 }));
  assert.match(takingProblem(room([p('mine')], 0), 'pc', { cap: 1, reserve: 0 })!, /takes no agents/);
  const held = room([p('mine'), p('other', { cap: 1, reserve: 0, profile: 'full' })]);
  assert.equal(takingProblem(held, 'pc', { cap: 1, reserve: 0, profile: 'full' }), undefined, 'w11880: multiple full-profile projects may share a computer within slot limits');
  assert.equal(takingProblem(held, 'pc', { cap: 1, reserve: 0, profile: 'light' }), undefined);
});

test('w11546: an owner gets the kind of assignment their project needs, and never changes one', () => {
  assert.equal(profileProblem('wingman', 'light'), undefined);
  assert.match(profileProblem('wingman', 'full')!, /only the admin/);
  assert.equal(profileProblem('final-factory', 'full'), undefined);
  assert.match(profileProblem('final-factory', 'light')!, /full/);
  assert.match(profileProblem('wingman', 'light', { cap: 1, reserve: 0, profile: 'full' })!, /full/);
});

test('w11546: a deleted login or computer leaves no ownership, and a gone computer\'s shares are no claim', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11546-forget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'projects.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'wingman', name: 'W', cell: { port: 7411 }, machines: { pc: { cap: 2, reserve: 1 }, mac: { cap: 1, reserve: 0 } } }] }));
  const p = new Projects(dir, () => 'Hub');
  p.setOwnerMachines({ mode: 'own', owners: { pc: 'sam', mac: 'sam', nas: 'kim' } });
  const was = fs.readFileSync(file, 'utf8');
  assert.deepEqual(p.forget({ login: 'nobody' }), []);
  assert.deepEqual(p.forget({ machine: 'other' }), []);
  assert.equal(fs.readFileSync(file, 'utf8'), was, 'nothing to forget writes nothing');
  assert.deepEqual(p.forget({ machine: 'pc' }), ['pc']);
  assert.deepEqual({ ...p.ownerMachines().owners }, { mac: 'sam', nas: 'kim' });
  assert.deepEqual(p.list().find((x) => x.id === 'wingman')!.machines, { pc: { cap: 2, reserve: 1, lapsed: true }, mac: { cap: 1, reserve: 0 } });
  assert.deepEqual(p.forget({ login: 'sam' }), ['mac']);
  assert.deepEqual(p.ownerMachines().mode, 'own');
  assert.deepEqual({ ...p.ownerMachines().owners }, { nas: 'kim' });
});

test('w11546: no set_app_config key reaches the setting, and portal_action runs its route only on the person\'s own turn', () => {
  assert.deepEqual(SETTABLE_KEYS.filter((k) => /ownerMachine|owner-machine/i.test(k)), []);
  const hit = matchAction('PUT', '/api/admin/owner-machines');
  assert.equal((hit as { rule?: { cls: string } }).rule?.cls, 'own-turn');
});

test('w11546: a real hub: the admin, an owner, another project\'s owner and a member, with the setting off, own and all', { timeout: 120_000 }, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11546-'));
  const data = path.join(base, 'data');
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  for (const d of [data, repo, home]) fs.mkdirSync(d);
  fs.writeFileSync(
    path.join(base, 'config.json'),
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      dataDir: data,
      sandboxRoot: path.join(base, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      orchestrator: { notifyOnWorkerEvents: false },
    }),
  );
  // A fake cell for both projects: it issues and revokes credentials. `hold` runs before an answer.
  const calls: { action: string; machine: string }[] = [];
  let hold: ((action: string) => Promise<unknown>) | undefined;
  let refuse = false;
  const cell = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/internal/machine-credential') return void res.writeHead(404).end('{}');
      const b = JSON.parse(body) as { action: string; machine: string };
      calls.push({ action: b.action, machine: b.machine });
      try {
        await hold?.(b.action);
      } catch {
        return void res.destroy();
      }
      if (refuse) return void res.writeHead(403).end('{}');
      res.writeHead(200).end(JSON.stringify(b.action === 'issue' ? { token: `tok-${calls.length}` } : {}));
    });
  });
  await new Promise<void>((r) => cell.listen(0, '127.0.0.1', r));
  t.after(() => void cell.close());
  const cellPort = (cell.address() as AddressInfo).port;
  const file = path.join(data, 'projects.json');
  const record = (id: string, name: string) => ({ id, name, cell: { port: cellPort } });
  fs.writeFileSync(file, JSON.stringify({ projects: [record('final-factory', 'Final Factory'), { ...record('wingman', 'Wingman'), machines: { shared: { cap: 2, reserve: 1 } } }, { ...record('secretproj', 'Hidden Name'), machines: { shared: { cap: 4, reserve: 3 } } }, { id: 'faraway', name: 'Faraway', cell: { url: `http://127.0.0.1:${cellPort}`, machine: 'mac' } }] }));
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('ada', PW, { role: 'owner' });
  await auth.setUser('sam', PW, { displayName: 'Sam' }, { projects: { wingman: 'owner' } });
  await auth.setUser('kim', PW, { displayName: 'Kim' }, { projects: { secretproj: 'owner', faraway: 'owner', wingman: 'member' } });
  await auth.setUser('max', PW, { displayName: 'Max' }, { projects: { wingman: 'member' } });
  await auth.setUser('pat', PW, { displayName: 'Pat' }, { portal: true, projects: { 'final-factory': 'owner' } });
  auth.setGrants('ada', { admin: true });
  const store = new Store(data);
  for (const id of ['pc', 'mac', 'shared', 'away']) store.putMachine({ id, host: `${id}.tail`, purpose: 'private purpose', status: 'ready', online: false, agentLimit: 6, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '', ...(id === 'pc' ? { sandboxes: [{ id: 'agent7', kind: 'light', leftBy: 'final-factory' }, { id: 'agent8', kind: 'light', leftBy: 'final-factory' }, { id: 'agent9', kind: 'light' }] } : {}) } as unknown as Machine);
  store.flush();
  // A dry run links no daemon, so a preload stands in for the links: every computer but `away` is online with child daemons,
  // and what the hub sends one is a line of its output.
  // While `fullSafe` exists, their daemons also say a full assignment is safe there (w11545).
  const fullSafe = path.join(base, 'full-safe');
  // A computer named in `offline` has no link; one named in `hello` says hello again (and the file goes).
  const offline = path.join(base, 'offline');
  const hello = path.join(base, 'hello');
  // "<computer> <project>": that computer says nothing of the project runs there any more (project_unassigned).
  const gone = path.join(base, 'gone');
  // w11573: while it exists, `pc` can end a leaving project's workers, says what still runs there, and has a folder one left.
  const forceable = path.join(base, 'forceable');
  // w11880: while it exists, daemons also advertise multiFullProfile.
  const multiFull = path.join(base, 'multi-full');
  const preload = path.join(base, 'links.mjs');
  fs.writeFileSync(
    preload,
    `import { existsSync, readFileSync, rmSync } from 'node:fs';
import { MachineManager as M } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'machines.ts')).href)};
const named = (f) => existsSync(f) ? readFileSync(f, 'utf8') : '';
setInterval(() => { const id = named(process.env.TEST_HELLO); if (!id || !globalThis.mm) return; rmSync(process.env.TEST_HELLO); globalThis.mm.onChildDaemonsHello(id); globalThis.mm.onFullProfileHello(id); }, 20).unref();
setInterval(() => { const said = named(process.env.TEST_GONE); if (!said || !globalThis.mm) return; rmSync(process.env.TEST_GONE); globalThis.mm.onUnassigned(...said.split(' ')); console.log('TEST-GONE ' + said); }, 20).unref();
const can = () => existsSync(process.env.TEST_FORCEABLE);
M.prototype.projectForce = function (id) { return can() && id === 'pc' && this.isOnline(id); };
M.prototype.projectLeaving = function (id, project) { return can() && id === 'pc' && project === 'final-factory' ? { running: [{ id: 'abcd1234', sandbox: 'alpha' }] } : undefined; };
M.prototype.deleteLightFolder = async function (id, folder, ...rest) { console.log('TEST-FREE ' + JSON.stringify([id, folder, ...rest])); if (folder === 'agent8') throw new Error('it holds unsaved work'); return 'deleted'; };
M.prototype.isOnline = function (id) { globalThis.mm = this; if (id === 'away' || id === named(process.env.TEST_OFFLINE)) return false; const safe = existsSync(process.env.TEST_FULL_SAFE); const multi = existsSync(process.env.TEST_MULTI_FULL); this.hellos.set(id, { protocol: 9, childDaemons: true, ...(safe ? { fullProfileChild: true, fullProfileShared: true } : {}), ...(multi ? { multiFullProfile: true } : {}) }); return this.store.machines.has(id); };
M.prototype.post = function (id, msg, must = true) { if (id === named(process.env.TEST_OFFLINE)) { if (must) throw new Error('machine ' + id + ' is offline'); return; } console.log('TEST-POST ' + JSON.stringify({ machine: id, msg })); };
`,
  );

  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', TEST_FULL_SAFE: fullSafe, TEST_MULTI_FULL: multiFull, TEST_OFFLINE: offline, TEST_HELLO: hello, TEST_GONE: gone, TEST_FORCEABLE: forceable, FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    // Only now: hooks run in the order they were added, and Windows removes no folder a live server holds (w11713).
    removeTmp(base);
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
    const end = Date.now() + 60_000;
    while (!(await ok())) {
      if (child.exitCode !== null) assert.fail(`the server exited (${child.exitCode}):\n${log}`);
      if (Date.now() > end) assert.fail(`no ${what} within 60 s:\n${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  await until('start', () => /on http:\/\/127\.0\.0\.1:\d+ /.test(log));
  const at = `http://127.0.0.1:${/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]}`;

  const cookies: Record<string, string> = {};
  for (const u of ['ada', 'sam', 'kim', 'max', 'pat']) {
    const r = await fetch(`${at}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: PW }) });
    assert.equal(r.status, 200, `${u} logs in`);
    cookies[u] = /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  }
  const ask = async (who: string, method: string, p: string, body?: unknown) => {
    const r = await fetch(`${at}${p}`, { method, headers: { cookie: cookies[who], 'content-type': 'application/json', origin: at }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  const M = (m: string, p = 'wingman') => `/api/admin/projects/${p}/machines/${m}`;
  const LIST = '/api/admin/projects/wingman/machines';
  const SETTING = '/api/admin/owner-machines';
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { projects: { id: string; machines?: Record<string, unknown> }[] };
  const machinesOf = (id: string) => onDisk().projects.find((p) => p.id === id)!.machines ?? {};

  const assigns = () => [...log.matchAll(/^TEST-POST (.*)$/gm)].map((m) => JSON.parse(m[1]) as { machine: string; msg: { type: string } }).filter((s) => s.msg.type === 'project_assign');

  // Off: as before this change. Only the admin.
  const NOT_ADMIN = 'only the admin manages projects and people';
  // w11591: a portal owner is told who the admin is and what is left to them.
  const NOT_ADMIN_OWNER = 'only the admin (ada) manages projects and people: ask ada to make this change. As a portal owner you still manage the Portal settings, devices and the vault yourself';
  assert.equal((await ask('pat', 'GET', '/api/admin/people')).json.error, NOT_ADMIN_OWNER);
  assert.equal((await ask('sam', 'GET', '/api/admin/people')).json.error, NOT_ADMIN);
  for (const who of ['sam', 'kim', 'max', 'pat']) {
    for (const [method, body] of [['PUT', { cap: 1, reserve: 0 }], ['DELETE', undefined]] as const) {
      const r = await ask(who, method, M(method === 'PUT' ? 'pc' : 'shared'), body);
      assert.equal(r.status, 403, `${who} ${method} while off`);
      assert.equal(r.json.error, who === 'pat' ? NOT_ADMIN_OWNER : NOT_ADMIN);
    }
  }
  assert.deepEqual((await ask('sam', 'GET', LIST)).json, { on: false, machines: [] });
  for (const who of ['kim', 'max', 'pat']) assert.equal((await ask(who, 'GET', LIST)).status, 403, who);
  assert.equal(calls.length, 0);

  // Nobody but the admin turns it on, by the page or by portal_action (the same route, as the person).
  for (const who of ['sam', 'kim', 'max', 'pat']) assert.equal((await ask(who, 'PUT', SETTING, { mode: 'all' })).status, 403, who);
  assert.equal((await ask('sam', 'GET', LIST)).json.on, false);
  assert.equal((await ask('ada', 'GET', '/api/admin/people')).json.ownerMachines.mode, 'off');
  assert.equal((await ask('ada', 'PUT', SETTING, { mode: 'yes' })).status, 400);

  // Own: only the computers the admin recorded as theirs.
  assert.equal((await ask('ada', 'PUT', SETTING, { mode: 'own', owners: { pc: 'sam', shared: 'sam', mac: 'kim' } })).status, 200);
  const list = await ask('sam', 'GET', LIST);
  assert.equal(list.json.on, true);
  assert.deepEqual(list.json.machines.map((m: { id: string }) => m.id).sort(), ['pc', 'shared']);
  for (const word of ['secretproj', 'Hidden Name', 'kim', 'private purpose', '.tail', '"owners"', 'port']) assert.ok(!list.text.includes(word), `the owner's list says "${word}": ${list.text}`);
  const shared = list.json.machines.find((m: { id: string }) => m.id === 'shared');
  assert.deepEqual(shared.room, { slots: 6, maxCap: 3, maxReserve: 2 });
  for (const [who, why] of [['kim', /project's owners/], ['max', /project's owners/], ['pat', /project's owners/]] as const) {
    const r = await ask(who, 'PUT', M('mac'), { cap: 1, reserve: 0 });
    assert.equal(r.status, 403, who);
    assert.match(r.json.error, why);
    assert.equal((await ask(who, 'DELETE', M('shared'))).status, 403, who);
    assert.equal((await ask(who, 'GET', LIST)).status, 403, who);
    assert.equal((await ask(who, 'PUT', SETTING, { mode: 'off' })).status, 403, who);
  }
  assert.match((await ask('sam', 'PUT', M('mac'), { cap: 1, reserve: 0 })).json.error, /recorded as yours/);
  assert.match((await ask('sam', 'PUT', M('nosuch'), { cap: 1, reserve: 0 })).json.error, /recorded as yours/, 'an unknown computer reads the same');
  assert.equal((await ask('sam', 'PUT', M('pc', 'secretproj'), { cap: 1, reserve: 0 })).status, 403, "another project's");
  assert.equal((await ask('sam', 'DELETE', M('shared', 'secretproj'))).status, 403);

  // Theirs: assign, change, unassign.
  const put = await ask('sam', 'PUT', M('pc'), { cap: 3, reserve: 1 });
  assert.equal(put.status, 200, put.text);
  assert.deepEqual(Object.keys(put.json.project).sort(), ['id', 'machines', 'name']);
  assert.deepEqual(machinesOf('wingman').pc, { cap: 3, reserve: 1 });
  assert.equal(assigns().at(-1)?.machine, 'pc');
  assert.equal((await ask('sam', 'PUT', M('pc'), { cap: 2, reserve: 0 })).status, 200);
  assert.deepEqual(machinesOf('wingman').pc, { cap: 2, reserve: 0 });
  assert.match((await ask('sam', 'PUT', M('pc'), { cap: 2, reserve: 0, profile: 'full' })).json.error, /only the admin/);

  // No taking, no shrinking, and the other project's share never moved.
  const before = calls.length;
  assert.match((await ask('sam', 'PUT', M('shared'), { cap: 4, reserve: 1 })).json.error, /at most 3/);
  assert.match((await ask('sam', 'PUT', M('shared'), { cap: 3, reserve: 3 })).json.error, /at most 2/);
  assert.equal(calls.length, before, 'refused before the cell is asked');
  assert.equal((await ask('sam', 'PUT', M('shared'), { cap: 3, reserve: 2 })).status, 200);
  assert.deepEqual(machinesOf('secretproj'), { shared: { cap: 4, reserve: 3 } });

  // The admin turns it off while the cell answers: nothing new is assigned, and what was there keeps its share.
  assert.equal((await ask('sam', 'DELETE', M('pc'))).status, 200);
  assert.equal(machinesOf('wingman').pc, undefined);
  assert.equal((await ask('sam', 'DELETE', M('pc'))).status, 404);
  hold = async (a) => a === 'issue' && ask('ada', 'PUT', SETTING, { mode: 'off' });
  const n = assigns().length;
  const late = await ask('sam', 'PUT', M('pc'), { cap: 1, reserve: 0 });
  assert.equal(late.status, 403, late.text);
  assert.equal(calls.at(-1)?.action, 'revoke');
  assert.equal(machinesOf('wingman').pc, undefined);
  assert.equal(assigns().length, n);
  hold = undefined;
  assert.deepEqual(machinesOf('wingman').shared, { cap: 3, reserve: 2 }, 'turning it off keeps what is connected');
  assert.equal((await ask('sam', 'PUT', M('shared'), { cap: 1, reserve: 0 })).status, 403);

  // All: any computer, still only for their own project.
  assert.equal((await ask('ada', 'PUT', SETTING, { mode: 'all' })).status, 200);
  assert.equal((await ask('sam', 'GET', LIST)).json.machines.length, 4);
  assert.equal((await ask('sam', 'PUT', M('mac'), { cap: 1, reserve: 0 })).status, 200);
  for (const who of ['kim', 'max', 'pat']) assert.equal((await ask(who, 'PUT', M('mac'), { cap: 1, reserve: 0 })).status, 403, who);
  assert.equal((await ask('sam', 'GET', '/api/admin/people')).status, 403, "every login and project stays the admin's to see");
  assert.match((await ask('sam', 'PUT', M('away'), { cap: 1, reserve: 0 })).json.error, /offline/);
  // Final Factory's owner (it is a project of its own here): only a full assignment, and only where the admin's would pass.
  assert.equal((await ask('pat', 'GET', '/api/admin/projects/final-factory/machines')).json.profile, 'full');
  assert.match((await ask('pat', 'PUT', M('pc', 'final-factory'), { cap: 1, reserve: 0 })).json.error, /needs a full assignment/);
  const full = { cap: 1, reserve: 0, profile: 'full' };
  const asOwner = await ask('pat', 'PUT', M('pc', 'final-factory'), full);
  const asAdmin = await ask('ada', 'PUT', M('pc', 'final-factory'), full);
  assert.equal(asOwner.status, 409, asOwner.text);
  assert.deepEqual(asOwner.json, asAdmin.json, 'the same check refuses both');
  assert.match(asOwner.json.error, /cannot be shared safely yet/, "w11545: the computer's daemon has no such fix");
  assert.match((await ask('pat', 'PUT', M('away', 'final-factory'), full)).json.error, /cannot be shared safely yet/, 'nor is it queued for a computer that is away');
  const seen = (await ask('pat', 'GET', '/api/admin/projects/final-factory/machines')).json.machines as { id: string; refusal?: string }[];
  for (const id of ['pc', 'away']) assert.match(seen.find((m) => m.id === id)!.refusal!, /cannot be shared safely yet/, id);
  assert.deepEqual(machinesOf('final-factory'), {});
  // With the fix on the computer an owner's goes through, and is let go only while the fix is there.
  fs.writeFileSync(fullSafe, '');
  assert.equal((await ask('pat', 'PUT', M('pc', 'final-factory'), full)).status, 200);
  assert.deepEqual(machinesOf('final-factory').pc, full);
  // w11880: a second full-profile project on `pc` requires multiFullProfile on the daemon, then succeeds alongside final-factory.
  const noMulti = await ask('ada', 'PUT', M('pc', 'wingman'), { cap: 2, reserve: 1, profile: 'full' });
  assert.equal(noMulti.status, 409, noMulti.text);
  assert.match(noMulti.json.error, /does not support multiple full-profile projects yet/);
  fs.writeFileSync(multiFull, '');
  const secondFull = await ask('ada', 'PUT', M('pc', 'wingman'), { cap: 2, reserve: 1, profile: 'full' });
  assert.equal(secondFull.status, 200, secondFull.text);
  assert.deepEqual(machinesOf('wingman').pc, { cap: 2, reserve: 1, profile: 'full' });
  assert.deepEqual(machinesOf('final-factory').pc, full);
  // Clean up wingman's full assignment on pc so the rest of the test proceeds from the same baseline.
  assert.equal((await ask('ada', 'DELETE', M('pc', 'wingman'))).status, 200);
  const wGone = log.split('TEST-GONE').length;
  fs.writeFileSync(gone, 'pc wingman');
  await until('wingman gone', () => log.split('TEST-GONE').length > wGone);
  await until('wingman let go', () => !machinesOf('wingman').pc);
  assert.equal(machinesOf('wingman').pc, undefined);
  fs.rmSync(multiFull);
  fs.rmSync(fullSafe);
  const stuck = await ask('pat', 'DELETE', M('pc', 'final-factory'));
  assert.equal(stuck.status, 409, stuck.text);
  assert.match(stuck.json.error, /cannot be disconnected safely now/);
  assert.deepEqual(machinesOf('final-factory').pc, full);
  fs.writeFileSync(fullSafe, '');
  // w11545: its workers there finish and save first, linked to their cell: the share and the credential go when the computer
  // says so, and not when it says so of a share given again meanwhile.
  const sayGone = async (said: string) => {
    const n = log.split('TEST-GONE').length;
    fs.writeFileSync(gone, said);
    await until('gone', () => log.split('TEST-GONE').length > n);
  };
  const revokes = () => calls.filter((c) => c.action === 'revoke').length;
  const revoked = revokes();
  const leaving = await ask('pat', 'DELETE', M('pc', 'final-factory'));
  assert.equal(leaving.status, 200);
  assert.equal(leaving.json.leaving, true);
  assert.deepEqual(machinesOf('final-factory').pc, { ...full, leaving: true });
  assert.equal(revokes(), revoked, 'its workers keep their credential');
  // w11573: who it waits for is on both pages, and only the admin ends them, on a computer whose daemon can.
  const view = async () => (await ask('ada', 'GET', '/api/admin/people')).json.leaving;
  const listed = async () => ((await ask('pat', 'GET', '/api/admin/projects/final-factory/machines')).json.machines as { id: string; running?: unknown }[]).find((m) => m.id === 'pc')!.running;
  const forced = () => log.split('"type":"project_unassign","project":"final-factory","force":true').length - 1;
  const FORCE = `${M('pc', 'final-factory')}?force=1`;
  assert.deepEqual(await view(), { 'final-factory': { pc: {} } });
  const cannot = await ask('ada', 'DELETE', FORCE);
  assert.equal(cannot.status, 409, cannot.text);
  assert.match(cannot.json.error, /update it first/);
  fs.writeFileSync(forceable, '');
  const running = [{ id: 'abcd1234', sandbox: 'alpha' }];
  assert.deepEqual(await view(), { 'final-factory': { pc: { running, force: true } } });
  assert.deepEqual(await listed(), running);
  for (const who of ['pat', 'sam', 'max']) assert.equal((await ask(who, 'DELETE', FORCE)).status, 403, who);
  assert.equal((await ask('ada', 'DELETE', `${M('shared')}?force=1`)).status, 400, 'a share with no sandboxes of its own');
  fs.writeFileSync(offline, 'pc');
  assert.match((await ask('ada', 'DELETE', FORCE)).json.error, /offline/);
  fs.rmSync(offline);
  assert.equal(forced(), 0, 'nothing refused reached the computer');
  const now = await ask('ada', 'DELETE', FORCE);
  assert.equal(now.json.leaving, true, now.text);
  assert.equal(forced(), 1);
  assert.equal(revokes(), revoked, 'the credential goes once the computer says the project is gone');
  fs.rmSync(forceable);
  // Its answer is sent once and lost with the link: the computer is asked again at its next hello.
  const asks = () => log.split('"type":"project_unassign","project":"final-factory"').length;
  const asked = asks();
  fs.writeFileSync(hello, 'pc');
  await until('asked again', () => asks() > asked);
  assert.equal((await ask('pat', 'PUT', M('pc', 'final-factory'), full)).status, 200);
  assert.deepEqual(machinesOf('final-factory').pc, full, 'assigned again: it stays');
  await sayGone('pc final-factory');
  await sayGone('pc nosuch');
  assert.deepEqual(machinesOf('final-factory').pc, full);
  assert.equal(revokes(), revoked);
  assert.equal((await ask('pat', 'DELETE', M('pc', 'final-factory'))).status, 200);
  await sayGone('pc final-factory');
  await until('let go', () => !machinesOf('final-factory').pc);
  assert.equal(revokes(), revoked + 1);
  // One that is offline is told at its next hello; asked again while it still cannot answer, the admin ends it now.
  assert.equal((await ask('ada', 'PUT', M('pc', 'final-factory'), full)).status, 200);
  fs.writeFileSync(offline, 'pc');
  assert.equal((await ask('ada', 'DELETE', M('pc', 'final-factory'))).json.leaving, true);
  assert.equal(revokes(), revoked + 1);
  assert.equal((await ask('ada', 'DELETE', M('pc', 'final-factory'))).json.leaving, undefined);
  assert.deepEqual(machinesOf('final-factory'), {});
  assert.equal(revokes(), revoked + 2);
  fs.rmSync(offline);
  // w11573: a folder a disconnected project left is freed by the admin alone, through the daemon's own checks, never by force.
  const LEFT = (f: string) => `/api/machines/pc/left-folders/${f}`;
  for (const who of ['sam', 'max', 'pat']) assert.equal((await ask(who, 'DELETE', LEFT('agent7'))).status, 403, who);
  assert.equal((await ask('ada', 'DELETE', LEFT('nosuch'))).status, 404);
  assert.match((await ask('ada', 'DELETE', LEFT('agent9'))).json.error, /was not left by/);
  assert.equal((await ask('ada', 'DELETE', LEFT('agent7'))).json.note, 'deleted');
  const holds = await ask('ada', 'DELETE', LEFT('agent8'));
  assert.deepEqual([holds.status, holds.json.error], [409, 'it holds unsaved work']);
  assert.deepEqual([...log.matchAll(/^TEST-FREE (.*)$/gm)].map((m) => JSON.parse(m[1]) as unknown), [['pc', 'agent7'], ['pc', 'agent8']]);
  // The admin is not held to the owners' limits.
  assert.equal((await ask('ada', 'PUT', M('shared'), { cap: 6, reserve: 6 })).status, 200);

  const posts = () => [...log.matchAll(/^TEST-POST (.*)$/gm)].map((m) => JSON.parse(m[1]) as { machine: string; msg: { type: string; project?: string; cap?: number } });
  const lastTo = (machine: string) => posts().filter((p) => p.machine === machine && /^project_(un)?assign$/.test(p.msg.type)).at(-1)?.msg;
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const archive = (archived: boolean) => ask('ada', 'PUT', '/api/admin/projects/wingman', { archived });

  // A share from before the project was archived is no claim over what others took since.
  assert.equal((await archive(true)).status, 200);
  assert.equal((await ask('kim', 'PUT', M('shared', 'secretproj'), { cap: 5, reserve: 5 })).status, 200);
  assert.equal((await archive(false)).status, 200);
  assert.match((await ask('sam', 'PUT', M('shared'), { cap: 6, reserve: 6 })).json.error, /at most 1/);
  assert.equal((await ask('sam', 'PUT', M('shared'), { cap: 1, reserve: 0 })).status, 200);
  assert.deepEqual(machinesOf('wingman').shared, { cap: 1, reserve: 0 });
  assert.deepEqual(machinesOf('secretproj').shared, { cap: 5, reserve: 5 });

  // So too for a project archived before shares were marked, and a full share the admin once gave is no claim to another.
  const old = onDisk();
  const w = old.projects.find((p) => p.id === 'wingman')! as { archived?: boolean; machines?: Record<string, unknown> };
  w.archived = true;
  w.machines = { ...w.machines, shared: { cap: 6, reserve: 6 }, pc: { cap: 1, reserve: 0, profile: 'full' } };
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal((await archive(false)).status, 200);
  assert.match((await ask('sam', 'PUT', M('shared'), { cap: 6, reserve: 6 })).json.error, /at most 1/);
  assert.match((await ask('sam', 'PUT', M('pc'), { cap: 6, reserve: 0, profile: 'full' })).json.error, /only the admin/);
  assert.equal((await ask('ada', 'DELETE', M('pc'))).status, 200);

  // The computer comes back while its disconnect waits for the cell: it is told again once no record lists it.
  assert.equal((await ask('sam', 'PUT', M('pc'), { cap: 1, reserve: 0 })).status, 200);
  fs.writeFileSync(offline, 'pc');
  hold = async (a) => a === 'revoke' && fs.rmSync(offline);
  assert.equal((await ask('sam', 'DELETE', M('pc'))).status, 200);
  hold = undefined;
  assert.equal(lastTo('pc')?.type, 'project_unassign');

  // A disconnect asked for while a connect waits for the cell comes after it, and the other way round.
  let other: Promise<{ status: number }> | undefined;
  hold = async (a) => {
    if (a !== 'issue' || other) return;
    other = Promise.resolve({ status: 0 });
    assert.match((await ask('sam', 'PUT', M('pc'), { cap: 1, reserve: 0 })).json.error, /still running/, "an owner's never lines up");
    other = ask('ada', 'DELETE', M('pc'));
    await settle();
  };
  assert.equal((await ask('sam', 'PUT', M('pc'), { cap: 1, reserve: 0 })).status, 200);
  assert.equal((await other!).status, 200);
  assert.equal(machinesOf('wingman').pc, undefined);
  assert.equal(lastTo('pc')?.type, 'project_unassign');
  assert.equal(calls.at(-1)?.action, 'revoke');
  hold = undefined;
  assert.equal((await ask('sam', 'PUT', M('pc'), { cap: 1, reserve: 0 })).status, 200);
  other = undefined;
  hold = async (a) => {
    if (a !== 'revoke' || other) return;
    other = ask('ada', 'PUT', M('pc'), { cap: 2, reserve: 0 });
    await settle();
  };
  assert.equal((await ask('sam', 'DELETE', M('pc'))).status, 200);
  assert.equal((await other!).status, 200);
  assert.deepEqual(machinesOf('wingman').pc, { cap: 2, reserve: 0 });
  assert.equal(lastTo('pc')?.type, 'project_assign');
  assert.equal(calls.at(-1)?.action, 'issue');
  hold = undefined;
  assert.equal((await ask('sam', 'DELETE', M('pc'))).status, 200);

  // The project is archived while the cell answers: nothing is assigned, for the admin either.
  for (const who of ['sam', 'ada']) {
    hold = async (a) => a === 'issue' && archive(true);
    const gone = await ask(who, 'PUT', M('pc'), { cap: 1, reserve: 0 });
    hold = undefined;
    assert.equal(gone.status, 400, gone.text);
    assert.match(gone.json.error, /is archived; the credential is revoked again/);
    assert.equal(machinesOf('wingman').pc, undefined);
    assert.equal(lastTo('pc')?.type, 'project_unassign');
    assert.equal((await archive(false)).status, 200);
  }

  // The cell refuses: it made no credential, so the share it had keeps its own and gets no new one.
  assert.equal((await ask('ada', 'PUT', M('mac'), { cap: 1, reserve: 0 })).status, 200);
  refuse = true;
  assert.equal((await ask('ada', 'PUT', M('mac'), { cap: 2, reserve: 0 })).status, 502);
  refuse = false;
  assert.deepEqual(machinesOf('wingman').mac, { cap: 1, reserve: 0 });

  // The cell's answer is lost: the share it had is marked for a new credential, and the next good change clears the mark.
  hold = async (a) => {
    if (a === 'issue') throw new Error('lost');
  };
  assert.equal((await ask('sam', 'PUT', M('mac'), { cap: 2, reserve: 0 })).status, 502);
  hold = undefined;
  assert.deepEqual(machinesOf('wingman').mac, { cap: 1, reserve: 0, renew: true });

  // The computer drops off while the cell answers: the share it had stays, and its next hello brings it a new credential.
  assert.equal((await ask('ada', 'PUT', M('mac'), { cap: 1, reserve: 0 })).status, 200);
  hold = async (a) => a === 'issue' && fs.writeFileSync(offline, 'mac');
  assert.match((await ask('sam', 'PUT', M('mac'), { cap: 2, reserve: 0 })).json.error, /mac is offline; the credential is revoked again/);
  hold = undefined;
  assert.deepEqual(machinesOf('wingman').mac, { cap: 1, reserve: 0, renew: true });
  fs.rmSync(offline);
  const issued = calls.length;
  fs.writeFileSync(hello, 'mac');
  await until('new credential', () => !(machinesOf('wingman').mac as { renew?: boolean }).renew);
  assert.deepEqual(machinesOf('wingman').mac, { cap: 1, reserve: 0 });
  assert.deepEqual(calls.slice(issued), [{ action: 'issue', machine: 'mac' }]);
  await until('assign', () => lastTo('mac')?.type === 'project_assign' && lastTo('mac')?.cap === 1);

  // A queued full assignment let go while its credential is made stays let go.
  const disk = onDisk();
  disk.projects.find((p) => p.id === 'final-factory')!.machines = { pc: { ...full, pendingAssign: true } };
  fs.writeFileSync(file, JSON.stringify(disk));
  // The hub looks at a file another process wrote about once a second (fileStamps.ts): the computer says hello once the hub has
  // read this edit. A hello before that finds nothing queued, and is used up (w11658).
  const queuedShare = async () => ((await ask('ada', 'GET', '/api/admin/projects/final-factory/machines')).json.machines as { id: string; share?: { pendingAssign?: boolean } }[]).find((m) => m.id === 'pc')?.share?.pendingAssign;
  await until('queued share', async () => (await queuedShare()) === true);
  other = undefined;
  hold = async (a) => {
    if (a !== 'issue' || other) return;
    other = ask('ada', 'DELETE', M('pc', 'final-factory'));
    await settle();
  };
  fs.writeFileSync(hello, 'pc');
  await until('disconnect', () => !!other);
  assert.equal((await other!).status, 200);
  hold = undefined;
  assert.equal(lastTo('pc')?.type, 'project_unassign');
  await sayGone('pc final-factory');
  await until('let go', () => !machinesOf('final-factory').pc);
  assert.equal(calls.at(-1)?.action, 'revoke');

  // A project whose cell is not on the hub: the admin connects its computers; its owner may then change that share.
  assert.match((await ask('kim', 'PUT', M('pc', 'faraway'), { cap: 1, reserve: 0 })).json.error, /only the admin connects computers to it/);
  const far = (await ask('kim', 'GET', '/api/admin/projects/faraway/machines')).json.machines as { id: string; refusal?: string }[];
  assert.match(far.find((m) => m.id === 'pc')!.refusal!, /only the admin connects/);
  assert.equal((await ask('ada', 'PUT', M('pc', 'faraway'), { cap: 1, reserve: 0 })).status, 200);
  assert.equal((await ask('kim', 'PUT', M('pc', 'faraway'), { cap: 2, reserve: 0 })).status, 200);
  assert.equal((await ask('kim', 'DELETE', M('pc', 'faraway'))).status, 200);

  assert.match(log, /w11546: ada changed owners connecting computers/);
  assert.match(log, /sam \(an owner of the project, not the admin; w11546\) assigned machine pc to the project "wingman"/);
  assert.match(log, /sam \(an owner of the project, not the admin; w11546\) unassigned machine pc/);
  assert.match(log, /w11546: refused sam .*shared/);
});
