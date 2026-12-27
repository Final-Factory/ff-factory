// A du-style breakdown of a machine's install folder (w8091, lothsahn: "a per folder breakdown of folder size and file
// count similar to du or df ... to understand what's happening in low disk situations"). The daemon walks its roots at low
// priority (machine/diskUsage.ts, the walkers machine/diskUsageWalk.ts and machine/winDiskUsage.cs), keeps the last result
// in <appDir>/disk-usage.json and answers the portal's disk_usage tool with it; this module is the shape both sides share,
// the roll-up of the walkers' exclusive counts into du's inclusive ones, and the compact text an orchestrator reads.

/** What one walker answers for one root: a folder's own counts (exclusive: what lies in it, below maxDepth included). */
export interface WalkNode {
  /** Relative to the root, '/' between parts; '' is the root itself. */
  p: string;
  /** Bytes of the files directly in it (and, at maxDepth, everything below it). */
  b: number;
  /** Files. */
  f: number;
  /** Folders below it (not counting the nodes of their own). */
  d: number;
  /** The newest last-modified time of anything counted here (ms since the epoch); 0 when nothing was. */
  m: number;
  /** Links and junctions met and not followed (symlinks, junctions, mount points, other volumes). */
  l?: number;
  /** Entries it could not read. */
  e?: number;
  /** Its walk did not finish (the time budget ran out); its numbers are a floor. */
  i?: 1;
  /** A unit: a folder at the shape pass's depth, walked whole on its own; its counts are its unit walk's. */
  u?: 1;
  /** When its unit walk ran (ms since the epoch); absent on a unit: never walked yet. */
  at?: number;
  /** When a unit walk was last tried, finished or cut short (ms since the epoch): units are taken stalest by max(at, t) first. */
  t?: number;
  /** Bytes of b that are only shared copy-on-write clones (a slot cache on macOS, w11626); absent: not measured. */
  s?: number;
}

export interface WalkResult {
  root: string;
  /** 'allocated': blocks on disk, as du (macOS, Linux); 'apparent': the files' lengths (Windows' directory listing). */
  sizeKind: 'allocated' | 'apparent';
  maxDepth: number;
  /** Whether the whole tree was walked within the budget. */
  complete: boolean;
  /** Entries (files, folders, links) seen. */
  entries: number;
  ms: number;
  nodes: WalkNode[];
  /** Secret folders left out by name: how many, never their names nor what is in them. */
  secret?: number;
  /** The clone reader's answer for a slot cache (machine/slotClones.ts): its shared bytes. Never on a walker's result. */
  shared?: number;
  /** Why the walk could not start or stopped early. */
  error?: string;
  /**
   * Its units (folders at maxDepth, each walked whole on its own): how many, walked in this scan, kept from an earlier
   * scan (the oldest of those when, ms since the epoch), and never walked yet.
   */
  units?: { n: number; now: number; earlier: number; never: number; oldest?: number };
}

/** df for one volume a root lives on. */
export interface VolumeUsage {
  /** The paths on it, as the daemon was asked. */
  paths: string[];
  totalBytes?: number;
  freeBytes?: number;
}

/** What the daemon keeps and answers: one scan of all its roots. */
export interface DiskUsageReport {
  v: 1;
  machine?: string;
  /** When the scan began and ended (ISO). */
  startedAt: string;
  finishedAt: string;
  /** Why it ran: 'schedule', 'asked', 'low-space', 'start'. */
  why: string;
  /** 'Windows helper' | 'node' and its priority, said once. */
  how: string;
  volumes: VolumeUsage[];
  roots: WalkResult[];
}

/** What the daemon answers the portal's disk_usage: the last report, and the scan running now. */
export interface DiskUsageAnswer {
  report?: DiskUsageReport;
  running?: { since: string; why: string };
  /** A refresh was asked and not started, and why (one ran a few minutes ago). */
  note?: string;
}

/** A node with du's inclusive totals. */
export interface UsageNode {
  path: string;
  name: string;
  depth: number;
  bytes: number;
  files: number;
  dirs: number;
  newest: number;
  links: number;
  errors: number;
  incomplete: boolean;
  /** The oldest unit walk its counts come from (ms since the epoch), when units are under it. */
  walkedAt?: number;
  /** Units under it never walked yet (their counts are 0). */
  unwalked: number;
  /** Bytes under it known to be shared clones, counted in bytes too: it takes at most bytes - shared. */
  shared: number;
  children: UsageNode[];
}

