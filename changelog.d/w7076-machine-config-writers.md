- **The machine config file says who else can write it** (w7076, warn stage; asked by lothsahn): the daemon and every
  update name anyone but the file's owner, Administrators (root) and SYSTEM who can write machine.json or replace it
  through its folder, on Windows, macOS and Linux, in list_machines' machine config line and as an update WARNING. Its
  values are still taken. An enforcing update or install closes the file to them when it writes it. docs/machine-config.md
  "Who else may write it".
