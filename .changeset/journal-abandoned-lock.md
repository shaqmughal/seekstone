---
"seekstone": patch
---

A process that abandons a stalled journal lock now removes it, so other Seekstone processes don't wait on it.
