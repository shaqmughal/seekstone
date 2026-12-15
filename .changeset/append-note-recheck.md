---
"seekstone": minor
---

`append_note` checks the note again right before it replaces it. If another app saved the note after Seekstone read it and before that check, the save is kept, nothing is written, and the call fails with `hash_conflict` (`stage: "write"`). A save that lands between the check and the replace is still overwritten.
