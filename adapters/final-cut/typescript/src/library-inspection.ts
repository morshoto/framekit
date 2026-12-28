import { execFile as execFileCallback } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { ProjectCatalog, ProjectDescriptor, ProjectSequence, RationalTime } from "@framekit/runtime";
import { validateProjectCatalog } from "@framekit/runtime";

export const FINAL_CUT_LIBRARY_INSPECTION_BACKEND = "final-cut-background-library" as const;
export const FINAL_CUT_LIBRARY_INSPECTION_TIMEOUT_MS = 30_000;

export type FinalCutLibraryInspectionIssueCode =
  | "FINAL_CUT_LIBRARY_FIELD_UNAVAILABLE"
  | "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE"
  | "FINAL_CUT_LIBRARY_RESPONSE_INVALID"
  | "FINAL_CUT_LIBRARY_TIME_INVALID";

export interface FinalCutLibraryInspectionIssue {
  code: FinalCutLibraryInspectionIssueCode;
  message: string;
  path?: string;
  retryable: boolean;
}

export type FinalCutLibraryInspectionField<T> =
  | { status: "available"; value: T }
  | { status: "unavailable"; issue: FinalCutLibraryInspectionIssue };

export interface FinalCutLibraryInspectionSequence {
  id: string;
  name: string;
  startTime: FinalCutLibraryInspectionField<RationalTime>;
  duration: FinalCutLibraryInspectionField<RationalTime>;
  frameDuration: FinalCutLibraryInspectionField<RationalTime>;
}

export interface FinalCutLibraryInspectionProject {
  id: string;
  name: string;
  sequences: FinalCutLibraryInspectionSequence[];
}

export interface FinalCutLibraryInspectionEvent {
  id: string;
  name: string;
  projects: FinalCutLibraryInspectionProject[];
}

export interface FinalCutLibraryInspectionLibrary {
  id: string;
  name: string;
  path?: string;
  events: FinalCutLibraryInspectionEvent[];
}

export interface FinalCutLibraryInspectionCatalog {
  libraries: FinalCutLibraryInspectionLibrary[];
}

export interface FinalCutLibraryInspectionError {
  code: FinalCutLibraryInspectionIssueCode;
  message: string;
  retryable: boolean;
}

export type FinalCutLibraryInspectionResult =
  | { status: "available"; catalog: FinalCutLibraryInspectionCatalog }
  | { status: "partial"; catalog: FinalCutLibraryInspectionCatalog; issues: FinalCutLibraryInspectionIssue[] }
  | { status: "unavailable"; error: FinalCutLibraryInspectionError }
  | { status: "error"; error: FinalCutLibraryInspectionError };

type JsonRecord = Record<string, unknown>;

const execFile = promisify(execFileCallback);

export interface FinalCutLibraryInspectionProviderOptions {
  executor?: (script: string, timeoutMs: number) => Promise<string>;
  applicationIdentifier?: string;
}

/** Structured failure raised when project.list cannot use the background provider. */
export class FinalCutLibraryInspectionProviderError extends Error {
  public readonly code: FinalCutLibraryInspectionIssueCode;
  public readonly retryable: boolean;

  public constructor(public readonly failure: FinalCutLibraryInspectionError) {
    super(`${failure.code}: ${failure.message}`);
    this.name = "FinalCutLibraryInspectionProviderError";
    this.code = failure.code;
    this.retryable = failure.retryable;
  }

  public toJSON(): FinalCutLibraryInspectionError {
    return { ...this.failure };
  }
}

export function serializeFinalCutLibraryInspectionError(
  error: unknown,
): FinalCutLibraryInspectionError | undefined {
  return error instanceof FinalCutLibraryInspectionProviderError ? error.toJSON() : undefined;
}

/** Read-only Final Cut library inspection through direct Apple Events. */
export class FinalCutLibraryInspectionProvider {
  public readonly backend = FINAL_CUT_LIBRARY_INSPECTION_BACKEND;
  private readonly executor: (script: string, timeoutMs: number) => Promise<string>;
  private readonly applicationIdentifier: string;

