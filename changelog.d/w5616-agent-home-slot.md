- **Each slot's agent home is in its own write set** (w5616): `slotWriteSet` holds `home/workers/<sandbox>` (worker
  isolation's HOME, w7343), and the per-slot fence's warn watch no longer logs it. `ensureOwnDir` checks a slot folder once
  more after it makes it, so a link planted in between is refused (review of #1813).
