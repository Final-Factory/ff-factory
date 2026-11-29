# shellcheck shell=bash
# The worker tools step of the Mac and Linux installers (w6919, docs/worker-install.md "The tools"), sourced by both
# install.sh (every install, update and reinstall) and join.sh (a new join, before it reads the portal's answers): one
# function, so a join and an update place and check the same pinned set.
#
#   ff_tools ROOT    -> sets FF_NODE (the node to run the installer with: ROOT's pinned one, else the computer's own)
#
# - node: nodejs.org's own build of the pinned version (the same version the Windows install pins, server/agentNodePin.ts
#   AGENT_NODE), put at <root>/daemon/node-<version> (the folder name Windows uses, DAEMON_NODE_FOLDER, which the read fence
#   gives back to workers' reads). The tarball's SHA-256 is checked against the pin below, the unpacked node is run once
#   (its version, and TypeScript) and only then renamed into place. A copy there that says the pinned version and holds the
#   pinned tarball's stamp is kept. When it cannot be placed (no network, a refused download) the step says so, the run goes
#   on with the best node 22.6+ this computer has, and the next install or update tries again: a machine is never left
#   without a node for its daemon (lothsahn's lockout rule).
# - git 2.48+: the computer's own (git fetched this installer, and neither macOS nor Linux has a portable git build to pin).
# - git-lfs and Claude Code: checked; with a terminal, offered (Homebrew on a Mac, Claude Code's own installer).
#
# Return: 0 all there; 1 node or git missing (nothing can go on); 3 only git-lfs or Claude Code missing (the worker
# installer's own check decides). Environment: FF_TOOLS_DRY=1 changes nothing; FF_TOOLS_YES=1 answers yes to every offer;
# FF_TOOLS_NO_PLACE=1 uses the root's pinned node when it is right but places none (install.sh --tools, or a fresh install
# into a folder of other files, which worker.ts refuses). Tests: FF_TOOLS_NODE_BASE is a local folder holding the tarball
# instead of https://nodejs.org/dist/<version>, and FF_TOOLS_NODE_ASSET="<tarball> <sha256>" replaces the pin.

FF_NODE_VERSION=v24.22.1
# nodejs.org/dist/v24.22.1/SHASUMS256.txt, fetched 2026-11-28 (w6919); its win-x64.zip line is AGENT_NODE.sha256, as pinned.
ff_node_asset() { # [os arch] -> "<tarball> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)}
  if [ -n "${FF_TOOLS_NODE_ASSET:-}" ]; then echo "$FF_TOOLS_NODE_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "node-$FF_NODE_VERSION-darwin-arm64.tar.gz 89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7" ;;
    Darwin/x86_64) echo "node-$FF_NODE_VERSION-darwin-x64.tar.gz d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035" ;;
    Linux/x86_64) echo "node-$FF_NODE_VERSION-linux-x64.tar.gz eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c" ;;
    Linux/aarch64 | Linux/arm64) echo "node-$FF_NODE_VERSION-linux-arm64.tar.gz 33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3" ;;
  esac
}
ff_node_dir() { printf '%s/daemon/node-%s' "${1%/}" "$FF_NODE_VERSION"; }

