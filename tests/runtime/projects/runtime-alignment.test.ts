import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  FinalCutProjectPublishJob,
  FinalCutVideoExporter,
  NativeOperationSession,
} from "@framekit/final-cut";
import {
  FINAL_CUT_PUBLISH_READBACK_CHECKS,
  FcpxmlDocumentAdapter,
  FileCanonicalRecoveryGuard,
  FinalCutLiveAdapter,
  NoActiveSequenceError,
  FinalCutProjectPublisher,
  readPersistedPublishRecord,
  FinalCutSessionAdapter,
} from "@framekit/final-cut";
import type { NativeFinalCutEditor } from "@framekit/final-cut";
import type { RuntimeCapabilities } from "@framekit/runtime";
import { AgentVideoRuntime, createTimelineIrFromProjectSnapshot } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";
import { FRAMEKIT_BUILD_FINGERPRINT, FRAMEKIT_VERSION } from "../../../apps/mcp-server/src/version.js";

const bridgeCapabilities: RuntimeCapabilities = {
  editor: {
    projectRead: true,
    timelineSnapshotRead: false,
    timelineWrite: false,
    timelineArtifactWrite: false,
    readAfterWrite: false,
    incrementalChanges: true,
    rollback: false,
    assetDiscovery: false,
    liveStateRead: true,
    playheadWrite: false,
    frameCapture: false,
  },
  analyzers: {
    speechTranscribe: false,
    speechVad: false,
    audioLoudness: false,
    visualTrack: false,
  },
};

const extensionFingerprint = { version: "0.1.7", commit: "test-commit" };

function textFrom(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const first = content[0] as { text?: unknown } | undefined;
  assert.ok(first);
  assert.equal(typeof first?.text, "string");
  return first.text as string;
}

function metadataOnlyRuntime(
  fingerprint: { version: string; commit: string } | null = extensionFingerprint,
): AgentVideoRuntime {
  const live = new FinalCutLiveAdapter({
    request: async (request) => ({
      version: 1,
      id: request.id,
      ok: true,
      result: {
        identity: {
          name: "Final Cut Pro",
          version: "10.7.1",
          backend: "workflow-extension-ipc",
          ...(fingerprint ? { buildFingerprint: fingerprint } : {}),
        },
        capabilities: bridgeCapabilities,
      },
    }),
  });
  return new AgentVideoRuntime(new FinalCutSessionAdapter({ live }));
}

function handoffPublisher(jobs: Record<string, unknown> = {}) {
  return {
    inspectReadiness: () => ({
      available: true,
      targetBindingAvailable: true,
      reasons: [],
    }),
    getPublishJob: (jobId: string) => {
      const job = jobs[jobId];
      if (!job) throw new Error(`FINAL_CUT_PUBLISH_JOB_NOT_FOUND: ${jobId}`);
      return job;
    },
    loadPublishJob: async (jobId: string) => {
      const job = jobs[jobId];
      if (!job) throw new Error(`FINAL_CUT_PUBLISH_JOB_NOT_FOUND: ${jobId}`);
      return job;
    },
    verifyCreatedTarget: async (jobId: string) => {
      const job = jobs[jobId] as { result?: { createdTarget?: unknown } } | undefined;
      const target = job?.result?.createdTarget;
      if (!target) throw new Error(`FINAL_CUT_PUBLISH_TARGET_REBIND_UNAVAILABLE: ${jobId}`);
      return target;
    },
  } as unknown as FinalCutProjectPublisher;
}

function fcpxmlWithLiveRuntime(): AgentVideoRuntime {
  const snapshot = new InMemoryEditorAdapter({
    projectId: "fcpxml-project",
    projectName: "FCPXML Project",
    timelineId: "fcpxml-sequence",
    timelineName: "Main",
    clips: [],
  });
  const live = new FinalCutLiveAdapter({
    request: async (request) => ({
      version: 1,
      id: request.id,
      ok: true,
      result: {
        identity: {
          name: "Final Cut Pro",
          version: "10.7.1",
          backend: "workflow-extension-ipc",
          buildFingerprint: extensionFingerprint,
        },
        capabilities: bridgeCapabilities,
      },
    }),
  });
  return new AgentVideoRuntime(new FinalCutSessionAdapter({ snapshot, mutation: snapshot, live }));
}

function targetRebindingRuntime(): AgentVideoRuntime {
  const editor = new InMemoryEditorAdapter({
    projectId: "unrelated-project",
    projectName: "Unrelated Project",
    timelineId: "unrelated-sequence",
    timelineName: "Main",
    frameDuration: { value: "1001", timescale: "24000" },
    clips: [],
    projects: [
      { id: "unrelated-project", name: "Unrelated Project", sequences: [{ id: "unrelated-sequence", name: "Main" }] },
      { id: "created-project-stable", name: "Published Project", sequences: [{ id: "created-sequence-stable", name: "Main" }] },
    ],
    projectSnapshots: [
      {
        projectId: "unrelated-project",
        projectName: "Unrelated Project",
        timelineId: "unrelated-sequence",
        timelineName: "Main",
        frameDuration: { value: "1001", timescale: "24000" },
        clips: [],
      },
      {
        projectId: "created-project-stable",
        projectName: "Published Project",
        timelineId: "created-sequence-stable",
        timelineName: "Main",
        frameDuration: { value: "1001", timescale: "24000" },
        clips: [],
      },
    ],
  });
  const getIdentity = editor.getIdentity.bind(editor);
  editor.getIdentity = async () => ({ ...await getIdentity(), buildFingerprint: extensionFingerprint });
  return new AgentVideoRuntime(editor);
}

class FailingInspectionAdapter extends InMemoryEditorAdapter {
  public override async getIdentity(): Promise<never> {
    throw new Error("CAPABILITY_UNAVAILABLE: runtime inspection unavailable");
  }
}

async function withClient(
  runtime: AgentVideoRuntime,
  callback: (client: Client) => Promise<void>,
  overrides: {
    buildFingerprint?: { version: string; commit: string };
    requireBuildAlignment?: boolean;
    validationCommit?: string;
    inspectHost?: () => Promise<"running" | "stopped" | "unknown">;
    launchHost?: () => Promise<void>;
    inspectConsole?: () => Promise<"locked" | "unlocked" | "unknown">;
    inspectPublishRecord?: (jobId: string) => Promise<import("@framekit/final-cut").FinalCutProjectPublishJob>;
    headlessProjects?: import("@framekit/headless-application").HeadlessProjectWorkflow;
    includeConnectionCapabilities?: boolean;
    processMode?: "headless" | "headed";
    canonicalRecovery?: FileCanonicalRecoveryGuard;
    nativeEditor?: NativeFinalCutEditor;
    nativeOperationSession?: Pick<NativeOperationSession, "submit" | "status" | "retry" | "cancel">;
    projectPublisher?: FinalCutProjectPublisher;
    videoExporter?: FinalCutVideoExporter;
    sessionDirectory?: string;
  } = {},
): Promise<void> {
  const server = createMcpServer(runtime, {
    inspectPublishRecord: overrides.inspectPublishRecord,
    headlessProjects: overrides.headlessProjects,
    inspectHost: overrides.inspectHost,
    launchHost: overrides.launchHost,
    inspectConsole: overrides.inspectConsole,
    processMode: overrides.processMode ?? "headless",
    canonicalRecovery: overrides.canonicalRecovery,
    buildFingerprint: overrides.buildFingerprint ?? { version: "0.1.7", commit: "test-commit" },
    requireBuildAlignment: overrides.requireBuildAlignment,
    validationCommit: overrides.validationCommit,
    nativeEditor: overrides.nativeEditor,
    nativeOperationSession: overrides.nativeOperationSession,
    projectPublisher: overrides.projectPublisher,
    videoExporter: overrides.videoExporter,
    sessionDirectory: overrides.sessionDirectory,
    connectionStatus: () => ({
      state: "ready",
      editorDetected: true,
      extensionInstalled: true,
      identity: {
        name: "Final Cut Pro",
        version: "10.7.1",
        backend: "workflow-extension-ipc",
        buildFingerprint: extensionFingerprint,
      },
      ...(overrides.includeConnectionCapabilities === false ? {} : { capabilities: bridgeCapabilities }),
    }),
  });
  const client = new Client({ name: "runtime-alignment-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("the default build fingerprint identifies its package and source commit", () => {
  assert.equal(FRAMEKIT_BUILD_FINGERPRINT.version, FRAMEKIT_VERSION);
  assert.match(FRAMEKIT_BUILD_FINGERPRINT.commit, /^[0-9a-f]{40}$/i);
});

test("connection status and editor inspection share effective preflight", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));

    assert.deepEqual(status.identity, editor.identity);
    assert.deepEqual(status.capabilities, editor.capabilities);
    assert.deepEqual(status.preflight, editor.preflight);
    assert.equal(status.capabilities.editor.projectRead, false);
    assert.equal(status.preflight.fingerprint.version, "0.1.7");
    assert.equal(status.preflight.fingerprint.commit, "test-commit");
    assert.deepEqual(status.identity.buildFingerprint, extensionFingerprint);
    assert.deepEqual(editor.identity.buildFingerprint, extensionFingerprint);
    assert.equal(status.preflight.buildAlignment?.status, "matched");
  });
});

