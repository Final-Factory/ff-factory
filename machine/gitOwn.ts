import fs from 'node:fs';
import path from 'node:path';

/**
 * w11526: what in a git folder (a bare repository, or the `.git` of a clone inside another) is somebody's own, not git's. Asked before
 * a light agent folder kept only for where its repositories are may go (machine/lightFolders.ts, lightFolderCap.placed).
 *
 * Counts, and keeps the folder: a file with a name git does not give, a hook that is neither a sample nor git-lfs's own, text of
 * somebody's own in info/exclude, info/attributes or description, any git-lfs object, and a file under logs or refs that is no reflog
 * and no ref. Does not count, as for an ordinary clone: what git writes by itself about commits it once had (a reflog, FETCH_HEAD,
 * ORIG_HEAD, refs/remotes), the last commit message, and the settings in config.
 */

/** What git itself keeps at the top of a bare repository. Anything else there is somebody's. */
const BARE_OWN = new Set(['HEAD', 'FETCH_HEAD', 'ORIG_HEAD', 'config', 'config.worktree', 'description', 'hooks', 'info', 'logs', 'objects', 'packed-refs', 'refs', 'reftable', 'shallow', 'branches', 'worktrees', 'gc.log']);
/** And in the `.git` of a checkout besides. */
const CHECKOUT_OWN = /^(index|sharedindex\.[0-9a-f]+|COMMIT_EDITMSG|AUTO_MERGE|REBASE_HEAD|fsmonitor--daemon(\.ipc)?)$/;

/** What git keeps directly in those of its folders where a person may have put a file. */
const INNER: Record<string, RegExp> = { hooks: /\.sample$/, info: /^(exclude|refs|attributes|sparse-checkout)$/, logs: /^(HEAD|refs)$/, branches: /^$/, objects: /^([0-9a-f]{2}|info|pack)$/, 'objects/info': /^(packs|commit-graphs?|alternates)$/, 'objects/pack': /^(pack-[0-9a-f]+\.(pack|idx|rev|keep|promisor|bitmap|mtimes)|multi-pack-index(-[0-9a-f]+\.(bitmap|rev)|\.d)?)$/ };
export const LOOSE_OBJECT = /^[0-9a-f]{38,62}$/;

const REFLOG_LINE = /^[0-9a-f]{40,64} [0-9a-f]{40,64} .*> \d+ [+-]\d{4}(\t.*)?$/;
const REF_TEXT = /^([0-9a-f]{40,64}|ref: refs\/\S+)\s*$/;
/** A reflog larger than this is not read, so it keeps the folder. */
const LOG_MAX = 32 * 1024 * 1024;

const LFS_HOOKS = new Set(['pre-push', 'post-checkout', 'post-commit', 'post-merge']);
/** Whether `text` is the hook `git lfs install` writes under `name`, with nothing added. */
function lfsHook(name: string, text: string): boolean {
  if (!LFS_HOOKS.has(name)) return false;
  const rest = text.split(/\r?\n/).filter((l) => l.trim() && l !== '#!/bin/sh');
  const [asks, runs] = rest;
  return rest.length === 2 && /^command -v git-lfs >\/dev\/null 2>&1 \|\| \{ (echo|printf) >&2 "[^"`$]*"( "[^"`$]*")?; exit \d; \}$/.test(asks!) && runs === `git lfs ${name} "$@"`;
}

/** Whether `dir` is a real folder with nothing in it but folders; one that cannot be read is not. */
async function onlyFolders(dir: string): Promise<boolean> {
  const names = (await fs.promises.lstat(dir).catch(() => undefined))?.isDirectory() ? await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => undefined) : undefined;
  if (!names) return false;
  for (const n of names) if (!n.isDirectory() || !(await onlyFolders(path.join(dir, n.name)))) return false;
  return true;
}

