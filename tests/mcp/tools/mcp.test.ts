import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildSkillToolCatalog } from "../../../apps/mcp-server/src/tools/skills/catalog.js";
import { SKILL_TOOL_METADATA } from "../../../apps/mcp-server/src/tools/skills/metadata.js";

function textFrom(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const first = content[0] as { type?: string; text?: unknown } | undefined;
  assert.equal(first?.type, "text");
  assert.equal(typeof first?.text, "string");
  return first.text as string;
}

test("MCP preserves omitted opaque input behavior across SDK migration", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-opaque-input-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: { ...process.env, FRAMEKIT_STATE_DIR: stateDirectory, FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
    stderr: "pipe",
  });
  const client = new Client({ name: "opaque-input-compatibility", version: "1" });
  try {
    await client.connect(transport);
    const cases = [
      { name: "session.create", field: "base", args: {}, code: "TIMELINE_IR_INVALID" },
      { name: "session.reconcile", field: "providerState", args: { sessionId: "missing", provider: { id: "test" } }, code: "SESSION_NOT_FOUND" },
    ];
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find((tool) => tool.name === "headless.project.list")?.inputSchema.additionalProperties, undefined);
    const inspectSchema = tools.find((tool) => tool.name === "session.inspect")?.inputSchema;
    assert.equal(inspectSchema?.additionalProperties, false);
    const editSchema = tools.find((tool) => tool.name === "session.edit.preview")?.inputSchema;
    assert.equal(editSchema?.additionalProperties, false);
    assert.equal((editSchema?.properties?.expectedRevision as Record<string, unknown>)?.additionalProperties, false);
    for (const item of cases) {
      assert.ok(!tools.find((tool) => tool.name === item.name)?.inputSchema.required?.includes(item.field), item.name);
      const result = await client.callTool({ name: item.name, arguments: item.args });
      assert.equal(result.isError, true, item.name);
      const error = JSON.parse(textFrom(result));
      if (item.code) assert.equal(error.code, item.code, item.name);
      else assert.notEqual(error.code, "INPUT_INVALID", item.name);
    }
  } finally { await client.close(); await transport.close(); await rm(stateDirectory, { recursive: true, force: true }); }
});

test("all tools with required root inputs reject empty arguments", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-required-input-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: { ...process.env, FRAMEKIT_STATE_DIR: stateDirectory, FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_YAMNET_MODEL: "" },
    stderr: "pipe",
  });
  const client = new Client({ name: "required-input-test", version: "1" });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.filter((tool) => (tool.inputSchema.required?.length ?? 0) > 0);
    const missing = await client.callTool({ name: "music.search", arguments: { projectId: "p", query: "piano", tracks: [{ mediaId: "a" }] } });
    assert.equal(JSON.parse(textFrom(missing)).reason, "MUSIC_PROVIDER_MISSING");
    assert.ok(tools.length > 50, `expected broad catalog coverage, got ${tools.length}`);
    for (const tool of tools) {
      const result = await client.callTool({ name: tool.name, arguments: {} });
      assert.equal(result.isError, true, tool.name);
      const error = JSON.parse(textFrom(result));
      assert.equal(error.code, "INPUT_INVALID", tool.name);
    }
  } finally { await client.close(); await transport.close(); await rm(stateDirectory, { recursive: true, force: true }); }
});

test("MCP stdio restarts after clean shutdown", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-restart-"));
  const pids: number[] = [];
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
        env: { ...process.env, FRAMEKIT_STATE_DIR: stateDirectory, FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0" },
        stderr: "pipe",
      });
      const client = new Client({ name: "restart-test", version: "1" });
      try {
        await client.connect(transport);
        assert.ok(transport.pid);
        pids.push(transport.pid);
        const tools = (await client.listTools()).tools;
        assert.ok(tools.some((tool) => tool.name === "connection.status"));
        const edit = tools.find((tool) => tool.name === "editor.timeline.edit");
        assert.ok(edit);
        const schema = edit.inputSchema as { anyOf?: Array<{ properties?: { type?: { const?: string } }; required?: string[] }> };
        const trim = schema.anyOf?.find((branch) => branch.properties?.type?.const === "trim-clip");
        assert.ok(trim?.required?.includes("duration"));
        const status = await client.callTool({ name: "connection.status", arguments: {} });
        assert.notEqual(status.isError, true);
      } finally {
        await client.close();
        await transport.close();
      }
      assert.throws(() => process.kill(pids.at(-1)!, 0), /ESRCH/);
    }
    assert.notEqual(pids[0], pids[1]);
  } finally { await rm(stateDirectory, { recursive: true, force: true }); }
});

