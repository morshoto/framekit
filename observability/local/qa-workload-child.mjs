import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { forwardConnections, listen } from "./qa-network.mjs";
import { runWorkload } from "./qa-workload.mjs";

const exec = promisify(execFile);
const options = JSON.parse(process.argv[2]);
let relay;
try {
  if (options.bridgePath) {
    relay = forwardConnections({ path: options.bridgePath });
    await listen(relay.server, { host: "127.0.0.1", port: options.relayPort });
  }
  // No network preload is present in this subprocess. The host is listening on the forbidden port.
  const probe = await exec(process.execPath, ["--input-type=module", "-e", `
    import { connect } from "node:net";
    const socket = connect({ host: "127.0.0.1", port: Number(process.argv[1]) });
    socket.on("connect", () => { socket.destroy(); process.exitCode = 1; });
    socket.on("error", ({ code }) => console.log(code));
  `, String(options.forbiddenPort)], { timeout: 3000 });
  const blockedCode = probe.stdout.trim();
  assert.match(blockedCode, /^(?:EPERM|EACCES|ECONNREFUSED)$/);
  // Keep the additional inspection and malformed edit out of timed package trials.
  const result = await runWorkload({ ...options, checkRejection: true });
  console.log(JSON.stringify({ ...result, subprocessEgressBlocked: blockedCode }));
} finally {
  await relay?.close();
}
