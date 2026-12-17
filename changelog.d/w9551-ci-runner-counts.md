- **Machines: CI runner counts are a live setting** (w9551, lothsahn: "configurable via a setting you can just adjust ...
  doesn't require a PR"). The `ci_runners` tool sets how many of a machine's installed, GitHub-registered runners of each
  kind (`game`, `ffu`, `ffu-gpu`, `ffu-world`, `other`) run, kept in the machine's record with who and why, and reads back
  each runner's live state (busy, running, suspended, stopped, GitHub online). The daemon applies it on its next pass: a
  scale-down drains through the load gate (a job ends first, nothing deleted or unregistered), a scale-up resumes a
  suspended listener or starts a stopped registered one (Windows). LothLaptop's w8413 ban and w9541's four ffu runners
  are now its code default (`ffu-gpu 2, ffu 2, rest 0`), so nothing changes on deploy. It never creates, registers or
  deletes a GitHub runner.
