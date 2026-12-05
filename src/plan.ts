// Both ends of every file a push or pull names, before anything is sent.
//
// Separate from the tool and the commands on purpose: there is then one answer
// to "where does this file land?", shared by the model-facing tool and by
// `/ssh-push`, and testable without an extension runtime. The direction is part
// of the input because a name can exist on both sides of the link: what it names
// (a local file, or a remote path) is decided by the direction, never by which
// side happens to have a file of that name.

import fs from "node:fs";
import path from "node:path";
import { excludeMatchers } from "./state.ts";
import {
  joinRemote,
  localFileForRemote,
  remoteDirectoryFor,
  remotePathInside,
  walkLocalTree,
} from "./transfer.ts";

/** One file, with both ends and the name to show for it. */
export interface TransferItem {
  localPath: string;
  remotePath: string;
  label: string;
  /** Known for a push; a pull learns the size only when the bytes arrive. */
  size?: number;
}

export interface TransferPlan {
  items: TransferItem[];
  /** What was named but left out, each with its reason. */
  skipped: string[];
  /** A request that cannot be honoured at all. */
  error?: string;
}

export interface PlanInput {
  paths: readonly string[];
  /** The session's folder here, which the remote workspace is mapped from. */
  sessionCwd: string;
  /** The recorded workspace on the far machine. */
  remoteCwd: string;
  direction: "push" | "pull";
  /** A folder to put everything in, relative to the mapped workspace. */
  to?: string;
  exclude?: string[];
  maxBytes: number;
}

/**
 * The files a call names, each with the path it has on both sides.
 *
 * A push of a folder walks it here — links left out, size and count limits
 * applied — and mirrors its structure there. A pull takes remote paths and maps
 * each back into the session's folder. Either way, a path that cannot be placed
 * inside the recorded mapping is refused with a reason rather than guessed at,
 * and `--to` is the only way to aim somewhere else.
 */
export function collectPlan(input: PlanInput): TransferPlan {
  const { paths, sessionCwd, remoteCwd, direction, maxBytes } = input;
  const items: TransferItem[] = [];
  const skipped: string[] = [];
  const exclusions = excludeMatchers({ exclude: input.exclude });
  if (exclusions.bad.length > 0) {
    return { items, skipped, error: `An exclude pattern does not compile: ${exclusions.bad.join(", ")}` };
  }
  const toSuffix = trimSlashes(input.to);
  if (toSuffix.split("/").some((segment) => segment === "." || segment === "..")) {
    return { items, skipped, error: "The destination folder leaves the workspace." };
  }
  const toFolder = toSuffix === "" ? null : joinRemote(remoteCwd, toSuffix);
  if (toSuffix !== "" && toFolder === null) return { items, skipped, error: "The destination folder is not usable." };

  if (direction === "pull") {
    for (const given of paths) {
      // An absolute remote path is taken as written (and checked against the
      // workspace below); a bare one is relative to the workspace, as the
      // routed tools read it. `..` is resolved before anything is asked for.
      const name = given.replace(/^\.\//, "");
      const remotePath = toFolder !== null
        ? joinRemote(toFolder, path.posix.basename(name))
        : name.startsWith("/")
          ? path.posix.normalize(name)
          : remoteForRelative(name, remoteCwd);
      if (remotePath === null) {
        skipped.push(`${given} (outside the session's remote workspace)`);
        continue;
      }
      if (remotePathInside(remotePath, remoteCwd) === null) {
        skipped.push(`${given} (outside the session's remote workspace)`);
        continue;
      }
      const landing = localFileForRemote(remotePath, remoteCwd, sessionCwd);
      if (landing === null) {
        skipped.push(`${given} (this session has no folder here to land in)`);
        continue;
      }
      items.push({ localPath: landing, remotePath, label: given });
    }
    return { items, skipped };
  }

  for (const given of paths) {
    const absolute = path.isAbsolute(given) ? given : path.resolve(sessionCwd, given);
    let info: fs.Stats;
    try {
      info = fs.lstatSync(absolute);
    } catch {
      skipped.push(`${given} (no such file or folder here)`);
      continue;
    }

    if (info.isSymbolicLink()) {
      skipped.push(`${given} (a link; its target is not sent)`);
      continue;
    }

    if (info.isDirectory()) {
      const walked = walkLocalTree(absolute, { maxBytes });
      const mapped = toFolder ?? remoteDirectoryFor(absolute, sessionCwd, remoteCwd);
      if (mapped === null) {
        skipped.push(`${given} (outside this session's folder, and no --to was given)`);
        continue;
      }
      for (const file of walked.files) {
        if (exclusions.matches(file.relativePath)) continue;
        const remote = joinRemote(mapped, file.relativePath);
        if (remote === null) {
          skipped.push(`${given}/${file.relativePath} (an unusable path)`);
          continue;
        }
        items.push({ localPath: file.localPath, remotePath: remote, label: file.relativePath, size: file.size });
      }
      skipped.push(...walked.skipped.map((item) => `${given}/${item}`));
      continue;
    }

    if (!info.isFile()) {
      skipped.push(`${given} (not a file)`);
      continue;
    }
    if (info.size > maxBytes) {
      skipped.push(`${given} (over ${Math.floor(maxBytes / (1024 * 1024))} MB)`);
      continue;
    }
    // A file of the session's own folder keeps its place there, mapped by the
    // same rule the routed tools use. Anything else goes only where `--to` says:
    // guessing a remote folder from an absolute local path would put the file
    // somewhere nobody asked for.
    const folder = toFolder ?? remoteDirectoryFor(path.dirname(absolute), sessionCwd, remoteCwd);
    if (folder === null) {
      skipped.push(`${given} (outside this session's folder, and no --to was given)`);
      continue;
    }
    const remote = joinRemote(folder, path.basename(absolute));
    if (remote === null) {
      skipped.push(`${given} (an unusable path)`);
      continue;
    }
    // The name the person typed: two files of different folders can share a
    // basename, and the answer has to say which one moved.
    items.push({ localPath: absolute, remotePath: remote, label: given, size: info.size });
  }

  return { items, skipped };
}

/** `/srv/training` plus a relative remote name, refusing anything that leaves it. */
function remoteForRelative(name: string, remoteCwd: string): string | null {
  if (name === "") return null;
  return joinRemote(remoteCwd, name);
}

function trimSlashes(value: string | undefined): string {
  return (value ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

/** A long file over a real link: minutes, not the 30s a command gets. */
export function transferTimeout(size: number | undefined): number {
  if (size === undefined) return 5 * 60 * 1000;
  return Math.min(30 * 60 * 1000, Math.max(60_000, Math.ceil(size / (200 * 1024)) * 1000));
}
