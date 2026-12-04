- The game ports on Linux and macOS take the tailnet only (w8274): `install`/`update --game-ports` or `worker.ts game-ports`
  puts in, through sudo, a pf anchor `com.apple/ffw.gameports` (macOS) or an nftables table `inet ffw_gameports` (Linux)
  that drops inbound UDP 7777-9999 from outside `100.64.0.0/10` and `fd7a:115c:a1e0::/48`; ssh and every other port are
  untouched. Reloaded at boot and hourly, read back on `list_machines` as `install.gamePorts`; per machine until lothsahn's go.
