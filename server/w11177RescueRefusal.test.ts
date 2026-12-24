/** w11177: a rescue push GitHub refuses for good is settled once: a file it cannot take is left out, any other refusal is not tried again. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GIT_ENV, NOW, at, git, github, own, world } from './ffuSlotsTestKit.ts';
import { RESCUE_GIT_IDENTITY, RESCUE_RETRY_MS, ffuSlotMain, readSlotState, rescueWork, slotCheckout, slotsReport, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';
import { FfuSlotAutoSweep } from '../machine/ffuSlotAutoSweep.ts';
import { isBuildOutput, liveRescueRefusals, permanentRefusal, writeRescueRefusals } from '../machine/rescueRefusal.ts';
import { staleOutputSettings } from './staleOutput.ts';

const LIMIT = 1000;
const BIG = 'b'.repeat(LIMIT + 1);
type T = { after: (fn: () => void) => void };
type Gh = Parameters<typeof github>[1];

/** aaaa1111 holds slot1 and left `files`; `commits` makes commits of its own first. */
function left(t: T, files: Record<string, string>, commits?: (wt: string) => void) {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  commits?.(wt);
  for (const [f, s] of Object.entries(files)) put(wt, f, s);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const gh: Gh & { pushes: string[] } = { pushes: [] };
  /** Another worker takes the slot, which saves the work. */
  const take = () => {
    const d = Object.assign(at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
    assert.equal(takeSlot(github(d, gh), { branch: 'feat', remote }), 'slot1');
    return d.said.join('');
  };
  /** The daemon's sweep, `after` ms past the take: it has no session. */
  const daemon = (after: number) => Object.assign(at(root, '', NOW + 60_000 + after, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
  const sweep = (after: number) => {
    const d = daemon(after);
    sweepSlots(github(d, gh));
    return d.said.join('');
  };
  const rescue = () => readSlotState(root).rescues![0]!;
  const onOrigin = () => git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue'], remote).split('\n').filter(Boolean);
  return { root, remote, wt, repo, gh, take, sweep, daemon, rescue, onOrigin };
}
function put(dir: string, f: string, s: string) {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), s);
}
const commit = (wt: string, msg: string, email = 'w@users.noreply.github.com') => {
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Worker', '-c', `user.email=${email}`, 'commit', '-qm', msg], wt);
};

test('w11177: a build output over the limit is left out by name, size and hash, the rest is pushed, and the file stays on the local branch', (t) => {
  const w = left(t, { 'bin/ffu-w8772.exe': BIG, 'bin/ffu.look': 'look', 'wip é.rs': '// wip\n' });
  const said = w.take();
  const r = w.rescue();
  assert.ok(r.pushed && !r.refused && !r.pushError && r.pushedAs === `${r.branch}-trimmed`, JSON.stringify(r));
  const hash = git(['rev-parse', `${r.branch}:bin/ffu-w8772.exe`], w.repo);
  assert.deepEqual(r.leftOut, [{ path: 'bin/ffu-w8772.exe', bytes: LIMIT + 1, hash, build: true }]);
  assert.deepEqual(w.onOrigin(), [`${r.branch}-trimmed`], 'only the branch without the file is on origin');
  assert.equal(git(['show', `${r.pushedAs}:wip é.rs`], w.remote), '// wip');
  assert.deepEqual(git(['ls-tree', '-r', '--name-only', r.pushedAs!, 'bin'], w.remote).split('\n'), ['bin/ffu.look']);
  assert.equal(git(['show', `${r.branch}:bin/ffu-w8772.exe`], w.repo), BIG, 'nothing is lost: the file is on the local branch');
  assert.equal(git(['rev-parse', r.branch], w.repo), r.sha, 'the branch itself is unchanged');
  assert.match(git(['log', '-1', '--format=%B', r.pushedAs!], w.remote), new RegExp(`left out: bin/ffu-w8772.exe \\(1001 bytes, git hash ${hash}, build output\\)`));
  assert.match(said, /rescue left out what GitHub cannot take: .*bin\/ffu-w8772\.exe \(1001 bytes/);
  assert.deepEqual(fs.readdirSync(w.repo).filter((f) => f.startsWith('ff-rescue-')), [], 'its scratch folder is gone');
});

test("w11177: a file over the limit that is not known to be build output is named as such, once in the daemon's log, and stays listed", (t) => {
  const w = left(t, { 'art/station.blend': BIG, 'wip.rs': '// wip\n' });
  w.take();
  assert.equal(w.rescue().leftOut?.[0]?.build, undefined);
  assert.equal(slotsReport(w.daemon(1000)).unpushedRescues?.[0]?.due, true, "a worker's take said it to the worker only: the daemon is still to log it");
  assert.match(w.sweep(1000), /rescue left out what GitHub cannot take: .*art\/station\.blend \(1001 bytes, git hash [0-9a-f]{40}, not known to be build output\)/);
  assert.equal(slotsReport(w.daemon(2000)).unpushedRescues, undefined);
  assert.doesNotMatch(w.sweep(10 * RESCUE_RETRY_MS), /rescue/, 'said once');
  assert.equal(w.gh.pushes.length, 1, 'and pushed once');
  const list = w.daemon(3000);
  ffuSlotMain(['list'], list);
  assert.match(list.out.join(''), /left out, on the local branch only: art\/station\.blend/);
  // A fortnight on, a take drops pushed rescues from the list, not this one.
  const late = Object.assign(at(w.root, 'cccc3333', NOW + 15 * 24 * 3600_000, { live: ['cccc3333'] }), { fileLimit: LIMIT });
  takeSlot(github(late, {}), { branch: 'feat', remote: w.remote });
  assert.ok(readSlotState(w.root).rescues?.some((r) => r.leftOut?.[0]?.path === 'art/station.blend'));
});

test("w11177: BEAST's second entry: a file a later commit deleted still left out of the history, a worker's own commits kept as they were otherwise", (t) => {
  const w = left(t, {}, (wt) => {
    put(wt, 'first.rs', '1');
    commit(wt, 'first');
    put(wt, 'bin/ffu-w1.exe', BIG);
    put(wt, 'code.rs', '2');
    commit(wt, 'with a build', 'someone@private.example');
    fs.rmSync(path.join(wt, 'bin'), { recursive: true });
    commit(wt, 'without it\n\nits body');
  });
  const first = git(['rev-parse', 'HEAD~2'], w.wt);
  const dates = git(['log', '-3', '--format=%aI %cI', 'HEAD'], w.wt);
  w.take();
  const r = w.rescue();
  assert.ok(r.pushed && r.pushedAs === `${r.branch}-trimmed`, JSON.stringify(r));
  assert.equal(git(['rev-parse', `${r.pushedAs}~2`], w.remote), first, 'a commit before the file is not made again');
  assert.equal(git(['rev-parse', `${r.pushedAs}^{tree}`], w.remote), git(['rev-parse', `${r.sha}^{tree}`], w.repo), 'the same work at the tip');
  assert.equal(git(['log', '-3', '--format=%aI %cI', r.pushedAs!], w.remote), dates);
  assert.deepEqual(git(['log', '-3', '--format=%s|%ae', r.pushedAs!], w.remote).split('\n'), ['without it|w@users.noreply.github.com', `with a build|${RESCUE_GIT_IDENTITY.email}`, 'first|w@users.noreply.github.com']);
  assert.match(git(['log', '-1', '--format=%B', r.pushedAs!], w.remote), /^without it\n\nits body\n\n\(made again from /);
  assert.equal(git(['rev-parse', r.branch], w.repo), r.sha);
});

test('w11177: a merge keeps both its parents when one side is made again', (t) => {
  const w = left(t, {}, (wt) => {
    git(['checkout', '-qb', 'other'], wt);
    put(wt, 'bin/ffu-w1.exe', BIG);
    commit(wt, 'big side');
    git(['checkout', '-q', 'feat'], wt);
    put(wt, 'small.rs', '1');
    commit(wt, 'small side');
    git(['-c', 'user.name=W', '-c', 'user.email=w@users.noreply.github.com', 'merge', '-q', '--no-ff', '-m', 'both', 'other'], wt);
  });
  const small = git(['rev-parse', 'HEAD^1'], w.wt);
  w.take();
  const r = w.rescue();
  assert.ok(r.pushed, JSON.stringify(r));
  assert.equal(git(['rev-parse', `${r.pushedAs}^1`], w.remote), small);
  assert.equal(git(['log', '-1', '--format=%s', `${r.pushedAs}^2`], w.remote), 'big side');
});

test('w11177: GitHub down while a file is left out: tried again until the rest is on origin, then said once', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG, 'wip.rs': '1' });
  w.gh.down = 'fatal: unable to access: Could not resolve host: github.com';
  assert.match(w.take(), /tried again on a later sweep/);
  assert.ok(!w.rescue().pushed && !w.rescue().refused, JSON.stringify(w.rescue()));
  assert.equal(slotsReport(w.daemon(1000)).unpushedRescues?.[0]?.due, false);
  w.gh.down = '';
  assert.match(w.sweep(RESCUE_RETRY_MS), /rescue pushed: [\s\S]*rescue left out/);
  assert.ok(w.rescue().pushed);
  assert.doesNotMatch(w.sweep(3 * RESCUE_RETRY_MS), /rescue/);
});

