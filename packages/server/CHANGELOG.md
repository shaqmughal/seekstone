# seekstone

## 0.31.0

### Minor Changes

- 2d43b11: `undo_write` can preview reverting everything one server session wrote (`session` with `dryRun: true`).

### Patch Changes

- 4c5c341: Update `chokidar` to 6.0.1.
- bb60238: A write that fails after it was journaled (for example because the note changed on disk) no longer evicts older undo history under `SEEKSTONE_HISTORY_MAX_SIZE` to make room for its own pre-images during its own commit. A write's own pre-images now count toward the size cap from the next write on, so stored history can exceed the cap by one write's pre-images until then, and that next write evicts what is owed even if it fails.
- 8774705: Tools no longer read files in `.seekstone/` by path. While `SEEKSTONE_READ_PATHS` is set they don't read `.trash/` either, so a deleted note is restored with `undo_write` instead of `move_note`.
- 8774705: `!` exclusions in `SEEKSTONE_READ_PATHS` and `SEEKSTONE_WRITE_PATHS` now match a path in any letter case or Unicode form. On a case-sensitive disk, `!Journal/**` also excludes a separate `journal/` folder. Folder names inside braces or after a wildcard, as in `{journal,inbox}/**`, must now match the spelling on disk. A write scope now accepts an absolute path to a note inside it, and a write by absolute path updates the existing index entry instead of adding a second one.

## 0.30.1

### Patch Changes

- 6e8d8a6: `list_writes` now notices when another Seekstone process compacts the undo journal onto a reused inode with the same size, by also comparing the manifest's change time.
- 2288d8e: Update `@modelcontextprotocol/sdk` to 1.32.3.

## 0.30.0

### Minor Changes

- 2565994: `append_note` checks the note again right before it replaces it. If the note on disk differs from what Seekstone read when that check runs, because another app saved or deleted it, the note is kept, nothing is written, and the call fails with `hash_conflict` (`stage: "write"`). A change that was undone before the check isn't detected. A save that lands between the check and the replace is still overwritten.

### Patch Changes

- 34b6774: `context_pack`, `rename_heading` and `resolve_note` are faster on large vaults: they reuse the link lookup maps until the index changes instead of rebuilding them for every link.
- 14ba157: `append_note` checks the note again before each rename retry on Windows, so an outside save made while the note was locked is kept. If the lock also blocks that check, it waits and reads again instead of replacing the note unchecked.

## 0.29.0

### Minor Changes

- 9d19461: Journal entries, `list_writes` rows and audit records now carry the server session and client name, and `list_writes` can filter by session.

## 0.28.2

### Patch Changes

- c882d9b: When two notes share a name and one is deleted, `get_backlinks` on the other now lists the notes whose links fall back to it, instead of missing them until the server restarts.
- e72a282: On Linux, a note write into a folder whose entry is already on disk now survives a power cut once it reports success, as far as a plain fsync allows: the folder is fsynced after the write's rename. While history is on, so does the pre-image blob that lets you undo the write. With `SEEKSTONE_HISTORY=0`, or when history is turned off at startup, writes have no pre-image to keep. Three gaps remain. A write that creates a new folder doesn't fsync that folder's parent, so a power cut can lose the new folder and every note written into it until the parent reaches disk. `move_note` and `delete_note`'s move to `.trash/` rename without a folder fsync, so a power cut can bring the note back at its old path. The history folders and the history manifest aren't folder-synced when they are first created, so a power cut soon after a vault's first journaled write can keep the note and lose its undo history. If the folder fsync fails, the write still succeeds without this guarantee. macOS and Windows are unchanged: on macOS a folder fsync measured about 5 ms per write on APFS, and plain fsync there doesn't flush the drive's cache anyway.
- 0eeee80: A process that abandons a stalled journal lock now removes it, so other Seekstone processes don't wait on it.
- 670d4f0: On Windows, a server that shares a vault's write history with another server process now sees that process's writes in `list_writes` after it compacts the history file, instead of showing a stale list.
- 39b6966: When a write fails because its history entry couldn't be saved, the entry's number is now kept by a placeholder row instead of being reused, so an `undo_write` from another server sharing the vault can't revert a different write by mistake. `undo_write` on that number now says there is nothing to undo.
- 22d3ace: `move_note` now records paths as the vault spells them: moving to `./dst.md` writes `[[dst]]` into linking notes and journals `dst.md`. Undoing a case-only rename (`note.md` to `Note.md`) works and brings back the note's backlinks, and a hard link to the destination gets its links rewritten.

## 0.28.1

### Patch Changes

- 32c3b1e: `update_task`'s `expectText` description no longer claims to catch changes since the read; it says the text is checked once, before the write.
- 0d93757: The write journal rewrites a damaged pre-image copy when a later write needs it, and retries a failed check for evicted copies.
- 0e77854: A note deleted or edited again while the server was still reading it no longer stays in search with its deleted or older text.
- 0e77854: A note with an uppercase `.MD` extension created while the server runs is now indexed as a note, as it is at startup.

## 0.28.0

### Minor Changes

- 4c7760d: The `.mcpb` extension now shows Seekstone's settings in Claude Desktop (read-only mode, read and write scopes, write history, logging, audit, instructions, polling). On/off settings also accept `true` and `false`.
- a205399: An unrecognized `SEEKSTONE_READ_ONLY` value (anything other than 1/0, true/false, yes/no, on/off) now turns read-only mode on instead of leaving writes enabled. Blank still means off.

### Patch Changes

- 5a1a99e: The audit log no longer leaves a partial line when the operating system writes fewer bytes than asked.
- f24b66c: Backlinks and `vault_stats` stay correct when links change while their target note is deleted and the note is later restored.
- 96395b9: A write whose journal entry can't be recorded no longer leaves an entry behind, and a failed journal compaction no longer fails the write.
  
  Stop every seekstone server that shares a vault before upgrading. An older server running next to this one can write a rolled-back journal row back into the manifest and drop a real write's undo history.
