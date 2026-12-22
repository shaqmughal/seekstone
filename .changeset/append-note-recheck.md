---
"seekstone": minor
---

`append_note` checks the note again right before it replaces it. If the note on disk differs from what Seekstone read when that check runs, because another app saved or deleted it, the note is kept, nothing is written, and the call fails with `hash_conflict` (`stage: "write"`). A change that was undone before the check isn't detected. A save that lands between the check and the replace is still overwritten.
