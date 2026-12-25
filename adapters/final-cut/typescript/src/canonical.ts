import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  canonicalSnapshotDigest,
  canonicalTimelineMode,
  createProjectSelectionResult,
  projectSelectionMode,
  assertTimelineTargetReadAfterWrite,
  createTimelineTarget,
  resolveTimelineTarget,
  reconcileProjectCatalog,
  validateProjectCatalog,
  withCapabilityFamilies,
  CapabilityUnavailableError,
} from "@framekit/runtime";

import {
  type ContextRevision,
  type EditorChange,
  type EditorIdentity,
  type EditorLiveState,
  type EditOperation,
  type EditorPort,
  type LiveEditorStatePort,
  type ProjectCatalog,
  type ProjectSelection,
  type ProjectSelectionResult,
  type ProjectSelectionMode,
  type ProjectSnapshot,
  type RationalTime,
  type TimeRange,
  type RuntimeCapabilities,
  type CapabilityDescriptor,
  type CapabilityInspectionOptions,
  type WorkflowOperation,
} from "@framekit/runtime";
import type {
  NativeFinalCutEditor,
  NativeFinalCutOccurrenceSourceObservation,
} from "./native.js";
import { recoverCanonicalNativeMutation } from "./canonical-recovery.js";
import { verifyCanonicalReadback } from "./canonical-verification.js";
import { exactLocalSourcePath, FcpxmlDocumentAdapter, type FcpxmlTargetBinding } from "./fcpxml.js";

const execFile = promisify(execFileCallback);
const CANONICAL_APPLE_EVENT_TIMEOUT_MS = 30_000;

export interface CanonicalNativeMutationPort {
  renameSelectedClip(name: string): Promise<{ operationId: string; undoAvailable: boolean }>;
  trimSelectedClipToRange?(range: { start: RationalTime; end: RationalTime }): Promise<{ operationId: string; undoAvailable: boolean }>;
  addMarkerAtTime?(marker: { start: RationalTime; duration: RationalTime; name: string }): Promise<{ operationId: string; undoAvailable: boolean }>;
  rippleDeleteRange?(range: { start: RationalTime; end: RationalTime }): Promise<{ operationId: string; undoAvailable: boolean }>;
  setSelectedClipGain?(gainDb: number): Promise<{ operationId: string; undoAvailable: boolean }>;
  undo(operationId: string): Promise<{ undone: boolean; verification?: { verified: boolean } }>;
}

export type CanonicalNativeTargetResolver = ((
  clip: ProjectSnapshot["timeline"]["clips"][number],
  snapshot: ProjectSnapshot,
  liveRevision?: Pick<ContextRevision, "id" | "sequence">,
) => Promise<void>) & {
  trackNativeDispatch?<T>(operation: () => Promise<T>, onDispatch: () => void): Promise<T>;
  sourceBindingAvailable?: boolean;
};

export interface FinalCutBackgroundCatalogProvider {
  listProjects(): Promise<ProjectCatalog>;
  backend?: string;
}

export interface CanonicalRecoveryCheckpoint {
  projectId: string;
  sequenceId: string;
  baseRevision: string;
  beforeDigest: string;
  operation: string;
  expectedRestoreDigest?: string;
}

export interface CanonicalRecoveryGuard {
  assertClear(): Promise<void>;
  begin(checkpoint: CanonicalRecoveryCheckpoint): Promise<void>;
  complete(): Promise<void>;
}

export interface FinalCutCanonicalNativeProviderOptions {
  live: LiveEditorStatePort & {
    getIdentity(): Promise<EditorIdentity>;
    getCapabilities?(options?: CapabilityInspectionOptions): Promise<RuntimeCapabilities>;
    listProjects?(): Promise<ProjectCatalog>;
    selectProject?(selection: ProjectSelection): Promise<ProjectSelectionResult>;
  };
  native: CanonicalNativeMutationPort;
  readSnapshot: () => Promise<ProjectSnapshot>;
  resolveTarget: CanonicalNativeTargetResolver;
  backgroundCatalog?: FinalCutBackgroundCatalogProvider;
  recoveryGuard?: CanonicalRecoveryGuard;
}

export interface FinalCutCanonicalSnapshotSourceOptions {
  executor?: (script: string) => Promise<string>;
  exportTimeoutMs?: number;
  pollIntervalMs?: number;
  target?: FcpxmlTargetBinding;
  /** Catalog-bound publish readback. Catalog IDs are not FCPXML UIDs. */
  readbackTarget?: { projectId: string; sequenceId: string; projectName: string; sequenceName: string };
}

export type FinalCutCanonicalExportCleanup = "complete" | "incomplete";

export type FinalCutCanonicalExportResult =
  | { status: "export-requested" }
  | {
      status: "retryable" | "failed";
      code: string;
      message: string;
      cleanup: FinalCutCanonicalExportCleanup;
    };

/** Structured failure returned when headed Export XML recovery can be retried. */
export class FinalCutCanonicalExportError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly cleanup: FinalCutCanonicalExportCleanup;

  public constructor(result: Extract<FinalCutCanonicalExportResult, { status: "retryable" | "failed" }>) {
    super(`${result.code}: ${result.message}`);
    this.name = "FinalCutCanonicalExportError";
    this.code = result.code;
    this.retryable = result.status === "retryable";
    this.cleanup = result.cleanup;
  }

  public toJSON(): {
    code: string;
    message: string;
    retryable: boolean;
    cleanup: FinalCutCanonicalExportCleanup;
  } {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      cleanup: this.cleanup,
    };
  }
}

/** Parse the JSON envelope returned by the headed canonical export workflow. */
export function parseFinalCutCanonicalExportResult(input: string | unknown): FinalCutCanonicalExportResult {
  if (input === "canonical-export-requested") return { status: "export-requested" };

  let payload: unknown;
  try {
    payload = typeof input === "string" ? JSON.parse(input) : input;
  } catch (error) {
    throw new Error(`FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response was not valid JSON (${String(error)})`);
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response must be an object");
  }
  const result = payload as Record<string, unknown>;
  if (result.status === "export-requested") return { status: "export-requested" };
  if (result.status !== "retryable" && result.status !== "failed") {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response status is unsupported");
  }
  if (typeof result.code !== "string" || !result.code.trim()) {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response code is required");
  }
  if (typeof result.message !== "string" || !result.message.trim()) {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response message is required");
  }
  if (result.cleanup !== "complete" && result.cleanup !== "incomplete") {
    throw new Error("FINAL_CUT_CANONICAL_EXPORT_RESULT_INVALID: response cleanup status is unsupported");
  }
  return {
    status: result.status,
    code: result.code,
    message: result.message,
    cleanup: result.cleanup,
  };
}

export interface CanonicalLiveReadiness {
  ready: boolean;
  mode: ReturnType<typeof canonicalTimelineMode>;
  missing: string[];
}

/** Report the complete guarantees required before claiming canonical live support. */
export function assessCanonicalLiveReadiness(capabilities: RuntimeCapabilities): CanonicalLiveReadiness {
  const mode = canonicalTimelineMode(capabilities);
  const editor = capabilities.editor;
  const missing = [
    ...(mode === "canonical-write" ? [] : ["canonical-write"]),
    ...(!editor.projectCatalogRead ? ["projectCatalogRead"] : []),
    ...(!editor.projectSelection ? ["projectSelection"] : []),
    ...(editor.projectSelectionMode === "active-target-only" ? ["projectSelectionTransition"] : []),
    ...(!editor.timelineSnapshotRead ? ["timelineSnapshotRead"] : []),
    ...(!editor.timelineWrite ? ["timelineWrite"] : []),
    ...(!editor.readAfterWrite ? ["readAfterWrite"] : []),
    ...(!editor.rollback ? ["rollback"] : []),
  ];
  return { ready: missing.length === 0, mode, missing };
}

/** Reads the active Final Cut project through its headed Export XML command. */
export class FinalCutCanonicalSnapshotSource {
  private readonly executor: (script: string) => Promise<string>;
  private readonly exportTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly target?: FcpxmlTargetBinding;
  private readonly readbackTarget?: FinalCutCanonicalSnapshotSourceOptions["readbackTarget"];
  private readonly stageOnDesktop: boolean;