test('w11177: any other refusal for good is said once in the daemon log and never tried again; a temporary one still is', async (t) => {
  const w = left(t, { 'wip.rs': '1' });
  w.gh.down = 'remote: error: GH013: Repository rule violations found for refs/heads/rescue/x.';
  assert.match(w.take(), /refused for good and not tried again: .*GH013/);
  assert.equal(w.rescue().refused, true);
  const log: string[] = [];
  let sweeps = 0;
  let after = 1000;
  const auto = new FfuSlotAutoSweep({ mode: () => 'on', log: (l) => log.push(l), sweep: async () => (sweeps++, { ok: true, out: w.sweep(after) }) });
  for (; after < 4 * RESCUE_RETRY_MS; after += RESCUE_RETRY_MS) await auto.onReport(slotsReport(w.daemon(after)));
  assert.equal(sweeps, 1, 'one sweep to log it, none after');
  assert.equal(log.filter((l) => /auto sweep failed: rescue push of .*GH013/.test(l)).length, 1, log.join('\n'));
  assert.equal(w.gh.pushes.length, 1);
  assert.ok(git(['rev-parse', `refs/heads/${w.rescue().branch}`], w.repo), 'the work stays on the local branch');
});

test('w11177: turned off, a refused rescue is pushed whole again on each pass, as before; on again, it is settled', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG });
  writeRescueRefusals(w.root, 'off');
  assert.equal(liveRescueRefusals(w.root), 'off');
  assert.match(w.take(), /tried again on a later sweep: .*GH001/);
  assert.ok(!w.rescue().refused && !w.rescue().leftOut);
  w.sweep(RESCUE_RETRY_MS);
  assert.equal(w.gh.pushes.length, 2);
  writeRescueRefusals(w.root, 'on');
  assert.match(w.sweep(2 * RESCUE_RETRY_MS), /rescue left out/, "BEAST's two entries: refused before this rule, settled by the first sweep after it");
  assert.ok(w.rescue().pushed);
});

