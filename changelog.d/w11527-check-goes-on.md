- **A light agent folder's check goes on where the last one stopped** (w11527, lothsahn). In a clone with hundreds of branches its
  remote no longer lists (the bare `ffu.git` of lothdesktop's agent9) every check ran out of its 5 minutes. What the comparison with the default
  branch found is now remembered in the daemon's `compared-with-trunk.txt`, and used again only while git shows that the comparison would have the
  same input; a change the default branch took back is compared anew. Which refs hold a commit is read once, not with one
  `git for-each-ref --contains` for each commit, about 3 s each there. Docs: machines.md.
