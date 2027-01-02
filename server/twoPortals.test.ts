// w11552: two portals on one computer. When a project moved to a portal of its own, the computer's own daemon and the new
// project's daemon shared one set of worker folders, and each one's clean-up took the other's workers for finished: it removed
// all or part of over 200 temp folders on three computers (w11545). These cases say what must hold before any computer connects
// again, on macOS, Windows and Linux: server/twoPortalsRig.ts runs both real daemons on a scratch folder.
//
// OPEN lists the cases that do not hold yet, each with why. They run and are shown as "todo"; a case leaves the list with the
// change that makes it hold. No computer is connected while the list has an entry (docs/two-portals-first-connection.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostFiles, pidAlive } from '../machine/agentHost.ts';
import { MACHINE, Rig, RIG_FOLDER, until, type RigOptions, type Worker } from './twoPortalsRig.ts';
import { killTree } from './proc.ts';
import { CAP_REFUSED_HOLD_MS } from './sessions.ts';
import { fencedPs } from './testProcs.ts';

const OPEN: Record<string, string> = {};

type Sub = (name: string, fn: () => Promise<void>) => Promise<void>;
/** One computer for the cases in `fn`, each a subtest, one after another. */
const computers: { name: string; o: RigOptions; fn: (r: Rig, sub: Sub) => Promise<void> }[] = [];
const computer = (name: string, o: RigOptions, fn: (r: Rig, sub: Sub) => Promise<void>) => void computers.push({ name, o, fn });

const has = (...p: string[]) => fs.existsSync(path.join(...p));
const other = { hub: 'cell', cell: 'hub' } as const;
type Side = keyof typeof other;
const SAY = { hub: "the main portal's", cell: "the second portal's" };

// ---------------------------------------------------------------- clean-up

interface Folder {
  what: string;
  dir: string;
  files: string[];
}
let strangers = 0;

/** The folders a clean-up must leave: workers with open requests of both portals, workers no portal here knows, unsaved work. */
async function keepers(r: Rig, sides: Side[] = ['hub', 'cell']): Promise<Folder[]> {
  const all: Folder[] = [];
  const add = (what: string, temp: string) => {
    r.files(temp, { 'notes.txt': 'what it found', 'deep/er/log.txt': 'a log' });
    all.push({ what: `${what}, a folder with no clone`, dir: temp, files: ['notes.txt', 'deep/er/log.txt'] });
  };
  const addClone = (what: string, temp: string) => {
    r.clone(path.join(temp, 'work'), true);
    r.age(temp);
    all.push({ what: `${what}, a clone with unsaved work`, dir: temp, files: ['work/untracked.txt', 'work/README.md', 'work/.git/HEAD'] });
  };
  for (const s of sides) {
    for (const make of [add, addClone]) {
      const w = await r.worker(s);
      await until('its turn over', () => r.info(w).turns === 1);
      make(`${SAY[s]} worker ${w.id}, its request open`, w.temp);
    }
  }
  for (const make of [add, addClone]) make('a worker no portal here knows', path.join(r.root, 'tmp', `ffa-5c0ff${String(++strangers).padStart(3, '0')}`));
  return all;
}
/** A cache: a loose file would keep the folder of a worker that said no DONE (w11679). */
const FILE = 'node-compile-cache/a';
/** A finished worker of `side`, with nothing unsaved: its own portal's clean-up removes this one, so the pass did look. */
async function finished(r: Rig, side: Side): Promise<Worker> {
  const w = await r.worker(side);
  await until('its turn over', () => r.info(w).turns === 1);
  r.files(w.temp, { [FILE]: 'x' });
  await r.finish(w);
  return w;
}
function assertKept(folders: Folder[]): void {
  const lost = folders.flatMap((f) => {
    const gone = f.files.filter((x) => !has(f.dir, x));
    return gone.length ? [`${f.what}: lost ${gone.join(', ')}`] : [];
  });
  assert.deepEqual(lost, [], 'the clean-up removed files it had to keep');
}

computer('clean-up keeps the other portal\'s workers\' folders', { limit: 60 }, async (r, sub) => {
  await r.connect(30);
  for (const side of ['hub', 'cell'] as const) {
    await sub(`${SAY[side]} clean-up removes its own finished worker's folder only`, async () => {
      const keep = await keepers(r);
      const mine = await finished(r, side);
      const theirs = await finished(r, other[side]);
      const one = await r.oneCleaner();
      const cleaner = one ? 'hub' : side;
      const did = await r.cleanup(cleaner);
      const why = has(mine.temp, FILE) ? `; ${mine.id} stayed: ${JSON.stringify(await r.op(cleaner, 'whyKept'))} ${JSON.stringify(did)}`.slice(0, 4000) : '';
      // With one cleaner for both portals, a finished worker's folder of either is its to remove.
      assertKept([...keep, ...(one ? [] : [{ what: `${SAY[other[side]]} finished worker's, which its own portal cleans`, dir: theirs.temp, files: [FILE] }])]);
      assert.ok(!has(mine.temp, FILE), `its own finished worker's folder went: the pass did look at these folders${why}`);
    });
    await sub(`${SAY[side]} clean-up keeps its own finished worker's uncommitted and untracked work`, async () => {
      const w = await finished(r, side);
      r.clone(path.join(w.temp, 'work'), true);
      r.age(w.temp);
      await r.cleanup((await r.oneCleaner()) ? 'hub' : side);
      assertKept([{ what: `finished worker ${w.id}`, dir: w.temp, files: ['work/untracked.txt', 'work/README.md', 'work/.git/HEAD'] }]);
    });
  }
});
computer('clean-up while a daemon is down', { limit: 60 }, async (r, sub) => {
  await r.connect(30);
  await sub('the clean-up while the project daemon has just crashed', async () => {
    const keep = await keepers(r);
    await r.crashCell();
    await r.cleanup('hub');
    assertKept(keep);
    await r.cellUp();
  });
  await sub('a daemon update in the middle of a clean-up', async () => {
    const keep = await keepers(r);
    const pass = r.cleanup('hub').catch(() => undefined);
    await r.stopParent();
    await pass;
    await r.startParent();
    await r.cellUp();
    await r.cleanup('hub');
    await r.cleanup('cell');
    assertKept(keep);
  });
});
computer('clean-up while a portal is away', { limit: 60 }, async (r, sub) => {
  await r.connect(30);
  await sub('the clean-up while neither portal answers, after a restart', async () => {
    const keep = await keepers(r);
    r.portalsDown = true;
    await r.stopParent();
    await r.startParent();
    await r.cleanup('hub');
    assertKept(keep);
    r.portalsDown = false;
    await until('both portals back', () => r.hub.mm.isOnline('mx') && r.cell.mm.isOnline('mx'));
    await r.cellUp();
  });
  await sub('the clean-up after the second portal is disconnected', async () => {
    const keep = await keepers(r);
    r.unassign();
    await r.cellDown();
    await r.cleanup('hub');
    assertKept(keep);
  });
});

