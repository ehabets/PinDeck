#!/usr/bin/env node
/* PinDeck: local server.

   pindeck [deck-dir | deck.html] [--port 5180] [--provider claude|codex] [--model <name>] [--asset-root <dir>]   (or: node server.mjs ...)

   - serves the editor UI and the deck (with a bridge script injected in edit mode)
   - pushes file changes to the browser (server-sent events) for live reload
   - runs one long-lived backend process for the chat sidebar
   - snapshots files around every assistant turn for diffs and undo
   - answers `cli.mjs layout|shot|slides|pdf|pdf-figure` for the assistant's self-checks, exports and PDF figures
   - exports the deck as a PDF handout or a PDF presentation (build steps on separate pages)
   - stores figures and audio attached to chat messages in <deck>/figures/ for the assistant to use, and attached
     PDFs (papers, reports, figures) in ~/.pindeck-v4, outside the deck
   - imports slides from PowerPoint files in the deck's own layouts
   Listens on 127.0.0.1 only; the editor, the deck and every API call need the per-run token (a login
   cookie in the browser, a header for the CLI).
   Runtime files (chat, screenshots, backups) live in ~/.pindeck-v4, never in the deck or the package. */

import http from "node:http";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assignEids, parse, findSlides, slideSelector, deckSize, setStyles, getInner, getOuter, setInner, insertAfter, removeElement, indentBullet, outdentBullet, deleteTarget, fileRefs, insertSlide, moveSlide, getNotes, setNotes, setAttr, elementEnd, decode } from "./lib/eids.mjs";
import { unifiedDiff } from "./lib/diff.mjs";
import { ClaudeSession } from "./lib/claude.mjs";
import { CodexSession } from "./lib/codex.mjs";
import { createDeckTools } from "./lib/agent-tools.mjs";
import { PROVIDERS, migrateSettings, selectModel, handoverSummary, curateModels } from "./lib/models.mjs";
import { formatLayout, formatPin } from "./lib/layout.mjs";
import { printLayout, printPdf, chromeReason, ROOT_ARGS, PDF_HEAD_TAG, PDF_PAGE_TAG } from "./lib/pdf.mjs";
import { readPptx } from "./lib/pptx.mjs";
import { exportPdf as pptxToPdf, renderJobs, renderAvailable, pdfInfo } from "./lib/pptx-render.mjs";
import { buildImport, planSlides } from "./lib/pptx-import.mjs";
import { isSupportedPlatform, detectCapabilities, publicCapabilities, capabilityPrompt, parsePort, cliCommand, useCliCommand, cliRefusal, findExecutable } from "./lib/capabilities.mjs";
import { unsupportedMessage } from "./lib/frameworks.mjs";
import { readInstructions } from "./lib/instructions.mjs";
import { writeAtomic, sameContent, revision, scanFiles, scanChanges } from "./lib/deck-files.mjs";
import { deckTarget, homeDir, homeWarning } from "./lib/deck-target.mjs";
import { listDecks, linkProblem } from "./lib/deck-list.mjs";
import { assetRoots } from "./lib/asset-roots.mjs";
import { registerServer, printLogin, alive } from "./lib/servers.mjs";
import { goodHost, presentHost, LOGIN_PAGE, createLogin, openOnEnter } from "./lib/login.mjs";
import { USAGE } from "./lib/usage.mjs";
import { indexDeck, commentFromPin, locate, loadReview, saveReview, packet, request as commentsRequest, reviewFiles } from "./lib/review.mjs";

/* ---- Config ------------------------------------------------------------------ */
/* Started by the front (pindeck, front.mjs) for one of the decks it serves: the front logs browsers in and
   prints the links; this server tells it its address over IPC. */
const FRONT = !!process.env.PINDECK_FRONT && !!process.send;
const EDITOR_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(EDITOR_DIR, "package.json"), "utf8")).version;
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); process.exit(0); }
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : dflt; };
const portArg = opt("--port", process.env.PORT || 5180);
const assetArgs = [];
for (let a; (a = opt("--asset-root")) !== undefined;) assetArgs.push(a);
let PORT = parsePort(portArg);   // the port actually bound once listening (--port 0 picks a free one)
if (PORT === null) { console.error(`Invalid port "${portArg}": use a number from 1 to 65535.\n\n${USAGE}`); process.exit(2); }
if (!isSupportedPlatform(process.platform)) {
  const { showPlatformNotice } = await import("./lib/platform-notice.mjs");
  await showPlatformNotice(PORT);
  process.exit(0);
}
const LOGIN = argv[0] === "login";
if (LOGIN) argv.shift();
const PROVIDER = opt("--provider", "");
const MODEL = opt("--model", "");
if (process.env.CLAUDE_MODEL && !LOGIN && !FRONT)   // PinDeck 2 read it; behind the front, the front says so
  console.warn(`CLAUDE_MODEL is not used by PinDeck 3: choose the model in the editor's model menu, or start with --model ${process.env.CLAUDE_MODEL}.`);
/* The deck: a file (talk.html), or a folder, which means its index.html (see lib/deck-target.mjs) */
const { dir: DECK_DIR, file: DECK_FILE, named: NAMED, name: DECK_NAME, key: deckKey, source: SOURCE } = deckTarget(argv[0] || process.cwd());
/* A Quarto deck (SOURCE: talk.qmd): DECK_FILE is what Quarto renders from it, build output. The assistant edits
   the sources; PinDeck renders after every change (see Quarto below) and adds its element ids to the output. */
const OUTPUTS = SOURCE ? [DECK_FILE, DECK_FILE.replace(/\.html$/i, "_files"), ".quarto"] : [];
const isOutput = (rel) => OUTPUTS.some((o) => rel === o || rel.startsWith(o + "/"));
const EDITABLE = SOURCE ? [SOURCE, DECK_FILE] : [DECK_FILE, "theme.css"];   // both backends may edit these (a Quarto deck: its source)
/* A Quarto deck's format extensions (_extensions/[<org>/]<name>/, e.g. Ocean) carry their own brand.css and vendor/ */
function extensionBrands() {
  try {
    return fs.readdirSync(path.join(DECK_DIR, "_extensions"), { recursive: true }).map((f) => String(f).split(path.sep).join("/"))
      .filter((f) => /(^|\/)brand\.css$/.test(f) && !f.includes("vendor/")).map((f) => `_extensions/${f}`);
  } catch { return []; }
}
const BRANDS = SOURCE ? extensionBrands() : [];
const LOCKED = ["brand.css", ...BRANDS];           // never, enforced twice
const HOME_DIR = homeDir();
const STATE_DIR = path.join(HOME_DIR, "decks", deckKey);
const SHOT_DIR = path.join(STATE_DIR, "shots");
const SHOT_NAME = /^[\w-][\w.-]*\.png$/;   // a file name in SHOT_DIR, as the editor may ask for it
const PDF_DIR = path.join(STATE_DIR, "attachments");   // attached PDFs: reading material, not part of the deck
/* pindeck login: a new one-time login link from the PinDeck that serves the deck (see lib/servers.mjs) */
if (LOGIN) await printLogin(HOME_DIR, argv[0] ? deckTarget(argv[0]) : null);
const TOKEN = crypto.randomBytes(16).toString("hex");
/* The deck's pages are untrusted content: a deck (or a template, or a script the assistant wrote) must not
   reach the API, the chat or other decks. They are served with a sandbox policy, which gives them an origin
   of their own (no cookie, no token, no access to the editor page), under /v/<VIEW_TOKEN>/: a path that
   lets them load their own files, and nothing else. */
const VIEW = `/v/${crypto.randomBytes(16).toString("hex")}`;
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-presentation";
let ORIGIN = `http://127.0.0.1:${PORT}`;   // set again from the bound port once listening
const CLI_REL = path.relative(DECK_DIR, path.join(EDITOR_DIR, "cli.mjs")).split(path.sep).join("/");
const CLI_CMD = cliCommand(CLI_REL);
const CAPS = detectCapabilities();

/* ---- Quarto ----------------------------------------------------------------------------------------
   `quarto render <source>` makes DECK_FILE. One render at a time; a change to a source while one runs renders
   again when it ends. What the assistant checks (shot, layout, slides, pdf) waits for the render, so it always
   sees its last edit. Quarto's own errors go to the chat, and to the assistant. */
const QUARTO = SOURCE ? findExecutable(process.env.QUARTO_BIN || "quarto") : null;
const RENDER_TIMEOUT = 180000;
const SOURCE_FILE = /\.(qmd|md|scss|css|ya?ml|bib|csl|lua|js|html?|png|jpe?g|gif|svg|webp|pdf|mp4|wav|mp3)$/i;   // what a render reads
/* Quarto's message, without colours and its JavaScript stack: what says what is wrong in the source */
const quartoError = (stderr) => `Quarto could not render ${SOURCE}:\n` + String(stderr).replace(/\x1b\[[0-9;]*m/g, "")
  .split(/\nStack trace:|\n\s+at /)[0].trim().split("\n").slice(-25).join("\n");
function renderSync() {
  console.log(`Rendering ${SOURCE} with Quarto…`);
  try { execFileSync(QUARTO.path, ["render", SOURCE], { cwd: DECK_DIR, stdio: ["ignore", "ignore", "pipe"], timeout: RENDER_TIMEOUT }); }
  catch (e) { return quartoError(e.stderr || e.message); }
  return fs.existsSync(path.join(DECK_DIR, DECK_FILE)) ? null
    : `Quarto rendered ${SOURCE}, but not to ${DECK_FILE} beside it (an output-dir in _quarto.yml?). PinDeck needs the HTML next to its source.`;
}
let startRenderError = null;   // a failed render at start with an older output: PinDeck opens that, the assistant fixes the source
if (SOURCE && !LOGIN) {
  if (!QUARTO.path) { console.error(`${SOURCE} is a Quarto deck, and Quarto is not installed (${QUARTO.reason}). Install it from https://quarto.org.`); process.exit(1); }
  const mtime = (f) => { try { return fs.statSync(path.join(DECK_DIR, f)).mtimeMs; } catch { return 0; } };
  if (mtime(DECK_FILE) < mtime(SOURCE)) {
    const failed = renderSync();
    if (failed && !fs.existsSync(path.join(DECK_DIR, DECK_FILE))) { console.error(failed); process.exit(1); }
    if (failed) { console.error(failed + `\nOpening the last render of ${SOURCE}.`); startRenderError = failed; }
  }
}

/* Checks before anything is written: a deck that cannot be opened or saved is left exactly as it is. */
function checkDeck() {
  const file = path.join(DECK_DIR, DECK_FILE);
  if (!fs.existsSync(file)) return `No ${DECK_FILE} in ${DECK_DIR}`;
  const linked = linkProblem(DECK_DIR, DECK_FILE);
  if (linked) return linked + " Nothing was changed.";
  try { fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK); }
  catch { return `${file} cannot be read and written (check its permissions).`; }
  // saving replaces the file through a temporary file next to it, so the folder must be writable too
  try { fs.accessSync(DECK_DIR, fs.constants.W_OK); }
  catch { return `${DECK_DIR} is not writable: PinDeck saves the deck through a temporary file in that folder.`; }
  return null;
}
const homeNote = !FRONT && homeWarning(HOME_DIR);   // behind the front, the front says it
if (homeNote) console.warn(homeNote);
const deckProblem = checkDeck();
if (deckProblem) {
  console.error(`${deckProblem}\n\n${USAGE}`);
  process.exit(1);
}
// reveal.js, or a deck that names its slides: another framework's deck is left exactly as it is (no ids, no state)
const deckAtStart = fs.readFileSync(path.join(DECK_DIR, DECK_FILE), "utf8");
const ENDS_HTML = /<\/html>\s*$/i;
const frameworkProblem = unsupportedMessage(deckAtStart, DECK_FILE);
if (frameworkProblem) {
  console.error(frameworkProblem);
  process.exit(1);
}
/* One PinDeck per deck: two deck servers on one state folder would overwrite each other's chat and undo. The
   one that has the deck open holds STATE_DIR/open.json; a second one says where the deck is open and stops,
   before anything is written. */
