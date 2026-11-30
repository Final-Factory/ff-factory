- **A machine_update right after a daemon reconnects now says to ask again** (w7159). For about 15-20 s after a daemon
  connects, while it runs its probes and before its hello arrives, the portal used to answer that the machine's root.json
  was missing or unreadable. LothLaptop got that answer 9 s after a reconnect while its root.json was fine. The portal now
  says the daemon "has connected but not said hello yet; ask again in a minute". A daemon whose hello arrived without
  offering updates still gets the root.json reason.
