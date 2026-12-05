import fs from 'node:fs';
import path from 'node:path';
import { writeFresh } from './fsLink.ts';

/**
 * Where a worker's checkout keeps its work tree and git folder, from the folder's own layout and never from its config, for
 * the daemon's git in it (w7089; the S-1 and S-2 findings of the w7074 review of PR #1673,
 * https://github.com/Final-Factory/ff-factory/pull/1673#issuecomment-7261951588). One helper for every rescue path: saveWork
 * (server/saveWork.ts), the ffu slot rescue (machine/ffuSlots.ts rescueWork) and the move rescue (machine/moveRescue.ts, PR
 * #1673, whose pinCheckout this is).
 *
 * A worker writes its checkout's git config and `.git` freely. git takes a repository's `core.worktree` even when it found
 * `.git` by itself, and a `.git` file's gitdir as written, so before w7089 a worker that set one had the daemon's `git status`
 * and `git add -A` read a folder of the worker's choosing and push its files to the worker's branch (measured on BEAST,
 * git 2.56.1, server/checkoutPin.test.ts). A `core.worktree` an `include.path` pulls in is not taken (measured, same git).
 * The daemon runs at a higher integrity level than a fenced worker, so that folder could be one the worker cannot read.
 *
 * checkoutPin always pins GIT_WORK_TREE to the checkout: that alone closes the core.worktree read, and on a normal checkout git
 * finds that same work tree by itself, so it never changes what a save or a rescue does there. GIT_DIR (and GIT_COMMON_DIR for
 * a linked worktree) are pinned too when the layout is a normal one (pinCheckout), so a `.git` swapped between two calls is not
 * followed. A layout pinCheckout does not know, or a link inside the git folder where git writes (S-2: a junction at
 * .git/logs/refs/heads had git write a reflog in a folder of the worker's choosing), is only a `warning` for now (the warn
 * stage): the caller says it and goes on as before, so a checkout this check reads wrongly loses no work. Refusing them is a
 * separate change (the enforce stage), once the fleet's logs show no warning on a normal checkout.
 */

export interface Pinned {
  gitDir: string;
  commonDir: string;
  env: NodeJS.ProcessEnv;
}

/** The checkout a pin is for: its folder and, for a linked worktree, the repository whose worktrees/<id> it must be. */
export interface PinTarget {
  dir: string;
  /** The git folder of the repository a linked worktree belongs to (a sandbox's main clone, the ffu slots' shared clone). */
  commonDir?: string;
}

const short = (s: string) => s.trim().replace(/\s+/g, ' ').slice(0, 300);
const samePath = (a: string, b: string) => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);
const realOf = (p: string) => fs.realpathSync.native(p).replace(/[\\/]+$/, '');

/** Whether `p`'s real path is not its parent's real path plus its name: a junction, or a symlink anywhere below the root. */
export function leadsElsewhere(p: string): boolean {
  const abs = path.resolve(p);
  const parent = path.dirname(abs);
  if (parent === abs) return false;
  const want = path.join(fs.realpathSync.native(parent), path.basename(abs));
  const got = fs.realpathSync.native(abs);
  // w7100 (w7099's L1): case-blind on macOS too, as samePath, so a default (case-blind) APFS volume is not read as a link.
  return !samePath(got, want);
}

export function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink() || leadsElsewhere(p);
  } catch {
    return false;
  }
}

/** The git folder of a repository the daemon itself trusts (a machine's main clone): `<repo>/.git` when it is a folder, else the bare repository itself. */
export function repoGitDir(repo: string): string {
  const dot = path.join(repo, '.git');
  try {
    if (fs.lstatSync(dot).isDirectory()) return dot;
  } catch {
    // a bare clone
  }
  return repo;
}

/**
 * The strict pin (PR #1673's, the sixth review's S-1): the checkout's git folder and work tree as its layout has them, and the
 * environment that pins git to them, or why not. Refused: a `.git` that is a link or leads elsewhere; a `.git` file unless it
 * is `t.commonDir`'s own worktrees/<id> naming this checkout back; a git folder with a commondir file; object folders or packs
 * that are links; and alternates other than `stores` (object folders), since through them HEAD could name another
 * repository's commits.
 */
