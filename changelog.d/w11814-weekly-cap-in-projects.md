- **A Claude account's weekly cap set on the main portal now holds in every project the account is lent to** (w11814; lothsahn:
  "Set my Claude account to max out at 95%"): `vault.pool.weeklyCapPercent` is sent to each project with the account's state, and a
  change or a clear arrives within about 15 s, with no restart. A project's own cap still works, and the lower of the two holds.
  A project keeps the last caps it was sent while the main portal is away. system_status in a project shows the cap and that the
  main portal set it. A project on an older release ignores it until it is updated (docs/vault.md section 17).
