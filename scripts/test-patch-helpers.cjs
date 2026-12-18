// manifest helpers game-files.js uses for the first download
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const patch = require("../app/patch-update");
const { releaseSource } = require("../app/update-release-source.cjs");

test("manifest paths cannot escape resources/", () => {
  for (const bad of ["../x", "a/../../x", "C:/x", "/x", "a\\b", "a//b", "con?"]) assert(!patch.safeRelative(bad), bad);
  assert(patch.safeRelative("site/maps/haven.glb"));
});

test("parseManifest accepts a well-formed manifest and rejects tampering", () => {
  const entry = (path) => ({ path, size: 3, sha256: "a".repeat(64), tag: "v1.6.0", part: 1, offset: 0, length: 3, gz: false });
  const good = { format: 2, version: "1.6.0", electron: "44.9.2", files: [entry("app.asar"), entry("site/x.glb")] };
  assert.equal(patch.parseManifest(good, "1.6.0"), good);
  assert.throws(() => patch.parseManifest({ ...good, version: "1.6.1" }, "1.6.0"));
  assert.throws(() => patch.parseManifest({ ...good, files: [entry("site/x.glb")] }, "1.6.0")); // no app.asar
  assert.throws(() => patch.parseManifest({ ...good, files: [entry("app.asar"), entry("../evil")] }, "1.6.0"));
});

test("unpackChecked verifies size and sha256, plain and gzipped", async () => {
  const data = Buffer.from("hello");
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  assert.deepEqual(await patch.unpackChecked(data, { size: data.length, sha256, gz: false }), data);
  assert.equal(await patch.unpackChecked(data, { size: data.length, sha256: "b".repeat(64), gz: false }), null);
  const gz = zlib.gzipSync(data);
  assert.deepEqual(await patch.unpackChecked(gz, { size: data.length, sha256, gz: true }), data);
});

test("groupRanges merges neighbours in one pack only", () => {
  const f = (tag, part, offset, length) => ({ tag, part, offset, length, path: "x" });
  const ranges = patch.groupRanges([f("v1.6.0", 1, 0, 10), f("v1.6.0", 1, 20, 10), f("v1.5.1", 1, 0, 10)]);
  assert.equal(ranges.length, 2);
});

test("downloads only ever point at the fork", () => {
  assert.equal(releaseSource().assets, "https://github.com/izzy586/open-aim/releases/download/");
  assert.equal(releaseSource("unkwsr/open-aim").assets, "https://github.com/izzy586/open-aim/releases/download/");
});