- 1cb8855: `move_note` and `delete_note` now return the note's `contentHash`, so a client can chain a `prevHash` edit after a move.
- 1cb8855: `move_note` with `overwrite: true` no longer puts the old destination's text back over the moved note when the old destination linked to the note being moved.
- ca928fa: On/off settings (`SEEKSTONE_READ_ONLY`, `SEEKSTONE_HISTORY`, `SEEKSTONE_WATCH_POLL`, `SEEKSTONE_SEMANTIC`) now also accept `true`/`false`, `yes`/`no` and `on`/`off`. Any other value logs a warning at boot. For `SEEKSTONE_READ_ONLY` it turns read-only on; the other on/off settings keep their default.

## 0.27.1

### Patch Changes

- 74455e8: The server logs index build progress to stderr at startup, so a long first build on a large vault no longer looks like a hang. Every vault gets a line after the walk and one before parsing starts; vaults of 1,000 notes or more also get a line every 1,000 notes read.

## 0.27.0

### Minor Changes

- d7ed8f2: Seekstone no longer follows symlinks inside the vault. Reads and writes through a symlink are refused, and linked notes aren't indexed, including with `SEEKSTONE_READ_PATHS` set. If `.trash/` is a symlink, recoverable deletes are refused (use `permanent: true`). If `.seekstone/` or its history is a symlink, write history turns off with a warning. Obsidian's periodic-notes settings files may still be symlinks. If you rely on following symlinks, please open an issue.

## 0.26.0

### Minor Changes

- 7bc1c26: Add `vault_stats`, a read tool that reports the vault's size and shape in one call (230 bytes on the 10k-note benchmark vault): note, folder, tag and resolved-link counts, total, median and largest note size, and how many notes changed in the last 1, 7 and 30 days.

### Patch Changes

- 6bcb169: Note writes are synced to disk before they replace the old file, so a power loss right after a write can't leave an empty or partial note.
- d92c6cf: Two writes to the same note at the same time no longer make each other fail. Each write now uses its own hidden temp file (`.<note>.<id>.seekstone-tmp`), and a failed write only removes the temp file it created. Notes with very long names can be written again.
- 1e95d28: `get_links` now resolves embeds of attachments that exist in the vault, such as `![[diagram.png]]`, instead of reporting them as unresolved. It is also faster on large vaults: on a 10k-note vault, a note with 30 links returns about 30 times faster.
- dd463e8: Repeat calls to `list_tags`, `vault_stats` and `get_links` are faster when the vault hasn't changed. The server keeps a counter that goes up on every index change, and these tools reuse their last whole-vault pass until it moves. On the 10k-note test vault, a repeat `list_tags` call takes about 3 µs instead of 1.4 ms, and `get_links` on a 30-link note about 0.08 ms instead of 3.7 ms.
- a4c3000: Write history is safer when several clients share a vault. A server that pauses mid-write now keeps its history lock; before, another server took it after 30 seconds. Two servers recovering a crashed server's lock can no longer both take it. A short disk write can no longer leave a half-written history entry. `undo_write` returns `entry_evicted`, not a raw file error, when another server evicted the pre-image. Two servers storing the same history blob at once no longer break each other's temp file.
- 8bd5439: Write history stays correct when more than one client uses the same vault: seq numbers no longer collide, `list_writes` and `undo_write` see the other client's writes, and eviction keeps its rows.
- 4540625: The npm README now states the write-safety limits as the code has them. `SEEKSTONE_HISTORY_MAX_ENTRIES` deletes the oldest journal entries outright, while `SEEKSTONE_HISTORY_MAX_SIZE` keeps them listed with `undoable: false`. `undo_write` has no `prevHash` and checks against the journal instead. A relative `SEEKSTONE_AUDIT_FILE` path resolves against the server's working directory, so use an absolute one. A symlink inside the vault that points outside it is followed.
  
  The `undo_write` tool description no longer says a multi-file move is restored whole, which isn't true when a restore write fails partway. The `prevHash` description on the ten compare-and-swap tools now says the call fails with `hash_conflict` on a mismatch, rather than whenever the note changed since it was read. The read-write tool list is 51 tokens smaller (5,821 to 5,770); the read-only list is unchanged.
- 0a09830: Write tools now refuse paths inside `.seekstone/` (the write history) and `.trash/` (deleted notes), so an agent can't overwrite or delete its own undo history. Restoring a deleted note by moving it out of `.trash/` with `move_note` still works, and `undo_write` can still undo both the delete and the restore.
- 754b577: `vault_stats` and `get_backlinks` now match the files right after a write. Appends, patches, task toggles and frontmatter edits update the note's size, modified time, tags and frontmatter in the index straight away. A write that removes a link (`replace_in_note`, `patch_note`, `patch_frontmatter`, `create_note` with `overwrite`) no longer leaves the old backlink behind for good. Links to a deleted note stop counting in `links.resolved` and stop showing in `get_backlinks`, and come back if the note is restored. `move_note` keeps backlinks from notes it didn't rewrite when their links still resolve to the new path, and drops the backlinks of a note it overwrote.

## 0.25.0

### Minor Changes

- 128e346: Semantic search now holds the embedding table as int8 with one scale per row, using about a quarter of the memory (~7.5 MB instead of ~30 MB for `potion-base-8M`). Set `SEEKSTONE_SEMANTIC_WEIGHTS=f32` to keep the old float32 table. The first boot after upgrading re-embeds the vault once, because the cache is keyed on the table format.

## 0.24.2

### Patch Changes

- 484e7a9: The index now adds notes in path order, so the same vault always builds the same index. Search results with tied scores now come back in the same order every time. Before, the order depended on which files finished loading first.

## 0.24.1

### Patch Changes

