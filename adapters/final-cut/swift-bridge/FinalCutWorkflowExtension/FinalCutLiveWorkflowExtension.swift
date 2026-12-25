import CoreMedia
import Foundation

#if !FRAMEKIT_CODEQL
import AppKit
#endif

#if os(macOS)
import Darwin
#endif

#if !FRAMEKIT_CODEQL
import ProExtensionHost
#endif

private let protocolVersion = 1

func unavailableLiveTimeFields(_ fields: [(String, CMTime)]) -> [String] {
    fields.compactMap { name, time in
        time.isValid && time.isNumeric && time.timescale > 0 ? nil : name
    }
}

func validatedLivePlayhead(_ time: CMTime) -> CMTime? {
    unavailableLiveTimeFields([("timeline.playheadTime", time)]).isEmpty ? time : nil
}

func deliveryErrorDescription(_ error: Error) -> String {
    let root = error as NSError
    var details = "\(root.domain):\(root.code)"
    if let underlying = root.userInfo[NSUnderlyingErrorKey] as? NSError {
        details += "; underlying \(underlying.domain):\(underlying.code)"
    }
    return "\(root.localizedDescription) [\(details)]"
}

private struct BuildFingerprint: Codable {
    let version: String
    let commit: String
}

private struct RationalTime: Codable {
    let value: String
    let timescale: String

    init(_ time: CMTime) {
        value = String(time.value)
        timescale = String(time.timescale)
    }
}

private struct RationalTimeRange: Codable {
    let start: RationalTime
    let duration: RationalTime
}

private struct LiveState: Codable {
    struct Project: Codable {
        let id: String
        let name: String
    }

    struct Sequence: Codable {
        let id: String
        let name: String
        let startTime: RationalTime
        let duration: RationalTime
        let frameDuration: RationalTime
    }

    let project: Project?
    let sequence: Sequence?
    let playheadTime: RationalTime?
    let sequenceTimeRange: RationalTimeRange?
    let revision: Revision
}

private struct Revision: Codable {
    let id: String
    let sequence: Int
    let timestamp: String
}

private struct LiveChange: Codable {
    let kind: String
    let revision: Revision
    let state: LiveState
}

private struct BridgeRequest: Codable {
    let version: Int
    let id: String
    let method: String
    let afterSequence: Int?
    let waitMs: Int?
    let artifactPath: String?
    let targetLibraryLocation: String?
    let activates: Bool?
}

private struct EditorCapabilities: Codable {
    let canonicalTimelineMode: String
    let projectRead: Bool
    let timelineSnapshotRead: Bool
    let timelineWrite: Bool
    let timelineArtifactWrite: Bool
    let readAfterWrite: Bool
    let incrementalChanges: Bool
    let rollback: Bool
    let assetDiscovery: Bool
    let liveStateRead: Bool
    let playheadWrite: Bool
    let frameCapture: Bool
    let playbackControl: Bool
    let projectCatalogRead: Bool
    let projectSelection: Bool
    let projectSelectionMode: String
    let backgroundLibraryInspection: Bool
}

private struct AnalyzerCapabilities: Codable {
    let speechTranscribe: Bool
    let speechVad: Bool
    let audioLoudness: Bool
    let visualTrack: Bool
}

private struct CapabilityDescriptor: Codable {
    let available: Bool
    let backend: String
    let guarantee: String
    let unavailableReason: String?
}

private struct ConnectionCapabilities: Codable {
    let status: CapabilityDescriptor
}

private struct ObservationCapabilities: Codable {
    let timeline: CapabilityDescriptor
    let media: CapabilityDescriptor
    let library: CapabilityDescriptor
}

private struct CanonicalDocumentCapabilities: Codable {
    let read: CapabilityDescriptor
    let write: CapabilityDescriptor
    let artifactWrite: CapabilityDescriptor
}

