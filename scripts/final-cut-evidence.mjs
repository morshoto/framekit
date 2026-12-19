import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import os from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const editorCapabilityKeys = [
  "canonicalTimelineMode",
  "projectRead",
  "timelineSnapshotRead",
  "timelineWrite",
  "timelineArtifactWrite",
  "readAfterWrite",
  "incrementalChanges",
  "rollback",
  "assetDiscovery",
  "liveStateRead",
  "playheadWrite",
  "frameCapture",
  "playbackControl",
  "artifactPublish",
  "projectCatalogRead",
  "projectSelection",
  "compositeTransactions",
  "videoExport",
  "mediaImport",
  "mediaPlacement",
  "titlePlacement",
];

const analyzerCapabilityKeys = ["speechTranscribe", "speechVad", "audioLoudness", "visualTrack"];
const canonicalSemanticOperationKeys = ["rename-clip", "trim-clip", "add-marker", "ripple-delete", "set-gain"];
const requiredToolResults = [
  ["editor.inspect", "passed"],
  ["project.list", "passed"],
  ["project.inspect", "passed"],
  ["project.select", "passed"],
  ["project.inspect", "passed"],
  ["editor.inspect", "passed"],
  ["editor.timeline.edit", "rejected-stale-context"],
  ["project.inspect", "unchanged"],
  ["editor.timeline.edit", "rejected-target-mismatch"],
  ["project.inspect", "unchanged"],
  ["editor.timeline.edit.preview", "passed"],
  ["project.inspect", "unchanged"],
  ["editor.timeline.edit.execute", "VERIFIED"],
  ["edit.undo", "passed"],
];
const requiredDisposableToolResults = [
  ["editor.inspect", "passed"],
  ["project.inspect", "passed"],
  ["editor.native.disposable.preview", "passed"],
  ["editor.native.disposable.execute", "VERIFIED"],
  ["editor.native.disposable.undo", "passed"],
];
const nativeCapabilityKeys = [
  "selectionEdit",
  "undo",
  "mediaLibrarySearch",
  "mediaImport",
  "mediaSelection",
  "mediaAppendSelected",
  "timelineOccurrenceLocate",
  "bladeAtPlayhead",
  "deleteRange",
  "trimToDuration",
  "mediaAppend",
  "mediaInsert",
  "titleDiscovery",
  "titlePlacement",
  "timelineFocus",
  "requiresAccessibility",
  "requiresFinalCutFrontmost",
];
const roughCutNativeCapabilityKeys = [
  "mediaLibrarySearch",
  "mediaImport",
  "mediaSelection",
  "mediaAppend",
  "mediaInsert",
  "titleDiscovery",
  "titlePlacement",
  "timelineFocus",
  "undo",
  "requiresAccessibility",
  "requiresFinalCutFrontmost",
];