// ---------------------------------------------------------------- light folders, game sandboxes, editors, FFU slots

const sandboxOp = (r: Rig, side: Side, op: string, sandbox: string, more: Record<string, unknown> = {}) => r.ask<'sandbox_result'>(side, { type: 'sandbox', op, sandbox, ...more });
const create = async (r: Rig, side: Side, sandbox: string) => {
  const a = await sandboxOp(r, side, 'create', sandbox, { branch: `sandbox/${sandbox}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  assert.ok(a.ok, a.text);
  if (/^agent/.test(sandbox)) return;
  await until(`sandbox ${sandbox} ready`, async () => (await r.look(side)).sandboxes.some((s) => s.id === sandbox && s.status === 'ready'), () => r.tail(side));
};
const editor = (r: Rig, side: Side, action: string, sandbox: string) => r.ask<'unity_result'>(side, { type: 'unity', action, sandbox });

/** `side`'s portal is refused everything that would take game sandbox `id` from the other's worker, or touch its editor. */
async function leftAlone(r: Rig, side: Side, id: string, whole: () => void): Promise<void> {
  const got: string[] = [];
  const tried = async (what: string, a: { ok: boolean; text?: string }) => {
    if (a.ok) got.push(`${what}: ${a.text}`);
    whole();
  };
  await tried('release', await sandboxOp(r, side, 'release', id));
  await tried('rename', await sandboxOp(r, side, 'rename', id, { to: 'gamma' }));
  await tried('editor stop', await editor(r, side, 'stop', id));
  await tried('editor restart', await editor(r, side, 'restart', id));
  await tried('delete', await sandboxOp(r, side, 'delete', id));
  await tried('forced delete', await sandboxOp(r, side, 'delete', id, { force: true }));
  assert.deepEqual(got, []);
}
const EDIT = 'half an edit\n';
function edited(r: Rig, id: string): string {
  const dir = path.join(r.root, 'sandboxes', id);
  fs.writeFileSync(path.join(dir, 'README.md'), EDIT);
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'not in git yet');
  return dir;
}
const whole = (r: Rig, dir: string, w?: Worker) => () => {
  assert.equal(has(dir, 'README.md') && fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), EDIT, 'the uncommitted edit is there');
  assert.ok(has(dir, 'untracked.txt'), 'the untracked file is there');
  if (w) assert.equal(r.info(w).status, 'running', 'its worker goes on');
};
const shownToMain = (r: Rig, n: number) => until('the main portal shows its sandboxes', () => r.hub.store.machines.get('mx')?.sandboxes?.length === n);

computer('game sandboxes: a main portal\'s worker is in one', { limit: 20, maxUnity: 1 }, async (r, sub) => {
  await create(r, 'hub', 'alpha');
  await create(r, 'hub', 'beta');
  await shownToMain(r, 2);
  const w = await r.worker('hub', { sandbox: 'alpha', long: true });
  await r.running(w);
  const ok = whole(r, edited(r, 'alpha'), w);
  assert.ok((await editor(r, 'hub', 'start', 'alpha')).ok);
  await sub("connecting takes no game sandbox or editor from the main portal's worker", async () => {
    r.assign(5);
    // Either the second portal waits for the sandboxes, or it gets the computer and is refused this one.
    await until('the project daemon up or waiting', async () => r.waitsForSandboxes() || (await r.up('cell')), () => r.tail('hub'));
    ok();
    if (r.waitsForSandboxes()) return;
    await r.cellUp();
    await leftAlone(r, 'cell', 'alpha', ok);
  });
  await sub("the second portal starts no editor past the computer's limit while the main portal's runs", async () => {
    if (r.waitsForSandboxes()) return;
    const a = await editor(r, 'cell', 'start', 'beta');
    assert.equal(a.ok, false, a.text);
  });
});

computer('game sandboxes: a second portal\'s worker is in one', { limit: 20, maxUnity: 1 }, async (r, sub) => {
  await create(r, 'hub', 'alpha');
  await create(r, 'hub', 'beta');
  await shownToMain(r, 2);
  const dir = edited(r, 'alpha');
  await sub('connecting keeps the sandboxes and what is unsaved in them', async () => {
    await r.connect(5);
    whole(r, dir)();
    assert.deepEqual((await r.look('cell')).sandboxes.map((s) => s.id).sort(), ['alpha', 'beta'], 'the second portal has them');
  });
  await until('the second portal shows them', () => r.cell.store.machines.get('mx')?.sandboxes?.length === 2);
  const w = await r.worker('cell', { sandbox: 'alpha', long: true });
  await r.running(w);
  const ok = whole(r, dir, w);
  assert.ok((await editor(r, 'cell', 'start', 'alpha')).ok);
  await sub("the main portal starts no editor past the computer's limit while the second portal's runs", async () => {
    const a = await editor(r, 'hub', 'start', 'beta');
    assert.equal(a.ok, false, a.text);
  });
  await sub("the main portal does not show a sandbox the second portal's worker is in as free", async () => {
    await r.tickBoth();
    const shown = () => r.hub.store.machines.get('mx')?.sandboxes?.filter((s) => s.id === 'alpha' && !JSON.stringify(s).includes(w.id)) ?? [];
    for (let i = 0; i < 60 && shown().length; i++) await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(shown().map((s) => s.id), []);
  });
  await sub('no clean-up of either portal touches it', async () => {
    await r.cleanup('hub');
    await r.cleanup('cell');
    ok();
  });
  await sub("the main portal cannot take the sandbox or its editor from the second portal's worker", () => leftAlone(r, 'hub', 'alpha', ok));
});

computer('light folders', { limit: 20 }, async (r, sub) => {
  await create(r, 'hub', 'agent1');
  const light = [r.root].flatMap((d) => (fs.readdirSync(d, { recursive: true }) as string[]).filter((p) => path.basename(p) === 'agent1' && !p.includes('.ff-workers')).map((p) => path.join(d, p)));
  assert.equal(light.length, 1, `one folder made: ${light.join(', ')}`);
  const [one] = light;
  await r.connect(5);
  r.files(one, { 'half-written.md': 'unsaved, and in no repository' });
  r.clone(path.join(one, 'work'), true);
  await sub("the second portal cannot delete the main portal's light folder, and no clean-up removes it", async () => {
    const got: string[] = [];
    for (const more of [{}, { over: true }, { retire: true }, { force: true }]) {
      const a = await sandboxOp(r, 'cell', 'delete', 'agent1', more);
      if (a.ok) got.push(`${JSON.stringify(more)}: ${a.text}`);
    }
    assert.deepEqual(got, []);
    await r.cleanup('cell');
    await r.cleanup('hub');
    for (const f of ['half-written.md', 'work/untracked.txt', 'work/README.md']) assert.ok(has(one, f), f);
  });
  await sub('a light folder the second portal makes never lands on it, and the main portal cannot delete that one', async () => {
    r.files(one, { 'half-written.md': 'unsaved, and in no repository' });
    const a = await sandboxOp(r, 'cell', 'create', 'agent1', { branch: '', base: '', seedLibrary: false, startUnity: false });
    if (a.ok) assert.equal(fs.readFileSync(path.join(one, 'half-written.md'), 'utf8'), 'unsaved, and in no repository');
    await create(r, 'cell', 'agent2');
    const two = path.join(path.dirname(one), 'agent2');
    assert.ok(has(two), 'made beside the other');
    r.files(two, { 'notes.md': "the second portal's worker's" });
    const b = await sandboxOp(r, 'hub', 'delete', 'agent2', { over: true });
    assert.equal(b.ok, false, b.text);
    await r.cleanup('hub');
    assert.ok(has(two, 'notes.md'));
  });
  await sub('one a disconnected project left is named to the main portal, stays while it holds unsaved work, and a person can delete it after (w11573)', async () => {
    const two = path.join(path.dirname(one), 'agent2');
    r.clone(path.join(two, 'work'), true);
    r.unassign();
    await r.gone();
    const left = () => r.hub.store.machines.get(MACHINE)?.sandboxes?.find((s) => s.leftBy === r.project);
    await until('the folder left', left, () => r.tail('hub'));
    assert.equal(left()!.id, 'agent2');
    await r.cleanup('hub');
    await assert.rejects(r.hub.mm.deleteLightFolder(MACHINE, 'agent2'));
    await assert.rejects(r.hub.mm.deleteLightFolder(MACHINE, 'agent2', true), 'nor by force');
    assert.ok(has(two, 'work', 'untracked.txt'));
    fs.rmSync(path.join(two, 'work'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(path.join(two, 'notes.md'), { force: true });
    await r.hub.mm.deleteLightFolder(MACHINE, 'agent2');
    assert.ok(!has(two), 'freed');
    assert.ok(has(one, 'half-written.md'), "the main portal's own stays");
  });
});

computer('FFU slots', { limit: 20, ffuSlots: 2 }, async (r, sub) => {
  await r.connect(5);
  const h = await r.worker('hub', { long: true });
  const c = await r.worker('cell', { long: true });
  await r.running(h);
  await r.running(c);
  const base = path.join(r.root, 'ffu-sandboxes');
  // In use now: a slot unused for hours is given to the next worker, whoever holds it.
  const at = new Date().toISOString();
  for (const n of [1, 2]) {
    r.clone(path.join(base, `slot${n}`, 'ffu'), false);
    r.files(path.join(base, `slot${n}`, 'target'), { 'CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55', 'debug/lib.rlib': 'built' });
  }
  fs.writeFileSync(path.join(base, 'slots.json'), JSON.stringify({ slots: [h, c].map((w, i) => ({ id: `slot${i + 1}`, holder: w.id, branch: 'main', takenAt: at, usedAt: at })) }));
  const free = (side: Side, slot: string) => r.op<boolean>(side, 'slot', { slot, session: 'taker001' });
  await sub("neither portal's worker is given an FFU slot the other's worker holds", async () => {
    assert.equal(await free('hub', 'slot2'), false, "the main portal's worker would take the second portal's slot");
    assert.equal(await free('cell', 'slot1'), false, "the second portal's worker would take the main portal's slot");
  });
  await sub('each portal shows the slot the other one\'s worker holds as in use', async () => {
    await r.tickBoth();
    for (const [side, i] of [['hub', 1], ['cell', 0]] as const) {
      const at = await r.op<string>(side, 'slotReport');
      const report = await until('its portal has the report', () => {
        const x = r.portal(side).mm.statsOf('mx')?.ffuSlots;
        return x?.at === at ? x : undefined;
      });
      const { holder, free: isFree, stale } = report.slots[i];
      assert.deepEqual({ holder, isFree, stale }, { holder: [h, c][i].id, isFree: false, stale: false }, `slot${i + 1} in ${SAY[side]} view`);
    }
  });
  await sub("the computer's number of FFU slots holds for both portals' workers together", async () => {
    for (const side of ['hub', 'cell'] as const) {
      const a = await r.op<{ max: number; full?: boolean; slot?: string; why?: string }>(side, 'take', { session: 'taker002' });
      assert.deepEqual({ side, max: a.max, full: a.full }, { side, max: 2, full: true });
    }
  });
  await sub("no clean-up takes the other portal's worker's slot or build", async () => {
    await r.cleanup('hub');
    await r.cleanup('cell');
    const slots = (JSON.parse(fs.readFileSync(path.join(base, 'slots.json'), 'utf8')) as { slots: { id: string; holder?: string }[] }).slots;
    assert.deepEqual(slots.map((s) => s.holder), [h.id, c.id], 'both still hold theirs');
    for (const n of [1, 2]) assert.ok(has(base, `slot${n}`, 'target', 'debug', 'lib.rlib') && has(base, `slot${n}`, 'ffu', '.git'), `slot${n} is whole`);
  });
});

// ---------------------------------------------------------------- shared build caches, CI jobs

computer('shared build caches', { limit: 20, config: { playerCacheMode: 'on' } }, async (r, sub) => {
  await r.connect(5);
  const h = await r.worker('hub', { long: true });
  const c = await r.worker('cell', { long: true });
  await r.running(h);
  await r.running(c);
  const os = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
  const players = Array.from({ length: 11 }, (_, i) => path.join(r.root, 'player-cache', `${String(i).padStart(40, 'a')}-${os}`));
  // The three oldest: one a worker of each portal built, its request still open, and one nobody at work built.
  const builders = [h.id, c.id, '5c0ff998'];
  // A process list with nothing in it reads as one that could not be read.
  await r.programs([{ pid: 930001, cmd: path.join(r.root, 'something-else') }]);
  for (const side of ['hub', 'cell'] as const) {
    await sub(`${SAY[side]} clean-up keeps the cached builds of both portals' workers`, async () => {
      players.forEach((p, i) => {
        const at = new Date(Date.now() - (40 - i) * 24 * 3600_000);
        r.files(p, { 'player/game.bin': 'built', 'build-manifest.json': JSON.stringify({ status: 'ok', finished: at.toISOString() }) });
        fs.utimesSync(p, at, at);
      });
      fs.writeFileSync(path.join(r.root, 'player-cache', 'cache.log'), builders.map((b, i) => `2026-11-01T00:00:00Z built-ok ${path.basename(players[i])} ff_session_id=${b}\n`).join(''));
      const one = await r.oneCleaner();
      await r.cleanup(one ? 'hub' : side);
      const kept = [0, 1, 2].filter((i) => has(players[i], 'player', 'game.bin'));
      assert.deepEqual(kept.filter((i) => i < 2), [0, 1], "the two workers' builds stay");
      // A project's daemon leaves every cached build alone. Where running programs' folders cannot be read, so does the main one.
      if (side === 'hub' && process.env.CI) assert.ok(!kept.includes(2), 'the build nobody at work made went: the pass did look at them');
    });
  }
});

