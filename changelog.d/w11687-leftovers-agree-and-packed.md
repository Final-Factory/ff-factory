- The clean-up's folder list (`machine_cleanup`, `ff-leftovers check` and `remove`) no longer says DELETE for a closed worker's folder that holds files
  in no repository or files git ignores: it now agrees with the daemon's own pass, and names the file. (w11687)
- What a removed worker, or a wrongly read Git Bash path on Windows, left in a temp folder is archived whole 48 hours after its last write (24 on a low
  disk), then removed. It used to stay for good. The limit of 1 GB stands, and nothing is deleted that was not archived and checked. (w11687)
- Fixed: the daemon put every closed worker's folder back after packing it, because it looked for the folder under the name it had just changed. (w11687)
