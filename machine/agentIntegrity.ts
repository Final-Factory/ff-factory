/**
 * The integrity level a Windows sandbox agent actually runs at, measured (w6003).
 *
 * w6002 (a pair run of a pre-w5297 player) was placed on lothdesktop/slot5, and its worker measured itself at
 * `Low Mandatory Level` (S-1-16-4096) and could build nothing: that player writes the owner's own data folder, which is
 * Medium. Placement had gone by the fence setting, which says what the daemon meant to set up, not what an agent gets.
 * So the daemon runs `whoami.exe /groups` by the route a sandbox agent's own commands take, reads the Mandatory Label
 * line, and reports that level with its worker fence (WorkerFenceReport.agentIntegrity); placement of such a pair run
 * on Windows takes only a measured Medium (or higher) level (shared/capacity.ts legacyUnfitWhy).
 *
 * The route: with the Low fence on, an agent's shell is the agent Git's bash (<root>\tools\git, labelled Low), started by a
 * Low claude, so that bash runs whoami, started by the daemon's Low node (w11616, server/lowStart.ts: workers write that Git,
 * and could lead it to a file that starts higher). With the fence off, an agent's claude inherits the daemon's
 * own token, so whoami runs straight from the daemon.
 */
import path from 'node:path';
import type { Exec } from './lowIntegrity.ts';
import type { AgentIntegrity } from '../shared/types.ts';

/** The level a `whoami /groups` output names on its Mandatory Label line, or undefined when it names none. */
export function integrityOf(whoamiGroups: string): AgentIntegrity | undefined {
  const m = /Mandatory Label\\([A-Za-z]+)(?: Plus)? Mandatory Level/i.exec(whoamiGroups);
  if (!m) return undefined;
  const l = m[1].toLowerCase();
  return l === 'untrusted' || l === 'low' || l === 'medium' || l === 'high' || l === 'system' ? l : undefined;
}

/** Whether a measured level writes a Medium folder (the owner's data folder): Medium or above. */
export const writesMedium = (l: AgentIntegrity | undefined) => l === 'medium' || l === 'high' || l === 'system';

/**
 * The command that measures it: through the agent Git's bash when the Low fence is on (MSYS2_ARG_CONV_EXCL keeps Git
 * Bash from turning /groups into a path, w5988), else whoami.exe from the daemon.
 */
export function integrityArgv(o: { lowBash?: string; systemRoot?: string }): string[] {
  const whoami = path.win32.join(o.systemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  if (o.lowBash) return [o.lowBash, '-c', `MSYS2_ARG_CONV_EXCL='*' "${whoami.replace(/\\/g, '/')}" /groups`];
  return [whoami, '/groups'];
}

/** Runs it: the level, or why there is none (the report then has no level, and such a pair run goes elsewhere). */
export async function measureAgentIntegrity(argv: string[], exec: Exec): Promise<{ level: AgentIntegrity } | { why: string }> {
  try {
    const r = await exec(argv[0], argv.slice(1), { timeoutMs: 30_000 });
    const level = integrityOf(r.stdout);
    if (level) return { level };
    return { why: `${path.win32.basename(argv[0])} exit ${r.code}: no Mandatory Label line${r.stderr.trim() ? ` (${r.stderr.trim().slice(0, 200)})` : ''}` };
  } catch (e) {
    return { why: (e as Error).message.slice(0, 200) };
  }
}

/**
 * w6883: the post-deploy smoke check. The gh, ff-pr and unity-slot shims (<root>\tools-medium\shims) all exec the agents'
 * node (<root>\tools\node\node.exe); when that folder is left No-Read-Up (w6865: the daemon's start-up walk labelled the
 * staged node, and the rename kept it), Git Bash at Low says "node.exe: Is a directory" or "Access is denied" and every
 * one of them fails. So after each daemon start (every deploy restarts it), once the fence's labelling is done, the daemon
 * runs `unity-slot status` in the agent Git bash, at Low as an agent does. Any answer from unitySlots.ts (a status line,
 * or "No slot arbiter" when its file mailbox is idle) exits 0 and proves node runs; a non-zero exit is the failure.
 */
export function slotStatusArgv(lowBash: string, shim: string): string[] {
  return [lowBash, '-c', `"${shim.replace(/\\/g, '/')}" status`];
}

/** Runs it: ok with the first line it printed, or the failure's first line (a WARNING in the daemon's log). */
export async function lowSlotStatus(argv: string[], exec: Exec): Promise<{ ok: true; line: string } | { ok: false; why: string }> {
  const first = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
  try {
    const r = await exec(argv[0], argv.slice(1), { timeoutMs: 60_000 });
    const line = first(r.stdout) || first(r.stderr);
    if (r.code === 0) return { ok: true, line: line || '(no output)' };
    return { ok: false, why: `exit ${r.code}${line ? `: ${line}` : ''}` };
  } catch (e) {
    return { ok: false, why: first((e as Error).message) };
  }
}
