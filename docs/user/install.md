# Install CheCode

CheCode runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install CheCode on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch CheCode first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `che` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://checode.dev/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://checode.dev/install.ps1 | iex
```

Set `CHECODE_CHANNEL=nightly` for nightly builds or `CHECODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx che@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `che` (or `che ./my-project`)                                             |
| Start server without browser  | `che serve`                                                              |
| Set up remote access          | `che up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `che service install` ([Background service](./background-service.md))    |
| Update                        | `che update`                                                             |
| Reclaim database space        | `che doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `che uninstall`                                                          |

If `che` reports a server is already running, connect with `che pair` or pass a separate `--base-dir`. Run `che --help` for all commands.

### Intel Macs

There is no standalone `che` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/Oliver649453661/checode
cd checode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/Oliver649453661/checode/releases) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask che-code`                                    |
| Windows                 | `winget install Cheche.CheCode` or `scoop install extras/checode` |
| Debian / Ubuntu         | `sudo apt install ./Che-Code-*.deb`                               |
| Arch Linux              | `yay -S checode-bin` (or `yay -S checode-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#checode`     |

- **Linux AppImage**: `chmod +x ./Che-Code-*.AppImage && ./Che-Code-*.AppImage` (x86_64 and ARM64). `.deb` self-updates with a password prompt; update AUR packages via your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.checode` to `environment.systemPackages` or `home.packages` (`checode-desktop` launches the app; `che` is included). Update via Nix rather than the in-app updater.

### The `che` command

The desktop app bundles `che` and sets it up on first launch (manage anytime under **Settings → About → che command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `che app` (or `che app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). CheCode manages its own server runtime inside WSL automatically.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/che-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.cheche.checode) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/Oliver649453661/checode/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Cursor**       | Sign in in Settings or install [Cursor CLI](https://cursor.com/cli) and run `agent login`.                               | [Cursor](./cursor.md)                     |
| **Grok Build**   | Install [Grok Build CLI](https://x.ai/cli) and run `grok login`.                                                         | [Grok](./providers-grok.md)               |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during CheCode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
CHECODE_CODEX_PROBE_TIMEOUT_MS=60000 CHECODE_CLAUDE_PROBE_TIMEOUT_MS=60000 che serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `CHECODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `CHECODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor       | `CHECODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `CHECODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok         | `CHECODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro         | `CHECODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `CHECODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `CHECODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `CHECODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `CHECODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `CHECODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how CheCode works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating CheCode](./updating.md): keep apps, servers, and providers up to date.
