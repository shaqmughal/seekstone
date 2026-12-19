---
'seekstone': patch
---

`append_note` checks the note again before each rename retry on Windows, so an outside save made while the note was locked is kept.
