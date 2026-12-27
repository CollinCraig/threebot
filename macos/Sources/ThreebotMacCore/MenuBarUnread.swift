import Foundation

// MARK: Count

/// How many Bots wait for the person, for the menu bar icon, whether the popover is open or not.
///
/// The page says it itself: its title is `(3) Threebot` while three Bots have an unread reply or need an
/// answer (`useTitleBadge` in web/src/App.tsx, the same in v0.1.63 and before), and WebKit tells the app
/// when the title changes. So a closed popover keeps no socket and never polls. Two things the page does not
/// know are put right here:
///
/// - A reply read in the popover: the page goes on counting that Bot.
/// - A reply from the Bot chosen in the window while nobody can see the window: the page never counts the
///   Bot it has chosen, but it posts a notice for it.
///
/// The Bots read in the popover are kept by name: one counts again when the page announces a newer reply,
/// when its status or chat says so, or when the window came to show it. A count that falls does not say for
/// which Bot, so the app then asks once how the Bots read here are (`isDoubtful`).
public struct QuickComposeUnread: Equatable, Sendable {
    private enum Session: Equatable, Sendable { case unknown, checking, signedIn, signedOut }

    /// The page on screen is the gateway's own, and nobody has signed out of it.
    private var trusted = false
    /// A page may start from its saved copy, with that copy's count, before it learns that its sign-in ended.
    private var session = Session.unknown
    /// Grows with every page, so an answer about an earlier one says nothing about this one.
    private var document: UInt64 = 0
    /// The page's own count.
    private var page = 0
    /// The Bots among those that were read in the popover.
    public private(set) var read: Set<String> = [] {
        didSet { doubtful.formIntersection(read) }
    }
    /// The Bot chosen in the window.
    public private(set) var windowBot: String?
    /// That Bot, once it finished a reply the window did not show.
    public private(set) var missed: String?
    /// The Bots in `read` for which nobody has asked yet since the page's count fell: that may have been for
    /// any of them, gone to work with a newer reply to come.
    public private(set) var doubtful: Set<String> = []
    public var isDoubtful: Bool { !doubtful.isEmpty }

    public init() {}

    public var count: Int {
        guard trusted, session == .signedIn else { return 0 }
        return waiting
    }

    private var waiting: Int { max(page - read.count, 0) + (missed == nil ? 0 : 1) }

    /// The count in the page's title: 0 for its plain name, and for any other page's.
    public static func count(inTitle title: String?) -> Int {
        guard let title, title.hasPrefix("("), title.hasSuffix(") Threebot") else { return 0 }
        let digits = title.dropFirst().dropLast(") Threebot".count)
        guard (1...6).contains(digits.count), digits.allSatisfy({ $0.isASCII && $0.isNumber }) else { return 0 }
        return Int(digits) ?? 0
    }

    // MARK: Page

    /// Signed out, hosting stopped or another server: nothing of that account counts from now on, whatever
    /// the page still on screen says, until another page is there.
    public mutating func left() {
        self = QuickComposeUnread(document: document &+ 1, trusted: false)
    }

    /// A page of the gateway is there, with nothing said yet.
    public mutating func arrived() {
        self = QuickComposeUnread(document: document &+ 1, trusted: true)
    }

    private init(document: UInt64, trusted: Bool) {
        self.document = document
        self.trusted = trusted
    }

    /// The page's title, whenever it changes.
    public mutating func titled(_ title: String?) {
        guard trusted else { return }
        let now = Self.count(inTitle: title)
        if now == 0 {
            read = []
        } else if now < page {
            doubtful = read
        }
        // Signing in again on the same page counts afresh.
        if now != page, session == .signedOut { session = .unknown }
        page = now
    }

    /// The Bot chosen in the window, by the page's address. The page does not count it from now on, and
    /// counts the one chosen before by itself. Returns true when that is another Bot than before.
    @discardableResult
    public mutating func windowShows(_ slug: String?) -> Bool {
        guard slug != windowBot else { return false }
        windowBot = slug
        missed = nil
        if let slug { read.remove(slug) }
        return true
    }

    /// The window can be seen: the page marks the chosen Bot's reply as read.
    public mutating func windowSeen() { missed = nil }

    /// The page posted a notice. A finished reply carries the Bot's slug as its tag; the page counts
    /// everything else itself.
    public mutating func noticed(tag: String, windowVisible: Bool) {
        guard trusted, !tag.isEmpty else { return }
        // Newer than the one read in the popover, until its chat says otherwise.
        read.remove(tag)
        if tag == windowBot, !windowVisible { missed = tag }
    }

    // MARK: Sign-in

