import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import {
  createNativeOperationLease,
  FinalCutNativeAutomationAdapter,
  NativeFinalCutMediaImportDirectoryError,
  NativeFinalCutMediaImportError,
  NativeFinalCutPartialMutationError,
} from "@framekit/final-cut";
import { finalCutBrowserAccessibilityFixture } from "../../fixtures/final-cut-browser-accessibility.js";
import { finalCutBrowserSearchAccessibilityFixture } from "../../fixtures/final-cut-browser-search-accessibility.js";

const separator = String.fromCharCode(31);

// Fixture-only observer: values represent independently recorded observations.
const sourceDigest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const fixtureImportTarget = { libraryId: "fixture-library", eventId: "fixture-event", projectId: "fixture-project", sequenceId: "fixture-sequence", revision: "fixture-revision" };
function fixtureImportSourceObserver(paths: Record<string, string> = {}) {
  const target = fixtureImportTarget;
  return {
    captureTarget: async () => target,
    observeImportedSource: async (sourceIdentity: string) => ({
      online: true,
      sourceIdentity,
      originalSourcePath: paths[sourceIdentity] ?? "",
      target,
    }),
  };
}

function boundNativeLiveState() {
  return {
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
    },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  };
}

function serializeBrowserFixture(): string {
  const recordSeparator = String.fromCharCode(30);
  return finalCutBrowserAccessibilityFixture.media
    .filter(media => media.value.includes("Blue Steel Guitar"))
    .map((media, index) => [media.value, media.role, media.bounds, media.axIdentifier, ["root/1", "root/1/1", "root/2"][index]].join(separator) + recordSeparator)
    .join("");
}

function context(
  frontmost: boolean,
  windowName: string,
  selectedName: string,
  selectedCount: number,
  undo: boolean,
  timelineWindowAvailable = Boolean(windowName),
  timelineFocused = frontmost && timelineWindowAvailable,
  focusTarget = timelineFocused ? "timeline" : timelineWindowAvailable ? "unknown" : "none",
  focusAttempts = 0,
  undoCommand = undo ? "Undo" : "",
  targetIdentity = selectedCount === 1 && selectedName ? "test:selected-clip" : "",
): string {
  return [
    frontmost ? "true" : "false",
    windowName,
    String(selectedCount),
    selectedName,
    selectedName ? "UI element" : "",
    undo ? "true" : "false",
    "true",
    "",
    "",
    "",
    timelineWindowAvailable ? "true" : "false",
    timelineFocused ? "true" : "false",
    focusTarget,
    String(focusAttempts),
    "",
    "",
    windowName,
    "false",
    undoCommand,
    targetIdentity,
  ].join(separator);
}

function contextWithOverlay(
  frontmost: boolean,
  windowName: string,
  selectedName: string,
  selectedCount: number,
  undo: boolean,
  options: {
    timelineFocused?: boolean;
    focusTarget?: string;
    focusAttempts?: number;
    framekitWindowAvailable?: boolean;
    framekitWindowMinimized?: boolean;
    focusedWindowName?: string;
    overlayBlocked?: boolean;
  } = {},
): string {
  const values = context(
    frontmost,
    windowName,
    selectedName,
    selectedCount,
    undo,
    true,
    options.timelineFocused ?? true,
    options.focusTarget ?? (options.timelineFocused === false ? "unknown" : "timeline"),
    options.focusAttempts ?? 1,
  ).split(separator);
  values[14] = options.framekitWindowAvailable === undefined ? "false" : String(options.framekitWindowAvailable);
  values[15] = options.framekitWindowMinimized === undefined ? "false" : String(options.framekitWindowMinimized);
  values[16] = options.focusedWindowName ?? windowName;
  values[17] = options.overlayBlocked === undefined ? "false" : String(options.overlayBlocked);
  return values.join(separator);
}

function contextWithFocus(
  frontmost: boolean,
  windowName: string,
  selectedName: string,
  selectedCount: number,
  undo: boolean,
  options: {
    timelineFocused?: boolean;
    focusTarget?: string;
    focusAttempts?: number;
    focusedName?: string;
    focusedRole?: string;
    focusedDescription?: string;
    focusedWindowName?: string;
  } = {},
): string {
  const values = context(
    frontmost,
    windowName,
    selectedName,
    selectedCount,
    undo,
    true,
    options.timelineFocused ?? true,
    options.focusTarget ?? "timeline",
    options.focusAttempts ?? 1,
  ).split(separator);
  values[7] = options.focusedName ?? "Timeline";
  values[8] = options.focusedRole ?? "AXLayoutArea";
  values[9] = options.focusedDescription ?? "Timeline";
  values[16] = options.focusedWindowName ?? windowName;
  return values.join(separator);
}

test("native Final Cut adapter edits the active selection and uses native undo", async () => {
  let clock = 0;
  const scripts: string[] = [];
  const contextOutputs = [
    context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, "Undo Existing Change"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename"),
    context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, "Undo Existing Change"),
  ];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      scripts.push(script);
      return script.includes("entire contents") || script.includes("timelineWindowAvailable") ? contextOutputs.shift()! : "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(result.verification.verified, true);
  assert.equal(result.verification.level, "selection-observed");
  assert.equal(result.before.target.name, "Interview");
  assert.equal(result.after.target.name, "Interview Clean");
  assert.match(result.command, /Apply Custom Name/);
  assert.equal(scripts.some((script) => script.includes("Apply Custom Name")), true);
  assert.equal(scripts.some((script) => script.includes("timelineWindowAvailable")), true);
  assert.equal(scripts.some((script) => script.includes("Apply Custom Name") && script.includes("tell application \"Final Cut Pro\" to activate")), false);
  assert.equal(scripts.some((script) => script.includes("focused text field")), false);
  assert.equal(scripts.some((script) => script.includes("findInspectorNameField") && script.includes('attribute "AXValue"')), true);

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.context.target.name, "Interview");
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Rename" of menu "Edit"')), true);
  assert.equal(scripts.filter((script) => script.includes("timelineWindowAvailable")).length >= 4, true);
  assert.ok(clock >= 5_000, "the simulated revision polling still reaches its deadline");
});

test("headed clip rename uses Final Cut's native Rename Clip action and Unicode input", async () => {
  const nativeMouseSources: string[] = [];
  const contextOutputs = [
    context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, "Undo Existing Change"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename Clip"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename Clip"),
  ];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => script.includes("entire contents") || script.includes("timelineWindowAvailable")
      ? contextOutputs.shift()!
      : "",
    nativeMouseExecutor: async (source) => {
      nativeMouseSources.push(source);
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });

  assert.equal(result.verification.verified, true);
  assert.equal(result.after.target.name, "Interview Clean");
  assert.equal(nativeMouseSources.length, 1);
  assert.match(nativeMouseSources[0]!, /kAXShowMenuAction/);
  assert.match(nativeMouseSources[0]!, /text\(element, "AXTitle"\).*"Rename Clip"/s);
  assert.match(nativeMouseSources[0]!, /keyboardSetUnicodeString/);
  assert.doesNotMatch(nativeMouseSources[0]!, /metadata inspector/);
});

test("native Final Cut adapter allows the first edit to establish operation Undo", async () => {
  let clock = 0;
  let renamed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) renamed = true;
      if (script.includes('click menu item "Undo Rename"')) renamed = false;
      return script.includes("timelineWindowAvailable")
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, renamed, true, true, "timeline", 1, renamed ? "Undo Rename" : "")
        : "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(result.undoAvailable, true);
  assert.equal(result.undoCommand, "Undo Rename");
  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.context.target.name, "Interview");
  assert.ok(clock >= 5_000, "the simulated revision polling still reaches its deadline");
});

test("native Final Cut adapter trims a selected clip to an exact canonical range", async () => {
  const scripts: string[] = [];
  let playhead = "0";
  let revision = 1;
  let trimmed = false;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "4", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "4", timescale: "1" },
    },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    sleep: async () => {},
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:03:00")) playhead = "3";
      if (script.includes('click menu item "Trim End"')) {
        trimmed = true;
        revision = 2;
      }
      if (script.includes('click menu item "Undo Trim End"')) {
        trimmed = false;
        revision = 3;
      }
      if (script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, trimmed ? "Undo Trim End" : "Undo");
      }
      return "";
    },
  });

  const result = await adapter.trimSelectedClipToRange({
    start: { value: "0", timescale: "1" },
    end: { value: "3", timescale: "1" },
  });

  assert.equal(result.verification.verified, true);
  assert.equal(result.command, "Trim > Trim End");
  assert.equal(scripts.some((script) => script.includes("00:00:03:00")), true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Trim End" of menu "Trim"')), true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Trim Start"')), false);

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Trim End" of menu "Edit"')), true);
});

test("native Final Cut adapter adds markers through the Markers submenu and undoes them", async () => {
  const scripts: string[] = [];
  let markerAdded = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('click menu item "Add Marker"')) markerAdded = true;
      if (script.includes('click menu item "Undo Add Marker"')) markerAdded = false;
      if (script.includes("entire contents") || script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, markerAdded ? "Undo Add Marker" : "Undo");
      }
      return "";
    },
  });

  const result = await adapter.edit({ type: "add-marker-at-playhead", name: "Review" });
  assert.equal(result.command, "Mark > Markers > Add Marker");
  assert.equal(result.verification.verified, true);
  assert.equal(result.undoCommand, "Undo Add Marker");
  assert.equal(scripts.some((script) => script.includes('click menu item "Add Marker" of menu 1 of menu item "Markers" of menu "Mark" of menu bar 1')), true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Marker" of menu "Mark"')), false);

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Add Marker" of menu "Edit"')), true);
});

test("native Final Cut adapter positions and ranges a canonical marker", async () => {
  const scripts: string[] = [];
  let playhead = 0;
  let pendingPlayhead: number | undefined;
  let markerAdded = false;
  const liveState = async () => {
    if (pendingPlayhead !== undefined) {
      playhead = pendingPlayhead;
      pendingPlayhead = undefined;
    }
    const position = { value: String(Math.round(playhead * 24)), timescale: "24" };
    return {
      project: { id: "project-1", name: "Edit" },
      sequence: {
        id: "sequence-1",
        name: "Edit",
        startTime: { value: "0", timescale: "24" },
        duration: { value: "96", timescale: "24" },
        frameDuration: { value: "1", timescale: "24" },
      },
      playheadTime: position,
      sequenceTimeRange: {
        start: { value: "0", timescale: "24" },
        duration: { value: "96", timescale: "24" },
      },
      revision: { id: `rev-${playhead}-${markerAdded}`, sequence: 1, timestamp: new Date(0).toISOString() },
    };
  };
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:01:00")) pendingPlayhead = 1;
      if (script.includes("00:00:01:12")) pendingPlayhead = 1.5;
      if (script.includes('click menu item "Add Marker"')) markerAdded = true;
      if (script.includes("entire contents") || script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, markerAdded ? "Undo Add Marker" : "Undo");
      }
      return "";
    },
  });

  const result = await adapter.addMarkerAtTime({
    start: { value: "24", timescale: "24" },
    duration: { value: "12", timescale: "24" },
    name: "Review",
  });

  assert.equal(result.verification.verified, true);
  assert.equal(scripts.some((script) => script.includes('keystroke "i"')), true);
  assert.equal(scripts.some((script) => script.includes('keystroke "o"')), true);
  assert.equal(scripts.some((script) => script.includes("00:00:01:00")), true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Add Marker" of menu 1 of menu item "Markers"')), true);
});

test("native Final Cut adapter previews and inserts a title at the playhead with text and placement verification", async () => {
  const scripts: string[] = [];
  let revision = 1;
  let playhead = "5";
  let pendingPlayhead: string | undefined;
  let playheadPolls = 0;
  let titleAdded = false;
  const liveState = async () => {
    if (pendingPlayhead) {
      if (playheadPolls > 0) {
        playhead = pendingPlayhead;
        pendingPlayhead = undefined;
      } else {
        playheadPolls += 1;
      }
    }
    return {
      project: { id: "project-1", name: "Edit" },
      sequence: {
        id: "sequence-1",
        name: "Edit",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      playheadTime: { value: playhead, timescale: "1" },
      sequenceTimeRange: {
        start: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
      },
      revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
    };
  };
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    sleep: async () => {},
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:05:00")) {
        pendingPlayhead = "5";
        playheadPolls = 0;
      }
      if (script.includes("00:00:08:00")) {
        pendingPlayhead = "8";
        playheadPolls = 0;
      }
      if (script.includes('keystroke "i"')) assert.equal(playhead, "5");
      if (script.includes('keystroke "o"')) assert.equal(playhead, "8");
      if (script.includes("Framekit Native Title")) {
        titleAdded = true;
        revision = 2;
      }
      if (script.includes('click menu item "Undo Native Title"')) {
        titleAdded = false;
        revision = 3;
      }
      if (script.includes("timelineWindowAvailable")) {
        return context(
          true,
          "Final Cut Pro",
          titleAdded ? "Lower Third" : "",
          titleAdded ? 1 : 0,
          titleAdded,
          true,
          true,
          "timeline",
          1,
          titleAdded ? "Undo Native Title" : "",
        );
      }
      return "";
    },
  });

  const preview = await adapter.previewTitleAdd({
    asset: {
      id: "final-cut:title:fcp://title/lower-third",
      kind: "title",
      name: "Lower Third",
      vendor: "Final Cut Pro",
      metadata: {
        identity: "fcp://title/lower-third",
        provider: "final-cut-accessibility",
        source: "final-cut-titles-browser",
      },
    },
    text: "Framekit Native Title",
    duration: { value: "3", timescale: "1" },
  });

  assert.equal(preview.target, "playhead");
  assert.deepEqual(preview.start, { value: "5", timescale: "1" });
  assert.deepEqual(preview.end, { value: "8", timescale: "1" });

  const result = await adapter.executeTitleAdd(preview.previewToken);
  assert.equal(result.verification.verified, true);
  assert.deepEqual(result.duration, { value: "3", timescale: "1" });
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(scripts.some((script) => script.includes("click at {(item 1 of mainOrigin) + 104, (item 2 of mainOrigin) + 53}")), true);
  assert.equal(scripts.some((script) => script.includes('set value of attribute "AXFocused" of titleSearchField to true')), true);
  assert.equal(scripts.some((script) => script.includes("set titleY") && script.includes("* 0.74")), true);
  assert.equal(scripts.some((script) => script.includes("(item 1 of mainSize) - 385")), true);
  assert.equal(scripts.some((script) => script.includes("(item 1 of mainSize) - 215")), true);
  assert.equal(scripts.some((script) => script.includes("Lower Third")), true);
  assert.equal(scripts.some((script) => script.includes("fcp://title/lower-third")), true);
  assert.equal(scripts.some((script) => script.includes("Framekit Native Title")), true);
  assert.equal(scripts.some((script) => script.includes('keystroke "i"')), true);
  assert.equal(scripts.some((script) => script.includes('keystroke "o"')), true);
  assert.equal(scripts.some((script) => script.includes('keystroke "q"')), true);
  assert.equal(scripts.some((script) => script.includes("FINAL_CUT_NATIVE_TITLE_ASSET_AMBIGUOUS")), true);

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Native Title" of menu "Edit"')), true);
});

test("native Final Cut adapter places PIP with transform readback and undo", async () => {
  let revision = 1;
  let playhead = "0";
  let pipAdded = false;
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
    },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    sleep: async () => {},
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set searchQuery to "Anchor"')) {
        return `Anchor${separator}AXBrowserMedia${separator}browser-anchor${separator}media-anchor${String.fromCharCode(30)}`;
      }
      if (script.includes('set searchQuery to "Guest"')) {
        return `Guest${separator}AXBrowserMedia${separator}browser-guest${separator}media-guest${String.fromCharCode(30)}`;
      }
      if (script.includes("collectTimelineClipMatches")) {
        return pipAdded
          ? `Guest${separator}AXRow${separator}media-guest${separator}800${separator}2/1${separator}4/1${separator}pip-occurrence${String.fromCharCode(30)}`
          : `Anchor${separator}AXRow${separator}media-anchor${separator}800${separator}0/1${separator}10/1${separator}anchor-occurrence${String.fromCharCode(30)}`;
      }
      if (script.includes("00:00:02:00")) playhead = "2";
      if (script.includes("00:00:06:00")) playhead = "6";
      if (script.includes('keystroke "q"')) {
        pipAdded = true;
        revision = 2;
      }
      if (script.includes('click menu item "Undo Native Picture-in-Picture"')) {
        pipAdded = false;
        revision = 3;
      }
      if (script.includes("FRAMEKIT_NATIVE_PIP_READBACK")) {
        return ["320", "-180", "35", "solid", "#FFFFFF", "8", "0.1", "0.05", "0.1", "0.05"].join(separator);
      }
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", pipAdded ? "Guest" : "Anchor", 1, true, true, true, "timeline", 1, pipAdded ? "Undo Native Picture-in-Picture" : "Undo", pipAdded ? "pip-occurrence" : "anchor-occurrence")
        : "";
    },
  });

  const [anchorMedia] = await adapter.searchMedia("Anchor");
  const anchorOccurrences = await adapter.locateOccurrence(anchorMedia.handle);
  const anchor = anchorOccurrences.occurrences[0];
  assert.ok(anchor);
  const [guestMedia] = await adapter.searchMedia("Guest");
  await adapter.selectMedia(guestMedia.handle);

  const preview = await adapter.previewPictureInPicture({
    mediaHandle: guestMedia.handle,
    anchorOccurrenceHandle: anchor.handle,
    start: { value: "2", timescale: "1" },
    duration: { value: "4", timescale: "1" },
    position: { x: 320, y: -180 },
    scale: 0.35,
    crop: { top: 0.1, right: 0.05, bottom: 0.1, left: 0.05 },
    frame: { style: "solid", color: "#ffffff", width: 8 },
  });
  assert.deepEqual(preview.start, { value: "2", timescale: "1" });
  assert.deepEqual(preview.end, { value: "6", timescale: "1" });
  assert.equal(preview.anchorOccurrence.handle, anchor.handle);

  const result = await adapter.executePictureInPicture(preview.previewToken);
  assert.equal(result.verification.verified, true);
  assert.deepEqual(result.observed.position, { x: 320, y: -180 });
  assert.equal(result.observed.scale, 0.35);
  assert.deepEqual(result.observed.frame, { style: "solid", color: "#FFFFFF", width: 8 });
  assert.deepEqual(result.observed.crop, { top: 0.1, right: 0.05, bottom: 0.1, left: 0.05 });
  assert.equal(result.occurrence.identity, "pip-occurrence");
  assert.equal(result.occurrence.start, "2/1");
  assert.equal(result.occurrence.duration, "4/1");
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(scripts.some((script) => script.includes('keystroke "q"')), true);
  assert.equal(scripts.some((script) => script.includes("FRAMEKIT_NATIVE_PIP_READBACK")), true);
  assert.equal(scripts.some((script) => script.includes("set value of positionXField")), true);
  const transformScript = scripts.find((script) => script.includes("set value of positionXField"));
  const readbackScript = scripts.find((script) => script.includes("FRAMEKIT_NATIVE_PIP_READBACK"));
  assert.ok(transformScript);
  assert.ok(readbackScript);
  assert.ok(transformScript.indexOf("on findInspectorField") < transformScript.indexOf('tell application "System Events"'));
  assert.ok(readbackScript.indexOf("on readInspectorField") < readbackScript.indexOf('tell application "System Events"'));

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Native Picture-in-Picture" of menu "Edit"')), true);
});

