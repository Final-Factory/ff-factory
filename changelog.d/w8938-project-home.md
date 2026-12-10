- **A project's home page offers its own first lines, not the game's** (w8938: "Final Factory is just one of the
  projects"). Every project's empty orchestrator chat showed Final Factory's chips ("Start work on spec 098", "Play the
  tutorial single-player and log the bugs", "Read the Discord forums and find bugs") and its Timers dialog gave the game's
  standing job ("check FFBox for new desync PRs every hour"), unless the project's config named chips of its own, and a
  project the hub creates names none. Now a project other than Final Factory with no lines of its own gets four that any
  project can answer ("What's running, and what needs me?", "What changed since yesterday?", "What should I look at
  first?", "What can you do here?") and a neutral example ("tell me every morning at 9 what changed overnight"). Final
  Factory's page is unchanged. Config `project.suggestions` still wins, and the new `project.timerExample` sets the Timers
  example the same way. The rule goes by the project's name, as the product's name does, and the page applies it, so a
  project whose own server is older than the page gets it too. Docs: project.md. Tests: `project.test.ts`,
  `e2e/projectHome.spec.ts`.
