# Connect cimigraph to Kilo Code via MCP

Install the [local CLI](../README.md) and confirm that `cimigraph` is on the extension host's PATH. Run `cimigraph analyze` in the target repository before testing the connection.

## Where Kilo Stores MCP Config

Kilo Code stores MCP server configuration in its main config file. For the VS Code extension, config can be stored at either the global or project level.

| Scope | Config path |
| --- | --- |
| Global | `~/.config/kilo/kilo.jsonc` |
| Project | `kilo.jsonc` or `.kilo/kilo.jsonc` in the project root |

See the [Kilo configuration guide](https://kilo.ai/docs/automate/mcp/using-in-kilo-code) for details.

## Add cimigraph as an MCP Server

Kilo supports local MCP servers through STDIO, and cimigraph should be added as a local server under the `mcp` key in `kilo.jsonc`. Use the following configuration.

```jsonc
{
  "mcp": {
    "cimigraph": {
      "type": "local",
      "command": ["cimigraph", "mcp"],
      "enabled": true,
      "timeout": 10000
    }
  }
}
```

## Check It Through the Kilo UI

1. Restart the Kilo Code extension or reload the VS Code window.
2. In Kilo Code settings, open **Agent Behaviour → MCP Servers**.
3. Check that `cimigraph` is enabled and shows **connected**. You can edit or remove the server from this panel.

## Test the Connection

Open the indexed repository in VS Code. Ask Kilo chat to explain a file from the repository using cimigraph. Approve the tool call if prompted and check that the answer refers to that file.

## Troubleshooting

1. If the server shows `failed`, check the CLI output and confirm the command and paths are correct.
2. If no tools appear, confirm the MCP server is enabled and cimigraph is exposing the expected tools.
3. If Kilo does not automatically select cimigraph, note the exact settings you changed and mark them as an observed workaround.
