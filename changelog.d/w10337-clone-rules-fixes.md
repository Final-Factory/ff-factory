- Clean-up (w10337), before its two clone rules go on: a stash that could not be read now keeps a closed worker's clone, and so do
  ignored files no build makes again and commits only a note or a ref of its own holds. A stopped worker's clone stays when its files
  would not come back as they were (LFS pointers, line endings), and a worker whose files could not be put back is told.
