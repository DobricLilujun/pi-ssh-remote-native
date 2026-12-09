/**
 * pi-ssh-remote-native — whole files between the machine pi runs on and the SSH
 * workspace `pi-ssh-remote` connected to.
 *
 * `pi-ssh-remote` routes pi's read/write/edit/bash tools to a remote host, which
 * covers text an agent edits. It does not cover the other half of working on a
 * remote machine: the dataset you have locally, the binary you just built, the
 * log the run left over there. This package adds that half, reading the same
 * record the extension writes (`pi-ssh-remote-state`) so a transfer always goes
 * to the endpoint and folder that session is actually working in, and nowhere
 * else. Only the system `ssh` is used, so `~/.ssh/config`, jump hosts and
 * agent-held keys keep working; no `ssh2`, no SFTP server.
 *
 * It is a separate package on purpose: it changes nothing in pi, in Pi Web, or
 * in `pi-ssh-remote` itself, and it is loaded next to it as a pi package.
 */

import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  formatSize,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { literalWord, splitShellWords } from "./shell-words.ts";
import { readNativeConfig } from "./state.ts";
import { collectPlan, transferTimeout } from "./plan.ts";
import {
  WorkspacePanelController,
  WorkspaceTuiComponent,
  type WorkspaceCardMessage,
  type WorkspaceTab,
} from "./workspace-panel.ts";
import {
  DEFAULT_MAX_FILE_BYTES,
  decideRemoteWorkspace,
  localFileForRemote,
  pullRemoteFile,
  pushLocalFile,
  readSessionSshWorkspace,
  remoteInspectCommand,
  remoteListCommand,
  parseRemoteInspection,
  joinRemote,
  runOverSsh,
  type RemoteWorkspaceDecision,
  type SshTarget,
  type SshUploadStrategy,
} from "./transfer.ts";

/** Where a folder push shares one `ssh` connection for all of its files. */
const CONTROL_SOCKET_DIR = "ssh-remote-native";
/** From how many files on, a shared connection is worth opening. */
const MULTIPLEX_FROM_FILES = 2;

interface TransferOutcome {
  path: string;
  outcome: "ok" | "exists" | "skipped" | "error";
  error?: string;
  size?: number;
}

function describeOutcome(outcome: TransferOutcome): string {
  if (outcome.outcome === "ok") return `→ ${outcome.path}${outcome.size !== undefined ? ` (${formatSize(outcome.size)})` : ""}`;
  if (outcome.outcome === "exists") return `kept, already there: ${outcome.path}`;
  if (outcome.outcome === "skipped") return `skipped: ${outcome.path}`;
  return `failed: ${outcome.path}: ${outcome.error ?? "unknown reason"}`;
}

/** One line per file, then the count: what a transfer did, in the transcript. */
function summarize(direction: "pushed to" | "pulled to", endpoint: string, outcomes: TransferOutcome[], skipped: string[]): string {
  const written = outcomes.filter((item) => item.outcome === "ok").length;
  const lines = outcomes.map(describeOutcome);
  if (skipped.length > 0) lines.push(`not sent: ${skipped.join(", ")}`);
  const failed = outcomes.filter((item) => item.outcome === "error").length;
  const head = `${written} ${written === 1 ? "file" : "files"} ${direction} ${endpoint}` + (failed > 0 ? `, ${failed} failed` : "");
  return [head, ...lines].join("\n");
}

/** A session's workspace, read now: it follows a connect or disconnect made since load. */
function readWorkspace(ctx: ExtensionContext): RemoteWorkspaceDecision {
  return decideRemoteWorkspace(ctx.sessionManager.getBranch() as never, ctx.cwd);
}

