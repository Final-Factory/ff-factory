- **An ffu slot's sccache server runs without preprocessor (direct) mode, `SCCACHE_DIRECT=false`** (w8218): sccache 0.20.1
  creates `<SCCACHE_DIR>/preprocessor` for that mode even when READ_ONLY, and a Low-fenced worker on BEAST may not create a
  folder in the Medium-labelled machine cache, so every C/C++ compile of an ffu build (meshopt's cc-rs step) failed with a
  cache error (73 errors, measured by w8090). With it off, the whole workspace built with 0 cache errors (measured). Every
  slot server on every OS gets it; `ffu-slot take` exports it, and a take with no cache unsets it. Needs a daemon update.
