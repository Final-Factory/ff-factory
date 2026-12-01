- **Turning owner device enforce on ends the sessions it would not have let in** (w7474, lothsahn, from the w7472
  review of w7465's PR #1824). Setting `ownerDeviceApproval` to `"enforce"` (set_app_config, or a portal start with
  config.json reading enforce) ends every owner session that was not opened over the tailnet and whose browser is not
  approved, including sessions opened while it was off; set_app_config's answer and the journal say how many (no ids or
  cookies). The device approve/deny/revoke route's checks now live in Auth, with a route test of the 403 an unapproved
  browser gets under enforce. identity.md says the ops worker needs an owner's own words to change the setting.
  Nothing turns enforce on.
