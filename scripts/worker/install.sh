#!/bin/bash
# Install an FF Factory worker on this Mac or Linux PC, everything under one root folder (w513, docs/worker-install.md).
#
# Asks once for what it needs (the root folder, the portal's URL, this machine's credential, the limits), checks every
# prerequisite and changes nothing if one is missing, then: creates the root, clones the game repo into it, installs
# the daemon as a LaunchAgent (a systemd user service on Linux) with its folders in the root and waits for the portal to see the machine. Safe to run
# again. One command, from anywhere:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.sh)"
# or from a clone of ff-factory: bash scripts/worker/install.sh
# Every run past the questions writes its whole output, with no credential in it, to <root>/logs/install-<time>-<random>.log
# (the newest 30 are kept; a run refused before the root holds an install writes it to $TMPDIR as ff-worker-install-*.log)
# and prints that path last (w8016).
#
# Options (each is asked for when missing): --root DIR --portal-url URL --max-sandboxes N --max-agents-per-sandbox N
# --max-unity N --slots N --service LABEL --source CHECKOUT --ref BRANCH|COMMIT --credential-file FILE (unattended tests)
# --ssh-host NAME (the name the portal reaches this machine by; default its tailnet name) --no-ssh (no portal ssh, w568)
# --no-unity (w57: the portal's project is no Unity game; nothing is asked about Unity editors and --max-unity may be 0)
# --voice-whisper MODEL|off (Whisper on this machine's GPU for the portal's mic, w615; a Mac has none: leave it off)
#
# Update an install that is there (w613, docs/worker-install.md "Updating"), also over ssh with no keychain:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.sh)" -- --update --root DIR --machine-config warn
# It asks nothing: every setting, the credential and the PATH come from the install. --max-sandboxes N,
# --max-agents-per-sandbox N, --max-unity N change those; --worker-fence on|off sets the worker write fence (w5377);
# --worker-caps off|warn|enforce sets the worker memory, process and temp caps' mode (w5554);
# --machine-config warn|enforce (w6949, w7001; docs/machine-config.md) sets daemon.json's machineConfig: enforce takes the
# machine config file's chosen keys, on an update and on a fresh install, only with --worker-fence on;
# --machine-config-writers warn|enforce (w7076) sets daemon.json's machineConfigWriters: enforce, under --machine-config
# enforce, repairs the file's permissions first and holds the file if others can still write it; warn is the way back;
# --machine-standard warn|heal (w7745) sets machineStandard in daemon.json and the machine config file: warn stops the machine
# standard's heal on this machine (the way back), heal turns it on again;
# --runner-place warn|move|off (w7019, w7745) sets daemon.json's runnerPlace: move re-makes an idle ffu runner found outside <root>/ffu-runners there; warn (the default) only says it; off neither; a value below move is remembered against the machine standard's heal;
# --integrity-lock-game-data on|off (w5557, w7745; Windows only: accepted here and written, in effect on Windows) sets daemon.json's workerIntegrityLockGameData; off (the default) is the way back, remembered against the machine standard's heal;
# --transcript-labels on|off (w5703, w7745; Windows only: accepted here and written, in effect on Windows) sets daemon.json's workerTranscriptLabels; on labels projects Medium so a Low worker cannot plant a file there; off is the way back, remembered against the machine standard's heal;
# --transcript-lock on|off (Linux, w5702) lets each locked worker write only its own conversation's transcript;
# --store-lock off|warn|on (w5614) makes the main clone read-only to fenced workers once every sandbox is a slot repo;
# --update-lock warn|enforce (w7121) sets the update lock's mode: enforce refuses an update while another live updater holds the daemon's lock; takes effect from the next update;
# --shared-lock off|warn|on (w5615) clones the tool caches per slot and has the daemon install and launch players; on makes the shared ones read-only to workers;
# --host-restage warn|on (w6305) has the daemon end an idle agent adopted across a sharedLock switch between turns (on) or only log it (warn);
# --long-runs off|warn|on (w6367) sets the long-run route (machine/longRuns.ts) that starts a sanctioned long run (the nightly) outside its worker's agent host: on starts it, warn (the default) logs and refuses, off refuses;
# --runner-env-heal off|warn|enforce (w7013) sets daemon.json runnerEnvHeal: enforce restarts an idle runner whose live temp environment differs from what the daemon wrote, once per value; warn (the default) only logs it; off looks at nothing;
# --worker-isolation off|<parts> (w7343) sets daemon.json workerIsolation: off, configs, home, path, configs+path or home+path (each sandbox worker's own gitconfig, gh, npm and temp; its own HOME; the profile's PATH entries last);
# --worker-ssh off|refuse (w7344) sets daemon.json workerSsh: refuse has this machine's worker sessions refused ssh, scp, sftp and ssh git remotes, and their git's ssh program refuses (GitHub ssh URLs go over https); off (the default) is the way back;
# --live-run-guard off|warn (w6378) sets whether the daemon logs a WARNING when a sandbox trim, release or delete would hit a sandbox where a run of its worker still lives (warn, the default) or looks at nothing (off);
# --read-log off|warn (w6599, w7024) sets daemon.json readLog: warn (the default) logs what workers open outside the work folder (Windows: ETW; macOS: the root helper the installer's administrator step adds), blocking nothing; off connects to nothing, the way back;
# --editor-git-packages off|warn|on (w6412) sets how a sandbox editor gets a git package its Packages/manifest.json names that Library/PackageCache lacks (machine/gitPackages.ts): warn (the default) only names the missing packages, on also fetches each into a mirror under <root>/cache-medium/git-packages with the daemon's own git and credential, off looks at nothing (the way back); takes effect at the editor's next start;
# --slot-claude-home off|warn|on (w5616) sets daemon.json slotClaudeHome, every OS (docs/worker-fence.md "Per-slot Claude Code home"): warn makes each sandbox slot's own Claude Code home under <root>/claude/ff-slots, which the tools publish fills with the plugins, and moves no agent, on starts each sandbox agent in its slot's home once that is ready, off (the default) keeps every agent in the shared home; takes effect at the daemon's next start;
# --ffu-slot-lease off|on|start (w5616: lothsahn's answer on r406: lease one ffu slot to an FFU worker when it starts, writable by that worker only) sets daemon.json ffuSlotLease, every OS: on has ffu-slot take and release run in the daemon for the caller's session (the daemon writes the slot table, lock and shared clone), and each slot builds with its own cargo home; start: as on, and the daemon also takes an ffu slot for an ffu request's worker as its agent starts (lease stage 3); off or unset, the worker's ffu-slot writes them itself, as before; takes effect at the daemon's next start;
# --ffu-cache-share off|cargo|on (w8814/w9593) sets daemon.json ffuCacheShare, every OS: cargo shares one cargo home (<root>/cache/ffu-shared/cargo) while keeping each slot's target warm on release and the existing sccache store; on also shares one sccache store (<root>/cache/ffu-shared/sccache, capped, no SCCACHE_BASEDIRS) and deletes a released slot's target folder; off or unset, each slot keeps its own, as before; takes effect at the daemon's next start;
# --rust-build-jobs N (w5768, docs/worker-caps.md) sets daemon.json rustBuildJobs, every OS: a whole number from 1 to 256 caps the parallel rustc and linker jobs of every worker the daemon starts (CARGO_BUILD_JOBS, FF_RUST_BUILD_JOBS), 0 clears it (the default: unset, cargo's own default); takes effect for each worker started after the update;
# --ffu-take-sweep off|warn|on (w8623) sets daemon.json ffuTakeSweepMode (w8544: ffu-slot take's stale-unit sweep), --ffu-first-sweep off|warn|on daemon.json ffuFirstSweepMode (w8522: the cleanup first step's sweep of the ffu slots) and --dead-slot-cache off|warn|on daemon.json deadSlotCacheMode (w8594: a dead slot cache), every OS: warn (the daemon's default) only logs what would go, on deletes, off is the way back; takes effect at the daemon's next start; --ffu-take-admission off|warn|on (w8726) sets daemon.json ffuTakeAdmissionMode (ffu-slot take's admission by projected disk need, every OS): on (the default, w10363) makes a take wait (exit 4) when the disk cannot hold the slot's cold build, warn only logs "would wait", off is the way back; takes effect at the daemon's next start;
# --runner-target-cap off|warn|on (w8741) sets daemon.json runnerTargetMode (w6291: an idle FFU CI runner's cargo target, stale units then the 24 GB cap), every OS: off (the daemon's default) leaves it, warn only logs what would go, on deletes; takes effect at the daemon's next start;
# --small-leavings off|warn|on (w11366) sets daemon.json smallLeavingsMode (w11175: small leavings of gone sandboxes, tools and runs) and --player-cache off|warn|on sets daemon.json playerCacheMode (w11176: shared player cache entries by the rule ff-leftovers shares), every OS: warn (the daemon's default) only logs what would go, on deletes, off is the way back; takes effect at the daemon's next start;
# --helper-heal off|warn|on (w6913) sets daemon.json helperHeal: the helper baseline report (here the slot config and the portal's key where an sshd runs, which every update writes again, so no prompt; off silences it);
# --read-log off|warn (w6599, w7025) sets daemon.json readLog: warn (the default) logs what workers open outside the work folder and refuses nothing, off is the way back; on Linux an install or update run at a terminal also adds the read log's root unit (ffw-readlog.service) in one sudo prompt, and one without a terminal never runs sudo;
# --machine-config warn|enforce (w6949, w7007) sets daemon.json machineConfig: whether every update takes this machine's config file over daemon.json (docs/machine-config.md);
# --slot-fence off|warn|on (w5616) sets the per-slot write and signal fence on macOS and Linux (docs/worker-fence.md "Per-slot fence"): warn logs each change in the root folders the per-slot fence would close to every sandbox worker, whoever made it, and refuses nothing, on is the enforcing fence (not built yet: the daemon runs it as warn), off (the default) stops the watch;
# --project-rules <project>:fence=on+github=warn (w11556) sets one connected project's own rules in daemon.json childRuleModes, every OS (docs/multi-project.md 3.2).
# --own-temp off|warn|on (w11505) sets daemon.json ownTemp, every OS: each worker writes temp files only in its own folder <root>/tmp/ffa-<id> (docs/worker-fence.md "Own temp folder only"): warn logs what on would refuse, on refuses it, off (the default) is the way back; applies to workers started after it;
# --sandbox-root-lock off|warn|on (w11589) sets daemon.json sandboxRootLock, which acts on Windows only: whether a worker may make files and folders right in <root>/sandboxes and its agent-work, beside the other workers' folders (machine/sandboxRootLock.ts): warn (the default) changes no label and the sandbox root audit counts what on would refuse; on labels those two folders so that only the daemon makes things in them, and puts the old label back if its own check fails; off is the way back and stops the audit;
# --ffu-slots-lock off|warn|on (w11592) sets daemon.json ffuSlotsLock, which acts on Windows only: whether a worker may make files and folders right in <root>/ffu-sandboxes, beside the ffu slots (machine/ffuSlotsLock.ts): warn (the default) changes no label and the ffu slots audit counts what on would refuse; on (needs ffuSlotLease; warn without it) labels that folder so that only the daemon makes things in it, and puts the old label back if its own check fails; off is the way back and stops the audit;
# --editor-tmpdir on|off (macOS and Linux, w5833) gives each sandbox's Unity editor its own temp folder under the root;
# --editor-fence true|false (w6340) sets daemon.json editorFence, every OS: true enforces the sandbox editors' fence (macOS Seatbelt, Linux Landlock), false turns it off; left out: daemon.json's own, else the OS's default; turning it on needs lothsahn's go;
# --worker-pref-fence true|false (macOS only, w6340, w5659) sets daemon.json workerPrefFence: true refuses fenced workers' and sandbox editors' preference writes (cfprefsd), false is the recovery;
# --path-fence on|off|warn (macOS and Linux, w5863) sets the watch of the unity-slot shims folder on every agent's PATH (off stops it);
# --medium-agent-folders warn|on (w5862, w5869) moves Medium agents' temp root and cargo home to <root>/tmp-medium and <root>/cache-medium/cargo (on) or only logs the exposure (warn);
# --daemon-tmpdir on|off (w6000) points the daemon's own TMPDIR at <root>/tmp-daemon (on, the default) or keeps the system temp (off, the recovery);
# --daemon-ref REF (default: the pinned --ref, else the commit the portal runs).
# --ref <full commit id> (w5516) pins the installer and the daemon code to that exact commit and refuses when it cannot check
# it out; the portal's rollout fetches this script at its own verified commit and passes it:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.sh)" -- --update --ref <commit> --root DIR --machine-config warn
# --tools instead of --update publishes the latest agent tools (final-factory-agents' plugins) for Claude Code here and
# changes nothing else (w1476, docs/worker-install.md "The agent tools"); the portal runs it after every verified deploy.
# --reinstall instead of --update makes the install there again in place (w6919, docs/worker-install.md "Reinstalling"),
# keeping daemon.json's settings, the credential, the clone, nightly, tmp and scratch; a failed one puts the old install back.
#
# Every install, update and reinstall runs the same tools step first (scripts/worker/tools.sh, w6919, docs/worker-install.md
# "The tools"): the pinned node into <root>/daemon/node-<version>, git, git-lfs and Claude Code checked. join.sh runs it too.
set -euo pipefail

