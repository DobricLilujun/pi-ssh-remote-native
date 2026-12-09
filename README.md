# pi-ssh-remote-native

Whole-file transfer between the machine pi runs on and the SSH workspace
[`pi-ssh-remote`](https://www.npmjs.com/package/pi-ssh-remote) connected to.

`pi-ssh-remote` routes pi's `read` / `write` / `edit` / `bash` tools to a remote
host, which covers the text an agent edits there. What it cannot carry is the
other half of working on a remote machine: the dataset you have here, the binary
you just built, the run's log that is sitting over there, the file you dragged
into a browser. This package adds that half and nothing else:

```
/ssh-workspace                      open the Remote Workspace tab in Pi Web:
                                      • Remote Files browser (auto-follows /remote cd)
                                      • Drag-and-drop files & folders straight to the remote host
                                      • Preview, Pull to local, + Folder, @ Agent path notification
                                      • Remote Terminal directly inside the /remote cd project folder
/ssh-terminal                       open the Remote Terminal tab directly in the remote project folder
/ssh-push data/train.csv            →  <remote workspace>/data/train.csv
/ssh-pull runs/last.log             ←  <remote workspace>/runs/last.log
/ssh-files data                     listing, and where it maps from
remote_files                        the same, as a tool the model can call
```

It reads the record `pi-ssh-remote` already writes into the session
(`pi-ssh-remote-state`), so a transfer always goes to the endpoint and folder
that session is actually working in. It changes nothing in pi, in Pi Web, or in
`pi-ssh-remote` itself, and it is installed next to it as an ordinary pi package.

## Install

```bash
pi install npm:pi-ssh-remote
pi install npm:pi-ssh-remote-native
```

`pi-ssh-remote` is required: it holds the connection, the endpoint list and the
remote folder. This package adds file transfer to it, so install it **alongside**
the original — it is a companion, not a replacement, and it is built on that
extension's state format (version 1) and its saved endpoints file
(`~/.pi/agent/ssh-remote-config.json`).

Requirements: an OpenSSH `ssh` client, and key or agent authentication
(`BatchMode=yes` is always passed, so a password prompt is a failure with a
message rather than a hang). `~/.ssh/config` applies, so `ProxyJump`, proxies and
agent-held keys keep working as they already do. No `ssh2`, no SFTP server.

## What a transfer does

| | |
|---|---|
| **Where** | Only the endpoint recorded for this session, and only paths inside the recorded workspace. A path that cannot be placed inside that mapping is refused with a reason, never guessed at, and never written to the other side instead. `--to <folder>` is the only way to aim elsewhere. |
| **Conflicts** | Same rules as a local write: `error` (default) refuses a path that exists, `skip` leaves it alone, `overwrite` replaces a plain file and never a folder or a link. The decision is made by the open itself (`set -C`, i.e. `O_EXCL`), so a race cannot slip a file in between a check and a write. |
| **Links** | Refused, never followed, on both sides. A path whose folders pass through a link inside the workspace is rejected rather than written through it. |
| **A pull** | Bytes land in a sibling `.part` file and are renamed into place only once the whole transfer finished; a half-finished download never replaces an existing file. |
| **Limits** | 200 MB per file and 2000 files per folder by default, both configurable. A folder walk leaves links out and says so. |
| **Failure** | A refused or unreachable endpoint is reported as such. Nothing falls back to writing on the wrong machine: a file the session cannot see is the failure this package exists to avoid. |

## Tool

`remote_files` — for the model, when a task needs a file moved:

```
action:  push | pull | check | ls
paths:   local files or folders (push), remote paths (pull, check), one folder (ls)
to:      destination folder, relative to the mapped workspace
strategy: error | overwrite | skip
maxFileBytes: for one call
```

`check` asks the far machine what is already at those paths — file, folder or
link — before any bytes are sent.

## Commands

```
/ssh-workspace                                       Pi Web right-panel tab: remote Files (drag-and-drop) + Terminal
/ssh-terminal                                        open directly on the Remote Terminal in the /remote cd folder
/ssh-push notes.md data/ --to inbox --overwrite
/ssh-pull runs/last.log
/ssh-files data
```

In Pi Web, `/ssh-workspace` and `/ssh-terminal` use Pi Web's official web card
contract (ADR 0008, `placement: "panel"`), so they open as a long-lived
right-panel tab alongside the chat with **zero modifications to Pi Web**:

- **Remote Files**: shows the real remote directory of `/remote cd` (and
  auto-syncs when you run `/remote cd` again). Drag files or folders directly
  into the panel to upload them to the remote host (chunked over the web-card
  bridge → `ssh` with `set -C` O_EXCL and symlink protection), preview text
  files, pull files to the local workspace, create folders, or notify the agent
  of the exact remote paths so `read`/`bash` see them immediately.
- **Remote Terminal**: opens an interactive `ssh -tt` shell already `cd`'d into
  your `/remote cd` project directory, with command history, `Ctrl+C`, and a
  `cd workspace` button.
- In the pi CLI, the same commands fall back to a TUI panel.

Folder pushes share one SSH connection (`ControlMaster`) for all of their files,
so a hundred small files cost one handshake.

## This package's own settings

`~/.pi/agent/ssh-remote-native.json` — separate from `pi-ssh-remote`'s file, so
an update of that extension cannot read or move them:

```json
{
  "maxFileBytes": 209715200,
  "maxFiles": 2000,
  "exclude": ["^node_modules/", "\\.git/"]
}
```

A broken file is reported rather than ignored with a limit silently dropped.

## Why it is a separate package

Pi Web's maintainators closed a pull request that put this behaviour in the web
app ([agegr/pi-web#1971](https://github.com/agegr/pi-web/pull/1971), with the
matching issue #1970): Pi Web reads only what pi itself expresses, does not add
behaviour for a particular extension's private state, and stays a light wrapper.
Their own closing note pointed here — *"The natural home for this is the
extension: pi-ssh-remote already knows the endpoint and the mapping, so a command
there (for example `/ssh-push <local path>`) would work in the CLI and in Pi Web
alike."* That is what this is. The transfer code underneath is the code from that
pull request, with the review round's fixes kept: the `O_EXCL` open, the
step-by-step walk that refuses a link, the size limits, and a refusal instead of
a silent local write.

In Pi Web nothing needs to change: the tool and the commands appear in a session
that has `pi-ssh-remote` connected, because Pi Web renders whatever pi loaded.

## Relationship to pi-ssh-remote

Built on and for [`pi-ssh-remote`](https://www.npmjs.com/package/pi-ssh-remote)
by Yutong Bian (MIT). It reads that extension's session record and saved
endpoints, and registers nothing that replaces its tools. If the state format
changes to a version this package does not know, transfers stop with a message
rather than acting on a guess.

## Development

```bash
npm install --include=dev
npm test        # 38 cases: transfer commands, mapping, both directions, workspace panel & terminal
npm run typecheck
node scripts/live-check.mjs <endpoint-key>   # against a real host you choose
```

## Licence

MIT.