  public constructor(options: FinalCutLibraryInspectionProviderOptions = {}) {
    this.executor = options.executor ?? executeFinalCutLibraryInspection;
    this.applicationIdentifier = options.applicationIdentifier ?? "com.apple.FinalCut";
  }

  /** Query TCC without sending an event or asking the user to grant access. */
  public async inspectPermissions(): Promise<{ automation?: boolean; accessibility?: boolean }> {
    const script = `
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
function allowed(id) {
  var target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(id);
  var status = $.AEDeterminePermissionToAutomateTarget(target.aeDesc, 0x2a2a2a2a, 0x2a2a2a2a, false);
  // Denied or would require a prompt. A stopped receiver is unknown.
  return status === 0 ? true : (status === -1743 || status === -1744 ? false : undefined);
}
var receivers = [allowed(${JSON.stringify(this.applicationIdentifier)}), allowed("com.apple.systemevents")];
JSON.stringify({
  automation: receivers.indexOf(false) >= 0 ? false : receivers.indexOf(undefined) >= 0 ? undefined : true,
  accessibility: Boolean($.AXIsProcessTrusted())
});`;
    const result = JSON.parse(await this.executor(script, FINAL_CUT_LIBRARY_INSPECTION_TIMEOUT_MS));
    return {
      ...(typeof result?.automation === "boolean" ? { automation: result.automation } : {}),
      ...(typeof result?.accessibility === "boolean" ? { accessibility: result.accessibility } : {}),
    };
  }

  public async inspectRunningCatalog(): Promise<boolean | undefined> {
    const script = buildFinalCutLibraryInspectionScript(this.applicationIdentifier, true);
    const result = parseFinalCutLibraryInspectionResponse(await this.executor(script, FINAL_CUT_LIBRARY_INSPECTION_TIMEOUT_MS));
    if (result.status === "available") return true;
    return result.status === "unavailable" ? false : undefined;
  }

  public async inspect(): Promise<FinalCutLibraryInspectionResult> {
    try {
      const response = await this.executor(
        buildFinalCutLibraryInspectionScript(this.applicationIdentifier),
        FINAL_CUT_LIBRARY_INSPECTION_TIMEOUT_MS,
      );
      return parseFinalCutLibraryInspectionResponse(response);
    } catch (error) {
      return {
        status: "unavailable",
        error: unavailableError(error),
      };
    }
  }

  public async listProjects(): Promise<ProjectCatalog> {
    const result = await this.inspect();
    if (result.status === "unavailable" || result.status === "error") {
      throw new FinalCutLibraryInspectionProviderError(result.error);
    }
    const catalog = toFinalCutProjectCatalog(result.catalog);
    try {
      validateProjectCatalog(catalog);
    } catch (error) {
      throw new FinalCutLibraryInspectionProviderError({
        code: "FINAL_CUT_LIBRARY_RESPONSE_INVALID",
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      });
    }
    return catalog;
  }

  /** Accessibility exposes display names. Refuse any ambiguous catalog projection. */
  public async resolveOpeningNames(target: {
    libraryPath?: string; libraryId?: string; eventId?: string; projectId: string; sequenceId: string; projectName: string;
  }): Promise<{ library: string; event: string; project: string }> {
    const result = await this.inspect();
    if (result.status === "error" || result.status === "unavailable") throw new Error(result.error.message);
    const libraries = result.catalog.libraries;
    const library = libraries.find(item => item.id === target.libraryId);
    const event = library?.events.find(item => item.id === target.eventId);
    const project = event?.projects.find(item => item.id === target.projectId);
    if (!library?.path || !target.libraryPath || normalizeLibraryPath(library.path) !== normalizeLibraryPath(target.libraryPath)
      || !event || !project || project.name !== target.projectName
      || libraries.filter(item => item.name === library.name).length !== 1
      || library.events.filter(item => item.name === event.name).length !== 1
      || libraries.flatMap(item => item.events.flatMap(group => group.projects)).filter(item => item.name === project.name).length !== 1
      || project.sequences.length !== 1 || project.sequences[0]?.id !== target.sequenceId) {
      throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: cannot uniquely identify library, event and project for opening");
    }
    return { library: library.name, event: event.name, project: project.name };
  }

