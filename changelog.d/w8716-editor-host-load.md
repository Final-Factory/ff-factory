- **A sandbox editor's start is sampled for the machine's load** (w8716, lothsahn; follow-up of w8709). Right after the
  daemon launches a sandbox's Unity editor and sees its process, and when the project has `scripts/host_load.py` (the game
  repo's sampler), it starts `python scripts/host_load.py --watch --interval 5 --max-seconds 1800 --out
  <project>/Logs/host-load-<unity pid>.jsonl --parent-pid <unity pid> --editor-t <seconds since the launch>`, detached and
  unwaited. The script is the project's own, which workers write, so beside a fenced editor it starts through that
  same fence's launcher (Low integrity, Seatbelt or Landlock) and never as the daemon; beside an editor that started
  unfenced it starts as the editor did. The game's editor hook reads that file into the start's record (`Logs/editor-start-phases.jsonl`), so the
  record holds CPU busy %, the run queue and the count of other editors from the editor's first seconds, script compile
  included; the hook alone loads only after the compile whenever the editor assembly is rebuilt. The sampler ends by
  itself: when the record is written, when the editor ends, or after 30 minutes. A project without the script, or a
  machine without Python, starts its editor exactly as before; nothing else about a start changes, and `unity-slot run`
  is unchanged. All three platforms (`python` on Windows, `python3` on macOS and Linux). Code: `machine/hostLoad.ts`,
  `MacUnity.start` in `machine/unity.ts`. Tests: `w8716HostLoad.test.ts`.