export async function evidenceEnvironment(root) {
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  let gitCommit;
  try {
    gitCommit = (await execFile("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  } catch (error) {
    throw new Error(`FINAL_CUT_E2E_COMMIT_UNAVAILABLE: ${String(error)}`);
  }
  if (!/^[0-9a-f]{40}$/i.test(gitCommit)) {
    throw new Error("FINAL_CUT_E2E_COMMIT_UNAVAILABLE: git returned an invalid commit");
  }
  let finalCutVersion;
  try {
    finalCutVersion = (await execFile("osascript", ["-e", 'tell application "Final Cut Pro" to get version'])).stdout.trim();
  } catch (error) {
    throw new Error(`FINAL_CUT_E2E_FINAL_CUT_VERSION_UNAVAILABLE: ${String(error)}`);
  }
  if (!finalCutVersion) throw new Error("FINAL_CUT_E2E_FINAL_CUT_VERSION_UNAVAILABLE: Final Cut Pro returned an empty version");
  return {
    framekitVersion: packageJson.version,
    finalCutVersion,
    gitCommit,
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    osVersion: os.version(),
  };
}

export function sanitizeCanonicalEvidence(run, environment) {
  assert(run?.passed === true, "headed run did not pass");
  assert(run.editStatus === "VERIFIED", "headed mutation was not verified");
  assert(run.editor, "editor identity is missing");
  assert(run.capabilities, "capability payload is missing");
  assert(run.capabilities.editor?.canonicalTimelineMode === "canonical-write", "canonical-write capability is required");
  assert(run.capabilities.editor?.semanticOperations?.["rename-clip"] === true, "rename-clip capability is required");
  assert(run.project && run.target, "project or target identity is missing");
  assert(run.before && run.after && run.restored && run.diff, "canonical snapshots or diff are missing");
  assert(run.digests?.before && run.digests?.restored, "canonical digests are missing");
  const beforeDigest = requireSha256Digest(run.digests.before, "before digest");
  const restoredDigest = requireSha256Digest(run.digests.restored, "restored digest");
  assert(beforeDigest === restoredDigest, "restored digest does not match the pre-edit digest");
  assert(run.target.mediaId && typeof run.target.mediaId === "string", "target media identity is missing");
  let targetSource;
  for (const [label, snapshot] of [["before", run.before], ["after", run.after], ["restored", run.restored]]) {
    assert(snapshot.projectId === run.project.id && snapshot.projectName === run.project.name
      && snapshot.timeline?.id === run.project.sequenceId, `${label} snapshot target differs from the approved project or sequence`);
    assert(Array.isArray(snapshot.timeline?.clips) && Array.isArray(snapshot.media), `${label} snapshot target data is unavailable`);
    const clips = snapshot.timeline.clips.filter((clip) => clip?.id === run.target.occurrenceId);
    assert(clips.length === 1 && clips[0].mediaId === run.target.mediaId, `${label} snapshot occurrence or media identity differs from the approved target`);
    const sources = snapshot.media.filter((media) => media?.mediaId === run.target.mediaId);
    assert(sources.length === 1 && isNonEmptyString(sources[0].source), `${label} snapshot source binding is missing or ambiguous`);
    if (targetSource === undefined) targetSource = sources[0].source;
    else assert(sources[0].source === targetSource, `${label} snapshot source binding changed`);
  }
  assert(canonicalEvidenceDigest(run.before) === beforeDigest, "before digest does not match the canonical snapshot");
  assert(canonicalEvidenceDigest(run.restored) === restoredDigest, "restored digest does not match the canonical snapshot");
  const beforeRevision = summarizeRevision(run.before.revision);
  const afterRevision = summarizeRevision(run.after.revision);
  const restoredRevision = summarizeRevision(run.restored.revision);
  assert(afterRevision.sequence > beforeRevision.sequence && afterRevision.id !== beforeRevision.id, "canonical mutation revision did not advance");
  assert(restoredRevision.sequence > afterRevision.sequence && restoredRevision.id !== afterRevision.id, "canonical restoration revision did not advance");

  const beforeTarget = findTarget(run.before, run.target.occurrenceId);
  const afterTarget = findTarget(run.after, run.target.occurrenceId);
  const restoredTarget = findTarget(run.restored, run.target.occurrenceId);
  assert(beforeTarget && afterTarget && restoredTarget, "target occurrence is missing from a canonical snapshot");
  assert(isNonEmptyString(beforeTarget.name) && isNonEmptyString(afterTarget.name), "target names are unavailable");
  assert(run.target.approvedName === afterTarget.name, "observed rename differs from the approved name");
  assert(beforeTarget.name !== afterTarget.name, "canonical mutation did not change the target occurrence");
  assert(beforeTarget.name === restoredTarget.name, "restored target occurrence does not match the pre-edit state");
  const expectedAfter = structuredClone(run.before);
  expectedAfter.timeline.clips.find((clip) => clip.id === run.target.occurrenceId).name = afterTarget.name;
  assert(canonicalEvidenceDigest(normalizeEvidenceTimes(expectedAfter)) === canonicalEvidenceDigest(normalizeEvidenceTimes(run.after)),
    "canonical mutation included collateral timeline or media changes");

  const capabilities = sanitizeCapabilities(run.capabilities);
  assert(["projectRead", "timelineSnapshotRead", "timelineWrite", "readAfterWrite", "rollback"]
    .every(key => run.capabilities.editor[key] === true), "canonical read, write, verification and rollback capabilities are required");
  assert(restoredRevision.id !== beforeRevision.id, "restoration reused the original revision identity");
  verifyRenameDiff(run.diff, run.project, beforeRevision, afterRevision, beforeTarget, afterTarget);
  const modifiedItemIds = [run.target.occurrenceId];
  const sourceMediaIntegrity = verifyCanonicalSourceIntegrity(run.before, run.sourceIntegrity);

  return {
    schemaVersion: 1,
    evidenceType: "headed-native-canonical-mutation",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities,
    project: {
      id: requireString(run.project.id, "project id"),
      name: requireString(run.project.name, "project name"),
      sequenceId: requireString(run.project.sequenceId, "sequence id"),
    },
    target: {
      occurrenceId: requireString(run.target.occurrenceId, "occurrence id"),
      ...(isNonEmptyString(run.target.mediaId) ? { mediaId: run.target.mediaId } : {}),
    },
    sourceMediaIntegrity,
    toolResults: sanitizeToolResults(run.toolResults),
    mutation: {
      operation: "rename-clip",
      status: run.editStatus,
      timelineChanged: true,
      beforeRevision,
      afterRevision,
      diff: {
        addedCount: countChanges(run.diff.added),
        removedCount: countChanges(run.diff.removed),
        modifiedCount: modifiedItemIds.length,
        modifiedItemIds,
        durationDelta: requireFiniteNumber(run.diff.durationDelta, "duration delta"),
        affectedRangeCount: countChanges(run.diff.affectedRanges),
      },
    },
    restoration: {
      operation: "edit.undo",
      status: "VERIFIED",
      restored: true,
      beforeDigest,
      restoredDigest,
      restoredRevision,
    },
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media sources", "raw snapshots", "transaction identifiers", "diagnostics"],
    },
  };
}

// Verify the raw transaction before discarding private clip data from the summary.
function verifyRenameDiff(diff, project, before, after, original, renamed) {
  const same = (left, right) => stableCanonicalJson(left) === stableCanonicalJson(right);
  const provenance = diff.provenance;
  assert(same(diff.from, before) && same(diff.to, after) && provenance?.source === "project-snapshot"
    && provenance.projectId === project.id && provenance.sequenceId === project.sequenceId
    && same(provenance.fromRevision, before) && same(provenance.toRevision, after), "rename diff target or revision mismatch");
  assert(requireFiniteNumber(diff.durationDelta, "duration delta") === 0
    && normalizeEvidenceTime(diff.durationDeltaTime).value === "0" && diff.playheadChange === undefined
    && ["added", "removed", "markerChanges", "captionChanges", "storyElementChanges", "mediaChanges"]
      .every(key => Array.isArray(diff[key]) && diff[key].length === 0), "rename diff includes collateral or missing changes");
  const normalizeClip = clip => {
    assert(clip && typeof clip === "object", "rename diff clip missing");
    const value = { ...clip };
    for (const key of ["startTime", "durationTime", "sourceStartTime"]) {
      if (value[key] !== undefined) value[key] = normalizeEvidenceTime(value[key]);
    }
    return value;
  };
  const matches = change => change?.type === "ITEM_MODIFIED" && change.itemId === original.id
    && same(normalizeClip(change.before), normalizeClip(original)) && same(normalizeClip(change.after), normalizeClip(renamed));
  assert(Array.isArray(diff.modified) && diff.modified.length === 1 && matches(diff.modified[0])
    && Array.isArray(diff.changes) && diff.changes.length === 1 && diff.changes[0]?.scope === "clip"
    && matches(diff.changes[0]), "rename diff does not match the observed occurrence");
  // The runtime records both sides when equivalent rational times have distinct encodings.
  const encoding = clip => [clip?.startTime?.value, clip?.startTime?.timescale, clip?.durationTime?.value, clip?.durationTime?.timescale];
  const { before: previous, after: next } = diff.modified[0];
  const expected = [encoding(previous)];
  if (!same(expected[0], encoding(next))) expected.push(encoding(next));
  assert(Array.isArray(diff.affectedRanges) && same(diff.affectedRanges.map(encoding), expected)
    && diff.affectedRanges.every(range => range?.start === original.start && range.end === original.start + original.duration
      && same(normalizeEvidenceTime(range.startTime), normalizeEvidenceTime(original.startTime))
      && same(normalizeEvidenceTime(range.durationTime), normalizeEvidenceTime(original.durationTime))),
  "rename diff affected range mismatch");
}

function verifyCanonicalSourceIntegrity(snapshot, integrity) {
  assert(Array.isArray(snapshot.media) && snapshot.media.length > 0, "source media manifest is unavailable");
  const mediaIds = snapshot.media.map((media) => media?.mediaId);
  assert(mediaIds.every(isNonEmptyString) && new Set(mediaIds).size === mediaIds.length, "source media identities are missing or ambiguous");
  const readHashes = (entries, phase) => {
    assert(Array.isArray(entries) && entries.length === mediaIds.length, `${phase} source hashes are incomplete`);
    const hashes = new Map();
    for (const entry of entries) {
      assert(isNonEmptyString(entry?.mediaId) && mediaIds.includes(entry.mediaId) && !hashes.has(entry.mediaId), `${phase} source hashes have an unknown or duplicate identity`);
      hashes.set(entry.mediaId, requireSha256Digest(entry.sha256, `${phase} source hash`).toLowerCase());
    }
    return hashes;
  };
  const before = readHashes(integrity?.before, "before");
  const restored = readHashes(integrity?.restored, "restored");
  assert(mediaIds.every((id) => before.get(id) === restored.get(id)), "source media hashes changed during the native workflow");
  return { sourceCount: mediaIds.length, digests: [...before.values()].sort() };
}

/** Match the runtime canonical snapshot digest while omitting revisions and analysis. */
export function canonicalEvidenceDigest(snapshot) {
  const canonical = {
    projectId: snapshot.projectId,
    projectName: snapshot.projectName,
    timeline: snapshot.timeline,
    media: snapshot.media.map(({ mediaId, source, sourceRange }) => ({ mediaId, source, ...(sourceRange ? { sourceRange } : {}) })),
  };
  return createHash("sha256").update(stableCanonicalJson(canonical)).digest("hex");
}

/** Hash source files without following final-component symlinks or exposing paths. */
export async function hashCanonicalSourceMedia(snapshot) {
  const unavailable = () => new Error("FINAL_CUT_E2E_SOURCE_HASH_UNAVAILABLE: source media cannot be safely hashed");
  if (!Array.isArray(snapshot?.media) || snapshot.media.length === 0) throw unavailable();
  const seen = new Set();
  const hashes = [];
  for (const media of snapshot.media) {
    if (!isNonEmptyString(media?.mediaId) || seen.has(media.mediaId) || !isNonEmptyString(media.source)) throw unavailable();
    seen.add(media.mediaId);
    let handle;
    try {
      let path = media.source;
      if (path.startsWith("file:")) {
        const decoded = decodeURIComponent(path);
        if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)) throw unavailable();
        const url = new URL(path);
        if (url.protocol !== "file:" || url.search || url.hash) throw unavailable();
        path = fileURLToPath(url);
      }
      if (!isAbsolute(path) || path.includes("\0") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) throw unavailable();
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await handle.stat({ bigint: true });
      const namedBefore = await lstat(path, { bigint: true });
      if (!before.isFile() || !namedBefore.isFile() || !sameSourceFile(before, namedBefore)) throw unavailable();
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
      }
      const after = await handle.stat({ bigint: true });
      const namedAfter = await lstat(path, { bigint: true });
      if (!namedAfter.isFile() || !sameSourceFile(before, after) || !sameSourceFile(after, namedAfter)) throw unavailable();
      hashes.push({ mediaId: media.mediaId, sha256: hash.digest("hex") });
    } catch {
      throw unavailable();
    } finally {
      await handle?.close();
    }
  }
  return hashes.sort((left, right) => left.mediaId < right.mediaId ? -1 : left.mediaId > right.mediaId ? 1 : 0);
}

function sameSourceFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function stableCanonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableCanonicalJson(child)}`).join(",")}}`;
}

function normalizeEvidenceTimes(snapshot) {
  const normalized = structuredClone(snapshot);
  const timeline = normalized.timeline;
  assert(timeline && Array.isArray(timeline.clips) && Array.isArray(timeline.storyElements)
    && Array.isArray(timeline.markers) && Array.isArray(timeline.captions), "canonical timeline structure is incomplete");
  for (const key of ["durationTime", "frameDuration"]) {
    if (timeline[key] !== undefined) timeline[key] = normalizeEvidenceTime(timeline[key]);
  }
  for (const [collection, fields] of [
    ["clips", ["startTime", "durationTime", "sourceStartTime"]],
    ["storyElements", ["startTime", "durationTime"]],
    ["markers", ["startTime", "durationTime"]],
    ["captions", ["startTime", "durationTime"]],
  ]) {
    timeline[collection] = timeline[collection].map((item) => {
      assert(item && typeof item === "object", `canonical ${collection} entry is invalid`);
      const result = { ...item };
      for (const field of fields) if (result[field] !== undefined) result[field] = normalizeEvidenceTime(result[field]);
      return result;
    });
  }
  return normalized;
}

