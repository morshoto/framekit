import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  buildFinalCutLibraryInspectionScript,
  FinalCutLibraryInspectionProvider,
  FinalCutSessionAdapter,
  parseFinalCutLibraryInspectionResponse,
} from "@framekit/final-cut";
import { AgentVideoRuntime } from "@framekit/runtime";
import type { ContextRevision, EditorChange, EditorIdentity, EditorLiveState, RuntimeCapabilities } from "@framekit/runtime";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const execFile = promisify(execFileCallback);

const validResponse = JSON.stringify({
  version: 1,
  libraries: [{
    id: "library-1",
    name: "Library",
    path: "/tmp/Library.fcpbundle",
    events: [{
      id: "event-1",
      name: "Event",
      projects: [{
        id: "project-1",
        name: "Project",
        sequence: {
          id: "sequence-1",
          name: "Main",
          startTime: { value: "0", timescale: "24" },
          duration: { value: "240", timescale: "24" },
          frameDuration: { value: "1", timescale: "24" },
        },
      }],
    }],
  }],
});

test("parses library, event, project, and sequence metadata", () => {
  const result = parseFinalCutLibraryInspectionResponse(validResponse);

  assert.equal(result.status, "available");
  if (result.status !== "available") return;
  const sequence = result.catalog.libraries[0]!.events[0]!.projects[0]!.sequences[0]!;
  assert.deepEqual(result.catalog.libraries[0], {
    id: "library-1",
    name: "Library",
    path: "/tmp/Library.fcpbundle",
    events: [{
      id: "event-1",
      name: "Event",
      projects: [{
        id: "project-1",
        name: "Project",
        sequences: [{
          id: "sequence-1",
          name: "Main",
          startTime: { status: "available", value: { value: "0", timescale: "24" } },
          duration: { status: "available", value: { value: "240", timescale: "24" } },
          frameDuration: { status: "available", value: { value: "1", timescale: "24" } },
        }],
      }],
    }],
  });
  assert.deepEqual(sequence.duration, {
    status: "available",
    value: { value: "240", timescale: "24" },
  });
});

test("preserves partial sequence timing as structured unavailable fields", () => {
  const partial = JSON.stringify({
    version: 1,
    libraries: [{
      id: "library-1",
      name: "Library",
      events: [{
        id: "event-1",
        name: "Event",
        projects: [{
          id: "project-1",
          name: "Project",
          sequence: {
            id: "sequence-1",
            name: "Main",
            startTime: { value: 0, timescale: 24 },
            duration: null,
            frameDuration: { value: "1", timescale: "24" },
          },
        }],
      }],
    }],
  });

  const result = parseFinalCutLibraryInspectionResponse(partial);

  assert.equal(result.status, "partial");
  if (result.status !== "partial") return;
  const sequence = result.catalog.libraries[0]!.events[0]!.projects[0]!.sequences[0]!;
  assert.deepEqual(sequence.startTime, {
    status: "available",
    value: { value: "0", timescale: "24" },
  });
  assert.equal(sequence.duration.status, "unavailable");
  assert.equal(sequence.duration.issue.code, "FINAL_CUT_LIBRARY_FIELD_UNAVAILABLE");
  assert.equal(sequence.duration.issue.path, "libraries[0].events[0].projects[0].sequence.duration");
});

test("returns a structured error for malformed inspection responses", () => {
  const result = parseFinalCutLibraryInspectionResponse("not-json");

  assert.equal(result.status, "error");
  if (result.status !== "error") return;
  assert.equal(result.error.code, "FINAL_CUT_LIBRARY_RESPONSE_INVALID");
  assert.match(result.error.message, /response was not valid JSON/);
  assert.equal(result.error.retryable, false);
});

test("returns an actionable unavailable result when Apple Events fail", async () => {
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async () => {
      throw new Error("osascript: Not authorized to send Apple events (-1743)");
    },
  });

  const result = await provider.inspect();

  assert.equal(result.status, "unavailable");
  if (result.status !== "unavailable") return;
  assert.equal(result.error.code, "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE");
  assert.equal(result.error.retryable, false);
  assert.match(result.error.message, /Automation permission/);
});

