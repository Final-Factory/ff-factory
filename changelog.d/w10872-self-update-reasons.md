- **The cell updater never skips its own update silently** (w10872, ben). It asked the lead portal for its version twice per
  pass; when the first request got no answer and the second did, it updated the cells with its old code and logged nothing
  (BEAST, 2026-12-24). It now asks once per pass, with retries, uses that answer for itself and the cells, and logs the reason
  whenever its own update did not happen. When its git fetch or checkout fails, the cells wait for the next pass; after 6
  such passes in a row they are updated anyway and an ALERT is raised. Docs: instances.md.
