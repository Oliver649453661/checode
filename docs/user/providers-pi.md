# Pi

CheCode runs [Pi](https://pi.dev) **0.84.3+** with its native models, credentials, extensions, skills, and session history.

## Set up Pi

1. Open **Settings → Providers → Pi** on the selected environment. Enable Pi and choose **Download & install CLI**. CheCode verifies the SHA-256 digest of the official standalone release and installs it under `<data root>/providers/bin/pi/versions/`. The releases cover Windows, macOS, and Linux on x64 and ARM64.
2. Set the model provider's API key in the Pi instance's environment, or run the installed executable in a terminal on that machine and use `/login`. Refresh the provider after signing in. Native Windows uses Git Bash for Pi's Bash tool. [Pi on Windows](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/windows.md)
3. To use an existing Pi, enter its executable under **Binary path**. An explicit path takes precedence over the managed release. CheCode also searches for a local installation when a managed release is absent.

- In **Launch arguments**, `--provider` must be paired with `--model`. Flags that alter Pi's execution mode or session selection are rejected because CheCode manages them.
- Choose **Check & update CLI** for a CheCode-managed release. Use the original installer or package manager for external installations. An environment that mirrors the GitHub release API can set `CHECODE_PI_RELEASE_BASE` to the releases collection URL serving the `latest` JSON document.

## Features and extensions

- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./portable-handoffs.md).
- **Skills & extensions**: Pi user and trusted project skills appear in `$`. Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, notifications appear in the activity log, and status text appears near the composer.
- **Subagents**: CheCode's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** is not supported (behaves as Supervised). Changing modes restarts the Pi session and resumes the same conversation. Note that permissions govern Pi tool calls—not an OS sandbox.

## Troubleshooting

- **Untrusted project folder**: If Pi skips project extensions/skills/MCP, run `pi` in that folder on the server (with the same `PI_CODING_AGENT_DIR` if set), run `/trust`, and start a new thread in that worktree. Add `--no-approve` to launch arguments to keep project files disabled without the notice.
- **Discovery fails**: CheCode keeps Pi usable with `Pi default` so an interactive session can handle startup prompts.
- **Context window**: Enable **Settings → Appearance → Thread details → Context window** (some model providers report usage only after the first reply completes).
