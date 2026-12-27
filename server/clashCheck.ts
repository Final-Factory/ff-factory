/**
 * w11479: a text check of two Rust diffs for a type one side changed and the other side's new code uses, before a merge.
 *
 * Final-Factory/ffu main did not compile on 2026-12-25 15:43-16:34Z: ffu#3218 added the variant `Shown::Joining` while
 * ffu#3319, merged 8 minutes earlier, added a match over `Shown`. #3218's green gate was 5 merges old. Side A is the pull
 * request's own diff, side B the trunk's since the pull request's green gate run was created. Flagged, for .rs files under
 * crates/, when
 *   1. one side adds a variant to an existing enum T and the other side's new lines have 2 or more match arms on `T::`,
 *   2. one side adds a field to an existing struct T and the other side's new lines build a `T { ... }` without `..` and
 *      without that field,
 *   3. one side removes a variant and the other side's new lines use `T::Variant`.
 * Types made in the same diff, `-> T {`, struct/impl/for headers and lines only moved are left out. Function signatures are
 * too: they would flag 17 or more merges a day (w10812's replay; the three rules flagged 7 of 403, one of them the break).
 *
 * A flag costs one more gate run, never a refusal for good. Two callers: machine/clashGate.ts (`ff-pr merge`, local git) and
 * server/blockerWatch.ts (merge on green at its recheck cap, GitHub's API: checkClashAtCap). Both fail open.
 */
import type { Runner } from './githubTokens.ts';
import { mergeTrunkIn, trunkSinceGreen, type FreshCheckResult } from './freshBeforeMerge.ts';
import type { RepoCi } from './repoCi.ts';
import { isRevertBranch } from './trunkHold.ts';

export type Side = 'old' | 'new';

interface DiffLine {
  /** Its line number in its own side's file. */
  line: number;
  text: string;
  /** The unbroken run of added (or removed) lines it is in. */
  run: number;
  /** Its hunk names a type, module or macro near it, so it may be a member of one. */
  inItem: boolean;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  add: DiffLine[];
  rem: DiffLine[];
}

export interface Member {
  kind: 'struct' | 'enum';
  type: string;
  name: string;
  path: string;
}

/** One side's changed type members and the new code it can clash with. */
export interface SideDiff {
  files: DiffFile[];
  added: Member[];
  removed: Member[];
}

export interface Clash {
  type: string;
  /** One line: what changed on which side, and what on the other side uses it. */
  text: string;
}

const RUST_FILE = /^crates\/.*\.rs$/;
const ITEM = /\b(?:struct|enum|mod|macro_rules)\b/;
/** A field (1) or a variant (2). */
const MEMBER = /^\s+(?:pub(?:\([^)]*\))? )?([a-z_]\w*): |^\s+([A-Z]\w*)\s*(?:[,({]|$|= )/;
const HEADER = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:struct|impl|enum|trait|mod|union)\b/;

/** The Rust files under crates/ of a unified diff (`git diff`, or GitHub's diff media type; any number of context lines). */
export function parseRustDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | undefined;
  let oldPath = '';
  let oldLeft = 0;
  let newLeft = 0;
  let oldAt = 0;
  let newAt = 0;
  let run = 0;
  let last = '';
  let inItem = false;
  const pathOf = (s: string) => s.replace(/\t.*$/, '').replace(/^[ab]\//, '');
  for (const l of diff.split('\n')) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(l);
      if (h) {
        oldAt = Number(h[1]);
        oldLeft = h[2] === undefined ? 1 : Number(h[2]);
        newAt = Number(h[3]);
        newLeft = h[4] === undefined ? 1 : Number(h[4]);
        inItem = ITEM.test(h[5]);
        last = '';
      } else if (l.startsWith('diff --git ')) f = undefined;
      else if (l.startsWith('--- ')) oldPath = pathOf(l.slice(4));
      else if (l.startsWith('+++ ')) {
        const newPath = pathOf(l.slice(4));
        f = { oldPath, newPath, add: [], rem: [] };
        if (RUST_FILE.test(newPath === '/dev/null' ? oldPath : newPath)) files.push(f);
      }
      continue;
    }
    const mark = l[0] ?? ' ';
    if (mark === '\\') continue;
    const text = l.slice(1).replace(/\r$/, '');
    if (mark !== last) run++;
    last = mark;
    inItem ||= ITEM.test(text);
    if (mark === '-') {
      f?.rem.push({ line: oldAt++, text, run, inItem });
      oldLeft--;
    } else if (mark === '+') {
      f?.add.push({ line: newAt++, text, run, inItem });
      newLeft--;
    } else {
      oldAt++;
      newAt++;
      oldLeft--;
      newLeft--;
    }
  }
  return files;
}

