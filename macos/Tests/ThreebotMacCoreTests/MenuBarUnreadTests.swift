import XCTest
@testable import ThreebotMacCore

/// The menu bar icon: how many Bots wait, where that comes from, when it goes, and what is drawn.
final class MenuBarUnreadTests: XCTestCase {
    /// A page of the gateway, signed in, with this title.
    private func signedIn(_ title: String? = nil, window: String? = nil) -> QuickComposeUnread {
        var unread = QuickComposeUnread()
        unread.arrived()
        confirmSignIn(&unread)
        unread.windowShows(window)
        unread.titled(title)
        return unread
    }

    /// As the popover's list does, for the page that is there.
    private func confirmSignIn(_ unread: inout QuickComposeUnread) {
        if let ticket = unread.ticket { unread.checked(ticket, signedIn: true) }
    }

    /// One of the repository's files, for what only its text can show here.
    private func source(_ path: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = root.appendingPathComponent(path)
        try XCTSkipUnless(FileManager.default.fileExists(atPath: file.path), "runs in the repository")
        return try String(contentsOf: file, encoding: .utf8)
    }

    // MARK: The page's title

    func testTheTitleSaysHowManyBotsWait() {
        for (title, count) in [("Threebot", 0), ("(1) Threebot", 1), ("(3) Threebot", 3), ("(12) Threebot", 12)] {
            XCTAssertEqual(QuickComposeUnread.count(inTitle: title), count, title)
            XCTAssertEqual(signedIn(title).count, count, title)
        }
        for other in ["", "()", "() Threebot", "(-2) Threebot", "(2)Threebot", "(2) Threebot ", "(x) Threebot", "(1234567) Threebot", "(\u{0663}) Threebot",
                      "(2) Sign in", "Sign in \u{00B7} Cloudflare Access", ") Threebot", "( ) Threebot"] {
            XCTAssertEqual(QuickComposeUnread.count(inTitle: other), 0, other)
        }
        XCTAssertEqual(QuickComposeUnread.count(inTitle: nil), 0)
    }

    /// The page's side: which Bots its title counts, and how it writes that.
    func testThePageStillWritesThatTitle() throws {
        let page = try source("web/src/App.tsx")
        XCTAssertTrue(page.contains("document.title = n ? `(${n}) Threebot` : \"Threebot\";"))
        XCTAssertTrue(page.contains("!b.hidden && [\"unread\", \"waiting\"].includes(botStatus(b))"))
    }

    func testAClosedPopoverFollowsTheTitle() {
        var unread = signedIn("Threebot")
        for (title, count) in [("(1) Threebot", 1), ("(2) Threebot", 2), ("(1) Threebot", 1), ("Threebot", 0)] {
            unread.titled(title)
            XCTAssertEqual(unread.count, count)
        }
        XCTAssertFalse(unread.isDoubtful, "nothing was read in the popover")
    }

    // MARK: Leaving

    func testNothingStaysOfAnAccountThatWasLeft() {
        var unread = signedIn("(4) Threebot", window: "oss")
        unread.noticed(tag: "oss", windowVisible: false)
        unread.popoverRead(["bench"])
        XCTAssertEqual(unread.count, 4)
        unread.left()
        XCTAssertEqual(unread.count, 0)
        XCTAssertNil(unread.missed)
        // The old page is still there until the new one is, and may go on talking.
        unread.windowShows("oss")
        unread.titled("(5) Threebot")
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertNil(unread.missed)
        XCTAssertNil(unread.beginCheck())
        XCTAssertNil(unread.beginCheck(again: true))
        XCTAssertEqual(unread.count, 0)
        unread.arrived()
        XCTAssertEqual(unread.count, 0)
        unread.titled("(2) Threebot")
        confirmSignIn(&unread)
        XCTAssertEqual(unread.count, 2, "only what the new page says")
    }

    /// The popover asked for its list, then the app went to another server, or a relaunch failed and left
    /// the old page on screen.
    func testALateListNeverBringsBackAPageThatWasLeft() throws {
        var unread = signedIn("(3) Threebot")
        let late = try XCTUnwrap(unread.ticket)
        unread.left()
        XCTAssertNil(unread.ticket, "a list asked for from here on vouches for no page")
        unread.checked(late, signedIn: true)
        XCTAssertEqual(unread.count, 0)
        unread.titled("(4) Threebot")
        unread.checked(late, signedIn: true)
        XCTAssertEqual(unread.count, 0, "the old page goes on talking")
        unread.arrived()
        unread.titled("(1) Threebot")
        unread.checked(late, signedIn: true)
        XCTAssertEqual(unread.count, 0, "nor does it vouch for the next page")
        confirmSignIn(&unread)
        XCTAssertEqual(unread.count, 1)
    }

    /// `launch` returns early when the server does not come up, so the badge goes before it asks.
    func testARelaunchClearsTheBadgeBeforeItCanFail() throws {
        let file = try source("macos/Sources/ThreebotMac/Pairing.swift")
        let launch = try XCTUnwrap(file.components(separatedBy: "func launch(").last)
        let before = try XCTUnwrap(launch.components(separatedBy: "try await").first)
        XCTAssertNotEqual(before, launch)
        XCTAssertTrue(before.contains("\n        menuBarLeft()"))
    }

    func testAPagesFirstCountWaitsForItsSignIn() throws {
        var unread = QuickComposeUnread()
        unread.titled("(3) Threebot")
        XCTAssertEqual(unread.count, 0, "no page of the gateway yet")
        unread.arrived()
        XCTAssertNil(unread.beginCheck(), "nothing to show")
        unread.titled("(3) Threebot")
        XCTAssertEqual(unread.count, 0, "maybe only its saved copy")
        let ticket = try XCTUnwrap(unread.beginCheck())
        XCTAssertNil(unread.beginCheck(), "asked once")
        XCTAssertNil(unread.beginCheck(again: true))
        var ended = unread, offline = unread
        unread.checked(ticket, signedIn: true)
        XCTAssertEqual(unread.count, 3)
        ended.checked(ticket, signedIn: false)
        XCTAssertEqual(ended.count, 0, "the page goes on showing the last account's count")
        offline.checked(ticket, signedIn: nil)
        XCTAssertEqual(offline.count, 0, "nobody said that this is still the same sign-in")
        let again = try XCTUnwrap(offline.beginCheck(), "the page's next change asks again")
        offline.checked(again, signedIn: nil)
        XCTAssertEqual(offline.count, 0)
        offline.checked(try XCTUnwrap(offline.beginCheck(again: true), "and so does coming back to the app"), signedIn: true)
        XCTAssertEqual(offline.count, 3)
    }

