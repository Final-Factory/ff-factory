// w7646: the daemon fills the slot Claude homes in the background, after it is on the portal and its tray runs, never before
// (LothDesktop, 2026-12-02: about 2 minutes a slot under a full CPU held the daemon offline for half an hour, and every
// restart began again). A seed ended part way leaves one `<slot>.stage` that the next try resumes, one seed of a slot runs at
// a time (its lock), and the daemon sweeps what older seeds left in <root>/tools-medium/slot-plugins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ensureSlotHome, inSlotHomeAsync, moveClaudeHome, MEDIUM_VAR, releaseSeedLock, seedHooks, seedLockFile, seedLockStale, seedSlotPlugins, SEED_LOCK_STALE_MS, SLOT_HOME_VAR, slotHomeReady, slotStageDir, startSlotHomes, sweepSlotStages, SWEEP_AFTER_MS } from './claudeHome.ts';
import { tmpDir } from './testTmp.ts';

type Env = Record<string, string | undefined>;

/** plugins/ as the tools publish leaves it (as in w7392SlotSeed.test.ts). */
function install(dir: string, versions: Record<string, string> = { 'ff-agents': '1.0.0', 'ff-speckit': '2.0.0' }) {
  const plugins: Record<string, unknown[]> = {};
  for (const [name, version] of Object.entries(versions)) {
    const installPath = path.join(dir, 'plugins', 'cache', 'final-factory-agents', name, version);
    fs.mkdirSync(path.join(installPath, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(installPath, 'skills', 'a', 'SKILL.md'), `${name} ${version}`);
    plugins[`${name}@final-factory-agents`] = [{ scope: 'user', version, installPath }];
  }
  const mp = path.join(dir, 'plugins', 'marketplaces', 'final-factory-agents');
  fs.mkdirSync(path.join(mp, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(mp, '.claude-plugin', 'marketplace.json'), '{}');
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  fs.writeFileSync(path.join(dir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ 'final-factory-agents': { source: { source: 'github', repo: 'Final-Factory/final-factory-agents' }, installLocation: mp } }));
}

function world() {
  const base = tmpDir('w7646-');
  const home = path.join(base, 'home');
  const root = path.join(base, 'ffw');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const env: Env = { PATH: '/bin' };
  moveClaudeHome(env, root, home);
  const shared = path.join(root, 'claude');
  const medium = env[MEDIUM_VAR]!;
  install(shared);
  install(medium);
  fs.writeFileSync(path.join(medium, 'settings.json'), JSON.stringify({ enabledPlugins: { 'ff-agents@final-factory-agents': true, 'ff-speckit@final-factory-agents': true } }));
  return { base, root, env, shared, medium };
}

/** A pid no process has (process.kill(pid, 0) answers ESRCH). */
const GONE_PID = 2 ** 30 + 7;

test('seedLockStale: none, a gone process or an old lock is stale; a live one is not; an unreadable one only after a minute', () => {
  const w = world();
  const f = seedLockFile(w.shared, 'slot1');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const now = Date.now();
  assert.equal(seedLockStale(f, now), true, 'none');
  fs.writeFileSync(f, JSON.stringify({ pid: 42, at: now }));
  assert.equal(seedLockStale(f, now, () => true), false, 'its process runs');
  assert.equal(seedLockStale(f, now, () => false), true, 'its process is gone');
  assert.equal(seedLockStale(f, now + SEED_LOCK_STALE_MS + 1, () => true), true, 'older than the limit, whatever runs (a pid used again)');
  fs.writeFileSync(f, '{"pid":');
  assert.equal(seedLockStale(f, Date.now(), () => true), false, 'just made, not written yet');
  assert.equal(seedLockStale(f, Date.now() + 61_000, () => true), true);
});

test("a slot's seed waits for no one: a live lock answers 'being seeded', a gone one is taken over, and the lock is released after", () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'slot1', undefined)!.dir;
  const lock = seedLockFile(w.shared, 'slot1');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /being seeded by another process now/);
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')), 'nothing written while another holds it');
  assert.ok(fs.existsSync(lock), "another's lock is never taken away");

  fs.writeFileSync(lock, JSON.stringify({ pid: GONE_PID, at: Date.now() }));
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from /);
  assert.equal(slotHomeReady(dir, w.shared), true);
  assert.ok(!fs.existsSync(lock), 'its own lock released');
  assert.deepEqual(fs.readdirSync(slotStageDir(w.shared)), [], 'no stage folder left after a seed');
});

test('releaseSeedLock takes away only the lock of the process named', () => {
  const w = world();
  const lock = seedLockFile(w.shared, 'agent3');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 1234, at: Date.now() }));
  releaseSeedLock(w.shared, 'agent3', 999);
  assert.ok(fs.existsSync(lock));
  releaseSeedLock(w.shared, 'agent3', 1234);
  assert.ok(!fs.existsSync(lock));
  releaseSeedLock(w.shared, 'agent3', 1234); // none: no throw
});

