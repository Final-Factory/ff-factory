// Work a person decided against (w7316, asked by lothsahn). On 2026-11-30 at about 17:15 UTC lothsahn decided not to file
// w6780's leftover follow-up ("move one big flying station's buildings in parallel"). w6780 was closed, so nothing recorded
// it: the decision lived only in the orchestrator's chat. Seven hours later the orchestrator filed the same idea as w7302,
// and request_work's overlap check named w6780 only as "related". lothsahn: "I thought we decided not to do w7302. Doesn't
// that add a lot of complexity?" (w6599 was the same kind of miss: "we already said we wanted the saves not to use the
// default save location for workers, I thought?")
//
// So a decline is kept as its own entry, apart from the request it came from (which may be closed, or pruned from the
// ledger later): what was declined, the request it came from, the person's words and the date. Entries come from
// file_follow_ups drop, the hand-up card's Drop, update_work close cancelled with a note, a declined intake request, and
// record_decline (a decline the orchestrator heard in chat, the source request open or closed). request_work holds a
// filing whose title matches one of its person's entries until override_decline carries that person's words; the dispatcher's
// [work request] notice and a worker's read_work show the matching entries. docs/orchestrators.md, "Declined work".
//
// The match is conservative on purpose (a false hold blocks real work): it is on the declined title's content words, most
// of them in the new title, never on a brief's many words, and the hold shows the match so the override is one call.
import fs from 'node:fs';
import path from 'node:path';
import { settleStems, stem } from './priorDecisions.ts';

/** One thing a person decided against. */
export interface Decline {
  /** "d12". */
  id: string;
  /** What was declined: a follow-up's title, a request's title, or a short summary of the idea. */
  what: string;
  /** The request it came from ("w6780"), when there was one. */
  from?: string;
  /** The person's words, quoted (or the reason their orchestrator gave, naming their words). */
  words: string;
  /** The person who declined it: display name and user id. */
  by: string;
  userId: string;
  at: string;
  /** How it was recorded: file_follow_ups drop, card drop, cancel, intake decline, record_decline. */
  via: 'drop' | 'card' | 'cancel' | 'intake' | 'record';
}

/** A decline a new filing may repeat, and the words both share. */
export interface DeclineMatch {
  d: Decline;
  shared: string[];
  /** It names the request the decline came from in related_ids. */
  namesSource: boolean;
}

export const DECLINE_WHAT_CHARS = 200;
export const DECLINE_WORDS_CHARS = 400;
/** Kept this long, and at most this many (the newest). */
export const DECLINE_KEEP_DAYS = 180;
export const DECLINE_MAX = 500;
/** A match shares at least this many content words with the declined title, and covers this share of them. */
const MIN_SHARED = 3;
const COVER = 0.6;
/** And they are at least this share of the new title's words (a long title that mentions it in passing is not it), unless it names the source. */
const BACK = 0.25;

/** A title's content stems, stemmed twice so "buildings" and "building" both meet "build". */
const stems = (s: string) => new Set([...settleStems(s)].map(stem).filter((x) => x.length >= 3));

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The declines in `list` that a filing with this title (and related ids) may repeat, strongest first. Only `userId`'s, when given. */
export function declineMatches(list: readonly Decline[], title: string, related: readonly string[] = [], userId?: string): DeclineMatch[] {
  const t = stems(title);
  if (!t.size) return [];
  const rel = new Set(related.map((r) => r.trim().toLowerCase()));
  const out: (DeclineMatch & { cover: number })[] = [];
  for (const d of list) {
    if (userId && d.userId.toLowerCase() !== userId.toLowerCase()) continue;
    const dw = stems(d.what);
    if (!dw.size) continue;
    const shared = [...dw].filter((x) => t.has(x));
    const cover = shared.length / dw.size;
    const namesSource = !!d.from && rel.has(d.from.toLowerCase());
    if (shared.length < Math.min(MIN_SHARED, dw.size) || cover < COVER) continue;
    if (!namesSource && shared.length / t.size < BACK) continue;
    out.push({ d, shared, namesSource, cover });
  }
  return out.sort((a, b) => b.cover - a.cover || Number(b.namesSource) - Number(a.namesSource) || b.d.at.localeCompare(a.d.at)).map(({ cover: _c, ...m }) => m);
}

/** "lothsahn declined "move one big flying station's buildings in parallel" (from w6780) on 2026-11-30: "…"". */
export function declineLine(d: Decline): string {
  return `${d.by} declined "${d.what}"${d.from ? ` (from ${d.from})` : ''} on ${d.at.slice(0, 10)}: "${d.words}"`;
}

/** request_work's refusal of a filing that matches its person's declines. */
export function declineHold(person: string, matches: readonly DeclineMatch[]): string {
  const ms = matches.slice(0, 3);
  return (
    `HELD, not filed (w7316): ${ms.map((m) => `${declineLine(m.d)} [same words: ${m.shared.join(', ')}${m.namesSource ? `; names ${m.d.from}` : ''}]`).join('; ')}. ` +
    `File it only if ${person}'s own words in this turn ask for it: call request_work again with override_decline quoting them. ` +
    `If it is different work, say how in the title (the match is on the title's words) or pass override_decline with ${person}'s words that ask for it.`
  );
}

/** Lines for the dispatcher's notice and a worker's read_work: the declines a request's title matches. */
export function declineNotes(matches: readonly DeclineMatch[]): string[] {
  return matches.slice(0, 3).map((m) => `Declined earlier (w7316): ${declineLine(m.d)}.`);
}

/** The kept declines: data/declines.json, rewritten whole (a few hundred short entries). */
export interface DeclineStore {
  list(): Decline[];
  add(d: Omit<Decline, 'id'>): Decline;
}

export function declineStore(file: string | undefined, now: () => number = Date.now): DeclineStore {
  let items: Decline[] = [];
  let seq = 0;
  if (file) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8')) as { seq?: number; items?: Decline[] };
      items = Array.isArray(v.items) ? v.items.filter((d) => d && typeof d.what === 'string' && typeof d.words === 'string') : [];
      seq = typeof v.seq === 'number' ? v.seq : items.length;
    } catch {
      // none yet, or unreadable: start empty
    }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // written beside and renamed: a process that dies mid-write leaves the last whole one
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ seq, items }, null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error(`declines: could not save ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return {
    list() {
      const old = now() - DECLINE_KEEP_DAYS * 86_400_000;
      return items.filter((d) => (Date.parse(d.at) || 0) >= old);
    },
    add(d) {
      const old = now() - DECLINE_KEEP_DAYS * 86_400_000;
      const e: Decline = { ...d, id: `d${++seq}`, what: clip(d.what.replace(/\s+/g, ' ').trim(), DECLINE_WHAT_CHARS), words: clip(d.words.replace(/\s+/g, ' ').trim(), DECLINE_WORDS_CHARS) };
      items = [...items.filter((x) => (Date.parse(x.at) || 0) >= old), e].slice(-DECLINE_MAX);
      save();
      return e;
    },
  };
}
