// flyable-option-removed-v1
// Desktop wrapper for the offline open-aim game.
// Serves the site folder on 127.0.0.1:8000 exactly like aim_offline.py and
// opens http://localhost:8000/aim in a window.
const { app, BrowserWindow, Menu, dialog, ipcMain, screen, session, shell } = require("electron");
const fs = require("fs");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const backups = require("./backups");
const studio = require("./studio-store");

// Test copy: when run from source (every Start Test Game launcher), keep player data and backups in
// test-data/ and use port 8137, separate from the real game.
// upgrade-safety-v1 (14 Nov 2026): an installed build never does this. It must use the same data
// folder (%APPDATA%\AimTrainer) and port (8000) as 1.3.0, or players updating from 1.3.0 would open a
// game with no settings, drills or history (their data would still be there, but unread).
const TEST_ROOT = path.join(__dirname, "..");
if (!app.isPackaged) {
  process.env.AIM_PROFILE = path.join(TEST_ROOT, "test-data");
  process.env.AIM_PORT = "8137";
}

// Testing only: AIM_PROFILE=<folder> keeps all player data and backups in that folder,
// so test runs never touch the real save.
if (process.env.AIM_PROFILE) {
  app.setPath("appData", process.env.AIM_PROFILE);
  app.setPath("userData", path.join(process.env.AIM_PROFILE, "AimTrainer"));
} else {
  // The program is called openVaim now, but players' settings, drills and sign-in stay in the
  // AimTrainer folder they already have (Windows would otherwise give the new name an empty folder).
  app.setPath("userData", path.join(app.getPath("appData"), "AimTrainer"));
}

// The game is served on port 8000 (8137 in this test copy). If another program uses it,
// start the app with --port=<number> (add it to the shortcut's Target) or set AIM_PORT.
// Settings and training history are saved per port.
// From open-aim PR 9 (marker `port-option-v1`).
const DEFAULT_PORT = 8000;
function pickPort() {
  const arg = process.argv.find((a) => a.startsWith("--port="));
  const ok = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 0; };
  // A bad --port falls back to AIM_PORT (8137 here), then 8000.
  return ok(arg && arg.slice("--port=".length)) || ok(process.env.AIM_PORT) || DEFAULT_PORT;
}
const PORT = pickPort();
const HOST = "127.0.0.1";
const ORIGIN = `http://localhost:${PORT}`;
const START_PATH = "/aim";
const SELF_NAME = "__self__"; // used when a URL path is both a file and a folder

// folder-rename-v1 (14 Nov 2026): base/ = the original open-aim website files (bottom layer);
// site/ = our own rebuilt game, whose files replace base/ files at the same URL path (e.g. a weapon
// skin in site/aim-viewmodel/). Packaged: resources/base + resources/site. Dev: base/ one folder up,
// app/site/. (Were site/ and app/mods/ before.)
const ROOT = app.isPackaged ? process.resourcesPath : path.join(__dirname, "..");
const OUT = path.join(ROOT, "base");
const META_FILE = path.join(ROOT, "site_meta.json");
const MODS = app.isPackaged ? path.join(process.resourcesPath, "site") : path.join(__dirname, "site");

// Same extra types aim_offline.py registers, plus the common ones Python's
// mimetypes module knows.
const MIME = {
  ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
  ".ktx2": "image/ktx2", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
  ".webmanifest": "application/manifest+json", ".html": "text/html", ".htm": "text/html",
  ".css": "text/css", ".json": "application/json", ".txt": "text/plain", ".xml": "text/xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml",
  ".ico": "image/vnd.microsoft.icon", ".ogg": "audio/ogg", ".mp3": "audio/mpeg",
  ".wav": "audio/x-wav", ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".bin": "application/octet-stream",
};


// The site's ad loader pulls live ads from an ad network when online. Requests
// outside the local server are blocked, and the empty ad slots are hidden,
// as are the author's contact credit (top-bar Help popup, in-game corner panel).
const HIDE_CSS = `
  .aim-ad-dock, .aim-ad-label, .aim-result-ad, .al-wk-ad-card, .map-ad-anchor,
  body > iframe.map-ad-unit, body > iframe.aim-ad-direct-banner,
  aside.aim-game-credit, details.contact-credit { display: none !important; }
`;

// Restyled in-game menus (compact cards instead of full-screen text).
const UI_CSS = fs.readFileSync(path.join(__dirname, "ui.css"), "utf-8");
// Esports broadcast look for the whole app (lobby, results, HUD, menus, studio).
// match-lobby-v1: VALORANT Training as one screen (match-lobby.js / match-lobby.css).
const THEME_CSS = ["theme-esports.css", "match-lobby.css", "playlist.css", "movement-hud.css"].map((f) => fs.readFileSync(path.join(__dirname, f), "utf-8")).join("\n");
const drillPlan = require("./drill-plan"); // drill-plan-v1: bot spots for the lobby's drill map
const drill3d = require("./drill-3d"); // workshop-3d-v1: 3D card pictures in the Community Workshop
const DRILL_3D_DIR = () => path.join(app.getPath("userData"), "drill-3d");
// workshop-download-v1 (3 Dec 2026): Community Workshop drills the player downloaded. Each is <userData>/workshop-downloads/
// <code>.json = { item, scene }. They are listed in VALORANT Training (lobby map "My scenarios"), so playlists can use them,
// and their scene is served from disk: playing one costs no workshop read.
const DOWNLOAD_DIR = () => path.join(app.getPath("userData"), "workshop-downloads");
let nativeRoundApi = null; // run-replay-v1: native-round.js register() result (run files, Watch)
let downloadedDrills = null; // Map code -> { item, scene, downloaded: true }
function downloads() {
  if (downloadedDrills) return downloadedDrills;
  downloadedDrills = new Map();
  let files = [];
  try { files = fs.readdirSync(DOWNLOAD_DIR()); } catch {}
  for (const f of files) {
    if (!/^[a-f0-9]{16}\.json$/.test(f)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(DOWNLOAD_DIR(), f), "utf-8"));
      if (d && d.item && d.scene && d.item.shareCode === f.slice(0, 16)) downloadedDrills.set(d.item.shareCode, { item: d.item, scene: d.scene, at: d.at || 0, downloaded: true });
    } catch {}
  }
  return downloadedDrills;
}
const downloadedList = () => [...downloads().values()].sort((a, b) => b.at - a.at);
const MATCH_LOBBY_JS = fs.readFileSync(path.join(__dirname, "match-lobby.js"), "utf-8");
// playlist-v1 (3 Dec 2026): Playlists in the lobby, drills played back to back (playlist.js / playlist.css).
const PLAYLIST_JS = fs.readFileSync(path.join(__dirname, "playlist.js"), "utf-8");
// workshop-layout-v1 (3 Dec 2026): Community Workshop as "featured + shelves" (workshop-layout.js / .css).
// Offline only: hides sign-in, leaderboards, cloud sync and the site's play counts.
const OFFLINE_CSS = fs.readFileSync(path.join(__dirname, "offline.css"), "utf-8");
// Moves the lobby sidebar (Quick start, Favorites, Creator, Manual) into the top bar.
const LOBBY_BAR_JS = fs.readFileSync(path.join(__dirname, "lobby-bar.js"), "utf-8");
const FRAME_METER_JS = fs.readFileSync(path.join(__dirname, "frame-meter.js"), "utf-8");
// In-game agent picker (N): Jett or Neon, restarts the round with the pick.
const AGENT_PICKER_JS = fs.readFileSync(path.join(__dirname, "agent-picker.js"), "utf-8");
// Settings › General › Mouse: "2x zoom (toggle scope)" choice (second click or 2x key only).
const SCOPE_ZOOM_SETTING_JS = fs.readFileSync(path.join(__dirname, "scope-zoom-setting.js"), "utf-8");
const NATIVE_VIDEO_SETTING_JS = fs.readFileSync(path.join(__dirname, "native-video-setting.js"), "utf-8"); // native-video-v1
const AUTO_EQUIP_SETTING_JS = fs.readFileSync(path.join(__dirname, "auto-equip-setting.js"), "utf-8"); // auto-equip-v1
const AUDIO_MIX_JS = fs.readFileSync(path.join(__dirname, "audio-mix.js"), "utf-8"); // audio-mix-v1
const DISCORD_STATUS_SETTING_JS = fs.readFileSync(path.join(__dirname, "discord-status-setting.js"), "utf-8"); // discord-status-v1
// Detailed recording wraps every GPU draw and times every tick; enable only for diagnosis.
const FRAME_LOG_ENABLED = process.env.AIM_FRAME_LOG === "1";
const FRAME_LOG_JS = FRAME_LOG_ENABLED ? fs.readFileSync(path.join(__dirname, "frame-log.js"), "utf-8") : "";
// Startup screen over the half-loaded lobby until its training list is in.
const STARTUP_SCREEN_JS = fs.readFileSync(path.join(__dirname, "startup-screen.js"), "utf-8");
// Shared page watcher for the UI scripts below; sleeps while the mouse is locked in a round.
const PAGE_WATCH_JS = fs.readFileSync(path.join(__dirname, "page-watch.js"), "utf-8");
// Keep lobby wheel input native so Chromium can scroll without a JavaScript frame loop.
const VIDEO_SETTINGS_JS = fs.readFileSync(path.join(__dirname, "video-settings.js"), "utf-8");
const NATIVE_ROUND_UI_JS = fs.readFileSync(path.join(__dirname, "native-round-ui.js"), "utf-8"); // native-round-v1
// Interface: Performance / Enhanced (Settings > Video > Smoothness).
const INTERFACE_MODE_JS = fs.readFileSync(path.join(__dirname, "interface-mode.js"), "utf-8");
// exit-button-v1: X in the top-right corner of the lobby that closes the app (open-aim PR 11 by s-bawaskar, + confirm).
const EXIT_BUTTON_JS = fs.readFileSync(path.join(__dirname, "exit-button.js"), "utf-8");
// Backups and sensitivity panels opened from the top bar.
const SNIPER_SCOPES_JS = fs.readFileSync(path.join(__dirname,"sniper-scopes.js"),"utf-8");
// has-classes-v1: classes the theme reads in place of costly :has() checks (smooth mouse on slow CPUs).
const HAS_CLASSES_JS = fs.readFileSync(path.join(__dirname, "has-classes.js"), "utf-8");
const FAN_AUDIO_JS = fs.readFileSync(path.join(__dirname,"fan-audio.js"),"utf-8");
const ADVANCED_TRACERS_JS = fs.readFileSync(path.join(__dirname, "advanced-tracers.js"), "utf-8");
const LOCAL_CUSTOMIZATION_JS = fs.readFileSync(path.join(__dirname, "local-customization.js"), "utf-8");
// Hit sound: Porphyr or the player's own file; Settings > Audio cards (hit-sound.js).
const HIT_SOUND_JS = fs.readFileSync(path.join(__dirname, "hit-sound.js"), "utf-8");
// Pre-aim aids: Angle marks + Height gauge, drawn from the order overlay (angle-aids.js).
const ANGLE_AIDS_JS = fs.readFileSync(path.join(__dirname, "angle-aids.js"), "utf-8");
// Collection: lobby tab for weapon skins, pre-rendered pictures in site/aim-ui/collection (collection.js).
const COLLECTION_JS = fs.readFileSync(path.join(__dirname, "collection.js"), "utf-8");
// Target Workshop tab, rebuilt (target-workshop.js; the lobby hands it the tab via aim-target-workshop-rebuild).
const TARGET_WORKSHOP_JS = fs.readFileSync(path.join(__dirname, "target-workshop.js"), "utf-8");
// enemy-rank-v1: rank badge + arrows on the lobby drill cards (enemy-rank-cards.js).
const ENEMY_RANK_CARDS_JS = fs.readFileSync(path.join(__dirname, "enemy-rank-cards.js"), "utf-8");
// buddy-collection-v1 (unkwsr/open-aim PR 50, rank buddies only, 16 Dec 2026): lobby "Buddies" tab to pick
// a gun buddy per weapon (buddy-collection.js) with a 3D preview (site/aim-viewmodel/buddy-preview.mjs).
// Equip saves "es-gun-buddy-<weapon>"; the web 3D reads it in gun-buddy.mjs, the native engine via host settings.
const BUDDY_COLLECTION_JS = fs.readFileSync(path.join(__dirname, "buddy-collection.js"), "utf-8");
// aim-rush-bots-v1: BOTS < n > row under the rank badge on the Aim Rush Layout 1 / 2 cards (aim-rush-bots-ui.js).
const AIM_RUSH_BOTS_JS = fs.readFileSync(path.join(__dirname, "aim-rush-bots-ui.js"), "utf-8");
const PLAYER_TOOLS_JS = fs.readFileSync(path.join(__dirname, "player-tools.js"), "utf-8");

