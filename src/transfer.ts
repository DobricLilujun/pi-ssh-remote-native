// Moving files between the machine pi runs on and the SSH workspace
// `pi-ssh-remote` connected to. That extension routes pi's file and shell tools
// to a remote host and records, in the session's own log, where it did that;
// this package reads the same record and moves whole files the routed tools
// cannot: binaries, datasets, a build artefact, anything dragged into a browser.
//
// Nothing here takes a host from a caller: the endpoint must be one
// `pi-ssh-remote` itself saved in `ssh-remote-config.json`, and a remote path is
// always that recorded workspace plus a validated relative path.
//
// The remote commands hold to the same rules a local write holds to. They walk
// the path one folder at a time (a link inside the workspace is refused, never
// followed) and make a new file with `set -C` (`noclobber`, i.e. `O_EXCL`): a
// path that is already there is decided by the open, not by a check that
// something else may undo a moment later. On this side the same: a local link is
// never followed, and `O_EXCL` decides an existing path.
//
// Only the system `ssh` is used — no `ssh2`, no SFTP server needed. `~/.ssh/config`
// applies, so jump hosts, proxies and agent-held keys work as they already do.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform, type Readable } from "node:stream";
import { getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { quoteShellWord, splitShellWords, type ShellWord } from "./shell-words.ts";

/** The entry type `pi-ssh-remote` appends (`index.ts`, `SESSION_STATE_ENTRY_TYPE`). */
export const SSH_REMOTE_ENTRY_TYPE = "pi-ssh-remote-state";
/** Its current shape is version 1; anything else is not read. */
const SSH_REMOTE_ENTRY_VERSION = 1;
/** The config file the extension keeps, in pi's agent dir. */
export const SSH_REMOTE_CONFIG_FILE = "ssh-remote-config.json";
/** Refuse a config this big rather than parse it. */
const MAX_SSH_REMOTE_CONFIG_BYTES = 256 * 1000;
/** One ssh error line is enough to say what went wrong. */
const MAX_SSH_ERROR_BYTES = 4000;
/** An upload's ssh connection: long enough for a 100MB file on a real link. */
export const SSH_PUSH_TIMEOUT_MS = 5 * 60 * 1000;
/** What an endpoint is called when the record has no name the extension wrote. */
export const UNKNOWN_ENDPOINT_LABEL = "remote host";

// The statuses the generated remote commands leave, so the response can name a
// refused file the way the local upload names it instead of quoting a shell.
/** `error`: the path is already there. */
export const SSH_CONFLICT_EXIT = 17;
/** A link inside the workspace, or at the path itself: never followed. */
export const SSH_SYMLINK_EXIT = 18;
/** A part of the path is there but is not a folder. */
export const SSH_NOT_FOLDER_EXIT = 19;
/** `skip`: the path is already there, and is left alone. */
export const SSH_SKIP_EXIT = 20;
/** The folder could not be made. */
export const SSH_MKDIR_EXIT = 21;
/** A pull of a path that is not there on the far machine. */
export const SSH_MISSING_EXIT = 22;

/** Where one session's workspace is, as its own record says. */
export interface SshWorkspace {
  /** `user@host[:port]`, the extension's endpoint key for this command. */
  endpoint: string;
  /** The ssh command line the extension recorded. */
  command: string;
  /** The workspace on that machine, an absolute remote path. */
  cwd: string;
}

/** A workspace that can be written to: words to run `ssh` with, and where. */
export interface SshTarget extends SshWorkspace {
  /** `ssh` and its recorded options, ready for `spawn` with no shell. */
  argv: string[];
}

interface SshRemoteConfigEntry {
  sshCommand?: string;
  note?: string;
}

export type SshRemoteConfig = Record<string, SshRemoteConfigEntry>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One entry's data as the extension writes it; undefined for anything else. */
function parseWorkspaceData(data: unknown): { command: string; cwd: string } | undefined {
  if (!isPlainObject(data) || data.version !== SSH_REMOTE_ENTRY_VERSION || data.connected !== true) return undefined;
  const { command, cwd, routeRemoteTools } = data;
  if (typeof command !== "string" || !command.trim()) return undefined;
  if (typeof cwd !== "string" || !cwd.trim()) return undefined;
  // Tunnel mode forwards ports and leaves pi's tools local: an upload belongs
  // on this machine there, so only a routed workspace counts.
  if (routeRemoteTools === false) return undefined;
  return { command, cwd };
}

/**
 * The session's newest workspace record, or null when it works on this machine
 * (no record, a record that says disconnected, or one that is not understood).
 * `config` is the extension's endpoint list, which gives the endpoint its label;
 * a caller that already read it passes it in.
 */
export function readSessionSshWorkspace(
  entries: readonly SessionEntry[],
  config: SshRemoteConfig = readSshRemoteConfig(),
): SshWorkspace | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== SSH_REMOTE_ENTRY_TYPE) continue;
    const parsed = parseWorkspaceData(entry.data);
    if (!parsed) return null;
    // The endpoint label is the extension's key for the command it recorded, so
    // it comes from the same config the target is checked against. A command
    // with no such key gets a neutral word, never the command itself: the label
    // goes to the page, and a command line can hold identity and proxy options.
    const endpoint = sshEndpointOf(parsed.command, config) ?? (hostOf(parsed.command) || UNKNOWN_ENDPOINT_LABEL);
    return { endpoint, command: parsed.command, cwd: parsed.cwd };
  }
  return null;
}

