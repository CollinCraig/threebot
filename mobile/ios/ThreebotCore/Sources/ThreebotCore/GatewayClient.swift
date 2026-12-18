import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The few gateway requests the app makes itself. Everything else is the web page's job.
///
/// The session keeps no cookies and follows no redirects: the page's `Cookie` header is passed in for
/// each request, and a redirect must never carry it to another host. A redirect from a signed-in route
/// means the session is gone (Cloudflare Access sends one to its sign-in page).
public final class GatewayClient: @unchecked Sendable {
    public enum Failure: Error, Equatable, Sendable {
        /// The gateway wants the page to sign in first.
        case signedOut
        /// Something answered, but not a Threebot gateway.
        case notThreebot
        case http(Int)
        /// No answer: offline, wrong address, TLS failure, timeout.
        case unreachable(String)
        /// The gateway refused the request and said why (a 400 with `{"error": ...}`).
        case refused(String)

        public var message: String {
            switch self {
            case .signedOut: return "Sign in on the Threebot page first."
            case .notThreebot: return "That address answered, but it is not a Threebot gateway."
            case .http(let status): return "The gateway answered with HTTP \(status)."
            case .refused(let reason): return reason
            case .unreachable(let reason): return "Could not reach the gateway. \(reason)"
            }
        }
    }

    /// What `/api/session` (the gateway's public sign-in check) says.
    public enum Probe: Equatable, Sendable {
        case threebot(authenticated: Bool)
        /// Cloudflare Access stands in front; the page signs in through it.
        case accessProtected
    }

    public let origin: GatewayOrigin
    private let session: URLSession

    public init(origin: GatewayOrigin, configuration: URLSessionConfiguration = .ephemeral) {
        self.origin = origin
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 15
        session = URLSession(configuration: configuration, delegate: RedirectRefuser(origin: origin), delegateQueue: nil)
    }

    deinit { session.finishTasksAndInvalidate() }

    /// Checks that the origin is a Threebot gateway before the app saves it.
    public func probe() async throws -> Probe {
        let (data, response) = try await get("/api/session", cookieHeader: nil, accept: "application/json")
        if (300..<400).contains(response.statusCode),
           let location = response.value(forHTTPHeaderField: "Location"),
           let target = URL(string: location, relativeTo: origin.url)?.absoluteURL,
           WebPolicy(origin: origin).isSignInPage(target) {
            return .accessProtected
        }
        struct Session: Decodable { let authenticated: Bool }
        guard response.statusCode == 200, let body = try? JSONDecoder().decode(Session.self, from: data) else {
            throw Failure.notThreebot
        }
        return .threebot(authenticated: body.authenticated)
    }

    /// `GET /api/bots`, signed in as the page is.
    public func bots(cookieHeader: String?) async throws -> [BotSummary] {
        let (data, response) = try await get("/api/bots", cookieHeader: cookieHeader, accept: "application/json")
        try check(response)
        do { return try BotDirectory.decode(data) } catch { throw Failure.notThreebot }
    }

