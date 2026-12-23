- Each computer now has a limit on light agent folders, its agent cap for light work (20 on LothDesktop, at least 4). Above it
  folders of waiting workers are deleted, two at a time, and only when a check finds nothing in them that a new clone would
  lack and no program running there; such a worker resumes in a new folder, told what to clone. `lightFolderCap` changes the limit or turns it off. A
  folder whose commits are in a merged pull request no longer counts as holding unpushed work (w10659).
