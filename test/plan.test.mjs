// Where a named file lands on the other side, decided before anything is sent.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { collectPlan } = await jiti.import("../src/plan.ts");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-native-plan-"));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const SESSION_CWD = path.join(base, "work");
const REMOTE_CWD = "/srv/training";

fs.mkdirSync(path.join(SESSION_CWD, "data", "runs"), { recursive: true });
fs.writeFileSync(path.join(SESSION_CWD, "notes.md"), "notes");
fs.writeFileSync(path.join(SESSION_CWD, "data", "a.csv"), "a,b\n1,2\n");
fs.writeFileSync(path.join(SESSION_CWD, "data", "runs", "log.txt"), "log");
fs.symlinkSync("/etc/passwd", path.join(SESSION_CWD, "data", "link.csv"));
fs.mkdirSync(path.join(base, "elsewhere"), { recursive: true });
fs.writeFileSync(path.join(base, "elsewhere", "loose.bin"), "x");

test("a file under the session's folder keeps its place in the remote workspace", () => {
  const plan = collectPlan({ paths: ["notes.md", "data/a.csv"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items.map((item) => item.remotePath), ["/srv/training/notes.md", "/srv/training/data/a.csv"]);
  assert.deepEqual(plan.items.map((item) => item.localPath), [path.join(SESSION_CWD, "notes.md"), path.join(SESSION_CWD, "data", "a.csv")]);
  assert.deepEqual(plan.items.map((item) => item.size), [5, 8]);
});

test("a folder is walked, and its links are named instead of followed", () => {
  const plan = collectPlan({ paths: ["data"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items.map((item) => item.remotePath), [
    "/srv/training/data/a.csv",
    "/srv/training/data/runs/log.txt",
  ]);
  assert.ok(plan.skipped.some((item) => item.includes("link.csv (a link)")), "a link is reported, never pushed");
});

test("an exclude list keeps a folder's noise out of the transfer", () => {
  const plan = collectPlan({ paths: ["data"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: ["^runs/"], maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items.map((item) => item.remotePath), ["/srv/training/data/a.csv"]);
});

test("a path outside the session's folder needs --to, or it is not sent", () => {
  const outside = path.join(base, "elsewhere", "loose.bin");
  const refused = collectPlan({ paths: [outside], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.equal(refused.items.length, 0);
  assert.ok(refused.skipped.some((item) => item.includes("no --to was given")), "the reason is said");

  const given = collectPlan({ paths: [outside], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: "inbox", exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(given.items.map((item) => item.remotePath), ["/srv/training/inbox/loose.bin"]);
});

test("--to puts everything in one remote folder, and cannot leave the workspace", () => {
  const plan = collectPlan({ paths: ["notes.md"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: "inbox/daily", exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items.map((item) => item.remotePath), ["/srv/training/inbox/daily/notes.md"]);

  const escape = collectPlan({ paths: ["notes.md"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: "../etc", exclude: undefined, maxBytes: 1024 * 1024 });
  assert.equal(escape.error, "The destination folder leaves the workspace.");
});

test("a pull's path is remote, so a name that is not here is not an error", () => {
  // The name exists on both sides here, and the direction says which one it names.
  const plan = collectPlan({ paths: ["data/runs/log.txt"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "pull", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items, [
    {
      localPath: path.join(SESSION_CWD, "data/runs/log.txt"),
      remotePath: "/srv/training/data/runs/log.txt",
      label: "data/runs/log.txt",
    },
  ]);
  // A pull never takes this side's size: the far file may be a different one.
  assert.equal(plan.items[0].size, undefined);
});

test("a file over the size limit is left out and said so", () => {
  const plan = collectPlan({ paths: ["notes.md"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: undefined, maxBytes: 3 });
  assert.equal(plan.items.length, 0);
  assert.ok(plan.skipped.some((item) => item.includes("over 0 MB")));
});

test("pushing a name that is not here is said so, not planned", () => {
  const plan = collectPlan({ paths: ["missing.md"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "push", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.skipped, ["missing.md (no such file or folder here)"]);
});

test("a pull's path is read against the remote workspace, and lands back where it came from", () => {
  const plan = collectPlan({ paths: ["/srv/training/data/a.csv", "notes.md"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "pull", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.deepEqual(plan.items.map((item) => [item.remotePath, item.localPath]), [
    ["/srv/training/data/a.csv", path.join(SESSION_CWD, "data/a.csv")],
    ["/srv/training/notes.md", path.join(SESSION_CWD, "notes.md")],
  ]);

  // A remote path outside the recorded workspace has nowhere to land here.
  const outside = collectPlan({ paths: ["/etc/passwd"], sessionCwd: SESSION_CWD, remoteCwd: REMOTE_CWD, direction: "pull", to: undefined, exclude: undefined, maxBytes: 1024 * 1024 });
  assert.equal(outside.items.length, 0);
  assert.deepEqual(outside.skipped, ["/etc/passwd (outside the session's remote workspace)"]);
});
