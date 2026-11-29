- **CI's unit-test shards no longer outrun the watchdog behind one long test file** (w7031). `server/supervisorWin.test.ts`
  ran 22 real-PowerShell tests one after another, about 244 s on Linux and 260-310 s on Windows, and node starts the files
  in sorted order, so it ended each run: Linux shard 1 reached 591 s of its 600 s when it passed and hit the 10 min
  watchdog in run 46284224327; seven Windows runs on 2026-11-29 01:03-01:51Z hit the 9 min one with it still running. It is
  now three files (`supervisorWin`, `supervisorWinHold`, `supervisorWinReboot`, about 75-85 s each) on a shared rig
  (`server/supervisorWinRig.ts`); the Linux job fails on a file over 150 s; and the watchdog counts a file whose process
  has ended apart from the ones still running, where it listed every later file as stuck. Tests: test-watchdog,
  test-file-times, supervisorWin*. Docs: CONTRIBUTING.md.
