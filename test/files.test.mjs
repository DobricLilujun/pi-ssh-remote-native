// The two directions, on the file side: what may be read here, what is asked
// for there, and what happens to the bytes in between.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  SSH_MISSING_EXIT,
  SSH_SYMLINK_EXIT,
  localFileForRemote,
  openLocalSource,
  pullRemoteFile,
  pushLocalFile,
  remotePathInside,
  remotePullCommand,
  transferSshOptions,
  walkLocalTree,
} = await jiti.import("../src/transfer.ts");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-native-files-"));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

fs.mkdirSync(path.join(base, "tree", "deep"), { recursive: true });
fs.writeFileSync(path.join(base, "tree", "one.txt"), "one");
fs.writeFileSync(path.join(base, "tree", "deep", "two.bin"), Buffer.from([0, 1, 2, 255]));
fs.writeFileSync(path.join(base, "big.dat"), Buffer.alloc(5000, 7));
fs.symlinkSync(path.join(base, "tree", "one.txt"), path.join(base, "link.txt"));
fs.mkdtempSync(path.join(base, "empty"));

test("a local file to push is opened only when it is a plain file within the limit", () => {
  const ok = openLocalSource(path.join(base, "tree", "one.txt"));
  assert.equal("size" in ok && ok.size, 3);
  assert.equal("error" in openLocalSource(path.join(base, "nope.txt")), true);
  assert.match(openLocalSource(path.join(base, "nope.txt")).error, /no such file/);
  assert.match(openLocalSource(path.join(base, "tree")).error, /not a file/);
  // A link is not pushed: what it points at is a guess, and here it is outside
  // the folder the transfer is about.
  assert.match(openLocalSource(path.join(base, "link.txt")).error, /link/);
  assert.match(openLocalSource(path.join(base, "big.dat"), 1000).error, /larger than/);
});

test("a folder walk mirrors the tree, leaves links out, and stops at the limits", () => {
  const walked = walkLocalTree(path.join(base, "tree"));
  assert.deepEqual(walked.files.map((file) => file.relativePath), ["deep/two.bin", "one.txt"]);
  assert.equal(walked.files.find((file) => file.relativePath === "deep/two.bin").size, 4);

  const capped = walkLocalTree(path.join(base, "tree"), { maxBytes: 3 });
  assert.deepEqual(capped.files.map((file) => file.relativePath), ["one.txt"]);
  assert.ok(capped.skipped.some((item) => item.includes("over")));

  const one = walkLocalTree(path.join(base, "tree"), { maxFiles: 1 });
  assert.equal(one.files.length, 1);
  assert.ok(one.skipped.includes("(more than 1 files)"));

  // A folder with nothing in it walks to nothing, without an error.
  assert.deepEqual(walkLocalTree(path.join(base, "empty")).files, []);
});

test("a link inside the walked tree is named in the skip list, never followed", () => {
  fs.symlinkSync("/etc/passwd", path.join(base, "tree", "escape.txt"));
  const walked = walkLocalTree(path.join(base, "tree"));
  assert.ok(!walked.files.some((file) => file.relativePath === "escape.txt"));
  assert.ok(walked.skipped.some((item) => item.includes("escape.txt (a link)")));
});

test("a remote path maps back only inside the recorded workspace", () => {
  assert.equal(localFileForRemote("/srv/data/a.csv", "/srv", "/work"), path.resolve("/work/data/a.csv"));
  assert.equal(localFileForRemote("notes.md", "/srv", "/work"), path.resolve("/work/notes.md"));
  assert.equal(localFileForRemote("/srv", "/srv", "/work"), path.resolve("/work"));
  assert.equal(localFileForRemote("/etc/passwd", "/srv", "/work"), null);
  assert.equal(localFileForRemote("/srv/../etc/x", "/srv", "/work"), null);
  assert.equal(localFileForRemote("a/../../x", "/srv", "/work"), null);
  // The far machine's file system is case-sensitive: /SRV is not /srv.
  assert.equal(localFileForRemote("/SRV/x", "/srv", "/work"), null);
  assert.equal(remotePathInside("a/b", "/srv"), "a/b");
  assert.equal(remotePathInside("/srv/a/b", "/srv"), "a/b");
  assert.equal(remotePathInside("/srv", "/srv"), "");
});

