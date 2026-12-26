// w11547: the value-level half of the way back from the H4 split (server/h4Join.ts). Pure functions, no files.
//
// `rejoin` answers one question for every value both sides may have changed since the split: given what it was before the
// split (`o`), what each side was given (`hb`, `cb`) and what each side has now (`h`, `c`), what is it in one portal again?
// Absent is `undefined`. A value one side left alone never overrides the other side's change, a deletion counts only when
// the other side left the value alone, and where both changed the same scalar the newer record wins and the path is named.
import { isDeepStrictEqual } from 'node:util';

export type Prefer = 'hub' | 'cell';

/** The join stops here and has changed nothing. */
export class H4JoinRefusal extends Error {}

export interface RejoinCtx {
  /** Paths both sides changed to different values, where one value was picked. Ids and field names only, never values. */
  conflicts: Set<string>;
  /** Two different records made since the split under one id cannot be told apart: refuse instead of mixing them. */
  strictIds?: boolean;
  /** Numbers are running totals (spend): what each side added since the split is added up. */
  sum?: boolean;
  /** A run-once flag set on either side stays set. */
  orFlags?: boolean;
}

type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => a === b || isDeepStrictEqual(a, b);

/** JSON text with sorted keys: equal values give equal text whatever order their keys were written in. */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const TIME_KEYS = ['updatedAt', 'lastActivityAt', 'lastAt', 'lastUsedAt', 'asOf', 'at'] as const;
const timeOf = (v: unknown): number => {
  if (typeof v === 'number') return v;
  return typeof v === 'string' ? Date.parse(v) : NaN;
};

/** The side whose record is newer, or `fallback` when neither says. */
export function newerSide(h: Obj, c: Obj, fallback: Prefer): Prefer {
  for (const k of TIME_KEYS) {
    const a = timeOf(h[k]);
    const b = timeOf(c[k]);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a > b ? 'hub' : 'cell';
  }
  return fallback;
}

/** The field a list's records are told apart by, when every record of every given list has it and none repeats. */
function listKey(...lists: unknown[][]): string | undefined {
  if (!lists.some((l) => l.length)) return undefined;
  return ['uuid', 'id', 'sha256', 'name'].find((k) =>
    lists.every((l) => l.every((x) => isObj(x) && typeof x[k] === 'string') && new Set(l.map((x) => (x as Obj)[k])).size === l.length),
  );
}

/** Two lists' items in one: by `at` in the direction the preferred list runs, else the preferred side's order with the rest before it (lists here keep their newest last and are cut from the front). */
function ordered(items: { v: unknown; mine: boolean }[], pref: unknown[]): unknown[] {
  const at = (v: unknown) => (isObj(v) ? timeOf(v.at) : NaN);
  if (items.length && items.every((x) => Number.isFinite(at(x.v)))) {
    const down = pref.length > 1 && at(pref[0]) > at(pref[pref.length - 1]);
    return items.map((x) => x.v).sort((a, b) => (down ? at(b) - at(a) : at(a) - at(b)));
  }
  return [...items.filter((x) => !x.mine), ...items.filter((x) => x.mine)].map((x) => x.v);
}

function rejoinLists(o: unknown[], hb: unknown[], cb: unknown[], h: unknown[], c: unknown[], at: string, prefer: Prefer, ctx: RejoinCtx): unknown[] {
  const pref = prefer === 'hub' ? h : c;
  const key = listKey(o, hb, cb, h, c);
  if (key) {
    const maps = [o, hb, cb, h, c].map((l) => new Map(l.map((x) => [(x as Obj)[key] as string, x])));
    const [mo, mhb, mcb, mh, mc] = maps;
    const mine = new Set((prefer === 'hub' ? mh : mc).keys());
    const out: { v: unknown; mine: boolean }[] = [];
    for (const id of new Set([...mo.keys(), ...mh.keys(), ...mc.keys()])) {
      const v = rejoin(mo.get(id), mhb.get(id), mcb.get(id), mh.get(id), mc.get(id), `${at}[${id}]`, prefer, ctx);
      if (v !== undefined) out.push({ v, mine: mine.has(id) });
    }
    return ordered(out, pref);
  }
  if ([...h, ...c].some((x) => typeof x === 'number')) {
    ctx.conflicts.add(at);
    return pref;
  }
  const texts = (l: unknown[]) => new Set(l.map(canon));
  const [thb, tcb, th, tc] = [hb, cb, h, c].map(texts);
  const gone = (t: string) => (thb.has(t) && !th.has(t)) || (tcb.has(t) && !tc.has(t));
  const other = prefer === 'hub' ? c : h;
  const tp = texts(pref);
  const seen = new Set<string>();
  const extra = other.filter((x) => {
    const t = canon(x);
    if (tp.has(t) || gone(t) || seen.has(t)) return false;
    seen.add(t);
    return true;
  });
  return ordered([...pref.filter((x) => !gone(canon(x))).map((v) => ({ v, mine: true })), ...extra.map((v) => ({ v, mine: false }))], pref);
}

