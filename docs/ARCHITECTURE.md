# Architecture

How seekstone is put together: the packages, the layers inside the MCP server,
how a request flows end-to-end, and how the measurement harness mirrors the
server's surface to produce the benchmark numbers.

> **Scope.** This is a snapshot of the code as it stands. The diagrams below are
> checked against `packages/*/src`, and CI parses every one of them
> (`scripts/check-mermaid.mjs`). When you add a layer, a tool, or an adapter,
> update the matching diagram here — same "guard against drift" discipline the
> repo already applies to `server.json` and `docs/REGISTRIES.md`.

---

## 1. Workspace / package graph

seekstone is an npm workspace (`packages/*`) of three packages. Only one is
published to npm; the other two are a private primitives library and the
dev-only measurement harness. (A fourth package, the `obsidian-mcp-seekstone`
discovery alias, was published through 0.7.x and is now deprecated on npm.)

```mermaid
flowchart TD
    core["@seekstone/core<br/>(private, never published)<br/>walk · frontmatter · extract<br/>outline · tasks · percentiles · pmap · embed"]
    server["seekstone<br/>(packages/server) — THE PRODUCT<br/>filesystem-direct MCP server"]
    harness["@seekstone/harness<br/>(dev-only, runs via tsx, not published)<br/>profiler · bench · safety · retrieval<br/>schema-tax · read-scope · fixtures"]

    server -->|"devDep, bundled in via tsup noExternal"| core
    harness -->|"dependency"| core
    harness -.->|"relative import of server/src<br/>(seekstone adapter + retrieval eval's<br/>lexical/shipped/expand code)"| server

    classDef product fill:#1f6feb,stroke:#0b3d91,color:#fff;
    classDef dev fill:#6e7681,stroke:#30363d,color:#fff;
    class server product;
    class harness,core dev;
```

- **`@seekstone/core`** — small, pure primitives shared by the server and the
  harness (its only deps are `fast-glob` and `yaml`; the `embed` module — a
  zero-dependency Model2Vec embedder — adds none). Exposed as subpath exports
  (`@seekstone/core/frontmatter`, `/extract`, `/outline`, `/walk`,
  `/tasks`, `/percentiles`, `/pmap`, `/embed`). It is **private and never published**, so
  the server's build inlines it (see below).
- **`seekstone`** (`packages/server`) — the product. The only runtime npm
  dependencies are `@modelcontextprotocol/sdk`, `chokidar`, `fast-glob`,
  `minisearch`, `picomatch`, `yaml`, and `zod`. `tsup` bundles `src/index.ts` **plus the
  `@seekstone/core` workspace package** into a single self-contained
  `dist/index.js` (ESM, `#!/usr/bin/env node` shebang); the npm deps stay
  external and install normally. This is why `@seekstone/core` is a *devDep*
  with `noExternal: [/^@seekstone\//]` in `tsup.config.ts`. The `.mcpb`
  build (`tsup.mcpb.config.ts`, `noExternal: [/.*/]`) is different: it inlines
  every dependency *as resolved in this monorepo*, so the root lockfile decides
  what ships in the Claude Desktop bundle. That is why the root `package.json`
  has an `overrides` entry pinning `@modelcontextprotocol/sdk`'s `zod` to `^4`:
  without it the SDK resolves to the zod 3 hoisted for the dev-only
  `@anthropic-ai/mcpb` CLI, and the bundle ships that copy.
- **`@seekstone/harness`** — the measurement suite. Runs from source via `tsx`
  (no build step; `tsc` is typecheck-only). It depends on `@seekstone/core` and
  also imports `packages/server/src` **directly** — the `seekstone` adapter
  benchmarks the server's tool functions in-process, and the retrieval eval's
  `--shipped` mode runs golden-set queries through the real `search` tool with
  `mode: semantic|hybrid` against the real per-vault embedding cache.

---

## 2. Server — layered architecture

Inside `packages/server/src`, the server is five layers (plus the opt-in
semantic index, 4b). State lives in one
`ServerContext` object that the bootstrap builds once and the watcher keeps
fresh; every tool reads from it.