/**
 * `user@host:port` of the config entry whose recorded command is `command`,
 * which is also how a command is allowed at all: only endpoints the extension
 * itself wrote down can be written to. Undefined when no entry has it.
 */
export function sshEndpointOf(command: string, config: SshRemoteConfig): string | undefined {
  for (const [key, entry] of Object.entries(config)) {
    if (entry?.sshCommand === command) return key;
  }
  return undefined;
}

/**
 * `user@host` read off the command line for display, when the config has no key
 * for it: the first word that is neither an option nor an option's value. Empty
 * when the command holds no literal word to name it by.
 */
export function hostOf(command: string): string {
  const words = literalWords(command).slice(1);
  const valueTaking = new Set(["-p", "-i", "-l", "-e", "-b", "-c", "-D", "-L", "-R", "-w", "-J", "-o", "-Q", "-F"]);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined || word.startsWith("-")) {
      if (valueTaking.has(word)) index += 1;
      continue;
    }
    return word.replace(/^@+/, "");
  }
  return "";
}

/** The command's words, each literal; an empty array when it is not that simple. */
function literalWords(command: string): string[] {
  const split = splitShellWords(command.trim());
  if (!("words" in split)) return [];
  const words: string[] = [];
  for (const word of split.words as ShellWord[]) {
    const literal = word.parts.every((part) => part.type === "text") ? word.text : undefined;
    if (literal === undefined) return [];
    words.push(literal);
  }
  return words;
}

/** The config the extension keeps; empty when it is missing, too big, or unreadable. */
export function readSshRemoteConfig(agentDir: string = getAgentDir()): SshRemoteConfig {
  const file = path.join(agentDir, SSH_REMOTE_CONFIG_FILE);
  try {
    if (!fs.statSync(file).isFile() || fs.statSync(file).size > MAX_SSH_REMOTE_CONFIG_BYTES) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.endpoints)) return {};
    const config: SshRemoteConfig = {};
    for (const [key, entry] of Object.entries(parsed.endpoints as Record<string, unknown>)) {
      if (typeof key !== "string" || !isPlainObject(entry)) continue;
      const sshCommand = entry.sshCommand;
      const note = entry.note;
      config[key] = {
        ...(typeof sshCommand === "string" ? { sshCommand } : {}),
        ...(typeof note === "string" ? { note } : {}),
      };
    }
    return config;
  } catch {
    return {};
  }
}

/** Why a workspace could not be turned into something to run; the text is for the page. */
export type SshTargetRefusal = "not-an-ssh-command" | "not-a-recorded-endpoint";

/**
 * The session's workspace as a target to write to. The command must be `ssh …`
 * with literal words, and must be one the extension recorded: what a request
 * can reach is exactly the endpoints already in that config file.
 */
export function resolveSshTarget(workspace: SshWorkspace, config: SshRemoteConfig = readSshRemoteConfig()): SshTarget | { refusal: SshTargetRefusal } {
  const words = literalWords(workspace.command);
  const runner = words[0];
  if (words.length < 2 || runner === undefined || !/(^|[\\/])ssh(\.exe)?$/i.test(runner)) return { refusal: "not-an-ssh-command" };
  const endpoint = sshEndpointOf(workspace.command, config);
  if (endpoint === undefined) return { refusal: "not-a-recorded-endpoint" };
  return { ...workspace, endpoint, argv: words };
}

/** A session to write into: the target, and the folder it started in here. */
export interface RemoteWorkspaceTarget {
  target: SshTarget;
  /** The session's own folder on this machine, the one the panel shows. */
  sessionCwd: string;
}

/**
 * What a session's own record says about where its files are.
 *
 * `local` — nothing recorded: this machine's folder, as always.
 * `remote` — that workspace.
 * `refusal` — a workspace was recorded that cannot be reached. A transfer is
 * then an error, never a quiet write to the other side: a file the session
 * cannot see is the failure this whole package exists to avoid.
 */
export type RemoteWorkspaceDecision =
  | { kind: "local" }
  | { kind: "refusal"; reason: string }
  | { kind: "remote"; workspace: RemoteWorkspaceTarget };

/**
 * The decision, from what the caller read: the session's entries (live wrapper
 * or file) and the folder its header records. Pure, so every branch of it is
 * testable without a session to read.
 */
