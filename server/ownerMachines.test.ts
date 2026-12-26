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
import type { ProjectRecord } from './projects.ts';
import { Store } from './store.ts';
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
  assert.match(takingProblem(held, 'pc', { cap: 1, reserve: 0, profile: 'full' })!, /held whole/);
  assert.equal(takingProblem(held, 'pc', { cap: 1, reserve: 0, profile: 'light' }), undefined);
});

test('w11546: an owner gets the kind of assignment their project needs, and never changes one', () => {
  assert.equal(profileProblem('wingman', 'light'), undefined);
  assert.match(profileProblem('wingman', 'full')!, /only the admin/);
  assert.equal(profileProblem('final-factory', 'full'), undefined);
  assert.match(profileProblem('final-factory', 'light')!, /full/);
  assert.match(profileProblem('wingman', 'light', { cap: 1, reserve: 0, profile: 'full' })!, /full/);
});

test('w11546: no set_app_config key reaches the setting, and portal_action runs its route only on the person\'s own turn', () => {
  assert.deepEqual(SETTABLE_KEYS.filter((k) => /ownerMachine|owner-machine/i.test(k)), []);
  const hit = matchAction('PUT', '/api/admin/owner-machines');
  assert.equal((hit as { rule?: { cls: string } }).rule?.cls, 'own-turn');
});

test('w11546: a real hub: the admin, an owner, another project\'s owner and a member, with the setting off, own and all', { timeout: 120_000 }, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11546-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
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
  // A fake cell for both projects: it issues and revokes credentials. `hold` runs before an answer to an issue.
  const calls: { action: string; machine: string }[] = [];
  let hold: (() => Promise<void>) | undefined;
  const cell = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/internal/machine-credential') return void res.writeHead(404).end('{}');
      const b = JSON.parse(body) as { action: string; machine: string };
      calls.push({ action: b.action, machine: b.machine });
      if (b.action === 'issue') await hold?.();
      res.writeHead(200).end(JSON.stringify(b.action === 'issue' ? { token: `tok-${calls.length}` } : {}));
    });
  });
  await new Promise<void>((r) => cell.listen(0, '127.0.0.1', r));
  t.after(() => void cell.close());
  const cellPort = (cell.address() as AddressInfo).port;
  const file = path.join(data, 'projects.json');
  const record = (id: string, name: string) => ({ id, name, cell: { port: cellPort } });
  fs.writeFileSync(file, JSON.stringify({ projects: [record('final-factory', 'Final Factory'), { ...record('wingman', 'Wingman'), machines: { shared: { cap: 2, reserve: 1 } } }, { ...record('secretproj', 'Hidden Name'), machines: { shared: { cap: 4, reserve: 3 } } }] }));
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('ada', PW, { role: 'owner' });
  await auth.setUser('sam', PW, { displayName: 'Sam' }, { projects: { wingman: 'owner' } });
  await auth.setUser('kim', PW, { displayName: 'Kim' }, { projects: { secretproj: 'owner', wingman: 'member' } });
  await auth.setUser('max', PW, { displayName: 'Max' }, { projects: { wingman: 'member' } });
  await auth.setUser('pat', PW, { displayName: 'Pat' }, { portal: true, projects: { 'final-factory': 'owner' } });
  auth.setGrants('ada', { admin: true });
  const store = new Store(data);
  for (const id of ['pc', 'mac', 'shared', 'away']) store.putMachine({ id, host: `${id}.tail`, purpose: 'private purpose', status: 'ready', online: false, agentLimit: 6, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '' } as unknown as Machine);
  store.flush();
  // A dry run links no daemon, so a preload stands in for the links: every computer but `away` is online with child daemons,
  // and what the hub sends one is a line of its output.
  // While `fullSafe` exists, their daemons also say a full assignment is safe there (w11545).
  const fullSafe = path.join(base, 'full-safe');
  const preload = path.join(base, 'links.mjs');
  fs.writeFileSync(
    preload,
    `import { existsSync } from 'node:fs';
import { MachineManager as M } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'machines.ts')).href)};
M.prototype.isOnline = function (id) { if (id === 'away') return false; const safe = existsSync(process.env.TEST_FULL_SAFE); this.hellos.set(id, { protocol: 9, childDaemons: true, ...(safe ? { fullProfileChild: true, fullProfileShared: true } : {}) }); return this.store.machines.has(id); };
M.prototype.post = function (id, msg) { console.log('TEST-POST ' + JSON.stringify({ machine: id, msg })); };
`,
  );

  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', TEST_FULL_SAFE: fullSafe, FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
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
  for (const who of ['sam', 'kim', 'max', 'pat']) {
    for (const [method, body] of [['PUT', { cap: 1, reserve: 0 }], ['DELETE', undefined]] as const) {
      const r = await ask(who, method, M(method === 'PUT' ? 'pc' : 'shared'), body);
      assert.equal(r.status, 403, `${who} ${method} while off`);
      assert.equal(r.json.error, NOT_ADMIN);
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
  hold = async () => void (await ask('ada', 'PUT', SETTING, { mode: 'off' }));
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
  fs.rmSync(fullSafe);
  const stuck = await ask('pat', 'DELETE', M('pc', 'final-factory'));
  assert.equal(stuck.status, 409, stuck.text);
  assert.match(stuck.json.error, /cannot be disconnected safely now/);
  assert.deepEqual(machinesOf('final-factory').pc, full);
  fs.writeFileSync(fullSafe, '');
  assert.equal((await ask('pat', 'DELETE', M('pc', 'final-factory'))).status, 200);
  assert.deepEqual(machinesOf('final-factory'), {});
  // The admin is not held to the owners' limits.
  assert.equal((await ask('ada', 'PUT', M('shared'), { cap: 6, reserve: 6 })).status, 200);

  assert.match(log, /w11546: ada changed owners connecting computers/);
  assert.match(log, /sam \(an owner of the project, not the admin; w11546\) assigned machine pc to the project "wingman"/);
  assert.match(log, /sam \(an owner of the project, not the admin; w11546\) unassigned machine pc/);
  assert.match(log, /w11546: refused sam .*shared/);
});
