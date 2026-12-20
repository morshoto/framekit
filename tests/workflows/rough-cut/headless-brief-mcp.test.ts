import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileAsync, emptyTimeline, occurrence, payload, toolErrorText, connectProductionClient, readAudioWindow, toneAmplitude } from "./headless-mcp-fixtures.js";

test("production MCP persists creative brief review across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-brief-stdio-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: { client: Client; transport: StdioClientTransport } | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    connection = await connectProductionClient(here, environment);
    const client = connection.client;
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = created.timeline.project.id;
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision } }));
    const target = { projectId, sequenceId: created.timeline.sequence.id, expectedRevision: registered.project.timeline.revision };
    const brief = { schemaVersion: 1, id: "brief", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
      durationSeconds: { min: 1, max: 2 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: ["intro"], excludedContent: [],
      sourceCoverage: [{ requirement: "intro", sourceId: registered.resource.id, sourceDigest: registered.resource.sourceDigest, start: 0, end: 1 }],
      speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
    const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
    const denied = await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: false } });
    assert.equal(denied.isError, true);
    const accepted = payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
    assert.equal(accepted.record.state, "accepted");
    const planning = payload(await client.callTool({ name: "headless.decision.plan", arguments: {
      projectId, timelineId: target.sequenceId, revision: target.expectedRevision, occurrenceId: "missing-occurrence",
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: -1,
        context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } },
    } }));
    assert.equal(planning.status, "unavailable");
    assert.match(planning.reason, /occurrence/i);
    const revised = payload(await client.callTool({ name: "headless.brief.revise", arguments: { ...target, expectedDigest: draft.record.digest, brief: { ...brief, theme: "changed" } } }));
    assert.equal(revised.record.state, "draft");
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, registered.project.timeline);
    await client.close(); await connection.transport.close();
    connection = await connectProductionClient(here, environment);
    assert.equal(payload(await connection.client.callTool({ name: "headless.brief.inspect", arguments: target })).record.state, "draft");
    await writeFile(join(directory, "fixture-red-440hz.mp4"), "changed");
    const stale = await connection.client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: revised.record.digest, confirmed: true } });
    assert.equal(stale.isError, true);
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production brief verification fails silent and absent output without guessing masked music", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-brief-silent-output-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory]);
    const silentVideo = join(directory, "silent-video.mp4"); const silentMusic = join(directory, "silent-music.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=green:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-an", "-y", silentVideo]);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2", "-c:a", "pcm_s16le", "-y", silentMusic]);
    connection = await connectProductionClient(here, environment); const { client } = connection;
    for (const kind of ["silent", "absent", "masked", "omitted"] as const) {
      const timeline = emptyTimeline(); timeline.project.id = `brief-${kind}`;
      const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline } }));
      const projectId = created.timeline.project.id; const sequenceId = created.timeline.sequence.id;
      const videoPath = kind === "masked" || kind === "omitted" ? join(directory, "fixture-red-440hz.mp4") : silentVideo;
      const video = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: videoPath, expectedRevision: created.timeline.revision } }));
      let revision = video.project.timeline.revision; let music: any;
      if (kind !== "absent" && kind !== "omitted") {
        music = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: silentMusic, expectedRevision: revision } }));
        revision = music.project.timeline.revision;
      }
      const edit = { schemaVersion: 1, clips: [{ id: "video", mediaId: video.resource.id, sourceStartTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" } }],
        ...(music ? { music: { id: "bed", mediaId: music.resource.id, sourceStartTime: { value: "0", timescale: "1" }, startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" }, gainDb: -24 } } : {}) };
      const args = { projectId, sequenceId, expectedRevision: revision, edit };
      const preview = payload(await client.callTool({ name: "headless.edit-json.preview", arguments: args }));
      const applied = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } }));
      revision = applied.after.timeline.revision; const target = { projectId, sequenceId, expectedRevision: revision };
      const brief = { schemaVersion: 1, id: `brief-${kind}`, version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" },
        durationSeconds: { min: 1, max: 3 }, aspectRatio: "16:9", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [],
        speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "background" }, captionPolicy: { kind: "specified", value: "none" }, inferences: [], reviewPrompts: [] };
      const draft = payload(await client.callTool({ name: "headless.brief.create", arguments: { ...target, brief } }));
      payload(await client.callTool({ name: "headless.brief.accept", arguments: { ...target, expectedDigest: draft.record.digest, confirmed: true } }));
      const outputPath = join(directory, `${kind}.mp4`);
      const rendered = payload(await client.callTool({ name: "headless.render", arguments: { ...target, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
      assert.equal(rendered.status, "passed", JSON.stringify(rendered));
      const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,nb_read_frames", "-of", "json", outputPath])).stdout);
      assert.equal(Number(probe.streams.find((stream: any) => stream.codec_type === "video").nb_read_frames), 60);
      assert.equal(probe.streams.some((stream: any) => stream.codec_type === "audio"), kind !== "absent");
      if (kind === "silent") {
        const output = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", outputPath, "-map", "0:a:0", "-f", "s16le", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 });
        assert.ok((output.stdout as unknown as Buffer).every((byte) => byte === 0), "independently decoded audio must be digital zero");
      }
      const inspection = payload(await client.callTool({ name: "headless.brief.inspect-render", arguments: { ...target, renderId: rendered.renderId } }));
      const musicCheck = inspection.checks.find((check: any) => check.name === "music");
      assert.match(inspection.timelineMusic.notice, /not.*(audib|render)/i);
      assert.equal(inspection.timelineMusic.occurrences.length, kind === "silent" || kind === "masked" ? 1 : 0);
      if (kind === "silent" || kind === "masked") {
        assert.equal(inspection.timelineMusic.occurrences[0].occurrenceId, "bed");
        assert.equal(inspection.timelineMusic.occurrences[0].mediaId, music.resource.id);
        assert.equal(inspection.timelineMusic.occurrences[0].sourceDigest, music.resource.sourceDigest);
        assert.equal(inspection.timelineMusic.occurrences[0].sourceSignal, "silent", "the exact placed source range is digital silence");
        assert.deepEqual(inspection.timelineMusic.occurrences[0].durationTime, { value: "2", timescale: "1" });
      }
      if (kind === "masked" || kind === "omitted") {
        const samples = await readAudioWindow(outputPath, 0.5);
        assert.ok(toneAmplitude(samples, 440) > 0.01, "non-silent source audio must not be mistaken for audible music");
        assert.equal(inspection.status, "incomplete"); assert.equal(musicCheck.status, "unavailable");
        assert.match(musicCheck.detail, kind === "masked" ? /source range.*digital silence/i : /no music-role occurrence/i);
        assert.match(musicCheck.nextStep, /review/i);
      } else {
        assert.equal(inspection.status, "failed"); assert.equal(musicCheck.status, "does-not-match"); assert.equal(musicCheck.observed, kind);
      }
    }
  } finally { await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true }); }
});

