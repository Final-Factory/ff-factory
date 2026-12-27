// w11564: a chat the data guard deleted and `fffctl migrate-h4 restore-chats` put back. The running portal holds the spend
// record, so it corrects the record itself, before each pass of the guard.
import { listTranscripts } from './dataGuard.ts';
import type { SpendStore } from './spend.ts';

/** Every chat the record calls deleted whose file is there is marked as kept again. Returns how many. */
export function markReturnedChats(dir: string, spend: Pick<SpendStore, 'sessions' | 'setTranscript'>): number {
  let n = 0;
  for (const f of listTranscripts(dir)) {
    if (spend.sessions.get(f.id)?.transcript?.state !== 'pruned') continue;
    spend.setTranscript(f.id, { state: f.gz ? 'gz' : 'full', bytes: f.bytes });
    n++;
  }
  return n;
}