export function decideRemoteWorkspace(
  entries: readonly SessionEntry[],
  sessionCwd: string | undefined,
  config: SshRemoteConfig = readSshRemoteConfig(),
): RemoteWorkspaceDecision {
  const workspace = readSessionSshWorkspace(entries, config);
  if (!workspace) return { kind: "local" };
  if (!sessionCwd) {
    return { kind: "refusal", reason: "This session's own folder is not recorded, so its SSH workspace cannot be mapped." };
  }
  if (!workspace.cwd.startsWith("/")) {
    // A workspace given as `~` or a bare name would be quoted as a literal
    // directory name rather than resolved, and files would land in a folder
    // nobody meant. `pi-ssh-remote` records an absolute path; insist on one.
    return { kind: "refusal", reason: `This session's recorded workspace is not an absolute path (${workspace.cwd}), so nothing can be placed in it.` };
  }
  const target = resolveSshTarget(workspace, config);
  if ("refusal" in target) return { kind: "refusal", reason: sshTargetRefusalText(target.refusal) };
  return { kind: "remote", workspace: { target, sessionCwd } };
}

/** Text for the page about an endpoint that cannot be written to. */
export function sshTargetRefusalText(refusal: SshTargetRefusal): string {
  return refusal === "not-a-recorded-endpoint"
    ? "This session's SSH endpoint is not in pi-ssh-remote's saved endpoints, so nothing can be written to its workspace."
    : "This session's SSH command is not a plain `ssh …` command, so its workspace cannot be reached from here.";
}

/** Backslashes as separators, then no trailing one (a Windows root included). */
function normalizeSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