    /// A Bot's avatar PNG (`/api/bots/<slug>/avatar.png`).
    public func avatar(slug: String, cookieHeader: String?) async throws -> Data {
        guard BotLink.isShareable(slug), let encoded = slug.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) else {
            throw Failure.http(404)
        }
        let (data, response) = try await get("/api/bots/\(encoded)/avatar.png", cookieHeader: cookieHeader, accept: "image/png")
        try check(response)
        return data
    }

    /// What `GET /api/push` says about native push: whether the gateway has an APNs key, and
    /// whether it holds this iPhone's token.
    public struct PushSupport: Equatable, Sendable {
        public let apnsConfigured: Bool
        public let apnsRegistered: Bool
    }

    public func pushSupport(token: String?, cookieHeader: String?) async throws -> PushSupport {
        var path = "/api/push"
        if let token, token.allSatisfy(\.isHexDigit) { path += "?apnsToken=\(token)" }
        let (data, response) = try await get(path, cookieHeader: cookieHeader, accept: "application/json")
        try check(response)
        struct Body: Decodable { let apnsConfigured: Bool?; let apnsRegistered: Bool? }
        guard let body = try? JSONDecoder().decode(Body.self, from: data) else { throw Failure.notThreebot }
        // A gateway from before native push has no apnsConfigured field: it can't send to the app.
        return PushSupport(apnsConfigured: body.apnsConfigured ?? false, apnsRegistered: body.apnsRegistered ?? false)
    }

    public enum PushRegistration: Equatable, Sendable {
        case registered
        /// The gateway has no APNs key (409): only the Home Screen web app can get notices from it.
        case unsupported
    }

    /// `POST /api/push/apns/register`. The gateway refuses a bundle ID it doesn't send for.
    public func registerPush(token: String, environment: APNsEnvironment, bundleId: String?, cookieHeader: String?) async throws -> PushRegistration {
        var body: [String: String] = ["token": token, "environment": environment.rawValue]
        if let bundleId { body["bundleId"] = bundleId }
        let (data, response) = try await post("/api/push/apns/register", body: body, cookieHeader: cookieHeader)
        if response.statusCode == 409 { return .unsupported }
        try check(response, data: data)
        return .registered
    }

    /// `POST /api/push/apns/unregister`: this iPhone stops getting this gateway's notices.
    public func unregisterPush(token: String, cookieHeader: String?) async throws {
        let (data, response) = try await post("/api/push/apns/unregister", body: ["token": token], cookieHeader: cookieHeader)
        try check(response, data: data)
    }

    /// `POST /api/push/apns/presence`: what this iPhone shows, or nil when the app is not in front.
    public func reportPresence(token: String, view: PushView?, cookieHeader: String?) async throws {
        let body: [String: String?] = ["token": token, "bot": view?.bot, "room": view?.room, "thread": view?.thread]
        let (data, response) = try await post("/api/push/apns/presence", body: body.compactMapValues { $0 }, cookieHeader: cookieHeader)
        try check(response, data: data)
    }

    /// `POST /api/push/apns/test`. Returns how many notices went out and Apple's reason when none did.
    public func sendTestPush(token: String, cookieHeader: String?) async throws -> (sent: Int, error: String?) {
        let (data, response) = try await post("/api/push/apns/test", body: ["token": token], cookieHeader: cookieHeader)
        try check(response, data: data)
        struct Body: Decodable { let sent: Int; let error: String? }
        guard let body = try? JSONDecoder().decode(Body.self, from: data) else { throw Failure.notThreebot }
        return (body.sent, body.error)
    }

    /// Like `check`, but a 400 carries the gateway's own reason (`{"error": "..."}`).
    private func check(_ response: HTTPURLResponse, data: Data) throws {
        if response.statusCode == 400 || response.statusCode == 415,
           let reason = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] {
            throw Failure.refused(reason)
        }
        try check(response)
    }

    private func check(_ response: HTTPURLResponse) throws {
        switch response.statusCode {
        case 200..<300: return
        case 300..<400, 401, 403: throw Failure.signedOut
        default: throw Failure.http(response.statusCode)
        }
    }

    private func get(_ path: String, cookieHeader: String?, accept: String) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { throw Failure.notThreebot }
        var request = URLRequest(url: url)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        return try await perform(request)
    }

    /// A JSON POST, signed in as the page is. No Origin header: the gateway's cross-site check lets a
    /// request without one through, and it still needs the session cookie.
    private func post(_ path: String, body: [String: String], cookieHeader: String?) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { throw Failure.notThreebot }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        return try await perform(request)
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await withCheckedThrowingContinuation { continuation in
                session.dataTask(with: request) { data, response, error in
                    if let error { continuation.resume(throwing: error) }
                    else if let response { continuation.resume(returning: (data ?? Data(), response)) }
                    else { continuation.resume(throwing: URLError(.badServerResponse)) }
                }.resume()
            }
        } catch {
            throw Failure.unreachable(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.notThreebot }
        return (data, http)
    }
}

/// Hands every redirect back as the response itself.
private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    let origin: GatewayOrigin
    init(origin: GatewayOrigin) { self.origin = origin }

    #if canImport(Security) && canImport(CryptoKit)
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        origin.answer(challenge, completion: completionHandler)
    }
    #endif

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
