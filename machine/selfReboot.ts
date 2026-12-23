// The daemon's side of a machine rebooting itself (w6792, shared/selfReboot.ts). On Windows it tells its supervisor it works,
// in logs/daemon-alive.json every DAEMON_ALIVE_EVERY_MS ({pid, at, linked}): a fresh one from the daemon the supervisor runs
// now, linked to the portal, ends a stuck episode, so no reboot follows. It reads back what the supervisor wrote about
// rebooting (logs/supervisor-reboot.json) and the daemon sends that to the portal. macOS and Linux have no supervisor of
// ours (launchd and systemd restart the daemon) and a reboot needs root there: they only report why they are not eligible.
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeSelfReboot, type SelfRebootInfo } from '../shared/selfReboot.ts';

/**
 * In the daemon's logs folder: {pid, at, linked, portalUnreachable?}, rewritten every DAEMON_ALIVE_EVERY_MS. portalUnreachable
 * is the last try that failed before a link opened (no answer, or a 502, 503 or 504), kept until the portal welcomes a link:
 * the supervisor then holds a reboot while it is recent (SUPERVISOR_PORTAL_HOLD_S), since this daemon works and a reboot would
 * not bring the portal back (w6809's review).
 */
export const DAEMON_ALIVE = 'daemon-alive.json';
export const DAEMON_ALIVE_EVERY_MS = 30_000;
/** The supervisor counts a heartbeat this old or newer as live (three missed writes are not). */
export const DAEMON_ALIVE_FRESH_S = 90;
/** In the daemon's logs folder: what the supervisor saw and did (shared/selfReboot.ts SelfRebootInfo, plus lastLiveAt). */
export const SELF_REBOOT_STATE = 'supervisor-reboot.json';

/** Why a Mac or Linux machine does not reboot itself (w6792's research, 2026-11-28). */
export const NOT_ELIGIBLE: Partial<Record<NodeJS.Platform, string>> = {
  darwin:
    'macOS: launchd restarts the daemon (KeepAlive) and there is no supervisor of ours to see it stuck; a reboot needs root, and with FileVault on the disk stays locked after a restart until someone types the password, so the machine would not come back by itself',
  linux: 'Linux: systemd restarts the daemon (Restart=always) and there is no supervisor of ours to see it stuck; a reboot needs root, which the daemon does not have',
};

/** The last try to link that failed because the portal could not be reached; cleared once a link is welcomed. */
export interface PortalUnreachable {
  at: string;
  why: string;
}

/** w6809's review: whether a failed try to link says the portal cannot be reached (not that it refused this daemon). */
export function portalUnreachableBy(failure: { status?: number; message?: string }): string | undefined {
  if (failure.status === undefined) return failure.message ? `no link: ${failure.message}` : 'no link';
  return [502, 503, 504].includes(failure.status) ? `the portal answered HTTP ${failure.status}` : undefined;
}

/** Atomically, so the supervisor never reads half a file. */
export function writeAlive(logsDir: string, linked: boolean, now = new Date(), portalUnreachable?: PortalUnreachable): void {
  const file = path.join(logsDir, DAEMON_ALIVE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: now.toISOString(), linked, ...(!linked && portalUnreachable ? { portalUnreachable } : {}) }));
  fs.renameSync(tmp, file);
}

/**
 * w9796: writeAlive off the event loop. On BEAST's F: (a ReFS Dev Drive) the sync write held the daemon 26.4 s, 5.9 s and
 * 5.9 s (daemon.log stall profiles, 2026-12-18). One write at a time, to a temp file of its own, renamed over the heartbeat;
 * a beat asked for while one is written is skipped (the next one, 30 s on, is newer). Never rejects: a failed write leaves
 * no temp file, and the supervisor then sees no working daemon, as when the sync write threw. Resolves true when written.
 */
let aliveWriting: Promise<boolean> | undefined;
let aliveSeq = 0;
export function writeAliveAsync(logsDir: string, linked: boolean, now = new Date(), portalUnreachable?: PortalUnreachable): Promise<boolean> {
  if (aliveWriting) return aliveWriting.then(() => false);
  const file = path.join(logsDir, DAEMON_ALIVE);
  const tmp = `${file}.${process.pid}.${++aliveSeq}.tmp`;
  const text = JSON.stringify({ pid: process.pid, at: now.toISOString(), linked, ...(!linked && portalUnreachable ? { portalUnreachable } : {}) });
  aliveWriting = (async () => {
    try {
      await fs.promises.writeFile(tmp, text);
      await fs.promises.rename(tmp, file);
      return true;
    } catch {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
  })().finally(() => (aliveWriting = undefined));
  return aliveWriting;
}

/** w9796: resolves once the heartbeat write in flight (if any) is done; tests await it before they read or remove the folder. */
export function aliveWritten(): Promise<void> {
  return (aliveWriting ?? Promise.resolve(true)).then(() => undefined);
}

/** What the supervisor wrote (Windows), or why this machine is not eligible (macOS, Linux); undefined when there is nothing yet. */
export function readSelfReboot(logsDir: string, platform: NodeJS.Platform = process.platform): SelfRebootInfo | undefined {
  if (platform !== 'win32') {
    const why = NOT_ELIGIBLE[platform];
    return why ? { eligible: false, why, mode: 'warn' } : undefined;
  }
  try {
    // Windows PowerShell 5.1's Set-Content -Encoding utf8 starts the file with a byte order mark.
    return sanitizeSelfReboot(JSON.parse(fs.readFileSync(path.join(logsDir, SELF_REBOOT_STATE), 'utf8').replace(/^﻿/, '')));
  } catch {
    return undefined;
  }
}

/** readSelfReboot off the event loop (w9796): the same answer, the supervisor's file read with fs.promises. */
export async function readSelfRebootAsync(logsDir: string, platform: NodeJS.Platform = process.platform): Promise<SelfRebootInfo | undefined> {
  if (platform !== 'win32') return readSelfReboot(logsDir, platform);
  try {
    return sanitizeSelfReboot(JSON.parse((await fs.promises.readFile(path.join(logsDir, SELF_REBOOT_STATE), 'utf8')).replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
}
