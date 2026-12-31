// sync-ok-file: only ff-pr's own process calls this; the daemon imports prFlow.ts for its shim alone
/**
 * w11720: what `ff-pr push` does in an ffu clone when merging the base stops on conflicts, before the worker spends a turn on
 * them: the base's own `tools/keep_sorted.py --remerge` redoes each conflicted file, merging its marked sorted lists by entry
 * name. It left no conflict in 71 of 346 past ffu conflicts (w11692), compared as text and not all compiled, so a merge it
 * settles is committed and never pushed in the same run: the worker compiles and tests it first.
 *
 * One file per run of the script: it exits at the first file without all three stages (a delete against an edit) and would
 * leave the files after it untried. The script comes from the base, so a branch cut before it was fixed gets the fixed one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FfuConflictReport } from '../server/ffuConflicts.ts';
import { evidencePython } from './evidenceGate.ts';
import type { PrDeps } from './prFlow.ts';

const TOOL = 'tools/keep_sorted.py';
/** The merge commit the script settled and no push has carried yet: the push that does is logged, so its first CI run can be found. */
const MERGE_KEY = 'ff-pr.scriptmerge';

type Deps = Pick<PrDeps, 'run' | 'python'> & Partial<Pick<PrDeps, 'write'>>;
export type Remerged = Pick<FfuConflictReport, 'settled' | 'why'> & Required<Pick<FfuConflictReport, 'files' | 'left' | 'places' | 'placesLeft'>>;

