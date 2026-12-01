- **A member made an owner under owner device enforce loses their unapproved sessions at once** (w7486, lothsahn, from
  the w7485 review of PR #1825). Under `ownerDeviceApproval` `"enforce"`, promoting a member to owner ends that login's
  sessions not opened over the tailnet on a browser not approved, as turning enforce on does (the log has the count
  only). set_app_config's enforce answer now comes from `ownerDeviceApprovalAnswer` (server/devices.ts), with a test
  of the count it reports. Nothing turns enforce on.
