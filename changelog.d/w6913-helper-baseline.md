- **Every Windows worker says where it is off the installer's helper baseline, read from the machine** (w6913, warn only;
  lothsahn: "THere should be one installer that does all the things and it just works"). The firewall rules (the agent
  node tailnet only), the player-slot config and whether an sshd runs are read unelevated from the machine, not from
  root.json (the portal's key itself is root.json's record; only a positive read is ok, anything else `unread`; the hello
  waits at most 15 s for it, else says `pending`): the daemon's hello reports them as `install.*` baseline flags (list_machines: `helpers off
  the baseline ...`, and the drift check compares them across the Windows machines), and every update, tools run, fresh
  install and join prints `WARNING: helper baseline (w6913, warn only): ...`. Nothing is changed. daemon.json `helperHeal`
  (`machine_update helper_heal off|warn|on`): warn by default, off silences it, on is the heal, not built yet (runs as
  warn). Docs: worker-install.md "The helper baseline", machines.md. Tests: `machine/helperBaseline.test.ts`.