test("native PIP rolls back when transform fails after connect", async () => {
  let revision = 1;
  let playhead = "0";
  let pipAdded = false;
  let undoCalls = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
    },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    sleep: async () => {},
    executor: async (script) => {
      if (script.includes('set searchQuery to "Anchor"')) {
        return `Anchor${separator}AXBrowserMedia${separator}browser-anchor${separator}media-anchor${String.fromCharCode(30)}`;
      }
      if (script.includes('set searchQuery to "Guest"')) {
        return `Guest${separator}AXBrowserMedia${separator}browser-guest${separator}media-guest${String.fromCharCode(30)}`;
      }
      if (script.includes("collectTimelineClipMatches")) {
        return pipAdded
          ? `Guest${separator}AXRow${separator}media-guest${separator}800${separator}2/1${separator}4/1${separator}pip-occurrence${String.fromCharCode(30)}`
          : `Anchor${separator}AXRow${separator}media-anchor${separator}800${separator}0/1${separator}10/1${separator}anchor-occurrence${String.fromCharCode(30)}`;
      }
      if (script.includes("00:00:02:00")) playhead = "2";
      if (script.includes("00:00:06:00")) playhead = "6";
      if (script.includes('keystroke "q"')) {
        pipAdded = true;
        revision = 2;
      }
      if (script.includes("set value of positionXField")) {
        throw new Error("FINAL_CUT_NATIVE_PICTURE_IN_PICTURE_TRANSFORM_UNAVAILABLE: Inspector transform failed");
      }
      if (script.includes('click menu item "Undo Native Picture-in-Picture"')) {
        undoCalls += 1;
        pipAdded = false;
        revision = 3;
      }
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", pipAdded ? "Guest" : "Anchor", 1, true, true, true, "timeline", 1, pipAdded ? "Undo Native Picture-in-Picture" : "Undo", pipAdded ? "pip-occurrence" : "anchor-occurrence")
        : "";
    },
  });

  const [anchorMedia] = await adapter.searchMedia("Anchor");
  const anchorOccurrences = await adapter.locateOccurrence(anchorMedia.handle);
  const anchor = anchorOccurrences.occurrences[0];
  assert.ok(anchor);
  const [guestMedia] = await adapter.searchMedia("Guest");
  await adapter.selectMedia(guestMedia.handle);
  const preview = await adapter.previewPictureInPicture({
    mediaHandle: guestMedia.handle,
    anchorOccurrenceHandle: anchor.handle,
    start: { value: "2", timescale: "1" },
    duration: { value: "4", timescale: "1" },
    position: { x: 320, y: -180 },
    scale: 0.35,
  });

  await assert.rejects(
    adapter.executePictureInPicture(preview.previewToken),
    /picture-in-picture placement was rolled back/,
  );
  assert.equal(pipAdded, false);
  assert.equal(undoCalls, 1);
  assert.equal(revision, 3);
});

test("native PIP rejects a same-name anchor with a different identity", async () => {
  let playhead = "0";
  let connected = false;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
    },
    revision: { id: connected ? "rev-2" : "rev-1", sequence: connected ? 2 : 1, timestamp: new Date(1).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    sleep: async () => {},
    executor: async (script) => {
      if (script.includes('set searchQuery to "Anchor"')) {
        return `Anchor${separator}AXBrowserMedia${separator}browser-anchor${separator}media-anchor${String.fromCharCode(30)}`;
      }
      if (script.includes('set searchQuery to "Guest"')) {
        return `Guest${separator}AXBrowserMedia${separator}browser-guest${separator}media-guest${String.fromCharCode(30)}`;
      }
      if (script.includes("collectTimelineClipMatches")) {
        return `Anchor${separator}AXRow${separator}media-anchor${separator}800${separator}0/1${separator}10/1${separator}anchor-occurrence${String.fromCharCode(30)}`;
      }
      if (script.includes("00:00:02:00")) playhead = "2";
      if (script.includes("00:00:06:00")) playhead = "6";
      if (script.includes('keystroke "q"')) connected = true;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Anchor", 1, true, true, true, "timeline", 1, "Undo", "different-anchor")
        : "";
    },
  });

  const [anchorMedia] = await adapter.searchMedia("Anchor");
  const anchorOccurrences = await adapter.locateOccurrence(anchorMedia.handle);
  const anchor = anchorOccurrences.occurrences[0];
  assert.ok(anchor);
  const [guestMedia] = await adapter.searchMedia("Guest");
  await adapter.selectMedia(guestMedia.handle);
  const preview = await adapter.previewPictureInPicture({
    mediaHandle: guestMedia.handle,
    anchorOccurrenceHandle: anchor.handle,
    start: { value: "2", timescale: "1" },
    duration: { value: "4", timescale: "1" },
    position: { x: 320, y: -180 },
    scale: 0.35,
  });

  await assert.rejects(
    adapter.executePictureInPicture(preview.previewToken),
    /selected timeline occurrence does not match the requested anchor/,
  );
  assert.equal(connected, false);
});

test("native title placement rejects filesystem assets before UI access", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true });

  await assert.rejects(
    adapter.previewTitleAdd({
      asset: {
        id: "filesystem:title:/Motion Templates.localized/Titles.localized/Lower Third.moti",
        kind: "title",
        name: "Lower Third",
        vendor: "Framekit Fixture",
        metadata: { provider: "filesystem-motion-template" },
      },
      text: "Filesystem Title",
      duration: { value: "3", timescale: "1" },
    }),
    /TITLE_ASSET_NATIVE_ID_REQUIRED/,
  );
});

test("native title previews bind explicit selected ranges and reject incompatible or out-of-bounds assets", async () => {
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "5", timescale: "1" },
    sequenceTimeRange: {
      start: { value: "0", timescale: "1" },
      duration: { value: "20", timescale: "1" },
    },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(1).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? context(true, "Final Cut Pro", "", 0, true)
      : "",
  });
  const title = {
    id: "final-cut:title:fcp://title/lower-third",
    kind: "title" as const,
    name: "Lower Third",
    vendor: "Framekit Fixture",
    metadata: { identity: "fcp://title/lower-third", provider: "final-cut-accessibility" },
  };

  const preview = await adapter.previewTitleAdd({
    asset: title,
    text: "Selected Range",
    start: { value: "4", timescale: "1" },
    duration: { value: "2", timescale: "1" },
  });
  assert.equal(preview.target, "selected-range");
  assert.deepEqual(preview.start, { value: "4", timescale: "1" });
  assert.deepEqual(preview.end, { value: "6", timescale: "1" });

  await assert.rejects(
    adapter.previewTitleAdd({
      asset: { ...title, kind: "effect" },
      text: "Wrong kind",
      duration: { value: "1", timescale: "1" },
    }),
    /TITLE_ASSET_INCOMPATIBLE/,
  );
  await assert.rejects(
    adapter.previewTitleAdd({
      asset: title,
      text: "Outside sequence",
      start: { value: "19", timescale: "1" },
      duration: { value: "2", timescale: "1" },
    }),
    /FINAL_CUT_NATIVE_TITLE_RANGE_OUT_OF_BOUNDS/,
  );
  await assert.rejects(
    adapter.previewTitleAdd({ asset: title, text: "   ", duration: { value: "1", timescale: "1" } }),
    /INVALID_OPERATION/,
  );
  await assert.rejects(
    adapter.previewTitleAdd({ asset: title, text: "Zero duration", duration: { value: "0", timescale: "1" } }),
    /INVALID_OPERATION/,
  );
  await assert.rejects(
    adapter.previewTitleAdd({ asset: title, text: "Sub-frame", duration: { value: "1", timescale: "1000" } }),
    /INVALID_OPERATION/,
  );
  await assert.rejects(
    adapter.previewTitleAdd({ asset: title, text: "Misaligned start", start: { value: "1", timescale: "1000" }, duration: { value: "1", timescale: "24" } }),
    /INVALID_OPERATION/,
  );
});

test("native Final Cut Undo recovers when frontmost is lost after preflight", async () => {
  let clock = 0;
  let preflightCalls = 0;
  let undoCalls = 0;
  let renamed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async milliseconds => { clock += milliseconds; },
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("on selectedTimelineOccurrenceIndex")) {
        return context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo" : "Undo Existing Change");
      }
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo" : "Undo Existing Change");
      }
      if (script.includes("Apply Custom Name")) {
        renamed = true;
      } else if (script.includes('click menu item "Undo" of menu "Edit"')) {
        undoCalls += 1;
        if (undoCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
        renamed = false;
      }
      return "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.context.target.name, "Interview");
  assert.equal(undoCalls, 2);
  assert.equal(preflightCalls >= 5, true);
  assert.ok(clock >= 5_000, "the simulated revision polling still reaches its deadline");
});

test("native range undo uses Final Cut's Undo Delete Range command and restores duration", async () => {
  let revision = 1;
  let duration = "20";
  let playhead = "0";
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:10:00")) playhead = "10";
      if (script.includes("00:00:15:00")) playhead = "15";
      if (script.includes("key code 51")) {
        duration = "15";
        revision = 2;
      }
      if (script.includes('click menu item "Undo Delete Range"')) {
        duration = "20";
        revision = 3;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, duration === "15" ? "Undo Delete Range" : "Undo Existing Change")
        : "";
    },
  });

  const preview = await adapter.previewDeleteRange({ start: { value: "10", timescale: "1" }, end: { value: "15", timescale: "1" } });
  const result = await adapter.executeDeleteRange(preview.previewToken);
  assert.equal(result.undoAvailable, true);
  assert.equal(result.undoCommand, "Undo Delete Range");
  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.deepEqual((await liveState()).sequence.duration, { value: "20", timescale: "1" });
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Delete Range" of menu "Edit"')), true);
  assert.equal(scripts.some((script) => script.includes('menu items of menu "Edit" of menu bar 1')), true);
});

test("native range mutation establishes operation Undo after the first command", async () => {
  let revision = 1;
  let duration = "20";
  let playhead = "0";
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("00:00:10:00")) playhead = "10";
      if (script.includes("00:00:15:00")) playhead = "15";
      if (script.includes("key code 51")) {
        duration = "15";
        revision = 2;
      }
      if (script.includes('click menu item "Undo Delete Range"')) {
        duration = "20";
        revision = 3;
      }
      const operationUndoAvailable = duration === "15";
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, operationUndoAvailable, true, true, "timeline", 1, operationUndoAvailable ? "Undo Delete Range" : "")
        : "";
    },
  });

  const preview = await adapter.previewDeleteRange({ start: { value: "10", timescale: "1" }, end: { value: "15", timescale: "1" } });
  const result = await adapter.executeDeleteRange(preview.previewToken);
  assert.equal(result.undoAvailable, true);
  assert.equal(result.undoCommand, "Undo Delete Range");
  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.deepEqual((await liveState()).sequence.duration, { value: "20", timescale: "1" });
});

test("native Blade undo requires canonical restoration even when revision advances", async () => {
  const recordSeparator = String.fromCharCode(30);
  const scripts: string[] = [];
  let bladed = false;
  let revision = 1;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      ...boundNativeLiveState(),
      revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
    }),
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('click menu item "Blade" of menu "Trim"')) {
        bladed = true;
        revision = 2;
      } else if (script.includes('click menu item "Undo Blade" of menu "Edit"')) {
        bladed = false;
        revision = 3;
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) {
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
      }
      if (script.includes("collectTimelineClipMatches")) {
        return `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}10/1${recordSeparator}Interview${separator}AXRow${separator}media-source-1${separator}1120${separator}10/1${separator}10/1${recordSeparator}`;
      }
      return "";
    },
  });
  const media = { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" };
  const occurrence = { handle: "occurrence-1", mediaHandle: media.handle, name: media.name, nativeIdentity: "test:selected-clip" };
  (adapter as unknown as { mediaHandles: Map<string, unknown>; occurrenceHandles: Map<string, unknown> }).mediaHandles.set(media.handle, media);
  (adapter as unknown as { mediaHandles: Map<string, unknown>; occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
  const preview = await adapter.previewBlade(occurrence.handle);
  const result = await adapter.executeBlade(preview.previewToken);
  assert.equal(result.undoCommand, "Undo Blade");
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED:.*canonical.*recovery/i);
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN/);
  assert.equal(scripts.filter((script) => script.includes('click menu item "Undo Blade" of menu "Edit"')).length, 1);
});

test("native Blade passes the Browser identity to its post-command scan", async () => {
  let bladed = false;
  const current = boundNativeLiveState();
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => structuredClone(current),
    executor: async (script) => {
      if (script.includes('click menu item "Blade" of menu "Trim"')) {
        bladed = true;
        current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
      if (script.includes("collectTimelineClipMatches")) {
        if (!script.includes('set sourceIdentity to "browser-source"')) throw new Error("FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: timeline lookup requires a shared source-media identifier");
        return `Interview${separator}AXRow${separator}${separator}800${separator}0/1${separator}10/1${String.fromCharCode(30)}Interview${separator}AXRow${separator}${separator}900${separator}10/1${separator}10/1${String.fromCharCode(30)}`;
      }
      return "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  const state = adapter as unknown as { occurrenceHandles: Map<string, unknown>; mediaHandles: Map<string, unknown> };
  state.occurrenceHandles.set(occurrence.handle, occurrence);
  state.mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
  const preview = await adapter.previewBlade(occurrence.handle);
  const result = await adapter.executeBlade(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.match(result.verification.detail, /source.*unverified/i);
  assert.match(result.verification.detail, /do not retry.*recovery/i);
});

test("native Blade rejects missing Browser identity before dispatch", async () => {
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes('click menu item "Blade"')) bladeCalls++;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "Interview", 1, true) : "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
  const preview = await adapter.previewBlade(occurrence.handle);
  await assert.rejects(adapter.executeBlade(preview.previewToken), /FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE/);
  assert.equal(bladeCalls, 0);
});

test("native Blade rejects a changed Browser identity after preview", async () => {
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes('click menu item "Blade"')) bladeCalls++;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "Interview", 1, true) : "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  const state = adapter as unknown as { occurrenceHandles: Map<string, unknown>; mediaHandles: Map<string, unknown> };
  state.occurrenceHandles.set(occurrence.handle, occurrence);
  state.mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
  const preview = await adapter.previewBlade(occurrence.handle);
  state.mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "different-source" });
  await assert.rejects(adapter.executeBlade(preview.previewToken), /FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE/);
  assert.equal(bladeCalls, 0);
});

test("native Blade reports recovery required when post-dispatch readback fails", async () => {
  for (const mode of ["scan-error", "incomplete-result"] as const) {
    let bladeCalls = 0;
    let bladed = false;
    const current = boundNativeLiveState();
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => structuredClone(current),
      executor: async (script) => {
        if (script.includes('click menu item "Blade" of menu "Trim"')) {
          bladeCalls++;
          bladed = true;
          current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
        }
        if (script.includes('set frontWindow to window "Final Cut Pro"')) {
          return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
        }
        if (script.includes("collectTimelineClipMatches")) {
          if (mode === "scan-error") throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_SCAN_INCOMPLETE: inaccessible node");
          return `Interview${separator}AXRow${separator}${separator}800${separator}0/1${separator}10/1${String.fromCharCode(30)}`;
        }
        return "";
      },
    });
    const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
    const state = adapter as unknown as { occurrenceHandles: Map<string, unknown>; mediaHandles: Map<string, unknown> };
    state.occurrenceHandles.set(occurrence.handle, occurrence);
    state.mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
    const preview = await adapter.previewBlade(occurrence.handle);
    await assert.rejects(adapter.executeBlade(preview.previewToken), /BLADE_OUTCOME_UNCERTAIN.*do not retry.*(?:SCAN_INCOMPLETE|VERIFICATION_FAILED)/, mode);
    assert.equal(bladeCalls, 1, mode);
    await assert.rejects(adapter.executeBlade(preview.previewToken), /PREVIEW_STALE/, mode);
  }
});

test("native Blade preserves structured recovery details when Undo is unbound", async () => {
  const current = boundNativeLiveState();
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => structuredClone(current),
    executor: async (script) => {
      if (script.includes('click menu item "Blade" of menu "Trim"')) current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo Existing Change");
      if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}${separator}800${separator}0/1${separator}10/1${String.fromCharCode(30)}Interview${separator}AXRow${separator}${separator}900${separator}10/1${separator}10/1${String.fromCharCode(30)}`;
      return "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  const state = adapter as unknown as { occurrenceHandles: Map<string, unknown>; mediaHandles: Map<string, unknown> };
  state.occurrenceHandles.set(occurrence.handle, occurrence);
  state.mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
  const preview = await adapter.previewBlade(occurrence.handle);
  await assert.rejects(adapter.executeBlade(preview.previewToken), (error: unknown) => {
    assert.ok(error instanceof NativeFinalCutPartialMutationError);
    assert.equal(error.details.safeToRetry, false);
    assert.ok(error.details.operationId);
    return true;
  });
});

test("native Blade Undo rejects another project or sequence before dispatch", async () => {
  for (const change of ["project", "sequence"] as const) {
    let bladed = false;
    let undoCalls = 0;
    const current = boundNativeLiveState();
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => structuredClone(current),
      executor: async (script) => {
        if (script.includes('click menu item "Blade" of menu "Trim"')) {
          bladed = true;
          current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
        }
        if (script.includes('click menu item "Undo Blade"')) undoCalls++;
        if (script.includes('set frontWindow to window "Final Cut Pro"')) {
          return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
        }
        if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}source${separator}800${separator}0/1${separator}10/1${String.fromCharCode(30)}Interview${separator}AXRow${separator}source${separator}900${separator}10/1${separator}10/1${String.fromCharCode(30)}`;
        return "";
      },
    });
    const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
    (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
    (adapter as unknown as { mediaHandles: Map<string, unknown> }).mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
    const preview = await adapter.previewBlade(occurrence.handle);
    const result = await adapter.executeBlade(preview.previewToken);
    if (change === "project") current.project.id = "other-project";
    else current.sequence.id = "other-sequence";
    await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_TARGET_CHANGED/, change);
    assert.equal(undoCalls, 0, change);
  }
});