  public constructor(options: FinalCutCanonicalSnapshotSourceOptions = {}) {
    this.executor = options.executor ?? executeCanonicalAppleScript;
    this.exportTimeoutMs = Math.max(1_000, options.exportTimeoutMs ?? 30_000);
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 100);
    this.target = options.target;
    this.readbackTarget = options.readbackTarget;
    if (this.target && this.readbackTarget) {
      throw new Error("FINAL_CUT_CANONICAL_TARGET_INVALID: FCPXML UID and catalog readback bindings cannot be combined");
    }
    this.stageOnDesktop = !options.executor;
  }

  public async readSnapshot(): Promise<ProjectSnapshot> {
    const directory = await mkdtemp(join(tmpdir(), "framekit-finalcut-canonical-"));
    // Final Cut's headed save panel does not reliably honor Go To Folder when
    // driven through System Events. Stage real headed reads on the default
    // Desktop, then remove the exact package after parsing it. Injected
    // executors retain the isolated temporary path used by deterministic tests.
    const exportPath = this.stageOnDesktop
      ? join(homedir(), "Desktop", `${basename(directory)}.fcpxml`)
      : join(directory, "active.fcpxml");
    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const result = parseFinalCutCanonicalExportResult(
          await this.executor(buildFinalCutCanonicalExportScript(exportPath)),
        );
        if (result.status === "export-requested") {
          return await readCanonicalExport(exportPath, this.exportTimeoutMs, this.pollIntervalMs, this.target, this.readbackTarget);
        }
        const error = new FinalCutCanonicalExportError(result);
        if (!error.retryable || error.cleanup !== "complete" || attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("FINAL_CUT_CANONICAL_EXPORT_FAILED: retry attempts exhausted");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail.includes("FINAL_CUT_CANONICAL_") || detail.includes("TARGET_MISMATCH")) throw error;
      throw new Error(`FINAL_CUT_CANONICAL_EXPORT_FAILED: ${detail}`);
    } finally {
      await rm(exportPath, { force: true });
      await rm(`${exportPath}.fcpxmld`, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export function buildFinalCutCanonicalExportScript(exportPath: string): string {
  const exportDirectory = dirname(exportPath);
  const exportName = basename(exportPath);
  const chooseExportDirectory = `          keystroke "g" using {command down, shift down}
          delay 1
          try
            set pathField to text field 1 of sheet 1 of window "Export XML"
            set value of pathField to ${appleScriptString(exportDirectory)}
          on error
            keystroke "a" using {command down}
            keystroke ${appleScriptString(exportDirectory)}
          end try
          delay 0.5
          key code 36
          delay 0.8
`;

  return `
using terms from application "System Events"

on findMenuItem(container, expectedNames, timeoutSeconds, timeoutMessage)
  set deadline to (current date) + timeoutSeconds
  repeat
    repeat with candidate in (menu items of container)
      try
        set candidateName to name of candidate as text
        repeat with expectedName in expectedNames
          if candidateName is (expectedName as text) then return candidate
        end repeat
      end try
    end repeat
    if (current date) > deadline then error timeoutMessage
    delay 0.1
  end repeat
end findMenuItem

on findWindow(finalCut, expectedNames, timeoutSeconds, timeoutMessage)
  set deadline to (current date) + timeoutSeconds
  repeat
    repeat with expectedName in expectedNames
      try
        if exists window (expectedName as text) of finalCut then return window (expectedName as text) of finalCut
      end try
    end repeat
    if (current date) > deadline then error timeoutMessage
    delay 0.1
  end repeat
end findWindow

on roleIsExpected(candidateRole, expectedRoles)
  repeat with expectedRole in expectedRoles
    if candidateRole is (expectedRole as text) then return true
  end repeat
  return false
end roleIsExpected

on accessibilityMatchesExpectedName(candidate, expectedNames)
  repeat with attributeName in {"AXDescription", "AXTitle", "AXIdentifier"}
    try
      set candidateLabel to value of attribute (attributeName as text) of candidate as text
      repeat with expectedName in expectedNames
        if candidateLabel is (expectedName as text) then return true
      end repeat
    end try
  end repeat
  try
    set candidateLabel to name of candidate as text
    repeat with expectedName in expectedNames
      if candidateLabel is (expectedName as text) then return true
    end repeat
  on error
    return false
  end try
  return false
end accessibilityMatchesExpectedName

on findAccessibilityDescendant(container, expectedRoles, depth)
  if depth > 12 then return missing value
  try
    if my roleIsExpected(role of container as text, expectedRoles) then return container
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findAccessibilityDescendant(candidate, expectedRoles, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findAccessibilityDescendant

on findTimelineArea(container, depth)
  if depth > 12 then return missing value
  try
    if (role of container as text) is "AXLayoutArea" then
      if my accessibilityMatchesExpectedName(container, {"Project Timeline", "Timeline"}) then return container
    end if
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findTimelineArea(candidate, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findTimelineArea

on accessibilityContainsPathMarker(candidate)
  repeat with attributeName in {"AXDescription", "AXTitle", "AXIdentifier"}
    try
      set candidateLabel to value of attribute (attributeName as text) of candidate as text
      if candidateLabel contains "Go to the folder" or candidateLabel contains "path" or candidateLabel contains "Path" or candidateLabel contains "location" or candidateLabel contains "Location" then return true
    end try
  end repeat
  try
    set candidateLabel to name of candidate as text
    if candidateLabel contains "Go to the folder" or candidateLabel contains "path" or candidateLabel contains "Path" or candidateLabel contains "location" or candidateLabel contains "Location" then return true
  end try
  return false
end accessibilityContainsPathMarker

on matchesCanonicalPathField(candidate)
  try
    if not my roleIsExpected(role of candidate as text, {"AXTextField", "AXTextArea", "AXComboBox"}) then return false
  end try
  try
    set candidateIdentifier to id of candidate as text
    if candidateIdentifier is "PathTextField" then return true
  end try
  try
    set candidateIdentifier to value of attribute "AXIdentifier" of candidate as text
    if candidateIdentifier is "path" or candidateIdentifier is "location" then return true
  end try
  return my accessibilityContainsPathMarker(candidate)
end matchesCanonicalPathField

on findFocusedCanonicalPathField(container, focusedCandidate, depth, insidePathContainer)
  if depth > 12 then return missing value
  set candidateInsidePathContainer to insidePathContainer
  try
    set candidateRole to role of container as text
    if candidateRole is "AXSheet" or candidateRole is "AXDialog" then set candidateInsidePathContainer to true
    if my accessibilityContainsPathMarker(container) then set candidateInsidePathContainer to true
    if my roleIsExpected(candidateRole, {"AXTextField", "AXTextArea", "AXComboBox"}) and candidateInsidePathContainer then
      if container is focusedCandidate then return container
    end if
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findFocusedCanonicalPathField(candidate, focusedCandidate, depth + 1, candidateInsidePathContainer)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findFocusedCanonicalPathField

on findCanonicalPathField(container, depth)
  if depth > 12 then return missing value
  try
    if my matchesCanonicalPathField(container) then return container
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findCanonicalPathField(candidate, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findCanonicalPathField

on findAccessibilityIdentifier(container, expectedIdentifier, depth)
  if depth > 12 then return missing value
  try
    set candidateIdentifier to id of container as text
    if candidateIdentifier is expectedIdentifier then return container
  end try
  try
    set candidateIdentifier to (value of attribute "AXIdentifier" of container) as text
    if candidateIdentifier is expectedIdentifier then return container
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findAccessibilityIdentifier(candidate, expectedIdentifier, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findAccessibilityIdentifier

on findSavePathField(saveWindow, timeoutSeconds, timeoutMessage)
  set deadline to (current date) + timeoutSeconds
  repeat
    set candidate to my findAccessibilityIdentifier(saveWindow, "PathTextField", 0)
    if candidate is not missing value then return candidate
    set focusedCandidate to missing value
    try
      set focusedCandidate to value of attribute "AXFocusedUIElement"
    end try
    try
      if my matchesCanonicalPathField(focusedCandidate) then return focusedCandidate
    end try
    set candidate to my findFocusedCanonicalPathField(saveWindow, focusedCandidate, 0, false)
    if candidate is not missing value then return candidate
    set candidate to my findCanonicalPathField(saveWindow, 0)
    if candidate is not missing value then return candidate
    if (current date) > deadline then error timeoutMessage
    delay 0.1
  end repeat
end findSavePathField

on matchesCanonicalSaveNameField(candidate)
  try
    if not my roleIsExpected(role of candidate as text, {"AXTextField", "AXTextArea", "AXComboBox"}) then return false
  end try
  try
    set candidateIdentifier to id of candidate as text
    if candidateIdentifier is "saveAsNameTextField" then return true
  end try
  repeat with attributeName in {"AXIdentifier", "AXDescription", "AXTitle"}
    try
      set candidateLabel to value of attribute (attributeName as text) of candidate as text
      if candidateLabel is "saveAsNameTextField" or candidateLabel is "Save As:" or candidateLabel is "Save As" then return true
    end try
  end repeat
  return false
end matchesCanonicalSaveNameField

on findCanonicalSaveNameFieldDescendant(container, depth)
  if depth > 12 then return missing value
  try
    if my matchesCanonicalSaveNameField(container) then return container
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findCanonicalSaveNameFieldDescendant(candidate, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findCanonicalSaveNameFieldDescendant

on findCanonicalSaveNameField(saveWindow, timeoutSeconds, timeoutMessage)
  set deadline to (current date) + timeoutSeconds
  repeat
    set candidate to my findAccessibilityIdentifier(saveWindow, "saveAsNameTextField", 0)
    if candidate is not missing value then return candidate
    try
      set focusedCandidate to value of attribute "AXFocusedUIElement"
      if my matchesCanonicalSaveNameField(focusedCandidate) then return focusedCandidate
    end try
    set candidate to my findCanonicalSaveNameFieldDescendant(saveWindow, 0)
    if candidate is not missing value then return candidate
    if (current date) > deadline then error timeoutMessage
    delay 0.1
  end repeat
end findCanonicalSaveNameField

on findAccessibilityButton(container, expectedNames, depth)
  if depth > 12 then return missing value
  try
    if (role of container as text) is "AXButton" then
      if my accessibilityMatchesExpectedName(container, expectedNames) then return container
    end if
  end try
  try
    repeat with childRef in (UI elements of container)
      set candidate to contents of childRef
      set found to my findAccessibilityButton(candidate, expectedNames, depth + 1)
      if found is not missing value then return found
    end repeat
  end try
  return missing value
end findAccessibilityButton

on pressAccessibilityButtonIfPresent(container, expectedNames)
  set candidate to my findAccessibilityButton(container, expectedNames, 0)
  if candidate is missing value then return false
  try
    perform action "AXPress" of candidate
    return true
  on error
    try
      click candidate
      return true
    on error
      return false
    end try
  end try
end pressAccessibilityButtonIfPresent

on cancelCanonicalWindowIfOpen(finalCut, windowName)
  repeat 20 times
    try
      if not (exists window windowName of finalCut) then return true
      set targetWindow to window windowName of finalCut
      if not my pressAccessibilityButtonIfPresent(targetWindow, {"Cancel", "Close"}) then key code 53
    end try
    delay 0.1
  end repeat
  try
    return not (exists window windowName of finalCut)
  on error
    return false
  end try
end cancelCanonicalWindowIfOpen

on cleanupCanonicalExport(finalCut)
  repeat 5 times
    set foundWindow to false
    repeat with candidateName in {"Save", "Export XML", "XML"}
      try
        set candidateNameText to candidateName as text
        if exists window candidateNameText of finalCut then
          set foundWindow to true
          my cancelCanonicalWindowIfOpen(finalCut, candidateNameText)
        end if
      end try
    end repeat
    if not foundWindow then exit repeat
  end repeat
  repeat with candidateName in {"Save", "Export XML", "XML"}
    try
      if exists window (candidateName as text) of finalCut then return false
    end try
  end repeat
  return true
end cleanupCanonicalExport

on canonicalExportCode(errorMessage)
  if errorMessage contains "not authorized" or errorMessage contains "-1743" or errorMessage contains "-25211" then return "FINAL_CUT_CANONICAL_PERMISSION_REQUIRED"
  set knownCodes to {"FINAL_CUT_CANONICAL_EXPORT_MENU_UNAVAILABLE", "FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE", "FINAL_CUT_CANONICAL_SAVE_WINDOW_UNAVAILABLE", "FINAL_CUT_CANONICAL_SAVE_PATH_UNAVAILABLE", "FINAL_CUT_CANONICAL_SAVE_NAME_UNAVAILABLE", "FINAL_CUT_CANONICAL_SAVE_BUTTON_UNAVAILABLE"}
  repeat with candidateCode in knownCodes
    set candidateCodeText to candidateCode as text
    if errorMessage contains candidateCodeText then return candidateCodeText
  end repeat
  return "FINAL_CUT_CANONICAL_EXPORT_RECOVERY_REQUIRED"
end canonicalExportCode

on canonicalExportResponse(statusValue, codeValue, messageValue, cleanupValue)
  return "{" & quote & "status" & quote & ":" & quote & statusValue & quote & "," & quote & "code" & quote & ":" & quote & codeValue & quote & "," & quote & "message" & quote & ":" & quote & messageValue & quote & "," & quote & "cleanup" & quote & ":" & quote & cleanupValue & quote & "}"
end canonicalExportResponse

end using terms from

tell application "System Events"
  tell process "Final Cut Pro"
    set finalCut to it
    try
      set frontmost to true
      delay 0.1
      if not frontmost then error "FINAL_CUT_CANONICAL_NOT_FRONTMOST: Final Cut Pro must be frontmost"
      try
        if exists window "Final Cut Pro" of finalCut then
          perform action "AXRaise" of window "Final Cut Pro" of finalCut
          delay 0.2
        end if
      end try
      set frontWindow to window "Final Cut Pro" of finalCut
      set timelineArea to my findTimelineArea(frontWindow, 0)
      if timelineArea is missing value then error "FINAL_CUT_CANONICAL_TIMELINE_UNAVAILABLE: Project Timeline was not exposed"
      try
        perform action "AXPress" of timelineArea
      on error
        try
          click timelineArea
        on error
          error "FINAL_CUT_CANONICAL_TIMELINE_UNAVAILABLE: Project Timeline could not be focused"
        end try
      end try
      delay 0.2
      set fileMenu to menu "File" of menu bar 1
      set exportCommand to missing value
      try
        set exportCommand to my findMenuItem(fileMenu, {"Export XML…", "Export XML..."}, 10, "FINAL_CUT_CANONICAL_EXPORT_MENU_UNAVAILABLE: File > Export XML was not exposed")
      on error
        set exportMenuItem to my findMenuItem(fileMenu, {"Export"}, 10, "FINAL_CUT_CANONICAL_EXPORT_MENU_UNAVAILABLE: File > Export was not exposed")
        perform action "AXPress" of exportMenuItem
        set exportMenu to missing value
        repeat 100 times
          try
            if exists menu "Export" of exportMenuItem then
              set exportMenu to menu "Export" of exportMenuItem
              exit repeat
            end if
          end try
          delay 0.1
        end repeat
        if exportMenu is missing value then error "FINAL_CUT_CANONICAL_EXPORT_MENU_UNAVAILABLE: Export submenu was not exposed"
        set exportCommand to my findMenuItem(exportMenu, {"XML…", "XML..."}, 10, "FINAL_CUT_CANONICAL_EXPORT_MENU_UNAVAILABLE: Export XML command was not exposed")
      end try
      perform action "AXPress" of exportCommand
      set exportWindow to my findWindow(finalCut, {"Export XML", "XML"}, 15, "FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE: Export XML window did not appear")
      set saveWindow to exportWindow
      set saveRoot to first UI element of saveWindow
      set nameField to missing value
      try
        set nameField to text field 2 of saveRoot
      end try
      if nameField is missing value then
        if not my pressAccessibilityButtonIfPresent(exportWindow, {"Next…", "Next...", "Export"}) then error "FINAL_CUT_CANONICAL_EXPORT_WINDOW_UNAVAILABLE: Export XML next control was not exposed"
        delay 0.2
        set saveWindow to my findWindow(finalCut, {"Save", "Export XML"}, 15, "FINAL_CUT_CANONICAL_SAVE_WINDOW_UNAVAILABLE: XML save window did not appear")
${chooseExportDirectory}        set saveRoot to first UI element of saveWindow
        try
          set nameField to text field 2 of saveRoot
        on error
          error "FINAL_CUT_CANONICAL_SAVE_NAME_UNAVAILABLE: save filename field was not exposed as text field 2"
        end try
      else
${chooseExportDirectory}      end if
      set value of nameField to ${appleScriptString(exportName)}
          set savePressed to false
          try
            perform action "AXPress" of button 3 of saveRoot
            set savePressed to true
          end try
          if not savePressed and not my pressAccessibilityButtonIfPresent(saveWindow, {"Save"}) then error "FINAL_CUT_CANONICAL_SAVE_BUTTON_UNAVAILABLE: Save button was not exposed"
          delay 0.2
      return my canonicalExportResponse("export-requested", "", "", "complete")
    on error errorMessage number errorNumber
      set cleanupComplete to my cleanupCanonicalExport(finalCut)
      set codeValue to my canonicalExportCode(errorMessage as text)
      if cleanupComplete and codeValue is not "FINAL_CUT_CANONICAL_PERMISSION_REQUIRED" then
        return my canonicalExportResponse("retryable", codeValue, "Final Cut Export XML did not complete; generated dialogs were closed and retry is safe", "complete")
      end if
      return my canonicalExportResponse("failed", codeValue, "Final Cut Export XML recovery could not complete safely", "incomplete")
    end try
  end tell
end tell`;
}

function assertOriginalBounds(
  clip: ProjectSnapshot["timeline"]["clips"][number],
  bounds: ProjectSnapshot["media"][number]["sourceRange"],
): void {
  try {
    if (clip.sourceStartTime) rationalParts(clip.sourceStartTime);
    if (bounds === undefined) return;
    if (!clip.sourceStartTime || !clip.durationTime
      || compareRational(bounds.duration, zeroRational()) <= 0
      || compareRational(clip.sourceStartTime, bounds.start) < 0
      || compareRational(addRational(clip.sourceStartTime, clip.durationTime), addRational(bounds.start, bounds.duration)) > 0) {
      throw new Error("out of bounds");
    }
  } catch {
    throw new Error("TARGET_MISMATCH: invalid original source range or occurrence outside its bounds");
  }
}

function uniqueOriginalDigest(values: (string | undefined)[]): string | undefined {
  const supplied = new Set(values.filter(value => value !== undefined));
  const [digest] = supplied;
  if (supplied.size > 1 || (digest !== undefined && (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)))) {
    throw new Error("AMBIGUOUS_PROJECT_TARGET: original source digests conflict or are invalid");
  }
  return digest;
}

function matchesOriginalObservation(
  observed: NativeFinalCutOccurrenceSourceObservation | undefined,
  identity: string,
  expectedSource: string,
  clip: ProjectSnapshot["timeline"]["clips"][number],
  snapshot: ProjectSnapshot,
  liveRevision: Pick<ContextRevision, "id" | "sequence">,
  expectedDigest: string | undefined,
): boolean {
  const sameTime = (actual: RationalTime, expected: RationalTime | undefined) =>
    Boolean(expected && sameRational(actual, expected));
  return Boolean(observed && observed.identity === identity && observed.occurrenceId === clip.id
    && observed.projectId === snapshot.projectId && observed.sequenceId === snapshot.timeline.id
    && observed.revision?.id === liveRevision.id && observed.revision.sequence === liveRevision.sequence
    && observed.online === true && observed.representation === "original-media"
    && exactLocalSourcePath(observed.source) === expectedSource && observed.sourceDigest === expectedDigest
    && sameTime(observed.sourceStartTime, clip.sourceStartTime) && sameTime(observed.durationTime, clip.durationTime));
}

export function createFinalCutNativeTargetResolver(
  native: Pick<NativeFinalCutEditor, "searchMedia" | "locateOccurrence">
    & Partial<Pick<NativeFinalCutEditor, "capabilities" | "selectOccurrence" | "locateOccurrenceForCanonicalTarget" | "searchMediaForCanonicalTarget" | "trackNativeDispatch" | "inspectSelectedOccurrenceSource">>,
): CanonicalNativeTargetResolver {
  const resolve: CanonicalNativeTargetResolver = async (clip, snapshot, liveRevision) => {
    if (!clip.startTime || !clip.durationTime) {
      throw new Error(`TARGET_MISMATCH: exact timeline coordinates are unavailable for ${clip.id}`);
    }
    try { rationalParts(clip.startTime); rationalParts(clip.durationTime); }
    catch { throw new Error(`TARGET_MISMATCH: invalid timeline coordinates for ${clip.id}`); }
    if (compareRational(clip.durationTime, zeroRational()) <= 0) {
      throw new Error(`TARGET_MISMATCH: nonpositive timeline duration for ${clip.id}`);
    }
    if (!clip.mediaId) throw new Error(`TARGET_MISMATCH: occurrence ${clip.id} has no media binding`);
    const media = snapshot.media.find(({ mediaId }) => mediaId === clip.mediaId);
    if (!media?.source) throw new Error(`TARGET_MISMATCH: media ${clip.mediaId} has no source binding`);
    const query = sourceBasename(media.source);
    if (!query) throw new Error(`TARGET_MISMATCH: media ${clip.mediaId} has no searchable source basename`);
    const expectedSource = exactLocalSourcePath(media.source);
    if (!expectedSource) {
      throw new Error(`TARGET_MISMATCH: independently observed Browser source does not match the canonical source for ${clip.id}`);
    }

    if (new Set(snapshot.media.map(item => item.mediaId)).size !== snapshot.media.length
      || new Set(snapshot.timeline.clips.map(item => item.id)).size !== snapshot.timeline.clips.length) {
      throw new Error("AMBIGUOUS_PROJECT_TARGET: duplicate canonical media or occurrence identity");
    }
    const bound = snapshot.timeline.clips.find(item => item.id === clip.id);
    if (!clip.id?.trim() || !bound || bound.mediaId !== clip.mediaId || bound.track !== clip.track
      || !bound.startTime || !sameRational(bound.startTime, clip.startTime)
      || !bound.durationTime || !sameRational(bound.durationTime, clip.durationTime)
      || ((bound.sourceStartTime || clip.sourceStartTime)
        && (!bound.sourceStartTime || !clip.sourceStartTime || !sameRational(bound.sourceStartTime, clip.sourceStartTime)))) {
      throw new Error("TARGET_MISMATCH: requested occurrence does not match the canonical snapshot");
    }
    // Lexical aliases can contradict one another, but normalization never
    // proves two observations refer to the same physical file.
    const locator = normalize(expectedSource);
    const snapshotDigest = uniqueOriginalDigest(snapshot.media
      .filter(item => {
        const original = exactLocalSourcePath(item.source);
        return original !== undefined && normalize(original) === locator;
      })
      .map(item => item.sourceDigest));
    assertOriginalBounds(clip, media.sourceRange);
    const relatedClips = [clip];
    for (const other of snapshot.timeline.clips) {
      if (other.id === clip.id) continue;
      const otherMedia = snapshot.media.find(({ mediaId }) => mediaId === other.mediaId);
      const otherSource = otherMedia?.source ? exactLocalSourcePath(otherMedia.source) : undefined;
      // Discovery is source-scoped. Different resources can still alias one source.
      // Unknown source identity cannot prove that another occurrence is unrelated.
      if (other.mediaId !== clip.mediaId && otherSource && otherSource !== expectedSource) {
        if (normalize(otherSource) === locator) throw new Error("AMBIGUOUS_PROJECT_TARGET: inconsistent original locators");
        continue;
      }
      if (!otherSource) throw new Error("AMBIGUOUS_PROJECT_TARGET: timeline occurrence source is incomplete");
      assertOriginalBounds(other, otherMedia?.sourceRange);
      relatedClips.push(other);
      if (!other.startTime || !other.durationTime) {
        throw new Error("AMBIGUOUS_PROJECT_TARGET: timeline occurrence coordinates are incomplete");
      }
      try { rationalParts(other.startTime); rationalParts(other.durationTime); }
      catch { throw new Error("AMBIGUOUS_PROJECT_TARGET: timeline occurrence coordinates are invalid"); }
      if (sameRational(other.startTime, clip.startTime) && sameRational(other.durationTime, clip.durationTime)) {
        throw new Error(`AMBIGUOUS_PROJECT_TARGET: timeline occurrence coordinates are not unique for ${clip.id}`);
      }
      if (compareRational(other.durationTime, zeroRational()) <= 0) {
        throw new Error("AMBIGUOUS_PROJECT_TARGET: timeline occurrence coordinates have nonpositive duration");
      }
      if (compareRational(clip.startTime, addRational(other.startTime, other.durationTime)) < 0
        && compareRational(other.startTime, addRational(clip.startTime, clip.durationTime)) < 0) {
        throw new Error(`AMBIGUOUS_PROJECT_TARGET: same-source timeline occurrences overlap for ${clip.id}`);
      }
    }

    if (!hasCanonicalSourceBinding(resolve) || !native.locateOccurrenceForCanonicalTarget
      || !native.inspectSelectedOccurrenceSource || !native.selectOccurrence) {
      throw new Error("CAPABILITY_UNAVAILABLE: independent nonselecting source discovery and selection are required");
    }
    if (!liveRevision?.id?.trim() || !Number.isSafeInteger(liveRevision.sequence) || liveRevision.sequence < 0
      || !snapshot.projectId?.trim() || !snapshot.timeline.id?.trim()) {
      throw new Error("TARGET_MISMATCH: live source observation requires a project, sequence and revision");
    }
    const searchMedia = native.searchMediaForCanonicalTarget ?? native.searchMedia;
    const browserItems = await searchMedia.call(native, query);
    const matches = browserItems.filter((match) => match.name.toLocaleLowerCase() === query.toLocaleLowerCase());
    if (matches.length === 0) throw new Error(`TARGET_MISMATCH: Final Cut Browser has no exact media match for ${query}`);
    const observedSources = matches.map((candidate) => candidate.source ? exactLocalSourcePath(candidate.source) : undefined);
    if (observedSources.some((source) => !source)) {
      throw new Error(`TARGET_MISMATCH: independently observed Browser source does not match the canonical source for ${clip.id}`);
    }
    const sourceMatches = matches.filter((_candidate, index) => observedSources[index] === expectedSource);
    if (sourceMatches.length === 0) throw new Error(`TARGET_MISMATCH: Final Cut Browser has no canonical source match for ${clip.id}`);
    if (sourceMatches.length > 1) throw new Error(`AMBIGUOUS_PROJECT_TARGET: Final Cut Browser has multiple matches for the canonical source of ${clip.id}`);
    const match = sourceMatches[0]!;
    if (!match.sourceIdentity) throw new Error("TARGET_MISMATCH: exact Browser media has no stable source identity");

    if (!match.handle?.trim() || !match.sourceIdentity.trim()
      || browserItems.some(other => other !== match && (other.handle === match.handle || other.sourceIdentity === match.sourceIdentity))) {
      throw new Error("AMBIGUOUS_PROJECT_TARGET: Browser handle or source identity is not unique");
    }
    if (!hasCanonicalSourceBinding(resolve)) throw new Error("CAPABILITY_UNAVAILABLE: native source observation lost during search");
    const located = await native.locateOccurrenceForCanonicalTarget(match.handle);
    if (located.status === "none" || located.occurrences.length === 0) {
      throw new Error(`TARGET_MISMATCH: Final Cut timeline has no occurrence for ${query}`);
    }
    if (located.occurrences.some((candidate) => !validRationalText(candidate.start) || !validRationalText(candidate.duration))) {
      throw new Error("AMBIGUOUS_PROJECT_TARGET: discovered occurrence coordinates are incomplete or invalid");
    }
    const matchingOccurrences = located.occurrences.filter((candidate) =>
      candidate.start && candidate.duration && clip.startTime && clip.durationTime
      && sameRationalText(candidate.start, clip.startTime)
      && sameRationalText(candidate.duration, clip.durationTime));
    if (matchingOccurrences.length === 0) {
      throw new Error(`TARGET_MISMATCH: native occurrence coordinates changed for ${clip.id}`);
    }
    if (matchingOccurrences.length !== 1) {
      throw new Error(`AMBIGUOUS_PROJECT_TARGET: Final Cut timeline occurrence coordinates are not unique for ${clip.id}`);
    }
    const occurrence = matchingOccurrences[0]!;
    for (const candidate of located.occurrences) {
      if (candidate === occurrence) continue;
      const [startValue, startScale] = candidate.start!.trim().split("/");
      const [durationValue, durationScale] = candidate.duration!.trim().split("/");
      const start = { value: startValue!, timescale: startScale! };
      const duration = { value: durationValue!, timescale: durationScale! };
      if (compareRational(duration, zeroRational()) <= 0) {
        throw new Error("AMBIGUOUS_PROJECT_TARGET: discovered occurrence duration is invalid");
      }
      if (compareRational(clip.startTime, addRational(start, duration)) < 0
        && compareRational(start, addRational(clip.startTime, clip.durationTime)) < 0) {
        throw new Error(`AMBIGUOUS_PROJECT_TARGET: discovered timeline occurrences overlap for ${clip.id}`);
      }
    }
    if (located.occurrences.length !== relatedClips.length || relatedClips.some((related) =>
      located.occurrences.filter((candidate) =>
        sameRationalText(candidate.start!, related.startTime!) && sameRationalText(candidate.duration!, related.durationTime!)).length !== 1)) {
      throw new Error("AMBIGUOUS_PROJECT_TARGET: native occurrence discovery is incomplete or inconsistent with the snapshot");
    }
    if (located.status !== (located.occurrences.length === 1 ? "unique" : "ambiguous")) {
      throw new Error("AMBIGUOUS_PROJECT_TARGET: discovery status contradicts the occurrence count");
    }
    const expectedDigest = uniqueOriginalDigest([snapshotDigest, ...located.occurrences.map(item => item.observedSource?.sourceDigest)]);
    const remaining = new Map(relatedClips.map(item => [item.id, item]));
    const handles = new Set<string>();
    const identities = new Set<string>();
    for (const candidate of located.occurrences) {
      const identity = candidate.nativeIdentity ?? candidate.identity;
      if (!identity?.trim() || !candidate.handle?.trim()) {
        throw new Error("TARGET_MISMATCH: native occurrence has no stable identity or handle");
      }
      const aliases = new Set([identity, candidate.identity ?? identity]);
      if (handles.has(candidate.handle) || [...aliases].some(alias => !alias.trim() || identities.has(alias))) {
        throw new Error("AMBIGUOUS_PROJECT_TARGET: duplicate native occurrence identity or handle");
      }
      handles.add(candidate.handle);
      for (const alias of aliases) identities.add(alias);
      if (candidate.mediaHandle !== match.handle || candidate.sourceIdentity !== match.sourceIdentity
        || candidate.sequenceId !== snapshot.timeline.id
        || (candidate.revision !== undefined && candidate.revision !== liveRevision.id)) {
        throw new Error("TARGET_MISMATCH: native occurrence source identity, sequence or revision changed");
      }
      const related = remaining.get(candidate.observedSource?.occurrenceId ?? "");
      if (!related || !sameRationalText(candidate.start!, related.startTime!)
        || !sameRationalText(candidate.duration!, related.durationTime!)) {
        throw new Error("TARGET_MISMATCH: no unique canonical occurrence matches the observed source and position");
      }
      remaining.delete(related.id);
      if (!related.sourceStartTime) throw new Error("TARGET_MISMATCH: selected Inspector verification requires a canonical source range");
      if (!matchesOriginalObservation(candidate.observedSource, identity, expectedSource, related, snapshot, liveRevision, expectedDigest)) {
        throw new Error("TARGET_MISMATCH: native discovery did not independently bind the original source and range");
      }
    }
    const expectedSelectedIdentity = (occurrence.nativeIdentity ?? occurrence.identity)!;
    if (!hasCanonicalSourceBinding(resolve)) throw new Error("CAPABILITY_UNAVAILABLE: native source observation lost before selection");
    const selected = await native.selectOccurrence(occurrence.handle);
    if (selected?.target?.kind !== "selected-clip" || selected.target.identity !== expectedSelectedIdentity) {
      throw new Error(`TARGET_MISMATCH: selected native occurrence identity changed for ${clip.id}`);
    }
    const observed = await native.inspectSelectedOccurrenceSource();
    if (!matchesOriginalObservation(observed, expectedSelectedIdentity, expectedSource, clip, snapshot, liveRevision, expectedDigest)) {
      throw new Error(`TARGET_MISMATCH: selected Inspector source or range changed for ${clip.id}`);
    }
  };
  // Only an explicit source-observation capability with nonselecting discovery can enable source-bound edits.
  Object.defineProperty(resolve, "sourceBindingAvailable", {
    get: () => {
      try {
        return Boolean(native.locateOccurrenceForCanonicalTarget
          && native.selectOccurrence
          && native.inspectSelectedOccurrenceSource
          && native.capabilities?.().timelineOccurrenceSourceBinding === true);
      } catch {
        return false;
      }
    },
  });
  if (native.trackNativeDispatch) resolve.trackNativeDispatch = native.trackNativeDispatch.bind(native);
  return resolve;
}

interface PendingNativeOperation {
  operationId: string;
  beforeDigest: string;
  beforeRevision: ContextRevision;
  afterRevision: ContextRevision;
}

/**
 * Canonical provider for the headed Final Cut UI path.
 *
 * `readSnapshot` must export the currently active Final Cut project through
 * Final Cut itself. It is deliberately injected so the provider cannot fall
 * back to an arbitrary FCPXML artifact. Native mutation is separately bound
 * to one exported occurrence before Accessibility is allowed to edit it.
 */
export class FinalCutCanonicalNativeProvider implements EditorPort, LiveEditorStatePort {
  public readonly sourceAnalysisUnavailableReason = "native analysis requires independently observed original source identity";

  private readonly live: FinalCutCanonicalNativeProviderOptions["live"];
  private readonly native: CanonicalNativeMutationPort;
  private readonly readSnapshotSource: () => Promise<ProjectSnapshot>;
  private readonly resolveTarget: CanonicalNativeTargetResolver;
  private readonly backgroundCatalog?: FinalCutBackgroundCatalogProvider;
  private lastDigest?: string;
  private lastLiveRevision?: Pick<ContextRevision, "id" | "sequence">;
  private readonly revisionEpoch = randomUUID();
  private lastSnapshot?: ProjectSnapshot;
  private readonly readScope = new AsyncLocalStorage<{ snapshot?: ProjectSnapshot; liveRevision?: Pick<ContextRevision, "id" | "sequence"> }>();
  private selectedTarget?: { projectId: string; sequenceId: string };
  private revisionSequence = 0;
  private revision?: ContextRevision;
  private pending?: PendingNativeOperation;
  private recoveryRequired = false;
  private readonly recoveryGuard?: CanonicalRecoveryGuard;

  public constructor(options: FinalCutCanonicalNativeProviderOptions) {
    this.live = options.live;
    this.native = options.native;
    this.readSnapshotSource = options.readSnapshot;
    this.resolveTarget = options.resolveTarget;
    this.backgroundCatalog = options.backgroundCatalog;
    this.recoveryGuard = options.recoveryGuard;
  }

  public async getIdentity(): Promise<EditorIdentity> {
    const identity = await this.live.getIdentity();
    return { ...identity, backend: "final-cut-native-canonical" };
  }

  public withCanonicalReadScope<T>(operation: () => Promise<T>): Promise<T> {
    return this.readScope.getStore() ? operation() : this.readScope.run({}, operation);
  }

  public async getCapabilities(options: CapabilityInspectionOptions = {}): Promise<RuntimeCapabilities> {
    const backgroundCatalog = await this.resolveBackgroundCatalog();
    const liveSelection = await this.projectSelectionCapability();
    const snapshotProbe = !backgroundCatalog
      ? { available: false as const, reason: "canonical timeline snapshot requires a background project catalog" }
      : options.probeCanonicalSnapshot !== false
        ? await this.probeCanonicalSnapshot()
        : await this.cachedCanonicalSnapshotAvailability();
    const selection = liveSelection.available ? liveSelection : backgroundCatalog && snapshotProbe.available
      ? { available: true, mode: "active-target-only" as const }
      : liveSelection;
    const canonicalSnapshotCapability = snapshotProbe.available
      ? { available: true, backend: "final-cut-native-canonical", guarantee: "canonical-read" as const, evidenceTier: "headed-native" as const }
      : unavailableCanonicalSnapshot(snapshotProbe.reason);
    const sourceBindingAvailable = hasCanonicalSourceBinding(this.resolveTarget);
    const canEdit = (type: CanonicalOperation["type"]) => snapshotProbe.available
      && (type === "add-marker" || sourceBindingAvailable) && canonicalMethodAvailable(this.native, type);
    const semanticOperations = {
      "rename-clip": canEdit("rename-clip"),
      "trim-clip": canEdit("trim-clip"),
      "add-marker": canEdit("add-marker"),
      "ripple-delete": canEdit("ripple-delete"),
      "set-gain": canEdit("set-gain"),
    };
    const capabilities = withCapabilityFamilies({
      editor: {
        projectRead: snapshotProbe.available,
        timelineSnapshotRead: snapshotProbe.available,
        timelineWrite: snapshotProbe.available,
        timelineArtifactWrite: false,
        readAfterWrite: snapshotProbe.available,
        incrementalChanges: true,
        rollback: snapshotProbe.available,
        assetDiscovery: false,
        liveStateRead: true,
        playheadWrite: false,
        frameCapture: false,
        playbackControl: false,
        projectCatalogRead: Boolean(backgroundCatalog),
        projectSelection: selection.available,
        projectSelectionMode: selection.mode,
        backgroundLibraryInspection: Boolean(backgroundCatalog),
        // The native Undo port retains only the latest edit. A readable snapshot
        // and verified single-operation restoration cannot guarantee a batch.
        compositeTransactions: false,
        singleOperationTransactions: Object.values(semanticOperations).some(Boolean),
        ...(semanticOperations["add-marker"] ? { markerIdentityMode: "editor-assigned" as const } : {}),
        semanticOperations,
      },
      analyzers: {
        speechTranscribe: false,
        speechVad: false,
        audioLoudness: false,
        visualTrack: false,
      },
    }, {
      backend: "final-cut-native-canonical",
      connectionBackend: "workflow-extension-ipc",
      canonicalDocument: {
        read: canonicalSnapshotCapability,
        write: snapshotProbe.available
          ? { available: true, backend: "final-cut-native-canonical", guarantee: "canonical-write", evidenceTier: "headed-native" }
          : canonicalSnapshotCapability,
        artifactWrite: false,
      },
      observation: {
        library: this.backgroundCatalog
          ? {
              available: true,
              backend: this.backgroundCatalog.backend ?? "final-cut-background-library",
              guarantee: "observed" as const,
            }
          : false,
      },
    });
    const readiness = assessCanonicalLiveReadiness(capabilities);
    let recoveryBlocked = this.recoveryRequired;
    try { await this.recoveryGuard?.assertClear(); } catch { recoveryBlocked = true; }
    if (readiness.ready && !recoveryBlocked) return capabilities;
    const canonicalReadReady = capabilities.editor.projectRead
      && capabilities.editor.timelineSnapshotRead
      && capabilities.editor.projectCatalogRead;
    if (canonicalReadReady) {
      return withCapabilityFamilies({
        ...capabilities,
        editor: {
          ...capabilities.editor,
          timelineWrite: false,
          readAfterWrite: false,
          rollback: false,
          compositeTransactions: false,
          singleOperationTransactions: false,
          markerIdentityMode: undefined,
          semanticOperations: {},
        },
      }, {
        canonicalDocument: {
          read: canonicalSnapshotCapability,
          write: false,
          artifactWrite: false,
        },
        editing: {
          compositeTransactions: false,
        },
      });
    }
    return withCapabilityFamilies({
      ...capabilities,
      editor: {
        ...capabilities.editor,
        projectRead: false,
        timelineSnapshotRead: false,
        timelineWrite: false,
        readAfterWrite: false,
        rollback: false,
        compositeTransactions: false,
        singleOperationTransactions: false,
      },
    });
  }

  private async cachedCanonicalSnapshotAvailability(): Promise<{ available: true } | { available: false; reason: string }> {
    if (!this.lastSnapshot || !this.lastLiveRevision) {
      return { available: false, reason: "canonical snapshot availability was not checked" };
    }
    try {
      const live = await this.live.readLiveState();
      if ((!this.selectedTarget || (live.project?.id === this.selectedTarget.projectId
          && live.sequence?.id === this.selectedTarget.sequenceId))
        && live.project?.id === this.lastSnapshot.projectId
        && live.sequence?.id === this.lastSnapshot.timeline.id
        && live.revision?.id === this.lastLiveRevision.id
        && live.revision.sequence === this.lastLiveRevision.sequence) return { available: true };
    } catch {
      // A missing live observation cannot validate the cached target.
    }
    return { available: false, reason: "canonical snapshot evidence is stale or live state is unavailable" };
  }

  private async probeCanonicalSnapshot(): Promise<{ available: true } | { available: false; reason: string }> {
    try {
      await this.readProject();
      return { available: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        reason: `canonical snapshot provider unavailable: ${detail}`,
      };
    }
  }

  public async read(): Promise<ProjectSnapshot> {
    return this.readProject();
  }

  public async readProject(): Promise<ProjectSnapshot> {
    const scoped = this.readScope.getStore();
    if (scoped?.snapshot && scoped.liveRevision) {
      const live = await this.live.readLiveState();
      if (live.project?.id === scoped.snapshot.projectId
        && live.sequence?.id === scoped.snapshot.timeline.id
        && live.revision?.id === scoped.liveRevision.id
        && live.revision.sequence === scoped.liveRevision.sequence) {
        this.assertSelectedTarget(live);
        return structuredClone(scoped.snapshot);
      }
      throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during scoped read");
    }

    const beforeLive = await this.live.readLiveState();
    this.assertSelectedTarget(beforeLive);
    const snapshot = await this.readSnapshotSource();
    const live = await this.assertActiveTarget(snapshot);
    if (!beforeLive.project?.id || !beforeLive.sequence?.id
      || beforeLive.project.id !== live.project?.id || beforeLive.sequence.id !== live.sequence?.id
      || !beforeLive.revision?.id || beforeLive.revision.id !== live.revision.id
      || beforeLive.revision.sequence !== live.revision.sequence) {
      throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during snapshot export");
    }
    const digest = canonicalSnapshotDigest(snapshot);
    if (digest !== this.lastDigest || !this.revision
      || live.revision.id !== this.lastLiveRevision?.id
      || live.revision.sequence !== this.lastLiveRevision.sequence) {
      this.revisionSequence = Math.max(this.revisionSequence + 1, snapshot.revision.sequence + 1);
      this.lastDigest = digest;
      this.lastLiveRevision = { id: live.revision.id, sequence: live.revision.sequence };
      this.revision = {
        id: `canonical:${this.revisionEpoch}:${this.revisionSequence}:${digest}`,
        sequence: this.revisionSequence,
        timestamp: new Date().toISOString(),
      };
    }
    this.lastSnapshot = { ...snapshot, revision: this.revision };
    if (scoped) {
      scoped.snapshot = structuredClone(this.lastSnapshot);
      scoped.liveRevision = { id: live.revision.id, sequence: live.revision.sequence };
    }
    return structuredClone(this.lastSnapshot);
  }

  public async previewTransaction(
    operations: WorkflowOperation[],
    expectedRevision: ContextRevision,
  ): Promise<ProjectSnapshot> {
    await this.assertRecoveryNotRequired();
    const before = await this.readProject();
    assertSameRevision(expectedRevision, before.revision);
    const operation = supportedCanonicalOperation(operations);
    assertCanonicalSourceBindingAvailable(this.resolveTarget, operation);
    const preview = projectCanonicalOperation(before, operation);
    assertCanonicalOperationAvailable(this.native, operation);
    preview.revision = previewRevision(preview, before.revision);
    return preview;
  }

  public async applyTransaction(
    operations: WorkflowOperation[],
    expectedRevision: ContextRevision,
  ): Promise<ContextRevision> {
    const operation = supportedCanonicalOperation(operations);
    return this.apply(operation, expectedRevision);
  }

  public async apply(operation: EditOperation, expectedRevision: ContextRevision): Promise<ContextRevision> {
    await this.assertRecoveryNotRequired();
    const baselineLive = await this.live.readLiveState();
    const before = await this.readProject();
    assertSameRevision(expectedRevision, before.revision);
    const supported = supportedCanonicalOperation([operation]);
    assertCanonicalSourceBindingAvailable(this.resolveTarget, supported);
    if (supported.type === "add-marker" && before.timeline.markers.some(({ id }) => id === supported.marker.id)) {
      throw new Error(`MARKER_ALREADY_EXISTS: ${supported.marker.id}`);
    }
    const markerRange = supported.type === "add-marker" ? canonicalMarkerRange(before, supported.marker) : undefined;
    const clipTarget = supported.type === "rename-clip" || supported.type === "trim-clip" || supported.type === "set-gain"
      ? canonicalTargetForOperation(before, supported)
      : undefined;
    const clip = clipTarget?.clip;
    const rippleTarget = supported.type === "ripple-delete" ? canonicalTargetForOperation(before, supported) : undefined;
    const targetClip = clip ?? rippleTarget?.clip;
    const trimDuration = supported.type === "trim-clip"
      ? validateCanonicalTrim(supported, clip!, before)
      : undefined;

    const timelineTarget = createTimelineTarget(before, {
      ...(targetClip ? { occurrenceId: targetClip.id, mediaId: targetClip.mediaId } : {}),
      ...(rippleTarget?.range ? { range: rippleTarget.range } : {}),
      ...(markerRange && compareRational(markerRange.duration, zeroRational()) > 0
        ? { range: { start: markerRange.start, end: markerRange.end } }
        : {}),
    });
    resolveTimelineTarget(before, timelineTarget);
    assertCanonicalOperationAvailable(this.native, supported);
    if (targetClip && !this.recoveryGuard) {
      await this.resolveTarget(targetClip, before, baselineLive.revision);
      assertCanonicalSourceBindingAvailable(this.resolveTarget, supported);
    }
    const currentLive = await this.live.readLiveState();
    if (!baselineLive.project?.id || !baselineLive.sequence?.id
      || baselineLive.project.id !== before.projectId || baselineLive.sequence.id !== before.timeline.id
      || currentLive.project?.id !== baselineLive.project.id || currentLive.sequence?.id !== baselineLive.sequence.id
      || !baselineLive.revision?.id || currentLive.revision?.id !== baselineLive.revision.id
      || currentLive.revision.sequence !== baselineLive.revision.sequence) {
      throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during edit preparation");
    }
    if (this.recoveryGuard) {
      await this.recoveryGuard.begin({
        projectId: before.projectId, sequenceId: before.timeline.id,
        baseRevision: before.revision.id, beforeDigest: canonicalSnapshotDigest(before), operation: supported.type,
      });
      try {
        const afterCheckpoint = await this.live.readLiveState();
        if (afterCheckpoint.project?.id !== currentLive.project.id
          || afterCheckpoint.sequence?.id !== currentLive.sequence.id
          || afterCheckpoint.revision?.id !== currentLive.revision.id
          || afterCheckpoint.revision.sequence !== currentLive.revision.sequence) {
          throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during recovery checkpoint acquisition");
        }
      } catch (error) {
        // No native command has been dispatched, so this checkpoint is safe to release.
        await this.recoveryGuard.complete();
        throw error;
      }
      if (targetClip) {
        let dispatched = typeof this.resolveTarget.trackNativeDispatch !== "function";
        try {
          const resolve = () => this.resolveTarget(targetClip, before, currentLive.revision);
          if (this.resolveTarget.trackNativeDispatch) {
            await this.resolveTarget.trackNativeDispatch(resolve, () => { dispatched = true; });
          } else {
            await resolve();
          }
          assertCanonicalSourceBindingAvailable(this.resolveTarget, supported);
          const afterTarget = await this.live.readLiveState();
          if (afterTarget.project?.id !== currentLive.project.id
            || afterTarget.sequence?.id !== currentLive.sequence.id
            || afterTarget.revision?.id !== currentLive.revision.id
            || afterTarget.revision.sequence !== currentLive.revision.sequence) {
            throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during target preparation");
          }
        } catch (error) {
          if (!dispatched) {
            await this.recoveryGuard.complete();
            throw error;
          }
          this.recoveryRequired = true;
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: native target preparation outcome is uncertain: ${detail}`, { cause: error });
        }
      } else {
        try {
          assertCanonicalSourceBindingAvailable(this.resolveTarget, supported);
        } catch (error) {
          await this.recoveryGuard.complete();
          throw error;
        }
      }
    }
    let nativeResult: { operationId: string; undoAvailable: boolean };
    try {
      nativeResult = supported.type === "rename-clip"
      ? await this.native.renameSelectedClip(supported.name)
      : supported.type === "trim-clip"
        ? await this.native.trimSelectedClipToRange!({
          start: structuredClone(clip!.startTime),
          end: addRational(clip!.startTime, trimDuration!),
        })
        : supported.type === "ripple-delete"
          ? await this.native.rippleDeleteRange!(rippleTarget!.range!)
          : supported.type === "set-gain"
            ? await this.native.setSelectedClipGain!(supported.gainDb)
            : await this.native.addMarkerAtTime!({
              start: markerRange!.start,
              duration: markerRange!.duration,
              name: supported.marker.name,
            });
    } catch (error) {
      this.recoveryRequired = true;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: native edit outcome is uncertain: ${detail}`, { cause: error });
    }
    if (!nativeResult.operationId || !nativeResult.undoAvailable) {
      this.recoveryRequired = true;
      throw new Error("FINAL_CUT_CANONICAL_UNDO_UNAVAILABLE: native edit did not expose Undo; FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: further edits are blocked");
    }
    this.pending = {
      operationId: nativeResult.operationId,
      beforeDigest: canonicalSnapshotDigest(before),
      beforeRevision: before.revision,
      afterRevision: before.revision,
    };

    try {
      const after = await this.readProject();
      if (supported.type === "rename-clip") {
        const readback = verifyCanonicalReadback(before, after, timelineTarget, {
          validateDiff: (diff) => {
            const afterClip = after.timeline.clips.find(({ id }) => id === supported.clipId);
            const changed = diff.modified.filter(({ itemId }) => itemId === supported.clipId);
            if (!afterClip || afterClip.name !== supported.name
              || diff.added.length !== 0
              || diff.removed.length !== 0
              || diff.modified.length !== 1
              || changed.length !== 1
              || diff.markerChanges.length !== 0
              || diff.storyElementChanges.length !== 0
              || diff.captionChanges.length !== 0
              || diff.mediaChanges.length !== 0) {
              throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: renamed occurrence was not read back as a rename-only diff from Final Cut");
            }
          },
        });
        if (readback.beforeDigest !== this.pending.beforeDigest) {
          throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: canonical before digest changed during verification");
        }
        assertExactCanonicalProjection(before, after, supported);
      } else if (supported.type === "trim-clip") {
        const afterClip = after.timeline.clips.find(({ id }) => id === supported.clipId);
        if (!afterClip || !sameRational(afterClip.startTime, clip!.startTime)
          || !sameRational(afterClip.durationTime, trimDuration!)) {
          throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: trimmed occurrence range was not read back from Final Cut");
        }
        assertExactCanonicalProjection(before, after, supported);
      } else if (supported.type === "set-gain") {
        const afterClip = after.timeline.clips.find(({ id }) => id === supported.clipId);
        if (!afterClip || (afterClip.gainDb ?? 0) !== supported.gainDb) {
          throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: gain was not read back from Final Cut");
        }
        assertExactCanonicalProjection(before, after, supported);
      } else if (supported.type === "ripple-delete") {
        assertRippleDeleteReadback(before, after, rippleTarget!.clip, rippleTarget!.range!);
      } else {
        assertMarkerReadback(before, after, supported.marker, markerRange!);
      }
      if (canonicalSnapshotDigest(after) === this.pending.beforeDigest) {
        throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: native edit did not change the canonical digest");
      }
      assertTimelineTargetReadAfterWrite(
        timelineTarget,
        before,
        after,
        supported.type === "ripple-delete" ? { allowOccurrenceRemoval: true } : undefined,
      );
      this.pending.afterRevision = after.revision;
      await this.recoveryGuard?.complete();
      return after.revision;
    } catch (error) {
      try {
        await recoverCanonicalNativeMutation({
          operationId: nativeResult.operationId,
          before,
          target: timelineTarget,
          undo: async (operationId) => {
            const live = await this.live.readLiveState();
            if (live.project?.id !== before.projectId || live.sequence?.id !== before.timeline.id || !live.revision?.id) {
              throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: active target is not the edited project and sequence");
            }
            return this.native.undo(operationId);
          },
          readSnapshot: () => this.readProject(),
        });
        await this.recoveryGuard?.complete();
      } catch (rollbackError) {
        this.recoveryRequired = true;
        const original = error instanceof Error ? error.message : String(error);
        const rollback = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`FINAL_CUT_CANONICAL_ROLLBACK_FAILED: ${rollback}; original error: ${original}; FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: further edits are blocked`);
      } finally {
        this.pending = undefined;
      }
      throw error;
    }
  }

  private async assertRecoveryNotRequired(): Promise<void> {
    if (this.recoveryRequired) {
      throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: a previous native edit could not be restored; further edits are blocked");
    }
    await this.recoveryGuard?.assertClear();
  }

  public async restore(snapshot: ProjectSnapshot, expectedRevision: ContextRevision): Promise<void> {
    const current = await this.readProject();
    assertSameRevision(expectedRevision, current.revision);
    const pending = this.pending;
    if (!pending || !sameRevision(pending.afterRevision, expectedRevision)) {
      throw new Error("FINAL_CUT_CANONICAL_UNDO_STALE: native operation is not the current canonical edit");
    }
    if (canonicalSnapshotDigest(snapshot) !== pending.beforeDigest) {
      throw new Error("FINAL_CUT_CANONICAL_UNDO_TARGET_MISMATCH: rollback target differs from the applied edit");
    }
    await this.assertRecoveryNotRequired();
    if (this.recoveryGuard) {
      const beforeCheckpoint = await this.live.readLiveState();
      if (beforeCheckpoint.project?.id !== current.projectId || beforeCheckpoint.sequence?.id !== current.timeline.id
        || beforeCheckpoint.revision?.id !== this.lastLiveRevision?.id
        || beforeCheckpoint.revision?.sequence !== this.lastLiveRevision?.sequence) {
        throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed before Undo");
      }
      await this.recoveryGuard.begin({
        projectId: current.projectId, sequenceId: current.timeline.id,
        baseRevision: current.revision.id, beforeDigest: canonicalSnapshotDigest(current),
        operation: "undo", expectedRestoreDigest: pending.beforeDigest,
      });
      try {
        const afterCheckpoint = await this.live.readLiveState();
        if (afterCheckpoint.project?.id !== beforeCheckpoint.project?.id
          || afterCheckpoint.sequence?.id !== beforeCheckpoint.sequence?.id
          || afterCheckpoint.revision?.id !== beforeCheckpoint.revision?.id
          || afterCheckpoint.revision?.sequence !== beforeCheckpoint.revision?.sequence) {
          throw new Error("FINAL_CUT_CANONICAL_TARGET_STALE: live target or revision changed during Undo checkpoint acquisition");
        }
      } catch (error) {
        // No Undo command has been dispatched, so this checkpoint is safe to release.
        await this.recoveryGuard.complete();
        throw error;
      }
    }
    try {
      const undone = await this.native.undo(pending.operationId);
      if (!undone.undone || undone.verification?.verified !== true) {
        throw new Error("FINAL_CUT_CANONICAL_UNDO_FAILED: Final Cut did not verify native Undo");
      }
      const restored = await this.readProject();
      if (canonicalSnapshotDigest(restored) !== pending.beforeDigest) {
        throw new Error("FINAL_CUT_CANONICAL_UNDO_FAILED: restored canonical digest does not match the pre-edit state");
      }
      await this.recoveryGuard?.complete();
      this.pending = undefined;
    } catch (error) {
      this.recoveryRequired = true;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`FINAL_CUT_CANONICAL_UNDO_FAILED: ${detail}; FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: further edits are blocked`, { cause: error });
    }
  }

  public async listProjects(): Promise<ProjectCatalog> {
    const backgroundCatalog = await this.resolveBackgroundCatalog();
    if (!backgroundCatalog) {
      throw new CapabilityUnavailableError("project.list", "editor.projectCatalogRead", {
        available: false,
        backend: "final-cut-native-canonical",
        guarantee: "none",
        unavailableReason: "background project catalog is unavailable; canonical timeline snapshot export (File > Export XML) requires a headed Final Cut UI",
      });
    }
    return this.readBackgroundCatalog(backgroundCatalog);
  }

  public async selectProject(selection: ProjectSelection): Promise<ProjectSelectionResult> {
    const capability = await this.projectSelectionCapability();
    if (!capability.available || !this.live.selectProject) {
      if (!(await this.cachedCanonicalSnapshotAvailability()).available) {
        throw new Error("CAPABILITY_UNAVAILABLE: active-target-only rebind requires a current canonical snapshot");
      }
      const catalog = await this.listProjects();
      const project = catalog.projects.find((candidate) => candidate.id === selection.projectId);
      if (!project || catalog.activeProjectId !== selection.projectId) {
        throw new Error("TARGET_MISMATCH: requested project is not the active catalog target");
      }
      const sequenceId = selection.sequenceId ?? (project.sequences.length === 1 ? project.sequences[0]?.id : undefined);
      if (!sequenceId) throw new Error("AMBIGUOUS_PROJECT_TARGET: sequenceId is required");
      if (!project.sequences.some((sequence) => sequence.id === sequenceId) || catalog.activeSequenceId !== sequenceId) {
        throw new Error("TARGET_MISMATCH: requested sequence is not the active catalog target");
      }
      if (!(await this.cachedCanonicalSnapshotAvailability()).available) {
        throw new Error("STALE_CONTEXT: canonical snapshot changed during active target rebind");
      }
      const live = await this.live.readLiveState();
      if (live.project?.id !== selection.projectId || live.sequence?.id !== sequenceId
        || !live.revision || live.revision.id !== this.lastLiveRevision?.id
        || live.revision.sequence !== this.lastLiveRevision.sequence) {
        throw new Error("STALE_CONTEXT: active target changed during rebind");
      }
      this.selectedTarget = { projectId: selection.projectId, sequenceId };
      return createProjectSelectionResult(catalog, this.selectedTarget, live.revision);
    }
    if (!selection.projectId.trim()) throw new Error("INVALID_PROJECT_SELECTION: projectId is required");
    if (selection.sequenceId !== undefined && !selection.sequenceId.trim()) {
      throw new Error("INVALID_PROJECT_SELECTION: sequenceId cannot be empty");
    }

    const catalog = await this.listProjects();
    const project = catalog.projects.find((candidate) => candidate.id === selection.projectId);
    if (!project) throw new Error(`TARGET_MISMATCH: selected project ${selection.projectId} is absent from the project catalog`);
    const sequenceId = selection.sequenceId ?? (project.sequences.length === 1 ? project.sequences[0]?.id : undefined);
    if (!sequenceId) throw new Error(`AMBIGUOUS_PROJECT_TARGET: sequenceId is required for project ${selection.projectId}`);
    if (!project.sequences.some((sequence) => sequence.id === sequenceId)) {
      throw new Error(`TARGET_MISMATCH: selected sequence ${sequenceId} is absent from project ${selection.projectId}`);
    }

    const target = { projectId: selection.projectId, sequenceId };
    const result = await this.live.selectProject(target);
    validateProjectCatalog(result);
    if (result.activeProjectId !== target.projectId || result.activeSequenceId !== target.sequenceId
      || result.observedActiveTarget.projectId !== target.projectId
      || result.observedActiveTarget.sequenceId !== target.sequenceId
      || result.requestedTarget.projectId !== target.projectId
      || result.requestedTarget.sequenceId !== target.sequenceId) {
      throw new Error("TARGET_MISMATCH: live project selection did not confirm the requested project and sequence");
    }

    const live = await this.live.readLiveState();
    if (live.project?.id !== target.projectId || live.sequence?.id !== target.sequenceId) {
      throw new Error("TARGET_MISMATCH: active project or sequence differs from the selected target");
    }
    if (!live.revision?.id || !Number.isSafeInteger(live.revision.sequence)) {
      throw new Error("FINAL_CUT_CANONICAL_REVISION_UNAVAILABLE: live revision is incomplete after project selection");
    }
    if (result.observedRevision.id !== live.revision.id || result.observedRevision.sequence !== live.revision.sequence) {
      throw new Error("STALE_CONTEXT: live revision changed during project selection");
    }

    this.selectedTarget = target;
    return structuredClone(result);
  }

  public async readLiveState(): Promise<EditorLiveState> {
    return this.live.readLiveState();
  }

  public async liveChangesSince(revision: ContextRevision, waitMs = 0): Promise<EditorChange[]> {
    return this.live.liveChangesSince(revision, waitMs);
  }

  private async assertActiveTarget(snapshot: ProjectSnapshot): Promise<EditorLiveState> {
    const live = await this.live.readLiveState();
    this.assertSelectedTarget(live);
    if (!live.project || live.project.id !== snapshot.projectId) {
      throw new Error(`TARGET_MISMATCH: active project identity ${live.project?.id ?? "<unavailable>"} does not match exported project ${snapshot.projectId}`);
    }
    if (live.project.name !== snapshot.projectName) {
      throw new Error(`TARGET_MISMATCH: exported project ${snapshot.projectName} is not active Final Cut project ${live.project.name}`);
    }
    if (!live.sequence || live.sequence.id !== snapshot.timeline.id) {
      throw new Error(`TARGET_MISMATCH: active sequence identity ${live.sequence?.id ?? "<unavailable>"} does not match exported sequence ${snapshot.timeline.id}`);
    }
    if (live.sequence.name !== snapshot.timeline.name) {
      throw new Error(`TARGET_MISMATCH: exported sequence ${snapshot.timeline.name} is not active Final Cut sequence ${live.sequence.name}`);
    }
    if (!live.revision?.id || !Number.isSafeInteger(live.revision.sequence)) {
      throw new Error("FINAL_CUT_CANONICAL_REVISION_UNAVAILABLE: live revision is incomplete");
    }
    return live;
  }

  private async resolveBackgroundCatalog(): Promise<FinalCutBackgroundCatalogProvider | undefined> {
    if (this.backgroundCatalog) return this.backgroundCatalog;
    if (!this.live.listProjects || !this.live.getCapabilities) return undefined;
    try {
      const capabilities = await this.live.getCapabilities({ probeCanonicalSnapshot: false });
      if (!capabilities.editor.projectCatalogRead) return undefined;
      const identity = await this.live.getIdentity();
      return {
        backend: identity.backend,
        listProjects: () => this.live.listProjects!(),
      };
    } catch {
      return undefined;
    }
  }

  private async projectSelectionCapability(): Promise<{ available: boolean; mode: ProjectSelectionMode }> {
    if (!this.live.selectProject || !this.live.getCapabilities) return { available: false, mode: "unavailable" };
    try {
      const capabilities = await this.live.getCapabilities({ probeCanonicalSnapshot: false });
      const mode = projectSelectionMode(capabilities.editor);
      const available = capabilities.editor.projectSelection === true && mode !== "unavailable";
      return {
        available,
        mode: available ? mode : "unavailable",
      };
    } catch {
      return { available: false, mode: "unavailable" };
    }
  }

  private assertSelectedTarget(live: EditorLiveState): void {
    if (this.selectedTarget && (live.project?.id !== this.selectedTarget.projectId
      || live.sequence?.id !== this.selectedTarget.sequenceId)) {
      throw new Error(`TARGET_MISMATCH: active project or sequence differs from the explicitly selected target ${this.selectedTarget.projectId}/${this.selectedTarget.sequenceId}`);
    }
  }

  private async readBackgroundCatalog(provider: FinalCutBackgroundCatalogProvider): Promise<ProjectCatalog> {
    const before = await this.readLiveStateSafely();
    const catalog = await provider.listProjects();
    validateProjectCatalog(catalog);
    const after = await this.readLiveStateSafely();
    const liveIdentity = before && after ? await this.live.getIdentity() : undefined;
    const liveSelection = await this.projectSelectionCapability();
    const cached = await this.cachedCanonicalSnapshotAvailability();
    const selection = liveSelection.available ? liveSelection : cached.available
      ? { available: true, mode: "active-target-only" as const } : liveSelection;
    return reconcileProjectCatalog(catalog, {
      ...(before && after ? { before, after } : {}),
      provenance: {
        catalog: {
          source: "background-library",
          backend: provider.backend ?? "final-cut-background-library",
          guarantee: "observed",
        },
        ...(liveIdentity ? {
          live: {
            source: "live-socket",
            backend: liveIdentity.backend,
            guarantee: "observed" as const,
          },
        } : {}),
        selection: {
          available: selection.available,
          mode: selection.mode,
          ...(!selection.available ? {
            unavailableReason: "project selection is not exposed by the background provider",
          } : {}),
        },
      },
    });
  }

  private async readLiveStateSafely(): Promise<EditorLiveState | undefined> {
    try {
      return await this.live.readLiveState();
    } catch {
      return undefined;
    }
  }
}

