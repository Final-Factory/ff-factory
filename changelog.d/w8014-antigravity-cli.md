- **Google's Antigravity CLI (`agy`) on every worker machine** (w8014, ben: "and setup antigravity cli's on all machines
  too"). The installer and every update place Google's release build of agy 1.5.23 (github.com/google-antigravity/antigravity-cli),
  hash-checked like the pinned gh: `<root>/daemon/agy-1.5.23/bin/agy` on Mac and Linux (tools.sh), `<root>\tools\agy\bin\agy.exe`
  on Windows (agentUvGh.ts). Its folder goes on agents' PATH after the gh's and the read fence gives it back to workers; the
  daemon never runs it and no agent is routed to it. Sign-in is per user (`~/.gemini/antigravity-cli`) and not part of this.
  Docs: worker-install.md. Tests: tools.test.ts, agentUvGh.test.ts, sharedCaches.test.ts.
