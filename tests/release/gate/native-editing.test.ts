import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assessReleaseProvenance,
  loadNativeEditingManifest,
  summarizeHeadedEvidence,
} from "../../../scripts/release/gate/native-editing.js";
import { runReleaseGate } from "../../../scripts/release/gate/runner.js";

test("v0.1.6 manifest names every evidence tier and workflow", () => {
  const manifest = loadNativeEditingManifest();

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.gate, "v0.1.6-native-editing");
  assert.equal(manifest.releaseVersion, "0.1.6");
  assert.deepEqual(
    manifest.evidenceTiers.map((tier) => tier.id),
    ["deterministic", "fcpxml-artifact", "metadata-only", "canonical-live", "headed-native"],
  );
  assert.deepEqual(
    manifest.workflows.map((workflow) => workflow.id),
    [
      "canonical-live",
      "picture-in-picture",
      "built-in-title-discovery",
      "masking",
      "filler-removal",
      "dialogue-normalization",
    ],
  );
  assert.equal(
    manifest.workflows.find((workflow) => workflow.id === "picture-in-picture")?.headedRunner,
    "scripts/final-cut-picture-in-picture-headed-e2e.mjs",
  );
  const dialogue = manifest.workflows.find((workflow) => workflow.id === "dialogue-normalization");
  assert.deepEqual(dialogue?.evidenceTiers, ["deterministic", "fcpxml-artifact", "canonical-live", "headed-native"]);
  assert.deepEqual(dialogue?.evidenceTypes, ["headed-native-dialogue-normalization"]);
  assert.equal(dialogue?.headedRunner, "scripts/final-cut-dialogue-normalization-headed-e2e.mjs");
});

test("headed evidence is reduced to a target, revision, verification, and restoration summary", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "picture-in-picture");
  assert.ok(workflow);

  const summary = summarizeHeadedEvidence({
    schemaVersion: 1,
    evidenceType: "headed-native-picture-in-picture",
    passed: true,
    recordedAt: "2026-09-11T00:00:00.000Z",
    environment: {
      framekitVersion: "0.1.6",
      finalCutVersion: "10.7.1",
      gitCommit: "a".repeat(40),
      nodeVersion: "v22.14.0",
      platform: "darwin",
      architecture: "arm64",
      osVersion: "Darwin",
    },
    editor: { name: "Final Cut Pro", version: "10.7.1", backend: "final-cut-live" },
    capabilities: { nativePictureInPicture: true, nativeUndo: true },
    target: { project: "Disposable PIP", sequenceId: "sequence-1", occurrenceId: "occurrence-1" },
    placement: {
      project: "Disposable PIP",
      anchorOccurrence: { handle: "private-occurrence-handle", start: "0/1", duration: "10/1" },
      pipMedia: { name: "Guest", sourceIdentity: "/private/media/guest.mov" },
      beforeRevision: "rev-1",
      afterRevision: "rev-2",
      undoRevision: "rev-3",
      operationId: "private-operation-id",
      undoOperationId: "private-undo-id",
      undoVerified: { verified: true },
      observed: { position: { x: 320, y: -180 }, scale: 0.35 },
    },
  }, workflow);

  assert.equal(summary.workflowId, "picture-in-picture");
  assert.equal(summary.evidenceType, "headed-native-picture-in-picture");
  assert.equal(summary.status, "verified");
  assert.deepEqual(summary.target, { project: "Disposable PIP", sequenceId: "sequence-1", occurrenceId: "occurrence-1" });
  assert.deepEqual(summary.revision, { before: "rev-1", after: "rev-2", restored: "rev-3" });
  assert.deepEqual(summary.verification, { execute: true, undo: true });
  assert.equal(summary.environment.gitCommit, "a".repeat(40));
  assert.doesNotMatch(JSON.stringify(summary), /private-occurrence|sourceIdentity|operationId|diagnostic/i);
});

test("headed evidence omits path-like target identities", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "picture-in-picture");
  assert.ok(workflow);

  const summary = summarizeHeadedEvidence({
    evidenceType: "headed-native-picture-in-picture",
    passed: true,
    environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "a".repeat(40) },
    project: "Disposable PIP",
    target: {
      sequenceId: "sequence-1",
      occurrenceId: "occurrence-1",
      occurrenceName: "Guest",
      sourceIdentity: "C:\\Users\\example\\clip",
    },
    placement: {
      beforeRevision: "rev-1",
      afterRevision: "rev-2",
      undoRevision: "rev-3",
      observed: { position: { x: 320, y: -180 }, scale: 0.35 },
      undoVerified: { verified: true },
    },
  }, workflow);

  assert.deepEqual(summary.target, { project: "Disposable PIP", sequenceId: "sequence-1", occurrenceId: "occurrence-1", occurrenceName: "Guest" });
});

