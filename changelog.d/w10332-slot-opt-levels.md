- **ffu slots build seven crates unoptimised in dev and test builds, as ffu's pull request gate does** (w10332, lothsahn).
  `ffu-slot` writes opt-level 0 for `ffu-server`, `ffu-client`, `ffu-headless`, `ffu-agent`, `ffu-bots`, `ffu-gateway` and
  `ffu-mcp` into the slot's `.cargo/config.toml` (`SLOT_OPT0_CRATES`, `machine/ffuSlots.ts`). On biscuit a one-line edit
  rebuilt 16 to 20 s sooner (server 34 to 16 s, client 45 to 25 s, sim 106 to 90 s) and the server's tests took as long as
  before. The simulation crates and release builds keep their levels. Docs: ffu-sandboxes.md.
