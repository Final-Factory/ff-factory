- A project cell no longer installs a daemon of its own (add_machine over ssh or `local`, and the offline redeploy): its
  install took the default FFFactoryDaemon task, the hub's, and on 2026-12-10 the Wingman cell re-pointed BEAST's task to
  `%USERPROFILE%\.ff-factory` every 30 minutes, so BEAST's daemon updates refused. A computer comes to a cell from the hub.
  On Windows a portal's install also refuses, and its uninstall leaves, a logon task that runs another install's folder (w8913).