test("bounds hanging Apple Events and preserves retryable timeout failures", async () => {
  let observedTimeout: number | undefined;
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async (_script, timeoutMs) => {
      observedTimeout = timeoutMs;
      const error = new Error("command timed out") as Error & { code?: string };
      error.code = "ETIMEDOUT";
      throw error;
    },
  });

  const result = await provider.inspect();

  assert.ok(observedTimeout !== undefined);
  assert.ok(observedTimeout > 0);
  assert.equal(result.status, "unavailable");
  if (result.status !== "unavailable") return;
  assert.equal(result.error.code, "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE");
  assert.equal(result.error.retryable, true);
  assert.match(result.error.message, /timed out/);
});

test("classifies execFile SIGTERM as a retryable timeout", async () => {
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async () => {
      const error = new Error("Command failed: osascript") as Error & { killed?: boolean; signal?: string };
      error.killed = true;
      error.signal = "SIGTERM";
      throw error;
    },
  });

  const result = await provider.inspect();

  assert.equal(result.status, "unavailable");
  if (result.status !== "unavailable") return;
  assert.equal(result.error.retryable, true);
  assert.match(result.error.message, /timed out/);
});

test("builds a direct read-only Final Cut Apple Event script", () => {
  const script = buildFinalCutLibraryInspectionScript();

  assert.match(script, /Application\("com\.apple\.FinalCut"\)/);
  assert.match(script, /function safeCall\(target, property\) \{\s*try \{\s*var value = target\[property\]\(\);/);
  assert.match(script, /function collectionCall\(target, property\)/);
  assert.match(script, /var value = target\[property\]\(\)/);
  assert.match(script, /collectionCall\(finalCut, "libraries"\)/);
  assert.match(script, /collectionCall\(library, "events"\)/);
  assert.match(script, /textValue\(library, "file"\)/);
  assert.match(script, /collectionCall\(event, "projects"\)/);
  assert.match(script, /sequence/);
  assert.doesNotMatch(script, /System Events/);
  assert.doesNotMatch(script, /frontmost|activate|keystroke|click|AXPress/);
});

test("binds an imported project to the exact Final Cut library path", async () => {
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => validResponse });

  const binding = await provider.resolveProjectBinding("/tmp/Library.fcpbundle", {
    projectName: "Project",
    sequenceName: "Main",
  });

  assert.deepEqual(binding, {
    projectId: "project-1",
    sequenceId: "sequence-1",
    libraryId: "library-1",
    eventId: "event-1",
    libraryPath: "/tmp/Library.fcpbundle",
  });
});

test("rejects same-name native projects with distinct project and sequence IDs", async () => {
  const response = JSON.parse(validResponse);
  const projects = response.libraries[0].events[0].projects;
  const first = projects[0];
  projects.push({ ...first, id: "project-2", sequence: { ...first.sequence, id: "sequence-2" } });
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => JSON.stringify(response) });

  await assert.rejects(
    provider.resolveProjectBinding("/tmp/Library.fcpbundle", { projectName: "Project", sequenceName: "Main" }),
    /FINAL_CUT_PUBLISH_TARGET_MISMATCH: .*found 2/,
  );
});

test("does not bind a project when the native library path is unavailable", async () => {
  const response = JSON.parse(validResponse) as { libraries: Array<Record<string, unknown>> };
  delete response.libraries[0]!.path;
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => JSON.stringify(response) });

  await assert.rejects(
    provider.resolveProjectBinding("/tmp/Library.fcpbundle", { projectName: "Project", sequenceName: "Main" }),
    /FINAL_CUT_PUBLISH_TARGET_PENDING/,
  );
});

test("maps the rich inspection result to a project catalog", async () => {
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => validResponse });

  const catalog = await provider.listProjects();

  assert.deepEqual(catalog, {
    projects: [{
      id: "project-1",
      name: "Project",
      sequences: [{ id: "sequence-1", name: "Main" }],
    }],
  });
});

test("rejects duplicate stable project identities", async () => {
  const duplicate = JSON.parse(validResponse) as {
    libraries: Array<{ events: Array<{ projects: unknown[] }> }>;
  };
  duplicate.libraries[0]!.events[0]!.projects.push(
    duplicate.libraries[0]!.events[0]!.projects[0],
  );
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async () => JSON.stringify(duplicate),
  });

  await assert.rejects(
    provider.listProjects(),
    (error: unknown) => error instanceof Error
      && "code" in error
      && error.code === "FINAL_CUT_LIBRARY_RESPONSE_INVALID",
  );
});