function normalizeEvidenceTime(value) {
  assert(value && typeof value.value === "string" && /^-?\d+$/.test(value.value)
    && typeof value.timescale === "string" && /^\d+$/.test(value.timescale), "canonical rational time is invalid");
  let numerator = BigInt(value.value);
  let denominator = BigInt(value.timescale);
  assert(denominator > 0n, "canonical rational time has a nonpositive timescale");
  let left = numerator < 0n ? -numerator : numerator;
  let right = denominator;
  while (right !== 0n) [left, right] = [right, left % right];
  const divisor = left || 1n;
  numerator /= divisor;
  denominator /= divisor;
  return { value: numerator.toString(), timescale: denominator.toString() };
}

export function sanitizeDisposableNativeEvidence(run, environment) {
  assert(run?.passed === true, "headed run did not pass");
  assert(run.executeStatus === "VERIFIED", "disposable native mutation was not verified");
  assert(run.editor, "editor identity is missing");
  assert(run.capabilities, "capability payload is missing");
  const editorCapabilities = run.capabilities.editor ?? {};
  const canonicalMode = editorCapabilities.canonicalTimelineMode;
  assert(canonicalMode === "canonical-read" || canonicalMode === "canonical-write", "canonical live capability is required");
  const activeCanonicalTarget = canonicalMode === "canonical-read"
    && editorCapabilities.projectRead === true
    && editorCapabilities.timelineSnapshotRead === true
    && editorCapabilities.projectCatalogRead === true
    && editorCapabilities.projectSelection === false;
  for (const key of ["projectRead", "timelineSnapshotRead", "projectCatalogRead"]) {
    assert(editorCapabilities[key] === true, `${key} capability is required`);
  }
  assert(editorCapabilities.readAfterWrite === true || activeCanonicalTarget, "readAfterWrite capability is required unless the active canonical target is already bound");
  assert(editorCapabilities.projectSelection === true || activeCanonicalTarget, "projectSelection capability is required unless the active canonical target is already bound");
  assert(run.project && run.target, "project or target identity is missing");
  assert(run.before && run.after && run.restored && run.diff, "canonical snapshots or diff are missing");
  assert(run.digests?.before && run.digests?.after && run.digests?.restored, "canonical digests are missing");
  assert(run.digests.before !== run.digests.after, "canonical mutation did not change the pre-edit digest");
  assert(run.digests.before === run.digests.restored, "restored digest does not match the pre-edit digest");
  assert(run.restoredVerification?.passed === true, "canonical restoration was not verified");

  const beforeRevision = summarizeRevision(run.before.revision);
  const afterRevision = summarizeRevision(run.after.revision);
  const restoredRevision = summarizeRevision(run.restored.revision);
  assert(afterRevision.sequence > beforeRevision.sequence, "canonical mutation revision did not advance");
  assert(restoredRevision.sequence > afterRevision.sequence, "canonical restoration revision did not advance");

  const beforeTarget = findTarget(run.before, run.target.occurrenceId);
  const afterTarget = findTarget(run.after, run.target.occurrenceId);
  const restoredTarget = findTarget(run.restored, run.target.occurrenceId);
  assert(beforeTarget && afterTarget && restoredTarget, "target occurrence is missing from a canonical snapshot");
  assert(beforeTarget.name !== afterTarget.name, "canonical mutation did not change the target occurrence");
  assert(beforeTarget.name === restoredTarget.name, "restored target occurrence does not match the pre-edit state");

  const modified = Array.isArray(run.diff.modified) ? run.diff.modified : [];
  const modifiedItemIds = modified.map((change) => change?.itemId).filter(isNonEmptyString);
  assert(countChanges(run.diff.added) === 0 && countChanges(run.diff.removed) === 0, "disposable diff contains unexpected additions or removals");
  assert(modified.length === 1 && modifiedItemIds.length === 1 && modifiedItemIds[0] === run.target.occurrenceId, "disposable diff does not identify exactly the target occurrence");

  return {
    schemaVersion: 1,
    evidenceType: "headed-native-disposable-mutation",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities: sanitizeCapabilities(run.capabilities),
    nativeCapabilities: sanitizeNativeCapabilities(run.nativeCapabilities),
    project: {
      id: requireString(run.project.id, "project id"),
      name: requireString(run.project.name, "project name"),
      sequenceId: requireString(run.project.sequenceId, "sequence id"),
    },
    target: {
      occurrenceId: requireString(run.target.occurrenceId, "occurrence id"),
      ...(isNonEmptyString(run.target.mediaId) ? { mediaId: run.target.mediaId } : {}),
    },
    toolResults: sanitizeToolResultsFor(run.toolResults, requiredDisposableToolResults),
    mutation: {
      operation: "rename-selected-clip",
      status: run.executeStatus,
      timelineChanged: true,
      beforeRevision,
      afterRevision,
      diff: {
        addedCount: countChanges(run.diff.added),
        removedCount: countChanges(run.diff.removed),
        modifiedCount: modifiedItemIds.length,
        modifiedItemIds,
        durationDelta: requireFiniteNumber(run.diff.durationDelta, "duration delta"),
        affectedRangeCount: countChanges(run.diff.affectedRanges),
      },
    },
    restoration: {
      operation: "editor.native.disposable.undo",
      status: "VERIFIED",
      restored: true,
      beforeDigest: run.digests.before,
      restoredDigest: run.digests.restored,
      restoredRevision,
    },
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media sources", "raw snapshots", "operation identifiers", "diagnostics"],
    },
  };
}

export function sanitizePictureInPictureEvidence(run, environment) {
  assert(run?.passed === true, "headed picture-in-picture run did not pass");
  assert(run.editor, "editor identity is missing");
  assert(run.target && run.placement, "picture-in-picture target or placement is missing");
  const target = {
    project: requireString(run.target.project ?? run.placement.project, "picture-in-picture project"),
    sequenceId: requireString(run.target.sequenceId, "picture-in-picture sequence id"),
    occurrenceId: requireString(run.target.occurrenceId, "picture-in-picture occurrence id"),
    ...(isNonEmptyString(run.target.occurrenceName) ? { occurrenceName: run.target.occurrenceName } : {}),
    ...(isNonEmptyString(run.target.start) ? { start: run.target.start } : {}),
    ...(isNonEmptyString(run.target.duration) ? { duration: run.target.duration } : {}),
  };
  const revisions = summarizeWorkflowRevisions(run.placement, "picture-in-picture");
  assert(run.placement.observed, "picture-in-picture readback is missing");
  assert(run.placement.undoVerified?.verified === true || run.placement.undo?.verified === true, "picture-in-picture Undo verification is missing");
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-picture-in-picture",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities: sanitizeBooleanCapabilities(run.capabilities, ["nativePictureInPicture", "nativeUndo", "nativeTimelineOccurrenceLocate"]),
    target,
    placement: {
      requested: sanitizePictureInPictureProperties(run.placement.requested ?? run.placement),
      observed: sanitizePictureInPictureProperties(run.placement.observed),
    },
    revisions,
    verification: { execute: true, undo: true },
    ...(run.toolResults ? { toolResults: sanitizeToolResultList(run.toolResults) } : {}),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media sources", "native handles", "operation identifiers", "raw diagnostics"],
    },
  };
}

