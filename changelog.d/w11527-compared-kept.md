- **A light folder's check goes on where the last one ran out of time** (w11527): what comparing a commit with the default branch
  found is kept between checks (`machine/comparedWithTrunk.ts`), for as long as everything it was worked out from is the same in
  the default branch the remote lists now. A folder with hundreds of such commits compared the same ones at every check.