test("the pull asks for one file and says what the path turned out to be", () => {
  const command = remotePullCommand("/srv/training/data/a b.csv");
  assert.ok(command.includes(`cat '/srv/training/data/a b.csv'`), command);
  assert.ok(command.includes(`[ -L '/srv/training/data/a b.csv' ]`), "a link is refused, not read");
  assert.ok(command.includes(`exit ${SSH_SYMLINK_EXIT}`));
  assert.ok(command.includes(`exit ${SSH_MISSING_EXIT}`), "not there is its own answer");
  assert.equal(remotePullCommand("/srv/training/../etc/x"), null);
  assert.equal(remotePullCommand(""), null);
});

test("a folder push shares one connection, and every transfer refuses an interactive prompt", () => {
  assert.deepEqual(transferSshOptions(), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
  const shared = transferSshOptions("/tmp/ctl/%C");
  assert.ok(shared.some((word) => word === "-o ControlMaster=auto"));
  assert.ok(shared.some((word) => word === "-o ControlPath=/tmp/ctl/%C"));
  assert.ok(shared.some((word) => word === "-o ControlPersist=60"));
});

// A stand-in for `ssh`: it answers what the far machine would, and records the
// command and the bytes it was given.
function fakeSsh(answer = {}) {
  const seen = { argv: [], command: "", stdin: Buffer.alloc(0), killed: false };
  let closed = false;
  return {
    seen,
    spawn: (_file, argv) => {
      seen.argv = argv;
      seen.command = argv[argv.length - 1];
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on("data", (chunk) => {
        seen.stdin = Buffer.concat([seen.stdin, chunk]);
      });
      // A killed process reports its exit, as `ssh` would.
      child.kill = () => {
        seen.killed = true;
        setImmediate(() => {
          if (closed) return;
          closed = true;
          child.emit("close", null);
        });
      };
      const closeNow = () => {
        if (answer.hang || closed) return;
        closed = true;
        child.emit("close", answer.exitCode ?? 0);
        // Nothing of this stand-in may outlive the call it answered: an open
        // pipe keeps the test process idle but never finished.
        child.stdin.end();
      };
      // The far end answers once it has been given the file: a push's bytes
      // arrive over the pipe, and `cat`'s answer leaves the same way.
      child.stdin.on("finish", () => setImmediate(closeNow));
      setImmediate(() => {
        if (answer.stdout) child.stdout.end(Buffer.from(answer.stdout));
        else child.stdout.end();
        if (answer.stderr) child.stderr.end(Buffer.from(answer.stderr));
        else child.stderr.end();
        if (!answer.stdin) setImmediate(closeNow);
      });
      return child;
    },
  };
}

const target = { endpoint: "a@b:22", command: "ssh a@b", cwd: "/srv/training", argv: ["ssh", "a@b"] };

test("a push streams the file itself and lets the far side decide the conflict", async () => {
  const fake = fakeSsh({ stdin: true });
  const result = await pushLocalFile(target, "/srv/training/deep/two.bin", path.join(base, "tree", "deep", "two.bin"), "error", { spawnImpl: fake.spawn });
  assert.deepEqual(result, { outcome: "ok" });
  // The bytes, exactly, and a binary through unchanged.
  assert.deepEqual([...fake.seen.stdin], [0, 1, 2, 255]);
  // The far command: walk the folders, refuse a link, open with `set -C`.
  assert.match(fake.seen.command, /set -C; : > "\$f"/);
  // The folders of the path are walked from the workspace down, link by link:
  // that is what catches a link on the way, and it is what makes them.
  assert.match(fake.seen.command, /^set -u; d=\/srv\/training; d="\$d"\/deep/);
  assert.match(fake.seen.command, /if \[ -L "\$d" \]; then exit 18; fi/);
  assert.ok(fake.seen.argv.includes("-o"), "ssh options, no shell");

  // A path that is already there answers with the file rule, not an exit number.
  const clash = fakeSsh({ exitCode: 17 });
  assert.deepEqual(await pushLocalFile(target, "/srv/training/one.txt", path.join(base, "tree", "one.txt"), "error", { spawnImpl: clash.spawn }), { outcome: "exists" });

  // A path outside the recorded workspace is not attempted at all.
  const outside = await pushLocalFile(target, "/srv/elsewhere/x", path.join(base, "tree", "one.txt"), "error", { spawnImpl: fakeSsh().spawn });
  assert.equal(outside.outcome, "error");
  assert.match(outside.error, /outside this session's workspace/);
});

test("a pull lands in a temp file and is moved only once it is whole", async () => {
  const here = path.join(base, "pulled.bin");
  const fake = fakeSsh({ stdout: "remote bytes" });
  const result = await pullRemoteFile(target, "/srv/training/pulled.bin", here, "error", { spawnImpl: fake.spawn });
  assert.deepEqual(result, { outcome: "ok" });
  assert.equal(fs.readFileSync(here, "utf8"), "remote bytes");
  assert.ok(!fs.existsSync(`${here}.pi-ssh-remote-native.part`), "no leftover part file");
  assert.match(fake.seen.command, /^set -u; if \[ -L \/srv\/training\/pulled.bin \]/, "the absolute path is asked for as written");

  // A failure leaves nothing behind, and the name is not half-written.
  const gone = path.join(base, "gone.txt");
  const missing = fakeSsh({ exitCode: SSH_MISSING_EXIT });
  const answer = await pullRemoteFile(target, "/srv/training/gone.txt", gone, "error", { spawnImpl: missing.spawn });
  assert.equal(answer.outcome, "error");
  assert.match(answer.error, /not there/);
  assert.ok(!fs.existsSync(gone));
});

test("a pull does not overwrite here, or write through a link, or pass its limit", async () => {
  const here = path.join(base, "there.txt");
  fs.writeFileSync(here, "old");
  const refused = fakeSsh({ stdout: "new" });
  const clash = await pullRemoteFile(target, "/srv/there.txt", here, "error", { spawnImpl: refused.spawn });
  assert.equal(clash.outcome, "exists");
  assert.match(clash.error, /already here/);
  assert.equal(fs.readFileSync(here, "utf8"), "old", "refused means untouched");
  const kept = await pullRemoteFile(target, "/srv/there.txt", here, "skip", { spawnImpl: fakeSsh({ stdout: "new" }).spawn });
  assert.equal(kept.outcome, "exists");
  assert.equal(kept.error, undefined, "skip says nothing more than that it is there");
  await pullRemoteFile(target, "/srv/there.txt", here, "overwrite", { spawnImpl: fakeSsh({ stdout: "new" }).spawn });
  assert.equal(fs.readFileSync(here, "utf8"), "new");

  // A link here is never written through.
  fs.symlinkSync("/etc/passwd", path.join(base, "through.txt"));
  const link = await pullRemoteFile(target, "/srv/through.txt", path.join(base, "through.txt"), "overwrite", { spawnImpl: fakeSsh({ stdout: "x" }).spawn });
  assert.equal(link.outcome, "error");
  assert.match(link.error, /link/);

  // Too big is stopped on the way in, and the partial file is thrown away.
  const big = path.join(base, "big-pull.bin");
  const flood = fakeSsh({ stdout: "x".repeat(5000) });
  const over = await pullRemoteFile(target, "/srv/big.bin", big, "error", { spawnImpl: flood.spawn, maxBytes: 1000 });
  assert.equal(over.outcome, "error");
  assert.match(over.error, /larger than/);
  assert.ok(!fs.existsSync(big));
});
