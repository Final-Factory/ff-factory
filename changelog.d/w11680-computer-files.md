- **The 30-day rule also lists two places on the computers** (w11680, lothsahn): copies of attachments in workers' `Inbox` folders and the
  nightly lab's fixtures, which no clean-up covered (2.7 GB on biscuit). Every day each portal asks its computers and logs what would go
  ("computer files:" lines, `data/large-files/computers.json`). A copy counts only when the portal has the attachment or removed it by
  the rule, a fixture only when the portal has its content and no scheduled test names it; what cannot be told stays, with its reason.
  Nothing is deleted until `retention.deleteOnComputers` is `true`. Docs: retention.md.
