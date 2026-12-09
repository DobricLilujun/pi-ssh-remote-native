# Changelog

## 0.2.3

- Rewrite `README.md` with clear pain-point comparison, 3-step quick start, full
  usage guide (server browsing, right-click `/remote cd`, 2-hop browser
  drag-and-drop, preview bridge, remote terminal, CLI/tool), and safety
  overview; English-only documentation.

## 0.2.2

- Full SSH server filesystem exploration: navigate all the way from `/` with
  full clickable breadcrumbs, `cwd` jump-back button, and `Set root` button.
- Right-click context menu on remote folders and files:
  - Folder: **Set as Pi root (`/remote cd`)** (invokes `pi-ssh-remote`'s
    `/remote cd` directly so routed tools switch immediately), **Open in
    Terminal (`cd`)**, **Send path to agent**.
  - File: **Preview here**, **Pull for Pi Web Files preview**, **Send path to
    agent**, **Ask agent about file**.
- Upgraded inline preview: line-numbered code view (up to 24 KB), inline image
  rendering for small images, **Expand / Restore** full-panel toggle, **Copy**
  button, and one-click **Pi Web Preview** (pulls locally so Pi Web's native
  File Viewer opens it with full Markdown/syntax/PDF/CSV/image rendering).

## 0.2.1

- Fix browser drag-and-drop upload in remote Pi Web sessions: drag listeners now
  stay bound on the document without tearing down the DOM mid-drag, `DataTransfer`
  items are captured synchronously at drop time, and `props()` stays compact per
  active tab so chunk acknowledgements never hit Pi Web's 64 KiB cap.
- Support dropping files or folders directly onto a specific remote folder row
  (highlighted on hover) to upload straight into that subfolder.
- Two-stage upload progress bar: Hop 1 (Browser → Pi Web server, percentage +
  bytes) and Hop 2 (Pi Web server → SSH host, animated transfer indicator).
- Cleaner native Pi Web UI: crisp inline SVG icons, UI font for labels/names,
  monospace for paths/sizes/code, inline new-folder input (replacing
  `window.prompt` blocked in sandboxed frames), hover-only row actions.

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
