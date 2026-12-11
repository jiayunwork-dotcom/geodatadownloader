// Resolves the URLs of the two locally hosted GDAL3.js runtime assets.
//
// The build is published either at the site root (`--base=/`, the Vite
// default) or under a sub-path (`npm run build -- --base=/gdd-preview/`).
// Vite exposes the configured base as `import.meta.env.BASE_URL`, which is
// passed into `createGdalPaths` from `app/gdal.ts`. Keeping the string
// logic in this framework-free module makes it unit-testable under the
// CommonJS Jest transform (which cannot evaluate `import.meta`).

/** The GDAL3.js worker/bootstrap script copied to the build output root. */
export const GDAL_JS_FILE = "gdal3.js";

/** The Emscripten preloaded data file copied to the build output root. */
export const GDAL_DATA_FILE = "gdal3WebAssembly.data";

/**
 * The ~27 MiB `gdal3WebAssembly.wasm` stays on the jsDelivr CDN because it
 * exceeds the 25 MiB per-file limit of the static hosting target.
 */
export const GDAL_WASM_URL =
  "https://cdn.jsdelivr.net/npm/gdal3.js@2.8.1/dist/package/gdal3WebAssembly.wasm";

/**
 * Normalize a Vite `base` value so it is an absolute path ending in `/`.
 *
 * - `undefined`/empty/`"/"` -> `"/"`
 * - `"/gdd-preview"`      -> `"/gdd-preview/"`
 * - `"/gdd-preview/"`     -> `"/gdd-preview/"`
 * - `"./"`                 -> `"./"` (relative bases are preserved)
 */
export function normalizeBase(base: string | null | undefined): string {
  if (base == null) {
    return "/";
  }
  let normalized = base.trim();
  if (normalized.length === 0) {
    return "/";
  }
  if (!normalized.startsWith("/") && !normalized.startsWith(".")) {
    normalized = `/${normalized}`;
  }
  if (!normalized.endsWith("/")) {
    normalized = `${normalized}/`;
  }
  return normalized;
}

/** Join the deploy base with a root-relative asset file name. */
export function baseAssetUrl(
  base: string | null | undefined,
  file: string,
): string {
  const cleanFile = file.replace(/^\/+/, "");
  return `${normalizeBase(base)}${cleanFile}`;
}

export interface GdalPaths {
  /** URL of the `gdal3.js` worker script (also used as the Worker URL). */
  js: string;
  /** URL of the `gdal3WebAssembly.data` preload file. */
  data: string;
  /** URL of the `gdal3WebAssembly.wasm` binary (external CDN). */
  wasm: string;
}

/**
 * Build the `paths` configuration accepted by `initGdalJs`.
 *
 * The two local files are always requested from the same deploy base as
 * the application itself, so a `/gdd-preview/` mount never accidentally
 * fetches same-named files from the site root (and a root mount keeps
 * fetching them from `/`).
 */
export function createGdalPaths(
  base: string | null | undefined,
  wasmUrl: string = GDAL_WASM_URL,
): GdalPaths {
  return {
    js: baseAssetUrl(base, GDAL_JS_FILE),
    data: baseAssetUrl(base, GDAL_DATA_FILE),
    wasm: wasmUrl,
  };
}
