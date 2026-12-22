- `fffctl user admin ID --by LOGIN [--off]` makes a login the portal's admin, or no longer, at once and with no restart
  (w8913). The ops worker may run only `fffctl user admin ben --by ben`: Ben's own login, for the People page and every
  project. Owners stay non-admins, so an owner of Final Factory cannot grant himself another project.
