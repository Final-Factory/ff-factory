import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

export type GuardErrors = 'warn' | 'on';
/** Whose call the check judges: it decides what the refusal tells them to do, and how a changed guardErrors reaches them. */
export type Judged = 'worker' | 'editor' | 'orchestrator' | 'ops';

const WAY_ON: Record<Judged, string> = {
  worker:
    'The way on: send it again once, then in a simpler form (one command at a time, paths written out). If simple commands such as `pwd` are refused with this text too, the check is broken for every worker: end your turn and say so. ' +
    'An owner of Final Factory sets the config key `guardErrors` to "warn" (set_app_config or the portal\'s settings; no deploy), and each worker then runs again from the next message it gets while the check is fixed (docs/worker-fence.md).',
  editor:
    'The way on: send it again once. If it is refused with this text again, the check is broken for Unity MCP calls: do what needs no editor, then end your turn and say so. ' +
    'An owner of Final Factory sets the config key `guardErrors` to "warn" (set_app_config or the portal\'s settings; no deploy), and each worker then runs again from the next message it gets while the check is fixed (docs/worker-fence.md).',
  orchestrator:
    'The way on: send it again once, then in a simpler form. If other calls are refused with this text too, the check is broken: tell your person. ' +
    'When an owner of Final Factory asks for it, the config key `guardErrors` is set to "warn" (set_app_config, which a broken check does not stop, or the portal\'s settings; no deploy), and it counts from your next call while the check is fixed (docs/worker-fence.md).',
  ops:
    'The way on: send it again once, then in a simpler form (one command at a time, paths written out). If simple commands such as `pwd` are refused with this text too, the check is broken: end your job and say so in your answer. ' +
    'An owner of Final Factory sets the config key `guardErrors` to "warn" (their orchestrator\'s set_app_config or the portal\'s settings; no deploy), and it counts from your next call while the check is fixed (docs/worker-fence.md).',
};

/** Why a call is refused when the check itself broke: what broke, what to try, and who can turn this off without a deploy. */
export const checkBroke = (name: string, error: unknown, who: Judged = 'worker'): string =>
  `Refused (w11665): FF Factory's ${name} check hit an error of its own on this call and could not judge it (${String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ').slice(0, 300)}). Your call may be fine. ${WAY_ON[who]}`;

/**
 * w11670: the calls that set guardErrors from an orchestrator, which a broken check lets go ahead: the change itself (the
 * tool has its own owner's check) and ToolSearch, which loads that tool. Nothing else, and a check that works still judges them.
 */
function isWayBack(input: unknown): boolean {
  const { tool_name, tool_input } = input as { tool_name?: string; tool_input?: { key?: unknown } };
  return tool_name === 'ToolSearch' || (tool_name === 'mcp__sandboxes__set_app_config' && tool_input?.key === 'guardErrors');
}

/**
 * w11665: a PreToolUse hook whose own error refuses the call. Claude Code lets a call go ahead when its hook throws. The
 * SDK's `onFailure: 'block'` would stop it too, but says nothing to the worker about the way back, and stops the whole run
 * on a Claude Code too old to know it. `warn` (config guardErrors, the recovery switch) lets the call go ahead, with a log line.
 * `mode` as a function is read at each error: the portal's own sessions hear a changed setting at once (w11670).
 */
export function failClosed(
  name: string,
  hook: HookCallback,
  mode: GuardErrors | (() => GuardErrors | undefined) = 'on',
  log: (line: string) => void = (line) => console.log(`${new Date().toISOString()} ${line}`),
  who: Judged = 'worker',
): HookCallback {
  return async (input, toolUseID, options) => {
    try {
      return await hook(input, toolUseID, options);
    } catch (e) {
      // Each step on its own: an error in one of them must not become the hook's error, which would let the call go ahead.
      const safe = <T>(f: () => T, or: T): T => {
        try {
          return f();
        } catch {
          return or;
        }
      };
      const warn = safe(() => (typeof mode === 'function' ? mode() : mode) === 'warn', false);
      const wayBack = who === 'orchestrator' && safe(() => isWayBack(input), false);
      safe(() => {
        const tool = safe(() => String((input as { tool_name?: string }).tool_name ?? '-'), '-');
        // Never the command: it may hold a secret. Nor the message, which can quote it: the stack's places say where.
        const at = safe(() => (e instanceof Error ? (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 3).map((l) => l.trim()).join(' | ') : ''), '');
        const kind = safe(() => (e instanceof Error ? String(e.name) : typeof e), 'unreadable error');
        log(`w11665 ${name} check error on ${tool} (${warn ? 'let through, guardErrors is warn' : wayBack ? 'let through, the way to set guardErrors' : 'refused'}): ${kind} ${at}`);
      }, undefined);
      if (warn || wayBack) return {};
      const why = safe(() => checkBroke(name, e, who), '') || checkBroke(name, 'an error that cannot be read', who);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: why } };
    }
  };
}
