# pi-ssh-remote-native

**Remote Files Explorer, Browser Drag-and-Drop Upload, and SSH Terminal for [`pi-ssh-remote`](https://www.npmjs.com/package/pi-ssh-remote) in Pi & Pi Web** — zero changes to Pi Web core, zero extra native dependencies (`ssh` binary only).

---

## What Pain Points Does This Solve?

`pi-ssh-remote` routes Pi's `read` / `write` / `edit` / `bash` tools to an SSH server, which works great for editing code. In daily work — especially when accessing **Pi Web from a browser on another PC** (`Browser PC → Pi Web Server → SSH Host`) — several major gaps remain:

| Pain Point without this package | Solved by `pi-ssh-remote-native` |
|---|---|
| **Dragging files into Pi Web uploads to the Pi Web host**, not the SSH server you connected with `/remote` | **True 2-hop Browser → Pi Web → SSH drag-and-drop**: drop files or folders anywhere (or straight onto a specific folder row) with live 2-stage progress bar |
| **No visual way to browse the SSH server** or switch `/remote cd` directories | **Full SSH server explorer** from `/` with breadcrumbs, `cwd` jump, and **right-click any folder → Set as Pi root (`/remote cd`)** |
| **Built-in Pi Web terminal always opens locally** on the Pi Web server | **Remote SSH Terminal** opens directly in your `/remote cd` project folder and automatically `cd`s when `/remote cd` changes |
| **Hard to preview remote files** or pull datasets/logs/binaries back and forth | **Line-numbered code & image inline preview**, **1-click pull for Pi Web native File Viewer**, plus `/ssh-push`, `/ssh-pull`, `/ssh-files`, and the `remote_files` model tool |
| **Silent wrong-machine writes** when SSH disconnects or paths don't match | **Refuses instead of falling back locally**; uses only the session's recorded endpoint, `O_EXCL` conflict checks, and symlink traversal protection |

---

## Quick Start (3 Steps)

### 1. Install alongside `pi-ssh-remote`

```bash
pi install npm:pi-ssh-remote
pi install npm:pi-ssh-remote-native
```

*(In Pi Web, run `/reload` after installing. Requires OpenSSH `ssh` with key or `ssh-agent` authentication; `~/.ssh/config` and `ProxyJump` work automatically.)*

### 2. Connect to your SSH server as usual

```text
/remote ssh user@your-server
/remote cd /path/to/your/project
```

### 3. Open the SSH Workspace panel

```text
/ssh-workspace      # Opens Remote Files + Remote Terminal in Pi Web right panel
/ssh-terminal       # Opens directly on the Remote Terminal tab
```

---

## How to Use

### Browse the Entire SSH Server & Right-Click `/remote cd`

- Click folders or breadcrumbs (all the way up to **`/`**) to explore the whole remote machine.
- **Right-click any folder** to:
  - **Set as Pi root (`/remote cd`)** — switches `pi-ssh-remote`'s working directory immediately so the agent's tools (`read`, `write`, `edit`, `bash`) and terminal follow.
  - **Open in Terminal (`cd`)** — jumps straight to that folder in the Remote Terminal tab.
  - **Send path to agent** — drops the remote path into conversation context.
- When browsing outside the current workspace root, quick **`Set root`** and **`cwd`** pills appear in the top bar.

### Drag-and-Drop Upload (Works from Any Remote Browser)

Even when your browser is on a laptop, Pi Web runs on a jump box, and your code lives on a GPU cluster:

```text
Your Browser PC  ──(chunked)──▶  Pi Web Server  ──(ssh stdin)──▶  SSH Server
```

- **Drop on the panel** to upload into the currently open remote folder.
- **Drop directly onto a folder row** (dashed highlight on hover) to upload straight into that subfolder.
- **Two-stage progress bar** shows Hop 1 (Browser → Pi Web percentage & bytes) and Hop 2 (Pi Web → SSH transfer), with **Cancel** and conflict mode (**Fail / Skip / Overwrite**).
- Optionally notifies the agent automatically with the uploaded remote paths (`@ Agent`).

### File Preview & Pi Web Native Preview Bridge

- **Click any file** for instant inline preview (line-numbered text/code up to 24 KB, inline image rendering for small images, **Expand** full-panel toggle, **Copy**, and **Ask agent**).
- Need full Markdown rendering, syntax highlighting, PDF, CSV tables, or large images? Click **`Pi Web Preview`** (or right-click a file → **Pull for Pi Web Files preview**) to pull it to the session's local folder so Pi Web's native File Viewer opens it cleanly.

### Remote SSH Terminal

- Switch to the **Terminal** tab (or run `/ssh-terminal`).
- Spawns an interactive `ssh -tt` shell directly in your `/remote cd` directory — no `ssh2` or `node-pty` required.
- Automatically runs `cd` when you change directory via `/remote cd` or right-click **Set as Pi root**.
- Includes command history (`↑` / `↓`), **Ctrl+C**, **`cd` to workspace**, **Clear**, and **Restart**.

### CLI Commands & Model Tool

Works identically in Pi CLI and Pi Web:

```text
/ssh-push data/train.csv                  # Upload local file/folder → <remote workspace>/data/train.csv
/ssh-push build/app --to bin --overwrite  # Upload to a specific remote subfolder
/ssh-pull runs/metrics.json               # Download remote file/folder → local session folder
/ssh-files data                           # List remote folder and show local ↔ remote mapping
```

The agent can also call the **`remote_files`** tool directly:
- `action`: `"push" | "pull" | "check" | "ls"`
- `paths`: relative paths inside the mapped workspace
- `to`: optional destination folder
- `strategy`: `"error"` (default) | `"skip"` | `"overwrite"`
- `maxFileBytes`: optional per-call size cap

---

## Safety & Design Principles

- **Companion, not a fork**: Zero modifications to Pi, Pi Web, or `pi-ssh-remote`. Uses Pi Web's official ADR 0008 web card API (`placement: "panel"`).
- **Recorded endpoints only**: Never accepts arbitrary hosts from prompts or UI; only talks to the endpoint recorded by `pi-ssh-remote` in the current session and `~/.pi/agent/ssh-remote-config.json`.
- **No silent local fallback**: If the SSH host is unreachable or a path is invalid, the operation fails clearly instead of quietly writing to the local disk.
- **Race-safe & symlink-safe**: Uses atomic `set -C` (`O_EXCL`) creates on the remote side, walks path segments step-by-step to refuse symlinks, and downloads to sibling `.part` files before atomic rename.
- **No password hangs**: Always passes `BatchMode=yes` and reuses your system `ssh` + `ControlMaster` + `~/.ssh/config`.

---

## Configuration (Optional)

Create `~/.pi/agent/ssh-remote-native.json` to override defaults:

```json
{
  "maxFileBytes": 209715200,
  "maxDirFiles": 2000
}
```

---

## Known Limitation

- **Panel position in Pi Web**: Pi Web's extension web-card specification currently provides right-panel (`"panel"`) and floating (`"float"`) slots, not a left-sidebar slot. You can collapse Pi Web's built-in left `Files` section and keep **SSH Workspace** open on the right.

---

## License

MIT