private struct NativeCapabilities: Codable {
    let selectionWrite: CapabilityDescriptor
    let undo: CapabilityDescriptor
    let mediaLibrarySearch: CapabilityDescriptor
    let mediaImport: CapabilityDescriptor
    let mediaSelection: CapabilityDescriptor
    let mediaAppendSelected: CapabilityDescriptor
    let timelineOccurrenceLocate: CapabilityDescriptor
    let bladeAtPlayhead: CapabilityDescriptor
    let deleteRange: CapabilityDescriptor
    let trimToDuration: CapabilityDescriptor
    let mediaAppend: CapabilityDescriptor
    let mediaInsert: CapabilityDescriptor
    let titlePlacement: CapabilityDescriptor
    let titleDiscovery: CapabilityDescriptor
    let pictureInPicture: CapabilityDescriptor
    let transitionDiscovery: CapabilityDescriptor
    let transitionPlacement: CapabilityDescriptor
    let timelineFocus: CapabilityDescriptor
    let projectCreation: CapabilityDescriptor
    let clipInsertion: CapabilityDescriptor
    let clipMovement: CapabilityDescriptor
}

private struct PublishingCapabilities: Codable {
    let projectCreation: CapabilityDescriptor
}

private struct ExportCapabilities: Codable {
    let timeline: CapabilityDescriptor
}

private struct AnalyzerFamilyCapabilities: Codable {
    let speechTranscribe: CapabilityDescriptor
    let speechVad: CapabilityDescriptor
    let audioLoudness: CapabilityDescriptor
    let visualTrack: CapabilityDescriptor
}

private struct EditingCapabilities: Codable {
    let compositeTransactions: CapabilityDescriptor
    let titlePlacement: CapabilityDescriptor
    let pictureInPicture: CapabilityDescriptor
    let masking: CapabilityDescriptor
}

private struct CapabilityFamilies: Codable {
    let connection: ConnectionCapabilities
    let observation: ObservationCapabilities
    let canonicalDocument: CanonicalDocumentCapabilities
    let editing: EditingCapabilities
    let native: NativeCapabilities
    let publishing: PublishingCapabilities
    let `export`: ExportCapabilities
    let analyzers: AnalyzerFamilyCapabilities
}

private struct RuntimeCapabilities: Codable {
    let editor: EditorCapabilities
    let analyzers: AnalyzerCapabilities
    let schemaVersion: Int
    let families: CapabilityFamilies
}

private struct Identity: Codable {
    let name: String
    let version: String
    let backend: String
    let buildFingerprint: BuildFingerprint
}

private struct BridgeResult: Codable {
    let identity: Identity
    let capabilities: RuntimeCapabilities
    let state: LiveState?
    let changes: [LiveChange]?
    let delivery: FCPXMLDelivery?
}

private struct FCPXMLDelivery: Codable {
    let status: String
    let route: String
    let attempted: Bool
    let imported: Bool
    let requestedActivates: Bool
    let activation: String
    let ui: String
    let target: FCPXMLDeliveryTarget
    let error: BridgeError?
}

private struct FCPXMLDeliveryTarget: Codable {
    let requestedLibraryLocation: String?
    let guarantee: String
}

private struct BridgeError: Codable {
    let code: String
    let message: String
}

private struct BridgeResponse: Codable {
    let version: Int
    let id: String
    let ok: Bool
    let result: BridgeResult?
    let error: BridgeError?
}

private func availableCapability(backend: String, guarantee: String) -> CapabilityDescriptor {
    CapabilityDescriptor(available: true, backend: backend, guarantee: guarantee, unavailableReason: nil)
}

private func unavailableCapability(backend: String, operation: String) -> CapabilityDescriptor {
    CapabilityDescriptor(
        available: false,
        backend: backend,
        guarantee: "none",
        unavailableReason: "\(operation) is unavailable"
    )
}

