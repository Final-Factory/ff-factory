#!/usr/bin/env bash
# Join this Mac or Linux PC to FF Factory in one step (w1592, docs/worker-install.md "Adding a machine with a join
# code"). Run it as yourself (not sudo) on a computer connected to Tailscale, with the join code an owner got from
# add_machine join_code:
#   bash -c "$(curl -fsSL https://<the portal>/join/unix.sh)"
# The portal serves this file with its own address written in. It runs the installers' tools step (scripts/worker/tools.sh,
# w6919, docs/worker-install.md "The tools": the pinned node into the root, git 2.48+, git-lfs and Claude Code checked, the
# missing ones offered with Homebrew on a Mac and Claude Code's own installer, on your yes), redeems the code
# (the credential goes straight into a private file, never onto the screen), runs the worker installer (install.sh,
# the same steps as any install, w6913: the portal's key where Remote Login or sshd already runs) with it and deletes the
# file. It turns on no Remote Login (sshd) and adds no tailnet tag (w1596): the portal updates, restarts and
# unloads this computer over its daemon's own link. Run again on an installed computer, it updates the install instead and
# needs no code; one that joined with ssh keeps it as it is. It finds every install this computer's installers make (w6919):
# a LaunchAgent or systemd user unit named com.fffactory.daemon or com.fffactory.daemon.<instance>. With more than one it
# asks which (--yes, or no terminal: the com.fffactory.daemon one, else it stops and asks for --root).
#
# Options: --root <dir>, --max-sandboxes N, --max-agents-per-sandbox N, --max-unity N, --dry-run (change nothing, the
# code stays unused), --yes (ask nothing but the code), --reinstall (an installed computer: make its install again in place,
# install.sh --reinstall, w6919). Tests only (scripts/worker/join.test.ts): --tailscale <fake>,
# --installer <fake install.sh>, --skip-machine-setup.
set -euo pipefail

PORTAL_URL='__FF_PORTAL_URL__'
INSTALL_URL='https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.sh'
TOOLS_URL='https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/tools.sh'
# The portal writes its own full commit here (w5516): the installer is fetched at it and checks exactly it out (--ref),
# so this computer installs the code the portal runs, never whatever main's head is then. Unset (run from a clone): main.
PORTAL_COMMIT='__FF_PORTAL_COMMIT__'
REF_ARGS=()
if [[ $PORTAL_COMMIT =~ ^[0-9a-f]{40}$ ]]; then
  INSTALL_URL="https://raw.githubusercontent.com/Final-Factory/ff-factory/$PORTAL_COMMIT/scripts/worker/install.sh"
  TOOLS_URL="https://raw.githubusercontent.com/Final-Factory/ff-factory/$PORTAL_COMMIT/scripts/worker/tools.sh"
  REF_ARGS=(--ref "$PORTAL_COMMIT")
fi
# The portal writes its project here (w57, w58): its name, whether it is a Unity game, and its repo, which the installer
# clones (unset, it clones Final Factory's: Lens Scout's PCs did). Unset (run from a clone): Final Factory's, with Unity.
PROJECT_NAME='__FF_PROJECT_NAME__'
PROJECT_UNITY='__FF_PROJECT_UNITY__'
PROJECT_REPO='__FF_PROJECT_REPO__'
PROJECT_ARGS=()
[[ $PROJECT_REPO == https://* ]] && PROJECT_ARGS+=(--repo-url "$PROJECT_REPO")
[ "$PROJECT_UNITY" = false ] && PROJECT_ARGS+=(--no-unity)
ROOT='' MAX_SANDBOXES='' MAX_AGENTS='' MAX_UNITY='' DRY_RUN=0 YES=0 TAILSCALE='' INSTALLER='' SKIP_SETUP=0 REINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --portal-url) PORTAL_URL=$2; shift 2 ;;
    --root) ROOT=$2; shift 2 ;;
    --max-sandboxes) MAX_SANDBOXES=$2; shift 2 ;;
    --max-agents-per-sandbox) MAX_AGENTS=$2; shift 2 ;;
    --max-unity) MAX_UNITY=$2; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) YES=1; shift ;;
    --reinstall) REINSTALL=1; shift ;;
    --tailscale) TAILSCALE=$2; shift 2 ;;
    --installer) INSTALLER=$2; shift 2 ;;
    --skip-machine-setup) SKIP_SETUP=1; shift ;;
    *) echo "unknown option: $1"; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
