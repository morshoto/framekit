import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { FcpxmlDocumentAdapter, FinalCutLiveAdapter, FinalCutProjectPublisher, parseFinalCutProjectPublishRoute } from "@framekit/final-cut";
import { readPersistedFinalCutPublishJobStatus } from "../../../adapters/final-cut/typescript/src/publisher.js";
import type { EditorLiveState } from "@framekit/runtime";

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

test("headless publish preparation does not require a managed FCPXML path", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-headless-source-"));
  const artifactPath = join(directory, "approved.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="source-project" name="Published Project"><sequence uid="source-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(artifactPath, source);
  try {
    const publisher = new FinalCutProjectPublisher({
      headlessSourceVerifier: async () => ({ targetLibraryUid: "artifact-library", sourceMediaDigests: [] }),
    });
    const job = await publisher.preparePublish({
      sourceTransactionId: "headless-rough-cut:run-1",
      artifactPath,
      artifactDigest: digest(source),
      targetLibraryPath: join(directory, "New Library.fcpbundle"),
    });
    assert.equal(job.state, "awaiting-confirmation");
    assert.equal(job.sourcePath, artifactPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("publish route configuration is explicit and rejects unknown routes", () => {
  assert.equal(parseFinalCutProjectPublishRoute(undefined, true), "background-document-open");
  assert.equal(parseFinalCutProjectPublishRoute(undefined, false), "headed-apple-event");
  assert.equal(parseFinalCutProjectPublishRoute("headed-apple-event", true), "headed-apple-event");
  assert.equal(parseFinalCutProjectPublishRoute("background-document-open", false), "background-document-open");
  assert.throws(() => parseFinalCutProjectPublishRoute("fallback", true), /FRAMEKIT_FINAL_CUT_PUBLISH_ROUTE_INVALID/);
});

test("publisher readiness requires live verification, target binding, and canonical readback", () => {
  const liveState = async (): Promise<EditorLiveState> => {
    throw new Error("readiness inspection must not query Final Cut");
  };
  const readCanonicalSnapshot = async () => {
    throw new Error("readiness inspection must not read Final Cut");
  };
  const targetBinding = async () => ({ projectId: "project-1", sequenceId: "sequence-1" });
  const ready = new FinalCutProjectPublisher({
    enabled: true,
    sourcePath: "/tmp/source.fcpxml",
    liveState,
    targetBinding,
    readCanonicalSnapshot,
  });
  assert.deepEqual(ready.inspectReadiness(), {
    available: true,
    targetBindingAvailable: true,
    reasons: [],
  });

  const missingBinding = new FinalCutProjectPublisher({
    enabled: true,
    sourcePath: "/tmp/source.fcpxml",
    liveState,
    readCanonicalSnapshot,
  });
  assert.deepEqual(missingBinding.inspectReadiness(), {
    available: false,
    targetBindingAvailable: false,
    reasons: [{
      code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
      message: "No native provider can bind the imported artifact to a created target",
    }],
  });
  const missingReadback = new FinalCutProjectPublisher({
    enabled: true,
    sourcePath: "/tmp/source.fcpxml",
    liveState,
    targetBinding,
  });
  assert.deepEqual(missingReadback.inspectReadiness(), {
    available: false,
    targetBindingAvailable: true,
    reasons: [{
      code: "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE",
      message: "Headed canonical timeline readback is unavailable",
    }],
  });

  const missingLiveState = new FinalCutProjectPublisher({
    enabled: true,
    sourcePath: "/tmp/source.fcpxml",
    targetBinding,
    readCanonicalSnapshot,
  });
  assert.deepEqual(missingLiveState.inspectReadiness(), {
    available: false,
    targetBindingAvailable: true,
    reasons: [{
      code: "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE",
      message: "Live Final Cut project and sequence verification is unavailable",
    }],
  });
});

const activeBaseline = {
  project: { id: "old-project", name: "Existing" },
  sequence: { id: "old-sequence", name: "Existing", startTime: { value: "0", timescale: "1" },
    duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
};

function createPublisherForTest(options: ConstructorParameters<typeof FinalCutProjectPublisher>[0]) {
  const sourcePath = options.sourcePath;
  return new FinalCutProjectPublisher({
    ...options,
    readCanonicalSnapshot: options.readCanonicalSnapshot
      ?? (sourcePath ? () => new FcpxmlDocumentAdapter(sourcePath, undefined, {
        allowMissingImmutableIdsForReadback: true,
      }).readProject() : undefined),
  });
}

async function publishDirectFixture(directory: string, targetLibraryPath?: string) {
  const publishJobsDirectory = join(directory, "jobs");
  const artifactDirectory = join(directory, "artifact with spaces");
  await mkdir(artifactDirectory);
  const sourcePath = join(artifactDirectory, "published project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="published-project" name="Published Edit"><sequence uid="published-sequence" name="Published Sequence" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const scripts: string[] = [];
  let liveStateCalls = 0;
  const result = await createPublisherForTest({
    enabled: true, publishJobsDirectory,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async (script) => {
      scripts.push(script);
      return "imported";
    },
    targetBinding: async () => ({ projectId: "project-2", sequenceId: "sequence-2" }),
    liveState: async () => ({
      project: liveStateCalls++ === 0
        ? { id: "project-before", name: "Existing Project" }
        : { id: "project-2", name: "Published Edit" },
      sequence: liveStateCalls <= 1
        ? { id: "sequence-before", name: "Existing Sequence", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } }
        : { id: "sequence-2", name: "Published Sequence", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "0", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  }).publishNewProject({
    sourceTransactionId: "txn-publish-1",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath, confirm: true, confirmVerification: true,
  });

  return { result, scripts, sourcePath, publishJobsDirectory };
}

test("direct publish omits blank destinations and reads historical receipts", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "publish-blank-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { result, scripts, publishJobsDirectory } = await publishDirectFixture(directory, " \t ");
  assert.equal(result.targetLibraryPath, undefined);
  const [file] = (await readdir(publishJobsDirectory)).filter(name => name.endsWith(".json"));
  const path = join(publishJobsDirectory, file);
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.job.result.targetLibraryPath, undefined);
  record.job.result.targetLibraryPath = " \t ";
  const bytes = JSON.stringify(record);
  await writeFile(path, bytes);
  assert.equal((await readPersistedFinalCutPublishJobStatus(publishJobsDirectory, record.job.jobId)).state, "verified");
  assert.equal(await readFile(path, "utf8"), bytes);
  assert.equal(scripts.length, 1);
});

test("FCPXML publisher imports a validated artifact as a new project", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { result, scripts, sourcePath } = await publishDirectFixture(directory);
  assert.equal(result.verified, true);
  assert.equal(result.semanticReadback.verified, true);
  assert.equal(result.semanticReadback.expectedDigest, result.semanticReadback.observedDigest);
  assert.deepEqual(result.sourceMediaIntegrity, { unchanged: true, digests: [] });
  assert.equal(result.sourceTransactionId, "txn-publish-1");
  assert.equal(result.projectName, "Published Edit");
  assert.equal(result.liveProject, "Published Edit");
  assert.equal(result.liveSequence, "Published Sequence");
  assert.deepEqual(result.sourceTarget, { kind: "artifact", artifactPath: sourcePath });
  assert.deepEqual(result.createdTarget, {
    kind: "editor.project",
    projectId: "project-2",
    sequenceId: "sequence-2",
    projectName: "Published Edit",
    sequenceName: "Published Sequence",
  });
  assert.deepEqual(result.activeProject, {
    before: { id: "project-before", name: "Existing Project" },
    after: { id: "project-2", name: "Published Edit" },
    changed: true,
  });
  assert.match(scripts[0], /tell application "Final Cut Pro"\s+activate\s+open POSIX file ".*published project\.fcpxml"\s+end tell/);
  assert.doesNotMatch(scripts[0], /System Events|Import XML|key code|keystroke/);
  assert.equal(scripts[0].includes(sourcePath), false);
  assert.equal(scripts[0].includes("delay 0.4"), false);
  assert.match(scripts[0], /published project\.fcpxml/);
  await assert.rejects(readFile(result.importedPath), /ENOENT/);
});

test("native FCPXML handoff targets a new library and preserves the approved source", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-library-target-"));
  const sourcePath = join(directory, "approved.fcpxml");
  const targetLibraryPath = join(directory, "Native $1 Handoff.fcpbundle");
  const source = '<?xml version="1.0"?><fcpxml version="1.11"><resources/><import-options><option key="library location" value="file:///old.fcpbundle"/><option key="use-source-media" value="1"/></import-options><library><event><project uid="project-target" name="Target Project"><sequence uid="sequence-target" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let deliveredPath: string | undefined;
  let deliveredXml: string | undefined;
  let liveStateCalls = 0;
  const result = await createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    documentDelivery: {
      deliverFcpxml: async ({ artifactPath, targetLibraryLocation, activates }) => {
        deliveredPath = artifactPath;
        deliveredXml = await readFile(artifactPath, "utf8");
        assert.equal(targetLibraryLocation, targetLibraryPath);
        assert.equal(activates, false);
        return {
          status: "dispatched",
          route: "background-document-open",
          attempted: true,
          imported: false,
          requestedActivates: false,
          activation: "preserved",
          ui: "unknown",
          target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" },
        };
      },
    },
    targetBinding: async () => ({
      projectId: "native-project",
      sequenceId: "native-sequence",
      libraryId: "native-library",
      eventId: "native-event",
      libraryPath: targetLibraryPath,
    }),
    liveState: async () => ({
      project: liveStateCalls++ === 0
        ? { id: "old-project", name: "Existing" }
        : { id: "native-project", name: "Target Project" },
      sequence: liveStateCalls <= 1
        ? { id: "old-sequence", name: "Old Sequence", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } }
        : { id: "native-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
    }),
  }).publishNewProject({
    sourceTransactionId: "txn-native-target",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
    confirm: true, confirmVerification: true,
  });

  assert.ok(deliveredPath);
  assert.notEqual(deliveredPath, sourcePath);
  assert.match(deliveredXml ?? "", /<option key="library location" value="file:\/\//);
  assert.match(deliveredXml ?? "", /Native%20\$1%20Handoff\.fcpbundle/);
  assert.match(deliveredXml ?? "", /<option key="use-source-media" value="1"\/>/);
  assert.equal((deliveredXml?.match(/key="library location"/g) ?? []).length, 1);
  assert.equal(await readFile(sourcePath, "utf8"), source);
  assert.equal(result.delivery?.status, "dispatched");
  assert.equal(result.importedDigest, digest(deliveredXml ?? ""));
  assert.notEqual(result.importedDigest, digest(source));
  assert.equal(result.targetLibraryPath, targetLibraryPath);
  assert.deepEqual(result.createdTarget, {
    kind: "editor.project",
    projectId: "native-project",
    sequenceId: "native-sequence",
    libraryId: "native-library",
    eventId: "native-event",
    libraryPath: targetLibraryPath,
    projectName: "Target Project",
    sequenceName: "Main",
  });
  assert.notEqual(result.createdTarget.projectId, "project-target");
  assert.notEqual(result.createdTarget.sequenceId, "sequence-target");
});

test("native FCPXML preview rejects an existing library before dispatch", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-existing-library-"));
  const sourcePath = join(directory, "approved.fcpxml");
  const targetLibraryPath = join(directory, "Existing.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Existing Target"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  await mkdir(targetLibraryPath);
  let dispatchCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: {
      deliverFcpxml: async () => {
        dispatchCalled = true;
        throw new Error("dispatch must not run for an existing library path");
      },
    },
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => ({ revision: { id: "revision", sequence: 1, timestamp: new Date(0).toISOString() } }),
  });

  await assert.rejects(publisher.preparePublish({
    sourceTransactionId: "txn-existing-library",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  }), /PUBLISH_TARGET_LIBRARY_EXISTS/);
  assert.equal(dispatchCalled, false);
});

test("native FCPXML execution rechecks the new library path after preview", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-library-race-"));
  const sourcePath = join(directory, "approved.fcpxml");
  const targetLibraryPath = join(directory, "Reserved.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Reserved Target"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let dispatchCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: {
      deliverFcpxml: async () => {
        dispatchCalled = true;
        throw new Error("dispatch must not run after the destination appears");
      },
    },
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => ({ revision: { id: "revision", sequence: 1, timestamp: new Date(0).toISOString() } }),
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-library-race",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });
  await mkdir(targetLibraryPath);

  const result = await publisher.executePublishJob(prepared.jobId, true);

  assert.equal(result.state, "failed");
  assert.equal(result.error?.code, "PUBLISH_TARGET_LIBRARY_EXISTS");
  assert.equal(dispatchCalled, false);
});

test("FCPXML publisher uses the native document-open delivery boundary", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-document-open-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Background Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Background Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const deliveries: Array<{ artifactPath: string; targetLibraryLocation?: string; activates: boolean }> = [];
  let liveStateCalls = 0;

  const result = await createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: {
      deliverFcpxml: async (request) => {
        deliveries.push(request);
        return {
          status: "dispatched",
          route: "background-document-open",
          attempted: true,
          imported: false,
          requestedActivates: request.activates,
          activation: "preserved",
          ui: "none",
          target: { requestedLibraryLocation: request.targetLibraryLocation, guarantee: "requested-unverified" },
        };
      },
    },
    targetBinding: async () => ({ projectId: "project-imported", sequenceId: "sequence-imported", libraryPath: targetLibraryPath }),
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => {
      throw new Error("Accessibility fallback must not run");
    },
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "project-imported" : "project-before", name: imported ? "Background Project" : "Existing" },
        sequence: {
          id: imported ? "sequence-imported" : "sequence-before",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  }).publishNewProject({
    sourceTransactionId: "txn-document-open",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
    confirm: true, confirmVerification: true,
  });

  assert.equal(result.verified, true);
  assert.deepEqual(deliveries, [{ artifactPath: result.importedPath, targetLibraryLocation: targetLibraryPath, activates: false }]);
  assert.equal(result.delivery?.route, "background-document-open");
  assert.equal(result.delivery?.status, "dispatched");
  assert.equal(result.delivery?.requestedActivates, false);
  assert.equal(result.delivery?.activation, "preserved");
});

