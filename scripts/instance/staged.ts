// The cell updater's install by rename (w10862; docs/instances.md, "The staged install goes in by rename").
//
// The target is installed and built in a staging worktree while the portal still runs. After the stop its three folders
// (TREE) are renamed into the app folder and the old ones are renamed out to a set-aside folder beside it, so the portal is
// down for a few renames and not for an npm ci; a rollback is the same renames the other way.
//
// Each folder carries a stamp (STAMP) that names the commit it was installed and built for. The stamp is inside the folder,
// so it moves with it in the same rename: after a death at any step the stamps say what is where, and the same call
// (putTree) finishes the job from there, forward or back. A folder npm is still writing carries no stamp, so a half
// install is never taken for a whole one. No npm package: the updater runs before npm ci.

import fs from 'node:fs';
import path from 'node:path';

/** What an install and build leave in a checkout, each with a file that is there only once it is complete (npm writes its
 *  hidden lockfile last). */
export const TREE = [
  { dir: 'node_modules', whole: '.package-lock.json' },
  { dir: path.join('web', 'node_modules'), whole: '.package-lock.json' },
  { dir: path.join('web', 'dist'), whole: 'index.html' },
] as const;

export const STAMP = '.ff-tree.json';

/** How long one rename is retried: a virus scanner or a process that is still ending lets go within seconds. */
export const RENAME_RETRY_MS = 30_000;
const RENAME_WAIT_MS = 1000;
/** What Windows answers while something inside the folder is open. Any other error is not worth waiting for. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

const beside = (app: string, what: string) => `${app.replace(/[\\/]+$/, '')}-${what}`;
/** w9520: the staging worktree beside an instance's app folder, where the target is installed before the stop. */
export const stagingDir = (i: { app: string }) => beside(i.app, 'staging');
/** Where the folders a roll takes out of the app wait until it is verified: <app>-aside/<commit>/... */
export const asideDir = (i: { app: string }) => beside(i.app, 'aside');

export interface StagedDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  rename(from: string, to: string): void;
  build(app: string): Promise<void> | void;
}

/** The commit a folder is stamped with, or undefined: not there, half made, or made by hand. */
export function stampOf(folder: string): { commit: string; at: string } | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(folder, STAMP), 'utf8')) as { commit?: unknown; at?: unknown };
    return typeof s.commit === 'string' && /^[0-9a-f]{40}$/.test(s.commit) ? { commit: s.commit, at: String(s.at ?? '') } : undefined;
  } catch {
    return undefined;
  }
}

export function unstamp(root: string) {
  for (const t of TREE) fs.rmSync(path.join(root, t.dir, STAMP), { force: true });
}

/** Stamps a complete install in `root` with its commit. Returns why it did not (then putTree does not use it, and npm ci
 *  runs); it never throws, since an install that works is no failure of the commit. */
export function sealTree(root: string, commit: string, now: number, o: { movable?: boolean } = {}): string | undefined {
  try {
    return seal(root, commit, now, o);
  } catch (e) {
    try {
      unstamp(root);
    } catch {
      /* some stamps stay: they name what they were made for, and a tree with one missing is not whole */
    }
    return `stamping it failed: ${(e as Error).message}`;
  }
}