test("FCPXML and live sessions retain the Workflow Extension build fingerprint", async () => {
  await withClient(fcpxmlWithLiveRuntime(), async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));

    assert.deepEqual(status.identity.buildFingerprint, extensionFingerprint);
    assert.deepEqual(editor.identity.buildFingerprint, extensionFingerprint);
    assert.equal(status.preflight.buildAlignment?.status, "matched");
    assert.equal(editor.preflight.buildAlignment?.status, "matched");
  });
});

test("native handoff readiness requires target binding and a matching extension", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    })));

    assert.equal(readiness.status, "ready");
    assert.deepEqual(readiness.reasons, []);
    assert.deepEqual(readiness.targetBinding, { available: true, guarantee: "native-readback" });
    assert.equal(readiness.buildAlignment.status, "matched");
    assert.equal("createdTarget" in readiness, false);
    const editor = JSON.parse(textFrom(await client.callTool({ name: "editor.inspect", arguments: {} })));
    assert.equal(editor.preflight.nativeHandoffReadiness.status, "ready");
  }, { projectPublisher: handoffPublisher() });
});

test("native handoff readiness remains inspectable with the alignment guard enabled", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const editorResult = await client.callTool({ name: "editor.inspect", arguments: {} });
    assert.notEqual(editorResult.isError, true);
    const editor = JSON.parse(textFrom(editorResult));
    assert.equal(editor.preflight.nativeHandoffReadiness.status, "ready");
    assert.deepEqual(editor.preflight.nativeHandoffReadiness.reasons, []);

    const readinessResult = await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    });
    assert.notEqual(readinessResult.isError, true);
    const readiness = JSON.parse(textFrom(readinessResult));
    assert.equal(readiness.status, "ready");
    assert.equal(readiness.buildAlignment.status, "matched");
  }, {
    projectPublisher: handoffPublisher(),
    requireBuildAlignment: true,
    validationCommit: "test-commit",
  });
});

test("native handoff readiness reports a missing target-binding provider", async () => {
  const projectPublisher = {
    inspectReadiness: () => ({
      available: false,
      targetBindingAvailable: false,
      reasons: [{
        code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
        message: "The native library catalog cannot bind a published artifact to a created target",
      }],
    }),
  } as unknown as FinalCutProjectPublisher;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    })));

    assert.equal(readiness.status, "blocked");
    assert.equal(readiness.targetBinding.available, false);
    assert.ok(readiness.reasons.some((reason: { code: string }) => reason.code === "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE"));
    assert.equal("createdTarget" in readiness, false);
  }, { projectPublisher });
});

test("native handoff readiness reports an unconfigured publisher", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    })));

    assert.equal(readiness.status, "blocked");
    assert.deepEqual(readiness.targetBinding, { available: false, guarantee: "none" });
    assert.ok(readiness.reasons.some((reason: { code: string }) => reason.code === "FINAL_CUT_PUBLISH_PROVIDER_UNAVAILABLE"));
  });
});

test("native handoff readiness blocks an injected publisher without readiness methods", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    })));

    assert.equal(readiness.status, "blocked");
    assert.deepEqual(readiness.targetBinding, { available: false, guarantee: "none" });
    assert.ok(readiness.reasons.some((reason: { code: string }) => reason.code === "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE"));
    assert.equal("createdTarget" in readiness, false);
  }, { projectPublisher: {} as FinalCutProjectPublisher });
});

test("native handoff readiness does not call native UI providers", async () => {
  let nativeCalls = 0;
  const nativeEditor = {
    capabilities: () => { nativeCalls += 1; return {}; },
    inspect: async () => { nativeCalls += 1; return { readiness: {} }; },
  } as unknown as NativeFinalCutEditor;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: {},
    })));
    assert.equal(readiness.status, "ready");
    assert.equal(nativeCalls, 0);
  }, { nativeEditor, projectPublisher: handoffPublisher() });
});

test("native handoff readiness reports missing and mismatched extension fingerprints", async () => {
  for (const scenario of [
    {
      runtime: metadataOnlyRuntime(null),
      status: "missing",
      reason: "FRAMEKIT_BUILD_ALIGNMENT_MISSING",
    },
    {
      runtime: metadataOnlyRuntime({ version: "0.1.6", commit: "test-commit" }),
      status: "mismatched",
      reason: "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH",
    },
  ]) {
    await withClient(scenario.runtime, async (client) => {
      const readiness = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness",
        arguments: {},
      })));

      assert.equal(readiness.status, "blocked");
      assert.equal(readiness.buildAlignment.status, scenario.status);
      assert.ok(readiness.reasons.some((reason: { code: string }) => reason.code === scenario.reason));
    }, { projectPublisher: handoffPublisher() });
  }
});

test("native handoff readiness withholds targets until a publish job is verified", async () => {
  const createdTarget = {
    kind: "editor.project",
    libraryId: "native-library",
    eventId: "native-event",
    projectId: "native-project",
    sequenceId: "native-sequence",
    projectName: "Published Project",
    sequenceName: "Main",
  };
  const projectPublisher = handoffPublisher({
    pending: {
      jobId: "pending",
      state: "verification-pending",
      nextAction: "retry",
      retryable: true,
      createdTarget: undefined,
      result: undefined,
      error: { code: "FINAL_CUT_PUBLISH_TARGET_PENDING", message: "Native readback is pending" },
    },
    verified: {
      jobId: "verified",
      state: "verified",
      nextAction: "none",
      retryable: false,
      createdTarget,
      result: { verified: true, createdTarget },
    },
  });

  await withClient(metadataOnlyRuntime(), async (client) => {
    const pending = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: { verifyCurrentTarget: true, publishJobId: "pending" },
    })));
    assert.equal(pending.status, "blocked");
    assert.equal(pending.publish.state, "verification-pending");
    assert.equal("createdTarget" in pending, false);
    assert.ok(pending.reasons.some((reason: { code: string }) => reason.code === "FINAL_CUT_PUBLISH_TARGET_UNVERIFIED"));

    const verified = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: { verifyCurrentTarget: true, publishJobId: "verified" },
    })));
    assert.equal(verified.status, "verified");
    assert.equal(verified.publish.state, "verified");
    assert.deepEqual(verified.createdTarget, createdTarget);
    assert.deepEqual(verified.reasons, []);
  }, { projectPublisher });
});

test("native handoff readiness fails closed without live target revalidation", async () => {
  const createdTarget = {
    kind: "editor.project" as const,
    projectId: "native-project",
    sequenceId: "native-sequence",
    libraryId: "native-library",
    eventId: "native-event",
    projectName: "Published Project",
    sequenceName: "Main",
  };
  const projectPublisher = {
    inspectReadiness: () => ({ available: true, targetBindingAvailable: true, reasons: [] }),
    getPublishJob: () => ({
      jobId: "verified",
      state: "verified",
      createdTarget,
      result: { verified: true, createdTarget },
    }),
  } as unknown as FinalCutProjectPublisher;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: { verifyCurrentTarget: true, publishJobId: "verified" },
    })));
    assert.equal(readiness.status, "blocked");
    assert.equal("createdTarget" in readiness, false);
    assert.ok(readiness.reasons.some((reason: { code: string }) =>
      reason.code === "FINAL_CUT_PUBLISH_TARGET_REBIND_UNAVAILABLE"));
  }, { projectPublisher });
});

test("native handoff readiness blocks contradictory library or event identity", async () => {
  const createdTarget = {
    kind: "editor.project",
    projectId: "native-project",
    sequenceId: "native-sequence",
    libraryId: "native-library",
    eventId: "native-event",
    projectName: "Published Project",
    sequenceName: "Main",
  };
  const projectPublisher = handoffPublisher({
    "wrong-library": {
      jobId: "wrong-library",
      state: "verified",
      createdTarget,
      result: {
        verified: true,
        createdTarget: { ...createdTarget, libraryId: "other-library" },
      },
    },
    "wrong-event": {
      jobId: "wrong-event",
      state: "verified",
      createdTarget,
      result: {
        verified: true,
        createdTarget: { ...createdTarget, eventId: "other-event" },
      },
    },
  });

  await withClient(metadataOnlyRuntime(), async (client) => {
    for (const jobId of ["wrong-library", "wrong-event"]) {
      const readiness = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness",
        arguments: { verifyCurrentTarget: true, publishJobId: jobId },
      })));

      assert.equal(readiness.status, "blocked", `${jobId} must fail closed`);
      assert.equal(readiness.deliveryGuidance.nextAction, "inspect");
      assert.equal(readiness.deliveryGuidance.verificationRequired, true);
      assert.equal(readiness.deliveryGuidance.retryScope, "observation-only");
      assert.equal("createdTarget" in readiness, false);
      assert.ok(
        readiness.reasons.some((reason: { code: string }) => reason.code === "FINAL_CUT_PUBLISH_TARGET_UNVERIFIED"),
        JSON.stringify(readiness),
      );
    }
  }, { projectPublisher });
});

