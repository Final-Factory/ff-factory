- **Machines:** the per-slot tool caches (`<root>/cache/slots`) now stay bounded on Windows, macOS and Linux (w8088). The
  daemon's 10-minute slot caches tick does three things:
  - It removes the folder of each sandbox the pool no longer lists and whose folder is no longer on disk, once nothing in it
    has changed for 24 h, after merging its new entries back into the seeds. It never removes a link or anything through
    one, and it runs with `sharedLock` off too.
    On 2026-12-04, LothDesktop held 29 such folders, 135 GB by file sizes.
  - It runs `uv cache prune` once a day on the uv clone of each idle listed slot. This removes unreferenced entries and uv's
    cached tool and script environments, which are rebuilt from local wheels: 3.1 of 4.0 GB on a measured clone.
  - It keeps the pip, npm, nuget and upm seeds under 5 GB each, removing their oldest entries that are more than 30 days old.
    A Playwright seed over 5 GB is only reported.
