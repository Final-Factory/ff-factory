/**
 * w11842: Daemon.onMessage persistence writes (cleanup_config and sibling handlers) run off the main event loop on the
 * small-file thread, preserving fenceGuard enforcement and error handling. On BEAST, cleanup_config's synchronous
 * mkdirSync/writeFileSync entered fenceGuard -> realpathSync and froze Wingman's daemon for 21.8 s during a disk stall.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: captures fs lookups before fenceGuard wraps them
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { startCheck } from '../server/startChecks.ts';
import { tmpDir } from '../server/testTmp.ts';
import { cellSecretFile } from './cellSecrets.ts';
import { runPlaces } from './childGit.ts';
import { ciMemoryFile } from './ciMemory.ts';
import { Daemon } from './daemon.ts';
import { ffuSlotCountFile } from './ffuSlots.ts';
import { ghAppPaths, sessionTokensDir } from './ghApp.ts';
import { outsideWatchFile } from './outsideWatch.ts';

function fencedRoot(t: TestContext) {
  const root = path.join(fs.realpathSync.native(tmpDir('w11842-', t)), 'root');
  for (const d of ['daemon', 'secrets', 'tools', 'sandboxes/a', 'tmp/run']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const places = runPlaces({ root, appDir: path.join(root, 'daemon'), work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')], platform: 'win32' });
  setGitLauncher(() => ({ ...places, refuse: 'no fence here' }) as never);
  const undo = guardFiles();
  t.after(async () => {
    setGitLauncher(undefined);
    undo();
    await stopLanesForTests();
  });
  return root;
}

const WRITE_SYNCS = ['writeFileSync', 'mkdirSync', 'rmSync', 'renameSync', 'openSync', 'unlinkSync', 'copyFileSync', 'utimesSync'] as const;

function watchSyncWrites(t: TestContext): string[] {
  const seen = syncLooks(t);
  const it = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of WRITE_SYNCS) {
    const was = it[name]!;
    it[name] = (...a) => (seen.push(`${name} ${String(a[0])}`), was(...a));
    t.after(() => void (it[name] = was));
  }
  return seen;
}

function makeDaemon(t: TestContext, root: string) {
  const appDir = path.join(root, 'daemon');
  const d = new Daemon({
    portalUrl: 'http://127.0.0.1:1',
    id: 'w11842-box',
    token: 't',
    repoPath: path.join(root, 'repo'),
    appDir,
    root,
    claude: 'definitely-not-a-claude-binary',
    maxEventsFile: null,
  });
  const sent: Record<string, unknown>[] = [];
  const x = d as unknown as {
    onMessage(m: unknown): void;
    send(m: unknown): void;
    out(m: unknown): void;
    cleanupSettings: { everyMinutes?: number };
    outsideWatch?: { cfg: { url: string } };
    personSettings?: { enabled: boolean; graceMinutes: number };
    children?: object;
  };
  x.send = x.out = (m) => void sent.push(m as Record<string, unknown>);
  t.after(async () => {
    d.shutdown();
    await d.written();
  });
  return { d, x, appDir, sent };
}

test('w11842: cleanup_config and sibling Daemon.onMessage handlers perform zero main-thread sync writes under fenceGuard', async (t) => {
  const root = fencedRoot(t);
  const { d, x, appDir, sent } = makeDaemon(t, root);
  // Pre-seed a session tokens dir for `remove` to delete off-loop.
  const tokDir = sessionTokensDir(ghAppPaths(appDir).sessions, 'aabbccdd')!;
  fs.mkdirSync(tokDir, { recursive: true });
  fs.writeFileSync(path.join(tokDir, 'tokens.json'), '{}');

  const seen = watchSyncWrites(t);

  // 1. cleanup_config: two rapid messages; last one must win in FIFO order on the notes thread.
  x.onMessage({ type: 'cleanup_config', config: { everyMinutes: 30, softFreeGB: 20 } });
  x.onMessage({ type: 'cleanup_config', config: { everyMinutes: 45, softFreeGB: 35 } });
  assert.equal(x.cleanupSettings.everyMinutes, 45, 'in-memory cleanupSettings updated immediately');

  // 2. outside_watch: set -> clear -> set; last one must win and carry 0o600 mode on POSIX.
  const watchCfg = () => x.outsideWatch?.cfg.url;
  x.onMessage({ type: 'outside_watch', config: { url: 'https://a.example', token: 't1', topic: 'top1' } });
  x.onMessage({ type: 'outside_watch', config: null });
  assert.equal(watchCfg(), undefined, 'cleared in memory immediately');
  x.onMessage({ type: 'outside_watch', config: { url: 'https://b.example', token: 't2', topic: 'top2' } });
  assert.equal(watchCfg(), 'https://b.example', 'set in memory immediately');

  // 3. agents_hold
  x.onMessage({ type: 'agents_hold', why: 'maintenance' });

  // 4. ffu_slot_count
  x.onMessage({ type: 'ffu_slot_count', count: 3 });

  // 5. ci_memory
  x.onMessage({ type: 'ci_memory', marks: '6/10' });

  // 6. bench_priorities (person-play.json)
  x.onMessage({ type: 'bench_priorities', sessions: {}, personPlay: { enabled: true, graceMinutes: 12 } });
  assert.equal(x.personSettings?.graceMinutes, 12);

  // 7. cell_secret
  const secret = 'a'.repeat(64);
  x.onMessage({ type: 'cell_secret', project: 'wingman', secret });

  // 8. remove (gh-app session tokens dir)
  x.onMessage({ type: 'remove', sessionId: 'aabbccdd' });

  // Filter out any non-write reads from remove's temp-path check; NO mutating sync call and NO realpathSync on any config/secret/token file may occur.
  const writeCalls = seen.filter((c) => WRITE_SYNCS.some((w) => c.startsWith(`${w} `)));
  assert.deepEqual(writeCalls, [], `unexpected main-thread sync writes: ${writeCalls.join('; ')}`);
  const configRealpaths = seen.filter((c) => c.includes('realpath') && (c.includes('cleanup.json') || c.includes('outside-watch.json') || c.includes('agents-hold.json') || c.includes('person-play.json') || c.includes('ffu-slot-count.json') || c.includes('ci-memory.json') || c.includes('hub-secret') || c.includes('aabbccdd')));
  assert.deepEqual(configRealpaths, [], `unexpected main-thread realpathSync: ${configRealpaths.join('; ')}`);

  await d.written();

  // Verify every file landed on disk with the final expected content.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'cleanup.json'), 'utf8')), { everyMinutes: 45, softFreeGB: 35 });
  assert.deepEqual(JSON.parse(fs.readFileSync(outsideWatchFile(appDir), 'utf8')), { url: 'https://b.example', token: 't2', topic: 'top2' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(outsideWatchFile(appDir)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'agents-hold.json'), 'utf8')), { why: 'maintenance' });
  assert.deepEqual(JSON.parse(fs.readFileSync(ffuSlotCountFile(root), 'utf8')), { count: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(ciMemoryFile(root), 'utf8')), { marks: '6/10' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, 'person-play.json'), 'utf8')), { enabled: true, graceMinutes: 12 });
  assert.equal(fs.readFileSync(cellSecretFile(root, 'wingman'), 'utf8').trim(), secret);
  assert.deepEqual(sent.find((m) => m.type === 'cell_secret_saved'), { type: 'cell_secret_saved', project: 'wingman', ok: true, file: cellSecretFile(root, 'wingman') });
  assert.equal(fs.existsSync(tokDir), false, 'session tokens dir removed off-loop');
});

test('w11842: off-loop small-file writes still enforce fenceGuard on the worker thread', async (t) => {
  const root = fencedRoot(t);
  const { d, x, appDir } = makeDaemon(t, root);
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));

  // Direct check: writing into a fenced run folder via writeSmallFile must be refused by fenceGuard.
  const target = path.join(root, 'sandboxes', 'a', 'escape.json');
  await assert.rejects(() => startCheck('notes', 'writeSmallFile', target, '{}'), /no fence here/);
  assert.equal(fs.existsSync(target), false, 'fenceGuard prevented write into fenced folder');

  // Symlink escape check: if cleanup.json is a symlink pointing into a fenced run folder, cleanup_config must be refused by fenceGuard.
  const cleanupPath = path.join(appDir, 'cleanup.json');
  fs.symlinkSync(target, cleanupPath);
  x.onMessage({ type: 'cleanup_config', config: { everyMinutes: 15 } });
  await d.written();
  assert.equal(fs.existsSync(target), false, 'symlink escape into fenced folder was refused');
  assert.ok(lines.some((l) => l.includes('clean-up: could not keep its settings:')), `expected error log, got: ${lines.join('\n')}`);
});

test('w11842: off-loop write failures are logged without crashing and preserve in-memory state', async (t) => {
  const root = fencedRoot(t);
  const { d, x, appDir, sent } = makeDaemon(t, root);
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));

  // Put directories in the way so writes fail with EISDIR.
  fs.mkdirSync(path.join(appDir, 'cleanup.json'), { recursive: true });
  fs.mkdirSync(outsideWatchFile(appDir), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'agents-hold.json'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'person-play.json'), { recursive: true });

  x.onMessage({ type: 'cleanup_config', config: { everyMinutes: 99 } });
  x.onMessage({ type: 'outside_watch', config: { url: 'https://c.example', token: 't', topic: 'top' } });
  x.onMessage({ type: 'agents_hold', why: 'disk test' });
  x.onMessage({ type: 'bench_priorities', sessions: {}, personPlay: { enabled: true, graceMinutes: 5 } });
  x.onMessage({ type: 'cell_secret', project: 'wingman', secret: 'not-64-hex' });

  await d.written();

  // In-memory state stays updated despite persistence failure.
  assert.equal(x.cleanupSettings.everyMinutes, 99);
  assert.equal(x.outsideWatch?.cfg.url, 'https://c.example');
  assert.equal(x.personSettings?.graceMinutes, 5);

  // Error logs recorded for each failed persistence write.
  assert.ok(lines.some((l) => l.includes('clean-up: could not keep its settings:')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('outside watch: could not keep its config:')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('agents: could not keep their hold for a restart:')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('person play: could not keep its settings:')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes("cell secrets: could not keep the hub's secret for wingman:")), lines.join('\n'));
  const saved = sent.find((m) => m.type === 'cell_secret_saved');
  assert.equal(saved?.ok, false);
});
