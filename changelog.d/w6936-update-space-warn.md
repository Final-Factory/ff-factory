- **A daemon update is no longer refused for space at the root when it keeps the clone** (w6936; LothDesktop's updates to
  2c08ba7b and 739c1cdb were refused with 17 GB free on V:). The preflight's 20 GB floor is for a new install, which clones
  about 11 GB; an update of a root that has its clone fetches nothing into it and only replaces the daemon's code. Such an
  update now prints a WARNING below 20 GB free at the root, and another below 2 GB free where the daemon's code goes, and goes
  ahead. A new install, a reinstall and an update with no clone are still refused below 20 GB. Warn-only: an update that runs
  short still puts the old daemon back by itself.
