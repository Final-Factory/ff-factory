- **The own-temp launcher keeps Windows' own pass-through entry on the worker temp root** (w11505, lothsahn). Setting the
  root's access list dropped an entry for a Windows capability (`S-1-15-3-...:(S,X)`) that beast and LothDesktop carry on
  several worker folders. An entry of that kind that only reads or passes through now stays; one that writes is still
  removed. Docs: worker-fence.md "Own temp folder only".
- The hourly temp audit names Zoom's updater socket (`zeb_def_ipc*`), which it leaves in a Mac's `/tmp` every hour, instead of
  `<other>` (w11505).