// The Studio (studio/ folder, served at /studio/) replaces the site's own scenario editor:
// /aim/studio redirects there. studio-launch.js lets the Studio start a drill in the lobby.
const STUDIO_DIR = path.join(__dirname, "studio");
const STUDIO_PATH = "/studio/";
const STUDIO_LAUNCH_JS = fs.readFileSync(path.join(__dirname, "studio-launch.js"), "utf-8");
// From release 1.3.0 (14 Nov 2026): VALORANT settings import and the in-app updater (GitHub releases).
const VALORANT_IMPORT_JS = ["valorant-import.js", "valorant-import-ui.js"]
  .map(name => fs.readFileSync(path.join(__dirname, name), "utf-8")).join("\n");
const VALORANT_IMPORT_CSS = fs.readFileSync(path.join(__dirname, "valorant-import.css"), "utf-8");

// Shooting error graph (shooting-error.js). The game's frame loop is served with one extra
// call that hands every shot (its total spread and the spray part) to the graph.
const SHOT_GRAPH_JS = fs.readFileSync(path.join(__dirname, "shooting-error.js"), "utf-8");
// PR #33 (blackflagz): optional Movement & Deadzone HUD + Map color grade (Settings > Video > Stats; off/stock by default).
const MOVEMENT_HUD_JS = fs.readFileSync(path.join(__dirname, "movement-hud.js"), "utf-8");
// App name: "openVaim" in the lobby's top-left and the window title (brand-name.js).
const BRAND_NAME_JS = fs.readFileSync(path.join(__dirname, "brand-name.js"), "utf-8");
// Settings > Language tab (language.js). The translation itself: app/i18n/<code>.json maps the
// game's English lines to that language, and i18n/runtime.js swaps them in on the page. Game
// pages load both at the top of their <head> (LANG_HEAD), before the game starts.
const LANGUAGE_JS = fs.readFileSync(path.join(__dirname, "language.js"), "utf-8");
const LANG_CODES = ["en", "ko", "ja", "zh", "ru", "pt-BR"];
const LANG_PACK = "/_aim_lang/";
const LANG_DIR = path.join(__dirname, "i18n");
const LANG_RUNTIME = fs.readFileSync(path.join(LANG_DIR, "runtime.js"), "utf-8");
const langStrings = new Map();
function stringsFor(code) {
  if (!langStrings.has(code)) {
    let strings = {};
    try { strings = JSON.parse(fs.readFileSync(path.join(LANG_DIR, `${code}.json`), "utf-8")); }
    catch (err) { console.log(`LANGUAGE ${code}: ${err.message}`); }
    langStrings.set(code, strings);
  }
  return langStrings.get(code);
}
const langScripts = new Map();
// css-text-v1 (12 Dec 2026): the stylesheets' own English lines (content: "Score") travel in the pack, since
// insertCSS sheets are not in document.styleSheets, where the translator looks (i18n/css-content.cjs).
const { cssContentRules } = require("./i18n/css-content.cjs");
let langCss = null;
const langCssRules = () => langCss ??= [HIDE_CSS, UI_CSS, THEME_CSS, OFFLINE_CSS, VALORANT_IMPORT_CSS]
  .map(cssContentRules).filter(Boolean).join("\n");
