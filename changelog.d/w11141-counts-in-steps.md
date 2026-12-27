- **The first waiting counts after a restart no longer hold the portal in one piece** (w11141): the first page to connect had
  every request's state worked out twice in one go. The portal now serves others between the two reads, and pages that ask
  at the same moment share one. The counts are the same.
