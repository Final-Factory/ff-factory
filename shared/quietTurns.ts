// Quiet chat (w7859, lothsahn, 2026-12-03: "I really only care when you have a question for me or when you answer a question
// of mine. Is there some way to silence a lot of this noise without breaking the site?"). With a person's `quietChat` setting
// on, their own orchestrator chat hides the routine harness turns: a turn no person started ([dispatch], [worker update],
// [ledger cleanup], a timer, a check-in, ...) that asks them nothing, leaves them no [for you] message and whose replies are
// empty, a bare mark ("-") or a bare "ok", "noted", "ack", "nothing to report" or "no action needed". Only the page hides them: the transcript, the logs and search keep every
// turn, and the orchestrator runs each turn as before. The chat's "Show routine turns" box brings them back (lothsahn: "in
// case I want to debug").
//
// The rule fails open: a reply with more than those few words, a question card, a permission wait, an error, a person's
// message or reaction, and a harness line that needs the person (ALWAYS_SHOWS, parseNotice's attention) show the whole turn.
// There is no "quiet" mark for the orchestrator to set (w7859's design check): with quiet chat on, its brief (agents.ts
// personalBrief) asks for a "-" reply in a turn with nothing for its person, and that reply is the mark; an explicit mark
// would let a slip hide a turn that does say something, while here a reply that says anything shows. No imports from the
// page or the server beyond import-free shared files, so the browser bundle and `node --test` both load it.
import { isAskTool } from './ask.ts';
import { splitForYou } from './forYou.ts';
import { parseNotice } from './notices.ts';
import { parseReaction } from './replies.ts';
import type { TranscriptEvent } from './types.ts';

/** The config key (per person: { <user id>: true }), set with set_app_config. */
export const QUIET_CHAT_KEY = 'quietChat';

/**
 * A reply with nothing for the person: empty, or only marks and punctuation ("-", "—", "…", "."), or one of the few words
 * an orchestrator answers a routine message with. Anything longer shows.
 */
const TRIVIAL = /^[\s\-–—_.·…*`'"~]*$|^\s*(?:ok(?:ay)?|noted|ack(?:nowledged)?|nothing (?:for (?:you|him|her|them) )?(?:here|now|to do|to report)?|no action(?: needed)?)[\s.!\-–—]*$/i;

/** Whether an orchestrator's message says nothing to its person (and carries no [for you] mark). */
export function isTrivialReply(text: string): boolean {
  if (splitForYou(text).forYou) return false;
  return TRIVIAL.test(text);
}

/**
 * Harness lines that need the person though parseNotice does not mark them: a heartbeat (it asks for a status line to them),
 * another owner's note on their work, and the dispatcher's word that a request stalled, may wait forever or was handed to
 * them (each a decision or news that is theirs; server/work.ts dispatchNotice), a non-owner's note on their work, and the
 * restart notice that picks a person's cut-off turn up again (server/agents.ts).
 */
export const ALWAYS_SHOWS = /^\[(?:heartbeat|from another (?:owner|person))\]|^\[app restarted\] .* while you were working on |^\[dispatch\] w\d+ .*": (?:stalled:|may wait forever:|handed to you\b)/;

/** Whether a harness notice always shows in quiet chat (and therefore must always wake its orchestrator, w9224). */
export function alwaysShowsNotice(text: string): boolean {
  return ALWAYS_SHOWS.test(text);
}

/** Whether a harness or person line in the transcript makes its turn one the person must see. */
function userShows(e: Extract<TranscriptEvent, { kind: 'user' }>): boolean {
  if (e.from === 'human') return true;
  // A person's reaction reaches the orchestrator as a harness line: that turn is theirs.
  if (parseReaction(e.text)) return true;
  if (ALWAYS_SHOWS.test(e.text)) return true;
  // [needs you], another person's message, a worker's permission wait, a dispatcher's question, a blocked editor.
  return parseNotice(e.text).attention;
}

/** Whether one event of a turn makes it show. */
function shows(e: TranscriptEvent): boolean {
  switch (e.kind) {
    case 'user':
      return userShows(e);
    case 'assistant':
      return !isTrivialReply(e.text);
    case 'tool_use':
      return !e.parentToolUseId && isAskTool(e.name);
    case 'permission':
    case 'error':
      return true;
    case 'result':
      return !e.ok;
    case 'system':
      return !!parseReaction(e.text);
    default:
      return false;
  }
}

type Turn = { uuid?: string; line: TranscriptEvent; show: boolean };

/**
 * The seqs of the events in routine turns: what a quiet chat hides. Each message in (a 'user' event) opens a turn; what the
 * orchestrator does after the last 'result' waits for the next one, which closes the turns it answers (its `answers`
 * uuids: a message queued while a turn ran gets a result of its own, server/sessions.ts, w2007) and takes those events.
 * Hidden only when nothing in them shows. Where the record is not clean it fails open, hiding nothing of that stretch:
 * - an older turn the result skips had no result of its own (a restart or a stop cut it off): it and this stretch show;
 * - a result naming no open turn (a message delivered out of order, w5931): its stretch shows.
 * A result with no `answers` (an older transcript) closes every open turn, as one. A turn still running is judged on what
 * it holds so far, so it shows the moment it says something. Events before the first message in are never hidden.
 */
export function quietSeqs(events: readonly TranscriptEvent[]): Set<number> {
  const hidden = new Set<number>();
  let open: Turn[] = [];
  let work: TranscriptEvent[] = [];
  const settle = (turns: Turn[], stretch: TranscriptEvent[]) => {
    if (turns.some((t) => t.show) || stretch.some(shows)) return;
    for (const t of turns) hidden.add(t.line.seq);
    for (const e of stretch) hidden.add(e.seq);
  };
  for (const e of events) {
    if (e.kind === 'user') {
      open.push({ uuid: e.uuid, line: e, show: userShows(e) });
      continue;
    }
    if (!open.length) {
      work = [];
      continue;
    }
    if (e.kind !== 'result') {
      work.push(e);
      continue;
    }
    const stretch = [...work, e];
    work = [];
    if (!e.answers?.length) {
      settle(open, stretch);
      open = [];
      continue;
    }
    const named = open.filter((t) => t.uuid && e.answers!.includes(t.uuid));
    if (!named.length) continue; // answered out of order: shown
    const last = open.indexOf(named[named.length - 1]);
    const skipped = open.slice(0, last).filter((t) => !named.includes(t));
    // A turn cut off with no result: the stretch may hold its events and the next one's, mixed; show them.
    if (!skipped.length) settle(named, stretch);
    open = open.filter((t) => !named.includes(t) && !skipped.includes(t));
  }
  // Still running: what is open is judged with what it did so far.
  if (open.length) settle(open, work);
  return hidden;
}

/** Whether quiet chat is on for this person: config `quietChat` is { <user id>: true } (w7859). Off unless set. */
export function quietChatOn(setting: unknown, userId: string | undefined): boolean {
  if (!userId || !setting || typeof setting !== 'object' || Array.isArray(setting)) return false;
  return (setting as Record<string, unknown>)[userId.toLowerCase()] === true;
}