function langScript(code) {
  if (!langScripts.has(code)) {
    let stockDrills;
    if (code === "ru") {
      // The shipped target tasks are in the original site files, not training-set.json.
      let targets = [];
      try { targets = JSON.parse(fs.readFileSync(resolve(WORKSHOP_LIST)[1], "utf-8")).data || []; } catch {}
      stockDrills = Object.fromEntries([...targets, ...trainingSet.items].map(item => [item.shareCode, item.name]));
    }
    const pack = JSON.stringify({ code, strings: stringsFor(code), stockDrills, css: langCssRules() }).replace(/</g, "\\u003c");
    langScripts.set(code, Buffer.from(`window.__aimLangPack = ${pack};\n${LANG_RUNTIME}`, "utf-8"));
  }
  return langScripts.get(code);
}
// The bundled game uses the same round UI for stock and player-authored scenes. Keep the
// author's title there even if it happens to be an exact dictionary key, such as "Tracking".
const RUN_VIEW_FILE = "/next/js/Hwnlm6zD.js";
function markSceneTitles(source) {
  for (const [tag, props, title, brief] of [
    ["div", "Kl", "cf['value']['name']", "cf['value']"],
    ["h1", "null", "cf['value']['name']", "cf['value']"],
    ["h2", "null", "cA['value']", "cd['value']"],
  ]) {
    const attrs = `{...${props},'data-aim-no-translate':window.__aimLang?.sceneTitleAttr?.(${brief})}`;
    source = source.replace(`bz('${tag}',${props},bC(${title}),0x1)`,
      `bz('${tag}',${attrs},bC(${title}),0x9,['data-aim-no-translate'])`);
  }
  return source;
}
// Electron's insertCSS styles aren't exposed through document.styleSheets, so translate their
// literal pseudo-element labels before injecting the theme. Selectors and media rules stay intact.
let russianTheme;
function themeFor(code) {
  if (code !== "ru") return THEME_CSS;
  const strings = stringsFor(code);
  return russianTheme ??= THEME_CSS.replace(/(\bcontent:\s*)"([^"\\\r\n]+)"/g, (rule, prefix, label) => {
    const text = label.trim();
    return Object.hasOwn(strings, text) ? prefix + JSON.stringify(label.replace(text, () => strings[text])) : rule;
  });
}
const LANG_HEAD = `<script>(() => { let c = "en";
try { const saved = localStorage.getItem("aim-ui-lang"); if (${JSON.stringify(LANG_CODES)}.includes(saved)) c = saved; } catch {}
document.documentElement.lang = c === "zh" ? "zh-CN" : c;
if (c !== "en") document.write('<script src="${LANG_PACK}' + c + '.js"><\\/script>');
else window.__aimLang = { ready: true, code: "en", t: s => s, protect() {} }; })();</script>`;
// One executeJavaScript call avoids Electron registering a did-stop-loading
// listener for each UI script while the page is still loading.
const UI_SCRIPTS = [
  ["PAGE WATCH", PAGE_WATCH_JS],
  ["HAS CLASSES", HAS_CLASSES_JS],
  ["AUDIO MIX", AUDIO_MIX_JS],
  ["LANGUAGE", LANGUAGE_JS],
  ["SNIPER SCOPES", SNIPER_SCOPES_JS],
  ["FAN AUDIO", FAN_AUDIO_JS],
  ["ADVANCED TRACERS", ADVANCED_TRACERS_JS],
  ["LOCAL CUSTOMIZATION", LOCAL_CUSTOMIZATION_JS],
  ["HIT SOUND", HIT_SOUND_JS],
  ["ANGLE AIDS", ANGLE_AIDS_JS],
  ["PLAYER TOOLS", PLAYER_TOOLS_JS],
  ["INTERFACE MODE", INTERFACE_MODE_JS],
  ["EXIT BUTTON", EXIT_BUTTON_JS],
  // Normal gameplay skips recording; the diagnostic launcher sets AIM_FRAME_LOG=1.
  ...(FRAME_LOG_ENABLED ? [["FRAME LOG", FRAME_LOG_JS]] : []),
  ["FRAME METER", FRAME_METER_JS],
  // release-no-dev-tools-v1: the detailed recorder (Ctrl+Shift+P/R/C/L, automatic per-frame logs on disk) is a
  // test tool; installed builds leave it out.
  ...(app.isPackaged ? [] : [["DETAILED PERFORMANCE", "import('/local/performance-meter.mjs').catch(error => console.error('Performance meter:', error));"]]),
  ["VIDEO SETTINGS", VIDEO_SETTINGS_JS],
  ["LOBBY BAR", LOBBY_BAR_JS],
  ["COLLECTION", COLLECTION_JS],
  ["TARGET WORKSHOP", TARGET_WORKSHOP_JS],
  ["ENEMY RANK CARDS", ENEMY_RANK_CARDS_JS],
  ["BUDDY COLLECTION", BUDDY_COLLECTION_JS],
  ["AIM RUSH BOTS", AIM_RUSH_BOTS_JS],
  ["MATCH LOBBY", MATCH_LOBBY_JS],
  ["NATIVE ROUND", NATIVE_ROUND_UI_JS],
  ["PLAYLIST", PLAYLIST_JS],
  ["AGENT PICKER", AGENT_PICKER_JS],
  ["SCOPE ZOOM SETTING", SCOPE_ZOOM_SETTING_JS],
  ["NATIVE VIDEO SETTING", NATIVE_VIDEO_SETTING_JS],
  ["AUTO EQUIP SETTING", AUTO_EQUIP_SETTING_JS],
  ["DISCORD STATUS SETTING", DISCORD_STATUS_SETTING_JS],
  ["STUDIO LAUNCH", STUDIO_LAUNCH_JS],
  ["SHOT GRAPH", SHOT_GRAPH_JS],
  ["MOVEMENT HUD", MOVEMENT_HUD_JS],
  ["VALORANT IMPORT", VALORANT_IMPORT_JS],
  ["BRAND NAME", BRAND_NAME_JS],
];
// The startup screen goes in on its own, straight away (see createWindow).
// Test copy: with the recorder on, each script runs under its own name so the slow-frame
// logs say which one a stall came from. Normal gameplay uses the plain form.
const uiScriptRun = (name, source) => {
  const body = !FRAME_LOG_ENABLED
    ? source
    : `(0, eval)(${JSON.stringify(`${source}\n//# sourceURL=aim-ui/${name.toLowerCase().replace(/ /g, "-")}.js`)});`;
  return `try {\n${body}\n} catch (err) { console.error(${JSON.stringify(name)} + ":", err); }`;
};
const STARTUP_SCREEN_RUN = uiScriptRun("STARTUP SCREEN", STARTUP_SCREEN_JS);
const UI_SCRIPT_BATCH = UI_SCRIPTS.map(([name, source]) => uiScriptRun(name, source)).join("\n");
// The lobby page opened in a normal browser (http://localhost:8137/aim) gets the same look and UI
// scripts as the game window, built into the page, so it shows the red openVaim UI instead of the
// site's own green one. The game window is left alone (it adds these itself, see createWindow);
// it is recognised by "Electron" in its user agent. Desktop-only features still need the game window.
const noCloseTag = (text, tag) => text.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);
const BROWSER_HEAD = `<style id="aim-browser-theme">${noCloseTag([HIDE_CSS, UI_CSS, THEME_CSS, OFFLINE_CSS].join("\n"), "style")}</style>`;
const BROWSER_BODY = `<script>${noCloseTag(STARTUP_SCREEN_RUN, "script")}</script><script>${noCloseTag(UI_SCRIPT_BATCH, "script")}</script>`;
function themedForBrowser(html) {
  let out = html.replace(/<\/head>/i, (m) => BROWSER_HEAD + m); // function: no $ patterns
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, (m) => BROWSER_BODY + m) : out + BROWSER_BODY;
  return out;
}
const SHOT_LOOP_FILE = "/next/js/OkAdunfX.js";
const SHOT_LOOP_FROM = 'xe.kind==="shot"&&(Kt.push(xe.tick*ve)';
const SHOT_LOOP_TO = 'xe.kind==="shot"&&(window.__aimShot?.(xe),Kt.push(xe.tick*ve)';

// The runtime translator (dictionary wrapper) was retired in batch 111 (6 Nov 2026): every served screen is direct
// English in code and data; see previews/direct-english/batch-111-translator-retire/README.md.
const ALWAYS_ALLOWED = new Set(["devtools:", "data:", "blob:", "about:", "chrome-extension:", "chrome:"]);

// Extra scenarios (training-set.json, built by tools/make_training_set.py) are added to
// the official training list and their scene files are served like the official ones,
// so they show up in the lobby with results and training history.
const WORKSHOP_LIST = "/prod-api/api/v1/public/val/aimlab/workshop";
const SCENE_PREFIX = "/prod-api/api/v1/public/val/aimlab/scenes/";
const COMMUNITY_ITEMS = "/prod-api/api/v1/public/val/aimlab/pw/items";
// no workshop service in this build, catalog routes just answer empty
let reviewPreview = null;
let trainingSet = { items: [], scenes: {} };
// drill-rename-v1: lobby rename only where the scenario sources are (this unpacked copy, never a packed release).
const RENAME_DIR = !app.isPackaged && fs.existsSync(path.join(__dirname, "..", "scenarios")) ? path.join(__dirname, "..", "scenarios") : null;
try {
  trainingSet = JSON.parse(fs.readFileSync(path.join(__dirname, "training-set.json"), "utf-8"));
} catch {}

// creator-lobby-split-v1 (user, 14 Nov 2026): Creator edits no longer change the VALORANT Training drills (the
// studio-autoexport-v1 save hook is gone). To bring Creator changes over on purpose:
// node tools/export-studio-drills.mjs (ONLY=<Creator codes>) then node scripts/build-scenarios.mjs.
// Lobby edits in this unpacked copy (rank pick, rename) are written into scenarios/ and rebuilt one after another.
const lobbyCodeOf = (code) => crypto.createHash("sha256").update(`creator-to-lobby:${code}`).digest("hex").slice(0, 16);
let creatorExports = Promise.resolve();
// drill-names-v1: a player's own names for VALORANT Training drills (lobby card rename in a released game).
const DRILL_NAMES_FILE = () => path.join(app.getPath("userData"), "drill-names.json");
let drillNames = {};
try { drillNames = JSON.parse(fs.readFileSync(DRILL_NAMES_FILE(), "utf-8")) || {}; } catch {}
const drillName = (item) => (item && drillNames[item.shareCode]) || (item && item.name) || "";
function runNodeTool(args, env) {
  return new Promise((resolve, reject) => {
    const child = require("child_process").spawn("node", args, { cwd: path.join(__dirname, ".."), env: { ...process.env, ...env }, windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error((err || out).trim().slice(-600)))));
  });
}
async function rebuildTrainingSet() {
  await runNodeTool(["scripts/build-scenarios.mjs"]);
  trainingSet = JSON.parse(fs.readFileSync(path.join(__dirname, "training-set.json"), "utf-8"));
}
// The scenarios/ file of a VALORANT Training drill: { file, text, data } or null.
function scenarioFile(code) {
  if (!RENAME_DIR) return null;
  for (const f of fs.readdirSync(RENAME_DIR).filter((f) => f.endsWith(".json"))) {
    const text = fs.readFileSync(path.join(RENAME_DIR, f), "utf-8").replace(/^﻿/, "");
    if (!text.includes(code)) continue;
    try { const data = JSON.parse(text); if (data && data.item && data.item.shareCode === code) return { file: f, text, data }; } catch {}
  }
  return null;
}
// rank-default-v1: in this unpacked copy a rank picked on a VALORANT Training card is written into the drill, so it
// is that drill's rank for every player after a release (not just a pick on this PC). A drill exported from the
// Creator gets it in its Creator drill (every bot's "Shoots back") and is exported again; any other drill gets the
// rank's shooting written into its scenarios/ file. Records: the scene changes, so it starts a new record line.
async function setDefaultRank(code, rank) {
  const hit = scenarioFile(code);
  if (!hit || !hit.data.scene || hit.data.scene.doc === undefined) throw new Error("Scenario file not found.");
  const sc = hit.data.scene, asText = typeof sc.doc === "string";
  const next = enemyRank.applyRank(asText ? JSON.parse(sc.doc) : sc.doc, rank);
  sc.doc = asText ? JSON.stringify(next) : next;
  const indent = (/\n( +|\t)"/.exec(hit.text) || [, ""])[1];
  fs.writeFileSync(path.join(RENAME_DIR, hit.file), JSON.stringify(hit.data, null, indent) + (hit.text.endsWith("\n") ? "\n" : ""));
  await rebuildTrainingSet();
}

const REMOVED_SCRIPTS = new Set([
  "/_assets/r20261021-1/js/account.js",
  "/_assets/r20261021-1/js/performance-access.js",
  "/_assets/r20261021-1/js/performance-diagnostics-ui.mjs",
  "/_assets/r20261021-1/js/diagnostic-delivery.mjs",
]);

// Stylesheets of removed parts (the account / payment panels), served empty.
const REMOVED_STYLES = new Set([
  "/_assets/r20261021-1/css/account.css",
]);

// enemy-rank-v1: the enemy rank picked on each lobby drill card (enemy-rank.js), { shareCode: rank }.
const enemyRank = require("./enemy-rank.js");
// creator-to-lobby-v1: lobby drills made from Creator drills get new agents, guns and crouching on every start.
const drillShuffle = require("./drill-shuffle.js");
const ENEMY_RANK_FILE = path.join(app.getPath("userData"), "enemy-ranks.json");
let enemyRanks = {};
try { enemyRanks = JSON.parse(fs.readFileSync(ENEMY_RANK_FILE, "utf-8")) || {}; } catch {}
function saveEnemyRanks() {
  try { fs.writeFileSync(ENEMY_RANK_FILE, JSON.stringify(enemyRanks)); } catch (err) { console.log(`ENEMY RANK: ${err}`); }
}

// aim-rush-bots-v1: bot count picked on the Aim Rush cards (aim-rush-room.js), { shareCode: { bots } }.
const aimRushRoom = require("./aim-rush-room.js");
const drillTweaks = require("./drill-tweaks.js"); // drill-tweaks-v1: round length + headshots only, per drill
// score-gate-v1 (16 Dec 2026, user: changed drills must never reach the Workshop leaderboard): what was changed in
// a drill when the game last asked for it (enemy rank, round length, headshots only, tracking speed/distance/movement,
// AIR TRACKING bots). The same scene address serves the Workshop page and My scenarios / playlists, so a pick made in
// the lobby also changes a round started from the Workshop page. aim:workshop:submitScore refuses those rounds.
const servedChanges = new Map(); // code -> [reason, ...]
// score-gate-v2 (16 Dec 2026): a downloaded drill is served from its file in workshop-downloads/ - also to rounds
// started on the Workshop page - and that file can be edited. code -> the scene served from it; a score is only
// sent when it still matches the published drill (published scenes never change).
const servedCopies = new Map();
const stableJson = (value) => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
// drill-locks-v1 (16 Dec 2026): the agent a served drill locks (rules.lockAgent), code -> agent id.
const servedLocks = new Map();
function lockOf(scene) {
  try { const doc = typeof scene?.doc === "string" ? JSON.parse(scene.doc) : scene?.doc; return typeof doc?.rules?.lockAgent === "string" ? doc.rules.lockAgent : null; } catch { return null; }
}
function drillChanges(code, scene) {
  const out = [];
  const info = scene ? enemyRank.info(scene, enemyRanks[code]) : null;
  if (enemyRanks[code] && (!info || !info.eligible || info.rank !== info.made)) out.push("enemy rank was changed");
  const t = drillTweaks.clean(drillTweakPicks[code]);
  if (t.seconds) out.push("round length was changed");
  if (t.heads) out.push("headshots only is on");
  if (t.trBots || t.trSpeed || t.trDist || t.trMove) out.push("tracking settings were changed");
  return out;
}
const DRILL_TWEAKS_FILE = path.join(app.getPath("userData"), "drill-tweaks.json");
let drillTweakPicks = {};
try { drillTweakPicks = JSON.parse(fs.readFileSync(DRILL_TWEAKS_FILE, "utf-8")) || {}; } catch {}
const AIM_RUSH_ROOM_FILE = path.join(app.getPath("userData"), "aim-rush-room.json");
let aimRushPicks = {};
try { aimRushPicks = JSON.parse(fs.readFileSync(AIM_RUSH_ROOM_FILE, "utf-8")) || {}; } catch {}

function sendJson(req, res, value) {
  const body = Buffer.from(JSON.stringify(value), "utf-8");
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length, "Cache-Control": "no-cache" });
  res.end(req.method === "HEAD" ? undefined : body);
}