/** Reads the Rust edition (e.g. "2024") from the repository's root Cargo.toml, or undefined if absent. */
function rustEdition(top: string): string | undefined {
  try {
    return /^\s*edition\s*=\s*"(\d{4})"/m.exec(fs.readFileSync(path.join(top, 'Cargo.toml'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * w11868: format script-settled `.rs` files before staging/committing so stray blank lines from `keep_sorted.py --remerge`
 * do not leave unformatted Rust. Uses `rustfmt` from PATH (the worker's pinned toolchain) with the repo's Cargo.toml edition;
 * skips cleanly with a warning if `rustfmt` is unavailable or fails.
 */
function formatSettledRust(d: Deps, top: string, rsFiles: string[]): void {
  if (!rsFiles.length) return;
  const edition = rustEdition(top);
  const args = [...(edition ? ['--edition', edition] : []), '--', ...rsFiles];
  const r = d.run('rustfmt', args, { cwd: top });
  if (r.code === 0) return;
  const msg = (r.err || r.out).trim();
  if (r.code === 127 || /ENOENT|not found|not recognized/i.test(msg)) {
    d.write?.('ff-pr: warning: rustfmt is not available; skipping format of script-settled Rust file(s)\n');
  } else {
    const first = msg.split('\n')[0]?.slice(0, 200) || `exit ${r.code}`;
    d.write?.(`ff-pr: warning: rustfmt failed on script-settled Rust file(s) (${first}); staging unformatted\n`);
  }
}

/** The repository of this clone's origin (owner/name), or undefined when it is not a github.com one. */
export function originRepo(d: Pick<PrDeps, 'run'>): string | undefined {
  return /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(d.run('git', ['remote', 'get-url', 'origin']).out.trim())?.[1];
}

export const mergeInProgress = (d: Pick<PrDeps, 'run'>) => !!d.run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).out.trim();

export const conflictedFiles = (d: Pick<PrDeps, 'run'>) =>
  d
    .run('git', ['diff', '--name-only', '--diff-filter=U'])
    .out.split('\n')
    .map((f) => f.trim())
    .filter(Boolean);

/** Conflict places in a file: its `<<<<<<<` lines, or 1 for a conflict that leaves none (a delete against an edit). */
function placesIn(file: string): number {
  try {
    return fs.readFileSync(file, 'utf8').match(/^<{7}(?: |\r?$)/gm)?.length || 1;
  } catch {
    return 1;
  }
}

/**
 * Runs the script on each of `files` (in conflict, not yet added) and stages each one it settles. Call it only right after
 * `git merge` stopped: it redoes a file from its three stages, so it would drop a resolution made by hand.
 */
export function remergeFiles(d: Deps, base: string, files: string[]): Remerged {
  const not = (why: string): Remerged => ({ settled: 'not-run', files, left: files, places: 0, placesLeft: 0, why });
  const rawTop = d.run('git', ['rev-parse', '--show-toplevel']).out.trim();
  const top = rawTop ? path.normalize(rawTop) : '';
  const tool = d.run('git', ['show', `origin/${base}:${TOOL}`]);
  if (!top) return not('no checkout here');
  if (tool.code !== 0 || !tool.out.includes('--remerge')) return not(`origin/${base} has no ${TOOL} with --remerge`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-remerge-'));
  try {
    const script = path.join(dir, 'keep_sorted.py');
    fs.writeFileSync(script, tool.out);
    const settledFiles: string[] = [];
    const left: string[] = [];
    const whys = new Set<string>();
    let places = 0;
    let placesLeft = 0;
    for (const f of files) {
      const abs = path.join(top, f);
      const was = placesIn(abs);
      places += was;
      const r = d.run(d.python ?? evidencePython(), [script, '--remerge', f], { cwd: top });
      // Exit 0 with an empty file is git merge-file refusing the content (it wrote nothing), not a merge: put the conflict back.
      const wrote = fs.existsSync(abs) && fs.statSync(abs).size > 0;
      if (r.code === 0 && wrote && !/^(?:<{7}|>{7})(?: |\r?$)/m.test(fs.readFileSync(abs, 'utf8'))) {
        settledFiles.push(f);
        continue;
      } else if (r.code === 0 && !wrote) {
        d.run('git', ['checkout', '--merge', '--', `:(top,literal)${f}`]);
      } else if (r.code !== 0 && !/conflict\(s\) outside a sorted list/.test(r.err)) {
        whys.add((r.err || r.out).trim().split('\n').pop()!.slice(0, 200) || `exit ${r.code}`);
      }
      left.push(f);
      placesLeft += placesIn(abs);
    }
    formatSettledRust(d, top, settledFiles.filter((f) => /\.rs$/i.test(f)));
    for (const f of settledFiles) {
      const a = d.run('git', ['add', '--', `:(top,literal)${f}`]);
      if (a.code === 0) continue;
      whys.add(`git add: ${(a.err || a.out).trim().slice(0, 200)}`);
      left.push(f);
      placesLeft += placesIn(path.join(top, f));
    }
    const settled = !left.length ? 'all' : left.length < files.length || placesLeft < places ? 'some' : 'none';
    return { settled, files, left, places, placesLeft, ...(whys.size ? { why: [...whys].join('; ') } : {}) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Tells the portal's journal (server/ffuConflicts.ts), through the daemon's `pr/clash`. A portal that cannot log it costs one line. */
export function logConflict(d: Pick<PrDeps, 'clashPortal' | 'write'>, r: FfuConflictReport): void {
  if (!d.clashPortal) return;
  try {
    d.clashPortal({ op: 'conflict', ...r });
  } catch (e) {
    d.write(`ff-pr: the portal did not log this conflict (${(e as Error).message})\n`);
  }
}

export function noteScriptMerge(d: Pick<PrDeps, 'run'>, sha: string): void {
  d.run('git', ['config', '--local', MERGE_KEY, sha]);
}

/** The script merge a landed push of `HEAD` carried for the first time, forgotten once told. */
export function takeScriptMerge(d: Pick<PrDeps, 'run'>): string | undefined {
  const sha = d.run('git', ['config', '--local', '--get', MERGE_KEY]).out.trim();
  if (!/^[0-9a-f]{40}$/.test(sha) || d.run('git', ['merge-base', '--is-ancestor', sha, 'HEAD']).code !== 0) return undefined;
  d.run('git', ['config', '--local', '--unset', MERGE_KEY]);
  return sha;
}