const indentOf = (s: string) => s.length - s.trimStart().length;

/** The struct or enum whose body holds line `line` (1-based) of `src`: the nearest line above that is indented less. */
export function enclosingType(src: readonly string[], line: number): { kind: 'struct' | 'enum'; type: string } | undefined {
  if (line < 1 || line > src.length) return undefined;
  const ind = indentOf(src[line - 1]);
  for (let i = line - 2; i >= 0; i--) {
    const s = src[i];
    const t = s.trimStart();
    if (!t || indentOf(s) >= ind || t.startsWith('//') || t.startsWith('#')) continue;
    const m = /\b(struct|enum) (\w+)/.exec(s);
    return m ? { kind: m[1] as 'struct' | 'enum', type: m[2] } : undefined;
  }
  return undefined;
}

const trimmed = (ls: readonly DiffLine[]) => new Set(ls.map((l) => l.text.trim()));

function memberLines(f: DiffFile, side: Side): { l: DiffLine; m: RegExpExecArray }[] {
  const other = trimmed(side === 'new' ? f.rem : f.add);
  return (side === 'new' ? f.add : f.rem).flatMap((l) => {
    const m = l.inItem ? MEMBER.exec(l.text) : null;
    return m && !other.has(l.text.trim()) ? [{ l, m }] : [];
  });
}

const pathOn = (f: DiffFile, side: Side) => (side === 'new' ? f.newPath : f.oldPath);

/** The files whose text sideOf reads, to find the type each changed member is in. */
export function filesToRead(files: readonly DiffFile[]): { side: Side; path: string }[] {
  return files.flatMap((f) => (['old', 'new'] as const).filter((s) => memberLines(f, s).length).map((side) => ({ side, path: pathOn(f, side) })));
}

/** One side's diff with its changed members; `read` answers a file's text on a side of it. */
export function sideOf(files: DiffFile[], read: (side: Side, path: string) => string): SideDiff {
  const members = (side: Side) =>
    files.flatMap((f) => {
      const lines = memberLines(f, side);
      if (!lines.length) return [];
      const path = pathOn(f, side);
      const src = read(side, path).split('\n');
      return lines.flatMap(({ l, m }): Member[] => {
        const e = enclosingType(src, l.line);
        return e && (e.kind === 'struct') === !!m[1] ? [{ ...e, name: m[1] ?? m[2], path }] : [];
      });
    });
  const added = members('new');
  const removed = members('old');
  const typesIn = (ls: readonly DiffLine[]) => new Set(ls.flatMap((l) => /\b(?:struct|enum) \w+/.exec(l.text)?.[0] ?? []));
  const were = typesIn(files.flatMap((f) => f.rem));
  const made = new Set([...typesIn(files.flatMap((f) => f.add))].filter((t) => !were.has(t)));
  const key = (m: Member) => `${m.kind} ${m.type}.${m.name}`;
  const minus = (a: Member[], b: Member[]) => {
    const has = new Set(b.map(key));
    return a.filter((m) => !has.has(key(m)));
  };
  return { files, added: minus(added, removed).filter((m) => !made.has(`${m.kind} ${m.type}`)), removed: minus(removed, added) };
}

