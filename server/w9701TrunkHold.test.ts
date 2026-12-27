// w9701: the pure half of a trunk-red hold and a mass merge (server/trunkHold.ts): reading a gate's build error, detecting
// a break from two branches, its clearing, which pull requests run through and which runs are cancelled. Fixtures are
// the 2026-12-17/18 Final-Factory/ffu logs (two main breaks, 41 and 11 failed gates: measured).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelPlan, detectBreak, firstBuildError, isFix, trunkHoldClears, trunkHoldTold, trunkLiftText, TRUNK_DETECT_WINDOW_MS, TRUNK_HOLD_MAX_MS, MASS_MERGE_MAX_MS, type BuildFailure } from './trunkHold.ts';
import { builtIn, repoCi, type ActionsRun } from './repoCi.ts';
import type { CiHold } from '../shared/types.ts';

const FFU = repoCi('Final-Factory/ffu')!;
const FF1 = repoCi('final-factory/finalfactory')!;
const MIN = 60_000;

// From run 50174746271's gate job (lines 174 and 899-913 of its log), as GitHub serves it: a timestamp on every line.
const RUST_LOG = [
  '2026-12-17T23:24:44.4919745Z HEAD is now at 6da86d0ce w8874: no camp body for a held spawner in the cells; ffu-headless run --ship (#2594)',
  '2026-12-17T23:24:48.1132990Z HEAD is now at 618996c48 Merge 62cbd855ec420b268c0cf10ace1a1c100603bd17 into d10df7ba70f5e2e0f17a265be00a89ef4ab289e8',
  '2026-12-17T23:28:49.0263984Z    Compiling ffu-client v0.1.0 (/opt/actions-runner/_work/ffu/ffu/crates/ffu-client)',
  '2026-12-17T23:28:52.9085487Z error: unnecessary `>= y + 1` or `x - 1 >=`',
  '2026-12-17T23:28:52.9125531Z     --> crates/ffu-sim/tests/it/waypoints.rs:1458:9',
  '2026-12-17T23:28:52.9165233Z      |',
  '2026-12-17T23:28:52.9377956Z      = note: `-D clippy::int-plus-one` implied by `-D warnings`',
  '2026-12-17T23:29:25.3236348Z error: could not compile `ffu-sim` (test "it") due to 1 previous error',
].join('\n');

test('w9701: the first build error of an ffu gate log, its file and the main it was merged onto', () => {
  const e = firstBuildError(RUST_LOG, 'rust');
  assert.deepEqual(e, {
    key: 'crates/ffu-sim/tests/it/waypoints.rs:1458:9 unnecessary `>= y + 1` or `x - 1 >=`',
    file: 'crates/ffu-sim/tests/it/waypoints.rs',
    error: 'error: unnecessary `>= y + 1` or `x - 1 >=`',
    base: 'd10df7ba70f5e2e0f17a265be00a89ef4ab289e8',
  });
  // A Windows runner's path, with an error code, and escape sequences: the same key as a Linux runner's.
  const win = firstBuildError('\x1b[1m\x1b[31merror[E0061]\x1b[0m: this method takes 7 arguments but 6 arguments were supplied\n   --> crates\\ffu-client\\src\\sound.rs:1085:17', 'rust');
  assert.equal(win?.key, 'crates/ffu-client/src/sound.rs:1085:17 [E0061] this method takes 7 arguments but 6 arguments were supplied');
  assert.equal(win?.file, 'crates/ffu-client/src/sound.rs');
  // Only cargo's summary, or a test failure: no build error.
  assert.equal(firstBuildError('error: could not compile `ffu-sim` due to 1 previous error', 'rust'), undefined);
  assert.equal(firstBuildError('test it::waypoints ... FAILED\nerror: test failed, to rerun pass `--test it`', 'rust'), undefined);
});

