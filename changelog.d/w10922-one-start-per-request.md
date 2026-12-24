- **One request is started once** (w10922, lothsahn). On 2026-12-24 auto-dispatch and the dispatcher's `start_agent` put two
  workers on w10842 three seconds apart: each waited for its light folder before it held the request, and the
  `override_duplicate` given for an overlap with other requests also waived "this request already has a worker". Every start
  now holds its request before any slow step and lets go when it ends or fails, `override_duplicate` covers other requests
  only, and a further worker takes `another_worker` with a reason. The refusal names the worker, its place and its state.
- **"No extra runner on biscuit" no longer keeps a request off biscuit** (w10922): a phrase about how a computer is set up
  (runners, slots) bars nothing; "not on BEAST" still does. It had held w10842's timed leg as stuck.
