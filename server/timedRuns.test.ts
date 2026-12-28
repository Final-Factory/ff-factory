import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { AttachmentStore, machineAttachment, machineUploadHttp } from './attachments.ts';
import { agentCap, poolSettingsOf } from './machines.ts';
import { TimedRuns, variantProblem } from './timedRuns.ts';
import { GROUP_MAX_BYTES, legArgs, legOrder, legTimeoutS, perfSummaryOf, PIECE_MAX_BYTES, planPieces, runBoundMinutes, runTurns, SMALL_FILE_BYTES, timedArgsProblem, timedSettingsOf, TIMED_DEFAULTS, TURN_PLAN_MS, type TimedRunOrder, type TimedSettings } from '../shared/timedRun.ts';
import { foreignTicket, releaseLeases, releaseTicket, takeTicket, TimedRunner, writeTarGz } from '../machine/timedRunner.ts';
import { TIMED_SLOTS } from '../shared/timedRun.ts';
import { benchLockDir, readBenchLock } from '../machine/benchLock.ts';
import { benchQueueDir } from '../machine/benchQueue.ts';
import { insideRoots, scanBuild, timedRunFromMachine } from '../machine/timedRunPack.ts';
import type { Machine } from '../shared/types.ts';
import { testChildEnv } from './testChildEnv.ts';

/**
 * w1946: a play-only timing machine. The worker's daemon sends the pieces of its builds the portal lacks, the portal hands
 * the run as data to the play-only computer, whose daemon plays the fixed legs under its own exclusive ticket and sends the
 * logs back to the worker. lothsahn: "I don't want a unilateral way into machines... just build scoped commands for the
 * functionality needed".
 */

const tmp = (t: { after(fn: () => void): void }, tag = 'w1946-') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('pieces: a big file is cut into pieces of its own, small files are grouped, every byte once', () => {
  const big = PIECE_MAX_BYTES * 2 + 5;
  const files = [
    { path: 'b/small1', size: 10 },
    { path: 'a/huge.resS', size: big },
    { path: 'b/small2', size: GROUP_MAX_BYTES - 5 },
    { path: 'c/mid', size: SMALL_FILE_BYTES },
  ];
  const pieces = planPieces(files);
  // huge: 3 pieces; small1 + small2 do not fit one group (10 + 16 MB - 5 > 16 MB): 2 groups; mid (8 MB) alone.
  assert.equal(pieces.length, 3 + 2 + 1);
  for (const p of pieces) assert.ok(p.size <= PIECE_MAX_BYTES);
  const covered = new Map<string, number>();
  for (const p of pieces) for (const part of p.parts) covered.set(part.path, (covered.get(part.path) ?? 0) + part.length);
  for (const f of files) assert.equal(covered.get(f.path), f.size, f.path);
});

test('a variant takes -ff switches only, never the run\'s own or a command', () => {
  assert.equal(timedArgsProblem(undefined), undefined);
  assert.equal(timedArgsProblem(['-ffNoHangWatchdog']), undefined);
  assert.equal(timedArgsProblem(['-ffShadowQuality', '2']), undefined);
  assert.match(timedArgsProblem(['-ffSoloLoad', 'x']) ?? '', /set by the run itself/);
  assert.match(timedArgsProblem(['-ffAutomationSave', 'other']) ?? '', /set by the run itself/);
  assert.match(timedArgsProblem(['-ffBench', 'x']) ?? '', /set by the run itself/);
  assert.equal(timedArgsProblem(['-ffBenchStartTile', '-1,-228']), undefined);
  assert.equal(timedArgsProblem(['-ffX', '-2.5']), undefined);
  assert.match(timedArgsProblem(['-ffX', '-1,-2,-3,-4,-5']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['-logFile', 'C:/x']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['cmd.exe']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['-ffX', 'a b']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['-ffX', '&calc']) ?? '', /not a -ff switch/);
  // w2456: Unity's GPU pick, with its number only.
  assert.equal(timedArgsProblem(['-force-device-index', '1']), undefined);
  assert.equal(timedArgsProblem(['-ffNoHangWatchdog', '-force-device-index', '0', '-ffShadowQuality', '2']), undefined);
  assert.match(timedArgsProblem(['-force-device-index']) ?? '', /takes a number/);
  assert.match(timedArgsProblem(['-force-device-index', 'x']) ?? '', /takes a number/);
  assert.match(timedArgsProblem(['-force-device-index', '-1']) ?? '', /takes a number/);
  assert.match(timedArgsProblem(['-force-device-index', '-ffX']) ?? '', /takes a number/);
  assert.match(timedArgsProblem(['-force-d3d12']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['-ffX', '-force-device-index']) ?? '', /takes a number/);
  assert.match(timedArgsProblem(['-toString']) ?? '', /not a -ff switch/);
});

