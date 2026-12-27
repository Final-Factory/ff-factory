- **One rule for every large file nothing uses, 30 days, and all transcript text is kept** (w11647, docs/retention.md). Chat pictures,
  review pictures and videos, report pictures, attachments and voice recordings now follow `retention.days` (30) in every portal, in place
  of 14 days for some, 30 for others and nothing for the rest. A file stays while an open, blocked or stalled request, a question card, an
  unfinished worker, a timer, a standing agent or saved memory points at it, and whenever that cannot be told. **It only lists**: each
  portal logs what would go, by place and age, and deletes nothing until `retention.delete` is `true`; then a batch of 250 MB an hour,
  oldest first, each file logged. A portal's own `hostGuard.cleanup.mediaDays` and `attachments.retentionDays` still win. A removed file
  leaves its name and date where it was. No default deletes chat text any more: `dataGuard.deleteChats` is `false`, a removed session keeps
  its text, a computer keeps an agent's output until the portal has it all, and Claude Code's own 30-day clean-up is set to 3650. Needs a
  portal deploy; the computers' part comes with their next update.
