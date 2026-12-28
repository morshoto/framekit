import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verificationScope } from "../../../.github/release/scope.mjs";

const manifestPath = fileURLToPath(new URL("../../../tests/fixtures/release/gate/manifest.json", import.meta.url));
const expectedTierIds = ["deterministic", "fcpxml-artifact", "metadata-only", "canonical-live", "headed-native"] as const;
const expectedWorkflowIds = [
  "canonical-live",
  "picture-in-picture",
  "built-in-title-discovery",
  "masking",
  "filler-removal",
  "dialogue-normalization",
] as const;

export type NativeEditingEvidenceTier = (typeof expectedTierIds)[number];
export type EvidenceStatus = "verified" | "failed" | "unsupported" | "unrun";
export type EvidenceMode = "headless" | "headed";

export interface NativeEditingManifest {
  schemaVersion: 1;
  manifestVersion: string;
  gate: "v0.1.6-native-editing";
  releaseVersion: "0.1.6";
  runtimeContract: "v0.1.6";
  evidenceTiers: Array<{
    id: NativeEditingEvidenceTier;
    mode: EvidenceMode;
    guarantee: string;
    required: boolean;
  }>;
  workflows: Array<{
    id: (typeof expectedWorkflowIds)[number];
    operation: string;
    capability: string;
    evidenceTiers: NativeEditingEvidenceTier[];
    headedRunner?: string;
    evidenceTypes: string[];
  }>;
}

export interface HeadedEvidenceSummary {
  schemaVersion: 1;
  workflowId: string;
  evidenceType: string;
  status: "verified";
  recordedAt?: string;
  environment: {
    framekitVersion: string;
    finalCutVersion: string;
    gitCommit: string;
  };
  editor?: { name: string; version: string; backend: string };
  target: {
    project?: string;
    projectId?: string;
    sequenceId?: string;
    occurrenceId?: string;
    occurrenceName?: string;
  };
  revision: { before: string; after: string; restored: string };
  verification: { execute: true; undo: true };
}

export interface ReleaseProvenanceInput {
  packageManifest: { name?: string; version?: string; private?: boolean };
  pluginManifest: { name?: string; version?: string };
  serverVersion?: string;
  releaseTag?: string;
  githubRelease?: { tagName?: string; draft?: boolean };
  workflow?: {
    status?: string;
    conclusion?: string;
    headSha?: string;
    tagSha?: string;
    checkedOutTagSha?: string;
    deployment?: { status: string; conclusion: string };
  };
  npmVersion?: string;
  nativePackagingResult?: string;
  nativeAssets?: Array<{ name: string; sha256?: string; content?: string }>;
}

export interface ReleaseProvenanceReport {
  releaseReady: boolean;
  checks: Array<{
    name: string;
    status: EvidenceStatus;
    detail: string;
  }>;
  summary: string;
}

export function loadNativeEditingManifest(): NativeEditingManifest {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as NativeEditingManifest;
  assert.equal(manifest.schemaVersion, 1, "unsupported native editing manifest schema");
  assert.equal(manifest.gate, "v0.1.6-native-editing");
  assert.equal(manifest.releaseVersion, "0.1.6");
  assert.equal(manifest.runtimeContract, "v0.1.6");
  assert.deepEqual(manifest.evidenceTiers.map((tier) => tier.id), expectedTierIds);
  const tierIds = new Set(manifest.evidenceTiers.map((tier) => tier.id));
  assert.equal(manifest.evidenceTiers.filter((tier) => tier.required).length, 1);
  for (const tier of manifest.evidenceTiers) {
    assert.equal(tier.mode === "headless" || tier.mode === "headed", true);
    assert.equal(typeof tier.guarantee, "string");
  }
  assert.deepEqual(manifest.workflows.map((workflow) => workflow.id), expectedWorkflowIds);
  const workflowIds = new Set<string>();
  for (const workflow of manifest.workflows) {
    assert.equal(workflowIds.has(workflow.id), false, `duplicate native workflow ${workflow.id}`);
    workflowIds.add(workflow.id);
    assert.ok(workflow.operation);
    assert.ok(workflow.capability);
    assert.ok(workflow.evidenceTiers.length > 0);
    for (const tier of workflow.evidenceTiers) assert.equal(tierIds.has(tier), true);
    if (workflow.evidenceTypes.length > 0) assert.match(workflow.headedRunner ?? "", /^scripts\/final-cut-.*-e2e\.mjs$/);
  }
  return manifest;
}

