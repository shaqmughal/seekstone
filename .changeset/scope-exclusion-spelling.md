---
'seekstone': patch
---

`!` exclusions in `SEEKSTONE_READ_PATHS` and `SEEKSTONE_WRITE_PATHS` now match a path in any letter case or Unicode form. On a case-sensitive disk, `!Journal/**` also excludes a separate `journal/` folder. Folder names inside braces or after a wildcard, as in `{journal,inbox}/**`, must now match the spelling on disk. A write scope now accepts an absolute path to a note inside it, and a write by absolute path updates the existing index entry instead of adding a second one.
