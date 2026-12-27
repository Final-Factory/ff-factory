- **A daemon says when another one runs from its folder** (w11567, step 1c): it takes a lock of the operating system as it starts.
  It only reports: a daemon that finds the lock held logs who took it last and starts all the same. `FF_FOLDER_LOCK=off` turns it off.
