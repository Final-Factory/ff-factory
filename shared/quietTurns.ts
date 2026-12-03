// Quiet chat (w7859, lothsahn, 2026-12-03: "I really only care when you have a question for me or when you answer a question
// of mine. Is there some way to silence a lot of this noise without breaking the site?"). With a person's `quietChat` setting
// on, their own orchestrator chat hides the routine harness turns: a turn no person started ([dispatch], [worker update],
// [ledger cleanup], a timer, a check-in, ...) that asks them nothing, leaves them no [for you] message and whose replies are
// empty or a bare mark ("-"). Only the page hides them: the transcript, the logs and search keep every turn, and the
// orchestrator runs each turn as before. A "Show hidden" toggle over the chat brings them back (lothsahn: "in case I want to
// debug").
//
// The rule fails open: any word of the orchestrator's, any question, card, permission wait, error or message of a person
// shows the whole turn. There is no "quiet" mark for the orchestrator to set (w7859's design check): the empty or "-" reply
// its brief already asks for when a turn has nothing for its person is that mark, and an explicit one would let a slip hide
// a turn that does say something; here a reply that says anything shows. No imports from the page or the server beyond
// import-free shared files, so the browser bundle and `node --test` both load it.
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
const TRIVIAL = /^[\s\-–—_.·…*`'"~]*$|^\s*(?:ok(?:ay)?|noted|ack(?:nowledged)?|done|nothing (?:for (?:you|him|her|them) )?(?:here|now|to do|to report)?|no action(?: needed)?)[\s.!\-–—]*$/i;

/** Whether an orchestrator's message says nothing to its person (and carries no [for you] mark). */
export function isTrivialReply(text: string): boolean {
  if (splitForYou(text).forYou) return false;
  return TRIVIAL.test(text);
}

/** Whether a harness or person line in the transcript makes its turn one the person must see. */
function userShows(e: Extract<TranscriptEvent, { kind: 'user' }>): boolean {
  if (e.from === 'human') return true;
  // A person's reaction reaches the orchestrator as a harness line: that turn is theirs.
  if (parseReaction(e.text)) return true;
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

/**
 * The seqs of the events in routine turns: what a quiet chat hides. A turn runs from a message in (a 'user' event after the
 * last turn's 'result', or the first) to its 'result'; a turn still running is judged on what it holds so far, so it shows
 * the moment it says something. Events before the first message in (a resumed transcript's tail) are never hidden.
 */
export function quietSeqs(events: readonly TranscriptEvent[]): Set<number> {
  const hidden = new Set<number>();
  let turn: TranscriptEvent[] | null = null;
  let show = false;
  const close = () => {
    if (turn && !show) for (const e of turn) hidden.add(e.seq);
    turn = null;
    show = false;
  };
  for (const e of events) {
    if (!turn) {
      if (e.kind !== 'user') continue;
      turn = [];
    }
    turn.push(e);
    if (!show && shows(e)) show = true;
    if (e.kind === 'result') close();
  }
  close();
  return hidden;
}

/** Whether quiet chat is on for this person: config `quietChat` is { <user id>: true } (w7859). Off unless set. */
export function quietChatOn(setting: unknown, userId: string | undefined): boolean {
  if (!userId || !setting || typeof setting !== 'object' || Array.isArray(setting)) return false;
  return (setting as Record<string, unknown>)[userId.toLowerCase()] === true;
}
