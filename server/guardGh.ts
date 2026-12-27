// The guard's own gh (server/guard.ts, server/rerunGuard.ts), on the probe thread. gh starts `git` in the folder it is asked about,
// which is a run's clone, and git runs what that clone's config names (w5541). So in a project's agent host gh goes inside the fence
// of the run it watches (w11555), as its `git` does, with the run's GitHub settings and otherwise plain variables: nothing a program
// planted in the clone could not already read or do.
import { trustedGh } from '../machine/evidenceGate.ts';
import { type OffThreadOptions, runOffThread } from './hostProbe.ts';
import { ownGhEnv } from './ownGh.ts';
import type { RunResult } from './proc.ts';
import { launchedProgram } from './safeGit.ts';

const GH_NEEDS = /^(?:GH_.*|GITHUB_TOKEN|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_(?:FILE|DIR))$/i;

/** How gh starts here, or undefined: as it is. Throws, with the reason, when this process may start none. */
export function fencedGh(gh: string, args: string[], env: NodeJS.ProcessEnv): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
  const p = launchedProgram(gh, args, env);
  return p && { ...p, env: { ...Object.fromEntries(Object.entries(env).filter(([k]) => GH_NEEDS.test(k))), ...p.env } };
}

export async function ghOffThread(args: string[], timeoutMs: number, opts: OffThreadOptions = {}): Promise<RunResult> {
  // The caller's own environment (its run's) wins; else this process's vault token (w11633).
  if (!opts.env) opts = { ...opts, env: { ...process.env, ...ownGhEnv(`gh ${args.slice(0, 2).join(' ')} (a guard's check)`) } };
  let p: ReturnType<typeof fencedGh>;
  try {
    p = fencedGh(trustedGh(), args, opts.env ?? process.env);
  } catch (e) {
    return { code: -1, stdout: '', stderr: (e as Error).message };
  }
  return p ? runOffThread(p.cmd, p.args, timeoutMs, { ...opts, env: p.env }) : runOffThread(trustedGh(), args, timeoutMs, opts);
}
