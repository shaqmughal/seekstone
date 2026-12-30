---
'seekstone': patch
---

A write that fails after it was journaled (for example because the note changed on disk) no longer evicts older undo history under `SEEKSTONE_HISTORY_MAX_SIZE` to make room for its own pre-images during its own commit. A write's own pre-images now count toward the size cap from the next write on, so stored history can exceed the cap by one write's pre-images until then, and that next write evicts what is owed even if it fails.