test("FCPXML publisher does not fallback after an attempted background open", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-headed-fallback-"));
  const sourcePath = join(directory, "project.fcpxml");
  const disabledTargetLibraryPath = join(directory, "Fallback Disabled.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Fallback Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  const failedDelivery = {
    deliverFcpxml: async (request: { targetLibraryLocation?: string; activates: boolean }) => ({
      status: "failed" as const,
      route: "background-document-open" as const,
      attempted: true,
      imported: false,
      requestedActivates: request.activates,
      activation: "unknown" as const,
      ui: "unknown" as const,
      target: { requestedLibraryLocation: request.targetLibraryLocation, guarantee: "requested-unverified" as const },
      error: { code: "FINAL_CUT_DELIVERY_OPEN_FAILED", message: "Final Cut could not open the staged document" },
    }),
  };
  let liveStateCalls = 0;
  const fallbackScripts: string[] = [];
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: failedDelivery,
    publishRoute: "background-document-open",
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    targetBinding: async () => ({ projectId: "fallback-project", sequenceId: "fallback-sequence", libraryPath: disabledTargetLibraryPath }),
    liveState: async () => {
      liveStateCalls += 1;
      return { ...activeBaseline, revision: { id: `before-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() } };
    },
    executor: async (script) => {
      fallbackScripts.push(script);
      return "opened";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-attempted-headed-fallback",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath: disabledTargetLibraryPath,
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_VERIFICATION_PENDING/);
  assert.deepEqual(fallbackScripts, []);
  assert.equal(liveStateCalls, 1);
});

test("FCPXML publisher previews and dispatches the selected headed route once", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-selected-route-"));
  const sourcePath = join(directory, "selected route.fcpxml");
  const targetLibraryPath = join(directory, "Approved Target.fcpbundle");
  const publishJobsDirectory = join(directory, "publish-jobs");
  const source = '<fcpxml version="1.11"><library><event><project name="Selected Route"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  let liveStateCalls = 0;
  const appleScripts: string[] = [];
  let stagedXml = "";
  let backgroundDeliveries = 0;
  let dispatchMarks = 0;
  const options = {
    enabled: true,
    sourcePath,
    publishJobsDirectory,
    publishRoute: "headed-apple-event" as const,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    documentDelivery: {
      deliverFcpxml: async () => {
        backgroundDeliveries += 1;
        throw new Error("selected headed route must not use background delivery");
      },
    },
    executor: async (script: string) => {
      assert.equal(dispatchMarks, 1, "dispatch must be marked before native delivery");
      appleScripts.push(script);
      const stagedPath = /open POSIX file "([^"]+)"/.exec(script)?.[1];
      if (stagedPath) stagedXml = await readFile(stagedPath, "utf8");
      return "opened";
    },
    targetBinding: async (path: string | undefined) => ({
      projectId: "selected-project",
      sequenceId: "selected-sequence",
      libraryPath: path,
    }),
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "selected-project" : "existing-project", name: imported ? "Selected Route" : "Existing" },
        sequence: {
          id: imported ? "selected-sequence" : "existing-sequence",
          name: "Main",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  } as ConstructorParameters<typeof FinalCutProjectPublisher>[0];
  const publisher = createPublisherForTest(options);
  const preview = await publisher.preparePublish({
    sourceTransactionId: "txn-selected-route",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });

  assert.equal((preview.handoff as { route?: string }).route, "headed-apple-event");
  assert.match(preview.handoff.reason, /activates Final Cut Pro/i);
  const restartedPublisher = createPublisherForTest({
    ...options,
    publishRoute: "background-document-open",
  });
  assert.equal(restartedPublisher.getPublishJob(preview.jobId).handoff.route, "headed-apple-event");
  assert.equal((await restartedPublisher.trackNativeDispatch(() => restartedPublisher.executePublishJob(preview.jobId, true), () => { dispatchMarks += 1; })).state, "verification-pending");
  assert.equal((await restartedPublisher.trackNativeDispatch(() => restartedPublisher.executePublishJob(preview.jobId, true, true), () => { dispatchMarks += 1; })).state, "verified");
  assert.equal(dispatchMarks, 1, "verification must not dispatch a second import");
  assert.equal(backgroundDeliveries, 0);
  assert.equal(appleScripts.length, 1);
  assert.match(appleScripts[0] ?? "", /open POSIX file ".*selected route\.fcpxml"/);
  assert.match(appleScripts[0] ?? "", /tell application "Final Cut Pro"\s+activate/);
  assert.doesNotMatch(appleScripts[0] ?? "", /System Events|Import XML|key code|keystroke/);
  assert.match(stagedXml, new RegExp(`key="library location" value="file://${targetLibraryPath.replaceAll(" ", "%20")}`));
  assert.equal(restartedPublisher.getPublishJob(preview.jobId).result?.delivery?.route, "headed-apple-event");
});

test("FCPXML publisher requires exact live identity for a library-bound target", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-library-identity-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Bound Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  for (const identity of [{}, { project: activeBaseline.project }, { sequence: activeBaseline.sequence },
    { ...activeBaseline, project: { id: " ", name: "Existing" } },
    { ...activeBaseline, sequence: { ...activeBaseline.sequence, id: "" } }]) {
    for (const targetLibraryPath of [undefined, join(directory, "Fresh.fcpbundle")]) {
      let dispatches = 0;
      const publisher = createPublisherForTest({
        enabled: true, sourcePath, verificationTimeoutMs: 0,
        liveState: async () => ({ ...identity, revision: { id: "rev", sequence: 1, timestamp: new Date(0).toISOString() } }),
        targetBinding: async () => ({ projectId: "p", sequenceId: "s" }),
        executor: async () => { dispatches++; return "imported"; },
      });
      const job = await publisher.preparePublish({ sourceTransactionId: "txn-baseline", artifactPath: sourcePath,
        artifactDigest: digest(source), targetLibraryPath });
      const blocked = await publisher.executePublishJob(job.jobId, true);
      assert.equal(blocked.error?.code, "FINAL_CUT_PUBLISH_STATE_UNAVAILABLE");
      assert.equal(dispatches, 0);
    }
  }

  const incompleteOrMismatchedStates: EditorLiveState[] = [
    { revision: { id: "revision", sequence: 2, timestamp: new Date(0).toISOString() } },
    { project: { id: "project-bound", name: "Bound Project" }, revision: { id: "revision", sequence: 2, timestamp: new Date(0).toISOString() } },
    {
      project: { id: "wrong-project", name: "Bound Project" },
      sequence: { id: "wrong-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "revision", sequence: 2, timestamp: new Date(0).toISOString() },
    },
    {
      project: { id: "project-bound", name: "Other Project" },
      sequence: { id: "sequence-bound", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "revision", sequence: 2, timestamp: new Date(0).toISOString() },
    },
  ];

  for (const [index, invalidState] of incompleteOrMismatchedStates.entries()) {
    let dispatched = false;
    const targetLibraryPath = join(directory, `Bound Library ${index}.fcpbundle`);
    await assert.rejects(createPublisherForTest({
      enabled: true,
      sourcePath,
      verificationTimeoutMs: 0,
      pollIntervalMs: 0,
      executor: async () => { dispatched = true; return "imported"; },
      targetBinding: async () => ({
        projectId: "project-bound",
        sequenceId: "sequence-bound",
        libraryPath: targetLibraryPath,
      }),
      liveState: async () => dispatched ? invalidState : { ...activeBaseline, revision: invalidState.revision },
    }).publishNewProject({
      sourceTransactionId: "txn-library-identity",
      artifactPath: sourcePath,
      artifactDigest: digest(source),
      targetLibraryPath,
      confirm: true, confirmVerification: true,
    }), /FINAL_CUT_PUBLISH_(?:TARGET_MISMATCH|VERIFICATION_FAILED)/);
  }
});

test("FCPXML publisher reserves a library path across independent publisher instances", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-library-reservation-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Reserved Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Reserved Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let dispatchStarted!: () => void;
  let releaseDispatch!: () => void;
  const dispatchStartedPromise = new Promise<void>((resolve) => { dispatchStarted = resolve; });
  const dispatchBarrier = new Promise<void>((resolve) => { releaseDispatch = resolve; });
  let dispatchCount = 0;
  const beforeState: EditorLiveState = {
    project: { id: "project-before", name: "Existing" },
    sequence: { id: "sequence-before", name: "Existing", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    revision: { id: "revision-before", sequence: 1, timestamp: new Date(0).toISOString() },
  };
  const importedState: EditorLiveState = {
    project: { id: "project-reserved", name: "Reserved Project" },
    sequence: { id: "sequence-reserved", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    revision: { id: "revision-imported", sequence: 2, timestamp: new Date(1).toISOString() },
  };

  const makePublisher = (observesImport: boolean) => {
    let liveStateCalls = 0;
    return createPublisherForTest({
      enabled: true,
      sourcePath,
      verificationTimeoutMs: 0,
      pollIntervalMs: 0,
      documentDelivery: {
        deliverFcpxml: async (request) => {
          dispatchCount += 1;
          if (dispatchCount === 1) {
            dispatchStarted();
            await dispatchBarrier;
            await mkdir(targetLibraryPath);
          }
          return {
            status: "dispatched",
            route: "background-document-open",
            attempted: true,
            imported: false,
            requestedActivates: request.activates,
            activation: "preserved",
            ui: "none",
            target: { requestedLibraryLocation: request.targetLibraryLocation, guarantee: "requested-unverified" },
          };
        },
      },
      targetBinding: async () => ({ projectId: "project-reserved", sequenceId: "sequence-reserved", libraryPath: targetLibraryPath }),
      liveState: async () => {
        liveStateCalls += 1;
        return liveStateCalls === 1 || !observesImport ? beforeState : importedState;
      },
    });
  };

  const firstPublisher = makePublisher(true);
  const secondPublisher = makePublisher(false);
  const firstJob = await firstPublisher.preparePublish({ sourceTransactionId: "txn-reservation-first", artifactPath: sourcePath, artifactDigest: digest(source), targetLibraryPath });
  const secondJob = await secondPublisher.preparePublish({ sourceTransactionId: "txn-reservation-second", artifactPath: sourcePath, artifactDigest: digest(source), targetLibraryPath });

  const firstExecution = firstPublisher.executePublishJob(firstJob.jobId, true);
  await dispatchStartedPromise;
  let secondResult;
  try {
    secondResult = await secondPublisher.executePublishJob(secondJob.jobId, true);
  } finally {
    releaseDispatch();
  }
  const firstPending = await firstExecution;
  assert.equal(firstPending.state, "verification-pending");
  const firstResult = await firstPublisher.executePublishJob(firstJob.jobId, true, true);

  assert.equal(secondResult.state, "failed");
  assert.equal(secondResult.retryable, false);
  assert.equal(secondResult.error?.code, "PUBLISH_TARGET_LIBRARY_RESERVED");
  assert.equal(firstResult.state, "verified");
  assert.equal(dispatchCount, 1);
});

test("FCPXML publisher recovers a dead reservation only when its target is absent", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-stale-reservation-"));
  const sourcePath = join(directory, "project.fcpxml");
  const canonicalTargetParent = join(directory, "canonical-target-parent");
  const aliasedTargetParent = join(directory, "aliased-target-parent");
  await mkdir(canonicalTargetParent);
  await symlink(canonicalTargetParent, aliasedTargetParent, "dir");
  const targetLibraryPath = join(aliasedTargetParent, "Stale Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Stale Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const reservationPath = await reservationPathFor(targetLibraryPath);
  await writeFile(reservationPath, JSON.stringify({
    reservationId: "abandoned-reservation",
    phase: "reserved",
    targetLibraryPath: join(await realpath(aliasedTargetParent), basename(targetLibraryPath)),
    // This is outside the PID range used by supported macOS and Linux runners.
    pid: 2_147_483_647,
    createdAt: new Date(0).toISOString(),
  }));
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => "imported",
    targetBinding: async () => ({ projectId: "project-stale", sequenceId: "sequence-stale", libraryPath: targetLibraryPath }),
    liveState: async () => liveStateCalls++ === 0
      ? { ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }
      : {
        project: { id: "project-stale", name: "Stale Project" },
        sequence: { id: "sequence-stale", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
        revision: { id: "after", sequence: 2, timestamp: new Date(1).toISOString() },
      },
  });

  const result = await publisher.publishNewProject({
    sourceTransactionId: "txn-stale-reservation",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
    confirm: true, confirmVerification: true,
  });

  assert.equal(result.verified, true);
  assert.match(await readFile(reservationPath, "utf8"), /dispatch-attempted/);
});

test("FCPXML publisher allows only one process to recover a stale library reservation", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-concurrent-recovery-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Concurrent Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Concurrent Project"><sequence name="Main" /></project></event></library></fcpxml>';
  const rendezvous = join(directory, "rendezvous");
  await mkdir(rendezvous);
  await writeFile(sourcePath, source);
  const reservationPath = await reservationPathFor(targetLibraryPath);
  await writeFile(reservationPath, JSON.stringify({
    reservationId: "abandoned-concurrent-reservation",
    phase: "reserved",
    targetLibraryPath: join(await realpath(dirname(targetLibraryPath)), basename(targetLibraryPath)),
    pid: 2_000_000_000,
    createdAt: new Date(0).toISOString(),
  }));

  const workerSource = `
    import { access, mkdir, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { FcpxmlDocumentAdapter, FinalCutProjectPublisher } from "@framekit/final-cut";
    const { sourcePath, targetLibraryPath, rendezvous, workerId } = process.env;
    const marker = (name) => join(rendezvous, name);
    const exists = async (path) => { try { await access(path); return true; } catch { return false; } };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(marker("ready-" + workerId), "ready");
    while (!(await exists(marker("start")))) await pause();
    let stateCalls = 0;
    const publisher = new FinalCutProjectPublisher({
      enabled: true,
      sourcePath,
      verificationTimeoutMs: 0,
      pollIntervalMs: 0,
      executor: async () => {
        await writeFile(marker("started-" + workerId), "started");
        while (!(await exists(marker("release")))) await pause();
        await mkdir(targetLibraryPath);
        return "imported";
      },
      targetBinding: async () => ({ projectId: "project-" + workerId, sequenceId: "sequence-" + workerId, libraryPath: targetLibraryPath }),
      readCanonicalSnapshot: async () => new FcpxmlDocumentAdapter(sourcePath, undefined, {
        allowMissingImmutableIdsForReadback: true,
      }).readProject(),
      liveState: async () => stateCalls++ === 0
        ? { ...${JSON.stringify(activeBaseline)}, revision: { id: "before-" + workerId, sequence: 1, timestamp: new Date(0).toISOString() } }
        : {
          project: { id: "project-" + workerId, name: "Concurrent Project" },
          sequence: { id: "sequence-" + workerId, name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
          revision: { id: "after-" + workerId, sequence: 2, timestamp: new Date(1).toISOString() },
        },
    });
    try {
      const result = await publisher.publishNewProject({
        sourceTransactionId: "txn-concurrent-" + workerId,
        artifactPath: sourcePath,
        artifactDigest: ${JSON.stringify(digest(source))},
        targetLibraryPath,
        confirm: true, confirmVerification: true,
      });
      process.stdout.write("verified:" + result.createdTarget.projectId);
    } catch (error) {
      process.stdout.write("error:" + (error instanceof Error ? error.message : String(error)));
    }
  `;
  const workerCount = 6;
  let closedWorkers = 0;
  const workers = Array.from({ length: workerCount }, (_, index) => {
    const workerId = String(index);
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", workerSource], {
      cwd: process.cwd(),
      env: { ...process.env, sourcePath, targetLibraryPath, rendezvous, workerId },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const closed = new Promise<{ code: number | null; output: string; errors: string }>((resolve) => {
      child.once("close", (code) => {
        closedWorkers += 1;
        resolve({ code, output, errors });
      });
    });
    return { child, closed };
  });

  const waitFor = async (predicate: (names: string[]) => boolean, description: string): Promise<string[]> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const names = await readdir(rendezvous);
      if (predicate(names)) return names;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for publisher workers: ${description}`);
  };

  try {
    await waitFor((names) => names.filter((name) => name.startsWith("ready-")).length === workerCount, "all workers ready");
    await writeFile(join(rendezvous, "start"), "start");
    const attempted = await waitFor((names) => closedWorkers + names.filter((name) => name.startsWith("started-")).length === workerCount, "all workers to reserve or reject");
    const started = attempted.filter((name) => name.startsWith("started-"));
    await writeFile(join(rendezvous, "release"), "release");
    const results = await Promise.all(workers.map(({ closed }) => closed));

    assert.equal(started.length, 1, `only one process may import; started: ${started.join(", ")}; results: ${JSON.stringify(results)}`);
    assert.equal(results.filter(({ output }) => output.startsWith("verified:")).length, 1);
    assert.equal(results.filter(({ output }) => output.startsWith("error:PUBLISH_TARGET_LIBRARY_RESERVED:")).length, workerCount - 1);
    assert.deepEqual(results.map(({ code }) => code), Array(workerCount).fill(0));
    assert.deepEqual(results.filter(({ errors }) => errors.length > 0), []);
  } finally {
    await writeFile(join(rendezvous, "start"), "start").catch(() => undefined);
    await writeFile(join(rendezvous, "release"), "release").catch(() => undefined);
    for (const { child } of workers) child.kill();
  }
});

test("FCPXML publisher keeps malformed, legacy and live-process reservations", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-protected-reservation-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Protected Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  for (const index of [0, 1, 2]) {
    const targetLibraryPath = join(directory, `Protected Library ${index}.fcpbundle`);
    const reservationPath = await reservationPathFor(targetLibraryPath);
    const contents = index === 0
      ? "not-json"
      : JSON.stringify({ reservationId: "protected-reservation", targetLibraryPath, pid: index === 1 ? process.pid : 2_147_483_647, ...(index === 1 ? { phase: "reserved" } : {}) });
    await writeFile(reservationPath, contents);
    const publisher = createPublisherForTest({
      enabled: true,
      sourcePath,
      executor: async () => "must not import",
      targetBinding: async () => ({ projectId: "project-protected", sequenceId: "sequence-protected" }),
      liveState: async () => ({ ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
    });

    await assert.rejects(publisher.publishNewProject({
      sourceTransactionId: `txn-protected-reservation-${index}`,
      artifactPath: sourcePath,
      artifactDigest: digest(source),
      targetLibraryPath,
      confirm: true, confirmVerification: true,
    }), /PUBLISH_TARGET_LIBRARY_RESERVED/);
    assert.equal(await readFile(reservationPath, "utf8"), contents);
  }
});

test("FCPXML direct publish transfers an ambiguous reservation to a resumable job", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-direct-recovery-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Pending Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Pending Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => { throw new Error("native import outcome is uncertain"); },
    targetBinding: async () => ({ projectId: "project-pending", sequenceId: "sequence-pending", libraryPath: targetLibraryPath }),
    liveState: async () => liveStateCalls++ === 0
      ? { ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }
      : {
        project: { id: "project-pending", name: "Pending Project" },
        sequence: { id: "sequence-pending", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
        revision: { id: "after", sequence: 2, timestamp: new Date(1).toISOString() },
      },
  });

  let publishError: Error | undefined;
  try {
    await publisher.publishNewProject({
      sourceTransactionId: "txn-direct-pending",
      artifactPath: sourcePath,
      artifactDigest: digest(source),
      targetLibraryPath,
      confirm: true, confirmVerification: true,
    });
  } catch (error) {
    publishError = error as Error;
  }
  const jobId = publishError?.message.match(/publish job ([\w-]+)/)?.[1];

  assert.ok(jobId, "direct publish failure should expose its verification job id");
  assert.equal(publisher.getPublishJob(jobId).state, "verification-pending");
  assert.match(await readFile(await reservationPathFor(targetLibraryPath), "utf8"), /reservationId/);
  const resumed = await publisher.executePublishJob(jobId, true, true);
  assert.equal(resumed.state, "verified");
  assert.match(await readFile(await reservationPathFor(targetLibraryPath), "utf8"), /dispatch-attempted/);
});

test("retained direct publish reports headed verification when document delivery is configured", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-direct-mode-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Pending Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Pending Project"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: {
      deliverFcpxml: async () => { throw new Error("native import outcome is uncertain"); },
    },
    targetBinding: async () => ({ projectId: "project-pending", sequenceId: "sequence-pending" }),
    liveState: async () => ({ ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
  });

  let publishError: Error | undefined;
  try {
    await publisher.publishNewProject({
      sourceTransactionId: "txn-direct-mode",
      artifactPath: sourcePath,
      artifactDigest: digest(source),
      targetLibraryPath,
      confirm: true, confirmVerification: true,
    });
  } catch (error) {
    publishError = error as Error;
  }
  const jobId = publishError?.message.match(/publish job ([\w-]+)/)?.[1];
  assert.ok(jobId, "direct publish failure should expose its verification job id");
  const job = publisher.getPublishJob(jobId);
  assert.equal(job.state, "verification-pending");
  assert.equal(job.executionMode, "headed-only");
  assert.equal(job.handoff.mode, "headed-only");
  assert.equal(job.handoff.backgroundSupported, false);
});

async function reservationPathFor(targetLibraryPath: string): Promise<string> {
  const requestedTarget = resolve(targetLibraryPath);
  const parent = await realpath(dirname(requestedTarget));
  const targetName = basename(requestedTarget).normalize("NFC");
  const reservationKey = join(parent, targetName);
  const normalizedKey = process.platform === "darwin" ? reservationKey.toLowerCase() : reservationKey;
  return join(parent, `.framekit-publish-${digest(normalizedKey)}.lock`);
}

test("FCPXML publisher exposes target selection as an interaction-required boundary", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-document-target-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Target Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Needs Target"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;
  let headedFallbackCalled = false;

  await assert.rejects(createPublisherForTest({
    enabled: true,
    sourcePath,
    documentDelivery: {
      deliverFcpxml: async () => ({
        status: "user-interaction-required",
        route: "background-document-open",
        attempted: false,
        imported: false,
        requestedActivates: false,
        activation: "unknown",
        ui: "prompted",
        target: { guarantee: "unavailable" },
        error: {
          code: "FINAL_CUT_DELIVERY_TARGET_UNAVAILABLE",
          message: "Choose a Final Cut library before delivery",
        },
      }),
    },
    executor: async () => {
      headedFallbackCalled = true;
      return "unexpected";
    },
    targetBinding: async () => ({ projectId: "project-imported", sequenceId: "sequence-imported" }),
    liveState: async () => {
      liveStateCalls += 1;
      return { ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } };
    },
  }).publishNewProject({
    sourceTransactionId: "txn-document-target",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_DELIVERY_TARGET_UNAVAILABLE/);

  assert.equal(liveStateCalls, 1);
  assert.equal(headedFallbackCalled, false);
});

test("FCPXML publisher rejects a stale active project with matching names", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-stale-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Shared Name"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const staleState = {
    project: { id: "old-project", name: "Shared Name" },
    sequence: { id: "old-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    revision: { id: "rev-stale", sequence: 1, timestamp: new Date(0).toISOString() },
  };

  await assert.rejects(createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => "imported",
    targetBinding: async () => ({ projectId: "new-project", sequenceId: "new-sequence" }),
    liveState: async () => staleState,
  }).publishNewProject({
    sourceTransactionId: "txn-stale",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_TARGET_MISMATCH/);
});

test("FCPXML publisher requires live project and sequence verification", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-state-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  await assert.rejects(createPublisherForTest({
    enabled: true,
    sourcePath,
    executor: async () => "imported",
  }).publishNewProject({
    sourceTransactionId: "txn-no-state",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE/);
});

test("FCPXML publisher is unavailable without live project verification", () => {
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath: "/tmp/managed.fcpxml",
  });

  assert.equal(publisher.isAvailable(), false);
});

test("FCPXML publisher refuses to import without headed semantic readback", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-readback-unavailable-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="readback-project" name="Readback"><sequence uid="readback-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = new FinalCutProjectPublisher({
    enabled: true,
    sourcePath,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => ({ ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });

  assert.equal(publisher.isAvailable(), false);
  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-readback-unavailable",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE/);
  assert.equal(executorCalled, false);
});

test("FCPXML publisher refuses to import when approved source media is missing", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-media-missing-"));
  const sourcePath = join(directory, "project.fcpxml");
  const missingMediaPath = join(directory, "missing clip.mp4");
  const source = `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="${pathToFileURL(missingMediaPath).href}" duration="1s" hasVideo="1" /></resources><library><event><project uid="media-project" name="Media"><sequence uid="media-sequence" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>`;
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => ({ ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-media-missing",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_SOURCE_MEDIA_UNAVAILABLE/);
  assert.equal(executorCalled, false);
});

test("FCPXML publisher detects source media mutation during native publishing", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-media-changed-"));
  const sourcePath = join(directory, "project.fcpxml");
  const mediaPath = join(directory, "clip.mp4");
  await writeFile(mediaPath, "approved media bytes");
  const source = `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="${pathToFileURL(mediaPath).href}" duration="1s" hasVideo="1" /></resources><library><event><project uid="media-project" name="Media"><sequence uid="media-sequence" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>`;
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "native-project" : "before-project", name: imported ? "Media" : "Existing" },
        sequence: {
          id: imported ? "native-sequence" : "before-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
    executor: async () => {
      await writeFile(mediaPath, "changed media bytes");
      return "imported";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-media-changed",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_SOURCE_MEDIA_CHANGED/);
});

test("FCPXML publish success includes unchanged source media hashes", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-media-intact-"));
  const sourcePath = join(directory, "project.fcpxml");
  const mediaPath = join(directory, "clip.mp4");
  const mediaContent = "approved media bytes";
  await writeFile(mediaPath, mediaContent);
  const source = `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="${pathToFileURL(mediaPath).href}" duration="1s" hasVideo="1" /></resources><library><event><project uid="media-project" name="Media"><sequence uid="media-sequence" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>`;
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;
  const result = await createPublisherForTest({
    enabled: true,
    sourcePath,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "native-project" : "before-project", name: imported ? "Media" : "Existing" },
        sequence: {
          id: imported ? "native-sequence" : "before-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
    executor: async () => "imported",
  }).publishNewProject({
    sourceTransactionId: "txn-media-intact",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  });

  assert.deepEqual(result.sourceMediaIntegrity, {
    unchanged: true,
    digests: [{ source: mediaPath, sha256: digest(mediaContent) }],
  });
});

test("FCPXML publisher is unavailable when the production setup cannot bind a created target", () => {
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath: "/tmp/managed.fcpxml",
    documentDelivery: { deliverFcpxml: async () => ({
      status: "user-interaction-required",
      route: "background-document-open",
      attempted: false,
      imported: false,
      requestedActivates: false,
      activation: "unknown",
      ui: "none",
      target: { guarantee: "unavailable" },
    }) },
    liveState: async () => ({
      revision: { id: "revision", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  });

  assert.equal(publisher.isAvailable(), false);
});

test("FCPXML publisher refuses a direct import without a target-binding provider", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-unbound-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Unbound"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    liveState: async () => ({
      project: { id: "before-project", name: "Existing" },
      sequence: { id: "before-sequence", name: "Existing", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "before-revision", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-unbound",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  }), /FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE/);
  assert.equal(executorCalled, false);
});

test("FCPXML publisher waits for the imported project identity to settle", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-poll-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const states = [
    { project: { id: "before-project", name: "Existing" }, sequence: { id: "before-sequence", name: "Existing" } },
    { project: { id: "before-project", name: "Existing" }, sequence: { id: "before-sequence", name: "Existing" } },
    { project: { id: "imported-project", name: "Published Edit" }, sequence: { id: "imported-sequence", name: "Main" } },
  ];
  let stateIndex = 0;

  const result = await createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 100,
    pollIntervalMs: 0,
    executor: async () => "imported",
    targetBinding: async () => ({ projectId: "imported-project", sequenceId: "imported-sequence" }),
    liveState: async () => {
      const state = states[Math.min(stateIndex++, states.length - 1)]!;
      return {
        ...state,
        sequence: {
          ...state.sequence,
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${stateIndex}`, sequence: stateIndex, timestamp: new Date(0).toISOString() },
      };
    },
  }).publishNewProject({
    sourceTransactionId: "txn-poll",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  });

  assert.equal(result.createdTarget.projectId, "imported-project");
  assert.equal(result.createdTarget.sequenceId, "imported-sequence");
  assert.equal(stateIndex, 5);
});

