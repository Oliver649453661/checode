# Muse Code

Run [Muse Code](https://dev.meta.ai/docs/muse-code) on your CheCode server. Muse Code is disabled by default.

## Set up Muse Code

1. Download the managed **Muse Code CLI** in **Settings → Providers → Muse Code** (or install it manually on the server machine) and run `muse login` as the user running CheCode.
2. Open **Settings → Providers**, select the environment, enable **Muse Code** (set **Binary path** if not on `PATH`), and refresh provider status.

> Note: Provider status does not verify login—if you are signed out, turns fail until you run `muse login` on the host.

- **API key**: CheCode ignores inherited server `META_API_KEY`. To bill an instance via API key instead of `muse login`, add `META_API_KEY` in that instance's **Environment** settings (overrides the saved login).
- **Multiple instances**: Instances on the same host share `muse login` unless given their own `META_API_KEY`.
- **Updates**: Managed installs update in-app inside CheCode's data directory (manually or automatically when idle via **Settings → Maintenance → Auto-update provider CLIs**). External installs update in-app when CheCode recognizes the Muse launcher; otherwise update Muse on the host manually.

## Models, permissions, and limitations

- **Models**: Reported by Muse on the host (refresh provider status after config changes). If a listed model fails with an access error, pick another or add an allowed ID under **Custom models**.
- **Permission modes**: **Supervised** asks before commands and edits; **Auto** uses Muse's own reviewer; **Full access** runs without approval prompts. **Auto-accept edits** is unavailable.
- **Skills**: Muse loads its own skills (`muse skills` on the host); they do not appear in the composer's `$` menu.
- **Forks & rewind**: Forking starts a new session with copied conversation context; conversation rewind is not supported.
- **Che tools**: Muse can use CheCode's MCP tools when reachable (turns continue without them if unavailable).
