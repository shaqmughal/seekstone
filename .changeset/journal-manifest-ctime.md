---
"seekstone": patch
---

`list_writes` now notices when another Seekstone process compacts the undo journal onto a reused inode with the same size, by also comparing the manifest's change time.
