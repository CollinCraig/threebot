import AppKit
import WebKit
#if SWIFT_PACKAGE
import ThreebotCore
import ThreebotMacCore
#endif

// MARK: Drawing

extension QuickComposeMenuBarGlyph {
    /// The status item's image. AppKit runs the drawing for the display's scale and in the menu bar's
    /// own appearance, light or dark, each time it draws the button.
    func image() -> NSImage {
        let glyph = self
        let image = NSImage(size: NSSize(width: width, height: Self.height), flipped: false) { _ in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            if glyph.badge == nil { Self.drawCalm(in: context) } else { glyph.drawAlert(in: context) }
            return true
        }
        image.isTemplate = isTemplate
        // A template is painted by macOS. The other one is painted here, so never from an earlier appearance.
        if !isTemplate { image.cacheMode = .never }
        image.accessibilityDescription = accessibilityLabel
        return image
    }

    private static func path(_ part: QuickComposeMenuBarIcon.Capsule, growing margin: Double = 0) -> CGPath {
        let rect = CGRect(x: part.x, y: part.y, width: part.width, height: part.height).insetBy(dx: -margin, dy: -margin)
        return CGPath(roundedRect: rect, cornerWidth: part.radius + margin, cornerHeight: part.radius + margin, transform: nil)
    }

    /// Threebot's head as a template: macOS paints it black, white or dimmed with the menu bar.
    private static func drawCalm(in context: CGContext) {
        for part in [QuickComposeMenuBarIcon.head] + QuickComposeMenuBarIcon.eyes { context.addPath(path(part)) }
        context.setFillColor(NSColor.black.cgColor)
        // The eyes lie inside the head, so even-odd leaves them open.
        context.fillPath(using: .evenOdd)
    }

    private func drawAlert(in context: CGContext) {
        guard let badge, let label else { return }
        // In a layer of its own, so clearing opens the head only and never the menu bar behind it.
        context.saveGState()
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        context.saveGState()
        context.translateBy(x: Self.center.x, y: Self.center.y)
        context.rotate(by: CGFloat(tilt) * .pi / 180)
        context.translateBy(x: -Self.center.x, y: -Self.center.y)
        // The menu bar's own color for words, resolved for the appearance AppKit draws in.
        context.setFillColor(NSColor.labelColor.cgColor)
        context.addPath(Self.path(QuickComposeMenuBarIcon.head))
        context.fillPath()
        context.setBlendMode(.clear)
        context.setLineWidth(Smile.pen)
        context.setLineCap(.round)
        for smile in Self.smiles {
            context.move(to: CGPoint(x: smile.left.x, y: smile.left.y))
            // A curve through `top`.
            context.addQuadCurve(to: CGPoint(x: smile.right.x, y: smile.right.y),
                                 control: CGPoint(x: 2 * smile.top.x - (smile.left.x + smile.right.x) / 2, y: 2 * smile.top.y - (smile.left.y + smile.right.y) / 2))
            context.strokePath()
        }
        context.restoreGState()
        context.setBlendMode(.clear)
        context.addPath(Self.path(badge, growing: Self.gap))
        context.fillPath()
        context.endTransparencyLayer()
        context.restoreGState()

        context.setFillColor(NSColor(quickCompose: Self.badgeColor).cgColor)
        context.addPath(Self.path(badge))
        context.fillPath()
        // Centered by the digits' own outlines: a line's height has room for letters that are not here.
        let text = NSAttributedString(string: label, attributes: [
            .font: NSFont.systemFont(ofSize: Self.fontSize, weight: .bold),
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): NSColor.white.cgColor,
        ])
        let line = CTLineCreateWithAttributedString(text as CFAttributedString)
        let ink = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        context.textMatrix = .identity
        let middle = CGPoint(x: badge.x + badge.width / 2, y: badge.y + badge.height / 2)
        context.textPosition = CGPoint(x: middle.x - ink.midX, y: middle.y - ink.midY)
        CTLineDraw(line, context)
    }
}

// MARK: App glue

extension AppDelegate {
    /// Follows what the main page says about unread Bots: its title and its address, which WebKit reports
    /// as they change, and whether anyone can see its window. Nothing polls.
    func watchPageForMenuBar() {
        let read: @MainActor () -> Void = { [weak self] in self?.readPageForMenuBar() }
        // WebKit changes both on the main thread.
        pageObservations = [
            webView.observe(\.title) { _, _ in MainActor.assumeIsolated { read() } },
            webView.observe(\.url) { _, _ in MainActor.assumeIsolated { read() } },
        ]
        NotificationCenter.default.addObserver(self, selector: #selector(windowVisibilityChanged),
                                               name: NSWindow.didChangeOcclusionStateNotification, object: window)
    }

