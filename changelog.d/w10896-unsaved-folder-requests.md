- **Work left in a finished worker's agent folder gets a request of its own, and the folder goes once it is saved or dropped**
  (w10896; lothsahn: "A folder with work that isn't saved anywhere else should be kept, a worker sent to save that work somewhere
  and get it finished and pushed (or deleted if no longer needed) and then the folder should be deleted once that workitem is
  done"). Such a folder was refused every 6 hours for good. Now the refusal carries a mark of the folder's exact state, and
  FF Factory files one low-priority request on that computer, for the person whose work it was, or tells the worker when its
  request is still open. The same content never gets a second one; one runs per computer and three in all. The folder is
  deleted only when that request's DONE clears it and nothing in it changed since. Logs, build output, emptied checkouts and
  branches whose changes are already in the trunk no longer keep a folder; files outside a repository now do. `folderSaves`
  (`"off"`, `"warn"`, `"on"`; owner-only) is the switch ([docs/machines.md](docs/machines.md), "Light agent folders").
