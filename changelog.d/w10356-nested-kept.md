- **Clean-up says why it left an unused-looking nested build folder** (w10356). On a low disk, `compat-base`, `deploy-base` and
  `sim-switch-b` inside an FFU slot's target stay while a process could use them; the pass now says which one, beside the slot's
  own kept line, where it said nothing before. What is deleted does not change. Docs: ffu-sandboxes.md.
