import * as fs from "node:fs";
import * as path from "node:path";

// Static contract for vite.config.ts. The config imports the ESM-only `vite`
// package and is executed by the real Vite CLI (and exercised end-to-end by
// distBuild.test.ts / sentrySourcemaps.test.ts); here we lock the source-level
// delivery contract without loading it inside the CommonJS Jest runtime.

const CONFIG_PATH = path.resolve(__dirname, "..", "..", "vite.config.ts");
const configSource = fs.readFileSync(CONFIG_PATH, "utf8");

describe("vite.config.ts delivery contract (source)", () => {
  test("generates hidden sourcemaps so no sourceMappingURL is emitted", () => {
    expect(configSource).toMatch(/sourcemap:\s*"hidden"/);
  });

  test("registers a plugin that removes published .map files after the build", () => {
    expect(configSource).toContain("gdd-remove-published-sourcemaps");
    expect(configSource).toMatch(/closeBundle\s*\(/);
    expect(configSource).toContain("unlinkSync");
  });

  test("gates the Sentry plugin on SENTRY_AUTH_TOKEN (empty settings => no upload)", () => {
    expect(configSource).toMatch(/process\.env\.SENTRY_AUTH_TOKEN/);
    // The plugin array is conditionally spread only when the token is truthy.
    expect(configSource).toMatch(/sentryAuthToken\s*\?/);
  });

  test("uploads into a shared release and never cleans prior release artifacts", () => {
    expect(configSource).toContain("SENTRY_RELEASE");
    expect(configSource).toMatch(/cleanArtifacts:\s*false/);
    expect(configSource).toContain('GDD_SENTRY_INCLUDE');
    expect(configSource).toContain("./dist");
  });

  test("copies the two local GDAL runtime files into the output root", () => {
    expect(configSource).toContain("gdal3.js");
    expect(configSource).toContain("gdal3WebAssembly.data");
    // The oversized WASM is intentionally not a copy target (it stays on
    // the external CDN URL configured in app/gdalPaths.ts).
    expect(configSource).not.toMatch(/src:\s*"[^"]*gdal3WebAssembly\.wasm"/);
  });
});
