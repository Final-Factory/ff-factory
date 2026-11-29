- **A Claude Code home per sandbox slot, warn first** (w5616, stage 3 of w5544; lothsahn: "Give each sandbox slot its own
  Claude Code home; transcripts stay where the portal reads…"): `daemon.json` `slotClaudeHome` (`ops_worker machine_update
  slot_claude_home`, every OS). `warn` makes `<root>/claude/ff-slots/<slot>` for each sandbox, its `projects` a link
  (a junction on Windows) to the shared transcripts, and the agent tools publish installs the plugins there; `on` starts each sandbox agent in its
  slot's home once that is on the shared home's plugin versions. Off by default. docs/worker-fence.md "Per-slot Claude Code
  home".
