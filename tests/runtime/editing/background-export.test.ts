import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BackgroundRenderExportProvider,
  type BackgroundRenderRequest,
} from "@framekit/final-cut";

function stagingPathFromRequest(request: BackgroundRenderRequest): string {
  assert.match(request.outputPath, /\.framekit-/);
  return request.outputPath;
}

test("background renderer reports progress and commits verified external output", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-export-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  const progress: string[] = [];

  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ request, stagingPath, reportProgress }) => {
      assert.equal(request.source.kind, "fcpxml-artifact");
      assert.notEqual(request.source.artifactPath, artifactPath);
      assert.equal(await readFile(request.source.artifactPath!, "utf8"), "source artifact");
      await writeFile(artifactPath, "changed after snapshot");
      assert.equal(await readFile(request.source.artifactPath!, "utf8"), "source artifact");
      reportProgress(0.25, "rendering source");
      await writeFile(stagingPathFromRequest({ ...request, outputPath: stagingPath }), "rendered video");
      reportProgress(1, "render complete");
    },
    probe: async () => ({
      durationSeconds: 12,
      width: 1920,
      height: 1080,
      frameRate: 30,
      hasAudio: true,
    }),
  });
  const request: BackgroundRenderRequest = {
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "web",
  };

  const job = provider.start(request);
  job.onProgress((event) => progress.push(event.state));
  const result = await job.result();

  assert.deepEqual(progress, ["rendering", "rendering", "rendering", "verifying", "completed"]);
  assert.equal(result.completed, true);
  assert.equal(result.verified, true);
  assert.equal(result.metadata.outputDigest, `sha256:${createHash("sha256").update("rendered video").digest("hex")}`);
  assert.equal(result.provenance.renderer, "external-renderer");
  assert.equal(result.provenance.evidenceTier, "artifact-rendered");
  assert.deepEqual(result.provenance.source, request.source);
  assert.equal(await readFile(outputPath, "utf8"), "rendered video");
});

test("background renderer isolates progress listener failures", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-listener-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      await writeFile(stagingPath, "rendered video");
    },
    probe: async () => ({ durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
  });
  job.onProgress((event) => {
    if (event.state === "completed") throw new Error("observer failed");
  });

  const result = await job.result();

  assert.equal(result.completed, true);
  assert.equal(job.status().state, "completed");
  assert.equal(await readFile(outputPath, "utf8"), "rendered video");
});

test("background renderer rejects unproven native Final Cut sources", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-native-"));
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      await writeFile(stagingPath, "must not render");
    },
    probe: async () => ({ durationSeconds: 1, width: 1, height: 1, frameRate: 1, hasAudio: false }),
  });

  assert.throws(
    () => provider.start({
      source: {
        kind: "final-cut-timeline",
        target: {
          projectId: "project-1",
          sequenceId: "sequence-1",
          revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        },
      },
      outputPath: join(directory, "final.mp4"),
      preset: "master",
    }),
    /BACKGROUND_RENDER_NATIVE_UNAVAILABLE/,
  );
});

test("background renderer requires a digest for artifact sources", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-digest-"));
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async () => undefined,
    probe: async () => ({ durationSeconds: 1, width: 1, height: 1, frameRate: 1, hasAudio: false }),
  });

  assert.throws(
    () => provider.start({
      source: {
        kind: "fcpxml-artifact",
        artifactPath,
        target: { projectId: "project-1", sequenceId: "sequence-1", revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" } },
      },
      outputPath: join(directory, "final.mp4"),
      preset: "master",
    }),
    /BACKGROUND_RENDER_INVALID_SOURCE/,
  );
});

test("background renderer cancellation removes staged output and never commits", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-cancel-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  const states: string[] = [];
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath, signal }) => {
      await writeFile(stagingPath, "partial output");
      if (signal.aborted) return;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    probe: async () => ({ durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
  });
  job.onProgress((event) => states.push(event.state));
  await new Promise<void>((resolve) => {
    const unsubscribe = job.onProgress((event) => {
      if (event.state === "rendering") {
        unsubscribe();
        resolve();
      }
    });
  });

  await job.cancel();

  await assert.rejects(job.result(), /BACKGROUND_RENDER_CANCELLED/);
  assert.equal(job.status().state, "cancelled");
  await assert.rejects(readFile(outputPath), /ENOENT/);
  assert.deepEqual(await readdir(directory), ["timeline.fcpxml"]);
  assert.ok(states.includes("cancelled"));
});

test("background renderer waits for shutdown before cleaning staged output", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-shutdown-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  let rendererDone = false;
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath, signal }) => {
      await writeFile(stagingPath, "partial output");
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await writeFile(stagingPath, "renderer finished late");
      rendererDone = true;
    },
    probe: async () => ({ durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
  });
  await new Promise<void>((resolve) => {
    const unsubscribe = job.onProgress((event) => {
      if (event.state === "rendering") {
        unsubscribe();
        resolve();
      }
    });
  });

  await job.cancel();

  assert.equal(rendererDone, true);
  await assert.rejects(job.result(), /BACKGROUND_RENDER_CANCELLED/);
  assert.deepEqual(await readdir(directory), ["timeline.fcpxml"]);
});