test("production MCP reports an unavailable render as an error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-unavailable-mcp-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const environment = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"), FRAMEKIT_STATE_DIR: join(directory, "state") };
  let connection: Awaited<ReturnType<typeof connectProductionClient>> | undefined;
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: process.cwd(), env: process.env });
    connection = await connectProductionClient(here, environment);
    const { client } = connection;
    const projectId = "mcp-headless-project"; const sequenceId = "mcp-headless-sequence";
    const created = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const registered = payload(await client.callTool({ name: "headless.media.register", arguments: {
      projectId, sourcePath: join(directory, "fixture-red-440hz.mp4"), expectedRevision: created.timeline.revision,
    } }));
    const gapped = payload(await client.callTool({ name: "headless.edit.execute", arguments: {
      projectId, sequenceId, expectedRevision: registered.project.timeline.revision,
      operations: [
        { type: "insert-occurrence", occurrence: occurrence("first", registered.resource.id) },
        { type: "insert-occurrence", occurrence: { ...occurrence("second", registered.resource.id), startTime: { value: "2", timescale: "1" } } },
      ],
    } }));
    const outputPath = join(directory, "unsupported-gap.mp4");
    const unavailable = await client.callTool({ name: "headless.render", arguments: {
      projectId, sequenceId, expectedRevision: gapped.after.timeline.revision,
      parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
    } });
    assert.equal(unavailable.isError, true, "an unavailable render is a tool-level error");
    const record = JSON.parse(toolErrorText(unavailable));
    assert.equal(record.status, "unavailable");
    assert.equal(record.outcome.error.code, "HEADLESS_RENDER_UNSUPPORTED");
    assert.equal(existsSync(outputPath), false);
    const stored = payload(await client.callTool({ name: "headless.render.inspect", arguments: { renderId: record.renderId } }));
    assert.equal(stored.status, "unavailable");
    assert.equal(stored.outcome.error.code, "HEADLESS_RENDER_UNSUPPORTED");
    assert.deepEqual(payload(await client.callTool({ name: "headless.project.inspect", arguments: { projectId } })).timeline, gapped.after.timeline);
  } finally {
    await connection?.client.close(); await connection?.transport.close(); await rm(directory, { recursive: true, force: true });
  }
});