interface NewCode {
  /** New lines, comments and lines only moved left out. */
  lines: { text: string; path: string }[];
  literals: { type: string; body: string; path: string }[];
}

function newCodeOf(files: readonly DiffFile[]): NewCode {
  const gone = trimmed(files.flatMap((f) => f.rem));
  const moved = (text: string) => !text.trim() || gone.has(text.trim());
  const out: NewCode = { lines: [], literals: [] };
  for (const f of files) {
    const code = f.add.filter((l) => !l.text.trimStart().startsWith('//'));
    for (const l of code) if (!moved(l.text)) out.lines.push({ text: l.text, path: f.newPath });
    const runs = new Map<number, string[]>();
    for (const l of code) {
      const r = runs.get(l.run);
      if (r) r.push(l.text);
      else runs.set(l.run, [l.text]);
    }
    for (const r of runs.values()) out.literals.push(...literalsOf(r.join('\n'), moved).map((x) => ({ ...x, path: f.newPath })));
  }
  return out;
}

/** The `T { ... }` literals in an unbroken run of new lines. One the run cuts short (its last brace is an old line) ends there. */
function literalsOf(text: string, moved: (line: string) => boolean): { type: string; body: string }[] {
  const out: { type: string; body: string }[] = [];
  for (const m of text.matchAll(/(?<=[\s(=&]|^)([A-Z]\w*) \{/gm)) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const before = text.slice(lineStart, m.index);
    if (HEADER.test(before) || /->[^{;=]*$/.test(before) || /\b(?:for|struct|impl|enum|trait|mod)\s+$/.test(before)) continue;
    const from = m.index + m[0].length;
    let i = from;
    for (let depth = 1; i < text.length && depth; i++) depth += text[i] === '{' ? 1 : text[i] === '}' ? -1 : 0;
    const lineEnd = text.indexOf('\n', i - 1);
    if (text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).split('\n').every(moved)) continue;
    out.push({ type: m[1], body: text.slice(from, i) });
  }
  return out;
}

const word = (w: string) => new RegExp(`\\b${w}\\b`);

function hits(changed: SideDiff, code: NewCode, who: string, other: string): Clash[] {
  const out: Clash[] = [];
  const say = (m: Member, what: string, uses: string, path: string) => out.push({ type: m.type, text: `${who} ${what} (${m.path}); ${other} ${uses} (${path})` });
  for (const m of changed.added) {
    if (m.kind === 'enum') {
      const arm = new RegExp(`\\b${m.type}::\\w+.*(?:=>|\\|)`);
      const arms = code.lines.filter((l) => arm.test(l.text));
      if (arms.length >= 2) say(m, `adds the variant ${m.type}::${m.name}`, `adds ${arms.length} match arms on ${m.type}`, arms[0].path);
    } else {
      const lit = code.literals.find((l) => l.type === m.type && !l.body.includes('..') && !word(m.name).test(l.body));
      if (lit) say(m, `adds the field ${m.type}.${m.name}`, `builds a ${m.type} without it`, lit.path);
    }
  }
  for (const m of changed.removed) {
    if (m.kind !== 'enum') continue;
    const use = code.lines.find((l) => word(`${m.type}::${m.name}`).test(l.text));
    if (use) say(m, `removes the variant ${m.type}::${m.name}`, 'uses it in new code', use.path);
  }
  return out;
}

/** What of each side's changed types the other side's new code uses. */
export function clashesOf(pr: SideDiff, trunk: SideDiff, trunkName = 'main'): Clash[] {
  return [...hits(pr, newCodeOf(trunk.files), 'this pull request', trunkName), ...hits(trunk, newCodeOf(pr.files), trunkName, 'this pull request')];
}

/** The types named by `clashes`, each once. */
export const clashTypes = (clashes: readonly Clash[]) => [...new Set(clashes.map((c) => c.type))];

// ---------------------------------------------------------------- the switch and the log line both routes share

/** Live config `ciClashCheck`: on unless "off". */
export const clashCheckOn = (v: unknown) => v !== 'off';

export type ClashRoute = 'ff-pr-merge' | 'merge-on-green';

export const oneLine = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim().slice(0, max);

/** The one journal line of a flag (w10812 counts them: grep "clash check: flagged"). */
export function clashFlagLine(f: { route: ClashRoute; pr: string; head: string; types: readonly string[]; request?: string; detail: string }): string {
  return `clash check: flagged route=${f.route} pr=${f.pr} types=${f.types.map((t) => oneLine(t, 80)).join(',')} head=${f.head.slice(0, 10)} request=${f.request ?? 'none'}: ${oneLine(f.detail, 1000)}`;
}

export const clashOpenLine = (route: ClashRoute, pr: string, why: string) => `clash check: not checked route=${route} pr=${pr} (fail open): ${oneLine(why, 300)}`;

// ---------------------------------------------------------------- ff-pr merge's question to the portal

export interface ClashRpcDeps {
  on: () => boolean;
  /** A CI hold is on (a red trunk is one): the extra gate run could not start, and the trunk's fix must not wait. */
  paused: (repo: string) => boolean;
  request?: string;
  log: (line: string) => void;
}

/** The pull request a `pr_clash` call is about. */
export function rpcPr(args: Record<string, unknown>): string {
  const { repo, pr } = args;
  if (typeof repo !== 'string' || !/^[\w.-]{1,60}\/[\w.-]{1,100}$/.test(repo) || !Number.isInteger(pr) || Number(pr) < 1) throw new Error('pr_clash: repo and pr are required');
  return `${repo}#${pr}`;
}

/** `ff-pr merge` asks whether to check (`ask`), or reports a flag or a check that failed (`open`); the daemon forwards it as `pr_clash`. */
export function clashRpc(args: Record<string, unknown>, d: ClashRpcDeps): string {
  const { op } = args;
  const ref = rpcPr(args);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  if (op === 'ask') {
    if (!d.on()) return JSON.stringify({ on: false, why: 'ciClashCheck is off' });
    // Not orchestrators.isTrunkFixWork: with no hold on, it still counts every request linked to a red-trunk one, which
    // turned this check off for whole groups of ordinary pull requests.
    const why = d.paused(args.repo as string) ? 'the CI queue is paused (a CI hold is on)' : isRevertBranch(text(args.headRef)) ? 'it reverts a merge' : undefined;
    return JSON.stringify(why ? { on: false, why } : { on: true });
  }
  if (op === 'flag') {
    const types = Array.isArray(args.types) ? args.types.filter((t): t is string => typeof t === 'string' && /^\w{1,80}$/.test(t)).slice(0, 20) : [];
    const head = /^[0-9a-f]{40}$/.test(text(args.head)) ? text(args.head) : 'unknown';
    d.log(clashFlagLine({ route: 'ff-pr-merge', pr: ref, head, types, request: d.request, detail: text(args.detail) }));
    return '{}';
  }
  if (op === 'open') {
    d.log(clashOpenLine('ff-pr-merge', ref, text(args.why)));
    return '{}';
  }
  throw new Error('pr_clash: op is ask, flag or open');
}

// ---------------------------------------------------------------- merge on green at its recheck cap (server/blockerWatch.ts)

/** More files than this to read from GitHub for one check: not checked (fail open). */
const MAX_READS = 400;
/** Files read per GraphQL call. */
const READ_BATCH = 40;

/** The text of each `<commit>:<path>` of `repo`, READ_BATCH to a call; one GraphQL cuts short (over 512 kB) by itself. */
async function readBlobs(gh: Runner, repo: string, exprs: readonly string[]): Promise<Map<string, string>> {
  const [owner, name] = repo.split('/');
  const texts = new Map<string, string>();
  for (let i = 0; i < exprs.length; i += READ_BATCH) {
    const batch = exprs.slice(i, i + READ_BATCH);
    const fields = batch.map((e, n) => `f${n}: object(expression: ${JSON.stringify(e)}) { ... on Blob { text isTruncated } }`).join(' ');
    const r = await gh('gh', ['api', 'graphql', '-f', `query={ repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} } }`]);
    if (r.code !== 0) throw new Error(`gh api graphql: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    const got = (JSON.parse(r.stdout) as { data?: { repository?: Record<string, { text?: string | null; isTruncated?: boolean } | null> } }).data?.repository;
    for (const [n, e] of batch.entries()) {
      const b = got?.[`f${n}`];
      if (typeof b?.text !== 'string') throw new Error(`${e} not read`);
      if (!b.isTruncated) {
        texts.set(e, b.text);
        continue;
      }
      const at = e.indexOf(':');
      const raw = await gh('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${encodeURI(e.slice(at + 1))}?ref=${e.slice(0, at)}`]);
      if (raw.code !== 0) throw new Error(`${e} not read: ${(raw.stderr || raw.stdout).trim().slice(0, 200)}`);
      texts.set(e, raw.stdout);
    }
  }
  return texts;
}

