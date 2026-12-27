import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

/** Why a call is refused when the check itself broke: what broke, what to try, and who can turn this off without a deploy. */
export const checkBroke = (name: string, error: unknown): string =>
  `Refused (w11665): FF Factory's ${name} check hit an error of its own on this call and could not judge it (${String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ').slice(0, 300)}). Your call may be fine. ` +
  'The way on: send it again once, then in a simpler form (one command at a time, paths written out). If simple commands such as `pwd` are refused with this text too, the check is broken for every worker: end your turn and say so. ' +
  'An owner of Final Factory sets the config key `guardErrors` to "warn" (set_app_config or the portal\'s settings; no deploy), and each worker then runs again from the next message it gets while the check is fixed (docs/worker-fence.md).';

/**
 * w11665: a PreToolUse hook whose own error refuses the call. Claude Code lets a call go ahead when its hook throws. The
 * SDK's `onFailure: 'block'` would stop it too, but says nothing to the worker about the way back, and stops the whole run
 * on a Claude Code too old to know it. `warn` (config guardErrors, the recovery switch) lets the call go ahead, with a log line.
 */
export function failClosed(name: string, hook: HookCallback, mode: 'warn' | 'on' = 'on', log: (line: string) => void = (line) => console.log(`${new Date().toISOString()} ${line}`)): HookCallback {
  return async (input, toolUseID, options) => {
    try {
      return await hook(input, toolUseID, options);
    } catch (e) {
      const tool = (input as { tool_name?: string }).tool_name ?? '-';
      // Never the command: it may hold a secret. Nor the message, which can quote it: the stack's places say where.
      const at = e instanceof Error ? (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 3).map((l) => l.trim()).join(' | ') : '';
      log(`w11665 ${name} check error on ${tool} (${mode === 'warn' ? 'let through, guardErrors is warn' : 'refused'}): ${e instanceof Error ? e.name : typeof e} ${at}`);
      if (mode === 'warn') return {};
      return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: checkBroke(name, e) } };
    }
  };
}
