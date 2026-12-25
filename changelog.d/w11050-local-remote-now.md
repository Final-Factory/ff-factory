- Clean-up (w11050): a remote that is a folder on the same computer is now asked what it holds, at the moment a clone is judged. Its
  old tracking refs proved a commit that the folder had dropped since, or that another folder had held before `origin` was pointed
  elsewhere, GitHub included, and so did the tracking refs of a remote no longer in the config. A folder without the history before
  its tips, or a damaged bundle, proves nothing it lacks. A commit under any other ref (`refs/wip/x`) keeps its clone too, unless a
  remote has it. Network remotes count as before. The rescue of closed workers' clones removes a clone only after it pushed something.
