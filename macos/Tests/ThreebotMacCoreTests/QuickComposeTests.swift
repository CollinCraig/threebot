import Foundation
import XCTest
@testable import ThreebotMacCore

final class QuickComposeTests: XCTestCase {
    private let control = QuickComposeHotKey.control
    private let option = QuickComposeHotKey.option
    private let shift = QuickComposeHotKey.shift
    private let command = QuickComposeHotKey.command

    // MARK: Shortcut

    func testStandardShortcutIsControlShiftSpace() {
        let standard = QuickComposeHotKey.standard
        XCTAssertEqual(standard.keyCode, 49)
        XCTAssertEqual(standard.modifiers, control | shift)
        XCTAssertEqual(standard.storageValue, "control+shift+space")
        XCTAssertEqual(standard.displayName, "\u{2303}\u{21E7}Space")
        XCTAssertTrue(standard.isAllowedGlobally)
    }

    func testEveryPresetRoundTripsAndIsAllowed() {
        XCTAssertEqual(Set(QuickComposeHotKey.presets).count, QuickComposeHotKey.presets.count)
        for preset in QuickComposeHotKey.presets {
            XCTAssertEqual(QuickComposeHotKey.parse(preset.storageValue), preset, preset.storageValue)
            XCTAssertTrue(preset.isAllowedGlobally, preset.storageValue)
            // macOS's next input source, and VoiceOver's key pair.
            XCTAssertNotEqual(preset.modifiers & (control | option), control | option, preset.storageValue)
        }
    }

    func testDisplayUsesAppleModifierOrder() {
        let all = QuickComposeHotKey(keyCode: 17, modifiers: command | shift | option | control)
        XCTAssertEqual(all?.displayName, "\u{2303}\u{2325}\u{21E7}\u{2318}T")
        XCTAssertEqual(all?.storageValue, "control+option+shift+command+t")
    }

    func testParseIgnoresCaseSpacesAndModifierOrder() {
        XCTAssertEqual(QuickComposeHotKey.parse(" Shift + CONTROL + Space "), .standard)
        XCTAssertEqual(QuickComposeHotKey.parse("command+period")?.keyCode, 47)
    }

    func testParseRefusesMalformedValues() {
        for value in ["", "space", "control+", "+space", "control+control+space", "hyper+space",
                      "control+option+f13", "control+option+space+shift", "control++space"] {
            XCTAssertNil(QuickComposeHotKey.parse(value), value)
        }
    }

    func testInitRefusesUnknownKeysAndBits() {
        XCTAssertNil(QuickComposeHotKey(keyCode: 999, modifiers: control))
        XCTAssertNil(QuickComposeHotKey(keyCode: 49, modifiers: 0))
        XCTAssertNil(QuickComposeHotKey(keyCode: 49, modifiers: control | 0x0001))
    }

    func testOptionOnlyShortcutsAreNotGlobal() {
        XCTAssertFalse(QuickComposeHotKey(keyCode: 49, modifiers: option)!.isAllowedGlobally)
        XCTAssertFalse(QuickComposeHotKey(keyCode: 49, modifiers: option | shift)!.isAllowedGlobally)
        XCTAssertTrue(QuickComposeHotKey(keyCode: 49, modifiers: option | command)!.isAllowedGlobally)
    }

    // MARK: Shortcut setting

