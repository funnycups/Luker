# `@funnycups/luker-cli`

Command-line client and stdio MCP server for [Luker](https://github.com/funnycups/Luker). Connect external AI coding agents and MCP clients to a running Luker server with your account's permissions.

## Install

```bash
npm install -g @funnycups/luker-cli
```

Or run directly with `npx`:

```bash
npx -y @funnycups/luker-cli --help
```

## Quick Start

```bash
# Local single-user server
luker-cli env --url http://127.0.0.1:8000

# Remote or multi-user server (browser approval)
luker-cli auth login --url https://luker.example.com

# Install the built-in AI agent skill
luker-cli skill install

# Print MCP client config (add --npx for zero-install)
luker-cli mcp print-config
```

## Documentation

[luker.cups.moe/advanced/workbench/cli-and-mcp](https://luker.cups.moe/advanced/workbench/cli-and-mcp)

## License

AGPL-3.0-or-later
