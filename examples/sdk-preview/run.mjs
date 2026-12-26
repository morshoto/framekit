// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connect, manifest } from "./plugin.js";

const [launcher, version = "1"] = process.argv.slice(2);
if (!launcher) throw new Error("Pass the absolute path to bin/framekit.mjs");
const home = await mkdtemp(join(tmpdir(), "framekit-demo-"));
const client = new Client({ name: manifest.id, version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  cwd: dirname(dirname(launcher)),
  args: [launcher, "mcp", "--headless"],
  env: { HOME: home, FRAMEKIT_STATE_DIR: join(home, "state"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_AUTO_CONNECT: "0" },
});

async function project(action, args) {
  const result = await client.callTool({ name: "headless.project." + action, arguments: args });
  const text = result.content.find(entry => entry.type === "text")?.text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text).timeline;
}

try {
  await client.connect(transport);
  // Negotiate before even creating the disposable synthetic project.
  const preview = await connect(client, Number(version));
  const projectId = "demo";
  const sequenceId = "main";
  await project("create", { timeline: {
    schemaVersion: 1, project: { id: projectId, name: "Demo" }, resources: [],
    revision: { id: "initial", sequence: 0, timestamp: "2026-01-01T00:00:00Z" },
    sequence: {
      id: sequenceId, name: "Main", durationTime: { value: "0", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [],
    },
  } });
  const initial = await project("inspect", { projectId });
  const result = await preview({ projectId, sequenceId, expectedRevision: initial.revision });
  assert.deepEqual(result.before.timeline, initial);
  assert.equal(result.after.timeline.sequence.titles[0].text, "Hello Framekit");
  assert.deepEqual(await project("inspect", { projectId }), initial);
  console.log("Preview verified. Project unchanged.");
} finally {
  try { await client.close(); } finally { await rm(home, { recursive: true, force: true }); }
}
