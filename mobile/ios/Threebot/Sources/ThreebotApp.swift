import SwiftUI
import ThreebotCore

@main
struct ThreebotApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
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
    private(set) var web: WebController? {
        didSet { PushController.shared.attach(web) }
    }
    private(set) var saved: [GatewayOrigin] = []
    var isChangingServer = false

    init() {
        if let origin = store.load() {
            web = WebController(origin: origin)
            store.save(origin)
        }
        saved = store.saved
        // didSet doesn't run during init.
        PushController.shared.attach(web)
    }

    var origin: GatewayOrigin? { web?.origin }
    var lastEnteredAddress: String { origin?.displayName ?? store.lastEntered ?? "" }

    func connect(_ origin: GatewayOrigin) {
        store.save(origin)
        saved = store.saved
        if let web, web.origin == origin {
            web.retry()
        } else {
            // The old gateway stops sending to this iPhone (after any registration still in flight), and
            // its notices go: tapping one would open its route on the new gateway.
            if let old = web { Task { try? await PushController.shared.unregister(from: old, pause: false) } }
            PushController.shared.removeDeliveredNotifications()
            web = WebController(origin: origin)
        }
        isChangingServer = false
    }

    func forget(_ item: GatewayOrigin) {
        store.forget(item)
        saved = store.saved
        if let old = web, old.origin == item {
            // Forgetting the open gateway: it stops sending here and its notices go, as when changing server.
            Task { try? await PushController.shared.unregister(from: old, pause: false) }
            PushController.shared.removeDeliveredNotifications()
            web = nil
        }
    }

    /// Settings › Sign Out: this gateway stops sending here, then everything the page kept for it is
    /// removed (its session and Cloudflare Access's cookies, and the web app's offline copy) and the
    /// page loads its sign-in. When the gateway can't be told to stop, nothing is removed unless
    /// `anyway`, and the reason is returned: its cookies are what a later attempt needs.
    func signOut(anyway: Bool = false) async -> String? {
        guard let web else { return nil }
        do {
            try await PushController.shared.unregister(from: web, pause: true)
        } catch {
            guard anyway else {
                PushController.shared.undoPause(for: web)
                return (error as? GatewayClient.Failure)?.message ?? error.localizedDescription
            }
        }
        await web.removeGatewayData()
        web.reload()
        return nil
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
