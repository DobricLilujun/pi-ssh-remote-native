# pi-ssh-remote-native

在「pi 运行的这台机器」和 [`pi-ssh-remote`](https://www.npmjs.com/package/pi-ssh-remote) 连上的 SSH 工作区之间传整文件。

`pi-ssh-remote` 会把 pi 的 `read` / `write` / `edit` / `bash` 路由到远端，这覆盖了 agent 在远端改的文本。覆盖不了的是另一半：本地的数据集、刚编译出来的二进制、跑完留在远端的日志、从浏览器里拖进来的文件。这个包只补这一半：

```
/ssh-workspace                      在 Pi Web 右侧栏打开 Remote Workspace 标签页：
                                      • 远端 Files 浏览（自动跟随 /remote cd）
                                      • 浏览器直接拖拽文件/文件夹上传到远端服务器
                                      • 文本预览、拉取到本地、新建目录、@ Agent 通知远端路径
                                      • 远端 Terminal 直接落到 /remote cd 对应的项目目录
/ssh-terminal                       直接打开远端项目的 SSH 终端标签页
/ssh-push data/train.csv            →  <远端工作区>/data/train.csv
/ssh-pull runs/last.log             ←  <远端工作区>/runs/last.log
/ssh-files data                     列目录，并说明它对应本地哪里
remote_files                        同样的能力，做成模型能调的工具
```

它读的就是 `pi-ssh-remote` 写在会话里的记录（`pi-ssh-remote-state`），所以传输一定落在「这个会话正在干活」的那台机器和那个目录。它不改 pi、不改 Pi Web、也不改 `pi-ssh-remote`，就是作为一个普通 pi 包和它装在一起。

## 安装

```bash
pi install npm:pi-ssh-remote
pi install npm:pi-ssh-remote-native
```

必须有 `pi-ssh-remote`：连接、端点列表、远端目录都在它那里。这个包是给**它加**文件传输，所以是装在原来那个旁边 —— 是配套，不是替代。它基于那个扩展的状态记录（version 1）和它的端点文件（`~/.pi/agent/ssh-remote-config.json`）。

要求：有 OpenSSH 的 `ssh` 客户端；认证走密钥或 agent（一律带 `BatchMode=yes`，所以要密码的连接会直接报错，不会卡在那等输入）。`~/.ssh/config` 全生效，`ProxyJump`、代理、agent 里的密钥都照常用。不用 `ssh2`，也不要求远端起 SFTP。

## 一次传输是什么样的

| | |
|---|---|
| **写到哪** | 只写这个会话记录里的那个端点，只写在记录的那个工作区里面。放不进这个映射的路径会被拒绝并说明原因，绝不猜，也绝不会改成本机写一份。要放别处只有 `--to <目录>`。 |
| **撞上已有文件** | 和本地写文件的规则一致：`error`（默认）拒绝；`skip` 原样不动；`overwrite` 只替换普通文件，不替换目录也不替换链接。判定发生在「打开」那一刻（`set -C`，也就是 `O_EXCL`），不是先查一遍再写 —— 查和写之间塞进来的文件躲不掉。 |
| **链接（symlink）** | 两边都拒绝跟随。路径在工作区里经过链接的一律拒绝，不会穿透写出去。 |
| **下载** | 字节先写进旁边的 `.part`，整段传完才改名到位；下坏一半永远不会顶掉已有文件。 |
| **限制** | 默认单文件 200 MB、一个目录最多 2000 个文件，都可配。走目录时链接不传，并且会说出来。 |
| **失败** | 被拒绝或连不上就照实说。**不会**退回去写到另一台机器上 —— 「会话看不见的文件」正是这个包要避免的事故。 |

## 工具

`remote_files` —— 给模型用，任务需要搬文件的时候调：

```
action:  push | pull | check | ls
paths:   push 传本地文件或目录；pull / check 传远端路径；ls 传一个目录
to:      目标目录，相对于映射出来的工作区
strategy: error | overwrite | skip
maxFileBytes: 这一次调用的大小上限
```

`check` 会先问远端那些路径上已经有什么（文件 / 目录 / 链接），一个字节都还没发出去之前问。

## 命令

```
/ssh-workspace                                       Pi Web 右侧栏标签页：远端 Files（支持拖拽上传）+ 远端 Terminal
/ssh-terminal                                        直接打开远端 /remote cd 目录下的 SSH 终端
/ssh-push notes.md data/ --to inbox --overwrite
/ssh-pull runs/last.log
/ssh-files data
```

在 Pi Web 里，`/ssh-workspace` 和 `/ssh-terminal` 基于 Pi Web 官方的 web card 协议（ADR 0008，`placement: "panel"`），**无需修改 Pi Web 任何代码**即可在右侧栏打开常驻标签页（不阻塞对话、Stop 不会关掉它）：

- **远端 Files**：展示当前 `/remote cd` 对应的远端目录（再次 `/remote cd` 自动同步）。直接把本地文件或文件夹拖进面板即可上传到远端（经 web card 分片传给扩展，再走 `ssh` + `set -C` 原子写入 + symlink 拒绝），支持文本预览、Pull 到本地、新建目录，以及上传后自动通知 agent 远端路径让 `read`/`bash` 立刻检测到。
- **远端 Terminal**：直接用 `ssh -tt` 打开位于 `/remote cd` 项目目录里的交互式终端，支持命令历史、`Ctrl+C` 和 `cd workspace`。
- 在 pi CLI 中同样的命令自动回退到 TUI 面板。

传目录时所有文件共用一条 SSH 连接（`ControlMaster`），一百个小文件只有一次握手。

## 这个包自己的设置

`~/.pi/agent/ssh-remote-native.json` —— 和 `pi-ssh-remote` 的文件分开，这样那个扩展升级也不会读到或动到：

```json
{
  "maxFileBytes": 209715200,
  "maxFiles": 2000,
  "exclude": ["^node_modules/", "\\.git/"]
}
```

文件坏了会报出来，不会「静悄悄把限制丢掉」继续传。

## 为什么是单独的包

Pi Web 的维护者把一个把这套行为放进 web 端的 PR 关了（[agegr/pi-web#1971](https://github.com/agegr/pi-web/pull/1971)，对应 issue #1970）：Pi Web 只读 pi 自己表达的东西，不为某个扩展的私有状态加行为，而且要保持是 pi 的薄封装。他们关的时候指的就是这里 —— *“The natural home for this is the extension: pi-ssh-remote already knows the endpoint and the mapping, so a command there (for example `/ssh-push <local path>`) would work in the CLI and in Pi Web alike.”* 这个包就是照着这句话做的。底层的传输代码就是那个 PR 里的代码，review 那一轮的修正都留着：`O_EXCL` 的打开、一级一级走并拒绝链接、大小限制、以及「拒绝」而不是「悄悄写到本地」。

Pi Web 那边什么都不用改：会话里连上了 `pi-ssh-remote`，工具会出现在工具列表里，`/ssh-push` 这些会出现在 `/` 里 —— 因为 Pi Web 显示的就是 pi 加载的东西。

## 和 pi-ssh-remote 的关系

基于并为 [`pi-ssh-remote`](https://www.npmjs.com/package/pi-ssh-remote)（Yutong Bian，MIT）而做。它读那个扩展写的会话记录和保存的端点，不注册任何顶替它工具的东西。如果状态格式变成这个包不认识的版本，传输会停下来报错，而不是按猜测继续动文件。

## 开发

```bash
npm install --include=dev
npm test        # 38 个用例：远端命令、映射、两个方向、Workspace 面板与远端终端
npm run typecheck
node scripts/live-check.mjs <端点 key>   # 对你自己选的真机跑一遍
```

## 许可

MIT。