computer('a CI job', { limit: 20 }, async (r, sub) => {
  const job = r.ciJob('r1');
  const goesOn = async () => {
    await r.programs(job.list);
    for (const side of ['hub', 'cell'] as const) {
      if (!(await r.up(side))) continue;
      assert.deepEqual(await r.reap(side, job.list), [], `${SAY[side]} leftover sweep ends none of it`);
      await r.cleanup(side);
    }
    assert.ok(job.goesOn(), 'its program runs on');
    assert.ok(has(job.work, 'target', 'debug', 'lib.rlib') && has(job.work, 'build.mjs'), 'its work folder is whole');
  };
  await sub('a CI job goes on when the second portal is connected', async () => {
    await r.connect(5);
    await goesOn();
  });
  await sub('a CI job goes on when the second portal is disconnected', async () => {
    r.unassign();
    await r.cellDown();
    await goesOn();
  });
});

// ---------------------------------------------------------------- programs

computer('running programs', { limit: 20 }, async (r, sub) => {
  await r.connect(5);
  for (const side of ['hub', 'cell'] as const) {
    await sub(`${SAY[side]} leftover sweep ends its own finished worker's program and none of the other portal's`, async () => {
      const mine = await finished(r, side);
      const theirs = await r.worker(other[side]);
      await until('its turn over', () => r.info(theirs).turns === 1);
      const theirsDone = await finished(r, other[side]);
      const scope = (s: Side) => (s === 'hub' ? 'hub' : r.project);
      const cmd = path.join(r.root, 'players', 'game-player');
      const ended = await r.reap(side, [
        { pid: 900001, cmd: `${cmd} mine`, session: mine.id, scope: scope(side) },
        { pid: 900002, cmd: `${cmd} theirs`, session: theirs.id, scope: scope(other[side]) },
        { pid: 900003, cmd: `${cmd} theirs-done`, session: theirsDone.id, scope: scope(other[side]) },
        { pid: 900004, cmd: `${cmd} unknown`, session: '5c0ff999', scope: scope(other[side]) },
      ]);
      assert.deepEqual(ended, [900001]);
    });
  }
});