/** The interactive response is single-use and specific to the displayed action and revision. */
export async function approveRoughCutAction(request, ask, inspect, hashSource) {
  const { action, target, revision, details } = structuredClone(request);
  if (!["trim", "undo", "import", "select", "append", "insert", "title"].includes(action)
    || ![target?.libraryId, target?.eventId, target?.projectId, target?.sequenceId, revision].every(isNonEmptyString)
    || !/^[a-zA-Z0-9_.:-]+$/.test(revision) || !details || Object.keys(details).length === 0) {
    throw new Error("FINAL_CUT_E2E_ACTION_UNAPPROVED: incomplete operation scope");
  }
  const sourceBound = ["import", "select", "append", "insert"].includes(action);
  if (sourceBound && (typeof details.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(details.sha256))) {
    throw new Error("FINAL_CUT_E2E_ACTION_UNAPPROVED: exact source digest required");
  }
  const scope = JSON.stringify({ action, target, revision, details });
  const nonce = createHash("sha256").update(randomUUID()).update(scope).digest("hex").slice(0, 12);
  const challenge = `approve ${action} ${revision} ${nonce}`;
  const answer = await ask(`Review this one operation: ${scope}\nType "${challenge}" to proceed: `, challenge);
  if (answer !== challenge) throw new Error("FINAL_CUT_E2E_ACTION_UNAPPROVED: exact confirmation required");
  const current = await inspect();
  if (current?.project?.id !== target.projectId || current?.sequence?.id !== target.sequenceId
    || current?.revision?.id !== revision) {
    throw new Error("FINAL_CUT_E2E_TARGET_CHANGED: live state changed during approval");
  }
  if (sourceBound && await hashSource?.() !== details.sha256) {
    throw new Error("FINAL_CUT_E2E_SOURCE_CHANGED: original changed during approval");
  }
  if (JSON.stringify({ action: request.action, target: request.target, revision: request.revision, details: request.details }) !== scope) {
    throw new Error("FINAL_CUT_E2E_TARGET_CHANGED: approved scope changed");
  }
  return revision;
}

export function approvedRoughCutImportTarget(target, restored, answer) {
  const { libraryId, eventId, projectId, sequenceId } = target;
  const revision = restored?.revision?.id;
  if (![libraryId, eventId, projectId, sequenceId, revision].every(isNonEmptyString)
    || projectId !== restored?.project?.id || sequenceId !== restored?.sequence?.id || answer !== revision) {
    throw new Error("FINAL_CUT_E2E_IMPORT_UNAPPROVED: exact target and restored revision required");
  }
  return { libraryId, eventId, projectId, sequenceId, revision };
}

export function assertRoughCutImportedSource(path, digest, imported) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
    || imported?.sourcePath !== path || imported?.sourceDigest !== digest) {
    throw new Error("FINAL_CUT_E2E_MEDIA_IMPORT_FAILED: original path or digest does not match the approved import");
  }
}

export function assertRoughCutImportBinding(path, imported, results) {
  const match = Array.isArray(results) && results.length === 1 ? results[0] : undefined;
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path || imported?.sourcePath !== path
    || typeof imported.mediaHandle !== "string" || !imported.mediaHandle.trim()
    || typeof imported.sourceIdentity !== "string" || !imported.sourceIdentity.trim()
    || match?.handle !== imported.mediaHandle || match.sourceIdentity !== imported.sourceIdentity
    || (match.source !== path && match.source !== pathToFileURL(path).href)) {
    throw new Error("FINAL_CUT_E2E_MEDIA_DISCOVERY_FAILED: exact original and unique Browser identity required");
  }
}

export function sanitizeRoughCutEvidence(run, environment) {
  assert(run?.passed === true, "rough-cut headed run did not pass");
  assert(run.editor, "editor identity is missing");
  assert(run.capabilities, "capability payload is missing");
  assert(run.nativeCapabilities, "native capability payload is missing");
  assert(run.project?.before && run.project?.after, "project evidence is missing");
  assert(run.sequence?.before && run.sequence?.after, "sequence evidence is missing");
  assert(run.media?.resolution && run.media?.imported && run.media?.occurrence, "media evidence is missing");
  assert(run.media.resolution.status === "passed", "media resolution was not verified");
  assert(run.media.imported.status === "passed", "media import was not verified");
  assert(run.media.imported.kind === "video", "rough-cut media must be video");
  assert(run.placement?.verified === true, "media placement was not verified");
  assert(run.animation?.verified === true, "animation was not verified");
  assert(run.verification?.import === true, "media import verification is missing");
  assert(run.verification?.placement === true, "media placement verification is missing");
  assert(run.verification?.animation === true, "animation verification is missing");
  assert(run.project.before.id === run.project.after.id, "rough-cut project changed");
  assert(run.sequence.before.id === run.sequence.after.id, "rough-cut sequence changed");
  assert(run.preflight?.operation === "trim-to-duration" && run.preflight.undoVerified === true, "preflight Undo verification is missing");

  const nativeCapabilities = sanitizeBooleanCapabilities(run.nativeCapabilities, roughCutNativeCapabilityKeys);
  const beforeRevision = requireSafeIdentity(run.revisions?.before, "rough-cut before revision");
  const afterRevision = requireSafeIdentity(run.revisions?.after, "rough-cut after revision");
  const initialRevision = requireSafeIdentity(run.preflight.beforeRevision, "preflight before revision");
  const trimmedRevision = requireSafeIdentity(run.preflight.trimmedRevision, "preflight trim revision");
  const restoredRevision = requireSafeIdentity(run.preflight.restoredRevision, "preflight restored revision");
  assert(beforeRevision !== afterRevision, "rough-cut mutation revision did not advance");
  assert(new Set([initialRevision, trimmedRevision, restoredRevision, afterRevision]).size === 4
    && beforeRevision === restoredRevision, "preflight and assembly revisions are inconsistent");
  const steps = sanitizeToolResultList(run.stepResults ?? run.toolResults);
  assert(steps.every((step) => step.status === "passed"), "successful rough-cut evidence contains a non-passed step");

  return {
    schemaVersion: 2,
    evidenceType: "headed-native-rough-cut-acceptance",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities: sanitizeCapabilities(run.capabilities),
    nativeCapabilities,
    project: {
      before: sanitizeNamedIdentity(run.project.before, "before project"),
      after: sanitizeNamedIdentity(run.project.after, "after project"),
    },
    sequence: {
      before: sanitizeNamedIdentity(run.sequence.before, "before sequence"),
      after: sanitizeNamedIdentity(run.sequence.after, "after sequence"),
    },
    media: {
      resolution: {
        status: "passed",
        name: requireSafeIdentity(run.media.resolution.name, "resolved media name"),
        kind: "video",
      },
      imported: {
        status: "passed",
        name: requireSafeIdentity(run.media.imported.name, "imported media name"),
        kind: "video",
        verified: true,
      },
      occurrence: {
        id: requireSafeIdentity(run.media.occurrence.id, "rough-cut occurrence id"),
        name: requireString(run.media.occurrence.name, "rough-cut occurrence name"),
        range: sanitizeRationalRange(run.media.occurrence, "rough-cut occurrence"),
      },
    },
    placement: {
      operation: run.placement.operation === "append" || run.placement.operation === "insert"
        ? run.placement.operation
        : invalidEvidence("rough-cut placement operation"),
      range: sanitizeRationalRange(run.placement.range, "rough-cut placement range"),
      beforeDuration: sanitizeRational(run.placement.beforeDuration, "rough-cut before duration"),
      afterDuration: sanitizeRational(run.placement.afterDuration, "rough-cut after duration"),
      verified: true,
    },
    animation: {
      kind: run.animation.kind === "title" || run.animation.kind === "transition"
        ? run.animation.kind
        : invalidEvidence("rough-cut animation kind"),
      asset: {
        id: requireSafeIdentity(run.animation.asset?.id, "rough-cut animation asset id"),
        name: requireString(run.animation.asset?.name, "rough-cut animation asset name"),
        vendor: requireString(run.animation.asset?.vendor, "rough-cut animation asset vendor"),
        backend: requireSafeIdentity(run.animation.asset?.backend, "rough-cut animation backend"),
        guarantee: requireSafeIdentity(run.animation.asset?.guarantee, "rough-cut animation guarantee"),
      },
      occurrenceId: requireSafeIdentity(run.animation.occurrenceId, "rough-cut animation occurrence id"),
      range: sanitizeRationalRange(run.animation.range, "rough-cut animation range"),
      verified: true,
    },
    revisions: {
      before: beforeRevision,
      after: afterRevision,
    },
    verification: { import: true, placement: true, animation: true },
    preflight: {
      operation: "trim-to-duration",
      beforeRevision: initialRevision,
      trimmedRevision,
      restoredRevision,
      undoVerified: true,
    },
    assemblyUndo: "unrun",
    steps,
    toolResults: sanitizeToolResultList(run.toolResults),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media paths", "native handles", "operation identifiers", "raw contexts", "diagnostics"],
    },
  };
}

