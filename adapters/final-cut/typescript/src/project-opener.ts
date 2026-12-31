import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FinalCutLibraryInspectionProvider } from "./library-inspection.js";
import type { ImportedProjectOpener } from "./publisher.js";

const execute = promisify(execFile);

async function run(args: string[]): Promise<string> {
  try {
    const { stdout } = await execute("/usr/bin/xcrun", ["swift", "-e", projectOpeningScript], {
      timeout: 30_000,
      env: { ...process.env, FRAMEKIT_OPEN_ARGUMENTS: JSON.stringify(args) },
    });
    return stdout.trim();
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim();
    throw new Error(detail?.startsWith("FINAL_CUT_PUBLISH_OPEN_BLOCKED:") ? detail
      : "FINAL_CUT_PUBLISH_OPEN_BLOCKED: check Swift toolchain and Accessibility permissions");
  }
}

/** Catalog identity is authoritative. AX only selects the corresponding visible item. */
export function createImportedProjectOpener(
  catalog: Pick<FinalCutLibraryInspectionProvider, "resolveOpeningNames" | "inspect">,
  perform: (args: string[]) => Promise<void | string> = run,
  assertEligible?: () => Promise<void>,
): ImportedProjectOpener {
  return {
    async preflight() {
      await assertEligible?.();
      const result = await catalog.inspect();
      if (result.status === "error" || result.status === "unavailable") {
        throw new Error(result.error.code + ": check Final Cut Automation permission. " + result.error.message);
      }
      await perform(["preflight"]);
    },
    async activate() {
      await assertEligible?.();
      await perform(["activate"]);
    },
    async assertForeground() {
      await assertEligible?.();
      await perform(["foreground"]);
    },
    async completeImport(artifactPath, destination, observeOnly) {
      await assertEligible?.();
      const result = await perform([observeOnly ? "observe" : "import", artifactPath, destination]);
      if (!observeOnly && result === "awaiting-user") return result;
      if (result !== "saved" && result !== "idle") throw new Error("FINAL_CUT_IMPORT_BLOCKED: missing dialog result");
      return result === "saved";
    },
    async open(target, checkOwnership) {
      await assertEligible?.();
      const { library, event, project } = await catalog.resolveOpeningNames(target);
      await assertEligible?.();
      await checkOwnership?.();
      await perform(["open", library, event, project]);
    },
  };
}

