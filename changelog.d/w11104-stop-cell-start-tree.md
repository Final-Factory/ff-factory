- **A failed cell update leaves the cell running on its old version, and a slow start is no longer a failure** (w11104, ben).
  Before any swap, a rollback's included, the updater ends the cell's whole start: its shell and a portal that does not
  listen yet too, and never another cell's or an agent's process. When it cannot, it swaps nothing and says why. A cell that
  does not answer after a rollback is started again up to 3 times. A start that is still loading after 6 minutes is waited for, up
  to 20 (`startMinutes`), at Normal priority. The log says how long a cell was offline. Docs: instances.md.
