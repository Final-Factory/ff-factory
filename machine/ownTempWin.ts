/**
 * w11505: on Windows, a sandbox worker and everything it starts can write one folder of the worker temp root, its own
 * (`<root>/tmp/ffa-<session>`), through machine/winOwnTemp.cs's write-restricted token. macOS and Linux do this with the
 * per-slot fence (machine/slotFence.ts). Behind daemon.json `ownTemp` "on" (docs/worker-fence.md "Own temp folder only").
 *
 * It fails open: a launcher that cannot be built or fails its check is logged and the worker starts as before, since a
 * worker that cannot start is worse than one the temp audit (machine/tempAudit.ts) has to report.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { csHelper } from './csHelper.ts';

export const OWN_TEMP_SOURCE = path.join(import.meta.dirname, 'winOwnTemp.cs');

/**
 * The folders of the temp root every worker may write, and why:
 * - `unity`: the TEMP of every sandbox editor on Windows (sharedCaches.ts editorTempEnv), whose files a worker's tests read and clear.
 * - `bench-status`: where bench tools of a run with no session folder put their status files (benchQueue.ts statusFile).
 * - `bench.queue`: the game repo's bench_queue.py appends its timing lines there when it runs without the daemon.
 */
export const SHARED_TEMP = ['unity', 'bench-status', 'bench.queue'] as const;

export interface OwnTempFence {
  /** winOwnTemp.cs's exe. */
  exe: string;
  tempRoot: string;
  own: string;
}

/** The launcher's arguments before the program and its own. */
export const ownTempArgs = (f: OwnTempFence): string[] => [f.tempRoot, f.own, SHARED_TEMP.join(','), 'low', '--'];

/** winOwnTemp.cs's exe in `<appDir>/bin`, built on first use; undefined after a log line when it cannot be. */
export const ownTempHelper = (appDir: string, log: (s: string) => void): string | undefined => csHelper(appDir, OWN_TEMP_SOURCE, 'ffowntemp', 'own temp fence: the launcher', log);

/**
 * The fence for a session whose temp folder is `own`, or undefined (logged) when it cannot hold: no folder of its own in
 * `tempRoot`, or a launcher that cannot start `cmd /c exit 7` and answer 7. The check runs before every start, so a policy
 * change that breaks the launcher costs a log line, never the worker.
 */
export function ownTempFence(o: { exe: string | undefined; tempRoot: string; own: string | undefined; log: (s: string) => void; run?: (exe: string, args: string[]) => { status: number | null; out: string } }): OwnTempFence | undefined {
  if (!o.exe) return undefined;
  if (!o.own || path.win32.dirname(path.win32.resolve(o.own)).toLowerCase() !== path.win32.resolve(o.tempRoot).toLowerCase()) {
    o.log(`own temp fence: ${o.own ?? '(no temp folder)'} is not a folder of ${o.tempRoot}; this worker starts without the fence (w11505)`);
    return undefined;
  }
  const f = { exe: o.exe, tempRoot: o.tempRoot, own: o.own };
  const run = o.run ?? ((exe, args) => {
    const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    return { status: r.status, out: `${r.stderr ?? ''}${r.error ?? ''}` };
  });
  const cmd = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const r = run(f.exe, [...ownTempArgs(f), cmd, '/d', '/c', 'exit 7']);
  if (r.status === 7) return f;
  o.log(`own temp fence: the launcher answered ${r.status} (${r.out.trim().slice(0, 300)}); this worker starts without the fence (w11505)`);
  return undefined;
}

/** child_process.spawn through the launcher (server/transcriptLabels.ts lowTranscriptSpawner's `run`). */
export function ownTempSpawn(f: OwnTempFence, run: typeof spawn = spawn): typeof spawn {
  return ((command: string, args: readonly string[], options: object) => run(f.exe, [...ownTempArgs(f), command, ...args], options)) as typeof spawn;
}

/** Whether `dir` exists as a real folder, for the callers that hand an own folder over. */
export const realDir = (dir: string): boolean => {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
};
