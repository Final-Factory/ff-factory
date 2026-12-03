- **ffu runners register `ffu`, not `ffu-windows`, and a macOS leg is told by GitHub's own `macOS` label** (w7959,
  lothsahn's FFU test design: a job picks its OS by GitHub's built-in label beside `ffu` or `ffu-gpu`, so the old
  `ffu-windows`, `ffu-linux` and `ffu-macos` labels can be removed from the runners). The runner adoption's LothLaptop
  profile (machine/runnerAdopt.ts) registers `ffu,ffu-gpu`; config.cmd adds self-hosted, Windows and X64 itself. The CI
  wait's away label for ffu (machine/awayRunners.ts) is `macOS` on the m3, in place of `ffu-macos`. Applies to runners
  adopted after the deploy; a registered runner keeps its labels until lothsahn changes them. Tests:
  `runnerAdopt.test.ts`, `awayRunners.test.ts`.