/**
 * The clashes of pull request `pr` at `head` with the trunk since its green gate run, read from GitHub one call after another
 * (docs/github-throttle.md). Throws when it cannot tell.
 */
export async function clashesOnGithub(gh: Runner, c: RepoCi, pr: number, head: string): Promise<Clash[]> {
  const since = await trunkSinceGreen(gh, c, head);
  if ('unread' in since) throw new Error(since.unread);
  const { base, tip } = since;
  if (!base || !tip || base === tip) return [];
  const api = async (...args: string[]) => {
    const r = await gh('gh', ['api', ...args]);
    if (r.code !== 0) throw new Error(`gh api ${args.at(-1)}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return r.stdout;
  };
  const diff = async (from: string, to: string) => parseRustDiff(await api('-H', 'Accept: application/vnd.github.diff', `repos/${c.repo}/compare/${from}...${to}`));
  const trunkFiles = await diff(base, tip);
  if (!trunkFiles.length) return [];
  const forkPoint = (await api('--jq', '.merge_base_commit.sha', `repos/${c.repo}/compare/${tip}...${head}?per_page=1`)).trim();
  if (!/^[0-9a-f]{40}$/.test(forkPoint)) throw new Error(`no merge base of #${pr} and ${c.trunk}`);
  const prFiles = await diff(forkPoint, head);
  const wants = [
    ...filesToRead(prFiles).map((w) => `${w.side === 'new' ? head : forkPoint}:${w.path}`),
    ...filesToRead(trunkFiles).map((w) => `${w.side === 'new' ? tip : base}:${w.path}`),
  ];
  if (wants.length > MAX_READS) throw new Error(`${wants.length} files to read, more than ${MAX_READS}`);
  const texts = await readBlobs(gh, c.repo, wants);
  const side = (files: DiffFile[], oldRef: string, newRef: string) => sideOf(files, (s, p) => texts.get(`${s === 'new' ? newRef : oldRef}:${p}`) ?? '');
  return clashesOf(side(prFiles, forkPoint, head), side(trunkFiles, base, tip), c.trunk);
}

export type ClashCheckResult = FreshCheckResult & { clashes?: Clash[] };

/** Merge on green's last look at the recheck cap: a clash merges the trunk in for one more gate run; none, or any error, merges. */
export async function checkClashAtCap(gh: Runner, c: RepoCi, pr: number, head: string, sleep?: (ms: number) => Promise<void>): Promise<ClashCheckResult> {
  try {
    const clashes = await clashesOnGithub(gh, c, pr, head);
    if (!clashes.length) return { action: 'merge' };
    const stale = { crates: [], why: clashes.map((x) => x.text).join('; '), moved: clashTypes(clashes).join(', ') };
    return { ...(await mergeTrunkIn(gh, c, pr, head, stale, sleep)), clashes };
  } catch (e) {
    console.warn(clashOpenLine('merge-on-green', `${c.repo}#${pr}`, (e as Error).message));
    return { action: 'merge' };
  }
}
