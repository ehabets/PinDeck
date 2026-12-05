/* PinDeck without the editor, for programs that write decks as files:

     pindeck export <deck> --out <dir> [--size 1920x1080] [--fragments last|each] [--json]
     pindeck layout <deck> [--json]

   export writes one PNG per slide (or per build step) and manifest.json with each slide's title and speaker
   notes; layout runs the layout check the assistant uses (public/bridge.js, measureSection) on every slide.
   Neither needs a login, a backend or the editor, and neither writes to the deck: the deck is served from
   memory by a small read-only server on 127.0.0.1, with PinDeck's element ids added there (lib/eids.mjs)
   instead of in the file.

   Chrome is found as for PDF export (lib/capabilities.mjs: CHROME_BIN, PINDECK_LINUX_CHROME) and run as there,
   with command-line flags only (lib/pdf.mjs). One Chrome run per picture dumps the DOM and takes the
   screenshot together, so both show the same state: the bridge waits until fonts, pictures and math have
   rendered and writes into the DOM whether the slide rendered, and a picture is kept only if it did.

   Hidden slides (data-visibility="hidden") are left out, as when presenting; slides are numbered in
   presentation order, vertical slides included. */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectCapabilities } from "./capabilities.mjs";
import { chromeRun } from "./pdf.mjs";
import { assignEids, parse, findSlides, decode } from "./eids.mjs";
import { unsupportedMessage } from "./frameworks.mjs";
import { deckTarget } from "./deck-target.mjs";

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "bridge.js");

export const HEADLESS_USAGE = `Usage: pindeck export <deck> --out <dir> [--size 1920x1080] [--fragments last|each] [--json]
       pindeck layout <deck> [--json]

<deck> is a deck file (talk.html) or a folder with index.html. Neither command changes the deck's files.
export   one PNG per slide in presentation order (slide-001.png, ...), or with --fragments each one per
         build step (slide-003-1.png, ...), and manifest.json: the deck's title, the picture size, and per
         slide its number, id, title, pictures and speaker notes (text and HTML). --json prints the manifest.
         Exit code 0, or 1 when a slide did not render (named on stderr), 2 when it could not run.
layout   what does not fit on each slide: content outside the slide or below the footer rule, clipped
         content, overlapping elements, and pictures or math that did not render.
         Exit code 0 when no slide has a problem, 1 when one has, 2 on an error.
Chrome or Chromium is needed, found as for PDF export (set CHROME_BIN to choose one).`;

class Failure extends Error {
  constructor(message, code = 2) { super(message); this.code = code; }
}

/* ---- The deck ---------------------------------------------------------------------------------------- */

/* Named entities beyond lib/eids.mjs's decode, for notes as plain text */
const MORE_ENTITIES = { mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  laquo: "«", raquo: "»", times: "×", divide: "÷", deg: "°", middot: "·", bull: "•", euro: "€", pound: "£",
  copy: "©", reg: "®", trade: "™", plusmn: "±", minus: "−", le: "≤", ge: "≥", ne: "≠", approx: "≈", rarr: "→",
  larr: "←", harr: "↔", rArr: "⇒", micro: "µ", shy: "", zwj: "", zwnj: "" };
const decodeAll = (s) => decode(s.replace(/&([a-zA-Z]+);/g, (m, n) => (n in MORE_ENTITIES ? MORE_ENTITIES[n] : m)));

/* Speaker notes as plain text: line breaks where the HTML breaks lines (<br>, the end of a paragraph or list
   item), all other markup removed, entities decoded. Line breaks in the source itself are spaces in HTML. */
export function notesText(html) {
  const lines = decodeAll(String(html)
    .replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\s+/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote|ul|ol|dt|dd|pre)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, ""))
    .split("\n").map((l) => l.replace(/[ \t ]+/g, " ").trim());
  return lines.filter(Boolean).join("\n");
}

