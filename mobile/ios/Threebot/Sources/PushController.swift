import SwiftUI
import ThreebotCore
import UIKit
import UserNotifications

/// Native notifications through APNs. iOS hands the app a device token; the app sends it to the
/// gateway (`POST /api/push/apns/register`) signed in with the page's own cookies, so Cloudflare
/// Access, Tailscale and password sign-in all work with no extra credential. The rules (what a
/// notification opens, what is on screen, when to register) live in `ThreebotCore`.
@MainActor @Observable
final class PushController {
    static let shared = PushController()

    private(set) var status = PushStatus()
    /// The last test notification's outcome, for Settings.
    private(set) var testResult: String?
    private(set) var isTesting = false

    /// The gateway the app shows. Changing it re-checks support and registers again.
    @ObservationIgnored private weak var web: WebController?
    @ObservationIgnored private var client: GatewayClient?
    /// The running check-and-register pass. Unregistering waits for it, so a registration still in
    /// flight can't land after the gateway was told to forget this iPhone.
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    /// Something changed while a pass ran (a token arrived, a page loaded): run once more after it.
    @ObservationIgnored private var syncAgain = false
    /// A tapped notification that arrived before the web view existed (a cold launch).
    @ObservationIgnored private var pendingOpen: [AnyHashable: Any]?
    @ObservationIgnored private var presenceTask: Task<Void, Never>?
    @ObservationIgnored private var reportedView: String??
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private let pauses = PushPauses()

    /// Follows the `aps-environment` entitlement (Info.plist `ThreebotAPSEnvironment`), so the token
    /// and the host the gateway picks always agree.
    let environment: APNsEnvironment = {
        if let value = APNsEnvironment(apsEnvironment: Bundle.main.object(forInfoDictionaryKey: "ThreebotAPSEnvironment") as? String) { return value }
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
    }()

    private init() {}

    // MARK: Lifecycle

    /// At launch: read the permission, and get a fresh token if notifications are already allowed.
    func launch() {
        Task { await refreshPermission(registerIfAllowed: true) }
    }

    /// The app now shows this gateway (or none). Registration starts over for it.
    func attach(_ web: WebController?) {
        guard self.web !== web else { return }
        self.web = web
        client = web.map { GatewayClient(origin: $0.origin) }
        status.gateway = .unknown
        status.registered = false
        status.failure = nil
        status.paused = web.map { pauses.isPaused($0.origin) } ?? false
        testResult = nil
        reportedView = nil
        requestSync()
        if let pendingOpen, let web { self.pendingOpen = nil; open(pendingOpen, in: web) }
    }

    /// The page finished loading on the gateway, perhaps right after signing in: register if not yet.
    func pageLoaded() {
        if status.gateway == .unknown || status.needsRegistration || status.failure != nil { requestSync() }
        sendPresence(force: false)
    }

    /// The page moved to another Bot, conversation or room (the web app changes its address in place).
    func pageChanged() {
        sendPresence(force: false)
    }

    /// The app came to the front or left it. Presence is reported only while in front.
    func sceneActive(_ active: Bool) {
        isActive = active
        presenceTask?.cancel()
        presenceTask = nil
        if active {
            Task { await refreshPermission(registerIfAllowed: status.token == nil) }
            // The gateway drops a claim after 30 seconds of silence; repeat it while in front.
            presenceTask = Task { [weak self] in
                while !Task.isCancelled {
                    self?.sendPresence(force: true)
                    try? await Task.sleep(for: .seconds(15))
                }
            }
        } else {
            sendPresence(force: true)
        }
    }

    // MARK: Token

    func deviceTokenArrived(_ token: Data) {
        let hex = DeviceToken.hex(token)
        if status.token != hex { status.registered = false }
        status.token = hex
        requestSync()
    }

    func registrationFailed(_ error: Error) {
        status.failure = "iOS couldn’t register for notifications. \(error.localizedDescription)"
    }

    // MARK: Settings actions

    /// Settings › Turn On Notifications: iOS's one-time prompt, then a token. Also lifts the pause
    /// a sign-out left on this gateway.
    func enable() async {
        if let web, status.paused {
            pauses.resume(web.origin)
            status.paused = false
        }
        do {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        } catch {
            status.failure = error.localizedDescription
        }
        await refreshPermission(registerIfAllowed: true)
        requestSync()
    }

    func sendTest() async {
        guard let token = status.token, let client, let web else { return }
        isTesting = true
        defer { isTesting = false }
        do {
            let result = try await client.sendTestPush(token: token, cookieHeader: await web.cookieHeader(for: "/api/push/apns/test"))
            testResult = result.sent > 0 ? "Sent. It should arrive in a few seconds." : "Not sent. \(result.error ?? "The server sent nothing.")"
        } catch let failure as GatewayClient.Failure {
            testResult = failure.message
        } catch {
            testResult = error.localizedDescription
        }
        // Apple may have just called the token gone (and the gateway forgot it): show what is true now.
        requestSync()
    }

