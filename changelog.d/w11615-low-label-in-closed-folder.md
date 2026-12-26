- **Windows read fence: a file with a Low label of its own inside a closed folder is closed too (w11615).** A folder's
  No-Read-Up label does not reach a file that carries its own label, and a Low process's file keeps its Low label when it is
  moved in, so with the read fence on, every Low worker could still read and rewrite such a file in the daemon's or a secrets
  folder, and nothing said so. The walk after the labels now raises it to Medium with No-Read-Up and logs its old label,
  owner and times. What `workerIntegrityAllow` names, and the folders given back to workers, stay as they were.