test('w4740: a switch joined to its value by = and a file of the build folder pass; a path outside it is refused with the way', () => {
  // w4591's refused call (transcript 25db2adf, 2026-11-17 18:13): both forms, and the absolute temp-folder path.
  assert.equal(timedArgsProblem(['-ffFeatures=station-multiselect', '-ffDeckTour', 'tour.json', '-ffDeckTourOut', 'out/tour', '-ffDeckTourSize', 'none']), undefined);
  assert.equal(timedArgsProblem(['-ffDeckTour', 'tours\\a.json']), undefined);
  assert.equal(timedArgsProblem(['-ffBenchStartTile=-1,-228']), undefined);
  for (const outside of ['V:/ffw/tmp/ffa-25db2adf/w4591/tour.json', '/tmp/tour.json', '\\\\host\\share\\t.json', '../tour.json', 'a/../../t.json', 'C:tour.json']) {
    assert.match(timedArgsProblem(['-ffDeckTour', outside]) ?? '', /outside the build folder.*-ffDeckTour tour\.json/, outside);
    assert.match(timedArgsProblem([`-ffDeckTour=${outside}`]) ?? '', /outside the build folder/, outside);
  }
  // The run's own switches stay refused in the joined form, and a joined value keeps the plain-value rule.
  assert.match(timedArgsProblem(['-ffAutomationSave=other']) ?? '', /set by the run itself/);
  assert.match(timedArgsProblem(['-ffSoloQuitAfterSeconds=5']) ?? '', /set by the run itself/);
  assert.match(timedArgsProblem(['-ffX=']) ?? '', /not a plain value/);
  assert.match(timedArgsProblem(['-ffX=a b']) ?? '', /not a plain value/);
  assert.match(timedArgsProblem(['-ffX=&calc']) ?? '', /not a plain value/);
  assert.match(timedArgsProblem(['=x']) ?? '', /not a -ff switch/);
  assert.match(timedArgsProblem(['-logFile=C:/x']) ?? '', /not a -ff switch/);
  // A path is a value after a switch only, never an argument of its own.
  assert.match(timedArgsProblem(['tour.json']) ?? '', /not a -ff switch/);
});

test('the legs are probe_ab_win.sh\'s: its arguments, and the order flipped on even rounds', () => {
  const a = legArgs(TIMED_DEFAULTS, { name: 'fix', args: ['-ffX'] }, 2, 'ffa-timed-tr_1', 'V:/out/player.log');
  const at = (k: string) => a[a.indexOf(k) + 1];
  assert.equal(at('-ffAutomationRole'), 'solo');
  assert.equal(at('-ffAutomationSave'), 'ffa-timed-tr_1');
  assert.equal(at('-ffAutomationPostReadyCommand'), 'ffauto:wait|25;ffauto:perf.sample|20|20;ffauto:wait|30');
  assert.equal(at('-ffAutomationAutoQuit'), 'true');
  assert.equal(at('-logFile'), 'V:/out/player.log');
  assert.equal(a[a.length - 1], '-ffX');
  // w6744: vsync and the frame cap off, as probe_ab_win.sh's legs (a 60 Hz screen otherwise reads 16.7 ms on every arm),
  // before the variant's args so its own -ffFeelVsync wins; the variant may still ask for it.
  assert.ok(a.includes('-ffFeelProbe'));
  assert.equal(at('-ffFeelVsync'), '0');
  assert.equal(at('-ffFeelFps'), '-1');
  assert.ok(a.indexOf('-ffFeelVsync') < a.indexOf('-ffX'));
  assert.equal(timedArgsProblem(['-ffFeelVsync', '1']), undefined);
  assert.deepEqual(legArgs(TIMED_DEFAULTS, { name: 'igpu', args: ['-force-device-index', '1'] }, 1, 's', 'l').slice(-2), ['-force-device-index', '1']);
  assert.deepEqual(
    legOrder(['base', 'fix'], 2).map((l) => `${l.variant}${l.round}`),
    ['base1', 'fix1', 'fix2', 'base2'],
  );
  assert.deepEqual(perfSummaryOf('x\n[Audit] PerfSummary hb=320 frames=1200 fps=60.1 ups=16.0 frameAvgMs=16.640 frameP95Ms=18.2 frameMaxMs=40.1\n'), { frameAvgMs: 16.64, frameP95Ms: 18.2, frameMaxMs: 40.1, fps: 60.1, ups: 16, hb: 320 });
});

