import Foundation

/// The menu bar quick compose rules with no UI: the global shortcut, which Bot is picked, what a
/// draft may send, what the page answered, and the state that belongs to one gateway only.

// MARK: Shortcut

/// A global shortcut as Carbon's `RegisterEventHotKey` takes it: a virtual key code and Carbon
/// modifier bits. Only keys in `keys` can be made, so every stored value parses back the same.
public struct QuickComposeHotKey: Hashable, Sendable {
    // Carbon's modifier bits (HIToolbox Events.h), kept here so the rules need no Carbon import.
    public static let command: UInt32 = 0x0100
    public static let shift: UInt32 = 0x0200
    public static let option: UInt32 = 0x0800
    public static let control: UInt32 = 0x1000
    static let allModifiers: UInt32 = command | shift | option | control

    /// Virtual key codes (HIToolbox kVK_*) with their storage and display names.
    static let keys: [(code: UInt32, name: String, display: String)] = [
        (49, "space", "Space"), (47, "period", "."), (44, "slash", "/"),
        (0, "a", "A"), (11, "b", "B"), (8, "c", "C"), (2, "d", "D"), (14, "e", "E"), (3, "f", "F"),
        (5, "g", "G"), (4, "h", "H"), (34, "i", "I"), (38, "j", "J"), (40, "k", "K"), (37, "l", "L"),
        (46, "m", "M"), (45, "n", "N"), (31, "o", "O"), (35, "p", "P"), (12, "q", "Q"), (15, "r", "R"),
        (1, "s", "S"), (17, "t", "T"), (32, "u", "U"), (9, "v", "V"), (13, "w", "W"), (7, "x", "X"),
        (16, "y", "Y"), (6, "z", "Z"),
    ]
    /// Storage names and display glyphs in Apple's menu order: Control, Option, Shift, Command.
    static let modifierNames: [(bit: UInt32, name: String, glyph: String)] = [
        (control, "control", "\u{2303}"), (option, "option", "\u{2325}"),
        (shift, "shift", "\u{21E7}"), (command, "command", "\u{2318}"),
    ]

    public let keyCode: UInt32
    public let modifiers: UInt32

    /// Nil for a key the app can't name or a modifier bit outside the four above, or with none.
    public init?(keyCode: UInt32, modifiers: UInt32) {
        guard Self.keys.contains(where: { $0.code == keyCode }), modifiers != 0,
              modifiers & ~Self.allModifiers == 0 else { return nil }
        self.keyCode = keyCode
        self.modifiers = modifiers
    }

    /// Control-Shift-Space: unassigned in a stock macOS, and allowed by macOS 15, which refuses
    /// global shortcuts whose only modifiers are Option or Option-Shift. Control-Option-Space is
    /// avoided: macOS uses it for the next input source, and Control-Option is VoiceOver's key pair.
    public static let standard = QuickComposeHotKey(keyCode: 49, modifiers: control | shift)!

    /// The choices the status item's menu offers, none with VoiceOver's Control-Option.
    public static let presets: [QuickComposeHotKey] = [
        standard,
        QuickComposeHotKey(keyCode: 49, modifiers: shift | command)!,
        QuickComposeHotKey(keyCode: 17, modifiers: control | shift)!,
    ]

    /// Whether macOS lets an app without Accessibility access register it: Control or Command must
    /// be part of it (macOS 15 refuses Option and Option-Shift alone, and a bare key is never global).
    public var isAllowedGlobally: Bool { modifiers & (Self.control | Self.command) != 0 }

    /// `control+option+space`: what UserDefaults keeps.
    public var storageValue: String {
        let parts = Self.modifierNames.filter { modifiers & $0.bit != 0 }.map(\.name)
        let key = Self.keys.first { $0.code == keyCode }?.name ?? ""
        return (parts + [key]).joined(separator: "+")
    }

    /// `⌃⇧Space`, as macOS menus show shortcuts.
    public var displayName: String {
        let glyphs = Self.modifierNames.filter { modifiers & $0.bit != 0 }.map(\.glyph).joined()
        return glyphs + (Self.keys.first { $0.code == keyCode }?.display ?? "")
    }

    /// Reads `storageValue` back. Case and spaces around parts are ignored; a repeated or unknown
    /// part, a missing key or a missing modifier is nil.
    public static func parse(_ value: String) -> QuickComposeHotKey? {
        let parts = value.lowercased().split(separator: "+", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard parts.count >= 2, let keyName = parts.last,
              let key = keys.first(where: { $0.name == keyName }) else { return nil }
        var modifiers: UInt32 = 0
        for part in parts.dropLast() {
            guard let modifier = modifierNames.first(where: { $0.name == part }),
                  modifiers & modifier.bit == 0 else { return nil }
            modifiers |= modifier.bit
        }
        return QuickComposeHotKey(keyCode: key.code, modifiers: modifiers)
    }
}

/// What the person chose for the shortcut, as UserDefaults keeps it.
public enum QuickComposeShortcutSetting {
    public static let defaultsKey = "quickComposeShortcut"
    public static let off = "off"

    /// Nil means the shortcut is off. Nothing stored, or a value an older or newer build wrote
    /// that this one can't read, falls back to the standard shortcut rather than silently losing it.
    public static func resolve(stored: String?) -> QuickComposeHotKey? {
        guard let stored else { return .standard }
        if stored == off { return nil }
        guard let parsed = QuickComposeHotKey.parse(stored), parsed.isAllowedGlobally else { return .standard }
        return parsed
    }

    public static func storedValue(for shortcut: QuickComposeHotKey?) -> String {
        shortcut?.storageValue ?? off
    }

    /// The popover's one line hint, e.g. `⌃⇧Space opens this from anywhere`.
    public static func hint(for shortcut: QuickComposeHotKey) -> String {
        hintText(displayName: shortcut.displayName)
    }

    /// The same hint for a shortcut already spelled out, as the popover shows it.
    public static func hintText(displayName: String) -> String {
        "\(displayName) opens this from anywhere"
    }
}

// MARK: Draft

public enum QuickComposeMessage {
    /// A generous ceiling for a quick note; longer text belongs in the full composer. Counted in
    /// UTF-16 code units, as the page's `text.length` counts it, so an emoji counts the same on both sides.
    public static let maxCharacters = 32_000

    public enum Check: Equatable, Sendable {
        case ready(String)
        case empty
        case tooLong(Int)
    }

    /// The text to send: line endings made LF and the ends trimmed; inner blank lines stay.
    public static func check(_ draft: String) -> Check {
        let text = draft.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return .empty }
        let length = text.utf16.count
        if length > maxCharacters { return .tooLong(length) }
        return .ready(text)
    }
}

// MARK: Bots

/// A Bot as the switcher shows it. As in Threebot's sidebar, the main Bot stands first with a star,
/// then the pinned Bots, then the rest.
public struct QuickComposeBot: Hashable, Sendable, Identifiable {
    public let slug: String
    public let name: String
    public let pinned: Bool
    /// The gateway's main Bot (`primary` in `/api/bots`).
    public let primary: Bool
    /// Its avatar's shape and color.
    public let look: QuickComposeLook

    public var id: String { slug }

    /// Where a Bot stands in the strip, front to back. The main Bot leads whether it is pinned or not.
    public enum Tier: Int, Sendable { case main, pinned, regular }

    public var tier: Tier { primary ? .main : pinned ? .pinned : .regular }

    public init(slug: String, name: String, pinned: Bool = false, primary: Bool = false, look: QuickComposeLook = QuickComposeLook()) {
        self.slug = slug
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.name = trimmed.isEmpty ? slug : trimmed
        self.pinned = pinned
        self.primary = primary
        self.look = look
    }

    /// The strip's order: the main Bot, then the pinned Bots, then the rest, each group in the order
    /// the gateway listed it. A slug listed twice keeps its first entry. Of the rest those in `front` come
    /// first.
    public static func ordered(_ bots: [QuickComposeBot], front: Set<String> = []) -> [QuickComposeBot] {
        var seen = Set<String>()
        let unique = bots.filter { seen.insert($0.slug).inserted }
        func place(_ bot: QuickComposeBot) -> Int { bot.tier.rawValue * 2 + (bot.tier == .regular && !front.contains(bot.slug) ? 1 : 0) }
        return unique.enumerated()
            .sorted { (place($0.element), $0.offset) < (place($1.element), $1.offset) }
            .map(\.element)
    }

    /// The switcher's titles, in order: the name, or `Name (slug)` when another listed Bot shows
    /// the same name (ignoring case), so two Bots never look alike. The strip still picks by slug.
    public static func menuTitles(_ bots: [QuickComposeBot]) -> [String] {
        var counts: [String: Int] = [:]
        for bot in bots { counts[bot.name.lowercased(), default: 0] += 1 }
        return bots.map { counts[$0.name.lowercased(), default: 0] > 1 ? "\($0.name) (\($0.slug))" : $0.name }
    }
}

