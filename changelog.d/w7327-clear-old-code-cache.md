- **A baseline runner from before w7275 N5 can now be replaced** (w7327). It kept the archive's links in its code cache
  (`code\<sha>\AGENTS.md`), which the install step's folder check refuses, so every update stopped there (LothDesktop,
  2026-12-01). The install step now empties that cache first, only from a folder locked as the runner demands, removing
  links as links and never following one; the runner fetches main again.