- 8186227: Writes on Windows no longer fail with `EPERM` or `EBUSY` when another program, such as antivirus, a sync client or Obsidian, briefly has the note open. The final rename now retries for up to about a second before giving up. A write that fails anyway no longer leaves a `.seekstone-tmp` file in the vault.

## 0.24.0

### Minor Changes

- d483f90: Add `SEEKSTONE_READ_PATHS`, which hides parts of the vault from the agent. It takes comma-separated vault-relative globs, the same syntax as `SEEKSTONE_WRITE_PATHS`; a leading `!` excludes, so `!Journal/**` means everything except `Journal/`. Files outside the scope are never indexed or watched, never appear in any tool output, and reading one by path returns the same not-found error as a missing file. Links to them resolve like links to nothing, and write-history entries that touched them are hidden from `list_writes` and `undo_write`. Writes are limited to the read scope as well. When the variable is unset nothing changes.
  
  A `!` glob in `SEEKSTONE_WRITE_PATHS` now also excludes (`journal/**,!journal/locked/**` no longer lets writes into `journal/locked/`). Before, it was ORed with the other globs and had no effect.

## 0.23.0

### Minor Changes

- 83efda2: Upgrade the file watcher to chokidar 6. chokidar 6 requires Node.js 22.22 or later, so seekstone's minimum Node version goes from 22 to 22.22. chokidar 6 also fixes two watcher bugs: watching could stop after a watched folder was deleted, and deleted files could be reported as folder removals.

## 0.22.4

### Patch Changes

- cc348d3: Bump @modelcontextprotocol/sdk from 1.32.1 to 1.32.2.

## 0.22.3

### Patch Changes

- 349b9e1: Fix a slow regular expression in checkbox-task scanning (`list_tasks`, `update_task`). A note with a very long line of tabs inside a code block could make the scan take minutes. It now runs in linear time.

## 0.22.2

### Patch Changes

- 85adbf4: Bump @modelcontextprotocol/sdk from 1.32.0 to 1.32.1.
- b2b44ed: The Claude Desktop bundle (`.mcpb`) now uses zod 4.6.7 inside the MCP SDK instead of zod 3.25.76, fixing zod's memory-exhaustion advisory (affects versions below 4.6.6) for bundle users. The npm package was not affected.
- cbc1be9: Bump zod from 4.6.5 to 4.6.6.
- 7871157: Bump zod from 4.6.6 to 4.6.7.

## 0.22.1

### Patch Changes

- b198aa8: Docs: the npm README's tool table now lists `list_tasks` and `update_task` (0.22.0 shipped them but the table still had 23 of the 25 rows), and `update_task` is named in the compare-and-swap list. No runtime change.

## 0.22.0

### Minor Changes

- bf77994: New `resolve_note` tool + alias-aware link resolution everywhere (SHA-22). `resolve_note` turns a note name, path, or frontmatter alias into its canonical vault path(s), with provenance per match (`path`/`basename`/`relpath`/`alias`), all candidates listed when a reference is ambiguous, and did-you-mean suggestions when nothing matches. The shared resolver now reads frontmatter `aliases:`/`alias:` as a lowest-precedence tier, so `get_links`, `get_backlinks`, `context_pack`, and semantic link expansion resolve `[[Alias]]` wikilinks instead of reporting them unresolved — and `move_note`'s link rewriting leaves alias-form links untouched, since the alias travels with the moved note. Source-relative resolution (a `from` parameter) is deferred until the link index itself resolves relative targets.
- 893b36a: New task tools: `list_tasks` + `update_task` (SHA-285). `list_tasks` enumerates Markdown checkbox items as compact structured rows — path, line, state, text, and nearest enclosing heading — vault-wide or filtered by note, folder, tag, state, or modified time, answering "what's open across my daily notes?" in a few hundred bytes instead of whole-note reads. Checkboxes are extracted at index time (watcher-maintained) from a new shared scanner in `@seekstone/core` that recognizes `-`/`*`/`+` bullets at any indent with single-char custom markers (`- [/]`, `- [-]`, …) and skips fenced code blocks and frontmatter. `update_task` sets one checkbox's state by path + line, rewriting exactly one character — everything else, frontmatter included, byte-identical — with an `expectText` guard (`task_text_mismatch`), optional `prevHash` compare-and-swap, pre-image journaling (undoable via `undo_write`), audit records, and `SEEKSTONE_WRITE_PATHS`/read-only policy gating like every other write tool. Setting a task to its current state is a success no-op that writes nothing. 25 tools total (14 read, 11 write).

### Patch Changes

- d3f0718: Bump @modelcontextprotocol/sdk from 1.30.1 to 1.32.0.

## 0.21.0

### Minor Changes

- 62d42e4: New `read_notes` tool: read up to 20 notes (or sections, blocks, or line ranges of them) in one call instead of repeated `read_note` calls. A `budgetBytes` cap (default 16 KB) bounds the total note text: when exceeded, each note is cut to a fair share at a UTF-8 boundary and marked `truncated`. Each item returns exactly what `read_note` would, including `contentHash`, and a failing item (missing path, unknown section) returns its own error without failing the batch.

## 0.20.3

### Patch Changes

- 6d7a8af: Tag filters on `search`, `context_pack`, `query_notes`, and `list_notes` now match the way Obsidian does: case-insensitively, and a parent tag matches its nested children (`project` matches `#Project/alpha`). A tag that no note has now returns an `unknown_tag` error listing the closest existing tags, instead of an empty result. Typo tolerance in keyword search is now documented and pinned by tests.

## 0.20.2

### Patch Changes

- 23c3cb9: Bump `@modelcontextprotocol/sdk` from 1.30.0 to 1.30.1 (runtime dependency of the published server).
- 6ad16cb: Bump `zod` from 4.6.2 to 4.6.5 (runtime dependency of the published server).

## 0.20.1

### Patch Changes

