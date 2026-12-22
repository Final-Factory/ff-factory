- **shellcheck and gitleaks on every worker machine** (w8987). `npm run prepush` printed SKIPPED for its shellcheck and
  gitleaks checks on any machine without them. The installer and every update now place shellcheck 0.11.0 and gitleaks
  8.30.1, hash-checked like agy (shellcheck 0.11.0 is the version CI's lint runs): `<root>/daemon/shellcheck-0.11.0/bin/shellcheck` and `<root>/daemon/gitleaks-8.30.1/bin/gitleaks`
  on Mac and Linux (tools.sh), `<root>\tools\shellcheck\bin` and `<root>\tools\gitleaks\bin` on Windows (agentUvGh.ts). Their
  folders go on agents' PATH after agy's and the read fence gives them back to workers. Windows on Arm has no pinned build.
  Docs: worker-install.md. Tests: tools.test.ts, agentUvGh.test.ts, sharedCaches.test.ts, baseline.test.ts.