test("serves a verified native target after the publisher restarts", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-publisher-rebind-"));
  const sourcePath = join(directory, "approved.fcpxml");
  const source = '<fcpxml version="1.11"><library><event><project uid="source-project" name="Published Project"><sequence uid="source-sequence" name="Main" /></project></event></library></fcpxml>';
  await writeFile(sourcePath, source);

  let liveStateReads = 0;
  let targetBindingMismatch = false;
  let activeTargetMismatch = false;
  const publisherOptions = {
    enabled: true,
    sourcePath,
    publishJobDirectory: join(directory, "publish-jobs"),
    verificationTimeoutMs: 0,
    pollIntervalMs: 0,
    executor: async () => "imported",
    liveState: async () => {
      const imported = liveStateReads++ > 0;
      return {
        project: {
          id: imported
            ? activeTargetMismatch ? "changed-active-project" : "created-project-stable"
            : "existing-project",
          name: imported ? "Published Project" : "Existing Project",
        },
        sequence: {
          id: imported ? "created-sequence-stable" : "existing-sequence",
          name: imported ? "Main" : "Existing Sequence",
          startTime: { value: "0", timescale: "1" },
          duration: { value: "10", timescale: "1" },
          frameDuration: { value: "1", timescale: "24" },
        },
        revision: { id: `revision-${liveStateReads}`, sequence: liveStateReads, timestamp: new Date(0).toISOString() },
      };
    },
    targetBinding: async () => ({
      projectId: targetBindingMismatch ? "changed-project-stable" : "created-project-stable",
      sequenceId: "created-sequence-stable",
      libraryId: "created-library-stable",
      eventId: "created-event-stable",
      libraryPath: join(directory, "created-library.fcpbundle"),
    }),
    readCanonicalSnapshot: async () => new FcpxmlDocumentAdapter(sourcePath, undefined, {
      allowMissingImmutableIdsForReadback: true,
    }).readProject(),
  } as ConstructorParameters<typeof FinalCutProjectPublisher>[0] & { publishJobDirectory: string };

  try {
    const firstPublisher = new FinalCutProjectPublisher(publisherOptions);
    const prepared = await firstPublisher.preparePublish({
      sourceTransactionId: "txn-publish-rebind",
      artifactPath: sourcePath,
      artifactDigest: createHash("sha256").update(source).digest("hex"),
    });
    const dispatched = await firstPublisher.executePublishJob(prepared.jobId, true);
    assert.equal(dispatched.state, "verification-pending");
    const verified = await firstPublisher.executePublishJob(prepared.jobId, true, true);
    assert.equal(verified.state, "verified");

    const restartedPublisher = new FinalCutProjectPublisher(publisherOptions);
    const reboundRuntime = targetRebindingRuntime();
    await withClient(reboundRuntime, async (client) => {
      const status = await client.callTool({
        name: "artifact.publish.status",
        arguments: { jobId: verified.jobId },
      });
      assert.equal(status.isError ?? false, false, textFrom(status));
      const restored = JSON.parse(textFrom(status));
      assert.equal(restored.state, "verified");
      assert.deepEqual(restored.createdTarget, verified.createdTarget);

      const readiness = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness",
        arguments: { verifyCurrentTarget: true, publishJobId: verified.jobId },
      })));
      assert.equal(readiness.status, "verified");
      assert.deepEqual(readiness.createdTarget, {
        kind: "editor.project",
        projectId: "created-project-stable",
        sequenceId: "created-sequence-stable",
        libraryId: "created-library-stable",
        eventId: "created-event-stable",
        libraryPath: join(directory, "created-library.fcpbundle"),
        projectName: "Published Project",
        sequenceName: "Main",
      });

      targetBindingMismatch = true;
      const mismatchedReadiness = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness",
        arguments: { verifyCurrentTarget: true, publishJobId: verified.jobId },
      })));
      assert.equal(mismatchedReadiness.status, "blocked");
      assert.equal("createdTarget" in mismatchedReadiness, false);
      assert.ok(mismatchedReadiness.reasons.some((reason: { code: string }) =>
        reason.code === "FINAL_CUT_PUBLISH_TARGET_REBIND_FAILED"));
      targetBindingMismatch = false;

      activeTargetMismatch = true;
      const inactiveReadiness = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness",
        arguments: { verifyCurrentTarget: true, publishJobId: verified.jobId },
      })));
      assert.equal(inactiveReadiness.status, "blocked");
      assert.equal("createdTarget" in inactiveReadiness, false);
      assert.ok(inactiveReadiness.reasons.some((reason: { code: string }) =>
        reason.code === "FINAL_CUT_PUBLISH_TARGET_REBIND_FAILED"));
      activeTargetMismatch = false;

      const selection = JSON.parse(textFrom(await client.callTool({
        name: "project.select",
        arguments: {
          projectId: readiness.createdTarget.projectId,
          sequenceId: readiness.createdTarget.sequenceId,
        },
      })));
      assert.deepEqual(selection.observedActiveTarget, {
        projectId: "created-project-stable",
        sequenceId: "created-sequence-stable",
      });
      const canonical = await reboundRuntime.inspectProject();
      const base = createTimelineIrFromProjectSnapshot(canonical, { id: "final-cut" });
      const createdSession = JSON.parse(textFrom(await client.callTool({
        name: "session.create",
        arguments: { sessionId: "rebound-session", provider: { id: "final-cut" }, base },
      })));
      assert.equal(createdSession.document.base.project.id, "created-project-stable");
      assert.equal(createdSession.document.base.sequence.id, "created-sequence-stable");
      const restoredSession = JSON.parse(textFrom(await client.callTool({
        name: "session.inspect",
        arguments: { sessionId: "rebound-session" },
      })));
      assert.equal(restoredSession.document.base.project.id, readiness.createdTarget.projectId);
      assert.equal(restoredSession.document.base.sequence.id, readiness.createdTarget.sequenceId);
    }, {
      projectPublisher: restartedPublisher,
      inspectPublishRecord: id => readPersistedPublishRecord(publisherOptions.publishJobDirectory, id),
      sessionDirectory: join(directory, "sessions"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("publish status exposes distinct dispatch and verification errors", async () => {
  const publisher = handoffPublisher({
    pending: {
      jobId: "pending", state: "verification-pending", nextAction: "retry", retryable: true,
      dispatchError: { code: "FINAL_CUT_DELIVERY_TIMEOUT", message: "Dispatch acknowledgment timed out" },
      error: { code: "FINAL_CUT_PUBLISH_TARGET_PENDING", message: "Target not observed" },
    },
  });
  await withClient(metadataOnlyRuntime(), async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.status", arguments: { jobId: "pending" } })));
    assert.equal(status.dispatchError.code, "FINAL_CUT_DELIVERY_TIMEOUT");
    assert.equal(status.error.code, "FINAL_CUT_PUBLISH_TARGET_PENDING");
  }, { projectPublisher: publisher });
});

test("required local alignment fails clearly for a stale extension", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));

    assert.equal(status.state, "unavailable");
    assert.equal(status.lastError?.code, "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH");
    assert.match(status.lastError?.message ?? "", /extension commit test-commit does not match runtime commit intended-commit/);
    assert.equal(status.preflight, undefined);
  }, {
    buildFingerprint: { version: "0.1.7", commit: "intended-commit" },
    requireBuildAlignment: true,
    validationCommit: "intended-commit",
  });
});

test("required local alignment fails clearly for a different extension version", async () => {
  await withClient(metadataOnlyRuntime({ version: "0.1.6", commit: "test-commit" }), async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));

    assert.equal(status.state, "unavailable");
    assert.equal(status.lastError?.code, "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH");
    assert.match(status.lastError?.message ?? "", /extension version 0\.1\.6 does not match runtime version 0\.1\.7/);
    assert.equal(status.preflight, undefined);
  }, { requireBuildAlignment: true });
});

test("required local alignment blocks direct native edits when the extension is stale", async () => {
  let editCalls = 0;
  const nativeEditor = {
    edit: async () => {
      editCalls += 1;
      return { status: "edited" };
    },
  } as unknown as NativeFinalCutEditor;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const result = await client.callTool({
      name: "editor.native.edit",
      arguments: { type: "add-marker-at-playhead", name: "Review" },
    });

    assert.equal(result.isError, true);
    assert.match(textFrom(result), /FRAMEKIT_BUILD_ALIGNMENT_MISMATCH/);
    assert.equal(editCalls, 0);
  }, {
    requireBuildAlignment: true,
    validationCommit: "intended-commit",
    nativeEditor,
  });
});

