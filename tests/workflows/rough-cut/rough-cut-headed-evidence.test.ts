import assert from "node:assert/strict";
import test from "node:test";
import { assertRoughCutImportedSource, approveRoughCutAction, approvedRoughCutImportTarget, assertRoughCutImportBinding, sanitizeRoughCutEvidence } from "../../../scripts/final-cut-evidence.mjs";

const environment = {
  framekitVersion: "0.1.7",
  finalCutVersion: "10.7.1",
  gitCommit: "a".repeat(40),
  nodeVersion: "v22.15.0",
  platform: "darwin",
  architecture: "arm64",
  osVersion: "Darwin Kernel Version 25.5.0",
};

test("rough-cut headed evidence preserves the verified workflow without private state", () => {
  const run = {
    passed: true,
    recordedAt: "2026-09-11T00:00:00.000Z",
    editor: { name: "Final Cut Pro", version: "10.7.1", backend: "workflow-extension-ipc" },
    capabilities: {
      editor: {
        canonicalTimelineMode: "metadata-only",
        projectRead: false,
        timelineSnapshotRead: false,
        timelineWrite: false,
        timelineArtifactWrite: false,
        readAfterWrite: false,
        incrementalChanges: false,
        rollback: false,
        assetDiscovery: true,
        liveStateRead: true,
        playheadWrite: false,
        frameCapture: false,
        privateDiagnostic: "/tmp/diagnostic.log",
      },
      analyzers: {},
    },
    nativeCapabilities: {
      mediaLibrarySearch: true,
      mediaImport: true,
      mediaSelection: true,
      mediaAppend: true,
      mediaInsert: true,
      titleDiscovery: true,
      titlePlacement: true,
      timelineFocus: true,
      undo: true,
      requiresAccessibility: true,
      requiresFinalCutFrontmost: true,
      privateDiagnostic: "native operation secret",
    },
    project: {
      before: { id: "project-1", name: "Disposable Rough Cut" },
      after: { id: "project-1", name: "Disposable Rough Cut" },
    },
    sequence: {
      before: { id: "sequence-1", name: "Main" },
      after: { id: "sequence-1", name: "Main" },
    },
    media: {
      resolution: { status: "passed", name: "rough-cut.mov", kind: "video", sourcePath: "/tmp/secret-source.mov" },
      imported: { status: "passed", name: "rough-cut.mov", kind: "video", mediaHandle: "private-media-handle" },
      occurrence: { id: "occurrence-rough-cut", name: "rough-cut.mov", start: "10/1", duration: "5/1" },
    },
    placement: {
      operation: "append",
      range: { start: "10/1", duration: "5/1" },
      beforeDuration: "10/1",
      afterDuration: "15/1",
      verified: true,
      operationId: "private-operation",
    },
    animation: {
      kind: "title",
      asset: {
        id: "final-cut:title:basic-title",
        name: "Basic Title",
        vendor: "Final Cut Pro",
        backend: "final-cut-accessibility",
        guarantee: "observed",
      },
      occurrenceId: "occurrence-title",
      range: { start: "0/1", duration: "3/1" },
      verified: true,
    },
    revisions: { before: "rev-1", after: "rev-2" },
    verification: { import: true, placement: true, animation: true },
    preflight: { operation: "trim-to-duration", beforeRevision: "initial", trimmedRevision: "trimmed", restoredRevision: "rev-1", undoVerified: true },
    stepResults: [
      { name: "media.resolve", status: "passed" },
      { name: "media.placement.execute", status: "passed" },
    ],
    toolResults: [
      { name: "connection.status", status: "passed" },
      { name: "editor.inspect", status: "passed" },
      { name: "editor.live.inspect", status: "passed" },
      { name: "editor.native.media.import", status: "passed" },
      { name: "editor.native.media.search", status: "passed" },
      { name: "editor.native.media.select", status: "passed" },
      { name: "editor.native.media.append.preview", status: "passed" },
      { name: "editor.native.media.append.execute", status: "passed" },
      { name: "editor.native.title.add.preview", status: "passed" },
      { name: "editor.native.title.add.execute", status: "passed" },
      { name: "editor.native.undo", status: "passed" },
    ],
  };
  const evidence = sanitizeRoughCutEvidence(run, environment);
  assert.throws(() => sanitizeRoughCutEvidence({ ...run, preflight: undefined }, environment), /preflight/i);
  assert.throws(() => sanitizeRoughCutEvidence({ ...run, preflight: { ...run.preflight, restoredRevision: "trimmed" } }, environment), /revision/i);
  assert.throws(() => sanitizeRoughCutEvidence({ ...run, project: { ...run.project, after: { ...run.project.after, id: "other" } } }, environment), /project/i);
  assert.throws(() => sanitizeRoughCutEvidence({ ...run, sequence: { ...run.sequence, after: { ...run.sequence.after, id: "other" } } }, environment), /sequence/i);

  assert.equal(evidence.evidenceType, "headed-native-rough-cut-acceptance");
  assert.deepEqual(evidence.project, {
    before: { id: "project-1", name: "Disposable Rough Cut" },
    after: { id: "project-1", name: "Disposable Rough Cut" },
  });
  assert.deepEqual(evidence.sequence, {
    before: { id: "sequence-1", name: "Main" },
    after: { id: "sequence-1", name: "Main" },
  });
  assert.equal(evidence.schemaVersion, 2);
  assert.deepEqual(evidence.revisions, { before: "rev-1", after: "rev-2" });
  assert.deepEqual(evidence.preflight, run.preflight);
  assert.equal(evidence.assemblyUndo, "unrun");
  assert.ok(!("rollback" in evidence));
  assert.equal(evidence.media.occurrence.id, "occurrence-rough-cut");
  assert.deepEqual(evidence.placement.range, { start: "10/1", duration: "5/1" });
  assert.deepEqual(evidence.verification, { import: true, placement: true, animation: true });
  assert.deepEqual(evidence.steps, [
    { name: "media.resolve", status: "passed" },
    { name: "media.placement.execute", status: "passed" },
  ]);

  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, /private-media-handle|private-operation|secret-source\.mov|native operation secret|privateDiagnostic/);
});