    private func readPageForMenuBar() {
        guard gatewayReady, !hostingStopped, let page = webView.url, isSameOrigin(page) else { return }
        let bot = NotificationParity.route(fromURL: page.absoluteString).bot
        if unread.windowShows(bot), let bot { quickCompose?.seenInWindow(bot) }
        unread.titled(webView.title)
        if unread.isDoubtful { quickCompose?.confirm(unread.doubtful) }
        checkMenuBarSession()
        syncMenuBar()
    }

    /// Signed out, hosting stopped or another server: the badge goes at once.
    func menuBarLeft() {
        unread.left()
        endMenuBarWork()
        syncMenuBar()
    }

    /// The gateway refused the page's sign-in while that page stayed where it is.
    func menuBarSignedOut() {
        unread.signedOut()
        endMenuBarWork()
        syncMenuBar()
    }

    /// Nothing asked or waited for so far matters any more: the account or the server is left, or the app quits.
    func endMenuBarWork() {
        sessionCheck?.cancel()
        sessionCheck = nil
        unreadDelay?.cancel()
        unreadDelay = nil
        quickCompose?.stopConfirming()
    }

    /// The main window's page is another document now.
    func menuBarPageArrived() {
        guard gatewayReady, !hostingStopped, let page = webView.url, isSameOrigin(page) else {
            menuBarLeft()
            return
        }
        unread.arrived()
        readPageForMenuBar()
    }

    private var pageIsVisible: Bool { window.isVisible && window.occlusionState.contains(.visible) && window.contentView === webView }

    @objc private func windowVisibilityChanged(_ notification: Notification) {
        guard pageIsVisible else { return }
        unread.windowSeen()
        if let bot = unread.windowBot { quickCompose?.seenInWindow(bot) }
        syncMenuBar()
    }

    /// The page posted a notice, with the start of a finished reply as its text.
    func menuBarNoticed(tag: String, words: String) {
        let visible = pageIsVisible, inWindow = tag == unread.windowBot
        let isNew = (visible && inWindow) || quickCompose?.finished(tag, words: words, inWindow: inWindow) ?? true
        if isNew { unread.noticed(tag: tag, windowVisible: visible) }
        checkMenuBarSession()
        syncMenuBar()
    }

    /// The popover's list came for the page that was there when it was asked for.
    func menuBarSignedIn(_ ticket: UInt64) {
        unread.checked(ticket, signedIn: true)
        syncMenuBar()
    }

    /// How the Bots read in the popover are is known again.
    func menuBarSettled(by slugs: Set<String>) {
        guard unread.isDoubtful else { return }
        unread.settled(by: slugs)
        syncMenuBar()
    }

    /// The Bots whose reply was read in the popover. This may come while SwiftUI lays out the chat, so
    /// the menu bar changes after it.
    func menuBarRead(_ slugs: Set<String>) {
        unread.popoverRead(slugs)
        DispatchQueue.main.async { [weak self] in self?.syncMenuBar() }
    }

    /// One read of the Bot list when a page first counts something, and when the app comes forward: a page
    /// that finds its sign-in ended goes on showing its last count.
    func checkMenuBarSession(again: Bool = false) {
        guard let ticket = unread.beginCheck(again: again) else { return }
        sessionCheck?.cancel()
        sessionCheck = Task { [weak self] in
            var signedIn: Bool? = true
            do { _ = try await self?.quickComposeFetchBots() } catch { signedIn = (error as? GatewayClient.Failure) == .signedOut ? false : nil }
            // A page that was left, or signed out of, is asked about no more.
            guard let self, !Task.isCancelled, self.unread.ticket == ticket else { return }
            if signedIn == false {
                self.menuBarSignedOut()
                return
            }
            self.unread.checked(ticket, signedIn: signedIn)
            self.syncMenuBar()
        }
    }

    private func syncMenuBar() {
        quickCompose?.missed(inWindow: unread.missed)
        let count = unread.count
        // What another answer may take back at once waits for it, once: a Bot the window came to show
        // before the title follows, a count that fell for a Bot not yet known, and longer a reply that ends
        // in the open chat, until the chat says it was read.
        if count > shownUnread || (count < shownUnread && unread.isDoubtful) {
            guard unreadDelay == nil else { return }
            let wait: UInt64 = quickCompose?.isShown == true ? 1_200_000_000 : 400_000_000
            unreadDelay = Task { [weak self] in
                try? await Task.sleep(nanoseconds: wait)
                guard !Task.isCancelled, let self else { return }
                self.unreadDelay = nil
                self.showUnread(self.unread.count)
            }
            return
        }
        unreadDelay?.cancel()
        unreadDelay = nil
        showUnread(count)
    }

    func showUnread(_ count: Int) {
        guard let button = statusItem?.button, count != shownUnread || button.image == nil else { return }
        shownUnread = count
        let glyph = QuickComposeMenuBarGlyph(unread: count)
        // The item is as wide as its image: 18 points without a badge.
        button.image = glyph.image()
        button.toolTip = "\(glyph.accessibilityLabel): click to message a Bot, right-click for the menu"
        button.setAccessibilityLabel(glyph.accessibilityLabel)
    }
}