    func testNothingStoredMeansStandard() {
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: nil), .standard)
    }

    func testOffIsRemembered() {
        XCTAssertNil(QuickComposeShortcutSetting.resolve(stored: "off"))
        XCTAssertEqual(QuickComposeShortcutSetting.storedValue(for: nil), "off")
    }

    func testUnreadableOrDisallowedValueFallsBackToStandard() {
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: "garbage"), .standard)
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: "option+space"), .standard)
    }

    func testStoredPresetComesBack() {
        let preset = QuickComposeHotKey.presets[2]
        let stored = QuickComposeShortcutSetting.storedValue(for: preset)
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: stored), preset)
    }

    func testHintNamesTheShortcut() {
        XCTAssertEqual(QuickComposeShortcutSetting.hint(for: .standard), "\u{2303}\u{21E7}Space opens this from anywhere")
    }

    // MARK: Draft

    func testDraftIsTrimmedAndLineEndingsNormalized() {
        XCTAssertEqual(QuickComposeMessage.check("  hi there \r\n\r\nsecond\rthird \n"), .ready("hi there \n\nsecond\nthird"))
    }

    func testBlankDraftIsEmpty() {
        XCTAssertEqual(QuickComposeMessage.check(""), .empty)
        XCTAssertEqual(QuickComposeMessage.check(" \n\t\r\n "), .empty)
    }

    func testOverlongDraftIsRefusedNotClipped() {
        let limit = QuickComposeMessage.maxCharacters
        XCTAssertEqual(QuickComposeMessage.check(String(repeating: "a", count: limit)), .ready(String(repeating: "a", count: limit)))
        XCTAssertEqual(QuickComposeMessage.check(String(repeating: "a", count: limit + 1)), .tooLong(limit + 1))
    }

    func testLengthCountsUTF16LikeThePage() {
        // One emoji is two UTF-16 units, as JavaScript's text.length counts it.
        let limit = QuickComposeMessage.maxCharacters
        let half = String(repeating: "\u{1F600}", count: limit / 2)
        XCTAssertEqual(QuickComposeMessage.check(half), .ready(half))
        XCTAssertEqual(QuickComposeMessage.check(half + "\u{1F600}"), .tooLong(limit + 2))
        XCTAssertEqual(QuickComposeMessage.check(half + "a"), .tooLong(limit + 1))
    }

    // MARK: Bots and selection

    func testBotNameFallsBackToSlug() {
        XCTAssertEqual(QuickComposeBot(slug: "oss", name: "  ").name, "oss")
        XCTAssertEqual(QuickComposeBot(slug: "oss", name: " OSS ").name, "OSS")
    }

    func testMenuTitlesTellApartBotsWithTheSameName() {
        let bots = [
            QuickComposeBot(slug: "oss", name: "Helper"),
            QuickComposeBot(slug: "threebot", name: "Threebot"),
            QuickComposeBot(slug: "helper-2", name: "helper"),
            QuickComposeBot(slug: "career", name: "Career"),
        ]
        let titles = QuickComposeBot.menuTitles(bots)
        XCTAssertEqual(titles, ["Helper (oss)", "Threebot", "helper (helper-2)", "Career"])
        XCTAssertEqual(Set(titles).count, titles.count, "every title distinct, so no item is dropped")
        XCTAssertEqual(QuickComposeBot.menuTitles([]), [])
    }

    func testStripPutsMainThenPinnedThenTheRest() {
        let bots = [
            QuickComposeBot(slug: "career", name: "Career"),
            QuickComposeBot(slug: "threebot", name: "Threebot", primary: true),
            QuickComposeBot(slug: "oss", name: "OSS", pinned: true),
            QuickComposeBot(slug: "school", name: "School"),
            QuickComposeBot(slug: "bench", name: "Bench", pinned: true),
            QuickComposeBot(slug: "oss", name: "OSS again"),
        ]
        let ordered = QuickComposeBot.ordered(bots)
        XCTAssertEqual(ordered.map(\.slug), ["threebot", "oss", "bench", "career", "school"])
        XCTAssertEqual(ordered[1].name, "OSS", "a repeated slug keeps its first entry")
        XCTAssertEqual(ordered.map(\.pinned), [false, true, true, false, false], "the main Bot leads whether it is pinned or not, as in the sidebar")
        let pinnedMain = QuickComposeBot.ordered([QuickComposeBot(slug: "a", name: "A", pinned: true), QuickComposeBot(slug: "m", name: "M", pinned: true, primary: true)])
        XCTAssertEqual(pinnedMain.map(\.slug), ["m", "a"])
        XCTAssertEqual(QuickComposeBot.ordered([]), [])
    }

    func testPopoverOpensOnPinnedThenMainThenFirst() {
        let plain = [QuickComposeBot(slug: "career", name: "Career"), QuickComposeBot(slug: "school", name: "School")]
        XCTAssertEqual(QuickComposeSelection.preferred(plain), "career")
        let withMain = plain + [QuickComposeBot(slug: "threebot", name: "Threebot", primary: true)]
        XCTAssertEqual(QuickComposeSelection.preferred(withMain), "threebot")
        let withPinned = withMain + [QuickComposeBot(slug: "oss", name: "OSS", pinned: true)]
        XCTAssertEqual(QuickComposeSelection.preferred(withPinned), "oss")
        XCTAssertNil(QuickComposeSelection.preferred([]))
    }

    func testOnlyAnExplicitPickOutlivesTheDefault() {
        let bots = [QuickComposeBot(slug: "oss", name: "OSS", pinned: true), QuickComposeBot(slug: "career", name: "Career")]
        XCTAssertEqual(QuickComposeSelection.resolve(current: "career", explicit: true, bots: bots), "career")
        XCTAssertEqual(QuickComposeSelection.resolve(current: "career", explicit: false, bots: bots), "oss",
                       "a selection nobody chose follows the pinned Bot")
        XCTAssertEqual(QuickComposeSelection.resolve(current: "gone", explicit: true, bots: bots), "oss")
        XCTAssertNil(QuickComposeSelection.resolve(current: "oss", explicit: true, bots: []))
    }

    // MARK: Page answer

    func testOutcomeParsesEveryReason() {
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": true]), .done)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": true, "queued": true]), .queued)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": true, "queued": "yes"]), .done)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "signedOut"]), .signedOut)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "unknownBot"]), .unknownBot)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "unsupported"]), .unsupported)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "notReady"]), .notReady)
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "failed", "message": " Offline "]), .failed("Offline"))
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "closed"]), .failed("Not sent. Your message is still here."))
    }

    func testOutcomeTreatsJunkAsFailure() {
        XCTAssertEqual(QuickComposeOutcome.parse(nil), .failed("Threebot did not answer."))
        XCTAssertEqual(QuickComposeOutcome.parse("ok"), .failed("Threebot did not answer."))
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": "true"]), .failed("Could not send."))
        XCTAssertEqual(QuickComposeOutcome.parse(["ok": false, "reason": "failed", "message": ""]), .failed("Could not send."))
    }

    func testOutcomeMessageIsBounded() {
        let long = String(repeating: "x", count: 1_000)
        guard case .failed(let reason) = QuickComposeOutcome.parse(["ok": false, "message": long]) else { return XCTFail() }
        XCTAssertEqual(reason.count, QuickComposeOutcome.maxReasonLength)
    }

    func testStatusTextAndOpenButton() {
        XCTAssertEqual(QuickComposeOutcome.done.sendStatus(botName: "OSS"), "Sent to OSS")
        XCTAssertFalse(QuickComposeOutcome.done.needsApp)
        XCTAssertEqual(QuickComposeOutcome.signedOut.sendStatus(botName: "OSS"), "Sign in to send")
        XCTAssertTrue(QuickComposeOutcome.signedOut.needsApp)
        XCTAssertTrue(QuickComposeOutcome.unsupported.needsApp)
        XCTAssertFalse(QuickComposeOutcome.failed("Offline").needsApp)
        XCTAssertEqual(QuickComposeOutcome.queued.sendStatus(botName: "OSS"), "Queued for OSS. It sends when Threebot reconnects.")
        XCTAssertFalse(QuickComposeOutcome.queued.needsApp)
    }

    func testNoStatusTextUsesADash() {
        let outcomes: [QuickComposeOutcome] = [.done, .queued, .signedOut, .unknownBot, .unsupported, .notReady, .failed("x")]
        for outcome in outcomes {
            let text = outcome.sendStatus(botName: "OSS")
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }

    // MARK: State

    private let bots = [QuickComposeBot(slug: "threebot", name: "Threebot", primary: true), QuickComposeBot(slug: "oss", name: "OSS", pinned: true)]

    private func loaded(origin: String = "aaaaaaaaaaaaaaaa") -> QuickComposeState {
        var state = QuickComposeState()
        state.bind(origin: origin)
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: bots, ticket: ticket))
        state.draft = "half written"
        return state
    }

    func testLoadOrdersTheStripAndOpensOnThePinnedBot() {
        let state = loaded()
        XCTAssertEqual(state.bots.map(\.slug), ["threebot", "oss"])
        XCTAssertEqual(state.selectedBot?.slug, "oss")
        XCTAssertFalse(state.explicitSelection)
    }

    // MARK: More Bots than fit

    private static let crowdList = ["quiet1", "new1", "main", "pin1", "quiet2", "asks", "new2", "pin2", "quiet3"].map {
        QuickComposeBot(slug: $0, name: $0, pinned: $0.hasPrefix("pin"), primary: $0 == "main")
    }
    private static let plainRow = ["main", "pin1", "pin2", "quiet1", "new1", "quiet2", "asks", "new2", "quiet3"]
    private static let frontRow = ["main", "pin1", "pin2", "new1", "asks", "new2", "quiet1", "quiet2", "quiet3"]
    private let waiting = ["new1": QuickComposeActivity.unread, "asks": .waiting, "new2": .unread, "quiet1": .idle, "quiet2": .working, "quiet3": .failed,
                           "main": .idle, "pin1": .idle, "pin2": .unread]

    /// The popover just opened on a list that just came.
    private func crowd(at now: ContinuousClock.Instant) -> QuickComposeState {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        state.opened(now: now)
        XCTAssertTrue(state.apply(bots: Self.crowdList, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        return state
    }

    private func answer(_ state: inout QuickComposeState, _ activities: [String: QuickComposeActivity], at now: ContinuousClock.Instant) {
        state.apply(history: history("pin1", [message("p1", .bot)]), presence: activities.mapValues { QuickComposePresence(activity: $0) }, epoch: state.epoch, now: now)
    }

    private func row(_ state: QuickComposeState) -> [String] { state.bots.map(\.slug) }

    func testTheFirstAnswerPutsWhoWaitsBeforeTheQuietOnes() {
        let now = ContinuousClock.now
        var state = crowd(at: now)
        XCTAssertEqual(row(state), Self.plainRow, "nobody has said yet who waits")
        XCTAssertEqual(state.selected, "pin1")
        answer(&state, waiting, at: now + .milliseconds(300))
        XCTAssertEqual(row(state), Self.frontRow, "pinned Bots keep their order, unread or not")
        XCTAssertEqual(state.selected, "pin1")
        // A row that fits is in the sidebar's order, whoever waits.
        var roomy = state
        roomy.arrange(crowded: false, now: now + .milliseconds(300))
        XCTAssertEqual(row(roomy), Self.plainRow)
        roomy.arrange(crowded: true, now: now + .milliseconds(300))
        XCTAssertEqual(row(roomy), Self.frontRow)
    }

    func testTheRowKeepsItsOrderWhileThePopoverIsOpen() {
        let now = ContinuousClock.now
        var state = crowd(at: now)
        answer(&state, waiting, at: now + .milliseconds(300))
        // Through the whole row with Tab, reading as it goes; others get news; the list is read again, with one Bot gone and one new.
        for step in 0..<9 {
            let next = QuickComposeCycle.next(.forward, from: state.selected, in: row(state))!
            XCTAssertEqual(next, Self.frontRow[(step + 2) % 9])
            XCTAssertTrue(state.select(next))
            answer(&state, waiting.merging(["quiet3": .unread, "new1": .idle]) { $1 }.merging([next: .idle]) { $1 }, at: now + .seconds(1))
            state.arrange(crowded: true, now: now + .seconds(1))
            XCTAssertEqual(row(state), Self.frontRow, next)
        }
        let list = Self.crowdList.filter { $0.slug != "asks" } + [QuickComposeBot(slug: "late", name: "late")]
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now + .seconds(1)))
        XCTAssertEqual(row(state), Self.frontRow.filter { $0 != "asks" } + ["late"])
        // Closing changes nothing; the next opening does.
        state.close(now: now + .seconds(2))
        answer(&state, ["quiet3": .unread, "new2": .idle, "new1": .idle], at: now + .seconds(2))
        XCTAssertEqual(row(state).firstIndex(of: "quiet3"), 7)
        state.opened(now: now + .seconds(9))
        XCTAssertEqual(row(state), ["main", "pin1", "pin2", "quiet3", "quiet1", "new1", "quiet2", "new2", "late"])
    }

    func testALateAnswerOrAPickLeavesTheRowAlone() {
        let now = ContinuousClock.now
        var late = crowd(at: now), picked = late, second = late
        answer(&late, waiting, at: now + QuickComposeState.arrangeGrace)
        XCTAssertEqual(row(late), Self.plainRow, "somebody may be reaching for a Bot by now")
        late.arrange(crowded: true, now: now + .seconds(3))
        XCTAssertEqual(row(late), Self.plainRow)
        XCTAssertTrue(picked.select("quiet2"))
        answer(&picked, waiting, at: now + .milliseconds(100))
        picked.arrange(crowded: true, now: now + .milliseconds(100))
        XCTAssertEqual(row(picked), Self.plainRow, "the person is on their way through it")
        // Only the first answer, and one that says nothing of any Bot is none.
        answer(&second, [:], at: now + .milliseconds(50))
        answer(&second, ["new2": .unread], at: now + .milliseconds(100))
        let once = row(second)
        XCTAssertEqual(once[3], "new2")
        answer(&second, waiting, at: now + .milliseconds(200))
        second.arrange(crowded: true, now: now + .milliseconds(200))
        XCTAssertEqual(row(second), once)
        // One that comes after a close waits for the next opening as well.
        var shut = crowd(at: now)
        shut.close(now: now + .milliseconds(50))
        answer(&shut, waiting, at: now + .milliseconds(100))
        XCTAssertEqual(row(shut), Self.plainRow)
        shut.opened(now: now + .seconds(5))
        XCTAssertEqual(row(shut), Self.frontRow)
    }

    func testTheOpeningBotDoesNotDependOnWhoWaits() {
        let now = ContinuousClock.now, list = (0..<9).map { QuickComposeBot(slug: "b\($0)", name: "b\($0)") }
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        state.apply(history: history("b0", [message("p1", .bot)]), presence: ["b5": QuickComposePresence(activity: .unread)], epoch: state.epoch, now: now)
        XCTAssertEqual(row(state).first, "b5")
        XCTAssertEqual(state.selected, "b0")
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        XCTAssertEqual(state.selected, "b0")
        XCTAssertEqual(row(state).first, "b5")
        // Nothing of it outlives the account.
        state.signOut()
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        XCTAssertEqual(row(state), list.map(\.slug))
    }

    func testSameGatewayKeepsEverything() {
        var state = loaded()
        let before = state
        XCTAssertFalse(state.bind(origin: "aaaaaaaaaaaaaaaa"))
        XCTAssertEqual(state, before)
    }

    func testServerSwitchClearsListSelectionDraftsAndChats() {
        var state = loaded()
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": QuickComposePresence(activity: .working)], epoch: state.epoch)
        let epoch = state.epoch
        XCTAssertTrue(state.bind(origin: "bbbbbbbbbbbbbbbb"))
        XCTAssertEqual(state.origin, "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertFalse(state.explicitSelection)
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertGreaterThan(state.epoch, epoch)
        XCTAssertFalse(state.isCurrent(epoch: epoch))
    }

    func testStopHostingClearsEvenWithoutAGateway() {
        var state = QuickComposeState()
        state.draft = "note"
        let epoch = state.epoch
        state.reset()
        XCTAssertEqual(state.draft, "")
        XCTAssertNil(state.origin)
        XCTAssertNotEqual(state.epoch, epoch)

        var hosted = loaded()
        hosted.apply(history: history("oss", [message("u1", .user)]), presence: [:], epoch: hosted.epoch)
        hosted.reset()
        XCTAssertTrue(hosted.bots.isEmpty)
        XCTAssertTrue(hosted.drafts.isEmpty)
        XCTAssertTrue(hosted.histories.isEmpty)
        XCTAssertNil(hosted.origin)
    }

    func testALateAvatarNeverComesBackForABotTheListDropped() {
        var state = loaded()
        let epoch = state.epoch
        XCTAssertTrue(state.acceptsAvatar(slug: "oss", version: nil, epoch: epoch))
        // The fetch for OSS is still out when a refresh drops OSS.
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad()))
        XCTAssertFalse(state.acceptsAvatar(slug: "oss", version: nil, epoch: epoch), "the dropped Bot's avatar is refused")
        XCTAssertTrue(state.acceptsAvatar(slug: "threebot", version: nil, epoch: epoch))
        XCTAssertFalse(state.acceptsAvatar(slug: "unknown", version: nil, epoch: epoch))
        state.signOut()
        XCTAssertFalse(state.acceptsAvatar(slug: "threebot", version: nil, epoch: epoch), "another account's fetch is refused")
        var other = loaded()
        let before = other.epoch
        other.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(other.apply(bots: bots, ticket: other.beginLoad()))
        XCTAssertFalse(other.acceptsAvatar(slug: "oss", version: nil, epoch: before), "another gateway's fetch is refused")
    }

    func testListFromOldGatewayIsRefused() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let ticket = state.beginLoad()
        state.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertFalse(state.apply(bots: bots, ticket: ticket))
        XCTAssertTrue(state.bots.isEmpty)
    }

    func testOlderLoadOnSameGatewayIsRefused() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let older = state.beginLoad()
        let newer = state.beginLoad()
        XCTAssertTrue(state.apply(bots: [bots[1]], ticket: newer))
        XCTAssertFalse(state.apply(bots: bots, ticket: older))
        XCTAssertEqual(state.bots, [bots[1]])
    }

    func testRefreshKeepsAnExplicitPickAndDropsDuplicates() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        XCTAssertTrue(state.explicitSelection)
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: bots + [bots[0]], ticket: ticket))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertEqual(state.bots.count, 2)
        XCTAssertEqual(state.draft, "", "Threebot has no draft of its own")
        XCTAssertEqual(state.drafts["oss"], "half written", "OSS keeps its draft while another Bot is picked")
    }

    func testRefreshFollowsANewlyPinnedBotUntilThePersonPicks() {
        var state = loaded()
        let pinnedNow = [QuickComposeBot(slug: "threebot", name: "Threebot", pinned: true, primary: true), QuickComposeBot(slug: "oss", name: "OSS")]
        XCTAssertTrue(state.apply(bots: pinnedNow, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "threebot", "nobody chose OSS, so the default moves")
        XCTAssertTrue(state.select("oss"))
        XCTAssertTrue(state.apply(bots: pinnedNow, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "oss", "a pick this session stays")
    }

    func testRefreshMovesOffADeletedBotAndDropsItsDraft() {
        var state = loaded()
        XCTAssertTrue(state.select("oss"))
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: ticket))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertFalse(state.explicitSelection, "the pick went with the Bot")
        XCTAssertNil(state.drafts["oss"])
    }

    func testDraftsArePerBot() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "for threebot"
        XCTAssertTrue(state.select("oss"))
        XCTAssertEqual(state.draft, "half written")
        state.draft = ""
        XCTAssertNil(state.drafts["oss"], "an emptied draft is forgotten")
        XCTAssertEqual(state.drafts["threebot"], "for threebot")
    }

    func testWatchAnswersAreKeptPerBotAndOnlyForThisGateway() {
        var state = loaded()
        let epoch = state.epoch
        XCTAssertEqual(state.apply(history: history("oss", [message("u1", .user)]), presence: [:], epoch: epoch), .reset)
        XCTAssertEqual(state.selectedHistory?.messages.map(\.id), ["u1"])
        XCTAssertNil(state.apply(history: history("stranger", []), presence: [:], epoch: epoch), "an unlisted Bot is refused")
        XCTAssertNil(state.apply(history: history("oss", []), presence: [:], epoch: epoch &+ 1), "another gateway's answer is refused")
        let change = state.apply(history: history("oss", [message("u1", .user), message("b1", .bot)], version: "v2"),
                                 presence: ["threebot": QuickComposePresence(activity: .unread)], epoch: epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertEqual(state.presence["threebot"]?.activity, .unread)
        XCTAssertTrue(state.select("threebot"))
        XCTAssertNil(state.selectedHistory, "Threebot's chat has not been asked for yet")
        XCTAssertEqual(state.histories["oss"]?.version, "v2", "OSS's chat stays for a quick switch back")
    }

    func testRetryOfTheSameDraftKeepsItsMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        // No answer came (the bridge timed out): the retry is the same message.
        state.settleSend(messageId: first, delivered: false)
        XCTAssertEqual(state.messageId(slug: "oss", text: "hello", makeID: next), first)
        XCTAssertEqual(made, 1, "an ambiguous retry never mints a second id")
    }

    func testChangedDraftOrBotGetsANewMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        let edited = state.messageId(slug: "oss", text: "hello there", makeID: next)
        XCTAssertNotEqual(edited, first)
        let otherBot = state.messageId(slug: "threebot", text: "hello there", makeID: next)
        XCTAssertNotEqual(otherBot, edited)
    }

    func testConfirmedSendRetiresTheMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        state.settleSend(messageId: "someone-else", delivered: true)
        XCTAssertEqual(state.pendingSends["oss"]?.messageId, first, "a late answer for another id changes nothing")
        state.settleSend(messageId: first, delivered: true)
        XCTAssertTrue(state.pendingSends.isEmpty)
        // Sending the same words again on purpose is a new message.
        XCTAssertNotEqual(state.messageId(slug: "oss", text: "hello", makeID: next), first)
    }

    func testGatewayChangeDropsThePendingMessageId() {
        var state = loaded()
        _ = state.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        state.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(state.pendingSends.isEmpty)
        var stopped = loaded()
        _ = stopped.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        stopped.reset()
        XCTAssertTrue(stopped.pendingSends.isEmpty)
    }

    func testASendToAnotherBotInBetweenKeepsTheRetryIdempotent() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let toOSS = state.messageId(slug: "oss", text: "hello", makeID: next)
        // No answer for OSS (ambiguous), then a confirmed send to Threebot.
        state.settleSend(messageId: toOSS, delivered: false)
        let toThreebot = state.messageId(slug: "threebot", text: "other", makeID: next)
        state.settleSend(messageId: toThreebot, delivered: true)
        XCTAssertEqual(state.messageId(slug: "oss", text: "hello", makeID: next), toOSS, "the retry to OSS is still the same message")
        XCTAssertEqual(made, 2)
        XCTAssertNil(state.pendingSends["threebot"])
    }

    func testDefaultMessageIdIsALowercaseUUID() {
        var state = loaded()
        let id = state.messageId(slug: "oss", text: "hello")
        XCTAssertNotNil(UUID(uuidString: id))
        XCTAssertEqual(id, id.lowercased())
    }

    func testSigningOutWipesEverythingOfTheAccountAndRefusesWhatIsInFlight() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "for threebot"
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": QuickComposePresence(activity: .working)], epoch: state.epoch)
        _ = state.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        let inFlight = state.beginLoad()
        let epoch = state.epoch
        state.signOut()
        XCTAssertEqual(state.origin, "aaaaaaaaaaaaaaaa", "the gateway stays bound")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertFalse(state.explicitSelection)
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertTrue(state.pendingSends.isEmpty)
        XCTAssertFalse(state.isCurrent(epoch: epoch), "answers still on their way are refused")
        XCTAssertFalse(state.apply(bots: bots, ticket: inFlight), "a list fetched before the sign-out is refused")
        XCTAssertNil(state.apply(history: history("oss", []), presence: [:], epoch: epoch))
    }

    // MARK: Page loads

    private func load(_ address: String, sameOrigin: Bool = true, again: Bool = false) -> QuickComposePageLoad {
        QuickComposePageLoad(url: URL(string: address), sameOrigin: sameOrigin, again: again)
    }

    func testTheWaysThePageSignsOutLeaveTheAccount() {
        // web/src/lib/api.ts signOutTarget: `/`, or Access's own page, loaded afresh.
        XCTAssertEqual(load("http://127.0.0.1:3780/"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com/cdn-cgi/access/logout"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com/cdn-cgi/access/logout", again: true), .leftAccount)
        // An ended Access session goes through /login, then to the team's sign-in and the identity provider.
        XCTAssertEqual(load("https://bot.example.com/login?next=%2F"), .leftAccount)
        XCTAssertEqual(load("https://team.cloudflareaccess.com/cdn-cgi/access/login/bot", sameOrigin: false), .leftAccount)
        XCTAssertEqual(load("https://github.com/login", sameOrigin: false), .leftAccount)
        XCTAssertEqual(QuickComposePageLoad(url: nil, sameOrigin: false, again: false), .leftAccount)
    }

    func testAReloadOrALinkIntoTheAppIsTheSamePage() {
        XCTAssertEqual(load("http://127.0.0.1:3780/", again: true), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/?bot=oss", again: true), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/?bot=oss"), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/#notes"), .reloaded, "a move within the page")
    }

    private let home = URL(string: "http://127.0.0.1:3780")!
    /// As WebKit names it when asked.
    private let homeAsked = URL(string: "http://127.0.0.1:3780/")!

    /// What the app does with each page load of its own server.
    private func take(_ load: QuickComposePageLoad, _ state: inout QuickComposeState) {
        switch load {
        case .leftAccount: state.signOut()
        case .reloaded: state.pageReloaded()
        }
    }

    func testLaunchingTheSameServerAgainKeepsDrafts() {
        var state = loaded(), page = QuickComposeMainLoad()
        state.select("threebot")
        state.draft = "unsent"
        XCTAssertFalse(state.leaves(for: state.origin))
        page.launching(home, sameServer: true)
        page.asked(for: homeAsked, again: false, unprompted: true)
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded, "asked, so nothing is wiped")
        page.arrived()
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded, "and there")
        take(page.load(of: homeAsked, sameOrigin: true), &state)
        XCTAssertTrue(state.bots.isEmpty, "out of sight until the gateway answers for this sign-in")
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertEqual(state.draft, "unsent")
        // The next bare load is a sign-out again.
        page.asked(for: homeAsked, again: false, unprompted: true)
        take(page.load(of: homeAsked, sameOrigin: true), &state)
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertEqual(state.drafts, [:])
    }

    func testARelaunchNeverHidesASignOut() {
        func asked(_ page: QuickComposeMainLoad, _ address: URL, unprompted: Bool = true, sameOrigin: Bool = true) -> (QuickComposePageLoad, QuickComposeMainLoad) {
            var page = page
            page.asked(for: address, again: false, unprompted: unprompted)
            return (page.load(of: address, sameOrigin: sameOrigin), page)
        }
        // Signing out, with no relaunch.
        XCTAssertEqual(asked(QuickComposeMainLoad(), homeAsked).0, .leftAccount)
        var page = QuickComposeMainLoad()
        page.launching(home, sameServer: true)
        XCTAssertEqual(asked(page, homeAsked, unprompted: false).0, .leftAccount, "a link to / is the person's")
        // One word, one load: whichever takes it, the other wipes.
        XCTAssertEqual(asked(asked(page, homeAsked).1, homeAsked).0, .leftAccount)
        XCTAssertEqual(asked(asked(page, URL(string: "http://127.0.0.1:3780/?bot=oss")!).1, homeAsked).0, .leftAccount)
        // The relaunched server wants a sign-in.
        XCTAssertEqual(asked(page, URL(string: "https://team.cloudflareaccess.com/")!, sameOrigin: false).0, .leftAccount)
        XCTAssertEqual(asked(asked(page, homeAsked).1, URL(string: "http://127.0.0.1:3780/login")!).0, .leftAccount)
        // It failed, or another page came: nothing is left for a later load.
        var ended = page
        XCTAssertEqual(ended.failed(), .leftAccount)
        XCTAssertEqual(asked(ended, homeAsked).0, .leftAccount)
        // Another server is no relaunch, and takes back one that was announced.
        page.launching(home, sameServer: false)
        XCTAssertEqual(asked(page, homeAsked).0, .leftAccount)
        // Reloads are as before.
        page.asked(for: homeAsked, again: true, unprompted: false)
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded)
    }

    func testARelaunchThatFailsLeavesNothingBehind() {
        let elsewhere = URL(string: "http://127.0.0.1:3780/?bot=oss")!
        // Failed on its way, after a redirect, or before it was even asked about.
        var onItsWay = QuickComposeMainLoad()
        onItsWay.launching(home, sameServer: true)
        let unasked = onItsWay
        onItsWay.asked(for: homeAsked, again: false, unprompted: true)
        var redirected = onItsWay
        redirected.asked(for: elsewhere, again: false, unprompted: true)
        for page in [onItsWay, redirected, unasked] {
            var page = page, state = loaded()
            state.draft = "unsent"
            let epoch = state.epoch
            let load = page.failed()
            XCTAssertEqual(load, .leftAccount)
            if let load { take(load, &state) }
            XCTAssertTrue(state.bots.isEmpty)
            XCTAssertFalse(state.isCurrent(epoch: epoch))
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
            XCTAssertEqual(state.draft, "", "a sign-in that nobody confirmed brings nothing back")
            XCTAssertNil(page.failed(), "said once")
        }
        // The page was there already: it is hidden, and drafts wait for the list.
        onItsWay.arrived()
        XCTAssertNil(onItsWay.failed())
        // A reload that fails leaves the page, and its account, as they were.
        var reload = QuickComposeMainLoad()
        reload.asked(for: homeAsked, again: true, unprompted: false)
        XCTAssertNil(reload.failed())
        var link = redirected
        link.asked(for: elsewhere, again: false, unprompted: false)
        XCTAssertNil(link.failed())
    }

    func testAReloadWhileOpenHidesTheChatUntilTheListConfirms() {
        var state = chatting()
        state.setDrawer(expanded: true)
        let epoch = state.epoch
        // As the controller does it: what is in the composer first.
        state.draft = "typed so far"
        state.pageReloaded()
        XCTAssertNil(state.selectedHistory, "the chat is gone from the screen at once")
        XCTAssertFalse(state.drawer.expanded)
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertEqual(state.draft, "")
        XCTAssertNil(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: epoch), "a late answer brings nothing back")
        var other = state
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "oss")
        XCTAssertEqual(state.draft, "typed so far")
        XCTAssertNil(state.selectedHistory, "asked for afresh")
        // Signed out after all.
        other.signOut()
        XCTAssertTrue(other.apply(bots: bots, ticket: other.beginLoad()))
        XCTAssertEqual(other.drafts, [:])
    }

    func testAReloadShowsNothingUntilTheGatewayAnswersThenBringsDraftsBack() {
        var state = loaded()
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": QuickComposePresence(activity: .working)], epoch: state.epoch)
        state.select("threebot")
        state.draft = "for threebot"
        let retry = state.messageId(slug: "threebot", text: "for threebot", makeID: { "id-1" })
        let inFlight = state.beginLoad()
        let epoch = state.epoch
        state.pageReloaded()
        XCTAssertEqual(state.origin, "aaaaaaaaaaaaaaaa")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertFalse(state.isCurrent(epoch: epoch))
        XCTAssertFalse(state.apply(bots: bots, ticket: inFlight), "a list asked for before the reload is refused")
        // Reloading twice before an answer loses nothing.
        state.pageReloaded()
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "threebot", "the person's own pick")
        XCTAssertTrue(state.explicitSelection)
        XCTAssertEqual(state.draft, "for threebot")
        XCTAssertEqual(state.drafts["oss"], "half written")
        XCTAssertTrue(state.histories.isEmpty, "chats come from the page again, never from before")
        XCTAssertEqual(state.messageId(slug: "threebot", text: "for threebot", makeID: { "id-2" }), retry, "a retry is still the same message")
    }

    func testNothingHeldAcrossAReloadOutlivesASignOut() {
        let wipes: [(String, (inout QuickComposeState) -> Void)] = [
            ("sign out", { $0.signOut() }), ("another gateway", { _ = $0.bind(origin: "bbbbbbbbbbbbbbbb") }), ("stop hosting", { $0.reset() }),
        ]
        for (name, wipe) in wipes {
            var state = loaded()
            state.select("threebot")
            state.draft = "secret"
            _ = state.messageId(slug: "threebot", text: "secret", makeID: { "id-1" })
            state.pageReloaded()
            wipe(&state)
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()), name)
            XCTAssertTrue(state.drafts.isEmpty, name)
            XCTAssertTrue(state.pendingSends.isEmpty, name)
            XCTAssertEqual(state.selected, "oss", name)
            XCTAssertFalse(state.explicitSelection, name)
        }
    }

    func testAReloadDropsDraftsOfBotsThatLeftMeanwhile() {
        var state = loaded()
        state.pageReloaded()
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad()))
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertEqual(state.selected, "threebot")
    }

    func testAReplacedPictureRefusesTheOldOne() {
        func listed(_ picture: String) -> [QuickComposeBot] {
            [QuickComposeBot(slug: "oss", name: "OSS", look: QuickComposeLook(shape: "ball", picture: picture))]
        }
        var state = loaded()
        XCTAssertTrue(state.apply(bots: listed("/api/bots/oss/avatar/aa.png"), ticket: state.beginLoad()))
        let old = state.imageVersions["oss"]
        XCTAssertNotNil(old)
        XCTAssertTrue(state.acceptsAvatar(slug: "oss", version: old, epoch: state.epoch))
        XCTAssertTrue(state.apply(bots: listed("/api/bots/oss/avatar/bb.png"), ticket: state.beginLoad()))
        XCTAssertNotEqual(state.imageVersions["oss"], old)
        XCTAssertFalse(state.acceptsAvatar(slug: "oss", version: old, epoch: state.epoch), "the old picture lands after the new one is listed")
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertTrue(state.imageVersions.isEmpty, "drawn Bots fetch nothing")
    }

    func testConfirmedSendClearsThatBotsDraftEvenAfterASwitch() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "keep me"
        state.clearDraft(for: "oss")
        XCTAssertNil(state.drafts["oss"])
        XCTAssertEqual(state.draft, "keep me")
    }

    func testSelectRefusesUnlistedBot() {
        var state = loaded()
        XCTAssertFalse(state.select("stranger"))
        XCTAssertEqual(state.selected, "oss")
        XCTAssertFalse(state.explicitSelection)
    }

    // MARK: Reading places

    /// OSS (pinned, selected) with a chat, and Threebot with one of its own.
    private func reading() -> QuickComposeState {
        var state = loaded()
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertTrue(state.select("threebot"))
        state.apply(history: history("threebot", [message("t1", .user), message("t2", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertTrue(state.select("oss"))
        state.scrolled(.userScrolled(towardOlder: true))
        state.scrolled(.bottom(visible: false))
        return state
    }
    private let place = QuickComposePlace(messageId: "o1", anchor: 0.25)

    func testABotLeftScrolledUpOpensWhereItWasLeft() {
        var state = reading()
        XCTAssertTrue(state.select("threebot", leaving: place))
        XCTAssertNil(state.arrival, "Threebot was at its newest message")
        XCTAssertTrue(state.scroll.following)
        XCTAssertTrue(state.select("oss"))
        XCTAssertEqual(state.arrival, place)
        XCTAssertFalse(state.scroll.following)
        // What came meanwhile is counted, and does not move the reader.
        let change = state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot), message("o4", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertFalse(state.scrolled(.history(change!)))
        XCTAssertEqual(state.scroll.unseen, 1)
        XCTAssertEqual(state.arrival, place)
        // The "1 new" pill goes to the newest message and forgets the place.
        XCTAssertTrue(state.scrolled(.opened))
        XCTAssertNil(state.arrival)
        XCTAssertEqual(state.scroll.unseen, 0)
    }

    func testAPlaceNotScrolledSinceItOpenedIsKept() {
        var state = reading()
        state.select("threebot", leaving: place)
        state.select("oss")
        state.select("threebot", leaving: nil)
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
        XCTAssertFalse(state.scroll.following)
    }

    /// Messages `range` of a long chat, as the page's window of 40 sends them.
    private func window(_ range: ClosedRange<Int>) -> QuickComposeHistory {
        history("oss", range.map { message("m\($0)", $0 % 2 == 0 ? .bot : .user) }, version: "w\(range.lowerBound)")
    }

    /// OSS read at message 1 of 1 to 40, left for Threebot, and back on it.
    private func returned(anchor: Double = 0.25) -> QuickComposeState {
        var state = loaded()
        state.apply(history: window(1...40), presence: [:], epoch: state.epoch)
        state.scrolled(.userScrolled(towardOlder: true))
        state.scrolled(.bottom(visible: false))
        state.select("threebot", leaving: QuickComposePlace(messageId: "m1", anchor: anchor))
        state.select("oss")
        return state
    }

    func testAPlaceWhoseMessageLeftTheWindowMovesToTheNextOneStillHere() {
        var state = returned()
        XCTAssertEqual(state.arrival?.messageId, "m1")
        let before = state.replacements
        let change = state.apply(history: window(2...41), presence: [:], epoch: state.epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m2", anchor: 0), "the oldest message still here")
        XCTAssertTrue(state.selectedHistory!.messages.contains { $0.id == state.arrival?.messageId })
        XCTAssertEqual(state.replacements, before + 1, "the chat is asked to scroll there")
        // The rest of what the controller does with the answer. Message 41 is the person's own, from
        // another device: it counts as new and moves nobody.
        XCTAssertEqual(state.selectedHistory?.messages.last?.role, .user)
        XCTAssertFalse(state.scrolled(.history(change!)), "no jump to the newest message")
        XCTAssertFalse(state.scrolled(.bottom(visible: false)))
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m2", anchor: 0))
        XCTAssertFalse(state.scroll.following)
        XCTAssertEqual(state.scroll.unseen, 1)
        // A send from the popover is what goes to the bottom.
        XCTAssertTrue(state.scrolled(.sent))
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)

        var reply = returned()
        let answered = reply.apply(history: window(3...42), presence: [:], epoch: reply.epoch)
        XCTAssertEqual(answered, .appended(count: 2))
        XCTAssertFalse(reply.scrolled(.history(answered!)))
        XCTAssertEqual(reply.scroll.unseen, 2)
        XCTAssertEqual(reply.arrival?.messageId, "m3")
        // Everything read is gone: still a message that exists.
        reply.apply(history: window(80...119), presence: [:], epoch: reply.epoch)
        XCTAssertEqual(reply.arrival?.messageId, "m80")
    }

    func testAReaderFurtherDownStaysOnTheirMessageAsOldOnesLeave() {
        var state = returned()
        state.scrolled(.userScrolled(towardOlder: false))
        XCTAssertNil(state.arrival, "they moved on from where it opened")
        let reading = QuickComposePlace(messageId: "m20", anchor: 0.5)
        state.apply(history: window(2...41), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.arrival, reading)
        XCTAssertEqual(state.replacements, 1)
        // The same window with new text, as a reply streams in, moves nobody.
        state.apply(history: history("oss", window(2...41).messages.dropLast() + [message("m41", .user, "more")]), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.replacements, 1)
        // A reverted turn takes the message they were at: the next one still here.
        state.apply(history: history("oss", window(2...41).messages.filter { !["m20", "m21"].contains($0.id) }), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m22", anchor: 0))
    }

    func testAWindowThatMovesOnLeavesAFollowingOrEmptiedChatAtTheBottom() {
        var following = loaded()
        following.apply(history: window(1...40), presence: [:], epoch: following.epoch)
        following.apply(history: window(2...41), presence: [:], epoch: following.epoch, reading: QuickComposePlace(messageId: "m30", anchor: 0))
        XCTAssertNil(following.arrival)
        XCTAssertEqual(following.replacements, 0)
        var emptied = returned()
        emptied.apply(history: history("oss", []), presence: [:], epoch: emptied.epoch)
        XCTAssertNil(emptied.arrival)
        XCTAssertTrue(emptied.scroll.following)
        XCTAssertEqual(emptied.scroll.unseen, 0)
    }

    func testUnseenRepliesStayCountedAcrossASwitch() {
        var state = reading()
        state.scrolled(.history(.appended(count: 2)))
        state.select("threebot", leaving: place)
        XCTAssertEqual(state.scroll.unseen, 0, "Threebot has none")
        state.select("oss")
        XCTAssertEqual(state.scroll.unseen, 2)
    }

    func testABotLeftAtTheBottomOpensAtTheBottom() {
        var state = reading()
        state.scrolled(.bottom(visible: true))
        state.select("threebot", leaving: place)
        state.select("oss")
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)
    }

    func testTypingAppearingScrollsToBottomOnlyWhileFollowing() {
        var following = QuickComposeScroll()
        XCTAssertTrue(following.handle(.typingAppeared), "typing dots below a followed reply scroll into view")
        XCTAssertTrue(following.following)
        XCTAssertEqual(following.unseen, 0)

        var readingUp = QuickComposeScroll()
        XCTAssertFalse(readingUp.handle(.userScrolled(towardOlder: true)))
        XCTAssertFalse(readingUp.handle(.history(.appended(count: 2))))
        XCTAssertFalse(readingUp.handle(.typingAppeared), "typing dots never yank a scrolled-up reader to the bottom")
        XCTAssertFalse(readingUp.following)
        XCTAssertEqual(readingUp.unseen, 2)
    }

    func testAPlaceWhoseMessageIsGoneOpensAtTheBottom() {
        var state = reading()
        state.select("threebot", leaving: QuickComposePlace(messageId: "gone", anchor: 0))
        state.select("oss")
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)
        // Nothing measured on screen: nothing to come back to either.
        state.scrolled(.userScrolled(towardOlder: true))
        state.select("threebot", leaving: nil)
        state.select("oss")
        XCTAssertTrue(state.scroll.following)
    }

    func testOpeningAndSendingForgetPlaces() {
        var reopened = reading()
        reopened.select("threebot", leaving: place)
        reopened.draft = "kept"
        reopened.opened()
        reopened.select("oss")
        XCTAssertNil(reopened.arrival, "a fresh opening starts every chat at its newest message")
        XCTAssertEqual(reopened.drafts["threebot"], "kept", "drafts outlive it")
        // A send to OSS confirmed after the person moved on to Threebot.
        var sent = reading()
        sent.select("threebot", leaving: place)
        sent.forgetPlace(of: "oss")
        sent.select("oss")
        XCTAssertTrue(sent.scroll.following)
        // Picking the Bot already on screen changes nothing.
        var same = reading()
        same.select("oss", leaving: place)
        XCTAssertFalse(same.scroll.following)
        XCTAssertNil(same.arrival)
    }

    func testPlacesGoWithTheAccountTheGatewayAndTheBot() {
        let wipes: [(String, (inout QuickComposeState) -> Void)] = [
            ("sign out", { $0.signOut() }), ("another gateway", { _ = $0.bind(origin: "bbbbbbbbbbbbbbbb") }), ("stop hosting", { $0.reset() }),
        ]
        for (name, wipe) in wipes {
            var state = reading()
            state.select("threebot", leaving: place)
            state.select("oss")
            XCTAssertEqual(state.arrival, place)
            state.select("threebot", leaving: place)
            wipe(&state)
            XCTAssertEqual(state.scroll, QuickComposeScroll(), name)
            XCTAssertNil(state.arrival, name)
            // The same Bots and messages again, on the new account: nothing is remembered.
            state.bind(origin: "aaaaaaaaaaaaaaaa")
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
            state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
            state.select("threebot")
            state.select("oss")
            XCTAssertNil(state.arrival, name)
            XCTAssertTrue(state.scroll.following, name)
        }
        // A Bot that left the list and came back starts afresh.
        var state = reading()
        state.select("threebot", leaving: place)
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad()))
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
        state.select("oss")
        XCTAssertNil(state.arrival)
    }

    func testARefreshThatMovesTheSelectionKeepsThePlaceLeft() {
        var state = loaded()
        state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
        state.scrolled(.userScrolled(towardOlder: true))
        // Threebot is pinned instead, and nobody had picked OSS.
        let pinned = [QuickComposeBot(slug: "threebot", name: "Threebot", pinned: true, primary: true), QuickComposeBot(slug: "oss", name: "OSS")]
        XCTAssertTrue(state.apply(bots: pinned, ticket: state.beginLoad(), leaving: place))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertTrue(state.scroll.following)
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
    }

    // MARK: Chat drawer

    /// OSS selected, with a chat of one question and one reply.
    private func chatting() -> QuickComposeState {
        var state = loaded()
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot)]), presence: ["oss": QuickComposePresence(activity: .idle)], epoch: state.epoch)
        draw(&state)
        return state
    }

    /// The chat on screen has laid out all it knows, with its end in view or not.
    private func draw(_ state: inout QuickComposeState, inView: Bool = true) { Self.draw(&state, inView: inView) }

    private static func draw(_ state: inout QuickComposeState, inView: Bool = true) {
        guard let history = state.selectedHistory else { return }
        state.showed(QuickComposeEnd(slug: history.slug, newest: history.messages.last?.id, inView: inView))
    }

    func testEveryOpeningStartsWithTheChatClosed() {
        var state = chatting()
        XCTAssertFalse(state.drawer.expanded)
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.drawer.expanded)
        XCTAssertFalse(state.setDrawer(expanded: true), "nothing to change")
        state.opened()
        XCTAssertFalse(state.drawer.expanded, "closed again on the next opening")
        XCTAssertEqual(state.histories["oss"]?.messages.count, 2, "its chat is still there to open")
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.setDrawer(expanded: false))
        XCTAssertFalse(state.drawer.expanded)
    }

    func testASendOpensTheChatAtItsNewestMessage() {
        var state = chatting()
        // As the controller does it: the chat opens as the message leaves, and follows once it is there.
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.scrolled(.sent))
        XCTAssertTrue(state.scroll.following)
        XCTAssertNil(state.arrival)
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .user), message("o4", .bot, streaming: true)]),
                    presence: nil, epoch: state.epoch)
        draw(&state)
        XCTAssertEqual(state.drawer.unseen, 0, "the reply streams into view")
        XCTAssertFalse(state.setDrawer(expanded: true), "a second send finds it open")
        XCTAssertTrue(state.drawer.expanded)
    }

    func testASwitchKeepsTheDrawerAsItIs() {
        var state = chatting()
        XCTAssertTrue(state.setDrawer(expanded: true))
        state.select("threebot")
        XCTAssertTrue(state.drawer.expanded)
        state.setDrawer(expanded: false)
        state.select("oss")
        XCTAssertFalse(state.drawer.expanded)
    }

    /// As the controller does it: each key asks the drawer and the chosen Bot's own draft, and turns the drawer around.
    func testTheKeysOpenAndCloseTheChosenBotsChat() {
        var state = chatting()
        state.draft = ""
        func press(_ key: QuickComposeDrawerKey) -> QuickComposeDrawerKey.Action {
            let action = key.action(expanded: state.drawer.expanded, draft: state.draft, composing: false, modified: false)
            if action == .expand || action == .collapse { XCTAssertTrue(state.setDrawer(expanded: !state.drawer.expanded)) }
            return action
        }
        for (open, close) in [(QuickComposeDrawerKey.up, QuickComposeDrawerKey.up), (.down, .up), (.down, .escape), (.up, .escape)] {
            XCTAssertEqual(press(open), .expand)
            XCTAssertTrue(state.drawer.expanded)
            XCTAssertEqual(press(close), .collapse)
            XCTAssertFalse(state.drawer.expanded)
        }
        XCTAssertEqual(press(.escape), .close, "once more and the popover goes")
        // A draft belongs to its Bot: beside another one's the keys are free again.
        state.draft = "half a thought"
        for key in [QuickComposeDrawerKey.up, .down] { XCTAssertEqual(press(key), .text) }
        XCTAssertFalse(state.drawer.expanded)
        state.select("threebot")
        XCTAssertEqual(press(.down), .expand)
        state.select("oss")
        XCTAssertEqual(state.draft, "half a thought")
        XCTAssertEqual(press(.up), .text)
        XCTAssertTrue(state.drawer.expanded)
    }

    func testTheDrawerClosesWithTheAccountTheGatewayAndTheLastBot() {
        var open = chatting()
        open.setDrawer(expanded: true)
        var signedOut = open, stopped = open, moved = open, reloaded = open, emptied = open
        signedOut.signOut()
        stopped.reset()
        moved.bind(origin: "bbbbbbbbbbbbbbbb")
        reloaded.pageReloaded()
        XCTAssertTrue(emptied.apply(bots: [], ticket: emptied.beginLoad()))
        for state in [signedOut, stopped, moved, reloaded, emptied] {
            XCTAssertEqual(state.drawer, QuickComposeDrawer())
            XCTAssertFalse(state.selectedUnread)
        }
        XCTAssertFalse(emptied.setDrawer(expanded: true), "no Bot, no chat to open")
        XCTAssertFalse(emptied.drawer.expanded)
    }

    func testRepliesWhileTheChatIsClosedAreCounted() {
        var state = chatting()
        let first = [message("o1", .user), message("o2", .bot)]
        // Their own words from the phone do not count; the reply does, once however long it streams.
        state.apply(history: history("oss", first + [message("o3", .user), message("o4", .bot, "a", streaming: true)]), presence: nil, epoch: state.epoch)
        state.apply(history: history("oss", first + [message("o3", .user), message("o4", .bot, "a b")]), presence: nil, epoch: state.epoch)
        // Drawn out of sight, it is not read before the chat opens.
        draw(&state)
        XCTAssertEqual(state.drawer.unseen, 1)
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.drawer.unseen, 0)
        state.setDrawer(expanded: false)
        state.apply(history: history("threebot", [message("t1", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0, "another Bot's reply is its own dot's to tell")
        state.apply(history: history("oss", [message("n1", .bot), message("n2", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0, "another conversation is not news")
        state.apply(history: history("oss", [message("n1", .bot), message("n2", .bot), message("n3", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 1)
        state.select("threebot")
        XCTAssertEqual(state.drawer.unseen, 0, "the count was OSS's")
        state.select("oss")
        XCTAssertEqual(state.drawer.unseen, 1, "still unread on the way back")
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.drawer.unseen, 1, "until its chat is drawn")
        draw(&state)
        state.select("threebot")
        state.select("oss")
        XCTAssertEqual(state.drawer.unseen, 0, "read, and not counted again")
    }

    func testAChatComingInIsNotNews() {
        var state = loaded()
        state.apply(history: QuickComposeHistory(slug: "oss", version: "v0", loaded: false, messages: []), presence: nil, epoch: state.epoch)
        state.apply(history: history("oss", [message("o1", .bot), message("o2", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0)
        var empty = loaded()
        empty.apply(history: history("oss", []), presence: nil, epoch: empty.epoch)
        empty.apply(history: history("oss", [message("o1", .bot)]), presence: nil, epoch: empty.epoch)
        XCTAssertEqual(empty.drawer.unseen, 1, "the first reply of a chat that was empty is")
    }

    func testAReplyReadHereIsNotNewAgainOnceTheChatCloses() {
        var state = chatting()
        let unread = ["oss": QuickComposePresence(activity: .unread)], chat = [message("o1", .user), message("o2", .bot)]
        state.apply(history: history("oss", chat), presence: unread, epoch: state.epoch)
        XCTAssertTrue(state.selectedUnread, "from before the popover opened")
        state.setDrawer(expanded: true)
        state.setDrawer(expanded: false)
        XCTAssertFalse(state.selectedUnread, "read here, whatever the page still says")
        state.apply(history: history("oss", chat + [message("o3", .bot)]), presence: unread, epoch: state.epoch)
        XCTAssertTrue(state.selectedUnread)
        state.opened()
        XCTAssertTrue(state.selectedUnread, "still unread at the next opening")
    }

    /// The chat is laid out behind the closed popover, so its end is "in view" before anyone can see it.
    func testAChatClosedBeforeItWasRevealedReadsNothing() {
        var state = chatting()
        let chat = [message("o1", .user), message("o2", .bot), message("o3", .bot)]
        state.apply(history: history("oss", chat), presence: unreadOSS, epoch: state.epoch)
        draw(&state)
        let before = state
        for way in ["at once", "after the chat drew again", "after another answer", "after a jump to the latest"] {
            state = before
            XCTAssertTrue(state.setDrawer(expanded: true, revealing: true), way)
            XCTAssertTrue(state.drawer.expanded && state.drawer.revealing, way)
            var unseen = 1
            switch way {
            case "after the chat drew again": draw(&state)
            case "after another answer":
                state.apply(history: history("oss", chat + [message("o4", .bot)]), presence: unreadOSS, epoch: state.epoch)
                draw(&state)
                unseen = 2
            case "after a jump to the latest": state.scrolled(.opened)
            default: break
            }
            var closed = state
            XCTAssertTrue(closed.setDrawer(expanded: false), way)
            XCTAssertFalse(closed.drawer.revealing, way)
            // The end of the slide that was turned around may still be told.
            closed.revealed()
            XCTAssertTrue(closed.selectedUnread, way)
            XCTAssertEqual(closed.readHere, [], way)
            XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), unseen == 1 ? "1 new reply" : "2 new replies", way)
            // Opened all the way instead.
            XCTAssertTrue(state.selectedUnread, way)
            state.revealed()
            XCTAssertFalse(state.selectedUnread, way)
            XCTAssertEqual(state.readHere, ["oss"], way)
            XCTAssertEqual(state.drawer.unseen, 0, way)
            XCTAssertTrue(state.setDrawer(expanded: false), way)
            XCTAssertEqual(state.drawer.title(unread: state.selectedUnread), "Recent chat", way)
        }
    }

    func testOnlyAnEndInViewIsReadAsTheChatIsRevealed() {
        var state = chatting()
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        state.setDrawer(expanded: true, revealing: true)
        state.revealed()
        XCTAssertTrue(state.selectedUnread, "not drawn yet")
        draw(&state)
        XCTAssertFalse(state.selectedUnread)
        // The popover closed on its way open: nobody saw the rest, and the next opening starts closed.
        var left = chatting()
        left.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: left.epoch)
        draw(&left)
        left.setDrawer(expanded: true, revealing: true)
        left.close()
        left.revealed()
        XCTAssertTrue(left.selectedUnread)
        left.opened()
        XCTAssertEqual(left.drawer, QuickComposeDrawer())
        XCTAssertTrue(left.selectedUnread)
    }

    private let unreadOSS = ["oss": QuickComposePresence(activity: .unread)]
    private var threeMessages: [QuickComposeChatMessage] { [message("o1", .user), message("o2", .bot), message("o3", .bot)] }

    /// Every way the newest message comes into view.
    private let waysDown: [(String, (inout QuickComposeState) -> Void)] = [
        ("scrolled to the bottom", { draw(&$0) }),
        ("jumped to the latest", { $0.scrolled(.opened); draw(&$0) }),
        ("sent", { $0.scrolled(.sent); draw(&$0) }),
    ]

    func testOpeningAScrolledUpChatDoesNotReadTheReplyBelow() {
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        state.scrolled(.userScrolled(towardOlder: true))
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.setDrawer(expanded: false, leaving: place)
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
        // Opened where they were reading, the reply is still below.
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.arrival, place)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
        var closed = state
        closed.setDrawer(expanded: false, leaving: place)
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
        // The same after a look at another Bot, whose chat is at its bottom.
        var back = state
        back.select("threebot", leaving: place)
        back.select("oss")
        XCTAssertEqual(back.arrival, place)
        XCTAssertEqual(back.drawer.unseen, 1)
        XCTAssertTrue(back.selectedUnread)
        for (way, comeDown) in waysDown {
            for start in [state, back] {
                var read = start
                comeDown(&read)
                XCTAssertTrue(read.scroll.following, way)
                XCTAssertEqual(read.drawer.unseen, 0, way)
                XCTAssertFalse(read.selectedUnread, way)
                read.setDrawer(expanded: false)
                XCTAssertEqual(read.drawer.title(unread: read.selectedUnread), "Recent chat", way)
            }
        }
    }

    func testAReplyThatComesWhileScrolledUpStaysUnread() {
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        state.scrolled(.userScrolled(towardOlder: true))
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch, reading: place)
        XCTAssertTrue(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 1)
        var closed = state
        closed.setDrawer(expanded: false, leaving: place)
        XCTAssertTrue(closed.drawer.hasNews(unread: closed.selectedUnread))
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
        closed.opened()
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "New reply", "the next opening still says so")
        for (way, comeDown) in waysDown {
            var read = state
            comeDown(&read)
            XCTAssertEqual(read.drawer.unseen, 0, way)
            XCTAssertFalse(read.selectedUnread, way)
        }
        // While it follows, the reply is read as it comes.
        var following = chatting()
        following.setDrawer(expanded: true)
        following.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: following.epoch)
        draw(&following)
        XCTAssertEqual(following.drawer.unseen, 0)
        XCTAssertFalse(following.selectedUnread)
    }

    func testAReplyAfterTheScrollBarWasDraggedUpStaysUnread() throws {
        // Dragged with the button held, or moved by a click in its track or a key.
        for live in [true, false] {
            var state = chatting()
            state.setDrawer(expanded: true)
            XCTAssertTrue(state.scroll.following)
            let bottom = QuickComposeViewport(top: 600, height: 400, content: 1_000), up = QuickComposeViewport(top: 200, height: 400, content: 1_000)
            // Before the chat itself says a word about it.
            state.moved(from: bottom, to: up, live: live)
            XCTAssertFalse(state.scroll.following)
            let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
            let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch, reading: place))
            XCTAssertFalse(state.scrolled(.history(change)), "they are left where they are")
            XCTAssertTrue(state.selectedUnread)
            XCTAssertEqual(state.drawer.unseen, 1)
            XCTAssertEqual(state.scroll.unseen, 1)
            draw(&state, inView: false)
            XCTAssertTrue(state.selectedUnread)
            // Closed there, the button says so; dragged back down, it is read.
            var closed = state
            closed.setDrawer(expanded: false, leaving: place)
            XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
            state.moved(from: up, to: bottom, live: true)
            XCTAssertTrue(state.scroll.following)
            XCTAssertFalse(state.selectedUnread)
            XCTAssertEqual(state.drawer.unseen, 0)
        }
    }

    func testNothingIsReadWhileTheEndIsOutOfView() throws {
        // However it got out of view: nobody was seen scrolling, so the chat still follows.
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        XCTAssertTrue(state.scroll.following)
        let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch))
        XCTAssertTrue(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.scrolled(.history(change)), "the app scrolls to it")
        XCTAssertTrue(state.selectedUnread, "on its way there")
        for event in [QuickComposeScroll.Event.opened, .sent] {
            var jumping = state
            XCTAssertTrue(jumping.scrolled(event))
            XCTAssertTrue(jumping.selectedUnread, "\(event)")
        }
        draw(&state)
        XCTAssertFalse(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 0)
    }

    func testAClosedChatThatFollowsReadsNothing() {
        var state = chatting()
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        draw(&state)
        XCTAssertTrue(state.scroll.following)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
    }

    func testAReplyIsReadOnlyOnceItIsDrawnInView() throws {
        let rest = QuickComposeViewport(top: 600, height: 400, content: 1_000)
        func arrived() throws -> QuickComposeState {
            var state = chatting()
            state.setDrawer(expanded: true)
            let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch))
            XCTAssertTrue(state.scrolled(.history(change)))
            XCTAssertTrue(state.selectedUnread, "known, not drawn")
            XCTAssertEqual(state.drawer.unseen, 1)
            // The chat still speaks of the message before it.
            state.showed(QuickComposeEnd(slug: "oss", newest: "o2", inView: true))
            XCTAssertTrue(state.selectedUnread)
            // Nor does a move of the chat's make it drawn.
            state.moved(from: rest, to: QuickComposeViewport(top: 599, height: 400, content: 1_000), live: false)
            XCTAssertTrue(state.selectedUnread)
            return state
        }
        // Drawn with the end in view at once, as in a short chat, or below it and then scrolled to.
        var short = try arrived()
        draw(&short)
        XCTAssertFalse(short.selectedUnread)
        XCTAssertEqual(short.drawer.unseen, 0)
        var long = try arrived()
        draw(&long, inView: false)
        XCTAssertTrue(long.selectedUnread)
        let grown = QuickComposeViewport(top: 600, height: 400, content: 1_200), down = QuickComposeViewport(top: 800, height: 400, content: 1_200)
        long.moved(from: grown, to: down, live: false)
        XCTAssertFalse(long.selectedUnread, "the app's own scroll brought it into view")
        // The person scrolled away before it was drawn.
        for live in [true, false] {
            var away = try arrived()
            away.moved(from: rest, to: QuickComposeViewport(top: 200, height: 400, content: 1_000), live: live)
            draw(&away, inView: false)
            XCTAssertFalse(away.scroll.following)
            XCTAssertTrue(away.selectedUnread)
            XCTAssertEqual(away.drawer.unseen, 1)
            draw(&away)
            XCTAssertFalse(away.selectedUnread, "back down")
        }
    }

    func testTheEndOfOlderMessagesIsNotTheBottom() {
        // Scrolled up, a reply comes, and they reach the end of what is drawn just before it is.
        var state = chatting()
        state.setDrawer(expanded: true)
        state.scrolled(.userScrolled(towardOlder: true))
        draw(&state, inView: false)
        let change = state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        state.scrolled(.history(change!))
        state.showed(QuickComposeEnd(slug: "oss", newest: "o2", inView: true))
        XCTAssertFalse(state.scroll.following)
        XCTAssertEqual(state.scroll.unseen, 1, "the button to the newest message stays")
        // Another Bot's chat, on its way out, says nothing.
        state.showed(QuickComposeEnd(slug: "threebot", newest: "o3", inView: true))
        XCTAssertTrue(state.selectedUnread)
        // Jumping to a reply already in view reads it.
        var closed = state
        closed.setDrawer(expanded: false)
        draw(&closed)
        XCTAssertFalse(closed.scroll.following, "a closed chat does not end their place")
        closed.setDrawer(expanded: true)
        XCTAssertTrue(closed.selectedUnread)
        closed.scrolled(.opened)
        XCTAssertFalse(closed.selectedUnread)
    }

    // MARK: Leaving a gateway

    func testOnlyAnotherGatewayIsLeftBeforeItsAddressChanges() {
        var state = chatting()
        state.draft = "unsent"
        let old = state.origin, epoch = state.epoch, next = "bbbbbbbbbbbbbbbb"
        XCTAssertFalse(state.leaves(for: old), "the same server again keeps the draft")
        XCTAssertTrue(state.leaves(for: next))
        XCTAssertTrue(state.leaves(for: nil))
        // As the app does it: let go under the old address, then bind to the new one.
        state.reset()
        XCTAssertFalse(state.isCurrent(epoch: epoch), "answers of the old gateway are refused already")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertFalse(state.leaves(for: next), "nothing left to let go of")
        XCTAssertTrue(state.bind(origin: next))
        XCTAssertEqual(state.draft, "")
        XCTAssertFalse(QuickComposeState().leaves(for: next), "no gateway yet")
    }

    // MARK: Notice

    func testARetryEndsTheFailureBeforeIt() {
        let failure = QuickComposeNotice.after(.failed("Offline"), botName: "OSS", showsInChat: true, current: nil)
        XCTAssertEqual(failure, QuickComposeNotice(text: "Offline"))
        XCTAssertEqual(failure?.tone, .problem)
        XCTAssertNil(QuickComposeNotice.withoutProblem(failure), "gone as the retry goes out")
        XCTAssertNil(QuickComposeNotice.after(.done, botName: "OSS", showsInChat: true, current: failure), "and once it is delivered")
        XCTAssertEqual(QuickComposeNotice.after(.done, botName: "OSS", showsInChat: false, current: failure), QuickComposeNotice(text: "Sent to OSS", tone: .success))
        XCTAssertEqual(QuickComposeNotice.after(.queued, botName: "OSS", showsInChat: true, current: failure)?.tone, .queued)
        XCTAssertEqual(QuickComposeNotice.after(.failed("Again"), botName: "OSS", showsInChat: true, current: failure)?.text, "Again")
        XCTAssertEqual(QuickComposeNotice.after(.signedOut, botName: "OSS", showsInChat: true, current: nil)?.action, .openApp)
        XCTAssertNil(failure?.action)
        // A message still in the outbox is not a failure.
        let queued = QuickComposeNotice(text: "Queued", tone: .queued)
        XCTAssertEqual(QuickComposeNotice.withoutProblem(queued), queued)
        XCTAssertEqual(QuickComposeNotice.after(.done, botName: "OSS", showsInChat: true, current: queued), queued)
        XCTAssertNil(QuickComposeNotice.withoutProblem(nil))
    }

    func testAChatClosedWhileScrolledUpOpensThereAgain() {
        var state = chatting()
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.setDrawer(expanded: true)
        state.scrolled(.userScrolled(towardOlder: true))
        let before = state.replacements
        state.setDrawer(expanded: false, leaving: place)
        XCTAssertEqual(state.arrival, place)
        // A reply in between neither moves it nor follows.
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertFalse(state.scroll.following)
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.arrival, place)
        XCTAssertGreaterThan(state.replacements, before, "the list is told to go there")
        // Closed, then left for another Bot and back.
        state.setDrawer(expanded: false, leaving: place)
        state.select("threebot")
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
        // One that followed opens at the newest message.
        var following = chatting()
        following.setDrawer(expanded: true)
        following.setDrawer(expanded: false, leaving: place)
        XCTAssertNil(following.arrival)
        XCTAssertTrue(following.scroll.following)
    }

    // MARK: Helpers

    func message(_ id: String, _ role: QuickComposeChatMessage.Role, _ text: String = "text", streaming: Bool = false) -> QuickComposeChatMessage {
        QuickComposeChatMessage(id: id, role: role, text: text, streaming: streaming)
    }

    func history(_ slug: String, _ messages: [QuickComposeChatMessage], version: String = "v1", loaded: Bool = true) -> QuickComposeHistory {
        QuickComposeHistory(slug: slug, version: version, loaded: loaded, messages: messages)
    }
}