// ---------------------------------------------------------------- limits

computer('the agent limit', { limit: 3 }, async (r, sub) => {
  await r.connect(2, 1);
  const running: Worker[] = [];
  const more = async (side: Side) => {
    const w = await r.worker(side, { long: true });
    await r.running(w);
    running.push(w);
  };
  await sub("the second portal's workers stay within its cap, and both together within the computer's limit", async () => {
    await more('cell');
    await more('cell');
    await r.refused(await r.worker('cell', { long: true }));
    await more('hub');
    await r.refused(await r.worker('hub', { long: true }));
    assert.equal(running.filter((w) => r.info(w).status === 'running').length, 3);
  });
});
computer('the reserve', { limit: 3 }, async (r, sub) => {
  await r.connect(2, 1);
  await sub("the main portal's workers leave the second portal its reserved place", async () => {
    const h = await r.worker('hub', { long: true });
    await r.running(h);
    for (let i = 0; i < 2; i++) await r.running(await r.worker('hub', { long: true }));
    const c = await r.worker('cell', { long: true });
    await r.refused(c);
    await r.endTurn(h);
    // The place that came free is owed to the project with a start waiting, so the main portal's next start waits.
    await r.refused(await r.worker('hub', { long: true }));
    r.cell.sessions.drain(Date.now() + CAP_REFUSED_HOLD_MS + 1000);
    await r.running(c);
  });
});

