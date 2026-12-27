// w11698: notices a sleeping worker can do nothing about yet (docs/orchestrators.md, "Notices held for a sleeping worker").
// They wait on its session (SessionInfo.heldNotices) and go above the next message that really wakes it.

/** One notice kept for a sleeping worker's next real wake. */
export interface HeldNotice {
  /** When it was held (ISO). */
  at: string;
  text: string;
  /** The request it is about: it follows that request to a session that replaces this one. */
  work?: string;
}

/** First words of the block, so the agent, a test and a count all find it. */
export const HELD_NOTICES_MARK = '[held notices]';

/** The held notices as one block, to go above the message that wakes the worker. Empty when there are none. */
export function formatHeldNotices(held: readonly HeldNotice[]): string {
  if (!held.length) return '';
  const n = held.length === 1 ? '1 notice' : `${held.length} notices`;
  return [
    `${HELD_NOTICES_MARK} ${n} from FF Factory, kept while you slept because nothing waited on you (w11698). They are FF Factory's words, not a person's. The message that woke you is below them.`,
    ...held.map((h, i) => `${i + 1}. (${h.at.slice(0, 16).replace('T', ' ')} UTC) ${h.text}`),
    '[end of held notices]',
  ].join('\n\n');
}