/* Each slide's speaker notes as written in the deck: data-notes, or the slide's <aside class="notes">
   (several are joined), as reveal.js reads them. By the slide's data-eid. */
function notesBySlide(html) {
  const map = new Map();
  for (const s of findSlides(parse(html))) {
    const eid = s.attrs["data-eid"]?.value;
    if (!eid) continue;
    let notes = s.attrs["data-notes"] ? decode(s.attrs["data-notes"].value) : null;
    if (notes == null) {
      const asides = [];
      const visit = (n) => {
        for (const c of n.children) {
          if (c.name === "section") continue;   // a nested slide has its own notes
          if (c.name === "aside" && /(^|\s)notes(\s|$)/.test(c.attrs.class?.value || "")) {
            if (c.closeStart >= 0) asides.push(html.slice(c.contentStart, c.closeStart).trim());
          } else visit(c);
        }
      };
      visit(s);
      notes = asides.join("\n");
    }
    map.set(eid, notes.trim());
  }
  return map;
}

/* The deck as served: read once, with PinDeck's element ids added in memory. The file is not written. */
export function openDeck(target) {
  const t = deckTarget(target);
  const file = path.join(t.dir, t.file);
  let html;
  try { html = fs.readFileSync(file, "utf8"); }
  catch (e) {
    if (e.code === "ENOENT") throw new Failure(`${t.file === "index.html" && !fs.existsSync(t.dir) ? `${t.dir} does not exist` : `No ${t.file} in ${t.dir}`}` +
      (t.source ? ` (render ${t.source} with Quarto first)` : "") + ".");
    throw new Failure(`${file} cannot be read (${e.code || e.message}).`);
  }
  const why = unsupportedMessage(html, t.file);
  if (why) throw new Failure(why.replace(/\s*Nothing was changed\.$/, ""));
  const served = assignEids(html).html;
  return { dir: t.dir, file: t.file, html: served, notes: notesBySlide(served) };
}

/* ---- A read-only server for the deck folder ------------------------------------------------------------
   On 127.0.0.1, under a random path: other users of the machine see Chrome's command line, so Chrome gets
   the address in a start page in its private profile folder, as for PDF export. Files are served only
   from inside the deck folder (after following symlinks). */
const MIME = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
  ttf: "font/ttf", otf: "font/otf", wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4",
  mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf", txt: "text/plain; charset=utf-8" };
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

export function serveDeck(deck) {
  const key = crypto.randomBytes(16).toString("hex");
  const root = realOr(deck.dir);
  const bridgeTag = `<script src="/${key}/pindeck-bridge.js"></script>`;
  const page = deck.html.replace(/\bpreload="(auto|metadata)"/g, 'preload="none"');   // no media streams to wait for
  const pageWithBridge = /<\/body>/i.test(page) ? page.replace(/<\/body>/i, `${bridgeTag}\n</body>`) : page + bridgeTag;
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => {
      const data = Buffer.from(body);
      res.writeHead(code, { "content-type": type, "content-length": data.length, "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : data);
    };
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "");
      if (!url.pathname.startsWith(`/${key}/`)) return send(404, "text/plain", "");
      const rel = decodeURIComponent(url.pathname.slice(key.length + 2));
      if (rel === "pindeck-bridge.js") return send(200, MIME.js, fs.readFileSync(BRIDGE));
      if (!rel.startsWith("deck/")) return send(404, "text/plain", "");
      const sub = path.posix.normalize("/" + rel.slice(5)).slice(1);
      if (sub === deck.file && url.searchParams.get("editor") === "headless") return send(200, MIME.html, pageWithBridge);
      const f = path.resolve(deck.dir, sub);
      const real = realOr(f);
      if (real !== root && !real.startsWith(root + path.sep)) return send(403, "text/plain", "");
      fs.readFile(f, (err, data) => (err ? send(404, "text/plain", "")
        : send(200, MIME[path.extname(f).slice(1).toLowerCase()] || "application/octet-stream", data)));
    } catch { send(400, "text/plain", ""); }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      page: (params) => `http://127.0.0.1:${server.address().port}/${key}/deck/${encodeURIComponent(deck.file)}?` +
        new URLSearchParams({ editor: "headless", ...params }),
      close: () => { server.closeAllConnections?.(); server.close(); },
    }));
  });
}

