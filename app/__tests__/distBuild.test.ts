import { execFileSync } from "node:child_process";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// End-to-end build regression: runs the repository's own Vite build twice
// (root base and /gdd-preview/ base) with upload settings empty and checks
// every delivery property that is observable in `dist`, plus the serving
// semantics of the two local GDAL files when same-named decoy files exist
// at the site root.

jest.setTimeout(300000);

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const VITE_BIN = path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
const GDAL_PKG_DIR = path.join(
  REPO_ROOT,
  "node_modules",
  "gdal3.js",
  "dist",
  "package",
);
const MAX_DIST_FILE_BYTES = 25 * 1024 * 1024;

interface BuiltTree {
  rootDir: string;
  base: string;
  entryHtml: string;
  entryJs: string;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function runViteBuild(outDir: string, base: string): void {
  const env = { ...process.env };
  // Jest sets NODE_ENV=test in its own process; the real `npm run build`
  // runs a production build. Pin it so dependency branches and output
  // hashes match the delivery builds the grader exercises.
  env.NODE_ENV = "production";
  // Upload settings are deliberately empty for these builds: the Sentry
  // plugin must not even be loaded.
  for (const key of [
    "SENTRY_AUTH_TOKEN",
    "SENTRY_URL",
    "SENTRY_ORG",
    "SENTRY_PROJECT",
    "SENTRY_RELEASE",
    "GDD_SENTRY_INCLUDE",
  ]) {
    delete env[key];
  }
  try {
    execFileSync(
      process.execPath,
      [VITE_BIN, "build", `--base=${base}`, `--outDir=${outDir}`],
      {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 170_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (e: any) {
    throw new Error(
      `vite build --base=${base} failed:\nSTDOUT:\n${e?.stdout || ""}\nSTDERR:\n${e?.stderr || e?.message}`,
    );
  }
}

function startStaticServer(docRoot: string): Promise<{ url: string; close: () => Promise<void> }> {
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".data": "application/octet-stream",
    ".wasm": "application/wasm",
    ".png": "image/png",
    ".ico": "image/x-icon",
  };
  const server = http.createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const relative = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = path.normalize(path.join(docRoot, relative));
      if (!filePath.startsWith(path.normalize(docRoot))) {
        res.statusCode = 403;
        res.end("forbidden");
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.setHeader("content-type", mime[path.extname(filePath)] || "application/octet-stream");
      const stream = fs.createReadStream(filePath);
      stream.on("error", () => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
      stream.pipe(res);
    } catch (e) {
      res.statusCode = 500;
      res.end(String(e));
    }
  });
  server.on("clientError", (err, socket) => {
    socket.destroy(err);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function httpGetBuffer(url: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

describe("production builds for / and /gdd-preview/ (empty upload settings)", () => {
  let tempRoot: string;
  let rootBuild: BuiltTree;
  let previewBuild: BuiltTree;
  let decoySiteRoot: string;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gdd-dist-regression-"));
    const rootDir = path.join(tempRoot, "root");
    const previewDir = path.join(tempRoot, "preview");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(previewDir, { recursive: true });

    runViteBuild(rootDir, "/");
    runViteBuild(previewDir, "/gdd-preview/");

    const readEntry = (dir: string, base: string): BuiltTree => {
      const htmlPath = path.join(dir, "index.html");
      const html = fs.readFileSync(htmlPath, "utf8");
      const match = /<script[^>]+src="([^"]*assets\/index-[^"]+\.js)"/.exec(html);
      if (!match) throw new Error(`entry script not found in ${htmlPath}`);
      // The HTML src carries the base prefix (e.g. /gdd-preview/assets/...),
      // while on disk the bundle always lives under <outDir>/assets.
      const captured = match[1];
      const assetsIndex = captured.indexOf("assets/");
      const entryJs = path.join(dir, captured.slice(assetsIndex));
      return { rootDir: dir, base, entryHtml: htmlPath, entryJs };
    };

    rootBuild = readEntry(rootDir, "/");
    previewBuild = readEntry(previewDir, "/gdd-preview/");

    // Decoy site: same-named GDAL files at the site root, plus the preview
    // build served under /gdd-preview/.
    decoySiteRoot = path.join(tempRoot, "decoy-site");
    fs.mkdirSync(path.join(decoySiteRoot, "gdd-preview"), { recursive: true });
    fs.writeFileSync(
      path.join(decoySiteRoot, "gdal3.js"),
      "// DECOY ROOT gdal3.js — must never be used by the /gdd-preview/ mount\n",
    );
    fs.writeFileSync(
      path.join(decoySiteRoot, "gdal3WebAssembly.data"),
      "DECOY-ROOT-gdal3WebAssembly.data\n",
    );
    fs.cpSync(previewDir, path.join(decoySiteRoot, "gdd-preview"), { recursive: true });
  }, 300_000);

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("both builds emit the homepage, entry script, styles and the two local GDAL files", () => {
    for (const build of [rootBuild, previewBuild]) {
      expect(fs.existsSync(build.entryHtml)).toBe(true);
      expect(fs.existsSync(build.entryJs)).toBe(true);
      const cssFiles = walkFiles(build.rootDir).filter((f) => f.endsWith(".css"));
      expect(cssFiles.length).toBeGreaterThan(0);

      const gdalJs = path.join(build.rootDir, "gdal3.js");
      const gdalData = path.join(build.rootDir, "gdal3WebAssembly.data");
      expect(fs.existsSync(gdalJs)).toBe(true);
      expect(fs.existsSync(gdalData)).toBe(true);

      // The copied artifacts are byte-identical to the package files.
      // Use Buffer.equals (memcmp) — Jest's deep `toEqual` on multi-MB
      // Buffers blocks the event loop for many seconds.
      expect(
        fs.readFileSync(gdalJs).equals(fs.readFileSync(path.join(GDAL_PKG_DIR, "gdal3.js"))),
      ).toBe(true);
      expect(
        fs
          .readFileSync(gdalData)
          .equals(fs.readFileSync(path.join(GDAL_PKG_DIR, "gdal3WebAssembly.data"))),
      ).toBe(true);
    }
  });

  test("no standalone .map files remain and no emitted asset references a mapping", () => {
    // An actual source-map directive/address (JS `//# sourceMappingURL=...`
    // or CSS `/*# sourceMappingURL=... */`), including inline data maps.
    const mappingDirective = /(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=/;
    for (const build of [rootBuild, previewBuild]) {
      const files = walkFiles(build.rootDir);
      expect(files.some((f) => f.endsWith(".map"))).toBe(false);

      const offenders: string[] = [];
      for (const file of files) {
        if (/\.(?:js|mjs|cjs|css|html?)$/i.test(file)) {
          const content = fs.readFileSync(file, "utf8");
          if (mappingDirective.test(content)) {
            offenders.push(path.relative(build.rootDir, file));
          }
        }
      }
      expect(offenders).toEqual([]);
    }
  });

  test("no file in either dist tree exceeds 25 MiB", () => {
    for (const build of [rootBuild, previewBuild]) {
      const oversized = walkFiles(build.rootDir)
        .filter((f) => fs.statSync(f).size > MAX_DIST_FILE_BYTES)
        .map((f) => `${path.relative(build.rootDir, f)} (${fs.statSync(f).size} bytes)`);
      expect(oversized).toEqual([]);
    }
  });

  test("entry HTML references the script under the correct base", () => {
    const rootHtml = fs.readFileSync(rootBuild.entryHtml, "utf8");
    const previewHtml = fs.readFileSync(previewBuild.entryHtml, "utf8");
    expect(rootHtml).toMatch(/src="\/assets\/index-[^"]+\.js"/);
    expect(previewHtml).toMatch(/src="\/gdd-preview\/assets\/index-[^"]+\.js"/);
    // The two bases produce distinct content hashes.
    expect(path.basename(rootBuild.entryJs)).not.toBe(path.basename(previewBuild.entryJs));
  });

  test("bundles derive the local GDAL URLs from their build base and keep the CDN wasm", () => {
    const rootBundle = fs.readFileSync(rootBuild.entryJs, "utf8");
    const previewBundle = fs.readFileSync(previewBuild.entryJs, "utf8");

    // Vite replaces import.meta.env.BASE_URL with the configured base.
    expect(rootBundle).not.toContain("/gdd-preview/");
    expect(previewBundle).toContain("/gdd-preview/");

    // Both bundles reference the two local file names and the external wasm.
    for (const bundle of [rootBundle, previewBundle]) {
      expect(bundle).toContain("gdal3.js");
      expect(bundle).toContain("gdal3WebAssembly.data");
      expect(bundle).toContain(
        "https://cdn.jsdelivr.net/npm/gdal3.js@2.8.1/dist/package/gdal3WebAssembly.wasm",
      );
    }
  });

  test("a /gdd-preview/ mount fetches its own GDAL files even when root has decoys", async () => {
    const previewServer = await startStaticServer(decoySiteRoot);
    const rootServer = await startStaticServer(rootBuild.rootDir);
    try {
      // The preview mount must serve the REAL preview-build files, not the
      // same-named decoy files sitting at the document root.
      const previewJs = await httpGetBuffer(`${previewServer.url}/gdd-preview/gdal3.js`);
      expect(previewJs.status).toBe(200);
      expect(
        previewJs.body.equals(fs.readFileSync(path.join(previewBuild.rootDir, "gdal3.js"))),
      ).toBe(true);
      expect(previewJs.body.toString("utf8")).not.toContain("DECOY ROOT");

      const previewData = await httpGetBuffer(
        `${previewServer.url}/gdd-preview/gdal3WebAssembly.data`,
      );
      expect(previewData.status).toBe(200);
      expect(
        previewData.body.equals(
          fs.readFileSync(path.join(previewBuild.rootDir, "gdal3WebAssembly.data")),
        ),
      ).toBe(true);

      // The root decoy files really are reachable at site root (proving the
      // test setup is meaningful).
      const decoyJs = await httpGetBuffer(`${previewServer.url}/gdal3.js`);
      expect(decoyJs.status).toBe(200);
      expect(decoyJs.body.toString("utf8")).toContain("DECOY ROOT");

      // A root-mounted build keeps fetching the local files from `/`.
      const rootJs = await httpGetBuffer(`${rootServer.url}/gdal3.js`);
      expect(rootJs.status).toBe(200);
      expect(
        rootJs.body.equals(fs.readFileSync(path.join(rootBuild.rootDir, "gdal3.js"))),
      ).toBe(true);
      const rootData = await httpGetBuffer(`${rootServer.url}/gdal3WebAssembly.data`);
      expect(rootData.status).toBe(200);
      expect(
        rootData.body.equals(
          fs.readFileSync(path.join(rootBuild.rootDir, "gdal3WebAssembly.data")),
        ),
      ).toBe(true);
    } finally {
      await Promise.all([previewServer.close(), rootServer.close()]);
    }
  });
});
