import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBytes, type AgentGitDeps } from './agentGit.ts';
import { labelProblemOf, readProblem } from './agentNode.ts';
import { isLink, openRegular, readRegularFile } from './fsLink.ts';
import { PINNED_AGY, PINNED_GH, PINNED_GITLEAKS, PINNED_SHELLCHECK, PINNED_UV, type PinnedTarget, type PinnedTool } from './uvGhPin.ts';

/**
 * The uv and gh on a Windows worker root (w7004 step 2, docs/worker-install.md "The agent tools"): `<root>\tools\uv`
 * (uv.exe, uvx.exe) and `<root>\tools\gh` (bin\gh.exe, as gh's zip lays it out), the pins in uvGhPin.ts. Placed like the agent
 * Git (agentGit.ts) and for the same reasons: `worker.ts tools` puts them there at Medium, each in a stage of this run's own,
 * checked and run once before it replaces the folder. Only the daemon and `worker.ts tools` write them (MEDIUM_TOOLS in
 * machine/lowIntegrity.ts, w7004 step 3a): a copy unpacked in a stage under `tools`, which is Medium, inherits Medium and is
 * given no label, so Low workers read and run it and write none. A copy a Low worker could write (every one placed before step
 * 3a was labelled Low) or a Low agent cannot read or run is not current: it is replaced from a fresh download (labelsProblem).
 * Step 3b: the daemon runs the uv (the Unity MCP's uvx, its cache warm-up and the prune) from `tools\uv` once a stamp check
 * passes (pinnedUvReady); step 4: the daemon and agents run the gh from `tools\gh` the same way (pinnedGhReady). A failure only says WARNING and returns undefined, so
 * the install goes on as it was (lothsahn's lockout rule). It writes only under the root; on C: it only runs Windows' own tar.exe and icacls (to read labels).
 */

export interface AgentUvGhDeps extends Pick<AgentGitDeps, 'exec' | 'say' | 'platform' | 'download' | 'now'> {
  /** Windows' own tar.exe (bsdtar reads zip); tests name another. */
  tar?: string;
  /** process.arch by default. */
  arch?: string;
  /** Tests: the digest to expect instead of the pinned one. */
  sha256?: string;
  /** The first wait before a held rename is tried again, in ms (each later wait one more of it); tests pass 0. Default 1000. */
  retryMs?: number;
}

/** What one of the two tools is on Windows. */
interface Spec {
  /** The folder's name in `<root>\tools`, and the stamp's (`<name>.json`). */
  name: 'uv' | 'gh' | 'agy' | 'shellcheck' | 'gitleaks';
  label: string;
  pin: PinnedTool;
  /** The programs, relative to the folder: each is hashed into the stamp; the first says the version. */
  exes: string[];
  /** The version a `--version` line says, or undefined. */
  says: (stdout: string) => string | undefined;
  /** Lays the unpacked archive out as `exes` name it, before anything is checked or run (agy: antigravity.exe to bin\agy.exe; shellcheck and gitleaks: their .exe into bin). */
  arrange?: (unpacked: string) => void;
  /** What the placed line says it is for. */
  use?: string;
}

const UV: Spec = { name: 'uv', label: 'Agent uv', pin: PINNED_UV, exes: ['uv.exe', 'uvx.exe'], says: (s) => /^uv (\S+)/.exec(s.trim())?.[1] };
const GH: Spec = { name: 'gh', label: 'Agent gh', pin: PINNED_GH, exes: [path.join('bin', 'gh.exe')], says: (s) => /^gh version (\S+)/.exec(s.trim())?.[1] };
/**
 * Google's Antigravity CLI (w8014): the zip holds antigravity.exe alone, which Google's installer names agy.exe, so it is
 * moved to bin\agy.exe (its own folder, so PATH gets that and nothing else). `--version` prints the bare version.
 */
