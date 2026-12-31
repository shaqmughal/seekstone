---
'seekstone': patch
---

Tools no longer read files in `.seekstone/` by path. While `SEEKSTONE_READ_PATHS` is set they don't read `.trash/` either, so a deleted note is restored with `undo_write` instead of `move_note`.