final class QuickComposeHistoryTests: XCTestCase {
    private func message(_ id: String, _ role: QuickComposeChatMessage.Role, _ text: String = "text", streaming: Bool = false) -> QuickComposeChatMessage {
        QuickComposeChatMessage(id: id, role: role, text: text, streaming: streaming)
    }

    private func history(_ messages: [QuickComposeChatMessage], slug: String = "oss", loaded: Bool = true, failed: Bool = false) -> QuickComposeHistory {
        QuickComposeHistory(slug: slug, version: "v", loaded: loaded, failed: failed, messages: messages)
    }

    // MARK: Parsing

    func testSnapshotParsesMessagesPresenceAndVersion() {
        let reply: [String: Any] = [
            "ok": true, "version": "abc123", "slug": "oss", "loaded": true, "failed": false, "more": false,
            "messages": [
                ["id": "u1", "role": "user", "text": "  hi  ", "at": "2026-12-21T10:00:01.500Z"],
                ["id": "b1", "role": "bot", "text": "hello", "at": "2026-12-21T10:00:02Z", "streaming": true, "attachments": 2],
            ],
            "presence": [
                ["slug": "oss", "status": "working", "color": "#14b8a6"],
                ["slug": "threebot", "status": "unread"],
                ["slug": "career", "status": "from-the-future", "color": "teal"],
                ["status": "idle"],
            ],
        ]
        guard case .snapshot(let history, let presence) = QuickComposeWatchReply.parse(reply, slug: "oss") else {
            return XCTFail("a snapshot")
        }
        XCTAssertEqual(history.version, "abc123")
        XCTAssertTrue(history.loaded)
        XCTAssertNil(history.online, "omitted online stays nil instead of assuming online")
        XCTAssertEqual(history.phase, .ready)
        XCTAssertEqual(history.messages.map(\.text), ["hi", "hello"])
        XCTAssertEqual(history.messages[0].role, .user)
        XCTAssertEqual(history.messages[0].at, Date(timeIntervalSince1970: 1_797_847_201.5))
        XCTAssertEqual(history.messages[1].at, Date(timeIntervalSince1970: 1_797_847_202))
        XCTAssertTrue(history.messages[1].streaming)
        XCTAssertEqual(history.messages[1].attachments, 2)
        XCTAssertEqual(presence?["oss"], QuickComposePresence(activity: .working, color: QuickComposeColor(red: 20.0 / 255, green: 184.0 / 255, blue: 166.0 / 255)))
        XCTAssertEqual(presence?["threebot"]?.activity, .unread)
        XCTAssertEqual(presence?["career"], QuickComposePresence(activity: .idle, color: nil), "unknown status and a named color read as idle and no color")
        XCTAssertEqual(presence?.count, 3)
    }

