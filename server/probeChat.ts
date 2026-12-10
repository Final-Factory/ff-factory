// w8927: the chat of a throwaway probe login (`fffctl user probe`, server/loginProbe.ts). A live check drives the portal in
// a real browser as that login (`--browser`), and its messages must come back without starting an orchestrator: a probe
// login has no Claude account, and nothing it says may become work or spend. So a message to a probe login's own
// orchestrator is recorded as theirs, answered by this canned line, and, unless it answers a card already, followed by a
// card (an ask_person call and its result, which Orchestrators.observeAsk opens like any other): the "Waiting on you"
// card the check answers. Its answer is recorded the same way and closes the card. No process ever starts.
import { randomUUID } from 'node:crypto';
import type { Requester, SessionInfo, TranscriptEvent } from '../shared/types.ts';
import type { DistributiveOmit } from './store.ts';
import { ASK_TOOL } from '../shared/ask.ts';
import { NOTE_MARKS } from '../shared/conditional.ts';
import { splitReply } from '../shared/replies.ts';

/** A probe login's name: probe- and 8 hex digits (loginProbe.ts probeName). No other login may take one. */
export const PROBE_LOGIN = /^probe-[0-9a-f]{8}$/;
export const isProbeLogin = (userId: string | undefined): boolean => !!userId && PROBE_LOGIN.test(userId);

/**
 * w8913: the chats a cell keeps of probe logins the hub no longer lists, to remove. A probe's login, and the hub's chat of
 * it, go when the probe ends (server/loginDelete.ts), but each cell its browser opened made a chat of its own, which stayed
 * in that project's sidebar: the live tabs probe's stills on 3c0d870 showed two "w8913 probe" chats in Wingman's and Lens
 * Scout's, one in Light Tree's and Legal's. A cell drops them when the hub's people list no longer names the login. A
 * person's own chat never goes this way: only a probe's (probe- and 8 hex digits, a name no person can take).
 */
export function goneProbeChats(sessions: Iterable<SessionInfo>, listed: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const s of sessions) {
    const u = s.kind === 'orchestrator' && s.orchestratorRole === 'personal' ? s.requestedBy?.userId : undefined;
    if (u && isProbeLogin(u) && !listed.has(u)) out.push(s.id);
  }
  return out;
}

export const PROBE_REPLY = 'Probe check: this is a throwaway probe login, so no orchestrator runs here and nothing is spent. Answer the card to finish the check.';
export const PROBE_ANSWERED = 'Probe check: your answer is recorded.';
export const PROBE_QUESTION = 'Probe check: does this card answer from where you see it?';
export const PROBE_OPTIONS = [
  { label: 'Yes, it answers.', description: 'The probe records the answer and the card closes.', recommended: true },
  { label: 'No, it does not.', description: 'The probe records the answer and the card closes.' },
];

/** The probe's reply to `text` in chat `sid`; returns the uuid of the person's line. */
export function probeReply(append: (sid: string, e: DistributiveOmit<TranscriptEvent, 'seq' | 't'>) => unknown, sid: string, text: string, requestedBy?: Requester): string {
  const uuid = randomUUID();
  append(sid, { kind: 'user', text, from: 'human', uuid, ...(requestedBy ? { requestedBy } : {}) });
  const answers = splitReply(text, NOTE_MARKS).quote?.seq !== undefined;
  append(sid, { kind: 'assistant', text: answers ? PROBE_ANSWERED : PROBE_REPLY });
  if (!answers) {
    const toolUseId = `probe-${uuid}`;
    append(sid, { kind: 'tool_use', toolUseId, name: ASK_TOOL, input: { question: PROBE_QUESTION, options: PROBE_OPTIONS } });
    append(sid, { kind: 'tool_result', toolUseId, isError: false, text: 'shown' });
  }
  return uuid;
}
