/**
 * w11582: a project's daemon on a fresh folder keeps its read fence on. The portal's first words (person-play.json,
 * cleanup.json) come after the No-Read-Up labels are set, and on Windows the new files took the folder's label, so the probe
 * found two files workers need refused and the fence went off (LothDesktop, 2026-12-26).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { guardFiles } from '../server/fenceGuard.ts';
import { testsAsDaemon } from '../server/lowRunTest.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { removeTmp, tmpDir } from '../server/testTmp.ts';
import { SANDBOX_EXEC } from '../server/workerFence.ts';
import { labelMadeLater, NO_READ_UP, READ_BACK } from './lowIntegrity.ts';
import { FF_LANDLOCK, LOCK_PYTHON } from './writeLock.ts';

const win = process.platform === 'win32';
/** Set for the run under an unelevated token: a GitHub runner's own token passes every integrity label. */
const inner = process.env.W11582_AS_DAEMON === '1';

const noFence = (): string | undefined => {
  if (process.platform === 'linux') return Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0 ? undefined : 'this kernel has no Landlock';
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0 ? undefined : 'already inside a sandbox: sandbox-exec cannot nest';
  return undefined;
};

test('w11582: only given-back files made or made anew since the last look are labelled, and a failure is tried again', async () => {
  const t = [
    { path: 'V:\\p\\daemon', sddl: NO_READ_UP.dir },
    { path: 'V:\\p\\root.json', sddl: NO_READ_UP.file },
    { path: 'V:\\p\\daemon\\logs', sddl: READ_BACK.dir },
    { path: 'V:\\p\\daemon\\person-play.json', sddl: READ_BACK.file },
    { path: 'V:\\p\\daemon\\cleanup.json', sddl: READ_BACK.file },
    { path: 'C:\\p\\pause.json', sddl: READ_BACK.file },
  ];
  const marks = new Map(t.filter((x) => !x.path.endsWith('cleanup.json')).map((x) => [x.path, '1']));
  let looked: string[] = [];
  let ok = true;
  const exec = async (cmd: string, args: string[]) => {
    if (cmd === 'icacls') looked.push(args[0]);
    return { code: 0, stdout: cmd === 'icacls' ? '' : ok ? 'ok 0\r\nok 1' : 'err 0 87', stderr: '' };
  };
  const seen = new Map<string, string>();
  const look = async () => {
    looked = [];
    const r = await labelMadeLater(t, seen, exec, () => {}, { systemDrive: (p) => p.startsWith('C:'), mark: (p) => marks.get(p) });
    return [r, looked];
  };
  ok = false;
  assert.deepEqual(await look(), [false, ['V:\\p\\daemon\\person-play.json']]);
  ok = true;
  assert.deepEqual(await look(), [true, ['V:\\p\\daemon\\person-play.json']], 'tried again');
  assert.deepEqual(await look(), [true, []], 'nothing new: no program started');
  marks.set('V:\\p\\daemon\\cleanup.json', '1');
  assert.deepEqual(await look(), [true, ['V:\\p\\daemon\\cleanup.json']]);
  marks.set('V:\\p\\daemon\\cleanup.json', '2');
  assert.deepEqual(await look(), [true, ['V:\\p\\daemon\\cleanup.json']], 'made anew');
});

