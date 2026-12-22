import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { I18nProvider } from "./i18n";
import "./threebot.css";
import "./styles/theme-grokbot.css";
import { applyCorners } from "./lib/corners";
import { keepFullscreen } from "./lib/fullscreen";
import { trackAppViewport } from "./lib/appViewport";
import { installHtmlRenderLinkGuard } from "./lib/htmlRenderLinkGuard";
import { installNativeMenuEvents } from "./lib/nativeMenu";
import { installNativeAndroidShare } from "./lib/nativeShare";
import { installNativeQuickCompose } from "./lib/nativeQuickCompose";
import { ensurePushSubscription, startPushPresence } from "./lib/push";
import { checkShellVersion } from "./lib/staleShell";
import { botColor } from "./lib/character";
import { outboxSnapshot } from "./lib/outbox";
import { botMainThreadKey, botStatus, linkedOnly, openAppLink, openDialog, openSettingsPane, sendMessage, useApp, watchThread, watchedView } from "./store";

applyCorners();
trackAppViewport();
installHtmlRenderLinkGuard(window);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
keepFullscreen();
// The native Mac menu opens Settings (Cmd+,) and its Remote access pane.
installNativeMenuEvents({ openSettings: () => openDialog("settings"), openSettingsPane });
installNativeAndroidShare({ store: useApp, open: openDialog });
// The Mac app's menu bar quick compose sends through the page's own composer path, under the
// app's message id so a retry after a lost answer cannot deliver twice.
// While its popover is open it also reads the chosen Bot's recent chat and every Bot's status,
// keeping that one conversation streaming only until the popover closes.
installNativeQuickCompose({
  store: useApp,
  send: (slug, text, messageId, replace, beforeDispatch) => sendMessage(slug, text, [], undefined, messageId, false, replace, beforeDispatch),
  open: openAppLink,
  threadKey: (state, slug) => {
    const bot = state.bots[slug];
    const key = bot ? botMainThreadKey(bot) : null;
    return key && !linkedOnly(key) ? key : null;
  },
  watch: (key) => watchThread(key),
  conversation: (state, slug) => {
    const bot = state.bots[slug];
    const key = bot ? botMainThreadKey(bot) : null;
    const data = key ? state.threadData[key] : undefined;
    // The runs go along so reverted turns leave the popover as they leave the chat.
    return data ? { items: Object.values(data.items), runs: data.runs, loaded: data.loaded, loadError: data.loadError, hasMore: data.hasMoreHistory } : null;
  },
  presence: (state) => Object.values(state.bots).map((bot) => ({ slug: bot.slug, status: botStatus(bot, state), color: botColor(bot.color) })),
  online: (state) => !state.offline && state.connection !== "closed",
  queued: (messageId) => outboxSnapshot().some((entry) => entry.id === messageId),
});

if ("serviceWorker" in navigator && window.isSecureContext && !import.meta.env.DEV) {
  let controller = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const next = navigator.serviceWorker.controller;
    // An older worker may take over on rollback without reloading this document.
    if (controller && next && controller !== next) window.setTimeout(() => window.location.reload(), 1500);
    controller = next;
  });
  // Android resumes installed apps without a new page load, so check on every return: the worker
  // for a new build, and the gateway's version against the one this page loaded with.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    void navigator.serviceWorker.getRegistration().then((registration) => registration?.update()).catch(() => {});
    void checkShellVersion();
  });
  void checkShellVersion();
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: "none" })
      .then(() => ensurePushSubscription())
      .catch(() => {});
  });
  startPushPresence(watchedView, (listener) => useApp.subscribe(listener));
  // A notification clicked while this window is open: the worker asks it to go there in place.
  navigator.serviceWorker.addEventListener("message", (event) => {
    const message: unknown = event.data;
    if (typeof message !== "object" || message === null || !("type" in message) || message.type !== "threebot:open-link" || !("url" in message) || typeof message.url !== "string") return;
    event.ports[0]?.postMessage(openAppLink(message.url));
  });
}
