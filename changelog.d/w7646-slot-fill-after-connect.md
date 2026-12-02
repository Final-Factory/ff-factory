- **The slot Claude homes' fill now waits for the daemon's first link to the portal** (w7646). After #1842 deployed, the
  fill started beside the daemon's start steps on BEAST (2026-12-02), and its four children slowed the start steps that are
  still synchronous: the pinned python's SHA-256 check of 3786 files went from 1.7 s to 17.5 s and 30 s, and the link to the
  portal opened 21-34 s after the start instead of about 5 s (one handshake timed out). The fill now starts 10 s after the
  first link opens, or 2 minutes after the start when none does. Every OS.