test("headed evidence rejects path-like project identities", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "picture-in-picture");
  assert.ok(workflow);

  for (const project of ["file:///private/project", "../private/project"]) {
    assert.throws(
      () => summarizeHeadedEvidence({
        evidenceType: "headed-native-picture-in-picture",
        passed: true,
        environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "a".repeat(40) },
        project,
        target: { sequenceId: "sequence-1", occurrenceId: "occurrence-1" },
        placement: {
          beforeRevision: "rev-1",
          afterRevision: "rev-2",
          undoRevision: "rev-3",
          observed: { position: { x: 320, y: -180 }, scale: 0.35 },
          undoVerified: { verified: true },
        },
      }, workflow),
      /headed project identity is missing/,
    );
  }

  const fallback = summarizeHeadedEvidence({
    evidenceType: "headed-native-picture-in-picture",
    passed: true,
    environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "a".repeat(40) },
    project: "file:///private/project",
    target: { project: "../private/project", sequenceId: "sequence-1", occurrenceId: "occurrence-1" },
    placement: {
      project: "Disposable PIP",
      beforeRevision: "rev-1",
      afterRevision: "rev-2",
      undoRevision: "rev-3",
      observed: { position: { x: 320, y: -180 }, scale: 0.35 },
      undoVerified: { verified: true },
    },
  }, workflow);

  assert.equal(fallback.target.project, "Disposable PIP");
});

test("headed evidence requires a verified rollback for mutating workflows", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "masking");
  assert.ok(workflow);

  assert.throws(
    () => summarizeHeadedEvidence({
      evidenceType: "headed-native-mask-placement",
      passed: true,
      environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "b".repeat(40) },
      project: "Disposable Mask",
      target: { sequenceId: "sequence-1", occurrenceId: "clip-1" },
      revisions: { before: "rev-1", after: "rev-2", restored: "rev-3" },
      verification: { execute: { verified: true } },
    }, workflow),
    /rollback|undo/i,
  );
});

test("headed occurrence workflows require a stable occurrence identity", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "picture-in-picture");
  assert.ok(workflow);

  assert.throws(
    () => summarizeHeadedEvidence({
      evidenceType: "headed-native-picture-in-picture",
      passed: true,
      environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "c".repeat(40) },
      target: { project: "Disposable PIP", sequenceId: "sequence-1" },
      placement: {
        beforeRevision: "rev-1",
        afterRevision: "rev-2",
        undoRevision: "rev-3",
        observed: { position: { x: 320, y: -180 }, scale: 0.35 },
        undoVerified: { verified: true },
      },
    }, workflow),
    /occurrence identity/i,
  );
});

test("every headed workflow requires a stable occurrence identity", () => {
  const manifest = loadNativeEditingManifest();
  for (const workflowId of ["built-in-title-discovery", "filler-removal"] as const) {
    const workflow = manifest.workflows.find((candidate) => candidate.id === workflowId);
    assert.ok(workflow);
    assert.throws(
      () => summarizeHeadedEvidence({
        evidenceType: workflow.evidenceTypes[0],
        passed: true,
        environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "d".repeat(40) },
        target: { project: "Disposable Target", sequenceId: "sequence-1" },
        revisions: { before: "rev-1", after: "rev-2", restored: "rev-3" },
        verification: { execute: true, undo: true },
      }, workflow),
      /occurrence identity/i,
    );
  }
});

test("release provenance verifies aligned versions, tag, workflow, npm, and checksums", () => {
  const verify = (version: string) => assessReleaseProvenance({
    packageManifest: { name: "@morshoto/framekit", version, private: false },
    pluginManifest: { name: "framekit", version },
    serverVersion: version,
    releaseTag: `v${version}`,
    githubRelease: { tagName: `v${version}`, draft: false },
    workflow: { status: "completed", conclusion: "success", headSha: "c".repeat(40), tagSha: "c".repeat(40) },
    npmVersion: version,
    nativeAssets: [
      { name: `FramekitFinalCutWorkflow-${version}.zip`, sha256: "d".repeat(64) },
      {
        name: `FramekitFinalCutWorkflow-${version}.zip.sha256`,
        sha256: "e".repeat(64),
        content: `${"d".repeat(64)}  FramekitFinalCutWorkflow-${version}.zip\n`,
      },
    ],
  });

  const report = verify("0.1.6");
  assert.equal(report.releaseReady, true);
  assert.equal(verify("0.3.4").releaseReady, false);
  assert.equal(verify("0.3.3").releaseReady, false);
  assert.ok(report.checks.every((check) => check.status === "verified"));
});

