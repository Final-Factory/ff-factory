// Quiet chat (w7859, lothsahn, 2026-12-03: "I really only care when you have a question for me or when you answer a question
// of mine. Is there some way to silence a lot of this noise without breaking the site?"). With a person's `quietChat` setting
// on, their own orchestrator chat hides the routine harness turns: a turn no person started ([dispatch], [worker update],
// [ledger cleanup], a timer, a check-in, ...) that asks them nothing, leaves them no [for you] message and whose replies are
// empty, a bare mark ("-") or a bare "ok"/"noted". Only the page hides them: the transcript, the logs and search keep every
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
const TRIVIAL = /^[\s\-–—_.·…*`'"~]*$|^\s*(?:ok(?:ay)?|noted|ack(?:nowledged)?|done|nothing (?:for (?:you|him|her|them) )?(?:here|now|to do|to report)?|no action(?: needed)?)[\s.!\-–—]*$/i;

/** Whether an orchestrator's message says nothing to its person (and carries no [for you] mark). */
export function isTrivialReply(text: string): boolean {
  if (splitForYou(text).forYou) return false;
  return TRIVIAL.test(text);
}

/**
 * Harness lines that need the person though parseNotice does not mark them: a heartbeat (it asks for a status line to them),
 * another owner's note on their work, and the dispatcher's word that a request stalled, may wait forever or was handed to
 * them (each a decision or news that is theirs; server/orchestrators.ts dispatchNotice).
 */
const ALWAYS_SHOWS = /^\[(?:heartbeat|from another owner)\]|^\[dispatch\] w\d+ .*": (?:stalled:|may wait forever:|handed to you\b)/;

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

type Turn = { uuid?: string; events: TranscriptEvent[]; show: boolean };

/**
 * The seqs of the events in routine turns: what a quiet chat hides. Each message in (a 'user' event) opens a turn of its own;
 * what the orchestrator does goes to the oldest turn still open (the one the CLI is on), and a 'result' closes the turns it
 * answers (its `answers` uuids: a message queued while a turn ran is answered by a result of its own, server/sessions.ts,
 * w2007), together: one shows them all. A result that names none of them (an older transcript, a message without a uuid)
 * closes every open turn, as one. A turn still running is judged on what it holds so far, so it shows the moment it says
 * something. Events before the first message in (a resumed transcript's tail) are never hidden.
 */
export function quietSeqs(events: readonly TranscriptEvent[]): Set<number> {
  const hidden = new Set<number>();
  let open: Turn[] = [];
  const hide = (turns: Turn[]) => {
    if (turns.some((t) => t.show)) return;
    for (const t of turns) for (const e of t.events) hidden.add(e.seq);
  };
  for (const e of events) {
    if (e.kind === 'user') {
      open.push({ uuid: e.uuid, events: [e], show: userShows(e) });
      continue;
    }
    if (!open.length) continue;
    if (e.kind === 'result') {
      const named = e.answers?.length ? open.filter((t) => t.uuid && e.answers!.includes(t.uuid)) : [];
      const closing = named.length ? named : open;
      // The result itself belongs with what it closes; a failed one shows them.
      closing[0].events.push(e);
      if (shows(e)) closing[0].show = true;
      hide(closing);
      open = open.filter((t) => !closing.includes(t));
      continue;
    }
    open[0].events.push(e);
    if (!open[0].show && shows(e)) open[0].show = true;
  }
  // Still running: each open turn on its own.
  for (const t of open) hide([t]);
  return hidden;
}

/** Whether quiet chat is on for this person: config `quietChat` is { <user id>: true } (w7859). Off unless set. */
export function quietChatOn(setting: unknown, userId: string | undefined): boolean {
  if (!userId || !setting || typeof setting !== 'object' || Array.isArray(setting)) return false;
  return (setting as Record<string, unknown>)[userId.toLowerCase()] === true;
}