test("publish status remains readable while native handoff rebind stays alignment guarded", async () => {
  const createdTarget = {
    kind: "editor.project",
    projectId: "created-project",
    sequenceId: "created-sequence",
    libraryId: "created-library",
    eventId: "created-event",
    libraryPath: "/tmp/created-library.fcpbundle",
    projectName: "Published Project",
    sequenceName: "Main",
  };
  const job = {
    jobId: "publish-job-stored",
    state: "verified",
    createdTarget,
    result: { verified: true, createdTarget },
  };
  let rebindCalls = 0;
  const projectPublisher = {
    isAvailable: () => true,
    inspectReadiness: () => ({ available: true, targetBindingAvailable: true, reasons: [] }),
    getPublishJob: () => job,
    loadPublishJob: async () => job,
    verifyCreatedTarget: async () => {
      rebindCalls += 1;
      return createdTarget;
    },
  } as unknown as FinalCutProjectPublisher;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const status = await client.callTool({
      name: "artifact.publish.status",
      arguments: { jobId: job.jobId },
    });
    assert.equal(status.isError ?? false, false, textFrom(status));
    assert.equal(JSON.parse(textFrom(status)).state, "verified");

    const readiness = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.handoff.readiness",
      arguments: { verifyCurrentTarget: true, publishJobId: job.jobId },
    })));
    assert.equal(readiness.status, "blocked");
    assert.ok(readiness.reasons.some((reason: { code: string }) =>
      reason.code === "FINAL_CUT_PUBLISH_TARGET_REBIND_FAILED"));
    assert.equal(rebindCalls, 0);
  }, {
    projectPublisher,
    requireBuildAlignment: true,
    validationCommit: "intended-commit",
  });
});

test("required local alignment blocks native publishing and export providers", async () => {
  let publishCalls = 0;
  let exportCalls = 0;
  const projectPublisher = {
    isAvailable: () => true,
    executionMode: () => "background-capable",
    getPublishJob: () => undefined,
    executePublishJob: async () => {
      publishCalls += 1;
      return { state: "completed" };
    },
  } as unknown as FinalCutProjectPublisher;
  const videoExporter = {
    isAvailable: () => true,
    exportVideo: async () => {
      exportCalls += 1;
      return { verified: true };
    },
  } as unknown as FinalCutVideoExporter;

  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({
    projectId: "project-1",
    projectName: "Alignment Guard Test",
    timelineId: "timeline-1",
    timelineName: "Main",
    clips: [],
  }));

  await withClient(runtime, async (client) => {
    const publish = await client.callTool({
      name: "artifact.publish.execute",
      arguments: { jobId: "job-1", confirm: true },
    });
    assert.equal(publish.isError, true);
    assert.match(textFrom(publish), /FRAMEKIT_BUILD_ALIGNMENT_MISMATCH/);
    assert.equal(publishCalls, 0);

    const exportResult = await client.callTool({
      name: "timeline.export",
      arguments: { outputPath: "/tmp/final.mp4", preset: "master" },
    });
    assert.equal(exportResult.isError, true);
    assert.match(textFrom(exportResult), /FRAMEKIT_BUILD_ALIGNMENT_MISMATCH/);
    assert.equal(exportCalls, 0);
  }, {
    requireBuildAlignment: true,
    validationCommit: "intended-commit",
    includeConnectionCapabilities: false,
    projectPublisher,
    videoExporter,
  });
});

test("required local alignment serializes native operation status results", async () => {
  const job = {
    jobId: "job-1",
    operation: "replace-clip",
    state: "waiting_for_final_cut",
    accepted: true,
    completed: false,
    verified: false,
    restored: false,
  };
  const nativeOperationSession = {
    status: () => job,
  } as unknown as Pick<NativeOperationSession, "submit" | "status" | "retry" | "cancel">;

  await withClient(metadataOnlyRuntime(), async (client) => {
    const result = JSON.parse(textFrom(await client.callTool({
      name: "editor.native.operation.status",
      arguments: { jobId: "job-1" },
    })));
    assert.deepEqual(result, job);
  }, {
    requireBuildAlignment: true,
    nativeOperationSession,
  });
});

test("connection status becomes unavailable when inspection fails", async () => {
  const runtime = new AgentVideoRuntime(new FailingInspectionAdapter({
    projectId: "project-1",
    projectName: "Inspection Failure Fixture",
    timelineId: "timeline-1",
    timelineName: "Main",
    clips: [],
  }));

  await withClient(runtime, async (client) => {
    const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));

    assert.equal(status.state, "unavailable");
    assert.deepEqual(status.lastError, {
      code: "CAPABILITY_UNAVAILABLE",
      message: "effective runtime capability inspection failed: CAPABILITY_UNAVAILABLE: runtime inspection unavailable",
    });
    assert.equal(status.capabilities, undefined);
    assert.equal(status.preflight, undefined);
  });
});

test("metadata-only project and media operations return structured capability failures", async () => {
  await withClient(metadataOnlyRuntime(), async (client) => {
    const project = await client.callTool({ name: "project.inspect", arguments: {} });
    assert.equal(project.isError, true);
    assert.deepEqual(JSON.parse(textFrom(project)), {
      code: "CAPABILITY_UNAVAILABLE",
      message: "project.inspect requires canonicalDocument.read",
      operation: "project.inspect",
      capability: "canonicalDocument.read",
      available: false,
      backend: "workflow-extension-ipc",
      guarantee: "none",
      unavailableReason: "canonical timeline reads are unavailable",
    });

    const media = await client.callTool({ name: "media.search", arguments: { query: "video" } });
    assert.equal(media.isError, true);
    assert.deepEqual(JSON.parse(textFrom(media)), {
      code: "CAPABILITY_UNAVAILABLE",
      message: "media.search requires observation.media",
      operation: "media.search",
      capability: "observation.media",
      available: false,
      backend: "workflow-extension-ipc",
      guarantee: "none",
      unavailableReason: "media observation is unavailable",
    });
  });
});