function stripTrailingSep(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

/** Paths on this machine are compared the way this machine's disk compares them. */
function sameLocalPath(a: string, b: string): boolean {
  return process.platform === "win32" || process.platform === "darwin"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * The path a folder really is, following links as far as the disk answers and
 * keeping the rest of the name as written: a folder of an upload that has not
 * been made yet still has to compare equal to its parent.
 */
function realLocalPath(value: string): string | null {
  const missing: string[] = [];
  let current = value;
  for (;;) {
    try {
      const real = stripTrailingSep(normalizeSeparators(fs.realpathSync(current)));
      return missing.length === 0 ? real : `${real}/${missing.join("/")}`;
    } catch {
      const parent = current.includes("/") ? current.slice(0, current.lastIndexOf("/")) : "";
      const name = current.slice(parent.length + 1);
      if (!parent || !name) return null;
      missing.unshift(name);
      current = parent;
    }
  }
}

/**
 * `directory` as a path inside `root`, `/`-separated and empty for the root
 * itself; null when it is outside it. The route hands over the folder after its
 * links have been resolved while the session recorded the path as typed, and a
 * Windows disk does not care about case, so a plain string prefix is not
 * enough: equal folders are found by asking the disk what each one really is.
 */
export function localPathInside(directory: string, root: string): string | null {
  const dir = stripTrailingSep(normalizeSeparators(directory));
  const base = stripTrailingSep(normalizeSeparators(root));
  if (!dir || !base) return null;
  const inside = (a: string, b: string): string | null => {
    if (sameLocalPath(a, b)) return "";
    const prefix = `${b}/`;
    return a.length > prefix.length && a.startsWith(prefix) ? a.slice(prefix.length) : null;
  };
  const direct = inside(dir, base);
  if (direct !== null) return direct;
  const dirReal = realLocalPath(dir);
  const baseReal = realLocalPath(base);
  if (dirReal === null || baseReal === null) return null;
  return inside(dirReal, baseReal);
}

/**
 * The remote folder an upload to `localDirectory` belongs in: the session's
 * recorded workspace, with the same mapping the extension applies to a path
 * under its local folder. Null when the folder is outside that workspace: the
 * upload has nothing to do with where the session works.
 */
export function remoteDirectoryFor(localDirectory: string, sessionCwd: string, remoteCwd: string): string | null {
  const remote = stripTrailingSep(normalizeSeparators(remoteCwd));
  if (!remote.startsWith("/")) return null;
  const inside = localPathInside(localDirectory, sessionCwd);
  if (inside === null) return null;
  return inside === "" ? remote : joinRemote(remote, inside);
}

/**
 * A remote path from a folder and a `/`-separated relative path. The segments
 * are kept exactly as they were validated: trimming would turn ` ../x` into
 * `../x`, and would quietly rename a file whose name has a space at either end.
 * `validateUploadPaths()` rejects `.` and `..` segments; the check here is a
 * second one, so a caller that forgot it still cannot leave the folder.
 */
export function joinRemote(directory: string, uploadPath: string): string | null {
  const segments = uploadPath.split("/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return `${stripTrailingSep(directory)}/${segments.join("/")}`;
}

/** What an upload does with a path that is already there, as the file API says it. */
export type SshUploadStrategy = "error" | "overwrite" | "skip";

/** The walk's words, one folder segment at a time, each its own quoted word. */
function remoteWalkCommand(remoteDirectory: string, segments: readonly string[]): string {
  const parts = [`d=${quoteShellWord(stripTrailingSep(remoteDirectory))}`];
  for (const segment of segments) {
    parts.push(`d="$d"/${quoteShellWord(segment)}`);
    // A link inside the workspace is refused, never followed: it is what would
    // let one upload write outside the recorded folder. Same rule as the local
    // `prepareUploadDestination()`.
    parts.push(`if [ -L "$d" ]; then exit ${SSH_SYMLINK_EXIT}; fi`);
    parts.push(`if [ -e "$d" ] && [ ! -d "$d" ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi`);
    parts.push(`if [ ! -d "$d" ]; then mkdir "$d" 2>/dev/null || [ -d "$d" ] || exit ${SSH_MKDIR_EXIT}; fi`);
  }
  return parts.join("; ");
}

/** The file the walk arrives at, and the link check for the path itself. */
function remoteFileTail(): string {
  return 'f="$d"; if [ -L "$f" ]; then exit ' + SSH_SYMLINK_EXIT + "; fi";
}

/**
 * The command the remote shell runs for one upload: the folders it needs, then
 * the bytes into the file.
 *
 * `error` and `skip` make the file with `set -C` (`noclobber` is `O_EXCL`), so
 * "already there" is decided by the open itself and two uploads cannot both
 * pass a check and then truncate each other; the created file is then the one
 * written. The statuses 17 and 20 say which rule stopped or allowed the write.
 * Paths are quoted words, never interpolated into the command.
 */
export function remoteUploadCommand(remoteDirectory: string, uploadPath: string, strategy: SshUploadStrategy): string | null {
  const segments = uploadPath.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  const walk = remoteWalkCommand(remoteDirectory, segments.slice(0, -1));
  const into = `d="$d"/${quoteShellWord(segments[segments.length - 1])}`;
  const write = strategy === "overwrite"
    // Replacing is what the local upload does to a plain file it owns: truncate
    // and write. A link at the path left already, and a folder is no file.
    ? `if [ -d "$f" ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi; cat > "$f"`
    : // The open decides. A failure means the path is there, which is exactly
      // the case `error` refuses and `skip` leaves alone.
      `( set -C; : > "$f" ) || exit ${strategy === "skip" ? SSH_SKIP_EXIT : SSH_CONFLICT_EXIT}; cat > "$f"`;
  return `set -u; ${walk}; ${into}; ${remoteFileTail()}; ${write}`;
}

/**
 * The command that says, for each path, what is already there, so an upload can
 * be asked about before anything is sent — the remote answer to the local
 * `inspectUploadTargets()`. One line per path that exists: `e` a file, `d` a
 * folder, `l` a link, then the path's number.
 */
export function remoteInspectCommand(remoteDirectory: string, uploadPaths: readonly string[]): string | null {
  const parts = ["set -u"];
  uploadPaths.forEach((uploadPath, index) => {
    const file = joinRemote(remoteDirectory, uploadPath);
    if (file === null) return;
    const word = quoteShellWord(file);
    parts.push(`if [ -L ${word} ]; then echo "l ${index}"; elif [ -d ${word} ]; then echo "d ${index}"; elif [ -e ${word} ]; then echo "e ${index}"; fi`);
  });
  return parts.join("; ");
}

/** The lines back from `remoteInspectCommand()`, as the file API reports them. */
export function parseRemoteInspection(output: string, uploadPaths: readonly string[]): { conflicts: string[]; nonReplaceable: string[] } {
  const conflicts: string[] = [];
  const nonReplaceable: string[] = [];
  for (const line of output.split("\n")) {
    const match = /^([edl]) (\d+)$/.exec(line.trim());
    if (!match) continue;
    const uploadPath = uploadPaths[Number(match[2])];
    if (uploadPath === undefined) continue;
    conflicts.push(uploadPath);
    // A folder or a link is not a file to replace, as locally.
    if (match[1] !== "e") nonReplaceable.push(uploadPath);
  }
  return { conflicts, nonReplaceable };
}

/** How one pushed file ended, for the upload's response. */
export interface SshPushResult {
  outcome: "ok" | "exists" | "skipped" | "error";
  error?: string;
}

/** What a command run on the far machine gave back. */
export interface SshRunResult {
  outcome: "ok" | "exists" | "skipped" | "error";
  stdout: string;
  error?: string;
}

type Spawn = typeof spawn;

interface SshRunOptions {
  spawnImpl?: Spawn;
  timeoutMs?: number;
  /** Bytes or a stream for the command's stdin; without them nothing is sent. */
  stdin?: Uint8Array | string | Readable;
  /** A pull: the far file's bytes are written here instead of collected. */
  stdoutToFile?: string;
  /** A shared connection, so a folder of small files costs one handshake. */
  controlPath?: string;
  /** With `stdoutToFile`: stop a larger answer than this. */
  maxStdoutBytes?: number;
}

/**
 * The `ssh` options every transfer runs with: no interactive prompt (an endpoint
 * needing a password fails here rather than waiting for one no one can answer),
 * a connect timeout, and — when a folder is moving — one connection reused for
 * every file of it.
 */
export function transferSshOptions(controlPath?: string): string[] {
  const base = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  if (!controlPath) return base;
  return [...base, "-o ControlMaster=auto", `-o ControlPath=${controlPath}`, "-o ControlPersist=60"];
}

/**
 * Runs one command on the far machine through `ssh`: the recorded command plus
 * `BatchMode` (an endpoint needing a password fails here rather than waiting
 * for a prompt no one can answer) and a connect timeout. No shell on this side,
 * so the command is one word of the argument list.
 */
export function runOverSsh(target: SshTarget, remoteCommand: string, options: SshRunOptions = {}): Promise<SshRunResult> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const timeoutMs = options.timeoutMs ?? SSH_PUSH_TIMEOUT_MS;
  return new Promise((resolve) => {
    let child: ReturnType<Spawn>;
    try {
      child = spawnImpl(target.argv[0] ?? "ssh", [
        ...target.argv.slice(1),
        ...transferSshOptions(options.controlPath),
        remoteCommand,
      ], { stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ outcome: "error", stdout: "", error: errorMessage(error) });
      return;
    }

    const out: Buffer[] = [];
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (result: SshRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ outcome: "error", stdout: "", error: `The transfer to ${target.endpoint} timed out` });
    }, timeoutMs);

    // A pull writes the far file's bytes straight to disk, counted so an
    // oversize file is stopped instead of filling this machine; anything else is
    // collected, bounded, because it is a status line.
    let fileSink: fs.WriteStream | undefined;
    let overCapacity = false;
    if (options.stdoutToFile) {
      fileSink = createWriteStream(options.stdoutToFile);
      const limit = options.maxStdoutBytes ?? Number.POSITIVE_INFINITY;
      let written = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          written += chunk.length;
          if (written > limit) {
            done(new Error("over capacity"));
            return;
          }
          done(null, chunk);
        },
      });
      counter.on("error", () => {
        // Over the limit: the partial file is thrown away by the caller, the far
        // `cat` is cut off, and the answer is given here rather than waiting for
        // an exit that a killed connection may never report.
        overCapacity = true;
        fileSink?.destroy();
        child.kill("SIGKILL");
        finish({
          outcome: "error",
          stdout: "",
          error: `The file is larger than the ${Math.floor((options.maxStdoutBytes ?? 0) / (1024 * 1024))} MB limit`,
        });
      });
      child.stdout?.pipe(counter).pipe(fileSink);
    }
    const stdoutLimit = options.maxStdoutBytes ?? MAX_SSH_ERROR_BYTES;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (fileSink) return;
      const total = out.reduce((sum, part) => sum + part.length, 0);
      if (total < stdoutLimit) out.push(chunk.subarray(0, stdoutLimit - total));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const total = chunks.reduce((sum, part) => sum + part.length, 0);
      if (total < MAX_SSH_ERROR_BYTES) chunks.push(chunk.subarray(0, MAX_SSH_ERROR_BYTES - total));
    });
    child.on("error", (error: Error) => {
      finish({
        outcome: "error",
        stdout: "",
        error: error.message.includes("ENOENT") ? "The `ssh` command is not available on this machine" : errorMessage(error),
      });
    });
    // The answer is only complete once the bytes are on disk: a pull's file is
    // still being written when `ssh` exits, and a rename before that would move
    // an unfinished file into the name.
    child.on("close", (code) => {
      if (fileSink && !fileSink.closed) {
        fileSink.once("close", () => report(code));
        fileSink.end();
        return;
      }
      report(code);
    });
    const report = (code: number | null) => {
      const stdout = Buffer.concat(out).toString("utf8");
      if (code === 0) finish({ outcome: "ok", stdout });
      else if (code === SSH_CONFLICT_EXIT) finish({ outcome: "exists", stdout });
      else if (code === SSH_SKIP_EXIT) finish({ outcome: "skipped", stdout });
      else if (code === SSH_SYMLINK_EXIT) finish({ outcome: "error", stdout, error: "A folder of the remote path, or the file itself, is a link" });
      else if (code === SSH_NOT_FOLDER_EXIT) finish({ outcome: "error", stdout, error: "A part of the remote path is there but is not a folder" });
      else if (code === SSH_MKDIR_EXIT) finish({ outcome: "error", stdout, error: `The remote folder could not be created (${target.endpoint})` });
      else if (code === SSH_MISSING_EXIT) finish({ outcome: "error", stdout, error: `The file is not there on the far machine (${target.endpoint})` });
      else if (overCapacity) finish({ outcome: "error", stdout, error: `The file is larger than the ${Math.floor((options.maxStdoutBytes ?? 0) / (1024 * 1024))} MB limit` });
      else finish({ outcome: "error", stdout, error: sshErrorText(Buffer.concat(chunks).toString("utf8"), code, target.endpoint) });
    };

    if (options.stdin !== undefined) {
      const stdin = child.stdin;
      if (!stdin) {
        child.kill("SIGKILL");
        finish({ outcome: "error", stdout: "", error: "The transfer could not open its input" });
        return;
      }
      stdin.on("error", () => {
        // EPIPE when the remote command refused before reading everything: its
        // exit status says what happened, so let `close` answer.
      });
      if (typeof options.stdin === "object" && typeof (options.stdin as Readable).pipe === "function") {
        (options.stdin as Readable).on("error", () => {
          child.kill("SIGKILL");
        });
        (options.stdin as Readable).pipe(stdin);
      } else {
        stdin.end(options.stdin as Uint8Array | string);
      }
    }
  });
}

