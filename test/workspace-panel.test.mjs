// The Remote Workspace panel: structured listing, preview, mkdir, remote SSH
// terminal, chunked browser uploads, /remote cd auto-sync, and the Pi Web card.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  parseStructuredList,
  remoteBase64PreviewCommand,
  remoteMkdirCommand,
  remotePreviewCommand,
  remoteShellCommand,
  remoteStructuredListCommand,
} = await jiti.import("../src/transfer.ts");
const { RemoteTerminalSession, cleanTerminalText } = await jiti.import("../src/terminal.ts");
const { WorkspacePanelController, WorkspaceTuiComponent } = await jiti.import("../src/workspace-panel.ts");

test("structured listing parses both python3 JSON and POSIX TSV fallback", () => {
  const cmd = remoteStructuredListCommand("/srv/work", 100);
  assert.ok(cmd.includes("python3"));
  assert.ok(cmd.includes("/srv/work"));

  const json = parseStructuredList(JSON.stringify({
    entries: [
      ["src", "d", 0, 1700000000],
      ["train.csv", "f", 4096, 1700000001],
      ["link", "l", 0, 1700000002],
    ],
    total: 5,
  }));
  assert.equal(json.total, 5);
  assert.deepEqual(json.entries.map((e) => [e.name, e.type, e.size]), [
    ["src", "d", 0],
    ["train.csv", "f", 4096],
    ["link", "l", 0],
  ]);

  const tsv = parseStructuredList("f\tnotes.md\nd\tdata\nl\tref\n");
  assert.equal(tsv.total, 3);
  assert.deepEqual(tsv.entries.map((e) => [e.name, e.type]), [
    ["data", "d"],
    ["notes.md", "f"],
    ["ref", "l"],
  ]);
});

test("preview, mkdir, and shell commands quote paths and refuse traversal", () => {
  assert.ok(remotePreviewCommand("/srv/work/a b.txt", 1024).includes("head -c 1024 -- '/srv/work/a b.txt'"));
  assert.equal(remotePreviewCommand("/srv/work/../etc/passwd"), null);

  assert.ok(remoteBase64PreviewCommand("/srv/work/img.png", 2048).includes("base64 /srv/work/img.png"));
  assert.equal(remoteBase64PreviewCommand("/srv/work/../img.png"), null);

  assert.ok(remoteMkdirCommand("/srv/work", "sub/dir").includes('mkdir "$d"'));
  assert.equal(remoteMkdirCommand("/srv/work", "../escape"), null);

  assert.equal(remoteShellCommand("/srv/my repo"), `cd '/srv/my repo' 2>/dev/null || true; exec "\${SHELL:-/bin/sh}"`);
});

test("terminal strips ANSI escapes and runs ssh -tt in the remote project folder", () => {
  assert.equal(cleanTerminalText("\x1b[?2004h\x1b[32mok\x1b[0m\r\nline2\r"), "ok\nline2");

  const seen = { argv: [], written: "", killed: false };
  const fakeSpawn = (_cmd, argv) => {
    seen.argv = argv;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on("data", (chunk) => {
      seen.written += chunk.toString("utf8");
    });
    child.kill = () => {
      seen.killed = true;
    };
    setImmediate(() => {
      child.stdout.write("\x1b[32m(base) user@box:/srv/repo$\x1b[0m ");
    });
    return child;
  };

  let changes = 0;
  const term = new RemoteTerminalSession(() => {
    changes += 1;
  }, fakeSpawn);
  const target = { endpoint: "user@box:22", command: "ssh user@box", cwd: "/srv/repo", argv: ["ssh", "user@box"] };
  term.start(target, "/srv/repo");

  assert.ok(seen.argv.includes("-tt"), "forces remote PTY");
  assert.ok(seen.argv.includes("BatchMode=yes"));
  assert.ok(seen.argv[seen.argv.length - 1].includes("cd /srv/repo"));

  term.cd("/srv/other repo");
  assert.equal(seen.written, "cd '/srv/other repo'\n");
  term.clear();
  assert.equal(term.snapshot().output, "");
  term.stop();
  assert.equal(seen.killed, true);
  assert.equal(term.snapshot().status, "closed");
  assert.ok(changes >= 2);
});