/** A sealed vault value is one thing: its iv, tag and text never come from two sides. */
const isSealed = (v: unknown) => isObj(v) && typeof v.iv === 'string' && typeof v.tag === 'string' && typeof v.ct === 'string';

const lastPart = (at: string) => at.slice(at.lastIndexOf('.') + 1);

export function rejoin(o: unknown, hb: unknown, cb: unknown, h: unknown, c: unknown, at: string, prefer: Prefer, ctx: RejoinCtx): unknown {
  const hSame = same(h, hb);
  const cSame = same(c, cb);
  if (hSame && cSame) return o;
  if (h === undefined && hb !== undefined) return cSame ? undefined : rejoin(o, hb, cb, hb, c, at, prefer, ctx);
  if (c === undefined && cb !== undefined) return hSame ? undefined : rejoin(o, hb, cb, h, cb, at, prefer, ctx);
  if (h === undefined) return cb === undefined ? c : rejoin(o, cb, cb, cb, c, at, prefer, ctx);
  if (c === undefined) return hb === undefined ? h : rejoin(o, hb, hb, h, hb, at, prefer, ctx);
  if (hSame && same(o, cb)) return c;
  if (cSame && same(o, hb)) return h;

  const sums = ctx.sum && typeof h === 'number' && typeof c === 'number';
  if (!sums && !(ctx.sum && isObj(h)) && same(h, c)) return h;

  const key = lastPart(at);
  // Cumulative readings of one process, not totals: the newer record's stand.
  const atomic = isSealed(h) || isSealed(c) || (ctx.sum && (key === 'cum' || key === 'lastCost'));
  if (isObj(h) && isObj(c) && !atomic) {
    if (ctx.strictIds && at.endsWith(']') && hb === undefined && cb === undefined) {
      throw new H4JoinRefusal(`${at} was made on both sides since the split, with different contents under one id`);
    }
    const side = newerSide(h, c, prefer);
    const [oo, ohb, ocb] = [o, hb, cb].map((v) => (isObj(v) ? v : {}));
    const out: Obj = {};
    for (const k of new Set([...Object.keys(h), ...Object.keys(c), ...Object.keys(oo)])) {
      const v = rejoin(oo[k], ohb[k], ocb[k], h[k], c[k], `${at}.${k}`, side, ctx);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(h) && Array.isArray(c)) {
    const list = (v: unknown) => (Array.isArray(v) ? v : []);
    return rejoinLists(list(o), list(hb), list(cb), h, c, at, prefer, ctx);
  }
  if (sums && !atomic) {
    const n = (v: unknown) => (typeof v === 'number' ? v : 0);
    // A moment in epoch ms is no total.
    if (h > 1e11 && c > 1e11) return Math.max(h, c);
    return n(o) + (h - n(hb)) + (c - n(cb));
  }
  if (hSame) return c;
  if (cSame) return h;
  if (ctx.sum && key === 'firstAt') return String(h) < String(c) ? h : c;
  if (ctx.orFlags && typeof h === 'boolean' && typeof c === 'boolean') return h || c;
  if (/cursor|(^|\.)(seq|sentSeq|culpritDueUntil)$/i.test(at) && /^\d+$/.test(String(h)) && /^\d+$/.test(String(c))) return BigInt(String(h)) > BigInt(String(c)) ? h : c;
  ctx.conflicts.add(at);
  return prefer === 'hub' ? h : c;
}

// ---------------------------------------------------------------- ids and paths in the cell's text

export interface Renumbered {
  from: string;
  to: string;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Rewrites the cell's text for the hub: ids that get a new number, and folders that move. An id counts only as a word of its
 * own (`w11540`, `w11540.c2`, `w11540:x`, `#/work/w11540`, `w11540-w11542`): a branch (`w11540-fix`), a file (`w11540.md`) and
 * a path below it (`w11540/x`) name something outside the ledger that keeps its name.
 */
export function rewriter(ids: readonly Renumbered[], folders: readonly { from: string; to: string }[]): (s: string) => string {
  const to = new Map(ids.map((r) => [r.from, r.to]));
  const moves = [...folders].filter((f) => f.from !== f.to).sort((a, b) => b.from.length - a.from.length).map((f) => ({ ...f, re: new RegExp(`${esc(f.from)}(?![\\w.-])`, 'g') }));
  return (s) => {
    let out = s;
    if (to.size && /[wr]\d/.test(out)) {
      out = out.replace(/(?<![A-Za-z0-9_])(?<!(?<!\bw\d+)-)([wr]\d+)(?![A-Za-z0-9_])(?![-/](?!w\d))(?!\.(?!c\d)[A-Za-z0-9])/g, (m) => to.get(m) ?? m);
    }
    for (const f of moves) if (out.includes(f.from)) out = out.replace(f.re, () => f.to);
    return out;
  };
}

/** `fix` on every string and key of a JSON value. */
export function rewriteJson<T>(v: T, fix: (s: string) => string): T {
  if (typeof v === 'string') return fix(v) as T;
  if (Array.isArray(v)) return v.map((x) => rewriteJson(x, fix)) as T;
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [fix(k), rewriteJson(x, fix)])) as T;
  return v;
}

