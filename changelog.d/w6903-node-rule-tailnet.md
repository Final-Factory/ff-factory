- **An install_helpers update makes the agent node's firewall rule tailnet only, and no update widens it again** (w6903,
  lothsahn: "narrow LothLaptop's agent-node rule to the tailnet, through the installer's elevated path"). LothLaptop's
  rule "Final Factory agent node" allowed any address (read from its registry: no RA4 or RA6), while BEAST's and
  LothDesktop's allow only 100.64.0.0/10 and fd7a:115c:a1e0::/48. Its updates skipped firewall.ps1 because its root.json
  lists no firewall groups (a join with -NoSsh), and an update that did run it kept a wide rule wide (w5581's warn stage).
  Now `ops_worker machine_update install_helpers` makes the node's rule tailnet only, as a fresh install does, in the same
  one administrator prompt. Every other repair or update still keeps a wide rule as it is (the group's rule or any other enabled inbound allow for that path), but firewall.ps1 now reads the
  rule it replaces itself, elevated (`Test-NodeRuleWide`), and keeps it from any address only when that rule was wide:
  before, an unelevated read that failed counted as wide and re-made a tailnet-only rule from any address. Inbound only,
  so the daemon's own link to the portal (outbound) is unaffected. Docs: worker-install.md ("The agent node's firewall
  rule"). Tests: `server/agentNode.test.ts` (Windows: Test-NodeRuleWide against a stand-in address filter).