const LOCK_FILE = path.join(STATE_DIR, "open.json");
const lockHolder = () => {
  try { const o = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8")); return o.pid !== process.pid && alive(o.pid) ? o : null; } catch { return null; }
};
const openElsewhere = (o) => `${path.join(DECK_DIR, DECK_FILE)} is open in another PinDeck already (${o.url}, process ${o.pid}). ` +
  `Use that one, or stop it first: two PinDecks on one deck would overwrite each other's chat and undo.`;
if (lockHolder()) { console.error(openElsewhere(lockHolder())); process.exit(1); }
/* Runtime files hold the token, the chat and attachments: private to the user. Written only after the
   port is bound (see Start), so a failed start leaves no state behind. The server file (lib/servers.mjs) lets
   pindeck login and cli.mjs find this server; behind the front, login goes to the front (a deck server's port
   is no use to a browser behind a tunnel), and the assistant's CLI gets this server's address. */
let unregister = () => {};
function writeServerInfo() {
  for (const d of [HOME_DIR, STATE_DIR, SHOT_DIR]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const lock = JSON.stringify({ pid: process.pid, url: process.env.PINDECK_FRONT_URL || ORIGIN });
  try { fs.writeFileSync(LOCK_FILE, lock, { flag: "wx", mode: 0o600 }); }
  catch (e) {
    if (e.code !== "EEXIST") throw e;
    const other = lockHolder();
    if (other) throw Object.assign(new Error(openElsewhere(other)), { plain: true });
    fs.writeFileSync(LOCK_FILE, lock, { mode: 0o600 });   // left by a PinDeck that is gone
  }
  unregister = registerServer(HOME_DIR, { url: ORIGIN, token: TOKEN, key: deckKey, deckDir: DECK_DIR, deckFile: DECK_FILE,
    ...(FRONT ? { behindFront: true } : {}) });
}
/* On exit: only our own files, never those of a PinDeck started since for this or another deck. */
function removeServerInfo() {
  unregister();
  try { if (JSON.parse(fs.readFileSync(LOCK_FILE, "utf8")).pid === process.pid) fs.rmSync(LOCK_FILE, { force: true }); } catch {}
}

/* ---- Small helpers --------------------------------------------------------------- */
const MIME = { html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", json: "application/json", svg: "image/svg+xml", png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", wav: "audio/wav", mp3: "audio/mpeg",
  ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", pdf: "application/pdf", md: "text/plain; charset=utf-8" };
const hash = (s) => crypto.createHash("sha1").update(s).digest("hex");
const readDeck = (f) => { try { return fs.readFileSync(path.join(DECK_DIR, f), "utf8"); } catch { return null; } };
/* A deck made without reveal.js names its slides with <meta name="pindeck:slides"> (null for reveal.js) and
   their size with <meta name="pindeck:size">. Read from the deck as it is now, so a changed tag counts from
   the next headless run or Claude session. Headless Chrome opens such a deck at the slide size, so a
   screenshot is the slide itself. */
function deckSlides() {
  const tree = parse(readDeck(DECK_FILE) || "");
  const selector = slideSelector(tree);
  return { selector, size: (selector && deckSize(tree)) || { width: 1280, height: 720 } };
}
/* Why the deck no longer names slides PinDeck can use (a tag changed while PinDeck runs), or null: the
   start-up check's message, which the editor shows and Claude is told */
function deckProblemNow() {
  const html = readDeck(DECK_FILE);
  return (html != null && unsupportedMessage(html, DECK_FILE)?.replace(/ Nothing was changed\.$/, "")) || null;
}
let deckNow = { selector: deckSlides().selector, problem: null };   // for the editor; kept current by scheduleFlush
const ourWrites = new Map(); // file -> { hash, manual } of what we wrote, to tell our writes from others
function writeDeck(f, content, manual = false) {
  ourWrites.set(f, { hash: hash(content), manual });
  writeAtomic(path.join(DECK_DIR, f), content);
}
/* A file PinDeck itself writes or deletes in the deck folder (an upload, a picture, an export, a file Undo
   brings back or removes) must be there once symlinks are followed: a figures/ or export/ that links
   elsewhere is not written through, as serving refuses to read through it. */
function deckPath(rel) {
  const abs = path.join(DECK_DIR, rel);
  let p = abs;
  while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  const real = realOr(p), deck = realOr(DECK_DIR);
  if (real !== deck && !real.startsWith(deck + path.sep))
    throw Object.assign(new Error(`${rel} leads out of the deck folder (through a symlink): PinDeck does not write or delete there.`), { status: 409 });
  return abs;
}
const removeDeckFile = (rel) => fs.rmSync(deckPath(rel), { force: true });
/* Other files PinDeck writes into the deck (uploads, imported pictures, undo/redo of deleted files) */
function writeDeckFile(rel, data, manual = true) {
  const abs = deckPath(rel);
  state.turn?.touched.add(rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  ourWrites.set(rel, { hash: hash(data.toString("utf8")), manual });   // manual: no slide reload for a new file
  writeAtomic(abs, data);
}
const snapshot = (files) => Object.fromEntries(files.map((f) => [f, readDeck(f)]));
/* A change (a Claude turn or a hand edit) keeps each file it touched as it was before and after: text as
   a string, or as a Buffer from a scan of the whole deck (null: the file did not exist). */
const changeFiles = (t) => [...new Set([...Object.keys(t.before), ...Object.keys(t.after)])];
const isText = (v) => v == null || typeof v === "string" || !v.includes(0);
const asText = (v) => (v == null ? "" : String(v));
const isAs = (rel, v) => sameContent(path.join(DECK_DIR, rel), v ?? null);
function putDeckFile(rel, v) {   // undo and redo: back to v (null: remove the file)
  if (v == null) return removeDeckFile(rel);
  fs.mkdirSync(path.dirname(path.join(DECK_DIR, rel)), { recursive: true });
  writeDeck(rel, v);
}
function fileChange(rel, before, after) {
  if (!isText(before) || !isText(after)) return { file: rel, added: 0, removed: 0, binary: true };
  const d = unifiedDiff(asText(before), asText(after), rel);
  return { file: rel, added: d.added, removed: d.removed };
}
const fileDiff = (rel, before, after) => (!isText(before) || !isText(after)
  ? `Binary file ${rel} ${before == null ? "added" : after == null ? "deleted" : "changed"}`
  : unifiedDiff(asText(before), asText(after), rel).text);
/* The revision of the editable files: sent with every API answer, checked on the editor's changes */
const deckRev = () => revision(DECK_DIR, EDITABLE);
const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json", "x-deck-rev": deckRev() });
  res.end(JSON.stringify(obj));
};
/* A change from the editor made on files that have changed since it loaded them: refused (409), nothing
   written. The editor keeps the user's text and reloads. Requests without a revision (older tabs, the
   notes sent while the tab closes) are not checked. */
function staleEdit(res, b) {
  if (b.rev == null || b.rev === deckRev()) return false;
  json(res, 409, { code: "stale", rev: deckRev(),
    error: "The deck changed outside PinDeck since this slide was shown, so your change was not saved. The slide has been reloaded." });
  return true;
}
const text = (res, code, s) => { res.writeHead(code, { "content-type": "text/plain; charset=utf-8" }); res.end(s); };
async function body(req) {
  let s = "";
  req.setEncoding("utf8");
  for await (const c of req) { s += c; if (s.length > 5e6) throw new Error("body too large"); }
  return s ? JSON.parse(s) : {};
}
function safeJoin(base, rel) {
  const p = path.resolve(base, "." + path.posix.normalize("/" + decodeURIComponent(rel)));
  return p === base || p.startsWith(base + path.sep) ? p : null;
}

/* ---- Server-sent events ------------------------------------------------------------ */
const clients = new Set();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 20000);

/* ---- Element ids ----------------------------------------------------------------------- */
let backedUp = false;
function runEidPass() {
  const html = readDeck(DECK_FILE);
  if (html == null) return { changed: false, assigned: [] };   // being replaced by another program: next time
  const r = assignEids(html);
  if (r.changed) {
    if (!backedUp) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      fs.mkdirSync(path.join(STATE_DIR, "backups"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(STATE_DIR, "backups", `index-${ts}.html`), html, { mode: 0o600 });
      backedUp = true;
    }
    writeDeck(DECK_FILE, r.html);
    refreshGit();
  }
  return r;
}

/* With the "pindeck-ids" git filter (`node cli.mjs git-setup`) git strips the ids from commits and
   diffs. But git lists a file as modified whenever its size differs from what it recorded, without
   comparing contents, and adding ids changes the size. So after adding ids PinDeck re-records the file
   in git (`git add`), but only when that changes nothing: its content without ids must equal what git
   already has staged. A file with real edits is left alone and shows as modified, as it should. */
let gitFilter = null;   // null: not checked yet
const git = (args, cb) => execFile("git", ["-C", DECK_DIR, ...args], { encoding: "utf8" }, (err, out) => cb(err, (out || "").trim()));
function refreshGit() {
  // another git command (an IDE's `git status`) may hold the index lock: try again a few times, checking afresh
  const run = (tries = 3) => git(["hash-object", `--path=${DECK_FILE}`, DECK_FILE], (e1, cleaned) => {
    if (e1 || !cleaned) return;
    git(["ls-files", "-s", "--", DECK_FILE], (e2, entry) => {
      const staged = entry.split(/\s+/)[1];
      if (!e2 && staged === cleaned) git(["add", "--", DECK_FILE], (e3) => { if (e3 && tries > 1) setTimeout(() => run(tries - 1), 300); });
    });
  });
  if (gitFilter === null) {
    git(["check-attr", "filter", "--", DECK_FILE], (err, out) => {
      gitFilter = !err && /: filter: pindeck-ids$/.test(out);
      if (gitFilter) run();
    });
  } else if (gitFilter) run();
}
function slideList() {
  const html = readDeck(DECK_FILE);
  return findSlides(parse(html)).map((s, index) => ({ index, eid: s.attrs["data-eid"]?.value || null, id: s.attrs.id?.value || null }));
}
function resolveSlide(spec) {
  const slides = slideList();
  if (!spec || spec === "current") return slides[state.current?.index ?? 0] || slides[0];
  if (/^\d+$/.test(spec)) return slides[+spec - 1];
  // or the slide's own id attribute (Quarto's heading anchor, which stays when the title changes)
  return slides.find((s) => s.eid === spec) || slides.find((s) => s.id === spec) || slides.find((s) => s.eid && s.eid.startsWith(spec));
}

/* ---- Headless Chrome (screenshots, and layout when no editor tab is open) --------------- */
const CHROME = CAPS.chromePath;   // null when Chrome features are unavailable (see lib/capabilities.mjs)
/* Headless Chrome on macOS often lingers long after it has written its output, so we
   watch the output and stop Chrome as soon as `done(stdout, stderr)` says we have it. */
let chromeSeq = 0;
/* The page gets the window's size too. Chrome lays it out about 87 px shorter than the window (room for
   a toolbar it does not draw) and grows it only for the screenshot itself, too late for some versions
   to lay the slide out again, so shot and dump lay the deck out for this size (see bridge.js). As vw and
   vh, not width and height: reveal.js reads the page address's query as configuration, so those would
   replace the deck's own slide size. */
function sized(url, size) {
  const u = new URL(url);
  u.searchParams.set("vw", size.width);
  u.searchParams.set("vh", size.height);
  return u.href;
}
function chrome(args, done, signal) {
  if (!CHROME) return Promise.reject(new Error(`Screenshots are not available: ${CAPS.screenshot.reason}.`));
  return new Promise((resolve, reject) => {
    // a profile per run: concurrent runs must not share one
    const profile = path.join(STATE_DIR, "chrome", `p${process.pid}-${++chromeSeq}`);
    const { size } = deckSlides();
    const proc = spawn(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", ...ROOT_ARGS,
      "--no-default-browser-check", "--disable-extensions", "--mute-audio", `--user-data-dir=${profile}`,
      `--window-size=${size.width},${size.height}`, "--force-device-scale-factor=1", "--virtual-time-budget=5000",
      ...args.map((a) => a.startsWith(ORIGIN + "/") ? chromeStart(profile, sized(a, size)) : a)]);
    let out = "", err = "", finished = false;
    const finish = (fn, v) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      proc.kill("SIGKILL");
      setTimeout(() => fs.rm(profile, { recursive: true, force: true }, () => {}), 500);
      fn(v);
    };
    const check = () => { if (done(out, err)) finish(resolve, out); };
    proc.stdout.on("data", (d) => { out += d; check(); });
    proc.stderr.on("data", (d) => { err += d; check(); });
    proc.on("error", (e) => finish(reject, e));
    // "close", not "exit": at exit Chrome's last output (the line saying the file is written) may still be unread
    proc.on("close", () => (done(out, err) ? finish(resolve, out)
      : finish(reject, new Error(`Chrome exited without output${chromeReason(err) ? `: ${chromeReason(err)}` : "."}`))));
    const timer = setTimeout(() => finish(reject, new Error("Chrome timed out.")), 25000);
    signal?.addEventListener("abort", () => finish(reject, new Error("Stopped.")), { once: true });
  });
}
const deckUrl = (mode, params = {}) =>
  `${ORIGIN}${VIEW}${DECK_PAGE}?` + new URLSearchParams({ editor: mode, showHiddenSlides: "true", ...params });
/* A screenshot of a slide with the pins of a message on it: those the message carries when the user asks for
   one, those of the latest message when the assistant does (cli.mjs shot). Never pins the editor no longer
   shows, or another tab's. */
async function takeShot(slide, pins = state.lastPins, signal) {
  pins = pins.filter((p) => p.slide?.eid === slide.eid).map((p) => ({ n: p.n, eid: p.eid, at: p.at, point: p.point }));
  const out = path.join(SHOT_DIR, `${slide.eid.replace(/[^\w-]/g, "_")}-${Date.now()}.png`);
  await chrome([`--screenshot=${out}`, deckUrl("shot", { slide: slide.eid, pins: JSON.stringify(pins) })],
    (_o, err) => /bytes written to file/.test(err) && fs.existsSync(out), signal);
  if (!fs.existsSync(out)) throw new Error("Chrome did not write the screenshot.");
  // keep the folder small
  const old = fs.readdirSync(SHOT_DIR).map((f) => path.join(SHOT_DIR, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs).slice(40);
  old.forEach((f) => fs.rmSync(f, { force: true }));
  return out;
}
async function measureHeadless(slide) {
  const dom = await chrome(["--dump-dom", deckUrl("dump", { slide: slide.eid })], (o) => /<\/html>\s*$/i.test(o));
  const m = /<script id="__editor_layout" type="application\/json">([\s\S]*?)<\/script>/.exec(dom);
  if (!m) throw new Error("Headless layout measurement failed.");
  const r = JSON.parse(m[1]);
  if (r.error) throw new Error(r.error);
  return r;
}

/* Measuring in the editor tab is fast and is exactly what the user sees. */
const pending = new Map();
let measureSeq = 0;
function measureInEditor(slide) {
  if (!clients.size) return Promise.reject(new Error("no editor tab"));
  const id = ++measureSeq;
  broadcast("measure", { id, index: slide.index, eid: slide.eid });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error("editor did not answer")); }, 8000);
    pending.set(id, { resolve, reject, t });
  });
}
const measure = (slide) => measureInEditor(slide).catch((e) => {
  if (CAPS.headlessLayout.available) return measureHeadless(slide);
  throw Object.assign(new Error(`Layout needs the editor open in a browser (${e.message}); ` +
    `headless layout is not available: ${CAPS.headlessLayout.reason}.`), { status: 503 });
});

/* PDF export. handout: one page per slide, build steps in their final state.
   presentation: one page per build step (a slide with two clicks gives three pages).
   Files go to <deck>/export/. One export at a time. */
let exportQueue = Promise.resolve(), snapSeq = 0;
const snapshots = new Map();   // id -> static print layout, served next to the deck page as __pindeck-print-<id>.html
function exportPdf(kind, includeHidden = false) {
  if (!CAPS.pdfExport.available) return Promise.reject(Object.assign(new Error(`PDF export is not available: ${CAPS.pdfExport.reason}.`), { status: 501 }));
  const split = kind === "presentation";
  const name = `${DECK_NAME}-${split ? "presentation" : "handout"}.pdf`;
  const out = path.join(DECK_DIR, "export", name);   // checked when the export runs (deckPath)
  const profile = (step) => path.join(STATE_DIR, "chrome", `pdf-${process.pid}-${Date.now()}-${step}`);
  const run = async () => {
    deckPath(`export/${name}`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const layoutProfile = profile("layout"), printProfile = profile("print");
    const html = await printLayout(CHROME, chromeStart(layoutProfile,
      `${ORIGIN}${VIEW}${DECK_PAGE}?editor=pdf&print-pdf&pdfSeparateFragments=${split}&showHiddenSlides=${!!includeHidden}`), layoutProfile);
    const id = `${process.pid}-${++snapSeq}`;
    snapshots.set(id, html);
    try { await printPdf(CHROME, chromeStart(printProfile, `${ORIGIN}${VIEW}${DECK_BASE}__pindeck-print-${id}.html`), out, printProfile); }
    finally { snapshots.delete(id); }
    return { kind: split ? "presentation" : "handout", path: out, rel: path.relative(DECK_DIR, out),
      url: `deck/export/${encodeURIComponent(name)}`, bytes: fs.statSync(out).size };
  };
  const job = exportQueue.then(run, run);
  exportQueue = job.catch(() => {});
  return job;
}

/* ---- Chat state and the selected backend session --------------------------------------------- */
const CHAT_FILE = path.join(STATE_DIR, "chat.json");
const state = {
  chat: [], seq: 0, busy: false, model: MODEL || null, switching: false, preparing: null, sessionId: null, provider: "claude", handover: "", sessionArchive: [],
  turns: [], redo: [], turn: null, notes: [], lastPins: [], current: null,
  conversation: 1,   // counts the conversations of this run: a new chat or another provider starts the next
  uploads: new Set(),   // files uploaded for the next message; removable until it is sent
  pdfFigures: new Set(),   // figures/ files written by pdf-figure, which it may overwrite
};
try {
  const saved = JSON.parse(fs.readFileSync(CHAT_FILE, "utf8"));
  Object.assign(state, { chat: saved.chat || [], seq: saved.seq || 0, sessionId: saved.sessionId || null, provider: saved.provider || "claude",
    handover: saved.handover || "", sessionArchive: saved.sessionArchive || [], saved: saved.settings || null, hasChat: true });
} catch {}
/* Saved shortly after the last change, in one atomic write: overlapping writes could leave a broken file. */
let chatTimer = null;
function writeChat() {
  clearTimeout(chatTimer);
  chatTimer = null;
  try {
    writeAtomic(CHAT_FILE, JSON.stringify({ chat: state.chat.slice(-400), seq: state.seq, sessionId: state.sessionId,
      provider: state.provider, handover: state.handover, sessionArchive: state.sessionArchive.slice(-50),
      settings: deckSettings ?? undefined }));
  } catch (e) { console.error(e.message); }
}
const saveChat = () => { chatTimer ??= setTimeout(writeChat, 100); };
function addEntry(entry) {
  entry.id = ++state.seq;
  entry.time = Date.now();
  state.chat.push(entry);
  broadcast("chat", entry);
  saveChat();
  return entry;
}
const liveTurns = () => state.turns.filter((t) => !t.undone);
const changeLabel = (t) => (t ? (t.kind === "manual" ? t.label : "AI change") : null);
/* Provider, model and effort belong to each deck, with its conversation: saved in its chat.json when chosen
   in the menu, so another deck's choice never moves this deck's conversation to another backend. config.json
   holds the last choice, which a new deck starts with, and each model's preferred effort. --provider and
   --model apply to this run only. The v3 preview uses its own state directory so v2 can keep running. */
const CONFIG_FILE = path.join(HOME_DIR, "config.json");
const isObject = (o) => !!o && typeof o === "object" && !Array.isArray(o);
function readConfig(warn = false) {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    if (isObject(c)) return c;
    if (warn) console.warn(`${CONFIG_FILE} does not hold settings ({ ... }); using the defaults.`);
  } catch (e) { if (warn && e.code !== "ENOENT") console.warn(`${CONFIG_FILE} is not valid JSON; using the defaults.`); }
  return {};
}
const preferencesOf = (c) => Object.fromEntries(Object.entries(isObject(c.effortPreferences) ? c.effortPreferences : {}).filter(([, v]) => typeof v === "string"));
const fileConfig = readConfig(true);
let effortPreferences = preferencesOf(fileConfig);
const defaults = migrateSettings(fileConfig);
// the legacy single effort (v2): the preference of the model it was chosen for
if (fileConfig.effort && defaults.model) effortPreferences[`${defaults.provider}:${defaults.model}`] ??= defaults.effort;
let deckSettings = isObject(state.saved) && PROVIDERS.includes(state.saved.provider) ? migrateSettings(state.saved) : null;
const settings = deckSettings ? { ...deckSettings }
  // a chat saved before decks kept their own settings: its provider, with that provider's default model
  : state.hasChat && state.provider !== defaults.provider ? { provider: state.provider, model: state.provider === "claude" ? "sonnet" : "", effort: null }
  : { ...defaults };
const ownSettings = { ...settings };   // without --provider and --model, which apply to this run only
const startNotices = [];   // added to the chat once the port is bound (a failed start writes nothing)
if (PROVIDER) {
  if (!PROVIDERS.includes(PROVIDER)) { console.error(`Unknown provider "${PROVIDER}": use claude or codex.\n\n${USAGE}`); process.exit(2); }
  if (PROVIDER !== settings.provider) Object.assign(settings, { provider: PROVIDER, model: PROVIDER === "claude" ? "sonnet" : "", effort: null });
}
if (MODEL && MODEL !== settings.model) Object.assign(settings, { model: MODEL, effort: null });   // this run only, not saved
if (settings.effort == null) settings.effort = effortPreferences[`${settings.provider}:${settings.model}`] ?? null;
// A saved conversation belongs to its provider: --provider for another one starts a new conversation, and says so
if (state.provider !== settings.provider && (state.sessionId || state.chat.length)) {
  if (state.sessionId) state.sessionArchive.push({ provider: state.provider, id: state.sessionId });
  state.sessionId = null; state.handover = "";
  const why = PROVIDER === settings.provider ? `for this run (--provider ${PROVIDER})` : "(this deck's own choice)";
  startNotices.push({ kind: "notice", fresh: true, text: `Switched to ${providerName(settings.provider)} ${why} · New conversation.` });
}
state.provider = settings.provider;
/* Asset roots (--asset-root, and "assetRoots" in config.json): folders outside the deck whose files the
   deck may use. The outermost one that contains the deck is served at /files/, with the deck page inside
   it, so a relative path such as ../shared/style.css reaches its file. Every file served, from the deck
   or from /files/, must really lie (after following symlinks) inside the deck folder or an asset root:
   a symlink that leads anywhere else is refused. */
// on its own a missing one stops the start; behind the front, which lists decks only from roots that exist,
// one that is gone since the front started is left out with a warning, so the deck still opens
const { roots: ASSET_ROOTS, missing: missingRoots } = assetRoots(assetArgs, fileConfig);
for (const r of missingRoots) {
  if (!FRONT) { console.error(`Asset root ${r} is not a folder.\n\n${USAGE}`); process.exit(2); }
  console.warn(`Asset root ${r} is not a folder (any more): left out.`);
}
const within = (dir, p) => p === dir || p.startsWith(dir + path.sep);
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const SERVE_ROOT = ASSET_ROOTS.filter((r) => within(r, DECK_DIR)).sort((a, b) => a.length - b.length)[0] || null;
const ALLOWED_REAL = [DECK_DIR, ...ASSET_ROOTS].map(realOr);
const encPath = (rel) => rel.split(path.sep).filter(Boolean).map(encodeURIComponent).join("/");
/* The deck page's URL, and the folder URL its relative paths resolve against */
const DECK_PAGE = SERVE_ROOT ? `/files/${[encPath(path.relative(SERVE_ROOT, DECK_DIR)), encodeURIComponent(DECK_FILE)].filter(Boolean).join("/")}`
  : `/deck/${encodeURIComponent(DECK_FILE)}`;
