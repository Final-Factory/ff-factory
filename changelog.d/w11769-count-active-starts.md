- **The open pull request limit no longer keeps places for started requests nobody is working on** (w11769, lothsahn). A
  started request with no pull request holds a place only while its worker works or is about to: not while it waits on
  another request, a date or a person, is paused, or sleeps until a check-in. Requests that share a worker hold one place,
  and one that an open pull request names is not counted twice.
