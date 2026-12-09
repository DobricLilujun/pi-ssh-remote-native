// Remote Workspace web card for Pi Web (ADR 0008, placement: "panel").
// Self-contained single module: no imports, erasable TypeScript only, Safari 16.2 safe.

type WorkspaceTab = "files" | "terminal";
type SshUploadStrategy = "error" | "overwrite" | "skip";

type RemoteDirEntry = {
  name: string;
  type: "f" | "d" | "l" | "o";
  size: number;
  mtime: number;
};

type UploadAck = {
  id: string;
  nextIndex?: number;
  done?: boolean;
  outcome?: "ok" | "exists" | "skipped" | "error";
  remotePath?: string;
  error?: string;
};

type FilePreviewState = {
  path: string;
  name: string;
  content: string;
  truncated: boolean;
  error?: string;
};

type RecentUpload = {
  path: string;
  remotePath: string;
  outcome: "ok" | "exists" | "skipped" | "error";
  error?: string;
};

type TerminalSnapshot = {
  status: "idle" | "connecting" | "connected" | "closed" | "error";
  endpoint?: string;
  cwd?: string;
  output: string;
  error?: string;
};

type State = {
  tab: WorkspaceTab;
  connected: boolean;
  endpoint?: string;
  remoteCwd?: string;
  sessionCwd?: string;
  refusal?: string;
  currentDir?: string;
  entries: RemoteDirEntry[];
  totalEntries: number;
  loading: boolean;
  notice?: { level: "info" | "success" | "warning" | "error"; text: string };
  preview?: FilePreviewState;
  uploadAck?: UploadAck;
  recentUploads: RecentUpload[];
  terminal: TerminalSnapshot;
};

type Card = {
  el: HTMLElement;
  props: State | undefined;
  send(message: unknown): boolean;
  cancel(): boolean;
};

type QueuedFile = {
  file: File;
  relativePath: string;
};

/** 24 KiB binary -> ~32 KiB base64 JSON, safely under Pi Web's 64 KiB message limit. */
const CHUNK_BYTES = 24 * 1024;

