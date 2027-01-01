---
"seekstone": minor
---

`move_note` and `rename_heading` check every note they are about to change against the disk before they change any. If another app saved or deleted one of them, nothing is written and the call fails with `hash_conflict` (`stage: "write"`), listing the changed notes in `paths`. Each note is checked again right before it is replaced. If one changed by then, the write stops, the error lists `written` and `notWritten`, and `undo_write` reverts the notes that were written. A save that lands between that last check and the replace is still overwritten.
