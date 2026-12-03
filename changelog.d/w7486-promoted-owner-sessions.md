- **A member made an owner under owner device enforce loses their unapproved sessions** (w7486, lothsahn, from the
  w7485 review of PR #1825). Under `ownerDeviceApproval` `"enforce"`, the running portal now checks an owner's session
  at each use: one not opened over the tailnet, on a browser not approved, ends (the log line has no name, id or
  cookie). This covers a member promoted by the user CLI, which runs as a process of its own. A failed device check
  refuses that request and keeps the session. Off and advisory change nothing. set_app_config's enforce answer now
  comes from `ownerDeviceApprovalAnswer` (server/devices.ts), with a test of the count it reports. Nothing turns
  enforce on.
