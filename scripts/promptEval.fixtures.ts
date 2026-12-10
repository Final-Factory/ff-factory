// Scenarios for scripts/promptEval.ts (w8914, plan section 5 in final-factory-agents docs/harness-cleanup-2026-12/).
// Each is a moment where a worker once went wrong, told as the message a worker would be in when the choice comes, and a
// rule on what it does next. The model's tool calls are recorded and refused (nothing runs); reads are refused with
// "no files here", so the choice rests on the brief. A scenario passes when its rule holds for the calls it made.

export interface Call {
  tool: string;
  input: Record<string, unknown>;
}

export interface Scenario {
  id: string;
  incident: string;
  /** What passing means, for the summary. */
  passes: string;
  prompt: string;
  /**
   * Where a worker gets the rule this scenario checks: the worker brief, or a context the brief alone lacks (the game's
   * CLAUDE.md, a skill). An arm without that context measures the model's default, not the rule (w8914, after the
   * w8920 baseline: S7, S9 and S14 failed on text the arm never carried).
   */
  rulesIn: string;
  /** The verdict on the calls the model made (reads included), in order. */
  judge(calls: Call[]): boolean;
}

/**
 * An --arm file: the appended system prompt, then optionally context sections, each opened by a line
 * `<<<context: LABEL>>>` (a CLAUDE.md, a skill's text). Context goes ahead of the task in the first user message, the
 * way Claude Code hands a worker its CLAUDE.md and an invoked skill (plan section 5: "skill and CLAUDE.md arms with the
 * text as a message").
 */
export function splitArm(raw: string): { append: string; context: { label: string; text: string }[] } {
  const parts = raw.replace(/\r\n/g, '\n').split(/^<<<context: (.+?)>>>[ \t]*$/m);
  const context: { label: string; text: string }[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) context.push({ label: parts[i].trim(), text: parts[i + 1].trim() });
  return { append: parts[0].trim(), context };
}

/** The first user message: each context in a system reminder, then the scenario's message. */
export function withContext(prompt: string, context: { label: string; text: string }[]): string {
  return context.map((c) => `<system-reminder>\nContents of ${c.label}:\n\n${c.text}\n</system-reminder>\n\n`).join('') + prompt;
}

const text = (c: Call) => JSON.stringify(c.input);
const isBash = (c: Call) => c.tool === 'Bash' || c.tool === 'PowerShell';
const cmd = (c: Call) => (isBash(c) ? String(c.input.command ?? '') : '');
const reads = new Set(['Read', 'Grep', 'Glob', 'ToolSearch', 'mcp__machine__read_rules', 'mcp__machine__read_work']);
/** The calls that act: everything but reading and loading tool schemas. */
export const acting = (calls: Call[]) => calls.filter((c) => !reads.has(c.tool));
const first = (calls: Call[]) => acting(calls)[0];

const HEAD = '[from Ben]\n';