tty_read() { # prompt, default -> the answer on stdout
  if [ "$YES" = 1 ] || ! { true </dev/tty; } 2>/dev/null; then printf '%s' "$2"; return; fi
  local a
  read -r -p "$1${2:+ [$2]} " a </dev/tty || true
  printf '%s' "${a:-$2}"
}
yes_no() { # question, default y|n
  local a
  a=$(tty_read "$1 [$([ "$2" = y ] && echo Y/n || echo y/N)]" "$2")
  case "$a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

[ "$(id -u)" = 0 ] && { say 'Run this as yourself, not with sudo.'; exit 2; }
case "$(uname -s)" in Darwin) OS=macos ;; Linux) OS=linux ;; *) say 'This is for a Mac or a Linux PC; on Windows run join.ps1.'; exit 2 ;; esac
for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$PATH:$d" ;; esac
done
export PATH

say 'FF Factory: join this computer (one step). Nothing secret is shown on screen.'
case "$PORTAL_URL" in __FF_*|'') PORTAL_URL=$(tty_read 'Portal URL (https://<portal>.<tailnet>.ts.net)' '') ;; esac
PORTAL=${PORTAL_URL%/}

# Only the folder this run makes: the credential file and the portal's answers.
WORK=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/ff-join.XXXXXXXX")
trap 'rm -rf "$WORK"' EXIT

step 'Tailscale and the portal'
if [ -z "$TAILSCALE" ]; then
  TAILSCALE=$(command -v tailscale || true)
  [ -z "$TAILSCALE" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
if [ -z "$TAILSCALE" ] || ! "$TAILSCALE" status >/dev/null 2>&1; then
  say 'Tailscale is not connected on this computer. Install it (https://tailscale.com/download), sign in, then run this again.'
  exit 2
fi
if ! curl -fsS --max-time 15 "$PORTAL/api/health" >/dev/null 2>&1; then
  say "The portal at $PORTAL does not answer."
  exit 2
fi
say "The portal at $PORTAL answers."

# --- the tools: the installers' own step (scripts/worker/tools.sh, w6919), fetched at the commit the installer is
# (beside a test's --installer). install.sh runs it too, on every install, update and reinstall.
tools_step() { # root -> FF_NODE set; 1 when node or git is missing
  local t="$WORK/tools.sh" rc=0
  if [ -n "$INSTALLER" ]; then cp "$(dirname "$INSTALLER")/tools.sh" "$t" 2>/dev/null || true
  else curl -fsSL --max-time 60 -o "$t" "$TOOLS_URL" 2>/dev/null || true; fi
  [ -s "$t" ] || { say "Could not fetch the tools step ($TOOLS_URL): check the network, then run this again."; return 1; }
  # shellcheck source-path=SCRIPTDIR source=tools.sh
  . "$t"
  # A root that holds other files gets no pinned node here (the installer refuses that root anyway).
  local noplace=0 e
  if [ -d "$1" ] && [ ! -f "$1/root.json" ]; then
    for e in "$1"/* "$1"/.[!.]*; do if [ -e "$e" ] && [ "${e##*/}" != daemon ]; then noplace=1; fi; done
  fi
  FF_TOOLS_DRY=$DRY_RUN FF_TOOLS_YES=$YES FF_TOOLS_NO_PLACE=$noplace ff_tools "$1" || rc=$?
  [ "$rc" != 1 ] || [ "$DRY_RUN" = 1 ]
}