test("MCP presents invalid tool arguments as actionable coded errors", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-validation-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: { ...process.env, FRAMEKIT_STATE_DIR: stateDirectory, FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0" },
    stderr: "pipe",
  });
  const client = new Client({ name: "validation-test", version: "1" });
  try {
    await client.connect(transport);
    const cases = [
      { name: "headless.project.inspect", arguments: {}, expected: /projectId.*required/i },
      { name: "headless.project.inspect", arguments: { projectId: "" }, expected: /projectId.*at least 1 character/i },
      { name: "headless.edit-json.execute", arguments: { approved: false }, expected: /approved: true.*preview/i },
      { name: "headless.render", arguments: { projectId: "p", sequenceId: "s", parameters: { outputPath: "out.mp4", format: "mp4", width: 0, height: 10, frameRate: { numerator: 24, denominator: 1 } } }, expected: /width.*greater than 0/i },
      { name: "headless.edit-json.execute", arguments: { planDigest: "bad" }, expected: /planDigest.*64.*hexadecimal/i },
      { name: "editor.native.media.import", arguments: {}, expected: /path.*required/i },
      { name: "editor.timeline.edit", arguments: {}, expected: /projectId|type/i },
    ];
    for (const example of cases) {
      const result = await client.callTool({ name: example.name, arguments: example.arguments });
      assert.equal(result.isError, true);
      const error = JSON.parse(textFrom(result));
      assert.equal(error.code, "INPUT_INVALID");
      assert.match(error.message, /^INPUT_INVALID: /);
      assert.match(error.message, example.expected);
      assert.doesNotMatch(error.message, /-32602|Invalid literal|Input validation error/);
      assert.deepEqual(result._meta?.["framekit/recovery"], {
        outcome: "input-rejected", retry: "after-correction", requiresFreshApproval: ["headless.edit-json.execute", "editor.native.media.import", "editor.timeline.edit"].includes(example.name),
      });
    }
  } finally {
    await client.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("Phase 0 exposes read/write/diff through MCP stdio", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-stdio-state-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: { ...process.env, FRAMEKIT_STATE_DIR: stateDirectory, FRAMEKIT_EDITOR: "fixture", FRAMEKIT_AUTO_CONNECT: "0" },
    stderr: "pipe",
  });
  const client = new Client({ name: "phase-0-test-client", version: "0.1.0" });
  let serverPid: number | null = null;

  try {
    await client.connect(transport);
    serverPid = transport.pid;
    assert.equal(typeof serverPid, "number");
    const tools = await client.listTools();
    assert.deepEqual(buildSkillToolCatalog(SKILL_TOOL_METADATA, tools.tools).errors, []);
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "audio.analyze",
        "audio.generate",
        "audio.noise.analyze",
        "audio.noise.reduce.execute",
        "audio.noise.reduce.preview",
        "color.correction.execute",
        "color.correction.preview",
        "skill.execute",
        "skill.inspect",
        "skill.list",
        "skill.preview",
        "connection.status",
        "editor.native.handoff.readiness",
        "editor.native.recovery.evidence.inspect",
        "editor.native.recovery.inspect",
        "editor.native.recovery.preview",
        "context.changes",
        "context.inspect",
        "edit.diff",
        "edit.undo",
        "edit.verify",
        "editing.duration.plan",
        "editing.intent.resolve",
        "editing.route",
        "editor.assets",
        "editor.inspect",
        "editor.live.changes",
        "editor.live.inspect",
        "editor.native.blade.execute",
        "editor.native.blade.preview",
        "editor.native.delete-range.execute",
        "editor.native.delete-range.preview",
        "editor.native.disposable.execute",
        "editor.native.disposable.preview",
        "editor.native.disposable.undo",
        "editor.native.edit",
        "editor.native.focus",
        "editor.native.inspect",
        "editor.native.picture-in-picture.execute",
        "editor.native.picture-in-picture.preview",
        "editor.native.media.append.execute",
        "editor.native.media.append.preview",
        "editor.native.media.append.selected.execute",
        "editor.native.media.append.selected.preview",
        "editor.native.media.import",
        "editor.native.media.directory.execute",
        "editor.native.media.directory.preview",
        "editor.native.media.insert.execute",
        "editor.native.media.insert.preview",
        "editor.native.media.search",
        "editor.native.media.select",
        "editor.native.media.target",
        "editor.native.operation.cancel",
        "editor.native.operation.retry",
        "editor.native.operation.status",
        "editor.native.operation.submit",
        "editor.native.timeline.locate",
        "editor.native.title.add.execute",
        "editor.native.title.add.preview",
        "editor.native.transition.add.execute",
        "editor.native.transition.add.preview",
        "editor.native.transition.search",
        "editor.native.mask.execute",
        "editor.native.mask.preview",
        "editor.native.trim-to-duration.execute",
        "editor.native.trim-to-duration.preview",
        "editor.native.undo",
        "media.index",
        "media.inspect",
        "media.search",
        "media.understand",
        "music.add",
        "music.add.execute",
        "music.add.preview",
        "music.beat.preview",
        "music.search",
        "project.inspect",
        "project.list",
        "project.select",
        "rough-cut.construction.plan",
        "rough-cut.construction.preview",
        "rough-cut.plan",
        "session.create",
        "session.edit.execute",
        "session.edit.preview",
        "session.inspect",
        "session.materialize.execute",
        "session.materialize.preview",
        "session.materialize.retry",
        "session.materialize.resync",
        "session.materialize.status",
        "session.observe",
        "session.reconcile",
        "session.status",
        "speech.analyze",
        "speech.filler.remove.execute",
        "speech.filler.remove.preview",
        "timeline.changes",
        "timeline.edit",
        "timeline.edit.execute",
        "timeline.edit.preview",
        "timeline.mask.add.execute",
        "timeline.mask.add.preview",
        "timeline.publish.new-project",
        "artifact.edit",
        "artifact.edit.diff",
        "artifact.edit.execute",
        "artifact.edit.preview",
        "artifact.edit.undo",
        "artifact.edit.verify",
        "artifact.inspect",
        "artifact.publish",
        "artifact.publish.execute",
        "artifact.publish.preview",
        "artifact.publish.status",
        "editor.timeline.edit",
        "editor.timeline.edit.execute",
        "editor.timeline.edit.preview",
        "timeline.export",
        "timeline.frame.capture",
        "timeline.inspect",
        "timeline.semantic.inspect",
        "visual.analyze",
        "headless.project.create",
        "headless.project.list",
        "headless.project.open",
        "headless.project.inspect",
        "headless.media.register",
        "headless.media.search",
        "headless.media.events",
        "headless.media.assemble",
        "headless.brief.create",
        "headless.brief.inspect",
        "headless.brief.inspect-timeline-coverage",
        "headless.brief.inspect-render",
        "headless.brief.preview-render-correction",
        "headless.brief.revise",
        "headless.brief.accept",
        "headless.evidence.begin",
        "headless.evidence.inspect",
        "headless.analysis.pin",
        "headless.analysis.review-speech",
        "headless.decision.plan",
        "headless.decision.preview-cut",
        "headless.decision.approved-preview-cut",
        "headless.decision.approved-execute-cut",
        "headless.decision.preview-captions",
        "headless.decision.approved-preview-captions",
        "headless.decision.approved-execute-captions",
        "headless.decision.preview-music",
        "headless.decision.approved-preview-music",
        "headless.decision.approved-execute-music",
        "headless.edit-json.preview",
        "headless.edit-json.execute",
        "headless.edit.preview",
        "headless.edit.execute",
        "headless.feedback.preview",
        "headless.edit.approved-preview",
        "headless.edit.approved-execute",
        "headless.edit.undo",
        "headless.fcpxml.export",
        "headless.render",
        "headless.render.inspect",
        "headless.render.reverify",
        "headless.render.frames",
        "headless.render.analyze",
        "headless.rough-cut.execute",
        "headless.rough-cut.preview",
      ].sort(),
    );
    const nativeMaskPreviewTool = tools.tools.find((tool) => tool.name === "editor.native.mask.preview");
    assert.doesNotMatch(JSON.stringify(nativeMaskPreviewTool?.inputSchema ?? {}), /inverted/);
    const timelineEditTool = tools.tools.find((tool) => tool.name === "editor.timeline.edit");
    assert.deepEqual(Object.keys(timelineEditTool?.inputSchema.properties ?? {}).sort(), [
      "baseRevision", "clipId", "correction", "duration", "durationTime", "gainDb", "marker", "name", "path", "projectId", "range", "reason", "reductionDb", "sequenceId", "timelineId", "verification",
    ]);
    const timelineEditTrim = (timelineEditTool?.inputSchema as { anyOf?: Array<{ properties?: Record<string, { const?: string }>; required?: string[] }> }).anyOf?.find(
      (branch) => branch.properties?.type?.const === "trim-clip",
    );
    assert.deepEqual(timelineEditTrim?.required?.slice().sort(), ["baseRevision", "clipId", "duration", "projectId", "sequenceId", "type"]);
    const artifactEditTool = tools.tools.find((tool) => tool.name === "artifact.edit");
    const artifactEditRename = (artifactEditTool?.inputSchema as { anyOf?: Array<{ properties?: Record<string, { const?: string }>; required?: string[] }> }).anyOf?.find(
      (branch) => branch.properties?.type?.const === "rename-clip",
    );
    assert.deepEqual(artifactEditRename?.required?.slice().sort(), ["artifactPath", "baseRevision", "clipId", "name", "type"]);
    const artifactPublishTool = tools.tools.find((tool) => tool.name === "artifact.publish");
    assert.deepEqual(artifactPublishTool?.inputSchema.required?.slice().sort(), ["artifactPath", "confirm", "targetLibraryPath", "transactionId"]);
    const timelinePublishTool = tools.tools.find((tool) => tool.name === "timeline.publish.new-project");
    assert.deepEqual(timelinePublishTool?.inputSchema.required?.slice().sort(), ["confirm", "targetLibraryPath", "transactionId"]);
    const artifactPublishPreviewTool = tools.tools.find((tool) => tool.name === "artifact.publish.preview");
    assert.deepEqual(artifactPublishPreviewTool?.inputSchema.required?.slice().sort(), ["artifactPath", "targetLibraryPath"]);
    assert.ok(artifactPublishPreviewTool?.inputSchema.properties?.transactionId);
    assert.ok(artifactPublishPreviewTool?.inputSchema.properties?.headlessExecutionId);
    const artifactPublishExecuteTool = tools.tools.find((tool) => tool.name === "artifact.publish.execute");
    assert.deepEqual(artifactPublishExecuteTool?.inputSchema.required?.slice().sort(), ["confirm", "jobId"]);
    assert.ok(artifactPublishExecuteTool?.inputSchema.properties?.confirmVerification);
    const artifactPublishStatusTool = tools.tools.find((tool) => tool.name === "artifact.publish.status");
    assert.deepEqual(artifactPublishStatusTool?.inputSchema.required?.slice().sort(), ["jobId"]);
    const nativeEditTool = tools.tools.find((tool) => tool.name === "editor.native.edit");
    assert.deepEqual(Object.keys(nativeEditTool?.inputSchema.properties ?? {}).sort(), ["duration", "edge", "gainDb", "name", "type"]);
    assert.deepEqual(nativeEditTool?.inputSchema.required, ["type"]);

    const editor = await client.callTool({ name: "editor.inspect", arguments: {} });
    const editorPayload = JSON.parse(textFrom(editor));
    assert.equal(editorPayload.identity.name, "In-memory Editor");
    const native = await client.callTool({ name: "editor.native.inspect", arguments: {} });
    assert.equal(JSON.parse(textFrom(native)).available, false);
    const focus = await client.callTool({ name: "editor.native.focus", arguments: {} });
    assert.equal(JSON.parse(textFrom(focus)).available, false);
    const connection = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(JSON.parse(textFrom(connection)).state, "ready");

    const invalidEdit = await client.callTool({ name: "editor.timeline.edit", arguments: { type: "ripple-delete" } });
    assert.equal(invalidEdit.isError, true);

    const media = await client.callTool({ name: "media.inspect", arguments: { mediaId: "media-1" } });
    assert.equal(JSON.parse(textFrom(media)).source, "interview.wav");
    const search = await client.callTool({ name: "media.search", arguments: { query: "wav" } });
    assert.equal(JSON.parse(textFrom(search)).length, 1);
    const assets = await client.callTool({ name: "editor.assets", arguments: {} });
    assert.equal(JSON.parse(textFrom(assets))[0].name, "Cross Dissolve");

    const context = await client.callTool({ name: "context.inspect", arguments: {} });
    const contextPayload = JSON.parse(textFrom(context));
    assert.equal(contextPayload.project.projectName, "Phase 2 Fixture");
    assert.equal(contextPayload.provenance.evidenceTier, "deterministic");
    assert.deepEqual(contextPayload.changedScopes, []);

    const inspected = await client.callTool({ name: "project.inspect", arguments: {} });
    const before = JSON.parse(textFrom(inspected));
    assert.equal(before.timeline.clips[0].name, "Interview");

    const edited = await client.callTool({
      name: "editor.timeline.edit",
      arguments: {
        type: "rename-clip",
        projectId: before.projectId,
        sequenceId: before.timeline.id,
        clipId: "clip-1",
        name: "Interview - Clean",
        baseRevision: before.revision,
        path: "headed",
      },
    });
    const transaction = JSON.parse(textFrom(edited));
    assert.deepEqual(transaction.target, {
      kind: "editor.timeline",
      projectId: before.projectId,
      sequenceId: before.timeline.id,
    });
    assert.equal(transaction.after.timeline.clips[0].name, "Interview - Clean");
    assert.equal(transaction.diff.modified[0].itemId, "clip-1");
    assert.equal(transaction.after.media[0].speech.words.length, 1);
    assert.equal(transaction.after.media[0].visual.scenes.length, 1);
    const staleEdit = await client.callTool({
      name: "editor.timeline.edit",
      arguments: {
        projectId: before.projectId,
        sequenceId: before.timeline.id,
        type: "rename-clip",
        clipId: "clip-1",
        name: "Stale MCP edit",
        baseRevision: before.revision,
        path: "headed",
      },
    });
    assert.equal(staleEdit.isError, true);
    assert.match(textFrom(staleEdit), /STALE_CONTEXT/);
    assert.deepEqual(staleEdit._meta?.["framekit/recovery"], {
      outcome: "stale-context", retry: "after-reinspection", nextReadOnlyTool: "project.inspect", requiresFreshApproval: true,
    });
    const reinspection = await client.callTool({ name: "project.inspect", arguments: {} });
    assert.equal(reinspection.isError, undefined);
    assert.notDeepEqual(JSON.parse(textFrom(reinspection)).revision, before.revision);

    const changes = await client.callTool({
      name: "timeline.changes",
      arguments: { sequence: 0 },
    });
    const legacyChanges = JSON.parse(textFrom(changes));
    assert.equal(legacyChanges.modified[0].itemId, "clip-1");
    const canonicalChanges = await client.callTool({
      name: "timeline.changes",
      arguments: {
        projectId: before.projectId,
        sequenceId: before.timeline.id,
        revision: before.revision,
      },
    });
    const canonicalPayload = JSON.parse(textFrom(canonicalChanges));
    assert.equal(canonicalPayload.status, "ready");
    assert.deepEqual(canonicalPayload.target, {
      projectId: before.projectId,
      sequenceId: before.timeline.id,
    });
    assert.equal(canonicalPayload.source.guarantee, "canonical-read");
    assert.equal(canonicalPayload.changes[0].itemId, "clip-1");
    const contextChanges = await client.callTool({
      name: "context.changes",
      arguments: { cursor: contextPayload.cursor },
    });
    const contextChangesPayload = JSON.parse(textFrom(contextChanges));
    assert.equal(contextChangesPayload.timeline.modified[0].itemId, "clip-1");
    assert.deepEqual(contextChangesPayload.changedScopes, ["timeline"]);
    assert.equal(contextChangesPayload.provenance[0].evidenceTier, "deterministic");
    const mismatchedContextChanges = await client.callTool({
      name: "context.changes",
      arguments: {
        cursor: {
          ...contextPayload.cursor,
          target: { projectId: "other-project", sequenceId: "other-sequence" },
        },
      },
    });
    assert.equal(mismatchedContextChanges.isError, true);
    assert.match(textFrom(mismatchedContextChanges), /TARGET_MISMATCH/);
    const legacyContextChanges = await client.callTool({
      name: "context.changes",
      arguments: { sequence: 0 },
    });
    assert.equal(JSON.parse(textFrom(legacyContextChanges)).timeline.modified[0].itemId, "clip-1");

    const speech = await client.callTool({ name: "speech.analyze", arguments: { mediaId: "media-1" } });
    assert.equal(JSON.parse(textFrom(speech)).words[0].filler, true);
    const rangedSpeech = await client.callTool({
      name: "speech.analyze",
      arguments: { mediaId: "media-1", range: { start: 0, end: 0.3 } },
    });
    assert.deepEqual(JSON.parse(textFrom(rangedSpeech)).requestedRange, { start: 0, end: 0.3 });
    const audio = await client.callTool({ name: "audio.analyze", arguments: { mediaId: "media-1" } });
    assert.equal(JSON.parse(textFrom(audio)).integratedLufs, -18);
    const visual = await client.callTool({ name: "visual.analyze", arguments: { mediaId: "media-1" } });
    assert.equal(JSON.parse(textFrom(visual)).scenes[0].label, "interview");
    const frame = await client.callTool({
      name: "timeline.frame.capture",
      arguments: { position: { value: "24", timescale: "24" }, analyze: true },
    });
    const frameContent = frame.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    assert.deepEqual(frameContent[0], {
      type: "image",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      mimeType: "image/png",
    });
    assert.equal(frameContent[1]?.type, "text");
    const frameMetadata = JSON.parse(frameContent[1]?.text ?? "");
    assert.equal(frameMetadata.timecode, "00:00:01:00");
    assert.equal(frameMetadata.project.name, "Phase 2 Fixture");
    assert.equal(frameMetadata.sequence.name, "Main Edit");
    assert.equal(frameMetadata.clip.name, "Interview - Clean");
    assert.equal(frameMetadata.analysis.subjects[0].label, "person");
    const understanding = await client.callTool({ name: "media.understand", arguments: { mediaId: "media-1" } });
    assert.equal(JSON.parse(textFrom(understanding)).visual.subjects[0].label, "person");
    const activityOnly = await client.callTool({ name: "media.understand", arguments: { mediaId: "media-1", activityOnly: true } });
    assert.deepEqual(JSON.parse(textFrom(activityOnly)), { status: "unavailable", reason: "HEADLESS_PROJECT_REQUIRED" });

    const diff = await client.callTool({
      name: "edit.diff",
      arguments: { transactionId: transaction.id },
    });
    const diffPayload = JSON.parse(textFrom(diff));
    assert.equal(diffPayload.modified[0].after.name, "Interview - Clean");

    const verification = await client.callTool({
      name: "edit.verify",
      arguments: { transactionId: transaction.id },
    });
    assert.equal(JSON.parse(textFrom(verification)).passed, true);

    const markerEdit = await client.callTool({
      name: "editor.timeline.edit",
      arguments: {
        projectId: before.projectId,
        sequenceId: before.timeline.id,
        type: "add-marker",
        timelineId: "timeline-1",
        marker: { id: "marker-1", start: 2, duration: 0, name: "Review" },
        baseRevision: transaction.after.revision,
        path: "headed",
      },
    });
    const markerTransaction = JSON.parse(textFrom(markerEdit));
    assert.equal(markerTransaction.diff.markerChanges[0].type, "MARKER_ADDED");

    const staleUndo = await client.callTool({ name: "edit.undo", arguments: { transactionId: transaction.id } });
    assert.equal(staleUndo.isError, true);
    assert.match(textFrom(staleUndo), /STALE_CONTEXT/);
    const preserved = await client.callTool({ name: "project.inspect", arguments: {} });
    assert.equal(JSON.parse(textFrom(preserved)).timeline.clips[0].name, "Interview - Clean");

    const undone = await client.callTool({ name: "edit.undo", arguments: { transactionId: markerTransaction.id } });
    assert.equal(JSON.parse(textFrom(undone)).timeline.clips[0].name, "Interview - Clean");

    const availableSkills = JSON.parse(textFrom(await client.callTool({ name: "skill.list", arguments: {} }))) as Array<{ id: string }>;
    assert.deepEqual(availableSkills.map(({ id }) => id), [
      "audio-noise-reduction",
      "color-correction",
      "dialogue-normalization",
      "filler-removal",
    ]);
    const inspectedSkill = JSON.parse(textFrom(await client.callTool({
      name: "skill.inspect",
      arguments: { skill: "color-correction" },
    }))) as { id: string; availability: { available: boolean } };
    assert.equal(inspectedSkill.id, "color-correction");
    assert.equal(inspectedSkill.availability.available, true);

    const skillBaseline = JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} })));
    const malformedSkillPreview = await client.callTool({
      name: "skill.preview",
      arguments: {
        skill: "color-correction",
        arguments: { baseRevision: { id: "stale", sequence: -1, timestamp: "" }, clipId: "clip-1" },
      },
    });
    assert.equal(malformedSkillPreview.isError, true);
    assert.equal(JSON.parse(textFrom(malformedSkillPreview)).code, "SKILL_INPUT_INVALID");
    const skillPreview = JSON.parse(textFrom(await client.callTool({
      name: "skill.preview",
      arguments: {
        skill: "color-correction",
        arguments: { baseRevision: skillBaseline.revision, clipId: "clip-1", preset: "warm" },
      },
    }))) as { previewToken: string; plan: { skillId: string; operations: unknown[] } };
    assert.equal(skillPreview.plan.skillId, "color-correction");
    assert.equal(skillPreview.plan.operations.length, 1);
    assert.deepEqual(JSON.parse(textFrom(await client.callTool({ name: "project.inspect", arguments: {} }))).revision, skillBaseline.revision);
    const skillExecution = JSON.parse(textFrom(await client.callTool({
      name: "skill.execute",
      arguments: { previewToken: skillPreview.previewToken },
    }))) as { status: string };
    assert.equal(skillExecution.status, "VERIFIED");
  } finally {
    await client.close();
    await transport.close();
    await rm(stateDirectory, { recursive: true, force: true });
    if (serverPid !== null) {
      assert.throws(() => process.kill(serverPid as number, 0), /ESRCH/);
    }
  }
});

