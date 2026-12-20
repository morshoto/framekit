import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileAsync, emptyTimeline, payload, toolErrorText, connectProductionClient, generateSegmentedSource, readVideoFrame, assertPixelDominates } from "./headless-mcp-fixtures.js";

test("same-session and fresh-session renders retain all frames after JSON and gain edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-session-render-"));
  const here = dirname(fileURLToPath(import.meta.url));
  const fontPath = join(directory, "font.otf");
  await writeFile(fontPath, Buffer.from(await readFile(join(process.cwd(), "tests/fixtures/fonts/noto-sans-jp-test.otf.base64"), "utf8"), "base64"));
  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: join(directory, "missing.sock"),
    FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_RENDER_FONT: fontPath,
  };
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const videos = Array.from({ length: 13 }, (_, index) => join(directory, `source-${index}.mp4`));
    for (const [index, video] of videos.entries()) await generateSegmentedSource(video, [{ color: index % 2 ? "blue" : "red", duration: 4 }], 440 + index * 10);
    ({ client, transport } = await connectProductionClient(here, environment));
    const initial = payload(await client.callTool({ name: "headless.project.create", arguments: { timeline: emptyTimeline() } }));
    const projectId = initial.timeline.project.id;
    const sequenceId = initial.timeline.sequence.id;
    let revision = initial.timeline.revision;
    const mediaIds: string[] = [];
    for (const video of videos) {
      const source = payload(await client.callTool({ name: "headless.media.register", arguments: { projectId, sourcePath: video, expectedRevision: revision } }));
      revision = source.project.timeline.revision;
      mediaIds.push(source.resource.id);
    }
    const clips = mediaIds.map((mediaId, index) => ({ id: `clip-${index}`, mediaId, sourceStartTime: { value: String(index % 9), timescale: "30" }, durationTime: { value: String(index === 12 ? 93 : 66 + index * 2), timescale: "30" } }));
    const args = { projectId, sequenceId, expectedRevision: revision, edit: { schemaVersion: 1, clips, title: { id: "title", text: "A", startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" } } } };
    const previewResult = await client.callTool({ name: "headless.edit-json.preview", arguments: args });
    assert.notEqual(previewResult.isError, true, toolErrorText(previewResult));
    const preview = payload(previewResult);
    const executed = payload(await client.callTool({ name: "headless.edit-json.execute", arguments: { ...args, approved: true, planDigest: preview.planDigest } }));
    revision = executed.after.timeline.revision;
    for (const { id } of clips) {
      const edited = payload(await client.callTool({ name: "headless.edit.execute", arguments: { projectId, sequenceId, expectedRevision: revision,
        operations: [{ type: "set-gain", occurrenceId: id, gainDb: -6 }] } }));
      revision = edited.after.timeline.revision;
    }
    for (const label of ["same", "fresh"]) {
      if (label === "fresh") {
        await client.close();
        await transport!.close();
        ({ client, transport } = await connectProductionClient(here, environment));
      }
      const outputPath = join(directory, `${label}.mp4`);
      const rendered = payload(await client!.callTool({ name: "headless.render", arguments: { projectId, sequenceId, expectedRevision: revision, parameters: { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } } } }));
      assert.equal(rendered.status, "passed", JSON.stringify(rendered.outcome));
      const probe = JSON.parse((await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,r_frame_rate,avg_frame_rate,duration:format=duration", "-of", "json", outputPath])).stdout);
      assert.equal(Number(probe.streams[0].nb_read_frames), 1017, label);
      assert.equal(probe.streams[0].avg_frame_rate, "30/1", label);
      assert.equal(probe.streams[0].r_frame_rate, "30/1", label);
      assert.ok(Math.abs(Number(probe.streams[0].duration) - 33.9) < 0.001, label);
      assert.ok(Math.abs(Number(probe.format.duration) - 33.9) < 0.001, label);
      let startFrame = 0;
      for (const [index, clip] of clips.entries()) {
        const durationFrames = Number(clip.durationTime.value);
        const expected = index % 2 ? "blue" : "red";
        for (const frame of [startFrame, startFrame + Math.floor(durationFrames / 2), startFrame + durationFrames - 1]) {
          // Seek just before the intended frame PTS: input seeking selects the next frame.
          const sample = Math.max(0, frame / 30 - 0.000001);
          const image = await readVideoFrame(outputPath, sample);
          assertPixelDominates(image, expected);
          if (frame === startFrame) assert.throws(() => assertPixelDominates(image, expected === "red" ? "blue" : "red"));
        }
        startFrame += durationFrames;
      }
    }
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
