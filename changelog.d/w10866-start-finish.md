- Starting a worker on ffu files that other requests edit too no longer freezes the portal for up to 1.4 s: each of those
  requests' workers is told in a turn of the event loop of its own, after the start. A change of the message queue looks only
  at the workers that can be waiting, and the release pass lets other work in between its readings of the computers (w10866).