test('w9701: the first compile error of an FF1 gate log (Unity, C#)', () => {
  const log = 'HEAD is now at 1a2b3c4 Merge aaaaaaaa into bbbbbbbbbb\nAssets\\Scripts\\Systems\\Foo.cs(12,34): error CS0103: The name `bar` does not exist in the current context\nAssets/Scripts/Other.cs(1,1): error CS1002: ; expected';
  const e = firstBuildError(log, 'csharp');
  assert.equal(e?.file, 'Assets/Scripts/Systems/Foo.cs');
  assert.equal(e?.key, 'Assets/Scripts/Systems/Foo.cs:12:34 CS0103');
  assert.equal(e?.base, 'bbbbbbbbbb');
  // A test failure in the same step is not a build break.
  assert.equal(firstBuildError('Test Foo failed: Expected 1 but was 2', 'csharp'), undefined);
});

const T0 = Date.parse('2026-12-17T23:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const fail = (run: number, branch: string, ms: number, key = 'crates/ffu-sim/tests/it/waypoints.rs:1458:9 unnecessary', extra: Partial<BuildFailure> = {}): BuildFailure => ({
  run,
  branch,
  at: at(ms),
  key,
  file: key.split(':')[0],
  error: 'error: …',
  base: `base${run}`,
  ...extra,
});

test('w9701: a break is two branches failing the build on the same error; one branch, or two errors, is not', () => {
  const now = T0 + 30 * MIN;
  assert.equal(detectBreak([fail(1, 'w1', 0)], { now }), undefined, 'one branch: its own error');
  assert.equal(detectBreak([fail(1, 'w1', 0), fail(2, 'w1', MIN)], { now }), undefined, 'the same branch twice is still its own');
  assert.equal(detectBreak([fail(1, 'w1', 0), fail(2, 'w2', MIN, 'other.rs:1:1 x')], { now }), undefined, 'two errors');
  const b = detectBreak([fail(1, 'w1', 0), fail(2, 'w2', 29 * MIN)], { now });
  assert.deepEqual(b && { file: b.file, runs: b.runs, branches: b.branches, bases: b.bases }, { file: 'crates/ffu-sim/tests/it/waypoints.rs', runs: [1, 2], branches: ['w1', 'w2'], bases: ['base1', 'base2'] });
  // Older than the window, or before the last hold of the repo cleared: no break.
  assert.equal(detectBreak([fail(1, 'w1', 0), fail(2, 'w2', MIN)], { now: T0 + TRUNK_DETECT_WINDOW_MS + 2 * MIN }), undefined);
  assert.equal(detectBreak([fail(1, 'w1', 0), fail(2, 'w2', MIN)], { now, since: at(MIN) }), undefined);
  // The newest of two breaks is held.
  const two = detectBreak([fail(1, 'w1', 0), fail(2, 'w2', MIN), fail(3, 'w3', 5 * MIN, 'sound.rs:1:1 E'), fail(4, 'w4', 6 * MIN, 'sound.rs:1:1 E')], { now });
  assert.equal(two?.file, 'sound.rs');
});

test("w9701: FF1's own master run failing to compile is a break by itself, while it is master's newest", () => {
  const now = T0 + 10 * MIN;
  const own = fail(9, 'master', 0, 'Assets/Foo.cs:1:1 CS0103', { trunk: true });
  assert.equal(detectBreak([own], { now, newestTrunk: { run: 9, failed: true } })?.file, 'Assets/Foo.cs');
  assert.equal(detectBreak([own], { now, newestTrunk: { run: 10, failed: false } }), undefined, 'a later green master run');
});

const hold = (over: Partial<CiHold> = {}): CiHold => ({
  id: 'trunk-ffu-1',
  repo: FFU.repo,
  prs: [],
  why: 'main does not build',
  by: 'FF Factory',
  at: at(0),
  kind: 'trunk-red',
  trunk: { key: 'crates/ffu-sim/tests/it/waypoints.rs:1458:9 x', file: 'crates/ffu-sim/tests/it/waypoints.rs', error: 'e', bases: ['d10df7ba70'], runs: [1, 2], branches: ['a', 'b'] },
  ...over,
});