const AGY: Spec = {
  name: 'agy',
  label: 'Agent agy',
  pin: PINNED_AGY,
  exes: [path.join('bin', 'agy.exe')],
  says: (s) => /^v?(\d[\w.]*)$/.exec(s.trim())?.[1],
  arrange: (u) => {
    fs.mkdirSync(path.join(u, 'bin'), { recursive: true });
    fs.renameSync(path.join(u, 'antigravity.exe'), path.join(u, 'bin', 'agy.exe'));
  },
  use: 'on agents\' PATH, w8014',
};
/**
 * ShellCheck and gitleaks (w8987, `npm run prepush`'s two checks): each zip holds the program at its top (beside the licence and
 * a readme), moved to bin\<name>.exe so PATH gets that folder and nothing else. `shellcheck --version` prints four lines, the
 * second `version: 0.11.0`; `gitleaks --version` prints `gitleaks version 8.30.1`.
 */
const moveIntoBin = (u: string, name: string) => {
  fs.mkdirSync(path.join(u, 'bin'), { recursive: true });
  fs.renameSync(path.join(u, `${name}.exe`), path.join(u, 'bin', `${name}.exe`));
};
const SHELLCHECK: Spec = {
  name: 'shellcheck',
  label: 'Agent shellcheck',
  pin: PINNED_SHELLCHECK,
  exes: [path.join('bin', 'shellcheck.exe')],
  says: (s) => /^version:\s*(\S+)/m.exec(s)?.[1],
  arrange: (u) => moveIntoBin(u, 'shellcheck'),
  use: "on agents' PATH, w8987",
};
const GITLEAKS: Spec = {
  name: 'gitleaks',
  label: 'Agent gitleaks',
  pin: PINNED_GITLEAKS,
  exes: [path.join('bin', 'gitleaks.exe')],
  says: (s) => /^gitleaks version (\S+)/.exec(s.trim())?.[1],
  arrange: (u) => moveIntoBin(u, 'gitleaks'),
  use: "on agents' PATH, w8987",
};

export const agentUvDir = (root: string) => path.join(root, 'tools', 'uv');
export const agentGhDir = (root: string) => path.join(root, 'tools', 'gh');
export const agentUvStamp = (root: string) => path.join(root, 'tools', 'uv.json');
export const agentGhStamp = (root: string) => path.join(root, 'tools', 'gh.json');
export const agentAgyDir = (root: string) => path.join(root, 'tools', 'agy');
export const agentAgyStamp = (root: string) => path.join(root, 'tools', 'agy.json');
export const agentShellcheckDir = (root: string) => path.join(root, 'tools', 'shellcheck');
export const agentShellcheckStamp = (root: string) => path.join(root, 'tools', 'shellcheck.json');
export const agentGitleaksDir = (root: string) => path.join(root, 'tools', 'gitleaks');
export const agentGitleaksStamp = (root: string) => path.join(root, 'tools', 'gitleaks.json');

/** What a placement leaves: where the tool is, and whether this run put it there. */
export type AgentUvGhResult = { dir: string; status: 'current' | 'installed' };

/**
 * `tree`: `files` holds every file of the copy, not only its programs (w7064 review). A stamp without it is from before step
 * 3a, when the folder was Low: a worker could have added a file beside the programs (a DLL uv.exe loads), and the daemon's
 * Medium pass, which runs before `worker.ts tools` on an update, relabels such a copy Medium, so its labels no longer show it.
 */
type Stamp = { version: string; archive: string; tree?: true; files: Record<string, string>; sizes?: Record<string, number> };

/**
 * The SHA-256 of regular file `file`, which must hold exactly `size` bytes (the size the walk saw: a file renamed in since, a
 * sparse gigabyte one, is refused from its size, never read), read in 1 MiB chunks through openRegular (no FIFO, link or folder,
 * opened without waiting for a writer: the daemon hashes copies a worker may write, w8106). Throws on a refusal.
 */
