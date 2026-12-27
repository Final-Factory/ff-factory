- **Chats a project's portal deleted after its move can come back** (w11564, lothsahn). `fffctl migrate-h4 check-chats` counts the
  chats Final Factory's portal deleted since the split and how many the split's off-VM backup has; `restore-chats --by <login>`
  adds them back, with the pictures neither portal has any more and the backup does, never over anything that is there, and refuses while that portal's data guard may delete chats;
  `undo-restore-chats --by <login>` takes them away again. `fffctl cell files ID` shows what a project's portal keeps, what it
  deleted, and one file's size, date and SHA-256, never contents.
