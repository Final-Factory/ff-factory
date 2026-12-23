import fs from 'node:fs';
import path from 'node:path';
import {
  sanitizeUsageSample,
  USAGE_HISTORY_FILE,
  USAGE_HISTORY_KEEP_DAYS,
  USAGE_HISTORY_MAX_BYTES,
  type UsageSample,
} from '../shared/usageHistory.ts';

/**
 * Bounded, in-place rotating JSONL store for 10-minute machine usage samples (w9691).
 *
 * Used both on the machine daemon (`<appDir>/logs/usage-history.jsonl`, readable by Low-integrity sandbox workers)
 * and on the portal (`<dataDir>/usage-history/<machine>/usage-history.jsonl`).
 *
 * Rotation copies the active file to `.1` and truncates the active file in place (never renaming over it) so the
 * inode and Windows mandatory label / Linux Landlock grant remain intact. Kept separate from `server/portalLogs.ts`
 * (which stays strictly read-only, enforced by `portalLogs.test.ts`).
 */

const DAY_MS = 24 * 60 * 60_000;

export interface UsageStoreOptions {
  maxBytes?: number;
  keepDays?: number;
  nowMs?: number;
}

/** Read the newest timestamp already written in `file` (from its last 4 KB) to avoid duplicate appends on sync. */
function lastTimestampIn(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return undefined;
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]) as { at?: unknown };
        if (typeof parsed?.at === 'string') return parsed.at;
      } catch {
        // partial or corrupt tail line
      }
    }
  } catch {
    // file absent
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

/**
 * Append one sanitized usage sample to `<dir>/usage-history.jsonl`.
 * Rotates in place to `.1` when the active file reaches `maxBytes`, and drops `.1` once its newest entry is older
 * than `keepDays`. Deduplicates if `sample.at` equals the last written sample's timestamp.
 */
export function appendUsageSample(dir: string, raw: UsageSample, opts: UsageStoreOptions = {}): boolean {
  const s = sanitizeUsageSample(raw);
  if (!s) return false;
  const maxBytes = opts.maxBytes ?? USAGE_HISTORY_MAX_BYTES;
  const keepDays = opts.keepDays ?? USAGE_HISTORY_KEEP_DAYS;
  const nowMs = opts.nowMs ?? Date.now();
  const cutoffMs = nowMs - keepDays * DAY_MS;

  // Reject samples already older than the retention window.
  const atMs = Date.parse(s.at);
  if (Number.isNaN(atMs) || atMs < cutoffMs) return false;

  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, USAGE_HISTORY_FILE);
    const backup = `${file}.1`;

    // Deduplicate against the newest entry already in the active file.
    const lastAt = lastTimestampIn(file);
    if (lastAt === s.at) return false;

    try {
      const st = fs.statSync(file);
      if (st.size >= maxBytes) {
        fs.copyFileSync(file, backup);
        fs.truncateSync(file, 0);
      }
    } catch {
      // file does not exist yet
    }

    // Prune `.1` if every entry in it is older than `keepDays`.
    const backupLastAt = lastTimestampIn(backup);
    if (backupLastAt !== undefined) {
      const backupLastMs = Date.parse(backupLastAt);
      if (!Number.isNaN(backupLastMs) && backupLastMs < cutoffMs) {
        try {
          fs.unlinkSync(backup);
        } catch {
          // ignore
        }
      }
    }

    fs.appendFileSync(file, `${JSON.stringify(s)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export interface ReadUsageOptions {
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  /** 'newest' (default) or 'oldest'. */
  order?: 'newest' | 'oldest';
  maxReadBytes?: number;
}

function readTailFile(file: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return undefined;
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return '';
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Read usage samples from `<dir>/usage-history.jsonl` (and `.1`), deduplicated by `at`, filtered by `sinceMs`/`untilMs`.
 */
export function readUsageHistory(dir: string, opts: ReadUsageOptions = {}): UsageSample[] {
  const maxBytes = opts.maxReadBytes ?? 8 * 1024 * 1024;
  const file = path.join(dir, USAGE_HISTORY_FILE);
  const files = [`${file}.1`, file];
  const byAt = new Map<string, UsageSample>();

  for (const f of files) {
    const text = readTailFile(f, maxBytes);
    if (!text) continue;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const s = sanitizeUsageSample(parsed);
      if (!s) continue;
      const ms = Date.parse(s.at);
      if (opts.sinceMs !== undefined && ms < opts.sinceMs) continue;
      if (opts.untilMs !== undefined && ms > opts.untilMs) continue;
      byAt.set(s.at, s);
    }
  }

  const rows = [...byAt.values()].sort((a, b) =>
    opts.order === 'oldest' ? a.at.localeCompare(b.at) : b.at.localeCompare(a.at),
  );
  return opts.limit !== undefined && opts.limit > 0 ? rows.slice(0, opts.limit) : rows;
}
