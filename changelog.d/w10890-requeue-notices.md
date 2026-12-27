- **`ci_hold requeue` no longer refuses a wait over FF Factory's own notices** (w10890): a system notice the worker answered with
  the same "blocked on CI" line does not count; a person's or an orchestrator's message does, also while it waits undelivered.