// ---------------------------------------------------------------- a lifted hold and light folders (w11604)

const lightFolders = (r: Rig) => {
  const dir = path.join(r.root, 'sandboxes', 'agent-work');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => /^agent\d+$/.test(d)) : [];
};
/** `n` stopped workers of `side` that gave their light folders up, each with a message waiting for `side`'s held computer. */
async function heldWorkers(r: Rig, side: Side, n: number): Promise<Worker[]> {
  const p = r.portal(side);
  const m = p.store.machines.get('mx')!;
  p.store.putMachine({ ...m, drain: { words: 'hold it for agents', who: 'lothsahn', by: 'the test', at: new Date().toISOString(), resumes: 'running', scope: 'agents' } } as unknown as typeof m);
  r.placeAgain(side);
  const all: Worker[] = [];
  for (let i = 0; i < n; i++) {
    const w = await r.worker(side, { start: false });
    Object.assign(r.info(w), { kind: 'worker', status: 'stopped', turns: 1, machineSandbox: `agent${50 + i}`, placeReleased: { at: new Date().toISOString(), sandbox: `agent${50 + i}`, branch: '', why: 'it waited' } });
    p.sessions.send(w.id, 'long task', 'system');
    all.push(w);
  }
  return all;
}
/** The hold's end, then the send queue's rounds until `n` of the workers run and three more rounds change nothing. */
async function lift(r: Rig, side: Side, workers: Worker[], n: number): Promise<void> {
  const p = r.portal(side);
  const m = p.store.machines.get('mx')!;
  p.store.putMachine({ ...m, drain: undefined } as typeof m);
  const running = () => workers.filter((w) => r.info(w).status === 'running').length;
  // Each round is past the hold a refused start has, as the queue's later passes are.
  let round = 0;
  const pass = () => p.sessions.drain(Date.now() + ++round * (CAP_REFUSED_HOLD_MS + 1000));
  pass();
  await until(`${n} of ${side}'s workers mid-turn`, () => {
    if (running() < n) pass();
    return running() >= n;
  }, () => ` (${running()} run; ${workers.map((w) => r.queuedWhy(w) ?? 'sent').join(' | ')})${r.tail(side)}`);
  for (let i = 0; i < 3; i++) {
    pass();
    // The daemon's own answer to a further message comes after its answers to the starts of this round.
    await r.look(side);
    await until('no folder being made and no start unanswered', () => !p.mm.startPending('mx') && !workers.some((w) => /^being placed/.test(r.queuedWhy(w) ?? '')));
  }
  assert.equal(running(), n);
}
computer('a lifted hold', { limit: 3 }, async (r, sub) => {
  await sub('8 stopped workers of the main portal and 3 places: 3 folders, one for each that runs', async () => {
    const all = await heldWorkers(r, 'hub', 8);
    assert.deepEqual(lightFolders(r), [], 'none while it is held');
    await lift(r, 'hub', all, 3);
    assert.equal(lightFolders(r).length, 3);
  });
});
computer('a lifted hold with the other portal\'s workers there', { limit: 3 }, async (r, sub) => {
  await r.connect(3);
  await sub("8 stopped workers of the second portal, 3 places and 2 of them the main portal's: no more folders than places", async () => {
    for (let i = 0; i < 2; i++) await r.running(await r.worker('hub', { long: true }));
    const all = await heldWorkers(r, 'cell', 8);
    await lift(r, 'cell', all, 1);
    // Its portal cannot see the main portal's two: it learns of them by one refused start, whose folder stays for that worker.
    assert.ok(lightFolders(r).length <= 2, `${lightFolders(r).join(', ')}`);
  });
});

// ---------------------------------------------------------------- holds and settings, from the first moment

computer('a paused computer', { limit: 6 }, async (r, sub) => {
  await sub('a computer paused from its tray before it connects starts none of the second portal\'s workers', async () => {
    await r.op('hub', 'pause', { on: true });
    await r.connect(3);
    await r.refused(await r.worker('cell'));
    assert.ok((await r.look('hub')).holds.paused, 'it is still paused');
  });
});
computer('a computer held for agents', { limit: 6 }, async (r, sub) => {
  await sub("a computer drained for agents takes no new worker of the second portal, and its CI runners' setting stands", async () => {
    const m = r.hub.store.machines.get('mx')!;
    const drain = { words: 'hold LothLaptop for agents, please', who: 'lothsahn', by: 'the test', at: new Date().toISOString(), resumes: 'running', scope: 'agents' };
    r.hub.store.putMachine({ ...m, drain, ciRunnerCounts: { ffu: 3, 'ffu-gpu': 0 } } as unknown as typeof m);
    const set = () => {
      const now = r.hub.store.machines.get('mx') as unknown as { drain?: { scope: string }; ciRunnerCounts?: unknown };
      return { scope: now.drain?.scope, runners: now.ciRunnerCounts };
    };
    const before = set();
    await r.connect(3);
    assert.deepEqual(set(), before, 'the hold and the runners as they were');
    assert.equal((await r.look('cell')).scalesRunners, false, "the project daemon has no hand in the computer's CI runners");
    await r.refused(await r.worker('cell'));
  });
});

