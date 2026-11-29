# Jevora IDE v0.5.5

## Agent workflow

- Failed implementation checks send the coder back to work with the failure evidence. Jevora runs fresh checks on the revision.
- Test-author, planning, and review failures can return to their own stages. Delegated work retries automatically within the run budget.
- Jev answers yes/no at eligible acceptance checkpoints. Local rules handle failed checks and escalation.

## Workspace and desktop

- Older runs can revert text changes when the current files match the saved diff and the original contents are available. Later edits block Revert for the affected change set.
- Project saves, follow-up runs, the file tree, and the terminal use the selected workspace. Large previews stay read-only, and saves detect newer edits on disk.
- Auto-commit preserves unrelated staged work. Monaco and xterm ship with the app, and Ctrl+S works in the editor fallback.
- The desktop backend uses a per-launch credential. Docker is the default for command execution. Host execution is an explicit profile setting.

The release workflow checks the Windows installer and installed app before publishing the artifacts.
