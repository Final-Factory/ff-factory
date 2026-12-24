- Clean-up (w11050): a remote that is a folder on the same computer is now asked what it holds, at the moment a clone is judged. Its
  old tracking refs proved a commit that the folder had dropped since, or that another folder had held before `origin` was pointed
  elsewhere, and so did the tracking refs of a remote no longer in the config. A commit under any other ref (`refs/wip/x`) keeps its
  clone too, unless a remote has it. Network remotes count as before. A repository with many clones as its remotes is judged faster:
  their configs are read once a minute, not once for each clone.
