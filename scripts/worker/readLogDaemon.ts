/**
 * The read log's root helper on macOS (w7024, stage 2 of w6599; docs/worker-fence.md "The read log"). Endpoint Security, which
 * the read log follows processes and opens with, serves root alone, so the installer's one administrator step (`sudo`, the
 * person's own password on the terminal) does this, the same on every Mac:
 *
 * - `/Library/Application Support/FFFactoryReadLog`, root:wheel 0755, every folder above it checked root's alone first and
 *   anything in it that is not root's, a link or a hard link refused (a folder only root can write: lothsahn's w7008 rule).
 * - the helper (machine/macReadLog.c) built there, never reused: its source goes into the locked folder's own `tmp` (0700),
 *   its SHA-256 checked against the one this code carries, compiled by the Command Line Tools' clang (a root-owned folder,
 *   checked file by file; /Applications is the admin group's to write, so Xcode's is never used), its selftest run, and moved
 *   to `bin/ffreadlog-<hash>`. Every program by its full path, the environment emptied (`env -i`), nothing from the account's
 *   home, PATH, temp folder or shell settings.
 * - the plist, written in that `tmp`, checked by plutil, and moved into /Library/LaunchDaemons as root's 0644; launchctl
 *   bootstraps com.finalfactory.readlog, which runs `ffreadlog --serve <socket> <this account's uid> <the daemon's LaunchAgent
 *   label>` as root; it serves the process launchd runs as that job and nothing else (review w7103 F1).
 *
 * The step's script goes to sudo on its stdin, so the source never lands on a command line (sudo logs those). Workers can
 * change none of it, and the daemon only reads what the helper serves (machine/readLog.ts). The way back with nobody there:
 * daemon.json `readLog` `off` (the daemon then never connects, and the helper runs no Endpoint Security client without one).
 * `--remove` (the uninstall) boots it out and deletes the plist and the folder.
 *
 * Several daemons of one account (w7367): each daemon's service names its own instance (machine/readLogNames.ts readLogInstance):
 * its own LaunchDaemon label, plist and socket, serving that daemon alone. The folder and `bin` are shared, so a build is
 * kept while another instance's plist names it, and `--remove` deletes the folder only with the last plist.
 *
 * eslogger needs Full Disk Access, which only a person grants (System Settings, or a profile from a device manager): the
 * helper starts eslogger with its responsibility disclaimed, so the grant is to /usr/bin/eslogger itself (Apple's, its path
 * and signature stable across updates of ours), as eslogger(1) says a launch daemon's eslogger needs.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAC_READ_LOG_DIR, MAIN_DAEMON_SERVICE, readLogInstance } from '../../machine/readLogNames.ts';

export const MAC_READ_LOG_SOURCE = path.join(import.meta.dirname, '..', '..', 'machine', 'macReadLog.c');

/** The helper's source as built (ending in a newline, as the heredoc writes it) and its hashes. */
export function macReadLogSource(file = MAC_READ_LOG_SOURCE): { text: string; sha: string; hash12: string } {
  let text = fs.readFileSync(file, 'utf8');
  if (!text.endsWith('\n')) text += '\n';
  const sha = createHash('sha256').update(text).digest('hex');
  return { text, sha, hash12: sha.slice(0, 12) };
}

/**
 * The helper this code would install: there when the plist of `label`'s instance (w7367; the main daemon's when no label is
 * given) and its build of this source both are.
 */
export function macReadLogThere(label?: string): boolean {
  try {
    const plist = readLogInstance(label ?? MAIN_DAEMON_SERVICE).macPlist;
    // and serving this install's daemon job (its plist names the label: a daemon under another label would be refused)
    if (label !== undefined && !fs.readFileSync(plist, 'utf8').includes(`<string>${label}</string></array>`)) return false;
    return fs.existsSync(plist) && fs.existsSync(path.join(MAC_READ_LOG_DIR, 'bin', `ffreadlog-${macReadLogSource().hash12}`));
  } catch {
    return false;
  }
}

const END = 'FFREADLOG_SOURCE_END';

