- **The freeze watch's tests count only the freeze they make** (w6888, found in w6885's run B). On a loaded BEAST the test process
  froze again for over 1 s just after its own 3 s busy wait (its read of the log came 1 s late), and the watch rightly logged that
  second freeze as its own line, which the test counted as a repeat of the first. Both counting tests now take only the lines whose
  last beat came before their busy wait ended.