ROOT="" PORTAL="" MAXSB="" MAXAG="" MAXU="" SLOTS=8 SERVICE="" INSTANCE="" SOURCE="" REF=main CREDFILE="" EXTRA="" REPO=https://github.com/Final-Factory/FinalFactory.git NOUNITY="" UPDATE=0 TOOLS=0 REINSTALL=0 DREF=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT=$2; shift 2 ;;
    --portal-url) PORTAL=$2; shift 2 ;;
    --max-sandboxes) MAXSB=$2; shift 2 ;;
    --max-agents-per-sandbox) MAXAG=$2; shift 2 ;;
    --max-unity) MAXU=$2; shift 2 ;;
    --slots) SLOTS=$2; shift 2 ;;
    --service) SERVICE=$2; shift 2 ;;
    --instance) INSTANCE=$2; EXTRA="$EXTRA --instance $2"; shift 2 ;;
    --claude-config-dir) EXTRA="$EXTRA --claude-config-dir $2"; shift 2 ;;
    --unity-slots-dir) EXTRA="$EXTRA --unity-slots-dir $2"; shift 2 ;;
    --firewall-suffix) EXTRA="$EXTRA --firewall-suffix $2"; shift 2 ;;
    --source) SOURCE=$2; shift 2 ;;
    --ref) REF=$2; shift 2 ;;
    --repo-url) REPO=$2; shift 2 ;;
    --absolute-worktrees) EXTRA="$EXTRA --absolute-worktrees"; shift ;;
    --no-cleanup) EXTRA="$EXTRA --no-cleanup"; shift ;;
    --no-ssh) EXTRA="$EXTRA --no-ssh"; shift ;;
    --no-unity) EXTRA="$EXTRA --no-unity"; NOUNITY=1; shift ;;
    --ssh-host) EXTRA="$EXTRA --ssh-host $2"; shift 2 ;;
    --voice-whisper) EXTRA="$EXTRA --voice-whisper $2"; VOICE=$2; shift 2 ;;
    --worker-fence) case "${2:-}" in on|off) WFENCE=$2 ;; *) echo "--worker-fence is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --worker-caps) case "${2:-}" in off|warn|enforce) WCAPS=$2 ;; *) echo "--worker-caps is off, warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --transcript-lock) case "${2:-}" in on|off) TLOCK=$2 ;; *) echo "--transcript-lock is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --store-lock) case "${2:-}" in off|warn|on) SLOCK=$2 ;; *) echo "--store-lock is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --update-lock) case "${2:-}" in warn|enforce) ULOCK=$2 ;; *) echo "--update-lock is warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --shared-lock) case "${2:-}" in off|warn|on) SHLOCK=$2 ;; *) echo "--shared-lock is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --host-restage) case "${2:-}" in warn|on) HRESTAGE=$2 ;; *) echo "--host-restage is warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --long-runs) case "${2:-}" in off|warn|on) LRUNS=$2 ;; *) echo "--long-runs is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --runner-env-heal) case "${2:-}" in off|warn|enforce) RENVHEAL=$2 ;; *) echo "--runner-env-heal is off, warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --runner-listener-heal) case "${2:-}" in off|warn|enforce) RLISTHEAL=$2 ;; *) echo "--runner-listener-heal is off, warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --worker-isolation) case "${2:-}" in off|configs|home|path|configs+path|home+path) WISO=$2 ;; *) echo "--worker-isolation is off, configs, home, path, configs+path or home+path, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --worker-ssh) case "${2:-}" in off|refuse) WSSH=$2 ;; *) echo "--worker-ssh is off or refuse, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --live-run-guard) case "${2:-}" in off|warn) LRGUARD=$2 ;; *) echo "--live-run-guard is off or warn, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --read-log) case "${2:-}" in off|warn) READLOG=$2 ;; *) echo "--read-log is off or warn, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --editor-git-packages) case "${2:-}" in off|warn|on) EDGITPKG=$2 ;; *) echo "--editor-git-packages is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --machine-config) case "${2:-}" in warn|enforce) MCONFIG=$2 ;; *) echo "--machine-config is warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --machine-standard) case "${2:-}" in warn|heal) MSTANDARD=$2 ;; *) echo "--machine-standard is warn or heal, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --runner-place) case "${2:-}" in warn|move|off) RUNNERPLACE=$2 ;; *) echo "--runner-place is warn, move or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --integrity-lock-game-data) case "${2:-}" in on|off) ILGD=$2 ;; *) echo "--integrity-lock-game-data is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --transcript-labels) case "${2:-}" in on|off) TLABELS=$2 ;; *) echo "--transcript-labels is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --machine-config-writers) case "${2:-}" in warn|enforce) MCWRITERS=$2 ;; *) echo "--machine-config-writers is warn or enforce, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --machine-config-file) [ -n "${2:-}" ] || { echo "--machine-config-file needs a path" >&2; exit 2; }; MCFILE=$2; shift 2 ;;
    --slot-fence) case "${2:-}" in off|warn|on) SLOTFENCE=$2 ;; *) echo "--slot-fence is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --project-rules) case "${2:-}" in *[!a-z0-9:=+-]*|"") echo "--project-rules is <project>:fence=<off|warn|on>+github=<off|warn|on>+program=<own|main>, one or more, not \"${2:-}\"" >&2; exit 2 ;; *) PROJRULES=$2 ;; esac; shift 2 ;;
    --own-temp) case "${2:-}" in off|warn|on) OWNTEMP=$2 ;; *) echo "--own-temp is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --sandbox-root-lock) case "${2:-}" in off|warn|on) SANDBOXROOTLOCK=$2 ;; *) echo "--sandbox-root-lock is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --ffu-slots-lock) case "${2:-}" in off|warn|on) FFUSLOTSLOCK=$2 ;; *) echo "--ffu-slots-lock is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --slot-claude-home) case "${2:-}" in off|warn|on) SLOTHOME=$2 ;; *) echo "--slot-claude-home is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --ffu-slot-lease) case "${2:-}" in off|on|start) FFULEASE=$2 ;; *) echo "--ffu-slot-lease is off, on or start, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --ffu-cache-share) case "${2:-}" in off|cargo|on) FFUCACHESHARE=$2 ;; *) echo "--ffu-cache-share is off, cargo or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --read-log) case "${2:-}" in off|warn) READLOG=$2 ;; *) echo "--read-log is off or warn, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --rust-build-jobs) case "${2:-}" in ''|*[!0-9]*|????*) echo "--rust-build-jobs is a whole number from 1 to 256, or 0 to clear, not \"${2:-}\"" >&2; exit 2 ;; *) RUSTJOBS=$2 ;; esac; shift 2 ;;
    --ffu-take-sweep) case "${2:-}" in off|warn|on) FFUTAKESWEEP=$2 ;; *) echo "--ffu-take-sweep is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --ffu-first-sweep) case "${2:-}" in off|warn|on) FFUFIRSTSWEEP=$2 ;; *) echo "--ffu-first-sweep is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --dead-slot-cache) case "${2:-}" in off|warn|on) DEADSLOTCACHE=$2 ;; *) echo "--dead-slot-cache is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --ffu-take-admission) case "${2:-}" in off|warn|on) FFUTAKEADMISSION=$2 ;; *) echo "--ffu-take-admission is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --runner-target-cap) case "${2:-}" in off|warn|on) RUNNERTARGETCAP=$2 ;; *) echo "--runner-target-cap is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --small-leavings) case "${2:-}" in off|warn|on) SMALLLEAVINGS=$2 ;; *) echo "--small-leavings is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --player-cache) case "${2:-}" in off|warn|on) PLAYERCACHE=$2 ;; *) echo "--player-cache is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --helper-heal) case "${2:-}" in off|warn|on) HELPERHEAL=$2 ;; *) echo "--helper-heal is off, warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --editor-tmpdir) case "${2:-}" in on|off) ETMP=$2 ;; *) echo "--editor-tmpdir is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --editor-fence) case "${2:-}" in true|false) EFENCE=$2 ;; *) echo "--editor-fence is true or false, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --worker-pref-fence) case "${2:-}" in true|false) WPFENCE=$2 ;; *) echo "--worker-pref-fence is true or false, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --path-fence) case "${2:-}" in on|off|warn) PFENCE=$2 ;; *) echo "--path-fence is on, warn or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --daemon-tmpdir) case "${2:-}" in on|off) DTMP=$2 ;; *) echo "--daemon-tmpdir is on or off, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --medium-agent-folders) case "${2:-}" in warn|on) MFOLDERS=$2 ;; *) echo "--medium-agent-folders is warn or on, not \"${2:-}\"" >&2; exit 2 ;; esac; shift 2 ;;
    --credential-file) CREDFILE=$2; shift 2 ;;
    --update) UPDATE=1; shift ;;
    --tools) TOOLS=1; shift ;;
    --reinstall) REINSTALL=1; shift ;;
    --daemon-ref) DREF=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

