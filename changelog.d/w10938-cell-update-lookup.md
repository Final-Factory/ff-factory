- **A project cell finds its updater at any folder depth** (w10938, ben). After a deploy the lead asks each cell to update
  itself. Audiology Demo, one folder deeper than the other cells on BEAST, answered 404 on new code, and the lead's log blamed
  old code. A cell now searches every folder above it for the list that names it, and asks Windows' Task Scheduler only when
  there is none, without blocking its portal. A failed search answers 503 with the reason, logged by the cell and the lead.
  Docs: instances.md.
