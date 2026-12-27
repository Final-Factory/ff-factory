- **The noLoadTests guard finds a worker's script however it is called** (w11053; a worker started about 30 FFU client
  runs on BEAST, whose noLoadTests was on, as `cd /tmp; bash go.sh ...`, and only the script's full path was refused):
  `server/workBarsGuard.ts` mapped `/tmp/x` to the worker's temp folder but not `/tmp` itself, so it did not find the
  script, and a script it could not find passed without a word.
  - A script is now found after `cd`, `pushd` and `env -C`, by `./go.sh`, `. go.sh`, `cat go.sh | bash`, a copy or an edit
    made in the same command, a loop, `xargs`, `cmd /c` and `pwsh -File`, on Windows, macOS and Linux. The same reading
    serves noGpuWork and a refused bench lock.
  - A script that still cannot be read is refused only when the command gives it a client, or flags only the client has.
  - A client held to 60 fps or less (`--vsync off --frame-cap 60`) and a self-paced clip (`--connect <addr> --clip`) are
    no load test, and the refusal names both.
  - Builds and tests wrongly taken for a client launch under noGpuWork pass: script comments, `ffu-ledger`, `ffu-bots` and
    a crate's test program are no window.
  - A cap in a variable counts only when every value the script can give it is a cap; `--frames` is a load test by itself.
  - Python and Node scripts that start a shell script are followed too.
  - One check reads each file once and stops at a bound; a command past the bound is refused with that reason.
