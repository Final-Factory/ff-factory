- **The orchestration worker runs on Claude Code or on Gemini (the Antigravity CLI), inside the same sandbox** (w11734, lothsahn: "The
  portal should be able to use either ai harness interchangeably"). Each job follows the Account pool and Workers models of the
  person it is for: a Claude-only pool runs Claude, a Gemini-only pool runs Gemini, and one with both follows the list. The
  `fff-ops` account, unit, disk, network list, wrappers and command guard are the same for both. The Google sign-in stays in the
  portal: the sandbox gets placeholders and a proxy that serves only what agy needs. Someone on Auto may now see jobs run on
  Gemini, as their workers do; config `agentProvider.ops: "claude"` puts Claude first. A VM where agy is not installed stays on
  Claude. On every runtime, the guards now see the path of agy's file tools. Needs a portal deploy. Docs: ops-worker.md.