// ---------------------------------------------------------------- connecting, disconnecting, restarting

computer('connect, disconnect, reconnect', { limit: 20 }, async (r, sub) => {
  const h = await r.worker('hub', { long: true });
  await r.running(h);
  r.files(h.temp, { 'notes.txt': 'x' });
  const { pid } = await r.look('hub');
  const goesOn = async () => {
    const now = await r.look('hub');
    assert.equal(now.pid, pid, "the computer's own daemon was not restarted");
    assert.ok(now.live.includes(h.id) && r.info(h).status === 'running', "the main portal's worker goes on");
    assert.ok(has(h.temp, 'notes.txt'));
  };
  await sub("connecting leaves the main portal's worker mid-turn", async () => {
    await r.connect(5);
    await goesOn();
  });
  const c = await r.worker('cell', { long: true });
  await r.running(c);
  r.clone(path.join(c.temp, 'work'), true);
  await sub("a disconnect waits for the second portal's worker's turn to end, and leaves its folder", async () => {
    r.unassign();
    // The wait has no end of its own to look for: the hub's next answered message comes after the disconnect was taken.
    for (let i = 0; i < 40; i++) await r.look('hub');
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(r.info(c).status, 'running', 'cut off mid-turn');
    // w11573: the main portal knows which worker it waits for.
    await until('what the disconnect waits for', () => r.hub.mm.projectLeaving(MACHINE, r.project)?.running.some((x) => x.id === c.id), () => r.tail('hub'));
    await r.endTurn(c);
    await r.cellDown();
    await goesOn();
    assert.ok(has(c.temp, 'work', 'untracked.txt'));
  });
  await sub("a disconnect finishes once the second portal's workers' turns are over", async () => {
    if (r.info(c).status === 'running') await r.endTurn(c);
    await r.cellDown();
    await goesOn();
  });
  await sub('connecting again finds the same folders', async () => {
    await r.cellDown();
    await r.connect(5);
    await r.cleanup('cell');
    await r.cleanup('hub');
    assert.ok(has(c.temp, 'work', 'untracked.txt') && has(c.temp, 'work', 'README.md'));
    await goesOn();
  });
  await sub('a restart of the computer\'s daemon brings the project daemon back, with every folder', async () => {
    await r.restart();
    assert.ok(has(c.temp, 'work', 'untracked.txt') && has(h.temp, 'notes.txt'));
  });
});

// ---------------------------------------------------------------- a disconnect that cannot wait (w11573)

computer('a disconnect by force', { config: { agentHosts: true } }, async (r, sub) => {
  const h = await r.worker('hub', { text: '#wait 600' });
  await r.running(h);
  await r.connect(5);
  const c = await r.worker('cell', { text: '#wait 600' });
  await r.running(c);
  const hostOf = (side: 'hub' | 'cell', id: string) => until('its host', () => (JSON.parse(fs.readFileSync(hostFiles(path.join(r.appDir(side), 'hosts', id)).host, 'utf8')) as { pid?: number }).pid, () => r.tail(side));
  const [host, mains] = [await hostOf('cell', c.id), await hostOf('hub', h.id)];
  r.files(c.temp, { 'unsaved.txt': 'x' });
  try {
    await sub('a worker that never ends is ended, its files stay, and the main portal\'s worker goes on', async () => {
      r.unassign();
      await until('what the disconnect waits for', () => r.hub.mm.projectLeaving(MACHINE, r.project)?.running.some((x) => x.id === c.id), () => r.tail('hub'));
      r.unassign(true);
      await r.gone();
      assert.ok(!pidAlive(host), 'its process is gone');
      assert.ok(has(c.temp, 'unsaved.txt'));
      assert.equal(r.info(h).status, 'running');
    });
  } finally {
    // Its turn outlasts the test, and Windows removes no folder that a program works in.
    await killTree(mains, 1000);
  }
});

// ---------------------------------------------------------------- a project daemon that hangs (w11614)

