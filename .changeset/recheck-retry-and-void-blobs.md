---
'seekstone': patch
---

`append_note` checks the note again before each rename retry on Windows, so an outside save made while the note was locked is kept. A write cancelled by that check no longer leaves its saved copy of the note in the undo history.