ask() { local a; read -r -p "$1${2:+ [$2]} " a </dev/tty; echo "${a:-$2}"; }
# A non-interactive ssh session's PATH may lack Homebrew and /usr/local (w629: m5's had no /opt/homebrew/bin, so its
# git-lfs was "missing"): put the ones that exist first, as a person's shell has them. This run's PATH only; the
# daemon's comes from the login shell (worker.ts withStandardPaths does the same for itself).
# On Linux, node from nodejs.org unpacked in ~/.local/node (Ubuntu's own nodejs package runs no TypeScript).
for d in /usr/local/bin /opt/homebrew/sbin /opt/homebrew/bin "$HOME/.local/node/bin"; do
  case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$d:$PATH" ;; esac
done
LINUX=0; [ "$(uname -s)" = Linux ] && LINUX=1
export PATH
[ "$(id -u)" = 0 ] && { echo "Run this as yourself, not with sudo." >&2; exit 2; }

if [ "$UPDATE" = 1 ] || [ "$TOOLS" = 1 ] || [ "$REINSTALL" = 1 ]; then
  # An update asks nothing (an ssh session has no terminal): the install that is there says everything else.
  [ -n "$ROOT" ] || { echo "--update, --reinstall and --tools need --root DIR (the root of the install to update)." >&2; exit 2; }
  [ -f "$ROOT/root.json" ] || { echo "$ROOT holds no worker install (no root.json): install it first, without --update, --reinstall or --tools." >&2; exit 2; }