private func metadataOnlyCapabilityFamilies() -> CapabilityFamilies {
    let liveBackend = "workflow-extension-ipc"
    let nativeBackend = "final-cut-accessibility"
    return CapabilityFamilies(
        connection: ConnectionCapabilities(status: availableCapability(backend: liveBackend, guarantee: "observed")),
        observation: ObservationCapabilities(
            timeline: availableCapability(backend: liveBackend, guarantee: "observed"),
            media: unavailableCapability(backend: liveBackend, operation: "media observation"),
            library: unavailableCapability(backend: "final-cut-background-library", operation: "background library inspection")
        ),
        canonicalDocument: CanonicalDocumentCapabilities(
            read: unavailableCapability(backend: liveBackend, operation: "canonical timeline reads"),
            write: unavailableCapability(backend: liveBackend, operation: "canonical timeline writes"),
            artifactWrite: unavailableCapability(backend: liveBackend, operation: "canonical artifact writes")
        ),
        editing: EditingCapabilities(
            compositeTransactions: unavailableCapability(backend: liveBackend, operation: "composite editing transactions"),
            titlePlacement: unavailableCapability(backend: nativeBackend, operation: "title placement"),
            pictureInPicture: unavailableCapability(backend: nativeBackend, operation: "picture-in-picture placement"),
            masking: unavailableCapability(backend: nativeBackend, operation: "masking")
        ),
        native: NativeCapabilities(
            selectionWrite: unavailableCapability(backend: nativeBackend, operation: "native selection write"),
            undo: unavailableCapability(backend: nativeBackend, operation: "native undo"),
            mediaLibrarySearch: unavailableCapability(backend: nativeBackend, operation: "native media library search"),
            mediaImport: unavailableCapability(backend: nativeBackend, operation: "native media import"),
            mediaSelection: unavailableCapability(backend: nativeBackend, operation: "native media selection"),
            mediaAppendSelected: unavailableCapability(backend: nativeBackend, operation: "native selected media append"),
            timelineOccurrenceLocate: unavailableCapability(backend: nativeBackend, operation: "native timeline occurrence locate"),
            bladeAtPlayhead: unavailableCapability(backend: nativeBackend, operation: "native blade at playhead"),
            deleteRange: unavailableCapability(backend: nativeBackend, operation: "native range deletion"),
            trimToDuration: unavailableCapability(backend: nativeBackend, operation: "native duration trim"),
            mediaAppend: unavailableCapability(backend: nativeBackend, operation: "native media append"),
            mediaInsert: unavailableCapability(backend: nativeBackend, operation: "native media insert"),
            titlePlacement: unavailableCapability(backend: nativeBackend, operation: "native title placement"),
            titleDiscovery: unavailableCapability(backend: nativeBackend, operation: "native title discovery"),
            pictureInPicture: unavailableCapability(backend: nativeBackend, operation: "native picture-in-picture placement"),
            transitionDiscovery: unavailableCapability(backend: nativeBackend, operation: "native transition discovery"),
            transitionPlacement: unavailableCapability(backend: nativeBackend, operation: "native transition placement"),
            timelineFocus: unavailableCapability(backend: nativeBackend, operation: "native timeline focus"),
            projectCreation: unavailableCapability(backend: nativeBackend, operation: "native project creation"),
            clipInsertion: unavailableCapability(backend: nativeBackend, operation: "native clip insertion"),
            clipMovement: unavailableCapability(backend: nativeBackend, operation: "native clip movement")
        ),
        publishing: PublishingCapabilities(
            projectCreation: unavailableCapability(backend: "fcpxml-publisher", operation: "new project publishing")
        ),
        export: ExportCapabilities(
            timeline: unavailableCapability(backend: "final-cut-native-export", operation: "timeline export")
        ),
        analyzers: AnalyzerFamilyCapabilities(
            speechTranscribe: unavailableCapability(backend: liveBackend, operation: "speech transcription"),
            speechVad: unavailableCapability(backend: liveBackend, operation: "speech VAD"),
            audioLoudness: unavailableCapability(backend: liveBackend, operation: "audio loudness analysis"),
            visualTrack: unavailableCapability(backend: liveBackend, operation: "visual analysis")
        )
    )
}

private final class UnixJSONServer {
    private let path: String
    private let handler: (BridgeRequest) -> BridgeResponse
    private var serverFD: Int32 = -1

    init(path: String, handler: @escaping (BridgeRequest) -> BridgeResponse) throws {
        self.path = path
        self.handler = handler
        try start()
    }

    deinit {
        if serverFD >= 0 { close(serverFD) }
        unlink(path)
    }

