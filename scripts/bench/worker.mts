// One process measuring one version: prints its samples as JSON. Started by run.mts, never by hand.
import { serverCases } from "./server-cases.mts";
import { webCases } from "./web-cases.mts";

export type Case = {
  name: string;
  /** Default `ms`, which times `run`. Any other unit takes the number `run` returns. */
  unit?: string;
  /** Untimed setup before each sample; its result is passed to `run`. */
  prepare?: () => unknown;
  run: (input: any) => unknown;
};

async function main() {
  const [suite, target, samplesArg, filter] = process.argv.slice(2);
  const samples = Number(samplesArg);
  const { cases, close } = suite === "web"
    ? { cases: await webCases(() => import(target)), close: async () => {} }
    : await serverCases(target);
  const results: Record<string, { unit: string; samples: number[] }> = {};
  for (const entry of cases) {
    if (filter && !entry.name.includes(filter)) continue;
    const taken: number[] = [];
    // The first few runs only warm the compiler up.
    for (let i = -3; i < samples; i++) {
      const input = await entry.prepare?.();
      const start = performance.now();
      const value = await entry.run(input);
      const elapsed = performance.now() - start;
      if (i >= 0) taken.push(entry.unit ? Number(value) : elapsed);
    }
    results[entry.name] = { unit: entry.unit ?? "ms", samples: taken };
  }
  await close();
  process.stdout.write(`\n@@RESULT ${JSON.stringify(results)}\n`, () => process.exit(0));
}

if (import.meta.main) await main();