test("headless.project.create requires a structured timeline and rejects missing or malformed input", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDirectory = await mkdtemp(join(os.tmpdir(), "framekit-mcp-headless-create-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", join(here, "../../../apps/mcp-server/src/main.ts")],
    env: {
      ...process.env,
      FRAMEKIT_STATE_DIR: stateDirectory,
      FRAMEKIT_EDITOR: "final-cut-live",
      FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "headless-project-create-validation", version: "1" });
  const validTimeline = {
    schemaVersion: 1,
    project: { id: "valid-project", name: "Valid Project" },
    sequence: {
      id: "seq-1",
      name: "Master",
      durationTime: { value: "0", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [],
      storyElements: [],
      markers: [],
      captions: [],
      titles: [],
      transitions: [],
    },
    resources: [],
    revision: { id: "initial", sequence: 0, timestamp: "2026-12-06T00:00:00.000Z" },
  };
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    const createTool = tools.find((tool) => tool.name === "headless.project.create");
    assert.ok(createTool);
    assert.ok(createTool.inputSchema.required?.includes("timeline"));
    const timelineSchema = createTool.inputSchema.properties?.timeline as {
      type?: string;
      required?: string[];
      properties?: Record<string, { required?: string[] }>;
    } | undefined;
    assert.equal(timelineSchema?.type, "object");
    for (const key of ["schemaVersion", "project", "sequence", "resources", "revision"]) {
      assert.ok(timelineSchema?.required?.includes(key), `timeline should require ${key}`);
    }
    assert.deepEqual([...(timelineSchema?.properties?.project?.required ?? [])].sort(), ["id", "name"]);
    assert.deepEqual([...(timelineSchema?.properties?.revision?.required ?? [])].sort(), ["id", "sequence", "timestamp"]);
    for (const key of ["id", "name", "durationTime", "frameDuration", "occurrences", "storyElements", "markers", "captions"]) {
      assert.ok(timelineSchema?.properties?.sequence?.required?.includes(key), `sequence should require ${key}`);
    }

    const emptyResult = await client.callTool({ name: "headless.project.create", arguments: {} });
    assert.equal(emptyResult.isError, true);
    const emptyError = JSON.parse(textFrom(emptyResult)) as { code: string; message: string };
    assert.equal(emptyError.code, "INPUT_INVALID");
    assert.match(emptyError.message, /^INPUT_INVALID: /);
    assert.match(emptyError.message, /timeline is required/i);
    assert.match(emptyError.message, /schemaVersion.*project.*sequence.*resources.*revision/i);
    assert.doesNotMatch(emptyError.message, /Cannot read properties of undefined/);

    const malformedCases = [
      { arguments: { timeline: null }, expected: /timeline must be.*schemaVersion.*project.*sequence/i },
      { arguments: { timeline: "invalid" }, expected: /timeline must be.*schemaVersion.*project.*sequence/i },
      { arguments: { timeline: {} }, expected: /timeline project is required/i },
      {
        arguments: {
          timeline: {
            ...validTimeline,
            project: { id: "   ", name: "Blank ID" },
          },
        },
        expected: /timeline project id.*must not be blank/i,
      },
    ];
    for (const example of malformedCases) {
      const result = await client.callTool({ name: "headless.project.create", arguments: example.arguments });
      assert.equal(result.isError, true);
      const error = JSON.parse(textFrom(result)) as { code: string; message: string };
      assert.equal(error.code, "INPUT_INVALID");
      assert.match(error.message, example.expected);
      assert.doesNotMatch(error.message, /Cannot read properties of/);
    }

    const zeroFrameDuration = await client.callTool({
      name: "headless.project.create",
      arguments: {
        timeline: {
          ...validTimeline,
          sequence: { ...validTimeline.sequence, frameDuration: { value: "0", timescale: "1" } },
        },
      },
    });
    assert.equal(zeroFrameDuration.isError, true);
    const zeroFrameError = JSON.parse(textFrom(zeroFrameDuration)) as { code: string; message: string };
    assert.equal(zeroFrameError.code, "TIMELINE_IR_INVALID");
    assert.match(zeroFrameError.message, /frameDuration must be positive/i);

    const nullResourceEntry = await client.callTool({
      name: "headless.project.create",
      arguments: {
        timeline: {
          ...validTimeline,
          resources: [null],
        },
      },
    });
    assert.equal(nullResourceEntry.isError, true);
    const nullResourceError = JSON.parse(textFrom(nullResourceEntry)) as { code: string; message: string };
    assert.equal(nullResourceError.code, "TIMELINE_IR_INVALID");
    assert.match(nullResourceError.message, /resource entries must be objects/i);
    assert.doesNotMatch(nullResourceError.message, /Cannot read properties of/);

    const unsafeProjectId = await client.callTool({
      name: "headless.project.create",
      arguments: {
        timeline: {
          ...validTimeline,
          project: { id: "../escape", name: "Unsafe" },
        },
      },
    });
    assert.equal(unsafeProjectId.isError, true);
    const unsafeIdError = JSON.parse(textFrom(unsafeProjectId)) as { code: string; message: string };
    assert.equal(unsafeIdError.code, "HEADLESS_PROJECT_INVALID");

    const stateEntriesBeforeValid = await readdir(stateDirectory);
    assert.deepEqual(stateEntriesBeforeValid, []);

    const created = await client.callTool({ name: "headless.project.create", arguments: { timeline: validTimeline } });
    assert.notEqual(created.isError, true);
    const createdDoc = JSON.parse(textFrom(created)) as { schemaVersion: number; timeline: { project: { id: string } } };
    assert.equal(createdDoc.schemaVersion, 1);
    assert.equal(createdDoc.timeline.project.id, "valid-project");
  } finally {
    await client.close();
    await transport.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("headless MCP startup leaves the bridge disconnected without explicit opt-in", async () => {
  const state = await mkdtemp(join(os.tmpdir(), "framekit-startup-"));
  const entrypoint = fileURLToPath(new URL("../../../apps/mcp-server/src/main.ts", import.meta.url));
  const { createServer } = await import("node:net");
  const socketPath = join(state, "probe.sock");
  let connections = 0;
  const bridge = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((resolve, reject) => bridge.once("error", reject).listen(socketPath, resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", entrypoint],
    env: {
      FRAMEKIT_STATE_DIR: state, FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
      FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_SOCKET: socketPath,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "headless-startup", version: "1" });
  try {
    await client.connect(transport);
    const projects = await client.callTool({ name: "headless.project.list", arguments: {} });
    assert.notEqual(projects.isError, true);
    const status = await client.callTool({ name: "connection.status", arguments: {} });
    assert.equal(JSON.parse(textFrom(status)).state, "disconnected");
    const editor = await client.callTool({ name: "editor.inspect", arguments: {} });
    assert.equal(JSON.parse(textFrom(editor)).capabilities.editor.liveStateRead, false);
    assert.equal(connections, 0);
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
    await rm(state, { recursive: true, force: true });
  }
});