    /// Whether to ask the gateway if the page is signed in: before a page's first count shows, and `again`
    /// whenever the app comes forward. Returns what the answer must come back with.
    public mutating func beginCheck(again: Bool = false) -> UInt64? {
        guard trusted, waiting > 0, session == .unknown || (again && session != .checking) else { return nil }
        if session == .unknown { session = .checking }
        return document
    }

    /// What an answer about the page on screen must come back with, nil once that page was left.
    public var ticket: UInt64? { trusted ? document : nil }

    /// The gateway's answer to a question asked under `ticket`, nil when it was none (offline, an error, a
    /// list nobody can read). Only a yes shows a new page's count; what was known before stays otherwise.
    /// An answer about a page that was left, or signed out of, brings nothing back: a no ends every
    /// question still out, so a yes from before it comes too late.
    public mutating func checked(_ ticket: UInt64, signedIn: Bool?) {
        guard trusted, ticket == document else { return }
        switch signedIn {
        case true?: session = .signedIn
        case false?: signedOut()
        case nil: if session == .checking { session = .unknown }
        }
    }

    /// The gateway said that the page's sign-in ended.
    public mutating func signedOut() {
        document &+= 1
        session = .signedOut
        read = []
        missed = nil
    }

    // MARK: Popover

    /// The Bots whose unread reply was read in the popover, whenever they change (QuickComposeStore).
    public mutating func popoverRead(_ slugs: Set<String>) {
        if let missed, slugs.contains(missed) { self.missed = nil }
        // The page does not count the window's own.
        read = slugs.filter { $0 != windowBot }
    }

    /// How the Bots in `slugs` are is known again. The others stay in doubt: one that did not answer, or on
    /// a machine T3 said nothing about.
    public mutating func settled(by slugs: Set<String>) { doubtful.subtract(slugs) }

    /// The page's or T3's word on every Bot. The page counts the missed one itself while it needs an answer.
    public mutating func popoverHeard(_ statuses: [String: QuickComposePresence]) {
        if let missed, statuses[missed]?.activity == .waiting { self.missed = nil }
    }
}

// MARK: Icon

/// What the menu bar shows for a count. In points from the bottom left; drawn in `AppDelegate`.
///
/// With nothing unread it is `QuickComposeMenuBarIcon` as ever: a template, which macOS paints for the
/// menu bar. A template has no colors of its own, so with a badge the image is not one.
public struct QuickComposeMenuBarGlyph: Equatable, Sendable {
    public enum Expression: Equatable, Sendable {
        /// Upright, two tall eyes.
        case calm
        /// A small tilt, and eyes that smile. A drawing, not a movement: Reduce Motion has nothing to stop.
        case alert
    }

    /// An eye that smiles: an arch from `left` over `top` to `right`, drawn with a round pen.
    public struct Smile: Equatable, Sendable {
        public let left: QuickComposePoint
        public let top: QuickComposePoint
        public let right: QuickComposePoint
        public static let pen = 1.5
    }

    public let expression: Expression
    /// The badge's text, nil for none.
    public let label: String?
    public let accessibilityLabel: String

    public init(unread: Int) {
        label = Self.label(for: unread)
        expression = label == nil ? .calm : .alert
        accessibilityLabel = label.map { "Threebot, \($0) unread" } ?? "Threebot"
    }

    /// 1 to 9, then 9+.
    public static func label(for unread: Int) -> String? {
        unread <= 0 ? nil : unread > 9 ? "9+" : String(unread)
    }

    public var isTemplate: Bool { label == nil }

    /// Never higher than without a badge, so it fits the lowest menu bar (22) and the head stays put.
    public static let height = QuickComposeMenuBarIcon.size
    public var width: Double { badge.map { $0.x + $0.width } ?? QuickComposeMenuBarIcon.size }

    /// At the top right corner, clear of the eyes.
    public var badge: QuickComposeMenuBarIcon.Capsule? {
        label.map { .init(x: 15, y: Self.height - Self.badgeHeight, width: $0.count > 1 ? 15 : Self.badgeHeight, height: Self.badgeHeight, radius: Self.badgeHeight / 2) }
    }
    static let badgeHeight = 10.0
    /// The menu bar shows between the head and the badge.
    public static let gap = 1.0
    public static let fontSize = 8.5
    /// Under white words, at least 4.5 to 1.
    public static let badgeColor = QuickComposeTone(0x1769EAFF)

    /// Degrees, counterclockwise about `center`: the eye by the badge goes down, out of its way.
    public var tilt: Double { expression == .alert ? -7 : 0 }
    public static let center = QuickComposePoint(x: 9, y: 9)
    public static let smiles = [5.5, 11.5].map { middle in
        Smile(left: QuickComposePoint(x: middle - 1.5, y: 7.75), top: QuickComposePoint(x: middle, y: 10.25), right: QuickComposePoint(x: middle + 1.5, y: 7.75))
    }
}