test("handoff readiness rejects incomplete, substituted or mutable native identity before exposing a target", async () => {
  const target = { kind: "editor.project" as const, libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence", projectName: "New", sequenceName: "Timeline" };
  for (const fault of [
    "wrong-job", "blank-project", "missing-event", "missing-library", "invalid-kind", "disabled", "no-binding",
    "path-during-rebind", "result-path", "observed-event", "requested-path", "agreed-wrong-request",
    "replaced-before-rebind", "persisted-replacement", "replaced-during-rebind",
    "cached-during-rebind", "durable-during-rebind", "changed-during-rebind",
  ]) {
    const saved = { ...target, libraryPath: "/approved.fcpbundle",
      ...(fault === "blank-project" ? { projectId: " " } : {}),
      ...(fault === "missing-event" ? { eventId: undefined } : {}),
      ...(fault === "missing-library" ? { libraryId: undefined } : {}),
      ...(fault === "invalid-kind" ? { kind: "artifact" } : {}),
    };
    const job = {
      jobId: fault === "wrong-job" ? "other" : "requested", state: "verified", createdTarget: saved,
      ...(fault === "agreed-wrong-request" && { targetLibraryPath: "/other.fcpbundle" }),
      ...(fault === "observed-event" && { observedTarget: { ...saved, eventId: "other" } }),
      result: {
        verified: true,
        createdTarget: fault === "result-path" ? { ...saved, libraryPath: "/other.fcpbundle" } : saved,
        ...(["requested-path", "agreed-wrong-request"].includes(fault) && { targetLibraryPath: "/other.fcpbundle" }),
      },
    };
    let reads = 0;
    let loads = 0;
    let inspections = 0;
    const publisher = {
      inspectReadiness: () => ({ available: fault !== "disabled", targetBindingAvailable: fault !== "no-binding", reasons: [] }),
      getPublishJob: () => {
        loads++;
        if ((fault === "replaced-before-rebind" && loads > 1) || (["replaced-during-rebind", "cached-during-rebind"].includes(fault) && reads)) {
          return { ...job, sourceTransactionId: "replacement" };
        }
        return job;
      },
      verifyCreatedTarget: async () => {
        reads++;
        if (fault === "path-during-rebind") return { ...saved, libraryPath: "/other.fcpbundle" };
        if (fault === "changed-during-rebind") saved.sequenceId = "substituted";
        return saved;
      },
    } as unknown as FinalCutProjectPublisher;
    await withClient(metadataOnlyRuntime(), async client => {
      const result = JSON.parse(textFrom(await client.callTool({
        name: "editor.native.handoff.readiness", arguments: { verifyCurrentTarget: true, publishJobId: "requested" },
      })));
      assert.equal(result.status, "blocked", fault);
      assert.equal("createdTarget" in result, false);
      assert.ok(result.reasons.length > 0);
      assert.equal(reads, fault.endsWith("-during-rebind") ? 1 : 0, fault);
    }, {
      projectPublisher: publisher,
      ...(["persisted-replacement", "cached-during-rebind", "durable-during-rebind"].includes(fault) && {
        inspectPublishRecord: async () => ({
          ...job, ...(((fault === "persisted-replacement" && inspections++ > 0) ||
            (fault === "durable-during-rebind" && reads)) && { sourceTransactionId: "replacement" }),
        } as unknown as FinalCutProjectPublishJob),
      }),
    });
  }
});

test("headed handoff reports a stale bridge before reservation and resumes the same job", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-alignment-"));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "checkpoint.json"));
  const fingerprint = { ...extensionFingerprint, version: "0.1.6" };
  const ids: string[] = [];
  const projectPublisher = {
    isAvailable: () => true,
    executionMode: () => "background-capable",
    getPublishJob: () => ({ jobId: "publish-job-stale", state: "awaiting-confirmation" }),
    executePublishJob: async (jobId: string) => {
      ids.push(jobId);
      return { jobId, state: "verification-pending" };
    },
  } as unknown as FinalCutProjectPublisher;
  try {
    await withClient(metadataOnlyRuntime(fingerprint), async (client) => {
      const status = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));
      assert.equal(status.state, "ready");
      assert.equal(status.capabilities.families.connection.status.available, true);
      assert.equal(status.preflight.capabilities.connection.status.available, true);
      assert.equal(status.nativeHandoffReadiness.status, "blocked");
      assert.equal(status.nativeHandoffReadiness.reasons[0].code, "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH");
      assert.equal(status.capabilities.editor.artifactPublish, false);
      assert.equal(status.preflight.nativeHandoffReadiness.status, "blocked");
      const execute = () => client.callTool({
        name: "artifact.publish.execute", arguments: { jobId: "publish-job-stale", confirm: true },
      });
      assert.match(textFrom(await execute()), /FRAMEKIT_BUILD_ALIGNMENT_MISMATCH/);
      assert.deepEqual(ids, []);
      await guard.assertClear();
      fingerprint.version = extensionFingerprint.version;
      const ready = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {} })));
      assert.equal(ready.state, "ready");
      assert.equal(ready.capabilities.editor.artifactPublish, true);
      assert.equal(JSON.parse(textFrom(await execute())).state, "verification-pending");
      assert.deepEqual(ids, ["publish-job-stale"]);
    }, { processMode: "headed", projectPublisher, canonicalRecovery: guard });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("fresh handoff waits for approved launch and checks the loaded build before baseline", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const calls: string[] = [];
  let running = false;
  let launches = 0;
  let connected = false;
  const fingerprint = { ...extensionFingerprint, commit: "stale" };
  const runtime = metadataOnlyRuntime(fingerprint);
  const inspect = runtime.inspectEditor.bind(runtime);
  runtime.inspectEditor = async (...args) => {
    calls.push("bridge");
    if (!connected) throw new Error(directory);
    return inspect(...args);
  };
  const projectPublisher = new FinalCutProjectPublisher({
    enabled: true,
    liveState: async () => { calls.push("baseline"); throw new NoActiveSequenceError(directory); },
    targetBinding: async () => { throw new Error(directory); },
    readCanonicalSnapshot: async () => { throw new Error(directory); },
    inspectPermissions: async () => ({ automation: true, accessibility: true }),
    inspectCatalog: async () => true,
  });
  await withClient(runtime, async client => {
    const args = { operation: "createFreshProject", targetLibraryPath: join(directory, "fresh.fcpbundle") };
    const read = async (input = {}) => JSON.parse(textFrom(await client.callTool({
      name: "connection.status", arguments: { ...args, ...input },
    }))).nativeHandoffReadiness;
    const occupied = join(directory, "taken.fcpbundle");
    await writeFile(occupied, "");
    const invalid = await read({ targetLibraryPath: occupied, confirmLaunch: true });
    assert.equal(invalid.workflowCapabilities.operations.import.reason, "destination");
    assert.equal(invalid.host, "stopped");
    assert.doesNotMatch(JSON.stringify(invalid), /confirmLaunch/);
    assert.deepEqual(calls.splice(0), ["host"]);
    const stopped = await read();
    assert.deepEqual(calls.splice(0), ["host"]);
    assert.equal(stopped.workflowCapabilities.operations.import.reason, "appStopped");
    assert.match(stopped.nextAction, /approval.*confirmLaunch/);
    const reservation = await guard.beginNative("native.searchmedia");
    assert.equal((await read({ confirmLaunch: true })).checks.retainedOperation, "blocked");
    await reservation.release();
    const mixed = await client.callTool({ name: "connection.status",
      arguments: { ...args, workflow: { jobId: "saved" }, confirmLaunch: true } });
    assert.equal(mixed.isError, true);
    assert.deepEqual(calls, []);
    for (const expected of [["host", "launch"], ["host", "launch", "host"]]) {
      const failed = await read({ confirmLaunch: true });
      assert.equal(failed.host, expected.length === 2 ? "unknown" : "stopped");
      assert.equal(failed.launch, "unconfirmed");
      assert.notEqual(failed.status, "ready");
      assert.deepEqual(calls.splice(0), expected);
    }
    const disconnected = await read({ confirmLaunch: true });
    assert.deepEqual(calls.splice(0), ["host", "launch", "host", "bridge"]);
    assert.equal(disconnected.host, "running");
    assert.equal(disconnected.launch, "requested-running");
    assert.equal(disconnected.workflowCapabilities.operations.import.reason, "extensionUnavailable");
    connected = true;
    assert.equal((await read()).checks.loadedBuild, "blocked");
    assert.deepEqual(calls.splice(0), ["host", "bridge"]);
    fingerprint.commit = extensionFingerprint.commit;
    const empty = await read();
    assert.equal(empty.status, "ready");
    assert.equal(empty.checks.baseline, "empty");
    assert.equal(empty.host, "running");
    assert.equal(empty.launch, "already-running");
    // The publisher independently rechecks alignment immediately before baseline readback.
    assert.deepEqual(calls, ["host", "bridge", "bridge", "baseline"]);
  }, { processMode: "headed", projectPublisher, canonicalRecovery: guard,
    inspectConsole: async () => "unlocked",
    inspectHost: async () => { calls.push("host"); return running ? "running" : "stopped"; },
    launchHost: async () => {
      calls.push("launch");
      if (++launches === 1) throw new Error("launch failed");
      running = launches > 2;
    },
  });
});

test("running host requires live capabilities and clear guards after inspection", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const scenario of ["offline", "retainedOperation", "console"]) await t.test(scenario, async () => {
    let requests = 0, running = false, locked = false;
    const live = new FinalCutLiveAdapter({ request: async () => { requests++; throw new Error("offline"); } });
    const runtime = new AgentVideoRuntime(new FinalCutSessionAdapter({ live, assets: { listAssets: async () => [] } }));
    const guard = new FileCanonicalRecoveryGuard(join(directory, scenario));
    await withClient(runtime, async client => {
      const result = JSON.parse(textFrom(await client.callTool({ name: "connection.status", arguments: {
        operation: "createFreshProject", targetLibraryPath: join(directory, "new.fcpbundle"), confirmLaunch: true,
      } })));
      assert.equal(result.state, "unavailable");
      const reason = result.nativeHandoffReadiness.workflowCapabilities.operations.import.reason;
      assert.equal(reason, scenario === "offline" ? "extensionUnavailable" : scenario);
      if (scenario === "offline") assert.ok(requests > 0);
      else assert.equal(requests, 0);
    }, { processMode: "headed", canonicalRecovery: guard, inspectConsole: async () => locked ? "locked" : "unlocked",
      launchHost: async () => { running = true; },
      inspectHost: async () => {
        if (!running) return "stopped";
        if (scenario === "retainedOperation") await guard.beginNative("native.searchmedia");
        if (scenario === "console") locked = true;
        return "running";
      },
    });
  });
});

test("launch reports a newly locked console or retained operation before probing the bridge", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-launch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const blocker of ["console", "retainedOperation"]) {
    const guard = new FileCanonicalRecoveryGuard(join(directory, blocker));
    const runtime = metadataOnlyRuntime();
    const calls: string[] = [];
    runtime.inspectEditor = async () => { calls.push("bridge"); throw new Error(); };
    await withClient(runtime, async client => {
      const response = await client.callTool({ name: "connection.status", arguments: {
        operation: "createFreshProject", targetLibraryPath: join(directory, "new.fcpbundle"), confirmLaunch: true,
      } });
      const result = JSON.parse(textFrom(response)).nativeHandoffReadiness;
      assert.deepEqual(calls, ["host", "launch"]);
      assert.equal(result.checks[blocker], "blocked");
      assert.equal(result.workflowCapabilities.operations.import.reason, blocker);
    }, { processMode: "headed", canonicalRecovery: guard,
      inspectConsole: async () => blocker === "console" && calls.includes("launch") ? "locked" : "unlocked",
      inspectHost: async () => { calls.push("host"); return "stopped"; },
      launchHost: async () => {
        calls.push("launch");
        if (blocker === "retainedOperation") await guard.beginNative("native.searchmedia");
      },
    });
  }
});

