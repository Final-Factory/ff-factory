- **A test of two portals on one computer, on macOS, Windows and Linux** (w11552): the computer's own daemon with the main
  portal, and a project's daemon with a portal of its own, both real, on one scratch folder with made-up workers. It checks
  that neither portal's clean-up, leftover sweep, build slots, cached builds, CI jobs, sandboxes, limits, holds, disconnect
  or disk care touches the other's workers. Cases that do not hold yet are shown as "todo", each with what it waits for; no
  computer is connected while there is one. The steps for the first real computer are in
  docs/two-portals-first-connection.md.