type CanonicalOperation = Extract<WorkflowOperation, { type: "rename-clip" | "trim-clip" | "add-marker" | "ripple-delete" | "set-gain" }>;

function assertCanonicalSourceBindingAvailable(resolver: CanonicalNativeTargetResolver, operation: CanonicalOperation): void {
  if (operation.type !== "add-marker" && !hasCanonicalSourceBinding(resolver)) {
    throw new Error("CAPABILITY_UNAVAILABLE: native occurrence source binding cannot be independently observed");
  }
}

function hasCanonicalSourceBinding(resolver: CanonicalNativeTargetResolver): boolean {
  try {
    return resolver.sourceBindingAvailable === true;
  } catch {
    return false;
  }
}

function supportedCanonicalOperation(operations: WorkflowOperation[]): CanonicalOperation {
  if (operations.length !== 1 || (operations[0]?.type !== "rename-clip" && operations[0]?.type !== "trim-clip" && operations[0]?.type !== "add-marker" && operations[0]?.type !== "ripple-delete" && operations[0]?.type !== "set-gain")) {
    throw new Error("CAPABILITY_UNAVAILABLE: final-cut native canonical provider supports one rename-clip, trim-clip, add-marker, ripple-delete, or set-gain transaction");
  }
  return operations[0].type === "rename-clip"
    ? validateCanonicalRename(operations[0])
    : operations[0].type === "add-marker"
      ? validateCanonicalMarker(operations[0])
      : operations[0].type === "set-gain"
        ? validateCanonicalGain(operations[0])
        : operations[0];
}