test('w11582 (Windows): the live test below holds for an unelevated daemon', { skip: !win ? 'not Windows' : inner && 'the inner run', timeout: 290_000 }, (t) => {
  const { status, out, err } = testsAsDaemon(tmpDir('w11582-win-', t), [import.meta.filename], [], { W11582_AS_DAEMON: '1' });
  assert.equal(status, 0, `${err}\n${out.slice(-12_000)}`);
  assert.match(out, /^\S+ a project daemon's read fence stays on/m, out);
  assert.match(out, /^\S+ skipped 1\r?$/m, out);
});

test("a project daemon's read fence stays on at its first start in a fresh folder, and at the next", { skip: win && !inner && 'run by the test above' }, async (t) => {
  const none = noFence();
  if (none) return t.skip(none);
  // Seatbelt leaves the user's temp folder open to workers, so there every refusal would read as a miss.
  const made = process.platform === 'darwin' ? fs.mkdtempSync(path.join(process.cwd(), '.w11582-')) : tmpDir('w11582-');
  if (process.platform === 'darwin') process.once('exit', () => removeTmp(made));
  const dir = fs.realpathSync.native(made);
  const root = path.join(dir, 'ff-demo');
  const appDir = path.join(root, 'daemon');
  for (const d of [path.join(dir, 'home'), path.join(appDir, 'logs'), path.join(root, 'secrets')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'secrets', 'machine-token'), 'x');
  fs.writeFileSync(path.join(appDir, 'daemon.json'), '{}');
  for (const k of Object.keys(process.env)) if (/^(FF_|CLAUDE)/.test(k)) delete process.env[k];
  // CONTRIBUTING.md: the fenced probe nodes this starts must not write into the run's coverage folder (an empty file fails CI).
  process.env.NODE_V8_COVERAGE = '';
  process.env.HOME = path.join(dir, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  // The fence labels nothing on the system drive, where a runner's temp folder is.
  if (win) process.env.SystemDrive = 'Q:';
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));

  const { Daemon, useChildLogins, withRootDefaults } = await import('./daemon.ts');
  const { writeReadFenceMode } = await import('./readFence.ts');
  writeReadFenceMode(appDir, 'on');
  const cfg = withRootDefaults({
    portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo',
    childFenceMode: 'on', childGithubMode: 'on', projectsWithoutSocketFence: true,
    parentAdmission: path.join(root, 'secrets', 'channel.json'), claude: win ? process.execPath : 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 },
    ...(process.platform === 'darwin' ? { workerFence: 'seatbelt' } : win ? { workerIntegrity: 'low' } : { writeLock: true, transcriptLock: 'on' }),
  } as never);
  useChildLogins(cfg);
  type Inside = { fenceSetup(): Promise<void>; probeReadFence(): Promise<void>; onMessage(m: unknown): void; written(): Promise<void>; readProbeBlocks: boolean; timers: NodeJS.Timeout[] };
  const daemons: Inside[] = [];
  t.after(async () => {
    for (const d of daemons) d.timers.forEach((x) => clearInterval(x));
    setGitLauncher(undefined);
    guardFiles()();
    await stopLanesForTests();
  });
  const start = async (portal: (d: Inside) => Promise<void> | void) => {
    lines.length = 0;
    const d = new Daemon(cfg, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never) as unknown as Inside;
    daemons.push(d);
    await d.fenceSetup();
    if (win) assert.ok(lines.some((l) => l.includes('the read fence is on: No-Read-Up labels set')), lines.join('\n'));
    await portal(d);
    await d.probeReadFence();
    const said = lines.join('\n');
    const probe = lines.find((l) => l.includes(`read fence (on, ${process.platform}) probe: `)) ?? '';
    assert.match(probe, /; no failures$/, said);
    const [, refused, closed, open, back] = /probe: (\d+)\/(\d+) closed paths refused, (\d+)\/(\d+) given-back paths open/.exec(probe)!;
    assert.ok(refused === closed && Number(closed) > 0 && open === back, probe);
    assert.ok(!said.includes('labels are off again'), said);
    assert.equal(d.readProbeBlocks, false, `w11556: read fence stays enforced when childGithubMode is on and there is no vault token\n${said}`);
    return Number(back);
  };

  const files = ['person-play.json', 'cleanup.json'].map((f) => path.join(appDir, f));
  for (const f of files) assert.ok(!fs.existsSync(f), `${f} is there before the portal's first words`);
  const first = await start(async (d) => {
    d.onMessage({ type: 'cleanup_config', config: { everyMinutes: 0, softFreeGB: 0 } });
    d.onMessage({ type: 'bench_priorities', sessions: {}, personPlay: { enabled: true, graceMinutes: 7 } });
    await d.written();
    for (const f of files) assert.ok(fs.existsSync(f), `${f} is made by the portal's words`);
  });
  const again = await start(() => {});
  assert.ok(again >= first, `the restart's probe opens the same files (${first}, then ${again})`);
});
