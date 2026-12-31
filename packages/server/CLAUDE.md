# Server (packages/server)

The published `seekstone` MCP server. Repo-wide rules are in the root `CLAUDE.md`; the layer diagram and request flow are in `docs/ARCHITECTURE.md`.

The server reads its own env vars; the README's Configuration table lists them.

## Write tools

Every rule here protects someone's notes. Tests enforce most of them, but read them before you touch a write path. A PR that changes a write path also needs one independent review before merge; see "Independent review of safety-critical PRs" in [`docs/QUALITY-GATES.md`](../../docs/QUALITY-GATES.md).

- **Check the policy first.** Call `assertWritable` (`policy.ts`) before resolving the path.
- **Journal before the first byte changes.** One file: `journalWrite`. Several files: work out every rewrite first, journal them all under one `ctx.journal.begin()` `seq`, then write. A write that lands before its journal entry can't be undone by `undo_write`.
- **Write atomically.** Use `atomicWrite` (`atomic-write.ts`), never a bare `writeFile` on a vault path.
- **Compare-and-swap.** Every write tool takes an optional `prevHash` (moves and deletes included) and returns a `contentHash` (`move_note` returns the hash of the note at its new path; `delete_note` returns it only for a recoverable delete, where it matches the copy in `.trash/`, and not for `permanent: true`), with two exceptions: `undo_write` checks each file against its journal entry instead, and `get_periodic_note`'s create of a missing note has nothing to compare. `create_note` accepts `prevHash` only with `overwrite: true`. The check is conflict detection, not a lock: an edit that lands between the check and the rename is overwritten without a conflict, so don't describe it as preventing lost updates.
- **Deletes are recoverable** (moved to `.trash/`), and **moves rewrite inbound links**.
- **Update the index through the helpers.** `upsertDoc`, `removeDoc`, `replaceDoc` and `refreshCachedNote` in `index/doc.ts`, and the `index/backlinks.ts` helpers, bump `ctx.generation`, which `list_tags`, `vault_stats` and `get_links` cache by. A direct `ctx.notes`/`ctx.backlinks` `set` or `delete` elsewhere serves stale results, and `index/index-guard.test.ts` fails on it.
- **Audit.** A write tool's dispatch case in `dispatch.ts` returns an `audit` detail object with paths and counts only, never note content. Without it, calls aren't recorded when `SEEKSTONE_AUDIT_FILE` is set. See `docs/ARCHITECTURE.md` §2.
- `.seekstone/` and `.trash/` are excluded from the walker.
- **Reserved folders.** `assertWritable` refuses any path whose first segment is `.seekstone` or `.trash` (in any spelling, after normalization). `ctx.vaultRoot` is its required third argument, so absolute paths are caught too. Two callers pass `'.trash'` as the `allow` argument: `move_note` for its source when no read scope is set, so a deleted note can be restored by moving it back, and `undo_write` for the journal entry's paths, so a restore can be undone. Don't pass it for any other agent-supplied path. `delete_note`'s internal move into `.trash/` doesn't go through the check.

## Reads

- Every tool that reads a file by path goes through `resolveVaultPath` (`vault-path.ts`). That is how `SEEKSTONE_READ_PATHS` hides files consistently; the index hides them too. `tools/path-guard.test.ts` enforces it.
- `resolveVaultPath` also answers like a missing file for `.seekstone/`, always, and for `.trash/` under a read scope, because both hold text the scope may hide. Its `allow` argument is only for `undo_write`'s own journal paths. Never pass it for an agent-supplied path.

## Symlinks

Seekstone doesn't follow symlinks below the vault root (SHA-575; the PRD is the SHA-575 issue). `crossesLink` (`symlinks.ts`) is the only implementation of the check; don't write another. `resolveVaultPath` and `assertWritable` refuse a path that crosses a link, `upsertDoc` keeps one out of the index (callers register backlinks only when it returns true), the watcher drops what was indexed under a folder that becomes a link, and a scoped boot walk filters its entries. Reads of an indexed path without a dot segment skip the check, which is safe only because nothing else admits a linked path into `ctx.notes`. Judge symlink findings against the threat model in WRITE-SAFETY §2: an agent using links the user made is in scope; another process racing the server is not.

## Adding a tool, prompt or resource

Every tool costs context in every session, called or not. A PR that adds one must include (SHA-341; CONTRIBUTING.md has the detail):

1. A task in `packages/harness/queries/tasks.json` that the addition answers in fewer tokens than the existing tools, with before and after numbers from `npm run harness -- scenarios`.
2. The schema-tax delta: `npm run build -w seekstone`, then `npm run harness -- schema-tax --out packages/harness/fixtures/baseline-reports` and `npm run build:benchmarks`. Commit both outputs and fix any README figure `npm run check:docs` flags.

CI's `schema-tax --check` fails when any served name, description or schema differs from the committed baseline, so even a one-word description edit needs the regenerate step. That includes `.describe()` text on input schemas.

## Speed

`src/bench/` holds the CodSpeed hot-path benchmarks (index build, search, read, links, journaled write). They run on every PR and fail it on a regression. A new hot path gets a bench case in the same PR.
