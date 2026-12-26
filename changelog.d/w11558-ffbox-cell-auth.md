- **FFBox connects to Final Factory's own portal again** (w11558, lothsahn). The split left that portal's config naming the
  main portal's connector hash file, which it cannot see, so every connection was refused as "bad or missing token". The
  portal's start now points the config at its own copy, and drops the main portal's `hostDiskPaths` (it measured an empty
  in-memory folder instead of its data disk); config.json as it was stays in its secrets folder. The split writes the right
  paths and the join puts them back. A missing or unreadable hash file is now logged as that, FFBox's status says why it was
  last refused, and the main portal says "moved to Final Factory's portal".