    func testMalformedMessagesAreDroppedAndRepeatsKeptOnce() {
        let raw: [Any] = [
            ["id": "a", "role": "user", "text": "one"],
            ["id": "a", "role": "bot", "text": "repeat"],
            ["id": "", "role": "user", "text": "no id"],
            ["id": "b", "role": "system", "text": "unknown role"],
            ["id": "c", "role": "bot", "text": "   "],
            ["id": "d", "role": "bot", "text": "", "attachments": 3],
            ["id": "e", "role": "user", "text": "streams?", "streaming": true, "attachments": 500],
            "junk",
        ]
        let (messages, dropped) = QuickComposeHistory.parseMessages(raw)
        XCTAssertFalse(dropped)
        XCTAssertEqual(messages.map(\.id), ["a", "d", "e"])
        XCTAssertEqual(messages[1].attachments, 3, "a file with no words still shows")
        XCTAssertFalse(messages[2].streaming, "only the Bot's answer streams")
        XCTAssertEqual(messages[2].attachments, 99)
        XCTAssertTrue(QuickComposeHistory.parseMessages(nil).messages.isEmpty)
        XCTAssertTrue(QuickComposeHistory.parseMessages("nope").messages.isEmpty)
    }

    func testHistoryIsWindowedAndClipped() {
        let raw: [Any] = (0..<(QuickComposeHistory.maxMessages + 7)).map { ["id": "m\($0)", "role": "user", "text": "n\($0)"] }
        let (messages, dropped) = QuickComposeHistory.parseMessages(raw)
        XCTAssertTrue(dropped)
        XCTAssertEqual(messages.count, QuickComposeHistory.maxMessages)
        XCTAssertEqual(messages.last?.id, "m\(QuickComposeHistory.maxMessages + 6)")
        let long = QuickComposeHistory.parseMessages([["id": "x", "role": "bot", "text": String(repeating: "\u{1F600}", count: 3_000)]]).messages[0]
        XCTAssertLessThanOrEqual(long.text.utf16.count, QuickComposeHistory.maxText)
        XCTAssertTrue(long.text.hasSuffix("\u{2026}"))
        guard case .snapshot(let windowed, _) = QuickComposeWatchReply.parse(["ok": true, "version": "v", "slug": "oss", "loaded": true, "messages": raw], slug: "oss") else {
            return XCTFail("a snapshot")
        }
        XCTAssertTrue(windowed.more, "dropping old messages offers the full window for them")
    }

