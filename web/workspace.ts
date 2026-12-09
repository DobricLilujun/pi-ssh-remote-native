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
  phase?: "receiving" | "pushing" | "done";
  done?: boolean;
  outcome?: "ok" | "exists" | "skipped" | "error";
  remotePath?: string;
  error?: string;
};

type FilePreviewState = {
  path: string;
  name: string;
  kind?: "text" | "image" | "binary";
  content: string;
  dataUrl?: string;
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

/** 24 KiB raw binary -> ~32 KiB base64 JSON, well under Pi Web's 64 KiB message limit. */
const CHUNK_BYTES = 24 * 1024;
const SVG_NS = "http://www.w3.org/2000/svg";

const CSS = `
:root {
  --card-ui: var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  --card-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", var(--font-mono);
}
html, body, #card { height: 100%; margin: 0; padding: 0 !important; overflow: hidden; }
.ws { position: relative; display: flex; flex-direction: column; height: 100%; box-sizing: border-box; background: var(--bg); color: var(--text); font-family: var(--card-ui); font-size: 13px; -webkit-font-smoothing: antialiased; }
.ws-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-id { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
.ws-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--text-dim); }
.ws-dot.on { background: var(--success, var(--accent)); }
.ws-host { font-size: 12px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ws-head-right { display: flex; align-items: center; gap: 6px; flex: none; }
.ws-seg { display: inline-flex; padding: 2px; border-radius: 7px; background: var(--bg); border: 1px solid var(--border); gap: 2px; }
.ws-seg-btn { font: inherit; font-size: 12px; padding: 2px 10px; border: 0; border-radius: 5px; background: transparent; color: var(--text-muted); cursor: pointer; transition: background 120ms ease, color 120ms ease; }
.ws-seg-btn:hover { color: var(--text); }
.ws-seg-btn.active { background: var(--bg-selected); color: var(--text); font-weight: 600; }
.ws-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text-muted); cursor: pointer; transition: background 120ms ease, color 120ms ease, border-color 120ms ease; flex: none; }
.ws-icon-btn:hover { background: var(--bg-hover); color: var(--text); border-color: var(--border); }
.ws-btn { display: inline-flex; align-items: center; gap: 5px; font: inherit; font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text); cursor: pointer; white-space: nowrap; transition: background 120ms ease, border-color 120ms ease; }
.ws-btn:hover { background: var(--bg-hover); }
.ws-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.ws-btn.primary:hover { filter: brightness(1.06); }
.ws-btn.ghost { border-color: transparent; background: transparent; color: var(--text-muted); padding: 3px 6px; font-size: 11px; }
.ws-btn.ghost:hover { background: var(--bg-hover); color: var(--text); }
.ws-select { font: inherit; font-size: 11px; padding: 3px 6px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text-muted); cursor: pointer; }
.ws-select:hover { color: var(--text); }
.ws-content { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ws-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--border); flex: none; }
.ws-crumbs { display: flex; align-items: center; gap: 2px; min-width: 0; flex: 1; overflow-x: auto; font-family: var(--card-mono); font-size: 11.5px; scrollbar-width: none; }
.ws-crumbs::-webkit-scrollbar { display: none; }
.ws-crumb { font: inherit; background: none; border: 0; color: var(--text-muted); cursor: pointer; padding: 2px 4px; border-radius: 4px; white-space: nowrap; }
.ws-crumb:hover { background: var(--bg-hover); color: var(--text); }
.ws-crumb.last { color: var(--text); font-weight: 600; }
.ws-sep { color: var(--text-dim); user-select: none; }
.ws-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.ws-inline-form { display: flex; align-items: center; gap: 6px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-input { flex: 1; font: inherit; font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); min-width: 0; }
.ws-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.ws-notice { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; font-size: 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-notice.info { color: var(--text-muted); }
.ws-notice.success { color: var(--success, var(--accent)); }
.ws-notice.warning { color: var(--warning, var(--text)); }
.ws-notice.error { color: var(--danger, var(--text)); }
.ws-upload-box { padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); display: flex; flex-direction: column; gap: 6px; flex: none; }
.ws-upload-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.ws-upload-title { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ws-upload-sub { font-family: var(--card-mono); font-size: 11px; color: var(--text-muted); flex: none; }
.ws-track { width: 100%; height: 5px; border-radius: 999px; background: var(--border); overflow: hidden; position: relative; }
.ws-fill { height: 100%; background: var(--accent); border-radius: 999px; transition: width 120ms linear; }
.ws-fill.indeterminate { width: 40% !important; position: absolute; left: 0; animation: ws-slide 1.1s ease-in-out infinite; }
@keyframes ws-slide { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }
.ws-list { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 6px; }
.ws-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 8px; border-radius: 6px; cursor: pointer; transition: background 100ms ease, outline-color 100ms ease; }
.ws-row:hover { background: var(--bg-hover); }
.ws-row.is-drop-target { background: color-mix(in srgb, var(--accent) 16%, var(--bg-panel)); outline: 1.5px dashed var(--accent); outline-offset: -1px; }
.ws-row-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.ws-row-ico { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: none; color: var(--text-muted); }
.ws-row.dir .ws-row-ico { color: var(--accent); }
.ws-name { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text); }
.ws-row.dir .ws-name { font-weight: 500; }
.ws-size { font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); flex: none; }
.ws-row-actions { display: flex; align-items: center; gap: 2px; opacity: 0; transition: opacity 100ms ease; flex: none; }
.ws-row:hover .ws-row-actions, .ws-row:focus-within .ws-row-actions { opacity: 1; }
.ws-empty { padding: 28px 16px; color: var(--text-muted); font-size: 12.5px; text-align: center; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.ws-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-top: 1px solid var(--border); background: var(--bg-panel); font-size: 11.5px; color: var(--text-dim); flex: none; }
.ws-chk { display: inline-flex; align-items: center; gap: 5px; color: var(--text-muted); cursor: pointer; user-select: none; }
.ws-preview { border-top: 1px solid var(--border); background: var(--bg-panel); display: flex; flex-direction: column; max-height: 48%; flex: none; }
.ws-preview.expanded { position: absolute; inset: 0; max-height: none; z-index: 15; border-top: 0; }
.ws-preview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--border); font-size: 12px; font-weight: 500; flex: none; }
.ws-preview-body { margin: 0; padding: 8px 0; overflow: auto; font-family: var(--card-mono); font-size: 12px; line-height: 1.5; color: var(--text); background: var(--bg); flex: 1; }
.ws-code-table { width: 100%; border-collapse: collapse; table-layout: auto; }
.ws-code-ln { width: 1%; min-width: 34px; padding: 0 10px 0 12px; text-align: right; color: var(--text-dim); user-select: none; vertical-align: top; }
.ws-code-txt { padding: 0 12px 0 4px; white-space: pre; vertical-align: top; }
.ws-preview-img { display: block; max-width: 100%; max-height: 100%; margin: 12px auto; border-radius: 6px; border: 1px solid var(--border); }
.ws-preview-msg { padding: 16px; color: var(--text-muted); font-family: var(--card-ui); font-size: 12.5px; display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
.ws-ctx { position: fixed; z-index: 40; min-width: 185px; padding: 4px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-panel); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; gap: 2px; }
.ws-ctx-item { font: inherit; font-size: 12px; text-align: left; padding: 6px 10px; border: 0; border-radius: 5px; background: transparent; color: var(--text); cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ws-ctx-item:hover { background: var(--bg-hover); }
.ws-ctx-item.accent { color: var(--accent); font-weight: 500; }
.ws-ctx-sep { height: 1px; background: var(--border); margin: 2px 4px; }
.ws-badge { font-family: var(--card-mono); font-size: 10.5px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); background: var(--bg); color: var(--text-muted); cursor: pointer; flex: none; }
.ws-badge:hover { color: var(--text); border-color: var(--accent); }
.ws-badge.active { color: var(--accent); border-color: var(--accent); }
.ws-drop-overlay { position: absolute; inset: 8px; border-radius: 10px; background: color-mix(in srgb, var(--accent) 12%, var(--bg)); border: 2px dashed var(--accent); display: none; flex-direction: column; align-items: center; justify-content: center; gap: 6px; z-index: 20; pointer-events: none; text-align: center; padding: 16px; }
.ws.is-dragging .ws-drop-overlay { display: flex; }
.ws-drop-title { font-size: 14px; font-weight: 600; color: var(--text); }
.ws-drop-sub { font-family: var(--card-mono); font-size: 11.5px; color: var(--text-muted); }
.ws-term-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-term-path { font-family: var(--card-mono); font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.ws-term-out { flex: 1; min-height: 0; margin: 0; padding: 10px 12px; overflow: auto; font-family: var(--card-mono); font-size: 12px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; background: var(--bg); color: var(--text); }
.ws-term-form { display: flex; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.ws-term-input { flex: 1; font-family: var(--card-mono); font-size: 12px; padding: 6px 9px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); min-width: 0; }
.ws-term-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
@media (prefers-reduced-motion: reduce) { .ws-fill.indeterminate { animation: none; width: 100% !important; } }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconSvg(kind: "folder" | "file" | "link" | "upload" | "mkdir" | "refresh" | "pull" | "agent" | "close" | "up"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const paths: Record<typeof kind, string[]> = {
    folder: ["M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z"],
    file: ["M4 2.5h5l3 3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z", "M9 2.5V6h3"],
    link: ["M6.5 9.5 9.5 6.5", "M7.5 4.5 9 3a2.5 2.5 0 0 1 3.5 3.5L11 8", "M8.5 11.5 7 13a2.5 2.5 0 0 1-3.5-3.5L5 8"],
    upload: ["M8 10.5V3", "M5 6l3-3 3 3", "M3 12.5h10"],
    mkdir: ["M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z", "M8 7v3.5", "M6.25 8.75h3.5"],
    refresh: ["M13 8a5 5 0 1 1-1.3-3.4", "M13 2.8v2.4h-2.4"],
    pull: ["M8 3v7.5", "M5 7.5 8 10.5l3-3", "M3 12.5h10"],
    agent: ["M2.5 8h11", "M9.5 4.5 13 8l-3.5 3.5"],
    close: ["M4 4l8 8", "M12 4l-8 8"],
    up: ["M8 12.5V4", "M4.5 7.5 8 4l3.5 3.5"],
  };
  for (const d of paths[kind]) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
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

/**
 * Captures dropped entries/files SYNCHRONOUSLY while `DataTransfer` is still
 * live in the `drop` event, then resolves nested folders asynchronously.
 */
function captureDrop(transfer: DataTransfer): Promise<QueuedFile[]> {
  const rawEntries: unknown[] = [];
  if (transfer.items) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i] as unknown as { webkitGetAsEntry?: () => unknown };
      if (typeof item.webkitGetAsEntry === "function") {
        const entry = item.webkitGetAsEntry();
        if (entry) rawEntries.push(entry);
      }
    }
  }
  const rawFiles: File[] = transfer.files ? Array.from(transfer.files) : [];

  if (rawEntries.length > 0) {
    return (async () => {
      const results: QueuedFile[] = [];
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
      for (const entry of rawEntries) await walk(entry, "");
      if (results.length > 0) return results;
      return rawFiles.map((file) => ({
        file,
        relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
      }));
    })();
  }

  return Promise.resolve(
    rawFiles.map((file) => ({
      file,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    })),
  );
}

export default function workspaceCard(initial: Card) {
  let card = initial;
  const style = el("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  // Persistent outer shell: drag listeners & drop overlay live here so `render()`
  // NEVER tears down the drop target while the user is dragging files over it.
  const root = el("div", "ws");
  const content = el("div", "ws-content");
  const overlay = el("div", "ws-drop-overlay");
  const overlayTitle = el("div", "ws-drop-title", "Drop files or folders to upload");
  const overlaySub = el("div", "ws-drop-sub", "");
  overlay.append(overlayTitle, overlaySub);

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.style.display = "none";

  root.append(content, overlay, fileInput);
  card.el.appendChild(root);

  let strategy: SshUploadStrategy = "error";
  let autoTellAgent = true;
  let showMkdir = false;
  let mkdirDraft = "";
  let previewExpanded = false;
  let contextMenu: { x: number; y: number; entry: RemoteDirEntry; fullPath: string } | null = null;
  let dragDepth = 0;
  let dropTargetFolder = "";
  let highlightedRow: HTMLElement | null = null;

  function clearDropHighlight(): void {
    if (highlightedRow) {
      highlightedRow.classList.remove("is-drop-target");
      highlightedRow = null;
    }
    dropTargetFolder = "";
    root.classList.remove("is-dragging");
  }

  // Upload queue & two-hop progress state.
  let uploadQueue: QueuedFile[] = [];
  let uploadTotalCount = 0;
  let uploadDoneCount = 0;
  let currentUpload: {
    id: string;
    relativePath: string;
    bytes: Uint8Array;
    totalChunks: number;
    sentBytes: number;
    phase: "uploading" | "pushing";
    endSent: boolean;
  } | null = null;
  let uploadedRemotePaths: string[] = [];
  let lastHandledAckKey = "";
  let localError: string | null = null;

  // Terminal input history.
  const termHistory: string[] = [];
  let termHistoryIndex = -1;
  let termDraft = "";
  let termPreEl: HTMLPreElement | null = null;
  let lastTermOutput = "";

  fileInput.addEventListener("change", () => {
    const picked = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = "";
    if (picked.length > 0) {
      enqueueUploads(picked.map((file) => ({ file, relativePath: file.name })));
    }
  });

  // Document-level drag-and-drop: never destroyed by `render()`.
  // Hovering a folder row highlights that exact folder; hovering elsewhere drops into `currentDir`.
  const updateDropTarget = (target: EventTarget | null) => {
    const folderEl = target instanceof Element ? (target.closest("[data-drop-dir]") as HTMLElement | null) : null;
    const folderName = folderEl?.getAttribute("data-drop-dir") ?? "";
    if (folderEl && folderName) {
      if (highlightedRow && highlightedRow !== folderEl) highlightedRow.classList.remove("is-drop-target");
      highlightedRow = folderEl;
      folderEl.classList.add("is-drop-target");
      dropTargetFolder = folderName;
      root.classList.remove("is-dragging");
    } else {
      if (highlightedRow) {
        highlightedRow.classList.remove("is-drop-target");
        highlightedRow = null;
      }
      dropTargetFolder = "";
      overlaySub.textContent = `${card.props?.endpoint ?? ""}:${card.props?.currentDir ?? card.props?.remoteCwd ?? ""}`;
      root.classList.add("is-dragging");
    }
  };
  const onDragEnter = (event: DragEvent) => {
    event.preventDefault();
    if (!card.props?.connected || card.props.tab !== "files") return;
    dragDepth += 1;
    updateDropTarget(event.target);
  };
  const onDragOver = (event: DragEvent) => {
    event.preventDefault();
    if (!card.props?.connected || card.props.tab !== "files") {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    updateDropTarget(event.target);
  };
  const onDragLeave = (event: DragEvent) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) clearDropHighlight();
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    const targetFolder = dropTargetFolder;
    dragDepth = 0;
    clearDropHighlight();
    if (!card.props?.connected || card.props.tab !== "files") return;
    const transfer = event.dataTransfer;
    if (!transfer) return;
    void captureDrop(transfer).then((files) => {
      if (files.length === 0) {
        localError = "No files found in drop.";
        render();
        return;
      }
      localError = null;
      const prefixed = targetFolder
        ? files.map((item) => ({ file: item.file, relativePath: `${targetFolder}/${item.relativePath}` }))
        : files;
      enqueueUploads(prefixed);
    });
  };
  const onDocClick = () => {
    if (contextMenu) {
      contextMenu = null;
      render();
    }
  };
  document.addEventListener("click", onDocClick);
  document.addEventListener("dragenter", onDragEnter);
  document.addEventListener("dragover", onDragOver);
  document.addEventListener("dragleave", onDragLeave);
  document.addEventListener("drop", onDrop);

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
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await next.file.arrayBuffer());
    } catch {
      localError = `Could not read ${next.relativePath} from browser.`;
      uploadDoneCount += 1;
      void startNextUpload();
      render();
      return;
    }
    const id = `u_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const totalChunks = Math.ceil(bytes.length / CHUNK_BYTES);
    currentUpload = {
      id,
      relativePath: next.relativePath,
      bytes,
      totalChunks,
      sentBytes: 0,
      phase: "uploading",
      endSent: false,
    };
    const ok = card.send({
      type: "upload-start",
      id,
      relativePath: next.relativePath,
      size: bytes.length,
      strategy,
    });
    if (!ok) {
      localError = "Panel session is not ready to receive uploads. Try Sync.";
      currentUpload = null;
      uploadQueue = [];
    }
    render();
  }

  function processUploadAck(ack: UploadAck | undefined): void {
    if (!ack || !currentUpload || ack.id !== currentUpload.id) return;
    const key = `${ack.id}:${ack.phase ?? ""}:${ack.nextIndex ?? ""}:${ack.done ? "1" : "0"}`;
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

    if (ack.phase === "pushing") {
      currentUpload.phase = "pushing";
      return;
    }

    if (typeof ack.nextIndex === "number") {
      if (ack.nextIndex < currentUpload.totalChunks) {
        const start = ack.nextIndex * CHUNK_BYTES;
        const end = Math.min(start + CHUNK_BYTES, currentUpload.bytes.length);
        const slice = currentUpload.bytes.subarray(start, end);
        currentUpload.sentBytes = end;
        card.send({
          type: "upload-chunk",
          id: currentUpload.id,
          index: ack.nextIndex,
          data: bytesToBase64(slice),
        });
      } else if (!currentUpload.endSent) {
        currentUpload.endSent = true;
        currentUpload.phase = "pushing";
        card.send({ type: "upload-end", id: currentUpload.id });
      }
    }
  }

  function render(): void {
    const s = card.props;
    const wasAtBottom = termPreEl
      ? termPreEl.scrollHeight - termPreEl.scrollTop - termPreEl.clientHeight < 24
      : true;

    content.innerHTML = "";
    if (!s) {
      content.appendChild(el("div", "ws-empty", "Connecting to SSH workspace…"));
      return;
    }

    // Header
    const head = el("div", "ws-head");
    const idBox = el("div", "ws-id");
    idBox.appendChild(el("span", s.connected ? "ws-dot on" : "ws-dot"));
    idBox.appendChild(el("span", "ws-host", s.connected ? (s.endpoint ?? "SSH") : "SSH Workspace"));
    head.appendChild(idBox);

    const headRight = el("div", "ws-head-right");
    if (s.connected) {
      const seg = el("div", "ws-seg");
      const filesBtn = el("button", s.tab === "files" ? "ws-seg-btn active" : "ws-seg-btn", "Files");
      filesBtn.type = "button";
      filesBtn.onclick = () => card.send({ type: "tab", tab: "files" });
      const termBtn = el("button", s.tab === "terminal" ? "ws-seg-btn active" : "ws-seg-btn", "Terminal");
      termBtn.type = "button";
      termBtn.onclick = () => card.send({ type: "tab", tab: "terminal" });
      seg.append(filesBtn, termBtn);
      headRight.appendChild(seg);
    }

    const syncBtn = el("button", "ws-icon-btn");
    syncBtn.type = "button";
    syncBtn.title = "Sync with /remote and /remote cd";
    syncBtn.appendChild(iconSvg("refresh"));
    syncBtn.onclick = () => card.send({ type: "sync" });
    headRight.appendChild(syncBtn);
    head.appendChild(headRight);
    content.appendChild(head);

    if (localError) {
      const n = el("div", "ws-notice error");
      n.appendChild(el("span", undefined, localError));
      const x = el("button", "ws-icon-btn");
      x.type = "button";
      x.appendChild(iconSvg("close"));
      x.onclick = () => {
        localError = null;
        render();
      };
      n.appendChild(x);
      content.appendChild(n);
    } else if (s.notice) {
      const n = el("div", `ws-notice ${s.notice.level}`);
      n.appendChild(el("span", undefined, s.notice.text));
      content.appendChild(n);
    }

    if (!s.connected) {
      const empty = el("div", "ws-empty");
      empty.appendChild(
        el("div", undefined, s.refusal ?? "Not connected. Run /remote (pi-ssh-remote), then click Refresh."),
      );
      content.appendChild(empty);
      return;
    }

    if (s.tab === "files") {
      renderFiles(content, s);
    } else {
      renderTerminal(content, s, wasAtBottom);
    }
  }

  function renderFiles(container: HTMLElement, s: State): void {
    const remoteRoot = (s.remoteCwd ?? "/").replace(/\/+$/, "") || "/";
    const currentDir = (s.currentDir ?? remoteRoot).replace(/\/+$/, "") || "/";

    // Breadcrumb from `/` (full server navigation) + quick cwd/set-root controls
    const bar = el("div", "ws-bar");
    const crumbs = el("div", "ws-crumbs");
    const segments = currentDir === "/" ? [] : currentDir.split("/").filter(Boolean);

    const rootBtn = el("button", segments.length === 0 ? "ws-crumb last" : "ws-crumb", "/");
    rootBtn.type = "button";
    rootBtn.title = "Server root /";
    rootBtn.onclick = () => card.send({ type: "ls", dir: "/" });
    crumbs.appendChild(rootBtn);

    let acc = "";
    segments.forEach((seg, idx) => {
      if (idx > 0) crumbs.appendChild(el("span", "ws-sep", "/"));
      acc = `${acc}/${seg}`;
      const targetDir = acc;
      const btn = el("button", idx === segments.length - 1 ? "ws-crumb last" : "ws-crumb", seg);
      btn.type = "button";
      btn.onclick = () => card.send({ type: "ls", dir: targetDir });
      crumbs.appendChild(btn);
    });
    bar.appendChild(crumbs);

    const actions = el("div", "ws-actions");
    if (currentDir !== remoteRoot) {
      const setRootBtn = el("button", "ws-badge active", "Set root");
      setRootBtn.type = "button";
      setRootBtn.title = `Run /remote cd ${currentDir}`;
      setRootBtn.onclick = () => card.send({ type: "set-root", dir: currentDir });
      actions.appendChild(setRootBtn);

      const cwdBtn = el("button", "ws-badge", "cwd");
      cwdBtn.type = "button";
      cwdBtn.title = `Jump back to Pi workspace (${remoteRoot})`;
      cwdBtn.onclick = () => card.send({ type: "ls", dir: remoteRoot });
      actions.appendChild(cwdBtn);
    }

    const strat = el("select", "ws-select");
    strat.title = "If file already exists on remote";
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

    const mkdirBtn = el("button", "ws-icon-btn");
    mkdirBtn.type = "button";
    mkdirBtn.title = "New remote folder";
    mkdirBtn.appendChild(iconSvg("mkdir"));
    mkdirBtn.onclick = () => {
      showMkdir = !showMkdir;
      mkdirDraft = "";
      render();
    };

    const uploadBtn = el("button", "ws-btn primary");
    uploadBtn.type = "button";
    uploadBtn.append(iconSvg("upload"), "Upload");
    uploadBtn.onclick = () => fileInput.click();

    actions.append(strat, mkdirBtn, uploadBtn);
    bar.appendChild(actions);
    container.appendChild(bar);

    // Inline mkdir form (window.prompt is blocked in sandboxed iframes)
    if (showMkdir) {
      const form = el("form", "ws-inline-form");
      const input = el("input", "ws-input");
      input.type = "text";
      input.placeholder = "New folder name…";
      input.value = mkdirDraft;
      input.oninput = () => {
        mkdirDraft = input.value;
      };
      const okBtn = el("button", "ws-btn primary", "Create");
      okBtn.type = "submit";
      const cancelBtn = el("button", "ws-btn", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.onclick = () => {
        showMkdir = false;
        mkdirDraft = "";
        render();
      };
      form.onsubmit = (event) => {
        event.preventDefault();
        const name = input.value.trim();
        showMkdir = false;
        mkdirDraft = "";
        if (name) card.send({ type: "mkdir", name });
        render();
      };
      form.append(input, okBtn, cancelBtn);
      container.appendChild(form);
      setTimeout(() => input.focus(), 0);
    }

    // Two-hop upload progress bar
    if (currentUpload) {
      const box = el("div", "ws-upload-box");
      const top = el("div", "ws-upload-top");
      const isPushing = currentUpload.phase === "pushing";
      const totalBytes = currentUpload.bytes.length;
      const pct = totalBytes > 0 ? Math.min(100, Math.round((currentUpload.sentBytes / totalBytes) * 100)) : 100;

      const label = isPushing
        ? `Transferring to ${s.endpoint}: ${currentUpload.relativePath}`
        : `Uploading ${uploadDoneCount + 1}/${uploadTotalCount}: ${currentUpload.relativePath}`;
      top.appendChild(el("span", "ws-upload-title", label));

      const right = el("div", "ws-actions");
      const subText = isPushing
        ? "SSH…"
        : `${formatBytes(currentUpload.sentBytes)} / ${formatBytes(totalBytes)} (${pct}%)`;
      right.appendChild(el("span", "ws-upload-sub", subText));

      const cancelBtn = el("button", "ws-icon-btn");
      cancelBtn.type = "button";
      cancelBtn.title = "Cancel upload";
      cancelBtn.appendChild(iconSvg("close"));
      cancelBtn.onclick = () => {
        const id = currentUpload?.id;
        uploadQueue = [];
        currentUpload = null;
        if (id) card.send({ type: "upload-cancel", id });
        render();
      };
      right.appendChild(cancelBtn);
      top.appendChild(right);

      const track = el("div", "ws-track");
      const fill = el("div", isPushing ? "ws-fill indeterminate" : "ws-fill");
      if (!isPushing) fill.style.width = `${pct}%`;
      track.appendChild(fill);

      box.append(top, track);
      container.appendChild(box);
    }

    // File list
    const list = el("div", "ws-list");
    if (s.loading && s.entries.length === 0) {
      list.appendChild(el("div", "ws-empty", "Loading remote folder…"));
    } else {
      if (currentDir !== "/") {
        const parent = currentDir.slice(0, currentDir.lastIndexOf("/")) || "/";
        const upRow = el("div", "ws-row dir");
        const upMain = el("div", "ws-row-main");
        const ico = el("span", "ws-row-ico");
        ico.appendChild(iconSvg("up"));
        upMain.append(ico, el("span", "ws-name", ".."));
        upRow.appendChild(upMain);
        upRow.onclick = () => card.send({ type: "ls", dir: parent });
        list.appendChild(upRow);
      }

      if (s.entries.length === 0) {
        list.appendChild(el("div", "ws-empty", "Empty folder — drop files or folders here to upload."));
      }

      for (const entry of s.entries) {
        const fullPath = currentDir === "/" ? `/${entry.name}` : `${currentDir}/${entry.name}`;
        const row = el("div", entry.type === "d" ? "ws-row dir" : "ws-row");
        if (entry.type === "d") row.setAttribute("data-drop-dir", entry.name);
        row.oncontextmenu = (event) => {
          event.preventDefault();
          event.stopPropagation();
          contextMenu = {
            x: Math.min(event.clientX, Math.max(8, window.innerWidth - 210)),
            y: Math.min(event.clientY, Math.max(8, window.innerHeight - 160)),
            entry,
            fullPath,
          };
          render();
        };
        const main = el("div", "ws-row-main");
        const ico = el("span", "ws-row-ico");
        ico.appendChild(iconSvg(entry.type === "d" ? "folder" : entry.type === "l" ? "link" : "file"));
        main.append(ico, el("span", "ws-name", entry.name));
        row.appendChild(main);

        if (entry.type === "f") {
          row.appendChild(el("span", "ws-size", formatBytes(entry.size)));
        }

        const rowActions = el("div", "ws-row-actions");
        const tellBtn = el("button", "ws-icon-btn");
        tellBtn.type = "button";
        tellBtn.title = "Send remote path to agent";
        tellBtn.appendChild(iconSvg("agent"));
        tellBtn.onclick = (event) => {
          event.stopPropagation();
          card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: false });
        };
        rowActions.appendChild(tellBtn);

        if (entry.type === "f") {
          const pullBtn = el("button", "ws-icon-btn");
          pullBtn.type = "button";
          pullBtn.title = "Pull to local folder";
          pullBtn.appendChild(iconSvg("pull"));
          pullBtn.onclick = (event) => {
            event.stopPropagation();
            card.send({ type: "pull", path: fullPath, strategy });
          };
          rowActions.appendChild(pullBtn);
        }
        row.appendChild(rowActions);

        row.onclick = () => {
          if (entry.type === "d") card.send({ type: "ls", dir: fullPath });
          else if (entry.type === "f") card.send({ type: "preview", path: fullPath });
        };
        list.appendChild(row);
      }

      if (s.totalEntries > s.entries.length) {
        list.appendChild(el("div", "ws-empty", `Showing ${s.entries.length} of ${s.totalEntries} items.`));
      }
    }
    container.appendChild(list);

    // Preview drawer (line-numbered text, inline image, or pull for Pi Web Files preview)
    if (s.preview) {
      const pv = el("div", previewExpanded ? "ws-preview expanded" : "ws-preview");
      const pvHead = el("div", "ws-preview-head");
      pvHead.appendChild(el("span", undefined, `${s.preview.name}${s.preview.truncated ? " (first 24 KB)" : ""}`));
      const pvBtns = el("div", "ws-actions");

      const piPreviewBtn = el("button", "ws-btn ghost", "Pi Web Preview");
      piPreviewBtn.type = "button";
      piPreviewBtn.title = "Pull locally to open with Pi Web's native File Viewer (Markdown, syntax highlight, PDF, CSV, images)";
      piPreviewBtn.onclick = () => card.send({ type: "pull-preview", path: s.preview!.path });

      if (!s.preview.error && s.preview.kind !== "image" && s.preview.kind !== "binary") {
        const copyBtn = el("button", "ws-btn ghost", "Copy");
        copyBtn.type = "button";
        copyBtn.onclick = () => {
          void navigator.clipboard?.writeText(s.preview?.content ?? "");
        };
        pvBtns.appendChild(copyBtn);
      }

      const askBtn = el("button", "ws-btn ghost", "Ask agent");
      askBtn.type = "button";
      askBtn.onclick = () => card.send({ type: "tell-agent", paths: [s.preview!.path], triggerTurn: true });

      const expandBtn = el("button", "ws-btn ghost", previewExpanded ? "Restore" : "Expand");
      expandBtn.type = "button";
      expandBtn.onclick = () => {
        previewExpanded = !previewExpanded;
        render();
      };

      const closeBtn = el("button", "ws-icon-btn");
      closeBtn.type = "button";
      closeBtn.title = "Close preview";
      closeBtn.appendChild(iconSvg("close"));
      closeBtn.onclick = () => {
        previewExpanded = false;
        card.send({ type: "close-preview" });
      };
      pvBtns.append(piPreviewBtn, askBtn, expandBtn, closeBtn);
      pvHead.appendChild(pvBtns);
      pv.appendChild(pvHead);

      const pvBody = el("div", "ws-preview-body");
      if (s.preview.error) {
        pvBody.appendChild(el("div", "ws-preview-msg", s.preview.error));
      } else if (s.preview.kind === "image" && s.preview.dataUrl) {
        const img = document.createElement("img");
        img.className = "ws-preview-img";
        img.src = s.preview.dataUrl;
        img.alt = s.preview.name;
        pvBody.appendChild(img);
      } else if (s.preview.kind === "binary") {
        const box = el("div", "ws-preview-msg");
        box.appendChild(el("div", undefined, s.preview.content));
        const pullOpen = el("button", "ws-btn primary", "Pull for Pi Web Files preview");
        pullOpen.type = "button";
        pullOpen.onclick = () => card.send({ type: "pull-preview", path: s.preview!.path });
        box.appendChild(pullOpen);
        pvBody.appendChild(box);
      } else {
        const table = document.createElement("table");
        table.className = "ws-code-table";
        const tbody = document.createElement("tbody");
        const lines = s.preview.content.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const tr = document.createElement("tr");
          const ln = document.createElement("td");
          ln.className = "ws-code-ln";
          ln.textContent = String(i + 1);
          const txt = document.createElement("td");
          txt.className = "ws-code-txt";
          txt.textContent = lines[i];
          tr.append(ln, txt);
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        pvBody.appendChild(table);
      }
      pv.appendChild(pvBody);
      container.appendChild(pv);
    }

    // Right-click context menu
    if (contextMenu) {
      const { x, y, entry, fullPath } = contextMenu;
      const menu = el("div", "ws-ctx");
      menu.style.left = `${x}px`;
      menu.style.top = `${y}px`;
      menu.onclick = (event) => event.stopPropagation();

      const addItem = (label: string, onClick: () => void, accent = false) => {
        const btn = el("button", accent ? "ws-ctx-item accent" : "ws-ctx-item", label);
        btn.type = "button";
        btn.onclick = () => {
          contextMenu = null;
          onClick();
          render();
        };
        menu.appendChild(btn);
      };

      if (entry.type === "d") {
        addItem("Set as Pi root (/remote cd)", () => card.send({ type: "set-root", dir: fullPath }), true);
        addItem("Open in Terminal (cd)", () => card.send({ type: "term-cd", dir: fullPath }));
        menu.appendChild(el("div", "ws-ctx-sep"));
        addItem("Send path to agent", () => card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: false }));
      } else if (entry.type === "f") {
        addItem("Preview here", () => card.send({ type: "preview", path: fullPath }));
        addItem("Pull for Pi Web Files preview", () => card.send({ type: "pull-preview", path: fullPath }), true);
        menu.appendChild(el("div", "ws-ctx-sep"));
        addItem("Send path to agent", () => card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: false }));
        addItem("Ask agent about file", () => card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: true }));
      } else {
        addItem("Send path to agent", () => card.send({ type: "tell-agent", paths: [fullPath], triggerTurn: false }));
      }
      container.appendChild(menu);
    }

    // Minimal footer
    const foot = el("div", "ws-foot");
    foot.appendChild(el("span", undefined, "Drop files/folders · Right-click folder to set Pi root"));
    const chkLabel = el("label", "ws-chk");
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = autoTellAgent;
    chk.onchange = () => {
      autoTellAgent = chk.checked;
    };
    chkLabel.append(chk, "Notify agent");
    foot.appendChild(chkLabel);
    container.appendChild(foot);
  }

  function renderTerminal(container: HTMLElement, s: State, wasAtBottom: boolean): void {
    const bar = el("div", "ws-term-bar");
    bar.appendChild(el("span", "ws-term-path", `${s.terminal.status} · ${s.terminal.cwd ?? s.currentDir ?? s.remoteCwd}`));

    const actions = el("div", "ws-actions");
    const cdBtn = el("button", "ws-btn ghost", "cd workspace");
    cdBtn.type = "button";
    cdBtn.onclick = () => card.send({ type: "term-cd" });

    const ctrlC = el("button", "ws-btn ghost", "Ctrl+C");
    ctrlC.type = "button";
    ctrlC.onclick = () => card.send({ type: "term-input", data: "\x03" });

    const clearBtn = el("button", "ws-btn ghost", "Clear");
    clearBtn.type = "button";
    clearBtn.onclick = () => card.send({ type: "term-clear" });

    const reconnectBtn = el("button", "ws-btn ghost", s.terminal.status === "connected" ? "Restart" : "Connect");
    reconnectBtn.type = "button";
    reconnectBtn.onclick = () => card.send({ type: "term-start" });

    actions.append(cdBtn, ctrlC, clearBtn, reconnectBtn);
    bar.appendChild(actions);
    container.appendChild(bar);

    const pre = el("pre", "ws-term-out", s.terminal.output || "Connecting…");
    termPreEl = pre;
    container.appendChild(pre);

    const form = el("form", "ws-term-form");
    const input = el("input", "ws-term-input");
    input.type = "text";
    input.placeholder = `Command on ${s.endpoint}…`;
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
    const sendBtn = el("button", "ws-btn primary", "Run");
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
    container.appendChild(form);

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
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("dragenter", onDragEnter);
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("dragleave", onDragLeave);
      document.removeEventListener("drop", onDrop);
      uploadQueue = [];
      currentUpload = null;
      root.remove();
    },
  };
}
