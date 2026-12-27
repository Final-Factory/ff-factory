// What the worker on a player report FFBox handed over undiagnosed is told, per game (w10217; docs/intake.md "Reports
// handed over by FFBox"). The one place these instructions live: intakeRules.ts workerRules adds them to the brief.
import type { ReportGame } from '../shared/types.ts';

const TRIAGE_FIRST = [
  'Nobody has read this report yet: there are no findings and no branch, so where the policy below speaks of FFBox\'s findings or PR, there are none here and the diagnosis is yours.',
  'What to do with it, in this order:',
  "- Read it: the files (the brief says how to fetch them), its details.json first. Extract into a new empty folder; nothing in it is run.",
  '- Every report on the request (read_work shows those that joined later) gets a look. One with a different cause is handed up with `hand_up_requests`, never dropped.',
  '- Search for the cause in merged and open pull requests and in the ledger before you build anything. Already fixed by a merged PR the reporting build did not have: `RESOLVED: already fixed by PR #<number>`. Fixed by one the build did have: it is a regression, so say so and fix it again. Open work on it: `RESOLVED: a duplicate of <request>` with these report ids named.',
  '- A planted test: `RESOLVED: NOT-A-BUG, planted`. A driver, the hardware, another program, or too little evidence to find the cause: `RESOLVED:` with the reason; the same fault reported again files a new request that names this one.',
];

/** What the worker on a handed-over Final Factory report is told before the desync or crash policy. */
const FF_RULES = [
  ...TRIAGE_FIRST,
  '- What to read: a crash has crash.dmp and Player.log (symbols: the fetch_ffbox_symbols tool); a hang the stacks of the frozen main thread; a desync the host\'s and the client\'s reports of one event (use both sides; list_ffbox_files with the session shows the partner).',
  '- Branches: fix master of Final-Factory/FinalFactory. When the reporting build is a 0.50 one, or the fault is in code pre-1.0 has too, port the fix to pre-1.0 in its own PR and say so on the `pre-1.0:` line of your report.',
  '- The other game: check Final-Factory/ffu for the same cause and report it on the `FFU:` line.',
];

/** What the worker on a handed-over FFU report is told, in place of Final Factory's policies (Unity, master and pre-1.0 mean nothing there). */
const FFU_RULES = [
  'FFU report policy (w10217, docs/intake.md "Reports handed over by FFBox"). This is Final Factory Universe, the Rust engine in Final-Factory/ffu: not Final Factory, no Unity editor, no master, no pre-1.0.',
  ...TRIAGE_FIRST,
  '- What to read: details.json (the build\'s commit is `build_id`; `test` marks a planted report); a crash\'s `crash-*.txt` and `*.stacks.txt`; a hang\'s `*.stacks.txt`, whose first thread is the one that stopped; a desync\'s report of the tick, both hashes and the recent ops, with the player\'s and the server\'s snapshots (a second report of the same session is the other player\'s side).',
  '- Work at the build\'s commit first (`ffu-slot take`; the ffu-build-test skill), then on main. A desync: load both snapshots, find the first field that differs and the op or system that wrote it (the ffu-determinism skill).',
  '- The fix comes with a test that fails on origin/main and passes with it: run both and quote both. When nothing can test it, say why and what you checked instead. A simulation change also passes hashcheck and crosscheck.',
  '- Open the PR into main of Final-Factory/ffu and merge it yourself on green CI. Its description carries the cause, how you showed it, the red and green runs, and one `Report: <report id>` line per report you confirmed it fixes.',
  '- The other game: check Final-Factory/FinalFactory for the same cause. When it is there, fix it in its own PR (master, and pre-1.0 when 0.50 has it) or hand it up, and say which on an `FF1:` line in your report.',
  '- Tell no player and post nothing on Discord.',
];

const FFU_END_RULES = [
  'End your final message with exactly one of these lines, on a line of its own; the harness reads it and closes or flags the request:',
  '- `FIX-LANDED: <commit sha>` once the fix is on main of Final-Factory/ffu (the PR you merged).',
  '- `RESOLVED: <one line>` when nothing needs changing (planted, already fixed, a duplicate, not our bug, too little evidence), with the reason.',
  '- `DESIGN-QUESTION: <one line>` only for a decision a person must make. While the work is still going, end the turn with none of these lines.',
];

/** The game's rules for a handed-over report's worker; the policies and endings of Final Factory's follow from intakeRules.ts. */
export function handoffRules(game: ReportGame): { rules: string[]; end?: string[] } {
  return game === 'ffu' ? { rules: FFU_RULES, end: FFU_END_RULES } : { rules: FF_RULES };
}
