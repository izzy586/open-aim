// manifest helpers for the first-run download (game-files.js)
// original-fs inside Electron: the normal fs treats app.asar as a folder. (Plain Node in tests has no asar.)
const fs = (() => { try { return require("original-fs"); } catch { return require("node:fs"); } })();
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const MAX_FILES = 200000;
const MERGE_GAP = 1024 * 1024;      // fetch neighbouring files in one request if the gap is small
const MAX_RANGE = 64 * 1024 * 1024; // ...but keep one request's body in memory below this

// download-no-freeze-v1 (17 Dec 2026): unzip, sha256 and write without blocking the main process. Done in one go,
// a 373 MB map pack kept the event loop busy for seconds and Windows showed the window as "Not responding".
const gunzipAsync = require("node:util").promisify(zlib.gunzip);
const yieldTurn = () => new Promise(r => setImmediate(r));
async function sha256Async(buf) {
  const hash = crypto.createHash("sha256");
  for (let i = 0; i < buf.length; i += 8 << 20) { hash.update(buf.subarray(i, i + (8 << 20))); await yieldTurn(); }
  return hash.digest("hex");
}
// The file's bytes if they unpack to the right size and sha256, else null.
async function unpackChecked(raw, f) {
  const data = f.gz ? await gunzipAsync(raw, { maxOutputLength: f.size + 1 }) : raw;
  return data.length === f.size && await sha256Async(data) === f.sha256 ? data : null;
}
async function writeAtomic(target, data) {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target + ".part", data);
  await fs.promises.rename(target + ".part", target);
}

class FallbackError extends Error {} // manifest unusable: the download cannot proceed

function safeRelative(rel) {
  return typeof rel === "string" && rel.length > 0 && rel.length < 400 && !rel.includes("\\") && !rel.includes(":") &&
    !rel.startsWith("/") && rel.split("/").every(p => p && p !== "." && p !== ".." && !/[<>"|?*\x00-\x1f]/.test(p));
}
function parseManifest(data, expectedVersion) {
  const ok = data && (data.format === 1 || data.format === 2) && data.version === expectedVersion && typeof data.electron === "string" &&
    Array.isArray(data.files) && data.files.length > 0 && data.files.length <= MAX_FILES;
  if (!ok) throw new FallbackError("Unsupported update manifest.");
  const seen = new Set();
  for (const f of data.files) {
    if (!safeRelative(f.path) || seen.has(f.path.toLowerCase()) || !/^[a-f0-9]{64}$/.test(f.sha256) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || !/^v\d+\.\d+\.\d+$/.test(f.tag) ||
        !Number.isInteger(f.part) || f.part < 1 || f.part > 50 || !Number.isSafeInteger(f.offset) || f.offset < 0 ||
        !Number.isSafeInteger(f.length) || f.length < 0 || typeof f.gz !== "boolean") throw new FallbackError("Invalid update manifest entry.");
    seen.add(f.path.toLowerCase());
  }
  if (!seen.has("app.asar")) throw new FallbackError("Update manifest has no app.asar.");
  return data;
}

// Merge files that sit close together in the same pack into one ranged request.
function groupRanges(entries) {
  const byPack = new Map();
  for (const f of entries) {
    const key = f.tag + "/" + f.part;
    if (!byPack.has(key)) byPack.set(key, []);
    byPack.get(key).push(f);
  }
  const ranges = [];
  for (const [key, list] of byPack) {
    list.sort((a, b) => a.offset - b.offset);
    let cur = null;
    for (const f of list) {
      if (cur && f.offset - cur.end <= MERGE_GAP && f.offset + f.length - cur.start <= MAX_RANGE) {
        cur.files.push(f); cur.end = Math.max(cur.end, f.offset + f.length);
      } else {
        cur = { key, tag: f.tag, part: f.part, start: f.offset, end: f.offset + f.length, files: [f] };
        ranges.push(cur);
      }
    }
  }
  return ranges;
}

module.exports = { FallbackError, parseManifest, groupRanges, safeRelative, unpackChecked, writeAtomic, sha256Async };