test("web/workspace.ts is a valid self-contained Pi Web ADR 0008 module", () => {
  const cardPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../web/workspace.ts");
  const source = fs.readFileSync(cardPath, "utf8");
  assert.ok(!/^\s*import\s+/m.test(source), "no imports (loaded from a blob URL in a sandboxed frame)");
  assert.ok(!/\(\?<[=!]/.test(source), "no RegExp lookbehind (Safari 16.2 safe)");
  const stripped = module.stripTypeScriptTypes(source, { mode: "strip" });
  // Must parse as plain JS once `export default` is removed.
  assert.doesNotThrow(() => new Function(stripped.replace(/export\s+default\s+/, "")));
});

test("WorkspacePanelController tracks /remote cd, chunked upload refusals, tell-agent, and TUI title", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-panel-test-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = base;
  fs.writeFileSync(
    path.join(base, "ssh-remote-config.json"),
    JSON.stringify({ endpoints: { "user@box:22": { sshCommand: "ssh user@box" } } }),
  );

  const sentMessages = [];
  const userMessages = [];
  const fakePi = {
    sendMessage: (msg, opts) => sentMessages.push({ msg, opts }),
    sendUserMessage: async (content, opts) => {
      userMessages.push({ content, opts });
    },
  };
  let entries = [
    {
      type: "custom",
      customType: "pi-ssh-remote-state",
      id: "e1",
      parentId: null,
      timestamp: "2026-12-06T00:00:00.000Z",
      data: { version: 1, connected: true, command: "ssh user@box", cwd: "/srv/repo1", routeRemoteTools: true },
    },
  ];
  const fakeCtx = () => ({
    cwd: base,
    sessionManager: { getBranch: () => entries },
  });

  const controller = new WorkspacePanelController(fakePi, fakeCtx, () => {}, "files");
  try {
    assert.equal(controller.state().connected, true);
    assert.equal(controller.state().remoteCwd, "/srv/repo1");
    assert.equal(controller.state().currentDir, "/srv/repo1");

    // First line of TUI component names Pi Web's right-panel tab.
    const theme = { bold: (s) => s, fg: (_c, s) => s };
    const tui = new WorkspaceTuiComponent(controller, theme, () => {});
    assert.equal(tui.render()[0], "SSH Workspace");

    // Path traversal in chunked upload is refused immediately.
    controller.handleMessage({
      type: "upload-start",
      id: "u1",
      relativePath: "../escape.txt",
      size: 5,
      strategy: "error",
    });
    assert.equal(controller.state().uploadAck?.done, true);
    assert.equal(controller.state().uploadAck?.outcome, "error");

    // Tell agent accepts absolute server paths and refuses `..` traversal.
    controller.handleMessage({
      type: "tell-agent",
      paths: ["/srv/repo1/data.csv", "/srv/repo1/../etc/passwd"],
      triggerTurn: false,
    });
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].msg.content.includes("/srv/repo1/data.csv"));
    assert.ok(!sentMessages[0].msg.content.includes("etc/passwd"));

    // Right-click "Set as Pi root" invokes pi-ssh-remote's own `/remote cd`.
    controller.handleMessage({ type: "set-root", dir: "/data/my project" });
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0].content, "/remote cd '/data/my project'");
    assert.equal(userMessages[0].opts?.expandPromptTemplates, true);

    // Simulating `/remote cd /srv/repo2`: syncFromSession updates currentDir.
    entries = [
      ...entries,
      {
        type: "custom",
        customType: "pi-ssh-remote-state",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-12-06T00:01:00.000Z",
        data: { version: 1, connected: true, command: "ssh user@box", cwd: "/srv/repo2", routeRemoteTools: true },
      },
    ];
    controller.syncFromSession(false);
    assert.equal(controller.state().remoteCwd, "/srv/repo2");
    assert.equal(controller.state().currentDir, "/srv/repo2");

    // Disconnecting clears connected state cleanly.
    entries = [
      ...entries,
      {
        type: "custom",
        customType: "pi-ssh-remote-state",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-12-06T00:02:00.000Z",
        data: { version: 1, connected: false },
      },
    ];
    controller.syncFromSession(false);
    assert.equal(controller.state().connected, false);
  } finally {
    controller.dispose();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("two-hop browser -> server -> SSH chunked upload reassembles bytes and cleans temp file", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-relay-test-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = base;
  fs.writeFileSync(
    path.join(base, "ssh-remote-config.json"),
    JSON.stringify({ endpoints: { "user@box:22": { sshCommand: "ssh user@box" } } }),
  );

  const pushed = [];
  const fakePush = async (target, remotePath, localTempFile, strategy) => {
    const bytes = fs.readFileSync(localTempFile);
    pushed.push({ endpoint: target.endpoint, remotePath, strategy, bytes, tempFile: localTempFile });
    return { outcome: "ok" };
  };

  const entries = [
    {
      type: "custom",
      customType: "pi-ssh-remote-state",
      id: "e1",
      parentId: null,
      timestamp: "2026-12-06T00:00:00.000Z",
      data: { version: 1, connected: true, command: "ssh user@box", cwd: "/srv/repo", routeRemoteTools: true },
    },
  ];
  const controller = new WorkspacePanelController(
    { sendMessage: () => {} },
    () => ({ cwd: base, sessionManager: { getBranch: () => entries } }),
    () => {},
    "files",
    fakePush,
  );

  try {
    const payload = Buffer.from("chunk-one|chunk-two|\x00\xffbinary");
    const part1 = payload.subarray(0, 10);
    const part2 = payload.subarray(10);

    controller.handleMessage({
      type: "upload-start",
      id: "u-relay",
      relativePath: "sub/data.bin",
      size: payload.length,
      strategy: "overwrite",
    });
    assert.equal(controller.state().uploadAck?.nextIndex, 0);
    assert.equal(controller.state().uploadAck?.phase, "receiving");

    controller.handleMessage({
      type: "upload-chunk",
      id: "u-relay",
      index: 0,
      data: part1.toString("base64"),
    });
    assert.equal(controller.state().uploadAck?.nextIndex, 1);

    controller.handleMessage({
      type: "upload-chunk",
      id: "u-relay",
      index: 1,
      data: part2.toString("base64"),
    });
    assert.equal(controller.state().uploadAck?.nextIndex, 2);

    controller.handleMessage({ type: "upload-end", id: "u-relay" });
    // Wait for async finishUpload to settle.
    for (let i = 0; i < 40 && !controller.state().uploadAck?.done; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].remotePath, "/srv/repo/sub/data.bin");
    assert.equal(pushed[0].strategy, "overwrite");
    assert.deepEqual(pushed[0].bytes, payload);
    assert.equal(fs.existsSync(pushed[0].tempFile), false, "temp relay file cleaned up");
    assert.equal(controller.state().uploadAck?.done, true);
    assert.equal(controller.state().uploadAck?.outcome, "ok");
    assert.equal(controller.state().uploadAck?.remotePath, "/srv/repo/sub/data.bin");
  } finally {
    controller.dispose();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