test("native Blade Undo is never replayed after an uncertain dispatch", async () => {
  let bladed = false;
  let undoCalls = 0;
  const current = boundNativeLiveState();
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => structuredClone(current),
    executor: async (script) => {
      if (script.includes('click menu item "Blade" of menu "Trim"')) {
        bladed = true;
        current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
      }
      if (script.includes('click menu item "Undo Blade"')) {
        undoCalls++;
        throw new Error("execution error: Final Cut is not frontmost (-1719)");
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) {
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
      }
      if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}source${separator}800${separator}0/1${separator}10/1${String.fromCharCode(30)}Interview${separator}AXRow${separator}source${separator}900${separator}10/1${separator}10/1${String.fromCharCode(30)}`;
      return "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
    (adapter as unknown as { mediaHandles: Map<string, unknown> }).mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
  const preview = await adapter.previewBlade(occurrence.handle);
  const result = await adapter.executeBlade(preview.previewToken);
  await assert.rejects(adapter.undo(result.operationId), /UNDO_OUTCOME_UNCERTAIN.*-1719/);
  assert.equal(undoCalls, 1);
  await assert.rejects(adapter.undo(result.operationId), /UNDO_OUTCOME_UNCERTAIN/);
  assert.equal(undoCalls, 1);
});

test("native edit fails closed when operation Undo is unavailable after mutation", async () => {
  let renamed = false;
  let failure: unknown;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) renamed = true;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, false)
        : "";
    },
  });
  await assert.rejects(adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" }), (error: unknown) => {
    failure = error;
    return error instanceof NativeFinalCutPartialMutationError
      && error.details.cause.code === "FINAL_CUT_NATIVE_UNDO_UNAVAILABLE"
      && error.details.mutationApplied === true
      && error.details.safeToRetry === false;
  });
  assert.equal(renamed, true);
  assert.ok(failure instanceof NativeFinalCutPartialMutationError);
  assert.match(failure.message, /operationId=native-op-/);
  await assert.rejects(adapter.undo(failure.details.operationId), /FINAL_CUT_NATIVE_UNDO_UNAVAILABLE/);
});

test("native edit rejects a pre-existing Undo command that remains unchanged after mutation", async () => {
  let renamed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) renamed = true;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 1, "Undo")
        : "";
    },
  });

  await assert.rejects(adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" }), (error: unknown) => (
    error instanceof NativeFinalCutPartialMutationError
      && error.details.cause.code === "FINAL_CUT_NATIVE_UNDO_UNBOUND"
      && error.details.evidence.beforeUndoCommand === "Undo"
      && error.details.evidence.afterUndoCommand === "Undo"
  ));
  assert.equal(renamed, true);
});

test("native Undo rejects an operation after the timeline revision changes", async () => {
  let revision = 1;
  let renamed = false;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) {
        renamed = true;
        revision = 2;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 1, renamed ? "Undo Rename" : "Undo Existing Change")
        : "";
    },
  });
  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  revision = 3;
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_STALE/);
});

test("native Undo rejects when Final Cut changes the current Undo command", async () => {
  let undoCommand = "Undo Existing Change";
  let renamed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) {
        renamed = true;
        undoCommand = "Undo Rename";
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 1, undoCommand)
        : "";
    },
  });
  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  undoCommand = "Undo Delete Range";
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_COMMAND_CHANGED/);
});

test("native Undo reports failed restoration when Final Cut exposes no new revision or consumed Undo command", async () => {
  let clock = 0;
  let revision = 1;
  let renamed = false;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    liveState,
    executor: async (script) => {
      if (script.includes("Apply Custom Name")) {
        renamed = true;
        revision = 2;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 1, renamed ? "Undo Rename" : "Undo Existing Change")
        : "";
    },
  });
  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED/);
});

test("native Undo accepts a metadata rename when Final Cut consumes Undo without a live revision", async () => {
  let clock = 0;
  let renamed = false;
  const contextOutputs = [
    context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, "Undo Existing Change"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename Clip"),
    context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename Clip"),
    context(true, "Final Cut Pro", "", 0, false, true, true, "timeline", 0, "Undo Existing Change"),
  ];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-stable", sequence: 1, timestamp: new Date(1).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    liveState,
    executor: async (script) => script.includes("entire contents") || script.includes("timelineWindowAvailable")
      ? contextOutputs.shift()!
      : "",
    nativeMouseExecutor: async () => { renamed = true; },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(renamed, true);
  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.undone, true);
  assert.equal(undone.verification.verified, true);
  assert.equal(undone.context.target.kind, "playhead");
});

test("native Final Cut adapter refuses edits without a selected clip", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("entire contents") || script.includes("timelineWindowAvailable")
      ? context(true, "Final Cut Pro", "", 0, true)
      : "",
  });

  await assert.rejects(
    adapter.edit({ type: "set-selected-clip-gain", gainDb: -3 }),
    /FINAL_CUT_NATIVE_SELECTION_REQUIRED/,
  );
});

test("native Final Cut adapter is disabled by default", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: false });
  const inspected = await adapter.inspect();
  assert.equal(inspected.available, false);
  assert.equal(adapter.capabilities().selectionEdit, false);
  await assert.rejects(
    adapter.undo("native-op-missing"),
    /CAPABILITY_UNAVAILABLE/,
  );
});

test("native inspect is passive and reports partial readiness", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
        ? context(false, "Final Cut Pro", "Interview", 1, true, true, false, "browser")
        : "";
    },
  });

  const inspected = await adapter.inspect();
  assert.equal(inspected.available, true);
  assert.equal(inspected.frontmost, false);
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "frontmost");
  assert.equal(inspected.readiness.retryable, true);
  assert.equal(inspected.readiness.nextAction, "retry");
  assert.equal(inspected.readiness.selectedTarget, true);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]!, /FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT/);
  assert.match(scripts[0]!, /set frontWindow to window "Final Cut Pro"/);
  assert.doesNotMatch(scripts[0]!, /UI element 8 of UI element/);
  assert.doesNotMatch(scripts[0]!, /set frontmost to true|perform action "AXRaise"|perform action "AXMinimize"|click at/);
});

test("native inspect reports timeline focus as the first missing requirement", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, false, "browser")
      : "",
  });

  const inspected = await adapter.inspect();
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.frontmost, true);
  assert.equal(inspected.readiness.timelineFocus, false);
  assert.equal(inspected.readiness.firstMissing, "timeline-focus");
  assert.equal(inspected.readiness.selectedTarget, true);
  assert.equal(inspected.readiness.overlay, "unknown");
});

test("native inspect does not pause live supervision", async () => {
  const events: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    suspendLiveConnection: () => events.push("suspend"),
    resumeLiveConnection: () => events.push("resume"),
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 0, true, true, false, "timeline")
      : "",
  });

  await adapter.inspect();
  assert.deepEqual(events, []);
});

test("native inspect classifies a bounded preflight timeout", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativePreflightTimeoutMs: 20,
    executor: async (_script, options) => await new Promise<string>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("native executor aborted")), { once: true });
    }),
  });

  const inspected = await adapter.inspect();
  assert.equal(inspected.available, false);
  assert.equal(inspected.error?.code, "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT");
  assert.equal(inspected.error?.state, "timeout");
  assert.equal(inspected.readiness.state, "timeout");
  assert.equal(inspected.readiness.firstMissing, undefined);
  assert.equal(inspected.readiness.retryable, true);
  assert.equal(inspected.readiness.nextAction, "retry");
});

test("native inspect propagates caller cancellation to the native executor", async () => {
  const controller = new AbortController();
  let executorSignal: AbortSignal | undefined;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativePreflightTimeoutMs: 1_000,
    executor: async (_script, options) => {
      executorSignal = options?.signal;
      return await new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("native executor aborted")), { once: true });
      });
    },
  });

  const pending = adapter.inspect({ signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  const inspected = await pending;
  assert.equal(executorSignal?.aborted, true);
  assert.equal(inspected.available, false);
  assert.equal(inspected.error?.code, "FINAL_CUT_NATIVE_CANCELLED");
  assert.equal(inspected.error?.state, "cancelled");
  assert.equal(inspected.readiness.state, "cancelled");
  assert.equal(inspected.readiness.firstMissing, undefined);
});

test("native inspect distinguishes missing target from operation Undo readiness", async () => {
  const noTarget = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "", -1, false)
      : "",
  });
  const noTargetInspection = await noTarget.inspect();
  assert.equal(noTargetInspection.readiness.state, "unavailable");
  assert.equal(noTargetInspection.readiness.firstMissing, "target");
  assert.equal(noTargetInspection.readiness.selectedTarget, false);
  assert.equal(noTargetInspection.readiness.undo, "unavailable");

  const noUndo = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, false)
      : "",
  });
  const noUndoInspection = await noUndo.inspect();
  assert.equal(noUndoInspection.readiness.state, "ready");
  assert.equal(noUndoInspection.readiness.firstMissing, undefined);
  assert.equal(noUndoInspection.readiness.selectedTarget, true);
  assert.equal(noUndoInspection.readiness.undo, "unavailable");
  assert.equal(noUndoInspection.readiness.guidance, "Native Final Cut is ready for a guarded mutation; verify operation-specific Undo after execution");
});

test("native focus resolves the selected occurrence and binds live target scope", async () => {
  let liveStateCalls = 0;
  const liveState = async () => {
    liveStateCalls += 1;
    return {
      project: { id: "project-1", name: "Interview" },
      sequence: {
        id: "sequence-1",
        name: "Main Edit",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: {
        start: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
      },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(liveStateCalls).toISOString() },
    };
  };
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "native-occurrence-1")
      : script.includes("semanticPoints")
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1)
        : "",
  });

  const focused = await adapter.focusTimeline();
  const target = focused.target as typeof focused.target & {
    projectId?: string;
    sequenceId?: string;
    revision?: { id: string; sequence: number; timestamp: string };
  };

  assert.equal(target.kind, "selected-clip");
  assert.equal(target.identity, "native-occurrence-1");
  assert.equal(focused.readiness.targetBound, true);
  assert.equal(target.projectId, "project-1");
  assert.equal(target.sequenceId, "sequence-1");
  assert.deepEqual(target.revision, {
    id: "rev-1",
    sequence: 1,
    timestamp: new Date(2).toISOString(),
  });

  const indexOnly = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async () => `${context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "")}${separator}1`,
  });
  const indexed = await indexOnly.inspect();
  assert.equal(indexed.target.kind, "selected-clip");
  assert.equal(indexed.target.occurrenceIndex, 1);
  assert.equal(indexed.readiness.targetBound, false);
});

test("native focus rejects a revision change during target reread", async () => {
  let liveStateCalls = 0;
  const liveState = async () => {
    liveStateCalls += 1;
    const revision = liveStateCalls === 1
      ? { id: "rev-before", sequence: 1, timestamp: new Date(0).toISOString() }
      : { id: "rev-after", sequence: 2, timestamp: new Date(1).toISOString() };
    return {
      project: { id: "project-1", name: "Interview" },
      sequence: {
        id: "sequence-1",
        name: "Main Edit",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: {
        start: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
      },
      revision,
    };
  };
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "native-occurrence-2")
      : script.includes("semanticPoints")
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1)
        : "",
  });

  const focused = await adapter.focusTimeline();

  assert.equal(liveStateCalls, 2);
  assert.equal(focused.available, false);
  assert.equal(focused.error?.code, "STALE_CONTEXT");
  assert.equal(focused.readiness.state, "stale");
});

test("native inspect fails closed when a selected occurrence has no stable identity", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "")
      : "",
  });

  const inspected = await adapter.inspect();

  assert.equal(inspected.target.kind, "unknown");
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "target");
  assert.equal(inspected.readiness.selectedTarget, false);
});

test("native readiness fails closed when occurrence identity has no live scope", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "native-occurrence-1")
      : "",
  });

  const inspected = await adapter.inspect();

  assert.equal(inspected.target.kind, "selected-clip");
  assert.equal(inspected.readiness.targetBound, false);
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "target");
});

test("native selected-clip writes fail before mutation without live target scope", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "native-occurrence-1");
    },
  });

  await assert.rejects(
    adapter.edit({ type: "rename-selected-clip", name: "Unsafe Rename" }),
    /FINAL_CUT_NATIVE_TARGET_BINDING_UNAVAILABLE/,
  );
  assert.equal(scripts.some((script) => script.includes("Apply Custom Name")), false);
});

test("native selection probes count multiple occurrences and fail closed", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT") || script.includes("on findInspectorName")
        ? context(true, "Final Cut Pro", "Interview", 2, true, true, true, "timeline", 1, "Undo", "native-occurrence-1")
        : context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1);
    },
  });

  const inspected = await adapter.inspect();
  assert.equal(inspected.target.kind, "unknown");
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "target");

  await assert.rejects(
    adapter.edit({ type: "rename-selected-clip", name: "Unsafe first match" }),
    /FINAL_CUT_NATIVE_SELECTION_REQUIRED/,
  );
  assert.equal(scripts.some((script) => script.includes("Apply Custom Name")), false);

  const selectionProbes = scripts.filter((script) => script.includes("on selectedTimelineSelection"));
  assert.ok(selectionProbes.length >= 2);
  for (const script of selectionProbes) {
    assert.match(script, /set selectedCount to selectedCount \+ 1/);
    assert.match(script, /set selectedCount to item 1 of selectionResult/);
  }
});

test("native inspect retries a transient partial result after focus recovery", async () => {
  let passiveCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")) {
        passiveCalls += 1;
        return passiveCalls === 1
          ? context(true, "", "", -1, true, true, true, "timeline")
          : context(true, "Final Cut Pro", "", 0, true, true, true, "timeline");
      }
      return script.includes("semanticPoints")
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1)
        : "";
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.readiness.state, "ready");
  assert.equal(focused.target.kind, "playhead");

  const inspected = await adapter.inspect();
  assert.equal(inspected.available, true);
  assert.equal(inspected.frontmost, true);
  assert.equal(inspected.frontWindow, "Final Cut Pro");
  assert.equal(inspected.timelineWindowAvailable, true);
  assert.equal(inspected.timelineFocused, true);
  assert.equal(inspected.focusTarget, "timeline");
  assert.equal(inspected.target.kind, "playhead");
  assert.equal(inspected.readiness.state, "ready");
  assert.equal(inspected.readiness.firstMissing, undefined);
  assert.equal(passiveCalls, 2);
});

test("native inspect reports changed UI state after focus recovery", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, false, "browser")
      : script.includes("semanticPoints")
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1)
        : "",
  });

  await adapter.focusTimeline();
  const inspected = await adapter.inspect();

  assert.equal(inspected.frontWindow, "Final Cut Pro");
  assert.equal(inspected.timelineFocused, false);
  assert.equal(inspected.focusTarget, "browser");
  assert.equal(inspected.target.kind, "selected-clip");
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "timeline-focus");
});

test("native inspect stays unavailable when a changed selection is unknown", async () => {
  let passiveCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("FRAMEKIT_NATIVE_PASSIVE_PREFLIGHT")) {
        passiveCalls += 1;
        return context(true, "Final Cut Pro", "", -1, true, true, true, "timeline");
      }
      return script.includes("semanticPoints")
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1)
        : "";
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.target.kind, "selected-clip");

  const inspected = await adapter.inspect();

  assert.equal(inspected.target.kind, "unknown");
  assert.equal(inspected.readiness.state, "unavailable");
  assert.equal(inspected.readiness.firstMissing, "target");
  assert.equal(passiveCalls, 2);
});

test("native Final Cut focus uses semantic candidates and returns diagnostics without editing", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return script.includes("timelineWindowAvailable")
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 2)
        : "";
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, true);
  assert.equal(focused.timelineFocused, true);
  assert.equal(focused.focusTarget, "timeline");
  assert.equal(focused.focusAttempts, 2);
  assert.equal(scripts.some((script) => script.includes("semanticPoints")), true);
  assert.equal(scripts.some((script) => script.includes("fallbackPoints")), true);
  assert.equal(scripts.some((script) => script.includes("AXFocusedUIElement")), true);
  assert.equal(scripts.some((script) => script.includes("key code 51")), false);
  assert.equal(scripts.some((script) => script.includes('menu item "Marker" of menu "Mark"')), false);
});

test("native Final Cut focus preserves the last focus diagnostic on failure", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? context(true, "Final Cut Pro", "Interview", 1, true, true, false, "browser", 3)
      : "",
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, false);
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED");
  assert.equal(focused.frontmost, true);
  assert.equal(focused.timelineWindowAvailable, true);
  assert.equal(focused.timelineFocused, false);
  assert.equal(focused.focusTarget, "browser");
  assert.equal(focused.focusAttempts, 3);
});

test("native Final Cut rejects a false timeline focus from the Effects search field", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    nativePreflightTimeoutMs: 100,
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? contextWithFocus(true, "Final Cut Pro", "Interview", 1, true, {
          focusedName: "Effect Library Search Field",
          focusedRole: "AXTextField",
          focusedDescription: "Effect Library Search Field",
          focusedWindowName: "Final Cut Pro",
        })
      : "",
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, false);
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED");
  assert.equal(focused.timelineFocused, false);
  assert.equal(focused.focusTarget, "text-field");
  assert.equal(focused.focusedRole, "AXTextField");
  assert.equal(focused.focusedDescription, "Effect Library Search Field");
  assert.equal(focused.focusedWindowName, "Final Cut Pro");
});

test("native Final Cut retries stale focus metadata before accepting the timeline", async () => {
  let clock = 0;
  let preflightCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    nativePreflightTimeoutMs: 200,
    executor: async (script) => {
      if (!script.includes("timelineWindowAvailable")) return "";
      preflightCalls += 1;
      return preflightCalls === 1
        ? contextWithFocus(true, "Final Cut Pro", "Interview", 1, true, {
            focusedName: "Effect Library Search Field",
            focusedRole: "AXTextField",
            focusedDescription: "Effect Library Search Field",
          })
        : contextWithFocus(true, "Final Cut Pro", "Interview", 1, true);
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, true);
  assert.equal(focused.timelineFocused, true);
  assert.equal(focused.focusTarget, "timeline");
  assert.equal(focused.focusedRole, "AXLayoutArea");
  assert.equal(focused.focusedDescription, "Timeline");
  assert.equal(preflightCalls, 2);
});

test("native Final Cut rejects timeline focus from another focused window", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    nativePreflightTimeoutMs: 100,
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? contextWithFocus(true, "Final Cut Pro", "Interview", 1, true, {
          focusedWindowName: "Effects Library",
        })
      : "",
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, false);
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED");
  assert.equal(focused.timelineFocused, false);
  assert.equal(focused.focusTarget, "unknown");
  assert.equal(focused.focusedWindowName, "Effects Library");
});

test("native Final Cut preflight minimizes the Framekit overlay and raises the timeline", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return script.includes("timelineWindowAvailable")
        ? contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
            framekitWindowAvailable: true,
            framekitWindowMinimized: true,
            focusedWindowName: "Final Cut Pro",
          })
        : "";
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.timelineFocused, true);
  assert.equal(focused.framekitWindowAvailable, true);
  assert.equal(focused.framekitWindowMinimized, true);
  assert.equal(focused.focusedWindowName, "Final Cut Pro");
  assert.equal(scripts.some((script) => script.includes('perform action "AXMinimize" of framekitWindow')), true);
  assert.equal(scripts.some((script) => script.includes('perform action "AXRaise" of frontWindow')), true);
  assert.equal(scripts.some((script) => script.includes('perform action "AXPress" of clickedElement')), true);
  assert.equal(scripts.some((script) => script.includes('value of attribute "AXFocusedWindow"')), true);
  assert.equal(scripts.some((script) => script.includes('click button 1 of window "Framekit"')), false);
  assert.equal(scripts.some((script) => script.includes('button "close"')), false);
  assert.equal(scripts.some((script) => /click\s+button|button\s+"/i.test(script)), false);
});

test("native Final Cut returns an overlay-blocked error when Framekit cannot be minimized", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
          framekitWindowAvailable: true,
          framekitWindowMinimized: false,
          focusedWindowName: "Framekit",
          timelineFocused: false,
          focusTarget: "unknown",
          overlayBlocked: true,
        })
      : "",
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, false);
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_OVERLAY_BLOCKED");
  assert.equal(focused.framekitWindowAvailable, true);
  assert.equal(focused.framekitWindowMinimized, false);
  assert.equal(focused.focusedWindowName, "Framekit");
  assert.equal(focused.overlayBlocked, true);
});

test("native Final Cut treats a Framekit-focused race as overlay blocked", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
          framekitWindowAvailable: true,
          framekitWindowMinimized: true,
          focusedWindowName: "Framekit",
          timelineFocused: false,
          focusTarget: "unknown",
          overlayBlocked: true,
        })
      : "",
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_OVERLAY_BLOCKED");
  assert.equal(focused.focusedWindowName, "Framekit");
  assert.equal(focused.timelineFocused, false);
});

test("native Final Cut retries when the process loses frontmost status during focus", async () => {
  let clock = 0;
  let preflightCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      if (!script.includes("timelineWindowAvailable")) return "";
      preflightCalls += 1;
      return preflightCalls === 1
        ? contextWithOverlay(false, "Final Cut Pro", "Interview", 1, true, {
            framekitWindowAvailable: true,
            framekitWindowMinimized: true,
            focusedWindowName: "Final Cut Pro",
            timelineFocused: false,
            focusTarget: "unknown",
          })
        : contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
            framekitWindowAvailable: true,
            framekitWindowMinimized: true,
            focusedWindowName: "Final Cut Pro",
          });
    },
  });

  const focused = await adapter.focusTimeline();
  assert.equal(focused.available, true);
  assert.equal(focused.frontmost, true);
  assert.equal(focused.timelineFocused, true);
  assert.equal(preflightCalls >= 2, true);
});

test("native Final Cut preview fails closed when overlay recovery fails", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
          framekitWindowAvailable: true,
          framekitWindowMinimized: false,
          focusedWindowName: "Framekit",
          timelineFocused: false,
          focusTarget: "unknown",
          overlayBlocked: true,
        })
      : "",
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "0", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
  });

  await assert.rejects(
    adapter.previewDeleteRange({ start: { value: "10", timescale: "1" }, end: { value: "15", timescale: "1" } }),
    /FINAL_CUT_NATIVE_OVERLAY_BLOCKED:/,
  );
});

test("native range preview and execute share overlay preflight and fail closed before mutation", async () => {
  let clock = 0;
  let preflightCalls = 0;
  let duration = "20";
  let revision = 1;
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return preflightCalls === 1
          ? contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, { framekitWindowMinimized: true })
          : contextWithOverlay(true, "Final Cut Pro", "Interview", 1, true, {
              framekitWindowAvailable: true,
              framekitWindowMinimized: false,
              focusedWindowName: "Framekit",
              timelineFocused: false,
              focusTarget: "unknown",
              overlayBlocked: true,
            });
      }
      if (script.includes("key code 51")) {
        duration = "15";
        revision = 2;
      }
      return "";
    },
  });

  const preview = await adapter.previewDeleteRange({ start: { value: "10", timescale: "1" }, end: { value: "15", timescale: "1" } });
  await assert.rejects(adapter.executeDeleteRange(preview.previewToken), /FINAL_CUT_NATIVE_OVERLAY_BLOCKED/);
  assert.equal(preflightCalls >= 2, true);
  assert.equal(duration, "20");
  assert.equal(revision, 1);
  assert.equal(scripts.some((script) => script.includes("key code 51")), false);
});

test("native timeline preflight retries a focus race before editing", async () => {
  let clock = 0;
  let preflightCalls = 0;
  let renamed = false;
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return preflightCalls < 3
          ? context(false, "Final Cut Pro", "Interview", 1, true, true, false, "unknown", 0, "Undo Existing Change")
          : context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo Rename" : "Undo Existing Change");
      }
      if (script.includes("Apply Custom Name")) {
        renamed = true;
        return "";
      }
      return script.includes("entire contents") ? context(true, "Final Cut Pro", "Interview Clean", 1, true, true, true, "timeline", 0, "Undo Rename") : "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(result.verification.verified, true);
  assert.equal(preflightCalls >= 3, true);
  assert.equal(scripts.some((script) => script.includes("tell application \"Final Cut Pro\" to activate")), false);
  assert.equal(scripts.some((script) => script.includes("set frontmost to true")), true);
});

test("native Final Cut recovers when frontmost is lost after preflight", async () => {
  let preflightCalls = 0;
  let editCalls = 0;
  let renamed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("on selectedTimelineOccurrenceIndex")) {
        return context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo Rename" : "Undo Existing Change");
      }
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo Rename" : "Undo Existing Change");
      }
      if (script.includes("Apply Custom Name")) {
        editCalls += 1;
        if (editCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
        renamed = true;
      }
      return "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(result.verification.verified, true);
  assert.equal(editCalls, 2);
  assert.equal(preflightCalls >= 3, true);
});

test("native Final Cut allows a non-playhead retry when focus recovery changes the playhead", async () => {
  let preflightCalls = 0;
  let detailedInspectCalls = 0;
  let editCalls = 0;
  let renamed = false;
  let playhead = "0";
  let observations = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(++observations * 1000).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("on selectedTimelineOccurrenceIndex")) {
        detailedInspectCalls += 1;
        return context(true, "Final Cut Pro", renamed ? "Interview Clean" : "Interview", 1, true, true, true, "timeline", 0, renamed ? "Undo Rename" : "Undo Existing Change");
      }
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        if (preflightCalls === 2) playhead = "5";
        return context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 0, renamed ? "Undo Rename" : "Undo Existing Change");
      }
      if (script.includes("Apply Custom Name")) {
        editCalls += 1;
        if (editCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
        renamed = true;
      }
      return "";
    },
  });

  const result = await adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" });
  assert.equal(result.verification.verified, true);
  assert.equal(editCalls, 2);
  assert.equal(preflightCalls >= 3, true);
  assert.equal(detailedInspectCalls >= 3, true);
});

test("native Final Cut refuses a retry when focus recovery changes the selection", async () => {
  let preflightCalls = 0;
  let editCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return context(true, "Final Cut Pro", preflightCalls === 1 ? "Interview" : "Other", 1, true);
      }
      if (script.includes("Apply Custom Name")) {
        editCalls += 1;
        if (editCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
      }
      return "";
    },
  });

  await assert.rejects(
    adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" }),
    /FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED/,
  );
  assert.equal(editCalls, 1);
});

test("native Final Cut refuses a retry when duplicate-name occurrence changes", async () => {
  let preflightCalls = 0;
  let editCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, "Undo", `occurrence-${preflightCalls}`);
      }
      if (script.includes("Apply Custom Name")) {
        editCalls += 1;
        if (editCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
      }
      return "";
    },
  });

  await assert.rejects(
    adapter.edit({ type: "rename-selected-clip", name: "Interview Clean" }),
    /FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED/,
  );
  assert.equal(preflightCalls, 2);
  assert.equal(editCalls, 1);
});

test("native Final Cut refuses a retry when focus recovery changes the playhead", async () => {
  let preflightCalls = 0;
  let markerCalls = 0;
  let playhead = "0";
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        if (preflightCalls === 2) playhead = "5";
        return context(true, "Final Cut Pro", "", 0, true);
      }
      if (script.includes('menu item "Add Marker" of menu 1 of menu item "Markers" of menu "Mark"')) {
        markerCalls += 1;
        throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
      }
      return "";
    },
  });

  await assert.rejects(
    adapter.edit({ type: "add-marker-at-playhead", name: "Review" }),
    /FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED/,
  );
  assert.equal(markerCalls, 1);
});

test("native Final Cut refuses a playhead-dependent retry without live state", async () => {
  let markerCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) return context(true, "Final Cut Pro", "", 0, true);
      if (script.includes('menu item "Add Marker" of menu 1 of menu item "Markers" of menu "Mark"')) {
        markerCalls += 1;
        throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
      }
      return "";
    },
  });

  await assert.rejects(
    adapter.edit({ type: "add-marker-at-playhead", name: "Review" }),
    /FINAL_CUT_NATIVE_RETRY_TARGET_CHANGED/,
  );
  assert.equal(markerCalls, 1);
});

test("native timeline preflight reports a missing timeline window without mutating", async () => {
  let clock = 0;
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      scripts.push(script);
      return script.includes("timelineWindowAvailable")
        ? context(false, "", "", 0, false, false, false, "none")
        : "";
    },
  });

  await assert.rejects(
    adapter.edit({ type: "add-marker-at-playhead", name: "marker" }),
    /FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW/,
  );
  assert.equal(scripts.some((script) => script.includes('menu item "Marker" of menu "Mark"')), false);
});

test("native timeline preflight distinguishes background Final Cut and unfocused timeline targets", async () => {
  let clock = 0;
  const background = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => script.includes("timelineWindowAvailable")
      ? context(false, "Final Cut Pro", "Interview", 1, true, true, false, "unknown")
      : "",
  });
  await assert.rejects(
    background.edit({ type: "add-marker-at-playhead", name: "marker" }),
    /FINAL_CUT_NATIVE_NOT_FRONTMOST/,
  );

  for (const focusTarget of ["browser", "text-field"] as const) {
    clock = 0;
    const unfocused = new FinalCutNativeAutomationAdapter({
      enabled: true,
      now: () => clock,
      sleep: async (milliseconds) => { clock += milliseconds; },
      executor: async (script) => script.includes("timelineWindowAvailable")
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, false, focusTarget)
        : "",
    });
    await assert.rejects(
      unfocused.edit({ type: "add-marker-at-playhead", name: "marker" }),
      /FINAL_CUT_NATIVE_TIMELINE_FOCUS_REQUIRED/,
    );
  }
});

test("native Final Cut adapter searches, locates, previews, and verifies a Blade", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const scripts: string[] = [];
  let occurrenceReads = 0;
  let bladed = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => 1_000,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: {
        id: "sequence-1",
        name: "Edit",
        startTime: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
        frameDuration: { value: "1", timescale: "24" },
      },
      playheadTime: { value: "0", timescale: "1" },
      sequenceTimeRange: {
        start: { value: "0", timescale: "1" },
        duration: { value: "20", timescale: "1" },
      },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(1).toISOString() },
    }),
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('click menu item "Blade" of menu "Trim"')) bladed = true;
      if (script.includes('set frontWindow to window "Final Cut Pro"')) {
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, bladed ? "Undo Blade" : "Undo Existing Change");
      }
      if (script.includes('AXBrowserMedia')) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) {
        occurrenceReads += 1;
        return occurrenceReads === 1
          ? `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}10/1${recordSeparator}`
          : `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}00:00:00:00${separator}00:00:00:05${recordSeparator}Interview${separator}AXRow${separator}media-source-1${separator}1120${separator}00:00:00:05${separator}00:00:00:05${recordSeparator}`;
      }
      return "";
    },
  });

  const matches = await adapter.searchMedia("Interview");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, "Interview");
  assert.match(matches[0].handle, /^media-/);
  assert.equal(matches[0].sourceIdentity, "media-source-1");
  assert.equal(scripts.some((script) => script.includes('candidateDescription contains "search"') && script.includes('perform action "AXPress" of searchButton')), true);
  assert.equal(scripts.some((script) => script.includes('return "browser-focused"')), true);
  assert.equal(scripts.some((script) => script.includes("repeat with searchOffset")), false);
  assert.equal(scripts.some((script) => script.includes('set searchFieldFound to false') && script.includes('candidateRole is "AXSearchField"')), true);
  assert.equal(scripts.some((script) => script.includes('value of attribute "AXFocusedUIElement"')), true);
  const searchScript = scripts.find((script) => script.includes("set value of searchField to searchQuery"));
  assert.ok(searchScript);
  const activationIndex = searchScript.indexOf('set frontmost to true');
  const frontmostGuardIndex = searchScript.indexOf("if not frontmost then error number -1719");
  assert.ok(activationIndex >= 0);
  assert.ok(frontmostGuardIndex > activationIndex);
  assert.equal(searchScript.includes('tell application "Final Cut Pro" to activate'), false);
  assert.match(searchScript, /on findBrowserSearchControl\(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot\)/);
  assert.match(searchScript, /on revealBrowser\(containerItem, depth\)/);
  assert.match(searchScript, /candidateDescription contains "Browser"/);
  assert.match(searchScript, /if depth > 12 then return missing value/);
  assert.match(searchScript, /findBrowserSearchControl\(mainWindow, 0, false, missing value\)/);
  assert.match(searchScript, /on collectBrowserMedia\(containerItem, depth, searchQuery, origin, inheritedContext, browserPath\)/);
  assert.match(searchScript, /on collectSelectedBrowserMedia\(containerItem, depth, origin, inheritedContext, browserPath\)/);
  assert.match(searchScript, /containerText contains "Events"/);
  assert.match(searchScript, /set containerText to value of containerItem as text/);
  assert.match(searchScript, /on accessibilityMediaIdentity\(candidate, candidateName, candidateRole, mediaContext, browserPath\)/);
  assert.match(searchScript, /fcp-ax:\/\/browser\//);
  assert.match(searchScript, /candidateRole is "AXGroup"/);
  assert.match(searchScript, /set candidateItems to UI elements of containerItem/);
  assert.match(searchScript, /set candidatePath to browserPath & "\/" & \(candidateIndex as text\)/);
  assert.match(searchScript, /if depth > 12 then[\s\S]*incomplete Browser selection/);
  const toggleFocusGuardIndex = searchScript.indexOf("if searchButtonIsToggle then");
  const focusedCandidateIndex = searchScript.indexOf('set focusedCandidate to value of attribute "AXFocusedUIElement"');
  assert.ok(toggleFocusGuardIndex >= 0);
  assert.ok(focusedCandidateIndex > toggleFocusGuardIndex);
  assert.equal(searchScript.match(/set origin to position of mainWindow/g)?.length, 1);
  assert.ok(searchScript.indexOf("set origin to position of mainWindow") < searchScript.indexOf("set searchFieldFound to false"));
  assert.equal(scripts.some((script) => script.includes('perform action "AXConfirm" of searchField')), false);
  assert.equal(scripts.some((script) => script.includes('keystroke "f" using {command down}')), false);
  const occurrences = await adapter.locateOccurrence(matches[0].handle);
  assert.equal(occurrences.status, "unique");
  assert.equal(occurrences.occurrences.length, 1);
  occurrences.occurrences[0]!.nativeIdentity = "test:selected-clip";
  const preview = await adapter.previewBlade(occurrences.occurrences[0].handle);
  assert.equal(preview.command, "Blade at playhead");
  const result = await adapter.executeBlade(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.equal(result.resultingSegments.length, 2);
  assert.deepEqual(result.resultingSegments.map(({ start, duration }) => ({ start, duration })), [
    { start: "0/1", duration: "5/24" },
    { start: "5/24", duration: "5/24" },
  ]);
  assert.equal(scripts.some((script) => script.includes("Blade")), true);
  assert.equal(scripts.filter((script) => script.includes("timelineWindowAvailable")).length >= 3, true);
});

test("native Final Cut literal Browser search does not fall back to arbitrary audio", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes('set searchQuery to "Hang Tight Bass 03"')) {
        return `Hang Tight Bass 03${separator}AXBrowserMedia${separator}browser-3${separator}media-source-3${recordSeparator}`;
      }
      if (script.includes('set searchQuery to "music"')) return "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
      return "";
    },
  });

  const imported = await adapter.searchMedia("Hang Tight Bass 03");
  assert.equal(imported.length, 1);
  assert.match(imported[0].handle, /^media-/);
  assert.equal(imported[0].sourceIdentity, "media-source-3");

  const nonmatching = await adapter.searchMedia("music");
  assert.deepEqual(nonmatching, []);
});

test("native Final Cut rejects wildcard Browser queries before accessing the UI", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      return "";
    },
  });

  await assert.rejects(adapter.searchMedia("*"), /FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED/);
  await assert.rejects(adapter.searchMedia("Interview?"), /FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED/);
  await assert.rejects(adapter.searchMediaForCanonicalTarget("*"), /FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED/);
  await assert.rejects(adapter.searchMediaForCanonicalTarget("Interview?"), /FINAL_CUT_NATIVE_SEARCH_WILDCARD_UNSUPPORTED/);
  assert.deepEqual(scripts, []);
});

test("native Final Cut reports standalone Browser search timeouts without implying an import", async () => {
  let aborted = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    mediaImportDiscoveryTimeoutMs: 20,
    executor: async (script, options) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("set value of searchField to searchQuery")) {
        return new Promise<never>((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("executor aborted"));
          }, { once: true });
        });
      }
      return "";
    },
  });

  await assert.rejects(adapter.searchMedia("Interview"), /FINAL_CUT_NATIVE_SEARCH_TIMEOUT/);
  assert.equal(aborted, true);
});

test("native Final Cut search includes selected Browser media with an alternate AX role", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, true);
      if (script.includes("set candidateSelected to false")) {
        return `Hang Tight Bass 03${separator}AXStaticText${separator}(561, 210), (120, 80)${separator}media-source-3${recordSeparator}`;
      }
      return "";
    },
  });

  const [match] = await adapter.searchMedia("Hang Tight Bass 03");
  assert.equal(match?.name, "Hang Tight Bass 03");
  assert.equal(match?.sourceIdentity, "media-source-3");
  assert.equal(scripts.some((script) => script.includes("(selected of candidate) is true")), true);
  assert.equal(scripts.some((script) => script.includes("candidateSelected and candidateSourceIdentity is not \"\"")), true);
});

test("native Final Cut Browser discovery accepts generic Events media and reuses source handles", async () => {
  const browserOutput = serializeBrowserFixture();
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, true);
      if (script.includes("set value of searchField to searchQuery")) return browserOutput;
      return "";
    },
  });

  const first = await adapter.searchMedia("Blue Steel Guitar");
  const second = await adapter.searchMedia("Blue Steel Guitar");
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.deepEqual(first.map((match) => match.sourceIdentity), [
    "fcp://media/blue-steel-guitar",
    "fcp://media/blue-steel-guitar-copy",
  ]);
  assert.equal(first[0]?.handle, second[0]?.handle);
  assert.equal(first.some((match) => match.sourceIdentity === ""), false);
  assert.equal(scripts.some((script) => script.includes("entire contents of mainWindow")), false);
  assert.equal(scripts.some((script) => script.includes("UI elements of containerItem")), true);
  assert.equal(scripts.some((script) => script.includes("AXIdentifier")), true);
  assert.equal(scripts.some((script) => script.includes("collectBrowserMedia(browserRoot")), true);
  assert.equal(scripts.some((script) => script.includes("on orderedChildIndices(containerItem)")), true);
});

test("native Final Cut Browser search stays scoped to Accessibility relationships", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false, true, true);
      if (script.includes("set value of searchField to searchQuery")) return serializeBrowserFixture();
      return "";
    },
  });

  const matches = await adapter.searchMedia("Blue Steel Guitar");
  assert.equal(matches.length, 2);

  const searchScript = scripts.find((script) => script.includes("set value of searchField to searchQuery"));
  assert.ok(searchScript);
  assert.match(searchScript, /on browserSearchContainer\(candidate\)/);
  assert.match(searchScript, /on findBrowserSearchControl\(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot\)/);
  assert.match(searchScript, /findBrowserSearchControl\(mainWindow, 0, false, missing value\)/);
  assert.match(searchScript, /candidateBrowserContext/);
  assert.match(searchScript, /candidateBrowserRoot/);
  assert.match(searchScript, /return \{candidate, candidateBrowserRoot\}/);
  const searchFieldSection = searchScript.slice(
    searchScript.indexOf("set searchFieldFound"),
    searchScript.indexOf("set searchQuery"),
  );
  assert.equal(searchFieldSection.includes("searchOffset"), false);
  assert.equal(searchFieldSection.includes("click at"), false);
  assert.equal(searchFieldSection.includes("coordinate fallback"), false);
});

test("native Final Cut current Browser layout reveals its custom search field", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("set value of searchField to searchQuery")) return serializeBrowserFixture();
      if (script.includes("set frontWindow to window \"Final Cut Pro\"") || script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "", 0, false);
      }
      return "";
    },
  });

  const matches = await adapter.searchMedia("Blue Steel Guitar");
  assert.equal(matches.length, 2);

  const searchScript = scripts.find((script) => script.includes("set value of searchField to searchQuery"));
  assert.ok(searchScript);
  assert.match(searchScript, /on browserSearchToggle\(candidate\)/);
  assert.match(searchScript, /on browserSearchRootForToggle\(browserContainer\)/);
  assert.match(searchScript, /on findBrowserMediaRoot\(containerItem, depth\)/);
  assert.match(searchScript, /if matchedRoot is not missing value then error "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: multiple Browser results roots"/);
  const classifier = searchScript.slice(searchScript.indexOf("on browserItemRole("), searchScript.indexOf("end browserItemRole"));
  assert.match(classifier, /"AXGroup".*then return true/);
  assert.match(classifier, /"AXScrollArea".*then return false/);
  assert.doesNotMatch(classifier, /AXUnknown|AXLink|AXListItem/);
  assert.match(classifier, /error "unsupported Browser descendant"/);
  assert.match(searchScript, /set candidateMayBeMedia to my browserItemRole\(candidateRole\)/);
  assert.match(searchScript, /if candidateName is "" then error "unreadable Browser item"/);
  assert.match(searchScript, /if \(focused of searchField\) is not true then error [^\n]+\n    key code 36/);
  assert.match(searchScript, /on findBrowserSearchToggle\(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot\)/);
  assert.match(searchScript, /candidateText contains "toggle search bar"/);
  assert.match(searchScript, /set searchControlResult to my findBrowserSearchToggle\(mainWindow, 0, false, missing value\)/);
  assert.match(searchScript, /if searchControlResult is missing value then\n        if my revealBrowser\(mainWindow, 0\)/);
  assert.match(searchScript, /set browserRootContext to searchButtonIsToggle/);
  assert.match(searchScript, /collectBrowserMedia\(browserRoot, 0, searchQuery, origin, browserRootContext/);
  assert.match(searchScript, /set maxDepth to 12[\s\S]*if inheritedContext then set maxDepth to 6/);
  assert.match(searchScript, /on mediaContainer\(containerItem, inheritedContext\)[\s\S]*if inheritedContext then return true/);
  assert.match(searchScript, /if candidateName contains searchQuery then/);
  assert.match(searchScript, /candidateRole is "AXTextField" then return mediaContext/);
  const toggleIndex = searchScript.indexOf('perform action "AXPress" of searchButton');
  assert.ok(toggleIndex >= 0);
  const postToggleScript = searchScript.slice(toggleIndex);
  assert.match(postToggleScript, /set focusedCandidate to value of attribute "AXFocusedUIElement"/);
  assert.match(postToggleScript, /set searchField to focusedCandidate/);
  assert.equal(searchScript.includes("entire contents"), false);
});

test("native Final Cut search ignores unrelated search toggles", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("set value of searchField to searchQuery")) return serializeBrowserFixture();
      if (script.includes('set frontWindow to window "Final Cut Pro"') || script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "", 0, false);
      }
      return "";
    },
  });

  const matches = await adapter.searchMedia("Blue Steel Guitar");
  assert.equal(matches.length, 2);

  const searchScript = scripts.find((script) => script.includes("set value of searchField to searchQuery"));
  assert.ok(searchScript);
  const unrelated = finalCutBrowserSearchAccessibilityFixture.unrelatedToggle;
  const browser = finalCutBrowserSearchAccessibilityFixture.browser;
  const currentLayout = finalCutBrowserSearchAccessibilityFixture.currentLayout;
  assert.equal(unrelated.label, "Effects");
  assert.equal(unrelated.children?.[0]?.children?.[0]?.label, "Toggle Search Bar");
  assert.equal(browser.label, "Browser");
  assert.equal(browser.children?.[0]?.children?.[0]?.label, "Toggle Search Bar");
  assert.equal(currentLayout.label, "group");
  assert.equal(currentLayout.children?.[0]?.label, "Toggle Search Bar");
  assert.equal(currentLayout.children?.[1]?.children?.[0]?.children?.[0]?.label, "Event media sidebar");
  assert.equal(currentLayout.children?.[1]?.children?.[1]?.label, "Organizer filmlist scroll view");
  assert.match(searchScript, /on findBrowserSearchToggle\(containerItem, depth, inheritedBrowserContext, inheritedBrowserRoot\)/);
  assert.match(searchScript, /set candidateBrowserContext to browserContext/);
  assert.match(searchScript, /if candidateBrowserContext and candidateIsToggle then/);
  assert.match(searchScript, /on browserSearchHasMediaMarker\(containerItem, depth\)/);
  assert.match(searchScript, /set candidateIsToggle to my browserSearchToggle\(candidate\)/);
  assert.match(searchScript, /if candidateIsToggle and my browserSearchHasMediaMarker\(containerItem, 0\) then/);
  assert.equal(searchScript.includes("if my browserSearchToggle(candidate) then return {candidate, my browserSearchRootForToggle(containerItem)}"), false);
});

test("native Final Cut nested Browser toolbar keeps the media root", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("set value of searchField to searchQuery")) return serializeBrowserFixture();
      if (script.includes('set frontWindow to window "Final Cut Pro"') || script.includes("timelineWindowAvailable")) {
        return context(true, "Final Cut Pro", "", 0, false);
      }
      return "";
    },
  });

  const matches = await adapter.searchMedia("Blue Steel Guitar");
  assert.equal(matches.length, 2);

  const searchScript = scripts.find((script) => script.includes("set value of searchField to searchQuery"));
  assert.ok(searchScript);
  const browser = finalCutBrowserSearchAccessibilityFixture.browser;
  assert.equal(browser.children?.[0]?.role, "AXToolbar");
  assert.equal(browser.children?.[1]?.children?.[0]?.label, "Browser media list");
  assert.match(searchScript, /on browserSearchRootForToggle\(browserContainer\)/);
  assert.match(searchScript, /set mediaRoot to my findBrowserMediaRoot\(browserContainer, 0\)/);
  assert.match(searchScript, /return \{candidate, my browserSearchRootForToggle\(candidateBrowserRoot\)\}/);
  assert.match(searchScript, /collectBrowserMedia\(browserRoot, 0, searchQuery, origin, browserRootContext/);
});

test("native Final Cut selected-media traversal returns the stable generic Browser identity", async () => {
  const recordSeparator = String.fromCharCode(30);
  const selected = finalCutBrowserAccessibilityFixture.media[0];
  const selectedOutput = [selected.value, selected.role, selected.axIdentifier, selected.axIdentifier].join(separator) + recordSeparator;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "0", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes("set frontWindow to window \"Final Cut Pro\"")) return context(true, "Final Cut Pro", "", 0, true);
      if (script.includes("selectedCandidateCount")) return selectedOutput;
      return "";
    },
  });

  const preview = await adapter.previewAppendSelectedMedia();
  assert.equal(preview.media.name, "Blue Steel Guitar");
  assert.equal(preview.media.sourceIdentity, "fcp://media/blue-steel-guitar");
});

test("native Final Cut appends the currently selected Browser media with AX identity verification", async () => {
  let revision = 1;
  let duration = "10";
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('keystroke "e"')) {
        duration = "15";
        revision = 2;
        return "";
      }
      if (script.includes("selectedCandidateCount")) {
        return `Hang Tight Bass 03${separator}AXStaticText${separator}(561, 210), (120, 80)${separator}media-source-3${String.fromCharCode(30)}`;
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo");
      return "";
    },
  });

  const preview = await adapter.previewAppendSelectedMedia();
  assert.equal(preview.media.name, "Hang Tight Bass 03");
  assert.equal(preview.media.sourceIdentity, "media-source-3");
  assert.equal(preview.insertionTime.value, "10");
  const result = await adapter.executeAppendSelectedMedia(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.equal(result.afterDuration.value, "15");
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(scripts.some((script) => script.includes("selectedBrowserMediaScript")), false);
  assert.equal(scripts.some((script) => script.includes('keystroke "e"')), true);
  assert.equal(scripts.some((script) => script.includes('return "browser-focused"')), true);
});

test("native Final Cut selected-media append fails closed without AX identity or after selection changes", async () => {
  const makeAdapter = (selectedOutput: string | Error) => new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("selectedCandidateCount")) {
        if (selectedOutput instanceof Error) throw selectedOutput;
        return selectedOutput;
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, true);
      return "";
    },
  });
  const missingIdentity = makeAdapter(new Error("FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE: selected Browser media has no AXIdentifier"));
  await assert.rejects(missingIdentity.previewAppendSelectedMedia(), /FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE/);

  let selectedReads = 0;
  let revision = 1;
  let duration = "10";
  const changedSelection = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
      revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes("selectedCandidateCount")) {
        selectedReads += 1;
        const source = selectedReads === 1 ? "media-source-3" : "media-source-4";
        return `Hang Tight Bass 03${separator}AXStaticText${separator}(561, 210), (120, 80)${separator}${source}${String.fromCharCode(30)}`;
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, true);
      return "";
    },
  });
  const preview = await changedSelection.previewAppendSelectedMedia();
  await assert.rejects(changedSelection.executeAppendSelectedMedia(preview.previewToken), /FINAL_CUT_NATIVE_MEDIA_SELECTION_CHANGED/);
});

test("native append Undo cannot verify same-duration wrong content", async () => {
  let revision = 1;
  let duration = "10";
  let actualSources = ["original-source"];
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("keystroke \"e\"")) {
        duration = "15";
        revision = 2;
        actualSources = ["original-source", "appended-source"];
      }
      if (script.includes('click menu item "Undo Append"')) {
        duration = "10";
        revision = 3;
        actualSources = ["different-source"];
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  assert.equal(preview.operation, "append");
  assert.deepEqual(preview.beforeDuration, { value: "10", timescale: "1" });
  assert.deepEqual(preview.insertionTime, { value: "10", timescale: "1" });
  const result = await adapter.executeAppendMedia(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.deepEqual(result.afterDuration, { value: "15", timescale: "1" });
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(result.undoCommand, "Undo Append");
  assert.equal(scripts.filter((script) => script.includes('set targetIdentity to "browser-1"')).length >= 2, true);
  const appendScript = scripts.find((script) => script.includes('keystroke "e"'));
  assert.ok(appendScript);
  assert.ok(appendScript.indexOf("click at") < appendScript.indexOf('keystroke "e"'));
  assert.ok(appendScript.includes('exists sheet 1 of mainWindow'));
  assert.ok(appendScript.includes('click button "OK" of sheet 1 of mainWindow'));

  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED.*canonical/);
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_UNCERTAIN/);
  assert.deepEqual((await liveState()).sequence?.duration, { value: "10", timescale: "1" });
  assert.deepEqual(actualSources, ["different-source"]);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Append" of menu "Edit"')), true);
});

test("native insert duration and revision do not verify placement or Undo", async () => {
  let revision = 1;
  let duration = "10";
  const baselineClips = ["original-source@0..10"];
  let editorClips = [...baselineClips];
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("keystroke \"w\"")) {
        duration = "15";
        editorClips = ["original-source@0..4", "inserted-source@0..5", "original-source@4..10"];
        revision = 2;
      }
      if (script.includes('click menu item "Undo Insert"')) {
        duration = "10";
        // Simulate an Undo that preserves duration while restoring the wrong source.
        editorClips = ["wrong-source@0..10"];
        revision = 3;
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Insert" : "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewInsertMedia(media.handle);
  assert.equal(preview.operation, "insert");
  assert.deepEqual(preview.insertionTime, { value: "4", timescale: "1" });
  const result = await adapter.executeInsertMedia(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.deepEqual(result.afterDuration, { value: "15", timescale: "1" });
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(scripts.filter((script) => script.includes('set targetIdentity to "browser-1"')).length >= 2, true);

  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED.*canonical/);
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_UNCERTAIN/);
  assert.deepEqual((await liveState()).sequence?.duration, { value: "10", timescale: "1" });
  assert.notDeepEqual(editorClips, baselineClips);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Insert" of menu "Edit"')), true);
});

test("concurrent placement Undo requests dispatch at most once", async () => {
  let revision = 1;
  let duration = "10";
  const baselineClips = ["original-source@0..10"];
  let editorClips = [...baselineClips];
  const scripts: string[] = [];
  let undoCalls = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("keystroke \"w\"")) {
        duration = "15";
        editorClips = ["original-source@0..4", "inserted-source@0..5", "original-source@4..10"];
        revision = 2;
      }
      if (script.includes('click menu item "Undo Insert"')) {
        undoCalls += 1;
        await new Promise<void>((resolve) => setImmediate(resolve));
        duration = "10";
        // Simulate an Undo that preserves duration while restoring the wrong source.
        editorClips = ["wrong-source@0..10"];
        revision = 3;
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Insert" : "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewInsertMedia(media.handle);
  assert.equal(preview.operation, "insert");
  assert.deepEqual(preview.insertionTime, { value: "4", timescale: "1" });
  const result = await adapter.executeInsertMedia(preview.previewToken);
  assert.equal(result.verification.verified, false);
  assert.deepEqual(result.afterDuration, { value: "15", timescale: "1" });
  assert.equal(result.afterRevision.id, "rev-2");
  assert.equal(scripts.filter((script) => script.includes('set targetIdentity to "browser-1"')).length >= 2, true);

  const outcomes = await Promise.allSettled([adapter.undo(result.operationId), adapter.undo(result.operationId)]);
  assert.equal(outcomes.every((outcome) => outcome.status === "rejected"), true);
  assert.ok(outcomes.some((outcome) => outcome.status === "rejected" && /UNDO_UNCERTAIN/.test(String(outcome.reason))));
  assert.equal(undoCalls, 1);
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_UNCERTAIN/);
  assert.deepEqual((await liveState()).sequence?.duration, { value: "10", timescale: "1" });
  assert.notDeepEqual(editorClips, baselineClips);
  assert.equal(scripts.some((script) => script.includes('click menu item "Undo Insert" of menu "Edit"')), true);
});

test("native media insertion fails closed when media selection or preview revision changes", async () => {
  let revision = 1;
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "10", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await assert.rejects(adapter.previewAppendMedia(media.handle), /MEDIA_SELECTION_REQUIRED/);
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  revision = 2;
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /PREVIEW_STALE/);
  assert.equal(scripts.some((script) => script.includes('keystroke "e"')), false);
});

test("native media insertion requires recovery after duration growth without a new revision", async () => {
  let revision = 1;
  let now = 0;
  let undoCalls = 0;
  let duration = "10";
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    now: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
    executor: async (script) => {
      if (script.includes("keystroke \"e\"")) duration = "15";
      if (script.includes('click menu item "Undo Append"')) {
        undoCalls += 1;
        duration = "10";
        revision = 3;
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, duration === "15" ? "Undo Append" : "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /recovery.*required/i);
  assert.equal(undoCalls, 0);
  assert.equal(revision, 1);
});

test("native media insertion does not undo an unrelated revision change", async () => {
  let revision = 1;
  let now = 0;
  let undoCalls = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: "10", timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    now: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
    executor: async (script) => {
      if (script.includes("keystroke \"e\"")) revision = 2;
      if (script.includes('click menu item "Undo Other"')) undoCalls += 1;
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo Other")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /FINAL_CUT_NATIVE_VERIFICATION_FAILED/);
  assert.equal(undoCalls, 0);
  assert.equal(revision, 2);
});

test("native media insertion does not retry an uncertain append focus error", async () => {
  let revision = 1;
  let duration = "10";
  let insertionCalls = 0;
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: {
      id: "sequence-1",
      name: "Edit",
      startTime: { value: "0", timescale: "1" },
      duration: { value: duration, timescale: "1" },
      frameDuration: { value: "1", timescale: "24" },
    },
    playheadTime: { value: "4", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('keystroke "e"')) {
        insertionCalls += 1;
        if (insertionCalls === 1) throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        duration = "15";
        revision = 2;
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes("timelineWindowAvailable") || script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo")
        : "";
    },
  });

  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /FINAL_CUT_NATIVE_PLACEMENT_OUTCOME_UNCERTAIN:.*recovery.*-1719/i);
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /PREVIEW_STALE/);
  assert.equal(insertionCalls, 1);
  assert.equal(scripts.filter((script) => script.includes('set targetIdentity to "browser-1"')).length, 2);
});

test("native Final Cut adapter targets one media occurrence and reports live playhead state", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "1", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview.mov", 1, true);
      if (script.includes("AXBrowserMedia")) return `Interview.mov${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) return `Interview.mov${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}20/1${separator}native:occurrence-1${recordSeparator}`;
      return "";
    },
  });

  const target = await adapter.targetMedia("Interview");
  assert.equal(target.status, "unique");
  assert.equal(target.media.name, "Interview.mov");
  assert.equal(target.media.identity, "browser-1");
  assert.equal(target.media.sourceIdentity, "media-source-1");
  assert.equal(target.occurrence.timelineOffset, 800);
  assert.equal(target.occurrence.sourceIdentity, "media-source-1");
  assert.equal(target.occurrence.identity, "native:occurrence-1");
  assert.deepEqual(target.target, {
    projectId: "project-1",
    sequenceId: "sequence-1",
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    timelineStartTime: { value: "0", timescale: "1" },
    frameDuration: { value: "1", timescale: "24" },
    mediaId: "media-source-1",
    occurrence: {
      id: "native:occurrence-1",
      mediaId: "media-source-1",
      startTime: { value: "0", timescale: "1" },
      durationTime: { value: "20", timescale: "1" },
    },
  });
  assert.equal(target.selected, true);
  assert.equal(target.playheadTime, "1/1");
  assert.equal(scripts.some((script) => script.includes("set value of searchField")), true);
  assert.equal(scripts.some((script) => script.includes("on browserRegion(candidatePosition, origin, mediaContext)") && script.includes("AXRow")), true);
  const occurrenceScript = scripts.find((script) => script.includes("collectTimelineClipMatches"));
  assert.ok(occurrenceScript);
  assert.equal(occurrenceScript.includes('candidateDescription contains ("Video-Clip:" & targetName)'), true);
  assert.equal(scripts.some((script) => script.includes("targetIdentity") && script.includes("AXPress")), true);
  assert.equal(scripts.some((script) => script.includes("on pressBrowserMedia(containerItem, depth, origin, inheritedContext, targetSourceIdentity, targetIdentity, browserPath)")), true);
});