    private func start() throws {
        #if os(macOS)
        serverFD = socket(AF_UNIX, SOCK_STREAM, 0)
        guard serverFD >= 0 else { throw POSIXError(.EIO) }
        unlink(path)

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(path.utf8) + [0]
        let maxPathBytes = MemoryLayout<sockaddr_un>.size - MemoryLayout<sa_family_t>.size
        guard pathBytes.count <= maxPathBytes else { throw POSIXError(.ENAMETOOLONG) }
        withUnsafeMutableBytes(of: &address.sun_path) { destination in
            destination.copyBytes(from: pathBytes)
        }
        let addressLength = socklen_t(MemoryLayout<sockaddr_un>.offset(of: \sockaddr_un.sun_path)! + pathBytes.count)
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(serverFD, $0, addressLength)
            }
        }
        guard bound == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        guard listen(serverFD, 8) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        _ = chmod(path, S_IRUSR | S_IWUSR)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.acceptLoop()
        }
        #else
        throw POSIXError(.ENOTSUP)
        #endif
    }

    private func acceptLoop() {
        while serverFD >= 0 {
            let client = accept(serverFD, nil, nil)
            guard client >= 0 else { continue }
            DispatchQueue.global(qos: .userInitiated).async { [handler] in
                Self.handle(client: client, handler: handler)
            }
        }
    }

    private static func handle(client: Int32, handler: (BridgeRequest) -> BridgeResponse) {
        defer { close(client) }
        var input = Data()
        var byte: UInt8 = 0
        while read(client, &byte, 1) == 1 {
            input.append(byte)
            if byte == 10 { break }
        }
        guard let request = try? JSONDecoder().decode(BridgeRequest.self, from: input) else { return }
        guard let output = try? JSONEncoder().encode(handler(request)) else { return }
        _ = output.withUnsafeBytes { bytes in
            write(client, bytes.baseAddress, output.count)
        }
        var newline: UInt8 = 10
        _ = withUnsafePointer(to: &newline) { write(client, $0, 1) }
    }
}

private final class TimelineObserver: NSObject, FCPXTimelineObserver {
    var onChange: (String) -> Void

    init(onChange: @escaping (String) -> Void) {
        self.onChange = onChange
    }

    func activeSequenceChanged() { onChange("active-sequence-changed") }
    func playheadTimeChanged() { onChange("playhead-changed") }
    func sequenceTimeRangeChanged() { onChange("sequence-time-range-changed") }
}

/// Workflow Extension host object. Final Cut creates the extension in-process;
/// Framekit connects to the local socket published by this object.
@objc(FinalCutLiveWorkflowExtension)
public final class FinalCutLiveWorkflowExtension: NSViewController {
    private var host: FCPXHost?
    private var observer: TimelineObserver?
    private var server: UnixJSONServer?
    private var startupRetryTimer: Timer?
    private weak var statusLabel: NSTextField?
    private let stateLock = NSLock()
    private var revision = 0
    private var changes: [LiveChange] = []

