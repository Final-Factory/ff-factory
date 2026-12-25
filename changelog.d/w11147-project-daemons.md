- **The daemons of other projects look for their abandoned git programs too** (w11147). The search ran only where the leftover
  reaper is on, and project daemons (Math Factory's among them, where the programs were found) run with it off, while their log said
  the search was on. It now runs in every daemon with an install folder, and the start line says when one does not look.
