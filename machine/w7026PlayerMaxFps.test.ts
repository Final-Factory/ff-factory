// w7026: a machine's playerMaxFps caps the frame rate of every player its timed legs start. LothLaptop (an ASUS ROG laptop)
// powered off hard 2 to 4 minutes into legs that launch the player uncapped (-ffFeelFps -1). The daemon ends the leg's
// arguments with -ffFeelFps <cap> (the game takes the last), keeps a variant's lower fps, and says so in launch.txt, the
// run's contention log and its summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TimedRunner, type RunTicket } from './timedRunner.ts';
import { hashVariant, scanBuild } from './timedRunPack.ts';
import type { TicketState } from './benchQueue.ts';
import { TIMED_DEFAULTS, refusedArgIn, type TimedRunOrder, type TimedRunReport } from '../shared/timedRun.ts';
import { tmpDir } from '../server/testTmp.ts';

/** A queue ticket granted at once. */
class Ticket implements RunTicket {
  private readonly s: TicketState = { kind: 'granted', ticket: 't00000001', line: 'granted' };
  wait(): Promise<TicketState> {
    return Promise.resolve(this.s);
  }
  state() {
    return this.s;
  }
  release() {}
}

const PLAYER_OK = `
const fs = require('fs');
const a = process.argv.slice(2);
fs.writeFileSync(a[a.indexOf('-logFile') + 1], '[Audit] PerfSummary hb=320 frames=1200 fps=60 ups=16 frameAvgMs=16.5 frameP95Ms=18 frameMaxMs=30\\n');
`;

/** A worker computer's runner with a settable machine cap; every leg's player arguments land in `played`. */
function rig(t: { after(fn: () => void): void }, refused?: string[]) {
  const d = tmpDir('w7026-', t);
  const pieces = new Map<string, string>();
  const played: string[][] = [];
  const logs: string[] = [];
  const reports: TimedRunReport[] = [];
  const cap: { v: number | undefined } = { v: undefined };
  let n = 0;
  const order = async (variantArgs: string[]): Promise<TimedRunOrder> => {
    const id = `tr_00000000e${++n}`;
    const p = path.join(d, 'builds', id);
    fs.mkdirSync(path.join(p, 'finalfactory_Data'), { recursive: true });
    fs.writeFileSync(path.join(p, 'finalfactory.exe'), `player ${id}`);
    const files = scanBuild(p);
    const ps = await hashVariant(p, files);
    const pieceIds: Record<string, string> = {};
    for (const pc of ps) {
      const f = path.join(d, `piece-${pc.sha256}`);
      fs.writeFileSync(f, Buffer.concat(pc.parts.map((x) => fs.readFileSync(path.join(p, x.path)).subarray(x.offset, x.offset + x.length))));
      pieceIds[pc.sha256] = `att_${pc.sha256.slice(0, 12)}`;
      pieces.set(pieceIds[pc.sha256], f);
    }
    const save = Buffer.from(`PK save ${id}`);
    fs.writeFileSync(path.join(d, `save-${id}`), save);
    pieces.set(`att_save_${id}`, path.join(d, `save-${id}`));
    return { id, what: `w7026 run ${id}`, requests: ['w7026'], session: 'sess-ba1849fa', variants: [{ name: 'base', args: variantArgs, files, pieces: ps }], save: { id: `att_save_${id}`, name: 'bench.zip', size: save.length, sha256: createHash('sha256').update(save).digest('hex') }, pieceIds, settings: { ...TIMED_DEFAULTS, rounds: 1, sampleS: 5, settleS: 5 } };
  };
  const runner = new TimedRunner({
    root: path.join(d, 'root'),
    portalUrl: 'http://127.0.0.1:1',
    token: 'x',
    send: (m) => void reports.push(m),
    log: (l) => void logs.push(l),
    personBusy: () => undefined,
    savesDir: path.join(d, 'saves'),
    pollMs: 5,
    playerMaxFps: () => cap.v,
    playerRefusedArgs: () => refused,
    machineId: 'lothlaptop',
    fetchPiece: async (ref, dest) => void fs.copyFileSync(pieces.get(ref.id)!, dest),
    spawnPlayer: (_exe, args): ChildProcess => {
      played.push(args);
      return spawn(process.execPath, ['-e', PLAYER_OK, '--', ...args], { stdio: 'ignore' });
    },
    worker: {
      sandboxIds: () => ['slot1'],
      ticket: () => ({ ticket: new Ticket() }),
      owner: () => ({ pid: 4242, end: () => {} }),
    },
  });
  /** One run of a variant with `variantArgs` under machine cap `machineCap`, to its end. */
  const play = async (machineCap: number | undefined, variantArgs: string[] = []) => {
    cap.v = machineCap;
    const o = await order(variantArgs);
    runner.enqueue(o);
    const end = await new Promise<Extract<TimedRunReport, { type: 'timed_run_done' }>>((resolve, reject) => {
      const until = Date.now() + 30_000;
      const look = () => {
        const r = reports.find((x) => x.type === 'timed_run_done' && x.id === o.id);
        if (r) resolve(r as Extract<TimedRunReport, { type: 'timed_run_done' }>);
        else if (Date.now() > until) reject(new Error(`${o.id} never ended: ${JSON.stringify(reports.slice(-3))}`));
        else setTimeout(look, 10);
      };
      look();
    });
    const leg = path.join(d, 'root', 'timing', 'runs', o.id, 'base', 'round1');
    return { o, end, logs, played, args: played[played.length - 1], launch: fs.existsSync(path.join(leg, 'launch.txt')) ? fs.readFileSync(path.join(leg, 'launch.txt'), 'utf8') : '', contention: fs.existsSync(path.join(d, 'root', 'timing', 'runs', o.id, 'contention.txt')) ? fs.readFileSync(path.join(d, 'root', 'timing', 'runs', o.id, 'contention.txt'), 'utf8') : '' };
  };
  return { play };
}