    public override func loadView() {
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: 120))
        let label = NSTextField(labelWithString: "Framekit live bridge")
        label.alignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        statusLabel = label
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        self.view = view
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        startBridgeIfPossible()
    }

    public override func viewDidAppear() {
        super.viewDidAppear()
        // Final Cut can finish wiring the host after viewDidLoad. Retry from
        // viewDidAppear so the bridge is started only once the extension is
        // actually hosted by Final Cut.
        startBridgeIfPossible()
    }

    private func startBridgeIfPossible() {
        guard server == nil else { return }
        guard let host = ProExtensionHostSingleton() as? FCPXHost else {
            statusLabel?.stringValue = "Waiting for Final Cut host"
            NSLog("Framekit Final Cut live bridge is waiting for the Workflow Extension host")
            scheduleBridgeRetry()
            return
        }
        startupRetryTimer?.invalidate()
        startupRetryTimer = nil
        self.host = host
        if observer == nil {
            let observer = TimelineObserver(onChange: { [weak self] kind in self?.record(kind: kind) })
            self.observer = observer
            host.timeline?.add(observer)
        }
        let socket = ProcessInfo.processInfo.environment["FRAMEKIT_FINAL_CUT_SOCKET"]
            ?? defaultSocketPath()
        do {
            server = try UnixJSONServer(path: socket) { [weak self] request in
                self?.handle(request) ?? BridgeResponse(version: protocolVersion, id: request.id, ok: false, result: nil, error: BridgeError(code: "FINAL_CUT_LIVE_UNAVAILABLE", message: "extension is shutting down"))
            }
            statusLabel?.stringValue = "Framekit live bridge ready"
            NSLog("Framekit Final Cut live bridge listening at %@", socket)
        } catch {
            statusLabel?.stringValue = "Bridge failed: \(error.localizedDescription)"
            NSLog("Framekit Final Cut live bridge failed to start at %@: %@", socket, String(describing: error))
        }
    }

    private func defaultSocketPath() -> String {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        return documents.deletingLastPathComponent().appendingPathComponent("framekit.sock").path
    }

    deinit {
        startupRetryTimer?.invalidate()
        if let host, let observer { host.timeline?.remove(observer) }
    }

    private func scheduleBridgeRetry() {
        guard startupRetryTimer == nil else { return }
        startupRetryTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] timer in
            guard let self else {
                timer.invalidate()
                return
            }
            guard self.server == nil else {
                timer.invalidate()
                self.startupRetryTimer = nil
                return
            }
            self.startBridgeIfPossible()
        }
    }

    private func handle(_ request: BridgeRequest) -> BridgeResponse {
        let identity = Identity(
            name: "Final Cut Pro",
            version: "Workflow Extension",
            backend: "workflow-extension-ipc",
            buildFingerprint: extensionBuildFingerprint()
        )
        let capabilities = RuntimeCapabilities(
                editor: EditorCapabilities(canonicalTimelineMode: "metadata-only", projectRead: false, timelineSnapshotRead: false, timelineWrite: false, timelineArtifactWrite: false, readAfterWrite: false, incrementalChanges: true, rollback: false, assetDiscovery: false, liveStateRead: true, playheadWrite: false, frameCapture: false, playbackControl: false, projectCatalogRead: false, projectSelection: false, projectSelectionMode: "unavailable", backgroundLibraryInspection: false),
            analyzers: AnalyzerCapabilities(speechTranscribe: false, speechVad: false, audioLoudness: false, visualTrack: false),
            schemaVersion: 1,
            families: metadataOnlyCapabilityFamilies()
        )
        switch request.method {
        case "capabilities":
            return BridgeResponse(version: protocolVersion, id: request.id, ok: true, result: BridgeResult(identity: identity, capabilities: capabilities, state: nil, changes: nil, delivery: nil), error: nil)
        case "state":
            do {
                return BridgeResponse(version: protocolVersion, id: request.id, ok: true, result: BridgeResult(identity: identity, capabilities: capabilities, state: try state(), changes: nil, delivery: nil), error: nil)
            } catch StateError.noActiveSequence {
                return failure(request, code: "NO_ACTIVE_SEQUENCE", message: "no active sequence")
            } catch {
                return failure(request, code: "ACTIVE_SEQUENCE_UNAVAILABLE", message: String(describing: error))
            }
        case "changes":
            let after = request.afterSequence ?? 0
            let currentChanges = stateLock.withLock { changes }
            if request.waitMs ?? 0 > 0 && currentChanges.allSatisfy({ $0.revision.sequence <= after }) {
                Thread.sleep(forTimeInterval: Double(min(request.waitMs ?? 0, 30_000)) / 1000.0)
            }
            let result = stateLock.withLock { changes.filter { $0.revision.sequence > after } }
            return BridgeResponse(version: protocolVersion, id: request.id, ok: true, result: BridgeResult(identity: identity, capabilities: capabilities, state: nil, changes: result, delivery: nil), error: nil)
        case "deliver-fcpxml":
            return deliverFCPXML(request, identity: identity, capabilities: capabilities)
        case "projects", "select-project":
            return failure(request, code: "CAPABILITY_UNAVAILABLE", message: "Final Cut Workflow Extension does not expose project catalog or selection")
        case "snapshot", "apply", "restore":
            return failure(request, code: "CAPABILITY_UNAVAILABLE", message: "Final Cut Workflow Extension is metadata-only and does not expose canonical timeline guarantees")
        default:
            return failure(request, code: "UNSUPPORTED_METHOD", message: request.method)
        }
    }

    private func extensionBuildFingerprint() -> BuildFingerprint {
        let info = Bundle(for: FinalCutLiveWorkflowExtension.self).infoDictionary ?? [:]
        return BuildFingerprint(
            version: info["FramekitBuildVersion"] as? String ?? "unknown",
            commit: info["FramekitBuildCommit"] as? String ?? "unknown"
        )
    }

    private func failure(_ request: BridgeRequest, code: String, message: String) -> BridgeResponse {
        BridgeResponse(version: protocolVersion, id: request.id, ok: false, result: nil, error: BridgeError(code: code, message: message))
    }

    private func deliverFCPXML(_ request: BridgeRequest, identity: Identity, capabilities: RuntimeCapabilities) -> BridgeResponse {
        let requestedActivates = request.activates ?? false
        let target = FCPXMLDeliveryTarget(
            requestedLibraryLocation: request.targetLibraryLocation,
            guarantee: request.targetLibraryLocation?.isEmpty == false ? "requested-unverified" : "unavailable"
        )
        guard let path = request.artifactPath, !path.isEmpty else {
            return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
                status: "failed", route: "background-document-open", attempted: false, imported: false,
                requestedActivates: requestedActivates, activation: "unknown", ui: "none", target: target,
                error: BridgeError(code: "FINAL_CUT_DELIVERY_ARTIFACT_INVALID", message: "FCPXML artifact path is required")
            ))
        }
        guard FileManager.default.fileExists(atPath: path) else {
            return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
                status: "failed", route: "background-document-open", attempted: false, imported: false,
                requestedActivates: requestedActivates, activation: "unknown", ui: "none", target: target,
                error: BridgeError(code: "FINAL_CUT_DELIVERY_ARTIFACT_UNAVAILABLE", message: "FCPXML artifact does not exist at the requested path")
            ))
        }
        guard request.targetLibraryLocation?.isEmpty == false else {
            return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
                status: "user-interaction-required", route: "background-document-open", attempted: false, imported: false,
                requestedActivates: requestedActivates, activation: "unknown", ui: "prompted", target: target,
                error: BridgeError(code: "FINAL_CUT_DELIVERY_TARGET_UNAVAILABLE", message: "The document-open path requires an explicit new library location embedded in the FCPXML import options")
            ))
        }