test("marks a missing project sequence as partial", () => {
  const response = JSON.parse(validResponse) as {
    libraries: Array<{ events: Array<{ projects: Array<Record<string, unknown>> }> }>;
  };
  delete response.libraries[0]!.events[0]!.projects[0]!.sequence;

  const result = parseFinalCutLibraryInspectionResponse(JSON.stringify(response));

  assert.equal(result.status, "partial");
  if (result.status !== "partial") return;
  assert.equal(result.catalog.libraries[0]!.events[0]!.projects[0]!.sequences.length, 0);
  assert.equal(result.issues[0]?.path, "libraries[0].events[0].projects[0].sequence");
});

test("routes live project listing through background inspection", async () => {
  const identity: EditorIdentity = {
    name: "Final Cut Pro",
    version: "10.7.1",
    backend: "workflow-extension-ipc",
  };
  const capabilities: RuntimeCapabilities = {
    editor: {
      projectRead: false,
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
      projectCatalogRead: false,
      projectSelection: false,
    },
    analyzers: {
      speechTranscribe: false,
      speechVad: false,
      audioLoudness: false,
      visualTrack: false,
    },
  };
  const live = {
    getIdentity: async () => identity,
    getCapabilities: async () => capabilities,
    readLiveState: async (): Promise<EditorLiveState> => ({
      project: { id: "project-1", name: "Project" },
      sequence: {
        id: "sequence-1",
        name: "Main",
        startTime: { value: "0", timescale: "24" },
        duration: { value: "240", timescale: "24" },
        frameDuration: { value: "1", timescale: "24" },
      },
      revision: { id: "live-1", sequence: 1, timestamp: new Date(1).toISOString() },
    }),
    liveChangesSince: async (_revision: ContextRevision, _waitMs?: number): Promise<EditorChange[]> => [],
  };
  const session = new FinalCutSessionAdapter({
    live,
    backgroundCatalog: new FinalCutLibraryInspectionProvider({ executor: async () => validResponse }),
  });

  const catalog = await session.listProjects();
  const sessionCapabilities = await session.getCapabilities();

  assert.equal(catalog.projects[0]?.id, "project-1");
  assert.equal(catalog.activeProjectId, "project-1");
  assert.equal(catalog.activeSequenceId, "sequence-1");
  assert.equal(catalog.provenance?.catalog.source, "background-library");
  assert.equal(sessionCapabilities.editor.projectCatalogRead, true);
  assert.equal(sessionCapabilities.editor.projectSelection, false);
});

