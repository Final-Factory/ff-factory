// w11838: non-blocking, idempotent player publishing on a machine daemon.
//
// Packing a ~1.5-2 GB Windows player (`tar -czf` -> ~750 MB) and uploading it over a residential uplink takes ~4.5 min
// (measured on lothdesktop, 2026-12-29 w100343: 70 s pack + 204 s hash & upload = 274 s), which exceeds Antigravity
// CLI's 3m0s MCP client deadline. Running pack + upload as a background job keyed by cache entry lets
// publish_attachment(player) return progress within ~45 s and return the attachment id when polled, attach concurrent
// callers to the same job without re-packing, and reuse an already-published player from local cache or the portal.
import fs from 'node:fs';
import { fmtBytes, publishedAttachmentText } from '../shared/attachments.ts';
import type { AttachmentRef } from '../shared/types.ts';
import { publishAttachmentFromMachine } from './attachments.ts';
import { packPlayer, resolvePlayerEntry } from './playerCache.ts';

/** How long one publish_attachment(player) call waits before returning progress (under Antigravity's 180 s MCP timeout). */
export const PLAYER_PUBLISH_WAIT_MS = 45_000;
/** How long a finished publish result is reused in-daemon (well under PLAYER_RETENTION_DAYS = 2 days). */
export const PLAYER_PUBLISH_CACHE_MS = 6 * 60 * 60_000;

export type PlayerPublishPhase = 'packing' | 'hashing' | 'uploading' | 'done' | 'failed';

export interface PlayerPublishJob {
  readonly key: string;
  readonly stamp: string;
  readonly startedAt: number;
  phase: PlayerPublishPhase;
  packSecs?: number;
  totalBytes?: number;
  uploadedBytes?: number;
  finishedAt?: number;
  result?: string;
  error?: Error;
  done: Promise<void>;
}

export interface PlayerPublishRequest {
  root: string | undefined;
  commit: unknown;
  cwd: string;
  tempDir: string;
  roots: string[];
  portalUrl: string;
  token: string;
  plan: (a: Record<string, unknown>) => Promise<string>;
}

export interface PlayerPublishOptions {
  waitMs?: number;
  cacheMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  pack?: typeof packPlayer;
  publish?: typeof publishAttachmentFromMachine;
  platform?: NodeJS.Platform;
  statSize?: (file: string) => Promise<number> | number;
}

/** Human-readable progress message while a player publish continues in the background (w11838). */
export function describePlayerPublish(job: PlayerPublishJob, commit: string, now: number = Date.now()): string {
  const elapsed = Math.max(0, Math.round((now - job.startedAt) / 1000));
  const ask = commit || job.key.slice(0, 40);
  const next = `Call publish_attachment again with player: "${ask}" to wait for the attachment id (it continues in the background; no work is repeated).`;
  if (job.phase === 'packing') {
    return `Still packing player ${job.key} (${elapsed} s elapsed). ${next}`;
  }
  if (job.phase === 'hashing') {
    const size = job.totalBytes ? `${fmtBytes(job.totalBytes)}, ` : '';
    const packed = job.packSecs !== undefined ? `packed in ${job.packSecs} s, ` : '';
    return `Still hashing packed player ${job.key} (${size}${packed}${elapsed} s elapsed). ${next}`;
  }
  const total = job.totalBytes ?? 0;
  const sent = job.uploadedBytes ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  const packed = job.packSecs !== undefined ? `, packed in ${job.packSecs} s` : '';
  return `Still uploading player ${job.key}: ${fmtBytes(sent)} of ${fmtBytes(total)} (${pct}%${packed}, ${elapsed} s elapsed). ${next}`;
}

/** Ask the portal whether it already stores a publishedPlayer attachment for `key`; ignores older portals that reject checkPlayer. */
async function checkPortalPlayer(plan: (a: Record<string, unknown>) => Promise<string>, key: string): Promise<AttachmentRef | undefined> {
  try {
    const raw = await plan({ checkPlayer: key });
    const parsed = JSON.parse(raw) as { existing?: AttachmentRef | null };
    if (parsed.existing && typeof parsed.existing.id === 'string') return parsed.existing;
  } catch {
    // Older portal without checkPlayer support (HTTP 400 "sha256: ...") or transient error: fall through to pack + upload.
  }
  return undefined;
}

/**
 * Daemon-side manager for publish_attachment(player) jobs (w11838): deduplicates in-flight and recent publishes by
 * player cache key + manifest stamp, checks the portal before packing, and bounds each MCP tool call to `waitMs`.
 */
export class PlayerPublishJobs {
  private readonly jobs = new Map<string, PlayerPublishJob>();
  private readonly waitMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pack: typeof packPlayer;
  private readonly publishFile: typeof publishAttachmentFromMachine;
  private readonly platform?: NodeJS.Platform;
  private readonly statSize: (file: string) => Promise<number> | number;

