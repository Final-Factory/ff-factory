import fs from 'node:fs';
import path from 'node:path';
import { norm, within } from '../server/cleanup.ts';
import { LIBRARY_CACHES } from '../server/cacheTrim.ts';
import { hasCleanSuffix, removeTree, renameAway } from '../server/renameAway.ts';

/**
 * w10337: a Library seed nothing seeds from. A new game sandbox's Library is copied from the pool's `librarySeed`; a pool that
 * names none copies the main clone's Library, else a ready sandbox's (sandboxes.ts librarySource), and never looks at
 * `<root>/seed/Library`. On m3 (2026-12-24) that folder held 14.0 GB for nobody while new FFU builds were refused for disk
 * space; on m5 it held 90 GB the same way (w5280). This is the rule that removes it, on every OS. It goes only when all hold:
 *  - the portal's pool settings are in force (not only daemon.json's) and name no seed that is, holds or is inside this folder;
 *  - that has been so for UNUSED_SEED_MS on end, kept across daemon restarts (a setting lost by accident has a day to come back);
 *  - another warm Library is there to seed from, so no sandbox pays a cold import for it;
 *  - it is a real folder inside the install folder, reached through no link, and nothing in it was written for that long but its
 *    build caches (which the daemon itself trims);
 *  - the process list is readable and no process names it, and no copy from it or trim of it runs.
 */
export type UnusedSeedMode = 'off' | 'warn' | 'on';
export const UNUSED_SEED_DEFAULT: UnusedSeedMode = 'warn';
export const UNUSED_SEED_MS = 24 * 3600_000;
export const UNUSED_SEED_FILE = 'unused-seed.json';

/** daemon.json `unusedSeedMode`: "on" removes, "warn" only logs, "off" does neither (the way back). A value it does not know is "warn". */
export function unusedSeedMode(v: unknown): UnusedSeedMode {
  if (v === undefined) return UNUSED_SEED_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function unusedSeedModeLine(v: unknown): string {
  return `clean-up: unused Library seed rule ${unusedSeedMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json unusedSeedMode ${JSON.stringify(v)})`} (w10337)`;
}

export interface UnusedSeedDeps {
  root: string;
  /** Where the "unused since" mark is kept: the daemon's own folder. */
  appDir: string;
  /** The pool settings the portal sent; undefined until it did (null: this machine has no pool). Read anew at each look. */
  pool: () => { librarySeed?: string; protectedPaths?: string[] } | null | undefined;
  /** The Library a new sandbox would be seeded from now, with the pool's settings (sandboxes.ts librarySource). */
  source: () => string | undefined;
  /** The first running process that names a folder; undefined when none does. Throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Claims the folder against a copy from it or a trim of it (SandboxPool beginSeedTrim); false when one runs. */
  begin: () => boolean;
  end: () => void;
  /** Runs a write to the shared-lock folders as the daemon's own (slotCaches.ts asDaemonWrite). */
  write: <T>(paths: string[], f: () => Promise<T>) => Promise<T>;
  now?: () => number;
}

const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};

/** Whether either path is the other, inside it or around it, by name or by where it leads. */
function overlaps(a: string, b: string): boolean {
  const ways = (p: string) => [p, real(p)].filter((x): x is string => !!x);
  return ways(a).some((x) => ways(b).some((y) => norm(x) === norm(y) || within(x, y) || within(y, x)));
}

/** The newest write in the seed's first level, its build caches apart: the daemon's own trim writes in those. */
function newestWrite(seed: string): number {
  let at = 0;
  for (const e of fs.readdirSync(seed)) if (!LIBRARY_CACHES.includes(e)) at = Math.max(at, fs.lstatSync(path.join(seed, e)).mtimeMs);
  return at;
}

function readSince(file: string, seed: string): number | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as { seed?: string; since?: number };
    return v.seed === seed && typeof v.since === 'number' && Number.isFinite(v.since) ? v.since : undefined;
  } catch {
    return undefined;
  }
}

/** Why the seed is kept (`inUse`: it has a use, nothing to say), or since when it is unused, and it may go. Writes only its own mark. */
export async function judgeUnusedSeed(d: UnusedSeedDeps): Promise<{ keep: string; inUse?: boolean } | { since: number }> {
  const now = d.now?.() ?? Date.now();
  const seed = path.join(d.root, 'seed', 'Library');
  const file = path.join(d.appDir, UNUSED_SEED_FILE);
  const used = (keep: string) => {
    fs.rmSync(file, { force: true });
    return { keep, inUse: true };
  };
  const pool = d.pool();
  if (pool === undefined) return { keep: 'the portal has not sent the pool settings yet' };
  if (pool?.librarySeed && overlaps(pool.librarySeed, seed)) return used('the pool seeds new sandboxes from it');
  if (pool?.protectedPaths?.some((p) => overlaps(p, seed))) return used('it is a protected folder');
  const rootReal = real(d.root);
  const seedReal = real(seed);
  if (!rootReal || !seedReal || norm(seedReal) !== norm(path.join(rootReal, 'seed', 'Library'))) return used('it is reached through a link, or cannot be read');
  // The settings say who reads it now; this is what a sandbox made after it is gone starts from.
  const source = d.source();
  if (!source) return used('no other warm Library is here to seed a sandbox from');
  if (overlaps(source, seed)) return used('a new sandbox would be seeded from it');
  const written = newestWrite(seed);
  let since = readSince(file, seed);
  if (since === undefined || since > now) {
    since = now;
    fs.writeFileSync(file, JSON.stringify({ seed, since }));
  }
  const from = Math.max(since, written);
  if (now - from < UNUSED_SEED_MS) return { keep: `unused only since ${new Date(from).toISOString()} (it goes after ${UNUSED_SEED_MS / 3600_000} h)` };
  const user = await d.user(seed).catch((e) => `the running processes could not be read: ${(e as Error).message}`);
  if (user) return { keep: `a running process names it (${user.slice(0, 160)})` };
  return { since };
}

/** Removes the seed judged unused, renamed first so a file open in it (Windows) keeps it whole. Answers why not, if not. */
export async function removeUnusedSeed(d: UnusedSeedDeps): Promise<string | undefined> {
  if (!d.begin()) return "a sandbox's Library is being copied from it, or it is being trimmed";
  try {
    // Judged again under the claim: the setting may have come, or a process started, since the pass looked.
    const v = await judgeUnusedSeed(d);
    if ('keep' in v) return v.keep;
    const seed = path.join(d.root, 'seed', 'Library');
    await d.write([seed], async () => removeTree(await renameAway(seed)));
    fs.rmSync(path.join(d.appDir, UNUSED_SEED_FILE), { force: true });
    return undefined;
  } finally {
    d.end();
  }
}

/** What an earlier removal left half done (`<root>/seed/Library.ffclean-<ms>`): it was judged then, and nothing reads that name. */
export function unusedSeedRests(root: string): string[] {
  const dir = path.join(root, 'seed');
  const rootReal = real(root);
  if (!rootReal || norm(real(dir) ?? '') !== norm(path.join(rootReal, 'seed'))) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('Library.') && hasCleanSuffix(e.name))
    .map((e) => path.join(dir, e.name));
}