test("MCP project.list returns structured background inspection failures", async () => {
  const session = new FinalCutSessionAdapter({
    backgroundCatalog: new FinalCutLibraryInspectionProvider({
      executor: async () => {
        throw new Error("Final Cut library Apple Events are unavailable: app is not running");
      },
    }),
  });
  const server = createMcpServer(new AgentVideoRuntime(session));
  const client = new Client({ name: "library-inspection-mcp-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: "project.list", arguments: {} });
    assert.equal(result.isError, true);
    const content = (result.content as Array<{ type: string; text?: string }>)[0];
    if (!content || content.type !== "text" || typeof content.text !== "string") return;
    const payload = JSON.parse(content.text) as { code?: string; message?: string; retryable?: boolean };
    assert.equal(payload.code, "FINAL_CUT_LIBRARY_INSPECTION_UNAVAILABLE");
    assert.match(payload.message ?? "", /Apple Events are unavailable/);
    assert.equal(payload.retryable, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("read-only library inspection preserves frontmost application", {
  skip: process.env.FRAMEKIT_FINAL_CUT_LIBRARY_HEADED !== "1" ? "requires separate opt-in on macOS with Final Cut Pro; deterministic runner disables headed library inspection" : false,
}, async () => {
  const before = await frontmostBundleIdentifier();
  const result = await new FinalCutLibraryInspectionProvider().inspect();
  const after = await frontmostBundleIdentifier();

  assert.notEqual(result.status, "unavailable");
  assert.notEqual(result.status, "error");
  assert.equal(after, before);
});

async function frontmostBundleIdentifier(): Promise<string> {
  const source = [
    "import AppKit",
    "print(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? \"\")",
  ].join(";");
  const result = await execFile("swift", ["-e", source], { maxBuffer: 10_000 });
  return result.stdout.trim();
}

test("fresh delivery checks permissions without prompting and queries only a running catalog", async () => {
  const scripts: string[] = [];
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async script => {
      scripts.push(script);
      return scripts.length === 1 ? '{"automation":false,"accessibility":true}' : validResponse;
    },
  });
  assert.deepEqual(await provider.inspectPermissions(), { automation: false, accessibility: true });
  assert.match(scripts[0]!, /AEDeterminePermissionToAutomateTarget\(.*false\)/);
  assert.match(scripts[0]!, /AXIsProcessTrusted\(\)/);
  assert.doesNotMatch(scripts[0]!, /Application\(|activate\(|launch\(/);
  assert.equal(await provider.inspectRunningCatalog(), true);
  assert.match(scripts[1]!, /runningApplicationsWithBundleIdentifier/);
  assert.match(scripts[1]!, /Application\(.*processIdentifier\)/);
  assert.doesNotMatch(scripts[1]!, /Application\("com.apple.FinalCut"\)/);
});

test("fresh delivery treats malformed permission evidence and partial catalogs as unknown", async () => {
  const provider = new FinalCutLibraryInspectionProvider({
    executor: async () => '{"automation":"yes","accessibility":1,"version":1,"libraries":null}',
  });
  assert.deepEqual(await provider.inspectPermissions(), {});
  assert.equal(await provider.inspectRunningCatalog(), undefined);
});

test("project opening requires a unique catalog name and exact event identity", async () => {
  const catalog = JSON.parse(validResponse);
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => JSON.stringify(catalog) });
  const target = { libraryPath: "/tmp/Library.fcpbundle", libraryId: "library-1", eventId: "event-1",
    projectName: "Project", projectId: "project-1", sequenceId: "sequence-1" };
  assert.deepEqual(await provider.resolveOpeningNames(target), { library: "Library", event: "Event", project: "Project" });
  await assert.rejects(provider.resolveOpeningNames({ ...target, eventId: "wrong" }), /TARGET_MISMATCH/);
  const projects = catalog.libraries[0].events[0].projects;
  projects.push({ ...projects[0], id: "duplicate", sequence: { ...projects[0].sequence, id: "duplicate-sequence" } });
  await assert.rejects(provider.resolveOpeningNames(target), /TARGET_MISMATCH/);
});

test("opening preflight propagates denied permissions and unexpected dialogs without selection", async () => {
  const { createImportedProjectOpener } = await import("@framekit/final-cut");
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => validResponse });
  const calls: string[][] = [];
  const opener = createImportedProjectOpener(provider, async args => {
    calls.push(args);
    if (args[0] === "preflight") throw new Error("Accessibility denied");
    if (args[0] === "activate") throw new Error("unexpected dialog");
  });
  await assert.rejects(opener.preflight(), /Accessibility denied/);
  await assert.rejects(opener.activate(), /unexpected dialog/);
  await assert.rejects(opener.open({ libraryPath: "/tmp/Library.fcpbundle", libraryId: "library-1", eventId: "wrong",
    projectName: "Project", projectId: "project-1", sequenceId: "sequence-1" }), /TARGET_MISMATCH/);
  assert.deepEqual(calls, [["preflight"], ["activate"]]);
  await opener.open({ libraryPath: "/tmp/Library.fcpbundle", libraryId: "library-1", eventId: "event-1",
    projectName: "Project", projectId: "project-1", sequenceId: "sequence-1" });
  assert.deepEqual(calls.at(-1), ["open", "Library", "Event", "Project"]);
  await opener.assertForeground!();
  assert.deepEqual(calls.at(-1), ["foreground"]);
  const denied = createImportedProjectOpener(provider, async () => assert.fail("unexpected AX operation"),
    async () => { throw new Error("host no longer eligible"); });
  await assert.rejects(denied.completeImport!("/tmp/token.fcpxml", "/tmp/Fresh.fcpbundle", false), /no longer eligible/);
  await assert.rejects(denied.open({ libraryPath: "/tmp/Library.fcpbundle", libraryId: "library-1", eventId: "event-1",
    projectName: "Project", projectId: "project-1", sequenceId: "sequence-1" }), /no longer eligible/);
  const before = calls.length;
  let owned = true;
  const resolve = provider.resolveOpeningNames.bind(provider);
  provider.resolveOpeningNames = async target => {
    const names = await resolve(target);
    owned = false;
    return names;
  };
  await assert.rejects(opener.open({ libraryPath: "/tmp/Library.fcpbundle", libraryId: "library-1", eventId: "event-1",
    projectName: "Project", projectId: "project-1", sequenceId: "sequence-1" },
    async () => { if (!owned) throw new Error("ownership lost during name resolution"); }), /ownership lost/);
  assert.equal(calls.length, before);
});

test("a matching project in the wrong event cannot satisfy the approved import", async () => {
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => validResponse });
  await assert.rejects(provider.resolveProjectBinding("/tmp/Library.fcpbundle", {
    projectName: "Project", sequenceName: "Main", eventName: "Wrong",
  }), /TARGET_MISMATCH/);
});

