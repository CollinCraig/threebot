const failed = new Set<string>();
const recovered = new Map<string, unknown>();
let retrySequence = 0;

export type DynamicImporter = (url: string) => Promise<unknown>;

const defaultDynamicImport: DynamicImporter = (url) => import(/* @vite-ignore */ url);

export type ChunkRetryHandler = <T>(
  specifier: string,
  baseUrl: string,
  load: () => Promise<T>,
  dynamicImport?: DynamicImporter,
) => Promise<T>;

declare global {
  var __threebotRetryImport: ChunkRetryHandler | undefined;
}

/**
 * Retries a failed Vite dynamic chunk `import()` with a fresh `?retry=N` specifier.
 * Affected WebKit builds (bug 327747) keep a parent module cached as errored in the module map
 * after one of its static dependencies fails to fetch; re-importing the exact same URL rejects
 * permanently even once the dependency recovers.
 */
export function retryChunkImport<T>(
  specifier: string,
  baseUrl: string,
  load: () => Promise<T>,
  dynamicImport: DynamicImporter = defaultDynamicImport,
): Promise<T> {
  const key = new URL(specifier, baseUrl).href;
  if (recovered.has(key)) {
    return Promise.resolve(recovered.get(key) as T);
  }
  if (!failed.has(key)) {
    return load().catch((error: unknown) => {
      failed.add(key);
      throw error;
    });
  }
  const retryUrl = new URL(key);
  retryUrl.searchParams.set("retry", String(++retrySequence));
  return dynamicImport(retryUrl.href).then(
    (mod) => {
      recovered.set(key, mod);
      return mod as T;
    },
    (error: unknown) => {
      failed.add(key);
      throw error;
    },
  );
}

/** Registers the runtime handler used by `plugins/retryDynamicImport.ts` on emitted builds. */
export function installChunkRetry(handler: ChunkRetryHandler = retryChunkImport): void {
  globalThis.__threebotRetryImport ??= handler;
}

/** Test helper: clears cached failure/recovery state between isolated test cases. */
export function resetChunkRetry(): void {
  failed.clear();
  recovered.clear();
  retrySequence = 0;
}