// Single instance only: a second launch just focuses the first window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Desktop shell settings saved on this PC (Discord status). video-rows-v1 (15 Dec 2026): the VSync (desktop) row is
// gone (it only changed how the menus are drawn, never native rounds); VSync is always off, old saves are ignored.
const SHELL_FILE = path.join(app.getPath("userData"), "shell-settings.json");
let shellSettings = {};
try {
  shellSettings = { ...shellSettings, ...JSON.parse(fs.readFileSync(SHELL_FILE, "utf-8")) };
} catch {}
const VSYNC = false;
// discord-status-v1 (discord-status.js): Discord status, off by default here.
const discordStatus = require("./discord-status");
const discordStatusOn = () => shellSettings.discordStatus === true;
ipcMain.on("aim:discord:get", (event) => { event.returnValue = discordStatusOn(); });
ipcMain.on("aim:discord:set", (_event, on) => {
  shellSettings.discordStatus = on === true;
  try { fs.writeFileSync(SHELL_FILE, JSON.stringify(shellSettings, null, 2)); } catch (err) { console.log(`SHELL SETTINGS: ${err}`); }
  discordStatus.setEnabled(discordStatusOn());
});

// display-mode-v1 (15 Dec 2026): Settings > Video > Display mode. 0 Fullscreen, 1 Windowed fullscreen, 2 Windowed.
// The menu window is fullscreen for 0/1 and a normal maximized window for 2; native rounds read the same choice
// from aim-native-video-v1 "display" (exclusive fullscreen for 0, the menu window's area for 2).
const displayMode = () => [0, 1, 2].includes(shellSettings.displayMode) ? shellSettings.displayMode : 1;
function applyDisplayMode(win) {
  if (!win || win.isDestroyed()) return;
  if (displayMode() === 2) {
    if (win.isFullScreen()) win.setFullScreen(false);
    if (!win.isMaximized()) win.maximize();
  } else if (!win.isFullScreen()) {
    win.setFullScreen(true);
  }
}
ipcMain.on("aim:display:get", (event) => { event.returnValue = displayMode(); });
ipcMain.on("aim:display:set", (event, mode) => {
  if (![0, 1, 2].includes(mode) || mode === displayMode()) return;
  shellSettings.displayMode = mode;
  try { fs.writeFileSync(SHELL_FILE, JSON.stringify(shellSettings, null, 2)); } catch (err) { console.log(`SHELL SETTINGS: ${err}`); }
  applyDisplayMode(BrowserWindow.fromWebContents(event.sender));
});

// Performance: no vsync, discrete GPU, no throttling. Measured on a 240 Hz
// display: vsync off renders at the full refresh rate (240 FPS), while adding
// "disable-frame-rate-limit" drops this Chromium back to a fixed 60 FPS.
// Above the refresh rate, the game's own "Unlimited" frame mode takes over.
if (!VSYNC) app.commandLine.appendSwitch("disable-gpu-vsync");
app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
// Compiled GPU shaders are kept on disk between launches; Chromium's default
// (~6 MB) is too small for all maps, so shaders were evicted and recompiled,
// freezing the first round of a map for 0.3-0.4 s.
app.commandLine.appendSwitch("gpu-disk-cache-size-kb", String(256 * 1024));
app.commandLine.appendSwitch("gpu-program-cache-size-kb", String(128 * 1024));
// Keep the UI animations even when Windows "Animation effects" is off: the game hides
// its end-of-round verdict splash with an animation, and the theme's motion needs it.
app.commandLine.appendSwitch("force-prefers-no-reduced-motion");

let meta = {};
let mainWindow = null;

// path-guard-v1 (14 Nov 2026): Windows also splits paths on "\" and accepts "C:" drive parts, so a
// request like "/%5C..%5C..%5CWindows%5Cwin.ini" used to reach any file on the PC. Split on both
// separators, drop drive-like parts, and refuse any result that is not inside the site folder.
// safeJoin returns a path inside root, or null. Used by every route that maps a URL to a file.
function safeJoin(root, urlPath, fallback = "index.html") {
  const base = path.resolve(root);
  let p = String(urlPath);
  if (p.includes("\0")) return null;
  if (p.endsWith("/") || p.endsWith("\\")) p += fallback;
  const parts = p.split(/[\\/]+/).filter((x) => x !== "" && x !== "." && x !== ".." && !x.includes(":"));
  if (!parts.length && !fallback) return null;
  const full = path.resolve(base, ...(parts.length ? parts : [fallback]));
  return full.startsWith(base + path.sep) ? full : null;
}
const MISSING_FILE = path.join(OUT, "\0missing"); // isFile() is false for it, so the request gets a 404
function diskPath(urlPath) {
  return safeJoin(OUT, decode(urlPath)) || MISSING_FILE;
}

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function resolve(reqUrl) {
  const urlPath = decode(new URL(reqUrl, ORIGIN).pathname);
  const p = diskPath(urlPath);
  if (isDir(p)) {
    for (const name of [SELF_NAME, "index.html"]) {
      if (isFile(path.join(p, name))) return [urlPath, path.join(p, name)];
    }
    return [urlPath, null];
  }
  return [urlPath, isFile(p) ? p : null];
}

// pw-favorites-lookup-v1: Favorites > Community Workshop asks for the saved drills with one POST of their
// codes. Every other POST is an online feature that doesn't exist offline (404 below); this one is
// answered from the approved community drills, like the /batch/ address of COMMUNITY_ITEMS.
const COMMUNITY_LOOKUP = "/prod-api/api/v1/val/aimlab/pw/items/lookup";
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolveBody) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { req.destroy(); resolveBody(null); return; }
      chunks.push(chunk);
    });
    req.on("end", () => { try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf-8"))); } catch { resolveBody(null); } });
    req.on("error", () => resolveBody(null));
  });
}