test("the production opener binds dialog operations to the staged XML and reviewed path", async () => {
  const { createImportedProjectOpener } = await import("@framekit/final-cut");
  const calls: string[][] = [];
  const provider = new FinalCutLibraryInspectionProvider({ executor: async () => validResponse });
  const opener = createImportedProjectOpener(provider, async args => { calls.push(args); return "saved"; });
  assert.equal(await opener.completeImport!("/tmp/token.fcpxml", "/tmp/Fresh.fcpbundle", false), true);
  await opener.completeImport!("/tmp/token.fcpxml", "/tmp/Fresh.fcpbundle", true);
  assert.deepEqual(calls, [
    ["import", "/tmp/token.fcpxml", "/tmp/Fresh.fcpbundle"],
    ["observe", "/tmp/token.fcpxml", "/tmp/Fresh.fcpbundle"],
  ]);
});

test("scripted import dialogs fail closed before unsafe actions", { skip: process.platform !== "darwin" }, async () => {
  const { dialogPolicy, projectOpeningScript } = await import("../../../adapters/final-cut/typescript/src/project-opener.js");
  // Type-check the real AX bindings without connecting to Final Cut.
  // Folder URL extraction and Go to Folder use real AX controls only in native QA.
  // Here we exercise the policy on their observed outputs, including a failed navigation.
  const fixture = String.raw`
import Foundation
typealias Element = String
let scenario = CommandLine.arguments[1]
let artifact = "/tmp/token.fcpxml", destination = "/tmp/Fresh.fcpbundle"
let observeOnly = scenario == "repeat"
var step = 0
var queried = false
var checkedDestination = false
func stop(_ reason: String) -> Never { print("blocked",reason); exit(0) }
func fresh() {
    checkedDestination = true
    if (scenario == "collision" && step == 2) || (queried && scenario == "late-collision") { stop("collision") }
}
func prompt() -> Element? {
    if scenario == "silent" || (scenario == "cancel" && step > 0) || step == 3 { return nil }
    return step == 0 ? "open" : "save"
}
func title(_ e: Element) -> String {
    if e == "open" { return scenario == "locale" ? "ライブラリを開く" : "Open Library" }
    return scenario == "replace" ? "Replace?" : "Save"
}
func texts(_ e: Element) -> [String] {
    if checkedDestination && scenario == "changed-xml" { return ["other.fcpxml"] }
    let name = scenario == "other" ? "other.fcpxml" : scenario == "partial" ? "prefix-token.fcpxml" : "token.fcpxml"
    if scenario == "conflict" { return [name, "other.fcpxml"] }
    if scenario == "quoted" { return ["Not importing “" + name + "”"] }
    return ["Which library do you want to import " + name + " into?"]
}
func controls(_ e: Element, _ role: String, _ names: [String]) -> [Element] {
    if checkedDestination && scenario == "changed-new" { return ["replacement"] }
    if queried && ((scenario == "late-button" && role == "AXButton") ||
                   (scenario == "late-field" && role == "AXTextField")) { return ["replacement"] }
    if scenario == "unrelated" && e == "save" { return [] }
    if scenario == "duplicate" { return ["New","New"] }
    return [names[0]]
}
func enabled(_ e: Element) -> Bool { scenario != "disabled" }
func saveActions(_ e: Element) -> [String]? {
    queried = true
    if scenario == "unknown-actions" { return nil }
    return ["assisted","disabled","late-assisted"].contains(scenario) ? ["AXShowMenu"] : ["AXShowMenu", "AXPress"]
}
func press(_ e: Element) { print(e); step += 1 }
func folder(_ e: Element) -> String? { ["folder","unrelated"].contains(scenario) || (queried && ["late-folder","late-assisted"].contains(scenario)) ? "/wrong" : "/tmp" }
func navigate(_ e: Element, _ path: String) { print("navigate") }
func fill(_ e: Element, _ name: String) { print(name); step += 1 }
func fieldValue(_ e: Element) -> String { scenario == "rename" || (queried && scenario == "late-name") ? "Other" : "Fresh" }
func pauseUI() {}
`;
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const directory = await mkdtemp(join(tmpdir(), "framekit-dialogs-"));
  try {
    const source = join(directory, "main.swift");
    const binary = join(directory, "dialogs");
    await writeFile(source, projectOpeningScript);
    await execFile("/usr/bin/xcrun", ["swiftc", "-typecheck", source]);
    await writeFile(source, fixture + dialogPolicy);
    await execFile("/usr/bin/xcrun", ["swiftc", source, "-o", binary]);
    for (const [scenario, actions] of Object.entries({
      assisted: ["New", "Fresh", "awaiting-user"], success: ["New", "Fresh", "Save", "saved"], silent: ["idle"],
      "changed-xml": [], "changed-new": [],
      conflict: [], quoted: [], other: [], partial: [], locale: [], repeat: [], duplicate: [], cancel: ["New"], replace: ["New"], unrelated: ["New"],
      "late-folder": ["New", "Fresh"], "late-assisted": ["New", "Fresh"], "late-name": ["New", "Fresh"],
      "late-field": ["New", "Fresh"], "late-button": ["New", "Fresh"], "late-collision": ["New", "Fresh"],
      disabled: ["New", "Fresh"], "unknown-actions": ["New", "Fresh"], collision: ["New", "Fresh"], rename: ["New", "Fresh"], folder: ["New", "navigate"],
    })) {
      const lines = (await execFile(binary, [scenario])).stdout.trim().split("\n");
      if (!["success", "silent", "assisted"].includes(scenario)) assert.match(lines.pop()!, /^blocked /, scenario);
      assert.deepEqual(lines, actions, scenario);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("only the selected event Browser can supply a project while the Timeline Index matches", {
  skip: process.platform !== "darwin",
}, async () => {
  const { browserPolicy, projectOpeningScript } = await import("../../../adapters/final-cut/typescript/src/project-opener.js");
  const runSwift = promisify(execFileCallback);
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const directory = await mkdtemp(join(tmpdir(), "framekit-browser-"));
  try {
    const source = join(directory, "main.swift");
    await writeFile(source, projectOpeningScript);
    await runSwift("/usr/bin/xcrun", ["swiftc", "-typecheck", source]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const fixture = `
typealias AXUIElement = String
var linked = ["index", "browser"]
var loaded = false
func value(_ e: String, _ key: String) -> Any? {
    if key == "AXSelected" { return true }
    if key == "AXLinkedUIElements" { return linked }
    return e == "index" ? "Timeline Index" : "Browser"
}
func role(_ e: String) -> String { "AXTable" }
func find(_ e: String, roles: Set<String>) -> [String] { roles.contains(role(e)) ? [e] : [] }
func rows(_ e: String) -> [String] { e == "index" || loaded ? [e + "-row"] : [] }
func matches(_ e: String, _ name: String) -> Bool { name == "First Light" }
${browserPolicy}
func candidates() -> [String] { projectCandidates("event","First Light") }
precondition(candidates().isEmpty)
loaded = true
precondition(candidates() == ["browser-row"])
linked.append("second-browser")
precondition(candidates().isEmpty)
linked = ["index"]
precondition(candidates().isEmpty)
`;
  await runSwift("/usr/bin/xcrun", ["swift", "-e", fixture]);
});
