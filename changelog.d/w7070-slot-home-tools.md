- **A slot Claude home update fills the homes at once** (w5616, after w7070's check on LothDesktop; asked through lothsahn's orchestrator: "Please make
  an update that turns slot_claude_home to warn or on also run the agent-tools publish, so the homes are filled at once
  instead of waiting for the next deploy"): `ops_worker machine_update slot_claude_home warn` or `on` runs the agent tools
  publish after a good update, over the daemon's link (a second `[machine update]` message) or by ssh (the installer's
  tools form, named in the worker's job), on every OS. A tools run that fails is a WARNING and the update stands.
  docs/worker-fence.md "Filled at once".
