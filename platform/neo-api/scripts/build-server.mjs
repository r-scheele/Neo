// Compiles the server and its database worker into dist/ for the production image. Local runs keep using tsx.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { relative, resolve } from "node:path";

// The esbuild that tsx itself uses, so the image and local runs share one compiler.
const { build } = createRequire(import.meta.resolve("tsx"))("esbuild");
const root = resolve(import.meta.dirname, "..");
const entry = resolve(root, "src/entry/dev-server.ts");
const database = resolve(root, "src/shared/db.ts");
const workerUrl = 'new URL("./postgres-worker.ts", import.meta.url)';

await build({
  absWorkingDir: root,
  entryPoints: [entry, resolve(root, "src/shared/postgres-worker.ts")],
  // Same depth as src/, so dist/entry finds landing/ and assets/ exactly as src/entry does.
  outbase: resolve(root, "src"),
  outdir: resolve(root, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node24",
  tsconfig: resolve(root, "tsconfig.json"),
  // Telemetry records error class names, so bundling must not rename them.
  keepNames: true,
  sourcemap: true,
  logLevel: "info",
  plugins: [{
    name: "source-locations",
    setup({ onLoad }) {
      onLoad({ filter: /\.ts$/ }, async ({ path }) => {
        let contents = await readFile(path, "utf8");
        if (path === database) {
          if (!contents.includes(workerUrl)) throw new Error("src/shared/db.ts no longer starts the worker the way this build expects.");
          contents = contents.replace(workerUrl, 'new URL("../shared/postgres-worker.mjs", import.meta.url)');
        } else if (path !== entry) {
          // Files are found relative to the module that names them, so keep each module's own location.
          const source = JSON.stringify(relative(resolve(root, "dist/entry"), path));
          contents = contents.replaceAll("import.meta.url", `new URL(${source}, import.meta.url).href`);
        }
        if (/\bimport\.meta\.(?!url\b)/.test(contents)) throw new Error(`${path} uses an import.meta field this build does not translate.`);
        return { contents, loader: "ts" };
      });
    },
  }],
});