    func testAnAnswerAboutAnEarlierPageSaysNothing() throws {
        var unread = QuickComposeUnread()
        unread.arrived()
        unread.titled("(3) Threebot")
        let old = try XCTUnwrap(unread.beginCheck())
        unread.left()
        unread.checked(old, signedIn: true)
        XCTAssertEqual(unread.count, 0)
        unread.arrived()
        unread.titled("(1) Threebot")
        unread.checked(old, signedIn: true)
        XCTAssertEqual(unread.count, 0)
        let ticket = try XCTUnwrap(unread.beginCheck())
        unread.checked(ticket, signedIn: true)
        XCTAssertEqual(unread.count, 1)
    }

    /// Two questions about one page: the list the popover asked for was sent before the sign-in ended.
    func testAYesFromBeforeANoComesTooLate() throws {
        var unread = signedIn("(3) Threebot", window: "oss")
        unread.noticed(tag: "oss", windowVisible: false)
        unread.popoverRead(["bench"])
        let early = try XCTUnwrap(unread.ticket), check = try XCTUnwrap(unread.beginCheck(again: true))
        unread.checked(check, signedIn: false)
        XCTAssertEqual(unread.count, 0)
        XCTAssertNotEqual(unread.ticket, early)
        XCTAssertEqual(unread.read, [])
        XCTAssertNil(unread.missed)
        for late in [early, check] {
            unread.checked(late, signedIn: true)
            XCTAssertEqual(unread.count, 0)
        }
        confirmSignIn(&unread)
        XCTAssertEqual(unread.count, 3, "asked for since")
    }

    /// AppKit's side: what ends with the sign-in, the server and the app.
    func testNothingIsLeftWaitingOnceTheAccountIs() throws {
        let icon = try source("macos/Sources/ThreebotMac/MenuBarIcon.swift")
        for name in ["func menuBarLeft()", "func menuBarSignedOut()"] {
            let body = try XCTUnwrap(icon.components(separatedBy: name).last?.components(separatedBy: "\n    }").first)
            XCTAssertTrue(body.contains("endMenuBarWork()"), name)
        }
        let end = try XCTUnwrap(icon.components(separatedBy: "func endMenuBarWork()").last?.components(separatedBy: "\n    }").first)
        for line in ["sessionCheck?.cancel()", "unreadDelay?.cancel()", "quickCompose?.stopConfirming()"] { XCTAssertTrue(end.contains(line), line) }
        let check = try XCTUnwrap(icon.components(separatedBy: "func checkMenuBarSession(").last?.components(separatedBy: "\n    }").first)
        XCTAssertTrue(check.contains("if signedIn == false {\n                self.menuBarSignedOut()"))
        let quit = try XCTUnwrap(try source("macos/Sources/ThreebotMac/main.swift").components(separatedBy: "func applicationWillTerminate(").last?.components(separatedBy: "\n    }").first)
        XCTAssertTrue(quit.contains("endMenuBarWork()"))
    }

    func testASignInThatEndsLaterClearsTheCountUntilThereIsANewOne() throws {
        var unread = signedIn("(2) Threebot")
        let again = try XCTUnwrap(unread.beginCheck(again: true))
        XCTAssertEqual(unread.count, 2, "it stays while asking")
        unread.checked(again, signedIn: nil)
        XCTAssertEqual(unread.count, 2)
        unread.checked(again, signedIn: false)
        XCTAssertEqual(unread.count, 0)
        let offline = try XCTUnwrap(unread.beginCheck(again: true))
        unread.checked(offline, signedIn: nil)
        XCTAssertEqual(unread.count, 0, "no answer signs nobody in")
        unread.titled("(1) Threebot")
        XCTAssertEqual(unread.count, 0)
        let next = try XCTUnwrap(unread.beginCheck(), "somebody signed in on the same page")
        unread.checked(next, signedIn: true)
        XCTAssertEqual(unread.count, 1)
        // As the popover learns it.
        unread.signedOut()
        XCTAssertEqual(unread.count, 0)
        unread.checked(next, signedIn: true)
        XCTAssertEqual(unread.count, 0, "an answer from before")
        confirmSignIn(&unread)
        XCTAssertEqual(unread.count, 1, "the popover's list came")
    }

    // MARK: The popover

    func testABotReadInThePopoverCountsNoMoreThoughThePageGoesOn() {
        var unread = signedIn("(3) Threebot")
        unread.popoverRead(["oss"])
        XCTAssertEqual(unread.count, 2)
        unread.popoverRead(["oss", "bench"])
        XCTAssertEqual(unread.count, 1)
        unread.titled("(4) Threebot")
        XCTAssertEqual(unread.count, 2, "a new one")
        unread.popoverRead(["bench"])
        XCTAssertEqual(unread.count, 3, "OSS has a newer reply")
        unread.titled("Threebot")
        XCTAssertEqual(unread.count, 0)
        XCTAssertEqual(unread.read, [], "nobody waits, so nobody is left to take off")
        unread.titled("(1) Threebot")
        XCTAssertEqual(unread.count, 1)
    }

    /// OSS was read in the popover, then the window came to show the other one. The title and the address
    /// change one after the other, either first.
    func testReadingTheOtherBotInTheWindowLeavesNobody() {
        for titleFirst in [true, false] {
            var unread = signedIn("(2) Threebot", window: "career")
            unread.popoverRead(["oss"])
            XCTAssertEqual(unread.count, 1)
            if titleFirst { unread.titled("(1) Threebot") }
            unread.windowShows("bench")
            unread.titled("(1) Threebot")
            XCTAssertEqual(unread.count, 0, "title first: \(titleFirst)")
            XCTAssertEqual(unread.read, ["oss"])
            unread.settled(by: ["oss"])
            XCTAssertEqual(unread.count, 0)
        }
    }

    func testReadingTheSameBotInTheWindowLeavesTheOther() {
        for titleFirst in [true, false] {
            var unread = signedIn("(2) Threebot", window: "career")
            unread.popoverRead(["oss"])
            XCTAssertEqual(unread.count, 1)
            if titleFirst { unread.titled("(1) Threebot") }
            unread.windowShows("oss")
            unread.titled("(1) Threebot")
            XCTAssertEqual(unread.count, 1, "Bench, title first: \(titleFirst)")
            XCTAssertFalse(unread.isDoubtful, "it is known for whom the count fell")
            // The popover still has OSS among those it read.
            unread.popoverRead(["oss"])
            XCTAssertEqual(unread.count, 1)
        }
    }

