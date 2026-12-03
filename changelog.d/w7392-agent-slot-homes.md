- **A light folder's (`agentN`) own Claude Code home gets its plugins at its first launch** (w7392): with `slotClaudeHome`
  warn or on, a slot home that is not ready is seeded from the Medium agents' folder (`claude-medium`, which only the agent
  tools publish writes and keeps on the shared home's versions): its plugins copied, their paths moved into the home, and
  turned on in its `settings.json`. Before, an `agentN` home was made at its first launch, after the deploy's publish, so its
  agents started in the shared home until the next deploy (BEAST's `agent1`, w7385). The daemon's start now lists, makes
  and seeds the light folders' homes with the sandboxes'. With on, a new light folder's agent starts in its own home at
  once; warn seeds and moves nobody; off makes and seeds nothing (the way back). Every OS. Needs a daemon update.
- **A slot home's `settings.json` is never read or written through a link** (review w7394): the seed, carrySettings and
  the agent tools publish refuse or move aside a `settings.json` that is a link, a second hard link or not a file, write
  each file by a new name ('wx') and rename it in, and the publish takes away a slot's `plugins` that is a link. A worker
  could otherwise plant a link to a fenced file (daemon.json) and have it copied into its home (macOS, Linux).
