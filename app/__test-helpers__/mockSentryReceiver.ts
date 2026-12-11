// Test helper: a minimal Sentry "release receiver" that speaks the legacy
// release-files protocol used by @sentry/cli when the chunk-upload endpoint
// is unavailable. It stores every uploaded artifact per (release, artifact
// name) — content-hashed bundle names make the two builds' artifacts
// coexist in one release without overwriting each other — and can resolve
// generated positions against the stored source maps exactly like the
// receiver-side symbolication lookup in the delivery verification.

import * as http from "node:http";
import * as crypto from "node:crypto";
// source-map 0.5.x is present in the dependency tree (hoisted) and ships
// without TypeScript declarations; ts-jest diagnostics are warn-only.
import * as SourceMap from "source-map";

export interface StoredArtifact {
  id: string;
  name: string;
  sha1: string;
  size: number;
  headers: Record<string, string>;
  content: Buffer;
}

export interface ResolveResult {
  artifact?: string;
  queried?: { line: number; column: number };
  source?: string | null;
  line?: number | null;
  column?: number | null;
  name?: string | null;
  error?: string;
}

export interface MockSentryReceiver {
  url: string;
  port: number;
  requestCount: number;
  uploadCount: number;
  releases: Map<string, Map<string, StoredArtifact>>;
  resolvePosition: (
    release: string,
    artifactName: string,
    line: number,
    column: number,
  ) => ResolveResult;
  getArtifact: (release: string, artifactName: string) => StoredArtifact | undefined;
  close: () => Promise<void>;
}

interface MultipartPart {
  name: string;
  filename: string | null;
  content: Buffer;
}

function parseMultipart(body: Buffer, contentType: string | undefined): MultipartPart[] {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!match) return [];
  const boundary = `--${(match[1] || match[2] || "").trim()}`;
  const parts: MultipartPart[] = [];
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const next = body.indexOf(boundary, start + boundary.length);
    if (next === -1) break;
    let part = body.slice(start + boundary.length, next);
    if (part.slice(0, 2).toString("utf8") === "\r\n") part = part.slice(2);
    if (part.slice(-2).toString("utf8") === "\r\n") part = part.slice(0, -2);
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.slice(0, headerEnd).toString("utf8");
      const content = part.slice(headerEnd + 4);
      const disposition =
        /content-disposition: form-data;[^]*?name="([^"]+)"(?:; filename="([^"]*)")?/i.exec(
          headers,
        );
      if (disposition) {
        parts.push({
          name: disposition[1],
          filename: disposition[2] || null,
          content,
        });
      }
    }
    start = next;
  }
  return parts;
}

function releaseJson(version: string) {
  return {
    id: `rel-${version}`,
    name: version,
    version,
    dateCreated: new Date().toISOString(),
    dateReleased: new Date().toISOString(),
    projects: [{ id: "1", slug: "geodatadownloader", name: "GeoDataDownloader" }],
  };
}