export function sanitizeNativeTitleEvidence(run, environment) {
  assert(run?.passed === true, "headed title run did not pass");
  assert(run.discovery && run.placement, "title discovery or placement is missing");
  assert(run.target, "title target is missing");
  assert(run.placement.verified === true, "native title placement was not verified");
  assert(run.placement.undo?.verified === true, "native title Undo verification is missing");
  const assetId = requireSafeIdentity(run.discovery.id, "native title asset id");
  assert(assetId.startsWith("final-cut:title:"), "native title asset must be provider-qualified");
  const target = {
    project: requireString(run.project ?? run.target.project, "native title project"),
    sequenceId: requireString(run.target.sequenceId, "native title sequence id"),
    occurrenceId: requireSafeIdentity(run.target.occurrenceId, "native title occurrence id"),
  };
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-title-discovery-and-placement",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    target,
    discovery: {
      assetId,
      name: requireString(run.discovery.name, "native title name"),
      vendor: requireString(run.discovery.vendor, "native title vendor"),
      backend: requireString(run.discovery.backend, "native title discovery backend"),
      guarantee: requireString(run.discovery.guarantee, "native title discovery guarantee"),
    },
    placement: {
      text: requireString(run.placement.text, "native title text"),
      target: requireString(run.placement.target, "native title placement target"),
      start: sanitizeRational(run.placement.start, "native title start"),
      duration: sanitizeRational(run.placement.duration, "native title duration"),
    },
    revisions: summarizeWorkflowRevisions(run.placement, "native title"),
    verification: { execute: true, undo: true },
    ...(run.toolResults ? { toolResults: sanitizeToolResultList(run.toolResults) } : {}),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["native handles", "operation identifiers", "raw diagnostics"],
    },
  };
}

export function sanitizeMaskEvidence(run, environment) {
  assert(run?.passed === true, "headed masking run did not pass");
  assert(run.target && run.mask, "mask target or configuration is missing");
  assert(run.verification?.execute?.verified === true, "native mask placement was not verified");
  assert(run.verification?.undo?.verified === true, "native mask Undo verification is missing");
  const target = {
    project: requireString(run.project ?? run.target.project, "native mask project"),
    sequenceId: requireString(run.target.sequenceId, "native mask sequence id"),
    occurrenceId: requireString(run.target.occurrenceId, "native mask occurrence id"),
    ...(isNonEmptyString(run.target.occurrenceName) ? { occurrenceName: run.target.occurrenceName } : {}),
    ...(isNonEmptyString(run.target.start) ? { start: run.target.start } : {}),
    ...(isNonEmptyString(run.target.duration) ? { duration: run.target.duration } : {}),
  };
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-mask-placement",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    target,
    mask: {
      requested: sanitizeMaskConfiguration(run.mask.requested, "requested mask"),
      observed: sanitizeMaskConfiguration(run.mask.observed, "observed mask"),
    },
    revisions: summarizeWorkflowRevisions(run.revisions ?? run, "native mask"),
    verification: { execute: true, undo: true },
    ...(run.toolResults ? { toolResults: sanitizeToolResultList(run.toolResults) } : {}),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["raw native contexts", "media paths", "native handles", "operation identifiers", "raw diagnostics"],
    },
  };
}

export function sanitizeFillerRemovalEvidence(run, environment) {
  assert(run?.passed === true, "headed filler-removal run did not pass");
  assert(run.editor && run.project && run.removal && run.restoration, "filler-removal evidence is incomplete");
  assert(run.removal.status === "VERIFIED", "filler-removal mutation was not verified");
  assert(run.removal.continuityVerified === true, "filler-removal continuity was not verified");
  assert(run.restoration.restored === true && run.restoration.status === "VERIFIED", "filler-removal Undo was not verified");
  const project = {
    id: requireString(run.project.id, "filler-removal project id"),
    name: requireString(run.project.name, "filler-removal project name"),
    sequenceId: requireString(run.project.sequenceId, "filler-removal sequence id"),
    occurrenceId: requireSafeIdentity(
      run.project.occurrenceId ?? run.target?.occurrenceId,
      "filler-removal occurrence id",
    ),
  };
  const revisions = {
    before: requireString(run.removal.beforeRevision?.id, "filler-removal before revision"),
    after: requireString(run.removal.afterRevision?.id, "filler-removal after revision"),
    restored: requireString(run.restoration.restoredRevision?.id, "filler-removal restored revision"),
  };
  assert(revisions.before !== revisions.after, "filler-removal revision did not advance");
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-filler-removal",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities: sanitizeCapabilities(run.capabilities),
    project,
    target: {
      project: project.name,
      projectId: project.id,
      sequenceId: project.sequenceId,
      occurrenceId: project.occurrenceId,
    },
    selection: {
      start: requireFiniteNumber(run.selection.start, "filler-removal selection start"),
      end: requireFiniteNumber(run.selection.end, "filler-removal selection end"),
    },
    removal: {
      status: run.removal.status,
      candidateCount: requireNonNegativeInteger(run.removal.candidateCount, "filler-removal candidate count"),
      operationCount: requireNonNegativeInteger(run.removal.operationCount, "filler-removal operation count"),
      removedDurationSeconds: requireFiniteNumber(run.removal.removedDurationSeconds, "filler-removal duration"),
      affectedRangeCount: requireNonNegativeInteger(run.removal.affectedRangeCount, "filler-removal affected range count"),
      continuityVerified: run.removal.continuityVerified === true,
    },
    revisions,
    restoration: { status: "VERIFIED", restored: true },
    verification: { execute: true, undo: true },
    toolResults: sanitizeToolResultList(run.toolResults),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media sources", "raw snapshots", "transaction identifiers", "raw diagnostics"],
    },
  };
}

export function sanitizeDialogueNormalizationEvidence(run, environment) {
  assert(run?.passed === true, "headed dialogue-normalization run did not pass");
  assert(run.editor && run.project && run.normalization && run.restoration, "dialogue-normalization evidence is incomplete");
  assert(run.normalization.status === "VERIFIED", "dialogue-normalization mutation was not verified");
  assert(run.normalization.verificationPassed === true, "dialogue-normalization verification failed");
  assert(run.restoration.restored === true && run.restoration.status === "VERIFIED", "dialogue-normalization Undo was not verified");
  const project = {
    id: requireString(run.project.id, "dialogue-normalization project id"),
    name: requireString(run.project.name, "dialogue-normalization project name"),
    sequenceId: requireString(run.project.sequenceId, "dialogue-normalization sequence id"),
    occurrenceId: requireSafeIdentity(run.project.occurrenceId, "dialogue-normalization occurrence id"),
  };
  const revisions = {
    before: requireString(run.normalization.beforeRevision?.id, "dialogue-normalization before revision"),
    after: requireString(run.normalization.afterRevision?.id, "dialogue-normalization after revision"),
    restored: requireString(run.restoration.restoredRevision?.id, "dialogue-normalization restored revision"),
  };
  assert(revisions.before !== revisions.after, "dialogue-normalization revision did not advance");
  return {
    schemaVersion: 1,
    evidenceType: "headed-native-dialogue-normalization",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities: sanitizeCapabilities(run.capabilities),
    project,
    target: {
      project: project.name,
      projectId: project.id,
      sequenceId: project.sequenceId,
      occurrenceId: project.occurrenceId,
    },
    measurement: {
      before: {
        lufs: requireFiniteNumber(run.normalization.measuredLufs, "dialogue-normalization measured LUFS"),
        truePeakDb: requireFiniteNumber(run.normalization.measuredTruePeakDb, "dialogue-normalization measured true peak"),
      },
      proposedGainDb: requireFiniteNumber(run.normalization.proposedGainDb, "dialogue-normalization proposed gain"),
      after: {
        lufs: requireFiniteNumber(run.normalization.outputLufs, "dialogue-normalization output LUFS"),
        truePeakDb: requireFiniteNumber(run.normalization.outputTruePeakDb, "dialogue-normalization output true peak"),
      },
      constraints: {
        toleranceDb: requireFiniteNumber(run.normalization.toleranceDb, "dialogue-normalization tolerance"),
        maxTruePeakDb: requireFiniteNumber(run.normalization.maxTruePeakDb, "dialogue-normalization maximum true peak"),
      },
    },
    revisions,
    restoration: { status: "VERIFIED", restored: true },
    verification: { execute: true, undo: true },
    toolResults: sanitizeToolResultList(run.toolResults),
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["non-allowlisted source and diagnostic fields"],
    },
  };
}

