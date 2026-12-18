import XCTest
@testable import ThreebotCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class PushNotificationsTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)

    // MARK: Token and environment

    func testDeviceTokenIsLowercaseHex() {
        XCTAssertEqual(DeviceToken.hex(Data([0x00, 0x0f, 0xa0, 0xff])), "000fa0ff")
        let token = Data((0..<32).map { UInt8($0 * 7 & 0xff) })
        let hex = DeviceToken.hex(token)
        XCTAssertEqual(hex.count, 64)
        XCTAssertEqual(hex, hex.lowercased())
        XCTAssertTrue(hex.allSatisfy(\.isHexDigit))
        XCTAssertEqual(DeviceToken.hex(Data()), "")
    }

    func testEnvironmentFollowsTheEntitlement() {
        XCTAssertEqual(APNsEnvironment(apsEnvironment: "development"), .sandbox)
        XCTAssertEqual(APNsEnvironment(apsEnvironment: "production"), .production)
        XCTAssertEqual(APNsEnvironment(apsEnvironment: " Production "), .production)
        XCTAssertNil(APNsEnvironment(apsEnvironment: ""))
        XCTAssertNil(APNsEnvironment(apsEnvironment: "$(APS_ENVIRONMENT)"), "an unexpanded build setting is not an environment")
        XCTAssertNil(APNsEnvironment(apsEnvironment: nil))
        XCTAssertEqual(APNsEnvironment.sandbox.rawValue, "sandbox")
    }

    // MARK: Tapping a notification

    func testATapOpensTheGatewayPathItCarries() {
        let info: [AnyHashable: Any] = ["url": "/?bot=ada&thread=t-1&request=r-9", "bot": "ada", "thread": "t-1", "tag": "waiting:ada:t-1"]
        XCTAssertEqual(NotificationLink.target(for: info, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada&thread=t-1&request=r-9")
    }

    func testATapNeverLeavesTheGateway() {
        for url in ["https://evil.example/?bot=ada", "//evil.example/x", "javascript:alert(1)", "\\\\evil.example", "?bot=ada", ""] {
            let info: [AnyHashable: Any] = ["url": url]
            XCTAssertNil(NotificationLink.target(for: info, on: origin), url)
        }
        // A bad url falls back to the validated parts.
        let info: [AnyHashable: Any] = ["url": "https://evil.example/", "bot": "ada"]
        XCTAssertEqual(NotificationLink.target(for: info, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada")
    }

    func testATapWithoutAURLBuildsTheRouteFromItsParts() {
        XCTAssertEqual(NotificationLink.target(for: ["bot": "ada", "thread": "t-1"], on: origin)?.absoluteString, "https://bot.example.com/?bot=ada&thread=t-1")
        XCTAssertEqual(NotificationLink.target(for: ["room": "r_1", "bot": "ada"], on: origin)?.absoluteString, "https://bot.example.com/?room=r_1", "a room wins")
        XCTAssertEqual(NotificationLink.target(for: ["bot": "archived:t-9"], on: origin)?.absoluteString, "https://bot.example.com/?bot=archived:t-9")
        XCTAssertEqual(NotificationLink.target(for: ["bot": "ada", "thread": "bad thread"], on: origin)?.absoluteString, "https://bot.example.com/?bot=ada", "a malformed thread is dropped")
        XCTAssertNil(NotificationLink.target(for: ["bot": "../x"], on: origin))
        XCTAssertNil(NotificationLink.target(for: ["room": "a b"], on: origin))
        XCTAssertNil(NotificationLink.target(for: [:], on: origin))
        XCTAssertNil(NotificationLink.target(for: ["bot": 42], on: origin), "a field of the wrong type is ignored")
    }

    func testAResolutionNamesTheTagToTakeBack() {
        XCTAssertTrue(NotificationLink.isResolution(["kind": "resolved", "tag": "waiting:ada:t"]))
        XCTAssertFalse(NotificationLink.isResolution(["kind": "resolved"]))
        XCTAssertFalse(NotificationLink.isResolution(["kind": "finished", "tag": "ada"]))
        XCTAssertEqual(NotificationLink.tag(in: ["tag": "ada"]), "ada")
        XCTAssertNil(NotificationLink.tag(in: ["tag": ""]))
        XCTAssertNil(NotificationLink.tag(in: ["tag": String(repeating: "x", count: 513)]))
    }

    func testALateResolutionNeverTakesBackANewerRequestInTheSameConversation() {
        let sentAt = Date(timeIntervalSince1970: 1_800_000_000)
        let resolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t", "sentAt": NSNumber(value: sentAt.timeIntervalSince1970 * 1_000)]
        let waiting: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t"]
        XCTAssertEqual(NotificationLink.sentAt(in: resolution), sentAt)
        XCTAssertTrue(NotificationLink.resolution(resolution, removes: waiting, deliveredAt: sentAt.addingTimeInterval(-30)), "the request it answers")
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: waiting, deliveredAt: sentAt.addingTimeInterval(5)), "a newer request, delivered after it was sent")
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: ["tag": "waiting:ada:other"], deliveredAt: .distantPast), "another conversation")
        XCTAssertFalse(NotificationLink.resolution(waiting, removes: waiting, deliveredAt: .distantPast), "only a resolution removes")
        // An older gateway's resolution has no sentAt: it removes by tag alone.
        XCTAssertTrue(NotificationLink.resolution(["kind": "resolved", "tag": "waiting:ada:t"], removes: waiting, deliveredAt: .distantFuture))
        XCTAssertNil(NotificationLink.sentAt(in: ["sentAt": "soon"]))
    }

    // MARK: What is on screen

    func testThePageAddressNamesTheView() {
        let view = { (path: String) in PushView.current(page: URL(string: "https://bot.example.com\(path)"), on: self.origin) }
        XCTAssertEqual(view("/?bot=ada"), PushView(bot: "ada"))
        XCTAssertEqual(view("/?bot=ada&thread=t-1"), PushView(bot: "ada", thread: "t-1"))
        XCTAssertEqual(view("/?room=r1&bot=ada&thread=t-1"), PushView(room: "r1"))
        XCTAssertNil(view("/"))
        XCTAssertNil(view("/?bot=bad%20bot"))
        XCTAssertNil(PushView.current(page: URL(string: "https://other.example/?bot=ada"), on: origin), "another site shows nothing")
        XCTAssertNil(PushView.current(page: nil, on: origin))
        XCTAssertEqual(view("/?bot=ada&thread=t-1")?.key, "thread:t-1")
        XCTAssertEqual(view("/?bot=ada")?.key, "bot:ada")
        XCTAssertEqual(view("/?room=r1")?.key, "room:r1")
    }

    func testANoticeForTheOpenViewIsRecognizedByTheGatewaysRule() {
        let chat = PushView(bot: "ada")
        XCTAssertTrue(chat.shows(["bot": "ada", "kind": "finished"]))
        XCTAssertFalse(chat.shows(["bot": "ada", "thread": "side-1", "kind": "waiting"]), "another conversation of the same Bot still shows")
        XCTAssertFalse(chat.shows(["bot": "bob"]))
        XCTAssertFalse(chat.shows(["bot": "ada", "kind": "resolved"]))
        XCTAssertFalse(chat.shows([:]))
        XCTAssertTrue(PushView(bot: "ada", thread: "side-1").shows(["bot": "ada", "thread": "side-1"]))
        XCTAssertTrue(PushView(room: "r1").shows(["room": "r1"]))
    }

    // MARK: Registration state

    func testRegistrationWaitsForPermissionGatewaySupportAndAToken() {
        var status = PushStatus()
        XCTAssertFalse(status.needsRegistration)
        XCTAssertFalse(status.shouldAskPermission, "don't ask before the gateway says it can send")
        status.gateway = .supported
        XCTAssertTrue(status.shouldAskPermission)
        status.permission = .allowed
        XCTAssertFalse(status.needsRegistration, "no token yet")
        status.token = String(repeating: "a", count: 64)
        XCTAssertTrue(status.needsRegistration)
        XCTAssertFalse(status.canSendTest)
        status.registered = true
        XCTAssertFalse(status.needsRegistration)
        XCTAssertTrue(status.canSendTest)
        XCTAssertEqual(status.summary, "On. This iPhone gets notifications from this server.")
    }

    func testAGatewayWithoutAPNsFallsBackToTheWebApp() {
        let status = PushStatus(permission: .allowed, gateway: .unsupported, token: "ab")
        XCTAssertFalse(status.needsRegistration)
        XCTAssertFalse(status.shouldAskPermission)
        XCTAssertTrue(status.showsWebAppFallback)
        XCTAssertFalse(PushStatus(gateway: .supported).showsWebAppFallback)
        XCTAssertFalse(PushStatus(gateway: .unknown).showsWebAppFallback)
    }

    func testSigningOutPausesRegistrationUntilTurnedBackOn() throws {
        var status = PushStatus(permission: .allowed, gateway: .supported, token: "ab", paused: true)
        XCTAssertFalse(status.needsRegistration, "a page that loads signed in does not register again")
        XCTAssertFalse(PushStatus(gateway: .supported, paused: true).shouldAskPermission)
        XCTAssertEqual(status.summary, "Off for this server since you signed out. Turn them on to get notifications again.")
        status.paused = false
        XCTAssertTrue(status.needsRegistration)

        let defaults = try XCTUnwrap(UserDefaults(suiteName: "threebot-tests-\(UUID().uuidString)"))
        let pauses = PushPauses(defaults: defaults)
        let origin = try GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
        let other = try GatewayOrigin.parse("https://other.example.com", allowInsecureLoopback: false)
        XCTAssertFalse(pauses.isPaused(origin))
        pauses.pause(origin)
        pauses.pause(origin)
        XCTAssertTrue(PushPauses(defaults: defaults).isPaused(origin), "kept between launches")
        XCTAssertFalse(pauses.isPaused(other))
        pauses.resume(origin)
        XCTAssertFalse(pauses.isPaused(origin))
    }

    func testSignOutClearsOnlyTheGatewaysSiteData() throws {
        let gateway = try XCTUnwrap(URL(string: "https://bot.example.com/"))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "example.com", matches: gateway))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "bot.example.com", matches: gateway))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "EXAMPLE.com", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "ample.com", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "other.example", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "", matches: gateway))
    }

    func testDeniedPermissionAndFailuresReadPlainly() {
        XCTAssertEqual(PushStatus(permission: .denied, gateway: .supported).summary, "Notifications are off for Threebot in iOS Settings.")
        XCTAssertFalse(PushStatus(permission: .denied, gateway: .supported, token: "ab").needsRegistration)
        XCTAssertEqual(PushStatus(permission: .allowed, gateway: .supported, failure: "Sign in on the Threebot page first.").summary, "Sign in on the Threebot page first.")
    }
}

