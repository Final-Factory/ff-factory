- Clean-up of light agent folders asks GitHub whether a branch or pull request holds a commit, so work saved below a branch's tip no
  longer keeps a shallow clone's folder. Its checks no longer download history into the clone or leave packs behind. When GitHub
  cannot be asked, the folder stays and the reason says so. (w11250)
