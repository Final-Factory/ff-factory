- **Small related requests can be done as one job** (w11771): one worker and one pull request, each request closing on its
  own `DONE`. FF Factory proposes groups of 2 to 5 small unstarted requests in the same area of one repository; the
  dispatcher confirms, or splits one, with the new `group_work`, before or after the start. Urgent work, crashes, hangs,
  desyncs, a broken main, large requests, different people and anything on hold are never grouped. `placement.grouping` is
  `propose` (the default), `auto` or `off`. The request's row and `list_work` show the group, its members and why.