/// The native push requests, against the same stub as GatewayClientTests.
final class GatewayClientPushTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
    private let token = String(repeating: "ab", count: 32)

    private func client() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return GatewayClient(origin: origin, configuration: configuration)
    }

    override func setUp() {
        StubProtocol.table.replies = [:]
        StubProtocol.table.requests = []
    }

    /// The JSON a stubbed POST carried. URLProtocol sees the body as a stream.
    private func body(of request: URLRequest) -> [String: String] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4_096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
        }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    func testPushSupportReadsTheGatewaysAnswerWithTheTokenAndCookies() async throws {
        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"publicKey":"k","devices":0,"apnsConfigured":true,"apnsDevices":1,"apnsRegistered":true}"#)
        let support = try await client().pushSupport(token: token, cookieHeader: "threebot_session=abc")
        XCTAssertEqual(support, .init(apnsConfigured: true, apnsRegistered: true))
        let request = try XCTUnwrap(StubProtocol.table.requests.first)
        XCTAssertEqual(request.url?.query, "apnsToken=\(token)")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "threebot_session=abc")
    }

    func testAnOlderGatewayHasNoNativePush() async throws {
        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"publicKey":"k","devices":2}"#)
        let support = try await client().pushSupport(token: nil, cookieHeader: nil)
        XCTAssertEqual(support, .init(apnsConfigured: false, apnsRegistered: false))
        XCTAssertNil(StubProtocol.table.requests.first?.url?.query)
    }

    func testRegisterPostsTokenEnvironmentAndBundleAsJSON() async throws {
        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 200, body: #"{"ok":true,"devices":1}"#)
        let result = try await client().registerPush(token: token, environment: .sandbox, bundleId: "dev.threebot.mobile", cookieHeader: "s=1")
        XCTAssertEqual(result, .registered)
        let request = try XCTUnwrap(StubProtocol.table.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "s=1")
        XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(body(of: request), ["token": token, "environment": "sandbox", "bundleId": "dev.threebot.mobile"])
    }

    func testRegisterReportsAGatewayWithoutAPNsAndTheGatewaysReasons() async throws {
        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 409, body: #"{"error":"not set up","apnsConfigured":false}"#)
        let unsupported = try await client().registerPush(token: token, environment: .production, bundleId: nil, cookieHeader: nil)
        XCTAssertEqual(unsupported, .unsupported)

        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 400, body: #"{"error":"This gateway sends notifications for the app dev.example.app."}"#)
        do {
            _ = try await client().registerPush(token: token, environment: .production, bundleId: "dev.threebot.mobile", cookieHeader: nil)
            XCTFail("expected a refusal")
        } catch let failure as GatewayClient.Failure {
            XCTAssertEqual(failure, .refused("This gateway sends notifications for the app dev.example.app."))
            XCTAssertEqual(failure.message, "This gateway sends notifications for the app dev.example.app.")
        }

        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 401, body: #"{"error":"login required"}"#)
        do {
            _ = try await client().registerPush(token: token, environment: .production, bundleId: nil, cookieHeader: nil)
            XCTFail("expected signed out")
        } catch let failure as GatewayClient.Failure {
            XCTAssertEqual(failure, .signedOut)
        }
    }

    func testTestPushReturnsTheCountAndApplesReason() async throws {
        StubProtocol.table.replies["/api/push/apns/test"] = .init(status: 200, body: #"{"sent":0,"removed":0,"watching":0,"error":"DeviceTokenNotForTopic"}"#)
        let result = try await client().sendTestPush(token: token, cookieHeader: nil)
        XCTAssertEqual(result.sent, 0)
        XCTAssertEqual(result.error, "DeviceTokenNotForTopic")
    }

    func testPresenceSendsOnlyTheViewsParts() async throws {
        StubProtocol.table.replies["/api/push/apns/presence"] = .init(status: 200, body: #"{"ok":true,"watching":true}"#)
        try await client().reportPresence(token: token, view: PushView(bot: "ada", thread: "t-1"), cookieHeader: nil)
        try await client().reportPresence(token: token, view: nil, cookieHeader: nil)
        let requests = StubProtocol.table.requests
        XCTAssertEqual(body(of: requests[0]), ["token": token, "bot": "ada", "thread": "t-1"])
        XCTAssertEqual(body(of: requests[1]), ["token": token], "looking away names nothing")
    }

    func testUnregisterPostsTheToken() async throws {
        StubProtocol.table.replies["/api/push/apns/unregister"] = .init(status: 200, body: #"{"ok":true,"devices":0}"#)
        try await client().unregisterPush(token: token, cookieHeader: "s=1")
        XCTAssertEqual(body(of: try XCTUnwrap(StubProtocol.table.requests.first)), ["token": token])
    }
}