export function pinCheckout(t: PinTarget, stores: string[] = []): Pinned | { error: string } {
  const no = (why: string) => ({ error: `not pinned: ${why}, so it may not be this checkout's own git folder` });
  try {
    const dir = path.resolve(t.dir);
    const dot = path.join(dir, '.git');
    if (isLink(dir)) return no(`${dir} leads elsewhere`);
    const st = fs.lstatSync(dot);
    if (st.isSymbolicLink() || leadsElsewhere(dot)) return no('its .git is a link');
    let gitDir: string;
    let commonDir: string;
    if (st.isDirectory()) {
      gitDir = commonDir = realOf(dot);
    } else if (st.isFile()) {
      if (!t.commonDir) return no('its .git is a file naming a git folder elsewhere, and no repository it should be a worktree of was named');
      const m = /^gitdir: *(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'));
      if (!m) return no('its .git file names no git folder');
      commonDir = realOf(t.commonDir);
      const trees = path.join(commonDir, 'worktrees');
      if (isLink(trees)) return no(`${trees} is a link`);
      gitDir = realOf(path.resolve(dir, m[1]!));
      if (!samePath(path.dirname(gitDir), trees)) return no(`its .git file names ${short(m[1]!).slice(0, 160)}, not a worktree of ${t.commonDir}`);
      const back = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim();
      if (!samePath(realOf(path.resolve(gitDir, back)), realOf(dot))) return no(`its worktree entry ${path.basename(gitDir)} names another checkout`);
    } else return no('its .git is neither a folder nor a file');
    if (gitDir === commonDir && fs.existsSync(path.join(gitDir, 'commondir'))) return no('its git folder names another repository (commondir)');
    const objects = path.join(commonDir, 'objects');
    for (const p of [objects, path.join(objects, 'pack'), path.join(objects, 'info')]) if (fs.existsSync(p) && isLink(p)) return no(`its ${path.relative(commonDir, p)} is a link`);
    for (const e of fs.readdirSync(objects, { withFileTypes: true })) if (e.isSymbolicLink() || (e.isDirectory() && leadsElsewhere(path.join(objects, e.name)))) return no(`its objects/${e.name} is a link`);
    const pack = path.join(objects, 'pack');
    if (fs.existsSync(pack)) for (const e of fs.readdirSync(pack, { withFileTypes: true })) if (e.isSymbolicLink() || !e.isFile() || leadsElsewhere(path.join(pack, e.name))) return no(`its objects/pack/${e.name} is a link or not a file`);
    const alt = path.join(objects, 'info', 'alternates');
    if (fs.existsSync(alt)) {
      const ok = stores.flatMap((s) => {
        try {
          return [realOf(s)];
        } catch {
          return [];
        }
      });
      for (const l of fs.readFileSync(alt, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'))) {
        let r: string;
        try {
          r = realOf(path.resolve(objects, l));
        } catch {
          return no(`it borrows objects from ${short(l).slice(0, 160)}, which is not there`);
        }
        if (!ok.some((s) => samePath(s, r))) return no(`it borrows objects from ${short(l).slice(0, 160)}, not from this machine's main clone`);
      }
    }
    return { gitDir, commonDir, env: { GIT_DIR: gitDir, GIT_WORK_TREE: dir, ...(gitDir !== commonDir ? { GIT_COMMON_DIR: commonDir } : {}) } };
  } catch (e) {
    return no(`its git folder could not be read (${short((e as Error).message)})`);
  }
}

/** The record of a sandbox's untracked files that are not its worker's (server/saveWork.ts recordForeign), in its git folder. */
export const FOREIGN_FILE = 'ff-foreign-untracked.json';

/** How much of a git folder's refs and logs one look reads: a main clone's are a few thousand entries. */
const LINK_WALK_MAX = 50_000;

/** The files git writes in place (not through a lock file and a rename), so a hard link there writes through to another file. */
const IN_PLACE = new Set(['COMMIT_EDITMSG', 'FETCH_HEAD', FOREIGN_FILE]);

/** The top of a git folder where a commit, a branch move, a checkout or a reset writes (an lfs/ store another tool linked is not git's). */
const WRITTEN = new Set(['refs', 'logs', 'objects', 'HEAD', 'ORIG_HEAD', 'index', 'packed-refs', ...IN_PLACE]);

/**
 * S-2: the first link in the parts of a git folder a commit, a branch move or a checkout writes (refs/, logs/, the object
 * folders, the files at its top), or a hard link where git appends or writes in place (a reflog, COMMIT_EDITMSG), else nothing.
 * Through either git writes in a folder of the worker's choosing.
 */
export function gitFolderLinks(gitDirs: string[]): string | undefined {
  let seen = 0;
  const walk = (dir: string, rel: string, appended: boolean): string | undefined => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++seen > LINK_WALK_MAX) return `more than ${LINK_WALK_MAX} entries in its refs and logs, not all checked`;
      const p = path.join(dir, e.name);
      const r = `${rel}/${e.name}`;
      if (e.isSymbolicLink() || (e.isDirectory() && leadsElsewhere(p))) return `its ${r} is a link`;
      if (e.isDirectory()) {
        const w = walk(p, r, appended);
        if (w) return w;
      } else if (appended && fs.lstatSync(p).nlink > 1) return `its ${r} is a hard link`;
    }
    return undefined;
  };
  try {
    for (const g of [...new Set(gitDirs)]) {
      const name = path.basename(g);
      for (const e of fs.readdirSync(g, { withFileTypes: true })) {
        if (!WRITTEN.has(e.name)) continue;
        const p = path.join(g, e.name);
        if (e.isSymbolicLink() || (e.isDirectory() && leadsElsewhere(p))) return `its ${name}/${e.name} is a link`;
        if (e.isFile() && IN_PLACE.has(e.name) && fs.lstatSync(p).nlink > 1) return `its ${name}/${e.name} is a hard link`;
      }
      for (const sub of ['refs', 'logs']) {
        const d = path.join(g, sub);
        if (!fs.existsSync(d)) continue;
        const w = walk(d, `${name}/${sub}`, sub === 'logs');
        if (w) return w;
      }
      const objects = path.join(g, 'objects');
      if (fs.existsSync(objects)) for (const e of fs.readdirSync(objects, { withFileTypes: true })) if (e.isSymbolicLink() || (e.isDirectory() && leadsElsewhere(path.join(objects, e.name)))) return `its ${name}/objects/${e.name} is a link`;
    }
  } catch (e) {
    return `its git folder could not be read (${short((e as Error).message)})`;
  }
  return undefined;
}

