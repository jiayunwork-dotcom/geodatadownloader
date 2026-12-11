import initGdalJs from "gdal3.js";
import { createGdalPaths, GDAL_WASM_URL } from "./gdalPaths";

// `import.meta.env.BASE_URL` is replaced at build time with the `--base`
// value ("/" for the root deploy, "/gdd-preview/" for the preview deploy).
// The two local GDAL files therefore follow the mount point, while the
// oversized WASM binary keeps loading from the external jsDelivr CDN.
const Gdal = initGdalJs({
  paths: createGdalPaths(import.meta.env.BASE_URL, GDAL_WASM_URL),
});

export function getGdalJs() {
  return Gdal;
}
