# RivetOS (archived)

**This repository is archived and read-only. Active development moved to [RivetHub](https://github.com/Rivethub/rivethub-runtime) ([rivethub.io](https://rivethub.io)).**

This repository holds the earlier TypeScript/container agent runtime (`rivetos`). RivetHub is now a standalone Rust memory runtime (`rh`) in [Rivethub/rivethub-runtime](https://github.com/Rivethub/rivethub-runtime), Apache-2.0 licensed.

- **Product & setup guide:** [rivethub.io](https://rivethub.io) ([Get started](https://rivethub.io/start.html))
- **Developer documentation:** [rivethub.dev](https://rivethub.dev) ([Quickstart](https://rivethub.dev/quickstart.html))
- **Runtime source & releases:** [Rivethub/rivethub-runtime](https://github.com/Rivethub/rivethub-runtime)
- **Issues & help:** [Rivethub/rivethub-runtime/issues](https://github.com/Rivethub/rivethub-runtime/issues)

## What RivetHub (`rh`) is today

`rh` captures coding-agent sessions (prompts, replies, tool calls, and results) into one record on hardware you control, and serves that record back over MCP.

- **One binary, SQLite or Postgres:** Standalone installs store everything in `~/.rivethub/memory.sqlite` with no account, database server, or model required to start. Multi-machine or team setups share a Postgres datahub with forced row-level security.
- **Capture and backfill:** Hooks, plug-ins, and `rh capture backfill` support Claude Code, Codex, Grok Build, OpenCode, and DeepSeek Harness.
- **MCP recall:** `rh harness connect` also wires MCP recall (`memory_search`, `memory_browse`, `memory_get_full`, `memory_stats`, `memory_tags`, `wiki_search`, `wiki_read`) for Cursor, Kimi Code, Oh My Pi, and Hermes, and any MCP client can connect to `rh mcp`.
- **What moved out:** `rh` is the memory layer on its own. Live agent loops, chat, terminals, and peer task delegation are no longer part of `rh`.
- **Desktop app & hosted option:** A Linux desktop app is in preview with no release yet, and a hosted option is in development with nothing to sign up for today.

## Install RivetHub (`rh`)

On Linux (glibc 2.35+) or macOS (or Windows under WSL):

```bash
curl -fsSL https://get.rivethub.io/local.sh | bash
rh capture backfill
rh harness connect claude-code
```

`get.rivethub.io/local.sh` downloads the latest regular `rh` release from [Rivethub/rivethub-runtime/releases](https://github.com/Rivethub/rivethub-runtime/releases), verifies `SHA256SUMS`, installs `rh` and `rivethub-migrate` into `~/.local/bin`, and starts a local node on `127.0.0.1:5174`. It does **not** clone this repository or install an AppImage.

See [rivethub.io/start.html](https://rivethub.io/start.html) or [rivethub.dev/quickstart.html](https://rivethub.dev/quickstart.html) for full setup and verification steps. If you are migrating an existing `rivetos` node, see [docs/migrating-to-rivethub.md](docs/migrating-to-rivethub.md).

---

## Legacy RivetOS monorepo (historical reference)

The sections below describe the archived TypeScript monorepo in this repository for historical reference and migration.

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue.svg)](https://www.typescriptlang.org)
[![Nx](https://img.shields.io/badge/Nx-22-blue.svg)](https://nx.dev)

### Monorepo structure

```
rivetOS/
├── packages/
│   ├── types/          # Interfaces & contracts (depends only on den-protocol)
│   ├── core/           # Domain logic, agent loop, runtime, observability
│   ├── boot/           # Composition root, plugin wiring, validation
│   ├── cli/            # CLI commands (rivetos start/stop/init/doctor/...)
│   ├── aisdk/          # AI SDK adapter (messages, stream parts)
│   ├── workflows/      # Workflows v1 engine
│   ├── wiki-core/      # Memory wiki page model
│   ├── den-protocol/   # rivet-den event protocol + room-state reducer
│   ├── gateway-client/ # Typed HTTP+WS client for the gateway API
│   ├── mcp/            # MCP primitives shared by the sidecar and clients
│   ├── mcp-v2/         # Era-negotiating MCP surface built on mcp
│   └── nx-plugin/      # @rivetos/nx generators, executors, dev tooling
├── plugins/
│   ├── channels/       # agent (HTTP inter-agent / mesh)
│   ├── providers/      # API, local, and subscription-backed CLI adapters
│   ├── memory/         # postgres (pgvector + FTS + summary DAG + workers)
│   ├── tools/          # shell, file, search, web-search, interaction, mcp-client
│   └── transports/     # mcp-server (StreamableHTTP)
├── services/           # den-server, embedding-worker, compaction-worker, mcp-sidecar
├── apps/               # legacy web, desktop, Android, and static site apps
├── infra/              # Container Dockerfiles, Compose files, provisioning scripts
└── docs/               # Historical RivetOS documentation and migration notes
```

### Legacy development commands

```bash
npm install          # Install + build all packages
npm run ci           # Lint + build + test
npx nx run core:test # Test a single package
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/migrating-to-rivethub.md](docs/migrating-to-rivethub.md) for details on the legacy tree.

## License

[Apache License 2.0](LICENSE)

---

[rivethub.io](https://rivethub.io) · [rivethub.dev](https://rivethub.dev) · [GitHub](https://github.com/Rivethub/rivethub-runtime)
