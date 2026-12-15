import fs from 'node:fs';
import path from 'node:path';
import { sanitizeThrottleEvent, THROTTLE_LOG_FILE, type ProcessThrottleEvent } from '../shared/processThrottle.ts';

/**
 * Rolling JSONL writer for per-machine `process_throttle` events (w9269), kept separate from `server/portalLogs.ts`
 * (which stays strictly read-only, enforced by `portalLogs.test.ts`).
 */
const MAX_BYTES = 2 * 1024 * 1024;

export function appendThrottleLog(dir: string, raw: ProcessThrottleEvent): boolean {
  const e = sanitizeThrottleEvent(raw);
  if (!e) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, THROTTLE_LOG_FILE);
    try {
      const st = fs.statSync(file);
      if (st.size >= MAX_BYTES) {
        fs.copyFileSync(file, `${file}.1`);
        fs.truncateSync(file, 0);
      }
    } catch {
      // file does not exist yet
    }
    fs.appendFileSync(file, `${JSON.stringify(e)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
