- **Waiting workers' folders above a computer's limit can go sooner** (w10897, lothsahn). A light agent folder was kept while
  its worker's idle process ran or a message to it waited for an agent place, so computers stayed far above their folder
  limit. The new `lightFolderCap.early` setting frees those too; it starts as `"warn"`, which only journals what would go.
  A worker whose folder went now gets its next one only once an agent place is free. Docs: docs/machines.md.
