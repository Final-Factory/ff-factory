// The parts of a page's state a reconnect need not resend (w6336). Sessions have their own delta (w5907, pageSessions.ts);
// the rest of a state (2.5 MB on lothsahn's reconnects on 2026-11-27, 1-3 s over Funnel) went whole on every reconnect.
// The page sends a hash of each part it holds, and of each request in `work` (`parts` on /ws); the server leaves out
// every part, and every request, whose JSON hashes the same now, and says which (AppState.partsKept, workDelta). The
// hash is of the page's own copy as it stands, the live events laid on it, so a part the events left behind is sent.
// w7720: a ledger too long for a hash per request (4.27 MB, thousands of requests, on 2026-12-02: every reconnect got it
// whole) goes as hashes of hashes instead (`workb`): each request falls in one of up to 256 buckets by its id, a bucket's
// hash is of its requests' ids and hashes, and the server resends only the requests of the buckets that differ, and not
// even the list of ids when the page's order hash says it holds the same requests in the same order (workDelta.order).
import type { AppState, WorkItem } from './types.ts';

/** The whole parts a page may keep: the biggest after sessions and work (server/pageState.ts stateSizes). */
export const KEPT_PARTS = ['reports', 'machines', 'delegations', 'accounts', 'standingAgents'] as const;
export type KeptPart = (typeof KEPT_PARTS)[number];

/**
 * The longest `parts` a server reads: the whole parts' hashes, and a hash per request for up to about 100 requests
 * (about 18 characters each) or, past that, an order hash and up to 256 bucket hashes (w7720, about 3,100 characters).
 */
export const PARTS_HAVE_MAX = 4096;

/**
 * w7720: how many buckets a long ledger's hashes go in (`workb`), the first that fits: 256 hashes of up to 11 characters
 * fit PARTS_HAVE_MAX with the whole parts, and a reconnect after one request changed resends that request's bucket, about
 * 1/256 of the ledger (about 24 KB of a 4.46 MB test ledger; 60 KB more for the ids when the order moved). A server
 * reads any count from 1 to WORK_BUCKETS_MAX.
 */
export const WORK_BUCKETS = [256, 128, 64] as const;
export const WORK_BUCKETS_MAX = 1024;

/** Which of `n` buckets a request falls in, by its id (FNV-1a): the same on the page and the server. */
export function bucketOf(id: string, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return (h >>> 0) % n;
}

/** Each bucket's hash of its requests' `id=hash` lines, in id order (so the ledger's order does not move it). */
function bucketsOf(lines: readonly { id: string; line: string }[], n: number): string[] {
  const buckets: string[][] = Array.from({ length: n }, () => []);
  for (const { id, line } of lines) buckets[bucketOf(id, n)].push(line);
  return buckets.map((b) => hashText(b.sort().join('\n')));
}
const linesOf = (work: readonly WorkItem[], hashWork: (w: WorkItem) => string = hashOf) => work.map((w) => ({ id: w.id, line: `${w.id}=${hashWork(w)}` }));
export function bucketHashes(work: readonly WorkItem[], n: number, hashWork: (w: WorkItem) => string = hashOf): string[] {
  return bucketsOf(linesOf(work, hashWork), n);
}

/**
 * The page's requests in the server's order (server/orchestrators.ts workForPage: newest change first, a stable sort).
 * The page lays live `work` events where they fall (an update in place, a new request last), so its own order drifts
 * from the server's after any event; the order hash is taken of this order instead, which is the server's again.
 */