else
echo "FF Factory worker install. Everything this machine's worker uses goes in one folder (the root)."
[ -n "$ROOT" ] || ROOT=$(ask "Root folder (any empty or new folder with 200+ GB free, e.g. $([ "$LINUX" = 1 ] && echo "$HOME/ffw" || echo /Users/Shared/ffw))" "")
[ -n "$PORTAL" ] || PORTAL=$(ask "Portal URL" "https://")
[ -n "$MAXSB" ] || MAXSB=$(ask "Sandboxes at once" 3)
[ -n "$MAXAG" ] || MAXAG=$(ask "Agents per sandbox" 2)
# --no-unity (w57, from join.sh): the portal's project is no Unity game, so nothing is asked about Unity editors.
[ -n "$MAXU" ] || [ -n "$NOUNITY" ] || MAXU=$(ask "Unity editors at once" 2)
[ -n "$MAXU" ] || MAXU=0
if [ -n "$CREDFILE" ]; then CRED=$(head -n1 "$CREDFILE"); else read -r -s -p "Machine credential from the portal (ffm_..., hidden) " CRED </dev/tty; echo; fi
[ -n "$ROOT" ] && [ -n "$PORTAL" ] && [ -n "$CRED" ] || { echo "The root, the portal URL and the credential are all needed." >&2; exit 2; }
fi