export function sha256File(file: string, size: number): string {
  const o = openRegular(file, size);
  if (!('fd' in o)) throw new Error('missing' in o ? `${file} is gone` : o.refused);
  try {
    if (o.size !== size) throw new Error(`${file} holds ${o.size} bytes, not the ${size} it had when looked at`);
    const h = crypto.createHash('sha256');
    const b = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, size)));
    for (let left = size; left > 0; ) {
      const n = fs.readSync(o.fd, b, 0, Math.min(b.length, left), null);
      if (n === 0) throw new Error(`${file} ended before its ${size} bytes`);
      h.update(b.subarray(0, n));
      left -= n;
    }
    return h.digest('hex');
  } finally {
    fs.closeSync(o.fd);
  }
}

/** What a walk of a folder a worker may write is held to: every entry (folders, links and the rest too) counts against `maxEntries`; a folder deeper than `maxDepth` is too deep. */
export interface WalkLimits {
  maxEntries?: number;
  maxDepth?: number;
}

/**
 * What is under `dir` from lstat calls alone, nothing opened or read (w8106, review 16): each regular file's size (names
 * '/'-separated, sorted), those with another hard link, and `odd`, every entry that is neither a regular file nor a real folder
 * (a link, a junction, a FIFO, a device). A folder that is a link or a junction is never entered. Past the limits (`over`) the
 * walk stops where it is: a folder is read entry by entry (opendir), never whole, so 100,000 empty folders cost no more than the
 * limit. `visit` hears every entry's lstat (the memo's signature).
 */
export function inventory(dir: string, limits: WalkLimits = {}, visit?: (rel: string, st: fs.Stats) => void): { sizes: Record<string, number>; linked: string[]; odd: string[]; over: boolean } {
  const maxEntries = limits.maxEntries ?? Infinity;
  const maxDepth = limits.maxDepth ?? Infinity;
  // no prototype: a file named __proto__ is a key like any other (w8106 review 4)
  const sizes: Record<string, number> = Object.create(null);
  const linked: string[] = [];
  const odd: string[] = [];
  let seen = 0;
  let over = false;
  // the top folder too is never a link or a junction (w8106 review 3: a link at the copy's folder was walked and hashed outside)
  const top = fs.lstatSync(dir);
  if (!top.isDirectory() || isLink(dir)) throw new Error(`${dir} is ${top.isSymbolicLink() || isLink(dir) ? 'a link or a junction' : 'not a folder'}`);
  const walk = (rel: string, depth: number, want: fs.Stats) => {
    if (depth > maxDepth) {
      over = true;
      return;
    }
    const names: string[] = [];
    const at = path.join(dir, rel);
    const d = fs.opendirSync(at);
    // the folder opened is the one looked at: one swapped for a link between the lstat and the open is refused (its names unread)
    const now = fs.lstatSync(at);
    if (now.ino !== want.ino || now.dev !== want.dev || !now.isDirectory() || isLink(at)) {
      d.closeSync();
      throw new Error(`${at} was replaced while it was walked`);
    }
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        if (++seen > maxEntries) {
          over = true;
          return;
        }
        names.push(e.name);
      }
    } finally {
      d.closeSync();
    }
    for (const n of names.sort()) {
      if (over) return;
      const r = rel ? `${rel}/${n}` : n;
      const p = path.join(dir, r);
      const st = fs.lstatSync(p);
      visit?.(r, st);
      if (st.isDirectory()) {
        if (isLink(p)) odd.push(r);
        else walk(r, depth + 1, st);
      } else if (st.isFile() && !(process.platform === 'win32' && isLink(p))) {
        sizes[r] = st.size;
        if (st.nlink > 1) linked.push(r);
      } else odd.push(r);
    }
  };
  walk('', 1, top);
  return { sizes, linked, odd, over };
}

/**
 * Every regular file under `dir` ('/'-separated, sorted) with its SHA-256 and its size, and those with another hard link. Throws
 * on any `odd` entry (inventory: a link, a junction, a FIFO, a device), which it never follows or hashes: a copy holding one is
 * never "exactly the stamped files" (w8106 review: a caller comparing only `files` must not pass a planted link).
 */
