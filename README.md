<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./assets/prod/che-black-web-icon-192x192.png" width="84" height="84" alt="CheCode logo" />
  </a>
</p>

<h1 align="center">CheCode</h1>

<p align="center">
  <strong>A gift for Windows users — an independent, Zero-C control plane for all your coding agents.</strong><br/>
  Zero writes to C:\ · One-click managed CLIs · Multi-account isolation · Auto system proxy · Worktrees & Diffs
</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode/releases/tag/v0.7.0"><img src="https://img.shields.io/badge/release-v0.7.0-111827?style=flat-square" alt="Release v0.7.0" /></a>
  <a href="https://github.com/Oliver649453661/checode/actions/workflows/windows-tests.yml"><img src="https://github.com/Oliver649453661/checode/actions/workflows/windows-tests.yml/badge.svg" alt="Windows Tests" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4b5563?style=flat-square" alt="Platform" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="https://github.com/Oliver649453661/checode/releases"><strong>Download v0.7.0</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./docs/user/install.md">Install Guide</a> ·
  <a href="./docs/user/remote-access.md">Remote Access</a>
</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./.github/readme/hero.webp" width="100%" alt="CheCode desktop and mobile workspace orchestrating coding agents" />
  </a>
</p>

---

## Why CheCode?

If you code with multiple AI agents on Windows, you probably know the pain: every desktop tool silently dumps gigabytes into `C:\Users\...\AppData`, CLI versions drift out of sync, switching between multiple Codex / Claude / Antigravity accounts turns into environment-variable archaeology, and half of your agent subprocesses mysteriously ignore your Windows system proxy.

**CheCode** fixes all of that in one fast, MIT-licensed workbench. It does **not** resell tokens or force a cloud account—it drives the agents you already pay for (**Codex**, **Claude Code**, **Antigravity**, **Cursor**, **OpenCode**, **Grok Build**, **Kiro**, **Pi**, **Muse Code**, **fx**, and any **[ACP](./docs/user/providers-acp.md)** agent) from one clean desktop, web, and mobile interface.

## What Makes It Different

