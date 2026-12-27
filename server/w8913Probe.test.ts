// w8913: `fffctl user probe` (server/loginProbe.ts, server/userCli.ts probe): a throwaway member login signs in at a
// running portal, checks its tabs and each project's gate, and is deleted after. A hub on a loopback port with one remote
// project, device approval for members on, and the command run as the ops worker runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { CellIdentity } from './cellIdentity.ts';
import { Auth } from './auth.ts';
import { describeProbe, parseProbeOpens, parseProbeProjects, probeName } from './loginProbe.ts';
import { deleteLogin, serveLoginDeletes } from './loginDelete.ts';
import type { AppSettings } from '../shared/types.ts';

const PW = 'probe-test-password-1';

test('probe: --projects and the login name', () => {
  const known = [{ id: 'final-factory' }, { id: 'wingman' }, { id: 'old', archived: true }];
  assert.deepEqual(parseProbeProjects('none', known), []);
  assert.deepEqual(parseProbeProjects('final-factory,wingman', known), ['final-factory', 'wingman']);
  assert.match(String(parseProbeProjects(undefined, known)), /--projects/);
  assert.match(String(parseProbeProjects('legal', known)), /no project "legal"/);
  assert.match(String(parseProbeProjects('wingman,wingman', known)), /twice/);
  assert.match(String(parseProbeProjects('Wing Man', known)), /not a project id/);
  let n = 0;
  assert.equal(probeName((x) => x === 'probe-00000000', () => String(n++).padStart(8, '0')), 'probe-00000001');
  const lines = describeProbe('probe-1', [], [{ what: 'a', want: '1', got: '2', ok: false }]);
  assert.match(lines[0], /no project/);
  assert.match(lines.at(-1)!, /1 of 1 checks FAILED/);
});

test('probe: --open takes a chat picture, an attachment and a review path, and nothing else (w11564)', () => {
  assert.deepEqual(parseProbeOpens('uploads/303d4711/ab-1,att_oddd7gnrdon2,/srv/fff/review/w1-x/a.png'), ['uploads/303d4711/ab-1', 'att_oddd7gnrdon2', '/srv/fff/review/w1-x/a.png']);
  for (const bad of ['', '/api/me', 'uploads/../x', '/srv/fff/review/../secrets/x', '/srv/fff/review/.uploads/x.png', '/srv/fff/data/a.png', 'att_x', 'https://x.example/a.png']) assert.match(String(parseProbeOpens(bad)), /--open: not/, bad);
  assert.match(String(parseProbeOpens(Array.from({ length: 11 }, (_, i) => `uploads/s/${i}`).join())), /at most 10/);
});