function seal(root: string, commit: string, now: number, o: { movable?: boolean }): string | undefined {
  const missing = TREE.filter((t) => !fs.existsSync(path.join(root, t.dir, t.whole)));
  const tied = o.movable && !missing.length ? pathsInto(root) : [];
  if (missing.length || tied.length) {
    unstamp(root);
    return missing.length ? `no complete ${missing.map((t) => t.dir).join(', ')}` : `${tied.length} file(s) or link(s) name its own path (${tied.slice(0, 3).join(', ')})`;
  }
  for (const t of TREE) {
    const fd = fs.openSync(path.join(root, t.dir, STAMP), 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify({ commit, at: new Date(now).toISOString() }) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  return undefined;
}

/** The commit all three folders in `root` are stamped with; 'mixed' when they differ or only some are; 'none'. */
export function treeCommit(root: string): string {
  const s = TREE.map((t) => stampOf(path.join(root, t.dir))?.commit);
  return s.every((c) => !c) ? 'none' : s[0] && s.every((c) => c === s[0]) ? s[0] : 'mixed';
}

/** The ways a path can be written in a file: as is, with forward slashes, and escaped for JSON or JavaScript. */
export function spellings(p: string): string[] {
  return [...new Set([p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\')])].map((x) => x.toLowerCase());
}

/**
 * What in an install names its own absolute path, and so breaks when it is moved: links (npm makes a `file:` dependency a
 * junction on Windows, which is always absolute) and the .bin shims. Only the places npm writes itself, so it costs a few
 * hundred reads; instance-staged.test.ts reads every text file of a real install, on Windows too.
 */
export function pathsInto(root: string): string[] {
  const names = spellings(path.resolve(root));
  const hit = (s: string) => names.some((n) => s.toLowerCase().includes(n));
  const out: string[] = [];
  const list = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  for (const mods of TREE.filter((t) => t.dir.endsWith('node_modules')).map((t) => path.join(root, t.dir))) {
    for (const e of list(mods).flatMap((x) => [x, ...(x.isDirectory() && (x.name.startsWith('@') || x.name === '.bin') ? list(path.join(mods, x.name)) : [])])) {
      const file = path.join(e.parentPath, e.name);
      const shim = e.isFile() && (path.basename(e.parentPath) === '.bin' || e.name === '.package-lock.json');
      if (e.isSymbolicLink() ? hit(fs.readlinkSync(file)) : shim && hit(fs.readFileSync(file, 'utf8'))) out.push(path.relative(root, file));
    }
  }
  return out;
}

/** Renames a folder, retried while something holds it. */
async function move(from: string, to: string, d: StagedDeps) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const until = d.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      d.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!BUSY.has(code) || d.now() >= until) throw new Error(`renaming ${from} to ${to} failed (${code || (e as Error).message})${BUSY.has(code) ? `, retried for ${RENAME_RETRY_MS / 1000} s` : ''}`);
      await d.sleep(RENAME_WAIT_MS);
    }
  }
}

/** Takes whatever is at app/<dir> out, to the set-aside folder of the commit it is stamped with. */
async function takeOut(i: { app: string }, dir: string, d: StagedDeps): Promise<number> {
  const from = path.join(i.app, dir);
  if (!fs.existsSync(from)) return 0;
  const commit = stampOf(from)?.commit;
  let to = path.join(asideDir(i), commit ?? 'half', dir);
  for (let n = 1; fs.existsSync(to); n++) to = path.join(asideDir(i), `half-${n}`, dir);
  await move(from, to, d);
  return 1;
}

/**
 * Makes the app folder's install that of `commit`, whatever an earlier try or a death left: by renames when a whole one is
 * at hand (in the app already, in staging or set aside), else by npm ci. It ends with all three folders of one commit or
 * throws as build does. Returns the log's words for how.
 */
export async function putTree(i: { app: string }, commit: string, d: StagedDeps): Promise<string> {
  const began = d.now();
  const places = [i.app, stagingDir(i), path.join(asideDir(i), commit)];
  const from = TREE.map((t) => places.find((p) => stampOf(path.join(p, t.dir))?.commit === commit));
  let why = '';
  if (from.every((p) => p)) {
    let moved = 0;
    try {
      for (const [k, t] of TREE.entries()) {
        if (from[k] === i.app) continue;
        moved += await takeOut(i, t.dir, d);
        await move(path.join(from[k]!, t.dir), path.join(i.app, t.dir), d);
        moved++;
      }
      return moved ? `put in place by ${moved} renames in ${((d.now() - began) / 1000).toFixed(1)} s, no npm ci` : 'in place already, no npm ci';
    } catch (e) {
      why = (e as Error).message;
    }
  } else {
    why = `no complete install of it at hand (${TREE.filter((_, k) => !from[k]).map((t) => t.dir).join(', ')} missing)`;
    // Keep another commit's install for a rollback, rather than let npm ci delete it. Best effort: npm ci clears the rest.
    try {
      for (const t of TREE) {
        const there = stampOf(path.join(i.app, t.dir))?.commit;
        if (there && there !== commit) await takeOut(i, t.dir, d);
      }
    } catch (e) {
      why += `; ${(e as Error).message}`;
    }
  }
  d.log(`  FALLBACK in ${i.app}: ${why}; running npm ci with the portal stopped`);
  unstamp(i.app); // before npm touches it: from here to the seal it is nobody's whole install
  await d.build(i.app);
  const unsealed = sealTree(i.app, commit, d.now());
  return `installed by npm ci${unsealed ? ` (not stamped: ${unsealed})` : ''}`;
}
