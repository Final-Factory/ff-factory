import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Daemon } from '../machine/daemon.ts';
import { deps, FakeAgent, PROBES, repos, until } from './machineSandboxesTestKit.ts';

test('w9596: renameSandbox renames a game sandbox in place (worktree + Library intact), refuses while live/editor up, and rebinds stopped & released workers', async (t) => {
  const r = repos();
  const cfg = { dataDir: path.join(r.root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/master' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.hooks = {
    specFor: (info) => {
      const sb = info.machineSandbox ? mm.requireSandbox('pc', info.machineSandbox) : undefined;
      const cwd = sb?.path ?? path.join(r.root, 'app', 'agents', 'x');
      return { cwd, ...(sb ? { sandbox: sb.id } : {}), settingSources: [], append: '', strictMcp: true, guard: { id: sb?.id ?? 'x', ownPath: cwd, protectedPaths: [], gameRepos: [] } };
    },
    handlersFor: () => ({}),
  };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 4, maxAgentsPerSandbox: 2, maxUnity: 1 });
  const { d: poolDeps, running } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 2, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    await until('the daemon gone', () => !mm.isOnline('pc'), 5000).catch(() => undefined);
    store.flush();
    await store.saved();
    r.cleanup();
  });
  daemon.start();

  await until('daemon online', () => mm.isOnline('pc') && !!store.machines.get('pc')?.info);
  await mm.createSandbox('pc', { name: 'slot5', branch: 'fix/w9596-test', base: 'master', seedLibrary: true });
  await until('slot5 ready', () => mm.requireSandbox('pc', 'slot5').status === 'ready');
  const oldPath = mm.requireSandbox('pc', 'slot5').path;
  // Record inode of Library/asset.bin to prove same-volume rename (zero copy).
  const libFile = path.join(oldPath, 'Library', 'asset.bin');
  fs.mkdirSync(path.dirname(libFile), { recursive: true });
  fs.writeFileSync(libFile, 'warm-library-data');
  const beforeIno = fs.statSync(libFile).ino;

  // Create two workers tied to slot5: one live (w1), one stopped & placeReleased (w2).
  const w1 = mm.createSession('pc', { kind: 'worker', title: 'w1', permissionMode: 'default', sandbox: 'slot5' });
  sessions.send(w1.info.id, 'hello');
  await until('w1 live', () => w1.live);
  await until('w1 idle', () => w1.info.status === 'idle');

  const w2 = mm.createSession('pc', { kind: 'worker', title: 'w2', permissionMode: 'default', sandbox: 'slot5' });
  w2.info.placeReleased = { at: new Date().toISOString(), sandbox: 'slot5', branch: 'fix/w9596-test', why: 'parked on CI' };
  store.putSession(w2.info);

  // Refused while w1 is live.
  await assert.rejects(mm.renameSandbox('pc', 'slot5', 'slot2'), /live or mid-turn in pc\/slot5/);

  // Stop w1, start Unity -> refused while editor is running.
  w1.stop();
  await until('w1 stopped', () => !w1.live);
  await mm.unity('pc', 'start', false, 'slot5');
  await until('unity running', () => mm.requireSandbox('pc', 'slot5').unity.state !== 'stopped');
  assert.deepEqual([...running], [oldPath]);
  await assert.rejects(mm.renameSandbox('pc', 'slot5', 'slot2'), /Unity editor is/);
  await mm.unity('pc', 'stop', false, 'slot5');
  await until('unity stopped', () => mm.requireSandbox('pc', 'slot5').unity.state === 'stopped');

  // Rename slot5 -> slot2!
  const msg = await mm.renameSandbox('pc', 'slot5', 'slot2');
  assert.match(msg, /Renamed sandbox slot5 -> slot2/);
  assert.match(msg, /same-volume move/);
  assert.match(msg, /Rebound 2 session\(s\) to pc\/slot2/);

  // Portal state: slot5 gone, slot2 present with both sessionIds & branch intact.
  const sbs = store.machines.get('pc')!.sandboxes ?? [];
  assert.deepEqual(sbs.map((s) => s.id), ['slot2']);
  const sb2 = mm.requireSandbox('pc', 'slot2');
  assert.equal(sb2.branch, 'fix/w9596-test');
  assert.equal(sb2.path, path.join(r.sbRoot, 'slot2'));
  assert.ok(sb2.sessionIds.includes(w1.info.id));
  assert.ok(sb2.sessionIds.includes(w2.info.id));

  // Sessions rebound cleanly.
  assert.equal(store.sessions.get(w1.info.id)!.machineSandbox, 'slot2');
  assert.equal(store.sessions.get(w2.info.id)!.machineSandbox, 'slot2');
  assert.equal(store.sessions.get(w2.info.id)!.placeReleased?.sandbox, 'slot2');

  // Disk & git worktree: oldPath gone, newPath exists with SAME inode (zero copy), git branch intact.
  assert.equal(fs.existsSync(oldPath), false);
  assert.equal(fs.existsSync(sb2.path), true);
  assert.equal(fs.statSync(path.join(sb2.path, 'Library', 'asset.bin')).ino, beforeIno, 'Library moved in place with identical inode (zero copy)');
  assert.equal(r.git(sb2.path, 'branch', '--show-current'), 'fix/w9596-test');

  // Daemon sandboxes.json updated.
  const saved = JSON.parse(fs.readFileSync(path.join(r.root, 'app', 'sandboxes.json'), 'utf8')) as { id: string; path: string }[];
  assert.deepEqual(saved.map((x) => x.id), ['slot2']);
  assert.equal(saved[0].path, sb2.path);

  // Worker w1 can resume in slot2 cleanly.
  sessions.send(w1.info.id, 'resume after rename');
  await until('w1 resumed live in slot2', () => w1.live);
  w1.stop();
  await until('w1 stopped again', () => !w1.live);
});

