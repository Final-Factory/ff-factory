import { NOW, HOUR, git, world, deps, TAG, target, plan, ffuItems, at, own, settle } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ffuSlotMain, readSlotState, slotCargoHome, slotFree, slotGitEnv, slotCheckout, slotTarget, takeSlot, releaseSlot, sweepSlots, FFU_SLOT_WAIT_GRACE_MS, FFU_SLOT_IDLE_MS, FFU_SLOTS_PER_WORKER, SLOT_NO_INCREMENTAL_CRATES, USAGE, slotRunnerNode, writeSlotCargoConfig } from '../machine/ffuSlots.ts';
import { type ProcLite } from './installLeftovers.ts';

/**
 * w3764: ffu slots (leases: taking, keeping, releasing and waiting for a slot). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w3764: a worker takes a slot on its branch, keeps it, and the next worker gets the warm one once it is released', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  const id = takeSlot(a, { branch: 'feat', remote });
  assert.equal(id, 'slot1');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, id), 'feat.rs')), 'the checkout is on origin/feat');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, id)), 'feat');
  assert.equal(takeSlot(a, { remote }), 'slot1', 'a worker keeps the slot it holds');
  // w4258: a cargo run in the checkout without CARGO_TARGET_DIR still builds in the slot's target.
  const cfg = fs.readFileSync(path.join(root, 'ffu-sandboxes', 'slot1', '.cargo', 'config.toml'), 'utf8');
  assert.match(cfg, /^\[build\]$/m);
  const buildSection = cfg.split(/^\[/m).find((s) => s.startsWith('build]')) ?? '';
  assert.doesNotMatch(buildSection, /^incremental\s*=/m, 'w11872: never set build.incremental (would affect release builds)');
  assert.ok(cfg.includes('[profile.dev]\nincremental = true\n'), 'w11872: dev/test builds enable incremental compilation');
  for (const c of SLOT_NO_INCREMENTAL_CRATES) {
    assert.ok(cfg.includes(`[profile.dev.package.${c}]\nincremental = false\n`), `w11872: ${c} stays non-incremental at opt-level 3`);
    assert.doesNotMatch(cfg, new RegExp(`\\[profile\\.dev\\.package\\.${c}\\]\\nopt-level`), `w11872: ${c} keeps Cargo.toml opt-level 3`);
  }
  for (const c of ['ffu-server', 'ffu-client']) assert.ok(cfg.includes(`[profile.dev.package.${c}]\nopt-level = 0\n`), `w10332: ${c} builds unoptimised`);
  assert.doesNotMatch(cfg, /profile\.release|profile\.bench/, 'w11872/w10332: release and bench builds are untouched');
  assert.ok(cfg.includes(`target-dir = ${JSON.stringify(slotTarget(root, id).split(path.sep).join('/'))}`), cfg);
  // w7904: binaries run through the slot's own copy of FF Factory's test runner, on the node FF Factory runs.
  const runner = path.join(root, 'ffu-sandboxes', 'slot1', '.cargo', 'ffu-test-runner.ts');
  assert.ok(fs.readFileSync(runner, 'utf8').includes('FF_TEST_HISTORY_DIR'), 'the runner is copied into the slot');
  // w7946: on the workers' node (slotRunnerNode): this temp root has no tools/node, so on Windows the slot has no runner.
  const want = slotRunnerNode(root);
  if (want) assert.ok(cfg.includes(`runner = [${JSON.stringify(want.split(path.sep).join('/'))}, ${JSON.stringify(runner.split(path.sep).join('/'))}]`), cfg);
  else assert.doesNotMatch(cfg, /^runner/m, cfg);
  fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  fs.writeFileSync(path.join(slotTarget(root, id), 'debug', 'warm.rlib'), 'x');

  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2', 'a running holder keeps slot1: the next worker gets a new slot');

  assert.deepEqual(releaseSlot(a), ['slot1']);
  const c = deps(root, 'cccc3333', { live: ['bbbb2222', 'cccc3333'] });
  assert.equal(takeSlot(c, { remote }), 'slot1', 'the released slot, used last, before a new one');
  assert.ok(fs.existsSync(path.join(slotTarget(root, 'slot1'), 'debug', 'warm.rlib')), 'its cargo target stays warm');
  assert.ok(!fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'feat.rs')), 'no branch asked: detached at origin/main');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.holder, 'cccc3333');
});

test("w3764: a stopped holder's slot frees itself when its work is pushed, and with work stays its own through a short wait; all slots held answers exit 4 (w5885)", (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  // w9027: facts written after aaaa1111's take, which no longer list it running (facts older than a take say nothing of it)
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'], max: 1, factsAt: Date.now() });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], { ...b, git: b.git }), 4, 'the only slot holds a stopped worker\'s uncommitted work');
  assert.match(b.said.join(''), /uncommitted change/);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'its work is untouched');

  fs.rmSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'));
  // A fresh facts file is required to call a holder stopped: without one, every other holder counts as running.
  const stale = deps(root, 'bbbb2222', { live: ['bbbb2222'], max: 1, factsAt: NOW - 2 * HOUR });
  assert.throws(() => takeSlot(stale, { remote }), /all 1 ffu slots are held/);
  assert.equal(takeSlot(b, { remote }), 'slot1', 'stopped holder, nothing unpushed: the slot is free');
});

test("w5991: ffu-slot's own git runs no hook but on a push, and keeps the caller's config entries", () => {
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' };
  const e = slotGitEnv(['-C', 'x', 'checkout', '--quiet', 'feat'], env);
  assert.equal(e.GIT_CONFIG_COUNT, '3'); // w10397: and maintenance.auto=false
  assert.equal(e.GIT_CONFIG_KEY_0, 'a.b');
  assert.equal(e.GIT_CONFIG_KEY_1, 'core.hooksPath');
  assert.ok(fs.statSync(e.GIT_CONFIG_VALUE_1 ?? '').isFile(), 'a regular file: git finds no hook there');
  const push = slotGitEnv(['push', '--quiet', 'origin', 'x'], env);
  assert.ok(!Object.values(push).includes('core.hooksPath'), "a push keeps git-lfs's pre-push");
});

test('w3764: no new slot below the free-disk floor, and take prints the lines eval runs', (t) => {
  const { root, remote } = world(t);
  const low = deps(root, 'aaaa1111', { freeGB: 10 });
  assert.throws(() => takeSlot(low, { remote }), /not made with 10 GB free/);
  const ok = deps(root, 'aaaa1111');
  // ffuSlotMain takes the default remote: point the shared clone at the local one first.
  takeSlot(ok, { remote });
  assert.equal(ffuSlotMain(['take'], ok), 0);
  const lines = ok.out.join('');
  assert.match(lines, /^export FFU_SLOT='slot1'$/m);
  assert.match(lines, /^export CARGO_TARGET_DIR='.*ffu-sandboxes\/slot1\/target'$/m);
  assert.match(lines, /^unset CARGO_INCREMENTAL$/m, 'w11872: unset CARGO_INCREMENTAL so [profile.dev] controls dev/test without touching --release');
  assert.doesNotMatch(lines, /^export CARGO_INCREMENTAL=/m);
  // w5501: the machine's cargo home inside the root, where a fenced worker can fetch a new crate.
  assert.match(lines, /^export CARGO_HOME='.*\/cache\/cargo'$/m);
  assert.match(lines, /^cd '.*ffu-sandboxes\/slot1\/ffu'$/m);
  // w5947: an agent outside the fences (the daemon set MEDIUM_AGENT_VAR) keeps its own CARGO_HOME, never the workers' one.
  for (const medium of ['warn', 'on'] as const) {
    for (const cmd of ['take', 'where']) {
      const m = Object.assign(deps(root, 'aaaa1111'), { medium });
      ffuSlotMain([cmd], m);
      assert.doesNotMatch(m.out.join(''), /CARGO_HOME/, `${medium} ${cmd}`);
    }
  }
  assert.equal(slotCargoHome({ cargoHome: '/w/cache/cargo', medium: 'warn' }), undefined);
  assert.equal(slotCargoHome({ cargoHome: '/w/cache/cargo' }), '/w/cache/cargo');
});

test('w9027: a take never frees a slot taken after the facts it judges by: two takes 3 s apart get two slots', (t) => {
  // biscuit, 2026-12-12: 30177eae (w8839) took slot1 at 08:04:34Z as a session the portal's owners did not list yet, and
  // e5576da7 (w8837) took slot1 too at 08:04:37Z ("held by 30177eae, which is on no open request, and its work is pushed").
  const { root, remote } = world(t);
  const ownersAt = new Date(NOW - 60_000).toISOString();
  const a = at(root, 'aaaa1111', NOW, { max: 2, live: [], owners: {} });
  Object.assign(a.facts!, { ownersAt });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  settle(root, 'slot1');
  const b = at(root, 'bbbb2222', NOW + 3_000, { max: 2, live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  Object.assign(b.facts!, { at: new Date(NOW - 1_000).toISOString(), ownersAt });
  assert.equal(takeSlot(b, { branch: 'main', remote }), 'slot2', 'slot1 is still aaaa1111\'s: the facts predate its take');
  const st = readSlotState(root);
  assert.deepEqual(st.slots.map((s) => [s.id, s.holder]), [['slot1', 'aaaa1111'], ['slot2', 'bbbb2222']]);
  assert.match(slotFree(b, st.slots[0]).why, /held by aaaa1111, which runs/);
  // Once the portal's owners are newer than the take and still list no request of it, it is finished as before.
  const c = at(root, 'cccc3333', NOW + 120_000, { max: 2, live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') } });
  assert.match(slotFree(c, readSlotState(root).slots[0]).why, /held by aaaa1111, which is on no open request/);
});

test('w5885: a finished holder loses its slot at once; its uncommitted work is committed onto a pushed rescue branch and it is told', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const b = at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1', 'aaaa1111 is on no open request: finished, even while its process still runs');
  assert.ok(!fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'the checkout is reset for the new holder');
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && r.holder === 'aaaa1111' && r.pushed && r.from === 'feat', JSON.stringify(r));
  assert.match(r.branch, /^rescue\/ffu-slot\/slot1-aaaa1111-[0-9a-f]{8}$/);
  assert.equal(git(['show', `${r.branch}:wip.rs`], remote), '// not committed', 'the work is on origin');
  assert.match(b.said.join(''), /saved aaaa1111's work in slot1 .* pushed to origin/);
  const a = at(root, 'aaaa1111', NOW + 120_000, { live: ['aaaa1111', 'bbbb2222'], owners: { aaaa1111: own('active'), bbbb2222: own('active') }, max: 2 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot2');
  assert.match(a.said.join(''), /your slot slot1 went to another worker .* on branch rescue\/ffu-slot\/slot1-aaaa1111-/);
  assert.equal(readSlotState(root).rescues?.[0].told, true, 'told once');
});

test('w5885: a waiting holder keeps its slot for the short-wait grace, then gives it up with its unpushed commit saved', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'more.rs'), '// committed, never pushed\n');
  git(['add', '.'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'local only'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  settle(root, 'slot1');
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const early = at(root, 'bbbb2222', NOW + FFU_SLOT_WAIT_GRACE_MS - 60_000, { live: ['aaaa1111', 'bbbb2222'], owners });
  assert.equal(ffuSlotMain(['take'], early), 4, 'inside the grace a waiting holder keeps it');
  const said = early.said.join('');
  assert.match(said, new RegExp(`which waits, used ${Math.round((FFU_SLOT_WAIT_GRACE_MS - 60_000) / 60_000)} min ago`));
  assert.match(said, /Do not build ffu anywhere else/, 'the refusal says to wait');
  assert.doesNotMatch(said, /Build in your temp folder|ffu-target/, 'and no longer says to build in the temp folder');
  const late = at(root, 'bbbb2222', NOW + FFU_SLOT_WAIT_GRACE_MS + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners });
  assert.equal(takeSlot(late, { remote }), 'slot1');
  const r = readSlotState(root).rescues?.[0];
  assert.equal(r?.sha, sha, 'the unpushed commit itself is the rescue tip');
  assert.equal(git(['rev-parse', `refs/heads/${r?.branch}`], remote), sha);
});

test('w5885: a holder still working keeps an unused slot up to the idle limit; a stopped one with no facts of the portal waits the grace', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.throws(() => takeSlot(at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS - 60_000, { live: ['aaaa1111', 'bbbb2222'], owners }), { remote }), /which runs, used 119 min ago/);
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners }), { remote }), 'slot1', 'unused 2 h: it moved to other work');
  // no owners (the portal not connected): a stopped holder with work keeps it for the grace only
  const c = at(root, 'cccc3333', NOW + FFU_SLOT_IDLE_MS + 2 * 60_000, { live: ['cccc3333'] });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), 'x');
  settle(root, 'slot1');
  assert.throws(() => takeSlot(c, { remote }), /stopped and used 1 min ago .* uncommitted change/);
  assert.deepEqual(sweepSlots(at(root, 'cccc3333', NOW + FFU_SLOT_IDLE_MS + FFU_SLOT_WAIT_GRACE_MS + 3 * 60_000, { live: ['cccc3333'] })), ['slot1'], 'sweep frees it past the grace');
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, undefined);
  assert.equal(st.rescues?.[0].holder, 'bbbb2222');
});

test('w5885: take --wait waits for a slot to free instead of building elsewhere, and gives up with exit 4 at its limit', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW);
  takeSlot(a, { remote });
  let clock = NOW + 60_000;
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const b = at(root, 'bbbb2222', clock, { live: ['aaaa1111', 'bbbb2222'], owners });
  b.now = () => clock;
  let slept = 0;
  b.sleep = (ms) => {
    clock += ms;
    if (++slept === 3) releaseSlot(a); // the holder pushes and releases while b waits
  };
  assert.equal(ffuSlotMain(['take', '--wait', '9'], b), 0);
  assert.equal(slept, 3, 'it looked again every 30 s until the slot freed');
  assert.match(b.said.join(''), /no slot is free; waiting up to 9 min/);
  assert.match(b.out.join(''), /^export FFU_SLOT='slot1'$/m);

  const c = at(root, 'cccc3333', clock, { live: ['bbbb2222', 'cccc3333'], owners: { bbbb2222: own('active'), cccc3333: own('active') } });
  c.now = () => clock;
  c.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--wait', '2'], c), 4, 'still held at the limit: exit 4, nothing built anywhere');
  assert.match(c.said.join(''), /ffu_slot: true/);
});

test("w5885: one worker, two branches: each checkout gets its own slot and target and both build at once; its own slot never counts as another worker's", async (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'), '// the map branch, not committed\n');
  // lothsahn's note (w5475): a second checkout on another branch leases a second slot instead of waiting on the worker's own.
  assert.equal(takeSlot(a, { branch: 'bug-report', remote }), 'slot2', 'a second branch gets a second slot');
  assert.match(a.said.join(''), /took slot2.*beside your slot1|made slot2/s);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'map.rs')), 'the first checkout is untouched');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, 'slot2')), 'bug-report');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'each branch keeps its own slot');
  assert.equal(takeSlot(a, { branch: 'bug-report', remote }), 'slot2');
  const cfg = (id: string) => fs.readFileSync(path.join(root, 'ffu-sandboxes', id, '.cargo', 'config.toml'), 'utf8');
  assert.ok(cfg('slot1').includes(JSON.stringify(slotTarget(root, 'slot1').split(path.sep).join('/'))));
  assert.ok(cfg('slot2').includes(JSON.stringify(slotTarget(root, 'slot2').split(path.sep).join('/'))), 'two targets, never one shared');

  // Both build at once: two processes, one per checkout, each writing its target as cargo would, alive together.
  const build = (id: string) =>
    new Promise<number>((res) => {
      const p = spawn(process.execPath, ['-e', `const fs=require('fs');fs.mkdirSync(process.argv[1],{recursive:true});fs.writeFileSync(process.argv[1]+'/started','');const t=Date.now();while(!fs.existsSync(process.argv[2]+'/started')&&Date.now()-t<10000);fs.writeFileSync(process.argv[1]+'/built',process.argv[3]);process.exit(fs.existsSync(process.argv[2]+'/started')?0:1)`, path.join(slotTarget(root, id), 'debug'), path.join(slotTarget(root, id === 'slot1' ? 'slot2' : 'slot1'), 'debug'), id], { cwd: slotCheckout(root, id), stdio: 'ignore' });
      p.on('exit', (c) => res(c ?? 1));
    });
  assert.deepEqual(await Promise.all([build('slot1'), build('slot2')]), [0, 0], 'each saw the other running: in parallel');
  assert.equal(fs.readFileSync(path.join(slotTarget(root, 'slot1'), 'debug', 'built'), 'utf8'), 'slot1');
  assert.equal(fs.readFileSync(path.join(slotTarget(root, 'slot2'), 'debug', 'built'), 'utf8'), 'slot2');

  // where --branch gives each one's lines; plain where the last used.
  const w = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(ffuSlotMain(['where', '--branch', 'feat'], w), 0);
  assert.match(w.out.join(''), /^export FFU_SLOT='slot1'$/m);
  assert.equal(ffuSlotMain(['where', '--branch', 'nope'], w), 1);
  assert.match(w.said.join(''), /none of your slots \(slot2 on bug-report, slot1 on feat\) is on nope/);

  // At the per-worker cap with work in both: a third branch waits (exit 4) and names the worker's own slots as its own.
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'bug.rs'), '// not committed\n');
  const c = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(FFU_SLOTS_PER_WORKER, 2);
  assert.equal(ffuSlotMain(['take', '--branch', 'third'], c), 4);
  assert.match(c.said.join(''), /you hold 2 ffu slots, the most one worker may \(slot2 on bug-report: .*uncommitted.*slot1 on feat: .*uncommitted/s);
  assert.doesNotMatch(c.said.join(''), /held by aaaa1111/, "its own hold is never listed as another worker's");

  // Another worker holds the rest: the wait names the real holder.
  const b = deps(root, 'bbbb2222', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot3');
  fs.rmSync(path.join(slotCheckout(root, 'slot2'), 'bug.rs'));
  fs.rmSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'));
  // Under the cap with no other slot free, a clean slot of its own switches branch, as before.
  const e = deps(root, 'aaaa1111', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(releaseSlot(e, { slot: 'slot2' })[0], 'slot2');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'), '// work again\n');
  const f = deps(root, 'bbbb2222', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(f, { branch: 'bug-report', remote }), 'slot2', 'b leases the slot a released');
  assert.equal(ffuSlotMain(['take', '--branch', 'third'], e), 4);
  assert.match(e.said.join(''), /no other ffu slot is free for third \(slot2: held by bbbb2222.*slot3: held by bbbb2222.*\), and yours have work \(slot1 on feat/s);

  // release with no argument gives back every slot without work, and keeps (and names) the one with work.
  assert.throws(() => releaseSlot(e), /slot1: .*uncommitted.*a slot with work stays yours/);
  assert.deepEqual(releaseSlot(f).sort(), ['slot2', 'slot3']);
});

// w6044: the first step of a pass (scope 'ffu-slots') takes released slots only: BEAST's released slot1, slot3 and slot4
// targets (49.2, 57.7 and 83.6 GB) waited behind slower steps that a restart cut off, while held slot2 must stay warm.
test('w6044: the ffu-slots scope takes a released slot whole on a low pass, at once; a held, running or recent one is left to the later step', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6044-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2, 2000, 5000); // released, settled
  target(root, 'slot2', 2, 2000, 5000); // held by a running worker
  const t3 = target(root, 'slot3', 2); // released, a program runs from it
  target(root, 'slot4', 0); // released, written within the settle time
  target(root, 'slot5', 2); // its holder stopped for good
  target(root, 'slot6', 8 * 24); // released, idle 8 days
  // A stray in-checkout ffu/target in held slot2, idle past ffuSlotKeepHours: the w5796 rule's, never the first step's.
  const stray = path.join(root, 'ffu-sandboxes', 'slot2', 'ffu', 'target');
  fs.mkdirSync(path.join(stray, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(stray, 'CACHEDIR.TAG'), TAG);
  const old = (NOW - 30 * 24 * HOUR) / 1000;
  for (const p of [path.join(stray, 'debug'), path.join(stray, 'CACHEDIR.TAG'), stray]) fs.utimesSync(p, old, old);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', holder: 'live0002' }, { id: 'slot5', holder: 'gone0005' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0002')];
  const procs: ProcLite[] = [{ pid: 43, ppid: 1, cmd: `${t3}/debug/deps/golden-1234 --test-threads 4` } as ProcLite];
  const low = await plan(root, { low: true, critical: true, inUse, procs, scope: 'ffu-slots' });
  assert.deepEqual(ffuItems(root, low), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot5/target', 'ffu-sandboxes/slot6/target']);
  // w8942: a low pass above the critical line leaves released targets to the sweep (trimmed, not whole); the week-idle one still goes.
  const lowTrim = await plan(root, { low: true, inUse, procs, scope: 'ffu-slots' });
  assert.deepEqual(ffuItems(root, lowTrim), ['ffu-sandboxes/slot6/target']);
  assert.ok(low.items.every((i) => /taken first in the pass \(w6044\)/.test(i.why)));
  assert.ok(!low.items.some((i) => /slot2/.test(i.path)), 'a held slot is never taken in the first step, not even its incremental cache or a stray ffu/target');
  assert.deepEqual(low.items.map((i) => i.ffuSlot), [{ id: 'slot1', mark: '@@' }, { id: 'slot5', mark: 'gone0005@@' }, { id: 'slot6', mark: '@@' }], 'the slot mark rides the item for the re-check');
  // Any other pass: only a released target idle ffuSlotIdleDays, whole; over the cap or not, its sweep and trims stay with the
  // cap step (review of #1353: the first step planned them twice in one pass), and a held one is not looked at.
  const hourly = await plan(root, { inUse, procs, scope: 'ffu-slots', settings: { ffuSlotTargetCapGB: 3000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, hourly), ['ffu-sandboxes/slot6/target']);
  assert.match(hourly.items[0].why, /nothing in it was written for 7 days; taken first in the pass \(w6044\)/);
});

test("w5616 stage 3: the slot the daemon took as the worker started (no branch) is the one its first take --branch switches; one with work is not", (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111', { max: 4 });
  // the daemon's take at the start: no branch (ffuSlots.ts leaseAtStart, `{ cmd: 'take' }`)
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.branch, undefined, 'taken on no branch');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'switched to the branch, not a second slot beside it');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, 'slot1')), 'feat');
  assert.equal(readSlotState(root).slots.filter((s) => s.holder === 'aaaa1111').length, 1);

  const b = deps(root, 'bbbb2222', { max: 4 });
  assert.equal(takeSlot(b, { remote }), 'slot2');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'note.rs'), '// written before any branch\n');
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot3', 'a branchless slot holding work is left as it is');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot2'), 'note.rs')));
});

test('w11872: real cargo honors writeSlotCargoConfig — dev/test incremental for non-sim only; sim, release, and bench stay strictly non-incremental', { skip: spawnSync('cargo', ['--version'], { stdio: 'ignore', windowsHide: true }).status !== 0 && 'cargo not installed' }, (t) => {
  assert.match(USAGE, /profiling.*non-incremental|non-incremental.*profiling/i, 'ffu-slot --help documents that profiling stays non-incremental');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11872-cargo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const co = slotCheckout(root, 'slot1');
  fs.mkdirSync(path.join(co, 'crates', 'ffu-sim', 'src'), { recursive: true });
  fs.mkdirSync(path.join(co, 'crates', 'ffu-client', 'src'), { recursive: true });
  fs.writeFileSync(path.join(co, 'Cargo.toml'), '[workspace]\nresolver = "3"\nmembers = ["crates/*"]\n[profile.dev]\nopt-level = 1\n[profile.dev.package.ffu-sim]\nopt-level = 3\n[profile.release]\noverflow-checks = false\n[profile.bench]\noverflow-checks = false\n');
  fs.writeFileSync(path.join(co, 'crates', 'ffu-sim', 'Cargo.toml'), '[package]\nname = "ffu-sim"\nversion = "0.1.0"\nedition = "2024"\n');
  fs.writeFileSync(path.join(co, 'crates', 'ffu-sim', 'src', 'lib.rs'), 'pub fn f() -> i32 { 42 }\n');
  fs.writeFileSync(path.join(co, 'crates', 'ffu-client', 'Cargo.toml'), '[package]\nname = "ffu-client"\nversion = "0.1.0"\nedition = "2024"\n[dependencies]\nffu-sim = { path = "../ffu-sim" }\n');
  fs.writeFileSync(path.join(co, 'crates', 'ffu-client', 'src', 'lib.rs'), 'pub fn g() -> i32 { ffu_sim::f() + 1 }\n');
  writeSlotCargoConfig(root, 'slot1', undefined);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CARGO_INCREMENTAL;
  delete env.CARGO_BUILD_INCREMENTAL;
  delete env.CARGO_PROFILE_DEV_INCREMENTAL;
  delete env.RUSTC_WRAPPER;
  // Cargo 1.99+ (PR #17220) automatically disables incremental compilation when CI is set;
  // unset CI so this test exercises a worker shell rather than a CI job.
  delete env.CI;
  const run = (args: string[]) => {
    const r = spawnSync('cargo', [...args, '-v'], { cwd: co, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.equal(r.status, 0, `cargo ${args.join(' ')} failed:\n${r.stderr}`);
    return r.stderr.split(/\r?\n/).filter((l) => /Running `.*rustc/.test(l));
  };
  // Cargo 1.99+ shell-quotes arguments containing Windows backslashes/colons (e.g. -C 'incremental=C:/...\incremental').
  const hasIncremental = (l: string) => /-C\s+['"]?incremental=/.test(l);
  const dev = run(['build']);
  const simDev = dev.find((l) => l.includes('--crate-name ffu_sim')) ?? '';
  const cliDev = dev.find((l) => l.includes('--crate-name ffu_client')) ?? '';
  assert.ok(simDev && !hasIncremental(simDev), `ffu-sim dev must stay non-incremental:\n${simDev}`);
  assert.ok(simDev.includes('-C opt-level=3'), `ffu-sim dev must keep opt-level=3:\n${simDev}`);
  assert.ok(cliDev && hasIncremental(cliDev), `ffu-client dev must be incremental:\n${cliDev}`);
  const rel = run(['build', '--release']);
  assert.ok(rel.length >= 2 && rel.every((l) => !hasIncremental(l)), `release build must stay non-incremental:\n${rel.join('\n')}`);
  const bench = run(['bench', '--no-run']);
  assert.ok(bench.length >= 1 && bench.every((l) => !hasIncremental(l)), `bench build must stay non-incremental:\n${bench.join('\n')}`);
});