    func testSnapshotCarriesTheConnection() {
        guard case .snapshot(let history, _) = QuickComposeWatchReply.parse(["ok": true, "version": "v", "slug": "oss", "loaded": true, "online": false], slug: "oss") else {
            return XCTFail("a snapshot")
        }
        XCTAssertEqual(history.online, false)
    }

    func testWatchAnswersOtherThanASnapshot() {
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": true, "version": "v", "unchanged": true], slug: "oss"), .unchanged)
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": false, "reason": "closed"], slug: "oss"), .closed)
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": true, "version": "v", "slug": "career", "loaded": true], slug: "oss"), .closed,
                       "an answer for the Bot before a switch is not shown")
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": false, "reason": "signedOut"], slug: "oss"), .refused(.signedOut))
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": false, "reason": "unsupported"], slug: "oss"), .refused(.unsupported))
        XCTAssertEqual(QuickComposeWatchReply.parse(nil, slug: "oss"), .refused(.failed("Threebot did not answer.")))
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": true], slug: "oss"), .refused(.failed("Threebot did not answer.")))
    }

    // MARK: States

    func testPhaseForLoadingEmptyReadyAndFailed() {
        XCTAssertEqual(history([], loaded: false).phase, .loading)
        XCTAssertEqual(history([], loaded: true).phase, .empty)
        XCTAssertEqual(history([], loaded: true, failed: true).phase, .failed)
        XCTAssertEqual(history([message("a", .user)], loaded: false, failed: true).phase, .ready, "what is here stays shown")
    }

    func testChangeBetweenHistories() {
        let one = history([message("u1", .user)])
        XCTAssertEqual(one.change(from: nil), .reset)
        XCTAssertEqual(one.change(from: history([message("u1", .user)], slug: "career")), .reset)
        XCTAssertEqual(one.change(from: one), .none)
        let replying = history([message("u1", .user), message("b1", .bot, "On", streaming: true)])
        XCTAssertEqual(replying.change(from: one), .appended(count: 1))
        let streamed = history([message("u1", .user), message("b1", .bot, "On it", streaming: true)])
        XCTAssertEqual(streamed.change(from: replying), .updated)
        let sent = history([message("u1", .user), message("b1", .bot, "On it"), message("u2", .user), message("u3", .user)])
        XCTAssertEqual(sent.change(from: streamed), .appended(count: 2))
    }

    // MARK: Scrolling

    func testScrollFollowsUntilThePersonScrollsUp() {
        var scroll = QuickComposeScroll()
        XCTAssertTrue(scroll.handle(.opened))
        XCTAssertTrue(scroll.handle(.history(.reset)))
        XCTAssertTrue(scroll.handle(.history(.appended(count: 1))))
        XCTAssertTrue(scroll.handle(.history(.updated)), "a streaming reply keeps the bottom in view")
        XCTAssertFalse(scroll.handle(.history(.none)))

        XCTAssertFalse(scroll.handle(.userScrolled(towardOlder: true)))
        XCTAssertFalse(scroll.following)
        XCTAssertFalse(scroll.handle(.bottom(visible: false)))
        XCTAssertFalse(scroll.handle(.history(.appended(count: 2))), "reading older messages is never yanked away")
        XCTAssertFalse(scroll.handle(.history(.updated)))
        XCTAssertFalse(scroll.handle(.history(.appended(count: 1))))
        XCTAssertEqual(scroll.unseen, 3)

        XCTAssertFalse(scroll.handle(.bottom(visible: true)))
        XCTAssertTrue(scroll.following)
        XCTAssertEqual(scroll.unseen, 0)
    }

    func testStreamingNeverOutrunsAnUpwardScroll() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        // A reply streams: each step scrolls, and growing content hides the bottom between steps.
        for _ in 0..<5 {
            XCTAssertTrue(scroll.handle(.history(.updated)))
            scroll.handle(.bottom(visible: false))
            scroll.handle(.bottom(visible: true))
        }
        // The person scrolls up mid-stream: following stops at once, however fast steps come.
        scroll.handle(.userScrolled(towardOlder: true))
        for _ in 0..<20 {
            XCTAssertFalse(scroll.handle(.history(.updated)), "no step pulls them back down")
            scroll.handle(.bottom(visible: false))
        }
        XCTAssertFalse(scroll.following)
        XCTAssertFalse(scroll.handle(.history(.appended(count: 1))))
        XCTAssertEqual(scroll.unseen, 1, "the pill counts what arrived")
    }

    func testBottomLeavingViewAloneNeverStopsFollowing() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        scroll.handle(.bottom(visible: false))
        XCTAssertTrue(scroll.following, "content growing under the bottom is not the person scrolling")
        XCTAssertTrue(scroll.handle(.history(.appended(count: 1))))
    }

    func testScrollingDownWhileTheBottomShowsFollowsAgain() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        // A nudge up that keeps the bottom in view, then back down.
        scroll.handle(.userScrolled(towardOlder: true))
        XCTAssertFalse(scroll.following)
        scroll.handle(.userScrolled(towardOlder: false))
        XCTAssertTrue(scroll.following)
        // Scrolling down far from the bottom does not follow yet.
        scroll.handle(.userScrolled(towardOlder: true))
        scroll.handle(.bottom(visible: false))
        scroll.handle(.userScrolled(towardOlder: false))
        XCTAssertFalse(scroll.following)
    }

    func testSendingAndOpeningAlwaysGoToTheBottom() {
        for event in [QuickComposeScroll.Event.sent, .opened, .history(.reset)] {
            var scroll = QuickComposeScroll()
            scroll.handle(.userScrolled(towardOlder: true))
            scroll.handle(.bottom(visible: false))
            scroll.handle(.history(.appended(count: 4)))
            XCTAssertTrue(scroll.handle(event), "\(event)")
            XCTAssertTrue(scroll.following)
            XCTAssertEqual(scroll.unseen, 0)
        }
    }

    // MARK: Presence

    func testActivityReadsThePageStatus() {
        XCTAssertEqual(QuickComposeActivity(status: "working"), .working)
        XCTAssertEqual(QuickComposeActivity(status: "nonsense"), .idle)
        XCTAssertTrue(QuickComposeActivity.working.isBusy)
        XCTAssertTrue(QuickComposeActivity.waiting.needsYou)
        XCTAssertTrue(QuickComposeActivity.unread.isUnread)
        XCTAssertFalse(QuickComposeActivity.done.isBusy)
        for activity in QuickComposeActivity.allCases {
            let text = activity.caption ?? ""
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }

    func testColorParsesHexOnly() {
        XCTAssertEqual(QuickComposeColor.parse("#ffffff"), QuickComposeColor(red: 1, green: 1, blue: 1))
        XCTAssertEqual(QuickComposeColor.parse(" #F00 "), QuickComposeColor(red: 1, green: 0, blue: 0))
        XCTAssertNil(QuickComposeColor.parse("teal"))
        XCTAssertNil(QuickComposeColor.parse("#12345"))
        XCTAssertNil(QuickComposeColor.parse("#gggggg"))
        XCTAssertEqual(QuickComposeColor.placeholder(seed: "oss"), QuickComposeColor.placeholder(seed: "oss"))
    }

    // MARK: Watch loop

    func testWatchSessionBacksOffAndStopsWhenItShould() {
        var session = QuickComposeWatchSession(token: "token-1")
        XCTAssertEqual(session.delay, 0)
        XCTAssertTrue(session.record(.refused(.notReady)))
        XCTAssertEqual(session.delay, 0.5)
        XCTAssertTrue(session.record(.refused(.failed("x"))))
        XCTAssertEqual(session.delay, 1)
        for _ in 0..<10 { _ = session.record(.refused(.notReady)) }
        XCTAssertEqual(session.delay, 8)
        XCTAssertTrue(session.record(.unchanged))
        XCTAssertEqual(session.delay, 0)
        _ = session.record(.refused(.notReady))
        XCTAssertEqual(session.source, .bridge)
        XCTAssertTrue(session.record(.refused(.unsupported)), "an older page has no watch: T3 is asked instead")
        XCTAssertEqual(session.source, .stock)
        XCTAssertEqual(session.delay, 0, "at once")
        XCTAssertTrue(session.record(.refused(.failed("x"))), "a lost connection is tried again")
        XCTAssertEqual(session.source, .stock)
        XCTAssertFalse(session.record(.refused(.unsupported)), "nor can T3: stop asking")
        XCTAssertFalse(session.record(.refused(.unknownBot)))
        XCTAssertFalse(session.record(.refused(.signedOut)), "a sign-out drops the Bots it watched")
        XCTAssertNotEqual(QuickComposeWatchSession().token, QuickComposeWatchSession().token, "each opening has its own token")
    }

    func testAWatchThePageClosedGoesOnUnderAFreshToken() {
        var tokens = QuickComposeWatchTokens(launch: "a1b2c3d4e5f60718")
        var session = QuickComposeWatchSession(token: tokens.next())
        XCTAssertEqual(QuickComposeWatchReply.parse(["ok": false, "reason": "closed"], slug: "oss"), .closed)
        XCTAssertTrue(session.record(.closed), "the popover is still open")
        session.renew(token: tokens.next())
        XCTAssertEqual(session.token, "a1b2c3d4e5f60718-2")
        XCTAssertEqual(session.delay, 0.5, "a new token does not start the wait over")
        XCTAssertTrue(session.record(.refused(.unsupported)))
        XCTAssertEqual(session.source, .stock)
        session.switchedBot()
        XCTAssertEqual(session.source, .stock, "the same page still has no bridge for another Bot")
        XCTAssertTrue(session.record(.closed))
        session.renew(token: tokens.next())
        XCTAssertEqual(session.source, .bridge, "the page that comes back may be a newer one")
        XCTAssertEqual(session.delay, 0.5)
        for _ in 0..<10 {
            XCTAssertTrue(session.record(.closed))
            session.renew(token: tokens.next())
        }
        XCTAssertEqual(session.delay, 8, "a page that keeps closing is asked at most every 8 s")
        XCTAssertTrue(session.record(.unchanged))
        XCTAssertEqual(session.delay, 0)
    }

    func testABotOnlyTheListKnowsIsAskedForLessAndLess() {
        var session = QuickComposeWatchSession(token: "token-1")
        var waits: [TimeInterval] = []
        for _ in 0..<7 {
            // The loop stops, the list still has the Bot, and the next loop starts with `delay`.
            XCTAssertFalse(session.record(.refused(.unknownBot)))
            waits.append(session.delay)
        }
        XCTAssertEqual(waits, [0.5, 1, 2, 4, 8, 8, 8])
        let snapshot = QuickComposeHistory(slug: "oss", version: "v1", loaded: true, messages: [])
        XCTAssertTrue(session.record(.snapshot(snapshot, presence: [:])))
        XCTAssertEqual(session.delay, 0, "the page has caught up")
        XCTAssertFalse(session.record(.refused(.unknownBot)))
        XCTAssertEqual(session.delay, 0.5, "and starts over the next time")
        session.switchedBot()
        XCTAssertEqual(session.delay, 0, "another Bot is asked for at once")
        XCTAssertEqual(session.token, "token-1", "under the same token, so the page moves its subscription")
    }

    func testWatchTokensOnlyGrowAndMatchThePage() {
        var tokens = QuickComposeWatchTokens(launch: "a1b2c3d4e5f60718")
        XCTAssertEqual(tokens.next(), "a1b2c3d4e5f60718-1")
        XCTAssertEqual(tokens.next(), "a1b2c3d4e5f60718-2")
        var fresh = QuickComposeWatchTokens()
        let token = fresh.next()
        // The page's TOKEN: /^([A-Za-z0-9]{8,40})-(\d{1,12})$/
        let parts = token.split(separator: "-")
        XCTAssertEqual(parts.count, 2)
        XCTAssertTrue((8...40).contains(parts[0].count) && parts[0].allSatisfy { $0.isLetter || $0.isNumber } && parts[0].allSatisfy(\.isASCII))
        XCTAssertEqual(parts[1], "1")
        XCTAssertNotEqual(QuickComposeWatchTokens().launch, QuickComposeWatchTokens().launch)
    }

    func testUnchangedKeepsTheOfflineBannerUntilASnapshotSaysOnline() {
        let offline = QuickComposeHistory(slug: "oss", version: "v1", loaded: true, online: false, messages: [])
        let omitted = QuickComposeHistory(slug: "oss", version: "v1b", loaded: true, online: nil, messages: [])
        let online = QuickComposeHistory(slug: "oss", version: "v2", loaded: true, online: true, messages: [])
        let offlineBanner = QuickComposeWatchSession.banner(for: .snapshot(offline, presence: [:]))
        XCTAssertEqual(offlineBanner, QuickComposeWatchSession.offlineBanner)
        // The page still matches the offline snapshot the ask named: the banner stays.
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .unchanged, last: offline), QuickComposeWatchSession.offlineBanner)
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .unchanged, last: offline), QuickComposeWatchSession.offlineBanner, "however many quiet polls")
        // A snapshot that omits online never clears an active offline banner either.
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .snapshot(omitted, presence: [:]), last: offline), QuickComposeWatchSession.offlineBanner)
        // Only a snapshot that explicitly says online clears it.
        XCTAssertNil(QuickComposeWatchSession.banner(for: .snapshot(online, presence: [:]), last: offline))
        XCTAssertNil(QuickComposeWatchSession.banner(for: .unchanged, last: online))
        XCTAssertNil(QuickComposeWatchSession.banner(for: .unchanged, last: nil))
    }

    func testBannersAreCalmAndDashFree() {
        XCTAssertNil(QuickComposeWatchSession.banner(for: .unchanged))
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .closed), "Reconnecting")
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .refused(.notReady)), "Reconnecting")
        let offline = QuickComposeHistory(slug: "oss", version: "v", loaded: true, online: false, messages: [])
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .snapshot(offline, presence: [:])), "Offline. Sends wait until Threebot reconnects")
        XCTAssertNil(QuickComposeWatchSession.banner(for: .snapshot(QuickComposeHistory(slug: "oss", version: "v", loaded: true, messages: []), presence: [:])))
        XCTAssertEqual(QuickComposeWatchSession.banner(for: .refused(.signedOut)), "Sign in to see this chat")
        for reply in [QuickComposeWatchReply.refused(.signedOut), .refused(.unsupported), .refused(.unknownBot), .refused(.failed("x"))] {
            let text = QuickComposeWatchSession.banner(for: reply) ?? ""
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }
}

final class QuickComposeBridgeTests: XCTestCase {
    func testPageOriginMatchesBrowserSpelling() {
        XCTAssertEqual(QuickComposeBridge.pageOrigin(for: URL(string: "http://127.0.0.1:3780/")!), "http://127.0.0.1:3780")
        XCTAssertEqual(QuickComposeBridge.pageOrigin(for: URL(string: "https://Bot.Example.com:443/")!), "https://bot.example.com")
        XCTAssertEqual(QuickComposeBridge.pageOrigin(for: URL(string: "http://localhost:80/")!), "http://localhost")
        XCTAssertEqual(QuickComposeBridge.pageOrigin(for: URL(string: "https://bot.example.com:8443/")!), "https://bot.example.com:8443")
        XCTAssertEqual(QuickComposeBridge.pageOrigin(for: URL(string: "http://[::1]:3780/")!), "http://[::1]:3780")
    }

    func testPageOriginRefusesOtherSchemes() {
        XCTAssertNil(QuickComposeBridge.pageOrigin(for: URL(string: "file:///tmp/x")!))
        XCTAssertNil(QuickComposeBridge.pageOrigin(for: URL(string: "ftp://bot.example.com/")!))
    }

    func testArgumentsCarryTextOnlyForSend() {
        let gateway = URL(string: "https://bot.example.com/")!
        let send = QuickComposeBridge.arguments(action: .send, slug: "oss", text: "hi", messageId: "id-1", token: "a1b2c3d4-3", gateway: gateway)
        XCTAssertEqual(send, ["action": "send", "slug": "oss", "text": "hi", "messageId": "id-1", "token": "a1b2c3d4-3", "origin": "https://bot.example.com"])
        let open = QuickComposeBridge.arguments(action: .open, slug: "oss", text: "secret draft", messageId: "id-1", token: "a1b2c3d4-3", gateway: gateway)
        XCTAssertEqual(open, ["action": "open", "slug": "oss", "text": "", "messageId": "", "token": "", "origin": "https://bot.example.com"])
        // The script reads every one of them, so each is always there.
        XCTAssertEqual(QuickComposeBridge.arguments(action: .send, slug: "oss", text: "hi", gateway: gateway)?["token"], "")
        XCTAssertNil(QuickComposeBridge.arguments(action: .send, slug: "oss", text: "hi", gateway: URL(string: "file:///x")!))
    }

    func testScriptChecksOriginBeforeAnythingElse() {
        let firstLine = QuickComposeBridge.script.split(separator: "\n").first.map(String.init)
        XCTAssertEqual(firstLine, "if (location.origin !== origin) return { ok: false, reason: \"notReady\" };")
        XCTAssertTrue(QuickComposeBridge.script.contains("threebot:quick-compose"))
        XCTAssertTrue(QuickComposeBridge.script.contains("detail: { action, slug, text, messageId, token, reply }"))
    }