/** Streams `bytes` into the remote file with one `ssh` connection. */
export async function pushFileOverSsh(
  target: SshTarget,
  remoteCommand: string,
  bytes: Uint8Array,
  options: { spawnImpl?: Spawn; timeoutMs?: number } = {},
): Promise<SshPushResult> {
  const run = await runOverSsh(target, remoteCommand, { ...options, stdin: bytes });
  return run.outcome === "error" ? { outcome: "error", error: run.error } : { outcome: run.outcome };
}

/** The default ceiling for one transferred file: a transfer is not a backup. */
export const DEFAULT_MAX_FILE_BYTES = 200 * 1024 * 1024;

/**
 * A local file to push, opened only when it is a plain file within the size
 * limit. A link is refused rather than followed: pushing what a link points at
 * is a guess about what the person meant, and outside the folder it usually
 * means a mistake.
 */
export function openLocalSource(file: string, maxBytes = DEFAULT_MAX_FILE_BYTES): { size: number; stream: Readable } | { error: string } {
  let info: fs.Stats;
  try {
    info = fs.lstatSync(file);
  } catch {
    return { error: "There is no such file here" };
  }
  if (info.isSymbolicLink()) return { error: "This path is a link; the file it points at is not transferred" };
  if (!info.isFile()) return { error: "This path is not a file" };
  if (info.size > maxBytes) return { error: `The file is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB limit` };
  return { size: info.size, stream: createReadStream(file) };
}