- 7fe66f4: Served tool schemas now match what the server validates. `query_notes` predicates' `value` is advertised as `string | number | boolean` (it had no type, so clients could not tell numbers and booleans are accepted), and `patch_note`'s `target` is advertised as the exact `{ heading }` | `{ block }` union instead of a bare object with the shape only in prose. A new test derives every tool's JSON schema from its zod schema and compares it structurally against the served copy, so the two can no longer drift.

## 0.20.0

### Minor Changes

- 31b2963: Add `SEEKSTONE_INSTRUCTIONS`: point it at a file and its contents become the MCP server's `instructions` string, surfaced to clients alongside the tool list. A relative path resolves against the vault root; the file is read once at boot, trimmed, and capped at 16 KB (truncated with a warning past that). Unset, missing/unreadable, or empty after trim all mean the server starts without instructions, exactly as before.

## 0.19.0

### Minor Changes

- e422b21: `context_pack` accepts `mode`, `folder` and `tag`. It called the lexical index directly, so it could neither search by meaning nor be scoped to a folder or tag — the two controls `search` has had since 0.17.0. Both tools now route through one retrieval path, so a mode or filter added to either is available to both, and `totalMatches` reports matches before filtering, which distinguishes an empty pack caused by a filter from one caused by an absent subject.

### Patch Changes

- 57275be: Bump `yaml` from 2.9.0 to 2.9.1 (runtime dependency of the published server).
- 078b32c: Bump `zod` from 4.5.4 to 4.6.2 (runtime dependency of the published server).

## 0.18.0

### Minor Changes

- 5ff12c1: One-click semantic search (SHA-309): every release now ships a second MCP Bundle, `seekstone-semantic.mcpb`, with the local embedding model packed inside the extension and semantic search enabled out of the box — no terminal, no Node.js, and nothing downloaded at runtime. The model ships as sub-cap shards (Claude Desktop rejects any packed file over ~108KB) that the server reassembles into the standard cache location at boot, verified against the same pinned SHA-256 hashes `fetch-model` uses; the zero-network guarantee is unchanged and now also covers the reassembly path in `no-network.test.ts`.

### Patch Changes

- e1da45b: fix(semantic): pair the embedding cache's manifest with the binary it describes, so a manifest left beside another build's binary is rejected instead of mapping every note to another note's vectors. Existing caches are invalidated once by the version bump and re-embedded on next boot.
- f02995d: docs: republish the benchmark figures on the fixture-v2 baseline (SHA-322) — 5.2 ms warm keyword search and ~26 ms shipped semantic search at 10k notes, obsidian-tc at ~514× — and check every published number in CI against the committed `benchmarks.json`, generated from the harness baselines.

## 0.17.2

### Patch Changes

- f095146: Bump transitive `qs` to 6.16.0 (via @modelcontextprotocol/sdk → express), resolving GHSA-4mjr-xmp4-gh2g (DoS via attacker-controlled isBuffer) and GHSA-x5fp-wj9c-mxmx (array-limit bypass via bracket-key comma parsing).
- d75c9d8: Cold index build no longer quadratic on link-heavy vaults. `resolveLink` used to scan every indexed note for each non-exact wikilink target, making backlink indexing O(links × notes) — ~17 minutes on a 10k-note vault with 131k links. Loose resolution now goes through basename/path lookup maps built once per index build (and once per watcher event), bringing that same build to seconds. Resolution precedence is unchanged (exact → +.md → basename → path-without-extension); ambiguous targets (duplicate basenames) now resolve deterministically to the lexicographically smallest note path instead of depending on index insertion order.

## 0.17.1

### Patch Changes

- 9670b2a: chore: bump picomatch to ^4.0.7
- fe96c45: chore: bump zod to ^4.5.4

## 0.17.0

### Minor Changes