test("FCPXML publisher retries transient live-state errors", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-transient-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;

  const result = await createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 100,
    pollIntervalMs: 0,
    executor: async () => "imported",
    targetBinding: async () => ({ projectId: "imported-project", sequenceId: "imported-sequence" }),
    liveState: async () => {
      liveStateCalls += 1;
      if (liveStateCalls === 2) throw new Error("temporary bridge unavailable");
      const imported = liveStateCalls >= 3;
      return {
        project: { id: imported ? "imported-project" : "before-project", name: imported ? "Published Edit" : "Existing" },
        sequence: {
          id: imported ? "imported-sequence" : "before-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  }).publishNewProject({
    sourceTransactionId: "txn-transient",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    confirm: true, confirmVerification: true,
  });

  assert.equal(result.createdTarget.projectId, "imported-project");
  assert.equal(result.createdTarget.sequenceId, "imported-sequence");
  assert.equal(liveStateCalls, 5);
});

test("FCPXML publisher rejects invalid artifacts before automation", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-invalid-"));
  const sourcePath = join(directory, "invalid.fcpxml");
  await writeFile(sourcePath, "not fcpxml");
  let called = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    executor: async () => {
      called = true;
      return "";
    },
  });
  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-invalid",
    artifactPath: sourcePath,
    artifactDigest: digest("not fcpxml"),
    confirm: true, confirmVerification: true,
  }), /PUBLISH_VALIDATION_FAILED/);
  assert.equal(called, false);
});

