- **Owner device enforce: a damaged devices file keeps sessions, and an ended session closes its open pages** (w7497,
  lothsahn, from the w7492 review of PR #1827). If data/devices.json existed but neither it nor a saved copy can be
  read, the enforce check at use now refuses that request and keeps the session, instead of reading the damage as "no
  browser approved" and ending it. A tailnet sign-in or a set-password link still works and writes a new file. When a
  session ends (the enforce check or sweeps, a logout, a password change, a revoked browser), the page and live-view
  sockets opened with it now close at once. Before, a page stayed connected and kept getting state, owner-scope state
  after a promotion, until its next HTTP request. Nothing changes the ownerDeviceApproval setting.