export function summarizeHeadedEvidence(
  value: unknown,
  workflow: NativeEditingManifest["workflows"][number],
): HeadedEvidenceSummary {
  assert(value && typeof value === "object" && !Array.isArray(value), "headed evidence must be an object");
  const raw = value as Record<string, any>;
  assert.equal(raw.passed, true, `${workflow.id}: headed evidence did not pass`);
  const evidenceType = requireString(raw.evidenceType, "headed evidence type");
  assert.equal(workflow.evidenceTypes.includes(evidenceType), true, `${workflow.id}: unexpected headed evidence type`);

  if (evidenceType === "headed-native-canonical-mutation") assertCanonicalRenameEvidence(raw);

  const environment = raw.environment as Record<string, unknown> | undefined;
  const sanitizedEnvironment = {
    framekitVersion: requireString(environment?.framekitVersion, "headed framekit version"),
    finalCutVersion: requireString(environment?.finalCutVersion, "headed Final Cut version"),
    gitCommit: requireSha(environment?.gitCommit, "headed git commit"),
  };
  const editor = raw.editor && typeof raw.editor === "object"
    ? {
        name: requireString(raw.editor.name, "headed editor name"),
        version: requireString(raw.editor.version, "headed editor version"),
        backend: requireString(raw.editor.backend, "headed editor backend"),
      }
    : undefined;
  const target = extractTarget(raw);
  assertHeadedTarget(target, workflow.id);
  const revision = extractRevisions(raw);
  const verification = extractVerification(raw);

  return {
    schemaVersion: 1,
    workflowId: workflow.id,
    evidenceType,
    status: "verified",
    ...(typeof raw.recordedAt === "string" ? { recordedAt: raw.recordedAt } : {}),
    environment: sanitizedEnvironment,
    ...(editor ? { editor } : {}),
    target,
    revision,
    verification,
  };
}