test("native Final Cut media targeting rejects missing and ambiguous targets", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "1", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const makeAdapter = (browserOutput: string, occurrenceOutput = `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}20/1${separator}native:occurrence-1${recordSeparator}`) => new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes("AXBrowserMedia")) return browserOutput;
      if (script.includes('set sourceIdentity to "media-source-1"') && occurrenceOutput.includes("different-source")) return "";
      if (script.includes("set output to \"\"")) return occurrenceOutput;
      return "";
    },
  });

  await assert.rejects(makeAdapter("__FRAMEKIT_BROWSER_SCAN_EMPTY__").targetMedia("missing"), /FINAL_CUT_NATIVE_MEDIA_NOT_FOUND/);
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}Interview copy${separator}AXBrowserMedia${separator}browser-2${separator}media-source-2${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_AMBIGUOUS_TARGET/,
  );
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`, `${"Interview"}${separator}AXRow${separator}media-source-1${separator}40${recordSeparator}Interview${separator}AXRow${separator}media-source-1${separator}880${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_AMBIGUOUS_TARGET/,
  );
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`, `Interview${separator}AXRow${separator}media-source-1${separator}${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_OCCURRENCE_POSITION_UNAVAILABLE/,
  );
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE/,
  );
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`, `Interview${separator}AXRow${separator}different-source${separator}800${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_OCCURRENCE_NOT_FOUND/,
  );
  await assert.rejects(
    makeAdapter(`Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`, `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}20/1${recordSeparator}`).targetMedia("Interview"),
    /FINAL_CUT_NATIVE_OCCURRENCE_IDENTITY_UNAVAILABLE/,
  );
});