/**
 * Push one local file to one remote path. The bytes stream: a 200 MB file never
 * sits in memory, and the remote command decides the conflict before any of them
 * are written there.
 */
export async function pushLocalFile(
  target: SshTarget,
  remotePath: string,
  localFile: string,
  strategy: SshUploadStrategy,
  options: { spawnImpl?: Spawn; timeoutMs?: number; maxBytes?: number; controlPath?: string } = {},
): Promise<SshPushResult> {
  // The path is walked from the workspace down, segment by segment: that is how
  // a link anywhere on the way is caught, and it means the folders a push needs
  // are made by the same command that writes the file.
  const inside = remotePathInside(remotePath, target.cwd);
  const command = inside === null ? null : remoteUploadCommand(target.cwd, inside, strategy);
  if (command === null) return { outcome: "error", error: "The remote path is outside this session's workspace or not usable" };
  const source = openLocalSource(localFile, options.maxBytes ?? DEFAULT_MAX_FILE_BYTES);
  if ("error" in source) return { outcome: "error", error: source.error };
  const run = await runOverSsh(target, command, {
    spawnImpl: options.spawnImpl,
    timeoutMs: options.timeoutMs,
    controlPath: options.controlPath,
    stdin: source.stream,
  });
  return run.outcome === "error" ? { outcome: "error", error: run.error } : { outcome: run.outcome };
}

/** The command that prints one remote file, refusing a link and a folder. */
export function remotePullCommand(remotePath: string): string | null {
  const segments = remotePath.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  // The path exactly as given: an absolute remote path keeps its leading slash,
  // or the far machine would read `srv/x` as a path in the login directory.
  const word = quoteShellWord(remotePath.replace(/\/+$/, ""));
  // A missing file leaves 127, which reads as "not there" rather than as a
  // broken transfer; a link or a folder has its own answer.
  return `set -u; if [ -L ${word} ]; then exit ${SSH_SYMLINK_EXIT}; fi; if [ -d ${word} ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi; if [ -e ${word} ]; then cat ${word}; else exit ${SSH_MISSING_EXIT}; fi`;
}

/**
 * Pull one remote file into `localPath`. The bytes land in a sibling temp file
 * and are moved into place only once the transfer finished, so a link failure
 * half-way through leaves the previous file exactly as it was.
 */
