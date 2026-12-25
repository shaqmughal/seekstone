---
'seekstone': patch
---

A write that fails after it was journaled (for example because the note changed on disk) no longer makes older writes impossible to undo under `SEEKSTONE_HISTORY_MAX_SIZE`. A write's own pre-images now count toward the size cap from the next write on, so stored history can exceed the cap by one write's pre-images until then.
