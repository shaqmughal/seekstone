---
"seekstone": minor
---

`append_note` checks the note again right before it replaces it. If another app saved the note after Seekstone read it, that save is kept, nothing is written, and the call fails with `hash_conflict` (`stage: "write"`).