test("rough-cut headed evidence rejects an unverified animation", () => {
  assert.throws(
    () => sanitizeRoughCutEvidence({
      passed: true,
      recordedAt: "2026-09-11T00:00:00.000Z",
      editor: { name: "Final Cut Pro", version: "10.7.1", backend: "workflow-extension-ipc" },
      capabilities: { editor: { canonicalTimelineMode: "metadata-only" }, analyzers: {} },
      nativeCapabilities: {
        mediaLibrarySearch: true,
        mediaImport: true,
        mediaSelection: true,
        mediaAppend: true,
        mediaInsert: true,
        titleDiscovery: true,
        titlePlacement: true,
        timelineFocus: true,
        undo: true,
        requiresAccessibility: true,
        requiresFinalCutFrontmost: true,
      },
      project: { before: { id: "project-1", name: "Rough Cut" }, after: { id: "project-1", name: "Rough Cut" } },
      sequence: { before: { id: "sequence-1", name: "Main" }, after: { id: "sequence-1", name: "Main" } },
      media: {
        resolution: { status: "passed", name: "rough-cut.mov", kind: "video" },
        imported: { status: "passed", name: "rough-cut.mov", kind: "video" },
        occurrence: { id: "occurrence-1", name: "rough-cut.mov", start: "0/1", duration: "5/1" },
      },
      placement: { operation: "append", range: { start: "0/1", duration: "5/1" }, beforeDuration: "0/1", afterDuration: "5/1", verified: true },
      animation: {
        kind: "title",
        asset: { id: "final-cut:title:basic-title", name: "Basic Title", vendor: "Final Cut Pro", backend: "final-cut-accessibility", guarantee: "observed" },
        occurrenceId: "occurrence-title",
        range: { start: "0/1", duration: "3/1" },
        verified: false,
      },
      revisions: { before: "rev-1", after: "rev-2", restored: "rev-3" },
      verification: { import: true, placement: true, animation: false, undo: true },
      rollback: { status: "passed", restored: true },
      toolResults: [{ name: "connection.status", status: "passed" }],
    }, environment),
    /animation was not verified/,
  );
});

