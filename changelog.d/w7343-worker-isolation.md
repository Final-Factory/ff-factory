- **Sandbox workers can stop reading the person's profile for their configs** (w7343, from r411's LothDesktop read-log
  tally). A new `daemon.json` `workerIsolation` switch is off by default. Its parts, each on its own:
  - `configs`: a generated gitconfig (the portal's identity, safe.directory, LFS), an empty `.npmrc` and a gh folder under
    `<root>/home/workers/<sandbox>`, plus `GIT_CEILING_DIRECTORIES` at the root, the system temp variable at the
    worker's own temp folder, MSVC telemetry off, and temp folders for stdio MCP servers.
  - `home`: HOME and USERPROFILE moved there, so netrc lookups stop. Rustup, pyenv, nvm and uv pythons stay pinned. A
    launch with no commit identity keeps its HOME.
  - `path`: the profile's PATH entries go last.

  Values: `off`, `configs`, `home`, `path`, `configs+path`, `home+path`. Set it with `machine_update worker_isolation`,
  `install.ps1 -WorkerIsolation` or `install.sh --worker-isolation`.

  The Grep and Glob tools now refuse searches into any home folder's AppData, Library, .config, .local and .cache. The
  game's data, its crash reports, a Steam install's games and Unity's logs stay searchable.

  The ffu runner move tests no longer probe `C:\Users\rydin\ffu-runner` on the machine running them.

  Docs: worker-fence.md ("A worker's own home and configs"). Tests: `workerIsolation.test.ts`,
  `wholeDiskSearch.test.ts`, `w7019RunnerMove.test.ts`.

  The root lockfile moves cross-spawn (under the MCP SDK) from 7.0.6 to 7.1.2 for the advisory GHSA-ghv9-86vm-4v8m,
  which the CI audit gate began to fail on.