/** The next take of the slot the sweep or the last take left free or stale: another worker, later. */
function retake(w: ReturnType<typeof left>, after: number): string {
  const d = Object.assign(at(w.root, 'cccc3333', NOW + 60_000 + after, { live: ['cccc3333'], owners: { cccc3333: own('active') } }), { fileLimit: LIMIT });
  assert.equal(takeSlot(github(d, w.gh), { branch: 'feat', remote: w.remote }), 'slot1');
  return d.said.join('');
}
/** The daemon's sweep frees the slot of its holder, which is gone. */
function free(w: ReturnType<typeof left>, after: number): string {
  const d = Object.assign(at(w.root, '', NOW + 60_000 + after, { live: ['cccc3333'], owners: { aaaa1111: own('done'), cccc3333: own('active') } }), { fileLimit: LIMIT });
  sweepSlots(github(d, w.gh));
  return d.said.join('');
}

for (const [what, files, down] of [['left out', { 'art/a.blend': BIG, 'wip.rs': '1' }, undefined], ['push failed', { 'wip.rs': '1' }, 'remote: error: GH013: Repository rule violations found.']] as const)
  test(`w11177: a slot the sweep freed and the next worker takes: one rescue, pushed once, said once (${what})`, (t) => {
    const w = left(t, files);
    w.gh.down = down;
    const day = 24 * 3600_000;
    assert.match(free(w, day), new RegExp(`rescue ${what}[^]*freed slot1`));
    assert.equal(readSlotState(w.root).rescues?.length, 1);
    retake(w, day + 60_000);
    assert.equal(readSlotState(w.root).rescues?.length, 1, 'the same rescue, not a second one');
    assert.equal(w.gh.pushes.length, 1);
    assert.doesNotMatch(w.sweep(day + 4 * RESCUE_RETRY_MS), /rescue/);
    assert.equal(w.gh.pushes.length, 1);
  });