test("background renderer timeout fails closed before verification or commit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-timeout-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  let probeCalled = false;
  let renders = 0;
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ signal }) => {
      renders++;
      const aborted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      queueMicrotask(() => t.mock.timers.tick(1));
      await aborted;
    },
    probe: async () => {
      probeCalled = true;
      return { durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false };
    },
  });
  const request: BackgroundRenderRequest = {
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
    timeoutMs: 1,
  };

  for (const phase of ["snapshot", "render"]) {
    const job = provider.start(request);
    if (phase === "snapshot") {
      // Let the queued job arm its deadline, then expire it before async file
      // setup resumes. Snapshot cleanup must preserve the original timeout.
      await Promise.resolve();
      t.mock.timers.tick(1);
    }
    await assert.rejects(job.result(), /BACKGROUND_RENDER_TIMEOUT/);
    assert.equal(renders, phase === "snapshot" ? 0 : 1);
    assert.equal(probeCalled, false);
    assert.equal(job.status().state, "failed");
    assert.deepEqual(await readdir(directory), ["timeline.fcpxml"]);
  }
});

test("background renderer cancellation during probing never commits output", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-probe-cancel-"));
  const outputPath = join(directory, "final.mp4");
  const artifactPath = join(directory, "timeline.fcpxml");
  await writeFile(artifactPath, "source artifact");
  let releaseProbe!: () => void;
  let probeStarted!: () => void;
  const probeReady = new Promise<void>((resolve) => { probeStarted = resolve; });
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      await writeFile(stagingPath, "rendered output");
    },
    probe: async () => {
      probeStarted();
      await new Promise<void>((resolve) => { releaseProbe = resolve; });
      return { durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false };
    },
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        revision: { id: "revision-1", sequence: 4, timestamp: "2026-09-13T00:00:00.000Z" },
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
  });

  await probeReady;
  const cancellation = job.cancel();
  releaseProbe();
  await cancellation;

  await assert.rejects(job.result(), /BACKGROUND_RENDER_CANCELLED/);
  assert.equal(job.status().state, "cancelled");
  await assert.rejects(readFile(outputPath), /ENOENT/);
});

test("background renderer rejects a changed artifact before invoking the renderer", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-source-"));
  const artifactPath = join(directory, "timeline.fcpxml");
  const outputPath = join(directory, "final.mp4");
  await writeFile(artifactPath, "actual source");
  let rendererCalled = false;
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      rendererCalled = true;
      await writeFile(stagingPath, "must not render");
    },
    probe: async () => ({ durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: { projectId: "project-1", sequenceId: "sequence-1", digest: "sha256:expected" },
    },
    outputPath,
    preset: "master",
  });

  await assert.rejects(job.result(), /BACKGROUND_RENDER_SOURCE_CHANGED/);
  assert.equal(rendererCalled, false);
  assert.equal(job.status().state, "failed");
  await assert.rejects(readFile(outputPath), /ENOENT/);
});

test("background renderer protects existing output until metadata verification passes", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-overwrite-"));
  const artifactPath = join(directory, "timeline.fcpxml");
  const outputPath = join(directory, "final.mp4");
  await writeFile(artifactPath, "source artifact");
  await writeFile(outputPath, "previous verified output");
  let rendererCalled = false;
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      rendererCalled = true;
      await writeFile(stagingPath, "replacement output");
    },
    probe: async () => ({ durationSeconds: 0, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const source = {
    kind: "fcpxml-artifact" as const,
    artifactPath,
    target: {
      projectId: "project-1",
      sequenceId: "sequence-1",
      digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
    },
  };

  const refused = provider.start({ source, outputPath, preset: "master" });
  await assert.rejects(refused.result(), /BACKGROUND_RENDER_OUTPUT_EXISTS/);
  assert.equal(rendererCalled, false);
  assert.equal(await readFile(outputPath, "utf8"), "previous verified output");

  const invalidReplacement = provider.start({ source, outputPath, preset: "master", overwrite: true });
  await assert.rejects(invalidReplacement.result(), /BACKGROUND_RENDER_VERIFICATION_FAILED/);
  assert.equal(await readFile(outputPath, "utf8"), "previous verified output");
});

test("background renderer rejects an output created during rendering", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-background-race-"));
  const artifactPath = join(directory, "timeline.fcpxml");
  const outputPath = join(directory, "final.mp4");
  await writeFile(artifactPath, "source artifact");
  const provider = new BackgroundRenderExportProvider({
    enabled: true,
    renderer: async ({ stagingPath }) => {
      await writeFile(outputPath, "concurrent output");
      await writeFile(stagingPath, "rendered output");
    },
    probe: async () => ({ durationSeconds: 1, width: 1920, height: 1080, frameRate: 30, hasAudio: false }),
  });
  const job = provider.start({
    source: {
      kind: "fcpxml-artifact",
      artifactPath,
      target: {
        projectId: "project-1",
        sequenceId: "sequence-1",
        digest: `sha256:${createHash("sha256").update("source artifact").digest("hex")}`,
      },
    },
    outputPath,
    preset: "master",
  });

  await assert.rejects(job.result(), /BACKGROUND_RENDER_OUTPUT_EXISTS/);
  assert.equal(await readFile(outputPath, "utf8"), "concurrent output");
});
