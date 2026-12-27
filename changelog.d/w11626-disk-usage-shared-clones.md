- **`disk_usage` says how much of the slot caches is only shared clones on macOS** (w11626): each worker folder's
  `cache/slots/<name>` is a set of APFS clones of the machine's one cache, and du counts every clone in full, so a Mac with 17
  of them read 58.7 GB for 0.31 GB of disk. Their lines, and the lines above them, now read `3.23 GB (3.23 GB of it shared
  clones: takes at most 0 GB)`. Nothing about how the caches are made or cleaned up changes. Needs a deploy of the portal and
  the daemons (docs/disk-usage.md).
