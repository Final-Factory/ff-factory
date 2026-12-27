// w8417: a worker's idle process is not replaced while a night it started still runs in its checkout. On LothDesktop the
// nights of 2026-11-26, 11-27, 11-28 (w6962), 12-03 (w7915, w7932) and 12-05 (w8414) ended when the portal stopped the
// nightly worker's idle agent process to start it again on the machine's new FF Factory code (w1166 codeMove; on 12-05 at
// 09:33:25Z, worker 1dd88208, pid 84952). The night is a process of that worker's tree (nohup ... & disown under its
// Bash tool), and on Windows of its job, which lets no process break away (a1db8f04, w5554): ending the process ends the
// night. On macOS and Linux there is no such job (no night has died this way there); the hold below is the same on every
// OS all the same, so a move never stops a night's worker anywhere, and a lab moved to a Mac or Linux box keeps it.
//
// So the daemon says, with each stats report (every 15 s), which of its live agents have a night running in their own
// checkout (their spec's cwd) or started by them (w11689): the same state files switch_branch reads (machine/switchHolds.ts nightsIn, any OS). The
// portal then skips the between-turns moves that would stop that process (server/agents.ts codeMove and accountMove; a
// token switch's resend goes through the latter), as it already does for a Claude Code background task, and the daemon skips its own
// restage (agentHost.ts restageIfOther). The worker's next message goes to the process it has, on the code it started
// on; the move comes at its first message after the night ends (its state file no longer "running", or its shell gone).
// What it cannot keep: a stop the worker or a person asks for, a usage limit that ends the agent, a crash.
import type { NightState } from './switchHolds.ts';

/** One live agent whose checkout a night runs in, as the stats report carries it (server/machineProtocol.ts). */
export interface LongRunHold {
  session: string;
  /** The night in words, for the portal's log line: "night 2026-12-05 (w8398), step BAL-early-economy-gatling, pid 58300". */
  what: string;
}

/** A night's state in words. */
export function nightWords(n: NightState): string {
  const name = n.tag || n.date || 'unnamed';
  const parts = [`night ${name}${n.request ? ` (${n.request})` : ''}`];
  if (n.attempt) parts.push(`attempt ${n.attempt}`);
  if (n.step) parts.push(`step ${n.step}`);
  if (n.pid) parts.push(`pid ${n.pid}`);
  return parts.join(', ');
}

/**
 * The live agents a night runs under: each agent with a process up whose checkout (cwd) a running night's checkout or
 * builds folder is in. `nightsFor` is nightsIn bound to the machine's nightly roots; it is asked once per distinct cwd.
 */
export function longRunHolds(agents: Iterable<{ session: string; cwd?: string; live: boolean }>, nightsFor: (cwd: string) => NightState[]): LongRunHold[] {
  const out: LongRunHold[] = [];
  const seen = new Map<string, NightState[]>();
  for (const a of agents) {
    if (!a.live || !a.cwd) continue;
    let nights = seen.get(a.cwd);
    if (!nights) {
      try {
        nights = nightsFor(a.cwd);
      } catch {
        nights = [];
      }
      seen.set(a.cwd, nights);
    }
    // Only a night that says its shell's pid and start (scripts/nightly writes both): one without either would hold its
    // worker's moves until the state file is 36 h old, or for ever with no start (nightsIn checks each only when given).
    nights = nights.filter((n) => typeof n.pid === 'number' && typeof n.started === 'number');
    if (nights.length) out.push({ session: a.session, what: nights.map(nightWords).join('; ') });
  }
  return out;
}
