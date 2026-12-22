# Threebot for Mac

The universal Mac build runs on macOS 14 or newer. Copy Threebot to Applications
and open it. **Run on This Mac** uses the bundled Node runtime, gateway and web
app, and runs the existing T3 Code setup if needed. The first run may need an
internet connection. Sign into an AI provider in the first-run wizard.
**Connect to Server** uses an existing HTTPS gateway without starting a local
service. Change modes in **Threebot → Choose Server**.

A running local Threebot installation is reused automatically. The app keeps
your existing `~/.threebot` settings and Bots. Closing the window keeps the
host running in the menu bar. **Stop Hosting on This Mac** and Quit stop only
the gateway this app started. T3 Code has its own lifecycle. Use **Open at
Login** to start the app when signing into macOS. **Show Host Log** opens
the location of `~/.threebot/logs/mac-host.log`.

## Quick compose from the menu bar

Click the menu bar icon, or press Control-Shift-Space anywhere, to message a
Bot without opening the window. Your Bots stand on one line across the top in
their own shapes, colors or pictures, in the order of Threebot's sidebar: the
main Bot first, largest and with a star, then the pinned Bots, then a thin line
and the rest. Only the chosen Bot has a frame around it. The popover opens on
the first pinned Bot (else the main Bot). Click another Bot, or press Command-1
to Command-9, to switch.
Tab and Shift-Tab go through the Bots in that order and around, and so do the
left and right arrow keys while the message field is empty. The up and down
arrow keys then open the chat, and up or Escape closes it again.

The icon says how many Bots wait for you: with a new reply, or a question only
you can answer, it smiles under a blue badge from 1 to 9, then 9+. That is the
count in the page's title (`(3) Threebot`), so it is there with the popover and
the window closed, on every server, and keeps no connection open. Reading a Bot's
newest reply in the popover takes it off; when the page then says that something
changed, the app asks once whether that Bot has a newer one, for 8 seconds at
most. The badge shows only
after the gateway confirmed the sign-in. The page does not count the Bot chosen
in its window; when that one answers while the window is hidden, the page's
notification counts instead, which needs notifications to be on for Threebot and
that Bot. Signing out, switching servers, stopping hosting or starting the
connection again clears the badge until a new page is there.

The Bots show what they are doing: a thought bubble and a small bounce while
working, a dot (and one hop) for a new reply, a mark when one needs you or
failed, and closed eyes and a slow breath while idle. Eyes follow the pointer
and your typing inside the popover only. With more Bots than fit (seven or so),
your main Bot stays on the left and the others scroll beside it: the pinned
ones, then those with something new for you, then the rest. They keep their
places until the popover opens again. Reduce Motion keeps the Bots still, and
Reduce Transparency swaps the popover's glass for solid backgrounds.

Every time it opens, the popover is small: your Bots and the composer. The
**Recent chat** button under the Bots opens the chosen Bot's chat, and sending
a message opens it too, so the reply shows as it is written. A click on the
chosen Bot or on any free room outside the message field opens and closes it as
well. The popover also moves like a shade hanging from the menu bar, one step per
swipe (or turn of the wheel), whichever way Natural Scrolling is set: swipe down
to pull the chat open, up to close it again, and up once more to put the popover
away, with your draft kept. Over the chat itself a swipe scrolls the messages
first: up closes it only from where there is nothing more to scroll to that way,
the newest message with Natural Scrolling on and the top of the chat with it
off. Rest the pointer on the Bots
or the line under them to see the newest message there, in its chat bubble; a
click on it opens the chat. While the chat is closed the button says how many
replies came in; one you have not scrolled down to stays new. Beside it is how
the Bot is, and a line above the composer says when a message is queued or did
not go, or when you need to sign in.

The chat updates live while the popover is open, and a small caret points from
it to the Bot you are talking to. It follows new messages unless you scroll up
to read; then **N new** jumps to the newest, and so does sending. Each Bot
keeps its own draft, and its own reading place until the popover closes. Type
and press Return (Shift-Return adds a line). Escape closes the popover, but with
nothing typed it closes an open chat first. The message goes to the Bot's main
conversation through the signed-in Threebot page, so it works the same with a
local or a remote server. While Threebot is offline a message waits in its
outbox and the popover says it is queued.