const DECK_BASE = DECK_PAGE.slice(0, DECK_PAGE.lastIndexOf("/") + 1);
/* A file to serve: inside its base by path, and inside the deck or an asset root once symlinks are
   followed. null: refuse. A missing file passes, and is answered 404. */
function servable(base, rel) {
  const f = safeJoin(base, rel);
  if (!f) return null;
  let real;
  try { real = fs.realpathSync(f); } catch { return f; }
  return ALLOWED_REAL.some((d) => within(d, real)) ? f : null;
}

let catalog = { claude: { models: [] }, codex: { models: [] } };
let session = null, starting = null;
const status = () => ({ busy: state.busy, switching: state.switching, preparing: !!state.preparing, model: state.model, sessionId: state.sessionId, settings: { ...settings },
  running: !!session?.running, provider: settings.provider, models: catalog, deck: DECK_DIR, deckFile: DECK_FILE,
  chrome: CAPS.screenshot.available, slideSelector: deckNow.selector, deckProblem: deckNow.problem,
  capabilities: publicCapabilities(CAPS), rev: deckRev(), view: VIEW.slice(1) + "/",
  undo: changeLabel(liveTurns().at(-1)), undoId: liveTurns().at(-1)?.id ?? null, redo: changeLabel(state.redo.at(-1)),
  source: SOURCE, rendering: !!rendering, renderError });
/* Pushed to the editors on every change. The model lists (both providers' catalogs) go along only when they
   changed since the last push: the editor keeps the last ones it got. */
let catalogSent = "";
const pushStatus = () => {
  const st = status(), lists = JSON.stringify(catalog);
  if (lists === catalogSent) delete st.models;
  catalogSent = lists;
  broadcast("status", st);
};

const systemPrompt = fs.readFileSync(path.join(EDITOR_DIR, "lib/system-prompt.md"), "utf8")
  .replaceAll("{{CLI}}", CLI_CMD).replaceAll("{{DECK}}", DECK_FILE) + capabilityPrompt(CAPS, CLI_CMD) +
  // a template's own notes usually say index.html; other decks may share this folder
  (NAMED ? `\n\n## This deck's file\nThe slides are in ${DECK_FILE}. Where the deck's notes below say index.html, they mean ` +
    `${DECK_FILE}. Other .html files in this folder are other decks: do not edit them.\n` : "") +
  (ASSET_ROOTS.length ? `\n\n## Files outside the deck folder\nThe deck may use files in ${ASSET_ROOTS.join(", ")}: refer to ` +
    `them with paths relative to ${DECK_FILE} (such as ../shared/style.css). You can read them; do not edit them, ` +
    `other decks may use them too.\n` : "");
/* A Quarto deck: what to edit, and how its output relates to the source */
const quartoInstructions = () => SOURCE ? `\n\n## This deck is made with Quarto
${DECK_FILE} is rendered by Quarto from ${SOURCE}: it is build output, locked, and overwritten by every render. Make every ` +
  `change in ${SOURCE} (Quarto Markdown: \`##\` headings start slides and become the slides' id attributes, \`::: {.notes}\` holds ` +
  `speaker notes, \`::: {.incremental}\` and \`. . .\` make build steps, \`{ojs}\` cells are Observable JS; when you change a ` +
  `slide's title, keep its id by adding \`{#<old id>}\` to the heading, so comments and links still find the slide), or in the files it uses ` +
  `(its .scss theme, figures). Where these instructions say to edit ${DECK_FILE} or theme.css, edit ${SOURCE} or its stylesheet ` +
  `instead. Pins and element ids (data-eid) name elements of the rendered HTML: read ${DECK_FILE} to see what they are, then ` +
  `find the matching text in ${SOURCE}. PinDeck renders after every change you save; ${CLI_CMD} shot, layout and slides wait ` +
  `for that render, and report Quarto's error if it fails. Interactive OJS output is drawn in the browser, so screenshots show it ` +
  `only once its libraries have loaded.\n` + (BRANDS.length ? `The deck's look comes from a Quarto format extension (` +
  BRANDS.map((b) => b.replace(/\/brand\.css$/, "/")).join(", ") + `): read its README.md for the slide layouts and classes. ` +
  `Its brand.css and vendor/ are locked, like brand.css in an HTML deck; its theme.css takes the talk's own styles.\n` : "") : "";
/* For a deck made without reveal.js: what its slides are, from its selector as it is at each session start */
function slidesInstructions() {
  const { selector } = deckSlides();
  return selector ? `\n\n## Slides of this deck\nThis deck is not made with reveal.js: its slides are the elements matching the ` +
    `CSS selector \`${selector}\` (<meta name="pindeck:slides">), and the deck's own script shows them. Where these ` +
    `instructions say <section> or reveal.js, read an element matching that selector, and that script. A new slide is ` +
    `a new such element next to the others; keep the pindeck meta tags. Hidden slides (data-visibility="hidden") are ` +
    `left out of PinDeck's PDF exports; whether presenting skips them depends on the deck's script.\n` : "";
}
/* What Claude may never change, whatever the edit rules allow: the locked brand files, vendored libraries,
   git's own files, and other decks in this folder (a named deck shares its folder with them). Deny rules
   win over allow rules; a locked file changed anyway is restored after the turn (lock 2 in finishTurn). */
function lockedPaths() {
  const { files, folders } = otherDecks();
  return [...LOCKED, "vendor/**", ...BRANDS.map((b) => b.replace(/brand\.css$/, "vendor/**")), ".git", ".git/**", ".pindeck", ".pindeck/**", ...OUTPUTS.flatMap((o) => [o, `${o}/**`]), ...files, ...folders.map((f) => `${f}/**`)];
}
/* The other decks in this deck's folder: its other .html files, and the subfolders that hold a deck of their
   own (as the deck menu lists them). Neither the assistant nor this deck's undo touches them. */
function otherDecks() {
  let files = [];
  try { files = fs.readdirSync(DECK_DIR).filter((f) => /\.html$/i.test(f) && f !== DECK_FILE); } catch {}
  const folders = [...new Set(listDecks([DECK_DIR]).filter((d) => !d.problem && d.dir !== DECK_DIR)
    .map((d) => path.relative(DECK_DIR, d.dir).split(path.sep).join("/")))];
  return { files, folders };
}
const scanDeck = () => { const { files, folders } = otherDecks(); return scanFiles(DECK_DIR, { skip: [...files, ...folders, ...OUTPUTS] }); };

/* Decks that share a folder share its files (theme.css, figures/): while the assistant of one works, that of
   another may change them too. Each deck server keeps the times of its turns in a file of its own under
   turns/<folder>/; a turn that overlapped another deck's keeps only the files its own assistant said it wrote. */
const TURNS_DIR = path.join(HOME_DIR, "turns", hash(DECK_DIR).slice(0, 12));
const TURNS_FILE = path.join(TURNS_DIR, `${deckKey}.json`);
let turnTimes = [];   // [{ start, end }] of this deck's recent turns
function logTurnTime(t) {
  const now = Date.now();
  turnTimes = turnTimes.filter((x) => x === t || (x.end ?? now) > now - 3600000).slice(-20);
  if (!turnTimes.includes(t)) turnTimes.push(t);
  try {
    fs.mkdirSync(TURNS_DIR, { recursive: true, mode: 0o700 });
    writeAtomic(TURNS_FILE, JSON.stringify({ deck: DECK_FILE === "index.html" ? path.basename(DECK_DIR) : DECK_FILE, pid: process.pid, turns: turnTimes }));
  } catch (e) { console.error(e.message); }
}
/* The other decks whose assistant worked in this folder at some time since start: their names */
function othersWorkedSince(start) {
  const now = Date.now(), names = [];
  let files = [];
  try { files = fs.readdirSync(TURNS_DIR).filter((f) => f.endsWith(".json") && f !== `${deckKey}.json`); } catch {}
  for (const f of files) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(TURNS_DIR, f), "utf8"));
      const running = alive(o.pid);
      // a turn still open in a server that is gone ended when that server did, at the latest
      if (o.turns.some((x) => (x.end ?? (running ? now : x.start)) >= start)) names.push(o.deck);
    } catch {}
  }
  return names;
}
/* Claude Code loads no settings files (--setting-sources ""): an allow rule in the user's, the deck's
   or a parent repo's settings would let Claude run more than PinDeck grants (and the user's hooks and
   MCP servers have no place in a slide editor). That also skips CLAUDE.md files, so the deck's own go
   into the system prompt instead, read afresh at each session start: CLAUDE.md and AGENTS.md (the name
   other coding agents read), with their @path imports (lib/instructions.mjs). Parent folders' files are
   not loaded; a deck imports shared rules explicitly. The CLI path written there becomes this server's
   command (useCliCommand). */
function deckInstructions() {
  return ["CLAUDE.md", "AGENTS.md"].map((name) => {
    const s = readInstructions(path.join(DECK_DIR, name));
    return s ? `\n\n## The deck's ${name}\n${useCliCommand(s, CLI_CMD)}\n` : "";
  }).join("");
}
// a function: ORIGIN is known only once the port is bound
const agentEnv = () => ({ DECK_EDITOR_URL: ORIGIN, DECK_EDITOR_TOKEN: TOKEN });
const agentTools = createDeckTools({ deckDir: DECK_DIR, deckFile: DECK_FILE, readDirs: [SHOT_DIR, PDF_DIR, ...ASSET_ROOTS],
  locked: lockedPaths, cliFile: path.join(EDITOR_DIR, "cli.mjs"), pdfTextFile: path.join(EDITOR_DIR, "lib/pdf-text.jxa.js"),
  env: agentEnv });