test("rough-cut import requires the exact original and one matching Browser identity", () => {
  const path = "/media/source.mov";
  const digest = "a".repeat(64);
  const imported = { sourceDigest: digest, mediaHandle: "handle", sourceIdentity: "source", sourcePath: path };
  const match = { handle: "handle", sourceIdentity: "source", source: path };
  assertRoughCutImportedSource(path, digest, imported);
  for (const sourceDigest of [undefined, "", "b".repeat(64), [digest]]) {
    assert.throws(() => assertRoughCutImportedSource(path, digest, { ...imported, sourceDigest }), /MEDIA_IMPORT_FAILED/);
  }
  assert.throws(() => assertRoughCutImportedSource("/different/source.mov", digest, imported), /MEDIA_IMPORT_FAILED/);
  assertRoughCutImportBinding(path, imported, [match]);
  assertRoughCutImportBinding(path, imported, [{ ...match, source: "file:///media/source.mov" }]);
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence" };
  const restored = { project: { id: "project" }, sequence: { id: "sequence" }, revision: { id: "restored" } };
  assert.deepEqual(approvedRoughCutImportTarget(target, restored, "restored"), { ...target, revision: "restored" });
  for (const answer of ["", "yes", "initial", "restored ", ["restored"]]) {
    assert.throws(() => approvedRoughCutImportTarget(target, restored, answer));
  }
  for (const changed of [{ libraryId: "" }, { eventId: " " }, { projectId: "other" }, { sequenceId: "other" }]) {
    assert.throws(() => approvedRoughCutImportTarget({ ...target, ...changed }, restored, "restored"));
  }
  for (const changed of [
    { sourcePath: "/other/source.mov" }, { sourcePath: "source.mov" }, { sourcePath: [path] },
    { sourceIdentity: " " }, { sourceIdentity: ["source"] }, { mediaHandle: "" },
  ]) assert.throws(() => assertRoughCutImportBinding(path, { ...imported, ...changed }, [match]));
  for (const results of [
    undefined, [], [match, match], [{ ...match, sourceIdentity: "other" }], [{ ...match, handle: "other" }],
    [{ ...match, source: undefined }], [{ ...match, source: "file:///media/source.mov?proxy" }],
    [{ ...match, source: "/other/source.mov" }], [{ ...match, sourceIdentity: undefined }],
  ]) assert.throws(() => assertRoughCutImportBinding(path, imported, results));
});

test("each rough-cut mutation needs fresh action approval and unchanged live target", async () => {
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence" };
  const live = { project: { id: "project" }, sequence: { id: "sequence" }, revision: { id: "before" } };
  let previous = "";
  for (const action of ["trim", "undo", "import", "select", "append", "insert", "title"]) {
    const digest = "b".repeat(64);
    const source = ["import", "select", "append", "insert"].includes(action);
    const request = { action, revision: "before", target, details: { operation: "bound", ...(source ? { sha256: digest } : {}) } };
    let reads = 0;
    const read = async () => { reads++; return live; };
    for (const answer of ["", "yes", "before", previous]) {
      await assert.rejects(approveRoughCutAction(request, async () => answer, read), /UNAPPROVED/);
    }
    assert.equal(reads, 0);
    const approve = async (prompt: string, challenge: string) => {
      assert.ok(prompt.includes(action) && prompt.includes("bound") && prompt.includes("sequence") && prompt.includes("before"));
      previous = challenge;
      return challenge;
    };
    for (const changed of [{ project: { id: "other" } }, { sequence: { id: "other" } }, { revision: { id: "other" } }]) {
      await assert.rejects(approveRoughCutAction(request, approve, async () => ({ ...live, ...changed })), /TARGET_CHANGED/);
    }
    if (source) {
      const order: string[] = [];
      await assert.rejects(approveRoughCutAction(request, approve, async () => {
        order.push("inspect");
        return live;
      }, async () => {
        order.push("rehash");
        return "c".repeat(64);
      }), /SOURCE_CHANGED/);
      assert.deepEqual(order, ["inspect", "rehash"]);
      await assert.rejects(approveRoughCutAction(request, approve, async () => live), /SOURCE_CHANGED/);
      await assert.rejects(approveRoughCutAction({ ...request, details: { operation: "bound" } }, approve, read), /UNAPPROVED/);
    }
    const changed = structuredClone(request);
    await assert.rejects(approveRoughCutAction(changed, approve, async () => {
      changed.target.eventId = "different";
      return live;
    }, async () => digest), /TARGET_CHANGED/);
    await approveRoughCutAction(request, approve, read, async () => digest);
    assert.equal(reads, 1);
    await assert.rejects(approveRoughCutAction(request, async () => previous, read), /UNAPPROVED/);
    assert.equal(reads, 1);
  }
});
