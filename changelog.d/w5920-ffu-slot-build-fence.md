- **A worker with no ffu slot is refused a cargo build of ffu outside the slots** (w5920, the enforce step after w5885's
  warn-only note, #1299; lothsahn: "Update instructions so workers block on those slots instead of doing builds in temp
  directories"). The refusal tells it to run `ffu-slot take --wait 9 --branch <b>` or set a wake_me check-in. The w4258
  guard's "a worker with no slot still builds in its temp folder" fallback is gone, and that guard no longer guesses "ffu" from a path's letters. The matcher now reads cargo only in a
  command's place and only on ffu, so a grep pattern, a heredoc's text or another Rust project is neither noted nor refused.
  Left alone: machines with no ffu-sandboxes folder or no ffu-slot command, and agents outside the worker fences.
  Recovery switch: config `ffuSlotFence` `"warn"` (owner key; reaches each worker at its next turn). Docs: ffu-sandboxes.md.
