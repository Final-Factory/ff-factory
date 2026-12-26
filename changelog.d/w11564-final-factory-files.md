- **Final Factory's chat pictures and attachments can move to its own portal** (w11564, lothsahn). The split left them in the
  main portal, whose clean-up went on deleting them. New: `fffctl migrate-h4 check-files` counts what Final Factory's chats,
  requests and reports name and where each file is, and with `--removed` names what the main portal's clean-up removed since
  the split; `copy-files --by <login>` copies them while both portals run, each
  checked by its SHA-256 and never over a file there, after Final Factory's portal has stopped its own clean-up of them;
  `undo-copy-files --by <login>` takes the copies back and puts those settings back. A later split
  copies them itself, and a rollback counts a file both portals have as one. A rollback also no longer drops the main
  portal's attachment records when its index had not changed since the split. Runbook: docs/multi-project.md.
