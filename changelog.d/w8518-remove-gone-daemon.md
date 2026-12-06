- A worker can have its own Windows computer's daemon delete the firewall rules on programs that are gone (w8518, for
  w8483): the worker tool `firewall_remove_gone` runs `worker.ts prompt-rules --remove-gone` as the daemon, which reads
  the install's root.json (BEAST's agent account cannot), and sends back the whole output: the list before and after,
  every removed and kept line. One UAC prompt on the PC's desktop, as before. The CLI now says `cannot read root.json
  (access denied)` there instead of `holds no worker install`.
