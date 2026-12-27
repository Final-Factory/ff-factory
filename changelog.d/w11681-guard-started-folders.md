- **The owner-only repository rule reads the folder a program is started in** (w11681). A PowerShell launch, job or nested
  shell with its own working folder is judged in that folder, and a move whose result is kept in a variable counts as a move.
- **A Gemini worker's shell call is judged by every command and folder it carries** (w11681), and by what it runs, not by
  its title. A replay of 2,355 worker and documentation commands, also read as PowerShell, and the lines of the repository's own scripts
  refused nothing new ([docs/github-authority.md](docs/github-authority.md#how-a-command-is-read-w11665)).
