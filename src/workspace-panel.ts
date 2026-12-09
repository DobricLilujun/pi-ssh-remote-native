// The long-lived Remote Workspace panel (Pi Web ADR 0008 `placement: "panel"`,
// with a TUI fallback for the pi CLI).
//
// Gives a session connected via `pi-ssh-remote` a remote Files browser (with
// browser drag-and-drop upload directly to the remote host, preview, mkdir,
// pull-to-local, and Tell Agent) and a remote SSH Terminal rooted in the
// session's current `/remote cd` project directory — with zero changes to Pi Web.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { quoteShellWord } from "./shell-words.ts";
import { readNativeConfig } from "./state.ts";
import { RemoteTerminalSession, type TerminalSnapshot } from "./terminal.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  decideRemoteWorkspace,
  joinRemote,
  localFileForRemote,
  parseStructuredList,
  pullRemoteFile,
  pushLocalFile,
  remoteBase64PreviewCommand,
  remoteMkdirCommand,
  remotePathInside,
  remotePreviewCommand,
  remoteStructuredListCommand,
  runOverSsh,
  type RemoteDirEntry,
  type RemoteWorkspaceTarget,
  type SshUploadStrategy,
} from "./transfer.ts";

/** Maximum preview payload kept in `props()` so the JSON stays well under 64 KiB. */
const PREVIEW_MAX_BYTES = 24 * 1024;
/** Maximum directory entries sent to the web card at once. */
const LIST_MAX_ENTRIES = 250;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export type WorkspaceTab = "files" | "terminal";

export interface UploadAck {
  id: string;
  nextIndex?: number;
  phase?: "receiving" | "pushing" | "done";
  done?: boolean;
  outcome?: "ok" | "exists" | "skipped" | "error";
  remotePath?: string;
  error?: string;
}

export interface FilePreviewState {
  path: string;
  name: string;
  kind: "text" | "image" | "binary";
  content: string;
  dataUrl?: string;
  truncated: boolean;
  error?: string;
}

export interface RecentUpload {
  path: string;
  remotePath: string;
  outcome: "ok" | "exists" | "skipped" | "error";
  error?: string;
}

export interface WorkspacePanelState {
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
}

export type WorkspaceCardMessage =
  | { type: "tab"; tab: WorkspaceTab }
  | { type: "ls"; dir?: string }
  | { type: "set-root"; dir: string }
  | { type: "sync" }
  | { type: "preview"; path: string }
  | { type: "close-preview" }
  | { type: "mkdir"; name: string }
  | { type: "pull"; path: string; strategy?: SshUploadStrategy }
  | { type: "pull-preview"; path: string }
  | { type: "tell-agent"; paths: string[]; triggerTurn?: boolean }
  | { type: "upload-start"; id: string; relativePath: string; size: number; strategy: SshUploadStrategy }
  | { type: "upload-chunk"; id: string; index: number; data: string }
  | { type: "upload-end"; id: string }
  | { type: "upload-cancel"; id: string }
  | { type: "term-start" }
  | { type: "term-input"; data: string }
  | { type: "term-cd"; dir?: string }
  | { type: "term-clear" }
  | { type: "term-stop" };

interface ActiveUpload {
  id: string;
  relativePath: string;
  baseDir: string;
  remotePath: string;
  strategy: SshUploadStrategy;
  expectedIndex: number;
  receivedBytes: number;
  maxBytes: number;
  tempFile: string;
  fd: number;
}

