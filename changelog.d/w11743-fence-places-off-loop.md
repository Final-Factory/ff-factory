- **The project fence's path checks no longer hold the daemon on a busy disk** (w11743, lothsahn). Every git start, every file
  call by path and every ask of a check thread asked for the fence's launcher, and that named the runs' folders by their real
  names anew each time: a few dozen `realpath`s in a row on the main thread. On BEAST, its disk busy, that held Wingman's
  daemon for 36.8 s and 11.3 s (0.2 s of it CPU). The places are now remembered and looked at again every ten seconds off the
  event loop (`machine/diskLook.ts`), and a file call that answers later (`fs.promises`, a callback) asks where its own path
  leads off the loop too, still anew each time. What is refused stays refused; a junction a Low run made at the name of a
  tool Windows keeps Medium, which `lstat` calls a plain folder, no longer takes the run folder it leads to out of the fence.