export function tree(dir: string): { files: Record<string, string>; sizes: Record<string, number>; linked: string[]; odd: string[] } {
  const inv = inventory(dir);
  if (inv.odd.length) throw new Error(`${dir} holds an entry that is not a regular file or a folder (${inv.odd.slice(0, 3).join(', ')}${inv.odd.length > 3 ? ', ...' : ''})`);
  const files: Record<string, string> = Object.create(null);
  for (const [r, size] of Object.entries(inv.sizes)) files[r] = sha256File(path.join(dir, r), size);
  return { files, sizes: inv.sizes, linked: inv.linked, odd: inv.odd };
}

/**
 * fs.rmSync with a guard: `target` must be absolute and strictly inside the absolute `base` (`<appDir>/tools` or
 * `<root>/tools`), or it throws and removes nothing. An earlier draft spelled these paths with path.win32 on a POSIX host,
 * got `.` from dirname and removed its own working folder (w8105): every removal here goes through this.
 */
export function rmInside(base: string, target: string, opts: fs.RmOptions = { recursive: true, force: true }): void {
  const rel = path.relative(base, target);
  if (!path.isAbsolute(base) || !path.isAbsolute(target) || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused to remove ${JSON.stringify(target)}: not an absolute path inside ${JSON.stringify(base)}`);
  }
  fs.rmSync(target, opts);
}

/** The error codes Windows gives a rename of a folder while a file in it is held open (a scanner, an indexer, a program still running). */
const HELD = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * fs.renameSync, tried again on a held folder (w9875): Windows refuses to rename a folder while any file under it is open
 * without delete sharing, and a virus scanner opens a program just written or just run (the unpacked one ran `--version` a
 * moment before) for a while. Six tries, waiting `retryMs`, then twice, three times it, and so on (15 s at the default); the
 * last error is thrown. Any other error is thrown at once.
 */
export async function renameHeld(from: string, to: string, retryMs = 1000, tries = 6): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= tries - 1 || !HELD.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((res) => setTimeout(res, retryMs * (i + 1)));
    }
  }
}

/** A stage or a put-aside copy this old is a crashed run's (w7041 review N2, N3), never one in flight. */
export const LEFTOVER_MS = 60 * 60_000;

/**
 * Removes this tool's own stages (`<name>-<version>.part-<ts>`, and the fixed `<name>-<version>.part` of before) and
 * put-aside copies (`<name>.old-<ts>`) an hour old or more, or an hour or more in the future (a clock set back). The age of
 * one with a time in its name is that time, never its mtime: a rename keeps the mtime of the copy put aside (w7047 review),
 * so a fresh `.old-<ts>` can carry a months-old one. Never throws; one it cannot remove (a program still running from it on
 * Windows, w8273) stays for the next run, and its name is returned.
 */
export function tidyLeftovers(tools: string, name: string, now: number): string[] {
  let entries: string[];
  const held: string[] = [];
  try {
    entries = fs.readdirSync(tools);
  } catch {
    return held;
  }
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const timed = new RegExp(`^(?:${esc}-\\d[\\w.]*\\.part|${esc}\\.old)-(\\d+)$`);
  const fixed = new RegExp(`^${esc}-\\d[\\w.]*\\.part$`);
  for (const e of entries) {
    const p = path.join(tools, e);
    try {
      const at = timed.exec(e)?.[1];
      const when = at !== undefined ? Number(at) : fixed.test(e) ? fs.statSync(p).mtimeMs : undefined;
      if (when !== undefined && Math.abs(now - when) >= LEFTOVER_MS) rmInside(tools, p);
    } catch {
      // one in use stays for the next run
      held.push(e);
    }
  }
  return held;
}

/** What `stamped` refuses to look at, for a folder a worker may write: past the walk's limits (every entry counts), or more than `maxBytes` in all its files. */
export interface StampLimits extends WalkLimits {
  maxBytes?: number;
}

/**
 * Whether the copy at `dir` is the pinned one, from its stamp: it names the pinned archive, it is a whole-tree stamp (w7064
 * review), and the files there are exactly the stamped ones, regular files only, none with another hard link; else false and why. As agentGit.ts: a Low worker writes here, so a program is never run to ask (w5717).
 *
 * The daemon asks this about copies a worker can write (the sccache on macOS and Linux), and never stops its event loop on what a
 * worker made (w8106): the stamp is read as a small regular file (readRegularFile: a FIFO or a link there is refused), the names,
 * kinds and sizes are compared with the stamp from lstat calls alone (a bounded walk with `limits`), and a copy that differs
 * there, holds an entry that is no regular file, or is over `limits` is refused without a byte hashed. Only then are the files
 * hashed, each opened without waiting for a writer and held to the size the walk saw.
 */
export function stamped(s: Pick<Spec, 'exes'> & { pin: Pick<PinnedTool, 'version'> }, dir: string, stampFile: string, archive: string, limits: StampLimits = {}): { ok: boolean; why: string } {
  if (!s.exes.every((e) => fs.lstatSync(path.join(dir, e), { throwIfNoEntry: false }) !== undefined)) return { ok: false, why: 'none there' };
  let read;
  try {
    read = readRegularFile(stampFile);
  } catch (e) {
    return { ok: false, why: `no stamp of its install (${stampFile}: ${(e as Error).message})` };
  }
  if (!('text' in read)) return { ok: false, why: `no stamp of its install (${stampFile}${'refused' in read ? `: ${read.refused}` : ''})` };
  try {
    const st = JSON.parse(read.text) as Stamp;
    if (st.version !== s.pin.version || st.archive !== archive) return { ok: false, why: `a stamp of another build (${stampFile})` };
    if (st.tree !== true) return { ok: false, why: `a stamp from before w7004 step 3a, when a Low worker could write it (${stampFile})` };
    const now = inventory(dir, limits);
    const list = (names: string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''}`;
    if (now.over) return { ok: false, why: `more than ${limits.maxEntries ?? 'any number of'} entries, or folders more than ${limits.maxDepth ?? 'any'} deep` };
    if (now.odd.length) return { ok: false, why: `an entry that is not a regular file (${list(now.odd)})` };
    const want = st.files ?? {};
    const has = (o: object, k: string) => Object.hasOwn(o, k);
    const changed = [...new Set([...Object.keys(want), ...Object.keys(now.sizes)])]
      .filter((k) => !has(want, k) || !has(now.sizes, k) || (st.sizes !== undefined && st.sizes[k] !== now.sizes[k]))
      .sort();
    if (changed.length) return { ok: false, why: `files that are not the ones stamped in ${stampFile} (${list(changed)})` };
    const bytes = Object.values(now.sizes).reduce((x, y) => x + y, 0);
    if (limits.maxBytes !== undefined && bytes > limits.maxBytes) return { ok: false, why: `${bytes} bytes in its files, more than the ${limits.maxBytes} it is checked up to` };
    if (now.linked.length) return { ok: false, why: `a file with another hard link (${list(now.linked)})` };
    const differs = Object.keys(want)
      .sort()
      .filter((k) => sha256File(path.join(dir, k), now.sizes[k]!) !== want[k]);
    if (differs.length) return { ok: false, why: `files that are not the ones stamped in ${stampFile} (${list(differs)})` };
    return { ok: true, why: 'stamped' };
  } catch (e) {
    return { ok: false, why: `no stamp of its install (${stampFile})${e instanceof Error && !(e instanceof SyntaxError) ? `: ${e.message}` : ''}` };
  }
}

