import Foundation

/// Quick compose on a gateway from before the page's `threebot:quick-compose` bridge (v0.1.63 and
/// older). Its page never answers the event, so the app asks T3 itself, exactly as that page does:
/// `GET /api/bots` for each Bot's main conversation, then `orchestration.subscribeShell`,
/// `orchestration.subscribeThread` and `orchestration.dispatchCommand` over the gateway's own
/// `/t3/ws` (web/src/lib/t3.ts, web/src/store/threadsSlice.ts, web/src/lib/messageDelivery.ts).
///
/// The socket lives in the signed-in page, in a script world of the app's own: the browser attaches
/// the sign-in, only the gateway's origin ever sees it, and leaving the page ends it. Here is what
/// goes over it and what its answers mean; nothing here touches WebKit.

// MARK: Bots

/// Where a Bot's main conversation is.
public struct QuickComposeStockBot: Equatable, Sendable {
    public let slug: String
    /// Nil for a Bot whose conversation has not started.
    public let threadId: String?
    /// The linked machine it runs on; nil for the gateway's own.
    public let environmentId: String?

    /// `environmentId` as `/api/bots` names it: "local", or nothing, is the gateway's own machine.
    public init(slug: String, threadId: String?, environmentId: String? = nil) {
        self.slug = slug
        self.threadId = threadId.flatMap { $0.isEmpty ? nil : $0 }
        self.environmentId = environmentId.flatMap { $0.isEmpty || $0 == "local" ? nil : $0 }
    }

    /// Whether the machine's name can go into the socket's path. One that cannot is refused rather than
    /// taken for the gateway's own machine.
    var isRoutable: Bool { environmentId.map(Self.isEnvironmentId) ?? true }

    /// The gateway's own form for a machine's id (`environmentPath` in server/environment-routes.mts).
    static func isEnvironmentId(_ id: String) -> Bool {
        (1...128).contains(id.utf8.count) && id.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
                 UInt8(ascii: "_"), UInt8(ascii: "-"): return true
            default: return false
            }
        }
    }
}

// MARK: Requests

/// The frames the app sends to T3: Effect RPC as JSON, protocol 2.
public enum QuickComposeStockRequest {
    static func frame(_ body: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes]) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    private static func request(id: String, tag: String, payload: [String: Any]) -> String {
        frame(["_tag": "Request", "id": id, "tag": tag, "payload": payload, "headers": [Any]()])
    }

    /// Every conversation's live status.
    public static func shell(id: String) -> String {
        request(id: id, tag: "orchestration.subscribeShell", payload: ["omitIdleSubagents": true])
    }

    /// One conversation: its newest part, then each change.
    public static func thread(id: String, threadId: String) -> String {
        request(id: id, tag: "orchestration.subscribeThread",
                payload: ["threadId": threadId, "acceptBoundedSnapshot": true, "acceptCompactTurnItems": true])
    }

    /// Ends a subscription.
    public static func interrupt(id: String) -> String {
        frame(["_tag": "Interrupt", "requestId": id])
    }

    /// Sends `text` as the page's composer does. `messageId` is the command's id too: T3 keeps a
    /// receipt per command, so the same id sent again is answered from it and never delivered twice.
    public static func dispatch(id: String = "1", threadId: String, text: String, messageId: String) -> String {
        request(id: id, tag: "orchestration.dispatchCommand", payload: [
            "type": "message.dispatch", "threadId": threadId, "messageId": messageId, "commandId": messageId,
            "text": text, "attachments": [Any](), "createdBy": "user", "creationSource": "web",
            "deliveryIntent": "steer", "dispatchMode": ["type": "start_immediately"],
        ])
    }

    /// The page marks a message for a conversation on the Ultrathink effort this way (formatOutgoingMessageText).
    static func outgoing(_ text: String, ultrathink: Bool) -> String {
        ultrathink && text.range(of: "^ultrathink:", options: [.regularExpression, .caseInsensitive]) == nil ? "Ultrathink: \(text)" : text
    }
}

// MARK: Answers

/// One conversation's live status, as far as the Bots' dots need it (`ThreadShell` in web/src/lib/types.ts).
struct QuickComposeStockShell: Equatable, Sendable {
    let id: String
    /// What the thread itself says, before its last run is known to be a routine's quiet one.
    let activity: QuickComposeActivity
    /// The latest run, when it did not fail and the last word is a "(pass)". That is quiet only for a
    /// run a routine sent, which the thread's status does not say.
    let passedRun: String?
    let ultrathink: Bool

