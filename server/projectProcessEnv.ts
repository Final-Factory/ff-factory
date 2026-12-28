/**
 * w11567 step 4: `process.env` for each project's work. A child daemon sets its own login, temp folder, Claude Code folder and
 * more in its process's environment, and hundreds of places read them there. With two projects in one process each needs its own:
 * after splitProcessEnv(), `process.env` in a project's work (projectRun.ts, with `env` set) is that project's, and everywhere
 * else the process's. A program started there with no `env` gets that project's as well.
 *
 * Node's temp folder is that project's too. What it does not reach: a worker thread made with no `env` or with SHARE_ENV has the
 * process's; a value read when a file is loaded is whoever's loaded it.
 *
 * Nothing splits it yet: a daemon has one project.
 */
import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { projectNow } from './projectRun.ts';

/**
 * A copy of `from` that a project may write to without another seeing it, with the rules of the real one: a value is a string,
 * and on Windows a name is the same in any case (a plain copy has `Path` and answers nothing for `PATH`).
 */
export function ownProcessEnv(from: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const names = new Map<string, string>();
  const vars: NodeJS.ProcessEnv = {};
  const fold = (name: string) => (platform === 'win32' ? name.toUpperCase() : name);
  const put = (name: string, value: unknown) => {
    const key = names.get(fold(name)) ?? name;
    names.set(fold(name), key);
    vars[key] = String(value);
    return true;
  };
  const known = (name: string | symbol) => (typeof name === 'string' ? (names.get(fold(name)) ?? name) : name);
  for (const [name, value] of Object.entries(from)) if (value !== undefined) put(name, value);
  return new Proxy(vars, {
    get: (o, name) => Reflect.get(o, known(name)),
    has: (o, name) => Reflect.has(o, known(name)),
    getOwnPropertyDescriptor: (o, name) => Reflect.getOwnPropertyDescriptor(o, known(name)),
    set: (_, name, value) => typeof name === 'string' && put(name, value),
    defineProperty: (_, name, d) => typeof name === 'string' && put(name, d.value),
    deleteProperty: (o, name) => {
      if (typeof name === 'string') {
        const key = known(name) as string;
        names.delete(fold(name));
        return Reflect.deleteProperty(o, key);
      }
      return true;
    },
  });
}

let split = false;

/** From now on `process.env` is the project's whose work reads it. Once for the process, before a second project's work starts. */
export function splitProcessEnv(): void {
  if (split) return;
  split = true;
  const own = process.env;
  Object.defineProperty(process, 'env', { configurable: true, enumerable: true, get: () => projectNow().env ?? own });
  // On macOS and Linux node asks the system, whose answer is the main project's.
  const systems = os.tmpdir;
  os.tmpdir = () => {
    const env = projectNow().env;
    if (!env) return systems();
    const dir = process.platform === 'win32' ? env.TEMP || env.TMP : env.TMPDIR || env.TMP || env.TEMP;
    return dir ? dir.replace(/(?<=[^\\/:])[\\/]$/, '') : systems();
  };
  startWithOwnEnv();
}

/**
 * A program started with no `env`: node 24.22 gives it a copy of `process.env`, but 24.24 the system's own block, which is the
 * main project's. The prototype's spawn is under every asynchronous start, also one whose function was kept before the split.
 */
function startWithOwnEnv(): void {
  const proto = ChildProcess.prototype as unknown as { spawn(o: { env?: NodeJS.ProcessEnv | null; envPairs?: string[] }): unknown };
  const start = proto.spawn;
  proto.spawn = function (o) {
    const env = projectNow().env;
    if (env && !o.env) o.envPairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
    return start.call(this, o);
  };
  const sync = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const run = sync[name];
    sync[name] = (...args) => {
      const env = projectNow().env;
      const at = name !== 'execSync' && (Array.isArray(args[1]) || (args[1] == null && args.length > 2)) ? 2 : 1;
      const o = args[at] as { env?: unknown } | null | undefined;
      if (env && !o?.env) args[at] = { ...o, env };
      return run(...args);
    };
  }
  syncBuiltinESMExports();
}