export function sanitizeCanonicalReadEvidence(run, environment) {
  assert(run?.passed === true, "headed read did not pass");
  assert(run.editor, "editor identity is missing");
  assert(run.capabilities, "capability payload is missing");
  const capabilities = sanitizeCapabilities(run.capabilities);
  assert(
    capabilities.editor.canonicalTimelineMode === "canonical-read"
      || capabilities.editor.canonicalTimelineMode === "canonical-write",
    "canonical-read or canonical-write capability is required",
  );
  assert(run.project && run.catalog && run.snapshot, "project, catalog, or canonical snapshot is missing");
  assert(run.catalog.activeProjectId === run.project.id, "catalog active project does not match the requested target");
  assert(run.catalog.activeSequenceId === run.project.sequenceId, "catalog active sequence does not match the requested target");
  assert(run.snapshot.projectId === run.project.id, "snapshot project does not match the requested target");
  assert(run.snapshot.projectName === run.project.name, "snapshot project name does not match the requested target");
  assert(run.snapshot.timeline.id === run.project.sequenceId, "snapshot sequence does not match the requested target");
  const snapshot = validateReadSnapshot(run.snapshot);

  return {
    schemaVersion: 1,
    evidenceType: "headed-native-canonical-read",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities,
    project: {
      id: requireString(run.project.id, "project id"),
      name: requireString(run.project.name, "project name"),
      sequenceId: requireString(run.project.sequenceId, "sequence id"),
    },
    snapshot: {
      revision: summarizeRevision(snapshot.revision),
      timeline: {
        id: requireString(snapshot.timeline.id, "timeline id"),
        name: requireString(snapshot.timeline.name, "timeline name"),
        duration: requireFiniteNumber(snapshot.timeline.duration, "timeline duration"),
        durationTime: snapshot.timeline.durationTime,
        clipCount: snapshot.timeline.clips.length,
        storyElementCount: snapshot.timeline.storyElements.length,
        markerCount: snapshot.timeline.markers.length,
        captionCount: snapshot.timeline.captions.length,
        exactCoordinateCounts: {
          clips: snapshot.timeline.clips.length,
          storyElements: snapshot.timeline.storyElements.length,
          markers: snapshot.timeline.markers.length,
          captions: snapshot.timeline.captions.length,
        },
      },
      mediaCount: snapshot.media.length,
    },
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["media sources", "raw snapshots", "diagnostics"],
    },
  };
}

export function sanitizeIncrementalSyncEvidence(run, environment) {
  assert(run?.passed === true, "headed incremental synchronization run did not pass");
  assert(run.editor, "editor identity is missing");
  const capabilities = sanitizeCapabilities(run.capabilities);
  assert(run.editor.name === "Final Cut Pro", "Final Cut Pro identity is required");
  assert(["final-cut-live", "final-cut-native-canonical"].includes(run.editor.backend), "Final Cut live backend is required");
  assert(
    capabilities.editor.canonicalTimelineMode === "canonical-read"
      || capabilities.editor.canonicalTimelineMode === "canonical-write",
    "canonical headed capability is required",
  );
  for (const key of ["projectRead", "timelineSnapshotRead", "incrementalChanges", "projectCatalogRead"]) {
    assert(capabilities.editor[key] === true, `${key} capability is required`);
  }

  const target = sanitizeIncrementalTarget(run.target);
  const connectionStatus = sanitizeIncrementalConnection(run.connectionStatus);
  const catalogReconciliation = sanitizeIncrementalReconciliation(run.catalogReconciliation, target);
  const beforeRevision = summarizeRevision(run.revisions?.before);
  const afterRevision = summarizeRevision(run.revisions?.after);
  assert(afterRevision.sequence > beforeRevision.sequence, "incremental synchronization revision did not advance");

  const timelineChanges = sanitizeIncrementalTimelineChanges(run.timelineChanges, target, beforeRevision, afterRevision);
  const contextChanges = sanitizeIncrementalContextChanges(run.contextChanges, target, beforeRevision, afterRevision);
  const session = sanitizeIncrementalSession(run.session, beforeRevision, afterRevision);

  return {
    schemaVersion: 1,
    evidenceType: "headed-native-incremental-sync",
    passed: true,
    recordedAt: requireString(run.recordedAt, "recordedAt"),
    environment: sanitizeEnvironment(environment),
    editor: sanitizeIdentity(run.editor),
    capabilities,
    connectionStatus,
    catalogReconciliation,
    target,
    revisions: { before: beforeRevision, after: afterRevision },
    timelineChanges,
    contextChanges,
    session,
    sanitization: {
      strategy: "allowlisted-summary",
      omitted: ["raw snapshots", "media sources", "operation identifiers", "private diagnostics", "session paths"],
    },
  };
}

function sanitizeIncrementalTarget(value) {
  assert(value && typeof value === "object", "incremental synchronization target is missing");
  return {
    projectId: requireSafeIdentity(value.projectId, "project id"),
    projectName: requireString(value.projectName, "project name"),
    sequenceId: requireSafeIdentity(value.sequenceId, "sequence id"),
  };
}

function sanitizeIncrementalConnection(value) {
  assert(value?.state === "ready", "Final Cut connection is not ready");
  return { state: "ready" };
}

function sanitizeIncrementalReconciliation(value, target) {
  assert(value?.status === "matched", "catalog/live reconciliation is not matched");
  assert(value.project?.method === "stable-id" && value.project?.catalogId === target.projectId, "project reconciliation lacks stable project identity");
  assert(value.sequence?.method === "stable-id" && value.sequence?.catalogId === target.sequenceId, "sequence reconciliation lacks stable sequence identity");
  return {
    status: "matched",
    project: { method: "stable-id", catalogId: target.projectId },
    sequence: { method: "stable-id", catalogId: target.sequenceId },
  };
}

function sanitizeIncrementalTimelineChanges(value, target, beforeRevision, afterRevision) {
  assert(value?.status === "ready", "canonical timeline changes are not ready");
  assert(value.target?.projectId === target.projectId && value.target?.sequenceId === target.sequenceId, "timeline changes target does not match the bound target");
  assert(value.source?.guarantee === "canonical-read", "timeline changes lack canonical-read provenance");
  const from = summarizeRevision(value.from);
  const to = summarizeRevision(value.to);
  assert(sameSummarizedRevision(from, beforeRevision), "timeline changes do not start at R0");
  assert(sameSummarizedRevision(to, afterRevision), "timeline changes do not end at R1");
  assert(Array.isArray(value.changes) && value.changes.length > 0, "timeline changes are empty");
  const changes = value.changes.map((change) => {
    const type = requireSafeIdentity(change?.type, "timeline change type");
    const operation = type.endsWith("_ADDED") ? "added" : type.endsWith("_REMOVED") ? "removed" : type.endsWith("_MODIFIED") ? "modified" : undefined;
    assert(operation, `unsupported timeline change type ${type}`);
    const hasBefore = Object.prototype.hasOwnProperty.call(change, "before");
    const hasAfter = Object.prototype.hasOwnProperty.call(change, "after");
    assert(operation === "added" ? hasAfter && !hasBefore : operation === "removed" ? hasBefore && !hasAfter : hasBefore && hasAfter, `${operation} timeline change has incomplete before/after provenance`);
    return {
      scope: requireSafeIdentity(change?.scope, "timeline change scope"),
      operation,
      itemId: requireSafeIdentity(change?.itemId, "timeline change item id"),
      hasBefore,
      hasAfter,
    };
  });
  return {
    status: "ready",
    target: { projectId: target.projectId, sequenceId: target.sequenceId },
    source: {
      backend: requireSafeIdentity(value.source.backend, "timeline change backend"),
      guarantee: "canonical-read",
    },
    from,
    to,
    count: changes.length,
    scopes: [...new Set(changes.map((change) => change.scope))],
    itemIds: changes.map((change) => change.itemId),
    provenance: changes.map(({ operation, hasBefore, hasAfter }) => ({ operation, hasBefore, hasAfter })),
  };
}

function sanitizeIncrementalContextChanges(value, target, beforeRevision, afterRevision) {
  assert(value && typeof value === "object", "context changes are missing");
  const from = summarizeRevision(value.from);
  const to = summarizeRevision(value.to);
  assert(sameSummarizedRevision(from, beforeRevision), "context changes do not start at R0");
  assert(sameSummarizedRevision(to, afterRevision), "context changes do not end at R1");
  assert(Array.isArray(value.changedScopes) && value.changedScopes.includes("timeline"), "context changes do not identify the timeline scope");
  assert(Array.isArray(value.provenance) && value.provenance.length > 0, "context change provenance is missing");
  const allowedScopes = new Set(["project", "sequence", "timeline", "playhead", "assets", "media"]);
  const changedScopes = value.changedScopes.map((scope) => {
    assert(allowedScopes.has(scope), `unsupported context scope ${scope}`);
    return scope;
  });
  const evidenceTiers = [...new Set(value.provenance.map((entry) => {
    assert(entry?.target?.projectId === target.projectId && entry?.target?.sequenceId === target.sequenceId, "context provenance target does not match the bound target");
    assert(["canonical-live", "headed-native", "metadata-only"].includes(entry?.evidenceTier), "context provenance evidence tier is invalid");
    return entry.evidenceTier;
  }))];
  assert(evidenceTiers.some((tier) => tier === "canonical-live" || tier === "headed-native"), "context changes lack canonical provenance");
  return { from, to, changedScopes, evidenceTiers };
}

