- Each machine's daemon now audits, every hour and warn only, how the portal's ssh key is authorized there: whether
  its line carries `from=` and the no-forwarding options, duplicates, a key on a machine whose ssh the portal never uses,
  and any login by the key from an address that is not the portal's. It logs one line, and the portal logs it to its
  journal. Nothing is refused or changed (w7722, docs/portal-ssh-key.md).
