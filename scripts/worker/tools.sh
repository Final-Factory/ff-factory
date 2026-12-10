# shellcheck shell=bash
# The worker tools step of the Mac and Linux installers (w6919, docs/worker-install.md "The tools"), sourced by both
# install.sh (every install, update and reinstall) and join.sh (a new join, before it reads the portal's answers): one
# function, so a join and an update place and check the same pinned set.
#
#   ff_tools ROOT    -> sets FF_NODE (the node to run the installer with: ROOT's pinned one, else the computer's own)
#                       and places ROOT's pinned Python (the daemon finds it itself, machine/evidenceGate.ts), git-lfs
#                       (put first on PATH), and uv, gh and rustup with its Rust toolchain (put nowhere on PATH; the daemon runs the uv, w7004 step 3b),
#                       agy (w8014), shellcheck and gitleaks (w8987; the daemon puts their folders on agents' PATH)
#   ff_place_pinned ROOT -> places every pinned tool and never fails (worker.ts runs it on every install and update, w6923)
#
# - node: nodejs.org's own build of the pinned version (the same version the Windows install pins, server/agentNodePin.ts
#   AGENT_NODE), put at <root>/daemon/node-<version> (the folder name Windows uses, DAEMON_NODE_FOLDER, which the read fence
#   gives back to workers' reads). The tarball's SHA-256 is checked against the pin below, the unpacked node is run once
#   (its version, and TypeScript) and only then renamed into place. A copy there that says the pinned version and holds the
#   pinned tarball's stamp is kept. When it cannot be placed (no network, a refused download) the step says so, the run goes
#   on with the best node 22.6+ this computer has, and the next install or update tries again: a machine is never left
#   without a node for its daemon (lothsahn's lockout rule).
# - Python (w6923): python-build-standalone's install_only build of the version Windows pins (server/daemonPythonPin.ts),
#   at <root>/daemon/python-<version> (DAEMON_PYTHON_FOLDER), placed and kept the same way. The daemon runs its own scripts
#   with it (machine/evidenceGate.ts trustedPython); without it, the computer's own python3, as before.
# - git 2.48+: the computer's own (git fetched this installer, and neither macOS nor Linux has a portable git build to pin).
# - git-lfs (w6924): git-lfs's static release build of the pinned version (server/gitLfsPin.ts), at <root>/daemon/git-lfs-<version>,
#   placed and kept the same way, and put first on PATH (this run's, and the daemon's by worker.ts); without it, the
#   computer's own, offered through Homebrew on a Mac.
# - uv (with uvx) and gh (w7004 step 2): astral-sh's and GitHub's own release builds of the pinned versions (server/uvGhPin.ts
#   PINNED_UV, PINNED_GH), at <root>/daemon/uv-<version> (uv, uvx) and <root>/daemon/gh-<version> (bin/gh), placed and kept the
#   same way. Not put on PATH. Since step 3b the daemon runs this uv (the Unity MCP's uvx, the cache warm-up and the prune;
#   machine/sharedCaches.ts pinnedUv) once both programs are there, decided once per daemon start, and falls back to the
#   computer's uv until then; the gh shim still uses the computer's gh. A failed placement only prints a WARNING and never
#   changes the return code.
# - shellcheck and gitleaks (w8987, `npm run prepush`'s two checks): koalaman's and gitleaks' own release builds of the pinned
#   versions (server/uvGhPin.ts PINNED_SHELLCHECK, PINNED_GITLEAKS), at <root>/daemon/shellcheck-<version>/bin/shellcheck and
#   <root>/daemon/gitleaks-<version>/bin/gitleaks, placed and kept the same way (a tar.gz each, so no xz is needed). The daemon
#   puts their bin folders on agents' PATH (machine/sharedCaches.ts pinnedShellcheck, pinnedGitleaks), never on its own; a failed
#   placement only prints a WARNING and never changes the return code.
# - rustup and Rust (w7004): rustup-init 1.29.3 from static.rust-lang.org (server/rustPin.ts PINNED_RUSTUP), put at
#   <root>/daemon/rust-<toolchain>/bin/rustup and never run in its installer mode; `rustup toolchain install` puts the one pinned
#   toolchain (PINNED_RUST: 1.94.0, profile minimal, clippy and rustfmt) in <root>/daemon/rust-<toolchain>/rustup, with a
#   RUSTUP_HOME and CARGO_HOME inside the stage that the stage then drops, and it is placed and kept as the others. On every machine
#   whether or not it has a rust slot; on no PATH, and nothing runs it but the baseline probe (machine/sharedCaches.ts pinnedRust,
#   rustc and cargo). A failed placement only prints a WARNING and never changes the return code.
# - Claude Code: checked; with a terminal, offered (Claude Code's own installer).
#
# Return: 0 all there; 1 node or git missing (nothing can go on); 3 only git-lfs or Claude Code missing (the worker
# installer's own check decides); uv, gh and rust never change it. Environment: FF_TOOLS_DRY=1 changes nothing; FF_TOOLS_YES=1 answers yes to every offer;
# FF_TOOLS_NO_PLACE=1 uses the root's pinned node when it is right but places none (install.sh --tools, or a fresh install
# into a folder of other files, which worker.ts refuses). Tests: FF_TOOLS_NODE_BASE is a local folder holding the tarball
# instead of https://nodejs.org/dist/<version>, and FF_TOOLS_NODE_ASSET="<tarball> <sha256>" replaces the pin;
# FF_TOOLS_PYTHON_BASE and FF_TOOLS_PYTHON_ASSET the same for Python, FF_TOOLS_LFS_BASE and FF_TOOLS_LFS_ASSET for git-lfs,
# FF_TOOLS_UV_BASE and FF_TOOLS_UV_ASSET for uv, FF_TOOLS_GH_BASE and FF_TOOLS_GH_ASSET for gh, FF_TOOLS_AGY_BASE and FF_TOOLS_AGY_ASSET for agy (w8014), FF_TOOLS_SHELLCHECK_BASE and FF_TOOLS_SHELLCHECK_ASSET, FF_TOOLS_GITLEAKS_BASE and FF_TOOLS_GITLEAKS_ASSET for shellcheck and gitleaks (w8987), FF_TOOLS_RUSTUP_BASE (a local
# folder holding <triple>/rustup-init) and FF_TOOLS_RUSTUP_ASSET="<triple> <sha256>" for rustup.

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
FF_PYTHON_VERSION=3.13.17
# How long an older agents' python stays after a re-pin (ff_pinned_prune GRACE): agents run it from their own PATH.
FF_AGENT_PYTHON_GRACE=${FF_AGENT_PYTHON_GRACE:-604800}
FF_PYTHON_BUILD=20261021
# python-build-standalone's install_only builds of CPython 3.13.17 (the version the Windows install pins, server/
# daemonPythonPin.ts DAEMON_PYTHON), release 20261021's SHA256SUMS, fetched 2026-11-28 (w6923); the darwin-arm64 tarball was
# downloaded and matched then. Override: FF_TOOLS_PYTHON_ASSET="<archive> <sha256>" (tests).
ff_python_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)} b="cpython-$FF_PYTHON_VERSION+$FF_PYTHON_BUILD"
  if [ -n "${FF_TOOLS_PYTHON_ASSET:-}" ]; then echo "$FF_TOOLS_PYTHON_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "$b-aarch64-apple-darwin-install_only.tar.gz 9c985cbf327425873469896ce748c7134b6deca8edb81e93c589ad2fc5aff445" ;;
    Darwin/x86_64) echo "$b-x86_64-apple-darwin-install_only.tar.gz b7d7c2dd63545cabe996191b6f20f0b652c7de123d9ca451dda7e5f1ebbcbbbc" ;;
    Linux/x86_64) echo "$b-x86_64-unknown-linux-gnu-install_only.tar.gz cbda6f7767884fc456860b11fd184391a9320cae00a86c0f49a1c7ac6e236f7a" ;;
    Linux/aarch64 | Linux/arm64) echo "$b-aarch64-unknown-linux-gnu-install_only.tar.gz 616ab0a31b2a3f28119582f4d1943e342f13bac2ec5a8dfe8572c3c0bcadb95a" ;;
  esac
}
ff_python_dir() { printf '%s/daemon/python-%s' "${1%/}" "$FF_PYTHON_VERSION"; }
FF_LFS_VERSION=3.8.1
# git-lfs's static release archives of v3.8.1 (server/gitLfsPin.ts GIT_LFS), the release's sha256sums.asc, fetched 2026-11-28
# (w6924); the darwin-arm64 zip and the linux-amd64 tarball were downloaded and matched then. Override:
# FF_TOOLS_LFS_ASSET="<archive> <sha256>" (tests).
ff_lfs_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)} v="v$FF_LFS_VERSION"
  if [ -n "${FF_TOOLS_LFS_ASSET:-}" ]; then echo "$FF_TOOLS_LFS_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "git-lfs-darwin-arm64-$v.zip 0ba10e897e0496412cd86eacaed4ed554c97ddc29bc5c709d28faa5eaaa2222c" ;;
    Darwin/x86_64) echo "git-lfs-darwin-amd64-$v.zip 4292b3518e717e53c20a6c2c0696e2069a21e97500ad14b80b06bd52de8f3b72" ;;
    Linux/x86_64) echo "git-lfs-linux-amd64-$v.tar.gz e72cf723a4a660438862282e8aecf3885fc8123e88bfcad534cf6b941a354b75" ;;
    Linux/aarch64 | Linux/arm64) echo "git-lfs-linux-arm64-$v.tar.gz 67895dd77b63329796bc5efdd47b57f218e1f7b98717ebaf936a8238dbcaec0f" ;;
  esac
}
ff_lfs_dir() { printf '%s/daemon/git-lfs-%s' "${1%/}" "$FF_LFS_VERSION"; }
FF_UV_VERSION=0.13.10
# uv 0.13.10's release archives (github.com/astral-sh/uv/releases/download/0.13.10; server/uvGhPin.ts PINNED_UV), each digest
# checked against the publisher's checksum file and the archive downloaded and matched 2026-11-29 (w7004). Each unpacks to
# uv-<target>/ holding uv and uvx. Override: FF_TOOLS_UV_ASSET="<archive> <sha256>" (tests).
ff_uv_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)}
  if [ -n "${FF_TOOLS_UV_ASSET:-}" ]; then echo "$FF_TOOLS_UV_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "uv-aarch64-apple-darwin.tar.gz e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d" ;;
    Darwin/x86_64) echo "uv-x86_64-apple-darwin.tar.gz 153e03197588204c04fc4c81cc4bafbfa4280222a385e4ee36a87aeec0ae63b4" ;;
    Linux/x86_64) echo "uv-x86_64-unknown-linux-gnu.tar.gz bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c" ;;
    Linux/aarch64 | Linux/arm64) echo "uv-aarch64-unknown-linux-gnu.tar.gz 14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2" ;;
  esac
}
ff_uv_dir() { printf '%s/daemon/uv-%s' "${1%/}" "$FF_UV_VERSION"; }
FF_GH_VERSION=2.106.0
# gh 2.106.0's release archives (github.com/cli/cli/releases/download/v2.106.0; server/uvGhPin.ts PINNED_GH), checked and
# downloaded the same way 2026-11-29 (w7004). Each unpacks to gh_<version>_<os>_<arch>/ holding bin/gh. Override:
# FF_TOOLS_GH_ASSET="<archive> <sha256>" (tests).
ff_gh_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)} v=$FF_GH_VERSION
  if [ -n "${FF_TOOLS_GH_ASSET:-}" ]; then echo "$FF_TOOLS_GH_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "gh_${v}_macOS_arm64.zip 22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6" ;;
    Darwin/x86_64) echo "gh_${v}_macOS_amd64.zip f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3" ;;
    Linux/x86_64) echo "gh_${v}_linux_amd64.tar.gz a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033" ;;
    Linux/aarch64 | Linux/arm64) echo "gh_${v}_linux_arm64.tar.gz 5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67" ;;
  esac
}
ff_gh_dir() { printf '%s/daemon/gh-%s' "${1%/}" "$FF_GH_VERSION"; }
FF_AGY_VERSION=1.5.23
# Google's Antigravity CLI 1.5.23 (w8014; github.com/google-antigravity/antigravity-cli/releases/download/1.5.23;
# server/uvGhPin.ts PINNED_AGY), each digest GitHub's own for the asset, read and checked against downloads 2026-12-03. Each
# holds one program, antigravity, at its top; it is placed as bin/agy (the name Google's own install.sh gives it). Override:
# FF_TOOLS_AGY_ASSET="<archive> <sha256>" (tests).
ff_agy_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)}
  if [ -n "${FF_TOOLS_AGY_ASSET:-}" ]; then echo "$FF_TOOLS_AGY_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "agy_cli_mac_arm64.tar.gz 98bd322ad95bb05f874082d401d6948ccc1cf653333b4c3e9e0235f4f51da407" ;;
    Darwin/x86_64) echo "agy_cli_mac_x64.tar.gz c71caa59a73d76a3fe06062dfed8ed3772366f76716d70f3933aadc109a7650f" ;;
    Linux/x86_64) echo "agy_cli_linux_x64.tar.gz c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c" ;;
    Linux/aarch64 | Linux/arm64) echo "agy_cli_linux_arm64.tar.gz ddfafac9ff4370d5d47b62ce941c54489c2baa3d9dfce941807abe98102e9bd9" ;;
  esac
}
ff_agy_dir() { printf '%s/daemon/agy-%s' "${1%/}" "$FF_AGY_VERSION"; }
FF_SHELLCHECK_VERSION=0.11.0
# ShellCheck 0.11.0 matches CI's apt shellcheck on ubuntu-26.04 (vm-scripts.yml; w8987) and should move with it.
# Its release archives (github.com/koalaman/shellcheck/releases/download/v0.11.0; server/uvGhPin.ts
# PINNED_SHELLCHECK), each digest GitHub's own for the asset (the project publishes no checksum file), read and checked against
# downloads 2026-12-10 (w8987). The tar.gz, not the tar.xz, so the unpack needs no xz. Each unpacks to shellcheck-v<version>/
# holding shellcheck; it is placed as bin/shellcheck. Override: FF_TOOLS_SHELLCHECK_ASSET="<archive> <sha256>" (tests).
ff_shellcheck_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)}
  if [ -n "${FF_TOOLS_SHELLCHECK_ASSET:-}" ]; then echo "$FF_TOOLS_SHELLCHECK_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "shellcheck-v$FF_SHELLCHECK_VERSION.darwin.aarch64.tar.gz 339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f" ;;
    Darwin/x86_64) echo "shellcheck-v$FF_SHELLCHECK_VERSION.darwin.x86_64.tar.gz c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51" ;;
    Linux/x86_64) echo "shellcheck-v$FF_SHELLCHECK_VERSION.linux.x86_64.tar.gz b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6" ;;
    Linux/aarch64 | Linux/arm64) echo "shellcheck-v$FF_SHELLCHECK_VERSION.linux.aarch64.tar.gz 68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc" ;;
  esac
}
ff_shellcheck_dir() { printf '%s/daemon/shellcheck-%s' "${1%/}" "$FF_SHELLCHECK_VERSION"; }
FF_GITLEAKS_VERSION=8.30.1
# gitleaks 8.30.1's release archives (github.com/gitleaks/gitleaks/releases/download/v8.30.1; server/uvGhPin.ts PINNED_GITLEAKS),
# each digest checked against the release's gitleaks_8.30.1_checksums.txt and the archive downloaded and matched 2026-12-10
# (w8987). Each holds gitleaks at its top (with LICENSE and README.md); it is placed as bin/gitleaks. Override:
# FF_TOOLS_GITLEAKS_ASSET="<archive> <sha256>" (tests).
ff_gitleaks_asset() { # [os arch] -> "<archive> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)} v=$FF_GITLEAKS_VERSION
  if [ -n "${FF_TOOLS_GITLEAKS_ASSET:-}" ]; then echo "$FF_TOOLS_GITLEAKS_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "gitleaks_${v}_darwin_arm64.tar.gz b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5" ;;
    Darwin/x86_64) echo "gitleaks_${v}_darwin_x64.tar.gz dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709" ;;
    Linux/x86_64) echo "gitleaks_${v}_linux_x64.tar.gz 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" ;;
    Linux/aarch64 | Linux/arm64) echo "gitleaks_${v}_linux_arm64.tar.gz e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080" ;;
  esac
}
ff_gitleaks_dir() { printf '%s/daemon/gitleaks-%s' "${1%/}" "$FF_GITLEAKS_VERSION"; }
FF_RUSTUP_VERSION=1.29.3
FF_RUST_TOOLCHAIN=1.94.0
# rustup-init 1.29.3 (static.rust-lang.org/rustup/archive/1.29.3/<triple>/rustup-init; server/rustPin.ts PINNED_RUSTUP, the same
# digests, w7004). It is put at bin/rustup and never run as an installer (no profile edits, no PATH changes), and installs
# the one pinned toolchain into its own RUSTUP_HOME. Override: FF_TOOLS_RUSTUP_ASSET="<triple> <sha256>" (tests).
ff_rustup_asset() { # [os arch] -> "<triple> <sha256>", or nothing on a computer with no pinned build
  local os=${1:-$(uname -s)} arch=${2:-$(uname -m)}
  if [ -n "${FF_TOOLS_RUSTUP_ASSET:-}" ]; then echo "$FF_TOOLS_RUSTUP_ASSET"; return 0; fi
  case "$os/$arch" in
    Darwin/arm64) echo "aarch64-apple-darwin 63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f" ;;
    Darwin/x86_64) echo "x86_64-apple-darwin bc107f1fb0228de7fa32413c89c1b305cea9cd256e94b01150cd054128145429" ;;
    Linux/x86_64) echo "x86_64-unknown-linux-gnu b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55" ;;
    Linux/aarch64 | Linux/arm64) echo "aarch64-unknown-linux-gnu 9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282" ;;
  esac
}
ff_rust_dir() { printf '%s/daemon/rust-%s' "${1%/}" "$FF_RUST_TOOLCHAIN"; }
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

