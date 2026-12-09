- **One portal, many projects (w8913):** before the first project cell runs, the hub tells each cell the address a
  request really came from (signed), cuts off a project socket whose login session expired and a running MCP call whose
  access was taken away, and stops re-reading its user and project files from disk on every proxied request.