test('a seed ended after its copy leaves <slot>.stage, and the next try resumes it instead of copying again', () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'slot2', undefined)!.dir;
  const parent = slotStageDir(w.shared);
  const saved = path.join(w.base, 'saved-stage');
  // What a process ended right after the copy leaves: the stage, its build and state.json (copied, not labelled).
  seedHooks.afterCopy = (stage) => fs.cpSync(stage, saved, { recursive: true, verbatimSymlinks: true });
  try {
    assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from /);
  } finally {
    seedHooks.afterCopy = undefined;
  }
  const snap = JSON.parse(fs.readFileSync(path.join(saved, 'state.json'), 'utf8')) as { key: string; copied: boolean; low: boolean };
  assert.equal(snap.copied, true);
  assert.equal(snap.low, false);
  assert.match(snap.key, /^[0-9a-f]{24}$/);
  // The home loses its plugins (not ready), and the ended try's stage is back in its place, with a mark the copy would not make.
  fs.rmSync(path.join(dir, 'plugins'), { recursive: true, force: true });
  assert.equal(slotHomeReady(dir, w.shared), false);
  fs.cpSync(saved, path.join(parent, 'slot2.stage'), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(parent, 'slot2.stage', 'plugins', 'resumed-mark'), 'x');
  let copied = false;
  seedHooks.afterCopy = () => (copied = true);
  try {
    assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from .*resumed the stage folder an ended try left/);
  } finally {
    seedHooks.afterCopy = undefined;
  }
  assert.equal(copied, false, 'not copied again');
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'resumed-mark')), 'the build the ended try made is the one that went in');
  assert.equal(slotHomeReady(dir, w.shared), true);
  assert.deepEqual(fs.readdirSync(parent), [], 'the stage is gone once it went in');

  // A stage made of other plugins (another key) is never resumed: discarded, and the seed copies afresh.
  fs.rmSync(path.join(dir, 'plugins'), { recursive: true, force: true });
  fs.cpSync(saved, path.join(parent, 'slot2.stage'), { recursive: true, verbatimSymlinks: true });
  const st = path.join(parent, 'slot2.stage', 'state.json');
  fs.writeFileSync(st, JSON.stringify({ ...JSON.parse(fs.readFileSync(st, 'utf8')), key: 'other' }));
  fs.writeFileSync(path.join(parent, 'slot2.stage', 'plugins', 'resumed-mark'), 'x');
  const line = seedSlotPlugins(dir, w.shared, w.medium) ?? '';
  assert.match(line, /^plugins seeded from /);
  assert.ok(!line.includes('resumed'), line);
  assert.ok(!fs.existsSync(path.join(dir, 'plugins', 'resumed-mark')));
});