#if FRAMEKIT_CODEQL
        return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
            status: "failed", route: "background-document-open", attempted: false, imported: false,
            requestedActivates: requestedActivates, activation: "unknown", ui: "none", target: target,
            error: BridgeError(code: "FINAL_CUT_DELIVERY_UNAVAILABLE", message: "NSWorkspace document delivery is unavailable in the static-analysis build")
        ))
#else
        let beforeBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = requestedActivates
        configuration.promptsUserIfNeeded = false
        var openedApplication: NSRunningApplication?
        var openError: Error?
        let semaphore = DispatchSemaphore(value: 0)
        NSWorkspace.shared.open(URL(fileURLWithPath: path), configuration: configuration) { application, error in
            openedApplication = application
            openError = error
            semaphore.signal()
        }
        guard semaphore.wait(timeout: .now() + 5) == .success else {
            return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
                status: "failed", route: "background-document-open", attempted: true, imported: false,
                requestedActivates: requestedActivates, activation: "unknown", ui: "unknown", target: target,
                error: BridgeError(code: "FINAL_CUT_DELIVERY_TIMEOUT", message: "NSWorkspace did not report whether the FCPXML document-open request was accepted")
            ))
        }
        if let openError {
            return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
                status: "failed", route: "background-document-open", attempted: true, imported: false,
                requestedActivates: requestedActivates, activation: "unknown", ui: "unknown", target: target,
                error: BridgeError(code: "FINAL_CUT_DELIVERY_OPEN_FAILED", message: deliveryErrorDescription(openError))
            ))
        }
        let afterBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        let activation: String
        if requestedActivates {
            activation = "activated"
        } else if beforeBundle != nil && beforeBundle == afterBundle {
            activation = "preserved"
        } else if openedApplication?.isActive == true || afterBundle == "com.apple.FinalCut" {
            activation = "activated"
        } else {
            activation = "unknown"
        }
        return deliveryResponse(request, identity: identity, capabilities: capabilities, delivery: FCPXMLDelivery(
            status: "dispatched", route: "background-document-open", attempted: true, imported: false,
            requestedActivates: requestedActivates, activation: activation, ui: "unknown", target: target, error: nil
        ))