- **Zero-C Drive Discipline (`DataHome`)**: On Windows, CheCode defaults straight onto your data drive (`<Drive>:\Checode\`) with cleanly separated `app/`, `userdata/`, `tools/`, and `providers/` directories. In-place upgrades swap `app/` only—your sessions, SQLite history, tools, and settings stay untouched.
- **One-Click Managed CLIs & Idle Auto-Updates**: Tired of wrestling with `PATH`, npm shims, or broken binary updates? Install and SHA-256-verify supported agent CLIs straight from Settings. Idle background updates check active-session gates first so a running turn is never interrupted.
- **Real Multi-Account Isolation & Auto Proxy**:
  - Run multiple Codex accounts side by side with native in-app OAuth, isolated shadow homes, and `model_reasoning_effort` preserved across thread resume and fork.
  - Event-driven Antigravity usage refresh with cooldown coalescing and self-cleaning scoped logs.
  - Reads your Windows system proxy (`WinInet`) automatically on startup and lets any individual provider instance override its own proxy cleanly.
- **Worktrees, Hidden-Ref Checkpoints & Side Chats**: Spin up isolated Git worktrees per thread, capture zero-pollution checkpoints (`refs/checode/checkpoints/*`), inspect inline diffs, roll back safely, and branch off quick Side Chats without cluttering your main thread.
- **Engineered to Stay Snappy**: Fence-aware incremental streaming Markdown, batched `git update-ref --stdin -z` cleanup, SQLite covering-index projections, V8 prepared bytecode caches, and proper CJK IME composition guards throughout the composer and shortcuts.
- **Direct LAN / Tailscale Remote Access & Bilingual UI**: Approve turns or check diffs from your phone over LAN/Tailscale HTTPS with no mandatory cloud backend (optional self-hosted [relay](./infra/relay/README.md) included). Full English and Simplified Chinese (`en` / `zh`) UI out of the box.

## Quick Start

### Just Want to Use It? (Windows x64)

Grab the latest installer from [GitHub Releases](https://github.com/Oliver649453661/checode/releases/tag/v0.7.0), pick your data drive (e.g. `D:\Checode` or `E:\Checode`), and launch:

| File                                                                                                                   | Size       | SHA-256                                                            |
| :--------------------------------------------------------------------------------------------------------------------- | :--------- | :----------------------------------------------------------------- |
| [`Che-Code-0.7.0-x64.exe`](https://github.com/Oliver649453661/checode/releases/download/v0.7.0/Che-Code-0.7.0-x64.exe) | 237.89 MiB | `0BF880CF585FDA0883BC99496EB5EB8AC054BA9670DEDEA74C30294883535BD5` |

> Upgrading from an earlier version? Just run the new installer over the same directory—only `app/` gets replaced.

### Want to Hack on the Code or Build Locally?

Requires Node.js >= 24 and pnpm >= 12.

```bash
git clone https://github.com/Oliver649453661/checode.git
cd checode
pnpm install --frozen-lockfile

# Run dev server + web UI
pnpm dev

# Build desktop + server + web bundles
pnpm build:desktop

# Start the built local server & web UI
node apps/server/dist/bin.mjs
```

Build your own Windows x64 NSIS installer:

```bash
pnpm dist:desktop:win:x64
```

## Repository Layout

| Directory                                              | What Lives Here                                                                                                                             |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| [`apps/desktop`](./apps/desktop)                       | Electron main/preload shell, Windows tray & badge integration, pre-ready `DataHome` bootstrap, NSIS/DMG/Linux packaging                     |
| [`apps/server`](./apps/server)                         | Effect v4 HTTP/WebSocket server, SQLite event-sourced orchestration (`orchestration-v2`), Git worktrees/checkpoints, MCP server & `che` CLI |
| [`apps/web`](./apps/web)                               | React 19 + Vite workbench UI (streaming Markdown, virtualized timeline, diffs, terminal, settings, `en`/`zh` i18n)                          |
| [`apps/mobile`](./apps/mobile)                         | Expo / React Native companion app with native terminal and diff modules                                                                     |
| [`packages/contracts`](./packages/contracts)           | Shared Effect `Schema` RPC/WebSocket contracts and permission scopes                                                                        |
| [`packages/client-runtime`](./packages/client-runtime) | Shared connection supervisor, DPoP auth, and Atom state projection layer                                                                    |
| [`packages/shared`](./packages/shared)                 | Core cross-package utilities (`DataHome`, `nodeSqliteClient`, `SpawnCli`, `shell`, theme palettes)                                          |
| [`packages/provider-*`](./packages)                    | Transactional managed CLI installer (`provider-setup`) and provider adapters                                                                |
| [`packages/source-control-*`](./packages)              | Forge integrations (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo)                                                                       |
| [`native/resource-monitor`](./native/resource-monitor) | Rust system resource monitor sidecar                                                                                                        |
| [`infra/relay`](./infra/relay)                         | Optional self-hosted Cloudflare Worker relay                                                                                                |
| [`docs`](./docs/README.md)                             | User guides, architecture deep-dives, and operations runbooks                                                                               |
| [`scripts`](./scripts)                                 | Build, packaging, independence audit, i18n parity, and validation scripts                                                                   |

## Docs & Contributing

- Start with [docs/README.md](./docs/README.md), [Install & Provider Setup](./docs/user/install.md), or [Architecture Internals](./docs/internals/01_architecture.md).
- Found a bug or want to clean something up? Check [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md).
- Security reports go privately via [SECURITY.md](./SECURITY.md).

## License & Branding

Source code is licensed under the [MIT License](./LICENSE). The **CheCode** and **cheche** names, logos, and icons are covered by [TRADEMARK.md](./TRADEMARK.md).