export function assessReleaseProvenance(input: ReleaseProvenanceInput): ReleaseProvenanceReport {
  const checks: ReleaseProvenanceReport["checks"] = [];
  const packageVersion = input.packageManifest.version;
  const pluginVersion = input.pluginManifest.version;

  if (packageVersion && pluginVersion && packageVersion === pluginVersion) {
    checks.push(verified("package-plugin-versions", `package and plugin are ${packageVersion}`));
  } else {
    checks.push(failed("package-plugin-versions", "package and plugin versions do not align"));
  }

  if (input.serverVersion && packageVersion && input.serverVersion === packageVersion) {
    checks.push(verified("mcp-server-version", `MCP server reports ${input.serverVersion}`));
  } else if (input.serverVersion) {
    checks.push(failed("mcp-server-version", "MCP server version does not match package version"));
  } else {
    checks.push(unrun("mcp-server-version", "runtime MCP server version was not probed"));
  }

  if (input.releaseTag) {
    if (packageVersion && input.releaseTag === `v${packageVersion}`) {
      checks.push(verified("release-tag", `${input.releaseTag} matches package version`));
    } else {
      checks.push(failed("release-tag", "release tag does not match package version"));
    }
  } else {
    checks.push(unrun("release-tag", "no release tag was supplied"));
  }

  if (input.githubRelease) {
    const matches = input.githubRelease.tagName === input.releaseTag
      && input.githubRelease.draft === false;
    checks.push(matches
      ? verified("github-release", "published GitHub release matches the release tag")
      : failed("github-release", "GitHub release is missing, draft, or tagged differently"));
  } else {
    checks.push(unrun("github-release", "GitHub release state was not supplied"));
  }

  if (input.workflow) {
    const { deployment } = input.workflow;
    const execution = deployment ?? input.workflow;
    const successful = execution.status === "completed" && execution.conclusion === "success";
    const checkedOutCommit = input.workflow.checkedOutTagSha ?? (deployment ? undefined : input.workflow.headSha);
    const tagMatches = Boolean(input.workflow.tagSha && /^[a-f0-9]{40}$/.test(input.workflow.tagSha)
      && !/^0+$/.test(input.workflow.tagSha) && input.workflow.tagSha === checkedOutCommit);
    const subject = deployment ? "release deployment job" : "release workflow";
    checks.push(successful && tagMatches
      ? verified("release-workflow", `${subject} completed successfully`)
      : failed("release-workflow", `${subject} is incomplete, failed, or points at a different commit`));
  } else {
    checks.push(unrun("release-workflow", "release workflow state was not supplied"));
  }

  if (input.npmVersion) {
    checks.push(input.npmVersion === packageVersion
      ? verified("npm-publication", `npm publishes ${input.npmVersion}`)
      : failed("npm-publication", "npm publication does not match package version"));
  } else {
    checks.push(unrun("npm-publication", "npm registry publication was not probed"));
  }

  const scope = input.releaseTag && verificationScope(input.releaseTag);
  if (input.releaseTag && !scope) {
    checks.push(failed("release-scope", "release version has no approved distribution policy"));
  } else if (scope === "artifact-only") {
    checks.push(input.nativePackagingResult === "skipped" && input.nativeAssets?.length === 0
      ? verified("native-exclusion", "native packaging skipped and release inventory empty")
      : failed("native-exclusion", "expected skipped native packaging and zero release assets"));
  } else {
    checks.push(assessNativeAssets(input.nativeAssets, packageVersion));
  }
  const releaseReady = checks.every((check) => check.status === "verified");
  const blockers = checks.filter((check) => check.status !== "verified").map((check) => check.name);
  return {
    releaseReady,
    checks,
    summary: releaseReady
      ? "release provenance is complete"
      : `release completion is blocked by ${blockers.join(", ")}`,
  };
}

function assessNativeAssets(
  assets: ReleaseProvenanceInput["nativeAssets"],
  packageVersion: string | undefined,
): ReleaseProvenanceReport["checks"][number] {
  if (!assets) return unrun("native-assets", "native release assets were not supplied");
  const archiveName = `FramekitFinalCutWorkflow-${packageVersion}.zip`;
  const checksumName = `${archiveName}.sha256`;
  const archive = assets.find((asset) => asset.name === archiveName);
  const checksum = assets.find((asset) => asset.name === checksumName);
  const valid = Boolean(archive && checksum)
    && Boolean(archive?.sha256 && /^[a-f0-9]{64}$/i.test(archive.sha256))
    && Boolean(checksum?.sha256 && /^[a-f0-9]{64}$/i.test(checksum.sha256))
    && Boolean(archive?.sha256 && checksum?.content && checksumLineMatches(checksum.content, archiveName, archive.sha256));
  return valid
    ? verified("native-assets", `native archive and checksum exist for ${packageVersion}`)
    : failed("native-assets", "native archive or checksum is missing, malformed, or mismatched");
}

