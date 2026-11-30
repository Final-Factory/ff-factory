- **A machine can refuse player launch flags and cap its timed legs' frame rate** (w7026). LothLaptop powered off hard
  each time a timed leg on its integrated GPU (`-force-device-index 1`) started.
  - `playerRefusedArgs` (add_machine and machine_update `player_refused_args`, at most 16 flags; `[]` clears it;
    `portal.playerRefusedArgs` in machine.json) lists flags its players are never started with. The portal refuses a
    timed_run order that names that machine with such a flag, and skips the machine when it places a run. Its daemon
    also refuses to start such a leg, which fails the run (an older portal may still send one).
  - `playerMaxFps` (`player_max_fps`, 30 to 1000; 0 clears it) makes the daemon end every leg's arguments with
    `-ffFeelFps <cap>`. A variant asking for less keeps its own cap. The cap is noted in launch.txt, the contention log and
    summary.tsv.
  - An older daemon ignores both. Docs: machines.md ("Timed runs"), machine-config.md. Tests: `w7026PlayerMaxFps.test.ts`
    (server and machine).