export async function startMockSentryReceiver(): Promise<MockSentryReceiver> {
  const releases = new Map<string, Map<string, StoredArtifact>>();
  const counters = { requestCount: 0, uploadCount: 0 };

  const getStore = (release: string): Map<string, StoredArtifact> => {
    let store = releases.get(release);
    if (!store) {
      store = new Map();
      releases.set(release, store);
    }
    return store;
  };

  const resolvePosition = (
    release: string,
    artifactName: string,
    line: number,
    column: number,
  ): ResolveResult => {
    const artifact = getStore(release).get(artifactName);
    if (!artifact) {
      return { error: `artifact map not found: ${release}/${artifactName}` };
    }
    let raw: any;
    try {
      raw = JSON.parse(artifact.content.toString("utf8"));
    } catch (e) {
      return { error: `stored artifact is not JSON sourcemap: ${(e as Error).message}` };
    }
    const consumer = new SourceMap.SourceMapConsumer(raw);
    const original = consumer.originalPositionFor({ line, column });
    return {
      artifact: artifactName,
      queried: { line, column },
      source: original.source,
      line: original.line,
      column: original.column,
      name: original.name,
    };
  };

  const server = http.createServer((req, res) => {
    counters.requestCount += 1;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = req.url || "/";
      const pathOnly = url.split("?")[0];
      res.setHeader("content-type", "application/json");
      const json = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.end(JSON.stringify(payload));
      };

      // No chunk-upload endpoint -> sentry-cli uses the legacy files API.
      if (url.includes("/chunk-upload/")) {
        json(404, { detail: "chunked uploads not supported by this receiver" });
        return;
      }

      const releaseMatch = /\/releases\/([^/?]+)/.exec(url);
      const release = releaseMatch ? decodeURIComponent(releaseMatch[1]) : "default";

      // Create release (POST collection) and finalize/update (PUT item).
      if (req.method === "POST" && /\/releases\/?$/.test(pathOnly)) {
        let version = release;
        try {
          const parsed = JSON.parse(body.toString("utf8") || "{}");
          if (parsed.version) version = parsed.version;
        } catch {
          // keep URL-derived release name
        }
        json(200, releaseJson(version));
        return;
      }
      if (req.method === "PUT" && /\/releases\/[^/]+\/?$/.test(pathOnly)) {
        json(200, releaseJson(release));
        return;
      }

      const filesPathMatch = /\/releases\/([^/?]+)\/files\/?/.exec(url);
      if (filesPathMatch) {
        const store = getStore(release);

        if (req.method === "GET" && /\/files\/?$/.test(pathOnly)) {
          json(
            200,
            [...store.values()].map((artifact) => ({
              id: artifact.id,
              sha1: artifact.sha1,
              name: artifact.name,
              size: artifact.size,
              dist: null,
              headers: artifact.headers,
            })),
          );
          return;
        }

        const fileItemMatch = /\/files\/([^/?]+)/.exec(url);
        if (req.method === "GET" && fileItemMatch) {
          const artifact = [...store.values()].find((a) => a.id === fileItemMatch[1]);
          if (!artifact) {
            json(404, { detail: "file not found" });
            return;
          }
          res.setHeader("content-type", "application/octet-stream");
          res.end(artifact.content);
          return;
        }

        if (req.method === "POST" && /\/files\/?$/.test(pathOnly)) {
          counters.uploadCount += 1;
          const parts = parseMultipart(body, req.headers["content-type"]);
          const formFields: Record<string, string[]> = {};
          const files: MultipartPart[] = [];
          for (const part of parts) {
            if (part.filename != null) {
              files.push(part);
            } else {
              (formFields[part.name] ??= []).push(part.content.toString("utf8"));
            }
          }
          const artifactName = formFields.name?.[0];
          const headers: Record<string, string> = {};
          for (const headerValue of formFields.header || []) {
            const idx = headerValue.indexOf(":");
            if (idx > 0) headers[headerValue.slice(0, idx)] = headerValue.slice(idx + 1);
          }

          const stored: StoredArtifact[] = [];
          for (const file of files) {
            const name = artifactName || `~/${file.filename}`;
            const artifact: StoredArtifact = {
              id: crypto.randomBytes(8).toString("hex"),
              name,
              sha1: crypto.createHash("sha1").update(file.content).digest("hex"),
              size: file.content.length,
              headers,
              content: file.content,
            };
            store.set(name, artifact);
            stored.push(artifact);
          }
          // The legacy client deserializes a single Artifact object.
          json(
            200,
            stored[0]
              ? {
                  id: stored[0].id,
                  sha1: stored[0].sha1,
                  name: stored[0].name,
                  size: stored[0].size,
                  dist: null,
                  headers: stored[0].headers,
                }
              : {},
          );
          return;
        }
      }

      // Acknowledge any other Sentry API call so the plugin pipeline completes.
      json(200, {});
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind mock Sentry receiver to an ephemeral port");
  }
  const port = address.port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    get requestCount() {
      return counters.requestCount;
    },
    get uploadCount() {
      return counters.uploadCount;
    },
    releases,
    resolvePosition,
    getArtifact: (release, artifactName) => getStore(release).get(artifactName),
    close: () =>
      new Promise<void>((resolve) => {
        // Drop any lingering keep-alive upload sockets so Jest can exit.
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
