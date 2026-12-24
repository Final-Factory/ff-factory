/**
 * w9304: a worker whose resume found its conversation gone ("No conversation found with session ID", SessionInfo
 * conversationLost, set by its process in server/sessions.ts) starts again in a fresh conversation, in the same session,
 * request and sandbox, with a hand-off built from FF Factory's own transcript of it: what it last said and did, and the
 * messages it had not answered, sent again. Pure: Agents.healLostConversation reads the transcript and sends.
 */
import type { DeliveredAttachment, Requester, SessionInfo, TranscriptEvent } from '../shared/types.ts';

/** How much of the old conversation the hand-off quotes. */
const SAID = 8;
const SAID_CHARS = 700;
const TOOLS = 15;

export type Unanswered = { text: string; from: 'human' | 'orchestrator' | 'system'; requestedBy?: Requester; attachments?: DeliveredAttachment[] };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The messages its last turns never answered: the people's and orchestrators' messages after its last turn's result (the
 * turn its resume failed in, and any sent behind it). The harness's own notes about the failure are not among them.
 */
export function unansweredMessages(events: TranscriptEvent[]): Unanswered[] {
  const last = events.findLastIndex((e) => e.kind === 'result');
  const out: Unanswered[] = [];
  for (const e of events.slice(last + 1)) {
    if (e.kind !== 'user') continue;
    out.push({ text: e.text, from: e.from, ...(e.requestedBy ? { requestedBy: e.requestedBy } : {}), ...(e.attachments?.length ? { attachments: e.attachments } : {}) });
  }
  return out;
}

/** A short line for a tool call: its name and the first of what it was given. */
function toolLine(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const first = ['command', 'CommandLine', 'file_path', 'Path', 'pattern', 'description', 'prompt'].map((k) => i[k]).find((v) => typeof v === 'string') as string | undefined;
  return first ? `${name}: ${clip(oneLine(first), 140)}` : name;
}

/**
 * The hand-off that opens its new conversation: why it is new, where it works and for which requests, and from its old
 * conversation (the tail of the transcript) what it last said and the tools it last used, newest last.
 */
export function handOffText(info: Pick<SessionInfo, 'machineId' | 'machineSandbox'>, lostId: string, events: TranscriptEvent[], requests: string[], opening?: string): string {
  const said = events.filter((e): e is Extract<TranscriptEvent, { kind: 'assistant' }> => e.kind === 'assistant' && !!e.text.trim()).slice(-SAID);
  const tools = events.filter((e): e is Extract<TranscriptEvent, { kind: 'tool_use' }> => e.kind === 'tool_use' && !e.parentToolUseId).slice(-TOOLS);
  const where = info.machineSandbox ? `${info.machineId ? `${info.machineId}/` : ''}${info.machineSandbox}, on the branch you had` : '';
  const lines = [
    `${opening ?? `[FF Factory] Handover (w9304): your agent process could not resume its conversation (${lostId}: "No conversation found with session ID", its runtime no longer has it)`}, so this is a NEW conversation of the same agent${requests.length ? ` on ${requests.join(', ')}` : ''}${where ? `, in the same folder (${where})` : ''}. You remember nothing of the earlier one: below is FF Factory's own record of its end. Read the request${requests.length > 1 ? 's' : ''} again (read_work) and check the folder (git status, git log, what you left in your temp folder) before you repeat a step.`,
  ];
  if (said.length) {
    lines.push('', 'What you said last (newest last):');
    for (const e of said) lines.push(`- ${e.t}: ${clip(oneLine(e.text), SAID_CHARS)}`);
  }
  if (tools.length) {
    lines.push('', 'The tools you used last (newest last):');
    for (const e of tools) lines.push(`- ${toolLine(e.name, e.input)}`);
  }
  if (!said.length && !tools.length) lines.push('', 'Its transcript here holds nothing of what it did.');
  return lines.join('\n');
}

/** The messages that go to the new conversation: the hand-off first, then each unanswered message as it was sent. */
export function healMessages(handOff: string, unanswered: Unanswered[]): Unanswered[] {
  if (!unanswered.length) return [{ text: `${handOff}\n\nNo message was waiting for an answer: carry on with your request's work.`, from: 'system' }];
  const [first, ...rest] = unanswered;
  return [{ ...first, text: `${handOff}\n\n--- The message you had not answered ---\n${first.text}` }, ...rest];
}