// iso-record-v1 (29 Nov 2026): the "ISO ULT — Play as Iso" card records every duel you play (app/site/local/
// iso-run-recorder.mjs) and saves it here, one JSON per run, in <userData>/iso-ult-runs/<day>/. Packed into the
// Kill Contract card's Iso bot by tools/iso-ult/pack-runs.mjs.
const ISO_RUN_POST = "/api/local/iso-ult-run";
const VM_POSE_POST = "/api/local/vm-pose"; // vm-pose-recorder-v1: Ctrl+Shift+P pose dumps -> test-data/vm-pose
const RAZE_RUN_POST = "/api/local/raze-run";
const RAZE_RUN_DIR = () => path.join(app.getPath("userData"), "raze-runs");
// raze-kit-v1: one JSON per recorded Raze run (app/site/local/raze-kit.mjs stepRazeRecord), for the Raze bot.
function razeRunValid(b) {
  if (!b || b.v !== 1 || b.hz !== 64 || b.row !== 7 || !Array.isArray(b.f) || b.f.length < 14 || b.f.length > 7 * 64 * 31 || b.f.length % 7) return false;
  if (!/^[LR][1-4]$/.test(b.wall) || !Number.isFinite(b.seconds) || !Array.isArray(b.events) || b.events.length > 40) return false;
  return b.f.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 1000);
}
const ISO_RUN_DIR = () => path.join(app.getPath("userData"), "iso-ult-runs");
function isoRunValid(b) {
  if (!b || b.v !== 1 || b.hz !== 30 || !Array.isArray(b.f) || b.f.length < 12 || b.f.length > 6 * 30 * 15 || b.f.length % 6) return false;
  if (!["win", "loss", "timeout"].includes(b.result) || !Number.isFinite(b.at) || !Number.isFinite(b.dropAt)) return false;
  return b.f.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 100);
}
function isoRunCount() {
  let n = 0;
  try { for (const day of fs.readdirSync(ISO_RUN_DIR())) try { n += fs.readdirSync(path.join(ISO_RUN_DIR(), day)).filter((f) => f.endsWith(".json")).length; } catch {} } catch {}
  return n;
}

