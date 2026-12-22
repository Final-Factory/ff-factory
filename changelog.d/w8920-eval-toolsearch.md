- **The worker-prompt eval lets ToolSearch run** (w8920). `scripts/promptEval.ts` denied every tool call, ToolSearch
  included, so the model could never load a deferred `mcp__machine__*` tool and scenarios that need one failed on the
  harness, not the brief (seen on the first `ff-eval` run: S1 stopped after a denied `ToolSearch`). ToolSearch now runs
  as it does for a worker; every other call is still recorded and denied.
