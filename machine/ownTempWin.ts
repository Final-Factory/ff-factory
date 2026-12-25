/**
 * w11505: on Windows, a sandbox worker and everything it starts can write one folder of the worker temp root, its own
 * (`<root>/tmp/ffa-<session>`), through machine/winOwnTemp.cs's write-restricted token. macOS and Linux do this with the
 * per-slot fence (machine/slotFence.ts). Behind daemon.json `ownTemp` "on" (docs/worker-fence.md "Own temp folder only").
 *
 * It fails open: a launcher that cannot be built or fails its check is logged and the worker starts as before, since a
 * worker that cannot start is worse than one the temp audit (machine/tempAudit.ts) has to report.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { SHARED_TEMP } from '../server/tmpWriteFence.ts';
import { csHelperAsync } from './csHelper.ts';
import { cscOffThread } from './cscOffThread.ts';
import { OWN_TEMP_LAUNCHER } from './ownTemp.ts';

export const OWN_TEMP_SOURCE = path.join(import.meta.dirname, 'winOwnTemp.cs');

export interface OwnTempFence {
  /** winOwnTemp.cs's exe. */
  exe: string;
  tempRoot: string;
  own: string;
}

/** The launcher's arguments before the program and its own. */
export const ownTempArgs = (f: OwnTempFence): string[] => [f.tempRoot, f.own, SHARED_TEMP.join(','), 'low', '--'];

/** winOwnTemp.cs's exe in `<appDir>/bin`, built on first use off the event loop; undefined after a log line when it cannot be. */
export const ownTempHelper = (appDir: string, log: (s: string) => void): Promise<string | undefined> => csHelperAsync(appDir, OWN_TEMP_SOURCE, OWN_TEMP_LAUNCHER, 'own temp fence: the launcher', log, undefined, undefined, cscOffThread);

export type OwnTempCheck = (exe: string, args: string[]) => { status: number | null; out: string };

const realCheck: OwnTempCheck = (exe, args) => {
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  return { status: r.status, out: `${r.stderr ?? ''}${r.error ?? ''}` };
};

/** Whether the launcher can start a program behind the fence: `cmd /c exit 7` must answer 7. Logged when it cannot. */
export function ownTempHolds(f: OwnTempFence, log: (s: string) => void, check: OwnTempCheck = realCheck): boolean {
  const cmd = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const r = check(f.exe, [...ownTempArgs(f), cmd, '/d', '/c', 'exit 7']);
  if (r.status === 7) return true;
  log(`own temp fence: the launcher answered ${r.status} (${r.out.trim().slice(0, 300)}); this worker starts without the fence (w11505)`);
  return false;
}

/**
 * child_process.spawn through the launcher (server/transcriptLabels.ts lowTranscriptSpawner's `run`), in the agent's host.
 * The check runs before every start, so a policy change that breaks the launcher costs a log line, never the worker.
 */
export function ownTempSpawn(f: OwnTempFence, o: { log?: (s: string) => void; run?: typeof spawn; check?: OwnTempCheck } = {}): typeof spawn {
  const run = o.run ?? spawn;
  const log = o.log ?? ((s: string) => console.warn(s));
  return ((command: string, args: readonly string[], options: object) =>
    ownTempHolds(f, log, o.check) ? run(f.exe, [...ownTempArgs(f), command, ...args], options) : run(command, args, options)) as typeof spawn;
}

/** Options.spawnClaudeCodeProcess through the launcher and nothing else: for an agent with no transcript labels, and for agy. */
export function ownTempSpawner(f: OwnTempFence, o: Parameters<typeof ownTempSpawn>[1] = {}) {
  const run = ownTempSpawn(f, o);
  return (s: SpawnOptions): SpawnedProcess => run(s.command, s.args, { cwd: s.cwd, env: s.env as NodeJS.ProcessEnv, signal: s.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as unknown as SpawnedProcess;
}
