import path from "node:path";
import type { Plugin } from "vite";

const GLOBAL_KEY = "__threebotRetryImport";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickHelperName(code: string) {
  for (const name of ["__tb", "__tbr", "__tbRetryImport"]) {
    if (!new RegExp(`(?<![$\\w])${name}(?![$\\w])`).test(code)) return name;
  }
  return "__tbRetryImport";
}

/**
 * Wraps emitted dynamic `import("./chunk-hash.js")` expressions so a retry after failure imports
 * the chunk with a fresh `?retry=N` query string instead of hitting a poisoned module-map entry
 * (WebKit bug 327747: a parent module stays errored after a static dependency fails to fetch).
 *
 * Runs in `generateBundle` (before `pwaPrecache`'s `order: "post"` hook) so Vite's own
 * `renderChunk` import analysis, CSS preload map injection (`__vite__mapDeps`), CSS-only chunk
 * removal (e.g. `import("katex/dist/katex.min.css")`), and minification have already finished.
 */
export function retryDynamicImport(): Plugin {
  return {
    name: "bot-retry-dynamic-import",
    apply: "build",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk" || !item.dynamicImports.length) continue;
          const fromDir = path.posix.dirname(item.fileName);
          const specifiers = new Set<string>();
          for (const target of item.dynamicImports) {
            // Skip pruned CSS-only chunks or assets that no longer exist as emitted JS chunks.
            if (bundle[target]?.type !== "chunk") continue;
            let rel = path.posix.relative(fromDir, target);
            if (!rel.startsWith(".")) rel = "./" + rel;
            specifiers.add(rel);
          }
          if (!specifiers.size) continue;
          const helper = pickHelperName(item.code);
          let rewritten = item.code;
          let changed = false;
          for (const rel of specifiers) {
            const pattern = new RegExp(`(?<![.$\\w])import\\((['"\`])${escapeRegExp(rel)}\\1\\)`, "g");
            rewritten = rewritten.replace(pattern, (_match, quote: string) => {
              changed = true;
              return `${helper}(${quote}${rel}${quote})`;
            });
          }
          if (!changed) continue;
          item.code = `${rewritten}\nfunction ${helper}(s){return globalThis.${GLOBAL_KEY}?globalThis.${GLOBAL_KEY}(s,import.meta.url,()=>import(s)):import(s);}\n`;
        }
      },
    },
  };
}