/** What the daemon's git in a checkout runs with: `env` to add to every call, and `warning` when its layout is not a normal one. */
export interface CheckoutPin {
  env: NodeJS.ProcessEnv;
  /** Set when GIT_DIR is pinned too (a normal layout). */
  gitDir?: string;
  /** The warn stage's finding, for the caller to say ("w7089 warn: …"); git still runs, as before w7089, with the work tree pinned. */
  warning?: string;
}

/** The warn stage's pin: GIT_WORK_TREE always, GIT_DIR and GIT_COMMON_DIR on a normal layout, and what it found otherwise. */
export function checkoutPin(t: PinTarget, stores: string[] = []): CheckoutPin {
  const workTree = { GIT_WORK_TREE: path.resolve(t.dir) };
  const pin = pinCheckout(t, stores);
  if ('error' in pin) return { env: workTree, warning: `w7089 warn: ${pin.error}` };
  const links = gitFolderLinks([pin.gitDir, pin.commonDir]);
  return { env: pin.env, gitDir: pin.gitDir, ...(links ? { warning: `w7089 warn: ${links}, so git may write outside it` } : {}) };
}

/** The pin's environment alone, with no look for links (S-2): for git that only reads the checkout (a status, a log). */
export function readPinEnv(t: PinTarget, stores: string[] = []): NodeJS.ProcessEnv {
  const pin = pinCheckout(t, stores);
  return 'error' in pin ? { GIT_WORK_TREE: path.resolve(t.dir) } : pin.env;
}

/**
 * w7100, the enforce stage: what a warning does. "warn" says it and goes on (w7089); "enforce" refuses the save or the rescue
 * before git writes anything, so the work stays uncommitted where it is (a save) or the slot stays as it was (an ffu slot's
 * rescue). Set from the portal per machine (set_app_config checkoutPin): no one has to be at the machine to put "warn" back.
 */
export type CheckoutPinMode = 'warn' | 'enforce';

/** The environment variable that carries the mode to ffu-slot (machine/ffuSlots.ts), which the daemon sets on its agents and its sweep. */
export const CHECKOUT_PIN_VAR = 'FF_CHECKOUT_PIN';

/** A mode as written (the env var, a pushed config): "enforce" only when exactly that, anything else "warn". */
export const checkoutPinModeOf = (v: unknown): CheckoutPinMode => (v === 'enforce' ? 'enforce' : 'warn');

/**
 * w7100 (w7321's M1): the mode as the daemon last heard it, in a file under the worker install folder that it rewrites at
 * start and on every cleanup_config. An agent's environment is fixed when its host starts, so FF_CHECKOUT_PIN alone kept a
 * running agent on "enforce" after the portal flipped its machine back to "warn"; every ffu-slot run reads this file first.
 * A safety rail, not a lock: an agent that wants to can write either, as it could run git itself.
 */
