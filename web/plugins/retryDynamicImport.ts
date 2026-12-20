import path from "node:path";
import type { Plugin } from "vite";

const HELPER = "__tbRetryImport";
const GLOBAL_KEY = "__threebotRetryImport";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Wraps emitted dynamic `import("./chunk-hash.js")` expressions so a retry after failure imports
 * the chunk with a fresh `?retry=N` query string instead of hitting a poisoned module-map entry
 * (WebKit bug 327747: a parent module stays errored after a static dependency fails to fetch).
 */
export function retryDynamicImport(): Plugin {
  return {
    name: "bot-retry-dynamic-import",
    apply: "build",
    enforce: "post",
    renderChunk(code, chunk) {
      if (!chunk.dynamicImports.length) return null;
      const fromDir = path.posix.dirname(chunk.fileName);
      const specifiers = new Set<string>();
      for (const target of chunk.dynamicImports) {
        let rel = path.posix.relative(fromDir, target);
        if (!rel.startsWith(".")) rel = "./" + rel;
        specifiers.add(rel);
      }
      let rewritten = code;
      let changed = false;
      for (const rel of specifiers) {
        const pattern = new RegExp(`(?<![.$\\w])import\\((['"\`])${escapeRegExp(rel)}\\1\\)`, "g");
        rewritten = rewritten.replace(pattern, (_match, quote: string) => {
          changed = true;
          return `${HELPER}(${quote}${rel}${quote})`;
        });
      }
      if (!changed) return null;
      return {
        code: `${rewritten}\nfunction ${HELPER}(s){return globalThis.${GLOBAL_KEY}?globalThis.${GLOBAL_KEY}(s,import.meta.url,()=>import(s)):import(s);}\n`,
        map: null,
      };
    },
  };
}
