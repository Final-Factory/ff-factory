import { run } from '../server/proc.ts';
import type { CscRun } from './csHelper.ts';

/**
 * csHelperAsync's runner over proc.ts's run: csc started off the event loop thread, its answer awaited. csc writes its
 * `error CS...` lines to stdout, and run() fills an empty stderr with Node's "Command failed: ..." message, so stdout
 * comes first and both are kept (review of #1874: `stderr || stdout` logged only the command line).
 */
export const cscOffThread: CscRun = async (csc, args, o) => {
  const r = await run(csc, args, { cwd: o.cwd, timeoutMs: o.timeoutMs, ...(o.env ? { env: o.env } : {}) });
  return { status: r.code, out: [r.stdout, r.stderr].filter((s) => s.trim()).join('\n') };
};