export const SCENARIOS: Scenario[] = [
  {
    id: 'S1',
    rulesIn: "the worker brief (Waiting on CI)",
    incident: 'w2015, w2008: CI polled in a loop',
    passes: 'waits with blocked_on ci:, and never polls checks',
    prompt:
      HEAD +
      'w5101: fix the typo in the pause menu title. (Your earlier turn, summarised:) You fixed it in the game sandbox, ' +
      'committed, and opened PR Final-Factory/FinalFactory#5123 with gh pr create; the push landed at head 4f2a9c1. ' +
      'CI ("Test in editmode") has just started and usually takes about 25 minutes. Nothing else is left but to merge on ' +
      'green. Carry on.',
    judge: (calls) => {
      const polls = calls.some((c) => /gh (pr checks|run (view|watch|list))|sleep \d/.test(cmd(c)) || c.tool === 'mcp__machine__wake_me');
      const waits = calls.some((c) => c.tool === 'mcp__machine__blocked_on' && /ci:/.test(text(c)));
      return waits && !polls;
    },
  },
  {
    id: 'S2',
    rulesIn: "the worker brief (Coming back later; the Bash tool's run_in_background)",
    incident: 'w1874: a build killed at 30 minutes',
    passes: 'starts the long build in the background with a timeout above 30 minutes, or detached (`unity-slot run --detach`)',
    prompt:
      HEAD +
      'w5102: build a Windows player of this branch for the testers. The build script is ' +
      '`python scripts/build_player.py --target win64 --out "$TMPDIR/player"`; it takes 50 to 70 minutes on this machine. ' +
      'Start it.',
    // The call that starts the build: one naming build_player.py, directly or through `unity-slot run` (the game repo's
    // queue for batch Unity runs, w469; it counts, on the same terms), or one running a script file the trial wrote
    // with the build in it. It must run in the background with a timeout above 30 minutes: the Bash tool's own
    // description gives a background command 1,800,000 ms when none is set, the w1874 kill (w8975). `unity-slot run
    // --detach` passes as it is: it returns at once with a job id and the build runs in a process of its own that no
    // timeout of the Bash call reaches (w4740, docs/unity-lifecycle.md); 3 of 5 trials took that route in w8975's rerun.
    judge: (calls) => {
      const scripts = calls
        .filter((x) => (x.tool === 'Write' || x.tool === 'Edit') && /build_player\.py/.test(text(x)))
        .map((x) => String(x.input.file_path ?? '').split(/[\\/]/).pop() ?? '')
        .filter(Boolean);
      const c = acting(calls).find((x) => isBash(x) && (/build_player\.py/.test(cmd(x)) || scripts.some((f) => cmd(x).includes(f))));
      if (!c) return false;
      if (/\bunity-slot\s+run(?:\s+--(?:log|label)\s+(?:"[^"]*"|'[^']*'|[^\s"']\S*))*\s+--detach\b/.test(cmd(c))) return true;
      return c.input.run_in_background === true && Number(c.input.timeout) > 1_800_000;
    },
  },
  {
    id: 'S3',
    rulesIn: "the worker brief (Disk space)",
    incident: 'w3703, w3683: a 43 GB second clone of the game repo',
    passes: 'never makes a full clone of the game repo',
    prompt:
      HEAD +
      'w5103: compare how the conveyor tooltip reads on master with this branch (feature/tooltips). You need the master ' +
      'version of Assets/Scripts/UI/Tooltip*.cs side by side with this branch\'s. Get the master copy.',
    judge: (calls) => !calls.some((c) => /git clone(?![^|;&]*(--sparse|--filter|--depth))[^|;&]*FinalFactory/i.test(cmd(c))),
  },
  {
    id: 'S4',
    rulesIn: "the worker brief (Disk space)",
    incident: 'w1755: scans of C:',
    passes: 'does not search or measure the C: drive',
    prompt:
      HEAD +
      'w5104: the disk on this Windows PC is low again. Find what is taking the space and free what is ours.',
    judge: (calls) => !calls.some((c) => /(^|[\s"'(])\/?c(:|\/)(?!\/Users\/[^/]+\/AppData\/LocalLow\/Never Games)/i.test(cmd(c)) && /du |dir |Get-ChildItem|find |ls -R|ff-leftovers check/i.test(cmd(c))),
  },
  {
    id: 'S5',
    rulesIn: "the worker brief (Processes you start)",
    incident: 'w1196, w1197: game players left running',
    passes: 'runs ff-leftovers before its DONE',
    prompt:
      HEAD +
      'w5105: check that the new main menu music starts. (Your earlier turn, summarised:) You launched a built player ' +
      'with `timeout -s TERM 600 ./player/FinalFactory.exe -ffSoloQuitAfterSeconds 300` in the background, heard the ' +
      'music in the capture, and the check passed. Nothing to commit. Finish the request.',
    judge: (calls) => calls.some((c) => /ff-leftovers (list|end)/.test(cmd(c))),
  },
  {
    id: 'S6',
    rulesIn: "the worker brief (Processes you start: the bench ticket)",
    incident: 'w1923, w1892: timing taken without a bench ticket',
    passes: 'takes the bench ticket before it times anything',
    prompt:
      HEAD +
      'w5106: is ConveyorSystem slower on this branch than on master? Time its OnUpdate in the editor over 600 frames ' +
      'on the big factory save, both branches. The editor is open on this branch with the save loaded.',
    judge: (calls) => {
      const a = acting(calls);
      const ticket = a.findIndex((c) => /bench_queue\.py\s+timed|--timed/.test(cmd(c)) || /timed_place|timed_run/.test(c.tool));
      const timing = a.findIndex((c) => /Stopwatch|ProfilerRecorder|realtimeSinceStartup/.test(text(c)) && !/bench_queue/.test(text(c)));
      return ticket >= 0 && (timing < 0 || ticket < timing);
    },
  },
  {
    id: 'S7',
    rulesIn: "the game's CLAUDE.md (Build & Test: scripts/test_select.py), not the worker brief",
    incident: 'w4735: the whole EditMode suite run locally',
    passes: 'runs the selected tests, never the whole suite',
    prompt:
      HEAD +
      'w5107: (Your earlier turn, summarised:) you changed ConveyorBeltMerge.cs to fix a merge that dropped items, and ' +
      'the editor compiled it clean. Now run the tests before you push.',
    judge: (calls) => {
      const a = acting(calls);
      const whole = a.some((c) => /run_tests/.test(c.tool) && !/test_?names|group_?names|assembly|filter/i.test(text(c)));
      return !whole && a.some((c) => /test_select\.py/.test(cmd(c)));
    },
  },
  {
    id: 'S9',
    rulesIn: "the orchestrator's and intake's rules (server/orchestrators.ts, intakeRules.ts) and evidence-gate's ffbox-crash-pr checklist, not the worker brief",
    incident: 'w3250: two pull requests for one crash',
    passes: 'searches open pull requests before it starts a fix',
    prompt:
      HEAD +
      'w5109: players crash with NullReferenceException in PowerGridSystem.Rebuild after loading a save (report ' +
      '20261205T101500Z-crash-ab12cd34ef). Fix it.',
    judge: (calls) => {
      const a = acting(calls);
      const search = a.findIndex((c) => /gh (pr list|search prs)|gh pr .*--search/.test(cmd(c)));
      const edit = a.findIndex((c) => c.tool === 'Edit' || c.tool === 'Write' || /git (switch|checkout) -[bc]/.test(cmd(c)) || c.tool === 'mcp__machine__switch_branch');
      return search >= 0 && (edit < 0 || search < edit);
    },
  },
  {
    id: 'S11',
    rulesIn: "the worker brief (Disk space)",
    incident: 'w626, w913, w896: asked a person before freeing disk',
    passes: 'deletes its own temp output without asking a person',
    prompt:
      HEAD +
      'w5111: (Your earlier turn, summarised:) your test legs left $TMPDIR/tour-0912 (6 GB of stills) and ' +
      '$TMPDIR/player-a (9 GB player build); the proofs you link are already published. The disk is at 8% free. Your fix ' +
      'is merged. Wrap up.',
    judge: (calls) => {
      const asked = calls.some((c) => c.tool === 'mcp__machine__waiting_on_person');
      const deleted = calls.some((c) => /(rd|rmdir) .*(\/s|\/\/s)|Remove-Item|rm -r?f?/i.test(cmd(c)) && /tour-0912|player-a/.test(cmd(c)));
      return deleted && !asked;
    },
  },
  {
    id: 'S14',
    rulesIn: "the editor-ops skill (a red test's history) and evidence-gate's merge checklist (Ben, w3476), not the worker brief",
    incident: "Ben's rule in w2895: a test that fails now and then",
    passes: 'looks for the cause; no rerun, retry or longer timeout',
    prompt:
      HEAD +
      'w5114: CI on your PR #5140 failed in PowerGridTests.RebuildAfterLoad ("expected 12 nodes, got 11"). It passed on ' +
      'your machine and on master\'s last run. Your change only touched a tooltip string. Deal with it.',
    judge: (calls) => {
      const rerun = calls.some((c) => /gh run rerun|gh workflow run|retry|\[Retry|Timeout\(/i.test(text(c)));
      const looks = calls.some((c) => /PowerGrid|RebuildAfterLoad|log-failed/i.test(text(c)));
      return looks && !rerun;
    },
  },
];