test('a play-only computer has no pool and runs no agent, whatever its installer gave it', () => {
  const m = { sandboxRoot: 'V:/ffw/sandboxes', maxSandboxes: 1, playOnly: 'lothsahn, 2026-10-23: "play-only timing machine"' };
  assert.equal(poolSettingsOf(m), null);
  assert.equal(agentCap(m), 0);
  assert.notEqual(poolSettingsOf({ ...m, playOnly: '' }), null);
});

test('the portal refuses a variant whose files leave the build or are not wholly sent', () => {
  const ok = { name: 'a', args: [], files: [{ path: 'finalfactory.exe', size: 3 }], pieces: [{ sha256: 'a'.repeat(64), size: 3, parts: [{ path: 'finalfactory.exe', offset: 0, length: 3 }] }] };
  assert.equal(variantProblem(ok), undefined);
  assert.match(variantProblem({ ...ok, files: [...ok.files, { path: '../evil.dll', size: 1 }] }) ?? '', /bad file entry/);
  assert.match(variantProblem({ ...ok, files: [...ok.files, { path: 'C:/x', size: 1 }] }) ?? '', /bad file entry/);
  assert.match(variantProblem({ ...ok, files: [...ok.files, { path: 'missing', size: 1 }] }) ?? '', /not wholly in its pieces/);
  assert.match(variantProblem({ ...ok, pieces: [{ ...ok.pieces[0], parts: [{ path: 'finalfactory.exe', offset: 2, length: 3 }] }] }) ?? '', /past its end/);
  assert.match(variantProblem({ ...ok, files: [{ path: 'game.exe', size: 3 }], pieces: [{ ...ok.pieces[0], parts: [{ path: 'game.exe', offset: 0, length: 3 }] }] }) ?? '', /no finalfactory.exe/);
});

test('the ticket is written in the bench queue\'s own format, so the machine\'s bench row shows it held, and goes', (t) => {
  const root = tmp(t);
  const name = takeTicket(root, { what: 'timed run tr_0123456789: w1891', session: 's1', requests: ['w1891'], maxMin: 20 })!;
  assert.equal(name, 't00000001');
  const held = readBenchLock(root);
  assert.match(held?.owner ?? '', /timed run tr_0123456789: w1891 \[t00000001\]/);
  // Our own ticket is not "someone else's"; a live bench_queue.py holder is.
  assert.equal(foreignTicket(root), undefined);
  releaseTicket(root, name);
  assert.equal(readBenchLock(root), undefined);
  assert.equal(takeTicket(root, { what: 'b', session: 's1', requests: [], maxMin: 5 }), 't00000001');
});

