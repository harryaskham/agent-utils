// Builds what the server needs for a widget of native parts: ../dist/native.mjs, which makes and checks
// them, and ../dist/draw.js, which draws them in a page. Built, and not fetched where they run.
import { build } from "esbuild";

// A2UI's packages are written for zod 3 and read its inner workings, which zod 4 ships as `zod/v3`: every zod before 4.6.6 has an advisory.
const zod3 = { name: "zod-3", setup: (build) => build.onResolve({ filter: /^zod$/ }, ({ kind, resolveDir }) => build.resolve("zod/v3", { kind, resolveDir })) };
const here = (path) => new URL(path, import.meta.url).pathname;
await build({
  entryPoints: [here("draw.js")],
  outfile: here("../dist/draw.js"),
  bundle: true,
  plugins: [zod3],
  minify: true,
  legalComments: "linked",
  format: "iife",
  target: "es2022",
});
await build({
  entryPoints: [here("compile.js")],
  outfile: here("../dist/native.mjs"),
  bundle: true,
  plugins: [zod3],
  minify: true,
  legalComments: "linked",
  platform: "node",
  format: "esm",
  target: "node22",
  // (A dependency of the parser asks for node's own modules by `require`.)
  banner: { js: 'import{createRequire as __require}from"node:module";const require=__require(import.meta.url);' },
});
