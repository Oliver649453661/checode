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

| Task                          | Command                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| Start server and open web app | `che` (or `che ./my-project`)                                            |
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

Download packaged installers directly from [GitHub Releases](https://github.com/Oliver649453661/checode/releases):

| Platform        | Package                                                     |
| --------------- | ----------------------------------------------------------- |
| macOS           | `CheCode-*-arm64.dmg` / `CheCode-*-x64.dmg`                 |
| Windows         | `CheCode-Setup-*-x64.exe` (installs under `<DataHome>\app`) |
| Debian / Ubuntu | `sudo apt install ./CheCode-*.deb`                          |
| Linux AppImage  | `chmod +x ./CheCode-*.AppImage && ./CheCode-*.AppImage`     |

### The `che` command

The desktop app bundles `che` and sets it up on first launch (manage anytime under **Settings → About → che command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `che app` (or `che app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). CheCode manages its own server runtime inside WSL automatically.

## Mobile app

Download mobile release artifacts from [GitHub Releases](https://github.com/Oliver649453661/checode/releases) or build the Expo / React Native client from `apps/mobile` (links are also available in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Installation and sign-in                                                                                     | On Windows                                                                                                                         | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | Choose managed ChatGPT setup, or use a local CLI and `codex login`.                                          | Managed x64 and ARM64 releases.                                                                                                    | [Codex](./providers-codex.md)             |
| **Claude**       | Download the managed Claude Code CLI in Settings, or select a local installation and sign in.                | Native x64 and ARM64 packages.                                                                                                     | [Claude](./providers-claude.md)           |
| **Cursor**       | Sign in to the integrated Cursor SDK in Settings or supply `CURSOR_API_KEY`.                                 | The SDK supports Windows. A separate [Cursor CLI](https://cursor.com/docs/cli/installation) is available for terminal use.         | [Cursor](./cursor.md)                     |
| **Grok Build**   | Download the managed Grok Build CLI in Settings (or use the official installer), then run `grok login`.      | Managed x64 and ARM64 releases (native binary), or [official PowerShell installer](https://x.ai/cli/install.ps1).                  | [Grok](./providers-grok.md)               |
| **Antigravity**  | Download the managed CLI in Settings and sign in with Google.                                                | Managed x64 and ARM64 releases.                                                                                                    | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Download managed OpenCode 1.x in Settings or select a local 1.x/2.x installation. Run `opencode auth login`. | Native x64 and ARM64 packages.                                                                                                     | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Download the managed Kiro CLI in Settings and run `kiro-cli login`.                                          | Windows 11, x64 MSI. [Kiro installation](https://kiro.dev/docs/getting-started/installation/)                                      | [Kiro](./providers-kiro.md)               |
| **Pi**           | Download the managed Pi CLI in Settings, then use `/login` or configure the model provider's API key.        | Native x64 and ARM64 releases. Git Bash supplies the Bash tool.                                                                    | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Download the managed Muse Code CLI in Settings (or use the official installer), then run `muse login`.       | Managed x64 and ARM64 releases (native binary), or [official installer](https://dev.meta.ai/docs/muse-code).                       | [Muse Code](./providers-muse.md)          |
| **fx**           | Download the managed fx CLI in Settings (macOS/Linux/WSL) or install manually, then run `fx login`.          | Select a Linux environment in WSL. The [published builds](https://fx.sh/docs/getting-started/installation) target macOS and Linux. | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add an agent under **Settings → Providers → Add provider → Show more**.                                      | Depends on the selected agent's Windows distribution and runtime requirements.                                                     | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: CheCode can automatically update managed and one-click-updatable CLIs in the background when idle (**Settings → Maintenance → Auto-update provider CLIs**), or you can click **Update now** / **Update all** manually (supports managed in-app runtimes, Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during CheCode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
CHECODE_CODEX_PROBE_TIMEOUT_MS=60000 CHECODE_CLAUDE_PROBE_TIMEOUT_MS=60000 che serve
```

| Provider     | Environment variable                    |
| ------------ | --------------------------------------- |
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
