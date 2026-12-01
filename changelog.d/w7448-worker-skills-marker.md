- **An isolated worker's own home names the ff-agents checkout for publish-skills** (w7448). With daemon.json
  `workerIsolation` `home` (w7343), a sandbox worker's HOME is `<root>/home/workers/<sandbox>`, but the agent tools
  publish writes `~/.claude/final-factory-agents-checkout` only under the daemon's own HOME, so every isolated worker
  found no marker and publish-skills stopped (w7431 on LothDesktop slot4, 2026-12-01). The agent host now writes the
  marker in each worker home at launch, naming FF Factory's lasting checkout (`<root>/tools-medium/final-factory-agents`),
  and only while that checkout exists.