public enum QuickComposeSelection {
    /// Where the popover opens: the first pinned Bot, else the main Bot, else the first one.
    public static func preferred(_ bots: [QuickComposeBot]) -> String? {
        (bots.first { $0.pinned } ?? bots.first { $0.primary } ?? bots.first)?.slug
    }

    /// A Bot the person picked stays picked while it is listed. Otherwise the selection follows
    /// `preferred`, so pinning another Bot moves where the popover opens. Nil only with no Bots.
    public static func resolve(current: String?, explicit: Bool, bots: [QuickComposeBot]) -> String? {
        if explicit, let current, bots.contains(where: { $0.slug == current }) { return current }
        return preferred(bots)
    }
}

// MARK: Presence

/// A Bot's live state as the page's `botStatus` names it, for the switcher's dots.
public enum QuickComposeActivity: String, Sendable, CaseIterable {
    case idle, working, waiting, failed, unread, new, done

    /// Anything this build doesn't know reads as idle, so a newer page never paints a false alarm.
    public init(status: String) {
        self = QuickComposeActivity(rawValue: status) ?? .idle
    }

    /// Working on a reply: the pulse, and the typing dots under the chat.
    public var isBusy: Bool { self == .working }
    /// Waiting for the person (an approval or a question).
    public var needsYou: Bool { self == .waiting }
    public var isUnread: Bool { self == .unread }

    /// The few words beside the chat button, nil when there is nothing to say.
    public var caption: String? {
        switch self {
        case .working: return "Working"
        case .waiting: return "Needs you"
        case .failed: return "Last run failed"
        case .unread: return "New reply"
        case .idle, .new, .done: return nil
        }
    }
}

/// A fill color the page sent as `#rgb` or `#rrggbb`, in 0...1 components.
public struct QuickComposeColor: Hashable, Sendable {
    public let red: Double
    public let green: Double
    public let blue: Double

    public init(red: Double, green: Double, blue: Double) {
        self.red = red
        self.green = green
        self.blue = blue
    }

    public static func parse(_ value: String) -> QuickComposeColor? {
        var hex = value.trimmingCharacters(in: .whitespaces).lowercased()
        guard hex.hasPrefix("#") else { return nil }
        hex.removeFirst()
        if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
        guard hex.count == 6, hex.allSatisfy(\.isHexDigit), let number = UInt32(hex, radix: 16) else { return nil }
        return QuickComposeColor(red: Double((number >> 16) & 0xFF) / 255, green: Double((number >> 8) & 0xFF) / 255, blue: Double(number & 0xFF) / 255)
    }

    /// The same placeholder color for the same Bot on every launch, when the page sent none.
    public static func placeholder(seed: String) -> QuickComposeColor {
        let palette: [QuickComposeColor] = [
            QuickComposeColor(red: 0.04, green: 0.52, blue: 1.0), QuickComposeColor(red: 0.69, green: 0.32, blue: 0.87),
            QuickComposeColor(red: 1.0, green: 0.18, blue: 0.33), QuickComposeColor(red: 1.0, green: 0.58, blue: 0.0),
            QuickComposeColor(red: 0.19, green: 0.69, blue: 0.78), QuickComposeColor(red: 0.2, green: 0.78, blue: 0.35),
            QuickComposeColor(red: 0.35, green: 0.34, blue: 0.84),
        ]
        let hash = seed.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 9973 }
        return palette[hash % palette.count]
    }
}

public struct QuickComposePresence: Equatable, Sendable {
    public let activity: QuickComposeActivity
    public let color: QuickComposeColor?

    public init(activity: QuickComposeActivity, color: QuickComposeColor? = nil) {
        self.activity = activity
        self.color = color
    }
}

// MARK: Chat history

/// One bubble in the popover's chat.
public struct QuickComposeChatMessage: Hashable, Sendable, Identifiable {
    public enum Role: String, Sendable { case user, bot }

    public let id: String
    public let role: Role
    public let text: String
    public let at: Date?
    public let streaming: Bool
    public let attachments: Int

    public init(id: String, role: Role, text: String, at: Date? = nil, streaming: Bool = false, attachments: Int = 0) {
        self.id = id
        self.role = role
        self.text = text
        self.at = at
        self.streaming = streaming
        self.attachments = attachments
    }
}

/// A Bot's recent chat as the page last sent it.
public struct QuickComposeHistory: Equatable, Sendable {
    /// The newest messages kept, the same window the page sends (QUICK_COMPOSE_HISTORY_LIMIT).
    public static let maxMessages = 40
    /// The most text one bubble keeps (QUICK_COMPOSE_HISTORY_TEXT); the full chat has the rest.
    public static let maxText = 4_000

    public let slug: String
    public let version: String
    /// The page has the conversation; false while it is still streaming in.
    public let loaded: Bool
    public let failed: Bool
    /// Older messages exist than the ones here.
    public let more: Bool
    /// The page reaches its gateway. Nil when omitted by the sender; false keeps the offline banner.
    public let online: Bool?
    public let messages: [QuickComposeChatMessage]

    public init(slug: String, version: String, loaded: Bool, failed: Bool = false, more: Bool = false, online: Bool? = true, messages: [QuickComposeChatMessage]) {
        self.slug = slug
        self.version = version
        self.loaded = loaded
        self.failed = failed
        self.more = more
        self.online = online
        self.messages = messages
    }

    public enum Phase: Equatable, Sendable { case loading, empty, ready, failed }

    /// What the chat area shows. Messages already here win over a late failure or a reload.
    public var phase: Phase {
        if !messages.isEmpty { return .ready }
        if failed { return .failed }
        return loaded ? .empty : .loading
    }

    /// How this history differs from the one shown before it, for the scroll rules.
    public enum Change: Equatable, Sendable {
        case none
        /// Another Bot, or the first history shown.
        case reset
        /// New messages at the end.
        case appended(count: Int)
        /// The same messages with new text (a streaming reply) or older ones dropped.
        case updated
    }

    public func change(from old: QuickComposeHistory?) -> Change {
        guard let old, old.slug == slug else { return .reset }
        if old.messages == messages { return .none }
        let known = Set(old.messages.map(\.id))
        let added = messages.reversed().prefix { !known.contains($0.id) }
        if added.isEmpty { return .updated }
        return .appended(count: added.count)
    }

    private static let isoFull: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let isoPlain = ISO8601DateFormatter()

