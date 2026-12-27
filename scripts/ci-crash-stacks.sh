#!/bin/bash
# w11658: what a process that crashed in CI's Linux unit tests was doing. A test file whose node dies of a signal says nothing
# itself: the job read "test failed" and nothing else, and the runner's own crash handler dropped the core.
#   ci-crash-stacks.sh on <folder>    from here on each crash leaves its core in <folder> (the caller also needs `ulimit -c unlimited`)
#   ci-crash-stacks.sh show <folder>  prints each core's native stack
# Only the stacks are printed. A core is the process's whole memory and this repository's CI is public: never upload one.
set -u
dir=${2:?a folder for the cores}
case ${1:-} in
  on)
    mkdir -p "$dir"
    sudo sysctl -q -w "kernel.core_pattern=$dir/core.%p.sig%s.%E"
    ;;
  show)
    shopt -s nullglob
    cores=("$dir"/core.*)
    echo "${#cores[@]} crashed process(es) left a core"
    [ ${#cores[@]} -gt 0 ] || exit 0
    # The program is in the name, its path with ! for /. Tests crash small helpers too: every one is counted, node's come first.
    nodes=() others=()
    for c in "${cores[@]}"; do case $c in *'!node') nodes+=("$c") ;; *) others+=("$c") ;; esac; done
    for c in "${cores[@]}"; do c=${c##*/core.}; c=${c#*.}; echo "${c//!//}"; done | sort | uniq -c | sort -rn | head -20
    [ ${#nodes[@]} -le 6 ] || echo "only the first 6 of ${#nodes[@]} node crashes are shown"
    log=$(mktemp)
    if ! command -v gdb >/dev/null; then
      { sudo apt-get update -q && sudo apt-get install -y -q gdb; } >"$log" 2>&1 || { echo "gdb could not be installed, so no stacks:"; tail -5 "$log"; exit 0; }
    fi
    for c in "${nodes[@]:0:6}" "${others[@]:0:2}"; do
      name=${c##*/}
      exe=${name#core.*.sig*.}
      echo "== ${name//!//} (core.<pid>.sig<signal>.<program>)"
      # Function names only: no arguments, no locals, no command line.
      timeout 100 gdb -batch -nx -iex 'set debuginfod enabled off' -ex 'set print frame-arguments none' -ex 'bt 40' -ex 'info threads' "${exe//!//}" "$c" >"$log" 2>&1
      grep -E '^(#[0-9]|\*? +[0-9]+ +(Thread|LWP))' "$log" | cut -c1-300 || true
      grep -qE '^#[0-9]' "$log" || { echo "gdb gave no stack:"; tail -5 "$log" | cut -c1-300; }
    done
    ;;
  *) echo "usage: $0 on|show <folder>" >&2; exit 2 ;;
esac
