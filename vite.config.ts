import { sentryVitePlugin } from "@sentry/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";
import {
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

// The two local GDAL runtime files are copied to the build output root so
// the download page can load them from the deploy base (see app/gdal.ts and
// app/gdalPaths.ts). gdal3WebAssembly.wasm (~27 MiB) exceeds the hosting
// 25 MiB per-file limit, so it keeps loading from the jsDelivr CDN instead.
const gdalStaticTargets = [
  {
    src: "node_modules/gdal3.js/dist/package/gdal3.js",
    dest: ".",
  },
  {
    src: "node_modules/gdal3.js/dist/package/gdal3WebAssembly.data",
    dest: ".",
  },
];

/**
 * Source maps are generated for the Sentry upload (see the conditional
 * sentry plugin below) but must never be shipped:
 *
 * 1. `build.sourcemap = "hidden"` makes Vite/Rolldown emit `.map` files
 *    without adding `//# sourceMappingURL=...` comments to the bundles.
 * 2. This plugin runs in `closeBundle`, which is after the Sentry plugin's
 *    async `writeBundle` upload has finished, and deletes every emitted
 *    `.map` file from the output directory. It also strips any residual
 *    `sourceMappingURL` reference from published JS/CSS/HTML as a safety
 *    net, so neither mapping data nor a mapping address reaches `dist`.
 */
function removePublishedSourceMapsPlugin(): Plugin {
  let outDir = path.resolve("dist");

  const stripMappingReferences = (content: string): string =>
    content
      // JS style: `//# sourceMappingURL=...` (also accepts `//@`).
      .replace(/\r?\n?\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, "")
      // CSS/block style: `/*# sourceMappingURL=... */`.
      .replace(/\/\*[#@]\s*sourceMappingURL[\s\S]*?\*\//g, "");

  const collectFiles = (dir: string): string[] => {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...collectFiles(fullPath));
      } else {
        files.push(fullPath);
      }
    }
    return files;
  };

  return {
    name: "gdd-remove-published-sourcemaps",
    apply: "build",
    configResolved(resolvedConfig) {
      outDir = resolvedConfig.build.outDir;
    },
    closeBundle() {
      let removedMapFiles = 0;
      let strippedAssets = 0;

      for (const file of collectFiles(outDir)) {
        if (file.endsWith(".map")) {
          unlinkSync(file);
          removedMapFiles += 1;
          continue;
        }

        if (/\.(?:js|mjs|cjs|css|html?)$/i.test(file)) {
          const original = readFileSync(file, "utf8");
          if (original.includes("sourceMappingURL")) {
            writeFileSync(file, stripMappingReferences(original));
            strippedAssets += 1;
          }
        }
      }

      if (removedMapFiles > 0 || strippedAssets > 0) {
        console.log(
          `[gdd] source maps handled; removed ${removedMapFiles} .map file(s) from ${outDir} and stripped mapping references from ${strippedAssets} asset(s).`,
        );
      }
    },
  };
}

// Upload settings are entirely environment driven. With no
// SENTRY_AUTH_TOKEN the Sentry plugin is not loaded at all, so both base
// variants build successfully and no diagnostic material is sent anywhere.
// SENTRY_URL / SENTRY_ORG / SENTRY_PROJECT / SENTRY_RELEASE are honored by
// the plugin and the bundled sentry-cli; both builds therefore upload to
// the same release when SENTRY_RELEASE is shared (or when the git-derived
// release version is identical for the two builds).
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN;
const sentryInclude = process.env.GDD_SENTRY_INCLUDE || "./dist";

const sentryPlugin = sentryAuthToken
  ? [
      sentryVitePlugin({
        org: process.env.SENTRY_ORG || "geodatadownloader",
        project: process.env.SENTRY_PROJECT || "geodatadownloader",
        ...(process.env.SENTRY_RELEASE
          ? { release: process.env.SENTRY_RELEASE }
          : {}),
        include: [sentryInclude],
        // Never wipe the release's existing artifacts: the root-base and
        // /gdd-preview/ builds upload distinct content-hashed bundles into
        // the same release and must not overwrite each other.
        cleanArtifacts: false,
      }),
    ]
  : [];

// https://vitejs.dev/config/
export default defineConfig({
  // The default base is the site root; `npm run build -- --base=/gdd-preview/`
  // overrides it for the preview mount. Application code derives its own
  // asset URLs from `import.meta.env.BASE_URL` (see app/gdalPaths.ts).
  plugins: [
    react(),
    viteStaticCopy({
      targets: gdalStaticTargets,
    }),
    ...sentryPlugin,
    removePublishedSourceMapsPlugin(),
  ],
  build: {
    // Emit maps for the Sentry upload but keep the published bundles free
    // of sourceMappingURL comments. Our closeBundle plugin deletes the
    // .map files after the Sentry upload has consumed them.
    sourcemap: "hidden",
  },
});