test("release provenance rejects workflow evidence without a tag commit", () => {
  const report = assessReleaseProvenance({
    packageManifest: { version: "0.1.6" },
    pluginManifest: { version: "0.1.6" },
    serverVersion: "0.1.6",
    workflow: { status: "completed", conclusion: "success", headSha: "c".repeat(40) },
  });

  assert.equal(report.checks.find((check) => check.name === "release-workflow")?.status, "failed");
});

test("release provenance accepts a workflow that checked out the exact tag commit", () => {

  const report = assessReleaseProvenance({
    packageManifest: { version: "0.1.6" },
    pluginManifest: { version: "0.1.6" },
    serverVersion: "0.1.6",
    workflow: {
      status: "completed",
      conclusion: "success",
      headSha: "a".repeat(40),
      tagSha: "c".repeat(40),
      checkedOutTagSha: "c".repeat(40),
    },
  });

  assert.equal(report.checks.find((check) => check.name === "release-workflow")?.status, "verified");
});

test("in-progress release provenance requires successful deployment evidence for the tag SHA", () => {
  const sha = "c".repeat(40);
  const workflow = {
    status: "in_progress",
    headSha: "a".repeat(40),
    tagSha: sha,
    checkedOutTagSha: sha,
    deployment: { status: "completed", conclusion: "success" },
  };
  const check = (input: typeof workflow) => assessReleaseProvenance({
    packageManifest: { version: "0.1.6" },
    pluginManifest: { version: "0.1.6" },
    workflow: input,
  }).checks.find(({ name }) => name === "release-workflow");

  assert.equal(check(workflow)?.status, "verified");
  assert.match(check(workflow)?.detail ?? "", /deployment job/);
  assert.equal(check({ ...workflow, deployment: { status: "completed", conclusion: "failure" } })?.status, "failed");
  assert.equal(check({ ...workflow, checkedOutTagSha: "d".repeat(40) })?.status, "failed");
});

test("release provenance rejects clean evidence from a different tag commit", () => {

  const report = assessReleaseProvenance({
    packageManifest: { version: "0.1.6" },
    pluginManifest: { version: "0.1.6" },
    serverVersion: "0.1.6",
    workflow: {
      status: "completed",
      conclusion: "success",
      headSha: "c".repeat(40),
      tagSha: "c".repeat(40),
      checkedOutTagSha: "d".repeat(40),
    },
  });

  assert.equal(report.checks.find((check) => check.name === "release-workflow")?.status, "failed");
});

test("release provenance rejects a checksum file for a different archive", () => {
  const report = assessReleaseProvenance({
    packageManifest: { version: "0.1.6" },
    pluginManifest: { version: "0.1.6" },
    serverVersion: "0.1.6",
    nativeAssets: [
      { name: "FramekitFinalCutWorkflow-0.1.6.zip", sha256: "d".repeat(64) },
      {
        name: "FramekitFinalCutWorkflow-0.1.6.zip.sha256",
        sha256: "e".repeat(64),
        content: `${"f".repeat(64)}  FramekitFinalCutWorkflow-0.1.6.zip\n`,
      },
    ],
  });

  assert.equal(report.checks.find((check) => check.name === "native-assets")?.status, "failed");
  assert.match(report.checks.find((check) => check.name === "native-assets")?.detail ?? "", /checksum/i);
});

test("missing external release state is unrun and cannot be release success", () => {
  const report = assessReleaseProvenance({
    packageManifest: { name: "@morshoto/framekit", version: "0.1.5", private: false },
    pluginManifest: { name: "framekit", version: "0.1.5" },
    serverVersion: "0.1.5",
  });

  assert.equal(report.releaseReady, false);
  assert.ok(report.checks.some((check) => check.name === "github-release" && check.status === "unrun"));
  assert.ok(report.checks.some((check) => check.name === "native-assets" && check.status === "unrun"));
  assert.doesNotMatch(report.summary, /release ready/i);
});

