// The "do not resume" mark on a worker (w11621): while SessionInfo.noResume is set nothing starts that worker, so a computer's
// hold can lift without starting workers whose work was replaced, moved or finished. Set and cleared by do_not_resume.
import type { SessionInfo } from './types.ts';

/** Why a marked worker does not start, for its sender, its page and its kept messages; undefined without the mark. */
export function noResumeText(s: Pick<SessionInfo, 'id' | 'noResume'>): string | undefined {
  const m = s.noResume;
  if (!m) return undefined;
  return `worker ${s.id} is marked "do not resume" (${m.reason}; set by ${m.by} at ${m.at.slice(0, 16).replace('T', ' ')}Z)${m.tookOver ? `; ${m.tookOver} took over its work: write there instead` : ''}. Nothing starts it until do_not_resume clears the mark`;
}
