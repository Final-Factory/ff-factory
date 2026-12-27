- **Check-ins that come due together no longer freeze the portal** (w10772): they are delivered in short stretches with the portal
  free between them, in the same order. On 2026-12-24 they were 3.0 s of a 5.4 s freeze.
- **Pages are no longer all dropped at once on a busy portal** (w10772): a page's ping can wait behind the messages being
  compressed for it; a page is judged silent only once its ping has left the portal (for at most a minute).
