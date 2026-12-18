- **LothDesktop's ffu runners take ffu CPU jobs too** (w9800, lothsahn). `ffu-lothdesktop-1` (runner id 44827) and `-2`
  (44883) carry `ffu` beside `ffu-gpu`, like `ffu-biscuit` and `ffu-lothlaptop-1/-2`. Before, the installer told anyone
  re-registering them to give them `ffu-gpu` alone (w7292). The label is set at registration: ffu's
  `tools/ci-runners/install-ffu-runner.ps1` and its `docs/ci-runners.md` now say `ffu,ffu-gpu` for LothDesktop (ffu#2735).
  Only an org admin can add the label to the registered runners on GitHub. FF Factory changes nothing else: the CI
  queue's pool (server/ciQueue.ts `poolOf`) counts any online runner that carries the labels a job asks for, and
  `ci_runners` still counts a runner with both labels as kind `ffu-gpu` (shared/ciRunnerCounts.ts). Docs:
  docs/unity-lifecycle.md.