    init?(_ raw: Any?) {
        guard let body = raw as? [String: Any], let id = body["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        activity = Self.activity(body)
        passedRun = Self.passedRun(body)
        let options = (body["modelSelection"] as? [String: Any])?["options"] as? [Any] ?? []
        ultrathink = options.contains { option in
            guard let option = option as? [String: Any] else { return false }
            return option["id"] as? String == "effort" && option["value"] as? String == "ultrathink"
        }
    }

    /// The Bot's status, given the runs known to be a routine's.
    func activity(routineRuns: Set<String>) -> QuickComposeActivity {
        guard activity != .waiting, activity != .working, let passedRun, routineRuns.contains(passedRun) else { return activity }
        return .idle
    }

    /// The page's `quietRoutinePass` as far as the thread itself tells: a failed run never is one, and a
    /// "(pass)" from before the latest failure hides nothing.
    private static func passedRun(_ body: [String: Any]) -> String? {
        guard body["status"] as? String != "failed", (body["lastErrorClass"] as? String ?? "").isEmpty,
              let run = body["latestRunId"] as? String, !run.isEmpty,
              let last = body["latestVisibleMessage"] as? [String: Any], last["role"] as? String == "assistant",
              isQuietPass(last["text"] as? String ?? "") else { return nil }
        return run
    }

    /// The page's `botStatus` (web/src/store/botsSlice.ts), step by step, but for a routine's quiet run.
    static func activity(_ body: [String: Any]) -> QuickComposeActivity {
        func text(_ key: String) -> String? { (body[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        if body["pendingRuntimeRequest"] is [String: Any] { return .waiting }
        let status = text("status")
        if ["preparing", "queued", "starting", "running", "waiting"].contains(text("activityRunStatus") ?? status ?? "") { return .working }
        let last = body["latestVisibleMessage"] as? [String: Any]
        let reply = last?["role"] as? String == "assistant" ? last : nil
        // Absent on an older T3, which only its last message can stand in for; null is no finished run.
        let news = body["latestRunCompletedAt"] == nil ? reply?["updatedAt"] as? String : text("latestRunCompletedAt")
        // Both are ISO times in UTC from the same server, which sort as text.
        if let news, !news.isEmpty, text("lastVisitedAt").map({ news > $0 }) ?? true { return .unread }
        let settled = text("settledOverride") == "settled" || (text("settledOverride") != "active" && text("settledAt") != nil)
        if settled { return status == "failed" ? .failed : .done }
        return status == "failed" || text("lastErrorClass") != nil ? .failed : .idle
    }

    private static let wrap = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'*_`"))
    private static let closing = wrap.union(CharacterSet(charactersIn: ".!?\u{3002}\u{FF01}\u{FF1F}"))

    /// A routine that ends with "(pass)" has nothing to report (shared/routine-pass.mts): the words
    /// alone on the last line, or after a whole sentence.
    static func isQuietPass(_ text: String) -> Bool {
        let lines = text.split(whereSeparator: \.isNewline)
        guard let line = lines.last(where: { !$0.allSatisfy(\.isWhitespace) }) else { return false }
        var words = String(line).lowercased()
        func trimEnd(_ set: CharacterSet) {
            while let last = words.unicodeScalars.last, set.contains(last) { words.unicodeScalars.removeLast() }
        }
        trimEnd(closing)
        guard words.hasSuffix("(pass)") else { return false }
        words.removeLast("(pass)".count)
        trimEnd(wrap)
        guard let last = words.unicodeScalars.last else { return true }
        return ".!?\u{2026}\u{3002}\u{FF01}\u{FF1F}".unicodeScalars.contains(last)
    }
}

/// One entry of a conversation that is a person's or the Bot's own words (`historyMessages` in
/// web/src/lib/nativeQuickCompose.ts).
struct QuickComposeStockItem: Equatable, Sendable {
    let id: String
    let runId: String?
    /// The run this message started, when a routine sent it.
    let routineRun: String?
    let ordinal: Double
    /// Nil for what the popover leaves out: another Bot's, a routine's or the server's message, and
    /// one with nothing in it (yet).
    let message: QuickComposeChatMessage?

    /// Nil for anything that is not a message at all.
    init?(_ raw: Any?) {
        guard let body = raw as? [String: Any], let id = body["id"] as? String, !id.isEmpty, id.count <= 200,
              let type = body["type"] as? String, type == "user_message" || type == "assistant_message" else { return nil }
        self.id = id
        runId = body["runId"] as? String
        ordinal = (body["ordinal"] as? NSNumber)?.doubleValue ?? 0
        let person = type == "user_message"
        routineRun = person && (body["scheduledTaskId"] as? String)?.isEmpty == false ? runId : nil
        var words = body["text"] as? String ?? ""
        if person {
            guard !Self.isAutomated(body) else {
                message = nil
                return
            }
            words = words.replacingOccurrences(of: #"!\[[^\]]*\]\(t3-context://[^)]*\)"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: #"^Ultrathink:\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
        }
        words = QuickComposeHistory.clip(words.trimmingCharacters(in: .whitespacesAndNewlines))
        let attachments = min((body["attachments"] as? [Any])?.count ?? 0, 99)
        guard !words.isEmpty || attachments > 0 else {
            message = nil
            return
        }
        let started = (body["startedAt"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        message = QuickComposeChatMessage(id: id, role: person ? .user : .bot, text: words, at: QuickComposeHistory.date(started ?? body["updatedAt"]),
                                          streaming: !person && body["streaming"] as? Bool == true, attachments: attachments)
    }

    private static func isAutomated(_ body: [String: Any]) -> Bool {
        func present(_ key: String) -> Bool {
            guard let value = body[key], !(value is NSNull) else { return false }
            return (value as? String)?.isEmpty != true && (value as? Bool) != false
        }
        return body["createdBy"] as? String == "agent" || body["creationSource"] as? String == "server"
            || present("senderThreadId") || present("linkedSender") || present("scheduledTaskId") || body["idleCompaction"] is String
    }
}

/// What one frame from T3 says, for the subscription it answers.
enum QuickComposeStockEvent: Equatable, Sendable {
    case shells([QuickComposeStockShell])
    case shell(QuickComposeStockShell)
    case shellRemoved(String)
    /// The conversation from the top: its messages, the runs that were rolled back, whether older ones exist.
    case thread([QuickComposeStockItem], rolledBack: Set<String>, more: Bool)
    case item(QuickComposeStockItem)
    case run(String, rolledBack: Bool)
    /// The request is over. The problem is nil only for a success.
    case ended(QuickComposeStockProblem?)

    struct Answer: Equatable, Sendable {
        let request: String
        let event: QuickComposeStockEvent
    }

    /// Reads the frames the page's script handed over, a JSON array in the order they came. Frames
    /// and values this app has no use for are skipped.
    static func parse(_ frames: String) -> [Answer] {
        guard let list = (try? JSONSerialization.jsonObject(with: Data(frames.utf8))) as? [Any] else { return [] }
        // The gateway may hand on several frames as one array.
        return list.flatMap { ($0 as? [Any]) ?? [$0] }.flatMap { raw -> [Answer] in
            guard let frame = raw as? [String: Any], let request = frame["requestId"].flatMap(name) else { return [] }
            switch frame["_tag"] as? String {
            case "Chunk": return ((frame["values"] as? [Any]) ?? []).compactMap(value).map { Answer(request: request, event: $0) }
            case "Exit": return [Answer(request: request, event: .ended(QuickComposeStockProblem(exit: frame["exit"])))]
            default: return []
            }
        }
    }

    private static func name(_ id: Any) -> String? { (id as? String) ?? (id as? NSNumber)?.stringValue }

    private static func value(_ raw: Any) -> QuickComposeStockEvent? {
        guard let body = raw as? [String: Any] else { return nil }
        switch body["kind"] as? String {
        case "snapshot":
            if let projection = body["projection"] as? [String: Any] { return thread(projection, more: body["hasMoreHistory"] as? Bool == true) }
            guard let threads = (body["snapshot"] as? [String: Any])?["threads"] as? [Any] else { return nil }
            // A later snapshot may bring only projects; its empty list says nothing about the conversations.
            if threads.isEmpty, body["resolvedRepositoryIdentityRoots"] != nil { return nil }
            return .shells(threads.compactMap(QuickComposeStockShell.init))
        case "thread.updated": return QuickComposeStockShell(body["thread"]).map(QuickComposeStockEvent.shell)
        case "thread.removed": return (body["threadId"] as? String).map(QuickComposeStockEvent.shellRemoved)
        case "event":
            guard let event = body["event"] as? [String: Any] else { return nil }
            switch event["type"] as? String {
            case "turn-item.updated": return QuickComposeStockItem(event["payload"]).map(QuickComposeStockEvent.item)
            case "run.created", "run.updated":
                guard let run = event["payload"] as? [String: Any], let id = run["id"] as? String else { return nil }
                return .run(id, rolledBack: run["status"] as? String == "rolled_back")
            default: return nil
            }
        default: return nil
        }
    }

    private static func thread(_ projection: [String: Any], more: Bool) -> QuickComposeStockEvent {
        let visible = ((projection["visibleTurnItems"] as? [Any]) ?? []).map { ($0 as? [String: Any])?["item"] }
        let items = visible.isEmpty ? ((projection["turnItems"] as? [Any]) ?? []).map(Optional.some) : visible
        let rolledBack = ((projection["runs"] as? [Any]) ?? []).compactMap { raw -> String? in
            guard let run = raw as? [String: Any], run["status"] as? String == "rolled_back" else { return nil }
            return run["id"] as? String
        }
        return .thread(items.compactMap(QuickComposeStockItem.init), rolledBack: Set(rolledBack), more: more)
    }
}

/// Why T3 ended or refused a request.
struct QuickComposeStockProblem: Equatable, Sendable {
    let message: String
    /// T3 already refused a command with this id: it takes that message only under a new one.
    let previouslyRejected: Bool
    /// T3 does not have that request at all: a version from before it.
    let unknownRequest: Bool
    /// T3 stopped before it was done, and said nothing else. That is how a stream ends; a command that
    /// ends so is not confirmed (web/src/lib/t3.ts takes it as an answer for streams only).
    let interrupted: Bool

    /// Nil for a success.
    init?(exit raw: Any?) {
        guard let exit = raw as? [String: Any] else {
            self.init(message: "", previouslyRejected: false, unknownRequest: false, interrupted: false)
            return
        }
        if exit["_tag"] as? String == "Success" { return nil }
        let causes = Self.causes(exit["cause"])
        let errors = causes.compactMap { $0["error"] as? [String: Any] }
        let defects = causes.compactMap { $0["defect"] as? String }
        self.init(message: errors.lazy.compactMap { $0["message"] as? String }.first { !$0.isEmpty } ?? "",
                  previouslyRejected: (errors + causes).contains { $0["_tag"] as? String == "OrchestratorCommandPreviouslyRejectedError" },
                  unknownRequest: defects.contains { $0.hasPrefix("Unknown request tag") },
                  interrupted: !causes.isEmpty && causes.allSatisfy { $0["_tag"] as? String == "Interrupt" })
    }

    private init(message: String, previouslyRejected: Bool, unknownRequest: Bool, interrupted: Bool) {
        self.message = message
        self.previouslyRejected = previouslyRejected
        self.unknownRequest = unknownRequest
        self.interrupted = interrupted
    }

    private static func causes(_ raw: Any?) -> [[String: Any]] {
        if let list = raw as? [Any] { return list.flatMap(causes) }
        return (raw as? [String: Any]).map { [$0] } ?? []
    }
}

// MARK: Feed

/// What one socket has said so far: the statuses on its machine, and the one conversation on screen.
struct QuickComposeStockFeed: Equatable, Sendable {
    static let shellRequest = "1"

    /// The conversation's subscription; nil for a Bot that has none yet.
    private(set) var threadRequest: String?
    private(set) var loaded = false
    private(set) var failed = false
    private(set) var more = false
    private(set) var items: [String: QuickComposeStockItem] = [:]
    private(set) var rolledBack: Set<String> = []
    /// Runs a routine sent, as the conversations shown so far said. They stay as the person switches
    /// Bots; a conversation not looked at yet has none, so its "(pass)" counts as any other reply.
    private(set) var routineRuns: Set<String> = []
    /// Nil until T3 has listed them.
    private(set) var shells: [String: QuickComposeStockShell]?
    /// T3 ended a subscription the popover still needs, or does not know it.
    private(set) var broken: QuickComposeOutcome?
    /// Grows with every change to what is shown.
    private(set) var changes = 0

    /// Another conversation comes on screen. The statuses stay.
    mutating func follow(request: String?) {
        threadRequest = request
        // Nothing to wait for without a conversation.
        loaded = request == nil
        failed = false
        more = false
        items = [:]
        rolledBack = []
        changes += 1
    }

    mutating func apply(_ answer: QuickComposeStockEvent.Answer) {
        if answer.request == Self.shellRequest {
            applyShell(answer.event)
        } else if answer.request == threadRequest {
            applyThread(answer.event)
        }
    }

    private mutating func applyShell(_ event: QuickComposeStockEvent) {
        let before = shells
        switch event {
        case .shells(let list): shells = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        case .shell(let shell): shells?[shell.id] = shell
        case .shellRemoved(let id): shells?[id] = nil
        case .ended(let problem): broken = problem?.unknownRequest == true ? .unsupported : .failed("Reconnecting")
        case .thread, .item, .run: break
        }
        if shells != before { changes += 1 }
    }

    private mutating func applyThread(_ event: QuickComposeStockEvent) {
        let before = self
        switch event {
        case .thread(let list, let hidden, let older):
            items = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            routineRuns.formUnion(list.compactMap(\.routineRun))
            rolledBack = hidden
            more = older
            loaded = true
            failed = false
        case .item(let item):
            items[item.id] = item
            if let run = item.routineRun { routineRuns.insert(run) }
        case .run(let id, let isRolledBack):
            if isRolledBack { rolledBack.insert(id) } else { rolledBack.remove(id) }
        case .ended(let problem?) where problem.unknownRequest: broken = .unsupported
        // A conversation T3 cannot show is this chat's trouble; the others still work.
        case .ended(let problem?) where !problem.interrupted: failed = true
        case .ended: broken = .failed("Reconnecting")
        case .shells, .shell, .shellRemoved: break
        }
        if self != before { changes += 1 }
    }

    /// The newest messages, oldest first, without the turns the person took back.
    var messages: (kept: [QuickComposeChatMessage], dropped: Bool) {
        let shown = items.values.filter { item in item.message != nil && item.runId.map { !rolledBack.contains($0) } ?? true }
            .sorted { ($0.ordinal, $0.id) < ($1.ordinal, $1.id) }
            .compactMap(\.message)
        let dropped = shown.count > QuickComposeHistory.maxMessages
        return (dropped ? Array(shown.suffix(QuickComposeHistory.maxMessages)) : shown, dropped)
    }

    func history(slug: String, version: String) -> QuickComposeHistory {
        let (kept, dropped) = messages
        return QuickComposeHistory(slug: slug, version: version, loaded: loaded, failed: failed, more: dropped || more, online: true, messages: kept)
    }

    /// Each Bot's status on `environment`, the machine this socket reaches. Nothing is said of the
    /// others, whose last known status may be long out of date. Nil until T3 has listed them.
    func presence(of bots: [QuickComposeStockBot], on environment: String?) -> [String: QuickComposePresence]? {
        guard let shells else { return nil }
        let here = bots.filter { $0.environmentId == environment }
        return Dictionary(here.map { bot in
            (bot.slug, QuickComposePresence(activity: bot.threadId.flatMap { shells[$0]?.activity(routineRuns: routineRuns) } ?? .new))
        }, uniquingKeysWith: { first, _ in first })
    }
}

// MARK: Page script

/// The socket's side in the page. It runs in the app's own script world, so the page's code never
/// sees it, and it holds nothing but open links and the sends on their way.
public enum QuickComposeStockScript {
    /// The script world's name (`WKContentWorld.world(name:)`).
    public static let world = "threebot-quick-compose"

    public enum Action: String, Sendable {
        /// Opens the link if it is new, sends `frames`, and answers with what came in, waiting for it.
        case read
        /// Closes the link and every earlier one, for good: a read still on its way opens nothing.
        case close
        /// Closes as `close` does, and every send up to that number too, connecting or waiting for T3.
        case end
        /// Sends one command on a socket of its own.
        case dispatch
    }

    /// How long a read waits for news before it answers with none.
    public static let readMilliseconds = 20_000
    /// News is gathered this long before a read answers, so a streaming reply arrives in steps.
    static let settleMilliseconds = 120
    /// A link nobody reads closes itself after this, should the app ever forget to, and leaves nothing.
    static let leaseMilliseconds = 35_000
    /// How long a socket may take to open.
    static let openMilliseconds = 10_000
    /// T3 confirms a command within this, as the page's own composer expects (messageDelivery.ts).
    static let dispatchMilliseconds = 30_000

    /// Arguments: `action`, `origin`, `link` (the link's or the send's number; both come from one count
    /// that only grows), `environment` ("" for the gateway's own), `frames` (a JSON array of frames to
    /// send) and `threads` (a JSON array of the conversations whose status matters). Closing comes
    /// before the origin check because it takes nothing from the page and gives it nothing: on any other
    /// page there is no link to close. Leaving the page (`pagehide`) closes everything the same way.
    public static let source = """
    const links = (globalThis.quickComposeLinks ??= (() => {
      const all = { open: new Map(), closedUpTo: 0, sends: new Map(), sendsClosedUpTo: 0, last: 0 };
      all.close = (upTo) => {
        all.closedUpTo = Math.max(all.closedUpTo, upTo);
        for (const [id, state] of [...all.open]) if (id <= upTo) state.end("closed");
      };
      all.end = (upTo) => {
        all.close(upTo);
        all.sendsClosedUpTo = Math.max(all.sendsClosedUpTo, upTo);
        for (const [id, stop] of [...all.sends]) if (id <= upTo) stop();
      };
      globalThis.addEventListener("pagehide", () => all.end(all.last));
      return all;
    })());
    const number = Number(link);
    if (action === "close" || action === "end") {
      links[action](number);
      return { ok: true };
    }
    if (location.origin !== origin) return { ok: false, reason: "notReady" };
    // The gateway's own form for a machine's id: nothing else may reach the path.
    if (environment && !/^[a-zA-Z0-9_-]{1,128}$/.test(environment)) return { ok: false, reason: "failed" };
    links.last = Math.max(links.last, number);
    const outgoing = JSON.parse(frames);
    const connect = () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/t3${environment ? `/environments/${environment}` : ""}/ws`);

    if (action === "dispatch") {
      if (number <= links.sendsClosedUpTo) return { ok: false, reason: "closed" };
      return await new Promise((resolve) => {
        const socket = connect();
        let sent = false;
        const finish = (answer) => {
          clearTimeout(timer);
          links.sends.delete(number);
          socket.onmessage = socket.onclose = socket.onopen = null;
          socket.close();
          resolve(answer);
        };
        const lost = (reason) => finish({ ok: false, reason: sent ? "unconfirmed" : reason });
        const timer = setTimeout(() => lost("offline"), \(dispatchMilliseconds));
        links.sends.set(number, () => lost("closed"));
        socket.onopen = () => { sent = true; for (const frame of outgoing) socket.send(frame); };
        socket.onclose = () => lost("offline");
        socket.onmessage = (event) => {
          for (const frame of [JSON.parse(event.data)].flat()) if (frame._tag === "Exit") return finish({ ok: true, frames: JSON.stringify([frame]) });
        };
      });
    }

    // Only what the popover shows leaves the page: messages, which runs were taken back, and the
    // status of the Bots' own conversations. T3's names and shape stay.
    const pick = (from, keys) => Object.fromEntries(keys.filter((key) => key in from).map((key) => [key, from[key]]));
    const isMessage = (item) => item?.type === "user_message" || item?.type === "assistant_message";
    const message = (item) => ({
      ...pick(item, ["id", "type", "ordinal", "runId", "text", "streaming", "startedAt", "updatedAt", "createdBy", "creationSource", "senderThreadId", "scheduledTaskId", "idleCompaction"]),
      ...(item.linkedSender ? { linkedSender: true } : {}),
      ...(Array.isArray(item.attachments) ? { attachments: item.attachments.map(() => 0) } : {}),
    });
    const run = (value) => pick(value, ["id", "status"]);
    const shell = (thread) => ({
      ...pick(thread, ["id", "status", "activityRunStatus", "latestRunId", "latestRunCompletedAt", "lastVisitedAt", "settledOverride", "settledAt", "lastErrorClass", "modelSelection"]),
      ...(thread.pendingRuntimeRequest ? { pendingRuntimeRequest: {} } : {}),
      ...(thread.latestVisibleMessage ? { latestVisibleMessage: pick(thread.latestVisibleMessage, ["role", "text", "updatedAt"]) } : {}),
    });
    const slim = (state, value) => {
      if (value?.kind === "snapshot" && value.projection) {
        const { visibleTurnItems = [], turnItems = [], runs = [] } = value.projection;
        const items = visibleTurnItems.length ? visibleTurnItems.map((row) => row.item) : turnItems;
        return { kind: "snapshot", hasMoreHistory: value.hasMoreHistory === true, projection: { turnItems: items.filter(isMessage).map(message), runs: runs.map(run) } };
      }
      if (value?.kind === "snapshot") {
        if (!Array.isArray(value.snapshot?.threads) || (value.resolvedRepositoryIdentityRoots !== undefined && !value.snapshot.threads.length)) return null;
        return { kind: "snapshot", snapshot: { threads: value.snapshot.threads.filter((thread) => state.threads.has(thread.id)).map(shell) } };
      }
      if (value?.kind === "thread.updated") return state.threads.has(value.thread?.id) ? { kind: value.kind, thread: shell(value.thread) } : null;
      if (value?.kind === "thread.removed") return state.threads.has(value.threadId) ? pick(value, ["kind", "threadId"]) : null;
      if (value?.kind !== "event") return null;
      const { type, payload } = value.event ?? {};
      if (type === "turn-item.updated") return isMessage(payload) ? { kind: "event", event: { type, payload: message(payload) } } : null;
      return type === "run.created" || type === "run.updated" ? { kind: "event", event: { type, payload: run(payload) } } : null;
    };

    if (number <= links.closedUpTo) return { ok: false, reason: "closed" };
    let state = links.open.get(number);
    if (!state) {
      const socket = connect();
      // `wake` ends a read's wait for news; `halt` ends that and the gathering after it.
      state = { socket, threads: new Set(), waiting: [], news: [], size: 0, reader: 0, over: "", wake: () => {}, halt: () => {}, quiet: false };
      const own = state;
      // "failed" leaves its last news for the next read, no longer than the lease; "closed" leaves nothing.
      own.end = (reason) => {
        if (own.over === "closed" || own.over === reason) return;
        own.over = reason;
        clearTimeout(opening); clearInterval(beat);
        socket.onmessage = socket.onclose = socket.onopen = null;
        socket.close();
        own.waiting = [];
        if (reason === "closed") {
          clearTimeout(own.lease);
          own.news = [];
          links.open.delete(number);
          links.closedUpTo = Math.max(links.closedUpTo, number);
        }
        own.halt();
      };
      const opening = setTimeout(() => own.end("failed"), \(openMilliseconds));
      // A socket that stays silent through a whole beat after a ping is gone.
      const beat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (own.quiet) return own.end("failed");
        own.quiet = true;
        socket.send(JSON.stringify({ _tag: "Ping" }));
      }, 15000);
      socket.onopen = () => { clearTimeout(opening); for (const frame of own.waiting.splice(0)) socket.send(frame); };
      socket.onclose = () => own.end("failed");
      socket.onmessage = (event) => {
        own.quiet = false;
        for (const frame of [JSON.parse(event.data)].flat()) {
          let news = null;
          if (frame._tag === "Chunk") {
            socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
            const values = frame.values.map((value) => slim(own, value)).filter(Boolean);
            if (values.length) news = { _tag: "Chunk", requestId: frame.requestId, values };
          } else if (frame._tag === "Exit") news = frame;
          if (!news) continue;
          const text = JSON.stringify(news);
          own.news.push(text);
          own.size += text.length;
        }
        // Nobody has read for long: start over later rather than hold it all.
        if (own.size > 16000000) { own.news = []; return own.end("failed"); }
        if (own.news.length) own.wake();
      };
      links.open.set(number, own);
    }
    const renew = () => { clearTimeout(state.lease); state.lease = setTimeout(() => state.end("closed"), \(leaseMilliseconds)); };
    if (!state.over) renew();
    state.threads = new Set(JSON.parse(threads));
    for (const frame of outgoing) if (state.socket.readyState === WebSocket.OPEN) state.socket.send(frame); else state.waiting.push(frame);
    const pause = (ms, untilNews) => new Promise((resolve) => {
      const done = () => { clearTimeout(timer); state.wake = state.halt = () => {}; resolve(); };
      const timer = setTimeout(done, ms);
      state.halt = done;
      if (untilNews) state.wake = done;
    });
    // One read at a time: the one before answers with nothing and leaves the news to this one.
    const reader = ++state.reader;
    state.halt();
    if (!state.news.length && !state.over) {
      await pause(\(readMilliseconds), true);
      if (state.news.length && !state.over && reader === state.reader) await pause(\(settleMilliseconds), false);
    }
    if (reader !== state.reader) return { ok: true, frames: "[]" };
    if (state.over === "closed") return { ok: false, reason: "closed" };
    if (!state.over) renew();
    const news = state.news.splice(0);
    state.size = 0;
    if (!news.length && state.over) {
      state.end("closed");
      return { ok: false, reason: "failed" };
    }
    return { ok: true, frames: `[${news.join(",")}]` };
    """

    static func arguments(_ action: Action, link: Int, environment: String? = nil, frames: [String] = [], threads: [String] = []) -> [String: String] {
        func json(_ list: [String]) -> String {
            (try? JSONSerialization.data(withJSONObject: list)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
        }
        return ["action": action.rawValue, "link": String(link), "environment": environment ?? "", "frames": json(frames), "threads": json(threads)]
    }
}

/// What the script answered.
public struct QuickComposeStockReply: Equatable, Sendable {
    public let ok: Bool
    public let reason: String?
    let frames: String

    public init(ok: Bool, reason: String? = nil, frames: String = "[]") {
        self.ok = ok
        self.reason = reason
        self.frames = frames
    }

    /// Nil when the page went away before it answered.
    public init?(_ raw: Any?) {
        guard let body = raw as? [String: Any], let ok = body["ok"] as? Bool else { return nil }
        self.init(ok: ok, reason: body["reason"] as? String, frames: body["frames"] as? String ?? "[]")
    }
}

// MARK: Bot list in the page

/// `GET /api/bots` asked by the page itself, for a gateway address the app does not ask directly. It
/// reads an answer as `GatewayClient` does: a redirect from a signed-in route means the session is
/// gone (Cloudflare Access sends one to its sign-in page), and it is never followed.
public enum QuickComposeBotsRequest: Equatable, Sendable {
    case body(String)
    case signedOut
    case http(Int)

    /// Arguments: `origin` and `limit`. The body leaves the page only when it is this gateway's own answer.
    /// After `limit` milliseconds the request is given up, its body included, as if it had failed.
    public static let script = """
    if (location.origin !== origin) return { redirected: true };
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), limit);
    try {
      const answer = await fetch("/api/bots", { cache: "no-store", redirect: "manual", signal: late.signal });
      const redirected = answer.type === "opaqueredirect" || answer.redirected || (answer.status >= 300 && answer.status < 400) || (answer.url !== "" && new URL(answer.url).origin !== origin);
      return { redirected, status: answer.status, body: !redirected && answer.ok ? await answer.text() : "" };
    } finally {
      clearTimeout(timer);
    }
    """

    static let limitMilliseconds = 6_000

    /// The script's `limit`: never past `deadline`.
    public static func limit(by deadline: ContinuousClock.Instant?, now: ContinuousClock.Instant = .now) -> Int {
        guard let deadline else { return limitMilliseconds }
        return min(limitMilliseconds, max(1, Int((deadline - now) / .milliseconds(1))))
    }

    /// Reads the script's answer; nil or anything unexpected is no answer at all.
    public init(_ raw: Any?) {
        let answer = raw as? [String: Any]
        let status = (answer?["status"] as? NSNumber)?.intValue ?? 0
        if answer?["redirected"] as? Bool == true || (300..<400).contains(status) || status == 401 || status == 403 {
            self = .signedOut
        } else if status == 200, let body = answer?["body"] as? String {
            self = .body(body)
        } else {
            self = .http(status)
        }
    }
}

// MARK: Client

/// What the client needs of the app: the Bot list, and the signed-in page to run its script in.
@MainActor
public protocol QuickComposeStockPage: AnyObject {
    /// Reads `/api/bots` with the page's sign-in, and gives up by `deadline`.
    func stockBots(by deadline: ContinuousClock.Instant?) async -> QuickComposeStockBots
    /// Runs `QuickComposeStockScript.source` with `arguments` plus the page's `origin`, only in the
    /// gateway's own signed-in page: `notReady` when that is not on screen, nil when it was left meanwhile.
    func runStock(_ arguments: [String: String]) async -> QuickComposeStockReply?
    /// Closes a link, whatever state the app is in, and waits for nothing.
    func closeStock(_ arguments: [String: String])
}

public enum QuickComposeStockBots: Equatable, Sendable {
    case bots([QuickComposeStockBot])
    /// 401, 403 or a redirect to a sign-in page.
    case signedOut
    case failed
}

/// Quick compose's chat and sends on a gateway without the page bridge, answering as the bridge does.
/// It holds one socket while the popover watches a chat, one more per send until T3 answers, and none
/// once it is closed.
@MainActor
public final class QuickComposeStockClient {
    private struct Link: Equatable {
        let id: Int
        /// The popover's opening it serves.
        let token: String
        let environmentId: String?
        /// The Bot on screen and the conversation it had when the subscription went out.
        var bot: QuickComposeStockBot
        /// Frames for the next read to send.
        var outgoing: [String] = []
        var requests = 1
    }

    /// What a send belongs to: everything between two calls of `close()`. A send that began in an
    /// earlier one goes nowhere any more.
    public struct Session: Equatable, Sendable {
        fileprivate let number: Int
    }

    private weak var page: QuickComposeStockPage?
    private var link: Link?
    /// The last number given to a link or a send.
    private var links = 0
    /// The sends whose answer is still out.
    private var sends: Set<Int> = []
    private var sessions = 0
    private var bots: [QuickComposeStockBot] = []
    private var feed = QuickComposeStockFeed()
    /// Added to the feed's count, so a version never comes back with another link's chat.
    private var versions = 0
    /// Bumped by every closed chat and new connection: what was asked before it opens nothing after it.
    private var generation = 0

    public init(page: QuickComposeStockPage) { self.page = page }

    /// Whether a socket is open or on its way.
    public var isOpen: Bool { link != nil || !sends.isEmpty }

    /// Taken when the person presses Send, and handed to `send`.
    public var session: Session { Session(number: sessions) }

    /// Answers with the Bot's chat and the statuses once they differ from version `since`, or with
    /// `unchanged` after a quiet while. The first ask of an opening, and the one after a lost
    /// connection, reads the Bot list again, which is also what notices a session that ended.
    ///
    /// From `deadline` on it reads no more and lets the socket go, however much T3 still says: the other
    /// Bots' statuses may keep coming while the chat never does. A read that waits then is its caller's to
    /// end, with `close` (QuickComposeConfirmation).
    public func watch(slug: String, since: String, token: String, by deadline: ContinuousClock.Instant? = nil) async -> QuickComposeWatchReply {
        func isLate() -> Bool { deadline.map { ContinuousClock.now >= $0 } ?? false }
        if isLate() { return .refused(.failed("Threebot did not answer.")) }
        if let refusal = await prepare(slug: slug, token: token, by: deadline) { return refusal }
        guard let id = link?.id else { return .closed }
        // The conversation's first answer can take longer than one read on a slow connection.
        var quiet = 0
        while quiet < 2 {
            if let ready = snapshot(slug: slug, since: since) { return ready }
            guard let page, var current = link, current.id == id else { return .closed }
            if isLate() { break }
            let frames = current.outgoing
            current.outgoing = []
            link = current
            let threads = bots.filter { $0.environmentId == current.environmentId }.compactMap(\.threadId)
            let answer = await page.runStock(QuickComposeStockScript.arguments(.read, link: id, environment: current.environmentId, frames: frames, threads: threads))
            // What a read brought is the link's news even when its own ask was cancelled meanwhile.
            guard link?.id == id else { return .closed }
            guard let answer, answer.ok else {
                closeChat()
                switch answer?.reason {
                case "failed": return .refused(.failed("Threebot did not answer."))
                case "notReady": return .refused(.notReady)
                default: return .closed
                }
            }
            let events = QuickComposeStockEvent.parse(answer.frames)
            for event in events { feed.apply(event) }
            if let broken = feed.broken {
                closeChat()
                return .refused(broken)
            }
            guard !Task.isCancelled, link?.bot.slug == slug else { return .closed }
            if let ready = snapshot(slug: slug, since: since) { return ready }
            if feed.loaded || feed.failed { return .unchanged }
            if events.isEmpty { quiet += 1 }
        }
        closeChat()
        return .refused(.failed("Threebot did not answer."))
    }

    /// Ends every socket at once, the chat's and the sends': the popover closed, the person signed out,
    /// hosting stopped or the server changed. A send still looking up its Bot goes nowhere after this.
    public func close() {
        sessions += 1
        let wasOpen = isOpen
        link = nil
        sends = []
        closeChat()
        if wasOpen { page?.closeStock(QuickComposeStockScript.arguments(.end, link: links)) }
    }

    /// Ends the chat's socket alone: it is lost, or the next one goes elsewhere. A send goes on.
    public func closeChat() {
        generation += 1
        versions += feed.changes + 1
        feed = QuickComposeStockFeed()
        bots = []
        guard let link else { return }
        self.link = nil
        page?.closeStock(QuickComposeStockScript.arguments(.close, link: link.id))
    }

    private static let unconfirmed = QuickComposeOutcome.failed("Threebot did not confirm. Sending again will not send it twice.")
    private static let unroutable = QuickComposeOutcome.failed("This Bot is on a computer Threebot cannot reach.")

    /// Sends `text` as the page's composer would, for as long as `session` lasts. The Bot list is read
    /// first: it notices a session that ended, and names the conversation the Bot has now. `replace`
    /// hears a new id, before it is used, when T3 had refused `messageId` for good.
    public func send(slug: String, text: String, messageId: String, session: Session, replace: (String) -> Void) async -> QuickComposeOutcome {
        guard session == self.session else { return .unsent }
        guard let page else { return .notReady }
        let shells = feed.shells
        let listed = await page.stockBots(by: nil)
        // Closed, signed out or on another server while the list was on its way: that list may be another
        // account's, and the message is not for it.
        guard session == self.session else { return .unsent }
        let bot: QuickComposeStockBot
        switch listed {
        case .signedOut: return .signedOut
        case .failed: return .failed("Threebot is offline. Your message is still here.")
        case .bots(let list):
            guard let found = list.first(where: { $0.slug == slug }) else { return .unknownBot }
            bot = found
        }
        // The Bot moved on to a new conversation: the chat on screen follows it.
        if let link, link.bot.slug == slug, link.bot != bot { closeChat() }
        guard bot.isRoutable else { return Self.unroutable }
        guard let threadId = bot.threadId else { return .failed("This Bot has no conversation yet. Open Threebot to start one.") }
        let words = QuickComposeStockRequest.outgoing(text, ultrathink: shells?[threadId]?.ultrathink == true)
        let first = await dispatch(words, threadId: threadId, environmentId: bot.environmentId, messageId: messageId, session: session)
        guard first.rejected else { return first.outcome }
        guard session == self.session else { return .unsent }
        let next = UUID().uuidString.lowercased()
        replace(next)
        return await dispatch(words, threadId: threadId, environmentId: bot.environmentId, messageId: next, session: session).outcome
    }

    private func dispatch(_ text: String, threadId: String, environmentId: String?, messageId: String, session: Session) async -> (outcome: QuickComposeOutcome, rejected: Bool) {
        // Nothing waits between this check and the page being asked.
        guard session == self.session else { return (.unsent, false) }
        let frame = QuickComposeStockRequest.dispatch(threadId: threadId, text: text, messageId: messageId)
        links += 1
        let number = links
        sends.insert(number)
        defer { sends.remove(number) }
        guard let answer = await page?.runStock(QuickComposeStockScript.arguments(.dispatch, link: number, environment: environmentId, frames: [frame])) else {
            return (Self.unconfirmed, false)
        }
        guard answer.ok else {
            switch answer.reason {
            case "offline": return (.failed("Threebot is offline. Your message is still here."), false)
            case "closed": return (.unsent, false)
            case "notReady": return (.notReady, false)
            default: return (Self.unconfirmed, false)
            }
        }
        guard case .ended(let problem)? = QuickComposeStockEvent.parse(answer.frames).first?.event else { return (Self.unconfirmed, false) }
        guard let problem else { return (.done, false) }
        // T3 may or may not have taken it: the same id sent again finds out, and is never delivered twice.
        guard !problem.interrupted else { return (Self.unconfirmed, false) }
        // The same reading of a refusal as the bridge's own.
        return (QuickComposeOutcome.parse(["ok": false, "reason": "failed", "message": problem.message]), problem.previouslyRejected)
    }

    /// Has the link stream `slug`'s conversation: the open one when it reaches that machine, else a
    /// new one. Returns why not.
    private func prepare(slug: String, token: String, by deadline: ContinuousClock.Instant?) async -> QuickComposeWatchReply? {
        if let link, link.token == token, let bot = bots.first(where: { $0.slug == slug }), bot.environmentId == link.environmentId {
            if link.bot != bot { follow(bot) }
            return nil
        }
        closeChat()
        let mine = generation
        guard let page else { return .closed }
        let fetched = await page.stockBots(by: deadline)
        // Closed, or asked for another Bot, while the list was on its way.
        guard mine == generation, !Task.isCancelled else { return .closed }
        switch fetched {
        case .signedOut: return .refused(.signedOut)
        case .failed: return .refused(.failed("Threebot did not answer."))
        case .bots(let list):
            guard let bot = list.first(where: { $0.slug == slug }) else { return .refused(.unknownBot) }
            guard bot.isRoutable else { return .refused(Self.unroutable) }
            bots = list
            links += 1
            link = Link(id: links, token: token, environmentId: bot.environmentId, bot: bot, outgoing: [QuickComposeStockRequest.shell(id: QuickComposeStockFeed.shellRequest)])
            follow(bot)
            return nil
        }
    }

    /// Swaps the conversation on the open link; the statuses keep streaming.
    private func follow(_ bot: QuickComposeStockBot) {
        guard var next = link else { return }
        if let old = feed.threadRequest { next.outgoing.append(QuickComposeStockRequest.interrupt(id: old)) }
        var request: String?
        if let threadId = bot.threadId {
            next.requests += 1
            let id = String(next.requests)
            next.outgoing.append(QuickComposeStockRequest.thread(id: id, threadId: threadId))
            request = id
        }
        next.bot = bot
        link = next
        feed.follow(request: request)
    }

    /// The chat as it is now, once there is one and it is not the version asked about.
    private func snapshot(slug: String, since: String) -> QuickComposeWatchReply? {
        guard let link, feed.loaded || feed.failed else { return nil }
        let version = "s\(versions + feed.changes)"
        guard version != since else { return nil }
        return .snapshot(feed.history(slug: slug, version: version), presence: feed.presence(of: bots, on: link.environmentId))
    }
}

// MARK: Confirmation

/// Asks how a few Bots are while the popover is closed: one round, over the page's own connection, or on a
/// server without the bridge over one socket. Whatever happens it is over within `limit`, with its token,
/// socket and timer gone. What it did not learn stays unknown.
@MainActor
public final class QuickComposeConfirmation {
    public nonisolated static let limit = Duration.seconds(8)

    /// Asks the page's bridge: slug, version, token.
    public typealias Ask = (String, String, String) async -> QuickComposeWatchReply

    private let limit: Duration
    private let stock: QuickComposeStockClient
    private let ask: Ask
    private let letGo: (String) -> Void
    private var pending: Set<String> = []
    /// The Bots this round learned all about.
    private var known: Set<String> = []
    /// The round's own, nil when none runs: what comes for another one is not for this.
    private var token: String?
    private var task: Task<Void, Never>?
    private var timer: Task<Void, Never>?

    /// Takes a Bot's chat and the statuses. Returns whether that says all there is to know about it.
    public var onSnapshot: ((QuickComposeHistory, [String: QuickComposePresence]?) -> Bool)?
    public var onSignedOut: (() -> Void)?
    /// The Bots a round learned all about, as it ends, on time or not. It says nothing of the others.
    public var onSettled: ((Set<String>) -> Void)?

    public init(stock: QuickComposeStockClient, limit: Duration = QuickComposeConfirmation.limit, ask: @escaping Ask, letGo: @escaping (String) -> Void) {
        self.stock = stock
        self.limit = limit
        self.ask = ask
        self.letGo = letGo
    }

    deinit {
        task?.cancel()
        timer?.cancel()
    }

    public var isRunning: Bool { token != nil }

    /// Bots asked for during a round join it, within its time.
    public func start(_ slugs: Set<String>, token next: () -> String) {
        pending.formUnion(slugs)
        guard token == nil, !pending.isEmpty else { return }
        let token = next(), deadline = ContinuousClock.now + limit
        self.token = token
        // Ends a read or a page that never answers, too.
        timer = Task { [weak self] in
            try? await Task.sleep(until: deadline, clock: .continuous)
            guard !Task.isCancelled else { return }
            self?.finish()
        }
        task = Task { [weak self, stock, ask] in
            while self?.token == token, ContinuousClock.now < deadline, let slug = self?.pending.popFirst() {
                self?.known.remove(slug)
                var isKnown = false, since = ""
                // The first answers may come before the chat, its newest reply or the statuses are there.
                for _ in 0..<3 where !isKnown {
                    var reply = await ask(slug, since, token)
                    // Over meanwhile: no socket opens after that.
                    guard self?.token == token else { return }
                    if reply == .refused(.unsupported) {
                        reply = await stock.watch(slug: slug, since: since, token: token, by: deadline)
                        guard self?.token == token else { return }
                    }
                    if reply == .refused(.signedOut) {
                        self?.stop()
                        self?.onSignedOut?()
                        return
                    }
                    guard case .snapshot(let history, let presence) = reply else { break }
                    isKnown = self?.onSnapshot?(history, presence) ?? false
                    guard self?.token == token else { return }
                    since = history.version
                }
                if isKnown { self?.known.insert(slug) }
            }
            guard self?.token == token else { return }
            self?.finish()
        }
    }

    private func finish() {
        // One asked for again meanwhile is not known any more.
        let settled = known.subtracting(pending)
        stop()
        if !settled.isEmpty { onSettled?(settled) }
    }

    /// Ends the round at once: the popover opens, somebody signed out, or its time is up.
    public func stop() {
        pending = []
        known = []
        guard let token else { return }
        self.token = nil
        task?.cancel()
        task = nil
        timer?.cancel()
        timer = nil
        stock.close()
        letGo(token)
    }
}