/**
 * Why a Low worker could write the copy at `dir`, or a Low agent could not read or run it, from `icacls <dir> /T /C`
 * (agentNode.ts labelProblem and readProblem, as for the node): a copy labelled Low keeps that label, and its bytes still match
 * its stamp. Output that cannot be read, or an icacls that fails or throws, counts against the copy: it is put there again,
 * which needs nobody.
 */
export async function labelsProblem(dir: string, d: Pick<AgentUvGhDeps, 'exec'>): Promise<string | undefined> {
  try {
    const r = await d.exec('icacls', [dir, '/T', '/C'], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) return `labels that could not be read (icacls ${r.code}: ${(r.stderr || r.stdout).trim().slice(-200)})`;
    const write = await labelProblemOf(r.stdout, dir, d);
    if (write) return `labels that let a Low worker write it: ${write}`;
    const read = readProblem(r.stdout);
    return read && `labels that Low agents cannot read or run (${read})`;
  } catch (e) {
    return `labels that could not be read (${(e as Error).message})`;
  }
}

/** How long a program just written may take to say its version: the second try is for a busy computer or a scanner still reading it (w11165). */
const VERSION_WAITS_MS = [30_000, 180_000];

/**
 * Why `exe --version` is not `want`, or nothing when it is. One that did not answer in time is asked once more and given longer:
 * slow is not broken (w11165: BEAST's updates refused a good rustc, agy and gh, saying only "says nothing"). Any other answer
 * counts at once, and what is said names the time limit, or the exit code and what the program printed.
 */
