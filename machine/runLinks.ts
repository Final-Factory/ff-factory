/**
 * The links that stand in an install where no run can write and lead to where runs can (w11777; docs/multi-project.md). An install has
 * none of its own, so each is a layout its owner should know of. Read only: it changes nothing, goes through no link, and looks at the
 * root and the daemon's folder alone. The daemon asks once a start, on a thread, and logs the counts and the links found.
 */
import fs from 'node:fs';
import path from 'node:path';
import { workersReach } from '../server/safeGit.ts';
import { type PlacesInput, runPlaces } from './childGit.ts';

export interface RunLinks {
  folders: number;
  links: number;
  /** Of `links`, those whose end is not there. */
  gone: number;
  unread: number;
  found: number;
  /** The first of the found, with where each leads. */
  first: { at: string; to: string }[];
  /** The time was up before every folder was looked at. */
  cut: boolean;
}

/** BEAST, the largest install (164,000 folders), was looked at whole in less (2026-12-28). */
export const LOOK_MS = 100_000;
/** After the start's own disk work, and after what waits for it. */
export const FIRST_LOOK_MS = 10 * 60_000;
const TOLD = 20;

const realOf = (p: string): string | undefined => {
  try {
    return fs.realpathSync.native(p); // sync-ok: on the background-check thread (startChecks.ts), never the event loop
  } catch {
    return undefined;
  }
};
const linkOf = (p: string): string | undefined => {
  try {
    return path.resolve(path.dirname(p), fs.readlinkSync(p)); // sync-ok: on that thread too
  } catch {
    return undefined;
  }
};

export function runLinks(input: PlacesInput, ms = LOOK_MS): RunLinks {
  const end = performance.now() + ms;
  const places = { ...runPlaces(input), refuse: 'a look only' };
  // Only macOS counts an open folder itself as the runs'; a link to it leads to what they write on each.
  const open = (p: string): boolean => workersReach(path.join(p, 'x'), places);
  const n: RunLinks = { folders: 0, links: 0, gone: 0, unread: 0, found: 0, first: [], cut: false };
  const todo = [...new Set([input.root, input.appDir].filter((d): d is string => !!d).map((d) => realOf(d) ?? path.resolve(d)))];
  const seen = new Set<string>();
  const late = (): boolean => (n.cut ||= performance.now() >= end);
  while (todo.length && !late()) {
    const dir = todo.pop()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true }); // sync-ok: on that thread too
    } catch {
      n.unread++;
      continue;
    }
    n.folders++;
    for (const e of list) {
      if (late()) break;
      const at = path.join(dir, e.name);
      // An open folder that is itself a link is where its owner keeps it; the runs' places count it already.
      if (open(at) || (!e.isSymbolicLink() && !e.isDirectory())) continue;
      const real = e.isSymbolicLink() || process.platform === 'win32' ? realOf(at) : at;
      // Windows lists some junctions as plain folders (fsLink.ts isLink): their real name tells.
      if (!e.isSymbolicLink() && (real === undefined || real.toLowerCase() === at.toLowerCase())) {
        if (e.name !== 'node_modules') todo.push(at);
        continue;
      }
      n.links++;
      if (real === undefined) n.gone++;
      const to = [linkOf(at), real].find((p) => p !== undefined && open(p));
      if (to === undefined) continue;
      n.found++;
      if (n.first.length < TOLD) n.first.push({ at, to });
    }
  }
  return n;
}

export function runLinksLines(n: RunLinks): string[] {
  const more = n.found - n.first.length;
  return [
    `run links: ${n.found} found that lead to a folder runs can write; ${n.folders} folders, ${n.links} links (${n.gone} with no end), ${n.unread} not readable${n.cut ? '; NOT all looked at, the time was up' : ''} (w11777)`,
    ...n.first.map(({ at, to }) => `run links: ${JSON.stringify(at)} leads to ${JSON.stringify(to)} (w11777)`),
    ...(more > 0 ? [`run links: and ${more} more (w11777)`] : []),
  ];
}
