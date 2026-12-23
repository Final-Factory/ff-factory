import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CellUpdater, checkCellUpdateBody, findMatchingInstance, parseTaskUpdaterArgs } from './cellUpdate.ts';
import { CellIdentity, cellInternal } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { tmpDir } from './testTmp.ts';
import type { InstanceList } from '../scripts/instance/update-all.ts';

test('w10801: checkCellUpdateBody validates sha and immediate flags', () => {
  assert.deepEqual(checkCellUpdateBody(undefined), { immediate: true });
  assert.deepEqual(checkCellUpdateBody({}), { immediate: true });
  assert.deepEqual(checkCellUpdateBody({ sha: 'ABCDEF123', immediate: false }), { sha: 'abcdef123', immediate: false });
  assert.match(String(checkCellUpdateBody('bad')), /JSON object/);
  assert.match(String(checkCellUpdateBody({ sha: 'not-a-sha' })), /hex commit hash/);
  assert.match(String(checkCellUpdateBody({ immediate: 'yes' })), /boolean/);
});

test('w10801: parseTaskUpdaterArgs extracts node, update-all.ts, and --list from scheduled task args', () => {
  const args = '--headless "F:\\ffw\\tools\\node\\node.exe" "F:\\ffw\\instances\\app\\scripts\\instance\\update-all.ts" --list "F:\\ffw\\instances\\instances.json"';
  const parsed = parseTaskUpdaterArgs(args);
  assert.equal(parsed.node, 'F:\\ffw\\tools\\node\\node.exe');
  assert.equal(parsed.script, 'F:\\ffw\\instances\\app\\scripts\\instance\\update-all.ts');
  assert.equal(parsed.listFile, 'F:\\ffw\\instances\\instances.json');
});

test('w10801: findMatchingInstance matches by appDir, port, or project name', (t) => {
  const dir = tmpDir('w10801-match-', t);
  const lensDir = path.join(dir, 'lens-factory');
  const wingDir = path.join(dir, 'wingman-factory');
  fs.mkdirSync(path.join(lensDir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(wingDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(lensDir, 'config.json'), JSON.stringify({ port: 8788 }));
  fs.writeFileSync(path.join(wingDir, 'config.json'), JSON.stringify({ port: 8789 }));
  const list: InstanceList = {
    version: 1,
    leader: { url: 'https://lead.test' },
    instances: [
      { name: 'lens-scout', dir: lensDir, portalTask: 'fflens-portal' },
      { name: 'wingman', dir: wingDir, portalTask: 'ffwingman-portal' },
    ],
  };
  assert.equal(findMatchingInstance(list, { project: 'other', appDir: path.join(lensDir, 'app') }), 'lens-scout');
  assert.equal(findMatchingInstance(list, { project: 'other', appDir: path.join(dir, 'unknown'), port: 8789 }), 'wingman');
  assert.equal(findMatchingInstance(list, { project: 'lens-scout', appDir: path.join(dir, 'unknown') }), 'lens-scout');
  assert.equal(findMatchingInstance(list, { project: 'nope', appDir: path.join(dir, 'unknown') }), undefined);
});

test('w10801: CellUpdater spawns detached update-all --only <cell> --immediate and respects cooldown', () => {
  const spawned: Array<{ node: string; args: string[]; cwd: string }> = [];
  const logs: string[] = [];
  let clock = 100_000;
  const updater = new CellUpdater({
    project: 'lens-scout',
    appDir: '/ffw/lens-factory/app',
    log: (l) => logs.push(l),
    now: () => clock,
    cooldownMs: 15_000,
    discover: () => ({
      node: '/ffw/node',
      script: '/ffw/instances/app/scripts/instance/update-all.ts',
      listFile: '/ffw/instances/instances.json',
      instance: 'lens-scout',
    }),
    spawnDetached: (node, args, cwd) => {
      spawned.push({ node, args, cwd });
      return { pid: 4242 };
    },
  });

  const r1 = updater.trigger({ sha: 'abcdef1234567', immediate: true });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.triggered, true);
  assert.equal(r1.body.instance, 'lens-scout');
  assert.equal(r1.body.pid, 4242);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, [
    '/ffw/instances/app/scripts/instance/update-all.ts',
    '--list',
    '/ffw/instances/instances.json',
    '--only',
    'lens-scout',
    '--immediate',
  ]);

  // Within cooldown: no duplicate spawn.
  clock += 5_000;
  const r2 = updater.trigger({ sha: 'abcdef1234567' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.triggered, false);
  assert.equal(r2.body.alreadyRunning, true);
  assert.equal(spawned.length, 1);

  // After cooldown: spawns again.
  clock += 20_000;
  const r3 = updater.trigger({ immediate: false });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.triggered, true);
  assert.equal(spawned.length, 2);
  assert.ok(!spawned[1].args.includes('--immediate'));
});

test('w10801: hub CellProxy.triggerAllCellUpdates signs POST /internal/cell-update and cellInternal dispatches it', async (t) => {
  const dir = tmpDir('w10801-e2e-', t);
  const secretsDir = path.join(dir, 'secrets');
  const cellsDir = path.join(secretsDir, 'cells');
  fs.mkdirSync(cellsDir, { recursive: true });
  const secret = '0'.repeat(64);
  const secretFile = path.join(cellsDir, 'lens-scout');
  fs.writeFileSync(secretFile, secret + '\n', { mode: 0o600 });

  const received: unknown[] = [];
  const identity = new CellIdentity({ project: 'lens-scout', secretFile, hubPeer: 'loopback' }, () => false);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const v = identity.verify(req, url.pathname);
    if (!v.ok) {
      res.writeHead(v.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: v.why }));
      return;
    }
    await cellInternal(
      {
        project: 'lens-scout',
        writePeople: () => ({ removed: [], changed: false }),
        closeUser: () => undefined,
        applySettings: () => undefined,
        readJson: async (r) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(c as Buffer);
          return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        },
        send: (r, status, body) => {
          r.writeHead(status, { 'content-type': 'application/json' });
          r.end(JSON.stringify(body));
        },
        cellUpdate: (body) => {
          received.push(body);
          return { status: 200, body: { ok: true, triggered: true, instance: 'lens-scout', pid: 9999 } };
        },
      },
      req,
      res,
      url.pathname,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const cell = { id: 'lens-scout', protocol: 'http:' as const, host: '127.0.0.1', port };
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined, account: () => undefined, user: () => undefined, bearer: () => ({ ok: false, status: 401 }), sessionKey: () => undefined } as never,
    projects: {
      cellOf: (id: string) => (id === 'lens-scout' ? cell : undefined),
      cells: () => [cell],
      list: () => [],
    } as never,
    secretsDir,
    machineLinkMode: () => 'enforce',
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
  });

  const results = await proxy.triggerAllCellUpdates({ sha: 'deadbeef1234567', immediate: true });
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'lens-scout');
  assert.equal(results[0].ok, true);
  assert.equal(results[0].status, 200);
  assert.deepEqual(received, [{ sha: 'deadbeef1234567', immediate: true }]);
});
