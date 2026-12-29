/**
 * An agent host's files and how the host looks by them, apart from agentHost.ts: the file-check thread
 * (server/startChecksThread.ts) loads this and not the agent SDK (w11127).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pidAlive } from './pids.ts';

/** How old a host's heartbeat may be before its host counts as gone. */
export const BEAT_STALE_MS = 30_000;

export function hostFiles(dir: string) {
  const f = (n: string) => path.join(dir, n);
  return { dir, in: f('in.jsonl'), out: f('out.jsonl'), host: f('host.json'), state: f('state.json'), place: f('place.json'), offset: f('daemon.offset'), offsetStop: f('daemon.offset.stop'), delivered: f('daemon.delivered'), endTold: f('daemon.ended'), signalled: f('daemon.signalled'), key: f('daemon.key'), beat: f('beat'), log: f('host.log'), creds: f('creds.sha'), lockEnv: f('lockenv.sha'), scope: f('scope'), progress: f('daemon.progress') };
}

/** host.json */
export interface HostRecord {
  hostProtocol: number;
  sessionId: string;
  pid: number;
  startedAt: string;
  /** The FF Factory code it loaded (LOADED_CODE) and the tools it serves (toolsOf), w2625; a host from before wrote neither. */
  code?: string;
  tools?: string;
}

export const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
};
/** readJson off the event loop (w11816). */
export const readJsonAsync = async <T>(file: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

/**
 * How the host in `dir` looks: `starting` before it wrote host.json, `gone` when its pid is gone, `alive` with a fresh
 * heartbeat, `stale` when its pid runs but its heartbeat is late. A stale host is NOT gone (w799): on BEAST two hosts
 * missed 30 s of heartbeats together under load and beat on for hours after the daemon had dropped them. Whether a
 * stale one is still the host (and not a reused pid) takes its start time (hostWatch.ts hostIdentity).
 */
export type HostLook = 'starting' | 'alive' | 'stale' | 'gone';
export function hostLook(dir: string, now = Date.now(), cachedRec?: HostRecord): HostLook {
  const f = hostFiles(dir);
  const rec = cachedRec ?? readJson<HostRecord>(f.host);
  if (!rec) return 'starting';
  if (!pidAlive(rec.pid)) return 'gone';
  try {
    return now - fs.statSync(f.beat).mtimeMs < BEAT_STALE_MS ? 'alive' : 'stale';
  } catch {
    return 'stale';
  }
}

/** hostLook for the file-check thread: the time is taken there, since an ask may wait its turn, and host.json comes back once read. */
export function hostLookNow(dir: string, cached?: HostRecord): { look: HostLook; rec?: HostRecord } {
  const rec = cached ?? readJson<HostRecord>(hostFiles(dir).host);
  return { look: rec ? hostLook(dir, Date.now(), rec) : 'starting', rec };
}
