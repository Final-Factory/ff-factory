- **A second daemon that keeps dialling with a machine's replaced credential is named and reported** (w8913, ben). When the
  hub assigned BEAST to the Wingman project its credential there was replaced, and an older daemon for the same portal went on
  dialling from 12-19 to 12-24: 13,000 refusals whose log line gave only BEAST's address. The portal now keeps the hash of the
  credential a new one replaced (`was:<id>` in `machine-tokens.json`; it opens nothing), names the machine in the refusal line,
  and tells the orchestrator and the host's devices once a day when such dials go on for 15 minutes while the machine is
  connected. Docs: machines.md.
