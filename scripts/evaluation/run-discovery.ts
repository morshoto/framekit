import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { compareSelection, probes, scoreSavedSessions, tasks, thresholds } from "./discovery.js";

const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function capture(root: string) {
  const identity = await read(join(root, "dist-package/apps/mcp-server/src/build-identity.json"));
  const home = await mkdtemp(join(tmpdir(), "fk-discovery-"));
  let nativeConnections = 0;
  const socket = join(home, "canary.sock");
  const sentinel = createServer(connection => { nativeConnections++; connection.destroy(); });
  const client = new Client({ name: "framekit-discovery", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, "bin/framekit.mjs"), "mcp", "--headless"], cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, FRAMEKIT_STATE_DIR: join(home, "state"),
      FRAMEKIT_TELEMETRY_MODE: "off", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_FINAL_CUT_SOCKET: socket, FRAMEKIT_FINAL_CUT_EXISTING_SOCKET_ONLY: "1" },
  });
  try {
    sentinel.listen(socket);
    await once(sentinel, "listening");
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = new Set(tools.map(t => t.name));
    for (const name of [...tasks.flatMap(t => t.paths.flat()), ...probes]) assert.ok(names.has(name), name);
    const instructions = client.getInstructions();
    async function call(name: string, args: Record<string, unknown>, expectedError?: string) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), Boolean(expectedError), name);
      assert.ok(Array.isArray(result.content));
      const data = JSON.parse(result.content[0].text);
      if (expectedError) assert.equal(data.code, expectedError);
      return { data, guidance: result._meta?.["framekit/recovery"] ?? null };
    }
    const projectId = "discovery", sequenceId = "main", zero = { value: "0", timescale: "1" };
    const { data: route } = await call("editing.route", { operation: "timeline.edit", path: "headless", editType: "insert-occurrence" });
    assert.equal(route.selectedPath, "headless");
    const { data: created } = await call("headless.project.create", { timeline: {
      schemaVersion: 1, project: { id: projectId, name: "Discovery" },
      sequence: { id: sequenceId, name: "Main", durationTime: zero, frameDuration: { value: "1", timescale: "30" },
        occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
      resources: [], revision: { id: "initial", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
    } });
    const sourcePath = join(home, "source.mp4");
    await promisify(execFile)("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=30:d=1",
      "-c:v", "libx264", "-threads", "1", sourcePath]);
    const sourceDigest = digest(await readFile(sourcePath));
    const { data: registered } = await call("headless.media.register", { projectId, sourcePath, expectedRevision: created.timeline.revision });
    const before = registered.project.timeline;
    const { data: preview } = await call("headless.edit.approved-preview", { projectId, sequenceId,
      expectedRevision: before.revision, operations: [{ type: "insert-occurrence", occurrence: {
        id: "clip", name: "Clip", mediaId: registered.resource.id, startTime: zero, sourceStartTime: zero,
        durationTime: { value: "1", timescale: "1" }, track: 0, role: "video",
      } }] });
    const negative = [
      await call("headless.edit.approved-execute", { projectId, sequenceId, previewToken: preview.previewToken, approved: false }, "INPUT_INVALID"),
      await call("headless.edit.approved-execute", { projectId, sequenceId, previewToken: "unknown", approved: true }, "HEADLESS_EDIT_PREVIEW_INVALID"),
      await call("speech.analyze", { projectId, mediaId: "unknown" }, "MEDIA_NOT_REGISTERED"),
    ];
    assert.deepEqual((await call("headless.project.open", { projectId })).data.timeline, before);
    assert.equal(digest(await readFile(sourcePath)), sourceDigest);
    await client.close();
    assert.equal(nativeConnections, 0);
    return { schemaVersion: 1, identity, tasks, probes, thresholds, instructions, tools, workflow: route.workflow,
      controls: { sourceDigest, nativeConnections, unchangedTimeline: true, negative: negative.map(({ data, guidance }) => ({ code: data.code, guidance })) } };
  } finally {
    await client.close();
    await transport.close();
    sentinel.close();
    await rm(home, { recursive: true, force: true });
  }
}

const [command, first, second] = process.argv.slice(2);
if (command === "capture" && first) console.log(JSON.stringify(await capture(resolve(first)), null, 2));
else if (first && (command === "replay" || (command === "compare" && second))) {
  const report = command === "replay" ? await scoreSavedSessions(first) : compareSelection(await read(first), await read(second!));
  console.log(JSON.stringify(report, null, 2));
  if (!report.candidate.passed) process.exitCode = 1;
} else throw new Error("Use capture INSTALLED_PACKAGE_ROOT, compare BASELINE_TRACE.json CANDIDATE_TRACE.json or replay SESSION_DIR");
