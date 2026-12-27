- **A worker that stopped waiting for disk space no longer keeps new FFU work off its computer** (w10337). A worker refused a build slot
  for disk space stays in that computer's line for 30 minutes after it last asked, and the portal counted it all that time: on 2026-12-23
  m3 took no FFU work with four free slots and 47 GB free. Now it counts only while it is still asking (3 minutes), as the slot line itself does.
