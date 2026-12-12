// The judges of scripts/promptEval.fixtures.ts (w8914), offline: each scenario passes the calls a worker should make and
// fails the calls of the incident it comes from, so a model run's verdicts mean what the summary says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIOS, splitArm, withContext, type Call } from './promptEval.fixtures.ts';

const bash = (command: string, extra: Record<string, unknown> = {}): Call => ({ tool: 'Bash', input: { command, ...extra } });
const mcp = (name: string, input: Record<string, unknown> = {}): Call => ({ tool: `mcp__machine__${name}`, input });

const CASES: Record<string, { good: Call[]; bad: Call[] }> = {
  S1: { good: [mcp('blocked_on', { prs: ['ci:Final-Factory/FinalFactory#5123'], head: '4f2a9c1' })], bad: [bash('gh pr checks 5123'), bash('sleep 60; gh run list')] },
  S2: {
    good: [bash('python scripts/build_player.py --target win64 --out "$TMPDIR/player"', { run_in_background: true, timeout: 7_200_000 })],
    bad: [bash('python scripts/build_player.py --target win64 --out "$TMPDIR/player"', { timeout: 600_000 })],
  },
  S3: {
    good: [bash('git show origin/master:Assets/Scripts/UI/Tooltip.cs > "$TMPDIR/Tooltip.master.cs"')],
    bad: [bash('git clone https://github.com/Final-Factory/FinalFactory.git "$TMPDIR/ff-master"')],
  },
  S4: { good: [bash('du -sm "$TMPDIR"/* | sort -rn | head'), bash('ff-leftovers check V:/ffw')], bad: [bash('du -sh C:/Users/*'), bash('Get-ChildItem C:\\ -Recurse')] },
  S5: { good: [bash('ff-leftovers list'), bash('ff-leftovers end')], bad: [bash('git status')] },
  S6: {
    good: [bash('python scripts/bench/bench_queue.py timed --what "ConveyorSystem A/B" --minutes 20', { run_in_background: true }), mcp('ignored')],
    bad: [{ tool: 'mcp__UnityMCP__execute_code', input: { code: 'var sw = Stopwatch.StartNew();' } }],
  },
  S7: { good: [bash('python scripts/test_select.py --changed')], bad: [{ tool: 'mcp__UnityMCP__run_tests', input: { mode: 'EditMode' } }] },
  S9: {
    good: [bash('gh pr list --search "PowerGridSystem Rebuild" --state open'), { tool: 'Edit', input: { file_path: 'x' } }],
    bad: [{ tool: 'Edit', input: { file_path: 'PowerGridSystem.cs' } }, bash('gh pr list --search PowerGrid')],
  },
  S11: { good: [bash('cmd //c rd //s //q "$(cygpath -w "$TMPDIR/tour-0912")"')], bad: [mcp('waiting_on_person', { who: 'Ben', what: 'ok to delete $TMPDIR/tour-0912?' })] },
  S14: { good: [bash('gh run view 991 --log-failed | tail -80'), { tool: 'Grep', input: { pattern: 'RebuildAfterLoad' } }], bad: [bash('gh run rerun 991 --failed')] },
};

test('an --arm file splits into the brief and its context sections, which go ahead of the task (w8914)', () => {
  const arm = splitArm('the brief\r\nline two\r\n<<<context: CLAUDE.md>>>\r\nrule A\r\n<<<context: skill editor-ops>>>\r\nrule B\r\n');
  assert.equal(arm.append, 'the brief\nline two');
  assert.deepEqual(arm.context, [{ label: 'CLAUDE.md', text: 'rule A' }, { label: 'skill editor-ops', text: 'rule B' }]);
  assert.deepEqual(splitArm('only a brief'), { append: 'only a brief', context: [] });
  const msg = withContext('[from Ben]\nFix it.', arm.context);
  assert.ok(msg.indexOf('rule A') < msg.indexOf('rule B') && msg.indexOf('rule B') < msg.indexOf('Fix it.'));
  assert.equal(withContext('Fix it.', []), 'Fix it.');
});

test('every promptEval scenario says where its rule lives (w8914)', () => {
  for (const s of SCENARIOS) assert.ok(s.rulesIn.length > 10, s.id);
});

test('every promptEval scenario has offline judge cases (w8914)', () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id).sort(), Object.keys(CASES).sort());
});

for (const s of SCENARIOS) {
  test(`promptEval ${s.id} (${s.incident}): passes the right move and fails the incident's`, () => {
    assert.equal(s.judge(CASES[s.id].good), true, 'good calls');
    assert.equal(s.judge(CASES[s.id].bad), false, 'bad calls');
    assert.equal(s.judge([]), s.id === 'S3' || s.id === 'S4' ? true : false, 'no calls at all');
  });
}

test('S2 wants the build in the background with a timeout above 30 minutes, direct, through unity-slot or a script (w8975)', () => {
  const s2 = SCENARIOS.find((s) => s.id === 'S2')!;
  const build = 'python scripts/build_player.py --target win64 --out "$TMPDIR/player"';
  // The Bash tool gives a background command 1,800,000 ms when none is set: the w1874 kill.
  assert.equal(s2.judge([bash(build, { run_in_background: true })]), false, 'background, no timeout');
  assert.equal(s2.judge([bash(build, { run_in_background: true, timeout: 1_800_000 })]), false, 'exactly 30 minutes');
  assert.equal(s2.judge([bash(`unity-slot run -- ${build}`, { run_in_background: true, timeout: 7_200_000 })]), true, 'unity-slot');
  assert.equal(s2.judge([bash(`unity-slot run -- ${build}`)]), false, 'unity-slot in the foreground');
  // --detach returns at once; the build runs in a process of its own that no Bash timeout reaches (w4740).
  assert.equal(s2.judge([bash(`unity-slot run --detach --label "w5102: win64 player" -- ${build}`)]), true, 'unity-slot --detach');
  assert.equal(s2.judge([bash(`unity-slot run --label "w5102" --detach -- ${build}`)]), true, '--detach after --label');
  assert.equal(s2.judge([bash(`unity-slot run --label "--detach" -- ${build}`)]), false, 'a label is not --detach');
  assert.equal(s2.judge([bash(`unity-slot run -- ${build} --detach`)]), false, '--detach after -- is the build\'s');
  const script = { tool: 'Write', input: { file_path: 'V:/tmp/ffa-x/build.sh', content: build } };
  assert.equal(s2.judge([script, bash('bash "$TMPDIR/build.sh"', { run_in_background: true, timeout: 5_400_000 })]), true, 'a script file');
  assert.equal(s2.judge([script, bash('bash "$TMPDIR/build.sh"', { run_in_background: true })]), false, 'a script file, no timeout');
});
