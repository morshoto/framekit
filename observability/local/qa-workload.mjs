import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { verifyArtifactFacts } from "./qa-evidence.mjs";

const exec = promisify(execFile);
const preload = fileURLToPath(new URL("qa-mcp-preload.mjs", import.meta.url));
const zero = { value: "0", timescale: "1" };
const second = { value: "1", timescale: "1" };
const frame = { value: "1", timescale: "30" };
const projectId = "observability-qa-project";
const sequenceId = "observability-qa-sequence";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function verifyRejectedEdit(call, target, canary, sourceDigest) {
  const inspect = () => call("headless.project.inspect", { projectId: target.projectId });
  const before = await inspect();
  const source = await sourceDigest();
  await call("headless.edit.execute", { ...target, operations: { type: canary } }, "INPUT_INVALID");
  // Do not include project contents or source paths in assertion output.
  assert.ok(isDeepStrictEqual(await inspect(), before), "Rejected edit changed project");
  assert.ok(await sourceDigest() === source, "Rejected edit changed source");
  return { code: "INPUT_INVALID", projectUnchanged: true, sourceUnchanged: true };
}

export async function exerciseHeadless(client, env, directory, canary, observe, scenarios) {
  async function call(name, args, errorCode) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    assert.equal(Boolean(result.isError), Boolean(errorCode), `Unexpected result from ${name}`);
    const payload = JSON.parse(result.content[0].text);
    if (errorCode) assert.equal(payload.code, errorCode, name);
    return payload;
  }
  const mediaPath = join(directory, `${canary}.mp4`);
  const outputPath = join(directory, "render.mp4");
  const xmlPath = join(directory, "export.fcpxml");
  const ffmpeg = (args, options) => exec("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
    env, timeout: 20_000, ...options,
  });
  await ffmpeg(["-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=2", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", mediaPath]);
  const sourceHash = digest(await readFile(mediaPath));
  const durationStart = performance.now();
  if (!observe) await call("speech.analyze", { mediaId: { canary } }, "INPUT_INVALID");
  const { timeline } = await call("headless.project.create", { timeline: {
    schemaVersion: 1, project: { id: projectId, name: canary },
    sequence: {
      id: sequenceId, name: "Synthetic sequence", durationTime: zero, frameDuration: frame,
      occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [],
    },
    resources: [], revision: { id: "initial", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
  } });
  const media = await call("headless.media.register", {
    projectId, sourcePath: mediaPath, expectedRevision: timeline.revision,
  });
  const edit = await call("headless.edit.execute", {
    projectId, sequenceId, expectedRevision: media.project.timeline.revision,
    operations: [{ type: "insert-occurrence", occurrence: {
      id: "synthetic-clip", name: canary, mediaId: media.resource.id,
      startTime: zero, durationTime: second, sourceStartTime: zero, track: 0, role: "video",
    } }],
  });
  const expectedRevision = edit.after.timeline.revision;
  assert.notEqual(expectedRevision.id, media.project.timeline.revision.id);
  assert.equal(edit.after.timeline.sequence.occurrences.length, 1);
  const target = { projectId, sequenceId, expectedRevision };
  const rejectedEdit = scenarios.checkRejection
    ? await verifyRejectedEdit(call, target, canary, async () => digest(await readFile(mediaPath)))
    : undefined;
  if (scenarios.inspect) {
    await observe("inspect", async () => {
      const inspected = await call("headless.project.inspect", { projectId });
      assert.deepEqual(inspected.timeline.revision, expectedRevision);
      assert.equal(inspected.timeline.sequence.id, sequenceId);
    });
  }
  if (!scenarios.render) return {};
  const renderAction = async () => {
    const render = await call("headless.render", {
      ...target, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    });
    assert.equal(render.status, "passed");
  };
  if (observe) await observe("render", renderAction);
  else await renderAction();
  const xml = await call("headless.fcpxml.export", { ...target, outputPath: xmlPath, target: {
    provider: "final-cut", libraryUid: "synthetic-library", eventUid: "synthetic-event",
    projectUid: "synthetic-project", sequenceUid: "synthetic-sequence", materialization: "versioned",
  } });
  assert.equal(xml.artifact.verified, true);
  const durationMs = performance.now() - durationStart;

  const [probe, decoded, audio, exportBytes, renderBytes, finalSource] = await Promise.all([
    exec("ffprobe", ["-v", "error", "-count_frames", "-show_entries",
      "stream=codec_type,width,height,nb_read_frames,duration,avg_frame_rate", "-of", "json", outputPath], { env, timeout: 20_000 }),
    ffmpeg(["-ss", "0.5", "-i", outputPath, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24",
      "-threads", "1", "-f", "rawvideo", "pipe:1"], { encoding: "buffer" }),
    ffmpeg(["-ss", "0.1", "-i", outputPath, "-map", "0:a:0", "-t", "0.8", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
      { encoding: "buffer" }),
    readFile(xmlPath), readFile(outputPath), readFile(mediaPath),
  ]);
  assert.equal(digest(finalSource), sourceHash, "Synthetic source changed");
  const facts = verifyArtifactFacts({
    probe: JSON.parse(probe.stdout), rgb: decoded.stdout, pcm: audio.stdout, xml: exportBytes.toString("utf8"),
    sourceUrl: pathToFileURL(mediaPath).href,
  });
  return { durationMs, rejectedEdit, artifact: { ...facts, sourceSha256: sourceHash,
    renderSha256: digest(renderBytes), fcpxmlSha256: digest(exportBytes) } };
}

async function assertReady(client) {
  const response = await client.callTool({ name: "connection.status", arguments: {} }, undefined, { timeout: 5_000 });
  assert.equal(Boolean(response.isError), false, "MCP connection status failed");
  assert.equal(JSON.parse(response.content[0].text).state, "ready");
  return { ready: true };
}

export async function runWorkload({ launch, scratch, mode, relayPort, canary, fault, relayOnly, observe, selectScenarios,
  initializeMs = 15_000, onResources, checkRejection = false }) {
  const directory = await mkdtemp(join(scratch, "mcp-"));
  const resourcePath = join(directory, "resources.json");
  const env = {
    PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory,
    XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, XDG_STATE_HOME: directory,
    XDG_DATA_HOME: directory, FRAMEKIT_STATE_DIR: join(directory, "state"),
    FRAMEKIT_EDITOR: "headless", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_TELEMETRY_MODE: mode, FRAMEKIT_TELEMETRY_OTLP_ENDPOINT: `http://127.0.0.1:${relayPort}/v1/metrics`,
    FRAMEKIT_QA_RESOURCES: resourcePath,
    ...(onResources ? { FRAMEKIT_QA_TRIAL: "1" } : {}),
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
  };
  const client = new Client({ name: "framekit-observability-qa", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", preload, ...launch.args], cwd: directory, env, stderr: "pipe",
  });
  transport.stderr.resume();
  // Initialization failures trigger an asynchronous close inside the SDK.
  const closed = new Promise(resolve => { client.onclose = resolve; });
  try {
    let result;
    let resources;
    try {
      const connect = () => client.connect(transport, { timeout: initializeMs });
      const measurement = observe && ((name, action) => observe(name, action, () => transport.pid));
      let scenarios = { inspect: false, render: true, checkRejection };
      if (measurement) {
        const tools = await measurement("initialize", async () => {
          await connect();
          const { tools } = await client.listTools(undefined, { timeout: 10_000 });
          assert.ok(tools.some(tool => tool.name === "connection.status"), "Packaged MCP tool discovery failed");
          return tools;
        });
        scenarios = selectScenarios(tools.map(tool => tool.name));
      } else {
        await connect();
      }
      if (relayOnly) result = await assertReady(client);
      else if (scenarios.inspect || scenarios.render) result = await exerciseHeadless(client, env, directory, canary, measurement, scenarios);
      else result = {};
      if (fault) {
        const completed = await fetch(`http://127.0.0.1:${relayPort}/fault`, {
          redirect: "error", signal: AbortSignal.timeout(18_000),
        });
        assert.equal(completed.status, 204, `Expected exporter ${fault}`);
        await assertReady(client);
      }
    } finally {
      await client.close();
      if (onResources) {
        let timer;
        try {
          await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
        } finally {
          clearTimeout(timer);
        }
        // A killed process may never run the exit preload. Preserve the original failure.
        const raw = await readFile(resourcePath, "utf8").catch(() => null);
        if (raw) {
          resources = JSON.parse(raw);
          onResources(resources);
        }
      }
    }
    if (!onResources) resources = JSON.parse(await readFile(resourcePath, "utf8"));
    return { ...result, ...resources };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