test('w9701: a trunk-red hold clears when main changes the broken file, main goes green, or it lapses; not on other changes', () => {
  const h = hold();
  assert.equal(trunkHoldClears(h, { now: T0 + 30 * MIN, changedSinceBase: ['crates/ffu-sim/src/lib.rs'] }), undefined);
  // 068533b85 (#2656, 00:31:42Z) changed waypoints.rs: the break's fix.
  assert.match(trunkHoldClears(h, { now: T0 + 92 * MIN, changedSinceBase: ['crates/ffu-sim/tests/it/waypoints.rs'], tip: '068533b85abc' }) ?? '', /changed crates\/ffu-sim\/tests\/it\/waypoints\.rs since the break \(now at 068533b85a/);
  // A green main run from before the hold says nothing; one after clears it.
  const runs = (ms: number, conclusion: string): ActionsRun[] => [{ id: 7, conclusion, created_at: at(ms), path: '.github/workflows/ci.yml' }];
  assert.equal(trunkHoldClears(h, { now: T0 + 30 * MIN, trunkRuns: runs(-MIN, 'success') }), undefined);
  assert.equal(trunkHoldClears(h, { now: T0 + 30 * MIN, trunkRuns: runs(MIN, 'failure') }), undefined);
  assert.match(trunkHoldClears(h, { now: T0 + 30 * MIN, trunkRuns: runs(MIN, 'success') }) ?? '', /own CI passed .*ci\.yml run 7/);
  assert.match(trunkHoldClears(h, { now: T0 + TRUNK_HOLD_MAX_MS }) ?? '', /lapsed after 6 h/);
  // main's batch that built and linted but failed its GPU tests (run 50193127349, 00:31Z) says main builds again.
  assert.match(trunkHoldClears(h, { now: T0 + 30 * MIN, built: { id: 50193127349, created_at: at(MIN), path: '.github/workflows/ci.yml' } }) ?? '', /builds and lints again \(ci\.yml run 50193127349\)/);
  assert.equal(trunkHoldClears(h, { now: T0 + 30 * MIN, built: { id: 1, created_at: at(-MIN) } }), undefined);
});

test("w9701: a trunk run builds when every check job's test build (clippy inside) passed, whatever its tests did", () => {
  const step = (name: string, conclusion: string) => ({ name, conclusion });
  const build = 'Run tools/ci-runners/build_gate.sh cargo test --workspace --all-features --locked --lib --bins --tests --no-run';
  const tests = 'Run tools/ci-runners/build_gate.sh --need 6 ./tools/check_temp_leaks.sh python3 tools/run_tests_parallel.py --only ffu-render';
  const job = (id: number, name: string, b: string) => ({ id, name, steps: [step(build, b), step(tests, b === 'success' ? 'failure' : 'skipped')] });
  assert.equal(builtIn(FFU, [job(1, 'check (Linux)', 'success'), job(2, 'check (Windows)', 'success'), job(3, 'check-oracle', 'failure')]), true);
  assert.equal(builtIn(FFU, [job(1, 'check (Linux)', 'success'), job(2, 'check (Windows)', 'failure')]), false);
  assert.equal(builtIn(FFU, [job(3, 'gate', 'success')]), false, 'no check job: nothing said');
  assert.equal(builtIn(FF1, [{ id: 4, name: 'Test in editmode', steps: [step('Activate Unity and run tests', 'success')] }]), true);
});

test('w9701: a mass merge holds while it merges; clears on a green trunk check after it merged, its holder closing, or lapsing', () => {
  const m = hold({ id: 'w9800.h1', kind: 'mass-merge', trunk: undefined, by: 'lothsahn', why: '150 PRs waiting', phase: 'merging' });
  const green: ActionsRun[] = [{ id: 8, conclusion: 'success', created_at: at(50 * MIN), path: '.github/workflows/ci.yml' }];
  assert.equal(trunkHoldClears(m, { now: T0 + 60 * MIN, trunkRuns: green }), undefined, 'still merging: a green run says nothing');
  const checking = { ...m, phase: 'checking' as const, mergedAt: at(55 * MIN) };
  assert.equal(trunkHoldClears(checking, { now: T0 + 60 * MIN, trunkRuns: green }), undefined, 'green from before the batch ended');
  assert.match(trunkHoldClears(checking, { now: T0 + 90 * MIN, trunkRuns: [{ ...green[0], id: 9, created_at: at(56 * MIN) }] }) ?? '', /check after the mass merge passed \(run 9/);
  assert.match(trunkHoldClears(m, { now: T0 + MIN }, false) ?? '', /batch request it was set on closed/);
  assert.match(trunkHoldClears(m, { now: T0 + MASS_MERGE_MAX_MS }) ?? '', /lapsed/);
});

test('w9701: the fix runs through: a PR that changes the broken file, or is marked fixes-trunk', () => {
  const b = hold().trunk!;
  assert.equal(isFix(b, { files: ['crates/ffu-sim/tests/it/waypoints.rs'] }), true);
  assert.equal(isFix(b, { files: ['crates/ffu-sim/src/lib.rs'], labels: ['Fixes-Trunk'] }), true);
  assert.equal(isFix(b, { files: [], title: 'w9674: [fixes-trunk] revert #2627' }), true);
  assert.equal(isFix(b, { files: ['crates/ffu-sim/src/lib.rs'], title: 'w1: something' }), false);
});

const run = (id: number, over: Partial<ActionsRun>): ActionsRun => ({ id, status: 'queued', event: 'pull_request', path: '.github/workflows/ci.yml', head_branch: `b${id}`, created_at: at(10 * MIN), pull_requests: [{ number: 2000 + id }], ...over });

test("w9701: a hold cancels PR gate runs (queued and running) but the fix's and the hold's own; never main's, a tag's or a release's", () => {
  const runs: ActionsRun[] = [
    run(1, {}),
    run(2, { status: 'in_progress' }),
    run(3, {}), // the fix
    run(4, { status: 'completed', conclusion: 'failure' }),
    run(5, { event: 'push', head_branch: 'main', pull_requests: [] }),
    run(6, { event: 'push', head_branch: 'v1.2.3', pull_requests: [] }),
    run(7, { event: 'workflow_dispatch', head_branch: 'main', pull_requests: [] }),
    run(8, { path: '.github/workflows/release.yml', event: 'push', head_branch: 'release', pull_requests: [] }),
    run(9, { path: '.github/workflows/docs.yml' }), // not the gate workflow
    run(10, { pull_requests: [] }), // a fork's: held like any other
  ];
  const plan = cancelPlan(hold(), FFU, runs, (pr) => pr === 2003);
  assert.deepEqual(plan.pr.map((r) => r.id), [1, 2, 10]);
  assert.deepEqual(plan.trunk, [], 'a trunk-red hold never cancels a main run');
  // A run queued before the first one seen failing on the break may be on the trunk before it: it runs on.
  const h = hold();
  h.trunk!.since = at(5 * MIN);
  assert.deepEqual(cancelPlan(h, FFU, [run(11, { created_at: at(4 * MIN) }), run(12, { created_at: at(5 * MIN) })], () => false).pr.map((r) => r.id), [12]);
  // A mass merge while it merges also coalesces main's own runs of its trunk workflows started after it began (not the release's).
  const mm = hold({ kind: 'mass-merge', phase: 'merging', trunk: undefined });
  assert.deepEqual(cancelPlan(mm, FFU, [...runs, run(11, { event: 'push', head_branch: 'main', created_at: at(-MIN), pull_requests: [] })], () => false).trunk.map((r) => r.id), [5, 7]);
  assert.deepEqual(cancelPlan({ ...mm, phase: 'checking' }, FFU, runs, () => false).trunk, [], 'its one check after the merge is never cancelled');
  // FF1: master and main.yml.
  const ff1 = runs.map((r) => ({ ...r, path: r.path?.replace('ci.yml', 'main.yml'), head_branch: r.head_branch === 'main' ? 'master' : r.head_branch }));
  assert.deepEqual(cancelPlan({ ...mm, repo: FF1.repo }, FF1, ff1, () => false).trunk.map((r) => r.id), [5, 7]);
});

test('w9701: what a held worker is told, and woken with: no re-runs, then ff-pr push --merge-base once', () => {
  const h = hold();
  const told = trunkHoldTold(h, 'w5', ['Final-Factory/ffu#2601'], 'main');
  assert.match(told, /does not build/);
  assert.match(told, /Do not re-run, re-push/);
  assert.match(told, /never held/);
  const lift = trunkLiftText({ ...h, cleared: { at: at(90 * MIN), why: 'main changed waypoints.rs' } }, 'main');
  assert.match(lift, /ff-pr push --merge-base/);
  assert.match(lift, /do not re-run them/);
  assert.match(lift, /main changed waypoints\.rs/);
});