    /// OSS was read here, Bench was not, and OSS gets to work again: the title alone does not say who.
    func testAFallingTitleIsAskedAbout() {
        var unread = signedIn("(2) Threebot")
        unread.popoverRead(["oss"])
        XCTAssertFalse(unread.isDoubtful)
        unread.titled("(1) Threebot")
        XCTAssertTrue(unread.isDoubtful)
        XCTAssertEqual(unread.read, ["oss"], "whom to ask about")
        var state = popover()
        state.setDrawer(expanded: true)
        chat(&state, "oss", ["o1"], ["oss": .unread, "bench": .unread])
        draw(&state)
        state.close()
        XCTAssertEqual(state.readHere, ["oss"])
        chat(&state, "oss", ["o1"], ["oss": .working, "bench": .unread])
        unread.popoverRead(state.readHere)
        XCTAssertEqual(unread.count, 1, "Bench")
        XCTAssertFalse(unread.isDoubtful)
        unread.titled("(2) Threebot")
        XCTAssertEqual(unread.count, 2, "and OSS's new reply")
    }

    func testAnAnnouncedReplyCountsThoughTheOneBeforeWasRead() {
        var unread = signedIn("(2) Threebot")
        unread.popoverRead(["oss", "bench"])
        XCTAssertEqual(unread.count, 0)
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 1)
        unread.noticed(tag: "bench", windowVisible: true)
        XCTAssertEqual(unread.count, 2)
    }

    // MARK: The Bot chosen in the window

    func testTheWindowsBotCountsOnceItFinishesUnseen() {
        var unread = signedIn("(1) Threebot", window: "oss")
        // The page counts the first two itself, and the last one is in view.
        for (tag, visible) in [("bench", false), ("waiting:oss:thread", false), ("", false), ("oss", true)] {
            unread.noticed(tag: tag, windowVisible: visible)
            XCTAssertNil(unread.missed, tag)
        }
        XCTAssertEqual(unread.count, 1)
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 2)
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 2, "one Bot, however many replies")
        unread.windowShows("oss")
        XCTAssertEqual(unread.count, 2)
        var seen = unread, moved = unread, read = unread, busy = unread, asks = unread, other = unread
        seen.windowSeen()
        XCTAssertEqual(seen.count, 1)
        moved.windowShows("bench")
        XCTAssertEqual(moved.count, 1, "the page counts OSS from here")
        read.popoverRead(["oss"])
        XCTAssertEqual(read.count, 1, "and Bench still waits")
        busy.popoverHeard(["oss": QuickComposePresence(activity: .working)])
        XCTAssertEqual(busy.count, 2, "at work again, or not yet known to be done: nobody read it")
        asks.popoverHeard(["oss": QuickComposePresence(activity: .waiting)])
        XCTAssertEqual(asks.count, 1, "the page counts a question itself")
        other.popoverHeard(["oss": QuickComposePresence(activity: .idle), "bench": QuickComposePresence(activity: .working)])
        XCTAssertEqual(other.count, 2, "idle is what the page calls the Bot it has chosen")
    }

    func testTheWindowsBotAloneAsksForTheSignInToo() throws {
        var unread = QuickComposeUnread()
        unread.arrived()
        unread.windowShows("oss")
        unread.titled("Threebot")
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 0)
        unread.checked(try XCTUnwrap(unread.beginCheck()), signedIn: true)
        XCTAssertEqual(unread.count, 1)
    }

    // MARK: With the popover's state

    private func message(_ id: String) -> QuickComposeChatMessage {
        QuickComposeChatMessage(id: id, role: .bot, text: id, at: nil)
    }

    private func chat(_ state: inout QuickComposeState, _ slug: String, _ ids: [String], _ activities: [String: QuickComposeActivity], now: ContinuousClock.Instant = .now) {
        state.apply(history: QuickComposeHistory(slug: slug, version: ids.joined(), loaded: true, messages: ids.map(message)),
                    presence: activities.mapValues { QuickComposePresence(activity: $0) }, epoch: state.epoch, now: now)
    }

    private func draw(_ state: inout QuickComposeState) {
        guard let slug = state.selected else { return }
        state.showed(QuickComposeEnd(slug: slug, newest: state.histories[slug]?.messages.last?.id, inView: true))
    }

    private func popover() -> QuickComposeState {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let bots = ["oss", "bench", "career"].map { QuickComposeBot(slug: $0, name: $0, pinned: false, primary: $0 == "oss") }
        state.apply(bots: bots, ticket: state.beginLoad())
        state.select("oss")
        state.opened()
        return state
    }

    /// The popover's state and the icon's count as the app joins them: nothing else tells the count.
    private func joined(_ title: String, window: String? = nil) -> (store: QuickComposeStore, badge: Badge) {
        let store = QuickComposeStore(), badge = Badge(signedIn(title, window: window))
        store.state = popover()
        store.onRead = { badge.unread.popoverRead($0) }
        return (store, badge)
    }

    private final class Badge {
        var unread: QuickComposeUnread
        init(_ unread: QuickComposeUnread) { self.unread = unread }
        var count: Int { unread.count }
    }

    /// The page's notice, as `menuBarNoticed` passes it on.
    private func notice(_ slug: String, _ store: QuickComposeStore, _ badge: Badge, words: String? = nil, now: ContinuousClock.Instant = .now) {
        if store.state.finished(slug, words: words, inWindow: slug == badge.unread.windowBot, now: now) {
            badge.unread.noticed(tag: slug, windowVisible: false)
        }
        store.state.missed(inWindow: badge.unread.missed)
    }

    func testOpeningAChatThatIsAlreadyLaidOutTakesTheCountDown() {
        let (store, badge) = joined("(2) Threebot")
        chat(&store.state, "oss", ["o1"], ["oss": .unread, "bench": .unread])
        draw(&store.state)
        XCTAssertEqual(badge.count, 2, "nobody saw it behind the closed drawer")
        // The chat has drawn its end already, so nothing follows this.
        store.state.setDrawer(expanded: true)
        XCTAssertEqual(store.state.readHere, ["oss"])
        XCTAssertEqual(badge.count, 1)
        store.state.signOut()
        XCTAssertEqual(badge.unread.read, [])
    }

    func testTheCountWaitsUntilTheChatIsRevealed() {
        let (store, badge) = joined("(2) Threebot")
        chat(&store.state, "oss", ["o1"], ["oss": .unread, "bench": .unread])
        draw(&store.state)
        for _ in 0..<3 {
            store.state.setDrawer(expanded: true, revealing: true)
            draw(&store.state)
            XCTAssertEqual(badge.count, 2, "still sliding open")
            store.state.setDrawer(expanded: false)
            store.state.revealed()
            XCTAssertEqual(badge.count, 2, "turned around before anyone saw it")
        }
        store.state.setDrawer(expanded: true, revealing: true)
        store.state.revealed()
        XCTAssertEqual(badge.count, 1)
        XCTAssertEqual(badge.unread.read, ["oss"])
    }

    func testThePopoverKeepsItsStateWhereTheCountHearsOfIt() throws {
        let file = try source("macos/Sources/ThreebotMac/QuickComposePopover.swift")
        XCTAssertTrue(file.contains("set { store.state = newValue }"))
        XCTAssertTrue(file.contains("store.onRead = { [weak self] slugs in self?.app?.menuBarRead(slugs) }"))
        // An empty rectangle follows the icon's width; a copy of its bounds would not.
        XCTAssertTrue(file.contains("popover.show(relativeTo: .zero, of: anchor"))
        XCTAssertFalse(file.contains("anchor.bounds"))
    }

    /// The reply before is in view as the page announces the next, and the popover closes before the chat
    /// has it.
    func testAReplyAnnouncedJustBeforeTheCloseStillCounts() {
        for (title, window, activity) in [("Threebot", "oss", QuickComposeActivity.idle), ("(1) Threebot", "career", .unread)] {
            let (store, badge) = joined(title, window: window)
            chat(&store.state, "oss", ["o1"], ["oss": .idle])
            store.state.setDrawer(expanded: true)
            draw(&store.state)
            XCTAssertEqual(store.state.version(of: "oss"), "o1")
            if activity == .unread { chat(&store.state, "oss", ["o1"], ["oss": .unread]) }
            XCTAssertEqual(badge.count, 0, window)
            notice("oss", store, badge)
            XCTAssertEqual(badge.count, 1, window)
            XCTAssertEqual(store.state.version(of: "oss"), "", "asked for afresh")
            draw(&store.state)
            store.state.scrolled(.bottom(visible: true))
            XCTAssertEqual(badge.count, 1, "the old reply drawn again is not the new one")
            store.state.close()
            XCTAssertEqual(badge.count, 1, window)
            XCTAssertEqual(store.state.unconfirmed, ["oss"])
            // The answer to the one question the closed popover asks.
            chat(&store.state, "oss", ["o1", "o2"], ["oss": activity])
            draw(&store.state)
            XCTAssertEqual(store.state.unconfirmed, [])
            XCTAssertEqual(badge.count, 1, "nobody saw it")
            store.state.opened()
            store.state.missed(inWindow: badge.unread.missed)
            draw(&store.state)
            XCTAssertEqual(badge.count, 1, window)
            XCTAssertTrue(store.state.selectedUnread)
            store.state.setDrawer(expanded: true)
            XCTAssertEqual(badge.count, 0, "and now it is read")
        }
    }

    /// The page may answer with the chat it had: done, by its status, but without the announced reply.
    func testAChatFromBeforeTheNoticeDoesNotTakeTheReplyOff() {
        for (title, window, activity) in [("Threebot", "oss", QuickComposeActivity.idle), ("(1) Threebot", "career", .unread)] {
            for closes in [false, true] {
                let name = "\(window), closes: \(closes)"
                let (store, badge) = joined(title, window: window)
                chat(&store.state, "oss", ["o1"], ["oss": activity])
                store.state.setDrawer(expanded: true)
                draw(&store.state)
                XCTAssertEqual(badge.count, 0, name)
                notice("oss", store, badge)
                if closes { store.state.close() }
                for _ in 1...2 {
                    chat(&store.state, "oss", ["o1"], ["oss": activity])
                    draw(&store.state)
                    XCTAssertEqual(store.state.readHere, [], name)
                    XCTAssertEqual(store.state.unconfirmed, ["oss"], name)
                    XCTAssertEqual(badge.count, 1, name)
                }
                XCTAssertEqual(store.state.statuses["oss"]?.activity, .unread, "a dot, as the icon counts it")
                // The reply itself, which only an open chat shows to anybody.
                chat(&store.state, "oss", ["o1", "o2"], ["oss": activity])
                XCTAssertEqual(store.state.unconfirmed, [], name)
                XCTAssertEqual(badge.count, 1, name)
                draw(&store.state)
                XCTAssertEqual(badge.count, closes ? 1 : 0, name)
            }
        }
    }

    func testAVisitInTheWindowEndsTheWaitForAnAnnouncedReply() {
        var state = popover()
        state.setDrawer(expanded: true)
        chat(&state, "oss", ["o1"], ["oss": .unread])
        draw(&state)
        state.finished("oss")
        chat(&state, "oss", ["o1"], ["oss": .unread])
        XCTAssertEqual(state.unconfirmed, ["oss"])
        state.seenInWindow("oss")
        XCTAssertEqual(state.unconfirmed, [])
        XCTAssertEqual(state.readHere, [])
    }

    /// T3 speaks for the machine its socket reaches. What was read on another one stays read.
    func testAnotherMachinesStatusesLeaveWhatWasReadAlone() {
        let (store, badge) = joined("(2) Threebot")
        chat(&store.state, "oss", ["o1"], ["oss": .unread])
        store.state.setDrawer(expanded: true)
        draw(&store.state)
        XCTAssertEqual(badge.count, 1)
        store.state.select("bench")
        for activity in [QuickComposeActivity.working, .unread] {
            chat(&store.state, "bench", ["b1"], ["bench": activity])
            XCTAssertEqual(store.state.readHere, ["oss"])
            XCTAssertEqual(store.state.presence["oss"]?.activity, .unread)
            XCTAssertEqual(store.state.presence["bench"]?.activity, activity)
            XCTAssertEqual(store.state.statuses["oss"]?.activity, .idle)
            XCTAssertEqual(badge.count, 1)
        }
        draw(&store.state)
        XCTAssertEqual(store.state.readHere, ["oss", "bench"])
        XCTAssertEqual(badge.count, 0)
        // Its own machine's word still ends it, and so does the list.
        chat(&store.state, "oss", ["o1"], ["oss": .working])
        XCTAssertEqual(store.state.readHere, ["bench"])
        store.state.apply(bots: [QuickComposeBot(slug: "oss", name: "oss", pinned: false, primary: true)], ticket: store.state.beginLoad())
        XCTAssertNil(store.state.presence["bench"])
    }

    func testOnlyWordOfEveryBotReadHereSettlesADoubt() {
        var unread = signedIn("(3) Threebot")
        unread.popoverRead(["oss", "bench"])
        unread.titled("(2) Threebot")
        XCTAssertEqual(unread.doubtful, ["oss", "bench"])
        unread.settled(by: ["bench", "career"])
        XCTAssertEqual(unread.doubtful, ["oss"], "it is on another machine")
        unread.settled(by: ["oss"])
        XCTAssertFalse(unread.isDoubtful)
    }

    /// OSS did not answer in time. Then a notice for Bench has Bench alone asked about.
    func testABotThatDidNotAnswerStaysInDoubtThroughAnothersRound() throws {
        var unread = signedIn("(3) Threebot")
        unread.popoverRead(["oss", "bench"])
        unread.titled("(2) Threebot")
        unread.noticed(tag: "bench", windowVisible: false)
        XCTAssertEqual(unread.doubtful, ["oss"])
        unread.settled(by: ["bench"])
        XCTAssertTrue(unread.isDoubtful)
        XCTAssertEqual(unread.doubtful, ["oss"])
        // Another fall puts everybody read here in doubt again.
        unread.popoverRead(["oss", "bench"])
        unread.titled("(1) Threebot")
        XCTAssertEqual(unread.doubtful, ["oss", "bench"])
        let file = try source("macos/Sources/ThreebotMac/QuickComposePopover.swift")
        XCTAssertTrue(file.contains("onSettled = { [weak self] slugs in self?.app?.menuBarSettled(by: slugs) }"))
    }

    func testAnAnnouncedReplyThatWasReadAlreadyGoesOnceItsChatSaysSo() {
        let (store, badge) = joined("Threebot", window: "oss")
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": .idle])
        chat(&store.state, "oss", ["o1"], ["oss": .working])
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
        draw(&store.state)
        // The page's notice comes after its chat.
        notice("oss", store, badge)
        XCTAssertEqual(badge.count, 1)
        XCTAssertNotEqual(store.state.statuses["oss"]?.activity, .unread, "no dot for the moment, on a chat in view")
        // Still the statuses from before it finished: these say nothing yet.
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .working])
        XCTAssertEqual(badge.count, 1)
        XCTAssertEqual(store.state.unconfirmed, ["oss"], "a close from here asks once more")
        XCTAssertEqual(store.state.version(of: "oss"), "o1o2", "afresh only once, then what is new")
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
        XCTAssertEqual(badge.count, 0)
        // The next one is new again, and the chat from before it does not hold it.
        store.state.missed(inWindow: badge.unread.missed)
        notice("oss", store, badge)
        XCTAssertEqual(badge.count, 1)
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
        XCTAssertEqual(badge.count, 1)
    }

    /// OSS's last reply was read here and never announced, or announced and its chat not asked for yet, as
    /// the next notice comes: the chat with that last reply does not hold the new one.
    func testANoticeIsAboutTheLatestTurnAlone() {
        for announcedBefore in [false, true] {
            let (store, badge) = joined("Threebot", window: "oss")
            store.state.setDrawer(expanded: true)
            chat(&store.state, "oss", ["o1"], ["oss": .idle])
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
            draw(&store.state)
            if announcedBefore { notice("oss", store, badge) } else { chat(&store.state, "oss", ["o1", "o2"], ["oss": .working]) }
            notice("oss", store, badge)
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
            XCTAssertEqual(badge.count, 1, "announced before: \(announcedBefore)")
            XCTAssertEqual(store.state.unconfirmed, ["oss"])
            chat(&store.state, "oss", ["o1", "o2", "o3"], ["oss": .idle])
            draw(&store.state)
            XCTAssertEqual(badge.count, 0)
        }
    }

    /// The two ways OSS's replies come: it is chosen in the window, which the page never counts, or it is not.
    private let places: [(title: String, window: String, done: QuickComposeActivity)] = [("Threebot", "oss", .idle), ("(1) Threebot", "career", .unread)]

    /// `o2` came after `o1` and was read in the open chat, at `now`.
    private func readLive(_ place: (title: String, window: String, done: QuickComposeActivity), now: ContinuousClock.Instant,
                          during activity: QuickComposeActivity? = nil) -> (store: QuickComposeStore, badge: Badge) {
        let (store, badge) = joined(place.title, window: place.window)
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": place.done], now: now)
        if let activity { chat(&store.state, "oss", ["o1"], ["oss": activity], now: now) }
        chat(&store.state, "oss", ["o1", "o2"], ["oss": place.done], now: now)
        draw(&store.state)
        XCTAssertEqual(badge.count, 0)
        return (store, badge)
    }

    /// The popover closes right after the reply was read, and its notice comes then.
    func testTheLateNoticeOfAReplyJustReadCountsNothing() {
        let start = ContinuousClock.now
        for place in places {
            for during in [nil, QuickComposeActivity.working] {
                for closes in [true, false] {
                    let (store, badge) = readLive(place, now: start, during: during)
                    if closes { store.state.close(now: start + .milliseconds(100)) }
                    notice("oss", store, badge, words: "o2", now: start + .milliseconds(300))
                    XCTAssertEqual(badge.count, 0, "\(place.window), closes: \(closes)")
                    XCTAssertEqual(store.state.unconfirmed, [], "nothing to ask")
                }
                // A notice that does not say what the reply was: the chat tells, asked for once.
                for words in ["Finished", "Messaged Bench: hi", nil] {
                    let (store, badge) = readLive(place, now: start, during: during)
                    store.state.close(now: start + .milliseconds(100))
                    notice("oss", store, badge, words: words, now: start + .milliseconds(300))
                    XCTAssertEqual(store.state.unconfirmed, ["oss"])
                    chat(&store.state, "oss", ["o1", "o2"], ["oss": place.done], now: start + .milliseconds(400))
                    XCTAssertEqual(store.state.unconfirmed, [])
                    XCTAssertEqual(badge.count, 0, "\(place.window), \(words ?? "no words")")
                }
            }
        }
    }

    /// The reply came with the popover open and its chat closed: known here, but read by nobody.
    func testTheNoticeOfAReplyThatCameUnreadCounts() {
        let start = ContinuousClock.now
        let (store, badge) = joined("Threebot", window: "oss")
        chat(&store.state, "oss", ["o1"], ["oss": .idle], now: start)
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle], now: start)
        draw(&store.state)
        notice("oss", store, badge, words: "o2", now: start + .milliseconds(200))
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle], now: start + .milliseconds(300))
        XCTAssertEqual(badge.count, 1)
        XCTAssertEqual(store.state.unconfirmed, [])
        store.state.setDrawer(expanded: true)
        XCTAssertEqual(badge.count, 0)
    }

    /// Read before the page called it unread: it starts to count then, so the Bot is asked about.
    func testAReplyReadBeforeThePageCountsItIsAskedAbout() {
        let start = ContinuousClock.now
        let (store, badge) = joined("Threebot", window: "career")
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": .working], now: start)
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .working], now: start)
        draw(&store.state)
        store.state.close(now: start)
        badge.unread.titled("(1) Threebot")
        notice("oss", store, badge, words: "o2", now: start + .milliseconds(200))
        XCTAssertEqual(store.state.unconfirmed, ["oss"])
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .unread], now: start + .milliseconds(300))
        XCTAssertEqual(store.state.readHere, ["oss"])
        XCTAssertEqual(badge.count, 0)
    }

    /// `o2` was read live and never announced. Later `o3` is, before anything else says that OSS worked,
    /// and the page answers with the chat it had.
    func testALaterNoticeIsNeverTakenForAReplyReadBefore() {
        let start = ContinuousClock.now
        // Late, whatever it says ("Done." twice), and at once, in other words.
        let notices: [(Duration, String?)] = [(.seconds(3), nil), (.seconds(3), "Finished"), (.seconds(4), "o2"), (.seconds(600), "o3"), (.milliseconds(300), "o3")]
        for place in places {
            for (delay, words) in notices {
                for closes in [false, true] {
                    let name = "\(place.window), \(delay), \(words ?? "no words"), closes: \(closes)", now = start + delay
                    let (store, badge) = readLive(place, now: start)
                    if closes { store.state.close(now: start + .milliseconds(100)) }
                    notice("oss", store, badge, words: words, now: now)
                    XCTAssertEqual(badge.count, 1, name)
                    chat(&store.state, "oss", ["o1", "o2"], ["oss": place.done], now: now)
                    draw(&store.state)
                    XCTAssertEqual(badge.count, 1, name)
                    XCTAssertEqual(store.state.unconfirmed, ["oss"], name)
                    chat(&store.state, "oss", ["o1", "o2", "o3"], ["oss": place.done], now: now)
                    draw(&store.state)
                    XCTAssertEqual(store.state.unconfirmed, [], name)
                    XCTAssertEqual(badge.count, closes ? 1 : 0, name)
                }
            }
        }
    }

    /// Read while the Bot was still at it. The popover closes, so nobody sees whether more came.
    func testATurnLeftUnfinishedIsKnownByItsWordsAlone() {
        let start = ContinuousClock.now, place = places[0]
        for (words, delay, count) in [("o2", 1, 0), ("Finished", 1, 1), ("o2b", 1, 1), ("o2", 4, 1)] {
            let (store, badge) = joined(place.title, window: place.window)
            store.state.setDrawer(expanded: true)
            chat(&store.state, "oss", ["o1"], ["oss": .working], now: start)
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .working], now: start)
            draw(&store.state)
            store.state.close(now: start)
            notice("oss", store, badge, words: words, now: start + .seconds(delay))
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle], now: start + .seconds(delay))
            XCTAssertEqual(badge.count, count, "\(words) after \(delay) s")
        }
    }

    /// What was new to the popover as it opened may be long done: only its own words make a notice about it.
    func testAReplyFoundOnOpeningIsNotJustDone() {
        let start = ContinuousClock.now
        for (words, count) in [("o2", 0), ("Finished", 1)] {
            let (store, badge) = joined("Threebot", window: "oss")
            chat(&store.state, "oss", ["o1"], ["oss": .idle], now: start)
            store.state.close(now: start)
            store.state.opened()
            store.state.setDrawer(expanded: true)
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle], now: start + .seconds(60))
            draw(&store.state)
            notice("oss", store, badge, words: words, now: start + .seconds(61))
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle], now: start + .seconds(61))
            XCTAssertEqual(badge.count, count, words)
        }
    }

    func testANoticesWordsAreTheStartOfTheReply() throws {
        func are(_ words: String?, _ reply: String) -> Bool? { QuickComposeNoticeWords.are(words, of: reply) }
        for words in [nil, "", "Finished", "Messaged Bench: Done."] { XCTAssertNil(are(words, "Done.")) }
        XCTAssertEqual(are("\u{1F44D}", "Done."), false)
        XCTAssertEqual(are("\u{1F44D}", "\u{1F44D}"), true)
        XCTAssertEqual(are("Balance: -10", "Balance: +10"), false, "meaningful punctuation must distinguish replies")
        XCTAssertEqual(are("Balance: +10", "Balance: +10"), true)
        XCTAssertEqual(are("Done.", "Done."), true)
        XCTAssertEqual(are("Done.", "Done. And more."), false, "shorter than a notice may be, it is the whole reply")
        XCTAssertEqual(are("Not done.", "Done."), false)
        let marked = "## All **set**\n\n- See [the PR](https://example.com/pull/1) ![shot](/a/b.png)\n> `ok`\n```swift\nlet a_b = 1\n```\n<t3-thread:abc>"
        XCTAssertEqual(are("All set See the PR ok let a_b = 1", marked), true)
        XCTAssertEqual(are("Hi", "From Bench: Hi"), true)
        let long = String(repeating: "word ", count: 60)
        XCTAssertEqual(are(String(long.prefix(140)), long), true)
        XCTAssertEqual(are(String(long.prefix(139)), long), false)
        XCTAssertEqual(are(String(long.prefix(135)) + "other", long), false)
        // Regression: Balance: +10 read live, then Balance: -10 announced within 3s must not be swallowed.
        let start = ContinuousClock.now
        for place in places {
            let (store, badge) = joined(place.title, window: place.window)
            store.state.setDrawer(expanded: true)
            let m1 = QuickComposeChatMessage(id: "o1", role: .bot, text: "o1", at: nil)
            let m2 = QuickComposeChatMessage(id: "o2", role: .bot, text: "Balance: +10", at: nil)
            let m3 = QuickComposeChatMessage(id: "o3", role: .bot, text: "Balance: -10", at: nil)
            store.state.apply(history: QuickComposeHistory(slug: "oss", version: "1", loaded: true, messages: [m1]), presence: ["oss": QuickComposePresence(activity: .working)], epoch: store.state.epoch, now: start)
            store.state.apply(history: QuickComposeHistory(slug: "oss", version: "2", loaded: true, messages: [m1, m2]), presence: ["oss": QuickComposePresence(activity: place.done)], epoch: store.state.epoch, now: start)
            draw(&store.state)
            notice("oss", store, badge, words: "Balance: -10", now: start + .milliseconds(300))
            XCTAssertEqual(badge.count, 1, place.window)
            store.state.apply(history: QuickComposeHistory(slug: "oss", version: "2", loaded: true, messages: [m1, m2]), presence: ["oss": QuickComposePresence(activity: place.done)], epoch: store.state.epoch, now: start + .milliseconds(400))
            draw(&store.state)
            XCTAssertEqual(badge.count, 1, place.window)
            XCTAssertEqual(store.state.unconfirmed, ["oss"], place.window)
            store.state.apply(history: QuickComposeHistory(slug: "oss", version: "3", loaded: true, messages: [m1, m2, m3]), presence: ["oss": QuickComposePresence(activity: place.done)], epoch: store.state.epoch, now: start + .milliseconds(500))
            draw(&store.state)
            XCTAssertEqual(store.state.unconfirmed, [], place.window)
            XCTAssertEqual(badge.count, 0, place.window)
        }
        // The page's side, and the gateway's.
        XCTAssertTrue(try source("web/src/store/threadNotifications.ts").contains(#"return notify(bot, fresh ? preview.text.slice(0, \#(QuickComposeNoticeWords.length)) : "Finished", "finished", completed.id);"#))
        let preview = try XCTUnwrap(try source("server/thread-meta.mts").components(separatedBy: "export function previewText(").last?.components(separatedBy: "\n}").first)
        XCTAssertEqual(preview.components(separatedBy: ".replace(").count - 1, 10, "a new rule there may need one in QuickComposeNoticeWords")
        XCTAssertTrue(try source("macos/Sources/ThreebotMac/main.swift").contains("menuBarNoticed(tag: tag, words: content.body)"))
    }

    /// A turn that nobody saw begin, as it was short or the popover opened into it.
    func testAReplyReadBeforeItsNoticeNeedsNoTurnSeen() {
        for first in [QuickComposeActivity.idle, .working] {
            let (store, badge) = joined("Threebot", window: "oss")
            store.state.setDrawer(expanded: true)
            chat(&store.state, "oss", ["o1"], ["oss": first])
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
            draw(&store.state)
            notice("oss", store, badge)
            chat(&store.state, "oss", ["o1", "o2"], ["oss": .idle])
            XCTAssertEqual(badge.count, 0)
        }
    }

    func testAReplyStillBeingWrittenIsReadWhenItIsWhole() {
        func written(_ state: inout QuickComposeState, streaming: Bool) {
            let reply = QuickComposeChatMessage(id: "o1", role: .bot, text: "o1", at: nil, streaming: streaming)
            state.apply(history: QuickComposeHistory(slug: "oss", version: streaming ? "a" : "b", loaded: true, messages: [reply]),
                        presence: ["oss": QuickComposePresence(activity: streaming ? .working : .unread)], epoch: state.epoch)
        }
        for closes in [false, true] {
            let (store, badge) = joined("(1) Threebot")
            store.state.setDrawer(expanded: true)
            written(&store.state, streaming: true)
            draw(&store.state)
            if closes { store.state.close() }
            written(&store.state, streaming: false)
            XCTAssertEqual(badge.count, closes ? 1 : 0, "closes: \(closes)")
        }
    }

    func testReadingOneBotAfterAnotherTakesTheCountDown() {
        var state = popover(), unread = signedIn("(2) Threebot")
        func sync() { unread.popoverRead(state.readHere) }
        let both: [String: QuickComposeActivity] = ["oss": .unread, "bench": .unread, "career": .idle]
        chat(&state, "oss", ["o1"], both)
        sync()
        XCTAssertEqual(unread.count, 2, "opening the popover reads nothing")
        draw(&state)
        sync()
        XCTAssertEqual(unread.count, 2, "nor does a chat laid out behind the closed drawer")
        state.setDrawer(expanded: true)
        draw(&state)
        sync()
        XCTAssertEqual(state.readHere, ["oss"])
        XCTAssertEqual(unread.count, 1)
        // The next Bot: OSS keeps no dot behind it, as the icon does not count it.
        state.select("bench")
        XCTAssertEqual(state.statuses["oss"]?.activity, .idle)
        XCTAssertEqual(state.statuses["bench"]?.activity, .unread)
        XCTAssertEqual(state.presence["oss"]?.activity, .unread, "the page's word stays what it was")
        chat(&state, "bench", ["b1"], both)
        draw(&state)
        sync()
        XCTAssertEqual(unread.count, 0)
        // OSS works and answers again while Bench is on screen.
        chat(&state, "bench", ["b1"], ["oss": .working, "bench": .unread, "career": .idle])
        unread.titled("(1) Threebot")
        sync()
        XCTAssertEqual(unread.count, 0)
        chat(&state, "bench", ["b1"], both)
        unread.titled("(2) Threebot")
        sync()
        XCTAssertEqual(unread.count, 1)
        XCTAssertEqual(state.statuses["oss"]?.activity, .unread)
    }

    func testAReplyThatEndsInTheOpenChatIsRead() {
        var state = popover()
        state.setDrawer(expanded: true)
        chat(&state, "oss", ["o1", "o2"], ["oss": .working])
        draw(&state)
        XCTAssertEqual(state.readHere, [])
        chat(&state, "oss", ["o1", "o2"], ["oss": .unread])
        XCTAssertEqual(state.readHere, ["oss"], "it was in view as it came")
        chat(&state, "oss", ["o1", "o2", "o3"], ["oss": .unread])
        XCTAssertEqual(state.readHere, [], "this one was not drawn yet")
        draw(&state)
        XCTAssertEqual(state.readHere, ["oss"])
        state.setDrawer(expanded: false)
        XCTAssertEqual(state.readHere, ["oss"], "closing the chat brings nothing back")
    }

    func testTheNextOpeningTrustsOnlyWhatDidNotMove() {
        var state = popover(), unread = signedIn("(2) Threebot")
        let both: [String: QuickComposeActivity] = ["oss": .unread, "bench": .unread]
        state.setDrawer(expanded: true)
        chat(&state, "oss", ["o1"], both)
        draw(&state)
        state.select("bench")
        unread.popoverRead(state.readHere)
        XCTAssertEqual(unread.count, 1)
        // Closed: OSS works and answers again, and nobody could be asked about it.
        state.close()
        unread.titled("(1) Threebot")
        unread.titled("(2) Threebot")
        XCTAssertTrue(unread.isDoubtful)
        var known = state
        known.opened()
        known.keepReadHere(["oss"])
        XCTAssertEqual(known.readHere, ["oss"], "without a doubt it stays read")
        state.opened()
        state.keepReadHere([])
        chat(&state, "bench", ["b1"], both)
        unread.popoverRead(state.readHere)
        XCTAssertEqual(unread.count, 2, "OSS's old reply hides no newer one")
        XCTAssertEqual(state.statuses["oss"]?.activity, .unread)
    }

    func testTheMissedBotIsUnreadInThePopoverToo() {
        var state = popover(), unread = signedIn("Threebot", window: "oss")
        chat(&state, "oss", ["o1"], ["oss": .idle])
        unread.noticed(tag: "oss", windowVisible: false)
        state.missed(inWindow: unread.missed)
        XCTAssertEqual(state.statuses["oss"]?.activity, .unread)
        XCTAssertTrue(state.selectedUnread)
        var seen = state
        seen.missed(inWindow: nil)
        XCTAssertEqual(seen.statuses["oss"]?.activity, .idle, "seen in the window")
        XCTAssertFalse(seen.selectedUnread)
        state.setDrawer(expanded: true)
        draw(&state)
        XCTAssertEqual(state.readHere, ["oss"])
        XCTAssertEqual(state.statuses["oss"]?.activity, .idle)
        unread.popoverRead(state.readHere)
        XCTAssertEqual(unread.count, 0)
        state.missed(inWindow: unread.missed)
        XCTAssertEqual(state.readHere, [])
        XCTAssertEqual(state.statuses["oss"]?.activity, .idle)
        XCTAssertFalse(state.selectedUnread)
        // The next reply it misses is new again, whatever was read before.
        state.missed(inWindow: "oss")
        XCTAssertEqual(state.readHere, [])
        XCTAssertEqual(state.statuses["oss"]?.activity, .unread)
    }

    func testWhatWasReadGoesWithTheAccountTheGatewayAndTheBot() {
        var state = popover()
        state.setDrawer(expanded: true)
        chat(&state, "oss", ["o1"], ["oss": .unread])
        draw(&state)
        state.missed(inWindow: "bench")
        XCTAssertEqual(state.readHere, ["oss"])
        var out = state, stopped = state, moved = state, reloaded = state, unlisted = state
        out.signOut()
        stopped.reset()
        moved.bind(origin: "bbbbbbbbbbbbbbbb")
        reloaded.pageReloaded()
        for state in [out, stopped, moved, reloaded] {
            XCTAssertEqual(state.readHere, [])
            XCTAssertNil(state.missedInWindow)
            XCTAssertTrue(state.statuses.isEmpty)
        }
        unlisted.apply(bots: [QuickComposeBot(slug: "bench", name: "bench", pinned: false, primary: false)], ticket: unlisted.beginLoad())
        XCTAssertEqual(unlisted.readHere, [])
    }

    // MARK: The icon

    func testTheBadgeCountsToNine() {
        XCTAssertNil(QuickComposeMenuBarGlyph.label(for: 0))
        XCTAssertNil(QuickComposeMenuBarGlyph.label(for: -1))
        for count in 1...9 { XCTAssertEqual(QuickComposeMenuBarGlyph.label(for: count), String(count)) }
        for count in [10, 11, 99, 1_000] { XCTAssertEqual(QuickComposeMenuBarGlyph.label(for: count), "9+") }
    }

    func testWithNothingUnreadTheIconIsTheCalmTemplate() {
        let glyph = QuickComposeMenuBarGlyph(unread: 0)
        XCTAssertTrue(glyph.isTemplate)
        XCTAssertEqual(glyph.expression, .calm)
        XCTAssertNil(glyph.badge)
        XCTAssertEqual([glyph.width, QuickComposeMenuBarGlyph.height], [18, 18])
        XCTAssertEqual(glyph.tilt, 0)
        XCTAssertEqual(glyph.accessibilityLabel, "Threebot")
    }

    func testUnreadTheIconSmilesUnderItsBadge() {
        for (count, width, label) in [(1, 25.0, "Threebot, 1 unread"), (3, 25, "Threebot, 3 unread"), (9, 25, "Threebot, 9 unread"), (10, 30, "Threebot, 9+ unread")] {
            let glyph = QuickComposeMenuBarGlyph(unread: count)
            XCTAssertFalse(glyph.isTemplate, "a template would lose the blue")
            XCTAssertEqual(glyph.expression, .alert)
            XCTAssertNotEqual(glyph.tilt, 0)
            XCTAssertLessThanOrEqual(abs(glyph.tilt), 10, "a small tilt")
            XCTAssertEqual(glyph.width, width)
            XCTAssertEqual(glyph.accessibilityLabel, label)
        }
        XCTAssertGreaterThanOrEqual(QuickComposeMenuBarGlyph.badgeColor.color.contrast(with: QuickComposeColor(hex: 0xFFFFFF)), 4.5)
        XCTAssertEqual(QuickComposeMenuBarGlyph.badgeColor.alpha, 1)
    }

    /// How far a point is outside a capsule or rounded rectangle; negative inside.
    private func outside(_ point: QuickComposePoint, _ part: QuickComposeMenuBarIcon.Capsule) -> Double {
        let x = abs(point.x - part.x - part.width / 2) - (part.width / 2 - part.radius)
        let y = abs(point.y - part.y - part.height / 2) - (part.height / 2 - part.radius)
        return hypot(max(x, 0), max(y, 0)) + min(max(x, y), 0) - part.radius
    }

    func testNothingOfTheIconIsCutOffOrRunsIntoTheBadge() throws {
        let head = QuickComposeMenuBarIcon.head, center = QuickComposeMenuBarGlyph.center
        for count in [1, 9, 10] {
            let glyph = QuickComposeMenuBarGlyph(unread: count), badge = try XCTUnwrap(glyph.badge)
            XCTAssertEqual(badge.radius, badge.height / 2)
            XCTAssertGreaterThanOrEqual(badge.y, 0)
            XCTAssertLessThanOrEqual(badge.y + badge.height, QuickComposeMenuBarGlyph.height)
            XCTAssertLessThanOrEqual(badge.x + badge.width, glyph.width)
            for side in [badge.x, badge.y, badge.width, badge.height, glyph.width] { XCTAssertEqual(side, side.rounded(), "sharp on a plain display") }
            let angle = glyph.tilt * .pi / 180
            func turned(_ point: QuickComposePoint) -> QuickComposePoint {
                let x = point.x - center.x, y = point.y - center.y
                return QuickComposePoint(x: center.x + x * cos(angle) - y * sin(angle), y: center.y + x * sin(angle) + y * cos(angle))
            }
            for corner in [(head.x + head.radius, head.y + head.radius), (head.x + head.width - head.radius, head.y + head.radius),
                           (head.x + head.radius, head.y + head.height - head.radius), (head.x + head.width - head.radius, head.y + head.height - head.radius)] {
                let point = turned(QuickComposePoint(x: corner.0, y: corner.1))
                for room in [point.x, point.y, QuickComposeMenuBarGlyph.height - point.y, glyph.width - point.x] { XCTAssertGreaterThanOrEqual(room, head.radius) }
            }
            for smile in QuickComposeMenuBarGlyph.smiles {
                XCTAssertGreaterThan(smile.top.y, smile.left.y)
                for step in stride(from: 0.0, through: 1, by: 0.05) {
                    // The curve through the top, as it is drawn.
                    let bend = QuickComposePoint(x: 2 * smile.top.x - (smile.left.x + smile.right.x) / 2, y: 2 * smile.top.y - (smile.left.y + smile.right.y) / 2)
                    func along(_ a: Double, _ b: Double, _ c: Double) -> Double { (1 - step) * (1 - step) * a + 2 * step * (1 - step) * b + step * step * c }
                    let point = QuickComposePoint(x: along(smile.left.x, bend.x, smile.right.x), y: along(smile.left.y, bend.y, smile.right.y))
                    let pen = QuickComposeMenuBarGlyph.Smile.pen / 2
                    XCTAssertLessThan(outside(point, head) + pen, -1, "inside the head")
                    XCTAssertGreaterThan(outside(turned(point), badge) - pen, QuickComposeMenuBarGlyph.gap, "clear of the badge and its gap")
                }
            }
            XCTAssertGreaterThan(QuickComposeMenuBarGlyph.smiles[1].left.x - QuickComposeMenuBarGlyph.smiles[0].right.x - QuickComposeMenuBarGlyph.Smile.pen, 1.25, "two eyes, not one line, on a plain display")
        }
    }
}
