- **Machines:** the slot caches' upkeep (w8088) no longer prunes every idle slot's uv clone again after each daemon restart,
  because the last prune's time is now kept in `.ff-uv-pruned` in the slot folder. A slot is never refreshed while its uv
  clone is being pruned, and seed folders are made one level at a time, so nothing is ever created through a link planted
  under `cache/` (w8144).
