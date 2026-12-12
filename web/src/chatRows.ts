import type { Requester, SessionInfo } from '../../shared/types.ts';

/**
 * Whose project orchestrator a session is (a person's own), or undefined for the dispatcher, a person's portal (All
 * projects) orchestrator and every other session. w9026: a portal owner has both; only the project one is "their chat".
 */
export const chatOwner = (s: SessionInfo | undefined): Requester | undefined =>
  s?.kind === 'orchestrator' && s.orchestratorRole === 'personal' && !s.portal ? s.requestedBy : undefined;

/**
 * The other people's orchestrator rows of the sidebar: one per person, by name, never one of the viewer's own sessions
 * (`ownIds`: the open orchestrator, and in All projects the viewer's project one too) nor anyone's portal orchestrator (w9026).
 */
export function otherChats(sessions: readonly SessionInfo[], ownIds: readonly (string | undefined)[], me?: string): SessionInfo[] {
  const seen = new Set<string>();
  if (me) seen.add(me.toLowerCase());
  const rows: SessionInfo[] = [];
  for (const s of sessions) {
    const who = chatOwner(s);
    if (!who || ownIds.includes(s.id)) continue;
    const key = who.userId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(s);
  }
  return rows.sort((a, b) => a.title.localeCompare(b.title));
}
