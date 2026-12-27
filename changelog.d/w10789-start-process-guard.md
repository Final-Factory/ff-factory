- **The noLoadTests guard reads PowerShell launches** (w10789; worker 84f1148a ran the FFU client uncapped on BEAST twice
  while its noLoadTests was on): `server/workBarsGuard.ts` did not follow PowerShell variables, so `& $script -Exe $exe`
  on a .ps1 that calls Start-Process, and an inline `Start-Process -FilePath $exe -ArgumentList @("--vsync","off")`,
  named no program and passed.
  - A command is now read with its variables, script parameters, splats, argument lists and nested shells
    (`powershell -Command`, `cmd /c`, `bash -c`, Python and Node launches) filled in. `--frame-cap off` counts as
    uncapped, and so does a `--vsync`, `--frame-cap` or `--seconds` value the guard cannot work out.
  - The rule covers every provider's shell tool: Claude Code's Bash, PowerShell and Monitor, Gemini's `run_command` and
    Codex's shell tools (`shellCommandOf`).
  - Text that is only stored (a commit message, a script written but not run) no longer counts as a launch. Builds, tests
    and functional headless client runs stay allowed.
