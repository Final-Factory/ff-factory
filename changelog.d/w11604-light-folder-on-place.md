- **Lifting a computer's hold no longer makes a folder for every stopped worker** (w11604, lothsahn). A stopped worker gets a
  new light folder, and the 2.4 GB of caches in it, only when it can start: folders are made one at a time, a start the computer
  refused holds the next folder back, and a folder must fit above the computer's disk warning line. The others wait in the queue
  with the reason, the highest priority first. A worker whose own folder still exists goes back into it as before.
