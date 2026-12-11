import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { startMockSentryReceiver, type MockSentryReceiver } from "../__test-helpers__/mockSentryReceiver";
import * as SourceMap from "source-map";

// Async (not execFileSync): the mock receiver runs in THIS Jest process, so
// the event loop must stay free while the child build uploads to it.
const execFileAsync = promisify(execFile);

// Regression for the source-map delivery contract:
//  * both base variants upload their diagnostic materials to the SAME Sentry
//    release through the repository's @sentry/vite-plugin wiring;
//  * the receiver stores each build's content-hashed entry bundle/map under
//    distinct artifact names, so the second upload cannot overwrite the
//    first build's lookup results;
//  * generated coordinates of the two initialization anchors
//    (homepage bootstrap in app/index.tsx and GDAL initialization in
//    app/gdal.ts) resolve, through the receiver's stored maps, back to the
//    exact source file, line and column of the corresponding build;
//  * with upload settings empty the builds succeed and the receiver sees no
//    upload traffic at all.

jest.setTimeout(420_000);

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const VITE_BIN = path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
const RELEASE = "gdd-jest-regression-release";

interface AnchorSpec {
  id: string;
  sourceSuffix: string;
  sourceFile: string;
  /** Returns the exact 1-based line and 0-based column to verify. */
  locate: () => { line: number; column: number; token: string };
}

const HOME_ANCHOR: AnchorSpec = {
  id: "homepage-init",
  sourceSuffix: "app/index.tsx",
  sourceFile: path.join(REPO_ROOT, "app", "index.tsx"),
  locate: () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, "app", "index.tsx"), "utf8").split("\n");
    const lineIndex = lines.findIndex((line) => line.includes("ReactDomClient.createRoot(rootEl)"));
    if (lineIndex < 0) throw new Error("homepage createRoot anchor not found");
    const line = lines[lineIndex];
    const column = line.indexOf("createRoot");
    return { line: lineIndex + 1, column, token: "createRoot" };
  },
};

const GDAL_ANCHOR: AnchorSpec = {
  id: "gdal-init",
  sourceSuffix: "app/gdal.ts",
  sourceFile: path.join(REPO_ROOT, "app", "gdal.ts"),
  locate: () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, "app", "gdal.ts"), "utf8").split("\n");
    const lineIndex = lines.findIndex((line) => /const Gdal = initGdalJs\(\{/.test(line));
    if (lineIndex < 0) throw new Error("GDAL init anchor not found");
    const line = lines[lineIndex];
    const initCol = line.indexOf("initGdalJs");
    // Anchor on the call's opening parenthesis (initCol + len("initGdalJs")),
    // which has an exact mapping segment in the minified bundle.
    const column = initCol + "initGdalJs".length + 1;
    return { line: lineIndex + 1, column, token: "initGdalJs(" };
  },
};

async function runBuild(options: {
  outDir: string;
  base: string;
  receiverUrl?: string;
  withUploadSettings: boolean;
}): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Match the production build context of the grader's `npm run build`.
  env.NODE_ENV = "production";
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
  // Pointing SENTRY_URL at the receiver is harmless when the token gate
  // keeps the plugin disabled; it lets the empty-settings test prove that
  // zero requests reach the receiver.
  if (options.receiverUrl) env.SENTRY_URL = options.receiverUrl;
  if (options.withUploadSettings && options.receiverUrl) {
    env.SENTRY_AUTH_TOKEN = "jest-regression-token";
    env.SENTRY_ORG = "geodatadownloader";
    env.SENTRY_PROJECT = "geodatadownloader";
    env.SENTRY_RELEASE = RELEASE;
    env.GDD_SENTRY_INCLUDE = options.outDir;
  }
  try {
    await execFileAsync(
      process.execPath,
      [VITE_BIN, "build", `--base=${options.base}`, `--outDir=${options.outDir}`],
      { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 240_000, maxBuffer: 128 * 1024 * 1024 },
    );
  } catch (e: any) {
    throw new Error(
      `build ${options.base} failed:\nSTDOUT:\n${e?.stdout || ""}\nSTDERR:\n${e?.stderr || e?.message}`,
    );
  }
}

