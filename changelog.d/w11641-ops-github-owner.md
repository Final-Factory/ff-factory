- **The orchestration worker's GitHub tool says whose token it used** (w11641). Every `ops_github` answer, GitHub error and
  branch-delete log line names the vault entry and its owner, or the GitHub App or portal login that made the call, never the
  token. Docs: ops-worker.md, "Git and GitHub jobs". Needs a portal deploy.