interface CanonicalOperationTarget {
  clip: ProjectSnapshot["timeline"]["clips"][number];
  range?: { start: RationalTime; end: RationalTime };
}

function canonicalTargetForOperation(
  snapshot: ProjectSnapshot,
  operation: Extract<CanonicalOperation, { type: "rename-clip" | "trim-clip" | "ripple-delete" | "set-gain" }>,
): CanonicalOperationTarget {
  if (operation.type === "rename-clip" || operation.type === "trim-clip" || operation.type === "set-gain") {
    const clip = snapshot.timeline.clips.find(({ id }) => id === operation.clipId);
    if (!clip) throw new Error(`CLIP_NOT_FOUND: ${operation.clipId}`);
    return { clip };
  }
  if (operation.timelineId !== snapshot.timeline.id) {
    throw new Error(`TIMELINE_NOT_FOUND: ${operation.timelineId}`);
  }
  const range = canonicalRippleRange(snapshot, operation.range);
  const candidates = snapshot.timeline.clips.filter((candidate) => {
    const end = addRational(candidate.startTime, candidate.durationTime);
    return compareRational(candidate.startTime, range.end) < 0 && compareRational(end, range.start) > 0;
  });
  if (candidates.length === 0) {
    throw new Error("TARGET_NOT_FOUND: ripple-delete range does not intersect a timeline occurrence");
  }
  if (candidates.length > 1) {
    throw new Error("AMBIGUOUS_TIMELINE_TARGET: ripple-delete range intersects multiple timeline occurrences");
  }
  const clip = candidates[0]!;
  const clipEnd = addRational(clip.startTime, clip.durationTime);
  if (compareRational(range.start, clip.startTime) < 0 || compareRational(range.end, clipEnd) > 0) {
    throw new Error("INVALID_OPERATION: ripple-delete range must fit inside one timeline occurrence");
  }
  if (compareRational(range.start, clip.startTime) > 0 && compareRational(range.end, clipEnd) < 0) {
    throw new Error("INVALID_OPERATION: ripple-delete middle-of-clip range requires a source-preserving split");
  }
  return { clip, range };
}

