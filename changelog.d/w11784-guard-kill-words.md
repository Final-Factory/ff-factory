- **Workers can search for the word "kill" again** (w11784). The process-end guard no longer refuses a `grep` or `rg` for a kill
  word, `kill -0`, or a command ending the background job it started itself. Every other kill stays refused, and the refusal
  names the forms that work ([docs/github-authority.md](docs/github-authority.md#safe-forms-that-pass-w11653)).
