# Changelog

## 0.2.0

- `/ssh-workspace` and `/ssh-terminal` — long-lived Pi Web right-panel tab
  (ADR 0008, `placement: "panel"`, zero Pi Web changes) with a remote Files
  browser (auto-follows `/remote cd`, browser drag-and-drop file & folder upload
  directly to the remote host, preview, pull to local, mkdir, agent notification)
  and an interactive remote SSH Terminal rooted in the `/remote cd` project
  directory, plus a TUI fallback in the pi CLI.

## 0.1.0

First release, as a companion to [pi-ssh-remote](https://www.npmjs.com/package/pi-ssh-remote).

- `remote_files` tool: `push` (here → there), `pull` (there → here), `check`
  (what is already at the remote paths), `ls` (a remote folder).
- `/ssh-push`, `/ssh-pull`, `/ssh-files` — the same transfers without the model
  deciding anything, in the pi CLI and in Pi Web alike.
- Only the endpoint `pi-ssh-remote` recorded for the session, and only paths
  inside the workspace that record names. No host is ever taken from a request.
- Conflicts follow the local file rules: `error` refuses, `skip` leaves alone,
  `overwrite` replaces a plain file and never a folder or a link. The decision is
  made by the open (`O_EXCL` through `set -C`), not by a check before it.
- Links are refused, never followed — on both sides. A pull writes a temp file and
  renames it only when the transfer is whole.
- System `ssh` only: `~/.ssh/config`, `ProxyJump`, agent-held keys work as they
  already do. `BatchMode` means an endpoint needing a password fails with a
  message instead of waiting for a prompt nobody can answer.
