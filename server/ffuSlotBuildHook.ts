/**
 * w5885: a worker that builds ffu without a slot is told to wait for one (lothsahn: "Update instructions so workers block on
 * those slots instead of doing builds in temp directories to workaround and causing space issues").
 *
 * LothDesktop, 2026-11-25: five workers (w5478, w5475, w5589, w5775, w5788) built ffu in their temp folders while every slot was
 * held, as `ffu-slot take`'s old exit 3 told them to. This PostToolUse hook only warns (lothsahn's lockout rule: warn first,
 * enforce in a separate change): after a cargo build, test, check, clippy, run or bench that ran outside the machine's
 * ffu-sandboxes while the session holds no slot, the worker's next step carries FFU_SLOT_BUILD_NOTE, at most once per
 * FFU_SLOT_BUILD_NOTE_EVERY_MS. Machines with no ffu-sandboxes folder (no ffu-slot yet) are left alone.
 *
 * w5920: the guard now refuses such a build before it runs (server/ffuSlotBuildGuard.ts); this note is what is left when
 * config ffuSlotFence is "warn" (the recovery switch), and it uses the guard's matcher, so the two agree.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { FFU_SLOTS_DIR, readSlotState } from '../machine/ffuSlots.ts';
import { fenceOptedOut, ffuBuildsOutsideSlots, runsCargoBuild } from './ffuSlotBuildGuard.ts';
import { withoutTextArgs } from './guard.ts';

/** How often one worker is told again (a guess: once per stretch of work, not on every leg). */
export const FFU_SLOT_BUILD_NOTE_EVERY_MS = 30 * 60_000;

export const FFU_SLOT_BUILD_NOTE =
  'w5885: that cargo command built ffu outside an ffu slot, and you hold none. Build ffu only in a slot: ' +
  '`eval "$(ffu-slot take --branch <your branch>)"`. If none is free (exit 4), wait for one (`ffu-slot take --wait 9 --branch ' +
  '<your branch>`, or blocked_on with ffu_slot: true, then take when resumed); never build ffu in your temp folder or a clone of your own: their ' +
  'targets filled LothDesktop on 2026-11-25. A light clone with no cargo build is fine. (Nothing was refused: config ffuSlotFence is "warn"; ff-factory docs/ffu-sandboxes.md.)';

/**
 * Whether a command (run in cwd) builds ffu with cargo outside the slot folder at slots. w5920: the guard's matcher
 * (server/ffuSlotBuildGuard.ts), so the note and the refusal agree: cargo in a command's place (not a grep pattern, an echo
 * or a heredoc's text), on ffu (not another Rust project), followed through `cd`.
 */
export function buildsOutsideSlots(cmd: string, cwd: string | undefined, slots: string, env?: Record<string, string | undefined>, read?: (p: string) => string | undefined): boolean {
  return ffuBuildsOutsideSlots(withoutTextArgs(cmd), cwd, slots, env, read).length > 0;
}

export interface FfuSlotBuildOpts {
  /** The machine's worker install folder (where ffu-sandboxes/ is). */
  root: string;
  /** The worker's session (a slot's holder). */
  session: string;
  /** The worker's shell variables, to follow `cd "$TMPDIR/ffu"` (w5920). */
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** Where an opt-out's line goes (default console.log, the portal's log). */
  log?: (line: string) => void;
}

/** The PostToolUse hook of one worker process (server/sessions.ts). */
export function ffuSlotBuildHook(o: FfuSlotBuildOpts): HookCallback {
  const slots = path.join(o.root, FFU_SLOTS_DIR);
  const now = o.now ?? Date.now;
  let last = -Infinity;
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse') return {};
    if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return {};
    const cmd = (input.tool_input as { command?: unknown } | null)?.command;
    if (typeof cmd !== 'string') return {};
    // w5920 review: every use of the measurement opt-out is logged, so one no brief ordered shows up in the log
    if (fenceOptedOut(cmd) && runsCargoBuild(cmd)) (o.log ?? console.log)(`ffu slot fence: ${o.session} ran a cargo build with FF_FFU_SLOT_FENCE=off (w5920): ${cmd.replace(/\s+/g, ' ').slice(0, 200)}`);
    if (!buildsOutsideSlots(cmd, input.cwd, slots, o.env)) return {};
    // the slot released in the same command: it was held while cargo ran, and this reads slots.json after (census case 5)
    if (/ffu-slot(\.cmd)?\s+release\b/.test(cmd)) return {};
    if (now() - last < FFU_SLOT_BUILD_NOTE_EVERY_MS) return {};
    try {
      if (!fs.existsSync(slots)) return {};
      if (readSlotState(o.root).slots.some((s) => s.holder === o.session)) return {};
    } catch {
      return {};
    }
    last = now();
    return { hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: FFU_SLOT_BUILD_NOTE } };
  };
}