function projectCanonicalOperation(snapshot: ProjectSnapshot, operation: CanonicalOperation): ProjectSnapshot {
  if (operation.type === "rename-clip" || operation.type === "set-gain") {
    const { clip } = canonicalTargetForOperation(snapshot, operation);
    return {
      ...structuredClone(snapshot),
      timeline: {
        ...structuredClone(snapshot.timeline),
        clips: snapshot.timeline.clips.map((candidate) => {
          if (candidate.id !== clip.id) return candidate;
          return operation.type === "rename-clip"
            ? { ...candidate, name: operation.name }
            : { ...candidate, gainDb: operation.gainDb };
        }),
      },
    };
  }
  if (operation.type === "trim-clip") {
    const preview = structuredClone(snapshot);
    const { clip } = canonicalTargetForOperation(preview, operation);
    const trimDuration = validateCanonicalTrim(operation, clip, preview);
    if (operation.ripple) {
      return projectCanonicalRippleDelete(snapshot, {
        start: addRational(clip.startTime, trimDuration),
        end: addRational(clip.startTime, clip.durationTime),
      });
    }
    const updatedClip = {
      ...clip,
      duration: rationalSeconds(trimDuration),
      durationTime: trimDuration,
    };
    preview.timeline.clips = preview.timeline.clips.map((candidate) => (
      candidate.id === clip.id ? updatedClip : candidate
    ));
    preview.timeline.storyElements = preview.timeline.storyElements.map((element) => (
      element.id === clip.id
        ? { ...element, duration: updatedClip.duration, durationTime: updatedClip.durationTime }
        : element
    ));
    const oldTimelineEnd = snapshot.timeline.durationTime
      ? addRational(clip.startTime, clip.durationTime)
      : undefined;
    if (oldTimelineEnd && snapshot.timeline.durationTime && sameRational(oldTimelineEnd, snapshot.timeline.durationTime)) {
      const nextTimelineEnd = addRational(clip.startTime, trimDuration);
      preview.timeline.durationTime = nextTimelineEnd;
      preview.timeline.duration = rationalSeconds(nextTimelineEnd);
    }
    return preview;
  }
  if (operation.type === "ripple-delete") {
    const target = canonicalTargetForOperation(snapshot, operation);
    return projectCanonicalRippleDelete(snapshot, target.range!);
  }
  const range = canonicalMarkerRange(snapshot, operation.marker);
  if (snapshot.timeline.markers.some(({ id }) => id === operation.marker.id)) {
    throw new Error(`MARKER_ALREADY_EXISTS: ${operation.marker.id}`);
  }
  const marker = {
    ...structuredClone(operation.marker),
    start: rationalSeconds(range.start),
    duration: rationalSeconds(range.duration),
    startTime: range.start,
    durationTime: range.duration,
  };
  return {
    ...structuredClone(snapshot),
    timeline: {
      ...structuredClone(snapshot.timeline),
      markers: [...snapshot.timeline.markers, marker],
    },
  };
}