export async function pullRemoteFile(
  target: SshTarget,
  remotePath: string,
  localPath: string,
  strategy: SshUploadStrategy,
  options: { spawnImpl?: Spawn; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SshPushResult> {
  const command = remotePullCommand(remotePath);
  if (command === null) return { outcome: "error", error: "The remote path is not usable" };
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(localPath);
  } catch {
    existing = undefined;
  }
  if (existing?.isSymbolicLink()) return { outcome: "error", error: "The local path is a link; nothing is written through it" };
  if (existing && strategy !== "overwrite") return { outcome: "exists", error: strategy === "skip" ? undefined : "The file is already here" };

  const temp = `${localPath}.pi-ssh-remote-native.part`;
  const run = await runOverSsh(target, command, {
    spawnImpl: options.spawnImpl,
    timeoutMs: options.timeoutMs,
    stdoutToFile: temp,
    maxStdoutBytes: maxBytes,
  });
  if (run.outcome !== "ok") {
    fs.rmSync(temp, { force: true });
    return run.outcome === "exists"
      ? { outcome: "exists" }
      : { outcome: "error", error: run.error ?? "The file is not there on the far machine" };
  }
  fs.renameSync(temp, localPath);
  return { outcome: "ok" };
}

/** The command that lists one remote folder, as `ls -la` would. */
export function remoteListCommand(remoteDirectory: string): string {
  return `set -u; ls -la -- ${quoteShellWord(stripTrailingSep(remoteDirectory))}`;
}

/** One file of a local folder, with the path it should take remotely. */
export interface LocalTransferFile {
  localPath: string;
  relativePath: string;
  size: number;
}

/**
 * The files of a local folder, `/`-separated by relative path, as a tree the
 * remote side can be written with. Links are listed in `skipped` instead of
 * followed, and the size and count limits stop a transfer of something nobody
 * meant to send (a whole `node_modules`, a disk image).
 */
export function walkLocalTree(
  root: string,
  options: { maxBytes?: number; maxFiles?: number; exclude?: RegExp } = {},
): { files: LocalTransferFile[]; skipped: string[] } {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFiles = options.maxFiles ?? 2000;
  const files: LocalTransferFile[] = [];
  const skipped: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push(prefix || path.basename(dir));
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= maxFiles) {
        skipped.push(`(more than ${maxFiles} files)`);
        return;
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (options.exclude?.test(relative)) continue;
      const full = path.join(dir, entry.name);
      const info = fs.lstatSync(full);
      if (info.isSymbolicLink()) {
        skipped.push(`${relative} (a link)`);
        continue;
      }
      if (info.isDirectory()) {
        walk(full, relative);
        continue;
      }
      if (!info.isFile()) {
        skipped.push(`${relative} (not a file)`);
        continue;
      }
      if (info.size > maxBytes) {
        skipped.push(`${relative} (over ${Math.floor(maxBytes / (1024 * 1024))} MB)`);
        continue;
      }
      files.push({ localPath: full, relativePath: relative, size: info.size });
    }
  };
  walk(root, "");
  return { files, skipped };
}