test("FCPXML publisher requires explicit confirmation before automation", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-confirmation-"));
  const sourcePath = join(directory, "project.fcpxml");
  await writeFile(sourcePath, '<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence /></project></event></library></fcpxml>');
  let called = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    executor: async () => {
      called = true;
      return "";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-publish-2",
    artifactPath: sourcePath,
    artifactDigest: digest('<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence /></project></event></library></fcpxml>'),
    confirm: false,
  }), /PUBLISH_CONFIRMATION_REQUIRED/);
  assert.equal(called, false);
});

test("FCPXML publisher names the supported runtime configuration when disabled", async () => {
  const publisher = createPublisherForTest({
    sourcePath: "/tmp/project.fcpxml",
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-disabled",
    artifactPath: "/tmp/project.fcpxml",
    artifactDigest: "unused",
    confirm: true, confirmVerification: true,
  }), /FRAMEKIT_EDITOR.*FRAMEKIT_FCPXML_PATH.*FRAMEKIT_FINAL_CUT_SOCKET/);
});

test("FCPXML publisher rejects an artifact path outside its managed source", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-target-"));
  const sourcePath = join(directory, "project.fcpxml");
  await writeFile(sourcePath, '<fcpxml version="1.11"><library><event><project name="Published Edit"><sequence /></project></event></library></fcpxml>');
  let called = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    executor: async () => {
      called = true;
      return "";
    },
  });

  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn-publish-3",
    artifactPath: join(directory, "other.fcpxml"),
    artifactDigest: "unused",
    confirm: true, confirmVerification: true,
  }), /PUBLISH_TARGET_MISMATCH/);
  assert.equal(called, false);
});

test("FCPXML publisher prepares a headed-only handoff without opening Final Cut", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-job-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-job" name="Publish Job"><sequence uid="sequence-job" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;

  const job = await createPublisherForTest({
    enabled: false,
    sourcePath,
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  }).preparePublish({
    sourceTransactionId: "txn-job",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  assert.match(job.jobId, /^publish-job-/);
  assert.equal(job.state, "awaiting-confirmation");
  assert.equal(job.nextAction, "confirm");
  assert.equal(job.retryable, false);
  assert.equal(job.executionMode, "headed-only");
  assert.deepEqual(job.sourceTarget, { kind: "artifact", artifactPath: sourcePath });
  assert.equal(job.sourceTransactionId, "txn-job");
  assert.equal(job.artifactDigest, digest(source));
  assert.equal(executorCalled, false);
});

test("FCPXML publish jobs remain resumable while Final Cut is unavailable", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-waiting-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-waiting" name="Waiting Publish"><sequence uid="sequence-waiting" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: false,
    sourcePath,
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-waiting",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  const waiting = await publisher.executePublishJob(prepared.jobId, true);

  assert.equal(waiting.jobId, prepared.jobId);
  assert.equal(waiting.state, "awaiting-final-cut");
  assert.equal(waiting.nextAction, "retry");
  assert.equal(waiting.retryable, true);
  assert.equal(waiting.createdTarget, undefined);
  assert.deepEqual(waiting.error, {
    code: "CAPABILITY_UNAVAILABLE",
    message: "Final Cut project publishing is unavailable; bring Final Cut Pro to the front and retry this job",
  });
  assert.deepEqual(publisher.getPublishJob(prepared.jobId), waiting);
  assert.equal(executorCalled, false);
  await assert.rejects(publisher.verifyPublishJob(prepared.jobId), /PUBLISH_VERIFICATION_ONLY_UNAVAILABLE/);
  assert.deepEqual(publisher.getPublishJob(prepared.jobId), waiting);
  assert.equal(executorCalled, false);
});

