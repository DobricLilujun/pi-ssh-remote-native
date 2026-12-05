// The settings of this package itself, kept apart from `pi-ssh-remote`'s so an
// update of that extension cannot read or move them.

import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Its own file in pi's agent dir, beside `ssh-remote-config.json`. */
export const NATIVE_CONFIG_FILE = "ssh-remote-native.json";

/** Refuse a config this big rather than parse it. */
const MAX_CONFIG_BYTES = 64 * 1000;

export interface NativeConfig {
  /** One file's size limit, bytes. */
  maxFileBytes?: number;
  /** How many files one push of a folder may carry. */
  maxFiles?: number;
  /** Relative paths a folder push leaves out, as regular expressions. */
  exclude?: string[];
}

/**
 * The config, or an empty one. A broken file is reported rather than guessed at:
 * a limit silently dropped is a transfer of something nobody meant to send.
 */
export function readNativeConfig(agentDir: string = getAgentDir()): { config: NativeConfig; error?: string } {
  const file = path.join(agentDir, NATIVE_CONFIG_FILE);
  let raw: string;
  try {
    const info = fs.statSync(file);
    if (info.size > MAX_CONFIG_BYTES) return { config: {}, error: `${NATIVE_CONFIG_FILE} is larger than ${MAX_CONFIG_BYTES} bytes` };
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: {} };
    return { config: {}, error: `${NATIVE_CONFIG_FILE} could not be read: ${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { config: {}, error: `${NATIVE_CONFIG_FILE} is not valid JSON: ${(error as Error).message}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { config: {}, error: `${NATIVE_CONFIG_FILE} must hold a JSON object` };
  }
  const entry = parsed as Record<string, unknown>;
  const config: NativeConfig = {};
  if (typeof entry.maxFileBytes === "number" && entry.maxFileBytes > 0) config.maxFileBytes = entry.maxFileBytes;
  if (typeof entry.maxFiles === "number" && entry.maxFiles > 0) config.maxFiles = entry.maxFiles;
  if (Array.isArray(entry.exclude) && entry.exclude.every((item) => typeof item === "string")) config.exclude = entry.exclude as string[];
  return { config };
}

/** The regular expressions of `exclude`, skipping one that does not compile. */
export function excludeMatchers(config: NativeConfig): { matches: (relativePath: string) => boolean; bad: string[] } {
  const bad: string[] = [];
  const compiled: RegExp[] = [];
  for (const source of config.exclude ?? []) {
    try {
      compiled.push(new RegExp(source));
    } catch {
      bad.push(source);
    }
  }
  return {
    matches: (relativePath: string) => compiled.some((expression) => expression.test(relativePath)),
    bad,
  };
}
