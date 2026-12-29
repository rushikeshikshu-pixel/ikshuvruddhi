import { build } from "esbuild";
import { mkdir } from "node:fs/promises";

await mkdir(new URL("../dist", import.meta.url), { recursive: true });

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: "dist/worker.js",
  legalComments: "none",
  logLevel: "info",
});