```mermaid
flowchart TD
    subgraph boot["① Bootstrap / entry — index.ts"]
        cliargs["cli-args.ts<br/>version · help · init · init-help<br/>fetch-model intents"]
        envts["env.ts<br/>drop unfilled .mcpb placeholders<br/>warn on unknown on/off values"]
        scopew["scope-warnings.ts<br/>read-scope sanity warnings (not awaited)"]
        init["init.ts<br/>setup wizard"]
        fetchm["semantic/fetch-model.ts<br/>pinned sha256 model download<br/>(CLI-only; exits before serving)"]
        guards["process-guards.ts"]
        log["log.ts<br/>structured logger<br/>SEEKSTONE_LOG_LEVEL · SEEKSTONE_LOG_FILE<br/>SEEKSTONE_LOG_MAX_SIZE"]
        pol["policy.ts<br/>parseWritePolicy: SEEKSTONE_READ_ONLY<br/>SEEKSTONE_READ_PATHS · SEEKSTONE_WRITE_PATHS globs"]
        jrn["journal.ts<br/>Journal.open: pre-image blobs + JSONL manifest<br/>under .seekstone/history · SEEKSTONE_HISTORY<br/>SEEKSTONE_HISTORY_MAX_SIZE · SEEKSTONE_HISTORY_MAX_ENTRIES"]
        aud["audit.ts<br/>AuditLog.open: JSONL write receipts<br/>SEEKSTONE_AUDIT_FILE · SEEKSTONE_AUDIT_MAX_SIZE"]
        instr["instructions.ts<br/>resolveInstructions: SEEKSTONE_INSTRUCTIONS<br/>file → trimmed, ≤16 KB MCP instructions string"]
        tl["tool-list.ts<br/>ALL_TOOLS schemas · visibleTools(policy)"]
    end

    subgraph idx["② Index layer — index/"]
        build["build.ts<br/>buildIndex(vaultRoot)"]
        doc["doc.ts · excerpt.ts · resolve.ts · tags.ts<br/>backlinks.ts · generation.ts · types.ts"]
    end

    ctx["③ ServerContext (context.ts)<br/>vaultRoot · index (MiniSearch)<br/>notes Map · generation · backlinks Map · attachments · parkedPaths? · policy<br/>journal? · historyOffReason? · audit? · semantic?"]

    watch["④ Watcher — watcher.ts<br/>chokidar → incremental re-index<br/>(SEEKSTONE_WATCH_POLL=1 to stat-poll,<br/>SEEKSTONE_WATCH_POLL_INTERVAL ms, default 10s)"]

    sem["④b Semantic index — semantic/ (opt-in, SEEKSTONE_SEMANTIC=1)<br/>state.ts lifecycle (background build · debounced re-embeds)<br/>store.ts per-note chunk vectors · route.ts hybrid routing<br/>rerank.ts MaxSim rerank<br/>config.ts (SEEKSTONE_SEMANTIC_MODEL · SEEKSTONE_SEMANTIC_WEIGHTS · SEEKSTONE_MODEL_PATH · SEEKSTONE_CACHE_DIR) · excerpt.ts"]
    embcache[("Embedding cache<br/>~/.cache/seekstone (or SEEKSTONE_CACHE_DIR)<br/>vectors + chunk spans, keyed by (path, contentHash)<br/>a .bin + .json pair per embedder id")]

    subgraph disp["⑤ Dispatch — dispatch.ts"]
        dispatcher["dispatch(): timing · logging · errors<br/>read-only gate (WRITE_TOOLS)<br/>HANDLED_TOOLS (26) → run() switch"]
    end

    subgraph tools["Tools layer — tools/ (26)"]
        reads["READ-ONLY<br/>search · query_notes · context_pack<br/>read_note · read_notes · list_notes · list_tags · list_tasks<br/>vault_stats · outline_note · get_backlinks · get_links · resolve_note<br/>get_periodic_note (can create) · list_writes"]
        writes["WRITES (filesystem-direct)<br/>create_note · delete_note · move_note<br/>rename_heading · append_note · patch_note<br/>patch_frontmatter · replace_in_note<br/>append_periodic_note · update_task · undo_write"]
    end

    prims["Write primitives (shared by every write tool)<br/>policy.ts assertWritable · vault-path.ts resolveVaultPath<br/>symlinks.ts crossesLink · content-hash.ts (CAS)<br/>atomic-write.ts (temp file, fsync, rename) · dir-sync.ts (folder fsync, Linux)<br/>journal.ts journalWrite / begin() (pre-images before the first byte changes)<br/>tools/rewrite_links.ts (link-aware moves)"]

    vault[("Obsidian vault<br/>(filesystem)")]
    core2["@seekstone/core<br/>frontmatter · extract · outline · tasks · walk · embed"]

    boot --> build
    build --> ctx
    build -. uses .-> core2
    ctx --> watch
    watch -. maintains .-> ctx
    boot --> sem
    sem -. "serves ctx.semantic" .-> ctx
    watch -. noteChanged/noteRemoved .-> sem
    reads -. "mode: semantic / hybrid" .-> sem
    sem -. persists .-> embcache
    sem -. embed via .-> core2
    boot --> dispatcher
    dispatcher --> reads
    dispatcher --> writes
    reads --> ctx
    writes --> prims
    writes -. "update the index" .-> ctx
    reads -. "get_periodic_note createIfMissing" .-> prims
    prims --> vault
    writes -. uses .-> core2
    reads -. read body .-> vault
    build -. walk .-> vault
    watch -. watch .-> vault
```

