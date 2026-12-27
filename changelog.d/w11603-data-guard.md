- **Old chats are kept while a project moves, and the data guard's limits are settable live** (w11603, lothsahn). For 14 days after the
  last step of a project's move the guard deletes no chats and no pictures, in both portals. `set_app_config` takes `dataGuard.deleteChats`
  (false keeps every chat), `retainDays`, `pruneAtUsedPercent` and `movePauseDays`, from the next pass on. Its log line counts chats and
  pictures, `data/data-guard-deleted.jsonl` names each, and a picture that an open request, a waiting card or an orchestrator's chat still
  names stays when its chat goes. Docs: spend.md.