test("sweepSlotStages: removes old leftovers of ended seeds and gone locks, keeps a listed slot's stage and backup and what a live seed holds; a gone slot's old backup goes", () => {
  const w = world();
  const parent = slotStageDir(w.shared);
  fs.mkdirSync(parent, { recursive: true });
  const old = (Date.now() - SWEEP_AFTER_MS - 60_000) / 1000;
  const dirs = ['slot1-AbC123', 'slot1-XyZ789', 'agent9.stage', 'slot1.stage', 'slot1.replaced', 'agent9.replaced', 'agent8.replaced', 'slot3-Qq1Ww2', 'agent-work'];
  for (const d of dirs) {
    fs.mkdirSync(path.join(parent, d, 'plugins', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(parent, d, 'plugins', 'cache', 'f'), 'x');
  }
  fs.writeFileSync(path.join(parent, 'slot2.lock'), JSON.stringify({ pid: GONE_PID, at: Date.now() }));
  fs.writeFileSync(path.join(parent, 'slot3.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  for (const d of dirs.filter((d) => d !== 'slot1-XyZ789' && d !== 'agent8.replaced')) fs.utimesSync(path.join(parent, d), old, old);
  // The real labels need Windows' icacls; what is removed is the same without them.
  const removed = sweepSlotStages(w.shared, ['slot1', 'slot2', 'slot3'], Date.now(), undefined);
  assert.deepEqual(removed.sort(), ['agent9.replaced', 'agent9.stage', 'slot1-AbC123', 'slot2.lock']);
  assert.deepEqual(fs.readdirSync(parent).sort(), ['agent-work', 'agent8.replaced', 'slot1-XyZ789', 'slot1.replaced', 'slot1.stage', 'slot3-Qq1Ww2', 'slot3.lock'], "a fresh leftover, a listed stage, a listed slot's backup, a gone slot's fresh backup, a held slot and an unknown name stay");
});

test('sweepSlotStages refuses a slot-plugins folder that is a link: nothing is removed where it leads', () => {
  const w = world();
  const parent = slotStageDir(w.shared);
  const elsewhere = path.join(w.base, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'slot1-AbC123'), { recursive: true });
  const old = (Date.now() - SWEEP_AFTER_MS - 60_000) / 1000;
  fs.utimesSync(path.join(elsewhere, 'slot1-AbC123'), old, old);
  fs.mkdirSync(path.dirname(parent), { recursive: true });
  fs.symlinkSync(elsewhere, parent, 'junction');
  assert.throws(() => sweepSlotStages(w.shared, [], Date.now(), undefined), /not a folder of its own/);
  assert.ok(fs.existsSync(path.join(elsewhere, 'slot1-AbC123')));
});

test('startSlotHomes sets the variable at once and fills the slots in the background: the event loop runs meanwhile', async () => {
  const w = world();
  const lines: string[] = [];
  let done = false;
  const p = startSlotHomes(w.env, 'on', ['slot1', 'agent1'], { log: (l) => lines.push(l) }).then((l) => {
    done = true;
    return l;
  });
  assert.equal(w.env[SLOT_HOME_VAR], 'on', 'set before the first slot is filled');
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  const line = (await p)!;
  clearInterval(timer);
  assert.ok(done);
  assert.ok(ticks > 0, 'timers ran while the slots were filled');
  assert.equal(lines.length, 2, 'a line per slot as it ends');
  assert.match(lines.find((l) => l.startsWith('slot Claude homes: slot1 '))!, /^slot Claude homes: slot1 ready; made, .*plugins seeded from /);
  assert.match(line, /filled in the background in \d+\.\d s \(w5616, w7646\)$/);
  for (const s of ['slot1', 'agent1']) assert.equal(slotHomeReady(path.join(w.shared, 'ff-slots', s), w.shared), true, s);
});

test('startSlotHomes with `after` sets the variable at once and fills nothing until it settles (the daemon: its first link to the portal)', async () => {
  const w = world();
  let go!: () => void;
  const after = new Promise<void>((r) => (go = r));
  const p = startSlotHomes(w.env, 'on', ['slot1'], { after });
  assert.equal(w.env[SLOT_HOME_VAR], 'on', 'set before the link opens, so agent hosts started meanwhile inherit it');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!fs.existsSync(path.join(w.shared, 'ff-slots', 'slot1')), 'no slot touched before the link');
  go();
  const line = (await p)!;
  assert.match(line, /slot1 ready/);
  assert.equal(slotHomeReady(path.join(w.shared, 'ff-slots', 'slot1'), w.shared), true);
});

test('a stopping daemon fills nothing more: an aborted signal ends the step before it starts, and the slots stay as they were', async () => {
  const w = world();
  const stop = new AbortController();
  stop.abort();
  const line = (await startSlotHomes(w.env, 'on', ['slot1'], { signal: stop.signal }))!;
  assert.match(line, /slot1 not filled \(the daemon is stopping\), stays as it was/);
  assert.ok(!fs.existsSync(path.join(w.shared, 'ff-slots', 'slot1')));
  await assert.rejects(inSlotHomeAsync({ abs: path.join(w.shared, 'ff-slots', 'slot1'), workerDir: w.shared, now: Date.now() }, { signal: stop.signal }), /was not started/);
});

test('a slot step past its time is ended (with what it started) and says so; its stage stays for the next try', async () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'slot4', undefined)!.dir;
  const t0 = Date.now();
  await assert.rejects(inSlotHomeAsync({ abs: dir, workerDir: w.shared, medium: w.medium, now: Date.now() }, { timeoutMs: 1 }), /ended after 0 s; the next try resumes its stage folder/);
  assert.ok(Date.now() - t0 < 30_000);
  assert.ok(!fs.existsSync(seedLockFile(w.shared, 'slot4')), 'no lock left behind by the ended child');
});

test('the slots are filled side by side (SLOT_PARALLEL at a time) and the summary keeps their order', async () => {
  const w = world();
  const slots = ['slot1', 'slot2', 'agent1', 'agent2', 'agent3', 'agent4'];
  const lines: string[] = [];
  const line = (await startSlotHomes(w.env, 'on', slots, { log: (l) => lines.push(l), parallel: 3 }))!;
  assert.equal(lines.length, slots.length);
  const at = slots.map((s) => line.indexOf(`${s} ready`));
  assert.ok(at.every((i) => i > 0), line);
  assert.deepEqual([...at].sort((x, y) => x - y), at, 'the summary in the slots order, whatever order they ended in');
  for (const s of slots) assert.equal(slotHomeReady(path.join(w.shared, 'ff-slots', s), w.shared), true, s);
});
