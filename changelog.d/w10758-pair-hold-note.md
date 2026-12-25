- **A green pull request held for a pair check says so** (w10758): while FF Factory tests it again together with another
  one, its CI wait in the ledger (`read_work`) reads that it must not be merged by hand, instead of only "all green". On
  2026-12-24 a worker restarted by an update merged ffu#3453 by hand while its pair check was still running.