function sanitizeIncrementalSession(value, beforeRevision, afterRevision) {
  assert(value?.createdState === "clean", "session did not start clean");
  assert(value.staleState === "possibly_stale", "session did not become possibly_stale");
  const blockedOperations = [
    "session.edit.preview",
    "session.edit.execute",
    "session.materialize.preview",
    "session.materialize.execute",
  ];
  assert(Array.isArray(value.blockedOperations), "session stale operations are missing");
  for (const operation of blockedOperations) {
    assert(value.blockedOperations.some((entry) => entry?.name === operation && entry?.code === "RECONCILIATION_REQUIRED"), `stale operations did not block ${operation}`);
  }
  assert(value.reconciledState === "rebased", "session did not reconcile to the provider revision");
  const baseRevision = summarizeRevision(value.baseRevision);
  const providerRevision = summarizeRevision(value.providerRevision);
  assert(sameSummarizedRevision(baseRevision, beforeRevision), "session base is not bound to R0");
  assert(sameSummarizedRevision(providerRevision, afterRevision), "session provider revision is not bound to R1");
  assert(value.freshSession?.createdState === "clean", "fresh session did not start clean");
  assert(value.freshSession?.resumedState === "dirty", "fresh session did not resume work");
  const freshBaseRevision = summarizeRevision(value.freshSession.baseRevision);
  assert(sameSummarizedRevision(freshBaseRevision, afterRevision), "fresh session is not based on R1");
  return {
    staleBlocked: true,
    blockedOperations,
    reconciled: true,
    baseRevision,
    providerRevision,
    freshSession: {
      createdState: "clean",
      resumedState: "dirty",
      baseRevision: freshBaseRevision,
    },
  };
}

function sameSummarizedRevision(left, right) {
  return left.id === right.id && left.sequence === right.sequence && left.timestamp === right.timestamp;
}

function validateReadSnapshot(snapshot) {
  requireString(snapshot.projectId, "snapshot project id");
  requireString(snapshot.projectName, "snapshot project name");
  requireString(snapshot.timeline?.id, "snapshot timeline id");
  requireString(snapshot.timeline?.name, "snapshot timeline name");
  requireFiniteNumber(snapshot.timeline?.duration, "timeline duration");
  assert(snapshot.timeline.duration >= 0, "timeline duration must be non-negative");
  validateReadRational(snapshot.timeline.durationTime, "timeline duration time");
  assertReadRationalMatches(snapshot.timeline.duration, snapshot.timeline.durationTime, "timeline duration");
  requireReadArray(snapshot.timeline.clips, "timeline clips");
  requireReadArray(snapshot.timeline.storyElements, "timeline story elements");
  requireReadArray(snapshot.timeline.markers, "timeline markers");
  requireReadArray(snapshot.timeline.captions, "timeline captions");
  requireReadArray(snapshot.media, "media references");
  summarizeRevision(snapshot.revision);

  const mediaIds = uniqueReadIds(snapshot.media, "media", (media) => {
    requireString(media.mediaId, "media id");
    requireString(media.source, `media ${media.mediaId} source`);
    if (media.duration !== undefined) {
      requireFiniteNumber(media.duration, `media ${media.mediaId} duration`);
      assert(media.duration >= 0, `media ${media.mediaId} duration must be non-negative`);
    }
    return media.mediaId;
  });
  const storyElementsById = new Map();
  uniqueReadIds(snapshot.timeline.storyElements, "story element", (element) => {
    requireString(element.id, "story element id");
    validateReadCoordinates(element, `story element ${element.id}`);
    if (element.lane !== undefined) assert(Number.isInteger(element.lane), `story element ${element.id} lane must be an integer`);
    if (element.mediaId !== undefined) assert(mediaIds.has(element.mediaId), `story element ${element.id} references missing media`);
    storyElementsById.set(element.id, element);
    return element.id;
  });
  uniqueReadIds(snapshot.timeline.markers, "marker", (marker) => {
    requireString(marker.id, "marker id");
    requireString(marker.name, `marker ${marker.id} name`);
    validateReadCoordinates(marker, `marker ${marker.id}`);
    return marker.id;
  });
  uniqueReadIds(snapshot.timeline.captions, "caption", (caption) => {
    requireString(caption.id, "caption id");
    assert(typeof caption.text === "string", `caption ${caption.id} text must be a string`);
    validateReadCoordinates(caption, `caption ${caption.id}`);
    return caption.id;
  });
  uniqueReadIds(snapshot.timeline.clips, "timeline occurrence", (clip) => {
    requireString(clip.id, "occurrence id");
    requireString(clip.name, `occurrence ${clip.id} name`);
    assert(Number.isInteger(clip.track), `occurrence ${clip.id} track must be an integer`);
    validateReadCoordinates(clip, `occurrence ${clip.id}`);
    if (clip.mediaId !== undefined) assert(mediaIds.has(clip.mediaId), `occurrence ${clip.id} references missing media`);
    const storyElement = storyElementsById.get(clip.id);
    assert(storyElement, `occurrence ${clip.id} has no storyline relationship`);
    assert(storyElement.start === clip.start && storyElement.duration === clip.duration, `occurrence ${clip.id} does not match storyline coordinates`);
    return clip.id;
  });
  return snapshot;
}

function summarizeWorkflowRevisions(value, label) {
  const before = requireString(revisionIdentity(value.before ?? value.beforeRevision), `${label} before revision`);
  const after = requireString(revisionIdentity(value.after ?? value.afterRevision), `${label} after revision`);
  const restored = requireString(revisionIdentity(value.restored ?? value.restoredRevision ?? value.undoRevision), `${label} restored revision`);
  assert(before !== after, `${label} revision did not advance`);
  return {
    before,
    after,
    restored,
  };
}

function revisionIdentity(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.id === "string") return value.id;
  return undefined;
}

function sanitizeBooleanCapabilities(value, keys) {
  const result = {};
  for (const key of keys) {
    assert(value?.[key] === true, `${key} capability is required`);
    result[key] = true;
  }
  return result;
}