/** The root step's script, run by `/bin/sh -s -- <action>` as root with an empty environment. */
export function macReadLogScript(uid: number, label: string, src = macReadLogSource()): string {
  if (!Number.isInteger(uid) || uid <= 0) throw new Error(`the daemon's uid must be an account's, not ${uid}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(label)) throw new Error(`"${label}" is not a LaunchAgent label`);
  const inst = readLogInstance(label);
  if (src.text.split('\n').includes(END)) throw new Error(`the helper's source holds the heredoc's end line ${END}`);
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  // one function, read whole before any of it runs: a program it starts can take no line of the script from sh's stdin
  return `main() {
set -eu
umask 022
D=${q(MAC_READ_LOG_DIR)}
LABEL=${q(inst.macLabel)}
PLIST=${q(inst.macPlist)}
SOCK=${q(inst.macSocket)}
UID_D=${uid}
LABEL_D=${label}
HASH=${src.hash12}
SHA=${src.sha}
CLT=/Library/Developer/CommandLineTools
fail() { echo "read log helper: $*" >&2; exit 1; }
[ "$(/usr/bin/id -u)" = 0 ] || fail "this step runs as root (sudo)"
# a folder root's alone: root's, no link, writable by nobody else
safe() {
  [ -d "$1" ] && [ ! -L "$1" ] || fail "$1 is no folder, or a link"
  o=$(/usr/bin/stat -f '%u' "$1"); m=$(/usr/bin/stat -f '%Lp' "$1")
  [ "$o" = 0 ] || fail "$1 is not root's"
  [ $(( 0$m & 022 )) = 0 ] || fail "$1 is writable by others than root"
}
for f in / /Library '/Library/Application Support' /Library/LaunchDaemons; do safe "$f"; done
ACTION=\${1:-install}
if [ "$ACTION" = remove ]; then
  /bin/launchctl bootout "system/$LABEL" 2>/dev/null || true
  /bin/rm -f "$PLIST"
  [ ! -L "$D" ] || fail "$D is a link"
  [ ! -d "$D/run" ] || [ -L "$D/run" ] || /bin/rm -f "$SOCK"
  # the folder is shared by every daemon's instance (w7367): the last plist's removal takes it
  left=
  for f in /Library/LaunchDaemons/com.finalfactory.readlog*.plist; do [ ! -e "$f" ] && [ ! -L "$f" ] || left=$f; done
  if [ -n "$left" ]; then echo "read log helper: removed $LABEL; $D stays for $left"; exit 0; fi
  [ ! -e "$D" ] || /bin/rm -rf "$D"
  echo "read log helper: removed $LABEL and $D"
  exit 0
fi
[ ! -L "$D" ] || fail "$D is a link"
if [ -d "$D" ]; then /usr/sbin/chown root:wheel "$D"; /bin/chmod 0755 "$D"; else /bin/mkdir -m 0755 "$D"; /usr/sbin/chown root:wheel "$D"; fi
# nothing in it may be another account's, a link, a hard link to a file elsewhere, or writable by others (the socket is 0666)
bad=$(/usr/bin/find "$D" -mindepth 1 \\( ! -user root -o -type l -o \\( -type f -links +1 \\) -o \\( ! -type s \\( -perm -0002 -o -perm -0020 \\) \\) \\) -print -quit)
[ -z "$bad" ] || fail "$bad is not root's alone"
/bin/rm -rf "$D/tmp"
/bin/mkdir -m 0700 "$D/tmp"
for s in bin run; do [ -d "$D/$s" ] || /bin/mkdir -m 0755 "$D/$s"; done
SRC="$D/tmp/macReadLog.c"
(umask 077; /bin/cat > "$SRC" <<'${END}'
${src.text}${END}
)
got=$(/usr/bin/shasum -a 256 "$SRC" | /usr/bin/cut -d' ' -f1)
[ "$got" = "$SHA" ] || fail "the helper's source came out as $got, not $SHA"
# the compiler: the Command Line Tools' alone, every file in them root's and writable by nobody else
safe /Library/Developer
[ -x "$CLT/usr/bin/clang" ] && [ -d "$CLT/SDKs/MacOSX.sdk" ] || fail "no Command Line Tools: install them (xcode-select --install) and run this again"
safe "$CLT"
[ -z "$(/usr/bin/find "$CLT" \\( ! -user root -o -perm -0002 -o -perm -0020 \\) ! -type l -print -quit)" ] || fail "$CLT holds files not root's alone"
OUT="$D/tmp/ffreadlog"
/usr/bin/env -i PATH=/usr/bin:/bin TMPDIR="$D/tmp/" "$CLT/usr/bin/clang" -isysroot "$CLT/SDKs/MacOSX.sdk" -O2 -Wall -o "$OUT" "$SRC" -lbsm || fail "the build failed"
/usr/bin/env -i "$OUT" --selftest >/dev/null || fail "the helper's selftest failed"
/usr/sbin/chown root:wheel "$OUT"
/bin/chmod 0755 "$OUT"
EXE="$D/bin/ffreadlog-$HASH"
/bin/mv -f "$OUT" "$EXE"
P="$D/tmp/$LABEL.plist"
/bin/cat > "$P" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$EXE</string><string>--serve</string><string>$SOCK</string><string>$UID_D</string><string>$LABEL_D</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>WorkingDirectory</key><string>/</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$D/helper.log</string>
</dict>
</plist>
PLIST_END
/usr/bin/plutil -lint "$P" >/dev/null || fail "the plist is not well formed"
/usr/sbin/chown root:wheel "$P"
/bin/chmod 0644 "$P"
/bin/mv -f "$P" "/Library/LaunchDaemons/.$LABEL.plist.new"
/bin/mv -f "/Library/LaunchDaemons/.$LABEL.plist.new" "$PLIST"
/bin/launchctl bootout "system/$LABEL" 2>/dev/null || true
/bin/launchctl enable "system/$LABEL"
n=0
until /bin/launchctl bootstrap system "$PLIST" 2>/dev/null; do
  n=$((n + 1)); [ $n -lt 10 ] || fail "launchctl bootstrap system $PLIST failed"
  /bin/sleep 1
done
# the builds of earlier installs go, but not one another daemon's plist still names (w7367)
for f in "$D"/bin/ffreadlog-*; do
  [ "$f" != "$EXE" ] || continue
  ! /usr/bin/grep -qsF "<string>$f</string>" /Library/LaunchDaemons/com.finalfactory.readlog*.plist || continue
  /bin/rm -f "$f"
done
/bin/rm -rf "$D/tmp"
echo "read log helper: $LABEL runs $EXE for uid $UID_D, the daemon job $LABEL_D"
}
main "$@" </dev/null
`;
}

/** The person's own command for the step (said when it cannot run here: no terminal for sudo's password). */
export function macReadLogCommand(node: string, worker: string, root: string, remove = false): string {
  return `"${node}" "${worker}" read-log-helper${remove ? ' --remove' : ''} --root "${root}"`;
}

/** Whether sudo can ask for a password here: a terminal this process can open. */
export function haveTty(): boolean {
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r+'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs the step: sudo asks the person's password on the terminal, and the script comes on its stdin. Returns why it failed, or
 * undefined. `run` is for tests.
 */
export function runMacReadLogStep(action: 'install' | 'remove', label: string, uid = process.getuid?.() ?? -1, run = spawnSync): string | undefined {
  const script = macReadLogScript(uid, label);
  const r = run('/usr/bin/sudo', ['-p', `The read log's root helper (${action === 'remove' ? 'removing it' : 'warn only, it blocks nothing'}): password for %u: `, '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', '/bin/sh', '-s', '--', action], { input: script, stdio: ['pipe', 'inherit', 'inherit'], timeout: 15 * 60_000 });
  if (r.error) return r.error.message;
  if (r.status !== 0) return `sudo ended with ${r.status ?? r.signal}`;
  return undefined;
}

/** What the person does after the helper is in, once a Mac: the grant only they can make. */
export const MAC_FDA_NOTE = 'give /usr/bin/eslogger Full Disk Access: System Settings > Privacy & Security > Full Disk Access, the + button, then Cmd-Shift-G and /usr/bin/eslogger (until then the daemon logs "eslogger ended ... needs Full Disk Access" each hour, and nothing else changes)';