A server whose page does not know quick compose yet (v0.1.63 and older) works
too: the popover then reads the chat and each Bot's status, and sends, through
the same T3 connection that page uses, inside the signed-in page. It opens when
you open the popover and closes with it, a message still being sent included:
keep the popover open until the message has left the composer. If it did not go
through it stays there, and sending it again never delivers it twice. Such a
server has no outbox for the popover, so the same goes while it is offline.
Statuses cover the Bots on the chosen Bot's machine. A routine's quiet "(pass)"
counts as a new reply there until you have looked at that Bot's chat.

The arrow button in the top right corner shows that Bot in the window; attach
files there. Right-click the icon (or use **...** under the arrow) for the menu.
Change or turn off the shortcut in **Global Shortcut**. The shortcut needs no
Accessibility permission. Signing out, switching servers or stopping hosting
clears the popover's Bots, drafts and chats.

## Pair an iPhone

1. On the Mac choose **Threebot → Pair iPhone**.
2. Choose a connection. Enable Tailscale or Cloudflare in **Settings → Remote
   access** first. With Tailscale, use the same private network on both devices.
   A temporary Cloudflare link changes on restart.
3. On the phone tap **Scan QR Code**, check the address and sign in if
   requested. Switch hosts in **Bots and settings → Settings → Change Server**.

**Local Wi-Fi** is available when the app owns the gateway. Set a Threebot
password in Remote access first. Only turn it on on a trusted network. It
opens a separate HTTPS listener on a private IPv4 interface on port 3788.
The Mac advertises its local address and certificate fingerprint with Bonjour.
Choose **Find Nearby Computers** or scan the code, compare the code shown on both
devices and enter your password on the phone. The QR contains no password.
Choose **Stop Local Wi-Fi Sharing** to disconnect local clients and stop
advertising. Enable it again after quitting, changing networks or renewing
the certificate. Keep the Mac awake while using it as a host.

## Build the standalone apps

Use a Mac with full Xcode 16 or newer, XcodeGen, Node.js 22.18+ and npm.
From the repository root run

```sh
./script/prepare_apple.sh
cd dist/Apple/macOS
bash distribute.sh --local
```

This stages both Xcode projects and produces a locally signed
`build/Threebot-local.dmg`. The app and its Node helper include both Intel and
Apple silicon binaries. To sign a release, see [Signing.txt](Distribution/Signing.txt).
Set `BUILD_NUMBER` when preparing another upload. The app bundle is replaced
as a unit with a new signed build. The CLI updater does not rewrite the bundle.

## Build the lightweight client from source

Requirements: macOS 14 or later and Xcode Command Line Tools with Swift 5.9 or
later. Keep the existing Threebot gateway and T3 Code running. The app opens the
gateway at the `HOST` and `PORT` in `$THREEBOT_HOME/.env` (default
`~/.threebot/.env`, which `threebot up` writes), or `http://127.0.0.1:3780/`.
This development build omits the bundled host.

From the repository root:

```sh
./script/build_and_run.sh
./script/build_and_run.sh --build-only
./script/build_and_run.sh --verify
```

The script builds `macos/dist/Threebot.app`, adds the existing Threebot icon,
and signs it locally. The build targets the current Mac architecture. This is
a local build, not a notarized release. Copy the app to your Applications folder
to use it outside the checkout.

The Run action uses the same script. Cmd-R reloads, Cmd-plus and Cmd-minus zoom,
and Cmd-0 restores actual size. File inputs open a Mac chooser, and downloads ask
where to save. External links open in the default browser. Files the page opens
in a new tab, such as Open original file, get their own window; close it with
Cmd-W.

## Microphone

Voice input and voice chat use the microphone. macOS asks the first time; only
the Threebot page can use it, never the camera. If voice input says
"not-allowed", turn on Threebot in System Settings › Privacy & Security ›
Microphone.

## Notifications

WebKit in an app refuses web notification permission and has no Push API, so
the app passes the page's notifications to macOS. They arrive while the app is
open, including in the background or minimized, not after it quits. macOS asks
for permission the first time; if it never asks, or you said no, turn on
Threebot in System Settings › Notifications. Clicking one brings the window forward and opens that Bot.
