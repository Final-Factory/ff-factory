- **The spend report no longer freezes the portal for minutes** (w10983): each plan's account names are looked up in an index and
  matched once, not searched for in thousands of quota readings for every recorded turn. On 2026-12-24 one report held the
  portal for 307 s until it was restarted.