// ---------------------------------------------------------------- lines

const lineTime = (l: string): number => {
  try {
    const v = JSON.parse(l) as { at?: unknown; t?: unknown };
    return timeOf(v.at ?? v.t);
  } catch {
    return NaN;
  }
};

/** Two append-only logs in one: every line of both once, in time order when every line has a time. */
export function unionLines(h: string, c: string): string {
  const lines = (s: string) => s.split('\n').filter(Boolean);
  const hub = lines(h);
  const have = new Set(hub);
  const all = [...hub, ...lines(c).filter((l) => !have.has(l))].map((l) => ({ l, at: lineTime(l) }));
  if (all.every((x) => Number.isFinite(x.at))) all.sort((a, b) => a.at - b.at);
  return all.length ? `${all.map((x) => x.l).join('\n')}\n` : '';
}

/** One session's transcript that both sides went on writing: what they share, then both tails in time order, numbered on. */
export function joinTranscripts(h: string, c: string): string {
  if (h.startsWith(c)) return h;
  if (c.startsWith(h)) return c;
  const a = h.split('\n').filter(Boolean);
  const b = c.split('\n').filter(Boolean);
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  const seqOf = (l: string) => {
    try {
      return Number((JSON.parse(l) as { seq?: unknown }).seq) || 0;
    } catch {
      return 0;
    }
  };
  let seq = n ? seqOf(a[n - 1]) : 0;
  const tails = [...a.slice(n), ...b.slice(n)].map((l) => ({ l, at: lineTime(l) }));
  // A line without a time (cut off by a crash) stays right after the one before it.
  for (let i = 1; i < tails.length; i++) if (!Number.isFinite(tails[i].at)) tails[i].at = tails[i - 1].at;
  if (tails.every((x) => Number.isFinite(x.at))) tails.sort((x, y) => x.at - y.at);
  const out = tails.map(({ l }) => {
    try {
      return JSON.stringify({ ...(JSON.parse(l) as object), seq: ++seq });
    } catch {
      return l;
    }
  });
  return `${[...a.slice(0, n), ...out].join('\n')}\n`;
}
