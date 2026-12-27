- **A worker's temp folder is erased about 30 minutes after it says DONE, with no check for unpushed work** (lothsahn's w11194): its
  instructions and `ff-leftovers` tell it to push first. The check stays for workers that crashed, were cancelled, moved or closed by somebody
  else, for those started before the instruction, and for agent work folders. A folder that another clone borrows from or a process uses still stays.