  /** Bind a newly imported project to the exact library location requested by its FCPXML. */
  public async resolveProjectBinding(
    libraryPath: string,
    identity: { projectName: string; sequenceName: string; eventName?: string },
  ): Promise<{ projectId: string; sequenceId: string; libraryId: string; eventId: string; libraryPath: string }> {
    const result = await this.inspect();
    if (result.status === "unavailable" || result.status === "error") {
      throw new Error(`${result.error.code}: ${result.error.message}`);
    }
    const expectedPath = normalizeLibraryPath(libraryPath);
    const libraries = result.catalog.libraries.filter((library) => library.path
      && normalizeLibraryPath(library.path) === expectedPath);
    if (libraries.length === 0) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_PENDING: library has not appeared at ${expectedPath}`);
    }
    if (libraries.length !== 1) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_MISMATCH: multiple Final Cut libraries report path ${expectedPath}`);
    }
    const library = libraries[0]!;
    const matches = library.events.flatMap((event) => event.projects.flatMap((project) => {
      if (project.name !== identity.projectName) return [];
      const sequences = project.sequences.filter((sequence) => sequence.name === identity.sequenceName);
      return sequences.map((sequence) => ({ event, project, sequence }));
    }));
    if (matches.length === 0) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_PENDING: project ${identity.projectName} / sequence ${identity.sequenceName} has not appeared in ${expectedPath}`);
    }
    if (matches.length !== 1) {
      throw new Error(`FINAL_CUT_PUBLISH_TARGET_MISMATCH: expected one project and sequence in ${expectedPath}, found ${matches.length}`);
    }
    const match = matches[0]!;
    if (identity.eventName && (match.event.name !== identity.eventName
      || library.events.filter(event => event.name === identity.eventName).length !== 1
      || match.event.projects.filter(project => project.name === identity.projectName).length !== 1)) {
      throw new Error("FINAL_CUT_PUBLISH_TARGET_MISMATCH: ambiguous or unexpected imported event or project");
    }
    return {
      projectId: match.project.id,
      sequenceId: match.sequence.id,
      libraryId: library.id,
      eventId: match.event.id,
      libraryPath: expectedPath,
    };
  }
}

/** Build the JXA program used for direct, read-only Final Cut Apple Events. */
export function buildFinalCutLibraryInspectionScript(applicationIdentifier = "com.apple.FinalCut", runningOnly = false): string {
  const identifier = JSON.stringify(applicationIdentifier);
  const application = runningOnly ? `
ObjC.import("AppKit");
var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(${identifier});
if (apps.count !== 1) throw new Error("A single running Final Cut instance is required");
var finalCut = Application(apps.firstObject.processIdentifier);` : `var finalCut = Application(${identifier});`;
  return `
function safeCall(target, property) {
  try {
    var value = target[property]();
    return value === undefined ? null : value;
  } catch (_) {
    try {
      var fallback = target[property];
      return fallback === undefined ? null : fallback;
    } catch (_) {
      return null;
    }
  }
}

function collectionCall(target, property) {
  try {
    var value = target[property]();
    return value === undefined ? null : value;
  } catch (_) {
    return null;
  }
}

function textValue(target, property) {
  var value = safeCall(target, property);
  return value === null ? null : String(value);
}

function mediaTimeValue(target, property) {
  var value = safeCall(target, property);
  if (value === null) return null;
  return {
    value: textValue(value, "value"),
    timescale: textValue(value, "timescale")
  };
}

