// The project whose work a call is (w11567, step 3c). One worker program is to serve every project of a computer, and each
// project's git and gh have their own login, their own fence (safeGit.ts setGitLauncher) and their own Claude Code folder. Those
// were one value per process; they are one ProjectRun per project now. Work started in inProject() finds its own project's, in
// all it awaits, its timers and its callbacks too. Work outside it finds the process's own, the only one while a daemon has one
// portal. A value set (setGitLauncher, setOwnGitEnv, setNetGitEnv, setOwnGhEnv, setProjectToken) is set for the project whose
// work sets it.
//
// The daemon's process.env is every project's: a login is never written there once the daemon runs.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { GitLaunch, GitRefusal, NetGitEnv } from './safeGit.ts';

type Env = Record<string, string | undefined>;

export interface ProjectRun {
  /** Its id, as the labels have it (scopeOf): whose work the daemon says it handles (machine/handling.ts). */
  name?: string;
  gitLauncher?: () => GitLaunch | GitRefusal;
  gitEnv?: Env;
  netGitEnv?: NetGitEnv;
  ghEnv?: (what: string) => Record<string, string>;
  /** Settles once `ghEnv` knows its token, or after `maxMs` (server/ownGh.ts ownGhReady). */
  ghReady?: (maxMs: number) => Promise<void>;
  /** The project's GitHub token for the daemon's own git and gh, in a child daemon that lends no login (projectEnv). */
  token?: string;
  /** Its workers' Claude Code folder, where that is not the process's own CLAUDE_CONFIG_DIR. */
  claudeDir?: string;
  /** Its own process.env (projectProcessEnv.ts), where it shares the process with another project. */
  env?: NodeJS.ProcessEnv;
  /** The names its daemon.json gives in "env": its agent hosts get those whatever the list says (hostEnvList.ts). */
  envNames?: readonly string[];
  /** Set where its daemon runs inside the main one's process: how it ends, for it may never end the process. */
  inside?: { end: (code: number) => void };
}

const own: ProjectRun = {};
const store = new AsyncLocalStorage<ProjectRun>();

export const projectNow = (): ProjectRun => store.getStore() ?? own;
export const inProject = <T>(p: ProjectRun, work: () => T): T => store.run(p, work);

/**
 * A value of a module that each project's work has its own of, where a `let` would be the last project's to set it. There is no
 * falling back to another's: a project that set none has none.
 */
export function perProject<T>(): { get now(): T | undefined; set now(v: T | undefined) } {
  const of = new WeakMap<ProjectRun, T>();
  return {
    get now() {
      return of.get(projectNow());
    },
    set now(v) {
      if (v === undefined) of.delete(projectNow());
      else of.set(projectNow(), v);
    },
  };
}

export function setProjectToken(token: string): void {
  projectNow().token = token;
}

/**
 * `env` as a program of this project starts with it: the project's token in place of the GH_TOKEN this process was started with.
 * One the caller gave itself, an empty one too, stays.
 */
export function projectEnv(env: Env = process.env): Env {
  const { token, claudeDir } = projectNow();
  const over: Env = {
    ...(token !== undefined && env.GH_TOKEN === process.env.GH_TOKEN ? { GH_TOKEN: token } : {}),
    ...(claudeDir !== undefined && env.CLAUDE_CONFIG_DIR === process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: claudeDir } : {}),
  };
  return Object.keys(over).length ? { ...env, ...over } : env;
}

/** The Claude Code folder of this project's workers; undefined: the user's own ~/.claude. */
export const claudeDirNow = (): string | undefined => projectNow().claudeDir ?? process.env.CLAUDE_CONFIG_DIR;