function assertExactCanonicalProjection(
  before: ProjectSnapshot,
  after: ProjectSnapshot,
  operation: Extract<CanonicalOperation, { type: "rename-clip" | "trim-clip" | "set-gain" }>,
): void {
  const expected = projectCanonicalOperation(before, operation);
  if (canonicalSnapshotDigest(normalizeCanonicalSnapshot(after)) !== canonicalSnapshotDigest(normalizeCanonicalSnapshot(expected))) {
    throw new Error(`FINAL_CUT_CANONICAL_READBACK_FAILED: ${operation.type} readback differed from the exact canonical projection`);
  }
}

function projectCanonicalRippleDelete(
  snapshot: ProjectSnapshot,
  range: { start: RationalTime; end: RationalTime },
): ProjectSnapshot {
  const duration = subtractRational(range.end, range.start);
  const clips = snapshot.timeline.clips.flatMap((clip) => projectClipAfterRippleDelete(clip, range, duration));
  const storyElements = snapshot.timeline.storyElements.flatMap((element) => projectStoryElementAfterRippleDelete(element, range, duration));
  const markers = snapshot.timeline.markers.flatMap((marker) => projectMarkerAfterRippleDelete(marker, range, duration));
  const captions = snapshot.timeline.captions.flatMap((caption) => projectCaptionAfterRippleDelete(caption, range, duration));
  const timelineDuration = subtractRational(snapshot.timeline.durationTime ?? secondsToRational(snapshot.timeline.duration, snapshot.timeline.frameDuration), duration);
  return {
    ...structuredClone(snapshot),
    timeline: {
      ...structuredClone(snapshot.timeline),
      duration: rationalSeconds(timelineDuration),
      durationTime: timelineDuration,
      clips,
      storyElements,
      markers,
      captions,
    },
  };
}