# w8016 (docs/worker-install.md "The installer's log"): from here every line this run prints, node's worker.ts output
# included, also goes to a log under <root>/logs (the temp folder until the root holds an install, and for --reinstall,
# which remakes the root while it runs), and the end says where. An exit here ends only this bash, never the person's
# terminal (install.ps1 had to learn that, w8016). The credential is never printed, so never logged.
# SRCTMP: the download folder this script makes, and the only one its EXIT trap deletes. Set before the trap: an
# exit before the download must find it empty, never a caller's own folder (the w8026 review: $TEMP from the
# environment was deleted).
LOG="" LOGTEMP=0 TEEPID="" SRCTMP=""
ff_log_new() { # $1 dir, $2 prefix: a new file of its own (noclobber), the oldest beyond 30 trimmed
  local f
  mkdir -p "$1" 2>/dev/null || return 1
  f="$1/$2-$(date +%Y%m%d-%H%M%S)-$(od -An -N3 -tx1 /dev/urandom | tr -d ' 
').log"
  ( set -C; : >"$f" ) 2>/dev/null || return 1
  # shellcheck disable=SC2012 # the names are this script's own (no newlines)
  ls -1t "$1/$2"-*.log 2>/dev/null | tail -n +31 | while IFS= read -r old; do rm -f "$old"; done
  printf '%s
' "$f"
}
ff_log_start() {
  local fifo
  if [ "$REINSTALL" != 1 ] && [ -f "$ROOT/root.json" ]; then LOG=$(ff_log_new "$ROOT/logs" install) || LOG=""; fi
  if [ -z "$LOG" ]; then LOG=$(ff_log_new "${TMPDIR:-/tmp}" ff-worker-install) || LOG=""; LOGTEMP=1; fi
  [ -n "$LOG" ] || { echo "(This run's output is not logged: no log file could be made.)" >&2; return 0; }
  fifo=$(mktemp -u "${TMPDIR:-/tmp}/ff-install-log.XXXXXX")
  mkfifo -m 600 "$fifo" || { LOG=""; return 0; }
  local mode=install
  if [ "$REINSTALL" = 1 ]; then mode=--reinstall; elif [ "$TOOLS" = 1 ]; then mode=--tools; elif [ "$UPDATE" = 1 ]; then mode=--update; fi
  printf '%s install.sh %s (as %s on %s): root %s
' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$mode" "$(id -un)" "$(hostname)" "$ROOT" >>"$LOG"
  tee -a "$LOG" <"$fifo" &
  TEEPID=$!
  exec 3>&1 4>&2 >"$fifo" 2>&1
  rm -f "$fifo"
}
ff_end() {
  local rc=$? to
  [ -z "$SRCTMP" ] || rm -rf "$SRCTMP"
  if [ -n "$LOG" ]; then
    to=$LOG
    if [ "$LOGTEMP" = 1 ] && [ -f "$ROOT/root.json" ]; then to=$(ff_log_new "$ROOT/logs" install) || to=$LOG; fi
    echo "This run's full output (no secrets in it): $to"
    exec 1>&3 2>&4 3>&- 4>&-
    # tee ends once the last writer is gone; a few seconds at most, so a program that kept the pipe never holds the end.
    local i=0
    while [ -n "$TEEPID" ] && [ "$i" -lt 50 ] && kill -0 "$TEEPID" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
    # A credential-looking token never stays in the file, whatever printed it (as install.ps1 does line by line).
    local masked
    if masked=$(mktemp "${TMPDIR:-/tmp}/ff-install-log.XXXXXX"); then
      sed 's/ffm_[A-Za-z0-9_-]*/ffm_(hidden)/g' "$LOG" >"$masked" && cat "$masked" >"$to" || true
      rm -f "$masked"
    fi
    [ "$to" = "$LOG" ] || rm -f "$LOG"
  fi
  exit "$rc"
}
trap ff_end EXIT
ff_log_start

