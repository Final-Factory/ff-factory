- **Macs and Linux PCs run the same helper check as Windows** (w6913, lothsahn: "run the same check on Mac and Linux"). The
  daemon's hello and every update read the slot config (`~/.config/finalfactory/player-slots.json`) and the portal's ssh key
  where an sshd already answers, from the machine itself, as `install.slotFile` and `install.portalSsh`; list_machines says
  `helpers off the baseline (w6913): ...` when one is off. Nothing turns Remote Login or sshd on. Docs: worker-install.md
  "The helper baseline", machines.md. Tests: `machine/helperBaseline.test.ts`.