const CSS = `
:root { --card-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", var(--font-mono); }
html, body, #card { height: 100%; margin: 0; padding: 0; }
.ws { display: flex; flex-direction: column; height: 100%; box-sizing: border-box; background: var(--bg); color: var(--text); font-size: 13px; overflow: hidden; }
.ws-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; flex-wrap: wrap; }
.ws-id { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.ws-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--text-dim); }
.ws-dot.on { background: var(--success, var(--accent)); }
.ws-endpoint { font-family: var(--card-mono); font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ws-tabs { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; flex: none; }
.ws-tab { font: inherit; font-size: 12px; padding: 3px 10px; border: 0; background: none; color: var(--text-muted); cursor: pointer; }
.ws-tab:hover { background: var(--bg-hover); color: var(--text); }
.ws-tab.active { background: var(--bg-selected); color: var(--text); font-weight: 600; }
.ws-btn { font: inherit; font-size: 12px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text); cursor: pointer; white-space: nowrap; }
.ws-btn:hover { background: var(--bg-hover); }
.ws-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.ws-btn.small { font-size: 11px; padding: 2px 6px; }
.ws-select { font: inherit; font-size: 12px; padding: 3px 6px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text); }
.ws-notice { padding: 6px 12px; font-size: 12px; border-bottom: 1px solid var(--border); flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ws-notice.info { color: var(--text-muted); background: var(--bg-panel); }
.ws-notice.success { color: var(--success, var(--accent)); background: var(--bg-panel); }
.ws-notice.warning { color: var(--warning, var(--text)); background: var(--bg-panel); }
.ws-notice.error { color: var(--danger, var(--text)); background: var(--bg-panel); }
.ws-empty { padding: 24px 16px; color: var(--text-muted); display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
.ws-body { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ws-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 12px; border-bottom: 1px solid var(--border); flex: none; flex-wrap: wrap; }
.ws-crumbs { display: flex; align-items: center; gap: 2px; min-width: 0; flex: 1; overflow-x: auto; font-family: var(--card-mono); font-size: 12px; }
.ws-crumb { font: inherit; background: none; border: 0; color: var(--text-muted); cursor: pointer; padding: 2px 4px; border-radius: 4px; white-space: nowrap; }
.ws-crumb:hover { background: var(--bg-hover); color: var(--text); }
.ws-crumb.last { color: var(--text); font-weight: 600; }
.ws-actions { display: flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; }
.ws-upload-bar { padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); font-size: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; }
.ws-progress-track { flex: 1; height: 6px; border-radius: 999px; background: var(--border); overflow: hidden; min-width: 60px; }
.ws-progress-fill { height: 100%; background: var(--accent); transition: width 100ms linear; }
.ws-list { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 0; }
.ws-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 12px; cursor: pointer; border-bottom: 1px solid transparent; }
.ws-row:hover { background: var(--bg-hover); }
.ws-row-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.ws-icon { width: 16px; text-align: center; flex: none; color: var(--text-muted); font-family: var(--card-mono); font-size: 12px; }
.ws-name { font-family: var(--card-mono); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ws-row.dir .ws-name { font-weight: 600; }
.ws-meta { font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); flex: none; }
.ws-row-btns { display: flex; gap: 4px; opacity: 0.7; flex: none; }
.ws-row:hover .ws-row-btns { opacity: 1; }
.ws-drop-hint { padding: 8px 12px; font-size: 11px; color: var(--text-dim); border-top: 1px solid var(--border); background: var(--bg-panel); display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; }
.ws-drop-overlay { position: absolute; inset: 0; background: color-mix(in srgb, var(--accent) 14%, var(--bg)); border: 2px dashed var(--accent); display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 14px; color: var(--text); z-index: 10; pointer-events: none; }
.ws-preview { border-top: 1px solid var(--border); background: var(--bg-panel); display: flex; flex-direction: column; max-height: 45%; flex: none; }
.ws-preview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--border); font-family: var(--card-mono); font-size: 12px; }
.ws-preview-body { margin: 0; padding: 10px 12px; overflow: auto; font-family: var(--card-mono); font-size: 12px; line-height: 1.45; white-space: pre; color: var(--text); background: var(--bg); flex: 1; }
.ws-term { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ws-term-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; flex-wrap: wrap; }
.ws-term-status { font-family: var(--card-mono); font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ws-term-out { flex: 1; min-height: 0; margin: 0; padding: 10px 12px; overflow: auto; font-family: var(--card-mono); font-size: 12px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; background: var(--bg); color: var(--text); }
.ws-term-form { display: flex; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-term-input { flex: 1; font-family: var(--card-mono); font-size: 12px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
.ws-term-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.ws-chk { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-muted); cursor: pointer; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

/** Recursively collects dropped files & folders via `webkitGetAsEntry` when supported. */
async function collectDroppedFiles(transfer: DataTransfer): Promise<QueuedFile[]> {
  const results: QueuedFile[] = [];
  const items = transfer.items ? Array.from(transfer.items) : [];
  const entries: unknown[] = [];
  for (const item of items) {
    const anyItem = item as unknown as { webkitGetAsEntry?: () => unknown };
    if (typeof anyItem.webkitGetAsEntry === "function") {
      const entry = anyItem.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }
  if (entries.length > 0) {
    const walk = async (entry: unknown, prefix: string): Promise<void> => {
      const e = entry as {
        isFile?: boolean;
        isDirectory?: boolean;
        name: string;
        file?: (ok: (f: File) => void, err: () => void) => void;
        createReader?: () => { readEntries: (ok: (batch: unknown[]) => void, err: () => void) => void };
      };
      if (e.isFile && typeof e.file === "function") {
        const file = await new Promise<File | null>((resolve) => {
          e.file!((f) => resolve(f), () => resolve(null));
        });
        if (file) results.push({ file, relativePath: prefix ? `${prefix}/${e.name}` : e.name });
      } else if (e.isDirectory && typeof e.createReader === "function") {
        const reader = e.createReader();
        const children: unknown[] = [];
        for (;;) {
          const batch = await new Promise<unknown[]>((resolve) => {
            reader.readEntries((b) => resolve(b), () => resolve([]));
          });
          if (batch.length === 0) break;
          children.push(...batch);
        }
        const nextPrefix = prefix ? `${prefix}/${e.name}` : e.name;
        for (const child of children) await walk(child, nextPrefix);
      }
    };
    for (const entry of entries) await walk(entry, "");
    return results;
  }
  const files = transfer.files ? Array.from(transfer.files) : [];
  for (const file of files) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    results.push({ file, relativePath: rel });
  }
  return results;
}

export default function workspaceCard(initial: Card) {
  let card = initial;
  const style = el("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const root = el("div", "ws");
  card.el.appendChild(root);

  let strategy: SshUploadStrategy = "error";
  let autoTellAgent = true;
  let dragDepth = 0;
  let dragging = false;

  // Upload queue state (client-side flow control driven by `props.uploadAck`).
  let uploadQueue: QueuedFile[] = [];
  let uploadTotalCount = 0;
  let uploadDoneCount = 0;
  let currentUpload: {
    id: string;
    relativePath: string;
    bytes: Uint8Array;
    totalChunks: number;
    sentChunks: number;
    endSent: boolean;
  } | null = null;
  let uploadedRemotePaths: string[] = [];
  let lastHandledAckKey = "";

  // Terminal input history.
  const termHistory: string[] = [];
  let termHistoryIndex = -1;
  let termDraft = "";
  let termPreEl: HTMLPreElement | null = null;
  let lastTermOutput = "";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.style.display = "none";
  root.appendChild(fileInput);
  fileInput.addEventListener("change", () => {
    const picked = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = "";
    if (picked.length > 0) {
      enqueueUploads(picked.map((file) => ({ file, relativePath: file.name })));
    }
  });

  function enqueueUploads(items: QueuedFile[]): void {
    if (items.length === 0) return;
    if (!currentUpload && uploadQueue.length === 0) {
      uploadTotalCount = items.length;
      uploadDoneCount = 0;
      uploadedRemotePaths = [];
    } else {
      uploadTotalCount += items.length;
    }
    uploadQueue.push(...items);
    if (!currentUpload) void startNextUpload();
    render();
  }

  async function startNextUpload(): Promise<void> {
    if (currentUpload) return;
    const next = uploadQueue.shift();
    if (!next) {
      if (autoTellAgent && uploadedRemotePaths.length > 0) {
        const paths = [...uploadedRemotePaths];
        uploadedRemotePaths = [];
        card.send({ type: "tell-agent", paths, triggerTurn: false });
      }
      render();
      return;
    }
    const buffer = await next.file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const id = `u_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const totalChunks = Math.ceil(bytes.length / CHUNK_BYTES);
    currentUpload = {
      id,
      relativePath: next.relativePath,
      bytes,
      totalChunks,
      sentChunks: 0,
      endSent: false,
    };
    card.send({
      type: "upload-start",
      id,
      relativePath: next.relativePath,
      size: bytes.length,
      strategy,
    });
    render();
  }

  function processUploadAck(ack: UploadAck | undefined): void {
    if (!ack || !currentUpload || ack.id !== currentUpload.id) return;
    const key = `${ack.id}:${ack.nextIndex ?? ""}:${ack.done ? "1" : "0"}`;
    if (key === lastHandledAckKey) return;
    lastHandledAckKey = key;

    if (ack.done) {
      if (ack.outcome === "ok" && ack.remotePath) {
        uploadedRemotePaths.push(ack.remotePath);
      }
      uploadDoneCount += 1;
      currentUpload = null;
      void startNextUpload();
      return;
    }

    if (typeof ack.nextIndex === "number") {
      if (ack.nextIndex < currentUpload.totalChunks) {
        const start = ack.nextIndex * CHUNK_BYTES;
        const slice = currentUpload.bytes.subarray(start, start + CHUNK_BYTES);
        currentUpload.sentChunks = ack.nextIndex + 1;
        card.send({
          type: "upload-chunk",
          id: currentUpload.id,
          index: ack.nextIndex,
          data: bytesToBase64(slice),
        });
      } else if (!currentUpload.endSent) {
        currentUpload.endSent = true;
        card.send({ type: "upload-end", id: currentUpload.id });
      }
    }
  }

  function render(): void {
    const s = card.props;
    // Preserve terminal scroll & draft across re-renders.
    const wasAtBottom = termPreEl
      ? termPreEl.scrollHeight - termPreEl.scrollTop - termPreEl.clientHeight < 24
      : true;

    root.innerHTML = "";
    root.appendChild(fileInput);

    if (!s) {
      root.appendChild(el("div", "ws-empty", "Loading SSH workspace…"));
      return;
    }

    // Header
    const head = el("div", "ws-head");
    const idBox = el("div", "ws-id");
    idBox.appendChild(el("span", s.connected ? "ws-dot on" : "ws-dot"));
    idBox.appendChild(
      el("span", "ws-endpoint", s.connected ? `${s.endpoint}:${s.remoteCwd}` : "SSH Workspace (disconnected)"),
    );
    head.appendChild(idBox);

    if (s.connected) {
      const tabs = el("div", "ws-tabs");
      const filesTab = el("button", s.tab === "files" ? "ws-tab active" : "ws-tab", "Files");
      filesTab.type = "button";
      filesTab.onclick = () => card.send({ type: "tab", tab: "files" });
      const termTab = el("button", s.tab === "terminal" ? "ws-tab active" : "ws-tab", "Terminal");
      termTab.type = "button";
      termTab.onclick = () => card.send({ type: "tab", tab: "terminal" });
      tabs.append(filesTab, termTab);
      head.appendChild(tabs);
    }

    const syncBtn = el("button", "ws-btn", "Sync");
    syncBtn.type = "button";
    syncBtn.title = "Sync with current /remote and /remote cd";
    syncBtn.onclick = () => card.send({ type: "sync" });
    head.appendChild(syncBtn);
    root.appendChild(head);

    if (s.notice) {
      const notice = el("div", `ws-notice ${s.notice.level}`);
      notice.appendChild(el("span", undefined, s.notice.text));
      root.appendChild(notice);
    }

    if (!s.connected) {
      const empty = el("div", "ws-empty");
      empty.appendChild(
        el(
          "div",
          undefined,
          s.refusal ?? "This session is not connected to a remote SSH server. Run /remote (pi-ssh-remote) to connect, then click Sync.",
        ),
      );
      root.appendChild(empty);
      return;
    }

    const body = el("div", "ws-body");
    if (s.tab === "files") {
      renderFiles(body, s);
    } else {
      renderTerminal(body, s, wasAtBottom);
    }
    root.appendChild(body);
  }

  function renderFiles(body: HTMLElement, s: State): void {
    const remoteRoot = (s.remoteCwd ?? "/").replace(/\/+$/, "") || "/";
    const currentDir = (s.currentDir ?? remoteRoot).replace(/\/+$/, "") || "/";

    // Toolbar: breadcrumbs + actions
    const bar = el("div", "ws-toolbar");
    const crumbs = el("div", "ws-crumbs");
    const rel = currentDir === remoteRoot ? "" : currentDir.slice(remoteRoot.length + 1);
    const segments = rel ? rel.split("/").filter(Boolean) : [];

    const rootBtn = el("button", segments.length === 0 ? "ws-crumb last" : "ws-crumb", remoteRoot);
    rootBtn.type = "button";
    rootBtn.onclick = () => card.send({ type: "ls", dir: remoteRoot });
    crumbs.appendChild(rootBtn);

    let acc = remoteRoot;
    segments.forEach((seg, idx) => {
      crumbs.appendChild(el("span", undefined, "/"));
      acc = `${acc}/${seg}`;
      const targetDir = acc;
      const btn = el("button", idx === segments.length - 1 ? "ws-crumb last" : "ws-crumb", seg);
      btn.type = "button";
      btn.onclick = () => card.send({ type: "ls", dir: targetDir });
      crumbs.appendChild(btn);
    });
    bar.appendChild(crumbs);

    const actions = el("div", "ws-actions");
    const strat = el("select", "ws-select");
    strat.title = "Conflict strategy when uploading";
    for (const opt of ["error", "skip", "overwrite"] as const) {
      const o = document.createElement("option");
      o.value = opt;
      o.textContent = opt;
      if (opt === strategy) o.selected = true;
      strat.appendChild(o);
    }
    strat.onchange = () => {
      strategy = strat.value as SshUploadStrategy;
    };

    const mkdirBtn = el("button", "ws-btn", "+ Folder");
    mkdirBtn.type = "button";
    mkdirBtn.onclick = () => {
      const name = window.prompt("New remote folder name:");
      if (name && name.trim()) card.send({ type: "mkdir", name: name.trim() });
    };

    const uploadBtn = el("button", "ws-btn primary", "Upload");
    uploadBtn.type = "button";
    uploadBtn.onclick = () => fileInput.click();

    const refreshBtn = el("button", "ws-btn", "↻");
    refreshBtn.type = "button";
    refreshBtn.title = "Refresh remote folder";
    refreshBtn.onclick = () => card.send({ type: "ls", dir: currentDir });

    actions.append(strat, mkdirBtn, uploadBtn, refreshBtn);
    bar.appendChild(actions);
    body.appendChild(bar);

    // Upload progress bar
    if (currentUpload) {
      const upBar = el("div", "ws-upload-bar");
      const pct = currentUpload.totalChunks > 0
        ? Math.round((currentUpload.sentChunks / currentUpload.totalChunks) * 100)
        : 100;
      upBar.appendChild(
        el("span", undefined, `Uploading ${uploadDoneCount + 1}/${uploadTotalCount}: ${currentUpload.relativePath} (${pct}%)`),
      );
      const track = el("div", "ws-progress-track");
      const fill = el("div", "ws-progress-fill");
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      upBar.appendChild(track);
      const cancelBtn = el("button", "ws-btn small", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.onclick = () => {
        const id = currentUpload?.id;
        uploadQueue = [];
        currentUpload = null;
        if (id) card.send({ type: "upload-cancel", id });
        render();
      };
      upBar.appendChild(cancelBtn);
      body.appendChild(upBar);
    }

    // Drag & drop handlers on the files body
    body.ondragenter = (event) => {
      event.preventDefault();
      dragDepth += 1;
      if (!dragging) {
        dragging = true;
        render();
      }
    };
    body.ondragover = (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    body.ondragleave = (event) => {
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && dragging) {
        dragging = false;
        render();
      }
    };
    body.ondrop = (event) => {
      event.preventDefault();
      dragDepth = 0;
      dragging = false;
      const transfer = event.dataTransfer;
      if (transfer) {
        void collectDroppedFiles(transfer).then((files) => enqueueUploads(files));
      } else {
        render();
      }
    };

    // File list
    const list = el("div", "ws-list");
    if (s.loading && s.entries.length === 0) {
      list.appendChild(el("div", "ws-empty", "Loading remote directory…"));
    } else {
      if (currentDir !== remoteRoot) {
        const parent = currentDir.slice(0, currentDir.lastIndexOf("/")) || "/";
        const upRow = el("div", "ws-row dir");
        const upMain = el("div", "ws-row-main");
        upMain.append(el("span", "ws-icon", "↩"), el("span", "ws-name", ".."));
        upRow.appendChild(upMain);
        upRow.onclick = () => card.send({ type: "ls", dir: parent });
        list.appendChild(upRow);
      }

      if (s.entries.length === 0) {
        list.appendChild(el("div", "ws-empty", "Empty folder. Drop files or folders here to upload directly to the remote server."));
      }

      for (const entry of s.entries) {
        const fullPath = `${currentDir}/${entry.name}`;
        const row = el("div", entry.type === "d" ? "ws-row dir" : "ws-row");
        const main = el("div", "ws-row-main");
        const icon = entry.type === "d" ? "▸" : entry.type === "l" ? "↪" : "·";
        main.append(el("span", "ws-icon", icon), el("span", "ws-name", entry.name));
        row.appendChild(main);

        if (entry.type === "f") {
          row.appendChild(el("span", "ws-meta", formatBytes(entry.size)));
        }

        const rowBtns = el("div", "ws-row-btns");
        const tellBtn = el("button", "ws-btn small", "@ Agent");
        tellBtn.type = "button";
        tellBtn.title = "Tell the agent this remote path";
        tellBtn.onclick = (event) => {
          event.stopPropagation();
          card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: false });
        };
        rowBtns.appendChild(tellBtn);

        if (entry.type === "f") {
          const pullBtn = el("button", "ws-btn small", "Pull");
          pullBtn.type = "button";
          pullBtn.title = "Download to local session folder";
          pullBtn.onclick = (event) => {
            event.stopPropagation();
            card.send({ type: "pull", path: fullPath, strategy });
          };
          rowBtns.appendChild(pullBtn);
        }
        row.appendChild(rowBtns);

        row.onclick = () => {
          if (entry.type === "d") card.send({ type: "ls", dir: fullPath });
          else if (entry.type === "f") card.send({ type: "preview", path: fullPath });
        };
        list.appendChild(row);
      }

      if (s.totalEntries > s.entries.length) {
        list.appendChild(
          el("div", "ws-empty", `Showing first ${s.entries.length} of ${s.totalEntries} entries.`),
        );
      }
    }
    body.appendChild(list);

    // File preview drawer
    if (s.preview) {
      const pv = el("div", "ws-preview");
      const pvHead = el("div", "ws-preview-head");
      pvHead.appendChild(el("span", undefined, `${s.preview.name}${s.preview.truncated ? " (first 14 KB)" : ""}`));
      const pvBtns = el("div", "ws-actions");
      const askBtn = el("button", "ws-btn small", "Ask agent");
      askBtn.type = "button";
      askBtn.onclick = () => card.send({ type: "tell-agent", paths: [s.preview!.path], triggerTurn: true });
      const closeBtn = el("button", "ws-btn small", "Close");
      closeBtn.type = "button";
      closeBtn.onclick = () => card.send({ type: "close-preview" });
      pvBtns.append(askBtn, closeBtn);
      pvHead.appendChild(pvBtns);
      pv.appendChild(pvHead);
      pv.appendChild(el("pre", "ws-preview-body", s.preview.error ?? s.preview.content));
      body.appendChild(pv);
    }

    // Bottom hint bar
    const hint = el("div", "ws-drop-hint");
    hint.appendChild(el("span", undefined, `Drop files or folders anywhere above → ${currentDir}`));
    const chkLabel = el("label", "ws-chk");
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = autoTellAgent;
    chk.onchange = () => {
      autoTellAgent = chk.checked;
    };
    chkLabel.append(chk, "Notify agent on upload");
    hint.appendChild(chkLabel);
    body.appendChild(hint);

    if (dragging) {
      body.appendChild(el("div", "ws-drop-overlay", `Drop to upload to ${s.endpoint}:${currentDir}`));
    }
  }

  function renderTerminal(body: HTMLElement, s: State, wasAtBottom: boolean): void {
    const wrap = el("div", "ws-term");
    const bar = el("div", "ws-term-bar");
    const statusText = `${s.terminal.status} · ${s.terminal.cwd ?? s.currentDir ?? s.remoteCwd}`;
    bar.appendChild(el("span", "ws-term-status", statusText));

    const actions = el("div", "ws-actions");
    const cdBtn = el("button", "ws-btn small", "cd workspace");
    cdBtn.type = "button";
    cdBtn.title = "Change shell directory to current remote folder";
    cdBtn.onclick = () => card.send({ type: "term-cd" });

    const ctrlC = el("button", "ws-btn small", "Ctrl+C");
    ctrlC.type = "button";
    ctrlC.onclick = () => card.send({ type: "term-input", data: "\x03" });

    const clearBtn = el("button", "ws-btn small", "Clear");
    clearBtn.type = "button";
    clearBtn.onclick = () => card.send({ type: "term-clear" });

    const reconnectBtn = el("button", "ws-btn small", s.terminal.status === "connected" ? "Restart" : "Connect");
    reconnectBtn.type = "button";
    reconnectBtn.onclick = () => card.send({ type: "term-start" });

    actions.append(cdBtn, ctrlC, clearBtn, reconnectBtn);
    bar.appendChild(actions);
    wrap.appendChild(bar);

    const pre = el("pre", "ws-term-out", s.terminal.output || "(Terminal idle. Click Connect or type a command below.)");
    termPreEl = pre;
    wrap.appendChild(pre);

    const form = el("form", "ws-term-form");
    const input = el("input", "ws-term-input");
    input.type = "text";
    input.placeholder = `Run command on ${s.endpoint}…`;
    input.value = termDraft;
    input.oninput = () => {
      termDraft = input.value;
    };
    input.onkeydown = (event) => {
      if (event.key === "ArrowUp" && termHistory.length > 0) {
        event.preventDefault();
        termHistoryIndex = Math.min(termHistory.length - 1, termHistoryIndex + 1);
        input.value = termHistory[termHistory.length - 1 - termHistoryIndex] ?? "";
        termDraft = input.value;
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        termHistoryIndex = Math.max(-1, termHistoryIndex - 1);
        input.value = termHistoryIndex === -1 ? "" : (termHistory[termHistory.length - 1 - termHistoryIndex] ?? "");
        termDraft = input.value;
      } else if (event.ctrlKey && event.key.toLowerCase() === "c" && input.value === "") {
        event.preventDefault();
        card.send({ type: "term-input", data: "\x03" });
      }
    };
    const sendBtn = el("button", "ws-btn primary", "Send");
    sendBtn.type = "submit";
    form.onsubmit = (event) => {
      event.preventDefault();
      const line = input.value;
      if (line.trim()) {
        termHistory.push(line);
        if (termHistory.length > 100) termHistory.shift();
      }
      termHistoryIndex = -1;
      termDraft = "";
      input.value = "";
      card.send({ type: "term-input", data: `${line}\n` });
    };
    form.append(input, sendBtn);
    wrap.appendChild(form);
    body.appendChild(wrap);

    if (wasAtBottom || s.terminal.output !== lastTermOutput) {
      lastTermOutput = s.terminal.output;
      pre.scrollTop = pre.scrollHeight;
    }
  }

  processUploadAck(card.props?.uploadAck);
  render();

  return {
    update(next: Card) {
      card = next;
      processUploadAck(card.props?.uploadAck);
      render();
    },
    dispose() {
      uploadQueue = [];
      currentUpload = null;
      root.remove();
    },
  };
}
