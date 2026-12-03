<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./assets/prod/che-black-web-icon-192x192.png" width="80" height="80" alt="CheCode logo" />
  </a>
</p>

<h1 align="center">CheCode</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode/releases"><strong>Releases</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./docs/user/install.md">Install</a> ·
  <a href="./docs/user/remote-access.md">Remote Access</a> ·
  <a href="https://github.com/Oliver649453661/checode/issues">Issues</a>
</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./.github/readme/hero.webp" width="100%" alt="CheCode desktop and mobile clients orchestrating Claude Code, Codex, and multi-agent threads" />
  </a>
</p>

CheCode runs the coding agents on your machine and gives them one fast interface across desktop, web, and mobile. Start a thread at your desk, review diffs in an isolated worktree, or approve the next step remotely over LAN, Tailscale, or a self-hosted Cheche Connect relay.

It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent.

## Highlights

- **Bring your own subscriptions.** CheCode never resells tokens—it drives the agent CLIs and SDKs you are already signed into.
- **Every agent in one workspace.** Switch models mid-thread or hand off structured context between Claude, Codex, and ACP agents.
- **Isolated local data home.** Desktop, CLI, background service, and managed providers share one `DataHome`. An explicit `--base-dir` or home environment setting takes priority over the saved location. On Windows, a legacy portable installation reopens `data` for its owner or `data/<SID>` for the current account in a machine-wide installation.
- **Direct & self-hosted remote access.** Pair directly over LAN or Tailscale HTTPS with zero cloud account required, or deploy your own optional [Cheche Connect relay](./infra/relay/README.md).
- **Git worktrees built in.** Run parallel agent threads in isolated branches, inspect inline diffs, and open pull requests.
- **Opt-in privacy.** Product telemetry and cloud integrations are off by default in clean environments.

## Install

### Desktop & CLI Releases

Download packaged builds for macOS (`.dmg`), Windows (`.exe` NSIS installer), and Linux (`.AppImage` / `.deb`) from [GitHub Releases](https://github.com/Oliver649453661/checode/releases), or build and run directly from source:

```bash
git clone https://github.com/Oliver649453661/checode.git
cd checode
pnpm install --frozen-lockfile
./node_modules/.bin/vp run build:desktop
node apps/server/dist/bin.mjs
```

### Mobile Client (iOS & Android)

Build the native Expo / React Native client from `apps/mobile` or install signed release artifacts from [GitHub Releases](https://github.com/Oliver649453661/checode/releases), then pair with your host via LAN, Tailscale, or Cheche Connect ([remote access guide](./docs/user/remote-access.md)).

### Sign in to an agent

CheCode requires at least one installed and authenticated agent CLI on the host machine—for example [Claude Code](https://claude.com/product/claude-code) (`claude auth login`) or [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`). See [Install & provider setup](./docs/user/install.md#providers).

## Documentation

- [Architecture and repository layout](./docs/internals/01_architecture.md#repository-layout)
- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the complete index.

## Contributing

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.
- Build and verify changes locally with [00_development.md](./docs/operations/00_development.md) and `node scripts/audit-independence.ts`.
- Report bugs in [GitHub Issues](https://github.com/Oliver649453661/checode/issues).

## License & Branding

The source code in this repository is licensed under the [MIT License](./LICENSE), retaining upstream copyright attribution alongside **cheche** modifications.

The MIT License applies to the source code only; **CheCode** and **cheche** names, logos, and icons are covered by [TRADEMARK.md](./TRADEMARK.md). Public forks and redistributed builds should use their own project name and icons.
