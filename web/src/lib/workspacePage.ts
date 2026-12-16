/**
 * Strict Content-Security-Policy for Bot-rendered HTML pages.
 * Keeps inline interactive scripts/charts and local data/blob assets working
 * while blocking all outbound network fetches, forms, base hijacking, and external resources.
 */
export const BOT_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

export const BOT_PAGE_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${BOT_PAGE_CSP}">`;

/** Sandbox attribute for Bot HTML page iframes: inline scripts only, no same-origin or popups. */
export const BOT_PAGE_SANDBOX = "allow-scripts";

/**
 * Prepend `<head>` security & theme markup as the very first bytes of the document instead of
 * regex-splicing into untrusted markup. In HTML5 tree construction, emitting
 * `<!doctype html><html><head>${headPrefix}` first commits our CSP `<meta>` and theme `<style>`
 * into `<head>` before any untrusted token is parsed; any later `<!doctype>`, `<html>`, or
 * `<head>` tags (including quoted-attribute `>` or `<!-->` tricks) cannot place markup ahead of
 * our CSP policy.
 */
export function injectBotPageHead(html: string, headPrefix: string): string {
  const body = html.replace(/^\uFEFF/, "").replace(/^\s*<!doctype\s+html\s*>/i, "");
  return `<!doctype html><html><head>${headPrefix}${body}`;
}

/**
 * Add strict CSP and theme defaults without broadening a Page's sandbox permissions. `headScripts`
 * (trusted host markup, such as the link bridge) goes after the CSP, so the policy covers it too.
 *
 * The theme is a default, never an override: it is written before the page's own markup, so a page
 * that paints its own colours keeps them. Forcing Threebot's background on a page that sets its own
 * dark theme would leave light text on a light sheet, which reads as a blank page.
 *
 * The background belongs to `body` alone, so `html` stays transparent and the browser propagates that
 * background to the whole viewport: a page that styles `body{background:…}` fills the sheet instead of
 * leaving white gutters (desktop) or white void below short content (mobile). Colour and font stay on
 * `html` so they inherit, and a page that themes `html` or `:root` still wins.
 */
export function themedWorkspacePage(html: string, dark: boolean, headScripts = "") {
  const foreground = dark ? "#f5f5f5" : "#1c1c1c";
  const background = dark ? "#141414" : "#ffffff";
  const style = `<style id="bot-workspace-theme">:root{color-scheme:${dark ? "dark" : "light"};--background:${background};--foreground:${foreground};--primary:${foreground};--primary-foreground:${background};--border:${dark ? "#ffffff22" : "#00000022"}}html{color:${foreground};font-family:system-ui,sans-serif}body{background:${background};margin:0 auto;padding:16px;box-sizing:border-box;max-width:760px;font-size:16px;line-height:1.5}button,input,select,textarea{font:inherit}button{border-radius:999px;padding:8px 16px}h1{font-size:28px;margin:0 0 20px}h2{font-size:24px}</style>`;
  return injectBotPageHead(html, BOT_PAGE_CSP_META + style + headScripts);
}