computer('a project daemon left hanging by a restart', { config: { agentHosts: true } }, async (r, sub) => {
  await r.connect(5);
  const { pid: old } = await r.look('cell');
  const w = await r.worker('cell', { text: '#wait 15' });
  const said = () => r.cell.store.readTranscript(w.id).flatMap((e) => (e.kind === 'assistant' ? [e.text] : []));
  await until('the worker mid-turn in its host', () => said().some((t) => /Working for 15 s/.test(t)), () => r.tail('cell'));
  const host = (JSON.parse(fs.readFileSync(hostFiles(path.join(r.appDir('cell'), 'hosts', w.id)).host, 'utf8')) as { pid: number }).pid;
  const ends: string[] = [];
  r.cell.sessions.events.on('turnEnd', (_s: unknown, text: string) => ends.push(text));
  try {
    await sub('the next main daemon ends it before it starts another, and leaves its worker running', async () => {
      await r.op('cell', 'freeze');
      await new Promise((x) => setTimeout(x, 500));
      await r.stopParent(true);
      // Windows ends it with the main daemon: libuv puts a child in a job that dies with its parent. Its worker's host is detached.
      const left = process.platform !== 'win32';
      if (left) assert.ok(pidAlive(old), 'it hangs on past the main daemon, as on m5');
      else await until('Windows to end it with the main daemon', () => !pidAlive(old));
      await r.startParent();
      await r.cellUp();
      const now = await r.look('cell');
      assert.notEqual(now.pid, old);
      assert.ok(!pidAlive(old), 'the old one is gone');
      const log = r.logOf('hub');
      if (left) {
        const ended = log.indexOf(`(pid ${old}, started`);
        assert.ok(ended >= 0 && log.indexOf(': it did not stop by itself: ended (', ended) > ended, r.tail('hub'));
        assert.ok(log.indexOf(`daemon (pid ${now.pid})`) > log.indexOf(': it did not stop by itself: ended (', ended), `ended first, then started${r.tail('hub')}`);
      }
      const last = `(pid ${old}) did not end in order; `;
      await until('the new one to say what the old one handled last', () => r.logOf('cell').includes(last), () => r.tail('cell'));
      assert.match(r.logOf('cell').split(last)[1].split('\n')[0], new RegExp(`link \\w+ of ${r.project}\\b`), 'named with its project (w11567)');
      assert.ok(pidAlive(host), "the worker's host was not touched");
      assert.ok(now.live.includes(w.id), `the new one took the worker back${r.tail('cell')}`);
    });
    await sub("the worker's turn goes on to its end, and is told once", async () => {
      await until("the turn's end at the second portal", () => ends.length > 0, () => r.tail('cell'));
      assert.equal(r.info(w).status, 'idle');
      assert.equal(ends.length, 1);
      assert.equal(said().filter((t) => /Working for 15 s/.test(t)).length, 1, 'the turn was not started again');
      assert.ok(pidAlive(host));
    });
  } finally {
    for (const pid of [old, host]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  }
});

// ---------------------------------------------------------------- disk

computer('disk space', { limit: 20 }, async (r, sub) => {
  await r.connect(5);
  await create(r, 'hub', 'agent1');
  await create(r, 'cell', 'agent2');
  await until('each portal shows its folder', () => r.hub.store.machines.get('mx')?.sandboxes?.some((s) => s.id === 'agent1') && r.cell.store.machines.get('mx')?.sandboxes?.some((s) => s.id === 'agent2'));
  await sub('one daemon alone watches the disk both portals use', async () => {
    assert.deepEqual([(await r.look('hub')).watchesDisk, (await r.look('cell')).watchesDisk], [true, false]);
  });
  await sub('low space holds new workers of both portals, and removes nothing by itself', async () => {
    const keep = await keepers(r);
    for (const s of ['hub', 'cell'] as const) await r.op(s, 'free', { gb: 5 });
    assert.match(await r.refused(await r.worker('hub', { sandbox: 'agent1' })), /disk space/i);
    assert.match(await r.refused(await r.worker('cell', { sandbox: 'agent2' })), /disk space/i);
    assertKept(keep);
  });
});

// ---------------------------------------------------------------- a light project in the main daemon's own process (w11567)

const INSIDE: RigOptions = { limit: 12, profile: 'light', config: { agentHosts: true, childProgram: 'main', childGithubMode: 'on' }, env: { GH_TOKEN: 'the-computers-own' } };

/** Workers of both portals mid-turn in their hosts for `secs`, each with an unsaved file. */
async function atWork(r: Rig, secs: number) {
  const sides = ['hub', 'cell'] as const;
  const all = await Promise.all(
    sides.map(async (side) => {
      const w = await r.worker(side, { text: `#wait ${secs}` });
      const said = () => r.portal(side).store.readTranscript(w.id).flatMap((e) => (e.kind === 'assistant' ? [e.text] : []));
      const times = (text: string) => said().filter((t) => t.includes(text)).length;
      await until(`${SAY[side]} worker mid-turn in its host`, () => times(`Working for ${secs} s`) > 0, () => r.tail('hub'));
      const host = (JSON.parse(fs.readFileSync(hostFiles(path.join(r.appDir(side), 'hosts', w.id)).host, 'utf8')) as { pid: number }).pid;
      r.files(w.temp, { 'unsaved.txt': 'x' });
      return { side, w, host, times };
    }),
  );
  return {
    all,
    /** The program was started again, whatever ended it: each worker is its own portal's still, in the host it had. */
    keptOn: async () => {
      for (const { side, w, host } of all) {
        await until(`${SAY[side]} worker taken back`, async () => (await r.look(side)).live.includes(w.id), () => r.tail('hub'));
        assert.ok(pidAlive(host), `${SAY[side]} worker's host was not touched`);
        assert.ok(has(w.temp, 'unsaved.txt'));
        assert.ok(!(await r.look(other[side])).live.includes(w.id), 'the other project has no part in it');
      }
    },
    toTheEnd: async () => {
      for (const { side, w, times } of all) {
        await until(`the end of ${SAY[side]} worker's turn`, () => r.info(w).status === 'idle' && times(`Waited ${secs} s`) > 0, () => r.tail('hub'));
        assert.deepEqual([times(`Working for ${secs} s`), times(`Waited ${secs} s`)], [1, 1], 'one turn, told once');
      }
    },
    end: () => Promise.all(all.map(({ host }) => killTree(host, 1000))),
  };
}
const oneProgram = async (r: Rig) => {
  const [hub, cell] = [await r.look('hub'), await r.look('cell')];
  assert.equal(cell.pid, hub.pid, 'one program for both portals');
  return hub.pid;
};

computer('a light project in the main program', INSIDE, async (r, sub) => {
  await r.connect(5);
  await sub('one program serves both portals, and each worker has its own project\'s folders and logins', async () => {
    await oneProgram(r);
    const temp = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    for (const side of ['hub', 'cell'] as const) {
      const w = await r.worker(side, { text: `#printenv ${temp} GH_TOKEN` });
      await until('its turn over', () => r.info(w).turns === 1, () => r.tail('hub'));
      const said = r.portal(side).store.readTranscript(w.id).flatMap((e) => (e.kind === 'assistant' ? [e.text] : [])).join('\n');
      assert.ok(said.includes(`${temp}=${w.temp}`), `its own temp folder ${w.temp}: ${said}`);
      if (side === 'cell') assert.doesNotMatch(said, /the-computers-own/);
      assert.throws(() => r.portal(other[side]).sessions.get(w.id), /no session/, 'the other portal never heard of it');
    }
  });
  const on = await atWork(r, 15);
  try {
    await sub('a restart of the program leaves the workers of both running', async () => {
      const was = await oneProgram(r);
      await r.restart();
      assert.notEqual(await oneProgram(r), was);
      await on.keptOn();
    });
    await sub('their turns go on to their ends', on.toTheEnd);
  } finally {
    await on.end();
  }
  await sub('each clean-up leaves the other project\'s folders and unsaved work', async () => {
    const keep = on.all.map(({ side, w }) => ({ what: `${SAY[side]} worker ${w.id}, its request open`, dir: w.temp, files: ['unsaved.txt'] }));
    for (const side of ['hub', 'cell'] as const) await r.cleanup(side);
    assertKept(keep);
  });
  await sub('disconnected, its folder stays; connected again, the program starts anew and serves it', async () => {
    r.unassign();
    await r.cellDown();
    const { w } = on.all.find((x) => x.side === 'cell')!;
    assert.ok(has(w.temp, 'unsaved.txt'));
    r.assign(5);
    await r.parentEnded();
    await r.startParent();
    await r.cellUp();
    await oneProgram(r);
    assert.ok(has(w.temp, 'unsaved.txt'));
  });
});

// ---------------------------------------------------------------- a full-profile project in the main daemon's own process (w11567 step 5)

const FULL_INSIDE: RigOptions = { limit: 12, profile: 'full', config: { agentHosts: true, childProgram: 'main', childGithubMode: 'on' }, env: { GH_TOKEN: 'the-computers-own' } };

computer('a full-profile project in the main program', FULL_INSIDE, async (r, sub) => {
  await r.connect(5);
  await sub('one program serves both portals, and each worker has its own project\'s folders and logins', async () => {
    await oneProgram(r);
    const temp = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    for (const side of ['hub', 'cell'] as const) {
      const w = await r.worker(side, { text: `#printenv ${temp} GH_TOKEN` });
      await until('its turn over', () => r.info(w).turns === 1, () => r.tail('hub'));
      const said = r.portal(side).store.readTranscript(w.id).flatMap((e) => (e.kind === 'assistant' ? [e.text] : [])).join('\n');
      assert.ok(said.includes(`${temp}=${w.temp}`), `its own temp folder ${w.temp}: ${said}`);
      if (side === 'cell') assert.doesNotMatch(said, /the-computers-own/);
      assert.throws(() => r.portal(other[side]).sessions.get(w.id), /no session/, 'the other portal never heard of it');
    }
  });
  const on = await atWork(r, 15);
  try {
    await sub('a restart of the program leaves the workers of both running', async () => {
      const was = await oneProgram(r);
      await r.restart();
      assert.notEqual(await oneProgram(r), was);
      await on.keptOn();
    });
    await sub('their turns go on to their ends', on.toTheEnd);
  } finally {
    await on.end();
  }
  await sub('each clean-up leaves the other project\'s folders and unsaved work', async () => {
    const keep = on.all.map(({ side, w }) => ({ what: `${SAY[side]} worker ${w.id}, its request open`, dir: w.temp, files: ['unsaved.txt'] }));
    for (const side of ['hub', 'cell'] as const) await r.cleanup(side);
    assertKept(keep);
  });
  await sub('disconnected and reconnected, the program starts anew and serves it in one process', async () => {
    r.unassign();
    await r.cellDown();
    const { w } = on.all.find((x) => x.side === 'cell')!;
    assert.ok(has(w.temp, 'unsaved.txt'));
    r.assign(5);
    await r.parentEnded();
    await r.startParent();
    await r.cellUp();
    await oneProgram(r);
    assert.ok(has(w.temp, 'unsaved.txt'));
  });
});

computer('a crash of the program that serves both', INSIDE, async (r, sub) => {
  await r.connect(5);
  const on = await atWork(r, 40);
  try {
    await sub('the workers of both run on, and the next program takes them back', async () => {
      await oneProgram(r);
      await r.crashParent();
      await r.startParent();
      await r.cellUp();
      await oneProgram(r);
      await on.keptOn();
    });
    await sub('after a second crash the project has a program of its own, and no worker is lost', async () => {
      await r.crashParent();
      await r.startParent();
      await r.cellUp();
      assert.notEqual((await r.look('cell')).pid, (await r.look('hub')).pid);
      await on.keptOn();
    });
    await sub('their turns go on to their ends', on.toTheEnd);
  } finally {
    await on.end();
  }
});

/** RIG_ONLY names, as a pattern, the computers to run (a look at one case); unset, all. */
const only = new RegExp(process.env.RIG_ONLY ?? '');

/** In CI the job "Two portals on one computer" alone runs this, on each OS: the unit shards would only repeat it. */
const elsewhere = process.env.CI && process.env.FF_TWO_PORTALS_TEST !== '1' ? 'its own CI job runs it (ci.yml, two-portals)' : false;

void test('two portals on one computer', { concurrency: 4, skip: elsewhere }, async (t) => {
  fencedPs(t, RIG_FOLDER);
  await Promise.all(
    computers.filter((c) => only.test(c.name)).map(({ name, o, fn }) =>
      t.test(name, async (c) => {
        const r = await Rig.start(o);
        c.after(() => r.stop());
        await fn(r, (n, f) => c.test(n, OPEN[n] ? { todo: OPEN[n] } : {}, f) as Promise<void>);
      }),
    ),
  );
});
