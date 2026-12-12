import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DIMENSIONS } from "../src/search/test-embedder.ts";

/**
 * Embeds texts with bge-m3 on Workers AI from your own machine, through `cf ai run`. It
 * uses the login you already have (npx cf auth login), so there is no API token to create,
 * store or leak. The Worker itself uses the AI binding instead; both call the same model.
 *
 * Texts go in small batches: on Windows a command line is limited to about 32,000
 * characters, and each batch is passed as one --body argument (no shell, so no quoting).
 */
const cf = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url).href);
const BATCH = 8;

/** cf prints a banner and progress lines around the JSON, so find the JSON that has vectors. */
function vectorsIn(output: string): number[][] | null {
  for (let i = output.indexOf("{"); i !== -1; i = output.indexOf("{", i + 1)) {
    for (let j = output.lastIndexOf("}"); j > i; j = output.lastIndexOf("}", j - 1)) {
      try {
        const value = JSON.parse(output.slice(i, j + 1)) as { data?: unknown; result?: { data?: unknown } };
        const data = value.data ?? value.result?.data;
        if (Array.isArray(data)) return data as number[][];
      } catch {
        // not valid JSON yet; keep looking
      }
    }
  }
  return null;
}

export function cfEmbed(texts: string[]): number[][] {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH) {
    const batch = texts.slice(start, start + BATCH);
    // A network hiccup ("fetch failed") is common on home connections, so try up to 3 times.
    let run = spawnSync(process.execPath, ["--version"], { encoding: "utf8" });
    let found: number[][] | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      run = spawnSync(process.execPath, [cf, "ai", "run", "@cf/baai/bge-m3", "--body", JSON.stringify({ text: batch })], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      found = run.status === 0 ? vectorsIn(run.stdout) : null;
      if (found) break;
      if (attempt < 3) {
        console.error(`  cf ai run failed (attempt ${attempt} of 3), retrying in 3 seconds...`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
      }
    }
    if (!found || found.length !== batch.length || found.some((v) => v.length !== DIMENSIONS)) {
      console.error(run.stdout.slice(0, 2000), run.stderr.slice(0, 2000));
      throw new Error("cf ai run didn't return one 1,024-number vector per text. Are you logged in (npx cf auth login)?");
    }
    vectors.push(...found);
    process.stdout.write(`  embedded ${Math.min(start + BATCH, texts.length)}/${texts.length}\r`);
  }
  process.stdout.write("\n");
  return vectors;
}
