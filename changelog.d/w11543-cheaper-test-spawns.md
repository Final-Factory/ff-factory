- **CI's unit tests start programs the way the portal does** (w11543): on Linux, tests with a test machine start git and the
  other tools from the small helper process (w10867) instead of forking the whole test process each time.
