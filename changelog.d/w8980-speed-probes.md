- **Speed probes for the live portal** (w8980): `fffctl user probe --browser speed-load | speed-tabs | speed-chat` time,
  as the probe login (a member, or the owner with `--owner`), at desktop and phone sizes, 10 runs each: All projects'
  first load cold and warm (with each project's first /for-me and the reload's layout shift), a click on each project tab,
  opening Portal settings, and in the All projects chat Send to the message on screen and to the answer. Each prints a
  `measured:` line with its median and worst. Reads only; needs a portal deploy.