/** `file`'s text, '' when it is not there, or undefined when it could not be read or is no plain file. */
async function textOf(file: string, max = 1024 * 1024): Promise<string | undefined> {
  try {
    const st = await fs.promises.lstat(file);
    return st.isFile() && st.size <= max ? await fs.promises.readFile(file, 'utf8') : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
  }
}

/** The files under `at` (`rel` in the answer) whose text `ok` refuses, that are no plain files, or that cannot be read. */
async function oddUnder(at: string, rel: string, ok: (text: string) => boolean): Promise<string[]> {
  const names = await fs.promises.readdir(at, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : undefined));
  if (!names) return [`${rel} (could not be read)`];
  const odd: string[] = [];
  for (const n of names) {
    const [p, r] = [path.join(at, n.name), `${rel}/${n.name}`];
    if (n.isDirectory()) odd.push(...(await oddUnder(p, r, ok)));
    // A stash git cannot read is asked for by name, and said in its own words.
    else if (r !== 'refs/stash' && r !== 'logs/refs/stash') {
      const text = await textOf(p, LOG_MAX);
      // A lock git left behind may name a commit nothing else does.
      if (text === undefined || n.name.endsWith('.lock') || !ok(text)) odd.push(r);
    }
  }
  return odd;
}

/** What under `logs` and `refs` of the git folder or worktree record `at` is no reflog and no ref. */
export async function oddLogsAndRefs(at: string): Promise<string[]> {
  return [
    ...(await oddUnder(path.join(at, 'logs'), 'logs', (t) => t.split('\n').every((l) => !l || REFLOG_LINE.test(l)))),
    ...(await oddUnder(path.join(at, 'refs'), 'refs', (t) => REF_TEXT.test(t))),
  ];
}

/** Why the git folder `at` may hold what somebody put there, or undefined. `checkout`: it is the `.git` of one, not a bare repository. */
export async function ownInGit(at: string, checkout = false): Promise<string | undefined> {
  const names = await fs.promises.readdir(at).catch(() => undefined);
  if (!names) return 'it could not be read';
  const strange = names.filter((n) => !BARE_OWN.has(n) && n !== 'lfs' && !(checkout && CHECKOUT_OWN.test(n)));
  // git-lfs's pre-push hook makes an empty `lfs/tmp`; an LFS file in there may be nowhere else.
  if (names.includes('lfs') && !(await onlyFolders(path.join(at, 'lfs')))) strange.push('lfs');
  for (const [d, own] of Object.entries(INNER)) {
    if (!names.includes(d.split('/')[0]!)) continue;
    const inner = await fs.promises.readdir(path.join(at, d)).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' && d.includes('/') ? [] : undefined));
    if (!inner) return `its ${d} could not be read`;
    for (const n of inner.filter((n) => !own.test(n))) if (d !== 'hooks' || !lfsHook(n, (await textOf(path.join(at, d, n))) ?? '')) strange.push(`${d}/${n}`);
    if (d !== 'objects') continue;
    for (const x of inner.filter((n) => n.length === 2)) {
      const loose = await fs.promises.readdir(path.join(at, d, x)).catch(() => undefined);
      if (!loose) return `its ${d}/${x} could not be read`;
      strange.push(...loose.filter((n) => !LOOSE_OBJECT.test(n)).map((n) => `${d}/${x}/${n}`));
    }
  }
  strange.push(...(await oddLogsAndRefs(at)).filter((f) => !strange.includes(f)));
  if (strange.length) return `file(s) git did not put there: ${strange.slice(0, 5).join(', ')}`;
  for (const f of ['info/exclude', 'info/attributes', 'description']) {
    const text = await textOf(path.join(at, f));
    if (text === undefined) return `its ${f} could not be read`;
    const own = f === 'description' ? text.trim() && !text.startsWith('Unnamed repository; edit this file') : text.split('\n').some((l) => l.trim() && !l.startsWith('#'));
    if (own) return `text of somebody's own in its ${f}`;
  }
  return undefined;
}
