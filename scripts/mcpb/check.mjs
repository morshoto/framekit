import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildBundle, inspectText, verifyDependencyNotices } from "./build.mjs";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const { version, engines, license } = read("package.json");
const home = mkdtempSync(join(tmpdir(), "framekit mcpb "));
const install = join(home, "extension");
const media = join(home, "untouched.mov");
try {
  for (const forbidden of ["/Users/example/key", "/home/example/private", "ghp_" + "x".repeat(36),
    "-----BEGIN PRIVATE KEY-----", "AWS_SECRET_ACCESS_KEY=example", "\0ELF"]) {
    assert.throws(() => inspectText(forbidden), /Unsafe/);
  }
  const { archive, inputs } = await buildBundle(resolve(process.argv[2] ?? "artifacts/mcpb"));
  const { archive: repeat } = await buildBundle(home);
  const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  assert.equal(digest(archive), digest(repeat));
  assert.equal(readFileSync(archive + ".sha256", "utf8"), digest(archive) + "  " + basename(archive) + "\n");
  const names = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(names, ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "manifest.json", "server/build-identity.json",
    "server/main.mjs", "server/package.json"]);
  execFileSync("python3", ["-m", "zipfile", "-e", archive, install]);
  for (const name of names) inspectText(readFileSync(join(install, name), "utf8"));
  for (const name of ["LICENSE", "NOTICE"]) assert.equal(digest(join(install, name)), digest(name));
  verifyDependencyNotices(inputs, readFileSync(join(install, "THIRD-PARTY-NOTICES.txt"), "utf8"));
  const manifest = read(join(install, "manifest.json"));
  assert.equal(manifest.manifest_version, "0.3");
  assert.equal(manifest.version, version);
  assert.ok(license && manifest.license === license, "MCPB: missing or stale manifest license");
  assert.equal(read(join(install, "server/package.json")).license, license, "MCPB: server license");
  const source = read(join(install, "server/build-identity.json")).commit;
  assert.equal(manifest.homepage, "https://github.com/morshoto/framekit/tree/" + source, "MCPB: source revision");
  assert.deepEqual(manifest.compatibility, { platforms: ["darwin"], runtimes: engines });
  assert.match(manifest.description, /local files/);
  assert.equal(manifest.tools_generated, true);
  assert.equal(manifest.server.type, "node");
  const { command, args, env } = manifest.server.mcp_config;
  assert.equal(command, "node");
  assert.deepEqual(args, ["${__dirname}/" + manifest.server.entry_point]);
  assert.deepEqual(env, {
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_AUTO_CONNECT: "0",
  });
  assert.equal(read(join(install, "server/build-identity.json")).commit,
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  writeFileSync(media, "sentinel");
  const client = new Client({ name: "mcpb-check", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: args.map(arg => arg.replace("${__dirname}", install)),
    cwd: home, env: { HOME: home, PATH: home, ...env }, stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr.on("data", data => { diagnostics += data; });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().version, version);
    const commit = read(join(install, "server/build-identity.json")).commit;
    assert.equal(client.getServerVersion().websiteUrl, "https://github.com/morshoto/framekit/tree/" + commit);
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === "connection.status"));
    const sample = await client.callTool({ name: "connection.status", arguments: {} });
    assert.ok(!sample.isError);
    const status = JSON.parse(sample.content[0].text);
    assert.equal(status.state, "disconnected");
    assert.match(diagnostics, /Install FFmpeg.*ffprobe/);
    console.log({ version, node: process.version, tools: tools.length, state: status.state });
  } catch (error) {
    console.error(diagnostics);
    throw error;
  } finally {
    await client.close();
  }
  rmSync(install, { recursive: true });
  assert.equal(readFileSync(media, "utf8"), "sentinel");
} finally {
  rmSync(home, { recursive: true, force: true });
}
