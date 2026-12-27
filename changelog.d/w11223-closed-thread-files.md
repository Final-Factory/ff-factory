- **`fetch_discord_thread_files` also fetches the files of old closed bug threads** (w11223, lothsahn). FFBox stored only the
  threads it has read since August 2026, so the saves in older closed ones answered `not_found`. FFBox now lists and downloads
  those from Discord itself, for the bug channels it watches only, with the same size caps and SHA-256 check; a deleted thread
  and a Discord rate limit each say so. Orchestrators get the same through `ffbox_activity` `thread_files` and `thread_file`.
