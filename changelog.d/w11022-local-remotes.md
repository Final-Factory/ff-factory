- Clean-up (w11022): a remote that is a folder inside the one being removed no longer proves that work is pushed. A clone and a
  bare copy of it in one temp folder vouched for each other, and both went with the only copy of a commit. A remote outside
  that folder still counts, unless it leads back into it. A clone of a clone still goes once the outer remote has its commits. A
  local remote whose folder is gone proves nothing either. The sweep of a stopped session's own folder now sees clones at any
  depth, and bare ones.