/* ---- Pictures ----------------------------------------------------------------------------------------
   Headless Chrome lays a page out smaller than its window (by 87 px or 200 px in height, depending on the
   version) and grows it only for the screenshot, and then may leave parts of the slide outside the first
   layout unpainted (seen: the right end of the footer at 1920x1080). So Chrome gets a window larger by that
   difference, which makes the page exactly the picture size, and the screenshot is cropped to it here. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length), td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  out.writeUInt32BE(data.length, 0);
  td.copy(out, 4);
  out.writeUInt32BE(crc32(td), 8 + data.length);
  return out;
}
/* The top left width x height of a PNG (8 bits per channel, not interlaced, as Chrome writes them) */
export function cropPng(buf, width, height) {
  const ihdr = buf.subarray(16, 29);
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4), depth = ihdr[8], color = ihdr[9], interlace = ihdr[12];
  if (w === width && h === height) return buf;
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[color];
  if (w < width || h < height || depth !== 8 || interlace || !bpp) throw new Error(`cannot crop this ${w}x${h} picture to ${width}x${height}`);
  const idat = [];
  for (let p = 8; p < buf.length;) {
    const len = buf.readUInt32BE(p), type = buf.toString("latin1", p + 4, p + 8);
    if (type === "IDAT") idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = 1 + w * bpp;
  let rows;
  if (w === width) rows = raw.subarray(0, stride * height);   // a row's filter uses only the rows above it: kept as they are
  else {
    // other widths: undo the filters, then write the rows unfiltered
    const out = Buffer.alloc((1 + width * bpp) * height), prev = Buffer.alloc(w * bpp), cur = Buffer.alloc(w * bpp);
    for (let y = 0; y < height; y++) {
      const f = raw[y * stride], line = raw.subarray(y * stride + 1, (y + 1) * stride);
      for (let i = 0; i < line.length; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pred = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0;
        cur[i] = (line[i] + pred) & 0xff;
      }
      out[y * (1 + width * bpp)] = 0;
      cur.copy(out, y * (1 + width * bpp) + 1, 0, width * bpp);
      cur.copy(prev);
    }
    rows = out;
  }
  const head = Buffer.from(ihdr);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  return Buffer.concat([buf.subarray(0, 8), pngChunk("IHDR", head), pngChunk("IDAT", zlib.deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
}

/* ---- Chrome ------------------------------------------------------------------------------------------- */

const SETTLE_BUDGET = 20000;   // virtual ms: more than the bridge waits for a slide to render (15 s)
const RESULT = /<script id="__pindeck_headless" type="application\/json">([\s\S]*?)<\/script>/;

/* One Chrome run on the deck page: the bridge's result, and the screenshot when `shot` names a file */
const profiles = new Set();
/* A headless Chrome with a virtual-time budget that reached the page through a <meta http-equiv="refresh">
   start page loaded the page and then did nothing more in about 1 of 100 runs; with a script that goes
   there, none in 600. Should it still happen, a run (normally a few seconds) that takes CHROME_TIMEOUT is
   stopped and tried again, in a new profile. So is a Chrome that quits before it is done (seen on a busy
   CI runner, in the middle of an export whose other slides rendered): one crash does not fail the export.
   A Chrome that cannot run at all quits the same way on every try, and its reason is reported. */
const CHROME_TIMEOUT = 45000, CHROME_TRIES = 3;
export async function runChrome(chrome, url, opts) {
  for (let attempt = 1; ; attempt++) {
    try { return await runChromeOnce(chrome, url, opts); }
    catch (e) { if (attempt >= CHROME_TRIES || !/timed out|exited early/i.test(e.message)) throw e; }
  }
}
async function runChromeOnce(chrome, url, { width, height, budget = SETTLE_BUDGET, shot = null }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pindeck-chrome-"));
  profiles.add(profile);
  const start = path.join(profile, "pindeck-start.html");
  // a script, not <meta http-equiv="refresh">: with the refresh about 1 in 100 runs hung (see runChrome)
  fs.writeFileSync(start, `<!doctype html><script>location.replace(${JSON.stringify(url).replace(/</g, "\\u003c")})</script>`, { mode: 0o600 });
  const args = [`--window-size=${width},${height}`, "--force-device-scale-factor=1", "--disable-background-networking", "--disable-component-update", `--virtual-time-budget=${budget}`,
    "--dump-dom", ...(shot ? [`--screenshot=${shot}`] : []), pathToFileURL(start).href];
  if (shot) fs.rmSync(shot, { force: true });
  const dom = await chromeRun(chrome, args, profile,
    (o, e) => /<\/html>\s*$/i.test(o) && (!shot || /bytes written to file/.test(e)), CHROME_TIMEOUT);
  const m = RESULT.exec(dom);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

/* Chrome's profile folders: lib/pdf.mjs removes each half a second after stopping Chrome (which may still be
   writing), too late when the command exits right after the last run */
async function removeProfiles() {
  if (!profiles.size) return;
  await new Promise((r) => setTimeout(r, 600));
  for (const p of profiles) fs.rmSync(p, { recursive: true, force: true });
  profiles.clear();
}

/* Runs fn on each item, `n` at a time, in order of the items; stops starting new ones after a failure */
async function inPool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0, failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const k = next++;
      try { results[k] = { value: await fn(items[k], k) }; }
      catch (e) { results[k] = { error: e }; failed = true; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  const bad = results.find((r) => r && r.error);   // the first failure in slide order
  if (bad) throw bad.error;
  return results.map((r) => r.value);
}
const JOBS = Math.max(1, Math.min(4, Number(process.env.PINDECK_JOBS) || os.availableParallelism?.() || 2));

function findChrome() {
  const caps = detectCapabilities();
  if (!caps.chromePath) throw new Failure(`No browser to render the deck: ${caps.pdfExport.reason}.`);
  return caps.chromePath;
}

/* The deck in Chrome: its title, slide size, and the slides in presentation order */
async function survey(chrome, server, size) {
  let r;
  try { r = await runChrome(chrome, server.page({ task: "survey", vw: size.width, vh: size.height }), { ...size, budget: 10000 }); }
  catch (e) { throw new Failure(`Chrome could not open the deck: ${e.message.replace(/\s+/g, " ")}`); }
  if (!r) throw new Failure("The deck did not start in Chrome: its script failed, or it never started reveal.js (Reveal.initialize).");
  if (r.error) throw new Failure(`The deck cannot be opened: ${r.error}`);
  if (!r.slides.length) throw new Failure("The deck has no slides to show.");
  // how much smaller than its window Chrome lays the page out (see Pictures)
  r.margin = { width: Math.max(0, size.width - r.inner[0]), height: Math.max(0, size.height - r.inner[1]) };
  return r;
}

const label = (s) => `Slide ${s.number}${s.title ? ` "${s.title.replace(/\s+/g, " ").slice(0, 60)}"` : ""}${s.id ? ` (id ${s.id})` : ""}`;

/* One slide (or build step) in Chrome, rendered; throws a Failure that names the slide */
async function renderSlide(chrome, server, slide, { size, margin, step = 0, measure = false, shot = null }) {
  const params = { task: "slide", index: slide.index, step, vw: size.width, vh: size.height, ...(measure ? { measure: 1 } : {}) };
  const win = { width: size.width + margin.width, height: size.height + margin.height };
  const where = `${label(slide)}${step ? `, step ${step}` : ""}`;
  let r;
  try { r = await runChrome(chrome, server.page(params), { ...win, shot }); }
  catch (e) { throw new Failure(`${where}: Chrome failed (${e.message.replace(/\s+/g, " ")})`, 1); }
  if (!r) throw new Failure(`${where}: did not finish rendering.`, 1);
  if (r.error) throw new Failure(`${where}: ${r.error}`, 1);
  if (shot && fs.existsSync(shot)) {
    try { fs.writeFileSync(shot, cropPng(fs.readFileSync(shot), size.width, size.height)); }
    catch (e) { throw new Failure(`${where}: the picture could not be cut to ${size.width}x${size.height} (${e.message}).`, 1); }
  }
  return r;
}

/* ---- pindeck export ---------------------------------------------------------------------------------- */

const OWN_FILE = /^slide-\d{3,}(-\d+)?\.png$/;

export async function exportDeck(target, { out, size = { width: 1920, height: 1080 }, fragments = "last" }) {
  const chrome = findChrome();
  const deck = openDeck(target);
  const outDir = path.resolve(out);
  if (fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory()) throw new Failure(`${outDir} exists and is not a folder.`);
  const server = await serveDeck(deck);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pindeck-export-"));
  try {
    const info = await survey(chrome, server, size);
    const digits = Math.max(3, String(info.slides.length).length);
    const slides = info.slides.map((s, i) => ({ ...s, number: i + 1, title: "" }));
    const jobs = [];
    for (const s of slides) {
      const base = `slide-${String(s.number).padStart(digits, "0")}`;
      s.images = [];
      const steps = fragments === "each" ? Array.from({ length: s.steps }, (_, k) => k + 1) : [0];
      for (const step of steps) {
        const name = step ? `${base}-${step}.png` : `${base}.png`;
        s.images.push(name);
        jobs.push({ slide: s, step, name });
      }
    }
    await inPool(jobs, JOBS, async (job) => {
      const shot = path.join(tmp, job.name);
      const r = await renderSlide(chrome, server, job.slide, { size, margin: info.margin, step: job.step, shot });
      if (job.step <= 1) job.slide.title = r.title;
      const where = `${label(job.slide)}${job.step ? `, step ${job.step}` : ""}`;
      if (r.problems.length) throw new Failure(`${where}: ${r.problems.join("; ")}`, 1);
      if (!fs.existsSync(shot)) throw new Failure(`${where}: Chrome did not write the picture.`, 1);
    });
    const manifest = {
      title: info.title, width: size.width, height: size.height, fragments,
      slides: slides.map((s) => {
        const html = s.eid && deck.notes.has(s.eid) ? deck.notes.get(s.eid) : String(s.notes || "").trim();
        return { number: s.number, id: s.id, title: s.title, images: s.images, notes: notesText(html), notesHtml: html };
      }),
    };
    // everything rendered: only now into the output folder
    fs.mkdirSync(outDir, { recursive: true });
    const keep = new Set(jobs.map((j) => j.name));
    for (const f of fs.readdirSync(outDir)) if (OWN_FILE.test(f) && !keep.has(f)) fs.rmSync(path.join(outDir, f), { force: true });
    for (const j of jobs) fs.copyFileSync(path.join(tmp, j.name), path.join(outDir, j.name));
    fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    await removeProfiles();
  }
}

/* ---- pindeck layout ---------------------------------------------------------------------------------- */

export async function layoutDeck(target) {
  const chrome = findChrome();
  const deck = openDeck(target);
  const server = await serveDeck(deck);
  try {
    // laid out at the slide's own size, as in the editor's measurements
    const first = await survey(chrome, server, { width: 1280, height: 720 });
    const size = { width: first.width, height: first.height };
    const results = await inPool(first.slides, JOBS, (s, i) =>
      renderSlide(chrome, server, { ...s, number: i + 1 }, { size, margin: first.margin, measure: true }));
    const slides = first.slides.map((s, i) => {
      const r = results[i], L = r.layout;
      return { number: i + 1, id: s.id, eid: s.eid, title: r.title, issues: L.issues, render: r.problems,
        elements: L.elements.map(({ depth, ...e }) => e) };
    });
    return { title: first.title, width: size.width, height: size.height,
      ok: slides.every((s) => !s.issues.length && !s.render.length), slides };
  } finally {
    server.close();
    await removeProfiles();
  }
}

export function formatLayoutReport(report) {
  const lines = [];
  for (const s of report.slides) {
    const all = [...s.issues, ...s.render];
    if (!all.length) continue;
    lines.push(`${label(s)}${s.eid && s.eid !== s.id ? `, PinDeck id ${s.eid}` : ""}:`);
    for (const i of all) lines.push(`  - ${i}`);
  }
  const bad = report.slides.filter((s) => s.issues.length || s.render.length).length;
  lines.push(bad ? `${bad} of ${report.slides.length} slides have problems.` : `No problems on ${report.slides.length} slides.`);
  return lines.join("\n");
}

/* ---- Command line ------------------------------------------------------------------------------------ */

const write = (stream, s) => new Promise((resolve) => stream.write(s, resolve));

function parseArgs(cmd, args) {
  const o = { deck: null, out: null, size: { width: 1920, height: 1080 }, fragments: "last", json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], value = () => {
      if (i + 1 >= args.length) throw new Failure(`${a} needs a value.`);
      return args[++i];
    };
    if (a === "--json") o.json = true;
    else if (a === "--out" && cmd === "export") o.out = value();
    else if (a === "--size" && cmd === "export") {
      const v = value(), m = /^(\d{2,5})x(\d{2,5})$/i.exec(v);
      if (!m || +m[1] < 16 || +m[2] < 16 || +m[1] > 16384 || +m[2] > 16384) throw new Failure(`--size ${v}: use WIDTHxHEIGHT in pixels, such as 1920x1080.`);
      o.size = { width: +m[1], height: +m[2] };
    } else if (a === "--fragments" && cmd === "export") {
      const v = value();
      if (v !== "last" && v !== "each") throw new Failure(`--fragments ${v}: use "last" or "each".`);
      o.fragments = v;
    } else if (a.startsWith("-")) throw new Failure(`Unknown option ${a}.`);
    else if (o.deck == null) o.deck = a;
    else throw new Failure(`One deck at a time (got ${o.deck} and ${a}).`);
  }
  if (!o.deck) throw new Failure("Name the deck: a deck file (talk.html) or a folder with index.html.");
  if (cmd === "export" && !o.out) throw new Failure("Name the output folder with --out <dir>.");
  return o;
}

/* pindeck export|layout ...: returns the exit code once everything is written */
export async function runHeadless(cmd, args) {
  if (args.includes("--help") || args.includes("-h")) { await write(process.stdout, HEADLESS_USAGE + "\n"); return 0; }
  try {
    const o = parseArgs(cmd, args);
    if (cmd === "export") {
      const manifest = await exportDeck(o.deck, o);
      if (o.json) await write(process.stdout, JSON.stringify(manifest, null, 2) + "\n");
      return 0;
    }
    const report = await layoutDeck(o.deck);
    await write(process.stdout, (o.json ? JSON.stringify(report, null, 2) : formatLayoutReport(report)) + "\n");
    return report.ok ? 0 : 1;
  } catch (e) {
    const code = e instanceof Failure ? e.code : 2;
    // layout: a slide that cannot be rendered is an error (2), not a layout problem
    await write(process.stderr, `pindeck ${cmd}: ${String(e.message || e).replace(/\s*\n\s*/g, " ")}\n`);
    return cmd === "layout" ? 2 : code;
  }
}