test("fresh project readiness explains each gate without disclosing paths or dispatching", async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-private-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guard = new FileCanonicalRecoveryGuard(join(directory, "pending.json"));
  const targetLibraryPath = join(directory, "fresh.fcpbundle");
  await writeFile(join(directory, "existing.fcpbundle"), "");
  for (const [scenario, status, gate, evidence] of [
    ["active", "ready", "baseline", "active"],
    ["untested", "ready", "baseline", "active"],
    ["unfocused", "ready", "baseline", "active"],
    ["empty", "ready", "baseline", "empty"],
    ["missing", "unknown", "baseline", "unknown"],
    ["incomplete", "unknown", "baseline", "unknown"],
    ["automation", "blocked", "automation", "blocked"],
    ["accessibility", "blocked", "accessibility", "blocked"],
    ["permissions", "unknown", "automation", "unknown"],
    ["existing", "blocked", "destination", "blocked"],
    ["unspecified", "unknown", "destination", "unknown"],
    ["no-build", "unknown", "loadedBuild", "unknown"],
    ["stale", "blocked", "loadedBuild", "blocked"],
    ["disabled", "blocked", "nativeWrites", "blocked"],
    ["offline", "blocked", "liveProvider", "blocked"],
    ["catalog", "blocked", "catalog", "blocked"],
    ["pending", "blocked", "retainedOperation", "blocked"],
    ["locked", "blocked", "console", "blocked"],
  ] as const) await t.test(scenario, async () => {
    let probes = 0;
    const runtime = metadataOnlyRuntime(scenario === "no-build" ? null : scenario === "stale" ? { ...extensionFingerprint, commit: "old" } : extensionFingerprint);
    const inspect = runtime.inspectEditor.bind(runtime);
    runtime.inspectEditor = async (...args) => { probes++; return inspect(...args); };
    const reservation = scenario === "pending" ? await guard.beginNative("native.searchmedia") : undefined;
    const bytes = reservation && await readFile(join(directory, "pending.json"));
    const projectPublisher = new FinalCutProjectPublisher({
      enabled: scenario !== "disabled",
      liveState: scenario === "offline" ? undefined : async () => {
        probes++;
        if (scenario === "empty") throw new NoActiveSequenceError(directory);
        if (scenario === "missing") throw new Error(directory);
        const revision = { id: "r", sequence: 1, timestamp: new Date(0).toISOString() };
        const frameDuration = { value: "1", timescale: "24" };
        return scenario === "incomplete" ? { revision } : {
          revision, project: { id: "p", name: "Project" },
          sequence: { id: "s", name: "Main", frameDuration, startTime: { value: "0", timescale: "24" }, duration: frameDuration },
        };
      },
      targetBinding: async () => { throw new Error(directory); },
      readCanonicalSnapshot: async () => { throw new Error(directory); },
      inspectPermissions: async () => {
        probes++;
        if (scenario === "permissions") throw new Error(directory);
        return { automation: scenario !== "automation", accessibility: scenario !== "accessibility" };
      },
      inspectCatalog: async () => { probes++; return scenario !== "catalog"; },
    });
    const args = { operation: "createFreshProject", ...(scenario === "unspecified" ? {} : {
      targetLibraryPath: scenario === "existing" ? join(directory, "existing.fcpbundle") : targetLibraryPath,
    }) };
    try {
      await withClient(runtime, async (client) => {
        const read = async (name: string, input = {}) => JSON.parse(textFrom(await client.callTool({ name, arguments: input })));
        const response = await client.callTool({ name: "editor.native.handoff.readiness", arguments: args });
        const result = JSON.parse(textFrom(response));
        assert.deepEqual(response._meta?.["framekit/delivery"], result.deliveryGuidance);
        if (status !== "ready") {
          assert.equal(result.deliveryGuidance.dispatchCertainty, scenario === "pending" ? "unknown" : "not-sent");
          assert.equal(result.deliveryGuidance.retryScope, "observation-only");
        }
        assert.equal(result.status, status);
        assert.equal(result.checks[gate], evidence);
        assert.ok(result.nextAction.length > 10);
        assert.ok(result.requiresPreparedArtifact.includes("artifactDigest"));
        assert.equal(JSON.stringify(result).includes(directory), false);
        const connection = await read("connection.status", args);
        assert.deepEqual(connection.nativeHandoffReadiness, result);
        const summary = result.workflowCapabilities;
        assert.equal(summary.advisory, true);
        assert.equal(summary.operations.import.status, status);
        assert.equal(summary.operations.nativeEditing.status,
          scenario === "active" ? "ready" : scenario === "untested" ? "unknown" : "blocked");
        assert.equal(summary.operations.recoveryInspection.status, "ready");
        for (const step of Object.values<any>(summary.operations)) {
          assert.ok(step.nextAction);
          if (step.status !== "ready") assert.ok(step.reason);
        }
        if (scenario === "locked") assert.equal(probes, 2, "only the two console checks are permitted");
        if (scenario === "pending") {
          await read("connection.status");
          const job = await read("editor.native.handoff.readiness", { publishJobId: "some-job" });
          assert.equal(job.status, "blocked");
          assert.equal(job.operation, undefined);
          assert.equal(job.deliveryGuidance.jobId, "some-job");
          assert.equal(job.deliveryGuidance.nextAction, "inspect");
          const mixed = await client.callTool({ name: "editor.native.handoff.readiness",
            arguments: { publishJobId: "some-job", operation: "createFreshProject" } });
          assert.equal(mixed.isError, true);
          assert.deepEqual(mixed._meta?.["framekit/delivery"], job.deliveryGuidance);
          assert.deepEqual(await readFile(join(directory, "pending.json")), bytes);
          assert.equal(job.targetBinding.available, true);
          assert.equal(job.reasons[0].code, "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED");
          assert.equal(probes, 0);
          assert.equal((await guard.inspectNativeReservation())?.reservationId, reservation?.reservationId);
        }
        if (scenario === "disabled") {
          assert.equal(result.checks.targetBinding, "ready");
          assert.equal(result.checks.liveProvider, "ready");
        }
        if (scenario === "stale") assert.match(result.nextAction, /restart/i);
      }, { processMode: "headed", projectPublisher, canonicalRecovery: guard,
        inspectConsole: async () => { probes++; return scenario === "locked" ? "locked" : "unlocked"; },
        nativeEditor: ["active", "empty", "untested", "unfocused", "pending", "locked"].includes(scenario) ? {
          capabilities: () => { probes++; return { selectionEdit: true }; },
          inspect: async () => {
            probes++;
            if (scenario === "untested") throw new Error(directory);
            return { available: scenario === "active", readiness: { state: scenario === "active" ? "ready" : "unavailable" } };
          },
        } as unknown as NativeFinalCutEditor : undefined,
      });
    } finally {
      await reservation?.release();
    }
  });
});

test("workflow job inspection checks only cached status under retained v2 search", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-status-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "reservation.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  await guard.beginNative("native.searchmedia");
  const before = await readFile(path);
  assert.equal(JSON.parse(before.toString()).version, 2);
  let loads = 0;
  const publisher = handoffPublisher({ cached: { jobId: "cached", state: "awaiting-confirmation" } });
  publisher.loadPublishJob = async () => { loads++; throw new Error("unexpected job load"); };
  const runtime = metadataOnlyRuntime();
  runtime.inspectEditor = async () => { loads++; throw new Error("unexpected live probe"); };
  await withClient(runtime, async client => {
    for (const [jobId, status] of [["cached", "ready"], ["persisted", "unknown"], [undefined, "unknown"]]) {
      const args = { workflow: { jobId } };
      const read = async (name: string) => JSON.parse(textFrom(await client.callTool({ name, arguments: args })));
      const result = await read("editor.native.handoff.readiness");
      assert.deepEqual((await read("connection.status")).nativeHandoffReadiness, result);
      assert.equal(result.workflowCapabilities.operations.jobInspection.status, status);
      assert.equal(result.workflowCapabilities.operations.import.status, "blocked");
    }
  }, { canonicalRecovery: guard, projectPublisher: publisher, processMode: "headed" });
  assert.equal(loads, 0);
  assert.deepEqual(await readFile(path), before);
});