test("release gate keeps repository-owned provenance values authoritative", async () => {
  const report = await runReleaseGate({
    provenance: {
      packageManifest: { version: "9.9.9" },
      pluginManifest: { version: "9.9.9" },
      serverVersion: "9.9.9",
    } as never,
  });
  const packageManifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version?: string;
  };
  if (typeof packageManifest.version !== "string") throw new Error("repository package version is missing");
  assert.notEqual(packageManifest.version, "9.9.9");
  const expectedVersion = new RegExp(escapeRegExp(packageManifest.version));

  assert.match(report.provenance.checks.find((check) => check.name === "package-plugin-versions")?.detail ?? "", expectedVersion);
  assert.match(report.provenance.checks.find((check) => check.name === "mcp-server-version")?.detail ?? "", expectedVersion);
});

test("release gate reports each v0.1.6 evidence tier independently", async () => {
  const report = await runReleaseGate({ generatedAt: "2026-09-11T00:00:00.000Z" });

  assert.equal(report.gate, "v0.1.6-native-editing");
  assert.equal(report.manifestVersion, "2026-09-11");
  assert.equal(report.deterministic.passed, true);
  assert.equal(report.evidenceTiers.deterministic.status, "verified");
  assert.equal(report.evidenceTiers["fcpxml-artifact"].status, "verified");
  assert.equal(report.evidenceTiers["metadata-only"].status, "verified");
  assert.equal(report.evidenceTiers["canonical-live"].status, "unsupported");
  assert.equal(report.evidenceTiers["headed-native"].status, "unrun");
  assert.deepEqual(
    report.workflowMatrix.map((workflow) => workflow.workflowId),
    [
      "canonical-live",
      "picture-in-picture",
      "built-in-title-discovery",
      "masking",
      "filler-removal",
      "dialogue-normalization",
    ],
  );
  assert.ok(report.evidenceTiers["metadata-only"].preflight.unavailableReason);
  assert.doesNotMatch(JSON.stringify(report), /operationId|sourceIdentity|\/private\/media/i);
});