export const checkoutPinFile = (root: string) => path.join(root, 'checkout-pin.json');

export function writeCheckoutPinFile(root: string, mode: CheckoutPinMode): void {
  // w7324's L3: not writeBeside, whose link check is for git folders: a worker root reached through a link (a Dev Drive move's
  // junction) must still get the file, or a running agent's old FF_CHECKOUT_PIN would stand again. A new file under a random
  // name, then a rename (writeFresh; w8340: the name was the pid and the time, which a job running as this user could guess).
  writeFresh(checkoutPinFile(root), `${JSON.stringify({ mode })}\n`, true);
}

/** The live mode: the daemon's file when it can be read, else the environment's (a daemon from before this writes no file). */
export function liveCheckoutPinMode(root: string, env: Record<string, string | undefined>): CheckoutPinMode {
  try {
    return checkoutPinModeOf((JSON.parse(fs.readFileSync(checkoutPinFile(root), 'utf8')) as { mode?: unknown }).mode);
  } catch {
    return checkoutPinModeOf(env[CHECKOUT_PIN_VAR]);
  }
}

export interface CheckoutPinConfig {
  default?: CheckoutPinMode;
  machines?: Record<string, CheckoutPinMode>;
}

/** The modes unset config means: LothDesktop first, the rest once LothDesktop runs it cleanly (lothsahn's go on w7100). */
export const DEFAULT_CHECKOUT_PIN: Required<CheckoutPinConfig> = { default: 'warn', machines: { lothdesktop: 'enforce' } };

const isPinMode = (v: unknown): v is CheckoutPinMode => v === 'warn' || v === 'enforce';

/** The mode of machine `machine` under config `c` (the portal's checkoutPin setting); a machine's own entry wins. */
export function checkoutPinMode(c: unknown, machine: string | undefined): CheckoutPinMode {
  const cfg = c && typeof c === 'object' ? (c as CheckoutPinConfig) : {};
  const m = (machine ?? '').toLowerCase();
  const own = cfg.machines && typeof cfg.machines === 'object' ? Object.entries(cfg.machines).find(([k]) => k.toLowerCase() === m)?.[1] : undefined;
  if (isPinMode(own)) return own;
  if (isPinMode(cfg.default)) return cfg.default;
  return DEFAULT_CHECKOUT_PIN.machines[m] ?? DEFAULT_CHECKOUT_PIN.default;
}

/** Whether `v` is a valid checkoutPin setting (set_app_config); a string is the reason it is not. */
export function checkoutPinConfigError(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'checkoutPin must be an object: { default?: "warn"|"enforce", machines?: { <machine id>: "warn"|"enforce" } }';
  const c = v as Record<string, unknown>;
  for (const k of Object.keys(c)) if (k !== 'default' && k !== 'machines') return `checkoutPin has no key "${k}" (default, machines)`;
  if (c.default !== undefined && !isPinMode(c.default)) return 'checkoutPin.default must be "warn" or "enforce"';
  if (c.machines !== undefined) {
    if (!c.machines || typeof c.machines !== 'object' || Array.isArray(c.machines)) return 'checkoutPin.machines must be an object of machine id to "warn" or "enforce"';
    for (const [k, m] of Object.entries(c.machines)) if (!isPinMode(m)) return `checkoutPin.machines.${k} must be "warn" or "enforce"`;
  }
  return undefined;
}

/** The refusal under enforce: the warning, what was not done, and the way back. */
export function pinRefusal(warning: string, what: string): string {
  return `refused (w7100 checkoutPin enforce): ${warning.replace(/^w7089 warn: /, '')}; ${what}. The way back without anyone at the machine: set_app_config checkoutPin {"machines":{"<this machine's id>":"warn"}}`;
}

/**
 * Write `file` (in a git folder the pin read) without following a link at its name (w7099's M1): a new file beside it, then
 * a rename over it, which replaces a symlink or a hard link instead of writing through it. Refused when its folder leads
 * elsewhere. The new file's name is random (w8340): a worker can write a sandbox's git folder, and on Windows 'wx' at a junction
 * or a dangling file link planted at the old name (the pid and the time) made its target; only a temp this made is removed.
 */
export function writeBeside(file: string, data: string): void {
  if (isLink(path.dirname(file))) throw new Error(`${path.dirname(file)} is a link: ${path.basename(file)} was not written`);
  writeFresh(file, data, true);
}