# One pinned tool in ROOT's daemon folder (node, Python): kept when it is there, stamped with the archive's SHA-256 and its
# check passes; else placed. The archive is downloaded (or taken from its kept copy in <daemon>/<pkg>), its SHA-256 checked,
# unpacked into a stage beside the folder, checked by running it, stamped, and only then renamed into place; an old copy is
# put aside first and put back if the rename fails, so the folder is never left without the copy it had. Prints what it
# did; 0 with the tool in <dir>, 1 when it is not there (the caller goes on with the computer's own).
#   ff_place_pinned_tool <label> <dir> <pkg dir> <archive> <sha256> <url> <folder in the archive> <check function> <version>
# The check function takes a folder, prints what the tool there says it is, and returns 0 when that is the pinned one.
# w6937 (review r402): what a killed placement leaves beside a tool folder: its stage folders (<dir>-<stamp>.part), an old
# copy set aside (<dir>.old-<stamp>), of this version or another, and a half-downloaded archive in the package folder. Only
# those more than an hour old go (a live placement's download stops after 600 s); an old copy of this version that was set
# aside with nothing put in its place comes back first.
ff_pinned_tidy() { # label dir pkg version
  local label=$1 dir=$2 pkg=$3 version=$4 parent base prefix now f n back=''
  parent=$(dirname "$dir") base=$(basename "$dir")
  prefix=${base%"$version"}
  [ -d "$parent" ] || return 0
  now=$(date +%s)
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    for f in "$parent/$base".old-*; do
      n=${f##*.old-}
      case "$n" in '' | *[!0-9]*) continue ;; esac
      [ $((now - n)) -gt 3600 ] && [ -d "$f" ] && back=$f
    done
    if [ -n "$back" ] && mv "$back" "$dir"; then ff_say "$label: put $back back at $dir (a placement had stopped halfway)."; fi
  fi
  for f in "$parent/$prefix"*.part "$parent/$prefix"*.old-*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    n=${f%.part}
    n=${n##*[.-]}
    n=${n#old-}
    case "$n" in '' | *[!0-9]*) continue ;; esac
    if [ $((now - n)) -gt 3600 ]; then rm -rf "$f" && ff_say "$label: removed $f (left by a placement that stopped)."; fi
  done
  if [ -d "$pkg" ]; then find "$pkg" -maxdepth 1 -type f -name '*.part' -mmin +60 -exec rm -f {} + 2>/dev/null || true; fi
}

# 0 when DIR may still be in use: a running process names it in its command line (the running daemon's own node, an
# agent's Python; ps runs alone, so its own grep is never counted), or it is on this run's own PATH (review r404 N1: git
# runs git-lfs and scripts run python3 by name from PATH, which ps does not show; a link update inherits the daemon's PATH,
# which its agents get too). When ps cannot be read, DIR counts as in use. A process started outside the daemon with the
# folder only on its PATH is not seen: its next lookup falls back to the computer's own tool.
ff_dir_in_use() { # dir
  local list
  case ":${PATH:-}:" in *":$1:"* | *":$1/"*) return 0 ;; esac
  list=$(ps -A -ww -o command= 2>/dev/null) || return 0
  [ -n "$list" ] || return 0
  case "$list" in *"$1/"*) return 0 ;; esac
  return 1
}

