import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FinalCutLibraryInspectionProvider } from "./library-inspection.js";
import type { ImportedProjectOpener } from "./publisher.js";

const execute = promisify(execFile);

async function run(args: string[]): Promise<void> {
  try {
    await execute("/usr/bin/xcrun", ["swift", "-e", projectOpeningScript], {
      timeout: 30_000,
      env: { ...process.env, FRAMEKIT_OPEN_ARGUMENTS: JSON.stringify(args) },
    });
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim();
    throw new Error(detail?.startsWith("FINAL_CUT_PUBLISH_OPEN_BLOCKED:") ? detail
      : "FINAL_CUT_PUBLISH_OPEN_BLOCKED: check Swift toolchain and Accessibility permissions");
  }
}

/** Catalog identity is authoritative. AX only selects the corresponding visible item. */
export function createImportedProjectOpener(
  catalog: Pick<FinalCutLibraryInspectionProvider, "resolveOpeningNames" | "inspect">,
  perform: (args: string[]) => Promise<void> = run,
): ImportedProjectOpener {
  return {
    async preflight() {
      const result = await catalog.inspect();
      if (result.status === "error" || result.status === "unavailable") {
        throw new Error(result.error.code + ": check Final Cut Automation permission. " + result.error.message);
      }
      await perform(["preflight"]);
    },
    activate: () => perform(["activate"]),
    async open(target) {
      const { library, event, project } = await catalog.resolveOpeningNames(target);
      await perform(["open", library, event, project]);
    },
  };
}

// Run the same selection policy against AX elements and scripted trees.
export const browserPolicy = String.raw`
func projectCandidates(_ group: AXUIElement, _ project: String) -> [AXUIElement] {
    guard value(group,"AXSelected") as? Bool == true else { return [] }
    let linked = value(group,"AXLinkedUIElements") as? [AXUIElement] ?? []
    let browsers = linked.filter { item in
        ["AXGroup","AXScrollArea","AXSplitGroup","AXLayoutArea","AXTable","AXOutline","AXList","AXGrid"].contains(role(item))
            && ["AXTitle","AXDescription"].contains { ["Browser","Event Browser"].contains(value(item,$0) as? String ?? "") }
    }
    guard browsers.count == 1, let browser = browsers.first else { return [] }
    let containers = find(browser,roles: ["AXTable","AXOutline","AXList","AXGrid"])
    guard containers.count == 1, let container = containers.first else { return [] }
    let items = rows(container)
    return (items.isEmpty ? find(container,roles: ["AXCell","AXLayoutItem","AXListItem"]) : items).filter { matches($0,project) }
}
`;