function sshErrorText(stderr: string, code: number | null, endpoint: string): string {
  const line = stderr.trim().split("\n").filter(Boolean).pop() ?? "";
  const detail = line || `ssh exited with ${code ?? "a signal"}`;
  return `${detail} (${endpoint})`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The local file a remote path belongs to: the session's folder here, with the
 * same mapping its routed tools use. Null when the remote path is outside the
 * recorded workspace, so a pull cannot land a file somewhere unrelated to the
 * session. A remote path is case-sensitive: this is the far machine's file system.
 */
export function localFileForRemote(remotePath: string, remoteCwd: string, sessionCwd: string): string | null {
  const relative = remotePathInside(remotePath, remoteCwd);
  if (relative === null || !sessionCwd) return null;
  return path.resolve(sessionCwd, ...(relative === "" ? [] : relative.split("/")));
}

/**
 * A remote path as a path inside the recorded workspace — `""` for the workspace
 * itself, null when it is outside it or has a segment that steps around. A bare
 * name counts as relative, the way the routed tools read one.
 */
export function remotePathInside(remotePath: string, remoteCwd: string): string | null {
  const remote = stripTrailingSep(normalizeSeparators(remoteCwd));
  if (!remote.startsWith("/")) return null;
  const given = normalizeSeparators(remotePath);
  const relative = given.startsWith("/")
    ? (() => {
        const absolute = stripTrailingSep(given);
        return absolute === remote ? "" : absolute.startsWith(`${remote}/`) ? absolute.slice(remote.length + 1) : null;
      })()
    : given;
  if (relative === null || relative.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return relative;
}

/** One entry of a remote directory, for the workspace browser. */
export interface RemoteDirEntry {
  name: string;
  type: "f" | "d" | "l" | "o";
  size: number;
  mtime: number;
}

/**
 * Lists one remote folder in a machine-readable format (JSON via python3 when
 * available, else tab-separated POSIX sh). Never follows symlinks and never
 * reads file contents.
 */
export function remoteStructuredListCommand(remoteDirectory: string, maxEntries = 300): string {
  const dir = quoteShellWord(stripTrailingSep(remoteDirectory));
  const py = [
    "import os,sys,json",
    "d=sys.argv[1]; lim=int(sys.argv[2]); items=[]",
    "entries=sorted(os.scandir(d), key=lambda e:(not e.is_dir(follow_symlinks=False), e.name.lower()))",
    "total=len(entries)",
    "for e in entries[:lim]:",
    " try:",
    "  st=e.stat(follow_symlinks=False)",
    "  t='l' if e.is_symlink() else ('d' if e.is_dir(follow_symlinks=False) else ('f' if e.is_file(follow_symlinks=False) else 'o'))",
    "  items.append([e.name, t, st.st_size if t=='f' else 0, int(st.st_mtime)])",
    " except OSError: pass",
    "print(json.dumps({'entries':items,'total':total}))",
  ].join("\n");
  return [
    `set -u; d=${dir}; if [ ! -d "$d" ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi`,
    `if command -v python3 >/dev/null 2>&1; then python3 -c ${quoteShellWord(py)} "$d" ${maxEntries}`,
    `else for f in "$d"/* "$d"/.*; do b="\${f##*/}"; [ "$b" = "." ] || [ "$b" = ".." ] && continue; [ -e "$f" ] || [ -L "$f" ] || continue; if [ -L "$f" ]; then t=l; elif [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; else t=o; fi; printf '%s\\t%s\\n' "$t" "$b"; done; fi`,
  ].join("; ");
}

/** Parses stdout from `remoteStructuredListCommand()`. */
export function parseStructuredList(output: string, maxEntries = 300): { entries: RemoteDirEntry[]; total: number } {
  const trimmed = output.trim();
  if (!trimmed) return { entries: [], total: 0 };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { entries?: unknown[]; total?: number };
      const rows = Array.isArray(parsed.entries) ? parsed.entries : [];
      const entries: RemoteDirEntry[] = [];
      for (const row of rows) {
        if (!Array.isArray(row) || typeof row[0] !== "string") continue;
        const type = row[1] === "f" || row[1] === "d" || row[1] === "l" ? row[1] : "o";
        entries.push({
          name: row[0],
          type,
          size: typeof row[2] === "number" ? row[2] : 0,
          mtime: typeof row[3] === "number" ? row[3] : 0,
        });
      }
      return { entries, total: typeof parsed.total === "number" ? parsed.total : entries.length };
    } catch {
      // Fall through to TSV parser.
    }
  }
  const entries: RemoteDirEntry[] = [];
  for (const line of trimmed.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab !== 1) continue;
    const t = line[0];
    const type = t === "f" || t === "d" || t === "l" ? t : "o";
    const name = line.slice(2);
    if (name) entries.push({ name, type, size: 0, mtime: 0 });
  }
  entries.sort((a, b) => (a.type === "d" ? 0 : 1) - (b.type === "d" ? 0 : 1) || a.name.localeCompare(b.name));
  return { entries: entries.slice(0, maxEntries), total: entries.length };
}

/** Reads at most `maxBytes` of a plain remote file, refusing links and folders. */
export function remotePreviewCommand(remotePath: string, maxBytes = 24 * 1024): string | null {
  const segments = remotePath.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  const word = quoteShellWord(remotePath.replace(/\/+$/, ""));
  return `set -u; if [ -L ${word} ]; then exit ${SSH_SYMLINK_EXIT}; fi; if [ -d ${word} ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi; if [ -e ${word} ]; then head -c ${Math.max(1, Math.floor(maxBytes))} -- ${word}; else exit ${SSH_MISSING_EXIT}; fi`;
}

/** Reads a small remote binary file (e.g. image) as base64, refusing links, folders, or oversize files. */
export function remoteBase64PreviewCommand(remotePath: string, maxBytes = 24 * 1024): string | null {
  const segments = remotePath.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  const word = quoteShellWord(remotePath.replace(/\/+$/, ""));
  return `set -u; if [ -L ${word} ]; then exit ${SSH_SYMLINK_EXIT}; fi; if [ -d ${word} ]; then exit ${SSH_NOT_FOLDER_EXIT}; fi; if [ ! -e ${word} ]; then exit ${SSH_MISSING_EXIT}; fi; sz=$(wc -c < ${word}); if [ "$sz" -gt ${Math.max(1, Math.floor(maxBytes))} ]; then echo "TOO_LARGE:$sz"; else base64 ${word} | tr -d '\\n'; fi`;
}

/** Creates a folder inside `remoteDirectory`, walking segment-by-segment and refusing symlinks. */
export function remoteMkdirCommand(remoteDirectory: string, relativeFolder: string): string | null {
  const segments = relativeFolder.split("/").filter((segment) => segment !== "");
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  return `set -u; ${remoteWalkCommand(remoteDirectory, segments)}`;
}

/** Command that starts an interactive login shell inside `remoteDirectory`. */
export function remoteShellCommand(remoteDirectory: string): string {
  const dir = quoteShellWord(stripTrailingSep(remoteDirectory));
  return `cd ${dir} 2>/dev/null || true; exec "\${SHELL:-/bin/sh}"`;
}