test("native Final Cut media targeting preserves Browser search failures", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) return "FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser media results were not accessible";
      return "";
    },
  });

  await assert.rejects(adapter.searchMedia("Interview"), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE/);
  await assert.rejects(adapter.targetMedia("Interview"), (error: unknown) => {
    assert.match(String(error), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE/);
    assert.doesNotMatch(String(error), /FINAL_CUT_NATIVE_MEDIA_NOT_FOUND/);
    return true;
  });
  assert.equal(scripts.some((script) => script.includes("collectTimelineClipMatches")), false);
  assert.equal(scripts.some((script) => script.includes('set targetIdentity to "')), false);
});

test("native Final Cut refuses a Blade write without live target scope", async () => {
  const recordSeparator = String.fromCharCode(30);
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) {
        return context(true, "Final Cut Pro", "Interview", 1, true);
      }
      if (script.includes("collectTimelineClipMatches")) {
        return `Interview${separator}AXRow${recordSeparator}`;
      }
      if (script.includes('click menu item "Blade"')) {
        bladeCalls += 1;
        throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
      }
      return "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);

  const preview = await adapter.previewBlade(occurrence.handle);
  await assert.rejects(adapter.executeBlade(preview.previewToken), /FINAL_CUT_NATIVE_TARGET_BINDING_UNAVAILABLE/);
  assert.equal(bladeCalls, 0);
});

test("native Blade rejects same-name wrong selected occurrence before dispatch", async () => {
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes('click menu item "Blade"')) bladeCalls++;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", "selected-B") : "";
    },
  });
  for (const nativeIdentity of ["selected-A", undefined]) {
    const occurrence = { handle: "occurrence-A", mediaHandle: "media-1", name: "Interview", nativeIdentity };
    (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
    await assert.rejects(adapter.previewBlade(occurrence.handle), /OCCURRENCE_HANDLE_STALE/);
  }
  assert.equal(bladeCalls, 0);
});

test("native Blade rejects changed preview scope and playhead before dispatch", async () => {
  for (const change of ["playhead", "project", "sequence", "revision", "selection"] as const) {
    let bladeCalls = 0;
    let current = boundNativeLiveState();
    let identity = "clip-1";
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => structuredClone(current),
      executor: async (script) => {
        if (script.includes('click menu item "Blade"')) bladeCalls++;
        return script.includes('set frontWindow to window "Final Cut Pro"')
          ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, "Undo", identity)
          : "";
      },
    });
    const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "clip-1" };
    (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
    const preview = await adapter.previewBlade(occurrence.handle);
    if (change === "playhead") current.playheadTime = { value: "1", timescale: "1" };
    if (change === "project") current.project.id = "project-2";
    if (change === "sequence") current.sequence.id = "sequence-2";
    if (change === "revision") current.revision = { ...current.revision, id: "rev-2", sequence: 2 };
    if (change === "selection") identity = "clip-2";
    await assert.rejects(adapter.executeBlade(preview.previewToken), /FINAL_CUT_NATIVE_PREVIEW_STALE/, change);
    assert.equal(bladeCalls, 0, change);
  }
});

test("native Blade never retries an uncertain dispatched command", async () => {
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async (script) => {
      if (script.includes('click menu item "Blade"')) {
        bladeCalls++;
        throw new Error("execution error: Final Cut is not frontmost (-1719)");
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true)
        : "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip" };
  (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
    (adapter as unknown as { mediaHandles: Map<string, unknown> }).mediaHandles.set("media-1", { handle: "media-1", name: "Interview", sourceIdentity: "browser-source" });
  const preview = await adapter.previewBlade(occurrence.handle);
  await assert.rejects(adapter.executeBlade(preview.previewToken), /BLADE_OUTCOME_UNCERTAIN.*do not retry.*-1719/);
  assert.equal(bladeCalls, 1);
  await assert.rejects(adapter.executeBlade(preview.previewToken), /PREVIEW_STALE/);
});

test("native Blade rechecks the playhead after occurrence validation", async () => {
  let executing = false;
  let executionReads = 0;
  let bladeCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => {
      const state = boundNativeLiveState();
      state.playheadTime = { value: executing && ++executionReads >= 4 ? "2" : "1", timescale: "1" };
      return state;
    },
    executor: async (script) => {
      if (script.includes('click menu item "Blade"')) bladeCalls++;
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true)
        : "";
    },
  });
  const occurrence = { handle: "occurrence-1", mediaHandle: "media-1", name: "Interview", nativeIdentity: "test:selected-clip", revision: "rev-1", sequenceId: "sequence-1", start: "0/1", duration: "10/1" };
  (adapter as unknown as { occurrenceHandles: Map<string, unknown> }).occurrenceHandles.set(occurrence.handle, occurrence);
  const preview = await adapter.previewBlade(occurrence.handle);
  executing = true;
  await assert.rejects(adapter.executeBlade(preview.previewToken), /FINAL_CUT_NATIVE_PREVIEW_STALE/);
  assert.equal(bladeCalls, 0);
});

test("native Final Cut media selection refocuses Final Cut without closing the extension window", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) {
        return context(true, "Final Cut Pro", "", 0, false);
      }
      if (script.includes("click at {(item 1 of origin) + 275") && script.includes("set frontmost to true")) {
        return "selected";
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return "";
    },
  });

  const [match] = await adapter.searchMedia("Interview");
  const selected = await adapter.selectMedia(match.handle);
  assert.equal(selected.target.kind, "browser-media");
  assert.equal(selected.readiness.targetKind, "browser-media");
  assert.equal(selected.readiness.targetBound, false);
  assert.equal(scripts.filter((script) => script.includes("set frontmost to true")).length >= 2, true);
  assert.equal(scripts.some((script) => script.includes('click button 1 of window "Framekit"')), false);
});

