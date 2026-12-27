- **The orchestration worker's GitHub jobs run on the vault, not on a computer's own login** (w11641, lothsahn: "We should only
  use GitHub from the vault"). Its new tool `ops_github` makes the call in the portal on the vault token of the person the job is
  for: REST reads of the organisation's repositories, and deleting one feature branch (protected and release branches stay
  refused, and every branch in a read-only job). The token never reaches the worker's shell. `gh` on m3 or biscuit over ssh is
  refused now, except `gh auth status`; no computer is signed out. Docs: ops-worker.md, "Git and GitHub jobs". Needs a portal deploy.
