- **The clean-up keeps a clone whose other branches or tags hold unpushed commits** (w10337): it counted only the checked-out
  branch, so the clone of a worker whose requests all closed could go with the commits of a branch it had switched away
  from. The kept clone's line names that branch or tag; a branch whose pull request merged still holds nothing back. These
  checks also no longer download from GitHub in a partial clone.