test('probe: against a running hub, per role, and the login is gone after', { timeout: 240_000 }, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-probe-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // The remote project's cell "gizmo": a stub that checks the hub's signature and its people as a cell does, and refuses
  // each login's first ask (401) as a cell whose people list is behind does. The hub turns that into "getting ready" and
  // sends the people again, and the probe's tab opens signed in (w8913: one sign-in for every tab). "dud" has no secret
  // at the hub, so a granted login gets 502 there; a login without the grant never gets that far (404).
  const secretFile = path.join(base, 'secrets', 'cells', 'gizmo');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, `${randomBytes(32).toString('hex')}
`);
  const people = new Set<string>();
  const asked = new Set<string>();
  let refusals = 0;
  const stubId = new CellIdentity({ project: 'gizmo', hubPeer: 'loopback', secretFile }, (u) => people.has(u));
  const stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname;
      const v = stubId.verify(req, pathname);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (pathname === '/internal/people' && v.ok) {
        people.clear();
        for (const x of (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { people: { userId: string }[] }).people) people.add(x.userId);
        return json(200, { ok: true });
      }
      if (pathname === '/api/me') {
        const user = v.ok ? v.user : undefined;
        if (!user || !asked.has(user)) {
          if (user) asked.add(user);
          refusals++;
          return json(401, { error: 'login required' });
        }
        return json(200, { username: user, role: 'member' });
      }
      json(v.ok ? 200 : v.status, v.ok ? {} : { error: v.why });
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => {
    stub.closeAllConnections();
    stub.close();
  });
  const stubPort = (stub.address() as { port: number }).port;
  // "dud" is a cell that is not answering: a loopback port nothing listens on refuses at once. A tailnet address no runner
  // reaches waited out the TCP connect timeout twice (130 s of this file's 139 s; CI's limit is 150 s, w7031).
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const dudPort = (closed.address() as { port: number }).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { recursive: true });
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  auth.setGrants('ben', { admin: true });
  fs.writeFileSync(
    path.join(data, 'projects.json'),
    JSON.stringify({
      projects: [
        { id: 'gizmo', name: 'Gizmo', cell: { url: `http://127.0.0.1:${stubPort}`, machine: 'beast' }, createdBy: 'ben', createdAt: '2026-12-09T00:00:00Z' },
        { id: 'dud', name: 'Dud', cell: { url: `http://127.0.0.1:${dudPort}`, machine: 'beast' }, createdBy: 'ben', createdAt: '2026-12-09T00:00:00Z' },
      ],
    }),
  );
  // w11564: this portal's own review folder, which its chats call /srv/fff/review.
  const reviewRoot = path.join(base, 'own-review');
  const still = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  fs.mkdirSync(path.join(reviewRoot, 'w1-x'), { recursive: true });
  fs.writeFileSync(path.join(reviewRoot, 'w1-x', 'a.png'), still);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const config = path.join(base, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      deviceApproval: 'members',
      // w8939: an owner probe meets owner device approval at its strictest, and is never held.
      ownerDeviceApproval: 'enforce',
      dataDir: data,
      review: { root: reviewRoot },
      sandboxRoot: path.join(base, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      orchestrator: { notifyOnWorkerEvents: false },
    }),
  );
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: config, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FFSB_SECRETS_DIR: path.join(base, 'secrets') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const end = Date.now() + 90_000;
  while (!/on http:\/\/127\.0\.0\.1:\d+ /.test(log)) {
    if (child.exitCode !== null) assert.fail(`the portal exited (${child.exitCode}):\n${log}`);
    if (Date.now() > end) assert.fail(`no start within 90 s:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const port = Number(/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]);
  // A dry-run portal does not take login deletes (index.ts); this answers them as the portal does, on the same files.
  const deletes = setInterval(() => {
    serveLoginDeletes(data, (r) =>
      deleteLogin(
        {
          auth: new Auth(data, { trustProxy: false }),
          settings: () => ({}) as AppSettings,
          putSettings: () => {},
          personalOf: () => undefined,
          removeSession: () => {},
          pushEndpoints: () => [],
          unsubscribe: () => {},
          memoryRoot: path.join(base, 'memory'),
          memoryDir: (u) => path.join(base, 'memory', u),
        },
        r,
      ),
    );
  }, 200);
  t.after(() => clearInterval(deletes));
  const runEnv: NodeJS.ProcessEnv = {};
  const run = async (...args: string[]) => {
    const p = spawn(process.execPath, [path.join(import.meta.dirname, 'userCli.ts'), ...args], { cwd: path.join(import.meta.dirname, '..'), env: { ...env, ...runEnv, FFF_PROBE_BASE: `http://127.0.0.1:${port}`, FFF_PROBE_READY_SEC: '20' } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((r) => p.once('exit', r));
    return { code, out };
  };

  // w11564: an old review link opens from this portal's own folder, over the page's own route; one that is not there fails.
  const shown = await run('probe', '--projects', 'final-factory', '--open', '/srv/fff/review/w1-x/a.png', '--by', 'ben');
  assert.equal(shown.code, 0, shown.out);
  assert.match(shown.out, new RegExp(`opens /srv/fff/review/w1-x/a\\.png.*200 image/png, ${still.length} bytes, sha256 ${createHash('sha256').update(still).digest('hex')}`));
  const missing = await run('probe', '--projects', 'final-factory', '--open', '/srv/fff/review/w1-x/gone.png', '--by', 'ben');
  assert.notEqual(missing.code, 0, missing.out);
  assert.match(missing.out, /FAIL.*opens \/srv\/fff\/review\/w1-x\/gone\.png/);
  const two = await run('probe', '--projects', 'final-factory,gizmo', '--open', 'att_oddd7gnrdon2', '--by', 'ben');
  assert.match(two.out, /--open goes with --projects naming the one project/);

  for (const [projects, tabs] of [
    ['final-factory', 'want final-factory, got final-factory'],
    ['gizmo', 'want gizmo, got gizmo'],
    ['none', 'want none, got none'],
  ] as const) {
    const r = await run('probe', '--projects', projects, '--by', 'ben');
    assert.equal(r.code, 0, `${projects}:\n${r.out}\n${log.slice(-2000)}`);
    assert.match(r.out, /PASS {2}its browser \(device approval for members is on\)/);
    assert.match(r.out, new RegExp(`PASS {2}its tabs: ${tabs}`));
    assert.match(r.out, /all \d+ checks passed/);
    assert.match(r.out, /probe-[0-9a-f]{8} is deleted/);
    assert.doesNotMatch(r.out, /FAIL/);
  }
  assert.match((await run('probe', '--projects', 'final-factory', '--by', 'ben')).out, /final-factory's pages \(\/api\/intake\): want 200, got 200/);
  const gizmo = (await run('probe', '--projects', 'final-factory', '--by', 'ben')).out;
  assert.match(gizmo, /PASS {2}gizmo's pages \(\/p\/gizmo\/api\/me\): want 404, got 404/);
  assert.doesNotMatch(gizmo, /gizmo's tab opens signed in/, 'a tab it does not hold is not opened');
  // One sign-in for every tab: the granted tab opened as the probe login, at once (the hub sent the cell its people before
  // the first request, CellProxy.peopleFirst) or after the cell's refusal became "getting ready".
  const opened = (await run('probe', '--projects', 'gizmo', '--by', 'ben')).out;
  assert.match(opened, /PASS {2}gizmo's tab opens signed in, no second sign-in: want 200 as (probe-[0-9a-f]{8}), got 200 as \1( \(after "getting ready"\))?\n/);
  assert.ok(refusals >= 1, 'the stub refused a first ask');
  assert.match(log, /cell gizmo: refused a login the hub let in \(GET \/api\/me\): the page waits, no login form/);
  // A granted tab whose cell does not answer is not proven: it fails, it never counts as signed in.
  const dud = await run('probe', '--projects', 'dud', '--by', 'ben');
  assert.equal(dud.code, 1, dud.out);
  assert.match(dud.out, /PASS {2}dud's pages \(\/p\/dud\/api\/me\): want let in, got 502/);
  assert.match(dud.out, /FAIL {2}dud's tab opens signed in, no second sign-in: want 200 as probe-[0-9a-f]{8}, got 502 \(the cell is not answering: not proven\)/);
  // w8939: --owner owns the hub and is a member of the rest; its browser is approved before it signs in, so owner device
  // approval (enforce) does not hold it, and it is deleted like the member probes (its owner role needs no members-only).
  const owned = await run('probe', '--projects', 'final-factory,gizmo', '--owner', '--by', 'ben');
  assert.equal(owned.code, 0, `${owned.out}
${log.slice(-2000)}`);
  assert.match(owned.out, /^probe-[0-9a-f]{8}, the owner of final-factory and a member of gizmo:$/m);
  assert.match(owned.out, /PASS {2}sign in with its password: want 200 and a session, got 200 and a session/);
  assert.match(owned.out, /PASS {2}gizmo's tab opens signed in, no second sign-in/);
  assert.doesNotMatch(owned.out, /its browser \(device approval/, 'not held as a member device');
  assert.match(owned.out, /probe-[0-9a-f]{8} is deleted/);
  assert.doesNotMatch(log, /owner device .*probe-|probe-.*would-need-approval/i);
  // No probe login, session or device is left.
  assert.deepEqual(
    new Auth(data, { trustProxy: false })
      .accounts()
      .map((u) => u.userId)
      .filter((u) => u.startsWith('probe-')),
    [],
  );
  assert.doesNotMatch(fs.existsSync(path.join(data, 'devices.json')) ? fs.readFileSync(path.join(data, 'devices.json'), 'utf8') : '', /probe-/);
  // `fffctl user add` (Ben: "a new user for my friend kyle daling (kyled for username) with access to light tree only"):
  // a member of the projects named and nothing else, with a password nobody knows; the probe --like checks that shape.
  const added = await run('add', 'kyle-test', '--projects', 'gizmo', '--name', 'Kyle Test', '--by', 'ben');
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /^kyle-test \("Kyle Test"\) added, projects gizmo=member \(asked by ben\)$/m);
  assert.match(added.out, /one-time link for the admin to send on, made at Settings > Projects & People, kyle-test: .*fffctl user link kyle-test --by ben/);
  assert.deepEqual(new Auth(data, { trustProxy: false }).account('kyle-test'), { userId: 'kyle-test', displayName: 'Kyle Test', admin: false, projects: { gizmo: 'member' }, portal: false });
  for (const [args, why] of [
    [['add', 'Kyle-Test', '--projects', 'gizmo', '--by', 'ben'], /exists already/],
    [['add', 'kyle-2', '--projects', 'gizmo,legal', '--by', 'ben'], /no project "legal"/],
    [['add', 'kyle-2', '--projects', 'none', '--by', 'ben'], /at least one project/],
    [['add', 'kyle-2', '--projects', 'gizmo', '--by', 'nobody'], /--by nobody: no such login/],
    [['add', 'kyle-2', '--projects', 'gizmo', '--name', 'x"; y', '--by', 'ben'], /--name: letters/],
    [['probe', '--like', 'ben', '--by', 'ben'], /an admin's or an owner's login/],
    [['probe', '--like', 'kyle-test', '--projects', 'gizmo', '--by', 'ben'], /probe --like LOGIN --by LOGIN/],
    [['probe', '--projects', 'gizmo', '--owner', '--by', 'ben'], /--owner: --projects must name final-factory/],
    [['probe', '--like', 'kyle-test', '--owner', '--by', 'ben'], /--owner goes with --projects/],
    [['add', 'kyle-2', '--projects', 'gizmo', '--owner', '--by', 'ben'], /--owner is for probe only/],
  ] as const) {
    const r = await run(...args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}`);
    assert.match(r.out, why, args.join(' '));
  }
  assert.ok(!new Auth(data, { trustProxy: false }).account('kyle-2'), 'nothing made by a refused add');
  // `fffctl user link` (Ben: "give me the link yourself so i can send it to kyle, stop telling me to click in the UI for
  // this stuff"): a member login's one-time link, which sets its password once. It is not printed (w10947): it waits for the
  // admin on their People page.
  const noUrl = await run('link', 'kyle-test', '--by', 'ben');
  assert.equal(noUrl.code, 2, noUrl.out);
  assert.match(noUrl.out, /no publicUrl/);
  const linkConfig = path.join(base, 'config-link.json');
  fs.writeFileSync(linkConfig, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), publicUrl: `http://127.0.0.1:${port}/` }));
  runEnv.FFSB_CONFIG = linkConfig;
  for (const [args, why] of [
    [['link', 'ben', '--by', 'ben'], /an admin's or an owner's login/],
    [['link', 'kyle-test', '--by', 'kyle-test'], /not the portal's admin/],
    [['link', 'kyle-test', '--by', 'nobody'], /--by nobody: no such login/],
    [['link', 'nobody', '--by', 'ben'], /no login "nobody"/],
    [['link', 'kyle-test', '--hours', '200', '--by', 'ben'], /--hours: more than 0, at most 168/],
    [['link', 'kyle-test', '--projects', 'gizmo', '--by', 'ben'], /link ID \[--hours N\] --by LOGIN/],
  ] as const) {
    const r = await run(...args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}`);
    assert.match(r.out, why, args.join(' '));
  }
  const linkFile = path.join(data, 'password-link-kyle-test.txt');
  const kept = () => new RegExp(`^http://127\\.0\\.0\\.1:${port}/set-password#t=([A-Za-z0-9_-]{43})\n$`).exec(fs.readFileSync(linkFile, 'utf8'))?.[1];
  await run('link', 'kyle-test', '--by', 'ben');
  const earlier = kept();
  assert.ok(earlier);
  const linked = await run('link', 'kyle-test', '--hours', '2', '--by', 'ben');
  assert.equal(linked.code, 0, linked.out);
  assert.match(linked.out, /^ben made a set-password link for kyle-test \("Kyle Test"\), open once, until \S+Z; it replaces any earlier one$/m);
  const token = kept();
  assert.ok(token);
  assert.doesNotMatch(linked.out, /#t=/);
  assert.ok(!linked.out.includes(token), 'the token is never printed');
  assert.match(linked.out, /is not printed: ben opens Settings > Projects & People, kyle-test, "Show the waiting link"/);
  const setPw = (t: string) => fetch(`http://127.0.0.1:${port}/api/set-password`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: t, password: 'kyle-test-own-password-1' }) });
  assert.equal((await setPw(earlier)).status >= 400, true, 'a newer link replaces the earlier one');
  const used = await setPw(token);
  assert.equal(used.status, 200);
  assert.deepEqual(await used.json(), { username: 'kyle-test' });
  assert.equal((await setPw(token)).status >= 400, true, 'a link opens once');
  assert.ok(!fs.existsSync(linkFile), 'and its file goes with it');
  delete runEnv.FFSB_CONFIG;
  const like = await run('probe', '--like', 'kyle-test', '--by', 'ben');
  assert.equal(like.code, 0, like.out);
  assert.match(like.out, /^as kyle-test holds: gizmo$/m);
  assert.match(like.out, /PASS {2}its tabs: want gizmo, got gizmo/);
  assert.match(like.out, /PASS {2}gizmo's tab opens signed in, no second sign-in: want 200 as probe-[0-9a-f]{8}, got 200/);
  assert.match(like.out, /PASS {2}dud's pages \(\/p\/dud\/api\/me\): want 404, got 404/);
  assert.doesNotMatch(like.out, /FAIL/);
  // Refused before anything is made.
  const bad = await run('probe', '--projects', 'legal', '--by', 'ben');
  assert.equal(bad.code, 2);
  assert.match(bad.out, /no project "legal"/);
  fs.writeFileSync(path.join(data, 'restart.request'), '');
  assert.equal(await exited, 0, log.slice(-3000));
});