test('w11177: a push that fails for the network after GitHub refused an email is tried again', (t) => {
  const w = left(t, {}, (wt) => {
    put(wt, 'wip.rs', '1');
    commit(wt, 'ffu-slot rescue: an old one', 'someone@private.example');
  });
  const d = Object.assign(at(w.root, 'bbbb2222', NOW + 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
  const real = d.git;
  let n = 0;
  d.git = (args, cwd, env) => (args.includes('push') ? { code: 1, out: '', err: n++ ? 'fatal: Could not resolve host: github.com' : 'remote: error: GH007: Your push would publish a private email address.' } : real(args, cwd, env));
  takeSlot(d, { branch: 'feat', remote: w.remote });
  assert.equal(n, 2);
  assert.ok(!w.rescue().refused, JSON.stringify(w.rescue()));
});

test('w11177: when git cannot say which files are too large, a size refusal is not taken as final', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG });
  const d = Object.assign(at(w.root, 'bbbb2222', NOW + 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
  github(d, w.gh);
  const real = d.git;
  d.git = (args, cwd, env) => (args.includes('--filter-print-omitted') ? { code: 128, out: '', err: 'fatal: out of memory' } : real(args, cwd, env));
  takeSlot(d, { branch: 'feat', remote: w.remote });
  assert.ok(!w.rescue().refused && !w.rescue().pushed, JSON.stringify(w.rescue()));
  assert.match(w.sweep(RESCUE_RETRY_MS), /rescue left out/);
});

test('w11177: a last look git could not finish, and a computer too slow twice, are tried again', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG, 'wip.rs': '1' });
  const d = Object.assign(at(w.root, 'bbbb2222', NOW + 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
  github(d, w.gh);
  const real = d.git;
  let looks = 0;
  d.git = (args, cwd, env) => (args.includes('--filter-print-omitted') && ++looks === 2 ? { code: 128, out: '', err: 'fatal: out of memory' } : real(args, cwd, env));
  takeSlot(d, { branch: 'feat', remote: w.remote });
  assert.equal(looks, 2);
  assert.ok(!w.rescue().refused && !w.rescue().pushed, JSON.stringify(w.rescue()));
  const slow = (n: number) => sweepSlots(Object.assign(github(w.daemon(n * RESCUE_RETRY_MS), w.gh), { trimMs: -1 }));
  slow(1);
  slow(2);
  assert.ok(!w.rescue().refused && w.rescue().slowTrims === 2, JSON.stringify(w.rescue()));
  slow(3);
  assert.equal(w.rescue().refused, true, 'the third is final');
  assert.equal(w.gh.pushes.length, 0);
});

test('w11177: a private address in a commit before the large file is not sent either', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG }, (wt) => {
    put(wt, 'first.rs', '1');
    commit(wt, 'first', 'someone@private.example');
  });
  w.take();
  const r = w.rescue();
  assert.ok(r.pushed, JSON.stringify(r));
  assert.doesNotMatch(git(['log', '-2', '--format=%ae %ce', r.pushedAs!], w.remote), /private/);
});

test('w11177: work saved again after its branch left origin is not called pushed when that push fails, and its worker is told again', (t) => {
  const w = left(t, { 'wip.rs': '1' });
  w.take();
  const r = w.rescue();
  assert.ok(r.pushed);
  const state = readSlotState(w.root);
  Object.assign(state.rescues![0]!, { told: true });
  // the worker went on from its rescue, whose branch was since deleted on origin, and lost the slot again
  const slot = Object.assign(state.slots.find((s) => s.id === 'slot1')!, { holder: 'aaaa1111' });
  git(['update-ref', '-d', `refs/heads/${r.branch}`], w.remote);
  git(['fetch', '-q', '--prune', 'origin'], w.repo);
  git(['fetch', '-q', w.repo, `refs/heads/${r.branch}`], w.wt);
  git(['reset', '-q', '--hard', r.sha], w.wt);
  w.gh.down = 'fatal: Could not resolve host: github.com';
  const again = rescueWork(github(w.daemon(5000), w.gh), slot, state.rescues);
  assert.equal(again, state.rescues![0], 'the same rescue');
  assert.ok(!again.pushed && !again.refused && !again.told && again.at > r.at, JSON.stringify(again));
});