/** The socket path that lets one folder push share one connection. */
function controlPathFor(target: SshTarget): string | undefined {
  if (target.argv.length === 0) return undefined;
  const dir = path.join(getAgentDir(), "tmp", CONTROL_SOCKET_DIR);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return undefined;
  }
  // `%C` is OpenSSH's hash of host, port and user: one socket per endpoint.
  return path.join(dir, "%C");
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export default function (pi: ExtensionAPI) {
  let activePanel: { controller: WorkspacePanelController; setCtx: (ctx: ExtensionContext) => void } | null = null;

  async function openWorkspacePanel(initialTab: WorkspaceTab, ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("SSH Workspace panel needs an interactive session (pi CLI or Pi Web).", "warning");
      return;
    }
    if (activePanel) {
      activePanel.setCtx(ctx);
      activePanel.controller.selectTab(initialTab);
      activePanel.controller.syncFromSession(true);
      ctx.ui.notify(`SSH Workspace panel is already open (${initialTab}).`, "info");
      return;
    }
    let currentCtx = ctx;
    let controller: WorkspacePanelController | null = null;
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      const panel = new WorkspacePanelController(
        pi,
        () => currentCtx,
        () => tui.requestRender(),
        initialTab,
      );
      controller = panel;
      activePanel = {
        controller: panel,
        setCtx: (nextCtx) => {
          currentCtx = nextCtx;
        },
      };
      // Pi Web (ADR 0008): draw this command as a long-lived right-panel tab
      // with remote file drag-and-drop upload, preview, and SSH terminal.
      pi.events.emit("pi-web/v1/claim-ui", {
        entry: "./web/workspace.ts",
        placement: "panel",
        props: () => panel.state(),
        onMessage: (message: WorkspaceCardMessage) => panel.handleMessage(message),
      });
      return new WorkspaceTuiComponent(panel, theme, () => done());
    });
    if (controller) (controller as WorkspacePanelController).dispose();
    activePanel = null;
  }

  pi.registerTool({
    name: "remote_files",
    label: "Remote Files",
    description:
      "Move whole files between this machine and the SSH workspace pi-ssh-remote connected to for this session: push (here → there), pull (there → here), check what is already there, or list a remote folder. Only the endpoint that pi-ssh-remote recorded for this session can be used, and paths stay inside the workspace that record names. Conflicts follow the same rules as a local write: `error` refuses an existing path, `skip` leaves it, `overwrite` replaces a plain file and never a folder or a link.",
    promptSnippet: "Push or pull whole files between this machine and the session's SSH workspace",
    promptGuidelines: [
      "Use remote_files with action push to send local files or folders to the session's SSH workspace, and action pull to bring remote files to this machine; both take paths relative to the workspace the session works in.",
      "Never pass a host, a port or an ssh command to remote_files: it transfers only to the endpoint pi-ssh-remote recorded for this session.",
      "Before overwriting, call remote_files with action check to see what is already at the remote paths; the default strategy `error` refuses a path that exists.",
      "remote_files moves files; read, write and edit still work on the remote workspace directly when pi-ssh-remote routing is on, so use remote_files for binaries, big files, and files that exist on the other side.",
    ],
    parameters: Type.Object({
      action: StringEnum(["push", "pull", "check", "ls"] as const),
      paths: Type.Array(Type.String(), { description: "push: local files or folders; pull and check: paths in the remote workspace; ls: one remote folder" }),
      to: Type.Optional(Type.String({ description: "Destination folder, relative to the mapped workspace (or absolute for `ls`). Without it, a path keeps its place in the mapping." })),
      strategy: Type.Optional(StringEnum(["error", "overwrite", "skip"] as const, { description: "What to do with a path that is already there. Default `error`." })),
      maxFileBytes: Type.Optional(Type.Number({ description: `One file's size limit for this call; default ${Math.floor(DEFAULT_MAX_FILE_BYTES / (1024 * 1024))} MB.` })),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const decision = readWorkspace(ctx);
      if (decision.kind === "local") {
        return {
          content: [{ type: "text", text: "This session's workspace is this machine: pi-ssh-remote is not connected in it. Connect there with /remote first; nothing was transferred." }],
          details: { action: params.action, connected: false },
        };
      }
      if (decision.kind === "refusal") {
        return { content: [{ type: "text", text: `${decision.reason} Nothing was transferred.` }], details: { action: params.action, connected: false, refusal: decision.reason } };
      }

      const { target, sessionCwd } = decision.workspace;
      const native = readNativeConfig();
      const maxBytes = params.maxFileBytes ?? native.config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
      const strategy = (params.strategy ?? "error") as SshUploadStrategy;

      if (params.action === "ls") {
        const folder = params.paths[0] ?? target.cwd;
        const remote = params.paths[0] && params.paths[0].startsWith("/") ? params.paths[0] : joinRemote(target.cwd, params.paths[0] ?? "");
        if (remote === null) return { content: [{ type: "text", text: "That folder is outside the session's remote workspace." }], details: { connected: true } };
        const run = await runOverSsh(target, remoteListCommand(folder === "" ? target.cwd : remote), { controlPath: undefined });
        return run.outcome === "ok"
          ? { content: [{ type: "text", text: `${target.endpoint}:${remote}\n${run.stdout}`.trimEnd() }], details: { connected: true, endpoint: target.endpoint, folder: remote } }
          : { content: [{ type: "text", text: run.error ?? "The remote folder could not be listed." }], details: { connected: true, endpoint: target.endpoint } };
      }

      if (params.action === "check") {
        const remotePaths = params.paths.map((item) => (item.startsWith("/") ? item : joinRemote(target.cwd, item)));
        if (remotePaths.some((item) => item === null)) return { content: [{ type: "text", text: "A path leaves the session's remote workspace." }], details: { connected: true } };
        const command = remoteInspectCommand(target.cwd, params.paths);
        if (command === null) return { content: [{ type: "text", text: "A path is not usable." }], details: { connected: true } };
        const run = await runOverSsh(target, command, { controlPath: undefined });
        if (run.outcome !== "ok") return { content: [{ type: "text", text: run.error ?? "The remote paths could not be checked." }], details: { connected: true } };
        const found = parseRemoteInspection(run.stdout, params.paths);
        return {
          content: [{ type: "text", text: found.conflicts.length === 0 ? "Nothing is at those paths yet." : `Already there: ${found.conflicts.join(", ")}` }],
          details: { connected: true, conflicts: found.conflicts, notReplaceable: found.nonReplaceable },
        };
      }

      const outcomes: TransferOutcome[] = [];
      const skipped: string[] = [];
      const plan = collectPlan({
        paths: params.paths,
        sessionCwd,
        remoteCwd: target.cwd,
        // Only push and pull reach here; `check` and `ls` answered above.
        direction: params.action as "push" | "pull",
        to: params.to,
        exclude: native.config.exclude,
        maxBytes,
      });
      if (plan.error) return { content: [{ type: "text", text: plan.error }], details: { connected: true } };
      const multiplex = plan.items.length >= MULTIPLEX_FROM_FILES ? controlPathFor(target) : undefined;

      for (const item of plan.items) {
        if (isAborted(signal)) {
          skipped.push(`${item.label} (cancelled)`);
          continue;
        }
        const run = params.action === "push"
          ? await pushLocalFile(target, item.remotePath, item.localPath, strategy, { maxBytes, controlPath: multiplex, timeoutMs: transferTimeout(item.size) })
          : await pullRemoteFile(target, item.remotePath, item.localPath, strategy, { maxBytes });
        outcomes.push({ path: item.label, outcome: run.outcome, error: run.error, size: item.size });
        onUpdate?.({
          content: [{ type: "text", text: summarize(params.action === "push" ? "pushed to" : "pulled to", target.endpoint, outcomes, skipped) }],
          details: { connected: true, endpoint: target.endpoint, outcomes },
        });
      }

      const text = summarize(params.action === "push" ? "pushed to" : "pulled to", `${target.endpoint}:${target.cwd}`, outcomes, skipped);
      const failed = outcomes.some((item) => item.outcome === "error");
      return { content: [{ type: "text", text }], details: { connected: true, endpoint: target.endpoint, remoteCwd: target.cwd, outcomes, skipped, strategy } };
    },
  });

  // Commands: the same transfers without the model deciding anything, plus the
  // long-lived SSH Workspace panel (remote Files + drag-and-drop + Terminal).
  pi.registerCommand("ssh-workspace", {
    description: "Open the SSH Workspace panel (remote Files with drag-and-drop upload + remote Terminal in /remote cd dir)",
    handler: async (_args, ctx) => {
      await openWorkspacePanel("files", ctx);
    },
  });

  pi.registerCommand("ssh-terminal", {
    description: "Open an interactive SSH Terminal directly in the session's /remote cd project directory",
    handler: async (_args, ctx) => {
      await openWorkspacePanel("terminal", ctx);
    },
  });

  pi.registerCommand("ssh-push", {
    description: "Send local files or folders to the SSH workspace this session works in",
    handler: async (args, ctx) => {
      await runTransferCommand("push", args, ctx);
    },
  });

  pi.registerCommand("ssh-pull", {
    description: "Bring files from the SSH workspace this session works in to this machine",
    handler: async (args, ctx) => {
      await runTransferCommand("pull", args, ctx);
    },
  });

  pi.registerCommand("ssh-files", {
    description: "List the SSH workspace this session works in, and where it maps from",
    handler: async (args, ctx) => {
      const decision = readWorkspace(ctx);
      if (decision.kind !== "remote") {
        ctx.ui.notify(decision.kind === "local" ? "This session works on this machine; /remote (pi-ssh-remote) connects a remote one." : decision.reason, "warning");
        return;
      }
      const { target, sessionCwd } = decision.workspace;
      const folder = (args ?? "").trim();
      const remote = folder === "" ? target.cwd : folder.startsWith("/") ? folder : joinRemote(target.cwd, folder);
      if (remote === null) {
        ctx.ui.notify("That folder is outside the session's remote workspace.", "error");
        return;
      }
      const run = await runOverSsh(target, remoteListCommand(remote), { timeoutMs: 60_000 });
      if (run.outcome !== "ok") {
        ctx.ui.notify(run.error ?? "The remote folder could not be listed.", "error");
        return;
      }
      ctx.ui.notify(`${target.endpoint}\nremote ${remote}  ←  local ${sessionCwd}\n${run.stdout.trimEnd()}`, "info");
    },
  });

  /** One command line: `/ssh-push a.csv data/ --to inputs --overwrite`. */
  async function runTransferCommand(action: "push" | "pull", args: string, ctx: ExtensionContext): Promise<void> {
    const decision = readWorkspace(ctx);
    if (decision.kind === "local") {
      ctx.ui.notify("This session works on this machine, so there is nowhere remote to transfer to. /remote (pi-ssh-remote) connects one.", "warning");
      return;
    }
    if (decision.kind === "refusal") {
      ctx.ui.notify(decision.reason, "error");
      return;
    }
    const parsed = splitWords(args ?? "");
    if (!parsed.words) {
      ctx.ui.notify(`Could not read the paths: ${parsed.error}`, "error");
      return;
    }
    const words = parsed.words;
    if (words.length === 0) {
      ctx.ui.notify(`Usage: /ssh-${action} <path>… [--to <folder>] [--overwrite | --skip]`, "info");
      return;
    }
    let to: string | undefined;
    let strategy: SshUploadStrategy = "error";
    const paths: string[] = [];
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index];
      if (word === "--to") {
        to = words[index + 1];
        index += 1;
        if (to === undefined) {
          ctx.ui.notify("--to needs a folder.", "error");
          return;
        }
        continue;
      }
      if (word === "--overwrite") {
        strategy = "overwrite";
        continue;
      }
      if (word === "--skip") {
        strategy = "skip";
        continue;
      }
      paths.push(word);
    }

    const native = readNativeConfig();
    if (native.error) ctx.ui.notify(native.error, "warning");
    const maxBytes = native.config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const plan = collectPlan({
      paths,
      sessionCwd: decision.workspace.sessionCwd,
      remoteCwd: decision.workspace.target.cwd,
      direction: action,
      to,
      exclude: native.config.exclude,
      maxBytes,
    });
    if (plan.error) {
      ctx.ui.notify(plan.error, "error");
      return;
    }
    const totalBytes = plan.items.reduce((sum, item) => sum + (item.size ?? 0), 0);
    if (plan.items.length > 1) {
      const ok = await ctx.ui.confirm(
        `${action === "push" ? "Send" : "Bring"} ${plan.items.length} files?`,
        `${formatSize(totalBytes)} between this machine and ${decision.workspace.target.endpoint}${plan.skipped.length > 0 ? `\nnot included: ${plan.skipped.join(", ")}` : ""}`,
      );
      if (!ok) {
        ctx.ui.notify("Nothing was transferred.", "info");
        return;
      }
    }
    const outcomes: TransferOutcome[] = [];
    const skipped = [...plan.skipped];
    const multiplex = plan.items.length >= MULTIPLEX_FROM_FILES ? controlPathFor(decision.workspace.target) : undefined;
    for (const item of plan.items) {
      const run = action === "push"
        ? await pushLocalFile(decision.workspace.target, item.remotePath, item.localPath, strategy, { maxBytes, controlPath: multiplex, timeoutMs: transferTimeout(item.size) })
        : await pullRemoteFile(decision.workspace.target, item.remotePath, item.localPath, strategy, { maxBytes });
      outcomes.push({ path: item.label, outcome: run.outcome, error: run.error, size: item.size });
    }
    ctx.ui.notify(
      summarize(action === "push" ? "pushed to" : "pulled to", `${decision.workspace.target.endpoint}:${decision.workspace.target.cwd}`, outcomes, skipped),
      outcomes.some((item) => item.outcome === "error") ? "error" : "info",
    );
  }

  // Keep any open SSH Workspace panel synced with `/remote` and `/remote cd`,
  // and remind once on session start when working on a remote machine.
  pi.on("session_start", (_event, ctx) => {
    if (activePanel) {
      activePanel.setCtx(ctx);
      activePanel.controller.syncFromSession(true);
    }
    const workspace = readSessionSshWorkspace(ctx.sessionManager.getBranch() as never);
    if (!workspace) return;
    ctx.ui.notify(
      `This session works on ${workspace.endpoint}:${workspace.cwd} — /ssh-workspace (remote Files + drag-and-drop + Terminal), /ssh-terminal, /ssh-push, /ssh-pull.`,
      "info",
    );
  });

  pi.on("turn_end", (_event, ctx) => {
    if (!activePanel) return;
    activePanel.setCtx(ctx);
    activePanel.controller.syncFromSession(false);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!activePanel) return;
    activePanel.setCtx(ctx);
    activePanel.controller.syncFromSession(false);
  });

  pi.on("session_shutdown", () => {
    activePanel?.controller.dispose();
    activePanel = null;
  });
}

/**
 * The command line's words, quoted the way a shell quotes them but expanded as
 * nothing: a `$HOME` in a path is a mistake to report, not something to run.
 */
function splitWords(line: string): { words: string[]; error?: undefined } | { words?: undefined; error: string } {
  const result = splitShellWords(line);
  if (!result.ok) return { error: `a shell operator or an expansion (${result.error.code}) has no meaning in a path` };
  const words: string[] = [];
  for (const word of result.words) {
    const value = literalWord(word);
    if (value === undefined) return { error: "a path holds a variable, which is not expanded here" };
    words.push(value);
  }
  return { words };
}
