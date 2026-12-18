import SwiftUI
import ThreebotCore

@main
struct ThreebotApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onOpenURL { model.handle(appURL: $0) }
        }
    }
}

/// The gateway the app opens and the page showing it. One web view lives as long as its gateway
/// does, so changing server and cancelling returns to the page as it was.
@MainActor @Observable
final class AppModel {
    #if DEBUG
    /// Development builds may open the gateway over plain http on loopback (the Simulator shares the Mac's).
    static let allowInsecureLoopback = true
    #else
    static let allowInsecureLoopback = false
    #endif

    private let store = OriginStore(allowInsecureLoopback: AppModel.allowInsecureLoopback)
    private(set) var web: WebController?
    private(set) var saved: [GatewayOrigin] = []
    var isChangingServer = false

    init() {
        if let origin = store.load() {
            web = WebController(origin: origin)
            store.save(origin)
        }
        saved = store.saved
    }

    var origin: GatewayOrigin? { web?.origin }
    var lastEnteredAddress: String { origin?.displayName ?? store.lastEntered ?? "" }

    func connect(_ origin: GatewayOrigin) {
        store.save(origin)
        saved = store.saved
        if let web, web.origin == origin {
            web.retry()
        } else {
            web?.detach()
            web = WebController(origin: origin)
        }
        isChangingServer = false
    }

    func forget(_ item: GatewayOrigin) {
        store.forget(item)
        saved = store.saved
        if origin == item {
            web?.detach()
            web = nil
        }
    }

    func changeServer() { isChangingServer = true }
    func cancelChangingServer() { isChangingServer = false }

    /// `threebot://open?bot=<slug>`: opens that Bot on the gateway already set up, nothing else.
    func handle(appURL: URL) {
        guard let web, let target = BotLink.target(forAppURL: appURL, on: web.origin) else { return }
        isChangingServer = false
        web.load(target)
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let web = model.web, !model.isChangingServer {
            ShellView(web: web)
                // The status bar and the app's sheets follow the Threebot theme, not only the system's.
                .preferredColorScheme(web.pageIsDark.map { $0 ? ColorScheme.dark : ColorScheme.light })
        } else {
            SetupView(initialAddress: model.lastEnteredAddress)
        }
    }
}