async function handle(req, res) {
  const lookupPost = req.method === "POST" && decode(new URL(req.url, ORIGIN).pathname) === COMMUNITY_LOOKUP;
  const isoRunPost = !app.isPackaged && req.method === "POST" && decode(new URL(req.url, ORIGIN).pathname) === ISO_RUN_POST;
  const razeRunPost = !app.isPackaged && req.method === "POST" && decode(new URL(req.url, ORIGIN).pathname) === RAZE_RUN_POST;
  const vmPosePost = !app.isPackaged && req.method === "POST" && decode(new URL(req.url, ORIGIN).pathname) === VM_POSE_POST;
  if (req.method !== "GET" && req.method !== "HEAD" && !lookupPost && !isoRunPost && !razeRunPost && !vmPosePost) {
    // Online features (scores, accounts) don't exist offline.
    res.writeHead(404).end();
    return;
  }
  // Only this machine's own addresses. A web page that points another host name at
  // 127.0.0.1 (DNS rebinding) could otherwise read the player's drills through this server.
  const host = String(req.headers.host || "").toLowerCase();
  if (host !== `localhost:${PORT}` && host !== `${HOST}:${PORT}`) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url, ORIGIN);
  const requested = decode(url.pathname);
  if (razeRunPost) {
    if (req.headers["x-aim-local"] !== "1") { res.writeHead(400).end(); return; }
    const body = await readJsonBody(req, 512 * 1024);
    if (!razeRunValid(body)) { res.writeHead(400).end(); return; }
    const now = new Date(), dir = path.join(RAZE_RUN_DIR(), now.toISOString().slice(0, 10)), name = `${now.toISOString().replace(/[:.]/g, "-")}-${body.wall}.json`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), JSON.stringify({ v: 1, hz: 64, row: 7, wall: body.wall, seconds: body.seconds, damage: Number(body.damage) || 0, saved: now.toISOString(), f: body.f, events: body.events }));
      let count = 0;
      for (const day of fs.readdirSync(RAZE_RUN_DIR())) try { count += fs.readdirSync(path.join(RAZE_RUN_DIR(), day)).filter((f) => f.endsWith(".json")).length; } catch {}
      sendJson(req, res, { saved: name, count });
    } catch (err) { console.log(`RAZE RUN: ${err}`); res.writeHead(500).end(); }
    return;
  }
  if (vmPosePost) {
    if (req.headers["x-aim-local"] !== "1") { res.writeHead(400).end(); return; }
    const body = await readJsonBody(req, 2 * 1024 * 1024);
    if (!body || body.marker !== "vm-pose-recorder-v1") { res.writeHead(400).end(); return; }
    const dir = path.join(TEST_ROOT, "test-data", "vm-pose"), name = new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(body)); sendJson(req, res, { saved: name });
      /* vm-pose-recorder-v2: screenshot of the game window beside the dump */
      const shotWin = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.isVisible());
      shotWin?.webContents.capturePage().then(img => fs.writeFileSync(path.join(dir, name.replace(/\.json$/, ".png")), img.toPNG())).catch(e => console.log(`VM POSE shot: ${e}`)); }
    catch (err) { console.log(`VM POSE: ${err}`); res.writeHead(500).end(); }
    return;
  }
  if (isoRunPost) {
    if (req.headers["x-aim-local"] !== "1") { res.writeHead(400).end(); return; }
    const body = await readJsonBody(req, 256 * 1024);
    if (!isoRunValid(body)) { res.writeHead(400).end(); return; }
    const now = new Date(), day = now.toISOString().slice(0, 10), dir = path.join(ISO_RUN_DIR(), day);
    const name = `${now.toISOString().replace(/[:.]/g, "-")}-${body.result}.json`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const run = { v: 1, hz: 30, dropAt: body.dropAt, timeout: Number.isFinite(body.timeout) ? body.timeout : 13, result: body.result, at: body.at,
        kill: Number.isFinite(body.kill) ? body.kill : null, shieldBroke: body.shieldBroke ? 1 : 0, side: Math.sign(Number(body.side) || 0), saved: now.toISOString(), f: body.f };
      fs.writeFileSync(path.join(dir, name), JSON.stringify(run));
      sendJson(req, res, { saved: name, count: isoRunCount() });
    } catch (err) { console.log(`ISO ULT RUN: ${err}`); res.writeHead(500).end(); }
    return;
  }
  if (lookupPost) {
    const body = await readJsonBody(req);
    const list = Array.isArray(body) ? body : Array.isArray(body?.codes) ? body.codes : [];
    const codes = new Set(list.filter((code) => typeof code === "string").slice(0, 500));
    sendJson(req, res, { code: "00000", data: [], msg: "", local: true });
    return;
  }
  if (/^\/prod-api\/api\/v1\/public\/val\/aimlab\/pw\/covers\/default-arena(?:-s)?\.jpg$/.test(requested)) {
    res.writeHead(302, { Location: "/local/training-range-thumb.png" }).end();
    return;
  }
  // Polls are an online lobby feature; the offline game has no active polls.
  if (requested === "/prod-api/api/v1/public/val/aimlab/polls") {
    sendJson(req, res, { code: "00000", data: { running: [], ended: [] }, msg: "", local: true });
    return;
  }
  // Offline only: no leaderboards (the captured rankings were other players' online
  // scores) and no account; local history is kept by the game in its own storage.
  if (requested.startsWith("/api/local/ranking")) {
    sendJson(req, res, { success: true, mapId: url.searchParams.get("mapId") || "", mode: url.searchParams.get("mode") || "desc", window: "ALL", since: 0, ranking: [] });
    return;
  }
  // The site's lag-report tool ("Performance check" button and its panel) is replaced
  // by the FPS meter in lobby-bar.js; its scripts are served empty.
  if (REMOVED_STYLES.has(requested)) {
    res.writeHead(200, { "Content-Type": "text/css", "Content-Length": 0, "Cache-Control": "no-cache" });
    res.end();
    return;
  }
  if (REMOVED_SCRIPTS.has(requested)) {
    res.writeHead(200, { "Content-Type": "text/javascript", "Content-Length": 0, "Cache-Control": "no-cache" });
    res.end();
    return;
  }
  if (requested === "/api/local/account") {
    sendJson(req, res, { success: true, user: null, scoreSync: null });
    return;
  }
  // The site's scenario editor is replaced by the Studio.
  if (requested === "/aim/studio" || requested.startsWith("/aim/studio/")) {
    res.writeHead(302, { Location: STUDIO_PATH }).end();
    return;
  }
  if (requested === "/studio") {
    res.writeHead(302, { Location: STUDIO_PATH }).end();
    return;
  }
  if (requested.startsWith(STUDIO_PATH)) {
    const file = safeJoin(STUDIO_DIR, requested.slice(STUDIO_PATH.length) || "/"); // path-guard-v1
    if (!file || !isFile(file)) {
      res.writeHead(404).end();
      return;
    }
    let body = fs.readFileSync(file);
    // The Studio follows the interface language too (studio-lang-v1): same pack and translator as the game pages.
    if (path.extname(file).toLowerCase() === ".html") {
      body = Buffer.from(body.toString("utf-8").replace(/<head[^>]*>/i, (m) => m + LANG_HEAD), "utf-8");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Content-Length": body.length, "Cache-Control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  // The training list also carries the player's Studio drills (studio-store.js), newest first,
  // and while you record a copycat's run, the recording scene.
  const rec = studio.recording();
  const mine = [reviewPreview, rec, ...studio.all(), ...downloadedList()].filter(Boolean); // workshop-download-v1: downloads last
  // no community pictures, covers/avatars 404
  if (/^\/prod-api\/api\/v1\/public\/val\/aimlab\/pw\/covers\//.test(requested) || requested.startsWith("/api/local/workshop/")) {
    res.writeHead(404, { "Cache-Control": "max-age=600" }).end(); return;
  }
  if (requested === COMMUNITY_ITEMS || requested === COMMUNITY_ITEMS + "/home" ||
      requested.startsWith(COMMUNITY_ITEMS + "/")) {
    // empty catalog
    const empty = requested === COMMUNITY_ITEMS + "/home"
      ? { stage: [], fresh: [], freshTotal: 0, hot: [], quality: [], local: true, capturedAt: new Date().toISOString() }
      : requested === COMMUNITY_ITEMS
        ? { list: [], total: 0, countAll: 0, countMap: 0, countBall: 0, countByMap: {},
            localCoverage: { sourceTotal: 0, captured: 0, complete: true } }
        : requested.startsWith(COMMUNITY_ITEMS + "/batch/") ? [] : null;
    sendJson(req, res, { code: "00000", data: empty, msg: "", local: true });
    return;
  }
  if (requested === WORKSHOP_LIST) {
    const [, listFile] = resolve(requested);
    try {
      const list = JSON.parse(fs.readFileSync(listFile, "utf-8"));
      // creator-own-hidden-v1: a Creator drill that has a shuffled lobby version (tools/export-studio-drills.mjs,
      // code = sha256("creator-to-lobby:" + its code)) is left out here, so the main page only shows the shuffled one.
      // It still opens from the Creator (Play) and by its own code.
      const exported = (code) => !!trainingSet.scenes[crypto.createHash("sha256").update(`creator-to-lobby:${code}`).digest("hex").slice(0, 16)];
      const seen = new Set();
      // lobby-hidden-v1: Creator drills listed in <userData>/lobby-hidden.json stay off the main page (still in the Creator).
      let hidden = [];
      try { hidden = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "lobby-hidden.json"), "utf-8")); } catch {}
      const hide = new Set(Array.isArray(hidden) ? hidden : []);
      list.data = [...mine.map((e) => e.item).filter((item) => !(item && item.shareCode && (exported(item.shareCode) || hide.has(item.shareCode)))), ...list.data, ...trainingSet.items.map((i) => (drillNames[i.shareCode] ? { ...i, name: drillNames[i.shareCode] } : i))]
        .filter((item) => item && item.shareCode && !seen.has(item.shareCode) && seen.add(item.shareCode));
      sendJson(req, res, list);
      return;
    } catch {}
  }
  // drill-rename-v1: rename a VALORANT Training drill from its lobby card. In this unpacked copy (scenarios/ next to
  // app/) it writes scenarios/<file>.json, i.e. the name the release ships. Everywhere else (players' games) the
  // name is the player's own: <userData>/drill-names.json (drill-names-v1). The Creator drill is not touched.
  if (requested === "/api/local/drill-rename") {
    const code = url.searchParams.get("code") || "";
    const name = (url.searchParams.get("name") || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (req.headers["x-aim-local"] !== "1" || !/^[a-f0-9]{16}$/.test(code) || !name) { res.writeHead(400).end(); return; }
    const item = trainingSet.items.find((i) => i.shareCode === code);
    if (!item) { sendJson(req, res, { error: "This drill can't be renamed here." }); return; }
    if (trainingSet.items.some((i) => i.shareCode !== code && drillName(i).toLowerCase() === name.toLowerCase())) { sendJson(req, res, { error: "Another drill already has that name." }); return; }
    if (!RENAME_DIR) {
      if (name === item.name) delete drillNames[code]; else drillNames[code] = name;
      try { fs.writeFileSync(DRILL_NAMES_FILE(), JSON.stringify(drillNames)); } catch (err) { sendJson(req, res, { error: "Could not save: " + err.message }); return; }
      sendJson(req, res, { name });
      return;
    }
    try {
      let file = null, data = null, text = "";
      for (const f of fs.readdirSync(RENAME_DIR).filter((f) => f.endsWith(".json"))) {
        text = fs.readFileSync(path.join(RENAME_DIR, f), "utf-8").replace(/^﻿/, "");
        if (!text.includes(code)) continue;
        const d = JSON.parse(text);
        if (d && d.item && d.item.shareCode === code) { file = f; data = d; break; }
      }
      if (!data) { sendJson(req, res, { error: "Scenario file not found." }); return; }
      const indent = (/\n( +|\t)"/.exec(text) || [, ""])[1];
      data.item.name = name;
      if (data.scene) data.scene.name = name;
      fs.writeFileSync(path.join(RENAME_DIR, file), JSON.stringify(data, null, indent) + (text.endsWith("\n") ? "\n" : ""));
      item.name = name;
      if (trainingSet.scenes[code]) trainingSet.scenes[code].name = name;
      sendJson(req, res, { name, file });
    } catch (err) {
      sendJson(req, res, { error: "Could not save: " + err.message });
    }
    return;
  }
  // enemy-rank-v1: lobby cards ask which drills can have an enemy rank (?codes=a,b,...) and save a pick
  // (?code=..&set=<rank>, only with the X-Aim-Local header so another page can't change it).
  // aim-rush-bots-v1: ?code=<card> reads the bot count; with &set=<json> (X-Aim-Local header only) saves it.
  // drill-tweaks-v1: ?code=<drill> reads its round length / headshots-only picks; &set=<json> (X-Aim-Local only) saves.
  if (requested === "/api/local/drill-tweaks") {
    const code = url.searchParams.get("code") || "", set = url.searchParams.get("set");
    if (!drillTweaks.okCode(code)) { res.writeHead(400).end(); return; }
    if (set !== null) {
      if (req.headers["x-aim-local"] !== "1") { res.writeHead(400).end(); return; }
      let t;
      try { t = drillTweaks.clean(JSON.parse(set)); } catch { res.writeHead(400).end(); return; }
      if (Object.keys(t).length) drillTweakPicks[code] = t; else delete drillTweakPicks[code];
      try { fs.writeFileSync(DRILL_TWEAKS_FILE, JSON.stringify(drillTweakPicks)); } catch (err) { console.log(`DRILL TWEAKS: ${err}`); }
    }
    sendJson(req, res, { tweaks: drillTweaks.clean(drillTweakPicks[code]), lengths: drillTweaks.LENGTHS, tracking: drillTweaks.isTracking(trainingSet.scenes[code]) }); // tracking-settings-v1
    return;
  }
  if (requested === "/api/local/aim-rush-room") {
    const code = url.searchParams.get("code") || "", set = url.searchParams.get("set");
    if (!aimRushRoom.isCard(code)) { res.writeHead(404).end(); return; }
    if (set !== null) {
      if (req.headers["x-aim-local"] !== "1") { res.writeHead(400).end(); return; }
      let picks;
      try { picks = JSON.parse(set); } catch { res.writeHead(400).end(); return; }
      aimRushPicks[code] = aimRushRoom.clean(picks);
      try { fs.writeFileSync(AIM_RUSH_ROOM_FILE, JSON.stringify(aimRushPicks)); } catch (err) { console.log(`AIM RUSH ROOM: ${err}`); }
    }
    sendJson(req, res, { picks: aimRushRoom.clean(aimRushPicks[code]), max: aimRushRoom.MAX });
    return;
  }
  // workshop-3d-v1: start, bots and blocks of a workshop drill for its 3D card picture. Online drills are read
  // once and kept in <userData>/drill-3d/, so the cards cost no workshop reads after the first look.
  if (requested === "/api/local/drill-3d") {
    const code = url.searchParams.get("code") || "", ver = String(url.searchParams.get("v") || "1").replace(/[^0-9a-z-]/gi, "").slice(0, 24);
    if (!/^[a-f0-9]{16}$/i.test(code)) { res.writeHead(400).end(); return; }
    const file = path.join(DRILL_3D_DIR(), `${code}-${ver}.json`);
    const own = mine.find((e) => e.item.shareCode === code);
    // publish-cover-v1: your own Studio drills can change at any time, so they are never read from or kept on disk
    if (!own) try { sendJson(req, res, JSON.parse(fs.readFileSync(file, "utf-8"))); return; } catch {}
    let scene = own ? own.scene : trainingSet.scenes[code] || null;
    if (!scene) { const f = resolve(SCENE_PREFIX + code)[1]; if (f) try { const j = JSON.parse(fs.readFileSync(f, "utf-8")); scene = j && j.data ? j.data : j; } catch {} }
    let out = null;
    try { out = scene && drill3d.shape(scene); } catch (err) { console.log(`DRILL 3D ${code}: ${err.message}`); }
    if (!out) { res.writeHead(404).end(); return; }
    if (!own) try { fs.mkdirSync(DRILL_3D_DIR(), { recursive: true }); fs.writeFileSync(file, JSON.stringify(out)); } catch {}
    sendJson(req, res, out);
    return;
  }
  if (requested === "/api/local/enemy-rank" || requested === "/api/local/drill-plan") {
    const local = (code) => {
      const own = mine.find((e) => e.item.shareCode === code);
      if (own) return own.scene;
      if (trainingSet.scenes[code]) return trainingSet.scenes[code];
      const file = /^[a-z0-9-]{1,64}$/i.test(code) && resolve(SCENE_PREFIX + code)[1];
      if (!file) return null;
      try { const j = JSON.parse(fs.readFileSync(file, "utf-8")); return j && j.data ? j.data : j; } catch { return null; }
    };
    const set = url.searchParams.get("set"), code = url.searchParams.get("code") || "";
    if (requested === "/api/local/drill-plan") {
      const scene = /^[a-z0-9-]{1,64}$/i.test(code) && local(code);
      if (!scene) { res.writeHead(404).end(); return; }
      let out = null;
      try { out = drillPlan.plan(scene); } catch (err) { console.log(`DRILL PLAN ${code}: ${err.message}`); }
      sendJson(req, res, out || { error: "No plan." });
      return;
    }
    if (set !== null) {
      if (req.headers["x-aim-local"] !== "1" || !enemyRank.isRank(set) || !/^[a-z0-9-]{1,64}$/i.test(code)) { res.writeHead(400).end(); return; }
      let scene = local(code);
      if (RENAME_DIR && trainingSet.scenes[code] && scene && enemyRank.info(scene).eligible) {
        try {
          if (enemyRank.info(scene).made !== set) {
            const job = creatorExports.then(() => setDefaultRank(code, set));
            creatorExports = job.catch(() => {});
            await job;
          }
          delete enemyRanks[code];
          saveEnemyRanks();
          scene = local(code);
          const info = enemyRank.info(scene);
          sendJson(req, res, { [code]: { ...info, isNew: !!scene.aimShuffle, renamable: true, saved: info.made === set } });
        } catch (err) {
          sendJson(req, res, { error: "Rank not saved: " + err.message });
        }
        return;
      }
      const made = scene ? enemyRank.info(scene).made : null;
      if (made && set === made) delete enemyRanks[code]; else enemyRanks[code] = set;
      saveEnemyRanks();
      sendJson(req, res, { [code]: scene ? enemyRank.info(scene, enemyRanks[code]) : { eligible: true, rank: set } });
      return;
    }
    const out = {};
    for (const c of (url.searchParams.get("codes") || "").split(",").slice(0, 200)) {
      if (!/^[a-z0-9-]{1,64}$/i.test(c)) continue;
      const scene = local(c);
      out[c] = scene ? enemyRank.info(scene, enemyRanks[c]) : { eligible: false };
      // new-drill-tag-v1: the drills exported from the Creator (they carry aimShuffle) get a NEW tag on their card.
      if (scene && scene.aimShuffle && trainingSet.scenes[c]) out[c].isNew = true;
      if (trainingSet.scenes[c]) out[c].renamable = true;
      // heal-text-v1: the first rank that refills HP on a kill (enemy-rank.js rankRules), for the card text.
      if (scene && out[c].eligible) out[c].healFrom = enemyRank.healFrom(scene, (trainingSet.items.find((i) => i.shareCode === c) || mine.find((e) => e.item.shareCode === c)?.item || {}).type);
    }
    sendJson(req, res, { canRename: true, ranks: enemyRank.RANKS.map(([id, name, r, color]) => ({ id, name, color, reaction: r ? r.reaction : null, heads: r ? r.heads : false })), cards: out });
    return;
  }
  if (requested.startsWith(SCENE_PREFIX)) {
    const code = requested.slice(SCENE_PREFIX.length);
    const own = mine.find((e) => e.item.shareCode === code);
    const bundled = trainingSet.scenes[code];
    // The game's own scenes have the same 16-character codes and are files in this copy:
    // they are served from disk below, never asked of (or replaced by) the online service.
    const shipped = !own && !bundled && resolve(requested)[1];
    let scene = own ? own.scene : bundled;
    if (bundled && aimRushRoom.isCard(code)) scene = aimRushRoom.apply(scene, aimRushPicks[code]); // aim-rush-bots-v1
    if (bundled && drillNames[code]) scene = { ...scene, name: drillNames[code] }; // drill-names-v1
    if (scene) {
      servedChanges.set(code, drillChanges(code, scene)); // score-gate-v1
      if (own && own.downloaded) servedCopies.set(code, own.scene); else servedCopies.delete(code); // score-gate-v2
      servedLocks.set(code, lockOf(scene)); // drill-locks-v1
      sendJson(req, res, { code: "00000", data: drillTweaks.apply(enemyRank.sceneWithRank(drillShuffle.shuffleScene(scene, Math.random, code),enemyRanks[code], enemyRank.isHoldSite(scene, (trainingSet.items.find((i) => i.shareCode === code) || own?.item || {}).type), !!own && !own.downloaded), drillTweakPicks[code]), msg: "", local: true });
      return;
    }
    // enemy-rank-v1: a shipped scene file with a picked rank is sent with the rank applied.
    if (shipped) { // rank-rules-v1: the rank's rules apply to the game's own drills too, picked or not
      try {
        const j = JSON.parse(fs.readFileSync(shipped, "utf-8"));
        if (j && j.data) { servedChanges.set(code, drillChanges(code, j.data)); sendJson(req, res, { ...j, data: drillTweaks.apply(enemyRank.sceneWithRank(j.data, enemyRanks[code]), drillTweakPicks[code]) }); return; }
      } catch {}
    }
  }
  if (requested.endsWith(SHOT_LOOP_FILE)) {
    const override = safeJoin(MODS, requested, ""); // path-guard-v1
    const file = override && isFile(override) ? override : resolve(requested)[1];
    if (file) {
      const source = fs.readFileSync(file, "utf-8");
      if (!source.includes(SHOT_LOOP_FROM)) console.log("SHOT GRAPH: frame loop changed, graph gets no shots");
      const body = Buffer.from(source.replace(SHOT_LOOP_FROM, SHOT_LOOP_TO), "utf-8");
      res.writeHead(200, { "Content-Type": "text/javascript", "Content-Length": body.length, "Cache-Control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
  }
  if (requested.startsWith(LANG_PACK)) {
    const code = requested.slice(LANG_PACK.length).replace(/\.js$/, "");
    if (!LANG_CODES.includes(code) || code === "en") {
      res.writeHead(404).end();
      return;
    }
    const body = langScript(code);
    res.writeHead(200, { "Content-Type": "text/javascript", "Content-Length": body.length, "Cache-Control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  const mod = safeJoin(MODS, requested, ""); // path-guard-v1
  if (mod && isFile(mod)) {
    const body = requested.endsWith(RUN_VIEW_FILE)
      ? Buffer.from(markSceneTitles(fs.readFileSync(mod, "utf-8")), "utf-8")
      : fs.readFileSync(mod);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(mod).toLowerCase()] || "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  const [urlPath, file] = resolve(req.url);
  if (file === null) {
    if (urlPath === "/" || urlPath === "/index.html") {
      res.writeHead(302, { Location: START_PATH }).end();
      return;
    }
    console.log(`MISSING: ${urlPath}`);
    res.writeHead(404, { "Content-Type": "text/html" }).end("<h1>404 Not Found</h1>");
    return;
  }
  const info = meta[urlPath] || {};
  let mime = info.mime || MIME[path.extname(file).toLowerCase()];
  if (!mime) mime = path.basename(urlPath).includes(".") ? "application/octet-stream" : "text/html";
  let data = fs.readFileSync(file);
  // Game pages load the chosen interface language first (LANG_HEAD); the Studio gets it above.
  if (/^\/aim(\/|$)/.test(urlPath) && mime.startsWith("text/html")) {
    data = Buffer.from(data.toString("utf-8").replace(/<head[^>]*>/i, (m) => m + LANG_HEAD), "utf-8");
  }
  if (/^\/aim\/?$/.test(urlPath) && mime.startsWith("text/html") && !/Electron\//.test(req.headers["user-agent"] || "")) {
    data = Buffer.from(themedForBrowser(data.toString("utf-8")), "utf-8");
  }
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": data.length,
    "Cache-Control": "no-cache",
    ...(info.headers || {}),
  });
  res.end(req.method === "HEAD" ? undefined : data);
}

function startServer() {
  return new Promise((resolveStart, rejectStart) => {
    const server = http.createServer(handle);
    server.once("error", rejectStart);
    server.listen(PORT, HOST, () => resolveStart(server));
  });
}

function isLocal(url) {
  try {
    const u = new URL(url);
    return (u.hostname === "localhost" || u.hostname === HOST) && Number(u.port) === PORT;
  } catch {
    return false;
  }
}

function createWindow(url) {
  // fullscreen-start-v1 (16 Dec 2026): made fullscreen from the start for Display mode 0/1. It used to open
  // maximized and switch to fullscreen right after showing, and that resize held up the loading screen.
  const startFull = displayMode() !== 2;
  const win = new BrowserWindow({
    show: false,
    fullscreen: startFull,
    backgroundColor: "#0f1923",
    icon: path.join(__dirname, "build", "icon.ico"),
    webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (!startFull) win.maximize();
  // Game pages: show the window once the theme and startup screen are in, so the
  // half-loaded lobby never flashes first. The fallback keeps it from staying hidden.
  let shown = false;
  const show = () => {
    if (!shown && !win.isDestroyed()) { shown = true; win.show(); applyDisplayMode(win); }
  };
  win.once("ready-to-show", () => setTimeout(show, new URL(url).pathname.startsWith(STUDIO_PATH) ? 0 : 3000));
  // alt-tab-relock-v1 (16 Dec 2026): a tester could not get back into the game after Alt+Tab. When the window
  // gets the foreground back, the page gets the keyboard too (Electron can leave it with the window frame only),
  // and a window that was fullscreen before it was minimized is fullscreen again after restore.
  let fullBeforeMinimize = false;
  win.on("minimize", () => { fullBeforeMinimize = win.isFullScreen(); });
  win.on("restore", () => {
    if (fullBeforeMinimize && !win.isFullScreen() && displayMode() !== 2) win.setFullScreen(true);
  });
  win.on("focus", () => {
    if (!win.webContents.isDestroyed() && !win.webContents.isFocused()) win.webContents.focus();
  });
  win.webContents.on("dom-ready", () => {
    // The Studio is a page of its own with its own look; it gets only the loading screen (creator-loading-v1).
    const pagePath = new URL(win.webContents.getURL()).pathname;
    if (pagePath.startsWith(STUDIO_PATH)) {
      win.webContents.mainFrame.executeJavaScript(STARTUP_SCREEN_RUN).catch((err) => console.log(`STARTUP SCREEN: ${err}`)).finally(show);
      return;
    }
    // webContents.executeJavaScript waits until the whole page has stopped loading (every
    // image and late module), seconds after this. The startup screen is run on the main
    // frame instead, which runs now, so the window opens on it rather than a blank page.
    Promise.all([
      win.webContents.insertCSS(HIDE_CSS),
      win.webContents.insertCSS(UI_CSS),
      win.webContents.mainFrame.executeJavaScript("window.__aimLang?.code")
        .catch(() => "en").then(code => win.webContents.insertCSS(themeFor(code))),
      win.webContents.insertCSS(OFFLINE_CSS),
      win.webContents.insertCSS(VALORANT_IMPORT_CSS),
      win.webContents.mainFrame.executeJavaScript(STARTUP_SCREEN_RUN).catch((err) => console.log(`STARTUP SCREEN: ${err}`)),
    ]).catch(() => {}).finally(show);
    win.webContents.executeJavaScript(UI_SCRIPT_BATCH).catch((err) => console.log(`UI SCRIPTS: ${err}`));
  });

  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F11") {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (input.key === "F12" && !app.isPackaged) { // no-devtools-release-v1: DevTools only when run from source
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  // Game pages (e.g. the studio opening in a new tab) replace the current page
  // in this window; everything else goes to the normal browser.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isLocal(target)) {
      // creator-loading-v1: opening the Creator shows its loading cover first, so the jump isn't flat.
      const creator = /^\/(studio(\/|$)|aim\/studio(\/|$))/.test(new URL(target).pathname);
      if (creator) {
        // Resolves once the cover is drawn (startup-screen.js); at most 600 ms either way.
        Promise.race([win.webContents.executeJavaScript("window.__aimLoadingCover ? window.__aimLoadingCover() : 0"), new Promise((r) => setTimeout(r, 600))])
          .catch(() => {}).finally(() => { if (!win.isDestroyed()) win.loadURL(target); });
      } else setImmediate(() => win.loadURL(target));
    } else if (/^https?:/i.test(target)) {
      shell.openExternal(target);
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, target) => {
    if (!isLocal(target)) {
      event.preventDefault();
      if (/^https?:/i.test(target)) shell.openExternal(target);
    }
  });

  win.loadURL(url);
  return win;
}

// Game fullscreen requests (from preload.js) become window fullscreen; F11 leaves it.
// tester-settings-v1 (11 Dec 2026): a tester zip ships tester-settings.json (localStorage key -> string) next to
// app/; preload.js writes those values once for a brand-new profile. No file (every normal copy) = nothing.
ipcMain.on("aim:tester-settings", (event) => {
  let seed = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "tester-settings.json"), "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      seed = Object.fromEntries(Object.entries(raw).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    }
  } catch {}
  event.returnValue = seed;
});

ipcMain.on("aim:fullscreen", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isFullScreen() && displayMode() !== 2) win.setFullScreen(true); // display-mode-v1: Windowed stays a window
});

// exit-button-v1 (exit-button.js): only the trainer's own window may close the app.
ipcMain.on("aim:app:quit", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) app.quit();
});

