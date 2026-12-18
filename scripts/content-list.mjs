#!/usr/bin/env node
// game-files-v1: writes app/content-list.json (path + size of every file the setup leaves out).
// build the list from vendor/openVaim-manifest.json if it's there,
// otherwise scan the content folders
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appDir = path.join(root, "app");
const manifestPath = path.join(root, "vendor", "openVaim-manifest.json");
const CONTENT_ROOTS = ["site/aim-maps/", "site/aim-viewmodel/", "native/assets-local/"];

let files;
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  files = manifest.files
    .filter((f) => CONTENT_ROOTS.some((r) => f.path.startsWith(r)) && !f.path.endsWith("/source.json"))
    .map((f) => [f.path, f.size])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
} else {
  const { contentFiles } = await import("./content-roots.mjs");
  files = contentFiles().map(({ rel, full }) => [rel, fs.statSync(full).size]);
}
fs.writeFileSync(path.join(appDir, "content-list.json"), JSON.stringify({ format: 1, files }));
const gb = files.reduce((n, f) => n + f[1], 0) / 1073741824;
console.log(`content-list.json: ${files.length} files, ${gb.toFixed(2)} GB left out of the setup.`);