// The target strings are passed as JSON, never interpolated into executable code.
export const projectOpeningScript = String.raw`
import Cocoa
import ApplicationServices

func stop(_ reason: String) -> Never {
    FileHandle.standardError.write(Data(("FINAL_CUT_PUBLISH_OPEN_BLOCKED: " + reason).utf8))
    exit(1)
}
guard let payload = ProcessInfo.processInfo.environment["FRAMEKIT_OPEN_ARGUMENTS"],
      let arguments = try? JSONDecoder().decode([String].self, from: Data(payload.utf8)),
      let mode = arguments.first else { stop("missing operation") }
guard AXIsProcessTrusted() else { stop("grant Accessibility to the MCP host in Privacy & Security") }
let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.FinalCut")
guard running.count == 1, let app = running.first else { stop("expected one running Final Cut Pro") }
let root = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetMessagingTimeout(root, 1)
func value(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
    return result
}
func children(_ e: AXUIElement) -> [AXUIElement] { value(e,"AXChildren") as? [AXUIElement] ?? [] }
func role(_ e: AXUIElement) -> String { value(e,"AXRole") as? String ?? "" }
func checkWindows() -> [AXUIElement] {
    guard let windows = value(root,"AXWindows") as? [AXUIElement], !windows.isEmpty else { stop("missing windows") }
    for w in windows {
        if value(w,"AXModal") as? Bool == true || ["AXDialog","AXSystemDialog"].contains(value(w,"AXSubrole") as? String ?? "")
            || children(w).contains(where: { role($0) == "AXSheet" }) {
            stop("unexpected dialog or sheet")
        }
    }
    return windows
}
if mode == "preflight" { _ = checkWindows(); exit(0) }
if mode == "activate" {
    if !app.isActive { _ = app.activate(options: [.activateAllWindows]) }
    for _ in 0..<30 {
        if app.isActive { _ = checkWindows(); exit(0) }
        Thread.sleep(forTimeInterval: 0.1)
    }
    stop("Final Cut did not become frontmost")
}
guard mode == "open", arguments.count == 4, app.isActive else { stop("missing foreground target") }
let library = arguments[1], event = arguments[2], project = arguments[3]
func matches(_ e: AXUIElement, _ name: String, _ depth: Int = 3) -> Bool {
    if ["AXTitle","AXValue","AXDescription"].contains(where: { (value(e,$0) as? String) == name }) { return true }
    return depth > 0 && children(e).contains { matches($0, name, depth - 1) }
}
func find(_ e: AXUIElement, roles: Set<String>, depth: Int = 22) -> [AXUIElement] {
    if depth < 0 { return [] }
    if roles.contains(role(e)) { return [e] }
    if ["AXRow","AXCell","AXButton","AXStaticText"].contains(role(e)) { return [] }
    return children(e).flatMap { find($0, roles: roles, depth: depth - 1) }
}
func setTrue(_ e: AXUIElement, _ key: String) {
    guard app.isActive, AXUIElementSetAttributeValue(e,key as CFString,kCFBooleanTrue) == .success else { stop("cannot select or disclose the approved row") }
}
let windows = checkWindows()
let outlines = windows.flatMap { find($0,roles: ["AXOutline"]) }
func rows(_ e: AXUIElement) -> [AXUIElement] { value(e,"AXRows") as? [AXUIElement] ?? children(e).filter { role($0) == "AXRow" } }
let libraries = outlines.flatMap { rows($0) }.filter { matches($0, library) && (value($0,"AXDisclosureLevel") as? Int) == 0 }
guard libraries.count == 1, let parent = libraries.first else { stop("ambiguous or missing library") }
if value(parent,"AXDisclosing") as? Bool == false { setTrue(parent,"AXDisclosing"); Thread.sleep(forTimeInterval: 0.25) }
let events = (value(parent,"AXDisclosedRows") as? [AXUIElement] ?? []).filter { matches($0,event) }
guard events.count == 1, let group = events.first else { stop("ambiguous or missing event") }
${browserPolicy}
func currentCandidates() -> [AXUIElement] {
    _ = checkWindows()
    return projectCandidates(group,project)
}
setTrue(group,"AXSelected")
for _ in 0..<30 {
    Thread.sleep(forTimeInterval: 0.15)
    guard app.isActive, value(group,"AXSelected") as? Bool == true else { stop("event selection changed") }
    let candidates = currentCandidates()
    if candidates.count > 1 { stop("ambiguous project") }
    guard let item = candidates.first else { continue }
    _ = AXUIElementPerformAction(item, "AXScrollToVisible" as CFString)
    var actions: CFArray?
    AXUIElementCopyActionNames(item,&actions)
    if (actions as? [String] ?? []).contains("AXOpen") {
        guard app.isActive, currentCandidates() == [item], AXUIElementPerformAction(item,"AXOpen" as CFString) == .success else { stop("project open failed") }
        exit(0)
    }
    guard let pos = value(item,"AXPosition"), let size = value(item,"AXSize"),
          CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { stop("no project frame") }
    var p = CGPoint.zero, s = CGSize.zero
    guard AXValueGetValue(pos as! AXValue,.cgPoint,&p), AXValueGetValue(size as! AXValue,.cgSize,&s), s.width > 0, s.height > 0 else { stop("invalid project frame") }
    p.x += s.width/2; p.y += s.height/2
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),Float(p.x),Float(p.y),&hit) == .success else { stop("cannot verify click target") }
    for _ in 0..<12 {
        guard let current = hit else { break }
        if CFEqual(current,item) {
            guard app.isActive, currentCandidates() == [item] else { stop("target changed") }
            for count in 1...2 {
                for type in [CGEventType.leftMouseDown, CGEventType.leftMouseUp] {
                    guard let click = CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:p,mouseButton:.left) else { stop("cannot create click") }
                    click.setIntegerValueField(.mouseEventClickState,value:Int64(count))
                    click.postToPid(app.processIdentifier)
                }
            }
            exit(0)
        }
        guard let next = value(current,"AXParent"), CFGetTypeID(next) == AXUIElementGetTypeID() else { break }
        hit = (next as! AXUIElement)
    }
    stop("another element covers the project")
}
stop("project unavailable in selected event")
`;