// Compiled against both real AX controls and scripted dialog trees.
export const dialogPolicy = String.raw`
func unique(_ e: Element, _ role: String, _ names: [String]) -> Element {
    let found = controls(e,role,names)
    guard found.count == 1 else { stop("missing or ambiguous " + names[0]) }
    return found[0]
}
guard let chooser = prompt() else { print("idle"); exit(0) }
let filename = (artifact as NSString).lastPathComponent
let supported = [artifact, filename, "Which library do you want to import " + filename + " into?",
                 "Which library do you want to import “" + filename + "” into?",
                 "Which library do you want to import \"" + filename + "\" into?"]
func reviewedNewButton(_ panel: Element) -> Element {
    let identities = Set(texts(panel).filter { $0.lowercased().contains(".fcpxml") })
    guard !observeOnly, title(panel) == "Open Library", identities.count == 1,
          let identity = identities.first, supported.contains(identity)
    else { stop("unexpected dialog or XML identity mismatch") }
    return unique(panel,"AXButton",["New","New…","New..."])
}
let create = reviewedNewButton(chooser)
fresh()
guard prompt() == chooser, reviewedNewButton(chooser) == create else { stop("Open Library selection changed") }
press(create)
var panel: Element?
for _ in 0..<40 {
    pauseUI()
    guard let current = prompt(), current != chooser else { continue }
    guard ["Save","New Library","Save Library"].contains(title(current)) else { stop("unexpected new-library sheet") }
    panel = current
    break
}
guard let save = panel else { stop("library creation cancelled or Save panel unavailable") }
let parent = (destination as NSString).deletingLastPathComponent
let name = ((destination as NSString).lastPathComponent as NSString).deletingPathExtension
guard !name.isEmpty else { stop("empty library name") }
_ = unique(save,"AXTextField",["saveAsNameTextField","Save As:","Save As"])
_ = unique(save,"AXButton",["Save"])
if folder(save) != parent {
    navigate(save,parent)
    for _ in 0..<30 {
        pauseUI()
        if prompt() != save { stop("Save panel changed or cancelled") }
        if folder(save) == parent { break }
    }
}
guard prompt() == save, folder(save) == parent else { stop("cannot verify save folder") }
let field = unique(save,"AXTextField",["saveAsNameTextField","Save As:","Save As"])
fill(field,name)
pauseUI()
let submit = unique(save,"AXButton",["Save"])
guard prompt() == save, folder(save) == parent, fieldValue(field) == name,
      unique(save,"AXTextField",["saveAsNameTextField","Save As:","Save As"]) == field
else { stop("Save folder or filename changed") }
fresh()
guard enabled(submit), let actions = saveActions(submit) else { stop("cannot verify Save actions") }
// AX action discovery can yield while the user changes the Save sheet.
guard prompt() == save, unique(save,"AXButton",["Save"]) == submit, enabled(submit),
      unique(save,"AXTextField",["saveAsNameTextField","Save As:","Save As"]) == field,
      folder(save) == parent, fieldValue(field) == name else { stop("Save selection changed") }
fresh()
if !actions.contains("AXPress") {
    print("awaiting-user")
    exit(0)
}
press(submit)
for _ in 0..<40 {
    pauseUI()
    guard let current = prompt() else { print("saved"); exit(0) }
    if current != save { stop("unexpected confirmation after Save") }
}
stop("Save panel did not close")
`;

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
if mode == "foreground" {
    guard app.isActive, !app.isHidden, let focused = value(root,"AXFocusedWindow"),
          CFGetTypeID(focused) == AXUIElementGetTypeID(),
          value(focused as! AXUIElement,"AXMinimized") as? Bool == false else { stop("missing visible foreground window") }
    _ = checkWindows()
    exit(0)
}
if mode == "preflight" { _ = checkWindows(); exit(0) }
if mode == "import" || mode == "observe" {
    guard arguments.count == 3 else { stop("missing import target") }
    let artifact = arguments[1], destination = arguments[2], observeOnly = mode == "observe"
    if !app.isActive && !observeOnly { _ = app.activate(options: [.activateAllWindows]) }
    func pauseUI() { Thread.sleep(forTimeInterval: 0.1) }
    for _ in 0..<30 { if app.isActive { break }; pauseUI() }
    typealias Element = AXUIElement
    func fresh() {
        var info = stat()
        guard lstat(destination,&info) == -1, errno == ENOENT else { stop("library path occupied or inaccessible") }
        let parent = (destination as NSString).deletingLastPathComponent
        guard (parent as NSString).resolvingSymlinksInPath == parent, access(parent,W_OK) == 0 else { stop("save folder changed or unwritable") }
    }
    func prompt() -> Element? {
        guard app.isActive, let windows = value(root,"AXWindows") as? [Element], !windows.isEmpty else { stop("lost Final Cut focus or window access") }
        var candidates: [Element] = []
        for w in windows {
            let sheets = children(w).filter { role($0) == "AXSheet" }
            if !sheets.isEmpty { candidates += sheets }
            else if value(w,"AXModal") as? Bool == true || ["AXDialog","AXSystemDialog"].contains(value(w,"AXSubrole") as? String ?? "") {
                candidates.append(w)
            }
        }
        guard candidates.count <= 1 else { stop("multiple dialogs") }
        if let panel = candidates.first, children(panel).contains(where: { role($0) == "AXSheet" }) { stop("unexpected nested sheet") }
        return candidates.first
    }
    func title(_ e: Element) -> String { value(e,"AXTitle") as? String ?? "" }
    func nodes(_ e: Element, _ depth: Int = 12) -> [Element] {
        if depth == 0 || ["AXTable","AXOutline","AXBrowser","AXScrollArea"].contains(role(e)) { return [] }
        return [e] + children(e).flatMap { nodes($0,depth-1) }
    }
    func fieldValue(_ e: Element) -> String { value(e,"AXValue") as? String ?? "" }
    func texts(_ e: Element) -> [String] {
        nodes(e).filter { role($0) == "AXStaticText" }.flatMap { [title($0),fieldValue($0)] }
    }
    func controls(_ e: Element, _ kind: String, _ names: [String]) -> [Element] {
        nodes(e).filter { item in
            role(item) == kind && ["AXTitle","AXIdentifier","AXDescription"].contains {
                names.contains(value(item,$0) as? String ?? "")
            }
        }
    }
    func enabled(_ button: Element) -> Bool { value(button,"AXEnabled") as? Bool == true }
    func saveActions(_ button: Element) -> [String]? {
        var actions: CFArray?
        guard AXUIElementCopyActionNames(button,&actions) == .success,
              let names = actions as? [String] else { return nil }
        return names
    }
    func press(_ e: Element) {
        guard let current = prompt(), nodes(current).contains(e), value(e,"AXEnabled") as? Bool == true,
              AXUIElementPerformAction(e,"AXPress" as CFString) == .success else { stop("button unavailable or disabled") }
    }
    func fill(_ e: Element, _ text: String) {
        guard app.isActive, AXUIElementSetAttributeValue(e,"AXValue" as CFString,text as CFString) == .success,
              fieldValue(e) == text else { stop("cannot set or verify text field") }
    }
    func folder(_ e: Element) -> String? {
        let locations = [e] + controls(e,"AXPopUpButton",["wherePopUpButton","Where:","Where"])
        let paths = locations.flatMap { item in ["AXDocument","AXURL"].compactMap { key -> String? in
            let raw = value(item,key)
            let url = (raw as? URL) ?? (raw as? String).flatMap { URL(string:$0) }
            guard let url = url, url.isFileURL else { return nil }
            return url.resolvingSymlinksInPath().path
        }}
        return Set(paths).count == 1 ? paths.first : nil
    }
    func navigate(_ save: Element, _ path: String) {
        guard prompt() == save, value(save,"AXFocused") as? Bool == true || role(save) == "AXSheet"
        else { stop("Save panel is not focused") }
        for down in [true,false] {
            guard app.isActive, let key = CGEvent(keyboardEventSource:nil,virtualKey:5,keyDown:down) else { stop("cannot request Go to Folder") }
            key.flags = [.maskCommand,.maskShift]
            key.postToPid(app.processIdentifier)
        }
        for _ in 0..<30 {
            pauseUI()
            let sheets = children(save).filter { role($0) == "AXSheet" }
            if sheets.isEmpty { continue }
            guard sheets.count == 1, let sheet = sheets.first, app.isActive,
                  texts(sheet).contains(where: { ["Go to the folder:","Go to Folder"].contains($0) }) else { stop("unexpected folder prompt") }
            let fields = nodes(sheet).filter { ["AXTextField","AXComboBox"].contains(role($0)) }
            let go = controls(sheet,"AXButton",["Go"])
            guard fields.count == 1, go.count == 1 else { stop("ambiguous folder controls") }
            fill(fields[0],path)
            guard app.isActive, children(save).contains(sheet), fieldValue(fields[0]) == path,
                  AXUIElementPerformAction(go[0],"AXPress" as CFString) == .success else { stop("cannot choose approved folder") }
            for _ in 0..<30 { pauseUI(); if !children(save).contains(sheet) { return } }
            stop("folder prompt did not close")
        }
        stop("Go to Folder unavailable")
    }
    ${dialogPolicy}
}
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