# git 2.48+ first: it fetches the installer's own code. The rest (node above all) is the tools step below, once the code is here.
offer() { echo "$1 is needed. Install it with: $2   then run this installer again." >&2; exit 2; }
GITV=$(git --version 2>/dev/null | awk '{print $3}' | awk -F. '{printf "%d%03d", $1, $2}')
if [ "$LINUX" = 1 ]; then
  [ "${GITV:-0}" -ge 2048 ] || offer "git 2.48 or newer (found: $(git --version 2>/dev/null || echo none))" "sudo apt install git (older Ubuntus: sudo add-apt-repository ppa:git-core/ppa first)"
else
  [ "${GITV:-0}" -ge 2048 ] || offer "git 2.48 or newer (found: $(git --version 2>/dev/null || echo none))" "brew install git"
fi

# --ref is a branch, or a full commit id (w5516: what the portal's rollout and its join scripts pass, the commit it verified
# and runs); a commit is checked out exactly or the installer refuses. A short id names nothing for certain: refused.
PINNED=0
if [[ $REF =~ ^[0-9a-fA-F]{40}$ ]]; then PINNED=1; REF=$(printf '%s' "$REF" | tr 'A-F' 'a-f')
elif [[ $REF =~ ^[0-9a-fA-F]{7,39}$ ]]; then echo "--ref $REF looks like a short commit id: pass the full 40-character id (or a branch name). Nothing was changed." >&2; exit 2; fi

if [ -z "$SOURCE" ]; then
  HERE=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)
  if [ -n "$HERE" ] && [ -f "$HERE/../../machine/daemon.ts" ]; then SOURCE=$(cd "$HERE/../.." && pwd); fi
fi
if [ -z "$SOURCE" ]; then
  # A template with X's: GNU mktemp (Linux) refuses -t without them.
  SRCTMP=$(mktemp -d "${TMPDIR:-/tmp}/ff-worker-src.XXXXXX")
  # ff-factory is public: no credential helper and no prompt, so a keychain out of reach over ssh is never asked (w613).
  if [ "$PINNED" = 1 ]; then
    # A commit (w5516): exactly that commit, fetched by its id, or nothing.
    { git init --quiet "$SRCTMP/src" &&
      GIT_TERMINAL_PROMPT=0 git -C "$SRCTMP/src" -c credential.helper= -c credential.interactive=never fetch --quiet --depth 1 --no-tags https://github.com/Final-Factory/ff-factory.git "$REF" &&
      git -C "$SRCTMP/src" -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD; } ||
      { rm -rf "$SRCTMP"; echo "Could not download ff-factory at commit $REF (an anonymous git fetch of that commit failed): nothing was changed." >&2; exit 2; }
  else
    GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c credential.interactive=never clone --quiet --depth 1 --branch "$REF" https://github.com/Final-Factory/ff-factory.git "$SRCTMP/src" ||
      { rm -rf "$SRCTMP"; echo "Could not download the installer (an anonymous git clone of ff-factory failed): check the network, or run it from a local ff-factory checkout with --source DIR." >&2; exit 2; }
  fi
  SOURCE="$SRCTMP/src"
fi
# The EXIT trap (ff_end, above) removes it.
if [ "$PINNED" = 1 ]; then
  # The code that runs must be the commit asked for, to the id, wherever it came from; else nothing is changed.
  HEADC=$(git -C "$SOURCE" rev-parse HEAD 2>/dev/null | tr 'A-F' 'a-f' || true)
  [ "$HEADC" = "$REF" ] || { echo "--ref $REF, but the installer's checkout ($SOURCE) is at ${HEADC:-no commit git can read}: refusing, nothing was changed." >&2; exit 2; }
  echo "The installer and the daemon code: ff-factory $REF (pinned, --ref)."
  # The daemon code is that commit too, unless --daemon-ref names another (a rollback).
  [ -n "$DREF" ] || DREF=$REF
fi