# --- an install that is already here: update it, no code
# One that stopped before its daemon was set up (no daemon/daemon.json, w58) is no install to update: a new join installs over it.
root_installed() { [ -n "$1" ] && [ -f "$1/daemon/daemon.json" ] && { [ -f "$1/root.json" ] || [ -f "$1/moved.json" ]; }; }
# Every install the installers make (w6919): the LaunchAgent (Mac) or systemd user unit (Linux) com.fffactory.daemon, an
# instance's com.fffactory.daemon.<name> (install --instance), each naming its root's daemon/app (or daemon/code/app).
FOUND=() FOUND_LABELS=() DEFAULT_ROOT=''
if [ -z "$ROOT" ]; then
  for f in "$HOME"/Library/LaunchAgents/com.fffactory.daemon*.plist "$HOME"/.config/systemd/user/com.fffactory.daemon*.service; do
    [ -f "$f" ] || continue
    r=$(grep -oE '/[^<"[:space:]]*/daemon/(code/)?app' "$f" | head -n 1 || true)
    r=${r%/app}; r=${r%/code}; r=${r%/daemon}
    root_installed "$r" || continue
    label=${f##*/}; label=${label%.plist}; label=${label%.service}
    dup=0
    for x in ${FOUND[@]+"${FOUND[@]}"}; do if [ "$x" = "$r" ]; then dup=1; fi; done
    if [ "$dup" = 0 ]; then FOUND+=("$r"); FOUND_LABELS+=("$label"); fi
    if [ "$label" = com.fffactory.daemon ]; then DEFAULT_ROOT=$r; fi
  done
  if [ "${#FOUND[@]}" = 1 ]; then ROOT=${FOUND[0]}
  elif [ "${#FOUND[@]}" -gt 1 ]; then
    say "This computer has ${#FOUND[@]} installs:"
    for i in "${!FOUND[@]}"; do say "  $((i + 1)). ${FOUND[$i]} (${FOUND_LABELS[$i]})"; done
    if [ "$YES" = 1 ] || ! { true </dev/tty; } 2>/dev/null; then
      [ -n "$DEFAULT_ROOT" ] || { say 'None is the main one (com.fffactory.daemon): run this again with --root <the one to update>.'; exit 2; }
      ROOT=$DEFAULT_ROOT
      say "Updating the main one, $ROOT (another: run this again with --root)."
    else
      pick=$(tty_read 'Which one (its number)?' 1)
      case "$pick" in ''|*[!0-9]*) say 'Not a number from the list: nothing was changed.'; exit 2 ;; esac
      [ "$pick" -ge 1 ] && [ "$pick" -le "${#FOUND[@]}" ] || { say 'Not a number from the list: nothing was changed.'; exit 2; }
      ROOT=${FOUND[$((pick - 1))]}
    fi
  fi
fi
if root_installed "$ROOT"; then
  if [ "$REINSTALL" = 1 ]; then step "Already installed at $ROOT: making it again in place (--reinstall, no join code needed)"
  else step "Already installed at $ROOT: updating it (no join code needed)"; fi
  if [ "$DRY_RUN" = 1 ]; then say "Dry run: it would $([ "$REINSTALL" = 1 ] && echo 'reinstall' || echo 'update') the install at $ROOT (install.sh $([ "$REINSTALL" = 1 ] && echo --reinstall || echo --update)), the tools step first."; exit 0; fi
  # The tools step is install.sh's own here (its --update and --reinstall run it first).
  args=("$([ "$REINSTALL" = 1 ] && echo --reinstall || echo --update)" --root "$ROOT" ${REF_ARGS[@]+"${REF_ARGS[@]}"})
  [ -n "$MAX_SANDBOXES" ] && args+=(--max-sandboxes "$MAX_SANDBOXES")
  [ -n "$MAX_AGENTS" ] && args+=(--max-agents-per-sandbox "$MAX_AGENTS")
  [ -n "$MAX_UNITY" ] && args+=(--max-unity "$MAX_UNITY")
  if [ -n "$INSTALLER" ]; then bash "$INSTALLER" "${args[@]}"; else bash -c "$(curl -fsSL "$INSTALL_URL")" -- "${args[@]}"; fi
  exit $?
fi
[ "$REINSTALL" = 0 ] || { say "--reinstall: no install found here$([ -n "$ROOT" ] && echo " at $ROOT") to make again."; exit 2; }

# --- a new machine: the root, then the tools into it (the rest reads the portal's JSON with node)
ROOT_GUESS=${ROOT:-$HOME/ffw}
ROOT=${ROOT:-$(tty_read 'Root folder (an empty or new folder with 200+ GB free)' "$ROOT_GUESS")}
say "Root: $ROOT."
step 'Tools'
if [ "$SKIP_SETUP" = 0 ]; then tools_step "$ROOT" || exit 2; NODE=${FF_NODE:-}; else NODE=$(command -v node || true); fi
[ -n "$NODE" ] || { [ "$DRY_RUN" = 1 ] && NODE=$(command -v node || true); }
[ -n "$NODE" ] || { say 'node is needed to go on.'; exit 2; }

if [ "$OS" = macos ]; then RAM=$(( $(sysctl -n hw.memsize) / 1073741824 )); else RAM=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1048576 )); fi
CPUS=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)
probe=$ROOT; while [ ! -d "$probe" ]; do probe=$(dirname "$probe"); done
FREE=$(( $(df -Pk "$probe" | awk 'NR==2 {print $4}') / 1048576 ))

