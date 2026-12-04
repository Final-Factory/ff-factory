// The du-style walker for macOS and Linux (w8091), and Windows' fallback when the C# helper (machine/winDiskUsage.cs) cannot
// be built: one root, folders to maxDepth each with their own counts, everything deeper rolled into its ancestor there.
// Read only: it lists and lstats, nothing else. The daemon runs it as a child of its own at the lowest CPU and I/O priority
// (nice 19 and ionice idle on Linux, taskpolicy -b on macOS: machine/diskUsage.ts), with a time budget and a duty cycle, so
// a 7M-entry cache costs the machine one throttled core at most and never a burst of disk reads that pushes work aside.
// Synchronous calls on purpose: the process does nothing else, and lstatSync skips the thread pool's round trip per entry.
import fs from 'node:fs';
import path from 'node:path';
import type { WalkNode, WalkResult } from '../shared/diskUsage.ts';
import { isMainModule } from './isMain.ts';

export interface WalkOptions {
  root: string;
  maxDepth: number;
  /** Stop after this long; what is left is marked incomplete. */
  budgetMs: number;
  /** Work this long, then rest restMs (the duty cycle that caps the walk's share of a core and of the disk). */
  workMs: number;
  restMs: number;
  /** Folder names never entered nor listed (secret folders), at any depth, any case. */
  skip: string[];
  /**
   * The shape pass: folders at maxDepth get their line (marked u: 1) and are not entered; the daemon walks each of them on
   * its own afterwards (machine/diskUsage.ts), so a budget that runs out leaves whole folders unwalked, never a lopsided tree.
   */
  shallow?: boolean;
  /** Tests: the clock and the sleep. */
  now?: () => number;
  sleep?: (ms: number) => void;
}

/** At most this many inodes with more than one link are remembered to count a hard-linked file once (about 100 MB of keys). */
const LINK_MEMORY = 2_000_000;

const sleepSync = (ms: number) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export function walkTree(o: WalkOptions): WalkResult {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? sleepSync;
  const t0 = now();
  const skip = new Set(o.skip.map((s) => s.toLowerCase()));
  const windows = process.platform === 'win32';
  const nodes: WalkNode[] = [];
  // Secret folders left out: counted, never named (lothsahn: "leave secret folders out of the output").
  let secret = 0;
  const seenLinks = new Set<string>();
  let entries = 0;
  let sizeKind: WalkResult['sizeKind'] = windows ? 'apparent' : 'allocated';
  let rootDev: number;
  try {
    const st = fs.lstatSync(o.root);
    if (!st.isDirectory()) return { root: o.root, sizeKind, maxDepth: o.maxDepth, complete: false, entries: 0, ms: 0, nodes: [], error: st.isSymbolicLink() ? 'it is a link: not followed' : 'not a folder' };
    rootDev = st.dev;
    nodes.push({ p: '', b: 0, f: 0, d: 0, m: st.mtimeMs });
  } catch (e) {
    return { root: o.root, sizeKind, maxDepth: o.maxDepth, complete: false, entries: 0, ms: 0, nodes: [], error: (e as Error).message };
  }
  const stack: { abs: string; rel: string; node: number; depth: number }[] = [{ abs: o.root, rel: '', node: 0, depth: 0 }];
  let lastRest = now();
  let stopped = false;
  const tick = () => {
    if (++entries % 256 !== 0) return;
    const t = now();
    if (t - t0 > o.budgetMs) stopped = true;
    else if (t - lastRest >= o.workMs) {
      sleep(o.restMs);
      lastRest = now();
    }
  };
  while (stack.length && !stopped) {
    const dir = stack.pop()!;
    const node = nodes[dir.node]!;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir.abs, { withFileTypes: true });
    } catch {
      node.e = (node.e ?? 0) + 1;
      continue;
    }
    for (let k = 0; k < names.length; k++) {
      if (stopped) {
        node.i = 1;
        break;
      }
      const d = names[k]!;
      const abs = path.join(dir.abs, d.name);
      tick();
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        node.e = (node.e ?? 0) + 1;
        continue;
      }
      // The entry's own type too: on Windows lstat calls a junction a plain folder (node 24, measured), its dirent a link.
      if (st.isSymbolicLink() || d.isSymbolicLink()) {
        node.l = (node.l ?? 0) + 1;
        continue;
      }
      if (st.isDirectory()) {
        const rel = dir.rel ? `${dir.rel}/${d.name}` : d.name;
        if (skip.has(d.name.toLowerCase())) {
          secret++;
          continue;
        }
        // Another volume mounted inside (du -x): not walked.
        if (st.dev !== rootDev) {
          node.l = (node.l ?? 0) + 1;
          continue;
        }
        const depth = dir.depth + 1;
        let into = dir.node;
        if (o.shallow && depth === o.maxDepth) {
          nodes.push({ p: rel, b: 0, f: 0, d: 0, m: st.mtimeMs, u: 1 });
          continue;
        }
        if (depth <= o.maxDepth) {
          nodes.push({ p: rel, b: 0, f: 0, d: 0, m: st.mtimeMs });
          into = nodes.length - 1;
        } else {
          node.d++;
          node.m = Math.max(node.m, st.mtimeMs);
        }
        stack.push({ abs, rel, node: into, depth });
        continue;
      }
      if (st.nlink > 1) {
        const key = String(st.ino);
        if (seenLinks.has(key)) continue;
        if (seenLinks.size < LINK_MEMORY) seenLinks.add(key);
      }
      const blocks = (st as fs.Stats & { blocks?: number }).blocks;
      if (windows || typeof blocks !== 'number' || Number.isNaN(blocks)) sizeKind = 'apparent';
      node.b += sizeKind === 'allocated' ? blocks! * 512 : st.size;
      node.f++;
      node.m = Math.max(node.m, st.mtimeMs);
    }
  }
  for (const left of stack) nodes[left.node]!.i = 1;
  for (const n of nodes) n.m = Math.round(n.m);
  return { root: o.root, sizeKind, maxDepth: o.maxDepth, complete: !stopped && !stack.length, entries, ms: now() - t0, nodes, ...(secret ? { secret } : {}) };
}