  constructor(o: PlayerPublishOptions = {}) {
    this.waitMs = o.waitMs ?? PLAYER_PUBLISH_WAIT_MS;
    this.cacheMs = o.cacheMs ?? PLAYER_PUBLISH_CACHE_MS;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => undefined);
    this.pack = o.pack ?? packPlayer;
    this.publishFile = o.publish ?? publishAttachmentFromMachine;
    this.platform = o.platform;
    this.statSize = o.statSize ?? (async (f) => (await fs.promises.stat(f)).size);
  }

  /** Inspect a job by cache key (for tests). */
  get(key: string): PlayerPublishJob | undefined {
    return this.jobs.get(key);
  }

  async publish(req: PlayerPublishRequest): Promise<string> {
    const { key, stamp } = await resolvePlayerEntry(req.root, req.commit, { platform: this.platform });
    const commitArg = String(req.commit ?? '').trim();

    const existing = this.jobs.get(key);
    if (existing) {
      if (existing.phase === 'done' && existing.stamp === stamp && this.now() - (existing.finishedAt ?? 0) < this.cacheMs) {
        return existing.result!;
      }
      if (existing.phase !== 'done' && existing.phase !== 'failed') {
        return this.waitFor(existing, commitArg);
      }
      // Failed, expired, or manifest rebuilt: drop and start fresh.
      this.jobs.delete(key);
    }

    // Before packing ~2 GB, check whether the portal already holds a live publishedPlayer for this cache key.
    const reused = await checkPortalPlayer(req.plan, key);
    if (reused) {
      const result = `${publishedAttachmentText(reused, 'worker')}\nAlready on the portal from player cache entry ${key} (w11838). Hand it to a pair run with request_pair's player, or to a worker on a ${key.slice(41)} computer, whose fetch_attachment unpacks it into its own player cache.`;
      const t = this.now();
      this.jobs.set(key, { key, stamp, startedAt: t, finishedAt: t, phase: 'done', result, done: Promise.resolve() });
      this.log(`player cache: reused ${key} (${reused.id}, already on portal)`);
      return result;
    }

    // Re-check after awaiting checkPortalPlayer in case another caller started the same key concurrently.
    const raced = this.jobs.get(key);
    if (raced) {
      if (raced.phase === 'done' && raced.stamp === stamp && this.now() - (raced.finishedAt ?? 0) < this.cacheMs) return raced.result!;
      if (raced.phase !== 'done' && raced.phase !== 'failed') return this.waitFor(raced, commitArg);
    }

    const job = this.start(key, stamp, req);
    this.jobs.set(key, job);
    return this.waitFor(job, commitArg);
  }

  private start(key: string, stamp: string, req: PlayerPublishRequest): PlayerPublishJob {
    const job: PlayerPublishJob = {
      key,
      stamp,
      startedAt: this.now(),
      phase: 'packing',
      done: Promise.resolve(),
    };
    job.done = (async () => {
      let packed: { file: string; key: string } | undefined;
      let result: string | undefined;
      let error: Error | undefined;
      try {
        packed = await this.pack(req.root, key.slice(0, 40), req.tempDir, { platform: this.platform });
        job.packSecs = Math.round((this.now() - job.startedAt) / 1000);
        try {
          job.totalBytes = await this.statSize(packed.file);
        } catch {
          // publishAttachmentFromMachine will report total via onProgress.
        }
        job.phase = 'hashing';
        const out = await this.publishFile(
          req.portalUrl,
          req.token,
          req.cwd,
          req.roots,
          { file: packed.file, player: packed.key },
          req.plan,
          {
            onProgress: (sent, total) => {
              job.phase = 'uploading';
              job.uploadedBytes = sent;
              job.totalBytes = total;
            },
          },
        );
        const totalSecs = Math.round((this.now() - job.startedAt) / 1000);
        this.log(`player cache: published ${packed.key} (packed in ${job.packSecs} s, ${totalSecs} s in all)`);
        result = `${out}\nPacked from this computer's player cache entry ${packed.key} in ${job.packSecs} s (w4613). Hand it to a pair run with request_pair's player, or to a worker on a ${packed.key.slice(41)} computer, whose fetch_attachment unpacks it into its own player cache.`;
      } catch (e) {
        error = e instanceof Error ? e : new Error(String(e));
        this.log(`player cache: publish of ${key} failed after ${Math.round((this.now() - job.startedAt) / 1000)} s: ${error.message}`);
      } finally {
        if (packed) await fs.promises.rm(packed.file, { force: true }).catch(() => undefined);
      }
      if (error) {
        job.error = error;
        job.phase = 'failed';
      } else {
        job.result = result;
        job.phase = 'done';
      }
      job.finishedAt = this.now();
    })();
    return job;
  }

  private async waitFor(job: PlayerPublishJob, commitArg: string): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        job.done,
        new Promise<void>((r) => {
          timer = setTimeout(r, this.waitMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (job.phase === 'done') return job.result!;
    if (job.phase === 'failed') throw job.error!;
    return describePlayerPublish(job, commitArg, this.now());
  }
}