#endif
    }

    private func deliveryResponse(_ request: BridgeRequest, identity: Identity, capabilities: RuntimeCapabilities, delivery: FCPXMLDelivery) -> BridgeResponse {
        BridgeResponse(version: protocolVersion, id: request.id, ok: true, result: BridgeResult(identity: identity, capabilities: capabilities, state: nil, changes: nil, delivery: delivery), error: nil)
    }

    private func record(kind: String) {
        stateLock.lock()
        revision += 1
        stateLock.unlock()
        guard let current = try? state() else { return }
        stateLock.withLock {
            changes.append(LiveChange(kind: kind, revision: current.revision, state: current))
            if changes.count > 100 { changes.removeFirst(changes.count - 100) }
        }
    }

    private enum StateError: Error { case noActiveSequence }

    private func state() throws -> LiveState {
        guard let host, let timeline = host.timeline else {
            throw NSError(domain: "Framekit", code: 1, userInfo: [NSLocalizedDescriptionKey: "timeline unavailable"])
        }
        guard let sequence = timeline.activeSequence else { throw StateError.noActiveSequence }
        let playhead = timeline.playheadTime()
        let range = timeline.sequenceTimeRange
        let unavailable = unavailableLiveTimeFields([
            ("sequence.startTime", sequence.startTime), ("sequence.duration", sequence.duration),
            ("sequence.frameDuration", sequence.frameDuration),
            ("timeline.sequenceTimeRange.start", range.start), ("timeline.sequenceTimeRange.duration", range.duration),
        ])
        guard unavailable.isEmpty else {
            let message = "live timeline times are not available yet: \(unavailable.joined(separator: ", "))"
            NSLog("Framekit %@", message)
            throw NSError(domain: "Framekit", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
        }
        let project = (sequence.container as? FCPXProject).flatMap(stableProject)
        let projectID = project?.id ?? "final-cut:project:unavailable"
        let sequenceName = sequence.name ?? "active-sequence"
        let sequenceUID = stableUID(sequence)
        let sequenceID: String
        if let sequenceUID {
            sequenceID = sequenceUID
        } else {
            sequenceID = "final-cut:sequence:unavailable"
        }
        let liveSequence = LiveState.Sequence(id: sequenceID, name: sequenceName, startTime: RationalTime(sequence.startTime), duration: RationalTime(sequence.duration), frameDuration: RationalTime(sequence.frameDuration))
        let selectedRange = RationalTimeRange(start: RationalTime(range.start), duration: RationalTime(range.duration))
        let currentRevision = stateLock.withLock { revision }
        return LiveState(project: project, sequence: liveSequence, playheadTime: validatedLivePlayhead(playhead).map(RationalTime.init), sequenceTimeRange: selectedRange, revision: Revision(id: "rev-\(currentRevision)", sequence: currentRevision, timestamp: ISO8601DateFormatter().string(from: Date())))
    }

    private func stableProject(_ project: FCPXProject) -> LiveState.Project? {
        guard let uidValue = stableUID(project) else { return nil }
        return LiveState.Project(id: uidValue, name: project.name)
    }

    private func stableUID(_ object: NSObject) -> String? {
        let uidSelector = NSSelectorFromString("UID")
        guard object.responds(to: uidSelector),
              let uidValue = object.perform(uidSelector)?.takeUnretainedValue() as? String,
              !uidValue.isEmpty else {
            return nil
        }
        return uidValue
    }

}

private extension NSLock {
    func withLock<T>(_ body: () throws -> T) rethrows -> T {
        lock()
        defer { unlock() }
        return try body()
    }
}