/**
 * The unit pass: each folder named on its own line of `input` walked whole (maxDepth 0) in turn, one JSON line each, until
 * the budget runs out; the folders not reached get no line.
 */
export function walkUnits(o: Omit<WalkOptions, 'root' | 'maxDepth' | 'shallow'>, input: string, write: (line: string) => void): void {
  const now = o.now ?? Date.now;
  const t0 = now();
  for (const root of input.split(/\r?\n/).filter(Boolean)) {
    const left = o.budgetMs - (now() - t0);
    if (left <= 0) return;
    write(`${JSON.stringify(walkTree({ ...o, root, maxDepth: 0, budgetMs: left }))}\n`);
  }
}

/** The command line the daemon gives it (machine/diskUsage.ts walkArgs). */
export function parseWalkArgs(argv: string[]): WalkOptions & { stdin?: boolean } {
  const o: WalkOptions & { stdin?: boolean } = { root: '', maxDepth: 3, budgetMs: 15 * 60_000, workMs: 100, restMs: 100, skip: [] };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k]!;
    const v = () => argv[++k] ?? '';
    if (a === '--max-depth') o.maxDepth = Number(v());
    else if (a === '--budget-ms') o.budgetMs = Number(v());
    else if (a === '--work-ms') o.workMs = Number(v());
    else if (a === '--rest-ms') o.restMs = Number(v());
    else if (a === '--skip') o.skip.push(v());
    else if (a === '--shallow') o.shallow = true;
    else if (a === '--stdin') o.stdin = true;
    else o.root = a;
  }
  if (!o.root && !o.stdin) throw new Error('usage: diskUsageWalk.ts [--max-depth N] [--budget-ms N] [--work-ms N] [--rest-ms N] [--skip NAME]... [--shallow] ROOT | --stdin (folders, one a line)');
  return o;
}

if (isMainModule(import.meta.filename)) {
  const o = parseWalkArgs(process.argv.slice(2));
  if (o.stdin) walkUnits(o, fs.readFileSync(0, 'utf8'), (line) => fs.writeSync(1, line));
  else process.stdout.write(`${JSON.stringify(walkTree(o))}\n`);
}
