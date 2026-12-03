- **A batch Unity under a worker's own HOME licenses, and stops writing the person's ~/Library** (w7441, found in w7428 on
  m5): each worker home gets links to the person's Unity license files (macOS `Library/Unity/licenses`, Linux
  `.config/unity3d/Unity/licenses`), so a batch build no longer quits "No valid Unity Editor license found". On a Mac,
  unity-slot's children under a moved HOME also get `CFFIXED_USER_HOME` there, which ends the "attempt to write a readonly
  database" lines (Unity's CoreBusinessMetrics.db, refused by the write fence in the person's Library).