function projectClipAfterRippleDelete(
  clip: ProjectSnapshot["timeline"]["clips"][number],
  range: { start: RationalTime; end: RationalTime },
  removedDuration: RationalTime,
): ProjectSnapshot["timeline"]["clips"] {
  const clipEnd = addRational(clip.startTime, clip.durationTime);
  if (compareRational(clipEnd, range.start) <= 0) return [structuredClone(clip)];
  if (compareRational(clip.startTime, range.end) >= 0) {
    const startTime = subtractRational(clip.startTime, removedDuration);
    return [{ ...structuredClone(clip), start: rationalSeconds(startTime), startTime }];
  }
  if (compareRational(clip.startTime, range.start) < 0) {
    const duration = subtractRational(range.start, clip.startTime);
    return compareRational(duration, zeroRational()) > 0
      ? [{ ...structuredClone(clip), duration: rationalSeconds(duration), durationTime: duration }]
      : [];
  }
  if (compareRational(clipEnd, range.end) > 0) {
    const duration = subtractRational(clipEnd, range.end);
    return [{
      ...structuredClone(clip),
      start: rationalSeconds(range.start),
      startTime: structuredClone(range.start),
      duration: rationalSeconds(duration),
      durationTime: duration,
    }];
  }
  return [];
}

function projectStoryElementAfterRippleDelete(
  element: ProjectSnapshot["timeline"]["storyElements"][number],
  range: { start: RationalTime; end: RationalTime },
  removedDuration: RationalTime,
): ProjectSnapshot["timeline"]["storyElements"] {
  if (!element.startTime || !element.durationTime) return [structuredClone(element)];
  const elementEnd = addRational(element.startTime, element.durationTime);
  if (compareRational(elementEnd, range.start) <= 0) return [structuredClone(element)];
  if (compareRational(element.startTime, range.end) >= 0) {
    const startTime = subtractRational(element.startTime, removedDuration);
    return [{ ...structuredClone(element), start: rationalSeconds(startTime), startTime }];
  }
  if (compareRational(element.startTime, range.start) < 0) {
    const duration = subtractRational(range.start, element.startTime);
    return compareRational(duration, zeroRational()) > 0
      ? [{ ...structuredClone(element), duration: rationalSeconds(duration), durationTime: duration }]
      : [];
  }
  if (compareRational(elementEnd, range.end) > 0) {
    const duration = subtractRational(elementEnd, range.end);
    return [{
      ...structuredClone(element),
      start: rationalSeconds(range.start),
      startTime: structuredClone(range.start),
      duration: rationalSeconds(duration),
      durationTime: duration,
    }];
  }
  return [];
}

function projectMarkerAfterRippleDelete(
  marker: ProjectSnapshot["timeline"]["markers"][number],
  range: { start: RationalTime; end: RationalTime },
  removedDuration: RationalTime,
): ProjectSnapshot["timeline"]["markers"] {
  const start = marker.startTime ?? secondsToRational(marker.start, undefined);
  const duration = marker.durationTime ?? secondsToRational(marker.duration, undefined);
  const end = addRational(start, duration);
  if (compareRational(end, range.start) <= 0) return [structuredClone(marker)];
  if (compareRational(start, range.end) >= 0) {
    const shifted = subtractRational(start, removedDuration);
    return [{ ...structuredClone(marker), start: rationalSeconds(shifted), startTime: shifted }];
  }
  return [];
}

function projectCaptionAfterRippleDelete(
  caption: ProjectSnapshot["timeline"]["captions"][number],
  range: { start: RationalTime; end: RationalTime },
  removedDuration: RationalTime,
): ProjectSnapshot["timeline"]["captions"] {
  const start = caption.startTime ?? secondsToRational(caption.start, undefined);
  const duration = caption.durationTime ?? secondsToRational(caption.duration, undefined);
  const end = addRational(start, duration);
  if (compareRational(end, range.start) <= 0) return [structuredClone(caption)];
  if (compareRational(start, range.end) >= 0) {
    const shifted = subtractRational(start, removedDuration);
    return [{ ...structuredClone(caption), start: rationalSeconds(shifted), startTime: shifted }];
  }
  return [];
}

function canonicalRippleRange(snapshot: ProjectSnapshot, range: TimeRange): { start: RationalTime; end: RationalTime } {
  const frameDuration = snapshot.timeline.frameDuration;
  if (!frameDuration) throw new Error("CAPABILITY_UNAVAILABLE: ripple-delete requires sequence frame duration");
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) {
    throw new Error("INVALID_OPERATION: ripple-delete range must be finite and increasing");
  }
  const start = range.startTime ?? secondsToRational(range.start, frameDuration);
  const duration = range.durationTime ?? secondsToRational(range.end - range.start, frameDuration);
  if (Math.abs(rationalSeconds(start) - range.start) > 0.000001
    || Math.abs(rationalSeconds(duration) - (range.end - range.start)) > 0.000001) {
    throw new Error("INVALID_OPERATION: ripple-delete rational range disagrees with its numeric coordinates");
  }
  if (compareRational(duration, zeroRational()) <= 0) {
    throw new Error("INVALID_OPERATION: ripple-delete range must have positive duration");
  }
  const end = addRational(start, duration);
  const timelineDuration = snapshot.timeline.durationTime ?? secondsToRational(snapshot.timeline.duration, frameDuration);
  if (compareRational(start, zeroRational()) < 0 || compareRational(end, timelineDuration) > 0) {
    throw new Error(
      `INVALID_OPERATION: ripple-delete range [${range.start}, ${range.end}) must fit timeline bounds [0, ${rationalSeconds(timelineDuration)})`,
    );
  }
  if (!isFrameAligned(start, zeroRational(), frameDuration) || !isFrameAligned(end, zeroRational(), frameDuration)) {
    throw new Error("INVALID_OPERATION: ripple-delete range must be frame-aligned");
  }
  return { start, end };
}

function assertRippleDeleteReadback(
  before: ProjectSnapshot,
  after: ProjectSnapshot,
  targetClip: ProjectSnapshot["timeline"]["clips"][number],
  range: { start: RationalTime; end: RationalTime },
): void {
  const expected = projectCanonicalRippleDelete(before, range);
  if (canonicalSnapshotDigest(normalizeCanonicalSnapshot(after)) !== canonicalSnapshotDigest(normalizeCanonicalSnapshot(expected))) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: ripple-delete readback differed from the exact canonical projection");
  }
  if (!after.timeline.durationTime || !expected.timeline.durationTime
    || !sameRational(after.timeline.durationTime, expected.timeline.durationTime)) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: ripple-delete duration was not read back exactly");
  }
  const expectedTarget = expected.timeline.clips.find(({ id }) => id === targetClip.id);
  const actualTarget = after.timeline.clips.find(({ id }) => id === targetClip.id);
  if (Boolean(expectedTarget) !== Boolean(actualTarget)) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: ripple-delete target occurrence changed unexpectedly");
  }
  if (expectedTarget && actualTarget && (
    !sameRational(expectedTarget.startTime, actualTarget.startTime)
    || !sameRational(expectedTarget.durationTime, actualTarget.durationTime)
  )) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: ripple-delete target range was not read back exactly");
  }
  for (const expectedClip of expected.timeline.clips) {
    const beforeClip = before.timeline.clips.find(({ id }) => id === expectedClip.id);
    if (!beforeClip || compareRational(beforeClip.startTime, range.end) < 0) continue;
    const actualClip = after.timeline.clips.find(({ id }) => id === expectedClip.id);
    if (!actualClip || !sameRational(actualClip.startTime, expectedClip.startTime)) {
      throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: ripple-delete did not preserve the shifted occurrence coordinates");
    }
  }
}

function normalizeCanonicalSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  const normalized = structuredClone(snapshot);
  normalized.timeline.durationTime = normalized.timeline.durationTime
    ? normalizeRationalTime(normalized.timeline.durationTime)
    : normalized.timeline.durationTime;
  normalized.timeline.frameDuration = normalized.timeline.frameDuration
    ? normalizeRationalTime(normalized.timeline.frameDuration)
    : normalized.timeline.frameDuration;
  normalized.timeline.clips = normalized.timeline.clips.map((clip) => ({
    ...clip,
    startTime: normalizeRationalTime(clip.startTime),
    durationTime: normalizeRationalTime(clip.durationTime),
    ...(clip.sourceStartTime ? { sourceStartTime: normalizeRationalTime(clip.sourceStartTime) } : {}),
  }));
  normalized.timeline.storyElements = normalized.timeline.storyElements.map((element) => ({
    ...element,
    ...(element.startTime ? { startTime: normalizeRationalTime(element.startTime) } : {}),
    ...(element.durationTime ? { durationTime: normalizeRationalTime(element.durationTime) } : {}),
  }));
  normalized.timeline.markers = normalized.timeline.markers.map((marker) => ({
    ...marker,
    ...(marker.startTime ? { startTime: normalizeRationalTime(marker.startTime) } : {}),
    ...(marker.durationTime ? { durationTime: normalizeRationalTime(marker.durationTime) } : {}),
  }));
  normalized.timeline.captions = normalized.timeline.captions.map((caption) => ({
    ...caption,
    ...(caption.startTime ? { startTime: normalizeRationalTime(caption.startTime) } : {}),
    ...(caption.durationTime ? { durationTime: normalizeRationalTime(caption.durationTime) } : {}),
  }));
  return normalized;
}

function normalizeRationalTime(value: RationalTime): RationalTime {
  const [numerator, denominator] = rationalParts(value);
  return normalizeRational(numerator, denominator);
}

function canonicalMarkerRange(snapshot: ProjectSnapshot, marker: Extract<CanonicalOperation, { type: "add-marker" }>["marker"]): { start: RationalTime; duration: RationalTime; end: RationalTime } {
  if (!marker.id.trim() || !marker.name.trim()) throw new Error("INVALID_OPERATION: marker id and name are required");
  if (!Number.isFinite(marker.start) || !Number.isFinite(marker.duration) || marker.start < 0 || marker.duration < 0) {
    throw new Error("INVALID_OPERATION: marker position and duration must be finite and non-negative");
  }
  const frameDuration = snapshot.timeline.frameDuration;
  if (!frameDuration) throw new Error("CAPABILITY_UNAVAILABLE: marker requires sequence frame duration");
  const start = marker.startTime ?? secondsToRational(marker.start, frameDuration);
  const duration = marker.durationTime ?? secondsToRational(marker.duration, frameDuration);
  if (Math.abs(rationalSeconds(start) - marker.start) > 0.000001
    || Math.abs(rationalSeconds(duration) - marker.duration) > 0.000001) {
    throw new Error("INVALID_OPERATION: marker rational coordinates disagree with numeric coordinates");
  }
  const end = addRational(start, duration);
  const timelineDuration = snapshot.timeline.durationTime ?? secondsToRational(snapshot.timeline.duration, frameDuration);
  if (!isFrameAligned(start, zeroRational(), frameDuration) || !isFrameAligned(duration, zeroRational(), frameDuration)
    || compareRational(end, timelineDuration) > 0) {
    throw new Error("INVALID_OPERATION: marker must be frame-aligned and fit inside the active timeline");
  }
  return { start, duration, end };
}

