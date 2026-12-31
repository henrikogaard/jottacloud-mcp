import { build } from "esbuild";
import { pdfDefines, pdfNotice } from "./pdf-assets.mjs";

// One self-contained file for the stdio server: no runtime dependencies, so a
// host can pin the published package by its hash and run it with plain `node`
// without resolving anything from a registry.
await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/stdio.bundle.mjs",
  define: pdfDefines,
  footer: { js: pdfNotice },
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  legalComments: "none",
});
