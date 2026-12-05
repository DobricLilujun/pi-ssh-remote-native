// A manual check against a host you choose, because the unit tests stand in for
// `ssh` and cannot prove the real thing: that the far commands run, that bytes
// arrive unchanged, and that the refusals are the far machine's answer and not
// this side's opinion.
//
//   node scripts/live-check.mjs "user@host:22" [remote scratch dir]
//
// Everything it writes is under one scratch directory, which it removes at the
// end. It never touches an endpoint that is not in pi-ssh-remote's saved list.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(new URL(".", import.meta.url).pathname);
const {
  decideRemoteWorkspace,
  joinRemote,
  readSshRemoteConfig,
  resolveSshTarget,
  pullRemoteFile,
  pushLocalFile,
  remoteInspectCommand,
  remoteListCommand,
  parseRemoteInspection,
  runOverSsh,
} = await jiti.import("../src/transfer.ts");

const endpointKey = process.argv[2];
if (!endpointKey) {
  console.error('usage: node scripts/live-check.mjs "<endpoint key>"');
  process.exit(2);
}

const sessionCwd = fs.mkdtempSync(path.join(os.tmpdir(), "native-live-local-"));
const stamp = Date.now();
const remoteCwd = `~/pi-ssh-native-check-${stamp}`;
const command = (() => {
  const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "ssh-remote-config.json"), "utf8"));
  const entry = config.endpoints?.[endpointKey];
  if (!entry?.sshCommand) throw new Error(`No saved sshCommand for ${endpointKey}`);
  return entry.sshCommand;
})();

// The same entry `pi-ssh-remote` writes, so the decision path under test is the
// one the tool and the commands use.
const entries = [
  { type: "custom", customType: "pi-ssh-remote-state", id: "e", parentId: null, timestamp: new Date().toISOString(), data: { version: 1, connected: true, command, cwd: remoteCwd, routeRemoteTools: true } },
];

fs.mkdirSync(path.join(sessionCwd, "data", "runs"), { recursive: true });
fs.writeFileSync(path.join(sessionCwd, "notes.md"), "# notes\nlive check\n");
fs.writeFileSync(path.join(sessionCwd, "data", "runs", "log.txt"), "line one\nline two\n");
fs.writeFileSync(path.join(sessionCwd, "sp ace.bin"), Buffer.from([0, 1, 2, 253, 254, 255]));

// The scratch workspace first, as an absolute path: `pi-ssh-remote` records an
// absolute one too, and a `~` handed to the transfer code is refused on purpose.
const preliminary = resolveSshTarget({ endpoint: endpointKey, command, cwd: remoteCwd }, readSshRemoteConfig());
if ("refusal" in preliminary) {
  console.error("endpoint could not be resolved:", preliminary.refusal);
  process.exit(1);
}
const setup = await runOverSsh(preliminary, `set -u; mkdir -p ${remoteCwd.replace(/^~/, "$HOME")} && cd ${remoteCwd.replace(/^~/, "$HOME")} && pwd`, {});
if (setup.outcome !== "ok") {
  console.error("could not make the scratch workspace:", setup.error);
  process.exit(1);
}
const remoteAbs = setup.stdout.trim().split("\n").pop();
entries[0].data.cwd = remoteAbs;

const decision = decideRemoteWorkspace(entries, sessionCwd);
if (decision.kind !== "remote") {
  console.error("refused:", decision.kind === "refusal" ? decision.reason : "local");
  process.exit(1);
}
const target = decision.workspace.target;
console.log(`endpoint ${target.endpoint}\nremote   ${remoteAbs}\nlocal    ${sessionCwd}\n`);

const step = async (name, promise) => {
  const result = await promise;
  console.log(`${name}: ${JSON.stringify(result)}`);
  return result;
};