test("native Final Cut imports local video and audio, waits for Browser availability, and returns stable handles", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-import-"));
  const videoPath = join(directory, "interview.mov");
  const audioPath = join(directory, "music.wav");
  await writeFile(videoPath, "video fixture");
  await writeFile(audioPath, "audio fixture");

  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const scripts: string[] = [];
  const searchCalls = new Map<string, number>();
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": videoPath, "file:///imported/music.wav": audioPath }),
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        const name = script.includes("interview.mov") ? "interview.mov" : "music.wav";
        const calls = (searchCalls.get(name) ?? 0) + 1;
        searchCalls.set(name, calls);
        if (calls === 1) return "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
        return `${name}${separator}AXBrowserMedia${separator}browser-${name}${separator}file:///imported/${name}${recordSeparator}`;
      }
      return "";
    },
  });

  const video = await adapter.importMedia(videoPath, { expectedSourceDigest: sourceDigest(videoPath), expectedImportTarget: fixtureImportTarget });
  const audio = await adapter.importMedia(audioPath, { expectedSourceDigest: sourceDigest(audioPath), expectedImportTarget: fixtureImportTarget });
  assert.equal(video.name, "interview.mov");
  assert.equal(video.kind, "video");
  assert.equal(video.sourceIdentity, "file:///imported/interview.mov");
  assert.deepEqual(video.verification, {
    verified: true,
    stage: "post-import-browser-discovery",
    detail: "An independent observation bound the imported Browser identity to the original source and native target",
  });
  assert.equal(video.sourcePath, videoPath);
  assert.equal(audio.name, "music.wav");
  assert.equal(audio.kind, "audio");
  assert.equal(audio.sourceIdentity, "file:///imported/music.wav");
  assert.equal(audio.verification.verified, true);
  assert.equal(audio.sourcePath, audioPath);
  assert.notEqual(video.mediaHandle, audio.mediaHandle);
  assert.equal(searchCalls.get("interview.mov"), 2);
  assert.equal(scripts.filter((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")).length, 2);
  const importScript = scripts.find((script) => script.includes("FRAMEKIT_IMPORT_MEDIA"));
  assert.ok(importScript);
  assert.match(importScript, /window "Media Import"/);
  assert.match(importScript, /sheet 1 of mediaImportWindow/);
  assert.match(importScript, /text field 1 of goSheet/);
  assert.match(importScript, /keystroke "interview\.mov"/);
  assert.match(importScript, /click at \{\(item 1 of importWindowPosition\) \+ 400/);
  assert.match(importScript, /click importButton/);
  assert.match(importScript, /window "Processing Files"/);
  assert.match(importScript, /description of candidate as text/);
  assert.match(importScript, /button "Import All"/);

  const searched = await adapter.searchMedia("interview.mov");
  assert.equal(searched[0]?.handle, video.mediaHandle);
  const selected = await adapter.selectMedia(video.mediaHandle);
  assert.equal(selected.target.kind, "browser-media");
  assert.equal(selected.target.name, "interview.mov");
});

test("native media import is unavailable without independently observed source binding", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-import-binding-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "source fixture");
  const scripts: string[] = [];
  let searches = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searches += 1;
        return searches === 1 ? "" : `interview.mov${String.fromCharCode(31)}AXBrowserMedia${String.fromCharCode(31)}browser-1${String.fromCharCode(31)}unrelated-source${String.fromCharCode(30)}`;
      }
      return "";
    },
  });
  try {
    await assert.rejects(adapter.importMedia(sourcePath), /CAPABILITY_UNAVAILABLE.*source/i);
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("directory import does not dispatch when source observation is unavailable", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-directory-binding-"));
  await writeFile(join(directory, "interview.mov"), "source fixture");
  const scripts: string[] = [];
  let searches = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searches += 1;
        return searches === 1 ? "" : `interview.mov${String.fromCharCode(31)}AXBrowserMedia${String.fromCharCode(31)}browser-1${String.fromCharCode(31)}unrelated-source${String.fromCharCode(30)}`;
      }
      return "";
    },
  });
  try {
    const preview = await adapter.previewImportMediaDirectory(directory);
    const result = await adapter.executeImportMediaDirectory(preview.previewToken, true);
    assert.equal(result.importedCount, 0);
    assert.equal(result.failedCount, 1);
    assert.match(JSON.stringify(result), /CAPABILITY_UNAVAILABLE.*source/i);
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native import rejects independently observed source and target mismatches", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-import-observation-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "source fixture");
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence", revision: "revision" };
  try {
    for (const mismatch of ["source", "identity", "target", "revision", "active-target"] as const) {
      let searches = 0;
      let targetReads = 0;
      const observer = {
        captureTarget: async () => {
          targetReads += 1;
          return mismatch === "active-target" && targetReads > 2 ? { ...target, projectId: "changed-project" } : target;
        },
        observeImportedSource: async () => ({ online: true,
          sourceIdentity: mismatch === "identity" ? "different" : "browser-source",
          originalSourcePath: mismatch === "source" ? join(directory, "other.mov") : sourcePath,
          target: { ...target, ...(mismatch === "target" ? { eventId: "other-event" } : {}), ...(mismatch === "revision" ? { revision: "other-revision" } : {}) },
        }),
      };
      const options = {
        enabled: true,
        importSourceObserver: observer,
        executor: async (script: string) => {
          if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
          if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
          if (script.includes("AXBrowserMedia")) {
            searches += 1;
            return searches === 1 ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__" : `interview.mov${String.fromCharCode(31)}AXBrowserMedia${String.fromCharCode(31)}browser-1${String.fromCharCode(31)}browser-source${String.fromCharCode(30)}`;
          }
          return "";
        },
      };
      const adapter = new FinalCutNativeAutomationAdapter(options);
      await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: target }), (error: unknown) => {
        assert.ok(error instanceof NativeFinalCutMediaImportError);
        assert.equal(error.code, "FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH");
        assert.equal(error.details.partialImportPossible, true);
        return true;
      }, mismatch);
      const unverifiedHandle = "media-import-" + createHash("sha256").update("browser-source").digest("hex").slice(0, 24);
      await assert.rejects(adapter.selectMedia(unverifiedHandle), /FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native import requires the independently observed target to match approval before dispatch", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-import-approved-target-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "source fixture");
  const target = { libraryId: "library", eventId: "event", projectId: "project", sequenceId: "sequence", revision: "revision" };
  const scripts: string[] = [];
  let searches = 0;
  const options = {
    enabled: true,
    importSourceObserver: {
      captureTarget: async () => target,
      observeImportedSource: async () => ({ online: true, sourceIdentity: "browser-source", originalSourcePath: sourcePath, target }),
    },
    executor: async (script: string) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searches += 1;
        return searches === 1 ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__" : `interview.mov${String.fromCharCode(31)}AXBrowserMedia${String.fromCharCode(31)}browser-1${String.fromCharCode(31)}browser-source${String.fromCharCode(30)}`;
      }
      return "";
    },
  };
  try {
    const adapter = new FinalCutNativeAutomationAdapter(options);
    await assert.rejects(adapter.importMedia(sourcePath), /TARGET_MISMATCH|CAPABILITY_UNAVAILABLE/);
    await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: { ...target, eventId: "wrong-event" } } as never), /TARGET_MISMATCH/);
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native import stops before dispatch if the approved target changes during Browser discovery", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-import-target-drift-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "source fixture");
  let discovered = false;
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: {
      captureTarget: async () => discovered ? { ...fixtureImportTarget, eventId: "other-event" } : fixtureImportTarget,
      observeImportedSource: async () => ({ online: true, sourceIdentity: "browser-source", originalSourcePath: sourcePath, target: fixtureImportTarget }),
    },
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) { discovered = true; return "__FRAMEKIT_BROWSER_SCAN_EMPTY__"; }
      return "";
    },
  });
  try {
    await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget }), (error: unknown) => {
      assert.ok(error instanceof NativeFinalCutMediaImportError);
      assert.equal(error.code, "TARGET_MISMATCH");
      assert.equal(error.details.partialImportPossible, false);
      return true;
    });
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native directory import rechecks later files against approved bytes during a batch", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-directory-bytes-"));
  const first = join(directory, "a.mov");
  const next = join(directory, "b.mov");
  try {
    await writeFile(first, "first");
    await writeFile(next, "approved");
    let dispatches = 0;
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      importSourceObserver: fixtureImportSourceObserver({ first }),
      executor: async script => {
        if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
        if (script.includes("FRAMEKIT_IMPORT_MEDIA")) {
          dispatches++;
          await writeFile(next, "altered!");
          return "import-requested";
        }
        if (script.includes("set value of searchField to searchQuery")) {
          return dispatches ? ["a.mov", "AXBrowserMedia", "first", "first"].join(separator) + "\x1e" : "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
        }
        return "";
      },
    });
    const preview = await adapter.previewImportMediaDirectory(directory, { expectedImportTarget: fixtureImportTarget });
    assert.equal(preview.files[1]?.sourceDigest, sourceDigest(next));
    preview.files[1]!.sourceDigest = createHash("sha256").update("altered!").digest("hex");
    const result = await adapter.executeImportMediaDirectory(preview.previewToken, true);
    assert.equal(result.importedCount, 1);
    assert.equal(result.failedCount, 1);
    assert.match(JSON.stringify(result), /FINAL_CUT_NATIVE_MEDIA_IMPORT_SOURCE_MISMATCH/);
    assert.equal(dispatches, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("directory preview binds approved import target and rejects missing approval", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-directory-approved-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "source fixture");
  const scripts: string[] = [];
  let searches = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "browser-source": sourcePath }),
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searches += 1;
        return searches === 1 ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__" : `interview.mov${String.fromCharCode(31)}AXBrowserMedia${String.fromCharCode(31)}browser-1${String.fromCharCode(31)}browser-source${String.fromCharCode(30)}`;
      }
      return "";
    },
  });
  try {
    const unapproved = await adapter.previewImportMediaDirectory(directory);
    await assert.rejects(adapter.executeImportMediaDirectory(unapproved.previewToken, true), /TARGET_MISMATCH/);
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
    const requested = { ...fixtureImportTarget };
    const preview = await adapter.previewImportMediaDirectory(directory, { expectedImportTarget: requested });
    assert.deepEqual(preview.expectedImportTarget, fixtureImportTarget);
    requested.eventId = "changed-after-preview";
    const result = await adapter.executeImportMediaDirectory(preview.previewToken, true);
    assert.equal(result.importedCount, 1);
    assert.equal(result.failedCount, 0);
    assert.equal(scripts.filter((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native capabilities do not advertise source-verified import without source observation", () => {
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true, executor: async () => "" });
  assert.equal(adapter.capabilities().mediaImport, false);
});

test("native Final Cut expands a user-home path before validating and importing it", async () => {
  const homeDirectory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-home-"));
  const sourcePath = join(homeDirectory, "home-import.mov");
  await writeFile(sourcePath, "video fixture");

  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let searchCalls = 0;
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/home-import.mov": sourcePath }),
    homeDirectory,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searchCalls += 1;
        return searchCalls === 1
          ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__"
          : `home-import.mov${separator}AXBrowserMedia${separator}browser-home${separator}file:///imported/home-import.mov${recordSeparator}`;
      }
      return "";
    },
  });

  try {
    const requestedPath = "~/home-import.mov";
    const imported = await adapter.importMedia(requestedPath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget });

    assert.equal(imported.sourcePath, sourcePath);
    assert.equal(imported.name, "home-import.mov");
    const importScript = scripts.find((script) => script.includes("FRAMEKIT_IMPORT_MEDIA"));
    assert.ok(importScript);
    assert.match(importScript, new RegExp(dirname(sourcePath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(importScript.includes(requestedPath), false);
  } finally {
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

test("native Final Cut resolves relative paths from the process cwd", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-relative-"));
  const sourcePath = join(directory, "relative-import.mov");
  await writeFile(sourcePath, "video fixture");

  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let searchCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/relative-import.mov": sourcePath }),
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searchCalls += 1;
        return searchCalls === 1
          ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__"
          : `relative-import.mov${separator}AXBrowserMedia${separator}browser-relative${separator}file:///imported/relative-import.mov${recordSeparator}`;
      }
      return "";
    },
  });

  try {
    const imported = await adapter.importMedia(relative(process.cwd(), sourcePath), { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget });

    assert.equal(imported.sourcePath, sourcePath);
    assert.equal(imported.name, "relative-import.mov");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native Final Cut previews top-level supported video files in deterministic order without native mutation", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-directory-preview-"));
  await writeFile(join(directory, "zulu.mov"), "video fixture");
  await writeFile(join(directory, "alpha.MP4"), "video fixture");
  await writeFile(join(directory, "middle.m4v"), "video fixture");
  await writeFile(join(directory, "ignored.wav"), "audio fixture");
  await writeFile(join(directory, "ignored.txt"), "text fixture");
  await mkdir(join(directory, "nested"));
  await writeFile(join(directory, "nested", "nested.mov"), "video fixture");

  let nativeExecutorCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async () => {
      nativeExecutorCalls += 1;
      return "";
    },
  });

  const preview = await adapter.previewImportMediaDirectory(directory);

  assert.deepEqual(preview.files, [
    { sourcePath: join(directory, "alpha.MP4"), sourceDigest: sourceDigest(join(directory, "alpha.MP4")), name: "alpha.MP4", kind: "video" },
    { sourcePath: join(directory, "middle.m4v"), sourceDigest: sourceDigest(join(directory, "middle.m4v")), name: "middle.m4v", kind: "video" },
    { sourcePath: join(directory, "zulu.mov"), sourceDigest: sourceDigest(join(directory, "zulu.mov")), name: "zulu.mov", kind: "video" },
  ]);
  assert.equal(preview.directoryPath, directory);
  assert.equal(nativeExecutorCalls, 0);
});

test("native Final Cut directory import fails closed and reports partial completion per file", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true });
  await assert.rejects(
    adapter.previewImportMediaDirectory(""),
    /INVALID_OPERATION: local media directory path cannot be empty/,
  );

  const emptyDirectory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-directory-empty-"));
  const emptyPreview = await adapter.previewImportMediaDirectory(emptyDirectory);
  assert.deepEqual(emptyPreview.files, []);
  const emptyResult = await adapter.executeImportMediaDirectory(emptyPreview.previewToken, true);
  assert.equal(emptyResult.status, "completed");
  assert.equal(emptyResult.partial, false);
  assert.deepEqual(emptyResult.results, []);

  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-directory-partial-"));
  const importedPath = join(directory, "a-imported.mov");
  const failedPath = join(directory, "z-failed.mp4");
  await writeFile(importedPath, "video fixture");
  await writeFile(failedPath, "video fixture");
  await assert.rejects(
    adapter.previewImportMediaDirectory(importedPath),
    /FINAL_CUT_NATIVE_MEDIA_DIRECTORY_UNAVAILABLE: .* is not a directory/,
  );
  const importedPaths: string[] = [];
  adapter.importMedia = async (sourcePath: string) => {
    importedPaths.push(sourcePath);
    if (sourcePath === failedPath) {
      throw new NativeFinalCutMediaImportError(
        "FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT",
        "Final Cut did not expose the imported Browser asset",
        {
          stage: "post-import-browser-discovery",
          elapsedMs: 420,
          stageElapsedMs: 300,
          partialImportPossible: true,
          diagnostics: "Browser > Events",
        },
      );
    }
    return {
      mediaHandle: "media-imported",
      sourceDigest: sourceDigest(sourcePath),
      sourcePath,
      sourceIdentity: `file:///imported/${sourcePath.split("/").pop()}`,
      name: "a-imported.mov",
      kind: "video",
      verification: {
        verified: true,
        stage: "post-import-browser-discovery",
        detail: "Final Cut exposed one newly imported Browser asset with immutable source identity",
      },
    };
  };

  const preview = await adapter.previewImportMediaDirectory(directory);
  await assert.rejects(
    adapter.executeImportMediaDirectory(preview.previewToken, false),
    /FINAL_CUT_NATIVE_CONFIRMATION_REQUIRED/,
  );
  const result = await adapter.executeImportMediaDirectory(preview.previewToken, true);
  assert.deepEqual(importedPaths, [importedPath, failedPath]);
  assert.equal(result.status, "partial");
  assert.equal(result.partial, true);
  assert.equal(result.importedCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.results[0]?.status, "imported");
  assert.equal(result.results[0]?.sourcePath, importedPath);
  assert.equal(result.results[1]?.status, "failed");
  assert.equal(result.results[1]?.sourcePath, failedPath);
  assert.equal(result.results[1]?.error?.details?.partialImportPossible, true);
});

test("directory import stops after an uncertain file outcome", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-directory-uncertain-"));
  const first = join(directory, "a.mov");
  const second = join(directory, "b.mov");
  await writeFile(first, "first fixture");
  await writeFile(second, "second fixture");
  const attempted: string[] = [];
  let unclassified = false;
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true });
  adapter.importMedia = async (sourcePath: string) => {
    attempted.push(sourcePath);
    if (unclassified) throw new Error("unclassified provider failure");
    throw new NativeFinalCutMediaImportError("FINAL_CUT_NATIVE_MEDIA_IMPORT_TIMEOUT", "outcome unknown", {
      stage: "native-import-ui", elapsedMs: 20, stageElapsedMs: 20, partialImportPossible: true,
    });
  };
  try {
    for (unclassified of [false, true]) {
      attempted.length = 0;
      const preview = await adapter.previewImportMediaDirectory(directory);
      const result = await adapter.executeImportMediaDirectory(preview.previewToken, true);
      assert.deepEqual(attempted, [first]);
      assert.equal(result.status, "failed");
      assert.equal(result.failedCount, 1);
      assert.equal(result.notAttemptedCount, 1);
      assert.equal(result.results[0]?.status, "failed");
      assert.equal(result.results[1]?.status, "not-attempted");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native Final Cut rejects directory imports when files change after preview", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-directory-stale-"));
  const replacedPath = join(directory, "replaced.mov");
  const deletedPath = join(directory, "deleted.mp4");
  await writeFile(replacedPath, "original video fixture");
  await writeFile(deletedPath, "video fixture");

  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true });
  let importCalls = 0;
  adapter.importMedia = async (sourcePath: string) => {
    importCalls += 1;
    return {
      mediaHandle: "media-imported",
      sourceDigest: sourceDigest(sourcePath),
      sourcePath,
      sourceIdentity: `file:///imported/${sourcePath.split("/").pop()}`,
      name: sourcePath.split("/").pop()!,
      kind: "video",
      verification: {
        verified: true,
        stage: "post-import-browser-discovery",
        detail: "Final Cut exposed one newly imported Browser asset with immutable source identity",
      },
    };
  };

  const replacementPreview = await adapter.previewImportMediaDirectory(directory);
  await writeFile(replacedPath, "replacement video fixture with different contents");
  await assert.rejects(
    adapter.executeImportMediaDirectory(replacementPreview.previewToken, true),
    /FINAL_CUT_NATIVE_PREVIEW_STALE: media directory contents changed after preview/,
  );
  assert.equal(importCalls, 0);

  const deletionPreview = await adapter.previewImportMediaDirectory(directory);
  await unlink(deletedPath);
  await assert.rejects(
    adapter.executeImportMediaDirectory(deletionPreview.previewToken, true),
    /FINAL_CUT_NATIVE_PREVIEW_STALE: media directory contents changed after preview/,
  );
  assert.equal(importCalls, 0);
});

test("native Final Cut keeps an imported media handle usable after an unrelated Browser search", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-stable-handle-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "video fixture");

  const recordSeparator = String.fromCharCode(30);
  let interviewSearches = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": sourcePath }),
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("set targetIdentity to")) {
        const selectsBySourceIdentity = script.includes('set targetSourceIdentity to "file:///imported/interview.mov"')
          && script.includes("candidateSourceIdentity is targetSourceIdentity")
          && script.includes("pressBrowserMedia(browserRoot");
        if (!selectsBySourceIdentity) {
          throw new Error("selection used stale Browser geometry");
        }
        return "selected";
      }
      if (script.includes("AXBrowserMedia") && script.includes("interview.mov")) {
        interviewSearches += 1;
        return interviewSearches === 1
          ? "__FRAMEKIT_BROWSER_SCAN_EMPTY__"
          : `interview.mov${separator}AXBrowserMedia${separator}browser-interview${separator}file:///imported/interview.mov${recordSeparator}`;
      }
      if (script.includes("AXBrowserMedia") && script.includes("other.mov")) {
        return `other.mov${separator}AXBrowserMedia${separator}browser-other${separator}file:///library/other.mov${recordSeparator}`;
      }
      return "";
    },
  });

  const imported = await adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget });
  const unrelated = await adapter.searchMedia("other.mov");
  assert.equal(unrelated[0]?.name, "other.mov");

  const selected = await adapter.selectMedia(imported.mediaHandle);
  assert.equal(selected.target.kind, "browser-media");
  assert.equal(selected.target.name, "interview.mov");
});

test("native Final Cut ignores a pre-existing same-name Browser item during import", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-identity-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "video fixture");

  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const existingIdentity = "file:///existing/interview.mov";
  const importedIdentity = "file:///imported/interview.mov";
  let searchCalls = 0;
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": sourcePath }),
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searchCalls += 1;
        const existing = `interview.mov${separator}AXBrowserMedia${separator}browser-existing${separator}${existingIdentity}${recordSeparator}`;
        if (searchCalls < 3) return existing;
        return `${existing}interview.mov${separator}AXBrowserMedia${separator}browser-imported${separator}${importedIdentity}${recordSeparator}`;
      }
      return "";
    },
  });

  const imported = await adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget });
  const matches = await adapter.searchMedia("interview.mov");
  const existing = matches.find((match) => match.sourceIdentity === existingIdentity);
  const newlyImported = matches.find((match) => match.sourceIdentity === importedIdentity);
  assert.ok(existing);
  assert.ok(newlyImported);
  assert.equal(newlyImported.handle, imported.mediaHandle);
  assert.notEqual(existing.handle, newlyImported.handle);
});

