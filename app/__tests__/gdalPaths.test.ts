import {
  createGdalPaths,
  normalizeBase,
  baseAssetUrl,
  GDAL_JS_FILE,
  GDAL_DATA_FILE,
  GDAL_WASM_URL,
} from "../gdalPaths";

describe("GDAL asset base resolution (app/gdalPaths)", () => {
  test("normalizes the root base to a single trailing slash", () => {
    expect(normalizeBase("/")).toBe("/");
    expect(normalizeBase("")).toBe("/");
    expect(normalizeBase(null)).toBe("/");
    expect(normalizeBase(undefined)).toBe("/");
    expect(normalizeBase("  /  ")).toBe("/");
  });

  test("normalizes the /gdd-preview/ mount with and without trailing slash", () => {
    expect(normalizeBase("/gdd-preview/")).toBe("/gdd-preview/");
    expect(normalizeBase("/gdd-preview")).toBe("/gdd-preview/");
    expect(normalizeBase("gdd-preview")).toBe("/gdd-preview/");
  });

  test("preserves relative bases", () => {
    expect(normalizeBase("./")).toBe("./");
    expect(normalizeBase("./gdd-preview")).toBe("./gdd-preview/");
  });

  test("root deploy fetches the two local GDAL files from site root", () => {
    const paths = createGdalPaths("/");
    expect(paths.js).toBe(`/${GDAL_JS_FILE}`);
    expect(paths.data).toBe(`/${GDAL_DATA_FILE}`);
    expect(paths.js).toBe("/gdal3.js");
    expect(paths.data).toBe("/gdal3WebAssembly.data");
  });

  test("preview deploy fetches the two local GDAL files from /gdd-preview/", () => {
    const paths = createGdalPaths("/gdd-preview/");
    expect(paths.js).toBe("/gdd-preview/gdal3.js");
    expect(paths.data).toBe("/gdd-preview/gdal3WebAssembly.data");
  });

  test("preview base without trailing slash is handled identically", () => {
    const paths = createGdalPaths("/gdd-preview");
    expect(paths.js).toBe("/gdd-preview/gdal3.js");
    expect(paths.data).toBe("/gdd-preview/gdal3WebAssembly.data");
  });

  test("never produces a double slash between base and file", () => {
    expect(baseAssetUrl("/gdd-preview/", GDAL_JS_FILE)).toBe(
      "/gdd-preview/gdal3.js",
    );
    expect(baseAssetUrl("/", `/${GDAL_DATA_FILE}`)).toBe(
      "/gdal3WebAssembly.data",
    );
  });

  test("keeps the oversized WASM on the original external CDN address", () => {
    expect(GDAL_WASM_URL).toBe(
      "https://cdn.jsdelivr.net/npm/gdal3.js@2.8.1/dist/package/gdal3WebAssembly.wasm",
    );
    for (const base of ["/", "/gdd-preview/"]) {
      expect(createGdalPaths(base).wasm).toBe(GDAL_WASM_URL);
      expect(createGdalPaths(base).wasm).toMatch(/^https:\/\//);
      expect(createGdalPaths(base).wasm).not.toContain("gdd-preview");
    }
  });
});