function checksumLineMatches(content: string, archiveName: string, archiveSha256: string): boolean {
  const escapedName = archiveName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${archiveSha256}\\s+\\*?${escapedName}$`, "i").test(content.trim());
}

function assertCanonicalRenameEvidence(raw: Record<string, any>): void {
  const fail = (condition: unknown, detail: string) => assert.ok(condition, `canonical evidence: ${detail}`);
  const project = raw.project;
  const target = raw.target;
  const editor = raw.capabilities?.editor;
  fail(raw.schemaVersion === 1 && safeTargetString(project?.id) && safeProjectString(project?.name)
    && safeTargetString(project?.sequenceId) && safeTargetString(target?.occurrenceId)
    && safeTargetString(target?.mediaId), "target identity is missing");
  fail(editor?.canonicalTimelineMode === "canonical-write" && editor?.semanticOperations?.["rename-clip"] === true
    && ["projectRead", "timelineSnapshotRead", "timelineWrite", "readAfterWrite", "rollback"].every(key => editor[key] === true),
    "rename capability is missing");
  const source = raw.sourceMediaIntegrity;
  fail(Number.isSafeInteger(source?.sourceCount) && source.sourceCount > 0 && Array.isArray(source.digests)
    && source.digests.length === source.sourceCount && source.digests.every((digest: unknown) => typeof digest === "string" && /^[a-f0-9]{64}$/i.test(digest)),
    "source integrity is incomplete");
  const required = [
    ["editor.inspect", "passed"], ["project.list", "passed"], ["project.inspect", "passed"], ["project.select", "passed"],
    ["project.inspect", "passed"], ["editor.inspect", "passed"],
    ["editor.timeline.edit", "rejected-stale-context"], ["project.inspect", "unchanged"],
    ["editor.timeline.edit", "rejected-target-mismatch"], ["project.inspect", "unchanged"],
    ["editor.timeline.edit.preview", "passed"], ["project.inspect", "unchanged"],
    ["editor.timeline.edit.execute", "VERIFIED"], ["edit.undo", "passed"],
  ];
  fail(Array.isArray(raw.toolResults) && raw.toolResults.length === required.length
    && required.every(([name, status], index) => raw.toolResults[index]?.name === name && raw.toolResults[index]?.status === status),
    "required workflow results are incomplete");
  const mutation = raw.mutation;
  const restoration = raw.restoration;
  const before = mutation?.beforeRevision;
  const after = mutation?.afterRevision;
  const restored = restoration?.restoredRevision;
  fail(mutation?.operation === "rename-clip" && mutation.status === "VERIFIED" && mutation.timelineChanged === true
    && restoration?.operation === "edit.undo" && restoration.status === "VERIFIED" && restoration.restored === true,
    "rename or Undo is not verified");
  fail([before, after, restored].every((revision) => safeTargetString(revision?.id) && Number.isSafeInteger(revision?.sequence) && revision.sequence >= 0)
    && before.sequence < after.sequence && after.sequence < restored.sequence
    && before.id !== after.id && after.id !== restored.id && before.id !== restored.id, "revisions do not advance");
  fail(typeof restoration.beforeDigest === "string" && /^[a-f0-9]{64}$/i.test(restoration.beforeDigest)
    && restoration.beforeDigest === restoration.restoredDigest, "restoration digest does not match");
  const diff = mutation.diff;
  fail(diff?.addedCount === 0 && diff.removedCount === 0 && diff.modifiedCount === 1
    && Array.isArray(diff.modifiedItemIds) && diff.modifiedItemIds.length === 1
    && diff.modifiedItemIds[0] === target.occurrenceId && diff.durationDelta === 0 && [1, 2].includes(diff.affectedRangeCount), "rename diff is not confined to the target");
}

function extractTarget(raw: Record<string, any>): HeadedEvidenceSummary["target"] {
  const project = raw.project;
  const target = raw.target ?? raw.placement?.target;
  const projectValue = [
    typeof project === "string" ? project : project?.name,
    raw.placement?.project,
    target?.project,
  ].find((candidate) => safeProjectString(candidate));
  const projectId = typeof project === "object" ? project?.id : target?.projectId;
  const sequenceId = typeof project === "object" ? project?.sequenceId : target?.sequenceId;
  const occurrenceId = target?.occurrenceId ?? raw.placement?.occurrenceId;
  const occurrenceName = target?.occurrenceName ?? target?.name;
  const safeProject = safeProjectString(projectValue);
  const safeProjectId = safeTargetString(projectId);
  const safeSequenceId = safeTargetString(sequenceId);
  const safeOccurrenceId = safeTargetString(occurrenceId);
  const safeOccurrenceName = safeTargetString(occurrenceName);
  return {
    ...(safeProject ? { project: safeProject } : {}),
    ...(safeProjectId ? { projectId: safeProjectId } : {}),
    ...(safeSequenceId ? { sequenceId: safeSequenceId } : {}),
    ...(safeOccurrenceId ? { occurrenceId: safeOccurrenceId } : {}),
    ...(safeOccurrenceName ? { occurrenceName: safeOccurrenceName } : {}),
  };
}

function assertHeadedTarget(target: HeadedEvidenceSummary["target"], workflowId: string): void {
  assert.ok(target.project, `${workflowId}: headed project identity is missing`);
  assert.ok(target.sequenceId, `${workflowId}: headed sequence identity is missing`);
  assert.ok(target.occurrenceId, `${workflowId}: headed occurrence identity is missing`);
}

function safeTargetString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.startsWith("/") || value.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
    return undefined;
  }
  return value;
}

function safeProjectString(value: unknown): string | undefined {
  const result = safeTargetString(value);
  if (!result || result.includes("/") || result.includes("\\") || result.startsWith("~")) return undefined;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(result)) return undefined;
  return result;
}

function extractRevisions(raw: Record<string, any>): HeadedEvidenceSummary["revision"] {
  const source = raw.revisions ?? raw.revision ?? raw.placement ?? raw.removal ?? raw.mutation;
  const before = revisionId(source?.before ?? source?.beforeRevision);
  const after = revisionId(source?.after ?? source?.afterRevision);
  const restored = revisionId(source?.restored ?? raw.restoration?.restoredRevision ?? raw.placement?.undoRevision);
  return {
    before: requireString(before, "headed before revision"),
    after: requireString(after, "headed after revision"),
    restored: requireString(restored, "headed restored revision"),
  };
}

function extractVerification(raw: Record<string, any>): HeadedEvidenceSummary["verification"] {
  const execute = raw.placement?.observed !== undefined
    || raw.mask?.observed !== undefined
    || raw.placement?.verified === true
    || raw.removal?.continuityVerified === true
    || raw.mutation?.status === "VERIFIED"
    || raw.verification?.execute === true
    || raw.verification?.execute?.verified === true;
  const undo = raw.placement?.undoVerified?.verified === true
    || raw.mask?.undo?.verified === true
    || raw.placement?.undo?.verified === true
    || raw.undo?.verified === true
    || raw.verification?.undo === true
    || raw.restoration?.status === "VERIFIED"
    || raw.restoration?.restored === true;
  assert.equal(execute, true, "headed execute verification is missing");
  assert.equal(undo, true, "headed Undo or rollback verification is missing");
  return { execute: true, undo: true };
}

function revisionId(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as Record<string, unknown>).id === "string") {
    return (value as Record<string, string>).id;
  }
  return undefined;
}

function verified(name: string, detail: string) {
  return { name, status: "verified" as const, detail };
}

function failed(name: string, detail: string) {
  return { name, status: "failed" as const, detail };
}

function unrun(name: string, detail: string) {
  return { name, status: "unrun" as const, detail };
}

function requireString(value: unknown, label: string): string {
  assert.equal(typeof value, "string", `${label} is missing`);
  const result = value as string;
  assert.ok(result.length > 0, `${label} is empty`);
  return result;
}

function requireSha(value: unknown, label: string): string {
  const result = requireString(value, label);
  assert.match(result, /^[a-f0-9]{40}$/i, `${label} must be a full commit SHA`);
  return result;
}