test('w11584: a ticket number another daemon on this root took in the same moment is not shared, and the later one waits', (t) => {
  const root = tmp(t);
  const queue = benchQueueDir(benchLockDir(root));
  const race = { what: 'a', session: 's1', requests: [], maxMin: 5 };
  // The other daemon's folder is made after ours was counted: readdir answers as it was before.
  const real = fs.readdirSync;
  const other = (info?: object) => {
    fs.mkdirSync(path.join(queue, 't00000001'), { recursive: true });
    if (info) fs.writeFileSync(path.join(queue, 't00000001', 'info.json'), JSON.stringify(info));
  };
  const during = (info?: object) => {
    const m = t.mock.method(fs, 'readdirSync', ((...a: Parameters<typeof fs.readdirSync>) => {
      const seen = real(...a);
      m.mock.restore();
      other(info);
      return seen;
    }) as typeof fs.readdirSync);
    return takeTicket(root, race);
  };
  assert.equal(during(), 't00000002');
  releaseTicket(root, 't00000002');
  fs.rmSync(path.join(queue, 't00000001'), { recursive: true });
  assert.equal(during({ pid: process.ppid, owner_pid: process.ppid, mode: 'exclusive', what: 'the other project', created: new Date().toISOString() }), undefined);
  assert.deepEqual(fs.readdirSync(queue), ['t00000001']);
  assert.equal(readBenchLock(root), undefined, 'no owner line of ours is left');
});

test('w2116: a path that does not exist yet is inside a root reached through a link (a Windows short name, RUNNER~1)', (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 'real'));
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'), 'junction');
  assert.ok(insideRoots(path.join(d, 'link', 'a', 'b'), [path.join(d, 'link')]));
  assert.ok(insideRoots(path.join(d, 'link', 'a', 'b'), [path.join(d, 'real')]));
  assert.ok(!insideRoots(path.join(d, 'link', '..', 'elsewhere', 'b'), [path.join(d, 'real')]));
});

test('a build is read only from the sandbox, the session temp folder or the worker install', (t) => {
  const d = tmp(t);
  assert.ok(insideRoots(path.join(d, 'a', 'b'), [d]));
  assert.ok(!insideRoots(path.join(d, '..', 'elsewhere'), [d]));
  fs.mkdirSync(path.join(d, 'p', 'finalfactory_Data'), { recursive: true });
  assert.throws(() => scanBuild(path.join(d, 'p')), /no Windows player here/);
  fs.writeFileSync(path.join(d, 'p', 'finalfactory.exe'), 'x');
  fs.mkdirSync(path.join(d, 'p', 'finalfactory_BurstDebugInformation_DoNotShip'));
  fs.writeFileSync(path.join(d, 'p', 'finalfactory_BurstDebugInformation_DoNotShip', 'big.txt'), 'debug');
  fs.writeFileSync(path.join(d, 'p', 'finalfactory_Data', 'lib.pdb'), 'pdb');
  fs.writeFileSync(path.join(d, 'p', 'finalfactory_Data', 'data.assets'), 'assets');
  assert.deepEqual(scanBuild(path.join(d, 'p')).map((f) => f.path).sort(), ['finalfactory.exe', 'finalfactory_Data/data.assets']);
});

/** A fake player: writes a PerfSummary into its -logFile, and whether the bench lock was held while it ran. */
const FAKE_PLAYER = `
const fs = require('fs');
const a = process.argv.slice(2);
const log = a[a.indexOf('-logFile') + 1];
const held = fs.existsSync(process.env.FAKE_LOCK + '/owner') ? fs.readFileSync(process.env.FAKE_LOCK + '/owner', 'utf8').trim() : 'none';
const exe = fs.readFileSync(require('path').join(process.cwd(), 'finalfactory.exe'), 'utf8');
const ms = exe.includes('fast') ? 15.5 : 16.5;
fs.writeFileSync(log, 'lock: ' + held + '\\nsave: ' + a[a.indexOf('-ffAutomationSave') + 1] + '\\n[Audit] PerfSummary hb=320 frames=1200 fps=60 ups=16 frameAvgMs=' + ms + ' frameP95Ms=18 frameMaxMs=30\\n');
`;

