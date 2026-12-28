# cimigraph — Cursor integration

Static config that adds cimigraph knowledge-graph augmentation and skill files to Cursor.

> **Hooks require Cursor 2.4+.** Earlier versions don't expose `postToolUse` and the hook will silently no-op.

## What you get

| Layer                     | What it does                                                                                                                                                                                                                                                                                     | How it's installed                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| **MCP**                   | `cimigraph` MCP server with 19 tools (`query`, `context`, `impact`, `detect_changes`, `rename`, …)                                                                                                                                                                                                | `npx cimigraph setup` writes `~/.cursor/mcp.json` automatically.             |
| **Skills**                | All bundled markdown skills (`/cimigraph-exploring`, `/cimigraph-debugging`, `/cimigraph-impact-analysis`, `/cimigraph-refactoring`, `/cimigraph-guide`, `/cimigraph-cli`, `/cimigraph-review`, `/cimigraph-plan`, `/cimigraph-work`, `/cimigraph-lfg`, `/cimigraph-pdg-query`, `/cimigraph-taint-analysis`) | `npx cimigraph setup` copies them to `~/.cursor/skills/cimigraph/`.           |
| **Hooks** _(this README)_ | `postToolUse` hook that enriches `Shell` / `Read` / `Grep` tool calls with graph context — same augmentation Claude Code gets                                                                                                                                                                    | **Manual** — copy the files described below into your project's `.cursor/`. |

## Hook install

Cursor 2.4+ reads `.cursor/hooks.json` from the project root and runs hook commands with the project root as the working directory ([docs](https://cursor.com/docs/agent/hooks)).

From this repo's `cimigraph-cursor-integration/hooks/`, copy the files below into your **project root**:

```text
<your-project>/
├── .cursor/
│   └── hooks.json              ← from cimigraph-cursor-integration/hooks/hooks.json
└── hooks/
    ├── cimigraph-hook.cjs       ← from cimigraph-cursor-integration/hooks/cimigraph-hook.cjs
    ├── hook-lock.cjs           ← from cimigraph-cursor-integration/hooks/hook-lock.cjs
    └── registry-query.cjs       ← from cimigraph-cursor-integration/hooks/registry-query.cjs
```

Equivalent shell commands (run from your project root, with `$CIMIGRAPH_REPO` pointing at a clone of this repo):

```bash
mkdir -p .cursor hooks
cp "$CIMIGRAPH_REPO/cimigraph-cursor-integration/hooks/hooks.json"        .cursor/hooks.json
cp "$CIMIGRAPH_REPO/cimigraph-cursor-integration/hooks/cimigraph-hook.cjs" hooks/cimigraph-hook.cjs
cp "$CIMIGRAPH_REPO/cimigraph-cursor-integration/hooks/hook-lock.cjs"     hooks/hook-lock.cjs
cp "$CIMIGRAPH_REPO/cimigraph-cursor-integration/hooks/registry-query.cjs" hooks/registry-query.cjs
```

If you already have a `.cursor/hooks.json`, merge the `hooks.postToolUse` array rather than overwriting.

### Verify

1. Index the project: `npx cimigraph analyze` (on npm 11.x, `npx` can crash during install — use `pnpm --allow-build=@ladybugdb/core --allow-build=cimigraph --allow-build=tree-sitter dlx cimigraph@latest analyze` instead; see [#1939](https://github.com/Skuraa/cimigraph/issues/1939))
2. Reload the Cursor window so it picks up the new hook config.
3. Ask the agent something that triggers `Read` / `Grep` / `Shell rg`. You should see a `[cimigraph]` block appended to the tool result.
4. Diagnose silent no-ops by setting `CIMIGRAPH_DEBUG=1` in your shell environment — the hook will write Cursor's raw event payload to stderr so you can verify field names.

### What's installed manually vs. automated

| Step                                                                                                                                          | Automated by `cimigraph setup`? |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `~/.cursor/mcp.json`                                                                                                                          | ✅                             |
| `~/.cursor/skills/cimigraph/*`                                                                                                                 | ✅                             |
| `<project>/.cursor/hooks.json` + `<project>/hooks/cimigraph-hook.cjs` + `<project>/hooks/hook-lock.cjs` + `<project>/hooks/registry-query.cjs` | ❌ — copy manually (see above) |

Hook install is per-project (Cursor scopes hooks to a project root); skills and MCP config are global.

## Hook contract

The hook receives a JSON event on stdin matching Cursor 2.4's `postToolUse` shape:

```json
{
  "tool_name": "Grep" | "Read" | "Shell",
  "tool_input": { /* tool-specific */ },
  "tool_output": { /* optional */ },
  "cwd": "/absolute/path/to/project"
}
```

It writes augmentation context to stdout as:

```json
{ "additional_context": "[cimigraph] …" }
```

Empty stdout means "no augmentation, continue normally" — the hook never blocks the tool.

### Pattern extraction per tool

| Tool    | Pattern source                                                                                                         | Notes                                                                                                |
| ------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Grep`  | `tool_input.query` (also `pattern`, `regex`, `q`, `search`, `searchQuery`)                                             | Last-resort fallback: longest string value in `tool_input` (≥ 3 chars).                              |
| `Read`  | basename of `tool_input.target_file` (also `file_path`, `filePath`, `path`, `file`), stripped to identifier characters | `auth/handler.ts` → `handler`.                                                                       |
| `Shell` | First positional argument, or `-e` / `--regexp` value, of an `rg` / `grep` that starts `tool_input.command` (after `NAME=value` assignments and wrappers such as `npx`, `sudo`, `env`) | Best-effort tokenizer; quoted patterns stay whole (`rg "User Service"`). A search after `&&`, `;`, `\|\|` or `\|` (`cd src && rg x`, `git log \| grep fix`) gets no pattern. |

## Troubleshooting

- **Nothing happens** — Confirm Cursor is on 2.4+ and the project root has `.cursor/hooks.json` plus the hook files at `hooks/cimigraph-hook.cjs`, `hooks/hook-lock.cjs`, and `hooks/registry-query.cjs`. Then `npx cimigraph list` to confirm the project is indexed.
- **`cimigraph` not found** — The hook prefers a locally-resolvable `cimigraph/dist/cli/index.js` and falls back to `npx -y cimigraph`. Install globally with `npm i -g cimigraph` to skip the npx cold-start latency.
- **Wrong pattern extracted** — Set `CIMIGRAPH_DEBUG=1` and run a tool call. The raw stdin payload is logged to stderr; use it to confirm Cursor's actual `tool_input` field names against the table above. If they differ, file an issue with the captured payload.