# The tools step (w6919, scripts/worker/tools.sh): the pinned node into the root, git, git-lfs and Claude Code checked.
# --tools only reads (the pinned node when it is right, else the computer's own) and places nothing; a fresh install places
# the node only in a root that is new, empty or this installer's (a folder of other files is refused by worker.ts as before).
NODE=""
if [ -f "$SOURCE/scripts/worker/tools.sh" ]; then
  # shellcheck source-path=SCRIPTDIR source=tools.sh
  . "$SOURCE/scripts/worker/tools.sh"
  NOPLACE=0
  if [ "$TOOLS" = 1 ]; then NOPLACE=1
  elif [ -d "$ROOT" ] && [ ! -f "$ROOT/root.json" ]; then
    for e in "$ROOT"/* "$ROOT"/.[!.]*; do if [ -e "$e" ] && [ "${e##*/}" != daemon ]; then NOPLACE=1; fi; done
  fi
  TRC=0
  FF_TOOLS_NO_PLACE=$NOPLACE ff_tools "$ROOT" || TRC=$?
  if [ "$TRC" = 1 ]; then echo "The tools step found node or git missing (above): nothing was changed." >&2; exit 2; fi
  NODE=$FF_NODE
else
  # An installer checkout from before w6919 (--source): its own search, the newest node 22.6+ that runs TypeScript.
  TSCHECK=$(mktemp -d); printf 'const a: number = 1;\n' >"$TSCHECK/t.ts"
  BEST=0
  for n in $(command -v -a node 2>/dev/null) /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.local/node/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    [ -x "$n" ] || continue
    v=$("$n" -p 'process.versions.node' 2>/dev/null) || continue
    "$n" --experimental-strip-types --disable-warning=ExperimentalWarning "$TSCHECK/t.ts" >/dev/null 2>&1 || continue
    num=$(echo "$v" | awk -F. '{printf "%d%03d", $1, $2}')
    if [ "$num" -gt "$BEST" ]; then NODE=$n; BEST=$num; fi
  done
  rm -rf "$TSCHECK"
fi
[ -n "$NODE" ] || offer "Node.js 22.6 or newer that runs TypeScript (Ubuntu's nodejs package does not)" "$([ "$LINUX" = 1 ] && echo 'the Linux build from https://nodejs.org unpacked into ~/.local/node' || echo 'brew install node')"
BEST=$("$NODE" -p 'process.versions.node' | awk -F. '{printf "%d%03d", $1, $2}')
[ "$BEST" -ge 22006 ] || offer "Node.js 22.6 or newer (found $("$NODE" -p 'process.versions.node'))" "$([ "$LINUX" = 1 ] && echo 'the Linux build from https://nodejs.org unpacked into ~/.local/node' || echo 'brew install node')"

FLAGS=(--disable-warning=ExperimentalWarning)
[ "$BEST" -ge 23006 ] || FLAGS=(--experimental-strip-types "${FLAGS[@]}")
if [ "$REINSTALL" = 1 ]; then
  # The install made again in place (w6919): every setting and the credential come from the install, as for an update.
  RARGS=(reinstall --root "$ROOT")
  [ -z "$MAXSB" ] || RARGS+=(--max-sandboxes "$MAXSB")
  [ -z "$MAXAG" ] || RARGS+=(--max-agents-per-sandbox "$MAXAG")
  [ -z "$MAXU" ] || RARGS+=(--max-unity "$MAXU")
  "$NODE" "${FLAGS[@]}" "$SOURCE/scripts/worker/worker.ts" "${RARGS[@]}" </dev/null
  exit $?
fi
if [ "$TOOLS" = 1 ]; then
  # The latest agent tools (final-factory-agents' plugins) for Claude Code on this machine (w1476): stops nothing.
  "$NODE" "${FLAGS[@]}" "$SOURCE/scripts/worker/worker.ts" tools --root "$ROOT" </dev/null
  exit $?