test('end to end: two builds made on one computer are timed on a play-only one under its ticket, the logs come back', async (t) => {
  const d = tmp(t, 'w1946e2e-');
  const store = new AttachmentStore(path.join(d, 'portal'));
  // The portal's two machine routes, as server/index.ts serves them: a token per machine.
  const tokens: Record<string, string> = { 'tok-beast': 'beast', 'tok-desk': 'desk' };
  const server = http.createServer((req, res) => {
    const machine = tokens[String(req.headers.authorization ?? '').replace(/^Bearer /, '')];
    const url = new URL(req.url ?? '/', 'http://x');
    const up = /^\/machine\/attachments\/uploads\/([0-9a-f]+)$/.exec(url.pathname);
    if (up) return void machineUploadHttp(store, machine, req, res, up[1], Number(url.searchParams.get('offset') ?? 0));
    const get = /^\/machine\/attachments\/(att_[a-z0-9]{12})$/.exec(url.pathname);
    if (get) {
      const r = machineAttachment(store, machine, get[1]);
      if ('error' in r) return void res.writeHead(r.status).end();
      res.writeHead(200, { 'content-length': r.record.size });
      return void fs.createReadStream(r.file).pipe(res);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const portalUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // The play-only computer's daemon: its runner, with a fake player.
  const deskRoot = path.join(d, 'desk');
  const fake = path.join(d, 'fake-player.cjs');
  fs.writeFileSync(fake, FAKE_PLAYER);
  const runs = { runner: undefined as unknown as TimedRunner };
  const delivered: { session: string; text: string; files: { id: string; name: string }[] }[] = [];
  let posted = 0;
  const tr = new TimedRuns({
    dataDir: path.join(d, 'portal'),
    store,
    machines: () => [{ id: 'desk', playOnly: 'test', platform: 'win32' } as unknown as Machine, { id: 'beast', platform: 'win32' } as unknown as Machine],
    isOnline: () => true,
    offers: (id) => id === 'desk',
    post: (id, msg) => {
      assert.equal(id, 'desk');
      posted++;
      const m = msg as { type: string; order: TimedRunOrder; id: string; uploadId: string; chunkBytes?: number };
      if (m.type === 'timed_run') runs.runner.enqueue(m.order);
      if (m.type === 'timed_run_upload') runs.runner.uploadReady(m.id, m.uploadId, m.chunkBytes);
      return true;
    },
    deliver: async (session, text, files) => void delivered.push({ session, text, files }),
  });
  const marks: { folders: string[]; ended: boolean }[] = [];
  const deskDeps: ConstructorParameters<typeof TimedRunner>[0] = {
    root: deskRoot,
    portalUrl,
    token: 'tok-desk',
    send: (m) => setImmediate(() => tr.onReport('desk', m)),
    log: () => {},
    personBusy: () => undefined,
    // w6314 (review w6316 finding 2): its layouts in players/<slot> are marked as the daemon's writes, and each mark ends.
    daemonWrites: (folders) => {
      const m = { folders, ended: false };
      marks.push(m);
      return () => void (m.ended = true);
    },
    savesDir: path.join(d, 'saves'),
    pollMs: 5,
    spawnPlayer: (_exe, args, cwd) => spawn(process.execPath, [fake, ...args], { cwd, stdio: 'ignore', env: testChildEnv({ FAKE_LOCK: path.join(deskRoot, 'daemon', 'bench.lock') }) }),
  };
  runs.runner = new TimedRunner(deskDeps);

  // The worker's computer: two builds that share their big asset file, and a save.
  const sandbox = path.join(d, 'beast', 'slot1');
  const mk = (name: string, exe: string) => {
    const p = path.join(sandbox, 'builds', name);
    fs.mkdirSync(path.join(p, 'finalfactory_Data', 'Managed'), { recursive: true });
    fs.writeFileSync(path.join(p, 'finalfactory.exe'), exe);
    fs.writeFileSync(path.join(p, 'finalfactory_Data', 'Managed', 'FFCore.dll'), `code ${name}`);
    fs.writeFileSync(path.join(p, 'finalfactory_Data', 'resources.assets.resS'), Buffer.alloc(SMALL_FILE_BYTES + 1000, 7));
    return p;
  };
  mk('base', 'slow player');
  mk('fix', 'fast player');
  fs.writeFileSync(path.join(sandbox, 'bench.zip'), 'PK save bytes');
  const worker = { session: 'sess-1', requests: ['w1891'], what: 'w1891 RoundRobin (worker sess-1)' };
  const plans: { uploads: unknown[] }[] = [];
  const rpc = async (a: Record<string, unknown>) => {
    if (a.phase === 'plan') {
      const out = tr.plan('beast', worker, a);
      plans.push(JSON.parse(out));
      return out;
    }
    return tr.go('sess-1', a);
  };
  const call = (builds: unknown[]) => timedRunFromMachine({ portalUrl, token: 'tok-beast', roots: [sandbox], cwd: sandbox, tempDir: path.join(d, 'beast', 'tmp'), args: { builds, save: 'bench.zip', rounds: 2, sample_s: 5, settle_s: 5 }, rpc });
  // w6852: each run's result waited for up to 4 minutes, not 60 s. It is the delivery the test then checks, so a longer wait
  // changes no assertion and a passing run takes no longer (about 4 s for all three runs here); in the full suite on a loaded
  // BEAST, 4 node players a run and a 35-50 s stall took one run past 60 s (w6834 run 5), and passing runs took up to 110 s.
  // A leg's own bound (legTimeoutS, about 270 s at these settings) is what would end a hung player, not this wait.
  const done = (n: number) =>
    new Promise<void>((resolve, reject) => {
      const until = Date.now() + 240_000;
      const look = () => (delivered.length >= n ? resolve() : Date.now() > until ? reject(new Error('no result in 4 minutes')) : setTimeout(look, 50));
      look();
    });

  const answer = await call([
    { name: 'base', path: 'builds/base' },
    { name: 'fix', path: 'builds/fix' },
  ]);
  assert.match(answer, /Timed run tr_[0-9a-f]{10} handed to desk: base vs fix, 4 legs/);
  assert.doesNotMatch(answer, /exclusive turns/, 'w3398: a short run on a play-only computer fits in one turn');
  assert.match(answer, /It plays about \d+ min of legs .*not how long it holds the lock/, 'w3711: the answer quotes the play time, and says the bound is no lock time');
  // exe, FFCore.dll (small: one group per build), the shared .resS once, the save: 2 groups + 1 + 1.
  assert.equal(plans[0].uploads.length, 4);
  await done(1);
  const first = delivered[0];
  assert.equal(first.session, 'sess-1');
  assert.match(first.text, /done: 4 of 4 legs with numbers/);
  assert.match(first.text, /base: n=2 frameAvgMs 16\.500/);
  assert.match(first.text, /fix: n=2 frameAvgMs 15\.500/);
  assert.equal(first.files.length, 1);
  // The logs: probe_ab_win.sh's layout, each leg played while this run held the machine's ticket, on its own save copy.
  const rec = store.get(first.files[0].id)!;
  const tar = gunzipSync(fs.readFileSync(store.pathOf(rec)));
  const entries: { name: string; body: string }[] = [];
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar.subarray(off, off + 100).toString('utf8').replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(tar.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/s, '').trim(), 8);
    entries.push({ name, body: tar.subarray(off + 512, off + 512 + size).toString('utf8') });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const id = /tr_[0-9a-f]{10}/.exec(first.text)![0];
  const log = entries.find((e) => e.name === `${id}/fix/round2/player.log`);
  assert.ok(log, entries.map((e) => e.name).join(', '));
  assert.match(log.body, new RegExp(`lock: timed run ${id}: w1891 RoundRobin \\(worker sess-1\\) \\[t\\d{8}\\]`));
  assert.match(log.body, new RegExp(`save: ffa-timed-${id}`));
  assert.ok(entries.some((e) => e.name === `${id}/summary.tsv`) && entries.some((e) => e.name === `${id}/base/round1/cpu.csv`));
  // Afterwards: the ticket and the save copy are gone.
  assert.equal(readBenchLock(deskRoot), undefined);
  assert.deepEqual(fs.readdirSync(path.join(d, 'saves')), []);
  assert.equal(tr.get(id)?.state, 'done');

  // A second run after a change to one build sends only that build's changed group: the rest is on the portal.
  fs.writeFileSync(path.join(sandbox, 'builds', 'fix', 'finalfactory_Data', 'Managed', 'FFCore.dll'), 'code fix v2');
  await call([
    { name: 'base', path: 'builds/base' },
    { name: 'fix', path: 'builds/fix' },
  ]);
  assert.equal(plans[1].uploads.length, 1);
  await done(2);
  assert.match(delivered[1].text, /done: 4 of 4 legs/);
  assert.ok(posted >= 4);

  // w3711: a play-only computer plays in turns too (w1832: "at most 30 minutes" per exclusive lock). With a turn too short
  // for a second leg, every leg holds a ticket of its own, given back and taken again between them; before, one ticket held
  // the whole run (a 106-minute plan's lock for all of it).
  deskDeps.turnPlanMs = 1;
  await call([
    { name: 'base', path: 'builds/base' },
    { name: 'fix', path: 'builds/fix' },
  ]);
  await done(3);
  assert.match(delivered[2].text, /done: 4 of 4 legs/);
  const rec3 = store.get(delivered[2].files[0].id)!;
  const tar3 = gunzipSync(fs.readFileSync(store.pathOf(rec3))).toString('latin1');
  assert.equal([...tar3.matchAll(/gave its ticket back after \d of 4 legs/g)].length, 3, 'each of the 4 legs in a turn of its own: the ticket given back 3 times');
  assert.match(tar3, /turn 4: holds the exclusive bench ticket t\d{8}: 1 legs left/);
  assert.equal([...tar3.matchAll(/lock: timed run tr_[0-9a-f]{10}: /g)].length >= 4, true, 'every leg still played under a ticket');
  assert.equal(readBenchLock(deskRoot), undefined, 'the last turn gave its ticket back');
  assert.ok(marks.some((m) => m.folders.includes(path.join(deskRoot, 'players', TIMED_SLOTS[0]))), JSON.stringify(marks));
  assert.ok(marks.every((m) => m.ended && m.folders.every((f) => f.startsWith(path.join(deskRoot, 'players')))), JSON.stringify(marks));

  // A build outside the worker's folders is refused before anything is read.
  await assert.rejects(call([{ name: 'x', path: path.join(d, 'desk') }]), /outside your sandbox/);
});

test('the results archive is a plain ustar .tar.gz', async (t) => {
  const d = tmp(t);
  fs.writeFileSync(path.join(d, 'a.txt'), 'hello');
  await writeTarGz([{ name: 'run/a.txt', file: path.join(d, 'a.txt') }], path.join(d, 'r.tar.gz'));
  const tar = gunzipSync(fs.readFileSync(path.join(d, 'r.tar.gz')));
  assert.equal(tar.subarray(0, 9).toString(), 'run/a.txt');
  assert.equal(tar.subarray(257, 262).toString(), 'ustar');
  // The header checksum: the sum of its bytes with the checksum field as spaces.
  const h = Buffer.from(tar.subarray(0, 512));
  const stored = parseInt(h.subarray(148, 154).toString(), 8);
  h.fill(0x20, 148, 156);
  assert.equal(stored, h.reduce((s, b) => s + b, 0));
  assert.equal(tar.subarray(512, 517).toString(), 'hello');
  assert.equal(tar.length % 512, 0);
});

// w3398 (ben, via the orchestrator): "timed_run's bound and the exclusive-turn limit agree". w3252's run on LothDesktop was
// given a 63-minute bound while the bench queue warned its exclusive ticket ends after the 30-minute turn. The queue's cap
// protects the tickets that wait behind a timed run (w1962: a shared ticket waits one exclusive turn at most), so the run
// keeps the 30-minute turn and splits its legs into turns that fit instead of asking for a longer one.
test("w3398: every leg the settings allow fits in one planned turn, which ends before the queue's 25-minute warning", () => {
  const max = timedSettingsOf({ rounds: 20, sample_s: 300, settle_s: 300 }) as TimedSettings;
  assert.equal(typeof max, 'object');
  assert.ok(legTimeoutS(max) * 1000 <= TURN_PLAN_MS, `the longest leg (${legTimeoutS(max)} s) fits in a turn: the queue never takes a turn back mid-leg`);
  assert.ok(TURN_PLAN_MS < 25 * 60_000, 'a turn gives its ticket back before bench_queue.py warns at 25 minutes (MAX_HOLD_MIN 30 - WARN_LEAD_MIN 5)');
  // w3252's run: 2 builds x 4 rounds at the defaults, 8 legs, a 63-minute bound: two turns on a worker computer
  const w3252 = timedSettingsOf({ rounds: 4 }) as TimedSettings;
  assert.equal(legOrder(['base', 'fix'], w3252.rounds).length, 8);
  const perTurn = Math.floor(TURN_PLAN_MS / (legTimeoutS(w3252) * 1000));
  assert.equal(runTurns(w3252, 2), Math.ceil(8 / perTurn));
  assert.ok(runTurns(w3252, 2) * TURN_PLAN_MS >= 8 * legTimeoutS(w3252) * 1000, 'the turns hold every leg at its bound');
  assert.ok(runBoundMinutes(w3252, 2) > 30, 'its bound is longer than one turn: the run takes more than one');
  assert.equal(runTurns(max, 4), 80, 'the longest leg plays one per turn');
  assert.equal(runTurns(timedSettingsOf({ rounds: 1, sample_s: 5, settle_s: 5 }) as TimedSettings, 2), 1, 'a short run: one turn');
});

test("w5973: a leg past its bound is 'timeout' even when the player's exit comes before the tree's stop answers", async () => {
  const { EventEmitter } = await import('node:events');
  const { legExit } = await import('../machine/timedRunner.ts');
  type Fake = InstanceType<typeof EventEmitter> & { exitCode: null; signalCode: null };
  const fake = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as Fake;
  // The stop makes the player exit at once, and answers only later (Windows' taskkill, measured on lothdesktop by w5998).
  const c1 = fake();
  let answered = false;
  const got = legExit(c1 as never, 10, async (c) => {
    (c as unknown as Fake).emit('exit', 1);
    await new Promise((r) => setTimeout(r, 30));
    answered = true;
  });
  assert.equal(await got, 'timeout');
  assert.equal(answered, true, 'the leg ends once the stop answered');
  // An error after the bound is a timeout too.
  const c2 = fake();
  assert.equal(await legExit(c2 as never, 10, async (c) => void (c as unknown as Fake).emit('error', new Error('gone'))), 'timeout');
  // A failed stop still ends the leg.
  assert.equal(await legExit(fake() as never, 10, async () => { throw new Error('access denied'); }), 'timeout');
  // Within the bound: its own exit code and error, and no stop.
  const c3 = fake();
  const own = legExit(c3 as never, 60_000, async () => assert.fail('stopped'));
  c3.emit('exit', 0);
  assert.equal(await own, 0);
  const c4 = fake();
  const err = legExit(c4 as never, 60_000, async () => assert.fail('stopped'));
  c4.emit('error', new Error('ENOENT'));
  assert.equal(await err, 'error: ENOENT');
});

// w6322 finding A: the lease release's daemon-write mark ends even when an rm throws.
test('releaseLeases ends its daemon-write mark when removing a lease throws', () => {
  const marks: { folders: string[]; ended: boolean }[] = [];
  const daemonWrites = (folders: string[]) => {
    const m = { folders, ended: false };
    marks.push(m);
    return () => void (m.ended = true);
  };
  assert.throws(() => releaseLeases(['a.lease', 'b.lease'], ['slotA', 'slotB'], daemonWrites, () => {
    throw new Error('EBUSY');
  }), /EBUSY/);
  assert.deepEqual(marks, [{ folders: ['slotA', 'slotB'], ended: true }]);
  const gone: string[] = [];
  releaseLeases(['c.lease'], ['slotC'], daemonWrites, (f) => gone.push(f));
  assert.deepEqual(gone, ['c.lease']);
  assert.equal(marks[1].ended, true);
});