// Desktop shell info for window.aimDesktop (preload.js): VSync state and the
// refresh rate of each display, which the game's frame settings show.
ipcMain.on("aim:shell:info", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const current = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
  const primary = screen.getPrimaryDisplay();
  event.returnValue = {
    version: app.getVersion(),
    vsync: VSYNC,
    vsyncSaved: false,
    installed: app.isPackaged, // release-no-test-keys-v1
    displays: screen.getAllDisplays().map((d) => ({
      hz: Math.round(d.displayFrequency) || null,
      current: d.id === current.id,
      primary: d.id === primary.id,
    })),
  };
});
// Slow-frame reports from frame-log.js, one file per round.
// upgrade-safety-v1: an installed build has no test profile; its diagnostic files go under the player's
// data folder (path.join(undefined, ...) would stop the game at startup).
const DIAGNOSTICS_ROOT = process.env.AIM_PROFILE || path.join(app.getPath("userData"), "diagnostics");
const FRAME_LOG_DIR = path.join(DIAGNOSTICS_ROOT, "frame-logs");
require("./preparation-error-log.cjs").registerPreparationErrorLog({
  ipcMain, root: path.join(DIAGNOSTICS_ROOT, "preparation-errors"), isLocal,
});
require("./performance-recorder.cjs").registerPerformanceRecorder({
  ipcMain, app, screen, root: app.isPackaged ? path.join(DIAGNOSTICS_ROOT, "performance-runs") : path.join(TEST_ROOT, "test-data", "performance-runs"), vsync: () => VSYNC,
});
ipcMain.on("aim:frame-log", (_event, report) => {
  try {
    fs.mkdirSync(FRAME_LOG_DIR, { recursive: true });
    // The name comes from the page: keep it a plain file name inside the log folder.
    const name = String(report?.startedAt || new Date().toISOString()).replace(/[^0-9A-Za-z_-]/g, "-").slice(0, 80);
    fs.writeFileSync(path.join(FRAME_LOG_DIR, `${name}.json`), JSON.stringify(report, null, 1));
  } catch (err) {
    console.log(`FRAME LOG: ${err}`);
  }
});
// The portable build runs from a temporary copy, so relaunch the .exe itself. Settings
// saved in the page's localStorage just before (map culling) are flushed first, since
// app.exit skips Chromium's normal shutdown.
ipcMain.on("aim:shell:restart", () => {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE;
  session.defaultSession.flushStorageData();
  app.relaunch(exe ? { execPath: exe } : undefined);
  app.exit(0);
});

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