function assertMarkerReadback(
  before: ProjectSnapshot,
  after: ProjectSnapshot,
  marker: Extract<CanonicalOperation, { type: "add-marker" }>["marker"],
  range: { start: RationalTime; duration: RationalTime },
): void {
  const matches = after.timeline.markers.filter((candidate) => candidate.name === marker.name
    && sameRational(candidate.startTime ?? secondsToRational(candidate.start), range.start)
    && sameRational(candidate.durationTime ?? secondsToRational(candidate.duration), range.duration));
  const beforeMatches = before.timeline.markers.filter((candidate) => candidate.name === marker.name
    && sameRational(candidate.startTime ?? secondsToRational(candidate.start), range.start)
    && sameRational(candidate.durationTime ?? secondsToRational(candidate.duration), range.duration));
  if (matches.length !== beforeMatches.length + 1) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: native marker was not uniquely read back at the requested rational position");
  }
  const priorIds = new Set(before.timeline.markers.map(({ id }) => id));
  const added = after.timeline.markers.filter(({ id }) => !priorIds.has(id));
  if (priorIds.size !== before.timeline.markers.length
    || new Set(after.timeline.markers.map(({ id }) => id)).size !== after.timeline.markers.length
    || added.length !== 1 || !matches.includes(added[0]!)) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: native marker identity is ambiguous");
  }
  const expected = projectCanonicalOperation(before, { type: "add-marker", timelineId: before.timeline.id, marker });
  expected.timeline.markers = expected.timeline.markers.map((candidate) => candidate.id === marker.id
    ? { ...candidate, id: added[0]!.id } : candidate);
  const normalizedExpected = normalizeCanonicalSnapshot(expected);
  const normalizedAfter = normalizeCanonicalSnapshot(after);
  normalizedExpected.timeline.markers.sort((left, right) => left.id.localeCompare(right.id));
  normalizedAfter.timeline.markers.sort((left, right) => left.id.localeCompare(right.id));
  if (canonicalSnapshotDigest(normalizedAfter) !== canonicalSnapshotDigest(normalizedExpected)) {
    throw new Error("FINAL_CUT_CANONICAL_READBACK_FAILED: marker readback differed from the exact canonical projection");
  }
}

function canonicalMethodAvailable(native: CanonicalNativeMutationPort, type: CanonicalOperation["type"]): boolean {
  if (typeof native.undo !== "function") return false;
  switch (type) {
    case "rename-clip": return typeof native.renameSelectedClip === "function";
    case "trim-clip": return typeof native.trimSelectedClipToRange === "function";
    case "add-marker": return typeof native.addMarkerAtTime === "function";
    case "ripple-delete": return typeof native.rippleDeleteRange === "function";
    case "set-gain": return typeof native.setSelectedClipGain === "function";
  }
}

function assertCanonicalOperationAvailable(
  native: CanonicalNativeMutationPort,
  operation: CanonicalOperation,
): void {
  if (!canonicalMethodAvailable(native, operation.type)) {
    throw new Error(`CAPABILITY_UNAVAILABLE: final-cut native canonical ${operation.type} or Undo`);
  }
}

function parseRationalTime(value: RationalTime, label: string): { value: bigint; timescale: bigint } {
  if (!value || !/^-?\d+$/.test(value.value) || !/^\d+$/.test(value.timescale) || value.timescale === "0") {
    throw new Error(`${label} must be an integer rational`);
  }
  return { value: BigInt(value.value), timescale: BigInt(value.timescale) };
}

function validateCanonicalTrim(
  operation: Extract<CanonicalOperation, { type: "trim-clip" }>,
  clip: ProjectSnapshot["timeline"]["clips"][number],
  snapshot: ProjectSnapshot,
): RationalTime {
  if (!operation.durationTime) {
    throw new Error("INVALID_OPERATION: native trim requires an exact durationTime");
  }
  const duration = parseRationalTime(operation.durationTime, "INVALID_OPERATION: trim durationTime");
  const currentDuration = parseRationalTime(clip.durationTime, "INVALID_PROJECT_STATE: clip durationTime");
  if (duration.value <= 0n || compareRational(operation.durationTime, clip.durationTime) >= 0) {
    throw new Error("INVALID_OPERATION: native trim duration must be shorter than the current occurrence");
  }
  if (!Number.isFinite(operation.duration)
    || Math.abs(operation.duration - Number(duration.value) / Number(duration.timescale)) > 1e-9) {
    throw new Error("INVALID_OPERATION: trim duration and durationTime must agree");
  }
  const frame = snapshot.timeline.frameDuration;
  if (!frame || !isFrameAligned(operation.durationTime, zeroRational(), frame)) {
    throw new Error("FRAME_ALIGNMENT_REQUIRED: native trim duration must align to the sequence frame duration");
  }
  if (currentDuration.value <= 0n) throw new Error("INVALID_PROJECT_STATE: clip durationTime must be positive");
  return structuredClone(operation.durationTime);
}

function validateCanonicalRename(
  operation: Extract<EditOperation, { type: "rename-clip" }>,
): Extract<EditOperation, { type: "rename-clip" }> {
  if (!operation.name.trim()) throw new Error("INVALID_OPERATION: clip name cannot be empty");
  return operation;
}

function validateCanonicalMarker(
  operation: Extract<EditOperation, { type: "add-marker" }>,
): Extract<EditOperation, { type: "add-marker" }> {
  return operation;
}

function validateCanonicalGain(
  operation: Extract<EditOperation, { type: "set-gain" }>,
): Extract<EditOperation, { type: "set-gain" }> {
  if (!Number.isFinite(operation.gainDb)) throw new Error("INVALID_OPERATION: gain must be finite");
  if (operation.gainDb < -6 || operation.gainDb > 6) {
    throw new Error("INVALID_OPERATION: gain must be between -6 and 6 dB");
  }
  return operation;
}

function sameRational(left: RationalTime, right: RationalTime): boolean {
  try {
    const [leftValue, leftScale] = rationalParts(left);
    const [rightValue, rightScale] = rationalParts(right);
    return leftValue * rightScale === rightValue * leftScale;
  } catch {
    return false;
  }
}

function rationalParts(value: RationalTime): [bigint, bigint] {
  if (typeof value?.value !== "string" || typeof value.timescale !== "string"
    || !/^-?\d+$/.test(value.value) || !/^\d+$/.test(value.timescale)) {
    throw new Error("INVALID_OPERATION: rational coordinates must be decimal integer strings");
  }
  const numerator = BigInt(value.value);
  const denominator = BigInt(value.timescale);
  if (denominator <= 0n) throw new Error("INVALID_OPERATION: rational timescale must be positive");
  return [numerator, denominator];
}

function normalizeRational(numerator: bigint, denominator: bigint): RationalTime {
  const divisor = gcd(numerator < 0n ? -numerator : numerator, denominator);
  return { value: (numerator / divisor).toString(), timescale: (denominator / divisor).toString() };
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left;
  let b = right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a || 1n;
}

function addRational(left: RationalTime, right: RationalTime): RationalTime {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  return normalizeRational(leftValue * rightScale + rightValue * leftScale, leftScale * rightScale);
}

function subtractRational(left: RationalTime, right: RationalTime): RationalTime {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  return normalizeRational(leftValue * rightScale - rightValue * leftScale, leftScale * rightScale);
}

function compareRational(left: RationalTime, right: RationalTime): number {
  const [leftValue, leftScale] = rationalParts(left);
  const [rightValue, rightScale] = rationalParts(right);
  const difference = leftValue * rightScale - rightValue * leftScale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function isFrameAligned(value: RationalTime, origin: RationalTime, frameDuration: RationalTime): boolean {
  const [valueNumerator, valueDenominator] = rationalParts(normalizeRational(
    rationalParts(value)[0] * rationalParts(origin)[1] - rationalParts(origin)[0] * rationalParts(value)[1],
    rationalParts(value)[1] * rationalParts(origin)[1],
  ));
  const [frameNumerator, frameDenominator] = rationalParts(frameDuration);
  return (valueNumerator * frameDenominator) % (valueDenominator * frameNumerator) === 0n;
}

function zeroRational(): RationalTime {
  return { value: "0", timescale: "1" };
}

function rationalSeconds(value: RationalTime): number {
  const [numerator, denominator] = rationalParts(value);
  return Number(numerator) / Number(denominator);
}

function secondsToRational(seconds: number, frameDuration?: RationalTime): RationalTime {
  if (!Number.isFinite(seconds)) throw new Error("INVALID_OPERATION: time must be finite");
  if (frameDuration) {
    const frameSeconds = rationalSeconds(frameDuration);
    const frames = Math.round(seconds / frameSeconds);
    if (Math.abs(seconds - frames * frameSeconds) > 0.000001) throw new Error("INVALID_OPERATION: time must be frame-aligned");
    const [frameValue, frameScale] = rationalParts(frameDuration);
    return normalizeRational(BigInt(frames) * frameValue, frameScale);
  }
  const scaled = BigInt(Math.round(seconds * 1_000_000_000));
  return normalizeRational(scaled, 1_000_000_000n);
}

function unavailableCanonicalSnapshot(reason: string): CapabilityDescriptor {
  return {
    available: false,
    backend: "final-cut-native-canonical",
    guarantee: "none",
    unavailableReason: reason,
  };
}

function previewRevision(snapshot: ProjectSnapshot, before: ContextRevision): ContextRevision {
  return {
    id: `canonical:${canonicalSnapshotDigest(snapshot)}`,
    sequence: before.sequence + 1,
    timestamp: new Date().toISOString(),
  };
}

function assertSameRevision(expected: ContextRevision, actual: ContextRevision): void {
  if (!sameRevision(expected, actual)) throw new Error("STALE_CONTEXT: canonical Final Cut revision changed before mutation");
}

function sameRevision(left: ContextRevision, right: ContextRevision): boolean {
  return left.id === right.id && left.sequence === right.sequence;
}

async function executeCanonicalAppleScript(script: string): Promise<string> {
  try {
    const result = await execFile("osascript", ["-e", script], {
      maxBuffer: 1_000_000,
      timeout: CANONICAL_APPLE_EVENT_TIMEOUT_MS,
    });
    return result.stdout.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.includes("ETIMEDOUT") || detail.includes("timed out")) {
      throw new Error(`FINAL_CUT_CANONICAL_AUTOMATION_TIMEOUT: Export XML AppleEvent exceeded ${CANONICAL_APPLE_EVENT_TIMEOUT_MS}ms`);
    }
    if (detail.includes("not authorized") || detail.includes("-1743") || detail.includes("-25211")) {
      throw new Error(`FINAL_CUT_CANONICAL_PERMISSION_REQUIRED: ${detail}`);
    }
    throw new Error(`FINAL_CUT_CANONICAL_AUTOMATION_FAILED: ${detail}`);
  }
}

async function readCanonicalExport(
  path: string,
  timeoutMs: number,
  pollIntervalMs: number,
  target?: FcpxmlTargetBinding,
  readbackTarget?: FinalCutCanonicalSnapshotSourceOptions["readbackTarget"],
): Promise<ProjectSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let previousSignature: string | undefined;
  let lastReadError: unknown;

  while (Date.now() <= deadline) {
    let readablePath: string | undefined;
    let signature: string | undefined;
    for (const candidatePath of [path, join(`${path}.fcpxmld`, "Info.fcpxml")]) {
      try {
        const details = await stat(candidatePath);
        if (details.isFile() && details.size > 0) {
          readablePath = candidatePath;
          signature = `${candidatePath}:${details.size}:${details.mtimeMs}`;
          break;
        }
      } catch {
        // The Save dialog or Final Cut directory package may still be open.
      }
    }

    if (readablePath && signature && signature === previousSignature) {
      try {
        const snapshot = await new FcpxmlDocumentAdapter(readablePath, target, {
          allowMissingImmutableIdsForReadback: Boolean(readbackTarget),
        }).readProject();
        if (readbackTarget) {
          if (snapshot.projectName !== readbackTarget.projectName || snapshot.timeline.name !== readbackTarget.sequenceName) {
            throw new Error("TARGET_MISMATCH: canonical export project and sequence names differ from the catalog-bound created target");
          }
          snapshot.projectId = readbackTarget.projectId;
          snapshot.timeline.id = readbackTarget.sequenceId;
        }
        return snapshot;
      } catch (error) {
        lastReadError = error;
        if (error instanceof Error && error.message.includes("TARGET_MISMATCH")) throw error;
      }
    }
    previousSignature = signature;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))));
  }
  const detail = lastReadError instanceof Error ? `: ${lastReadError.message}` : "";
  throw new Error(`FINAL_CUT_CANONICAL_EXPORT_TIMEOUT: Final Cut did not provide a complete export at ${path}${detail}`);
}

function sourceBasename(source: string): string {
  try {
    const url = new URL(source);
    return basename(url.protocol === "file:" ? fileURLToPath(url) : decodeURIComponent(url.pathname));
  } catch {
    return basename(source);
  }
}

function validRationalText(value: string | undefined): boolean {
  const match = value?.trim().match(/^(-?\d+)\/(\d+)$/);
  return Boolean(match && BigInt(match[2]!) > 0n);
}

function sameRationalText(value: string, expected: { value: string; timescale: string }): boolean {
  const match = value.trim().match(/^(-?\d+)\/(\d+)$/);
  if (!match || Number(match[2]) <= 0 || Number(expected.timescale) <= 0) return false;
  return BigInt(match[1]!) * BigInt(expected.timescale) === BigInt(expected.value) * BigInt(match[2]!);
}

function appleScriptString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/[\r\n]/g, " ")}"`;
}
