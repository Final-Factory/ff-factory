- **Every session starts and resumes on the latest version of its model** (w11694). A session recorded the full id its
  process reported (`claude-opus-5-5`) over the alias it was asked for (`opus`), and every later start passed that id
  again, so a worker resumed after a new version came out stayed on the old one. It now keeps the alias, and an older
  daemon's report no longer replaces it. The saved sessions go back to aliases once, at the portal's first start with
  this change, and move at their next start; none is stopped for it. A version a person named by its id is kept.