function sequenceValue(sequence) {
  return {
    id: textValue(sequence, "id"),
    name: textValue(sequence, "name"),
    startTime: mediaTimeValue(sequence, "startTime"),
    duration: mediaTimeValue(sequence, "duration"),
    frameDuration: mediaTimeValue(sequence, "frameDuration")
  };
}

function projectValue(project) {
  var sequence = safeCall(project, "sequence");
  return {
    id: textValue(project, "id"),
    name: textValue(project, "name"),
    sequence: sequence === null ? null : sequenceValue(sequence)
  };
}

function eventValue(event) {
  var projects = collectionCall(event, "projects");
  return {
    id: textValue(event, "id"),
    name: textValue(event, "name"),
    projects: projects === null ? null : projects.map(projectValue)
  };
}

function libraryValue(library) {
  var events = collectionCall(library, "events");
  return {
    id: textValue(library, "id"),
    name: textValue(library, "name"),
    path: textValue(library, "file"),
    events: events === null ? null : events.map(eventValue)
  };
}

${application}
var libraries = collectionCall(finalCut, "libraries");
JSON.stringify({
  version: 1,
  libraries: libraries === null ? null : libraries.map(libraryValue)
});`;
}

async function executeFinalCutLibraryInspection(
  script: string,
  timeoutMs = FINAL_CUT_LIBRARY_INSPECTION_TIMEOUT_MS,
): Promise<string> {
  try {
    const result = await execFile("osascript", ["-l", "JavaScript", "-e", script], {
      maxBuffer: 1_000_000,
      timeout: timeoutMs,
    });
    return result.stdout.trim();
  } catch (error) {
    throw new Error(normalizeAppleEventFailure(error));
  }
}

function normalizeAppleEventFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (isTimeoutFailure(error)) {
    return `Final Cut library Apple Events timed out: ${detail}`;
  }
  if (detail.includes("not authorized") || detail.includes("-1743") || detail.includes("-25211")) {
    return `Automation permission is required for Final Cut library inspection: ${detail}`;
  }
  return `Final Cut library Apple Events are unavailable: ${detail}`;
}

function isTimeoutFailure(error: unknown): boolean {
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; killed?: unknown; message?: unknown; signal?: unknown };
    if (candidate.code === "ETIMEDOUT") return true;
    if (candidate.killed === true && candidate.signal === "SIGTERM") return true;
    if (typeof candidate.message === "string" && /timed out/i.test(candidate.message)) return true;
  }
  return typeof error === "string" && /timed out/i.test(error);
}

function unavailableError(error: unknown): FinalCutLibraryInspectionError {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.startsWith("Automation permission is required")
    || rawMessage.startsWith("Final Cut library Apple Events are unavailable")
    ? rawMessage
    : normalizeAppleEventFailure(error);
  return {
    code: "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE",
    message,
    retryable: !message.includes("Automation permission is required"),
  };
}

/** Parse the JSON envelope returned by the direct Final Cut Apple Event query. */
export function parseFinalCutLibraryInspectionResponse(input: string | unknown): FinalCutLibraryInspectionResult {
  let payload: unknown;
  try {
    payload = typeof input === "string" ? JSON.parse(input) : input;
  } catch (error) {
    return invalidResponse(`response was not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  const response = asRecord(payload);
  if (!response) return invalidResponse("response must be an object");
  if (response.status === "unavailable") {
    return {
      status: "unavailable",
      error: parseTopLevelError(response.error, "Final Cut library Apple Events are unavailable"),
    };
  }
  if (response.status === "error") {
    return {
      status: "error",
      error: parseTopLevelError(response.error, "Final Cut library inspection failed"),
    };
  }
  if (!Array.isArray(response.libraries)) return invalidResponse("libraries must be an array");

  const issues: FinalCutLibraryInspectionIssue[] = [];
  const libraries = response.libraries.flatMap((value: unknown, index: number) => {
    const library = parseLibrary(value, `libraries[${index}]`, issues);
    return library ? [library] : [];
  });
  const catalog = { libraries };
  return issues.length > 0 ? { status: "partial", catalog, issues } : { status: "available", catalog };
}

