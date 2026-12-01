/**
 * The read log's names (w6599), in a module of no imports so the elevated step's admin-owned copy of the code (w7036,
 * scripts/worker/elevatedRun.ts's ELEVATED_CODE) can take scripts/worker/readLogTask.ts with it alone. machine/readLog.ts
 * re-exports them.
 */

/** The ETW session's name: one a machine (one daemon a machine). */
export const READ_LOG_SESSION = 'ffw-readlog';

/** The line protocol the elevated helper speaks after its hello, as winReadLog.cs's PROTOCOL; a helper of another one is not used. */
export const READ_LOG_PROTOCOL = 1;
/** The elevated helper's task (scripts/worker/readLogTask.ts registers it). */
export const READ_LOG_TASK = 'FFFactoryReadLog';

/** Linux (w7025): the root systemd unit that runs machine/linuxReadLog.py (scripts/worker/readLogUnit.sh installs it). */
export const LINUX_READ_LOG_UNIT = 'ffw-readlog.service';
/** Its socket, in the unit's RuntimeDirectory (root's, 0755); the socket itself is 0600 and the daemon uid's. */
export const LINUX_READ_LOG_SOCKET = '/run/ffw-readlog/readlog.sock';
/** The root-owned folder the helper runs from, a fresh `ffreadlog-<sha256>.py` each install. */
export const LINUX_READ_LOG_HELPER_DIR = '/usr/local/libexec/ffw-readlog';
/** macOS (w7024): the root LaunchDaemon that serves the read log, its folder (root's alone), its socket and its plist. */
export const MAC_READ_LOG_LABEL = 'com.finalfactory.readlog';
export const MAC_READ_LOG_DIR = '/Library/Application Support/FFFactoryReadLog';
export const MAC_READ_LOG_SOCKET = `${MAC_READ_LOG_DIR}/run/ffw-readlog.sock`;
export const MAC_READ_LOG_PLIST = `/Library/LaunchDaemons/${MAC_READ_LOG_LABEL}.plist`;

/**
 * Several daemons of one account (w7367): one account can run several daemons on one machine (m5: com.fffactory.daemon,
 * .light-tree and .lens-scout, measured 2026-12-01), and each helper serves one daemon alone (its peer check), so each daemon
 * gets its own helper instance, named from its service (the LaunchAgent label, or the systemd unit's stem). The main daemon's
 * instance is the names above, so an install made before w7367 needs no migration; the helper's folders stay shared.
 */
export const MAIN_DAEMON_SERVICE = 'com.fffactory.daemon';
/** What follows the main service's name in another daemon's: lower-case letters, digits and hyphens, at most 32 (the Mac socket path stays under sun_path's 104 bytes, review w7380). Also in readLogUnit.sh and linuxReadLog.py. */
export const READ_LOG_INSTANCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ReadLogInstance {
  /** '' for the main daemon, else the part of its service after `com.fffactory.daemon.`. */
  suffix: string;
  macLabel: string;
  macPlist: string;
  macSocket: string;
  linuxUnit: string;
  /** The unit's RuntimeDirectory= (a name under /run). */
  linuxRuntimeDir: string;
  linuxSocket: string;
}

/**
 * The helper instance that serves `service`: its LaunchAgent label, or its systemd unit (a trailing `.service` is dropped).
 * `com.fffactory.daemon` is the main one; `com.fffactory.daemon.<x>` is another, whose <x> must be READ_LOG_INSTANCE_RE.
 * Anything else throws: the names go into plists, unit files and root's shell.
 */
export function readLogInstance(service: string): ReadLogInstance {
  const stem = service.endsWith('.service') ? service.slice(0, -'.service'.length) : service;
  if (stem === MAIN_DAEMON_SERVICE) {
    return { suffix: '', macLabel: MAC_READ_LOG_LABEL, macPlist: MAC_READ_LOG_PLIST, macSocket: MAC_READ_LOG_SOCKET, linuxUnit: LINUX_READ_LOG_UNIT, linuxRuntimeDir: 'ffw-readlog', linuxSocket: LINUX_READ_LOG_SOCKET };
  }
  const suffix = stem.startsWith(`${MAIN_DAEMON_SERVICE}.`) ? stem.slice(MAIN_DAEMON_SERVICE.length + 1) : '';
  if (!READ_LOG_INSTANCE_RE.test(suffix)) throw new Error(`"${service}" has no read log instance: it is ${MAIN_DAEMON_SERVICE} or ${MAIN_DAEMON_SERVICE}.<name> of lower-case letters, digits and hyphens (at most 40)`);
  const linuxRuntimeDir = `ffw-readlog-${suffix}`;
  return {
    suffix,
    macLabel: `${MAC_READ_LOG_LABEL}.${suffix}`,
    macPlist: `/Library/LaunchDaemons/${MAC_READ_LOG_LABEL}.${suffix}.plist`,
    macSocket: `${MAC_READ_LOG_DIR}/run/ffw-readlog-${suffix}.sock`,
    linuxUnit: `${linuxRuntimeDir}.service`,
    linuxRuntimeDir,
    linuxSocket: `/run/${linuxRuntimeDir}/readlog.sock`,
  };
}
