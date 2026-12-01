# CLI reference (`che`)

The `che` command runs and manages CheCode servers, background services, remote access, threads, workflows, and diagnostics. Run `che --help` or `che <command> --help` for full flags.

See [Install CheCode](./install.md#command-line) for installation (`curl -fsSL https://checode.dev/install.sh | sh`, `irm https://checode.dev/install.ps1 | iex`, or `npx che@latest`).

## Running and connecting

| Command                    | Description                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `che [path]` / `che start` | Start a foreground server and open the web app (optionally in a project directory).                                                  |
| `che serve`                | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                         |
| `che app [path]`           | Open a directory as a project/thread in the running desktop app.                                                                     |
| `che up`                   | Interactive setup for remote access (Cheche Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `che connect`              | Manage Cheche Connect (`che connect`, `status`, `login`, `logout`, `link`, `unlink`).                                                |
| `che status`               | Show how other devices can reach this host (`--json`).                                                                               |
| `che pair`                 | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                        |

## Background service and updates

| Command                         | Description                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `che service`                   | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `che update [version]`          | Update `che` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                   |
| `che install` / `che uninstall` | Install or remove the `che` launcher and background service (keeps `~/.che/userdata`).                                                              |

## Threads, projects, and workflows

| Command        | Description                                                                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `che thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-che-thread). |
| `che project`  | Manage projects on the host (e.g. `che project add <path> --track <folder>`).                                                                                                                                  |
| `che workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                         |

## Environments, auth, themes, and policy

| Command           | Description                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `che environment` | Link or manage peer environments (`che environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                                   |
| `che auth`        | Manage pairing codes, sessions, and Cheche Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`). |
| `che theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                        |
| `che policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                  |

## Diagnostics and maintenance

| Command             | Description                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `che doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                       |
| `che browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `che trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `che triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Che triage playbook.                   |
| `che feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