/** Flatten safely discoverable project identities for the existing project.list contract. */
export function toFinalCutProjectCatalog(catalog: FinalCutLibraryInspectionCatalog): ProjectCatalog {
  const projects: ProjectDescriptor[] = [];
  for (const library of catalog.libraries) {
    for (const event of library.events) {
      for (const project of event.projects) {
        const sequences: ProjectSequence[] = project.sequences.map(({ id, name }) => ({ id, name }));
        projects.push({ id: project.id, name: project.name, sequences });
      }
    }
  }
  return { projects };
}

function parseLibrary(value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]): FinalCutLibraryInspectionLibrary | undefined {
  const record = asRecord(value);
  if (!record) {
    issues.push(requiredFieldIssue(path, "library"));
    return undefined;
  }
  const id = requiredText(record.id, `${path}.id`, "library id", issues);
  const name = requiredText(record.name, `${path}.name`, "library name", issues);
  const events = parseChildren(record.events, `${path}.events`, "event", parseEvent, issues);
  if (!id || !name) return undefined;
  const libraryPath = optionalText(record.path);
  return { id, name, ...(libraryPath ? { path: libraryPath } : {}), events };
}

function parseEvent(value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]): FinalCutLibraryInspectionEvent | undefined {
  const record = asRecord(value);
  if (!record) {
    issues.push(requiredFieldIssue(path, "event"));
    return undefined;
  }
  const id = requiredText(record.id, `${path}.id`, "event id", issues);
  const name = requiredText(record.name, `${path}.name`, "event name", issues);
  const projects = parseChildren(record.projects, `${path}.projects`, "project", parseProject, issues);
  if (!id || !name) return undefined;
  return { id, name, projects };
}

function parseProject(value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]): FinalCutLibraryInspectionProject | undefined {
  const record = asRecord(value);
  if (!record) {
    issues.push(requiredFieldIssue(path, "project"));
    return undefined;
  }
  const id = requiredText(record.id, `${path}.id`, "project id", issues);
  const name = requiredText(record.name, `${path}.name`, "project name", issues);
  const sequences = record.sequence === null || record.sequence === undefined
    ? (() => {
      issues.push(fieldUnavailableIssue(`${path}.sequence`, "project sequence is unavailable"));
      return [];
    })()
    : [parseSequence(record.sequence, `${path}.sequence`, issues)].filter((sequence): sequence is FinalCutLibraryInspectionSequence => Boolean(sequence));
  if (!id || !name) return undefined;
  return { id, name, sequences };
}

function parseSequence(value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]): FinalCutLibraryInspectionSequence | undefined {
  const record = asRecord(value);
  if (!record) {
    issues.push(requiredFieldIssue(path, "sequence"));
    return undefined;
  }
  const id = requiredText(record.id, `${path}.id`, "sequence id", issues);
  const name = requiredText(record.name, `${path}.name`, "sequence name", issues);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    startTime: parseTimeField(record.startTime, `${path}.startTime`, issues),
    duration: parseTimeField(record.duration, `${path}.duration`, issues),
    frameDuration: parseTimeField(record.frameDuration, `${path}.frameDuration`, issues),
  };
}

function parseChildren<T>(
  value: unknown,
  path: string,
  label: string,
  parse: (value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]) => T | undefined,
  issues: FinalCutLibraryInspectionIssue[],
): T[] {
  if (value === undefined || value === null) {
    issues.push(fieldUnavailableIssue(path, `${label} collection is unavailable`));
    return [];
  }
  if (!Array.isArray(value)) {
    issues.push({
      code: "FINAL_CUT_LIBRARY_RESPONSE_INVALID",
      message: `${label} collection must be an array`,
      path,
      retryable: false,
    });
    return [];
  }
  return value.flatMap((child, index) => {
    const parsed = parse(child, `${path}[${index}]`, issues);
    return parsed ? [parsed] : [];
  });
}

