- **The worker guard lets more harmless reads of the daemon's folder through, and its refusals start with what to run instead**
  (w11785, from w11666's count). Now passing: a second read-only command (`ls`, `git log` of the worker's clone), `awk '{print $1}'`
  and `sed -n '1,5p'` as filters, the path in a variable, and `cp <log> "$TMPDIR/"`. Other awk and sed stay refused, since they can
  write files and run commands. Forms that slipped through as reads are now refused: `sort -ro`, `uniq <in> <out>`, `less -o`,
  `rg --pre`, `git grep -O`, a shortened `git --outp`, a sed script joined to `-e`, and PowerShell script blocks and piped listings.
