- **Runner ownership fails closed on an unreadable root.json, still warn-only** (w6861, the review of w6853 in w6860): a
  daemon whose `root.json` is missing, unreadable or malformed no longer counts as the computer's main install, so once
  enforced it would take no hookless runner outside every `ffu-runners` folder; `root.json` is read again every 10
  minutes, so a late Dev Drive ends it by itself. A folder named `ffu-runners` is another instance's only when its parent
  is a worker root (holds a `root.json`). Each daemon now says once in its log what its `root.json` says it is ("names no
  instance: the computer's main install", "names instance <name>", or unreadable). Nothing is enforced yet; the enforce
  step is its own PR. Needs a daemon update.
