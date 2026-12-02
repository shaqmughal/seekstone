---
"seekstone": patch
---

`move_note` now records paths as the vault spells them: moving to `./dst.md` writes `[[dst]]` into linking notes and journals `dst.md`. Undoing a case-only rename (`note.md` to `Note.md`) works and brings back the note's backlinks, and a hard link to the destination gets its links rewritten.