test("resume checks durable intent before any native operation", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pending.json");
  const guard = new FileCanonicalRecoveryGuard(path);
  const digest = "a".repeat(64);
  const revision = { id: "r", sequence: 2, timestamp: new Date(0).toISOString() };
  const resume = { jobId: "publish-job-11111111-1111-4111-8111-111111111111", projectId: "local", sequenceId: "cut",
    expectedRevision: revision, sourceTransactionId: "headless-rough-cut:one", artifactDigest: digest,
    artifactPath: join(directory, "cut.fcpxml"), targetLibraryPath: join(directory, "fresh.fcpbundle") };
  const createdTarget = { kind: "editor.project", projectId: "p", sequenceId: "s", libraryId: "l", eventId: "e",
    libraryPath: resume.targetLibraryPath, projectName: "Coffee" };
  const source = { sourceTransactionId: resume.sourceTransactionId, sourcePath: resume.artifactPath,
    sourceTarget: { kind: "artifact", artifactPath: resume.artifactPath }, targetLibraryPath: resume.targetLibraryPath };
  const media = [{ source: "clip", sha256: digest }];
  const job = { ...source, jobId: resume.jobId, artifactDigest: digest, state: "verified", nextAction: "none",
    handoff: { route: "background-document-open" }, createdTarget, result: { ...source, verified: true, createdTarget,
      sourceMediaIntegrity: { unchanged: true, digests: media },
      semanticReadback: { verified: true, expectedDigest: digest, observedDigest: digest, checked: FINAL_CUT_PUBLISH_READBACK_CHECKS } } };
  const calls: string[] = [];
  const runtime = metadataOnlyRuntime();
  runtime.inspectEditor = async () => { calls.push("live"); throw new Error("unexpected live call"); };
  const publisher = handoffPublisher({ [resume.jobId]: job });
  publisher.verifyCreatedTarget = async () => { calls.push("rebind"); throw new Error(); };
  publisher.preparePublish = async () => { calls.push("prepare"); throw new Error(); };
  publisher.executePublishJob = async () => { calls.push("dispatch"); throw new Error(); };
  const headlessProjects = { verifyPublishableRoughCutTransaction: async () => {
    calls.push("proof");
    return { ...resume, canonicalRevision: revision, sourceMediaDigests: media };
  } } as unknown as import("@framekit/headless-application").HeadlessProjectWorkflow;
  const dispatched = { ...source, jobId: resume.jobId, state: "verification-pending", nextAction: "status",
    delivery: { status: "dispatched" }, handoff: { automaticOpening: true } };
  for (const [observedTarget, stage, code] of [[undefined, "dispatched"], [createdTarget, "observed"],
    [createdTarget, "dispatched", "PUBLISH_OBSERVED_TARGET_CHANGED"],
    [createdTarget, "dispatched", "FINAL_CUT_PUBLISH_TARGET_MISMATCH"],
    [{ ...createdTarget, libraryPath: "/different.fcpbundle" }, "dispatched"]] as const) {
    await withClient(runtime, async client => {
      const result = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.status", arguments: { jobId: resume.jobId } })));
      assert.deepEqual(result.handoffEvidence, { import: stage, open: code ? "stale" : stage === "observed" ? "observed" : "unverified", readback: "unverified" });
      assert.equal(result.nativeVerified, false);
    }, { projectPublisher: handoffPublisher({ [resume.jobId]: { ...dispatched, observedTarget, ...(code && { error: { code, message: "changed" } }) } }) });
  }
  let record: unknown = job;
  const options = { processMode: "headed" as const, projectPublisher: publisher, canonicalRecovery: guard, headlessProjects,
    inspectConsole: async () => { calls.push("console"); return "unlocked" as const; },
    inspectPublishRecord: async (id: string) => {
      calls.push("status");
      if (id !== job.jobId) throw new Error("missing");
      return structuredClone(record) as import("@framekit/final-cut").FinalCutProjectPublishJob;
    } };
  await withClient(runtime, async client => {
    const read = async (input: object, name = "editor.native.handoff.readiness") => {
      const response = await client.callTool({ name, arguments: { ...input } });
      const data = JSON.parse(textFrom(response));
      const result = data.nativeHandoffReadiness ?? data;
      assert.deepEqual(response._meta?.["framekit/delivery"], result.deliveryGuidance);
      return result;
    };
    for (let i = 0; i < 2; i++) {
      const status = JSON.parse(textFrom(await client.callTool({ name: "artifact.publish.status", arguments: { jobId: job.jobId } })));
      assert.deepEqual(status.handoffEvidence, { import: "verified", open: "observed", readback: "verified" });
    }
    for (const name of ["editor.native.handoff.readiness", "connection.status"]) {
      calls.length = 0;
      const result = await read({ resume }, name);
      assert.equal(calls[0], "status");
      assert.ok(calls.includes("proof"));
      assert.equal(result.status, "historical");
      assert.equal(result.receipt.createdTarget.projectId, "p");
      assert.deepEqual(result.receipt.handoffEvidence, { import: "verified", open: "observed", readback: "verified" });
      assert.equal(result.createdTarget, undefined);
      assert.equal(result.currentTargetVerified, false);
      assert.equal(result.deliveryGuidance.nextAction, "none");
    }
    for (const change of [{ jobId: "missing" }, { projectId: "Coffee" }, { sequenceId: "different" },
      { expectedRevision: { ...revision, sequence: 3 } }, { artifactDigest: "b".repeat(64) },
      { sourceTransactionId: "headless-rough-cut:other" }, { artifactPath: "/other.fcpxml" }, { targetLibraryPath: "/other.fcpbundle" }]) {
      const result = await read({ resume: { ...resume, ...change } });
      assert.equal(result.status, "blocked");
      assert.equal(result.receipt, undefined);
      assert.equal(result.deliveryGuidance.nextAction, "inspect");
      assert.equal(result.deliveryGuidance.retryScope, "observation-only");
    }
    await guard.beginNative("native.searchmedia");
    const bytes = await readFile(path);
    assert.equal((await read({ resume })).status, "historical");
    const { libraryPath, ...unlocated } = createdTarget;
    record = { ...job, createdTarget: unlocated, result: { ...job.result, createdTarget: unlocated } };
    for (const tool of ["editor.native.handoff.readiness", "connection.status"]) {
      const missing = await read({ resume }, tool);
      assert.equal(missing.status, "blocked");
      assert.equal(missing.receipt, undefined);
      assert.equal(missing.deliveryGuidance.nextAction, "inspect");
    }
    record = { ...job, observedTarget: createdTarget };
    assert.equal((await read({ resume })).status, "historical");
    for (const key of ["libraryId", "libraryPath", "eventId", "projectId", "sequenceId"]) {
      record = { ...job, observedTarget: { ...createdTarget, [key]: "other" } };
      for (const tool of ["editor.native.handoff.readiness", "connection.status"]) {
        const conflict = await read({ resume }, tool);
        assert.equal(conflict.status, "blocked", key);
        assert.equal(conflict.receipt, undefined);
        assert.equal(conflict.deliveryGuidance.nextAction, "inspect");
      }
    }
    record = { ...job, result: { ...job.result, createdTarget: { ...createdTarget, sequenceId: "other" } } };
    assert.equal((await read({ resume })).status, "blocked");
    record = { ...source, jobId: job.jobId, artifactDigest: digest, state: "verification-pending", nextAction: "confirm-verification" };
    const pending = await Promise.all([read({ resume }), read({ resume })]);
    assert.ok(pending.every(result => result.deliveryGuidance.nextAction === "inspect"));
    assert.deepEqual(await readFile(path), bytes);
    assert.ok(calls.every(call => call === "status" || call === "proof"));
  }, options);

  // Only the owner of a settled dispatch can enter verification, even when two clients race.
  const ownerPath = join(directory, "owner.json");
  const owner = new FileCanonicalRecoveryGuard(ownerPath);
  const pending = { ...source, jobId: job.jobId, artifactDigest: digest, handoff: job.handoff,
    state: "verification-pending", nextAction: "confirm-verification" };
  const prepared = { ...pending, state: "awaiting-confirmation", nextAction: "confirm" };
  let dispatches = 0;
  let verifications = 0;
  let locked = false;
  let current: any = prepared;
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const ownerPublisher = {
    ...handoffPublisher(), isAvailable: () => true, executionMode: () => "background-capable",
    getPublishJob: () => current, loadPublishJob: async () => current,
    executePublishJob: async () => { dispatches++; current = pending; return pending; },
    verifyPublishJob: async () => { verifications++; entered(); await held; current = job; return job; },
  } as unknown as FinalCutProjectPublisher;
  const ownerOptions = { ...options, canonicalRecovery: owner, projectPublisher: ownerPublisher,
    inspectConsole: async () => locked ? "locked" as const : "unlocked" as const,
    inspectPublishRecord: async () => structuredClone(current) };
  await withClient(metadataOnlyRuntime(), async client => {
    const execute = (input: object) => client.callTool({ name: "artifact.publish.execute", arguments: { jobId: job.jobId, confirm: true, ...input } });
    const verify = () => execute({ resume, confirmVerification: true });
    const inspect = async (c: Client) => JSON.parse(textFrom(await c.callTool({ name: "editor.native.handoff.readiness", arguments: { resume } })));
    const unspent = await inspect(client);
    assert.equal(unspent.status, "awaiting-confirmation");
    assert.equal(unspent.next.arguments.operation, "createFreshProject");
    assert.equal(unspent.deliveryGuidance.nextAction, "check-readiness");
    await execute({ confirmVerification: true });
    assert.equal(dispatches, 0, "verification alone cannot spend a prepared job");
    await verify();
    assert.equal(dispatches, 0, "readback must never spend a prepared job");
    await execute({});
    assert.equal(dispatches, 1);
    const before = await readFile(ownerPath);
    current = { ...pending, ...dispatched, observedTarget: createdTarget, nextAction: "confirm-verification",
      error: { code: "FINAL_CUT_PUBLISH_READBACK_TARGET_MISMATCH", message: "changed" } };
    const stale = await inspect(client);
    assert.equal(stale.deliveryGuidance.nextAction, "inspect");
    assert.equal(stale.deliveryProgress.lastVerifiedStage, "mp4-fcpxml");
    assert.equal(stale.deliveryProgress.outputs.fcpxml.digest, digest);
    assert.equal(stale.next.arguments.jobId, job.jobId);
    current = pending;
    assert.equal((await inspect(client)).deliveryGuidance.nextAction, "confirm-verification");
    await withClient(metadataOnlyRuntime(), async restarted => {
      assert.equal((await inspect(restarted)).deliveryGuidance.nextAction, "inspect");
    }, { ...ownerOptions, canonicalRecovery: new FileCanonicalRecoveryGuard(ownerPath) });
    locked = true;
    await verify();
    locked = false;
    await execute({ resume: { ...resume, projectId: "other" }, confirmVerification: true });
    assert.equal(verifications, 0);
    const first = verify();
    try {
      await Promise.race([started, first.then(() => assert.fail("owner was denied verification"))]);
      await verify();
      assert.equal(verifications, 1);
    } finally { finish(); }
    assert.equal(JSON.parse(textFrom(await first)).state, "verified");
    assert.equal((await inspect(client)).status, "historical");
    await verify();
    assert.equal(dispatches, 1);
    assert.equal(verifications, 1);
    assert.deepEqual(await readFile(ownerPath), before);
  }, ownerOptions);
});