export function pageOrder(work: readonly WorkItem[]): WorkItem[] {
  return [...work].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/** The hash of the requests' ids in order (pageOrder's on the page, the state's own on the server). */
export function orderHash(work: readonly WorkItem[]): string {
  return hashText(work.map((w) => w.id).join(','));
}

/** A 53-bit hash of a string (cyrb53), in base 36: the same on the page and the server for the same JSON. */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * hashText by the JSON it hashes, for the parts and requests seen lately (w6382): a reconnect's parts are mostly as they
 * were, and the server's cyrb53 of them took 25-48 ms of each state build on the portal (stall profiles 2026-11-27 14:31Z).
 * A Map finds a long string by its length and contents, natively. Emptied when the JSON it holds passes HASH_MEMO_CHARS
 * (one reconnect's parts were about 700 KB), so parts that changed long ago do not pile up, here or on the page.
 */
const hashMemo = new Map<string, string>();
let hashMemoChars = 0;
// w7720: more than the whole ledger (4.27 MB on 2026-12-02), or each reconnect emptied it partway and hashed it all again.
export const HASH_MEMO_CHARS = 12_000_000;
export function hashOf(v: unknown): string {
  const s = JSON.stringify(v ?? null);
  let h = hashMemo.get(s);
  if (h === undefined) {
    h = hashText(s);
    if (hashMemoChars + s.length > HASH_MEMO_CHARS) {
      hashMemo.clear();
      hashMemoChars = 0;
    }
    hashMemo.set(s, h);
    hashMemoChars += s.length;
  }
  return h;
}

/** What a reconnecting page sends as `parts`: `reports:<hash>;...;work:<id>=<hash>,...`. Undefined when it has no state. */
export function partsHave(app: AppState | null | undefined): string | undefined {
  if (!app) return undefined;
  const out: string[] = [];
  for (const k of KEPT_PARTS) if (app[k] !== undefined) out.push(`${k}:${hashOf(app[k])}`);
  // A hash per request while they fit; else (w7720) the order hash and the buckets' hashes, the most buckets that fit.
  if (app.work?.length) {
    const used = out.join(';').length + 1;
    const lines = linesOf(app.work);
    const work = `work:${lines.map((l) => l.line).join(',')}`;
    if (used + work.length < PARTS_HAVE_MAX) out.push(work);
    else {
      const order = orderHash(pageOrder(app.work));
      for (const n of WORK_BUCKETS) {
        const workb = `workb:${order},${bucketsOf(lines, n).join(',')}`;
        if (used + workb.length < PARTS_HAVE_MAX) {
          out.push(workb);
          break;
        }
      }
    }
  }
  return out.length ? out.join(';') : undefined;
}

/** A page's `parts`, read: the whole parts' hashes and the requests'. Anything malformed is left out (it is then sent). */
export interface PartsHave {
  parts: Map<string, string>;
  work: Map<string, string>;
  /** w7720: the page's order hash and its buckets' hashes (`workb`), when it sent them. */
  buckets?: { order: string; hashes: string[] };
}
export function readPartsHave(raw: string | null | undefined): PartsHave {
  const parts = new Map<string, string>();
  const work = new Map<string, string>();
  let buckets: PartsHave['buckets'];
  if (!raw || raw.length > PARTS_HAVE_MAX) return { parts, work };
  for (const piece of raw.split(';')) {
    const i = piece.indexOf(':');
    if (i <= 0) continue;
    const k = piece.slice(0, i);
    const v = piece.slice(i + 1);
    if (k === 'work') {
      for (const pair of v.split(',')) {
        const m = /^([\w-]{1,40})=([a-z0-9]{1,12})$/.exec(pair);
        if (m) work.set(m[1], m[2]);
      }
    } else if (k === 'workb') {
      const [order, ...hashes] = v.split(',');
      const ok = (h: string) => /^[a-z0-9]{1,12}$/.test(h);
      if (ok(order) && hashes.length >= 1 && hashes.length <= WORK_BUCKETS_MAX && hashes.every(ok)) buckets = { order, hashes };
    } else if ((KEPT_PARTS as readonly string[]).includes(k) && /^[a-z0-9]{1,12}$/.test(v)) parts.set(k, v);
  }
  return buckets ? { parts, work, buckets } : { parts, work };
}

/**
 * The server's side: `state` (built whole) less what the page said it holds unchanged. Kept parts are deleted from it
 * and named in `partsKept`; unchanged requests are left out of `work`, and `workDelta.ids` lists every request in order.
 * w7720: from buckets, `work` holds every request of each bucket whose hash differs (the server cannot tell which of
 * them changed), and `workDelta` is `{ order }` in place of the ids when the page's order hash is the server's.
 */
export function dropKeptParts(state: AppState, raw: string | null | undefined, hashWork: (w: WorkItem) => string = hashOf): AppState {
  const have = readPartsHave(raw);
  if (!have.parts.size && !have.work.size && !have.buckets) return state;
  const out: AppState = { ...state };
  const kept: KeptPart[] = [];
  for (const k of KEPT_PARTS) {
    const h = have.parts.get(k);
    if (h !== undefined && state[k] !== undefined && hashOf(state[k]) === h) {
      delete (out as Partial<AppState>)[k];
      kept.push(k);
    }
  }
  if (kept.length) out.partsKept = kept;
  if (have.work.size && state.work) {
    const changed = state.work.filter((w) => have.work.get(w.id) !== hashWork(w));
    if (changed.length < state.work.length) {
      out.work = changed;
      out.workDelta = { ids: state.work.map((w) => w.id) };
    }
  } else if (have.buckets && state.work) {
    const { order, hashes } = have.buckets;
    const differ = bucketHashes(state.work, hashes.length, hashWork).map((h, i) => h !== hashes[i]);
    const changed = state.work.filter((w) => differ[bucketOf(w.id, hashes.length)]);
    if (changed.length < state.work.length) {
      out.work = changed;
      out.workDelta = orderHash(state.work) === order ? { order } : { ids: state.work.map((w) => w.id) };
    }
  }
  return out;
}

/**
 * The page's side: `next` with what it left out filled from the page's own state `had`. Undefined when `next` names a
 * part or a request the page has no copy of (cannot happen: it named only what it held): the page then fetches it all.
 */
export function fillKeptParts(had: AppState | null | undefined, next: AppState): AppState | undefined {
  if (!next.partsKept && !next.workDelta) return next;
  if (!had) return undefined;
  const out: AppState = { ...next, partsKept: undefined, workDelta: undefined };
  const into = out as unknown as Record<string, unknown>;
  for (const k of next.partsKept ?? []) {
    if (had[k] === undefined) return undefined;
    into[k] = had[k];
  }
  if (next.workDelta) {
    const byId = new Map<string, WorkItem>((had.work ?? []).map((w) => [w.id, w]));
    for (const w of next.work ?? []) byId.set(w.id, w);
    const work: WorkItem[] = [];
    // w7720: `order`: the page's own requests in pageOrder, which the server matched by this hash. Checked again here: a
    // whole state fetched while the socket opened may have replaced the copy the page hashed.
    let ids = next.workDelta.ids;
    if (!ids && next.workDelta.order !== undefined) {
      const mine = pageOrder(had.work ?? []);
      if (orderHash(mine) === next.workDelta.order) ids = mine.map((w) => w.id);
    }
    if (!ids) return undefined;
    for (const id of ids) {
      const w = byId.get(id);
      if (!w) return undefined;
      work.push(w);
    }
    out.work = work;
  }
  return out;
}
