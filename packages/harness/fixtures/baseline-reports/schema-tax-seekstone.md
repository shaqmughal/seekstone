# Schema tax — seekstone

What a client can load into context when a session starts, before any tool is called: the name, description and input schema of every tool the server offers, its instructions string if it sends one, and any prompts and resources it advertises.

| Mode | Tools | Tool list | Tokens (approx) | Instructions | Prompts | Resources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Read-write (default) | 26 | 25.9 KB | 5,842 | none | none | none |
| Read-only (`SEEKSTONE_READ_ONLY=1`) | 15 | 14.8 KB | 3,361 | none | none | none |

## Per tool — Read-write (default)

Most expensive first.

| Tool | Bytes | Tokens (approx) | Share |
| --- | ---: | ---: | ---: |
| `query_notes` | 2,155 | 480 | 8.2% |
| `read_notes` | 1,797 | 417 | 7.1% |
| `context_pack` | 1,666 | 357 | 6.1% |
| `patch_note` | 1,572 | 342 | 5.8% |
| `list_tasks` | 1,356 | 324 | 5.5% |
| `replace_in_note` | 1,333 | 287 | 4.9% |
| `read_note` | 1,223 | 273 | 4.7% |
| `search` | 1,185 | 265 | 4.5% |
| `update_task` | 1,150 | 259 | 4.4% |
| `rename_heading` | 1,104 | 243 | 4.1% |
| `undo_write` | 1,077 | 243 | 4.1% |
| `move_note` | 1,104 | 230 | 3.9% |
| `append_periodic_note` | 1,017 | 225 | 3.8% |
| `create_note` | 959 | 210 | 3.6% |
| `get_periodic_note` | 878 | 193 | 3.3% |
| `resolve_note` | 880 | 191 | 3.3% |
| `delete_note` | 703 | 158 | 2.7% |
| `patch_frontmatter` | 706 | 156 | 2.7% |
| `list_tags` | 674 | 149 | 2.5% |
| `get_backlinks` | 680 | 148 | 2.5% |
| `list_writes` | 675 | 147 | 2.5% |
| `outline_note` | 732 | 145 | 2.5% |
| `append_note` | 630 | 139 | 2.4% |
| `list_notes` | 510 | 113 | 1.9% |
| `get_links` | 420 | 91 | 1.6% |
| `vault_stats` | 338 | 80 | 1.4% |

## Per tool — Read-only (`SEEKSTONE_READ_ONLY=1`)

Most expensive first.

| Tool | Bytes | Tokens (approx) | Share |
| --- | ---: | ---: | ---: |
| `query_notes` | 2,155 | 480 | 14.2% |
| `read_notes` | 1,797 | 417 | 12.4% |
| `context_pack` | 1,666 | 357 | 10.6% |
| `list_tasks` | 1,356 | 324 | 9.6% |
| `read_note` | 1,223 | 273 | 8.1% |
| `search` | 1,185 | 265 | 7.9% |
| `get_periodic_note` | 878 | 193 | 5.7% |
| `resolve_note` | 880 | 191 | 5.7% |
| `list_tags` | 674 | 149 | 4.4% |
| `get_backlinks` | 680 | 148 | 4.4% |
| `list_writes` | 675 | 147 | 4.4% |
| `outline_note` | 732 | 145 | 4.3% |
| `list_notes` | 510 | 113 | 3.4% |
| `get_links` | 420 | 91 | 2.7% |
| `vault_stats` | 338 | 80 | 2.4% |

> **Method.** Tool list as served over MCP stdio (tools/list, all pages), each tool compact-JSON serialized; totalBytes/totalTokens cover the whole tools array, perTool covers each tool on its own (per-tool tokens do not sum exactly to the total). prompts/list, resources/list and resources/templates/list are measured the same way when the server advertises them. Tokens: tiktoken cl100k_base.
> Clients reformat these definitions before passing them to a model, and some (Claude Code with tool search, for one) load only tool names until a tool is needed, so treat these counts as an upper bound that varies by client and model. Comparisons between servers measured the same way still hold.
