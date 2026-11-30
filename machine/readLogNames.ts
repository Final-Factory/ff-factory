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