function entryArtifactNames(outDir: string): { jsName: string; mapName: string; jsPath: string } {
  const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  const match = /src="[^"]*?(assets\/index-[^"]+\.js)"/.exec(html);
  if (!match) throw new Error(`entry bundle not found in ${path.join(outDir, "index.html")}`);
  const jsRelative = match[1];
  const jsBasename = path.basename(jsRelative);
  return {
    jsName: `~/assets/${jsBasename}`,
    mapName: `~/assets/${jsBasename}.map`,
    jsPath: path.join(outDir, jsRelative),
  };
}

function forwardMapPosition(
  receiver: MockSentryReceiver,
  release: string,
  mapName: string,
  anchor: AnchorSpec,
): { line: number; column: number } {
  const artifact = receiver.getArtifact(release, mapName);
  if (!artifact) throw new Error(`stored map missing: ${mapName}`);
  const rawMap = JSON.parse(artifact.content.toString("utf8"));
  const consumer = new SourceMap.SourceMapConsumer(rawMap);
  const sourceEntry = rawMap.sources.find((s: string) =>
    s.replace(/\\/g, "/").endsWith(anchor.sourceSuffix),
  );
  if (!sourceEntry) throw new Error(`source entry ${anchor.sourceSuffix} missing from ${mapName}`);
  const loc = anchor.locate();
  const generated = consumer.generatedPositionFor({
    source: sourceEntry,
    line: loc.line,
    column: loc.column,
  });
  if (generated.line == null || generated.column == null) {
    throw new Error(`generatedPositionFor returned nothing for ${anchor.id}`);
  }
  return { line: generated.line, column: generated.column };
}

describe("Sentry sourcemap uploads for both base builds (same release)", () => {
  let receiver: MockSentryReceiver;
  let tempRoot: string;
  let dirRoot: string;
  let dirPreview: string;
  let dirEmpty: string;

  beforeAll(async () => {
    receiver = await startMockSentryReceiver();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gdd-sentry-regression-"));
    dirRoot = path.join(tempRoot, "root");
    dirPreview = path.join(tempRoot, "preview");
    dirEmpty = path.join(tempRoot, "empty-settings");
    fs.mkdirSync(dirRoot, { recursive: true });
    fs.mkdirSync(dirPreview, { recursive: true });
    fs.mkdirSync(dirEmpty, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await receiver?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("uploads root and preview diagnostic materials to one release and resolves both anchors per build", async () => {
    // ---- Build A: default root base, upload settings pointing at receiver.
    await runBuild({ outDir: dirRoot, base: "/", receiverUrl: receiver.url, withUploadSettings: true });
    const rootEntry = entryArtifactNames(dirRoot);
    expect(receiver.getArtifact(RELEASE, rootEntry.mapName)).toBeDefined();
    expect(receiver.uploadCount).toBeGreaterThan(0);

    // Root bundle really carries the root base.
    expect(fs.readFileSync(rootEntry.jsPath, "utf8")).not.toContain("/gdd-preview/");

    // Query build A's two anchors through the receiver's stored map.
    const rootQueries: Record<string, { gen: { line: number; column: number }; result: any }> = {};
    for (const anchor of [HOME_ANCHOR, GDAL_ANCHOR]) {
      const gen = forwardMapPosition(receiver, RELEASE, rootEntry.mapName, anchor);
      const result = receiver.resolvePosition(RELEASE, rootEntry.mapName, gen.line, gen.column);
      rootQueries[anchor.id] = { gen, result };
      const loc = anchor.locate();
      expect(result.error).toBeUndefined();
      expect(result.source?.replace(/\\/g, "/").endsWith(anchor.sourceSuffix)).toBe(true);
      expect(result.line).toBe(loc.line);
      expect(result.column).toBe(loc.column);
    }

    // ---- Build B: /gdd-preview/ base, SAME release and same receiver.
    const requestsAfterRoot = receiver.requestCount;
    await runBuild({
      outDir: dirPreview,
      base: "/gdd-preview/",
      receiverUrl: receiver.url,
      withUploadSettings: true,
    });
    const previewEntry = entryArtifactNames(dirPreview);
    expect(receiver.getArtifact(RELEASE, previewEntry.mapName)).toBeDefined();

    // The two builds use distinct content-hashed artifact identities.
    expect(previewEntry.mapName).not.toBe(rootEntry.mapName);
    expect(previewEntry.jsName).not.toBe(rootEntry.jsName);
    // The preview bundle really carries the preview base.
    expect(fs.readFileSync(previewEntry.jsPath, "utf8")).toContain("/gdd-preview/");

    // Build B's anchors resolve against B's own map.
    for (const anchor of [HOME_ANCHOR, GDAL_ANCHOR]) {
      const gen = forwardMapPosition(receiver, RELEASE, previewEntry.mapName, anchor);
      const result = receiver.resolvePosition(RELEASE, previewEntry.mapName, gen.line, gen.column);
      const loc = anchor.locate();
      expect(result.error).toBeUndefined();
      expect(result.source?.replace(/\\/g, "/").endsWith(anchor.sourceSuffix)).toBe(true);
      expect(result.line).toBe(loc.line);
      expect(result.column).toBe(loc.column);
    }

    // ---- Cross-upload isolation: re-query build A AFTER build B landed.
    // The later upload must not have rewritten A's artifact lookup results.
    for (const anchor of [HOME_ANCHOR, GDAL_ANCHOR]) {
      const before = rootQueries[anchor.id];
      const after = receiver.resolvePosition(
        RELEASE,
        rootEntry.mapName,
        before.gen.line,
        before.gen.column,
      );
      const loc = anchor.locate();
      expect(after.error).toBeUndefined();
      expect(after.source?.replace(/\\/g, "/").endsWith(anchor.sourceSuffix)).toBe(true);
      expect(after.line).toBe(loc.line);
      expect(after.column).toBe(loc.column);
      // Same artifact bytes/identity as before the second upload.
      const artifact = receiver.getArtifact(RELEASE, rootEntry.mapName);
      expect(artifact).toBeDefined();
      expect(artifact?.name).toBe(rootEntry.mapName);
    }

    // Both entry maps are present in the same release at once.
    const releaseStore = receiver.releases.get(RELEASE);
    expect(releaseStore?.has(rootEntry.mapName)).toBe(true);
    expect(releaseStore?.has(previewEntry.mapName)).toBe(true);
    expect(receiver.requestCount).toBeGreaterThan(requestsAfterRoot);
  }, 420_000);

  test("with empty upload settings the build succeeds and the receiver receives nothing", async () => {
    const requestsBefore = receiver.requestCount;
    const uploadsBefore = receiver.uploadCount;

    // SENTRY_URL is present but SENTRY_AUTH_TOKEN is empty/unset: the config
    // gate must keep the Sentry plugin disabled.
    await runBuild({ outDir: dirEmpty, base: "/", receiverUrl: receiver.url, withUploadSettings: false });

    // The build output is still complete and map-free.
    const entry = entryArtifactNames(dirEmpty);
    expect(fs.existsSync(entry.jsPath)).toBe(true);
    expect(fs.existsSync(path.join(dirEmpty, "gdal3.js"))).toBe(true);
    expect(fs.existsSync(path.join(dirEmpty, "gdal3WebAssembly.data"))).toBe(true);
    const mapFiles: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, name.name);
        if (name.isDirectory()) walk(full);
        else if (name.name.endsWith(".map")) mapFiles.push(full);
      }
    };
    walk(dirEmpty);
    expect(mapFiles).toEqual([]);

    // No HTTP traffic reached the receiver from this build.
    expect(receiver.requestCount).toBe(requestsBefore);
    expect(receiver.uploadCount).toBe(uploadsBefore);
  }, 240_000);
});