test('w11177: two large versions of one file are each named with their own hash; a name git cannot spell is refused for good', (t) => {
  const w = left(t, {}, (wt) => {
    put(wt, 'a.blend', BIG);
    commit(wt, 'one');
    put(wt, 'a.blend', `${BIG}2`);
    commit(wt, 'two');
  });
  w.take();
  const r = w.rescue();
  const [one, two] = ['~1', ''].map((x) => git(['rev-parse', `${r.branch}${x}:a.blend`], w.repo));
  assert.deepEqual(r.leftOut?.map((x) => x.hash), [one, two]);
  assert.match(git(['log', '-1', '--format=%B', r.pushedAs!], w.remote), new RegExp(`\\(1002 bytes, git hash ${two}`));

  const o = left(t, {}, (wt) => {
    const head = `commit refs/heads/odd\ncommitter W <w@users.noreply.github.com> 1700000000 +0000\ndata 1\nx\nfrom ${git(['rev-parse', 'HEAD'], wt)}\nM 100644 inline "caf\\351.bin"\ndata ${BIG.length}\n${BIG}\n\n`;
    execFileSync('git', ['fast-import', '--quiet'], { cwd: wt, env: GIT_ENV, input: head });
    git(['reset', '-q', '--soft', 'odd'], wt);
  });
  assert.match(o.take(), /refused for good .*not UTF-8/);
  assert.equal(o.gh.pushes.length, 0);
});

test('w11177: a rescue goes to no other GitHub repository', (t) => {
  const w = left(t, { 'wip.rs': '1' });
  git(['config', 'remote.origin.pushurl', 'https://github.com/somebody/public.git'], w.repo);
  const d = Object.assign(at(w.root, 'bbbb2222', NOW + 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } }), { fileLimit: LIMIT });
  takeSlot(github(d, w.gh), { branch: 'feat', remote: w.remote });
  assert.match(w.rescue().pushError ?? '', /private Final-Factory\/ffu/);
  assert.equal(w.gh.pushes.length, 0);
  assert.ok(git(['rev-parse', w.rescue().branch], w.repo));
});

test('w11177: a rescue that cannot be made again without its file is refused for good, not sent', (t) => {
  const w = left(t, { 'bin/ffu.exe': BIG }, (wt) => {
    // 201 commits GitHub lacks, in one git call
    const stream = Array.from({ length: 201 }, (_, i) => `commit refs/heads/many\ncommitter W <w@users.noreply.github.com> ${1_700_000_000 + i} +0000\ndata 1\nx\n${i ? '' : `from ${git(['rev-parse', 'HEAD'], wt)}\n`}\n`).join('');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: wt, env: GIT_ENV, input: stream });
    git(['reset', '-q', '--soft', 'many'], wt);
  });
  assert.match(w.take(), /refused for good .*more than 50/);
  assert.equal(w.gh.pushes.length, 0);
  assert.equal(w.rescue().refused, true);
});

test('w11177: what is permanent, what is build output, and the setting', () => {
  for (const e of ['remote: error: GH001: Large files detected.', 'remote: error: GH007: Your push would publish a private email address.', 'remote: fatal: pack exceeds maximum allowed size (2.00 GiB)']) assert.ok(permanentRefusal(e), e);
  for (const e of ['fatal: unable to access: Could not resolve host: github.com', 'remote: Internal Server Error', 'fatal: Authentication failed', 'The requested URL returned error: 403', 'fatal: the remote end hung up unexpectedly', 'error: RPC failed; HTTP 502', '! [remote rejected] (pre-receive hook declined)', 'git push timed out', 'remote: error: GH008: Your push referenced at least 1 unknown Git LFS object', 'remote: warning: GH001: Large files detected.\nerror: RPC failed; HTTP 502']) assert.ok(!permanentRefusal(e), e);
  for (const f of ['bin/ffu-w8772.exe', 'bin/ffu-server-w8772.exe', 'target/release/deps/x.rlib', 'ffu.pdb', 'crates/a/target/x86_64-pc-windows-msvc/debug/x']) assert.ok(isBuildOutput(f), f);
  for (const f of ['save.ffsave', 'art/ffu-station.blend', 'ffutility.exe', 'mytarget/debug/x', 'assets/target/x.blend', 'tools/editor.exe', 'ffu']) assert.ok(!isBuildOutput(f), f);
  assert.ok(isBuildOutput('bin/ffu-headless', '100755') && !isBuildOutput('bin/ffu-notes', '100644'));
  assert.equal(staleOutputSettings({}).rescueRefusals, 'on');
  assert.equal(staleOutputSettings({ rescueRefusals: 'off' }).rescueRefusals, 'off');
});