/**
 * The walkers' exclusive nodes as a tree of inclusive totals, children by size (largest first). A node whose parent is
 * missing (a walker never makes one, but a truncated file could) hangs from its nearest present ancestor.
 */
export function rollUp(r: Pick<WalkResult, 'nodes'>): UsageNode {
  const by = new Map<string, UsageNode>();
  const make = (p: string): UsageNode => {
    const parts = p ? p.split('/') : [];
    return { path: p, name: parts[parts.length - 1] ?? '', depth: parts.length, bytes: 0, files: 0, dirs: 0, newest: 0, links: 0, errors: 0, incomplete: false, unwalked: 0, shared: 0, children: [] };
  };
  const root = make('');
  by.set('', root);
  for (const n of r.nodes) {
    const u = by.get(n.p) ?? make(n.p);
    by.set(n.p, u);
    u.bytes += n.b;
    u.files += n.f;
    u.dirs += n.d;
    u.newest = Math.max(u.newest, n.m);
    u.links += n.l ?? 0;
    u.errors += n.e ?? 0;
    u.shared += Math.min(n.s ?? 0, n.b);
    if (n.i) u.incomplete = true;
    if (n.u && n.at === undefined) u.unwalked++;
    if (n.at !== undefined) u.walkedAt = Math.min(u.walkedAt ?? Infinity, n.at);
  }
  const parentOf = (p: string): UsageNode => {
    let q = p;
    while (q) {
      q = q.includes('/') ? q.slice(0, q.lastIndexOf('/')) : '';
      const hit = by.get(q);
      if (hit) return hit;
    }
    return root;
  };
  // Deepest first, so each node's totals are whole before they are added to its parent.
  const nodes = [...by.values()].filter((n) => n !== root).sort((a, b) => b.depth - a.depth);
  for (const n of nodes) {
    const up = parentOf(n.path);
    up.children.push(n);
    up.bytes += n.bytes;
    up.files += n.files;
    up.dirs += n.dirs + 1;
    up.newest = Math.max(up.newest, n.newest);
    up.links += n.links;
    up.errors += n.errors;
    if (n.incomplete) up.incomplete = true;
    up.unwalked += n.unwalked;
    up.shared += n.shared;
    if (n.walkedAt !== undefined) up.walkedAt = Math.min(up.walkedAt ?? Infinity, n.walkedAt);
  }
  const sort = (n: UsageNode) => {
    n.children.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

const GB = 1024 ** 3;

/** "12.3 GB", "0.42 GB", "<0.01 GB". */
export function gbText(bytes: number): string {
  const g = bytes / GB;
  if (g >= 100) return `${g.toFixed(0)} GB`;
  if (g >= 10) return `${g.toFixed(1)} GB`;
  if (g >= 0.01) return `${g.toFixed(2)} GB`;
  return bytes > 0 ? '<0.01 GB' : '0 GB';
}

/** "7.1M", "136k", "512". */
export function countText(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** "2026-12-04 05:59Z" (UTC, to the minute), or "-" for none. */
export const timeText = (ms: number): string => (ms > 0 ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z` : '-');

/** "3 min", "5 h", "2 d". */
export function agoText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 120) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

export interface RenderOptions {
  /** Only this subtree of a root ("cache/slots"; a root's own path may lead it). */
  focus?: string;
  /** Children listed under each folder before the rest are rolled into one line (default 8; 50 under a focus). */
  perFolder?: number;
  /** Lines at most for the folders (default 70). */
  maxLines?: number;
  /** Children are listed only under a folder at least this share of its root (default 0.02). */
  minShare?: number;
  now?: number;
}

/** What a folder's counts lack: units not walked yet, a walk cut short, counts kept from an earlier scan (before `since`). */
function staleText(n: UsageNode, since: number, now: number): string {
  if (n.unwalked) return n.children.length || n.unwalked > 1 ? `, ${n.unwalked} folders in it NOT WALKED YET (a floor)` : ', NOT WALKED YET';
  const old = n.walkedAt !== undefined && n.walkedAt < since ? `, counts from ${agoText(now - n.walkedAt)} ago` : '';
  return `${n.incomplete ? ', INCOMPLETE (budget ran out: a floor)' : ''}${old}`;
}

/** "1.52 GB", or with clones known in it "1.52 GB (1.50 GB of it shared clones: takes at most 0.02 GB)". */
const sizeText = (bytes: number, shared: number): string =>
  shared > 0 ? `${gbText(bytes)} (${gbText(shared)} of it shared clones: takes at most ${gbText(bytes - shared)})` : gbText(bytes);

const line = (n: UsageNode, indent: string, since: number, now: number, label = n.name || '.') =>
  `${indent}${label}  ${sizeText(n.bytes, n.shared)}, ${countText(n.files)} files, ${countText(n.dirs)} folders, newest ${timeText(n.newest)}${staleText(n, since, now)}${n.errors ? `, ${n.errors} unreadable` : ''}${n.links ? `, ${n.links} links not followed` : ''}`;

/** "120 folders walked whole: 80 in this scan, 40 kept from earlier (the oldest 2 d ago), 0 not yet". */
function unitsText(w: WalkResult, now: number): string {
  const u = w.units;
  if (!u?.n) return '';
  return `; its ${u.n} folders at depth ${w.maxDepth}: ${u.now} walked in this scan${u.earlier ? `, ${u.earlier} from earlier scans (the oldest ${agoText(now - (u.oldest ?? now))} ago)` : ''}${u.never ? `, ${u.never} NOT WALKED YET` : ''}`;
}

/**
 * The compact text: when and how it ran, df for each volume, then each root as a tree of its largest folders, a few levels
 * deep, each with its size, files, folders and newest change; the smaller children of a folder rolled into one "+N more"
 * line. Sized for an orchestrator's context (about 70 lines and 8 KB by default).
 */
export function renderDiskUsage(r: DiskUsageReport, o: RenderOptions = {}): string {
  const now = o.now ?? Date.now();
  const out: string[] = [];
  const ended = Date.parse(r.finishedAt);
  const took = ended - Date.parse(r.startedAt);
  const allDone = r.roots.every((x) => x.complete && !x.error);
  out.push(`${r.machine ? `${r.machine}: ` : ''}disk breakdown scanned ${timeText(ended)} (${agoText(now - ended)} ago, ${r.why}), took ${agoText(took).replace(/^0 min$/, '<1 min')}, ${allDone ? 'complete' : 'NOT complete (see below)'}; ${r.how}.`);
  const kinds = new Set(r.roots.map((x) => x.sizeKind));
  out.push(`Sizes are ${[...kinds].map((k) => (k === 'allocated' ? 'allocated blocks (du; hard links counted once, copy-on-write clones counted in full per copy: a line says how much of it is shared clones where that was measured, the slot caches on macOS)' : "the files' lengths (Windows; hard links and block clones counted per copy, so a cache of clones can read larger than the disk it takes)")).join(' / ')}.`);
  out.push('Volumes (df):');
  for (const v of r.volumes) {
    const used = v.totalBytes !== undefined && v.freeBytes !== undefined ? ` (${Math.round(((v.totalBytes - v.freeBytes) / v.totalBytes) * 100)}% used)` : '';
    out.push(`  ${v.paths.join(', ')}: ${v.freeBytes === undefined ? '?' : gbText(v.freeBytes)} free of ${v.totalBytes === undefined ? '?' : gbText(v.totalBytes)}${used}`);
  }
  const budget = { left: o.maxLines ?? 70 };
  for (const w of r.roots) {
    if (w.error && !w.nodes.length) {
      out.push(`${w.root}: not scanned: ${w.error}`);
      continue;
    }
    let tree = rollUp(w);
    let prefix = w.root;
    if (o.focus) {
      const want = focusPath(w.root, o.focus);
      if (want === undefined) continue;
      const hit = find(tree, want);
      if (!hit) {
        out.push(`${w.root}: no folder ${want} in the breakdown (it holds folders to ${w.maxDepth} levels deep)`);
        continue;
      }
      tree = hit;
      prefix = joinShown(w.root, want);
    }
    const head = `${prefix}  ${sizeText(tree.bytes, tree.shared)}, ${countText(tree.files)} files, ${countText(tree.dirs)} folders, newest ${timeText(tree.newest)}; walked ${countText(w.entries)} entries in ${agoText(w.ms).replace(/^0 min$/, '<1 min')}${unitsText(w, now)}${w.complete ? '' : '; NOT COMPLETE: the time budget ran out, so some numbers are floors or older'}${w.error ? ` (${w.error})` : ''}`;
    out.push(head);
    if (w.secret) out.push(`  (${w.secret} secret folder${w.secret === 1 ? '' : 's'} left out: not listed, not counted)`);
    const root = rollUp(w);
    const per = o.perFolder ?? (o.focus ? 50 : 8);
    const minBytes = (o.minShare ?? 0.02) * root.bytes;
    walkLines(tree, '  ', per, o.focus ? 0 : minBytes, out, budget, o.focus ? 2 : 99, Date.parse(r.startedAt), now);
  }
  if (budget.left <= 0) out.push('(more folders left out: ask with a focus path for one subtree)');
  return out.join('\n');
}

function walkLines(n: UsageNode, indent: string, per: number, minBytes: number, out: string[], budget: { left: number }, levels: number, since: number, now: number): void {
  if (levels <= 0 || !n.children.length) return;
  const shown = n.children.slice(0, per);
  const rest = n.children.slice(per);
  for (const c of shown) {
    if (budget.left <= 0) return;
    out.push(line(c, indent, since, now));
    budget.left--;
    if (c.bytes >= minBytes && c.bytes > 0) walkLines(c, `${indent}  `, per, minBytes, out, budget, levels - 1, since, now);
  }
  if (rest.length && budget.left > 0) {
    const sum = rest.reduce((a, c) => ({ b: a.b + c.bytes, f: a.f + c.files, m: Math.max(a.m, c.newest), u: a.u + c.unwalked, s: a.s + c.shared }), { b: 0, f: 0, m: 0, u: 0, s: 0 });
    out.push(`${indent}+${rest.length} more: ${sizeText(sum.b, sum.s)}, ${countText(sum.f)} files, newest ${timeText(sum.m)}${sum.u ? `, ${sum.u} of them NOT WALKED YET` : ''}`);
    budget.left--;
  }
}

function find(t: UsageNode, p: string): UsageNode | undefined {
  if (!p) return t;
  let at: UsageNode | undefined = t;
  for (const part of p.split('/')) {
    at = at?.children.find((c) => c.name.toLowerCase() === part.toLowerCase());
    if (!at) return undefined;
  }
  return at;
}

const slashes = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '');

/** The focus as a path inside `root` ('' for the root), or undefined when it names another root. */
export function focusPath(root: string, focus: string): string | undefined {
  const f = slashes(focus).replace(/^\.\//, '');
  const r = slashes(root);
  if (f.toLowerCase() === r.toLowerCase()) return '';
  if (f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return f.slice(r.length + 1);
  // A relative focus belongs to every root; an absolute one only to its own.
  if (/^([a-z]:)?\//i.test(f)) return undefined;
  return f;
}

const joinShown = (root: string, rel: string) => (rel ? `${root}${root.includes('\\') ? '\\' : '/'}${rel.split('/').join(root.includes('\\') ? '\\' : '/')}` : root);

/** The report's size on the wire is bounded by the walkers' depth; this checks a parsed file is one. */
export function isDiskUsageReport(x: unknown): x is DiskUsageReport {
  const r = x as DiskUsageReport;
  return !!r && typeof r === 'object' && r.v === 1 && typeof r.startedAt === 'string' && typeof r.finishedAt === 'string' && Array.isArray(r.roots) && Array.isArray(r.volumes);
}

/** The tool's text for a daemon's answer: the report rendered, or why there is none yet, and the scan running now. */
export function describeDiskUsage(a: DiskUsageAnswer, o: RenderOptions = {}): string {
  const out: string[] = [];
  if (a.report) out.push(renderDiskUsage(a.report, o));
  else out.push('No disk breakdown kept yet: the daemon takes its first one about 10 min after it starts' + (a.running ? '.' : '; ask with refresh to start one now.'));
  if (a.running) out.push(`A new scan is running since ${timeText(Date.parse(a.running.since))} (${a.running.why}); ask again in a few minutes for it.`);
  if (a.note) out.push(`(${a.note})`);
  return out.join('\n');
}