test("passive references never bootstrap a bridge or prepare a replacement", async () => {
  const runtime = metadataOnlyRuntime();
  const calls: string[] = [];
  runtime.inspectEditor = async () => { calls.push("live"); throw new Error(); };
  const publisher = handoffPublisher();
  publisher.loadPublishJob = async () => { calls.push("status"); throw new Error("missing"); };
  await withClient(runtime, async client => {
    for (const input of [{ publishJobId: "missing" }, { workflow: { jobId: "missing" } }]) {
      calls.length = 0;
      const response = await client.callTool({ name: "editor.native.handoff.readiness", arguments: input });
      assert.deepEqual(calls, ["status"]);
      assert.equal((response._meta?.["framekit/delivery"] as any).nextAction, "inspect");
    }
    const preview = await client.callTool({ name: "artifact.publish.preview",
      arguments: { jobId: "missing", artifactPath: "cut", targetLibraryPath: "library", transactionId: "txn" } });
    assert.equal(preview.isError, true);
    assert.match(textFrom(preview), /INPUT_INVALID/);
    assert.equal((preview._meta?.["framekit/delivery"] as any).nextAction, "inspect");
    for (const name of ["connection.status", "editor.native.handoff.readiness"]) {
      for (const args of [{ jobId: "missing" }, { resume: { jobId: "missing" } }, { workflow: { jobId: "missing" }, publishJobId: "other" }]) {
        calls.length = 0;
        const response = await client.callTool({ name, arguments: args });
        assert.equal(response.isError, true);
        assert.equal((response._meta?.["framekit/delivery"] as any).nextAction, "inspect");
        assert.deepEqual(calls, []);
      }
    }
  }, { processMode: "headed", projectPublisher: publisher });
});

test("delivery discovery offers first-use choices without connecting and remembers only explicit selections", async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "delivery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "preference.json");
  let running = false;
  let installed = true;
  let connections = 0;
  let inspections = 0;
  let loaded = extensionFingerprint;
  const session = async (run: (call: (args?: Record<string, unknown>) => Promise<any>) => Promise<void>) => {
    const server = createMcpServer(metadataOnlyRuntime(), {
      deliveryPreferencePath: file,
      probeEditors: async () => [
        { id: "future", installed: true, running: true },
        { id: "final-cut", installed, running },
      ],
      inspectDeliveryBuild: async () => { inspections++; return loaded; },
      processMode: "headed", buildFingerprint: { ...extensionFingerprint, commit: "other" },
      canonicalRecovery: new FileCanonicalRecoveryGuard(join(directory, "pending.json")),
      inspectConsole: async () => "unlocked",
      connectionStatus: () => { connections++; throw Error("must not auto-connect"); },
      projectPublisher: handoffPublisher(),
      headlessProjects: {} as import("@framekit/headless-application").HeadlessProjectWorkflow,
    });
    const client = new Client({ name: "delivery", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      await run(async (args = {}) => {
        const result = await client.callTool({ name: "connection.delivery", arguments: args });
        if (result.isError) throw Error(textFrom(result));
        return JSON.parse(textFrom(result));
      });
    } finally { await client.close(); await server.close(); }
  };
  await session(async call => {
    const first = await call();
    assert.equal(first.reason, "choiceRequired");
    assert.deepEqual(first.choices.map((choice: any) => choice.destination), ["final-cut", "mp4-fcpxml", "mp4"]);
    assert.equal(first.editors[0].eligible, false);
    assert.equal(first.editors[1].running, false);
    assert.equal(inspections, 0);
    await call({ action: "change", destination: "mp4" });
    assert.equal((await call()).origin, "session");
    await assert.rejects(readFile(file), { code: "ENOENT" });
    await assert.rejects(call({ action: "change", destination: "media/movie.mov", remember: true }));
    await assert.rejects(call({ action: "change", destination: "mp4", remember: true, approvalToken: "secret" }));
    await assert.rejects(call({ remember: true }));
    await call({ action: "change", destination: "final-cut", remember: true });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { destination: "final-cut" });
  });
  installed = false;
  await session(async call => {
    const stale = await call();
    assert.equal(stale.origin, "saved");
    assert.equal(stale.destination, "final-cut");
    assert.equal(stale.readiness, "blocked");
    assert.equal(stale.resolved, false);
    assert.equal((await call({ projectDestination: "mp4-fcpxml" })).origin, "project");
    const local = await call({ destination: "mp4", projectDestination: "final-cut" });
    assert.equal(local.origin, "explicit");
    assert.deepEqual(local.requestedOutputs, ["mp4"]);
    assert.equal(local.readiness, "ready");
    installed = running = true;
    await call({ destination: "mp4" });
    await call({ projectDestination: "mp4-fcpxml" });
    await call({ action: "reset" });
    await call();
    await call({ action: "change", destination: "final-cut", remember: true });
    assert.equal(inspections, 0, "local, first-use and settings calls must not wait on the extension");
    const incompatible = await call();
    assert.equal(incompatible.editors[1].compatible, false);
    assert.equal(incompatible.reason, "loadedBuild");
    assert.equal(incompatible.advisory, true);
    assert.ok(incompatible.nextAction);
    assert.equal((await call({ destination: "future" })).reason, "unsupportedAdapter");
    loaded = { ...extensionFingerprint, commit: "other" };
    const recovered = await call();
    assert.equal(recovered.origin, "saved");
    assert.equal(recovered.readiness, "ready");
    assert.equal(recovered.editors[1].eligible, true);
    assert.equal(recovered.editors[1].compatible, true);
    assert.deepEqual(recovered.requestedOutputs, ["fcpxml", "openAutomatically", "verifyEditableTimeline"]);
    const pending = join(directory, "pending.json");
    await writeFile(pending, "unreadable recovery evidence");
    const before = inspections;
    assert.equal((await call()).reason, "retainedOperation");
    assert.equal(inspections, before);
    assert.equal(await readFile(pending, "utf8"), "unreadable recovery evidence");
    installed = running = false;
    assert.equal((await call({ action: "reset" })).destination, "mp4");
    await assert.rejects(readFile(file), { code: "ENOENT" });
  });
  assert.equal(connections, 0);
});

test("delivery probe skips non-Macs and separates installed from running", async () => {
  const { probeEditors } = await import("../../../apps/mcp-server/src/delivery-preference.js");
  const commands: string[] = [];
  const read = async (command: string) => {
    commands.push(command);
    return command.endsWith("mdfind") ? "/Applications/Moved.app\n" : "";
  };
  assert.deepEqual(await probeEditors("linux", read, async () => false), []);
  assert.deepEqual(commands, []);
  assert.deepEqual(await probeEditors("darwin", read, async () => false),
    [{ id: "final-cut", installed: false, running: false }]);
  assert.deepEqual(await probeEditors("darwin", read, async path => path.includes("Moved.app")),
    [{ id: "final-cut", installed: true, running: false }]);
  assert.deepEqual([...new Set(commands)], ["/usr/bin/mdfind", "/usr/bin/pgrep"]);
});
