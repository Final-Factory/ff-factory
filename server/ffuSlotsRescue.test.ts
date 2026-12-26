import { NOW, GIT_ENV, git, world, target, at, own, age, github, busy } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ffuSlotMain, readSlotState, slotCheckout, slotTarget, takeSlot, releaseSlot, sweepSlots, slotsReport, runFfuSlotSweep, RESCUE_GIT_IDENTITY, RESCUE_RETRY_MS, rescueIdentity } from '../machine/ffuSlots.ts';
import { FfuSlotAutoSweep } from '../machine/ffuSlotAutoSweep.ts';

/**
 * w3764: ffu slots (freeing stale holds and rescuing a freed holder's work). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test("w6484: the daemon's report frees 2026-11-27's stale holds by itself (a finished holder's pushed slot, a stopped one's 10 uncommitted changes rescued); a live one stays, and a running holder's stale slot is left to a take", async (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  // BEAST slot4 / m5 slot1: on no open request, its work pushed
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 4 }), { branch: 'feat', remote }), 'slot1');
  // BEAST slot3: stopped, unused 255 min, 10 uncommitted changes
  assert.equal(takeSlot(at(root, 'bbbb2222', OLD, { live: ['aaaa1111', 'bbbb2222'], max: 4 }), { remote }), 'slot2');
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), `wip${i}.rs`), `// ${i}\n`);
  // a live holder working in its slot now
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live: ['aaaa1111', 'bbbb2222', 'cccc3333'], max: 4 }), { branch: 'feat', remote }), 'slot3');
  // w6495's review: a holder that still runs but is on no open request (BEAST slot4's 5493f091 ran so), writing in its slot
  assert.equal(takeSlot(at(root, 'dddd4444', NOW, { live: ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], max: 4 }), { branch: 'feat', remote }), 'slot4');
  for (const id of ['slot1', 'slot2', 'slot3']) fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  age(root, 'slot1', OLD);
  age(root, 'slot2', OLD);
  const owners = { bbbb2222: own('blocked'), cccc3333: own('active') };
  const judge = () => {
    const d = at(root, '', NOW, { live: ['cccc3333', 'dddd4444'], owners, max: 4 });
    Object.assign(d.facts!, { resumable: ['bbbb2222'] });
    return d;
  };
  const report = slotsReport(judge());
  assert.deepEqual(report.slots.map((s) => [s.id, s.stale, s.holderIs]), [['slot1', true, 'gone'], ['slot2', true, 'stopped'], ['slot3', false, 'live'], ['slot4', true, 'live']], JSON.stringify(report.slots.map((s) => s.why)));
  const holders = () => readSlotState(root).slots.map((s) => s.holder ?? '-');
  assert.deepEqual(holders(), ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], 'reading the slots frees nothing: before w6484 only a take or a hand-run sweep did');
  const logs: string[] = [];
  let mode: 'warn' | 'on' = 'warn';
  const sweep = async () => {
    const d = judge();
    const code = ffuSlotMain(['sweep'], d);
    return { ok: code === 0, out: d.said.join('') + d.out.join('') };
  };
  const auto = new FfuSlotAutoSweep({ mode: () => mode, sweep, log: (s) => void logs.push(s) });
  assert.deepEqual(await auto.onReport(report), ['slot1', 'slot2']);
  assert.deepEqual(holders(), ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], 'warn-only frees nothing');
  assert.equal(logs.filter((l) => /would free/.test(l)).length, 2);
  mode = 'on';
  assert.deepEqual(await auto.onReport(report), ['slot1', 'slot2'], logs.join('\n'));
  assert.deepEqual(holders(), ['-', '-', 'cccc3333', 'dddd4444'], 'both stale holds freed; the live one and the running stale one kept');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, 'only the stopped holder had work to save');
  assert.ok(r[0].holder === 'bbbb2222' && r[0].pushed, JSON.stringify(r[0]));
  const files = git(['ls-tree', '--name-only', r[0].branch], remote).split('\n').filter((f) => f.startsWith('wip'));
  assert.equal(files.length, 10, 'all 10 uncommitted changes are on the pushed rescue branch');
  assert.ok(logs.some((l) => l.startsWith("ffu slots: auto sweep: saved bbbb2222's work in slot2") && l.includes(`on branch ${r[0].branch}, pushed to origin`)), logs.join('\n'));
  for (const id of ['slot1', 'slot2', 'slot3']) assert.ok(fs.existsSync(path.join(slotTarget(root, id), 'debug')), `${id}'s target stays warm`);
  // The running holder writes on after the sweep; the next take that needs its slot saves that work before it resets it.
  fs.writeFileSync(path.join(slotCheckout(root, 'slot4'), 'after-sweep.rs'), '// written after the sweep\n');
  const busy = { ...owners, eeee5551: own('active'), eeee5552: own('active') };
  // The first take on feat gets released slot1; the next prefers slot4, already on feat, to slot2 and frees it.
  const taker = (h: string) => at(root, h, NOW, { live: ['cccc3333', 'dddd4444', 'eeee5551', 'eeee5552'], owners: busy, max: 4 });
  assert.equal(takeSlot(taker('eeee5551'), { branch: 'feat', remote }), 'slot1');
  assert.equal(takeSlot(taker('eeee5552'), { branch: 'feat', remote }), 'slot4');
  const saved = (readSlotState(root).rescues ?? []).find((x) => x.holder === 'dddd4444');
  assert.ok(saved?.pushed, JSON.stringify(readSlotState(root).rescues));
  assert.ok(git(['ls-tree', '--name-only', saved!.branch], remote).split('\n').includes('after-sweep.rs'), 'what the running holder wrote after the sweep is on its rescue branch');
});

test("w6484: the daemon's sweep process (runFfuSlotSweep, no session) frees a finished holder's pushed slot from cleanup-facts.json", async (t) => {
  const { root, remote } = world(t);
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { max: 3 }), { branch: 'feat', remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 3 }), { branch: 'feat', remote }), 'slot2');
  const factsFile = path.join(root, 'cleanup-facts.json');
  // aaaa1111 has gone; bbbb2222 still runs, though on no open request: the sessionless sweep leaves it to a take (w6495)
  fs.writeFileSync(factsFile, JSON.stringify({ at: new Date().toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: ['bbbb2222'], resumable: [], open: [], closed: [], owners: {}, known: ['aaaa1111', 'bbbb2222'] }));
  const r = await runFfuSlotSweep({ root, factsFile, max: 3 });
  assert.equal(r.ok, true, r.out);
  assert.match(r.out, /ffu-slot: freed slot1: held by aaaa1111, which is on no open request, and its work is pushed/);
  assert.doesNotMatch(r.out, /freed slot2/);
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), [undefined, 'bbbb2222']);
});

test('w6484: a holder that resumes after a sweep freed its slot keeps the work it wrote there: the next take rescues it first (w6510)', async (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  age(root, 'slot1', OLD);
  // aaaa1111 waits on CI, stopped past the grace: the daemon's sweep (no session) frees its pushed slot with nothing to save
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), ['slot1']);
  assert.deepEqual(readSlotState(root).rescues ?? [], []);
  // aaaa1111 resumes and goes on in its old checkout: a commit on no branch of origin, and an uncommitted file
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'committed.rs'), '// 1\n');
  git(['add', 'committed.rs'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'resumed'], wt);
  fs.writeFileSync(path.join(wt, 'uncommitted.rs'), '// 2\n');
  const listed = slotsReport(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 })).slots[0];
  assert.ok(listed.free && !listed.stale && /released; its checkout has .* saved on a rescue branch first/.test(listed.why ?? ""), listed.why ?? "");
  // another worker takes it: the work is saved under aaaa1111's name before the reset
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 }), { branch: 'feat', remote }), 'slot1');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.ok(r[0].holder === 'aaaa1111' && r[0].pushed && r[0].branch.startsWith('rescue/ffu-slot/slot1-aaaa1111-'), JSON.stringify(r[0]));
  const files = git(['ls-tree', '--name-only', r[0].branch], remote).split('\n');
  assert.ok(files.includes('committed.rs') && files.includes('uncommitted.rs'), files.join(' '));
  assert.ok(!fs.existsSync(path.join(wt, 'uncommitted.rs')), 'the checkout is reset for its new holder');
  assert.equal(readSlotState(root).slots[0].freedFrom, undefined);
});

test("w6803: the rescue commit is made as a noreply identity, not the machine's own; a push GitHub refuses is reported and tried again by a later sweep until it is on origin", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  // m5's case: the machine's own identity is a private address (here the shared clone's config, which its checkouts read).
  git(['config', 'user.email', 'someone@private.example'], path.join(root, 'ffu-sandboxes', 'repo'));
  git(['config', 'user.name', 'Some One'], path.join(root, 'ffu-sandboxes', 'repo'));
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const gh = { down: 'remote: Internal Server Error' };
  const b = github(at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } }), gh);
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && !r.pushed && /Internal Server Error/.test(r.pushError ?? ''), JSON.stringify(r));
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  assert.equal(git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', r.branch], repo), `${RESCUE_GIT_IDENTITY.name} <${RESCUE_GIT_IDENTITY.email}>|${RESCUE_GIT_IDENTITY.name} <${RESCUE_GIT_IDENTITY.email}>`, 'author and committer are the noreply identity');
  assert.match(b.said.join(''), /ffu-slot: rescue push failed: rescue\/ffu-slot\/slot1-aaaa1111-[0-9a-f]{8} \(aaaa1111's work from slot1, [0-9a-f]{8}\) is in .* only, tried again on a later sweep: remote: Internal Server Error/);
  assert.deepEqual(slotsReport(b).unpushedRescues?.map((x) => [x.branch, x.due]), [[r.branch, false]], 'the report names it; not due right after the try');

  gh.down = '';
  const early = github(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS - 1, { live: ['bbbb2222', 'cccc3333'] }), gh);
  sweepSlots(early);
  assert.equal(readSlotState(root).rescues?.[0].pushed, false, 'not tried again before RESCUE_RETRY_MS');
  assert.equal(slotsReport(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS)).unpushedRescues?.[0].due, true, 'due once RESCUE_RETRY_MS passed');
  const late = github(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS, { live: ['bbbb2222', 'cccc3333'] }), gh);
  sweepSlots(late);
  const after = readSlotState(root).rescues?.[0];
  assert.ok(after?.pushed && !after.pushError && !after.pushedAs, JSON.stringify(after));
  assert.equal(git(['show', `${r.branch}:wip.rs`], remote), '// not committed', 'the work is on origin');
  assert.match(late.said.join(''), /rescue pushed: aaaa1111's work from slot1 .* is on origin as rescue\/ffu-slot\/slot1-aaaa1111-/);
  assert.equal(slotsReport(late).unpushedRescues, undefined);
  assert.ok(git(['rev-parse', '--verify', `refs/heads/${r.branch}`], repo), 'the local branch stays');
});

test("w6803: a rescue made before the fix as a private address (m5's slot2-5a78ddd2-7e2a4052) is made again as the noreply identity on <branch>-noreply and pushed; the original stays local", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  fs.writeFileSync(path.join(wt, 'wip.rs'), '// not committed\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Some One', '-c', 'user.email=someone@private.example', 'commit', '-qm', 'ffu-slot rescue: what aaaa1111 left uncommitted in slot1 on feat (w5885)'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  const branch = `rescue/ffu-slot/slot1-aaaa1111-${sha.slice(0, 8)}`;
  // as rescueWork keeps it (w5616): made in the slot's clone, fetched into the shared clone
  git(['branch', '-f', branch, sha], wt);
  git(['fetch', '-q', '--no-tags', wt, `+refs/heads/${branch}:refs/heads/${branch}`], repo);
  git(['checkout', '-q', '--detach'], wt);
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.slots[0].freedFrom = st.slots[0].holder;
  delete st.slots[0].holder;
  st.rescues = [{ holder: 'aaaa1111', slot: 'slot1', branch, sha, from: 'feat', pushed: false, at: new Date(NOW).toISOString(), told: true }];
  fs.writeFileSync(file, JSON.stringify(st));
  const d = github(at(root, 'cccc3333', NOW + 60_000, { live: ['cccc3333'] }), { gh007: true });
  sweepSlots(d);
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r?.pushed && r.pushedAs === `${branch}-noreply`, JSON.stringify(r));
  assert.equal(git(['rev-parse', `${branch}-noreply^{tree}`], remote), git(['rev-parse', `${sha}^{tree}`], repo), 'the same work');
  assert.equal(git(['rev-parse', `${branch}-noreply^`], remote), git(['rev-parse', `${sha}^`], repo), 'on the same parent');
  assert.equal(git(['log', '-1', '--format=%ae %ce', `${branch}-noreply`], remote), `${RESCUE_GIT_IDENTITY.email} ${RESCUE_GIT_IDENTITY.email}`);
  assert.equal(git(['rev-parse', `refs/heads/${branch}`], repo), sha, 'the original stays local, unchanged');
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: remote, env: GIT_ENV }).status, 1, 'the private address never reached origin');
});

test("w6803: a refused push of someone's own commit is never rewritten: it stays unpushed and reported", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'mine.rs'), '// a worker commit\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Some One', '-c', 'user.email=someone@private.example', 'commit', '-qm', 'my own work'], wt);
  const b = github(at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } }), { gh007: true });
  takeSlot(b, { branch: 'feat', remote });
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && !r.pushed && !r.pushedAs && /GH007/.test(r.pushError ?? ''), JSON.stringify(r));
  assert.match(b.said.join(''), /rescue push failed: .*GH007/);
});

test('w6803: rescueIdentity takes the run\'s own noreply identity (a worker\'s take), else the rescue bot\'s, never a private address', () => {
  const env = (email: string) => ({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Final Factory', GIT_CONFIG_KEY_2: 'user.email', GIT_CONFIG_VALUE_2: email });
  assert.deepEqual(rescueIdentity(env('481770+bryding@users.noreply.github.com')), { name: 'Final Factory', email: '481770+bryding@users.noreply.github.com' });
  assert.deepEqual(rescueIdentity(env('someone@private.example')), { ...RESCUE_GIT_IDENTITY });
  assert.deepEqual(rescueIdentity({}), { ...RESCUE_GIT_IDENTITY }, "the daemon's sweep: no identity of its own");
  assert.match(RESCUE_GIT_IDENTITY.email, /@users\.noreply\.github\.com$/);
});

// ---- w7295: the holder is the session, not its process; a take never resets a dirty tree

test("w7295: a holder stopped on a check-in (or restarting on an FF Factory update) with its request open keeps its slot, dirty or clean, however long the stop; it resumes with its changes in place", (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  // biscuit, 2026-11-30: dfb35944 (w7254) held slot3 and stopped on a 90 min wake_me; its request stayed open (Working)
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'notes.md'), '# not committed\n');
  age(root, 'slot1', OLD);
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), [], "the daemon's sweep leaves it: before w7295 it freed it (stopped, unused 255 min)");
  const report = slotsReport(sweeper);
  assert.deepEqual(report.slots.map((s) => [s.id, s.free, s.stale]), [['slot1', false, false]], JSON.stringify(report.slots.map((s) => s.why)));
  assert.match(report.slots[0].why ?? '', /held by aaaa1111, stopped until its check-in or restart with its request open/);
  const other = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  Object.assign(other.facts!, { resumable: ['aaaa1111'] });
  assert.throws(() => takeSlot(other, { branch: 'feat', remote }), /all 1 ffu slots are held .*stopped until its check-in or restart/, "and another worker's take leaves it too");
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), ['aaaa1111']);
  // it resumes (live again) on the new code and takes its branch again: the same checkout, the change still there
  const back = at(root, 'aaaa1111', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 });
  assert.equal(takeSlot(back, { branch: 'feat', remote }), 'slot1');
  assert.equal(fs.readFileSync(path.join(slotCheckout(root, 'slot1'), 'notes.md'), 'utf8'), '# not committed\n');
  assert.deepEqual(readSlotState(root).rescues ?? [], []);
  // a waiting holder (blocked on CI or a person) still gives a slot up past the grace, its work rescued (w5885, unchanged)
  const waiting = at(root, '', NOW, { live: ['bbbb2222'], owners: { aaaa1111: own('blocked'), bbbb2222: own('active') }, max: 2 });
  Object.assign(waiting.facts!, { resumable: ['aaaa1111'] });
  age(root, 'slot1', OLD);
  assert.deepEqual(sweepSlots(waiting), ['slot1']);
  assert.equal(readSlotState(root).rescues?.[0]?.holder, 'aaaa1111');
});

test('w7295: the session a sweep freed gets its slot back as it left it, with what it wrote there since; never reset onto a rescue branch', (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  age(root, 'slot1', OLD);
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), ['slot1'], 'a waiting holder past the grace, its work pushed');
  // w7254 resumed and wrote its docs in the released checkout; the hook refused its commit, and it took its branch again
  const wt = slotCheckout(root, 'slot1');
  fs.mkdirSync(path.join(wt, 'docs'));
  fs.writeFileSync(path.join(wt, 'docs', 'G6i.md'), '# measured\n');
  fs.appendFileSync(path.join(wt, 'Cargo.toml'), '# edited\n');
  const a = at(root, 'aaaa1111', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { aaaa1111: own('active'), bbbb2222: own('active') }, max: 2 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.match(a.said.join(''), /gave you back slot1 on feat, which a sweep freed while you were stopped; its checkout is as you left it/);
  assert.equal(fs.readFileSync(path.join(wt, 'docs', 'G6i.md'), 'utf8'), '# measured\n', 'the untracked file stays');
  assert.match(fs.readFileSync(path.join(wt, 'Cargo.toml'), 'utf8'), /# edited/, 'and the uncommitted edit');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'nothing moved to a rescue branch');
  const s = readSlotState(root).slots[0];
  assert.ok(s.holder === 'aaaa1111' && s.freedFrom === undefined, JSON.stringify(s));
});

test('w7295: a take never resets a dirty released checkout: its changes become a WIP commit on a pushed rescue branch, and when that commit fails the take is refused with the tree as it was', (t) => {
  const { root, remote } = world(t);
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { max: 1 }), { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(releaseSlot(at(root, 'aaaa1111', NOW, { max: 1 })), ['slot1']);
  // written after the release (a process that went on in its old cd): before w7295 the next take's reset and clean deleted it
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'late.rs'), '// after the release\n');
  // the WIP commit fails: the take is refused, the file and the slot's state stay
  const refused = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  const real = refused.git;
  refused.git = (args, cwd, env) => (args.includes('commit') ? { code: 1, out: '', err: 'fatal: unable to write new index file' } : real(args, cwd, env));
  assert.throws(() => takeSlot(refused, { remote }), /git commit/);
  assert.equal(fs.readFileSync(path.join(wt, 'late.rs'), 'utf8'), '// after the release\n', 'refused: the checkout is untouched');
  assert.equal(readSlotState(root).slots[0].holder, undefined);
  // the commit works: saved first, then reset for the new holder
  const b = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.ok(r[0].pushed && r[0].from === 'feat', JSON.stringify(r[0]));
  assert.equal(git(['show', `${r[0].branch}:late.rs`], remote), '// after the release');
  assert.match(b.said.join(''), /saved released's work in slot1 \([0-9a-f]{8}\) on branch rescue\/ffu-slot\/slot1-released-/);
  assert.ok(!fs.existsSync(path.join(wt, 'late.rs')), 'reset only once saved');
});