- fdb0a61: Structured audit logging. Set `SEEKSTONE_AUDIT_FILE` and every write-tool call — successful or refused — appends one JSON-line record: tool, vault-relative paths, sha-256 before/after (the same values `read_note` returns as `contentHash`, so records are verifiable against the vault), outcome (`ok`, `hash_conflict`, `undo_conflict`, `policy_denied`, `error`), duration, and op metadata such as replacement counts, link-rewrite counts, or the `.trash/` destination. When the write journal is on, each record carries the journal `seq` it committed, so a row indexes straight into `list_writes` / `undo_write`. Records never contain note content, frontmatter values, or search queries (frontmatter records list key names only), so the file is safe to share. Records are fsync'd after the vault write commits; the file rotates to `<file>.1` past `SEEKSTONE_AUDIT_MAX_SIZE` (default 10 MB); an unwritable audit path fails boot, and a failed append reports the call as a structured `audit_failed` error rather than a clean success. Documented as Write-Safety guarantee 10 with `jq` recipes in the README.
- 76d8fdd: Semantic and hybrid search now rerank the top-50 candidates with a static late-interaction MaxSim stage: per query token, the max cosine over the winning chunk's token vectors (IDF-weighted over the candidate set) is fused with the stage-1 score. Recovers discriminating terms that mean-pooling dilutes — dev-split semantic hit@5 70.4% → 85.2% with lexical routing untouched, no new dependencies, and no embedding-cache format change. Core gains `maxsimScore`/`maxsimScoreAll`/`maxsimScoreTokens`, `candidateSetIdf`, and per-token vector access (`TokenEmbedder`) on the Model2Vec loader.
- 45f0bc7: Opt-in bigger embedding model for semantic search. `npx -y seekstone fetch-model --model potion-retrieval-32M` downloads the 512-dim potion-retrieval-32M model (~129 MB, SHA-256-verified like the default), and `SEEKSTONE_SEMANTIC_MODEL=potion-retrieval-32M` selects it at boot. On the committed 10k-note benchmark it lifts description-style queries noticeably over the shipped potion-base-8M at roughly 2× the (still tens-of-milliseconds) query latency. The default stays potion-base-8M; per-vault embedding caches are keyed on model id + dimension, so switching models re-embeds cleanly and switching back reuses the existing cache. An unknown model id is a clear boot/fetch error; a selected-but-not-fetched model gets the existing actionable error naming the exact fetch command.
- 9aeb027: Every write is now reversible. Before any write tool changes a byte, it journals the pre-image of every file it is about to touch under `<vault>/.seekstone/history/` (content-addressed, fsync'd before the write commits). Two new tools: `list_writes` lists the journal (seq, timestamp, tool, paths, undoable — metadata only) and `undo_write` restores a write byte-for-byte — a multi-file `move_note` or `rename_heading` is restored whole (the note and every link rewrite), and a `delete_note` is restored even if it was `permanent: true`. An undo after an external edit is refused with a structured `undo_conflict` unless `force: true` (the clobbered state is journaled first, so nothing is lost); undo is itself journaled, so `undo_write({ seq })` on an undo entry redoes it. New env vars: `SEEKSTONE_HISTORY=0` disables the journal, `SEEKSTONE_HISTORY_MAX_SIZE` (default 50 MB) and `SEEKSTONE_HISTORY_MAX_ENTRIES` (default 1000) cap retention — evicted entries stay listed as `undoable: false`. `.seekstone/` is excluded from indexing and search like `.trash/`; add it to your vault's `.gitignore`. Tool count is now 21 (11 read, 10 write); read-only mode keeps `list_writes` and removes `undo_write`.

### Patch Changes

- f01db39: `SemanticStore` accepts a chunk-pooling strategy (default unchanged: `max`); the returned excerpt span is always the note's best chunk regardless of pooling. No behavior change for users — the SHA-313 dev-split eval found no pooling that improved retrieval without a matching loss, so the shipped ranking is untouched (writeup committed under the harness baseline reports).

## 0.16.0

### Minor Changes

- 4f9bdfc: `SEEKSTONE_WATCH_POLL=1` no longer stat-polls every file in the vault every 50ms — that hardcoded interval could pin ~20–25% of a CPU core per running instance on the network/WSL/9p mounts polling exists for ([#280](https://github.com/shaqmughal/seekstone/issues/280), reported by @phizz82). The default poll interval is now 10s (binary files 20s), and a new `SEEKSTONE_WATCH_POLL_INTERVAL` env var (milliseconds) tunes it. Note this only affects how quickly *external* edits are picked up under polling mode — seekstone's own writes still update the index immediately, and native (non-polling) watching is unchanged.

## 0.15.2

### Patch Changes

- f5d6925: Fix Windows breaking basename wikilink resolution, backlinks, and path lookups for notes in subdirectories (#268). The vault scan stored platform-native `path.relative()` output as the index key, so on Windows a nested note was keyed `Projects\Core.md` while wikilink resolution, the file watcher, and MCP client paths all assume forward slashes — `[[Core]]` never resolved, `get_backlinks` returned zero, and every path-keyed tool lookup missed. Index keys are now forward-slash vault-relative paths on every platform.

## 0.15.1

### Patch Changes

- dd883a9: Fix the .mcpb extension crashing at startup (`ERR_MODULE_NOT_FOUND: chunk-*.js`). tsup's ESM code splitting (default-on) emitted separate chunk files for the dynamic `import()` introduced with semantic search in 0.15.0, and the mcpb pipeline only ships the sharded `index.js` — the chunks were silently dropped, so the installed extension died on launch. Both builds now set `splitting: false`, and `build-mcpb.mjs` fails loudly if the build ever emits more than one file.
- ea89043: The npm package description now owns both search latencies precisely: single-digit-ms keyword search and ~14 ms local semantic search (previously the unqualified "single-digit-ms search", which was no longer accurate for semantic mode).
- 2a8adfd: The `search` tool's advertised schema now matches its behavior: the long-documented `excerptLength` option (20–2000 characters, default 120) is exposed in the MCP input schema so clients can actually discover and use it, and the tool description's excerpt-size figure is corrected from ~200 to ~120 characters. Search's `mode` now also appears in info-level logs' safe metadata. The `no-network` guarantee test additionally proves the semantic subsystem — index build, cache persistence, and semantic/hybrid queries — runs fully offline.

## 0.15.0

### Minor Changes

- c34c9e9: Local semantic search, opt-in and fully offline. With `SEEKSTONE_SEMANTIC=1`, the `search` tool gains `mode: "semantic"` (meaning-based search — a description like "instrument that measures wind speed" finds the Anemometer note even when no words match) and `mode: "hybrid"` (exact-title lookups stay lexical, everything else goes semantic). Powered by an in-process Model2Vec embedding model downloaded once via the new `seekstone fetch-model` subcommand — the running server never touches the network, keeping the zero-network guarantee intact. The vault embeds in the background at boot and is cached per-vault (keyed by content hash) so restarts are instant; the file watcher re-embeds changed notes incrementally. Semantic hits return the same lean ranked-excerpt payloads, with excerpts drawn from the matching passage rather than the note head. On the 10k-note benchmark vault, semantic mode answers description-style queries at 70% hit@5 vs lexical's 30%, at ~14 ms warm.

## 0.14.0

### Minor Changes

- 37c395d: Complete compare-and-swap coverage: every write tool now participates. `move_note` and `delete_note` accept an optional `prevHash` guarding the source note — a stale hash fails with the structured `hash_conflict` error before anything is moved or deleted, so you never destroy content you haven't seen. Every mutating result now returns a `contentHash`: `move_note` returns the hash of the (unchanged) bytes at the new path, `delete_note` the hash of the deleted content (byte-identical to the `.trash/` copy when recoverable), and `replace_in_note` returns the unchanged hash on dry runs and zero-match calls — so chained edits never need a re-read. The write-safety harness's `cas-conflict` op now also drives the move and delete guards.

## 0.13.1

### Patch Changes

- 87dc5b2: Advertise explicit MCP safety annotations for every tool so clients can distinguish read-only, additive, destructive, idempotent, and closed-world operations.

## 0.13.0

### Minor Changes

- e722330: New write tool `rename_heading` (19 tools): rename a heading in a note and rewrite every `[[note#heading]]` wikilink and embed across the vault so references keep working — aliases preserved, fenced code blocks and block refs (`#^id`) left alone, same-note anchors (`[[#heading]]`) included. Referencing notes come off the warm backlink index (no vault scan). Heading matching is case-insensitive and first-match-wins, mirroring Obsidian link resolution. Supports the optional `prevHash` compare-and-swap guard, and reports links/notes rewritten plus any notes skipped by `SEEKSTONE_WRITE_PATHS`.

### Patch Changes

- 4b2f3a2: YAML-aware frontmatter link extraction: wikilinks split across lines by scalar folding (hand edits, other tools, or files written by pre-0.12.1 versions) now extract correctly into the backlink index, `get_links`, and `context_pack`. The frontmatter block is parsed as YAML and its string values walked, instead of regexing raw lines; malformed frontmatter falls back to the previous per-line behavior. Links inside multi-line scalars are attributed to the line where the scalar begins, and YAML keys are no longer scanned for links.

## 0.12.2

### Patch Changes

- 1ad6028: Documentation accuracy sweep: npm description now says 18 tools; `replace_in_note` is correctly documented as replacing all occurrences by default (literal/regex, whole-word, `limit`, dry-run); compare-and-swap docs name the six participating edit tools; `SEEKSTONE_LOG_MAX_SIZE` added to the configuration tables; SECURITY.md rewritten for recoverable deletes, the full 8-tool write surface, read-only mode, and write scoping; llms.txt and REGISTRIES.md updated to current benchmark claims. No code changes.
- e2c5926: Harden the vault sandbox: path containment now uses a single shared guard (`resolveVaultPath`) with a proper separator-boundary check, replacing 13 inline `startsWith` checks that accepted paths escaping into sibling directories whose names share the vault's prefix (e.g. vault `/home/u/vault` + path `../vault-backup/x.md`). The vault root is also normalized with `resolve()` at startup so a relative or trailing-slash `SEEKSTONE_VAULT` can't weaken the boundary, and absolute-path inputs are now contained instead of concatenated.

## 0.12.1

### Patch Changes

- d24cb4d: Refresh the npm-facing README to current messaging: 18 tools (adds `query_notes` and `context_pack` to the tables), recoverable `.trash/` deletes, compare-and-swap edits, the Write-Safety Contract, `SEEKSTONE_READ_ONLY` / `SEEKSTONE_WRITE_PATHS` configuration, and current benchmark numbers replacing the retired pre-launch figures. No code changes.
- 8286529: Stop folding long frontmatter scalars. `create_note` and `patch_frontmatter` passed no
  `lineWidth` to the YAML serializer, so values past 80 columns were wrapped across lines with a
  trailing `\`. The output is valid YAML and round-trips, but link extraction runs per line, so a
  wikilink split that way became invisible to the backlink index, `get_links` and `context_pack` —
  a patch touching one key could silently drop a link declared under another.

## 0.12.0

### Minor Changes

- 2642435: Add `context_pack` — one-call, byte-budgeted context assembly for answering a question about the vault. Returns ranked excerpts (with inline scalar frontmatter), backlink/outlink neighbor notes with one-line summaries, and overflow source refs for follow-up reads, all hard-capped at a caller-set byte budget (default 2048, never exceeded). Replaces the search → read → get_backlinks round-trip loop with a single payload, and reports explicit `totalMatches` + `confidence` so an empty or thin pack is never mistaken for coverage.

### Patch Changes

- 3961616: Bump picomatch from 2.3.2 to 4.0.5 (write-path glob matching; call-site API unchanged).

## 0.11.1

### Patch Changes

- d428aa3: Bump @modelcontextprotocol/sdk from 1.29.0 to 1.30.0.

## 0.11.0

### Minor Changes

- 543a5d9: Guarded writes: `read_note` (and every mutating tool) now returns a `contentHash` (sha-256 of the note's disk bytes), and the edit tools — `append_note`, `patch_note`, `patch_frontmatter`, `replace_in_note`, `append_periodic_note`, plus `create_note` with `overwrite: true` — accept an optional `prevHash` for compare-and-swap: if the note changed since it was read, the write fails with a structured `hash_conflict` error carrying the current hash instead of silently discarding the concurrent edit. Returned hashes chain, so multi-step edits need no re-reads. All write paths now also go through one shared crash-safe temp-file+rename helper — previously only `patch_note` and `replace_in_note` wrote atomically.
- 3e9d25c: Recoverable deletes: `delete_note` now moves the note to the vault's `.trash/` folder (Obsidian-compatible, restore by moving it back) instead of permanently removing it; name collisions get a timestamp suffix, and the tool result says where the note went. Pass `permanent: true` for the old unlink behavior. Also fixes a gap where a deleted note's outgoing links stayed registered in the backlink index.

## 0.10.0

### Minor Changes

- fd1e03a: Read-only mode and write-path scoping. `SEEKSTONE_READ_ONLY=1` unregisters the 8 write tools from the tool list (and rejects them at dispatch if called anyway — `get_periodic_note`'s `createIfMissing` side-effect is also neutralized). `SEEKSTONE_WRITE_PATHS` takes comma-separated vault-relative globs (e.g. `journal/**,inbox/*.md`) and restricts writes to matching paths. Both are enforced at the dispatch layer plus a shared `assertWritable` check in every write handler, so a new tool can't forget the check.
- e6092c3: Link-aware moves: `move_note` now rewrites wikilinks, embeds, and relative/vault-absolute markdown links in other notes that pointed at the moved note, so a move or rename no longer orphans it in the graph. Links that still resolve after the move (unchanged, unambiguous basename) are left byte-identical; aliases, `#fragments`, embed prefixes, and `%20`/`<...>` encodings are preserved; fenced code blocks are skipped. The tool reports how many links in how many notes were updated, `rewriteLinks: false` restores the old move-only behavior, and referencing notes outside `SEEKSTONE_WRITE_PATHS` are skipped and reported rather than blocking the move. Also fixes a pre-existing gap where the moved note's own outgoing links stayed registered in the backlink index under its old path.

### Patch Changes

- b82c6ef: `seekstone init` now errors on an unknown `--client` value instead of silently configuring Claude Desktop — agents running the one-prompt install get a clear failure they can relay. Docs gain a copy-pasteable agent install prompt (README + llms.txt), and llms.txt catches up to the 17-tool surface (adds `query_notes`).
- 227fe6c: `seekstone init --help` (and `-h`) now prints the init subcommand's usage — its `--vault`, `--client`, and `--write` flags — instead of ignoring the flag and running the init flow (vault auto-detection). Help flags after `init` were previously swallowed by init's own argument parsing.

## 0.9.1

### Patch Changes

- ac99ba5: Watcher teardown is now awaitable: `stop()` returns chokidar's close promise instead of fire-and-forgetting it, so embedders and tests can wait for the watcher (and its polling timers) to fully shut down. Also deflakes CI: the harness's `copyVault` scratch destinations are created atomically with `mkdtemp` (the old millisecond-timestamp naming could collide under parallel test workers), and the watcher tests self-heal missed single-create polling ticks on Windows.
- a8414b8: npm description now matches the README wedge: no plugin, no running Obsidian app, filesystem-direct with single-digit-ms search and ~2 KB payloads across 17 tools. Replaces the stale pre-benchmark-refresh "575×" phrasing.

## 0.9.0

### Minor Changes

- aa0a6c3: `seekstone init --client vscode` — auto-detect your vault and print or (with `--write`) create/merge the workspace `.vscode/mcp.json` for GitHub Copilot in VS Code, handling VS Code's config quirks (`servers` key instead of `mcpServers`, explicit `"type": "stdio"`). Same additive merge + backup behavior as the other client writers. `init` now also resolves relative `--vault` paths to absolute before writing any client config, so the spawned server always finds the vault regardless of the client's working directory.

## 0.8.0

### Minor Changes

- 0bb43fc: `seekstone init --client cursor` — auto-detect your vault and print or (with `--write`) patch `~/.cursor/mcp.json`, with the same additive merge + backup behavior as the Claude Desktop writer. Cursor joins Claude Desktop and Claude Code as a first-class documented client.
- 04271ed: New `query_notes` tool — a second search mode alongside full-text `search`. Filter notes by frontmatter key/value predicates (`eq`, `ne`, `contains`, `exists`, `missing`, `gt`/`gte`/`lt`/`lte`), tag, folder, modified time, and size, with sort, field selection, and limit. Returns compact rows (path + title by default; opt into frontmatter keys or `mtime`/`size`/`tags` via `select`) — never note content — so a full 10k-note vault scan costs ~350 bytes of context.

## 0.7.2

### Patch Changes

- 8c5ddb7: Add npm keywords for the adjacent discovery clusters Seekstone was absent from: `claude-code`, `second-brain`, `chatgpt`, `cursor`, `connect-claude-to-obsidian`, `mcp-server`.

## 0.7.1

### Patch Changes

- cdf659a: Consolidate on the canonical npm name `seekstone`. The `obsidian-mcp-seekstone` discoverability alias is deprecated: its README is now a migration notice, and all install docs point at `npx -y seekstone`. Existing alias installs keep working. This is the alias's final release.

## 0.7.0

### Minor Changes

- a61612c: feat(search): slim the search payload below mcpvault, add a tunable excerpt length

  `search` results are now leaner with no loss of usable information: the response
  is minified, `score` is rounded to 2 decimals, and `title`/`tags` are omitted
  when redundant (title equals the path basename) or empty — both remain optional
  on each hit. A new `excerptLength` parameter (default 120, min 20 / max 2000)
  lets callers trade match context for an even smaller payload.

  On the committed 10k-note fixture this drops the mean search payload to ~2 KB,
  making seekstone the smallest payload of every benchmarked Obsidian MCP server
  (below mcpvault at every vault size) while staying the fastest on latency.

## 0.6.3

### Patch Changes

- 0a192cc: fix(mcpb): shard the bundle under Claude Desktop's ~108KB per-file install cap

  The `.mcpb` one-click install silently broke as of v0.4.0: Claude Desktop's
  local install preview rejects a bundle if any single file exceeds ~108KB, and
  the fully-bundled `dist/index.js` is ~1.7MB. The bundle is now split into <95KB
  shards that a small loader reassembles at startup, so the install dialog appears
  again. A build-time guard fails the build if any packed file exceeds the cap.

## 0.6.2

### Patch Changes

- cc3bd9d: Point package `homepage` at the new site, https://seekstone.dev (was the GitHub readme).

## 0.6.1

### Patch Changes

- d1a7fb1: Bump chokidar from 4.x to 5.x (bundled dependency — no API surface change for consumers).
- 3bafa80: Bump zod from 3.x to 4.x (bundled dependency — no API surface change for consumers).
- d2ac3d5: Fix watcher silently dropping all events on Windows when the vault path contains 8.3 short names (e.g. `RUNNER~1`). chokidar's `followSymlinks: true` expands short paths to long form via `realpath()`, causing `relative()` to produce `..` segments that the dot-directory filter incorrectly matched. Now resolves the vault root via `realpathSync` at startup so path comparisons are consistent.
- 2cda8b8: Bound `replace_in_note`'s `find` parameter to 1000 chars at the schema boundary, capping the size of any caller-supplied pattern in `regex: true` mode (ReDoS / self-DoS guard). Also converts an internal `new RegExp(constant.source)` in the link extractor to a direct regex literal — behavior-neutral, removes a per-line allocation, and clears a Codacy non-literal-RegExp false positive.
- 2d9588f: Add a process-level `unhandledRejection` guard to the server entrypoint. A stray unhandled promise rejection now logs to stderr and the long-lived stdio session stays up (preserving the in-memory index) instead of crashing the user's MCP session. `uncaughtException` is intentionally left to Node's default crash behaviour.

## 0.6.0

### Minor Changes

- dd136ae: Add `get_periodic_note` and `append_periodic_note` tools for filesystem-direct access to daily, weekly, monthly, quarterly, and yearly periodic notes. Reads folder/format/template config from `.obsidian/daily-notes.json` and the periodic-notes plugin data.json with moment.js-compatible date tokens. No running Obsidian required.

### Patch Changes

- 0d7e2d1: Add HTML reporter to server vitest coverage config so `--coverage` runs generate an interactive report at `coverage/index.html`.
- 95c6f0b: Sync manifest.json version to 0.5.0 (was left at 0.3.0 after changeset release) and ignore the mcp-publisher binary from git.

## 0.5.0

### Minor Changes

- c430b48: Add `replace_in_note` tool — literal and regex find/replace within a note body. Supports case-insensitive matching (default), whole-word boundaries, capture-group backreferences in regex mode, a replacement limit, and a dry-run preview mode. Frontmatter is never touched.

### Patch Changes

- c3d3cda: Fix serverInfo.version in MCP handshake — was hardcoded to "0.1.0" instead of using the build-time version constant. MCP clients that surface server metadata now see the correct version.

## 0.4.1

### Patch Changes

- 3e47cd8: Fix serverInfo.version in MCP handshake — was hardcoded to "0.1.0" instead of using the build-time version constant. MCP clients that surface server metadata now see the correct version.

## 0.4.0

### Minor Changes

- 3ec5e67: Add five new tools, read_note range selectors, and Claude Code init support

  **New tools:**

  - `list_tags` — lists every tag across the vault with per-tag note counts
  - `outline_note` — returns the heading structure of a note as a nested tree
  - `patch_note` — replaces a specific section of a note's body without rewriting the whole file
  - `get_links` — returns all wikilinks and embeds in a note with resolved vault-relative paths and line numbers
  - `get_backlinks` — returns all notes that link to a given note, with line numbers and optional excerpts; backed by a reverse-link index built at startup and maintained incrementally by the file watcher

  **`read_note` range selectors:**

  Three new optional selectors narrow the response to a sub-region of the note: `section` (by heading name), `block` (by block reference `^id`), and `lines` (`{ from, to }`). Only one selector may be used per call. The response includes a `span: { charStart, charEnd }` field for the selected range.

  **`seekstone init` — Claude Code support:**

  `seekstone init --client code --write` now auto-writes the MCP config directly into Claude Code's settings file, with the same timestamped-backup safety as the Desktop variant.

### Patch Changes

- 3ec5e67: Fix watcher ignored-path guard and MCPB bundle crash

  - **Watcher**: guard against empty relative paths in the `ignored` callback. Paths that resolved to an empty string (e.g. the vault root itself during chokidar's initial scan) could be evaluated incorrectly, risking file events being missed on some configurations.
  - **MCPB**: fully bundle all dependencies to fix an `Error: require('process') is not supported` crash on ESM environments. Also improves the vault picker description and bumps the bundle to manifest v0.4.

## 0.3.0

### Minor Changes

- f6f6770: Auto-detect the Obsidian vault in `seekstone init`

  When `--vault` is omitted and `SEEKSTONE_VAULT` is not set, `seekstone init`
  now reads Obsidian's own vault registry (`obsidian.json`) to find known vaults
  automatically. One vault → auto-selected and validated. Multiple vaults → lists
  them numbered with a `--vault` re-run hint. Registry missing/malformed → falls
  back to the existing "pass --vault" guidance.

- f2c6d7c: Ship Seekstone as a one-click MCP Bundle (MCPB)

  Adds a `seekstone.mcpb` build artifact that lets non-developers install
  Seekstone in Claude Desktop with a double-click and a vault directory picker —
  no terminal, no JSON editing required. The bundle packages `dist/index.js` and
  `manifest.json` into a 15 KB zip. CI attaches it to every GitHub Release.

  The `npx -y seekstone` path is unchanged.

## 0.2.1

### Patch Changes

- 326ccf3: Add the `mcp-name` package field (`io.github.shaqmughal/seekstone`) so the package can be verified and listed in the official MCP registry.

## 0.2.0

### Minor Changes

- 6a15f9a: Add CLI conveniences for setup and inspection:

  - `seekstone init` — validate an Obsidian vault and print the Claude config to paste, or patch the Claude Desktop config in place with `--write` (creates a timestamped backup and never touches your other MCP servers). Supports `--vault`, `--client desktop|code`.
  - `seekstone --version` and `seekstone --help`.

## 0.1.0

### Minor Changes

- d0a6a98: Initial public release of the Seekstone MCP server — a filesystem-direct Obsidian vault server with low context-tax.

  - Reads the vault **directly from disk** (no Obsidian app or Local REST API plugin required), returning small payloads instead of multi-megabyte responses.
  - 8 tools over stdio: `search`, `read_note`, `list_notes`, `create_note`, `delete_note`, `move_note`, `append_note`, `patch_frontmatter`.
  - In-memory MiniSearch full-text index, kept in sync by a cross-platform (chokidar) file watcher; `SEEKSTONE_WATCH_POLL=1` for network drives / WSL.
  - Structured leveled logging to stderr with an opt-in JSON-lines file (`SEEKSTONE_LOG_LEVEL`, `SEEKSTONE_LOG_FILE`); never writes to stdout.
  - Runs on macOS, Linux, and Windows (Node.js ≥ 22). Install with `npx -y seekstone`.
