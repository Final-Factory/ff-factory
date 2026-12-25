- Clean-up (w11492): an agent folder is no longer held because ffu's row number scan downloaded a pull request that then moved on or
  closed. The check compares such a commit with the pull request the scan read it from, and after a rebase leaves it out when GitHub
  has it and nothing in the folder's own refs or reflogs shows it was made there. A commit made in the folder still holds it.