    func testAFinishedPageLoadAsksAfreshUnderTheSameToken() {
        // Closing the token would end a send the page still holds until sign-in settles.
        var session = QuickComposeWatchSession(token: "a1b2c3d4-3")
        _ = session.record(.refused(.unsupported))
        _ = session.record(.refused(.failed("x")))
        XCTAssertEqual(session.source, .stock)
        XCTAssertGreaterThan(session.delay, 0)
        session.pageReady()
        XCTAssertEqual(session.token, "a1b2c3d4-3")
        XCTAssertEqual(session.source, .bridge)
        XCTAssertEqual(session.delay, 0)
    }

    func testScriptOutwaitsThePageDelivery() {
        // The page may wait 4 s for sign-in, then T3's 30 s dispatch twice when it sends a replacement id.
        XCTAssertGreaterThan(QuickComposeBridge.timeoutMilliseconds, 4_000 + 2 * 30_000)
        XCTAssertTrue(QuickComposeBridge.script.contains("}), \(QuickComposeBridge.timeoutMilliseconds));"))
        XCTAssertFalse(QuickComposeBridge.script.contains("20000"))
    }

    func testWatchArgumentsCarryOnlyWhatTheyNeed() {
        let gateway = URL(string: "https://bot.example:443/")!
        XCTAssertEqual(QuickComposeBridge.watchArguments(action: .watch, slug: "oss", since: "v1", token: "t-1", gateway: gateway),
                       ["action": "watch", "slug": "oss", "since": "v1", "token": "t-1", "origin": "https://bot.example"])
        XCTAssertEqual(QuickComposeBridge.watchArguments(action: .unwatch, slug: "oss", since: "v1", token: "t-1", gateway: gateway),
                       ["action": "unwatch", "slug": "", "since": "", "token": "t-1", "origin": "https://bot.example"])
        XCTAssertNil(QuickComposeBridge.watchArguments(action: .watch, slug: "oss", since: "", token: "t", gateway: URL(string: "file:///tmp")!))
    }

    func testWatchScriptChecksOriginFirstAndOutwaitsThePage() {
        let firstLine = QuickComposeBridge.watchScript.split(separator: "\n").first.map(String.init)
        XCTAssertEqual(firstLine, "if (location.origin !== origin) return { ok: false, reason: \"notReady\" };")
        XCTAssertTrue(QuickComposeBridge.watchScript.contains("\(QuickComposeBridge.watchTimeoutMilliseconds)"))
        // The page's 4 s sign-in wait and 20 s watch (QUICK_COMPOSE_BOOT_WAIT_MS, QUICK_COMPOSE_WATCH_WAIT_MS).
        XCTAssertGreaterThan(QuickComposeBridge.watchTimeoutMilliseconds, 4_000 + 20_000)
    }

    // MARK: Stock gateway (no page bridge)

