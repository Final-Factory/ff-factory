/**
 * w11720: ffu pull requests that conflict with main, in one kind of journal line, so they can be counted (grep "ffu conflict:"):
 * what `ff-pr push` found and what ffu's own `tools/keep_sorted.py --remerge` settled of it (machine/ffuRemerge.ts), the push
 * that carried such a merge, and each time FF Factory told a worker of a conflict. Join them on `pr=`: GitHub does not name
 * the conflicted files, so a wake's line has none; the worker's `ff-pr push` line has them.
 */
import { oneLine } from './clashCheck.ts';

export const isFfu = (repo: string) => /\/ffu$/i.test(repo);

/** What a worker told of an ffu conflict hears about the script; nothing for another repository. */
export const remergeHint = (repo: string) =>
  isFfu(repo) ? ' (ff-pr push runs `python3 tools/keep_sorted.py --remerge <files>` on the conflicted files first; if you merge by hand, run it yourself before git add)' : '';

export interface FfuConflictReport {
  repo: string;
  /** Absent: a first push, with no pull request yet. */
  pr?: number;
  branch: string;
  /** `pushed`: the push that carried a merge the script settled; it has only `merge` and `head`. */
  settled: 'all' | 'some' | 'none' | 'not-run' | 'pushed';
  files?: string[];
  left?: string[];
  places?: number;
  placesLeft?: number;
  /** The merge commit the script settled. */
  merge?: string;
  /** The head pushed. */
  head?: string;
  why?: string;
}

const SETTLED = new Set<unknown>(['all', 'some', 'none', 'not-run', 'pushed']);
const FILES_MAX = 600;

function fileList(v: unknown): string {
  const files = Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string' && !!f).map((f) => oneLine(f, 200).replace(/[\s,]/g, '_')) : [];
  const out: string[] = [];
  let size = 0;
  for (const f of files) {
    if ((size += f.length + 1) > FILES_MAX) break;
    out.push(f);
  }
  return `${out.join(',') || '-'}${out.length < files.length ? `,+${files.length - out.length}` : ''}`;
}

/** `pr_clash`'s operation `conflict`: `ff-pr push` reports a conflict, or the push of a merge the script settled. */
export function ffuConflictRpc(args: Record<string, unknown>, d: { request?: string; log: (line: string) => void }): string {
  const { repo, pr, settled } = args;
  if (typeof repo !== 'string' || !/^[\w.-]{1,60}\/[\w.-]{1,100}$/.test(repo) || !isFfu(repo)) throw new Error('pr_clash conflict: repo is an ffu repository');
  if (pr !== undefined && (!Number.isInteger(pr) || Number(pr) < 1)) throw new Error('pr_clash conflict: pr is a number');
  if (!SETTLED.has(settled)) throw new Error('pr_clash conflict: settled is all, some, none, not-run or pushed');
  const sha = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v.slice(0, 10) : 'none');
  const n = (v: unknown) => (Number.isInteger(v) && Number(v) >= 0 ? Number(v) : 0);
  const branch = typeof args.branch === 'string' ? oneLine(args.branch, 100).replace(/\s/g, '_') : 'unknown';
  const at = `pr=${pr === undefined ? 'none' : `${repo}#${pr}`} request=${d.request ?? 'none'} branch=${branch}`;
  if (settled === 'pushed') d.log(`ffu conflict: route=script-merge-pushed ${at} merge=${sha(args.merge)} head=${sha(args.head)}`);
  else {
    const why = typeof args.why === 'string' && args.why ? `: ${oneLine(args.why, 200)}` : '';
    d.log(`ffu conflict: route=ff-pr-push ${at} settled=${settled as string} places=${n(args.places)}->${n(args.placesLeft)} merge=${sha(args.merge)} left=${Array.isArray(args.left) ? args.left.length : 0} files=${fileList(args.files)}${why}`);
  }
  return '{}';
}

export type ConflictWakeRoute = 'early' | 'admission' | 'merge-on-green' | 'waited-on';

/** The line of a conflict FF Factory found itself, with the workers it woke; undefined for another repository than ffu. */
export function conflictWakeLine(route: ConflictWakeRoute, ref: string, request: string, woke: readonly string[]): string | undefined {
  return isFfu(ref.split('#')[0]) ? `ffu conflict: route=${route} pr=${ref} request=${request} woke=${woke.join(',') || 'nobody'}` : undefined;
}
