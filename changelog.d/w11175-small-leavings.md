- **The daemon's clean-up judges the small leavings no rule covered** (w11175, lothsahn): the homes, temp folders, replaced
  plugins and player slots of sandboxes that no longer exist, temp folders of closed requests, replaced tool copies whose
  removal was cut short, old Low copies in use when last tried, locks of cached players that are gone, empty sccache socket
  folders and timed runs older than 7 days. One set of rules for Windows, macOS and Linux (`server/smallLeavings.ts`); a link
  is removed as a link, a home with somebody's file in it is kept and listed, and what cannot be read is kept. It starts on
  warn: the pass lists what it would take. Way back: daemon.json `smallLeavingsMode` "warn" or "off".