**Layer responsibilities**

1. **Bootstrap (`index.ts`)** — the executable entry. Handles `version` / `help`
   / `init` / `fetch-model` CLI intents, which print and exit before any server
   starts. For an MCP session it then, in order:
   - cleans the environment (`env.ts`: drops unfilled `.mcpb` placeholders and
     warns on unrecognized on/off values), creates the logger and installs the
     process guards (a stray unhandled rejection must not kill a long-lived
     stdio session);
   - requires `SEEKSTONE_VAULT` and parses the write policy (`policy.ts`:
     `SEEKSTONE_READ_ONLY`, `SEEKSTONE_READ_PATHS`, `SEEKSTONE_WRITE_PATHS`);
   - builds the index, walking only the read scope, so hidden files are never
     read or indexed, and constructs the `ServerContext`;
   - opens the write journal (`journal.ts`: `SEEKSTONE_HISTORY`,
     `SEEKSTONE_HISTORY_MAX_SIZE`, `SEEKSTONE_HISTORY_MAX_ENTRIES`). It is
     skipped in read-only mode or when disabled. If the history path crosses a
     symlink, history is off for the session, an error is logged and write
     results say so;
   - opens the audit log when `SEEKSTONE_AUDIT_FILE` is set (`audit.ts`,
     `SEEKSTONE_AUDIT_MAX_SIZE`). An unwritable path is a hard boot failure;
   - optionally starts the semantic index (`SEEKSTONE_SEMANTIC=1`). A missing or
     broken model is a **hard boot failure** with an actionable message, since
     the user opted in explicitly;
   - starts the watcher, then logs read-scope warnings without waiting for them
     (`scope-warnings.ts`);
   - resolves the optional `instructions` string (`instructions.ts`:
     `SEEKSTONE_INSTRUCTIONS` names a file, read once, trimmed, capped at 16 KB;
     a relative path resolves against the vault root; a missing, unreadable or
     empty file means no instructions, never a boot failure);
   - wires the `@modelcontextprotocol/sdk` `Server` to a `StdioServerTransport`
     with `ListTools` and `CallTool` handlers. Once the client's `initialize`
     handshake completes, its name (`getClientVersion()?.name`, or `null`) is
     handed to the journal and the audit log.

   A **session** is one run of this process. `session.ts` picks its ID (8 hex
   characters) when the server starts, and the journal and audit log take it
   as an option. Every journal row and audit record carries `session` and
   `client`, and `list_writes` can filter by session (`"current"` is this
   process's).

   `ListTools` answers from `tool-list.ts` (`visibleTools(policy)`). In read-only
   mode the 11 write tools are unregistered entirely, not just rejected;
   `list_writes` is a read tool and stays.
2. **Index layer (`index/`)** — `buildIndex(vaultRoot)` walks the vault, parses
   each note, and returns a `MiniSearch` full-text index, a `notes` map
   (path → `IndexedNote`), a `backlinks` reverse-link map, and an
   `attachments` index of the non-note files (so `get_links` can resolve
   `![[diagram.png]]`). This is the in-memory model every read tool queries.
3. **`ServerContext` (`context.ts`)** — the single shared state bag:
   `{ vaultRoot, index, notes, generation, backlinks, attachments, parkedPaths?,
   policy, semantic?, journal?, historyOffReason?, audit? }`. No globals;
   it's threaded into every tool call. `generation` starts at 0 after the boot
   build and goes up by one whenever `notes`, a cached note's fields, or
   `backlinks` change. Only the helpers in `index/doc.ts` (`upsertDoc`,
   `removeDoc`, `replaceDoc`, `refreshCachedNote`) and `index/backlinks.ts`
   change those, and each one bumps; `index/index-guard.test.ts` fails on a
   direct `ctx.notes`/`ctx.backlinks` `set`/`delete` anywhere else.
   `index/generation.ts` caches whole-vault results by generation:
   `list_tags`' tag counts, `vault_stats`' totals (its `modified` counts
   depend on the clock and are counted on every call), and the resolve maps
   `get_links` uses. A repeat call on an unchanged vault reuses them. The
   caches hold counts and path/alias lookup maps, never note content.
   Attachments don't feed any cache, so attachment events don't bump.
4. **Watcher (`watcher.ts`)** — chokidar watches the vault and incrementally
   updates `index` / `notes` / `backlinks` / `attachments` so the in-memory model never goes
   stale during a session; when semantic search is enabled it also pokes the
   semantic index's debounced re-embed queue.

   **4b. Semantic index (`semantic/`, opt-in)** — a local Model2Vec embedder
   (`@seekstone/core/embed`; model fetched out-of-band by `seekstone
   fetch-model` into `<cache>/models/<model id>` — `potion-base-8M` by
   default, or the opt-in `potion-retrieval-32M` via `fetch-model --model` +
   `SEEKSTONE_SEMANTIC_MODEL`; overridable via `SEEKSTONE_MODEL_PATH` — never
   fetched by the running server; the `seekstone-semantic.mcpb` variant
   instead ships the model as shards inside the extension and
   `semantic/bundled-model.ts` reassembles them into the same location at
   boot when `SEEKSTONE_BUNDLED_MODEL_DIR` is set — disk-only, verified
   against the same pinned hashes) plus a
   per-note chunk-vector store. The loader quantizes the float32 embedding
   table to int8 with one scale per row (`core/src/embed/quantize.ts`), so the
   resident table is about a quarter of the file size;
   `SEEKSTONE_SEMANTIC_WEIGHTS=f32` keeps the float32 table, and the embedder
   id gains a `+f32` suffix so the two formats never share a cache file.
   Built in the background at boot (queries
   meanwhile get a structured `semantic_building` progress error); persisted
   to a per-vault `(path, contentHash)`-keyed cache of vectors + chunk spans
   under `SEEKSTONE_CACHE_DIR` (default `~/.cache/seekstone`) so restarts
   reload in milliseconds instead of re-embedding. Retrieval is a two-stage
   pipeline: a deliberate **brute-force cosine scan** (no ANN index —
   exhaustive over every chunk, ~13 ms warm at 10k notes) with max-pooling
   per note picks the top-50; then a **MaxSim late-interaction rerank**
   (`rerank.ts`, SHA-314) re-scores each candidate's winning chunk with
   token-level max-cosines. (A 1-hop graph-expansion stage, `expand.ts`,
   exists but is deliberately not wired in — the SHA-315 eval could not
   measure a gain on the committed fixture, whose links are random by
   design; see `packages/harness/fixtures/baseline-reports/EXPANSION-SHA-315.md`.)
   The winning chunk's recorded span makes the excerpt a direct slice of
   the matching passage. `search`'s `mode: semantic` runs this pipeline;
   `mode: hybrid` routes exact-title lookups to lexical and everything
   else here.
5. **Dispatch (`dispatch.ts`)** — the routing seam. `dispatch()` wraps the
   per-tool `run()` switch with `performance.now()` timing, structured logging
   (content/query args are debug-only — never logged at info), payload-byte
   measurement, and uniform error-to-`isError` handling — tools signal typed
   failures by throwing JSON envelopes (`hash_conflict`,
   `semantic_unavailable`, `semantic_building` with progress) that dispatch
   passes through as the error text. It is also where **read-only mode** is
   enforced: calls to any of the 11 `WRITE_TOOLS` are rejected, and
   `get_periodic_note`'s `createIfMissing` side effect is neutralized there too.
   Write-path scope is not checked here; each write tool calls `assertWritable`.
   `HANDLED_TOOLS` is the 26-name source of truth, kept
   in sync with the `ListTools` schemas in `tool-list.ts`.

The **tools** themselves are thin. Read tools answer from `ServerContext`.
`search` builds its excerpts from the in-memory note bodies in every mode;
`read_note`, `read_notes` and `outline_note` read the note from disk.
`get_periodic_note` is a read tool with one write path: `createIfMissing: true`
creates the note (read-only mode turns the option off).

Write tools change the vault filesystem through a shared set of write
primitives:

- the policy check (`policy.ts` `assertWritable`, called by each tool;
  dispatch itself only enforces read-only mode);
- path containment (`vault-path.ts`) and the symlink check (`symlinks.ts`
  `crossesLink`: no path that crosses a symlink below the vault root is read,
  written or indexed. The one exception is Obsidian's two settings files that
  periodic notes read, `.obsidian/daily-notes.json` and the periodic-notes
  plugin's `data.json`: they may be links, and only a regular file of at most
  1 MB is read. See [`WRITE-SAFETY.md`](WRITE-SAFETY.md) for the full rule);
- optional compare-and-swap via `prevHash` on every write tool except
  `undo_write`, moves and deletes included (`create_note` only with
  `overwrite: true`), with results returning a `contentHash`
  (`content-hash.ts`);
- the write journal (`journal.ts`). When history is on, every write tool stores
  the pre-image of each file it will touch before the first vault byte changes
  (`journalWrite` for single-file tools; `ctx.journal.begin()` for multi-file
  ones, which compute every rewrite first and journal them under one `seq`), so
  `undo_write` can restore every file of the operation byte-for-byte. The
  journal records the note, not the copy a recoverable `delete_note` puts in
  `.trash/`, so undoing that delete brings the note back and leaves the copy;
- a crash-safe file write (`atomic-write.ts`): temp file, fsync, rename, and on
  Linux an fsync of the folder (`dir-sync.ts`).

Tools that edit an existing note parse it with `@seekstone/core` so the
frontmatter they don't change stays byte-for-byte. After writing, each tool
updates the in-memory index itself rather than waiting for the watcher.

When `SEEKSTONE_AUDIT_FILE` is set, the dispatcher (the one point every write
call passes through) appends one JSONL audit record per write call, ok or
refused, from the tool's `audit` detail plus the journal's hash pair
(`audit.ts`).

`delete_note` moves notes to the vault's `.trash/` folder rather than unlinking
(unless `permanent: true`). `move_note` and `rename_heading` rewrite inbound
references: link targets on moves (`tools/rewrite_links.ts`) and `#heading`
fragments on renames.

---

## 3. Request flow (a `tools/call`)

```mermaid
sequenceDiagram
    autonumber
    participant Client as MCP client<br/>(Claude Desktop, etc.)
    participant SDK as MCP SDK Server<br/>(stdio transport)
    participant D as dispatch()
    participant T as tool handler
    participant Ctx as ServerContext<br/>(index · notes · backlinks)
    participant Sem as Semantic index<br/>(embedder · chunk vectors, opt-in)
    participant FS as Vault (filesystem)

    Note over SDK,Ctx: Boot once. buildIndex(vaultRoot) populates ServerContext.<br/>With SEEKSTONE_SEMANTIC=1 the semantic index builds in the background<br/>(a warm cache loads in ms, queries during the build get a progress error).<br/>The watcher keeps both fresh thereafter.

    Client->>SDK: CallToolRequest { name, args }
    SDK->>D: dispatch(ctx, name, args, log)
    D->>D: start timer · safe-meta log
    alt write tool and SEEKSTONE_READ_ONLY
        D->>D: append audit record (policy_denied), if auditing
        D-->>SDK: { isError: true }
    else call allowed
        D->>T: run() switch → zod parse → tool(ctx, input)
        alt read tool (search, read_note, …)
            T->>Ctx: query index / notes / backlinks
            T-->>FS: read the note (read_note, read_notes, outline_note)
            opt search mode: semantic / hybrid
                T->>Sem: embedQuery → topNotes (cosine scan) → rerank
                Note right of Sem: not enabled or still building →<br/>semantic_unavailable or<br/>semantic_building error
            end
        else write tool (append_note, patch_note, …)
            T->>T: assertWritable → resolveVaultPath
            T->>FS: read the current note
            T->>T: prevHash CAS check (if given)
            T->>FS: journal the pre-image (if history is on)
            T->>FS: change the vault (atomic write or rename)
            T->>Ctx: update the in-memory index
        end
        T-->>D: ToolResult { content }
        D->>D: log tool ok { durationMs, resultBytes }
        D->>D: write tools: append audit record, if auditing
        D-->>SDK: ToolResult
    end
    SDK-->>Client: CallToolResult
```

`ListToolsRequest` is answered from `tool-list.ts` (`visibleTools(ctx.policy)`)
— all 26 tools normally, only the 15 read tools in read-only mode. On error,
`dispatch()` catches and returns `{ isError: true, content: [...] }` rather
than throwing — the session stays alive. Typed failures arrive as JSON in the
error text: `hash_conflict` (stale `prevHash`), `undo_conflict` (file changed
since the journaled write), `entry_evicted`, `semantic_unavailable`
(semantic mode requested but not enabled), `semantic_building`
(index still embedding; includes done/total progress) and `audit_failed`
(the audit record could not be written).

---

## 4. Harness — measurement architecture

The harness measures five things behind one CLI: the vault profile, speed and
payload (bench), write safety, retrieval quality and schema tax. The same CLI
builds the fixtures they run on. Bench and safety drive every server through one
`Backend` contract, a small `search / read / write / list` core plus optional
methods. That lets each competing Obsidian-MCP approach be measured against
seekstone on equal footing, with **payload bytes captured at the boundary** as
the headline "context tax" metric. The other three don't use it: the
**profiler** only walks the vault, the **retrieval eval** calls server internals
directly (it measures ranking quality, hit@5 and MRR@10 against a committed
golden query set), and **schema-tax** talks to the built server over MCP stdio
and measures the tool list a client loads at session start.

```mermaid
flowchart TD
    cli["CLI — cli.ts (cac)<br/>profile · bench · scenarios · safety · compare<br/>scenarios-compare · schema-tax · read-scope<br/>scale-render · gen-vault · fetch-corpus · verify-corpus-mirror<br/>publish-corpus · fetch-models · retrieval"]

    backend["Backend contract — bench/backend.ts<br/>search · read · write · list<br/>+ optional tool methods (incl. contextPack)<br/>+ optional write-safety ops (delete/create/CAS/undo/task)<br/>every method → BackendResponse{ result, payloadBytes }"]

    subgraph inproc["In-process adapters"]
        fs["fs<br/>standalone MiniSearch"]
        seek["seekstone<br/>calls server tool fns in-process"]
    end
    subgraph extern["Process / network adapters"]
        rest["rest → Local REST API plugin<br/>(undici, self-signed TLS)"]
        mcp["mcpvault · mcp-obsidian · obsidian-mcp<br/>obsidian-mcp-pro · obsidian-mcp-rs · obsidian-tc<br/>obsidian-mcp-server<br/>(MCP-over-stdio via McpSubprocess)"]
    end

    subgraph modules["Measurement modules"]
        profiler["profiler/<br/>walk · aggregate → VaultStats"]
        bench["bench/<br/>runN cold/warm → BenchmarkSummary<br/>scenarios (tokens-per-task) → ScenarioSummary<br/>report · compare · scaling · timer"]
        safety["safety/<br/>copyVault → runSafety ops → SafetySummary<br/>byte ops: identity · body-append · fm-edit<br/>patch-note · replace-in-note<br/>behavioral ops: recoverable-delete<br/>create-no-clobber · cas-conflict (write · move · delete)<br/>undo-roundtrip · task-toggle<br/>+ read-scope no-leak check"]
        retrieval["retrieval/<br/>golden set → lexical · semantic · hybrid conditions<br/>hit@5 · MRR@10 per subset · warm latency<br/>two pre-registered gates · --experiments · --shipped"]
        schematax["schema-tax/<br/>served tool list → bytes and tokens per tool"]
    end

    fixtures["fixtures/<br/>EB1911 corpus → 10k-note synthetic vault<br/>generate · prng · tags · parse-volume · corpus<br/>(Gutenberg + immutable mirror release, SHA-464)<br/>models.ts → pinned Model2Vec downloads (gitignored)"]
    queries["queries/ — committed methodology artifacts<br/>default · tasks · vault-1k/5k · golden.json (150 queries, dev/holdout split)"]
    reports["reports & committed baselines<br/>*.json + *.md"]
    vaultfx[("fixtures/vault<br/>generated benchmark vault")]
    srv["packages/server<br/>src (imported) and dist (booted)"]

    cli --> profiler
    cli --> bench
    cli --> safety
    cli --> retrieval
    cli --> schematax
    cli --> fixtures
    cli --> backend
    backend --> inproc
    backend --> extern
    bench --> backend
    safety --> backend
    bench --> reports
    safety --> reports
    profiler --> reports
    retrieval --> reports
    fixtures -. generates .-> vaultfx
    schematax --> reports
    fixtures -. models .-> retrieval
    queries -. methodology .-> bench
    queries -. golden set .-> retrieval
    retrieval -. "imports server/src" .-> srv
    seek -. "imports server/src" .-> srv
    schematax -. "boots the built server over stdio" .-> srv
    safety -. "read-scope boots the built server" .-> srv
```

- **`Backend` contract** (`bench/backend.ts`) — a tiny required core:
  `search`, `read`, `write`, `list`, plus optional extended tools
  (`listTags`, `listTasks`, `contextPack`, `readMany`, `outline`, `getBacklinks`,
  `getLinks`, `getPeriodicNote`, `vaultStats`, `searchStream`, `close`) and optional
  write-safety methods (`deleteNote`, `createNote`, `readWithHash`, `casWrite`,
  `casMove`, `casDelete`, `undoLastWrite`, `updateTask` — declaring one claims
  the guard) that drive the behavioral safety matrix. Every call returns
  `BackendResponse<T> = { result, payloadBytes, payloadText? }`, so the raw
  bytes a backend served are recorded at the boundary.
- **Adapters** split into **in-process** (`fs`, `seekstone` — zero IPC, the most
  honest measure of seekstone's own algorithms) and **process/network**
  (`rest` over undici; the MCP-over-stdio family sharing one `McpSubprocess`
  transport helper).
- **profiler** walks a vault and aggregates a content-shape `VaultStats`.
- **bench** runs each measurement N times, splitting **cold** (run 1) from
  **warm** (runs 2..N) so a cheap warm number can't hide a brutal cold start,
  and renders per-adapter + cross-adapter (`compare`) + multi-scale (`scaling`)
  reports.
- **safety** copies the vault to a scratch dir and runs ten op kinds: five
  byte-faithful round-trips (proving frontmatter stays byte-identical) plus
  five behavioral ops proving recoverable deletes, no-clobber creates,
  compare-and-swap conflict detection — the `cas-conflict` op probes all three
  CAS guards (stale-hash write, move, and delete must each be refused) —
  byte-identical undo (`undo-roundtrip`), and single-character task toggles
  with a refused stale `expectText` (`task-toggle`). The separate `read-scope`
  command boots the built server over stdio with `SEEKSTONE_READ_PATHS` hiding a
  folder, calls every served tool, and fails if anything from the hidden note
  shows up in a response.
- **retrieval** scores retrieval *quality* against `queries/golden.json`
  (150 hand-authored queries: 90 description-style semantic, 30 exact-term
  lexical controls, 30 topical, each with an immutable dev/holdout split;
  drift-guarded in CI). It always runs the lexical, semantic and equal-weight
  RRF (`hybrid-rrf`) conditions and computes two pre-registered gates in code.
  The first (SHA-257) judges `hybrid-rrf`: it must gain ≥ +10 pts hit@5 on the
  semantic subset and regress ≤ 2 pts on the lexical subset, and warm semantic
  p95 must stay ≤ 15 ms at 10k notes. Gate v2 (SHA-316) judges the shipped
  hybrid mode on the holdout split: beat `obsidian-tc-graph` on overall hit@5,
  keep the exact-term subset at 100%, keep warm p95 ≤ 30 ms, and add no runtime
  dependency. It is reported only when a run includes both of those conditions.
  `--experiments` adds the other recipe candidates (query routing, the one that
  shipped, plus weighted-sum and pooling variants), reported and never gated.
  `--shipped` reruns every query through the server's real `search` tool and the
  real per-vault embedding cache, which persists outside the repo
  (`SEEKSTONE_CACHE_DIR`). (`safety`, `read-scope` and `schema-tax` also write
  scratch vaults to the OS temp dir.) The committed baseline is
  `fixtures/baseline-reports/retrieval-eval.{json,md}`, produced with
  `--model potion-retrieval-32M,potion-base-8M --shipped --split all`.
- **schema-tax** measures the session-start cost of what the server serves: it
  boots the built server over stdio in read-write and read-only mode, reads
  `tools/list` (plus the prompt and resource lists when advertised), and
  records bytes and tokens per tool. The committed baseline feeds
  `benchmarks.json`, and CI's `schema-tax --check` fails when the served lists
  stop matching it.
- **fixtures** generate the committed, personal-data-free 10k-note synthetic
  vault from the public-domain 1911 Encyclopædia Britannica (deterministic,
  seed 42 — hence the custom `prng`, since `Math.random()` is banned harness-wide).

---

## 5. Quality and CI

Nothing reaches `main` without passing the required checks: tests on three OSes, the changeset check, CodeQL, the CodSpeed speed gate on the hot-path benchmarks in `packages/server/src/bench/` (`*.bench.ts`, run with `npm run bench -w seekstone`), and the quality rules (no weakened tests, flaky check, and the factory's scope lock, size limit and failing-test-first). The review gate (`review-gate.yml`, `scripts/review-gate.mjs`), which needs CodeRabbit's approval of the PR's latest changes, also runs on every PR, but the branch ruleset does not require it yet, and unresolved review threads don't block a merge either. The Linux test leg also runs conformance, the write-safety baseline, schema-tax, docs-sync, the diagram check and coverage gates. The factory workflow (`factory.yml`, `scripts/factory/`) turns a Linear ticket into a PR under the same checks, with the Linear key and the push token kept out of the job where the agent runs. `factory-followup.yml` keeps the PR a draft until CI passes and CodeRabbit has reviewed the head commit, starts a fix run for a failing check, and runs one round on CodeRabbit's open findings before it marks the PR ready. [`QUALITY-GATES.md`](QUALITY-GATES.md) covers each check and how to operate the factory.

## 6. The thesis: filesystem-direct vs REST-proxy

The whole project exists to demonstrate one claim: **filesystem-direct beats the
REST-proxy approach, and the win is mostly payload size ("context tax"), not raw
CPU.** This is the shape the harness measures.

```mermaid
flowchart LR
    agent["LLM agent"]

    subgraph seekpath["seekstone — filesystem-direct"]
        direction TB
        s1["one MCP server process (stdio)"]
        s2["in-memory index (MiniSearch)<br/>+ opt-in local embeddings<br/>+ direct file reads"]
        s3["slim payload<br/>~120-char ranked excerpts,<br/>not whole notes"]
        s1 --> s2 --> s3
    end

    subgraph restpath["REST-proxy — the common approach"]
        direction TB
        r1["MCP server"]
        r2["HTTP round-trip → Obsidian<br/>Local REST API plugin"]
        r3["fat payload<br/>full-note JSON, plugin envelope"]
        r1 --> r2 --> r3
    end

    vault[("Obsidian vault")]

    agent --> s1
    agent --> r1
    s2 --> vault
    r2 --> vault
    s3 -->|"low context tax ✅"| agent
    r3 -->|"high context tax ❌"| agent

    classDef good fill:#1a7f37,stroke:#0b3d91,color:#fff;
    classDef bad fill:#cf222e,stroke:#82071e,color:#fff;
    class s3 good;
    class r3 bad;
```

seekstone needs **no running Obsidian instance and no plugin** — it reads the
vault directly and returns only what the agent needs. The REST-proxy path
requires Obsidian open with the Local REST API plugin, and tends to return
whole-note payloads through an HTTP envelope. The harness quantifies the gap;
the committed baseline reports under
[`packages/harness/fixtures/baseline-reports/`](../packages/harness/fixtures/baseline-reports)
are the receipts.

---

## The 26 tools

| Tool | Kind | Purpose |
| --- | --- | --- |
| `search` | read | Ranked search; `mode`: `lexical` (default) / `semantic` / `hybrid` (opt-in via `SEEKSTONE_SEMANTIC=1`); returns ~120-char excerpts (tunable), not full notes |
| `query_notes` | read | Structured metadata query: frontmatter predicates + mtime/size/tag/folder filters; compact rows, no note content |
| `context_pack` | read | Byte-budgeted context pack for a question: ranked excerpts + link-neighborhood summaries + follow-up sources in one call |
| `read_note` | read | Read a note, or one section, block or line range of it (optionally with frontmatter); returns a `contentHash` |
| `read_notes` | read | Batch-read up to 20 notes or spans under one byte budget (each item via `read_note`) |
| `list_notes` | read | Enumerate notes, optionally by folder |
| `list_tags` | read | All tags with usage counts |
| `list_tasks` | read | Checkbox tasks as compact rows (path, line, state, text, heading) from the warm index; filter by note/folder/tag/mtime/state |
| `vault_stats` | read | Vault size and shape (note/folder/tag/link counts, byte sizes, 1/7/30-day change counts) from one pass over the warm index |
| `outline_note` | read | Heading tree + block anchors, no body |
| `get_backlinks` | read | Reverse-link lookup for a note |
| `get_links` | read | Outgoing wikilinks/embeds of a note |
| `resolve_note` | read | Reference (name/path/alias) → canonical path(s) with provenance |
| `get_periodic_note` | read | Resolve today's / a given date's periodic note; `createIfMissing: true` creates it (ignored in read-only mode) |
| `list_writes` | read | Recent journal entries (seq, tool, paths, undoable, session, client), optionally one session's — metadata only |
| `create_note` | write | Create a new note |
| `delete_note` | write | Move a note to `.trash/` (recoverable); `permanent: true` unlinks (still undoable via the journal); optional `prevHash` CAS guard |
| `move_note` | write | Move/rename a note, rewriting inbound links in other notes; optional `prevHash` CAS guard |
| `rename_heading` | write | Rename a heading, rewriting `[[note#heading]]` links and embeds vault-wide |
| `append_note` | write | Append to a note body |
| `patch_note` | write | Targeted body edit by heading/block |
| `patch_frontmatter` | write | Edit frontmatter, preserving key order/comments |
| `replace_in_note` | write | Find/replace within a note |
| `append_periodic_note` | write | Append to today's / a given date's periodic note |
| `update_task` | write | Set one checkbox's state by path + line — a single-character rewrite, everything else byte-identical; `expectText` guard + optional `prevHash` CAS |
| `undo_write` | write | Restore every file a journaled write touched to its pre-image (checks every file against the journal before writing any, `force` to override); self-journaling so undo of an undo redoes |

The list is mirrored in `dispatch.ts` (`HANDLED_TOOLS`) and the `ListTools`
schemas in `tool-list.ts`; `docs/REGISTRIES.md` carries the same count and CI
guards (`check-registries-tools.mjs`, `check-docs-sync.mjs`) keep the counts in
sync across docs. Benchmark figures follow the same rule: `benchmarks.json` at
the repo root is generated from the committed harness baselines
(`scripts/build-benchmarks-json.mjs`, CI-checked for staleness) and
`check-docs-sync.mjs` asserts every headline number in the README, `llms.txt`
and the npm surfaces equals it — the site vendors the same file.