// Player data backups (backups.js): restore a scheduled backup, then back up, before the window opens.
backups.register(ipcMain, () => mainWindow);
// VALORANT import (from 1.3.0): file picker for the settings files; VSync is saved like the shell's own setting.
require("./valorant-import-ipc").register(() => mainWindow, on => {
  shellSettings.vsync = on === true;
  fs.writeFileSync(SHELL_FILE, JSON.stringify(shellSettings, null, 2));
});
studio.register(ipcMain, () => mainWindow);
// Hit sound: the player's own file. Copied into the profile so moving the original doesn't break it.
const HIT_SOUND_DIR = path.join(app.getPath("userData"), "custom-sounds");
const HIT_SOUND_META = path.join(HIT_SOUND_DIR, "hit.json");
const HIT_SOUND_TYPES = { ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav" };
ipcMain.handle("aim:hitsound:pick", async (event, locale) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Not the game window.");
  const ru = locale === "ru";
  const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
  const picked = await dialog.showOpenDialog(owner, { title: ru ? "Выберите звук попадания" : "Choose a hit sound",
    properties: ["openFile"], filters: [{ name: ru ? "Аудиофайлы" : "Sound files", extensions: ["ogg", "mp3", "wav"] }] });
  if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
  const source = picked.filePaths[0], ext = path.extname(source).toLowerCase();
  if (!HIT_SOUND_TYPES[ext]) return { error: "Use an .ogg, .mp3 or .wav file" };
  const size = fs.statSync(source).size;
  if (size === 0) return { error: "That file is empty" };
  if (size > 1024 * 1024) return { error: "That file is " + (size / 1048576).toFixed(1) + " MB; the limit is 1 MB" };
  fs.mkdirSync(HIT_SOUND_DIR, { recursive: true });
  for (const old of fs.readdirSync(HIT_SOUND_DIR)) if (/^hit\.(ogg|mp3|wav)$/.test(old)) fs.rmSync(path.join(HIT_SOUND_DIR, old), { force: true });
  fs.copyFileSync(source, path.join(HIT_SOUND_DIR, "hit" + ext));
  fs.writeFileSync(HIT_SOUND_META, JSON.stringify({ name: path.basename(source), file: "hit" + ext }));
  return { name: path.basename(source) };
});
ipcMain.handle("aim:hitsound:read", (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(HIT_SOUND_META, "utf-8"));
    if (!/^hit\.(ogg|mp3|wav)$/.test(meta.file || "")) return null;
    const bytes = fs.readFileSync(path.join(HIT_SOUND_DIR, meta.file));
    if (bytes.length === 0 || bytes.length > 1024 * 1024) return null;
    return { name: String(meta.name || meta.file).slice(0, 120), data: bytes.toString("base64") };
  } catch { return null; }
});

app.whenReady().then(async () => {
  backups.onStartup();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let protocol = "";
    try {
      protocol = new URL(details.url).protocol;
    } catch {}
    const allowed = ALWAYS_ALLOWED.has(protocol) || isLocal(details.url);
    if (!allowed) console.log(`BLOCKED: ${details.url.slice(0, 120)}`);
    callback({ cancel: !allowed });
  });
  try {
    meta = JSON.parse(fs.readFileSync(META_FILE, "utf-8"));
  } catch {
    meta = {};
  }
  if (!isDir(OUT)) {
    dialog.showErrorBox("openVaim", `The game files are missing:\n${OUT}`);
    app.quit();
    return;
  }
  // game-files-v1: the setup leaves out the big files (maps, skins, native packs); fetch any that are missing.
  let gameFilesWindow = { close() {} };
  if (app.isPackaged) {
    gameFilesWindow = await require("./game-files").ensure({ app, BrowserWindow, ipcMain });
  }
  try {
    await startServer();
  } catch (err) {
    const msg = err && err.code === "EADDRINUSE"
      ? `Port ${PORT} is already in use by another program.\n\nClose it (for example a running aim_offline.py) and start AimTrainer again, or start it on another port with --port=<number> (for example --port=8001). Settings and training history are saved per port.`
      : `Could not start the local game server on port ${PORT}:\n${err && err.message}`;
    dialog.showErrorBox("openVaim", msg);
    app.quit();
    return;
  }
  mainWindow = createWindow(ORIGIN + START_PATH);
  gameFilesWindow.close();
  // no updater in this build
  // native-round-v1 (bridge step 4): Video > 3D engine Native plays rounds in aimval-engine.exe (native-round.js).
  nativeRoundApi = require("./native-round").register({
    app, ipcMain, getWindow: () => mainWindow, appId: "local.aimtrainer.offline",
    itemFor: (code) => trainingSet.items.find((i) => i.shareCode === code)
      || [...studio.all(), ...downloadedList()].find((e) => e && e.item && e.item.shareCode === code)?.item,
  });
  mainWindow.on("closed", () => app.quit());
  discordStatus.setEnabled(discordStatusOn());
});

app.on("window-all-closed", () => app.quit());
