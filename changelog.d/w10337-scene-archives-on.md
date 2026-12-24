- **Old Unity scene archives go by themselves when a computer runs low on space** (w10337): the rule from w10378 only listed
  them. It now removes the ones a sandbox's last player build does not name, oldest first, until there is room again. Way back:
  `machines.cleanup.staleOutput.sceneArchives` set to `warn` (list only) or `off`, which also stops a
  clean-up that is already removing them.
