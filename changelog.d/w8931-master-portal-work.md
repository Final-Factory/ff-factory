- The All projects chat can now get portal-wide work done (w8931). A message about FF Factory itself goes to the hub's
  orchestrator for an owner. That orchestrator files it with repo Final-Factory/ff-factory and relays its workers' updates
  back into the chat. `request_work` now refuses portal-wide work for anyone who is not an owner of Final Factory or the
  admin, and refuses it in every project cell (docs/master-view.md §11).