# w6937 (review r403): once the pinned copy is there and checked, the copies of other versions beside it go (a re-pin left
# them on disk). Only a folder the installer placed (.ff-pinned) goes, and not one ff_dir_in_use counts as in use: the
# running daemon's own node, and a folder on the daemon's PATH, stay until the next update after its reload.
# GRACE (seconds, optional): for a folder agents run from their own PATH, which ff_dir_in_use cannot see (the agents'
# python, w7110 review): the first update that finds another version marks it .ff-retired, and only one GRACE after that
# mark removes it, so an agent started before the re-pin keeps its python until it has long finished. A GRACE that is not
# a number counts as 7 days, never as none; the current folder's mark is cleared (a pin rolled back to a retired version
# must not carry an old mark to the next re-pin), and a mark in the future counts as now (w7119 review). Both are read as
# base 10 with at most 9 (grace) or 12 (mark) digits: a leading 0 then 8 or 9 is no octal error, which would end the
# installer's whole tools block past `|| true`, and no value overflows 64 bits (w7127 review).
ff_pinned_prune() { # label dir version [grace]
  local label=$1 dir=$2 version=$3 grace=${4:-0} parent base prefix f since now
  parent=$(dirname "$dir") base=$(basename "$dir")
  prefix=${base%"$version"}
  [ "$prefix" != "$base" ] || return 0
  case "$grace" in '' | *[!0-9]* | ??????????*) grace=604800 ;; esac
  grace=$((10#$grace))
  if [ "$grace" -gt 0 ] && [ -f "$dir/.ff-retired" ]; then rm -f "$dir/.ff-retired"; fi
  for f in "$parent/$prefix"*; do
    [ -d "$f" ] && [ ! -L "$f" ] || continue
    [ "$f" != "$dir" ] || continue
    case "${f##*/}" in *.part | *.old-*) continue ;; esac
    [ -f "$f/.ff-pinned" ] || continue
    if ff_dir_in_use "$f"; then
      ff_say "$label: $f (another version) is in use by a running process; the next update removes it."
      continue
    fi
    if [ "$grace" -gt 0 ]; then
      now=$(date +%s)
      since=$(cat "$f/.ff-retired" 2>/dev/null) || since=''
      case "$since" in '' | *[!0-9]* | ?????????????*)
        printf '%s\n' "$now" >"$f/.ff-retired" && ff_say "$label: $f (another version) is retired; an update $((grace / 86400)) days on removes it."
        continue ;;
      esac
      since=$((10#$since))
      if [ "$since" -gt "$now" ]; then printf '%s\n' "$now" >"$f/.ff-retired"; continue; fi
      if [ $((now - since)) -lt "$grace" ]; then continue; fi
    fi
    rm -rf "$f" && ff_say "$label: removed $f (another version)."
  done
}

ff_place_pinned_tool() { # label dir pkg archive sha url inner check version [arrange: a function given the unpacked folder, run before the check]
  local label=$1 dir=$2 pkg=$3 archive=$4 sha=$5 url=$6 inner=$7 check=$8 version=$9 arrange=${10:-}
  local stamp="$dir/.ff-pinned" now stage kept got f places=1
  if [ "${FF_TOOLS_DRY:-0}" = 1 ] || [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then places=0; fi
  if [ "$places" = 1 ]; then ff_pinned_tidy "$label" "$dir" "$pkg" "$version"; fi
  if [ -e "$dir" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$sha" ] && "$check" "$dir" >/dev/null 2>&1; then
    ff_say "$label: $version at $dir (kept)."
    if [ "$places" = 1 ]; then ff_pinned_prune "$label" "$dir" "$version"; fi
    return 0
  fi
  if [ "${FF_TOOLS_DRY:-0}" = 1 ]; then ff_say "$label: would put $version at $dir."; return 1; fi
  if [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then ff_say "$label: none at $dir yet (this run places none); the computer's own is used."; return 1; fi
  now=$(date +%s)
  stage="$dir-$now.part"
  mkdir -p "$stage" "$pkg" || { ff_say "WARNING: $label: could not make $stage; the computer's own is used, and the next update tries again."; return 1; }
  # The archive is kept beside the daemon (as Windows keeps its python package): a later repair needs no download.
  kept="$pkg/$archive"
  if [ ! -f "$kept" ] || [ "$(ff_sha256 "$kept")" != "$sha" ]; then
    rm -f "$kept"
    if [ -f "$url" ]; then cp "$url" "$kept.part"; else curl -fsSL --max-time 600 -o "$kept.part" "$url"; fi ||
      { rm -rf "$stage" "$kept.part"; ff_say "WARNING: $label: could not download $url; the computer's own is used, and the next update tries again."; return 1; }
    got=$(ff_sha256 "$kept.part")
    [ "$got" = "$sha" ] || { rm -rf "$stage" "$kept.part"; ff_say "WARNING: $label: $archive has SHA-256 $got, not the pinned $sha; not used (the computer's own is), and the next update tries again."; return 1; }
    mv "$kept.part" "$kept"
  fi
  for f in "$pkg"/*; do if [ -f "$f" ] && [ "$f" != "$kept" ]; then rm -f "$f"; fi; done
  case "$archive" in
    *.zip) unzip -q "$kept" -d "$stage" ;;
    *) tar -xzf "$kept" -C "$stage" ;;
  esac ||
    { rm -rf "$stage"; ff_say "WARNING: $label: could not unpack $kept; the computer's own is used, and the next update tries again."; return 1; }
  local unpacked="$stage/$inner"
  if [ -n "$arrange" ] && ! "$arrange" "$unpacked"; then
    rm -rf "$stage"
    ff_say "WARNING: $label: the unpacked $archive is not laid out as expected; the computer's own is used, and the next update tries again."
    return 1
  fi
  if ! got=$("$check" "$unpacked" 2>/dev/null); then
    rm -rf "$stage"
    ff_say "WARNING: $label: the unpacked copy says ${got:-nothing}, not $version; the computer's own is used, and the next update tries again."
    return 1
  fi
  printf '%s\n' "$sha" >"$unpacked/.ff-pinned"
  local aside=''
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    aside="$dir.old-$now"
    mv "$dir" "$aside" || { rm -rf "$stage"; ff_say "WARNING: $label: $dir is not the pinned $version and could not be put aside; it stays as it is."; return 1; }
  fi
  if ! mv "$unpacked" "$dir"; then
    if [ -n "$aside" ]; then mv "$aside" "$dir"; fi
    rm -rf "$stage"
    ff_say "WARNING: $label: could not put $version at $dir; the computer's own is used, and the next update tries again."
    return 1
  fi
  rm -rf "$stage"
  if [ -n "$aside" ]; then rm -rf "$aside"; fi
  ff_say "$label: $version put at $dir."
  ff_pinned_prune "$label" "$dir" "$version"
  return 0
}

ff_check_node() { # dir -> prints its version; 0 if it is the pinned one and runs TypeScript
  local v
  v=$("$1/bin/node" -p 'process.version' 2>/dev/null) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_NODE_VERSION" ] && ff_node_runs_ts "$1/bin/node"
}
# The pinned node in ROOT: 0 with it at <dir>/bin/node, 1 when it is not there.
ff_place_node() { # root
  local root=${1%/} asset tarball sha base
  asset=$(ff_node_asset)
  [ -n "$asset" ] || { ff_say "Pinned node: none for $(uname -s) $(uname -m); the computer's own node is used."; return 1; }
  tarball=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_NODE_BASE:-https://nodejs.org/dist/$FF_NODE_VERSION}
  ff_place_pinned_tool 'Pinned node' "$(ff_node_dir "$root")" "$root/daemon/node-package" "$tarball" "$sha" "$base/$tarball" "${tarball%.tar.gz}" ff_check_node "$FF_NODE_VERSION"
}

ff_check_python() { # dir -> prints its version; 0 if it is the pinned one with ssl and sqlite3
  local v
  v=$("$1/bin/python3" -I -c 'import ssl, sqlite3, sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_PYTHON_VERSION" ]
}
# The daemon's pinned Python in ROOT (w6923): 0 with it at <dir>/bin/python3, 1 when it is not there. The daemon runs
# bench_queue.py and pr_evidence.py with it (machine/evidenceGate.ts trustedPython).
ff_place_python() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_python_asset)
  [ -n "$asset" ] || { ff_say "Pinned Python: none for $(uname -s) $(uname -m); the computer's own python3 is used."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_PYTHON_BASE:-https://github.com/astral-sh/python-build-standalone/releases/download/$FF_PYTHON_BUILD}
  # The archive's '+' is %2B in a release URL; a local test folder keeps the file's own name.
  local name=$archive
  [ -n "${FF_TOOLS_PYTHON_BASE:-}" ] || name=${archive//+/%2B}
  ff_place_pinned_tool 'Pinned Python' "$(ff_python_dir "$root")" "$root/daemon/python-package" "$archive" "$sha" "$base/$name" python ff_check_python "$FF_PYTHON_VERSION"
}

ff_check_lfs() { # dir -> prints its version; 0 if it is the pinned one
  local v
  v=$("$1/git-lfs" version 2>/dev/null | sed -n 's|^git-lfs/\([0-9.]*\).*|\1|p') || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_LFS_VERSION" ]
}
# The pinned git-lfs in ROOT (w6924): 0 with it at <dir>/git-lfs, 1 when it is not there. worker.ts puts <dir> first on the
# daemon's PATH, so git (the computer's own) runs it for the daemon and its agents.
ff_place_lfs() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_lfs_asset)
  [ -n "$asset" ] || { ff_say "Pinned git-lfs: none for $(uname -s) $(uname -m); the computer's own git-lfs is used."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_LFS_BASE:-https://github.com/git-lfs/git-lfs/releases/download/v$FF_LFS_VERSION}
  ff_place_pinned_tool 'Pinned git-lfs' "$(ff_lfs_dir "$root")" "$root/daemon/git-lfs-package" "$archive" "$sha" "$base/$archive" "git-lfs-$FF_LFS_VERSION" ff_check_lfs "$FF_LFS_VERSION"
}

ff_check_uv() { # dir -> prints its version; 0 if it is the pinned one, with uvx beside it
  local v
  v=$("$1/uv" --version 2>/dev/null | sed -n 's|^uv \([0-9][0-9.]*\).*|\1|p') || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_UV_VERSION" ] && [ -x "$1/uvx" ]
}
# The pinned uv in ROOT (w7004 step 2): 0 with it at <dir>/uv and <dir>/uvx, 1 when it is not there. Not on PATH; the daemon runs it (step 3b).
ff_place_uv() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_uv_asset)
  [ -n "$asset" ] || { ff_say "Pinned uv: none for $(uname -s) $(uname -m); the computer's own uv is used."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_UV_BASE:-https://github.com/astral-sh/uv/releases/download/$FF_UV_VERSION}
  ff_place_pinned_tool 'Pinned uv' "$(ff_uv_dir "$root")" "$root/daemon/uv-package" "$archive" "$sha" "$base/$archive" "${archive%.tar.gz}" ff_check_uv "$FF_UV_VERSION"
}

ff_check_gh() { # dir -> prints its version; 0 if it is the pinned one
  local v
  v=$("$1/bin/gh" --version 2>/dev/null | sed -n 's|^gh version \([0-9][0-9.]*\).*|\1|p') || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_GH_VERSION" ]
}
# The pinned gh in ROOT (w7004 step 2): 0 with it at <dir>/bin/gh, 1 when it is not there. The daemon puts <dir>/bin on agents' PATH and runs it itself (step 4, machine/sharedCaches.ts pinnedGh).
ff_place_gh() { # root
  local root=${1%/} asset archive sha base inner
  asset=$(ff_gh_asset)
  [ -n "$asset" ] || { ff_say "Pinned gh: none for $(uname -s) $(uname -m); the computer's own gh is used."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_GH_BASE:-https://github.com/cli/cli/releases/download/v$FF_GH_VERSION}
  inner=${archive%.zip}
  inner=${inner%.tar.gz}
  ff_place_pinned_tool 'Pinned gh' "$(ff_gh_dir "$root")" "$root/daemon/gh-package" "$archive" "$sha" "$base/$archive" "$inner" ff_check_gh "$FF_GH_VERSION"
}

ff_agent_python_dir() { printf '%s/daemon/agent-python-%s' "${1%/}" "$FF_PYTHON_VERSION"; }
ff_check_agy() { # dir -> prints its version; 0 if it is the pinned one
  local v
  v=$("$1/bin/agy" --version 2>/dev/null | sed -n 's|^v\{0,1\}\([0-9][0-9.]*\).*|\1|p' | head -n 1) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_AGY_VERSION" ]
}
ff_arrange_agy() { # unpacked -> its antigravity moved to bin/agy
  [ -f "$1/antigravity" ] && mkdir -p "$1/bin" && mv "$1/antigravity" "$1/bin/agy" && chmod 755 "$1/bin/agy"
}
# Google's pinned Antigravity CLI in ROOT (w8014): 0 with it at <dir>/bin/agy, 1 when it is not there. The daemon puts <dir>/bin
# on agents' PATH (machine/sharedCaches.ts pinnedAgy); nothing runs it but the agent or person who types agy.
ff_place_agy() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_agy_asset)
  [ -n "$asset" ] || { ff_say "Pinned agy: none for $(uname -s) $(uname -m); none is placed."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_AGY_BASE:-https://github.com/google-antigravity/antigravity-cli/releases/download/$FF_AGY_VERSION}
  ff_place_pinned_tool 'Pinned agy' "$(ff_agy_dir "$root")" "$root/daemon/agy-package" "$archive" "$sha" "$base/$archive" '' ff_check_agy "$FF_AGY_VERSION" ff_arrange_agy
}
ff_check_shellcheck() { # dir -> prints its version; 0 if it is the pinned one
  local v
  v=$("$1/bin/shellcheck" --version 2>/dev/null | sed -n 's|^version: \([0-9][0-9.]*\).*|\1|p' | head -n 1) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_SHELLCHECK_VERSION" ]
}
ff_arrange_shellcheck() { # unpacked -> its shellcheck moved to bin/shellcheck
  [ -f "$1/shellcheck" ] && mkdir -p "$1/bin" && mv "$1/shellcheck" "$1/bin/shellcheck" && chmod 755 "$1/bin/shellcheck"
}
# The pinned ShellCheck in ROOT (w8987): 0 with it at <dir>/bin/shellcheck, 1 when it is not there. The daemon puts <dir>/bin on
# agents' PATH (machine/sharedCaches.ts pinnedShellcheck), where `npm run prepush` finds it.
ff_place_shellcheck() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_shellcheck_asset)
  [ -n "$asset" ] || { ff_say "Pinned shellcheck: none for $(uname -s) $(uname -m); none is placed."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_SHELLCHECK_BASE:-https://github.com/koalaman/shellcheck/releases/download/v$FF_SHELLCHECK_VERSION}
  ff_place_pinned_tool 'Pinned shellcheck' "$(ff_shellcheck_dir "$root")" "$root/daemon/shellcheck-package" "$archive" "$sha" "$base/$archive" "shellcheck-v$FF_SHELLCHECK_VERSION" ff_check_shellcheck "$FF_SHELLCHECK_VERSION" ff_arrange_shellcheck
}

ff_check_gitleaks() { # dir -> prints its version; 0 if it is the pinned one
  local v
  v=$("$1/bin/gitleaks" version 2>/dev/null | sed -n 's|^\([0-9][0-9.]*\)$|\1|p' | head -n 1) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_GITLEAKS_VERSION" ]
}
ff_arrange_gitleaks() { # unpacked -> its gitleaks moved to bin/gitleaks
  [ -f "$1/gitleaks" ] && mkdir -p "$1/bin" && mv "$1/gitleaks" "$1/bin/gitleaks" && chmod 755 "$1/bin/gitleaks"
}
# The pinned gitleaks in ROOT (w8987): 0 with it at <dir>/bin/gitleaks, 1 when it is not there. On agents' PATH, as shellcheck.
ff_place_gitleaks() { # root
  local root=${1%/} asset archive sha base
  asset=$(ff_gitleaks_asset)
  [ -n "$asset" ] || { ff_say "Pinned gitleaks: none for $(uname -s) $(uname -m); none is placed."; return 1; }
  archive=${asset% *} sha=${asset#* }
  base=${FF_TOOLS_GITLEAKS_BASE:-https://github.com/gitleaks/gitleaks/releases/download/v$FF_GITLEAKS_VERSION}
  ff_place_pinned_tool 'Pinned gitleaks' "$(ff_gitleaks_dir "$root")" "$root/daemon/gitleaks-package" "$archive" "$sha" "$base/$archive" '' ff_check_gitleaks "$FF_GITLEAKS_VERSION" ff_arrange_gitleaks
}

ff_check_agent_python() { # dir -> prints its version; 0 if it is the pinned one with ssl, sqlite3 and uv's EXTERNALLY-MANAGED
  local v
  v=$("$1/bin/python3" -I -c 'import ssl, sqlite3, sys, sysconfig, os; assert os.path.isfile(os.path.join(sysconfig.get_paths()["stdlib"], "EXTERNALLY-MANAGED")); print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null) || v=''
  printf '%s' "$v"
  [ "$v" = "$FF_PYTHON_VERSION" ]
}
# The agents' python in ROOT (w7004 step 6, server/agentPython.ts): the daemon's version, a copy of its own at
# <daemon>/agent-python-<version>, put there by the pinned uv (`uv python install`, which checks the download against the
# SHA-256 built into that uv), never by hand. Its stage keeps uv's cache, temp and config inside it, and every other UV_
# setting of the computer is dropped. 0 with it at <dir>/bin/python3, 1 when it is not there (agents keep the python on
# PATH). The daemon puts <dir>/bin on agents' PATH.
ff_place_agent_python() { # root
  local root=${1%/} label="Agents' python" dir uvdir now stage built aside='' got places=1
  local -a unset=()
  dir=$(ff_agent_python_dir "$root")
  uvdir=$(ff_uv_dir "$root")
  # A dry or no-place run moves and removes nothing (w7107 review), as ff_place_pinned_tool.
  if [ "${FF_TOOLS_DRY:-0}" = 1 ] || [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then places=0; fi
  if [ "$places" = 1 ]; then ff_pinned_tidy "$label" "$dir" "$root/daemon/agent-python-package" "$FF_PYTHON_VERSION"; fi
  if ff_check_agent_python "$dir" >/dev/null; then
    ff_say "$label: $FF_PYTHON_VERSION at $dir (kept)."
    if [ "$places" = 1 ]; then ff_pinned_prune "$label" "$dir" "$FF_PYTHON_VERSION" "$FF_AGENT_PYTHON_GRACE" || true; fi
    return 0
  fi
  if [ "${FF_TOOLS_DRY:-0}" = 1 ]; then ff_say "$label: would put $FF_PYTHON_VERSION at $dir."; return 1; fi
  if [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then ff_say "$label: none at $dir yet (this run places none); agents keep the python on PATH."; return 1; fi
  ff_check_uv "$uvdir" >/dev/null || { ff_say "WARNING: $label: not placed, since the pinned uv that installs it is not at $uvdir; agents keep the python on PATH."; return 1; }
  now=$(date +%s)
  stage="$dir-$now.part"
  mkdir -p "$stage/install" || { ff_say "WARNING: $label: could not make $stage; agents keep the python on PATH, and the next update tries again."; return 1; }
  while IFS='=' read -r k _; do case "$k" in UV_* | PYTHON*) unset+=(-u "$k") ;; esac; done < <(env)
  if ! env ${unset[@]+"${unset[@]}"} UV_PYTHON_INSTALL_DIR="$stage/install" UV_CACHE_DIR="$stage/cache" UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=manual TMPDIR="$stage" \
    "$uvdir/uv" python install "$FF_PYTHON_VERSION" --no-bin >"$stage/uv.log" 2>&1; then
    got=$(tail -c 300 "$stage/uv.log")
    rm -rf "$stage"
    ff_say "WARNING: $label: uv python install $FF_PYTHON_VERSION failed ($got); agents keep the python on PATH, and the next update tries again."
    return 1
  fi
  built=''
  for f in "$stage/install/cpython-$FF_PYTHON_VERSION-"*; do [ -d "$f" ] && [ ! -L "$f" ] && built=$f; done
  if [ -z "$built" ] || ! mv "$built" "$stage/python"; then
    rm -rf "$stage"
    ff_say "WARNING: $label: uv left no cpython-$FF_PYTHON_VERSION folder; agents keep the python on PATH, and the next update tries again."
    return 1
  fi
  got=$(ff_check_agent_python "$stage/python") || {
    rm -rf "$stage"
    ff_say "WARNING: $label: the placed copy says ${got:-nothing}, not $FF_PYTHON_VERSION with ssl, sqlite3 and EXTERNALLY-MANAGED; agents keep the python on PATH."
    return 1
  }
  # Marks it as the installer's, so a later re-pin's ff_pinned_prune removes it (w7107 review).
  printf '%s\n' "$FF_PYTHON_VERSION" >"$stage/python/.ff-pinned"
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    aside="$dir.old-$now"
    mv "$dir" "$aside" || { rm -rf "$stage"; ff_say "WARNING: $label: $dir is not the pinned $FF_PYTHON_VERSION and could not be put aside; it stays as it is."; return 1; }
  fi
  if ! mv "$stage/python" "$dir"; then
    if [ -n "$aside" ]; then mv "$aside" "$dir"; fi
    rm -rf "$stage"
    ff_say "WARNING: $label: could not put $FF_PYTHON_VERSION at $dir; agents keep the python on PATH, and the next update tries again."
    return 1
  fi
  rm -rf "$stage"
  if [ -n "$aside" ]; then rm -rf "$aside"; fi
  ff_say "$label: $FF_PYTHON_VERSION put at $dir."
  ff_pinned_prune "$label" "$dir" "$FF_PYTHON_VERSION" "$FF_AGENT_PYTHON_GRACE" || true
  return 0
}

ff_check_rust() { # dir -> prints its rustc's version line; 0 if rustup, rustc and cargo are there and the toolchain is the pinned one
  local triple bin r c
  triple=$(ff_rustup_asset | cut -d' ' -f1)
  [ -n "$triple" ] || return 1
  bin="$1/rustup/toolchains/$FF_RUST_TOOLCHAIN-$triple/bin"
  r=$("$bin/rustc" --version 2>/dev/null) || r=''
  c=$("$bin/cargo" --version 2>/dev/null) || c=''
  printf '%s' "$r"
  [ -x "$1/bin/rustup" ] || return 1
  case "$r" in "rustc $FF_RUST_TOOLCHAIN" | "rustc $FF_RUST_TOOLCHAIN "*) ;; *) return 1 ;; esac
  case "$c" in "cargo $FF_RUST_TOOLCHAIN" | "cargo $FF_RUST_TOOLCHAIN "*) ;; *) return 1 ;; esac
}
# The pinned rustup and Rust toolchain in ROOT (w7004): rustup-init, checked against the pin, is put at <dir>/bin/rustup and
# never run in its installer mode; `rustup toolchain install` (profile minimal, clippy and rustfmt) and `rustup default` run
# from it with a RUSTUP_HOME and CARGO_HOME inside the stage, which then drops its cargo, downloads and tmp folders. 0 with the
# toolchain at <dir>/rustup/toolchains/<toolchain>-<triple>/bin, 1 when it is not there. Warn-only: on no PATH, and nothing
# runs it but the baseline probe (machine/sharedCaches.ts pinnedRust). A failure only warns and leaves the copy there as it was.
ff_place_rust() { # root
  local root=${1%/} label='Pinned Rust' asset triple sha dir base url now stage aside='' got places=1
  asset=$(ff_rustup_asset)
  [ -n "$asset" ] || { ff_say "$label: none for $(uname -s) $(uname -m); the computer's own rustc and cargo are what the baseline reads."; return 1; }
  triple=${asset% *} sha=${asset#* }
  dir=$(ff_rust_dir "$root")
  if [ "${FF_TOOLS_DRY:-0}" = 1 ] || [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then places=0; fi
  if [ "$places" = 1 ]; then ff_pinned_tidy "$label" "$dir" "$root/daemon/rust-package" "$FF_RUST_TOOLCHAIN"; fi
  if [ -e "$dir" ] && [ "$(cat "$dir/.ff-pinned" 2>/dev/null)" = "$sha" ] && ff_check_rust "$dir" >/dev/null 2>&1; then
    ff_say "$label: rustup $FF_RUSTUP_VERSION with Rust $FF_RUST_TOOLCHAIN at $dir (kept)."
    if [ "$places" = 1 ]; then ff_pinned_prune "$label" "$dir" "$FF_RUST_TOOLCHAIN"; fi
    return 0
  fi
  if [ "${FF_TOOLS_DRY:-0}" = 1 ]; then ff_say "$label: would put rustup $FF_RUSTUP_VERSION with Rust $FF_RUST_TOOLCHAIN at $dir."; return 1; fi
  if [ "${FF_TOOLS_NO_PLACE:-0}" = 1 ]; then ff_say "$label: none at $dir yet (this run places none)."; return 1; fi
  base=${FF_TOOLS_RUSTUP_BASE:-https://static.rust-lang.org/rustup/archive/$FF_RUSTUP_VERSION}
  url="$base/$triple/rustup-init"
  now=$(date +%s)
  stage="$dir-$now.part"
  mkdir -p "$stage/bin" || { ff_say "WARNING: $label: could not make $stage; the next update tries again."; return 1; }
  if [ -f "$url" ]; then cp "$url" "$stage/bin/rustup"; else curl -fsSL --max-time 600 -o "$stage/bin/rustup" "$url"; fi ||
    { rm -rf "$stage"; ff_say "WARNING: $label: could not download $url; the next update tries again."; return 1; }
  got=$(ff_sha256 "$stage/bin/rustup")
  [ "$got" = "$sha" ] || { rm -rf "$stage"; ff_say "WARNING: $label: rustup-init has SHA-256 $got, not the pinned $sha; not used, and the next update tries again."; return 1; }
  chmod 755 "$stage/bin/rustup"
  # Only the copy this run unpacked is run, never an installed one; the computer's own toolchain override is dropped.
  local args
  for args in "toolchain install $FF_RUST_TOOLCHAIN --profile minimal -c clippy -c rustfmt --no-self-update" "default $FF_RUST_TOOLCHAIN"; do
    # shellcheck disable=SC2086
    if ! env -u RUSTUP_TOOLCHAIN -u RUSTUP_DIST_SERVER -u RUSTUP_UPDATE_ROOT RUSTUP_HOME="$stage/rustup" CARGO_HOME="$stage/cargo" "$stage/bin/rustup" $args >"$stage/rustup.log" 2>&1; then
      got=$(tail -c 300 "$stage/rustup.log")
      rm -rf "$stage"
      ff_say "WARNING: $label: rustup ${args%% --*} failed ($got); the next update tries again."
      return 1
    fi
  done
  rm -rf "$stage/cargo" "$stage/rustup/downloads" "$stage/rustup/tmp" "$stage/rustup.log"
  got=$(ff_check_rust "$stage") || {
    rm -rf "$stage"
    ff_say "WARNING: $label: the installed toolchain says ${got:-nothing}, not rustc and cargo $FF_RUST_TOOLCHAIN; the next update tries again."
    return 1
  }
  # Marks it as the installer's, so a later re-pin's ff_pinned_prune removes it, and holds the rustup-init it came from.
  printf '%s\n' "$sha" >"$stage/.ff-pinned"
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    aside="$dir.old-$now"
    mv "$dir" "$aside" || { rm -rf "$stage"; ff_say "WARNING: $label: $dir is not the pinned copy and could not be put aside; it stays as it is."; return 1; }
  fi
  if ! mv "$stage" "$dir"; then
    if [ -n "$aside" ]; then mv "$aside" "$dir"; fi
    rm -rf "$stage"
    ff_say "WARNING: $label: could not put rustup $FF_RUSTUP_VERSION with Rust $FF_RUST_TOOLCHAIN at $dir; the next update tries again."
    return 1
  fi
  if [ -n "$aside" ]; then rm -rf "$aside"; fi
  ff_say "$label: rustup $FF_RUSTUP_VERSION with Rust $FF_RUST_TOOLCHAIN put at $dir."
  ff_pinned_prune "$label" "$dir" "$FF_RUST_TOOLCHAIN"
  return 0
}

# Every pinned tool in ROOT, for worker.ts (an update over the daemon's link runs worker.ts, not this installer): never fails.
ff_place_pinned() { # root
  ff_place_node "$1" || true
  ff_place_python "$1" || true
  ff_place_lfs "$1" || true
  ff_place_uv "$1" || true
  ff_place_gh "$1" || true
  ff_place_agy "$1" || true
  ff_place_shellcheck "$1" || true
  ff_place_gitleaks "$1" || true
  ff_place_agent_python "$1" || true
  ff_place_rust "$1" || true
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
  # The daemon's Python (w6923): the root's pinned copy, else the computer's own python3 (the daemon finds it on its PATH).
  if ff_place_python "$root"; then :
  elif [ "${FF_TOOLS_DRY:-0}" != 1 ] && [ "${FF_TOOLS_NO_PLACE:-0}" != 1 ]; then ff_say "WARNING: python: the daemon uses this computer's own python3 ($(command -v python3 || echo 'none here')) until the pinned one is placed."; fi
  # git 2.48+: the computer's own.
  if ! ff_git_ok; then
    if [ "${FF_TOOLS_DRY:-0}" != 1 ] && ff_brew_offer 'git 2.48 or newer' git && ff_git_ok; then ff_say "git: $(git --version) now."
    else
      ff_say "git 2.48 or newer is needed (found: $(git --version 2>/dev/null || echo none)). Install it with: $([ "$linux" = 1 ] && echo 'sudo apt install git (older Ubuntus: sudo add-apt-repository ppa:git-core/ppa first)' || echo 'brew install git'), then run this again."
      rc=1
    fi
  fi
  local missing=()
  # git-lfs (w6924): the root's pinned copy, first on this run's PATH (worker.ts puts it first on the daemon's), else the
  # computer's own.
  if ff_place_lfs "$root"; then PATH="$(ff_lfs_dir "$root"):$PATH"; export PATH; hash -r
  elif [ "${FF_TOOLS_DRY:-0}" != 1 ] && [ "${FF_TOOLS_NO_PLACE:-0}" != 1 ]; then ff_say "WARNING: git-lfs: this computer's own ($(command -v git-lfs || echo 'none here')) is used until the pinned one is placed."; fi
  # uv and gh (w7004 step 2): placed, never put on PATH, and a failure only warns (ff_place_pinned_tool says why).
  ff_place_uv "$root" || true
  ff_place_gh "$root" || true
  # Google's Antigravity CLI (w8014): placed, on agents' PATH by the daemon, never on the daemon's; a failure only warns.
  ff_place_agy "$root" || true
  # ShellCheck and gitleaks (w8987), `npm run prepush`'s two checks: placed the same way, on agents' PATH by the daemon; a failure only warns.
  ff_place_shellcheck "$root" || true
  ff_place_gitleaks "$root" || true
  # The agents' python (w7004 step 6), through the pinned uv just placed: on agents' PATH, never the daemon's; a failure only warns.
  ff_place_agent_python "$root" || true
  # rustup and the Rust toolchain (w7004): placed on every machine, on no PATH; the baseline reads its rustc and cargo. A failure only warns.
  ff_place_rust "$root" || true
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
