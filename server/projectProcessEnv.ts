/**
 * w11567 step 4: `process.env` for each project's work. A child daemon sets its own login, temp folder, Claude Code folder and
 * more in its process's environment, and hundreds of places read them there. With two projects in one process each needs its own:
 * after splitProcessEnv(), `process.env` in a project's work (projectRun.ts, with `env` set) is that project's, and everywhere
 * else the process's. A program started there gets that project's as well, for child_process reads `process.env` itself.
 *
 * What it does not reach: a worker thread made with no `env` or with SHARE_ENV has the process's, and so has os.tmpdir() on
 * macOS and Linux, which asks the system; a value read when a file is loaded is whoever's loaded it.
 *
 * Nothing splits it yet: a daemon has one project.
 */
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
}
