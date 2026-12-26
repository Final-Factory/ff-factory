/**
 * The portal's fetches into its base clone (`repo.basePath`), guarded (w7790).
 *
 * Who can write that clone's config (w7790's check, server code read on 2026-12-02): on the portal VM nobody but the portal
 * itself. /srv/fff is 0700 for the `fff` account (fffctl), the ops worker runs as `fff-ops`, orchestrators have no Bash and
 * see `base` read-only (units/fff-agent@.service.in), and standing agents never run on the portal (server/standing.ts).
 * It is writable when the portal's host is also one of its machines and basePath is that machine's main clone
 * (server/machines.ts, local machine defaults): the worker fences leave `<root>/repo` writable while the store lock is
 * off (machine/storeLock.ts), and a worker's `git config` in its own checkout writes that clone's shared config. So every
 * fetch here checks origin (remoteGuard.ts approvedRemote) and fetches the URL it approved in a git folder of the portal's
 * own (isolatedFetch.ts), which reads none of the base clone's config.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { run, type RunResult } from './proc.ts';
import { approvedRemote } from './remoteGuard.ts';
import { portalGitAccess, type PortalGitAccess } from './portalGit.ts';
import { gitFolderOf, isolatedFetch, plainRefName, type RawGit } from './isolatedFetch.ts';

export interface BaseFetchOptions {
  basePath: string;
  /** The portal's data folder (guard-protected; no worker writes it): the fetch's own git folder goes in it. */
  dataDir: string;
  remote?: string;
  /** Only these branches; default every branch, pruned. */
  branches?: string[];
  timeoutMs?: number;
  /** What fetches, for the log. */
  what: string;
  raw?: RawGit;
  warn?: (line: string) => void;
  /** The credential for the fetch itself (tests); default server/portalGit.ts: a cell's vault token, nothing on the main portal. */
  access?: (url: string) => PortalGitAccess;
}

const defaultRaw: RawGit = (args, o = {}) => run('git', args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...o.env }, timeoutMs: o.timeoutMs ?? 120_000, signal: o.signal });

/** The fetch's own git folder for a target: one per target path, under the data folder. */
export const scratchFor = (dataDir: string, gitDir: string) => path.join(dataDir, 'fetch-scratch', `${crypto.createHash('sha1').update(path.resolve(gitDir)).digest('hex').slice(0, 16)}.git`);

/** A refused or failed fetch comes back as a failed RunResult (stderr says why) and is logged through `warn`. */
export async function fetchBaseClone(o: BaseFetchOptions): Promise<RunResult> {
  const raw = o.raw ?? defaultRaw;
  const warn = o.warn ?? ((l: string) => console.warn(l));
  const remote = o.remote ?? 'origin';
  const fail = (why: string): RunResult => {
    warn(`base clone: ${o.what}: no fetch: ${why}`);
    return { code: 1, stdout: '', stderr: why };
  };
  const gitDir = gitFolderOf(o.basePath);
  if (!gitDir) return fail(`no git repository at ${o.basePath}`);
  if (!plainRefName(remote)) return fail(`refused by FF Factory: "${remote.slice(0, 80)}" is not a plain remote name (w7790)`);
  const ok = await approvedRemote(async (args) => {
    const r = await raw(['--git-dir', gitDir, ...args], { timeoutMs: 60_000 });
    return r.code === 0 ? r.stdout : undefined;
  }, `${o.what} in the base clone ${o.basePath}`, remote);
  if (ok.refused !== undefined) return fail(ok.refused);
  // Only the call that talks to GitHub gets the token (w11565).
  const access = (o.access ?? portalGitAccess)(ok.url);
  const withAccess: RawGit = (args, x = {}) => raw(args, args.includes('fetch') ? { ...x, env: { ...x.env, ...access.env } } : x);
  const res = await isolatedFetch({ raw: withAccess, gitDir, scratch: scratchFor(o.dataDir, gitDir), url: ok.url, remote, branches: o.branches, prune: !o.branches, timeoutMs: o.timeoutMs, message: `ff-factory: ${o.what} (w7790)` });
  return res.ok ? { code: 0, stdout: '', stderr: '' } : fail(`${res.line ?? 'the fetch failed'}${access.missing ? ` (${access.missing})` : ''}`);
}
