- FFU build slots (w10337): a worker resumed for a free slot now takes it. The daemon put workers still asleep in line before it, so
  m3's two slots stayed empty for an hour with five workers waiting (2026-12-25). A daemon restart no longer costs a sleeping worker its
  place, or refuses takes on `daemon.json`'s old disk line before the portal's settings arrive; and a released slot a take would be
  refused reads `SET ASIDE` or `WAITS FOR DISK`, not `FREE`.
