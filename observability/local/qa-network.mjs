import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const child = fileURLToPath(new URL("qa-workload-child.mjs", import.meta.url));

export function forwardConnections(target) {
  const sockets = new Set();
  const server = createServer((source) => {
    const destination = connect(target);
    for (const [socket, peer] of [[source, destination], [destination, source]]) {
      sockets.add(socket);
      socket.on("error", () => peer.destroy());
      socket.once("close", () => { sockets.delete(socket); peer.destroy(); });
    }
    source.pipe(destination).pipe(source);
  });
  return {
    server,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    }),
  };
}

export function listen(server, address) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => { server.off("error", reject); resolve(); });
  });
}

export async function execIsolated(command, args, { env, cwd, timeout = 180_000, relayPort }) {
  if (process.platform === "darwin") {
    const access = relayPort ? ` (allow network-outbound (remote tcp "localhost:${relayPort}"))` : "";
    return exec("/usr/bin/sandbox-exec", ["-p", `(version 1) (allow default) (deny network*)${access}`,
      command, ...args], { env, cwd, timeout });
  }
  assert.equal(process.platform, "linux", "Observability QA requires Linux or macOS network isolation");
  const unshare = ["unshare", "--net", "--", "/bin/sh", "-ec", [
    "ip link set lo up",
    'uid="$1"; gid="$2"; shift 2',
    'exec setpriv --reuid "$uid" --regid "$gid" --clear-groups --no-new-privs -- "$@"',
  ].join("\n"), "framekit-qa", String(process.getuid()), String(process.getgid()), "/usr/bin/env", "-i",
  ...Object.entries(env).map(([key, value]) => `${key}=${value}`), command, ...args];
  const [bin, ...parameters] = process.getuid() === 0 ? unshare : ["sudo", "-n", ...unshare];
  return exec(bin, parameters, { cwd, timeout, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } });
}

export async function runIsolatedWorkload(options) {
  const { launch, scratch, relayPort, canary, mode, fault, relayOnly } = options;
  let reachedOutside = false;
  const negativeControl = createServer((socket) => {
    reachedOutside = true;
    socket.destroy();
  });
  await listen(negativeControl, { host: "127.0.0.1", port: 0 });
  const forbiddenPort = negativeControl.address().port;
  let relay;
  let bridgeDirectory;
  let bridgePath;
  try {
    if (process.platform === "linux") {
      // The namespace has loopback only. A private Unix socket carries this one relay across its boundary.
      bridgeDirectory = await mkdtemp("/tmp/framekit-qa-relay-");
      bridgePath = join(bridgeDirectory, "otlp.sock");
      relay = forwardConnections({ host: "127.0.0.1", port: relayPort });
      await listen(relay.server, bridgePath);
    }
    const env = { PATH: process.env.PATH ?? "", HOME: scratch, TMPDIR: scratch };
    const args = [child, JSON.stringify({ launch, scratch, relayPort, canary, mode, fault, bridgePath, forbiddenPort, relayOnly })];
    const { stdout } = await execIsolated(process.execPath, args, { env, relayPort, cwd: scratch });
    assert.equal(reachedOutside, false, "A workload subprocess reached the unapproved endpoint");
    return JSON.parse(stdout);
  } finally {
    await relay?.close();
    if (bridgeDirectory) await rm(bridgeDirectory, { recursive: true, force: true });
    await new Promise((resolve) => negativeControl.close(resolve));
  }
}