const codexInstructions = () => systemPrompt.replace(/## Attached files[\s\S]*?## Hand edits/, `## Tools and attachments
Figures and audio are already saved under figures/. Keep their paths and use the deck's existing figure/audio patterns. Do not rename or move attachments.
Use pindeck_read for text files, images and PDF pages (supply page: 1, then further pages as needed).
Use pindeck_edit for exact replacements in ${DECK_FILE}, theme.css and the deck's other files, and pindeck_write to create a new file in the deck folder. Never change brand.css.
Use pindeck_command with separate command and args for layout, shot, slides, element (the HTML of data-eid ids), pdf, pdf-figure, resolve or reply.
Do not use shell commands, native file edits, or other tools to bypass these restrictions.
When context mentions Read, use pindeck_read. Read screenshots with pindeck_read.
Read README.md and the deck instructions below for conventions. Use layout after every visual change.
PDF tables should be reconstructed as HTML; pdf-figure renders figures. Audio is embedded by path.

## Hand edits`) + slidesInstructions() + quartoInstructions() + deckInstructions();
function makeSession(choice) {
  let initial = null;
  const options = {
    cwd: DECK_DIR,
    env: agentEnv,
    onEvent: ev => {
      if (ev.type === "system" && ev.subtype === "init") initial = ev;
      if (session === agent) handleEvent(ev);
    },
    onExit: error => {
      if (session !== agent) return;
      if (state.turn) finishTurn({ error: error.message });
      pushStatus();
    },
  };
  /* Claude Code: any file in the deck folder (Edit rules cover Write too; Write is named as well, to be
     explicit), PinDeck's own commands, never the locked paths. Deny rules win over allow rules. */
  const agent = choice.provider === "codex" ? new CodexSession({ ...options, settings: choice,
    instructions: codexInstructions(), tools: agentTools }) : new ClaudeSession({ ...options,
    // a tool the rules do not allow comes to PinDeck (--permission-prompt-tool stdio), always refused: with the right command if it was the CLI
    denyMessage: (r) => r?.tool_name === "Bash" ? cliRefusal(r.input?.command, CLI_CMD) : null,
    args: () => ["--append-system-prompt", systemPrompt + slidesInstructions() + quartoInstructions() + deckInstructions(),
      "--setting-sources", "", "--strict-mcp-config", "--safe-mode", "--disable-slash-commands",   // no settings files, no MCP servers or connectors
      "--permission-mode", "default", "--permission-prompt-tool", "stdio", "--tools", "Read,Glob,Grep,Edit,Write,Bash",
      "--allowedTools", ...readRules(), "Edit(./**)", "Write(./**)",
      ...["layout", "shot", "slides", "element", "pdf", "pdf-figure", "resolve", "reply"].map(command => `Bash(${CLI_CMD} ${command}:*)`),
      "--disallowedTools", ...lockedPaths().flatMap((f) => [`Edit(./${f})`, `Write(./${f})`]),
      ...(choice.model ? ["--model", choice.model] : []), ...(choice.effort ? ["--effort", choice.effort] : [])],
  });
  agent.initialEvent = () => initial;
  return agent;
}
/* Claude reads what Codex's tools may read (agentTools' readDirs): the deck, screenshots, attached PDFs and
   asset roots, each by its path and its real path ("//" starts an absolute path in a rule) */
function readRules() {
  const dirs = [SHOT_DIR, PDF_DIR, ...ASSET_ROOTS].flatMap((d) => { try { return [d, fs.realpathSync(d)]; } catch { return [d]; } });
  const globs = ["./**", ...new Set(dirs.map((d) => `/${d}/**`))];
  return ["Read", "Glob", "Grep"].flatMap((tool) => globs.map((g) => `${tool}(${g})`));
}
const providerAvailable = (provider) => detectCapabilities()[provider];
/* Every backend process that is stopped is waited for on exit: the discovery helpers, the session a switch
   replaced, the current one. */
const retiring = new Set(), discoveryAgents = new Set();
function retire(agent) {
  if (!agent) return;
  const stopped = agent.stop();
  retiring.add(stopped);
  stopped.finally(() => retiring.delete(stopped));
}
/* What each backend offers. Asking means starting a backend process, so it is done once per provider at a
   time, and the answer is shared: through models.json in the state folder, for the other deck servers too,
   for 10 minutes (Refresh models asks again). A message waits only for its own provider's list. */
const MODELS_FILE = path.join(HOME_DIR, "models.json"), MODELS_TTL = 10 * 60000;
const asking = {};   // provider -> promise of its discovery
function cachedModels() {
  try {
    const c = JSON.parse(fs.readFileSync(MODELS_FILE, "utf8"));
    return Date.now() - c.time < MODELS_TTL && c.catalog && typeof c.catalog === "object" ? c.catalog : {};
  } catch { return {}; }
}
function cacheModels() {
  const ok = Object.fromEntries(Object.entries(catalog).filter(([, c]) => c.models.length && !c.error));
  if (!Object.keys(ok).length) return;
  try { writeAtomic(MODELS_FILE, JSON.stringify({ time: Date.now(), catalog: { ...cachedModels(), ...ok } })); } catch {}
}
function discoverProvider(provider) {
  if (asking[provider]) return asking[provider];
  asking[provider] = (async () => {
    if (!providerAvailable(provider).available) { catalog[provider] = { models: [], error: providerAvailable(provider).reason }; return; }
    const agent = makeSession({ provider, model: "", effort: null });
    discoveryAgents.add(agent);
    try {
      if (provider === "codex") await agent.connect(); else await agent.start();
      catalog[provider] = { models: curateModels(provider, agent.models || []), error: null };
    } catch (e) { catalog[provider] = { models: [], error: e.message }; }
    finally { discoveryAgents.delete(agent); retire(agent); }
  })().finally(() => { delete asking[provider]; });
  return asking[provider];
}
/* providers: which to ask; fresh: ask the backends even when another deck server asked lately */
async function discoverModels({ providers = ["claude", "codex"], fresh = false } = {}) {
  const cached = fresh ? {} : cachedModels();
  await Promise.all(providers.map((p) => {
    if (cached[p]?.models?.length && providerAvailable(p).available) { catalog[p] = cached[p]; return null; }
    return discoverProvider(p);
  }));
  cacheModels();
  pushStatus();
  return catalog;
}
/* The model and effort as they will be used, once the backend has said what it offers: a saved or given
   model it does not offer gives way to its default model (and the chat says so), an effort the model does
   not offer to the model's preferred or default one. Shown before the first message is sent. */
function settle() {
  const { models, error } = catalog[settings.provider];
  if (!models.length || error) return;   // discovery failed: its error answers the next message
  let model = models.find((m) => m.id === settings.model);
  if (!model) {
    model = models.find((m) => m.isDefault) || models.find((m) => m.curated) || models[0];
    if (settings.model) addEntry({ kind: "notice", text: `The model "${settings.model}" is not available from ${providerName(settings.provider)} now: using ${model.label} instead.` });
    Object.assign(settings, { model: model.id, effort: null });
  }
  if (!model.efforts.includes(settings.effort)) {
    const preferred = effortPreferences[`${settings.provider}:${model.id}`];
    settings.effort = model.efforts.includes(preferred) ? preferred : model.defaultEffort ?? null;
  }
}
async function ensureSession() {
  if (starting) return starting;
  if (session?.running || quitting) return;
  const available = providerAvailable(settings.provider);
  if (!available.available) throw new Error(available.reason);
  starting = (async () => {
    if (!catalog[settings.provider].models.length) await discoverModels({ providers: [settings.provider] });
    settle();
    Object.assign(settings, selectModel(catalog, settings, {}));
    // a deck without a choice of its own keeps the one its conversation starts with, not the next one another
    // deck saves in config.json; a run-only --provider or --model is not kept
    if (!deckSettings) {
      deckSettings = PROVIDER || MODEL ? { ...ownSettings } : { provider: settings.provider, model: settings.model, effort: settings.effort };
      saveChat();
    }
    const agent = makeSession({ ...settings });
    session = agent;
    try {
      await agent.start(state.sessionId);
      // the session's own start lists the models too: the freshest list there is
      if (agent.models?.length) { catalog[settings.provider] = { models: curateModels(settings.provider, agent.models), error: null }; cacheModels(); }
      if (session === agent) pushStatus();
    }
    catch (e) { retire(agent); throw e; }
  })().finally(() => { starting = null; });
  return starting;
}
function providerName(p) { return p === "codex" ? "OpenAI / ChatGPT" : "Claude"; }
/* config.json as it is now (another deck may have written it since this one started), with this choice and
   its effort preferences merged in, in one atomic write */
function saveConfig(choice, preferences) {
  const now = readConfig();
  writeAtomic(CONFIG_FILE, JSON.stringify({ ...now, ...choice, effortPreferences: { ...preferencesOf(now), ...preferences } }, null, 2) + "\n");
}
async function changeSettings(requested) {
  if (state.busy || starting) throw new Error("Wait until the current request finishes before switching.");
  effortPreferences = { ...effortPreferences, ...preferencesOf(readConfig()) };   // as other decks left them
  const choice = selectModel(catalog, settings, requested, effortPreferences);
  if (Object.keys(choice).every(k => choice[k] === settings[k])) return;
  const changingProvider = choice.provider !== settings.provider;
  if (changingProvider && !["summary", "fresh"].includes(requested.handover)) throw new Error("Choose whether to pass a summary or start fresh.");
  const old = session;
  // Codex owns a single writer per thread. Model/effort are turn parameters, so keep its writer.
  const reuse = !changingProvider && choice.provider === "codex" && old?.running;
  const candidate = reuse ? old : makeSession(choice);
  state.busy = true; state.switching = true; pushStatus();
  try {
    if (!reuse) await candidate.start(changingProvider ? null : state.sessionId);
    if (!candidate.running) throw new Error("The new backend stopped before it was ready.");
    const summary = changingProvider && requested.handover === "summary" ? handoverSummary(state.chat) : "";
    if (changingProvider && state.sessionId) state.sessionArchive.push({ provider: state.provider, id: state.sessionId });
    const changed = {};   // only the preferences this choice sets: the model left, and the model chosen
    if (settings.effort) changed[`${settings.provider}:${settings.model}`] = settings.effort;
    if (choice.effort) changed[`${choice.provider}:${choice.model}`] = choice.effort;
    try { saveConfig(choice, changed); } catch (e) { console.error(e.message); }
    effortPreferences = { ...effortPreferences, ...changed };
    Object.assign(settings, choice);
    deckSettings = { ...choice };
    state.provider = choice.provider;
    if (changingProvider) { state.sessionId = candidate.sessionId || null; state.handover = summary; state.model = null; state.conversation++; }
    if (reuse) candidate.settings = choice;
    session = candidate;
    if (!reuse && candidate.initialEvent()) handleEvent(candidate.initialEvent());
    if (!reuse) retire(old);
    saveChat();
    addEntry({ kind: "notice", ...(changingProvider && !summary ? { fresh: true } : {}), text: changingProvider
      ? `Switched to ${providerName(choice.provider)} · ${summary ? "Conversation summary will be shared" : "New conversation"}.`
      : `Model: ${choice.model}${choice.effort ? ` · ${choice.effort} effort` : ""}. The conversation continues.` });
  } catch (e) { if (session !== candidate) retire(candidate); throw e; }
  finally { state.busy = false; state.switching = false; pushStatus(); }
}

function toolSummary(name, input = {}) {
  // files outside the deck (screenshots, attached PDFs) by their name only
  const base = (p) => {
    if (!p) return "";
    const r = path.relative(DECK_DIR, p);
    return !r || r.startsWith("..") ? path.basename(p) : r;
  };
  // a picture in the screenshots folder: the chat shows it
  const shotOf = (p) => (p && realOr(path.dirname(path.resolve(p))) === realOr(SHOT_DIR) && SHOT_NAME.test(path.basename(p)) ? { shot: path.basename(p) } : {});
  switch (name) {
    case "pindeck_read": return { name: "Read", detail: base(input.path), ...shotOf(input.path) };
    case "pindeck_edit": case "pindeck_write": return { name: "Edit", detail: base(input.path) };
    case "pindeck_command": return { name: input.command || "Command", detail: (input.args || []).join(" ") };
    case "Read": return { name: "Read", detail: base(input.file_path), ...shotOf(input.file_path) };
    case "Edit": case "MultiEdit": case "Write": return { name: "Edit", detail: base(input.file_path) };
    case "Bash": {
      // a PinDeck command only when the whole command is one: a script that ends in `cli.mjs layout`
      // must show as the script, or a refused script looks like a refused layout check
      const cmd = String(input.command || "").trim();
      const m = cmd.startsWith(CLI_CMD + " ") && cmd.slice(CLI_CMD.length).match(/^\s+([\w-]+)\s*([^\n;&|<>`$]*)$/);
      const names = { shot: "Screenshot", layout: "Check layout", element: "Read element", "pdf-figure": "PDF figure", resolve: "Resolve comment", reply: "Reply to comment" };
      return m ? { name: names[m[1]] || m[1], detail: m[1] === "pdf-figure" ? m[2].trim().replace(/^\S*\//, "") : m[2].trim() }
               : { name: "Run", detail: cmd.split("\n")[0].slice(0, 80) };
    }
    case "Glob": case "Grep": return { name, detail: input.pattern || "" };
    default: return { name, detail: "" };
  }
}
const toolEntries = new Map(); // tool_use_id -> entry
// the tools that write a file, and the argument that names it (Claude's, then those of PinDeck's Codex bridge)
const WRITES = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path",
  pindeck_edit: "path", pindeck_write: "path" };
const DECK_REAL = realOr(DECK_DIR);
const deckRel = (p) => {
  const abs = path.resolve(DECK_DIR, p);
  const rel = path.relative(abs.startsWith(DECK_REAL + path.sep) ? DECK_REAL : DECK_DIR, abs);
  return rel.split(path.sep).join("/");
};
function handleEvent(ev) {
  if (ev.type === "system" && ev.subtype === "init") {
    state.model = ev.model || state.model;
    state.sessionId = ev.session_id;
    saveChat();
    pushStatus();
  } else if (ev.type === "assistant" && state.turn) {
    for (const b of ev.message?.content || []) {
      if (b.type === "text" && b.text.trim()) addEntry({ kind: "assistant", text: b.text.trim() });
      if (b.type === "tool_use") {
        toolEntries.set(b.id, addEntry({ kind: "tool", ...toolSummary(b.name, b.input) }));
        const file = WRITES[b.name] && b.input?.[WRITES[b.name]];
        if (typeof file === "string") state.turn.touched.add(deckRel(file));
      }
    }
  } else if (ev.type === "user" && state.turn) {
    for (const b of ev.message?.content || []) {
      if (b.type === "tool_result" && b.is_error) {
        const e = toolEntries.get(b.tool_use_id);
        const msg = (Array.isArray(b.content) ? b.content.map((c) => c.text || "").join(" ") : String(b.content || "")).slice(0, 200);
        if (e) { e.error = msg; broadcast("chat-update", e); }
      }
    }
  } else if (ev.type === "result" && state.turn) {
    finishTurn({
      error: ev.is_error && ev.subtype !== "success" ? (ev.subtype === "error_during_execution" ? "Stopped." : ev.result || ev.subtype) : null,
      cost: ev.total_cost_usd, duration: ev.duration_ms,
      denials: (ev.permission_denials || []).map((d) => toolSummary(d.tool_name, d.tool_input)),
    });
  }
}

function startTurn(promptText, userEntry) {
  // every deck file as it is now: the assistant may change any of them (not brand.css or vendor/), and undo
  // takes back all it changed
  state.turn = { id: userEntry.id, before: snapshot([...EDITABLE, ...LOCKED]), gitConfig: readDeck(".git/config"), hadGit: fs.existsSync(path.join(DECK_DIR, ".git")), scan: scanDeck(), touched: new Set(),
    time: { start: Date.now(), end: null } };
  logTurnTime(state.turn.time);
  state.busy = true;
  pushStatus();
  const turn = state.turn;
  const context = state.handover ? state.handover + "\n\n" + promptText : promptText;
  ensureSession().then(async () => {
    if (state.turn !== turn || turn.cancelled) return;
    const sendingSession = session;
    await session.send([{ type: "text", text: context }]);
    if (session === sendingSession) { state.handover = ""; saveChat(); }
  }).catch(e => { if (state.turn === turn) finishTurn({ error: e.message }); });
}

function finishTurn({ error, cost, duration, denials = [] }) {
  const turn = state.turn;
  state.turn = null;
  state.busy = false;
  if (!turn) return pushStatus();
  // Lock 2: restore any locked file that changed during the turn
  const restored = [];
  for (const f of LOCKED) {
    const now = readDeck(f);
    if (now === turn.before[f]) continue;
    if (turn.before[f] != null) writeDeck(f, turn.before[f]);
    else fs.rmSync(path.join(DECK_DIR, f), { force: true });   // a locked file that the assistant created
    restored.push(f);
  }
  // .git/config can make git run commands (filters, fsmonitor), and PinDeck runs git after the id pass: an
  // assistant must not change it, by whatever path or spelling it got there
  if (readDeck(".git/config") !== turn.gitConfig) {
    try {
      if (turn.gitConfig == null) fs.rmSync(path.join(DECK_DIR, ".git/config"), { force: true });
      else fs.writeFileSync(path.join(DECK_DIR, ".git/config"), turn.gitConfig);
      restored.push(".git/config");
    } catch (e) { console.error(e.message); }
  }
  // a .git file ("gitdir: elsewhere") points git at another config, which the check above does not see
  const dotGit = path.join(DECK_DIR, ".git");
  if (!turn.hadGit && fs.lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory() === false) {
    fs.rmSync(dotGit, { force: true });
    restored.push(".git");
  }
  toolEntries.clear();
  const eid = runEidPass();
  const found = scanChanges(turn.scan, scanDeck());
  // another deck's assistant worked in this folder meanwhile: only what this one wrote (and its deck file)
  const others = othersWorkedSince(turn.time.start);
  turn.time.end = Date.now();
  logTurnTime(turn.time);
  const ours = (rel) => !others.length || rel === DECK_FILE || turn.touched.has(rel);
  const changed = Object.fromEntries(Object.entries(found.changed).filter(([rel]) => ours(rel)));
  const tooLarge = found.tooLarge.filter(ours);
  const notOurs = [...Object.keys(found.changed), ...found.tooLarge].filter((rel) => !ours(rel));
  const before = {}, after = {};
  for (const [rel, c] of Object.entries(changed)) { before[rel] = c.before; after[rel] = c.after; }
  // the deck file and theme.css first, then the rest by name
  const order = (rel) => (EDITABLE.includes(rel) ? EDITABLE.indexOf(rel) : EDITABLE.length);
  const files = Object.keys(changed).sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((rel) => fileChange(rel, before[rel], after[rel]));
  // after a hand-off: imported pictures that the assistant replaced (nothing refers to them any more) are
  // deleted; undo brings them back with the turn
  const deletedFiles = [];
  for (const rel of turn.importedFiles || []) {
    const abs = path.join(DECK_DIR, rel);
    if (!fs.existsSync(abs) || EDITABLE.some((f) => (readDeck(f) || "").includes(rel))) continue;
    deletedFiles.push({ rel, data: fs.readFileSync(abs) });
    fs.rmSync(abs, { force: true });
  }
  const t = { id: turn.id, kind: "agent", provider: settings.provider, conversation: state.conversation, before, after, files, deletedFiles, undone: false };
  const kept = files.length || deletedFiles.length;
  if (kept) { state.turns.push(t); state.redo = []; }
  addEntry({ kind: "turn", turnId: kept ? t.id : null, files, error, cost, duration,
    denials, restored, newIds: eid.assigned.length });
  if (deletedFiles.length) addEntry({ kind: "notice", text: `Removed ${deletedFiles.map((f) => f.rel).join(", ")}: replaced, and no longer used.` });
  if (notOurs.length) addEntry({ kind: "notice", text: `${notOurs.join(", ")} changed during this turn while the assistant of ` +
    `${others.join(", ")} was working in this folder too, and the assistant here did not say it wrote ${notOurs.length > 1 ? "them" : "it"}: ` +
    `not part of this change (Undo leaves ${notOurs.length > 1 ? "them" : "it"} as ${notOurs.length > 1 ? "they are" : "it is"}).` });
  if (tooLarge.length) addEntry({ kind: "notice", text: `${tooLarge.join(", ")} changed in this turn but ${tooLarge.length > 1 ? "are" : "is"} ` +
    `too large to keep a copy of (over 2 MB): Undo leaves ${tooLarge.length > 1 ? "them" : "it"} as ${tooLarge.length > 1 ? "they are" : "it is"}.` });
  pushStatus();
}

/* ---- Attachments: figures, audio and PDFs added to a chat message ------------------------------------
   Figures and audio go into <deck>/figures/ (paths relative to the deck). PDFs are reading material for
   the assistant (a paper, a report, a figure or table to take over) and stay outside the deck, in PDF_DIR
   (absolute paths); `cli.mjs pdf-figure` renders a page or part of one into figures/ when it is needed. */
const ATTACH_TYPES = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"],
  audio: ["wav", "mp3", "ogg", "oga", "m4a", "aac", "flac", "opus"],
  pdf: ["pdf"],
};
const uploadFile = (p) => (path.isAbsolute(p) ? p : path.join(DECK_DIR, p));
const ATTACH_MAX = 100 * 1024 * 1024;
const attachKind = (name) => {
  const ext = path.extname(name).slice(1).toLowerCase();
  return Object.keys(ATTACH_TYPES).find((k) => ATTACH_TYPES[k].includes(ext)) || null;
};
/* A clean, unused file name in figures/ (or in dir): "My Figure (2).PNG" -> "figures/my-figure-2.png" */
const slug = (name) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "file";
function attachPath(original, dir = "figures") {
  const ext = path.extname(original).toLowerCase();
  const base = slug(path.basename(original, path.extname(original)));
  let rel = `${dir}/${base}${ext}`, k = 2;
  while (fs.existsSync(uploadFile(rel))) rel = `${dir}/${base}-${k++}${ext}`;
  return rel;
}
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} kB`);
function formatAttachment(a) {
  if (a.kind === "pdf")
    return `- ${a.path}: PDF, ${a.pages ? `${a.pages} page${a.pages > 1 ? "s" : ""}${a.pageSize ? ` (${a.pageSize[0]} × ${a.pageSize[1]} pt)` : ""}, ` : ""}${kb(a.bytes)}. ` +
      `Read it directly${a.pages > 10 ? ' with pages (e.g. "1-5"), at most 20 per Read' : ""}; for a figure or table from it, see "Attached PDFs".`;
  if (a.kind === "image")
    return `- ${a.path}: image${a.width ? `, ${a.width} × ${a.height} px` : ""}, ${kb(a.bytes)}` +
      (/\.(png|jpe?g|gif|webp)$/i.test(a.path) ? ". Read it directly to see it (no resizing needed)." : a.path.endsWith(".svg") ? " (SVG, readable as text)." : ".");
  const meta = [a.duration ? `${a.duration.toFixed(1)} s` : "", a.sampleRate ? `${Math.round(a.sampleRate / 1000)} kHz` : "",
    a.channels ? (a.channels === 1 ? "mono" : `${a.channels} channels`) : "", kb(a.bytes)].filter(Boolean).join(", ");
  return `- ${a.path}: audio, ${meta}` + (a.waveform ? `; waveform image ${a.waveform} (bars, viewBox 1000 × 120) for an audio player with waveform.` : ".");
}
const formatDrop = (a) => (a.droppedAt?.slide ? ` Dropped onto slide ${a.droppedAt.slide.index + 1} (${a.droppedAt.slide.eid}) at ` +
  `x=${a.droppedAt.point.x} y=${a.droppedAt.point.y}${a.droppedAt.eid ? `, over ${a.droppedAt.eid}` : ""}: probably where the user wants it.` : "");

function buildPrompt({ text: userText, pins = [], selection, layouts = [], current, screenshot, shotFailed, attachments = [] }) {
  const ctx = [];
  if (current) ctx.push(`The user is looking at slide ${current.index + 1} (${current.eid}).`);
  if (state.notes.length) {
    const notes = state.notes.slice(-15);
    if (state.notes.length > notes.length) ctx.push(`Note: ${state.notes.length - notes.length} earlier changes are not listed; re-read the files.`);
    ctx.push(...notes.map((n) => "Note: " + n));
    state.notes = [];
  }
  const selBox = (s) => `${s.eid} (${s.tag}), box x=${s.box.x} y=${s.box.y} w=${s.box.w} h=${s.box.h}`;
  if (selection?.also?.length) ctx.push(`Selected elements (what "these", "them" or "this" most likely refer to), on slide ${selection.slide.index + 1}:\n` +
    [selection, ...selection.also].map((s) => "- " + selBox(s)).join("\n"));
  else if (selection) ctx.push(`Selected element (what "this" or "it" most likely refers to): ${selBox(selection)} on slide ${selection.slide.index + 1}.`);
  if (pins.length) ctx.push("Pins (numbered clicks; the user refers to them by number):\n" + pins.map(formatPin).join("\n"));
  for (const L of layouts) ctx.push("Layout:\n" + formatLayout(L));
  if (screenshot) ctx.push(`Screenshot of slide ${screenshot.slide}${screenshot.pins ? " with the pin markers" : ""}: ${screenshot.path} (Read it).`);
  if (shotFailed) ctx.push(`The user asked for a screenshot of slide ${shotFailed.slide}, but it could not be taken (${shotFailed.error}). ` +
    `Take one with \`${CLI_CMD} shot ${shotFailed.slide}\` if you need to see the slide.`);
  if (attachments.length) ctx.push("Attached files (the user added them to this message; they are saved in the deck folder, " +
    `use these paths relative to ${DECK_FILE}):\n` + attachments.map((a) => formatAttachment(a) + formatDrop(a)).join("\n"));
  return (ctx.length ? `<editor-context>\n${ctx.join("\n\n")}\n</editor-context>\n\n` : "") + userText;
}

/* `cli.mjs pdf-figure <pdf> <page> [x,y,w,h] [figures/name.png] [--width px]`: renders a PDF page, or a box
   of it given as fractions of the page from the top left, to PNG. Without a figures/ name it goes to the
   screenshots folder, for the assistant to look at before choosing; with one, into the deck. */
async function pdfFigure({ file = "", page = "1", box = "", out = "", width = "", cancelled = () => false }) {
  const bad = (t, status = 400) => ({ status, text: t });
  if (!CAPS.pdfPages.available) return bad(CAPS.pdfPages.reason, 501);
  // compared by real path: the Codex bridge names files by theirs, and the deck's path may go through a
  // symlink (~/Dropbox, /tmp on macOS)
  const abs = [path.isAbsolute(file) ? file : path.join(DECK_DIR, file), path.join(PDF_DIR, path.basename(file))]
    .map((f) => path.resolve(f)).find((f) => /\.pdf$/i.test(f) && fs.existsSync(f) &&
      [DECK_DIR, PDF_DIR].map(realOr).some((d) => realOr(f).startsWith(d + path.sep)));
  if (!abs) return bad(`No PDF "${file}": use the path from the attached files, or a .pdf in the deck folder.`, 404);
  const info = await pdfInfo(abs, STATE_DIR);
  const n = Number(page);
  if (!(Number.isInteger(n) && n >= 1 && n <= info.pages)) return bad(`No page ${page}: the PDF has ${info.pages} page${info.pages > 1 ? "s" : ""}.`);
  const f = box ? box.split(",").map(Number) : [0, 0, 1, 1];
  if (f.length !== 4 || f.some((v) => !(v >= 0 && v <= 1)) || !f[2] || !f[3] || f[0] + f[2] > 1.001 || f[1] + f[3] > 1.001)
    return bad("The box is x,y,w,h as fractions of the page (0 to 1, from the top left), e.g. 0.1,0.25,0.8,0.3.");
  const [pw, ph] = info.sizes[n - 1];
  const pts = [f[0] * pw, f[1] * ph, Math.min(f[2], 1 - f[0]) * pw, Math.min(f[3], 1 - f[1]) * ph];
  const scale = Math.min(8, Math.max(100, Math.min(4000, Number(width) || 1600)) / pts[2]);   // output px per point
  if (out && !/^figures\/[a-z0-9][a-z0-9._-]*\.png$/i.test(out)) return bad("The output is a PNG in figures/, e.g. figures/paper-fig3.png.");
  if (out && fs.existsSync(path.join(DECK_DIR, out)) && !state.pdfFigures.has(out)) return bad(`${out} exists already; choose another name.`, 409);
  const tmp = path.join(SHOT_DIR, `pdf-${slug(path.basename(abs, ".pdf"))}-p${n}-${Date.now()}.png`);
  await renderJobs(abs, [{ page: n, out: tmp, box: pts, scale }], STATE_DIR, { slideWidth: pw });
  if (!fs.existsSync(tmp)) return bad("The PDF page could not be rendered.", 500);
  const size = `${Math.round(pts[2] * scale)} × ${Math.round(pts[3] * scale)} px`;
  if (cancelled()) return bad("The request was cancelled before the figure could be saved.", 409);
  if (!out) return { text: `${tmp} (${size}). Read it; add a figures/ name to save it into the deck.` };
  const buf = fs.readFileSync(tmp);
  fs.rmSync(tmp, { force: true });
  writeDeckFile(out, buf);
  state.pdfFigures.add(out);
  return { text: `${out} (${size})` };
}

/* ---- Review comments (lib/review.mjs) ---------------------------------------------------------------
   Kept in <deck folder>/.pindeck/: never a deck file, never in an undo, locked for the assistant. The packet
   next to them is written once there are comments, and again whenever they or the deck change. An agent outside
   PinDeck may set a comment's status in the file; the editor follows. A file that cannot be read is left as it
   is: comments are then off, with the reason. */
const REVIEW = reviewFiles(DECK_DIR, DECK_FILE);
let review = null, reviewProblem = null, reviewSaved = null;
function readReview() {
  try { review = loadReview(REVIEW.json); reviewProblem = null; }
  catch (e) { review = null; reviewProblem = `The comments file ${REVIEW.json} cannot be read (${e.message}): fix or remove it.`; }
  try { reviewSaved = fs.readFileSync(REVIEW.json, "utf8"); } catch { reviewSaved = null; }
}
readReview();
const deckIndex = () => indexDeck(readDeck(DECK_FILE) || "");
// the Quarto source's text, for the source lines of comments (null for an HTML deck)
const sourceText = () => { try { return SOURCE ? fs.readFileSync(path.join(DECK_DIR, SOURCE), "utf8") : null; } catch { return null; } };
function commentsView(deck = deckIndex()) {
  if (!review) return { comments: [], problem: reviewProblem };
  return { file: path.relative(DECK_DIR, REVIEW.json), packet: path.relative(DECK_DIR, REVIEW.packet), problem: null,
    comments: review.comments.map((c, i) => {
      const loc = locate(deck, c);
      return { ...c, n: i + 1, loc: { status: loc.status, index: loc.slide?.index ?? null, slideEid: loc.slide?.eid ?? null, eid: loc.eid, now: loc.now } };
    }) };
}
function writePacket(deck = deckIndex()) {
  if (!review || (!review.comments.length && !fs.existsSync(REVIEW.packet))) return;
  fs.mkdirSync(path.dirname(REVIEW.packet), { recursive: true });
  writeAtomic(REVIEW.packet, packet(review, deck, { deckFile: DECK_FILE, source: SOURCE, srcText: sourceText(), commentsFile: path.relative(DECK_DIR, REVIEW.json) }));
}
function commentsChanged({ save = true } = {}) {
  const deck = deckIndex();
  if (save) { saveReview(REVIEW.json, review); reviewSaved = fs.readFileSync(REVIEW.json, "utf8"); }
  try { writePacket(deck); } catch (e) { console.error(e.message); }
  const view = commentsView(deck);
  broadcast("comments", view);
  return view;
}
// edits of the file by another program (an agent marks a comment resolved): polled, which survives replaced files
function syncReview() {
  let now = null;
  try { now = fs.readFileSync(REVIEW.json, "utf8"); } catch {}
  if (now === reviewSaved) return false;
  readReview();
  return true;
}
fs.watchFile(REVIEW.json, { interval: 1000 }, () => { if (syncReview()) commentsChanged({ save: false }); });

/* Rendering while PinDeck runs (see Quarto above): started by a change to a source file */
let rendering = null, renderAgain = false, renderError = startRenderError, renderTimer = null, renderStarted = Date.now();
if (renderError) {
  addEntry({ kind: "notice", text: renderError + `\nThe deck shown is the last render that worked.` });
  state.notes.push(renderError + "\nFix the source; PinDeck renders again after every change.");
}
function render() {
  clearTimeout(renderTimer);
  renderTimer = null;
  if (rendering) { renderAgain = true; return rendering; }
  renderStarted = Date.now();
  rendering = new Promise((done) => {
    execFile(QUARTO.path, ["render", SOURCE], { cwd: DECK_DIR, timeout: RENDER_TIMEOUT, maxBuffer: 1 << 24 }, (err, _out, stderr) => {
      const was = renderError;
      renderError = err ? quartoError(stderr || err.message) : null;
      if (renderError && renderError !== was) {
        addEntry({ kind: "notice", text: renderError });
        state.notes.push(renderError + "\nFix the source; PinDeck renders again after every change.");
      } else if (!renderError && was) addEntry({ kind: "notice", text: `${SOURCE} renders again.` });
      if (!err) runEidPass();   // the fresh output gets its element ids (and the editor reloads it)
      done();
    });
  }).finally(() => {
    rendering = null;
    if (renderAgain) { renderAgain = false; render(); }
    pushStatus();
  });
  pushStatus();
  return rendering;
}
function sourceChanged() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 150);   // an editor's save is often several events
}
/* Before the assistant looks at the deck: a pending or running render ends first, and a source saved since the
   last render began (its file event may not have come yet) is rendered now */
async function rendered() {
  if (!SOURCE) return null;
  let saved = 0;
  try { saved = fs.statSync(path.join(DECK_DIR, SOURCE)).mtimeMs; } catch {}
  if (renderTimer || saved > renderStarted) render();
  while (rendering) await rendering;
  return renderError;
}

/* ---- File watching --------------------------------------------------------------------------
   Changes are collected for 120 ms and sent to the editor with the deck's revision, so a tab that missed
   events (reconnect) can still tell that it shows an old state. Dot files (PinDeck's temporary files,
   editors' swap files), backups and export/ are ignored. If the watcher fails (folder replaced, too many
   files), it is started again and the editor told to reload everything. */
let changed = new Set(), flush = null, eidTimer = null, watcher = null;
function onFileEvent(_ev, file) {
  if (!file) { changed.add(DECK_FILE); return scheduleFlush(); }   // some systems omit the name: assume the deck
  file = String(file).split(path.sep).join("/");
  if (/(^|\/)\.|\.bak$|~$|^export\//.test(file)) return;
  if (SOURCE) {
    if (isOutput(file)) { if (rendering || file !== DECK_FILE) return; }   // a render's own writes: its id pass reloads
    else if (SOURCE_FILE.test(file)) sourceChanged();
  }
  changed.add(file);
  scheduleFlush();
}
function scheduleFlush() {
  clearTimeout(flush);
  flush = setTimeout(() => {
    const files = [...changed];
    changed = new Set();
    let external = false, manual = true;
    for (const f of files) {
      const c = readDeck(f);
      const w = ourWrites.get(f);
      if (c != null && w && w.hash === hash(c)) { if (!w.manual) manual = false; continue; }
      manual = false;
      if (EDITABLE.includes(f) && !state.busy) external = true;
    }
    if (external) {
      state.notes = [...new Set([...state.notes,
        "The deck files changed outside this chat since your last turn (edited by hand or by another tool). Re-read before editing."])];
      // new elements from a hand edit get ids once the file is quiet: present, and unchanged since (see pass)
      clearTimeout(eidTimer);
      const seen = hash(readDeck(DECK_FILE) ?? "");
      // a program that writes the file in pieces, with a pause, must not find it replaced halfway (its rest
      // would go to the old file): unchanged for 2 s, and complete (ending in </html>, if the deck did)
      const pass = () => {
        if (state.busy) return;
        const now = readDeck(DECK_FILE);
        if (now == null || hash(now) !== seen) return;   // still being written; its own event comes
        let age = 0;
        try { age = Date.now() - fs.statSync(path.join(DECK_DIR, DECK_FILE)).mtimeMs; } catch { return; }
        if (age < 2000) { eidTimer = setTimeout(pass, 2000 - age); return; }
        if (ENDS_HTML.test(deckAtStart) && !ENDS_HTML.test(now)) return;   // incomplete: its next save comes
        runEidPass();
      };
      eidTimer = setTimeout(pass, 800);
    }
    if (files.includes(DECK_FILE) && review?.comments.length) commentsChanged({ save: false });   // found again, or flagged
    if (files.includes(DECK_FILE)) {   // the slide tags, by hand or by Claude: tell both when they stop working
      const now = { selector: deckSlides().selector, problem: deckProblemNow() };
      if (now.selector !== deckNow.selector || now.problem !== deckNow.problem) {
        if (now.problem) state.notes = [...new Set([...state.notes, `PinDeck cannot use the deck's slides now: ${now.problem}`])];
        deckNow = now;
        pushStatus();
      }
    }
    // manual: only drag/resize writes, which the browser already shows; no reload of the visible slide
    broadcast("files", { files, manual, rev: deckRev() });
  }, 120);
}
/* Linux: Node's recursive watch follows files by inode there, and loses a file once it is replaced by a
   rename, the way most editors and PinDeck itself save: later changes to index.html went unseen. Watching
   every folder (inotify on directories) keeps working; folders created later are added as they appear.
   Hidden folders (.git) and node_modules are skipped. */
function watchFolders(root, onEvent) {
  const watchers = new Map(), tree = new EventEmitter();
  const add = (dir) => {
    if (watchers.has(dir)) return;
    let w;
    try {
      w = fs.watch(dir, (ev, name) => {
        if (name == null) return onEvent(ev, null);
        const abs = path.join(dir, String(name));
        if (ev === "rename") { try { if (fs.statSync(abs).isDirectory()) scan(abs); } catch {} }
        onEvent(ev, path.relative(root, abs));
      });
    } catch (e) {
      if (dir === root) throw e;
      return;
    }
    w.on("error", (e) => {
      try { w.close(); } catch {}
      watchers.delete(dir);
      if (dir === root) tree.emit("error", e);   // a removed subfolder just drops out
    });
    watchers.set(dir, w);
  };
  const scan = (dir) => {
    add(dir);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const d of entries) if (d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules") scan(path.join(dir, d.name));
  };
  scan(root);
  tree.close = () => { for (const w of watchers.values()) try { w.close(); } catch {} watchers.clear(); };
  return tree;
}
function startWatcher() {
  watcher = process.platform === "linux" ? watchFolders(DECK_DIR, onFileEvent)
    : fs.watch(DECK_DIR, { recursive: true }, onFileEvent);
  watcher.on("error", (e) => {
    console.error(`Watching ${DECK_DIR} failed (${e.message}); starting again.`);
    try { watcher.close(); } catch {}
    setTimeout(() => {
      if (quitting) return;
      try { startWatcher(); } catch (e2) { console.error(`Cannot watch ${DECK_DIR}: ${e2.message}`); }
      broadcast("files", { files: [...EDITABLE], manual: false, rev: deckRev(), resync: true });
    }, 1000);
  });
}

/* ---- Hand edits ----------------------------------------------------------------------------------------- */
function recordHandEdit(before, html, label, note, { manual = true, deletedFiles = [], addedFiles = [], chat = true } = {}) {
  writeDeck(DECK_FILE, html, manual);
  const after = snapshot(EDITABLE);
  const d = unifiedDiff(before[DECK_FILE], after[DECK_FILE], DECK_FILE);
  const t = { id: state.seq + 1, kind: "manual", label, before, after, deletedFiles, addedFiles,
    files: [{ file: DECK_FILE, added: d.added, removed: d.removed }], undone: false };
  state.turns.push(t);
  state.redo = [];
  // chat: false keeps the edit out of the chat (it stays in the undo history and the assistant is still told)
  if (chat) addEntry({ kind: "edit", turnId: t.id, label, files: t.files });
  else state.seq++;   // keep turn ids unique: they share the counter with chat entries
  state.notes.push(note);
  pushStatus();
  return t.id;
}

/* What deleting an element would remove, and which of its files nothing else uses. Files outside the
   deck folder, in vendor/, or still referenced elsewhere (the rest of the deck, theme.css, brand.css, or
   another deck in the folder or one folder down, which may share figures/) are never offered. */
/* What deleting one or more elements removes: the elements (a picture with its caption; an element inside another
   one that goes too is left out) and the files they refer to */
function deletePlan(eids) {
  const html = readDeck(DECK_FILE);
  let targets = [].concat(eids).map((eid) => deleteTarget(html, eid));
  if (!targets.length || targets.some((t) => !t)) return null;
  targets = targets.filter((t, i) => !targets.some((o, j) => o.eid === t.eid ? j < i : o.outer.includes(`data-eid="${t.eid}"`)));
  const rest = targets.reduce((h, t) => removeElement(h, t.eid), html);
  const css = (readDeck("theme.css") || "") + (readDeck("brand.css") || "");
  const others = otherDeckRefs();
  const files = [...new Set(targets.flatMap((t) => fileRefs(t.outer)))].flatMap((ref) => {
    const abs = path.resolve(DECK_DIR, ref);
    const rel = path.relative(DECK_DIR, abs).split(path.sep).join("/");
    if (rel.startsWith("..") || rel.startsWith("vendor/") || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
    try { deckPath(rel); } catch { return []; }   // through a symlink out of the deck: never offered
    const usedBy = others.filter((o) => o.uses(abs)).map((o) => o.name);
    const usedElsewhere = fileRefs(rest).some((r) => path.resolve(DECK_DIR, r) === abs) || css.includes(ref) || css.includes(rel) || usedBy.length > 0;
    return [{ rel, bytes: fs.statSync(abs).size, usedElsewhere, usedBy }];
  });
  return { ...targets[0], targets: targets.map(({ eid, tag }) => ({ eid, tag })), html: rest, files };
}
/* The other decks of this folder and one folder down, each with a test of whether it refers to a file: in its
   HTML (relative to its own folder), or in the stylesheets beside it */
function otherDeckRefs() {
  const own = path.join(DECK_DIR, DECK_FILE);
  const decks = [...fs.readdirSync(DECK_DIR).filter((f) => /\.html$/i.test(f)).map((f) => ({ dir: DECK_DIR, file: f })),
    ...listDecks([DECK_DIR]).filter((d) => d.dir !== DECK_DIR)].filter((d) => path.join(d.dir, d.file) !== own);
  return decks.map(({ dir, file }) => {
    const read = (f) => { try { return fs.statSync(f).size <= 5e6 ? fs.readFileSync(f, "utf8") : ""; } catch { return ""; } };
    const refs = new Set(fileRefs(read(path.join(dir, file))).map((r) => { try { return path.resolve(dir, decodeURI(r)); } catch { return path.resolve(dir, r); } }));
    const css = dir === DECK_DIR ? "" : read(path.join(dir, "theme.css")) + read(path.join(dir, "brand.css"));
    return { name: path.relative(DECK_DIR, path.join(dir, file)).split(path.sep).join("/"),
      uses: (abs) => refs.has(abs) || (!!css && css.includes(path.relative(dir, abs).split(path.sep).join("/"))) };
  });
}

/* ---- Undo (assistant turns and hand edits share one history) ---------------------------------------
   Undo puts back the files as they were before a change, Redo as they were after it. Both first check that
   every file they touch is exactly as that change left it (or, for Redo, as the undo left it): the editable
   files, and the pictures or audio files they would delete or bring back. Anything else means the files
   were changed since, by hand or by another program, and going back would silently throw that work away.
   Then nothing is written and the answer is 409 with the files that differ. */
function undoConflicts(t, direction) {
  const expect = direction === "undo" ? t.after : t.before;
  const files = changeFiles(t).filter((rel) => !isAs(rel, expect[rel]));
  // undo brings deleted files back (their place must be free, or hold the same bytes) and removes added
  // ones (which must be unchanged); redo the other way round
  const comeBack = direction === "undo" ? t.deletedFiles || [] : t.addedFiles || [];
  const go = direction === "undo" ? t.addedFiles || [] : t.deletedFiles || [];
  // a file to bring back or remove through a symlink out of the deck: not done (deckPath), so not begun
  for (const { rel } of [...comeBack, ...go]) { try { deckPath(rel); } catch { files.push(rel); } }
  for (const { rel, data } of [...comeBack, ...go]) {
    const abs = path.join(DECK_DIR, rel);
    if (fs.existsSync(abs) && !sameContent(abs, data)) files.push(rel);
  }
  return files;
}
function conflict(res, direction, files) {
  json(res, 409, { code: "diverged", files,
    error: `${files.join(", ")} changed since then (edited outside PinDeck?), so ${direction === "undo" ? "Undo" : "Redo"} was not done: ` +
      `it would overwrite those changes. Reload to see the files as they are.` });
}
/* The chat entry of a change keeps whether it is undone: the undo history ends with the run, the chat does not */
function markUndone(t) {
  const e = state.chat.find((x) => x.turnId === t.id && (x.kind === "turn" || x.kind === "edit"));
  if (e) { e.undone = t.undone; saveChat(); }
}
// an assistant turn made in the conversation going on now (not before a new chat or a provider switch)
const byThisChat = (t) => t.conversation === state.conversation;
function undo(res) {
  if (state.busy) return json(res, 409, { error: "Wait until the assistant has finished." });
  const t = liveTurns().at(-1);
  if (!t) return json(res, 409, { error: "Nothing to undo." });
  const diverged = undoConflicts(t, "undo");
  if (diverged.length) return conflict(res, "undo", diverged);
  for (const rel of changeFiles(t)) if (!isAs(rel, t.before[rel])) putDeckFile(rel, t.before[rel] ?? null);   // null: the change created it
  for (const { rel, data } of t.deletedFiles || []) writeDeckFile(rel, data, false);   // files deleted with an element come back too
  for (const { rel } of t.addedFiles || []) removeDeckFile(rel);   // imported figures go
  t.undone = true;
  markUndone(t);
  state.redo.push(t);
  const names = t.files.map((f) => f.file);
  state.notes.push(t.kind === "manual"
    ? `The user undid their hand edit (${t.label}); ${DECK_FILE} is back to the state before it.`
    : `The user undid ${byThisChat(t) ? "your change from turn" : "a change made before this conversation began, in turn"} ${t.id}; ` +
      `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} back to the state before it. Re-read before editing.`);
  broadcast("undone", { turnId: t.id, undone: true });
  pushStatus();
  return json(res, 200, {});
}

/* ---- PowerPoint import -----------------------------------------------------------------------------
   Upload: the file is read at once (slide list for the dialog); in the background PowerPoint or Keynote
   makes a PDF of it, from which come the thumbnails and, on import, the pictures of diagrams.
   Only the latest upload is kept, in ~/.pindeck-v4/decks/<deck>/imports/. */
const IMPORT_DIR = path.join(STATE_DIR, "imports");
const IMPORT_MAX = 500 * 1024 * 1024;
let lastImport = null;   // { id, name, dir, model, render: Promise<pdf path | null>, renderError }

function startImport(name, buf) {
  const model = readPptx(buf);   // first: a file that cannot be read leaves the previous import as it was
  if (lastImport) fs.rm(lastImport.dir, { recursive: true, force: true }, () => {});
  const id = crypto.randomBytes(6).toString("hex");
  const dir = path.join(IMPORT_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "deck.pptx");
  fs.writeFileSync(file, buf);
  const imp = { id, name, dir, model, renderError: null };
  imp.render = !renderAvailable() ? Promise.resolve(null) : (async () => {
    try {
      const { pdf, app } = await pptxToPdf(file, dir);
      await renderJobs(pdf, model.slides.map((s) => ({ page: s.n, out: path.join(dir, `thumb-${s.n}.png`), width: 320 })), dir);
      if (lastImport === imp) broadcast("import", { id, thumbs: true, app });
      return pdf;
    } catch (e) {
      imp.renderError = String(e.message || e);
      if (lastImport === imp) broadcast("import", { id, error: imp.renderError });
      return null;
    }
  })();
  lastImport = imp;
  return imp;
}

async function applyImport(imp, numbers, afterEid, refine = false) {
  const pdf = await imp.render;
  const before = snapshot(EDITABLE);
  const html0 = before[DECK_FILE];
  const slides = findSlides(parse(html0));
  if (!slides.length) throw new Error("The deck has no slides to add to.");
  const found = slides.findIndex((s) => s.attrs["data-eid"]?.value === afterEid);
  const afterIdx = found < 0 ? slides.length - 1 : found;   // no such slide (any more): at the end
  const after = slides[afterIdx];
  const css = (readDeck("theme.css") || "") + (readDeck("brand.css") || "");
  const prefix = slug(path.basename(imp.name, path.extname(imp.name))).split("-").slice(0, 3).join("-");
  const r = await buildImport({ model: imp.model, numbers, pdf, workDir: imp.dir, deckDir: DECK_DIR, deckHtml: html0, css, after: afterIdx, prefix });
  // building takes a while (pictures are cut from the slides): a change made meanwhile must not be overwritten
  if (EDITABLE.some((f) => readDeck(f) !== before[f])) throw new Error("The deck changed during the import. Import again.");
  // the new slides go after the current one, at its indentation
  const end = elementEnd(html0, after);
  const ls = html0.lastIndexOf("\n", after.start - 1) + 1;
  const indent = /^\s*$/.test(html0.slice(ls, after.start)) ? html0.slice(ls, after.start) : "";
  const html = assignEids(html0.slice(0, end) + r.fragments.map((f) => `\n\n${indent}` + f).join("") + html0.slice(end)).html;
  for (const f of r.files) writeDeckFile(f.rel, f.data);   // manual: no reload for each new file
  const all = findSlides(parse(html));
  const first = afterIdx + 1, last = afterIdx + r.fragments.length;
  const eids = all.slice(first, last + 1).map((s) => s.attrs["data-eid"]?.value);
  const range = first === last ? `slide ${first + 1}` : `slides ${first + 1}–${last + 1}`;
  const cut = r.plans.flatMap((p) => p.figures.filter((f) => f.crop && !f.missing).map((f) => f.file));
  const lost = r.plans.reduce((n, p) => n + (p.lostSteps || 0), 0);
  const turnId = recordHandEdit(before, html, `Imported ${r.fragments.length} slide${r.fragments.length > 1 ? "s" : ""} from ${imp.name} (${range})`,
    `The user imported ${r.fragments.length} slide(s) from the PowerPoint file "${imp.name}" as ${range} (${eids.join(", ")}). ` +
    `Text and tables became HTML in the deck's layouts, build steps fragments, audio the deck's audio player; ` +
    (cut.length ? `diagrams, charts and other drawings are pictures cut from PowerPoint's rendering of the slide (${cut.join(", ")}). ` : "") +
    (lost ? `${lost} build step(s) on parts of a picture could not be kept. ` : "") +
    `Hidden PowerPoint slides are hidden here too. The layout is a first approximation: check it before relying on it.`,
    { manual: true, addedFiles: r.files });
  const refining = refine && !state.busy ? await refineImport(imp, pdf, r.plans, eids, first) : 0;
  return { turnId, index: first, eid: eids[0], count: r.fragments.length, refining,
    missing: r.plans.flatMap((p) => p.figures.filter((f) => f.missing)).length };
}

/* The hand-off: the assistant gets the slides the import could only approximate, each with a picture of the
   original slide, and improves them in the deck's style. Returns the number of slides handed over. */
async function refineImport(imp, pdf, plans, eids, first) {
  const todo = plans.map((p, i) => ({ p, index: first + i, eid: eids[i] })).filter((x) => x.p.complex.length);
  if (!todo.length) return 0;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const original = (n) => path.join(SHOT_DIR, `import-${imp.id}-${n}.png`);
  if (pdf) {
    try { await renderJobs(pdf, todo.map((x) => ({ page: x.p.n, out: original(x.p.n), width: 1280 })), imp.dir); }
    catch (e) { console.error(e); }
  }
  const nums = todo.map((x) => x.index + 1);
  const list = nums.length === 1 ? `slide ${nums[0]}` : `slides ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`;
  const visible = `Improve the imported ${list}: compare ${todo.length === 1 ? "it" : "each"} with the original PowerPoint slide and rebuild what the import could only approximate.`;
  const details = todo.map(({ p, index, eid }) => {
    const pics = p.figures.filter((f) => f.crop && !f.missing && f.labels?.length)
      .map((f) => `  ${f.file} (${f.table ? "table" : `${f.shapes} shapes`}); its texts: ${f.labels.map((l) => JSON.stringify(l)).join(", ")}`);
    return `- Slide ${index + 1} (${eid}), PowerPoint slide ${p.n}: ${p.complex.join("; ")}.` +
      (fs.existsSync(original(p.n)) ? `\n  Original slide: ${original(p.n)} (Read it).` : "") + (pics.length ? "\n" + pics.join("\n") : "");
  }).join("\n");
  const text = visible + "\n\n" +
    `How to work, slide by slide: Read the original picture, look at the imported slide (\`${CLI_CMD} shot <n>\`), then improve it ` +
    `in this deck's own style (theme.css):\n` +
    `- Diagrams of boxes, arrows and text that became a picture: rebuild them as inline SVG in the deck's diagram style, ` +
    `using the texts listed. Keep a picture if it is a plot, a photo or too intricate to redraw well. Do not delete a picture ` +
    `you replaced: PinDeck removes it after your turn once nothing refers to it.\n` +
    `- Equations that are pictures: write them as TeX (\\( \\) or \\[ \\]) if you can read them.\n` +
    `- Tables kept as pictures: make them HTML tables in the deck's table style, marking highlighted rows as the deck does.\n` +
    `- Build steps lost on parts of a diagram: add them back as fragments when you rebuild it.\n` +
    `- Layout: nothing may overflow or overlap; check with \`${CLI_CMD} layout ${nums.join(" ")} --issues\`.\n` +
    `Keep the wording of the text and the speaker notes.\n\n${details}`;
  const entry = addEntry({ kind: "user", text: visible });
  startTurn(buildPrompt({ text }), entry);
  state.turn.importedFiles = todo.flatMap(({ p }) => p.figures.filter((f) => f.crop && !f.missing).map((f) => f.file));
  return todo.length;
}

/* ---- HTTP ------------------------------------------------------------------------------------- */
const BRIDGE_TAG = `<script src="/editor/bridge.js"></script>\n</body>`;
/* Who may read the editor, the deck and the API: see lib/login.mjs. Behind the front, browsers log in
   there, and the front sends this server's token in a header. */
const { loginCode, loginUrl, authed, login } = createLogin({ token: TOKEN, port: () => PORT, origin: () => ORIGIN });
/* Headless Chrome gets a start page in its own profile folder (0700) instead of a URL with a secret on
   its command line. It never logs in: its targets are the deck's pages under /v/, which need no cookie, so a
   deck's script there has no way to the API. Chrome's command-line screenshot, DOM dump and print do not
   work on a page with a sandbox policy, so the page it asks for is served without one, once: the target
   carries a key that works for one request (headlessKeys). */
const headlessKeys = new Set();
const startPage = (url) => `<!doctype html><script>location.replace(${JSON.stringify(url).replace(/</g, "\\u003c")})</script>`;
function chromeStart(profile, target) {
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const start = path.join(profile, "pindeck-start.html");
  const key = crypto.randomBytes(16).toString("hex"), u = new URL(target);
  headlessKeys.add(key);
  setTimeout(() => headlessKeys.delete(key), 120000).unref();
  u.searchParams.set("headless", key);
  // a script, not <meta http-equiv="refresh">: with a virtual-time budget, Chrome that came through the
  // refresh loaded the page and then did nothing more until the timeout in about 1 of 100 parallel runs
  fs.writeFileSync(start, startPage(u.href), { mode: 0o600 });
  return pathToFileURL(start).href;
}

/* Files with a length and byte ranges: Safari plays audio and video only from servers that answer a
   Range request with 206, and seeking needs it everywhere. Transformed (HTML) files are sent whole. */
function serveFile(res, file, transform, req, extra = {}) {
  const type = MIME[path.extname(file).slice(1).toLowerCase()] || "application/octet-stream";
  if (transform) return fs.readFile(file, (err, data) => {
    if (err) return text(res, 404, "Not found");
    const out = Buffer.from(transform(String(data)));
    res.writeHead(200, { "content-type": type, "content-length": out.length, "cache-control": "no-store", ...extra });
    res.end(out);
  });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return text(res, 404, "Not found");
    const headers = { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-store", ...extra };
    let start = 0, end = st.size - 1, code = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req?.headers.range || "").trim());   // one range only
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = +range[1]; if (range[2]) end = Math.min(+range[2], end); }
      else start = Math.max(0, st.size - +range[2]);   // suffix: the last n bytes
      if (start > end || start >= st.size) {
        res.writeHead(416, { ...headers, "content-range": `bytes */${st.size}` });
        return res.end();
      }
      code = 206;
      headers["content-range"] = `bytes ${start}-${end}/${st.size}`;
    }
    headers["content-length"] = st.size ? end - start + 1 : 0;
    res.writeHead(code, headers);
    if (!st.size) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  });
}

let ready = false;
const NEEDS_DECK = /^\/api\/(message|slides|layout|shot|pdf|pdf-figure|edit|text|split|remove|notes|delete|delete-info|source|slide-hidden|move-slide|add-slide|import-apply|export)$/;
const CLI_ROUTES = /^\/api\/(slides|layout|shot|pdf|pdf-figure)$/;   // answered as text, for cli.mjs
const HAND_EDITS = /^\/api\/(edit|text|split|remove|notes|delete|slide-hidden|move-slide|add-slide|import|import-apply)$/;   // refused for a Quarto deck
/* Scriptable files (HTML, SVG) from the deck get the sandbox, wherever they are asked for. Under /v/ they are
   read by documents of that sandboxed origin, so fonts and module scripts need CORS; the path is the secret.
   On localhost (Present) there is no sandbox: no login works there (see presentHost). */
const SCRIPTABLE = /\.(html|svg|xml)$/i;
const deckHeaders = (f, viewing, open) => ({ ...(SCRIPTABLE.test(f) && !open ? { "content-security-policy": SANDBOX } : {}),
  ...(viewing ? { "access-control-allow-origin": "*" } : {}) });
const server = http.createServer(async (req, res) => {
  if (!ready) return text(res, 503, "PinDeck is starting. Reload in a moment.");
  const host = String(req.headers.host || "").toLowerCase();
  if (!goodHost(host)) return text(res, 403, "Bad host");
  try {
    const url = new URL(req.url, ORIGIN);
    let p = url.pathname;
    if (req.method === "GET" && p === "/login") return login(res, url, host);
    // /v/<token>/deck/... and /v/<token>/files/...: the deck's pages and files, read-only, nothing else
    let viewing = false;
    if (p.startsWith("/v/")) {
      if (!p.startsWith(VIEW + "/") || (req.method !== "GET" && req.method !== "HEAD")) return text(res, 403, "Forbidden");
      p = p.slice(VIEW.length);
      if (!p.startsWith("/deck/") && !p.startsWith("/files/")) return text(res, 404, "Not found");
      viewing = true;
    }
    // UI and deck files (read-only); the editor's own scripts and styles hold nothing secret
    const ok = authed(req);
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      if (!ok) { res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(LOGIN_PAGE); }
      return serveFile(res, path.join(EDITOR_DIR, "public/index.html"), (s) => s.replace("{{VERSION}}", VERSION), req);
    }
    if (req.method === "GET" && p.startsWith("/editor/")) {
      const f = safeJoin(path.join(EDITOR_DIR, "public"), p.slice(8));
      return f ? serveFile(res, f, null, req) : text(res, 403, "Forbidden");
    }
    if ((p.startsWith("/deck/") || p.startsWith("/files/")) && !ok && !viewing) return text(res, 403, "Not logged in");
    let snap;
    if (req.method === "GET" && (snap = p.match(/^\/(?:deck|files)\/(?:.*\/)?__pindeck-print-([\w-]+)\.html$/))) {
      const html = snapshots.get(snap[1]);
      if (!html) return text(res, 404, "Not found");
      // a static print layout (its scripts were removed): no scripts at all, instead of the sandbox Chrome cannot print
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...deckHeaders(".css", viewing),
        "content-security-policy": "script-src 'none'" });
      return res.end(html);
    }
    // A deck page asked for outside /v/ (the editor's frames ask for deck/?editor=main, Present for deck/):
    // sent there, with a relative redirect that stays under the front's /d/<deck>/. /deck/ alone is the deck
    // page; with an asset root that page lives under /files/, so that ../ paths reach the root.
    const toView = (target) => {
      res.writeHead(302, { location: "../".repeat(p.split("/").length - 2) + VIEW.slice(1) + target + url.search, "cache-control": "no-store" });
      res.end();
    };
    if (req.method === "GET" && p === "/deck/" && SERVE_ROOT) {
      if (!viewing) return toView(DECK_PAGE);
      res.writeHead(302, { location: ".." + DECK_PAGE + url.search, "cache-control": "no-store" });
      return res.end();
    }
    const deckPath = req.method === "GET" && (p.startsWith("/deck/") ? servable(DECK_DIR, p.slice(6) || DECK_FILE)
      : p.startsWith("/files/") && SERVE_ROOT ? servable(SERVE_ROOT, p.slice(7)) : undefined);
    if (deckPath === null) return text(res, 403, "Forbidden");
    if (deckPath) {
      const f = deckPath;
      if (!viewing && /\.html$/i.test(f)) return toView(p);
      const mode = url.searchParams.get("editor");
      if (!mode || !/\.html$/i.test(f)) return serveFile(res, f, null, req, deckHeaders(f, viewing, presentHost(host)));
      return serveFile(res, f, (s) => {
        // headless runs must not stream media, or Chrome never finishes the page
        if (mode === "shot" || mode === "dump" || mode === "pdf") s = s.replace(/\bpreload="(auto|metadata)"/g, 'preload="none"');
        if (mode === "pdf") {
          s = s.replace(/<\/head>/i, PDF_HEAD_TAG).replace(/<\/body>/i, PDF_PAGE_TAG);
          // a deck that names its slides (in the file as it is now) is laid out by the bridge; reveal.js lays out its own
          return slideSelector(parse(s)) ? s.replace(/<\/body>/i, BRIDGE_TAG) : s;
        }
        return s.replace(/<\/body>/i, BRIDGE_TAG);
      }, req, ["shot", "dump", "pdf"].includes(mode) && headlessKeys.delete(url.searchParams.get("headless"))
        ? deckHeaders(".css", viewing) : deckHeaders(f, viewing, presentHost(host)));   // headless Chrome's page, once (see chromeStart)
    }
    if (viewing) return text(res, 404, "Not found");

    // /shots/: a screenshot for the chat, a PNG directly in the screenshots folder (no subfolder, no symlink out)
    if (req.method === "GET" && p.startsWith("/shots/")) {
      if (!ok) return text(res, 403, "Not logged in");
      const name = decodeURIComponent(p.slice(7));
      if (!SHOT_NAME.test(name)) return text(res, 403, "Forbidden");
      const f = path.join(SHOT_DIR, name);
      let real;
      try { real = fs.realpathSync(f); } catch { return text(res, 404, "Not found"); }
      return path.dirname(real) === realOr(SHOT_DIR) ? serveFile(res, f, null, req) : text(res, 403, "Forbidden");
    }

    // API: token required (header or login cookie); POSTs must come from the editor page itself
    if (!p.startsWith("/api/")) return text(res, 404, "Not found");
    if (!ok) return text(res, 403, "Bad token");
    const origin = req.headers.origin;
    if (req.method === "POST" && origin && origin.toLowerCase() !== `http://${host}`)
      return text(res, 403, "Bad origin");

    if (p === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: hello\ndata: ${JSON.stringify({ chat: state.chat, status: status(), rev: deckRev(),
        turns: state.turns.map((t) => ({ id: t.id, undone: t.undone })) })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    // the deck file gone (moved, renamed, deleted) while PinDeck runs: say so, instead of failing on it
    // a Quarto deck is rendered from its source: no hand edits of the output (the next render would undo them)
    if (SOURCE && req.method === "POST" && HAND_EDITS.test(p))
      return json(res, 409, { code: "quarto", error: `${DECK_FILE} is rendered by Quarto from ${SOURCE}: ask the assistant, or edit ${SOURCE} yourself.` });
    // what the assistant checks is the deck rendered from its last edit
    if (SOURCE && CLI_ROUTES.test(p)) {
      const failed = await rendered();
      if (failed) return text(res, 409, failed + `\nFix ${SOURCE}; PinDeck renders again after every change.`);
    }
    if (NEEDS_DECK.test(p) && readDeck(DECK_FILE) == null) {
      const why = `${path.join(DECK_DIR, DECK_FILE)} is not there any more (moved, renamed or deleted). Put it back, ` +
        `or start PinDeck for the deck where it is now.`;
      return CLI_ROUTES.test(p) ? text(res, 409, why) : json(res, 409, { code: "deck-gone", error: why });
    }
    if (p === "/api/ping") return json(res, 200, { ok: true });
    if (p === "/api/login-link") return json(res, 200, { url: loginUrl(loginCode(3600000)) });
    if (p === "/api/status") return json(res, 200, status());
    if (p === "/api/current" && req.method === "POST") { state.current = await body(req); return json(res, 200, {}); }
    if (p === "/api/measure-result" && req.method === "POST") {
      const b = await body(req);
      const w = pending.get(b.id);
      if (w) { pending.delete(b.id); clearTimeout(w.t); b.error ? w.reject(new Error(b.error)) : w.resolve(b.result); }
      return json(res, 200, {});
    }

    if (p === "/api/message" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is still working." });
      // checked again here: the claude or codex command may have been installed (or removed) since the start
      const backend = providerAvailable(settings.provider);
      if (!backend.available) return json(res, 503, { code: `${settings.provider}-unavailable`, error: backend.reason });
      const b = await body(req);
      if (state.busy) return json(res, 409, { error: "The assistant is still working." });
      if (typeof b.text !== "string" || !b.text.trim()) return json(res, 400, { error: "Empty message." });
      // what the prompt reads from pins and the selection must be there
      const placed = (x) => x && typeof x.eid === "string" && x.slide && Number.isInteger(x.slide.index) && x.box;
      b.pins = (Array.isArray(b.pins) ? b.pins : []).filter((p) => placed(p) && p.point && p.at);
      if (!placed(b.selection)) b.selection = null;
      else b.selection.also = (Array.isArray(b.selection.also) ? b.selection.also : []).filter((x) => x && typeof x.eid === "string" && x.box);
      if (!Array.isArray(b.layouts)) b.layouts = [];
      if (b.current && !Number.isInteger(b.current.index)) b.current = null;
      const preparation = { cancelled: false, controller: new AbortController() };
      state.preparing = preparation;
      state.busy = true; pushStatus();
      try {
        let screenshot = null, shotFailed = null;
        const shotSlide = typeof b.screenshot === "object" && b.screenshot?.eid ? b.screenshot : b.screenshot ? b.current : null;
        if (shotSlide) {
          const pins = b.pins.filter((p) => p.slide.eid === shotSlide.eid);
          try { screenshot = { slide: shotSlide.index + 1, pins: pins.length, path: await takeShot(shotSlide, pins, preparation.controller.signal) }; }
          catch (e) { shotFailed = { slide: shotSlide.index + 1, error: e.message }; }
        }
        if (preparation.cancelled) {
          if (screenshot) fs.rmSync(screenshot.path, { force: true });
          return json(res, 409, { code: "stopped", error: "Stopped before sending the message." });
        }
        const label = (p) => (p.tag?.startsWith("footer") ? "footer" : p.eid === p.slide.eid ? "slide" : p.eid.replace(/^[^/]+\//, ""));
        // only files PinDeck itself stored can be attached
        b.attachments = (b.attachments || []).filter((a) => a && state.uploads.has(a.path) && fs.existsSync(uploadFile(a.path)));
        b.attachments.forEach((a) => { state.uploads.delete(a.path); if (a.waveform) state.uploads.delete(a.waveform); });
        state.lastPins = b.pins;
        state.preparing = null;
        const entry = addEntry({ kind: "user", text: b.text,
          screenshot: screenshot && { file: path.basename(screenshot.path), slide: screenshot.slide },
          attachments: b.attachments.map((a) => ({ path: a.path, kind: a.kind, name: a.name })),
          selection: b.selection ? { eid: b.selection.eid, label: b.selection.eid.replace(/^[^/]+\//, "") + (b.selection.also.length ? ` +${b.selection.also.length}` : ""), slide: b.selection.slide.index + 1 } : null,
          pins: (b.pins || []).map((p) => ({ n: p.n, eid: p.eid, label: label(p), slide: p.slide.index + 1 })) });
        if (shotFailed) addEntry({ kind: "notice", text: `Screenshot of slide ${shotFailed.slide} failed: ${shotFailed.error}` });
        startTurn(buildPrompt({ ...b, screenshot, shotFailed }), entry);
        return json(res, 200, { id: entry.id });
      } finally { state.preparing = null; if (!state.turn) { state.busy = false; pushStatus(); } }
    }
    if (p === "/api/comments" && req.method === "GET") return json(res, 200, commentsView());
    // `cli.mjs resolve <id or C3> [what was done]`: the assistant (or a terminal) marks a comment resolved;
    // `cli.mjs reply <id or C3> <text>`: it answers one it leaves open (why not, a question), in the comment's thread
    if (p === "/api/resolve" || p === "/api/reply") {
      syncReview();   // the poll may not have seen another program's edit yet: saving now would undo it
      if (!review) return text(res, 409, reviewProblem);
      const want = String(url.searchParams.get("id") || "").trim();
      const n = /^C(\d+)$/i.exec(want)?.[1];
      const c = n ? review.comments[+n - 1] : review.comments.find((x) => x.id === want);
      if (!c) return text(res, 404, `No comment "${want}". Comment ids look like c-1a2b3c4d (or C3, its number in the editor).`);
      const note = String(url.searchParams.get("note") || "").trim().slice(0, 2000);
      const by = state.busy ? "assistant" : "command line";
      const name = `C${review.comments.indexOf(c) + 1} (${c.id})`;
      if (p === "/api/reply") {
        if (!note) return text(res, 400, "Write the reply after the comment id.");
        (c.replies ||= []).push({ by, text: note, at: new Date().toISOString() });
      } else {
        c.status = "resolved";
        c.resolvedBy = by;
        c.resolution = note.slice(0, 500) || null;
      }
      c.updated = new Date().toISOString();
      commentsChanged();
      return text(res, 200, p === "/api/reply" ? `Replied to ${name}; it stays open.` : `Resolved ${name}.`);
    }
    if (p === "/api/comments-request" && req.method === "GET") {
      if (!review) return json(res, 409, { error: reviewProblem });
      return json(res, 200, { text: commentsRequest(review, deckIndex(), { source: SOURCE, srcText: sourceText() }) });
    }
    if (/^\/api\/comment(-update|-delete)?$/.test(p) && req.method === "POST") {
      syncReview();
      if (!review) return json(res, 409, { error: reviewProblem });
      const b = await body(req);
      if (p === "/api/comment") {
        if (typeof b.text !== "string" || !b.text.trim()) return json(res, 400, { error: "Write the comment first." });
        let c;
        try { c = commentFromPin(deckIndex(), { pin: b.pin || null, slide: b.slide }, b.text); }
        catch (e) { return json(res, 409, { error: e.message }); }
        review.comments.push(c);
        return json(res, 200, { id: c.id, ...commentsChanged() });
      }
      const c = review.comments.find((x) => x.id === b.id);
      if (!c) return json(res, 404, { error: "No such comment (removed meanwhile?)." });
      if (p === "/api/comment-delete") review.comments = review.comments.filter((x) => x !== c);
      else {
        if (typeof b.text === "string") { if (!b.text.trim()) return json(res, 400, { error: "A comment cannot be empty." }); c.text = b.text.trim(); }
        if (typeof b.reply === "string") {
          if (!b.reply.trim()) return json(res, 400, { error: "Write the reply first." });
          (c.replies ||= []).push({ by: "you", text: b.reply.trim(), at: new Date().toISOString() });
        }
        if (b.status === "open" || b.status === "resolved") {
          c.status = b.status;
          c.resolvedBy = b.status === "resolved" ? "you" : undefined;
          if (b.status === "open") c.resolution = undefined;
        }
        c.updated = new Date().toISOString();
      }
      return json(res, 200, commentsChanged());
    }
    if (p === "/api/upload" && req.method === "POST") {
      const original = decodeURIComponent(String(req.headers["x-filename"] || "file"));
      const kind = attachKind(original);
      if (!kind) return json(res, 415, { error: `Only images (${ATTACH_TYPES.image.join(", ")}), audio (${ATTACH_TYPES.audio.join(", ")}) and PDFs can be attached.` });
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > ATTACH_MAX) return json(res, 413, { error: `${original} is larger than ${kb(ATTACH_MAX)}.` });
        chunks.push(c);
      }
      const buf = Buffer.concat(chunks);
      if (kind === "pdf") {
        if (buf.subarray(0, 5).toString() !== "%PDF-") return json(res, 415, { error: `${original} is not a PDF.` });
        fs.mkdirSync(PDF_DIR, { recursive: true, mode: 0o700 });
        const abs = attachPath(original, PDF_DIR);
        fs.writeFileSync(abs, buf, { mode: 0o600 });
        state.uploads.add(abs);
        let info = null;
        if (CAPS.pdfPages.available) { try { info = await pdfInfo(abs, STATE_DIR); } catch {} }
        return json(res, 200, { path: abs, kind, bytes: buf.length, pages: info?.pages, pageSize: info?.sizes[0] });
      }
      const rel = attachPath(original);
      try { writeDeckFile(rel, buf); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
      state.uploads.add(rel);
      return json(res, 200, { path: rel, kind, bytes: buf.length, url: `deck/${rel}` });
    }
    if (p === "/api/upload-remove" && req.method === "POST") {
      const b = await body(req);
      for (const rel of [b.path, b.waveform].filter(Boolean)) {
        if (!state.uploads.has(rel)) continue;   // only unsent uploads, never other deck files
        state.uploads.delete(rel);
        fs.rmSync(uploadFile(rel), { force: true });
      }
      return json(res, 200, {});
    }
    if (p === "/api/models" && req.method === "GET") return json(res, 200, await discoverModels({ fresh: true }));   // Refresh models
    if (p === "/api/settings" && req.method === "POST") {
      const b = await body(req);
      if (state.busy || starting) return json(res, 409, { error: "Wait until the current request finishes before switching." });
      try { await changeSettings(b); return json(res, 200, { settings }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === "/api/slide-hidden" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const tree = parse(before[DECK_FILE]), slides = findSlides(tree);
      const index = slides.findIndex((s) => s.attrs["data-eid"]?.value === b.eid);
      if (index < 0) return json(res, 404, { error: "Slide not found in the file." });
      const r = setAttr(before[DECK_FILE], b.eid, "data-visibility", b.hidden ? "hidden" : null);
      if (!r.changed) return json(res, 200, { unchanged: true });
      const skipped = slideSelector(tree) ? "left out of PDF exports (whether presenting skips them depends on the deck's script)"
        : "skipped when presenting and in PDF exports";
      const turnId = recordHandEdit(before, r.html, `${b.hidden ? "Hid" : "Showed"} slide ${index + 1}`,
        `The user ${b.hidden ? "hid" : "showed again"} slide ${index + 1} (${b.eid}). Hidden slides carry ` +
        `data-visibility="hidden": they stay in the file but are ${skipped}.`,
        { manual: true, chat: false });   // the editor reloads the slide itself; undo is in the toolbar
      return json(res, 200, { turnId, index });
    }
    if (p === "/api/move-slide" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const r = moveSlide(before[DECK_FILE], b.eid, b.before ?? null);
      if (r.error) return json(res, 409, { error: r.error });
      if (!r.changed) return json(res, 200, { unchanged: true, index: r.from });
      const turnId = recordHandEdit(before, r.html, `Moved slide ${r.from + 1} to ${r.index + 1}`,
        `The user moved slide ${r.from + 1} (${b.eid}) to position ${r.index + 1}; the slides in between changed numbers.`,
        { manual: true, chat: false });   // the editor reloads itself on the moved slide; undo is in the toolbar
      return json(res, 200, { turnId, index: r.index });
    }
    if (p === "/api/add-slide" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      if (!["content", "section", "duplicate"].includes(b.kind)) return json(res, 400, { error: "Unknown slide kind." });
      const before = snapshot(EDITABLE);
      const r = insertSlide(before[DECK_FILE], b.kind, b.after);
      if (r.error) return json(res, 409, { error: r.error });
      const html = assignEids(r.html).html;
      const slide = findSlides(parse(html))[r.index];
      const eid = slide.attrs["data-eid"].value;
      const what = { content: "content slide", section: "section divider", duplicate: "copy of the slide" }[b.kind];
      const turnId = recordHandEdit(before, html, `Added a ${what} (slide ${r.index + 1})`,
        `The user added a ${what} as slide ${r.index + 1} (${eid})` + (b.kind === "duplicate" ? `, a copy of ${b.after}.` : " with placeholder text."),
        { manual: true });   // the editor reloads itself and opens the new slide; no second reload from the watcher
      return json(res, 200, { turnId, index: r.index, eid });
    }
    if (p === "/api/import" && req.method === "POST") {
      if (!CAPS.pptxImport.available) return json(res, 501, { code: "unavailable", error: CAPS.pptxImport.reason });
      const name = path.basename(decodeURIComponent(String(req.headers["x-filename"] || "slides.pptx")));
      if (!/\.pptx$/i.test(name)) return json(res, 415, { error: "Choose a PowerPoint file (.pptx). Save older .ppt files as .pptx first." });
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > IMPORT_MAX) return json(res, 413, { error: `${name} is larger than ${kb(IMPORT_MAX)}.` });
        chunks.push(c);
      }
      let imp;
      try { imp = startImport(name, Buffer.concat(chunks)); }
      catch (e) { return json(res, 400, { error: `${name} could not be read: ${e.message}` }); }
      // what the import can only approximate, so the dialog can offer the assistant's help with it
      const complex = new Map(planSlides(imp.model, imp.model.slides.map((s) => s.n), { drawings: renderAvailable() }).map((p) => [p.n, p.complex]));
      return json(res, 200, { id: imp.id, name, render: renderAvailable(),
        slides: imp.model.slides.map((s) => ({ n: s.n, title: s.title, subtitle: s.subtitle, hidden: s.hidden, kind: s.kind, complex: complex.get(s.n) || [] })) });
    }
    if (p === "/api/import-thumb") {
      const imp = lastImport, n = +url.searchParams.get("n");
      if (!imp || imp.id !== url.searchParams.get("id") || !Number.isInteger(n)) return text(res, 404, "Not found");
      return serveFile(res, path.join(imp.dir, `thumb-${n}.png`));
    }
    if (p === "/api/import-apply" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const imp = lastImport;
      if (!imp || imp.id !== b.id) return json(res, 410, { error: "This import has expired. Choose the file again." });
      const numbers = (b.slides || []).filter((n) => imp.model.slides.some((s) => s.n === n));
      if (!numbers.length) return json(res, 400, { error: "Choose at least one slide." });
      try { return json(res, 200, await applyImport(imp, numbers, b.after, !!b.refine)); }
      catch (e) { console.error(e); return json(res, 500, { error: String(e.message || e) }); }
    }
    if (p === "/api/stop" && req.method === "POST") {
      if (state.preparing) { state.preparing.cancelled = true; state.preparing.controller.abort(); return json(res, 200, {}); }
      if (state.busy && state.turn) {
        const interruptedTurn = state.turn;
        interruptedTurn.cancelled = true;
        if (starting || !session?.running) { session?.stop(); finishTurn({ error: "Stopped." }); return json(res, 200, {}); }
        Promise.resolve(session.interrupt()).catch(() => {});
        setTimeout(() => {
          if (state.busy && state.turn === interruptedTurn) { session?.stop(); finishTurn({ error: "Stopped." }); }
        }, 5000); // force only if the interrupted turn does not answer
      }
      return json(res, 200, {});
    }
    if (p === "/api/new-chat" && req.method === "POST") {
      if (state.busy || starting) return json(res, 409, { error: "Stop the current request before starting a new chat." });
      session?.stop();
      // the conversation starts anew; the slides, and their undo and redo, stay as they are
      if (state.sessionId) state.sessionArchive.push({ provider: state.provider, id: state.sessionId });
      Object.assign(state, { chat: [], sessionId: null, handover: "", turn: null, busy: false, notes: [], conversation: state.conversation + 1 });
      saveChat();
      broadcast("reset", { chat: [] });
      ensureSession().catch(e => addEntry({ kind: "notice", text: e.message }));
      pushStatus();
      return json(res, 200, {});
    }
    let m;
    if ((m = p.match(/^\/api\/turn\/(\d+)\/diff$/))) {
      const t = state.turns.find((t) => t.id === +m[1]);
      if (!t) return text(res, 404, "No such change");
      return text(res, 200, changeFiles(t).map((rel) => fileDiff(rel, t.before[rel] ?? null, t.after[rel] ?? null)).filter(Boolean).join("\n\n"));
    }
    if ((m = p.match(/^\/api\/turn\/(\d+)\/undo$/)) && req.method === "POST") {
      const t = liveTurns().at(-1);
      if (t && t.id !== +m[1]) return json(res, 409, { error: "Only the most recent change can be undone." });
      return undo(res);
    }
    if (p === "/api/undo" && req.method === "POST") return undo(res);
    if (p === "/api/redo" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "Wait until the assistant has finished." });
      const t = state.redo.at(-1);
      if (!t) return json(res, 409, { error: "Nothing to redo." });
      const diverged = undoConflicts(t, "redo");
      if (diverged.length) return conflict(res, "redo", diverged);
      state.redo.pop();
      for (const rel of changeFiles(t)) if (!isAs(rel, t.after[rel])) putDeckFile(rel, t.after[rel] ?? null);
      for (const { rel } of t.deletedFiles || []) removeDeckFile(rel);
      for (const { rel, data } of t.addedFiles || []) writeDeckFile(rel, data, false);
      t.undone = false;
      markUndone(t);
      state.notes.push(t.kind === "manual" ? `The user redid their hand edit: ${t.label}.`
        : byThisChat(t) ? `The user redid your change from turn ${t.id} after undoing it.`
        : `The user redid a change made before this conversation began (turn ${t.id}): ${t.files.map((f) => f.file).join(" and ")} as that change left ${t.files.length > 1 ? "them" : "it"}. Re-read before editing.`);
      broadcast("undone", { turnId: t.id, undone: false });
      pushStatus();
      return json(res, 200, {});
    }

    // Delete an element (and, if the user agrees, the files only it uses)
    if (p === "/api/delete-info") {
      const plan = deletePlan(url.searchParams.getAll("eid"));
      if (!plan) return json(res, 404, { error: "Element not found in the file." });
      return json(res, 200, { eid: plan.eid, tag: plan.tag, targets: plan.targets, files: plan.files });
    }
    if (p === "/api/delete" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const plan = deletePlan(Array.isArray(b.eids) ? b.eids : b.eid);
      if (!plan) return json(res, 404, { error: "Element not found in the file." });
      const before = snapshot(EDITABLE);
      const wanted = new Set(b.files || []);
      const deletedFiles = plan.files.filter((f) => wanted.has(f.rel) && !f.usedElsewhere)
        .map((f) => ({ rel: f.rel, data: fs.readFileSync(path.join(DECK_DIR, f.rel)) }));
      const short = plan.targets.map((t) => t.eid.replace(/^[^/]+\//, "/")).join(", ");
      const label = `Deleted ${short}` + (deletedFiles.length ? ` and ${deletedFiles.map((f) => f.rel).join(", ")}` : "");
      const turnId = recordHandEdit(before, plan.html, label,
        `The user deleted ${plan.targets.map((t) => `${t.eid} (${t.tag})`).join(", ")} by hand` + (deletedFiles.length ? `, together with the file(s) ${deletedFiles.map((f) => f.rel).join(", ")}` : "") + ".",
        { manual: false, deletedFiles });
      for (const f of deletedFiles) removeDeckFile(f.rel);
      return json(res, 200, { turnId, deleted: plan.targets.map((t) => t.eid), files: deletedFiles.map((f) => f.rel) });
    }

    // Hand edits from the editor: drag/resize (inline styles) and text
    if (p === "/api/edit" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const r = setStyles(before[DECK_FILE], b.ops || []);
      if (r.missing.length) return json(res, 404, { error: `No element ${r.missing.join(", ")} in ${DECK_FILE}.` });
      if (!r.changed) return json(res, 200, { unchanged: true });
      const label = String(b.label || "Edited layout").slice(0, 200);
      const turnId = recordHandEdit(before, r.html, label,
        `The user edited the layout by hand: ${label}. This is an inline style on the element in ${DECK_FILE}.`);
      return json(res, 200, { turnId });
    }
    if (p === "/api/source") {
      let where = [];
      try { where = JSON.parse(url.searchParams.get("path") || "[]"); } catch {}
      const html = getInner(readDeck(DECK_FILE), url.searchParams.get("eid"), where);
      return html == null ? json(res, 404, { error: "Element not found in the file." }) : json(res, 200, { html });
    }
    // Speaker notes of a slide: read for the notes field, saved as a hand edit
    if (p === "/api/notes" && req.method === "GET") {
      const n = getNotes(readDeck(DECK_FILE), url.searchParams.get("eid"));
      return n ? json(res, 200, n) : json(res, 404, { error: "Slide not found in the file." });
    }
    if (p === "/api/notes" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const r = setNotes(before[DECK_FILE], b.eid, b.text, !!b.html);
      if (!r) return json(res, 404, { error: "Slide not found in the file." });
      if (!r.changed) return json(res, 200, { unchanged: true });
      const n = findSlides(parse(before[DECK_FILE])).findIndex((s) => s.attrs["data-eid"]?.value === b.eid) + 1;
      const text = String(b.text || "").trim();
      const said = b.html ? decode(text.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).trim() : text;   // Claude reads the words, not the tags
      const turnId = recordHandEdit(before, r.html, text ? `Edited the notes of slide ${n}` : `Removed the notes of slide ${n}`,
        text ? `The user edited the speaker notes of slide ${n} (${b.eid}) by hand. They now read: "${said.slice(0, 300)}".`
             : `The user removed the speaker notes of slide ${n} (${b.eid}).`);   // manual: the slide itself does not change
      return json(res, 200, { turnId });
    }
    if (p === "/api/text" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const r = setInner(before[DECK_FILE], b.eid, b.path || [], String(b.html ?? ""));
      if (!r) return json(res, 404, { error: `No element ${b.eid} in ${DECK_FILE}.` });
      if (!r.changed) return json(res, 200, { unchanged: true });
      const label = String(b.label || "Edited text").slice(0, 200);
      const where = b.eid + (b.path?.length ? ` (cell ${b.path.map((i) => i + 1).join("/")})` : "");
      const turnId = recordHandEdit(before, r.html, label,
        `The user edited the text of ${where} by hand. It now reads: "${String(b.text || "").slice(0, 300)}".`);
      return json(res, 200, { turnId });
    }

    // Enter in a bullet: the bullet keeps the text before the caret, a new bullet after it gets the rest
    if (p === "/api/split" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const r1 = setInner(before[DECK_FILE], b.eid, [], String(b.html ?? ""));
      if (!r1) return json(res, 404, { error: `No element ${b.eid} in ${DECK_FILE}.` });
      // the new bullet's elements get ids of their own: never a copy of one from the bullet it was split from
      const inner = String(b.newHtml ?? "").replace(/\sdata-eid="[^"]*"/g, "");
      const r2 = insertAfter(r1.html, b.eid, { tag: "li", cls: b.cls || "", inner, newEid: b.newEid });
      const short = (e) => e.replace(/^[^/]+\//, "/");
      const turnId = recordHandEdit(before, assignEids(r2.html).html, `New bullet after ${short(b.eid)}`,
        `The user added a bullet (${r2.eid}) after ${b.eid} by pressing Enter while editing; ${b.eid} now reads "${String(b.text || "").slice(0, 200)}".`);
      return json(res, 200, { turnId, eid: r2.eid });
    }
    // Tab / Shift+Tab in a bullet: its text as typed is saved, then it moves one level in or out
    if (p === "/api/indent" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      if (b.dir !== "in" && b.dir !== "out") return json(res, 400, { error: 'Give dir "in" or "out".' });
      const before = snapshot(EDITABLE);
      let html = before[DECK_FILE];
      if (b.html != null) {
        const r1 = setInner(html, b.eid, [], String(b.html));
        if (!r1) return json(res, 404, { error: `No element ${b.eid} in ${DECK_FILE}.` });
        html = r1.html;
      }
      const r = (b.dir === "in" ? indentBullet : outdentBullet)(html, b.eid);
      if (r.error) return json(res, r.error.startsWith("Bullet not found") ? 404 : 400, { error: r.error });
      const short = b.eid.replace(/^[^/]+\//, "/");
      const turnId = recordHandEdit(before, assignEids(r.html).html, `${b.dir === "in" ? "Indented" : "Outdented"} bullet ${short}`,
        `The user ${b.dir === "in" ? "indented" : "outdented"} the bullet ${b.eid} by pressing ${b.dir === "in" ? "Tab" : "Shift+Tab"} while editing; it now reads "${String(b.text || "").slice(0, 200)}".`);
      return json(res, 200, { turnId });
    }
    if (p === "/api/remove" && req.method === "POST") {
      if (state.busy) return json(res, 409, { error: "The assistant is working. Wait until it has finished." });
      const b = await body(req);
      if (staleEdit(res, b)) return;
      const before = snapshot(EDITABLE);
      const html = removeElement(before[DECK_FILE], b.eid);
      if (html == null) return json(res, 404, { error: `No element ${b.eid} in ${DECK_FILE}.` });
      const turnId = recordHandEdit(before, html, `Removed empty bullet ${b.eid.replace(/^[^/]+\//, "/")}`,
        `The user removed the empty bullet ${b.eid}.`);
      return json(res, 200, { turnId });
    }

    if (p === "/api/export" && req.method === "POST") {
      const b = await body(req);
      try { return json(res, 200, await exportPdf(b.kind, b.includeHidden)); }
      catch (e) { return json(res, e.status || 500, { error: String(e.message || e) }); }
    }

    // CLI endpoints (used by both backends via cli.mjs)
    if (p === "/api/pdf") {
      const kind = url.searchParams.get("slide") || url.searchParams.get("kind") || "handout";
      if (!["handout", "presentation"].includes(kind)) return text(res, 400, 'Use "handout" or "presentation".');
      if (!CAPS.pdfExport.available) return text(res, 501, `PDF export is not available: ${CAPS.pdfExport.reason}.`);
      const r = await exportPdf(kind, url.searchParams.get("all") === "1");
      return text(res, 200, r.path);
    }
    if (p === "/api/pdf-figure") {
      const turn = state.turn;
      const r = await pdfFigure({ ...Object.fromEntries(url.searchParams), cancelled: () => !!turn && (turn.cancelled || state.turn !== turn) });
      return text(res, r.status || 200, r.text);
    }
    if (p === "/api/slides") {
      const list = slideList(), why = !list.length && deckProblemNow();
      if (why) return text(res, 409, why);
      return text(res, 200, list.map((s) => `${String(s.index + 1).padStart(2)}  ${s.eid}`).join("\n"));
    }
    if (p === "/api/element") {
      const eid = url.searchParams.get("eid") || "";
      const outer = getOuter(readDeck(DECK_FILE) || "", eid);
      return outer === null ? text(res, 404, `No element "${eid}" in ${DECK_FILE}. Give a data-eid.`) : text(res, 200, outer);
    }
    if (p === "/api/layout" || p === "/api/shot") {
      const slide = resolveSlide(url.searchParams.get("slide"));
      if (!slide) return text(res, 404, deckProblemNow() || `No slide "${url.searchParams.get("slide")}". Use \`${CLI_CMD} slides\`.`);
      if (!slide.eid) runEidPass();
      const s2 = slide.eid ? slide : resolveSlide(String(slide.index + 1));
      if (p === "/api/shot") {
        if (!CAPS.screenshot.available) return text(res, 501, `Screenshots are not available: ${CAPS.screenshot.reason}.`);
        return text(res, 200, await takeShot(s2));
      }
      try { return text(res, 200, formatLayout(await measure(s2))); }
      catch (e) { if (e.status) return text(res, e.status, e.message); throw e; }
    }
    return text(res, 404, "Not found");
  } catch (e) {
    // malformed JSON or %-encoding in a request is the caller's mistake, not a server error
    const large = e.message === "body too large", bad = large || e instanceof SyntaxError || e instanceof URIError;
    if (!bad && !e.status) console.error(e);
    // the rest of a body too large is not read: the connection is not used again
    if (large && !res.headersSent) res.setHeader("connection", "close");
    if (!res.headersSent) text(res, e.status || (large ? 413 : bad ? 400 : 500), String(e.message || e));
  }
});

/* ---- Start ----------------------------------------------------------------------------------------
   The port is bound first. Only then does PinDeck write anything: its state folder and server files, and
   the element ids in the deck. A port in use or another failure to listen leaves deck and state untouched. */
let quitting = false;
server.on("error", (e) => {
  if (ready) return console.error(e);
  console.error(e.code === "EADDRINUSE"
    ? `Port ${PORT} is in use (another PinDeck, or an SSH tunnel?). Choose another with --port, the same on both ends of a tunnel.`
    : `Cannot listen on 127.0.0.1:${PORT}: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => {
  PORT = server.address().port;
  ORIGIN = `http://127.0.0.1:${PORT}`;
  try {
    writeServerInfo();
    fs.rmSync(IMPORT_DIR, { recursive: true, force: true });
    const first = runEidPass();
    if (first.changed) console.log(`Added ${first.assigned.length} element ids to ${DECK_FILE} (backup in ${path.join(STATE_DIR, "backups")}).`);
    startWatcher();
    try { writePacket(); } catch (e) { console.error(e.message); }
  } catch (e) {
    console.error(e.plain ? e.message : `PinDeck could not open the deck: ${e.message}`);
    removeServerInfo();
    process.exit(1);
  }
  ready = true;
  if (FRONT) {
    // the front prints the login link and the capabilities; it ends this server when it goes, even killed
    process.send({ ready: { url: ORIGIN, token: TOKEN } });
    process.on("disconnect", () => { if (!quitting) quit(); });   // a second quit() would exit at once
  } else {
    console.log(`PinDeck: ${loginUrl(loginCode(3600000))}`);
    console.log("  (a one-time login link, valid for an hour; for a new one: pindeck login)");
    openOnEnter(() => loginUrl(loginCode(3600000)));
    console.log(`Deck: ${DECK_DIR}`);
    console.log(`Server: ${CAPS.label}`);
    for (const [name, c] of Object.entries(publicCapabilities(CAPS)))
      if (c && c.available === false) console.log(`  ${name}: off (${c.reason})`);
  }
  for (const n of startNotices) addEntry(n);
  discoverModels().then(() => { settle(); pushStatus(); });
});
/* Ctrl+C or SIGTERM: stop taking requests, let the backend end (it gets end of input, then SIGTERM, then
   SIGKILL), then exit. At most 6 s; a second Ctrl+C exits at once. A running turn is not resumed later. */
async function quit() {
  if (quitting) process.exit(1);
  quitting = true;
  try { watcher?.close(); } catch {}
  fs.unwatchFile(REVIEW.json);
  clearTimeout(flush); clearTimeout(eidTimer);
  for (const res of clients) res.end();
  for (const w of pending.values()) { clearTimeout(w.t); w.reject(new Error("PinDeck is stopping")); }
  server.close();
  server.closeAllConnections?.();
  removeServerInfo();
  for (const agent of [...discoveryAgents, session]) retire(agent);
  await Promise.race([Promise.all(retiring), new Promise((r) => setTimeout(r, 6000))]);
  if (chatTimer) writeChat();
  process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
