/**
 * w11505: macOS's own /usr/bin/mktemp ignores TMPDIR when it gets no template, or only `-t <prefix>`: it asks confstr for the
 * user's /var/folders temp folder (measured on m5, 2026-12-25: `TMPDIR=<root>/tmp/ffa-<id> mktemp -d` answered
 * `/var/folders/.../T/tmp.tUCBFf73Us`). So every worker's bare `mktemp` left its files outside its own folder. This
 * `mktemp`, first on the agents' PATH, gives the real one a template in $TMPDIR for exactly those calls and hands every other
 * call over as it is. macOS only: GNU's mktemp (Linux, Git Bash) follows TMPDIR.
 */
import fs from 'node:fs';
import path from 'node:path';

const MARK = '# FF Factory: mktemp (w11505)';
export const REAL_MKTEMP = '/usr/bin/mktemp';

export const mktempShimText = (real = REAL_MKTEMP) => `#!/bin/sh
${MARK}: macOS's own ignores TMPDIR without a template. Written by the machine daemon (machine/mktempShim.ts).
real=${real}
# daemon.json ownTemp off (or no worker): macOS's own, as before.
case "$FF_OWN_TEMP" in warn|on) ;; *) exec "$real" "$@" ;; esac
[ -n "$TMPDIR" ] && [ -d "$TMPDIR" ] || exec "$real" "$@"
# A long option (--tmpdir, --version) goes to the real one as it is.
for a in "$@"; do case "$a" in --) break ;; --*) exec "$real" "$@" ;; esac; done
flags= prefix= dir= given=
OPTIND=1
while getopts :dqut:p: o; do
  case "$o" in
    d|q|u) flags="$flags -$o" ;;
    t) prefix=$OPTARG given=1 ;;
    p) dir=$OPTARG ;;
    *) exec "$real" "$@" ;;
  esac
done
# A template of its own and no -t: the caller said where.
[ $# -ge $OPTIND ] && [ -z "$given" ] && exec "$real" "$@"
shift $((OPTIND - 1))
base=\${dir:-$TMPDIR}
exec "$real" $flags "\${base%/}/\${prefix:-tmp}.XXXXXXXXXX" "$@"
`;

/** Writes `<bin>/mktemp` on macOS while the PATH's first mktemp is the system's (a GNU one follows TMPDIR itself); else takes ours away. */
export function installMktempShim(bin: string, pathVar = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): 'written' | 'removed' | 'none' {
  if (platform !== 'darwin') return 'none';
  const shim = path.join(bin, 'mktemp');
  const mine = fs.existsSync(shim) && fs.readFileSync(shim, 'utf8').includes(MARK);
  if (fs.existsSync(shim) && !mine) return 'none';
  const dirs = pathVar.split(':').filter((d) => d && path.resolve(d) !== path.resolve(bin));
  const first = dirs.map((d) => path.posix.join(d, 'mktemp')).find((p) => p !== shim && exists(p) && !isOurs(p));
  if (first !== REAL_MKTEMP) {
    if (mine) fs.rmSync(shim, { force: true });
    return mine ? 'removed' : 'none';
  }
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(`${shim}.tmp`, mktempShimText());
  fs.chmodSync(`${shim}.tmp`, 0o755);
  fs.renameSync(`${shim}.tmp`, shim);
  return 'written';
}

function isOurs(p: string): boolean {
  try {
    return p !== REAL_MKTEMP && fs.readFileSync(p, 'utf8').includes(MARK);
  } catch {
    return false;
  }
}