fi
if [ "$UPDATE" = 1 ]; then
  UARGS=(update --root "$ROOT")
  [ -z "$MAXSB" ] || UARGS+=(--max-sandboxes "$MAXSB")
  [ -z "$MAXAG" ] || UARGS+=(--max-agents-per-sandbox "$MAXAG")
  [ -z "$MAXU" ] || UARGS+=(--max-unity "$MAXU")
  [ -z "$DREF" ] || UARGS+=(--ref "$DREF")
  [ -z "${VOICE:-}" ] || UARGS+=(--voice-whisper "$VOICE")
  [ -z "${WFENCE:-}" ] || UARGS+=(--worker-fence "$WFENCE")
  [ -z "${WCAPS:-}" ] || UARGS+=(--worker-caps "$WCAPS")
  [ -z "${TLOCK:-}" ] || UARGS+=(--transcript-lock "$TLOCK")
  [ -z "${SLOCK:-}" ] || UARGS+=(--store-lock "$SLOCK")
  [ -z "${ULOCK:-}" ] || UARGS+=(--update-lock "$ULOCK")
  [ -z "${SHLOCK:-}" ] || UARGS+=(--shared-lock "$SHLOCK")
  [ -z "${HRESTAGE:-}" ] || UARGS+=(--host-restage "$HRESTAGE")
  [ -z "${LRUNS:-}" ] || UARGS+=(--long-runs "$LRUNS")
  [ -z "${RENVHEAL:-}" ] || UARGS+=(--runner-env-heal "$RENVHEAL")
  [ -z "${RLISTHEAL:-}" ] || UARGS+=(--runner-listener-heal "$RLISTHEAL")
  [ -z "${WSSH:-}" ] || UARGS+=(--worker-ssh "$WSSH")
  [ -z "${LRGUARD:-}" ] || UARGS+=(--live-run-guard "$LRGUARD")
  [ -z "${WISO:-}" ] || UARGS+=(--worker-isolation "$WISO")
  [ -z "${EDGITPKG:-}" ] || UARGS+=(--editor-git-packages "$EDGITPKG")
  [ -z "${READLOG:-}" ] || UARGS+=(--read-log "$READLOG")
  [ -z "${SLOTFENCE:-}" ] || UARGS+=(--slot-fence "$SLOTFENCE")
  [ -z "${PROJRULES:-}" ] || UARGS+=(--project-rules "$PROJRULES")
  [ -z "${OWNTEMP:-}" ] || UARGS+=(--own-temp "$OWNTEMP")
  [ -z "${SANDBOXROOTLOCK:-}" ] || UARGS+=(--sandbox-root-lock "$SANDBOXROOTLOCK")
  [ -z "${FFUSLOTSLOCK:-}" ] || UARGS+=(--ffu-slots-lock "$FFUSLOTSLOCK")
  [ -z "${SLOTHOME:-}" ] || UARGS+=(--slot-claude-home "$SLOTHOME")
  [ -z "${FFULEASE:-}" ] || UARGS+=(--ffu-slot-lease "$FFULEASE")
  [ -z "${FFUCACHESHARE:-}" ] || UARGS+=(--ffu-cache-share "$FFUCACHESHARE")
  [ -z "${RUSTJOBS:-}" ] || UARGS+=(--rust-build-jobs "$RUSTJOBS")
  [ -z "${FFUTAKESWEEP:-}" ] || UARGS+=(--ffu-take-sweep "$FFUTAKESWEEP")
  [ -z "${FFUFIRSTSWEEP:-}" ] || UARGS+=(--ffu-first-sweep "$FFUFIRSTSWEEP")
  [ -z "${DEADSLOTCACHE:-}" ] || UARGS+=(--dead-slot-cache "$DEADSLOTCACHE")
  [ -z "${FFUTAKEADMISSION:-}" ] || UARGS+=(--ffu-take-admission "$FFUTAKEADMISSION")
  [ -z "${RUNNERTARGETCAP:-}" ] || UARGS+=(--runner-target-cap "$RUNNERTARGETCAP")
  [ -z "${SMALLLEAVINGS:-}" ] || UARGS+=(--small-leavings "$SMALLLEAVINGS")
  [ -z "${PLAYERCACHE:-}" ] || UARGS+=(--player-cache "$PLAYERCACHE")
  [ -z "${MCONFIG:-}" ] || UARGS+=(--machine-config "$MCONFIG")
  [ -z "${MCWRITERS:-}" ] || UARGS+=(--machine-config-writers "$MCWRITERS")
  [ -z "${MSTANDARD:-}" ] || UARGS+=(--machine-standard "$MSTANDARD")
  [ -z "${RUNNERPLACE:-}" ] || UARGS+=(--runner-place "$RUNNERPLACE")
  [ -z "${ILGD:-}" ] || UARGS+=(--integrity-lock-game-data "$ILGD")
  [ -z "${TLABELS:-}" ] || UARGS+=(--transcript-labels "$TLABELS")
  [ -z "${HELPERHEAL:-}" ] || UARGS+=(--helper-heal "$HELPERHEAL")
  [ -z "${READLOG:-}" ] || UARGS+=(--read-log "$READLOG")
  [ -z "${ETMP:-}" ] || UARGS+=(--editor-tmpdir "$ETMP")
  [ -z "${EFENCE:-}" ] || UARGS+=(--editor-fence "$EFENCE")
  [ -z "${WPFENCE:-}" ] || UARGS+=(--worker-pref-fence "$WPFENCE")
  [ -z "${PFENCE:-}" ] || UARGS+=(--path-fence "$PFENCE")
  [ -z "${MFOLDERS:-}" ] || UARGS+=(--medium-agent-folders "$MFOLDERS")
  [ -z "${DTMP:-}" ] || UARGS+=(--daemon-tmpdir "$DTMP")
  # A local checkout given with --source is the daemon code too: no download at all.
  [ -z "$SOURCE" ] || [ -n "$SRCTMP" ] || UARGS+=(--source "$SOURCE")
  "$NODE" "${FLAGS[@]}" "$SOURCE/scripts/worker/worker.ts" "${UARGS[@]}" </dev/null
  exit $?
fi
# --instance (w14, docs/instances.md): a second instance's daemon names its own LaunchAgent unless --service does.
SVC=()
if [ -n "$SERVICE" ]; then SVC=(--service "$SERVICE"); elif [ -z "$INSTANCE" ]; then SVC=(--service com.fffactory.daemon); fi
# w7001 (docs/machine-config.md): a fresh install takes its own fence and machine config switch; enforce writes the
# machine config file's chosen keys into the new daemon.json, only with the fence on.
[ -z "${WFENCE:-}" ] || SVC+=(--worker-fence "$WFENCE")
[ -z "${MCONFIG:-}" ] || SVC+=(--machine-config "$MCONFIG")
[ -z "${MCWRITERS:-}" ] || SVC+=(--machine-config-writers "$MCWRITERS")
[ -z "${MSTANDARD:-}" ] || SVC+=(--machine-standard "$MSTANDARD")
[ -z "${MCFILE:-}" ] || SVC+=(--machine-config-file "$MCFILE")
printf '%s\n' "$CRED" | "$NODE" "${FLAGS[@]}" "$SOURCE/scripts/worker/worker.ts" install --root "$ROOT" --portal-url "$PORTAL" \
  --max-sandboxes "$MAXSB" --max-agents-per-sandbox "$MAXAG" --max-unity "$MAXU" --slots "$SLOTS" ${SVC[@]+"${SVC[@]}"} --repo-url "$REPO" --credential-stdin $EXTRA
