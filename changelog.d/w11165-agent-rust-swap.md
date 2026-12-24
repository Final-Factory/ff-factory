- **Updates no longer replace a healthy agent Rust, uv, gh, agy, shellcheck, gitleaks, python or sccache** (w11165). On BEAST and
  LothDesktop, `<root>\tools` had lost Windows' auto-inherit flag, so everything made in it got the same access entries without
  icacls' `(I)` mark; the label check took them for the copy's own and downloaded and swapped the 600 MB toolchain on nearly
  every update. A file or folder that has every entry the folder above hands down is no longer blamed for
  them, or for one more that only allows reading; a Low label, a missing entry, an added deny or extra write access still counts. A Rust, uv, gh, agy, shellcheck or gitleaks slow to say its version is asked again with 180 s after the first
  30 s, and the `WARNING` names the time limit or the exit code instead of "says nothing". Rust's swap waits out a held stage
  before it touches the installed copy, puts that copy back on failure (a stamp that cannot be written included, and one an earlier update left aside), and is not
  made while a program of the installed copy runs, whatever its version. `worker.ts` `exec` now says when it ended a program at its time limit; it answered a bare -1.
  Tests: `agentRust.test.ts`, `agentUvGh.test.ts`, `agentNode.test.ts`.