function parseTimeField(value: unknown, path: string, issues: FinalCutLibraryInspectionIssue[]): FinalCutLibraryInspectionField<RationalTime> {
  if (value === undefined || value === null) {
    const issue = fieldUnavailableIssue(path, "media-time field is unavailable");
    issues.push(issue);
    return { status: "unavailable", issue };
  }
  const record = asRecord(value);
  const normalizedValue = normalizeInteger(record?.value);
  const normalizedTimescale = normalizeInteger(record?.timescale);
  if (normalizedValue === undefined || normalizedTimescale === undefined || BigInt(normalizedTimescale) <= 0n) {
    const issue: FinalCutLibraryInspectionIssue = {
      code: "FINAL_CUT_LIBRARY_TIME_INVALID",
      message: "media-time field must contain an integer value and positive timescale",
      path,
      retryable: false,
    };
    issues.push(issue);
    return { status: "unavailable", issue };
  }
  return {
    status: "available",
    value: { value: normalizedValue, timescale: normalizedTimescale },
  };
}

function requiredText(
  value: unknown,
  path: string,
  label: string,
  issues: FinalCutLibraryInspectionIssue[],
): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  issues.push(fieldUnavailableIssue(path, `${label} is unavailable`));
  return undefined;
}

function normalizeInteger(value: unknown): string | undefined {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeLibraryPath(path: string): string {
  try {
    const resolved = resolve(path.startsWith("file:") ? fileURLToPath(path) : path);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  } catch {
    return resolve(path);
  }
}

function parseTopLevelError(value: unknown, fallback: string): FinalCutLibraryInspectionError {
  const record = asRecord(value);
  const message = typeof record?.message === "string" && record.message.trim() ? record.message : fallback;
  const code = record?.code === "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE"
    ? record.code
    : "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE";
  return { code, message, retryable: record?.retryable === true };
}

function invalidResponse(message: string): FinalCutLibraryInspectionResult {
  return {
    status: "error",
    error: {
      code: "FINAL_CUT_LIBRARY_RESPONSE_INVALID",
      message: `Final Cut library response is invalid: ${message}`,
      retryable: false,
    },
  };
}

function fieldUnavailableIssue(path: string, message: string): FinalCutLibraryInspectionIssue {
  return {
    code: "FINAL_CUT_LIBRARY_FIELD_UNAVAILABLE",
    message,
    path,
    retryable: false,
  };
}

function requiredFieldIssue(path: string, label: string): FinalCutLibraryInspectionIssue {
  return fieldUnavailableIssue(path, `${label} is unavailable`);
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

export async function inspectFinalCutConsole(): Promise<{
  state: "locked" | "unlocked" | "unknown"; source: string; retryable: boolean;
}> {
  let probe;
  try {
    probe = (await promisify(execFileCallback)("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { timeout: 3000 })).stdout;
  } catch {
    return { state: "unknown", source: "probe", retryable: true };
  }
  const current = readLockSignal(probe, "IOConsoleLocked");
  const legacy = readLockSignal(probe, "CGSSessionScreenIsLocked");
  if (current && legacy && current !== legacy) return { state: "unknown", source: "conflict", retryable: true };
  const value = current ?? legacy;
  if (!value) return { state: "unknown", source: "none", retryable: true };
  return {
    state: value === "No" ? "unlocked" : value === "Yes" ? "locked" : "unknown",
    source: current ? "IOConsoleLocked" : "CGSSessionScreenIsLocked",
    retryable: value !== "No" && value !== "Yes",
  };
}

function readLockSignal(probe: string, key: string) {
  return probe.match(new RegExp(`"${key}"\\s*=\\s*([^,}\\s]+)`))?.[1];
}
