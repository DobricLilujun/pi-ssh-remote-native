// What pi is handed when the package loads: the tool, the commands, the schema,
// and the one reminder. No pi runtime — a stand-in that records registrations.

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);

/** A fresh load per case: registration belongs to a load, as pi's does. */
async function load() {
  const module = await jiti.import("../src/index.ts");
  const tools = [];
  const commands = [];
  const handlers = {};
  module.default({
    registerTool: (tool) => tools.push(tool),
    registerCommand: (name, definition) => commands.push({ name, definition }),
    on: (name, handler) => {
      handlers[name] = handler;
    },
  });
  return { tools, commands, handlers };
}

/** A stand-in for what a running session gives an extension. */
function sessionContext(entries, notices) {
  return {
    cwd: "/work",
    sessionManager: { getBranch: () => entries },
    ui: { notify: (text, level) => notices.push([level, text]) },
  };
}

const connected = {
  type: "custom",
  customType: "pi-ssh-remote-state",
  id: "e",
  parentId: null,
  timestamp: "2026-12-05T00:00:00.000Z",
  data: { version: 1, connected: true, command: "ssh a@b", cwd: "/srv/work", routeRemoteTools: true },
};

test("the package registers one tool and five commands, named as documented", async () => {
  const { tools, commands } = await load();
  assert.deepEqual(tools.map((tool) => tool.name), ["remote_files"]);
  assert.deepEqual(
    commands.map((command) => command.name),
    ["ssh-workspace", "ssh-terminal", "ssh-push", "ssh-pull", "ssh-files"],
  );
  assert.ok(commands.every((command) => typeof command.definition.description === "string" && command.definition.description.length > 0));
});

test("the tool's schema is built, and its names match what the README promises", async () => {
  const { tools } = await load();
  const [remoteFiles] = tools;
  assert.equal(remoteFiles.name, "remote_files");
  assert.ok(remoteFiles.description.includes("pi-ssh-remote"), "the description says what it depends on");
  assert.ok(remoteFiles.promptGuidelines.every((line) => line.includes("remote_files")), "every guideline names its tool");
  const properties = remoteFiles.parameters.properties;
  assert.deepEqual(Object.keys(properties), ["action", "paths", "to", "strategy", "maxFileBytes"]);
  assert.deepEqual(properties.action.enum, ["push", "pull", "check", "ls"]);
  assert.deepEqual(properties.strategy.enum, ["error", "overwrite", "skip"]);
});

test("a session that works elsewhere is told about the commands, once, and a local one is not", async () => {
  const { handlers } = await load();
  const notices = [];
  handlers.session_start({}, sessionContext([], notices));
  assert.deepEqual(notices, [], "a session working on this machine gets no reminder");

  handlers.session_start({}, sessionContext([connected], notices));
  assert.equal(notices.length, 1);
  assert.match(notices[0][1], /a@b:\/srv\/work/, "it says where the session works");
  assert.match(notices[0][1], /\/ssh-workspace/, "and what to use for it");

  // A session that has disconnected is a local workspace: nothing to say.
  const off = { ...connected, data: { version: 1, connected: false } };
  handlers.session_start({}, sessionContext([connected, off], notices));
  assert.equal(notices.length, 1, "the newest record decides");
});