export class WorkspacePanelController {
  private tab: WorkspaceTab;
  private workspace: RemoteWorkspaceTarget | null = null;
  private refusal: string | undefined;
  private currentDir: string | undefined;
  private entries: RemoteDirEntry[] = [];
  private totalEntries = 0;
  private loading = false;
  private notice: WorkspacePanelState["notice"];
  private preview: FilePreviewState | undefined;
  private uploadAck: UploadAck | undefined;
  private recentUploads: RecentUpload[] = [];
  private activeUpload: ActiveUpload | null = null;
  private readonly terminal: RemoteTerminalSession;
  private disposed = false;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly getCtx: () => ExtensionContext,
    private readonly redraw: () => void,
    initialTab: WorkspaceTab = "files",
    private readonly pushImpl: typeof pushLocalFile = pushLocalFile,
  ) {
    this.tab = initialTab;
    this.terminal = new RemoteTerminalSession(() => {
      if (!this.disposed) this.redraw();
    });
    this.syncFromSession(true);
  }

  state(): WorkspacePanelState {
    // Keep `props()` well under Pi Web's 64 KiB JSON limit by sending only the
    // active tab's heavy payload (entries/preview vs. terminal buffer).
    const termSnap = this.terminal.snapshot();
    return {
      tab: this.tab,
      connected: this.workspace !== null,
      endpoint: this.workspace?.target.endpoint,
      remoteCwd: this.workspace?.target.cwd,
      sessionCwd: this.workspace?.sessionCwd,
      refusal: this.refusal,
      currentDir: this.currentDir,
      entries: this.tab === "files" ? this.entries : [],
      totalEntries: this.totalEntries,
      loading: this.loading,
      notice: this.notice,
      preview: this.tab === "files" ? this.preview : undefined,
      uploadAck: this.uploadAck,
      recentUploads: this.recentUploads.slice(0, 6),
      terminal: this.tab === "terminal" ? termSnap : { ...termSnap, output: "" },
    };
  }

  /**
   * Re-reads `pi-ssh-remote-state` from the session branch. Whenever `/remote`
   * connects, `/remote cd` changes folders, or `/remote disconnect` runs, this
   * updates the panel automatically.
   */
  syncFromSession(forceRefresh = false): void {
    if (this.disposed) return;
    const ctx = this.getCtx();
    const decision = decideRemoteWorkspace(ctx.sessionManager.getBranch() as never, ctx.cwd);
    const prevEndpoint = this.workspace?.target.endpoint;
    const prevRemoteCwd = this.workspace?.target.cwd;

    if (decision.kind === "remote") {
      this.workspace = decision.workspace;
      this.refusal = undefined;
      const endpointChanged = prevEndpoint !== decision.workspace.target.endpoint;
      const cwdChanged = prevRemoteCwd !== decision.workspace.target.cwd;
      if (endpointChanged || cwdChanged || !this.currentDir) {
        this.currentDir = decision.workspace.target.cwd;
        this.preview = undefined;
      }
      if (endpointChanged && this.terminal.isRunning()) {
        this.terminal.start(decision.workspace.target, decision.workspace.target.cwd);
      } else if (cwdChanged && this.terminal.isRunning()) {
        this.terminal.cd(decision.workspace.target.cwd);
      }
      if (forceRefresh || endpointChanged || cwdChanged) {
        void this.refreshList(this.currentDir);
      }
      if (this.tab === "terminal" && !this.terminal.isRunning() && (forceRefresh || endpointChanged)) {
        this.terminal.start(decision.workspace.target, this.currentDir ?? decision.workspace.target.cwd);
      }
      this.redraw();
      return;
    }

    this.workspace = null;
    this.refusal = decision.kind === "refusal" ? decision.reason : undefined;
    this.currentDir = undefined;
    this.entries = [];
    this.totalEntries = 0;
    this.preview = undefined;
    this.loading = false;
    this.terminal.stop(true);
    this.redraw();
  }

  selectTab(tab: WorkspaceTab): void {
    this.tab = tab;
    if (tab === "terminal" && this.workspace && !this.terminal.isRunning()) {
      this.terminal.start(this.workspace.target, this.currentDir ?? this.workspace.target.cwd);
    }
    this.redraw();
  }

  handleMessage(message: WorkspaceCardMessage): void {
    if (this.disposed || !message || typeof message !== "object") return;
    switch (message.type) {
      case "tab":
        this.selectTab(message.tab === "terminal" ? "terminal" : "files");
        return;
      case "sync":
        this.syncFromSession(true);
        return;
      case "ls":
        void this.refreshList(message.dir);
        return;
      case "set-root":
        void this.setWorkspaceRoot(message.dir);
        return;
      case "preview":
        void this.openPreview(message.path);
        return;
      case "close-preview":
        this.preview = undefined;
        this.redraw();
        return;
      case "mkdir":
        void this.createFolder(message.name);
        return;
      case "pull":
        void this.pullFile(message.path, message.strategy ?? "error", false);
        return;
      case "pull-preview":
        void this.pullFile(message.path, "overwrite", true);
        return;
      case "tell-agent":
        this.tellAgent(message.paths, message.triggerTurn === true);
        return;
      case "upload-start":
        this.startUpload(message);
        return;
      case "upload-chunk":
        this.receiveUploadChunk(message);
        return;
      case "upload-end":
        void this.finishUpload(message.id);
        return;
      case "upload-cancel":
        this.abortUpload(message.id);
        return;
      case "term-start":
        if (this.workspace) {
          this.terminal.start(this.workspace.target, this.currentDir ?? this.workspace.target.cwd);
        }
        return;
      case "term-input":
        if (typeof message.data === "string") {
          if (!this.terminal.isRunning() && this.workspace) {
            this.terminal.start(this.workspace.target, this.currentDir ?? this.workspace.target.cwd);
          }
          this.terminal.write(message.data);
        }
        return;
      case "term-cd":
        if (this.workspace) {
          const dir = message.dir && message.dir.startsWith("/")
            ? path.posix.normalize(message.dir)
            : (this.currentDir ?? this.workspace.target.cwd);
          this.tab = "terminal";
          if (!this.terminal.isRunning()) this.terminal.start(this.workspace.target, dir);
          else this.terminal.cd(dir);
          this.redraw();
        }
        return;
      case "term-clear":
        this.terminal.clear();
        return;
      case "term-stop":
        this.terminal.stop(false);
        return;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cleanupActiveUpload();
    this.terminal.stop(true);
  }

  async refreshList(requestedDir?: string): Promise<void> {
    if (!this.workspace) {
      this.syncFromSession(false);
      return;
    }
    const base = this.workspace.target.cwd;
    const raw = requestedDir
      ? (requestedDir.startsWith("/") ? requestedDir : joinRemote(this.currentDir ?? base, requestedDir))
      : (this.currentDir ?? base);
    const dir = raw ? path.posix.normalize(raw) : null;
    if (!dir || !dir.startsWith("/")) {
      this.notice = { level: "warning", text: "Invalid remote directory path." };
      this.redraw();
      return;
    }
    this.currentDir = dir;
    this.loading = true;
    this.redraw();

    const run = await runOverSsh(this.workspace.target, remoteStructuredListCommand(dir, LIST_MAX_ENTRIES), {
      timeoutMs: 30_000,
      maxStdoutBytes: 48 * 1024,
    });
    if (this.disposed) return;
    this.loading = false;
    if (run.outcome !== "ok") {
      this.notice = { level: "error", text: run.error ?? "Could not list the remote folder." };
      this.redraw();
      return;
    }
    const parsed = parseStructuredList(run.stdout, LIST_MAX_ENTRIES);
    this.entries = parsed.entries;
    this.totalEntries = parsed.total;
    this.redraw();
  }

  /**
   * Sets Pi's active remote working directory via `pi-ssh-remote`'s own
   * `/remote cd` command so routed tools (`read`, `write`, `edit`, `bash`)
   * immediately adopt this folder as their root.
   */
  private async setWorkspaceRoot(requestedDir: string): Promise<void> {
    if (!this.workspace) return;
    const dir = requestedDir?.startsWith("/") ? path.posix.normalize(requestedDir) : null;
    if (!dir || !dir.startsWith("/")) {
      this.notice = { level: "error", text: "Invalid remote directory." };
      this.redraw();
      return;
    }
    try {
      await this.pi.sendUserMessage(`/remote cd ${quoteShellWord(dir)}`, { expandPromptTemplates: true });
    } catch (error) {
      this.notice = {
        level: "error",
        text: `Could not run /remote cd: ${error instanceof Error ? error.message : String(error)}`,
      };
      this.redraw();
      return;
    }
    if (this.disposed) return;
    this.notice = { level: "success", text: `Remote workspace root set to ${dir}` };
    this.syncFromSession(true);
    // Re-sync shortly after in case `/remote cd` finished asynchronously.
    setTimeout(() => {
      if (!this.disposed) this.syncFromSession(true);
    }, 350);
  }

  private async openPreview(remotePath: string): Promise<void> {
    if (!this.workspace) return;
    const normalized = remotePath.startsWith("/") ? path.posix.normalize(remotePath) : null;
    if (!normalized) return;
    const name = path.posix.basename(normalized);
    const ext = path.posix.extname(name).toLowerCase();
    const mime = IMAGE_MIME[ext];

    if (mime) {
      const cmd = remoteBase64PreviewCommand(normalized, PREVIEW_MAX_BYTES);
      if (!cmd) return;
      const run = await runOverSsh(this.workspace.target, cmd, {
        timeoutMs: 20_000,
        maxStdoutBytes: 40 * 1024,
      });
      if (this.disposed) return;
      if (run.outcome !== "ok") {
        this.preview = { path: normalized, name, kind: "binary", content: "", truncated: false, error: run.error ?? "Could not read image." };
        this.redraw();
        return;
      }
      const out = run.stdout.trim();
      if (out.startsWith("TOO_LARGE:")) {
        const sz = Number(out.slice("TOO_LARGE:".length)) || 0;
        this.preview = {
          path: normalized,
          name,
          kind: "binary",
          content: `Image (${Math.round(sz / 1024)} KB) is larger than the inline preview limit. Click "Open in Pi Web Files" to pull and view it in Pi Web's native viewer.`,
          truncated: true,
        };
        this.redraw();
        return;
      }
      this.preview = {
        path: normalized,
        name,
        kind: "image",
        content: "",
        dataUrl: `data:${mime};base64,${out}`,
        truncated: false,
      };
      this.redraw();
      return;
    }

    const command = remotePreviewCommand(normalized, PREVIEW_MAX_BYTES + 1);
    if (!command) return;
    const run = await runOverSsh(this.workspace.target, command, {
      timeoutMs: 20_000,
      maxStdoutBytes: PREVIEW_MAX_BYTES + 1,
    });
    if (this.disposed) return;
    if (run.outcome !== "ok") {
      this.preview = {
        path: normalized,
        name,
        kind: "text",
        content: "",
        truncated: false,
        error: run.error ?? "Could not read file.",
      };
      this.redraw();
      return;
    }
    if (run.stdout.includes("\u0000")) {
      this.preview = {
        path: normalized,
        name,
        kind: "binary",
        content: `Binary file (${name}). Click "Open in Pi Web Files" to pull it locally and view it in Pi Web's File Viewer.`,
        truncated: false,
      };
      this.redraw();
      return;
    }
    const truncated = Buffer.byteLength(run.stdout, "utf8") > PREVIEW_MAX_BYTES;
    this.preview = {
      path: normalized,
      name,
      kind: "text",
      content: truncated ? run.stdout.slice(0, PREVIEW_MAX_BYTES) : run.stdout,
      truncated,
    };
    this.redraw();
  }

  private async createFolder(name: string): Promise<void> {
    if (!this.workspace || !this.currentDir) return;
    const clean = (name ?? "").trim();
    const command = remoteMkdirCommand(this.currentDir, clean);
    if (!command) {
      this.notice = { level: "error", text: "Invalid folder name." };
      this.redraw();
      return;
    }
    const run = await runOverSsh(this.workspace.target, command, { timeoutMs: 20_000 });
    if (this.disposed) return;
    if (run.outcome !== "ok") {
      this.notice = { level: "error", text: run.error ?? "Could not create folder." };
      this.redraw();
      return;
    }
    this.notice = { level: "success", text: `Created ${clean}` };
    await this.refreshList(this.currentDir);
  }

  private async pullFile(remotePath: string, strategy: SshUploadStrategy, forPreview: boolean): Promise<void> {
    if (!this.workspace) return;
    const mapped = localFileForRemote(remotePath, this.workspace.target.cwd, this.workspace.sessionCwd);
    const localPath = mapped ?? (
      forPreview
        ? path.join(this.workspace.sessionCwd, ".ssh-preview", path.posix.basename(remotePath))
        : path.join(this.workspace.sessionCwd, path.posix.basename(remotePath))
    );
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const native = readNativeConfig();
    const maxBytes = native.config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const run = await pullRemoteFile(this.workspace.target, remotePath, localPath, strategy, { maxBytes });
    if (this.disposed) return;
    const relLocal = path.relative(this.workspace.sessionCwd, localPath);
    if (run.outcome === "ok") {
      this.notice = {
        level: "success",
        text: forPreview
          ? `Pulled to ${relLocal} — click it in Pi Web Files for full native preview`
          : `Pulled to ${relLocal}`,
      };
    } else if (run.outcome === "exists") {
      this.notice = { level: "warning", text: `Already exists locally: ${relLocal}` };
    } else {
      this.notice = { level: "error", text: run.error ?? "Pull failed." };
    }
    this.redraw();
  }

  private tellAgent(paths: string[], triggerTurn: boolean): void {
    if (!this.workspace || !Array.isArray(paths) || paths.length === 0) return;
    const safe = paths.filter((p) => typeof p === "string" && p.startsWith("/") && !p.split("/").includes(".."));
    if (safe.length === 0) return;
    const list = safe.map((p) => `- \`${p}\``).join("\n");
    this.pi.sendMessage(
      {
        customType: "ssh-remote-files",
        content: `Files on remote SSH server (${this.workspace.target.endpoint}):\n${list}`,
        display: true,
      },
      { triggerTurn },
    );
    this.notice = {
      level: "info",
      text: triggerTurn ? `Sent ${safe.length} path(s) to the agent.` : `Added ${safe.length} path(s) to conversation context.`,
    };
    this.redraw();
  }

  private startUpload(message: Extract<WorkspaceCardMessage, { type: "upload-start" }>): void {
    this.cleanupActiveUpload();
    if (!this.workspace || !this.currentDir) {
      this.uploadAck = { id: message.id, done: true, outcome: "error", error: "No remote SSH workspace is connected." };
      this.redraw();
      return;
    }
    const native = readNativeConfig();
    const maxBytes = native.config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (typeof message.size !== "number" || message.size < 0 || message.size > maxBytes) {
      this.uploadAck = {
        id: message.id,
        done: true,
        outcome: "error",
        error: `File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`,
      };
      this.redraw();
      return;
    }
    const remotePath = joinRemote(this.currentDir, message.relativePath);
    if (!remotePath || remotePathInside(remotePath, this.currentDir) === null) {
      this.uploadAck = { id: message.id, done: true, outcome: "error", error: "Invalid relative upload path." };
      this.redraw();
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-web-upload-"));
    const tempFile = path.join(tempDir, "payload");
    const fd = fs.openSync(tempFile, "wx", 0o600);
    this.activeUpload = {
      id: message.id,
      relativePath: message.relativePath,
      baseDir: this.currentDir,
      remotePath,
      strategy: message.strategy === "overwrite" || message.strategy === "skip" ? message.strategy : "error",
      expectedIndex: 0,
      receivedBytes: 0,
      maxBytes,
      tempFile,
      fd,
    };
    this.uploadAck = { id: message.id, nextIndex: 0, phase: "receiving" };
    this.redraw();
  }

  private receiveUploadChunk(message: Extract<WorkspaceCardMessage, { type: "upload-chunk" }>): void {
    const active = this.activeUpload;
    if (!active || active.id !== message.id) return;
    if (message.index !== active.expectedIndex) {
      this.cleanupActiveUpload();
      this.uploadAck = { id: message.id, done: true, outcome: "error", error: "Upload chunk out of order." };
      this.redraw();
      return;
    }
    const bytes = Buffer.from(message.data, "base64");
    active.receivedBytes += bytes.length;
    if (active.receivedBytes > active.maxBytes) {
      this.cleanupActiveUpload();
      this.uploadAck = {
        id: message.id,
        done: true,
        outcome: "error",
        error: `File exceeds the ${Math.floor(active.maxBytes / (1024 * 1024))} MB limit.`,
      };
      this.redraw();
      return;
    }
    fs.writeSync(active.fd, bytes);
    active.expectedIndex += 1;
    this.uploadAck = { id: message.id, nextIndex: active.expectedIndex, phase: "receiving" };
    this.redraw();
  }

  private async finishUpload(id: string): Promise<void> {
    const active = this.activeUpload;
    if (!active || active.id !== id || !this.workspace) return;
    this.activeUpload = null;
    try {
      fs.closeSync(active.fd);
    } catch {
      // ignore
    }
    this.uploadAck = { id, phase: "pushing" };
    this.redraw();
    let result: { outcome: "ok" | "exists" | "skipped" | "error"; error?: string };
    try {
      result = await this.pushImpl(
        { ...this.workspace.target, cwd: active.baseDir },
        active.remotePath,
        active.tempFile,
        active.strategy,
        { maxBytes: active.maxBytes },
      );
    } finally {
      try {
        fs.rmSync(path.dirname(active.tempFile), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    if (this.disposed) return;

    this.recentUploads = [
      { path: active.relativePath, remotePath: active.remotePath, outcome: result.outcome, error: result.error },
      ...this.recentUploads,
    ].slice(0, 6);

    this.uploadAck = {
      id,
      phase: "done",
      done: true,
      outcome: result.outcome,
      remotePath: active.remotePath,
      error: result.error,
    };
    if (result.outcome === "ok") {
      this.notice = { level: "success", text: `Uploaded ${active.relativePath} → ${active.remotePath}` };
      await this.refreshList(this.currentDir);
    } else if (result.outcome === "exists") {
      this.notice = { level: "warning", text: `Already exists: ${active.relativePath} (switch strategy to overwrite or skip)` };
      this.redraw();
    } else if (result.outcome === "skipped") {
      this.notice = { level: "info", text: `Skipped existing file: ${active.relativePath}` };
      this.redraw();
    } else {
      this.notice = { level: "error", text: result.error ?? `Upload failed: ${active.relativePath}` };
      this.redraw();
    }
  }

  private abortUpload(id: string): void {
    if (this.activeUpload?.id !== id) return;
    this.cleanupActiveUpload();
    this.uploadAck = { id, done: true, outcome: "error", error: "Upload cancelled." };
    this.redraw();
  }

  private cleanupActiveUpload(): void {
    const active = this.activeUpload;
    if (!active) return;
    this.activeUpload = null;
    try {
      fs.closeSync(active.fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(path.dirname(active.tempFile), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * TUI fallback for the pi CLI (and the first line names Pi Web's right-panel
 * tab: `SSH Workspace`).
 */
export class WorkspaceTuiComponent implements Component {
  constructor(
    private readonly controller: WorkspacePanelController,
    private readonly theme: Theme,
    private readonly onClose: () => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "q") {
      this.onClose();
      return;
    }
    if (data === "r") {
      this.controller.syncFromSession(true);
      return;
    }
    if (data === "t") {
      const next = this.controller.state().tab === "files" ? "terminal" : "files";
      this.controller.selectTab(next);
    }
  }

  render(): string[] {
    const s = this.controller.state();
    const { theme } = this;
    const lines: string[] = [
      // First line with words names Pi Web's right-panel tab.
      theme.bold("SSH Workspace"),
    ];
    if (!s.connected) {
      lines.push(theme.fg("warning", s.refusal ?? "Not connected. Run /remote (pi-ssh-remote) first."));
      lines.push(theme.fg("dim", "r refresh · esc close"));
      return lines;
    }
    lines.push(theme.fg("accent", `${s.endpoint}:${s.currentDir ?? s.remoteCwd}`));
    lines.push("");
    if (s.tab === "terminal") {
      lines.push(theme.fg("muted", `Terminal (${s.terminal.status})`));
      const tail = s.terminal.output.split("\n").slice(-16);
      lines.push(...tail);
    } else if (s.loading) {
      lines.push(theme.fg("muted", "Loading remote files..."));
    } else {
      for (const entry of s.entries.slice(0, 20)) {
        const icon = entry.type === "d" ? "▸ " : entry.type === "l" ? "↪ " : "  ";
        lines.push(`${icon}${entry.name}`);
      }
      if (s.totalEntries > 20) lines.push(theme.fg("dim", `… +${s.totalEntries - 20} more`));
    }
    lines.push("");
    lines.push(theme.fg("dim", "r refresh · t switch files/terminal · esc close"));
    return lines;
  }

  invalidate(): void {}
}
