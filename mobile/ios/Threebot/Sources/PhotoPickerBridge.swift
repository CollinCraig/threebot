import PhotosUI
import UIKit
import UniformTypeIdentifiers
import WebKit

/// Opens Apple's native pickers directly when the trusted gateway main frame asks for attachments,
/// skipping WebKit's extra Photo Library / Camera / Files action sheet:
/// - `photos`: `PHPickerViewController` (Photos + Videos, capped multi-select)
/// - `files`: `UIDocumentPickerViewController` (iOS Files app, capped multi-select)
/// - `camera`: `UIImagePickerController` (iOS Camera with Photo + Video modes)
@MainActor
final class PhotoPickerBridge: NSObject,
                               PHPickerViewControllerDelegate,
                               UIDocumentPickerDelegate,
                               UIImagePickerControllerDelegate,
                               UINavigationControllerDelegate,
                               UIAdaptivePresentationControllerDelegate {
    static let photoHandlerName = "threebotPhotoPicker"
    static let attachmentHandlerName = "threebotAttachmentPicker"

    /// Per-file and aggregate raw-byte ceilings so base64 IPC stays within iPhone memory budgets.
    private nonisolated static let maxFileBytes = 25 * 1024 * 1024
    private nonisolated static let maxTotalBytes = 48 * 1024 * 1024
    private nonisolated static let maxSelectionCount = 10
    private nonisolated static let maxCameraVideoSeconds: TimeInterval = 60

    private struct EncodedAttachment: Sendable {
        let name: String
        let type: String
        let data: String
        let rawBytes: Int

        var dictionary: [String: String] {
            ["name": name, "type": type, "data": data]
        }
    }

    private enum SkipReason: String, Sendable {
        case tooLarge = "too_large"
        case budget = "budget"
        case loadFailed = "load_failed"
    }

    private struct LoadBatchResult: Sendable {
        let files: [EncodedAttachment]
        let skippedByReason: [SkipReason: Int]

        init(files: [EncodedAttachment], skippedByReason: [SkipReason: Int] = [:]) {
            self.files = files
            self.skippedByReason = skippedByReason.filter { $0.value > 0 }
        }

        init(files: [EncodedAttachment], skipped: Int, reason: SkipReason?) {
            self.files = files
            if skipped > 0, let reason {
                self.skippedByReason = [reason: skipped]
            } else {
                self.skippedByReason = [:]
            }
        }

        var skipped: Int {
            skippedByReason.values.reduce(0, +)
        }

        var singleReason: SkipReason? {
            skippedByReason.count == 1 ? skippedByReason.keys.first : nil
        }

        func payload(structured: Bool) -> Any {
            let dicts = files.map(\.dictionary)
            guard structured else { return dicts }
            let totalSkipped = skipped
            var out: [String: Any] = ["files": dicts, "skipped": totalSkipped]
            if totalSkipped > 0 {
                if let reason = singleReason {
                    out["reason"] = reason.rawValue
                }
                var counts: [String: Int] = [:]
                for (reason, count) in skippedByReason where count > 0 {
                    counts[reason.rawValue] = count
                }
                out["skippedByReason"] = counts
            }
            return out
        }
    }

    private enum EncodeAttempt: Sendable {
        case ok(EncodedAttachment)
        case tooLarge
        case failed
    }

    /// Thread-safe one-shot reply guard so a JS promise can never resolve twice or hang on teardown.
    private final class OnceReply {
        private let lock = NSLock()
        private var handler: ((Any?, String?) -> Void)?
        let structured: Bool

        init(structured: Bool, handler: @escaping (Any?, String?) -> Void) {
            self.structured = structured
            self.handler = handler
        }

        func resolve(payload: Any?, error: String?) {
            lock.lock()
            let current = handler
            handler = nil
            lock.unlock()
            current?(payload, error)
        }

        func resolve(_ batch: LoadBatchResult) {
            resolve(payload: batch.payload(structured: structured), error: nil)
        }

        deinit {
            resolve(payload: structured ? ["files": [], "skipped": 0] : [], error: nil)
        }
    }

    private final class ActiveRequest {
        let id = UUID()
        let pickerId: ObjectIdentifier
        weak var picker: UIViewController?
        let reply: OnceReply
        var finishing = false

        init(pickerId: ObjectIdentifier, picker: UIViewController, reply: OnceReply) {
            self.pickerId = pickerId
            self.picker = picker
            self.reply = reply
        }
    }

    private weak var controller: WebController?
    private var activeRequest: ActiveRequest?

    init(controller: WebController) {
        self.controller = controller
    }

    func handle(message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let structured = message.name == Self.attachmentHandlerName
        guard let controller,
              controller.allowsNativePhotoPicker(for: message.frameInfo, in: message.webView),
              let presenter = controller.topPresenter else {
            replyHandler(nil, "picker_unavailable")
            return
        }

        // Reject overlapping requests while a picker is presented, dismissing, or encoding
        // results so a second request cannot bypass busy state or reply out of order.
        if let existing = activeRequest,
           existing.finishing
            || existing.picker?.presentingViewController != nil
            || existing.picker?.isBeingDismissed == true {
            replyHandler(nil, "picker_busy")
            return
        }
        // Resolve any stale request whose picker was torn down unexpectedly without a callback.
        if let stale = activeRequest {
            activeRequest = nil
            stale.reply.resolve(LoadBatchResult(files: []))
        }

        let body = message.body as? [String: Any]
        let kind = (body?["kind"] as? String)?.lowercased() ?? "photos"
        let allowMultiple = (body?["multiple"] as? Bool) ?? true

        let picker: UIViewController
        switch kind {
        case "files":
            let docPicker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
            docPicker.allowsMultipleSelection = allowMultiple
            docPicker.delegate = self
            docPicker.modalPresentationStyle = .automatic
            docPicker.presentationController?.delegate = self
            picker = docPicker

        case "camera":
            guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                replyHandler(nil, "camera_unavailable")
                return
            }
            let camPicker = UIImagePickerController()
            camPicker.sourceType = .camera
            let available = Set(UIImagePickerController.availableMediaTypes(for: .camera) ?? [])
            let wanted = [UTType.image.identifier, UTType.movie.identifier].filter { available.contains($0) }
            camPicker.mediaTypes = wanted.isEmpty ? [UTType.image.identifier] : wanted
            camPicker.videoQuality = .typeMedium
            camPicker.videoMaximumDuration = Self.maxCameraVideoSeconds
            camPicker.delegate = self
            camPicker.modalPresentationStyle = .fullScreen
            camPicker.presentationController?.delegate = self
            picker = camPicker

        default:
            var configuration = PHPickerConfiguration()
            configuration.filter = .any(of: [.images, .videos])
            configuration.selectionLimit = allowMultiple ? Self.maxSelectionCount : 1
            configuration.preferredAssetRepresentationMode = .compatible
            let photoPicker = PHPickerViewController(configuration: configuration)
            photoPicker.delegate = self
            photoPicker.modalPresentationStyle = .automatic
            photoPicker.presentationController?.delegate = self
            picker = photoPicker
        }

        let request = ActiveRequest(
            pickerId: ObjectIdentifier(picker),
            picker: picker,
            reply: OnceReply(structured: structured, handler: replyHandler)
        )
        activeRequest = request

        presenter.present(picker, animated: true) { [weak self, weak picker] in
            guard let self, let picker else { return }
            if picker.presentingViewController == nil {
                if let failed = self.beginFinishing(for: picker) {
                    self.finish(failed, payload: nil, error: "picker_present_failed")
                }
            }
        }
    }

    // MARK: Swipe-down dismissal

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let request = beginFinishing(for: presentationController.presentedViewController) else { return }
        finish(request, batch: LoadBatchResult(files: []))
    }

    // MARK: PHPickerViewControllerDelegate

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            return
        }
        let providers = results.map(\.itemProvider)
        dismiss(picker) { [weak self] in
            guard let self else { return }
            guard !providers.isEmpty else {
                self.finish(request, batch: LoadBatchResult(files: []))
                return
            }
            Task { @MainActor in
                let batch = await Self.loadProvidersSequentially(providers: providers)
                self.finish(request, batch: batch)
            }
        }
    }

    // MARK: UIDocumentPickerDelegate

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let request = beginFinishing(for: controller) else {
            Self.cleanupURLs(urls)
            return
        }
        guard !urls.isEmpty else {
            finish(request, batch: LoadBatchResult(files: []))
            return
        }

        Task { @MainActor in
            let batch = await Self.loadCopiedFilesSequentially(urls: urls)
            self.finish(request, batch: batch)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let request = beginFinishing(for: controller) else { return }
        finish(request, batch: LoadBatchResult(files: []))
    }

    // MARK: UIImagePickerControllerDelegate

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            if let mediaURL = info[.mediaURL] as? URL {
                try? FileManager.default.removeItem(at: mediaURL)
            }
            return
        }
        let mediaURL = info[.mediaURL] as? URL
        let image = info[.originalImage] as? UIImage

        dismiss(picker) { [weak self] in
            guard let self else {
                if let mediaURL { try? FileManager.default.removeItem(at: mediaURL) }
                return
            }
            if let mediaURL {
                Task { @MainActor in
                    let batch = await Self.loadCameraMovie(at: mediaURL)
                    self.finish(request, batch: batch)
                }
                return
            }
            if let image {
                Task { @MainActor in
                    let batch = await Self.encodeCapturedPhoto(image)
                    self.finish(request, batch: batch)
                }
                return
            }
            self.finish(request, batch: LoadBatchResult(files: [], skipped: 1, reason: .loadFailed))
        }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            return
        }
        dismiss(picker) { [weak self] in
            self?.finish(request, batch: LoadBatchResult(files: []))
        }
    }

    // MARK: Picker-bound reply helper

    private func beginFinishing(for picker: UIViewController) -> ActiveRequest? {
        guard let current = activeRequest,
              current.pickerId == ObjectIdentifier(picker),
              !current.finishing else {
            return nil
        }
        current.finishing = true
        return current
    }

    private func dismiss(_ picker: UIViewController, completion: @escaping @MainActor () -> Void) {
        if picker.presentingViewController != nil {
            picker.dismiss(animated: true) {
                Task { @MainActor in completion() }
            }
        } else {
            completion()
        }
    }

    private func finish(_ request: ActiveRequest, batch: LoadBatchResult) {
        if activeRequest?.id == request.id {
            activeRequest = nil
        }
        request.reply.resolve(batch)
    }

    private func finish(_ request: ActiveRequest, payload: Any?, error: String?) {
        if activeRequest?.id == request.id {
            activeRequest = nil
        }
        request.reply.resolve(payload: payload, error: error)
    }

    // MARK: Bounded sequential loading

    private nonisolated static func cleanupURLs(_ urls: [URL]) {
        for url in urls {
            try? FileManager.default.removeItem(at: url)
        }
    }

    private nonisolated static func loadCameraMovie(at mediaURL: URL) async -> LoadBatchResult {
        await Task.detached(priority: .userInitiated) {
            defer { try? FileManager.default.removeItem(at: mediaURL) }
            switch encodeFile(at: mediaURL, fallbackBase: "video", fallbackType: .quickTimeMovie, remainingBudget: maxTotalBytes) {
            case .ok(let item):
                return LoadBatchResult(files: [item], skipped: 0, reason: nil)
            case .tooLarge:
                return LoadBatchResult(files: [], skipped: 1, reason: .tooLarge)
            case .failed:
                return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
            }
        }.value
    }

    private nonisolated static func encodeCapturedPhoto(_ image: UIImage) async -> LoadBatchResult {
        await Task.detached(priority: .userInitiated) {
            guard let jpeg = image.jpegData(compressionQuality: 0.88), !jpeg.isEmpty else {
                return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
            }
            guard jpeg.count <= maxFileBytes else {
                return LoadBatchResult(files: [], skipped: 1, reason: .tooLarge)
            }
            let stamp = Int(Date().timeIntervalSince1970)
            let item = EncodedAttachment(
                name: "photo-\(stamp).jpg",
                type: "image/jpeg",
                data: jpeg.base64EncodedString(),
                rawBytes: jpeg.count
            )
            return LoadBatchResult(files: [item], skipped: 0, reason: nil)
        }.value
    }

    private nonisolated static func loadCopiedFilesSequentially(urls: [URL]) async -> LoadBatchResult {
        await Task.detached(priority: .userInitiated) {
            var loaded: [EncodedAttachment] = []
            var usedBytes = 0
            var skippedByReason: [SkipReason: Int] = [:]

            for (index, url) in urls.enumerated() {
                defer { try? FileManager.default.removeItem(at: url) }
                if loaded.count >= maxSelectionCount || usedBytes >= maxTotalBytes {
                    skippedByReason[.budget, default: 0] += 1
                    continue
                }
                let remaining = maxTotalBytes - usedBytes
                switch encodeFile(at: url, fallbackBase: "file-\(index + 1)", fallbackType: .data, remainingBudget: remaining) {
                case .ok(let item):
                    loaded.append(item)
                    usedBytes += item.rawBytes
                case .tooLarge:
                    let reason: SkipReason = remaining < maxFileBytes ? .budget : .tooLarge
                    skippedByReason[reason, default: 0] += 1
                case .failed:
                    skippedByReason[.loadFailed, default: 0] += 1
                }
            }
            return LoadBatchResult(files: loaded, skippedByReason: skippedByReason)
        }.value
    }

    private nonisolated static func encodeFile(at url: URL, fallbackBase: String, fallbackType: UTType, remainingBudget: Int) -> EncodeAttempt {
        let ceiling = min(maxFileBytes, remainingBudget)
        guard ceiling > 0 else { return .tooLarge }
        do {
            let values = try url.resourceValues(forKeys: [.fileSizeKey])
            if let size = values.fileSize, size > ceiling { return .tooLarge }
            let data = try Data(contentsOf: url, options: .mappedIfSafe)
            guard !data.isEmpty else { return .failed }
            guard data.count <= ceiling else { return .tooLarge }
            let resolvedType = UTType(filenameExtension: url.pathExtension) ?? fallbackType
            let mime = resolvedType.preferredMIMEType ?? "application/octet-stream"
            let rawName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
            let name: String
            if !rawName.isEmpty {
                name = rawName
            } else if let ext = resolvedType.preferredFilenameExtension {
                name = "\(fallbackBase).\(ext)"
            } else {
                name = fallbackBase
            }
            return .ok(EncodedAttachment(
                name: name,
                type: mime,
                data: data.base64EncodedString(),
                rawBytes: data.count
            ))
        } catch {
            return .failed
        }
    }

    private nonisolated static func loadProvidersSequentially(providers: [NSItemProvider]) async -> LoadBatchResult {
        var loaded: [EncodedAttachment] = []
        var usedBytes = 0
        var skippedByReason: [SkipReason: Int] = [:]

        for (index, provider) in providers.enumerated() {
            if loaded.count >= maxSelectionCount || usedBytes >= maxTotalBytes {
                skippedByReason[.budget, default: 0] += 1
                continue
            }
            let remaining = maxTotalBytes - usedBytes
            switch await loadOneProvider(provider: provider, index: index, remainingBudget: remaining) {
            case .ok(let item):
                loaded.append(item)
                usedBytes += item.rawBytes
            case .tooLarge:
                let reason: SkipReason = remaining < maxFileBytes ? .budget : .tooLarge
                skippedByReason[reason, default: 0] += 1
            case .failed:
                skippedByReason[.loadFailed, default: 0] += 1
            }
        }
        return LoadBatchResult(files: loaded, skippedByReason: skippedByReason)
    }

    private nonisolated static func loadOneProvider(provider: NSItemProvider, index: Int, remainingBudget: Int) async -> EncodeAttempt {
        let ceiling = min(maxFileBytes, remainingBudget)
        guard ceiling > 0 else { return .tooLarge }
        guard let type = preferredUTType(for: provider) else { return .failed }
        let suggestedName = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else {
                    continuation.resume(returning: .failed)
                    return
                }
                do {
                    let values = try url.resourceValues(forKeys: [.fileSizeKey])
                    if let size = values.fileSize, size > ceiling {
                        continuation.resume(returning: .tooLarge)
                        return
                    }
                    let data = try Data(contentsOf: url, options: .mappedIfSafe)
                    guard !data.isEmpty else {
                        continuation.resume(returning: .failed)
                        return
                    }
                    guard data.count <= ceiling else {
                        continuation.resume(returning: .tooLarge)
                        return
                    }
                    let resolvedType = UTType(filenameExtension: url.pathExtension) ?? type
                    let mime = resolvedType.preferredMIMEType ?? (resolvedType.conforms(to: .movie) ? "video/mp4" : "image/jpeg")
                    let ext = resolvedType.preferredFilenameExtension ?? (resolvedType.conforms(to: .movie) ? "mp4" : "jpg")
                    let baseName = suggestedName.flatMap { $0.isEmpty ? nil : $0 }
                        ?? (resolvedType.conforms(to: .movie) ? "video-\(index + 1)" : "photo-\(index + 1)")
                    let stem = (baseName as NSString).deletingPathExtension
                    let rawExt = (baseName as NSString).pathExtension.lowercased()
                    let filename: String
                    if rawExt.isEmpty || (rawExt != ext.lowercased() && (rawExt == "heic" || rawExt == "heif")) {
                        filename = "\(stem.isEmpty ? baseName : stem).\(ext)"
                    } else {
                        filename = baseName
                    }
                    continuation.resume(returning: .ok(EncodedAttachment(
                        name: filename,
                        type: mime,
                        data: data.base64EncodedString(),
                        rawBytes: data.count
                    )))
                } catch {
                    continuation.resume(returning: .failed)
                }
            }
        }
    }

    private nonisolated static func preferredUTType(for provider: NSItemProvider) -> UTType? {
        if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
            if provider.hasItemConformingToTypeIdentifier(UTType.mpeg4Movie.identifier) { return .mpeg4Movie }
            if provider.hasItemConformingToTypeIdentifier(UTType.quickTimeMovie.identifier) { return .quickTimeMovie }
            return .movie
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.png.identifier) { return .png }
        if provider.hasItemConformingToTypeIdentifier(UTType.jpeg.identifier) { return .jpeg }
        if provider.hasItemConformingToTypeIdentifier(UTType.gif.identifier) { return .gif }
        if provider.hasItemConformingToTypeIdentifier(UTType.webP.identifier) { return .webP }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) { return .image }
        return nil
    }
}

/// Weak proxy so `WKUserContentController` does not create a retain cycle with `WebController`.
final class WeakScriptMessageReplyProxy: NSObject, WKScriptMessageHandlerWithReply {
    private weak var bridge: PhotoPickerBridge?

    init(bridge: PhotoPickerBridge) {
        self.bridge = bridge
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        Task { @MainActor [weak self] in
            guard let bridge = self?.bridge else {
                replyHandler(nil, "picker_unavailable")
                return
            }
            bridge.handle(message: message, replyHandler: replyHandler)
        }
    }
}