    /// Before Change Server or Sign Out: this gateway stops sending to this iPhone. Uses that
    /// gateway's own cookies, so it must run before they go. `pause` (Sign Out) also keeps the app
    /// from registering with it again on its own. Throws when the gateway could not be told.
    func unregister(from web: WebController, pause: Bool) async throws {
        if pause {
            pauses.pause(web.origin)
            if self.web === web { status.paused = true }
        }
        // A registration still in flight would otherwise land after this.
        await syncTask?.value
        guard let token = status.token else { return }
        try await GatewayClient(origin: web.origin).unregisterPush(token: token, cookieHeader: await web.cookieHeader(for: "/api/push/apns/unregister"))
        if self.web === web { status.registered = false }
    }

    /// The sign-out was called off: register with this gateway as before.
    func undoPause(for web: WebController) {
        pauses.resume(web.origin)
        if self.web === web { status.paused = false }
    }

    /// After Change Server: notices from the old gateway would open their routes on the new one.
    func removeDeliveredNotifications() {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    // MARK: Delivered notifications

    /// While the app is in front, a notice about what the page already shows stays quiet.
    func presentation(for userInfo: [AnyHashable: Any]) -> UNNotificationPresentationOptions {
        if let web, let view = PushView.current(page: web.pageURL, on: web.origin), view.shows(userInfo) { return [] }
        return [.banner, .list, .sound]
    }

    /// A tapped notification opens its conversation on the gateway the app shows.
    func open(_ userInfo: [AnyHashable: Any]) {
        guard let web else { pendingOpen = userInfo; return }
        open(userInfo, in: web)
    }

    /// A "resolved" background push: the request was answered, so its notice goes away. Only notices
    /// delivered before the gateway sent it, so a late one keeps a newer request's notice.
    func resolve(_ userInfo: [AnyHashable: Any]) async -> Bool {
        guard NotificationLink.isResolution(userInfo) else { return false }
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { NotificationLink.resolution(userInfo, removes: $0.request.content.userInfo, deliveredAt: $0.date) }
            .map(\.request.identifier)
        center.removeDeliveredNotifications(withIdentifiers: ids)
        return !ids.isEmpty
    }

    // MARK: Private

    private func open(_ userInfo: [AnyHashable: Any], in web: WebController) {
        if let target = NotificationLink.target(for: userInfo, on: web.origin) { web.load(target) }
    }

    private func refreshPermission(registerIfAllowed: Bool) async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: status.permission = .allowed
        case .denied: status.permission = .denied
        case .notDetermined: status.permission = .notDetermined
        @unknown default: status.permission = .denied
        }
        if registerIfAllowed && status.permission == .allowed { UIApplication.shared.registerForRemoteNotifications() }
        if status.needsRegistration { requestSync() }
    }

    /// Starts a check-and-register pass, or asks the running one to go round once more.
    private func requestSync() {
        guard syncTask == nil else { syncAgain = true; return }
        syncTask = Task {
            repeat {
                syncAgain = false
                await syncOnce()
            } while syncAgain
            syncTask = nil
        }
    }

    /// Asks the gateway whether it can send to the app and whether it holds this token, then asks
    /// for permission or registers as `PushStatus` says.
    private func syncOnce() async {
        guard let client, let web else { return }
        do {
            let support = try await client.pushSupport(token: status.token, cookieHeader: await web.cookieHeader(for: "/api/push"))
            guard self.client === client else { return }
            status.gateway = support.apnsConfigured ? .supported : .unsupported
            status.registered = support.apnsRegistered
            status.failure = nil
            if status.shouldAskPermission {
                // enable() asks iOS once and requests a token; the token's arrival runs another pass.
                await enable()
                return
            }
            guard status.needsRegistration, let token = status.token else { return }
            let result = try await client.registerPush(token: token, environment: environment, bundleId: Bundle.main.bundleIdentifier,
                                                       cookieHeader: await web.cookieHeader(for: "/api/push/apns/register"))
            guard self.client === client else { return }
            switch result {
            case .registered:
                status.registered = true
                sendPresence(force: true)
            case .unsupported:
                status.gateway = .unsupported
            }
        } catch let failure as GatewayClient.Failure {
            if self.client === client { status.failure = failure.message }
        } catch {
            if self.client === client { status.failure = error.localizedDescription }
        }
    }

    /// Tells the gateway what is on screen, when it changed or `force` (the 15-second repeat).
    private func sendPresence(force: Bool) {
        guard status.registered, let token = status.token, let client, let web else { return }
        let view = isActive ? PushView.current(page: web.pageURL, on: web.origin) : nil
        if !force, reportedView == .some(view?.key) { return }
        // Nothing reported yet and nothing on screen: nothing to clear.
        if view == nil && reportedView == nil { return }
        reportedView = .some(view?.key)
        Task {
            try? await client.reportPresence(token: token, view: view, cookieHeader: await web.cookieHeader(for: "/api/push/apns/presence"))
        }
    }
}