ff_sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
ff_say() { printf '%s\n' "$*"; }
ff_ask_yes() { # question -> yes (default yes; no terminal and no FF_TOOLS_YES: no)
  [ "${FF_TOOLS_YES:-0}" = 1 ] && return 0
  { true </dev/tty; } 2>/dev/null || return 1
  local a
  read -r -p "$1 [Y/n] " a </dev/tty || return 1
  case "${a:-y}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# A node that runs the daemon: 22.6+ and runs TypeScript (Ubuntu's nodejs package is built without it).
ff_node_runs_ts() { # node -> 0 if it runs TypeScript
  local d rc
  d=$(mktemp -d "${TMPDIR:-/tmp}/ff-tscheck.XXXXXX") || return 1
  printf 'const a: number = 1;\n' >"$d/t.ts"
  "$1" --experimental-strip-types --disable-warning=ExperimentalWarning "$d/t.ts" >/dev/null 2>&1
  rc=$?
  rm -rf "$d"
  return $rc
}
ff_node_num() { "$1" -p 'process.versions.node' 2>/dev/null | awk -F. '{printf "%d%03d", $1, $2}'; }
ff_best_system_node() { # -> the newest node 22.6+ that runs TypeScript on this computer, or nothing
  local n num best='' bestn=0
  for n in $(command -v -a node 2>/dev/null) /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.local/node/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    [ -x "$n" ] || continue
    num=$(ff_node_num "$n") || continue
    [ -n "$num" ] && [ "$num" -ge 22006 ] || continue
    ff_node_runs_ts "$n" || continue
    if [ "$num" -gt "$bestn" ]; then best=$n; bestn=$num; fi
  done
  printf '%s' "$best"
}

# The pinned node in ROOT: kept when it is there and right, else placed. Prints what it did; 0 with the node at
# <dir>/bin/node, 1 when it is not there (the caller goes on with the computer's own node).
ff_place_node() { # root
  local root=${1%/} asset tarball sha dir daemon stamp now stage pkg kept got
  asset=$(ff_node_asset)
  [ -n "$asset" ] || { ff_say "Pinned node: none for $(uname -s) $(uname -m); the computer's own node is used."; return 1; }
  tarball=${asset% *} sha=${asset#* }
  dir=$(ff_node_dir "$root") daemon="$root/daemon" stamp="$dir/.ff-pinned"
  if [ -x "$dir/bin/node" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$sha" ] && [ "$("$dir/bin/node" -p 'process.version' 2>/dev/null)" = "$FF_NODE_VERSION" ]; then
    ff_say "Pinned node: $FF_NODE_VERSION at $dir (kept)."
    return 0
  fi
  if [ "${FF_TOOLS_DRY:-0}" = 1 ]; then ff_say "Pinned node: would put $FF_NODE_VERSION at $dir."; return 1; fi
  if [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then ff_say "Pinned node: none at $dir yet (this run places none); the computer's own node is used."; return 1; fi
  now=$(date +%s)
  stage="$daemon/node-$FF_NODE_VERSION-$now.part"
  pkg="$daemon/node-package"
  mkdir -p "$stage" "$pkg" || { ff_say "WARNING: Pinned node: could not make $stage; the computer's own node is used, and the next update tries again."; return 1; }
  # The tarball is kept beside the daemon (as Windows keeps its python package): a later repair needs no download.
  kept="$pkg/$tarball"
  if [ ! -f "$kept" ] || [ "$(ff_sha256 "$kept")" != "$sha" ]; then
    rm -f "$kept"
    local src="${FF_TOOLS_NODE_BASE:-https://nodejs.org/dist/$FF_NODE_VERSION}/$tarball"
    if [ -n "${FF_TOOLS_NODE_BASE:-}" ] && [ -f "$src" ]; then cp "$src" "$kept.part"; else curl -fsSL --max-time 600 -o "$kept.part" "$src"; fi ||
      { rm -rf "$stage" "$kept.part"; ff_say "WARNING: Pinned node: could not download $src; the computer's own node is used, and the next update tries again."; return 1; }
    got=$(ff_sha256 "$kept.part")
    [ "$got" = "$sha" ] || { rm -rf "$stage" "$kept.part"; ff_say "WARNING: Pinned node: $tarball has SHA-256 $got, not the pinned $sha; not used (the computer's own node is), and the next update tries again."; return 1; }
    mv "$kept.part" "$kept"
  fi
  local f
  for f in "$pkg"/node-v*.tar.gz; do if [ -e "$f" ] && [ "$f" != "$kept" ]; then rm -f "$f"; fi; done
  tar -xzf "$kept" -C "$stage" ||
    { rm -rf "$stage"; ff_say "WARNING: Pinned node: could not unpack $kept; the computer's own node is used, and the next update tries again."; return 1; }
  local unpacked="$stage/${tarball%.tar.gz}"
  got=$("$unpacked/bin/node" -p 'process.version' 2>/dev/null || true)
  if [ "$got" != "$FF_NODE_VERSION" ] || ! ff_node_runs_ts "$unpacked/bin/node"; then
    rm -rf "$stage"
    ff_say "WARNING: Pinned node: the unpacked node says ${got:-nothing} or runs no TypeScript, not $FF_NODE_VERSION; the computer's own node is used, and the next update tries again."
    return 1
  fi
  printf '%s\n' "$sha" >"$unpacked/.ff-pinned"
  # The old copy goes aside first and comes back if the new one cannot be put in its place: never no node there.
  local aside=''
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    aside="$dir.old-$now"
    mv "$dir" "$aside" || { rm -rf "$stage"; ff_say "WARNING: Pinned node: $dir is not the pinned $FF_NODE_VERSION and could not be put aside; it stays as it is."; return 1; }
  fi
  if ! mv "$unpacked" "$dir"; then
    if [ -n "$aside" ]; then mv "$aside" "$dir"; fi
    rm -rf "$stage"
    ff_say "WARNING: Pinned node: could not put $FF_NODE_VERSION at $dir; the computer's own node is used, and the next update tries again."
    return 1
  fi
  rm -rf "$stage"
  if [ -n "$aside" ]; then rm -rf "$aside"; fi
  ff_say "Pinned node: $FF_NODE_VERSION put at $dir."
  return 0
}

ff_git_ok() {
  local v
  v=$(git --version 2>/dev/null | awk '{print $3}' | awk -F. '{printf "%d%03d", $1, $2}')
  [ "${v:-0}" -ge 2048 ]
}

ff_brew_offer() { # what, brew formula -> 0 if it is installed now
  [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null 2>&1 && ff_ask_yes "Install $1 with Homebrew now?" || return 1
  HOMEBREW_NO_AUTO_UPDATE=1 brew install "$2" && hash -r
}

ff_tools() { # root
  local root=${1%/} rc=0 linux=0
  [ "$(uname -s)" = Linux ] && linux=1
  FF_NODE=''
  # node: the root's pinned copy, else the computer's own.
  if ff_place_node "$root"; then
    FF_NODE="$(ff_node_dir "$root")/bin/node"
  else
    FF_NODE=$(ff_best_system_node)
    if [ -n "$FF_NODE" ]; then ff_say "node: $FF_NODE ($("$FF_NODE" -p 'process.versions.node')) for now."
    elif [ "${FF_TOOLS_DRY:-0}" = 1 ]; then ff_say 'node: none here yet (the pinned one would be placed).'
    else
      ff_say "node: none that runs the daemon (22.6 or newer, with TypeScript), and the pinned one could not be placed. $([ "$linux" = 1 ] && echo 'Unpack the Linux build from https://nodejs.org into ~/.local/node' || echo 'brew install node'), or let this computer reach nodejs.org, then run this again."
      rc=1
    fi
  fi
  # git 2.48+: the computer's own.
  if ! ff_git_ok; then
    if [ "${FF_TOOLS_DRY:-0}" != 1 ] && ff_brew_offer 'git 2.48 or newer' git && ff_git_ok; then ff_say "git: $(git --version) now."
    else
      ff_say "git 2.48 or newer is needed (found: $(git --version 2>/dev/null || echo none)). Install it with: $([ "$linux" = 1 ] && echo 'sudo apt install git (older Ubuntus: sudo add-apt-repository ppa:git-core/ppa first)' || echo 'brew install git'), then run this again."
      rc=1
    fi
  fi
  local missing=()
  if ! git lfs version >/dev/null 2>&1; then
    if [ "${FF_TOOLS_DRY:-0}" != 1 ] && ff_brew_offer git-lfs git-lfs && git lfs version >/dev/null 2>&1; then ff_say 'git-lfs: installed now.'
    else missing+=("git-lfs ($([ "$linux" = 1 ] && echo 'sudo apt install git-lfs' || echo 'brew install git-lfs'))"); fi
  fi
  if ! command -v claude >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/claude" ]; then
    if [ "${FF_TOOLS_DRY:-0}" != 1 ] && ff_ask_yes 'Install Claude Code now (https://claude.ai/install.sh)?' && curl -fsSL https://claude.ai/install.sh | bash; then hash -r; ff_say 'Claude Code: installed now.'
    else missing+=('Claude Code (curl -fsSL https://claude.ai/install.sh | bash)'); fi
  fi
  if [ "${#missing[@]}" -gt 0 ]; then
    ff_say "Missing: ${missing[*]}."
    if [ "$rc" = 0 ]; then rc=3; fi
  fi
  if [ "$rc" = 0 ]; then ff_say 'Tools: node, git, git-lfs and Claude Code are all here.'; fi
  return $rc
}
