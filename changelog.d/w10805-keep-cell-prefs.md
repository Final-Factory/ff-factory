- **A pool or model list set on one project's portal is no longer wiped by the hub** (w10805). Since #2488 the hub's push of
  people's preferences replaced the whole set on each project cell, so a pool set only there (a member billed to the owner's
  pool) was erased and that member's messages were refused with "no Claude token in the vault". A preference now moves only
  when it changed or was cleared on the hub; one set on the cell stays, through resends, restarts and updates. Values already
  erased are not restored: set them again after the update. Needs a portal deploy.
