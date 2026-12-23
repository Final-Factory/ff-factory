- **`ci_runners` takes a count sent as text** (w9551): the orchestrator's MCP client sent `count` as `"1"`, and the
  number-or-word schema refused every number ("expected number, received string"). A whole number as text (`"0"`, `"1"`)
  and `all`/`default` in any case are now taken; anything else is still refused.
