- **The owner-only repository rule follows a shell back to an earlier folder** (w11721). After `popd`, `Pop-Location` or
  `cd -`, a write is judged by the folder the shell is really in; one that cannot be read refuses the write. Moving between
  repositories you may write to passes as before.
- **Text piped into a shell is judged as the commands it is** (w11721), `pwsh -WorkingDirectory` included. `echo` piped to
  any other program stays text. A replay of 13,178 worker, documentation and script commands, each in two folders and read
  as Bash and as PowerShell, refused nothing new ([docs/github-authority.md](docs/github-authority.md#how-a-command-is-read-w11665)).
