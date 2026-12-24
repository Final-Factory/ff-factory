- **Updates no longer replace a healthy agent Rust, uv, gh, agy, shellcheck, gitleaks, python or sccache** (w11165). On BEAST and
  LothDesktop, `<root>\tools` had lost Windows' auto-inherit flag, so everything made in it got the same access entries without
  icacls' `(I)` mark; the label check took them for the copy's own and downloaded and swapped the 600 MB toolchain on nearly
  every update. Entries the folder above hands down, and entries that only allow reading, no longer count; a Low label, a
  denying entry or any extra write access still does. A program slow to say its version is asked again with 180 s after the first
  30 s, and the `WARNING` names the time limit or the exit code instead of "says nothing". Rust's swap waits out a held stage
  before it touches the installed copy, puts that copy back on failure, and never runs while a program of that toolchain runs.
  Tests: `agentRust.test.ts`, `agentUvGh.test.ts`, `agentNode.test.ts`.