test('w9596: renameSandbox renames a slot repo in place, keeping alternates, branch, unpushed commits and Library inode intact', async (t) => {
  const r = repos();
  const cfg = { dataDir: path.join(r.root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/master' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.hooks = { specFor: () => ({ cwd: path.join(r.root, 'app', 'agents', 'x'), settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: r.main, protectedPaths: [], gameRepos: [] } }), handlersFor: () => ({}) };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 4, maxAgentsPerSandbox: 2, maxUnity: 1, slotRepos: 'new' });
  const { d: poolDeps } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 2, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    await until('the daemon gone', () => !mm.isOnline('pc'), 5000).catch(() => undefined);
    store.flush();
    await store.saved();
    r.cleanup();
  });
  daemon.start();

  await until('daemon online', () => mm.isOnline('pc') && !!store.machines.get('pc')?.info);
  await mm.createSandbox('pc', { name: 'slot5', branch: 'fix/slot-repo-rename', base: 'master', seedLibrary: true });
  await until('slot5 ready', () => mm.requireSandbox('pc', 'slot5').status === 'ready');
  const oldPath = mm.requireSandbox('pc', 'slot5').path;
  assert.equal(fs.statSync(path.join(oldPath, '.git')).isDirectory(), true, 'created as a slot repo');

  // Make an unpushed commit and a Library file to verify both survive in place.
  fs.writeFileSync(path.join(oldPath, 'unpushed.txt'), 'keep-me\n');
  r.git(oldPath, 'add', 'unpushed.txt');
  r.git(oldPath, 'commit', '-m', 'unpushed commit');
  const headBefore = r.git(oldPath, 'rev-parse', 'HEAD');
  const libFile = path.join(oldPath, 'Library', 'asset.bin');
  fs.mkdirSync(path.dirname(libFile), { recursive: true });
  fs.writeFileSync(libFile, 'warm-slot-repo-lib');
  const inoBefore = fs.statSync(libFile).ino;

  const msg = await mm.renameSandbox('pc', 'slot5', 'slot2');
  assert.match(msg, /Renamed sandbox slot5 -> slot2/);
  assert.match(msg, /slot-repo, same-volume move/);

  const sb2 = mm.requireSandbox('pc', 'slot2');
  assert.equal(fs.existsSync(oldPath), false);
  assert.equal(fs.statSync(path.join(sb2.path, 'Library', 'asset.bin')).ino, inoBefore);
  assert.equal(r.git(sb2.path, 'branch', '--show-current'), 'fix/slot-repo-rename');
  assert.equal(r.git(sb2.path, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(fs.readFileSync(path.join(sb2.path, 'unpushed.txt'), 'utf8'), 'keep-me\n');
});