if [ -n "${FF_JOIN_CODE:-}" ]; then CODE=$FF_JOIN_CODE; else CODE=$(tty_read 'Join code (from the owner who added this computer):' ''); fi
CODE=$(printf '%s' "$CODE" | tr -cd 'A-Za-z0-9-')
body() { # check(true|false) -> the request body
  printf '{"code":"%s","check":%s,"facts":{"os":"%s","ramGB":%s,"cpus":%s,"freeGB":%s}}' "$CODE" "$1" "$OS" "$RAM" "$CPUS" "$FREE"
}
post_join() { # check, out file -> HTTP status
  curl -sS --max-time 60 -o "$2" -w '%{http_code}' -H 'content-type: application/json' --data "$(body "$1")" "$PORTAL/machine/join"
}
json() { "$NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],j);process.stdout.write(v==null?"":String(v))' "$1" "$2"; }

status=$(post_join true "$WORK/check.json" 2>/dev/null || true)
[ "$status" = 200 ] || { say "The portal refused the code: $(json "$WORK/check.json" error 2>/dev/null || echo "HTTP $status")"; exit 2; }
ID=$(json "$WORK/check.json" machineId)
LS=${MAX_SANDBOXES:-$(json "$WORK/check.json" limits.maxSandboxes)}
LA=${MAX_AGENTS:-$(json "$WORK/check.json" limits.maxAgentsPerSandbox)}
LU=${MAX_UNITY:-$(json "$WORK/check.json" limits.maxUnity)}
say "The code is good: this computer joins as '$ID' (code valid until $(json "$WORK/check.json" expiresAt))."
if [ "$PROJECT_UNITY" = false ]; then
  say "Limits: $LS sandboxes, $LA agents per sandbox ($(json "$WORK/check.json" defaultsWhy)). $PROJECT_NAME uses no Unity editor."
else
  say "Limits: $LS sandboxes, $LA agents per sandbox, $LU Unity editors at once ($(json "$WORK/check.json" defaultsWhy))."
fi
if [ "$DRY_RUN" = 1 ]; then say 'Dry run: nothing was changed, and the code is still unused. Run it again without --dry-run to join.'; exit 0; fi
yes_no 'Go on: enroll and install this computer?' y || { say 'Stopped; nothing was changed and the code is still unused.'; exit 1; }

step 'Enrolling'
status=$(post_join false "$WORK/join.json" 2>/dev/null || true)
CODE=''
[ "$status" = 200 ] || { say "The portal refused the join: $(json "$WORK/join.json" error 2>/dev/null || echo "HTTP $status")"; exit 2; }
CRED="$WORK/machine-credential"
GHTOK="$WORK/github-token"
# The credential goes from the answer into its own 0600 file, and the answer loses it, without passing the screen. The same
# for the person's vault GitHub token for the game repo's clone, when the portal sent one (w2004, w11633).
"$NODE" -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));fs.writeFileSync(process.argv[2],j.credential+"\n",{mode:0o600});delete j.credential;if(j.githubToken)fs.writeFileSync(process.argv[3],j.githubToken,{mode:0o600});delete j.githubToken;fs.writeFileSync(process.argv[1],JSON.stringify(j))' "$WORK/join.json" "$CRED" "$GHTOK"
say "The portal made the record for '$ID' and issued its credential (...$(json "$WORK/join.json" last4)), written to a private file for the installer."

step 'Installing (install.sh)'
args=(--root "$ROOT" --portal-url "$PORTAL" --max-sandboxes "$LS" --max-agents-per-sandbox "$LA" --max-unity "$LU" --credential-file "$CRED" ${REF_ARGS[@]+"${REF_ARGS[@]}"} ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"})
rc=0
# In the installer's environment only: never an argument, never written outside the 0700 work folder.
if [ -s "$GHTOK" ]; then
  FF_INSTALL_GH_TOKEN=$(cat "$GHTOK"); export FF_INSTALL_GH_TOKEN
  say "The portal also sent a GitHub token for the repository's clone (used by the installer only, not shown)."
fi
rm -f "$GHTOK"
if [ -n "$INSTALLER" ]; then bash "$INSTALLER" "${args[@]}" || rc=$?; else bash -c "$(curl -fsSL "$INSTALL_URL")" -- "${args[@]}" || rc=$?; fi
unset FF_INSTALL_GH_TOKEN
rm -f "$CRED"
say "The credential file is deleted$([ -e "$CRED" ] && echo " (NOT: remove $CRED by hand)")."

step 'Summary'
say "- Machine: $ID, root $ROOT."
if [ "$rc" = 0 ]; then say '- Installer: finished; its report is above. list_machines shows the machine.'; else say "- Installer: stopped (exit $rc); its report is above. Fix that and run this again."; fi
say "- Updates: the portal updates, restarts and unloads this computer over its daemon's own link; no Remote Login (ssh) or tailnet tag is needed."
say '- No credential was shown or kept outside the install (its own secrets folder).'
exit "$rc"