function sanitizePictureInPictureProperties(value) {
  assert(value && typeof value === "object" && !Array.isArray(value), "picture-in-picture properties are missing");
  const result = {};
  if (value.start !== undefined) result.start = sanitizeRational(value.start, "picture-in-picture start");
  if (value.duration !== undefined) result.duration = sanitizeRational(value.duration, "picture-in-picture duration");
  if (value.position !== undefined) {
    assertFiniteNumber(value.position.x, "picture-in-picture position x");
    assertFiniteNumber(value.position.y, "picture-in-picture position y");
    result.position = { x: value.position.x, y: value.position.y };
  }
  if (value.scale !== undefined) {
    assertFiniteNumber(value.scale, "picture-in-picture scale");
    result.scale = value.scale;
  }
  if (value.frame !== undefined) {
    assert(value.frame && value.frame.style === "solid", "picture-in-picture frame style must be solid");
    assert(typeof value.frame.color === "string" && /^#[0-9a-f]{6}$/i.test(value.frame.color), "picture-in-picture frame color is invalid");
    assertFiniteNumber(value.frame.width, "picture-in-picture frame width");
    result.frame = { style: "solid", color: value.frame.color.toUpperCase(), width: value.frame.width };
  }
  if (value.crop !== undefined) result.crop = sanitizeCrop(value.crop);
  assert(Object.keys(result).length > 0, "picture-in-picture properties are empty");
  return result;
}

function sanitizeMaskConfiguration(value, label) {
  assert(value?.mode === "rectangle", `${label} mode must be rectangle`);
  return { mode: "rectangle", bounds: sanitizeBounds(value.bounds, `${label} bounds`) };
}

function sanitizeCrop(value) {
  assert(value && typeof value === "object", "picture-in-picture crop is missing");
  const crop = { top: value.top, right: value.right, bottom: value.bottom, left: value.left };
  for (const [key, child] of Object.entries(crop)) assertFiniteNumber(child, `picture-in-picture crop ${key}`);
  return crop;
}

function sanitizeBounds(value, label) {
  assert(value && typeof value === "object", `${label} is missing`);
  const bounds = { x: value.x, y: value.y, width: value.width, height: value.height };
  for (const [key, child] of Object.entries(bounds)) assertFiniteNumber(child, `${label} ${key}`);
  return bounds;
}

function sanitizeRational(value, label) {
  if (typeof value === "string") {
    const match = /^(\d+)\/(\d+)$/.exec(value);
    assert(match && BigInt(match[2]) > 0n, `${label} must use rational value/timescale form`);
    return value;
  }
  assert(value && /^\d+$/.test(value.value) && /^\d+$/.test(value.timescale) && BigInt(value.timescale) > 0n, `${label} must use rational value/timescale form`);
  return `${value.value}/${value.timescale}`;
}

function sanitizeRationalRange(value, label) {
  assert(value && typeof value === "object", `${label} is missing`);
  return {
    start: sanitizeRational(value.start, `${label} start`),
    duration: sanitizeRational(value.duration, `${label} duration`),
  };
}

function sanitizeNamedIdentity(value, label) {
  assert(value && typeof value === "object", `${label} is missing`);
  return {
    id: requireSafeIdentity(value.id, `${label} id`),
    name: requireString(value.name, `${label} name`),
  };
}

function sanitizeToolResultList(value) {
  assert(Array.isArray(value) && value.length > 0, "tool results are missing");
  return value.map((result) => ({
    name: requireSafeIdentity(result?.name, "tool name"),
    status: requireSafeIdentity(result?.status, "tool status"),
  }));
}

function requireSafeIdentity(value, label) {
  const result = requireString(value, label);
  assert(!result.includes("/") && !result.includes("\\") && !result.startsWith("~"), `${label} must not be path-like`);
  return result;
}

function assertFiniteNumber(value, label) {
  assert(typeof value === "number" && Number.isFinite(value), `${label} must be a finite number`);
}

function validateReadCoordinates(value, field) {
  requireFiniteNumber(value.start, `${field} start`);
  requireFiniteNumber(value.duration, `${field} duration`);
  assert(value.start >= 0, `${field} start must be non-negative`);
  assert(value.duration >= 0, `${field} duration must be non-negative`);
  validateReadRational(value.startTime, `${field} start time`);
  validateReadRational(value.durationTime, `${field} duration time`);
  assertReadRationalMatches(value.start, value.startTime, `${field} start`);
  assertReadRationalMatches(value.duration, value.durationTime, `${field} duration`);
}

function validateReadRational(value, field) {
  assert(value && /^-?\d+$/.test(value.value) && /^\d+$/.test(value.timescale), `${field} must use an integer value and positive timescale`);
  assert(BigInt(value.timescale) > 0n, `${field} must use a positive timescale`);
  const seconds = Number(value.value) / Number(value.timescale);
  assert(Number.isFinite(seconds), `${field} must represent a finite time`);
}

function assertReadRationalMatches(actual, rational, field) {
  const expected = Number(rational.value) / Number(rational.timescale);
  assert(Math.abs(actual - expected) <= Math.max(1e-9, Math.abs(actual) * 1e-12), `${field} time does not match seconds`);
}

function uniqueReadIds(values, kind, validate) {
  const ids = new Set();
  for (const value of values) {
    assert(value && typeof value === "object" && !Array.isArray(value), `${kind} must be an object`);
    const id = validate(value);
    assert(!ids.has(id), `duplicate ${kind} id ${id}`);
    ids.add(id);
  }
  return ids;
}

function requireReadArray(value, field) {
  assert(Array.isArray(value), `${field} must be an array`);
}

function sanitizeEnvironment(environment) {
  const gitCommit = requireString(environment?.gitCommit, "Git commit");
  assert(/^[0-9a-f]{40}$/i.test(gitCommit), "Git commit must be a full SHA-1");
  return {
    framekitVersion: requireString(environment?.framekitVersion, "Framekit version"),
    finalCutVersion: requireString(environment?.finalCutVersion, "Final Cut version"),
    gitCommit,
    nodeVersion: requireString(environment?.nodeVersion, "Node version"),
    platform: requireString(environment?.platform, "platform"),
    architecture: requireString(environment?.architecture, "architecture"),
    osVersion: requireString(environment?.osVersion, "OS version"),
  };
}

function sanitizeIdentity(identity) {
  return {
    name: requireString(identity.name, "editor name"),
    version: requireString(identity.version, "editor version"),
    backend: requireString(identity.backend, "editor backend"),
  };
}

function sanitizeCapabilities(capabilities) {
  const editor = pickKnown(capabilities.editor, editorCapabilityKeys);
  const analyzers = pickKnown(capabilities.analyzers, analyzerCapabilityKeys);
  assert(typeof editor.canonicalTimelineMode === "string", "canonicalTimelineMode capability must be a string");
  for (const key of editorCapabilityKeys.filter((key) => key !== "canonicalTimelineMode")) {
    if (editor[key] !== undefined) assert(typeof editor[key] === "boolean", `${key} capability must be boolean`);
  }
  for (const key of analyzerCapabilityKeys) {
    if (analyzers[key] !== undefined) assert(typeof analyzers[key] === "boolean", `${key} capability must be boolean`);
  }
  if (capabilities.editor?.semanticOperations !== undefined) {
    const operations = capabilities.editor.semanticOperations;
    assert(operations && typeof operations === "object" && !Array.isArray(operations), "semanticOperations capability must be an object");
    const safeOperations = pickKnown(operations, canonicalSemanticOperationKeys);
    for (const [key, value] of Object.entries(safeOperations)) {
      assert(typeof value === "boolean", `${key} capability must be boolean`);
    }
    editor.semanticOperations = safeOperations;
  }
  return {
    editor,
    analyzers,
  };
}

function sanitizeNativeCapabilities(capabilities) {
  assert(capabilities, "native capability payload is missing");
  const native = pickKnown(capabilities, nativeCapabilityKeys);
  for (const key of nativeCapabilityKeys) {
    if (native[key] !== undefined) assert(typeof native[key] === "boolean", `${key} native capability must be boolean`);
  }
  for (const key of ["selectionEdit", "undo", "timelineFocus"]) {
    assert(native[key] === true, `${key} native capability is required`);
  }
  return native;
}

function sanitizeToolResults(toolResults) {
  return sanitizeToolResultsFor(toolResults, requiredToolResults);
}

function sanitizeToolResultsFor(toolResults, expectedToolResults) {
  assert(Array.isArray(toolResults), "tool results are missing");
  assert(toolResults.length === expectedToolResults.length, "required tool results are incomplete");
  return toolResults.map((result, index) => {
    const [expectedName, expectedStatus] = expectedToolResults[index];
    const name = requireString(result?.name, "tool name");
    const status = requireString(result?.status, `tool ${name} status`);
    assert(name === expectedName && status === expectedStatus, `tool result ${index + 1} does not match the required headed workflow`);
    return { name, status };
  });
}

function pickKnown(value, keys) {
  const result = {};
  for (const key of keys) {
    if (value?.[key] !== undefined) result[key] = value[key];
  }
  return result;
}

function summarizeRevision(revision) {
  assert(revision, "revision is missing");
  return {
    id: requireString(revision.id, "revision id"),
    sequence: requireNonNegativeInteger(revision.sequence, "revision sequence"),
    timestamp: requireString(revision.timestamp, "revision timestamp"),
  };
}

function findTarget(snapshot, occurrenceId) {
  return snapshot.timeline?.clips?.find((clip) => clip?.id === occurrenceId);
}

function countChanges(changes) {
  return Array.isArray(changes) ? changes.length : 0;
}

function requireString(value, label) {
  assert(isNonEmptyString(value), `${label} is missing`);
  return value;
}

function requireFiniteNumber(value, label) {
  assert(typeof value === "number" && Number.isFinite(value), `${label} must be a finite number`);
  return value;
}

function requireSha256Digest(value, label) {
  assert(typeof value === "string" && /^[0-9a-f]{64}$/i.test(value), `${label} must be a 64-character SHA-256 hexadecimal string`);
  return value;
}

function requireNonNegativeInteger(value, label) {
  assert(Number.isInteger(value) && value >= 0, `${label} must be a non-negative integer`);
  return value;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assert(condition, message) {
  if (!condition) throw new Error(`FINAL_CUT_E2E_EVIDENCE_INCOMPLETE: ${message}`);
}

function invalidEvidence(label) {
  assert(false, `${label} is invalid`);
}