await step("ls        ", runOverSsh(target, remoteListCommand(remoteAbs), {}));
for (const local of ["notes.md", "data/runs/log.txt", "sp ace.bin"]) {
  const remote = joinRemote(remoteAbs, local);
  await step(`push ${local}`, pushLocalFile(target, remote, path.join(sessionCwd, local), "error", {}));
}
await step("push again (error)", pushLocalFile(target, joinRemote(remoteAbs, "notes.md"), path.join(sessionCwd, "notes.md"), "error", {}));
await step("push again (skip)", pushLocalFile(target, joinRemote(remoteAbs, "notes.md"), path.join(sessionCwd, "notes.md"), "skip", {}));
await step("push again (overwrite)", pushLocalFile(target, joinRemote(remoteAbs, "notes.md"), path.join(sessionCwd, "notes.md"), "overwrite", {}));
await step("check     ", runOverSsh(target, remoteInspectCommand(remoteAbs, ["notes.md", "data/runs/log.txt", "nope.bin", "data"]), {})).then((run) => {
  console.log("           parsed:", JSON.stringify(parseRemoteInspection(run.stdout, ["notes.md", "data/runs/log.txt", "nope.bin", "data"])));
});
await step("pull log  ", pullRemoteFile(target, joinRemote(remoteAbs, "data/runs/log.txt"), path.join(sessionCwd, "pulled-log.txt"), "error", {}));
console.log("          pulled matches:", fs.readFileSync(path.join(sessionCwd, "pulled-log.txt"), "utf8") === fs.readFileSync(path.join(sessionCwd, "data", "runs", "log.txt"), "utf8"));
await step("pull bin  ", pullRemoteFile(target, joinRemote(remoteAbs, "sp ace.bin"), path.join(sessionCwd, "pulled.bin"), "error", {}));
console.log("          bytes match:", fs.readFileSync(path.join(sessionCwd, "pulled.bin")).equals(fs.readFileSync(path.join(sessionCwd, "sp ace.bin"))));

// A link inside the workspace is refused, and its target stays untouched.
const outside = `/tmp/native-outside-${stamp}`;
const linked = await runOverSsh(target, `set -u; mkdir -p ${remoteAbs}/linkdir ${outside}; ln -s ${outside} ${remoteAbs}/escape; printf original > ${outside}/never.txt; echo made`, {});
console.log("link setup:", JSON.stringify(linked));
await step("push through a link", pushLocalFile(target, `${remoteAbs}/escape/never.txt`, path.join(sessionCwd, "notes.md"), "overwrite", {}));
await step("push into a linked dir", pushLocalFile(target, `${remoteAbs}/escape/deeper/in.txt`, path.join(sessionCwd, "notes.md"), "error", {}));
// What the refusals must have left alone: the link's target still holds exactly
// the bytes it had before, and no folder was made through the link.
const untouched = await runOverSsh(target, `set -u; echo "content=$(cat ${outside}/never.txt 2>/dev/null)"; if [ -e ${outside}/deeper ]; then echo wrote-deeper; fi; if [ -e ${outside}/in.txt ]; then echo wrote-in; fi`, {});
console.log("outside target:", untouched.stdout.trim().replace(/\n/g, "  "));

// A folder push shares one connection: two files, one handshake.
const controlDir = path.join(os.homedir(), ".pi", "agent", "tmp", "ssh-remote-native");
fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
const controlPath = path.join(controlDir, "%C");
for (const local of ["notes.md", "data/runs/log.txt"]) {
  await step(`multiplex push ${local}`, pushLocalFile(target, joinRemote(`${remoteAbs}/multi`, local), path.join(sessionCwd, local), "error", { controlPath }));
}
await step("ls multi  ", runOverSsh(target, remoteListCommand(`${remoteAbs}/multi`), { controlPath }));

const cleanup = await runOverSsh(target, `set -u; rm -rf ${remoteCwd.replace(/^~/, "$HOME")} ${outside}; echo cleaned`, {});
console.log("cleanup:", cleanup.stdout.trim() || cleanup.error);
fs.rmSync(sessionCwd, { recursive: true, force: true });
console.log("\nremote scratch and local copies removed.");
