- **A timed leg pinned to one computer starts as soon as that computer has room for it** (w10795, lothsahn). A leg pinned to
  biscuit (26.5 GB of RAM, a CI job always running) waited for an idle computer or 24 GB of free RAM, which biscuit never
  had. It now asks only for what its own seat uses: 14 GB (at most 60% of the computer's RAM) and a sandbox for a Unity leg; an
  agent slot, disk and an ffu slot for an FFU leg, which is no longer filed as game work. While it waits, the computer's next
  such place is kept from lower-ranked work, and after 2 hours the request says which condition fails, with the measured and
  the needed value. The daemon's own Unity RAM gate under CI (w10285) is unchanged. Docs: machines.md, scheduling.md.