/** A run ends only once its logs are uploaded, which a rig has no portal for, and the next waits behind it: one rig a run. */
const play = (t: { after(fn: () => void): void }, cap: number | undefined, args: string[] = []) => rig(t).play(cap, args);

const LINE = (n: number) => `frame rate capped at ${n} by this machine's playerMaxFps (w7026)`;

test("w7026: a leg's player ends with the machine's -ffFeelFps cap, and launch.txt, the logs and the summary say so", async (t) => {
  const x = await play(t, 60);
  assert.deepEqual(x.args.slice(-2), ['-ffFeelFps', '60']);
  assert.ok(x.args.indexOf('-ffFeelFps') < x.args.lastIndexOf('-ffFeelFps'), "the leg's own -ffFeelFps -1 stays before it: the last one wins");
  assert.equal(x.end.ok, true);
  assert.equal(x.end.legs[0].fpsCap, 60);
  assert.match(x.launch, new RegExp(`^.* -ffFeelFps 60\\nfence \\w+\\n${LINE(60).replace(/[()']/g, '\\$&')}\\nexit 0 after`));
  // w11878: the player's two no-Steam variables, and nothing else of its environment
  assert.deepEqual(x.launch.trimEnd().split('\n').slice(4), ['environment given to the player: FFU_NO_STEAM=1 FF_NO_STEAM=1']);
  assert.ok(x.contention.includes(LINE(60)));
  assert.ok(x.logs.some((l) => l.includes(LINE(60))));
  // w11514: the lines on what ran beside each turn follow the table.
  const [capLine, beside] = x.end.summary!.split('\n').slice(-2);
  assert.equal(capLine, LINE(60), x.end.summary);
  assert.match(beside, /^turn 1 \(\S+\): NOT RECORDED/);
  assert.ok(x.contention.includes(beside));
});

test("w7026: a variant's own fps does not beat the cap; a lower one is kept", async (t) => {
    for (const asked of ['-1', '0', '240', '60']) {
  const x = await play(t, 60, ['-ffX', '-ffFeelFps', asked]);
    assert.deepEqual(x.args.slice(-2), ['-ffFeelFps', '60'], `variant asked ${asked}`);
    assert.equal(x.end.legs[0].fpsCap, 60);
  }
  const low = await play(t, 60, ['-ffFeelFps', '30']);
  assert.deepEqual(low.args.slice(-2), ['-ffFeelFps', '30']);
  assert.equal(low.end.legs[0].fpsCap, 30);
  assert.ok(low.launch.includes(LINE(30)));
});

test('w7026: no cap, or one outside 30 to 1000, leaves the leg as it was', async (t) => {
    for (const machineCap of [undefined, 5, 5000, 59.5]) {
  const x = await play(t, machineCap, ['-ffX']);
    assert.deepEqual(x.args.slice(-1), ['-ffX'], String(machineCap));
    assert.equal(x.args.filter((a) => a === '-ffFeelFps').length, 1, 'only the leg\'s own -ffFeelFps -1');
    assert.equal(x.end.legs[0].fpsCap, undefined);
    assert.equal(x.launch.includes('playerMaxFps'), false);
    assert.equal(x.contention.includes('playerMaxFps'), false);
    assert.equal(x.end.summary?.includes('playerMaxFps'), false);
  }
});

test('w7026: a leg whose variant holds a flag this computer refuses is not started, and its run fails saying why', async (t) => {
  const x = await rig(t, ['-force-device-index']).play(undefined, ['-ffX', '-force-device-index', '1']);
  assert.equal(x.end.ok, false);
  assert.match(x.end.error ?? '', /^w7026: lothlaptop never starts a player with -force-device-index \(variant base\)/);
  assert.match(x.end.error ?? '', /place the run on another computer/);
  assert.equal(x.played.length, 0, 'the player never started');
  assert.equal(x.launch, '', 'no leg ran');
  assert.ok(x.logs.some((l) => l.includes('w7026: lothlaptop never starts a player with -force-device-index')));
  // the same variant on a computer that lists nothing, and a variant without the flag on one that lists it
  const free = await rig(t).play(undefined, ['-ffX', '-force-device-index', '1']);
  assert.equal(free.end.ok, true);
  assert.deepEqual(free.args.slice(-3), ['-ffX', '-force-device-index', '1']);
  const other = await rig(t, ['-force-device-index']).play(undefined, ['-ffX']);
  assert.equal(other.end.ok, true);
});

test('w7026: the daemon arg check is a whole-token, case-insensitive match against the list', () => {
  assert.equal(refusedArgIn(['-force-device-index'], ['-ffX', '-Force-Device-Index', '1']), '-force-device-index');
  assert.equal(refusedArgIn(['-force-device-index'], ['-force-device-index=1', '-ffX']), undefined);
  assert.equal(refusedArgIn(['-a', '-b'], ['-ffX', '-B']), '-b');
  assert.equal(refusedArgIn([], ['-force-device-index']), undefined);
});