    static func date(_ value: Any?) -> Date? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return isoFull.date(from: text) ?? isoPlain.date(from: text)
    }

    static func clip(_ text: String) -> String {
        guard text.utf16.count > maxText else { return text }
        // Back to the last whole character that fits, or the last whole scalar when one character is
        // longer than that, so the cut never lands inside a surrogate pair.
        let limit = text.utf16.index(text.startIndex, offsetBy: maxText - 1)
        var end = limit
        while end > text.startIndex, String.Index(end, within: text) == nil { end = text.utf16.index(before: end) }
        if end == text.startIndex {
            end = limit
            while String.Index(end, within: text.unicodeScalars) == nil { end = text.utf16.index(before: end) }
        }
        return text[..<end].trimmingCharacters(in: .whitespacesAndNewlines) + "\u{2026}"
    }

    /// Reads the page's message list: malformed entries and repeated ids are dropped, text is
    /// clipped, and only the newest `maxMessages` stay (`more` then says older ones exist).
    public static func parseMessages(_ raw: Any?) -> (messages: [QuickComposeChatMessage], dropped: Bool) {
        guard let list = raw as? [Any] else { return ([], false) }
        var seen = Set<String>()
        var out: [QuickComposeChatMessage] = []
        for entry in list {
            guard let body = entry as? [String: Any], let id = body["id"] as? String, !id.isEmpty, id.count <= 200,
                  let role = (body["role"] as? String).flatMap(QuickComposeChatMessage.Role.init(rawValue:)),
                  seen.insert(id).inserted else { continue }
            let text = clip(((body["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
            let attachments = min(max((body["attachments"] as? NSNumber)?.intValue ?? 0, 0), 99)
            if text.isEmpty && attachments == 0 { continue }
            out.append(QuickComposeChatMessage(id: id, role: role, text: text, at: date(body["at"]),
                                               streaming: role == .bot && (body["streaming"] as? Bool) == true, attachments: attachments))
        }
        let dropped = out.count > maxMessages
        return (dropped ? Array(out.suffix(maxMessages)) : out, dropped)
    }
}

// MARK: Scrolling

/// Whether the chat follows its newest message. Opening and sending always go to the bottom, and so
/// does switching to a Bot unless the person left its chat scrolled up (QuickComposeState). A reply
/// that arrives while the person reads older messages leaves them where they are and counts as unseen
/// until they come back down.
///
/// Only the person's own scrolling stops following (their wheel or trackpad, or QuickComposeViewport's
/// reading of any other way), never the app's: content growing under a streaming reply moves the bottom
/// out of view too, so that alone says nothing. Coming back to
/// the bottom (it comes into view, or they scroll down while it is in view) follows again.
public struct QuickComposeScroll: Equatable, Sendable {
    public private(set) var following = true
    public private(set) var unseen = 0
    /// The newest message is in view.
    public private(set) var bottomVisible = true

    public init() {}

    public enum Event: Equatable, Sendable {
        case opened
        case sent
        /// The person scrolled with the wheel, trackpad, scroll bar or keyboard; `towardOlder` when upward.
        case userScrolled(towardOlder: Bool)
        /// The bottom of the chat came into view or left it, for whatever reason.
        case bottom(visible: Bool)
        /// Typing dots appeared below the newest reply without a new message yet.
        case typingAppeared
        case history(QuickComposeHistory.Change)
    }

    /// Takes an event. Returns true when the chat should scroll to its newest message.
    @discardableResult
    public mutating func handle(_ event: Event) -> Bool {
        switch event {
        case .opened, .sent:
            following = true
            unseen = 0
            return true
        case .userScrolled(let towardOlder):
            if towardOlder {
                following = false
            } else if bottomVisible {
                following = true
                unseen = 0
            }
            return false
        case .bottom(let visible):
            bottomVisible = visible
            // Reaching the bottom follows again; leaving it is left to the person's own scrolling.
            if visible {
                following = true
                unseen = 0
            }
            return false
        case .typingAppeared:
            return following
        case .history(.none):
            return false
        case .history(.reset):
            following = true
            unseen = 0
            return true
        case .history(.updated):
            return following
        case .history(.appended(let count)):
            // The person's own words too: only a send from here (`sent`) goes to the bottom, and these
            // may come from their phone or the main window.
            if following {
                unseen = 0
                return true
            }
            unseen += count
            return false
        }
    }
}

/// The part of the chat in view. The wheel and trackpad report themselves; a dragged scroll bar, a click
/// in its track, keys and assistive apps only move this.
public struct QuickComposeViewport: Equatable, Sendable {
    /// The list's padding under its bottom marker: further up than this, the newest message's end is out.
    public static let bottomPadding = 12.0

    /// From the content's top to the first line in view.
    public let top: Double
    public let height: Double
    public let content: Double

    public init(top: Double, height: Double, content: Double) {
        self.top = top
        self.height = height
        self.content = content
    }

    /// From a scroll view's own numbers: what its clip view shows, from `minY` to `maxY` in the content's
    /// coordinates, whose y goes down in a `flipped` one and up in any other, and the insets around the
    /// content. The insets scroll along with it, so they count as a part of it.
    public init(minY: Double, maxY: Double, content: Double, flipped: Bool, insetTop: Double = 0, insetBottom: Double = 0) {
        self.init(top: (flipped ? minY : content - maxY) + insetTop, height: maxY - minY, content: content + insetTop + insetBottom)
    }

    /// Off by this much is still there: layout rounds.
    static let tolerance = 2.0

    /// There is nothing further up: at the top, or bouncing past it, or all of the content in view.
    public var isAtTop: Bool { top <= Self.tolerance || content <= height + Self.tolerance }

    /// The end is in view however it is scrolled, so scrolling up never leaves it.
    public var alwaysShowsEnd: Bool { content - height <= Self.bottomPadding + 1 }

    /// There is nothing newer further down: at the bottom, or bouncing past it, or the end always in view. The
    /// app's own way to the newest message stops at its marker, with the padding under it still below.
    public var isAtBottom: Bool { showsEnd || alwaysShowsEnd }

    /// What is left below, 0 also while it bounces past the end.
    var below: Double { max(content - height - top, 0) }

    /// The bottom marker is in view.
    var showsEnd: Bool { below <= Self.bottomPadding + 1 }

    /// The person's scrolling that brought the chat here from `last`, nil when it may have been the app's.
    /// `live` is while AppKit tracks a gesture or a held scroll bar, which only a person does. Otherwise
    /// it is told by the direction: the app takes a chat that follows only toward its newest message, and
    /// one that grew, or got less room, was not scrolled. A chat that does not follow is put back by the
    /// app wherever it was left, so there only `live` counts.
    public func scrolled(from last: QuickComposeViewport?, live: Bool, following: Bool) -> QuickComposeScroll.Event? {
        guard let last, top != last.top else { return nil }
        let older = top < last.top
        // A short chat only bounces.
        if older, alwaysShowsEnd { return nil }
        // Nor does one that comes back from a bounce past its end leave it, though rounding may stop it just short.
        let bounced = last.top > last.content - last.height
        if live { return older && below <= (bounced ? Self.tolerance : 0) ? nil : .userScrolled(towardOlder: older) }
        guard following, older, last.top - top > 0.5, !showsEnd,
              abs(content - last.content) < 0.5, abs(height - last.height) < 0.5 else { return nil }
        return .userScrolled(towardOlder: true)
    }
}

// MARK: Page answer

/// What the web page's quick compose bridge answered.
public enum QuickComposeOutcome: Equatable, Sendable {
    case done
    /// The page had no connection and queued it in its outbox, under the same id: it goes out when
    /// Threebot reconnects. Not delivered yet, and not to be sent again.
    case queued
    /// The page is not signed in (a Threebot password or Cloudflare Access sign-in is due).
    case signedOut
    /// The page doesn't know that Bot (deleted, or the list is out of date).
    case unknownBot
    /// The page has no quick compose bridge: a gateway older than this app.
    case unsupported
    /// No Threebot page to ask: still loading, on a sign-in page, or hosting stopped.
    case notReady
    case failed(String)

    static let maxReasonLength = 160
    /// The message never left, so the draft is all there is of it.
    static let unsent = QuickComposeOutcome.failed("Not sent. Your message is still here.")

    /// Reads `{ ok: true }` or `{ ok: false, reason, message? }`. Anything else counts as a failure.
    public static func parse(_ reply: Any?) -> QuickComposeOutcome {
        guard let body = reply as? [String: Any] else { return .failed("Threebot did not answer.") }
        if body["ok"] as? Bool == true { return body["queued"] as? Bool == true ? .queued : .done }
        switch body["reason"] as? String {
        case "signedOut": return .signedOut
        case "unknownBot": return .unknownBot
        case "unsupported": return .unsupported
        case "notReady": return .notReady
        // The popover closed, or the page was left, before T3 had taken it.
        case "closed": return unsent
        default:
            let message = (body["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .failed(message.isEmpty ? "Could not send." : String(message.prefix(maxReasonLength)))
        }
    }

    /// The page's answer, given whether it was still loading. A page starting up has not set up its
    /// bridge yet, which says nothing about its version: it is asked again, and nothing else is tried.
    public func whileLoading(_ loading: Bool) -> QuickComposeOutcome {
        loading && self == .unsupported ? .notReady : self
    }

    /// The popover's status line after a send.
    public func sendStatus(botName: String) -> String {
        switch self {
        case .done: return "Sent to \(botName)"
        case .queued: return "Queued for \(botName). It sends when Threebot reconnects."
        case .signedOut: return "Sign in to send"
        case .unknownBot: return "\(botName) is no longer on this server"
        case .unsupported: return "Update Threebot on this server to send from here"
        case .notReady: return "Threebot is still loading"
        case .failed(let reason): return reason
        }
    }

    /// Whether the status line offers to open the main window (to sign in, or finish there).
    public var needsApp: Bool {
        switch self {
        case .done, .queued, .failed: return false
        case .signedOut, .unknownBot, .unsupported, .notReady: return true
        }
    }
}

// MARK: Notice

/// The line about a send, or about what is in the way.
public struct QuickComposeNotice: Equatable, Sendable {
    public enum Tone: Equatable, Sendable {
        /// Sent; goes away by itself.
        case success
        /// Waiting in the page's outbox until Threebot reconnects.
        case queued
        /// Something to act on, often with a button.
        case problem
    }

    /// What its button does, by its title.
    public enum Action: String, Equatable, Sendable {
        case openApp = "Open Threebot"
        case chooseServer = "Choose Server"
    }

    public let text: String
    public let action: Action?
    public let tone: Tone

    public init(text: String, action: Action? = nil, tone: Tone = .problem) {
        self.text = text
        self.action = action
        self.tone = tone
    }

    /// What is left of `current` as a message goes out, or once the draft changed: an earlier failure is
    /// about neither. A message still queued stays so.
    public static func withoutProblem(_ current: QuickComposeNotice?) -> QuickComposeNotice? {
        current?.tone == .problem ? nil : current
    }

    /// The line after a send, whoever carried it (the page's bridge or T3). A delivered message says so in
    /// the chat; the line does only when `showsInChat` is false.
    public static func after(_ outcome: QuickComposeOutcome, botName: String, showsInChat: Bool, current: QuickComposeNotice?) -> QuickComposeNotice? {
        switch outcome {
        case .done: return showsInChat ? withoutProblem(current) : QuickComposeNotice(text: outcome.sendStatus(botName: botName), tone: .success)
        // Not delivered yet: the line stays until something else replaces it.
        case .queued: return QuickComposeNotice(text: outcome.sendStatus(botName: botName), tone: .queued)
        default: return QuickComposeNotice(text: outcome.sendStatus(botName: botName), action: outcome.needsApp ? .openApp : nil)
        }
    }
}

/// What a chat has drawn at its end.
public struct QuickComposeEnd: Equatable, Sendable {
    public let slug: String
    /// The newest message it has laid out, which may be older than the newest one known.
    public let newest: String?
    /// The bottom marker right after it is in view.
    public let inView: Bool

    public init(slug: String, newest: String?, inView: Bool) {
        self.slug = slug
        self.newest = newest
        self.inView = inView
    }
}

// MARK: State

/// Everything the popover holds for one gateway. A different gateway (Choose Server) or none
/// (Stop Hosting) drops the Bot list, the selection, the drafts, the chat histories, the presence
/// and the status, and any answer that was in flight for the old gateway is refused when it lands.
public struct QuickComposeState: Equatable, Sendable {
    /// Ties an async load or send to the gateway and load it started on.
    public struct Ticket: Equatable, Sendable {
        public let epoch: UInt64
        public let load: UInt64
    }

    public private(set) var origin: String?
    /// Bumped whenever the gateway changes or the state is reset.
    public private(set) var epoch: UInt64 = 0
    private var loads: UInt64 = 0
    public private(set) var bots: [QuickComposeBot] = []
    /// The Bots as the gateway listed them.
    private var listed: [QuickComposeBot] = []
    /// More Bots than the row has room for: those that wait for the person come before the quiet ones.
    private var crowded = false
    /// Who waited when the row was arranged. It stays so while the popover is open: a Bot that was read, or
    /// that has something new, keeps its place, so the keys and the pointer find everyone where they were.
    private var front: Set<String> = []
    /// Until when the first answer about the Bots may still arrange the row that just came on screen. Nil
    /// once it did, or once the person picked a Bot.
    private var arrangesUntil: ContinuousClock.Instant?
    static let arrangeGrace = Duration.seconds(2)

    public private(set) var selected: String?
    /// The person picked `selected` themselves, this session; a list refresh keeps it then.
    public private(set) var explicitSelection = false
    /// Each Bot's unsent draft, so switching Bots never loses one.
    public private(set) var drafts: [String: String] = [:]
    /// The recent chat of each Bot shown on this gateway, newest answer kept.
    public private(set) var histories: [String: QuickComposeHistory] = [:]
    public private(set) var presence: [String: QuickComposePresence] = [:]
    /// Whether the selected Bot's chat follows its newest message.
    public private(set) var scroll = QuickComposeScroll()
    /// Where the selected Bot's chat opens when the person had left it scrolled up; nil opens at the
    /// newest message.
    public private(set) var arrival: QuickComposePlace?
    /// The other Bots' chats the person left scrolled up, until the popover opens again.
    private var places: [String: LeftOff] = [:]

    private struct LeftOff: Equatable, Sendable {
        let scroll: QuickComposeScroll
        let place: QuickComposePlace
    }

    /// Whether the chat is open under the Bots, and what came while it was not.
    public private(set) var drawer = QuickComposeDrawer()
    /// Each Bot's newest reply that was in view in an open chat. The page may go on calling it unread.
    private var read: [String: String] = [:]
    /// The other Bots' `drawer.unseen`, until the popover opens again.
    private var missed: [String: Int] = [:]

    /// The page says the chosen Bot has a reply nobody has looked at, and it was not read here either.
    public var selectedUnread: Bool {
        guard let selected, isUnread(selected) else { return false }
        return !isRead(selected)
    }

    /// The Bots whose unread reply was read here. The page goes on calling each of them unread, until its
    /// status says something else or a newer reply comes.
    public private(set) var readHere: Set<String> = []

    /// The Bot that finished a reply while it was the one chosen in the window and nobody could see that:
    /// the page does not call it unread (QuickComposeUnread.missed).
    public private(set) var missedInWindow: String?

    private func isUnread(_ slug: String) -> Bool {
        switch presence[slug]?.activity {
        case .unread: return true
        case .idle, .done: return slug == missedInWindow
        default: return false
        }
    }

    /// Every Bot's status as the person knows it: `presence`, with nothing new for the Bots read here and
    /// a new reply for the one missed in the window. A reply just announced to somebody at the end of that
    /// very chat gets no dot for the moment until it is there.
    public var statuses: [String: QuickComposePresence] {
        var statuses = presence
        for slug in readHere.union(announced.keys).union(missedInWindow.map { [$0] } ?? []) where isUnread(slug) {
            let seen = readHere.contains(slug) || (announced[slug] != nil && !answered.contains(slug) && slug == selected && endInView)
            statuses[slug] = QuickComposePresence(activity: seen ? .idle : .unread, color: presence[slug]?.color)
        }
        return statuses
    }

    /// The Bots whose finished reply the page announced and whose chat has not shown it since, each with the
    /// newest reply from before it, if one was known. Until another reply is the newest, what is in view is
    /// that old one, also in an answer that came after the notice: the page may answer with the chat it had.
    /// So nothing of theirs counts as read yet.
    private var announced: [String: String?] = [:]
    /// Those of them an answer came for since, though without the announced reply.
    private var answered: Set<String> = []
    /// A Bot's last turn seen here, until the page announces its end. That notice may come after the reply
    /// itself was read, but soon: later on, a notice is about a turn nobody saw here.
    private struct Turn: Equatable, Sendable {
        /// The newest whole reply from before it.
        let before: String?
        /// When its notice is too late to be its own; nil while it goes on.
        var until: ContinuousClock.Instant?
        /// Seen with the popover open. Otherwise only a notice in the reply's own words is taken for it.
        var isSure: Bool
    }
    private var turns: [String: Turn] = [:]
    /// The Bots whose chat came since the popover opened: a reply new to one of these came just now.
    private var watched: Set<String> = []

    /// How long after a turn its notice may come: the page reads the reply's preview first.
    static let noticeGrace = Duration.seconds(3)

    private func isRead(_ slug: String) -> Bool {
        guard announced[slug] == nil, let newest = newestReply(of: slug) else { return false }
        return read[slug] == newest
    }

    private mutating func syncReadHere(_ slug: String) {
        readHere = readHere.filter { isUnread($0) }
        guard isUnread(slug), histories[slug]?.loaded == true else { return }
        if isRead(slug) { readHere.insert(slug) } else { readHere.remove(slug) }
    }

    /// The page announced that `slug` finished a reply, in the notice's `words`. Returns false when that is
    /// the reply just read here and the icon does not count it, as `slug` is the Bot chosen in the window
    /// (`inWindow`) or one of `readHere`: nothing is new then.
    ///
    /// Else the reply counts until the chat shows one that is newer than what was there before: before its
    /// turn if that was seen here, or else before the notice.
    @discardableResult
    public mutating func finished(_ slug: String, words: String? = nil, inWindow: Bool = false, now: ContinuousClock.Instant = .now) -> Bool {
        guard bots.contains(where: { $0.slug == slug }) else { return true }
        let turn = turns.removeValue(forKey: slug), reply = histories[slug].flatMap(Self.newestWhole)
        var before = reply?.id
        if let turn, let reply, reply.id != turn.before, turn.until.map({ now < $0 }) ?? true {
            switch QuickComposeNoticeWords.are(words, of: reply.text) {
            case true?:
                if isRead(slug), inWindow || readHere.contains(slug) { return false }
                before = turn.before
            case nil: if turn.isSure { before = turn.before }
            // The next reply already.
            case false?: break
            }
        }
        announced[slug] = .some(before)
        answered.remove(slug)
        readHere.remove(slug)
        return true
    }

    private static func newestWhole(_ history: QuickComposeHistory) -> QuickComposeChatMessage? {
        history.messages.last { $0.role == .bot && !$0.streaming }
    }

    /// The announced Bots with a chat here that may have been read before: their chats as they are now tell.
    public var unconfirmed: Set<String> { Set(announced.keys.filter { histories[$0] != nil }) }

    /// The version to ask for news since. None for a Bot just announced: the page then answers at once.
    public func version(of slug: String) -> String {
        announced[slug] != nil && !answered.contains(slug) ? "" : histories[slug]?.version ?? ""
    }

    /// The window came to show `slug`, where the page marks it as read.
    public mutating func seenInWindow(_ slug: String) {
        readHere.remove(slug)
        announced[slug] = nil
        turns[slug] = nil
    }

    /// Of the Bots read here, only these surely have no newer reply by now: the next answer about the chosen
    /// one tells for it, and the others are what the page calls them.
    public mutating func keepReadHere(_ known: Set<String>) { readHere.formIntersection(known) }

    /// Takes `slug` as the Bot missed in the window from now on, nil for none.
    public mutating func missed(inWindow slug: String?) {
        guard slug != missedInWindow else { return }
        missedInWindow = slug
        // A reply newer than the one read here.
        if let slug { readHere.remove(slug) }
        readHere = readHere.filter { isUnread($0) }
    }

    private func newestReply(of slug: String) -> String? { histories[slug]?.messages.last { $0.role == .bot }?.id }

    /// Only an open chat at its newest message shows the newest reply: one opened further up, or left
    /// there, keeps it unread until the person comes down to it. One that just came is unread until the
    /// chat has drawn it with its end in view, whatever was in view before.
    private mutating func noteRead() {
        guard endInView, let selected, end?.newest == histories[selected]?.messages.last?.id else { return }
        drawer.caughtUp()
        // One still being written is read once it is whole (`apply`).
        guard let newest = newestReply(of: selected), read[selected] != newest, histories[selected]?.messages.last(where: { $0.id == newest })?.streaming == false else { return }
        read[selected] = newest
        syncReadHere(selected)
    }

    /// The last word of the chat on screen about its end.
    private var end: QuickComposeEnd?
    /// The popover closed over it, so nobody sees what it says from then on.
    private var closed = false

    /// The person has the end of what the chosen Bot's chat last drew before them.
    private var endInView: Bool {
        !closed && drawer.expanded && !drawer.revealing && scroll.following && end?.inView == true && end?.slug == selected
    }

    /// The popover closed. What comes until it opens again is not read by anyone.
    public mutating func close(now: ContinuousClock.Instant = .now) {
        closed = true
        // The notice of a reply just read may still be on its way. Nobody sees how a turn goes on, though.
        for (slug, turn) in turns where turn.until == nil { turns[slug] = Turn(before: turn.before, until: now + Self.noticeGrace, isSure: false) }
    }

    /// The chat on screen drew its end, or it came into view or left it. A closed chat is laid out too:
    /// what it says about its end is kept, but does not end the place its reader left.
    public mutating func showed(_ end: QuickComposeEnd) {
        guard end.slug == selected else { return }
        self.end = end
        // At the end of what it drew, while something newer is still to be drawn below: not at the bottom.
        guard !end.inView || end.newest == histories[end.slug]?.messages.last?.id,
              drawer.hears(bottomVisible: end.inView, following: scroll.following) else { return }
        scrolled(.bottom(visible: end.inView))
    }

    /// The open chat moved in its scroll view. A dragged scroll bar, a click in its track, a key or an
    /// assistive app counts as the wheel does, and the end is out of view from that moment, before the
    /// chat itself says so. The app's own moves only ever bring it into view.
    public mutating func moved(from last: QuickComposeViewport?, to now: QuickComposeViewport, live: Bool) {
        guard drawer.expanded else { return }
        let following = scroll.following, event = now.scrolled(from: last, live: live, following: following)
        if let event { scrolled(event) }
        guard let end, end.slug == selected, end.inView != now.showsEnd, now.showsEnd ? following || live : event != nil else { return }
        showed(QuickComposeEnd(slug: end.slug, newest: end.newest, inView: now.showsEnd))
    }

    /// Grows when `arrival` was set again for a chat already on screen, which should scroll there.
    public private(set) var replacements = 0
    /// What was typed and picked before the page reloaded, out of sight until the gateway answers for
    /// this sign-in again.
    private var held: Held?

    private struct Held: Equatable, Sendable {
        let drafts: [String: String]
        let pendingSends: [String: PendingSend]
        /// The Bot the person had picked themselves.
        let picked: String?
    }

    /// The selected Bot's draft.
    public var draft: String {
        get { selected.flatMap { drafts[$0] } ?? "" }
        set {
            guard let selected else { return }
            drafts[selected] = newValue.isEmpty ? nil : newValue
        }
    }
    /// Per Bot, the message id of its last send that did not confirm, with what it carried. Sending
    /// the same text to the same Bot again reuses it, even after sends to other Bots in between,
    /// so the server's receipt for that id keeps a retry after a lost answer from delivering twice.
    public private(set) var pendingSends: [String: PendingSend] = [:]

    public struct PendingSend: Equatable, Sendable {
        public let messageId: String
        public let slug: String
        public let text: String
    }

    public init() {}

    /// Binds to `origin` (the gateway's origin hash, nil with no gateway). Returns true when that
    /// cleared the state, so the caller can drop images and close what it showed.
    @discardableResult
    public mutating func bind(origin: String?) -> Bool {
        guard origin != self.origin else { return false }
        self = QuickComposeState(origin: origin, epoch: epoch &+ 1)
        return true
    }

    /// Stop Hosting: the same as moving to no gateway, even when there was none.
    public mutating func reset() {
        self = QuickComposeState(origin: nil, epoch: epoch &+ 1)
    }

    private init(origin: String?, epoch: UInt64) {
        self.origin = origin
        self.epoch = epoch
    }

    /// Whether a move to `next` leaves the gateway this state belongs to. The old page is let go before
    /// the app takes the new address: afterwards nothing may be asked of that page any more.
    public func leaves(for next: String?) -> Bool { origin != nil && origin != next }

    public var selectedBot: QuickComposeBot? { bots.first { $0.slug == selected } }

    public mutating func beginLoad() -> Ticket {
        loads &+= 1
        return Ticket(epoch: epoch, load: loads)
    }

    /// A send or avatar started under `ticket` still belongs to this gateway.
    public func isCurrent(epoch ticketEpoch: UInt64) -> Bool { ticketEpoch == epoch }

    /// An avatar fetched under `ticketEpoch` may be kept: same gateway and account, and the Bot is
    /// still listed with that look, so a late answer never brings back the avatar of a Bot the list
    /// dropped or a picture since replaced.
    public func acceptsAvatar(slug: String, version: String?, epoch ticketEpoch: UInt64) -> Bool {
        isCurrent(epoch: ticketEpoch) && bots.contains { $0.slug == slug && $0.look.imageVersion == version }
    }

    /// The version of the image each listed Bot shows, for those that show one.
    public var imageVersions: [String: String] {
        Dictionary(bots.compactMap { bot in bot.look.imageVersion.map { (bot.slug, $0) } }, uniquingKeysWith: { first, _ in first })
    }

    /// Takes a fetched list if it is the newest load on this gateway. Returns false for a stale one.
    /// The list is put in the strip's order, and drafts, histories and reading places of Bots no
    /// longer listed go. `place` is where the chat on screen is, kept if the selection moves. A list
    /// that arrives means the gateway knows the page's sign-in, so what a reload held comes back.
    @discardableResult
    public mutating func apply(bots fetched: [QuickComposeBot], ticket: Ticket, leaving place: QuickComposePlace? = nil,
                               now: ContinuousClock.Instant = .now) -> Bool {
        guard ticket.epoch == epoch, ticket.load == loads else { return false }
        if bots.isEmpty { arrangesUntil = now + Self.arrangeGrace }
        self.listed = fetched
        // Which Bot opens does not depend on who waits.
        bots = QuickComposeBot.ordered(fetched)
        let listed = Set(bots.map(\.slug))
        if let held {
            drafts = held.drafts
            pendingSends = held.pendingSends
            if let picked = held.picked, listed.contains(picked) {
                selected = picked
                explicitSelection = true
            }
            self.held = nil
        }
        if let selected, !listed.contains(selected) { explicitSelection = false }
        drafts = drafts.filter { listed.contains($0.key) }
        histories = histories.filter { listed.contains($0.key) }
        move(to: QuickComposeSelection.resolve(current: selected, explicit: explicitSelection, bots: bots), leaving: place)
        places = places.filter { listed.contains($0.key) }
        read = read.filter { listed.contains($0.key) }
        readHere.formIntersection(listed)
        presence = presence.filter { listed.contains($0.key) }
        announced = announced.filter { listed.contains($0.key) }
        turns = turns.filter { listed.contains($0.key) }
        missed = missed.filter { listed.contains($0.key) }
        arrange(now: now)
        return true
    }

    /// Whether the row has room for every Bot, which only the view can measure. The row is put in order at
    /// once, and what is new since then changes nothing until the popover opens again.
    public mutating func arrange(crowded: Bool, now: ContinuousClock.Instant = .now) {
        self.crowded = crowded
        arrange(now: now)
    }

    private mutating func arrange(now: ContinuousClock.Instant) {
        if let arrangesUntil, now < arrangesUntil {
            // As the menu bar counts them.
            front = Set(statuses.filter { $0.value.activity.isUnread || $0.value.activity.needsYou }.keys)
        }
        bots = QuickComposeBot.ordered(listed, front: crowded ? front : [])
    }

    /// Takes a watch answer for this gateway. Returns how the Bot's chat changed, or nil when the
    /// answer is stale (another gateway) or names a Bot that is not listed. `reading` is where the
    /// person is in the chat on screen, measured before this answer changes it. A Bot that `presence`
    /// leaves out keeps its last known status: T3 speaks for the Bots on one machine only.
    @discardableResult
    public mutating func apply(history: QuickComposeHistory, presence fresh: [String: QuickComposePresence]?, epoch ticketEpoch: UInt64,
                               reading: QuickComposePlace? = nil, now: ContinuousClock.Instant = .now) -> QuickComposeHistory.Change? {
        guard ticketEpoch == epoch, bots.contains(where: { $0.slug == history.slug }) else { return nil }
        let old = histories[history.slug], before = presence
        if let fresh { presence.merge(fresh) { $1 } }
        let change = history.change(from: old)
        let merged = history.online == nil
            ? QuickComposeHistory(slug: history.slug, version: history.version, loaded: history.loaded, failed: history.failed, more: history.more, online: histories[history.slug]?.online, messages: history.messages)
            : history
        histories[history.slug] = merged
        noteTurns(fresh ?? [:], before: before, of: history.slug, old: old ?? merged, now: now)
        if !closed { watched.insert(history.slug) }
        if history.slug == selected, let old, old.loaded {
            // Not a chat still coming in, nor another conversation in its place.
            let known = Set(old.messages.map(\.id)), fresh = merged.messages.filter { !known.contains($0.id) }
            if known.isEmpty || fresh.count < merged.messages.count { drawer.arrived(replies: fresh.filter { $0.role == .bot }.count) }
        }
        if history.slug == selected, let old { keepPlace(from: old, to: merged, reading: reading) }
        // Nothing is read here: the chat has yet to draw it (`showed`). An emptied chat has nothing new.
        if history.slug == selected, merged.loaded, merged.messages.isEmpty { drawer.caughtUp() }
        // Written to its end before the person's eyes.
        if history.slug == selected, let last = old?.messages.last, last.streaming, merged.messages.last?.id == last.id { noteRead() }
        if let known = announced[history.slug] {
            answered.insert(history.slug)
            // Only the whole chat of a Bot that is known to be done holds the announced reply, and only as a
            // newer one than there was before it.
            if merged.loaded, let activity = fresh?[history.slug]?.activity, !Self.isInTurn(activity),
               let newest = newestReply(of: history.slug), newest != known {
                announced[history.slug] = nil
                turns[history.slug] = nil
            }
        }
        syncReadHere(history.slug)
        // The first word about everyone since the popover opened, or since its list came.
        if !closed, arrangesUntil != nil, let fresh, !fresh.isEmpty {
            arrange(now: now)
            arrangesUntil = nil
        }
        return change
    }

    private static func isInTurn(_ activity: QuickComposeActivity?) -> Bool { activity == .working || activity == .waiting }

    /// Remembers what was there before a turn that begins, or that came and went between two answers, and
    /// when one ended.
    private mutating func noteTurns(_ fresh: [String: QuickComposePresence], before: [String: QuickComposePresence], of slug: String, old: QuickComposeHistory,
                                    now: ContinuousClock.Instant) {
        let goesOn = turns[slug].map { $0.until == nil } ?? false
        for (other, status) in fresh {
            if Self.isInTurn(status.activity) {
                guard turns[other] == nil || !Self.isInTurn(before[other]?.activity) else { continue }
                turns[other] = Turn(before: (other == slug ? old : histories[other]).flatMap(Self.newestWhole)?.id, until: nil, isSure: !closed)
            } else if let turn = turns[other], turn.until == nil {
                turns[other]?.until = now + Self.noticeGrace
            }
        }
        let known = Self.newestWhole(old)?.id
        if old.loaded, announced[slug] == nil, !goesOn, !Self.isInTurn(presence[slug]?.activity), newestReply(of: slug) != known {
            turns[slug] = Turn(before: known, until: now + Self.noticeGrace, isSure: !closed && watched.contains(slug))
        }
    }

    /// The page sends only the newest messages, so a new one pushes the oldest out from above (or
    /// from under) a person reading further up. The chat is put back on the message they were at, or
    /// on the next one still here when that one is gone; with none left it follows again.
    private mutating func keepPlace(from old: QuickComposeHistory, to new: QuickComposeHistory, reading: QuickComposePlace?) {
        guard !scroll.following else { return }
        let kept = Set(new.messages.map(\.id))
        guard let oldest = new.messages.first else {
            scroll = QuickComposeScroll()
            arrival = nil
            return
        }
        guard let first = old.messages.first, let place = reading ?? arrival,
              !kept.contains(first.id) || !kept.contains(place.messageId) else { return }
        if kept.contains(place.messageId) {
            arrival = place
        } else {
            let next = old.messages.drop { $0.id != place.messageId }.first { kept.contains($0.id) }
            arrival = QuickComposePlace(messageId: next?.id ?? oldest.id, anchor: 0)
        }
        replacements &+= 1
    }

    /// A send to `slug` was confirmed: its draft is done, even if another Bot is picked by now.
    public mutating func clearDraft(for slug: String) {
        drafts[slug] = nil
    }

    /// The page loaded again, on the same address: nobody has said yet that it is still the same
    /// sign-in, so nothing is shown and answers in flight are refused. Unsent drafts, the ids of
    /// unconfirmed sends and the person's pick wait for the next list; a sign-out drops them too.
    public mutating func pageReloaded() {
        let held = self.held ?? Held(drafts: drafts, pendingSends: pendingSends, picked: explicitSelection ? selected : nil)
        self = QuickComposeState(origin: origin, epoch: epoch &+ 1)
        self.held = held
    }

    /// The page signed out: nothing of that account stays (Bots, drafts, chats, presence, unconfirmed
    /// send ids), and everything still in flight for it is refused when it lands, as with another
    /// gateway. The gateway stays bound, so signing back in loads afresh.
    public mutating func signOut() {
        self = QuickComposeState(origin: origin, epoch: epoch &+ 1)
    }

    /// The selected Bot's history, nil until the page has answered for it.
    public var selectedHistory: QuickComposeHistory? { selected.flatMap { histories[$0] } }

    /// The message id for sending `text` to `slug`: the unconfirmed one when both match it, else a
    /// new one from `makeID`. A changed draft or Bot is a different message and gets a new id.
    public mutating func messageId(slug: String, text: String, makeID: () -> String = { UUID().uuidString.lowercased() }) -> String {
        if let pending = pendingSends[slug], pending.text == text { return pending.messageId }
        let next = PendingSend(messageId: makeID(), slug: slug, text: text)
        pendingSends[slug] = next
        return next.messageId
    }

    /// The server refused `messageId` for good and takes the same message only as `next`: a retry uses
    /// that one from here on.
    public mutating func replaceSend(messageId: String, with next: String) {
        guard let pending = pendingSends.values.first(where: { $0.messageId == messageId }) else { return }
        pendingSends[pending.slug] = PendingSend(messageId: next, slug: pending.slug, text: pending.text)
    }

    /// The page answered for `messageId`. Only a confirmed (or queued) send retires the id; any other
    /// answer keeps it, since the message may still have reached the server.
    public mutating func settleSend(messageId: String, delivered: Bool) {
        guard delivered, let slug = pendingSends.first(where: { $0.value.messageId == messageId })?.key else { return }
        pendingSends[slug] = nil
    }

    /// The person picks a listed Bot: it stays picked for this session on this gateway. `place` is
    /// where they were reading in the chat they leave. Returns false for one that isn't listed.
    @discardableResult
    public mutating func select(_ slug: String, leaving place: QuickComposePlace? = nil) -> Bool {
        guard bots.contains(where: { $0.slug == slug }) else { return false }
        move(to: slug, leaving: place)
        arrangesUntil = nil
        explicitSelection = true
        return true
    }

    /// Another Bot's chat comes on screen: the one left keeps its place if it was scrolled up, and
    /// the new one opens where it was left, or at its newest message.
    private mutating func move(to next: String?, leaving place: QuickComposePlace?) {
        guard next != selected else { return }
        // A chat left before its rows were measured again is still where it opened.
        if let selected { places[selected] = scroll.following ? nil : (place ?? arrival).map { LeftOff(scroll: scroll, place: $0) } }
        if let selected { missed[selected] = drawer.unseen }
        selected = next
        arrival = nil
        // With no Bot there is no chat to have open.
        if let next { drawer.switched(unseen: missed[next] ?? 0) } else { drawer = QuickComposeDrawer() }
        let left = next.flatMap { places.removeValue(forKey: $0) }
        if let next, let left, histories[next]?.messages.contains(where: { $0.id == left.place.messageId }) == true {
            scroll = left.scroll
            // Its newest message is out of view until the chat reports otherwise.
            scroll.handle(.bottom(visible: false))
            arrival = left.place
        } else {
            scroll = QuickComposeScroll()
        }
        noteRead()
    }

    /// Takes a scroll event for the chat on screen. Returns true when it should go to its newest message.
    @discardableResult
    public mutating func scrolled(_ event: QuickComposeScroll.Event) -> Bool {
        let jump = scroll.handle(event)
        if scroll.following { arrival = nil }
        // They moved on from where the chat opened.
        if case .userScrolled = event { arrival = nil }
        noteRead()
        return jump
    }

    /// Opens or closes the chat, for the button or a send. `place` is where the person was reading: a
    /// chat closed while scrolled up opens there again. `revealing` is for one that slides open: nothing in
    /// it is read until `revealed`, and one closed before that leaves every reply as new as it was. Returns
    /// false when nothing changed, as with no Bot to show a chat of.
    @discardableResult
    public mutating func setDrawer(expanded: Bool, leaving place: QuickComposePlace? = nil, revealing: Bool = false) -> Bool {
        guard drawer.expanded != expanded, selected != nil || !expanded else { return false }
        drawer.set(expanded: expanded, revealing: revealing)
        if expanded {
            noteRead()
            if arrival != nil { replacements &+= 1 }
        } else if !scroll.following, let place {
            arrival = place
        }
        return true
    }

    /// The popover is as high as its open chat needs: what the chat has in view is before the person now.
    public mutating func revealed() {
        guard drawer.revealing else { return }
        drawer.revealed()
        noteRead()
    }

    /// The popover opens afresh: the chat is closed, every chat starts at its newest message, and the row is
    /// arranged anew.
    public mutating func opened(now: ContinuousClock.Instant = .now) {
        closed = false
        watched = []
        drawer = QuickComposeDrawer()
        places = [:]
        missed = [:]
        answered = []
        scrolled(.opened)
        arrangesUntil = now + Self.arrangeGrace
        arrange(now: now)
    }

    /// A message went to a Bot that is no longer on screen: its chat shows it on the way back.
    public mutating func forgetPlace(of slug: String) {
        places[slug] = nil
    }
}

/// Whether a notice's words are a reply's. The page puts the start of the reply's preview in it, one line
/// without Markdown (`previewText` in server/thread-meta.mts, 140 UTF-16 units of it).
enum QuickComposeNoticeWords {
    static let length = 140

    /// Nil when the notice does not say: the page had no preview at hand, or the Bot's last step was a
    /// message to another one. Compares the exact normalized preview (preserving punctuation and symbols)
    /// against the 140 UTF-16 unit slice sent by the page.
    static func are(_ words: String?, of reply: String) -> Bool? {
        guard let words, !words.isEmpty, words != "Finished", !words.hasPrefix("Messaged ") else { return nil }
        return Array(words.utf16) == Array(preview(reply).utf16.prefix(length))
    }

    /// Mirrors `previewText` in `server/thread-meta.mts` up to its 200 UTF-16 unit slice.
    static func preview(_ text: String) -> String {
        let cleaned = [
            (#"^(?i:Ultrathink):\s*"#, ""),
            (#"^<reply-context(?:\s[^>]*)?>[\s\S]*?</reply-context>\s*"#, ""),
            (#"!\[[^\]]*\]\([^)]*\)"#, ""),
            (#"\s*<t3-thread:[^>]*>"#, ""),
            (#"^From [^:\n]{1,80}:\s*"#, ""),
            (#"```[^\n]*\n?"#, ""),
            (#"\[([^\]]*)\]\([^)]*\)"#, "$1"),
            (#"(?m)^\s{0,3}(#{1,6}|>|[-*+])\s+"#, ""),
            (#"(\*\*|__|`)"#, ""),
            (#"\s+"#, " "),
        ].reduce(text) { $0.replacingOccurrences(of: $1.0, with: $1.1, options: .regularExpression) }
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Holds the popover's state and says which Bots were read in it, whichever change did that: the chat
/// opened over a laid out reply, a scroll, a new answer, another Bot, a sign-out.
public final class QuickComposeStore {
    public var state = QuickComposeState() {
        didSet { if state.readHere != oldValue.readHere { onRead?(state.readHere) } }
    }
    public var onRead: ((Set<String>) -> Void)?

    public init() {}
}

// MARK: Page loads

/// What a new document in the main window means for what quick compose keeps. The page signs out by
/// calling the gateway and then loading `/` (or Cloudflare Access's sign-out page) afresh, which may
/// happen long after the popover closed and stopped asking, so the app reads it off the load itself.
public enum QuickComposePageLoad: Equatable, Sendable {
    /// Signed out, on a sign-in page, or on another site: nothing kept may be shown again.
    case leftAccount
    /// The same page again (a reload, an update, a link into the app).
    case reloaded

    /// `sameOrigin` is whether `url` is on the gateway, `again` whether WebKit named the load a reload
    /// or a move through the history, or the app started it for the same server (QuickComposeMainLoad). A
    /// load of the bare `/` that is none of these is how Sign out ends; one with a fragment only moves
    /// within the page.
    public init(url: URL?, sameOrigin: Bool, again: Bool) {
        guard let url, sameOrigin else {
            self = .leftAccount
            return
        }
        let path = url.path.lowercased()
        let signIn = path.hasPrefix("/cdn-cgi/access") || path == "/login" || path.hasSuffix("/login")
        let bare = (path.isEmpty || path == "/") && (url.query ?? "").isEmpty && url.fragment == nil
        self = signIn || (bare && !again) ? .leftAccount : .reloaded
    }
}

/// The main window's latest load. Launching the server already in use loads its bare `/`, which WebKit
/// reports just as it does the end of Sign out. So the app says so beforehand, for that one load: the
/// next one asked about takes the word with it, whichever it is, and a load that came to nothing or
/// another page arriving ends it too. A sign-out can only lose its place to it, never hide behind it.
/// A relaunch that fails before its page is there has confirmed no sign-in: nothing kept stays.
public struct QuickComposeMainLoad: Equatable, Sendable {
    /// A reload, a move through the history or that relaunch, not a new address.
    private var again = false
    private var relaunch: String?
    /// That relaunch is on its way, a redirect of it included.
    private var relaunching = false

    public init() {}

    /// The app is about to load `url`. `sameServer` is whether its page was that server's before.
    public mutating func launching(_ url: URL, sameServer: Bool) {
        relaunch = sameServer ? Self.key(url) : nil
    }

    /// WebKit asks whether the main page may load `url`. `again` is for a reload or a move through the
    /// history, `unprompted` for a load no link, form or history started: the app's or a script's.
    public mutating func asked(for url: URL, again: Bool, unprompted: Bool) {
        let announced = unprompted && relaunch == Self.key(url)
        self.again = again || announced
        relaunching = announced || (relaunching && unprompted)
        relaunch = nil
    }

    /// A page is there.
    public mutating func arrived() {
        relaunch = nil
        relaunching = false
    }

    /// The load failed, other than by another taking its place. Returns what that means for what is kept:
    /// nil for any load but a relaunch, which leaves the page before it, and its account, as they were.
    public mutating func failed() -> QuickComposePageLoad? {
        let unconfirmed = relaunching || relaunch != nil
        arrived()
        return unconfirmed ? .leftAccount : nil
    }

    public func load(of url: URL?, sameOrigin: Bool) -> QuickComposePageLoad {
        QuickComposePageLoad(url: url, sameOrigin: sameOrigin, again: again)
    }

    /// WebKit adds the `/` an address was given without.
    private static func key(_ url: URL) -> String {
        [url.scheme?.lowercased() ?? "", url.host?.lowercased() ?? "", url.port.map(String.init) ?? "", url.path.isEmpty ? "/" : url.path,
         url.query ?? "", url.fragment ?? ""].joined(separator: "\n")
    }
}

// MARK: Page bridge

/// How the app hands a draft to the Threebot page it shows. The page sends it exactly as its own
/// composer would (main conversation, outbox while offline, backup model), so the app never holds a
/// session token: it only runs this script in the signed-in page. A page without the listener is
/// answered for by QuickComposeStockClient.
public enum QuickComposeBridge {
    /// The page's listener (web/src/lib/nativeQuickCompose.ts) calls `preventDefault()` and later
    /// `reply(...)`. A page from before the listener leaves the event alone: `unsupported`.
    /// `origin` is checked first, so a sign-in or other page that loaded meanwhile never sees the draft.
    public static let script = """
    if (location.origin !== origin) return { ok: false, reason: "notReady" };
    return await new Promise((resolve) => {
      let settled = false;
      const reply = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => reply({ ok: false, reason: "failed", message: "Threebot did not confirm. Sending again will not send it twice." }), \(timeoutMilliseconds));
      const event = new CustomEvent("threebot:quick-compose", { cancelable: true, detail: { action, slug, text, messageId, token, reply } });
      if (window.dispatchEvent(event)) reply({ ok: false, reason: "unsupported" });
    });
    """

    /// How long the script waits for the page. Longer than the page can take: up to 4 s for sign-in
    /// to settle (QUICK_COMPOSE_BOOT_WAIT_MS), then T3's 30 s dispatch timeout (messageDelivery.ts)
    /// twice, when T3 refuses the first id outright and the page sends a replacement, so the app
    /// never gives up on a send the page is still delivering.
    public static let timeoutMilliseconds = 70_000

    public enum Action: String, Sendable {
        case send
        case open
    }

    /// Asks the page for a Bot's recent chat and every Bot's presence: at once when anything changed
    /// since `since`, else when something does or the page's wait ends (QUICK_COMPOSE_WATCH_WAIT_MS).
    /// `token` names this opening of the popover; `unwatch` with it lets the page's subscription go.
    /// The same origin check runs first, so a sign-in page that loaded meanwhile never answers.
    public static let watchScript = """
    if (location.origin !== origin) return { ok: false, reason: "notReady" };
    return await new Promise((resolve) => {
      let settled = false;
      const reply = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => reply({ ok: false, reason: "failed", message: "Threebot did not answer." }), \(watchTimeoutMilliseconds));
      const event = new CustomEvent("threebot:quick-compose", { cancelable: true, detail: { action, slug, since, token, reply } });
      if (window.dispatchEvent(event)) reply({ ok: false, reason: "unsupported" });
    });
    """

    /// Longer than the page's 4 s sign-in wait plus its 20 s watch, so a quiet chat answers
    /// `unchanged` before the app gives up on it.
    public static let watchTimeoutMilliseconds = 30_000

    public enum WatchAction: String, Sendable {
        case watch
        case unwatch
    }

    /// The watch script's arguments. Nil when the gateway has no page origin.
    public static func watchArguments(action: WatchAction, slug: String, since: String, token: String, gateway: URL) -> [String: String]? {
        guard let origin = pageOrigin(for: gateway) else { return nil }
        let watching = action == .watch
        return ["action": action.rawValue, "slug": watching ? slug : "", "since": watching ? since : "", "token": token, "origin": origin]
    }

    /// `location.origin` as a browser spells it for the gateway: lowercase, IPv6 in brackets, and no
    /// port when it is the scheme's default. Nil for anything but http(s) with a host.
    public static func pageOrigin(for url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              var host = url.host?.lowercased(), !host.isEmpty else { return nil }
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        let shown = host.contains(":") ? "[\(host)]" : host
        let standard = scheme == "https" ? 443 : 80
        guard let port = url.port, port != standard else { return "\(scheme)://\(shown)" }
        return "\(scheme)://\(shown):\(port)"
    }

    /// The script's arguments. Nil when the gateway has no page origin. `messageId` names the
    /// message for the server's receipt, and `token` the popover's opening, whose `unwatch` also ends a
    /// send that has not gone out yet; only a send carries them, or the text.
    public static func arguments(action: Action, slug: String, text: String, messageId: String = "", token: String = "", gateway: URL) -> [String: String]? {
        guard let origin = pageOrigin(for: gateway) else { return nil }
        let send = action == .send
        return ["action": action.rawValue, "slug": slug, "text": send ? text : "", "messageId": send ? messageId : "",
                "token": send ? token : "", "origin": origin]
    }
}

// MARK: Watch answer

/// What the page answered to a watch.
public enum QuickComposeWatchReply: Equatable, Sendable {
    /// The chat, and every Bot's status unless the server has not said yet.
    case snapshot(QuickComposeHistory, presence: [String: QuickComposePresence]?)
    /// Nothing changed since the version asked about.
    case unchanged
    /// The popover closed or moved to another Bot meanwhile, or the page was left: nothing to show.
    case closed
    case refused(QuickComposeOutcome)

    /// Reads the page's answer. A snapshot for another Bot than `slug` counts as closed.
    public static func parse(_ reply: Any?, slug: String) -> QuickComposeWatchReply {
        guard let body = reply as? [String: Any] else { return .refused(.failed("Threebot did not answer.")) }
        guard body["ok"] as? Bool == true else {
            if body["reason"] as? String == "closed" { return .closed }
            return .refused(QuickComposeOutcome.parse(body))
        }
        if body["unchanged"] as? Bool == true { return .unchanged }
        guard let version = body["version"] as? String, let answered = body["slug"] as? String else {
            return .refused(.failed("Threebot did not answer."))
        }
        guard answered == slug else { return .closed }
        let (messages, dropped) = QuickComposeHistory.parseMessages(body["messages"])
        var presence: [String: QuickComposePresence] = [:]
        for entry in (body["presence"] as? [Any]) ?? [] {
            guard let item = entry as? [String: Any], let bot = item["slug"] as? String, !bot.isEmpty else { continue }
            presence[bot] = QuickComposePresence(activity: QuickComposeActivity(status: item["status"] as? String ?? ""),
                                                 color: (item["color"] as? String).flatMap(QuickComposeColor.parse))
        }
        let history = QuickComposeHistory(slug: slug, version: String(version.prefix(16)), loaded: body["loaded"] as? Bool == true,
                                          failed: body["failed"] as? Bool == true, more: dropped || body["more"] as? Bool == true,
                                          online: body["online"] as? Bool, messages: messages)
        return .snapshot(history, presence: presence)
    }
}

/// The popover's watch loop between answers: whom it asks, its token, and how long to wait after failures.
public struct QuickComposeWatchSession: Equatable, Sendable {
    /// Who answers for the chat.
    public enum Source: Equatable, Sendable {
        /// The page's quick compose bridge: always asked first.
        case bridge
        /// T3 through the gateway's own socket (QuickComposeStockClient), for a page without the bridge.
        case stock
    }

    public private(set) var source = Source.bridge
    /// A new one each time the popover opens, so the page never mixes two openings, and after the
    /// page closed one the popover still needs.
    public private(set) var token: String
    public private(set) var failures = 0

    public init(token: String = QuickComposeWatchTokens.single()) {
        self.token = token
    }

    /// Before the next ask: nothing after an answer, then 0.5 s doubling to 8 s after failures.
    public var delay: TimeInterval {
        failures == 0 ? 0 : min(0.5 * pow(2, Double(failures - 1)), 8)
    }

    /// The page closed this token while the popover is still open (it was left or reloaded): it never
    /// takes the token again, so the next ask goes under a fresh one, to the bridge first in case the
    /// page that comes back has one. The wait keeps growing until the page answers.
    public mutating func renew(token: String) {
        self.token = token
        source = .bridge
    }

    /// The page has finished loading: it is asked at once, the bridge first. The token stays, because
    /// closing it would also end a send the page is still holding until sign-in settles.
    public mutating func pageReady() {
        source = .bridge
        failures = 0
    }

    /// The person moved to another Bot: earlier failures were not this one's.
    public mutating func switchedBot() { failures = 0 }

    /// Takes an answer. Returns false when the loop should stop: a sign-out, which drops the Bots the
    /// loop was watching, a server neither source can read, or a Bot the page does not list, until the
    /// Bot list is read again. If that still has the Bot, the next loop first waits `delay`, which
    /// keeps growing. A page without the bridge only moves the loop on to the stock source, at once.
    /// After `closed` it goes on under a fresh token (`renew`).
    public mutating func record(_ reply: QuickComposeWatchReply) -> Bool {
        switch reply {
        case .snapshot, .unchanged:
            failures = 0
            return true
        case .refused(.unsupported) where source == .bridge:
            source = .stock
            failures = 0
            return true
        case .refused(.unsupported), .refused(.signedOut):
            return false
        case .refused(.unknownBot):
            failures += 1
            return false
        case .closed, .refused:
            failures += 1
            return true
        }
    }

    public static let offlineBanner = "Offline. Sends wait until Threebot reconnects"

    /// The chat area's banner for the last answer, nil when all is well. `last` is the snapshot the
    /// ask named as `since`: `unchanged` means the page still matches it, offline included, so an
    /// offline banner stays until a snapshot says the page is online again.
    public static func banner(for reply: QuickComposeWatchReply, last: QuickComposeHistory? = nil) -> String? {
        switch reply {
        case .snapshot(let history, _):
            if let online = history.online { return online ? nil : offlineBanner }
            return last?.online == false ? offlineBanner : nil
        case .unchanged: return last?.online == false ? offlineBanner : nil
        case .refused(.signedOut): return "Sign in to see this chat"
        case .refused(.unsupported): return "Update Threebot on this server to see chats here"
        case .refused(.unknownBot): return "This Bot is no longer on this server"
        case .closed, .refused(.notReady), .refused(.failed), .refused(.done), .refused(.queued): return "Reconnecting"
        }
    }
}

/// The page's names for this app's popover openings: the launch's id and a sequence that only
/// grows (`<launch>-<sequence>`, the page's TOKEN). Once the page hears one closed it refuses that
/// opening and every earlier one of the launch, so a watch still on its way never comes back alive.
public struct QuickComposeWatchTokens: Equatable, Sendable {
    public let launch: String
    public private(set) var sequence: UInt64 = 0

    public init(launch: String = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()) {
        self.launch = launch
    }

    public mutating func next() -> String {
        sequence &+= 1
        return "\(launch)-\(sequence)"
    }

    /// The first token of a launch of its own, for a session made without the app's sequence.
    public static func single() -> String {
        var tokens = QuickComposeWatchTokens()
        return tokens.next()
    }
}
