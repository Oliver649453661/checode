# Terminal

CheCode includes integrated terminals running on the environment's host machine, with persistent scrollback across reconnects.

## Choose a shell

Set `CHECODE_TERMINAL_SHELL` in the Che server's environment to an executable name or full path (no quotes or arguments) to override the platform default shell for new terminals. This does not affect agent commands or project setup/settle scripts.

Example for Git Bash on Windows (PowerShell, then fully quit and reopen CheCode):

```powershell
[Environment]::SetEnvironmentVariable('CHECODE_TERMINAL_SHELL', 'C:\Program Files\Git\bin\bash.exe', 'User')
```

> Note: Use `bin\bash.exe`, not `git-bash.exe`. Remove with `$null` to restore the default.

## Continue a Codex conversation in a terminal

For a completed run on an existing Codex CLI instance, open **Continue in terminal** in the thread header. The host shows the account and working directory and checks that Codex can fork the recorded turn. **Open terminal copy** starts an independent native session in the integrated terminal. A retry for the same completed run reopens its confirmed copy. Pending approvals or an unconfirmed fork are shown before launch. The project session importer can bring an eligible terminal conversation back into a chat.

## Search terminal output

Focus a terminal and press `Ctrl+Shift+F` on Windows or Linux, or `Cmd+F` on macOS. Search starts at the newest match. Use `Enter` for the next match and `Shift+Enter` for the previous one, or use the arrows in the search bar. After new output arrives, step again to include it. Press `Esc` to close the search. With focus outside the terminal, the project search shortcut keeps its normal behavior.

## Scrollback and navigation

Each terminal retains up to **5,000 lines** and **8 MiB** of scrollback on the server.

| Action                     | macOS                              | Windows / Linux                            |
| -------------------------- | ---------------------------------- | ------------------------------------------ |
| Scroll page up/down        | `Shift+PageUp` / `Shift+PageDown`  | `Shift+PageUp` / `Shift+PageDown`          |
| Jump to start / latest     | `Cmd+Shift+Home` / `Cmd+Shift+End` | `Ctrl+Shift+Home` / `Ctrl+Shift+End`       |
| Select all retained output | `Cmd+A`                            | `Ctrl+Shift+A` (`Ctrl+A` stays shell home) |
| Next / previous terminal   | `Cmd+Shift+]` / `Cmd+Shift+[`      | `Ctrl+Alt+]` / `Ctrl+Alt+[`                |

On iOS/iPadOS, long-press the terminal to paste or choose **Select Text**.

## fish shell

CheCode launches `fish` with `no-query-term` to avoid startup delays, which overrides universal `fish_features`. To keep custom flags or re-enable `query-term`, export `fish_features` in the environment that launches CheCode.