test("native Final Cut rejects synthetic Browser identities during import", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-synthetic-identity-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "video fixture");

  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let searchCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": sourcePath }),
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("AXBrowserMedia")) {
        searchCalls += 1;
        if (searchCalls === 1) return "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
        return `interview.mov${separator}AXBrowserMedia${separator}browser-interview${separator}fcp-ax://browser/events/1|AXBrowserMedia|interview.mov${recordSeparator}`;
      }
      return "";
    },
  });

  await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget }), (error) => {
    assert.ok(error instanceof NativeFinalCutMediaImportError);
    assert.equal(error.code, "FINAL_CUT_NATIVE_MEDIA_IMPORT_IDENTITY_UNAVAILABLE");
    assert.equal(error.details.stage, "post-import-browser-discovery");
    assert.equal(error.details.partialImportPossible, true);
    return true;
  });
});

test("native Final Cut import reports staged Browser discovery timeout diagnostics", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-id-unavailable-"));
  const sourcePath = join(directory, "blue-steel-guitar.wav");
  await writeFile(sourcePath, "audio fixture");

  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": sourcePath }),
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    mediaImportDiscoveryTimeoutMs: 20,
    mediaImportPollMs: 10,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) return "import-requested";
      if (script.includes("collectBrowserMediaDiagnostics")) return `AXRow${separator}blue-steel-guitar.wav${separator}Media item${separator}false${separator}${separator}(100, 200), (300, 80)${separator}Browser > Events${String.fromCharCode(30)}`;
      if (script.includes("set value of searchField to searchQuery")) return "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
      return "";
    },
  });

  await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget }), (error) => {
    assert.ok(error instanceof NativeFinalCutMediaImportError);
    assert.equal(error.details.stage, "post-import-browser-discovery");
    assert.equal(error.details.elapsedMs, 20);
    assert.equal(error.details.stageElapsedMs, 20);
    assert.equal(error.details.partialImportPossible, true);
    assert.match(error.details.diagnostics ?? "", /^AXRow/);
    const message = String(error);
    assert.match(message, /FINAL_CUT_NATIVE_MEDIA_IMPORT_DISCOVERY_TIMEOUT/);
    assert.match(message, /stage=post-import-browser-discovery/);
    assert.match(message, /partialImportPossible=true/);
    assert.match(message, /elapsedMs=20/);
    assert.match(message, /diagnostics=AXRow/);
    return true;
  });
});

test("native Final Cut import aborts a stalled native executor at its deadline", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-timeout-"));
  const sourcePath = join(directory, "interview.mov");
  await writeFile(sourcePath, "video fixture");

  let aborted = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver({ "file:///imported/interview.mov": sourcePath }),
    mediaImportTimeoutMs: 20,
    executor: async (script, options) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) return "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
      if (script.includes("FRAMEKIT_IMPORT_MEDIA")) {
        await new Promise<never>((_, reject) => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("native executor aborted"));
          }, { once: true });
        });
      }
      return "";
    },
  });

  await assert.rejects(adapter.importMedia(sourcePath, { expectedSourceDigest: sourceDigest(sourcePath), expectedImportTarget: fixtureImportTarget }), (error) => {
    const message = String(error);
    assert.match(message, /FINAL_CUT_NATIVE_MEDIA_IMPORT_TIMEOUT/);
    assert.match(message, /stage=native-import-ui/);
    assert.match(message, /partialImportPossible=true/);
    return true;
  });
  assert.equal(aborted, true);
});

test("native Final Cut rejects an unavailable local media path before opening import UI", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver(),
    executor: async (script) => {
      scripts.push(script);
      return "";
    },
  });

  await assert.rejects(adapter.importMedia("/tmp/framekit-media-does-not-exist.mov", { expectedImportTarget: fixtureImportTarget }), /FINAL_CUT_NATIVE_MEDIA_PATH_UNAVAILABLE/);
  assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
});

test("native Final Cut expands home paths and rejects ambiguous tilde paths", async () => {
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver(),
    executor: async (script) => {
      scripts.push(script);
      return "";
    },
  });
  const homePath = join(os.homedir(), "framekit-media-does-not-exist.mov");

  await assert.rejects(
    adapter.importMedia("~/framekit-media-does-not-exist.mov", { expectedImportTarget: fixtureImportTarget }),
    (error: unknown) => {
      assert.match(String(error), /FINAL_CUT_NATIVE_MEDIA_PATH_UNAVAILABLE/);
      assert.match(String(error), new RegExp(homePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return true;
    },
  );
  await assert.rejects(
    adapter.importMedia("~other/framekit-media-does-not-exist.mov", { expectedImportTarget: fixtureImportTarget }),
    /INVALID_OPERATION: local media path must be absolute or start with ~\//,
  );
});

test("native Final Cut reports directory media import guidance before opening import UI", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-native-media-import-directory-input-"));
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    importSourceObserver: fixtureImportSourceObserver(),
    executor: async (script) => {
      scripts.push(script);
      return "";
    },
  });

  try {
    await assert.rejects(adapter.importMedia(directory, { expectedImportTarget: fixtureImportTarget }), (error: unknown) => {
      assert.ok(error instanceof NativeFinalCutMediaImportDirectoryError);
      assert.equal(error.code, "FINAL_CUT_NATIVE_MEDIA_DIRECTORY_INPUT");
      assert.match(error.message, /editor\.native\.media\.import accepts one readable local media file/);
      assert.deepEqual(error.guidance, {
        previewTool: "editor.native.media.directory.preview",
        executeTool: "editor.native.media.directory.execute",
      });
      return true;
    });
    assert.equal(scripts.some((script) => script.includes("FRAMEKIT_IMPORT_MEDIA")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native Final Cut preserves explicit command errors over embedded frontmost guards", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE: Browser search field was not hit; source contains -1719 guard");
      return "";
    },
  });

  await assert.rejects(adapter.searchMedia("Interview"), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE/);
});

test("native Final Cut classifies AppleEvent timeouts explicitly", async () => {
  let clock = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    executor: async () => {
      throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: Final Cut Pro got an error: AppleEvent timed out (-1712)");
    },
  });

  const inspected = await adapter.inspect();
  assert.equal(inspected.available, false);
  assert.equal(inspected.error?.code, "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT");
  assert.match(inspected.error?.message ?? "", /did not respond to an AppleEvent/);
});

test("native Final Cut bounds a blocking timeline preflight AppleEvent", async () => {
  let aborted = false;
  const started = Date.now();
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativePreflightTimeoutMs: 2_000,
    executor: async (_script, options) => {
      return new Promise<never>((_, reject) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("native executor aborted"));
        }, { once: true });
      });
    },
  });

  const inspected = await adapter.inspect();
  assert.ok(Date.now() - started < 4_000);
  assert.equal(aborted, true);
  assert.equal(inspected.available, false);
  assert.equal(inspected.error?.code, "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT");

  // A response arriving exactly at the preflight deadline must not trigger
  // another poll. Exercise this path without relying on runner scheduling.
  let clock = 0;
  let calls = 0;
  const expiring = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async () => { assert.fail("deadline already reached"); },
    nativePreflightTimeoutMs: 100,
    executor: async () => {
      calls++;
      clock = 100;
      throw new Error("FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT: deadline reached");
    },
  });
  const focused = await expiring.focusTimeline();
  assert.equal(focused.error?.code, "FINAL_CUT_NATIVE_APPLE_EVENT_TIMEOUT");
  assert.equal(calls, 1);
});

test("native UI transactions pause and resume live connection supervision", async () => {
  const events: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    suspendLiveConnection: () => events.push("suspend"),
    resumeLiveConnection: () => events.push("resume"),
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return "";
    },
  });

  await adapter.searchMedia("Interview");
  assert.deepEqual(events, ["suspend", "resume"]);
});

test("shared native operation leases keep supervision paused across nested adapters", async () => {
  const events: string[] = [];
  const lease = createNativeOperationLease(
    () => events.push("suspend"),
    () => events.push("resume"),
  );
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativeOperationLease: lease,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "", 0, false);
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return "";
    },
  });

  lease.acquire();
  await adapter.searchMedia("Interview");
  lease.release();

  assert.deepEqual(events, ["suspend", "resume"]);
});

test("native Final Cut Blade previews expire and stale handles fail closed", async () => {
  let clock = 1_000;
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes('AXBrowserMedia')) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}0/1${separator}10/1${recordSeparator}`;
      return "";
    },
  });
  const [match] = await adapter.searchMedia("Interview");
  await assert.rejects(adapter.locateOccurrence("media-stale"), /MEDIA_HANDLE_STALE/);
  const located = await adapter.locateOccurrence(match.handle);
  const [occurrence] = located.occurrences;
  occurrence.nativeIdentity = "test:selected-clip";
  const preview = await adapter.previewBlade(occurrence.handle);
  clock += 31_000;
  await assert.rejects(adapter.executeBlade(preview.previewToken), /PREVIEW_STALE/);
});

test("native Final Cut rejects ambiguous occurrences and an out-of-range playhead", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const ambiguous = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes('AXBrowserMedia')) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}media-source-1${separator}40${separator}0/1${separator}10/1${recordSeparator}Interview${separator}AXRow${separator}media-source-1${separator}880${separator}10/1${separator}10/1${recordSeparator}`;
      return "";
    },
    liveState,
  });
  const [match] = await ambiguous.searchMedia("Interview");
  const located = await ambiguous.locateOccurrence(match.handle);
  assert.equal(located.status, "ambiguous");
  await assert.rejects(ambiguous.previewBlade(located.occurrences[0].handle), /AMBIGUOUS_OCCURRENCE/);

  const outOfRange = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes('AXBrowserMedia')) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) return `Interview${separator}AXRow${separator}media-source-1${separator}800${separator}10/1${separator}2/1${recordSeparator}`;
      return "";
    },
    liveState,
  });
  const [outOfRangeMatch] = await outOfRange.searchMedia("Interview");
  const outOfRangeOccurrence = (await outOfRange.locateOccurrence(outOfRangeMatch.handle)).occurrences[0];
  outOfRangeOccurrence.nativeIdentity = "test:selected-clip";
  await assert.rejects(outOfRange.previewBlade(outOfRangeOccurrence.handle), /PLAYHEAD_OUTSIDE_OCCURRENCE/);
});

test("native Final Cut previews and executes a primary-storyline delete range", async () => {
  let revision = 1;
  let duration = "20";
  let playhead = "0";
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:10:00")) playhead = "10";
      if (script.includes("00:00:15:00")) playhead = "15";
      if (script.includes("key code 51")) {
        duration = "15";
        revision = 2;
      }
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, duration === "15" ? "Undo Delete Range" : "Undo Existing Change");
      return "";
    },
  });

  const preview = await adapter.previewDeleteRange({
    start: { value: "10", timescale: "1" },
    end: { value: "15", timescale: "1" },
  });
  assert.equal(preview.operation, "delete-range");
  assert.deepEqual(preview.expectedAfterDuration, { value: "15", timescale: "1" });
  assert.match(preview.command, /Delete primary storyline range/);
  const result = await adapter.executeDeleteRange(preview.previewToken);
  assert.equal(result.verification.verified, true);
  assert.deepEqual(result.afterDuration, { value: "15", timescale: "1" });
  assert.equal(scripts.some((script) => script.includes("00:00:10:00")), true);
  assert.equal(scripts.some((script) => script.includes("00:00:15:00")), true);
  assert.equal(scripts.some((script) => script.includes("key code 51")), true);
  assert.equal(scripts.filter((script) => script.includes("timelineWindowAvailable")).length >= 3, true);
});

test("native range recovery restarts positioning before deleting", async () => {
  let revision = 1;
  let duration = "20";
  let playhead = "0";
  let preflightCalls = 0;
  let startPlayheadCalls = 0;
  let markStartCalls = 0;
  let endPlayheadCalls = 0;
  let deleteCalls = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) {
        preflightCalls += 1;
        return context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, duration === "15" ? "Undo Delete Range" : "Undo Existing Change");
      }
      if (script.includes("00:00:10:00")) {
        startPlayheadCalls += 1;
        playhead = "10";
      }
      if (script.includes("00:00:15:00")) {
        endPlayheadCalls += 1;
        playhead = "15";
      }
      if (script.includes('keystroke "i"')) {
        markStartCalls += 1;
        if (markStartCalls === 1) {
          throw new Error("FINAL_CUT_NATIVE_AUTOMATION_FAILED: execution error: Final Cut is not frontmost (-1719)");
        }
      }
      if (script.includes("key code 51")) {
        deleteCalls += 1;
        duration = "15";
        revision = 2;
      }
      return "";
    },
  });

  const preview = await adapter.previewDeleteRange({
    start: { value: "10", timescale: "1" },
    end: { value: "15", timescale: "1" },
  });
  const result = await adapter.executeDeleteRange(preview.previewToken);
  assert.equal(result.verification.verified, true);
  assert.equal(startPlayheadCalls, 2);
  assert.equal(markStartCalls, 2);
  assert.equal(endPlayheadCalls, 1);
  assert.equal(deleteCalls, 1);
  assert.equal(preflightCalls >= 4, true);
});

test("native Final Cut trim-to-duration deletes the tail and is idempotent when already short enough", async () => {
  let revision = 1;
  let duration = "20";
  let playhead = "0";
  const scripts: string[] = [];
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      scripts.push(script);
      if (script.includes("00:00:12:00")) playhead = "12";
      if (script.includes("00:00:20:00")) playhead = "20";
      if (script.includes("key code 51")) {
        duration = "12";
        revision = 2;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 0, duration === "12" ? "Undo Trim to Duration" : "Undo Existing Change")
        : "";
    },
  });

  const preview = await adapter.previewTrimToDuration({ value: "12", timescale: "1" });
  assert.deepEqual(preview.range.start, { value: "12", timescale: "1" });
  assert.deepEqual(preview.range.end, { value: "20", timescale: "1" });
  const result = await adapter.executeTrimToDuration(preview.previewToken);
  assert.equal(result.verification.verified, true);
  assert.deepEqual(result.afterDuration, { value: "12", timescale: "1" });
  assert.equal(scripts.filter((script) => script.includes("timelineWindowAvailable")).length >= 3, true);

  const noopPreview = await adapter.previewTrimToDuration({ value: "30", timescale: "1" });
  assert.deepEqual(noopPreview.range.start, { value: "0", timescale: "1" });
  assert.deepEqual(noopPreview.range.end, { value: "0", timescale: "1" });
  const noop = await adapter.executeTrimToDuration(noopPreview.previewToken);
  assert.equal(noop.verification.verified, true);
  assert.equal(noop.undoAvailable, false);
});

test("native trim rejects a changed target before mutation", async () => {
  let targetIdentity = "target-a";
  let duration = "20";
  let revision = 1;
  let deleteCalls = 0;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("key code 51")) {
        deleteCalls += 1;
        duration = "12";
        revision = 2;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, duration === "12" ? "Undo Trim to Duration" : "Undo Existing Change", targetIdentity)
        : "";
    },
  });

  const preview = await adapter.previewTrimToDuration({ value: "12", timescale: "1" });
  targetIdentity = "target-b";

  await assert.rejects(
    adapter.executeTrimToDuration(preview.previewToken),
    /FINAL_CUT_NATIVE_PREVIEW_STALE: native target changed/,
  );
  assert.equal(deleteCalls, 0);
  assert.equal((await liveState()).revision.id, "rev-1");
  assert.deepEqual((await liveState()).sequence.duration, { value: "20", timescale: "1" });
});

test("native trim Undo rejects a changed target identity", async () => {
  let duration = "20";
  let revision = 1;
  let targetIdentity = "target-a";
  let playhead = "0";
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("00:00:12:00")) playhead = "12";
      if (script.includes("00:00:20:00")) playhead = "20";
      if (script.includes("key code 51")) {
        duration = "12";
        revision = 2;
      }
      if (script.includes('click menu item "Undo Delete Range"')) {
        duration = "20";
        revision = 3;
        targetIdentity = "target-b";
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, duration === "12" ? "Undo Delete Range" : "Undo Existing Change", targetIdentity)
        : "";
    },
  });

  const preview = await adapter.previewTrimToDuration({ value: "12", timescale: "1" });
  const result = await adapter.executeTrimToDuration(preview.previewToken);

  await assert.rejects(
    adapter.undo(result.operationId),
    /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED: native target identity changed/,
  );
});

test("native trim verifies execution and Undo restoration", async () => {
  let duration = "20";
  let revision = 1;
  let playhead = "0";
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: playhead, timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
    revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(revision).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState,
    executor: async (script) => {
      if (script.includes("00:00:12:00")) playhead = "12";
      if (script.includes("00:00:20:00")) playhead = "20";
      if (script.includes("key code 51")) {
        duration = "12";
        revision = 2;
      }
      if (script.includes('click menu item "Undo Delete Range"')) {
        duration = "20";
        revision = 3;
      }
      return script.includes('set frontWindow to window "Final Cut Pro"')
        ? context(true, "Final Cut Pro", "Interview", 1, true, true, true, "timeline", 1, duration === "12" ? "Undo Delete Range" : "Undo Existing Change", "target-a")
        : "";
    },
  });

  const preview = await adapter.previewTrimToDuration({ value: "12", timescale: "1" });
  assert.equal(preview.targetIdentity, "target-a");
  const result = await adapter.executeTrimToDuration(preview.previewToken);
  assert.equal(result.afterDuration.value, "12");
  assert.equal(result.after.target.identity, "target-a");
  assert.equal(result.afterRevision.id, "rev-2");

  const undone = await adapter.undo(result.operationId);
  assert.equal(undone.verification.verified, true);
  assert.equal(undone.context.target.identity, "target-a");
  assert.equal((await liveState()).revision.id, "rev-3");
  assert.equal((await liveState()).sequence.duration.value, "20");
});

test("native Final Cut range previews reject invalid and stale ranges", async () => {
  let revision = "rev-1";
  let clock = 1_000;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: revision, sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    liveState,
    executor: async (script) => script.includes('set frontWindow to window "Final Cut Pro"')
      ? context(true, "Final Cut Pro", "Interview", 1, true)
      : "",
  });

  await assert.rejects(
    adapter.previewDeleteRange({ start: { value: "5", timescale: "1" }, end: { value: "5", timescale: "1" } }),
    /INVALID_OPERATION: delete range must have start before end/,
  );
  await assert.rejects(
    adapter.previewDeleteRange({ start: { value: "19", timescale: "1" }, end: { value: "21", timescale: "1" } }),
    /RANGE_OUT_OF_BOUNDS/,
  );
  const expiring = await adapter.previewDeleteRange({ start: { value: "5", timescale: "1" }, end: { value: "6", timescale: "1" } });
  clock += 31_000;
  await assert.rejects(adapter.executeDeleteRange(expiring.previewToken), /PREVIEW_STALE/);
  const preview = await adapter.previewDeleteRange({ start: { value: "5", timescale: "1" }, end: { value: "6", timescale: "1" } });
  revision = "rev-2";
  await assert.rejects(adapter.executeDeleteRange(preview.previewToken), /PREVIEW_STALE/);
});

test("native range execute re-runs preflight and fails closed before mutation", async () => {
  let clock = 0;
  let preflightReady = true;
  let deleteCommandIssued = false;
  const liveState = async () => ({
    project: { id: "project-1", name: "Edit" },
    sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
    playheadTime: { value: "0", timescale: "1" },
    sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" } },
    revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
  });
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    liveState,
    executor: async (script) => {
      if (script.includes("timelineWindowAvailable")) {
        return preflightReady
          ? context(true, "Final Cut Pro", "Interview", 1, true)
          : context(false, "", "", 0, false, false, false, "none");
      }
      if (script.includes("key code 51")) deleteCommandIssued = true;
      return "";
    },
  });

  const preview = await adapter.previewDeleteRange({
    start: { value: "5", timescale: "1" },
    end: { value: "6", timescale: "1" },
  });
  preflightReady = false;
  await assert.rejects(adapter.executeDeleteRange(preview.previewToken), /FINAL_CUT_NATIVE_NO_TIMELINE_WINDOW/);
  assert.equal(deleteCommandIssued, false);
});

