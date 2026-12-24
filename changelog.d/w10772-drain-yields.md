- **Delivering waiting messages no longer freezes the portal** (w10772): when a computer dropped its link or many agents stopped at
  once, the portal went through every waiting message in one go and held its main thread for up to 19.8 s (2026-12-23). It now works
  in stretches of about 100 ms and gives the event loop back in between. The same messages go, in the same order; what changed
  between two stretches is read again.
- **A page is dropped at its second unanswered ping in a row, not the first** (w10772): all four open pages were dropped at once
  after two freezes within one ping interval. A page that is really gone is now dropped 15 s later.
