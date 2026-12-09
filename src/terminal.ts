// An interactive SSH shell in the remote session's project directory.
//
// Uses OpenSSH `ssh -tt` (forced remote PTY even when local stdin is a pipe)
// with `BatchMode=yes` and `ConnectTimeout=10`, so `~/.ssh/config`, ProxyJump
// and agent-held keys work without `ssh2` or node-pty.

import { spawn, type ChildProcess } from "node:child_process";
import { quoteShellWord } from "./shell-words.ts";
import { remoteShellCommand, transferSshOptions, type SshTarget } from "./transfer.ts";

/** Rolling output kept in `props()` so the web card stays well under 64 KiB. */
const MAX_BUFFER_CHARS = 16 * 1024;
/** Coalesce bursts of terminal output before triggering a panel redraw. */
const RENDER_THROTTLE_MS = 40;

export interface TerminalSnapshot {
  status: "idle" | "connecting" | "connected" | "closed" | "error";
  endpoint?: string;
  cwd?: string;
  output: string;
  error?: string;
}

/**
 * Strips ANSI escape sequences (CSI, OSC, charset selects) and normalizes
 * carriage returns so remote shell output reads cleanly in a plain `<pre>`.
 */
export function cleanTerminalText(chunk: string): string {
  // OSC sequences: ESC ] ... (BEL | ESC \)
  let text = chunk.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  // CSI sequences: ESC [ ... final byte
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // Single-char / charset escapes: ESC ( X, ESC ) X, ESC =, ESC >
  text = text.replace(/\x1b[()#][0-9A-Za-z]|\x1b[=>]/g, "");
  // Normalize CRLF -> LF, then drop stray CR before other text or keep overwrite simple.
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "");
  // Drop bell and NUL.
  text = text.replace(/[\x00\x07]/g, "");
  return text;
}

export class RemoteTerminalSession {
  private child: ChildProcess | null = null;
  private status: TerminalSnapshot["status"] = "idle";
  private endpoint: string | undefined;
  private cwd: string | undefined;
  private buffer = "";
  private error: string | undefined;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly spawnImpl: typeof spawn = spawn,
  ) {}

  snapshot(): TerminalSnapshot {
    return {
      status: this.status,
      endpoint: this.endpoint,
      cwd: this.cwd,
      output: this.buffer,
      error: this.error,
    };
  }

  isRunning(): boolean {
    return this.child !== null && (this.status === "connecting" || this.status === "connected");
  }

  start(target: SshTarget, cwd: string = target.cwd): void {
    this.stop(true);
    this.endpoint = target.endpoint;
    this.cwd = cwd;
    this.error = undefined;
    this.status = "connecting";
    this.append(`Connecting to ${target.endpoint} (${cwd})...\n`);
    this.scheduleChange(true);

    let child: ChildProcess;
    try {
      child = this.spawnImpl(
        target.argv[0] ?? "ssh",
        [
          ...target.argv.slice(1),
          "-tt",
          ...transferSshOptions(),
          remoteShellCommand(cwd),
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      this.status = "error";
      this.error = error instanceof Error ? error.message : String(error);
      this.append(`\n[error] ${this.error}\n`);
      this.scheduleChange(true);
      return;
    }

    this.child = child;
    const onData = (raw: Buffer) => {
      if (this.child !== child) return;
      if (this.status === "connecting") this.status = "connected";
      const cleaned = cleanTerminalText(raw.toString("utf8"));
      if (cleaned) {
        this.append(cleaned);
        this.scheduleChange(false);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.status = "error";
      this.error = error.message.includes("ENOENT")
        ? "The `ssh` command is not available on this machine"
        : error.message;
      this.append(`\n[error] ${this.error}\n`);
      this.scheduleChange(true);
    });
    child.on("close", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.status !== "error") {
        this.status = "closed";
        this.append(`\n[connection closed${code !== null ? ` (exit ${code})` : ""}]\n`);
      }
      this.scheduleChange(true);
    });
  }

  write(data: string): boolean {
    if (!this.child?.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /** Sends a `cd` command into the live shell so it follows `/remote cd`. */
  cd(remoteDir: string): boolean {
    this.cwd = remoteDir;
    return this.write(`cd ${quoteShellWord(remoteDir)}\n`);
  }

  clear(): void {
    this.buffer = "";
    this.scheduleChange(true);
  }

  stop(silent = false): void {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    if (!silent && this.status !== "idle") {
      this.status = "closed";
      this.onChange();
    }
  }

  private append(text: string): void {
    this.buffer += text;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      // Trim at a newline boundary when possible so the top line is whole.
      const cut = this.buffer.length - MAX_BUFFER_CHARS;
      const nextNewline = this.buffer.indexOf("\n", cut);
      this.buffer = nextNewline !== -1 && nextNewline - cut < 256
        ? this.buffer.slice(nextNewline + 1)
        : this.buffer.slice(cut);
    }
  }

  private scheduleChange(immediate: boolean): void {
    if (immediate) {
      if (this.throttleTimer) {
        clearTimeout(this.throttleTimer);
        this.throttleTimer = null;
      }
      this.onChange();
      return;
    }
    if (this.throttleTimer) return;
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      this.onChange();
    }, RENDER_THROTTLE_MS);
  }
}