    private func json(_ value: Any) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }

    private func object(_ text: String) -> NSDictionary? { (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? NSDictionary }

    private func chunk(_ request: String, _ values: [String: Any]...) -> [String: Any] { ["_tag": "Chunk", "requestId": request, "values": values] }

    private func item(_ id: String, _ ordinal: Int, _ text: String, bot: Bool = false, _ extra: [String: Any] = [:]) -> [String: Any] {
        ["id": id, "type": bot ? "assistant_message" : "user_message", "ordinal": ordinal, "runId": "r-\(id)", "text": text,
         "startedAt": NSNull(), "updatedAt": "2026-12-21T10:00:00.000Z"].merging(extra) { $1 }
    }

    private func threadSnapshot(_ request: String, _ items: [[String: Any]], runs: [[String: Any]] = [], more: Bool = false) -> [String: Any] {
        chunk(request, ["kind": "snapshot", "snapshotSequence": 4, "hasMoreHistory": more, "projection": ["turnItems": items, "runs": runs]])
    }

    private func feed(_ frames: [[String: Any]]) -> QuickComposeStockFeed {
        var feed = QuickComposeStockFeed()
        feed.follow(request: "2")
        for answer in QuickComposeStockEvent.parse(json(frames)) { feed.apply(answer) }
        return feed
    }

    func testStockRequestsAreTheOnesTheOldPageSends() {
        XCTAssertEqual(object(QuickComposeStockRequest.shell(id: "1")),
                       ["_tag": "Request", "id": "1", "tag": "orchestration.subscribeShell", "payload": ["omitIdleSubagents": true], "headers": [Any]()])
        XCTAssertEqual(object(QuickComposeStockRequest.thread(id: "2", threadId: "t/1")),
                       ["_tag": "Request", "id": "2", "tag": "orchestration.subscribeThread", "headers": [Any](),
                        "payload": ["threadId": "t/1", "acceptBoundedSnapshot": true, "acceptCompactTurnItems": true] as [String: Any]])
        XCTAssertEqual(object(QuickComposeStockRequest.interrupt(id: "2")), ["_tag": "Interrupt", "requestId": "2"])
    }

    func testStockSendCarriesOneIdForTheMessageAndItsReceipt() {
        let id = "0c1f6a5e-0000-4000-8000-000000000001"
        let frame = object(QuickComposeStockRequest.dispatch(threadId: "t1", text: "Line one\n\"two\" \u{1F916}", messageId: id))
        XCTAssertEqual(frame?["tag"] as? String, "orchestration.dispatchCommand")
        XCTAssertEqual(frame?["payload"] as? NSDictionary, [
            "type": "message.dispatch", "threadId": "t1", "messageId": id, "commandId": id, "text": "Line one\n\"two\" \u{1F916}", "attachments": [Any](),
            "createdBy": "user", "creationSource": "web", "deliveryIntent": "steer", "dispatchMode": ["type": "start_immediately"],
        ] as NSDictionary)
        XCTAssertEqual(QuickComposeStockRequest.outgoing("hi", ultrathink: false), "hi")
        XCTAssertEqual(QuickComposeStockRequest.outgoing("hi", ultrathink: true), "Ultrathink: hi")
        XCTAssertEqual(QuickComposeStockRequest.outgoing("ULTRATHINK: hi", ultrathink: true), "ULTRATHINK: hi")
    }

    func testStockHistoryKeepsOnlyThePersonsAndTheBotsWords() {
        let shown = feed([threadSnapshot("2", [
            item("late", 9, "the answer", bot: true, ["streaming": true]),
            item("mine", 1, "  hello ![shot](t3-context://a/b) ", ["startedAt": "2026-12-21T09:00:00.000Z", "senderThreadId": NSNull(), "scheduledTaskId": NSNull()]),
            item("agent", 2, "from another Bot", ["createdBy": "agent"]),
            item("server", 3, "from the server", ["creationSource": "server"]),
            item("thread", 4, "from a thread", ["senderThreadId": "t9"]),
            item("linked", 5, "from a linked one", ["linkedSender": ["environmentId": "e"]]),
            item("routine", 6, "from a routine", ["scheduledTaskId": "task"]),
            item("compact", 7, "/compact", ["idleCompaction": "auto"]),
            item("think", 8, "Ultrathink: why?"),
            item("back", 10, "taken back"),
            item("blank", 11, "  \n"),
            item("files", 12, "", ["attachments": [["id": "a"], ["id": "b"]]]),
            ["id": "tool", "type": "command_execution", "ordinal": 13, "text": "ls"],
        ], runs: [["id": "r-back", "status": "rolled_back"], ["id": "r-mine", "status": "completed"]])]).history(slug: "oss", version: "s1")
        XCTAssertEqual(shown.messages.map(\.id), ["mine", "think", "late", "files"])
        XCTAssertEqual(shown.messages.map(\.text), ["hello", "why?", "the answer", ""])
        XCTAssertEqual(shown.messages.map(\.role), [.user, .user, .bot, .user])
        XCTAssertEqual(shown.messages.map(\.streaming), [false, false, true, false])
        XCTAssertEqual(shown.messages[3].attachments, 2)
        XCTAssertEqual(shown.messages[0].at, QuickComposeHistory.date("2026-12-21T09:00:00.000Z"), "when it started, else when it changed")
        XCTAssertNotNil(shown.messages[1].at)
        XCTAssertTrue(shown.loaded)
        XCTAssertFalse(shown.more)
        XCTAssertEqual(shown.online, true)
    }

    func testStockHistoryReadsTheVisibleItemsAndTheNewestForty() {
        let rows = (1...45).map { ["item": item("m\($0)", $0, "text \($0)", bot: $0 % 2 == 0)] }
        let frame = chunk("2", ["kind": "snapshot", "projection": ["visibleTurnItems": rows, "turnItems": [item("hidden", 99, "not shown")], "runs": [Any]()]])
        let history = feed([frame]).history(slug: "oss", version: "s1")
        XCTAssertEqual(history.messages.count, QuickComposeHistory.maxMessages)
        XCTAssertEqual(history.messages.first?.id, "m6")
        XCTAssertEqual(history.messages.last?.id, "m45")
        XCTAssertTrue(history.more)
        XCTAssertTrue(feed([threadSnapshot("2", [item("a", 1, "x")], more: true)]).history(slug: "oss", version: "s1").more, "T3 holds older ones back")
    }

    func testLongTextIsCutBetweenWholeCharacters() {
        // One unit before the limit sits in the middle of each of these.
        for (name, unit) in [("a surrogate pair", "\u{1F916}"), ("a joined emoji", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"), ("an accent", "e\u{301}")] {
            for lead in ["", "a", "ab"] {
                let clipped = QuickComposeHistory.clip(lead + String(repeating: unit, count: 4_000))
                XCTAssertLessThanOrEqual(clipped.utf16.count, QuickComposeHistory.maxText, name)
                XCTAssertGreaterThan(clipped.utf16.count, QuickComposeHistory.maxText - 12, name)
                XCTAssertTrue(clipped.hasSuffix("\u{2026}"), name)
                XCTAssertFalse(clipped.unicodeScalars.contains("\u{FFFD}"), name)
                XCTAssertEqual(Set(clipped.dropFirst(lead.count).dropLast()), [Character(unit)], "\(name): only whole ones")
            }
        }
        let endless = QuickComposeHistory.clip("e" + String(repeating: "\u{301}", count: 6_000))
        XCTAssertGreaterThan(endless.utf16.count, 3_000, "one endless character is still cut, between its marks")
        XCTAssertLessThanOrEqual(endless.utf16.count, QuickComposeHistory.maxText)
        XCTAssertEqual(QuickComposeHistory.clip(String(repeating: "a", count: 4_000)).count, 4_000)
    }

    func testStockFeedFollowsAReplyAsItStreamsAndATurnTakenBack() {
        var feed = feed([threadSnapshot("2", [item("q", 1, "why?")])])
        func apply(_ value: [String: Any], request: String = "2") {
            for answer in QuickComposeStockEvent.parse(json([chunk(request, value)])) { feed.apply(answer) }
        }
        func texts() -> [String] { feed.messages.kept.map(\.text) }
        let changes = feed.changes
        apply(["kind": "event", "sequence": 5, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Bec", bot: true, ["streaming": true])]])
        XCTAssertEqual(texts(), ["why?", "Bec"])
        apply(["kind": "event", "sequence": 6, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Because.", bot: true)]])
        XCTAssertEqual(texts(), ["why?", "Because."])
        XCTAssertEqual(feed.messages.kept.last?.streaming, false)
        XCTAssertEqual(feed.changes, changes + 2)
        apply(["kind": "event", "sequence": 6, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Because.", bot: true)]])
        apply(["kind": "event", "sequence": 7, "event": ["type": "turn-item.updated", "payload": item("x", 3, "old chat", bot: true)]], request: "7")
        XCTAssertEqual(feed.changes, changes + 2, "nothing new, and nothing from another subscription")
        apply(["kind": "event", "sequence": 8, "event": ["type": "run.updated", "payload": ["id": "r-a", "status": "rolled_back"]]])
        XCTAssertEqual(texts(), ["why?"])
        XCTAssertEqual(QuickComposeStockEvent.parse("<html>"), [])
        XCTAssertEqual(QuickComposeStockEvent.parse(#"[{"_tag":"Pong"},{"_tag":"Defect","defect":"x"},7]"#), [])
    }

    func testStockStatusMatchesThePagesBotStatus() {
        func status(_ body: [String: Any]) -> QuickComposeActivity { QuickComposeStockShell.activity(["status": "completed", "latestRunCompletedAt": NSNull()].merging(body) { $1 }) }
        let reply: ([String: Any]) -> [String: Any] = { ["role": "assistant", "text": "Done.", "updatedAt": "2026-12-21T10:00:00.000Z"].merging($0) { $1 } }
        XCTAssertEqual(status(["pendingRuntimeRequest": ["id": "q"], "status": "running"]), .waiting)
        for run in ["preparing", "queued", "starting", "running", "waiting"] { XCTAssertEqual(status(["status": run]), .working, run) }
        XCTAssertEqual(status(["status": "running", "activityRunStatus": "completed"]), .idle, "the run that counts is over")
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": "2026-12-21T09:00:00.000Z"]), .unread)
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": NSNull()]), .unread)
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": "2026-12-21T10:00:01.000Z"]), .idle)
        XCTAssertEqual(QuickComposeStockShell.activity(["status": "completed", "latestVisibleMessage": reply([:])]), .unread, "an older T3 only has the message")
        XCTAssertEqual(QuickComposeStockShell.activity(["status": "completed", "latestVisibleMessage": reply(["role": "user"])]), .idle)
        XCTAssertEqual(status(["settledOverride": "settled"]), .done)
        XCTAssertEqual(status(["settledAt": "2026-12-21T10:00:00.000Z"]), .done)
        XCTAssertEqual(status(["settledAt": "2026-12-21T10:00:00.000Z", "settledOverride": "active"]), .idle)
        XCTAssertEqual(status(["settledOverride": "settled", "status": "failed"]), .failed)
        XCTAssertEqual(status(["status": "failed"]), .failed)
        XCTAssertEqual(status(["lastErrorClass": "usage"]), .failed)
        // shared/routine-pass.mts
        for quiet in ["(pass)", "**(PASS)**", "Doesn't qualify. (pass)", "Long report.\n\n\"(pass)\".\n"] { XCTAssertTrue(QuickComposeStockShell.isQuietPass(quiet), quiet) }
        for loud in ["", "- lint (pass)", "(pass)\nAnd one more thing", "all checks (pass)", "pass"] { XCTAssertFalse(QuickComposeStockShell.isQuietPass(loud), loud) }
    }

    /// `quietRoutinePass` and `botStatus` in web/src/store/botsSlice.ts.
    func testStockQuietPassNeedsItsRoutineAndHidesNoFailure() {
        let bots = [QuickComposeStockBot(slug: "oss", threadId: "t1")]
        let pass: [String: Any] = ["role": "assistant", "text": "Nothing new. (pass)", "updatedAt": "2026-12-21T10:00:00.000Z"]
        /// The dot of a Bot whose chat on screen has `messages`.
        func status(_ body: [String: Any], _ messages: [[String: Any]]) -> QuickComposeActivity? {
            let thread = ["id": "t1", "status": "completed", "latestRunId": "r2", "latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "latestVisibleMessage": pass].merging(body) { $1 }
            return feed([chunk("1", ["kind": "snapshot", "snapshot": ["threads": [thread]]]), threadSnapshot("2", messages)]).presence(of: bots, on: nil)?["oss"]?.activity
        }
        let routine = item("sent", 1, "Check the feed", ["runId": "r2", "scheduledTaskId": "task"])
        XCTAssertEqual(status([:], [routine]), .idle, "the routine's own run ended quietly")
        XCTAssertEqual(status([:], [item("mine", 1, "say (pass)", ["runId": "r2"])]), .unread, "a person asked for it")
        XCTAssertEqual(status([:], []), .unread, "not known to be a routine's")
        XCTAssertEqual(status([:], [item("sent", 1, "Check", ["runId": "r1", "scheduledTaskId": "task"])]), .unread, "an earlier run was the routine's")
        XCTAssertEqual(status(["latestRunId": NSNull()], [routine]), .unread)
        XCTAssertEqual(status(["status": "running"], [routine]), .working)
        XCTAssertEqual(status(["pendingRuntimeRequest": ["id": "q"]], [routine]), .waiting)

        // The run after a quiet one failed before it said anything, so "(pass)" is still the last word.
        let seen = ["lastVisitedAt": "2026-12-21T11:00:00.000Z"]
        for failure in [["status": "failed"], ["lastErrorClass": "usage"]] {
            for messages in [[routine], []] {
                XCTAssertEqual(status(failure.merging(seen) { $1 }, messages), .failed, "\(failure)")
                XCTAssertEqual(status(failure, messages), .unread, "as the page shows a failure nobody has seen")
            }
        }
        XCTAssertEqual(status(["status": "failed", "settledOverride": "settled"].merging(seen) { $1 }, [routine]), .failed)
    }

    func testStockRoutineRunsAreKnownAsTheyStartAndStayKnown() {
        let bots = [QuickComposeStockBot(slug: "oss", threadId: "t1")]
        var feed = feed([threadSnapshot("2", [])])
        func apply(_ request: String, _ value: [String: Any]) { for answer in QuickComposeStockEvent.parse(json([chunk(request, value)])) { feed.apply(answer) } }
        apply("1", ["kind": "snapshot", "snapshot": ["threads": [["id": "t1", "status": "completed", "latestRunId": "r2", "latestRunCompletedAt": "2026-12-21T10:00:00.000Z",
                                                                    "latestVisibleMessage": ["role": "assistant", "text": "(pass)"]] as [String: Any]]]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .unread)
        let changes = feed.changes
        apply("2", ["kind": "event", "event": ["type": "turn-item.updated", "payload": item("sent", 1, "Check", ["runId": "r2", "scheduledTaskId": "task"])]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .idle)
        XCTAssertGreaterThan(feed.changes, changes, "the popover hears of it")
        feed.follow(request: "3")
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .idle, "another Bot on screen changes nothing")
    }

    func testStockInterruptEndsAStreamButConfirmsNoCommand() throws {
        func problem(_ exit: [String: Any]) -> QuickComposeStockProblem? { QuickComposeStockProblem(exit: exit) }
        XCTAssertNil(problem(["_tag": "Success", "value": [String: Any]()]))
        let interrupted = try XCTUnwrap(problem(["_tag": "Failure", "cause": [["_tag": "Interrupt", "fiberId": 3]]]), "never a success")
        XCTAssertTrue(interrupted.interrupted)
        let mixed = try XCTUnwrap(problem(["_tag": "Failure", "cause": [["_tag": "Interrupt"], ["_tag": "Fail", "error": ["message": "Busy"]]]]))
        XCTAssertFalse(mixed.interrupted)
        XCTAssertEqual(mixed.message, "Busy")
        // A stream T3 ends is connected again, not shown as a chat that failed.
        let ended = feed([threadSnapshot("2", [item("a", 1, "hi")]), ["_tag": "Exit", "requestId": "2", "exit": ["_tag": "Failure", "cause": [["_tag": "Interrupt"]]]]])
        XCTAssertEqual(ended.broken, .failed("Reconnecting"))
        XCTAssertFalse(ended.failed)
    }

    func testOnlyAMachineIdTheGatewayTakesIsRoutable() {
        for id in ["laptop", "Lap-Top_9", String(repeating: "x", count: 128)] { XCTAssertTrue(QuickComposeStockBot(slug: "a", threadId: "t", environmentId: id).isRoutable, id) }
        for id in [nil, "", "local"] { XCTAssertTrue(QuickComposeStockBot(slug: "a", threadId: "t", environmentId: id).isRoutable) }
        for id in ["lap/top", "..", "a?b", "a#b", "a%2Fb", "a b", "a\n", "\u{E9}", String(repeating: "x", count: 129)] {
            let bot = QuickComposeStockBot(slug: "a", threadId: "t", environmentId: id)
            XCTAssertFalse(bot.isRoutable, id)
            XCTAssertNotNil(bot.environmentId, "never taken for the gateway's own machine")
        }
    }

    func testAPageStillLoadingIsNotTakenForAnOlderOne() {
        XCTAssertEqual(QuickComposeOutcome.unsupported.whileLoading(true), .notReady)
        XCTAssertEqual(QuickComposeOutcome.unsupported.whileLoading(false), .unsupported)
        for outcome in [QuickComposeOutcome.done, .queued, .signedOut, .unknownBot, .notReady, .failed("x")] {
            XCTAssertEqual(outcome.whileLoading(true), outcome)
        }
    }

    func testARedirectedBotListIsASignedOutSession() {
        XCTAssertEqual(QuickComposeBotsRequest(["redirected": false, "status": 200, "body": "[]"]), .body("[]"))
        XCTAssertEqual(QuickComposeBotsRequest(["redirected": true, "status": 0, "body": ""]), .signedOut, "an opaque redirect has no status")
        XCTAssertEqual(QuickComposeBotsRequest(["redirected": true, "status": 200, "body": "<html>Sign in</html>"]), .signedOut)
        for status in [302, 307, 401, 403] { XCTAssertEqual(QuickComposeBotsRequest(["redirected": false, "status": status]), .signedOut, "\(status)") }
        XCTAssertEqual(QuickComposeBotsRequest(["redirected": false, "status": 502, "body": ""]), .http(502))
        XCTAssertEqual(QuickComposeBotsRequest(nil), .http(0))
        XCTAssertTrue(QuickComposeBotsRequest.script.contains("redirect: \"manual\""))
        XCTAssertTrue(QuickComposeBotsRequest.script.hasPrefix("if (location.origin !== origin) return"))
        // How long the page may take: its own limit, or what is left of a closed popover's round.
        let now = ContinuousClock.now
        for (deadline, limit) in [(nil, 6_000), (now + .seconds(8), 6_000), (now + .milliseconds(1_500), 1_500), (now, 1), (now - .seconds(1), 1)] {
            XCTAssertEqual(QuickComposeBotsRequest.limit(by: deadline, now: now), limit)
        }
        XCTAssertLessThan(Duration.milliseconds(QuickComposeBotsRequest.limitMilliseconds), QuickComposeConfirmation.limit)
    }

    func testStockPresenceCoversTheBotsOnThatMachineOnly() {
        let bots = [QuickComposeStockBot(slug: "oss", threadId: "t1", environmentId: "local"), QuickComposeStockBot(slug: "new", threadId: nil),
                    QuickComposeStockBot(slug: "gone", threadId: "t9"), QuickComposeStockBot(slug: "far", threadId: "t2", environmentId: "laptop")]
        var feed = feed([])
        XCTAssertNil(feed.presence(of: bots, on: nil), "not known yet")
        func apply(_ value: [String: Any]) { for answer in QuickComposeStockEvent.parse(json([chunk("1", value)])) { feed.apply(answer) } }
        apply(["kind": "snapshot", "snapshot": ["threads": [["id": "t1", "status": "running"], ["id": "t2", "status": "failed"]]]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?.mapValues(\.activity), ["oss": .working, "new": .new, "gone": .new])
        XCTAssertEqual(feed.presence(of: bots, on: "laptop")?.mapValues(\.activity), ["far": .failed])
        apply(["kind": "snapshot", "resolvedRepositoryIdentityRoots": [Any](), "snapshot": ["threads": [Any](), "projects": [Any]()]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .working, "a list of projects empties nothing")
        apply(["kind": "thread.updated", "thread": ["id": "t1", "status": "completed", "latestRunCompletedAt": NSNull()]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .idle)
        apply(["kind": "thread.removed", "threadId": "t1"])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"]?.activity, .new)
    }

    func testStockScriptChecksTheOriginBeforeItConnectsOrSends() throws {
        let source = QuickComposeStockScript.source
        let check = try XCTUnwrap(source.range(of: "if (location.origin !== origin) return"))
        for use in ["new WebSocket", "JSON.parse(frames)", "action === \"dispatch\""] {
            XCTAssertLessThan(check.lowerBound, try XCTUnwrap(source.range(of: use)).lowerBound, use)
        }
        XCTAssertFalse(source.contains("document.cookie"))
        XCTAssertFalse(source.contains("fetch("))
        let read = QuickComposeStockScript.arguments(.read, link: 3, environment: "laptop", frames: ["{}"], threads: ["t\"1"])
        XCTAssertEqual(read, ["action": "read", "link": "3", "environment": "laptop", "frames": #"["{}"]"#, "threads": #"["t\"1"]"#])
        XCTAssertEqual(QuickComposeStockScript.arguments(.close, link: 3)["frames"], "[]", "closing carries nothing")
        XCTAssertLessThan(QuickComposeStockScript.readMilliseconds, QuickComposeStockScript.leaseMilliseconds)
    }

    func testAReplacedSendIdIsWhatARetryUses() {
        var state = QuickComposeState()
        state.bind(origin: "a")
        XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-1" }, "id-1")
        state.replaceSend(messageId: "id-1", with: "id-2")
        XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-3" }, "id-2")
        state.replaceSend(messageId: "id-1", with: "id-4")
        XCTAssertEqual(state.pendingSends["oss"]?.messageId, "id-2", "an id nobody waits for changes nothing")
        state.settleSend(messageId: "id-2", delivered: true)
        XCTAssertTrue(state.pendingSends.isEmpty)
    }

    func testASnapshotWithoutStatusesKeepsTheLastOnes() {
        var state = QuickComposeState()
        state.bind(origin: "a")
        state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad())
        let history = QuickComposeHistory(slug: "oss", version: "s1", loaded: true, messages: [])
        state.apply(history: history, presence: ["oss": QuickComposePresence(activity: .working)], epoch: state.epoch)
        state.apply(history: history, presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.presence["oss"]?.activity, .working)
    }
}

/// The app's side of the stock client: a Bot list and a page that answers its script, by hand.
@MainActor
private final class FakeStockPage: QuickComposeStockPage {
    var bots: QuickComposeStockBots
    /// Answers for the next reads or sends, in order; with none left the ask waits for `answer`.
    var replies: [QuickComposeStockReply?] = []
    var asked: [[String: String]] = []
    /// The links closed on their own.
    var closed: [String] = []
    /// Every close of everything, sends included.
    var ended: [String] = []
    /// What every further read brings, once `replies` are used up: T3 that never falls silent.
    var chatter: QuickComposeStockReply?
    var listed = 0
    /// By when each list was asked for.
    var deadlines: [ContinuousClock.Instant?] = []
    /// Runs while the Bot list is on its way.
    var whileListing: (() -> Void)?
    private var waiting: [(action: String?, reply: CheckedContinuation<QuickComposeStockReply?, Never>)] = []

    init(_ bots: [QuickComposeStockBot]) { self.bots = .bots(bots) }

    func stockBots(by deadline: ContinuousClock.Instant?) async -> QuickComposeStockBots {
        listed += 1
        deadlines.append(deadline)
        await Task.yield()
        whileListing?()
        return bots
    }

    func runStock(_ arguments: [String: String]) async -> QuickComposeStockReply? {
        asked.append(arguments)
        if !replies.isEmpty { return replies.removeFirst() }
        if let chatter {
            await Task.yield()
            return chatter
        }
        return await withCheckedContinuation { waiting.append((arguments["action"], $0)) }
    }

    func closeStock(_ arguments: [String: String]) {
        // As the script does: a read on a closed link answers so, and `end` takes the sends along.
        if arguments["action"] == "end" {
            ended.append(arguments["link"] ?? "")
            answer(QuickComposeStockReply(ok: false, reason: endedReason), to: "dispatch")
        } else {
            XCTAssertEqual(arguments["action"], "close")
            closed.append(arguments["link"] ?? "")
        }
        answer(QuickComposeStockReply(ok: false, reason: "closed"), to: "read")
    }

    /// What a send answers when it is ended: "closed" before it left, else "unconfirmed".
    var endedReason = "closed"

    func answer(_ reply: QuickComposeStockReply?, to action: String? = nil) {
        let asks = waiting.filter { action == nil || $0.action == action }
        waiting.removeAll { action == nil || $0.action == action }
        for ask in asks { ask.reply.resume(returning: reply) }
    }

    /// Until the client waits on the page.
    func untilAsked(_ count: Int) async { while asked.count < count { await Task.yield() } }

    func tags(_ index: Int) -> [String] {
        let frames = (try? JSONDecoder().decode([String].self, from: Data((asked[index]["frames"] ?? "").utf8))) ?? []
        return frames.map { frame in
            let body = (try? JSONSerialization.jsonObject(with: Data(frame.utf8))) as? [String: Any]
            let payload = body?["payload"] as? [String: Any]
            let name = body?["tag"] as? String ?? "\(body?["_tag"] as? String ?? "") \(body?["requestId"] as? String ?? "")"
            return [name, payload?["threadId"] as? String].compactMap { $0 }.joined(separator: " ")
        }
    }
}

@MainActor
final class QuickComposeStockClientTests: XCTestCase {
    private let fleet = [QuickComposeStockBot(slug: "oss", threadId: "t-oss"), QuickComposeStockBot(slug: "career", threadId: "t-career"),
                         QuickComposeStockBot(slug: "far", threadId: "t-far", environmentId: "laptop"), QuickComposeStockBot(slug: "new", threadId: nil)]

    private func thread(_ request: String, _ texts: [String]) -> String {
        let items = texts.enumerated().map { #"{"id":"m\#($0.offset)","type":"assistant_message","ordinal":\#($0.offset),"text":"\#($0.element)"}"# }
        return #"{"_tag":"Chunk","requestId":"\#(request)","values":[{"kind":"snapshot","projection":{"turnItems":[\#(items.joined(separator: ","))]}}]}"#
    }

    private let shell = #"{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","snapshot":{"threads":[{"id":"t-oss","status":"running"}]}}]}"#

    private func news(_ frames: String...) -> QuickComposeStockReply { QuickComposeStockReply(ok: true, frames: "[\(frames.joined(separator: ","))]") }

    private func exit(_ body: String) -> QuickComposeStockReply { news(#"{"_tag":"Exit","requestId":"1","exit":\#(body)}"#) }

    /// The snapshot's words, or nil for any other answer.
    private func texts(_ reply: QuickComposeWatchReply) -> [String]? {
        guard case .snapshot(let history, _) = reply else { return nil }
        return history.messages.map(\.text)
    }

    private func version(_ reply: QuickComposeWatchReply) -> String {
        guard case .snapshot(let history, _) = reply else { return "" }
        return history.version
    }

    func testAWatchReadsTheBotsThenOneConversationOverOneSocket() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        // The statuses may come first: nothing is shown before the chat itself is here.
        page.replies = [news(shell), news(thread("2", ["hello"])), news()]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        XCTAssertEqual(texts(first), ["hello"])
        guard case .snapshot(let history, let presence) = first else { return XCTFail("\(first)") }
        XCTAssertEqual(history.slug, "oss")
        XCTAssertLessThanOrEqual(history.version.count, 16)
        XCTAssertEqual(presence?["oss"]?.activity, .working)
        XCTAssertNil(presence?["far"], "another machine's status is not known here")
        XCTAssertEqual(page.tags(0), ["orchestration.subscribeShell", "orchestration.subscribeThread t-oss"])
        XCTAssertEqual(page.tags(1), [], "each subscription goes out once")
        XCTAssertEqual(page.asked[0]["threads"], #"["t-oss","t-career"]"#)
        XCTAssertEqual(page.asked[0]["environment"], "")
        let quiet = await client.watch(slug: "oss", since: history.version, token: "a-1")
        XCTAssertEqual(quiet, .unchanged)
        XCTAssertEqual(page.listed, 1)
        XCTAssertEqual(Set(page.asked.map { $0["link"] }), ["1"])
        XCTAssertTrue(client.isOpen)
        XCTAssertEqual(page.closed, [])
    }

    func testSwitchingBotsMovesTheOneSubscription() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        // The old chat's ask is still waiting in the page when the person switches.
        let old = Task { await client.watch(slug: "oss", since: self.version(first), token: "a-1") }
        await page.untilAsked(2)
        old.cancel()
        let next = Task { await client.watch(slug: "career", since: "", token: "a-1") }
        await page.untilAsked(3)
        XCTAssertEqual(page.tags(2), ["Interrupt 2", "orchestration.subscribeThread t-career"])
        page.answer(news(thread("2", ["late, for the old chat"]), thread("3", ["career"])))
        let (left, came) = (await old.value, await next.value)
        XCTAssertEqual(left, .closed)
        XCTAssertEqual(texts(came), ["career"])
        XCTAssertNotEqual(version(came), version(first))
        XCTAssertEqual(page.closed, [], "the same machine keeps its socket")

        // A Bot on another machine has its own, and the first one goes.
        page.replies = [news(thread("2", ["far away"]))]
        let far = await client.watch(slug: "far", since: "", token: "a-1")
        XCTAssertEqual(texts(far), ["far away"])
        XCTAssertEqual(page.closed, ["1"])
        XCTAssertEqual(page.asked.last?["environment"], "laptop")
        XCTAssertEqual(page.asked.last?["link"], "2")

        page.replies = [news(shell)]
        let new = await client.watch(slug: "new", since: "", token: "a-1")
        XCTAssertEqual(texts(new), [], "no conversation yet: an empty chat, with nothing to wait for")
        XCTAssertEqual(page.closed, ["1", "2"])
    }

    func testClosingEndsTheSocketAndWhatIsOnItsWay() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        client.close()
        XCTAssertEqual(page.closed + page.ended, [], "nothing was open")
        let watch = Task { await client.watch(slug: "oss", since: "", token: "a-1") }
        await page.untilAsked(1)
        XCTAssertTrue(client.isOpen)
        client.close()
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.ended, ["1"])
        let ended = await watch.value
        XCTAssertEqual(ended, .closed)
        // Closed while the Bot list was still loading: no socket opens after it.
        page.whileListing = { client.close() }
        let late = await client.watch(slug: "oss", since: "", token: "a-2")
        XCTAssertEqual(late, .closed)
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.asked.count, 1)
        // The next opening starts afresh, with a link the page has not closed.
        page.whileListing = nil
        page.replies = [news(shell, thread("2", ["again"]))]
        let again = await client.watch(slug: "oss", since: "", token: "a-3")
        XCTAssertEqual(texts(again), ["again"])
        XCTAssertEqual(page.asked.last?["link"], "2")
    }

    func testASessionThatEndedIsNoticedAndLeavesNoSocket() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, thread("2", ["hello"])), QuickComposeStockReply(ok: false, reason: "failed")]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        // The gateway drops the sockets of a session that ended; the next connection asks for the Bots.
        let lost = await client.watch(slug: "oss", since: version(first), token: "a-1")
        XCTAssertEqual(lost, .refused(.failed("Threebot did not answer.")))
        XCTAssertFalse(client.isOpen)
        page.bots = .signedOut
        let out = await client.watch(slug: "oss", since: "", token: "a-1")
        XCTAssertEqual(out, .refused(.signedOut))
        let refused = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(refused, .signedOut)
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.asked.count, 2, "nothing was sent")
    }

    func testALostConnectionBringsTheChatBackUnderANewVersion() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, thread("2", ["hello"])), nil, news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        let left = await client.watch(slug: "oss", since: version(first), token: "a-1")
        XCTAssertEqual(left, .closed, "the page was left")
        let back = await client.watch(slug: "oss", since: version(first), token: "a-2")
        XCTAssertEqual(texts(back), ["hello"])
        XCTAssertNotEqual(version(back), version(first))
        page.bots = .failed
        client.close()
        let offline = await client.watch(slug: "oss", since: "", token: "a-3")
        XCTAssertEqual(offline, .refused(.failed("Threebot did not answer.")))
        page.bots = .bots([])
        let unknown = await client.watch(slug: "oss", since: "", token: "a-3")
        XCTAssertEqual(unknown, .refused(.unknownBot))
    }

    func testAChatT3CannotShowFailsAloneAndAnOlderT3IsUnsupported() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, #"{"_tag":"Exit","requestId":"2","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"Unknown thread"}}]}}"#)]
        let failed = await client.watch(slug: "oss", since: "", token: "a-1")
        guard case .snapshot(let history, _) = failed else { return XCTFail("\(failed)") }
        XCTAssertEqual(history.phase, .failed)
        XCTAssertTrue(client.isOpen, "the other Bots' chats still work")
        client.close()
        page.replies = [news(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Unknown request tag: orchestration.subscribeShell"}]}}"#)]
        let old = await client.watch(slug: "oss", since: "", token: "a-2")
        XCTAssertEqual(old, .refused(.unsupported))
        XCTAssertFalse(client.isOpen)
    }

    /// The other Bots' statuses keep coming, but never the chat, and no read ever has to wait.
    func testStatusesWithoutTheChatEndAtTheDeadline() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.chatter = news(shell)
        let start = ContinuousClock.now
        // Without its deadline the client would go on: this ends it, and the test fails.
        let rescue = Task.detached {
            try await Task.sleep(for: .seconds(3))
            await MainActor.run { page.chatter = QuickComposeStockReply(ok: false, reason: "rescued") }
        }
        let reply = await client.watch(slug: "oss", since: "", token: "a-1", by: start + .milliseconds(60))
        rescue.cancel()
        XCTAssertEqual(reply, .refused(.failed("Threebot did not answer.")))
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(2))
        XCTAssertGreaterThan(page.asked.count, 1)
        XCTAssertEqual(page.deadlines, [start + .milliseconds(60)], "the Bot list keeps to it too")
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.closed, ["1"], "which ends the socket and its timers in the page")
        // Past it nothing opens at all.
        let (asked, listed) = (page.asked.count, page.listed)
        let late = await client.watch(slug: "oss", since: "", token: "a-1", by: start)
        XCTAssertEqual(late, .refused(.failed("Threebot did not answer.")))
        XCTAssertEqual([page.asked.count, page.listed], [asked, listed])
    }

    /// A closed popover's round of questions, with what it told the app.
    @MainActor
    private final class Round {
        let page: FakeStockPage, client: QuickComposeStockClient
        var heard: [String] = [], letGo: [String] = [], asked: [String] = []
        var settled: [Set<String>] = [], signedOut = 0
        /// What the bridge answers, "unsupported" as on an older server by default.
        var bridge: (String) async -> QuickComposeWatchReply = { _ in .refused(.unsupported) }
        var known: (QuickComposeHistory) -> Bool = { _ in true }
        private(set) var confirmation: QuickComposeConfirmation!

        init(_ page: FakeStockPage, limit: Duration) {
            self.page = page
            client = QuickComposeStockClient(page: page)
            confirmation = QuickComposeConfirmation(stock: client, limit: limit, ask: { [weak self] slug, since, _ in
                self?.asked.append("\(slug):\(since)")
                return await self?.bridge(slug) ?? .closed
            }, letGo: { [weak self] in self?.letGo.append($0) })
            confirmation.onSnapshot = { [weak self] history, _ in
                self?.heard.append(history.slug)
                return self?.known(history) ?? false
            }
            confirmation.onSettled = { [weak self] in self?.settled.append($0) }
            confirmation.onSignedOut = { [weak self] in self?.signedOut += 1 }
        }

        func start(_ slugs: Set<String>) { confirmation.start(slugs) { "a-9" } }

        /// Until the round is over, at most a few seconds.
        func finish() async {
            let end = ContinuousClock.now + .seconds(3)
            while confirmation.isRunning, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(5)) }
            XCTAssertFalse(confirmation.isRunning)
            // What was still out comes back, and changes nothing.
            page.chatter = nil
            page.answer(nil)
            try? await Task.sleep(for: .milliseconds(20))
            XCTAssertFalse(client.isOpen)
        }
    }

    func testAClosedPopoversQuestionsEndInTimeWhateverT3Does() async {
        // T3 that goes on about other things, one that says nothing, and a page whose bridge says nothing.
        for silent in [false, true] {
            let round = Round(FakeStockPage(fleet), limit: .milliseconds(80))
            if !silent { round.page.chatter = news(shell) }
            round.start(["oss"])
            XCTAssertTrue(round.confirmation.isRunning)
            await round.finish()
            XCTAssertEqual(round.letGo, ["a-9"])
            XCTAssertEqual(round.page.closed + round.page.ended, ["1"], "silent: \(silent)")
            XCTAssertEqual([round.settled.count, round.heard.count], [0, 0], "nothing was learned")
        }
        let page = FakeStockPage(fleet), round = Round(page, limit: .milliseconds(80))
        var hold: CheckedContinuation<Void, Never>?
        round.bridge = { _ in
            await withCheckedContinuation { hold = $0 }
            return .refused(.unsupported)
        }
        round.start(["oss", "career"])
        await round.finish()
        XCTAssertEqual(round.letGo, ["a-9"])
        hold?.resume()
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual([page.asked.count, page.listed, round.asked.count], [0, 0, 1], "a late answer opens no socket, and asks for nobody else")
    }

    func testAClosedPopoversQuestionsEndOnceEveryBotIsKnown() async {
        let round = Round(FakeStockPage(fleet), limit: .seconds(5))
        round.page.replies = [news(shell, thread("2", ["hello"])), news(thread("2", ["hello", "again"]))]
        // The chat it had first, then the one with the reply.
        round.known = { $0.messages.count == 2 }
        round.start(["oss"])
        await round.finish()
        XCTAssertEqual(round.heard, ["oss", "oss"])
        XCTAssertEqual(round.asked.first, "oss:")
        XCTAssertNotEqual(round.asked.last, "oss:", "then only what is new")
        XCTAssertEqual(round.settled, [["oss"]])
        XCTAssertEqual(round.signedOut, 0)
        XCTAssertEqual(round.letGo, ["a-9"])
        XCTAssertEqual(round.page.ended, ["1"])
    }

    /// One Bot answers and the other never does, in one round or in two.
    func testARoundSpeaksOnlyForTheBotsThatAnswered() async {
        func answer(_ slug: String) -> QuickComposeWatchReply { .snapshot(QuickComposeHistory(slug: slug, version: "1", loaded: true, messages: []), presence: [:]) }
        let round = Round(FakeStockPage(fleet), limit: .milliseconds(80))
        round.bridge = { slug in
            if slug == "oss" { try? await Task.sleep(for: .milliseconds(400)) }
            return answer(slug)
        }
        round.start(["oss"])
        await round.finish()
        XCTAssertEqual(round.settled, [])
        round.start(["career"])
        await round.finish()
        XCTAssertEqual(round.settled, [["career"]])
        // Known, then asked for again while the other one holds the round up.
        round.settled = []
        round.start(["far"])
        round.start(["oss"])
        await round.finish()
        XCTAssertTrue(round.settled.allSatisfy { !$0.contains("oss") })
        round.settled = []
        round.known = { [weak round] history in
            if round?.heard.count == 3 { round?.start([history.slug]) }
            return round?.heard.count != 4
        }
        round.heard = ["-", "-"]
        round.start(["career"])
        await round.finish()
        XCTAssertEqual(round.asked.suffix(2).first, "career:")
        XCTAssertEqual(round.settled, [["career"]], "asked again, it answered again")
    }

    func testAClosedPopoversQuestionsStopAtOnce() async {
        let round = Round(FakeStockPage(fleet), limit: .seconds(5))
        round.start(["oss"])
        await round.page.untilAsked(1)
        round.confirmation.stop()
        XCTAssertFalse(round.confirmation.isRunning)
        XCTAssertFalse(round.client.isOpen)
        XCTAssertEqual([round.letGo, round.page.ended], [["a-9"], ["1"]])
        await round.finish()
        XCTAssertEqual([round.settled.count, round.heard.count, round.letGo.count], [0, 0, 1])
        // Stopped while the page's bridge has yet to say that there is none.
        let (asked, listed) = (round.page.asked.count, round.page.listed)
        var hold: CheckedContinuation<Void, Never>?
        round.bridge = { _ in
            await withCheckedContinuation { hold = $0 }
            return .refused(.unsupported)
        }
        round.start(["oss"])
        while hold == nil { await Task.yield() }
        round.confirmation.stop()
        hold?.resume()
        await round.finish()
        XCTAssertEqual([round.page.asked.count, round.page.listed], [asked, listed], "no socket opens after it")
        round.bridge = { _ in .refused(.unsupported) }
        round.page.bots = .signedOut
        round.start(["oss"])
        await round.finish()
        XCTAssertEqual([round.signedOut, round.settled.count], [1, 0])
    }

    /// Two machines, one Bot read on each, through the client as the popover uses it.
    func testStatusesOfOneMachineKeepWhatWasReadOnAnother() async throws {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page), store = QuickComposeStore()
        store.state.bind(origin: "aaaaaaaaaaaaaaaa")
        store.state.apply(bots: ["oss", "far"].map { QuickComposeBot(slug: $0, name: $0, pinned: false, primary: $0 == "oss") }, ticket: store.state.beginLoad())
        store.state.opened()
        store.state.setDrawer(expanded: true)
        func done(_ id: String) -> String {
            shell.replacingOccurrences(of: "t-oss", with: id)
        }
        for (slug, frames) in [("oss", news(shell, thread("2", ["near"]))), ("far", news(done("t-far"), thread("2", ["far"])))] {
            store.state.select(slug)
            page.replies = [frames]
            guard case .snapshot(let history, var presence?) = await client.watch(slug: slug, since: "", token: "a-1") else { return XCTFail(slug) }
            if slug == "oss" { presence["oss"] = QuickComposePresence(activity: .unread) }
            XCTAssertNil(presence[slug == "oss" ? "far" : "oss"], "T3 speaks for one machine")
            store.state.apply(history: history, presence: presence, epoch: store.state.epoch)
            store.state.showed(QuickComposeEnd(slug: slug, newest: history.messages.last?.id, inView: true))
            XCTAssertTrue(store.state.readHere.contains("oss"), slug)
        }
        XCTAssertEqual(store.state.presence["oss"]?.activity, .unread)
    }

    func testASendGoesToTheBotsConversationUnderItsId() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [exit(#"{"_tag":"Success","value":{"sequence":9}}"#)]
        let sent = await client.send(slug: "far", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") }
        XCTAssertEqual(sent, .done)
        XCTAssertEqual(page.asked[0]["action"], "dispatch")
        XCTAssertEqual(page.asked[0]["environment"], "laptop")
        XCTAssertTrue(page.asked[0]["frames"]?.contains("id-1") == true)
        XCTAssertEqual(page.tags(0), ["orchestration.dispatchCommand t-far"])
        XCTAssertFalse(client.isOpen, "a send opens nothing that stays")
        let new = await client.send(slug: "new", text: "hi", messageId: "id-2", session: client.session) { _ in }
        XCTAssertEqual(new, .failed("This Bot has no conversation yet. Open Threebot to start one."))
        let gone = await client.send(slug: "gone", text: "hi", messageId: "id-3", session: client.session) { _ in }
        XCTAssertEqual(gone, .unknownBot)
        XCTAssertEqual(page.asked.count, 1)
    }

    func testASendThatIsNotConfirmedKeepsItsIdAndSaysSo() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        let unsure = QuickComposeOutcome.failed("Threebot did not confirm. Sending again will not send it twice.")
        let offline = QuickComposeOutcome.failed("Threebot is offline. Your message is still here.")
        let cases: [(QuickComposeStockReply?, QuickComposeOutcome)] = [
            (QuickComposeStockReply(ok: false, reason: "offline"), offline), (QuickComposeStockReply(ok: false, reason: "unconfirmed"), unsure), (nil, unsure),
            (QuickComposeStockReply(ok: false, reason: "notReady"), .notReady),
            (exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"Thread is busy"}}]}"#), .failed("Thread is busy")),
        ]
        for (reply, expected) in cases {
            page.replies = [reply]
            let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("the id stays") }
            XCTAssertEqual(outcome, expected)
        }
        page.bots = .failed
        let unlisted = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(unlisted, offline)
        XCTAssertEqual(page.asked.count, cases.count)
    }

    func testARetryThatGetsThroughLeavesNoFailureBehind() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [QuickComposeStockReply(ok: false, reason: "offline"), exit(#"{"_tag":"Success","value":{}}"#)]
        var notice: QuickComposeNotice?
        var shown: [QuickComposeNotice?] = []
        for _ in 0..<2 {
            notice = .withoutProblem(notice)
            shown.append(notice)
            let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
            notice = .after(outcome, botName: "OSS", showsInChat: true, current: notice)
            shown.append(notice)
        }
        XCTAssertEqual(shown, [nil, QuickComposeNotice(text: "Threebot is offline. Your message is still here."), nil, nil])
    }

    func testAnIdT3RefusedForGoodIsReplacedOnce() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        let refusal = exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorCommandPreviouslyRejectedError","message":"Rejected before"}}]}"#)
        page.replies = [refusal, exit(#"{"_tag":"Success","value":{}}"#)]
        var next: [String] = []
        let sent = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { id in
            XCTAssertEqual(page.asked.count, 1, "known before it is used")
            next.append(id)
        }
        XCTAssertEqual(sent, .done)
        XCTAssertEqual(next.count, 1)
        XCTAssertTrue(page.asked[1]["frames"]?.contains(next[0]) == true)
        XCTAssertFalse(page.asked[1]["frames"]?.contains("id-1") == true)
        page.replies = [refusal, refusal]
        let twice = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(twice, .failed("Rejected before"))
        XCTAssertEqual(page.asked.count, 4)
    }

    func testASendFollowsABotToItsNewConversation() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, thread("2", ["old"]))]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        page.bots = .bots([QuickComposeStockBot(slug: "oss", threadId: "t-next")])
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        _ = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(page.tags(1), ["orchestration.dispatchCommand t-next"])
        XCTAssertEqual(page.closed, ["1"], "the chat on screen moves too")
        page.replies = [news(shell, thread("2", ["new"]))]
        let next = await client.watch(slug: "oss", since: version(first), token: "a-2")
        XCTAssertEqual(texts(next), ["new"])
        XCTAssertEqual(page.tags(2), ["orchestration.subscribeShell", "orchestration.subscribeThread t-next"])
    }

    private let unsent = QuickComposeOutcome.failed("Not sent. Your message is still here.")
    private let unsure = QuickComposeOutcome.failed("Threebot did not confirm. Sending again will not send it twice.")

    func testAnInterruptedSendIsNotConfirmedAndKeepsItsId() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        var state = QuickComposeState()
        state.bind(origin: "a")
        let id = state.messageId(slug: "oss", text: "hi") { "id-1" }
        for cause in [#"[{"_tag":"Interrupt","fiberId":4}]"#, #"[{"_tag":"Interrupt"},{"_tag":"Interrupt"}]"#, #"{"_tag":"Interrupt"}"#] {
            page.replies = [exit(#"{"_tag":"Failure","cause":\#(cause)}"#)]
            let outcome = await client.send(slug: "oss", text: "hi", messageId: id, session: client.session) { _ in XCTFail("the id stays") }
            XCTAssertNotEqual(outcome, .done, cause)
            XCTAssertEqual(outcome, unsure, cause)
            state.settleSend(messageId: id, delivered: outcome == .done)
            XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-2" }, id, "a retry is the same message to T3")
        }
        XCTAssertEqual(page.asked.count, 3)
    }

    func testClosingDuringTheLookupSendsNothing() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        // The popover closed, or the account or server went, while the Bot list was on its way.
        page.whileListing = { client.close() }
        // Should a send reach the page after all, it is answered: a wrong count, not a test that hangs.
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") }
        XCTAssertEqual(outcome, unsent)
        XCTAssertEqual(page.listed, 1)
        XCTAssertEqual(page.asked.count, 0, "nothing reached the page")
        XCTAssertFalse(client.isOpen)
        // Opened again meanwhile: the old send still does not count as this opening's.
        page.replies = [news(shell, thread("2", ["hello"])), exit(#"{"_tag":"Success","value":{}}"#)]
        page.whileListing = nil
        let session = client.session
        client.close()
        _ = await client.watch(slug: "oss", since: "", token: "a-2")
        let stale = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: session) { _ in XCTFail("no new id") }
        XCTAssertEqual(stale, unsent)
        XCTAssertEqual(page.listed, 2, "it does not even look the Bot up")
        XCTAssertEqual(page.asked.map { $0["action"] }, ["read"])
        page.replies = [nil, nil]
        // Even a list that says signed out was another session's to hear.
        page.bots = .signedOut
        page.whileListing = { client.close() }
        let late = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(late, unsent)
    }

    func testClosingEndsASendOnItsWay() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        for (reason, expected) in [("closed", unsent), ("unconfirmed", unsure)] {
            page.endedReason = reason
            let before = page.asked.count
            let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") } }
            await page.untilAsked(before + 1)
            XCTAssertTrue(client.isOpen, "a send's socket counts")
            client.close()
            XCTAssertFalse(client.isOpen)
            XCTAssertEqual(page.ended.last, page.asked.last?["link"], "the page ends it by its number")
            // Already answered by the close; one that was forgotten would otherwise wait for ever.
            page.answer(exit(#"{"_tag":"Success","value":{}}"#))
            let outcome = await send.value
            XCTAssertEqual(outcome, expected)
        }
        XCTAssertEqual(page.ended.count, 2)
        client.close()
        XCTAssertEqual(page.ended.count, 2, "nothing is left to end")
    }

    func testNoReplacementIsSentAfterTheSessionEnded() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") } }
        await page.untilAsked(1)
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        // T3's refusal is already on its way as everything closes.
        page.answer(exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorCommandPreviouslyRejectedError","message":"Rejected before"}}]}"#))
        client.close()
        let outcome = await send.value
        XCTAssertEqual(outcome, unsent)
        XCTAssertEqual(page.asked.count, 1)
    }

    func testAChatThatIsLostOrMovesLeavesASendAlone() async {
        let page = FakeStockPage(fleet), client = QuickComposeStockClient(page: page)
        page.replies = [news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "", token: "a-1")
        let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in } }
        await page.untilAsked(2)
        page.replies = [QuickComposeStockReply(ok: false, reason: "failed")]
        _ = await client.watch(slug: "oss", since: version(first), token: "a-1")
        client.closeChat()
        XCTAssertTrue(client.isOpen)
        XCTAssertEqual(page.closed, ["1"])
        XCTAssertEqual(page.ended, [])
        page.answer(exit(#"{"_tag":"Success","value":{}}"#))
        let sent = await send.value
        XCTAssertEqual(sent, .done)
        XCTAssertFalse(client.isOpen)
    }

    func testABotWhoseMachineNameCannotBeRoutedIsNeverAskedFor() async {
        let page = FakeStockPage([QuickComposeStockBot(slug: "far", threadId: "t-far", environmentId: "../api")]), client = QuickComposeStockClient(page: page)
        let refused = QuickComposeOutcome.failed("This Bot is on a computer Threebot cannot reach.")
        let watched = await client.watch(slug: "far", since: "", token: "a-1")
        XCTAssertEqual(watched, .refused(refused))
        let sent = await client.send(slug: "far", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(sent, refused)
        XCTAssertEqual(page.asked.count, 0)
        XCTAssertFalse(client.isOpen)
    }
}