test("partial headed evidence cannot promote the headed tier", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-headed-evidence-"));
  try {
    await writeFile(join(directory, "pip.json"), JSON.stringify({
      evidenceType: "headed-native-picture-in-picture",
      passed: true,
      environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "a".repeat(40) },
      placement: {
        project: "Disposable PIP",
        target: { sequenceId: "sequence-1", occurrenceId: "occurrence-1" },
        beforeRevision: "rev-1",
        afterRevision: "rev-2",
        undoRevision: "rev-3",
        observed: { position: { x: 320, y: -180 }, scale: 0.35 },
        undoVerified: { verified: true },
      },
    }), "utf8");

    const report = await runReleaseGate({ headedEvidenceDirectory: directory, headedCandidateCommit: "a".repeat(40) });

    assert.equal(report.evidenceTiers["headed-native"].status, "failed");
    assert.equal(report.evidenceTiers["headed-native"].passed, false);
    assert.equal(report.evidenceTiers["headed-native"].workflows.find((workflow) => workflow.workflowId === "picture-in-picture")?.status, "verified");
    assert.equal(report.evidenceTiers["headed-native"].workflows.find((workflow) => workflow.workflowId === "masking")?.status, "unrun");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("complete headed evidence promotes every claimed native workflow", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-complete-headed-evidence-"));
  const environment = {
    framekitVersion: "0.1.6",
    finalCutVersion: "10.7.1",
    gitCommit: "d".repeat(40),
  };
  const records = [
    {
      file: "canonical.json",
      evidenceType: "headed-native-canonical-mutation",
      target: { project: "Disposable Canonical", projectId: "project-1", sequenceId: "sequence-1", occurrenceId: "occurrence-1" },
    },
    {
      file: "pip.json",
      evidenceType: "headed-native-picture-in-picture",
      target: { project: "Disposable PIP", sequenceId: "sequence-2", occurrenceId: "occurrence-2" },
    },
    {
      file: "title.json",
      evidenceType: "headed-native-title-discovery-and-placement",
      target: { project: "Disposable Title", sequenceId: "sequence-3", occurrenceId: "occurrence-3" },
    },
    {
      file: "mask.json",
      evidenceType: "headed-native-mask-placement",
      target: { project: "Disposable Mask", sequenceId: "sequence-4", occurrenceId: "occurrence-4" },
    },
    {
      file: "filler.json",
      evidenceType: "headed-native-filler-removal",
      target: { project: "Disposable Filler", projectId: "project-5", sequenceId: "sequence-5", occurrenceId: "occurrence-5" },
    },
    {
      file: "dialogue.json",
      evidenceType: "headed-native-dialogue-normalization",
      target: { project: "Disposable Dialogue", projectId: "project-6", sequenceId: "sequence-6", occurrenceId: "occurrence-6" },
    },
  ];

  try {
    for (const record of records) {
      const evidence = record.evidenceType === "headed-native-canonical-mutation" ? canonicalRenameEvidence() : {
        schemaVersion: 1,
        evidenceType: record.evidenceType,
        passed: true,
        environment,
        target: record.target,
        revisions: { before: "rev-1", after: "rev-2", restored: "rev-3" },
        verification: { execute: true, undo: true },
      };
      await writeFile(join(directory, record.file), JSON.stringify(evidence), "utf8");
    }

    const report = await runReleaseGate({ headedEvidenceDirectory: directory, headedCandidateCommit: environment.gitCommit });

    assert.equal(report.evidenceTiers["headed-native"].status, "verified");
    assert.equal(report.evidenceTiers["headed-native"].passed, true);
    assert.deepEqual(
      report.evidenceTiers["headed-native"].workflows.map((workflow) => workflow.status),
      ["verified", "verified", "verified", "verified", "verified", "verified"],
    );
    assert.equal(report.evidenceTiers["headed-native"].preflight.candidateCommit, environment.gitCommit);
    const unpinned = await runReleaseGate({ headedEvidenceDirectory: directory });
    assert.equal(unpinned.evidenceTiers["headed-native"].status, "failed");
    const wrongCandidate = await runReleaseGate({ headedEvidenceDirectory: directory, headedCandidateCommit: "e".repeat(40) });
    assert.equal(wrongCandidate.evidenceTiers["headed-native"].status, "failed");
    const different = JSON.parse(await readFile(join(directory, "pip.json"), "utf8"));
    different.environment.gitCommit = "e".repeat(40);
    await writeFile(join(directory, "pip.json"), JSON.stringify(different), "utf8");
    const mixed = await runReleaseGate({ headedEvidenceDirectory: directory, headedCandidateCommit: environment.gitCommit });
    assert.equal(mixed.evidenceTiers["headed-native"].status, "failed");
    assert.equal(mixed.evidenceTiers["headed-native"].workflows.find((workflow) => workflow.workflowId === "picture-in-picture")?.status, "failed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function canonicalRenameEvidence() {
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-canonical-mutation",
    passed: true,
    environment: { framekitVersion: "0.1.6", finalCutVersion: "10.7.1", gitCommit: "d".repeat(40) },
    project: { id: "project-1", name: "Disposable Canonical", sequenceId: "sequence-1" },
    target: { occurrenceId: "occurrence-1", mediaId: "media-1" },
    capabilities: { editor: { canonicalTimelineMode: "canonical-write", projectRead: true, timelineSnapshotRead: true, timelineWrite: true, readAfterWrite: true, rollback: true, semanticOperations: { "rename-clip": true } } },
    sourceMediaIntegrity: { sourceCount: 1, digests: ["c".repeat(64)] },
    toolResults: [
      ["editor.inspect", "passed"], ["project.list", "passed"], ["project.inspect", "passed"], ["project.select", "passed"],
      ["project.inspect", "passed"], ["editor.inspect", "passed"],
      ["editor.timeline.edit", "rejected-stale-context"], ["project.inspect", "unchanged"],
      ["editor.timeline.edit", "rejected-target-mismatch"], ["project.inspect", "unchanged"],
      ["editor.timeline.edit.preview", "passed"], ["project.inspect", "unchanged"],
      ["editor.timeline.edit.execute", "VERIFIED"], ["edit.undo", "passed"],
    ].map(([name, status]) => ({ name, status })),
    mutation: {
      operation: "rename-clip", status: "VERIFIED", timelineChanged: true,
      beforeRevision: { id: "rev-1", sequence: 1 }, afterRevision: { id: "rev-2", sequence: 2 },
      diff: { addedCount: 0, removedCount: 0, modifiedCount: 1, modifiedItemIds: ["occurrence-1"], durationDelta: 0, affectedRangeCount: 1 },
    },
    restoration: { operation: "edit.undo", status: "VERIFIED", restored: true, beforeDigest: "a".repeat(64), restoredDigest: "a".repeat(64), restoredRevision: { id: "rev-3", sequence: 3 } },
  };
}

test("canonical release evidence requires the rename-specific safety record", () => {
  const workflow = loadNativeEditingManifest().workflows.find((candidate) => candidate.id === "canonical-live");
  assert.ok(workflow);
  const valid = canonicalRenameEvidence();
  assert.equal(summarizeHeadedEvidence(valid, workflow).status, "verified");
  const generic = { evidenceType: valid.evidenceType, passed: true, environment: valid.environment, target: { project: "Disposable", projectId: "p", sequenceId: "s", occurrenceId: "o" }, revisions: { before: "1", after: "2", restored: "3" }, verification: { execute: true, undo: true } };
  assert.throws(() => summarizeHeadedEvidence(generic, workflow), /canonical/i);
  for (const change of [
    (x: typeof valid) => { x.capabilities.editor.semanticOperations["rename-clip"] = false; },
    (x: typeof valid) => { x.capabilities.editor.rollback = false; },
    (x: typeof valid) => { x.mutation.diff.affectedRangeCount = 0; },
    (x: typeof valid) => { x.restoration.restoredRevision.id = x.mutation.beforeRevision.id; },
    (x: typeof valid) => { x.mutation.beforeRevision.sequence = -1; },
    (x: typeof valid) => { x.sourceMediaIntegrity.digests = []; },
    (x: typeof valid) => { x.restoration.restoredDigest = "b".repeat(64); },
    (x: typeof valid) => { x.restoration.restoredRevision.sequence = 2; },
    (x: typeof valid) => { x.mutation.diff.modifiedItemIds = ["other"]; },
    (x: typeof valid) => { x.toolResults.splice(5, 1); },
  ]) {
    const broken = structuredClone(valid);
    change(broken);
    assert.throws(() => summarizeHeadedEvidence(broken, workflow), /canonical/i);
  }
});

test("release job evidence survives failed-job reruns and selects the newest execution", async () => {
  const { latestReleaseJob } = await import(new URL('../../../scripts/release/workflow-evidence.ts', import.meta.url).href);
  const jobs = [
    { id: 101, run_attempt: 1, name: 'Sign', status: 'completed', conclusion: 'success' },
    { id: 106, run_attempt: 1, name: 'Deploy', status: 'completed', conclusion: 'failure' },
    { id: 107, run_attempt: 2, name: 'Deploy', status: 'completed', conclusion: 'success' },
    { id: 114, run_attempt: 3, name: 'Verify', status: 'in_progress', conclusion: null },
  ];
  assert.equal(latestReleaseJob(jobs, 'Sign')?.conclusion, 'success');
  assert.equal(latestReleaseJob(jobs, 'Deploy')?.conclusion, 'success');
  assert.equal(latestReleaseJob(jobs, 'Verify')?.status, 'in_progress');
  assert.equal(latestReleaseJob(jobs, 'Unknown'), undefined);
  assert.equal(latestReleaseJob([
    { ...jobs[2], id: 118, run_attempt: 4, status: 'completed', conclusion: 'failure' },
    ...jobs,
  ], 'Deploy')?.conclusion, 'failure');
});

test("artifact provenance requires a skipped signing job and an empty public inventory for each approved artifact version", () => {
  const verify = (version: string, signing: string, assets: Array<{ name: string }>) => assessReleaseProvenance({
    packageManifest: { name: "@morshoto/framekit", version },
    pluginManifest: { name: "framekit", version },
    serverVersion: version,
    releaseTag: "v" + version,
    githubRelease: { tagName: "v" + version, draft: false },
    workflow: { status: "completed", conclusion: "success", headSha: "c".repeat(40), tagSha: "c".repeat(40) },
    npmVersion: version,
    nativePackagingResult: signing,
    nativeAssets: assets,
  }).releaseReady;
  assert.equal(verify("0.3.2", "skipped", []), true);
  assert.equal(verify("0.3.2", "success", []), false);
  assert.equal(verify("0.3.2", "skipped", [{ name: "old.zip" }]), false);
  assert.equal(verify("0.3.3", "skipped", []), true);
  assert.equal(verify("0.3.3", "success", []), false);
  assert.equal(verify("0.3.3", "unavailable", []), false);
  assert.equal(verify("0.3.3", "skipped", [{ name: "old.zip.sha256" }]), false);
  assert.equal(verify("0.3.4", "skipped", []), true);
  assert.equal(verify("0.3.5", "skipped", []), true);
  assert.equal(verify("0.3.5", "success", []), false);
  assert.equal(verify("1.0.0", "skipped", [{ name: "native.zip" }]), false);
  assert.equal(verify("0.3.5-rc.1", "skipped", []), false);
});
