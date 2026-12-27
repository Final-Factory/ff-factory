// w11514: tells the bench queue what a timed turn holds back (bench_queue.py limits --ticket T --held "<text>"), with the
// daemon's own copy of the script, as for every ticket it takes. The script puts the turn's limit on it as a waiter would.
import { execFileOffThread } from '../server/spawnThread.ts';
import { benchLockDir } from './benchLock.ts';
import { refreshTrustedBenchAsync, trustedBenchRun } from './benchQueue.ts';

export function heldBackArgs(script: string, pythonArgs: string[], lock: string, ticket: string, text: string): string[] {
  return [...pythonArgs, script, '--lock', lock, 'limits', '--ticket', ticket, '--held', text.slice(0, 300)];
}

/** The script's exit code: 0 taken, 1 not a granted exclusive ticket any more, 2 a script from before w11514. */
export async function tellHeldBack(o: { appDir: string; root: string; ticket: string; text: string }): Promise<number> {
  const t = { appDir: o.appDir, background: true };
  await refreshTrustedBenchAsync(t, o.root);
  const r = trustedBenchRun(t, o.root, process.env);
  if ('why' in r) throw new Error(r.why);
  return new Promise((resolve, reject) => {
    execFileOffThread(r.python, heldBackArgs(r.script, r.pythonArgs, benchLockDir(o.root), o.ticket, o.text), { timeout: 30_000, windowsHide: true, env: r.env, cwd: r.cwd }, (e) => {
      const code = e ? (e as { code?: unknown }).code : 0;
      if (typeof code === 'number') resolve(code);
      else reject(e as Error);
    });
  });
}
