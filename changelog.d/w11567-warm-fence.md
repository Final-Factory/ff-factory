- A message to a worker of a fenced project no longer holds its computer's worker program while the fence starts: the program
  behind the fence is started first, off the event loop. On LothDesktop that wait was 6 s (w11567).
- A tool whose version check gave no answer within 15 s is shown as not read instead of failed, and is asked again after
  3 minutes instead of an hour (w11567).
