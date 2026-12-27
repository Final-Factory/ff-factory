- **Only a player published from a computer's player cache is installed into one** (w10944): the portal marks the attachment
  `publish_attachment {player}` makes, and `fetch_attachment` installs only a marked file; any other file goes to the Inbox,
  whatever its name. The archive's paths and links are checked before it is unpacked. Players published before this update
  are not marked: publish them again.