export async function versionProblem(exe: string, what: string, want: string, says: (stdout: string) => string | undefined, d: Pick<AgentUvGhDeps, 'exec'>): Promise<string | undefined> {
  for (const timeoutMs of VERSION_WAITS_MS) {
    const r = await d.exec(exe, ['--version'], { timeoutMs });
    if (r.code === 0) {
      const got = says(r.stdout);
      return got === want ? undefined : `${what} says ${got || 'nothing'}, not ${want}`;
    }
    // worker.ts exec's words for a program it ended at its time limit.
    if (!/\(stopped after \d+ s\)/.test(r.stderr)) return `${what} did not say its version (exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(-200) || 'it printed nothing'})`;
  }
  return `${what} did not answer in ${VERSION_WAITS_MS.map((t) => t / 1000).join(' s, then ')} s: this computer may be too busy`;
}

async function ensure(root: string, d: AgentUvGhDeps, s: Spec): Promise<AgentUvGhResult | undefined> {
  if (d.platform !== 'win32') return undefined;
  const dir = path.join(root, 'tools', s.name);
  const stampFile = path.join(root, 'tools', `${s.name}.json`);
  const target = `${d.platform}-${d.arch ?? process.arch}` as PinnedTarget;
  const asset = s.pin.assets[target];
  if (!asset) {
    d.say(`${s.label}: no pinned ${s.name} ${s.pin.version} build for ${target}; none is placed.`);
    return undefined;
  }
  const want = d.sha256 ?? asset.sha256;
  const tools = path.dirname(dir);
  const run = (d.now ?? Date.now)();
  // This run's own stage (w7041 review N3): two installs at once on one root never remove each other's.
  const stage = path.join(tools, `${s.name}-${s.pin.version}.part-${run}`);
  let old: string | undefined;
  try {
    const held = tidyLeftovers(tools, s.name, run);
    if (held.length) d.say(`${s.label}: ${held.join(', ')} in ${tools} ${held.length === 1 ? 'is' : 'are'} still held and stay${held.length === 1 ? 's' : ''} for a later run (w8273).`);
    let st = stamped(s, dir, stampFile, want);
    // Its bytes are the pinned ones, but who could write them is in its labels, which only a fresh copy resets.
    if (st.ok) {
      const bad = await labelsProblem(dir, d);
      if (bad) st = { ok: false, why: bad };
    }
    if (st.ok) {
      d.say(`${s.label}: ${s.pin.version} at ${dir} (current).`);
      return { dir, status: 'current' };
    }
    if (st.why !== 'none there') d.say(`${s.label}: the ${s.name} at ${dir} has ${st.why}; it is replaced from a fresh download.`);
    fs.mkdirSync(stage, { recursive: true });
    const bytes = await (d.download ?? fetchBytes)(`${s.pin.base}/${asset.file}`);
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sum !== want) throw new Error(`${asset.file} has SHA-256 ${sum}, not the pinned ${want}`);
    const zip = path.join(stage, asset.file);
    fs.writeFileSync(zip, bytes);
    const unpacked = path.join(stage, s.name);
    fs.mkdirSync(unpacked);
    const tar = d.tar ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const x = await d.exec(tar, ['-xf', zip, '-C', unpacked], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`the ${s.name} archive did not unpack: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    fs.rmSync(zip, { force: true });
    if (s.arrange) {
      try {
        s.arrange(unpacked);
      } catch (e) {
        throw new Error(`the unpacked ${s.name} archive is not laid out as expected: ${(e as Error).message}`);
      }
    }
    const missing = s.exes.find((e) => !fs.existsSync(path.join(unpacked, e)));
    if (missing) throw new Error(`the unpacked archive holds no ${missing}`);
    // Only the copy this run unpacked is run, in its own folder, never the installed one (w5717).
    const wrong = await versionProblem(path.join(unpacked, s.exes[0]!), `the unpacked ${s.name}`, s.pin.version, s.says, d);
    if (wrong) throw new Error(wrong);
    if (fs.existsSync(dir)) {
      old = path.join(tools, `${s.name}.old-${run}`);
      try {
        await renameHeld(dir, old, d.retryMs);
      } catch (e) {
        d.say(`${s.label}: the ${s.name} at ${dir} is in use (${(e as NodeJS.ErrnoException).code}); it stays until the next rollout.`);
        fs.rmSync(stage, { recursive: true, force: true });
        return undefined;
      }
    }
    try {
      await renameHeld(unpacked, dir, d.retryMs);
    } catch (e) {
      // w9875 (BEAST's gitleaks, LothDesktop's gh): the unpacked folder stayed held through every try, which refuses a rename
      // of the folder but not a read of its files, so they are copied into place instead; the stamp below hashes the copy. A
      // copy that fails leaves nothing half there: the catch below puts the old copy back.
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!HELD.has(code)) throw e;
      try {
        fs.cpSync(unpacked, dir, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      } catch (c) {
        try {
          rmInside(tools, dir);
        } catch {
          // left for the next run, which finds an unstamped copy and replaces it
        }
        throw new Error(`${(e as Error).message}; copying it into place instead failed too: ${(c as Error).message}`);
      }
      d.say(`${s.label}: ${unpacked} was still held (${code}) after every try to move it, so its files were copied to ${dir} instead.`);
    }
    fs.writeFileSync(stampFile, `${JSON.stringify({ version: s.pin.version, archive: want, tree: true, files: tree(dir).files } satisfies Stamp)}\n`);
    try {
      fs.rmSync(stage, { recursive: true, force: true });
    } catch {
      // a stage still held stays for tidyLeftovers: the new copy is in place and stamped (w9875)
    }
    // w8273: the new copy is in place and stamped. On Windows a program still running from the copy put aside (an agent's
    // agy.exe, measured on LothDesktop) lets its folder be renamed but not its file removed (EPERM), so a removal that fails
    // here is no failure of the install: the copy stays aside, and tidyLeftovers removes it on a later run once nothing holds it.
    if (old) {
      try {
        rmInside(tools, old);
      } catch (e) {
        d.say(`${s.label}: the copy put aside at ${old} is still held (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); a later run removes it once nothing holds it.`);
      }
    }
    d.say(`${s.label}: ${s.pin.version} placed at ${dir} (${s.use ?? (s.name === 'uv' ? 'the daemon runs it once its stamp checks, w7004 step 3b' : 'not used yet, w7004')}).`);
    return { dir, status: 'installed' };
  } catch (e) {
    // Nothing here may throw (ensureAgentUv and ensureAgentGh never do, w7047 review): what cannot be removed stays for tidyLeftovers.
    const remove = (p: string) => {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // left for the next run's tidy
      }
    };
    remove(stage);
    // The copy put aside comes back when the new one did not get its place: a machine keeps the tool it had.
    if (old && !fs.existsSync(dir)) {
      try {
        fs.renameSync(old, dir);
      } catch {
        // left aside: the next run finds none there and places it again
      }
    } else if (old) {
      // The new copy has its place but no stamp (w7041 review N2): the old one is not kept, and the next run replaces it.
      remove(old);
    }
    d.say(`WARNING: ${s.label}: could not put ${s.pin.version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}

/** Put the pinned uv (uv.exe, uvx.exe) at `<root>\tools\uv`, unless it is there already. Windows only; never throws. */
export const ensureAgentUv = (root: string, d: AgentUvGhDeps): Promise<AgentUvGhResult | undefined> => ensure(root, d, UV);

/** Put the pinned gh at `<root>\tools\gh` (bin\gh.exe), unless it is there already. Windows only; never throws. */
export const ensureAgentGh = (root: string, d: AgentUvGhDeps): Promise<AgentUvGhResult | undefined> => ensure(root, d, GH);

/** Put Google's pinned Antigravity CLI at `<root>\tools\agy` (bin\agy.exe), unless it is there already (w8014). Windows only; never throws. */
export const ensureAgentAgy = (root: string, d: AgentUvGhDeps): Promise<AgentUvGhResult | undefined> => ensure(root, d, AGY);

/** Put the pinned ShellCheck at `<root>\tools\shellcheck` (bin\shellcheck.exe), unless it is there already (w8987). Windows only; never throws. */
export const ensureAgentShellcheck = (root: string, d: AgentUvGhDeps): Promise<AgentUvGhResult | undefined> => ensure(root, d, SHELLCHECK);

/** Put the pinned gitleaks at `<root>\tools\gitleaks` (bin\gitleaks.exe), unless it is there already (w8987). Windows only; never throws. */
export const ensureAgentGitleaks = (root: string, d: AgentUvGhDeps): Promise<AgentUvGhResult | undefined> => ensure(root, d, GITLEAKS);

/**
 * Whether the uv at `<root>\tools\uv` is the pinned one right now, for the daemon to run it (w7004 step 3b, machine/sharedCaches.ts
 * pinnedUv): the stamp check `ensure` starts from, with the archive digest it would compute (`arch` is process.arch by
 * default), and no more. Not the label check (that runs `icacls`, and `worker.ts tools` at every install and update replaces a
 * copy a Low worker could write): the daemon points agents at the copy only when its files are exactly the stamped ones, never
 * just because the folder exists. Hashes every file of the copy (about the size of uv.exe and uvx.exe), so the daemon asks once
 * per start. Never throws.
 */
export const pinnedUvReady = (root: string, arch: string = process.arch): { ok: boolean; why: string } => ready(UV, agentUvDir(root), agentUvStamp(root), arch);

/** The same for the gh at `<root>\tools\gh` (w7004 step 4, machine/sharedCaches.ts pinnedGh). Never throws. */
export const pinnedGhReady = (root: string, arch: string = process.arch): { ok: boolean; why: string } => ready(GH, agentGhDir(root), agentGhStamp(root), arch);

function ready(spec: Spec, dir: string, stamp: string, arch: string): { ok: boolean; why: string } {
  const asset = spec.pin.assets[`win32-${arch}` as PinnedTarget];
  if (!asset) return { ok: false, why: `no pinned ${spec.name} ${spec.pin.version} build for win32-${arch}` };
  try {
    return stamped(spec, dir, stamp, asset.sha256);
  } catch (e) {
    return { ok: false, why: `its stamp could not be checked (${(e as Error).message})` };
  }
}

/** The same for the agy at `<root>\tools\agy` (w8014, machine/sharedCaches.ts pinnedAgy). Never throws. */
export const pinnedAgyReady = (root: string, arch: string = process.arch): { ok: boolean; why: string } => ready(AGY, agentAgyDir(root), agentAgyStamp(root), arch);

/** The same for the shellcheck at `<root>\tools\shellcheck` (w8987, machine/sharedCaches.ts pinnedShellcheck). Never throws. */
export const pinnedShellcheckReady = (root: string, arch: string = process.arch): { ok: boolean; why: string } => ready(SHELLCHECK, agentShellcheckDir(root), agentShellcheckStamp(root), arch);

/** The same for the gitleaks at `<root>\tools\gitleaks` (w8987, machine/sharedCaches.ts pinnedGitleaks). Never throws. */
export const pinnedGitleaksReady = (root: string, arch: string = process.arch): { ok: boolean; why: string } => ready(GITLEAKS, agentGitleaksDir(root), agentGitleaksStamp(root), arch);