test("FCPXML publish jobs report success only after live target verification", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-verified-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-verified" name="Verified Publish"><sequence uid="sequence-verified" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalls = 0;
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => {
      executorCalls += 1;
      return "imported";
    },
    targetBinding: async () => ({ projectId: "project-created", sequenceId: "sequence-created" }),
    liveState: async () => {
      liveStateCalls += 1;
      const imported = liveStateCalls > 1;
      return {
        project: { id: imported ? "project-created" : "project-before", name: imported ? "Verified Publish" : "Existing" },
        sequence: {
          id: imported ? "sequence-created" : "sequence-before",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "10", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-verified",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  await assert.rejects(publisher.verifyPublishJob(prepared.jobId), /PUBLISH_VERIFICATION_ONLY_UNAVAILABLE/);
  assert.equal(executorCalls, 0, "verification-only must not dispatch a prepared job");
  const dispatched = await publisher.executePublishJob(prepared.jobId, true);
  assert.equal(dispatched.state, "verification-pending");
  const verified = await publisher.verifyPublishJob(prepared.jobId);
  assert.deepEqual(await publisher.verifyPublishJob(prepared.jobId), verified);
  assert.equal(executorCalls, 1, "verification and repeated inspection must not redispatch");

  assert.equal(verified.state, "verified");
  assert.equal(verified.nextAction, "none");
  assert.equal(verified.retryable, false);
  assert.equal(verified.result?.verified, true);
  assert.deepEqual(verified.createdTarget, {
    kind: "editor.project",
    projectId: "project-created",
    sequenceId: "sequence-created",
    projectName: "Verified Publish",
    sequenceName: "Main",
  });
  assert.deepEqual(verified.result?.sourceTarget, { kind: "artifact", artifactPath: sourcePath });
  assert.equal(executorCalls, 1);
  assert.equal(liveStateCalls, 4);
});

test("FCPXML publish jobs resume verification without importing twice", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-resume-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-resume" name="Resume Publish"><sequence uid="sequence-resume" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalls = 0;
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => {
      executorCalls += 1;
      return "imported";
    },
    targetBinding: async () => ({ projectId: "project-created", sequenceId: "sequence-created" }),
    liveState: async () => {
      liveStateCalls += 1;
      if (liveStateCalls === 2) throw new Error("temporary bridge unavailable");
      const imported = liveStateCalls > 2;
      return {
        project: { id: imported ? "project-created" : "project-before", name: imported ? "Resume Publish" : "Existing" },
        sequence: {
          id: imported ? "sequence-created" : "sequence-before",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "10", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-resume",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  const dispatched = await publisher.executePublishJob(prepared.jobId, true);
  assert.equal(dispatched.nextAction, "confirm-verification");
  const pending = await publisher.executePublishJob(prepared.jobId, true, true);

  assert.equal(pending.state, "verification-pending");
  assert.equal(pending.nextAction, "retry");
  assert.equal(pending.retryable, true);
  assert.equal(pending.createdTarget, undefined);
  assert.match(pending.error?.code ?? "", /FINAL_CUT_PUBLISH_STATE_UNAVAILABLE/);

  const resumed = await publisher.executePublishJob(prepared.jobId, true, true);

  assert.equal(resumed.state, "verified");
  assert.equal(resumed.result?.verified, true);
  assert.deepEqual(resumed.createdTarget, {
    kind: "editor.project",
    projectId: "project-created",
    sequenceId: "sequence-created",
    projectName: "Resume Publish",
    sequenceName: "Main",
  });
  assert.equal(executorCalls, 1);
  assert.equal(liveStateCalls, 5);
});

test("FCPXML publish jobs resume verification after publisher restart", () => verifyRestart(false));
test("fresh library imports once from an explicitly empty Final Cut session", () => verifyRestart(true));

test("approved opening selects the imported project once", () => verifyRestart(false, "inactive"));
test("approved opening preserves the already active project", () => verifyRestart(true, "active"));
test("approved opening rejects an unrelated active project", () => verifyRestart(false, "wrong"));

test("a cancelled library save spends dispatch without opening", () => verifyRestart(false, "cancel"));
test("a delayed catalog continues observing dialogs without redispatch", () => verifyRestart(false, "delayed"));

test("a contradicted opening stays inspection-only after restart even when the catalog reverts", async () => {
  for (const opening of ["inactive", "active", "delayed"] as const) {
    await verifyRestart(opening === "active", opening, true);
  }
});

async function verifyRestart(empty: boolean, opening?: "active" | "inactive" | "wrong" | "cancel" | "delayed", replaceEvent = false) {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-restart-resume-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "New Library.fcpbundle");
  const publishJobsDirectory = join(directory, "publish-jobs");
  const source = '<fcpxml version="1.11"><library><event name="Reviewed Event"><project uid="project-restart" name="Restart Publish"><sequence uid="sequence-restart" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let deliveryCalls = 0;
  let persistedJobId = "";
  let deliveryPath = "";
  const beforeState: EditorLiveState = {
    project: { id: "project-before", name: "Existing" },
    sequence: {
      id: "sequence-before",
      name: "Existing",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "10", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
    revision: { id: "revision-before", sequence: 1, timestamp: new Date(0).toISOString() },
  };
  const createdState: EditorLiveState = {
    project: { id: "project-created", name: "Restart Publish" },
    sequence: {
      id: "sequence-created",
      name: "Main",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "10", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
    revision: { id: "revision-created", sequence: 2, timestamp: new Date(1).toISOString() },
  };
  const publisherOptions = {
    enabled: true,
    sourcePath,
    publishJobsDirectory,
    verificationTimeoutMs: opening === "delayed" ? 2000 : 0,
    pollIntervalMs: 0,
    documentDelivery: {
      deliverFcpxml: async ({ artifactPath, targetLibraryLocation, activates }: { artifactPath: string; targetLibraryLocation?: string; activates: boolean }) => {
        deliveryCalls += 1;
        deliveryPath = artifactPath;
        const persisted = JSON.parse(await readFile(join(publishJobsDirectory, `${persistedJobId}.json`), "utf8")) as {
          runtime: { importAttempted: boolean; targetLibraryPath: string; reservationId?: string };
        };
        assert.equal(persisted.runtime.importAttempted, true, "the no-repeat marker must be durable before native dispatch");
        assert.equal(persisted.runtime.targetLibraryPath, targetLibraryPath);
        assert.ok(persisted.runtime.reservationId);
        assert.equal(targetLibraryLocation, targetLibraryPath);
        assert.equal(activates, false);
        return {
          status: "dispatched" as const,
          route: "background-document-open" as const,
          attempted: true,
          imported: false,
          requestedActivates: false,
          activation: "preserved" as const,
          ui: "unknown" as const,
          target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" as const },
        };
      },
    },
    targetBinding: async () => ({
      projectId: "project-created",
      sequenceId: "sequence-created",
      libraryId: "library-created",
      eventId: "event-created",
      libraryPath: targetLibraryPath,
    }),
  };
  if (empty) {
    for (const changeAt of [1, 2]) {
      let reads = 0;
      const guarded = createPublisherForTest({
        ...publisherOptions, requireEmptySession: true,
        liveState: async () => ++reads >= changeAt ? beforeState : bridgeFailure("NO_ACTIVE_SEQUENCE"),
      });
      const approval = await guarded.preparePublish({
        artifactPath: sourcePath, artifactDigest: digest(source), sourceTransactionId: "txn-empty", targetLibraryPath,
      });
      const restarted = createPublisherForTest({
        ...publisherOptions,
        liveState: async () => ++reads >= changeAt ? beforeState : bridgeFailure("NO_ACTIVE_SEQUENCE"),
      });
      persistedJobId = approval.jobId;
      const blocked = await restarted.executePublishJob(approval.jobId, true);
      assert.equal(blocked.error?.code, "PUBLISH_BASELINE_MISMATCH");
      assert.equal(deliveryCalls, 0);
    }
  }
  let observations = 0;
  let opens = 0;
  let foregrounds = 0;
  const createReadyPublisher = () => createPublisherForTest({
    ...publisherOptions,
    requireEmptySession: empty,
    targetBinding: async (_path, identity) => {
      if (opening) assert.equal(identity.eventName, "Reviewed Event");
      if (opening === "delayed" && observations < 2) throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: wait");
      return publisherOptions.targetBinding();
    },
    ...(opening ? { projectOpener: {
      preflight: async () => {},
      activate: async () => { foregrounds++; },
      completeImport: async (artifact: string, destination: string) => {
        observations++;
        assert.equal(artifact, deliveryPath);
        assert.equal(destination, join(await realpath(directory), basename(targetLibraryPath)));
        assert.equal(await readFile(artifact, "utf8"), source);
        if (opening === "cancel") throw new Error("FINAL_CUT_IMPORT_BLOCKED: save cancelled");
        return true;
      },
      open: async (request: { projectName: string }) => {
        assert.equal(request.projectName, "Restart Publish");
        opens++;
      },
    } } : {}),
    liveState: async () => {
      if (deliveryCalls && (opening === "active" || opens)) return createdState;
      if (deliveryCalls && opening === "wrong") return { ...beforeState, project: { id: "unexpected", name: "Unexpected" } };
      return empty ? bridgeFailure("NO_ACTIVE_SEQUENCE") : beforeState;
    },
  });
  const firstPublisher = createReadyPublisher();
  const prepared = await firstPublisher.preparePublish({
    sourceTransactionId: "txn-restart-resume",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });
  persistedJobId = prepared.jobId;
  if (opening) {
    const recordPath = join(publishJobsDirectory, prepared.jobId + ".json");
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    assert.equal(record.version, 2, "older executors must reject dialog approvals");
    await writeFile(recordPath, JSON.stringify({ ...record, version: 1 }));
    assert.throws(() => createPublisherForTest(publisherOptions), /PUBLISH_JOB_STORE_INVALID/);
    await writeFile(recordPath, JSON.stringify(record));
    assert.equal((await readPersistedFinalCutPublishJobStatus(publishJobsDirectory, prepared.jobId)).state, "awaiting-confirmation");
    assert.match(prepared.handoff.reason, /New.*Save.*Reviewed Event/);
    assert.match(prepared.handoff.reason, /foreground.*automatically open/i);
    await firstPublisher.preflightPublishJob(prepared.jobId);
    await writeFile(sourcePath, source + " ");
    await assert.rejects(firstPublisher.preflightPublishJob(prepared.jobId), /SOURCE_CHANGED|digest/i);
    await writeFile(sourcePath, source);
    assert.equal(deliveryCalls, 0);
  }

  if (empty) {
    for (const code of ["ACTIVE_SEQUENCE_UNAVAILABLE", "FINAL_CUT_LIVE_UNAVAILABLE"]) {
      const unavailable = createPublisherForTest({ ...publisherOptions, liveState: () => bridgeFailure(code) });
      assert.equal((await unavailable.executePublishJob(prepared.jobId, true)).state, "awaiting-final-cut");
      assert.equal(deliveryCalls, 0);
    }
  }
  // The unavailable publishers persisted newer job versions. Resume from disk.
  const ready = empty || opening ? createReadyPublisher() : firstPublisher;
  const pending = await ready.executePublishJob(prepared.jobId, true);
  if (opening) {
    assert.equal(observations, opening === "delayed" ? 2 : 1);
    assert.equal(foregrounds, 0);
    assert.equal(opens, opening === "inactive" || opening === "delayed" ? 1 : 0);
    assert.equal(deliveryCalls, 1);
    if (opening === "wrong" || opening === "cancel") {
      assert.match(pending.error?.message ?? "", opening === "cancel" ? /save cancelled/ : /TARGET_MISMATCH/);
      assert.equal(pending.nextAction, "status");
      assert.equal(pending.retryable, false);
      const blocked = await ready.executePublishJob(prepared.jobId, true, true);
      assert.deepEqual(blocked, pending);
      assert.equal(deliveryCalls, 1);
      assert.equal(pending.dispatchError, undefined);
      assert.equal(pending.delivery?.status, "dispatched");
      return;
    }
    assert.equal(pending.error, undefined);
  }

  assert.equal(pending.state, "verification-pending");
  assert.equal(pending.delivery?.status, "dispatched");
  assert.equal(pending.delivery?.target.guarantee, "requested-unverified");
  assert.equal(pending.createdTarget, undefined);
  assert.equal(pending.result, undefined);
  assert.equal(deliveryCalls, 1);
  assert.match(await readFile(deliveryPath, "utf8"), /<fcpxml/);
  if (replaceEvent) {
    const changed = createPublisherForTest({
      ...publisherOptions,
      targetBinding: async () => ({ ...await publisherOptions.targetBinding(), eventId: "replacement" }),
      liveState: async () => createdState,
      readCanonicalSnapshot: async () => { throw new Error("must reject replacement before XML export"); },
    });
    const refused = await changed.executePublishJob(prepared.jobId, true, true);
    assert.equal(refused.state, "verification-pending");
    assert.match(refused.error?.message ?? "", /TARGET_MISMATCH/);
    assert.equal(refused.observedTarget, undefined);
    assert.equal(refused.nextAction, "status");
    assert.equal(refused.retryable, false);
    const restored = createPublisherForTest({ ...publisherOptions, liveState: async () => createdState });
    const repeated = await restored.executePublishJob(prepared.jobId, true, true);
    assert.equal(repeated.state, "verification-pending");
    assert.equal(repeated.nextAction, "status");
    assert.equal(repeated.result, undefined);
    assert.equal(deliveryCalls, 1);
    return;
  }
  const disabledPublisher = createPublisherForTest({
    ...publisherOptions,
    enabled: false,
    liveState: async () => createdState,
  });
  const unavailable = await disabledPublisher.executePublishJob(prepared.jobId, true, true);
  assert.equal(unavailable.state, "verification-pending", "provider loss must retain the spent import state");
  assert.equal(deliveryCalls, 1);
  const missingLivePublisher = createPublisherForTest({ ...publisherOptions });
  const missingLive = await missingLivePublisher.executePublishJob(prepared.jobId, true, true);
  assert.equal(missingLive.state, "verification-pending", "missing live state must not re-arm dispatch");
  assert.equal(deliveryCalls, 1);
  const restartedPublisher = createPublisherForTest({
    ...publisherOptions,
    liveState: async () => createdState,
  });
  const recovered = restartedPublisher.getPublishJob(prepared.jobId);
  assert.equal(recovered.state, "verification-pending");
  assert.equal(recovered.delivery?.status, "dispatched", "dispatch evidence survives restart");
  assert.equal(recovered.createdTarget, undefined);

  const resumed = await restartedPublisher.executePublishJob(prepared.jobId, true, true);

  assert.equal(resumed.state, "verified");
  assert.deepEqual(resumed.result?.activeProject.before, empty ? undefined : beforeState.project);
  await assert.rejects(readFile(deliveryPath, "utf8"), { code: "ENOENT" });
  assert.deepEqual(resumed.createdTarget, {
    kind: "editor.project",
    projectId: "project-created",
    sequenceId: "sequence-created",
    libraryId: "library-created",
    eventId: "event-created",
    libraryPath: targetLibraryPath,
    projectName: "Restart Publish",
    sequenceName: "Main",
  });
  assert.equal(deliveryCalls, 1, "restart recovery must not dispatch a second import");
  assert.equal(restartedPublisher.getPublishJob(prepared.jobId).state, "verified");
}

function bridgeFailure(code: string) {
  return new FinalCutLiveAdapter({
    request: async ({ id }) => ({ version: 1, id, ok: false, error: { code, message: "no active sequence" } }),
  }).readLiveState();
}

async function createCheckpointFailureFixture(prefix: string, onSend?: () => Promise<void>) {
  const directory = await mkdtemp(join(os.tmpdir(), prefix));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "New Library.fcpbundle");
  const publishJobsDirectory = join(directory, "publish-jobs");
  const source = '<fcpxml version="1.11"><library><event><project uid="checkpoint-project" name="Checkpoint Project"><sequence uid="checkpoint-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let deliveryCalls = 0;
  const options: ConstructorParameters<typeof FinalCutProjectPublisher>[0] = {
    enabled: true,
    sourcePath,
    publishJobsDirectory,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    documentDelivery: {
      deliverFcpxml: async () => {
        deliveryCalls += 1;
        await onSend?.();
        return {
          status: "dispatched",
          route: "background-document-open",
          attempted: true,
          imported: false,
          requestedActivates: false,
          activation: "preserved",
          ui: "unknown",
          target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" },
        };
      },
    },
    targetBinding: async () => ({
      projectId: "checkpoint-project",
      sequenceId: "checkpoint-sequence",
      libraryId: "checkpoint-library",
      eventId: "checkpoint-event",
      libraryPath: targetLibraryPath,
    }),
    liveState: async () => ({
      project: deliveryCalls === 0
        ? { id: "before-project", name: "Existing" }
        : { id: "checkpoint-project", name: "Checkpoint Project" },
      sequence: deliveryCalls === 0
        ? { id: "before-sequence", name: "Existing", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } }
        : { id: "checkpoint-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: `revision-${deliveryCalls}`, sequence: deliveryCalls, timestamp: new Date(0).toISOString() },
    }),
  };
  const publisher = createPublisherForTest(options);
  const job = await publisher.preparePublish({
    sourceTransactionId: "txn-checkpoint-failure",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });
  return {
    directory,
    publishJobsDirectory,
    publisher,
    job,
    options,
    deliveryCalls: () => deliveryCalls,
  };
}

test("publish job state rolls back when its pre-import checkpoint fails", async () => {
  const fixture = await createCheckpointFailureFixture("framekit-publisher-checkpoint-rollback-");
  const internals = fixture.publisher as unknown as { publishJobsDirectory: string };
  const invalidParent = join(fixture.directory, "not-a-directory");
  await writeFile(invalidParent, "file blocks the publish-job directory");
  const originalDirectory = internals.publishJobsDirectory;
  internals.publishJobsDirectory = join(invalidParent, "publish-jobs");

  await assert.rejects(fixture.publisher.executePublishJob(fixture.job.jobId, true), /ENOTDIR|not a directory/i);
  assert.equal(fixture.publisher.getPublishJob(fixture.job.jobId).state, "awaiting-confirmation");
  assert.equal(fixture.deliveryCalls(), 0);

  internals.publishJobsDirectory = originalDirectory;
  const dispatched = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
  assert.equal(dispatched.state, "verification-pending");
  const verified = await fixture.publisher.executePublishJob(fixture.job.jobId, true, true);
  assert.equal(verified.state, "verified");
  assert.equal(fixture.deliveryCalls(), 1);
});

test("publish retries when the pre-dispatch import marker cannot persist", async () => {
  const fixture = await createCheckpointFailureFixture("framekit-publisher-marker-rollback-");
  const internals = fixture.publisher as unknown as {
    persistPublishJob(job: unknown): void;
  };
  const originalPersist = internals.persistPublishJob.bind(fixture.publisher);
  let persistCalls = 0;
  internals.persistPublishJob = (job) => {
    persistCalls += 1;
    if (persistCalls === 2) throw new Error("simulated checkpoint write failure");
    originalPersist(job);
  };

  const pending = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
  assert.equal(pending.state, "awaiting-final-cut");
  assert.equal(fixture.deliveryCalls(), 0);
  const persisted = JSON.parse(await readFile(join(fixture.publishJobsDirectory, `${fixture.job.jobId}.json`), "utf8")) as {
    runtime?: { importAttempted?: boolean };
  };
  assert.equal(persisted.runtime?.importAttempted, false);

  internals.persistPublishJob = originalPersist;
  const dispatched = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
  assert.equal(dispatched.state, "verification-pending");
  const verified = await fixture.publisher.executePublishJob(fixture.job.jobId, true, true);
  assert.equal(verified.state, "verified");
  assert.equal(fixture.deliveryCalls(), 1);
});

test("FCPXML publish jobs do not report success when the native timeline differs", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-semantic-mismatch-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-mismatch" name="Mismatch Publish"><sequence uid="sequence-mismatch" name="Main" duration="2s"><spine><gap name="Black" offset="0s" duration="2s" /></spine></sequence></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalls = 0;
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence" }),
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "native-project" : "before-project", name: imported ? "Mismatch Publish" : "Existing" },
        sequence: {
          id: imported ? "native-sequence" : "before-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "2", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
    executor: async () => {
      executorCalls += 1;
      return "imported";
    },
    readCanonicalSnapshot: async () => {
      const actual = await new FcpxmlDocumentAdapter(sourcePath, undefined, {
        allowMissingImmutableIdsForReadback: true,
      }).readProject();
      actual.timeline.durationTime = { value: "3", timescale: "1" };
      actual.timeline.duration = 3;
      return actual;
    },
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-semantic-mismatch",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  await publisher.executePublishJob(prepared.jobId, true);
  const result = await publisher.executePublishJob(prepared.jobId, true, true);

  assert.equal(result.state, "verification-pending");
  assert.equal(result.createdTarget, undefined);
  assert.equal(result.observedTarget?.projectId, "native-project");
  assert.equal(result.observedTarget?.sequenceId, "native-sequence");
  assert.equal(result.result, undefined);
  assert.equal(result.error?.code, "FINAL_CUT_PUBLISH_SEMANTIC_MISMATCH");
  assert.equal(executorCalls, 1);
});

test("FCPXML publish jobs recheck the source digest before execution", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-digest-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-digest" name="Digest Publish"><sequence uid="sequence-digest" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
    liveState: async () => ({
      project: { id: "project-before", name: "Existing" },
      sequence: {
        id: "sequence-before",
        name: "Existing",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "1", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      revision: { id: "revision-before", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-digest",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });
  await writeFile(sourcePath, `${source}\nchanged`);

  const failed = await publisher.executePublishJob(prepared.jobId, true);

  assert.equal(failed.state, "failed");
  assert.equal(failed.retryable, false);
  assert.deepEqual(failed.error, {
    code: "PUBLISH_SOURCE_CHANGED",
    message: "PUBLISH_SOURCE_CHANGED: managed FCPXML artifact changed after transaction verification",
  });
  assert.equal(failed.createdTarget, undefined);
  assert.equal(executorCalled, false);

  await writeFile(sourcePath, source);
  const terminal = await publisher.executePublishJob(prepared.jobId, true);

  assert.deepEqual(terminal, failed);
  assert.equal(executorCalled, false);
});

test("FCPXML publish jobs fail closed without target binding proof", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-binding-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="project-binding" name="Binding Publish"><sequence uid="sequence-binding" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
    liveState: async () => ({
      project: { id: "project-before", name: "Existing" },
      sequence: {
        id: "sequence-before",
        name: "Existing",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "1", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      revision: { id: "revision-before", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  });
  const prepared = await publisher.preparePublish({
    sourceTransactionId: "txn-binding",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  const failed = await publisher.executePublishJob(prepared.jobId, true);

  assert.equal(failed.state, "failed");
  assert.equal(failed.retryable, false);
  assert.deepEqual(failed.error, {
    code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
    message: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: no native provider can bind the imported artifact to a created target; no import was attempted",
  });
  assert.equal(failed.createdTarget, undefined);
  assert.equal(executorCalled, false);
});

test("headless FCPXML destination UIDs cannot substitute for native target binding", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-headless-binding-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="fcpxml-project" name="Headless Publish"><sequence uid="fcpxml-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    headlessSourceVerifier: async () => ({
      targetLibraryUid: "library-1",
      sourceMediaDigests: [],
    }),
    liveState: async () => ({
      project: { id: "existing-project", name: "Existing" },
      sequence: { id: "existing-sequence", name: "Existing", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "before-revision", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });

  const job = await publisher.preparePublish({
    sourceTransactionId: "headless-rough-cut:execution-1",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath: join(directory, "Target.fcpbundle"),
  });
  await publisher.executePublishJob(job.jobId, true);
  const result = await publisher.executePublishJob(job.jobId, true, true);

  assert.equal("targetBinding" in job, false);
  assert.equal(result.state, "failed");
  assert.equal(result.error?.code, "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE");
  assert.equal(executorCalled, false);
});

test("headless library UID may differ from a new native library identity", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-headless-library-identity-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "New Native Library.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project uid="fcpxml-project" name="Headless Publish"><sequence uid="fcpxml-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let executorCalls = 0;
  let liveStateCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    headlessSourceVerifier: async () => ({
      targetLibraryUid: "logical-fcpxml-library-uid",
      sourceMediaDigests: [],
    }),
    targetBinding: async () => ({
      projectId: "native-project",
      sequenceId: "native-sequence",
      libraryId: "generated-native-library-uuid",
      eventId: "native-event",
      libraryPath: targetLibraryPath,
    }),
    liveState: async () => {
      const imported = liveStateCalls++ > 0;
      return {
        project: { id: imported ? "native-project" : "existing-project", name: imported ? "Headless Publish" : "Existing" },
        sequence: {
          id: imported ? "native-sequence" : "existing-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
    executor: async () => {
      executorCalls += 1;
      return "opened";
    },
  });
  const job = await publisher.preparePublish({
    sourceTransactionId: "headless-rough-cut:execution-1",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });

  await publisher.executePublishJob(job.jobId, true);
  const result = await publisher.executePublishJob(job.jobId, true, true);

  assert.equal(result.state, "verified");
  assert.equal(result.createdTarget?.libraryId, "generated-native-library-uuid");
  assert.equal(result.createdTarget?.projectId, "native-project");
  assert.equal(result.createdTarget?.sequenceId, "native-sequence");
  assert.deepEqual(result.result?.activeProject, {
    before: { id: "existing-project", name: "Existing" },
    after: { id: "native-project", name: "Headless Publish" },
    changed: true,
  });
  assert.equal(executorCalls, 1);
});

test("headless publish rejects media that differs from its approved source digest", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-headless-media-"));
  const sourcePath = join(directory, "project.fcpxml");
  const mediaPath = join(directory, "clip.mp4");
  const mediaContent = "current media bytes";
  await writeFile(mediaPath, mediaContent);
  const source = `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="${pathToFileURL(mediaPath).href}" duration="1s" hasVideo="1" /></resources><library><event><project uid="fcpxml-project" name="Headless Publish"><sequence uid="fcpxml-sequence" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>`;
  await writeFile(sourcePath, source);
  let executorCalled = false;
  const targetLibraryPath = join(directory, "Target.fcpbundle");
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    targetBinding: async () => ({ projectId: "native-project", sequenceId: "native-sequence", libraryId: "library-1", libraryPath: targetLibraryPath }),
    headlessSourceVerifier: async () => ({
      targetLibraryUid: "library-1",
      sourceMediaDigests: [{ source: mediaPath, sha256: digest("approved original bytes") }],
    }),
    liveState: async () => ({
      project: { id: "before-project", name: "Existing" },
      sequence: { id: "before-sequence", name: "Existing", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "before-revision", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async () => {
      executorCalled = true;
      return "unexpected";
    },
  });
  const job = await publisher.preparePublish({
    sourceTransactionId: "headless-rough-cut:execution-1",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
    targetLibraryPath,
  });

  const result = await publisher.executePublishJob(job.jobId, true);

  assert.equal(result.state, "awaiting-final-cut");
  assert.equal(result.error?.code, "HEADLESS_ROUGH_CUT_SOURCE_MEDIA_CHANGED");
  assert.equal(executorCalled, false);
});

test("native publish verifies copied media against approved source digests", async () => {
  const publishWithCopy = async (copyContent: string) => {
    const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-native-media-"));
    const sourcePath = join(directory, "project.fcpxml");
    const sourceMediaPath = join(directory, "source", "clip.mp4");
    const nativeMediaPath = join(directory, "native-original-media", "clip.mp4");
    const targetLibraryPath = join(directory, "Target.fcpbundle");
    const sourceBytes = "approved clip bytes";
    await mkdir(dirname(sourceMediaPath), { recursive: true });
    await mkdir(dirname(nativeMediaPath), { recursive: true });
    await writeFile(sourceMediaPath, sourceBytes);
    await writeFile(nativeMediaPath, copyContent);
    const source = `<fcpxml version="1.11"><resources><asset id="r1" name="clip.mp4" src="${pathToFileURL(sourceMediaPath).href}" duration="1s" hasVideo="1" /></resources><library><event><project uid="native-media-project" name="Native Media"><sequence uid="native-media-sequence" name="Main" duration="1s"><spine><asset-clip id="clip" ref="r1" name="clip.mp4" offset="0s" duration="1s" /></spine></sequence></project></event></library></fcpxml>`;
    await writeFile(sourcePath, source);
    const importedSnapshot = await new FcpxmlDocumentAdapter(sourcePath, undefined, {
      allowMissingImmutableIdsForReadback: true,
    }).readProject();
    importedSnapshot.media[0]!.source = nativeMediaPath;
    let liveStateCalls = 0;
    let executorCalls = 0;
    const publisher = createPublisherForTest({
      enabled: true,
      sourcePath,
      verificationTimeoutMs: 0,
      pollIntervalMs: 0,
      headlessSourceVerifier: async () => ({
        targetLibraryUid: "logical-library",
        sourceMediaDigests: [{ source: sourceMediaPath, sha256: digest(sourceBytes) }],
      }),
      targetBinding: async () => ({
        projectId: "native-project",
        sequenceId: "native-sequence",
        libraryId: "native-library",
        libraryPath: targetLibraryPath,
      }),
      liveState: async () => {
        const imported = liveStateCalls++ > 0;
        return {
          project: { id: imported ? "native-project" : "before-project", name: "Native Media" },
          sequence: {
            id: imported ? "native-sequence" : "before-sequence",
            name: imported ? "Main" : "Existing",
            startTime: { value: "0", timescale: "1" },
            duration: { value: "1", timescale: "1" },
            frameDuration: { value: "1", timescale: "24" },
          },
          revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
        };
      },
      executor: async () => {
        executorCalls += 1;
        return "imported";
      },
      readCanonicalSnapshot: async () => structuredClone(importedSnapshot),
    });
    const prepared = await publisher.preparePublish({
      sourceTransactionId: "headless-rough-cut:native-media",
      artifactPath: sourcePath,
      artifactDigest: digest(source),
      targetLibraryPath,
    });
    await publisher.executePublishJob(prepared.jobId, true);
    const result = await publisher.executePublishJob(prepared.jobId, true, true);
    assert.equal(executorCalls, 1);
    await rm(directory, { recursive: true, force: true });
    return result;
  };

  const verified = await publishWithCopy("approved clip bytes");
  assert.equal(verified.state, "verified");
  assert.equal(verified.result?.sourceMediaIntegrity.unchanged, true);

  const changed = await publishWithCopy("different copied bytes");
  assert.equal(changed.state, "verification-pending");
  assert.equal(changed.error?.code, "FINAL_CUT_PUBLISH_SOURCE_MEDIA_BINDING_MISMATCH");
});

test("FCPXML publisher rejects native IDs that disagree with catalog readback", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-remapped-target-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project name="Remapped Publish"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let liveStateCalls = 0;
  let executorCalls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath,
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    targetBinding: async () => ({ projectId: "reserved-project", sequenceId: "reserved-sequence" }),
    executor: async () => {
      executorCalls += 1;
      return "imported";
    },
    liveState: async () => {
      liveStateCalls += 1;
      const imported = liveStateCalls > 1;
      return {
        project: { id: imported ? "remapped-project" : "existing-project", name: imported ? "Remapped Publish" : "Existing" },
        sequence: {
          id: imported ? "remapped-sequence" : "existing-sequence",
          name: imported ? "Main" : "Existing",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "1", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateCalls}`, sequence: liveStateCalls, timestamp: new Date(0).toISOString() },
      };
    },
  });
  const job = await publisher.preparePublish({
    sourceTransactionId: "txn-remapped-target",
    artifactPath: sourcePath,
    artifactDigest: digest(source),
  });

  await publisher.executePublishJob(job.jobId, true);
  const result = await publisher.executePublishJob(job.jobId, true, true);

  assert.equal(result.state, "verification-pending");
  assert.equal(result.error?.code, "FINAL_CUT_PUBLISH_TARGET_MISMATCH");
  assert.equal(result.result, undefined);
  assert.equal(executorCalls, 1);
});

test("dispatch and headed readback require separate confirmations", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-separated-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Separate"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let deliveries = 0;
  let readbacks = 0;
  const publisher = new FinalCutProjectPublisher({
    enabled: true, sourcePath, verificationTimeoutMs: 0, pollIntervalMs: 0,
    executor: async () => { deliveries++; return "dispatched"; },
    targetBinding: async () => ({ projectId: "created", sequenceId: "created-sequence" }),
    liveState: async () => ({
      project: deliveries ? { id: "created", name: "Separate" } : { id: "before", name: "Before" },
      sequence: deliveries
        ? { id: "created-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } }
        : { id: "before-sequence", name: "Before", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: `revision-${deliveries}`, sequence: deliveries, timestamp: new Date(0).toISOString() },
    }),
    readCanonicalSnapshot: async () => {
      readbacks++;
      return new FcpxmlDocumentAdapter(sourcePath, undefined, { allowMissingImmutableIdsForReadback: true }).readProject();
    },
  });
  const job = await publisher.preparePublish({ sourceTransactionId: "separate", artifactPath: sourcePath, artifactDigest: digest(source) });
  const dispatched = await publisher.executePublishJob(job.jobId, true);
  assert.equal(dispatched.state, "verification-pending");
  assert.equal(deliveries, 1);
  assert.equal(readbacks, 0, "dispatch confirmation cannot authorize headed readback");
  const stillPending = await publisher.executePublishJob(job.jobId, true);
  assert.equal(stillPending.state, "verification-pending");
  assert.equal(readbacks, 0);
  const verified = await publisher.executePublishJob(job.jobId, true, true);
  assert.equal(verified.state, "verified");
  assert.equal(readbacks, 1);
  assert.equal(deliveries, 1);
});

test("an uncertain dispatch retains its error through verification and restart", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-dispatch-evidence-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Separate"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let attempts = 0;
  const options = {
    enabled: true, sourcePath, publishJobsDirectory: join(directory, "jobs"), verificationTimeoutMs: 0, pollIntervalMs: 0,
    executor: async () => { attempts++; throw new Error("FINAL_CUT_DELIVERY_TIMEOUT: acknowledgment unavailable"); },
    targetBinding: async () => { throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: target unavailable"); },
    liveState: async () => ({
      project: { id: "before", name: "Before" },
      sequence: { id: "before-sequence", name: "Before", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  };
  const publisher = createPublisherForTest(options);
  const job = await publisher.preparePublish({ sourceTransactionId: "txn", artifactPath: sourcePath, artifactDigest: digest(source) });
  const uncertain = await publisher.executePublishJob(job.jobId, true);
  assert.equal(uncertain.state, "verification-pending");
  assert.equal(uncertain.dispatchError?.code, "FINAL_CUT_DELIVERY_TIMEOUT");
  const verification = await publisher.executePublishJob(job.jobId, true, true);
  assert.equal(verification.error?.code, "FINAL_CUT_PUBLISH_TARGET_PENDING");
  assert.equal(verification.dispatchError?.code, "FINAL_CUT_DELIVERY_TIMEOUT");
  const restarted = createPublisherForTest(options).getPublishJob(job.jobId);
  assert.equal(restarted.dispatchError?.code, "FINAL_CUT_DELIVERY_TIMEOUT");
  assert.equal(restarted.error?.code, "FINAL_CUT_PUBLISH_TARGET_PENDING");
  assert.equal(attempts, 1);
});

test("an uncertain import keeps the dispatched artifact available across restart", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-pending-artifact-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "new.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Pending"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let deliveredPath = "";
  let attempts = 0;
  const options = {
    enabled: true, sourcePath, publishJobsDirectory: join(directory, "jobs"), verificationTimeoutMs: 0, pollIntervalMs: 0,
    documentDelivery: { deliverFcpxml: async (request: { artifactPath: string }) => { deliveredPath = request.artifactPath; attempts++; throw new Error("FINAL_CUT_DELIVERY_TIMEOUT: acknowledgment unavailable"); } },
    targetBinding: async () => { throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: target unavailable"); },
    liveState: async () => ({
      project: { id: "before", name: "Before" },
      sequence: { id: "before-sequence", name: "Before", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  };
  const publisher = createPublisherForTest(options);
  const prepared = await publisher.preparePublish({ sourceTransactionId: "txn", artifactPath: sourcePath, artifactDigest: digest(source), targetLibraryPath });
  const pending = await publisher.executePublishJob(prepared.jobId, true);
  assert.equal(pending.state, "verification-pending");
  assert.match(await readFile(deliveredPath, "utf8"), /<fcpxml/);
  assert.equal(createPublisherForTest(options).getPublishJob(prepared.jobId).state, "verification-pending");
  assert.match(await readFile(deliveredPath, "utf8"), /<fcpxml/);
  assert.equal(attempts, 1);
});

test("direct publish refuses import without explicit readback authorization", async () => {
  let calls = 0;
  const publisher = createPublisherForTest({
    enabled: true,
    sourcePath: "/nonexistent/artifact.fcpxml",
    executor: async () => { calls++; return ""; },
  });
  await assert.rejects(publisher.publishNewProject({
    sourceTransactionId: "txn", artifactPath: "/nonexistent/artifact.fcpxml",
    artifactDigest: "digest", confirm: true,
  }), /PUBLISH_VERIFICATION_CONFIRMATION_REQUIRED/);
  assert.equal(calls, 0);
});

test("direct publish retains an uncertain dispatch error after verification", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-direct-dispatch-error-"));
  const sourcePath = join(directory, "project.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="p" name="Pending"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  let attempts = 0;
  const publisher = createPublisherForTest({
    enabled: true, sourcePath, verificationTimeoutMs: 0, pollIntervalMs: 0,
    executor: async () => { attempts++; throw new Error("FINAL_CUT_DELIVERY_TIMEOUT: acknowledgment unavailable"); },
    targetBinding: async () => { throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: target unavailable"); },
    liveState: async () => ({ ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }),
  });
  let message = "";
  try {
    await publisher.publishNewProject({ sourceTransactionId: "txn", artifactPath: sourcePath, artifactDigest: digest(source), confirm: true, confirmVerification: true });
  } catch (error) { message = String(error); }
  const jobId = message.match(/publish job ([\w-]+)/)?.[1];
  assert.ok(jobId);
  assert.equal(publisher.getPublishJob(jobId).dispatchError?.code, "FINAL_CUT_DELIVERY_TIMEOUT");
  const pending = await publisher.executePublishJob(jobId, true, true);
  assert.equal(pending.error?.code, "FINAL_CUT_PUBLISH_TARGET_PENDING");
  assert.equal(pending.dispatchError?.code, "FINAL_CUT_DELIVERY_TIMEOUT");
  assert.equal(attempts, 1);
});

test("a spent import reservation survives publisher death and prevents another dispatch", async () => {
  const fixture = await createCheckpointFailureFixture("framekit-publisher-spent-reservation-");
  const first = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
  assert.equal(first.state, "verification-pending");
  assert.equal(fixture.deliveryCalls(), 1);
  assert.ok(fixture.job.targetLibraryPath);
  const reservationPath = await reservationPathFor(fixture.job.targetLibraryPath);
  const reservation = JSON.parse(await readFile(reservationPath, "utf8"));
  await writeFile(reservationPath, JSON.stringify({ ...reservation, pid: 2147483647 }));
  const second = await fixture.publisher.preparePublish({
    sourceTransactionId: fixture.job.sourceTransactionId,
    artifactPath: fixture.job.sourcePath,
    artifactDigest: fixture.job.artifactDigest,
    targetLibraryPath: fixture.job.targetLibraryPath,
  });
  const rejected = await fixture.publisher.executePublishJob(second.jobId, true);
  assert.equal(rejected.state, "failed");
  assert.equal(rejected.error?.code, "PUBLISH_TARGET_LIBRARY_RESERVED");
  assert.equal(fixture.deliveryCalls(), 1);
});

test("direct publish exposes dispatch evidence while readback is pending", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-direct-delivery-evidence-"));
  const sourcePath = join(directory, "project.fcpxml");
  const targetLibraryPath = join(directory, "Pending.fcpbundle");
  const source = '<fcpxml version="1.11"><library><event><project name="Pending"><sequence name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);
  const publishJobsDirectory = join(directory, "jobs");
  let dispatchRecord: string | undefined;
  let calls = 0;
  const publisher = createPublisherForTest({
    enabled: true, sourcePath, publishJobsDirectory, verificationTimeoutMs: 0, pollIntervalMs: 0,
    documentDelivery: { deliverFcpxml: async () => {
      calls++;
      dispatchRecord = (await readdir(publishJobsDirectory)).find(name => name.endsWith(".json"));
      return { status: "dispatched", route: "background-document-open", attempted: true, imported: false, requestedActivates: false, activation: "preserved", ui: "unknown", target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" } };
    } },
    targetBinding: async () => ({ projectId: "observed-project", sequenceId: "observed-sequence", libraryPath: targetLibraryPath }),
    liveState: async () => calls === 0
      ? { ...activeBaseline, revision: { id: "before", sequence: 1, timestamp: new Date(0).toISOString() } }
      : {
        project: { id: "observed-project", name: "Pending" },
        sequence: { id: "observed-sequence", name: "Main", startTime: { value: "0", timescale: "1" }, duration: { value: "1", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
        revision: { id: "after", sequence: 2, timestamp: new Date(1).toISOString() },
      },
    readCanonicalSnapshot: async () => { throw new Error("READBACK_UNAVAILABLE: retry later"); },
  });
  let error: Error | undefined;
  try {
    await publisher.publishNewProject({ sourceTransactionId: "txn", artifactPath: sourcePath, artifactDigest: digest(source), targetLibraryPath, confirm: true, confirmVerification: true });
  } catch (caught) { error = caught as Error; }
  const jobId = error?.message.match(/publish job ([\w-]+)/)?.[1];
  assert.ok(jobId);
  assert.equal(dispatchRecord, jobId + ".json");
  const job = publisher.getPublishJob(jobId);
  assert.equal(job.state, "verification-pending");
  assert.equal(job.delivery?.status, "dispatched");
  assert.equal(job.delivery?.target.guarantee, "requested-unverified");
  assert.equal(job.createdTarget, undefined);
  assert.equal(job.observedTarget?.projectId, "observed-project");
  assert.equal(job.observedTarget?.sequenceId, "observed-sequence");
  assert.equal(calls, 1);
});

test("publisher restart rejects persisted states that could replay or fake verification", async () => {
  for (const corruption of ["rearmed", "unproven"] as const) {
    const fixture = await createCheckpointFailureFixture(`framekit-publisher-${corruption}-`);
    try {
      const dispatched = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
      assert.equal(dispatched.state, "verification-pending");
      const path = join(fixture.publishJobsDirectory, `${fixture.job.jobId}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      assert.equal(record.runtime.importAttempted, true);
      if (corruption === "rearmed") record.job.state = "awaiting-confirmation";
      else record.job.state = "verified";
      await writeFile(path, JSON.stringify(record));
      assert.throws(() => createPublisherForTest({ enabled: false, publishJobsDirectory: fixture.publishJobsDirectory }), /PUBLISH_JOB_STORE_INVALID/);
      assert.equal(fixture.deliveryCalls(), 1);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }
});

test("restart refuses conflicting verified publish destinations without redispatch", async t => {
  const f = await createCheckpointFailureFixture("publish-receipt-");
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const id = f.job.jobId;
  await f.publisher.executePublishJob(id, true);
  const verified = await f.publisher.verifyPublishJob(id);
  assert.equal(verified.state, "verified");
  assert.ok(verified.observedTarget);
  const modern = join(f.publishJobsDirectory, id + ".json");
  const legacy = join(f.publishJobsDirectory, digest(id) + ".json");
  const record = JSON.parse(await readFile(modern, "utf8"));
  const inspect = () => readPersistedFinalCutPublishJobStatus(f.publishJobsDirectory, id);
  for (const path of [modern, legacy]) {
    const save = async (job: typeof verified) => {
      const bytes = JSON.stringify(path === modern ? { ...record, job } : job);
      await writeFile(path, bytes);
      return bytes;
    };
    await save(verified);
    assert.equal((await inspect()).state, "verified");
    // The observed paths may agree with each other yet contradict the request.
    for (const libraryPath of [pathToFileURL(verified.targetLibraryPath!).href, join(f.directory, "other.fcpbundle"), undefined]) {
      const changed = structuredClone(verified);
      changed.createdTarget!.libraryPath = libraryPath;
      changed.result!.createdTarget.libraryPath = libraryPath;
      changed.observedTarget!.libraryPath = libraryPath;
      const bytes = await save(changed);
      if (libraryPath?.startsWith("file:")) assert.equal((await inspect()).state, "verified");
      else await assert.rejects(inspect(), /PUBLISH_JOB_STORE_INVALID/);
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    for (const [field, key] of [
      ["result", "targetLibraryPath"], ["result.createdTarget", "libraryPath"],
      ["observedTarget", "libraryPath"], ["observedTarget", "libraryId"], ["observedTarget", "eventId"],
      ["observedTarget", "projectId"], ["observedTarget", "sequenceId"],
    ] as const) {
      const changed = structuredClone(verified);
      if (field === "result") changed.result!.targetLibraryPath = join(f.directory, "other.fcpbundle");
      else if (field === "result.createdTarget") changed.result!.createdTarget.libraryPath = join(f.directory, "other.fcpbundle");
      else changed.observedTarget![key] = "other";
      const bytes = await save(changed);
      await assert.rejects(inspect(), /PUBLISH_JOB_STORE_INVALID/, field + "." + key);
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    await rm(path);
  }
  assert.equal(f.deliveryCalls(), 1);
});

test("pending dispatch wins over a verified legacy record on restart", async () => {
  const fixture = await createCheckpointFailureFixture("framekit-publisher-conflicting-stores-");
  try {
    const pending = await fixture.publisher.executePublishJob(fixture.job.jobId, true);
    assert.equal(pending.state, "verification-pending");
    const path = join(fixture.publishJobsDirectory, `${fixture.job.jobId}.json`);
    const pendingRecord = await readFile(path, "utf8");
    const verified = await fixture.publisher.executePublishJob(fixture.job.jobId, true, true);
    assert.equal(verified.state, "verified");
    await writeFile(join(fixture.publishJobsDirectory, `${digest(verified.jobId)}.json`), JSON.stringify(verified));
    await writeFile(path, pendingRecord);
    const restarted = createPublisherForTest({ enabled: false, publishJobDirectory: fixture.publishJobsDirectory, publishJobsDirectory: fixture.publishJobsDirectory });
    assert.equal((await restarted.loadPublishJob(fixture.job.jobId)).state, "verification-pending");
    await assert.rejects(restarted.verifyCreatedTarget(fixture.job.jobId), /FINAL_CUT_PUBLISH_TARGET_UNVERIFIED/);
    assert.equal((await restarted.executePublishJob(fixture.job.jobId, true)).state, "verification-pending");
    assert.deepEqual(await readPersistedFinalCutPublishJobStatus(fixture.publishJobsDirectory, fixture.job.jobId), { jobId: fixture.job.jobId, state: "verification-pending", artifactDigest: fixture.job.artifactDigest });
    await rm(path);
    assert.deepEqual(await readPersistedFinalCutPublishJobStatus(fixture.publishJobsDirectory, fixture.job.jobId), { jobId: fixture.job.jobId, state: "verified", artifactDigest: fixture.job.artifactDigest });
    const legacy = join(fixture.publishJobsDirectory, `${digest(verified.jobId)}.json`);
    for (const artifactDigest of [[verified.artifactDigest], null, {}, 123, "invalid"]) {
      const corrupted = { ...verified, artifactDigest };
      await writeFile(path, JSON.stringify({ version: 1, job: corrupted }));
      await assert.rejects(readPersistedFinalCutPublishJobStatus(fixture.publishJobsDirectory, verified.jobId), /PUBLISH_JOB_STORE_INVALID/);
      await rm(path);
      await writeFile(legacy, JSON.stringify(corrupted));
      await assert.rejects(readPersistedFinalCutPublishJobStatus(fixture.publishJobsDirectory, verified.jobId), /PUBLISH_JOB_STORE_INVALID/);
    }
    assert.equal(fixture.deliveryCalls(), 1);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("dialog review rejects ambiguous or redirected product XML before dispatch", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-review-"));
  const sourcePath = join(directory, "product.fcpxml");
  const publisher = createPublisherForTest({
    sourcePath,
    projectOpener: {
      preflight: async () => {}, activate: async () => {}, open: async () => {},
      completeImport: async () => false,
    },
  });
  const project = '<project name="Morning"><sequence/></project>';
  const event = `<event name="Ritual">${project}</event>`;
  try {
    for (const body of [
      `<library>${event}${event}</library>`,
      `<library><event name="Ritual">${project}${project}</event></library>`,
      `<library location="file:///other">${event}</library>`,
      `<import-options/><library>${event}</library>`,
      `<library>${event}</library><event/>`,
    ]) {
      const source = `<fcpxml version="1.11">${body}</fcpxml>`;
      await writeFile(sourcePath, source);
      await assert.rejects(publisher.preparePublish({
        artifactPath: sourcePath, artifactDigest: digest(source), sourceTransactionId: "txn-dialog",
        targetLibraryPath: join(directory, "New.fcpbundle"),
      }), /FINAL_CUT_IMPORT_BLOCKED/, body);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a delayed sender cannot be overwritten by a stale publisher", async () => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const f = await createCheckpointFailureFixture("publish-delayed-", async () => {
    start();
    await finished;
  });
  const stale = createPublisherForTest(f.options);
  const id = f.job.jobId;
  const sending = f.publisher.executePublishJob(id, true);
  await started;
  try {
    const interrupted = createPublisherForTest(f.options).getPublishJob(id);
    assert.equal(interrupted.reconciliation?.outcome, "ambiguous-dispatch");
    assert.equal(interrupted.reconciliation?.sender, "active-or-interrupted");
    assert.deepEqual(interrupted.reconciliation?.missingEvidence,
      ["receiver-terminal-quiescence", "independent-target-outcome", "legacy-writer-exclusion"]);
    await assert.rejects(stale.executePublishJob(id, true), /PUBLISH_JOB_CHANGED/);
  } finally {
    finish();
    await sending;
  }
  const ack = createPublisherForTest(f.options).getPublishJob(id);
  assert.equal(ack.reconciliation?.outcome, "acknowledged");
  assert.equal(ack.reconciliation?.sender, "sender-settled");
  const verified = await createPublisherForTest(f.options).verifyPublishJob(id);
  assert.equal(verified.reconciliation?.outcome, "verified-delivery");
  assert.equal(verified.reconciliation?.dispatchId, ack.reconciliation?.dispatchId);
  assert.ok(ack.reconciliation?.dispatchId);
  assert.deepEqual(verified.reconciliation?.missingEvidence, ["receiver-terminal-quiescence", "legacy-writer-exclusion"]);
  assert.equal(verified.reconciliation?.recoveryEligibility, "unavailable");
  assert.match(await readFile(await reservationPathFor(f.job.targetLibraryPath!), "utf8"), /dispatch-attempted/);
  assert.equal(f.deliveryCalls(), 1);
});

test("interruption before the marker never promotes an unrelated target", async () => {
  const f = await createCheckpointFailureFixture("publish-unmarked-");
  const path = join(f.publishJobsDirectory, f.job.jobId + ".json");
  const record = JSON.parse(await readFile(path, "utf8"));
  record.job.state = "verification-pending";
  record.runtime = {};
  await writeFile(path, JSON.stringify(record));
  const restarted = createPublisherForTest(f.options);
  const blocked = await restarted.verifyPublishJob(f.job.jobId);
  assert.equal(blocked.state, "verification-pending");
  assert.equal(blocked.reconciliation?.outcome, "ambiguous-dispatch");
  assert.equal(blocked.reconciliation?.sender, "unknown");
  assert.equal(blocked.nextAction, "status");
  assert.equal(f.deliveryCalls(), 0);
});

test("a local rejection before dispatch survives restart", async () => {
  const f = await createCheckpointFailureFixture("publish-rejected-");
  await writeFile(f.job.sourcePath, "changed");
  await f.publisher.executePublishJob(f.job.jobId, true);
  const rejected = createPublisherForTest(f.options).getPublishJob(f.job.jobId);
  assert.equal(rejected.reconciliation?.outcome, "pre-dispatch-rejected");
  assert.equal(f.deliveryCalls(), 0);
});

test("interrupted readback pins the observed destination across restart", async () => {
  const f = await createCheckpointFailureFixture("publish-readback-");
  const id = f.job.jobId;
  await f.publisher.executePublishJob(id, true);
  const interrupted = createPublisherForTest({ ...f.options, readCanonicalSnapshot: async () => { throw new Error("interrupted"); } });
  const pending = await interrupted.verifyPublishJob(id);
  assert.ok(pending.observedTarget);
  const changed = createPublisherForTest({ ...f.options, targetBinding: async () => ({
    ...pending.observedTarget!, eventId: "different-event",
  }) });
  const conflict = await changed.verifyPublishJob(id);
  assert.equal(conflict.error?.code, "PUBLISH_OBSERVED_TARGET_CHANGED");
  assert.deepEqual(conflict.observedTarget, pending.observedTarget);
  assert.equal((await createPublisherForTest(f.options).verifyPublishJob(id)).state, "verified");
  assert.equal(f.deliveryCalls(), 1);
});

test("restart rejects mismatched dispatch bindings and legacy replay states", async () => {
  const f = await createCheckpointFailureFixture("publish-corrupt-");
  await f.publisher.executePublishJob(f.job.jobId, true);
  const path = join(f.publishJobsDirectory, f.job.jobId + ".json");
  const bytes = await readFile(path, "utf8");
  for (const key of ["jobId", "route", "artifactDigest", "importedDigest", "targetLibraryPath", "targetReservationId", "dispatchId"]) {
    const record = JSON.parse(bytes);
    record.runtime.dispatch[key] = "different";
    await writeFile(path, JSON.stringify(record));
    assert.throws(() => createPublisherForTest(f.options), /PUBLISH_JOB_STORE_INVALID/, key);
  }
  const legacy = JSON.parse(bytes);
  delete legacy.runtime.dispatch;
  delete legacy.runtime.importAttempted;
  delete legacy.job.reconciliation;
  legacy.job.state = "awaiting-final-cut";
  await writeFile(path, JSON.stringify(legacy));
  assert.throws(() => createPublisherForTest(f.options), /PUBLISH_JOB_STORE_INVALID/);
  assert.equal(f.deliveryCalls(), 1);
});

test("interruption at dispatch retains a spent target before the sender runs", async () => {
  const f = await createCheckpointFailureFixture("publish-boundary-");
  const id = f.job.jobId;
  const pending = await f.publisher.trackNativeDispatch(
    () => f.publisher.executePublishJob(id, true),
    () => { throw new Error("interrupted after marker"); },
  );
  assert.equal(pending.reconciliation?.outcome, "ambiguous-dispatch");
  const lock = JSON.parse(await readFile(await reservationPathFor(f.job.targetLibraryPath!), "utf8"));
  assert.equal(lock.phase, "dispatch-attempted");
  assert.equal(lock.dispatchId, pending.reconciliation?.dispatchId);
  assert.equal(lock.jobId, id);
  const restarted = createPublisherForTest(f.options);
  assert.equal((await restarted.executePublishJob(id, true)).state, "verification-pending");
  assert.equal(f.deliveryCalls(), 0);
});

test("failure to commit verified delivery cannot advertise verified status", async () => {
  const f = await createCheckpointFailureFixture("publish-verified-write-");
  const id = f.job.jobId;
  await f.publisher.executePublishJob(id, true);
  const store = f.publisher as unknown as { persistPublishJob(job: typeof f.job): void };
  const persist = store.persistPublishJob.bind(f.publisher);
  store.persistPublishJob = job => {
    persist(job);
    if (job.state === "verified") throw new Error("directory sync failed");
  };
  const pending = await f.publisher.verifyPublishJob(id);
  assert.equal(pending.state, "verification-pending");
  assert.equal(pending.reconciliation?.outcome, "acknowledged");
  assert.equal(f.deliveryCalls(), 1);
});
for (const scenario of ["active", "empty", "changed-baseline", "changed-during-foreground", "focus-after-open", "stale-build", "stale-catalog", "catalog-during-foreground", "ambiguous-catalog", "transient-catalog", "wrong-sequence", "lost-focus", "split-observation", "delayed"]) {
  test(`visible handoff rechecks activation and readback for ${scenario}`, async t => {
    const directory = await mkdtemp(join(os.tmpdir(), "framekit-visible-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sourcePath = join(directory, "edit.fcpxml");
    const targetLibraryPath = join(directory, "Fresh.fcpbundle");
    const source = '<fcpxml version="1.11"><library><event name="Rushes"><project uid="p" name="Cut"><sequence uid="s" name="Main" /></project></event></library></fcpxml>';
    await writeFile(sourcePath, source);
    let focusRestored = false;
    let catalogChanged = false;
    let catalogRestored = false;
    let poll = 0;
    const target = { projectId: "new", sequenceId: "timeline", eventId: "event", libraryId: "library", libraryPath: targetLibraryPath };
    const calls: string[] = [];
    const revision = { id: "approved", sequence: 1, timestamp: new Date(0).toISOString() };
    let exports = 0, deliveries = 0, opens = 0, activated = false, waiting = false;
    const publisher = createPublisherForTest({
      enabled: true, sourcePath, verificationTimeoutMs: scenario === "delayed" ? 1000 : scenario === "split-observation" ? 100 : 0, pollIntervalMs: 1,
      projectOpener: {
        async preflight() {
          calls.push("preflight");
          if (activated && scenario === "stale-build") throw new Error("FRAMEKIT_BUILD_ALIGNMENT_MISMATCH: stale");
        },
        async activate() { activated = true; calls.push("activate"); },
        async assertForeground() {
          calls.push("foreground");
          if (opens && scenario === "focus-after-open" && !focusRestored) {
            throw new Error("FINAL_CUT_PUBLISH_OPEN_BLOCKED: lost focus after open");
          }
          if (exports && scenario === "catalog-during-foreground") catalogChanged = true;
          if (exports && scenario === "lost-focus") throw new Error("FINAL_CUT_PUBLISH_OPEN_BLOCKED: lost focus");
        },
        async completeImport() { return false; },
        async open(request) { assert.equal(request.projectId, target.projectId); opens++; },
      },
      liveState: async () => {
        if (!opens && scenario === "empty") return bridgeFailure("NO_ACTIVE_SEQUENCE");
        if (!opens) return (activated && scenario === "changed-baseline") || (scenario === "changed-during-foreground" && calls.includes("foreground"))
          ? { ...activeBaseline, revision, sequence: { ...activeBaseline.sequence, id: "replaced" } } : { ...activeBaseline, revision };
        if (scenario === "split-observation" && waiting) {
          poll++;
          if (poll === 2) throw new Error("active sequence unavailable");
        } else if (waiting) { waiting = false; throw new Error("readback delayed"); }
        return { revision, project: { id: "new", name: "Cut" }, sequence: { ...activeBaseline.sequence,
          id: exports && scenario === "wrong-sequence" ? "wrong" : "timeline", name: "Main" } };
      },
      targetBinding: async () => {
        if (scenario === "split-observation" && (poll === 1 || poll > 2)) throw new Error("catalog unavailable");
        if (exports && !catalogRestored) {
          if (scenario === "ambiguous-catalog") throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: ambiguous catalog");
          if (scenario === "transient-catalog") throw new Error("FINAL_CUT_PUBLISH_TARGET_PENDING: wait");
          if (catalogChanged || scenario === "stale-catalog") return { ...target, eventId: "other" };
        }
        return target;
      },
      readCanonicalSnapshot: async () => {
        exports++;
        return new FcpxmlDocumentAdapter(sourcePath, undefined, { allowMissingImmutableIdsForReadback: true }).readProject();
      },
      documentDelivery: { deliverFcpxml: async () => {
        deliveries++;
        calls.push("dispatch");
        return { status: "dispatched", route: "background-document-open", attempted: true, imported: false,
          requestedActivates: false, activation: "preserved", ui: "unknown",
          target: { requestedLibraryLocation: targetLibraryPath, guarantee: "requested-unverified" } };
      } },
    });
    const { jobId } = await publisher.preparePublish({ sourceTransactionId: "approved", artifactPath: sourcePath,
      artifactDigest: digest(source), targetLibraryPath });
    await publisher.preflightPublishJob(jobId);
    assert.deepEqual(calls, ["preflight"]);
    const pending = await publisher.executePublishJob(jobId, true);
    if (scenario === "changed-baseline" || scenario === "changed-during-foreground" || scenario === "stale-build") {
      assert.equal(deliveries, 0);
      assert.equal(pending.error?.code, scenario === "stale-build" ? "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH" : "PUBLISH_BASELINE_MISMATCH");
      return;
    }
    assert.deepEqual(calls.slice(0, 5), ["preflight", "activate", "preflight", "foreground", "dispatch"]);
    assert.deepEqual(pending.observedTarget, target);
    assert.equal(pending.result, undefined);
    if (scenario === "focus-after-open") {
      assert.equal(pending.error?.code, "FINAL_CUT_PUBLISH_OPEN_BLOCKED");
      const passive = await publisher.executePublishJob(jobId, true);
      assert.equal(passive.nextAction, "confirm-verification");
      focusRestored = true;
      assert.deepEqual([deliveries, opens, exports], [1, 1, 0]);
    }
    waiting = scenario === "delayed" || scenario === "split-observation";
    const result = await publisher.executePublishJob(jobId, true, true);
    if (scenario === "split-observation") {
      assert.equal(result.state, "verification-pending");
      assert.deepEqual([deliveries, opens, exports], [1, 1, 0]);
      return;
    }
    if (scenario === "catalog-during-foreground") {
      assert.equal(catalogChanged, true);
      assert.equal(result.error?.code, "FINAL_CUT_PUBLISH_TARGET_MISMATCH");
    }
    if (["stale-catalog", "catalog-during-foreground", "ambiguous-catalog", "transient-catalog"].includes(scenario)) {
      assert.equal(result.state, "verification-pending");
      assert.equal(exports, 1);
      catalogRestored = true;
      const repeated = await publisher.executePublishJob(jobId, true, true);
      if (scenario === "transient-catalog") {
        assert.equal(result.retryable, true);
        assert.equal(repeated.state, "verified");
        assert.deepEqual([deliveries, opens, exports], [1, 1, 2]);
        return;
      }
      assert.equal(repeated.state, "verification-pending");
      assert.equal(result.error?.code, "FINAL_CUT_PUBLISH_TARGET_MISMATCH");
      for (const blocked of [result, repeated, await publisher.loadPublishJob(jobId)]) {
        assert.equal(blocked.nextAction, "status");
        assert.equal(blocked.retryable, false);
        assert.equal(blocked.observedTarget, undefined);
        assert.equal(blocked.result, undefined);
      }
    }
    const verified = ["active", "empty", "delayed", "focus-after-open"].includes(scenario);
    assert.equal(result.state, verified ? "verified" : "verification-pending", JSON.stringify(result.error));
    assert.equal(result.result?.verified, verified ? true : undefined);
    assert.equal(waiting, false);
    for (let i = 0; i < 2; i++) assert.equal((await publisher.loadPublishJob(jobId)).state, result.state);
    assert.deepEqual([deliveries, opens, exports], [1, 1, 1]);
  });
}