test("canonical native occurrence discovery does not select before target validation", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let mouseCalls = 0;
  let discoveryScript = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativeMouseExecutor: async () => { mouseCalls += 1; },
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) {
        discoveryScript = script;
        return `Interview${separator}AXLayoutItem${separator}media-source-1${separator}800${separator}0/1${separator}10/1${separator}native-occurrence-1${recordSeparator}`;
      }
      return "";
    },
  });
  // Simulate the production adapter's native-selection capability with a fake executor.
  Object.defineProperty(adapter, "canDriveNativeMouse", { value: true });
  const [match] = await adapter.searchMedia("Interview");
  assert.equal(adapter.capabilities().timelineOccurrenceSourceBinding, false);
  const capabilities = adapter.capabilities.bind(adapter);
  Object.defineProperty(adapter, "capabilities", { value: () => ({ ...capabilities(), timelineOccurrenceSourceBinding: true }) });
  const located = await adapter.locateOccurrenceForCanonicalTarget(match.handle);
  assert.equal(located.status, "unique");
  assert.equal(located.occurrences[0]?.identity, "native-occurrence-1");
  assert.equal(mouseCalls, 0);
  assert.doesNotMatch(discoveryScript, /candidateRole & \(ASCII character 31\) & sourceIdentity &/);
  assert.doesNotMatch(discoveryScript, /Zoom to Fit/);
});

test("native target lookup rejects an occurrence with unobserved source identity", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "20", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "1", timescale: "1" },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview.mov", 1, true);
      if (script.includes("AXBrowserMedia")) return `Interview.mov${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) return `Interview.mov${separator}AXLayoutItem${separator}${separator}800${separator}0/1${separator}20/1${separator}native-occurrence-1${recordSeparator}`;
      return "";
    },
  });
  await assert.rejects(adapter.targetMedia("Interview.mov"), /FINAL_CUT_NATIVE_MEDIA_ID_UNAVAILABLE.*source/i);
});

test("incomplete occurrence scans fail before a candidate can be selected", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let mouseCalls = 0;
  let discoveryScript = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    nativeMouseExecutor: async () => { mouseCalls += 1; },
    executor: async (script) => {
      if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
      if (script.includes("collectTimelineClipMatches")) {
        discoveryScript = script;
        throw new Error("FINAL_CUT_NATIVE_OCCURRENCE_SCAN_INCOMPLETE: a timeline node could not be inspected");
      }
      return "";
    },
  });
  Object.defineProperty(adapter, "canDriveNativeMouse", { value: true });
  const [match] = await adapter.searchMedia("Interview");
  await assert.rejects(adapter.locateOccurrence(match.handle), /FINAL_CUT_NATIVE_OCCURRENCE_SCAN_INCOMPLETE/);
  assert.equal(mouseCalls, 0);
  assert.match(discoveryScript, /on error[^\n]*\n\s*error "FINAL_CUT_NATIVE_OCCURRENCE_SCAN_INCOMPLETE/);
  assert.match(discoveryScript, /if depth > 12 then error/);
  assert.match(discoveryScript, /if candidateRole is "AXLayoutItem" and candidateDescription is "" then error/);
  assert.match(discoveryScript, /if candidateStart is "" or candidateDuration is "" then error/);
});


test("canonical occurrence discovery stops before UI when source binding is unavailable", async () => {
  let calls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true, executor: async () => { calls += 1; return ""; } });
  await assert.rejects(adapter.locateOccurrenceForCanonicalTarget("media"), /CAPABILITY_UNAVAILABLE.*source/i);
  assert.equal(calls, 0);
});

test("canonical occurrence discovery does not retry a failed scan", async () => {
  const separator = String.fromCharCode(31);
  const recordSeparator = String.fromCharCode(30);
  let scans = 0;
  const adapter = new FinalCutNativeAutomationAdapter({ enabled: true, executor: async (script) => {
    if (script.includes('set frontWindow to window "Final Cut Pro"')) return context(true, "Final Cut Pro", "Interview", 1, true);
    if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${recordSeparator}`;
    if (script.includes("collectTimelineClipMatches")) { scans += 1; throw new Error("scan interrupted"); }
    return "";
  } });
  const capabilities = adapter.capabilities.bind(adapter);
  Object.defineProperty(adapter, "capabilities", { value: () => ({ ...capabilities(), timelineOccurrenceSourceBinding: true }) });
  const [match] = await adapter.searchMedia("Interview");
  await assert.rejects(adapter.locateOccurrenceForCanonicalTarget(match.handle), /scan interrupted/);
  assert.equal(scans, 1);
});

test("native media placement rejects a switched project before insertion", async () => {
  let projectId = "project-1";
  const scripts: string[] = [];
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: projectId, name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      scripts.push(script);
      if (script.includes('keystroke "w"')) throw new Error("unexpected insertion dispatch");
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo") : "";
    },
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewInsertMedia(media.handle);
  projectId = "project-2";
  await assert.rejects(adapter.executeInsertMedia(preview.previewToken), /FINAL_CUT_NATIVE_PREVIEW_STALE.*project/);
  assert.equal(scripts.some((script) => script.includes('keystroke "w"')), false);
  projectId = "";
  await assert.rejects(adapter.previewInsertMedia(media.handle), /CAPABILITY_UNAVAILABLE.*project/);
});

test("native media placement rechecks project after Browser reselection", async () => {
  let projectId = "project-1";
  let selections = 0;
  let dispatched = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: projectId, name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes('set targetIdentity to "browser-1"') && ++selections === 2) projectId = "project-2";
      if (script.includes('keystroke "w"')) { dispatched = true; throw new Error("unexpected insertion dispatch"); }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo") : "";
    },
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewInsertMedia(media.handle);
  await assert.rejects(adapter.executeInsertMedia(preview.previewToken), /FINAL_CUT_NATIVE_PREVIEW_STALE.*project/);
  assert.equal(dispatched, false);
});

test("native placement preview requires a sequence identity", async () => {
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => script.includes("AXBrowserMedia")
      ? `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`
      : script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo") : "",
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  await assert.rejects(adapter.previewAppendMedia(media.handle), /CAPABILITY_UNAVAILABLE.*sequence identity/);
});

test("native append rejects a changed sequence start before dispatch", async () => {
  let sequenceStart = "0";
  let dispatched = false;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: sequenceStart, timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: sequenceStart, timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes('keystroke "e"')) { dispatched = true; throw new Error("unexpected append dispatch"); }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo") : "";
    },
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  sequenceStart = "1";
  await assert.rejects(adapter.executeAppendMedia(preview.previewToken), /FINAL_CUT_NATIVE_PREVIEW_STALE.*insertion/);
  assert.equal(dispatched, false);
});

test("native media insertion never retries an uncertain focus failure after dispatch", async () => {
  let insertionCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
      revision: { id: "rev-1", sequence: 1, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes('keystroke "w"')) {
        insertionCalls++;
        if (insertionCalls === 1) throw new Error("execution error: Final Cut is not frontmost (-1719)");
        throw new Error("unexpected duplicate insertion");
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, "Undo") : "";
    },
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewInsertMedia(media.handle);
  await assert.rejects(adapter.executeInsertMedia(preview.previewToken), /FINAL_CUT_NATIVE_PLACEMENT_OUTCOME_UNCERTAIN:.*recovery.*-1719/i);
  assert.equal(insertionCalls, 1);
  await assert.rejects(adapter.executeInsertMedia(preview.previewToken), /PREVIEW_STALE/);
});

test("native placement refuses changed post-dispatch targets without undoing them", async () => {
  for (const changed of ["project", "sequence"] as const) {
    let projectId = "project-1";
    let sequenceId = "sequence-1";
    let revision = 1;
    let duration = "10";
    let undoCalls = 0;
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => ({
        project: { id: projectId, name: "Edit" },
        sequence: { id: sequenceId, name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
        playheadTime: { value: "4", timescale: "1" },
        sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
        revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(0).toISOString() },
      }),
      executor: async (script) => {
        if (script.includes('keystroke "e"')) {
          if (changed === "project") projectId = "project-2"; else sequenceId = "sequence-2";
          revision = 2;
          duration = "15";
        }
        if (script.includes('click menu item "Undo Append"')) undoCalls++;
        if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
        return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo") : "";
      },
    });
    const [media] = await adapter.searchMedia("Interview");
    await adapter.selectMedia(media.handle);
    const preview = await adapter.previewAppendMedia(media.handle);
    let operationId = "";
    await assert.rejects(adapter.executeAppendMedia(preview.previewToken), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /FINAL_CUT_NATIVE_PARTIAL_MUTATION/);
      operationId = (error as Error & { details: { operationId: string } }).details.operationId;
      return true;
    });
    await assert.rejects(adapter.undo(operationId), /FINAL_CUT_NATIVE_UNDO_.*(TARGET|SCOPE)/);
    assert.equal(undoCalls, 0, `${changed} switch must not undo the new target`);
  }
});

test("native placement undo does not replay an uncertain focus failure", async () => {
  let revision = 1;
  let duration = "10";
  let undoCalls = 0;
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => ({
      project: { id: "project-1", name: "Edit" },
      sequence: { id: "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
      playheadTime: { value: "4", timescale: "1" },
      sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
      revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(0).toISOString() },
    }),
    executor: async (script) => {
      if (script.includes('keystroke "e"')) { revision = 2; duration = "15"; }
      if (script.includes('click menu item "Undo Append"')) {
        undoCalls++;
        if (undoCalls === 1) throw new Error("execution error: Final Cut is not frontmost (-1719)");
        throw new Error("unexpected duplicate undo");
      }
      if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo") : "";
    },
  });
  const [media] = await adapter.searchMedia("Interview");
  await adapter.selectMedia(media.handle);
  const preview = await adapter.previewAppendMedia(media.handle);
  const result = await adapter.executeAppendMedia(preview.previewToken);
  await assert.rejects(adapter.undo(result.operationId), /-1719/);
  assert.equal(undoCalls, 1);
  await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_.*(UNCERTAIN|STALE)/);
  assert.equal(undoCalls, 1);
});

test("native placement undo rejects restored duration on a different target", async () => {
  for (const changed of ["project", "sequence"] as const) {
    let projectId = "project-1";
    let sequenceId = "sequence-1";
    let revision = 1;
    let duration = "10";
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => ({
        project: { id: projectId, name: "Edit" },
        sequence: { id: sequenceId, name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
        playheadTime: { value: "4", timescale: "1" },
        sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
        revision: { id: `rev-${revision}`, sequence: revision, timestamp: new Date(0).toISOString() },
      }),
      executor: async (script) => {
        if (script.includes('keystroke "e"')) { revision = 2; duration = "15"; }
        if (script.includes('click menu item "Undo Append"')) {
          if (changed === "project") projectId = "project-2"; else sequenceId = "sequence-2";
          revision = 3; duration = "10";
        }
        if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
        return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo") : "";
      },
    });
    const [media] = await adapter.searchMedia("Interview");
    await adapter.selectMedia(media.handle);
    const preview = await adapter.previewAppendMedia(media.handle);
    const result = await adapter.executeAppendMedia(preview.previewToken);
    await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED.*(project|sequence|target)/);
    await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_UNCERTAIN/);
  }
});


test("native Browser search distinguishes missing output from a completed empty scan", async () => {
  let output = "";
  let searchScript = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("set value of searchField to searchQuery")) { searchScript = script; return output; }
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
    },
  });
  await assert.rejects(adapter.searchMedia("missing"), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE.*missing.*output/i);
  output = "__FRAMEKIT_BROWSER_SCAN_EMPTY__";
  assert.deepEqual(await adapter.searchMedia("missing"), []);
  assert.match(searchScript, /if output is "" then return "__FRAMEKIT_BROWSER_SCAN_EMPTY__"/);
});


test("native Browser search marks unscanned descendants at its traversal limit", async () => {
  let searchScript = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async (script) => {
      if (script.includes("set value of searchField to searchQuery")) { searchScript = script; return "__FRAMEKIT_BROWSER_SCAN_EMPTY__"; }
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
    },
  });
  assert.deepEqual(await adapter.searchMedia("missing"), []);
  const traversal = searchScript.slice(searchScript.indexOf("on collectBrowserMedia("), searchScript.indexOf("end collectBrowserMedia"));
  assert.match(traversal, /if depth > maxDepth then[\s\S]*count of (?:remainingItems|unscannedItems)[\s\S]*__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__/i);
  assert.doesNotMatch(traversal, /if depth > maxDepth then return ""/);
});


test("native Browser search rejects incomplete scans instead of reporting empty or partial matches", async () => {
  const recordSeparator = String.fromCharCode(30);
  for (const prefix of ["", `Interview${separator}AXBrowserMedia${separator}browser-1${separator}source-1${recordSeparator}`]) {
    let searchScript = "";
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      executor: async (script) => {
        if (script.includes("set value of searchField to searchQuery")) {
          searchScript = script;
          return `${prefix}__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__${recordSeparator}`;
        }
        return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
      },
    });
    await assert.rejects(adapter.searchMedia("Interview"), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE.*incomplete/i);
    assert.match(searchScript, /__FRAMEKIT_BROWSER_SCAN_INCOMPLETE__/);
  }
});


test("native Browser search rejects malformed and truncated scan records", async () => {
  const recordSeparator = String.fromCharCode(30);
  const valid = `Interview${separator}AXBrowserMedia${separator}browser-1${separator}source-1${recordSeparator}`;
  for (const output of [
    "unexpected executor output",
    `unrelated${separator}AXRow${separator}id${recordSeparator}`,
    `${valid}Interview${separator}AXRow${separator}id`,
    `Interview${separator}AXRow${separator}id${separator}source${separator}extra${recordSeparator}`,
  ]) {
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      executor: async (script) => script.includes("set value of searchField to searchQuery")
        ? output
        : script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "",
    });
    await assert.rejects(adapter.searchMedia("Interview"), /FINAL_CUT_NATIVE_SEARCH_UNAVAILABLE.*malformed/i);
  }
});


test("native placement Undo rejects an interleaved context target before dispatch", async () => {
  for (const mismatch of ["project", "sequence", "revision-id", "revision-sequence"] as const) {
    let revision = 1;
    let duration = "10";
    let undoPhase = false;
    let observed = 0;
    let undoCalls = 0;
    const adapter = new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: async () => {
        const wrong = undoPhase && ++observed <= 2;
        return {
          project: { id: wrong && mismatch === "project" ? "other-project" : "project-1", name: "Edit" },
          sequence: { id: wrong && mismatch === "sequence" ? "other-sequence" : "sequence-1", name: "Edit", startTime: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" }, frameDuration: { value: "1", timescale: "24" } },
          playheadTime: { value: "4", timescale: "1" },
          sequenceTimeRange: { start: { value: "0", timescale: "1" }, duration: { value: duration, timescale: "1" } },
          revision: { id: wrong && mismatch === "revision-id" ? "other-revision" : `rev-${revision}`, sequence: wrong && mismatch === "revision-sequence" ? revision + 1 : revision, timestamp: new Date(revision).toISOString() },
        };
      },
      executor: async (script) => {
        if (script.includes('keystroke "e"')) { duration = "15"; revision = 2; }
        if (script.includes('click menu item "Undo Append"')) { undoCalls++; duration = "10"; revision = 3; }
        if (script.includes("AXBrowserMedia")) return `Interview${separator}AXBrowserMedia${separator}browser-1${separator}media-source-1${String.fromCharCode(30)}`;
        return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true, true, true, "timeline", 1, revision === 2 ? "Undo Append" : "Undo") : "";
      },
    });
    const [media] = await adapter.searchMedia("Interview");
    await adapter.selectMedia(media.handle);
    const preview = await adapter.previewAppendMedia(media.handle);
    const result = await adapter.executeAppendMedia(preview.previewToken);
    undoPhase = true;
    await assert.rejects(adapter.undo(result.operationId), /FINAL_CUT_NATIVE_UNDO_TARGET_CHANGED/);
    assert.equal(undoCalls, 0, mismatch);
  }
});

function browserReceipt(role: string, path?: string, id = "shared", name = "Clip.mov"): string {
  return [name, role, id, id, ...(path === undefined ? [] : [path])].join(separator) + String.fromCharCode(30);
}

test("native Browser search only groups direct decorations within one observed item", async () => {
  let output = "";
  let searchScript = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async script => {
      if (script.includes("set value of searchField to searchQuery")) { searchScript = script; return output; }
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
    },
  });
  output = browserReceipt("AXGroup", "root/1") + browserReceipt("AXStaticText", "root/1/1")
    + browserReceipt("AXImage", "root/1/2") + browserReceipt("AXRow", "root/2", "distinct");
  const matches = await adapter.searchMedia("Clip.mov");
  assert.deepEqual(matches.map(match => match.sourceIdentity), ["shared", "distinct"]);
  assert.equal(matches[0]!.role, "AXGroup");
  assert.notEqual(matches[0]!.handle, matches[1]!.handle);
  const traversal = searchScript.slice(searchScript.indexOf("on collectBrowserMedia("), searchScript.indexOf("end collectBrowserMedia"));
  assert.doesNotMatch(traversal, /seenIdentities does not contain|perform action "AXPress"/);
  assert.match(traversal, /candidatePath & \(ASCII character 30\)/);
  assert.match(searchScript, /value of searchField as text/);
  assert.match(searchScript, /unsupported Browser results layout/);
  for (const duplicate of [
    browserReceipt("AXGroup", "root/2"), browserReceipt("AXRow", "root/1/1"),
    browserReceipt("AXStaticText", "root/11/1"), browserReceipt("AXStaticText", "root/1/1/1"),
    browserReceipt("AXStaticText", "root/1/1", "shared", "Clip.mov copy"),
    browserReceipt("AXStaticText", "root/1"), browserReceipt("AXStaticText"),
  ]) {
    output = browserReceipt("AXGroup", "root/1") + duplicate;
    await assert.rejects(adapter.searchMedia("Clip.mov"), /FINAL_CUT_NATIVE_(AMBIGUOUS_TARGET|SEARCH_UNAVAILABLE)/);
    await assert.rejects(adapter.selectMedia(matches[0]!.handle), /FINAL_CUT_NATIVE_MEDIA_HANDLE_STALE/);
  }
});

test("native Browser search refuses repeated opaque identifiers and ambiguous empty receipts", async () => {
  let output = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    executor: async script => {
      if (script.includes("set value of searchField to searchQuery")) return output;
      return script.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
    },
  });
  for (const result of [
    browserReceipt("AXRow") + browserReceipt("AXRow"), browserReceipt("AXGroup") + browserReceipt("AXStaticText"),
    browserReceipt("AXUnknown"), browserReceipt("AXLink"), browserReceipt("AXListItem"), browserReceipt("AXRow", "root/0"), browserReceipt("AXRow", "root/1", "missing value"),
    browserReceipt("AXRow", "root/1", " shared "), browserReceipt("AXRow", "root/1") + browserReceipt("AXRow", "root/1", "other"),
    browserReceipt("AXRow", "root/1", "shared", "Unrelated"),
    "__FRAMEKIT_BROWSER_SCAN_EMPTY__" + String.fromCharCode(30) + browserReceipt("AXRow"),
  ]) {
    output = result;
    await assert.rejects(adapter.searchMedia("Clip.mov"), /FINAL_CUT_NATIVE_(AMBIGUOUS_TARGET|SEARCH_UNAVAILABLE|MEDIA_ID_UNAVAILABLE)/);
  }
});

test("selected Browser verification rejects synthetic identity, sibling aliasing and truncated reads", async () => {
  let output = "";
  let script = "";
  const adapter = new FinalCutNativeAutomationAdapter({
    enabled: true,
    liveState: async () => boundNativeLiveState(),
    executor: async value => {
      if (value.includes("selectedCandidateCount")) { script = value; return output; }
      return value.includes('set frontWindow to window "Final Cut Pro"') ? context(true, "Final Cut Pro", "", 0, true) : "";
    },
  });
  for (const result of [
    browserReceipt("AXGroup", "root/1", "fcp-ax://browser/root/1"),
    browserReceipt("AXRow", "root/1") + browserReceipt("AXRow", "root/2"),
    browserReceipt("AXGroup", "root/1").slice(0, -1),
  ]) {
    output = result;
    await assert.rejects(adapter.previewAppendSelectedMedia(), /FINAL_CUT_NATIVE_(AMBIGUOUS_TARGET|SEARCH_UNAVAILABLE|MEDIA_ID_UNAVAILABLE)/);
  }
  output = browserReceipt("AXRow", "root/1") + browserReceipt("AXStaticText", "root/1/1");
  const preview = await adapter.previewAppendSelectedMedia();
  assert.equal(preview.media.sourceIdentity, "shared");
  const traversal = script.slice(script.indexOf("on collectSelectedBrowserMedia("), script.indexOf("end collectSelectedBrowserMedia"));
  assert.doesNotMatch(traversal, /seenIdentities|Ignore inaccessible descendants/);
  assert.match(traversal, /if my browserItemRole\(candidateRole\) then\s+set candidateSelected to selected of candidate\s+if candidateSelected is not true and candidateSelected is not false then error "unreadable Browser selection"/);
  assert.match(traversal, /on error\s+error "incomplete Browser selection"/);
});
